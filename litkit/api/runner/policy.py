"""Runner command constants, chat session policy, permission rules, and library scope resolution."""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from typing import Any

from ...models import canonical_digest
from ...services import search
from ...services.workspace import Workspace
from ..agent_app import AGENT_TOOL_ALLOWLIST

RUNNER_LOGGER = logging.getLogger("litkit.api.agent_runner")

ALLOWED_COMMANDS = frozenset({"read", "code", "propose", "verify", "query", "discuss", "brainstorm", "criticize", "counterfactual", "devil", "inbox", "lint"})
_TRANSCRIPT_EXTRACT = frozenset({"findings", "models", "definitions"})  # mirrored in papers.component.ts
CMD_AGENT = {
    "code": "coder",
    "verify": "verify",
    "query": "analyst",
    "discuss": "analyst",
    "brainstorm": "analyst",
    "criticize": "analyst",
    "counterfactual": "analyst",
    "devil": "analyst",
}
_READ_MCP = tuple(sorted(AGENT_TOOL_ALLOWLIST["analyst"]))
_MANUSCRIPT_LOCAL_MCP = ("eval_read", "manuscript_grep", "source_get", "source_read")
_MANUSCRIPT_LIBRARY_MCP = (
    "search", "grep", "glob", "k_read",
    "review_grid", "workspace_list", "viz_read",
)
_MANUSCRIPT_PROPOSE_MCP = ("annotate", "eval_record")
_MANUSCRIPT_CHAT_MCP = tuple(sorted(AGENT_TOOL_ALLOWLIST["manuscript-chat"] - frozenset(_MANUSCRIPT_PROPOSE_MCP)))
_CHAT_PROPOSE_MCP = tuple(sorted(AGENT_TOOL_ALLOWLIST["litdesk-chat"] - AGENT_TOOL_ALLOWLIST["analyst"]))
_SYNTH_PROPOSE_MCP = tuple(sorted(AGENT_TOOL_ALLOWLIST["analyst-propose"] - AGENT_TOOL_ALLOWLIST["analyst"]))
_MANUSCRIPT_SKILLS = ("lit-manuscript-chat",)
_READER_PROPOSE_SKILLS = ("lit-read", "lit-read-rq", "lit-critique", "lit-code", "lit-propose-summary")
_SYNTH_PROPOSE_SKILLS = ("lit-propose-synthesis", "lit-propose-compare", "lit-propose-clusters", "lit-propose-summary")
_LIVE_EVENTS = frozenset({
    "delta", "text", "tool", "usage", "compaction", "permission", "permission-done",
    "question", "question-done", "retry", "error", "status", "warn",
})
_MAX_CONTEXT_PAGES = 12
_MAX_PAGE_CHARS = 12000
_MAX_UNPAGINATED_CHARS = 16000
_MAX_TOTAL_PAGE_CHARS = 48000
_MAX_CONTEXT_ANNOTATIONS = 30
_BRIEF_CACHE_MAX = 128

_READ_NEEDS_PRIMARY_RE = re.compile(r"(?:^|\s)--for(?:\s|=|\Z)|(?:^|\s)--only(?:\s+|=)\S*\bcritique\b")
_VERIFY_MANUSCRIPT_RE = re.compile(r"(?:^|\s)--manuscript(?:\s|=|\Z)")


def _read_needs_primary(text: str) -> bool:
    """True when /read flags (--for or --only critique) require the primary model instead of small_model."""
    return bool(_READ_NEEDS_PRIMARY_RE.search(text or ""))


def is_grading_verify_job(cmd: str | None, args_text: str | None) -> bool:
    """True when a job is a Grading Mode `/verify --manuscript ...` run."""
    return (cmd or "") == "verify" and bool(_VERIFY_MANUSCRIPT_RE.search(str(args_text or "")))


@dataclass(frozen=True)
class _ChatSessionPolicy:
    """Single strategy seam governing interactive chat agent, OpenCode permissions, and session rotation."""

    agent: str
    session_propose: bool
    policy_sig: str


def _chat_session_policy(kind: str, *, propose: bool) -> _ChatSessionPolicy:
    """Resolve interactive chat session capability & rotation policy.

    Active strategy (Option A): live server-side gating. OpenCode sessions carry static per-view
    permissions so toggling Propose / Allow annotations never resets the session or busts prompt
    cache; agent_app.py enforces chats.propose_enabled fail-closed on every mutating call.

    To swap back to session-rotation gating (Option B), replace the two assignments below with:
      agent = "manuscript-chat" if kind == "manuscript" else (("analyst-propose" if propose else "analyst") if kind == "synth" else "litdesk-chat")
      session_propose = bool(propose)
    and bump the policy_sig version (`"v"`).
    """
    _ = propose
    agent = "manuscript-chat" if kind == "manuscript" else ("analyst-propose" if kind == "synth" else "litdesk-chat")
    session_propose = True
    return _ChatSessionPolicy(
        agent=agent,
        session_propose=session_propose,
        policy_sig=canonical_digest({"agent": agent, "session_propose": session_propose, "v": 7}),
    )


def _chat_permissions(
    *,
    kind: str,
    propose: bool,
    source_id: str | None = None,
    attachment_ids: tuple[str, ...] | list[str] = (),
    search_library: bool = False,
    allowed_paper_ids: list[str] | None = None,
) -> list[dict[str, str]]:
    """Build gate-verified permission rules for litdesk-chat / analyst / analyst-propose / manuscript-chat sessions.

    Reader and Manuscript chats deny raw filesystem `read` and use server-scoped `litkit_source_read`.
    Interactive chat capability ceilings are selected via `_chat_session_policy` (Option A: static per-view
    permissions so toggling `Search library`, `Propose`, or `Allow annotations` takes effect live in
    `agent_app.py` via turn-scoped `chats.propose_enabled` without resetting the OpenCode session).
    """
    _ = (source_id, attachment_ids, search_library, allowed_paper_ids)
    _allow_mcp = lambda tools: [{"action": f"litkit_{t}", "resource": "*", "effect": "allow"} for t in tools]
    _allow_skills = lambda skills: [{"action": "skill", "resource": s, "effect": "allow"} for s in skills]
    if kind == "manuscript":
        rules: list[dict[str, str]] = [
            {"action": "*", "resource": "*", "effect": "deny"},
            *_allow_skills(_MANUSCRIPT_SKILLS),
            *_allow_mcp(_MANUSCRIPT_CHAT_MCP),
        ]
        if propose:
            rules.extend(_allow_mcp(_MANUSCRIPT_PROPOSE_MCP))
        return rules
    if kind == "reader":
        rules = [
            {"action": "*", "resource": "*", "effect": "deny"},
            {"action": "skill", "resource": "lit-ask", "effect": "allow"},
            *(_allow_skills(_READER_PROPOSE_SKILLS) if propose else ()),
            {"action": "subagent", "resource": "visualizer", "effect": "allow"},
            *_allow_mcp(_READ_MCP),
        ]
        if propose:
            rules.extend(_allow_mcp(_CHAT_PROPOSE_MCP))
        return rules
    rules = [
        {"action": "*", "resource": "*", "effect": "deny"},
        {"action": "read", "resource": "sources/papers/*", "effect": "allow"},
        {"action": "read", "resource": ".*", "effect": "deny"},
        {"action": "read", "resource": "*/.*", "effect": "deny"},
        {"action": "read", "resource": "*.env*", "effect": "deny"},
        {"action": "read", "resource": "sources/manuscripts/*", "effect": "deny"},
        {"action": "skill", "resource": "lit-ask", "effect": "allow"},
    ]
    if propose:
        rules.extend([
            *_allow_skills(_SYNTH_PROPOSE_SKILLS),
            {"action": "subagent", "resource": "visualizer", "effect": "allow"},
        ])
    rules.extend(_allow_mcp(_READ_MCP))
    if propose:
        rules.extend(_allow_mcp(_SYNTH_PROPOSE_MCP))
    return rules


def _resolve_chat_library_scope(
    ws: Workspace,
    *,
    kind: str,
    source_id: str | None,
    scope: dict[str, Any],
) -> tuple[bool, list[str] | None, list[str] | None]:
    """Resolve opt-in library cross-read scope for Reader/Manuscript chats.

    Returns (search_library_enabled, allowed_paper_ids_or_None, extra_library_paper_ids_or_None).
    """
    if kind == "synth":
        return True, None, None
    enabled = bool(scope.get("search_library", False))
    if not enabled:
        return False, ([source_id] if (kind == "reader" and source_id) else []), []
    lib_cols = [str(c).strip() for c in (scope.get("collections") or []) if str(c).strip()]
    lib_srcs = [str(s).strip() for s in (scope.get("sources") or []) if str(s).strip()]
    if not lib_cols and not lib_srcs:
        return True, None, None
    resolved = search.resolve_scope(ws, {"collections": lib_cols, "sources": lib_srcs}) or []
    if kind == "reader" and source_id:
        allowed = list(dict.fromkeys([source_id, *resolved]))
    else:
        allowed = list(dict.fromkeys(resolved))
    return True, allowed, resolved

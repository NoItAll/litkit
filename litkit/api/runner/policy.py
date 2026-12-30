"""Runner command constants, chat session policy, permission rules, and library scope resolution."""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from typing import Any

from ...agent import _tool_error_suffix, is_permission_error
from ...models import canonical_digest
from ...services.workspace import Workspace
from .._scope import resolve_grading_research_scope, resolve_library_scope
from ..agent_app import AGENT_TOOL_ALLOWLIST

RUNNER_LOGGER = logging.getLogger("litkit.api.agent_runner")

ALLOWED_COMMANDS = frozenset({"read", "code", "propose", "verify", "query", "discuss", "brainstorm", "criticize", "counterfactual", "devil", "inbox", "lint"})
_TRANSCRIPT_EXTRACT = frozenset({"findings", "questions", "assumptions", "future_work", "definitions", "critique"})  # mirrored in SOURCE_EXTRACT_ENTRIES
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

_VERIFY_MANUSCRIPT_RE = re.compile(r"(?:^|\s)--manuscript(?:\s|=|\Z)")


def is_grading_verify_job(cmd: str | None, args_text: str | None) -> bool:
    """True when a job is a Grading Mode `/verify --manuscript ...` run."""
    return (cmd or "") == "verify" and bool(_VERIFY_MANUSCRIPT_RE.search(str(args_text or "")))


def merge_subagent_permission_errors(
    tools: list[dict[str, Any]],
    sub_errors: list[str],
    *,
    context_label: str,
    sid: str,
    extra_fields: str = "",
) -> list[dict[str, Any]]:
    """Append uncaptured subagent permission errors onto `tools` and emit a structured warning if any occurred."""
    for sub_msg in dict.fromkeys(sub_errors):
        if not is_permission_error(sub_msg):
            continue
        sub_prefix = sub_msg.split(":", 1)[0] if ":" in sub_msg else ""
        already_captured = any(
            t.get("permission_denied") and (
                sub_msg in str(t.get("title") or "")
                or (sub_prefix and str(t.get("tool") or "").split(":", 1)[0] == sub_prefix)
            )
            for t in tools
        )
        if not already_captured:
            tools.append({
                "tool": "subagent",
                "status": "error",
                "title": sub_msg[:300],
                "permission_denied": True,
            })
    perm_tools = [
        t for t in tools
        if (
            bool(t["permission_denied"])
            if "permission_denied" in t
            else (t.get("status") == "error" and is_permission_error(_tool_error_suffix(t.get("title"))))
        )
    ]
    if perm_tools:
        RUNNER_LOGGER.warning(
            "%s encountered %d permission problem(s): %ssid=%s tools=%s",
            context_label,
            len(perm_tools),
            extra_fields,
            sid,
            ", ".join(f"{t.get('tool')}: {t.get('title')}" for t in perm_tools[:5]),
        )
    return perm_tools


@dataclass(frozen=True)
class _ChatSessionPolicy:
    """Single strategy seam governing interactive chat agent, OpenCode permissions, and session rotation."""

    agent: str
    session_propose: bool
    policy_sig: str
    use_agent_permissions: bool = True


def _chat_session_policy(kind: str, *, propose: bool) -> _ChatSessionPolicy:
    """Resolve interactive chat session capability & rotation policy.

    Active strategy (Option A): live server-side gating with agent-defined OpenCode permissions.
    Sessions omit session-level `permissions` on `POST /api/session` because in OpenCode v2.5.1,
    session-scoped `permissions` are inherited by child/subagent sessions (such as `visualizer`)
    and evaluated last-match-wins AFTER the subagent's own `.md` permissions, which previously
    stripped `skill: lit-viz` and `litkit_viz_save`/`litkit_viz_export` from `visualizer`.
    Omitting session `permissions` lets the immutable `:ro` agent `.md` files govern OpenCode
    permissions without resetting sessions or busting prompt cache when toggling Propose /
    Allow annotations, while `agent_app.py` enforces live server-side gating (`chats.propose_enabled`
    and chat scope) fail-closed on every call.

    To swap back to session-rotation gating with explicit session permissions (Option B), replace
    the assignments below with:
      agent = "manuscript-chat" if kind == "manuscript" else (("analyst-propose" if propose else "analyst") if kind == "synth" else "litdesk-chat")
      session_propose = bool(propose)
      use_agent_permissions = False
    and bump the policy_sig version (`"v"`).
    """
    _ = propose
    agent = "manuscript-chat" if kind in ("manuscript", "grading") else ("analyst-propose" if kind == "synth" else "litdesk-chat")
    session_propose = True
    use_agent_permissions = True
    return _ChatSessionPolicy(
        agent=agent,
        session_propose=session_propose,
        use_agent_permissions=use_agent_permissions,
        policy_sig=canonical_digest(
            {"agent": agent, "session_propose": session_propose, "use_agent_permissions": use_agent_permissions, "v": 8}
        ),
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
    if kind in ("manuscript", "grading"):
        rules: list[dict[str, str]] = [
            {"action": "*", "resource": "*", "effect": "deny"},
            *_allow_skills(_MANUSCRIPT_SKILLS),
            {"action": "subagent", "resource": "visualizer", "effect": "allow"},
            *_allow_mcp(_MANUSCRIPT_CHAT_MCP),
        ]
        if propose and kind == "manuscript":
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
    if kind == "grading":
        lib = resolve_grading_research_scope(ws, scope)
        return lib.search_library, lib.allowed_paper_ids, lib.extra_paper_ids
    lib = resolve_library_scope(ws, source_id, scope, include_own=(kind == "reader"))
    return lib.search_library, lib.allowed_paper_ids, lib.extra_paper_ids

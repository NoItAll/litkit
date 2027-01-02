"""Agent-facing FastAPI application (:8766): mounts ONLY /agent-mcp/tools and /agent-mcp/call.

Enforces server-side X-OpenCode-Session verification, per-agent tool allowlists (never walking parent
sessions for tool auth), remote-embed input rejection, authority-free Agent*Input Pydantic DTOs,
serialized writes, and exports/ output confinement.
"""
from __future__ import annotations

import logging
import sqlite3
import threading
import time
import weakref
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from fastapi import FastAPI, Header
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from ..agent import _clean_log
from ..db import AuthorityError, ManuscriptError, record_session_parent
from ..models import (
    AgentAnnotationInput,
    AgentBlindClaimsInput,
    AgentBlindGrepInput,
    AgentBlindReviewCheckInput,
    AgentBlindSearchInput,
    AgentBlindWriteInput,
    AgentCodeAssignInput,
    AgentCodeNodeInput,
    AgentCodeReadInput,
    AgentCompareInput,
    AgentCompareShowInput,
    AgentEvalFindingInput,
    AgentEvalReadInput,
    AgentFigureDescriptionInput,
    AgentGlobInput,
    AgentGrepInput,
    AgentInboxFileInput,
    AgentItemCreateInput,
    AgentItemDropInput,
    AgentKReadInput,
    AgentKSetInput,
    AgentManuscriptGrepInput,
    AgentMethodInput,
    AgentNoteMarksInput,
    AgentNoteReadInput,
    AgentNoteWriteInput,
    AgentObjectionInput,
    AgentPaperRQInput,
    AgentProfileFieldInput,
    AgentProposalInput,
    AgentQuoteInput,
    AgentRelationInput,
    AgentReviewGridInput,
    AgentReviewIncludeInput,
    AgentReviewRefInput,
    AgentRQCoverageInput,
    AgentSearchInput,
    AgentSourceCardInput,
    AgentSourceGetInput,
    AgentSourceReadInput,
    AgentSummaryInput,
    AgentVizExportInput,
    AgentVizReadInput,
    AgentVizSaveInput,
    AgentWorkInput,
    AgentWorkspaceListInput,
    StrictModel,
)
from ..services import Workspace, refuse_remote
from ._agent_policy import chat_scope_policy, visualizer_parent_policy
from ._mcp_handlers import _DispatchCtx, _build_tool_handlers, _compact_schema

AGENT_MCP_LOGGER = logging.getLogger("litkit.api.agent_app")

# Canonical per-agent tool allowlists (single source of truth shared with opencode/agents/*.md & docs/AGENT_ACCESS.md)
BLIND_BASE = frozenset({"blind_search", "blind_grep", "quote"})
READ_TOOLS = frozenset({
    "search", "grep", "glob", "k_read", "source_get", "source_read",
    "review_grid", "workspace_list", "viz_read",
})
CODE_READ_TOOLS = frozenset({"code_read"})
CODE_WRITE_TOOLS = frozenset({"code_node_add", "code_assign"})
BUILD_TOOLS = (READ_TOOLS - frozenset({"viz_read"})) | CODE_READ_TOOLS | CODE_WRITE_TOOLS | frozenset({
    "note_read", "note_write", "annotate", "quote", "k_add", "k_link", "k_set", "k_drop", "work_add", "method_add",
    "paper_profile", "paper_card", "paper_rq_add", "paper_rq_coverage", "paper_summary_set", "describe",
    "propose", "review_include", "compare_show", "compare_set",
})
AGENT_TOOL_ALLOWLIST: dict[str, frozenset[str]] = {
    "helper": frozenset(),
    "inbox": frozenset({"inbox_list", "inbox_file"}),
    "second-reader": BLIND_BASE | frozenset({"blind_review_check", "blind_write"}),
    "blind-auditor": BLIND_BASE | frozenset({"blind_claims", "objection"}),
    "visualizer": frozenset({"viz_read", "viz_save", "viz_export"}),
    "point-checker": READ_TOOLS | frozenset({"note_read", "note_marks"}),
    "verifier": READ_TOOLS | frozenset({"objection"}),
    "verify": READ_TOOLS | frozenset({"eval_read", "eval_record", "review_compare", "manuscript_grep"}),
    "manuscript-chat": READ_TOOLS | frozenset({"eval_read", "manuscript_grep", "annotate", "eval_record"}),
    "plan": READ_TOOLS | CODE_READ_TOOLS,
    "analyst": READ_TOOLS | CODE_READ_TOOLS | frozenset({"note_read"}),
    "analyst-propose": READ_TOOLS | CODE_READ_TOOLS | frozenset({
        "note_read", "note_write", "annotate", "k_add", "k_link", "k_set", "paper_rq_coverage", "paper_summary_set", "propose",
        "compare_show", "compare_set",
    }),
    "coder": READ_TOOLS | CODE_READ_TOOLS | CODE_WRITE_TOOLS | frozenset({"quote", "propose"}),
    "litdesk-chat": READ_TOOLS | CODE_READ_TOOLS | CODE_WRITE_TOOLS | frozenset({
        "note_read", "note_write", "annotate", "quote", "k_add", "k_link", "k_set", "work_add", "method_add", "paper_profile",
        "paper_card", "paper_rq_add", "paper_rq_coverage", "paper_summary_set", "describe", "propose",
    }),
    "extractor": READ_TOOLS | frozenset({
        "quote", "k_add", "k_link", "k_set", "work_add", "method_add", "paper_profile", "paper_card",
        "paper_rq_add", "paper_rq_coverage", "paper_summary_set", "describe", "propose",
    }),
    "lint": READ_TOOLS | frozenset({"quote", "k_set", "k_drop", "propose"}),
    "build": BUILD_TOOLS,
    "general": BUILD_TOOLS,
}
_SESSION_CACHE_MAX = 1024
_SESSION_CACHE_TTL = 15.0


@dataclass(frozen=True)
class ToolSpec:
    """Single source of truth for an agent MCP tool's metadata, schema DTO, and dispatch flags."""

    name: str
    description: str
    dto: type[StrictModel] | None = None
    mutating: bool = False
    workspace_wide: bool = False
    validate_in_dispatch: bool = True

    def schema(self) -> dict[str, Any]:
        return _obj_schema({}) if self.dto is None else self.dto.model_json_schema()


_TOOL_SPECS: tuple[ToolSpec, ...] = (
    # Inbox
    ToolSpec("inbox_list", "List waiting PDFs in inbox/ with capped page-1 text"),
    ToolSpec("inbox_file", "File one inbox PDF with page-1 verified bibliographic metadata", AgentInboxFileInput, mutating=True),
    # Search & Source Reading
    ToolSpec(
        "search",
        "Hybrid BM25 + embedding search over non-manuscript units (optional source_id, unit_types, lexical, limit; includes prev_text/next_text context paragraphs by default; pass context=false to omit)",
        AgentSearchInput,
    ),
    ToolSpec(
        "blind_search",
        "Blind search over paper chunks/captions only (no items or AI descriptions; optional source_id; includes prev_text/next_text context paragraphs by default)",
        AgentBlindSearchInput,
    ),
    ToolSpec(
        "grep",
        "Regex search over workspace units (subprocess-isolated; optional source_id, unit_types, limit)",
        AgentGrepInput,
    ),
    ToolSpec(
        "blind_grep",
        "Blind regex search over paper chunks/captions only (optional source_id, limit)",
        AgentBlindGrepInput,
    ),
    ToolSpec("glob", "List non-hidden files under sources/papers/", AgentGlobInput),
    ToolSpec(
        "source_get",
        "List non-manuscript sources (omit ref; supports optional offset/limit) or show one source's metadata, card, passages & methods by id or slug (pass ref)",
        AgentSourceGetInput,
    ),
    ToolSpec(
        "source_read",
        "Read a bounded line range of an extracted source's raw.md or tables/<name>.md (enforced against active chat scope)",
        AgentSourceReadInput,
    ),
    # Knowledge & Quotes
    ToolSpec(
        "k_read",
        "Read knowledge items: omit item_id to list (optional kind, claim_type, synthesized, source_id, review_id, active_only, compact, offset, limit); pass item_id to show one item, or item_id with impact=true for downstream items resting on it",
        AgentKReadInput,
    ),
    ToolSpec(
        "quote",
        "Record a verbatim quote verified against raw.md/tables (from the paper body — Results, Discussion, Methods, or tables — never the Abstract). "
        "The optional label marks a passage that stands for itself: limitation, assumption, future-work, definition, or critique (your criticism in `note`; never evidence).",
        AgentQuoteInput,
        mutating=True,
    ),
    ToolSpec(
        "k_add",
        "Create a grounded knowledge item: finding (this paper's own result; optional claim_type for a built-in/custom claim type), cited (claim attributed to another work "
        "via about_work_id), synthesized (cross-paper synthesis over >=2 items; attach optional claim_type such as future-work, limitation, assumption, definition, or custom slug), model (with model_type: explanation = how "
        "things relate and why, or process = what to do in which order — NEVER an AI/ML model or architecture like "
        "GPT-4, BERT, or a Transformer), or question (workspace-level open RQ — never a paper's own RQ; use paper_rq_add for that; set synthesized=true for a synthesized open question). "
        "Ground paper claims and syntheses in the paper body (Results, Discussion, Methods, tables) or pre-extracted claims of an appropriate category — never the Abstract.",
        AgentItemCreateInput,
        mutating=True,
    ),
    ToolSpec("k_set", "Update an agent-owned knowledge item (refuses human-owned items)", AgentKSetInput, mutating=True),
    ToolSpec(
        "k_link",
        "Create a relation between knowledge items; `supports`/`contests` run from a claim (src) to the evidence it rests on or conflicts with (dst), `answers` from a claim to a question",
        AgentRelationInput,
        mutating=True,
    ),
    ToolSpec("k_drop", "Drop an agent-owned item (or propose drop if human-owned/linked)", AgentItemDropInput, mutating=True),
    ToolSpec("objection", "Record a verifier/blind-auditor objection on an item", AgentObjectionInput, mutating=True),
    # Source Metadata, Works, Methods, Comparisons & Workspace
    ToolSpec("paper_profile", "Set an agent-owned study profile field (PICOTS: population, intervention, comparison, outcome, time, setting, design) or paper type label (field='type')", AgentProfileFieldInput, mutating=True),
    ToolSpec("paper_card", "Set a source card", AgentSourceCardInput, mutating=True),
    ToolSpec("paper_rq_add", "Record what this paper itself sets out to do (pq-, distinct from workspace rq-): a question it states or, failing that, its quoted aim sentence", AgentPaperRQInput, mutating=True),
    ToolSpec("paper_rq_coverage", "Record whether a source addresses a workspace question (rq-), for transcripts with the passages that do", AgentRQCoverageInput, mutating=True),
    ToolSpec("paper_summary_set", "Save a targeted focus summary (lead only)", AgentSummaryInput, mutating=True),
    ToolSpec("work_add", "Record a work cited by a source", AgentWorkInput, mutating=True),
    ToolSpec("method_add", "Record a method this source uses, compares or introduces: a technique, algorithm or AI model (not a claim). One record is shared by all sources; a similar existing name is reported back", AgentMethodInput, mutating=True),
    ToolSpec("compare_show", "Show what the explanations, processes and methods for a question can do, and which cells are filled", AgentCompareShowInput),
    ToolSpec("compare_set", "Add a candidate to a question's comparison and fill one cell, with evidence. A cell the user owns is not overwritten: your value becomes a proposal", AgentCompareInput, mutating=True),
    ToolSpec(
        "workspace_list",
        "Read workspace-wide summaries/lists: kind='claim_types' | 'clusters' | 'collections' | 'methods' | 'proposals' | 'questions' | 'rq_tracking' | 'reviews' (optional offset/limit pagination; rq_tracking paginates mode_a_vault_rqs then mode_b_paper_rqs)",
        AgentWorkspaceListInput,
        workspace_wide=True,
    ),
    ToolSpec("describe", "Record an AI figure/table description (lead only)", AgentFigureDescriptionInput, mutating=True),
    ToolSpec("propose", "Submit a proposal to the unified human review queue", AgentProposalInput, mutating=True),
    # Reviews & Blind Audit
    ToolSpec(
        "review_grid",
        "Read a literature review grid (view='summary'|'rows'|'full', optional offset/limit pagination on rows, resolved question_labels, optional paper-level critiques)",
        AgentReviewGridInput,
        workspace_wide=True,
    ),
    ToolSpec("review_include", "Propose source inclusion/exclusion for a review", AgentReviewIncludeInput, mutating=True),
    ToolSpec("blind_review_check", "Read blind review setup (questions, columns, included source IDs only — no first-reader cells)", AgentBlindReviewCheckInput),
    ToolSpec(
        "blind_claims",
        "List bare claim statements for blind audit (stripped of quotes/attribution; optional source_ref/source_id, item_id, offset/limit)",
        AgentBlindClaimsInput,
    ),
    ToolSpec("blind_write", "Record blind second-reader extraction cells", AgentBlindWriteInput, mutating=True),
    ToolSpec("review_compare", "Compare blind extractions against first-reader findings", AgentReviewRefInput, mutating=True),
    # Manuscript Evaluations & Grading
    ToolSpec(
        "eval_read",
        "Read manuscript evaluation data: view='rubrics' (or omit eval_ref) lists rubrics; view='evaluation' (default with eval_ref) returns evaluation, attachments, rubric & findings; view='citations' returns deterministic citation inventory (optional citation_ids)",
        AgentEvalReadInput,
    ),
    ToolSpec("manuscript_grep", "Subprocess-isolated regex search strictly over one manuscript dossier and its attached materials", AgentManuscriptGrepInput, validate_in_dispatch=False),
    ToolSpec("eval_record", "Record a manuscript evaluation finding", AgentEvalFindingInput, mutating=True, validate_in_dispatch=False),
    # Qualitative Coding
    ToolSpec(
        "code_read",
        "Read qualitative codebooks: omit codebook_ref to list codebooks; pass codebook_ref with view='tree' (default, optional source_id) for full tree & assignments, or view='style' (optional max_examples) for definitions, human examples & rejected notes",
        AgentCodeReadInput,
    ),
    ToolSpec("code_node_add", "Propose a new code node (depth 1..3, owner=agent, unchecked ○; never under a coded leaf)", AgentCodeNodeInput, mutating=True),
    ToolSpec("code_assign", "Assign a verbatim-verified quote to a leaf code (owner=agent, unchecked ○; never overwrites human assignments)", AgentCodeAssignInput, mutating=True),
    # Visualizations
    ToolSpec("viz_read", "List visualizations (omit slug; supports optional offset/limit) or show the spec and layout of one saved visualization (pass slug)", AgentVizReadInput, workspace_wide=True),
    ToolSpec("viz_save", "Save a full visualization spec (pass spec + title) or incrementally patch an existing spec (pass patch); automatically proposes an edit if targeting a human-owned slug", AgentVizSaveInput, mutating=True),
    ToolSpec("viz_export", "Export a visualization into exports/", AgentVizExportInput, mutating=True),
    # Notes & Annotations
    ToolSpec("note_read", "List research notes (omit note_ref; supports optional offset/limit) or read one research note by id or slug (pass note_ref)", AgentNoteReadInput),
    ToolSpec(
        "note_write",
        "Create a new AI-owned research note (mode='create') or append/replace an existing AI-owned note (never overwrites human-owned notes). Use for working Markdown notes/drafts, not for single-passage PDF highlights or canonical evidence.",
        AgentNoteWriteInput,
        mutating=True,
    ),
    ToolSpec(
        "annotate",
        "Insert an AI-owned highlight + annotation note anchored to a verbatim passage on a paper, transcript, manuscript, or attached material (colors: yellow=important, green=useful/support, red=doubt/issue, blue=question/unclear).",
        AgentAnnotationInput,
        mutating=True,
    ),
    ToolSpec("note_marks", "Attach point-check marks to a user note", AgentNoteMarksInput, mutating=True),
)
_TOOL_SPEC_BY_NAME: dict[str, ToolSpec] = {s.name: s for s in _TOOL_SPECS}
_WORKSPACE_WIDE_TOOLS: frozenset[str] = frozenset(s.name for s in _TOOL_SPECS if s.workspace_wide)
MUTATING_TOOLS: frozenset[str] = frozenset(s.name for s in _TOOL_SPECS if s.mutating)


class _SessionCache:
    """Thread-safe bounded TTL cache for verified OpenCode SessionInfo objects."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.entries: OrderedDict[str, tuple[float, SessionInfo]] = OrderedDict()

    def get(self, sid: str, now: float) -> SessionInfo | None:
        with self.lock:
            hit = self.entries.get(sid)
            if hit is not None and (now - hit[0]) < _SESSION_CACHE_TTL:
                self.entries.move_to_end(sid)
                return hit[1]
            self.entries.pop(sid, None)
            return None

    def put(self, sid: str, now: float, info: SessionInfo) -> None:
        with self.lock:
            self.entries[sid] = (now, info)
            self.entries.move_to_end(sid)
            while len(self.entries) > _SESSION_CACHE_MAX:
                self.entries.popitem(last=False)

    def invalidate(self, sid: str) -> None:
        with self.lock:
            self.entries.pop(sid, None)


_SESSION_CACHES: weakref.WeakSet[_SessionCache] = weakref.WeakSet()
_SESSION_CACHES_LOCK = threading.Lock()


def invalidate_session_cache(sid: str) -> None:
    """Evict `sid` from all live agent_app session caches (e.g. immediately after model switch)."""
    if not sid:
        return
    with _SESSION_CACHES_LOCK:
        caches = list(_SESSION_CACHES)
    for cache in caches:
        cache.invalidate(sid)


class ToolCallRequest(StrictModel):
    name: str
    arguments: dict[str, Any] = {}


class SessionInfo(StrictModel):
    session_id: str
    agent: str
    model: str | None = None
    allowed_tools: list[str] | None = None  # optional narrower per-session permission list (e.g. read-only /query)
    parent_id: str | None = None  # set for a subagent's session


SessionLookupFn = Callable[[str], SessionInfo | None]


def _obj_schema(props: dict[str, Any], required: tuple[str, ...] = ()) -> dict[str, Any]:
    out: dict[str, Any] = {"type": "object", "properties": props, "additionalProperties": False}
    if required:
        out["required"] = list(required)
    return out


def _tool_catalog() -> list[dict[str, Any]]:
    """Build MCP JSON Schema catalog from the single declarative `_TOOL_SPECS` registry."""
    return [
        {"name": spec.name, "description": spec.description, "inputSchema": _compact_schema(spec.schema())}
        for spec in sorted(_TOOL_SPECS, key=lambda s: s.name)
    ]


def create_agent_app(
    ws: Workspace,
    *,
    session_lookup: SessionLookupFn,
    on_inbox_change: Callable[[], None] | None = None,
) -> FastAPI:
    """Create the isolated agent MCP FastAPI app (:8766) mounting ONLY /agent-mcp/*."""
    app = FastAPI(title="litkit-agent-mcp", version="1.0.0", docs_url=None, redoc_url=None, openapi_url=None)
    write_lock = threading.Lock()
    session_cache = _SessionCache()
    with _SESSION_CACHES_LOCK:
        _SESSION_CACHES.add(session_cache)
    app.state.session_cache = session_cache
    app.state.invalidate_session_cache = session_cache.invalidate
    handlers = _build_tool_handlers(ws, on_inbox_change=on_inbox_change, expected_tools=frozenset(_TOOL_SPEC_BY_NAME))

    def _verify_session(sid: str | None) -> SessionInfo:
        if not sid:
            raise AuthorityError("missing X-OpenCode-Session header")
        now = time.monotonic()
        hit = session_cache.get(sid, now)
        if hit is not None:
            return hit
        info = session_lookup(sid)
        if info is None:
            raise AuthorityError(f"unverified OpenCode session: {sid}")
        session_cache.put(sid, now, info)
        return info

    def _check_tool_allowed(info: SessionInfo, tool_name: str) -> None:
        role_tools = AGENT_TOOL_ALLOWLIST.get(info.agent)
        if role_tools is None or tool_name not in role_tools:
            raise AuthorityError(f"agent {info.agent!r} is not permitted to call tool {tool_name!r}")
        if info.allowed_tools is not None and tool_name not in info.allowed_tools:
            raise AuthorityError(f"session {info.session_id!r} permissions do not allow tool {tool_name!r}")

    def _dispatch(name: str, args: dict[str, Any], info: SessionInfo) -> Any:
        spec = _TOOL_SPEC_BY_NAME.get(name)
        handler = handlers.get(name)
        if spec is None or handler is None:
            raise ValueError(f"unknown tool: {name!r}")
        policy = chat_scope_policy(ws, info)
        viz_parent = visualizer_parent_policy(ws, info)
        if policy is not None:
            policy.check_tool_allowed(name, mutating=spec.mutating, workspace_wide=spec.workspace_wide)
        allowed_papers: list[str] | None = (
            list(policy.allowed_paper_ids) if (policy is not None and policy.allowed_paper_ids is not None) else None
        )
        allowed_set: set[str] | None = set(allowed_papers) if allowed_papers is not None else None
        synth_papers: list[str] | None = (
            policy.synth_allowed_paper_ids if (policy is not None and policy.kind == "synth") else None
        )
        synth_set: set[str] | None = set(synth_papers) if synth_papers is not None else None
        can_read_notes = "note_read" in AGENT_TOOL_ALLOWLIST.get(info.agent, frozenset())

        payload = spec.dto.model_validate(args) if (spec.dto is not None and spec.validate_in_dispatch) else args
        ctx = _DispatchCtx(
            info=info,
            policy=policy,
            viz_parent=viz_parent,
            allowed_papers=allowed_papers,
            allowed_set=allowed_set,
            synth_papers=synth_papers,
            synth_set=synth_set,
            can_read_notes=can_read_notes,
        )
        return handler(payload, ctx)

    @app.get("/agent-mcp/tools")
    def list_tools() -> dict[str, Any]:
        return {"tools": _tool_catalog()}

    @app.post("/agent-mcp/call")
    def call_tool(
        body: ToolCallRequest,
        x_litkit_session: str | None = Header(default=None, alias="X-Litkit-Session"),
        x_opencode_session: str | None = Header(default=None, alias="X-OpenCode-Session"),
    ) -> JSONResponse:
        info: SessionInfo | None = None
        sid_hdr = x_litkit_session or x_opencode_session
        try:
            if x_litkit_session and x_opencode_session and x_litkit_session != x_opencode_session:
                raise AuthorityError("conflicting session headers")
            info = _verify_session(sid_hdr)
            _check_tool_allowed(info, body.name)
            if info.parent_id:
                record_session_parent(ws.db, info.session_id, info.parent_id)
            if body.name in MUTATING_TOOLS:
                refuse_remote(body.arguments, where=body.name)
                with write_lock:
                    result = _dispatch(body.name, body.arguments, info)
            else:
                result = _dispatch(body.name, body.arguments, info)
            return JSONResponse({"ok": True, "result": result})
        except (AuthorityError, PermissionError) as e:
            AGENT_MCP_LOGGER.warning(
                "MCP permission denied (403): tool=%s agent=%s session=%s parent=%s error=%s",
                _clean_log(body.name),
                _clean_log(info.agent if info else "-"),
                _clean_log(sid_hdr or "-"),
                _clean_log((info.parent_id or "-") if info else "-"),
                _clean_log(e),
            )
            return JSONResponse({"ok": False, "error": str(e), "permission_denied": True}, status_code=403)
        except ManuscriptError as e:
            AGENT_MCP_LOGGER.warning(
                "MCP manuscript boundary denied (400): tool=%s agent=%s session=%s error=%s",
                _clean_log(body.name),
                _clean_log(info.agent if info else "-"),
                _clean_log(sid_hdr or "-"),
                _clean_log(e),
            )
            return JSONResponse({"ok": False, "error": str(e), "permission_denied": True}, status_code=400)
        except (ValidationError, ValueError, KeyError, TypeError, sqlite3.IntegrityError) as e:
            return JSONResponse({"ok": False, "error": f"missing argument: {e.args[0]}" if type(e) is KeyError and e.args else str(e)}, status_code=400)
        except LookupError as e:
            return JSONResponse({"ok": False, "error": str(e)}, status_code=404)
        except TimeoutError as e:
            return JSONResponse({"ok": False, "error": str(e)}, status_code=408)

    return app

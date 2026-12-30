"""Agent-facing FastAPI application (:8766): mounts ONLY /agent-mcp/tools and /agent-mcp/call.

Enforces server-side X-OpenCode-Session verification, per-agent tool allowlists (never walking parent
sessions for tool auth), remote-embed input rejection, authority-free Agent*Input Pydantic DTOs,
serialized writes, and exports/ output confinement.
"""
from __future__ import annotations

import json
import logging
import re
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
from ..export import export_artifact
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
from ..services import (
    Workspace,
    citations,
    coding,
    comparisons,
    ingest,
    knowledge,
    methods,
    notes_chats,
    proposals,
    refuse_remote,
    reviews,
    search,
    sources,
    synthesis,
)
from ..services.workspace import safe_child
from ._agent_policy import (
    active_grading_viz_context,
    chat_scope_policy,
    check_manuscript_dossier_access,
    check_reader_propose_target,
    check_source_read_policy,
    check_viz_reader_scope,
    filter_code_style_scope,
    filter_codebook_list_scope,
    filter_codebook_scope,
    filter_item_quotes_scope,
    is_reader_note_restricted,
    is_viz_reader_restricted,
    item_in_synth_scope,
    reject_critique_quotes,
    require_manuscript_session,
    require_reader_note_access,
    require_reader_own,
    require_reader_own_quote,
    resolve_optional_source_filter,
    resolve_scoped_search,
    resolve_source_id,
    session_created_note_ids,
    viz_allowed_in_reader_scope,
    viz_propose_if_human,
    visualizer_parent_policy,
)
from ._scope import grading_viz_allowed, item_in_allowed_papers

AGENT_MCP_LOGGER = logging.getLogger("litkit.api.agent_app")

_SOURCE_READ_FILE_RE = re.compile(r"^(?:raw\.md|tables/[A-Za-z0-9._-]+\.md)\Z")
_SOURCE_READ_MAX_LINES = 400
_LIST_CHAR_BUDGET = 36_000
_OBJECTION_WHO_BY_AGENT: dict[str, str] = {
    "verifier": "verifier",
    "blind-auditor": "blind_reader",
}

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
_WORKSPACE_WIDE_TOOLS = frozenset({"review_grid", "workspace_list", "viz_read"})
_BLIND_QUOTE_FIELDS = frozenset({
    "id", "source_id", "text", "locator_type", "locator", "page", "lines_json", "speaker", "rects_json", "block_id",
})
MUTATING_TOOLS = frozenset({
    "inbox_file", "annotate", "quote", "k_add", "k_set", "k_link", "k_drop", "objection", "work_add", "method_add",
    "paper_profile", "paper_card", "paper_rq_add", "paper_rq_coverage",
    "paper_summary_set", "describe", "propose", "review_include",
    "review_compare", "blind_write", "eval_record", "viz_save", "viz_export", "note_marks", "note_write",
    "code_node_add", "code_assign", "compare_set",
})
_SESSION_CACHE_MAX = 1024
_SESSION_CACHE_TTL = 15.0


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


@dataclass(frozen=True)
class _DispatchCtx:
    info: SessionInfo
    policy: dict[str, Any] | None
    viz_parent: dict[str, Any] | None
    allowed_papers: list[str] | None
    allowed_set: set[str] | None
    synth_papers: list[str] | None
    synth_set: set[str] | None
    can_read_notes: bool

    @property
    def sid(self) -> str:
        return self.info.session_id

    @property
    def model(self) -> str | None:
        return self.info.model


def _clamp_limit(val: Any, default: int | None, upper: int = 200) -> int | None:
    if val is None:
        return default
    return max(1, min(int(val), upper))


def _obj_schema(props: dict[str, Any], required: tuple[str, ...] = ()) -> dict[str, Any]:
    out: dict[str, Any] = {"type": "object", "properties": props, "additionalProperties": False}
    if required:
        out["required"] = list(required)
    return out


def _paginate_list(
    entries: list[dict[str, Any]],
    *,
    offset: Any = None,
    limit: Any = None,
    char_budget: int = _LIST_CHAR_BUDGET,
) -> list[dict[str, Any]] | dict[str, Any]:
    """Slice a list tool response at whole entries within char_budget, returning pagination metadata when paged or truncated."""
    if offset is not None:
        if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
            raise ValueError("offset must be a non-negative integer")
        off = offset
    else:
        off = 0
    if limit is not None:
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
            raise ValueError("limit must be a positive integer")
        lim: int | None = min(limit, 500)
    else:
        lim = None

    total = len(entries)
    window = entries[off : (off + lim if lim is not None else None)]
    page: list[dict[str, Any]] = []
    used = 2  # []
    for item in window:
        piece = len(json.dumps(item, ensure_ascii=False, separators=(",", ":"))) + (1 if page else 0)
        if page and used + piece > char_budget:
            break
        page.append(item)
        used += piece

    next_offset = off + len(page)
    truncated = next_offset < total
    if offset is None and limit is None and not truncated:
        return page
    return {
        "items": page,
        "total": total,
        "offset": off,
        "shown": len(page),
        "truncated": truncated,
        "next_offset": next_offset if truncated else None,
        "notice": (
            f"{len(page)} of {total} shown (offset={off}); continue with offset={next_offset}"
            if truncated
            else f"{len(page)} of {total} shown (offset={off}, end of list)"
        ),
    }


def _compact_schema(obj: Any, *, in_properties: bool = False) -> Any:
    """Recursively strip verbose Pydantic JSON Schema metadata 'title' strings while preserving real property names."""
    if isinstance(obj, dict):
        out: dict[str, Any] = {}
        for k, v in obj.items():
            if not in_properties and k == "title" and isinstance(v, str):
                continue
            out[k] = _compact_schema(v, in_properties=(not in_properties and k == "properties"))
        return out
    if isinstance(obj, list):
        return [_compact_schema(v) for v in obj]
    return obj


def _compact_source_summary(src: dict[str, Any]) -> dict[str, Any]:
    """Return a compact, cache-friendly summary for source_get() listing (pass ref to source_get for full hydration)."""
    card = src.get("card") if isinstance(src.get("card"), dict) else {}
    return {
        "id": src["id"],
        "slug": src["slug"],
        "kind": src["kind"],
        "title": src.get("title") or "",
        "authors": src.get("authors") or [],
        "year": src.get("year"),
        "venue": src.get("venue") or "",
        "doi": src.get("doi") or "",
        "pages": src.get("pages") or 0,
        "collections": src.get("collections") or [],
        "read_mode": card.get("read_mode") or "",
        "summary": str(card.get("summary") or "")[:240],
    }


def _compact_item_for_list(item: dict[str, Any]) -> dict[str, Any]:
    """Strip verbose digest/quote bodies for compact list and review-grid row views while preserving exact locators."""
    out = {k: v for k, v in item.items() if k not in ("current_sig", "check_sig", "free_text")}
    if isinstance(item.get("quotes"), list):
        out["quotes"] = [
            {
                k: q[k]
                for k in ("id", "source_id", "page", "lines", "speaker", "locator")
                if q.get(k) is not None and q.get(k) != ""
            }
            for q in item["quotes"]
            if isinstance(q, dict)
        ]
    return out


def _attach_paged_rows(base: dict[str, Any], rows: list[dict[str, Any]], dto: AgentReviewGridInput) -> dict[str, Any]:
    paged = _paginate_list(rows, offset=dto.offset, limit=dto.limit, char_budget=28_000)
    out = {**base, "rows": paged["items"] if isinstance(paged, dict) else paged}
    if isinstance(paged, dict):
        out["rows_pagination"] = {k: v for k, v in paged.items() if k != "items"}
    return out


def _tool_catalog() -> list[dict[str, Any]]:
    """Build MCP JSON Schema catalog from authority-free Agent*Input models."""
    schemas: dict[str, tuple[str, dict[str, Any]]] = {
        "inbox_list": ("List waiting PDFs in inbox/ with capped page-1 text", _obj_schema({})),
        "inbox_file": ("File one inbox PDF with page-1 verified bibliographic metadata", AgentInboxFileInput.model_json_schema()),
        "search": (
            "Hybrid BM25 + embedding search over non-manuscript units (optional source_id, unit_types, lexical, limit; includes prev_text/next_text context paragraphs by default; pass context=false to omit)",
            AgentSearchInput.model_json_schema(),
        ),
        "blind_search": (
            "Blind search over paper chunks/captions only (no items or AI descriptions; optional source_id; includes prev_text/next_text context paragraphs by default)",
            AgentBlindSearchInput.model_json_schema(),
        ),
        "grep": (
            "Regex search over workspace units (subprocess-isolated; optional source_id, unit_types, limit)",
            AgentGrepInput.model_json_schema(),
        ),
        "blind_grep": (
            "Blind regex search over paper chunks/captions only (optional source_id, limit)",
            AgentBlindGrepInput.model_json_schema(),
        ),
        "glob": ("List non-hidden files under sources/papers/", AgentGlobInput.model_json_schema()),
        "source_get": (
            "List non-manuscript sources (omit ref; supports optional offset/limit) or show one source's metadata, card, passages & methods by id or slug (pass ref)",
            AgentSourceGetInput.model_json_schema(),
        ),
        "source_read": (
            "Read a bounded line range of an extracted source's raw.md or tables/<name>.md (enforced against active chat scope)",
            AgentSourceReadInput.model_json_schema(),
        ),
        "k_read": (
            "Read knowledge items: omit item_id to list (optional kind, claim_type, source_id, review_id, active_only, compact, offset, limit); pass item_id to show one item, or item_id with impact=true for downstream items resting on it",
            AgentKReadInput.model_json_schema(),
        ),
        "quote": (
            "Record a verbatim quote verified against raw.md/tables (from the paper body — Results, Discussion, Methods, or tables — never the Abstract). "
            "The optional label marks a passage that stands for itself: limitation, assumption, future-work, definition, or critique (your criticism in `note`; never evidence).",
            AgentQuoteInput.model_json_schema(),
        ),
        "k_add": (
            "Create a grounded knowledge item: finding (this paper's own result; optional claim_type for a workspace custom claim type), cited (claim attributed to another work "
            "via about_work_id), synthesized (cross-paper synthesis over >=2 items), model (with model_type: explanation = how "
            "things relate and why, or process = what to do in which order — NEVER an AI/ML model or architecture like "
            "GPT-4, BERT, or a Transformer), or question (workspace-level open RQ — never a paper's own RQ; use paper_rq_add for that). "
            "Ground paper claims and syntheses in the paper body (Results, Discussion, Methods, tables) or pre-extracted claims of an appropriate category — never the Abstract.",
            AgentItemCreateInput.model_json_schema(),
        ),
        "k_set": ("Update an agent-owned knowledge item (refuses human-owned items)", AgentKSetInput.model_json_schema()),
        "k_link": ("Create a relation between knowledge items; `supports`/`contests` run from a claim (src) to the evidence it rests on or conflicts with (dst), `answers` from a claim to a question", AgentRelationInput.model_json_schema()),
        "k_drop": ("Drop an agent-owned item (or propose drop if human-owned/linked)", AgentItemDropInput.model_json_schema()),
        "objection": ("Record a verifier/blind-auditor objection on an item", AgentObjectionInput.model_json_schema()),
        "paper_profile": ("Set an agent-owned study profile field (PICOTS: population, intervention, comparison, outcome, time, setting, design) or paper type label (field='type')", AgentProfileFieldInput.model_json_schema()),
        "paper_card": ("Set a source card", AgentSourceCardInput.model_json_schema()),
        "paper_rq_add": ("Record what this paper itself sets out to do (pq-, distinct from workspace rq-): a question it states or, failing that, its quoted aim sentence", AgentPaperRQInput.model_json_schema()),
        "paper_rq_coverage": ("Record whether a source addresses a workspace question (rq-), for transcripts with the passages that do", AgentRQCoverageInput.model_json_schema()),
        "paper_summary_set": ("Save a targeted focus summary (lead only)", AgentSummaryInput.model_json_schema()),
        "work_add": ("Record a work cited by a source", AgentWorkInput.model_json_schema()),
        "method_add": ("Record a method this source uses, compares or introduces: a technique, algorithm or AI model (not a claim). One record is shared by all sources; a similar existing name is reported back", AgentMethodInput.model_json_schema()),
        "compare_show": ("Show what the explanations, processes and methods for a question can do, and which cells are filled", AgentCompareShowInput.model_json_schema()),
        "compare_set": ("Add a candidate to a question's comparison and fill one cell, with evidence. A cell the user owns is not overwritten: your value becomes a proposal", AgentCompareInput.model_json_schema()),
        "workspace_list": (
            "Read workspace-wide summaries/lists: kind='claim_types' | 'clusters' | 'collections' | 'methods' | 'proposals' | 'questions' | 'rq_tracking' | 'reviews' (optional offset/limit for list kinds)",
            AgentWorkspaceListInput.model_json_schema(),
        ),
        "describe": ("Record an AI figure/table description (lead only)", AgentFigureDescriptionInput.model_json_schema()),
        "propose": ("Submit a proposal to the unified human review queue", AgentProposalInput.model_json_schema()),
        "review_grid": (
            "Read a literature review grid (view='summary'|'rows'|'full', optional offset/limit pagination on rows, resolved question_labels, optional paper-level critiques)",
            AgentReviewGridInput.model_json_schema(),
        ),
        "review_include": ("Propose source inclusion/exclusion for a review", AgentReviewIncludeInput.model_json_schema()),
        "blind_review_check": ("Read blind review setup (questions, columns, included source IDs only — no first-reader cells)", AgentBlindReviewCheckInput.model_json_schema()),
        "blind_claims": (
            "List bare claim statements for blind audit (stripped of quotes/attribution; optional source_ref/source_id, item_id, offset/limit)",
            AgentBlindClaimsInput.model_json_schema(),
        ),
        "blind_write": ("Record blind second-reader extraction cells", AgentBlindWriteInput.model_json_schema()),
        "review_compare": ("Compare blind extractions against first-reader findings", AgentReviewRefInput.model_json_schema()),
        "eval_read": (
            "Read manuscript evaluation data: view='rubrics' (or omit eval_ref) lists rubrics; view='evaluation' (default with eval_ref) returns evaluation, attachments, rubric & findings; view='citations' returns deterministic citation inventory (optional citation_ids)",
            AgentEvalReadInput.model_json_schema(),
        ),
        "manuscript_grep": ("Subprocess-isolated regex search strictly over one manuscript dossier and its attached materials", AgentManuscriptGrepInput.model_json_schema()),
        "eval_record": ("Record a manuscript evaluation finding", AgentEvalFindingInput.model_json_schema()),
        "code_read": (
            "Read qualitative codebooks: omit codebook_ref to list codebooks; pass codebook_ref with view='tree' (default, optional source_id) for full tree & assignments, or view='style' (optional max_examples) for definitions, human examples & rejected notes",
            AgentCodeReadInput.model_json_schema(),
        ),
        "code_node_add": ("Propose a new code node (depth 1..3, owner=agent, unchecked ○; never under a coded leaf)", AgentCodeNodeInput.model_json_schema()),
        "code_assign": ("Assign a verbatim-verified quote to a leaf code (owner=agent, unchecked ○; never overwrites human assignments)", AgentCodeAssignInput.model_json_schema()),
        "viz_read": ("List visualizations (omit slug; supports optional offset/limit) or show the spec and layout of one saved visualization (pass slug)", AgentVizReadInput.model_json_schema()),
        "viz_save": ("Save a full visualization spec (pass spec + title) or incrementally patch an existing spec (pass patch); automatically proposes an edit if targeting a human-owned slug", AgentVizSaveInput.model_json_schema()),
        "viz_export": ("Export a visualization into exports/", AgentVizExportInput.model_json_schema()),
        "note_read": ("List research notes (omit note_ref; supports optional offset/limit) or read one research note by id or slug (pass note_ref)", AgentNoteReadInput.model_json_schema()),
        "note_write": (
            "Create a new AI-owned research note (mode='create') or append/replace an existing AI-owned note (never overwrites human-owned notes). Use for working Markdown notes/drafts, not for single-passage PDF highlights or canonical evidence.",
            AgentNoteWriteInput.model_json_schema(),
        ),
        "annotate": (
            "Insert an AI-owned highlight + annotation note anchored to a verbatim passage on a paper, transcript, manuscript, or attached material (colors: yellow=important, green=useful/support, red=doubt/issue, blue=question/unclear).",
            AgentAnnotationInput.model_json_schema(),
        ),
        "note_marks": ("Attach point-check marks to a user note", AgentNoteMarksInput.model_json_schema()),
    }
    return [{"name": k, "description": desc, "inputSchema": _compact_schema(schema)} for k, (desc, schema) in sorted(schemas.items())]


def _build_tool_handlers(
    ws: Workspace,
    *,
    on_inbox_change: Callable[[], None] | None = None,
) -> dict[str, tuple[type[StrictModel] | None, Callable[[Any, _DispatchCtx], Any]]]:
    """Build the domain-organized MCP tool handler dispatch table."""

    def _own_source_call(ctx: _DispatchCtx, source_id: str, what: str, fn: Callable[[], Any]) -> Any:
        require_reader_own(ws, ctx.policy, source_id, what)
        return fn()

    # --- Inbox ---
    def _h_inbox_list(_dto: Any, _ctx: _DispatchCtx) -> Any:
        return ingest.inbox_list(ws, include_manuscripts=False)

    def _h_inbox_file(dto: AgentInboxFileInput, ctx: _DispatchCtx) -> Any:
        res = ingest.inbox_file(
            ws,
            dto.inbox_id,
            title=dto.title,
            authors=dto.authors,
            year=dto.year,
            venue=dto.venue,
            doi=dto.doi,
            actor="agent",
            model=ctx.model,
            session_id=ctx.sid,
        )
        if on_inbox_change is not None:
            on_inbox_change()
        return res

    # --- Search & Source Reading ---
    def _h_search(dto: AgentSearchInput, ctx: _DispatchCtx) -> Any:
        lim = _clamp_limit(dto.limit, None)
        eff_sources, include_unlinked, utypes, empty_mode = resolve_scoped_search(
            ws,
            source_id=dto.source_id,
            unit_types=dto.unit_types,
            can_read_notes=ctx.can_read_notes,
            allowed_papers=ctx.allowed_papers,
            allowed_set=ctx.allowed_set,
            synth_papers=ctx.synth_papers,
        )
        if empty_mode is not None:
            return {"hits": [], "total": 0, "mode": empty_mode}
        return search.search_workspace(
            ws,
            dto.query,
            limit=lim,
            source_ids=eff_sources,
            include_unlinked=include_unlinked,
            unit_types=utypes,
            lexical=dto.lexical,
            context=dto.context,
        )

    def _h_blind_search(dto: AgentBlindSearchInput, _ctx: _DispatchCtx) -> Any:
        lim = _clamp_limit(dto.limit, None)
        req_sid = resolve_optional_source_filter(ws, dto.source_id)
        bscope = {"sources": [req_sid]} if req_sid is not None else None
        return search.search_workspace(
            ws, dto.query, limit=lim, scope=bscope, unit_types=["chunk", "figure"], blind=True, context=dto.context
        )

    def _h_grep(dto: AgentGrepInput, ctx: _DispatchCtx) -> Any:
        lim = _clamp_limit(dto.limit, 100)
        eff_sources, include_unlinked, utypes, empty_mode = resolve_scoped_search(
            ws,
            source_id=dto.source_id,
            unit_types=dto.unit_types,
            can_read_notes=ctx.can_read_notes,
            allowed_papers=ctx.allowed_papers,
            allowed_set=ctx.allowed_set,
            synth_papers=ctx.synth_papers,
        )
        if empty_mode is not None:
            return []
        return search.grep_workspace(
            ws, dto.pattern, source_ids=eff_sources, include_unlinked=include_unlinked, unit_types=utypes, limit=lim
        )

    def _h_blind_grep(dto: AgentBlindGrepInput, _ctx: _DispatchCtx) -> Any:
        lim = _clamp_limit(dto.limit, 100)
        req_sid = resolve_optional_source_filter(ws, dto.source_id)
        bscope = {"sources": [req_sid]} if req_sid is not None else None
        return search.grep_workspace(ws, dto.pattern, scope=bscope, unit_types=["chunk", "figure"], blind=True, limit=lim)

    def _h_glob(dto: AgentGlobInput, ctx: _DispatchCtx) -> Any:
        paths = search.glob_sources(ws, dto.pattern)
        eff_glob_set = ctx.allowed_set if ctx.allowed_set is not None else ctx.synth_set
        if eff_glob_set is None:
            return paths
        out_paths: list[str] = []
        for p in paths:
            parts = str(p).split("/")
            pid = parts[2] if len(parts) >= 3 and parts[0] == "sources" and parts[1] == "papers" else (parts[0] if parts else "")
            if pid in eff_glob_set:
                out_paths.append(p)
        return out_paths

    def _h_source_get(dto: AgentSourceGetInput, ctx: _DispatchCtx) -> Any:
        if dto.ref is not None:
            src = sources.get_source(ws, dto.ref)
            check_source_read_policy(ws, src, ctx.info, ctx.policy, ctx.allowed_set, verb="inspect")
            labelled = ws.db.conn.execute(
                "SELECT id, label, text, note, check_state FROM quotes WHERE source_id = ? AND label != '' ORDER BY label, created_at",
                (src["id"],),
            ).fetchall()
            safe_src = {k: v for k, v in src.items() if k not in ("abstract_text", "abstract_status")}
            return {
                **safe_src,
                "passages": [dict(q) for q in labelled],
                "methods": [{"id": m["id"], "name": m["name"]} for m in methods.list_methods(ws, source_id=src["id"])],
            }
        if ctx.policy is not None and ctx.policy["kind"] in ("manuscript", "grading") and not ctx.policy["search_library"]:
            raise AuthorityError("library search is disabled for this chat")
        all_srcs = sources.list_sources(ws, include_manuscripts=False)
        eff_src_set = ctx.allowed_set if ctx.allowed_set is not None else ctx.synth_set
        filtered = [s for s in all_srcs if s["id"] in eff_src_set] if eff_src_set is not None else all_srcs
        return _paginate_list([_compact_source_summary(s) for s in filtered], offset=dto.offset, limit=dto.limit)

    def _h_source_read(dto: AgentSourceReadInput, ctx: _DispatchCtx) -> Any:
        rel_file = dto.file.strip().lstrip("/")
        if ".." in rel_file or not _SOURCE_READ_FILE_RE.fullmatch(rel_file):
            raise ValueError("file must be 'raw.md' or 'tables/<name>.md'")
        src = sources.get_source(ws, dto.ref)
        check_source_read_policy(ws, src, ctx.info, ctx.policy, ctx.allowed_set, verb="read")
        sdir = ws.source_dir(src["id"], src["kind"])
        target = safe_child(sdir, rel_file)
        if target.is_symlink() or not target.is_file():
            raise LookupError(f"source file not found: {src['slug']}/{rel_file}")
        all_lines = target.read_text(encoding="utf-8", errors="replace").splitlines()
        total = len(all_lines)
        start = max(1, dto.start_line)
        end = min(total, max(start, dto.end_line), start + _SOURCE_READ_MAX_LINES - 1)
        chunk = [f"{i}: {all_lines[i - 1]}" for i in range(start, end + 1)] if total else []
        return {
            "source_id": src["id"],
            "slug": src["slug"],
            "file": rel_file,
            "start_line": start,
            "end_line": end,
            "total_lines": total,
            "text": "\n".join(chunk),
        }

    # --- Knowledge & Quotes ---
    def _h_k_read(dto: AgentKReadInput, ctx: _DispatchCtx) -> Any:
        allowed_set = ctx.allowed_set
        if dto.item_id is not None:
            item = knowledge.get_item(ws, dto.item_id)
            if dto.impact:
                if allowed_set is not None and not item_in_allowed_papers(ws, item, allowed_set):
                    raise AuthorityError("item is outside the allowed scope for this chat")
                graph = knowledge.impact_graph(ws, dto.item_id)
                if allowed_set is not None:
                    kept_ids = {item["id"]}
                    kept_nodes = []
                    for node in graph.get("affected") or []:
                        try:
                            n_item = knowledge.get_item(ws, node["id"])
                        except LookupError:
                            continue
                        if item_in_allowed_papers(ws, n_item, allowed_set) and node.get("from") in kept_ids:
                            kept_ids.add(node["id"])
                            kept_nodes.append(node)
                    return {"root": graph["root"], "affected": kept_nodes}
                return graph
            if allowed_set is not None:
                if not item_in_allowed_papers(ws, item, allowed_set):
                    raise AuthorityError("item is outside the allowed scope for this chat")
                return filter_item_quotes_scope(item, allowed_set)
            return item
        resolved_sid = resolve_source_id(ws, dto.source_id) if dto.source_id else None
        resolved_rev_id: str | None = None
        if dto.review_id is not None:
            clean_rev = dto.review_id.strip()
            rrow = ws.db.conn.execute(
                "SELECT id, kind, manuscript_source_id FROM reviews WHERE id = ? OR slug = ?",
                (clean_rev, clean_rev),
            ).fetchone()
            if allowed_set is not None:
                if (
                    ctx.policy is not None
                    and ctx.policy["kind"] == "grading"
                    and rrow is not None
                    and rrow["kind"] == "review"
                    and rrow["manuscript_source_id"] is None
                    and str(rrow["id"]) in (ctx.policy.get("scoped_review_ids") or set())
                ):
                    resolved_rev_id = str(rrow["id"])
                else:
                    raise AuthorityError("review_id is disabled when library scope is restricted")
            else:
                if rrow is None or rrow["kind"] != "review" or rrow["manuscript_source_id"] is not None:
                    return _paginate_list([], offset=dto.offset, limit=dto.limit)
                resolved_rev_id = str(rrow["id"])
        if allowed_set is not None and resolved_sid and resolved_sid not in allowed_set:
            raise AuthorityError("source is outside the allowed scope for this chat")
        items = knowledge.list_items(
            ws,
            kind=dto.kind,
            claim_type=dto.claim_type,
            source_id=resolved_sid,
            review_id=resolved_rev_id,
            active_only=bool(dto.active_only) if dto.active_only is not None else False,
        )
        if allowed_set is not None:
            items = [filter_item_quotes_scope(it, allowed_set) for it in items if item_in_allowed_papers(ws, it, allowed_set)]
        elif ctx.synth_set is not None and resolved_sid is None:
            items = [it for it in items if item_in_synth_scope(ws, it, ctx.synth_set)]
        if dto.compact:
            items = [_compact_item_for_list(it) for it in items]
        return _paginate_list(items, offset=dto.offset, limit=dto.limit)

    def _h_quote(dto: AgentQuoteInput, ctx: _DispatchCtx) -> Any:
        require_reader_own(ws, ctx.policy, dto.source_id, "quotes")
        is_blind = ctx.info.agent in ("second-reader", "blind-auditor")
        q = knowledge.add_quote(
            ws,
            dto.source_id,
            dto.text,
            locator_type=dto.locator_type,
            locator=dto.locator,
            page=dto.page,
            lines=dto.lines,
            speaker=dto.speaker,
            label="" if is_blind else dto.label,
            note="" if is_blind else dto.note,
            actor="agent",
            model=ctx.model,
            session_id=ctx.sid,
        )
        return {k: v for k, v in q.items() if k in _BLIND_QUOTE_FIELDS} if is_blind else q

    def _h_k_add(dto: AgentItemCreateInput, ctx: _DispatchCtx) -> Any:
        policy, allowed_set = ctx.policy, ctx.allowed_set
        if policy is not None and policy["kind"] == "reader" and allowed_set is not None and dto.review_id and dto.review_id.strip():
            raise AuthorityError("review_id is disabled when library scope is restricted")
        if policy is not None and policy["kind"] == "reader" and allowed_set is not None and dto.project_id and dto.project_id.strip():
            raise AuthorityError("project_id is disabled when library scope is restricted")
        if dto.from_note_id and dto.from_note_id.strip() and is_reader_note_restricted(policy, allowed_set):
            assert policy is not None
            fref = dto.from_note_id.strip()
            nrow = ws.db.conn.execute("SELECT id FROM notes WHERE scope = 'research' AND (id = ? OR slug = ?)", (fref, fref)).fetchone()
            require_reader_note_access(ws, policy, ctx.sid, str(nrow["id"]) if nrow is not None else None)
        resolved_sid = resolve_source_id(ws, dto.source_id) if dto.source_id else None
        resolved_about_sid = resolve_source_id(ws, dto.about_source_id) if dto.about_source_id else None
        require_reader_own(ws, policy, resolved_sid, "items")
        if policy is not None and policy["kind"] == "reader" and policy["own_source_id"]:
            for qid in dto.quote_ids:
                require_reader_own_quote(ws, policy, qid, "item quotes")
        if allowed_set is not None:
            if resolved_about_sid and resolved_about_sid not in allowed_set:
                raise AuthorityError("about_source_id is outside the allowed scope for this chat")
            for target_id in (*dto.supports, *dto.contests, *dto.answers):
                target_item = knowledge.get_item(ws, target_id)
                if not item_in_allowed_papers(ws, target_item, allowed_set):
                    raise AuthorityError("target item is outside the allowed scope for this chat")
        eff_project_id: str | None = None
        if dto.project_id is not None and dto.project_id.strip():
            clean_pid = dto.project_id.strip()
            prow = ws.db.conn.execute(
                "SELECT id FROM synth_projects WHERE id = ? OR slug = ?",
                (clean_pid, clean_pid),
            ).fetchone()
            if prow is None:
                raise LookupError(f"project not found: {clean_pid}")
            eff_project_id = str(prow["id"])
        elif policy is not None and policy["kind"] == "synth" and policy.get("project_id"):
            eff_project_id = str(policy["project_id"])
        return knowledge.create_item(
            ws,
            kind=dto.kind,
            statement=dto.statement,
            source_id=resolved_sid,
            quote_ids=dto.quote_ids,
            about_work_id=dto.about_work_id,
            about_source_id=resolved_about_sid,
            stance=dto.stance,
            design=dto.design,
            sample_n=dto.sample_n,
            scope_text=dto.scope_text,
            method=dto.method,
            predicts=dto.predicts,
            model_type=dto.model_type or "",
            claim_type=dto.claim_type,
            expected_answer=dto.expected_answer,
            study_id=dto.study_id,
            review_id=dto.review_id,
            review_col=dto.review_col,
            project_id=eff_project_id,
            from_note_id=dto.from_note_id,
            from_text=dto.from_text,
            grade=dto.grade.model_dump() if dto.grade else None,
            supports=dto.supports,
            contests=dto.contests,
            answers=dto.answers,
            paper_rq_ids=dto.paper_rq_ids,
            actor="agent",
            model=ctx.model,
            session_id=ctx.sid,
        )

    def _h_k_set(dto: AgentKSetInput, ctx: _DispatchCtx) -> Any:
        fields = dto.fields
        if ctx.policy is not None and ctx.policy["kind"] == "reader" and ctx.policy["own_source_id"]:
            existing_item = knowledge.get_item(ws, dto.item_id)
            require_reader_own(ws, ctx.policy, existing_item.get("source_id"), "item updates")
            if fields.quote_ids is not None:
                for qid in fields.quote_ids:
                    require_reader_own_quote(ws, ctx.policy, qid, "item quotes")
        data = fields.model_dump(exclude_none=True)
        if "about_source_id" in data and data["about_source_id"]:
            data["about_source_id"] = resolve_source_id(ws, str(data["about_source_id"]))
            if ctx.allowed_set is not None and data["about_source_id"] not in ctx.allowed_set:
                raise AuthorityError("about_source_id is outside the allowed scope for this chat")
        qids = data.pop("quote_ids", None)
        pq_ids = data.pop("paper_rq_ids", None)
        return knowledge.update_item(
            ws, dto.item_id, data, quote_ids=qids, paper_rq_ids=pq_ids, actor="agent", model=ctx.model, session_id=ctx.sid
        )

    def _h_k_link(dto: AgentRelationInput, ctx: _DispatchCtx) -> Any:
        if ctx.policy is not None and ctx.policy["kind"] == "reader" and ctx.policy["own_source_id"]:
            src_item = knowledge.get_item(ws, dto.src_item_id)
            require_reader_own(ws, ctx.policy, src_item.get("source_id"), "item links")
        if ctx.allowed_set is not None:
            dst_item = knowledge.get_item(ws, dto.dst_item_id)
            if not item_in_allowed_papers(ws, dst_item, ctx.allowed_set):
                raise AuthorityError("target item is outside the allowed scope for this chat")
        return knowledge.link_items(ws, dto.src_item_id, dto.rel, dto.dst_item_id, actor="agent", model=ctx.model, session_id=ctx.sid)

    # --- Source Metadata, Works, Methods, Workspace & Proposals ---
    def _h_paper_profile(dto: AgentProfileFieldInput, ctx: _DispatchCtx) -> Any:
        is_type = dto.field.strip().lower() == "type"
        require_reader_own(ws, ctx.policy, dto.source_id, "source types" if is_type else "profile fields")
        require_reader_own_quote(ws, ctx.policy, dto.quote_id, "source type quotes" if is_type else "profile field quotes")
        if dto.quote_id:
            reject_critique_quotes(ws, [dto.quote_id])
        if is_type:
            return sources.set_source_type(ws, dto.source_id, dto.value, quote_id=dto.quote_id, actor="agent", model=ctx.model, session_id=ctx.sid)
        return sources.set_profile_field(ws, dto.source_id, dto.field, dto.value, quote_id=dto.quote_id, actor="agent", model=ctx.model, session_id=ctx.sid)

    def _h_paper_rq_add(dto: AgentPaperRQInput, ctx: _DispatchCtx) -> Any:
        require_reader_own(ws, ctx.policy, dto.source_id, "paper RQs")
        require_reader_own_quote(ws, ctx.policy, dto.quote_id, "paper RQ quotes")
        if dto.quote_id:
            reject_critique_quotes(ws, [dto.quote_id])
        return sources.add_paper_rq(ws, dto.source_id, dto.question, quote_id=dto.quote_id, actor="agent", model=ctx.model, session_id=ctx.sid)

    def _h_paper_rq_coverage(dto: AgentRQCoverageInput, ctx: _DispatchCtx) -> Any:
        require_reader_own(ws, ctx.policy, dto.source_id, "RQ coverage")
        rq_row = ws.db.conn.execute("SELECT id, kind FROM items WHERE id = ?", (dto.rq_id,)).fetchone()
        if rq_row is None:
            raise LookupError(f"question not found: {dto.rq_id}")
        if rq_row["kind"] != "question":
            raise ValueError(f"{dto.rq_id} is a {rq_row['kind']}, not a workspace question (rq-)")
        if dto.quote_ids:
            for qid in dto.quote_ids:
                require_reader_own_quote(ws, ctx.policy, qid, "RQ coverage quotes")
            reject_critique_quotes(ws, dto.quote_ids)
        return sources.set_rq_coverage(ws, dto.source_id, dto.rq_id, dto.coverage, note=dto.note, quote_ids=dto.quote_ids, actor="agent", model=ctx.model, session_id=ctx.sid)

    def _h_method_add(dto: AgentMethodInput, ctx: _DispatchCtx) -> Any:
        require_reader_own(ws, ctx.policy, dto.source_id, "methods")
        require_reader_own_quote(ws, ctx.policy, dto.quote_id, "method passages")
        res = methods.add_method(ws, dto.source_id, dto.quote_id, actor="agent", model=ctx.model, session_id=ctx.sid, **dto.model_dump(exclude={"source_id", "quote_id"}))
        is_reader = ctx.policy is not None and ctx.policy["kind"] == "reader"
        if ctx.allowed_set is not None:
            res = {
                **res,
                "passages": [p for p in res.get("passages") or [] if p.get("source_id") in ctx.allowed_set],
                "critiques": [c for c in res.get("critiques") or [] if c.get("source_id") in ctx.allowed_set],
            }
        if is_reader and res.get("source_id") is not None:
            assert ctx.policy is not None
            if (not ctx.policy["search_library"] and res["source_id"] != ctx.policy["own_source_id"]) or (
                ctx.allowed_set is not None and res["source_id"] not in ctx.allowed_set
            ):
                res = {**res, "source_id": None}
        return res

    def _h_work_add(dto: AgentWorkInput, ctx: _DispatchCtx) -> Any:
        citing = resolve_source_id(ws, dto.source_id) if dto.source_id else None
        is_reader = ctx.policy is not None and ctx.policy["kind"] == "reader"
        if is_reader:
            assert ctx.policy is not None
            citing = citing or ctx.policy["own_source_id"]
            require_reader_own(ws, ctx.policy, citing, "cited works")
        match = citations.match_work(ws, title=dto.title, authors=dto.authors, year=dto.year, doi=dto.doi, citing_source_id=citing)
        res = sources.add_work(ws, reference_text=dto.reference_text, title=dto.title, authors=dto.authors, year=dto.year, doi=dto.doi, matched_source_id=match, actor="agent", session_id=ctx.sid)
        if is_reader and res.get("matched_source_id") is not None:
            assert ctx.policy is not None
            if not ctx.policy["search_library"] or (ctx.allowed_set is not None and res["matched_source_id"] not in ctx.allowed_set):
                res = {**res, "matched_source_id": None}
        return res

    def _h_workspace_list(dto: AgentWorkspaceListInput, _ctx: _DispatchCtx) -> Any:
        if dto.kind == "rq_tracking":
            return synthesis.rq_tracking_summary(ws)
        ws_builders: dict[str, Callable[[], list[dict[str, Any]]]] = {
            "claim_types": lambda: list(ws.get_settings().get("custom_claim_types", [])),
            "clusters": lambda: [dict(r) for r in ws.db.conn.execute("SELECT * FROM clusters ORDER BY updated_at DESC, id ASC").fetchall()],
            "collections": lambda: [{k: c.get(k) for k in ("id", "name", "parent_id", "path", "source_count")} for c in sources.list_collections(ws)],
            "methods": lambda: [{**{k: m[k] for k in ("id", "name", "aliases", "description")}, "introduced_by": m["source_id"], "sources": sorted({p["source_slug"] for p in m["passages"]})} for m in methods.list_methods(ws)],
            "proposals": lambda: proposals.list_proposals(ws, status="open", include_manuscripts=False),
            "questions": lambda: synthesis.open_questions(ws),
            "reviews": lambda: [{**{k: r[k] for k in ("id", "slug", "title", "questions", "columns", "scope")}, "included_count": r.get("included_count", 0)} for r in reviews.list_reviews(ws, kind="review", with_included_counts=True)],
        }
        return _paginate_list(ws_builders[dto.kind](), offset=dto.offset, limit=dto.limit)

    def _h_propose(dto: AgentProposalInput, ctx: _DispatchCtx) -> Any:
        if ctx.policy is not None and ctx.policy["kind"] == "reader" and ctx.policy["own_source_id"]:
            check_reader_propose_target(ws, ctx.policy, dto, ctx.allowed_set)
        return proposals.create_proposal(
            ws,
            kind=dto.kind,
            target_type=dto.target_type,
            target_id=dto.target_id,
            after=dto.after,
            reason=dto.reason,
            score=dto.score,
            actor="agent",
            model=ctx.model,
            session_id=ctx.sid,
        )

    # --- Reviews & Blind Audit ---
    def _h_review_grid(dto: AgentReviewGridInput, ctx: _DispatchCtx) -> Any:
        if ctx.policy is not None and ctx.policy["kind"] == "grading" and ctx.allowed_set is not None:
            clean_ref = dto.review_ref.strip()
            rrow = ws.db.conn.execute(
                "SELECT id, kind, manuscript_source_id FROM reviews WHERE id = ? OR slug = ?",
                (clean_ref, clean_ref),
            ).fetchone()
            if (
                rrow is None
                or rrow["kind"] != "review"
                or rrow["manuscript_source_id"] is not None
                or str(rrow["id"]) not in (ctx.policy.get("scoped_review_ids") or set())
            ):
                raise AuthorityError("review is outside the allowed scope for this Grading Notes chat")
        rev = reviews.get_review(ws, dto.review_ref)
        if rev["kind"] != "review" or rev.get("manuscript_source_id") is not None:
            raise ValueError(f"{rev['slug']} is a manuscript evaluation, not a literature review")
        want_critiques = (
            False if dto.view == "summary"
            else (bool(dto.include_critiques) if dto.include_critiques is not None else bool(rev.get("appraisal")))
        )
        grid = reviews.review_grid(ws, dto.review_ref, include_critiques=want_critiques)
        if dto.view == "summary":
            incs = grid["inclusions"]
            return {
                "review": grid["review"],
                "question_labels": grid["question_labels"],
                "included_count": len(grid["rows"]),
                "included_source_ids": [r["source_id"] for r in grid["rows"]],
                "inclusion_counts": {
                    "include": sum(1 for i in incs if i["decision"] == "include" and i["owner"] == "human"),
                    "exclude": sum(1 for i in incs if i["decision"] == "exclude" and i["owner"] == "human"),
                    "maybe": sum(1 for i in incs if i["decision"] == "maybe" and i["owner"] == "human"),
                    "pending_ai": sum(1 for i in incs if i["owner"] == "agent"),
                },
                "syntheses": [_compact_item_for_list(s) for s in grid["syntheses"]],
                "blind_count": grid["blind_count"],
            }
        if dto.view == "rows":
            compact_rows = [
                {**r, "cells": {ck: ([_compact_item_for_list(it) for it in cv] if isinstance(cv, list) else cv) for ck, cv in (r.get("cells") or {}).items()}}
                for r in grid["rows"]
            ]
            base = {
                "review": grid["review"],
                "question_labels": grid["question_labels"],
                "inclusions": [{k: i[k] for k in ("source_id", "decision", "owner", "reason")} for i in grid["inclusions"]],
                "syntheses": [_compact_item_for_list(s) for s in grid["syntheses"]],
                "blind_count": grid["blind_count"],
            }
            return _attach_paged_rows(base, compact_rows, dto)
        return _attach_paged_rows(grid, grid["rows"], dto)

    # --- Manuscript Evaluations & Grading ---
    def _h_eval_read(dto: AgentEvalReadInput, ctx: _DispatchCtx) -> Any:
        view = dto.view if dto.view is not None else ("evaluation" if dto.eval_ref is not None else "rubrics")
        if view == "rubrics":
            return reviews.list_rubrics(ws)
        assert dto.eval_ref is not None
        ev_holder: list[dict[str, Any]] = []

        def _load_eval() -> str | None:
            ev = reviews.get_evaluation(ws, dto.eval_ref)
            ev_holder.append(ev)
            ms = ev.get("manuscript")
            return ms.get("id") if isinstance(ms, dict) else None

        ms_id = check_manuscript_dossier_access(
            ws,
            ctx.info,
            ctx.policy,
            _load_eval,
            verify_msg="verify --manuscript can only inspect its target dossier",
            chat_msg="manuscript chat can only inspect its active dossier",
        )
        if view == "evaluation":
            return ev_holder[0]
        if not ms_id:
            raise LookupError(f"manuscript not found for {dto.eval_ref}")
        return citations.list_manuscript_citations(ws, ms_id, citation_ids=dto.citation_ids)

    def _h_manuscript_grep(args: dict[str, Any], ctx: _DispatchCtx) -> Any:
        verify_ids = require_manuscript_session(ws, ctx.info)
        dto = AgentManuscriptGrepInput.model_validate(args)
        check_manuscript_dossier_access(
            ws,
            ctx.info,
            ctx.policy,
            lambda: sources.get_source(ws, dto.manuscript_ref)["id"],
            verify_msg="verify --manuscript can only grep its target dossier and attachments",
            chat_msg="manuscript chat can only grep its active dossier and attachments",
            verify_ids=verify_ids,
        )
        lim = _clamp_limit(dto.limit, 100)
        return search.grep_manuscript(ws, dto.manuscript_ref, dto.pattern, limit=lim)

    def _h_eval_record(args: dict[str, Any], ctx: _DispatchCtx) -> Any:
        verify_ids = require_manuscript_session(ws, ctx.info)
        dto = AgentEvalFindingInput.model_validate(args)
        check_manuscript_dossier_access(
            ws,
            ctx.info,
            ctx.policy,
            lambda: (
                str(ev_row["manuscript_source_id"])
                if (ev_row := reviews._resolve_evaluation_row(ws, dto.review_id)).get("manuscript_source_id")
                else None
            ),
            verify_msg="verify --manuscript can only record findings for its target dossier",
            chat_msg="manuscript chat can only suggest review notes for its active dossier",
            allow_attachments=False,
            verify_ids=verify_ids,
        )
        if ctx.policy is not None and ctx.policy["kind"] == "manuscript":
            pl = dto.payload or {}
            has_cited_quote = bool(str(pl.get("cited_quote") or pl.get("source_quote") or "").strip())
            cited_ref = str(pl.get("cited_source_id") or pl.get("source_id") or pl.get("cited_source") or "").strip()
            cit_id = str(pl.get("citation_id") or "").strip()
            if not cited_ref and cit_id and has_cited_quote:
                crow = ws.db.conn.execute(
                    "SELECT matched_source_id FROM manuscript_citations WHERE id = ? AND source_id = ?",
                    (cit_id, ctx.policy["own_source_id"]),
                ).fetchone()
                if crow and crow["matched_source_id"]:
                    cited_ref = str(crow["matched_source_id"])
            if cited_ref or has_cited_quote:
                if not ctx.policy.get("search_library"):
                    raise AuthorityError("Research library access is off for this chat; enable 'Search library' to cite library papers in review notes")
                if cited_ref and ctx.allowed_set is not None:
                    try:
                        resolved_cited_id = resolve_source_id(ws, cited_ref)
                    except LookupError:
                        raise AuthorityError("cited source is outside the allowed library scope for this chat")
                    if resolved_cited_id not in ctx.allowed_set:
                        raise AuthorityError("cited source is outside the allowed library scope for this chat")
        return reviews.record_eval_finding(
            ws, dto.review_id, category=dto.category, verdict_kind=dto.verdict_kind, payload=dto.payload, ai_comment=dto.ai_comment, actor="agent", model=ctx.model, session_id=ctx.sid
        )

    # --- Qualitative Coding ---
    def _h_code_read(dto: AgentCodeReadInput, ctx: _DispatchCtx) -> Any:
        allowed_set = ctx.allowed_set
        if dto.codebook_ref is None:
            cbs = coding.list_codebooks(ws)
            return filter_codebook_list_scope(ws, cbs, allowed_set) if allowed_set is not None else cbs
        if dto.view == "style":
            max_ex = min(dto.max_examples, 10) if dto.max_examples is not None else 3
            sg = coding.style_guide(ws, dto.codebook_ref, max_examples=max_ex)
            return filter_code_style_scope(ws, sg, allowed_set) if allowed_set is not None else sg
        if allowed_set is not None:
            if dto.source_id:
                req_id = resolve_source_id(ws, dto.source_id)
                if req_id not in allowed_set:
                    raise AuthorityError("source is outside the allowed scope for this chat")
                return coding.get_codebook(ws, dto.codebook_ref, source_id=req_id)
            if len(allowed_set) == 1:
                return coding.get_codebook(ws, dto.codebook_ref, source_id=next(iter(allowed_set)))
            return filter_codebook_scope(coding.get_codebook(ws, dto.codebook_ref), allowed_set)
        return coding.get_codebook(ws, dto.codebook_ref, source_id=dto.source_id)

    def _h_code_assign(dto: AgentCodeAssignInput, ctx: _DispatchCtx) -> Any:
        require_reader_own_quote(ws, ctx.policy, dto.quote_id, "code assignments")
        reject_critique_quotes(ws, [dto.quote_id])
        return coding.assign_code(ws, dto.codebook_ref, dto.quote_id, dto.code_id, note=dto.note, actor="agent", model=ctx.model, session_id=ctx.sid)

    # --- Visualizations ---
    def _h_viz_read(dto: AgentVizReadInput, ctx: _DispatchCtx) -> Any:
        gctx = active_grading_viz_context(ctx.policy, ctx.viz_parent)
        if dto.slug is not None:
            raw_row = ws.db.conn.execute(
                "SELECT * FROM visualizations WHERE slug = ? OR id = ?",
                (dto.slug, dto.slug),
            ).fetchone()
            if raw_row is None:
                raise LookupError(f"visualization not found: {dto.slug}")
            vrow = dict(raw_row)
            vscope = str(vrow.get("scope") or "research")
            if gctx is not None:
                if not grading_viz_allowed(
                    vrow,
                    chat_kind=gctx["kind"],
                    chat_id=gctx["chat_id"],
                    dossier_ids=gctx["dossier_ids"],
                ):
                    raise AuthorityError("visualization is outside the active grading chat scope")
                return synthesis.viz_for_agent(ws, str(vrow["slug"]))
            if vscope != "research":
                raise AuthorityError("grading visualizations are restricted to Grading Mode chats")
            check_viz_reader_scope(
                ctx.viz_parent,
                vrow.get("source_id"),
                vrow.get("collection_id"),
                "visualization is outside the allowed scope for this Reader chat",
            )
            return synthesis.viz_for_agent(ws, str(vrow["slug"]))
        if gctx is not None:
            rows = [
                r
                for r in ws.db.conn.execute(
                    "SELECT * FROM visualizations WHERE scope = 'grading' ORDER BY updated_at DESC, id ASC"
                ).fetchall()
                if grading_viz_allowed(
                    dict(r),
                    chat_kind=gctx["kind"],
                    chat_id=gctx["chat_id"],
                    dossier_ids=gctx["dossier_ids"],
                )
            ]
            return _paginate_list([synthesis.viz_summary(dict(r)) for r in rows], offset=dto.offset, limit=dto.limit)
        rows = ws.db.conn.execute(
            "SELECT * FROM visualizations WHERE scope = 'research' ORDER BY updated_at DESC, id ASC"
        ).fetchall()
        if is_viz_reader_restricted(ctx.viz_parent):
            rows = [r for r in rows if viz_allowed_in_reader_scope(ctx.viz_parent, r["source_id"], r["collection_id"])]
        return _paginate_list([synthesis.viz_summary(dict(r)) for r in rows], offset=dto.offset, limit=dto.limit)

    def _h_viz_save(dto: AgentVizSaveInput, ctx: _DispatchCtx) -> Any:
        viz_parent = ctx.viz_parent
        is_ms = viz_parent is not None and viz_parent["kind"] == "manuscript"
        is_grading_chat = viz_parent is not None and viz_parent["kind"] == "grading"
        is_grading_viz = is_ms or is_grading_chat
        ms_dossiers = set(viz_parent.get("dossier_ids") or ()) if is_grading_viz and viz_parent is not None else set()
        is_patch = dto.patch is not None
        eff_source_id = dto.source_id
        eff_collection_id = dto.collection_id
        eff_scope: dict[str, Any] | None = None
        if is_patch:
            existing = ws.db.conn.execute("SELECT * FROM visualizations WHERE slug = ? OR id = ?", (dto.slug, dto.slug)).fetchone()
            if existing is None:
                raise LookupError(f"visualization not found: {dto.slug}")
            if is_grading_chat and viz_parent is not None:
                eff_scope = {
                    "chat_id": str(viz_parent["chat_id"]),
                    "manuscript_ids": list(viz_parent.get("root_manuscript_ids") or ()),
                }
        else:
            assert dto.spec is not None and dto.title is not None
            clean_slug = synthesis.valid_slug(dto.slug)
            existing = ws.db.conn.execute("SELECT * FROM visualizations WHERE slug = ?", (clean_slug,)).fetchone()
            if is_ms and viz_parent is not None:
                if eff_collection_id:
                    raise AuthorityError("collection_id is not allowed for manuscript visualizations")
                if eff_source_id:
                    resolved_sid = str(sources.get_source(ws, eff_source_id)["id"])
                    if resolved_sid not in ms_dossiers:
                        raise AuthorityError("source_id is outside the active manuscript dossier")
                    eff_source_id = resolved_sid
                if existing is None and not eff_source_id:
                    eff_source_id = viz_parent["own_source_id"]
            elif is_grading_chat and viz_parent is not None:
                if eff_collection_id:
                    raise AuthorityError("collection_id is not allowed for grading visualizations")
                if eff_source_id:
                    resolved_sid = str(sources.get_source(ws, eff_source_id)["id"])
                    if resolved_sid not in ms_dossiers:
                        raise AuthorityError("source_id is outside the selected manuscripts for this Grading Notes chat")
                eff_source_id = None
                eff_scope = {
                    "chat_id": str(viz_parent["chat_id"]),
                    "manuscript_ids": list(viz_parent.get("root_manuscript_ids") or ()),
                }
            elif viz_parent is not None:
                if is_viz_reader_restricted(viz_parent):
                    own_sid = viz_parent["own_source_id"]
                    allowed_papers = viz_parent["allowed_paper_ids"]
                    allowed_cols = viz_parent["allowed_collection_ids"]
                    if eff_source_id:
                        resolved_sid = str(sources.get_source(ws, eff_source_id)["id"])
                        if allowed_papers is not None and resolved_sid not in allowed_papers:
                            raise AuthorityError("source_id is outside the allowed scope for this Reader chat")
                        eff_source_id = resolved_sid
                    if eff_collection_id:
                        if not viz_parent["search_library"]:
                            raise AuthorityError("collection_id is disabled when library search is off")
                        col_row = ws.db.conn.execute(
                            "SELECT id FROM collections WHERE id = ? OR lower(name) = lower(?)",
                            (eff_collection_id, eff_collection_id),
                        ).fetchone()
                        if col_row is None:
                            raise LookupError(f"collection not found: {eff_collection_id}")
                        resolved_cid = str(col_row["id"])
                        if allowed_cols is not None and resolved_cid not in allowed_cols:
                            raise AuthorityError("collection_id is outside the allowed scope for this Reader chat")
                        eff_collection_id = resolved_cid
                    if existing is None and not eff_source_id and not eff_collection_id:
                        eff_source_id = own_sid
                elif viz_parent["kind"] == "synth" and viz_parent["project_id"]:
                    eff_scope = {"project_id": viz_parent["project_id"]}

        if existing is not None:
            ex_scope = str(existing["scope"] or "research")
            if is_ms:
                if ex_scope != "grading" or existing["source_id"] not in ms_dossiers:
                    raise AuthorityError("cannot modify a visualization outside the active manuscript dossier")
            elif is_grading_chat and viz_parent is not None:
                if not grading_viz_allowed(
                    dict(existing),
                    chat_kind="grading",
                    chat_id=str(viz_parent["chat_id"]),
                    dossier_ids=ms_dossiers,
                    allow_dossier_figs=False,
                ):
                    raise AuthorityError("cannot modify a visualization outside the active Grading Notes chat")
            else:
                if ex_scope != "research":
                    raise AuthorityError("grading visualizations are restricted to Grading Mode chats")
                check_viz_reader_scope(
                    viz_parent,
                    existing["source_id"],
                    existing["collection_id"],
                    "cannot modify a visualization outside the allowed scope for this Reader chat",
                )
            if existing["owner"] == "human":
                if is_patch:
                    assert dto.patch is not None
                    old_spec = json.loads(existing["spec_json"] or "{}")
                    next_spec = synthesis.apply_viz_patch(
                        old_spec, dto.patch, title=dto.title, fallback_title=str(existing["title"] or "")
                    )
                else:
                    assert dto.spec is not None and dto.title is not None
                    next_spec = synthesis.normalize_viz_spec(dto.spec, title=dto.title)
                return viz_propose_if_human(
                    ws,
                    dict(existing),
                    new_title=next_spec["title"],
                    new_spec=next_spec,
                    patch=dto.patch if is_patch else None,
                    manuscript_ids=list(viz_parent.get("root_manuscript_ids") or ()) if is_grading_chat and viz_parent is not None else None,
                    prompt=dto.prompt,
                    reason=dto.reason,
                    model=ctx.model,
                    sid=ctx.sid,
                )

        if is_patch:
            assert existing is not None and dto.patch is not None
            saved = synthesis.patch_viz(
                ws,
                str(existing["slug"]),
                patch=dto.patch,
                title=dto.title,
                scope=eff_scope if is_grading_chat else None,
                prompt=dto.prompt,
                actor="agent",
                model=ctx.model,
                session_id=ctx.sid,
            )
        else:
            assert dto.spec is not None and dto.title is not None
            if existing is not None and eff_scope is not None:
                merged_existing = json.loads(existing["scope_json"] or "{}")
                eff_scope = {**merged_existing, **eff_scope}
            saved = synthesis.save_viz(
                ws,
                dto.slug,
                title=dto.title,
                spec=dto.spec,
                scope=eff_scope,
                viz_scope="grading" if is_grading_viz else "research",
                source_id=eff_source_id,
                collection_id=eff_collection_id,
                prompt=dto.prompt,
                actor="agent",
                model=ctx.model,
                session_id=ctx.sid,
            )
        return {**synthesis.viz_summary(saved), "status": "saved"}

    def _h_viz_export(dto: AgentVizExportInput, ctx: _DispatchCtx) -> Any:
        vrow = ws.db.conn.execute(
            "SELECT scope, scope_json, source_id, collection_id FROM visualizations WHERE slug = ? OR id = ?",
            (dto.slug, dto.slug),
        ).fetchone()
        if vrow is None:
            raise LookupError(f"visualization not found: {dto.slug}")
        vdict = dict(vrow)
        vscope = str(vdict.get("scope") or "research")
        gctx = active_grading_viz_context(ctx.policy, ctx.viz_parent)
        if gctx is not None:
            if not grading_viz_allowed(
                vdict,
                chat_kind=gctx["kind"],
                chat_id=gctx["chat_id"],
                dossier_ids=gctx["dossier_ids"],
            ):
                raise AuthorityError("visualization is outside the active grading chat scope")
        else:
            if vscope != "research":
                raise AuthorityError("grading visualizations are restricted to Grading Mode chats")
            if is_viz_reader_restricted(ctx.viz_parent):
                check_viz_reader_scope(
                    ctx.viz_parent,
                    vdict.get("source_id"),
                    vdict.get("collection_id"),
                    "visualization is outside the allowed scope for this Reader chat",
                )
        bundle = export_artifact(ws, "viz", dto.slug)
        out_dir = (ws.exports_dir / "manuscripts" / "visualizations") if vscope == "grading" else ws.exports_dir
        written = bundle.write_to_dir(out_dir)
        return {"files": [str(p.relative_to(ws.root)) for p in written]}

    # --- Notes & Annotations ---
    def _h_note_read(dto: AgentNoteReadInput, ctx: _DispatchCtx) -> Any:
        if dto.note_ref is not None:
            if is_reader_note_restricted(ctx.policy, ctx.allowed_set):
                assert ctx.policy is not None
                nrow = ws.db.conn.execute("SELECT id FROM notes WHERE scope = 'research' AND (id = ? OR slug = ?)", (dto.note_ref, dto.note_ref)).fetchone()
                nid = require_reader_note_access(ws, ctx.policy, ctx.sid, str(nrow["id"]) if nrow is not None else None)
                return notes_chats.get_note(ws, nid, scope="research")
            return notes_chats.get_note(ws, dto.note_ref, scope="research")
        all_notes = notes_chats.list_notes(ws, scope="research")
        if is_reader_note_restricted(ctx.policy, ctx.allowed_set):
            assert ctx.policy is not None
            allowed_nids = ctx.policy["allowed_note_ids"] | session_created_note_ids(ws, ctx.sid)
            all_notes = [n for n in all_notes if n["id"] in allowed_nids]
        return _paginate_list(all_notes, offset=dto.offset, limit=dto.limit)

    def _h_annotate(dto: AgentAnnotationInput, ctx: _DispatchCtx) -> Any:
        src = sources.get_source(ws, dto.source_id)
        if ctx.policy is not None and ctx.policy["kind"] == "manuscript":
            if src["id"] not in ctx.policy["dossier_ids"]:
                raise AuthorityError("manuscript chat can only annotate its active dossier and attachments")
        elif ctx.policy is not None and ctx.policy["kind"] == "reader":
            require_reader_own(ws, ctx.policy, src["id"], "annotations")
            if src["kind"] == "manuscript":
                raise ManuscriptError("manuscripts cannot be annotated from Reader chat")
        else:
            if src["kind"] == "manuscript":
                raise ManuscriptError("manuscripts can only be annotated from manuscript-chat")
            if ctx.policy is not None and ctx.policy["kind"] == "synth":
                sids = ctx.policy.get("synth_allowed_paper_ids")
                if sids is not None and src["id"] not in sids:
                    raise AuthorityError("source is outside the allowed scope for this chat")
        return sources.add_annotation(
            ws, src["id"], page=dto.page, rects=[], text=dto.text, color=dto.color, note=dto.note, actor="agent", model=ctx.model, session_id=ctx.sid
        )

    def _h_note_write(dto: AgentNoteWriteInput, ctx: _DispatchCtx) -> Any:
        if ctx.policy is not None and ctx.policy["kind"] == "manuscript":
            raise AuthorityError("manuscript chat cannot write research notes")
        if ctx.policy is not None and ctx.policy["kind"] == "reader" and ctx.allowed_set is not None and dto.project_id and dto.project_id.strip():
            raise AuthorityError("project_id is disabled when library scope is restricted")
        if dto.mode == "create":
            return notes_chats.upsert_note(
                ws,
                dto.slug,
                title=dto.title,
                body_md=dto.body_md,
                project_id=dto.project_id,
                folder_id=dto.folder_id,
                create_only=True,
                actor="agent",
                model=ctx.model,
                session_id=ctx.sid,
            )
        existing = ws.db.conn.execute("SELECT * FROM notes WHERE scope = 'research' AND (id = ? OR slug = ?)", (dto.slug, dto.slug)).fetchone()
        if is_reader_note_restricted(ctx.policy, ctx.allowed_set):
            assert ctx.policy is not None
            require_reader_note_access(ws, ctx.policy, ctx.sid, str(existing["id"]) if existing is not None else None)
        elif existing is None:
            raise LookupError(f"note not found: {dto.slug}")
        assert existing is not None
        if dto.mode == "append":
            return notes_chats.append_to_note(
                ws, str(existing["id"]), dto.body_md, project_id=dto.project_id, folder_id=dto.folder_id, actor="agent", model=ctx.model, session_id=ctx.sid
            )
        return notes_chats.upsert_note(
            ws,
            str(existing["slug"]),
            title=dto.title or str(existing["title"]),
            body_md=dto.body_md,
            project_id=dto.project_id,
            folder_id=dto.folder_id,
            actor="agent",
            model=ctx.model,
            session_id=ctx.sid,
        )

    return {
        # Inbox
        "inbox_list": (None, _h_inbox_list),
        "inbox_file": (AgentInboxFileInput, _h_inbox_file),
        # Search & Source Reading
        "search": (AgentSearchInput, _h_search),
        "blind_search": (AgentBlindSearchInput, _h_blind_search),
        "grep": (AgentGrepInput, _h_grep),
        "blind_grep": (AgentBlindGrepInput, _h_blind_grep),
        "glob": (AgentGlobInput, _h_glob),
        "source_get": (AgentSourceGetInput, _h_source_get),
        "source_read": (AgentSourceReadInput, _h_source_read),
        # Knowledge & Quotes
        "k_read": (AgentKReadInput, _h_k_read),
        "quote": (AgentQuoteInput, _h_quote),
        "k_add": (AgentItemCreateInput, _h_k_add),
        "k_set": (AgentKSetInput, _h_k_set),
        "k_link": (AgentRelationInput, _h_k_link),
        "k_drop": (AgentItemDropInput, lambda d, c: knowledge.drop_item(ws, d.item_id, reason=d.reason, actor="agent", model=c.model, session_id=c.sid)),
        "objection": (AgentObjectionInput, lambda d, c: knowledge.add_objection(ws, d.item_id, _OBJECTION_WHO_BY_AGENT.get(c.info.agent, c.info.agent), d.why, ref=d.ref, actor="agent", session_id=c.sid)),
        # Source Metadata, Works, Methods, Comparisons & Workspace
        "paper_profile": (AgentProfileFieldInput, _h_paper_profile),
        "paper_card": (AgentSourceCardInput, lambda d, c: _own_source_call(c, d.source_id, "source cards", lambda: sources.set_card(ws, d.source_id, d.model_dump(exclude={"source_id"}), actor="agent", model=c.model, session_id=c.sid))),
        "paper_rq_add": (AgentPaperRQInput, _h_paper_rq_add),
        "paper_rq_coverage": (AgentRQCoverageInput, _h_paper_rq_coverage),
        "paper_summary_set": (AgentSummaryInput, lambda d, c: _own_source_call(c, d.source_id, "summaries", lambda: sources.set_summary(ws, d.source_id, d.focus, d.summary, actor="agent", model=c.model, session_id=c.sid))),
        "describe": (AgentFigureDescriptionInput, lambda d, c: _own_source_call(c, d.source_id, "figure descriptions", lambda: sources.set_figure_description(ws, d.source_id, d.fig_id, d.description, model=c.model, actor="agent", session_id=c.sid))),
        "work_add": (AgentWorkInput, _h_work_add),
        "method_add": (AgentMethodInput, _h_method_add),
        "compare_show": (AgentCompareShowInput, lambda d, _c: comparisons.agent_view(ws, d.rq_id)),
        "compare_set": (AgentCompareInput, lambda d, c: comparisons.agent_set(ws, d.rq_id, d.candidate, model=c.model, session_id=c.sid, **d.model_dump(exclude={"rq_id", "candidate"}))),
        "workspace_list": (AgentWorkspaceListInput, _h_workspace_list),
        "propose": (AgentProposalInput, _h_propose),
        # Reviews & Blind Audit
        "review_grid": (AgentReviewGridInput, _h_review_grid),
        "review_include": (AgentReviewIncludeInput, lambda d, c: reviews.set_inclusion(ws, d.review_ref, d.source_ref, d.decision, reason=d.reason, actor="agent", model=c.model, session_id=c.sid)),
        "blind_review_check": (AgentBlindReviewCheckInput, lambda d, _c: reviews.blind_review_metadata(ws, d.review_ref)),
        "blind_claims": (AgentBlindClaimsInput, lambda d, _c: _paginate_list(knowledge.list_blind_claims(ws, source_ref=d.source_ref, source_id=d.source_id, item_id=d.item_id), offset=d.offset, limit=d.limit)),
        "blind_write": (AgentBlindWriteInput, lambda d, c: reviews.blind_write(ws, d.review_id, d.source_id, stance=d.stance, cells=d.cells, session_id=c.sid)),
        "review_compare": (AgentReviewRefInput, lambda d, c: reviews.compare_blind(ws, d.review_ref, session_id=c.sid)),
        # Manuscript Evaluations & Grading
        "eval_read": (AgentEvalReadInput, _h_eval_read),
        "manuscript_grep": (None, _h_manuscript_grep),
        "eval_record": (None, _h_eval_record),
        # Qualitative Coding
        "code_read": (AgentCodeReadInput, _h_code_read),
        "code_node_add": (AgentCodeNodeInput, lambda d, c: coding.add_code_node(ws, d.codebook_ref, d.name, parent_id=d.parent_id, definition=d.definition, actor="agent", model=c.model, session_id=c.sid)),
        "code_assign": (AgentCodeAssignInput, _h_code_assign),
        # Visualizations
        "viz_read": (AgentVizReadInput, _h_viz_read),
        "viz_save": (AgentVizSaveInput, _h_viz_save),
        "viz_export": (AgentVizExportInput, _h_viz_export),
        # Notes & Annotations
        "note_read": (AgentNoteReadInput, _h_note_read),
        "note_write": (AgentNoteWriteInput, _h_note_write),
        "annotate": (AgentAnnotationInput, _h_annotate),
        "note_marks": (AgentNoteMarksInput, lambda d, c: notes_chats.set_note_marks(ws, d.note_id, d.marks, session_id=c.sid)),
    }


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
    handlers = _build_tool_handlers(ws, on_inbox_change=on_inbox_change)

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
        policy = chat_scope_policy(ws, info)
        viz_parent = visualizer_parent_policy(ws, info)
        if policy is not None and policy["kind"] == "grading":
            if name in MUTATING_TOOLS:
                raise AuthorityError("Grading Notes comparison chat is read-only")
            if not policy["search_library"] and name in ("search", "grep", "glob", "k_read", "review_grid", "workspace_list"):
                raise AuthorityError("research library scope is not selected for this Grading Notes chat")
        if policy is not None and name in MUTATING_TOOLS and not policy["propose_enabled"]:
            if policy["kind"] == "manuscript":
                raise AuthorityError("AI annotations and review notes are disabled for this chat — ask the user to enable Allow annotations & review notes in chat options")
            raise AuthorityError("Proposals are disabled for this chat — ask the user to enable Allow proposals in chat options")
        if policy is not None and policy["kind"] == "manuscript" and not policy["search_library"]:
            if name in ("search", "grep", "glob", "k_read") or (name in _WORKSPACE_WIDE_TOOLS and name != "viz_read"):
                raise AuthorityError("library search is disabled for this manuscript chat")
        if policy is not None and policy["kind"] == "reader" and not policy["search_library"]:
            if name in _WORKSPACE_WIDE_TOOLS:
                raise AuthorityError("library search is disabled for this Reader chat")
        allowed_papers: list[str] | None = policy["allowed_paper_ids"] if policy is not None else None
        allowed_set: set[str] | None = set(allowed_papers) if allowed_papers is not None else None
        synth_papers: list[str] | None = (
            policy.get("synth_allowed_paper_ids")
            if (policy is not None and policy["kind"] == "synth")
            else None
        )
        synth_set: set[str] | None = set(synth_papers) if synth_papers is not None else None
        if policy is not None and allowed_set is not None and name in _WORKSPACE_WIDE_TOOLS and not (
            (policy["kind"] in ("manuscript", "grading") and name == "viz_read")
            or (policy["kind"] == "grading" and name == "review_grid" and bool(policy.get("scoped_review_ids")))
        ):
            raise AuthorityError(f"tool {name!r} is disabled when library scope is restricted")
        can_read_notes = "note_read" in AGENT_TOOL_ALLOWLIST.get(info.agent, frozenset())

        entry = handlers.get(name)
        if entry is None:
            raise ValueError(f"unknown tool: {name!r}")
        dto_cls, handler = entry
        payload = dto_cls.model_validate(args) if dto_cls is not None else args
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

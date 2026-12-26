"""Agent-facing FastAPI application (:8766): mounts ONLY /agent-mcp/tools and /agent-mcp/call.

Enforces server-side X-OpenCode-Session verification, per-agent tool allowlists (never walking parent
sessions for tool auth), remote-embed input rejection, authority-free Agent*Input Pydantic DTOs,
serialized writes, and exports/ output confinement.
"""
from __future__ import annotations

import json
import re
import shlex
import sqlite3
import threading
import time
import weakref
from collections import OrderedDict
from collections.abc import Callable
from typing import Any

from fastapi import FastAPI, Header
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from .. import viz_spec
from ..db import AuthorityError, ManuscriptError, record_session_parent
from ..export import export_artifact
from ..models import (
    AgentAnnotationInput,
    AgentBlindClaimsInput,
    AgentBlindWriteInput,
    AgentCodeAssignInput,
    AgentCodeNodeInput,
    AgentCodeReadInput,
    AgentCompareInput,
    AgentCompareShowInput,
    AgentEvalFindingInput,
    AgentEvalReadInput,
    AgentFigureDescriptionInput,
    AgentInboxFileInput,
    AgentItemCreateInput,
    AgentItemDropInput,
    AgentItemUpdateInput,
    AgentKReadInput,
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
from ..services import Workspace, citations, coding, comparisons, ingest, knowledge, methods, notes_chats, proposals, reviews, search, sources, synthesis, refuse_remote
from ..services.workspace import safe_child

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


def _clamp_limit(val: Any, default: int | None, upper: int = 200) -> int | None:
    if val is None:
        return default
    return max(1, min(int(val), upper))


def _parse_opt_bool(raw: Any, name: str) -> bool | None:
    if raw is not None and not isinstance(raw, bool):
        raise ValueError(f"{name} must be a boolean")
    return raw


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


def _tool_catalog() -> list[dict[str, Any]]:
    """Build MCP JSON Schema catalog from authority-free Agent*Input models and read tools."""
    _s = {"type": "string"}
    _i = {"type": "integer"}
    _b = {"type": "boolean"}
    _sl = {"type": "array", "items": _s}
    schemas: dict[str, tuple[str, dict[str, Any]]] = {
        "inbox_list": ("List waiting PDFs in inbox/ with capped page-1 text", _obj_schema({})),
        "inbox_file": ("File one inbox PDF with page-1 verified bibliographic metadata", AgentInboxFileInput.model_json_schema()),
        "search": (
            "Hybrid BM25 + embedding search over non-manuscript units (optional source_id, unit_types, lexical, limit; includes prev_text/next_text context paragraphs by default; pass context=false to omit)",
            _obj_schema({"query": _s, "limit": _i, "lexical": _b, "context": _b, "source_id": _s, "unit_types": _sl}, ("query",)),
        ),
        "blind_search": (
            "Blind search over paper chunks/captions only (no items or AI descriptions; optional source_id; includes prev_text/next_text context paragraphs by default)",
            _obj_schema({"query": _s, "limit": _i, "context": _b, "source_id": _s}, ("query",)),
        ),
        "grep": (
            "Regex search over workspace units (subprocess-isolated; optional source_id, unit_types, limit)",
            _obj_schema({"pattern": _s, "limit": _i, "source_id": _s, "unit_types": _sl}, ("pattern",)),
        ),
        "blind_grep": (
            "Blind regex search over paper chunks/captions only (optional source_id, limit)",
            _obj_schema({"pattern": _s, "limit": _i, "source_id": _s}, ("pattern",)),
        ),
        "glob": ("List non-hidden files under sources/papers/", _obj_schema({"pattern": _s})),
        "source_get": (
            "List non-manuscript sources (omit ref; supports optional offset/limit) or show one source's metadata, card, passages & methods by id or slug (pass ref)",
            AgentSourceGetInput.model_json_schema(),
        ),
        "source_read": (
            "Read a bounded line range of an extracted source's raw.md or tables/<name>.md (enforced against active chat scope)",
            AgentSourceReadInput.model_json_schema(),
        ),
        "k_read": (
            "Read knowledge items: omit item_id to list (optional kind, source_id, review_id, active_only, compact, offset, limit); pass item_id to show one item, or item_id with impact=true for downstream items resting on it",
            AgentKReadInput.model_json_schema(),
        ),
        "quote": (
            "Record a verbatim quote verified against raw.md/tables. The optional label marks a passage that stands for itself: "
            "limitation, assumption, future-work, definition, or critique (your criticism in `note`; never evidence).",
            AgentQuoteInput.model_json_schema(),
        ),
        "k_add": (
            "Create a grounded knowledge item: finding (this paper's own result), cited (claim attributed to another work "
            "via about_work_id), synthesized (cross-paper synthesis over >=2 items), model (with model_type: explanation = how "
            "things relate and why, or process = what to do in which order — NEVER an AI/ML model or architecture like "
            "GPT-4, BERT, or a Transformer), or question (workspace-level open RQ — never a paper's own RQ; use paper_rq_add for that).",
            AgentItemCreateInput.model_json_schema(),
        ),
        "k_set": ("Update an agent-owned knowledge item (refuses human-owned items)", _obj_schema({"item_id": _s, "fields": AgentItemUpdateInput.model_json_schema()}, ("item_id", "fields"))),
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
            "Read workspace-wide summaries/lists: kind='clusters' | 'collections' | 'methods' | 'proposals' | 'questions' | 'rq_tracking' | 'reviews' (optional offset/limit for list kinds)",
            AgentWorkspaceListInput.model_json_schema(),
        ),
        "describe": ("Record an AI figure/table description (lead only)", AgentFigureDescriptionInput.model_json_schema()),
        "propose": ("Submit a proposal to the unified human review queue", AgentProposalInput.model_json_schema()),
        "review_grid": (
            "Read a literature review grid (view='summary'|'rows'|'full', optional offset/limit pagination on rows, resolved question_labels, optional paper-level critiques)",
            AgentReviewGridInput.model_json_schema(),
        ),
        "review_include": ("Propose source inclusion/exclusion for a review", AgentReviewIncludeInput.model_json_schema()),
        "blind_review_check": ("Read blind review setup (questions, columns, included source IDs only — no first-reader cells)", _obj_schema({"review_ref": _s}, ("review_ref",))),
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
        "manuscript_grep": ("Subprocess-isolated regex search strictly over one manuscript dossier and its attached materials", _obj_schema({"manuscript_ref": _s, "pattern": _s, "limit": _i}, ("manuscript_ref", "pattern"))),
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

    def _parse_verify_manuscript_ref(args_text: str) -> str:
        try:
            tokens = shlex.split(args_text or "")
        except ValueError:
            tokens = (args_text or "").split()
        for idx, tok in enumerate(tokens):
            if tok == "--manuscript":
                return tokens[idx + 1].strip() if idx + 1 < len(tokens) and not tokens[idx + 1].startswith("-") else ""
            if tok.startswith("--manuscript="):
                return tok.split("=", 1)[1].strip()
        return ""

    def _require_manuscript_session(info: SessionInfo) -> set[str] | None:
        if info.agent == "manuscript-chat":
            return None
        if info.agent != "verify":
            raise ManuscriptError("manuscripts are restricted to verify --manuscript / manuscript-chat")
        jrow = ws.db.conn.execute(
            "SELECT args_text FROM jobs WHERE session_id = ? AND cmd = 'verify' LIMIT 1",
            (info.session_id,),
        ).fetchone()
        if jrow is None:
            raise ManuscriptError("manuscript access requires /verify --manuscript")
        ref = _parse_verify_manuscript_ref(str(jrow["args_text"] or ""))
        if not ref:
            raise ManuscriptError("manuscript access requires /verify --manuscript <dossier>")
        ms_id: str | None = None
        try:
            ev_row = reviews._resolve_evaluation_row(ws, ref)
            ms_id = str(ev_row["manuscript_source_id"]) if ev_row.get("manuscript_source_id") else None
        except LookupError:
            pass
        if not ms_id:
            srow = ws.db.conn.execute(
                "SELECT id, kind, parent_source_id FROM sources WHERE id = ? OR slug = ?",
                (ref, ref),
            ).fetchone()
            if srow is not None and srow["kind"] == "manuscript":
                ms_id = str(srow["parent_source_id"] or srow["id"])
        if not ms_id:
            raise ManuscriptError(f"verify --manuscript target dossier not found: {ref}")
        return {
            str(r["id"])
            for r in ws.db.conn.execute(
                "SELECT id FROM sources WHERE id = ? OR parent_source_id = ?",
                (ms_id, ms_id),
            ).fetchall()
        }

    _CHAT_AGENT_KIND = {
        "litdesk-chat": "reader",
        "manuscript-chat": "manuscript",
        "analyst-propose": "synth",
    }

    def _resolve_library_scope(
        own_sid: str | None,
        scope: dict[str, Any],
        *,
        include_own: bool,
    ) -> tuple[bool, list[str] | None, set[str] | None]:
        search_lib = bool(scope.get("search_library", False))
        lib_cols = [str(c).strip() for c in (scope.get("collections") or []) if str(c).strip()]
        lib_srcs = [str(s).strip() for s in (scope.get("sources") or []) if str(s).strip()]
        own_list = [own_sid] if (include_own and own_sid) else []
        if not search_lib:
            return False, own_list, set()
        if lib_cols or lib_srcs:
            extra = search.resolve_scope(ws, {"collections": lib_cols, "sources": lib_srcs}) or []
            allowed_papers = list(dict.fromkeys(own_list + extra))
            allowed_cols = set(sources.descendant_collection_ids(ws, lib_cols)) if lib_cols else set()
            return True, allowed_papers, allowed_cols
        return True, None, None

    def _chat_scope_policy(info: SessionInfo) -> dict[str, Any] | None:
        expected_kind = _CHAT_AGENT_KIND.get(info.agent)
        if expected_kind is None:
            return None
        row = ws.db.conn.execute(
            "SELECT kind, source_id, note_id, project_id, scope_json, context_state_json, propose_enabled FROM chats WHERE session_id = ? LIMIT 1",
            (info.session_id,),
        ).fetchone()
        if row is None or row["kind"] != expected_kind:
            raise AuthorityError("chat session is no longer registered")
        kind = row["kind"]
        own_sid = row["source_id"]
        scope = json.loads(row["scope_json"] or "{}")
        propose_enabled = bool(row["propose_enabled"])
        if kind == "reader":
            search_lib, allowed_papers, _ = _resolve_library_scope(own_sid, scope, include_own=True)
            raw_note_refs: list[str] = []
            if row["note_id"]:
                raw_note_refs.append(str(row["note_id"]).strip())
            for nkey in ("note_ids", "notes"):
                nvals = scope.get(nkey)
                if isinstance(nvals, list):
                    for nv in nvals:
                        s = str(nv or "").strip()
                        if s:
                            raw_note_refs.append(s)
            try:
                ctx_state = json.loads(row["context_state_json"] or "{}")
            except ValueError:
                ctx_state = {}
            if isinstance(ctx_state, dict) and isinstance(ctx_state.get("turn_note_ids"), list):
                for nv in ctx_state["turn_note_ids"]:
                    s = str(nv or "").strip()
                    if s:
                        raw_note_refs.append(s)
            allowed_note_ids: set[str] = set()
            for nref in raw_note_refs:
                nrow = ws.db.conn.execute("SELECT id FROM notes WHERE id = ? OR slug = ?", (nref, nref)).fetchone()
                if nrow is not None:
                    allowed_note_ids.add(str(nrow["id"]))
            return {
                "kind": "reader",
                "own_source_id": own_sid,
                "search_library": search_lib,
                "propose_enabled": propose_enabled,
                "allowed_paper_ids": allowed_papers,
                "allowed_note_ids": allowed_note_ids,
                "dossier_ids": set(),
            }
        if kind == "manuscript":
            att_rows = sources.list_sources(ws, kind="manuscript", parent_source_id=own_sid) if own_sid else []
            dossier_ids = {s for s in (own_sid, *(str(a["id"]) for a in att_rows)) if s}
            search_lib, allowed_papers, _ = _resolve_library_scope(own_sid, scope, include_own=False)
            return {
                "kind": "manuscript",
                "own_source_id": own_sid,
                "search_library": search_lib,
                "propose_enabled": propose_enabled,
                "allowed_paper_ids": allowed_papers,
                "allowed_note_ids": set(),
                "dossier_ids": dossier_ids,
            }
        if kind == "synth":
            eff_scope = dict(scope)
            if row["project_id"] and not any(
                eff_scope.get(k) for k in ("collections", "sources", "clusters", "codebooks", "studies", "review", "reviews")
            ):
                prow = ws.db.conn.execute("SELECT scope_json FROM synth_projects WHERE id = ?", (row["project_id"],)).fetchone()
                if prow is not None:
                    eff_scope = {**json.loads(prow["scope_json"] or "{}"), **{k: v for k, v in eff_scope.items() if v}}
            synth_sids = search.resolve_scope(ws, eff_scope)
            if synth_sids is not None:
                linked_sids: set[str] = set()
                for raw_lr in scope.get("linked_refs") or []:
                    lr = str(raw_lr or "").strip()
                    if not lr:
                        continue
                    try:
                        resolved = notes_chats.resolve_reference(ws, lr)
                    except (LookupError, ValueError):
                        continue
                    rk = resolved.get("kind")
                    data = resolved.get("data") or {}
                    if rk == "source":
                        if data.get("id") and data.get("kind") != "manuscript":
                            linked_sids.add(str(data["id"]))
                    elif rk == "collection":
                        for s_entry in data.get("sources") or []:
                            if isinstance(s_entry, dict) and s_entry.get("id") and s_entry.get("kind") != "manuscript":
                                linked_sids.add(str(s_entry["id"]))
                    elif rk == "review":
                        if data.get("id"):
                            linked_sids.update(search.resolve_scope(ws, {"review": str(data["id"])}) or [])
                    elif rk == "item":
                        if data.get("source_id"):
                            linked_sids.add(str(data["source_id"]))
                        for q_entry in data.get("quotes") or []:
                            if isinstance(q_entry, dict) and q_entry.get("source_id"):
                                linked_sids.add(str(q_entry["source_id"]))
                    elif rk == "quote":
                        if data.get("source_id"):
                            linked_sids.add(str(data["source_id"]))
                if linked_sids:
                    synth_sids = sorted(set(synth_sids) | linked_sids)
            return {
                "kind": "synth",
                "own_source_id": own_sid,
                "project_id": str(row["project_id"]) if row["project_id"] else None,
                "search_library": True,
                "propose_enabled": propose_enabled,
                "allowed_paper_ids": None,
                "synth_allowed_paper_ids": synth_sids,
                "allowed_note_ids": set(),
                "dossier_ids": set(),
            }
        raise AuthorityError("chat session is no longer registered")

    def _item_in_allowed_papers(item: dict[str, Any], allowed_set: set[str]) -> bool:
        sid_val = item.get("source_id")
        if sid_val:
            return sid_val in allowed_set
        quotes = item.get("quotes") or []
        if quotes:
            return any(q.get("source_id") in allowed_set for q in quotes if isinstance(q, dict))
        qrows = ws.db.conn.execute(
            "SELECT q.source_id FROM item_quotes iq JOIN quotes q ON q.id = iq.quote_id WHERE iq.item_id = ?",
            (item["id"],),
        ).fetchall()
        return any(r["source_id"] in allowed_set for r in qrows)

    def _filter_item_quotes_scope(item: dict[str, Any], allowed_set: set[str]) -> dict[str, Any]:
        kept_quotes = [
            q for q in (item.get("quotes") or [])
            if isinstance(q, dict) and q.get("source_id") in allowed_set
        ]
        out: dict[str, Any] = {
            **item,
            "quotes": kept_quotes,
            "quote_ids": [q["id"] for q in kept_quotes if q.get("id")],
        }
        if "critiques" in item:
            out["critiques"] = [
                c for c in (item.get("critiques") or [])
                if isinstance(c, dict) and c.get("source_id") in allowed_set
            ]
        return out

    def _resolve_source_id(ref: str) -> str:
        row = ws.db.conn.execute("SELECT id FROM sources WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
        return str(row["id"]) if row is not None else ref

    def _require_reader_own(policy: dict[str, Any] | None, target_source_id: str | None, what: str) -> None:
        if policy is None or policy["kind"] != "reader" or not policy["own_source_id"]:
            return
        resolved = _resolve_source_id(target_source_id) if target_source_id else None
        if resolved != policy["own_source_id"]:
            raise AuthorityError(f"Reader chat can only write {what} for the active paper ({policy['own_source_id']})")

    def _require_reader_own_quote(policy: dict[str, Any] | None, quote_id: str | None, what: str) -> None:
        if not quote_id or policy is None or policy["kind"] != "reader" or not policy["own_source_id"]:
            return
        qrow = ws.db.conn.execute("SELECT source_id FROM quotes WHERE id = ?", (quote_id,)).fetchone()
        _require_reader_own(policy, qrow["source_id"] if qrow else None, what)

    def _check_reader_propose_target(
        policy: dict[str, Any],
        dto: AgentProposalInput,
        allowed_set: set[str] | None,
    ) -> None:
        ttype, tid, kind = dto.target_type, dto.target_id, dto.kind
        if kind == "link" or ttype == "link":
            src_iid = str(dto.after.get("src_item_id") or tid)
            src_it = knowledge.get_item(ws, src_iid)
            _require_reader_own(policy, src_it.get("source_id"), "proposals")
            dst_iid = str(dto.after.get("dst_item_id") or "")
            if dst_iid and allowed_set is not None:
                dst_it = knowledge.get_item(ws, dst_iid)
                if not _item_in_allowed_papers(dst_it, allowed_set):
                    raise AuthorityError("target item is outside the allowed scope for this Reader chat")
            return
        if ttype == "item":
            it = knowledge.get_item(ws, tid)
            _require_reader_own(policy, it.get("source_id"), "proposals")
            return
        if ttype in ("source", "card", "collections", "profile", "refinement") or kind == "refinement":
            src_ref = tid.split(":", 1)[0] if ":" in tid else tid
            _require_reader_own(policy, _resolve_source_id(src_ref), "proposals")
            return
        if kind == "inclusion" or ttype in ("inclusion", "review_inclusion"):
            src_ref = tid.split(":", 1)[1] if ":" in tid else tid
            _require_reader_own(policy, _resolve_source_id(src_ref), "proposals")
            return
        if ttype == "code_assignment":
            qid = tid.split(":", 1)[1] if ":" in tid else str(dto.after.get("quote_id") or "")
            qrow = ws.db.conn.execute("SELECT source_id FROM quotes WHERE id = ?", (qid,)).fetchone()
            _require_reader_own(policy, qrow["source_id"] if qrow else None, "proposals")
            return
        _require_reader_own(policy, None, "proposals")

    def _filter_codebook_scope(cb: dict[str, Any], allowed_set: set[str]) -> dict[str, Any]:
        filtered_assigns = [a for a in (cb.get("assignments") or []) if a.get("source_id") in allowed_set]
        active_assigns = [a for a in filtered_assigns if a.get("check_state") != "rejected"]
        per_code: dict[str, list[dict[str, Any]]] = {}
        for a in active_assigns:
            per_code.setdefault(a["code_id"], []).append(a)
        mat = cb.get("matrix") or {}
        mat_sources = [s for s in (mat.get("sources") or []) if s.get("id") in allowed_set]

        def _prune_node(n: dict[str, Any]) -> dict[str, Any]:
            psc = {k: v for k, v in (n.get("per_source_counts") or {}).items() if k in allowed_set}
            out = {
                **n,
                "per_source_counts": psc,
                "source_count": len(psc),
                "total_count": sum(psc.values()),
                "direct_count": len(per_code.get(n["id"], ())),
            }
            if "children" in n:
                out["children"] = [_prune_node(c) for c in n["children"]]
            return out

        nodes = [_prune_node(n) for n in (cb.get("nodes") or [])]
        tree = [_prune_node(n) for n in (cb.get("tree") or [])]
        mat_rows = []
        for r in mat.get("rows") or []:
            rc = {k: v for k, v in (r.get("counts") or {}).items() if k in allowed_set}
            mat_rows.append({**r, "counts": rc, "total_count": sum(rc.values())})
        stats = {
            **(cb.get("stats") or {}),
            "assignment_count": len(active_assigns),
            "pending_ai_count": sum(1 for a in active_assigns if a.get("owner") == "agent" and a.get("check_state") == "unchecked"),
            "rejected_count": sum(1 for a in filtered_assigns if a.get("check_state") == "rejected"),
            "source_count": len(mat_sources),
        }
        return {
            **cb,
            "nodes": nodes,
            "tree": tree,
            "assignments": filtered_assigns,
            "matrix": {"sources": mat_sources, "rows": mat_rows},
            "stats": stats,
        }

    def _item_in_synth_scope(item: dict[str, Any], synth_set: set[str]) -> bool:
        if item.get("kind") in ("question", "synthesized"):
            return True
        if item.get("kind") == "model" and not item.get("source_id"):
            return True
        return _item_in_allowed_papers(item, synth_set)

    def _filter_codebook_list_scope(cbs: list[dict[str, Any]], allowed_set: set[str]) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for cb in cbs:
            if not allowed_set:
                out.append({**cb, "assignment_count": 0, "pending_ai_count": 0, "source_count": 0})
                continue
            nodes = ws.db.conn.execute(
                "SELECT id, parent_id, check_state FROM code_nodes WHERE codebook_id = ?",
                (cb["id"],),
            ).fetchall()
            rej_ids = coding._rejected_subtree_ids(nodes)
            params: list[Any] = [cb["id"], json.dumps(sorted(allowed_set))]
            rej_clause = ""
            if rej_ids:
                rej_clause = " AND ca.code_id NOT IN (SELECT value FROM json_each(?))"
                params.append(json.dumps(sorted(rej_ids)))
            arow = ws.db.conn.execute(
                f"""SELECT
                     COUNT(*) AS total,
                     SUM(CASE WHEN ca.owner = 'agent' AND ca.check_state = 'unchecked' THEN 1 ELSE 0 END) AS pending_ai,
                     COUNT(DISTINCT q.source_id) AS source_count
                   FROM code_assignments ca
                   JOIN code_nodes cn ON cn.id = ca.code_id
                   JOIN quotes q ON q.id = ca.quote_id
                   WHERE cn.codebook_id = ? AND q.source_id IN (SELECT value FROM json_each(?)) AND ca.check_state != 'rejected'{rej_clause}""",
                params,
            ).fetchone()
            out.append({
                **cb,
                "assignment_count": int(arow["total"] or 0) if arow else 0,
                "pending_ai_count": int(arow["pending_ai"] or 0) if arow else 0,
                "source_count": int(arow["source_count"] or 0) if arow else 0,
            })
        return out

    def _filter_code_style_scope(sg: dict[str, Any], allowed_set: set[str]) -> dict[str, Any]:
        allowed_slugs: set[str] = set()
        scoped_direct: dict[str, int] = {}
        if allowed_set:
            allowed_json = json.dumps(sorted(allowed_set))
            allowed_slugs = {
                str(r["slug"])
                for r in ws.db.conn.execute(
                    "SELECT slug FROM sources WHERE id IN (SELECT value FROM json_each(?))",
                    (allowed_json,),
                ).fetchall()
            }
            if sg.get("id"):
                for r in ws.db.conn.execute(
                    """SELECT ca.code_id, COUNT(*) AS cnt
                       FROM code_assignments ca
                       JOIN code_nodes cn ON cn.id = ca.code_id
                       JOIN quotes q ON q.id = ca.quote_id
                       WHERE cn.codebook_id = ? AND q.source_id IN (SELECT value FROM json_each(?)) AND ca.check_state != 'rejected'
                       GROUP BY ca.code_id""",
                    (sg["id"], allowed_json),
                ).fetchall():
                    scoped_direct[str(r["code_id"])] = int(r["cnt"] or 0)
        children_by_pid: dict[str | None, list[str]] = {}
        for c in sg.get("codes") or []:
            children_by_pid.setdefault(c.get("parent_id"), []).append(str(c["id"]))

        def _scoped_total(cid: str) -> int:
            return scoped_direct.get(cid, 0) + sum(_scoped_total(ch) for ch in children_by_pid.get(cid, ()))

        codes_out: list[dict[str, Any]] = []
        human_examples: list[dict[str, Any]] = []
        for c in sg.get("codes") or []:
            exs = [e for e in (c.get("examples") or []) if isinstance(e, dict) and e.get("source_slug") in allowed_slugs]
            c_out = {**c, "count": _scoped_total(str(c["id"])), "examples": exs}
            codes_out.append(c_out)
            if c_out.get("is_leaf"):
                h_ex = next((e for e in exs if e.get("owner") == "human"), None)
                if h_ex and len(human_examples) < 15:
                    human_examples.append({
                        "code_id": c_out["id"],
                        "path": c_out["path"],
                        "definition": c_out["definition"],
                        "example": h_ex,
                    })
        rejected_out = [
            r for r in (sg.get("rejected_examples") or [])
            if isinstance(r, dict) and r.get("source_slug") in allowed_slugs
        ]
        return {
            **sg,
            "codes": codes_out,
            "human_examples": human_examples,
            "rejected_examples": rejected_out,
        }

    def _reject_critique_quotes(quote_ids: list[str] | tuple[str, ...]) -> None:
        ids = [str(q) for q in quote_ids if q]
        if not ids:
            return
        rows = ws.db.conn.execute(
            "SELECT id, label FROM quotes WHERE id IN (SELECT value FROM json_each(?))",
            (json.dumps(ids),),
        ).fetchall()
        for r in rows:
            if (r["label"] or "").strip().lower() == "critique":
                raise ValueError(f"critique passage {r['id']} cannot be used as supporting evidence")

    def _non_note_unit_types() -> list[str]:
        return [
            str(r[0])
            for r in ws.db.conn.execute(
                "SELECT DISTINCT unit_type FROM search_units WHERE unit_type != 'note'"
            ).fetchall()
        ]

    def _resolve_unit_types(raw_utypes: Any, *, can_read_notes: bool) -> list[str] | None:
        if raw_utypes is None:
            return None if can_read_notes else _non_note_unit_types()
        if not isinstance(raw_utypes, list) or not all(isinstance(u, str) and u.strip() for u in raw_utypes):
            raise ValueError("unit_types must be a list of non-empty strings")
        cleaned = list(dict.fromkeys(u.strip() for u in raw_utypes))
        if not can_read_notes:
            cleaned = [u for u in cleaned if u != "note"]
        return cleaned

    def _resolve_optional_source_filter(raw_sid: Any) -> str | None:
        if raw_sid is None:
            return None
        if not isinstance(raw_sid, str) or not raw_sid.strip():
            raise ValueError("source_id must be a non-empty string")
        return _resolve_source_id(raw_sid.strip())

    def _visualizer_parent_policy(info: SessionInfo) -> dict[str, Any] | None:
        """Resolve parent Research chat scope when `visualizer` is invoked as a chat subagent (fail-closed)."""
        if info.agent != "visualizer":
            return None
        if not info.parent_id:
            raise AuthorityError("visualizer subagent must be bound to an active Research chat")
        cur_sid: str | None = info.parent_id
        seen: set[str] = set()
        row = None
        while cur_sid and cur_sid not in seen:
            seen.add(cur_sid)
            row = ws.db.conn.execute(
                "SELECT kind, source_id, project_id, scope_json FROM chats WHERE session_id = ? LIMIT 1",
                (cur_sid,),
            ).fetchone()
            if row is not None:
                break
            prow = ws.db.conn.execute(
                "SELECT parent_id FROM session_parents WHERE session_id = ?",
                (cur_sid,),
            ).fetchone()
            cur_sid = str(prow["parent_id"]) if prow is not None and prow["parent_id"] else None
        if row is None:
            raise AuthorityError("visualizer subagent is not bound to an active Research chat")
        if row["kind"] == "manuscript":
            raise AuthorityError("visualizations are disabled in Grading / manuscript chats")
        scope = json.loads(row["scope_json"] or "{}")
        own_sid = str(row["source_id"]) if row["source_id"] else None
        if row["kind"] == "reader":
            search_lib, allowed_papers, allowed_cols = _resolve_library_scope(own_sid, scope, include_own=True)
            return {
                "kind": "reader",
                "own_source_id": own_sid,
                "project_id": str(row["project_id"]) if row["project_id"] else None,
                "search_library": search_lib,
                "allowed_paper_ids": set(allowed_papers) if allowed_papers is not None else None,
                "allowed_collection_ids": allowed_cols,
            }
        return {
            "kind": str(row["kind"]),
            "own_source_id": own_sid,
            "project_id": str(row["project_id"]) if row["project_id"] else None,
            "search_library": True,
            "allowed_paper_ids": None,
            "allowed_collection_ids": None,
        }

    def _viz_propose_if_human(
        existing: dict[str, Any],
        *,
        new_title: str,
        new_spec: dict[str, Any],
        patch: dict[str, Any] | None = None,
        prompt: str = "",
        reason: str = "",
        model: str | None,
        sid: str,
    ) -> dict[str, Any]:
        old_spec = json.loads(existing["spec_json"] or "{}")
        diff_summary = synthesis.viz_diff_summary(
            old_spec,
            new_spec,
            old_title=str(existing["title"] or ""),
            new_title=new_title,
        )
        after_payload: dict[str, Any] = {
            "title": new_title,
            "spec": new_spec,
            "summary": diff_summary,
        }
        if patch is not None:
            after_payload["patch"] = patch
        if prompt:
            after_payload["prompt"] = prompt
        prop = proposals.create_proposal(
            ws,
            kind="edit",
            target_type="viz",
            target_id=str(existing["slug"]),
            after=after_payload,
            before={"title": existing["title"], "kind": old_spec.get("kind")},
            reason=reason.strip() or prompt.strip() or diff_summary,
            actor="agent",
            model=model,
            session_id=sid,
        )
        if prop.get("already_dismissed"):
            return {
                "status": "already_dismissed",
                "proposal_id": prop["id"],
                "slug": str(existing["slug"]),
                "title": new_title,
                "summary": diff_summary,
                "note": str(prop.get("note") or "An identical update for this visualization was already dismissed by the user."),
            }
        return {
            "status": "proposed",
            "proposal_id": prop["id"],
            "slug": str(existing["slug"]),
            "title": new_title,
            "summary": diff_summary,
            "note": "This visualization is human-owned; an update proposal was submitted for one-click Apply in chat.",
        }

    def _resolve_scoped_search(
        args: dict[str, Any],
        *,
        can_read_notes: bool,
        allowed_papers: list[str] | None,
        allowed_set: set[str] | None,
        synth_papers: list[str] | None,
    ) -> tuple[list[str] | None, bool, list[str] | None, str | None]:
        req_sid = _resolve_optional_source_filter(args.get("source_id"))
        utypes = _resolve_unit_types(args.get("unit_types"), can_read_notes=can_read_notes)
        if utypes is not None and not utypes:
            return None, False, utypes, "empty"
        include_unlinked = False
        if allowed_papers is not None:
            if req_sid is not None:
                if req_sid not in (allowed_set or set()):
                    raise AuthorityError("source is outside the allowed scope for this chat")
                eff_sources: list[str] | None = [req_sid]
            else:
                eff_sources = allowed_papers
        elif req_sid is not None:
            eff_sources = [req_sid]
        elif synth_papers is not None:
            eff_sources = synth_papers
            include_unlinked = True
        else:
            eff_sources = None
        if eff_sources is not None and not eff_sources and not include_unlinked:
            return eff_sources, include_unlinked, utypes, "scoped_empty"
        return eff_sources, include_unlinked, utypes, None

    def _check_source_read_policy(
        src: dict[str, Any],
        info: SessionInfo,
        policy: dict[str, Any] | None,
        allowed_set: set[str] | None,
        *,
        verb: str,
    ) -> None:
        if src["kind"] == "manuscript":
            verify_ids = _require_manuscript_session(info)
            if verify_ids is not None and src["id"] not in verify_ids:
                raise ManuscriptError(f"verify --manuscript can only {verb} its target dossier and attachments")
        if policy is None:
            return
        if policy["kind"] == "manuscript":
            if src["kind"] == "manuscript":
                if src["id"] not in policy["dossier_ids"]:
                    raise AuthorityError(f"manuscript chat can only {verb} its active dossier and attachments")
            elif not policy["search_library"] or (allowed_set is not None and src["id"] not in allowed_set):
                raise AuthorityError("source is outside the allowed library scope for this manuscript chat")
        elif policy["kind"] == "reader" and allowed_set is not None and src["id"] not in allowed_set:
            raise AuthorityError("source is outside the allowed scope for this Reader chat")

    def _attach_paged_rows(base: dict[str, Any], rows: list[dict[str, Any]], dto: AgentReviewGridInput) -> dict[str, Any]:
        paged = _paginate_list(rows, offset=dto.offset, limit=dto.limit, char_budget=28_000)
        out = {**base, "rows": paged["items"] if isinstance(paged, dict) else paged}
        if isinstance(paged, dict):
            out["rows_pagination"] = {k: v for k, v in paged.items() if k != "items"}
        return out

    def _is_viz_reader_restricted(viz_parent: dict[str, Any] | None) -> bool:
        return (
            viz_parent is not None
            and viz_parent["kind"] == "reader"
            and (viz_parent["allowed_paper_ids"] is not None or viz_parent["allowed_collection_ids"] is not None)
        )

    def _viz_allowed_in_reader_scope(viz_parent: dict[str, Any] | None, source_id: Any, collection_id: Any) -> bool:
        if not _is_viz_reader_restricted(viz_parent):
            return True
        assert viz_parent is not None
        allowed_papers: set[str] | None = viz_parent["allowed_paper_ids"]
        allowed_cols: set[str] | None = viz_parent["allowed_collection_ids"]
        v_sid = str(source_id) if source_id else None
        v_cid = str(collection_id) if collection_id else None
        if not v_sid and not v_cid:
            return False
        if v_sid and allowed_papers is not None and v_sid not in allowed_papers:
            return False
        if v_cid and allowed_cols is not None and v_cid not in allowed_cols:
            return False
        return True

    def _check_viz_reader_scope(
        viz_parent: dict[str, Any] | None,
        source_id: Any,
        collection_id: Any,
        verb_msg: str,
    ) -> None:
        if not _viz_allowed_in_reader_scope(viz_parent, source_id, collection_id):
            raise AuthorityError(verb_msg)

    def _is_reader_note_restricted(policy: dict[str, Any] | None, allowed_set: set[str] | None) -> bool:
        return policy is not None and policy["kind"] == "reader" and (not policy["search_library"] or allowed_set is not None)

    def _session_created_note_ids(sid: str) -> set[str]:
        return {
            str(r[0])
            for r in ws.db.conn.execute(
                "SELECT DISTINCT json_extract(d.value, '$.pk.id') "
                "FROM revisions r, json_each(r.deltas_json) d "
                "WHERE r.session_id = ? AND r.reverted_by_rev_id IS NULL "
                "AND json_extract(d.value, '$.table') = 'notes' "
                "AND json_extract(d.value, '$.op') = 'insert'",
                (sid,),
            ).fetchall()
            if r[0]
        }

    def _require_reader_note_access(policy: dict[str, Any], sid: str, nid: str | None) -> str:
        if nid is None or (nid not in policy["allowed_note_ids"] and nid not in _session_created_note_ids(sid)):
            raise AuthorityError("note is outside the allowed scope for this Reader chat")
        return nid

    def _own_source_call(policy: dict[str, Any] | None, source_id: str, what: str, fn: Callable[[], Any]) -> Any:
        _require_reader_own(policy, source_id, what)
        return fn()

    def _own_quote_call(policy: dict[str, Any] | None, quote_id: str, what: str, fn: Callable[[], Any]) -> Any:
        _require_reader_own_quote(policy, quote_id, what)
        return fn()

    _SIMPLE_DTO_TOOLS: dict[str, tuple[type[StrictModel], Callable[[Any, SessionInfo, dict[str, Any] | None], Any]]] = {
        "k_drop": (AgentItemDropInput, lambda d, i, _p: knowledge.drop_item(ws, d.item_id, reason=d.reason, actor="agent", model=i.model, session_id=i.session_id)),
        "objection": (AgentObjectionInput, lambda d, i, _p: knowledge.add_objection(ws, d.item_id, _OBJECTION_WHO_BY_AGENT.get(i.agent, i.agent), d.why, ref=d.ref, actor="agent", session_id=i.session_id)),
        "paper_card": (AgentSourceCardInput, lambda d, i, p: _own_source_call(p, d.source_id, "source cards", lambda: sources.set_card(ws, d.source_id, d.model_dump(exclude={"source_id"}), actor="agent", model=i.model, session_id=i.session_id))),
        "paper_summary_set": (AgentSummaryInput, lambda d, i, p: _own_source_call(p, d.source_id, "summaries", lambda: sources.set_summary(ws, d.source_id, d.focus, d.summary, actor="agent", model=i.model, session_id=i.session_id))),
        "describe": (AgentFigureDescriptionInput, lambda d, i, p: _own_source_call(p, d.source_id, "figure descriptions", lambda: sources.set_figure_description(ws, d.source_id, d.fig_id, d.description, model=i.model, actor="agent", session_id=i.session_id))),
        "compare_show": (AgentCompareShowInput, lambda d, _i, _p: comparisons.agent_view(ws, d.rq_id)),
        "compare_set": (AgentCompareInput, lambda d, i, _p: comparisons.agent_set(ws, d.rq_id, d.candidate, model=i.model, session_id=i.session_id, **d.model_dump(exclude={"rq_id", "candidate"}))),
        "review_include": (AgentReviewIncludeInput, lambda d, i, _p: reviews.set_inclusion(ws, d.review_ref, d.source_ref, d.decision, reason=d.reason, actor="agent", model=i.model, session_id=i.session_id)),
        "blind_claims": (AgentBlindClaimsInput, lambda d, _i, _p: _paginate_list(knowledge.list_blind_claims(ws, source_ref=d.source_ref, source_id=d.source_id, item_id=d.item_id), offset=d.offset, limit=d.limit)),
        "blind_write": (AgentBlindWriteInput, lambda d, i, _p: reviews.blind_write(ws, d.review_id, d.source_id, stance=d.stance, cells=d.cells, session_id=i.session_id)),
        "review_compare": (AgentReviewRefInput, lambda d, i, _p: reviews.compare_blind(ws, d.review_ref, session_id=i.session_id)),
        "code_node_add": (AgentCodeNodeInput, lambda d, i, _p: coding.add_code_node(ws, d.codebook_ref, d.name, parent_id=d.parent_id, definition=d.definition, actor="agent", model=i.model, session_id=i.session_id)),
        "code_assign": (AgentCodeAssignInput, lambda d, i, p: _own_quote_call(p, d.quote_id, "code assignments", lambda: coding.assign_code(ws, d.codebook_ref, d.quote_id, d.code_id, note=d.note, actor="agent", model=i.model, session_id=i.session_id))),
        "note_marks": (AgentNoteMarksInput, lambda d, i, _p: notes_chats.set_note_marks(ws, d.note_id, d.marks, session_id=i.session_id)),
    }

    def _dispatch(name: str, args: dict[str, Any], info: SessionInfo) -> Any:
        sid, model = info.session_id, info.model
        policy = _chat_scope_policy(info)
        viz_parent = _visualizer_parent_policy(info)
        if policy is not None and name in MUTATING_TOOLS and not policy["propose_enabled"]:
            if policy["kind"] == "manuscript":
                raise AuthorityError("AI annotations and review notes are disabled for this chat — ask the user to enable Allow annotations & review notes in chat options")
            raise AuthorityError("Proposals are disabled for this chat — ask the user to enable Allow proposals in chat options")
        if policy is not None and policy["kind"] == "manuscript" and not policy["search_library"]:
            if name in ("search", "grep", "glob", "k_read") or name in _WORKSPACE_WIDE_TOOLS:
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
        if policy is not None and allowed_set is not None and name in _WORKSPACE_WIDE_TOOLS:
            raise AuthorityError(f"tool {name!r} is disabled when library scope is restricted")
        can_read_notes = "note_read" in AGENT_TOOL_ALLOWLIST.get(info.agent, frozenset())

        if (simple := _SIMPLE_DTO_TOOLS.get(name)) is not None:
            dto_cls, fn = simple
            return fn(dto_cls.model_validate(args), info, policy)
        if name == "inbox_list":
            return ingest.inbox_list(ws, include_manuscripts=False)
        if name == "inbox_file":
            dto = AgentInboxFileInput.model_validate(args)
            res = ingest.inbox_file(ws, dto.inbox_id, title=dto.title, authors=dto.authors, year=dto.year, venue=dto.venue, doi=dto.doi, actor="agent", model=model, session_id=sid)
            if on_inbox_change is not None:
                on_inbox_change()
            return res
        if name == "search":
            lim = _clamp_limit(args.get("limit"), None)
            raw_ctx = _parse_opt_bool(args.get("context"), "context")
            eff_sources, include_unlinked, utypes, empty_mode = _resolve_scoped_search(
                args, can_read_notes=can_read_notes, allowed_papers=allowed_papers, allowed_set=allowed_set, synth_papers=synth_papers
            )
            if empty_mode is not None:
                return {"hits": [], "total": 0, "mode": empty_mode}
            return search.search_workspace(
                ws, str(args["query"]), limit=lim, source_ids=eff_sources, include_unlinked=include_unlinked,
                unit_types=utypes, lexical=bool(args.get("lexical", False)), context=raw_ctx,
            )
        if name == "blind_search":
            lim = _clamp_limit(args.get("limit"), None)
            raw_ctx = _parse_opt_bool(args.get("context"), "context")
            req_sid = _resolve_optional_source_filter(args.get("source_id"))
            bscope = {"sources": [req_sid]} if req_sid is not None else None
            return search.search_workspace(ws, str(args["query"]), limit=lim, scope=bscope, unit_types=["chunk", "figure"], blind=True, context=raw_ctx)
        if name == "grep":
            lim = _clamp_limit(args.get("limit"), 100)
            eff_sources, include_unlinked, utypes, empty_mode = _resolve_scoped_search(
                args, can_read_notes=can_read_notes, allowed_papers=allowed_papers, allowed_set=allowed_set, synth_papers=synth_papers
            )
            if empty_mode is not None:
                return []
            return search.grep_workspace(
                ws, str(args["pattern"]), source_ids=eff_sources, include_unlinked=include_unlinked, unit_types=utypes, limit=lim,
            )
        if name == "blind_grep":
            lim = _clamp_limit(args.get("limit"), 100)
            req_sid = _resolve_optional_source_filter(args.get("source_id"))
            bscope = {"sources": [req_sid]} if req_sid is not None else None
            return search.grep_workspace(ws, str(args["pattern"]), scope=bscope, unit_types=["chunk", "figure"], blind=True, limit=lim)
        if name == "glob":
            paths = search.glob_sources(ws, str(args.get("pattern", "**/*")))
            eff_glob_set = allowed_set if allowed_set is not None else synth_set
            if eff_glob_set is not None:
                out_paths: list[str] = []
                for p in paths:
                    parts = str(p).split("/")
                    pid = parts[2] if len(parts) >= 3 and parts[0] == "sources" and parts[1] == "papers" else (parts[0] if parts else "")
                    if pid in eff_glob_set:
                        out_paths.append(p)
                return out_paths
            return paths
        if name == "source_get":
            dto = AgentSourceGetInput.model_validate(args)
            if dto.ref is not None:
                src = sources.get_source(ws, dto.ref)
                _check_source_read_policy(src, info, policy, allowed_set, verb="inspect")
                labelled = ws.db.conn.execute("SELECT id, label, text, note, check_state FROM quotes WHERE source_id = ? AND label != '' ORDER BY label, created_at", (src["id"],)).fetchall()
                return {**src, "passages": [dict(q) for q in labelled], "methods": [{"id": m["id"], "name": m["name"]} for m in methods.list_methods(ws, source_id=src["id"])]}
            if policy is not None and policy["kind"] == "manuscript" and not policy["search_library"]:
                raise AuthorityError("library search is disabled for this manuscript chat")
            all_srcs = sources.list_sources(ws, include_manuscripts=False)
            eff_src_set = allowed_set if allowed_set is not None else synth_set
            filtered = [s for s in all_srcs if s["id"] in eff_src_set] if eff_src_set is not None else all_srcs
            return _paginate_list([_compact_source_summary(s) for s in filtered], offset=dto.offset, limit=dto.limit)
        if name == "source_read":
            dto = AgentSourceReadInput.model_validate(args)
            rel_file = dto.file.strip().lstrip("/")
            if ".." in rel_file or not _SOURCE_READ_FILE_RE.fullmatch(rel_file):
                raise ValueError("file must be 'raw.md' or 'tables/<name>.md'")
            src = sources.get_source(ws, dto.ref)
            _check_source_read_policy(src, info, policy, allowed_set, verb="read")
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
        if name == "k_read":
            dto = AgentKReadInput.model_validate(args)
            if dto.item_id is not None:
                item = knowledge.get_item(ws, dto.item_id)
                if dto.impact:
                    if allowed_set is not None and not _item_in_allowed_papers(item, allowed_set):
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
                            if _item_in_allowed_papers(n_item, allowed_set) and node.get("from") in kept_ids:
                                kept_ids.add(node["id"])
                                kept_nodes.append(node)
                        return {"root": graph["root"], "affected": kept_nodes}
                    return graph
                if allowed_set is not None:
                    if not _item_in_allowed_papers(item, allowed_set):
                        raise AuthorityError("item is outside the allowed scope for this chat")
                    return _filter_item_quotes_scope(item, allowed_set)
                return item
            resolved_sid = _resolve_source_id(dto.source_id) if dto.source_id else None
            resolved_rev_id: str | None = None
            if dto.review_id is not None:
                if allowed_set is not None:
                    raise AuthorityError("review_id is disabled when library scope is restricted")
                clean_rev = dto.review_id.strip()
                rrow = ws.db.conn.execute(
                    "SELECT id, kind, manuscript_source_id FROM reviews WHERE id = ? OR slug = ?",
                    (clean_rev, clean_rev),
                ).fetchone()
                if rrow is None or rrow["kind"] != "review" or rrow["manuscript_source_id"] is not None:
                    return _paginate_list([], offset=dto.offset, limit=dto.limit)
                resolved_rev_id = str(rrow["id"])
            if allowed_set is not None and resolved_sid and resolved_sid not in allowed_set:
                raise AuthorityError("source is outside the allowed scope for this chat")
            items = knowledge.list_items(
                ws,
                kind=dto.kind,
                source_id=resolved_sid,
                review_id=resolved_rev_id,
                active_only=bool(dto.active_only) if dto.active_only is not None else False,
            )
            if allowed_set is not None:
                items = [_filter_item_quotes_scope(it, allowed_set) for it in items if _item_in_allowed_papers(it, allowed_set)]
            elif synth_set is not None and resolved_sid is None:
                items = [it for it in items if _item_in_synth_scope(it, synth_set)]
            if dto.compact:
                items = [_compact_item_for_list(it) for it in items]
            return _paginate_list(items, offset=dto.offset, limit=dto.limit)
        if name == "quote":
            dto = AgentQuoteInput.model_validate(args)
            _require_reader_own(policy, dto.source_id, "quotes")
            q = knowledge.add_quote(ws, dto.source_id, dto.text, locator_type=dto.locator_type, locator=dto.locator, page=dto.page, lines=dto.lines, speaker=dto.speaker, label=dto.label, note=dto.note, actor="agent", model=model, session_id=sid)
            if info.agent in ("second-reader", "blind-auditor"):
                q = {k: v for k, v in q.items() if k not in ("label", "note", "check_state", "check_note", "owner", "origin_actor", "origin_model")}
            return q
        if name == "k_add":
            dto = AgentItemCreateInput.model_validate(args)
            if policy is not None and policy["kind"] == "reader" and allowed_set is not None and dto.review_id and dto.review_id.strip():
                raise AuthorityError("review_id is disabled when library scope is restricted")
            if policy is not None and policy["kind"] == "reader" and allowed_set is not None and dto.project_id and dto.project_id.strip():
                raise AuthorityError("project_id is disabled when library scope is restricted")
            resolved_sid = _resolve_source_id(dto.source_id) if dto.source_id else None
            resolved_about_sid = _resolve_source_id(dto.about_source_id) if dto.about_source_id else None
            _require_reader_own(policy, resolved_sid, "items")
            if policy is not None and policy["kind"] == "reader" and policy["own_source_id"]:
                for qid in dto.quote_ids:
                    _require_reader_own_quote(policy, qid, "item quotes")
            if allowed_set is not None:
                if resolved_about_sid and resolved_about_sid not in allowed_set:
                    raise AuthorityError("about_source_id is outside the allowed scope for this chat")
                for target_id in (*dto.supports, *dto.contests, *dto.answers):
                    target_item = knowledge.get_item(ws, target_id)
                    if not _item_in_allowed_papers(target_item, allowed_set):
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
            return knowledge.create_item(ws, kind=dto.kind, statement=dto.statement, source_id=resolved_sid, quote_ids=dto.quote_ids, about_work_id=dto.about_work_id, about_source_id=resolved_about_sid, stance=dto.stance, design=dto.design, sample_n=dto.sample_n, scope_text=dto.scope_text, method=dto.method, predicts=dto.predicts, model_type=dto.model_type or "", expected_answer=dto.expected_answer, study_id=dto.study_id, review_id=dto.review_id, review_col=dto.review_col, project_id=eff_project_id, from_note_id=dto.from_note_id, from_text=dto.from_text, grade=dto.grade.model_dump() if dto.grade else None, supports=dto.supports, contests=dto.contests, answers=dto.answers, paper_rq_ids=dto.paper_rq_ids, actor="agent", model=model, session_id=sid)
        if name == "k_set":
            dto = AgentItemUpdateInput.model_validate(args.get("fields") or {})
            if policy is not None and policy["kind"] == "reader" and policy["own_source_id"]:
                existing_item = knowledge.get_item(ws, str(args["item_id"]))
                _require_reader_own(policy, existing_item.get("source_id"), "item updates")
                if dto.quote_ids is not None:
                    for qid in dto.quote_ids:
                        _require_reader_own_quote(policy, qid, "item quotes")
            data = dto.model_dump(exclude_none=True)
            if "about_source_id" in data and data["about_source_id"]:
                data["about_source_id"] = _resolve_source_id(str(data["about_source_id"]))
                if allowed_set is not None and data["about_source_id"] not in allowed_set:
                    raise AuthorityError("about_source_id is outside the allowed scope for this chat")
            qids = data.pop("quote_ids", None)
            pq_ids = data.pop("paper_rq_ids", None)
            return knowledge.update_item(ws, str(args["item_id"]), data, quote_ids=qids, paper_rq_ids=pq_ids, actor="agent", model=model, session_id=sid)
        if name == "k_link":
            dto = AgentRelationInput.model_validate(args)
            if policy is not None and policy["kind"] == "reader" and policy["own_source_id"]:
                src_item = knowledge.get_item(ws, dto.src_item_id)
                _require_reader_own(policy, src_item.get("source_id"), "item links")
            if allowed_set is not None:
                dst_item = knowledge.get_item(ws, dto.dst_item_id)
                if not _item_in_allowed_papers(dst_item, allowed_set):
                    raise AuthorityError("target item is outside the allowed scope for this chat")
            return knowledge.link_items(ws, dto.src_item_id, dto.rel, dto.dst_item_id, actor="agent", model=model, session_id=sid)
        if name == "paper_profile":
            dto = AgentProfileFieldInput.model_validate(args)
            is_type = dto.field.strip().lower() == "type"
            _require_reader_own(policy, dto.source_id, "source types" if is_type else "profile fields")
            _require_reader_own_quote(policy, dto.quote_id, "source type quotes" if is_type else "profile field quotes")
            if dto.quote_id:
                _reject_critique_quotes([dto.quote_id])
            if is_type:
                return sources.set_source_type(ws, dto.source_id, dto.value, quote_id=dto.quote_id, actor="agent", model=model, session_id=sid)
            return sources.set_profile_field(ws, dto.source_id, dto.field, dto.value, quote_id=dto.quote_id, actor="agent", model=model, session_id=sid)
        if name == "paper_rq_add":
            dto = AgentPaperRQInput.model_validate(args)
            _require_reader_own(policy, dto.source_id, "paper RQs")
            _require_reader_own_quote(policy, dto.quote_id, "paper RQ quotes")
            if dto.quote_id:
                _reject_critique_quotes([dto.quote_id])
            return sources.add_paper_rq(ws, dto.source_id, dto.question, quote_id=dto.quote_id, actor="agent", model=model, session_id=sid)
        if name == "paper_rq_coverage":
            dto = AgentRQCoverageInput.model_validate(args)
            _require_reader_own(policy, dto.source_id, "RQ coverage")
            rq_row = ws.db.conn.execute("SELECT id, kind FROM items WHERE id = ?", (dto.rq_id,)).fetchone()
            if rq_row is None:
                raise LookupError(f"question not found: {dto.rq_id}")
            if rq_row["kind"] != "question":
                raise ValueError(f"{dto.rq_id} is a {rq_row['kind']}, not a workspace question (rq-)")
            if dto.quote_ids:
                for qid in dto.quote_ids:
                    _require_reader_own_quote(policy, qid, "RQ coverage quotes")
                _reject_critique_quotes(dto.quote_ids)
            return sources.set_rq_coverage(ws, dto.source_id, dto.rq_id, dto.coverage, note=dto.note, quote_ids=dto.quote_ids, actor="agent", model=model, session_id=sid)
        if name == "method_add":
            dto = AgentMethodInput.model_validate(args)
            _require_reader_own(policy, dto.source_id, "methods")
            _require_reader_own_quote(policy, dto.quote_id, "method passages")
            res = methods.add_method(ws, dto.source_id, dto.quote_id, actor="agent", model=model, session_id=sid, **dto.model_dump(exclude={"source_id", "quote_id"}))
            if allowed_set is not None:
                res = {
                    **res,
                    "passages": [p for p in res.get("passages") or [] if p.get("source_id") in allowed_set],
                    "critiques": [c for c in res.get("critiques") or [] if c.get("source_id") in allowed_set],
                }
            return res
        if name == "workspace_list":
            dto = AgentWorkspaceListInput.model_validate(args)
            if dto.kind == "rq_tracking":
                return synthesis.rq_tracking_summary(ws)
            ws_builders: dict[str, Callable[[], list[dict[str, Any]]]] = {
                "clusters": lambda: [dict(r) for r in ws.db.conn.execute("SELECT * FROM clusters ORDER BY updated_at DESC, id ASC").fetchall()],
                "collections": lambda: [{k: c.get(k) for k in ("id", "name", "parent_id", "path", "source_count")} for c in sources.list_collections(ws)],
                "methods": lambda: [{**{k: m[k] for k in ("id", "name", "aliases", "description")}, "introduced_by": m["source_id"], "sources": sorted({p["source_slug"] for p in m["passages"]})} for m in methods.list_methods(ws)],
                "proposals": lambda: proposals.list_proposals(ws, status="open", include_manuscripts=False),
                "questions": lambda: synthesis.open_questions(ws),
                "reviews": lambda: [{**{k: r[k] for k in ("id", "slug", "title", "questions", "columns", "scope")}, "included_count": r.get("included_count", 0)} for r in reviews.list_reviews(ws, kind="review", with_included_counts=True)],
            }
            return _paginate_list(ws_builders[dto.kind](), offset=dto.offset, limit=dto.limit)
        if name == "work_add":
            dto = AgentWorkInput.model_validate(args)
            citing = _resolve_source_id(dto.source_id) if dto.source_id else None
            match_lib: list[dict[str, Any]] | None = None
            is_reader = policy is not None and policy["kind"] == "reader"
            if is_reader:
                _require_reader_own(policy, citing or "", "cited works")
                if not policy["search_library"]:
                    match_lib = []
                elif allowed_set is not None:
                    match_lib = [s for s in citations._load_library_index(ws) if s["id"] in allowed_set]
            match = citations.match_work(ws, title=dto.title, authors=dto.authors, year=dto.year, doi=dto.doi, citing_source_id=citing, lib=match_lib)
            res = sources.add_work(ws, reference_text=dto.reference_text, title=dto.title, authors=dto.authors, year=dto.year, doi=dto.doi, matched_source_id=match, actor="agent", session_id=sid)
            if is_reader and res.get("matched_source_id") is not None:
                if not policy["search_library"] or (allowed_set is not None and res["matched_source_id"] not in allowed_set):
                    res = {**res, "matched_source_id": None}
            return res
        if name == "propose":
            dto = AgentProposalInput.model_validate(args)
            if policy is not None and policy["kind"] == "reader" and policy["own_source_id"]:
                _check_reader_propose_target(policy, dto, allowed_set)
            return proposals.create_proposal(ws, kind=dto.kind, target_type=dto.target_type, target_id=dto.target_id, after=dto.after, reason=dto.reason, score=dto.score, actor="agent", model=model, session_id=sid)
        if name == "review_grid":
            dto = AgentReviewGridInput.model_validate(args)
            want_critiques = (
                False if dto.view == "summary"
                else (bool(dto.include_critiques) if dto.include_critiques is not None else bool(reviews.get_review(ws, dto.review_ref).get("appraisal")))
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
        if name == "blind_review_check":
            return reviews.blind_review_metadata(ws, str(args["review_ref"]))
        if name == "eval_read":
            dto = AgentEvalReadInput.model_validate(args)
            view = dto.view if dto.view is not None else ("evaluation" if dto.eval_ref is not None else "rubrics")
            if view == "rubrics":
                return reviews.list_rubrics(ws)
            assert dto.eval_ref is not None
            verify_ids = _require_manuscript_session(info)
            ev = reviews.get_evaluation(ws, dto.eval_ref)
            ms = ev.get("manuscript")
            if verify_ids is not None and (not ms or ms.get("id") not in verify_ids):
                raise ManuscriptError("verify --manuscript can only inspect its target dossier")
            if view == "evaluation":
                if policy is not None and policy["kind"] == "manuscript" and (not ms or ms.get("id") not in policy["dossier_ids"]):
                    raise AuthorityError("manuscript chat can only inspect its active dossier")
                return ev
            if not ms:
                raise LookupError(f"manuscript not found for {dto.eval_ref}")
            if policy is not None and policy["kind"] == "manuscript" and ms.get("id") not in policy["dossier_ids"]:
                raise AuthorityError("manuscript chat can only inspect its active dossier")
            return citations.list_manuscript_citations(ws, ms["id"], citation_ids=dto.citation_ids)
        if name == "manuscript_grep":
            verify_ids = _require_manuscript_session(info)
            if verify_ids is not None:
                ms_src = sources.get_source(ws, str(args["manuscript_ref"]))
                if ms_src["id"] not in verify_ids:
                    raise ManuscriptError("verify --manuscript can only grep its target dossier and attachments")
            if policy is not None and policy["kind"] == "manuscript":
                ms_src = sources.get_source(ws, str(args["manuscript_ref"]))
                if ms_src["id"] not in policy["dossier_ids"]:
                    raise AuthorityError("manuscript chat can only grep its active dossier and attachments")
            lim = _clamp_limit(args.get("limit"), 100)
            return search.grep_manuscript(ws, str(args["manuscript_ref"]), str(args["pattern"]), limit=lim)
        if name == "eval_record":
            verify_ids = _require_manuscript_session(info)
            dto = AgentEvalFindingInput.model_validate(args)
            if verify_ids is not None:
                ev_row = reviews._resolve_evaluation_row(ws, dto.review_id)
                if not ev_row.get("manuscript_source_id") or ev_row["manuscript_source_id"] not in verify_ids:
                    raise ManuscriptError("verify --manuscript can only record findings for its target dossier")
            if policy is not None and policy["kind"] == "manuscript":
                ev_row = reviews._resolve_evaluation_row(ws, dto.review_id)
                if not ev_row.get("manuscript_source_id") or ev_row["manuscript_source_id"] != policy["own_source_id"]:
                    raise AuthorityError("manuscript chat can only suggest review notes for its active dossier")
                pl = dto.payload or {}
                has_cited_quote = bool(str(pl.get("cited_quote") or pl.get("source_quote") or "").strip())
                cited_ref = str(pl.get("cited_source_id") or pl.get("source_id") or pl.get("cited_source") or "").strip()
                cit_id = str(pl.get("citation_id") or "").strip()
                if not cited_ref and cit_id and has_cited_quote:
                    crow = ws.db.conn.execute(
                        "SELECT matched_source_id FROM manuscript_citations WHERE id = ? AND source_id = ?",
                        (cit_id, policy["own_source_id"]),
                    ).fetchone()
                    if crow and crow["matched_source_id"]:
                        cited_ref = str(crow["matched_source_id"])
                if cited_ref or has_cited_quote:
                    if not policy.get("search_library"):
                        raise AuthorityError("Research library access is off for this chat; enable 'Search library' to cite library papers in review notes")
                    if cited_ref and allowed_set is not None:
                        try:
                            resolved_cited_id = _resolve_source_id(cited_ref)
                        except LookupError:
                            raise AuthorityError("cited source is outside the allowed library scope for this chat")
                        if resolved_cited_id not in allowed_set:
                            raise AuthorityError("cited source is outside the allowed library scope for this chat")
            return reviews.record_eval_finding(ws, dto.review_id, category=dto.category, verdict_kind=dto.verdict_kind, payload=dto.payload, ai_comment=dto.ai_comment, actor="agent", model=model, session_id=sid)
        if name == "code_read":
            dto = AgentCodeReadInput.model_validate(args)
            if dto.codebook_ref is None:
                cbs = coding.list_codebooks(ws)
                return _filter_codebook_list_scope(cbs, allowed_set) if allowed_set is not None else cbs
            if dto.view == "style":
                max_ex = min(dto.max_examples, 10) if dto.max_examples is not None else 3
                sg = coding.style_guide(ws, dto.codebook_ref, max_examples=max_ex)
                return _filter_code_style_scope(sg, allowed_set) if allowed_set is not None else sg
            if allowed_set is not None:
                if dto.source_id:
                    req_id = _resolve_source_id(dto.source_id)
                    if req_id not in allowed_set:
                        raise AuthorityError("source is outside the allowed scope for this chat")
                    return coding.get_codebook(ws, dto.codebook_ref, source_id=req_id)
                if len(allowed_set) == 1:
                    return coding.get_codebook(ws, dto.codebook_ref, source_id=next(iter(allowed_set)))
                return _filter_codebook_scope(coding.get_codebook(ws, dto.codebook_ref), allowed_set)
            return coding.get_codebook(ws, dto.codebook_ref, source_id=dto.source_id)
        if name == "viz_read":
            dto = AgentVizReadInput.model_validate(args)
            if dto.slug is not None:
                res = synthesis.viz_for_agent(ws, dto.slug)
                _check_viz_reader_scope(
                    viz_parent,
                    res["meta"].get("source_id"),
                    res["meta"].get("collection_id"),
                    "visualization is outside the allowed scope for this Reader chat",
                )
                return res
            rows = ws.db.conn.execute("SELECT * FROM visualizations ORDER BY updated_at DESC, id ASC").fetchall()
            if _is_viz_reader_restricted(viz_parent):
                rows = [r for r in rows if _viz_allowed_in_reader_scope(viz_parent, r["source_id"], r["collection_id"])]
            return _paginate_list([synthesis.viz_summary(dict(r)) for r in rows], offset=dto.offset, limit=dto.limit)
        if name == "viz_save":
            dto = AgentVizSaveInput.model_validate(args)
            if dto.patch is not None:
                existing = ws.db.conn.execute(
                    "SELECT * FROM visualizations WHERE slug = ? OR id = ?",
                    (dto.slug, dto.slug),
                ).fetchone()
                if existing is None:
                    raise LookupError(f"visualization not found: {dto.slug}")
                _check_viz_reader_scope(
                    viz_parent,
                    existing["source_id"],
                    existing["collection_id"],
                    "cannot modify a visualization outside the allowed scope for this Reader chat",
                )
                old_spec = json.loads(existing["spec_json"] or "{}")
                patched_spec = viz_spec.patch_spec(old_spec, dto.patch)
                new_title = dto.title.strip() if (isinstance(dto.title, str) and dto.title.strip()) else str(patched_spec.get("title") or existing["title"])
                if existing["owner"] == "human":
                    return _viz_propose_if_human(
                        dict(existing),
                        new_title=new_title,
                        new_spec=patched_spec,
                        patch=dto.patch,
                        prompt=dto.prompt,
                        reason=dto.reason,
                        model=model,
                        sid=sid,
                    )
                saved = synthesis.patch_viz(
                    ws,
                    str(existing["slug"]),
                    patch=dto.patch,
                    title=dto.title,
                    prompt=dto.prompt,
                    actor="agent",
                    model=model,
                    session_id=sid,
                )
                return {**synthesis.viz_summary(saved), "status": "saved"}
            assert dto.spec is not None and dto.title is not None
            clean_slug = synthesis.valid_slug(dto.slug)
            existing = ws.db.conn.execute("SELECT * FROM visualizations WHERE slug = ?", (clean_slug,)).fetchone()
            eff_source_id = dto.source_id
            eff_collection_id = dto.collection_id
            eff_scope: dict[str, Any] | None = None
            if viz_parent is not None:
                if _is_viz_reader_restricted(viz_parent):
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
                _check_viz_reader_scope(
                    viz_parent,
                    existing["source_id"],
                    existing["collection_id"],
                    "cannot modify a visualization outside the allowed scope for this Reader chat",
                )
                if existing["owner"] == "human":
                    validated = viz_spec.normalize_spec(dto.spec)
                    return _viz_propose_if_human(
                        dict(existing),
                        new_title=dto.title.strip(),
                        new_spec=validated,
                        prompt=dto.prompt,
                        reason=dto.reason,
                        model=model,
                        sid=sid,
                    )
                if eff_scope is not None:
                    merged_existing = json.loads(existing["scope_json"] or "{}")
                    eff_scope = {**merged_existing, **eff_scope}
            saved = synthesis.save_viz(
                ws,
                dto.slug,
                title=dto.title,
                spec=dto.spec,
                scope=eff_scope,
                source_id=eff_source_id,
                collection_id=eff_collection_id,
                prompt=dto.prompt,
                actor="agent",
                model=model,
                session_id=sid,
            )
            return {**synthesis.viz_summary(saved), "status": "saved"}
        if name == "viz_export":
            dto = AgentVizExportInput.model_validate(args)
            if _is_viz_reader_restricted(viz_parent):
                vrow = ws.db.conn.execute(
                    "SELECT source_id, collection_id FROM visualizations WHERE slug = ? OR id = ?",
                    (dto.slug, dto.slug),
                ).fetchone()
                if vrow is None:
                    raise LookupError(f"visualization not found: {dto.slug}")
                _check_viz_reader_scope(
                    viz_parent,
                    vrow["source_id"],
                    vrow["collection_id"],
                    "visualization is outside the allowed scope for this Reader chat",
                )
            bundle = export_artifact(ws, "viz", dto.slug)
            written = bundle.write_to_dir(ws.exports_dir)
            return {"files": [str(p.relative_to(ws.root)) for p in written]}
        if name == "note_read":
            dto = AgentNoteReadInput.model_validate(args)
            if dto.note_ref is not None:
                if _is_reader_note_restricted(policy, allowed_set):
                    assert policy is not None
                    nrow = ws.db.conn.execute("SELECT id FROM notes WHERE id = ? OR slug = ?", (dto.note_ref, dto.note_ref)).fetchone()
                    nid = _require_reader_note_access(policy, sid, str(nrow["id"]) if nrow is not None else None)
                    return notes_chats.get_note(ws, nid)
                return notes_chats.get_note(ws, dto.note_ref)
            all_notes = notes_chats.list_notes(ws)
            if _is_reader_note_restricted(policy, allowed_set):
                assert policy is not None
                allowed_nids = policy["allowed_note_ids"] | _session_created_note_ids(sid)
                all_notes = [n for n in all_notes if n["id"] in allowed_nids]
            return _paginate_list(all_notes, offset=dto.offset, limit=dto.limit)
        if name == "annotate":
            dto = AgentAnnotationInput.model_validate(args)
            src = sources.get_source(ws, dto.source_id)
            if policy is not None and policy["kind"] == "manuscript":
                if src["id"] not in policy["dossier_ids"]:
                    raise AuthorityError("manuscript chat can only annotate its active dossier and attachments")
            elif policy is not None and policy["kind"] == "reader":
                _require_reader_own(policy, src["id"], "annotations")
                if src["kind"] == "manuscript":
                    raise ManuscriptError("manuscripts cannot be annotated from Reader chat")
            else:
                if src["kind"] == "manuscript":
                    raise ManuscriptError("manuscripts can only be annotated from manuscript-chat")
                if policy is not None and policy["kind"] == "synth":
                    sids = policy.get("synth_allowed_paper_ids")
                    if sids is not None and src["id"] not in sids:
                        raise AuthorityError("source is outside the allowed scope for this chat")
            return sources.add_annotation(
                ws,
                src["id"],
                page=dto.page,
                rects=[],
                text=dto.text,
                color=dto.color,
                note=dto.note,
                actor="agent",
                model=model,
                session_id=sid,
            )
        if name == "note_write":
            dto = AgentNoteWriteInput.model_validate(args)
            if policy is not None and policy["kind"] == "manuscript":
                raise AuthorityError("manuscript chat cannot write research notes")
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
                    model=model,
                    session_id=sid,
                )
            existing = ws.db.conn.execute(
                "SELECT * FROM notes WHERE id = ? OR slug = ?",
                (dto.slug, dto.slug),
            ).fetchone()
            if _is_reader_note_restricted(policy, allowed_set):
                assert policy is not None
                _require_reader_note_access(policy, sid, str(existing["id"]) if existing is not None else None)
            elif existing is None:
                raise LookupError(f"note not found: {dto.slug}")
            assert existing is not None
            if dto.mode == "append":
                return notes_chats.append_to_note(
                    ws,
                    str(existing["id"]),
                    dto.body_md,
                    project_id=dto.project_id,
                    folder_id=dto.folder_id,
                    actor="agent",
                    model=model,
                    session_id=sid,
                )
            return notes_chats.upsert_note(
                ws,
                str(existing["slug"]),
                title=dto.title or str(existing["title"]),
                body_md=dto.body_md,
                project_id=dto.project_id,
                folder_id=dto.folder_id,
                actor="agent",
                model=model,
                session_id=sid,
            )
        raise ValueError(f"unknown tool: {name!r}")

    @app.get("/agent-mcp/tools")
    def list_tools() -> dict[str, Any]:
        return {"tools": _tool_catalog()}

    @app.post("/agent-mcp/call")
    def call_tool(
        body: ToolCallRequest,
        x_opencode_session: str | None = Header(default=None, alias="X-OpenCode-Session"),
    ) -> JSONResponse:
        try:
            info = _verify_session(x_opencode_session)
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
        except AuthorityError as e:
            return JSONResponse({"ok": False, "error": str(e)}, status_code=403)
        except (ValidationError, ValueError, KeyError, TypeError, ManuscriptError, sqlite3.IntegrityError) as e:
            return JSONResponse({"ok": False, "error": f"missing argument: {e.args[0]}" if type(e) is KeyError and e.args else str(e)}, status_code=400)
        except LookupError as e:
            return JSONResponse({"ok": False, "error": str(e)}, status_code=404)
        except TimeoutError as e:
            return JSONResponse({"ok": False, "error": str(e)}, status_code=408)

    return app

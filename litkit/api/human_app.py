"""Human-facing FastAPI application (:8765): Angular SPA, typed REST routers, exports, and SSE.

Runtime instantiates FastAPI(docs_url=None, redoc_url=None, openapi_url=None) so no Swagger CDN
requests or schema endpoints are exposed over HTTP. OpenAPI 3.1 is exported offline via `litkit openapi`.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import secrets
import sqlite3
import tempfile
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response, StreamingResponse
from pydantic import Field, field_validator

from ..agent import AgentDown, AgentHTTPError, NotSandboxed, format_agent_error, sandbox

logger = logging.getLogger(__name__)
from ..db import AuthorityError, ManuscriptError, UndoConflictError, entity_history
from ..export import (
    export_artifact,
    export_scoped_bundle,
    export_workspace_bundle,
    safe_download_filename,
    supported_kinds,
)
from ..model_spec import parse_model_spec
from ..models import StrictModel
from ..services import Workspace, checking, citations, coding, comparisons, ingest, knowledge, methods, notes_chats, proposals, reading, reviews, safe_child, search, sources, synthesis
from .agent_runner import AgentRunner
from .events import EventBus
from .middleware import (
    FILE_CSP,
    HumanSecurityMiddleware,
    MAX_PDF_UPLOAD_BYTES,
    MAX_TEXT_UPLOAD_BYTES,
    PDF_CSP,
    PayloadTooLargeError,
    read_limited_body,
)


class RenameBody(StrictModel):
    slug: str


class MetaUpdateBody(StrictModel):
    title: str | None = None
    authors: list[str] | None = None
    year: int | None = None
    clear_year: bool = False
    venue: str | None = None
    doi: str | None = None
    page_offset: int | None = None
    clear_page_offset: bool = False


class ProfileSetBody(StrictModel):
    value: str
    quote_id: str | None = None


class CheckVerdictBody(StrictModel):
    verdict: Literal["accept", "reject"]
    note: str = ""
    expected_sig: str | None = None


class VizRenameBody(StrictModel):
    title: str


class VizCopyBody(StrictModel):
    slug: str | None = None


class CompareCandidateBody(StrictModel):
    ref: str


class CompareCapabilityBody(StrictModel):
    type: Literal["explanation", "process", "method"]
    name: str
    description: str = ""


class CompareCapabilityUpdateBody(StrictModel):
    name: str | None = None
    description: str | None = None
    essential: bool | None = None


class CompareEvidenceBody(StrictModel):
    id: str
    result: str = ""
    metric: str = ""
    dataset: str = ""
    setting: str = ""


class CompareCellBody(StrictModel):
    value: Literal["yes", "partly", "no", "not_addressed"]
    note: str = ""
    evidence: list[CompareEvidenceBody] = []


class CompareCheckBody(StrictModel):
    verdict: Literal["accept", "reject"]
    note: str = ""


class MethodCreateBody(StrictModel):
    source_id: str
    quote_id: str
    name: str


class MethodUpdateBody(StrictModel):
    name: str
    aliases: list[str]
    description: str
    source_id: str | None


class MethodMergeBody(StrictModel):
    into: str


class ItemVerdictBody(CheckVerdictBody):
    settle_objections: bool = False


class EvalCheckBody(StrictModel):
    verdict: Literal["confirm", "dismiss"]
    comment: str = ""


class EvalFindingCreateBody(StrictModel):
    category: Literal["cited_claims", "own_results", "materials", "quality", "draft_followup"] = "quality"
    verdict_kind: str = "comment"
    payload: dict[str, Any] = {}
    comment: str = ""


class EvalFindingNoteBody(StrictModel):
    comment: str


class DossierCreateBody(StrictModel):
    title: str
    slug: str | None = None
    doc_type: Literal["expose", "manuscript", "thesis", "artifacts", "other"] = "manuscript"
    follows_source_id: str | None = None
    rubric_id: str | None = None
    draft_label: str = ""


class CitationSelectBody(StrictModel):
    preset: Literal["spot_check", "high_risk", "core_refs", "section", "all_in_library"]
    count: int = 10
    section: str | None = None
    seed: int = 42
    only_in_library: bool = True
    unverified_only: bool = True


class RetractBody(StrictModel):
    reason: str = ""
    retracted: bool = True


class QuoteCreateBody(StrictModel):
    source_id: str
    text: str
    locator_type: Literal["page", "line", "figure", "table"] = "page"
    locator: str = ""
    page: int | None = None
    lines: list[int] | None = None
    speaker: str = ""
    label: str = ""
    note: str = ""
    verify_verbatim: bool = True


class ModelTypeBody(StrictModel):
    model_type: Literal["explanation", "process"]


class ItemCreateBody(StrictModel):
    kind: Literal["cited", "finding", "synthesized", "model", "question"]
    statement: str
    source_id: str | None = None
    quote_ids: list[str] = []
    stance: Literal["supports", "contests", "mixed"] | None = None
    design: str = ""
    sample_n: str = ""
    scope_text: str = ""
    method: str = ""
    predicts: str = ""
    model_type: Literal["", "explanation", "process"] = ""
    expected_answer: str = ""
    review_id: str | None = None
    review_col: str = ""
    project_id: str | None = None
    grade: dict[str, Any] | None = None
    supports: list[str] = []
    contests: list[str] = []
    answers: list[str] = []
    paper_rq_ids: list[str] = []
    from_note_id: str | None = None
    from_text: str | None = None


class ItemUpdateBody(StrictModel):
    statement: str | None = None
    stance: Literal["supports", "contests", "mixed"] | None = None
    design: str | None = None
    sample_n: str | None = None
    scope_text: str | None = None
    method: str | None = None
    predicts: str | None = None
    expected_answer: str | None = None
    free_text: str | None = None
    grade: dict[str, Any] | None = None
    clear_grade: bool = False
    quote_ids: list[str] | None = None


class PaperRQCreateBody(StrictModel):
    question: str
    quote_id: str | None = None


class PaperLinksBody(StrictModel):
    paper_rq_ids: list[str]


class LinkBody(StrictModel):
    src_item_id: str
    rel: Literal["supports", "contests", "answers", "about"]
    dst_item_id: str


class LinkReverseBody(StrictModel):
    src_item_id: str
    dst_item_id: str


class ReviewCreateBody(StrictModel):
    slug: str
    title: str
    kind: Literal["review", "evaluation"] = "review"
    questions: list[str] = []
    columns: list[dict[str, Any]] | None = None
    appraisal: bool = False
    scope: dict[str, Any] | None = None
    manuscript_source_id: str | None = None
    rubric_id: str | None = None


class InclusionBody(StrictModel):
    source_id: str
    decision: Literal["include", "exclude", "maybe"]
    reason: str = ""


class ClusterCreateBody(StrictModel):
    slug: str
    title: str = ""
    kind: Literal["claims", "quotes", "rqs"] = "claims"
    groups_count: int = 4
    scope: dict[str, Any] | None = None


class ClusterRenameBody(StrictModel):
    title: str


class PaperMapCreateBody(StrictModel):
    slug: str
    title: str
    x_neg: str
    x_pos: str
    y_neg: str
    y_pos: str
    scope: dict[str, Any] | None = None


class PaperMapRenameBody(StrictModel):
    title: str


class SuggestNewCollectionsBody(StrictModel):
    source_ids: list[str]
    parent_id: str | None = None
    model: str | None = None


class NoteSaveBody(StrictModel):
    title: str = ""
    body_md: str = ""
    project_id: str | None = None
    clear_project: bool = False
    include_in_evidence: bool | None = None
    create_only: bool = False
    expected_hash: str | None = None


class NoteAppendBody(StrictModel):
    text: str
    create_title: str | None = None
    project_id: str | None = None


class NoteVersionCreateBody(StrictModel):
    name: str = ""
    description: str = ""


class NoteVersionUpdateBody(StrictModel):
    name: str | None = None
    description: str | None = None


class NoteVersionRestoreBody(StrictModel):
    save_current_name: str | None = None
    save_current_description: str = ""


_SCOPE_IN_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,120}$")
_JOB_TEXT_BAD_RE = re.compile(r"[`!$@\x00-\x1f\x7f]")


class NotePointCheckBody(StrictModel):
    model: str | None = None
    scope_in: str | None = None

    @field_validator("scope_in")
    @classmethod
    def _valid_scope_in(cls, v: str | None) -> str | None:
        if v is None:
            return None
        s = v.strip()
        if not s:
            return None
        if s.startswith("-") or not _SCOPE_IN_RE.match(s):
            raise ValueError("scope_in must match ^[A-Za-z0-9._:/-]{1,120}$ and not start with '-'")
        return s


class ChatCreateBody(StrictModel):
    kind: Literal["reader", "synth", "manuscript"]
    title: str = ""
    source_id: str | None = None
    project_id: str | None = None
    scope: dict[str, Any] | None = None
    note_id: str | None = None
    model: str = ""
    thinking: str = ""


class ChatUpdateBody(StrictModel):
    title: str | None = None
    model: str | None = None
    thinking: str | None = None
    project_id: str | None = None
    clear_project: bool = False
    scope: dict[str, Any] | None = None
    note_id: str | None = None
    clear_note: bool = False


class UndoBody(StrictModel):
    session_ids: list[str]


class CollectionBody(StrictModel):
    name: str
    description: str = ""
    parent_id: str | None = None


class CollectionUpdateBody(StrictModel):
    name: str | None = None
    description: str | None = None
    parent_id: str | None = None
    clear_parent: bool = False


class SuggestCollectionsBatchBody(StrictModel):
    source_ids: list[str]
    model: str | None = None


class ScanCollectionSourcesBody(StrictModel):
    source_ids: list[str] | None = None
    model: str | None = None


class ScreenReviewSourcesBody(StrictModel):
    source_ids: list[str] | None = None
    model: str | None = None


class CollectionSourceReasonBody(StrictModel):
    reason: str = ""


class ProposalAcceptBody(StrictModel):
    collections: list[str] | None = None


class SynthProjectCreateBody(StrictModel):
    title: str
    description: str = ""
    scope: dict[str, Any] = {}
    slug: str | None = None


class SynthProjectUpdateBody(StrictModel):
    title: str | None = None
    description: str | None = None
    scope: dict[str, Any] | None = None


class SourceCollectionsBody(StrictModel):
    collections: list[str]
    reasons: dict[str, str] | None = None


class StudyProfileBody(StrictModel):
    profile: dict[str, str]


class AnnotationCreateBody(StrictModel):
    page: int | None = None
    rects: list[list[float]] = []
    text: str
    color: str = "yellow"
    note: str = ""
    block_id: str | None = None
    section: str = ""


class AnnotationUpdateBody(StrictModel):
    color: str | None = None
    note: str | None = None


class InboxFileBody(StrictModel):
    title: str = ""
    authors: list[str] = []
    year: int | None = None
    venue: str = ""
    doi: str = ""
    slug: str | None = None
    kind: Literal["paper", "transcript", "manuscript"] | None = None
    collections: list[str] | None = None
    use_filename: bool = False


class InboxRunBody(StrictModel):
    file_names: bool = False
    model: str | None = None


class AutoNameBody(StrictModel):
    model: str | None = None
    apply: bool = True
    inspect_more: bool | None = None


class SettingsUpdateBody(StrictModel):
    default_model: str | None = None
    small_model: str | None = None
    verifier_model: str | None = None
    second_reader_model: str | None = None
    embed_model: str | None = None
    embed_query_prefix: str | None = None
    embed_doc_prefix: str | None = None
    search_semantic_weight: float | None = None
    search_rrf_k: int | None = None
    search_candidate_pool: int | None = None
    search_default_limit: int | None = None
    search_context_paragraphs: bool | None = None
    search_score_floor: bool | None = None
    search_min_cosine: float | None = None
    search_near_margin: float | None = None
    search_auto_embed_max: int | None = None
    auto_name_on_upload: bool | None = None
    auto_name_inspect_more: bool | None = None
    extract_on_add: bool | None = None
    verify_after_read: bool | None = None
    extract_defaults: list[str] | None = None
    extract_mode: Literal["search", "full"] | None = None


class ClusterEditBody(StrictModel):
    op: Literal["rename_group", "add_group", "merge_groups", "move_item", "drop_group"]
    payload: dict[str, Any] = {}


class CodebookCreateBody(StrictModel):
    title: str
    slug: str | None = None
    description: str = ""
    scope: dict[str, Any] = {}


class CodebookUpdateBody(StrictModel):
    title: str | None = None
    description: str | None = None
    scope: dict[str, Any] | None = None


class CodeNodeCreateBody(StrictModel):
    name: str
    parent_id: str | None = None
    definition: str = ""
    color: str = ""
    sort_order: int | None = None
    migrate_parent_quotes: bool = False


class CodeNodeUpdateBody(StrictModel):
    name: str | None = None
    definition: str | None = None
    color: str | None = None
    sort_order: int | None = None
    parent_id: str | None = None
    move_parent: bool = False


class CodeNodeMergeBody(StrictModel):
    source_ids: list[str]


class CodeAssignBody(StrictModel):
    quote_id: str | None = None
    code_id: str | None = None
    source_id: str | None = None
    text: str | None = None
    new_path: list[str] | None = None
    definition: str = ""
    page: int | None = None
    lines: list[int] | None = None
    speaker: str = ""
    note: str = ""


class CodeAssignmentMoveBody(StrictModel):
    from_code_id: str
    quote_id: str
    to_code_id: str
    note: str | None = None


class CodeAssignmentCheckItem(StrictModel):
    code_id: str
    quote_id: str


class CodeAssignmentCheckBody(StrictModel):
    items: list[CodeAssignmentCheckItem]
    verdict: Literal["accept", "reject"]
    note: str = ""


class ReviewUpdateBody(StrictModel):
    title: str | None = None
    questions: list[str] | None = None
    criteria: dict[str, Any] | None = None
    columns: list[dict[str, Any]] | None = None
    appraisal: bool | None = None
    scope: dict[str, Any] | None = None
    rubric_id: str | None = None
    doc_type: Literal["expose", "manuscript", "thesis", "artifacts", "other"] | None = None
    draft_label: str | None = None
    overall_grade: str | None = None
    overall_comment: str | None = None
    follows_source_id: str | None = None
    clear_follows: bool = False


class EvaluationMetaUpdateBody(StrictModel):
    title: str | None = None
    follows_source_id: str | None = None
    clear_follows: bool = False
    doc_type: Literal["expose", "manuscript", "thesis", "artifacts", "other"] | None = None
    draft_label: str | None = None
    rubric_id: str | None = None
    overall_grade: str | None = None
    overall_comment: str | None = None


class RubricBody(StrictModel):
    slug: str
    title: str
    scale: list[str]
    criteria: list[dict[str, str]]


class RubricMarkBody(StrictModel):
    criterion_key: str
    mark: str = ""
    comment: str = ""


class JobStartBody(StrictModel):
    cmd: Literal["read", "code", "propose", "verify", "query", "discuss", "brainstorm", "criticize", "counterfactual", "devil", "inbox", "lint", "viz"]
    text: str = ""
    model: str | None = None

    @field_validator("text")
    @classmethod
    def _valid_text(cls, v: str) -> str:
        if len(v) > 500:
            raise ValueError("job text cannot exceed 500 characters")
        if _JOB_TEXT_BAD_RE.search(v):
            raise ValueError("job text contains disallowed characters")
        return v


_MAX_QUESTION_ANSWER_CHARS = 2000
_MAX_REPLY_MSG_CHARS = 1000
_QUESTION_KEY_RE = re.compile(r"^q[0-9]{1,2}\Z")


class PermissionReplyBody(StrictModel):
    decision: Literal["once", "reject"]
    message: str | None = None

    @field_validator("message")
    @classmethod
    def _valid_message(cls, v: str | None) -> str | None:
        if v is not None and len(v) > _MAX_REPLY_MSG_CHARS:
            raise ValueError(f"permission reply message cannot exceed {_MAX_REPLY_MSG_CHARS} characters")
        return v


class QuestionReplyBody(StrictModel):
    answer: dict[str, Any] | None = None
    message: str = ""

    @field_validator("answer")
    @classmethod
    def _valid_answer(cls, v: dict[str, Any] | None) -> dict[str, Any] | None:
        if v is None:
            return None
        if len(v) > 20:
            raise ValueError("at most 20 question answers may be submitted at once")
        for k, val in v.items():
            if not isinstance(k, str) or not _QUESTION_KEY_RE.fullmatch(k):
                raise ValueError(f"invalid question key: {k!r}")
            texts = val if isinstance(val, list) else [val]
            if len(texts) > 50:
                raise ValueError("at most 50 values per question answer")
            for t in texts:
                if not isinstance(t, str):
                    raise ValueError("question answers must be strings")
                if len(t) > _MAX_QUESTION_ANSWER_CHARS:
                    raise ValueError(f"Each answer can be at most {_MAX_QUESTION_ANSWER_CHARS:,} characters.")
        return v

    @field_validator("message")
    @classmethod
    def _valid_message(cls, v: str) -> str:
        if len(v) > 400:
            raise ValueError("dismissal message cannot exceed 400 characters")
        return v


class ReaderContextBody(StrictModel):
    source_id: str | None = None
    page: int | None = None
    section: str = ""
    selection: str = ""
    include_current_page: bool = False
    pages: list[int] = Field(default_factory=list)
    include_annotations: bool = True
    annotation_ids: list[str] | None = None


class ChatTurnBody(StrictModel):
    content: str
    propose: bool = False
    model: str | None = None
    small_model: str | None = None
    thinking: str | None = None
    note_slug: str | None = None
    note_slugs: list[str] | None = None
    linked_refs: list[str] | None = None
    stance: str = "discuss"
    reader_context: ReaderContextBody | None = None
    full_source: bool = False
    search_library: bool | None = None
    library_collections: list[str] | None = None
    library_sources: list[str] | None = None


def _pdf_cache_etag(
    src: dict[str, Any],
    *,
    kind: str,
    page: int,
    dpi: int | None = None,
    quote: str | None = None,
) -> str:
    hashes = src.get("media_hashes") or {}
    ver = str(hashes.get("source.pdf") or src.get("updated_at") or "")
    raw = f"{kind}:{src['id']}:{ver}:{page}:{dpi if dpi is not None else ''}:{(quote or '').strip()}"
    return f'"{hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]}"'


def _etag_matches(request: Request, etag: str) -> bool:
    inm = (request.headers.get("if-none-match") or "").strip()
    if not inm:
        return False
    if inm == "*":
        return True
    for part in inm.split(","):
        tok = part.strip()
        if tok.startswith("W/"):
            tok = tok[2:].strip()
        if tok == etag:
            return True
    return False


def _export_response(filename: str, data: bytes, media_type: str) -> Response:
    safe_name = safe_download_filename(filename)
    return Response(
        content=data,
        media_type=media_type,
        headers={
            "Content-Disposition": f'attachment; filename="{safe_name}"',
            "Content-Security-Policy": FILE_CSP,
            "X-Content-Type-Options": "nosniff",
        },
    )


def create_human_app(
    ws: Workspace,
    *,
    token: str | None = None,
    public_port: int = 8765,
    ui_dist: Path | None = None,
    event_bus: EventBus | None = None,
) -> FastAPI:
    """Create the human-facing FastAPI app (:8765) with zero /agent-mcp/* routes."""
    app = FastAPI(title="litkit", version="1.0.0", docs_url=None, redoc_url=None, openapi_url=None)
    tok = token or secrets.token_urlsafe(32)
    bus = event_bus or EventBus()
    dist_dir = ui_dist or (Path(__file__).resolve().parent.parent / "ui" / "dist" / "browser")

    ws.db.add_commit_listener(lambda rev_id, tables: bus.publish({"t": "change", "rev_id": rev_id, "tables": sorted(tables)}))
    runner = AgentRunner(ws, bus)
    ws.on_source_added = runner.extract_on_add
    if os.environ.get("LITDESK_AGENT_URL") and sandbox(runner.oc.url)["ok"]:
        runner.hub.start()
    upload_sem = asyncio.Semaphore(2)
    app.add_middleware(HumanSecurityMiddleware, token=tok, public_port=public_port)
    app.state.token = tok
    app.state.ws = ws
    app.state.bus = bus
    app.state.runner = runner

    @app.exception_handler(NotSandboxed)
    async def _not_sandboxed(_: Request, exc: NotSandboxed) -> JSONResponse:
        return JSONResponse({"error": str(exc)}, status_code=403)

    @app.exception_handler(AgentDown)
    async def _agent_down(_: Request, exc: AgentDown) -> JSONResponse:
        return JSONResponse({"error": str(exc)}, status_code=503)

    @app.exception_handler(AgentHTTPError)
    async def _agent_http(_: Request, exc: AgentHTTPError) -> JSONResponse:
        logger.warning("OpenCode HTTP error: %s", exc)
        status = 409 if exc.code in (404, 409) and ("/form/" in str(exc.path) or "/permission/" in str(exc.path)) else 502
        return JSONResponse({"error": format_agent_error(exc)}, status_code=status)

    @app.exception_handler(KeyError)
    async def _bad_key(_: Request, exc: KeyError) -> JSONResponse:
        return JSONResponse({"error": f"missing key: {exc}"}, status_code=400)

    @app.exception_handler(LookupError)
    async def _not_found(_: Request, exc: LookupError) -> JSONResponse:
        return JSONResponse({"error": str(exc)}, status_code=404)

    @app.exception_handler(FileNotFoundError)
    async def _file_not_found(_: Request, exc: FileNotFoundError) -> JSONResponse:
        return JSONResponse({"error": str(exc)}, status_code=404)

    @app.exception_handler(ingest.DuplicateSourceError)
    async def _duplicate_source(_: Request, exc: ingest.DuplicateSourceError) -> JSONResponse:
        return JSONResponse({"error": str(exc), "duplicate": True, "existing": exc.existing}, status_code=409)

    @app.exception_handler(PayloadTooLargeError)
    async def _too_large(_: Request, exc: PayloadTooLargeError) -> JSONResponse:
        return JSONResponse({"error": str(exc)}, status_code=413)

    @app.exception_handler(ValueError)
    async def _bad_value(_: Request, exc: ValueError) -> JSONResponse:
        return JSONResponse({"error": str(exc)}, status_code=400)

    @app.exception_handler(sqlite3.IntegrityError)
    async def _integrity_error(_: Request, exc: sqlite3.IntegrityError) -> JSONResponse:
        return JSONResponse({"error": str(exc)}, status_code=400)

    @app.exception_handler(AuthorityError)
    async def _forbidden(_: Request, exc: AuthorityError) -> JSONResponse:
        return JSONResponse({"error": str(exc)}, status_code=403)

    @app.exception_handler(ManuscriptError)
    async def _manuscript(_: Request, exc: ManuscriptError) -> JSONResponse:
        return JSONResponse({"error": str(exc)}, status_code=400)

    def _humanize_undo_error(raw: str) -> str:
        m = re.match(r"^Cannot undo:\s*human revision #\d+ modified ([a-z_]+)\s+(\{.*\})$", raw.strip())
        if not m:
            return raw
        table, pk_text = m.group(1), m.group(2)
        id_match = re.search(r"'id':\s*'([^']+)'", pk_text)
        ent_id = id_match.group(1) if id_match else ""
        label = ""
        if table == "items" and ent_id:
            row = ws.db.conn.execute("SELECT statement FROM items WHERE id = ?", (ent_id,)).fetchone()
            if row and row["statement"]:
                stmt = " ".join(str(row["statement"]).split())
                label = f'claim “{stmt[:72]}{"…" if len(stmt) > 72 else ""}”'
        elif table == "quotes" and ent_id:
            row = ws.db.conn.execute("SELECT text FROM quotes WHERE id = ?", (ent_id,)).fetchone()
            if row and row["text"]:
                qtxt = " ".join(str(row["text"]).split())
                label = f'passage “{qtxt[:72]}{"…" if len(qtxt) > 72 else ""}”'
        elif table == "sources" and ent_id:
            row = ws.db.conn.execute("SELECT title, slug FROM sources WHERE id = ?", (ent_id,)).fetchone()
            if row:
                label = f'source “{row["title"] or row["slug"]}”'
        elif table == "notes" and ent_id:
            row = ws.db.conn.execute("SELECT title, slug FROM notes WHERE id = ?", (ent_id,)).fetchone()
            if row:
                label = f'note “{row["title"] or row["slug"]}”'
        if not label:
            nice_table = table.replace("_", " ").rstrip("s") or "record"
            label = f"a {nice_table}"
        return f"You changed {label} after this job, so the job can no longer be undone as a whole."

    @app.exception_handler(UndoConflictError)
    async def _undo_conflict(_: Request, exc: UndoConflictError) -> JSONResponse:
        return JSONResponse({"error": _humanize_undo_error(str(exc))}, status_code=409)

    @app.exception_handler(knowledge.OpenObjectionError)
    async def _open_objection(_: Request, exc: knowledge.OpenObjectionError) -> JSONResponse:
        return JSONResponse({"error": str(exc)}, status_code=409)

    @app.exception_handler(knowledge.StaleCheckError)
    async def _stale_check(_: Request, exc: knowledge.StaleCheckError) -> JSONResponse:
        return JSONResponse({"error": str(exc), "stale": True}, status_code=409)

    @app.exception_handler(notes_chats.NoteConflictError)
    async def _note_conflict(_: Request, exc: notes_chats.NoteConflictError) -> JSONResponse:
        return JSONResponse({"error": str(exc), "conflict": True}, status_code=409)

    @app.exception_handler(TimeoutError)
    async def _timeout(_: Request, exc: TimeoutError) -> JSONResponse:
        return JSONResponse({"error": str(exc)}, status_code=504)

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {"ok": True, "export_kinds": supported_kinds()}

    @app.get("/api/events")
    async def events_stream() -> StreamingResponse:
        try:
            gen = bus.subscribe()
            first = await anext(gen)
        except RuntimeError as e:
            raise HTTPException(status_code=503, detail=str(e)) from e

        async def _iter():
            try:
                yield first
                async for chunk in gen:
                    yield chunk
            finally:
                await gen.aclose()

        return StreamingResponse(_iter(), media_type="text/event-stream", headers={"Cache-Control": "no-store"})

    @app.get("/api/workspace/summary")
    def workspace_summary() -> dict[str, Any]:
        conn = ws.db.conn
        return {
            "sources": conn.execute("SELECT COUNT(*) FROM sources WHERE kind != 'manuscript'").fetchone()[0],
            "collections": conn.execute("SELECT COUNT(*) FROM collections").fetchone()[0],
            "synth_projects": conn.execute("SELECT COUNT(*) FROM synth_projects").fetchone()[0],
            "manuscripts": conn.execute("SELECT COUNT(*) FROM sources WHERE kind = 'manuscript' AND parent_source_id IS NULL").fetchone()[0],
            "items": conn.execute("SELECT COUNT(*) FROM items").fetchone()[0],
            "codebooks": conn.execute("SELECT COUNT(*) FROM codebooks").fetchone()[0],
            "pending_ai_codings": coding.count_pending_ai_codings(ws),
            "to_check": checking.check_queue(ws)["to_check"],
            "open_proposals": proposals.count_open(ws),
            "reviews": conn.execute("SELECT COUNT(*) FROM reviews WHERE kind = 'review' AND manuscript_source_id IS NULL").fetchone()[0],
            "evaluations": conn.execute("SELECT COUNT(*) FROM reviews WHERE kind = 'evaluation'").fetchone()[0],
            "export_kinds": supported_kinds(),
        }

    @app.get("/api/settings")
    def api_get_settings() -> dict[str, Any]:
        return runner.get_settings()

    @app.patch("/api/settings")
    def api_update_settings(body: SettingsUpdateBody) -> dict[str, Any]:
        updated = runner.update_settings(body.model_dump(exclude_none=True))
        bus.publish({"t": "settings"})
        return updated

    @app.get("/api/stances")
    def api_list_stances() -> dict[str, dict[str, str]]:
        return notes_chats.SPARRING_STANCES

    # --- Sources ---
    @app.get("/api/sources")
    def api_list_sources(
        kind: str | None = None,
        include_manuscripts: bool = True,
        top_level_only: bool = False,
        parent_source_id: str | None = None,
    ) -> list[dict[str, Any]]:
        ingest.ensure_workspace_pdf_page_labels(ws)
        return sources.list_sources(
            ws,
            kind=kind,
            include_manuscripts=include_manuscripts,
            top_level_only=top_level_only,
            parent_source_id=parent_source_id,
        )

    @app.post("/api/sources/upload")
    async def api_upload_source(
        request: Request,
        filename: str = Query("upload.pdf"),
        kind: Literal["paper", "transcript", "manuscript"] = Query("paper"),
        title: str = Query(""),
        stage: bool = Query(False),
        collections: str = Query(""),
        slug: str = Query(""),
        study: str = Query(""),
    ) -> dict[str, Any]:
        limit = MAX_PDF_UPLOAD_BYTES if kind in ("paper", "manuscript") else MAX_TEXT_UPLOAD_BYTES
        cols = [c.strip() for c in collections.split(",") if c.strip()]
        if stage:
            async with upload_sem:
                data = await read_limited_body(request, limit)
                item = await asyncio.to_thread(
                    ingest.stage_upload,
                    ws,
                    data,
                    filename,
                    kind=kind,
                    collections=cols,
                    title=title,
                    slug=slug,
                    study=study,
                )
            bus.publish({"t": "inbox"})
            job: dict[str, Any] | None = None
            settings = runner.get_settings()
            if kind != "manuscript" and settings.get("auto_name_on_upload"):
                try:
                    if await asyncio.to_thread(runner.is_agent_online):
                        job = await asyncio.to_thread(runner.ensure_inbox_auto_naming)
                except Exception:  # noqa: BLE001
                    job = None
            return {"staged": True, "inbox": item, "auto_naming_job": job}

        safe_name = safe_download_filename(filename, "upload.pdf" if kind != "transcript" else "upload.txt")

        def _do_ingest(payload: bytes) -> dict[str, Any]:
            with tempfile.TemporaryDirectory() as tmp:
                p = Path(tmp) / safe_name
                p.write_bytes(payload)
                if kind == "transcript":
                    study_id: str | None = None
                    if study.strip():
                        srow = ws.db.conn.execute(
                            "SELECT id FROM studies WHERE id = ? OR name = ?",
                            (study.strip(), study.strip()),
                        ).fetchone()
                        study_id = (
                            srow["id"]
                            if srow is not None
                            else sources.set_study_profile(ws, study.strip(), {}, actor="human")["id"]
                        )
                    return ingest.ingest_transcript(
                        ws,
                        p,
                        title=title or p.stem,
                        study_id=study_id,
                        slug=slug.strip() or None,
                        collections=cols or None,
                        actor="human",
                    )
                return ingest.ingest_pdf(
                    ws,
                    p,
                    title=title.strip(),
                    slug=slug.strip() or None,
                    kind=kind,
                    collections=cols or None,
                    actor="human",
                )

        async with upload_sem:
            data = await read_limited_body(request, limit)
            src = await asyncio.to_thread(_do_ingest, data)

        # Enrich any missing bibliographic fields via OpenCode after releasing upload_sem (strictly page-1 verified)
        if (
            kind == "paper"
            and not title.strip()
            and runner.get_settings().get("auto_name_on_upload")
            and (not src.get("authors") or not src.get("venue") or not src.get("year"))
        ):
            def _auto_name() -> dict[str, Any]:
                try:
                    if (runner.oc.check() or {}).get("ok"):
                        res = runner.auto_name_source(src["id"], apply=True)
                        if res.get("applied") and isinstance(res.get("source"), dict):
                            return res["source"]
                except Exception:  # noqa: BLE001
                    pass
                return src

            src = await asyncio.to_thread(_auto_name)
        return src

    # --- Manuscript Dossiers & Grading ---
    @app.get("/api/dossiers")
    def api_list_dossiers() -> list[dict[str, Any]]:
        return reviews.list_dossiers(ws)

    @app.post("/api/dossiers")
    def api_create_dossier(body: DossierCreateBody) -> dict[str, Any]:
        return ingest.create_manuscript_dossier(
            ws,
            body.title,
            slug=body.slug,
            doc_type=body.doc_type,
            follows_source_id=body.follows_source_id,
            rubric_id=body.rubric_id,
            draft_label=body.draft_label,
            actor="human",
        )

    @app.get("/api/dossiers/{ref}")
    def api_get_dossier(ref: str) -> dict[str, Any]:
        ev = reviews.get_evaluation(ws, ref)
        ms = ev.get("manuscript")
        if ms and ms.get("id"):
            ingest.ensure_source_page_labels(ws, ms["id"])
            for att in ev.get("attachments") or []:
                if att.get("id") and int(att.get("pages") or 0) > 0:
                    ingest.ensure_source_page_labels(ws, att["id"])
            return reviews.get_evaluation(ws, ref)
        return ev

    def _chats_for_source_tree(source_id: str) -> list[tuple[str, str | None]]:
        owned_ids = [source_id]
        frontier = [source_id]
        seen = {source_id}
        while frontier:
            cur = frontier.pop()
            for r in ws.db.conn.execute("SELECT id FROM sources WHERE parent_source_id = ?", (cur,)).fetchall():
                cid = str(r["id"])
                if cid not in seen:
                    seen.add(cid)
                    owned_ids.append(cid)
                    frontier.append(cid)
        ph = ", ".join("?" for _ in owned_ids)
        rows = ws.db.conn.execute(
            f"SELECT id, session_id FROM chats WHERE source_id IN ({ph})",
            owned_ids,
        ).fetchall()
        return [(str(r["id"]), r["session_id"]) for r in rows]

    @app.delete("/api/dossiers/{ref}")
    def api_delete_dossier(ref: str) -> dict[str, Any]:
        ev = reviews.get_evaluation(ws, ref)
        ms = ev.get("manuscript")
        if ms:
            tied_chats = _chats_for_source_tree(ms["id"])
            res = sources.delete_source(ws, ms["id"], actor="human")
            for cid, sid in tied_chats:
                runner.forget_chat(cid, session_id=sid, stop_session=True)
            return res
        raise LookupError(f"dossier not found: {ref}")

    @app.post("/api/dossiers/{ref}/body")
    async def api_upload_dossier_body(
        ref: str,
        request: Request,
        filename: str = Query("manuscript.pdf"),
    ) -> dict[str, Any]:
        ext = Path(filename).suffix.lower()
        limit = MAX_PDF_UPLOAD_BYTES if ext == ".pdf" else MAX_TEXT_UPLOAD_BYTES
        async with upload_sem:
            data = await read_limited_body(request, limit)
            safe_name = safe_download_filename(filename, "manuscript.pdf")

            def _do_attach() -> dict[str, Any]:
                ev = reviews.get_evaluation(ws, ref)
                ms = ev.get("manuscript")
                if not ms:
                    raise LookupError(f"dossier manuscript not found: {ref}")
                with tempfile.TemporaryDirectory() as tmp:
                    p = Path(tmp) / safe_name
                    p.write_bytes(data)
                    return ingest.attach_manuscript_body(ws, ms["id"], p, filename=safe_name, actor="human")

            return await asyncio.to_thread(_do_attach)

    @app.post("/api/dossiers/{ref}/attachments")
    async def api_upload_dossier_attachment(
        ref: str,
        request: Request,
        filename: str = Query("attachment.txt"),
        title: str = Query(""),
        resource_kind: Literal["transcript", "code", "table", "appendix", "data", "other"] = Query("transcript"),
    ) -> dict[str, Any]:
        ext = Path(filename).suffix.lower()
        limit = MAX_PDF_UPLOAD_BYTES if ext == ".pdf" else MAX_TEXT_UPLOAD_BYTES
        async with upload_sem:
            data = await read_limited_body(request, limit)
            safe_name = safe_download_filename(filename, "attachment.txt")

            def _do_attach() -> dict[str, Any]:
                ev = reviews.get_evaluation(ws, ref)
                ms = ev.get("manuscript")
                if not ms:
                    raise LookupError(f"dossier manuscript not found: {ref}")
                with tempfile.TemporaryDirectory() as tmp:
                    p = Path(tmp) / safe_name
                    p.write_bytes(data)
                    return ingest.ingest_manuscript_attachment(
                        ws,
                        ms["id"],
                        p,
                        title=title,
                        resource_kind=resource_kind,
                        filename=safe_name,
                        actor="human",
                    )

            return await asyncio.to_thread(_do_attach)

    @app.get("/api/dossiers/{ref}/citations")
    def api_dossier_citations(ref: str) -> dict[str, Any]:
        ev = reviews.get_evaluation(ws, ref)
        ms = ev.get("manuscript")
        if not ms:
            raise LookupError(f"dossier manuscript not found: {ref}")
        return citations.list_manuscript_citations(ws, ms["id"])

    @app.post("/api/dossiers/{ref}/citations/scan")
    def api_scan_dossier_citations(ref: str) -> dict[str, Any]:
        ev = reviews.get_evaluation(ws, ref)
        ms = ev.get("manuscript")
        if not ms:
            raise LookupError(f"dossier manuscript not found: {ref}")
        return citations.scan_manuscript_citations(ws, ms["id"])

    @app.post("/api/dossiers/{ref}/citations/rematch")
    def api_rematch_dossier_citations(ref: str) -> dict[str, Any]:
        ev = reviews.get_evaluation(ws, ref)
        ms = ev.get("manuscript")
        if not ms:
            raise LookupError(f"dossier manuscript not found: {ref}")
        return citations.rematch_manuscript_citations(ws, ms["id"])

    @app.post("/api/dossiers/{ref}/citations/select")
    def api_select_dossier_citations(ref: str, body: CitationSelectBody) -> dict[str, Any]:
        ev = reviews.get_evaluation(ws, ref)
        ms = ev.get("manuscript")
        if not ms:
            raise LookupError(f"dossier manuscript not found: {ref}")
        return citations.select_citation_preset(
            ws,
            ms["id"],
            body.preset,
            count=body.count,
            section=body.section,
            seed=body.seed,
            only_in_library=body.only_in_library,
            unverified_only=body.unverified_only,
        )

    @app.post("/api/sources/standardize-venues")
    def api_standardize_venues() -> dict[str, Any]:
        return sources.standardize_workspace_venues(ws, actor="human")

    @app.post("/api/sources/suggest-collections-batch")
    async def api_suggest_collections_batch(body: SuggestCollectionsBatchBody) -> dict[str, Any]:
        return await asyncio.to_thread(runner.suggest_collections_batch, body.source_ids, model=body.model)

    @app.get("/api/check/queue")
    def api_check_queue() -> dict[str, Any]:
        return checking.check_queue(ws)

    @app.get("/api/check/sample")
    def api_check_sample() -> list[str]:
        return checking.check_sample(ws)

    @app.get("/api/sources/{ref}")
    def api_get_source(ref: str) -> dict[str, Any]:
        ingest.ensure_source_page_labels(ws, ref)
        return sources.get_source(ws, ref)

    @app.post("/api/sources/{ref}/auto-name")
    async def api_auto_name_source(ref: str, body: AutoNameBody | None = None) -> dict[str, Any]:
        b = body or AutoNameBody()
        return await asyncio.to_thread(
            runner.auto_name_source,
            ref,
            model=b.model,
            apply=b.apply,
            inspect_more=b.inspect_more,
        )

    @app.post("/api/sources/{ref}/rename")
    def api_rename_source(ref: str, body: RenameBody) -> dict[str, Any]:
        return sources.rename_source(ws, ref, body.slug, actor="human")

    @app.patch("/api/sources/{ref}/meta")
    def api_update_meta(ref: str, body: MetaUpdateBody) -> dict[str, Any]:
        eff_clear_year = body.clear_year or ("year" in body.model_fields_set and body.year is None)
        out = sources.update_meta(
            ws,
            ref,
            title=body.title,
            authors=body.authors,
            year=body.year,
            clear_year=eff_clear_year,
            venue=body.venue,
            doi=body.doi,
            page_offset=body.page_offset,
            clear_page_offset=body.clear_page_offset,
            standardize_venue=False,
            actor="human",
        )
        citations.link_works(ws)
        return out

    @app.put("/api/sources/{ref}/collections")
    def api_set_source_collections(ref: str, body: SourceCollectionsBody) -> dict[str, Any]:
        return sources.set_source_collections(ws, ref, body.collections, reasons=body.reasons, actor="human")

    @app.get("/api/sources/{ref}/suggest-collections")
    def api_suggest_collections(ref: str) -> list[dict[str, Any]]:
        return sources.suggest_collections(ws, ref)

    @app.get("/api/studies")
    def api_list_studies() -> list[dict[str, Any]]:
        return sources.list_studies(ws)

    @app.put("/api/studies/{study}")
    def api_set_study_profile(study: str, body: StudyProfileBody) -> dict[str, Any]:
        return sources.set_study_profile(ws, study, body.profile, actor="human")

    @app.put("/api/sources/{ref}/profile/{field}")
    def api_set_profile(ref: str, field: str, body: ProfileSetBody) -> dict[str, Any]:
        return sources.set_profile_field(ws, ref, field, body.value, quote_id=body.quote_id, actor="human")

    @app.delete("/api/sources/{ref}/profile/{field}")
    def api_delete_profile(ref: str, field: str) -> dict[str, Any]:
        return sources.delete_profile_field(ws, ref, field, actor="human")

    @app.post("/api/sources/{ref}/profile/{field}/check")
    def api_check_profile(ref: str, field: str, body: CheckVerdictBody) -> dict[str, Any]:
        return sources.check_profile_field(ws, ref, field, body.verdict, note=body.note, actor="human")

    @app.post("/api/sources/{ref}/paper-questions")
    def api_add_paper_rq(ref: str, body: PaperRQCreateBody) -> dict[str, Any]:
        return sources.add_paper_rq(ws, ref, body.question, quote_id=body.quote_id, actor="human")

    @app.post("/api/sources/{ref}/paper-questions/{paper_rq_id}/check")
    def api_check_paper_rq(ref: str, paper_rq_id: str, body: CheckVerdictBody) -> dict[str, Any]:
        return sources.check_paper_rq(ws, ref, paper_rq_id, body.verdict, note=body.note, actor="human")

    @app.post("/api/sources/{ref}/rq-coverage/{rq_id}/check")
    def api_check_rq_coverage(ref: str, rq_id: str, body: CheckVerdictBody) -> dict[str, Any]:
        return sources.check_rq_coverage(ws, ref, rq_id, body.verdict, note=body.note, actor="human")

    @app.get("/api/sources/{ref}/delete-plan")
    def api_delete_plan(ref: str) -> dict[str, Any]:
        return sources.delete_source_plan(ws, ref)

    @app.delete("/api/sources/{ref}")
    def api_delete_source(ref: str, delete_items: str = "") -> dict[str, Any]:
        src = sources.get_source(ws, ref)
        tied_chats = _chats_for_source_tree(src["id"])
        ids = [x for x in delete_items.split(",") if x] if delete_items else []
        res = sources.delete_source(ws, src["id"], delete_item_ids=ids, actor="human")
        for cid, sid in tied_chats:
            runner.forget_chat(cid, session_id=sid, stop_session=True)
        return res

    @app.get("/api/sources/{ref}/page/{page}.png")
    def api_page_png(ref: str, page: int, request: Request, q: str | None = None, dpi: int = 150) -> Response:
        src = sources.get_source(ws, ref)
        etag = _pdf_cache_etag(src, kind="png", page=page, dpi=dpi, quote=q)
        total_pages = int(src.get("pages") or 0)
        if (
            _etag_matches(request, etag)
            and total_pages > 0
            and 1 <= page <= total_pages
            and safe_child(ws.source_dir(src["id"], src["kind"]), "source.pdf").is_file()
        ):
            return Response(
                status_code=304,
                headers={
                    "ETag": etag,
                    "Cache-Control": "private, no-cache",
                    "Content-Security-Policy": PDF_CSP,
                },
            )
        png, total, hits = ingest.render_page_png(ws, ref, page, quote=q, dpi=dpi)
        return Response(
            content=png,
            media_type="image/png",
            headers={
                "X-Page": str(page),
                "X-Pages": str(total),
                "X-Highlights": str(hits),
                "ETag": etag,
                "Cache-Control": "private, no-cache",
                "Content-Security-Policy": PDF_CSP,
            },
        )

    @app.get("/api/sources/{ref}/pdf")
    def api_source_pdf(ref: str) -> Response:
        data, filename = ingest.export_annotated_pdf(ws, ref)
        resp = _export_response(filename, data, "application/pdf")
        resp.headers["Cache-Control"] = "no-store"
        return resp

    @app.get("/api/sources/{ref}/words/{page}")
    def api_page_words(ref: str, page: int, request: Request, response: Response) -> dict[str, Any]:
        src = sources.get_source(ws, ref)
        etag = _pdf_cache_etag(src, kind="words", page=page)
        total_pages = int(src.get("pages") or 0)
        if (
            _etag_matches(request, etag)
            and total_pages > 0
            and 1 <= page <= total_pages
            and safe_child(ws.source_dir(src["id"], src["kind"]), "source.pdf").is_file()
        ):
            return Response(
                status_code=304,
                headers={
                    "ETag": etag,
                    "Cache-Control": "private, no-cache",
                },
            )  # type: ignore[return-value]
        response.headers["ETag"] = etag
        response.headers["Cache-Control"] = "private, no-cache"
        return ingest.get_page_words(ws, ref, page)

    @app.get("/api/sources/{ref}/search")
    def api_source_search(
        ref: str,
        q: str = "",
        limit: int = Query(200, ge=1, le=500),
        semantic: bool = False,
    ) -> dict[str, Any]:
        if semantic:
            return search.search_source_semantic(ws, ref, q, limit=min(limit, 50))
        return ingest.search_source(ws, ref, q, limit=limit)

    @app.get("/api/sources/{ref}/text")
    def api_source_text(ref: str) -> dict[str, Any]:
        ingest.ensure_source_page_labels(ws, ref)
        src = sources.get_source(ws, ref)
        mdir = ws.source_dir(src["id"], src["kind"])
        raw_path = safe_child(mdir, "raw.md")
        raw_md = raw_path.read_text(encoding="utf-8", errors="replace") if raw_path.is_file() else ""
        orig_path = safe_child(mdir, "raw.orig.txt")
        raw_orig = orig_path.read_text(encoding="utf-8", errors="replace") if orig_path.is_file() else ""
        blocks = [
            dict(r)
            for r in ws.db.conn.execute(
                "SELECT block_id, page, line_start, line_end, section, speaker, text, kind FROM source_blocks WHERE source_id = ? ORDER BY COALESCE(line_start, page, 0), rowid",
                (src["id"],),
            ).fetchall()
        ]
        anns = [
            {**dict(r), "rects": json.loads(r["rects_json"] or "[]")}
            for r in ws.db.conn.execute("SELECT * FROM annotations WHERE source_id = ? ORDER BY created_at", (src["id"],)).fetchall()
        ]
        return {"source": src, "raw_md": raw_md, "raw_orig": raw_orig, "blocks": blocks, "annotations": anns}

    @app.get("/api/sources/{ref}/codes")
    def api_source_codes(ref: str) -> dict[str, Any]:
        return coding.source_quote_codes(ws, ref)

    @app.post("/api/sources/{ref}/annotations")
    def api_add_annotation(ref: str, body: AnnotationCreateBody) -> dict[str, Any]:
        return sources.add_annotation(ws, ref, page=body.page, rects=body.rects, text=body.text, color=body.color, note=body.note, block_id=body.block_id, section=body.section, actor="human")

    @app.get("/api/annotations")
    def api_list_annotations() -> list[dict[str, Any]]:
        return sources.list_all_annotations(ws)

    @app.patch("/api/annotations/{ann_id}")
    def api_update_annotation(ann_id: str, body: AnnotationUpdateBody) -> dict[str, Any]:
        return sources.update_annotation(ws, ann_id, color=body.color, note=body.note, actor="human")

    @app.post("/api/annotations/{ann_id}/approve")
    def api_approve_annotation(ann_id: str) -> dict[str, Any]:
        return sources.approve_annotation(ws, ann_id, actor="human")

    @app.delete("/api/annotations/{ann_id}")
    def api_delete_annotation(ann_id: str) -> dict[str, Any]:
        return sources.delete_annotation(ws, ann_id, actor="human")

    @app.get("/api/inbox")
    def api_inbox_list() -> list[dict[str, Any]]:
        return ingest.inbox_list(ws)

    @app.post("/api/inbox/run")
    async def api_inbox_run(body: InboxRunBody | None = None) -> dict[str, Any]:
        b = body or InboxRunBody()
        if b.file_names:
            def _file_all() -> dict[str, Any]:
                filed: list[dict[str, Any]] = []
                errors: list[dict[str, Any]] = []
                for item in ingest.list_inbox(ws):
                    sugg = item.get("suggested_meta") or {}
                    try:
                        src = ingest.file_inbox_item(
                            ws,
                            item["inbox_id"],
                            title=item.get("title") or sugg.get("title") or "",
                            authors=sugg.get("authors") or [],
                            year=sugg.get("year"),
                            venue=sugg.get("venue") or "",
                            doi=sugg.get("doi") or "",
                            use_filename=True,
                            actor="human",
                        )
                        filed.append(src)
                    except (ingest.DuplicateSourceError, ValueError, LookupError) as e:
                        errors.append({"inbox_id": item["inbox_id"], "filename": item["filename"], "error": str(e)})
                return {"mode": "offline", "filed": filed, "errors": errors}

            res = await asyncio.to_thread(_file_all)
            bus.publish({"t": "inbox"})
            return res

        job = await asyncio.to_thread(runner.start_job, cmd="inbox", model=b.model)
        return {"mode": "agent", "job": job, "id": job["id"], "status": job["status"]}

    @app.post("/api/inbox/{inbox_id}/file")
    async def api_inbox_file(inbox_id: str, body: InboxFileBody) -> dict[str, Any]:
        res = await asyncio.to_thread(
            ingest.file_inbox_item,
            ws,
            inbox_id,
            title=body.title,
            authors=body.authors,
            year=body.year,
            venue=body.venue,
            doi=body.doi,
            slug=body.slug,
            kind=body.kind,
            collections=body.collections,
            use_filename=body.use_filename,
            actor="human",
        )
        bus.publish({"t": "inbox"})
        return res

    @app.delete("/api/inbox/{inbox_id}")
    def api_inbox_delete(inbox_id: str) -> dict[str, Any]:
        res = ingest.delete_inbox_item(ws, inbox_id)
        bus.publish({"t": "inbox"})
        return res

    # --- Knowledge & Quotes ---
    def _hydrate_quote(r: Any) -> dict[str, Any]:
        d = dict(r)
        d["rects"] = json.loads(d.get("rects_json") or "[]")
        d["lines"] = json.loads(d["lines_json"]) if d.get("lines_json") else None
        raw_lbls = json.loads(d.pop("source_page_labels_json", None) or "[]")
        src_pages = int(d.pop("source_pages", 0) or 0)
        src_offset = d.pop("source_page_offset", None)
        eff_labels = sources.resolve_page_labels(src_pages, raw_lbls, src_offset)
        d["page_ref"] = sources.format_page_ref(d.get("page"), eff_labels) if d.get("page") else ""
        return d

    @app.get("/api/quotes")
    def api_list_quotes(source_id: str | None = None) -> list[dict[str, Any]]:
        if source_id:
            ingest.ensure_source_page_labels(ws, source_id)
            rows = ws.db.conn.execute(
                "SELECT q.*, s.slug AS source_slug, s.title AS source_title, "
                "s.pages AS source_pages, s.page_labels_json AS source_page_labels_json, s.page_offset AS source_page_offset "
                "FROM quotes q JOIN sources s ON s.id = q.source_id "
                "WHERE q.source_id = ? "
                "ORDER BY q.page, q.created_at",
                (source_id,),
            ).fetchall()
        else:
            ingest.ensure_workspace_pdf_page_labels(ws)
            rows = ws.db.conn.execute(
                "SELECT q.*, s.slug AS source_slug, s.title AS source_title, "
                "s.pages AS source_pages, s.page_labels_json AS source_page_labels_json, s.page_offset AS source_page_offset "
                "FROM quotes q JOIN sources s ON s.id = q.source_id "
                "ORDER BY q.page, q.created_at",
            ).fetchall()
        return [_hydrate_quote(r) for r in rows]

    @app.get("/api/quotes/{quote_id}")
    def api_get_quote(quote_id: str) -> dict[str, Any]:
        qmeta = ws.db.conn.execute("SELECT source_id FROM quotes WHERE id = ?", (quote_id,)).fetchone()
        if qmeta is not None and qmeta["source_id"]:
            ingest.ensure_source_page_labels(ws, qmeta["source_id"])
        row = ws.db.conn.execute(
            "SELECT q.*, s.slug AS source_slug, s.title AS source_title, "
            "s.pages AS source_pages, s.page_labels_json AS source_page_labels_json, s.page_offset AS source_page_offset "
            "FROM quotes q JOIN sources s ON s.id = q.source_id "
            "WHERE q.id = ?",
            (quote_id,),
        ).fetchone()
        if row is None:
            raise LookupError(f"quote not found: {quote_id}")
        return _hydrate_quote(row)

    @app.post("/api/quotes")
    def api_add_quote(body: QuoteCreateBody) -> dict[str, Any]:
        return knowledge.add_quote(ws, body.source_id, body.text, locator_type=body.locator_type, locator=body.locator, page=body.page, lines=body.lines, speaker=body.speaker, label=body.label, note=body.note, verify_verbatim=body.verify_verbatim, actor="human")

    @app.post("/api/quotes/{quote_id}/check")
    def api_check_quote(quote_id: str, body: CheckVerdictBody) -> dict[str, Any]:
        return _hydrate_quote(knowledge.check_quote(ws, quote_id, body.verdict, note=body.note, expected_sig=body.expected_sig, actor="human"))

    @app.get("/api/reading-list")
    def api_reading_list(collection: str = "") -> dict[str, Any]:
        return reading.reading_list(ws, collection=collection)

    @app.get("/api/comparisons/{rq_id}")
    def api_comparison(rq_id: str) -> dict[str, Any]:
        return comparisons.get_comparison(ws, rq_id)

    @app.post("/api/comparisons/{rq_id}/candidates")
    def api_compare_candidate(rq_id: str, body: CompareCandidateBody) -> dict[str, Any]:
        return comparisons.add_candidate(ws, rq_id, body.ref)

    @app.post("/api/comparisons/{rq_id}/capabilities")
    def api_compare_capability(rq_id: str, body: CompareCapabilityBody) -> dict[str, Any]:
        return comparisons.add_capability(ws, rq_id, body.type, body.name, body.description)

    @app.patch("/api/comparisons/capabilities/{column_id}")
    def api_update_capability(column_id: str, body: CompareCapabilityUpdateBody) -> dict[str, Any]:
        return comparisons.update_capability(ws, column_id, body.model_dump(exclude_none=True))

    @app.delete("/api/comparisons/entries/{entry_id}")
    def api_compare_remove(entry_id: str) -> dict[str, Any]:
        return comparisons.remove(ws, entry_id)

    @app.put("/api/comparisons/cells/{row_id}/{column_id}")
    def api_compare_cell(row_id: str, column_id: str, body: CompareCellBody) -> dict[str, Any]:
        return comparisons.set_cell(ws, row_id, column_id, body.value, note=body.note, evidence=[e.model_dump() for e in body.evidence])

    @app.delete("/api/comparisons/cells/{row_id}/{column_id}")
    def api_compare_clear(row_id: str, column_id: str) -> dict[str, Any]:
        return comparisons.clear_cell(ws, row_id, column_id)

    @app.post("/api/comparisons/cells/{row_id}/{column_id}/check")
    def api_compare_check(row_id: str, column_id: str, body: CompareCheckBody) -> dict[str, Any]:
        return comparisons.check_cell(ws, row_id, column_id, body.verdict, note=body.note)

    @app.get("/api/methods")
    def api_methods(source_id: str | None = None) -> list[dict[str, Any]]:
        return methods.list_methods(ws, source_id=source_id)

    @app.post("/api/methods")
    def api_add_method(body: MethodCreateBody) -> dict[str, Any]:
        return methods.add_method(ws, body.source_id, body.quote_id, body.name)

    @app.put("/api/methods/{method_id}")
    def api_update_method(method_id: str, body: MethodUpdateBody) -> dict[str, Any]:
        return methods.update_method(ws, method_id, body.model_dump())

    @app.post("/api/methods/{method_id}/merge")
    def api_merge_method(method_id: str, body: MethodMergeBody) -> dict[str, Any]:
        return methods.merge_methods(ws, method_id, body.into)

    @app.delete("/api/methods/{method_id}")
    def api_delete_method(method_id: str) -> dict[str, Any]:
        return methods.delete_method(ws, method_id)

    @app.delete("/api/methods/{method_id}/passages/{quote_id}")
    def api_remove_method_passage(method_id: str, quote_id: str) -> dict[str, Any]:
        return methods.remove_passage(ws, method_id, quote_id)

    @app.get("/api/knowledge/items")
    def api_list_items(kind: str | None = None, source_id: str | None = None, project_id: str | None = None, owner: Literal["human", "agent"] | None = None, active_only: bool = False) -> list[dict[str, Any]]:
        return knowledge.list_items(ws, kind=kind, source_id=source_id, project_id=project_id, owner=owner, active_only=active_only)

    @app.get("/api/knowledge/items/{item_id}")
    def api_get_item(item_id: str) -> dict[str, Any]:
        return knowledge.get_item(ws, item_id)

    @app.post("/api/knowledge/items")
    def api_create_item(body: ItemCreateBody) -> dict[str, Any]:
        return knowledge.create_item(ws, kind=body.kind, statement=body.statement, source_id=body.source_id, quote_ids=body.quote_ids, stance=body.stance, design=body.design, sample_n=body.sample_n, scope_text=body.scope_text, method=body.method, predicts=body.predicts, model_type=body.model_type, expected_answer=body.expected_answer, review_id=body.review_id, review_col=body.review_col, project_id=body.project_id, grade=body.grade, supports=body.supports, contests=body.contests, answers=body.answers, paper_rq_ids=body.paper_rq_ids or None, from_note_id=body.from_note_id, from_text=body.from_text or "", actor="human")

    @app.patch("/api/knowledge/items/{item_id}")
    def api_update_item(item_id: str, body: ItemUpdateBody) -> dict[str, Any]:
        data = body.model_dump(exclude_none=True)
        qids = data.pop("quote_ids", None)
        clear_grade = bool(data.pop("clear_grade", False))
        if "grade" in body.model_fields_set and body.grade is None:
            clear_grade = True
        if isinstance(data.get("grade"), dict) and not data["grade"]:
            clear_grade = True
            data.pop("grade", None)
        return knowledge.update_item(ws, item_id, data, quote_ids=qids, clear_grade=clear_grade, actor="human")

    @app.post("/api/knowledge/items/{item_id}/check")
    def api_check_item(item_id: str, body: ItemVerdictBody) -> dict[str, Any]:
        return knowledge.check_item(ws, item_id, body.verdict, note=body.note, settle_objections=body.settle_objections, expected_sig=body.expected_sig, actor="human")

    @app.put("/api/knowledge/items/{item_id}/type")
    def api_set_model_type(item_id: str, body: ModelTypeBody) -> dict[str, Any]:
        return knowledge.set_model_type(ws, item_id, body.model_type)

    @app.put("/api/knowledge/items/{item_id}/paper-questions")
    def api_set_paper_links(item_id: str, body: PaperLinksBody) -> dict[str, Any]:
        return knowledge.set_paper_links(ws, item_id, body.paper_rq_ids, actor="human")

    @app.post("/api/knowledge/items/{item_id}/retract")
    def api_retract_item(item_id: str, body: RetractBody) -> dict[str, Any]:
        return knowledge.retract_item(ws, item_id, body.reason, retracted=body.retracted, actor="human")

    @app.delete("/api/knowledge/items/{item_id}")
    def api_drop_item(item_id: str) -> dict[str, Any]:
        return knowledge.drop_item(ws, item_id, actor="human")

    @app.post("/api/knowledge/links")
    def api_link_items(body: LinkBody) -> dict[str, Any]:
        return knowledge.link_items(ws, body.src_item_id, body.rel, body.dst_item_id, actor="human")

    @app.delete("/api/knowledge/links")
    def api_unlink_items(src_item_id: str, rel: Literal["supports", "contests", "answers", "about"], dst_item_id: str) -> dict[str, Any]:
        knowledge.unlink_items(ws, src_item_id, rel, dst_item_id, actor="human")
        return {"deleted": True}

    @app.get("/api/knowledge/links/reversed")
    def api_reversed_links() -> list[dict[str, Any]]:
        return knowledge.reversed_links(ws)

    @app.post("/api/knowledge/links/reverse")
    def api_reverse_link(body: LinkReverseBody) -> dict[str, Any]:
        return knowledge.reverse_link(ws, body.src_item_id, body.dst_item_id, actor="human")

    @app.get("/api/knowledge/items/{item_id}/impact")
    def api_impact(item_id: str) -> dict[str, Any]:
        return knowledge.impact_graph(ws, item_id)

    @app.get("/api/knowledge/map")
    def api_evidence_map(root: str, expand: list[str] = Query([])) -> dict[str, Any]:
        return synthesis.evidence_map(ws, root, expand=expand)

    @app.get("/api/knowledge/items/{item_id}/history")
    def api_item_history(item_id: str) -> list[dict[str, Any]]:
        return entity_history(ws.db, "items", item_id)

    # --- Search ---
    @app.get("/api/search")
    def api_search(
        q: str,
        limit: int | None = Query(None, ge=1, le=200),
        lexical: bool = False,
        semantic: bool | None = None,
        active_only: bool = False,
        context: bool | None = None,
    ) -> dict[str, Any]:
        eff_lexical = lexical or (semantic is False)
        sem_w: float | None = None
        if semantic is True and not eff_lexical:
            cfg_w = float(ws.get_settings().get("search_semantic_weight", 0.5))
            sem_w = cfg_w if cfg_w > 0.0 else 0.5
        return search.search_workspace(
            ws,
            q,
            limit=limit,
            lexical=eff_lexical,
            semantic_weight=sem_w,
            active_only=active_only,
            context=context,
        )

    @app.post("/api/search/index")
    async def api_search_index() -> dict[str, Any]:
        try:
            return await asyncio.to_thread(search.index_embeddings, ws)
        except OSError as exc:
            from .. import embeddings as emb_client

            detail = emb_client.hide(str(exc)).strip()
            if re.search(r"\bHTTP\s+\d{3}\b", detail) or ("model" in detail.lower() and "not found" in detail.lower()):
                return JSONResponse({"error": detail}, status_code=503)
            url = emb_client.hide(emb_client.settings().url)
            return JSONResponse(
                {"error": f"The embedding server is not reachable at {url}. Is Ollama running?"},
                status_code=503,
            )

    @app.get("/api/embeddings/models")
    async def api_embedding_models() -> dict[str, Any]:
        return await asyncio.to_thread(search.embedding_status, ws)

    # --- Proposals ---
    @app.get("/api/proposals")
    def api_list_proposals(status: str | None = "open", kind: str | None = None) -> list[dict[str, Any]]:
        return proposals.list_proposals(ws, status=status, kind=kind)

    @app.post("/api/proposals/{proposal_id}/accept")
    def api_accept_proposal(proposal_id: str, body: ProposalAcceptBody | None = None) -> dict[str, Any]:
        overrides = {"collections": body.collections} if (body is not None and body.collections is not None) else None
        return proposals.accept_proposal(ws, proposal_id, overrides=overrides, actor="human")

    @app.post("/api/proposals/{proposal_id}/dismiss")
    def api_dismiss_proposal(proposal_id: str) -> dict[str, Any]:
        return proposals.dismiss_proposal(ws, proposal_id, actor="human")

    @app.get("/api/proposals/{proposal_id}/preview")
    def api_preview_proposal(proposal_id: str) -> dict[str, Any]:
        return proposals.preview_viz_proposal(ws, proposal_id)

    @app.post("/api/proposals/{proposal_id}/apply-copy")
    def api_apply_proposal_copy(proposal_id: str, body: VizCopyBody | None = None) -> dict[str, Any]:
        return proposals.apply_viz_proposal_as_copy(
            ws,
            proposal_id,
            slug=body.slug if body is not None else None,
            actor="human",
        )

    # --- Reviews & Evaluations ---
    @app.get("/api/reviews")
    def api_list_reviews(kind: str | None = None) -> list[dict[str, Any]]:
        sql = "SELECT id FROM reviews" + (" WHERE kind = ?" if kind else "") + " ORDER BY created_at DESC"
        rows = ws.db.conn.execute(sql, (kind,) if kind else ()).fetchall()
        return [reviews.get_review(ws, r["id"]) for r in rows]

    @app.post("/api/reviews")
    def api_create_review(body: ReviewCreateBody) -> dict[str, Any]:
        return reviews.create_review(ws, body.slug, title=body.title, kind=body.kind, questions=body.questions, columns=body.columns, appraisal=body.appraisal, scope=body.scope, manuscript_source_id=body.manuscript_source_id, rubric_id=body.rubric_id, actor="human")

    @app.patch("/api/reviews/{ref}")
    def api_update_review(ref: str, body: ReviewUpdateBody) -> dict[str, Any]:
        if body.follows_source_id is not None or body.clear_follows:
            return reviews.update_evaluation_meta(
                ws,
                ref,
                title=body.title,
                follows_source_id=body.follows_source_id,
                clear_follows=body.clear_follows,
                doc_type=body.doc_type,
                draft_label=body.draft_label,
                rubric_id=body.rubric_id,
                overall_grade=body.overall_grade,
                overall_comment=body.overall_comment,
                actor="human",
            )["evaluation"]
        return reviews.update_review(
            ws,
            ref,
            title=body.title,
            questions=body.questions,
            criteria=body.criteria,
            columns=body.columns,
            appraisal=body.appraisal,
            scope=body.scope,
            rubric_id=body.rubric_id,
            doc_type=body.doc_type,
            draft_label=body.draft_label,
            overall_grade=body.overall_grade,
            overall_comment=body.overall_comment,
            actor="human",
        )

    @app.delete("/api/reviews/{ref}")
    def api_delete_review(ref: str) -> dict[str, Any]:
        return reviews.delete_review(ws, ref, actor="human")

    @app.get("/api/reviews/{ref}/grid")
    def api_review_grid(ref: str) -> dict[str, Any]:
        return reviews.review_grid(ws, ref, include_abstracts=True)

    @app.post("/api/reviews/{ref}/compare-blind")
    def api_compare_blind(ref: str) -> list[dict[str, Any]]:
        return reviews.compare_blind(ws, ref)

    @app.post("/api/reviews/{ref}/inclusion")
    def api_set_inclusion(ref: str, body: InclusionBody) -> dict[str, Any]:
        return reviews.set_inclusion(ws, ref, body.source_id, body.decision, reason=body.reason, actor="human")

    @app.post("/api/reviews/{ref}/screen-sources")
    async def api_screen_review_sources(ref: str, body: ScreenReviewSourcesBody | None = None) -> dict[str, Any]:
        b = body or ScreenReviewSourcesBody()
        return await asyncio.to_thread(
            runner.screen_review_sources,
            ref,
            source_ids=b.source_ids,
            model=b.model,
        )

    @app.patch("/api/evaluations/{ref}")
    def api_update_evaluation_meta(ref: str, body: EvaluationMetaUpdateBody) -> dict[str, Any]:
        return reviews.update_evaluation_meta(
            ws,
            ref,
            title=body.title,
            follows_source_id=body.follows_source_id,
            clear_follows=body.clear_follows,
            doc_type=body.doc_type,
            draft_label=body.draft_label,
            rubric_id=body.rubric_id,
            overall_grade=body.overall_grade,
            overall_comment=body.overall_comment,
            actor="human",
        )

    @app.post("/api/evaluations/{ref}/findings")
    def api_add_eval_finding(ref: str, body: EvalFindingCreateBody) -> dict[str, Any]:
        return reviews.record_eval_finding(
            ws,
            ref,
            category=body.category,
            verdict_kind=body.verdict_kind,
            payload=body.payload,
            ai_comment="",
            check_note=body.comment,
            actor="human",
        )

    @app.patch("/api/evaluations/findings/{finding_id}")
    @app.patch("/api/evaluations/findings/{finding_id}/note")
    def api_update_eval_finding_note(finding_id: str, body: EvalFindingNoteBody) -> dict[str, Any]:
        return reviews.update_eval_finding_note(ws, finding_id, body.comment, actor="human")

    @app.delete("/api/evaluations/findings/{finding_id}")
    def api_delete_eval_finding(finding_id: str) -> dict[str, Any]:
        return reviews.delete_eval_finding(ws, finding_id, actor="human")

    @app.post("/api/evaluations/findings/{finding_id}/check")
    def api_check_eval_finding(finding_id: str, body: EvalCheckBody) -> dict[str, Any]:
        return reviews.check_eval_finding(ws, finding_id, body.verdict, comment=body.comment, actor="human")

    @app.post("/api/evaluations/{ref}/rubric-mark")
    def api_set_rubric_mark(ref: str, body: RubricMarkBody) -> dict[str, Any]:
        return reviews.set_rubric_mark(ws, ref, body.criterion_key, body.mark, comment=body.comment, actor="human")

    @app.get("/api/rubrics")
    def api_list_rubrics() -> list[dict[str, Any]]:
        return reviews.list_rubrics(ws)

    @app.post("/api/rubrics")
    def api_upsert_rubric(body: RubricBody) -> dict[str, Any]:
        return reviews.upsert_rubric(ws, body.slug, title=body.title, scale=body.scale, criteria=body.criteria, actor="human")

    @app.delete("/api/rubrics/{ref}")
    def api_delete_rubric(ref: str) -> dict[str, Any]:
        return reviews.delete_rubric(ws, ref, actor="human")

    @app.post("/api/rubrics/seed/{template_key}")
    def api_seed_rubric(template_key: str) -> dict[str, Any]:
        return reviews.seed_rubric_template(ws, template_key, actor="human")

    # --- Synthesis ---
    @app.get("/api/synthesis/clusters")
    def api_list_clusters() -> list[dict[str, Any]]:
        return [dict(r) for r in ws.db.conn.execute("SELECT * FROM clusters ORDER BY updated_at DESC").fetchall()]

    @app.post("/api/synthesis/clusters")
    def api_create_cluster(body: ClusterCreateBody) -> dict[str, Any]:
        return synthesis.build_cluster(ws, body.slug, title=body.title, kind=body.kind, groups_count=body.groups_count, scope=body.scope, actor="human")

    @app.get("/api/clusters/{ref}")
    def api_get_cluster(ref: str) -> dict[str, Any]:
        return synthesis.get_cluster(ws, ref)

    @app.patch("/api/clusters/{ref}")
    def api_rename_cluster(ref: str, body: ClusterRenameBody) -> dict[str, Any]:
        return synthesis.rename_cluster(ws, ref, body.title, actor="human")

    @app.delete("/api/clusters/{ref}")
    def api_delete_cluster(ref: str) -> dict[str, Any]:
        return synthesis.delete_cluster(ws, ref, actor="human")

    @app.post("/api/clusters/{ref}/edit")
    def api_edit_cluster(ref: str, body: ClusterEditBody) -> dict[str, Any]:
        return synthesis.edit_cluster(ws, ref, body.op, body.payload, actor="human")

    # --- Hierarchical Coding (Codebooks) ---
    @app.get("/api/codebooks")
    def api_list_codebooks() -> list[dict[str, Any]]:
        return coding.list_codebooks(ws)

    @app.post("/api/codebooks")
    def api_create_codebook(body: CodebookCreateBody) -> dict[str, Any]:
        return coding.create_codebook(ws, body.title, slug=body.slug, description=body.description, scope=body.scope, actor="human")

    @app.get("/api/codebooks/{ref}")
    def api_get_codebook(ref: str, source_id: str | None = None, include_rejected: bool = True) -> dict[str, Any]:
        return coding.get_codebook(ws, ref, source_id=source_id, include_rejected=include_rejected)

    @app.patch("/api/codebooks/{ref}")
    def api_update_codebook(ref: str, body: CodebookUpdateBody) -> dict[str, Any]:
        return coding.update_codebook(ws, ref, title=body.title, description=body.description, scope=body.scope, actor="human")

    @app.delete("/api/codebooks/{ref}")
    def api_delete_codebook(ref: str) -> dict[str, Any]:
        return coding.delete_codebook(ws, ref, actor="human")

    @app.post("/api/codebooks/{ref}/nodes")
    def api_add_code_node(ref: str, body: CodeNodeCreateBody) -> dict[str, Any]:
        return coding.add_code_node(
            ws,
            ref,
            body.name,
            parent_id=body.parent_id,
            definition=body.definition,
            color=body.color,
            sort_order=body.sort_order,
            migrate_parent_quotes=body.migrate_parent_quotes,
            actor="human",
        )

    @app.patch("/api/codebooks/{ref}/nodes/{code_id}")
    def api_update_code_node(ref: str, code_id: str, body: CodeNodeUpdateBody) -> dict[str, Any]:
        cb = coding.get_codebook(ws, ref)
        return coding.update_code_node(
            ws,
            code_id,
            name=body.name,
            definition=body.definition,
            color=body.color,
            sort_order=body.sort_order,
            parent_id=body.parent_id if body.move_parent else ...,
            codebook_id=cb["id"],
            actor="human",
        )

    @app.post("/api/codebooks/{ref}/nodes/{code_id}/check")
    def api_check_code_node(ref: str, code_id: str, body: CheckVerdictBody) -> dict[str, Any]:
        cb = coding.get_codebook(ws, ref)
        return coding.check_code_node(ws, code_id, body.verdict, note=body.note, codebook_id=cb["id"], actor="human")

    @app.post("/api/codebooks/{ref}/nodes/{code_id}/merge")
    def api_merge_code_nodes(ref: str, code_id: str, body: CodeNodeMergeBody) -> dict[str, Any]:
        cb = coding.get_codebook(ws, ref)
        return coding.merge_code_nodes(ws, body.source_ids, code_id, codebook_id=cb["id"], actor="human")

    @app.delete("/api/codebooks/{ref}/nodes/{code_id}")
    def api_delete_code_node(ref: str, code_id: str) -> dict[str, Any]:
        cb = coding.get_codebook(ws, ref)
        return coding.delete_code_node(ws, code_id, codebook_id=cb["id"], actor="human")

    @app.post("/api/codebooks/{ref}/assignments")
    def api_assign_code(ref: str, body: CodeAssignBody) -> dict[str, Any]:
        if body.quote_id and body.code_id:
            return coding.assign_code(ws, ref, body.quote_id, body.code_id, note=body.note, actor="human")
        if body.source_id and body.text:
            return coding.assign_passage(
                ws,
                ref,
                body.source_id,
                body.text,
                code_id=body.code_id,
                new_path=body.new_path,
                definition=body.definition,
                page=body.page,
                lines=body.lines,
                speaker=body.speaker,
                note=body.note,
                actor="human",
            )
        raise ValueError("provide either (quote_id + code_id) or (source_id + text + code_id|new_path)")

    @app.post("/api/codebooks/{ref}/assignments/move")
    def api_move_assignment(ref: str, body: CodeAssignmentMoveBody) -> dict[str, Any]:
        cb = coding.get_codebook(ws, ref)
        return coding.move_assignment(ws, body.from_code_id, body.quote_id, body.to_code_id, note=body.note, codebook_id=cb["id"], actor="human")

    @app.post("/api/codebooks/{ref}/assignments/check")
    def api_check_assignments(ref: str, body: CodeAssignmentCheckBody) -> list[dict[str, Any]]:
        cb = coding.get_codebook(ws, ref)
        return coding.check_assignments(ws, [(it.code_id, it.quote_id) for it in body.items], body.verdict, note=body.note, codebook_id=cb["id"], actor="human")

    @app.delete("/api/codebooks/{ref}/assignments")
    def api_unassign_code(ref: str, code_id: str = Query(...), quote_id: str = Query(...)) -> dict[str, Any]:
        cb = coding.get_codebook(ws, ref)
        return coding.unassign_code(ws, code_id, quote_id, codebook_id=cb["id"], actor="human")

    @app.get("/api/synthesis/paper-maps")
    def api_list_paper_maps() -> list[dict[str, Any]]:
        return [dict(r) for r in ws.db.conn.execute("SELECT * FROM paper_maps ORDER BY updated_at DESC").fetchall()]

    @app.post("/api/synthesis/paper-maps")
    def api_create_paper_map(body: PaperMapCreateBody) -> dict[str, Any]:
        return synthesis.save_paper_map(ws, body.slug, title=body.title, x_neg=body.x_neg, x_pos=body.x_pos, y_neg=body.y_neg, y_pos=body.y_pos, scope=body.scope, actor="human")

    @app.patch("/api/synthesis/paper-maps/{ref}")
    def api_rename_paper_map(ref: str, body: PaperMapRenameBody) -> dict[str, Any]:
        return synthesis.rename_paper_map(ws, ref, body.title, actor="human")

    @app.delete("/api/synthesis/paper-maps/{ref}")
    def api_delete_paper_map(ref: str) -> dict[str, Any]:
        return synthesis.delete_paper_map(ws, ref, actor="human")

    @app.get("/api/synthesis/paper-maps/{slug}/project")
    def api_project_paper_map(slug: str) -> dict[str, Any]:
        return synthesis.project_paper_map(ws, slug)

    @app.get("/api/synthesis/rq-tracking")
    def api_rq_tracking() -> dict[str, Any]:
        return synthesis.rq_tracking_summary(ws)

    @app.get("/api/synthesis/questions")
    def api_open_questions() -> list[dict[str, Any]]:
        return synthesis.open_questions(ws)

    @app.get("/api/synthesis/viz")
    def api_list_viz() -> list[dict[str, Any]]:
        return [dict(r) for r in ws.db.conn.execute("SELECT * FROM visualizations ORDER BY updated_at DESC").fetchall()]

    @app.get("/api/synthesis/viz/{slug}")
    def api_render_viz(slug: str) -> dict[str, Any]:
        return synthesis.render_viz(ws, slug, fmt="layout")

    @app.patch("/api/synthesis/viz/{slug}")
    def api_rename_viz(slug: str, body: VizRenameBody) -> dict[str, Any]:
        return synthesis.rename_viz(ws, slug, body.title)

    @app.post("/api/synthesis/viz/{slug}/approve")
    def api_approve_viz(slug: str) -> dict[str, Any]:
        return synthesis.approve_viz(ws, slug)

    @app.delete("/api/synthesis/viz/{slug}")
    def api_delete_viz(slug: str) -> dict[str, Any]:
        synthesis.delete_viz(ws, slug)
        return {"deleted": True}

    # --- Notes, References, Chats, Collections, Undo ---
    @app.get("/api/references/suggest")
    def api_suggest_references(
        q: str = "",
        kind: str | None = None,
        limit: int = Query(30, ge=1, le=100),
    ) -> dict[str, Any]:
        return notes_chats.suggest_references(ws, q=q, kind=kind, limit=limit)

    @app.get("/api/references/resolve")
    def api_resolve_reference(target: str = Query(...)) -> dict[str, Any]:
        ingest.ensure_workspace_pdf_page_labels(ws)
        return notes_chats.resolve_reference(ws, target)

    @app.get("/api/notes")
    def api_list_notes(project_id: str | None = None) -> list[dict[str, Any]]:
        return notes_chats.list_notes(ws, project_id=project_id)

    @app.get("/api/notes/{ref}")
    def api_get_note(ref: str) -> dict[str, Any]:
        return notes_chats.get_note(ws, ref)

    @app.put("/api/notes/{slug}")
    def api_save_note(slug: str, body: NoteSaveBody) -> dict[str, Any]:
        return notes_chats.upsert_note(
            ws,
            slug,
            title=body.title,
            body_md=body.body_md,
            project_id=body.project_id,
            clear_project=body.clear_project,
            include_in_evidence=body.include_in_evidence,
            create_only=body.create_only,
            expected_hash=body.expected_hash,
            actor="human",
        )

    @app.delete("/api/notes/{ref}")
    def api_delete_note(ref: str) -> dict[str, Any]:
        notes_chats.delete_note(ws, ref, actor="human")
        return {"deleted": True, "ref": ref}

    @app.post("/api/notes/{ref}/append")
    def api_append_note(ref: str, body: NoteAppendBody) -> dict[str, Any]:
        return notes_chats.append_to_note(
            ws,
            ref,
            body.text,
            create_title=body.create_title,
            project_id=body.project_id,
            actor="human",
        )

    @app.post("/api/notes/{ref}/approve")
    def api_approve_note(ref: str) -> dict[str, Any]:
        return notes_chats.approve_note(ws, ref, actor="human")

    @app.get("/api/notes/{ref}/linked-sources")
    def api_note_linked_sources(ref: str) -> list[dict[str, Any]]:
        return notes_chats.get_note_linked_sources(ws, ref)

    @app.get("/api/notes/{ref}/links")
    def api_note_links(ref: str) -> dict[str, Any]:
        return notes_chats.get_note_links(ws, ref)

    @app.get("/api/notes/{ref}/versions")
    def api_list_note_versions(ref: str) -> list[dict[str, Any]]:
        return notes_chats.list_note_versions(ws, ref)

    @app.post("/api/notes/{ref}/versions")
    def api_create_note_version(ref: str, body: NoteVersionCreateBody) -> dict[str, Any]:
        return notes_chats.create_note_version(
            ws,
            ref,
            name=body.name,
            description=body.description,
            actor="human",
        )

    @app.patch("/api/notes/{ref}/versions/{version_id}")
    def api_update_note_version(ref: str, version_id: str, body: NoteVersionUpdateBody) -> dict[str, Any]:
        return notes_chats.update_note_version(
            ws,
            ref,
            version_id,
            name=body.name,
            description=body.description,
            actor="human",
        )

    @app.delete("/api/notes/{ref}/versions/{version_id}")
    def api_delete_note_version(ref: str, version_id: str) -> dict[str, Any]:
        return notes_chats.delete_note_version(ws, ref, version_id, actor="human")

    @app.post("/api/notes/{ref}/versions/{version_id}/restore")
    def api_restore_note_version(ref: str, version_id: str, body: NoteVersionRestoreBody | None = None) -> dict[str, Any]:
        b = body or NoteVersionRestoreBody()
        return notes_chats.restore_note_version(
            ws,
            ref,
            version_id,
            save_current_name=b.save_current_name,
            save_current_description=b.save_current_description,
            actor="human",
        )

    @app.post("/api/notes/{ref}/point-check")
    async def api_note_point_check(ref: str, body: NotePointCheckBody | None = None) -> dict[str, Any]:
        b = body or NotePointCheckBody()
        note = notes_chats.get_note(ws, ref)
        args = f"--note {note['slug']}"
        if b.scope_in and b.scope_in.strip():
            args += f" --in {b.scope_in.strip()}"
        return await asyncio.to_thread(runner.start_job, cmd="verify", text=args, model=b.model)

    # --- Synthesis Projects ---
    @app.get("/api/synth/projects")
    def api_list_synth_projects() -> list[dict[str, Any]]:
        return notes_chats.list_synth_projects(ws)

    @app.post("/api/synth/projects")
    def api_create_synth_project(body: SynthProjectCreateBody) -> dict[str, Any]:
        return notes_chats.create_synth_project(
            ws,
            title=body.title,
            description=body.description,
            scope=body.scope,
            slug=body.slug,
            actor="human",
        )

    @app.get("/api/synth/projects/{ref}")
    def api_get_synth_project(ref: str) -> dict[str, Any]:
        return notes_chats.get_synth_project(ws, ref)

    @app.patch("/api/synth/projects/{ref}")
    def api_update_synth_project(ref: str, body: SynthProjectUpdateBody) -> dict[str, Any]:
        return notes_chats.update_synth_project(
            ws,
            ref,
            title=body.title,
            description=body.description,
            scope=body.scope,
            actor="human",
        )

    @app.delete("/api/synth/projects/{ref}")
    def api_delete_synth_project(ref: str) -> dict[str, Any]:
        return notes_chats.delete_synth_project(ws, ref, actor="human")

    @app.get("/api/chats")
    def api_list_chats(
        kind: str | None = None,
        project_id: str | None = None,
        source_id: str | None = None,
        has_session: bool = Query(False),
        limit: int | None = Query(None, ge=1, le=500),
        offset: int = Query(0, ge=0),
    ) -> list[dict[str, Any]]:
        clauses, params = [], []
        if kind:
            clauses.append("kind = ?")
            params.append(kind)
        if project_id:
            clauses.append("project_id = ?")
            params.append(project_id)
        if source_id:
            srow = ws.db.conn.execute("SELECT id FROM sources WHERE id = ? OR slug = ?", (source_id, source_id)).fetchone()
            resolved_sid = srow["id"] if srow is not None else source_id
            clauses.append("source_id = ?")
            params.append(resolved_sid)
        if has_session:
            clauses.append(
                "((session_id IS NOT NULL AND TRIM(session_id) != '') "
                "OR (json_valid(messages_json) AND EXISTS ("
                "SELECT 1 FROM json_each(messages_json) m "
                "WHERE TRIM(COALESCE(json_extract(m.value, '$.session_id'), '')) != ''"
                ")))"
            )
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = f"SELECT * FROM chats{where} ORDER BY updated_at DESC, id DESC"
        if limit is not None:
            sql += " LIMIT ? OFFSET ?"
            params.extend([limit, offset])
        elif offset > 0:
            sql += " LIMIT -1 OFFSET ?"
            params.append(offset)
        rows = ws.db.conn.execute(sql, params).fetchall()
        if hasattr(runner, "active_chat_ids"):
            active_ids: set[str] = set(runner.active_chat_ids())
        elif hasattr(runner, "_active_chat_sids"):
            lock = getattr(runner, "_state_lock", None)
            if lock is not None:
                with lock:
                    active_ids = set(runner._active_chat_sids.keys())
            else:
                active_ids = set(runner._active_chat_sids.keys())
        else:
            active_ids = set()
        out = []
        for r in rows:
            d = notes_chats._hydrate_chat(dict(r))
            d["running"] = d["id"] in active_ids
            out.append(d)
        return out

    def _clean_chat_scope(raw_scope: dict[str, Any] | None) -> dict[str, Any] | None:
        if raw_scope is None:
            return None
        cleaned = dict(raw_scope)
        if "small_model" in cleaned:
            parsed_sm = parse_model_spec(cleaned.get("small_model"))
            if parsed_sm:
                cleaned["small_model"] = parsed_sm
            else:
                cleaned.pop("small_model", None)
        return cleaned

    @app.post("/api/chats")
    def api_create_chat(body: ChatCreateBody) -> dict[str, Any]:
        clean_model = (parse_model_spec(body.model) or "") if body.model.strip() else ""
        return notes_chats.create_chat(
            ws,
            kind=body.kind,
            title=body.title,
            source_id=body.source_id,
            project_id=body.project_id,
            scope=_clean_chat_scope(body.scope),
            note_id=body.note_id,
            model=clean_model,
            thinking=body.thinking,
        )

    @app.patch("/api/chats/{chat_id}")
    def api_update_chat(chat_id: str, body: ChatUpdateBody) -> dict[str, Any]:
        clean_model: str | None = None
        if body.model is not None:
            clean_model = (parse_model_spec(body.model) or "") if body.model.strip() else ""
        return notes_chats.update_chat(
            ws,
            chat_id,
            title=body.title,
            model=clean_model,
            thinking=body.thinking,
            project_id=body.project_id,
            clear_project=body.clear_project,
            scope=_clean_chat_scope(body.scope),
            note_id=body.note_id,
            clear_note=body.clear_note,
            actor="human",
        )

    @app.delete("/api/chats/{chat_id}")
    def api_delete_chat(chat_id: str) -> dict[str, Any]:
        row = ws.db.conn.execute("SELECT session_id FROM chats WHERE id = ?", (chat_id,)).fetchone()
        old_sid = row["session_id"] if row is not None else None
        res = notes_chats.delete_chat(ws, chat_id, actor="human")
        runner.forget_chat(chat_id, session_id=old_sid, stop_session=True)
        return res

    @app.post("/api/chats/{chat_id}/turn")
    async def api_chat_turn(chat_id: str, body: ChatTurnBody) -> dict[str, Any]:
        return await asyncio.to_thread(
            runner.chat_turn,
            chat_id,
            content=body.content,
            propose=body.propose,
            model=body.model,
            small_model=body.small_model,
            thinking=body.thinking,
            note_slug=body.note_slug,
            note_slugs=body.note_slugs,
            linked_refs=body.linked_refs,
            stance=body.stance,
            reader_context=body.reader_context.model_dump() if body.reader_context is not None else None,
            full_source=body.full_source,
            search_library=body.search_library,
            library_collections=body.library_collections,
            library_sources=body.library_sources,
        )

    @app.post("/api/chats/{chat_id}/stop")
    def api_chat_stop(chat_id: str) -> dict[str, Any]:
        return runner.stop_chat(chat_id)

    @app.post("/api/chats/{chat_id}/compact")
    async def api_chat_compact(chat_id: str) -> dict[str, Any]:
        return await asyncio.to_thread(runner.compact_chat, chat_id)

    # --- OpenCode Live Agents, Jobs, Permissions, Questions ---
    @app.get("/api/agent/status")
    def api_agent_status() -> dict[str, Any]:
        return runner.status()

    @app.post("/api/agent/permissions/{sid}/{pid}/reply")
    def api_reply_permission(sid: str, pid: str, body: PermissionReplyBody) -> dict[str, Any]:
        return runner.reply_permission(sid, pid, body.decision, message=body.message)

    @app.post("/api/agent/questions/{sid}/{fid}/reply")
    def api_reply_question(sid: str, fid: str, body: QuestionReplyBody) -> dict[str, Any]:
        return runner.reply_question(sid, fid, answer=body.answer, message=body.message)

    @app.delete("/api/agent/questions/{sid}/{fid}")
    def api_dismiss_question(sid: str, fid: str, message: str = "") -> dict[str, Any]:
        return runner.reply_question(sid, fid, answer=None, message=message)

    @app.get("/api/jobs")
    def api_list_jobs(
        limit: int = Query(100, ge=1, le=500),
        offset: int = Query(0, ge=0),
    ) -> list[dict[str, Any]]:
        jobs_list = runner.list_jobs(limit=limit, offset=offset)
        conn = ws.db.conn
        for j in jobs_list:
            sid = str(j.get("session_id") or "").strip()
            if not sid:
                j["open_revisions"] = 0
                j["undone"] = False
                continue
            tree = [
                r["sid"]
                for r in conn.execute(
                    "WITH RECURSIVE tree(sid) AS (SELECT ? UNION SELECT p.session_id FROM session_parents p JOIN tree ON p.parent_id = tree.sid) SELECT sid FROM tree",
                    (sid,),
                ).fetchall()
            ]
            ph = ", ".join("?" for _ in tree)
            counts = conn.execute(
                f"SELECT COUNT(*) AS total, SUM(CASE WHEN reverted_by_rev_id IS NULL THEN 1 ELSE 0 END) AS open_cnt "
                f"FROM revisions WHERE actor = 'agent' AND session_id IN ({ph})",
                tree,
            ).fetchone()
            total = int(counts["total"] or 0) if counts else 0
            open_cnt = int(counts["open_cnt"] or 0) if counts else 0
            j["open_revisions"] = open_cnt
            j["undone"] = total > 0 and open_cnt == 0
        return jobs_list

    @app.post("/api/jobs")
    def api_start_job(body: JobStartBody) -> dict[str, Any]:
        return runner.start_job(cmd=body.cmd, text=body.text, model=body.model)

    @app.post("/api/jobs/{job_id}/stop")
    def api_stop_job(job_id: str) -> dict[str, Any]:
        return runner.stop_job(job_id)

    @app.get("/api/collections")
    def api_list_collections() -> list[dict[str, Any]]:
        return sources.list_collections(ws)

    @app.get("/api/collections/{ref}")
    def api_get_collection(ref: str, include_subcollections: bool = True) -> dict[str, Any]:
        return sources.get_collection_detail(ws, ref, include_subcollections=include_subcollections)

    @app.post("/api/collections")
    def api_upsert_collection(body: CollectionBody) -> dict[str, Any]:
        return sources.upsert_collection(ws, body.name, body.description, parent_id=body.parent_id, actor="human")

    @app.post("/api/collections/suggest-new")
    async def api_suggest_new_collections(body: SuggestNewCollectionsBody) -> dict[str, Any]:
        return await asyncio.to_thread(
            runner.suggest_new_collections,
            body.source_ids,
            parent_id=body.parent_id,
            model=body.model,
        )

    @app.post("/api/collections/{ref}/scan-sources")
    async def api_scan_collection_sources(ref: str, body: ScanCollectionSourcesBody | None = None) -> dict[str, Any]:
        b = body or ScanCollectionSourcesBody()
        return await asyncio.to_thread(
            runner.scan_collection_sources,
            ref,
            source_ids=b.source_ids,
            model=b.model,
        )

    @app.patch("/api/collections/{ref}/sources/{source_ref}")
    def api_set_collection_source_reason(ref: str, source_ref: str, body: CollectionSourceReasonBody) -> dict[str, Any]:
        return sources.set_collection_source_reason(ws, ref, source_ref, body.reason, actor="human")

    @app.patch("/api/collections/{ref}")
    def api_update_collection(ref: str, body: CollectionUpdateBody) -> dict[str, Any]:
        return sources.update_collection(
            ws,
            ref,
            name=body.name,
            description=body.description,
            parent_id=body.parent_id,
            clear_parent=body.clear_parent,
            actor="human",
        )

    @app.delete("/api/collections/{ref}")
    def api_delete_collection(ref: str) -> dict[str, Any]:
        return sources.delete_collection(ws, ref, actor="human")

    @app.post("/api/undo")
    def api_undo(body: UndoBody) -> dict[str, Any]:
        if body.session_ids:
            expanded = {str(s).strip() for s in body.session_ids if str(s).strip()}
            frontier = list(expanded)
            while frontier:
                cur = frontier.pop()
                for r in ws.db.conn.execute(
                    "SELECT session_id FROM session_parents WHERE parent_id = ?",
                    (cur,),
                ).fetchall():
                    csid = str(r["session_id"])
                    if csid not in expanded:
                        expanded.add(csid)
                        frontier.append(csid)
                for r in ws.db.conn.execute(
                    "SELECT parent_id FROM session_parents WHERE session_id = ?",
                    (cur,),
                ).fetchall():
                    psid = str(r["parent_id"])
                    if psid and psid not in expanded:
                        expanded.add(psid)
                        frontier.append(psid)
            if expanded:
                ph = ", ".join("?" for _ in expanded)
                running_job = ws.db.conn.execute(
                    f"SELECT id, cmd FROM jobs WHERE status = 'running' AND session_id IN ({ph}) LIMIT 1",
                    sorted(expanded),
                ).fetchone()
                if running_job is not None:
                    raise UndoConflictError(f"Stop the running /{running_job['cmd']} job first before undoing this session.")
                if runner.has_active_chat_session(expanded):
                    raise UndoConflictError("Stop the running chat turn first before undoing this session.")
        return notes_chats.undo_sessions(ws, body.session_ids, actor="human")

    # --- Exports (all responses carry sandbox FILE_CSP + attachment disposition) ---
    @app.get("/api/export/workspace")
    def api_export_workspace(include_text: bool = False) -> Response:
        bundle = export_workspace_bundle(ws, include_text=include_text)
        return _export_response("litkit-workspace.zip", bundle.to_zip_bytes(), "application/zip")

    @app.get("/api/export/bundle")
    def api_export_bundle(collection: str | None = None, review: str | None = None, include_text: bool = False) -> Response:
        scope: dict[str, Any] = {}
        if collection:
            scope["collections"] = [collection]
        if review:
            scope["review"] = review
        bundle = export_scoped_bundle(ws, scope, include_text=include_text)
        return _export_response("litkit-bundle.zip", bundle.to_zip_bytes(), "application/zip")

    @app.get("/api/export/{kind}/{entity_id}")
    def api_export_one(kind: str, entity_id: str, fmt: Literal["md", "zip", "csv", "svg", "graphml", "json", "pdf"] = "md", include_text: bool = False) -> Response:
        if fmt == "pdf":
            if kind not in ("paper", "resource", "manuscript") or entity_id == "_":
                raise ValueError(f"unsupported export format {fmt!r} for {kind}")
            src = sources.get_source(ws, entity_id)
            if src["kind"] != kind:
                raise LookupError(f"{kind} not found: {entity_id}")
            data, filename = ingest.export_annotated_pdf(ws, src["id"])
            resp = _export_response(filename, data, "application/pdf")
            resp.headers["Cache-Control"] = "no-store"
            return resp
        opts = {"include_text": include_text} if kind in ("paper", "transcript", "resource", "manuscript") else {}
        bundle = export_artifact(ws, kind, None if entity_id == "_" else entity_id, **opts)
        if fmt == "zip" or (fmt == "md" and len(bundle.files) > 1 and kind in ("viz", "paper-map")):
            if fmt == "md":
                md_name = next((k for k in bundle.files if k.endswith(".md")), None)
                if md_name:
                    return _export_response(md_name, bundle.files[md_name], "text/markdown; charset=utf-8")
            return _export_response(f"{kind}-{entity_id}.zip", bundle.to_zip_bytes(), "application/zip")
        suffix = f".{fmt}"
        pick = next((k for k in bundle.files if k.endswith(suffix)), None)
        if pick is None:
            raise ValueError(f"unsupported export format {fmt!r} for {kind}")
        mtypes = {
            ".md": "text/markdown; charset=utf-8",
            ".csv": "text/csv; charset=utf-8",
            ".svg": "image/svg+xml",
            ".graphml": "application/xml; charset=utf-8",
            ".json": "application/json",
        }
        return _export_response(pick, bundle.files[pick], mtypes.get(Path(pick).suffix, "application/octet-stream"))

    # --- Angular SPA (dynamic nonce-injected index.html + static dist assets) ---
    @app.get("/", include_in_schema=False)
    def serve_index(request: Request) -> HTMLResponse:
        nonce = getattr(request.state, "csp_nonce", "")
        idx = dist_dir / "index.html"
        if idx.is_file():
            html = idx.read_text(encoding="utf-8").replace("<app-root", f'<app-root ngCspNonce="{nonce}"', 1)
        else:
            html = f'<!doctype html><html><head><title>litkit</title></head><body><app-root ngCspNonce="{nonce}">litkit UI not built yet</app-root></body></html>'
        return HTMLResponse(html, headers={"Cache-Control": "no-store"})

    @app.get("/assets/{file_path:path}", include_in_schema=False)
    @app.get("/{file_path:path}", include_in_schema=False)
    def serve_static(file_path: str, request: Request) -> Response:
        if file_path.startswith(("api/", "files/", "agent-mcp/")):
            raise HTTPException(status_code=404, detail="not found")
        if file_path.strip("/") == "index.html":
            return serve_index(request)
        if dist_dir.is_dir():
            cand = (dist_dir / file_path).resolve()
            try:
                cand.relative_to(dist_dir.resolve())
                if cand.is_file():
                    if cand == (dist_dir / "index.html").resolve():
                        return serve_index(request)
                    ext = cand.suffix.lower()
                    mt = {".js": "application/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2"}.get(ext, "application/octet-stream")
                    return Response(content=cand.read_bytes(), media_type=mt)
            except ValueError:
                pass
        return serve_index(request)

    return app

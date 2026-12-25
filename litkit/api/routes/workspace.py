"""Workspace health, SSE events, summary, settings, search, Undo, and export routes."""
from __future__ import annotations

import asyncio
import re
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import JSONResponse, Response, StreamingResponse

from ...db import UndoConflictError
from ...db.revisions import session_tree
from ...export import (
    export_artifact,
    export_scoped_bundle,
    export_workspace_bundle,
    supported_kinds,
)
from ...models import StrictModel
from ...services import checking, coding, ingest, notes_chats, proposals, search, sources
from ._shared import HumanAppContext, export_response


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


class UndoBody(StrictModel):
    session_ids: list[str]
    after_rev_id: int | None = None
    max_rev_id: int | None = None


def build_router(ctx: HumanAppContext) -> APIRouter:
    router = APIRouter()
    ws, bus, runner = ctx.ws, ctx.bus, ctx.runner

    @router.get("/api/health")
    def health() -> dict[str, Any]:
        return {"ok": True, "export_kinds": supported_kinds()}

    @router.get("/api/events")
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

    @router.get("/api/workspace/summary")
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
            "to_check": checking.check_queue(ws, include_recent=False)["to_check"],
            "open_proposals": proposals.count_open(ws),
            "reviews": conn.execute("SELECT COUNT(*) FROM reviews WHERE kind = 'review' AND manuscript_source_id IS NULL").fetchone()[0],
            "evaluations": conn.execute("SELECT COUNT(*) FROM reviews WHERE kind = 'evaluation'").fetchone()[0],
            "export_kinds": supported_kinds(),
        }

    @router.get("/api/settings")
    def api_get_settings() -> dict[str, Any]:
        return runner.get_settings()

    @router.patch("/api/settings")
    def api_update_settings(body: SettingsUpdateBody) -> dict[str, Any]:
        updated = runner.update_settings(body.model_dump(exclude_none=True))
        bus.publish({"t": "settings"})
        return updated

    @router.get("/api/stances")
    def api_list_stances() -> dict[str, dict[str, str]]:
        return notes_chats.SPARRING_STANCES

    @router.get("/api/search")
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

    @router.post("/api/search/index")
    async def api_search_index() -> dict[str, Any]:
        try:
            return await asyncio.to_thread(search.index_embeddings, ws)
        except OSError as exc:
            from ... import embeddings as emb_client

            detail = emb_client.hide(str(exc)).strip()
            if re.search(r"\bHTTP\s+\d{3}\b", detail) or ("model" in detail.lower() and "not found" in detail.lower()):
                return JSONResponse({"error": detail}, status_code=503)  # type: ignore[return-value]
            url = emb_client.hide(emb_client.settings().url)
            return JSONResponse(  # type: ignore[return-value]
                {"error": f"The embedding server is not reachable at {url}. Is Ollama running?"},
                status_code=503,
            )

    @router.get("/api/embeddings/models")
    async def api_embedding_models() -> dict[str, Any]:
        return await asyncio.to_thread(search.embedding_status, ws)

    @router.post("/api/undo")
    def api_undo(body: UndoBody) -> dict[str, Any]:
        if body.session_ids:
            expanded = set(session_tree(ws.db.conn, body.session_ids, include_ancestors=True))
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
        return notes_chats.undo_sessions(
            ws,
            body.session_ids,
            actor="human",
            after_rev_id=body.after_rev_id,
            max_rev_id=body.max_rev_id,
        )

    # --- Exports (all responses carry sandbox FILE_CSP + attachment disposition) ---
    @router.get("/api/export/workspace")
    def api_export_workspace(include_text: bool = False) -> Response:
        bundle = export_workspace_bundle(ws, include_text=include_text)
        return export_response("litkit-workspace.zip", bundle.to_zip_bytes(), "application/zip")

    @router.get("/api/export/bundle")
    def api_export_bundle(collection: str | None = None, review: str | None = None, include_text: bool = False) -> Response:
        scope: dict[str, Any] = {}
        if collection:
            scope["collections"] = [collection]
        if review:
            scope["review"] = review
        bundle = export_scoped_bundle(ws, scope, include_text=include_text)
        return export_response("litkit-bundle.zip", bundle.to_zip_bytes(), "application/zip")

    @router.get("/api/export/{kind}/{entity_id}")
    def api_export_one(
        kind: str,
        entity_id: str,
        fmt: Literal["md", "zip", "csv", "svg", "graphml", "json", "pdf"] = "md",
        include_text: bool = False,
    ) -> Response:
        if fmt == "pdf":
            if kind not in ("paper", "resource", "manuscript") or entity_id == "_":
                raise ValueError(f"unsupported export format {fmt!r} for {kind}")
            src = sources.get_source(ws, entity_id)
            if src["kind"] != kind:
                raise LookupError(f"{kind} not found: {entity_id}")
            data, filename = ingest.export_annotated_pdf(ws, src["id"])
            resp = export_response(filename, data, "application/pdf")
            resp.headers["Cache-Control"] = "no-store"
            return resp
        opts = {"include_text": include_text} if kind in ("paper", "transcript", "resource", "manuscript") else {}
        bundle = export_artifact(ws, kind, None if entity_id == "_" else entity_id, **opts)
        if fmt == "zip" or (fmt == "md" and len(bundle.files) > 1 and kind in ("viz", "paper-map")):
            if fmt == "md":
                md_name = next((k for k in bundle.files if k.endswith(".md")), None)
                if md_name:
                    return export_response(md_name, bundle.files[md_name], "text/markdown; charset=utf-8")
            return export_response(f"{kind}-{entity_id}.zip", bundle.to_zip_bytes(), "application/zip")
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
        return export_response(pick, bundle.files[pick], mtypes.get(Path(pick).suffix, "application/octet-stream"))

    return router

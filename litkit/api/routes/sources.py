"""Sources, studies, annotations, inbox, collections, and reading-list routes."""
from __future__ import annotations

import asyncio
import json
import tempfile
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Query, Request
from fastapi.responses import Response

from ...export import safe_download_filename
from ...models import StrictModel
from ...services import citations, coding, ingest, proposals, reading, safe_child, search, sources
from ..middleware import MAX_PDF_UPLOAD_BYTES, MAX_TEXT_UPLOAD_BYTES, PDF_CSP, read_limited_body
from ._shared import (
    CheckVerdictBody,
    HumanAppContext,
    delete_source_and_forget_chats,
    etag_matches,
    export_response,
    maybe_auto_name_source,
    pdf_cache_etag,
    pdf_not_modified,
    schedule_describe_source_figures,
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


class PaperRQCreateBody(StrictModel):
    question: str
    quote_id: str | None = None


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


class DescribeFiguresBody(StrictModel):
    fig_id: str | None = None
    model: str | None = None
    force: bool = False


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
    background: bool = False


class SuggestNewCollectionsBody(StrictModel):
    source_ids: list[str]
    parent_id: str | None = None
    model: str | None = None


class ScanCollectionSourcesBody(StrictModel):
    source_ids: list[str] | None = None
    model: str | None = None
    background: bool = False


class CollectionSourceReasonBody(StrictModel):
    reason: str = ""


class CollectionProposalDecisionBody(StrictModel):
    decision: Literal["approve", "exclude"]


def build_router(ctx: HumanAppContext) -> APIRouter:
    router = APIRouter()
    ws, bus, runner, upload_sem = ctx.ws, ctx.bus, ctx.runner, ctx.upload_sem

    @router.get("/api/sources")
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

    @router.post("/api/sources/upload")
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
                    study_id = sources.resolve_or_create_study(ws, study, actor="human") if study.strip() else None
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
        if kind in ("paper", "manuscript") and not title.strip():
            src = await maybe_auto_name_source(runner, src)
        if kind == "paper":
            schedule_describe_source_figures(runner, src, bus=bus)
        return src

    @router.post("/api/sources/standardize-venues")
    def api_standardize_venues() -> dict[str, Any]:
        return sources.standardize_workspace_venues(ws, actor="human")

    @router.post("/api/sources/suggest-collections-batch")
    async def api_suggest_collections_batch(body: SuggestCollectionsBatchBody) -> dict[str, Any]:
        if body.background:
            return await asyncio.to_thread(runner.start_suggest_collections_job, body.source_ids, model=body.model)
        return await asyncio.to_thread(runner.suggest_collections_batch, body.source_ids, model=body.model)

    @router.get("/api/sources/{ref}")
    def api_get_source(ref: str) -> dict[str, Any]:
        ingest.ensure_source_page_labels(ws, ref)
        return sources.get_source(ws, ref)

    @router.post("/api/sources/{ref}/auto-name")
    async def api_auto_name_source(ref: str, body: AutoNameBody | None = None) -> dict[str, Any]:
        b = body or AutoNameBody()
        return await asyncio.to_thread(
            runner.auto_name_source,
            ref,
            model=b.model,
            apply=b.apply,
            inspect_more=b.inspect_more,
        )

    @router.post("/api/sources/{ref}/rename")
    def api_rename_source(ref: str, body: RenameBody) -> dict[str, Any]:
        return sources.rename_source(ws, ref, body.slug, actor="human")

    @router.patch("/api/sources/{ref}/meta")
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

    @router.put("/api/sources/{ref}/collections")
    def api_set_source_collections(ref: str, body: SourceCollectionsBody) -> dict[str, Any]:
        return sources.set_source_collections(ws, ref, body.collections, reasons=body.reasons, actor="human")

    @router.get("/api/sources/{ref}/suggest-collections")
    def api_suggest_collections(ref: str) -> list[dict[str, Any]]:
        return sources.suggest_collections(ws, ref)

    @router.get("/api/studies")
    def api_list_studies() -> list[dict[str, Any]]:
        return sources.list_studies(ws)

    @router.put("/api/studies/{study}")
    def api_set_study_profile(study: str, body: StudyProfileBody) -> dict[str, Any]:
        return sources.set_study_profile(ws, study, body.profile, actor="human")

    @router.put("/api/sources/{ref}/profile/{field}")
    def api_set_profile(ref: str, field: str, body: ProfileSetBody) -> dict[str, Any]:
        return sources.set_profile_field(ws, ref, field, body.value, quote_id=body.quote_id, actor="human")

    @router.delete("/api/sources/{ref}/profile/{field}")
    def api_delete_profile(ref: str, field: str) -> dict[str, Any]:
        return sources.delete_profile_field(ws, ref, field, actor="human")

    @router.post("/api/sources/{ref}/profile/{field}/check")
    def api_check_profile(ref: str, field: str, body: CheckVerdictBody) -> dict[str, Any]:
        return sources.check_profile_field(ws, ref, field, body.verdict, note=body.note, actor="human")

    @router.post("/api/sources/{ref}/paper-questions")
    def api_add_paper_rq(ref: str, body: PaperRQCreateBody) -> dict[str, Any]:
        return sources.add_paper_rq(ws, ref, body.question, quote_id=body.quote_id, actor="human")

    @router.post("/api/sources/{ref}/paper-questions/{paper_rq_id}/check")
    def api_check_paper_rq(ref: str, paper_rq_id: str, body: CheckVerdictBody) -> dict[str, Any]:
        return sources.check_paper_rq(ws, ref, paper_rq_id, body.verdict, note=body.note, actor="human")

    @router.post("/api/sources/{ref}/rq-coverage/{rq_id}/check")
    def api_check_rq_coverage(ref: str, rq_id: str, body: CheckVerdictBody) -> dict[str, Any]:
        return sources.check_rq_coverage(ws, ref, rq_id, body.verdict, note=body.note, actor="human")

    @router.get("/api/sources/{ref}/delete-plan")
    def api_delete_plan(ref: str) -> dict[str, Any]:
        return sources.delete_source_plan(ws, ref)

    @router.delete("/api/sources/{ref}")
    def api_delete_source(ref: str, delete_items: str = "") -> dict[str, Any]:
        src = sources.get_source(ws, ref)
        ids = [x for x in delete_items.split(",") if x] if delete_items else []
        return delete_source_and_forget_chats(ws, src["id"], runner=runner, delete_item_ids=ids)

    @router.get("/api/sources/{ref}/figures/{fig_id}.png")
    def api_figure_png(ref: str, fig_id: str, request: Request) -> Response:
        src = sources.get_source(ws, ref)
        fig = next((f for f in (src.get("figures") or []) if f.get("fig_id") == fig_id), None)
        if fig is None or not fig.get("image_path"):
            raise FileNotFoundError(f"figure image not found: {fig_id}")
        img_path = safe_child(ws.source_dir(src["id"], src["kind"]), str(fig["image_path"]))
        if not img_path.is_file():
            raise FileNotFoundError(f"figure image not found: {fig_id}")
        etag = pdf_cache_etag(src, kind=f"fig:{fig_id}", page=int(fig.get("page") or 0))
        headers = {
            "ETag": etag,
            "Cache-Control": "private, no-cache",
            "Content-Security-Policy": PDF_CSP,
            "X-Content-Type-Options": "nosniff",
        }
        if etag_matches(request, etag):
            return Response(status_code=304, headers=headers)
        return Response(content=img_path.read_bytes(), media_type="image/png", headers=headers)

    @router.post("/api/sources/{ref}/figures/describe")
    async def api_describe_figures(ref: str, body: DescribeFiguresBody | None = None) -> dict[str, Any]:
        b = body or DescribeFiguresBody()
        res = await asyncio.to_thread(
            runner.describe_source_figures,
            ref,
            fig_id=b.fig_id,
            model=b.model,
            force=b.force,
        )
        bus.publish({"t": "change", "tables": ["source_figures"]})
        return res

    @router.get("/api/sources/{ref}/page/{page}.png")
    def api_page_png(ref: str, page: int, request: Request, q: str | None = None, dpi: int = 150) -> Response:
        src = sources.get_source(ws, ref)
        etag = pdf_cache_etag(src, kind="png", page=page, dpi=dpi, quote=q)
        if (not_mod := pdf_not_modified(ws, src, page, request, etag, include_csp=True)) is not None:
            return not_mod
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

    @router.get("/api/sources/{ref}/pdf")
    def api_source_pdf(ref: str) -> Response:
        data, filename = ingest.export_annotated_pdf(ws, ref)
        resp = export_response(filename, data, "application/pdf")
        resp.headers["Cache-Control"] = "no-store"
        return resp

    @router.get("/api/sources/{ref}/words/{page}")
    def api_page_words(ref: str, page: int, request: Request, response: Response) -> dict[str, Any]:
        src = sources.get_source(ws, ref)
        etag = pdf_cache_etag(src, kind="words-v2", page=page)
        if (not_mod := pdf_not_modified(ws, src, page, request, etag)) is not None:
            return not_mod  # type: ignore[return-value]
        response.headers["ETag"] = etag
        response.headers["Cache-Control"] = "private, no-cache"
        return ingest.get_page_words(ws, ref, page)

    @router.get("/api/sources/{ref}/search")
    def api_source_search(
        ref: str,
        q: str = "",
        limit: int = Query(200, ge=1, le=500),
        semantic: bool = False,
    ) -> dict[str, Any]:
        if semantic:
            return search.search_source_semantic(ws, ref, q, limit=min(limit, 50))
        return ingest.search_source(ws, ref, q, limit=limit)

    @router.get("/api/sources/{ref}/text")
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

    @router.get("/api/sources/{ref}/codes")
    def api_source_codes(ref: str) -> dict[str, Any]:
        return coding.source_quote_codes(ws, ref)

    @router.get("/api/reading-list")
    def api_reading_list(collection: str = "") -> dict[str, Any]:
        return reading.reading_list(ws, collection=collection)

    @router.post("/api/sources/{ref}/annotations")
    def api_add_annotation(ref: str, body: AnnotationCreateBody) -> dict[str, Any]:
        return sources.add_annotation(ws, ref, page=body.page, rects=body.rects, text=body.text, color=body.color, note=body.note, block_id=body.block_id, section=body.section, actor="human")

    @router.get("/api/annotations")
    def api_list_annotations() -> list[dict[str, Any]]:
        return sources.list_all_annotations(ws)

    @router.patch("/api/annotations/{ann_id}")
    def api_update_annotation(ann_id: str, body: AnnotationUpdateBody) -> dict[str, Any]:
        return sources.update_annotation(ws, ann_id, color=body.color, note=body.note, actor="human")

    @router.post("/api/annotations/{ann_id}/approve")
    def api_approve_annotation(ann_id: str) -> dict[str, Any]:
        return sources.approve_annotation(ws, ann_id, actor="human")

    @router.delete("/api/annotations/{ann_id}")
    def api_delete_annotation(ann_id: str) -> dict[str, Any]:
        return sources.delete_annotation(ws, ann_id, actor="human")

    @router.get("/api/inbox")
    def api_inbox_list() -> list[dict[str, Any]]:
        return ingest.inbox_list(ws)

    @router.post("/api/inbox/run")
    async def api_inbox_run(body: InboxRunBody | None = None) -> dict[str, Any]:
        b = body or InboxRunBody()
        if b.file_names:
            res = await asyncio.to_thread(ingest.run_inbox_offline, ws, actor="human")
            bus.publish({"t": "inbox"})
            return res

        job = await asyncio.to_thread(runner.start_job, cmd="inbox", model=b.model)
        return {"mode": "agent", "job": job, "id": job["id"], "status": job["status"]}

    @router.post("/api/inbox/{inbox_id}/file")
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

    @router.delete("/api/inbox/{inbox_id}")
    def api_inbox_delete(inbox_id: str) -> dict[str, Any]:
        res = ingest.delete_inbox_item(ws, inbox_id)
        bus.publish({"t": "inbox"})
        return res

    @router.get("/api/collections")
    def api_list_collections() -> list[dict[str, Any]]:
        return sources.list_collections(ws)

    @router.get("/api/collections/{ref}")
    def api_get_collection(ref: str, include_subcollections: bool = True) -> dict[str, Any]:
        return sources.get_collection_detail(ws, ref, include_subcollections=include_subcollections)

    @router.post("/api/collections")
    def api_upsert_collection(body: CollectionBody) -> dict[str, Any]:
        return sources.upsert_collection(ws, body.name, body.description, parent_id=body.parent_id, actor="human")

    @router.post("/api/collections/suggest-new")
    async def api_suggest_new_collections(body: SuggestNewCollectionsBody) -> dict[str, Any]:
        return await asyncio.to_thread(
            runner.suggest_new_collections,
            body.source_ids,
            parent_id=body.parent_id,
            model=body.model,
        )

    @router.post("/api/collections/{ref}/scan-sources")
    async def api_scan_collection_sources(ref: str, body: ScanCollectionSourcesBody | None = None) -> dict[str, Any]:
        b = body or ScanCollectionSourcesBody()
        if b.background:
            return await asyncio.to_thread(
                runner.start_scan_collection_job,
                ref,
                source_ids=b.source_ids,
                model=b.model,
            )
        return await asyncio.to_thread(
            runner.scan_collection_sources,
            ref,
            source_ids=b.source_ids,
            model=b.model,
        )

    @router.patch("/api/collections/{ref}/sources/{source_ref}")
    def api_set_collection_source_reason(ref: str, source_ref: str, body: CollectionSourceReasonBody) -> dict[str, Any]:
        return sources.set_collection_source_reason(ws, ref, source_ref, body.reason, actor="human")

    @router.post("/api/collections/{ref}/proposals/{proposal_id}")
    def api_resolve_collection_proposal(
        ref: str,
        proposal_id: str,
        body: CollectionProposalDecisionBody,
    ) -> dict[str, Any]:
        return proposals.resolve_collection_proposal(
            ws,
            ref,
            proposal_id,
            decision=body.decision,
            actor="human",
        )

    @router.patch("/api/collections/{ref}")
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

    @router.delete("/api/collections/{ref}")
    def api_delete_collection(ref: str) -> dict[str, Any]:
        return sources.delete_collection(ws, ref, actor="human")

    return router

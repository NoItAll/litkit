"""Literature reviews, manuscript dossiers, grading evaluations, and rubrics routes."""
from __future__ import annotations

import asyncio
import tempfile
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Query, Request

from ...export import safe_download_filename
from ...models import StrictModel
from ...services import citations, ingest, reviews
from ..middleware import MAX_PDF_UPLOAD_BYTES, MAX_TEXT_UPLOAD_BYTES, read_limited_body
from ._shared import (
    HumanAppContext,
    ScopeSpec,
    delete_source_and_forget_chats,
    dump_scope,
    maybe_auto_name_source,
)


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


class ReviewCreateBody(StrictModel):
    slug: str
    title: str
    kind: Literal["review", "evaluation"] = "review"
    questions: list[str] = []
    columns: list[dict[str, Any]] | None = None
    appraisal: bool = False
    scope: ScopeSpec | None = None
    manuscript_source_id: str | None = None
    rubric_id: str | None = None


class InclusionBody(StrictModel):
    source_id: str
    decision: Literal["include", "exclude", "maybe"]
    reason: str = ""


class ScreenReviewSourcesBody(StrictModel):
    source_ids: list[str] | None = None
    model: str | None = None
    force: bool = False


class CompareBlindBody(StrictModel):
    model: str | None = None


class EvaluationMetaUpdateBody(StrictModel):
    title: str | None = None
    follows_source_id: str | None = None
    clear_follows: bool = False
    doc_type: Literal["expose", "manuscript", "thesis", "artifacts", "other"] | None = None
    draft_label: str | None = None
    rubric_id: str | None = None
    overall_grade: str | None = None
    overall_comment: str | None = None


class ReviewUpdateBody(EvaluationMetaUpdateBody):
    questions: list[str] | None = None
    criteria: dict[str, Any] | None = None
    columns: list[dict[str, Any]] | None = None
    appraisal: bool | None = None
    scope: ScopeSpec | None = None


class RubricBody(StrictModel):
    slug: str
    title: str
    scale: list[str]
    criteria: list[dict[str, str]]


class RubricMarkBody(StrictModel):
    criterion_key: str
    mark: str = ""
    comment: str = ""


def build_router(ctx: HumanAppContext) -> APIRouter:
    router = APIRouter()
    ws, runner, upload_sem = ctx.ws, ctx.runner, ctx.upload_sem

    def _require_dossier_manuscript(ref: str, *, msg: str = "dossier manuscript not found") -> dict[str, Any]:
        ms = reviews.get_evaluation(ws, ref).get("manuscript")
        if not ms:
            raise LookupError(f"{msg}: {ref}")
        return ms

    async def _run_dossier_upload(
        ref: str,
        request: Request,
        filename: str,
        default_name: str,
        action: Any,
    ) -> dict[str, Any]:
        safe_name = safe_download_filename(filename, default_name)
        limit = MAX_PDF_UPLOAD_BYTES if Path(safe_name).suffix.lower() == ".pdf" else MAX_TEXT_UPLOAD_BYTES
        async with upload_sem:
            data = await read_limited_body(request, limit)

            def _do_attach() -> dict[str, Any]:
                ms = _require_dossier_manuscript(ref)
                with tempfile.TemporaryDirectory() as tmp:
                    p = Path(tmp) / safe_name
                    p.write_bytes(data)
                    return action(ms["id"], p, safe_name)

            return await asyncio.to_thread(_do_attach)

    @router.get("/api/dossiers")
    def api_list_dossiers() -> list[dict[str, Any]]:
        return reviews.list_dossiers(ws)

    @router.post("/api/dossiers")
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

    @router.get("/api/dossiers/{ref}")
    def api_get_dossier(ref: str) -> dict[str, Any]:
        ev = reviews.get_evaluation(ws, ref)
        ms = ev.get("manuscript")
        if ms and ms.get("id"):
            missing_ids: list[str] = []
            if int(ms.get("pages") or 0) > 0 and ms.get("page_labels_json") is None:
                missing_ids.append(str(ms["id"]))
            for att in ev.get("attachments") or []:
                if att.get("id") and int(att.get("pages") or 0) > 0 and att.get("page_labels_json") is None:
                    missing_ids.append(str(att["id"]))
            if missing_ids:
                for sid in missing_ids:
                    ingest.ensure_source_page_labels(ws, sid)
                return reviews.get_evaluation(ws, ref)
        return ev

    @router.delete("/api/dossiers/{ref}")
    def api_delete_dossier(ref: str) -> dict[str, Any]:
        ms = _require_dossier_manuscript(ref, msg="dossier not found")
        return delete_source_and_forget_chats(ws, ms["id"], runner=runner)

    @router.post("/api/dossiers/{ref}/body")
    async def api_upload_dossier_body(
        ref: str,
        request: Request,
        filename: str = Query("manuscript.pdf"),
        auto_meta: bool = Query(True),
        auto_title: bool = Query(False),
    ) -> dict[str, Any]:
        src = await _run_dossier_upload(
            ref,
            request,
            filename,
            "manuscript.pdf",
            lambda ms_id, p, safe_name: ingest.attach_manuscript_body(
                ws, ms_id, p, filename=safe_name, auto_meta=auto_meta, auto_title=auto_title, actor="human"
            ),
        )
        # Enrich any missing bibliographic fields via OpenCode after releasing upload_sem (strictly page-1 verified)
        if auto_meta:
            src = await maybe_auto_name_source(runner, src, keep_title=(not auto_title), force=auto_title)
        return src

    @router.post("/api/dossiers/{ref}/attachments")
    async def api_upload_dossier_attachment(
        ref: str,
        request: Request,
        filename: str = Query("attachment.txt"),
        title: str = Query(""),
        resource_kind: Literal["transcript", "code", "table", "appendix", "data", "other"] = Query("transcript"),
    ) -> dict[str, Any]:
        return await _run_dossier_upload(
            ref,
            request,
            filename,
            "attachment.txt",
            lambda ms_id, p, safe_name: ingest.ingest_manuscript_attachment(
                ws, ms_id, p, title=title, resource_kind=resource_kind, filename=safe_name, actor="human"
            ),
        )

    @router.get("/api/dossiers/{ref}/citations")
    def api_dossier_citations(ref: str) -> dict[str, Any]:
        return citations.list_manuscript_citations(ws, _require_dossier_manuscript(ref)["id"])

    @router.post("/api/dossiers/{ref}/citations/scan")
    def api_scan_dossier_citations(ref: str) -> dict[str, Any]:
        return citations.scan_manuscript_citations(ws, _require_dossier_manuscript(ref)["id"])

    @router.post("/api/dossiers/{ref}/citations/rematch")
    def api_rematch_dossier_citations(ref: str) -> dict[str, Any]:
        return citations.rematch_manuscript_citations(ws, _require_dossier_manuscript(ref)["id"])

    @router.post("/api/dossiers/{ref}/citations/select")
    def api_select_dossier_citations(ref: str, body: CitationSelectBody) -> dict[str, Any]:
        return citations.select_citation_preset(
            ws,
            _require_dossier_manuscript(ref)["id"],
            body.preset,
            count=body.count,
            section=body.section,
            seed=body.seed,
            only_in_library=body.only_in_library,
            unverified_only=body.unverified_only,
        )

    @router.get("/api/reviews")
    def api_list_reviews(kind: str | None = None) -> list[dict[str, Any]]:
        return reviews.list_reviews(ws, kind=kind or None)

    @router.post("/api/reviews")
    def api_create_review(body: ReviewCreateBody) -> dict[str, Any]:
        return reviews.create_review(ws, body.slug, title=body.title, kind=body.kind, questions=body.questions, columns=body.columns, appraisal=body.appraisal, scope=dump_scope(body.scope), manuscript_source_id=body.manuscript_source_id, rubric_id=body.rubric_id, actor="human")

    def _eval_meta_kwargs(body: EvaluationMetaUpdateBody) -> dict[str, Any]:
        return {
            "title": body.title,
            "doc_type": body.doc_type,
            "draft_label": body.draft_label,
            "rubric_id": body.rubric_id,
            "overall_grade": body.overall_grade,
            "overall_comment": body.overall_comment,
        }

    @router.patch("/api/reviews/{ref}")
    def api_update_review(ref: str, body: ReviewUpdateBody) -> dict[str, Any]:
        shared = _eval_meta_kwargs(body)
        has_review_fields = any(
            x is not None for x in (body.questions, body.criteria, body.columns, body.appraisal, body.scope)
        )
        if body.follows_source_id is not None or body.clear_follows:
            updated = reviews.update_evaluation_meta(
                ws,
                ref,
                follows_source_id=body.follows_source_id,
                clear_follows=body.clear_follows,
                actor="human",
                **shared,
            )["evaluation"]
            if not has_review_fields:
                return updated
            return reviews.update_review(
                ws,
                ref,
                questions=body.questions,
                criteria=body.criteria,
                columns=body.columns,
                appraisal=body.appraisal,
                scope=dump_scope(body.scope),
                actor="human",
            )
        return reviews.update_review(
            ws,
            ref,
            questions=body.questions,
            criteria=body.criteria,
            columns=body.columns,
            appraisal=body.appraisal,
            scope=dump_scope(body.scope),
            actor="human",
            **shared,
        )

    @router.delete("/api/reviews/{ref}")
    def api_delete_review(ref: str) -> dict[str, Any]:
        return reviews.delete_review(ws, ref, actor="human")

    @router.get("/api/reviews/{ref}/grid")
    def api_review_grid(ref: str) -> dict[str, Any]:
        return reviews.review_grid(ws, ref, include_abstracts=True)

    @router.post("/api/reviews/{ref}/compare-blind")
    async def api_compare_blind(ref: str, body: CompareBlindBody | None = None) -> dict[str, Any]:
        model = body.model if body is not None else None
        if runner is not None:
            return await asyncio.to_thread(runner.compare_blind_with_llm, ref, model=model)
        diffs = reviews.compare_blind(ws, ref)
        rev = reviews.get_review(ws, ref)
        compared_sources, total_included = reviews.blind_comparison_counts(ws, rev["id"])
        return {
            "diffs": diffs,
            "compared_sources": compared_sources,
            "total_included": total_included,
            "llm_used": False,
            "model": None,
        }

    @router.post("/api/reviews/{ref}/inclusion")
    def api_set_inclusion(ref: str, body: InclusionBody) -> dict[str, Any]:
        return reviews.set_inclusion(ws, ref, body.source_id, body.decision, reason=body.reason, actor="human")

    @router.post("/api/reviews/{ref}/screen-sources")
    async def api_screen_review_sources(ref: str, body: ScreenReviewSourcesBody | None = None) -> dict[str, Any]:
        b = body or ScreenReviewSourcesBody()
        return await asyncio.to_thread(
            runner.screen_review_sources,
            ref,
            source_ids=b.source_ids,
            model=b.model,
            force=b.force,
        )

    @router.patch("/api/evaluations/{ref}")
    def api_update_evaluation_meta(ref: str, body: EvaluationMetaUpdateBody) -> dict[str, Any]:
        return reviews.update_evaluation_meta(
            ws,
            ref,
            follows_source_id=body.follows_source_id,
            clear_follows=body.clear_follows,
            actor="human",
            **_eval_meta_kwargs(body),
        )

    @router.post("/api/evaluations/{ref}/findings")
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

    @router.patch("/api/evaluations/findings/{finding_id}")
    @router.patch("/api/evaluations/findings/{finding_id}/note")
    def api_update_eval_finding_note(finding_id: str, body: EvalFindingNoteBody) -> dict[str, Any]:
        return reviews.update_eval_finding_note(ws, finding_id, body.comment, actor="human")

    @router.delete("/api/evaluations/findings/{finding_id}")
    def api_delete_eval_finding(finding_id: str) -> dict[str, Any]:
        return reviews.delete_eval_finding(ws, finding_id, actor="human")

    @router.post("/api/evaluations/findings/{finding_id}/check")
    def api_check_eval_finding(finding_id: str, body: EvalCheckBody) -> dict[str, Any]:
        return reviews.check_eval_finding(ws, finding_id, body.verdict, comment=body.comment, actor="human")

    @router.post("/api/evaluations/{ref}/rubric-mark")
    def api_set_rubric_mark(ref: str, body: RubricMarkBody) -> dict[str, Any]:
        return reviews.set_rubric_mark(ws, ref, body.criterion_key, body.mark, comment=body.comment, actor="human")

    @router.get("/api/rubrics")
    def api_list_rubrics() -> list[dict[str, Any]]:
        return reviews.list_rubrics(ws)

    @router.post("/api/rubrics")
    def api_upsert_rubric(body: RubricBody) -> dict[str, Any]:
        return reviews.upsert_rubric(ws, body.slug, title=body.title, scale=body.scale, criteria=body.criteria, actor="human")

    @router.delete("/api/rubrics/{ref}")
    def api_delete_rubric(ref: str) -> dict[str, Any]:
        return reviews.delete_rubric(ws, ref, actor="human")

    @router.post("/api/rubrics/seed/{template_key}")
    def api_seed_rubric(template_key: str) -> dict[str, Any]:
        return reviews.seed_rubric_template(ws, template_key, actor="human")

    return router

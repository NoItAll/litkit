"""Knowledge items, quotes, links, comparisons, methods, check queue, and proposals routes."""
from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Query

from ...db import entity_history
from ...models import GradeAssessment, StrictModel
from ...services import checking, comparisons, ingest, knowledge, methods, proposals, synthesis
from ._shared import QUOTE_SELECT_SQL, CheckVerdictBody, HumanAppContext, hydrate_quote


class CompareCandidateBody(StrictModel):
    ref: str


class CompareCapabilityBody(StrictModel):
    type: str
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
    claim_type: str = ""
    synthesized: bool | None = None
    expected_answer: str = ""
    review_id: str | None = None
    review_col: str = ""
    project_id: str | None = None
    grade: GradeAssessment | None = None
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
    claim_type: str | None = None
    synthesized: bool | None = None
    expected_answer: str | None = None
    free_text: str | None = None
    grade: dict[str, Any] | None = None
    clear_grade: bool = False
    quote_ids: list[str] | None = None


class PaperLinksBody(StrictModel):
    paper_rq_ids: list[str]


class LinkBody(StrictModel):
    src_item_id: str
    rel: Literal["supports", "contests", "answers", "about"]
    dst_item_id: str


class LinkReverseBody(StrictModel):
    src_item_id: str
    dst_item_id: str


class ProposalAcceptBody(StrictModel):
    collections: list[str] | None = None


class VizCopyBody(StrictModel):
    slug: str | None = None


def build_router(ctx: HumanAppContext) -> APIRouter:
    router = APIRouter()
    ws = ctx.ws

    @router.get("/api/check/queue")
    def api_check_queue() -> dict[str, Any]:
        return checking.check_queue(ws)

    @router.get("/api/check/sample")
    def api_check_sample() -> list[str]:
        return checking.check_sample(ws)

    @router.get("/api/quotes")
    def api_list_quotes(source_id: str | None = None) -> list[dict[str, Any]]:
        if source_id:
            ingest.ensure_source_page_labels(ws, source_id)
            rows = ws.db.conn.execute(
                f"{QUOTE_SELECT_SQL} WHERE q.source_id = ? ORDER BY q.page, q.created_at",
                (source_id,),
            ).fetchall()
        else:
            ingest.ensure_workspace_pdf_page_labels(ws)
            rows = ws.db.conn.execute(f"{QUOTE_SELECT_SQL} ORDER BY q.page, q.created_at").fetchall()
        return [hydrate_quote(r) for r in rows]

    @router.get("/api/quotes/{quote_id}")
    def api_get_quote(quote_id: str) -> dict[str, Any]:
        qmeta = ws.db.conn.execute("SELECT source_id FROM quotes WHERE id = ?", (quote_id,)).fetchone()
        if qmeta is not None and qmeta["source_id"]:
            ingest.ensure_source_page_labels(ws, qmeta["source_id"])
        row = ws.db.conn.execute(f"{QUOTE_SELECT_SQL} WHERE q.id = ?", (quote_id,)).fetchone()
        if row is None:
            raise LookupError(f"quote not found: {quote_id}")
        return hydrate_quote(row)

    @router.post("/api/quotes")
    def api_add_quote(body: QuoteCreateBody) -> dict[str, Any]:
        return knowledge.add_quote(ws, body.source_id, body.text, locator_type=body.locator_type, locator=body.locator, page=body.page, lines=body.lines, speaker=body.speaker, label=body.label, note=body.note, verify_verbatim=body.verify_verbatim, actor="human")

    @router.post("/api/quotes/{quote_id}/check")
    def api_check_quote(quote_id: str, body: CheckVerdictBody) -> dict[str, Any]:
        updated = knowledge.check_quote(ws, quote_id, body.verdict, note=body.note, expected_sig=body.expected_sig, actor="human")
        if updated.get("source_id"):
            ingest.ensure_source_page_labels(ws, updated["source_id"])
        row = ws.db.conn.execute(f"{QUOTE_SELECT_SQL} WHERE q.id = ?", (quote_id,)).fetchone()
        return hydrate_quote(row if row is not None else updated)

    @router.get("/api/comparisons/{rq_id}")
    def api_comparison(rq_id: str) -> dict[str, Any]:
        return comparisons.get_comparison(ws, rq_id)

    @router.post("/api/comparisons/{rq_id}/candidates")
    def api_compare_candidate(rq_id: str, body: CompareCandidateBody) -> dict[str, Any]:
        return comparisons.add_candidate(ws, rq_id, body.ref)

    @router.post("/api/comparisons/{rq_id}/capabilities")
    def api_compare_capability(rq_id: str, body: CompareCapabilityBody) -> dict[str, Any]:
        return comparisons.add_capability(ws, rq_id, body.type, body.name, body.description)

    @router.patch("/api/comparisons/capabilities/{column_id}")
    def api_update_capability(column_id: str, body: CompareCapabilityUpdateBody) -> dict[str, Any]:
        return comparisons.update_capability(ws, column_id, body.model_dump(exclude_none=True))

    @router.delete("/api/comparisons/entries/{entry_id}")
    def api_compare_remove(entry_id: str) -> dict[str, Any]:
        return comparisons.remove(ws, entry_id)

    @router.put("/api/comparisons/cells/{row_id}/{column_id}")
    def api_compare_cell(row_id: str, column_id: str, body: CompareCellBody) -> dict[str, Any]:
        return comparisons.set_cell(ws, row_id, column_id, body.value, note=body.note, evidence=[e.model_dump() for e in body.evidence])

    @router.delete("/api/comparisons/cells/{row_id}/{column_id}")
    def api_compare_clear(row_id: str, column_id: str) -> dict[str, Any]:
        return comparisons.clear_cell(ws, row_id, column_id)

    @router.post("/api/comparisons/cells/{row_id}/{column_id}/check")
    def api_compare_check(row_id: str, column_id: str, body: CompareCheckBody) -> dict[str, Any]:
        return comparisons.check_cell(ws, row_id, column_id, body.verdict, note=body.note)

    @router.get("/api/methods")
    def api_methods(source_id: str | None = None) -> list[dict[str, Any]]:
        return methods.list_methods(ws, source_id=source_id)

    @router.post("/api/methods")
    def api_add_method(body: MethodCreateBody) -> dict[str, Any]:
        return methods.add_method(ws, body.source_id, body.quote_id, body.name)

    @router.put("/api/methods/{method_id}")
    def api_update_method(method_id: str, body: MethodUpdateBody) -> dict[str, Any]:
        return methods.update_method(ws, method_id, body.model_dump())

    @router.post("/api/methods/{method_id}/merge")
    def api_merge_method(method_id: str, body: MethodMergeBody) -> dict[str, Any]:
        return methods.merge_methods(ws, method_id, body.into)

    @router.delete("/api/methods/{method_id}")
    def api_delete_method(method_id: str) -> dict[str, Any]:
        return methods.delete_method(ws, method_id)

    @router.delete("/api/methods/{method_id}/passages/{quote_id}")
    def api_remove_method_passage(method_id: str, quote_id: str) -> dict[str, Any]:
        return methods.remove_passage(ws, method_id, quote_id)

    @router.get("/api/knowledge/items")
    def api_list_items(
        kind: str | None = None,
        claim_type: str | None = None,
        synthesized: bool | None = None,
        source_id: str | None = None,
        project_id: str | None = None,
        owner: Literal["human", "agent"] | None = None,
        active_only: bool = False,
    ) -> list[dict[str, Any]]:
        return knowledge.list_items(ws, kind=kind, claim_type=claim_type, synthesized=synthesized, source_id=source_id, project_id=project_id, owner=owner, active_only=active_only)

    @router.get("/api/knowledge/items/{item_id}")
    def api_get_item(item_id: str) -> dict[str, Any]:
        return knowledge.get_item(ws, item_id)

    @router.post("/api/knowledge/items")
    def api_create_item(body: ItemCreateBody) -> dict[str, Any]:
        return knowledge.create_item(ws, kind=body.kind, statement=body.statement, source_id=body.source_id, quote_ids=body.quote_ids, stance=body.stance, design=body.design, sample_n=body.sample_n, scope_text=body.scope_text, method=body.method, predicts=body.predicts, model_type=body.model_type, claim_type=body.claim_type, synthesized=body.synthesized, expected_answer=body.expected_answer, review_id=body.review_id, review_col=body.review_col, project_id=body.project_id, grade=body.grade, supports=body.supports, contests=body.contests, answers=body.answers, paper_rq_ids=body.paper_rq_ids or None, from_note_id=body.from_note_id, from_text=body.from_text or "", actor="human")

    @router.patch("/api/knowledge/items/{item_id}")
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

    @router.post("/api/knowledge/items/{item_id}/check")
    def api_check_item(item_id: str, body: ItemVerdictBody) -> dict[str, Any]:
        return knowledge.check_item(ws, item_id, body.verdict, note=body.note, settle_objections=body.settle_objections, expected_sig=body.expected_sig, actor="human")

    @router.put("/api/knowledge/items/{item_id}/type")
    def api_set_model_type(item_id: str, body: ModelTypeBody) -> dict[str, Any]:
        return knowledge.set_model_type(ws, item_id, body.model_type)

    @router.put("/api/knowledge/items/{item_id}/paper-questions")
    def api_set_paper_links(item_id: str, body: PaperLinksBody) -> dict[str, Any]:
        return knowledge.set_paper_links(ws, item_id, body.paper_rq_ids, actor="human")

    @router.post("/api/knowledge/items/{item_id}/retract")
    def api_retract_item(item_id: str, body: RetractBody) -> dict[str, Any]:
        return knowledge.retract_item(ws, item_id, body.reason, retracted=body.retracted, actor="human")

    @router.delete("/api/knowledge/items/{item_id}")
    def api_drop_item(item_id: str) -> dict[str, Any]:
        return knowledge.drop_item(ws, item_id, actor="human")

    @router.post("/api/knowledge/links")
    def api_link_items(body: LinkBody) -> dict[str, Any]:
        return knowledge.link_items(ws, body.src_item_id, body.rel, body.dst_item_id, actor="human")

    @router.delete("/api/knowledge/links")
    def api_unlink_items(src_item_id: str, rel: Literal["supports", "contests", "answers", "about"], dst_item_id: str) -> dict[str, Any]:
        knowledge.unlink_items(ws, src_item_id, rel, dst_item_id, actor="human")
        return {"deleted": True}

    @router.get("/api/knowledge/links/reversed")
    def api_reversed_links() -> list[dict[str, Any]]:
        return knowledge.reversed_links(ws)

    @router.post("/api/knowledge/links/reverse")
    def api_reverse_link(body: LinkReverseBody) -> dict[str, Any]:
        return knowledge.reverse_link(ws, body.src_item_id, body.dst_item_id, actor="human")

    @router.get("/api/knowledge/items/{item_id}/impact")
    def api_impact(item_id: str) -> dict[str, Any]:
        return knowledge.impact_graph(ws, item_id)

    @router.get("/api/knowledge/map")
    def api_evidence_map(root: str, expand: list[str] = Query([])) -> dict[str, Any]:
        return synthesis.evidence_map(ws, root, expand=expand)

    @router.get("/api/knowledge/items/{item_id}/history")
    def api_item_history(item_id: str) -> list[dict[str, Any]]:
        return entity_history(ws.db, "items", item_id)

    @router.get("/api/proposals")
    def api_list_proposals(status: str | None = "open", kind: str | None = None) -> list[dict[str, Any]]:
        return proposals.list_proposals(ws, status=status, kind=kind)

    @router.post("/api/proposals/{proposal_id}/accept")
    def api_accept_proposal(proposal_id: str, body: ProposalAcceptBody | None = None) -> dict[str, Any]:
        overrides = {"collections": body.collections} if (body is not None and body.collections is not None) else None
        return proposals.accept_proposal(ws, proposal_id, overrides=overrides, actor="human")

    @router.post("/api/proposals/{proposal_id}/dismiss")
    def api_dismiss_proposal(proposal_id: str) -> dict[str, Any]:
        return proposals.dismiss_proposal(ws, proposal_id, actor="human")

    @router.get("/api/proposals/{proposal_id}/preview")
    def api_preview_proposal(proposal_id: str) -> dict[str, Any]:
        return proposals.preview_viz_proposal(ws, proposal_id)

    @router.post("/api/proposals/{proposal_id}/apply-copy")
    def api_apply_proposal_copy(proposal_id: str, body: VizCopyBody | None = None) -> dict[str, Any]:
        return proposals.apply_viz_proposal_as_copy(
            ws,
            proposal_id,
            slug=body.slug if body is not None else None,
            actor="human",
        )

    return router

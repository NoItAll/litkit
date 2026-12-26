"""Qualitative coding (codebooks, nodes, and assignments) routes."""
from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Query

from ...models import StrictModel
from ...services import coding
from ._shared import CheckVerdictBody, HumanAppContext, ScopeSpec, dump_scope


class CodebookCreateBody(StrictModel):
    title: str
    slug: str | None = None
    description: str = ""
    scope: ScopeSpec | None = None


class CodebookUpdateBody(StrictModel):
    title: str | None = None
    description: str | None = None
    scope: ScopeSpec | None = None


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


def build_router(ctx: HumanAppContext) -> APIRouter:
    router = APIRouter()
    ws = ctx.ws

    @router.get("/api/codebooks")
    def api_list_codebooks() -> list[dict[str, Any]]:
        return coding.list_codebooks(ws)

    @router.post("/api/codebooks")
    def api_create_codebook(body: CodebookCreateBody) -> dict[str, Any]:
        return coding.create_codebook(ws, body.title, slug=body.slug, description=body.description, scope=dump_scope(body.scope), actor="human")

    @router.get("/api/codebooks/{ref}")
    def api_get_codebook(ref: str, source_id: str | None = None, include_rejected: bool = True) -> dict[str, Any]:
        return coding.get_codebook(ws, ref, source_id=source_id, include_rejected=include_rejected)

    @router.patch("/api/codebooks/{ref}")
    def api_update_codebook(ref: str, body: CodebookUpdateBody) -> dict[str, Any]:
        return coding.update_codebook(ws, ref, title=body.title, description=body.description, scope=dump_scope(body.scope), actor="human")

    @router.delete("/api/codebooks/{ref}")
    def api_delete_codebook(ref: str) -> dict[str, Any]:
        return coding.delete_codebook(ws, ref, actor="human")

    @router.post("/api/codebooks/{ref}/nodes")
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

    @router.patch("/api/codebooks/{ref}/nodes/{code_id}")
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

    @router.post("/api/codebooks/{ref}/nodes/{code_id}/check")
    def api_check_code_node(ref: str, code_id: str, body: CheckVerdictBody) -> dict[str, Any]:
        cb = coding.get_codebook(ws, ref)
        return coding.check_code_node(ws, code_id, body.verdict, note=body.note, codebook_id=cb["id"], actor="human")

    @router.post("/api/codebooks/{ref}/nodes/{code_id}/merge")
    def api_merge_code_nodes(ref: str, code_id: str, body: CodeNodeMergeBody) -> dict[str, Any]:
        cb = coding.get_codebook(ws, ref)
        return coding.merge_code_nodes(ws, body.source_ids, code_id, codebook_id=cb["id"], actor="human")

    @router.delete("/api/codebooks/{ref}/nodes/{code_id}")
    def api_delete_code_node(ref: str, code_id: str) -> dict[str, Any]:
        cb = coding.get_codebook(ws, ref)
        return coding.delete_code_node(ws, code_id, codebook_id=cb["id"], actor="human")

    @router.post("/api/codebooks/{ref}/assignments")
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

    @router.post("/api/codebooks/{ref}/assignments/move")
    def api_move_assignment(ref: str, body: CodeAssignmentMoveBody) -> dict[str, Any]:
        cb = coding.get_codebook(ws, ref)
        return coding.move_assignment(ws, body.from_code_id, body.quote_id, body.to_code_id, note=body.note, codebook_id=cb["id"], actor="human")

    @router.post("/api/codebooks/{ref}/assignments/check")
    def api_check_assignments(ref: str, body: CodeAssignmentCheckBody) -> list[dict[str, Any]]:
        cb = coding.get_codebook(ws, ref)
        return coding.check_assignments(ws, [(it.code_id, it.quote_id) for it in body.items], body.verdict, note=body.note, codebook_id=cb["id"], actor="human")

    @router.delete("/api/codebooks/{ref}/assignments")
    def api_unassign_code(ref: str, code_id: str = Query(...), quote_id: str = Query(...)) -> dict[str, Any]:
        cb = coding.get_codebook(ws, ref)
        return coding.unassign_code(ws, code_id, quote_id, codebook_id=cb["id"], actor="human")

    return router

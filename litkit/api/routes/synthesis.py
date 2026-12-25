"""Synthesis routes: clusters, paper maps, RQ tracking, open questions, and visualizations."""
from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter

from ...models import StrictModel
from ...services import synthesis
from ._shared import HumanAppContext, ScopeSpec, dump_scope


class VizRenameBody(StrictModel):
    title: str


class ClusterCreateBody(StrictModel):
    slug: str
    title: str = ""
    kind: Literal["claims", "quotes", "rqs"] = "claims"
    groups_count: int = 4
    scope: ScopeSpec | None = None


class ClusterRenameBody(StrictModel):
    title: str


class ClusterEditBody(StrictModel):
    op: Literal["rename_group", "add_group", "merge_groups", "move_item", "drop_group"]
    payload: dict[str, Any] = {}


class PaperMapCreateBody(StrictModel):
    slug: str
    title: str
    x_neg: str
    x_pos: str
    y_neg: str
    y_pos: str
    scope: ScopeSpec | None = None


class PaperMapRenameBody(StrictModel):
    title: str


def build_router(ctx: HumanAppContext) -> APIRouter:
    router = APIRouter()
    ws = ctx.ws

    @router.get("/api/synthesis/clusters")
    def api_list_clusters() -> list[dict[str, Any]]:
        return [dict(r) for r in ws.db.conn.execute("SELECT * FROM clusters ORDER BY updated_at DESC").fetchall()]

    @router.post("/api/synthesis/clusters")
    def api_create_cluster(body: ClusterCreateBody) -> dict[str, Any]:
        return synthesis.build_cluster(ws, body.slug, title=body.title, kind=body.kind, groups_count=body.groups_count, scope=dump_scope(body.scope), actor="human")

    @router.get("/api/clusters/{ref}")
    def api_get_cluster(ref: str) -> dict[str, Any]:
        return synthesis.get_cluster(ws, ref)

    @router.patch("/api/clusters/{ref}")
    def api_rename_cluster(ref: str, body: ClusterRenameBody) -> dict[str, Any]:
        return synthesis.rename_cluster(ws, ref, body.title, actor="human")

    @router.delete("/api/clusters/{ref}")
    def api_delete_cluster(ref: str) -> dict[str, Any]:
        return synthesis.delete_cluster(ws, ref, actor="human")

    @router.post("/api/clusters/{ref}/edit")
    def api_edit_cluster(ref: str, body: ClusterEditBody) -> dict[str, Any]:
        return synthesis.edit_cluster(ws, ref, body.op, body.payload, actor="human")

    @router.get("/api/synthesis/paper-maps")
    def api_list_paper_maps() -> list[dict[str, Any]]:
        return [dict(r) for r in ws.db.conn.execute("SELECT * FROM paper_maps ORDER BY updated_at DESC").fetchall()]

    @router.post("/api/synthesis/paper-maps")
    def api_create_paper_map(body: PaperMapCreateBody) -> dict[str, Any]:
        return synthesis.save_paper_map(ws, body.slug, title=body.title, x_neg=body.x_neg, x_pos=body.x_pos, y_neg=body.y_neg, y_pos=body.y_pos, scope=dump_scope(body.scope), actor="human")

    @router.patch("/api/synthesis/paper-maps/{ref}")
    def api_rename_paper_map(ref: str, body: PaperMapRenameBody) -> dict[str, Any]:
        return synthesis.rename_paper_map(ws, ref, body.title, actor="human")

    @router.delete("/api/synthesis/paper-maps/{ref}")
    def api_delete_paper_map(ref: str) -> dict[str, Any]:
        return synthesis.delete_paper_map(ws, ref, actor="human")

    @router.get("/api/synthesis/paper-maps/{slug}/project")
    def api_project_paper_map(slug: str) -> dict[str, Any]:
        return synthesis.project_paper_map(ws, slug)

    @router.get("/api/synthesis/rq-tracking")
    def api_rq_tracking() -> dict[str, Any]:
        return synthesis.rq_tracking_summary(ws)

    @router.get("/api/synthesis/questions")
    def api_open_questions() -> list[dict[str, Any]]:
        return synthesis.open_questions(ws)

    @router.get("/api/synthesis/viz")
    def api_list_viz() -> list[dict[str, Any]]:
        return [dict(r) for r in ws.db.conn.execute("SELECT * FROM visualizations ORDER BY updated_at DESC").fetchall()]

    @router.get("/api/synthesis/viz/{slug}")
    def api_render_viz(slug: str) -> dict[str, Any]:
        return synthesis.render_viz(ws, slug, fmt="layout")

    @router.patch("/api/synthesis/viz/{slug}")
    def api_rename_viz(slug: str, body: VizRenameBody) -> dict[str, Any]:
        return synthesis.rename_viz(ws, slug, body.title)

    @router.post("/api/synthesis/viz/{slug}/approve")
    def api_approve_viz(slug: str) -> dict[str, Any]:
        return synthesis.approve_viz(ws, slug)

    @router.delete("/api/synthesis/viz/{slug}")
    def api_delete_viz(slug: str) -> dict[str, Any]:
        synthesis.delete_viz(ws, slug)
        return {"deleted": True}

    return router

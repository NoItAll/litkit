"""Synthesis routes: dendrogram clusters, RQ tracking, open questions, and visualizations."""
from __future__ import annotations

import asyncio
from typing import Any, Literal

from fastapi import APIRouter

from ...models import StrictModel
from ...services import synthesis
from ..runner.helpers import offline_suggest_cluster_grouping, offline_suggest_cluster_merge
from ._shared import HumanAppContext, ScopeSpec, dump_scope


class VizRenameBody(StrictModel):
    title: str


class ClusterPreviewSeedsBody(StrictModel):
    item_type: str = "finding"
    scope: ScopeSpec | None = None


class ClusterBuildBody(StrictModel):
    slug: str
    title: str = ""
    kind: Literal["claims", "quotes", "rqs"] = "claims"
    item_type: str | None = None
    mode: Literal["blank", "auto"] = "auto"
    seed_ids: list[str] | None = None
    groups_count: int = 5
    scope: ScopeSpec | None = None


ClusterCreateBody = ClusterBuildBody


class ClusterRenameBody(StrictModel):
    title: str


class ClusterEditBody(StrictModel):
    op: Literal[
        "rename_group",
        "add_group",
        "merge_groups",
        "move_item",
        "drop_group",
        "create_node",
        "rename_node",
        "approve_node",
        "dissolve_node",
        "merge_nodes",
        "reparent_node",
        "drop_item",
        "restore_item",
        "apply_suggestions",
        "sync_seeds",
    ]
    payload: dict[str, Any] = {}


class ClusterSuggestMergeBody(StrictModel):
    node_ids: list[str] | None = None
    item_ids: list[str] | None = None
    prompt: str = ""
    previous_groups: list[dict[str, Any]] | None = None
    model: str | None = None


class ClusterSuggestGroupBody(StrictModel):
    item_ids: list[str] | None = None
    prompt: str = ""
    previous_groups: list[dict[str, Any]] | None = None
    model: str | None = None


def build_router(ctx: HumanAppContext) -> APIRouter:
    router = APIRouter()
    ws, runner = ctx.ws, ctx.runner

    @router.get("/api/synthesis/clusters")
    def api_list_clusters() -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for r in ws.db.conn.execute("SELECT * FROM clusters ORDER BY updated_at DESC").fetchall():
            d = dict(r)
            if not d.get("item_type"):
                d["item_type"] = d.get("kind") or "claims"
            out.append(d)
        return out

    @router.post("/api/synthesis/clusters/preview-seeds")
    def api_preview_cluster_seeds(body: ClusterPreviewSeedsBody) -> dict[str, Any]:
        items = synthesis.resolve_cluster_seeds(ws, body.item_type, scope=dump_scope(body.scope))
        return {"count": len(items), "items": items}

    @router.post("/api/synthesis/clusters")
    def api_create_cluster(body: ClusterBuildBody) -> dict[str, Any]:
        gc = body.groups_count if "groups_count" in body.model_fields_set else None
        return synthesis.build_cluster(
            ws,
            body.slug,
            title=body.title,
            kind=body.kind,
            item_type=body.item_type,
            mode=body.mode,
            seed_ids=body.seed_ids,
            groups_count=gc,
            scope=dump_scope(body.scope),
            actor="human",
        )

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

    @router.post("/api/clusters/{ref}/suggest-merge")
    async def api_suggest_cluster_merge(ref: str, body: ClusterSuggestMergeBody | None = None) -> dict[str, Any]:
        b = body or ClusterSuggestMergeBody()
        if runner is None:
            return await asyncio.to_thread(offline_suggest_cluster_merge, ws, ref, node_ids=b.node_ids, item_ids=b.item_ids)
        return await asyncio.to_thread(
            runner.suggest_cluster_merge, ref, node_ids=b.node_ids, item_ids=b.item_ids,
            prompt=b.prompt, previous_groups=b.previous_groups, model=b.model,
        )

    @router.post("/api/clusters/{ref}/suggest-group")
    async def api_suggest_cluster_group(ref: str, body: ClusterSuggestGroupBody | None = None) -> dict[str, Any]:
        b = body or ClusterSuggestGroupBody()
        if runner is None:
            return await asyncio.to_thread(offline_suggest_cluster_grouping, ws, ref, item_ids=b.item_ids)
        return await asyncio.to_thread(
            runner.suggest_cluster_grouping, ref, item_ids=b.item_ids,
            prompt=b.prompt, previous_groups=b.previous_groups, model=b.model,
        )

    @router.get("/api/synthesis/rq-tracking")
    def api_rq_tracking() -> dict[str, Any]:
        return synthesis.rq_tracking_summary(ws)

    @router.get("/api/synthesis/questions")
    def api_open_questions() -> list[dict[str, Any]]:
        return synthesis.open_questions(ws)

    @router.get("/api/synthesis/viz")
    def api_list_viz(
        scope: Literal["research", "grading"] = "research",
        source_id: str | None = None,
    ) -> list[dict[str, Any]]:
        clauses = ["scope = ?"]
        params: list[Any] = [scope]
        if source_id:
            if scope == "grading":
                dids = sorted(synthesis.viz_dossier_ids(ws.db.conn, source_id))
                if not dids:
                    return []
                ph = ", ".join("?" for _ in dids)
                clauses.append(f"source_id IN ({ph})")
                params.extend(dids)
            else:
                clauses.append("source_id = ?")
                params.append(source_id)
        return [
            dict(r)
            for r in ws.db.conn.execute(
                f"SELECT * FROM visualizations WHERE {' AND '.join(clauses)} ORDER BY updated_at DESC",
                params,
            ).fetchall()
        ]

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

"""Synthesis services: dendrogram clusters, RQ tracking, open questions, visualizations, and evidence maps."""
from __future__ import annotations

import json
import re
from collections import deque
from collections.abc import Callable
from typing import Any, Literal

import networkx as nx

from .. import viz_engine, viz_export, viz_spec
from ..db import AuthorityError, JSON_EACH_SQL, json_id_array, require_non_manuscript, promote_record_to_human, require_write_permission
from ..models import Actor, forbid_user_keys, new_provenance, now_iso, short_id
from ._common import truncate_label
from .clusters import (
    BUILTIN_CLUSTER_ITEM_TYPES,
    LEGACY_CLUSTER_KINDS,
    MAX_CLUSTER_ENTRIES,
    _DERIVED_ITEM_KINDS,
    _clusters_has_item_type,
    _collect_subtree_items,
    _effective_item_claim_type,
    _entry_vectors,
    _find_root_node,
    _has_ancestor_descendant_pair,
    _hydrate_cluster_entries,
    _next_node_id,
    _normalize_dendrogram,
    _normalize_item_type,
    _recompute_levels,
    _scoped_item_closure,
    _sync_groups_from_tree,
    _ungrouped_ids,
    _would_create_cycle,
    build_cluster,
    delete_cluster,
    edit_cluster,
    find_cluster_group,
    get_cluster,
    rename_cluster,
    resolve_cluster_seeds,
)
from .knowledge import list_items
from .references import parse_wikilink_prefix
from .sources import format_page_ref, get_source, resolve_source_page_labels
from .workspace import Workspace, dump_json, valid_slug


def rq_tracking_summary(ws: Workspace) -> dict[str, Any]:
    """Two-mode RQ tracking: Mode (a) vault rq- coverage vs Mode (b) papers' own RQs."""
    rqs = list_items(ws, kind="question", active_only=True)
    cov_rows = [dict(r) for r in ws.db.conn.execute("SELECT * FROM source_rq_coverage WHERE check_state != 'rejected' ORDER BY source_id, rq_id").fetchall()]
    paper_rqs = [dict(r) for r in ws.db.conn.execute(
        "SELECT pq.*, q.text AS quote_text, q.page AS quote_page FROM source_paper_rqs pq LEFT JOIN quotes q ON q.id = pq.quote_id WHERE pq.check_state != 'rejected' ORDER BY pq.source_id, pq.created_at, pq.id"
    ).fetchall()]
    ans_rows = [dict(r) for r in ws.db.conn.execute(
        "SELECT r.src_item_id, r.dst_item_id FROM item_relations r "
        "JOIN items i ON i.id = r.src_item_id "
        "WHERE r.rel = 'answers' AND i.retracted = 0 AND i.check_state != 'rejected' "
        "ORDER BY r.dst_item_id, r.src_item_id"
    ).fetchall()]
    by_rq_ans: dict[str, list[str]] = {}
    for a in ans_rows:
        by_rq_ans.setdefault(a["dst_item_id"], []).append(a["src_item_id"])
    by_rq_cov: dict[str, list[dict[str, Any]]] = {}
    quotes = {r["id"]: dict(r) for r in ws.db.conn.execute("SELECT id, source_id, text, page, lines_json, locator, speaker, owner FROM quotes").fetchall()}
    for c in cov_rows:
        c["passages"] = [quotes[q] for q in json.loads(c.pop("quote_ids_json")) if q in quotes]
        by_rq_cov.setdefault(c["rq_id"], []).append(c)
    mode_a = [
        {"rq": rq, "answering_items": by_rq_ans.get(rq["id"], []), "paper_coverage": by_rq_cov.get(rq["id"], [])}
        for rq in rqs
    ]
    return {"mode_a_vault_rqs": mode_a, "mode_b_paper_rqs": paper_rqs}


def open_questions(ws: Workspace) -> list[dict[str, Any]]:
    """Aggregate open questions across human RQs, agent-proposed RQs, contested pairs, and future-work items/quotes."""
    dismissed = {r["target_id"] for r in ws.db.conn.execute("SELECT target_id FROM dismissals WHERE kind = 'question'").fetchall()}
    all_active_items = {it["id"]: it for it in list_items(ws, active_only=True)}

    def _backing_source_ids(it: dict[str, Any]) -> list[str]:
        sids: list[str] = []
        seen_items: set[str] = set()
        stack = [it["id"]]
        while stack:
            cur_id = stack.pop()
            if cur_id in seen_items:
                continue
            seen_items.add(cur_id)
            cur = all_active_items.get(cur_id)
            if cur is None:
                continue
            if cur.get("source_id") and cur["source_id"] not in sids:
                sids.append(str(cur["source_id"]))
            for q in cur.get("quotes") or ():
                if q.get("source_id") and q["source_id"] not in sids:
                    sids.append(str(q["source_id"]))
            for rel in cur.get("relations") or ():
                if rel.get("rel") in ("supports", "contests") and rel.get("dst_item_id") in all_active_items:
                    stack.append(str(rel["dst_item_id"]))
        return sids

    out: list[dict[str, Any]] = []
    for rq in all_active_items.values():
        if rq["kind"] != "question":
            continue
        entry: dict[str, Any] = {
            "id": rq["id"],
            "type": "yours" if rq["owner"] == "human" else "proposed",
            "owner": rq["owner"],
            "text": rq["statement"],
            "synthesized": bool(rq.get("synthesized")),
        }
        if rq.get("source_id"):
            entry["source_id"] = rq["source_id"]
        else:
            b_sids = _backing_source_ids(rq)
            if b_sids:
                entry["source_ids"] = b_sids
        if rq.get("quote_ids"):
            entry["quote_id"] = rq["quote_ids"][0]
        out.append(entry)
    # Contested pairs
    contested = ws.db.conn.execute(
        "SELECT r.src_item_id, r.dst_item_id, a.statement AS src_stmt, b.statement AS dst_stmt, "
        "a.source_id AS a_source_id, b.source_id AS b_source_id "
        "FROM item_relations r JOIN items a ON a.id = r.src_item_id JOIN items b ON b.id = r.dst_item_id "
        "WHERE r.rel = 'contests' AND a.retracted = 0 AND a.check_state != 'rejected' "
        "AND b.retracted = 0 AND b.check_state != 'rejected'"
    ).fetchall()
    for c in contested:
        qid = short_id("oq-dis", (c["src_item_id"], c["dst_item_id"]), length=8)
        if qid not in dismissed:
            out.append({
                "id": qid,
                "type": "disagreement",
                "owner": "agent",
                "text": f"{c['src_item_id']} contests {c['dst_item_id']}: {c['src_stmt']} vs {c['dst_stmt']}",
                "source_ids": [sid for sid in dict.fromkeys((c["a_source_id"], c["b_source_id"])) if sid],
            })
    # Future-work knowledge items (e.g. synthesized future work)
    fw_items = [it for it in all_active_items.values() if str(it.get("claim_type") or "") == "future-work"]
    fw_item_quote_ids = {qid for it in fw_items for qid in (it.get("quote_ids") or ())}
    # Future-work quotes (skip quotes already wrapped by an active future-work knowledge item)
    for q in ws.db.conn.execute(
        "SELECT q.id, q.source_id, q.text, q.owner FROM quotes q "
        "JOIN sources s ON s.id = q.source_id "
        "WHERE s.kind != 'manuscript' AND LOWER(TRIM(q.label)) = 'future-work' AND q.check_state != 'rejected'"
    ).fetchall():
        if q["id"] in fw_item_quote_ids:
            continue
        qid = short_id("oq-fw", q["id"], length=8)
        if qid not in dismissed:
            out.append({"id": qid, "type": "future_work", "owner": q["owner"], "text": q["text"], "quote_id": q["id"], "source_id": q["source_id"]})
    for fw_it in fw_items:
        if fw_it["id"] in dismissed:
            continue
        fw_entry: dict[str, Any] = {
            "id": fw_it["id"],
            "item_id": fw_it["id"],
            "type": "future_work",
            "owner": fw_it["owner"],
            "text": fw_it["statement"],
            "synthesized": bool(fw_it.get("synthesized") or fw_it["kind"] == "synthesized"),
        }
        if fw_it.get("source_id"):
            fw_entry["source_id"] = fw_it["source_id"]
        else:
            b_sids = _backing_source_ids(fw_it)
            if b_sids:
                fw_entry["source_ids"] = b_sids
        if fw_it.get("quote_ids"):
            fw_entry["quote_id"] = fw_it["quote_ids"][0]
        out.append(fw_entry)
    # Sparse clusters (groups with <= 1 item)
    for cl in ws.db.conn.execute("SELECT id, slug, groups_json FROM clusters").fetchall():
        for g in json.loads(cl["groups_json"] or "[]"):
            items_in = [i for lbl in (g.get("labels") or []) for i in (lbl.get("items") or [])]
            if len(items_in) <= 1:
                qid = short_id("oq-cl", (cl["id"], g.get("name", "")), length=8)
                if qid not in dismissed:
                    out.append({"id": qid, "type": "sparse_cluster", "owner": "agent", "text": f"Sparse cluster group `{g.get('name')}` in `{cl['slug']}` ({len(items_in)} item)"})
    # Unanswered vault RQs (Ask gaps: active questions with 0 active answering items)
    ans_rqs = {
        r["dst_item_id"]
        for r in ws.db.conn.execute(
            "SELECT r.dst_item_id FROM item_relations r "
            "JOIN items i ON i.id = r.src_item_id "
            "WHERE r.rel = 'answers' AND i.retracted = 0 AND i.check_state != 'rejected'"
        ).fetchall()
    }
    for rq in list_items(ws, kind="question", active_only=True):
        if rq["id"] not in ans_rqs:
            qid = short_id("oq-gap", rq["id"], length=8)
            if qid not in dismissed:
                out.append({"id": qid, "type": "unanswered_rq", "owner": rq["owner"], "text": f"No answering synthesis/finding yet for `{rq['id']}`: {rq['statement']}"})
    return out


def viz_diff_summary(
    old_spec: dict[str, Any],
    new_spec: dict[str, Any],
    *,
    old_title: str = "",
    new_title: str = "",
) -> str:
    """Concise human-readable summary of changes between two visualization specs."""
    parts: list[str] = []
    if old_title and new_title and old_title.strip() != new_title.strip():
        parts.append("title updated")
    old_kind, new_kind = str(old_spec.get("kind") or ""), str(new_spec.get("kind") or "")
    if old_kind and new_kind and old_kind != new_kind:
        parts.append(f"kind {old_kind} → {new_kind}")
        return ", ".join(parts)

    def _id_delta(key: str, label: str) -> None:
        old_items = old_spec.get(key) if isinstance(old_spec.get(key), list) else []
        new_items = new_spec.get(key) if isinstance(new_spec.get(key), list) else []
        old_ids = {str(x.get("id")) for x in old_items if isinstance(x, dict) and x.get("id")}
        new_ids = {str(x.get("id")) for x in new_items if isinstance(x, dict) and x.get("id")}
        added, removed = len(new_ids - old_ids), len(old_ids - new_ids)
        if added:
            parts.append(f"+{added} {label}{'s' if added != 1 else ''}")
        if removed:
            parts.append(f"-{removed} {label}{'s' if removed != 1 else ''}")

    def _edge_delta(key: str, label: str) -> None:
        old_items = old_spec.get(key) if isinstance(old_spec.get(key), list) else []
        new_items = new_spec.get(key) if isinstance(new_spec.get(key), list) else []
        old_pairs = {(str(x.get("source")), str(x.get("target")), str(x.get("label") or "")) for x in old_items if isinstance(x, dict)}
        new_pairs = {(str(x.get("source")), str(x.get("target")), str(x.get("label") or "")) for x in new_items if isinstance(x, dict)}
        added, removed = len(new_pairs - old_pairs), len(old_pairs - new_pairs)
        if added:
            parts.append(f"+{added} {label}{'s' if added != 1 else ''}")
        if removed:
            parts.append(f"-{removed} {label}{'s' if removed != 1 else ''}")

    if new_kind in ("graph", "hierarchy", "flow"):
        _id_delta("nodes", "node")
        if new_kind == "graph":
            _edge_delta("edges", "edge")
            _id_delta("containers", "group")
        elif new_kind == "flow":
            _edge_delta("links", "link")
    elif new_kind == "matrix":
        _id_delta("rows", "row")
        _id_delta("cols", "column")
    elif new_kind == "chart":
        old_pts = sum(len(s.get("points") or ()) for s in (old_spec.get("series") or ()) if isinstance(s, dict))
        new_pts = sum(len(s.get("points") or ()) for s in (new_spec.get("series") or ()) if isinstance(s, dict))
        if new_pts != old_pts:
            diff = new_pts - old_pts
            parts.append(f"{'+' if diff > 0 else ''}{diff} point{'s' if abs(diff) != 1 else ''}")
    elif new_kind == "dashboard":
        old_p = len(old_spec.get("panels") or ())
        new_p = len(new_spec.get("panels") or ())
        if new_p != old_p:
            diff = new_p - old_p
            parts.append(f"{'+' if diff > 0 else ''}{diff} panel{'s' if abs(diff) != 1 else ''}")
    if old_spec.get("layout") != new_spec.get("layout") and new_spec.get("layout"):
        parts.append(f"layout → {new_spec['layout']}")
    return ", ".join(parts) if parts else "updated visualization spec"


def copy_viz_slug(ws: Workspace, base_slug: str) -> str:
    """Choose the next free `<base_slug>-2`, `<base_slug>-3`, ... slug for saving a copy."""
    clean = valid_slug(base_slug)
    n = 2
    while True:
        suffix = f"-{n}"
        prefix = clean[: max(1, 80 - len(suffix))].rstrip("-") or "viz"
        cand = f"{prefix}{suffix}"
        if ws.db.conn.execute("SELECT 1 FROM visualizations WHERE slug = ?", (cand,)).fetchone() is None:
            return cand
        n += 1


def _apply_viz_title(
    payload: Any,
    *,
    title: str | None = None,
    fallback_title: str = "",
    strip_blank_title: bool = False,
) -> Any:
    clean_title = viz_spec.safe_str(title, "title", limit=200) if isinstance(title, str) else ""
    if not isinstance(payload, dict):
        return payload
    inner_title = viz_spec.safe_str(payload.get("title"), "title", limit=200) if "title" in payload else ""
    if clean_title:
        return {**payload, "title": clean_title}
    if not inner_title:
        keep = viz_spec.safe_str(fallback_title, "title", limit=200) if fallback_title else ""
        if keep:
            return {**payload, "title": keep}
        if strip_blank_title:
            return {k: v for k, v in payload.items() if k != "title"}
    return payload


def normalize_viz_spec(
    spec: Any,
    *,
    title: str | None = None,
    fallback_title: str = "",
) -> dict[str, Any]:
    """Validate title and normalize a full viz spec, applying explicit > spec > fallback title precedence."""
    return viz_spec.normalize_spec(_apply_viz_title(spec, title=title, fallback_title=fallback_title))


def apply_viz_patch(
    old_spec: dict[str, Any],
    patch: Any,
    *,
    title: str | None = None,
    fallback_title: str = "",
) -> dict[str, Any]:
    """Validate title and apply a patch to `old_spec`, preserving `fallback_title` when title is omitted/blank."""
    return viz_spec.patch_spec(
        old_spec,
        _apply_viz_title(patch, title=title, fallback_title=fallback_title, strip_blank_title=True),
    )


def _normalize_grading_viz_scope(ws: Workspace, scope: dict[str, Any] | None) -> dict[str, Any] | None:
    """Validate and canonicalize `manuscript_ids` inside a grading visualization scope dict."""
    if not isinstance(scope, dict) or scope.get("manuscript_ids") is None:
        return scope
    raw_mids = scope.get("manuscript_ids")
    if not isinstance(raw_mids, list):
        raise ValueError("grading visualization scope.manuscript_ids must be a list")
    norm_mids: list[str] = []
    for mid in raw_mids:
        ms_src = get_source(ws, str(mid))
        if ms_src["kind"] != "manuscript":
            raise ValueError("grading visualization scope.manuscript_ids can only reference manuscript sources")
        root_mid = str(ms_src.get("parent_source_id") or ms_src["id"])
        if root_mid not in norm_mids:
            norm_mids.append(root_mid)
    return {**scope, "manuscript_ids": norm_mids}


def save_viz(
    ws: Workspace,
    slug: str,
    *,
    title: str,
    spec: dict[str, Any],
    scope: dict[str, Any] | None = None,
    viz_scope: Literal["research", "grading"] = "research",
    source_id: str | None = None,
    collection_id: str | None = None,
    prompt: str = "",
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    clean_slug = valid_slug(slug)
    if viz_scope not in ("research", "grading"):
        raise ValueError(f"invalid visualization scope: {viz_scope!r}")
    if viz_scope == "grading":
        if collection_id:
            raise ValueError("collection_id is not allowed for grading visualizations")
        if source_id:
            src = get_source(ws, source_id)
            if src["kind"] != "manuscript":
                raise ValueError("grading visualizations can only attach to manuscript sources")
            source_id = str(src["id"])
        scope = _normalize_grading_viz_scope(ws, scope)
    else:
        if source_id:
            source_id = str(get_source(ws, source_id)["id"])
            require_non_manuscript(ws.db.conn, source_id, what="visualizations")
        if collection_id:
            col = ws.db.conn.execute("SELECT id FROM collections WHERE id = ? OR lower(name) = lower(?)", (collection_id, collection_id)).fetchone()
            if col is None:
                raise LookupError(f"collection not found: {collection_id}")
            collection_id = str(col["id"])
    if actor == "agent":
        forbid_user_keys(spec, "spec")
    validated = normalize_viz_spec(spec, title=title)
    prov = new_provenance(actor, model)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="viz_save", summary=f"viz {clean_slug}") as tx:
        existing = tx.conn.execute("SELECT * FROM visualizations WHERE slug = ?", (clean_slug,)).fetchone()
        vid = existing["id"] if existing else short_id("viz", clean_slug)
        if existing:
            existing_scope = str(existing["scope"] or "research")
            if existing_scope != viz_scope:
                raise AuthorityError(f"visualization {clean_slug} belongs to {existing_scope} scope")
            require_write_permission(dict(existing), actor, entity=f"visualization {clean_slug}")
            merged_scope = scope if scope is not None else json.loads(existing["scope_json"] or "{}")
            return tx.update_row(
                "visualizations",
                {"id": vid},
                {
                    "title": validated["title"],
                    "scope_json": dump_json(merged_scope),
                    "source_id": source_id if source_id is not None else existing["source_id"],
                    "collection_id": collection_id if collection_id is not None else existing["collection_id"],
                    "prompt": prompt or existing["prompt"],
                    "spec_json": dump_json(validated),
                    "owner": prov.owner,
                    "updated_at": prov.updated_at,
                    "approved_at": (existing["approved_at"] or prov.approved_at) if actor == "human" else existing["approved_at"],
                },
            )
        if viz_scope == "grading" and not source_id:
            chat_id = str(scope.get("chat_id") or "").strip() if isinstance(scope, dict) else ""
            crow = (
                tx.conn.execute("SELECT id FROM chats WHERE id = ? AND kind = 'grading'", (chat_id,)).fetchone()
                if chat_id
                else None
            )
            if crow is None:
                raise ValueError("grading visualizations require a manuscript source_id or grading chat scope")
        return tx.insert_row(
            "visualizations",
            {"id": vid, "slug": clean_slug, "title": validated["title"], "scope": viz_scope, "scope_json": dump_json(scope or {}), "source_id": source_id, "collection_id": collection_id, "prompt": prompt, "spec_json": dump_json(validated), "owner": prov.owner, "origin_actor": prov.origin_actor, "origin_model": prov.origin_model, "created_at": prov.created_at, "updated_at": prov.updated_at, "approved_at": prov.approved_at},
            {"id": vid},
        )


def patch_viz(
    ws: Workspace,
    slug: str,
    *,
    patch: dict[str, Any],
    title: str | None = None,
    scope: dict[str, Any] | None = None,
    prompt: str = "",
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """Incrementally patch an existing visualization spec using `viz_spec.patch_spec`."""
    if actor == "agent":
        forbid_user_keys(patch, "patch")
    with ws.db.transaction(actor=actor, session_id=session_id, tool="viz_patch", summary=f"patch viz {slug}") as tx:
        existing = _viz_row(tx.conn, slug)
        require_write_permission(existing, actor, entity=f"visualization {existing['slug']}")
        old_spec = json.loads(existing["spec_json"] or "{}")
        validated = apply_viz_patch(old_spec, patch, title=title, fallback_title=str(existing["title"] or ""))
        prov = new_provenance(actor, model)
        updates: dict[str, Any] = {
            "title": validated["title"],
            "prompt": prompt or existing["prompt"],
            "spec_json": dump_json(validated),
            "owner": prov.owner,
            "updated_at": prov.updated_at,
            "approved_at": (existing["approved_at"] or prov.approved_at) if actor == "human" else existing["approved_at"],
        }
        if scope is not None:
            ex_scope = str(existing["scope"] or "research")
            if ex_scope == "grading":
                scope = _normalize_grading_viz_scope(ws, scope)
            elif isinstance(scope, dict) and scope.get("manuscript_ids") is not None:
                raise ValueError("manuscript_ids is only valid on grading visualizations")
            updates["scope_json"] = dump_json(scope)
        return tx.update_row("visualizations", {"id": existing["id"]}, updates)


def _viz_row(conn: Any, slug: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM visualizations WHERE slug = ? OR id = ?", (slug, slug)).fetchone()
    if row is None:
        raise LookupError(f"visualization not found: {slug}")
    return dict(row)


def approve_viz(ws: Workspace, slug: str) -> dict[str, Any]:
    """Human approval: lock a visualization by promoting owner = 'human' without renaming it."""
    with ws.db.transaction(actor="human", tool="viz_approve", summary=f"approve viz {slug}") as tx:
        row = _viz_row(tx.conn, slug)
        return promote_record_to_human(tx, "visualizations", {"id": row["id"]})


def rename_viz(ws: Workspace, slug: str, title: str) -> dict[str, Any]:
    """Human rename; the slug stays, so links in notes keep working. The visualization is the user's from then on."""
    clean_title = viz_spec.safe_str(title, "title", limit=200)
    if not clean_title:
        raise ValueError("a visualization needs a title")
    with ws.db.transaction(actor="human", tool="viz_rename", summary=f"rename viz {slug}") as tx:
        row = _viz_row(tx.conn, slug)
        validated = viz_spec.patch_spec(json.loads(row["spec_json"] or "{}"), {"title": clean_title})
        tx.update_row(
            "visualizations",
            {"id": row["id"]},
            {"title": validated["title"], "spec_json": dump_json(validated)},
        )
        return promote_record_to_human(tx, "visualizations", {"id": row["id"]})


def delete_viz(ws: Workspace, slug: str) -> None:
    with ws.db.transaction(actor="human", tool="viz_delete", summary=f"delete viz {slug}") as tx:
        row = _viz_row(tx.conn, slug)
        for pr in tx.conn.execute(
            "SELECT id FROM proposals WHERE target_type = 'viz' AND target_id IN (?, ?)",
            (row["id"], row["slug"]),
        ).fetchall():
            tx.delete_row("proposals", {"id": pr["id"]})
        tx.delete_row("visualizations", {"id": row["id"]})


def viz_summary(row: dict[str, Any]) -> dict[str, Any]:
    """What an agent needs to know about a saved visualization, without its content."""
    spec = json.loads(row["spec_json"])
    size = {k: len(spec[k]) for k in ("nodes", "edges", "links", "series", "rows", "panels") if isinstance(spec.get(k), list)}
    return {**{k: row[k] for k in ("slug", "title", "scope", "owner", "source_id", "collection_id", "prompt", "updated_at") if row.get(k)}, "kind": spec.get("kind"), **size}


def viz_dossier_ids(conn: Any, source_id: str | None) -> set[str]:
    """Return the dossier root and attachment source IDs for a manuscript source_id, else empty set."""
    if not source_id:
        return set()
    srow = conn.execute("SELECT id, kind, parent_source_id FROM sources WHERE id = ?", (source_id,)).fetchone()
    if srow is None or srow["kind"] != "manuscript":
        return set()
    root_id = str(srow["parent_source_id"] or srow["id"])
    return {
        str(r["id"])
        for r in conn.execute("SELECT id FROM sources WHERE id = ? OR parent_source_id = ?", (root_id, root_id)).fetchall()
    }


def viz_allowed_dossier_ids(conn: Any, row: dict[str, Any]) -> set[str]:
    """Return all manuscript dossier + attachment source IDs allowed for a grading visualization row."""
    dids = viz_dossier_ids(conn, row.get("source_id"))
    raw_scope = row.get("scope_json")
    try:
        sc = json.loads(raw_scope or "{}") if isinstance(raw_scope, str) else (raw_scope if isinstance(raw_scope, dict) else {})
    except ValueError:
        sc = {}
    if isinstance(sc, dict) and isinstance(sc.get("manuscript_ids"), list):
        for mid in sc["manuscript_ids"]:
            if isinstance(mid, str) and mid.strip():
                dids |= viz_dossier_ids(conn, mid.strip())
    return dids


def viz_for_agent(ws: Workspace, slug: str) -> dict[str, Any]:
    """Spec plus how its layout turned out; coordinates are left out, as an agent cannot set or use them."""
    row = _viz_row(ws.db.conn, slug)
    spec = json.loads(row["spec_json"])
    done = viz_engine.compute_viz(spec)
    return {"meta": viz_summary(row), "spec": spec, "layout": {k: done[k] for k in ("effective_layout", "layout_note", "analytics") if done.get(k)}}


_VIZ_ITEM_RE = re.compile(r"^((?:fn|fa|sf|mo|rq)-[A-Za-z0-9_-]+)(?:\s*,\s*(.+))?$", re.I)
_VIZ_QUOTE_RE = re.compile(r"^(q-[A-Za-z0-9_-]+)(?:\s*,\s*(.+))?$", re.I)
_VIZ_SRC_COMMA_RE = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)\s*,\s*(.+)$")
_VIZ_SRC_PAGE_RE = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)#p(\d+)(?:[-–](\d+))?$", re.I)
_VIZ_SRC_BLOCK_RE = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)#\^?(.+)$")
_VIZ_PAGE_PREFIX_RE = re.compile(r"^(?:pdf\s+)?pp?\.?\s*\d", re.I)

_VIZ_ITEM_KIND_LABELS: dict[str, str] = {
    "finding": "finding",
    "cited": "cited claim",
    "synthesized": "synthesis",
    "model": "model",
    "question": "RQ",
}


def _collect_viz_citations(layout: Any, out: dict[str, None]) -> None:
    if not isinstance(layout, dict):
        return
    if isinstance(layout.get("panels"), list):
        for panel in layout["panels"]:
            _collect_viz_citations(panel, out)
    for key in ("containers", "nodes", "edges", "rows", "cols", "cells", "links"):
        entries = layout.get(key)
        if isinstance(entries, list):
            for entry in entries:
                if isinstance(entry, dict) and isinstance(entry.get("citations"), list):
                    for c in entry["citations"]:
                        if isinstance(c, str) and c.strip():
                            out.setdefault(c, None)
    if isinstance(layout.get("series"), list):
        for ser in layout["series"]:
            if isinstance(ser, dict) and isinstance(ser.get("points"), list):
                for pt in ser["points"]:
                    if isinstance(pt, dict) and isinstance(pt.get("citations"), list):
                        for c in pt["citations"]:
                            if isinstance(c, str) and c.strip():
                                out.setdefault(c, None)


def _truncate_viz_label(text: str, limit: int = 60) -> str:
    return truncate_label(text, limit)


def _format_quote_loc(page: Any, locator: Any, page_labels: list[str]) -> str:
    pg = format_page_ref(page, page_labels)
    if pg:
        return pg
    return str(locator or "").strip()


def _merge_viz_loc(base_loc: str, extra: str) -> str:
    b = base_loc.strip()
    e = extra.strip()
    if not e:
        return b
    if not b:
        return e
    bl, el = b.lower(), e.lower()
    if el == bl:
        return b
    if _VIZ_PAGE_PREFIX_RE.match(b) and _VIZ_PAGE_PREFIX_RE.match(e):
        return e
    if el in [p.strip() for p in bl.split(",")]:
        return b
    if bl in [p.strip() for p in el.split(",")]:
        return e
    return f"{b}, {e}"


def _format_hash_page(start: int, end: int | None, page_labels: list[str]) -> str:
    if start < 1 or (end is not None and end < 1):
        return ""
    p1 = format_page_ref(start, page_labels) or f"p. {start}"
    if end is None or end == start:
        return p1
    p2 = format_page_ref(end, page_labels) or f"p. {end}"
    if p1.startswith("p. ") and p2.startswith("p. "):
        return f"p. {p1[3:]}-{p2[3:]}"
    if p1.startswith("PDF p. ") and p2.startswith("PDF p. "):
        return f"PDF p. {p1[7:]}-{p2[7:]}"
    return f"{p1}-{p2}"


def _batch_lookup_labels(
    conn: Any,
    entries: list[tuple[str, str]],
    sql: str,
    prefix: str,
    *,
    case_insensitive_second: bool = False,
    label_col: str = "title",
    alt_col: str | None = "slug",
) -> dict[str, str]:
    """Batch-resolve `(raw_cite, ref)` pairs against a single lookup table into `{raw_cite: '<prefix>: <label>'}`."""
    if not entries:
        return {}
    refs = list(dict.fromkeys(ref for _, ref in entries))
    rj = json_id_array(refs)
    second_param = json_id_array([r.lower() for r in refs]) if case_insensitive_second else rj
    lookup: dict[str, str] = {}
    for r in conn.execute(sql, (rj, second_param)).fetchall():
        alt = str(r[alt_col] or "").strip() if alt_col else ""
        label = str(r[label_col] or "").strip() or alt
        lookup[str(r["id"])] = label
        if alt_col:
            lookup[alt] = label
        elif case_insensitive_second:
            lookup[label.lower()] = label
    out: dict[str, str] = {}
    for raw, ref in entries:
        val = lookup.get(ref) or (lookup.get(ref.lower()) if case_insensitive_second else None)
        if val:
            out[raw] = f"{prefix}: {val}"
    return out


def resolve_viz_citation_labels(
    ws: Workspace,
    layout: dict[str, Any],
    *,
    viz_scope: str = "research",
    dossier_ids: set[str] | None = None,
) -> dict[str, str]:
    """Batch-resolve human-readable labels for citation strings in a computed viz layout."""
    collected: dict[str, None] = {}
    _collect_viz_citations(layout, collected)
    if not collected:
        return {}

    raw_cites = list(collected)
    item_entries: list[tuple[str, str, str]] = []
    quote_entries: list[tuple[str, str, str]] = []
    note_entries: list[tuple[str, str]] = []
    col_entries: list[tuple[str, str]] = []
    rev_entries: list[tuple[str, str]] = []
    viz_entries: list[tuple[str, str]] = []
    src_entries: list[tuple[str, str, str, str]] = []  # (raw, kind, ref, extra)

    for raw in raw_cites:
        clean = raw.strip()
        if m := _VIZ_ITEM_RE.match(clean):
            item_entries.append((raw, m.group(1), (m.group(2) or "").strip()))
        elif m := _VIZ_QUOTE_RE.match(clean):
            quote_entries.append((raw, m.group(1), (m.group(2) or "").strip()))
        elif (prefixed := parse_wikilink_prefix(clean)) is not None:
            pkind, ref = prefixed
            if ref:
                if pkind == "note":
                    note_entries.append((raw, ref))
                elif pkind == "collection":
                    col_entries.append((raw, ref))
                elif pkind == "review":
                    rev_entries.append((raw, ref))
                elif pkind == "viz":
                    viz_entries.append((raw, ref))
        elif m := _VIZ_SRC_COMMA_RE.match(clean):
            src_entries.append((raw, "comma", m.group(1), m.group(2).strip()))
        elif m := _VIZ_SRC_PAGE_RE.match(clean):
            pg_spec = f"{m.group(2)}-{m.group(3)}" if m.group(3) else m.group(2)
            src_entries.append((raw, "page", m.group(1), pg_spec))
        elif m := _VIZ_SRC_BLOCK_RE.match(clean):
            src_entries.append((raw, "block", m.group(1), ""))
        else:
            src_entries.append((raw, "bare", clean, ""))

    conn = ws.db.conn
    labels: dict[str, str] = {}

    src_by_id: dict[str, dict[str, Any]] = {}
    src_by_slug: dict[str, dict[str, Any]] = {}
    dossier_src_by_id: dict[str, dict[str, Any]] = {}
    dossier_src_by_slug: dict[str, dict[str, Any]] = {}
    if item_entries or quote_entries or src_entries:
        for srow in conn.execute(
            "SELECT id, slug, title, pages, page_labels_json, page_offset FROM sources WHERE kind != 'manuscript'"
        ).fetchall():
            raw_name = str(srow["title"] or "").strip() or str(srow["slug"] or "").strip()
            meta = {
                "id": str(srow["id"]),
                "slug": str(srow["slug"]),
                "name": _truncate_viz_label(raw_name, 55),
                "page_labels": resolve_source_page_labels(srow),
            }
            src_by_id[meta["id"]] = meta
            src_by_slug[meta["slug"]] = meta
        if viz_scope == "grading" and dossier_ids:
            for srow in conn.execute(
                f"SELECT id, slug, title, pages, page_labels_json, page_offset FROM sources "
                f"WHERE kind = 'manuscript' AND id IN ({JSON_EACH_SQL})",
                (json_id_array(sorted(dossier_ids)),),
            ).fetchall():
                raw_name = str(srow["title"] or "").strip() or str(srow["slug"] or "").strip()
                meta = {
                    "id": str(srow["id"]),
                    "slug": str(srow["slug"]),
                    "name": _truncate_viz_label(raw_name, 55),
                    "page_labels": resolve_source_page_labels(srow),
                }
                dossier_src_by_id[meta["id"]] = meta
                dossier_src_by_slug[meta["slug"]] = meta

    if item_entries:
        item_ids_low = list(dict.fromkeys(iid.lower() for _, iid, _ in item_entries))
        items_by_exact: dict[str, dict[str, Any]] = {}
        items_by_low: dict[str, dict[str, Any]] = {}
        for r in conn.execute(
            f"SELECT i.id, i.kind, i.statement, i.source_id, "
            f"s.kind AS source_kind, abs.kind AS about_source_kind "
            f"FROM items i "
            f"LEFT JOIN sources s ON s.id = i.source_id "
            f"LEFT JOIN sources abs ON abs.id = i.about_source_id "
            f"WHERE lower(i.id) IN ({JSON_EACH_SQL})",
            (json_id_array(item_ids_low),),
        ).fetchall():
            d = dict(r)
            cid = str(d["id"])
            items_by_exact[cid] = d
            items_by_low[cid.lower()] = d

        canonical_item_ids = list(items_by_exact)
        first_quote_by_item: dict[str, dict[str, Any]] = {}
        quote_sources_by_item: dict[str, set[str]] = {}
        manuscript_quote_items: set[str] = set()
        if canonical_item_ids:
            for qr in conn.execute(
                f"SELECT iq.item_id, q.source_id, q.page, q.locator, q.check_state, s.kind AS source_kind "
                f"FROM item_quotes iq "
                f"JOIN quotes q ON q.id = iq.quote_id "
                f"LEFT JOIN sources s ON s.id = q.source_id "
                f"WHERE iq.item_id IN ({JSON_EACH_SQL}) "
                f"ORDER BY iq.item_id, iq.position ASC",
                (json_id_array(canonical_item_ids),),
            ).fetchall():
                cid = str(qr["item_id"])
                if qr["source_kind"] == "manuscript":
                    manuscript_quote_items.add(cid)
                    continue
                if qr["check_state"] == "rejected":
                    continue
                if qr["source_id"]:
                    quote_sources_by_item.setdefault(cid, set()).add(str(qr["source_id"]))
                first_quote_by_item.setdefault(cid, dict(qr))

        for raw, iid, extra in item_entries:
            it = items_by_exact.get(iid) or items_by_low.get(iid.lower())
            if it is None:
                continue
            cid = str(it["id"])
            if it["source_kind"] == "manuscript" or it["about_source_kind"] == "manuscript" or cid in manuscript_quote_items:
                continue
            item_kind = str(it["kind"] or "")
            kind_label = _VIZ_ITEM_KIND_LABELS.get(item_kind, item_kind or "claim")
            fq = first_quote_by_item.get(cid)
            resolved_src_id: str | None = str(it["source_id"]) if it.get("source_id") else None
            if (
                not resolved_src_id
                and item_kind not in ("synthesized", "model")
                and fq
                and len(quote_sources_by_item.get(cid, set())) == 1
            ):
                resolved_src_id = str(fq["source_id"])
            src = src_by_id.get(resolved_src_id) if resolved_src_id else None
            if src is not None:
                loc = ""
                if fq is not None and str(fq.get("source_id") or "") == src["id"]:
                    loc = _format_quote_loc(fq.get("page"), fq.get("locator"), src["page_labels"])
                merged_loc = _merge_viz_loc(loc, extra)
                labels[raw] = f"{src['name']}, {merged_loc} ({kind_label})" if merged_loc else f"{src['name']} ({kind_label})"
            else:
                prefix = kind_label if kind_label[:1].isupper() else (kind_label[:1].upper() + kind_label[1:])
                stmt = _truncate_viz_label(str(it.get("statement") or ""), 60)
                base = f"{prefix}: {stmt}" if stmt else prefix
                labels[raw] = f"{base} ({extra})" if extra else base

    if quote_entries:
        qids_low = list(dict.fromkeys(qid.lower() for _, qid, _ in quote_entries))
        quotes_by_exact: dict[str, dict[str, Any]] = {}
        quotes_by_low: dict[str, dict[str, Any]] = {}
        for r in conn.execute(
            f"SELECT q.id, q.source_id, q.page, q.locator "
            f"FROM quotes q JOIN sources s ON s.id = q.source_id "
            f"WHERE lower(q.id) IN ({JSON_EACH_SQL}) AND s.kind != 'manuscript'",
            (json_id_array(qids_low),),
        ).fetchall():
            d = dict(r)
            cqid = str(d["id"])
            quotes_by_exact[cqid] = d
            quotes_by_low[cqid.lower()] = d
        for raw, qid, extra in quote_entries:
            qr = quotes_by_exact.get(qid) or quotes_by_low.get(qid.lower())
            if qr is None:
                continue
            src = src_by_id.get(str(qr["source_id"]))
            if src is None:
                continue
            loc = _merge_viz_loc(_format_quote_loc(qr.get("page"), qr.get("locator"), src["page_labels"]), extra)
            labels[raw] = f"{src['name']}, {loc}" if loc else f"{src['name']} (quote)"

    for raw, kind, ref, extra in src_entries:
        src = (
            dossier_src_by_id.get(ref)
            or dossier_src_by_slug.get(ref)
            or src_by_id.get(ref)
            or src_by_slug.get(ref)
        )
        if src is None:
            continue
        if kind == "comma":
            labels[raw] = f"{src['name']}, {extra}" if extra else src["name"]
        elif kind == "page":
            start_s, _, end_s = extra.partition("-")
            pg = _format_hash_page(int(start_s), int(end_s) if end_s else None, src["page_labels"])
            labels[raw] = f"{src['name']}, {pg}" if pg else src["name"]
        else:
            labels[raw] = src["name"]

    labels.update(_batch_lookup_labels(
        conn, note_entries,
        f"SELECT id, slug, title FROM notes WHERE scope = 'research' AND (id IN ({JSON_EACH_SQL}) OR slug IN ({JSON_EACH_SQL}))",
        "Note",
    ))
    labels.update(_batch_lookup_labels(
        conn, col_entries,
        f"SELECT id, name FROM collections WHERE id IN ({JSON_EACH_SQL}) OR lower(name) IN ({JSON_EACH_SQL})",
        "Collection",
        case_insensitive_second=True,
        label_col="name",
        alt_col=None,
    ))
    labels.update(_batch_lookup_labels(
        conn, rev_entries,
        f"SELECT id, slug, title FROM reviews WHERE kind = 'review' AND (id IN ({JSON_EACH_SQL}) OR slug IN ({JSON_EACH_SQL}))",
        "Review",
    ))
    if viz_scope == "grading":
        if viz_entries and dossier_ids:
            refs = list(dict.fromkeys(ref for _, ref in viz_entries))
            rj = json_id_array(refs)
            vlookup: dict[str, str] = {}
            for vr in conn.execute(
                f"SELECT id, slug, title, scope, source_id, scope_json FROM visualizations "
                f"WHERE scope = 'grading' "
                f"AND (id IN ({JSON_EACH_SQL}) OR slug IN ({JSON_EACH_SQL}))",
                (rj, rj),
            ).fetchall():
                if not (viz_allowed_dossier_ids(conn, dict(vr)) & dossier_ids):
                    continue
                vlabel = str(vr["title"] or "").strip() or str(vr["slug"] or "").strip()
                vlookup[str(vr["id"])] = vlabel
                vlookup[str(vr["slug"])] = vlabel
            for raw, ref in viz_entries:
                if val := vlookup.get(ref):
                    labels[raw] = f"Figure: {val}"
    else:
        labels.update(_batch_lookup_labels(
            conn, viz_entries,
            f"SELECT v.id, v.slug, v.title FROM visualizations v "
            f"LEFT JOIN sources s ON s.id = v.source_id "
            f"WHERE (v.id IN ({JSON_EACH_SQL}) OR v.slug IN ({JSON_EACH_SQL})) "
            f"AND v.scope = 'research' AND (v.source_id IS NULL OR s.kind != 'manuscript')",
            "Figure",
        ))
    return labels


def render_viz(ws: Workspace, slug: str, *, fmt: str = "layout") -> Any:
    """Compute NetworkX layout or export standalone SVG / GraphML / JSON for a saved visualization."""
    row = _viz_row(ws.db.conn, slug)
    spec = json.loads(row["spec_json"])
    computed = viz_engine.compute_viz(spec)
    if fmt == "svg":
        return viz_export.export_svg(computed)
    if fmt == "graphml":
        return viz_export.export_graphml(computed)
    if fmt == "layout":
        vscope = str(row.get("scope") or "research")
        dids = viz_allowed_dossier_ids(ws.db.conn, row) if vscope == "grading" else None
        computed["citation_labels"] = resolve_viz_citation_labels(ws, computed, viz_scope=vscope, dossier_ids=dids)
    return {"meta": row, "spec": spec, "layout": computed}


MAP_LIMIT = 150


def evidence_map(ws: Workspace, root: str, *, expand: list[str] | None = None, limit: int = MAP_LIMIT) -> dict[str, Any]:
    """What an item or source rests on and what rests on it, laid out from evidence (left) to conclusions (right).

    Read-only and computed on every call. `support` lists the claims that lose, or keep, support without the root.
    """
    conn = ws.db.conn
    items = {r["id"]: dict(r) for r in conn.execute("SELECT id, kind, statement, source_id, retracted, check_state FROM items")}
    papers = {r["id"]: dict(r) for r in conn.execute("SELECT id, slug, title, year FROM sources WHERE kind != 'manuscript'")}
    if root not in items:
        root = str(get_source(ws, root)["id"])
        require_non_manuscript(conn, root, what="visualizations")

    # rests_on[x] / carries[x]: what x rests on, and what rests on it (papers, `supports`, and answers for a question).
    rests_on: dict[str, dict[str, str]] = {}
    carries: dict[str, dict[str, str]] = {}
    beside: dict[str, dict[str, str]] = {}
    quoted: dict[str, set[str]] = {}

    def connect(evidence: str, claim: str, rel: str) -> None:
        rests_on.setdefault(claim, {}).setdefault(evidence, rel)
        carries.setdefault(evidence, {}).setdefault(claim, rel)

    for iid, it in items.items():
        if it["source_id"] in papers:
            connect(it["source_id"], iid, "source")
    for r in conn.execute("SELECT iq.item_id, q.source_id, q.check_state FROM item_quotes iq JOIN quotes q ON q.id = iq.quote_id ORDER BY iq.item_id, iq.position"):
        if r["source_id"] in papers and r["item_id"] in items:
            connect(r["source_id"], r["item_id"], "source")
            if r["check_state"] != "rejected":
                quoted.setdefault(r["item_id"], set()).add(r["source_id"])
    for r in conn.execute("SELECT src_item_id, rel, dst_item_id FROM item_relations ORDER BY src_item_id, rel, dst_item_id"):
        src, rel, dst = r["src_item_id"], r["rel"], r["dst_item_id"]
        if rel == "supports":
            connect(dst, src, rel)
        elif rel == "answers":
            connect(src, dst, rel)
        else:
            beside.setdefault(src, {}).setdefault(dst, rel)
            beside.setdefault(dst, {}).setdefault(src, rel)

    def neighbours(node: str) -> list[str]:
        return list(dict.fromkeys([*rests_on.get(node, ()), *carries.get(node, ()), *beside.get(node, ())]))

    # Nearest first: everything below and above the root; disagreeing claims and expanded neighbours without going further.
    found: dict[str, None] = {root: None}
    queue, seen = deque([(root, "down"), (root, "up")]), {(root, "down"), (root, "up")}
    while queue:
        node, way = queue.popleft()
        for nxt in rests_on.get(node, ()) if way == "down" else carries.get(node, ()):
            found.setdefault(nxt)
            if (nxt, way) not in seen:
                seen.add((nxt, way))
                queue.append((nxt, way))
        for nxt in beside.get(node, ()):
            found.setdefault(nxt)
    opened = [ref for ref in expand or () if ref in items or ref in papers]
    shown = list(dict.fromkeys([root, *opened, *(n for ref in opened for n in neighbours(ref)), *found]))
    hidden, shown = max(0, len(shown) - limit), shown[:limit]
    visible = set(shown)

    def usable(iid: str) -> bool:
        return not items[iid]["retracted"] and items[iid]["check_state"] != "rejected"

    G = nx.DiGraph()
    G.add_nodes_from(shown)
    edges = []
    for claim in shown:
        for evidence, rel in rests_on.get(claim, {}).items():
            if evidence in visible:
                G.add_edge(evidence, claim)
                edges.append({"source": evidence, "target": claim, "rel": rel})
        for other, rel in beside.get(claim, {}).items():
            if other in visible and claim < other:
                edges.append({"source": claim, "target": other, "rel": rel})
    pos, _, _ = viz_engine.compute_layout(G, "layered")

    from .knowledge import _hydrate_items

    item_refs = [ref for ref in shown if ref not in papers]
    hydrated_by_id: dict[str, dict[str, Any]] = {}
    if item_refs:
        raw_rows = [
            dict(r)
            for r in conn.execute(
                f"SELECT * FROM items WHERE id IN ({JSON_EACH_SQL})",
                (json_id_array(item_refs),),
            ).fetchall()
        ]
        hydrated_by_id = {it["id"]: it for it in _hydrate_items(ws, raw_rows)}

    nodes = []
    for ref in shown:
        node: dict[str, Any] = {"id": ref, "x": pos[ref][0], "y": pos[ref][1], "more": sum(n not in visible for n in neighbours(ref))}
        if ref in papers:
            p = papers[ref]
            node |= {"kind": "paper", "slug": p["slug"], "text": p["title"], "year": p["year"]}
        else:
            it = hydrated_by_id[ref]
            node |= {
                "kind": it["kind"], "model_type": it["model_type"], "claim_type": it.get("claim_type", ""),
                "synthesized": bool(it.get("synthesized") or it["kind"] == "synthesized"),
                "text": it["statement"], "year": papers.get(it["source_id"], {}).get("year"), "owner": it["owner"],
                "check_state": it["effective_check_state"], "retracted": it["retracted"], "quote_ids": it["quote_ids"],
                "objections": [o["why"] for o in it["objections"] if not o["settled"]],
                "weak": [e for e, rel in rests_on.get(ref, {}).items() if rel == "supports" and not usable(e)],
            }
        nodes.append(node)

    return {"root": root, "nodes": nodes, "edges": edges, "hidden": hidden, "support": _support_without(root, items, rests_on, carries, quoted, usable)}


def _support_without(
    root: str,
    items: dict[str, dict[str, Any]],
    rests_on: dict[str, dict[str, str]],
    carries: dict[str, dict[str, str]],
    quoted: dict[str, set[str]],
    usable: Callable[[str], bool],
) -> dict[str, list[dict[str, str]]]:
    """Split the usable claims resting on `root` into those left without any support and those with other support."""
    is_paper = root not in items

    def dependents(ref: str) -> list[str]:
        return [c for c, rel in carries.get(ref, {}).items() if rel == "supports" or (rel == "source" and ref == root)]

    affected, queue = {}, deque([root])
    while queue:
        for claim in dependents(queue.popleft()):
            if claim not in affected and claim != root and usable(claim):
                affected[claim] = None
                queue.append(claim)
    # A claim stands on a passage from another paper or on a claim that still stands. Growing the set from there keeps
    # claims that only support each other from holding themselves up.
    standing: set[str] = set()
    grew = True
    while grew:
        grew = False
        for claim in affected:
            if claim in standing:
                continue
            supports = [e for e, rel in rests_on.get(claim, {}).items() if rel == "supports" and e != root and usable(e)]
            if quoted.get(claim, set()) - {root} or any(e in standing or e not in affected for e in supports):
                standing.add(claim)
                grew = True

    def rows(standing_only: bool) -> list[dict[str, str]]:
        return [
            {"id": c, "statement": str(items[c]["statement"])}
            for c in affected
            if (c in standing) == standing_only and not (is_paper and items[c]["source_id"] == root)
        ]

    return {"loses": rows(False), "keeps": rows(True)}

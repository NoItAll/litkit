"""Dendrogram clustering service: seed resolution, auto/blank cluster building, tree editing, and hydration."""
from __future__ import annotations

from dataclasses import dataclass
import json
from collections.abc import Callable
from typing import Any

from .. import cluster_tree
from ..db import AuthorityError, JSON_EACH_SQL, embed_key, json_id_array
from ..models import Actor, now_iso, short_id
from ._common import tree_descendants
from .search import embedding_settings, resolve_scope
from .workspace import Workspace, dump_json, valid_slug


MAX_CLUSTER_ENTRIES = 2000
BUILTIN_CLUSTER_ITEM_TYPES = frozenset({
    "finding",
    "cited",
    "synthesized",
    "model:explanation",
    "model:process",
    "question",
    "future_work_questions",
})
LEGACY_CLUSTER_KINDS = frozenset({"claims", "quotes", "rqs"})
_DERIVED_ITEM_KINDS = frozenset({"synthesized", "model", "question"})


def _clusters_has_item_type(conn: Any) -> bool:
    return any(r["name"] == "item_type" for r in conn.execute("PRAGMA table_info(clusters)").fetchall())


def _normalize_item_type(ws: Workspace, item_type: str | None, kind: str = "claims") -> tuple[str, str]:
    """Validate `item_type` (or legacy `kind`) and return `(resolved_item_type, db_kind)`."""
    _ = ws
    raw = str(item_type or "").strip()
    if not raw:
        if kind not in LEGACY_CLUSTER_KINDS:
            raise ValueError("kind must be claims, quotes, or rqs")
        return kind, kind
    if raw in BUILTIN_CLUSTER_ITEM_TYPES:
        db_kind = "rqs" if raw == "question" else ("quotes" if raw == "future_work_questions" else "claims")
        return raw, db_kind
    if raw in LEGACY_CLUSTER_KINDS:
        return raw, raw
    if raw.startswith("custom:"):
        cslug = valid_slug(raw[7:].strip(), what="custom claim type")
        return f"custom:{cslug}", "claims"
    raise ValueError(f"invalid cluster item_type: {item_type!r}")


def _effective_item_claim_type(row: dict[str, Any]) -> str:
    raw_ct = str(row.get("claim_type") or "").strip()
    if raw_ct:
        return raw_ct
    if row.get("kind") == "model" and str(row.get("model_type") or "").strip():
        return f"model:{row['model_type']}"
    return str(row.get("kind") or "")


def _scoped_item_closure(
    ws: Workspace,
    src_set: set[str],
    active_items: list[dict[str, Any]],
    scope: dict[str, Any] | None,
) -> set[str]:
    """Compute active item IDs connected to `src_set` (or scoped reviews) via source_id, item_quotes, RQ coverage, or item_relations."""
    conn = ws.db.conn
    by_id = {str(it["id"]): it for it in active_items}
    in_scope: set[str] = set()
    for it in active_items:
        if it.get("source_id") and it["source_id"] in src_set:
            in_scope.add(str(it["id"]))

    if src_set:
        src_json = json_id_array(sorted(src_set))
        for r in conn.execute(
            f"SELECT DISTINCT iq.item_id FROM item_quotes iq JOIN quotes q ON q.id = iq.quote_id "
            f"WHERE q.source_id IN ({JSON_EACH_SQL}) AND q.check_state != 'rejected'",
            (src_json,),
        ).fetchall():
            iid = str(r["item_id"])
            if iid in by_id:
                in_scope.add(iid)
        for r in conn.execute(
            f"SELECT DISTINCT rq_id FROM source_rq_coverage "
            f"WHERE source_id IN ({JSON_EACH_SQL}) AND check_state != 'rejected'",
            (src_json,),
        ).fetchall():
            rq_id = str(r["rq_id"])
            if rq_id in by_id:
                in_scope.add(rq_id)

    raw_reviews: list[str] = []
    if isinstance(scope, dict):
        if isinstance(scope.get("reviews"), list):
            raw_reviews.extend(str(r).strip() for r in scope["reviews"] if str(r or "").strip())
        elif isinstance(scope.get("reviews"), str) and scope["reviews"].strip():
            raw_reviews.append(scope["reviews"].strip())
        if scope.get("review") and str(scope["review"]).strip():
            raw_reviews.append(str(scope["review"]).strip())
    if raw_reviews:
        rj = json_id_array(list(dict.fromkeys(raw_reviews)))
        scoped_rev_ids: set[str] = set()
        rev_rq_ids: set[str] = set()
        for rr in conn.execute(
            f"SELECT id, questions_json FROM reviews WHERE kind = 'review' AND (id IN ({JSON_EACH_SQL}) OR slug IN ({JSON_EACH_SQL}))",
            (rj, rj),
        ).fetchall():
            scoped_rev_ids.add(str(rr["id"]))
            try:
                qs = json.loads(rr["questions_json"] or "[]")
            except (TypeError, ValueError):
                qs = []
            if isinstance(qs, list):
                rev_rq_ids.update(str(q) for q in qs if isinstance(q, str) and q.strip())
        for it in active_items:
            iid = str(it["id"])
            if (it.get("review_id") in scoped_rev_ids) or (iid in rev_rq_ids):
                in_scope.add(iid)

    rel_rows = conn.execute("SELECT src_item_id, dst_item_id FROM item_relations").fetchall()
    changed = True
    while changed:
        changed = False
        for r in rel_rows:
            s_id, d_id = str(r["src_item_id"]), str(r["dst_item_id"])
            if s_id in in_scope and d_id not in in_scope:
                dst = by_id.get(d_id)
                if dst is not None and dst["kind"] in _DERIVED_ITEM_KINDS and (not dst.get("source_id") or dst["source_id"] in src_set):
                    in_scope.add(d_id)
                    changed = True
            if d_id in in_scope and s_id not in in_scope:
                src_it = by_id.get(s_id)
                if src_it is not None and src_it["kind"] in _DERIVED_ITEM_KINDS and (not src_it.get("source_id") or src_it["source_id"] in src_set):
                    in_scope.add(s_id)
                    changed = True
    return in_scope


def resolve_cluster_seeds(
    ws: Workspace,
    item_type: str,
    scope: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Resolve normalized seed entries for a cluster `item_type` within optional `scope`."""
    resolved_type, _ = _normalize_item_type(ws, item_type)
    conn = ws.db.conn
    src_ids = resolve_scope(ws, scope)
    src_set: set[str] | None = None if src_ids is None else set(src_ids)

    src_meta: dict[str, dict[str, Any]] = {
        str(r["id"]): {"slug": str(r["slug"] or ""), "title": str(r["title"] or ""), "year": r["year"]}
        for r in conn.execute("SELECT id, slug, title, year FROM sources WHERE kind != 'manuscript'").fetchall()
    }

    def _first_quote_map(item_ids: list[str]) -> dict[str, str]:
        if not item_ids:
            return {}
        out: dict[str, str] = {}
        for r in conn.execute(
            f"SELECT iq.item_id, iq.quote_id FROM item_quotes iq JOIN quotes q ON q.id = iq.quote_id "
            f"WHERE iq.item_id IN ({JSON_EACH_SQL}) AND q.check_state != 'rejected' "
            f"ORDER BY iq.item_id, iq.position ASC",
            (json_id_array(item_ids),),
        ).fetchall():
            out.setdefault(str(r["item_id"]), str(r["quote_id"]))
        return out

    seeds: list[dict[str, Any]] = []

    if resolved_type in ("quotes", "future_work_questions"):
        q_sql = (
            "SELECT q.id, q.text, q.label, q.source_id FROM quotes q "
            "JOIN sources s ON s.id = q.source_id "
            "WHERE s.kind != 'manuscript' AND q.check_state != 'rejected'"
        )
        params: list[Any] = []
        if resolved_type == "future_work_questions":
            q_sql += " AND LOWER(TRIM(q.label)) = 'future-work'"
        else:
            q_sql += " AND q.label != 'critique'"
        if src_set is not None:
            if not src_set:
                qrows: list[Any] = []
            else:
                q_sql += f" AND q.source_id IN ({JSON_EACH_SQL})"
                params.append(json_id_array(sorted(src_set)))
                qrows = conn.execute(q_sql + " ORDER BY q.created_at DESC, q.id", params).fetchall()
        else:
            qrows = conn.execute(q_sql + " ORDER BY q.created_at DESC, q.id", params).fetchall()
        for qr in qrows:
            sm = src_meta.get(str(qr["source_id"])) or {"title": "", "year": None}
            seeds.append({
                "id": str(qr["id"]),
                "text": str(qr["text"] or ""),
                "kind": "quote",
                "claim_type": str(qr["label"] or "quote"),
                "source_id": str(qr["source_id"]),
                "source_title": sm["title"],
                "year": sm["year"],
                "quote_id": str(qr["id"]),
            })
        if resolved_type == "quotes":
            return seeds

    active_rows = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM items WHERE retracted = 0 AND check_state != 'rejected' ORDER BY created_at DESC, id"
        ).fetchall()
    ]
    active_items = [it for it in active_rows if not it.get("source_id") or str(it["source_id"]) in src_meta]
    closure_ids = _scoped_item_closure(ws, src_set, active_items, scope) if src_set is not None else None

    matched_items: list[dict[str, Any]] = []
    for it in active_items:
        iid = str(it["id"])
        ikind = str(it["kind"] or "")
        raw_ct = str(it.get("claim_type") or "").strip()
        mtype = str(it.get("model_type") or "").strip()
        sid = it.get("source_id")

        if resolved_type == "finding":
            if ikind != "finding" or raw_ct not in ("", "finding"):
                continue
            if src_set is not None and not ((sid and sid in src_set) or (not sid and closure_ids is not None and iid in closure_ids)):
                continue
        elif resolved_type == "cited":
            if ikind != "cited" or raw_ct not in ("", "cited"):
                continue
            if src_set is not None and not ((sid and sid in src_set) or (not sid and closure_ids is not None and iid in closure_ids)):
                continue
        elif resolved_type.startswith("custom:"):
            cslug = resolved_type[7:]
            if not (raw_ct == resolved_type or (raw_ct == cslug and cslug not in ("finding", "cited", "synthesized", "model", "question"))):
                continue
            if src_set is not None and not ((sid and sid in src_set) or (not sid and closure_ids is not None and iid in closure_ids)):
                continue
        elif resolved_type == "synthesized":
            if not (ikind == "synthesized" or bool(it.get("synthesized"))):
                continue
            if src_set is not None and not ((sid and sid in src_set) or (not sid and closure_ids is not None and iid in closure_ids)):
                continue
        elif resolved_type == "model:explanation":
            if ikind != "model" or mtype != "explanation":
                continue
            if closure_ids is not None and iid not in closure_ids:
                continue
        elif resolved_type == "model:process":
            if ikind != "model" or mtype != "process":
                continue
            if closure_ids is not None and iid not in closure_ids:
                continue
        elif resolved_type == "question":
            if ikind != "question":
                continue
            if closure_ids is not None and iid not in closure_ids:
                continue
        elif resolved_type == "future_work_questions":
            if ikind != "question" and raw_ct != "future-work":
                continue
            if src_set is not None and not ((sid and sid in src_set) or (not sid and closure_ids is not None and iid in closure_ids)):
                continue
        elif resolved_type == "rqs":
            if ikind != "question" or it.get("owner") != "human":
                continue
            if closure_ids is not None and iid not in closure_ids:
                continue
        elif resolved_type == "claims":
            if ikind == "question":
                continue
            if src_set is not None and sid not in src_set:
                continue
        else:
            continue
        matched_items.append(it)

    qmap = _first_quote_map([str(it["id"]) for it in matched_items])
    for it in matched_items:
        iid = str(it["id"])
        sid = str(it["source_id"]) if it.get("source_id") else None
        sm = src_meta.get(sid) if sid else None
        seeds.append({
            "id": iid,
            "text": str(it["statement"] or ""),
            "kind": str(it["kind"]),
            "claim_type": _effective_item_claim_type(it),
            "synthesized": bool(it.get("synthesized") or it["kind"] == "synthesized"),
            "source_id": sid,
            "source_title": sm["title"] if sm else "",
            "year": sm["year"] if sm else None,
            "quote_id": qmap.get(iid),
        })
    return seeds


def _recompute_levels(nodes: list[dict[str, Any]]) -> None:
    by_id = {str(n["id"]): n for n in nodes}
    children: dict[str, list[str]] = {str(n["id"]): [] for n in nodes}
    for n in nodes:
        pid = n.get("parent_id")
        if pid and str(pid) in by_id and str(pid) != str(n["id"]):
            children[str(pid)].append(str(n["id"]))
        else:
            n["parent_id"] = None

    memo: dict[str, int] = {}
    visiting: set[str] = set()

    def _lvl(nid: str) -> int:
        if nid in memo:
            return memo[nid]
        if nid in visiting:
            return 1
        visiting.add(nid)
        kids = children.get(nid) or []
        val = 1 if not kids else 1 + max(_lvl(c) for c in kids)
        visiting.discard(nid)
        memo[nid] = val
        return val

    for n in nodes:
        n["level"] = _lvl(str(n["id"]))


def _would_create_cycle(nodes_by_id: dict[str, dict[str, Any]], node_id: str, new_parent_id: str | None) -> bool:
    cur = new_parent_id
    seen: set[str] = set()
    while cur:
        if cur == node_id or cur in seen:
            return True
        seen.add(cur)
        parent_node = nodes_by_id.get(cur)
        cur = str(parent_node.get("parent_id")) if (parent_node and parent_node.get("parent_id")) else None
    return False


def _has_ancestor_descendant_pair(nodes_by_id: dict[str, dict[str, Any]], node_ids: list[str]) -> bool:
    id_set = set(node_ids)
    for nid in node_ids:
        cur = nodes_by_id.get(nid, {}).get("parent_id")
        seen: set[str] = {nid}
        while cur:
            scur = str(cur)
            if scur in id_set:
                return True
            if scur in seen:
                break
            seen.add(scur)
            cur = nodes_by_id.get(scur, {}).get("parent_id")
    return False


def _collect_subtree_items(
    nodes_by_id: dict[str, dict[str, Any]],
    children_by_parent: dict[str, list[str]],
    node_id: str,
) -> list[str]:
    out: list[str] = []
    seen_items: set[str] = set()
    for nid in tree_descendants(node_id, children_by_parent):
        node = nodes_by_id.get(nid)
        if not node:
            continue
        for iid in node.get("item_ids") or []:
            s = str(iid)
            if s not in seen_items:
                seen_items.add(s)
                out.append(s)
    return out


def _normalize_dendrogram(cluster_row: dict[str, Any]) -> dict[str, Any]:
    """Return a normalized v2 dendrogram dict, auto-converting legacy `groups_json` clusters."""
    try:
        raw_tree = json.loads(cluster_row.get("tree_json") or "{}")
    except (TypeError, ValueError):
        raw_tree = {}
    try:
        groups = json.loads(cluster_row.get("groups_json") or "[]")
    except (TypeError, ValueError):
        groups = []
    try:
        dropped = json.loads(cluster_row.get("dropped_json") or "[]")
    except (TypeError, ValueError):
        dropped = []

    item_type = str(
        cluster_row.get("item_type")
        or (raw_tree.get("item_type") if isinstance(raw_tree, dict) else "")
        or cluster_row.get("kind")
        or "claims"
    )

    if isinstance(raw_tree, dict) and raw_tree.get("version") == 2 and isinstance(raw_tree.get("nodes"), list):
        seed_ids: list[str] = list(dict.fromkeys(str(x) for x in (raw_tree.get("seed_ids") or []) if str(x or "").strip()))
        seen_seeds = set(seed_ids)
        nodes: list[dict[str, Any]] = []
        groups_by_id = {str(g.get("id") or ""): g for g in groups if isinstance(g, dict)}
        for idx, raw_n in enumerate(raw_tree["nodes"], 1):
            if not isinstance(raw_n, dict):
                continue
            nid = str(raw_n.get("id") or f"n-{idx}")
            n_items = list(dict.fromkeys(str(x) for x in (raw_n.get("item_ids") or []) if str(x or "").strip()))
            for iid in n_items:
                if iid not in seen_seeds:
                    seen_seeds.add(iid)
                    seed_ids.append(iid)
            n_owner = "human" if raw_n.get("owner") == "human" else "agent"
            n_origin = "human" if raw_n.get("origin_actor") == "human" else "agent"
            n_label = str(raw_n.get("label") or f"Group {idx}")
            pid = str(raw_n["parent_id"]) if raw_n.get("parent_id") else None
            if pid is None and nid in groups_by_id:
                g = groups_by_id[nid]
                gname = str(g.get("name") or "").strip()
                if g.get("owner") == "human" and gname and (n_owner != "human" or gname != n_label):
                    n_label = gname
                    n_owner = "human"
            nodes.append({
                "id": nid,
                "label": n_label,
                "description": str(raw_n.get("description") or ""),
                "parent_id": pid,
                "level": int(raw_n.get("level") or 1),
                "owner": n_owner,
                "origin_actor": n_origin,
                "origin_model": raw_n.get("origin_model") or None,
                "item_ids": n_items,
            })
        dropped_ids = list(dict.fromkeys(str(x) for x in (raw_tree.get("dropped_ids") if "dropped_ids" in raw_tree else dropped) if str(x or "").strip()))
        for iid in dropped_ids:
            if iid not in seen_seeds:
                seen_seeds.add(iid)
                seed_ids.append(iid)
        _recompute_levels(nodes)
        return {
            "version": 2,
            "item_type": item_type,
            "seed_ids": seed_ids,
            "nodes": nodes,
            "dropped_ids": dropped_ids,
        }

    seed_ids = []
    seen_seeds = set()
    nodes = []
    for idx, g in enumerate(groups, 1):
        if not isinstance(g, dict):
            continue
        nid = str(g.get("id") or f"g-{idx}")
        g_items: list[str] = []
        for lbl in g.get("labels") or []:
            for iid in lbl.get("items") or []:
                s = str(iid)
                if s not in g_items:
                    g_items.append(s)
                if s not in seen_seeds:
                    seen_seeds.add(s)
                    seed_ids.append(s)
        g_owner = "human" if g.get("owner") == "human" else "agent"
        nodes.append({
            "id": nid,
            "label": str(g.get("name") or f"Group {idx}"),
            "description": "",
            "parent_id": None,
            "level": 1,
            "owner": g_owner,
            "origin_actor": g_owner,
            "origin_model": None,
            "item_ids": g_items,
        })
    dropped_ids = []
    for iid in dropped:
        s = str(iid)
        if s not in dropped_ids:
            dropped_ids.append(s)
        if s not in seen_seeds:
            seen_seeds.add(s)
            seed_ids.append(s)
    return {
        "version": 2,
        "item_type": item_type,
        "seed_ids": seed_ids,
        "nodes": nodes,
        "dropped_ids": dropped_ids,
    }


def _sync_groups_from_tree(tree: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
    """Regenerate legacy-compatible `groups_json` and `dropped_json` from v2 dendrogram `tree`."""
    nodes = tree.get("nodes") or []
    _recompute_levels(nodes)
    nodes_by_id = {str(n["id"]): n for n in nodes}
    children_by_parent: dict[str, list[str]] = {}
    for n in nodes:
        pid = n.get("parent_id")
        if pid and str(pid) in nodes_by_id:
            children_by_parent.setdefault(str(pid), []).append(str(n["id"]))

    groups: list[dict[str, Any]] = []
    for n in nodes:
        if n.get("parent_id"):
            continue
        desc_items = _collect_subtree_items(nodes_by_id, children_by_parent, str(n["id"]))
        n_owner = "human" if n.get("owner") == "human" else "agent"
        groups.append({
            "id": str(n["id"]),
            "name": str(n["label"]),
            "owner": n_owner,
            "labels": (
                [{
                    "name": str(n["label"]),
                    "owner": n_owner,
                    "definition": str(n.get("description") or ""),
                    "items": desc_items,
                }]
                if desc_items
                else []
            ),
        })
    return groups, list(tree.get("dropped_ids") or [])


def _ungrouped_ids(tree: dict[str, Any]) -> list[str]:
    placed: set[str] = set()
    for n in tree.get("nodes") or []:
        placed.update(str(x) for x in (n.get("item_ids") or []))
    dropped_set = set(str(x) for x in (tree.get("dropped_ids") or []))
    return [str(sid) for sid in (tree.get("seed_ids") or []) if str(sid) not in placed and str(sid) not in dropped_set]


def _next_node_id(nodes: list[dict[str, Any]], prefix: str = "n") -> str:
    used = {str(n.get("id") or "") for n in nodes}
    k = 1
    while f"{prefix}-{k}" in used:
        k += 1
    return f"{prefix}-{k}"


def _entry_vectors(ws: Workspace, entries: list[dict[str, Any]]) -> tuple[Any, str]:
    """One vector per entry and the method: stored embeddings (meaning) if every entry has one, else TF-IDF (shared words)."""
    s = embedding_settings(ws)
    hashes = {r["ref_id"]: r["embed_hash"] for r in ws.db.conn.execute("SELECT ref_id, embed_hash FROM search_units WHERE unit_type = 'item'").fetchall()}
    if entries and all(e["id"] in hashes for e in entries):
        try:
            X, _missing = ws.embeddings.get_vectors(s.provider, s.model, [embed_key(s.provider, s.model, s.doc, hashes[e["id"]]) for e in entries])
        except ValueError:
            X = None
        if X is not None:
            return X, f"embedding:{s.model}"
    return cluster_tree.tfidf([e["text"] for e in entries]), "tfidf"


def build_cluster(
    ws: Workspace,
    slug: str,
    *,
    title: str = "",
    kind: str = "claims",
    item_type: str | None = None,
    mode: str = "auto",
    seed_ids: list[str] | None = None,
    scope: dict[str, Any] | None = None,
    groups_count: int | None = None,
    replace: bool = False,
    actor: Actor = "human",
    session_id: str | None = None,
) -> dict[str, Any]:
    """Build a dendrogram cluster (auto-grouped Level 1 or blank ungrouped seeds) for a selectable `item_type`."""
    clean_slug = valid_slug(slug)
    if mode not in ("blank", "auto"):
        raise ValueError("mode must be blank or auto")
    resolved_item_type, db_kind = _normalize_item_type(ws, item_type, kind=kind)
    seeds = resolve_cluster_seeds(ws, resolved_item_type, scope=scope)
    if seed_ids is not None:
        wanted = list(dict.fromkeys(str(x).strip() for x in seed_ids if str(x or "").strip()))
        by_id = {s["id"]: s for s in seeds}
        seeds = [by_id[sid] for sid in wanted if sid in by_id]

    if len(seeds) > MAX_CLUSTER_ENTRIES:
        raise ValueError(f"{len(seeds)} entries are too many to group (at most {MAX_CLUSTER_ENTRIES}): narrow the filters")

    all_seed_ids = [s["id"] for s in seeds]
    nodes: list[dict[str, Any]] = []
    if mode == "blank" or not seeds:
        method = "manual" if mode == "blank" else "tfidf"
    else:
        X, method = _entry_vectors(ws, seeds)
        if groups_count is None or int(groups_count) <= 0:
            k = max(2, min(6, round(len(seeds) ** 0.5))) if len(seeds) >= 4 else min(2, len(seeds))
        else:
            k = min(int(groups_count), len(seeds))
        for idx, rows in enumerate(cluster_tree.group_similar(X, k), 1):
            nodes.append({
                "id": f"g-{idx}",
                "label": f"Group {idx}",
                "description": "",
                "parent_id": None,
                "level": 1,
                "owner": actor,
                "origin_actor": actor,
                "origin_model": None,
                "item_ids": [seeds[i]["id"] for i in rows],
            })

    tree: dict[str, Any] = {
        "version": 2,
        "item_type": resolved_item_type,
        "seed_ids": all_seed_ids,
        "nodes": nodes,
        "dropped_ids": [],
    }
    groups, dropped = _sync_groups_from_tree(tree)

    ts = now_iso()
    cid = short_id("cl", clean_slug)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="cluster_build", summary=f"cluster {clean_slug}") as tx:
        has_it_col = _clusters_has_item_type(tx.conn)
        existing = tx.conn.execute("SELECT id FROM clusters WHERE slug = ?", (clean_slug,)).fetchone()
        fields: dict[str, Any] = {
            "kind": db_kind,
            "title": title or clean_slug,
            "scope_json": dump_json(scope or {}),
            "method": method,
            "tree_json": dump_json(tree),
            "groups_json": dump_json(groups),
            "also_in_json": "{}",
            "dropped_json": dump_json(dropped),
            "updated_at": ts,
        }
        if has_it_col:
            fields["item_type"] = resolved_item_type
        if existing is not None:
            if not replace or actor != "human":
                raise ValueError(f"a cluster named {clean_slug!r} exists; choose another title")
            return tx.update_row("clusters", {"id": existing["id"]}, fields)
        return tx.insert_row(
            "clusters",
            {"id": cid, "slug": clean_slug, **fields, "created_at": ts},
            {"id": cid},
        )


def find_cluster_group(groups: list[dict[str, Any]], ref: Any) -> tuple[int, dict[str, Any]] | None:
    """Locate a group in `clusters.groups_json` by id, 0-based ASCII index, or name."""
    key = str(ref if ref is not None else "").strip()
    if not key:
        return None
    for idx, g in enumerate(groups):
        if isinstance(g, dict) and str(g.get("id") or "") == key:
            return idx, g
    if key.isascii() and key.isdigit():
        idx = int(key)
        if 0 <= idx < len(groups) and isinstance(groups[idx], dict):
            return idx, groups[idx]
    for idx, g in enumerate(groups):
        if isinstance(g, dict) and str(g.get("name") or "") == key:
            return idx, g
    return None


def _find_root_node(nodes: list[dict[str, Any]], ref: Any) -> dict[str, Any]:
    key = str(ref if ref is not None else "").strip()
    if not key:
        raise ValueError("group identifier is required")
    roots = [n for n in nodes if not n.get("parent_id")]
    for n in roots:
        if str(n.get("id") or "") == key:
            return n
    if key.isascii() and key.isdigit():
        idx = int(key)
        if 0 <= idx < len(roots):
            return roots[idx]
    for n in roots:
        if str(n.get("label") or "") == key:
            return n
    raise LookupError(f"cluster group not found: {ref}")


def _hydrate_cluster_entries(ws: Workspace, ids: list[str]) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Hydrate item and quote IDs into legacy `lookup` and v2 `seed_items` maps."""
    lookup: dict[str, dict[str, Any]] = {}
    seed_items: dict[str, dict[str, Any]] = {}
    if not ids:
        return lookup, seed_items
    ids_json = json_id_array(ids)
    conn = ws.db.conn

    qrows = conn.execute(
        f"""SELECT q.id, q.text, q.label, q.source_id, q.page, q.owner, q.check_state,
                   s.slug AS source_slug, s.title AS source_title, s.year AS source_year
            FROM quotes q
            LEFT JOIN sources s ON s.id = q.source_id
            WHERE q.id IN ({JSON_EACH_SQL})""",
        (ids_json,),
    ).fetchall()
    for qr in qrows:
        qid = str(qr["id"])
        lookup[qid] = {
            "id": qid,
            "kind": "quote",
            "text": qr["text"],
            "label": qr["label"],
            "source_id": qr["source_id"],
            "source_slug": qr["source_slug"] or "",
            "page": qr["page"],
            "owner": qr["owner"],
            "check_state": qr["check_state"],
        }
        seed_items[qid] = {
            "id": qid,
            "text": str(qr["text"] or ""),
            "kind": "quote",
            "claim_type": str(qr["label"] or "quote"),
            "source_id": qr["source_id"],
            "source_title": str(qr["source_title"] or ""),
            "year": qr["source_year"],
            "quote_id": qid,
        }

    first_q: dict[str, str] = {}
    for fq in conn.execute(
        f"SELECT iq.item_id, iq.quote_id FROM item_quotes iq JOIN quotes q ON q.id = iq.quote_id "
        f"WHERE iq.item_id IN ({JSON_EACH_SQL}) AND q.check_state != 'rejected' "
        f"ORDER BY iq.item_id, iq.position ASC",
        (ids_json,),
    ).fetchall():
        first_q.setdefault(str(fq["item_id"]), str(fq["quote_id"]))

    irows = conn.execute(
        f"""SELECT i.*, s.slug AS source_slug, s.title AS source_title, s.year AS source_year
            FROM items i
            LEFT JOIN sources s ON s.id = i.source_id
            WHERE i.id IN ({JSON_EACH_SQL})""",
        (ids_json,),
    ).fetchall()
    for ir in irows:
        d = dict(ir)
        iid = str(d["id"])
        ctype = _effective_item_claim_type(d)
        is_synth = bool(d.get("synthesized") or d["kind"] == "synthesized")
        lookup[iid] = {
            "id": iid,
            "kind": d["kind"],
            "claim_type": ctype,
            "synthesized": is_synth,
            "statement": d["statement"],
            "text": d["statement"],
            "source_id": d["source_id"],
            "source_slug": d["source_slug"] or "",
            "stance": d["stance"],
            "owner": d["owner"],
            "check_state": d["check_state"],
        }
        seed_items[iid] = {
            "id": iid,
            "text": str(d["statement"] or ""),
            "kind": str(d["kind"]),
            "claim_type": ctype,
            "synthesized": is_synth,
            "source_id": d["source_id"],
            "source_title": str(d["source_title"] or ""),
            "year": d["source_year"],
            "quote_id": first_q.get(iid),
        }
    return lookup, seed_items


def get_cluster(ws: Workspace, ref: str) -> dict[str, Any]:
    """Fetch a cluster analysis by id or slug with v2 dendrogram `tree`, `ungrouped_ids`, `seed_items`, and synced `groups`."""
    row = ws.db.conn.execute("SELECT * FROM clusters WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"cluster not found: {ref}")
    raw = dict(row)
    scope = json.loads(raw["scope_json"] or "{}")
    tree = _normalize_dendrogram(raw)
    groups = json.loads(raw["groups_json"] or "[]")
    dropped = list(tree["dropped_ids"])

    all_ids: list[str] = list(dict.fromkeys([
        *tree["seed_ids"],
        *(iid for g in groups for lbl in (g.get("labels") or []) for iid in (lbl.get("items") or [])),
        *dropped,
    ]))
    lookup, seed_items = _hydrate_cluster_entries(ws, all_ids)

    enriched_groups: list[dict[str, Any]] = []
    for g in groups:
        elabels: list[dict[str, Any]] = []
        for lbl in g.get("labels") or []:
            iids = list(lbl.get("items") or [])
            elabels.append({
                **lbl,
                "items": iids,
                "resolved_items": [lookup[iid] for iid in iids if iid in lookup],
            })
        enriched_groups.append({
            **g,
            "labels": elabels,
            "item_count": sum(len(lb["items"]) for lb in elabels),
        })

    return {
        **raw,
        "item_type": tree["item_type"],
        "scope": scope,
        "groups": enriched_groups,
        "dropped": dropped,
        "resolved_dropped": [lookup[iid] for iid in dropped if iid in lookup],
        "tree": tree,
        "ungrouped_ids": _ungrouped_ids(tree),
        "seed_items": seed_items,
    }


@dataclass
class _ClusterEditCtx:
    ws: Workspace
    tx: Any
    row: dict[str, Any]
    tree: dict[str, Any]
    nodes: list[dict[str, Any]]
    nodes_by_id: dict[str, dict[str, Any]]
    seed_ids: list[str]
    dropped_ids: list[str]

    def remove_item_everywhere(self, iid: str) -> None:
        for n in self.nodes:
            if iid in n["item_ids"]:
                n["item_ids"] = [x for x in n["item_ids"] if x != iid]
        if iid in self.dropped_ids:
            self.dropped_ids[:] = [x for x in self.dropped_ids if x != iid]
        if iid not in self.seed_ids:
            self.seed_ids.append(iid)

    def require_node(self, nid: Any, what: str = "cluster node") -> dict[str, Any]:
        key = str(nid or "").strip()
        if not key or key not in self.nodes_by_id:
            raise LookupError(f"{what} not found: {nid}")
        return self.nodes_by_id[key]

    def add_node(self, node: dict[str, Any]) -> None:
        self.nodes.append(node)
        self.nodes_by_id[str(node["id"])] = node

    def find_root_node(self, ref: Any) -> dict[str, Any]:
        return _find_root_node(self.nodes, ref)

    def next_node_id(self, prefix: str = "n") -> str:
        return _next_node_id(self.nodes, prefix)

    def would_create_cycle(self, node_id: str, new_parent_id: str | None) -> bool:
        return _would_create_cycle(self.nodes_by_id, node_id, new_parent_id)

    def has_ancestor_descendant_pair(self, node_ids: list[str]) -> bool:
        return _has_ancestor_descendant_pair(self.nodes_by_id, node_ids)

    def sync_groups(self) -> tuple[list[dict[str, Any]], list[str]]:
        return _sync_groups_from_tree(self.tree)


def _op_rename_group(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    gref = payload.get("group_id") if "group_id" in payload else payload.get("id")
    name = str(payload.get("name") or payload.get("label") or "").strip()
    if not name:
        raise ValueError("rename_group requires non-empty name")
    target = ctx.find_root_node(gref)
    target["label"] = name
    target["owner"] = "human"


def _op_add_group(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    name = str(payload.get("name") or payload.get("label") or "").strip()
    if not name:
        raise ValueError("add_group requires non-empty name")
    nid = ctx.next_node_id("g")
    ctx.add_node({
        "id": nid,
        "label": name,
        "description": str(payload.get("description") or "").strip()[:500],
        "parent_id": None,
        "level": 1,
        "owner": "human",
        "origin_actor": "human",
        "origin_model": None,
        "item_ids": [],
    })


def _op_merge_groups(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    raw_ids = payload.get("group_ids")
    if isinstance(raw_ids, list) and len(raw_ids) >= 2:
        target = ctx.find_root_node(raw_ids[0])
        sources_nodes = [ctx.find_root_node(gid) for gid in raw_ids[1:]]
    else:
        tref = payload.get("target_group_id") if "target_group_id" in payload else payload.get("to_group_id")
        sref = payload.get("source_group_id") if "source_group_id" in payload else payload.get("from_group_id")
        target = ctx.find_root_node(tref)
        sources_nodes = [ctx.find_root_node(sref)]
    source_ids = {str(sn["id"]) for sn in sources_nodes if str(sn["id"]) != str(target["id"])}
    if not source_ids:
        raise ValueError("merge_groups requires at least two distinct groups")
    for sid in source_ids:
        snode = ctx.nodes_by_id[sid]
        for iid in snode["item_ids"]:
            if iid not in target["item_ids"]:
                target["item_ids"].append(iid)
        for ch in ctx.nodes:
            if ch.get("parent_id") == sid:
                ch["parent_id"] = target["id"]
    if isinstance(payload.get("name"), str) and payload["name"].strip():
        target["label"] = payload["name"].strip()
    target["owner"] = "human"
    ctx.nodes[:] = [n for n in ctx.nodes if str(n["id"]) not in source_ids]


def _op_drop_group(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    gref = payload.get("group_id") if "group_id" in payload else payload.get("id")
    root = ctx.find_root_node(gref)
    children_map: dict[str, list[str]] = {}
    for n in ctx.nodes:
        if n.get("parent_id"):
            children_map.setdefault(str(n["parent_id"]), []).append(str(n["id"]))
    to_remove = set(tree_descendants(str(root["id"]), children_map))
    for nid in to_remove:
        for iid in ctx.nodes_by_id[nid]["item_ids"]:
            if iid not in ctx.dropped_ids:
                ctx.dropped_ids.append(iid)
    ctx.nodes[:] = [n for n in ctx.nodes if str(n["id"]) not in to_remove]


def _op_create_node(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    label = str(payload.get("label") or payload.get("name") or "").strip()
    if not label:
        raise ValueError("create_node requires non-empty label")
    description = str(payload.get("description") or "").strip()[:500]
    raw_pid = payload.get("parent_id")
    parent_id: str | None = None
    if raw_pid is not None and str(raw_pid).strip():
        parent_id = str(ctx.require_node(raw_pid, "parent node")["id"])
    raw_items = list(dict.fromkeys(str(x).strip() for x in (payload.get("item_ids") or []) if str(x or "").strip()))
    raw_children = list(dict.fromkeys(str(x).strip() for x in (payload.get("child_node_ids") or []) if str(x or "").strip()))
    for cid in raw_children:
        ctx.require_node(cid, "child node")
    if raw_children and ctx.has_ancestor_descendant_pair(raw_children):
        raise ValueError("child_node_ids cannot include both an ancestor and its descendant")
    if parent_id:
        child_set = set(raw_children)
        cur: str | None = parent_id
        seen_anc: set[str] = set()
        while cur:
            if cur in child_set:
                raise ValueError("parent_id cannot be inside child_node_ids subtree")
            if cur in seen_anc:
                break
            seen_anc.add(cur)
            pnode = ctx.nodes_by_id.get(cur)
            cur = str(pnode["parent_id"]) if (pnode and pnode.get("parent_id")) else None
    for iid in raw_items:
        ctx.remove_item_everywhere(iid)
    nid = ctx.next_node_id("n")
    ctx.add_node({
        "id": nid,
        "label": label,
        "description": description,
        "parent_id": parent_id,
        "level": 1,
        "owner": "human",
        "origin_actor": "human",
        "origin_model": None,
        "item_ids": raw_items,
    })
    for cid in raw_children:
        ctx.nodes_by_id[cid]["parent_id"] = nid


def _op_rename_node(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    node = ctx.require_node(payload.get("node_id") if "node_id" in payload else payload.get("id"))
    label = str(payload.get("label") or payload.get("name") or "").strip()
    if not label:
        raise ValueError("rename_node requires non-empty label")
    node["label"] = label
    if "description" in payload:
        node["description"] = str(payload.get("description") or "").strip()[:500]
    node["owner"] = "human"


def _op_approve_node(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    node = ctx.require_node(payload.get("node_id") if "node_id" in payload else payload.get("id"))
    node["owner"] = "human"


def _op_dissolve_node(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    node = ctx.require_node(payload.get("node_id") if "node_id" in payload else payload.get("id"))
    nid = str(node["id"])
    pid = node.get("parent_id")
    if pid and str(pid) in ctx.nodes_by_id:
        parent_node = ctx.nodes_by_id[str(pid)]
        if node["item_ids"]:
            for iid in node["item_ids"]:
                if iid not in parent_node["item_ids"]:
                    parent_node["item_ids"].append(iid)
            parent_node["owner"] = "human"
    for ch in ctx.nodes:
        if ch.get("parent_id") == nid:
            ch["parent_id"] = pid
    ctx.nodes[:] = [n for n in ctx.nodes if str(n["id"]) != nid]


def _op_merge_nodes(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    raw_nids = list(dict.fromkeys(str(x).strip() for x in (payload.get("node_ids") or []) if str(x or "").strip()))
    if len(raw_nids) < 2:
        raise ValueError("merge_nodes requires at least 2 distinct node_ids")
    for cid in raw_nids:
        ctx.require_node(cid)
    if ctx.has_ancestor_descendant_pair(raw_nids):
        raise ValueError("cannot merge a node with its own ancestor or descendant")
    label = str(payload.get("label") or payload.get("name") or "").strip()
    if not label:
        raise ValueError("merge_nodes requires non-empty label")
    description = str(payload.get("description") or "").strip()[:500]
    parents = {ctx.nodes_by_id[cid].get("parent_id") for cid in raw_nids}
    common_parent = next(iter(parents)) if len(parents) == 1 else None
    if common_parent in set(raw_nids):
        common_parent = None
    nid = ctx.next_node_id("n")
    ctx.add_node({
        "id": nid,
        "label": label,
        "description": description,
        "parent_id": common_parent,
        "level": 2,
        "owner": "human",
        "origin_actor": "human",
        "origin_model": None,
        "item_ids": [],
    })
    for cid in raw_nids:
        ctx.nodes_by_id[cid]["parent_id"] = nid


def _op_move_item(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    item_id = str(payload.get("item_id") or "").strip()
    if not item_id:
        raise ValueError("move_item requires item_id")
    if "to_node_id" in payload:
        raw_tnid = payload.get("to_node_id")
        if raw_tnid is not None and str(raw_tnid).strip():
            dst = ctx.require_node(raw_tnid)
            ctx.remove_item_everywhere(item_id)
            dst["item_ids"].append(item_id)
            dst["owner"] = "human"
        else:
            ctx.remove_item_everywhere(item_id)
    else:
        tref = (
            payload.get("target_group_id")
            if "target_group_id" in payload
            else (payload.get("to_group_id") if "to_group_id" in payload else payload.get("to_group"))
        )
        dst = ctx.find_root_node(tref)
        ctx.remove_item_everywhere(item_id)
        dst["item_ids"].append(item_id)
        dst["owner"] = "human"


def _op_reparent_node(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    node = ctx.require_node(payload.get("node_id") if "node_id" in payload else payload.get("id"))
    nid = str(node["id"])
    raw_pid = payload.get("parent_id")
    if raw_pid is None or not str(raw_pid).strip():
        node["parent_id"] = None
    else:
        pid = str(ctx.require_node(raw_pid, "parent node")["id"])
        if ctx.would_create_cycle(nid, pid):
            raise ValueError("cannot reparent node into its own subtree")
        node["parent_id"] = pid
    node["owner"] = "human"


def _op_drop_item(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    item_id = str(payload.get("item_id") or "").strip()
    if not item_id:
        raise ValueError("drop_item requires item_id")
    ctx.remove_item_everywhere(item_id)
    ctx.dropped_ids.append(item_id)


def _op_restore_item(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    item_id = str(payload.get("item_id") or "").strip()
    if not item_id:
        raise ValueError("restore_item requires item_id")
    ctx.dropped_ids[:] = [x for x in ctx.dropped_ids if x != item_id]
    if item_id not in ctx.seed_ids:
        ctx.seed_ids.append(item_id)
    raw_tnid = payload.get("to_node_id")
    if raw_tnid is not None and str(raw_tnid).strip():
        dst = ctx.require_node(raw_tnid)
        ctx.remove_item_everywhere(item_id)
        dst["item_ids"].append(item_id)


def _op_apply_suggestions(ctx: _ClusterEditCtx, payload: dict[str, Any]) -> None:
    raw_groups = payload.get("groups")
    if not isinstance(raw_groups, list) or not raw_groups:
        raise ValueError("apply_suggestions requires a non-empty groups list")
    accept_as_human = bool(payload.get("accept_as_human", True))
    origin_model = str(payload.get("origin_model") or "").strip() or None
    node_owner = "human" if accept_as_human else "agent"
    valid_seeds = set(ctx.seed_ids)
    claimed_items: set[str] = set()
    claimed_children: set[str] = set()
    validated_specs: list[tuple[str, str, list[str], list[str]]] = []
    for entry in raw_groups:
        if not isinstance(entry, dict):
            raise ValueError("each suggested group must be an object")
        lbl = str(entry.get("label") or entry.get("name") or "").strip()
        if not lbl:
            raise ValueError("each suggested group requires a non-empty label")
        desc = str(entry.get("description") or "").strip()[:500]
        iids = list(dict.fromkeys(str(x).strip() for x in (entry.get("item_ids") or []) if str(x or "").strip()))
        cids = list(dict.fromkeys(str(x).strip() for x in (entry.get("child_node_ids") or []) if str(x or "").strip()))
        for iid in iids:
            if iid not in valid_seeds:
                raise ValueError(f"unknown seed item in suggestion: {iid}")
            if iid in claimed_items:
                raise ValueError(f"duplicate item across suggestions: {iid}")
        for cid in cids:
            ctx.require_node(cid, "child node")
            if cid in claimed_children:
                raise ValueError(f"duplicate child node across suggestions: {cid}")
        if cids and ctx.has_ancestor_descendant_pair(cids):
            raise ValueError("suggested child_node_ids cannot contain ancestor and descendant")
        if not iids and not cids:
            raise ValueError(f"suggested group {lbl!r} has no items or child nodes")
        claimed_items.update(iids)
        claimed_children.update(cids)
        validated_specs.append((lbl, desc, iids, cids))
    if len(claimed_children) >= 2 and ctx.has_ancestor_descendant_pair(list(claimed_children)):
        raise ValueError("suggested child_node_ids cannot contain ancestor and descendant across groups")
    parent_specs: list[str | None] = []
    for _lbl, _desc, _iids, cids in validated_specs:
        if cids:
            parents = {ctx.nodes_by_id[cid].get("parent_id") for cid in cids}
            common_parent = next(iter(parents)) if len(parents) == 1 else None
            if common_parent in set(cids) or common_parent in claimed_children:
                common_parent = None
        else:
            common_parent = None
        parent_specs.append(common_parent)
    for (lbl, desc, iids, cids), common_parent in zip(validated_specs, parent_specs):
        for iid in iids:
            ctx.remove_item_everywhere(iid)
        nid = ctx.next_node_id("n")
        ctx.add_node({
            "id": nid,
            "label": lbl,
            "description": desc,
            "parent_id": common_parent,
            "level": 1,
            "owner": node_owner,
            "origin_actor": "agent",
            "origin_model": origin_model,
            "item_ids": iids,
        })
        for cid in cids:
            ctx.nodes_by_id[cid]["parent_id"] = nid


def _op_sync_seeds(ctx: _ClusterEditCtx, _payload: dict[str, Any]) -> None:
    scope = json.loads(ctx.row["scope_json"] or "{}")
    fresh = resolve_cluster_seeds(ctx.ws, ctx.tree["item_type"], scope=scope)
    fresh_ids = [s["id"] for s in fresh]
    existing_all = list(dict.fromkeys([
        *ctx.seed_ids,
        *ctx.dropped_ids,
        *(iid for n in ctx.nodes for iid in (n.get("item_ids") or [])),
    ]))
    alive: set[str] = set(fresh_ids)
    if existing_all:
        ej = json_id_array(existing_all)
        for r in ctx.tx.conn.execute(
            f"SELECT id FROM items WHERE id IN ({JSON_EACH_SQL}) AND retracted = 0 AND check_state != 'rejected'",
            (ej,),
        ).fetchall():
            alive.add(str(r["id"]))
        for r in ctx.tx.conn.execute(
            f"SELECT q.id FROM quotes q JOIN sources s ON s.id = q.source_id "
            f"WHERE q.id IN ({JSON_EACH_SQL}) AND s.kind != 'manuscript' AND q.check_state != 'rejected'",
            (ej,),
        ).fetchall():
            alive.add(str(r["id"]))
    ctx.seed_ids[:] = [sid for sid in ctx.seed_ids if sid in alive]
    seen = set(ctx.seed_ids)
    for fid in fresh_ids:
        if fid not in seen:
            ctx.seed_ids.append(fid)
            seen.add(fid)
    ctx.dropped_ids[:] = [sid for sid in ctx.dropped_ids if sid in alive]
    for n in ctx.nodes:
        n["item_ids"] = [iid for iid in n["item_ids"] if iid in alive]


_CLUSTER_OPS: dict[str, Callable[[_ClusterEditCtx, dict[str, Any]], None]] = {
    "rename_group": _op_rename_group,
    "add_group": _op_add_group,
    "merge_groups": _op_merge_groups,
    "drop_group": _op_drop_group,
    "create_node": _op_create_node,
    "rename_node": _op_rename_node,
    "approve_node": _op_approve_node,
    "dissolve_node": _op_dissolve_node,
    "merge_nodes": _op_merge_nodes,
    "move_item": _op_move_item,
    "reparent_node": _op_reparent_node,
    "drop_item": _op_drop_item,
    "restore_item": _op_restore_item,
    "apply_suggestions": _op_apply_suggestions,
    "sync_seeds": _op_sync_seeds,
}


def edit_cluster(
    ws: Workspace,
    ref: str,
    op: str,
    payload: dict[str, Any],
    *,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Mutate a cluster's dendrogram tree and synced groups (human-only)."""
    if actor != "human":
        raise AuthorityError("editing clusters is human-only")
    with ws.db.transaction(actor="human", tool="cluster_edit", summary=f"cluster {ref} {op}") as tx:
        row = tx.conn.execute("SELECT * FROM clusters WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
        if row is None:
            raise LookupError(f"cluster not found: {ref}")
        handler = _CLUSTER_OPS.get(op)
        if handler is None:
            raise ValueError(f"unknown cluster edit op: {op!r}")
        row_dict = dict(row)
        tree = _normalize_dendrogram(row_dict)
        nodes: list[dict[str, Any]] = tree["nodes"]
        ctx = _ClusterEditCtx(
            ws=ws,
            tx=tx,
            row=row_dict,
            tree=tree,
            nodes=nodes,
            nodes_by_id={str(n["id"]): n for n in nodes},
            seed_ids=tree["seed_ids"],
            dropped_ids=tree["dropped_ids"],
        )
        handler(ctx, payload)
        groups, dropped = ctx.sync_groups()
        tx.update_row(
            "clusters",
            {"id": row["id"]},
            {
                "tree_json": dump_json(tree),
                "groups_json": dump_json(groups),
                "dropped_json": dump_json(dropped),
                "updated_at": now_iso(),
            },
        )
        cluster_id = row["id"]
    return get_cluster(ws, cluster_id)


def rename_cluster(ws: Workspace, ref: str, title: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Rename a cluster's display title while preserving its slug (human-only)."""
    if actor != "human":
        raise AuthorityError("renaming clusters is human-only")
    clean = title.strip()
    if not clean:
        raise ValueError("a cluster needs a title")
    with ws.db.transaction(actor="human", tool="cluster_rename", summary=f"rename cluster {ref}") as tx:
        row = tx.conn.execute("SELECT id, slug FROM clusters WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
        if row is None:
            raise LookupError(f"cluster not found: {ref}")
        tx.update_row("clusters", {"id": row["id"]}, {"title": clean, "updated_at": now_iso()})
        cluster_id = row["id"]
    return get_cluster(ws, cluster_id)


def delete_cluster(ws: Workspace, ref: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete a cluster analysis (human-only; underlying items and quotes are kept)."""
    if actor != "human":
        raise AuthorityError("deleting clusters is human-only")
    with ws.db.transaction(actor="human", tool="cluster_delete", summary=f"delete cluster {ref}") as tx:
        row = tx.conn.execute("SELECT id, slug FROM clusters WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
        if row is None:
            raise LookupError(f"cluster not found: {ref}")
        tx.delete_row("clusters", {"id": row["id"]})
        return {"deleted": True, "id": row["id"], "slug": row["slug"]}

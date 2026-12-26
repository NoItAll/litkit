"""Synthesis services: clusters & codebooks, RQ clusters, 2D paper maps, RQ tracking, open questions, visualizations."""
from __future__ import annotations

import json
from collections import deque
from collections.abc import Callable
from typing import Any

import networkx as nx

from .. import cluster_tree, viz_engine, viz_export, viz_spec
from ..db import AuthorityError, embed_key, require_non_manuscript, promote_record_to_human, require_write_permission
from ..models import Actor, forbid_user_keys, new_provenance, now_iso, short_id
from .knowledge import get_item, list_items
from .search import embedding_settings, resolve_scope
from .sources import get_source, list_sources
from .workspace import Workspace, dump_json, slugify, valid_slug


MAX_CLUSTER_ENTRIES = 2000


def _entry_vectors(ws: Workspace, entries: list[dict[str, Any]]) -> tuple[Any, str]:
    """One vector per entry and the method: stored embeddings (meaning) if every entry has one, else TF-IDF (shared words)."""
    s = embedding_settings(ws)
    hashes = {r["ref_id"]: r["embed_hash"] for r in ws.db.conn.execute("SELECT ref_id, embed_hash FROM search_units WHERE unit_type = 'item'").fetchall()}
    if entries and all(e["id"] in hashes for e in entries):  # quotes are not indexed
        try:
            X, _missing = ws.embeddings.get_vectors(s.provider, s.model, [embed_key(s.provider, s.model, s.doc, hashes[e["id"]]) for e in entries])
        except ValueError:  # vectors of a model whose dimension changed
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
    scope: dict[str, Any] | None = None,
    groups_count: int = 4,
    replace: bool = False,
    actor: Actor = "human",
    session_id: str | None = None,
) -> dict[str, Any]:
    """Group claims, quotes, or human-owned RQs by similarity."""
    clean_slug = valid_slug(slug)
    if kind not in ("claims", "quotes", "rqs"):
        raise ValueError("kind must be claims, quotes, or rqs")
    src_ids = resolve_scope(ws, scope)

    entries: list[dict[str, Any]] = []
    if kind == "quotes":
        q = "SELECT id, text, label, source_id FROM quotes WHERE label != 'critique' AND check_state != 'rejected'"
        params: list[Any] = []
        if src_ids is not None:
            if not src_ids:
                entries = []
            else:
                q += f" AND source_id IN ({', '.join('?' for _ in src_ids)})"
                params.extend(src_ids)
        if src_ids is None or src_ids:
            for r in ws.db.conn.execute(q, params).fetchall():
                entries.append({"id": r["id"], "text": r["text"], "kind": "quote", "type": r["label"] or "quote"})
    elif kind == "rqs":
        for it in list_items(ws, kind="question", owner="human", active_only=True):
            entries.append({"id": it["id"], "text": it["statement"], "kind": "question", "type": "question"})
    else:
        for it in list_items(ws, active_only=True):
            if it["kind"] == "question":
                continue
            if src_ids is not None and it["source_id"] not in src_ids:
                continue
            entries.append({"id": it["id"], "text": it["statement"], "kind": it["kind"], "type": it["kind"]})

    if len(entries) > MAX_CLUSTER_ENTRIES:
        raise ValueError(f"{len(entries)} entries are too many to group (at most {MAX_CLUSTER_ENTRIES}): narrow the filters")
    labels_map = cluster_tree.adhoc_labels(entries) if entries else {}
    X, method = _entry_vectors(ws, entries)
    groups: list[dict[str, Any]] = []
    for idx, rows in enumerate(cluster_tree.group_similar(X, groups_count) if entries else [], 1):
        by_lbl: dict[str, list[str]] = {}
        for i in rows:
            by_lbl.setdefault(labels_map[entries[i]["id"]], []).append(entries[i]["id"])
        groups.append({
            "id": f"g-{idx}",
            "name": f"Group {idx}",
            "owner": actor,
            "labels": [{"name": ln, "owner": actor, "definition": "", "items": by_lbl[ln]} for ln in sorted(by_lbl)],
        })

    ts = now_iso()
    cid = short_id("cl", clean_slug)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="cluster_build", summary=f"cluster {clean_slug}") as tx:
        existing = tx.conn.execute("SELECT id FROM clusters WHERE slug = ?", (clean_slug,)).fetchone()
        if existing is not None:
            if not replace or actor != "human":
                raise ValueError(f"a cluster named {clean_slug!r} exists; choose another title")  # never overwrite the user's edits
            return tx.update_row(
                "clusters",
                {"id": existing["id"]},
                {"kind": kind, "title": title or clean_slug, "scope_json": dump_json(scope or {}), "method": method, "tree_json": "{}", "groups_json": dump_json(groups), "also_in_json": "{}", "dropped_json": "[]", "updated_at": ts},
            )
        return tx.insert_row(
            "clusters",
            {"id": cid, "slug": clean_slug, "kind": kind, "title": title or clean_slug, "scope_json": dump_json(scope or {}), "method": method, "tree_json": "{}", "groups_json": dump_json(groups), "also_in_json": "{}", "dropped_json": "[]", "created_at": ts, "updated_at": ts},
            {"id": cid},
        )


def _find_group_index(groups: list[dict[str, Any]], ref: Any) -> int:
    key = str(ref if ref is not None else "").strip()
    if not key:
        raise ValueError("group identifier is required")
    for idx, g in enumerate(groups):
        if str(g.get("id") or "") == key:
            return idx
    if key.isdigit():
        idx = int(key)
        if 0 <= idx < len(groups):
            return idx
    for idx, g in enumerate(groups):
        if str(g.get("name") or "") == key:
            return idx
    raise LookupError(f"cluster group not found: {ref}")


def get_cluster(ws: Workspace, ref: str) -> dict[str, Any]:
    """Fetch a cluster analysis by id or slug with parsed groups and resolved item/quote snippets."""
    row = ws.db.conn.execute("SELECT * FROM clusters WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"cluster not found: {ref}")
    raw = dict(row)
    scope = json.loads(raw["scope_json"] or "{}")
    groups = json.loads(raw["groups_json"] or "[]")
    dropped = json.loads(raw["dropped_json"] or "[]")

    all_ids: list[str] = []
    seen_ids: set[str] = set()
    for g in groups:
        for lbl in g.get("labels") or []:
            for iid in lbl.get("items") or []:
                if iid not in seen_ids:
                    seen_ids.add(iid)
                    all_ids.append(iid)
    for iid in dropped:
        if iid not in seen_ids:
            seen_ids.add(iid)
            all_ids.append(iid)

    lookup: dict[str, dict[str, Any]] = {}
    if all_ids:
        ph = ", ".join("?" for _ in all_ids)
        if raw["kind"] == "quotes":
            qrows = ws.db.conn.execute(
                f"""SELECT q.id, q.text, q.label, q.source_id, q.page, q.owner, q.check_state, s.slug AS source_slug
                    FROM quotes q
                    LEFT JOIN sources s ON s.id = q.source_id
                    WHERE q.id IN ({ph})""",
                all_ids,
            ).fetchall()
            for qr in qrows:
                lookup[qr["id"]] = {
                    "id": qr["id"],
                    "kind": "quote",
                    "text": qr["text"],
                    "label": qr["label"],
                    "source_id": qr["source_id"],
                    "source_slug": qr["source_slug"] or "",
                    "page": qr["page"],
                    "owner": qr["owner"],
                    "check_state": qr["check_state"],
                }
        else:
            irows = ws.db.conn.execute(
                f"""SELECT i.id, i.kind, i.statement, i.source_id, i.stance, i.owner, i.check_state, s.slug AS source_slug
                    FROM items i
                    LEFT JOIN sources s ON s.id = i.source_id
                    WHERE i.id IN ({ph})""",
                all_ids,
            ).fetchall()
            for ir in irows:
                lookup[ir["id"]] = {
                    "id": ir["id"],
                    "kind": ir["kind"],
                    "statement": ir["statement"],
                    "text": ir["statement"],
                    "source_id": ir["source_id"],
                    "source_slug": ir["source_slug"] or "",
                    "stance": ir["stance"],
                    "owner": ir["owner"],
                    "check_state": ir["check_state"],
                }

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
        "scope": scope,
        "groups": enriched_groups,
        "dropped": dropped,
        "resolved_dropped": [lookup[iid] for iid in dropped if iid in lookup],
    }


def edit_cluster(
    ws: Workspace,
    ref: str,
    op: str,
    payload: dict[str, Any],
    *,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Mutate a cluster's groups (rename_group, merge_groups, move_item, drop_group, add_group; human-only)."""
    if actor != "human":
        raise AuthorityError("editing clusters is human-only")
    with ws.db.transaction(actor="human", tool="cluster_edit", summary=f"cluster {ref} {op}") as tx:
        row = tx.conn.execute("SELECT * FROM clusters WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
        if row is None:
            raise LookupError(f"cluster not found: {ref}")
        groups: list[dict[str, Any]] = json.loads(row["groups_json"] or "[]")
        dropped: list[str] = json.loads(row["dropped_json"] or "[]")

        if op == "rename_group":
            gref = payload.get("group_id") if "group_id" in payload else payload.get("id")
            name = str(payload.get("name") or payload.get("label") or "").strip()
            if not name:
                raise ValueError("rename_group requires non-empty name")
            idx = _find_group_index(groups, gref)
            groups[idx]["name"] = name
            groups[idx]["owner"] = "human"
        elif op == "add_group":
            name = str(payload.get("name") or payload.get("label") or "").strip()
            if not name:
                raise ValueError("add_group requires non-empty name")
            used = {str(g.get("id") or "") for g in groups}
            n = len(groups) + 1
            while f"g-{n}" in used:
                n += 1
            groups.append({"id": f"g-{n}", "name": name, "owner": "human", "labels": []})
        elif op == "merge_groups":
            raw_ids = payload.get("group_ids")
            if isinstance(raw_ids, list) and len(raw_ids) >= 2:
                target_idx = _find_group_index(groups, raw_ids[0])
                source_idxs = [_find_group_index(groups, gid) for gid in raw_ids[1:]]
            else:
                tref = payload.get("target_group_id") if "target_group_id" in payload else payload.get("to_group_id")
                sref = payload.get("source_group_id") if "source_group_id" in payload else payload.get("from_group_id")
                target_idx = _find_group_index(groups, tref)
                source_idxs = [_find_group_index(groups, sref)]
            source_set = {i for i in source_idxs if i != target_idx}
            if not source_set:
                raise ValueError("merge_groups requires at least two distinct groups")
            target = groups[target_idx]
            lbl_by_name = {str(lb.get("name") or ""): lb for lb in target.get("labels") or []}
            for sidx in sorted(source_set):
                for lb in groups[sidx].get("labels") or []:
                    lname = str(lb.get("name") or "")
                    if lname in lbl_by_name:
                        cur_items = list(lbl_by_name[lname].get("items") or [])
                        for iid in lb.get("items") or []:
                            if iid not in cur_items:
                                cur_items.append(iid)
                        lbl_by_name[lname]["items"] = cur_items
                    else:
                        new_lb = {**lb, "items": list(lb.get("items") or [])}
                        target.setdefault("labels", []).append(new_lb)
                        lbl_by_name[lname] = new_lb
            if isinstance(payload.get("name"), str) and payload["name"].strip():
                target["name"] = payload["name"].strip()
            target["owner"] = "human"
            groups = [g for i, g in enumerate(groups) if i not in source_set]
        elif op == "move_item":
            item_id = str(payload.get("item_id") or "").strip()
            if not item_id:
                raise ValueError("move_item requires item_id")
            tref = payload.get("target_group_id") if "target_group_id" in payload else payload.get("to_group_id")
            target_idx = _find_group_index(groups, tref)
            target_label_name = str(payload.get("label") or payload.get("target_label") or "").strip()
            remembered_label = ""
            for g in groups:
                kept_labels: list[dict[str, Any]] = []
                for lb in g.get("labels") or []:
                    items_list = list(lb.get("items") or [])
                    if item_id in items_list:
                        if not remembered_label:
                            remembered_label = str(lb.get("name") or "")
                        items_list = [x for x in items_list if x != item_id]
                        lb["items"] = items_list
                    if lb.get("items"):
                        kept_labels.append(lb)
                g["labels"] = kept_labels
            dropped = [x for x in dropped if x != item_id]

            dst = groups[target_idx]
            dst_labels = dst.setdefault("labels", [])
            chosen: dict[str, Any] | None = None
            if target_label_name:
                chosen = next((lb for lb in dst_labels if lb.get("name") == target_label_name), None)
                if chosen is None:
                    chosen = {"name": target_label_name, "owner": "human", "definition": "", "items": []}
                    dst_labels.append(chosen)
            elif remembered_label and any(lb.get("name") == remembered_label for lb in dst_labels):
                chosen = next(lb for lb in dst_labels if lb.get("name") == remembered_label)
            elif dst_labels:
                chosen = dst_labels[0]
            else:
                chosen = {"name": remembered_label or str(dst.get("name") or "Items"), "owner": "human", "definition": "", "items": []}
                dst_labels.append(chosen)
            if item_id not in chosen["items"]:
                chosen["items"].append(item_id)
            dst["owner"] = "human"
        elif op == "drop_group":
            gref = payload.get("group_id") if "group_id" in payload else payload.get("id")
            idx = _find_group_index(groups, gref)
            removed = groups.pop(idx)
            for lb in removed.get("labels") or []:
                for iid in lb.get("items") or []:
                    if iid not in dropped:
                        dropped.append(iid)
        else:
            raise ValueError(f"unknown cluster edit op: {op!r}")

        tx.update_row(
            "clusters",
            {"id": row["id"]},
            {"groups_json": dump_json(groups), "dropped_json": dump_json(dropped), "updated_at": now_iso()},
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


def save_paper_map(
    ws: Workspace,
    slug: str,
    *,
    title: str,
    x_neg: str,
    x_pos: str,
    y_neg: str,
    y_pos: str,
    summary_mode: str = "default",
    focus: str = "",
    scope: dict[str, Any] | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("creating/updating paper maps is human-only")
    clean_slug = valid_slug(slug)
    axes = {"x": {"neg": x_neg.strip(), "pos": x_pos.strip()}, "y": {"neg": y_neg.strip(), "pos": y_pos.strip()}}
    ts = now_iso()
    mid = short_id("pm", clean_slug)
    with ws.db.transaction(actor="human", tool="paper_map", summary=f"paper-map {clean_slug}") as tx:
        existing = tx.conn.execute("SELECT id FROM paper_maps WHERE slug = ?", (clean_slug,)).fetchone()
        if existing:
            return tx.update_row("paper_maps", {"id": existing["id"]}, {"title": title.strip(), "axes_json": dump_json(axes), "summary_mode": summary_mode, "focus": focus.strip(), "scope_json": dump_json(scope or {}), "updated_at": ts})
        return tx.insert_row(
            "paper_maps",
            {"id": mid, "slug": clean_slug, "title": title.strip(), "axes_json": dump_json(axes), "summary_mode": summary_mode, "focus": focus.strip(), "scope_json": dump_json(scope or {}), "created_at": ts, "updated_at": ts},
            {"id": mid},
        )


def rename_paper_map(ws: Workspace, ref: str, title: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Rename a paper map's display title while preserving its slug (human-only)."""
    if actor != "human":
        raise AuthorityError("renaming paper maps is human-only")
    clean = title.strip()
    if not clean:
        raise ValueError("a paper map needs a title")
    with ws.db.transaction(actor="human", tool="paper_map_rename", summary=f"rename paper map {ref}") as tx:
        row = tx.conn.execute("SELECT * FROM paper_maps WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
        if row is None:
            raise LookupError(f"paper map not found: {ref}")
        updated = tx.update_row("paper_maps", {"id": row["id"]}, {"title": clean, "updated_at": now_iso()})
    return {
        **updated,
        "axes": json.loads(updated["axes_json"] or "{}"),
        "scope": json.loads(updated["scope_json"] or "{}"),
    }


def delete_paper_map(ws: Workspace, ref: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete a saved 2D paper map (human-only)."""
    if actor != "human":
        raise AuthorityError("deleting paper maps is human-only")
    with ws.db.transaction(actor="human", tool="paper_map_delete", summary=f"delete paper map {ref}") as tx:
        row = tx.conn.execute("SELECT id, slug FROM paper_maps WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
        if row is None:
            raise LookupError(f"paper map not found: {ref}")
        tx.delete_row("paper_maps", {"id": row["id"]})
        return {"deleted": True, "id": row["id"], "slug": row["slug"]}


def project_paper_map(ws: Workspace, slug: str) -> dict[str, Any]:
    """Project in-scope non-manuscript sources onto the 2D bipolar axes via TF-IDF cosine projection."""
    row = ws.db.conn.execute("SELECT * FROM paper_maps WHERE slug = ? OR id = ?", (slug, slug)).fetchone()
    if row is None:
        raise LookupError(f"paper map not found: {slug}")
    axes = json.loads(row["axes_json"])
    scope = json.loads(row["scope_json"] or "{}")
    resolved = resolve_scope(ws, scope)
    allowed: set[str] | None = None if resolved is None else set(resolved)
    srcs = [s for s in list_sources(ws, include_manuscripts=False) if allowed is None or s["id"] in allowed]
    summary_mode = str(row["summary_mode"] or "default").strip().lower()
    focus = str(row["focus"] or "").strip()
    targeted: dict[str, str] = {}
    if summary_mode == "targeted" and focus and srcs:
        fslug = slugify(focus)
        sids = [s["id"] for s in srcs]
        ph = ", ".join("?" for _ in sids)
        if fslug != "untitled":
            q = (
                f"SELECT source_id, focus, summary FROM source_summaries "
                f"WHERE source_id IN ({ph}) AND (lower(focus) = lower(?) OR focus_slug = ?)"
            )
            params: list[Any] = [*sids, focus, fslug]
        else:
            q = (
                f"SELECT source_id, focus, summary FROM source_summaries "
                f"WHERE source_id IN ({ph}) AND lower(focus) = lower(?)"
            )
            params = [*sids, focus]
        for sr in ws.db.conn.execute(q, params).fetchall():
            if sr["summary"] and (sr["source_id"] not in targeted or sr["focus"].strip().lower() == focus.lower()):
                targeted[sr["source_id"]] = sr["summary"]
    texts: list[str] = []
    for s in srcs:
        tsum = targeted.get(s["id"])
        if tsum:
            text = " ".join(filter(None, [s["title"], tsum])) or s["slug"]
        else:
            text = " ".join(filter(None, [s["title"], (s.get("card") or {}).get("summary", ""), *(p["value"] for p in s["profile"].values())])) or s["slug"]
        texts.append(text)
    pole_texts = [axes["x"]["neg"], axes["x"]["pos"], axes["y"]["neg"], axes["y"]["pos"]]
    mat = cluster_tree.tfidf(pole_texts + texts)
    points: list[dict[str, Any]] = []
    if srcs and mat.shape[0] == 4 + len(srcs):
        poles, docs = mat[:4], mat[4:]
        xs = (docs @ poles[1]) - (docs @ poles[0])
        ys = (docs @ poles[3]) - (docs @ poles[2])
        for s, x, y in zip(srcs, xs.tolist(), ys.tolist()):
            points.append({"source_id": s["id"], "slug": s["slug"], "title": s["title"], "x": round(float(x), 4), "y": round(float(y), 4)})
    return {"map": {**dict(row), "axes": axes, "scope": scope}, "points": points}


def rq_tracking_summary(ws: Workspace) -> dict[str, Any]:
    """Two-mode RQ tracking: Mode (a) vault rq- coverage vs Mode (b) papers' own RQs."""
    rqs = list_items(ws, kind="question", active_only=True)
    cov_rows = [dict(r) for r in ws.db.conn.execute("SELECT * FROM source_rq_coverage WHERE check_state != 'rejected'").fetchall()]
    paper_rqs = [dict(r) for r in ws.db.conn.execute(
        "SELECT pq.*, q.text AS quote_text, q.page AS quote_page FROM source_paper_rqs pq LEFT JOIN quotes q ON q.id = pq.quote_id WHERE pq.check_state != 'rejected' ORDER BY pq.source_id, pq.created_at"
    ).fetchall()]
    ans_rows = [dict(r) for r in ws.db.conn.execute(
        "SELECT r.src_item_id, r.dst_item_id FROM item_relations r "
        "JOIN items i ON i.id = r.src_item_id "
        "WHERE r.rel = 'answers' AND i.retracted = 0 AND i.check_state != 'rejected'"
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
    """Aggregate open questions across human RQs, agent-proposed RQs, contested pairs, and future-work quotes."""
    dismissed = {r["target_id"] for r in ws.db.conn.execute("SELECT target_id FROM dismissals WHERE kind = 'question'").fetchall()}
    out: list[dict[str, Any]] = []
    for rq in list_items(ws, kind="question", active_only=True):
        out.append({"id": rq["id"], "type": "yours" if rq["owner"] == "human" else "proposed", "owner": rq["owner"], "text": rq["statement"]})
    # Contested pairs
    contested = ws.db.conn.execute(
        "SELECT r.src_item_id, r.dst_item_id, a.statement AS src_stmt, b.statement AS dst_stmt "
        "FROM item_relations r JOIN items a ON a.id = r.src_item_id JOIN items b ON b.id = r.dst_item_id "
        "WHERE r.rel = 'contests' AND a.retracted = 0 AND a.check_state != 'rejected' "
        "AND b.retracted = 0 AND b.check_state != 'rejected'"
    ).fetchall()
    for c in contested:
        qid = short_id("oq-dis", (c["src_item_id"], c["dst_item_id"]), length=8)
        if qid not in dismissed:
            out.append({"id": qid, "type": "disagreement", "owner": "agent", "text": f"{c['src_item_id']} contests {c['dst_item_id']}: {c['src_stmt']} vs {c['dst_stmt']}"})
    # Future-work quotes
    for q in ws.db.conn.execute("SELECT id, source_id, text, owner FROM quotes WHERE label = 'future-work' AND check_state != 'rejected'").fetchall():
        qid = short_id("oq-fw", q["id"], length=8)
        if qid not in dismissed:
            out.append({"id": qid, "type": "future_work", "owner": q["owner"], "text": q["text"], "quote_id": q["id"]})
    # Review grid gaps (human-included papers missing cells for review columns)
    for rrow in ws.db.conn.execute("SELECT id, slug, columns_json FROM reviews WHERE kind = 'review'").fetchall():
        cols = json.loads(rrow["columns_json"] or "[]")
        inc = [x["source_id"] for x in ws.db.conn.execute("SELECT source_id FROM review_inclusions WHERE review_id = ? AND decision = 'include' AND owner = 'human'", (rrow["id"],)).fetchall()]
        for sid in inc:
            for col in cols:
                ck = col.get("key")
                if not ck or col.get("kind") == "profile":
                    continue
                has = ws.db.conn.execute(
                    "SELECT 1 FROM items WHERE review_id = ? AND source_id = ? AND review_col = ? "
                    "AND retracted = 0 AND check_state != 'rejected' LIMIT 1",
                    (rrow["id"], sid, ck),
                ).fetchone()
                if not has:
                    qid = short_id("oq-rg", (rrow["id"], sid, ck), length=8)
                    if qid not in dismissed:
                        out.append({"id": qid, "type": "review_gap", "owner": "agent", "text": f"Review `{rrow['slug']}` missing `{ck}` finding for source `{sid}`"})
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
        cand = f"{clean}-{n}"
        if ws.db.conn.execute("SELECT 1 FROM visualizations WHERE slug = ?", (cand,)).fetchone() is None:
            return cand
        n += 1


def save_viz(
    ws: Workspace,
    slug: str,
    *,
    title: str,
    spec: dict[str, Any],
    scope: dict[str, Any] | None = None,
    source_id: str | None = None,
    collection_id: str | None = None,
    prompt: str = "",
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    clean_slug = valid_slug(slug)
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
    validated = viz_spec.normalize_spec(spec)
    prov = new_provenance(actor, model)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="viz_save", summary=f"viz {clean_slug}") as tx:
        existing = tx.conn.execute("SELECT * FROM visualizations WHERE slug = ?", (clean_slug,)).fetchone()
        vid = existing["id"] if existing else short_id("viz", clean_slug)
        if existing:
            require_write_permission(dict(existing), actor, entity=f"visualization {clean_slug}")
            merged_scope = scope if scope is not None else json.loads(existing["scope_json"] or "{}")
            return tx.update_row(
                "visualizations",
                {"id": vid},
                {
                    "title": title.strip(),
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
        return tx.insert_row(
            "visualizations",
            {"id": vid, "slug": clean_slug, "title": title.strip(), "scope_json": dump_json(scope or {}), "source_id": source_id, "collection_id": collection_id, "prompt": prompt, "spec_json": dump_json(validated), "owner": prov.owner, "origin_actor": prov.origin_actor, "origin_model": prov.origin_model, "created_at": prov.created_at, "updated_at": prov.updated_at, "approved_at": prov.approved_at},
            {"id": vid},
        )


def patch_viz(
    ws: Workspace,
    slug: str,
    *,
    patch: dict[str, Any],
    title: str | None = None,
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
        validated = viz_spec.patch_spec(old_spec, patch)
        new_title = title.strip() if (isinstance(title, str) and title.strip()) else str(validated.get("title") or existing["title"])
        prov = new_provenance(actor, model)
        return tx.update_row(
            "visualizations",
            {"id": existing["id"]},
            {
                "title": new_title,
                "prompt": prompt or existing["prompt"],
                "spec_json": dump_json(validated),
                "owner": prov.owner,
                "updated_at": prov.updated_at,
                "approved_at": (existing["approved_at"] or prov.approved_at) if actor == "human" else existing["approved_at"],
            },
        )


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
    if not title.strip():
        raise ValueError("a visualization needs a title")
    with ws.db.transaction(actor="human", tool="viz_rename", summary=f"rename viz {slug}") as tx:
        row = _viz_row(tx.conn, slug)
        tx.update_row("visualizations", {"id": row["id"]}, {"title": title.strip()})
        return promote_record_to_human(tx, "visualizations", {"id": row["id"]})


def delete_viz(ws: Workspace, slug: str) -> None:
    with ws.db.transaction(actor="human", tool="viz_delete", summary=f"delete viz {slug}") as tx:
        tx.delete_row("visualizations", {"id": _viz_row(tx.conn, slug)["id"]})


def viz_summary(row: dict[str, Any]) -> dict[str, Any]:
    """What an agent needs to know about a saved visualization, without its content."""
    spec = json.loads(row["spec_json"])
    size = {k: len(spec[k]) for k in ("nodes", "edges", "links", "series", "rows", "panels") if isinstance(spec.get(k), list)}
    return {**{k: row[k] for k in ("slug", "title", "owner", "source_id", "collection_id", "prompt", "updated_at") if row[k]}, "kind": spec.get("kind"), **size}


def viz_for_agent(ws: Workspace, slug: str) -> dict[str, Any]:
    """Spec plus how its layout turned out; coordinates are left out, as an agent cannot set or use them."""
    row = _viz_row(ws.db.conn, slug)
    spec = json.loads(row["spec_json"])
    done = viz_engine.compute_viz(spec)
    return {"meta": viz_summary(row), "spec": spec, "layout": {k: done[k] for k in ("effective_layout", "layout_note", "analytics") if done.get(k)}}


def render_viz(ws: Workspace, slug: str, *, fmt: str = "layout") -> Any:
    """Compute NetworkX layout or export standalone SVG / GraphML / JSON for a saved visualization."""
    row = _viz_row(ws.db.conn, slug)
    spec = json.loads(row["spec_json"])
    computed = viz_engine.compute_viz(spec)
    if fmt == "svg":
        return viz_export.export_svg(computed)
    if fmt == "graphml":
        return viz_export.export_graphml(computed)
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

    nodes = []
    for ref in shown:
        node: dict[str, Any] = {"id": ref, "x": pos[ref][0], "y": pos[ref][1], "more": sum(n not in visible for n in neighbours(ref))}
        if ref in papers:
            p = papers[ref]
            node |= {"kind": "paper", "slug": p["slug"], "text": p["title"], "year": p["year"]}
        else:
            it = get_item(ws, ref)
            node |= {
                "kind": it["kind"], "model_type": it["model_type"], "text": it["statement"], "year": papers.get(it["source_id"], {}).get("year"), "owner": it["owner"],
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

"""Hierarchical paper collections: tree queries, CRUD, rename/delete propagation, membership, and offline suggestions."""
from __future__ import annotations

import json
import secrets
from typing import Any

from ..db import (
    AuthorityError,
    JSON_EACH_SQL,
    json_id_array,
    promote_record_to_human,
    require_non_manuscript,
    require_write_permission,
)
from ..models import Actor, new_provenance, now_iso, short_id
from . import screening
from ._common import tree_descendants, tree_path
from .workspace import Workspace, dump_json, refuse_remote

_SCOPE_TABLES = ("reviews", "clusters", "codebooks", "visualizations", "synth_projects", "chats")
_SCOPE_KEYS = ("collections", "sources", "clusters", "codebooks", "studies", "review", "reviews")  # what resolve_scope restricts by

_SLUG_STOP = frozenset({
    "a", "an", "the", "of", "in", "on", "for", "to", "and", "or", "with", "by", "from", "at", "as", "is", "are", "via",
})
_SUGGEST_STOP = _SLUG_STOP | frozenset({
    "this", "that", "these", "those", "their", "into", "over", "about", "using", "used", "based", "paper", "study",
    "work", "data", "results", "methods", "analysis", "model", "models", "have", "been", "were", "will", "which",
})


def _row(ws: Workspace, sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
    r = ws.db.conn.execute(sql, params).fetchone()
    return dict(r) if r is not None else None


def source_collection_map(ws: Workspace) -> dict[str, set[str]]:
    """Map each non-manuscript source_id to its direct collection_ids."""
    out: dict[str, set[str]] = {}
    for sr in ws.db.conn.execute(
        """SELECT sc.collection_id, sc.source_id
           FROM source_collections sc
           JOIN sources s ON s.id = sc.source_id
           WHERE s.kind != 'manuscript'"""
    ).fetchall():
        out.setdefault(sr["source_id"], set()).add(sr["collection_id"])
    return out


def _collection_tree_meta(ws: Workspace) -> tuple[dict[str, dict[str, Any]], dict[str, list[str]], dict[str, set[str]]]:
    """Load all collections, parent->children adjacency, and direct non-manuscript source sets."""
    rows = [dict(r) for r in ws.db.conn.execute("SELECT * FROM collections ORDER BY name").fetchall()]
    by_id = {r["id"]: r for r in rows}
    children: dict[str, list[str]] = {r["id"]: [] for r in rows}
    for r in rows:
        pid = r.get("parent_id")
        if pid and pid in by_id and pid != r["id"]:
            children[pid].append(r["id"])
    direct_sources: dict[str, set[str]] = {r["id"]: set() for r in rows}
    for sr in ws.db.conn.execute(
        """SELECT sc.collection_id, sc.source_id
           FROM source_collections sc
           JOIN sources s ON s.id = sc.source_id
           WHERE s.kind != 'manuscript'"""
    ).fetchall():
        cid = sr["collection_id"]
        if cid in direct_sources:
            direct_sources[cid].add(sr["source_id"])
    return by_id, children, direct_sources


def _collection_path(cid: str, by_id: dict[str, dict[str, Any]]) -> tuple[str, int, list[dict[str, str]]]:
    return tree_path(cid, by_id, sep=" / ", include_self=False)


def _descendant_ids_from_map(root_id: str, children: dict[str, list[str]]) -> list[str]:
    return tree_descendants(root_id, children)


def descendant_collection_ids(ws: Workspace, refs: list[str]) -> list[str]:
    """Expand collection IDs or names recursively to include all descendant sub-collections."""
    if not refs:
        return []
    by_id, children, _ = _collection_tree_meta(ws)
    by_name = {r["name"]: r["id"] for r in by_id.values()}
    result: list[str] = []
    seen: set[str] = set()
    for ref in refs:
        clean = " ".join(str(ref or "").split())
        cid = clean if clean in by_id else by_name.get(clean)
        if not cid:
            continue
        for did in tree_descendants(cid, children):
            if did not in seen:
                seen.add(did)
                result.append(did)
    return result


def _parse_proposal_str_list(val: Any) -> list[str]:
    if isinstance(val, str):
        s = val.strip()
        return [s] if s else []
    if isinstance(val, list):
        return list(dict.fromkeys(x.strip() for x in val if isinstance(x, str) and x.strip()))
    return []


def _extract_collection_proposal_reason(
    row: dict[str, Any],
    after: dict[str, Any],
    add_list: list[str],
    col_name: str,
    col_id: str,
) -> str:
    reasons_raw = after.get("reasons")
    reasons_map = reasons_raw if isinstance(reasons_raw, dict) else {}
    for key in (col_name, col_id):
        val = reasons_map.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    if len(add_list) == 1:
        raw_reason = str(row.get("reason") or "").strip()
        if not raw_reason or raw_reason in (col_name, col_id):
            return ""
        prefix = f"{col_name}: "
        if raw_reason.startswith(prefix):
            return raw_reason[len(prefix):].strip()
        return raw_reason
    return ""


def _open_collection_proposals(
    ws: Workspace,
    by_id: dict[str, dict[str, Any]],
    direct_sources: dict[str, set[str]],
) -> dict[str, list[dict[str, Any]]]:
    """Map each collection_id to open AI-proposed non-manuscript source additions (excluding existing direct members)."""
    by_name = {str(r["name"]): cid for cid, r in by_id.items()}
    rows = ws.db.conn.execute(
        """SELECT p.id, p.target_id, p.after_json, p.reason, p.score,
                  p.origin_actor, p.origin_model, p.created_at, s.id AS source_id
           FROM proposals p
           JOIN sources s ON (s.id = p.target_id OR s.slug = p.target_id)
           WHERE p.status = 'open'
             AND p.kind = 'edit'
             AND p.target_type = 'collections'
             AND s.kind != 'manuscript'
           ORDER BY p.created_at DESC, p.rowid DESC"""
    ).fetchall()
    out: dict[str, list[dict[str, Any]]] = {cid: [] for cid in by_id}
    seen: set[tuple[str, str]] = set()
    for r in rows:
        d = dict(r)
        sid = str(d["source_id"])
        try:
            after = json.loads(d.get("after_json") or "{}")
        except Exception:
            continue
        if not isinstance(after, dict):
            continue
        add_list = _parse_proposal_str_list(after.get("add"))
        if not add_list:
            continue
        for entry in add_list:
            tcid = entry if entry in by_id else by_name.get(entry)
            if not tcid:
                continue
            if sid in direct_sources.get(tcid, set()):
                continue
            key = (sid, tcid)
            if key in seen:
                continue
            seen.add(key)
            col_name = str(by_id[tcid]["name"])
            out[tcid].append({
                "proposal_id": str(d["id"]),
                "source_id": sid,
                "target_collection_id": tcid,
                "reason": _extract_collection_proposal_reason(d, after, add_list, col_name, tcid),
                "score": d.get("score"),
                "origin_actor": str(d.get("origin_actor") or "agent"),
                "origin_model": d.get("origin_model"),
                "created_at": str(d.get("created_at") or ""),
            })
    return out


def list_collections(ws: Workspace) -> list[dict[str, Any]]:
    """List all collections with hierarchy path, depth, direct_count, total_count, and pending proposed counts."""
    by_id, children, direct_sources = _collection_tree_meta(ws)
    proposed_by_col = _open_collection_proposals(ws, by_id, direct_sources)
    out: list[dict[str, Any]] = []
    for cid, row in by_id.items():
        path, depth, _ancestors = tree_path(cid, by_id)
        desc_ids = tree_descendants(cid, children)
        total_srcs: set[str] = set()
        for did in desc_ids:
            total_srcs.update(direct_sources.get(did, set()))
        direct_cnt = len(direct_sources.get(cid, set()))
        total_cnt = len(total_srcs)
        direct_prop_cnt = len(proposed_by_col.get(cid, []))
        total_prop_cnt = sum(len(proposed_by_col.get(did, [])) for did in desc_ids)
        out.append({
            **row,
            "parent_id": row.get("parent_id"),
            "path": path,
            "depth": depth,
            "child_count": len(children.get(cid, [])),
            "direct_count": direct_cnt,
            "total_count": total_cnt,
            "source_count": total_cnt,
            "direct_proposed_count": direct_prop_cnt,
            "proposed_count": total_prop_cnt,
        })
    out.sort(key=lambda c: (c["path"].lower(), c["name"].lower()))
    return out


def get_collection_detail(ws: Workspace, ref: str, *, include_subcollections: bool = True) -> dict[str, Any]:
    """Return full detail for one collection: breadcrumbs, sub-collections, assigned papers, and AI-proposed additions."""
    from .sources import _hydrate_sources_batch

    col = _get_collection_row(ws, ref)
    by_id, children, direct_sources = _collection_tree_meta(ws)
    proposed_by_col = _open_collection_proposals(ws, by_id, direct_sources)
    cid = col["id"]
    path, depth, ancestors = tree_path(cid, by_id)
    desc_ids = tree_descendants(cid, children) if include_subcollections else [cid]
    all_desc_ids = tree_descendants(cid, children)
    total_srcs: set[str] = set()
    for did in all_desc_ids:
        total_srcs.update(direct_sources.get(did, set()))

    sub_list: list[dict[str, Any]] = []
    for child_id in children.get(cid, []):
        crow = by_id[child_id]
        cpath, cdepth, _ = tree_path(child_id, by_id)
        cdesc = tree_descendants(child_id, children)
        ctotal: set[str] = set()
        for d in cdesc:
            ctotal.update(direct_sources.get(d, set()))
        sub_list.append({
            **crow,
            "path": cpath,
            "depth": cdepth,
            "child_count": len(children.get(child_id, [])),
            "direct_count": len(direct_sources.get(child_id, set())),
            "total_count": len(ctotal),
            "source_count": len(ctotal),
            "direct_proposed_count": len(proposed_by_col.get(child_id, [])),
            "proposed_count": sum(len(proposed_by_col.get(d, [])) for d in cdesc),
        })
    sub_list.sort(key=lambda c: c["name"].lower())

    src_via: dict[str, list[str]] = {}
    for did in desc_ids:
        dname = by_id[did]["name"]
        for sid in direct_sources.get(did, set()):
            src_via.setdefault(sid, []).append(dname)

    reasons_by_src_col: dict[tuple[str, str], str] = {}
    if desc_ids:
        for rr in ws.db.conn.execute(
            f"SELECT source_id, collection_id, reason FROM source_collections WHERE collection_id IN ({JSON_EACH_SQL})",
            (json_id_array(desc_ids),),
        ).fetchall():
            rtxt = str(rr["reason"] or "").strip()
            if rtxt:
                reasons_by_src_col[(str(rr["source_id"]), str(rr["collection_id"]))] = rtxt

    sources_out: list[dict[str, Any]] = []
    if src_via:
        sids = sorted(src_via)
        srows = [
            dict(sr)
            for sr in ws.db.conn.execute(
                f"SELECT * FROM sources WHERE id IN ({JSON_EACH_SQL}) AND kind != 'manuscript' ORDER BY year DESC, title ASC",
                (json_id_array(sids),),
            ).fetchall()
        ]
        for hydrated in _hydrate_sources_batch(ws, srows):
            sid_str = str(hydrated["id"])
            direct_here = sid_str in direct_sources.get(cid, set())
            direct_reason = reasons_by_src_col.get((sid_str, cid), "")
            via_reasons: dict[str, str] = {}
            for did in desc_ids:
                rtxt = reasons_by_src_col.get((sid_str, did), "")
                if rtxt:
                    via_reasons[by_id[did]["name"]] = rtxt
            effective_reason = direct_reason or next(iter(via_reasons.values()), "")
            sources_out.append({
                **hydrated,
                "direct_member": direct_here,
                "via_collections": src_via.get(sid_str, []),
                "collection_reason": effective_reason,
                "direct_reason": direct_reason,
                "via_collection_reasons": via_reasons,
            })

    raw_proposed: list[dict[str, Any]] = []
    for did in desc_ids:
        raw_proposed.extend(proposed_by_col.get(did, []))
    proposed_out: list[dict[str, Any]] = []
    if raw_proposed:
        prop_sids = sorted({e["source_id"] for e in raw_proposed})
        prows = [
            dict(sr)
            for sr in ws.db.conn.execute(
                f"SELECT * FROM sources WHERE id IN ({JSON_EACH_SQL}) AND kind != 'manuscript'",
                (json_id_array(prop_sids),),
            ).fetchall()
        ]
        hydrated_by_id = {str(h["id"]): h for h in _hydrate_sources_batch(ws, prows)}
        for entry in raw_proposed:
            hydrated = hydrated_by_id.get(entry["source_id"])
            if hydrated is None:
                continue
            tcid = entry["target_collection_id"]
            tcol = by_id[tcid]
            tpath, _, _ = tree_path(tcid, by_id)
            proposed_out.append({
                **hydrated,
                "proposal_id": entry["proposal_id"],
                "target_collection_id": tcid,
                "target_collection_name": tcol["name"],
                "target_collection_path": tpath,
                "direct_target": tcid == cid,
                "proposed_reason": entry["reason"],
                "proposed_score": entry["score"],
                "proposed_actor": entry["origin_actor"],
                "proposed_model": entry["origin_model"],
                "proposed_created_at": entry["created_at"],
            })
        proposed_out.sort(key=lambda x: str(x.get("title") or "").lower())
        proposed_out.sort(key=lambda x: str(x.get("proposed_created_at") or ""), reverse=True)
        proposed_out.sort(key=lambda x: not bool(x.get("direct_target")))

    return {
        **col,
        "parent_id": col.get("parent_id"),
        "path": path,
        "depth": depth,
        "ancestors": ancestors,
        "child_count": len(sub_list),
        "direct_count": len(direct_sources.get(cid, set())),
        "total_count": len(total_srcs),
        "source_count": len(total_srcs),
        "direct_proposed_count": len(proposed_by_col.get(cid, [])),
        "proposed_count": sum(len(proposed_by_col.get(did, [])) for did in all_desc_ids),
        "children": sub_list,
        "sources": sources_out,
        "proposed_sources": proposed_out,
    }


def _get_collection_row(ws: Workspace, ref: str) -> dict[str, Any]:
    clean = " ".join(str(ref or "").split())
    row = _row(ws, "SELECT * FROM collections WHERE id = ? OR name = ?", (clean, clean))
    if row is None:
        raise LookupError(f"collection not found: {ref}")
    return row


def _resolve_collection_parent(ws: Workspace, parent_ref: str | None, *, self_id: str | None = None) -> str | None:
    if not parent_ref or not str(parent_ref).strip():
        return None
    parent = _get_collection_row(ws, str(parent_ref).strip())
    pid = parent["id"]
    if self_id:
        if pid == self_id:
            raise ValueError("collection cannot be its own parent")
        by_id, _, _ = _collection_tree_meta(ws)
        cur: str | None = pid
        seen: set[str] = set()
        while cur and cur in by_id and cur not in seen:
            if cur == self_id:
                raise ValueError("cannot move collection under one of its own sub-collections")
            seen.add(cur)
            cur = by_id[cur].get("parent_id")
    return pid


def _unique_collection_id(conn: Any, name: str) -> str:
    cid = short_id("col", name)
    while conn.execute("SELECT 1 FROM collections WHERE id = ?", (cid,)).fetchone() is not None:
        cid = short_id("col", f"{name}:{secrets.token_hex(4)}")
    return cid


def _rewrite_collection_refs(
    tx: Any,
    rewrite_list: Any,
    rewrite_reasons: Any,
    *,
    preserve_sole_scope: bool = False,
    dismiss_empty_ts: str | None = None,
) -> None:
    """Rewrite collection references across persisted scopes, source cards, and open proposals."""
    for tbl in _SCOPE_TABLES:
        for r in tx.conn.execute(f'SELECT id, scope_json FROM "{tbl}" WHERE scope_json IS NOT NULL AND scope_json != \'\'').fetchall():
            try:
                scope = json.loads(r["scope_json"] or "{}")
            except Exception:
                continue
            if isinstance(scope, dict) and isinstance(scope.get("collections"), list):
                updated_cols, changed = rewrite_list(scope["collections"])
                if changed and (
                    not preserve_sole_scope
                    or updated_cols
                    or any(scope.get(k) for k in _SCOPE_KEYS if k != "collections")
                ):
                    scope["collections"] = updated_cols
                    tx.update_row(tbl, {"id": r["id"]}, {"scope_json": dump_json(scope)})

    for r in tx.conn.execute("SELECT id, card_json FROM sources WHERE card_json IS NOT NULL AND card_json != ''").fetchall():
        try:
            card = json.loads(r["card_json"] or "{}")
        except Exception:
            continue
        if isinstance(card, dict) and isinstance(card.get("touches_collections"), list):
            updated_tc, changed = rewrite_list(card["touches_collections"])
            if changed:
                card["touches_collections"] = updated_tc
                tx.update_row("sources", {"id": r["id"]}, {"card_json": dump_json(card)})

    for r in tx.conn.execute(
        "SELECT id, status, target_type, after_json FROM proposals WHERE status IN ('open', 'dismissed') AND after_json IS NOT NULL AND after_json != ''",
    ).fetchall():
        try:
            after = json.loads(r["after_json"] or "{}")
        except Exception:
            continue
        if not isinstance(after, dict):
            continue
        changed = False
        if r["target_type"] == "collections":
            for key in ("add", "remove", "collections"):
                val = after.get(key)
                if isinstance(val, list):
                    updated_vals, did_change = rewrite_list(val)
                    if did_change:
                        after[key] = updated_vals
                        changed = True
                elif isinstance(val, str):
                    updated_vals, did_change = rewrite_list([val])
                    if did_change:
                        after[key] = updated_vals
                        changed = True
            if isinstance(after.get("reasons"), dict) and rewrite_reasons(after["reasons"]):
                changed = True
            if changed:
                upd: dict[str, Any] = {"after_json": dump_json(after)}
                if r["status"] == "open" and dismiss_empty_ts is not None and not any(
                    (isinstance(after.get(k), list) and len(after[k]) > 0)
                    or (isinstance(after.get(k), str) and bool(after[k].strip()))
                    for k in ("add", "remove", "collections")
                ):
                    upd["status"] = "dismissed"
                    upd["resolved_at"] = dismiss_empty_ts
                tx.update_row("proposals", {"id": r["id"]}, upd)
        elif r["status"] == "open" and r["target_type"] == "card" and isinstance(after.get("touches_collections"), list):
            updated_tc, did_change = rewrite_list(after["touches_collections"])
            if did_change:
                after["touches_collections"] = updated_tc
                tx.update_row("proposals", {"id": r["id"]}, {"after_json": dump_json(after)})


def _propagate_collection_rename(tx: Any, old_name: str, new_name: str) -> None:
    """Propagate a collection rename into persisted scope_json, card touches_collections, and open proposals."""
    def _replace_list(vals: list[Any]) -> tuple[list[Any], bool]:
        changed = False
        out: list[Any] = []
        seen: set[Any] = set()
        for v in vals:
            nv = new_name if v == old_name else v
            if nv != v:
                changed = True
            if nv not in seen:
                seen.add(nv)
                out.append(nv)
            elif nv == new_name:
                changed = True
        return out, changed

    def _rename_reason(reasons: dict[str, Any]) -> bool:
        if old_name not in reasons:
            return False
        val = reasons.pop(old_name)
        if new_name not in reasons:
            reasons[new_name] = val
        return True

    _rewrite_collection_refs(tx, _replace_list, _rename_reason)


def upsert_collection(
    ws: Workspace,
    name: str,
    description: str = "",
    *,
    parent_id: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("editing collection descriptions is human-only")
    clean = " ".join(name.split())
    if not clean:
        raise ValueError("collection name cannot be empty")
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="collection", summary=f"collection {clean}") as tx:
        existing = _row(ws, "SELECT * FROM collections WHERE name = ?", (clean,))
        resolved_parent = _resolve_collection_parent(ws, parent_id, self_id=existing["id"] if existing else None)
        if existing:
            if parent_id is not None and resolved_parent != existing.get("parent_id"):
                raise ValueError(
                    f"collection {clean!r} already exists under a different parent; use update_collection to move it"
                )
            upd: dict[str, Any] = {"description": description.strip(), "updated_at": ts}
            row = tx.update_row("collections", {"id": existing["id"]}, upd)
        else:
            cid = _unique_collection_id(tx.conn, clean)
            row = tx.insert_row(
                "collections",
                {"id": cid, "parent_id": resolved_parent, "name": clean, "description": description.strip(), "updated_at": ts},
                {"id": cid},
            )
    return next((c for c in list_collections(ws) if c["id"] == row["id"]), row)


def update_collection(
    ws: Workspace,
    ref: str,
    *,
    name: str | None = None,
    description: str | None = None,
    parent_id: str | None = None,
    clear_parent: bool = False,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Rename, reparent, or update description of an existing collection (human-only)."""
    if actor != "human":
        raise AuthorityError("updating collections is human-only")
    with ws.db.transaction(actor="human", tool="collection_update", summary=f"update collection {ref}") as tx:
        col = _get_collection_row(ws, ref)
        old_name = col["name"]
        updates: dict[str, Any] = {"updated_at": now_iso()}
        new_name: str | None = None
        if name is not None:
            clean = " ".join(name.split())
            if not clean:
                raise ValueError("collection name cannot be empty")
            if tx.conn.execute("SELECT 1 FROM collections WHERE name = ? AND id != ?", (clean, col["id"])).fetchone():
                raise ValueError(f"collection name already exists: {clean}")
            updates["name"] = clean
            if clean != old_name:
                new_name = clean
        if description is not None:
            updates["description"] = description.strip()
        if clear_parent:
            updates["parent_id"] = None
        elif parent_id is not None:
            updates["parent_id"] = _resolve_collection_parent(ws, parent_id, self_id=col["id"])
        tx.update_row("collections", {"id": col["id"]}, updates)
        if new_name is not None:
            _propagate_collection_rename(tx, old_name, new_name)
    return next((c for c in list_collections(ws) if c["id"] == col["id"]), col)


def _propagate_collection_delete(tx: Any, col_name: str, col_id: str, ts: str) -> None:
    """Prune deleted collection references from scope_json, source cards, and open proposals.

    A scope's only restriction stays: the dead reference matches nothing, while an empty scope means the whole library.
    """
    dead = {col_name, col_id}

    def _strip_list(vals: list[Any]) -> tuple[list[Any], bool]:
        out = [v for v in vals if v not in dead]
        return out, len(out) != len(vals)

    def _strip_reasons(reasons: dict[str, Any]) -> bool:
        removed = False
        for dk in list(dead):
            if dk in reasons:
                reasons.pop(dk, None)
                removed = True
        return removed

    _rewrite_collection_refs(tx, _strip_list, _strip_reasons, preserve_sole_scope=True, dismiss_empty_ts=ts)


def delete_collection(ws: Workspace, ref: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete a collection, reparenting any direct sub-collections up to its parent (human-only)."""
    if actor != "human":
        raise AuthorityError("deleting collections is human-only")
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="collection_delete", summary=f"delete collection {ref}") as tx:
        col = _get_collection_row(ws, ref)
        new_parent = col.get("parent_id")
        child_rows = tx.conn.execute("SELECT id FROM collections WHERE parent_id = ?", (col["id"],)).fetchall()
        for ch in child_rows:
            tx.update_row("collections", {"id": ch["id"]}, {"parent_id": new_parent, "updated_at": ts})
        for sc in tx.conn.execute(
            "SELECT source_id FROM source_collections WHERE collection_id = ?",
            (col["id"],),
        ).fetchall():
            tx.delete_row("source_collections", {"source_id": sc["source_id"], "collection_id": col["id"]})
        for vz in tx.conn.execute(
            "SELECT id FROM visualizations WHERE collection_id = ?",
            (col["id"],),
        ).fetchall():
            tx.update_row("visualizations", {"id": vz["id"]}, {"collection_id": None})
        _propagate_collection_delete(tx, col["name"], col["id"], ts)
        tx.delete_row("collections", {"id": col["id"]})
    return {"deleted": True, "id": col["id"], "name": col["name"], "reparented_children": len(child_rows)}


def set_source_collections(
    ws: Workspace,
    source_ref: str,
    collection_refs: list[str],
    *,
    reasons: dict[str, str] | None = None,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """Replace the set of collections assigned to a non-manuscript source atomically."""
    from .sources import get_source

    src = get_source(ws, source_ref)
    require_non_manuscript(ws.db.conn, src["id"], what="collections")
    prov = new_provenance(actor, model)
    cleaned_refs = list(dict.fromkeys(" ".join(str(r or "").split()) for r in collection_refs if str(r or "").strip()))
    clean_reasons_in: dict[str, str] = {}
    if isinstance(reasons, dict):
        for k, v in reasons.items():
            ck = " ".join(str(k or "").split())
            if ck:
                cv = " ".join(str(v or "").split()).strip()[:500]
                if cv:
                    refuse_remote({"reason": cv}, where="set_source_collections")
                clean_reasons_in[ck] = cv

    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_collection", summary=f"set collections {src['slug']}") as tx:
        desired_ids: list[str] = []
        id_to_name: dict[str, str] = {}
        for cref in cleaned_refs:
            crow = tx.conn.execute("SELECT * FROM collections WHERE id = ? OR name = ?", (cref, cref)).fetchone()
            if crow is None:
                cid = _unique_collection_id(tx.conn, cref)
                crow = tx.insert_row("collections", {"id": cid, "name": cref, "description": "", "updated_at": prov.created_at}, {"id": cid})
            if crow["id"] not in id_to_name:
                desired_ids.append(crow["id"])
                id_to_name[crow["id"]] = str(crow["name"])
        desired_set = set(desired_ids)

        existing_rows = [
            dict(r)
            for r in tx.conn.execute("SELECT * FROM source_collections WHERE source_id = ?", (src["id"],)).fetchall()
        ]
        existing_map = {r["collection_id"]: r for r in existing_rows}

        for cid, erow in existing_map.items():
            if cid not in desired_set:
                require_write_permission(erow, actor, entity=f"collection membership {src['slug']}:{cid}")
                tx.delete_row("source_collections", {"source_id": src["id"], "collection_id": cid})

        for cid in desired_ids:
            erow = existing_map.get(cid)
            cname = id_to_name.get(cid, "")
            has_reason_override = (cname in clean_reasons_in) or (cid in clean_reasons_in)
            reason_val = clean_reasons_in.get(cname, clean_reasons_in.get(cid, ""))
            if erow:
                if has_reason_override and reason_val != str(erow.get("reason") or ""):
                    require_write_permission(erow, actor, entity=f"collection membership {src['slug']}:{cid}")
                    tx.update_row(
                        "source_collections",
                        {"source_id": src["id"], "collection_id": cid},
                        {"reason": reason_val, "updated_at": prov.updated_at},
                    )
                    if actor == "human":
                        promote_record_to_human(tx, "source_collections", {"source_id": src["id"], "collection_id": cid}, ts=prov.updated_at)
                elif actor == "human" and erow["owner"] != "human":
                    promote_record_to_human(tx, "source_collections", {"source_id": src["id"], "collection_id": cid}, ts=prov.updated_at)
            else:
                tx.insert_row(
                    "source_collections",
                    {
                        "source_id": src["id"],
                        "collection_id": cid,
                        "reason": reason_val if has_reason_override else "",
                        "owner": prov.owner,
                        "origin_actor": prov.origin_actor,
                        "origin_model": prov.origin_model,
                        "created_at": prov.created_at,
                        "updated_at": prov.updated_at,
                        "approved_at": prov.approved_at,
                    },
                    {"source_id": src["id"], "collection_id": cid},
                )
    return get_source(ws, src["id"])


def _overlap_tokens(text: str) -> set[str]:
    return screening.screening_tokens(text, stop_words=_SUGGEST_STOP)


_tokens_stem_match = screening.token_stem_match


def suggest_collections(ws: Workspace, source_ref: str, *, limit: int | None = 10) -> list[dict[str, Any]]:
    """Deterministically rank non-member collections by token & stem overlap with source title and abstract."""
    from .sources import get_source

    src = get_source(ws, source_ref)
    require_non_manuscript(ws.db.conn, src["id"], what="collections")
    abs_info = screening.get_source_abstract(ws, src["id"])
    abstract_text = str(abs_info.get("text") or "")
    src_tokens = _overlap_tokens(f"{src['title']} {abstract_text}")
    if not src_tokens:
        return []

    current = set(src["collections"])
    suggestions: list[dict[str, Any]] = []
    for col in list_collections(ws):
        if col["name"] in current:
            continue
        col_tokens = _overlap_tokens(f"{col['path']} {col['description']}")
        if not col_tokens:
            continue
        matched: list[str] = []
        weight = 0.0
        for ct in sorted(col_tokens):
            if ct in src_tokens:
                matched.append(ct)
                weight += 1.0
            elif any(screening.token_stem_match(ct, st) for st in src_tokens):
                matched.append(ct)
                weight += 0.75
        if not matched:
            continue
        score = round(weight / len(col_tokens), 4)
        reason = screening.pick_verbatim_reason_from_abstract(abstract_text, matched, max_sentences=2, max_chars=500)
        if not reason:
            reason = f"Title matches: {', '.join(matched[:6])}."
        suggestions.append({
            "id": col["id"],
            "name": col["name"],
            "path": col["path"],
            "description": col["description"],
            "score": score,
            "matched_terms": matched[:10],
            "reason": reason,
        })
    suggestions.sort(key=lambda x: (-x["score"], -len(x["matched_terms"]), x["name"]))
    return suggestions if limit is None else suggestions[:limit]


def add_to_collection(
    ws: Workspace,
    ref: str,
    collection_name: str,
    *,
    reason: str | None = None,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    from .sources import get_source

    clean = " ".join(str(collection_name or "").split())
    if not clean:
        raise ValueError("collection name cannot be empty")
    clean_reason = " ".join(str(reason).split()).strip()[:500] if reason is not None else None
    if clean_reason:
        refuse_remote({"reason": clean_reason}, where="add_to_collection")
    src = get_source(ws, ref)
    prov = new_provenance(actor, model)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_collection", summary=f"add {src['slug']} to {clean}") as tx:
        require_non_manuscript(tx.conn, src["id"], what="collections")
        crow = tx.conn.execute("SELECT * FROM collections WHERE id = ? OR name = ?", (clean, clean)).fetchone()
        col = dict(crow) if crow is not None else None
        if col is None:
            cid = _unique_collection_id(tx.conn, clean)
            col = tx.insert_row("collections", {"id": cid, "name": clean, "description": "", "updated_at": prov.created_at}, {"id": cid})
        existing = tx.fetch_one("source_collections", {"source_id": src["id"], "collection_id": col["id"]})
        if existing:
            if clean_reason is not None and clean_reason != str(existing.get("reason") or ""):
                require_write_permission(existing, actor, entity=f"collection membership {src['slug']}:{col['name']}")
                row = tx.update_row(
                    "source_collections",
                    {"source_id": src["id"], "collection_id": col["id"]},
                    {"reason": clean_reason, "updated_at": prov.updated_at},
                )
                if actor == "human":
                    return promote_record_to_human(tx, "source_collections", {"source_id": src["id"], "collection_id": col["id"]}, ts=prov.updated_at)
                return row
            if actor == "human" and existing["owner"] != "human":
                return promote_record_to_human(tx, "source_collections", {"source_id": src["id"], "collection_id": col["id"]}, ts=prov.updated_at)
            return existing
        return tx.insert_row(
            "source_collections",
            {
                "source_id": src["id"],
                "collection_id": col["id"],
                "reason": clean_reason or "",
                "owner": prov.owner,
                "origin_actor": prov.origin_actor,
                "origin_model": prov.origin_model,
                "created_at": prov.created_at,
                "updated_at": prov.updated_at,
                "approved_at": prov.approved_at,
            },
            {"source_id": src["id"], "collection_id": col["id"]},
        )


def set_collection_source_reason(
    ws: Workspace,
    collection_ref: str,
    source_ref: str,
    reason: str,
    *,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Update the persisted relevance explanation for a direct collection membership (human-only)."""
    from .sources import get_source

    if actor != "human":
        raise AuthorityError("editing collection relevance reasons is human-only")
    col = _get_collection_row(ws, collection_ref)
    src = get_source(ws, source_ref)
    require_non_manuscript(ws.db.conn, src["id"], what="collections")
    clean_reason = " ".join(str(reason or "").split()).strip()[:500]
    if clean_reason:
        refuse_remote({"reason": clean_reason}, where="set_collection_source_reason")
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="paper_collection", summary=f"collection reason {src['slug']}:{col['name']}") as tx:
        existing = tx.fetch_one("source_collections", {"source_id": src["id"], "collection_id": col["id"]})
        if existing is None:
            raise LookupError(f"source {src['slug']} is not directly assigned to collection {col['name']}")
        tx.update_row(
            "source_collections",
            {"source_id": src["id"], "collection_id": col["id"]},
            {"reason": clean_reason, "updated_at": ts},
        )
        return promote_record_to_human(tx, "source_collections", {"source_id": src["id"], "collection_id": col["id"]}, ts=ts)


def remove_from_collection(ws: Workspace, ref: str, collection_name: str, *, actor: Actor = "human", session_id: str | None = None) -> None:
    from .sources import get_source

    src = get_source(ws, ref)
    clean = " ".join(str(collection_name or "").split())
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_collection") as tx:
        crow = tx.conn.execute("SELECT * FROM collections WHERE id = ? OR name = ?", (clean, clean)).fetchone()
        if not crow:
            return
        existing = tx.fetch_one("source_collections", {"source_id": src["id"], "collection_id": crow["id"]})
        if not existing:
            return
        require_write_permission(existing, actor, entity=f"collection membership {src['slug']}:{crow['name']}")
        tx.delete_row("source_collections", {"source_id": src["id"], "collection_id": crow["id"]})

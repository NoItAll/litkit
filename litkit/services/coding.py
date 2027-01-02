"""Hierarchical qualitative coding service: codebooks, up-to-3-tier code trees, leaf-only assignments, and AI style guides."""
from __future__ import annotations

import json
import secrets
from collections import defaultdict
from collections.abc import Iterable
from typing import Any

from ..db import (
    AuthorityError,
    JSON_EACH_SQL,
    json_id_array,
    promote_record_to_human,
    require_non_manuscript,
    require_write_permission,
)
from ..models import Actor, canonical_digest, new_provenance, now_iso, short_id
from ._common import tree_path
from ._passage import require_usable_quote
from .knowledge import add_quote
from .sources import get_source
from .workspace import Workspace, dump_json, slugify, unique_slug, valid_slug

MAX_CODE_DEPTH = 3


def resolve_codebook_id(ws: Workspace, ref: str) -> str:
    """Resolve a codebook ID or slug to its canonical ID (lightweight lookup; raises LookupError if missing)."""
    row = ws.db.conn.execute("SELECT id FROM codebooks WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"codebook not found: {ref}")
    return str(row["id"])


def _get_codebook_row(ws: Workspace, ref: str) -> dict[str, Any]:
    row = ws.db.conn.execute("SELECT * FROM codebooks WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"codebook not found: {ref}")
    return dict(row)


def _get_node_row(conn: Any, code_id: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM code_nodes WHERE id = ?", (code_id,)).fetchone()
    if row is None:
        raise LookupError(f"code node not found: {code_id}")
    return dict(row)


def _node_depth(conn: Any, node_id: str | None) -> int:
    """Return depth (1..3) of a code node (0 for None root)."""
    depth = 0
    seen: set[str] = set()
    cur = node_id
    while cur is not None:
        if cur in seen:
            raise ValueError("cycle detected in code hierarchy")
        seen.add(cur)
        row = conn.execute("SELECT parent_id FROM code_nodes WHERE id = ?", (cur,)).fetchone()
        if row is None:
            raise LookupError(f"code node not found: {cur}")
        depth += 1
        cur = row["parent_id"]
    return depth


def _descendant_ids(conn: Any, node_id: str) -> set[str]:
    """Return all descendant node IDs under `node_id` (excluding `node_id` itself)."""
    out: set[str] = set()
    frontier = [node_id]
    while frontier:
        cur = frontier.pop()
        rows = conn.execute("SELECT id FROM code_nodes WHERE parent_id = ?", (cur,)).fetchall()
        for r in rows:
            cid = r["id"]
            if cid not in out:
                out.add(cid)
                frontier.append(cid)
    return out


def _subtree_height(conn: Any, node_id: str) -> int:
    """Return height of subtree rooted at `node_id` (1 for a leaf)."""
    children = [r["id"] for r in conn.execute("SELECT id FROM code_nodes WHERE parent_id = ?", (node_id,)).fetchall()]
    if not children:
        return 1
    return 1 + max(_subtree_height(conn, c) for c in children)


def _has_children(conn: Any, node_id: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM code_nodes WHERE parent_id = ? AND check_state != 'rejected' LIMIT 1",
        (node_id,),
    ).fetchone() is not None


def _has_assignments(conn: Any, node_id: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM code_assignments WHERE code_id = ? AND check_state != 'rejected' LIMIT 1",
        (node_id,),
    ).fetchone() is not None


def _touch_codebook(tx: Any, cb_id: str, ts: str) -> None:
    """Update codebooks.updated_at without logging a revision delta that would cause false Undo conflicts."""
    tx.conn.execute("UPDATE codebooks SET updated_at = ? WHERE id = ?", (ts, cb_id))
    tx.touched_tables.add("codebooks")


def _rejected_subtree_ids(nodes: list[Any]) -> set[str]:
    """Return node IDs that are rejected or have any rejected ancestor."""
    by_id = {n["id"]: n for n in nodes}
    rejected: set[str] = set()
    for n in nodes:
        cur: Any = n
        seen: set[str] = set()
        while cur is not None and cur["id"] not in seen:
            seen.add(cur["id"])
            if cur["check_state"] == "rejected":
                rejected.add(n["id"])
                break
            pid = cur["parent_id"]
            cur = by_id.get(pid) if pid else None
    return rejected


def _ancestor_ids(conn: Any, node_id: str) -> list[str]:
    """Return [node_id, parent_id, ...] up to Tier 1."""
    chain: list[str] = []
    seen: set[str] = set()
    cur: str | None = node_id
    while cur is not None and cur not in seen:
        seen.add(cur)
        row = conn.execute("SELECT id, parent_id FROM code_nodes WHERE id = ?", (cur,)).fetchone()
        if row is None:
            break
        chain.append(row["id"])
        cur = row["parent_id"]
    return chain


def _has_rejected_ancestor(conn: Any, node_id: str) -> bool:
    for aid in _ancestor_ids(conn, node_id):
        row = conn.execute("SELECT check_state FROM code_nodes WHERE id = ?", (aid,)).fetchone()
        if row is not None and row["check_state"] == "rejected":
            return True
    return False


def _guard_no_coded_ancestors(conn: Any, parent_id: str | None) -> None:
    """Raise ValueError if `parent_id` or any ancestor already has active quote assignments."""
    if parent_id is not None and any(_has_assignments(conn, aid) for aid in _ancestor_ids(conn, parent_id)):
        raise ValueError("cannot activate or promote code node whose parent already has quote assignments")


def _verify_node_codebook(node: dict[str, Any], expected_cb_id: str | None) -> None:
    if expected_cb_id is not None and node["codebook_id"] != expected_cb_id:
        raise LookupError(f"code node {node['id']} not found in codebook {expected_cb_id}")


def _unique_codebook_slug(ws: Workspace, base: str) -> str:
    return unique_slug(ws.db.conn, "codebooks", base)


def _check_unique_sibling_name(conn: Any, codebook_id: str, parent_id: str | None, name: str, *, exclude_id: str | None = None) -> None:
    low = name.strip().lower()
    rows = conn.execute(
        "SELECT id, name FROM code_nodes WHERE codebook_id = ? AND parent_id IS ?",
        (codebook_id, parent_id),
    ).fetchall()
    for r in rows:
        if r["id"] != exclude_id and str(r["name"]).strip().lower() == low:
            raise ValueError(f"sibling code {name!r} already exists under this parent")


def _delete_code_nodes_ordered(tx: Any, node_ids: Iterable[str]) -> None:
    """Delete assignments first, then code nodes deepest-first so Undo restores parents before children/assignments."""
    ordered_nodes = sorted(dict.fromkeys(node_ids), key=lambda nid: _node_depth(tx.conn, nid), reverse=True)
    for nid in ordered_nodes:
        for arow in tx.conn.execute("SELECT quote_id FROM code_assignments WHERE code_id = ?", (nid,)).fetchall():
            tx.delete_row("code_assignments", {"code_id": nid, "quote_id": arow["quote_id"]})
    for nid in ordered_nodes:
        tx.delete_row("code_nodes", {"id": nid})


def _node_sig(name: str, definition: str, parent_id: str | None) -> str:
    return canonical_digest({"name": name, "definition": definition, "parent_id": parent_id})


def _assignment_sig(code_id: str, quote_id: str, note: str) -> str:
    return canonical_digest({"code_id": code_id, "quote_id": quote_id, "note": note})


def create_codebook(
    ws: Workspace,
    title: str,
    *,
    slug: str | None = None,
    description: str = "",
    scope: dict[str, Any] | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Create a new hierarchical qualitative codebook (human-only)."""
    if actor != "human":
        raise AuthorityError("creating codebooks is human-only")
    clean_title = " ".join(str(title or "").split())
    if not clean_title:
        raise ValueError("codebook title cannot be empty")
    clean_slug = valid_slug(slug) if slug and slug.strip() else _unique_codebook_slug(ws, clean_title)
    if ws.db.conn.execute("SELECT 1 FROM codebooks WHERE slug = ?", (clean_slug,)).fetchone():
        raise ValueError(f"codebook slug already exists: {clean_slug}")
    ts = now_iso()
    cb_id = short_id("cb", {"slug": clean_slug, "ts": ts})
    with ws.db.transaction(actor="human", tool="codebook_create", summary=f"codebook {clean_slug}") as tx:
        tx.insert_row(
            "codebooks",
            {
                "id": cb_id,
                "slug": clean_slug,
                "title": clean_title,
                "description": description.strip(),
                "scope_json": dump_json(scope or {}),
                "created_at": ts,
                "updated_at": ts,
            },
            {"id": cb_id},
        )
    return get_codebook(ws, cb_id)


def update_codebook(
    ws: Workspace,
    ref: str,
    *,
    title: str | None = None,
    description: str | None = None,
    scope: dict[str, Any] | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("updating codebooks is human-only")
    cb = _get_codebook_row(ws, ref)
    updates: dict[str, Any] = {"updated_at": now_iso()}
    if title is not None:
        clean = " ".join(title.split())
        if not clean:
            raise ValueError("codebook title cannot be empty")
        updates["title"] = clean
    if description is not None:
        updates["description"] = description.strip()
    if scope is not None:
        updates["scope_json"] = dump_json(scope)
    with ws.db.transaction(actor="human", tool="codebook_update", summary=f"update codebook {cb['slug']}") as tx:
        tx.update_row("codebooks", {"id": cb["id"]}, updates)
    return get_codebook(ws, cb["id"])


def delete_codebook(ws: Workspace, ref: str, *, actor: Actor = "human") -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("deleting codebooks is human-only")
    cb = _get_codebook_row(ws, ref)
    with ws.db.transaction(actor="human", tool="codebook_delete", summary=f"delete codebook {cb['slug']}") as tx:
        node_ids = [
            r["id"]
            for r in tx.conn.execute("SELECT id FROM code_nodes WHERE codebook_id = ?", (cb["id"],)).fetchall()
        ]
        _delete_code_nodes_ordered(tx, node_ids)
        tx.delete_row("codebooks", {"id": cb["id"]})
    return {"deleted": True, "id": cb["id"], "slug": cb["slug"]}


_PENDING_ASSIGN_SQL = "((ca.owner = 'agent' AND ca.check_state = 'unchecked') OR ca.check_state = 'expired')"


def is_pending_assignment(a: Any) -> bool:
    """Return True when a code assignment needs human review (unchecked AI or expired)."""
    st = a["check_state"] if isinstance(a, dict) else a["check_state"]
    return (a["owner"] == "agent" and st == "unchecked") or st == "expired"


def _codebook_assignment_stats(
    conn: Any,
    cb_id: str,
    *,
    rej_ids: set[str],
    allowed_source_ids: set[str] | None = None,
) -> dict[str, int]:
    """Aggregate live non-manuscript assignment counts for one codebook, optionally restricted to allowed_source_ids."""
    if allowed_source_ids is not None and not allowed_source_ids:
        return {"assignment_count": 0, "pending_ai_count": 0, "source_count": 0, "pending_source_count": 0}
    params: list[Any] = [cb_id]
    clauses: list[str] = []
    if allowed_source_ids is not None:
        clauses.append(f" AND q.source_id IN ({JSON_EACH_SQL})")
        params.append(json_id_array(sorted(allowed_source_ids)))
    if rej_ids:
        clauses.append(f" AND ca.code_id NOT IN ({JSON_EACH_SQL})")
        params.append(json_id_array(sorted(rej_ids)))
    row = conn.execute(
        f"""SELECT
             COUNT(*) AS total,
             SUM(CASE WHEN {_PENDING_ASSIGN_SQL} THEN 1 ELSE 0 END) AS pending_ai,
             COUNT(DISTINCT q.source_id) AS source_count,
             COUNT(DISTINCT CASE WHEN {_PENDING_ASSIGN_SQL} THEN q.source_id END) AS pending_source_count
           FROM code_assignments ca
           JOIN code_nodes cn ON cn.id = ca.code_id
           JOIN quotes q ON q.id = ca.quote_id
           JOIN sources s ON s.id = q.source_id
           WHERE cn.codebook_id = ? AND ca.check_state != 'rejected' AND q.check_state != 'rejected'
             AND s.kind != 'manuscript'{''.join(clauses)}""",
        params,
    ).fetchone()
    if row is None:
        return {"assignment_count": 0, "pending_ai_count": 0, "source_count": 0, "pending_source_count": 0}
    return {
        "assignment_count": int(row["total"] or 0),
        "pending_ai_count": int(row["pending_ai"] or 0),
        "source_count": int(row["source_count"] or 0),
        "pending_source_count": int(row["pending_source_count"] or 0),
    }


def list_codebooks(ws: Workspace) -> list[dict[str, Any]]:
    rows = ws.db.conn.execute("SELECT * FROM codebooks ORDER BY updated_at DESC, slug").fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        cb_id = r["id"]
        nodes = ws.db.conn.execute(
            "SELECT id, parent_id, owner, check_state FROM code_nodes WHERE codebook_id = ?",
            (cb_id,),
        ).fetchall()
        rej_ids = _rejected_subtree_ids(nodes)
        active_nodes = [n for n in nodes if n["id"] not in rej_ids]
        active_parents = {n["parent_id"] for n in active_nodes if n["parent_id"]}
        leaf_count = sum(1 for n in active_nodes if n["id"] not in active_parents)
        pending_ai_nodes = sum(1 for n in active_nodes if n["owner"] == "agent" and n["check_state"] == "unchecked")
        counts = _codebook_assignment_stats(ws.db.conn, cb_id, rej_ids=rej_ids)
        out.append({
            **dict(r),
            "scope": json.loads(r["scope_json"] or "{}"),
            "node_count": len(active_nodes),
            "leaf_count": leaf_count,
            "pending_ai_nodes": pending_ai_nodes,
            **counts,
        })
    return out


def _promote_ancestors(tx: Any, code_id: str, ts: str) -> None:
    """Promote any agent-owned code_node along `code_id`'s ancestor chain to human ownership."""
    for aid in _ancestor_ids(tx.conn, code_id):
        nrow = tx.fetch_one("code_nodes", {"id": aid})
        if nrow is not None and (nrow["owner"] != "human" or nrow["check_state"] != "checked"):
            _guard_no_coded_ancestors(tx.conn, nrow["parent_id"])
            promote_record_to_human(
                tx,
                "code_nodes",
                {"id": aid},
                check_sig=_node_sig(nrow["name"], nrow["definition"], nrow["parent_id"]),
                check_note="" if nrow["check_state"] == "rejected" else None,
                ts=ts,
            )


def add_code_node(
    ws: Workspace,
    codebook_ref: str,
    name: str,
    *,
    parent_id: str | None = None,
    definition: str = "",
    color: str = "",
    sort_order: int | None = None,
    migrate_parent_quotes: bool = False,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """Create a code node at tier 1, 2, or 3 (max depth 3; preserves leaf-only quote invariant)."""
    cb = _get_codebook_row(ws, codebook_ref)
    clean_name = " ".join(str(name or "").split())
    if not clean_name:
        raise ValueError("code name cannot be empty")
    clean_def = str(definition or "").strip()
    clean_color = str(color or "").strip()
    clean_parent = str(parent_id).strip() if parent_id else None

    prov = new_provenance(actor, model)
    cid = short_id("cd", {"cb": cb["id"], "parent": clean_parent, "name": clean_name.lower(), "ts": prov.created_at, "nonce": secrets.token_hex(4)})
    sig = _node_sig(clean_name, clean_def, clean_parent)

    with ws.db.transaction(actor=actor, session_id=session_id, tool="code_node_add", summary=f"code {cb['slug']}: {clean_name}") as tx:
        if clean_parent is not None:
            prow = _get_node_row(tx.conn, clean_parent)
            if prow["codebook_id"] != cb["id"]:
                raise ValueError("parent code belongs to a different codebook")
            if actor == "agent" and _has_rejected_ancestor(tx.conn, clean_parent):
                raise ValueError("cannot add a child under a rejected code")
            _guard_no_coded_ancestors(tx.conn, prow["parent_id"])
            pdepth = _node_depth(tx.conn, clean_parent)
            if pdepth >= MAX_CODE_DEPTH:
                raise ValueError(f"maximum coding hierarchy depth is {MAX_CODE_DEPTH} tiers")
            if _has_assignments(tx.conn, clean_parent):
                if actor != "human":
                    raise ValueError("cannot add a child under a leaf code that already has coded passages")
                if not migrate_parent_quotes:
                    raise ValueError("parent code already has coded passages; enable migrate_parent_quotes to move them into the new child code")

        _check_unique_sibling_name(tx.conn, cb["id"], clean_parent, clean_name)

        eff_sort = sort_order
        if eff_sort is None:
            mx = tx.conn.execute(
                "SELECT COALESCE(MAX(sort_order), -1) FROM code_nodes WHERE codebook_id = ? AND parent_id IS ?",
                (cb["id"], clean_parent),
            ).fetchone()[0]
            eff_sort = int(mx) + 1

        node = tx.insert_row(
            "code_nodes",
            {
                "id": cid,
                "codebook_id": cb["id"],
                "parent_id": clean_parent,
                "name": clean_name,
                "definition": clean_def,
                "color": clean_color,
                "sort_order": int(eff_sort),
                "owner": prov.owner,
                "origin_actor": prov.origin_actor,
                "origin_model": prov.origin_model,
                "created_at": prov.created_at,
                "updated_at": prov.updated_at,
                "approved_at": prov.approved_at,
                "check_state": "checked" if actor == "human" else "unchecked",
                "check_sig": sig if actor == "human" else None,
            },
            {"id": cid},
        )
        if clean_parent is not None and migrate_parent_quotes and actor == "human":
            old_assigns = [
                dict(r)
                for r in tx.conn.execute("SELECT * FROM code_assignments WHERE code_id = ?", (clean_parent,)).fetchall()
            ]
            for a in old_assigns:
                tx.delete_row("code_assignments", {"code_id": clean_parent, "quote_id": a["quote_id"]})
                tx.insert_row(
                    "code_assignments",
                    {
                        **a,
                        "code_id": cid,
                        "updated_at": prov.updated_at,
                        "check_sig": _assignment_sig(cid, a["quote_id"], a["note"]) if a["check_state"] in ("checked", "rejected") else a["check_sig"],
                    },
                    {"code_id": cid, "quote_id": a["quote_id"]},
                )
        if actor == "human" and clean_parent is not None:
            _promote_ancestors(tx, clean_parent, prov.updated_at)
        _touch_codebook(tx, cb["id"], prov.updated_at)
    return node


def update_code_node(
    ws: Workspace,
    code_id: str,
    *,
    name: str | None = None,
    definition: str | None = None,
    color: str | None = None,
    sort_order: int | None = None,
    parent_id: Any = ...,  # sentinel: ... means unchanged, None means move to Tier 1
    codebook_id: str | None = None,
    actor: Actor = "human",
    session_id: str | None = None,
) -> dict[str, Any]:
    """Update a code node's metadata or parent (enforces max depth 3, leaf-only, and human ownership)."""
    expected_cb_id = _get_codebook_row(ws, codebook_id)["id"] if codebook_id is not None else None
    ts = now_iso()
    with ws.db.transaction(actor=actor, session_id=session_id, tool="code_node_update", summary=f"edit code {code_id}") as tx:
        node = _get_node_row(tx.conn, code_id)
        _verify_node_codebook(node, expected_cb_id)
        require_write_permission(node, actor, entity=f"code {node['name']}")
        if actor == "agent" and _has_rejected_ancestor(tx.conn, code_id):
            raise ValueError("cannot update a rejected code or a code under a rejected ancestor")
        cb_id = node["codebook_id"]

        new_parent = node["parent_id"] if parent_id is ... else (str(parent_id).strip() if parent_id else None)
        new_name = node["name"] if name is None else " ".join(str(name).split())
        if not new_name:
            raise ValueError("code name cannot be empty")
        new_def = node["definition"] if definition is None else str(definition).strip()
        new_color = node["color"] if color is None else str(color).strip()
        new_sort = node["sort_order"] if sort_order is None else int(sort_order)

        if new_parent != node["parent_id"]:
            if new_parent is not None:
                if new_parent == code_id or new_parent in _descendant_ids(tx.conn, code_id):
                    raise ValueError("cannot move a code under itself or one of its descendants")
                prow = _get_node_row(tx.conn, new_parent)
                if prow["codebook_id"] != cb_id:
                    raise ValueError("cannot move a code to a different codebook")
                if actor == "agent" and _has_rejected_ancestor(tx.conn, new_parent):
                    raise ValueError("cannot move a code under a rejected code")
                _guard_no_coded_ancestors(tx.conn, new_parent)
                pdepth = _node_depth(tx.conn, new_parent)
            else:
                pdepth = 0
            sub_h = _subtree_height(tx.conn, code_id)
            if pdepth + sub_h > MAX_CODE_DEPTH:
                raise ValueError(f"moving this code would exceed maximum depth of {MAX_CODE_DEPTH} tiers")
        elif actor == "human" and new_parent is not None:
            _guard_no_coded_ancestors(tx.conn, new_parent)

        _check_unique_sibling_name(tx.conn, cb_id, new_parent, new_name, exclude_id=code_id)
        sig = _node_sig(new_name, new_def, new_parent)
        updates: dict[str, Any] = {
            "parent_id": new_parent,
            "name": new_name,
            "definition": new_def,
            "color": new_color,
            "sort_order": new_sort,
            "updated_at": ts,
        }
        updated = tx.update_row("code_nodes", {"id": code_id}, updates)
        if actor == "human":
            updated = promote_record_to_human(
                tx,
                "code_nodes",
                {"id": code_id},
                check_sig=sig,
                check_note="" if node["check_state"] == "rejected" else None,
                ts=ts,
            )
            if new_parent is not None:
                _promote_ancestors(tx, new_parent, ts)
        _touch_codebook(tx, cb_id, ts)
    return updated


def check_code_node(
    ws: Workspace,
    code_id: str,
    verdict: str,
    *,
    note: str = "",
    codebook_id: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("checking codes is human-only")
    if verdict not in ("accept", "reject"):
        raise ValueError("verdict must be accept or reject")
    expected_cb_id = _get_codebook_row(ws, codebook_id)["id"] if codebook_id is not None else None
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="code_node_check", summary=f"{verdict} code {code_id}") as tx:
        node = _get_node_row(tx.conn, code_id)
        _verify_node_codebook(node, expected_cb_id)
        sig = _node_sig(node["name"], node["definition"], node["parent_id"])
        if verdict == "accept":
            _guard_no_coded_ancestors(tx.conn, node["parent_id"])
            updated = promote_record_to_human(tx, "code_nodes", {"id": code_id}, check_sig=sig, check_note=note.strip(), ts=ts)
            if node["parent_id"] is not None:
                _promote_ancestors(tx, node["parent_id"], ts)
        else:
            updated = tx.update_row(
                "code_nodes",
                {"id": code_id},
                {"check_state": "rejected", "check_sig": sig, "check_note": note.strip() or None, "updated_at": ts},
            )
        _touch_codebook(tx, node["codebook_id"], ts)
    return updated


def delete_code_node(
    ws: Workspace,
    code_id: str,
    *,
    codebook_id: str | None = None,
    actor: Actor = "human",
    session_id: str | None = None,
) -> dict[str, Any]:
    expected_cb_id = _get_codebook_row(ws, codebook_id)["id"] if codebook_id is not None else None
    ts = now_iso()
    with ws.db.transaction(actor=actor, session_id=session_id, tool="code_node_delete", summary=f"delete code {code_id}") as tx:
        node = _get_node_row(tx.conn, code_id)
        _verify_node_codebook(node, expected_cb_id)
        require_write_permission(node, actor, entity=f"code {node['name']}")
        desc_ids = _descendant_ids(tx.conn, code_id)
        subtree_ids = [code_id, *desc_ids]
        if actor != "human":
            for did in desc_ids:
                dnode = _get_node_row(tx.conn, did)
                require_write_permission(dnode, actor, entity=f"descendant code {dnode['name']}")
            for aid in subtree_ids:
                for arow in tx.conn.execute("SELECT * FROM code_assignments WHERE code_id = ?", (aid,)).fetchall():
                    require_write_permission(dict(arow), actor, entity=f"code assignment {aid}:{arow['quote_id']}")
        _delete_code_nodes_ordered(tx, subtree_ids)
        _touch_codebook(tx, node["codebook_id"], ts)
    return {"deleted": True, "id": code_id, "name": node["name"]}


def _merge_memos(dst_note: str, src_note: str) -> str:
    a = str(dst_note or "").strip()
    b = str(src_note or "").strip()
    if not a:
        return b
    if not b or b == a:
        return a
    return f"{a}\n\n{b}"


def merge_code_nodes(
    ws: Workspace,
    source_ids: list[str],
    target_id: str,
    *,
    codebook_id: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Merge one or more leaf codes into a target leaf code (human-only, preserving leaf-only invariant)."""
    if actor != "human":
        raise AuthorityError("merging codes is human-only")
    expected_cb_id = _get_codebook_row(ws, codebook_id)["id"] if codebook_id is not None else None
    clean_sources = [sid for sid in dict.fromkeys(source_ids) if sid and sid != target_id]
    if not clean_sources:
        raise ValueError("select at least one distinct source code to merge")

    ts = now_iso()
    with ws.db.transaction(actor="human", tool="code_merge", summary=f"merge into {target_id}") as tx:
        target = _get_node_row(tx.conn, target_id)
        _verify_node_codebook(target, expected_cb_id)
        if _has_children(tx.conn, target_id):
            raise ValueError("merge target must be a leaf code")
        _guard_no_coded_ancestors(tx.conn, target["parent_id"])
        for sid in clean_sources:
            snode = _get_node_row(tx.conn, sid)
            _verify_node_codebook(snode, expected_cb_id)
            if snode["codebook_id"] != target["codebook_id"]:
                raise ValueError("cannot merge codes across different codebooks")
            if _has_children(tx.conn, sid):
                raise ValueError(f"code {snode['name']!r} has sub-codes; merge leaf codes directly")
            if target_id in _descendant_ids(tx.conn, sid):
                raise ValueError(f"cannot merge ancestor code {snode['name']!r} into its descendant")
        for sid in clean_sources:
            if tx.fetch_one("code_nodes", {"id": sid}) is None:
                continue
            assigns = [dict(r) for r in tx.conn.execute("SELECT * FROM code_assignments WHERE code_id = ?", (sid,)).fetchall()]
            for a in assigns:
                existing = tx.fetch_one("code_assignments", {"code_id": target_id, "quote_id": a["quote_id"]})
                if existing is None:
                    tx.insert_row(
                        "code_assignments",
                        {
                            **a,
                            "code_id": target_id,
                            "updated_at": ts,
                            "check_sig": _assignment_sig(target_id, a["quote_id"], a["note"]) if a["check_state"] in ("checked", "rejected") else a["check_sig"],
                        },
                        {"code_id": target_id, "quote_id": a["quote_id"]},
                    )
                else:
                    merged_note = _merge_memos(existing["note"], a["note"])
                    pk_dst = {"code_id": target_id, "quote_id": a["quote_id"]}
                    src_approved = a["owner"] == "human" and a["check_state"] == "checked"
                    dst_approved = existing["owner"] == "human" and existing["check_state"] == "checked"
                    qrow = tx.fetch_one("quotes", {"id": a["quote_id"]})
                    quote_live = qrow is not None and qrow["check_state"] != "rejected"
                    if src_approved and not dst_approved and quote_live:
                        if merged_note != existing["note"]:
                            tx.update_row("code_assignments", pk_dst, {"note": merged_note, "updated_at": ts})
                        promote_record_to_human(
                            tx,
                            "code_assignments",
                            pk_dst,
                            check_sig=_assignment_sig(target_id, a["quote_id"], merged_note),
                            check_note="",
                            cascade_quote_ids=[a["quote_id"]],
                            ts=ts,
                        )
                    elif merged_note != existing["note"]:
                        upd_dst: dict[str, Any] = {"note": merged_note, "updated_at": ts}
                        if existing["check_state"] in ("checked", "rejected"):
                            upd_dst["check_sig"] = _assignment_sig(target_id, a["quote_id"], merged_note)
                        tx.update_row("code_assignments", pk_dst, upd_dst)
                tx.delete_row("code_assignments", {"code_id": sid, "quote_id": a["quote_id"]})
            desc_ids = _descendant_ids(tx.conn, sid)
            _delete_code_nodes_ordered(tx, [sid, *desc_ids])
        _promote_ancestors(tx, target_id, ts)
        _touch_codebook(tx, target["codebook_id"], ts)
    return get_codebook(ws, target["codebook_id"])


def assign_code(
    ws: Workspace,
    codebook_ref: str,
    quote_id: str,
    code_id: str,
    *,
    note: str = "",
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """Assign a verbatim quote to a leaf code (enforces leaf-only, non-manuscript, and human authority)."""
    cb = _get_codebook_row(ws, codebook_ref)
    clean_note = str(note or "").strip()
    prov = new_provenance(actor, model)
    sig = _assignment_sig(code_id, quote_id, clean_note)

    with ws.db.transaction(actor=actor, session_id=session_id, tool="code_assign", summary=f"code {quote_id} -> {code_id}") as tx:
        node = _get_node_row(tx.conn, code_id)
        if node["codebook_id"] != cb["id"]:
            raise ValueError("code does not belong to this codebook")
        if _has_children(tx.conn, code_id):
            raise ValueError(f"quotes can only be assigned to leaf codes ({node['name']!r} has sub-codes)")
        if actor == "agent" and _has_rejected_ancestor(tx.conn, code_id):
            raise ValueError("cannot assign quotes to a rejected code or under a rejected ancestor")
        _guard_no_coded_ancestors(tx.conn, node["parent_id"])

        require_usable_quote(
            ws,
            tx.conn,
            quote_id,
            actor=actor,
            what="coding",
            forbid_abstract_for_agent=False,
            not_found_exc=LookupError,
            not_found_msg=f"quote not found: {quote_id}",
            critique_msg="critique passages cannot be assigned to codes",
            rejected_msg=(
                f"quote {quote_id} was rejected by you and cannot be coded"
                if actor == "agent"
                else f"quote {quote_id} is rejected and cannot be coded"
            ),
        )

        existing = tx.fetch_one("code_assignments", {"code_id": code_id, "quote_id": quote_id})
        if existing is not None:
            require_write_permission(existing, actor, entity=f"coding {code_id}:{quote_id}")
            updates: dict[str, Any] = {"note": clean_note or existing["note"], "updated_at": prov.updated_at}
            if actor == "human":
                res = tx.update_row("code_assignments", {"code_id": code_id, "quote_id": quote_id}, updates)
                res = promote_record_to_human(
                    tx,
                    "code_assignments",
                    {"code_id": code_id, "quote_id": quote_id},
                    check_sig=_assignment_sig(code_id, quote_id, res["note"]),
                    check_note="" if existing["check_state"] == "rejected" else None,
                    cascade_quote_ids=[quote_id],
                    ts=prov.updated_at,
                )
                _promote_ancestors(tx, code_id, prov.updated_at)
            else:
                res = tx.update_row("code_assignments", {"code_id": code_id, "quote_id": quote_id}, updates)
        else:
            res = tx.insert_row(
                "code_assignments",
                {
                    "code_id": code_id,
                    "quote_id": quote_id,
                    "note": clean_note,
                    "owner": prov.owner,
                    "origin_actor": prov.origin_actor,
                    "origin_model": prov.origin_model,
                    "created_at": prov.created_at,
                    "updated_at": prov.updated_at,
                    "approved_at": prov.approved_at,
                    "check_state": "checked" if actor == "human" else "unchecked",
                    "check_sig": sig if actor == "human" else None,
                },
                {"code_id": code_id, "quote_id": quote_id},
            )
            if actor == "human":
                promote_record_to_human(
                    tx,
                    "code_assignments",
                    {"code_id": code_id, "quote_id": quote_id},
                    check_sig=sig,
                    cascade_quote_ids=[quote_id],
                    ts=prov.updated_at,
                )
                _promote_ancestors(tx, code_id, prov.updated_at)
        _touch_codebook(tx, cb["id"], prov.updated_at)
    return res


def assign_passage(
    ws: Workspace,
    codebook_ref: str,
    source_ref: str,
    text: str,
    *,
    code_id: str | None = None,
    new_path: list[str] | None = None,
    definition: str = "",
    page: int | None = None,
    lines: list[int] | None = None,
    speaker: str = "",
    note: str = "",
    actor: Actor = "human",
) -> dict[str, Any]:
    """Atomically verify/save a verbatim passage as a quote and assign it to a leaf code (human-only)."""
    if actor != "human":
        raise AuthorityError("direct passage coding is human-only")
    cb = _get_codebook_row(ws, codebook_ref)
    src = get_source(ws, source_ref)
    require_non_manuscript(ws.db.conn, src["id"], what="coding")

    # Pre-validate target code / path before disk/PDF quote verification to preserve error precedence.
    if not code_id:
        pre_parts = [" ".join(str(p or "").split()) for p in (new_path or []) if str(p or "").strip()]
        if not pre_parts:
            raise ValueError("either code_id or a non-empty new_path (1..3 tiers) is required")
        if len(pre_parts) > MAX_CODE_DEPTH:
            raise ValueError(f"maximum coding hierarchy depth is {MAX_CODE_DEPTH} tiers")
    elif _has_children(ws.db.conn, code_id):
        raise ValueError("quotes can only be assigned to leaf codes")

    clean_text = " ".join(text.split())
    if not clean_text:
        raise ValueError("quote text cannot be empty")

    # Verify verbatim passage & compute PDF rects BEFORE opening the BEGIN IMMEDIATE write transaction.
    from .knowledge import _verify_quote_full

    is_transcript = src["kind"] == "transcript"
    verified_quote = _verify_quote_full(
        ws,
        src,
        clean_text,
        None if is_transcript else page,
        lines=lines if is_transcript else None,
        speaker=speaker,
        actor="human",
    )

    target_code_id = code_id
    with ws.db.transaction(actor="human", tool="code_passage", summary=f"code passage in {src['slug']}") as tx:
        if not target_code_id:
            parts = [" ".join(str(p or "").split()) for p in (new_path or []) if str(p or "").strip()]
            if not parts:
                raise ValueError("either code_id or a non-empty new_path (1..3 tiers) is required")
            if len(parts) > MAX_CODE_DEPTH:
                raise ValueError(f"maximum coding hierarchy depth is {MAX_CODE_DEPTH} tiers")
            cur_parent: str | None = None
            for idx, part in enumerate(parts):
                is_last = idx == len(parts) - 1
                sibs = tx.conn.execute(
                    "SELECT id, name FROM code_nodes WHERE codebook_id = ? AND parent_id IS ?",
                    (cb["id"], cur_parent),
                ).fetchall()
                low_part = part.lower()
                row = next((r for r in sibs if str(r["name"]).strip().lower() == low_part), None)
                if row is not None:
                    cur_parent = row["id"]
                else:
                    created = add_code_node(
                        ws,
                        cb["id"],
                        part,
                        parent_id=cur_parent,
                        definition=definition if is_last else "",
                        actor="human",
                    )
                    cur_parent = created["id"]
            target_code_id = cur_parent

        assert target_code_id is not None
        if _has_children(tx.conn, target_code_id):
            raise ValueError("quotes can only be assigned to leaf codes")

        q = add_quote(
            ws,
            src["id"],
            clean_text,
            locator_type="line" if is_transcript else "page",
            page=None if is_transcript else page,
            lines=lines if is_transcript else None,
            speaker=speaker,
            _verified=verified_quote,
            actor="human",
        )
        assignment = assign_code(ws, cb["id"], q["id"], target_code_id, note=note, actor="human")
    return {"quote": q, "assignment": assignment, "code_id": target_code_id, "codebook_id": cb["id"]}


def unassign_code(
    ws: Workspace,
    code_id: str,
    quote_id: str,
    *,
    codebook_id: str | None = None,
    actor: Actor = "human",
    session_id: str | None = None,
) -> dict[str, Any]:
    expected_cb_id = _get_codebook_row(ws, codebook_id)["id"] if codebook_id is not None else None
    ts = now_iso()
    with ws.db.transaction(actor=actor, session_id=session_id, tool="code_unassign", summary=f"unassign {quote_id} from {code_id}") as tx:
        node = _get_node_row(tx.conn, code_id)
        _verify_node_codebook(node, expected_cb_id)
        row = tx.fetch_one("code_assignments", {"code_id": code_id, "quote_id": quote_id})
        if row is None:
            raise LookupError(f"code assignment not found: {code_id}:{quote_id}")
        require_write_permission(row, actor, entity=f"coding {code_id}:{quote_id}")
        tx.delete_row("code_assignments", {"code_id": code_id, "quote_id": quote_id})
        _touch_codebook(tx, node["codebook_id"], ts)
    return {"deleted": True, "code_id": code_id, "quote_id": quote_id}


def move_assignment(
    ws: Workspace,
    from_code_id: str,
    quote_id: str,
    to_code_id: str,
    *,
    note: str | None = None,
    codebook_id: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Re-assign a quote from one leaf code to another leaf code in the same codebook (human-only)."""
    if actor != "human":
        raise AuthorityError("moving code assignments is human-only")
    expected_cb_id = _get_codebook_row(ws, codebook_id)["id"] if codebook_id is not None else None
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="code_move_assignment", summary=f"move {quote_id} -> {to_code_id}") as tx:
        src_node = _get_node_row(tx.conn, from_code_id)
        dst_node = _get_node_row(tx.conn, to_code_id)
        _verify_node_codebook(src_node, expected_cb_id)
        _verify_node_codebook(dst_node, expected_cb_id)
        if src_node["codebook_id"] != dst_node["codebook_id"]:
            raise ValueError("source and target codes must belong to the same codebook")
        if _has_children(tx.conn, to_code_id):
            raise ValueError("target code must be a leaf code")
        _guard_no_coded_ancestors(tx.conn, dst_node["parent_id"])
        old = tx.fetch_one("code_assignments", {"code_id": from_code_id, "quote_id": quote_id})
        if old is None:
            raise LookupError(f"code assignment not found: {from_code_id}:{quote_id}")
        qrow = tx.fetch_one("quotes", {"id": quote_id})
        if qrow is None or qrow["check_state"] == "rejected":
            raise ValueError(f"cannot move assignment for missing or rejected quote {quote_id}")
        eff_note = old["note"] if note is None else str(note).strip()
        dst_pk = {"code_id": to_code_id, "quote_id": quote_id}
        if from_code_id == to_code_id:
            target_note = eff_note
            was_rejected = old["check_state"] == "rejected"
            if target_note != old["note"]:
                tx.update_row("code_assignments", dst_pk, {"note": target_note, "updated_at": ts})
        else:
            tx.delete_row("code_assignments", {"code_id": from_code_id, "quote_id": quote_id})
            existing_dst = tx.fetch_one("code_assignments", dst_pk)
            if existing_dst is not None:
                target_note = eff_note if note is not None else (existing_dst["note"] or old["note"])
                was_rejected = existing_dst["check_state"] == "rejected"
                if target_note != existing_dst["note"]:
                    tx.update_row("code_assignments", dst_pk, {"note": target_note, "updated_at": ts})
            else:
                target_note = eff_note
                was_rejected = old["check_state"] == "rejected"
                target_sig = _assignment_sig(to_code_id, quote_id, target_note)
                tx.insert_row(
                    "code_assignments",
                    {
                        **old,
                        "code_id": to_code_id,
                        "note": target_note,
                        "owner": "human",
                        "updated_at": ts,
                        "approved_at": old.get("approved_at") or ts,
                        "check_state": "checked",
                        "check_sig": target_sig,
                        **({"check_note": ""} if was_rejected else {}),
                    },
                    dst_pk,
                )
        target_sig = _assignment_sig(to_code_id, quote_id, target_note)
        res = promote_record_to_human(
            tx,
            "code_assignments",
            dst_pk,
            check_sig=target_sig,
            check_note="" if was_rejected else None,
            cascade_quote_ids=[quote_id],
            ts=ts,
        )
        _promote_ancestors(tx, to_code_id, ts)
        _touch_codebook(tx, dst_node["codebook_id"], ts)
    return res


def check_assignments(
    ws: Workspace,
    pairs: list[tuple[str, str]],
    verdict: str,
    *,
    note: str = "",
    codebook_id: str | None = None,
    actor: Actor = "human",
) -> list[dict[str, Any]]:
    """Approve or reject one or more code assignments (human-only; approval cascades to quote & ancestor codes)."""
    if actor != "human":
        raise AuthorityError("checking code assignments is human-only")
    if verdict not in ("accept", "reject"):
        raise ValueError("verdict must be accept or reject")
    if not pairs:
        return []
    expected_cb_id = _get_codebook_row(ws, codebook_id)["id"] if codebook_id is not None else None
    ts = now_iso()
    out: list[dict[str, Any]] = []
    touched_cbs: set[str] = set()
    with ws.db.transaction(actor="human", tool="code_check", summary=f"{verdict} {len(pairs)} coding(s)") as tx:
        for code_id, quote_id in pairs:
            row = tx.fetch_one("code_assignments", {"code_id": code_id, "quote_id": quote_id})
            if row is None:
                raise LookupError(f"code assignment not found: {code_id}:{quote_id}")
            node = _get_node_row(tx.conn, code_id)
            _verify_node_codebook(node, expected_cb_id)
            touched_cbs.add(node["codebook_id"])
            sig = _assignment_sig(code_id, quote_id, row["note"])
            if verdict == "accept":
                if _has_children(tx.conn, code_id):
                    raise ValueError(f"quotes can only be assigned to leaf codes ({node['name']!r} has sub-codes)")
                _guard_no_coded_ancestors(tx.conn, node["parent_id"])
                qrow = tx.fetch_one("quotes", {"id": quote_id})
                if qrow is None or qrow["check_state"] == "rejected":
                    raise ValueError(f"cannot accept assignment for missing or rejected quote {quote_id}")
                updated = promote_record_to_human(
                    tx,
                    "code_assignments",
                    {"code_id": code_id, "quote_id": quote_id},
                    check_sig=sig,
                    check_note=note.strip(),
                    cascade_quote_ids=[quote_id],
                    ts=ts,
                )
                _promote_ancestors(tx, code_id, ts)
            else:
                updated = tx.update_row(
                    "code_assignments",
                    {"code_id": code_id, "quote_id": quote_id},
                    {"check_state": "rejected", "check_sig": sig, "check_note": note.strip() or None, "updated_at": ts},
                )
            out.append(updated)
        for cb_id in touched_cbs:
            _touch_codebook(tx, cb_id, ts)
    return out


def _build_codebook_tree_and_matrix(
    raw_nodes: list[dict[str, Any]],
    children_map: dict[str | None, list[dict[str, Any]]],
    depth_map: dict[str, int],
    path_map: dict[str, str],
    direct_active: dict[str, list[dict[str, Any]]],
    rej_node_ids: set[str],
    sources_seen: dict[str, dict[str, Any]],
    assignments: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, Any], dict[str, Any]]:
    """Build nested tree, ordered flat nodes, coding matrix, and codebook stats."""
    def _collect_desc_assigns(nid: str) -> list[dict[str, Any]]:
        res = list(direct_active.get(nid, ()))
        for ch in children_map.get(nid, ()):
            res.extend(_collect_desc_assigns(ch["id"]))
        return res

    enriched_by_id: dict[str, dict[str, Any]] = {}
    for n in raw_nodes:
        nid = n["id"]
        is_leaf = not any(ch["check_state"] != "rejected" for ch in children_map.get(nid, ()))
        rolled = _collect_desc_assigns(nid)
        per_src: dict[str, int] = defaultdict(int)
        for a in rolled:
            per_src[a["source_id"]] += 1
        pending_total = sum(1 for a in rolled if is_pending_assignment(a))
        enriched_by_id[nid] = {
            **n,
            "depth": depth_map[nid],
            "is_leaf": is_leaf,
            "path": path_map[nid],
            "direct_count": len(direct_active.get(nid, ())),
            "total_count": len(rolled),
            "pending_count": pending_total,
            "source_count": len(per_src),
            "per_source_counts": dict(per_src),
        }

    def _build_tree(pid: str | None) -> list[dict[str, Any]]:
        return [{**enriched_by_id[n["id"]], "children": _build_tree(n["id"])} for n in children_map.get(pid, ())]

    tree = _build_tree(None)
    ordered_nodes: list[dict[str, Any]] = []

    def _flatten(nodes_list: list[dict[str, Any]]) -> None:
        for item in nodes_list:
            ordered_nodes.append({k: v for k, v in item.items() if k != "children"})
            _flatten(item["children"])

    _flatten(tree)

    active_nodes = [n for n in ordered_nodes if n["id"] not in rej_node_ids]
    matrix_sources = sorted(sources_seen.values(), key=lambda x: x["slug"])
    matrix_rows = [
        {
            "code_id": n["id"],
            "name": n["name"],
            "path": n["path"],
            "depth": n["depth"],
            "is_leaf": n["is_leaf"],
            "total_count": n["total_count"],
            "counts": {s["id"]: n["per_source_counts"].get(s["id"], 0) for s in matrix_sources},
        }
        for n in active_nodes
    ]
    active_assignments = [
        a for a in assignments
        if a["check_state"] != "rejected" and a["quote_check_state"] != "rejected" and a["code_id"] not in rej_node_ids
    ]
    stats = {
        "node_count": len(active_nodes),
        "leaf_count": sum(1 for n in active_nodes if n["is_leaf"]),
        "max_depth": max((n["depth"] for n in active_nodes), default=0),
        "assignment_count": len(active_assignments),
        "pending_ai_count": sum(1 for a in active_assignments if is_pending_assignment(a)),
        "rejected_count": sum(1 for a in assignments if a["check_state"] == "rejected"),
        "source_count": len(matrix_sources),
    }
    return ordered_nodes, tree, {"sources": matrix_sources, "rows": matrix_rows}, stats


def get_codebook(ws: Workspace, ref: str, *, source_id: str | None = None, include_rejected: bool = True) -> dict[str, Any]:
    """Return full codebook structure: flat nodes, nested 3-tier tree, resolved assignments, and coding matrix."""
    cb = _get_codebook_row(ws, ref)
    cb_id = cb["id"]
    raw_nodes = [
        dict(r)
        for r in ws.db.conn.execute(
            "SELECT * FROM code_nodes WHERE codebook_id = ? ORDER BY sort_order, name",
            (cb_id,),
        ).fetchall()
    ]
    rej_node_ids = _rejected_subtree_ids(raw_nodes)
    if not include_rejected and rej_node_ids:
        raw_nodes = [n for n in raw_nodes if n["id"] not in rej_node_ids]
    by_id = {n["id"]: n for n in raw_nodes}
    children_map: dict[str | None, list[dict[str, Any]]] = defaultdict(list)
    for n in raw_nodes:
        children_map[n["parent_id"]].append(n)

    depth_map: dict[str, int] = {}
    path_map: dict[str, str] = {}
    for n in raw_nodes:
        path_str, depth_val, _ = tree_path(n["id"], by_id, sep=" › ")
        depth_map[n["id"]] = depth_val
        path_map[n["id"]] = path_str

    clauses = ["cn.codebook_id = ?"]
    params: list[Any] = [cb_id]
    if source_id:
        srow = ws.db.conn.execute(
            "SELECT id FROM sources WHERE id = ? OR slug = ?",
            (source_id, source_id),
        ).fetchone()
        clauses.append("q.source_id = ?")
        params.append(srow["id"] if srow is not None else source_id)
    if not include_rejected:
        clauses.append("ca.check_state != 'rejected'")
        clauses.append("q.check_state != 'rejected'")
        if rej_node_ids:
            clauses.append(f"ca.code_id NOT IN ({JSON_EACH_SQL})")
            params.append(json_id_array(sorted(rej_node_ids)))

    arows = ws.db.conn.execute(
        f"""SELECT ca.*,
                   q.text AS quote_text, q.source_id, q.locator_type, q.locator,
                   q.page, q.lines_json, q.speaker, q.block_id,
                   q.owner AS quote_owner, q.check_state AS quote_check_state,
                   s.slug AS source_slug, s.title AS source_title, s.kind AS source_kind
            FROM code_assignments ca
            JOIN code_nodes cn ON cn.id = ca.code_id
            JOIN quotes q ON q.id = ca.quote_id
            JOIN sources s ON s.id = q.source_id
            WHERE {' AND '.join(clauses)}
            ORDER BY s.slug, COALESCE(q.page, 0), COALESCE(q.lines_json, ''), ca.created_at""",
        params,
    ).fetchall()

    assignments: list[dict[str, Any]] = []
    direct_active: dict[str, list[dict[str, Any]]] = defaultdict(list)
    sources_seen: dict[str, dict[str, Any]] = {}

    for r in arows:
        d = dict(r)
        lines = json.loads(d["lines_json"]) if d.get("lines_json") else None
        entry = {
            "code_id": d["code_id"],
            "code_name": by_id[d["code_id"]]["name"],
            "code_path": path_map[d["code_id"]],
            "quote_id": d["quote_id"],
            "note": d["note"],
            "owner": d["owner"],
            "origin_actor": d["origin_actor"],
            "origin_model": d["origin_model"],
            "created_at": d["created_at"],
            "updated_at": d["updated_at"],
            "approved_at": d["approved_at"],
            "check_state": d["check_state"],
            "check_note": d["check_note"],
            "quote_check_state": d["quote_check_state"],
            "quote_text": d["quote_text"],
            "source_id": d["source_id"],
            "source_slug": d["source_slug"],
            "source_title": d["source_title"],
            "source_kind": d["source_kind"],
            "locator_type": d["locator_type"],
            "locator": d["locator"],
            "page": d["page"],
            "lines": lines,
            "speaker": d["speaker"] or "",
            "block_id": d["block_id"],
        }
        assignments.append(entry)
        if d["check_state"] != "rejected" and d["quote_check_state"] != "rejected" and d["code_id"] not in rej_node_ids:
            direct_active[d["code_id"]].append(entry)
            sources_seen[d["source_id"]] = {
                "id": d["source_id"],
                "slug": d["source_slug"],
                "title": d["source_title"],
                "kind": d["source_kind"],
            }

    ordered_nodes, tree, matrix, stats = _build_codebook_tree_and_matrix(
        raw_nodes, children_map, depth_map, path_map, direct_active, rej_node_ids, sources_seen, assignments,
    )
    return {
        **cb,
        "scope": json.loads(cb["scope_json"] or "{}"),
        "nodes": ordered_nodes,
        "tree": tree,
        "assignments": assignments,
        "matrix": matrix,
        "stats": stats,
    }


def style_guide(ws: Workspace, codebook_ref: str, *, max_examples: int = 3) -> dict[str, Any]:
    """Compact coding-style guide for AI agents: hierarchy, leaf rules, definitions, human examples, and rejected notes."""
    cb = get_codebook(ws, codebook_ref, include_rejected=True)
    rej_node_ids = _rejected_subtree_ids(cb["nodes"])
    assigns_by_code: dict[str, list[dict[str, Any]]] = defaultdict(list)
    rejected_examples: list[dict[str, Any]] = []
    for a in cb["assignments"]:
        if a["check_state"] == "rejected":
            if len(rejected_examples) < 15:
                rejected_examples.append({
                    "code_id": a["code_id"],
                    "code_path": a["code_path"],
                    "quote_id": a["quote_id"],
                    "source_slug": a["source_slug"],
                    "quote_text": a["quote_text"][:200],
                    "check_note": a["check_note"] or "",
                })
        elif a["quote_check_state"] != "rejected" and a["code_id"] not in rej_node_ids:
            assigns_by_code[a["code_id"]].append(a)

    code_rows: list[dict[str, Any]] = []
    human_examples: list[dict[str, Any]] = []
    leaf_word_lens: list[int] = []
    for n in cb["nodes"]:
        if n["id"] in rej_node_ids:
            continue
        if n["is_leaf"]:
            leaf_word_lens.append(len(n["name"].split()))
        exs = []
        # Prefer human-owned examples first
        ordered_a = sorted(assigns_by_code.get(n["id"], ()), key=lambda x: (0 if x["owner"] == "human" else 1, x["created_at"]))
        for a in ordered_a[:max_examples]:
            exs.append({
                "quote_id": a["quote_id"],
                "source_slug": a["source_slug"],
                "speaker": a["speaker"],
                "locator": a["locator"],
                "owner": a["owner"],
                "text": a["quote_text"][:200],
                "note": a["note"],
            })
        row = {
            "id": n["id"],
            "parent_id": n["parent_id"],
            "depth": n["depth"],
            "is_leaf": n["is_leaf"],
            "name": n["name"],
            "path": n["path"],
            "definition": n["definition"],
            "owner": n["owner"],
            "count": n["total_count"],
            "examples": exs,
        }
        code_rows.append(row)
        if n["is_leaf"]:
            h_ex = next((e for e in exs if e["owner"] == "human"), None)
            if h_ex and len(human_examples) < 15:
                human_examples.append({"code_id": n["id"], "path": n["path"], "definition": n["definition"], "example": h_ex})

    avg_words = round(sum(leaf_word_lens) / len(leaf_word_lens), 1) if leaf_word_lens else 0.0
    max_depth = max((n["depth"] for n in code_rows), default=0)
    active_leaf_count = sum(1 for n in code_rows if n["is_leaf"])
    guidance = (
        f"Codebook '{cb['title']}' ({active_leaf_count} leaf codes, max depth {max_depth}/3, "
        f"avg {avg_words} words/leaf). Assign quotes STRICTLY to leaf codes (is_leaf=true) after verifying "
        "verbatim quotes via litkit_quote. Never modify human-owned codes or assignments; respect rejected_examples."
    )
    return {
        "id": cb["id"],
        "slug": cb["slug"],
        "title": cb["title"],
        "description": cb["description"],
        "max_depth_used": max_depth,
        "max_depth_allowed": MAX_CODE_DEPTH,
        "leaf_only": True,
        "avg_code_words": avg_words,
        "guidance": guidance,
        "codes": code_rows,
        "human_examples": human_examples,
        "rejected_examples": rejected_examples,
    }


def source_quote_codes(ws: Workspace, source_ref: str) -> dict[str, Any]:
    """Return all coded quotes and quote->codebook paths for a source (for Reader margin pills & Codes tab)."""
    src = get_source(ws, source_ref)
    rows = ws.db.conn.execute(
        """SELECT ca.*,
                  cn.codebook_id, cn.name AS code_name, cn.color AS code_color,
                  cb.slug AS codebook_slug, cb.title AS codebook_title,
                  q.text AS quote_text, q.locator_type, q.locator, q.page, q.lines_json, q.speaker, q.block_id,
                  q.check_state AS quote_check_state
           FROM code_assignments ca
           JOIN quotes q ON q.id = ca.quote_id
           JOIN code_nodes cn ON cn.id = ca.code_id
           JOIN codebooks cb ON cb.id = cn.codebook_id
           WHERE q.source_id = ?
           ORDER BY COALESCE(q.page, 0), COALESCE(q.lines_json, ''), ca.created_at""",
        (src["id"],),
    ).fetchall()

    # Build path & rejected-subtree caches per codebook touched
    cb_ids = {r["codebook_id"] for r in rows}
    path_cache: dict[str, str] = {}
    rej_node_ids: set[str] = set()
    for cb_id in cb_ids:
        nodes = {
            n["id"]: dict(n)
            for n in ws.db.conn.execute(
                "SELECT id, parent_id, name, check_state FROM code_nodes WHERE codebook_id = ?",
                (cb_id,),
            ).fetchall()
        }
        rej_node_ids.update(_rejected_subtree_ids(list(nodes.values())))
        for nid in nodes:
            path_cache[nid], _, _ = tree_path(nid, nodes, sep=" › ")

    by_quote: dict[str, list[dict[str, Any]]] = defaultdict(list)
    entries: list[dict[str, Any]] = []
    for r in rows:
        d = dict(r)
        if d["code_id"] in rej_node_ids:
            continue
        lines = json.loads(d["lines_json"]) if d.get("lines_json") else None
        item = {
            "codebook_id": d["codebook_id"],
            "codebook_slug": d["codebook_slug"],
            "codebook_title": d["codebook_title"],
            "code_id": d["code_id"],
            "code_name": d["code_name"],
            "code_color": d["code_color"] or "",
            "path": path_cache.get(d["code_id"], d["code_name"]),
            "quote_id": d["quote_id"],
            "quote_text": d["quote_text"],
            "locator_type": d["locator_type"],
            "locator": d["locator"],
            "page": d["page"],
            "lines": lines,
            "speaker": d["speaker"] or "",
            "block_id": d["block_id"],
            "note": d["note"],
            "owner": d["owner"],
            "origin_actor": d["origin_actor"],
            "origin_model": d["origin_model"],
            "check_state": d["check_state"],
            "check_note": d["check_note"],
            "quote_check_state": d["quote_check_state"],
        }
        entries.append(item)
        if d["check_state"] != "rejected" and d["quote_check_state"] != "rejected":
            by_quote[d["quote_id"]].append(item)

    return {"source_id": src["id"], "slug": src["slug"], "by_quote": dict(by_quote), "assignments": entries}


def _pending_agent_assignment_rows(ws: Workspace) -> list[Any]:
    """Pending (unchecked AI or expired) code assignments on live non-manuscript quotes, excluding rejected subtrees."""
    rows = ws.db.conn.execute(
        f"""SELECT ca.code_id, cn.codebook_id, q.source_id
           FROM code_assignments ca
           JOIN code_nodes cn ON cn.id = ca.code_id
           JOIN quotes q ON q.id = ca.quote_id
           JOIN sources s ON s.id = q.source_id
           WHERE {_PENDING_ASSIGN_SQL}
             AND q.check_state != 'rejected' AND s.kind != 'manuscript'"""
    ).fetchall()
    if not rows:
        return []
    rej_ids: set[str] = set()
    for cb_id in {r["codebook_id"] for r in rows}:
        nodes = ws.db.conn.execute(
            "SELECT id, parent_id, check_state FROM code_nodes WHERE codebook_id = ?",
            (cb_id,),
        ).fetchall()
        rej_ids.update(_rejected_subtree_ids(nodes))
    return [r for r in rows if r["code_id"] not in rej_ids]


def pending_source_ids_by_codebook(ws: Workspace) -> dict[str, set[str]]:
    """Map codebook_id to non-manuscript source_ids with pending (unchecked AI or expired) code assignments."""
    out: dict[str, set[str]] = defaultdict(set)
    for r in _pending_agent_assignment_rows(ws):
        out[r["codebook_id"]].add(r["source_id"])
    return dict(out)


def pending_codebook_checks(
    ws: Workspace,
    *,
    source_collections: dict[str, set[str]] | None = None,
) -> list[dict[str, Any]]:
    """Return codebooks with pending assignments (unchecked AI or expired) or unchecked AI code nodes in one pass."""
    cbs = ws.db.conn.execute("SELECT id, slug, title FROM codebooks ORDER BY updated_at DESC, slug").fetchall()
    if not cbs:
        return []
    nodes_by_cb: dict[str, list[Any]] = defaultdict(list)
    for n in ws.db.conn.execute("SELECT id, codebook_id, parent_id, owner, check_state FROM code_nodes").fetchall():
        nodes_by_cb[n["codebook_id"]].append(n)
    rej_by_cb: dict[str, set[str]] = {}
    pending_nodes_by_cb: dict[str, int] = {}
    for cb in cbs:
        cb_id = cb["id"]
        nodes = nodes_by_cb.get(cb_id, ())
        rej = _rejected_subtree_ids(nodes)
        rej_by_cb[cb_id] = rej
        pending_nodes_by_cb[cb_id] = sum(
            1 for n in nodes if n["id"] not in rej and n["owner"] == "agent" and n["check_state"] == "unchecked"
        )
    pending_assign_counts: dict[str, int] = defaultdict(int)
    pending_sources: dict[str, set[str]] = defaultdict(set)
    for r in ws.db.conn.execute(
        f"""SELECT ca.code_id, cn.codebook_id, q.source_id
           FROM code_assignments ca
           JOIN code_nodes cn ON cn.id = ca.code_id
           JOIN quotes q ON q.id = ca.quote_id
           JOIN sources s ON s.id = q.source_id
           WHERE {_PENDING_ASSIGN_SQL}
             AND q.check_state != 'rejected' AND s.kind != 'manuscript'"""
    ).fetchall():
        cb_id = r["codebook_id"]
        if r["code_id"] in rej_by_cb.get(cb_id, ()):
            continue
        pending_assign_counts[cb_id] += 1
        pending_sources[cb_id].add(r["source_id"])
    src_cols = source_collections if source_collections is not None else {}
    out: list[dict[str, Any]] = []
    for cb in cbs:
        cb_id = cb["id"]
        p_assigns = pending_assign_counts.get(cb_id, 0)
        p_nodes = pending_nodes_by_cb.get(cb_id, 0)
        if p_assigns <= 0 and p_nodes <= 0:
            continue
        srcs = pending_sources.get(cb_id, set())
        out.append({
            "id": cb_id,
            "slug": cb["slug"],
            "title": cb["title"],
            "pending_assignments": p_assigns,
            "pending_codes": p_nodes,
            "source_count": len(srcs),
            "collection_ids": sorted({cid for sid in srcs for cid in src_cols.get(sid, ())}),
        })
    return out


def count_pending_ai_codings(ws: Workspace) -> int:
    """Count pending (unchecked AI or expired) code assignments excluding rejected quotes and rejected code subtrees."""
    return len(_pending_agent_assignment_rows(ws))

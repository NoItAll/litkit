"""Undo-logged cascade deletion, basis-objection flagging, and orphan cleanup helpers for sources, items, and reviews."""
from __future__ import annotations

import json
import secrets
import shutil
from collections.abc import Iterable
from typing import Any

from .. import embeddings as emb_client
from ..db import (
    AuthorityError,
    JSON_EACH_SQL,
    delete_search_unit,
    delete_search_units_for_source,
    embed_key,
    json_id_array,
)
from ..models import Actor, now_iso, short_id
from .workspace import Workspace, dump_json


def _collect_descendant_sources(conn: Any, root_id: str) -> list[dict[str, Any]]:
    """Breadth-first traverse all descendant sources attached via parent_source_id (cycle-safe)."""
    out: list[dict[str, Any]] = []
    seen: set[str] = {root_id}
    queue: list[str] = [root_id]
    while queue:
        cur_id = queue.pop(0)
        rows = conn.execute(
            "SELECT id, slug, title, kind, resource_kind FROM sources WHERE parent_source_id = ? ORDER BY slug, id",
            (cur_id,),
        ).fetchall()
        for r in rows:
            cid = r["id"]
            if cid not in seen:
                seen.add(cid)
                out.append(dict(r))
                queue.append(cid)
    return out


def delete_source_plan(ws: Workspace, ref: str) -> dict[str, Any]:
    """Preview impact of removing a source and its child attachments, marking human-owned items (`owner == 'human'`)."""
    from .sources import get_source

    src = get_source(ws, ref)
    sid = src["id"]
    attachments = _collect_descendant_sources(ws.db.conn, sid)
    owned_ids = [sid, *(a["id"] for a in attachments)]
    owned_json = json_id_array(owned_ids)
    direct_items = [
        dict(r)
        for r in ws.db.conn.execute(
            f"SELECT id, kind, statement, owner, check_state FROM items WHERE source_id IN ({JSON_EACH_SQL}) ORDER BY created_at",
            (owned_json,),
        ).fetchall()
    ]
    for it in direct_items:
        it["pre_ticked"] = it["owner"] != "human"
        other_cnt = int(
            ws.db.conn.execute(
                f"""SELECT COUNT(DISTINCT q.source_id)
                   FROM item_quotes iq
                   JOIN quotes q ON q.id = iq.quote_id
                   WHERE iq.item_id = ? AND q.source_id NOT IN ({JSON_EACH_SQL})""",
                (it["id"], owned_json),
            ).fetchone()[0]
        )
        it["other_sources_count"] = other_cnt
    human_count = sum(1 for it in direct_items if it["owner"] == "human")
    quotes_count = int(ws.db.conn.execute(f"SELECT COUNT(*) FROM quotes WHERE source_id IN ({JSON_EACH_SQL})", (owned_json,)).fetchone()[0])
    annotations_count = int(ws.db.conn.execute(f"SELECT COUNT(*) FROM annotations WHERE source_id IN ({JSON_EACH_SQL})", (owned_json,)).fetchone()[0])
    chats_count = int(ws.db.conn.execute(f"SELECT COUNT(*) FROM chats WHERE source_id IN ({JSON_EACH_SQL})", (owned_json,)).fetchone()[0])
    code_assignments_count = int(
        ws.db.conn.execute(
            f"""SELECT COUNT(*)
               FROM code_assignments ca
               JOIN quotes q ON q.id = ca.quote_id
               WHERE q.source_id IN ({JSON_EACH_SQL})""",
            (owned_json,),
        ).fetchone()[0]
    )
    evaluations_count = int(
        ws.db.conn.execute(
            f"SELECT COUNT(*) FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id IN ({JSON_EACH_SQL})",
            (owned_json,),
        ).fetchone()[0]
    )
    direct_id_set = {it["id"] for it in direct_items}
    affected_by_id: dict[str, dict[str, Any]] = {}
    for r in ws.db.conn.execute(
        f"""SELECT DISTINCT i.id, i.kind, i.statement, i.owner, i.check_state
            FROM item_quotes iq
            JOIN quotes q ON q.id = iq.quote_id
            JOIN items i ON i.id = iq.item_id
            WHERE q.source_id IN ({JSON_EACH_SQL})
              AND i.retracted = 0 AND i.check_state != 'rejected'
            ORDER BY i.created_at, i.id""",
        (owned_json,),
    ).fetchall():
        if r["id"] not in direct_id_set:
            affected_by_id[r["id"]] = {**dict(r), "via": ["quote"]}
    if direct_id_set:
        for r in ws.db.conn.execute(
            f"""SELECT DISTINCT i.id, i.kind, i.statement, i.owner, i.check_state
                FROM item_relations rel
                JOIN items i ON i.id = rel.src_item_id
                WHERE rel.dst_item_id IN ({JSON_EACH_SQL})
                  AND rel.rel IN ('supports', 'contests')
                  AND i.retracted = 0 AND i.check_state != 'rejected'
                ORDER BY i.created_at, i.id""",
            (json_id_array(sorted(direct_id_set)),),
        ).fetchall():
            if r["id"] not in direct_id_set:
                if r["id"] in affected_by_id:
                    if "relation" not in affected_by_id[r["id"]]["via"]:
                        affected_by_id[r["id"]]["via"].append("relation")
                else:
                    affected_by_id[r["id"]] = {**dict(r), "via": ["relation"]}
    affected_claims = list(affected_by_id.values())
    return {
        "source_id": sid,
        "slug": src["slug"],
        "title": src["title"],
        "kind": src["kind"],
        "quotes_count": quotes_count,
        "annotations_count": annotations_count,
        "chats_count": chats_count,
        "code_assignments_count": code_assignments_count,
        "attachments_count": len(attachments),
        "attachments": attachments,
        "evaluations_count": evaluations_count,
        "direct_items": direct_items,
        "human_owned_items": human_count,
        "affected_claims": affected_claims,
        "affected_claims_count": len(affected_claims),
    }


def _delete_orphaned_embeddings(ws: Workspace, tx: Any, removed_hashes: set[str]) -> int:
    """Delete cached embeddings for embed_hashes no longer referenced by any surviving search_unit."""
    if not removed_hashes:
        return 0
    remaining = {
        r["embed_hash"]
        for r in tx.conn.execute(
            f"SELECT DISTINCT embed_hash FROM search_units WHERE embed_hash IN ({JSON_EACH_SQL})",
            (json_id_array(removed_hashes),),
        ).fetchall()
    }
    orphaned = removed_hashes - remaining
    if not orphaned:
        return 0
    models = tx.conn.execute("SELECT DISTINCT provider, model FROM embeddings").fetchall()
    if not models:
        return 0
    cfg = ws.get_settings()
    s = emb_client.settings(
        model=str(cfg.get("embed_model") or ""),
        query_prefix=str(cfg.get("embed_query_prefix") or ""),
        doc_prefix=str(cfg.get("embed_doc_prefix") or ""),
    )
    prefixes = list(dict.fromkeys([s.doc, ""]))
    cand_keys = [
        embed_key(str(row["provider"]), str(row["model"]), pfx, eh)
        for row in models
        for pfx in prefixes
        for eh in orphaned
    ]
    cur = tx.conn.execute(f"DELETE FROM embeddings WHERE key IN ({JSON_EACH_SQL})", (json_id_array(cand_keys),))
    deleted = int(cur.rowcount or 0)
    if deleted > 0:
        tx.touched_tables.add("embeddings")
    return deleted


def unlink_quote_references(
    tx: Any,
    quote_ids: Iterable[str],
    *,
    skip_source_ids: Iterable[str] = (),
) -> None:
    """Remove or nullify non-item_quotes references to `quote_ids` (all logged for Undo)."""
    qids = list(dict.fromkeys(str(q) for q in quote_ids if q))
    if not qids:
        return
    qid_set = set(qids)
    q_json = json_id_array(qids)
    skip_list = list(dict.fromkeys(str(s) for s in skip_source_ids if s))
    skip_clause = f" AND source_id NOT IN ({JSON_EACH_SQL})" if skip_list else ""
    skip_params: list[Any] = [json_id_array(skip_list)] if skip_list else []

    for r in tx.conn.execute(f"SELECT method_id, quote_id FROM method_quotes WHERE quote_id IN ({JSON_EACH_SQL})", (q_json,)).fetchall():
        tx.delete_row("method_quotes", {"method_id": r["method_id"], "quote_id": r["quote_id"]})
    for r in tx.conn.execute(f"SELECT id FROM compare_evidence WHERE quote_id IN ({JSON_EACH_SQL})", (q_json,)).fetchall():
        tx.delete_row("compare_evidence", {"id": r["id"]})
    for r in tx.conn.execute(f"SELECT code_id, quote_id FROM code_assignments WHERE quote_id IN ({JSON_EACH_SQL})", (q_json,)).fetchall():
        tx.delete_row("code_assignments", {"code_id": r["code_id"], "quote_id": r["quote_id"]})
    for tbl, pk_cols in (
        ("source_profile_fields", ("source_id", "field")),
        ("source_types", ("source_id", "label")),
        ("source_paper_rqs", ("id",)),
    ):
        sel = ", ".join(f'"{c}"' for c in pk_cols)
        for r in tx.conn.execute(
            f'SELECT {sel} FROM "{tbl}" WHERE quote_id IN ({JSON_EACH_SQL}){skip_clause}',
            [q_json, *skip_params],
        ).fetchall():
            tx.update_row(tbl, {c: r[c] for c in pk_cols}, {"quote_id": None})
    cov_skip_clause = f" AND c.source_id NOT IN ({JSON_EACH_SQL})" if skip_list else ""
    for r in tx.conn.execute(
        f"SELECT c.source_id, c.rq_id, c.quote_ids_json FROM source_rq_coverage c, json_each(c.quote_ids_json) j "
        f"WHERE j.value IN ({JSON_EACH_SQL}){cov_skip_clause} GROUP BY c.source_id, c.rq_id",
        [q_json, *skip_params],
    ).fetchall():
        kept = [q for q in json.loads(r["quote_ids_json"]) if q not in qid_set]
        tx.update_row(
            "source_rq_coverage",
            {"source_id": r["source_id"], "rq_id": r["rq_id"]},
            {"quote_ids_json": dump_json(kept)},
        )


def _delete_orphaned_compare_cell_proposals(
    tx: Any,
    *,
    deleted_row_ids: set[str] | frozenset[str] = frozenset(),
    deleted_col_ids: set[str] | frozenset[str] = frozenset(),
    deleted_item_ids: set[str] | frozenset[str] = frozenset(),
    deleted_quote_ids: set[str] | frozenset[str] = frozenset(),
    open_only: bool = False,
    exclude_proposal_id: str | None = None,
) -> None:
    """Delete compare_cell proposals whose target row/column or referenced evidence was deleted."""
    if not (deleted_row_ids or deleted_col_ids or deleted_item_ids or deleted_quote_ids):
        return
    status_clause = " AND status = 'open'" if open_only else ""
    rows = tx.conn.execute(
        f"SELECT id, target_id, after_json FROM proposals WHERE target_type = 'compare_cell'{status_clause}"
    ).fetchall()
    for r in rows:
        if exclude_proposal_id and r["id"] == exclude_proposal_id:
            continue
        tid = str(r["target_id"] or "")
        row_id, _, col_id = tid.partition(":")
        drop = row_id in deleted_row_ids or col_id in deleted_col_ids
        if not drop and (deleted_item_ids or deleted_quote_ids):
            try:
                after = json.loads(r["after_json"] or "{}")
            except Exception:
                after = {}
            ev = after.get("evidence") if isinstance(after, dict) else None
            if isinstance(ev, list) and any(
                isinstance(e, dict)
                and (str(e.get("id") or "") in deleted_quote_ids or str(e.get("id") or "") in deleted_item_ids)
                for e in ev
            ):
                drop = True
        if drop:
            tx.delete_row("proposals", {"id": r["id"]})


def delete_review_rows(
    tx: Any,
    rid: str,
    *,
    clear_review_col: bool = False,
    ts: str | None = None,
) -> tuple[int, int]:
    """Delete a review or evaluation and all dependent child rows (logged for Undo)."""
    linked_items = tx.conn.execute("SELECT id FROM items WHERE review_id = ?", (rid,)).fetchall()
    for ir in linked_items:
        upd: dict[str, Any] = {"review_id": None}
        if clear_review_col:
            upd["review_col"] = ""
            if ts:
                upd["updated_at"] = ts
        tx.update_row("items", {"id": ir["id"]}, upd)
    for r in tx.conn.execute("SELECT id FROM evaluation_findings WHERE review_id = ?", (rid,)).fetchall():
        for mc in tx.conn.execute("SELECT id FROM manuscript_citations WHERE finding_id = ?", (r["id"],)).fetchall():
            tx.update_row("manuscript_citations", {"id": mc["id"]}, {"finding_id": None})
        tx.delete_row("evaluation_findings", {"id": r["id"]})
    for r in tx.conn.execute("SELECT criterion_key FROM evaluation_rubric_marks WHERE review_id = ?", (rid,)).fetchall():
        tx.delete_row("evaluation_rubric_marks", {"review_id": rid, "criterion_key": r["criterion_key"]})
    inclusions = tx.conn.execute("SELECT source_id FROM review_inclusions WHERE review_id = ?", (rid,)).fetchall()
    for inc in inclusions:
        tx.delete_row("review_inclusions", {"review_id": rid, "source_id": inc["source_id"]})
    for bl in tx.conn.execute("SELECT source_id FROM blind_extractions WHERE review_id = ?", (rid,)).fetchall():
        tx.delete_row("blind_extractions", {"review_id": rid, "source_id": bl["source_id"]})
    tx.delete_row("reviews", {"id": rid})
    return len(linked_items), len(inclusions)


def delete_compare_rows_and_cols(
    tx: Any,
    row_ids: Iterable[str],
    col_ids: Iterable[str],
    *,
    deleted_item_ids: set[str] | frozenset[str] = frozenset(),
    open_only: bool = False,
) -> dict[str, int]:
    """Delete comparison rows, columns, cells, evidence, and orphaned compare_cell proposals (logged for Undo)."""
    rids = list(dict.fromkeys(str(r) for r in row_ids if r))
    cids = list(dict.fromkeys(str(c) for c in col_ids if c))
    seen_ev: set[str] = set()
    seen_cells: set[tuple[str, str]] = set()
    for rid in rids:
        for ev in tx.conn.execute("SELECT id FROM compare_evidence WHERE row_id = ?", (rid,)).fetchall():
            if ev["id"] not in seen_ev:
                seen_ev.add(ev["id"])
                tx.delete_row("compare_evidence", {"id": ev["id"]})
        for cc in tx.conn.execute("SELECT column_id FROM compare_cells WHERE row_id = ?", (rid,)).fetchall():
            key = (rid, cc["column_id"])
            if key not in seen_cells:
                seen_cells.add(key)
                tx.delete_row("compare_cells", {"row_id": rid, "column_id": cc["column_id"]})
    for cid in cids:
        for ev in tx.conn.execute("SELECT id FROM compare_evidence WHERE column_id = ?", (cid,)).fetchall():
            if ev["id"] not in seen_ev:
                seen_ev.add(ev["id"])
                tx.delete_row("compare_evidence", {"id": ev["id"]})
        for cc in tx.conn.execute("SELECT row_id FROM compare_cells WHERE column_id = ?", (cid,)).fetchall():
            key = (cc["row_id"], cid)
            if key not in seen_cells:
                seen_cells.add(key)
                tx.delete_row("compare_cells", {"row_id": cc["row_id"], "column_id": cid})
    for rid in rids:
        tx.delete_row("compare_rows", {"id": rid})
    for cid in cids:
        tx.delete_row("compare_columns", {"id": cid})
    _delete_orphaned_compare_cell_proposals(
        tx,
        deleted_row_ids=set(rids),
        deleted_col_ids=set(cids),
        deleted_item_ids=deleted_item_ids,
        open_only=open_only,
    )
    return {"candidates": len(rids), "capabilities": len(cids), "cells": len(seen_cells)}


def delete_item_rows(tx: Any, iid: str, *, open_only: bool = False) -> None:
    """Delete an item with every row that names it, all logged for Undo."""
    for r in tx.conn.execute("SELECT quote_id FROM item_quotes WHERE item_id = ?", (iid,)).fetchall():
        tx.delete_row("item_quotes", {"item_id": iid, "quote_id": r["quote_id"]})
    for r in tx.conn.execute("SELECT src_item_id, rel, dst_item_id FROM item_relations WHERE src_item_id = ? OR dst_item_id = ?", (iid, iid)).fetchall():
        tx.delete_row("item_relations", {"src_item_id": r["src_item_id"], "rel": r["rel"], "dst_item_id": r["dst_item_id"]})
    for r in tx.conn.execute("SELECT paper_rq_id FROM item_paper_rqs WHERE item_id = ?", (iid,)).fetchall():
        tx.delete_row("item_paper_rqs", {"item_id": iid, "paper_rq_id": r["paper_rq_id"]})
    for r in tx.conn.execute("SELECT id FROM item_objections WHERE item_id = ? OR (who = 'contests' AND ref = ?)", (iid, iid)).fetchall():
        tx.delete_row("item_objections", {"id": r["id"]})
    for r in tx.conn.execute("SELECT source_id FROM source_rq_coverage WHERE rq_id = ?", (iid,)).fetchall():
        tx.delete_row("source_rq_coverage", {"source_id": r["source_id"], "rq_id": iid})
    for r in tx.conn.execute("SELECT id FROM compare_evidence WHERE item_id = ?", (iid,)).fetchall():
        tx.delete_row("compare_evidence", {"id": r["id"]})
    cmp_row_ids = [
        r["id"]
        for r in tx.conn.execute(
            "SELECT id FROM compare_rows WHERE rq_id = ? OR item_id = ?",
            (iid, iid),
        ).fetchall()
    ]
    cmp_col_ids = [
        r["id"]
        for r in tx.conn.execute(
            "SELECT id FROM compare_columns WHERE rq_id = ?",
            (iid,),
        ).fetchall()
    ]
    delete_compare_rows_and_cols(tx, cmp_row_ids, cmp_col_ids, deleted_item_ids={iid}, open_only=open_only)
    for r in tx.conn.execute("SELECT id, questions_json FROM reviews WHERE EXISTS (SELECT 1 FROM json_each(questions_json) WHERE value = ?)", (iid,)).fetchall():
        tx.update_row("reviews", {"id": r["id"]}, {"questions_json": dump_json([q for q in json.loads(r["questions_json"]) if q != iid])})
    tx.delete_row("items", {"id": iid})
    delete_search_unit(tx, f"item:{iid}")


def _delete_orphaned_proposals(
    tx: Any,
    source_refs: set[str],
    deleted_item_ids: set[str],
    deleted_quote_ids: set[str] | frozenset[str] = frozenset(),
    *,
    open_only: bool = False,
    exclude_proposal_id: str | None = None,
) -> None:
    """Remove proposals whose targets no longer exist after deleting sources, quotes, or items."""
    where = "WHERE status = 'open'" if open_only else ""
    rows = tx.conn.execute(f"SELECT id, kind, target_type, target_id, after_json FROM proposals {where}").fetchall()
    for r in rows:
        if exclude_proposal_id and r["id"] == exclude_proposal_id:
            continue
        kind = str(r["kind"] or "")
        ttype = str(r["target_type"] or "")
        tid = str(r["target_id"] or "")
        drop = False
        if ttype == "item" and tid in deleted_item_ids:
            drop = True
        elif deleted_quote_ids and kind == "edit" and ttype == "item":
            try:
                after = json.loads(r["after_json"] or "{}")
            except (ValueError, TypeError):
                after = {}
            if isinstance(after, dict) and isinstance(after.get("quote_ids"), list):
                if any(isinstance(q, str) and q in deleted_quote_ids for q in after["quote_ids"]):
                    drop = True
        elif kind == "link" or ttype == "link":
            if tid in deleted_item_ids:
                drop = True
            else:
                try:
                    after = json.loads(r["after_json"] or "{}")
                except (ValueError, TypeError):
                    after = {}
                if isinstance(after, dict):
                    if str(after.get("src_item_id") or "") in deleted_item_ids or str(after.get("dst_item_id") or "") in deleted_item_ids:
                        drop = True
        elif source_refs and (kind == "refinement" or ttype in ("source_block", "refinement")):
            src_part = tid.split(":", 1)[0] if ":" in tid else tid
            if src_part in source_refs:
                drop = True
        elif source_refs and ttype in ("source", "card", "collections") and tid in source_refs:
            drop = True
        elif ttype == "profile":
            if source_refs and ":" in tid and tid.split(":", 1)[0] in source_refs:
                drop = True
            elif deleted_quote_ids:
                try:
                    after = json.loads(r["after_json"] or "{}")
                except (ValueError, TypeError):
                    after = {}
                if isinstance(after, dict) and str(after.get("quote_id") or "") in deleted_quote_ids:
                    drop = True
        elif deleted_quote_ids and ttype == "code_assignment" and ":" in tid and tid.split(":", 1)[1] in deleted_quote_ids:
            drop = True
        elif source_refs and (kind == "inclusion" or ttype in ("inclusion", "review_inclusion")) and ":" in tid:
            left, right = tid.split(":", 1)
            if left in source_refs or right in source_refs:
                drop = True
        if drop:
            tx.delete_row("proposals", {"id": r["id"]})
    _delete_orphaned_compare_cell_proposals(
        tx,
        deleted_item_ids=deleted_item_ids,
        deleted_quote_ids=deleted_quote_ids,
        open_only=open_only,
        exclude_proposal_id=exclude_proposal_id,
    )


def open_basis_objection(tx: Any, item_id: str, why: str, ref: str, ts: str) -> None:
    """Open a `basis` objection on a live claim if no identical unsettled objection exists."""
    row = tx.conn.execute(
        "SELECT id FROM items WHERE id = ? AND retracted = 0 AND check_state != 'rejected'",
        (item_id,),
    ).fetchone()
    if row is None:
        return
    if tx.conn.execute(
        "SELECT 1 FROM item_objections WHERE item_id = ? AND who = 'basis' AND why = ? AND settled = 0",
        (item_id, why),
    ).fetchone():
        return
    oid = short_id("obj", {"item": item_id, "who": "basis", "why": why, "nonce": secrets.token_hex(4)})
    tx.insert_row(
        "item_objections",
        {"id": oid, "item_id": item_id, "who": "basis", "why": why, "ref": ref, "sig": "", "settled": 0, "created_at": ts},
        {"id": oid},
    )


def delete_source(ws: Workspace, ref: str, *, delete_item_ids: list[str] | None = None, actor: Actor = "human") -> dict[str, Any]:
    """Atomically remove a source (human-only), any child attachments, and selected dependent items, then remove media."""
    if actor != "human":
        raise AuthorityError("deleting a source is human-only")
    del_ids = list(dict.fromkeys(iid for iid in (delete_item_ids or []) if iid))
    del_id_set = set(del_ids)
    with ws.db.transaction(actor="human", tool="paper_delete", summary=f"delete source {ref}") as tx:
        srow = tx.conn.execute("SELECT * FROM sources WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
        if srow is None:
            raise LookupError(f"source not found: {ref}")
        src = dict(srow)
        sid = src["id"]
        children = _collect_descendant_sources(tx.conn, sid)
        media_dirs = [ws.source_dir(sid, src["kind"])] + [ws.source_dir(c["id"], c["kind"]) for c in children]
        owned_list = [sid, *(c["id"] for c in children)]
        owned_source_ids = set(owned_list)
        owned_json = json_id_array(owned_list)
        source_refs = {sid, src["slug"]} | {c["id"] for c in children} | {c["slug"] for c in children}
        removed_hashes: set[str] = set()
        for r in tx.conn.execute(
            f"SELECT embed_hash FROM search_units WHERE source_id IN ({JSON_EACH_SQL}) AND unit_type != 'item'",
            (owned_json,),
        ).fetchall():
            if r["embed_hash"]:
                removed_hashes.add(r["embed_hash"])
        for iid in del_ids:
            su = tx.conn.execute("SELECT embed_hash FROM search_units WHERE unit_id = ?", (f"item:{iid}",)).fetchone()
            if su is not None and su["embed_hash"]:
                removed_hashes.add(su["embed_hash"])

        ts_del = now_iso()
        for iid in del_ids:
            it_row = tx.fetch_one("items", {"id": iid})
            if it_row is None:
                continue
            if it_row.get("source_id") not in owned_source_ids:
                raise ValueError(f"item {iid} does not belong to source {sid}")
            why_del = f"evidence {iid} was deleted"
            for dep in tx.conn.execute(
                "SELECT DISTINCT r.src_item_id FROM item_relations r JOIN items i ON i.id = r.src_item_id "
                "WHERE r.dst_item_id = ? AND r.src_item_id != r.dst_item_id AND r.rel IN ('supports', 'contests') "
                "AND i.retracted = 0 AND i.check_state != 'rejected'",
                (iid,),
            ).fetchall():
                if dep["src_item_id"] not in del_id_set:
                    open_basis_objection(tx, dep["src_item_id"], why_del, iid, ts_del)
            delete_item_rows(tx, iid)

        for r in tx.conn.execute(
            f"SELECT id, source_id, about_source_id FROM items WHERE source_id IN ({JSON_EACH_SQL}) OR about_source_id IN ({JSON_EACH_SQL})",
            (owned_json, owned_json),
        ).fetchall():
            upd: dict[str, Any] = {}
            if r["source_id"] in owned_source_ids:
                upd["source_id"] = None
            if r["about_source_id"] in owned_source_ids:
                upd["about_source_id"] = None
            if upd:
                tx.update_row("items", {"id": r["id"]}, upd)

        tx.conn.execute(
            f"UPDATE search_units SET source_id = NULL WHERE unit_type = 'item' AND source_id IN ({JSON_EACH_SQL})",
            (owned_json,),
        )

        deleted_quote_ids = [
            r["id"]
            for r in tx.conn.execute(f"SELECT id FROM quotes WHERE source_id IN ({JSON_EACH_SQL})", (owned_json,)).fetchall()
        ]
        deleted_quote_id_set = set(deleted_quote_ids)
        quote_affected_items: set[str] = set()
        if deleted_quote_ids:
            q_json = json_id_array(deleted_quote_ids)
            for r in tx.conn.execute(f"SELECT item_id, quote_id FROM item_quotes WHERE quote_id IN ({JSON_EACH_SQL})", (q_json,)).fetchall():
                if r["item_id"] not in del_id_set:
                    quote_affected_items.add(r["item_id"])
                tx.delete_row("item_quotes", {"item_id": r["item_id"], "quote_id": r["quote_id"]})
            unlink_quote_references(tx, deleted_quote_ids, skip_source_ids=owned_list)

        for affected_iid in sorted(quote_affected_items):
            open_basis_objection(tx, affected_iid, f"evidence source {src['slug']} was deleted", sid, ts_del)

        for r in tx.conn.execute(
            f"SELECT l.item_id, l.paper_rq_id FROM item_paper_rqs l JOIN source_paper_rqs pq ON pq.id = l.paper_rq_id WHERE pq.source_id IN ({JSON_EACH_SQL})",
            (owned_json,),
        ).fetchall():
            tx.delete_row("item_paper_rqs", {"item_id": r["item_id"], "paper_rq_id": r["paper_rq_id"]})

        for tbl, pk_cols in (
            ("source_profile_fields", ("source_id", "field")),
            ("source_types", ("source_id", "label")),
            ("source_paper_rqs", ("id",)),
            ("source_rq_coverage", ("source_id", "rq_id")),
            ("source_summaries", ("source_id", "focus_slug")),
            ("source_collections", ("source_id", "collection_id")),
            ("review_inclusions", ("review_id", "source_id")),
            ("blind_extractions", ("review_id", "source_id")),
            ("annotations", ("id",)),
            ("chats", ("id",)),
            ("manuscript_citations", ("id",)),
            ("quotes", ("id",)),
            ("source_figures", ("source_id", "fig_id")),
            ("source_blocks", ("source_id", "block_id")),
        ):
            sel = ", ".join(f'"{c}"' for c in pk_cols)
            for r in tx.conn.execute(
                f'SELECT {sel} FROM "{tbl}" WHERE source_id IN ({JSON_EACH_SQL})',
                (owned_json,),
            ).fetchall():
                tx.delete_row(tbl, {c: r[c] for c in pk_cols})

        for r in tx.conn.execute(
            f"SELECT id, flags_json FROM manuscript_citations WHERE matched_source_id IN ({JSON_EACH_SQL})",
            (owned_json,),
        ).fetchall():
            old_flags = json.loads(r["flags_json"] or "[]")
            new_flags = [f for f in old_flags if f not in ("in_library", "quote_mismatch")]
            if "missing_from_library" not in new_flags:
                new_flags.insert(0, "missing_from_library")
            tx.update_row(
                "manuscript_citations",
                {"id": r["id"]},
                {
                    "matched_source_id": None,
                    "quote_match": "",
                    "flags_json": dump_json(new_flags),
                },
            )
        for r in tx.conn.execute(
            f"SELECT id FROM works WHERE matched_source_id IN ({JSON_EACH_SQL})",
            (owned_json,),
        ).fetchall():
            tx.update_row("works", {"id": r["id"]}, {"matched_source_id": None})
        for r in tx.conn.execute(
            f"SELECT id, slug, scope FROM visualizations WHERE source_id IN ({JSON_EACH_SQL})",
            (owned_json,),
        ).fetchall():
            if (r["scope"] or "research") == "grading":
                if src["kind"] == "manuscript" and src.get("parent_source_id"):
                    tx.update_row("visualizations", {"id": r["id"]}, {"source_id": src["parent_source_id"]})
                else:
                    for pr in tx.conn.execute(
                        "SELECT id FROM proposals WHERE target_type = 'viz' AND target_id IN (?, ?)",
                        (r["id"], r["slug"]),
                    ).fetchall():
                        tx.delete_row("proposals", {"id": pr["id"]})
                    tx.delete_row("visualizations", {"id": r["id"]})
            else:
                tx.update_row("visualizations", {"id": r["id"]}, {"source_id": None})
        if src["kind"] == "manuscript":
            owned_set = set(owned_list)
            for r in tx.conn.execute(
                "SELECT id, scope_json FROM visualizations WHERE scope = 'grading' AND source_id IS NULL",
            ).fetchall():
                try:
                    vsc = json.loads(r["scope_json"] or "{}")
                except ValueError:
                    continue
                if isinstance(vsc, dict) and isinstance(vsc.get("manuscript_ids"), list):
                    kept = [m for m in vsc["manuscript_ids"] if str(m) not in owned_set]
                    if len(kept) != len(vsc["manuscript_ids"]):
                        tx.update_row("visualizations", {"id": r["id"]}, {"scope_json": dump_json({**vsc, "manuscript_ids": kept})})
        for r in tx.conn.execute(f"SELECT id FROM methods WHERE source_id IN ({JSON_EACH_SQL})", (owned_json,)).fetchall():
            tx.update_row("methods", {"id": r["id"]}, {"source_id": None})
        for r in tx.conn.execute(
            f"SELECT id FROM sources WHERE follows_source_id IN ({JSON_EACH_SQL}) AND id NOT IN ({JSON_EACH_SQL})",
            (owned_json, owned_json),
        ).fetchall():
            tx.update_row("sources", {"id": r["id"]}, {"follows_source_id": None})

        if src["kind"] == "manuscript" and not src.get("parent_source_id"):
            for er in tx.conn.execute(
                "SELECT id FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id = ?",
                (sid,),
            ).fetchall():
                delete_review_rows(tx, er["id"])
        for r in tx.conn.execute(
            f"SELECT id FROM reviews WHERE manuscript_source_id IN ({JSON_EACH_SQL})",
            (owned_json,),
        ).fetchall():
            tx.update_row("reviews", {"id": r["id"]}, {"manuscript_source_id": None})

        for s_id in owned_list:
            delete_search_units_for_source(tx, s_id)
        _delete_orphaned_embeddings(ws, tx, removed_hashes)
        _delete_orphaned_proposals(tx, source_refs, del_id_set, deleted_quote_id_set)
        for c in reversed(children):
            tx.delete_row("sources", {"id": c["id"]})
        tx.delete_row("sources", {"id": sid})
    for s_id in owned_list:
        ws.embeddings.evict_manuscript(s_id)
    for mdir in media_dirs:
        if mdir.exists():
            shutil.rmtree(mdir, ignore_errors=True)
    return {"deleted_source_id": sid, "slug": src["slug"], "deleted_items": del_ids}

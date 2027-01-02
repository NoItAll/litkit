"""Methods: what a paper applies to get a result (a technique, algorithm or AI model). One record per method, passages per paper.

A method is not a statement, so it has no check state; its passages are checked like any other quote.
"""
from __future__ import annotations

import json
import re
import secrets
from difflib import SequenceMatcher
from typing import Any

from ..db import AuthorityError, promote_record_to_human, require_non_manuscript
from ..models import Actor, new_provenance, now_iso, short_id
from ._cascades import _delete_orphaned_compare_cell_proposals, delete_compare_rows_and_cols
from ._passage import require_usable_quote
from .knowledge import _load_critiques_by_source, _match_critiques
from .sources import get_source
from .workspace import Workspace, dump_json

_EDITABLE = {"name", "aliases", "description", "source_id"}


def _key(name: str) -> str:
    return re.sub(r"[^\w+#]|_", "", name.casefold())


def _names(row: Any) -> list[str]:
    return [row["name"], *json.loads(row["aliases_json"])]


def _live(conn: Any) -> list[dict[str, Any]]:
    return [dict(r) for r in conn.execute("SELECT * FROM methods WHERE merged_into IS NULL ORDER BY name COLLATE NOCASE, id")]


def _active_method_quote_ids(conn: Any, method_id: str) -> list[str]:
    return [
        r["quote_id"]
        for r in conn.execute(
            "SELECT mq.quote_id FROM method_quotes mq JOIN quotes q ON q.id = mq.quote_id "
            "WHERE mq.method_id = ? AND mq.removed = 0 AND q.check_state != 'rejected'",
            (method_id,),
        ).fetchall()
    ]


def _resolve(conn: Any, method_id: str) -> dict[str, Any]:
    """The method behind an id; a merged one leads to the method it was merged into."""
    row = conn.execute("SELECT * FROM methods WHERE id = ?", (method_id,)).fetchone()
    while row is not None and row["merged_into"]:
        row = conn.execute("SELECT * FROM methods WHERE id = ?", (row["merged_into"],)).fetchone()
    if row is None:
        raise LookupError(f"method not found: {method_id}")
    return dict(row)


def _similar(rows: list[dict[str, Any]], name: str) -> list[dict[str, Any]]:
    """Names spelled almost alike, or one contained in the other word by word (BERT, BERT-large)."""
    key, words = _key(name), set(re.findall(r"[\w+#]+", name.casefold()))

    def alike(other: str) -> bool:
        theirs = set(re.findall(r"[\w+#]+", other.casefold()))
        return bool(theirs) and (words <= theirs or theirs <= words) or SequenceMatcher(None, key, _key(other)).ratio() >= 0.8

    return [r for r in rows if any(alike(n) for n in _names(r))]


def _free_aliases(rows: list[dict[str, Any]], method: dict[str, Any], names: list[str]) -> list[str]:
    """Aliases of `method` plus those of `names` that no method carries yet."""
    taken = {_key(n) for r in rows if r["id"] != method["id"] for n in _names(r)} | {_key(method["name"])}
    out: dict[str, str] = {}
    for n in [*json.loads(method["aliases_json"]), *names]:
        if (k := _key(n)) and k not in taken:
            out.setdefault(k, n.strip())
    return list(out.values())


def list_methods(ws: Workspace, *, source_id: str | None = None) -> list[dict[str, Any]]:
    """Methods with their passages; for one source, only its methods and its own passages."""
    passages: dict[str, list[dict[str, Any]]] = {}
    for r in ws.db.conn.execute(
        "SELECT mq.method_id, q.id, q.source_id, s.slug AS source_slug, s.title AS source_title, q.text, q.note, q.page, q.owner, q.check_state "
        "FROM method_quotes mq JOIN quotes q ON q.id = mq.quote_id JOIN sources s ON s.id = q.source_id "
        "WHERE mq.removed = 0 AND q.check_state != 'rejected' AND (? IS NULL OR q.source_id = ?) ORDER BY s.year, s.slug, q.created_at, q.id",
        (source_id, source_id),
    ):
        q = dict(r)
        passages.setdefault(q.pop("method_id"), []).append(q)
    critiques_by_src = _load_critiques_by_source(
        ws.db.conn,
        (q["source_id"] for qs in passages.values() for q in qs),
    )
    out = []
    for m in _live(ws.db.conn):
        found = passages.get(m["id"], [])
        if source_id and not found:
            continue
        m["aliases"] = json.loads(m.pop("aliases_json"))
        out.append({**m, "passages": found, "critiques": _match_critiques(found, critiques_by_src)})
    return out


def get_method(ws: Workspace, method_id: str) -> dict[str, Any]:
    mid = _resolve(ws.db.conn, method_id)["id"]
    return next(m for m in list_methods(ws) if m["id"] == mid)


def _promote_method(tx: Any, method_id: str, ts: str) -> None:
    """Promote a method and all of its live non-rejected backing quotes to human ownership."""
    live_qids = _active_method_quote_ids(tx.conn, method_id)
    promote_record_to_human(tx, "methods", {"id": method_id}, cascade_quote_ids=live_qids, ts=ts)


def add_method(
    ws: Workspace,
    source_ref: str,
    quote_id: str,
    name: str = "",
    *,
    method_id: str = "",
    aliases: list[str] | None = None,
    description: str = "",
    introduced: bool = False,
    new: bool = False,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """Record that a source uses a method: attach the passage to the method of that name, or create it."""
    src = get_source(ws, source_ref)
    if not method_id and not _key(name):
        raise ValueError("a method needs a name")
    prov = new_provenance(actor, model)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="method_add", summary=f"method {name or method_id} in {src['slug']}") as tx:
        require_usable_quote(
            ws,
            tx.conn,
            quote_id,
            actor=actor,
            what="methods",
            expected_source_id=src["id"],
            forbid_abstract_for_agent=True,
            not_found_msg=f"no such passage in this source: {quote_id}",
            rejected_msg="a critique or rejected passage cannot show that a method is used",
        )
        rows = _live(tx.conn)
        names = [n for n in [name, *(aliases or [])] if n.strip()]
        keys = {_key(n) for n in names}
        method = _resolve(tx.conn, method_id) if method_id else next((r for r in rows if keys & {_key(n) for n in _names(r)}), None)
        if method is None:
            if actor == "agent" and not new and (near := [r for n in names for r in _similar(rows, n)]):
                listed = "; ".join(dict.fromkeys(f"{r['id']} {', '.join(_names(r))}" for r in near))
                raise ValueError(f"similar methods exist: {listed}. If it is one of these, pass its method_id; if it is a different method, pass new=true")
            mid = short_id("mt", {"name": _key(name), "at": prov.created_at, "nonce": secrets.token_hex(4)}, length=8)
            method = tx.insert_row(
                "methods",
                {
                    "id": mid, "name": name.strip(), "aliases_json": "[]", "description": description.strip(), "source_id": src["id"] if introduced else None,
                    "owner": prov.owner, "origin_actor": prov.origin_actor, "origin_model": prov.origin_model,
                    "created_at": prov.created_at, "updated_at": prov.updated_at, "approved_at": prov.approved_at,
                },
                {"id": mid},
            )
        if actor == "human" or method["owner"] == "agent":  # an agent only fills gaps, and never in a record you edited
            upd: dict[str, Any] = {"aliases_json": dump_json(_free_aliases(rows, method, names))}
            if description.strip() and not method["description"]:
                upd["description"] = description.strip()
            if introduced and not method["source_id"]:
                upd["source_id"] = src["id"]
            if any(method[k] != v for k, v in upd.items()):
                tx.update_row("methods", {"id": method["id"]}, {**upd, "updated_at": prov.updated_at})
        pk = {"method_id": method["id"], "quote_id": quote_id}
        link = tx.fetch_one("method_quotes", pk)
        if link is None:
            tx.insert_row("method_quotes", {**pk, "removed": 0}, pk)
        elif link["removed"]:
            if actor == "agent":
                raise AuthorityError("the user removed this passage from the method")
            tx.update_row("method_quotes", pk, {"removed": 0})
        if actor == "human":
            _promote_method(tx, method["id"], prov.updated_at)
    return get_method(ws, method["id"])


def update_method(ws: Workspace, method_id: str, fields: dict[str, Any]) -> dict[str, Any]:
    """Human edit; the record is the user's from then on."""
    if unknown := set(fields) - _EDITABLE:
        raise ValueError(f"unknown fields: {', '.join(sorted(unknown))}")
    with ws.db.transaction(actor="human", tool="method_edit", summary=f"edit {method_id}") as tx:
        method = _resolve(tx.conn, method_id)
        rows = _live(tx.conn)
        upd = {k: v for k, v in fields.items() if k in ("description", "source_id")}
        if "source_id" in upd:
            raw_sid = str(upd["source_id"] or "").strip()
            if not raw_sid:
                upd["source_id"] = None
            else:
                src_row = get_source(ws, raw_sid)
                require_non_manuscript(tx.conn, src_row["id"], what="methods")
                upd["source_id"] = src_row["id"]
        if "name" in fields:
            raw_name = fields["name"]
            if not isinstance(raw_name, str):
                raise ValueError("method name must be a string")
            upd["name"] = raw_name.strip()
            if not _key(upd["name"]):
                raise ValueError("a method needs a name")
        raw_aliases = fields.get("aliases")
        if "aliases" in fields:
            if raw_aliases is None:
                aliases_list: list[str] = []
            elif isinstance(raw_aliases, list) and all(isinstance(a, str) for a in raw_aliases):
                aliases_list = raw_aliases
            else:
                raise ValueError("method aliases must be a list of strings")
        else:
            aliases_list = []
        for n in [upd.get("name", method["name"]), *aliases_list]:
            if hit := next((r for r in rows if r["id"] != method["id"] and _key(n) and _key(n) in {_key(x) for x in _names(r)}), None):
                raise ValueError(f"“{hit['name']}” already goes by “{n}”; merge the two instead")
        base = {**method, **upd, **({"aliases_json": "[]"} if "aliases" in fields else {})}
        upd["aliases_json"] = dump_json(_free_aliases(rows, base, aliases_list))
        ts = now_iso()
        if upd:
            tx.update_row("methods", {"id": method["id"]}, {**upd, "updated_at": ts})
        _promote_method(tx, method["id"], ts)
    return get_method(ws, method["id"])


def merge_methods(ws: Workspace, method_id: str, into_id: str) -> dict[str, Any]:
    """Move all passages, names, and comparison rows of one method to another; the old id keeps leading to the result."""
    with ws.db.transaction(actor="human", tool="method_merge", summary=f"merge {method_id} into {into_id}") as tx:
        old, keep = _resolve(tx.conn, method_id), _resolve(tx.conn, into_id)
        if old["id"] == keep["id"]:
            raise ValueError("these are already the same method")
        for r in tx.conn.execute("SELECT quote_id, removed FROM method_quotes WHERE method_id = ?", (old["id"],)).fetchall():
            pk = {"method_id": keep["id"], "quote_id": r["quote_id"]}
            if tx.fetch_one("method_quotes", pk) is None:
                tx.insert_row("method_quotes", {**pk, "removed": r["removed"]}, pk)
            tx.delete_row("method_quotes", {"method_id": old["id"], "quote_id": r["quote_id"]})
        ts = now_iso()
        # Deduplicate comparison rows when both methods appear in the same question.
        old_crows = [dict(r) for r in tx.conn.execute("SELECT * FROM compare_rows WHERE method_id = ?", (old["id"],)).fetchall()]
        for old_row in old_crows:
            if old_row["removed"]:
                delete_compare_rows_and_cols(tx, [old_row["id"]], [])
                continue
            keep_row_raw = tx.conn.execute(
                "SELECT * FROM compare_rows WHERE rq_id = ? AND method_id = ? ORDER BY removed, created_at LIMIT 1",
                (old_row["rq_id"], keep["id"]),
            ).fetchone()
            if keep_row_raw is None:
                tx.update_row("compare_rows", {"id": old_row["id"]}, {"method_id": keep["id"], "updated_at": ts})
                continue
            keep_row = dict(keep_row_raw)
            if keep_row["removed"] and not old_row["removed"]:
                tx.update_row("compare_rows", {"id": keep_row["id"]}, {"removed": 0, "updated_at": ts})
            old_cells = [
                dict(r)
                for r in tx.conn.execute("SELECT * FROM compare_cells WHERE row_id = ?", (old_row["id"],)).fetchall()
            ]
            for old_cell in old_cells:
                col_id = old_cell["column_id"]
                old_ev = [
                    dict(r)
                    for r in tx.conn.execute(
                        "SELECT * FROM compare_evidence WHERE row_id = ? AND column_id = ? ORDER BY position, id",
                        (old_row["id"], col_id),
                    ).fetchall()
                ]
                keep_cell = tx.fetch_one("compare_cells", {"row_id": keep_row["id"], "column_id": col_id})
                if keep_cell is None:
                    new_pk = {"row_id": keep_row["id"], "column_id": col_id}
                    tx.insert_row(
                        "compare_cells",
                        {**old_cell, **new_pk, "updated_at": ts},
                        new_pk,
                    )
                    for pos, ev in enumerate(old_ev):
                        eid = short_id("ce", {**new_pk, "ref": ev["quote_id"] or ev["item_id"]}, length=12)
                        tx.insert_row(
                            "compare_evidence",
                            {
                                "id": eid,
                                **new_pk,
                                "quote_id": ev["quote_id"],
                                "item_id": ev["item_id"],
                                "position": pos,
                                "result": ev["result"],
                                "metric": ev["metric"],
                                "dataset": ev["dataset"],
                                "setting": ev["setting"],
                            },
                            {"id": eid},
                        )
                else:
                    keep_ev = [
                        dict(r)
                        for r in tx.conn.execute(
                            "SELECT quote_id, item_id, result, metric, dataset, setting FROM compare_evidence WHERE row_id = ? AND column_id = ? ORDER BY position, id",
                            (keep_row["id"], col_id),
                        ).fetchall()
                    ]
                    ev_payload = [
                        {
                            "id": ev["quote_id"] or ev["item_id"],
                            **{k: ev[k] for k in ("result", "metric", "dataset", "setting") if ev[k]},
                        }
                        for ev in old_ev
                    ]
                    keep_sig_ev = [
                        (e["quote_id"] or e["item_id"], e["result"], e["metric"], e["dataset"], e["setting"])
                        for e in keep_ev
                    ]
                    old_sig_ev = [
                        (e["quote_id"] or e["item_id"], e["result"], e["metric"], e["dataset"], e["setting"])
                        for e in old_ev
                    ]
                    if (
                        old_cell["value"] != keep_cell["value"]
                        or old_cell["note"] != keep_cell["note"]
                        or old_sig_ev != keep_sig_ev
                    ):
                        target = f"{keep_row['id']}:{col_id}"
                        after = {"value": old_cell["value"], "note": old_cell["note"], "evidence": ev_payload}
                        reason = f"merged from method {old['name']}" + (f": {old_cell['note']}" if old_cell["note"] else "")
                        pid = short_id("prop", {"target": target, "after": after, "from": old_row["id"], "ts": ts})
                        tx.insert_row(
                            "proposals",
                            {
                                "id": pid,
                                "kind": "edit",
                                "target_type": "compare_cell",
                                "target_id": target,
                                "before_json": None,
                                "after_json": dump_json(after),
                                "reason": reason,
                                "score": None,
                                "status": "open",
                                "origin_actor": old_cell["origin_actor"],
                                "origin_model": old_cell["origin_model"],
                                "created_at": ts,
                                "resolved_at": None,
                            },
                            {"id": pid},
                        )
                for ev in old_ev:
                    tx.delete_row("compare_evidence", {"id": ev["id"]})
                tx.delete_row("compare_cells", {"row_id": old_row["id"], "column_id": col_id})
            for prow in tx.conn.execute(
                "SELECT id, target_id FROM proposals WHERE target_type = 'compare_cell' AND status = 'open' AND target_id LIKE ?",
                (f"{old_row['id']}:%",),
            ).fetchall():
                _, _, col_part = prow["target_id"].partition(":")
                tx.update_row("proposals", {"id": prow["id"]}, {"target_id": f"{keep_row['id']}:{col_part}"})
            tx.delete_row("compare_rows", {"id": old_row["id"]})
        tx.update_row("methods", {"id": old["id"]}, {"merged_into": keep["id"], "updated_at": ts})
        tx.update_row("methods", {"id": keep["id"]}, {
            "aliases_json": dump_json(_free_aliases(_live(tx.conn), keep, _names(old))),
            "description": keep["description"] or old["description"], "source_id": keep["source_id"] or old["source_id"],
            "updated_at": ts,
        })
        _promote_method(tx, keep["id"], ts)
    return get_method(ws, into_id)


def remove_passage(ws: Workspace, method_id: str, quote_id: str) -> dict[str, Any]:
    """The user says this passage does not show the method; agents cannot put it back."""
    with ws.db.transaction(actor="human", tool="method_passage_remove", summary=f"remove {quote_id} from {method_id}") as tx:
        method = _resolve(tx.conn, method_id)
        pk = {"method_id": method["id"], "quote_id": quote_id}
        if tx.fetch_one("method_quotes", pk) is None:
            raise LookupError(f"passage not found: {quote_id}")
        tx.update_row("method_quotes", pk, {"removed": 1})
    return get_method(ws, method["id"])


def delete_method(ws: Workspace, method_id: str) -> dict[str, Any]:
    with ws.db.transaction(actor="human", tool="method_delete", summary=f"delete {method_id}") as tx:
        method = _resolve(tx.conn, method_id)
        tx.delete_row("methods", {"id": method["id"]})
        deleted_row_ids = {
            d["pk"]["id"] for d in tx.deltas
            if d["table"] == "compare_rows" and d["op"] == "delete"
        }
        if deleted_row_ids:
            _delete_orphaned_compare_cell_proposals(tx, deleted_row_ids=deleted_row_ids)
    return {"id": method["id"], "deleted": True}

"""Comparisons: what each explanation, process or method that addresses a question can do, with evidence for every cell.

A question has one table per type. Rows are candidates, columns are capabilities the question asks for. Whether a cell is
stated by the authors or tested follows from its evidence; nobody sets it.
"""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable, Iterable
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
from ..models import Actor, canonical_digest, compute_check_state, new_provenance, now_iso, short_id
from ._cascades import delete_compare_rows_and_cols
from .collections import source_collection_map
from .knowledge import CRITIQUE, DERIVED, _is_abstract_only_quote, get_item
from .methods import _resolve, get_method
from .sources import get_source
from .workspace import CUSTOM_CLAIM_TYPE_SLUG_RE, Workspace, dump_json

TYPES = ("explanation", "process", "method")
VALUES = ("yes", "partly", "no", "not_addressed")
_RESULT = ("result", "metric", "dataset", "setting")
_CONDITIONS = _RESULT[1:]
# Every explanation can be judged by this, so it is always offered.
SUGGESTED = {"explanation": [{"name": "Coherence", "description": "Do its parts fit together without contradiction?"}]}


def _provenance(actor: Actor, model: str | None) -> dict[str, Any]:
    p = new_provenance(actor, model)
    return {k: getattr(p, k) for k in ("owner", "origin_actor", "origin_model", "created_at", "updated_at", "approved_at")}


def _norm(text: str) -> str:
    return " ".join(text.split()).casefold()


def _question(conn: Any, rq_id: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM items WHERE id = ?", (rq_id,)).fetchone()
    if row is None:
        raise LookupError(f"question not found: {rq_id}")
    if row["kind"] != "question":
        raise ValueError("a comparison belongs to a question (rq-)")
    return dict(row)


def _is_valid_compare_type(kind: str) -> bool:
    return kind in TYPES or (kind.startswith("custom:") and bool(CUSTOM_CLAIM_TYPE_SLUG_RE.fullmatch(kind[7:])))


def _candidate_type(conn: Any, row: Any) -> str:
    """The table a candidate belongs to; an untyped explanation/process or plain finding belongs to none."""
    if row["method_id"]:
        return "method"
    it = conn.execute("SELECT kind, model_type, claim_type FROM items WHERE id = ?", (row["item_id"],)).fetchone()
    if it["kind"] == "finding" and it["claim_type"]:
        return f"custom:{it['claim_type']}"
    return str(it["model_type"])


def _usable(row: Any) -> bool:
    return row["check_state"] != "rejected" and not ("retracted" in row.keys() and row["retracted"])


# --- Reading ---


def _evidence(conn: Any, rows: Iterable[Any]) -> list[dict[str, Any]]:
    out = []
    for e in rows:
        if e["quote_id"]:
            q = conn.execute("SELECT q.*, s.slug FROM quotes q JOIN sources s ON s.id = q.source_id WHERE q.id = ?", (e["quote_id"],)).fetchone()
            ev = {"id": q["id"], "kind": "quote", "claim_type": "", "text": q["text"], "page": q["page"], "tested": False, "source_ids": [q["source_id"]]}
        else:
            q = conn.execute("SELECT i.*, s.slug FROM items i LEFT JOIN sources s ON s.id = i.source_id WHERE i.id = ?", (e["item_id"],)).fetchone()
            rests = [] if q["kind"] != "synthesized" else [r[0] for r in conn.execute(
                "SELECT DISTINCT f.source_id FROM item_relations r JOIN items f ON f.id = r.dst_item_id "
                "WHERE r.src_item_id = ? AND r.rel = 'supports' AND f.kind = 'finding' AND f.retracted = 0 AND f.check_state != 'rejected' AND f.source_id IS NOT NULL",
                (q["id"],),
            ).fetchall()]
            tested = q["kind"] == "finding" or bool(rests)
            ev = {"id": q["id"], "kind": q["kind"], "claim_type": str(q["claim_type"] or ""), "text": q["statement"], "page": None, "tested": tested, "source_ids": rests or [s for s in [q["source_id"]] if s]}
        out.append({**ev, "source_slug": q["slug"], "withdrawn": not _usable(q), **{k: e[k] for k in _RESULT}})
    return out


def _signature(value: str, note: str, evidence: list[dict[str, Any]]) -> str:
    """Changes when the cell, its evidence, backing status or wording changes, or when evidence is withdrawn."""
    parts = sorted(
        [e["id"], e["text"], e["withdrawn"], bool(e["tested"]), sorted(e["source_ids"]), *(e[k] for k in _RESULT)]
        for e in evidence
    )
    return canonical_digest({"value": value, "note": note, "evidence": parts})


def _cell(conn: Any, cell: Any, origin: str | None) -> dict[str, Any]:
    evidence = _evidence(conn, conn.execute(
        "SELECT * FROM compare_evidence WHERE row_id = ? AND column_id = ? ORDER BY position, id", (cell["row_id"], cell["column_id"])))
    state = compute_check_state(
        stored_state=cell["check_state"], stored_sig=cell["check_sig"], current_sig=_signature(cell["value"], cell["note"], evidence))
    good = [e for e in evidence if not e["withdrawn"]]
    tested = [e for e in good if e["tested"]]
    who = {("authors" if s == origin else "others") for e in (tested or good) for s in e["source_ids"]} if origin else set()
    return {
        **{k: cell[k] for k in ("row_id", "column_id", "value", "note", "owner", "origin_actor", "origin_model", "check_note")},
        "check_state": state,
        "evidence": evidence,
        "basis": "tested" if tested else "stated" if good else "",
        "by": "both" if len(who) == 2 else next(iter(who), ""),
    }


def _candidate(ws: Workspace, row: Any) -> dict[str, Any]:
    conn = ws.db.conn
    if row["method_id"]:
        m = get_method(ws, row["method_id"])
        origin = m["source_id"]
        out = {"ref": m["id"], "type": "method", "name": m["name"], "text": m["description"], "withdrawn": False, "critiques": m["critiques"],
               "quote_ids": [p["id"] for p in m["passages"]], "source_ids": sorted({p["source_id"] for p in m["passages"]})}
    else:
        it = get_item(ws, row["item_id"])
        cited = {q["source_id"] for q in it["quotes"]}
        origin = it["source_id"] or (next(iter(cited)) if len(cited) == 1 else None)
        cand_type = f"custom:{it['claim_type']}" if (it["kind"] == "finding" and it.get("claim_type")) else it["model_type"]
        out = {"ref": it["id"], "type": cand_type, "name": it["statement"], "text": it["statement"], "withdrawn": not _usable(it),
               "critiques": it["critiques"], "quote_ids": it["quote_ids"], "source_ids": sorted(cited | ({origin} if origin else set()))}
    src = conn.execute("SELECT slug, title FROM sources WHERE id = ?", (origin,)).fetchone() if origin else None
    aims = conn.execute(
        "SELECT id, question FROM source_paper_rqs WHERE source_id = ? AND check_state != 'rejected' ORDER BY created_at, id", (origin,)).fetchall() if origin else []
    return {
        "id": row["id"], "owner": row["owner"], "origin_actor": row["origin_actor"], "origin_model": row["origin_model"], **out,
        "source_id": origin, "source_slug": src["slug"] if src else None, "aims": [dict(a) for a in aims],
    }


def get_comparison(ws: Workspace, rq_id: str) -> dict[str, Any]:
    """All tables of a question. Candidates and capabilities you removed are left out; their cells are kept."""
    conn = ws.db.conn
    question = _question(conn, rq_id)
    candidates = [_candidate(ws, r) for r in conn.execute("SELECT * FROM compare_rows WHERE rq_id = ? AND removed = 0 ORDER BY created_at, rowid", (rq_id,)).fetchall()]
    columns = [dict(r) for r in conn.execute("SELECT * FROM compare_columns WHERE rq_id = ? ORDER BY created_at, rowid", (rq_id,)).fetchall()]
    present_custom = {
        c["type"] for c in candidates if str(c.get("type") or "").startswith("custom:")
    } | {
        str(c["type"]) for c in columns if not c["removed"] and str(c.get("type") or "").startswith("custom:")
    }
    configured_order = [
        f"custom:{ct['slug']}"
        for ct in (ws.get_settings().get("custom_claim_types") or [])
        if isinstance(ct, dict) and ct.get("slug")
    ]
    extra_custom = [t for t in configured_order if t in present_custom]
    extra_custom.extend(sorted(t for t in present_custom if t not in set(extra_custom)))
    table_types = [*TYPES, *extra_custom]
    tables = []
    for kind in table_types:
        known = {_norm(c["name"]) for c in columns if c["type"] == kind}
        cols = [{**c, "essential": bool(c["essential"])} for c in columns if c["type"] == kind and not c["removed"]]
        for c in cols:
            c.pop("removed")
        rows = [c for c in candidates if c["type"] == kind]
        shown = {c["id"] for c in cols}
        conditions: dict[str, set[tuple[str, ...]]] = {}
        for row in rows:
            cells = conn.execute("SELECT * FROM compare_cells WHERE row_id = ?", (row["id"],)).fetchall()
            row["cells"] = {c["column_id"]: _cell(conn, c, row["source_id"]) for c in cells if c["column_id"] in shown}
            for cid, cell in row["cells"].items():
                conditions.setdefault(cid, set()).update(tuple(_norm(e[k]) for k in _CONDITIONS) for e in cell["evidence"] if e["result"] and not e["withdrawn"])
        for c in cols:
            c["mixed_conditions"] = len(conditions.get(c["id"], ())) > 1
        tables.append({"type": kind, "candidates": rows, "capabilities": cols, "suggested": [s for s in SUGGESTED.get(kind, []) if _norm(s["name"]) not in known]})
    return {
        "rq_id": rq_id, "question": question["statement"], "tables": tables,
        "untyped": [{"id": c["id"], "ref": c["ref"], "name": c["name"]} for c in candidates if c["type"] not in table_types],
    }


# --- Writing ---


def _put_back(tx: Any, table: str, row: dict[str, Any], actor: Actor) -> dict[str, Any]:
    if not row["removed"]:
        return row
    if actor == "agent":
        raise AuthorityError("the user removed this from the comparison")
    return tx.update_row(table, {"id": row["id"]}, {"removed": 0, "updated_at": now_iso()})


def _add_row(tx: Any, rq_id: str, ref: str, actor: Actor, model: str | None) -> dict[str, Any]:
    _question(tx.conn, rq_id)
    item = tx.fetch_one("items", {"id": ref})
    if item is not None:
        is_custom_finding = item["kind"] == "finding" and bool(item.get("claim_type"))
        if item["kind"] != "model" and not is_custom_finding:
            raise ValueError("only explanations, processes (mo-), custom claim types, and methods (mt-) can be compared")
        if item["kind"] == "model" and not item["model_type"]:
            raise ValueError(f"choose first whether {ref} is an explanation or a process")
        if not _usable(item):
            raise ValueError(f"{ref} is retracted or rejected")
        target = {"item_id": ref, "method_id": None}
        hit = tx.conn.execute("SELECT * FROM compare_rows WHERE rq_id = ? AND item_id = ?", (rq_id, ref)).fetchone()
    else:
        mid = _resolve(tx.conn, ref)["id"]
        target = {"item_id": None, "method_id": mid}
        # A method merged since still counts: its row leads to the surviving method.
        rows = tx.conn.execute("SELECT * FROM compare_rows WHERE rq_id = ? AND method_id IS NOT NULL ORDER BY removed, created_at", (rq_id,)).fetchall()
        hit = next((r for r in rows if _resolve(tx.conn, r["method_id"])["id"] == mid), None)
    if hit is not None:
        return _put_back(tx, "compare_rows", dict(hit), actor)
    prov = _provenance(actor, model)
    rid = short_id("cr", {"rq": rq_id, "ref": ref, "at": prov["created_at"]})
    return tx.insert_row("compare_rows", {"id": rid, "rq_id": rq_id, **target, "removed": 0, **prov}, {"id": rid})


def _add_column(tx: Any, rq_id: str, kind: str, name: str, description: str, actor: Actor, model: str | None) -> dict[str, Any]:
    _question(tx.conn, rq_id)
    clean = " ".join(name.split())
    if not clean:
        raise ValueError("a capability needs a name")
    if not _is_valid_compare_type(kind):
        raise ValueError(f"type must be one of {', '.join(TYPES)} or custom:<slug>")
    rows = tx.conn.execute("SELECT * FROM compare_columns WHERE rq_id = ? AND type = ?", (rq_id, kind)).fetchall()
    if hit := next((r for r in rows if _norm(r["name"]) == _norm(clean)), None):
        return _put_back(tx, "compare_columns", dict(hit), actor)
    prov = _provenance(actor, model)
    cid = short_id("cc", {"rq": rq_id, "type": kind, "name": _norm(clean), "at": prov["created_at"], "nonce": secrets.token_hex(4)})
    row = {"id": cid, "rq_id": rq_id, "type": kind, "name": clean, "description": description.strip(), "essential": 0, "removed": 0, **prov}
    return tx.insert_row("compare_columns", row, {"id": cid})


def add_candidate(ws: Workspace, rq_id: str, ref: str) -> dict[str, Any]:
    with ws.db.transaction(actor="human", tool="compare_set", summary=f"compare {ref} for {rq_id}") as tx:
        _add_row(tx, rq_id, ref, "human", None)
    return get_comparison(ws, rq_id)


def add_capability(ws: Workspace, rq_id: str, kind: str, name: str, description: str = "") -> dict[str, Any]:
    with ws.db.transaction(actor="human", tool="compare_set", summary=f"capability {name} for {rq_id}") as tx:
        _add_column(tx, rq_id, kind, name, description, "human", None)
    return get_comparison(ws, rq_id)


def update_capability(ws: Workspace, column_id: str, fields: dict[str, Any]) -> dict[str, Any]:
    """Human edit of name, description or essential; the capability is the user's from then on."""
    with ws.db.transaction(actor="human", tool="compare_edit", summary=f"edit {column_id}") as tx:
        col = _fetch(tx, "compare_columns", column_id)
        upd = {k: fields[k] for k in ("name", "description", "essential") if k in fields}
        if "name" in upd:
            upd["name"] = " ".join(upd["name"].split())
            if not upd["name"]:
                raise ValueError("a capability needs a name")
            for r in tx.conn.execute("SELECT id, name FROM compare_columns WHERE rq_id = ? AND type = ?", (col["rq_id"], col["type"])).fetchall():
                if r["id"] != column_id and _norm(r["name"]) == _norm(upd["name"]):
                    raise ValueError(f"there is already a capability “{r['name']}” (it may have been removed: add it by name to get it back)")
        if "essential" in upd:
            upd["essential"] = int(bool(upd["essential"]))
        tx.update_row("compare_columns", {"id": column_id}, upd)
        promote_record_to_human(tx, "compare_columns", {"id": column_id})
    return get_comparison(ws, col["rq_id"])


def _fetch(tx: Any, table: str, ref: str) -> dict[str, Any]:
    row = tx.fetch_one(table, {"id": ref})
    if row is None:
        raise LookupError(f"not in a comparison: {ref}")
    return row


def remove(ws: Workspace, ref: str) -> dict[str, Any]:
    """Take a candidate or capability out. Its cells are kept, so adding it again brings them back; agents cannot add it."""
    table = "compare_rows" if ref.startswith("cr-") else "compare_columns"
    with ws.db.transaction(actor="human", tool="compare_remove", summary=f"remove {ref}") as tx:
        row = _fetch(tx, table, ref)
        tx.update_row(table, {"id": ref}, {"removed": 1, "updated_at": now_iso()})
    return get_comparison(ws, row["rq_id"])


def _check_evidence(
    ws: Workspace,
    tx: Any,
    row: dict[str, Any],
    kind: str,
    value: str,
    evidence: list[dict[str, Any]],
    *,
    actor: Actor = "human",
) -> list[dict[str, Any]]:
    if value not in VALUES:
        raise ValueError(f"value must be one of {', '.join(VALUES)}")
    if not evidence and value != "not_addressed":
        raise ValueError("a cell needs evidence: a passage (q-) or a claim (fn-, fa-, sf-); only not_addressed can do without")
    out: dict[str, dict[str, Any]] = {}
    src_cache: dict[str, dict[str, Any]] = {}
    for e in evidence:
        ref = str(e.get("id") or "").strip()
        quote, item = tx.fetch_one("quotes", {"id": ref}), tx.fetch_one("items", {"id": ref})
        if quote is not None:
            if (quote["label"] or "").strip().lower() == CRITIQUE:
                raise ValueError(f"{ref} is a critique, which is never evidence")
        elif item is None:
            raise ValueError(f"no such passage or claim: {ref}")
        elif item["kind"] not in ("finding", "cited", "synthesized"):
            raise ValueError(f"{ref} is no evidence: use a passage, finding, cited claim or synthesis")
        found = quote or item
        if not _usable(found):
            raise ValueError(f"{ref} is retracted or rejected")
        require_non_manuscript(tx.conn, found["source_id"])
        if quote is not None and actor == "agent":
            sid = quote["source_id"]
            if sid not in src_cache:
                src_cache[sid] = get_source(ws, sid)
            if _is_abstract_only_quote(ws, src_cache[sid], quote["text"], in_table=(quote["locator_type"] == "table")):
                raise ValueError(
                    "quotes from the Abstract cannot be used as evidence; cite the paper's body (Results, Discussion, Methods, or tables)"
                )
        details = {k: " ".join(str(e.get(k) or "").split()) for k in _RESULT}
        if any(details.values()) and kind != "method":
            raise ValueError("reported values belong to methods only")
        if any(details[k] for k in _CONDITIONS) and not details["result"]:
            raise ValueError("metric, dataset and setting describe a reported value: give the result too")
        out[ref] = {"quote_id": ref if quote else None, "item_id": None if quote else ref, **details}
    return list(out.values())


def _write_cell(
    ws: Workspace,
    tx: Any,
    row: dict[str, Any],
    col: dict[str, Any],
    value: str,
    note: str,
    evidence: list[dict[str, Any]],
    *,
    actor: Actor,
    model: str | None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """Write a cell; an agent's change to a cell that is yours, or that you rejected, becomes a proposal."""
    kind = _candidate_type(tx.conn, row)
    if row["rq_id"] != col["rq_id"] or kind != col["type"]:
        raise ValueError("candidate and capability belong to different tables")
    if row["removed"] or col["removed"]:
        raise ValueError("candidate or capability was removed from the comparison")
    rows, note = _check_evidence(ws, tx, row, kind, value, evidence, actor=actor), note.strip()
    if actor == "agent" and value == "not_addressed" and not note:
        raise ValueError("say in the note what you read without finding anything")
    pk = {"row_id": row["id"], "column_id": col["id"]}
    prov = _provenance(actor, model)
    old = tx.fetch_one("compare_cells", pk)
    if old is None:
        tx.insert_row("compare_cells", {**pk, "value": value, "note": note, **prov, "check_state": "unchecked", "check_sig": None, "check_note": ""}, pk)
    else:
        try:
            require_write_permission(old, actor, entity="cell")
        except AuthorityError:
            return _propose_cell(ws, row, col, value, note, rows, model, session_id=session_id)
        tx.update_row("compare_cells", pk, {"value": value, "note": note, "origin_model": model or old["origin_model"], "updated_at": prov["updated_at"]})
        for r in tx.conn.execute("SELECT id FROM compare_evidence WHERE row_id = ? AND column_id = ?", tuple(pk.values())).fetchall():
            tx.delete_row("compare_evidence", {"id": r["id"]})
    for n, e in enumerate(rows):
        eid = short_id("ce", {**pk, "ref": e["quote_id"] or e["item_id"]}, length=12)
        tx.insert_row("compare_evidence", {"id": eid, **pk, "position": n, **e}, {"id": eid})
    if actor == "human":
        _approve(tx, pk)
    return {"proposed": False}


def _propose_cell(
    ws: Workspace,
    row: dict[str, Any],
    col: dict[str, Any],
    value: str,
    note: str,
    rows: list[dict[str, Any]],
    model: str | None,
    *,
    session_id: str | None = None,
) -> dict[str, Any]:
    from . import proposals as proposals_svc

    target = f"{row['id']}:{col['id']}"
    ev_payload = [
        {"id": e["quote_id"] or e["item_id"], **{k: e[k] for k in _RESULT if e[k]}}
        for e in rows
    ]
    prop = proposals_svc.create_proposal(
        ws,
        kind="edit",
        target_type="compare_cell",
        target_id=target,
        after={"value": value, "note": note, "evidence": ev_payload},
        reason=note,
        actor="agent",
        model=model,
        session_id=session_id,
    )
    if prop.get("already_dismissed"):
        return {
            "proposed": False,
            "already_dismissed": True,
            "proposal_id": prop["id"],
            "note": prop.get("note", "An identical suggestion for this cell was already dismissed by the user."),
        }
    return {"proposed": True, "proposal_id": prop["id"]}


def _approve(tx: Any, pk: dict[str, Any], *, check_note: str = "") -> None:
    cell = tx.fetch_one("compare_cells", pk)
    ev_rows = tx.conn.execute(
        "SELECT * FROM compare_evidence WHERE row_id = ? AND column_id = ? ORDER BY position, id",
        (pk["row_id"], pk["column_id"]),
    ).fetchall()
    evidence = _evidence(tx.conn, ev_rows)
    quote_ids = [e["id"] for e in evidence if e["kind"] == "quote" and not e["withdrawn"]]
    # Cascade promotes active backing quotes to checked; withdrawn quotes stay rejected (withdrawn=True).
    promoted_ev = [
        {**e, "withdrawn": False} if (e["kind"] == "quote" and not e["withdrawn"]) else e
        for e in evidence
    ]
    promote_record_to_human(
        tx, "compare_cells", pk, check_sig=_signature(cell["value"], cell["note"], promoted_ev), check_note=check_note,
        cascade_quote_ids=quote_ids,
    )


def set_cell(ws: Workspace, row_id: str, column_id: str, value: str, *, note: str = "", evidence: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Human value for a cell; it is approved with it."""
    with ws.db.transaction(actor="human", tool="compare_set", summary=f"cell {row_id} {column_id}: {value}") as tx:
        row, col = _fetch(tx, "compare_rows", row_id), _fetch(tx, "compare_columns", column_id)
        _write_cell(ws, tx, row, col, value, note, evidence or [], actor="human", model=None)
    return get_comparison(ws, row["rq_id"])


def clear_cell(ws: Workspace, row_id: str, column_id: str) -> dict[str, Any]:
    pk = {"row_id": row_id, "column_id": column_id}
    with ws.db.transaction(actor="human", tool="compare_remove", summary=f"clear cell {row_id} {column_id}") as tx:
        row = _fetch(tx, "compare_rows", row_id)
        for r in tx.conn.execute("SELECT id FROM compare_evidence WHERE row_id = ? AND column_id = ?", (row_id, column_id)).fetchall():
            tx.delete_row("compare_evidence", {"id": r["id"]})
        tx.delete_row("compare_cells", pk)
    return get_comparison(ws, row["rq_id"])


def check_cell(ws: Workspace, row_id: str, column_id: str, verdict: str, *, note: str = "") -> dict[str, Any]:
    """Approve (✓) or reject (✗) a cell; rejecting needs a reason, approving needs evidence that still stands."""
    pk = {"row_id": row_id, "column_id": column_id}
    with ws.db.transaction(actor="human", tool="compare_check", summary=f"{verdict} cell {row_id} {column_id}") as tx:
        row, cell = _fetch(tx, "compare_rows", row_id), tx.fetch_one("compare_cells", pk)
        if cell is None:
            raise LookupError("this cell is empty")
        evidence = _evidence(tx.conn, tx.conn.execute("SELECT * FROM compare_evidence WHERE row_id = ? AND column_id = ?", (row_id, column_id)).fetchall())
        if verdict == "accept":
            if cell["value"] != "not_addressed" and all(e["withdrawn"] for e in evidence):
                raise ValueError("no evidence for this cell stands any more: choose other evidence, or change the value")
            _approve(tx, pk, check_note=note.strip())
        elif verdict == "reject":
            if not note.strip():
                raise ValueError("rejecting needs a reason")
            tx.update_row("compare_cells", pk, {
                "check_state": "rejected", "check_sig": _signature(cell["value"], cell["note"], evidence), "check_note": note.strip(), "updated_at": now_iso()})
        else:
            raise ValueError("verdict must be accept or reject")
    return get_comparison(ws, row["rq_id"])


def agent_set(
    ws: Workspace, rq_id: str, candidate: str, *, capability: str = "", capability_description: str = "", value: str = "", note: str = "",
    evidence: list[dict[str, Any]] | None = None, model: str | None = None, session_id: str | None = None,
) -> dict[str, Any]:
    """An agent adds a candidate and, if given, a capability and an unchecked cell, all in one step."""
    with ws.db.transaction(actor="agent", session_id=session_id, tool="compare_set", summary=f"compare {candidate} for {rq_id}") as tx:
        row = _add_row(tx, rq_id, candidate, "agent", model)
        out: dict[str, Any] = {"row_id": row["id"]}
        if not capability.strip():
            if value or evidence:
                raise ValueError("a value needs a capability")
            return out
        col = _add_column(tx, rq_id, _candidate_type(tx.conn, row), capability, capability_description, "agent", model)
        out |= {"column_id": col["id"], "capability": col["name"]}
        if value:
            out |= {"value": value, **_write_cell(ws, tx, row, col, value, note, evidence or [], actor="agent", model=model, session_id=session_id)}
        return out


def basis_text(cell: dict[str, Any]) -> str:
    """How well a cell is backed, in words (same wording as `basisText` in the UI)."""
    if not cell["basis"]:
        return "" if cell["value"] == "not_addressed" and not cell["evidence"] else "no evidence left"
    by = {"authors": " by the authors", "others": " by others", "both": " by the authors and others"}.get(cell["by"], "")
    return cell["basis"] + by


def agent_view(ws: Workspace, rq_id: str) -> dict[str, Any]:
    """The tables without passage texts, so an agent sees what is filled, by whom, and on what."""
    data = get_comparison(ws, rq_id)

    def cell(c: dict[str, Any]) -> dict[str, Any]:
        return {**{k: c[k] for k in ("value", "note", "owner", "check_state", "check_note", "basis", "by") if c[k]}, "evidence": [e["id"] for e in c["evidence"]]}

    return {
        "rq_id": rq_id, "question": data["question"],
        "tables": [
            {
                "type": t["type"],
                "capabilities": [{k: c[k] for k in ("name", "description", "essential", "owner")} for c in t["capabilities"]],
                "suggested": t["suggested"],
                "candidates": [
                    {"id": r["ref"], "name": r["name"], "sources": r["source_ids"], "aims": [a["question"] for a in r["aims"]],
                     "cells": {c["name"]: cell(r["cells"][c["id"]]) for c in t["capabilities"] if c["id"] in r["cells"]}}
                    for r in t["candidates"]
                ],
            }
            for t in data["tables"] if t["candidates"] or t["capabilities"]
        ],
    }


def comparison_counts(ws: Workspace, rq_id: str) -> dict[str, int]:
    """Count candidates, capabilities, and filled cells attached to a question's comparison."""
    conn = ws.db.conn
    candidates = int(conn.execute("SELECT COUNT(*) FROM compare_rows WHERE rq_id = ? AND removed = 0", (rq_id,)).fetchone()[0])
    capabilities = int(conn.execute("SELECT COUNT(*) FROM compare_columns WHERE rq_id = ? AND removed = 0", (rq_id,)).fetchone()[0])
    cells = int(
        conn.execute(
            "SELECT COUNT(*) FROM compare_cells cc "
            "JOIN compare_rows cr ON cr.id = cc.row_id "
            "JOIN compare_columns col ON col.id = cc.column_id "
            "WHERE cr.rq_id = ? AND cr.removed = 0 AND col.removed = 0",
            (rq_id,),
        ).fetchone()[0]
    )
    return {"candidates": candidates, "capabilities": capabilities, "cells": cells}


class _PendingComparisonLoader:
    """Batch-load comparison candidates and evidence in O(1) SQL queries for pending_comparison_checks."""

    def __init__(self, conn: Any) -> None:
        self.conn = conn

    def _resolve_methods_batch(self, method_ids: set[str]) -> dict[str, dict[str, Any]]:
        if not method_ids:
            return {}
        loaded: dict[str, dict[str, Any]] = {}
        frontier = set(method_ids)
        while frontier:
            rows = self.conn.execute(
                f"SELECT id, source_id, merged_into FROM methods WHERE id IN ({JSON_EACH_SQL})",
                (json_id_array(sorted(frontier)),),
            ).fetchall()
            next_frontier: set[str] = set()
            for r in rows:
                d = dict(r)
                loaded[d["id"]] = d
                nxt = d.get("merged_into")
                if nxt and nxt not in loaded:
                    next_frontier.add(nxt)
            frontier = next_frontier
        resolved: dict[str, dict[str, Any]] = {}
        for mid in method_ids:
            cur = loaded.get(mid)
            seen: set[str] = set()
            while cur is not None and cur.get("merged_into"):
                if cur["id"] in seen:
                    break
                seen.add(cur["id"])
                cur = loaded.get(cur["merged_into"])
            if cur is not None:
                resolved[mid] = cur
        return resolved

    def _item_backing_sources(self, item_ids: set[str], items_by_id: dict[str, dict[str, Any]]) -> dict[str, set[str]]:
        if not item_ids:
            return {}
        direct_quotes: dict[str, set[str]] = defaultdict(set)
        all_known = dict(items_by_id)
        derived_frontier = {iid for iid in item_ids if iid in all_known and all_known[iid]["kind"] in DERIVED}
        rel_below: dict[str, list[str]] = defaultdict(list)
        visited_derived: set[str] = set()
        while derived_frontier:
            batch = sorted(derived_frontier - visited_derived)
            if not batch:
                break
            visited_derived.update(batch)
            next_ids: set[str] = set()
            for rel in self.conn.execute(
                f"""SELECT src_item_id, dst_item_id FROM item_relations
                   WHERE src_item_id IN ({JSON_EACH_SQL}) AND rel IN ('supports', 'contests')""",
                (json_id_array(batch),),
            ).fetchall():
                rel_below[rel["src_item_id"]].append(rel["dst_item_id"])
                if rel["dst_item_id"] not in all_known:
                    next_ids.add(rel["dst_item_id"])
            if next_ids:
                for ir in self.conn.execute(
                    f"""SELECT id, kind, model_type, claim_type, source_id FROM items
                       WHERE id IN ({JSON_EACH_SQL}) AND retracted = 0 AND check_state != 'rejected'""",
                    (json_id_array(sorted(next_ids)),),
                ).fetchall():
                    all_known[ir["id"]] = dict(ir)
            derived_frontier = {
                dst
                for src in batch
                for dst in rel_below.get(src, ())
                if dst in all_known and all_known[dst]["kind"] in DERIVED and dst not in visited_derived
            }
        if all_known:
            for qr in self.conn.execute(
                f"""SELECT iq.item_id, q.source_id
                   FROM item_quotes iq JOIN quotes q ON q.id = iq.quote_id
                   WHERE iq.item_id IN ({JSON_EACH_SQL}) AND q.check_state != 'rejected'""",
                (json_id_array(sorted(all_known)),),
            ).fetchall():
                if qr["source_id"]:
                    direct_quotes[qr["item_id"]].add(qr["source_id"])

        out: dict[str, set[str]] = {}
        for root in item_ids:
            srcs: set[str] = set()
            seen: set[str] = set()
            stack = [root]
            while stack:
                cur = stack.pop()
                if cur in seen:
                    continue
                seen.add(cur)
                it = all_known.get(cur)
                if it is None:
                    continue
                if it.get("source_id"):
                    srcs.add(it["source_id"])
                srcs.update(direct_quotes.get(cur, ()))
                if it["kind"] in DERIVED:
                    stack.extend(rel_below.get(cur, ()))
            out[root] = srcs
        return out

    def load_row_meta(self, rows: list[Any]) -> dict[str, tuple[str | None, set[str], str | None]]:
        method_ids = {r["method_id"] for r in rows if r["method_id"]}
        item_ids = {r["item_id"] for r in rows if not r["method_id"] and r["item_id"]}
        resolved_methods = self._resolve_methods_batch(method_ids)
        method_quote_srcs: dict[str, set[str]] = defaultdict(set)
        if resolved_methods:
            target_mids = sorted({m["id"] for m in resolved_methods.values()})
            for qr in self.conn.execute(
                f"""SELECT mq.method_id, q.source_id
                   FROM method_quotes mq JOIN quotes q ON q.id = mq.quote_id
                   WHERE mq.method_id IN ({JSON_EACH_SQL})
                     AND mq.removed = 0 AND q.check_state != 'rejected'""",
                (json_id_array(target_mids),),
            ).fetchall():
                if qr["source_id"]:
                    method_quote_srcs[qr["method_id"]].add(qr["source_id"])
        items_by_id: dict[str, dict[str, Any]] = {}
        if item_ids:
            for ir in self.conn.execute(
                f"SELECT id, kind, model_type, claim_type, source_id FROM items WHERE id IN ({JSON_EACH_SQL})",
                (json_id_array(sorted(item_ids)),),
            ).fetchall():
                items_by_id[ir["id"]] = dict(ir)
        item_srcs = self._item_backing_sources(set(items_by_id), items_by_id)
        out: dict[str, tuple[str | None, set[str], str | None]] = {}
        for r in rows:
            rid = r["row_id"]
            if rid in out:
                continue
            if r["method_id"]:
                resolved = resolved_methods.get(r["method_id"])
                if resolved is None:
                    out[rid] = (None, set(), None)
                else:
                    msrcs = set(method_quote_srcs.get(resolved["id"], ()))
                    if resolved.get("source_id"):
                        msrcs.add(resolved["source_id"])
                    out[rid] = ("method", msrcs, None)
            else:
                it = items_by_id.get(r["item_id"])
                if it is None:
                    out[rid] = (None, set(), None)
                else:
                    ctype = f"custom:{it['claim_type']}" if (it["kind"] == "finding" and it["claim_type"]) else str(it["model_type"])
                    out[rid] = (ctype, item_srcs.get(it["id"], set()), it["id"])
        return out

    def load_evidence_by_cell(self, rows: list[Any]) -> dict[tuple[str, str], list[dict[str, Any]]]:
        row_ids = sorted({r["row_id"] for r in rows})
        if not row_ids:
            return {}
        raw_ev = self.conn.execute(
            f"""SELECT * FROM compare_evidence
               WHERE row_id IN ({JSON_EACH_SQL})
               ORDER BY row_id, column_id, position, id""",
            (json_id_array(row_ids),),
        ).fetchall()
        if not raw_ev:
            return {}
        qids = sorted({e["quote_id"] for e in raw_ev if e["quote_id"]})
        iids = sorted({e["item_id"] for e in raw_ev if not e["quote_id"] and e["item_id"]})
        quotes_by_id: dict[str, Any] = {}
        if qids:
            for qr in self.conn.execute(
                f"SELECT q.*, s.slug FROM quotes q JOIN sources s ON s.id = q.source_id WHERE q.id IN ({JSON_EACH_SQL})",
                (json_id_array(qids),),
            ).fetchall():
                quotes_by_id[qr["id"]] = qr
        items_by_id: dict[str, Any] = {}
        synth_ids: list[str] = []
        if iids:
            for ir in self.conn.execute(
                f"SELECT i.*, s.slug FROM items i LEFT JOIN sources s ON s.id = i.source_id WHERE i.id IN ({JSON_EACH_SQL})",
                (json_id_array(iids),),
            ).fetchall():
                items_by_id[ir["id"]] = ir
                if ir["kind"] == "synthesized":
                    synth_ids.append(ir["id"])
        synth_rests: dict[str, list[str]] = defaultdict(list)
        if synth_ids:
            for sr in self.conn.execute(
                f"""SELECT DISTINCT r.src_item_id, f.source_id
                   FROM item_relations r JOIN items f ON f.id = r.dst_item_id
                   WHERE r.src_item_id IN ({JSON_EACH_SQL})
                     AND r.rel = 'supports' AND f.kind = 'finding'
                     AND f.retracted = 0 AND f.check_state != 'rejected'
                     AND f.source_id IS NOT NULL""",
                (json_id_array(sorted(synth_ids)),),
            ).fetchall():
                synth_rests[sr["src_item_id"]].append(sr["source_id"])
        by_cell: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
        for e in raw_ev:
            if e["quote_id"]:
                q = quotes_by_id[e["quote_id"]]
                ev = {
                    "id": q["id"],
                    "kind": "quote",
                    "claim_type": "",
                    "text": q["text"],
                    "page": q["page"],
                    "tested": False,
                    "source_ids": [q["source_id"]],
                }
            else:
                q = items_by_id[e["item_id"]]
                rests = synth_rests.get(q["id"], []) if q["kind"] == "synthesized" else []
                tested = q["kind"] == "finding" or bool(rests)
                ev = {
                    "id": q["id"],
                    "kind": q["kind"],
                    "claim_type": str(q["claim_type"] or ""),
                    "text": q["statement"],
                    "page": None,
                    "tested": tested,
                    "source_ids": rests or [s for s in [q["source_id"]] if s],
                }
            by_cell[(e["row_id"], e["column_id"])].append(
                {**ev, "source_slug": q["slug"], "withdrawn": not _usable(q), **{k: e[k] for k in _RESULT}}
            )
        return by_cell


def pending_comparison_checks(
    ws: Workspace,
    *,
    source_collections: dict[str, set[str]] | None = None,
    item_col_ids: Callable[[str], frozenset[str]] | None = None,
) -> list[dict[str, Any]]:
    """Count unchecked and expired comparison cells per active question, sorted by latest cell update DESC."""
    conn = ws.db.conn
    rows = conn.execute(
        """SELECT cc.row_id, cc.column_id, cc.value, cc.note, cc.check_state, cc.check_sig, cc.updated_at,
                  cr.rq_id, cr.item_id, cr.method_id,
                  col.type AS col_type,
                  rq.statement AS question
           FROM compare_cells cc
           JOIN compare_rows cr ON cr.id = cc.row_id
           JOIN compare_columns col ON col.id = cc.column_id
           JOIN items rq ON rq.id = cr.rq_id
           WHERE rq.kind = 'question' AND rq.retracted = 0 AND rq.check_state != 'rejected'
             AND cr.removed = 0 AND col.removed = 0 AND col.rq_id = cr.rq_id"""
    ).fetchall()
    if not rows:
        return []
    loader = _PendingComparisonLoader(conn)
    row_meta = loader.load_row_meta(rows)
    ev_by_cell = loader.load_evidence_by_cell(rows)
    by_rq: dict[str, dict[str, Any]] = {}
    for r in rows:
        ctype, cand_srcs, cand_item_id = row_meta[r["row_id"]]
        if ctype != r["col_type"]:
            continue
        evidence = ev_by_cell.get((r["row_id"], r["column_id"]), [])
        state = compute_check_state(
            stored_state=r["check_state"],
            stored_sig=r["check_sig"],
            current_sig=_signature(r["value"], r["note"], evidence),
        )
        if state not in ("unchecked", "expired"):
            continue
        rq_id = r["rq_id"]
        entry = by_rq.setdefault(
            rq_id,
            {
                "rq_id": rq_id,
                "question": r["question"],
                "unchecked": 0,
                "expired": 0,
                "_latest": "",
                "_sources": set(),
                "_extra_cols": set(),
            },
        )
        entry[state] += 1
        entry["_sources"].update(cand_srcs)
        if cand_item_id and item_col_ids is not None:
            entry["_extra_cols"].update(item_col_ids(cand_item_id))
        for e in evidence:
            entry["_sources"].update(e["source_ids"])
        updated_at = str(r["updated_at"] or "")
        if updated_at > entry["_latest"]:
            entry["_latest"] = updated_at
    if source_collections is None:
        source_collections = source_collection_map(ws) if by_rq else {}
    ordered = sorted(by_rq.values(), key=lambda e: e["rq_id"])
    ordered.sort(key=lambda e: e["_latest"], reverse=True)
    return [
        {
            "rq_id": e["rq_id"],
            "question": e["question"],
            "unchecked": e["unchecked"],
            "expired": e["expired"],
            "total": e["unchecked"] + e["expired"],
            "collection_ids": sorted(
                e["_extra_cols"] | {cid for sid in e["_sources"] for cid in source_collections.get(sid, ())}
            ),
        }
        for e in ordered
    ]


def delete_comparison_rows(tx: Any, rq_id: str) -> dict[str, int]:
    """Delete a question's comparison rows, columns, cells, evidence, and orphaned proposals (logged for Undo)."""
    row_ids = [r["id"] for r in tx.conn.execute("SELECT id FROM compare_rows WHERE rq_id = ?", (rq_id,)).fetchall()]
    col_ids = [r["id"] for r in tx.conn.execute("SELECT id FROM compare_columns WHERE rq_id = ?", (rq_id,)).fetchall()]
    return delete_compare_rows_and_cols(tx, row_ids, col_ids)


def describe_cell(ws: Workspace, target_id: str, after: dict[str, Any]) -> tuple[str, dict[str, Any], dict[str, Any]] | None:
    """Label, current and proposed content of a proposal's cell (`<row id>:<column id>`), with evidence in words."""
    if not isinstance(after, dict):
        return None
    row_id, _, column_id = target_id.partition(":")
    conn = ws.db.conn
    row = conn.execute("SELECT * FROM compare_rows WHERE id = ?", (row_id,)).fetchone()
    col = conn.execute("SELECT * FROM compare_columns WHERE id = ?", (column_id,)).fetchone()
    if row is None or col is None:
        return None

    def words(value: str, note: str, rows: list[Any]) -> dict[str, Any]:
        lines = []
        for e in _evidence(conn, rows):
            where = ", ".join(x for x in (e["source_slug"], e["id"], *(str(e[k]) for k in _RESULT if e[k])) if x)
            lines.append(f"{e['text']} ({where}{', withdrawn' if e['withdrawn'] else ''})")
        return {"value": value.replace("_", " "), "note": note, "evidence": lines}

    cell = conn.execute("SELECT * FROM compare_cells WHERE row_id = ? AND column_id = ?", (row_id, column_id)).fetchone()
    stored = conn.execute("SELECT * FROM compare_evidence WHERE row_id = ? AND column_id = ? ORDER BY position, id", (row_id, column_id)).fetchall()
    proposed = []
    raw_ev = after.get("evidence")
    if isinstance(raw_ev, list):
        for e in raw_ev:
            if not isinstance(e, dict):
                continue
            eid = e.get("id")
            if not isinstance(eid, str) or not eid.strip():
                continue
            eid = eid.strip()
            # Evidence deleted since the proposal was made is left out; accepting then fails with the reason.
            for key, table in (("quote_id", "quotes"), ("item_id", "items")):
                if conn.execute(f"SELECT 1 FROM {table} WHERE id = ?", (eid,)).fetchone():
                    details = {k: (str(e[k]) if isinstance(e.get(k), (str, int, float)) else "") for k in _RESULT}
                    proposed.append({"quote_id": None, "item_id": None, key: eid, **details})
    raw_val = after.get("value")
    raw_note = after.get("note")
    return (
        f"{_candidate(ws, row)['name'][:80]} · {col['name']}",
        words(cell["value"], cell["note"], stored) if cell else words("", "", []),
        words(raw_val if isinstance(raw_val, str) else "", raw_note if isinstance(raw_note, str) else "", proposed),
    )

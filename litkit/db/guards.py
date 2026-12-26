"""Unified write-permission guards, ownership promotion, cascading quote lock, and manuscript isolation."""
from __future__ import annotations

import sqlite3
from collections.abc import Iterable, Mapping
from typing import Any

from ..models.common import Actor, canonical_digest, now_iso


class AuthorityError(PermissionError):
    """Raised when an agent attempts to mutate, unlink, or delete a human-owned/locked entity."""


class ManuscriptError(ValueError):
    """Raised when a manuscript source is passed to evidence, knowledge, scope, or search."""


class UndoConflictError(RuntimeError):
    """Raised when undoing an agent session would overwrite a subsequent human mutation."""


# Tables that support human ownership promotion + check state columns.
CHECKED_TABLES = frozenset({
    "items",
    "quotes",
    "source_profile_fields",
    "source_types",
    "source_paper_rqs",
    "source_rq_coverage",
    "evaluation_findings",
    "code_nodes",
    "code_assignments",
    "compare_cells",
})

OWNED_TABLES = CHECKED_TABLES | frozenset({
    "sources",
    "source_collections",
    "source_summaries",
    "annotations",
    "notes",
    "item_relations",
    "methods",
    "compare_rows",
    "compare_columns",
    "item_paper_rqs",
    "review_inclusions",
    "visualizations",
})


def require_write_permission(row: Mapping[str, Any] | sqlite3.Row, actor: Actor, *, entity: str = "record") -> None:
    """Enforce human authority: agents may NEVER mutate human-owned, rejected, or retracted records.

    Crucially, even if a previously approved record's check_state expires ('expired' / ↻),
    its owner remains 'human', so agents must still submit a proposal instead of overwriting.
    """
    if actor == "human":
        return
    data = dict(row) if isinstance(row, sqlite3.Row) else row
    if data.get("owner") == "human":
        raise AuthorityError(f"{entity} is human-owned (approved or authored by you); submit a proposal instead")
    if data.get("check_state") == "rejected":
        raise AuthorityError(f"{entity} was rejected by you; submit a proposal instead")
    if bool(data.get("retracted")):
        raise AuthorityError(f"{entity} was retracted by you and cannot be modified by an agent")


def require_quote_writable(conn: sqlite3.Connection, quote_id: str, actor: Actor) -> None:
    """Block agents from mutating/deleting a quote if it is human-owned OR cited by any human-owned entity."""
    if actor == "human":
        return
    row = conn.execute("SELECT * FROM quotes WHERE id = ?", (quote_id,)).fetchone()
    if row is None:
        raise LookupError(f"quote not found: {quote_id}")
    require_write_permission(dict(row), actor, entity=f"quote {quote_id}")
    refs = (
        ("items", "SELECT i.id FROM item_quotes iq JOIN items i ON i.id = iq.item_id WHERE iq.quote_id = ? AND i.owner = 'human' LIMIT 1"),
        ("source_profile_fields", "SELECT source_id FROM source_profile_fields WHERE quote_id = ? AND owner = 'human' LIMIT 1"),
        ("source_types", "SELECT source_id FROM source_types WHERE quote_id = ? AND owner = 'human' LIMIT 1"),
        ("source_paper_rqs", "SELECT id FROM source_paper_rqs WHERE quote_id = ? AND owner = 'human' LIMIT 1"),
        ("source_rq_coverage", "SELECT c.source_id || ':' || c.rq_id FROM source_rq_coverage c, json_each(c.quote_ids_json) j WHERE j.value = ? AND c.owner = 'human' LIMIT 1"),
        ("methods", "SELECT m.id FROM method_quotes mq JOIN methods m ON m.id = mq.method_id WHERE mq.quote_id = ? AND m.owner = 'human' LIMIT 1"),
        ("compare_cells", "SELECT c.row_id FROM compare_evidence e JOIN compare_cells c ON c.row_id = e.row_id AND c.column_id = e.column_id WHERE e.quote_id = ? AND c.owner = 'human' LIMIT 1"),
        ("code_assignments", "SELECT code_id FROM code_assignments WHERE quote_id = ? AND owner = 'human' LIMIT 1"),
    )
    for table, sql in refs:
        if hit := conn.execute(sql, (quote_id,)).fetchone():
            raise AuthorityError(
                f"quote {quote_id} backs a human-owned record in {table} ({hit[0]}); agents cannot modify or delete it"
            )


def require_non_manuscript(conn: sqlite3.Connection, source_id: str | None, *, what: str = "evidence") -> None:
    """Refuse manuscript sources in evidence, knowledge, collections, reviews, search, or visualizations."""
    if not source_id:
        return
    row = conn.execute("SELECT slug, kind FROM sources WHERE id = ?", (source_id,)).fetchone()
    if row is not None and row["kind"] == "manuscript":
        raise ManuscriptError(f"{row['slug']} is a manuscript and cannot be used in {what}")


def promote_record_to_human(
    tx: Any,
    table: str,
    pk: dict[str, Any],
    *,
    check_sig: str | None = None,
    check_note: str | None = None,
    cascade_quote_ids: Iterable[str] | None = (),
    ts: str | None = None,
) -> dict[str, Any]:
    """Atomically promote a record to human ownership on approval (✓) or human edit.

    Preserves immutable origin_actor and origin_model while promoting owner='human' and
    cascading human ownership to any directly cited backing quotes.
    """
    if getattr(tx, "actor", None) != "human":
        raise AuthorityError("ownership promotion is human-only")
    if table not in OWNED_TABLES:
        raise ValueError(f"table {table!r} does not support ownership promotion")
    stamp = ts or now_iso()
    existing = tx.fetch_one(table, pk)
    prev_approved = existing.get("approved_at") if existing is not None else None
    updates: dict[str, Any] = {"owner": "human", "approved_at": prev_approved or stamp, "updated_at": stamp}
    if table in CHECKED_TABLES:
        updates["check_state"] = "checked"
        if check_sig is not None:
            updates["check_sig"] = check_sig
        if check_note is not None:
            updates["check_note"] = check_note
    updated = tx.update_row(table, pk, updates)
    for qid in dict.fromkeys(q for q in (cascade_quote_ids or ()) if q):
        qrow = tx.fetch_one("quotes", {"id": qid})
        if qrow is not None:
            qsig = canonical_digest({
                "source_id": qrow["source_id"],
                "text": qrow["text"],
                "label": qrow.get("label") or "",
            })
            if qrow["owner"] != "human" or qrow["check_state"] != "checked" or qrow.get("check_sig") != qsig:
                tx.update_row(
                    "quotes",
                    {"id": qid},
                    {
                        "owner": "human",
                        "check_state": "checked",
                        "check_sig": qsig,
                        "approved_at": qrow.get("approved_at") or stamp,
                        "updated_at": stamp,
                    },
                )
    return updated

"""Atomic session/job Undo and entity revision history over the SQLite `revisions` table."""
from __future__ import annotations

import json
import sqlite3
from typing import Any

from ..models.common import Actor
from .connection import (
    _UNLOGGED_TABLES,
    JSON_EACH_SQL,
    Database,
    Tx,
    escape_like,
    introspect_foreign_keys,
    json_id_array,
)
from .guards import UndoConflictError
from .search_store import (
    delete_search_unit,
    delete_search_units_for_source,
    index_block,
    index_figure,
    index_item,
    index_note,
    index_source,
    reindex_source_title,
)


def _pk_key(table: str, pk: dict[str, Any]) -> tuple[str, tuple[tuple[str, Any], ...]]:
    return (table, tuple(sorted(pk.items())))


def _load_deltas(row: Any) -> list[dict[str, Any]]:
    data = json.loads(row["deltas_json"] or "[]")
    return data if isinstance(data, list) else []


def record_session_parent(db: Database, session_id: str, parent_id: str) -> None:
    """Remember that `session_id` is a subagent of `parent_id`, so Undo of the parent includes its writes."""
    with db.transaction(actor="agent", record_revision=False) as tx:
        tx.conn.execute("INSERT OR IGNORE INTO session_parents(session_id, parent_id) VALUES (?, ?)", (session_id, parent_id))


def session_tree(conn: Any, session_ids: list[str] | set[str], *, include_ancestors: bool = False) -> list[str]:
    """Return `session_ids` plus all descendant subagent sessions (and optionally ancestors)."""
    seeds = sorted({str(s).strip() for s in session_ids if str(s).strip()})
    if not seeds:
        return []
    if not include_ancestors:
        rows = conn.execute(
            "WITH RECURSIVE tree(sid) AS (SELECT value FROM json_each(?) UNION "
            "SELECT p.session_id FROM session_parents p JOIN tree ON p.parent_id = tree.sid) SELECT sid FROM tree",
            (json.dumps(seeds),),
        ).fetchall()
        return [str(r["sid"]) for r in rows if r["sid"]]
    rows = conn.execute(
        "WITH RECURSIVE tree(sid) AS ("
        "SELECT value FROM json_each(?) UNION "
        "SELECT p.session_id FROM session_parents p JOIN tree ON p.parent_id = tree.sid UNION "
        "SELECT p.parent_id FROM session_parents p JOIN tree ON p.session_id = tree.sid"
        ") SELECT sid FROM tree",
        (json.dumps(seeds),),
    ).fetchall()
    return [str(r["sid"]) for r in rows if r["sid"]]


def _session_tree(conn: Any, session_ids: list[str]) -> list[str]:
    """`session_ids` and all their subagent sessions."""
    return session_tree(conn, session_ids)


def _query_open_agent_revisions(
    conn: Any,
    session_ids: list[str],
    *,
    after_rev_id: int | None = None,
    max_rev_id: int | None = None,
    limit: int | None = None,
) -> list[Any]:
    """Return non-reverted agent revisions for `session_ids` (and subagents) in `(after_rev_id, max_rev_id]`, newest first."""
    tree_sids = _session_tree(conn, session_ids)
    if not tree_sids:
        return []
    clauses = ""
    params: list[Any] = [json_id_array(tree_sids)]
    if after_rev_id is not None:
        clauses += " AND rev_id > ?"
        params.append(after_rev_id)
    if max_rev_id is not None:
        clauses += " AND rev_id <= ?"
        params.append(max_rev_id)
    limit_sql = ""
    if limit is not None:
        limit_sql = " LIMIT ?"
        params.append(limit)
    return conn.execute(
        f"SELECT * FROM revisions WHERE reverted_by_rev_id IS NULL AND actor = 'agent' "
        f"AND session_id IN ({JSON_EACH_SQL}){clauses} ORDER BY rev_id DESC{limit_sql}",
        params,
    ).fetchall()


def has_open_agent_revisions(
    db: Database,
    session_ids: list[str],
    *,
    after_rev_id: int | None = None,
    max_rev_id: int | None = None,
) -> bool:
    """Return True if any non-reverted agent revisions exist for `session_ids` (or subagents) in the optional range."""
    clean_sids = [s for s in dict.fromkeys(session_ids) if s]
    if not clean_sids:
        return False
    if after_rev_id is not None and max_rev_id is not None and max_rev_id <= after_rev_id:
        return False
    with db._lock:
        return bool(
            _query_open_agent_revisions(
                db.conn, clean_sids, after_rev_id=after_rev_id, max_rev_id=max_rev_id, limit=1
            )
        )


def items_written(db: Database, session_id: str) -> list[str]:
    """Ids of surviving items `session_id` or its subagents created or changed, oldest first (undone writes left out)."""
    with db._lock:
        sids = _session_tree(db.conn, [session_id])
        rows = db.conn.execute(
            "SELECT i.id AS item_id FROM revisions r, json_each(r.deltas_json) d "
            "JOIN items i ON i.id = json_extract(d.value, '$.pk.id') "
            f"WHERE r.reverted_by_rev_id IS NULL AND r.session_id IN ({JSON_EACH_SQL}) "
            "AND json_extract(d.value, '$.table') = 'items' GROUP BY i.id ORDER BY MIN(r.rev_id)",
            (json_id_array(sids),),
        ).fetchall()
    return [r["item_id"] for r in rows]


def _root_session(tx: Tx, session_id: str) -> str:
    seen: set[str] = set()
    while session_id not in seen:
        seen.add(session_id)
        row = tx.conn.execute("SELECT parent_id FROM session_parents WHERE session_id = ?", (session_id,)).fetchone()
        if row is None:
            break
        session_id = row["parent_id"]
    return session_id


def entity_history(db: Database, table: str, pk_value: str, *, pk_col: str = "id") -> list[dict[str, Any]]:
    """Chronological revisions touching `(table, {pk_col: pk_value})`."""
    # Pre-filter with JSON-encoded substrings to avoid parsing unrelated deltas_json rows.
    tbl_tok = json.dumps(table, ensure_ascii=False)
    val_tok = json.dumps(pk_value, ensure_ascii=False)
    rows = db.conn.execute(
        "SELECT * FROM revisions WHERE instr(deltas_json, ?) > 0 AND instr(deltas_json, ?) > 0 ORDER BY rev_id ASC",
        (tbl_tok, val_tok),
    ).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        matched = [
            d for d in _load_deltas(r)
            if d.get("table") == table and (d.get("pk") or {}).get(pk_col) == pk_value
        ]
        if matched:
            out.append({
                "rev_id": r["rev_id"],
                "at": r["at"],
                "actor": r["actor"],
                "session_id": r["session_id"],
                "job_id": r["job_id"],
                "tool": r["tool"],
                "summary": r["summary"],
                "reverted_by_rev_id": r["reverted_by_rev_id"],
                "deltas": matched,
            })
    return out


# Rows code derives from a manuscript (re-scanned any time): losing one is no loss of work.
_DERIVED_TABLES = _UNLOGGED_TABLES | {"manuscript_citations"}


def _foreign_keys(
    tx: Tx,
) -> tuple[
    dict[str, list[tuple[str, tuple[tuple[str, str], ...], bool]]],
    dict[str, list[str]],
    dict[str, list[tuple[str, tuple[tuple[str, str], ...], str]]],
    dict[str, set[str]],
]:
    """(incoming refs, pks, outgoing refs per child table, nullable columns per table)."""
    raw_pks, nullable_cols, fk_edges = introspect_foreign_keys(tx.conn)
    pks = {table: list(cols) for table, cols in raw_pks.items()}
    refs: dict[str, list[tuple[str, tuple[tuple[str, str], ...], bool]]] = {}
    outgoing: dict[str, list[tuple[str, tuple[tuple[str, str], ...], str]]] = {}
    for table, parent, col_pairs, on_del in fk_edges:
        if table not in _DERIVED_TABLES:
            refs.setdefault(parent, []).append((table, col_pairs, on_del == "CASCADE"))
        outgoing.setdefault(table, []).append((parent, col_pairs, on_del))
    return refs, pks, outgoing, nullable_cols


def _sanitize_for_restore(
    tx: Tx,
    table: str,
    row_data: dict[str, Any],
    outgoing: dict[str, list[tuple[str, tuple[tuple[str, str], ...], str]]],
    nullable_cols: dict[str, set[str]],
) -> tuple[dict[str, Any] | None, str | None]:
    """Check outgoing FKs before replaying a delete/update.

    Nullifies nullable ON DELETE SET NULL references whose parent was deleted; returns (None, missing_desc)
    when a required/cascading parent row no longer exists.
    """
    data = dict(row_data)
    nulls = nullable_cols.get(table, set())
    for parent, col_pairs, on_del in outgoing.get(table, ()):
        if any(data.get(child_col) is None for child_col, _ in col_pairs):
            continue
        where = " AND ".join(f'"{parent_col}" = ?' for _, parent_col in col_pairs)
        params = tuple(data[child_col] for child_col, _ in col_pairs)
        if tx.conn.execute(f'SELECT 1 FROM "{parent}" WHERE {where} LIMIT 1', params).fetchone() is not None:
            continue
        if on_del == "SET NULL" and all(child_col in nulls for child_col, _ in col_pairs):
            for child_col, _ in col_pairs:
                data[child_col] = None
        else:
            missing_pk = {parent_col: val for (_, parent_col), val in zip(col_pairs, params)}
            return None, f"{parent} {missing_pk}"
    return data, None


def _collect_dependents(
    tx: Tx,
    table: str,
    row: dict[str, Any],
    refs: dict[str, list[tuple[str, tuple[tuple[str, str], ...], bool]]],
    pks: dict[str, list[str]],
    out: set[tuple[str, tuple[tuple[str, Any], ...]]],
) -> None:
    """Add to `out` every row that deleting `row` would delete (followed further) or unlink through foreign keys."""
    for child, col_pairs, cascades in refs.get(table, ()):
        if any(row.get(parent_col) is None for _, parent_col in col_pairs):
            continue
        where = " AND ".join(f'"{child_col}" = ?' for child_col, _ in col_pairs)
        params = tuple(row[parent_col] for _, parent_col in col_pairs)
        for r in tx.conn.execute(f'SELECT * FROM "{child}" WHERE {where}', params).fetchall():
            key = _pk_key(child, {c: r[c] for c in pks[child]})
            if child == "item_objections" and r["who"] == "basis":
                continue  # raised by code, whoever changed the evidence
            if key not in out:
                out.add(key)
                if cascades:
                    _collect_dependents(tx, child, dict(r), refs, pks, out)
    json_refs = {
        "quotes": ("source_rq_coverage", "quote_ids_json"),
        "items": ("reviews", "questions_json"),
    }
    if (jref := json_refs.get(table)) is not None and row.get("id") is not None:
        child, jcol = jref
        if child in pks:
            for r in tx.conn.execute(
                f'SELECT * FROM "{child}" WHERE EXISTS (SELECT 1 FROM json_each("{jcol}") WHERE value = ?)',
                (row["id"],),
            ).fetchall():
                out.add(_pk_key(child, {c: r[c] for c in pks[child]}))


def _dependents_message(
    tx: Tx,
    dependents: set[tuple[str, tuple[tuple[str, Any], ...]]],
    later: list[tuple[int, str, str | None, dict[str, Any]]],
    pks: dict[str, list[str]],
) -> str:
    """Whose rows still depend on what Undo would remove; a row a human touched, or no revision names, is the user's."""
    by_agent: dict[tuple[str, tuple[tuple[str, Any], ...]], str] = {}
    by_human = set()
    for _, actor, session_id, d in later:
        row = d.get("after") or d.get("before") or {}
        cols = pks.get(d["table"], [])
        if not all(c in row for c in cols):
            continue
        key = _pk_key(d["table"], {c: row[c] for c in cols})
        if actor == "human":
            by_human.add(key)
        elif session_id:
            by_agent[key] = _root_session(tx, session_id)
    counts: dict[str, dict[str, int]] = {}
    for key in dependents:
        who = "" if key in by_human else by_agent.get(key, "")
        tables = counts.setdefault(who, {})
        tables[key[0]] = tables.get(key[0], 0) + 1

    def listed(who: str) -> str:
        return ", ".join(f"{t.replace('_', ' ')} ({n})" for t, n in sorted(counts[who].items()))

    def named(sid: str) -> str:
        job = tx.conn.execute("SELECT cmd, args_text FROM jobs WHERE session_id = ?", (sid,)).fetchone()
        return f"agent job /{job['cmd']} {job['args_text']}".strip() + f" ({sid})" if job else f"agent session {sid}"

    parts = [f"your own work: {listed('')} (remove or unlink it first)"] if "" in counts else []
    parts += [f"{named(s)}: {listed(s)} (undo that first, or both together)" for s in sorted(filter(None, counts))]
    return "Cannot undo: later work depends on it. " + "; ".join(parts)


def _check_undo_conflicts(
    tx: Tx,
    targets: list[dict[str, Any]],
) -> tuple[
    list[tuple[int, str, str | None, dict[str, Any]]],
    dict[str, list[tuple[str, tuple[tuple[str, str], ...], bool]]],
    dict[str, list[str]],
    dict[str, list[tuple[str, tuple[tuple[str, str], ...], str]]],
    dict[str, set[str]],
    set[tuple[str, tuple[tuple[str, Any], ...]]],
]:
    """Detect later human conflicts (raises UndoConflictError) and seed dependent rows from later agent revisions."""
    target_ids = {r["rev_id"] for r in targets}
    first_touch: dict[tuple[str, tuple[tuple[str, Any], ...]], int] = {}
    target_ops: dict[tuple[str, tuple[tuple[str, Any], ...]], set[str]] = {}
    target_update_cols: dict[tuple[str, tuple[tuple[str, Any], ...]], set[str]] = {}
    for rev in targets:  # newest first, so the oldest revision of each row wins
        for d in rev["deltas"]:
            k = _pk_key(d["table"], d["pk"])
            first_touch[k] = rev["rev_id"]
            op = str(d.get("op") or "")
            target_ops.setdefault(k, set()).add(op)
            if op == "update":
                before_row = d.get("before") or {}
                after_row = d.get("after") or {}
                changed = {col for col in before_row if before_row.get(col) != after_row.get(col)}
                target_update_cols.setdefault(k, set()).update(changed)

    # Whatever others changed since. An earlier Undo is logged as human but only restored older values.
    later = [
        (r["rev_id"], r["actor"], r["session_id"], d)
        for r in tx.conn.execute(
            "SELECT rev_id, actor, session_id, deltas_json FROM revisions "
            "WHERE rev_id > ? AND tool IS NOT 'undo' AND reverted_by_rev_id IS NULL ORDER BY rev_id ASC",
            (min(target_ids),),
        ).fetchall()
        if r["rev_id"] not in target_ids
        for d in _load_deltas(r)
    ]
    refs, pks, outgoing, nullable_cols = _foreign_keys(tx)
    dependents: set[tuple[str, tuple[tuple[str, Any], ...]]] = set()
    for rev_id, by, _, d in later:
        key = _pk_key(d["table"], d["pk"])
        if key not in first_touch or rev_id < first_touch[key]:
            continue
        if d.get("fk_set_null"):
            ops = target_ops.get(key, set())
            if "delete" not in ops:
                if "insert" in ops:
                    continue
                before_row = d.get("before") or {}
                after_row = d.get("after") or {}
                later_cols = {col for col in after_row if before_row.get(col) != after_row.get(col)}
                if not (later_cols & target_update_cols.get(key, set())):
                    continue
        if by == "human":
            raise UndoConflictError(f"Cannot undo: human revision #{rev_id} modified {d['table']} {d['pk']}")
        if d["table"] in pks:
            dependents.add(key)
    return later, refs, pks, outgoing, nullable_cols, dependents


def _replay_undo_delta(
    tx: Tx,
    d: dict[str, Any],
    *,
    refs: dict[str, list[tuple[str, tuple[tuple[str, str], ...], bool]]],
    pks: dict[str, list[str]],
    outgoing: dict[str, list[tuple[str, tuple[tuple[str, str], ...], str]]],
    nullable_cols: dict[str, set[str]],
    dependents: set[tuple[str, tuple[tuple[str, Any], ...]]],
    before_source_titles: dict[str, str],
    touched: dict[str, set[Any]],
) -> tuple[int, int]:
    """Invert one revision delta and record any searchable entities it touched -> (reverted_inc, skipped_inc)."""
    op, table, pk = d["op"], d["table"], d["pk"]
    reverted_inc = 0
    skipped_inc = 0
    if op == "insert":
        if (cur := tx.fetch_one(table, pk)) is not None:
            _collect_dependents(tx, table, cur, refs, pks, dependents)
            if table == "sources" and "id" in pk:
                sid_str = str(pk["id"])
                before_source_titles.setdefault(sid_str, str(cur.get("title") or ""))
                # Clean search_fts before ON DELETE CASCADE removes search_units rows.
                delete_search_units_for_source(tx, sid_str)
            tx.delete_row(table, pk)
            reverted_inc = 1
    elif op == "delete":
        before = d.get("before")
        if before and tx.fetch_one(table, pk) is None:
            clean_before, _ = _sanitize_for_restore(tx, table, before, outgoing, nullable_cols)
            if clean_before is None:
                return 0, 1
            try:
                tx.insert_row(table, clean_before, pk)
                reverted_inc = 1
            except sqlite3.IntegrityError as exc:
                raise UndoConflictError(f"Cannot undo: cannot restore {table} {pk} ({exc})") from exc
    elif op == "update":
        before = d.get("before")
        after = d.get("after")
        if before is not None and (cur := tx.fetch_one(table, pk)) is not None:
            if table == "sources" and "id" in pk:
                before_source_titles.setdefault(str(pk["id"]), str(cur.get("title") or ""))
            # Revert ONLY columns that this delta actually changed so unrelated/unlogged columns stay untouched.
            if isinstance(after, dict) and after:
                changed_keys = {k for k in before if k not in pk and before.get(k) != after.get(k)}
            else:
                changed_keys = {k for k in before if k not in pk}
            if not changed_keys:
                return 0, 0
            merged = {**cur, **{k: before[k] for k in changed_keys}}
            clean_before, missing = _sanitize_for_restore(tx, table, merged, outgoing, nullable_cols)
            if clean_before is None:
                raise UndoConflictError(
                    f"Cannot undo: referenced {missing} no longer exists for {table} {pk}"
                )
            updates = {k: clean_before[k] for k in changed_keys if k in clean_before}
            if not updates:
                return 0, 0
            try:
                tx.update_row(table, pk, updates)
                reverted_inc = 1
            except sqlite3.IntegrityError as exc:
                raise UndoConflictError(f"Cannot undo: cannot restore {table} {pk} ({exc})") from exc

    if table in ("items", "notes", "sources") and "id" in pk:
        touched[table].add(str(pk["id"]))
    elif table == "source_blocks" and "source_id" in pk and "block_id" in pk:
        touched["source_blocks"].add((str(pk["source_id"]), str(pk["block_id"])))
    elif table == "source_figures" and "source_id" in pk and "fig_id" in pk:
        touched["source_figures"].add((str(pk["source_id"]), str(pk["fig_id"])))
    return reverted_inc, skipped_inc


def _reindex_touched_entities(
    tx: Tx,
    touched: dict[str, set[Any]],
    before_source_titles: dict[str, str],
) -> None:
    """Sync search_units and search_fts for every item, note, source, block, and figure touched by Undo."""
    for iid in touched["items"]:
        row = tx.fetch_one("items", {"id": iid})
        if row is None:
            delete_search_unit(tx, f"item:{iid}")
        else:
            index_item(tx, row)
    for nid in touched["notes"]:
        row = tx.fetch_one("notes", {"id": nid})
        if row is None:
            delete_search_unit(tx, f"note:{nid}")
        else:
            index_note(tx, row)
    for sid in touched["sources"]:
        row = tx.fetch_one("sources", {"id": sid})
        if row is None:
            delete_search_units_for_source(tx, sid)
            esc_sid = escape_like(sid)
            tx.conn.execute(
                "DELETE FROM search_fts WHERE unit_id = ? "
                "OR unit_id LIKE ? ESCAPE '\\' OR unit_id LIKE ? ESCAPE '\\'",
                (f"source:{sid}", f"chunk:{esc_sid}:%", f"figure:{esc_sid}:%"),
            )
            tx.touched_tables.add("search_fts")
        elif row.get("kind") != "manuscript":
            index_source(tx, row)
            new_title = str(row.get("title") or "")
            if sid in before_source_titles and new_title != before_source_titles[sid]:
                reindex_source_title(tx, sid, new_title)
    for sid, bid in touched["source_blocks"]:
        src = tx.fetch_one("sources", {"id": sid})
        if src is None or src.get("kind") == "manuscript":
            continue
        blk = tx.fetch_one("source_blocks", {"source_id": sid, "block_id": bid})
        index_block(tx, sid, str(src.get("title") or ""), str(src.get("kind") or ""), blk, block_id=bid)
    for sid, fid in touched["source_figures"]:
        src = tx.fetch_one("sources", {"id": sid})
        if src is None or src.get("kind") == "manuscript":
            continue
        fig = tx.fetch_one("source_figures", {"source_id": sid, "fig_id": fid})
        if fig is None or not (str(fig.get("label") or "").strip() or str(fig.get("caption") or "").strip()):
            delete_search_unit(tx, f"figure:{sid}:{fid}")
        else:
            index_figure(tx, sid, str(src.get("title") or ""), fig)


def undo_session(
    db: Database,
    session_ids: list[str],
    *,
    actor: Actor = "human",
    summary: str = "",
    after_rev_id: int | None = None,
    max_rev_id: int | None = None,
) -> dict[str, Any]:
    """Atomically revert all non-reverted agent revisions of `session_ids` and their subagents, newest-first.

    When `after_rev_id` / `max_rev_id` are given (e.g. a single chat turn within a multi-turn session),
    only revisions inside `(after_rev_id, max_rev_id]` are targeted while later revisions (even in the
    same session) still participate in conflict checking.

    Refuses with UndoConflictError (leaving DB unchanged) if anyone else changed a `(table, pk)` after
    these revisions did, or if a row made outside these revisions still references a row Undo would
    delete: the foreign key would delete or unlink it without a trace.
    """
    if actor != "human":
        raise PermissionError("Undo is human-only")
    clean_sids = [s for s in dict.fromkeys(session_ids) if s]
    if not clean_sids:
        raise ValueError("session_ids must be non-empty")
    if after_rev_id is not None and (isinstance(after_rev_id, bool) or not isinstance(after_rev_id, int) or after_rev_id < 0):
        raise ValueError("after_rev_id must be a non-negative integer")
    if max_rev_id is not None and (isinstance(max_rev_id, bool) or not isinstance(max_rev_id, int) or max_rev_id < 0):
        raise ValueError("max_rev_id must be a non-negative integer")
    if after_rev_id is not None and max_rev_id is not None and max_rev_id < after_rev_id:
        return {"undone_revisions": [], "reverted_deltas": 0}

    reverted_count = 0
    skipped_count = 0
    touched: dict[str, set[Any]] = {
        "items": set(),
        "notes": set(),
        "sources": set(),
        "source_blocks": set(),
        "source_figures": set(),
    }
    before_source_titles: dict[str, str] = {}
    target_ids: set[int] = set()
    undo_rev_id: int | None = None
    with db.transaction(
        actor="human",
        tool="undo",
        summary=summary or f"undo sessions {', '.join(clean_sids)}",
    ) as tx:
        raw_targets = _query_open_agent_revisions(
            tx.conn, clean_sids, after_rev_id=after_rev_id, max_rev_id=max_rev_id
        )
        targets = [{"rev_id": r["rev_id"], "deltas": _load_deltas(r)} for r in raw_targets]
        if not targets:
            return {"undone_revisions": [], "reverted_deltas": 0}

        target_ids = {r["rev_id"] for r in targets}
        later, refs, pks, outgoing, nullable_cols, dependents = _check_undo_conflicts(tx, targets)

        # Newest-first, so whatever still references a row at its turn was not made by these sessions.
        for rev in targets:
            for d in reversed(rev["deltas"]):
                rev_inc, skip_inc = _replay_undo_delta(
                    tx,
                    d,
                    refs=refs,
                    pks=pks,
                    outgoing=outgoing,
                    nullable_cols=nullable_cols,
                    dependents=dependents,
                    before_source_titles=before_source_titles,
                    touched=touched,
                )
                reverted_count += rev_inc
                skipped_count += skip_inc
        if dependents:
            raise UndoConflictError(_dependents_message(tx, dependents, later, pks))

        _reindex_touched_entities(tx, touched, before_source_titles)

        undo_rev_id = tx.flush_revision(force=True)
        if undo_rev_id is not None:
            tx.conn.execute(
                f"UPDATE revisions SET reverted_by_rev_id = ? WHERE rev_id IN ({JSON_EACH_SQL})",
                (undo_rev_id, json.dumps(sorted(target_ids))),
            )

    return {
        "undo_rev_id": undo_rev_id,
        "undone_revisions": sorted(target_ids),
        "reverted_deltas": reverted_count,
        "skipped_deltas": skipped_count,
    }

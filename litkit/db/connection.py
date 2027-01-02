"""Hardened SQLite WAL connection manager and atomic revision-logged transactions."""
from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
from collections.abc import Callable, Iterable
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from ..models.common import Actor, now_iso, quote_check_sig, short_id
from .schema import DDL, INDEX_DDL, SCHEMA_VERSION, TABLE_DDL

PRAGMAS = (
    "PRAGMA foreign_keys = ON",
    "PRAGMA journal_mode = WAL",
    "PRAGMA synchronous = NORMAL",
    "PRAGMA trusted_schema = OFF",
    "PRAGMA busy_timeout = 10000",
)

# Tables whose mutations should not recursively record revision rows.
_UNLOGGED_TABLES = frozenset({"revisions", "meta_schema", "search_units", "search_fts", "embeddings", "jobs"})

JSON_EACH_SQL = "SELECT value FROM json_each(?)"


def json_id_array(values: Iterable[Any]) -> str:
    """Serialize an iterable of IDs/refs as a JSON string array for `IN (SELECT value FROM json_each(?))`."""
    return json.dumps([str(v) for v in values])


def escape_like(s: str) -> str:
    """Escape SQLite LIKE wildcards (`\\`, `%`, `_`) for use with `ESCAPE '\\'`."""
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def introspect_foreign_keys(
    conn: Any,
    *,
    excluded_tables: frozenset[str] = _UNLOGGED_TABLES,
) -> tuple[
    dict[str, tuple[str, ...]],
    dict[str, set[str]],
    list[tuple[str, str, tuple[tuple[str, str], ...], str]],
]:
    """Introspect logged tables -> `(pks, nullable_cols, [(child, parent, col_pairs, on_delete), ...])`."""
    tables = [
        str(t)
        for (t,) in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
        if t not in excluded_tables
    ]
    pks: dict[str, tuple[str, ...]] = {}
    nullable_cols: dict[str, set[str]] = {}
    for table in tables:
        cols = conn.execute(f'PRAGMA table_info("{table}")').fetchall()
        pks[table] = tuple(str(c["name"]) for c in sorted(cols, key=lambda c: c["pk"]) if c["pk"])
        nullable_cols[table] = {str(c["name"]) for c in cols if not c["notnull"]}
    fk_edges: list[tuple[str, str, tuple[tuple[str, str], ...], str]] = []
    for table in tables:
        grouped: dict[int, list[Any]] = {}
        for fk in conn.execute(f'PRAGMA foreign_key_list("{table}")').fetchall():
            grouped.setdefault(fk["id"], []).append(fk)
        for fk_rows in grouped.values():
            fk_rows.sort(key=lambda r: r["seq"])
            parent = str(fk_rows[0]["table"])
            parent_pks = pks.get(parent, ())
            col_pairs = tuple(
                (
                    str(r["from"]),
                    str(r["to"] or (parent_pks[r["seq"]] if r["seq"] < len(parent_pks) else "id")),
                )
                for r in fk_rows
            )
            on_del = str(fk_rows[0]["on_delete"] or "").upper()
            fk_edges.append((table, parent, col_pairs, on_del))
    return pks, nullable_cols, fk_edges


def _row_to_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    return dict(row) if row is not None else None


def _where_clause(pk: dict[str, Any]) -> tuple[str, list[Any]]:
    if not pk:
        raise ValueError("pk must be non-empty")
    cols = sorted(pk)
    return " AND ".join(f'"{c}" = ?' for c in cols), [pk[c] for c in cols]


class _LockedCursor:
    """In-memory materialized cursor so no active sqlite3 statement outlives Database._lock."""

    __slots__ = ("_rows", "_index", "_closed", "description", "rowcount", "lastrowid", "arraysize")

    def __init__(self, cursor: sqlite3.Cursor) -> None:
        try:
            self.description = cursor.description
            self._rows: list[Any] = cursor.fetchall() if self.description is not None else []
            self.rowcount = cursor.rowcount
            self.lastrowid = cursor.lastrowid
            self.arraysize = cursor.arraysize
        finally:
            cursor.close()
        self._index = 0
        self._closed = False

    def _require_open(self) -> None:
        if self._closed:
            raise sqlite3.ProgrammingError("Cannot operate on a closed cursor.")

    def fetchone(self) -> Any:
        self._require_open()
        if self._index >= len(self._rows):
            return None
        row = self._rows[self._index]
        self._index += 1
        return row

    def fetchmany(self, size: int | None = None) -> list[Any]:
        self._require_open()
        n = self.arraysize if size is None else size
        if n < 0:
            raise ValueError("size must be non-negative")
        if n == 0 or self._index >= len(self._rows):
            return []
        end = self._index + n
        out = self._rows[self._index:end]
        self._index = min(end, len(self._rows))
        return out

    def fetchall(self) -> list[Any]:
        self._require_open()
        out = self._rows[self._index:]
        self._index = len(self._rows)
        return out

    def close(self) -> None:
        self._closed = True
        self._rows = []

    def __enter__(self) -> _LockedCursor:
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()

    def __iter__(self) -> _LockedCursor:
        return self

    def __next__(self) -> Any:
        row = self.fetchone()
        if row is None:
            raise StopIteration
        return row


class _LockedConnection:
    """Thread-safe sqlite3.Connection proxy serializing all SQL calls under Database._lock."""

    def __init__(self, conn: sqlite3.Connection, lock: threading.RLock) -> None:
        self._conn = conn
        self._lock = lock

    def execute(self, sql: str, parameters: Any = ()) -> _LockedCursor:
        with self._lock:
            return _LockedCursor(self._conn.execute(sql, parameters))

    def executemany(self, sql: str, seq_of_parameters: Any) -> _LockedCursor:
        with self._lock:
            return _LockedCursor(self._conn.executemany(sql, seq_of_parameters))

    def executescript(self, sql_script: str) -> _LockedCursor:
        with self._lock:
            return _LockedCursor(self._conn.executescript(sql_script))

    def set_progress_handler(self, handler: Any, n: int) -> None:
        with self._lock:
            self._conn.set_progress_handler(handler, n)

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._conn, name)


class Tx:
    """Transaction handle recording exact row-level deltas for atomic Undo & history."""

    def __init__(
        self,
        conn: Any,
        actor: Actor,
        *,
        flush_fn: Callable[[Tx, bool], int | None] | None = None,
        fk_delete_graph: dict[str, list[tuple[str, tuple[tuple[str, str], ...], str, tuple[str, ...]]]] | None = None,
    ) -> None:
        self.conn = conn
        self.actor = actor
        self.deltas: list[dict[str, Any]] = []
        self.touched_tables: set[str] = set()
        self.rev_id: int | None = None
        self._flush_fn = flush_fn
        self._fk_delete_graph = fk_delete_graph or {}
        self._deleting: set[tuple[str, tuple[tuple[str, Any], ...]]] = set()

    def flush_revision(self, *, force: bool = False) -> int | None:
        """Persist (or update) this transaction's revision row now and populate `self.rev_id`."""
        if self._flush_fn is None:
            return self.rev_id
        return self._flush_fn(self, force)

    def fetch_one(self, table: str, pk: dict[str, Any]) -> dict[str, Any] | None:
        where, vals = _where_clause(pk)
        row = self.conn.execute(f'SELECT * FROM "{table}" WHERE {where}', vals).fetchone()
        return _row_to_dict(row)

    def insert_row(self, table: str, values: dict[str, Any], pk: dict[str, Any]) -> dict[str, Any]:
        cols = list(values)
        placeholders = ", ".join("?" for _ in cols)
        col_sql = ", ".join(f'"{c}"' for c in cols)
        self.conn.execute(f'INSERT INTO "{table}" ({col_sql}) VALUES ({placeholders})', [values[c] for c in cols])
        after = self.fetch_one(table, pk)
        assert after is not None
        self.touched_tables.add(table)
        if table not in _UNLOGGED_TABLES:
            self.deltas.append({"op": "insert", "table": table, "pk": dict(pk), "before": None, "after": after})
        return after

    def update_row(
        self,
        table: str,
        pk: dict[str, Any],
        updates: dict[str, Any],
        *,
        _fk_set_null: bool = False,
    ) -> dict[str, Any]:
        before = self.fetch_one(table, pk)
        if before is None:
            raise LookupError(f"{table} row not found for {pk}")
        if not updates:
            return before
        cols = list(updates)
        set_sql = ", ".join(f'"{c}" = ?' for c in cols)
        where, wvals = _where_clause(pk)
        self.conn.execute(f'UPDATE "{table}" SET {set_sql} WHERE {where}', [updates[c] for c in cols] + wvals)
        after = self.fetch_one(table, pk)
        assert after is not None
        self.touched_tables.add(table)
        if table not in _UNLOGGED_TABLES and before != after:
            delta: dict[str, Any] = {"op": "update", "table": table, "pk": dict(pk), "before": before, "after": after}
            if _fk_set_null:
                delta["fk_set_null"] = True
            self.deltas.append(delta)
        return after

    def delete_row(self, table: str, pk: dict[str, Any]) -> dict[str, Any]:
        before = self.fetch_one(table, pk)
        if before is None:
            raise LookupError(f"{table} row not found for {pk}")
        key = (table, tuple(sorted(pk.items())))
        self._deleting.add(key)
        try:
            for child_table, col_pairs, on_delete, child_pks in self._fk_delete_graph.get(table, ()):
                parent_vals = [before.get(pcol) for _, pcol in col_pairs]
                if any(v is None for v in parent_vals):
                    continue
                child_where = " AND ".join(f'"{ccol}" = ?' for ccol, _ in col_pairs)
                children = self.conn.execute(
                    f'SELECT * FROM "{child_table}" WHERE {child_where}',
                    parent_vals,
                ).fetchall()
                for crow in children:
                    child_pk = {c: crow[c] for c in child_pks}
                    child_key = (child_table, tuple(sorted(child_pk.items())))
                    if child_key == key:
                        continue
                    if on_delete == "CASCADE":
                        if child_key not in self._deleting and self.fetch_one(child_table, child_pk) is not None:
                            self.delete_row(child_table, child_pk)
                    elif on_delete == "SET NULL":
                        null_upd = {ccol: None for ccol, _ in col_pairs if crow[ccol] is not None}
                        if null_upd and self.fetch_one(child_table, child_pk) is not None:
                            self.update_row(child_table, child_pk, null_upd, _fk_set_null=True)
            where, wvals = _where_clause(pk)
            self.conn.execute(f'DELETE FROM "{table}" WHERE {where}', wvals)
            self.touched_tables.add(table)
            if table not in _UNLOGGED_TABLES:
                self.deltas.append({"op": "delete", "table": table, "pk": dict(pk), "before": before, "after": None})
            return before
        finally:
            self._deleting.discard(key)


class _TxFrame:
    """Stack frame for active transaction/savepoint revision and identity tracking."""

    __slots__ = ("tx", "record_revision", "actor", "session_id", "max_rev_id")

    def __init__(self, tx: Tx, record_revision: bool, actor: Actor, session_id: str | None) -> None:
        self.tx = tx
        self.record_revision = record_revision
        self.actor = actor
        self.session_id = session_id
        self.max_rev_id = 0


class Database:
    """Single-owner SQLite database (.litkit/litkit.db) with atomic transactions and commit hooks."""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self._is_memory = str(path) == ":memory:"
        if not self._is_memory:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.chmod(self.path.parent, 0o700)
            except OSError:
                pass
        self._lock = threading.RLock()
        self._conn = self._open()
        self._locked_conn = _LockedConnection(self._conn, self._lock)
        self._tx_depth = 0
        self._tx_owner: int | None = None
        self._tx_stack: list[_TxFrame] = []
        self._embeddings_epoch = 0
        self._listeners: list[Callable[[int, set[str]], None]] = []
        self._fk_delete_graph: dict[str, list[tuple[str, tuple[tuple[str, str], ...], str, tuple[str, ...]]]] = {}
        self._init_schema()

    def _open(self) -> sqlite3.Connection:
        if not self._is_memory:
            for candidate in (self.path, Path(f"{self.path}-wal"), Path(f"{self.path}-shm")):
                if candidate.is_symlink():
                    raise ValueError(f"refusing to open symlinked database path: {candidate}")
        conn = sqlite3.connect(
            ":memory:" if self._is_memory else str(self.path),
            isolation_level=None,
            check_same_thread=False,
        )
        conn.row_factory = sqlite3.Row
        for pragma in PRAGMAS:
            conn.execute(pragma)
        if not self._is_memory and self.path.exists() and not self.path.is_symlink():
            try:
                os.chmod(self.path, 0o600)
            except OSError:
                pass
        return conn

    def _init_schema(self) -> None:
        with self._lock:
            self._conn.executescript(TABLE_DDL)
            self._apply_migrations()
            for pragma in PRAGMAS:
                self._conn.execute(pragma)
            row = self._conn.execute("SELECT MAX(version) FROM meta_schema").fetchone()
            cur_v = int(row[0]) if row and row[0] is not None else 0
            if cur_v < SCHEMA_VERSION:
                self._conn.execute(
                    "INSERT OR REPLACE INTO meta_schema(version, applied_at) VALUES (?, ?)",
                    (SCHEMA_VERSION, now_iso()),
                )
            self._fk_delete_graph = self._build_fk_delete_graph()

    def _build_fk_delete_graph(self) -> dict[str, list[tuple[str, tuple[tuple[str, str], ...], str, tuple[str, ...]]]]:
        """Map parent tables to logged FK children with ON DELETE CASCADE or SET NULL."""
        pks, _, fk_edges = introspect_foreign_keys(self._conn)
        graph: dict[str, list[tuple[str, tuple[tuple[str, str], ...], str, tuple[str, ...]]]] = {}
        for child, parent, col_pairs, on_del in fk_edges:
            if not pks.get(child) or on_del not in ("CASCADE", "SET NULL"):
                continue
            graph.setdefault(parent, []).append((child, col_pairs, on_del, pks[child]))
        return graph

    def _relabel_appraisals(self) -> None:
        """`appraisal/<kind>` passages become `critique`; one that also backs a claim is split, as a critique is never evidence."""
        for r in self._conn.execute("SELECT * FROM quotes WHERE label LIKE 'appraisal%'").fetchall():
            q = dict(r)
            note = q["note"] or q["label"].partition("/")[2] or "critique"
            old_sig = quote_check_sig(q["source_id"], q["text"], q["label"])
            recompute_sig = q.get("check_state") in ("checked", "rejected") and q.get("check_sig") == old_sig

            def _sig(lbl: str) -> str | None:
                if recompute_sig:
                    return quote_check_sig(q["source_id"], q["text"], lbl)
                return q.get("check_sig")

            if self._conn.execute("SELECT 1 FROM item_quotes WHERE quote_id = ?", (q["id"],)).fetchone() is None:
                self._conn.execute(
                    "UPDATE quotes SET label = 'critique', note = ?, check_sig = ? WHERE id = ?",
                    (note, _sig("critique"), q["id"]),
                )
                continue
            copy = {
                **q,
                "id": short_id("q", {"split": q["id"]}, length=8),
                "label": "critique",
                "note": note,
                "check_sig": _sig("critique"),
            }
            cols = ", ".join(copy)
            self._conn.execute(f"INSERT OR IGNORE INTO quotes ({cols}) VALUES ({', '.join('?' for _ in copy)})", tuple(copy.values()))
            self._conn.execute(
                "UPDATE quotes SET label = '', note = '', check_sig = ? WHERE id = ?",
                (_sig(""), q["id"]),
            )

    def _add_missing_columns(self) -> None:
        """Idempotently add schema v5+ columns onto existing tables."""
        col_adds = (
            ("sources", "venue_raw", "TEXT NOT NULL DEFAULT ''"),
            ("sources", "page_labels_json", "TEXT"),
            ("sources", "page_offset", "INTEGER"),
            ("items", "model_type", "TEXT NOT NULL DEFAULT '' CHECK (model_type IN ('', 'explanation', 'process'))"),
            ("items", "claim_type", "TEXT NOT NULL DEFAULT ''"),
            ("items", "synthesized", "INTEGER NOT NULL DEFAULT 0 CHECK (synthesized IN (0, 1))"),
            ("clusters", "item_type", "TEXT NOT NULL DEFAULT ''"),
            ("source_rq_coverage", "quote_ids_json", "TEXT NOT NULL DEFAULT '[]'"),
            ("collections", "parent_id", "TEXT REFERENCES collections(id) ON DELETE SET NULL"),
            ("notes", "project_id", "TEXT REFERENCES synth_projects(id) ON DELETE SET NULL"),
            ("notes", "folder_id", "TEXT REFERENCES note_folders(id) ON DELETE SET NULL"),
            ("note_folders", "scope", "TEXT NOT NULL DEFAULT 'research' CHECK (scope IN ('research', 'grading'))"),
            ("notes", "scope", "TEXT NOT NULL DEFAULT 'research' CHECK (scope IN ('research', 'grading'))"),
            ("items", "project_id", "TEXT REFERENCES synth_projects(id) ON DELETE SET NULL"),
            ("chats", "project_id", "TEXT REFERENCES synth_projects(id) ON DELETE SET NULL"),
            ("chats", "thinking", "TEXT NOT NULL DEFAULT ''"),
            ("chats", "session_policy_sig", "TEXT NOT NULL DEFAULT ''"),
            ("chats", "propose_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK (propose_enabled IN (0, 1))"),
            ("chats", "context_state_json", "TEXT NOT NULL DEFAULT '{}'"),
            ("reviews", "doc_type", "TEXT NOT NULL DEFAULT 'manuscript'"),
            ("reviews", "overall_grade", "TEXT NOT NULL DEFAULT ''"),
            ("reviews", "overall_comment", "TEXT NOT NULL DEFAULT ''"),
            ("annotations", "owner", "TEXT NOT NULL DEFAULT 'human' CHECK (owner IN ('human', 'agent'))"),
            ("annotations", "origin_actor", "TEXT NOT NULL DEFAULT 'human' CHECK (origin_actor IN ('human', 'agent'))"),
            ("annotations", "origin_model", "TEXT"),
            ("annotations", "approved_at", "TEXT"),
            ("notes", "include_in_evidence", "INTEGER NOT NULL DEFAULT 0 CHECK (include_in_evidence IN (0, 1))"),
            ("notes", "owner", "TEXT NOT NULL DEFAULT 'human' CHECK (owner IN ('human', 'agent'))"),
            ("notes", "origin_actor", "TEXT NOT NULL DEFAULT 'human' CHECK (origin_actor IN ('human', 'agent'))"),
            ("notes", "origin_model", "TEXT"),
            ("notes", "approved_at", "TEXT"),
            ("source_collections", "reason", "TEXT NOT NULL DEFAULT ''"),
            ("sources", "abstract_text", "TEXT NOT NULL DEFAULT ''"),
            ("sources", "abstract_status", "TEXT NOT NULL DEFAULT '' CHECK (abstract_status IN ('', 'found', 'none'))"),
            ("visualizations", "scope", "TEXT NOT NULL DEFAULT 'research' CHECK (scope IN ('research', 'grading'))"),
        )
        for table, col, col_def in col_adds:
            cols = {r[1] for r in self._conn.execute(f'PRAGMA table_info("{table}")').fetchall()}
            if col not in cols:
                self._conn.execute(f'ALTER TABLE "{table}" ADD COLUMN "{col}" {col_def}')

    def _rebuild_outdated_tables(self) -> None:
        """Rebuild tables whose existing DDL lacks v5+ CHECK or ON DELETE CASCADE constraints."""
        rebuild_checks: tuple[tuple[str, tuple[str, ...]], ...] = (
            ("sources", ("ON DELETE CASCADE", "'data'", "'other'")),
            ("reviews", ("'expose'", "doc_type")),
            ("evaluation_findings", ("'materials'", "'quality'")),
            ("chats", ("'manuscript'", "'grading'")),
            ("search_units", ("'source'",)),
            ("compare_columns", ("custom:%",)),
        )
        tables_to_rebuild: list[str] = []
        for table, required_tokens in rebuild_checks:
            row = self._conn.execute(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
                (table,),
            ).fetchone()
            cur_sql = str(row[0] or "") if row else ""
            if cur_sql and (
                not all(tok in cur_sql for tok in required_tokens)
                or (table == "sources" and "'working'" in cur_sql)
            ):
                tables_to_rebuild.append(table)

        if not tables_to_rebuild:
            return
        self._conn.execute("PRAGMA foreign_keys = OFF")
        try:
            self._conn.execute("BEGIN IMMEDIATE")
            for table in tables_to_rebuild:
                m = re.search(rf"CREATE TABLE IF NOT EXISTS {table}\s*\(.*?\);", DDL, re.S)
                if m is None:
                    raise RuntimeError(f"missing canonical DDL for table {table}")
                new_ddl = m.group(0).replace(
                    f"CREATE TABLE IF NOT EXISTS {table}",
                    f'CREATE TABLE "{table}__new"',
                    1,
                )
                self._conn.execute(new_ddl)
                old_cols = [r[1] for r in self._conn.execute(f'PRAGMA table_info("{table}")').fetchall()]
                new_cols = {r[1] for r in self._conn.execute(f'PRAGMA table_info("{table}__new")').fetchall()}
                shared = [c for c in old_cols if c in new_cols]
                col_list = ", ".join(f'"{c}"' for c in shared)
                select_exprs = []
                for c in shared:
                    if table == "sources" and c == "kind":
                        select_exprs.append(
                            "CASE WHEN \"kind\" IN ('paper', 'transcript', 'manuscript') "
                            "THEN \"kind\" ELSE 'paper' END"
                        )
                    elif table == "reviews" and c == "doc_type":
                        select_exprs.append(
                            "CASE WHEN \"doc_type\" IN ('expose', 'manuscript', 'thesis', 'artifacts', 'other') "
                            "THEN \"doc_type\" ELSE 'manuscript' END"
                        )
                    else:
                        select_exprs.append(f'"{c}"')
                self._conn.execute(
                    f'INSERT INTO "{table}__new" ({col_list}) SELECT {", ".join(select_exprs)} FROM "{table}"'
                )
                self._conn.execute(f'DROP TABLE "{table}"')
                self._conn.execute(f'ALTER TABLE "{table}__new" RENAME TO "{table}"')
            fk_errors = self._conn.execute("PRAGMA foreign_key_check").fetchall()
            if fk_errors:
                raise RuntimeError(f"foreign key check failed after migration: {[tuple(r) for r in fk_errors[:5]]}")
            self._conn.execute("COMMIT")
        except BaseException:
            if self._conn.in_transaction:
                self._conn.execute("ROLLBACK")
            raise
        finally:
            self._conn.execute("PRAGMA foreign_keys = ON")

    def _ensure_indexes(self) -> None:
        """Ensure all canonical schema indexes exist (after column additions and table rebuilds)."""
        for idx_sql in INDEX_DDL:
            self._conn.execute(idx_sql)

    def _apply_migrations(self) -> None:
        """Idempotently add schema v5+ columns, rebuild outdated tables with v5 constraints, and ensure indexes."""
        self._conn.execute("DROP TABLE IF EXISTS spot_checks")  # cached random samples, no longer used
        self._conn.execute("DROP TABLE IF EXISTS paper_maps")  # paper maps removed in schema v16
        self._conn.execute("DELETE FROM dismissals WHERE kind = 'question' AND target_id LIKE 'oq-rg-%'")
        self._add_missing_columns()
        self._conn.execute("UPDATE items SET synthesized = 1 WHERE kind = 'synthesized' AND synthesized = 0")

        # Earlier, a cited work could be matched to the very source that cites it.
        self._conn.execute(
            "UPDATE works SET matched_source_id = NULL WHERE EXISTS ("
            "SELECT 1 FROM items i WHERE i.about_work_id = works.id AND i.kind = 'cited' AND i.source_id = works.matched_source_id)"
        )

        self._relabel_appraisals()

        # Earlier, "newly contested by X" outlived X.
        self._conn.execute("DELETE FROM item_objections WHERE who = 'contests' AND ref NOT IN (SELECT id FROM items)")

        self._rebuild_outdated_tables()
        self._ensure_indexes()
        self._backfill_source_and_figure_search_units()

    def _backfill_source_and_figure_search_units(self) -> None:
        """Idempotently ensure every non-manuscript source and figure caption has a search_units/search_fts entry."""
        from .search_store import index_figure, index_source

        missing_sources = self._conn.execute(
            """SELECT s.* FROM sources s
               WHERE s.kind != 'manuscript'
                 AND NOT EXISTS (
                   SELECT 1 FROM search_units u WHERE u.unit_id = 'source:' || s.id
                 )"""
        ).fetchall()
        missing_figs = self._conn.execute(
            """SELECT f.*, s.title AS source_title FROM source_figures f
               JOIN sources s ON s.id = f.source_id
               WHERE s.kind != 'manuscript'
                 AND (TRIM(COALESCE(f.caption, '')) != '' OR TRIM(COALESCE(f.label, '')) != '')
                 AND NOT EXISTS (
                   SELECT 1 FROM search_units u WHERE u.unit_id = 'figure:' || f.source_id || ':' || f.fig_id
                 )"""
        ).fetchall()
        if not missing_sources and not missing_figs:
            return
        with self.transaction(actor="human", record_revision=False) as tx:
            for r in missing_sources:
                index_source(tx, dict(r))
            for r in missing_figs:
                fig = dict(r)
                title = str(fig.get("source_title") or "").strip()
                index_figure(tx, str(fig["source_id"]), title, fig)

    @property
    def conn(self) -> Any:
        return self._locked_conn

    @property
    def embeddings_epoch(self) -> int:
        """Monotonic counter incremented only when the embeddings table changes."""
        return self._embeddings_epoch

    @property
    def in_transaction(self) -> bool:
        """True when the calling thread is inside an active Database.transaction()."""
        return self._tx_depth > 0 and self._tx_owner == threading.get_ident()

    def add_commit_listener(self, fn: Callable[[int, set[str]], None]) -> None:
        self._listeners.append(fn)

    @contextmanager
    def transaction(
        self,
        *,
        actor: Actor = "human",
        session_id: str | None = None,
        job_id: str | None = None,
        tool: str | None = None,
        summary: str = "",
        record_revision: bool = True,
    ):
        """Run an atomic BEGIN IMMEDIATE transaction (or SAVEPOINT when nested), recording deltas on commit."""
        notify_rev_id = 0
        notify_tables: set[str] = set()
        notify_listeners: list[Callable[[int, set[str]], None]] = []
        with self._lock:
            is_outer = self._tx_depth == 0
            sp_name = f"sp_{self._tx_depth}"
            if is_outer:
                self._conn.execute("BEGIN IMMEDIATE")
                self._tx_owner = threading.get_ident()
            else:
                self._conn.execute(f"SAVEPOINT {sp_name}")
            self._tx_depth += 1

            def _flush_rev(tx_obj: Tx, force: bool = False) -> int | None:
                if not record_revision and not force:
                    return None
                if not tx_obj.deltas and not force:
                    return None
                deltas_str = json.dumps(tx_obj.deltas, ensure_ascii=False, sort_keys=True)
                if tx_obj.rev_id is None:
                    cur = self._conn.execute(
                        "INSERT INTO revisions(at, actor, session_id, job_id, tool, summary, deltas_json) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (now_iso(), actor, session_id, job_id, tool, summary, deltas_str),
                    )
                    tx_obj.rev_id = int(cur.lastrowid or 0)
                else:
                    self._conn.execute(
                        "UPDATE revisions SET deltas_json = ? WHERE rev_id = ?",
                        (deltas_str, tx_obj.rev_id),
                    )
                return tx_obj.rev_id

            tx = Tx(self._locked_conn, actor, flush_fn=_flush_rev, fk_delete_graph=self._fk_delete_graph)
            frame = _TxFrame(tx, record_revision, actor, session_id)
            self._tx_stack.append(frame)
            rev_id = 0
            committed_tables: set[str] = set()
            try:
                yield tx
                if is_outer:
                    if (record_revision and tx.deltas) or tx.rev_id is not None:
                        rid = _flush_rev(tx, force=tx.rev_id is not None)
                        frame.max_rev_id = max(frame.max_rev_id, rid or 0)
                    rev_id = frame.max_rev_id
                    self._conn.execute("COMMIT")
                    committed_tables = set(tx.touched_tables)
                else:
                    parent = self._tx_stack[-2]
                    if tx.rev_id is not None:
                        rid = _flush_rev(tx, force=True)
                        frame.max_rev_id = max(frame.max_rev_id, rid or 0)
                    elif record_revision and tx.deltas:
                        if parent.record_revision and parent.actor == actor and parent.session_id == session_id:
                            parent.tx.deltas.extend(tx.deltas)
                        else:
                            rid = _flush_rev(tx, False)
                            frame.max_rev_id = max(frame.max_rev_id, rid or 0)
                    parent.max_rev_id = max(parent.max_rev_id, frame.max_rev_id)
                    parent.tx.touched_tables.update(tx.touched_tables)
                    self._conn.execute(f"RELEASE SAVEPOINT {sp_name}")
            except BaseException:
                if is_outer:
                    if self._conn.in_transaction:
                        self._conn.execute("ROLLBACK")
                else:
                    if self._conn.in_transaction:
                        self._conn.execute(f"ROLLBACK TO SAVEPOINT {sp_name}")
                        self._conn.execute(f"RELEASE SAVEPOINT {sp_name}")
                raise
            finally:
                self._tx_stack.pop()
                self._tx_depth -= 1
                if self._tx_depth == 0:
                    self._tx_owner = None
            if is_outer:
                if "embeddings" in committed_tables:
                    self._embeddings_epoch += 1
                if committed_tables:
                    notify_rev_id = rev_id
                    notify_tables = committed_tables
                    notify_listeners = list(self._listeners)
        if notify_tables:
            for fn in notify_listeners:
                fn(notify_rev_id, set(notify_tables))

    def checkpoint(self) -> None:
        with self._lock:
            if not self._is_memory:
                self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")

    def close(self) -> None:
        with self._lock:
            try:
                self.checkpoint()
            finally:
                self._conn.close()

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

from ..models.common import Actor, canonical_digest, now_iso, short_id
from .schema import DDL, SCHEMA_VERSION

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


def _row_to_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    return dict(row) if row is not None else None


def _where_clause(pk: dict[str, Any]) -> tuple[str, list[Any]]:
    if not pk:
        raise ValueError("pk must be non-empty")
    cols = sorted(pk)
    return " AND ".join(f'"{c}" = ?' for c in cols), [pk[c] for c in cols]


class _LockedCursor:
    """Thread-safe cursor proxy acquiring Database._lock around row fetches."""

    def __init__(self, cursor: sqlite3.Cursor, lock: threading.RLock) -> None:
        self._cursor = cursor
        self._lock = lock

    def fetchone(self) -> Any:
        with self._lock:
            return self._cursor.fetchone()

    def fetchmany(self, size: int | None = None) -> list[Any]:
        with self._lock:
            return self._cursor.fetchmany() if size is None else self._cursor.fetchmany(size)

    def fetchall(self) -> list[Any]:
        with self._lock:
            return self._cursor.fetchall()

    def close(self) -> None:
        with self._lock:
            self._cursor.close()

    def __iter__(self) -> _LockedCursor:
        return self

    def __next__(self) -> Any:
        with self._lock:
            return next(self._cursor)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._cursor, name)


class _LockedConnection:
    """Thread-safe sqlite3.Connection proxy serializing all SQL calls under Database._lock."""

    def __init__(self, conn: sqlite3.Connection, lock: threading.RLock) -> None:
        self._conn = conn
        self._lock = lock

    def execute(self, sql: str, parameters: Any = ()) -> _LockedCursor:
        with self._lock:
            return _LockedCursor(self._conn.execute(sql, parameters), self._lock)

    def executemany(self, sql: str, seq_of_parameters: Any) -> _LockedCursor:
        with self._lock:
            return _LockedCursor(self._conn.executemany(sql, seq_of_parameters), self._lock)

    def executescript(self, sql_script: str) -> _LockedCursor:
        with self._lock:
            return _LockedCursor(self._conn.executescript(sql_script), self._lock)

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
        self._tx_stack: list[tuple[Tx, bool, Actor, str | None]] = []
        self._embeddings_epoch = 0
        self._listeners: list[Callable[[int, set[str]], None]] = []
        self._fk_delete_graph: dict[str, list[tuple[str, tuple[tuple[str, str], ...], str, tuple[str, ...]]]] = {}
        self._init_schema()

    def _open(self) -> sqlite3.Connection:
        conn = sqlite3.connect(
            ":memory:" if self._is_memory else str(self.path),
            isolation_level=None,
            check_same_thread=False,
        )
        conn.row_factory = sqlite3.Row
        for pragma in PRAGMAS:
            conn.execute(pragma)
        if not self._is_memory and self.path.exists():
            try:
                os.chmod(self.path, 0o600)
            except OSError:
                pass
        return conn

    def _init_schema(self) -> None:
        with self._lock:
            self._conn.executescript(DDL)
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
        tables = [
            t for (t,) in self._conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
            if t not in _UNLOGGED_TABLES
        ]
        pks: dict[str, tuple[str, ...]] = {}
        for t in tables:
            cols = self._conn.execute(f'PRAGMA table_info("{t}")').fetchall()
            pks[t] = tuple(c["name"] for c in sorted(cols, key=lambda c: c["pk"]) if c["pk"])
        graph: dict[str, list[tuple[str, tuple[tuple[str, str], ...], str, tuple[str, ...]]]] = {}
        for t in tables:
            if not pks[t]:
                continue
            grouped: dict[int, list[Any]] = {}
            for fk in self._conn.execute(f'PRAGMA foreign_key_list("{t}")').fetchall():
                grouped.setdefault(fk["id"], []).append(fk)
            for fk_rows in grouped.values():
                fk_rows.sort(key=lambda r: r["seq"])
                on_del = str(fk_rows[0]["on_delete"] or "").upper()
                if on_del not in ("CASCADE", "SET NULL"):
                    continue
                parent = str(fk_rows[0]["table"])
                parent_pks = pks.get(parent, ())
                col_pairs = tuple(
                    (
                        str(r["from"]),
                        str(r["to"] or (parent_pks[r["seq"]] if r["seq"] < len(parent_pks) else "id")),
                    )
                    for r in fk_rows
                )
                graph.setdefault(parent, []).append((t, col_pairs, on_del, pks[t]))
        return graph

    def _relabel_appraisals(self) -> None:
        """`appraisal/<kind>` passages become `critique`; one that also backs a claim is split, as a critique is never evidence."""
        for r in self._conn.execute("SELECT * FROM quotes WHERE label LIKE 'appraisal%'").fetchall():
            q = dict(r)
            note = q["note"] or q["label"].partition("/")[2] or "critique"
            old_sig = canonical_digest({"source_id": q["source_id"], "text": q["text"], "label": q["label"]})
            recompute_sig = q.get("check_state") in ("checked", "rejected") and q.get("check_sig") == old_sig

            def _sig(lbl: str) -> str | None:
                if recompute_sig:
                    return canonical_digest({"source_id": q["source_id"], "text": q["text"], "label": lbl})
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

    def _apply_migrations(self) -> None:
        """Idempotently add schema v5+ columns, rebuild outdated tables with v5 constraints, and ensure indexes."""
        self._conn.execute("DROP TABLE IF EXISTS spot_checks")  # cached random samples, no longer used
        col_adds = (
            ("sources", "venue_raw", "TEXT NOT NULL DEFAULT ''"),
            ("sources", "page_labels_json", "TEXT"),
            ("sources", "page_offset", "INTEGER"),
            ("items", "model_type", "TEXT NOT NULL DEFAULT '' CHECK (model_type IN ('', 'explanation', 'process'))"),
            ("source_rq_coverage", "quote_ids_json", "TEXT NOT NULL DEFAULT '[]'"),
            ("collections", "parent_id", "TEXT REFERENCES collections(id) ON DELETE SET NULL"),
            ("notes", "project_id", "TEXT REFERENCES synth_projects(id) ON DELETE SET NULL"),
            ("notes", "folder_id", "TEXT REFERENCES note_folders(id) ON DELETE SET NULL"),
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
        )
        for table, col, col_def in col_adds:
            cols = {r[1] for r in self._conn.execute(f'PRAGMA table_info("{table}")').fetchall()}
            if col not in cols:
                self._conn.execute(f'ALTER TABLE "{table}" ADD COLUMN "{col}" {col_def}')

        # Earlier, a cited work could be matched to the very source that cites it.
        self._conn.execute(
            "UPDATE works SET matched_source_id = NULL WHERE EXISTS ("
            "SELECT 1 FROM items i WHERE i.about_work_id = works.id AND i.kind = 'cited' AND i.source_id = works.matched_source_id)"
        )

        self._relabel_appraisals()

        # Earlier, "newly contested by X" outlived X.
        self._conn.execute("DELETE FROM item_objections WHERE who = 'contests' AND ref NOT IN (SELECT id FROM items)")

        # Rebuild tables whose existing DDL lacks v5+ CHECK or ON DELETE CASCADE constraints.
        rebuild_checks: tuple[tuple[str, tuple[str, ...]], ...] = (
            ("sources", ("ON DELETE CASCADE", "'data'", "'other'")),
            ("reviews", ("'expose'", "doc_type")),
            ("evaluation_findings", ("'materials'", "'quality'")),
            ("chats", ("'manuscript'",)),
            ("search_units", ("'source'",)),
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

        if tables_to_rebuild:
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

        for idx_sql in (
            "CREATE INDEX IF NOT EXISTS idx_sources_kind ON sources(kind)",
            "CREATE INDEX IF NOT EXISTS idx_sources_parent ON sources(parent_source_id)",
            "CREATE INDEX IF NOT EXISTS idx_collections_parent ON collections(parent_id)",
            "CREATE INDEX IF NOT EXISTS idx_notes_project ON notes(project_id)",
            "CREATE INDEX IF NOT EXISTS idx_note_folders_parent ON note_folders(parent_id)",
            "CREATE INDEX IF NOT EXISTS idx_notes_folder ON notes(folder_id)",
            "CREATE INDEX IF NOT EXISTS idx_items_project ON items(project_id)",
            "CREATE INDEX IF NOT EXISTS idx_chats_project ON chats(project_id)",
            "CREATE INDEX IF NOT EXISTS idx_search_units_filter ON search_units(unit_type, source_id, is_blind, is_active)",
        ):
            self._conn.execute(idx_sql)

        self._backfill_source_and_figure_search_units()

    def _backfill_source_and_figure_search_units(self) -> None:
        """Idempotently ensure every non-manuscript source and figure caption has a search_units/search_fts entry."""
        from .search_store import _norm_search_text, format_source_search_fields, text_hash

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
        self._conn.execute("BEGIN IMMEDIATE")
        try:
            for r in missing_sources:
                src = dict(r)
                sid = str(src["id"])
                uid = f"source:{sid}"
                disp_text, embed_text = format_source_search_fields(src)
                ehash = text_hash(embed_text)
                self._conn.execute(
                    """INSERT OR REPLACE INTO search_units
                       (unit_id, unit_type, unit_kind, source_id, ref_id, page, section, text, embed_text, embed_hash, is_blind, is_active)
                       VALUES (?, 'source', ?, ?, ?, NULL, '', ?, ?, ?, 1, 1)""",
                    (uid, str(src.get("kind") or "paper"), sid, sid, disp_text, embed_text, ehash),
                )
                self._conn.execute("DELETE FROM search_fts WHERE unit_id = ?", (uid,))
                self._conn.execute(
                    "INSERT INTO search_fts(unit_id, text) VALUES (?, ?)",
                    (uid, _norm_search_text(embed_text)),
                )
            for r in missing_figs:
                sid = str(r["source_id"])
                fid = str(r["fig_id"])
                uid = f"figure:{sid}:{fid}"
                label = str(r["label"] or "").strip()
                caption = str(r["caption"] or "").strip()
                disp = f"{label}: {caption}".strip(": ") if label and caption else (caption or label)
                if not disp:
                    continue
                title = str(r["source_title"] or "").strip()
                embed_text = f"{title} | {disp}" if title else disp
                ehash = text_hash(embed_text)
                self._conn.execute(
                    """INSERT OR REPLACE INTO search_units
                       (unit_id, unit_type, unit_kind, source_id, ref_id, page, section, text, embed_text, embed_hash, is_blind, is_active)
                       VALUES (?, 'figure', ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)""",
                    (uid, str(r["kind"] or "figure"), sid, fid, r["page"], label, disp, embed_text, ehash),
                )
                self._conn.execute("DELETE FROM search_fts WHERE unit_id = ?", (uid,))
                self._conn.execute(
                    "INSERT INTO search_fts(unit_id, text) VALUES (?, ?)",
                    (uid, _norm_search_text(embed_text)),
                )
            self._conn.execute("COMMIT")
        except BaseException:
            if self._conn.in_transaction:
                self._conn.execute("ROLLBACK")
            raise

    @property
    def conn(self) -> Any:
        return self._locked_conn

    @property
    def embeddings_epoch(self) -> int:
        """Monotonic counter incremented only when the embeddings table changes."""
        return self._embeddings_epoch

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
        with self._lock:
            is_outer = self._tx_depth == 0
            sp_name = f"sp_{self._tx_depth}"
            if is_outer:
                self._conn.execute("BEGIN IMMEDIATE")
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
            self._tx_stack.append((tx, record_revision, actor, session_id))
            rev_id = 0
            committed_tables: set[str] = set()
            try:
                yield tx
                if is_outer:
                    if tx.rev_id is not None or (record_revision and tx.deltas):
                        rid = _flush_rev(tx, force=tx.rev_id is not None)
                        rev_id = rid or 0
                    self._conn.execute("COMMIT")
                    committed_tables = set(tx.touched_tables)
                else:
                    parent_tx, parent_record, parent_actor, parent_session = self._tx_stack[-2]
                    if tx.rev_id is not None:
                        _flush_rev(tx, True)
                    elif record_revision and tx.deltas:
                        if parent_record and parent_actor == actor and parent_session == session_id:
                            parent_tx.deltas.extend(tx.deltas)
                        else:
                            _flush_rev(tx, False)
                    parent_tx.touched_tables.update(tx.touched_tables)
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
            if is_outer:
                if "embeddings" in committed_tables:
                    self._embeddings_epoch += 1
                if committed_tables:
                    for fn in list(self._listeners):
                        fn(rev_id, set(committed_tables))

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

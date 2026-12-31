"""Safe FTS5 lexical index + SQLite float32 BLOB vector embedding store with NumPy matrix cache."""
from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time
import unicodedata
from collections import Counter, OrderedDict
from collections.abc import Iterable
from typing import Any

import numpy as np

from .. import cleanup
from ..models.common import now_iso
from .connection import Database, JSON_EACH_SQL, Tx, escape_like, json_id_array
from .guards import require_non_manuscript

logger = logging.getLogger(__name__)

MAX_QUERY_CHARS = 500
MAX_QUERY_TOKENS = 24
FTS_TIMEOUT_SEC = 5.0
NEAR, MIN_COS = 0.15, 0.2
_MAX_CACHED_MODELS = 2
_MANUSCRIPT_CACHE_MAX = 4
_TOKEN_RE = re.compile(r"[^\W_]+(?:[-.][^\W_]+)*", re.UNICODE)
_CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")


def is_indexable_block(text: str) -> bool:
    """Return True if a source block is substantive enough to index (handles space-less CJK)."""
    clean = str(text or "").strip()
    return len(clean.split()) >= 4 or (len(clean) >= 8 and bool(_CJK_RE.search(clean)))


def _norm_search_text(text: str) -> str:
    """Normalize Unicode (NFKC composes accents and expands ligatures) and drop soft hyphens/zero-width spaces."""
    return unicodedata.normalize("NFKC", str(text or "")).replace("\u00ad", "").replace("\u200b", "")


def embed_key(provider: str, model: str, doc_prefix: str, embed_hash: str) -> str:
    """Deterministic key binding an embedding vector to (provider, model, doc_prefix, text hash)."""
    raw = "\0".join((provider, model, doc_prefix, embed_hash)).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def text_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def fts_query(raw: str) -> str:
    """Safely tokenize user/agent text into an FTS5 MATCH query (no raw operators, capped tokens)."""
    clipped = _norm_search_text(str(raw or "")[:MAX_QUERY_CHARS])
    tokens = _TOKEN_RE.findall(clipped)[:MAX_QUERY_TOKENS]
    if not tokens:
        return ""
    quoted = ['"' + tok.replace('"', '""') + '"' for tok in tokens]
    return " OR ".join(quoted)


def index_note(tx: Tx, note: dict[str, Any]) -> None:
    """Make a research note's current title and text searchable (grading notes are never indexed)."""
    if note.get("scope") == "grading":
        delete_search_unit(tx, f"note:{note['id']}")
        return
    text = f"{note['title']}\n{note['body_md']}".strip()
    upsert_search_unit(tx, {"unit_id": f"note:{note['id']}", "unit_type": "note", "unit_kind": "note", "ref_id": note["id"], "text": text, "embed_text": text})


def format_source_search_fields(source: dict[str, Any]) -> tuple[str, str]:
    """Build `(display_text, embed_text)` for a non-manuscript source's bibliographic metadata."""
    title = str(source.get("title") or "").strip()
    slug = str(source.get("slug") or "").strip()
    raw_authors = source.get("authors")
    if raw_authors is None:
        raw_json = source.get("authors_json")
        if isinstance(raw_json, str) and raw_json.strip():
            try:
                raw_authors = json.loads(raw_json)
            except Exception:
                raw_authors = []
        else:
            raw_authors = []
    authors = [str(a).strip() for a in (raw_authors or []) if str(a).strip()]
    year = source.get("year")
    year_s = str(year) if year is not None and str(year).strip() else ""
    venue = str(source.get("venue") or "").strip()
    venue_raw = str(source.get("venue_raw") or "").strip()
    doi = str(source.get("doi") or "").strip()

    card_bits: list[str] = []
    raw_card = source.get("card")
    if raw_card is None and isinstance(source.get("card_json"), str) and source["card_json"].strip():
        try:
            raw_card = json.loads(source["card_json"])
        except Exception:
            raw_card = None
    if isinstance(raw_card, dict):
        for k in ("summary", "main_result", "takeaway", "contribution", "thesis", "question"):
            v = raw_card.get(k)
            if isinstance(v, str) and v.strip():
                card_bits.append(v.strip())

    meta_parts: list[str] = []
    if authors:
        meta_parts.append(", ".join(authors))
    if year_s:
        meta_parts.append(year_s)
    if venue:
        meta_parts.append(venue)
    if doi:
        meta_parts.append(f"DOI: {doi}")
    if slug:
        meta_parts.append(slug)

    disp_head = " · ".join(meta_parts) if meta_parts else (title or slug)
    disp_lines = [p for p in (disp_head, " ".join(card_bits[:2])) if p]
    display_text = "\n".join(disp_lines) if disp_lines else (title or slug)

    embed_meta = list(meta_parts)
    if venue_raw and venue_raw != venue:
        embed_meta.append(venue_raw)
    head = f"{title} | {' · '.join(embed_meta)}" if title else " · ".join(embed_meta)
    embed_lines = [p for p in (head, " ".join(card_bits)) if p]
    embed_text = "\n".join(embed_lines).strip() or display_text
    return display_text, embed_text


def index_source(tx: Tx, source: dict[str, Any]) -> None:
    """Make a non-manuscript source's bibliographic metadata searchable."""
    if source.get("kind") == "manuscript":
        return
    sid = str(source["id"])
    display_text, embed_text = format_source_search_fields(source)
    upsert_search_unit(
        tx,
        {
            "unit_id": f"source:{sid}",
            "unit_type": "source",
            "unit_kind": str(source.get("kind") or "paper"),
            "source_id": sid,
            "ref_id": sid,
            "page": None,
            "section": "",
            "text": display_text,
            "embed_text": embed_text,
            "is_blind": True,
            "is_active": True,
        },
    )


def _format_unit_embed_text(unit_type: str, unit_kind: str, title: str, section: str, text: str) -> str:
    """Build canonical embed_text for figure and chunk search units."""
    if unit_type == "figure":
        return f"{title} | {text}" if title else text
    if unit_kind == "paragraph":
        return f"{title} | {section}\n{text}".strip()
    return f"{title}\n{text}".strip()


def index_figure(tx: Tx, source_id: str, title: str, fig: dict[str, Any]) -> None:
    """Make a non-manuscript figure/table caption searchable."""
    label = str(fig.get("label") or "").strip()
    caption = str(fig.get("caption") or "").strip()
    disp = f"{label}: {caption}".strip(": ") if label and caption else (caption or label)
    if not disp:
        return
    unit_kind = str(fig.get("kind") or "figure")
    embed_text = _format_unit_embed_text("figure", unit_kind, title, label, disp)
    upsert_search_unit(
        tx,
        {
            "unit_id": f"figure:{source_id}:{fig['fig_id']}",
            "unit_type": "figure",
            "unit_kind": unit_kind,
            "source_id": source_id,
            "ref_id": str(fig["fig_id"]),
            "page": fig.get("page"),
            "section": label,
            "text": disp,
            "embed_text": embed_text,
            "is_blind": True,
            "is_active": True,
        },
    )


def index_block(
    tx: Tx,
    source_id: str,
    title: str,
    source_kind: str,
    block: dict[str, Any] | None,
    *,
    block_id: str | None = None,
) -> None:
    """Index or remove one non-manuscript source_block in search_units/search_fts."""
    if source_kind == "manuscript":
        return
    bid = str(block_id or (block.get("block_id") if block is not None else "") or "")
    if not bid:
        return
    is_tr = source_kind == "transcript"
    text = str((block or {}).get("text") or "")
    if block is None or (is_tr and block.get("kind") == "heading") or not is_indexable_block(text):
        delete_search_unit(tx, f"chunk:{source_id}:{bid}")
        return
    section = block.get("section") or ""
    if is_tr:
        search_text = cleanup.chars(unicodedata.normalize("NFC", text))
        unit_kind = "line"
        page = block.get("line_start")
    else:
        search_text = text
        unit_kind = block.get("kind") or "paragraph"
        page = block.get("page") if block.get("page") is not None else block.get("line_start")
    embed_text = _format_unit_embed_text("chunk", unit_kind, title, section, search_text)
    upsert_search_unit(
        tx,
        {
            "unit_id": f"chunk:{source_id}:{bid}",
            "unit_type": "chunk",
            "unit_kind": unit_kind,
            "source_id": source_id,
            "ref_id": bid,
            "page": page,
            "section": section,
            "text": search_text,
            "embed_text": embed_text,
            "is_blind": True,
            "is_active": True,
        },
    )


def reindex_source_title(tx: Tx, source_id: str, new_title: str) -> None:
    """Rebuild search_units.embed_text, embed_hash, and search_fts when a non-manuscript source's title changes."""
    srow = tx.conn.execute("SELECT kind FROM sources WHERE id = ?", (source_id,)).fetchone()
    if srow is None or srow["kind"] == "manuscript":
        return
    for r in tx.conn.execute(
        "SELECT * FROM search_units WHERE source_id = ? AND unit_type IN ('chunk', 'figure')",
        (source_id,),
    ).fetchall():
        u = dict(r)
        new_embed = _format_unit_embed_text(u["unit_type"], u["unit_kind"], new_title, u["section"], u["text"])
        if new_embed != u["embed_text"]:
            upsert_search_unit(
                tx,
                {
                    "unit_id": u["unit_id"],
                    "unit_type": u["unit_type"],
                    "unit_kind": u["unit_kind"],
                    "source_id": u["source_id"],
                    "ref_id": u["ref_id"],
                    "page": u["page"],
                    "section": u["section"],
                    "text": u["text"],
                    "embed_text": new_embed,
                    "is_blind": bool(u["is_blind"]),
                    "is_active": bool(u["is_active"]),
                },
            )


def index_item(tx: Tx, item: dict[str, Any]) -> None:
    """Make an item's current statement and structured fields searchable."""
    iid = str(item["id"])
    is_synth = bool(item.get("synthesized")) or str(item.get("kind") or "") == "synthesized"
    text = " | ".join(
        p
        for p in (
            item["statement"],
            "synthesized" if is_synth else "",
            item.get("claim_type", ""),
            item.get("design", ""),
            item.get("scope_text", ""),
            item.get("method", ""),
            item.get("predicts", ""),
            item.get("free_text", ""),
        )
        if p
    )
    upsert_search_unit(
        tx,
        {
            "unit_id": f"item:{iid}",
            "unit_type": "item",
            "unit_kind": item["kind"],
            "source_id": item["source_id"],
            "ref_id": iid,
            "text": text,
            "embed_text": text,
            "is_blind": False,
            "is_active": not bool(item["retracted"]) and item["check_state"] != "rejected",
        },
    )


def upsert_search_unit(tx: Tx, unit: dict[str, Any]) -> None:
    """Insert or replace one searchable unit (refuses manuscripts) and sync FTS5."""
    source_id = unit.get("source_id")
    if source_id:
        require_non_manuscript(tx.conn, source_id, what="search index")
    uid = unit["unit_id"]
    ehash = unit.get("embed_hash") or text_hash(unit["embed_text"])
    tx.conn.execute(
        """INSERT OR REPLACE INTO search_units
           (unit_id, unit_type, unit_kind, source_id, ref_id, page, section, text, embed_text, embed_hash, is_blind, is_active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            uid,
            unit["unit_type"],
            unit["unit_kind"],
            source_id,
            unit["ref_id"],
            unit.get("page"),
            unit.get("section", ""),
            unit["text"],
            unit["embed_text"],
            ehash,
            1 if unit.get("is_blind") else 0,
            1 if unit.get("is_active", True) else 0,
        ),
    )
    tx.conn.execute("DELETE FROM search_fts WHERE unit_id = ?", (uid,))
    fts_body = _norm_search_text(unit.get("embed_text") or unit["text"])
    tx.conn.execute("INSERT INTO search_fts(unit_id, text) VALUES (?, ?)", (uid, fts_body))
    tx.touched_tables.update({"search_units", "search_fts"})


def delete_search_unit(tx: Tx, unit_id: str) -> None:
    tx.conn.execute("DELETE FROM search_units WHERE unit_id = ?", (unit_id,))
    tx.conn.execute("DELETE FROM search_fts WHERE unit_id = ?", (unit_id,))
    tx.touched_tables.update({"search_units", "search_fts"})


def delete_search_units_for_source(tx: Tx, source_id: str) -> None:
    rows = tx.conn.execute("SELECT unit_id FROM search_units WHERE source_id = ?", (source_id,)).fetchall()
    if rows:
        tx.conn.execute(
            f"DELETE FROM search_fts WHERE unit_id IN ({JSON_EACH_SQL})",
            (json_id_array(r["unit_id"] for r in rows),),
        )
    tx.conn.execute("DELETE FROM search_units WHERE source_id = ?", (source_id,))
    tx.touched_tables.update({"search_units", "search_fts"})


def _filter_sql(
    *,
    unit_types: list[str] | None = None,
    unit_kinds: list[str] | None = None,
    source_ids: list[str] | None = None,
    include_unlinked: bool = False,
    blind: bool = False,
    active_only: bool = False,
    alias: str = "u",
) -> tuple[str, list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    if unit_types:
        clauses.append(f"{alias}.unit_type IN ({JSON_EACH_SQL})")
        params.append(json_id_array(unit_types))
    if unit_kinds:
        clauses.append(f"{alias}.unit_kind IN ({JSON_EACH_SQL})")
        params.append(json_id_array(unit_kinds))
    if source_ids is not None:
        unlinked_sql = (
            f"({alias}.source_id IS NULL AND ({alias}.unit_type = 'note' OR "
            f"({alias}.unit_type = 'item' AND {alias}.unit_kind IN ('question', 'synthesized', 'model'))))"
        )
        if not source_ids:
            clauses.append(unlinked_sql if include_unlinked else "1 = 0")
        elif include_unlinked:
            clauses.append(f"({alias}.source_id IN ({JSON_EACH_SQL}) OR {unlinked_sql})")
            params.append(json_id_array(source_ids))
        else:
            clauses.append(f"{alias}.source_id IN ({JSON_EACH_SQL})")
            params.append(json_id_array(source_ids))
    if blind:
        clauses.append(f"{alias}.is_blind = 1")
    if active_only:
        clauses.append(f"{alias}.is_active = 1")
    return (" AND ".join(clauses) if clauses else "1 = 1"), params


def fts_search(
    db: Database,
    query: str,
    *,
    unit_types: list[str] | None = None,
    unit_kinds: list[str] | None = None,
    source_ids: list[str] | None = None,
    include_unlinked: bool = False,
    blind: bool = False,
    active_only: bool = False,
    limit: int = 50,
    timeout_sec: float = FTS_TIMEOUT_SEC,
) -> list[dict[str, Any]]:
    """Run tokenized FTS5 BM25 search with a SQLite progress-handler deadline (plus CJK substring fallback)."""
    norm_q = _norm_search_text(str(query or "")[:MAX_QUERY_CHARS]).strip()
    match = fts_query(norm_q)
    if not match:
        return []
    eff_limit = max(1, min(int(limit), 500))
    where, params = _filter_sql(
        unit_types=unit_types,
        unit_kinds=unit_kinds,
        source_ids=source_ids,
        include_unlinked=include_unlinked,
        blind=blind,
        active_only=active_only,
    )
    deadline = time.monotonic() + timeout_sec
    with db._lock:
        db.conn.set_progress_handler(lambda: 1 if time.monotonic() > deadline else 0, 1000)
        try:
            rows = [
                dict(r)
                for r in db.conn.execute(
                    f"""SELECT u.*, -bm25(search_fts) AS bm25_score
                        FROM search_fts
                        JOIN search_units u ON u.unit_id = search_fts.unit_id
                        WHERE search_fts MATCH ? AND {where}
                        ORDER BY bm25(search_fts) ASC
                        LIMIT ?""",
                    [match, *params, eff_limit],
                ).fetchall()
            ]
            if _CJK_RE.search(norm_q) and len(rows) < eff_limit:
                seen_uids = {r["unit_id"] for r in rows}
                cjk_terms = [t for t in _TOKEN_RE.findall(norm_q) if _CJK_RE.search(t)][:MAX_QUERY_TOKENS]
                if not cjk_terms:
                    cjk_terms = [t for t in norm_q.split() if t][:MAX_QUERY_TOKENS]
                if cjk_terms:
                    like_clauses: list[str] = []
                    like_params: list[Any] = []
                    for term in cjk_terms:
                        pat = f"%{escape_like(term)}%"
                        like_clauses.append("(u.text LIKE ? ESCAPE '\\' OR u.embed_text LIKE ? ESCAPE '\\')")
                        like_params.extend([pat, pat])
                    rem = eff_limit - len(rows)
                    sub_rows = db.conn.execute(
                        f"""SELECT u.*
                            FROM search_units u
                            WHERE {where} AND ({' OR '.join(like_clauses)})
                            LIMIT ?""",
                        [*params, *like_params, rem + len(seen_uids)],
                    ).fetchall()
                    for sr in sub_rows:
                        if sr["unit_id"] not in seen_uids:
                            seen_uids.add(sr["unit_id"])
                            rows.append({**dict(sr), "bm25_score": 0.5})
                            if len(rows) >= eff_limit:
                                break
        finally:
            db.conn.set_progress_handler(None, 0)
    return rows


def _format_lexical_hits(hits: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {**h, "rank": r, "score": round(float(h.pop("bm25_score", 0.0)), 4), "mode": "lexical"}
        for r, h in enumerate((dict(raw) for raw in hits), 1)
    ]


def weighted_rrf(
    lex_order: Iterable[int], dense_order: Iterable[int], *, rrf_k: int, w_lex: float, w_sem: float,
) -> list[tuple[int, float]]:
    """Fuse lexical and dense rank lists via max-normalized weighted RRF with deterministic tie-breaking."""
    rr: Counter[int] = Counter()
    denom_base = float(max(1, int(rrf_k))) + 1.0
    for r, idx in enumerate(lex_order):
        rr[int(idx)] += w_lex * denom_base / (denom_base + r)
    for r, idx in enumerate(dense_order):
        rr[int(idx)] += w_sem * denom_base / (denom_base + r)
    return sorted(rr.items(), key=lambda kv: (-kv[1], kv[0]))


def _normalize_f32(raw_vec: Any, *, dtype: Any, label: str) -> np.ndarray:
    """Validate finite float32 vector and L2-normalize in float64 to prevent overflow/underflow."""
    arr = np.asarray(raw_vec, dtype=np.float32).reshape(-1)
    if arr.size == 0 or not np.all(np.isfinite(arr)):
        raise ValueError(f"{label} vector must be non-empty finite float32")
    arr64 = arr.astype(np.float64)
    norm = float(np.linalg.norm(arr64))
    if norm > 0.0:
        return (arr64 / norm).astype(dtype, copy=False)
    return np.zeros(arr.shape, dtype=dtype)


class EmbeddingStore:
    """Stores L2-normalized float32 BLOBs in SQLite and maintains an in-memory NumPy matrix cache."""

    def __init__(self, db: Database) -> None:
        self._db = db
        self._cache_lock = threading.RLock()
        self._manuscript_lock = threading.RLock()
        self.auto_embed_lock = threading.Lock()
        self._cache: dict[tuple[str, str], tuple[int, dict[str, int], np.ndarray]] = {}
        self._ehash_cache: dict[tuple[str, str, str], tuple[int, dict[str, int]]] = {}
        self._manuscript_cache: OrderedDict[tuple[str, str, str, str, str], np.ndarray] = OrderedDict()

    def get_manuscript_matrix(self, key: tuple[str, str, str, str, str]) -> np.ndarray | None:
        with self._manuscript_lock:
            mat = self._manuscript_cache.get(key)
            if mat is not None:
                self._manuscript_cache.move_to_end(key)
            return mat

    def put_manuscript_matrix(self, key: tuple[str, str, str, str, str], mat: np.ndarray) -> None:
        with self._manuscript_lock:
            self._manuscript_cache[key] = mat
            self._manuscript_cache.move_to_end(key)
            while len(self._manuscript_cache) > _MANUSCRIPT_CACHE_MAX:
                self._manuscript_cache.popitem(last=False)

    def evict_manuscript(self, source_id: str) -> None:
        """Drop any ephemeral in-memory vectors cached for a manuscript."""
        sid = str(source_id)
        with self._manuscript_lock:
            for k in [k for k in self._manuscript_cache if k[0] == sid]:
                del self._manuscript_cache[k]

    def clear_mismatched_dim(self, tx: Tx, provider: str, model: str, dim: int) -> int:
        """Delete cached rows for `(provider, model)` whose vector dimension differs from `dim`."""
        cur = tx.conn.execute(
            "DELETE FROM embeddings WHERE provider = ? AND model = ? AND dim != ?",
            (provider, model, int(dim)),
        )
        deleted = int(cur.rowcount or 0)
        if deleted > 0:
            tx.touched_tables.add("embeddings")
        return deleted

    def put(
        self,
        tx: Tx,
        provider: str,
        model: str,
        entries: list[tuple[str, np.ndarray]],
        *,
        replace_dim_mismatch: bool = False,
    ) -> int:
        if not entries:
            return 0
        stamp = now_iso()
        batch_dim: int | None = None
        rows_to_insert: list[tuple[str, str, str, int, bytes, str]] = []
        for key, raw_vec in entries:
            unit_vec = _normalize_f32(raw_vec, dtype="<f4", label="embedding")
            if batch_dim is None:
                batch_dim = int(unit_vec.size)
            elif int(unit_vec.size) != batch_dim:
                raise ValueError(f"dimension mismatch for {provider}/{model}: expected {batch_dim}, got {unit_vec.size}")
            rows_to_insert.append((key, provider, model, batch_dim, unit_vec.tobytes(), stamp))
        assert batch_dim is not None
        existing_dims = [
            int(r["dim"])
            for r in tx.conn.execute(
                "SELECT DISTINCT dim FROM embeddings WHERE provider = ? AND model = ?",
                (provider, model),
            ).fetchall()
        ]
        mismatched = [d for d in existing_dims if d != batch_dim]
        if mismatched:
            if replace_dim_mismatch:
                self.clear_mismatched_dim(tx, provider, model, batch_dim)
            else:
                raise ValueError(
                    f"dimension mismatch for {provider}/{model}: expected {mismatched[0]}, got {batch_dim}"
                )
        tx.conn.executemany(
            "INSERT OR REPLACE INTO embeddings(key, provider, model, dim, vec, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            rows_to_insert,
        )
        tx.touched_tables.add("embeddings")
        return len(rows_to_insert)

    def prune_unused(self, tx: Tx, provider: str, model: str, valid_keys: set[str]) -> int:
        rows = tx.conn.execute(
            "SELECT key FROM embeddings WHERE provider = ? AND model = ?",
            (provider, model),
        ).fetchall()
        stale = [r["key"] for r in rows if r["key"] not in valid_keys]
        if stale:
            tx.conn.execute(f"DELETE FROM embeddings WHERE key IN ({JSON_EACH_SQL})", (json_id_array(stale),))
            tx.touched_tables.add("embeddings")
        return len(stale)

    def prune_other_models(self, tx: Tx, provider: str, model: str) -> int:
        """Delete cached vectors belonging to inactive (provider, model) pairs."""
        cur = tx.conn.execute(
            "DELETE FROM embeddings WHERE provider != ? OR model != ?",
            (provider, model),
        )
        deleted = int(cur.rowcount or 0)
        if deleted > 0:
            tx.touched_tables.add("embeddings")
        return deleted

    @staticmethod
    def _build_matrix(provider: str, model: str, rows: list[Any]) -> tuple[dict[str, int], np.ndarray]:
        if not rows:
            return {}, np.zeros((0, 0), dtype=np.float32)
        dims = {int(r["dim"]) for r in rows}
        if len(dims) > 1:
            raise ValueError(f"mixed embedding dimensions for {provider}/{model}: {sorted(dims)}")
        dim = next(iter(dims))
        expected_bytes = dim * 4
        idx_map: dict[str, int] = {}
        mat = np.empty((len(rows), dim), dtype=np.float32)
        for i, r in enumerate(rows):
            blob = r["vec"]
            if not isinstance(blob, (bytes, bytearray, memoryview)) or len(blob) != expected_bytes:
                raise ValueError(
                    f"corrupted embedding vector for {provider}/{model}: expected {expected_bytes} bytes"
                )
            idx_map[r["key"]] = i
            mat[i] = np.frombuffer(blob, dtype="<f4")
        if not np.all(np.isfinite(mat)):
            raise ValueError(f"corrupted non-finite embedding vector for {provider}/{model}")
        return idx_map, mat

    def _load_model_matrix(self, provider: str, model: str) -> tuple[int, dict[str, int], np.ndarray]:
        # Inside an active transaction, bypass cache reads/writes so in-tx writes are immediately visible
        # and rolled-back vectors can never poison the shared cache.
        if self._db.in_transaction:
            with self._db._lock:
                emb_epoch = self._db.embeddings_epoch
                rows = self._db.conn.execute(
                    "SELECT key, dim, vec FROM embeddings WHERE provider = ? AND model = ?",
                    (provider, model),
                ).fetchall()
            idx_map, mat = self._build_matrix(provider, model, rows)
            return emb_epoch, idx_map, mat

        cache_key = (provider, model)
        with self._cache_lock:
            emb_epoch = self._db.embeddings_epoch
            cached = self._cache.get(cache_key)
            if cached is not None and cached[0] == emb_epoch:
                # Refresh LRU recency order
                self._cache.pop(cache_key)
                self._cache[cache_key] = cached
                return cached[0], cached[1], cached[2]
        # Query SQLite without holding _cache_lock to prevent AB-BA lock-order inversion with db._lock.
        with self._db._lock:
            emb_epoch = self._db.embeddings_epoch
            rows = self._db.conn.execute(
                "SELECT key, dim, vec FROM embeddings WHERE provider = ? AND model = ?",
                (provider, model),
            ).fetchall()
        idx_map, mat = self._build_matrix(provider, model, rows)

        with self._cache_lock:
            if self._db.embeddings_epoch == emb_epoch:
                existing = self._cache.get(cache_key)
                if existing is not None and existing[0] == emb_epoch:
                    self._cache.pop(cache_key)
                    self._cache[cache_key] = existing
                    return existing[0], existing[1], existing[2]
                # Evict stale-epoch cache entries so switching models frees memory
                for ck in [k for k, v in self._cache.items() if v[0] != emb_epoch]:
                    del self._cache[ck]
                for ek in [k for k, v in self._ehash_cache.items() if v[0] != emb_epoch]:
                    del self._ehash_cache[ek]
                # Bound cache to at most _MAX_CACHED_MODELS (evicting least-recently-used models)
                while len(self._cache) >= _MAX_CACHED_MODELS and cache_key not in self._cache:
                    evicted_ck = next(iter(self._cache))
                    del self._cache[evicted_ck]
                    for ek in [k for k in self._ehash_cache if k[:2] == evicted_ck]:
                        del self._ehash_cache[ek]
                self._cache[cache_key] = (emb_epoch, idx_map, mat)
        return emb_epoch, idx_map, mat

    def _resolve_mat_rows(
        self,
        provider: str,
        model: str,
        doc_prefix: str,
        embed_hashes: list[str],
    ) -> tuple[np.ndarray, list[int]]:
        """Map unit embed_hashes to cached matrix row indices (-1 when missing), caching hashes per embeddings_epoch."""
        in_tx = self._db.in_transaction
        emb_epoch, idx_map, mat = self._load_model_matrix(provider, model)
        if mat.size == 0 or not embed_hashes:
            return mat, [-1] * len(embed_hashes)
        if in_tx:
            base_hasher = hashlib.sha256(f"{provider}\0{model}\0{doc_prefix}\0".encode("utf-8"))
            out_rows: list[int] = []
            for eh in embed_hashes:
                h = base_hasher.copy()
                h.update(eh.encode("utf-8"))
                out_rows.append(idx_map.get(h.hexdigest(), -1))
            return mat, out_rows
        with self._cache_lock:
            use_cache = self._db.embeddings_epoch == emb_epoch
            ek = (provider, model, doc_prefix)
            if use_cache:
                eh_entry = self._ehash_cache.get(ek)
                if eh_entry is None or eh_entry[0] != emb_epoch:
                    eh_map: dict[str, int] = {}
                    self._ehash_cache[ek] = (emb_epoch, eh_map)
                else:
                    eh_map = eh_entry[1]
            else:
                eh_map = {}
            base_hasher = None
            out_rows = []
            for eh in embed_hashes:
                row = eh_map.get(eh)
                if row is None:
                    if base_hasher is None:
                        base_hasher = hashlib.sha256(f"{provider}\0{model}\0{doc_prefix}\0".encode("utf-8"))
                    h = base_hasher.copy()
                    h.update(eh.encode("utf-8"))
                    row = idx_map.get(h.hexdigest(), -1)
                    if use_cache:
                        eh_map[eh] = row
                out_rows.append(row)
            return mat, out_rows

    def count_indexed(
        self,
        provider: str,
        model: str,
        doc_prefix: str,
        embed_hashes: list[str],
    ) -> int:
        """Return how many `embed_hashes` have a stored vector for `(provider, model, doc_prefix)`."""
        if not embed_hashes:
            return 0
        _, mat_rows = self._resolve_mat_rows(provider, model, doc_prefix, embed_hashes)
        return sum(1 for r in mat_rows if r >= 0)

    def get_vectors(self, provider: str, model: str, keys: list[str]) -> tuple[np.ndarray | None, list[str]]:
        """Return `(matrix[len(keys), dim], missing_keys)` from cached SQLite float32 BLOBs."""
        _, idx_map, mat = self._load_model_matrix(provider, model)
        missing = [k for k in keys if k not in idx_map]
        if missing or not keys or mat.size == 0:
            return None, missing
        rows = [idx_map[k] for k in keys]
        return mat[rows], []

    def missing_embed_texts(
        self,
        provider: str,
        model: str,
        doc_prefix: str,
        *,
        unit_types: list[str] | None = None,
        unit_kinds: list[str] | None = None,
        source_ids: list[str] | None = None,
        include_unlinked: bool = False,
        blind: bool = False,
        active_only: bool = False,
        max_items: int = 32,
    ) -> list[tuple[str, str]]:
        """Return up to `max_items` distinct `(embed_key, embed_text)` pairs missing embeddings in scope."""
        where, params = _filter_sql(
            unit_types=unit_types,
            unit_kinds=unit_kinds,
            source_ids=source_ids,
            include_unlinked=include_unlinked,
            blind=blind,
            active_only=active_only,
        )
        rows = self._db.conn.execute(
            f"SELECT DISTINCT u.embed_hash, u.embed_text FROM search_units u WHERE {where}",
            params,
        ).fetchall()
        if not rows:
            return []
        ehashes = [r["embed_hash"] for r in rows]
        _, mat_rows = self._resolve_mat_rows(provider, model, doc_prefix, ehashes)
        out: list[tuple[str, str]] = []
        for r, mrow in zip(rows, mat_rows):
            if mrow < 0:
                out.append((embed_key(provider, model, doc_prefix, r["embed_hash"]), r["embed_text"]))
                if len(out) >= max_items:
                    break
        return out

    @staticmethod
    def _dense_candidates(
        mat: np.ndarray,
        q: np.ndarray,
        present_unit_idxs: list[int],
        present_mat_rows: list[int],
        mat_rows: list[int],
        lex_order: list[int],
        k_cand: int,
    ) -> tuple[list[int], dict[int, float], float]:
        """Score in-scope vectors against `q`, returning `(dense_order, sim_map, max_sim)`."""
        n_present = len(present_unit_idxs)
        # Avoid copying the full embedding matrix on broad/unscoped searches; gather only for narrow scopes
        broad_sims = n_present * 4 >= mat.shape[0]
        all_sims: np.ndarray | None = None
        if broad_sims:
            all_sims = mat @ q
            present_sims = all_sims[present_mat_rows]
        else:
            present_sims = mat[present_mat_rows] @ q

        k_dense = min(n_present, k_cand)
        if n_present > k_dense:
            cand = np.argpartition(-present_sims, k_dense - 1)[:k_dense]
            cand_scores = present_sims[cand]
            order_in_cand = sorted(
                range(len(cand)),
                key=lambda j: (-float(cand_scores[j]), present_unit_idxs[int(cand[j])]),
            )
            top_pos = [int(cand[j]) for j in order_in_cand]
        else:
            top_pos = (-present_sims).argsort(kind="stable").tolist()

        # Populate cosine lookup only for dense top-k + lexical candidates (O(k_cand), not O(n_present))
        sim_map: dict[int, float] = {present_unit_idxs[p]: float(present_sims[p]) for p in top_pos}
        for idx in lex_order:
            if idx not in sim_map and mat_rows[idx] >= 0:
                sim_map[idx] = float(all_sims[mat_rows[idx]]) if all_sims is not None else float(mat[mat_rows[idx]] @ q)
        dense_order = [present_unit_idxs[p] for p in top_pos]
        return dense_order, sim_map, float(present_sims[top_pos[0]])

    def _fts_for_scope(
        self,
        query: str,
        *,
        limit: int,
        unit_types: list[str] | None,
        unit_kinds: list[str] | None,
        source_ids: list[str] | None,
        include_unlinked: bool,
        blind: bool,
        active_only: bool,
    ) -> list[dict[str, Any]]:
        return fts_search(
            self._db,
            query,
            unit_types=unit_types,
            unit_kinds=unit_kinds,
            source_ids=source_ids,
            include_unlinked=include_unlinked,
            blind=blind,
            active_only=active_only,
            limit=limit,
        )

    def hybrid_search(
        self,
        query: str,
        *,
        query_vec: np.ndarray | None = None,
        provider: str = "",
        model: str = "",
        doc_prefix: str = "",
        unit_types: list[str] | None = None,
        unit_kinds: list[str] | None = None,
        source_ids: list[str] | None = None,
        include_unlinked: bool = False,
        blind: bool = False,
        active_only: bool = False,
        limit: int = 10,
        floor: bool = False,
        rrf_k: int = 60,
        semantic_weight: float = 0.5,
        candidate_pool: int = 100,
        min_cos: float = MIN_COS,
        near_margin: float = NEAR,
        stats: dict[str, int] | None = None,
        warn_missing: bool = True,
    ) -> tuple[list[dict[str, Any]], str]:
        """Fuse FTS5 BM25 with exact NumPy cosine similarity via weighted RRF, supporting partial coverage."""
        eff_limit = max(1, min(int(limit), 500))
        w_sem = min(1.0, max(0.0, float(semantic_weight)))
        w_lex = 1.0 - w_sem
        eff_rrf_k = max(1, int(rrf_k))
        eff_cand_pool = max(1, int(candidate_pool))
        eff_min_cos = min(1.0, max(0.0, float(min_cos)))
        eff_near = min(1.0, max(0.0, float(near_margin)))
        scope_kw: dict[str, Any] = {
            "unit_types": unit_types,
            "unit_kinds": unit_kinds,
            "source_ids": source_ids,
            "include_unlinked": include_unlinked,
            "blind": blind,
            "active_only": active_only,
        }

        if query_vec is None or not provider or not model or w_sem <= 0.0:
            lex_hits = self._fts_for_scope(query, limit=eff_limit, **scope_kw)
            if stats is not None:
                stats.update({"total": 0, "embedded": 0, "unindexed": 0})
            return _format_lexical_hits(lex_hits), "lexical"

        q = _normalize_f32(query_vec, dtype=np.float32, label="query")

        where, params = _filter_sql(**scope_kw)
        meta_rows = self._db.conn.execute(
            f"SELECT u.unit_id, u.embed_hash FROM search_units u WHERE {where}",
            params,
        ).fetchall()
        if not meta_rows:
            if stats is not None:
                stats.update({"total": 0, "embedded": 0, "unindexed": 0})
            return [], ("semantic" if w_lex <= 0.0 else "lexical")

        uids = [r["unit_id"] for r in meta_rows]
        ehashes = [r["embed_hash"] for r in meta_rows]
        n_units = len(uids)
        by_uid = {uid: i for i, uid in enumerate(uids)}

        k_cand = max(eff_limit * 5, eff_cand_pool)
        if w_lex > 0.0:
            lex_hits = self._fts_for_scope(query, limit=k_cand, **scope_kw)
            lex_order = [by_uid[h["unit_id"]] for h in lex_hits if h["unit_id"] in by_uid]
            lex_by_uid = {h["unit_id"]: h for h in lex_hits}
        else:
            lex_order = []
            lex_by_uid = {}

        mat, mat_rows = self._resolve_mat_rows(provider, model, doc_prefix, ehashes)
        present_unit_idxs = [idx for idx, mrow in enumerate(mat_rows) if mrow >= 0]
        present_mat_rows = [mat_rows[idx] for idx in present_unit_idxs]

        n_present = len(present_unit_idxs)
        missing_count = n_units - n_present
        if stats is not None:
            stats.update({"total": n_units, "embedded": n_present, "unindexed": missing_count})
        if missing_count > 0 and warn_missing:
            logger.warning(
                "hybrid_search: %d/%d in-scope units missing embeddings for %s/%s (%s)",
                missing_count,
                n_units,
                provider,
                model,
                "using partial hybrid coverage" if n_present else "falling back to lexical",
            )

        if n_present == 0 or mat.size == 0:
            if w_lex <= 0.0:
                fb_hits = self._fts_for_scope(query, limit=eff_limit, **scope_kw)
                if not fb_hits:
                    return [], "semantic"
                return _format_lexical_hits(fb_hits), "lexical"
            return _format_lexical_hits(lex_by_uid[uids[idx]] for idx in lex_order[:eff_limit]), "lexical"

        if q.size != mat.shape[1]:
            raise ValueError(f"query vector dim {q.size} != index dim {mat.shape[1]}")

        dense_order, sim_map, max_sim = self._dense_candidates(
            mat, q, present_unit_idxs, present_mat_rows, mat_rows, lex_order, k_cand
        )
        res_mode = "semantic" if w_lex <= 0.0 else "hybrid"

        if w_lex <= 0.0:
            # Pure semantic mode: report actual cosine similarity rather than tiny 1/(k+1+r) rank scores.
            ranked_all = [(i, sim_map[i]) for i in dense_order]
        else:
            ranked_all = weighted_rrf(lex_order, dense_order, rrf_k=eff_rrf_k, w_lex=w_lex, w_sem=w_sem)

        if floor:
            low = max(max_sim - eff_near, eff_min_cos)
            kept = [
                (i, sc)
                for i, sc in ranked_all
                if (i not in sim_map and w_lex > 0.0) or (i in sim_map and sim_map[i] >= low)
            ][:eff_limit]
        else:
            kept = ranked_all[:eff_limit]

        if not kept:
            return [], res_mode

        # Hydrate full search_units rows only for the final top-K winners
        win_uids = [uids[i] for i, _ in kept]
        hydrated = {
            r["unit_id"]: dict(r)
            for r in self._db.conn.execute(
                f"SELECT * FROM search_units WHERE unit_id IN ({JSON_EACH_SQL})",
                (json_id_array(win_uids),),
            ).fetchall()
        }
        out_hits: list[dict[str, Any]] = []
        for r, (i, sc) in enumerate(kept, 1):
            uid = uids[i]
            if uid not in hydrated:
                continue
            hit: dict[str, Any] = {**hydrated[uid], "rank": r, "score": round(float(sc), 4), "mode": res_mode}
            if i in sim_map:
                hit["cosine"] = round(sim_map[i], 4)
            out_hits.append(hit)
        return out_hits, res_mode

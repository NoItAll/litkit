"""Search, scope resolution, embedding indexing, glob, and subprocess-isolated grep."""
from __future__ import annotations

import hashlib
import json
import logging
import re
import sqlite3
import subprocess
import sys
import threading
from collections import Counter
from pathlib import Path
from typing import Any

import numpy as np

from .. import embeddings as emb_client
from ..db import embed_key, is_indexable_block
from ..db.search_store import _CJK_RE, _filter_sql, _norm_search_text
from .sources import descendant_collection_ids, get_source
from .workspace import Workspace

logger = logging.getLogger(__name__)

_GREP_SEM = threading.Semaphore(4)
GREP_TIMEOUT_SEC = 10.0
INDEX_BATCH_SIZE = 256
DOC_EMBED_BATCH_SIZE = 64
DOC_AUTO_EMBED_LIMIT = 1024
MAX_EMBED_CHARS = 8000
_WORD_RE = re.compile(r"[^\W_]+", re.UNICODE)
_DEHYPH_RE = re.compile(r"[-\u2010\u2011]\s+")

_GREP_WORKER_CODE = """
import json, re, sys
req = json.loads(sys.stdin.read())
pat = re.compile(req["pattern"], re.IGNORECASE if req.get("ignore_case", True) else 0)
limit = int(req.get("limit", 100))
hits = []
for u in req["units"]:
    m = pat.search(u["text"])
    if m:
        start = max(0, m.start() - 80)
        end = min(len(u["text"]), m.end() + 80)
        hits.append({
            "unit_id": u["unit_id"],
            "unit_type": u["unit_type"],
            "unit_kind": u["unit_kind"],
            "source_id": u["source_id"],
            "ref_id": u["ref_id"],
            "page": u["page"],
            "section": u["section"],
            "match": m.group(0),
            "excerpt": u["text"][start:end],
        })
        if len(hits) >= limit:
            break
sys.stdout.write(json.dumps(hits, ensure_ascii=False))
"""


def resolve_scope(ws: Workspace, spec: dict[str, Any] | None) -> list[str] | None:
    """Resolve collections (incl. sub-collections) ∪ sources ∪ clusters ∪ codebooks ∪ studies ∪ reviews -> non-manuscript source_ids."""
    if not spec:
        return None
    cols = spec.get("collections") or []
    srcs = spec.get("sources") or []
    clusters = spec.get("clusters") or []
    codebooks = spec.get("codebooks") or []
    studies = spec.get("studies") or []
    review = spec.get("review")
    reviews_list = list(spec.get("reviews") or [])
    if review and review not in reviews_list:
        reviews_list.append(review)
    if not any((cols, srcs, clusters, codebooks, studies, reviews_list)):
        return None

    ids: set[str] = set()
    if cols:
        expanded_col_ids = descendant_collection_ids(ws, list(cols))
        if expanded_col_ids:
            rows = ws.db.conn.execute(
                """SELECT DISTINCT s.id FROM source_collections sc
                   JOIN sources s ON s.id = sc.source_id
                   WHERE sc.collection_id IN (SELECT value FROM json_each(?)) AND s.kind != 'manuscript'""",
                (json.dumps(expanded_col_ids),),
            ).fetchall()
            ids.update(r["id"] for r in rows)
    if srcs:
        srcs_json = json.dumps(list(srcs))
        rows = ws.db.conn.execute(
            """SELECT id FROM sources
               WHERE (id IN (SELECT value FROM json_each(?)) OR slug IN (SELECT value FROM json_each(?)))
                 AND kind != 'manuscript'""",
            (srcs_json, srcs_json),
        ).fetchall()
        ids.update(r["id"] for r in rows)
    if reviews_list:
        rev_json = json.dumps(reviews_list)
        rows = ws.db.conn.execute(
            """SELECT DISTINCT ri.source_id FROM review_inclusions ri
               JOIN reviews r ON r.id = ri.review_id
               JOIN sources s ON s.id = ri.source_id
               WHERE (r.id IN (SELECT value FROM json_each(?)) OR r.slug IN (SELECT value FROM json_each(?)))
                 AND r.kind = 'review' AND ri.decision = 'include' AND ri.owner = 'human' AND s.kind != 'manuscript'""",
            (rev_json, rev_json),
        ).fetchall()
        ids.update(r["source_id"] for r in rows)
    if clusters:
        cl_json = json.dumps(list(clusters))
        crows = ws.db.conn.execute(
            "SELECT kind, groups_json FROM clusters WHERE slug IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?))",
            (cl_json, cl_json),
        ).fetchall()
        item_ids: set[str] = set()
        quote_ids: set[str] = set()
        for cr in crows:
            is_q = cr["kind"] == "quotes"
            for g in json.loads(cr["groups_json"] or "[]"):
                for lbl in g.get("labels") or []:
                    for eid in lbl.get("items") or []:
                        sid_str = str(eid)
                        if is_q or sid_str.startswith("q-"):
                            quote_ids.add(sid_str)
                        else:
                            item_ids.add(sid_str)
        if item_ids:
            srows = ws.db.conn.execute(
                """SELECT DISTINCT i.source_id FROM items i
                   JOIN sources s ON s.id = i.source_id
                   WHERE i.id IN (SELECT value FROM json_each(?)) AND i.source_id IS NOT NULL AND s.kind != 'manuscript'""",
                (json.dumps(sorted(item_ids)),),
            ).fetchall()
            ids.update(r["source_id"] for r in srows)
        if quote_ids:
            qrows = ws.db.conn.execute(
                """SELECT DISTINCT q.source_id FROM quotes q
                   JOIN sources s ON s.id = q.source_id
                   WHERE q.id IN (SELECT value FROM json_each(?)) AND s.kind != 'manuscript'""",
                (json.dumps(sorted(quote_ids)),),
            ).fetchall()
            ids.update(r["source_id"] for r in qrows)
    if studies:
        st_json = json.dumps(list(studies))
        rows = ws.db.conn.execute(
            """SELECT s.id FROM sources s
               JOIN studies st ON st.id = s.study_id
               WHERE (st.id IN (SELECT value FROM json_each(?)) OR st.name IN (SELECT value FROM json_each(?)))
                 AND s.kind != 'manuscript'""",
            (st_json, st_json),
        ).fetchall()
        ids.update(r["id"] for r in rows)
    if codebooks:
        cb_json = json.dumps(list(codebooks))
        rows = ws.db.conn.execute(
            """SELECT DISTINCT q.source_id
               FROM codebooks cb
               JOIN code_nodes cn ON cn.codebook_id = cb.id
               JOIN code_assignments ca ON ca.code_id = cn.id
               JOIN quotes q ON q.id = ca.quote_id
               JOIN sources s ON s.id = q.source_id
               WHERE (cb.id IN (SELECT value FROM json_each(?)) OR cb.slug IN (SELECT value FROM json_each(?)))
                 AND ca.check_state != 'rejected'
                 AND s.kind != 'manuscript'""",
            (cb_json, cb_json),
        ).fetchall()
        ids.update(r["source_id"] for r in rows)
    return sorted(ids)


def embedding_settings(ws: Workspace):
    """Resolve effective embedding provider/model/prefixes combining workspace settings with env defaults."""
    cfg = ws.get_settings()
    return emb_client.settings(
        model=str(cfg.get("embed_model") or ""),
        query_prefix=str(cfg.get("embed_query_prefix") or ""),
        doc_prefix=str(cfg.get("embed_doc_prefix") or ""),
    )


def embedding_status(ws: Workspace) -> dict[str, Any]:
    """Return available embedding models from the provider plus index coverage for the active model."""
    cfg = ws.get_settings()
    s = embedding_settings(ws)
    rows = ws.db.conn.execute("SELECT DISTINCT embed_hash FROM search_units").fetchall()
    ehashes = [r["embed_hash"] for r in rows]
    total_units = len(ehashes)
    models: list[dict[str, Any]] = []
    ok = True
    error = ""
    try:
        indexed_units = ws.embeddings.count_indexed(s.provider, s.model, s.doc, ehashes)
    except ValueError as exc:
        indexed_units = 0
        error = str(exc)
    try:
        models = emb_client.list_models(s)
    except emb_client.FAIL as exc:
        ok = False
        error = str(exc)
    return {
        "ok": ok,
        "provider": s.provider,
        "default_model": s.default_model,
        "active_model": s.model,
        "configured_model": str(cfg.get("embed_model") or ""),
        "models": models,
        "indexed_units": indexed_units,
        "total_units": total_units,
        "error": error,
    }


def index_embeddings(
    ws: Workspace,
    *,
    embed_fn: Any = None,
    batch_size: int = INDEX_BATCH_SIZE,
    prune_other_models: bool = True,
    verify_dim: bool = True,
    force: bool = False,
) -> dict[str, Any]:
    """Compute and store missing normalized float32 embeddings in checkpointed SQLite batches."""
    if batch_size < 1:
        raise ValueError("batch_size must be >= 1")
    s = embedding_settings(ws)
    fn = embed_fn or (lambda texts: emb_client.embed(texts, query=False, s=s))
    with ws.embeddings.auto_embed_lock:
        rows = ws.db.conn.execute("SELECT DISTINCT embed_hash, embed_text FROM search_units").fetchall()
        wanted = {embed_key(s.provider, s.model, s.doc, r["embed_hash"]): r["embed_text"] for r in rows}
        existing_rows = ws.db.conn.execute(
            "SELECT key, dim FROM embeddings WHERE provider = ? AND model = ?",
            (s.provider, s.model),
        ).fetchall()
        existing = {r["key"] for r in existing_rows}
        stored_dims = {int(r["dim"]) for r in existing_rows}
        mixed_dims = len(stored_dims) > 1
        if force or mixed_dims:
            missing_keys = list(wanted)
        else:
            missing_keys = [k for k in wanted if k not in existing]
        embedded = 0
        idx_pos = 0
        queue = list(missing_keys)
        queued_set = set(queue)
        dim_reset = mixed_dims
        if not queue and wanted and existing and verify_dim and len(stored_dims) == 1:
            sample_key = next(iter(wanted))
            probe_vecs = np.asarray(fn([wanted[sample_key][:MAX_EMBED_CHARS]]), dtype=np.float32)
            if probe_vecs.ndim != 2 or probe_vecs.shape[0] != 1:
                raise ValueError(f"embedding probe shape mismatch: expected (1, D), got {probe_vecs.shape}")
            live_dim = int(probe_vecs.shape[1])
            stored_dim = next(iter(stored_dims))
            if live_dim != stored_dim:
                with ws.db.transaction(actor="human", record_revision=False) as tx:
                    cleared = ws.embeddings.clear_mismatched_dim(tx, s.provider, s.model, live_dim)
                    embedded += ws.embeddings.put(tx, s.provider, s.model, [(sample_key, probe_vecs[0])])
                dim_reset = True
                logger.warning(
                    "index_embeddings: cleared %d stale vector(s) for %s/%s due to live dimension change (%d -> %d); re-indexing remaining units",
                    cleared,
                    s.provider,
                    s.model,
                    stored_dim,
                    live_dim,
                )
                for k in wanted:
                    if k != sample_key:
                        queue.append(k)
                        queued_set.add(k)
        while idx_pos < len(queue):
            batch_keys = queue[idx_pos : idx_pos + batch_size]
            idx_pos += len(batch_keys)
            batch_texts = [wanted[k][:MAX_EMBED_CHARS] for k in batch_keys]
            vecs = np.asarray(fn(batch_texts), dtype=np.float32)
            if vecs.ndim != 2 or vecs.shape[0] != len(batch_keys):
                raise ValueError(
                    f"embedding batch shape mismatch: expected ({len(batch_keys)}, D), got {vecs.shape}"
                )
            with ws.db.transaction(actor="human", record_revision=False) as tx:
                cleared = ws.embeddings.clear_mismatched_dim(tx, s.provider, s.model, int(vecs.shape[1]))
                embedded += ws.embeddings.put(tx, s.provider, s.model, list(zip(batch_keys, vecs)))
            if cleared > 0 and not dim_reset:
                dim_reset = True
                logger.warning(
                    "index_embeddings: cleared %d stale vector(s) for %s/%s due to dimension change (new dim=%d); re-indexing remaining units",
                    cleared,
                    s.provider,
                    s.model,
                    int(vecs.shape[1]),
                )
                for k in wanted:
                    if k not in queued_set:
                        queue.append(k)
                        queued_set.add(k)
        with ws.db.transaction(actor="human", record_revision=False) as tx:
            pruned = ws.embeddings.prune_unused(tx, s.provider, s.model, set(wanted))
            pruned_other = (
                ws.embeddings.prune_other_models(tx, s.provider, s.model)
                if prune_other_models
                else 0
            )
    return {
        "total_units": len(wanted),
        "embedded": embedded,
        "cached": max(0, len(wanted) - embedded),
        "pruned": pruned + pruned_other,
        "pruned_other_models": pruned_other,
        "provider": s.provider,
        "model": s.model,
    }


def _attach_surrounding_paragraphs(ws: Workspace, hits: list[dict[str, Any]]) -> None:
    """Attach preceding (`prev_text`) and following (`next_text`) non-heading paragraphs to chunk hits."""
    chunk_hits = [
        h for h in hits
        if h.get("unit_type") == "chunk" and h.get("source_id") and h.get("ref_id")
    ]
    if not chunk_hits:
        return
    source_ids = sorted({str(h["source_id"]) for h in chunk_hits})
    ph = ", ".join("?" for _ in source_ids)
    rows = ws.db.conn.execute(
        f"""SELECT source_id, block_id, text, kind
            FROM source_blocks
            WHERE source_id IN ({ph})
            ORDER BY source_id, COALESCE(line_start, page, 0), rowid""",
        source_ids,
    ).fetchall()
    by_source: dict[str, list[tuple[str, str, str]]] = {}
    pos_by_source: dict[str, dict[str, int]] = {}
    for r in rows:
        sid = str(r["source_id"])
        bid = str(r["block_id"])
        txt = str(r["text"] or "").strip()
        kind = str(r["kind"] or "")
        lst = by_source.setdefault(sid, [])
        pos_by_source.setdefault(sid, {})[bid] = len(lst)
        lst.append((bid, txt, kind))

    for h in chunk_hits:
        sid = str(h["source_id"])
        bid = str(h["ref_id"])
        blks = by_source.get(sid)
        idx = pos_by_source.get(sid, {}).get(bid)
        if blks is None or idx is None:
            continue
        prev_txt = ""
        for j in range(idx - 1, -1, -1):
            if blks[j][2] != "heading" and is_indexable_block(blks[j][1]):
                prev_txt = blks[j][1]
                break
        next_txt = ""
        for j in range(idx + 1, len(blks)):
            if blks[j][2] != "heading" and is_indexable_block(blks[j][1]):
                next_txt = blks[j][1]
                break
        if prev_txt:
            h["prev_text"] = prev_txt
        if next_txt:
            h["next_text"] = next_txt


def search_workspace(
    ws: Workspace,
    query: str,
    *,
    limit: int | None = None,
    unit_types: list[str] | None = None,
    unit_kinds: list[str] | None = None,
    scope: dict[str, Any] | None = None,
    source_ids: list[str] | None = None,
    include_unlinked: bool = False,
    blind: bool = False,
    active_only: bool = False,
    lexical: bool = False,
    query_vec: np.ndarray | None = None,
    floor: bool | None = None,
    rrf_k: int | None = None,
    semantic_weight: float | None = None,
    candidate_pool: int | None = None,
    min_cosine: float | None = None,
    near_margin: float | None = None,
    auto_embed_max: int | None = None,
    context: bool | None = None,
) -> dict[str, Any]:
    cfg = ws.get_settings()
    eff_limit = max(1, min(int(cfg["search_default_limit"]) if limit is None else int(limit), 500))
    eff_context = bool(cfg["search_context_paragraphs"]) if context is None else bool(context)
    if not str(query or "").strip():
        return {"mode": "lexical", "hits": [], "unindexed": 0, "context": eff_context}
    eff_sem_w = 0.0 if lexical else (float(cfg["search_semantic_weight"]) if semantic_weight is None else float(semantic_weight))
    eff_rrf_k = int(cfg["search_rrf_k"]) if rrf_k is None else int(rrf_k)
    eff_cand_pool = int(cfg["search_candidate_pool"]) if candidate_pool is None else int(candidate_pool)
    eff_floor = bool(cfg["search_score_floor"]) if floor is None else bool(floor)
    eff_min_cos = float(cfg["search_min_cosine"]) if min_cosine is None else float(min_cosine)
    eff_near_margin = float(cfg["search_near_margin"]) if near_margin is None else float(near_margin)
    eff_auto_embed_max = int(cfg["search_auto_embed_max"]) if auto_embed_max is None else int(auto_embed_max)

    eff_source_ids = list(source_ids) if source_ids is not None else resolve_scope(ws, scope)
    s = embedding_settings(ws)
    qvec = query_vec
    if qvec is None and eff_sem_w > 0.0:
        try:
            qvec = emb_client.embed([str(query)[:MAX_EMBED_CHARS]], query=True, s=s)[0]
        except Exception:
            qvec = None
    stats: dict[str, int] = {}
    dim_mismatch = False
    can_auto_embed = query_vec is None and qvec is not None and eff_sem_w > 0.0

    def _run_hybrid(vec: np.ndarray | None, sem_w: float, warn_m: bool) -> tuple[list[dict[str, Any]], str]:
        return ws.embeddings.hybrid_search(
            query,
            query_vec=vec,
            provider=s.provider,
            model=s.model,
            doc_prefix=s.doc,
            unit_types=unit_types,
            unit_kinds=unit_kinds,
            source_ids=eff_source_ids,
            include_unlinked=include_unlinked,
            blind=blind,
            active_only=active_only,
            limit=eff_limit,
            floor=eff_floor,
            rrf_k=eff_rrf_k,
            semantic_weight=sem_w,
            candidate_pool=eff_cand_pool,
            min_cos=eff_min_cos,
            near_margin=eff_near_margin,
            stats=stats,
            warn_missing=warn_m,
        )

    try:
        hits, mode = _run_hybrid(qvec, eff_sem_w, not can_auto_embed)
    except ValueError as exc:
        dim_mismatch = "dim" in str(exc).lower()
        logger.warning(
            "search_workspace: vector search failed (%s); falling back to lexical search%s",
            exc,
            " (re-run index_embeddings to rebuild vectors for the current model dimension)" if dim_mismatch else "",
        )
        can_auto_embed = False
        stats = {}
        try:
            hits, mode = _run_hybrid(None, 0.0, False)
        except sqlite3.OperationalError as sqle:
            if "interrupted" not in str(sqle).lower():
                raise
            logger.warning("search_workspace: FTS5 query timed out (%s)", sqle)
            out: dict[str, Any] = {"mode": "lexical", "hits": [], "unindexed": 0, "timed_out": True, "context": eff_context}
            if dim_mismatch:
                out["dim_mismatch"] = True
            return out
    except sqlite3.OperationalError as sqle:
        if "interrupted" not in str(sqle).lower():
            raise
        logger.warning("search_workspace: FTS5 query timed out (%s)", sqle)
        return {"mode": "lexical", "hits": [], "unindexed": 0, "timed_out": True, "context": eff_context}
    unindexed = stats.get("unindexed", 0)
    if can_auto_embed and eff_auto_embed_max > 0 and 0 < unindexed <= eff_auto_embed_max:
        if ws.embeddings.auto_embed_lock.acquire(blocking=False):
            try:
                missing_pairs = ws.embeddings.missing_embed_texts(
                    s.provider,
                    s.model,
                    s.doc,
                    unit_types=unit_types,
                    unit_kinds=unit_kinds,
                    source_ids=eff_source_ids,
                    include_unlinked=include_unlinked,
                    blind=blind,
                    active_only=active_only,
                    max_items=eff_auto_embed_max,
                )
                if missing_pairs:
                    vecs = np.asarray(
                        emb_client.embed([txt[:MAX_EMBED_CHARS] for _, txt in missing_pairs], query=False, s=s),
                        dtype=np.float32,
                    )
                    if vecs.ndim == 2 and vecs.shape[0] == len(missing_pairs):
                        with ws.db.transaction(actor="human", record_revision=False) as tx:
                            ws.embeddings.put(
                                tx,
                                s.provider,
                                s.model,
                                [(k, v) for (k, _), v in zip(missing_pairs, vecs)],
                                replace_dim_mismatch=True,
                            )
                        logger.info(
                            "search_workspace: auto-embedded %d missing unit(s) for %s/%s",
                            len(missing_pairs),
                            s.provider,
                            s.model,
                        )
                        stats = {}
                        hits, mode = _run_hybrid(qvec, eff_sem_w, False)
            except Exception as exc:
                logger.warning("search_workspace: auto-embed of %d missing unit(s) failed: %s", unindexed, exc)
            finally:
                ws.embeddings.auto_embed_lock.release()
    final_unindexed = stats.get("unindexed", 0)
    if can_auto_embed and final_unindexed > 0:
        logger.warning(
            "search_workspace: %d/%d in-scope units missing embeddings for %s/%s (%s)",
            final_unindexed,
            stats.get("total", final_unindexed),
            s.provider,
            s.model,
            "using partial hybrid coverage" if mode in ("hybrid", "semantic") else "falling back to lexical",
        )
    if hits:
        note_ids = sorted({str(h["ref_id"]) for h in hits if h.get("unit_type") == "note" and h.get("ref_id")})
        if note_ids:
            ph = ", ".join("?" for _ in note_ids)
            ev_map = {
                str(r["id"]): bool(r["include_in_evidence"])
                for r in ws.db.conn.execute(
                    f"SELECT id, include_in_evidence FROM notes WHERE id IN ({ph})",
                    note_ids,
                ).fetchall()
            }
            for h in hits:
                if h.get("unit_type") == "note" and h.get("ref_id"):
                    h["include_in_evidence"] = ev_map.get(str(h["ref_id"]), False)
    if eff_context and hits:
        _attach_surrounding_paragraphs(ws, hits)
    result: dict[str, Any] = {"mode": mode, "hits": hits, "unindexed": final_unindexed, "context": eff_context}
    if dim_mismatch:
        result["dim_mismatch"] = True
    return result


def _window_snippet(raw_txt: str, query: str, max_len: int = 260) -> tuple[str, int, int]:
    """Return `(snippet, match_start, match_end)` centered around the best query match in `raw_txt`."""
    q_low = " ".join(query.split()).lower()
    raw_low = raw_txt.lower()
    pos = raw_low.find(q_low) if q_low else -1
    match_len = len(q_low) if pos >= 0 else 0
    if pos < 0 and q_low:
        for tok in _WORD_RE.findall(q_low):
            if len(tok) < 2 and not _CJK_RE.search(tok):
                continue
            tpos = raw_low.find(tok)
            if tpos >= 0:
                pos = tpos
                match_len = len(tok)
                break
    if len(raw_txt) <= max_len:
        if pos >= 0:
            return raw_txt, pos, min(len(raw_txt), pos + match_len)
        return raw_txt, 0, 0
    if pos >= 0 and pos > max_len // 2:
        start = max(0, pos - 90)
        end = min(len(raw_txt), start + max_len - 2)
        if end == len(raw_txt):
            start = max(0, end - (max_len - 1))
        prefix = "…" if start > 0 else ""
        suffix = "…" if end < len(raw_txt) else ""
        snippet = f"{prefix}{raw_txt[start:end].strip()}{suffix}"
        rel = snippet.lower().find(raw_low[pos : pos + match_len])
        if rel >= 0:
            return snippet, rel, min(len(snippet), rel + match_len)
        return snippet, 0, 0
    snippet = f"{raw_txt[: max_len - 1].rstrip()}…"
    if pos >= 0 and pos < len(snippet):
        return snippet, pos, min(len(snippet), pos + match_len)
    return snippet, 0, 0


def _format_source_semantic_hits(
    rows: list[dict[str, Any]],
    *,
    is_pdf: bool,
    query: str,
) -> tuple[list[dict[str, Any]], set[int]]:
    hits: list[dict[str, Any]] = []
    pages_seen: set[int] = set()
    for h in rows:
        raw_txt = " ".join(str(h.get("text") or "").split())
        snippet, m_start, m_end = _window_snippet(raw_txt, query, max_len=260)
        raw_pg = h.get("page")
        pg_int = int(raw_pg) if raw_pg is not None else None
        page_no = pg_int if is_pdf else None
        line_no = None if is_pdf else pg_int
        if page_no is not None:
            pages_seen.add(page_no)
        elif line_no is not None:
            pages_seen.add(line_no)
        hit_entry: dict[str, Any] = {
            "index": len(hits),
            "page": page_no,
            "line": line_no,
            "snippet": snippet,
            "match_start": m_start,
            "match_end": m_end,
            "score": h.get("score"),
            "section": str(h.get("section") or ""),
            "block_id": str(h.get("ref_id") or ""),
        }
        if h.get("cosine") is not None:
            hit_entry["cosine"] = h.get("cosine")
        hits.append(hit_entry)
    return hits, pages_seen


def _embed_source_missing_units(
    ws: Workspace,
    source_id: str,
    *,
    expected_dim: int | None = None,
    max_units: int = DOC_AUTO_EMBED_LIMIT,
) -> None:
    """Embed missing search_units for a single non-manuscript source in bounded batches."""
    if not ws.embeddings.auto_embed_lock.acquire(blocking=False):
        return
    try:
        s = embedding_settings(ws)
        if expected_dim is not None and expected_dim > 0:
            existing_dims = [
                int(r["dim"])
                for r in ws.db.conn.execute(
                    "SELECT DISTINCT dim FROM embeddings WHERE provider = ? AND model = ?",
                    (s.provider, s.model),
                ).fetchall()
            ]
            if any(d != expected_dim for d in existing_dims):
                with ws.db.transaction(actor="human", record_revision=False) as tx:
                    ws.embeddings.clear_mismatched_dim(tx, s.provider, s.model, expected_dim)
        missing = ws.embeddings.missing_embed_texts(
            s.provider,
            s.model,
            s.doc,
            unit_types=["chunk", "figure"],
            source_ids=[source_id],
            max_items=max_units,
        )
        if not missing:
            return
        for i in range(0, len(missing), DOC_EMBED_BATCH_SIZE):
            batch = missing[i : i + DOC_EMBED_BATCH_SIZE]
            vecs = np.asarray(
                emb_client.embed([txt[:MAX_EMBED_CHARS] for _, txt in batch], query=False, s=s),
                dtype=np.float32,
            )
            if (
                vecs.ndim != 2
                or vecs.shape[0] != len(batch)
                or vecs.shape[1] == 0
                or not np.all(np.isfinite(vecs))
                or (expected_dim is not None and vecs.shape[1] != expected_dim)
            ):
                return
            with ws.db.transaction(actor="human", record_revision=False) as tx:
                ws.embeddings.put(
                    tx,
                    s.provider,
                    s.model,
                    [(k, v) for (k, _), v in zip(batch, vecs)],
                    replace_dim_mismatch=True,
                )
    except Exception as exc:
        logger.warning("search_source_semantic: on-demand embed failed for %s: %s", source_id, exc)
    finally:
        ws.embeddings.auto_embed_lock.release()


def _norm_doc_lex(text: str) -> str:
    return " ".join(_DEHYPH_RE.sub("", _norm_search_text(text)).split()).lower()


def _search_manuscript_semantic(
    ws: Workspace,
    src: dict[str, Any],
    query: str,
    *,
    limit: int = 30,
) -> dict[str, Any]:
    """Ephemeral in-memory semantic search strictly over one manuscript's blocks (never persisted to SQLite search/embeddings)."""
    cap = max(1, min(int(limit), 100))
    rows = [
        dict(r)
        for r in ws.db.conn.execute(
            """SELECT block_id, page, line_start, section, text
               FROM source_blocks
               WHERE source_id = ?
               ORDER BY COALESCE(page, line_start, 0), rowid""",
            (src["id"],),
        ).fetchall()
    ]
    rows = [r for r in rows if str(r.get("text") or "").strip()]
    if not rows:
        return {
            "query": query,
            "mode": "lexical",
            "total": 0,
            "pages_matched": 0,
            "truncated": False,
            "unindexed": 0,
            "hits": [],
        }

    cfg = ws.get_settings()
    cfg_w = float(cfg.get("search_semantic_weight", 0.5))
    w_sem = min(1.0, max(0.0, cfg_w if cfg_w > 0.0 else 0.7))
    w_lex = 1.0 - w_sem
    eff_rrf_k = max(1, int(cfg.get("search_rrf_k", 60)))
    is_pdf = int(src.get("pages") or 0) > 0

    q_low = _norm_doc_lex(query)
    q_terms = list(dict.fromkeys(_WORD_RE.findall(q_low)))[:24]
    lex_scored: list[tuple[float, int]] = []
    for i, r in enumerate(rows):
        txt_low = _norm_doc_lex(str(r["text"]))
        score = 0.0
        if q_low and q_low in txt_low:
            score += 3.0
        if q_terms:
            blk_tokens = set(_WORD_RE.findall(txt_low))
            matched = sum(
                1.0
                for t in q_terms
                if (t in txt_low if _CJK_RE.search(t) else t in blk_tokens)
            )
            score += matched / len(q_terms)
        if score > 0.0:
            lex_scored.append((score, i))
    lex_scored.sort(key=lambda pair: (-pair[0], pair[1]))
    lex_order = [i for _, i in lex_scored]

    s = embedding_settings(ws)
    title = str(src.get("title") or src.get("slug") or "")
    embed_rows = rows[:DOC_AUTO_EMBED_LIMIT]
    embed_texts = [f"{title} | {r.get('section') or ''}\n{r['text']}".strip()[:MAX_EMBED_CHARS] for r in embed_rows]
    digest = hashlib.sha256("\0".join(f"{r['block_id']}:{t}" for r, t in zip(embed_rows, embed_texts)).encode("utf-8")).hexdigest()
    cache_key = (str(src["id"]), digest, s.provider, s.model, s.doc)

    qvec: np.ndarray | None = None
    mat: np.ndarray | None = None
    try:
        qraw = np.asarray(emb_client.embed([query[:MAX_EMBED_CHARS]], query=True, s=s)[0], dtype=np.float32).reshape(-1)
        if qraw.size > 0 and np.all(np.isfinite(qraw)):
            qvec = qraw / max(float(np.linalg.norm(qraw)), 1e-12)
        if qvec is not None:
            cached = ws.embeddings.get_manuscript_matrix(cache_key)
            if (
                cached is not None
                and cached.ndim == 2
                and cached.shape[0] == len(embed_texts)
                and cached.shape[1] == qvec.size
                and np.all(np.isfinite(cached))
            ):
                mat = cached
            if mat is None:
                parts: list[np.ndarray] = []
                for i in range(0, len(embed_texts), DOC_EMBED_BATCH_SIZE):
                    batch = embed_texts[i : i + DOC_EMBED_BATCH_SIZE]
                    bvecs = np.asarray(emb_client.embed(batch, query=False, s=s), dtype=np.float32)
                    if (
                        bvecs.ndim != 2
                        or bvecs.shape[0] != len(batch)
                        or bvecs.shape[1] != qvec.size
                        or not np.all(np.isfinite(bvecs))
                    ):
                        raise ValueError(f"unexpected manuscript embedding shape/values: {bvecs.shape}")
                    norms = np.linalg.norm(bvecs, axis=1, keepdims=True)
                    parts.append((bvecs / np.maximum(norms, 1e-12)).astype(np.float32, copy=False))
                mat = np.vstack(parts) if parts else np.zeros((0, 0), dtype=np.float32)
                ws.embeddings.put_manuscript_matrix(cache_key, mat)
    except Exception as exc:
        logger.warning("search_source_semantic (manuscript): embedding failed (%s); falling back to lexical", exc)
        qvec = None
        mat = None

    ranked_rows: list[dict[str, Any]] = []
    if qvec is not None and mat is not None and mat.size > 0 and mat.shape[1] == qvec.size:
        sims = mat @ qvec
        dense_order = (-sims).argsort(kind="stable").tolist()
        res_mode = "semantic" if w_lex <= 0.0 else "hybrid"
        if w_lex <= 0.0:
            total_candidates = len(dense_order)
            kept = [(idx, float(sims[idx])) for idx in dense_order[:cap]]
        else:
            rr: Counter[int] = Counter()
            denom_base = float(eff_rrf_k) + 1.0
            for rank, idx in enumerate(lex_order):
                rr[idx] += w_lex * denom_base / (denom_base + rank)
            for rank, idx in enumerate(dense_order):
                rr[idx] += w_sem * denom_base / (denom_base + rank)
            total_candidates = len(rr)
            kept = sorted(rr.items(), key=lambda kv: (-kv[1], kv[0]))[:cap]
        unindexed = max(0, len(rows) - len(embed_rows))
        for idx, sc in kept:
            r = rows[idx]
            entry: dict[str, Any] = {
                "text": r["text"],
                "page": r["page"] if is_pdf else r["line_start"],
                "section": r["section"] or "",
                "ref_id": r["block_id"],
                "score": round(float(sc), 4),
            }
            if idx < len(sims):
                entry["cosine"] = round(float(sims[idx]), 4)
            ranked_rows.append(entry)
    else:
        res_mode = "lexical"
        total_candidates = len(lex_scored)
        unindexed = len(rows)
        for sc, idx in lex_scored[:cap]:
            r = rows[idx]
            ranked_rows.append(
                {
                    "text": r["text"],
                    "page": r["page"] if is_pdf else r["line_start"],
                    "section": r["section"] or "",
                    "ref_id": r["block_id"],
                    "score": round(float(sc), 4),
                }
            )

    hits, pages_seen = _format_source_semantic_hits(ranked_rows, is_pdf=is_pdf, query=query)
    return {
        "query": query,
        "mode": res_mode,
        "total": len(hits),
        "pages_matched": len(pages_seen),
        "truncated": total_candidates > len(hits),
        "unindexed": unindexed,
        "hits": hits,
    }


def search_source_semantic(
    ws: Workspace,
    ref: str,
    query: str,
    *,
    limit: int = 30,
) -> dict[str, Any]:
    """Run embedding-powered search scoped strictly to one source (in-memory only for manuscripts)."""
    src = get_source(ws, ref)
    q = str(query or "").strip()
    if not q:
        return {
            "query": "",
            "mode": "lexical",
            "total": 0,
            "pages_matched": 0,
            "truncated": False,
            "unindexed": 0,
            "hits": [],
        }
    if src.get("kind") == "manuscript":
        return _search_manuscript_semantic(ws, src, q, limit=limit)
    cfg = ws.get_settings()
    cfg_w = float(cfg.get("search_semantic_weight", 0.5))
    eff_sem_w = cfg_w if cfg_w > 0.0 else 0.7
    cap = max(1, min(int(limit), 100))
    s = embedding_settings(ws)
    qvec: np.ndarray | None = None
    try:
        qraw = np.asarray(emb_client.embed([q[:MAX_EMBED_CHARS]], query=True, s=s)[0], dtype=np.float32).reshape(-1)
        if qraw.size > 0 and np.all(np.isfinite(qraw)):
            qvec = qraw
    except Exception as exc:
        logger.warning("search_source_semantic: query embed failed for %s (%s); falling back to lexical", src["id"], exc)
        qvec = None
    if qvec is not None:
        _embed_source_missing_units(ws, src["id"], expected_dim=int(qvec.size))
    res = search_workspace(
        ws,
        q,
        limit=cap + 1,
        unit_types=["chunk", "figure"],
        scope={"sources": [src["id"]]},
        lexical=(qvec is None),
        query_vec=qvec,
        semantic_weight=eff_sem_w,
        floor=False,
        auto_embed_max=0,
        context=False,
    )
    raw_hits = res.get("hits") or []
    truncated = len(raw_hits) > cap
    is_pdf = int(src.get("pages") or 0) > 0
    hits, pages_seen = _format_source_semantic_hits(raw_hits[:cap], is_pdf=is_pdf, query=q)
    out: dict[str, Any] = {
        "query": q,
        "mode": str(res.get("mode") or "lexical"),
        "total": len(hits),
        "pages_matched": len(pages_seen),
        "truncated": truncated,
        "unindexed": int(res.get("unindexed", 0)),
        "hits": hits,
    }
    if res.get("timed_out"):
        out["timed_out"] = True
    if res.get("dim_mismatch"):
        out["dim_mismatch"] = True
    return out


def grep_workspace(
    ws: Workspace,
    pattern: str,
    *,
    unit_types: list[str] | None = None,
    scope: dict[str, Any] | None = None,
    source_ids: list[str] | None = None,
    include_unlinked: bool = False,
    blind: bool = False,
    active_only: bool = False,
    ignore_case: bool = True,
    limit: int = 100,
    timeout_sec: float = GREP_TIMEOUT_SEC,
) -> list[dict[str, Any]]:
    """Run regex grep in a killable subprocess (caps ReDoS; max 4 concurrent workers)."""
    if not pattern:
        raise ValueError("pattern cannot be empty")
    eff_source_ids = list(source_ids) if source_ids is not None else resolve_scope(ws, scope)
    if eff_source_ids is not None and not eff_source_ids and not include_unlinked:
        return []
    where, params = _filter_sql(
        unit_types=unit_types,
        source_ids=eff_source_ids,
        include_unlinked=include_unlinked,
        blind=blind,
        active_only=active_only,
        alias="u",
    )
    units = [
        dict(r)
        for r in ws.db.conn.execute(
            f"SELECT u.unit_id, u.unit_type, u.unit_kind, u.source_id, u.ref_id, u.page, u.section, u.text FROM search_units u WHERE {where}",
            params,
        ).fetchall()
    ]
    return _run_grep_worker(pattern, units, ignore_case=ignore_case, limit=limit, timeout_sec=timeout_sec)


def _run_grep_worker(
    pattern: str,
    units: list[dict[str, Any]],
    *,
    ignore_case: bool = True,
    limit: int = 100,
    timeout_sec: float = GREP_TIMEOUT_SEC,
) -> list[dict[str, Any]]:
    payload = json.dumps({"pattern": pattern, "ignore_case": ignore_case, "limit": limit, "units": units}, ensure_ascii=False)
    if not _GREP_SEM.acquire(timeout=timeout_sec):
        raise TimeoutError("grep worker pool busy")
    proc: subprocess.Popen[str] | None = None
    try:
        proc = subprocess.Popen(
            [sys.executable, "-I", "-c", _GREP_WORKER_CODE],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        out, err = proc.communicate(payload, timeout=timeout_sec)
        if proc.returncode != 0:
            raise ValueError(err.strip() or "invalid regex pattern")
        return json.loads(out or "[]")
    except subprocess.TimeoutExpired as e:
        if proc is not None:
            import os, signal
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
            proc.wait()
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    stream.close()
        raise TimeoutError(f"grep timed out after {timeout_sec}s (possible catastrophic backtracking)") from e
    finally:
        _GREP_SEM.release()


def grep_manuscript(
    ws: Workspace,
    manuscript_ref: str,
    pattern: str,
    *,
    ignore_case: bool = True,
    limit: int = 100,
    timeout_sec: float = GREP_TIMEOUT_SEC,
) -> list[dict[str, Any]]:
    """Run subprocess-isolated regex grep strictly over one manuscript dossier and its attached materials."""
    if not pattern:
        raise ValueError("pattern cannot be empty")
    ms = ws.db.conn.execute(
        "SELECT id, kind, parent_source_id FROM sources WHERE id = ? OR slug = ?",
        (manuscript_ref, manuscript_ref),
    ).fetchone()
    if ms is None:
        raise LookupError(f"manuscript not found: {manuscript_ref}")
    if ms["kind"] != "manuscript":
        raise ValueError(f"{manuscript_ref} is not a manuscript")
    root_id = ms["parent_source_id"] or ms["id"]
    src_rows = ws.db.conn.execute(
        "SELECT id, slug, title, resource_kind FROM sources WHERE id = ? OR parent_source_id = ?",
        (root_id, root_id),
    ).fetchall()
    src_map = {r["id"]: dict(r) for r in src_rows}
    if not src_map:
        return []
    ph = ", ".join("?" for _ in src_map)
    rows = ws.db.conn.execute(
        f"SELECT source_id, block_id, page, line_start, section, text, kind FROM source_blocks WHERE source_id IN ({ph}) ORDER BY source_id, rowid",
        list(src_map),
    ).fetchall()
    units = [
        {
            "unit_id": f"ms:{r['source_id']}:{r['block_id']}",
            "unit_type": "manuscript_block",
            "unit_kind": src_map[r["source_id"]].get("resource_kind") or "body",
            "source_id": r["source_id"],
            "ref_id": f"{src_map[r['source_id']]['slug']}:{r['block_id']}",
            "page": r["page"] if r["page"] is not None else r["line_start"],
            "section": r["section"],
            "text": r["text"],
        }
        for r in rows
    ]
    return _run_grep_worker(pattern, units, ignore_case=ignore_case, limit=limit, timeout_sec=timeout_sec)


def glob_sources(ws: Workspace, pattern: str = "**/*") -> list[str]:
    """List non-hidden files strictly under sources/papers/ (never manuscripts, .litkit, or symlinks)."""
    pat = str(pattern or "").strip()
    if (
        not pat
        or len(pat) > 200
        or pat.startswith("/")
        or "\\" in pat
        or ".." in Path(pat).parts
        or pat.count("**") > 2
        or any(ord(c) < 32 for c in pat)
    ):
        raise ValueError(f"unsafe glob pattern: {pattern!r}")
    base = ws.papers_dir.resolve()
    out: list[str] = []
    for p in sorted(base.glob(pat)):
        if p.is_symlink() or not p.is_file():
            continue
        try:
            rel = p.resolve().relative_to(base)
        except ValueError:
            continue
        if any(part.startswith(".") for part in rel.parts):
            continue
        out.append(str(Path("sources/papers") / rel))
    return out

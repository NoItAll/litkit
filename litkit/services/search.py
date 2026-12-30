"""Search, scope resolution, embedding indexing, glob, and subprocess-isolated grep."""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import signal
import sqlite3
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

import numpy as np

from .. import embeddings as emb_client
from ..db import JSON_EACH_SQL, embed_key, is_indexable_block, json_id_array, weighted_rrf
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
if limit <= 0:
    sys.stdout.write("[]")
    sys.exit(0)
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
sys.stdout.write(json.dumps(hits, ensure_ascii=True))
"""


def _add_scope_ids(conn: Any, ids: set[str], sql: str, params: tuple[Any, ...]) -> None:
    ids.update(r[0] for r in conn.execute(sql, params).fetchall())


def _collect_cluster_item_sources(conn: Any, ids: set[str], item_ids: set[str]) -> None:
    """Collect non-manuscript source_ids for cluster items, expanding derived items via quotes, RQ coverage, and relations."""
    if not item_ids:
        return
    j_init = json_id_array(sorted(item_ids))
    _add_scope_ids(
        conn, ids,
        f"SELECT DISTINCT i.source_id FROM items i JOIN sources s ON s.id = i.source_id "
        f"WHERE i.id IN ({JSON_EACH_SQL}) AND i.source_id IS NOT NULL AND s.kind != 'manuscript'",
        (j_init,),
    )
    derived_frontier = {
        str(r["id"])
        for r in conn.execute(
            f"SELECT id FROM items WHERE id IN ({JSON_EACH_SQL}) "
            f"AND source_id IS NULL AND kind IN ('synthesized', 'model', 'question')",
            (j_init,),
        ).fetchall()
    }
    if not derived_frontier:
        return
    closure: set[str] = set(derived_frontier)
    frontier: set[str] = set(derived_frontier)
    while frontier:
        fj = json_id_array(sorted(frontier))
        rows = conn.execute(
            f"SELECT DISTINCT nxt.id, nxt.source_id, nxt.kind FROM ("
            f"  SELECT r.dst_item_id AS nid FROM item_relations r "
            f"  JOIN items cur ON cur.id = r.src_item_id "
            f"  WHERE r.src_item_id IN ({JSON_EACH_SQL}) AND r.rel IN ('supports', 'contests') "
            f"    AND cur.kind IN ('synthesized', 'model') "
            f"  UNION "
            f"  SELECT r.src_item_id AS nid FROM item_relations r "
            f"  JOIN items cur ON cur.id = r.dst_item_id "
            f"  WHERE r.dst_item_id IN ({JSON_EACH_SQL}) AND ("
            f"    (r.rel IN ('supports', 'contests') AND cur.kind IN ('synthesized', 'model')) "
            f"    OR (r.rel = 'answers' AND cur.kind = 'question')"
            f"  )"
            f") edges JOIN items nxt ON nxt.id = edges.nid "
            f"WHERE nxt.retracted = 0 AND nxt.check_state != 'rejected'",
            (fj, fj),
        ).fetchall()
        next_frontier: set[str] = set()
        for r in rows:
            nid = str(r["id"])
            if nid not in closure:
                closure.add(nid)
                if r["source_id"] is None and r["kind"] in ("synthesized", "model", "question"):
                    next_frontier.add(nid)
        frontier = next_frontier

    cj = json_id_array(sorted(closure))
    _add_scope_ids(
        conn, ids,
        f"SELECT DISTINCT i.source_id FROM items i JOIN sources s ON s.id = i.source_id "
        f"WHERE i.id IN ({JSON_EACH_SQL}) AND i.source_id IS NOT NULL AND s.kind != 'manuscript'",
        (cj,),
    )
    _add_scope_ids(
        conn, ids,
        f"SELECT DISTINCT q.source_id FROM item_quotes iq "
        f"JOIN quotes q ON q.id = iq.quote_id "
        f"JOIN sources s ON s.id = q.source_id "
        f"WHERE iq.item_id IN ({JSON_EACH_SQL}) AND q.check_state != 'rejected' AND s.kind != 'manuscript'",
        (cj,),
    )
    _add_scope_ids(
        conn, ids,
        f"SELECT DISTINCT c.source_id FROM source_rq_coverage c "
        f"JOIN sources s ON s.id = c.source_id "
        f"WHERE c.rq_id IN ({JSON_EACH_SQL}) AND c.check_state != 'rejected' AND s.kind != 'manuscript'",
        (cj,),
    )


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

    conn = ws.db.conn
    ids: set[str] = set()
    if cols and (expanded_col_ids := descendant_collection_ids(ws, list(cols))):
        _add_scope_ids(
            conn, ids,
            f"SELECT DISTINCT s.id FROM source_collections sc JOIN sources s ON s.id = sc.source_id "
            f"WHERE sc.collection_id IN ({JSON_EACH_SQL}) AND s.kind != 'manuscript'",
            (json_id_array(expanded_col_ids),),
        )
    if srcs:
        j = json_id_array(srcs)
        _add_scope_ids(
            conn, ids,
            f"SELECT id FROM sources WHERE (id IN ({JSON_EACH_SQL}) OR slug IN ({JSON_EACH_SQL})) AND kind != 'manuscript'",
            (j, j),
        )
    if reviews_list:
        j = json_id_array(reviews_list)
        _add_scope_ids(
            conn, ids,
            f"SELECT DISTINCT ri.source_id FROM review_inclusions ri JOIN reviews r ON r.id = ri.review_id "
            f"JOIN sources s ON s.id = ri.source_id WHERE (r.id IN ({JSON_EACH_SQL}) OR r.slug IN ({JSON_EACH_SQL})) "
            f"AND r.kind = 'review' AND ri.decision = 'include' AND ri.owner = 'human' AND s.kind != 'manuscript'",
            (j, j),
        )
    if clusters:
        j = json_id_array(clusters)
        crows = conn.execute(
            f"SELECT kind, tree_json, groups_json FROM clusters WHERE slug IN ({JSON_EACH_SQL}) OR id IN ({JSON_EACH_SQL})", (j, j)
        ).fetchall()
        item_ids: set[str] = set()
        quote_ids: set[str] = set()
        for cr in crows:
            is_q = cr["kind"] == "quotes"
            eids: list[str] = []
            try:
                tree = json.loads(cr["tree_json"] or "{}")
            except Exception:  # noqa: BLE001
                tree = {}
            if isinstance(tree, dict) and tree.get("version") == 2:
                dropped = {str(x) for x in (tree.get("dropped_ids") or [])}
                raw_ids = [str(x) for x in (tree.get("seed_ids") or [])]
                for node in tree.get("nodes") or []:
                    if isinstance(node, dict):
                        raw_ids.extend(str(x) for x in (node.get("item_ids") or []))
                eids = [x for x in dict.fromkeys(raw_ids) if x not in dropped]
            else:
                for g in json.loads(cr["groups_json"] or "[]"):
                    for lbl in g.get("labels") or []:
                        for eid in lbl.get("items") or []:
                            eids.append(str(eid))
            for sid_str in eids:
                if sid_str.startswith("q-"):
                    quote_ids.add(sid_str)
                elif sid_str.startswith(("fn-", "fa-", "sf-", "mo-", "rq-")):
                    item_ids.add(sid_str)
                else:
                    (quote_ids if is_q else item_ids).add(sid_str)
        if item_ids:
            _collect_cluster_item_sources(conn, ids, item_ids)
        if quote_ids:
            _add_scope_ids(
                conn, ids,
                f"SELECT DISTINCT q.source_id FROM quotes q JOIN sources s ON s.id = q.source_id "
                f"WHERE q.id IN ({JSON_EACH_SQL}) AND s.kind != 'manuscript'",
                (json_id_array(sorted(quote_ids)),),
            )
    if studies:
        j = json_id_array(studies)
        _add_scope_ids(
            conn, ids,
            f"SELECT s.id FROM sources s JOIN studies st ON st.id = s.study_id "
            f"WHERE (st.id IN ({JSON_EACH_SQL}) OR st.name IN ({JSON_EACH_SQL})) AND s.kind != 'manuscript'",
            (j, j),
        )
    if codebooks:
        j = json_id_array(codebooks)
        _add_scope_ids(
            conn, ids,
            f"SELECT DISTINCT q.source_id FROM codebooks cb JOIN code_nodes cn ON cn.codebook_id = cb.id "
            f"LEFT JOIN code_nodes p1 ON p1.id = cn.parent_id "
            f"LEFT JOIN code_nodes p2 ON p2.id = p1.parent_id "
            f"JOIN code_assignments ca ON ca.code_id = cn.id JOIN quotes q ON q.id = ca.quote_id "
            f"JOIN sources s ON s.id = q.source_id WHERE (cb.id IN ({JSON_EACH_SQL}) OR cb.slug IN ({JSON_EACH_SQL})) "
            f"AND ca.check_state != 'rejected' AND q.check_state != 'rejected' AND cn.check_state != 'rejected' "
            f"AND (p1.id IS NULL OR p1.check_state != 'rejected') "
            f"AND (p2.id IS NULL OR p2.check_state != 'rejected') "
            f"AND s.kind != 'manuscript'",
            (j, j),
        )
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


def _embed_batch_checked(
    texts: list[str], embed_fn: Any, *, expected_dim: int | None = None,
    label: str = "embedding batch", raise_on_invalid: bool = True,
) -> np.ndarray | None:
    """Embed `texts` via `embed_fn` and validate 2D finite float32 shape and dimension."""
    vecs = np.asarray(embed_fn(texts), dtype=np.float32)
    bad_shape = vecs.ndim != 2 or vecs.shape[0] != len(texts)
    bad_dim = not bad_shape and (vecs.shape[1] == 0 or (expected_dim is not None and vecs.shape[1] != expected_dim))
    if bad_shape or bad_dim or not np.all(np.isfinite(vecs)):
        if not raise_on_invalid:
            return None
        if bad_shape:
            raise ValueError(f"{label} shape mismatch: expected ({len(texts)}, D), got {vecs.shape}")
        if bad_dim and expected_dim is not None:
            raise ValueError(f"{label} dim mismatch: expected {expected_dim}, got {vecs.shape[1]}")
        raise ValueError("embedding vector must be non-empty finite float32")
    return vecs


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
            probe_vecs = _embed_batch_checked([wanted[sample_key][:MAX_EMBED_CHARS]], fn, label="embedding probe")
            assert probe_vecs is not None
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
            vecs = _embed_batch_checked(batch_texts, fn, label="embedding batch")
            assert vecs is not None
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
    rows = ws.db.conn.execute(
        f"""SELECT source_id, block_id, text, kind
            FROM source_blocks
            WHERE source_id IN ({JSON_EACH_SQL})
            ORDER BY source_id, COALESCE(line_start, page, 0), rowid""",
        (json_id_array(source_ids),),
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


def _auto_embed_missing_units(
    ws: Workspace,
    s: Any,
    *,
    unit_types: list[str] | None,
    unit_kinds: list[str] | None,
    source_ids: list[str] | None,
    include_unlinked: bool,
    blind: bool,
    active_only: bool,
    max_items: int,
    unindexed: int,
    expected_dim: int | None = None,
) -> bool:
    """Opportunistically embed a small batch of missing units; returns True when new embeddings were written."""
    if not ws.embeddings.auto_embed_lock.acquire(blocking=False):
        return False
    try:
        missing_pairs = ws.embeddings.missing_embed_texts(
            s.provider,
            s.model,
            s.doc,
            unit_types=unit_types,
            unit_kinds=unit_kinds,
            source_ids=source_ids,
            include_unlinked=include_unlinked,
            blind=blind,
            active_only=active_only,
            max_items=max_items,
        )
        if not missing_pairs:
            return False
        vecs = _embed_batch_checked(
            [t[:MAX_EMBED_CHARS] for _, t in missing_pairs],
            lambda ts: emb_client.embed(ts, query=False, s=s),
            expected_dim=expected_dim,
            raise_on_invalid=False,
        )
        if vecs is None:
            return False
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
        return True
    except Exception as exc:
        logger.warning("search_workspace: auto-embed of %d missing unit(s) failed: %s", unindexed, exc)
        return False
    finally:
        ws.embeddings.auto_embed_lock.release()


def _annotate_note_hits(ws: Workspace, hits: list[dict[str, Any]]) -> None:
    note_ids = sorted({str(h["ref_id"]) for h in hits if h.get("unit_type") == "note" and h.get("ref_id")})
    if not note_ids:
        return
    ev_map = {
        str(r["id"]): bool(r["include_in_evidence"])
        for r in ws.db.conn.execute(
            f"SELECT id, include_in_evidence FROM notes WHERE id IN ({JSON_EACH_SQL})",
            (json_id_array(note_ids),),
        ).fetchall()
    }
    for h in hits:
        if h.get("unit_type") == "note" and h.get("ref_id"):
            h["include_in_evidence"] = ev_map.get(str(h["ref_id"]), False)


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

    def _run_hybrid_safe(
        vec: np.ndarray | None, sem_w: float, warn_m: bool,
    ) -> tuple[list[dict[str, Any]], str, bool]:
        nonlocal stats, dim_mismatch, can_auto_embed
        try:
            h, m = _run_hybrid(vec, sem_w, warn_m)
            return h, m, False
        except ValueError as exc:
            dim_mismatch = dim_mismatch or ("dim" in str(exc).lower())
            logger.warning(
                "search_workspace: vector search failed (%s); falling back to lexical search%s",
                exc,
                " (re-run index_embeddings to rebuild vectors for the current model dimension)" if dim_mismatch else "",
            )
            can_auto_embed = False
            stats = {}
            try:
                h, m = _run_hybrid(None, 0.0, False)
                return h, m, False
            except sqlite3.OperationalError as sqle:
                if "interrupted" not in str(sqle).lower():
                    raise
                logger.warning("search_workspace: FTS5 query timed out (%s)", sqle)
                return [], "lexical", True
        except sqlite3.OperationalError as sqle:
            if "interrupted" not in str(sqle).lower():
                raise
            logger.warning("search_workspace: FTS5 query timed out (%s)", sqle)
            return [], "lexical", True

    def _timeout_response() -> dict[str, Any]:
        out: dict[str, Any] = {"mode": "lexical", "hits": [], "unindexed": 0, "timed_out": True, "context": eff_context}
        if dim_mismatch:
            out["dim_mismatch"] = True
        return out

    hits, mode, timed_out = _run_hybrid_safe(qvec, eff_sem_w, not can_auto_embed)
    if timed_out:
        return _timeout_response()

    unindexed = stats.get("unindexed", 0)
    if can_auto_embed and eff_auto_embed_max > 0 and 0 < unindexed <= eff_auto_embed_max:
        qdim = int(np.asarray(qvec).size) if qvec is not None else None
        if _auto_embed_missing_units(
            ws,
            s,
            unit_types=unit_types,
            unit_kinds=unit_kinds,
            source_ids=eff_source_ids,
            include_unlinked=include_unlinked,
            blind=blind,
            active_only=active_only,
            max_items=eff_auto_embed_max,
            unindexed=unindexed,
            expected_dim=qdim,
        ):
            stats = {}
            hits, mode, timed_out = _run_hybrid_safe(qvec, eff_sem_w, False)
            if timed_out:
                return _timeout_response()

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
        _annotate_note_hits(ws, hits)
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
            vecs = _embed_batch_checked([t[:MAX_EMBED_CHARS] for _, t in batch], lambda ts: emb_client.embed(ts, query=False, s=s), expected_dim=expected_dim, raise_on_invalid=False)
            if vecs is None:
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


def _score_manuscript_lexical(rows: list[dict[str, Any]], query: str) -> list[tuple[float, int]]:
    q_low = _norm_doc_lex(query)
    q_terms = list(dict.fromkeys(_WORD_RE.findall(q_low)))[:24]
    q_is_cjk = bool(_CJK_RE.search(q_low))
    q_phrase_re = None if (not q_low or q_is_cjk) else re.compile(rf"(?<!\w){re.escape(q_low)}(?!\w)")
    lex_scored: list[tuple[float, int]] = []
    for i, r in enumerate(rows):
        txt_low = _norm_doc_lex(str(r["text"]))
        score = 0.0
        if q_low and (q_low in txt_low if q_is_cjk else bool(q_phrase_re and q_phrase_re.search(txt_low))):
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
    return lex_scored


def _embed_manuscript_matrix(
    ws: Workspace,
    src: dict[str, Any],
    embed_rows: list[dict[str, Any]],
    query: str,
    s: Any,
) -> tuple[np.ndarray | None, np.ndarray | None]:
    title = str(src.get("title") or src.get("slug") or "")
    embed_texts = [f"{title} | {r.get('section') or ''}\n{r['text']}".strip()[:MAX_EMBED_CHARS] for r in embed_rows]
    digest = hashlib.sha256("\0".join(f"{r['block_id']}:{t}" for r, t in zip(embed_rows, embed_texts)).encode("utf-8")).hexdigest()
    cache_key = (str(src["id"]), digest, s.provider, s.model, s.doc)
    try:
        qraw = np.asarray(emb_client.embed([query[:MAX_EMBED_CHARS]], query=True, s=s)[0], dtype=np.float32).reshape(-1)
        if qraw.size == 0 or not np.all(np.isfinite(qraw)):
            return None, None
        qvec = qraw / max(float(np.linalg.norm(qraw)), 1e-12)
        cached = ws.embeddings.get_manuscript_matrix(cache_key)
        if (
            cached is not None
            and cached.ndim == 2
            and cached.shape[0] == len(embed_texts)
            and cached.shape[1] == qvec.size
            and np.all(np.isfinite(cached))
        ):
            return qvec, cached
        parts: list[np.ndarray] = []
        for i in range(0, len(embed_texts), DOC_EMBED_BATCH_SIZE):
            batch = embed_texts[i : i + DOC_EMBED_BATCH_SIZE]
            bvecs = _embed_batch_checked(batch, lambda ts: emb_client.embed(ts, query=False, s=s), expected_dim=qvec.size, label="manuscript embedding")
            assert bvecs is not None
            norms = np.linalg.norm(bvecs, axis=1, keepdims=True)
            parts.append((bvecs / np.maximum(norms, 1e-12)).astype(np.float32, copy=False))
        mat = np.vstack(parts) if parts else np.zeros((0, 0), dtype=np.float32)
        ws.embeddings.put_manuscript_matrix(cache_key, mat)
        return qvec, mat
    except Exception as exc:
        logger.warning("search_source_semantic (manuscript): embedding failed (%s); falling back to lexical", exc)
        return None, None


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
        if str(r["text"] or "").strip()
    ]
    if not rows:
        return {"query": query, "mode": "lexical", "total": 0, "pages_matched": 0, "truncated": False, "unindexed": 0, "hits": []}

    cfg = ws.get_settings()
    cfg_w = float(cfg.get("search_semantic_weight", 0.5))
    w_sem = min(1.0, max(0.0, cfg_w if cfg_w > 0.0 else 0.7))
    w_lex = 1.0 - w_sem
    eff_rrf_k = max(1, int(cfg.get("search_rrf_k", 60)))
    is_pdf = int(src.get("pages") or 0) > 0

    lex_scored = _score_manuscript_lexical(rows, query)
    lex_order = [i for _, i in lex_scored]
    embed_rows = rows[:DOC_AUTO_EMBED_LIMIT]
    qvec, mat = _embed_manuscript_matrix(ws, src, embed_rows, query, embedding_settings(ws))

    ranked_rows: list[dict[str, Any]] = []
    if qvec is not None and mat is not None and mat.size > 0 and mat.shape[1] == qvec.size:
        sims = mat @ qvec
        dense_order = (-sims).argsort(kind="stable").tolist()
        res_mode = "semantic" if w_lex <= 0.0 else "hybrid"
        if w_lex <= 0.0:
            total_candidates = len(dense_order)
            kept = [(idx, float(sims[idx])) for idx in dense_order[:cap]]
        else:
            ranked_rrf = weighted_rrf(lex_order, dense_order, rrf_k=eff_rrf_k, w_lex=w_lex, w_sem=w_sem)
            total_candidates = len(ranked_rrf)
            kept = ranked_rrf[:cap]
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
            ranked_rows.append({
                "text": r["text"],
                "page": r["page"] if is_pdf else r["line_start"],
                "section": r["section"] or "",
                "ref_id": r["block_id"],
                "score": round(float(sc), 4),
            })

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


def _cleanup_grep_proc(proc: subprocess.Popen[str]) -> None:
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            pass
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass


def _run_grep_worker(
    pattern: str,
    units: list[dict[str, Any]],
    *,
    ignore_case: bool = True,
    limit: int = 100,
    timeout_sec: float = GREP_TIMEOUT_SEC,
) -> list[dict[str, Any]]:
    eff_limit = min(int(limit), 500)
    if eff_limit <= 0:
        return []
    payload = json.dumps({"pattern": pattern, "ignore_case": ignore_case, "limit": eff_limit, "units": units}, ensure_ascii=True)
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
            encoding="utf-8",
            errors="replace",
            start_new_session=True,
        )
        try:
            out, err = proc.communicate(payload, timeout=timeout_sec)
        except subprocess.TimeoutExpired as e:
            _cleanup_grep_proc(proc)
            raise TimeoutError(f"grep timed out after {timeout_sec}s (possible catastrophic backtracking)") from e
        except BaseException:
            _cleanup_grep_proc(proc)
            raise
        if proc.returncode != 0:
            raise ValueError(err.strip() or "invalid regex pattern")
        return json.loads(out or "[]")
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
    rows = ws.db.conn.execute(
        f"SELECT source_id, block_id, page, line_start, section, text, kind FROM source_blocks WHERE source_id IN ({JSON_EACH_SQL}) ORDER BY source_id, rowid",
        (json_id_array(list(src_map)),),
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
    segs = pat.split("/")
    if (
        not pat
        or len(pat) > 200
        or pat.startswith("/")
        or "\\" in pat
        or ".." in Path(pat).parts
        or pat.count("**") > 2
        or pat.count("*") > 6
        or any(
            (seg != "**" and (seg.count("*") > 2 or "**" in seg))
            or bool(re.search(r"\*\?+\*", seg))
            for seg in segs
        )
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

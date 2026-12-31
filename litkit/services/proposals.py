"""Unified proposal queue and dismissals."""
from __future__ import annotations

from dataclasses import dataclass
import json
from collections.abc import Callable
from typing import Any

from .. import grounding, viz_engine, viz_spec
from ..db import (
    AuthorityError,
    JSON_EACH_SQL,
    ManuscriptError,
    index_block,
    json_id_array,
    promote_record_to_human,
    require_non_manuscript,
)
from ..models import Actor, GradeAssessment, PROFILE_FIELDS, forbid_user_keys, now_iso, short_id
from . import clusters
from .coding import delete_code_node, move_assignment, unassign_code, update_code_node
from .comparisons import VALUES as COMPARE_VALUES, describe_cell, set_cell
from .knowledge import (
    BUILTIN_CLAIM_TYPES,
    MODEL_TYPES,
    STANCES,
    _flag_basis_change,
    drop_item,
    expire_quote_dependents,
    link_items,
    unlink_items,
    update_item,
)
from .reviews import upsert_review_inclusion
from .sources import (
    _normalize_source_venue,
    add_to_collection,
    apply_source_meta_updates,
    list_collections,
    remove_from_collection,
    set_card,
    set_profile_field,
)
from .synthesis import (
    apply_viz_patch,
    copy_viz_slug,
    find_cluster_group,
    normalize_viz_spec,
    resolve_viz_citation_labels,
    viz_allowed_dossier_ids,
    viz_diff_summary,
    viz_dossier_ids,
)
from .workspace import CUSTOM_CLAIM_TYPE_SLUG_RE, Workspace, dump_json, refuse_remote, valid_slug


_SOURCE_TARGET_TYPES = frozenset({
    "source",
    "source_block",
    "profile",
    "card",
    "collections",
    "inclusion",
    "review_inclusion",
    "refinement",
})

_ITEM_EDIT_KEYS = frozenset({
    "statement",
    "about_work_id",
    "about_source_id",
    "stance",
    "design",
    "sample_n",
    "scope_text",
    "method",
    "predicts",
    "model_type",
    "claim_type",
    "synthesized",
    "expected_answer",
    "free_text",
    "grade",
    "quote_ids",
})
_CARD_KEYS = frozenset({
    "summary",
    "main_result",
    "read_mode",
    "touches_collections",
    "touches_questions",
})
_REFINEMENT_TEXT_KEYS = frozenset({"new_text", "after", "text"})
_REFINEMENT_BLOCK_KEYS = _REFINEMENT_TEXT_KEYS | frozenset({"speaker", "block_id"})
_REFINEMENT_META_KEYS = frozenset({"title", "authors", "year", "venue", "doi"})
_COMPARE_EVIDENCE_KEYS = frozenset({"id", "result", "metric", "dataset", "setting"})
_ITEM_STR_KEYS = frozenset({
    "design",
    "sample_n",
    "scope_text",
    "method",
    "predicts",
    "expected_answer",
    "free_text",
})
_ITEM_OPT_STR_KEYS = frozenset({"about_work_id", "about_source_id"})
_VALID_RELATIONS = frozenset({"supports", "contests", "answers", "about"})
_VALID_INCLUSIONS = frozenset({"include", "exclude", "maybe"})
_REL_VERBS = {
    "supports": "supports",
    "contests": "disagrees with",
    "answers": "answers",
    "about": "is about",
}


# ---------------------------------------------------------------------------
# Shared validation / parsing / query helpers
# ---------------------------------------------------------------------------

def _validate_str_or_str_list(val: Any, field: str) -> list[str]:
    if val is None:
        return []
    if isinstance(val, str):
        s = val.strip()
        return [s] if s else []
    if isinstance(val, list) and all(isinstance(x, str) for x in val):
        return [x.strip() for x in val if x.strip()]
    raise ValueError(f"{field} must be a list of strings")


def _validate_compare_cell_after(after: dict[str, Any]) -> None:
    val = after.get("value")
    if not isinstance(val, str) or val not in COMPARE_VALUES:
        raise ValueError(f"compare_cell proposal 'value' must be one of {', '.join(COMPARE_VALUES)}")
    note = after.get("note")
    if note is not None and not isinstance(note, str):
        raise ValueError("compare_cell proposal 'note' must be a string")
    ev = after.get("evidence")
    if ev is None:
        return
    if not isinstance(ev, list):
        raise ValueError("compare_cell proposal 'evidence' must be a list of objects")
    for idx, entry in enumerate(ev):
        if not isinstance(entry, dict):
            raise ValueError(f"compare_cell proposal evidence[{idx}] must be an object")
        bad_keys = sorted(k for k in entry if k not in _COMPARE_EVIDENCE_KEYS)
        if bad_keys:
            raise ValueError(f"compare_cell proposal evidence[{idx}] has unexpected keys: {', '.join(bad_keys)}")
        eid = entry.get("id")
        if not isinstance(eid, str) or not eid.strip():
            raise ValueError(f"compare_cell proposal evidence[{idx}] requires a non-empty string 'id'")
        for k in ("result", "metric", "dataset", "setting"):
            v = entry.get(k)
            if v is not None and not isinstance(v, str):
                raise ValueError(f"compare_cell proposal evidence[{idx}].{k} must be a string")


def _extract_refinement_meta(after: dict[str, Any]) -> dict[str, Any]:
    """Validate metadata refinement fields in `after` and return SQLite column updates for `sources`."""
    meta_updates: dict[str, Any] = {}
    if "title" in after:
        if not isinstance(after["title"], str) or not after["title"].strip():
            raise ValueError("refinement 'title' must be a non-empty string")
        meta_updates["title"] = after["title"].strip()
    if "authors" in after:
        raw_authors = after["authors"]
        if not isinstance(raw_authors, list) or not all(isinstance(a, str) and a.strip() for a in raw_authors):
            raise ValueError("refinement 'authors' must be a list of non-empty strings ([] clears it)")
        meta_updates["authors_json"] = dump_json([a.strip() for a in raw_authors])
    if "year" in after:
        yr = after["year"]
        if yr is not None:
            if not isinstance(yr, int) or isinstance(yr, bool):
                raise ValueError("refinement 'year' must be an integer or null")
            if not (1 <= yr <= 9999):
                raise ValueError("refinement 'year' must be between 1 and 9999")
        meta_updates["year"] = yr
    for sfield in ("venue", "doi"):
        if sfield in after:
            if not isinstance(after[sfield], str):
                raise ValueError(f"refinement {sfield!r} must be a string ('' clears it)")
            meta_updates[sfield] = after[sfield].strip()
    return meta_updates


def _source_target_candidates(kind: str, target_type: str, target_id: str) -> list[str]:
    tid = target_id.strip()
    candidates = [tid]
    if ":" in tid:
        left, right = tid.split(":", 1)
        candidates.append(left.strip())
        if kind == "inclusion" or target_type in ("inclusion", "review_inclusion"):
            candidates.append(right.strip())
    return list(dict.fromkeys(c for c in candidates if c))


def _resolve_viz_after(
    vrow: Any, after: dict[str, Any], *, fallback_on_error: bool = False,
) -> tuple[dict[str, Any], dict[str, Any], str, str]:
    old_spec = json.loads(vrow["spec_json"] or "{}")
    fallback_title = str(vrow["title"] or "")
    explicit_title = ""
    try:
        if isinstance(after.get("title"), str):
            explicit_title = viz_spec.safe_str(after["title"], "title", limit=200)
        if isinstance(after.get("patch"), dict):
            final_spec = apply_viz_patch(old_spec, after["patch"], title=explicit_title or None, fallback_title=fallback_title)
        elif isinstance(after.get("spec"), dict):
            final_spec = normalize_viz_spec(after["spec"], title=explicit_title or None, fallback_title=fallback_title)
        else:
            final_spec = apply_viz_patch(old_spec, {}, title=explicit_title or None, fallback_title=fallback_title)
    except ValueError:
        if not fallback_on_error:
            raise
        final_spec = old_spec
    title = (
        str(final_spec.get("title") or explicit_title or fallback_title).strip()
        if final_spec is not old_spec
        else str(explicit_title or final_spec.get("title") or fallback_title).strip()
    )
    prompt = str(after.get("prompt") or "").strip() or str(vrow["prompt"] or "")
    return old_spec, final_spec, title, prompt


def _parse_refinement_target(tid: str, after: dict[str, Any]) -> tuple[str, str, str | None]:
    raw_src, raw_blk = tid.split(":", 1) if ":" in tid else (tid, str(after.get("block_id") or ""))
    new_text = next((after[k] for k in ("new_text", "after", "text") if isinstance(after.get(k), str)), None)
    return raw_src.strip(), raw_blk.strip(), new_text


def _parse_cluster_target(tid: str, after: dict[str, Any]) -> tuple[str, str, str]:
    if ":" in tid:
        cid, gref = tid.split(":", 1)
    else:
        cid = tid
        raw_g = after.get("group_id") if after.get("group_id") is not None else after.get("group_index")
        gref = "" if raw_g is None else str(raw_g)
    label = str(after.get("label") or after.get("name") or "").strip()
    return cid, gref, label


def _require_compound_tid(tid: str, expected: str) -> tuple[str, str]:
    raw = str(tid or "")
    if ":" not in raw:
        raise ValueError(f"proposal target_id must be {expected!r}, got {tid!r}")
    left, right = raw.split(":", 1)
    left, right = left.strip(), right.strip()
    if not left or not right:
        raise ValueError(f"proposal target_id must be {expected!r}, got {tid!r}")
    return left, right


def _resolve_about_source_id(conn: Any, raw: Any) -> str | None:
    """Resolve an item's `about_source_id` by id or slug; normalize empty/blank string to None and block manuscripts."""
    if raw is None:
        return None
    ref = str(raw).strip()
    if not ref:
        return None
    srow = conn.execute("SELECT id, slug, kind FROM sources WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if srow is None:
        raise LookupError(f"about_source not found: {ref}")
    if srow["kind"] == "manuscript":
        raise ManuscriptError(f"{srow['slug']} is a manuscript and cannot be used in proposal")
    return str(srow["id"])


def _canon_inclusion(ws: Workspace, target_id: str) -> str:
    conn = ws.db.conn
    head, sep, ref = target_id.partition(":")
    head_c, ref_c = head.strip(), ref.strip()
    rrow = conn.execute("SELECT id FROM reviews WHERE id = ? OR slug = ?", (head_c, head_c)).fetchone()
    rev_id = str(rrow["id"]) if rrow is not None else head_c
    if not sep:
        return rev_id
    srow = conn.execute("SELECT id FROM sources WHERE id = ? OR slug = ?", (ref_c, ref_c)).fetchone()
    src_id = str(srow["id"]) if srow is not None else ref_c
    return f"{rev_id}:{src_id}"


def _canon_viz(ws: Workspace, target_id: str) -> str:
    ref_c = target_id.strip()
    vrow = ws.db.conn.execute("SELECT id FROM visualizations WHERE id = ? OR slug = ?", (ref_c, ref_c)).fetchone()
    return str(vrow["id"]) if vrow is not None else ref_c


def _canon_cluster(ws: Workspace, target_id: str) -> str:
    head, sep, rest = target_id.partition(":")
    head_c = head.strip()
    crow = ws.db.conn.execute("SELECT id FROM clusters WHERE id = ? OR slug = ?", (head_c, head_c)).fetchone()
    cl_id = str(crow["id"]) if crow is not None else head_c
    return f"{cl_id}:{rest.strip()}" if sep else cl_id


def _canon_source_head(ws: Workspace, target_id: str) -> str:
    ref, sep, rest = target_id.partition(":")
    ref_c = ref.strip()
    srow = ws.db.conn.execute("SELECT id FROM sources WHERE id = ? OR slug = ?", (ref_c, ref_c)).fetchone()
    src_id = str(srow["id"]) if srow is not None else ref_c
    return f"{src_id}:{rest.strip()}" if sep else src_id


def _canonical_target_id(ws: Workspace, kind: str, target_type: str, target_id: str) -> str:
    """Canonicalize slug-based heads (sources, reviews, visualizations, clusters) to immutable IDs."""
    handler = _PROPOSAL_HANDLERS.get((kind, target_type))
    if handler is not None:
        return handler.canonicalize(ws, target_id) if handler.canonicalize is not None else target_id
    if kind == "inclusion" or target_type in ("inclusion", "review_inclusion"):
        return _canon_inclusion(ws, target_id)
    if target_type == "viz":
        return _canon_viz(ws, target_id)
    if target_type == "cluster" or kind == "cluster_label":
        return _canon_cluster(ws, target_id)
    if target_type in _SOURCE_TARGET_TYPES or kind == "refinement":
        return _canon_source_head(ws, target_id)
    return target_id


def _by_source_id(ws: Workspace, kind: str, target_type: str, target_id: str) -> str:
    return _canonical_target_id(ws, kind, target_type, target_id)


def _normalize_after(val: Any) -> Any:
    """Canonicalize a proposal `after` payload for duplicate/dismissal matching."""
    if isinstance(val, dict):
        return {k: _normalize_after(v) for k, v in sorted(val.items())}
    if isinstance(val, list):
        return [_normalize_after(v) for v in val]
    if isinstance(val, str):
        return val.strip()
    return val


def _is_manuscript_source_ref(conn: Any, ref: str) -> str | None:
    """Return manuscript slug if `ref` matches a manuscript source by id or slug, else None."""
    row = conn.execute(
        "SELECT slug FROM sources WHERE (id = ? OR slug = ?) AND kind = 'manuscript'",
        (ref, ref),
    ).fetchone()
    return str(row["slug"]) if row is not None else None


def _check_ms_source(conn: Any, kind: str, target_type: str, target_id: str) -> str | None:
    for cand in _source_target_candidates(kind, target_type, target_id):
        slug = _is_manuscript_source_ref(conn, cand)
        if slug is not None:
            return f"{slug} is a manuscript and cannot be used in proposal"
    return None


def _check_ms_inclusion(conn: Any, kind: str, target_type: str, target_id: str) -> str | None:
    if err := _check_ms_source(conn, kind, target_type, target_id):
        return err
    for cand in _source_target_candidates(kind, target_type, target_id):
        erow = conn.execute(
            "SELECT slug FROM reviews WHERE (id = ? OR slug = ?) AND kind != 'review'",
            (cand, cand),
        ).fetchone()
        if erow is not None:
            return f"{erow['slug']} is a manuscript evaluation and cannot be used in proposal"
    return None


def _find_manuscript_target_error(conn: Any, kind: str, target_type: str, target_id: str) -> str | None:
    """Return a ManuscriptError message if a proposal target references a manuscript source or evaluation."""
    handler = _PROPOSAL_HANDLERS.get((kind, target_type))
    if handler is not None:
        return handler.check_manuscript(conn, kind, target_type, target_id) if handler.check_manuscript is not None else None
    if kind == "inclusion" or target_type in ("inclusion", "review_inclusion"):
        return _check_ms_inclusion(conn, kind, target_type, target_id)
    if target_type in _SOURCE_TARGET_TYPES or kind == "refinement":
        return _check_ms_source(conn, kind, target_type, target_id)
    return None


def _find_cluster_group(groups: list[dict[str, Any]], gref: str) -> dict[str, Any] | None:
    found = find_cluster_group(groups, gref)
    return found[1] if found is not None else None


def _has_row(ws: Workspace, table: str, where: str, *args: str) -> bool:
    return ws.db.conn.execute(f"SELECT 1 FROM {table} WHERE {where}", args).fetchone() is not None


def _quote_snippet(ws: Workspace, quote_id: str | None) -> tuple[str, int | None]:
    if not quote_id or not isinstance(quote_id, str):
        return "", None
    q = ws.db.conn.execute("SELECT text, page FROM quotes WHERE id = ?", (quote_id,)).fetchone()
    if q is None:
        return "", None
    return str(q["text"] or ""), q["page"]


def _item_drop_dependents(ws: Workspace, item_id: str) -> dict[str, int]:
    rest_rows = ws.db.conn.execute(
        "SELECT DISTINCT i.id, i.kind FROM item_relations r JOIN items i ON i.id = r.src_item_id "
        "WHERE r.dst_item_id = ? AND i.retracted = 0 AND i.check_state != 'rejected'",
        (item_id,),
    ).fetchall()
    synths = sum(1 for r in rest_rows if r["kind"] == "synthesized")
    models = sum(1 for r in rest_rows if r["kind"] == "model")
    other_rest = len(rest_rows) - synths - models
    links = ws.db.conn.execute(
        "SELECT COUNT(*) FROM item_relations WHERE src_item_id = ? OR dst_item_id = ?",
        (item_id, item_id),
    ).fetchone()[0]
    comparisons = ws.db.conn.execute(
        "SELECT (SELECT COUNT(*) FROM compare_rows WHERE rq_id = ? OR item_id = ?) + "
        "(SELECT COUNT(*) FROM compare_evidence WHERE item_id = ?)",
        (item_id, item_id, item_id),
    ).fetchone()[0]
    return {
        "syntheses": synths,
        "models": models,
        "other_claims": other_rest,
        "links": links,
        "comparisons": comparisons,
    }


def _ms_filter(include_manuscripts: bool) -> str:
    return "" if include_manuscripts else " AND kind != 'manuscript'"


# ---------------------------------------------------------------------------
# Per-(kind, target_type) ProposalHandler implementations
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class ProposalHandler:
    allowed_keys: frozenset[str]
    validate: Callable[[str, dict[str, Any]], None]
    exists: Callable[[Workspace, dict[str, Any], str, dict[str, Any] | None], bool]
    enrich: Callable[[Workspace, dict[str, Any], str, Any, dict[str, Any], bool], dict[str, Any]]
    accept: Callable[[Workspace, Any, dict[str, Any], str, dict[str, Any], dict[str, Any] | None], None]
    canonicalize: Callable[[Workspace, str], str] | None = None
    check_manuscript: Callable[[Any, str, str, str], str | None] | None = None


def _default_enriched(row: dict[str, Any], before: Any, after: dict[str, Any], target_label: str, display: dict[str, Any]) -> dict[str, Any]:
    return {**row, "before": before, "after": after, "target_label": target_label, "display": display}


# --- (edit, item) ---

def _val_edit_item(_tid: str, after: dict[str, Any]) -> None:
    if not after:
        raise ValueError("item edit proposal requires at least one field in 'after'")
    if "statement" in after:
        stmt = after["statement"]
        if not isinstance(stmt, str) or not stmt.strip():
            raise ValueError("item edit proposal 'statement' must be a non-empty string")
    for k in _ITEM_STR_KEYS:
        if k in after and not isinstance(after[k], str):
            raise ValueError(f"item edit proposal {k!r} must be a string")
    for k in _ITEM_OPT_STR_KEYS:
        if k in after and after[k] is not None and not isinstance(after[k], str):
            raise ValueError(f"item edit proposal {k!r} must be a string or null")
    if "stance" in after:
        st = after["stance"]
        if st is not None and (not isinstance(st, str) or st not in STANCES):
            raise ValueError(f"item edit proposal 'stance' must be one of {', '.join(sorted(STANCES))} or null")
    if "model_type" in after:
        mt = after["model_type"]
        if not isinstance(mt, str) or mt not in MODEL_TYPES:
            raise ValueError("item edit proposal 'model_type' must be 'explanation', 'process', or ''")
    if "claim_type" in after:
        ct = after["claim_type"]
        if not isinstance(ct, str):
            raise ValueError("item edit proposal 'claim_type' must be a string")
        ct_clean = ct.strip().lower()
        if ct_clean and not CUSTOM_CLAIM_TYPE_SLUG_RE.fullmatch(ct_clean):
            raise ValueError("item edit proposal 'claim_type' must be a valid custom claim type slug or ''")
    if "synthesized" in after and not isinstance(after["synthesized"], bool):
        raise ValueError("item edit proposal 'synthesized' must be a boolean")
    if "grade" in after and after["grade"] is not None:
        if not isinstance(after["grade"], dict):
            raise ValueError("item edit proposal 'grade' must be an object or null")
        if after["grade"]:
            GradeAssessment.model_validate(after["grade"])
    if "quote_ids" in after and after["quote_ids"] is not None:
        qids = after["quote_ids"]
        if not isinstance(qids, list) or not all(isinstance(q, str) for q in qids):
            raise ValueError("item edit proposal 'quote_ids' must be a list of strings")


def _exists_item(ws: Workspace, _row: dict[str, Any], tid: str, _after: dict[str, Any] | None) -> bool:
    return _has_row(ws, "items", "id = ?", tid)


def _enrich_edit_item(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], _inc_ms: bool) -> dict[str, Any]:
    it = ws.db.conn.execute("SELECT * FROM items WHERE id = ?", (tid,)).fetchone()
    if it is None:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    stmt = str(it["statement"] or "")
    src_slug, src_title = "", ""
    if it["source_id"]:
        src = ws.db.conn.execute("SELECT slug, title FROM sources WHERE id = ?", (it["source_id"],)).fetchone()
        if src is not None:
            src_slug, src_title = str(src["slug"] or ""), str(src["title"] or src["slug"] or "")
    if before is None:
        cols: dict[str, Any] = {}
        for k in after:
            if k == "grade":
                cols["grade"] = json.loads(it["grade_json"]) if it["grade_json"] else None
            elif k == "quote_ids":
                cols["quote_ids"] = [
                    qr["quote_id"]
                    for qr in ws.db.conn.execute(
                        "SELECT quote_id FROM item_quotes WHERE item_id = ? ORDER BY position",
                        (tid,),
                    ).fetchall()
                ]
            elif k == "synthesized":
                cols["synthesized"] = bool(it["synthesized"] or it["kind"] == "synthesized")
            elif k in it.keys():
                cols[k] = it[k]
        before = cols or {"statement": stmt}
    return _default_enriched(row, before, after, stmt or tid, {
        "mode": "edit_item",
        "item_id": tid,
        "item_kind": it["kind"],
        "statement": stmt,
        "source_slug": src_slug,
        "source_title": src_title,
    })


def _accept_edit_item(ws: Workspace, tx: Any, _row: dict[str, Any], tid: str, after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    edit_fields = dict(after)
    if "about_source_id" in edit_fields:
        edit_fields["about_source_id"] = _resolve_about_source_id(tx.conn, edit_fields["about_source_id"])
    qids = edit_fields.pop("quote_ids", None)
    update_item(ws, tid, edit_fields, quote_ids=qids, actor="human")


# --- (drop, item) ---

def _val_drop(_tid: str, after: dict[str, Any]) -> None:
    if "action" in after and after["action"] is not None and not isinstance(after["action"], str):
        raise ValueError("drop proposal 'action' must be a string")


def _enrich_drop_item(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], _inc_ms: bool) -> dict[str, Any]:
    it = ws.db.conn.execute("SELECT * FROM items WHERE id = ?", (tid,)).fetchone()
    if it is None:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    stmt = str(it["statement"] or "")
    src_slug, src_title = "", ""
    if it["source_id"]:
        src = ws.db.conn.execute("SELECT slug, title FROM sources WHERE id = ?", (it["source_id"],)).fetchone()
        if src is not None:
            src_slug, src_title = str(src["slug"] or ""), str(src["title"] or src["slug"] or "")
    return _default_enriched(row, {"statement": stmt, "kind": it["kind"], "owner": it["owner"]}, after, stmt or tid, {
        "mode": "drop",
        "entity": "item",
        "item_id": tid,
        "item_kind": it["kind"],
        "owner": it["owner"],
        "statement": stmt,
        "source_slug": src_slug,
        "source_title": src_title,
        "dependents": _item_drop_dependents(ws, tid),
    })


def _accept_drop_item(ws: Workspace, _tx: Any, row: dict[str, Any], tid: str, _after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    drop_item(ws, tid, actor="human", _exclude_proposal_id=str(row["id"]))


# --- (link, item) ---

def _val_link_item(tid: str, after: dict[str, Any]) -> None:
    rel = after.get("rel")
    if not isinstance(rel, str) or rel.strip() not in _VALID_RELATIONS:
        raise ValueError(f"link proposal 'rel' must be one of {', '.join(sorted(_VALID_RELATIONS))}")
    dst = after.get("dst_item_id")
    if not isinstance(dst, str) or not dst.strip():
        raise ValueError("link proposal requires non-empty string 'dst_item_id'")
    src = after.get("src_item_id")
    if src is not None:
        if not isinstance(src, str) or not src.strip():
            raise ValueError("link proposal 'src_item_id' must be a non-empty string")
        if src.strip() != str(tid).strip():
            raise ValueError("link proposal 'src_item_id' must match target_id")
    action = after.get("action")
    if action is not None and action not in ("link", "unlink"):
        raise ValueError("link proposal 'action' must be 'link' or 'unlink'")


def _exists_link_item(ws: Workspace, _row: dict[str, Any], tid: str, after: dict[str, Any] | None) -> bool:
    if after is None:
        return True
    src_ref = after.get("src_item_id") or tid
    dst_ref = after.get("dst_item_id") or ""
    if not isinstance(src_ref, str) or not isinstance(dst_ref, str):
        return True
    return _has_row(ws, "items", "id = ?", src_ref) and _has_row(ws, "items", "id = ?", dst_ref)


def _enrich_link_item(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], _inc_ms: bool) -> dict[str, Any]:
    src_id = str(after.get("src_item_id") or tid).strip()
    dst_id = str(after.get("dst_item_id") or "").strip()
    rel = str(after.get("rel") or "").strip()
    action = "unlink" if after.get("action") == "unlink" else "link"
    verb = _REL_VERBS.get(rel, rel)
    src_it = ws.db.conn.execute("SELECT id, kind, statement FROM items WHERE id = ?", (src_id,)).fetchone()
    dst_it = ws.db.conn.execute("SELECT id, kind, statement FROM items WHERE id = ?", (dst_id,)).fetchone()
    src_stmt = str(src_it["statement"] or src_id) if src_it is not None else src_id
    dst_stmt = str(dst_it["statement"] or dst_id) if dst_it is not None else dst_id
    exists = ws.db.conn.execute(
        "SELECT 1 FROM item_relations WHERE src_item_id = ? AND rel = ? AND dst_item_id = ?",
        (src_id, rel, dst_id),
    ).fetchone()
    if before is None:
        before = {"linked": bool(exists), "rel": rel}
    return _default_enriched(row, before, after, f"{src_stmt} {verb} {dst_stmt}".strip(), {
        "mode": "link",
        "action": action,
        "rel": rel,
        "verb": verb,
        "subject_id": src_id,
        "subject_text": src_stmt,
        "object_id": dst_id,
        "object_text": dst_stmt,
        "currently_linked": bool(exists),
    })


def _accept_link_item(ws: Workspace, _tx: Any, _row: dict[str, Any], tid: str, after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    src_item_id = str(after.get("src_item_id") or tid).strip()
    rel = str(after["rel"]).strip()
    dst_item_id = str(after["dst_item_id"]).strip()
    if after.get("action") == "unlink":
        unlink_items(ws, src_item_id, rel, dst_item_id, actor="human")
    else:
        link_items(ws, src_item_id, rel, dst_item_id, actor="human")


# --- (edit, profile) ---

def _val_edit_profile(tid: str, after: dict[str, Any]) -> None:
    _, field = _require_compound_tid(tid, "source_id:field")
    if field not in PROFILE_FIELDS:
        raise ValueError(f"unknown profile field {field!r}; expected one of {', '.join(PROFILE_FIELDS)}")
    if "value" not in after or not isinstance(after["value"], str):
        raise ValueError("profile proposal requires string 'value' in 'after'")
    if "quote_id" in after and after["quote_id"] is not None and not isinstance(after["quote_id"], str):
        raise ValueError("profile proposal 'quote_id' must be a string or null")


def _exists_source_head(ws: Workspace, _row: dict[str, Any], tid: str, _after: dict[str, Any] | None) -> bool:
    head, _, _ = tid.partition(":")
    return _has_row(ws, "sources", "? IN (id, slug)", head)


def _enrich_edit_profile(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], inc_ms: bool) -> dict[str, Any]:
    if ":" not in tid:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    src_id, field = tid.split(":", 1)
    src = ws.db.conn.execute(
        f"SELECT id, slug, title FROM sources WHERE (id = ? OR slug = ?){_ms_filter(inc_ms)}",
        (src_id, src_id),
    ).fetchone()
    if src is None:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    src_title = str(src["title"] or src["slug"])
    if before is None:
        pf = ws.db.conn.execute(
            "SELECT value, quote_id FROM source_profile_fields WHERE source_id = ? AND field = ?",
            (src["id"], field),
        ).fetchone()
        before = {"value": pf["value"], "quote_id": pf["quote_id"]} if pf else {"value": ""}
    qtext, qpage = _quote_snippet(ws, after.get("quote_id"))
    return _default_enriched(row, before, after, f"{src_title} · {field}", {
        "mode": "profile",
        "source_slug": src["slug"],
        "source_title": src_title,
        "field": field,
        "before_value": str(before.get("value") or "") if isinstance(before, dict) else "",
        "after_value": str(after.get("value") or ""),
        "quote_id": after.get("quote_id"),
        "quote_text": qtext,
        "quote_page": qpage,
    })


def _accept_edit_profile(ws: Workspace, tx: Any, _row: dict[str, Any], tid: str, after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    if ":" not in tid:
        raise ValueError(f"profile proposal target_id must be 'source_id:field', got {tid!r}")
    src_id, field = tid.split(":", 1)
    if "quote_id" in after:
        qid = after["quote_id"]
    else:
        srow = tx.conn.execute("SELECT id FROM sources WHERE id = ? OR slug = ?", (src_id, src_id)).fetchone()
        pf = tx.fetch_one("source_profile_fields", {"source_id": srow["id"], "field": field}) if srow is not None else None
        qid = pf["quote_id"] if pf is not None else None
    set_profile_field(ws, src_id, field, after["value"], quote_id=qid, actor="human")


# --- (edit, card) ---

def _val_edit_card(_tid: str, after: dict[str, Any]) -> None:
    if not after:
        raise ValueError("card edit proposal requires at least one field in 'after'")
    if "summary" in after and not isinstance(after["summary"], str):
        raise ValueError("card edit proposal 'summary' must be a string")
    if "main_result" in after and after["main_result"] is not None and not isinstance(after["main_result"], str):
        raise ValueError("card edit proposal 'main_result' must be a string or null")
    if "read_mode" in after and (not isinstance(after["read_mode"], str) or after["read_mode"] not in ("card", "full")):
        raise ValueError(f"card edit proposal invalid 'read_mode': {after['read_mode']!r}")
    for lf in ("touches_collections", "touches_questions"):
        if lf in after and (not isinstance(after[lf], list) or not all(isinstance(x, str) for x in after[lf])):
            raise ValueError(f"card edit proposal {lf!r} must be a list of strings")


def _enrich_edit_card(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], inc_ms: bool) -> dict[str, Any]:
    src = ws.db.conn.execute(
        f"SELECT id, slug, title, card_json FROM sources WHERE (id = ? OR slug = ?){_ms_filter(inc_ms)}",
        (tid, tid),
    ).fetchone()
    if src is None:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    src_title = str(src["title"] or src["slug"])
    if before is None:
        before = json.loads(src["card_json"]) if src["card_json"] else {}
    return _default_enriched(row, before, after, f"{src_title} · card", {
        "mode": "card",
        "source_slug": src["slug"],
        "source_title": src_title,
    })


def _accept_edit_card(ws: Workspace, tx: Any, _row: dict[str, Any], tid: str, after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    srow = tx.conn.execute("SELECT card_json FROM sources WHERE id = ? OR slug = ?", (tid, tid)).fetchone()
    if srow is None:
        raise LookupError(f"source not found: {tid}")
    existing_card: dict[str, Any] = {}
    if srow["card_json"]:
        try:
            parsed_card = json.loads(srow["card_json"])
            if isinstance(parsed_card, dict):
                existing_card = parsed_card
        except Exception:
            existing_card = {}
    set_card(ws, tid, {**existing_card, **after}, actor="human")


# --- (edit, collections) ---

def _val_edit_collections(_tid: str, after: dict[str, Any]) -> None:
    add_list = _validate_str_or_str_list(after.get("add"), "collections proposal 'add'")
    rem_list = _validate_str_or_str_list(after.get("remove"), "collections proposal 'remove'")
    if not add_list and not rem_list:
        raise ValueError("a collections proposal needs `add` or `remove`: lists of collection names")
    if "reasons" in after and after["reasons"] is not None:
        if not isinstance(after["reasons"], dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in after["reasons"].items()
        ):
            raise ValueError("collections proposal 'reasons' must be an object mapping collection names to strings")


def _enrich_edit_collections(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], inc_ms: bool) -> dict[str, Any]:
    src = ws.db.conn.execute(
        f"SELECT id, slug, title, year, venue FROM sources WHERE (id = ? OR slug = ?){_ms_filter(inc_ms)}",
        (tid, tid),
    ).fetchone()
    if src is None:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    target_label = f"{src['title'] or src['slug']} · collections"
    cols = [
        r["name"]
        for r in ws.db.conn.execute(
            "SELECT c.name FROM source_collections sc JOIN collections c ON c.id = sc.collection_id WHERE sc.source_id = ? ORDER BY c.name",
            (src["id"],),
        ).fetchall()
    ]
    if before is None:
        before = {"collections": cols}
    col_meta = {c["name"]: c for c in list_collections(ws)}
    reasons_map = after.get("reasons") if isinstance(after.get("reasons"), dict) else {}
    add_items = _validate_str_or_str_list(after.get("add"), "add")
    rem_items = _validate_str_or_str_list(after.get("remove"), "remove")
    suggestions = [
        {
            "id": col_meta.get(cname, {}).get("id", ""),
            "name": cname,
            "path": col_meta.get(cname, {}).get("path", cname),
            "description": col_meta.get(cname, {}).get("description", ""),
            "reason": str(reasons_map.get(cname) or ""),
        }
        for cname in add_items
    ]
    removals = [
        {
            "id": col_meta.get(cname, {}).get("id", ""),
            "name": cname,
            "path": col_meta.get(cname, {}).get("path", cname),
        }
        for cname in rem_items
    ]
    return {
        **row,
        "before": before,
        "after": after,
        "target_label": target_label,
        "source_id": src["id"],
        "source_slug": src["slug"],
        "source_title": src["title"],
        "source_year": src["year"],
        "source_venue": src["venue"],
        "current_collections": cols,
        "suggestions": suggestions,
        "removals": removals,
        "display": {
            "mode": "collections",
            "source_slug": src["slug"],
            "source_title": src["title"] or src["slug"],
            "add": suggestions,
            "remove": removals,
        },
    }


def _accept_edit_collections(ws: Workspace, _tx: Any, row: dict[str, Any], tid: str, after: dict[str, Any], overrides: dict[str, Any] | None) -> None:
    selected_add = None
    if isinstance(overrides, dict):
        raw_sel = overrides.get("collections") if "collections" in overrides else overrides.get("add")
        if raw_sel is not None:
            selected_add = _validate_str_or_str_list(raw_sel, "collections override")
    add_list = selected_add if selected_add is not None else _validate_str_or_str_list(after.get("add"), "collections proposal 'add'")
    rem_list = _validate_str_or_str_list(after.get("remove"), "collections proposal 'remove'")
    reasons_map = after.get("reasons") if isinstance(after.get("reasons"), dict) else {}
    fallback_reason = str(row["reason"] or "").strip() if len(add_list) == 1 else ""
    for name in add_list:
        rtxt = str(reasons_map.get(name) or "").strip() or fallback_reason
        add_to_collection(ws, tid, name, reason=rtxt if rtxt else None, actor="human")
    for name in rem_list:
        remove_from_collection(ws, tid, name, actor="human")


# --- (edit|drop, code_node) ---

def _val_edit_code_node(_tid: str, after: dict[str, Any]) -> None:
    if not after:
        raise ValueError("code_node edit proposal requires at least one field in 'after'")
    for k in ("name", "label"):
        if k in after and (not isinstance(after[k], str) or not after[k].strip()):
            raise ValueError(f"code_node proposal {k!r} must be a non-empty string")
    for k in ("definition", "color"):
        if k in after and not isinstance(after[k], str):
            raise ValueError(f"code_node proposal {k!r} must be a string")
    if "parent_id" in after and after["parent_id"] is not None and not isinstance(after["parent_id"], str):
        raise ValueError("code_node proposal 'parent_id' must be a string or null")


def _exists_code_node(ws: Workspace, _row: dict[str, Any], tid: str, _after: dict[str, Any] | None) -> bool:
    return _has_row(ws, "code_nodes", "id = ?", tid)


def _enrich_code_node(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], _inc_ms: bool) -> dict[str, Any]:
    cn = ws.db.conn.execute("SELECT id, name, definition, color, parent_id, codebook_id FROM code_nodes WHERE id = ?", (tid,)).fetchone()
    if cn is None:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    cb = ws.db.conn.execute("SELECT slug, title FROM codebooks WHERE id = ?", (cn["codebook_id"],)).fetchone()
    cb_slug = str(cb["slug"]) if cb else str(cn["codebook_id"])
    cb_title = str(cb["title"] or cb["slug"]) if cb else str(cn["codebook_id"])
    if before is None:
        before = {"name": cn["name"], "definition": cn["definition"], "color": cn["color"], "parent_id": cn["parent_id"]}
    if row["kind"] == "drop":
        assign_cnt = ws.db.conn.execute("SELECT COUNT(*) FROM code_assignments WHERE code_id = ?", (tid,)).fetchone()[0]
        child_cnt = ws.db.conn.execute("SELECT COUNT(*) FROM code_nodes WHERE parent_id = ?", (tid,)).fetchone()[0]
        display = {
            "mode": "drop",
            "entity": "code_node",
            "code_id": tid,
            "name": cn["name"],
            "codebook_slug": cb_slug,
            "codebook_title": cb_title,
            "dependents": {"assignments": assign_cnt, "children": child_cnt},
        }
    else:
        display = {
            "mode": "code_node",
            "codebook_slug": cb_slug,
            "codebook_title": cb_title,
            "name": cn["name"],
        }
    return _default_enriched(row, before, after, f"{cb_title} · {cn['name']}", display)


def _accept_edit_code_node(ws: Workspace, _tx: Any, _row: dict[str, Any], tid: str, after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    kw: dict[str, Any] = {}
    if "name" in after or "label" in after:
        kw["name"] = after["name"] if "name" in after else after["label"]
    if "definition" in after:
        kw["definition"] = after["definition"]
    if "color" in after:
        kw["color"] = after["color"]
    if "parent_id" in after:
        kw["parent_id"] = after["parent_id"]
    update_code_node(ws, tid, actor="human", **kw)


def _accept_drop_code_node(ws: Workspace, _tx: Any, _row: dict[str, Any], tid: str, _after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    delete_code_node(ws, tid, actor="human")


# --- (edit|drop, code_assignment) ---

def _val_edit_code_assignment(tid: str, after: dict[str, Any]) -> None:
    _require_compound_tid(tid, "code_id:quote_id")
    if not after:
        raise ValueError("code_assignment edit proposal requires at least one field in 'after'")
    if "code_id" in after and after["code_id"] is not None and not isinstance(after["code_id"], str):
        raise ValueError("code_assignment proposal 'code_id' must be a string")
    if "note" in after and after["note"] is not None and not isinstance(after["note"], str):
        raise ValueError("code_assignment proposal 'note' must be a string")


def _val_drop_code_assignment(tid: str, after: dict[str, Any]) -> None:
    _require_compound_tid(tid, "code_id:quote_id")
    _val_drop(tid, after)


def _exists_code_assignment(ws: Workspace, row: dict[str, Any], tid: str, after: dict[str, Any] | None) -> bool:
    head, _, rest = tid.partition(":")
    if not _has_row(ws, "code_assignments", "code_id = ? AND quote_id = ?", head, rest):
        return False
    if row["kind"] == "edit" and after is not None and isinstance(after.get("code_id"), str) and after["code_id"].strip():
        return _has_row(ws, "code_nodes", "id = ?", after["code_id"].strip())
    return True


def _enrich_code_assignment(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], _inc_ms: bool) -> dict[str, Any]:
    if ":" not in tid:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    cid, qid = tid.split(":", 1)
    ca = ws.db.conn.execute("SELECT code_id, quote_id, note FROM code_assignments WHERE code_id = ? AND quote_id = ?", (cid, qid)).fetchone()
    cn = ws.db.conn.execute("SELECT name, codebook_id FROM code_nodes WHERE id = ?", (cid,)).fetchone()
    q = ws.db.conn.execute("SELECT text, page, source_id FROM quotes WHERE id = ?", (qid,)).fetchone()
    src = ws.db.conn.execute("SELECT slug, title FROM sources WHERE id = ?", (q["source_id"],)).fetchone() if q else None
    old_name = str(cn["name"]) if cn else cid
    src_slug = str(src["slug"]) if src else ""
    src_title = str(src["title"] or src["slug"]) if src else ""
    qtext = str(q["text"] or "") if q else ""
    if before is None:
        before = {"code_id": cid, "quote_id": qid, "note": ca["note"] if ca else ""}
    if row["kind"] == "drop":
        display = {
            "mode": "drop",
            "entity": "code_assignment",
            "code_id": cid,
            "code_name": old_name,
            "quote_id": qid,
            "quote_text": qtext,
            "source_slug": src_slug,
            "source_title": src_title,
        }
    else:
        to_code = str(after.get("code_id") or cid)
        to_cn = ws.db.conn.execute("SELECT name FROM code_nodes WHERE id = ?", (to_code,)).fetchone()
        display = {
            "mode": "code_assignment",
            "from_code_id": cid,
            "from_code_name": old_name,
            "to_code_id": to_code,
            "to_code_name": str(to_cn["name"]) if to_cn else to_code,
            "quote_id": qid,
            "quote_text": qtext,
            "source_slug": src_slug,
            "source_title": src_title,
            "before_note": str(ca["note"] or "") if ca else "",
            "after_note": str(after["note"]) if isinstance(after.get("note"), str) else None,
        }
    return _default_enriched(row, before, after, f"{old_name} · {src_title or qid}", display)


def _accept_edit_code_assignment(ws: Workspace, _tx: Any, _row: dict[str, Any], tid: str, after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    if ":" not in tid:
        raise ValueError(f"code_assignment target_id must be 'code_id:quote_id', got {tid!r}")
    cid, qid = tid.split(":", 1)
    to_code = str(after.get("code_id") or cid)
    move_assignment(ws, cid, qid, to_code, note=after.get("note"), actor="human")


def _accept_drop_code_assignment(ws: Workspace, _tx: Any, _row: dict[str, Any], tid: str, _after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    if ":" not in tid:
        raise ValueError(f"code_assignment target_id must be 'code_id:quote_id', got {tid!r}")
    cid, qid = tid.split(":", 1)
    unassign_code(ws, cid, qid, actor="human")


# --- (edit, compare_cell) ---

def _val_edit_compare_cell(tid: str, after: dict[str, Any]) -> None:
    _require_compound_tid(tid, "row_id:column_id")
    _validate_compare_cell_after(after)


def _exists_compare_cell(ws: Workspace, _row: dict[str, Any], tid: str, _after: dict[str, Any] | None) -> bool:
    head, _, rest = tid.partition(":")
    return _has_row(ws, "compare_rows", "id = ? AND removed = 0", head) and _has_row(ws, "compare_columns", "id = ? AND removed = 0", rest)


def _enrich_compare_cell(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], _inc_ms: bool) -> dict[str, Any]:
    cell = describe_cell(ws, tid, after)
    if cell:
        target_label, before, after = cell
        return _default_enriched(row, before, after, target_label, {"mode": "compare_cell"})
    return _default_enriched(row, before, after, tid, {"mode": "diff"})


def _accept_compare_cell(ws: Workspace, _tx: Any, _row: dict[str, Any], tid: str, after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    row_id, _, column_id = tid.partition(":")
    set_cell(ws, row_id, column_id, str(after["value"]), note=str(after.get("note") or ""), evidence=after.get("evidence") or [])


# --- (edit, viz) ---

def _val_edit_viz(_tid: str, after: dict[str, Any]) -> None:
    has_spec = "spec" in after and after["spec"] is not None
    has_patch = "patch" in after and after["patch"] is not None
    raw_title = after.get("title")
    if raw_title is not None:
        if not isinstance(raw_title, str) or not viz_spec.safe_str(raw_title, "title", limit=200):
            raise ValueError("viz edit proposal 'title' must be a non-empty string")
    if not (has_spec or has_patch or raw_title is not None):
        raise ValueError("viz edit proposal requires 'spec', 'patch', or non-empty 'title'")
    if has_spec:
        viz_spec.normalize_spec(after["spec"])
    if has_patch and not isinstance(after["patch"], dict):
        raise ValueError("viz edit proposal 'patch' must be a JSON object")
    for sfield in ("prompt", "summary"):
        if sfield in after and after[sfield] is not None and not isinstance(after[sfield], str):
            raise ValueError(f"viz edit proposal {sfield!r} must be a string")
    if "manuscript_ids" in after and after["manuscript_ids"] is not None:
        mids = after["manuscript_ids"]
        if not isinstance(mids, list) or not all(isinstance(m, str) and m.strip() for m in mids):
            raise ValueError("viz edit proposal 'manuscript_ids' must be a list of non-empty strings")


def _merged_grading_viz_scope_json(conn: Any, vrow: Any, after: dict[str, Any]) -> str:
    raw_scope = str(vrow["scope_json"] or "{}")
    if (vrow["scope"] or "research") != "grading" or vrow["source_id"]:
        return raw_scope
    mids = after.get("manuscript_ids")
    if not isinstance(mids, list) or not mids:
        return raw_scope
    try:
        sc = json.loads(raw_scope)
        if not isinstance(sc, dict):
            sc = {}
    except ValueError:
        sc = {}
    merged = [str(m) for m in (sc.get("manuscript_ids") or []) if isinstance(m, str) and m.strip()]
    for raw_mid in mids:
        srow = conn.execute("SELECT id, kind, parent_source_id FROM sources WHERE id = ?", (str(raw_mid).strip(),)).fetchone()
        if srow is not None and srow["kind"] == "manuscript":
            root_mid = str(srow["parent_source_id"] or srow["id"])
            if root_mid not in merged:
                merged.append(root_mid)
    return dump_json({**sc, "manuscript_ids": merged})


def _exists_viz(ws: Workspace, _row: dict[str, Any], tid: str, _after: dict[str, Any] | None) -> bool:
    return _has_row(ws, "visualizations", "slug = ? OR id = ?", tid, tid)


def _enrich_edit_viz(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], _inc_ms: bool) -> dict[str, Any]:
    vrow = ws.db.conn.execute("SELECT * FROM visualizations WHERE slug = ? OR id = ?", (tid, tid)).fetchone()
    if vrow is None:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    old_spec, new_spec, new_title, _ = _resolve_viz_after(vrow, after, fallback_on_error=True)
    if before is None:
        before = {"title": vrow["title"], "kind": old_spec.get("kind")}
    diff_text = str(after.get("summary") or "").strip() or viz_diff_summary(
        old_spec, new_spec, old_title=str(vrow["title"] or ""), new_title=new_title,
    )
    return _default_enriched(row, before, after, f"{vrow['title']} ({vrow['slug']})", {
        "mode": "viz",
        "viz_slug": str(vrow["slug"]),
        "viz_title": str(vrow["title"]),
        "new_title": new_title,
        "kind": str(new_spec.get("kind") or ""),
        "summary": diff_text,
    })


def _accept_edit_viz(_ws: Workspace, tx: Any, _row: dict[str, Any], tid: str, after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    vrow = tx.conn.execute("SELECT * FROM visualizations WHERE slug = ? OR id = ?", (tid, tid)).fetchone()
    if vrow is None:
        raise LookupError(f"visualization not found: {tid}")
    _, final_spec, new_title, new_prompt = _resolve_viz_after(vrow, after)
    ts = now_iso()
    next_scope_json = _merged_grading_viz_scope_json(tx.conn, vrow, after)
    tx.update_row(
        "visualizations",
        {"id": vrow["id"]},
        {"title": new_title, "prompt": new_prompt, "scope_json": next_scope_json, "spec_json": dump_json(final_spec), "updated_at": ts},
    )
    promote_record_to_human(tx, "visualizations", {"id": vrow["id"]}, ts=ts)


# --- (inclusion, review_inclusion | inclusion) ---

def _val_inclusion(tid: str, after: dict[str, Any]) -> None:
    _require_compound_tid(tid, "review_id:source_id")
    decision = after.get("decision")
    if not isinstance(decision, str) or decision.strip() not in _VALID_INCLUSIONS:
        raise ValueError("inclusion decision must be include, exclude, or maybe")
    if "reason" in after and after["reason"] is not None and not isinstance(after["reason"], str):
        raise ValueError("inclusion proposal 'reason' must be a string")


def _exists_inclusion(ws: Workspace, _row: dict[str, Any], tid: str, _after: dict[str, Any] | None) -> bool:
    head, _, rest = tid.partition(":")
    return _has_row(ws, "reviews", "? IN (id, slug) AND kind = 'review'", head) and _has_row(ws, "sources", "? IN (id, slug)", rest)


def _enrich_inclusion(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], inc_ms: bool) -> dict[str, Any]:
    if ":" not in tid:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    rev_id, src_id = tid.split(":", 1)
    rev = ws.db.conn.execute("SELECT id, slug, title FROM reviews WHERE id = ? OR slug = ?", (rev_id, rev_id)).fetchone()
    src = ws.db.conn.execute(
        f"SELECT id, slug, title FROM sources WHERE (id = ? OR slug = ?){_ms_filter(inc_ms)}",
        (src_id, src_id),
    ).fetchone()
    if not (rev and src):
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    rev_title = str(rev["title"] or rev["slug"])
    src_title = str(src["title"] or src["slug"])
    if before is None:
        inc = ws.db.conn.execute(
            "SELECT decision, reason FROM review_inclusions WHERE review_id = ? AND source_id = ?",
            (rev["id"], src["id"]),
        ).fetchone()
        before = {"decision": inc["decision"], "reason": inc["reason"]} if inc else {"decision": "undecided"}
    return _default_enriched(row, before, after, f"{rev_title} · {src_title}", {
        "mode": "inclusion",
        "review_id": rev["id"],
        "review_slug": rev["slug"],
        "review_title": rev_title,
        "source_id": src["id"],
        "source_slug": src["slug"],
        "source_title": src_title,
        "decision": str(after.get("decision") or ""),
        "before_decision": str(before.get("decision") or "undecided") if isinstance(before, dict) else "undecided",
        "reason": str(after.get("reason") or row.get("reason") or ""),
    })


def _accept_inclusion(_ws: Workspace, tx: Any, row: dict[str, Any], tid: str, after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    if ":" not in tid:
        raise ValueError(f"inclusion proposal target_id must be 'review_id:source_id', got {tid!r}")
    raw_rev_id, raw_src_id = tid.split(":", 1)
    decision = str(after["decision"]).strip()
    rev_row = tx.conn.execute("SELECT id, slug, kind FROM reviews WHERE id = ? OR slug = ?", (raw_rev_id, raw_rev_id)).fetchone()
    if rev_row is None:
        raise LookupError(f"review not found: {raw_rev_id}")
    if rev_row["kind"] != "review":
        raise ValueError(f"{rev_row['slug']} is a manuscript evaluation, not a literature review")
    src_row = tx.conn.execute("SELECT id FROM sources WHERE id = ? OR slug = ?", (raw_src_id, raw_src_id)).fetchone()
    if src_row is None:
        raise LookupError(f"source not found: {raw_src_id}")
    rev_id, src_id = rev_row["id"], src_row["id"]
    require_non_manuscript(tx.conn, src_id, what="review inclusion")
    inc_reason = str(after.get("reason") or row["reason"] or "").strip()
    upsert_review_inclusion(
        tx,
        rev_id,
        src_id,
        decision,
        reason=inc_reason,
        actor="human",
        origin_actor=row["origin_actor"],
        model=row["origin_model"],
        entity_label=f"inclusion {rev_row['slug']}:{raw_src_id}",
        ts=now_iso(),
    )


# --- (refinement, source_block | source) ---

def _val_refinement(tid: str, after: dict[str, Any]) -> None:
    has_block = any(k in after for k in _REFINEMENT_BLOCK_KEYS)
    has_meta = any(k in after for k in _REFINEMENT_META_KEYS)
    if not has_block and not has_meta:
        raise ValueError(f"a refinement needs one of: {', '.join(sorted(_REFINEMENT_TEXT_KEYS | _REFINEMENT_META_KEYS))}")
    if has_block and has_meta:
        raise ValueError("cannot mix text-block refinement and metadata refinement in one proposal")
    if has_block:
        if not any(isinstance(after.get(k), str) for k in _REFINEMENT_TEXT_KEYS):
            raise ValueError("text refinement requires string 'new_text', 'after', or 'text'")
        if "speaker" in after and after["speaker"] is not None and not isinstance(after["speaker"], str):
            raise ValueError("text refinement 'speaker' must be a string")
        if "block_id" in after and after["block_id"] is not None:
            if not isinstance(after["block_id"], str) or not after["block_id"].strip():
                raise ValueError("text refinement 'block_id' must be a non-empty string")
            if ":" in tid and after["block_id"].strip() != tid.split(":", 1)[1].strip():
                raise ValueError("text refinement 'block_id' must match target_id")
        src_part, blk_part, _ = _parse_refinement_target(str(tid), after)
        if not src_part or not blk_part:
            raise ValueError("text refinement requires target_id '<source_id>:<block_id>' or 'block_id'")
    else:
        _extract_refinement_meta(after)


def _exists_refinement(ws: Workspace, _row: dict[str, Any], tid: str, after: dict[str, Any] | None) -> bool:
    head, _, _ = tid.partition(":")
    srow = ws.db.conn.execute("SELECT id FROM sources WHERE ? IN (id, slug)", (head,)).fetchone()
    if srow is None:
        return False
    if after is None:
        return True
    _, block_id, _ = _parse_refinement_target(tid, after)
    if block_id:
        return _has_row(ws, "source_blocks", "source_id = ? AND block_id = ?", srow["id"], block_id)
    return True


def _enrich_refinement(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], inc_ms: bool) -> dict[str, Any]:
    src_id, block_id, new_text = _parse_refinement_target(tid, after)
    src = ws.db.conn.execute(
        f"SELECT * FROM sources WHERE (id = ? OR slug = ?){_ms_filter(inc_ms)}",
        (src_id, src_id),
    ).fetchone()
    if src is None:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    src_title = str(src["title"] or src["slug"])
    target_label = f"{src_title} · {block_id}" if block_id else src_title
    if block_id and new_text is not None:
        blk = ws.db.conn.execute(
            "SELECT text, speaker FROM source_blocks WHERE source_id = ? AND block_id = ?",
            (src["id"], block_id),
        ).fetchone()
        old_text = str(blk["text"] or "") if blk is not None else ""
        old_speaker = str(blk["speaker"] or "") if blk is not None else ""
        if before is None:
            before = {"text": old_text}
            if "speaker" in after:
                before["speaker"] = old_speaker
        return _default_enriched(row, before, after, target_label, {
            "mode": "refinement_block",
            "source_slug": src["slug"],
            "source_title": src_title,
            "block_id": block_id,
            "before_text": old_text,
            "after_text": new_text,
            "before_speaker": old_speaker,
            "after_speaker": str(after["speaker"]) if isinstance(after.get("speaker"), str) else None,
        })
    if before is None:
        meta_map = {
            "title": src["title"],
            "authors": json.loads(src["authors_json"] or "[]"),
            "year": src["year"],
            "venue": src["venue"],
            "doi": src["doi"],
        }
        before = {k: meta_map[k] for k in after if k in meta_map}
    return _default_enriched(row, before, after, target_label, {
        "mode": "refinement_meta",
        "source_slug": src["slug"],
        "source_title": src_title,
    })


def _accept_refinement(_ws: Workspace, tx: Any, _row: dict[str, Any], tid: str, after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    ts = now_iso()
    src_id, block_id, new_text = _parse_refinement_target(tid, after)
    src_row = tx.conn.execute("SELECT * FROM sources WHERE id = ? OR slug = ?", (src_id, src_id)).fetchone()
    if src_row is None:
        raise LookupError(f"source not found for refinement: {tid}")
    sid = src_row["id"]
    require_non_manuscript(tx.conn, sid, what="refinement")
    if block_id and new_text is not None:
        blk = tx.conn.execute("SELECT * FROM source_blocks WHERE source_id = ? AND block_id = ?", (sid, block_id)).fetchone()
        if blk is None:
            raise LookupError(f"source block not found: {sid}:{block_id}")
        blk_updates: dict[str, Any] = {"text": new_text}
        if isinstance(after.get("speaker"), str):
            blk_updates["speaker"] = after["speaker"].strip()
        updated_blk = tx.update_row("source_blocks", {"source_id": sid, "block_id": block_id}, blk_updates)
        is_transcript = src_row["kind"] == "transcript"
        index_block(tx, sid, str(src_row["title"] or ""), str(src_row["kind"] or ""), updated_blk)
        old_fold = grounding.fold(blk["text"], lines=is_transcript)
        new_fold = grounding.fold(new_text, lines=is_transcript)
        qrows = tx.conn.execute("SELECT id, text, block_id, check_state FROM quotes WHERE source_id = ?", (sid,)).fetchall()
        affected_qids: list[str] = []
        for qr in qrows:
            q_fold = grounding.fold(qr["text"], lines=is_transcript)
            if qr["block_id"] == block_id or (q_fold and q_fold in old_fold and q_fold not in new_fold):
                affected_qids.append(qr["id"])
                if qr["check_state"] == "checked":
                    tx.update_row("quotes", {"id": qr["id"]}, {"check_state": "expired", "updated_at": ts})
        if affected_qids:
            affected_item_ids: list[str] = []
            for ir in tx.conn.execute(
                f"SELECT DISTINCT i.id, i.check_state FROM item_quotes iq JOIN items i ON i.id = iq.item_id "
                f"WHERE iq.quote_id IN ({JSON_EACH_SQL})",
                (json_id_array(affected_qids),),
            ).fetchall():
                affected_item_ids.append(ir["id"])
                if ir["check_state"] == "checked":
                    tx.update_row("items", {"id": ir["id"]}, {"check_state": "expired", "updated_at": ts})
            expire_quote_dependents(tx, affected_qids, ts, item_ids=affected_item_ids)
            for iid in affected_item_ids:
                _flag_basis_change(tx, iid, "refined")
        tx.update_row("sources", {"id": sid}, {"updated_at": ts})
        return

    meta_updates = _extract_refinement_meta(after)
    if not meta_updates:
        raise ValueError("refinement proposal has no valid metadata updates")
    apply_source_meta_updates(
        tx,
        dict(src_row),
        title=meta_updates.get("title"),
        authors=[a.strip() for a in after["authors"]] if "authors" in after else None,
        year=meta_updates["year"] if "year" in meta_updates and meta_updates["year"] is not None else None,
        clear_year=("year" in meta_updates and meta_updates["year"] is None),
        venue=meta_updates.get("venue"),
        doi=meta_updates.get("doi"),
        standardize_venue=True,
        promote_human=True,
        ts=ts,
    )


# --- (cluster_label, cluster) ---

def _val_cluster_label(_tid: str, after: dict[str, Any]) -> None:
    label = after.get("label") if "label" in after else after.get("name")
    if not isinstance(label, str) or not label.strip():
        raise ValueError("cluster_label proposal requires non-empty string 'label' or 'name'")
    for gkey in ("group_id", "group_index"):
        if gkey in after and after[gkey] is not None:
            gv = after[gkey]
            if isinstance(gv, bool) or not isinstance(gv, (str, int)):
                raise ValueError(f"cluster_label proposal {gkey!r} must be a string or integer")


def _exists_cluster_label(ws: Workspace, _row: dict[str, Any], tid: str, after: dict[str, Any] | None) -> bool:
    if after is None:
        return True
    cid, gref, _ = _parse_cluster_target(tid, after)
    cl = ws.db.conn.execute("SELECT groups_json FROM clusters WHERE ? IN (id, slug)", (cid,)).fetchone()
    return cl is not None and (not gref or find_cluster_group(json.loads(cl["groups_json"] or "[]"), gref) is not None)


def _enrich_cluster_label(ws: Workspace, row: dict[str, Any], tid: str, before: Any, after: dict[str, Any], _inc_ms: bool) -> dict[str, Any]:
    cid, gref, new_label = _parse_cluster_target(tid, after)
    cl = ws.db.conn.execute("SELECT id, slug, title, groups_json FROM clusters WHERE id = ? OR slug = ?", (cid, cid)).fetchone()
    if cl is None:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    cl_title = str(cl["title"] or cl["slug"])
    if gref:
        groups = json.loads(cl["groups_json"] or "[]")
        grp = _find_cluster_group(groups, gref)
        gname = str(grp.get("name") or gref) if grp else gref
        if before is None:
            before = {"label": gname}
        return _default_enriched(row, before, after, f"{cl_title} · {gname}", {
            "mode": "cluster_label",
            "cluster_id": cl["id"],
            "cluster_slug": cl["slug"],
            "cluster_title": cl_title,
            "group_id": str(grp.get("id") or gref) if grp else gref,
            "from_label": gname,
            "to_label": new_label,
            "is_group": True,
        })
    if before is None:
        before = {"label": cl["title"]}
    return _default_enriched(row, before, after, cl_title, {
        "mode": "cluster_label",
        "cluster_id": cl["id"],
        "cluster_slug": cl["slug"],
        "cluster_title": cl_title,
        "from_label": str(cl["title"] or cl["slug"]),
        "to_label": new_label,
        "is_group": False,
    })


def _accept_cluster_label(ws: Workspace, tx: Any, _row: dict[str, Any], tid: str, after: dict[str, Any], _ov: dict[str, Any] | None) -> None:
    cid, gref, label = _parse_cluster_target(tid, after)
    cl = tx.conn.execute("SELECT id FROM clusters WHERE id = ? OR slug = ?", (cid, cid)).fetchone()
    if cl is None:
        raise LookupError(f"cluster not found: {cid}")
    if gref:
        clusters.edit_cluster(ws, cl["id"], "rename_group", {"group_id": gref, "name": label}, actor="human")
    else:
        clusters.rename_cluster(ws, cl["id"], label, actor="human")


# ---------------------------------------------------------------------------
# Single dispatch registry: (kind, target_type) -> ProposalHandler
# ---------------------------------------------------------------------------

_INCLUSION_HANDLER = ProposalHandler(
    allowed_keys=frozenset({"decision", "reason"}),
    validate=_val_inclusion,
    exists=_exists_inclusion,
    enrich=_enrich_inclusion,
    accept=_accept_inclusion,
    canonicalize=_canon_inclusion,
    check_manuscript=_check_ms_inclusion,
)
_REFINEMENT_BLOCK_HANDLER = ProposalHandler(
    allowed_keys=_REFINEMENT_BLOCK_KEYS,
    validate=_val_refinement,
    exists=_exists_refinement,
    enrich=_enrich_refinement,
    accept=_accept_refinement,
    canonicalize=_canon_source_head,
    check_manuscript=_check_ms_source,
)
_REFINEMENT_SOURCE_HANDLER = ProposalHandler(
    allowed_keys=_REFINEMENT_META_KEYS | _REFINEMENT_BLOCK_KEYS,
    validate=_val_refinement,
    exists=_exists_refinement,
    enrich=_enrich_refinement,
    accept=_accept_refinement,
    canonicalize=_canon_source_head,
    check_manuscript=_check_ms_source,
)

_PROPOSAL_HANDLERS: dict[tuple[str, str], ProposalHandler] = {
    ("edit", "item"): ProposalHandler(_ITEM_EDIT_KEYS, _val_edit_item, _exists_item, _enrich_edit_item, _accept_edit_item),
    ("edit", "profile"): ProposalHandler(frozenset({"value", "quote_id"}), _val_edit_profile, _exists_source_head, _enrich_edit_profile, _accept_edit_profile, _canon_source_head, _check_ms_source),
    ("edit", "card"): ProposalHandler(_CARD_KEYS, _val_edit_card, _exists_source_head, _enrich_edit_card, _accept_edit_card, _canon_source_head, _check_ms_source),
    ("edit", "collections"): ProposalHandler(frozenset({"add", "remove", "reasons"}), _val_edit_collections, _exists_source_head, _enrich_edit_collections, _accept_edit_collections, _canon_source_head, _check_ms_source),
    ("edit", "code_node"): ProposalHandler(frozenset({"name", "label", "definition", "color", "parent_id"}), _val_edit_code_node, _exists_code_node, _enrich_code_node, _accept_edit_code_node),
    ("edit", "code_assignment"): ProposalHandler(frozenset({"code_id", "note"}), _val_edit_code_assignment, _exists_code_assignment, _enrich_code_assignment, _accept_edit_code_assignment),
    ("edit", "compare_cell"): ProposalHandler(frozenset({"value", "note", "evidence"}), _val_edit_compare_cell, _exists_compare_cell, _enrich_compare_cell, _accept_compare_cell),
    ("edit", "viz"): ProposalHandler(frozenset({"title", "spec", "patch", "prompt", "summary", "manuscript_ids"}), _val_edit_viz, _exists_viz, _enrich_edit_viz, _accept_edit_viz, _canon_viz),
    ("drop", "item"): ProposalHandler(frozenset({"action"}), _val_drop, _exists_item, _enrich_drop_item, _accept_drop_item),
    ("drop", "code_node"): ProposalHandler(frozenset({"action"}), _val_drop, _exists_code_node, _enrich_code_node, _accept_drop_code_node),
    ("drop", "code_assignment"): ProposalHandler(frozenset({"action"}), _val_drop_code_assignment, _exists_code_assignment, _enrich_code_assignment, _accept_drop_code_assignment),
    ("link", "item"): ProposalHandler(frozenset({"src_item_id", "rel", "dst_item_id", "action"}), _val_link_item, _exists_link_item, _enrich_link_item, _accept_link_item),
    ("inclusion", "review_inclusion"): _INCLUSION_HANDLER,
    ("inclusion", "inclusion"): _INCLUSION_HANDLER,
    ("refinement", "source_block"): _REFINEMENT_BLOCK_HANDLER,
    ("refinement", "source"): _REFINEMENT_SOURCE_HANDLER,
    ("cluster_label", "cluster"): ProposalHandler(frozenset({"label", "name", "group_id", "group_index"}), _val_cluster_label, _exists_cluster_label, _enrich_cluster_label, _accept_cluster_label, _canon_cluster),
}

# Backwards-compatible map of allowed `after` keys per (kind, target_type).
_PROPOSAL_SPEC: dict[tuple[str, str], frozenset[str]] = {k: h.allowed_keys for k, h in _PROPOSAL_HANDLERS.items()}


# ---------------------------------------------------------------------------
# Public proposal queue API
# ---------------------------------------------------------------------------

def _validate_proposal(kind: str, target_type: str, target_id: str, after: Any) -> None:
    """Validate `(kind, target_type)`, allowed `after` keys, and structural invariants for Create and Accept."""
    if not isinstance(after, dict):
        raise ValueError("proposal 'after' payload must be a JSON object")
    handler = _PROPOSAL_HANDLERS.get((kind, target_type))
    if handler is None:
        valid_targets = sorted(tt for k, tt in _PROPOSAL_HANDLERS if k == kind)
        if valid_targets:
            raise ValueError(
                f"cannot {kind} a {target_type!r}: target_type must be one of {', '.join(valid_targets)}; tell the user instead"
            )
        raise ValueError(f"unsupported proposal target: {kind}/{target_type}")
    unknown = sorted(k for k in after if k not in handler.allowed_keys)
    if unknown:
        raise ValueError(
            f"unexpected keys in 'after' for {kind}/{target_type}: {', '.join(unknown)} "
            f"(allowed: {', '.join(sorted(handler.allowed_keys))})"
        )
    handler.validate(target_id, after)


def _next_proposal_id(tx: Any, payload: dict[str, Any]) -> str:
    pid = short_id("prop", payload)
    nonce = 2
    while tx.fetch_one("proposals", {"id": pid}) is not None:
        pid = short_id("prop", {**payload, "n": nonce})
        nonce += 1
    return pid


def create_proposal(
    ws: Workspace,
    *,
    kind: str,
    target_type: str,
    target_id: str,
    after: dict[str, Any],
    before: dict[str, Any] | None = None,
    reason: str = "",
    score: float | None = None,
    actor: Actor = "agent",
    model: str | None = None,
    session_id: str | None = None,
    allow_grading_viz: bool = False,
) -> dict[str, Any]:
    if kind == "inclusion" and target_type == "inclusion":
        target_type = "review_inclusion"
    target_id = _canonical_target_id(ws, kind, target_type, target_id)
    if actor == "agent":
        forbid_user_keys(after, "after")
        if msg := _find_manuscript_target_error(ws.db.conn, kind, target_type, target_id):
            raise ManuscriptError(msg)
        if target_type == "viz" and not allow_grading_viz:
            vhit = ws.db.conn.execute(
                "SELECT v.slug, v.scope, s.kind AS source_kind FROM visualizations v "
                "LEFT JOIN sources s ON s.id = v.source_id "
                "WHERE v.slug = ? OR v.id = ? LIMIT 1",
                (target_id, target_id),
            ).fetchone()
            if vhit is not None and ((vhit["scope"] or "research") == "grading" or vhit["source_kind"] == "manuscript"):
                raise ManuscriptError(f"{vhit['slug']} is a grading visualization and cannot be targeted by Research proposals")
    _validate_proposal(kind, target_type, target_id, after)
    if (kind, target_type) == ("edit", "item") and "about_source_id" in after:
        resolved_about = _resolve_about_source_id(ws.db.conn, after["about_source_id"])
        after = {**after, "about_source_id": resolved_about}
    if (kind, target_type) == ("edit", "item") and (after.get("claim_type") or "synthesized" in after):
        irow = ws.db.conn.execute("SELECT kind FROM items WHERE id = ?", (target_id,)).fetchone()
        if irow is not None:
            if after.get("claim_type") and irow["kind"] not in ("finding", "synthesized"):
                raise ValueError("claim_type is only valid on finding and synthesized items")
            if "synthesized" in after and after["synthesized"] is False and irow["kind"] == "synthesized":
                raise ValueError("cannot clear synthesized label on a synthesized (sf-) item")
    if (kind, target_type) == ("edit", "item") and after.get("claim_type"):
        ct_clean = str(after["claim_type"]).strip().lower()
        configured = {
            str(ct.get("slug") or "")
            for ct in (ws.get_settings().get("custom_claim_types") or [])
            if isinstance(ct, dict)
        }
        if ct_clean and ct_clean not in BUILTIN_CLAIM_TYPES and ct_clean not in configured:
            raise ValueError(f"unknown claim_type {ct_clean!r}; configure it in workspace custom_claim_types first")
    if (kind, target_type) == ("edit", "viz") and isinstance(after.get("patch"), dict):
        vrow = ws.db.conn.execute("SELECT spec_json FROM visualizations WHERE slug = ? OR id = ?", (target_id, target_id)).fetchone()
        if vrow is None:
            raise LookupError(f"visualization not found: {target_id}")
        viz_spec.patch_spec(json.loads(vrow["spec_json"] or "{}"), after["patch"])
    norm_after_json = dump_json(_normalize_after(after))
    ts = now_iso()
    with ws.db.transaction(actor=actor, session_id=session_id, tool="propose", summary=f"propose {kind} {target_id}") as tx:
        if kind == "inclusion":
            existing_rows = tx.conn.execute(
                "SELECT * FROM proposals WHERE kind = ? AND target_type IN ('review_inclusion', 'inclusion') AND target_id = ? "
                "AND status IN ('open', 'dismissed') "
                "ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC",
                (kind, target_id),
            ).fetchall()
        else:
            existing_rows = tx.conn.execute(
                "SELECT * FROM proposals WHERE kind = ? AND target_type = ? AND target_id = ? "
                "AND status IN ('open', 'dismissed') "
                "ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC",
                (kind, target_type, target_id),
            ).fetchall()
        for erow in existing_rows:
            try:
                erow_after = json.loads(erow["after_json"] or "{}")
            except Exception:
                continue
            if dump_json(_normalize_after(erow_after)) == norm_after_json:
                found = dict(erow)
                if found["status"] == "open":
                    return found
                return {
                    **found,
                    "skipped": True,
                    "already_dismissed": True,
                    "note": "An identical suggestion for this target was already dismissed by the user.",
                }
        pid = _next_proposal_id(tx, {"kind": kind, "target_type": target_type, "target_id": target_id, "after": after, "ts": ts})
        return tx.insert_row(
            "proposals",
            {
                "id": pid,
                "kind": kind,
                "target_type": target_type,
                "target_id": target_id,
                "before_json": dump_json(before) if before is not None else None,
                "after_json": dump_json(after),
                "reason": reason.strip(),
                "score": score,
                "status": "open",
                "origin_actor": actor,
                "origin_model": model,
                "created_at": ts,
                "resolved_at": None,
            },
            {"id": pid},
        )


def _proposal_targets_manuscript(ws: Workspace, row: dict[str, Any]) -> bool:
    """True when a proposal's target references any manuscript source or manuscript evaluation."""
    kind = str(row.get("kind") or "")
    ttype = str(row.get("target_type") or "")
    tid = str(row.get("target_id") or "")
    if _find_manuscript_target_error(ws.db.conn, kind, ttype, tid) is not None:
        return True
    if ttype == "viz" and tid:
        vhit = ws.db.conn.execute(
            "SELECT v.scope, s.kind AS source_kind FROM visualizations v "
            "LEFT JOIN sources s ON s.id = v.source_id "
            "WHERE v.slug = ? OR v.id = ? LIMIT 1",
            (tid, tid),
        ).fetchone()
        if vhit is not None and ((vhit["scope"] or "research") == "grading" or vhit["source_kind"] == "manuscript"):
            return True
    if ttype == "item" and tid:
        hit = ws.db.conn.execute(
            "SELECT 1 FROM items i JOIN sources s ON (s.id = i.source_id OR s.id = i.about_source_id) "
            "WHERE i.id = ? AND s.kind = 'manuscript' LIMIT 1",
            (tid,),
        ).fetchone()
        if hit is not None:
            return True
        if kind == "edit":
            try:
                after = json.loads(row.get("after_json") or "{}")
            except Exception:
                after = {}
            if isinstance(after, dict) and isinstance(after.get("about_source_id"), str) and after["about_source_id"].strip():
                if _is_manuscript_source_ref(ws.db.conn, after["about_source_id"].strip()) is not None:
                    return True
    return False


def _malformed_proposal(row: dict[str, Any], error: str) -> dict[str, Any]:
    raw_after: Any
    try:
        raw_after = json.loads(row.get("after_json") or "{}")
    except Exception:
        raw_after = row.get("after_json") or ""
    raw_before: Any = None
    if row.get("before_json"):
        try:
            raw_before = json.loads(row["before_json"])
        except Exception:
            raw_before = row["before_json"]
    kind = str(row.get("kind") or "proposal")
    ttype = str(row.get("target_type") or "")
    tid = str(row.get("target_id") or "")
    return {
        **row,
        "before": raw_before,
        "after": raw_after,
        "target_label": f"Malformed {kind} ({ttype}:{tid})" if ttype else f"Malformed {kind} ({tid})",
        "malformed": True,
        "malformed_reason": error,
        "display": {"mode": "malformed", "error": error},
    }


def _enrich_proposal(ws: Workspace, row: dict[str, Any], *, include_manuscripts: bool = True) -> dict[str, Any]:
    """Attach `before`, `after`, `target_label`, and `display` metadata via `_PROPOSAL_HANDLERS`."""
    before = json.loads(row["before_json"]) if row.get("before_json") else None
    after = json.loads(row.get("after_json") or "{}")
    kind, ttype, tid = row["kind"], row["target_type"], row["target_id"]
    try:
        _validate_proposal(kind, ttype, tid, after)
    except ValueError as exc:
        return _malformed_proposal(row, str(exc))
    handler = _PROPOSAL_HANDLERS.get((kind, ttype))
    if handler is None:
        return _default_enriched(row, before, after, tid, {"mode": "diff"})
    return handler.enrich(ws, row, tid, before, after, include_manuscripts)


def _target_exists(ws: Workspace, row: dict[str, Any]) -> bool:
    """False once what a proposal is about was deleted. It is hidden, not closed: Undo may bring the target back."""
    kind, ttype, tid = row["kind"], row["target_type"], row["target_id"]
    try:
        parsed = json.loads(row["after_json"] or "{}")
        after = parsed if isinstance(parsed, dict) else None
    except Exception:
        after = None
    handler = _PROPOSAL_HANDLERS.get((kind, ttype))
    if handler is not None:
        return handler.exists(ws, row, tid, after)
    if ttype in _SOURCE_TARGET_TYPES:
        return _exists_source_head(ws, row, tid, after)
    return True


def count_open(ws: Workspace, *, include_manuscripts: bool = False) -> int:
    rows = ws.db.conn.execute("SELECT kind, target_type, target_id, after_json FROM proposals WHERE status = 'open'").fetchall()
    total = 0
    for r in rows:
        d = dict(r)
        if not include_manuscripts:
            try:
                if _proposal_targets_manuscript(ws, d):
                    continue
            except Exception:
                continue
        try:
            if _target_exists(ws, r):
                total += 1
        except Exception:
            total += 1
    return total


def list_proposals(
    ws: Workspace,
    *,
    status: str | None = "open",
    kind: str | None = None,
    include_manuscripts: bool = False,
) -> list[dict[str, Any]]:
    clauses, params = [], []
    if status:
        clauses.append("status = ?")
        params.append(status)
    if kind:
        clauses.append("kind = ?")
        params.append(kind)
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = ws.db.conn.execute(f"SELECT * FROM proposals {where} ORDER BY created_at DESC", params).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        d = dict(r)
        if not include_manuscripts:
            try:
                if _proposal_targets_manuscript(ws, d):
                    continue
            except Exception:
                continue
        try:
            if d["status"] == "open" and not _target_exists(ws, d):
                continue
            out.append(_enrich_proposal(ws, d, include_manuscripts=include_manuscripts))
        except Exception as exc:
            out.append(_malformed_proposal(d, str(exc)))
    return out


def accept_proposal(
    ws: Workspace,
    proposal_id: str,
    *,
    overrides: dict[str, Any] | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Accept a proposal (human-only), applying its mutation as human and promoting ownership atomically."""
    if actor != "human":
        raise AuthorityError("accepting proposals is human-only")

    with ws.db.transaction(actor="human", tool="proposal_accept", summary=f"accept {proposal_id}") as tx:
        row = tx.conn.execute("SELECT * FROM proposals WHERE id = ?", (proposal_id,)).fetchone()
        if row is None:
            raise LookupError(f"proposal not found: {proposal_id}")
        if row["status"] != "open":
            raise ValueError(f"proposal {proposal_id} is already {row['status']}")
        try:
            after = json.loads(row["after_json"] or "{}")
        except json.JSONDecodeError as exc:
            raise ValueError(f"proposal 'after' payload is not valid JSON: {exc}") from exc
        kind, ttype, tid = row["kind"], row["target_type"], row["target_id"]
        _validate_proposal(kind, ttype, tid, after)
        handler = _PROPOSAL_HANDLERS.get((kind, ttype))
        if handler is None:
            raise ValueError(f"unsupported proposal target: {kind}/{ttype}")
        handler.accept(ws, tx, dict(row), tid, after, overrides)
        return tx.update_row("proposals", {"id": proposal_id}, {"status": "accepted", "resolved_at": now_iso()})


def dismiss_proposal(ws: Workspace, proposal_id: str, *, actor: Actor = "human") -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("dismissing proposals is human-only")
    with ws.db.transaction(actor="human", tool="proposal_dismiss", summary=f"dismiss {proposal_id}") as tx:
        row = tx.fetch_one("proposals", {"id": proposal_id})
        if row is None:
            raise LookupError(f"proposal not found: {proposal_id}")
        if row["status"] != "open":
            raise ValueError(f"proposal {proposal_id} is already {row['status']}")
        return tx.update_row("proposals", {"id": proposal_id}, {"status": "dismissed", "resolved_at": now_iso()})


def preview_viz_proposal(ws: Workspace, proposal_id: str) -> dict[str, Any]:
    """Compute a live layout preview for an `edit/viz` proposal so the user can inspect it before applying."""
    row = ws.db.conn.execute("SELECT * FROM proposals WHERE id = ?", (proposal_id,)).fetchone()
    if row is None:
        raise LookupError(f"proposal not found: {proposal_id}")
    if row["kind"] != "edit" or row["target_type"] != "viz":
        raise ValueError(f"proposal {proposal_id} is not a visualization edit proposal")
    vrow = ws.db.conn.execute(
        "SELECT * FROM visualizations WHERE slug = ? OR id = ?",
        (row["target_id"], row["target_id"]),
    ).fetchone()
    if vrow is None:
        raise LookupError(f"visualization not found: {row['target_id']}")
    after = json.loads(row["after_json"] or "{}")
    old_spec, final_spec, proposed_title, _ = _resolve_viz_after(vrow, after)
    summary = str(after.get("summary") or "").strip() or viz_diff_summary(
        old_spec,
        final_spec,
        old_title=str(vrow["title"] or ""),
        new_title=proposed_title,
    )
    computed = viz_engine.compute_viz(final_spec)
    vscope = str(vrow["scope"] or "research")
    if vscope == "grading":
        merged_vrow = {**dict(vrow), "scope_json": _merged_grading_viz_scope_json(ws.db.conn, vrow, after)}
        dids = viz_allowed_dossier_ids(ws.db.conn, merged_vrow)
    else:
        dids = None
    computed["citation_labels"] = resolve_viz_citation_labels(ws, computed, viz_scope=vscope, dossier_ids=dids)
    return {
        "proposal_id": str(row["id"]),
        "status": str(row["status"]),
        "slug": str(vrow["slug"]),
        "scope": vscope,
        "current_title": str(vrow["title"]),
        "proposed_title": proposed_title,
        "reason": str(row["reason"] or ""),
        "summary": summary,
        "spec": final_spec,
        "layout": computed,
    }


def apply_viz_proposal_as_copy(
    ws: Workspace,
    proposal_id: str,
    *,
    slug: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Save a proposed visualization edit under a new slug and resolve the proposal atomically (human-only)."""
    if actor != "human":
        raise AuthorityError("saving a proposed visualization copy is human-only")
    with ws.db.transaction(actor="human", tool="proposal_accept_copy", summary=f"copy {proposal_id}") as tx:
        prow = tx.conn.execute("SELECT * FROM proposals WHERE id = ?", (proposal_id,)).fetchone()
        if prow is None:
            raise LookupError(f"proposal not found: {proposal_id}")
        if prow["kind"] != "edit" or prow["target_type"] != "viz":
            raise ValueError(f"proposal {proposal_id} is not a visualization edit proposal")
        if prow["status"] != "open":
            raise ValueError(f"proposal {proposal_id} is already {prow['status']}")
        vrow = tx.conn.execute(
            "SELECT * FROM visualizations WHERE slug = ? OR id = ?",
            (prow["target_id"], prow["target_id"]),
        ).fetchone()
        if vrow is None:
            raise LookupError(f"visualization not found: {prow['target_id']}")
        after = json.loads(prow["after_json"] or "{}")
        _, final_spec, proposed_title, proposed_prompt = _resolve_viz_after(vrow, after)
        if isinstance(slug, str) and slug.strip():
            new_slug = valid_slug(slug)
            if tx.conn.execute("SELECT 1 FROM visualizations WHERE slug = ?", (new_slug,)).fetchone() is not None:
                raise ValueError(f"visualization slug already exists: {new_slug}")
        else:
            new_slug = copy_viz_slug(ws, str(vrow["slug"]))
        vid = short_id("viz", new_slug)
        ts = now_iso()
        next_scope_json = _merged_grading_viz_scope_json(tx.conn, vrow, after)
        saved = tx.insert_row(
            "visualizations",
            {
                "id": vid,
                "slug": new_slug,
                "title": proposed_title,
                "scope": str(vrow["scope"] or "research"),
                "scope_json": next_scope_json,
                "source_id": vrow["source_id"],
                "collection_id": vrow["collection_id"],
                "prompt": proposed_prompt,
                "spec_json": dump_json(final_spec),
                "owner": "human",
                "origin_actor": prow["origin_actor"] or "human",
                "origin_model": prow["origin_model"],
                "created_at": ts,
                "updated_at": ts,
                "approved_at": ts,
            },
            {"id": vid},
        )
        prop = tx.update_row("proposals", {"id": proposal_id}, {"status": "accepted", "resolved_at": ts})
    return {"proposal": prop, "viz": saved}


def upsert_collection_proposal(
    ws: Workspace,
    source_id: str,
    *,
    add: list[str],
    reasons: dict[str, str] | None = None,
    reason: str = "",
    score: float | None = None,
    actor: Actor = "agent",
    model: str | None = None,
    session_id: str | None = None,
    merge: bool = False,
    skip_dismissed: bool = False,
) -> dict[str, Any]:
    """Create, replace, or merge an open collection-suggestion proposal for one paper (deduplicated per paper)."""
    srow = ws.db.conn.execute("SELECT id FROM sources WHERE id = ? OR slug = ?", (source_id, source_id)).fetchone()
    if srow is None:
        raise LookupError(f"source not found: {source_id}")
    source_id = str(srow["id"])
    require_non_manuscript(ws.db.conn, source_id, what="collection proposal")
    raw_add = [add] if isinstance(add, str) else list(add)
    clean_add = list(dict.fromkeys(str(c).strip() for c in raw_add if str(c).strip()))
    if not clean_add:
        raise ValueError("collection proposal requires at least one suggested collection")
    clean_reasons = {k: str(v).strip()[:500] for k, v in (reasons or {}).items() if k in clean_add and str(v).strip()}
    refuse_remote({"add": clean_add, "reasons": clean_reasons, "reason": reason}, where="upsert_collection_proposal")
    after_payload: dict[str, Any] = {"add": clean_add}
    if clean_reasons:
        after_payload["reasons"] = clean_reasons
    eff_reason = reason.strip()
    eff_score = score
    ts = now_iso()
    with ws.db.transaction(actor=actor, session_id=session_id, tool="propose", summary=f"collection suggestions {source_id}") as tx:
        if tx.conn.execute("SELECT 1 FROM sources WHERE id = ?", (source_id,)).fetchone() is None:
            raise LookupError(f"source not found: {source_id}")
        if skip_dismissed:
            dismissed_cols: set[str] = set()
            last_dismissed: dict[str, Any] | None = None
            for drow in tx.conn.execute(
                "SELECT * FROM proposals WHERE status = 'dismissed' AND kind = 'edit' AND target_type = 'collections' AND target_id = ? ORDER BY created_at DESC",
                (source_id,),
            ).fetchall():
                try:
                    da = json.loads(drow["after_json"] or "{}")
                except ValueError:
                    continue
                if not isinstance(da, dict):
                    continue
                raw_da = da.get("add")
                da_list = [raw_da] if isinstance(raw_da, str) else (list(raw_da) if isinstance(raw_da, list) else [])
                d_names = {str(c).strip() for c in da_list if str(c).strip()}
                if d_names:
                    dismissed_cols.update(d_names)
                    if last_dismissed is None and (d_names & set(clean_add)):
                        last_dismissed = dict(drow)
            if dismissed_cols:
                remaining_add = [c for c in clean_add if c not in dismissed_cols]
                if not remaining_add and last_dismissed is not None:
                    return {
                        **_enrich_proposal(ws, last_dismissed),
                        "skipped": True,
                        "already_dismissed": True,
                        "note": "An identical collection suggestion for this paper was already dismissed by the user.",
                    }
                clean_add = remaining_add
                clean_reasons = {k: v for k, v in clean_reasons.items() if k in clean_add}
                after_payload = {"add": clean_add}
                if clean_reasons:
                    after_payload["reasons"] = clean_reasons
                if clean_reasons:
                    eff_reason = "; ".join(
                        f"{c}: {clean_reasons[c]}" if c in clean_reasons else c for c in clean_add
                    )[:1000]
        existing = tx.conn.execute(
            "SELECT id, after_json, score FROM proposals WHERE status = 'open' AND kind = 'edit' AND target_type = 'collections' AND target_id = ? LIMIT 1",
            (source_id,),
        ).fetchone()
        if existing is not None:
            if merge:
                try:
                    prev_after = json.loads(existing["after_json"] or "{}")
                except ValueError:
                    prev_after = {}
                if not isinstance(prev_after, dict):
                    prev_after = {}
                cur_member_names = {
                    str(r["name"])
                    for r in tx.conn.execute(
                        """SELECT c.name FROM source_collections sc
                           JOIN collections c ON c.id = sc.collection_id
                           WHERE sc.source_id = ?""",
                        (source_id,),
                    ).fetchall()
                }
                raw_prev_add = prev_after.get("add")
                prev_add_list = [raw_prev_add] if isinstance(raw_prev_add, str) else (list(raw_prev_add) if isinstance(raw_prev_add, list) else [])
                prev_add = [
                    str(c).strip()
                    for c in prev_add_list
                    if str(c).strip() and str(c).strip() not in cur_member_names
                ]
                prev_reasons_raw = prev_after.get("reasons") if isinstance(prev_after.get("reasons"), dict) else {}
                merged_add = list(dict.fromkeys([*prev_add, *clean_add]))
                merged_reasons: dict[str, str] = {}
                for col_name in merged_add:
                    if col_name in clean_reasons:
                        merged_reasons[col_name] = clean_reasons[col_name]
                    elif col_name in prev_reasons_raw and str(prev_reasons_raw[col_name]).strip():
                        merged_reasons[col_name] = str(prev_reasons_raw[col_name]).strip()[:500]
                after_payload = {"add": merged_add}
                if merged_reasons:
                    after_payload["reasons"] = merged_reasons
                raw_prev_rem = prev_after.get("remove")
                prev_rem_list = (
                    [raw_prev_rem]
                    if isinstance(raw_prev_rem, str)
                    else (list(raw_prev_rem) if isinstance(raw_prev_rem, list) else [])
                )
                merged_add_set = set(merged_add)
                clean_prev_rem = list(
                    dict.fromkeys(
                        str(c).strip()
                        for c in prev_rem_list
                        if str(c).strip() and str(c).strip() not in merged_add_set
                    )
                )
                if clean_prev_rem:
                    after_payload["remove"] = clean_prev_rem
                eff_reason = "; ".join(
                    f"{c}: {merged_reasons[c]}" if c in merged_reasons else c for c in merged_add
                )[:1000] or eff_reason
                if existing["score"] is not None:
                    eff_score = max(float(existing["score"]), float(eff_score)) if eff_score is not None else float(existing["score"])
            row = tx.update_row(
                "proposals",
                {"id": existing["id"]},
                {
                    "after_json": dump_json(after_payload),
                    "reason": eff_reason,
                    "score": eff_score,
                    "origin_actor": actor,
                    "origin_model": model,
                    "created_at": ts,
                },
            )
        else:
            pid = _next_proposal_id(
                tx,
                {"kind": "edit", "target_type": "collections", "target_id": source_id, "after": after_payload, "ts": ts},
            )
            row = tx.insert_row(
                "proposals",
                {
                    "id": pid,
                    "kind": "edit",
                    "target_type": "collections",
                    "target_id": source_id,
                    "before_json": None,
                    "after_json": dump_json(after_payload),
                    "reason": eff_reason,
                    "score": eff_score,
                    "status": "open",
                    "origin_actor": actor,
                    "origin_model": model,
                    "created_at": ts,
                    "resolved_at": None,
                },
                {"id": pid},
            )
    return _enrich_proposal(ws, row)

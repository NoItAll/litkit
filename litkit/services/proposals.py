"""Unified proposal queue and dismissals."""
from __future__ import annotations

import json
from typing import Any

from .. import grounding, viz_engine, viz_spec
from ..db import (
    AuthorityError,
    ManuscriptError,
    index_block,
    index_source,
    promote_record_to_human,
    reindex_source_title,
    require_non_manuscript,
)
from ..models import Actor, GradeAssessment, forbid_user_keys, now_iso, short_id
from .coding import delete_code_node, move_assignment, unassign_code, update_code_node
from .comparisons import VALUES as COMPARE_VALUES, describe_cell, set_cell
from .knowledge import _flag_basis_change, drop_item, link_items, unlink_items, update_item
from .sources import (
    add_to_collection,
    list_collections,
    remove_from_collection,
    set_card,
    set_profile_field,
)
from .synthesis import copy_viz_slug, viz_diff_summary
from .workspace import Workspace, dump_json, refuse_remote, valid_slug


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
_VALID_RELATIONS = frozenset({"supports", "contests", "answers", "about"})
_VALID_INCLUSIONS = frozenset({"include", "exclude", "maybe"})
_REL_VERBS = {
    "supports": "supports",
    "contests": "disagrees with",
    "answers": "answers",
    "about": "is about",
}

# Single source of truth for Create, Display, and Accept:
# (kind, target_type) -> allowed keys in `after`.
_PROPOSAL_SPEC: dict[tuple[str, str], frozenset[str]] = {
    ("edit", "item"): _ITEM_EDIT_KEYS,
    ("edit", "profile"): frozenset({"value", "quote_id"}),
    ("edit", "card"): _CARD_KEYS,
    ("edit", "collections"): frozenset({"add", "remove", "reasons"}),
    ("edit", "code_node"): frozenset({"name", "label", "definition", "color", "parent_id"}),
    ("edit", "code_assignment"): frozenset({"code_id", "note"}),
    ("edit", "compare_cell"): frozenset({"value", "note", "evidence"}),
    ("edit", "viz"): frozenset({"title", "spec", "patch", "prompt", "summary"}),
    ("drop", "item"): frozenset({"action"}),
    ("drop", "code_node"): frozenset({"action"}),
    ("drop", "code_assignment"): frozenset({"action"}),
    ("link", "item"): frozenset({"src_item_id", "rel", "dst_item_id", "action"}),
    ("inclusion", "review_inclusion"): frozenset({"decision", "reason"}),
    ("inclusion", "inclusion"): frozenset({"decision", "reason"}),
    ("refinement", "source_block"): _REFINEMENT_BLOCK_KEYS,
    ("refinement", "source"): _REFINEMENT_META_KEYS | _REFINEMENT_BLOCK_KEYS,
    ("cluster_label", "cluster"): frozenset({"label", "name", "group_id", "group_index"}),
}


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
            raise ValueError("refinement title must be a non-empty string")
        meta_updates["title"] = after["title"].strip()
    if "authors" in after:
        raw_authors = after["authors"]
        if not isinstance(raw_authors, list) or not all(isinstance(a, str) for a in raw_authors):
            raise ValueError("refinement authors must be a list of strings")
        meta_updates["authors_json"] = dump_json(raw_authors)
    if "year" in after:
        yr = after["year"]
        if yr is not None and (not isinstance(yr, int) or isinstance(yr, bool)):
            raise ValueError("refinement year must be an integer or null")
        meta_updates["year"] = yr
    for sfield in ("venue", "doi"):
        if sfield in after:
            if not isinstance(after[sfield], str):
                raise ValueError(f"refinement {sfield} must be a string")
            meta_updates[sfield] = after[sfield].strip()
    return meta_updates


def _validate_proposal(kind: str, target_type: str, target_id: str, after: Any) -> None:
    """Validate `(kind, target_type)`, allowed `after` keys, and structural invariants for Create and Accept."""
    if not isinstance(after, dict):
        raise ValueError("proposal 'after' payload must be a JSON object")
    allowed_keys = _PROPOSAL_SPEC.get((kind, target_type))
    if allowed_keys is None:
        valid_targets = sorted(tt for k, tt in _PROPOSAL_SPEC if k == kind)
        if valid_targets:
            raise ValueError(
                f"cannot {kind} a {target_type!r}: target_type must be one of {', '.join(valid_targets)}; tell the user instead"
            )
        raise ValueError(f"unsupported proposal target: {kind}/{target_type}")

    unknown = sorted(k for k in after if k not in allowed_keys)
    if unknown:
        raise ValueError(
            f"unexpected keys in 'after' for {kind}/{target_type}: {', '.join(unknown)} "
            f"(allowed: {', '.join(sorted(allowed_keys))})"
        )

    pair = (kind, target_type)
    if pair == ("edit", "item"):
        if not after:
            raise ValueError("item edit proposal requires at least one field in 'after'")
        if "quote_ids" in after and after["quote_ids"] is not None:
            qids = after["quote_ids"]
            if not isinstance(qids, list) or not all(isinstance(q, str) for q in qids):
                raise ValueError("item edit proposal 'quote_ids' must be a list of strings")
        for sf in ("statement", "design", "sample_n", "scope_text", "method", "predicts", "model_type", "expected_answer", "free_text"):
            if sf in after and not isinstance(after[sf], str):
                raise ValueError(f"item edit proposal {sf!r} must be a string")
        for nf in ("about_work_id", "about_source_id", "stance"):
            if nf in after and after[nf] is not None and not isinstance(after[nf], str):
                raise ValueError(f"item edit proposal {nf!r} must be a string or null")
        if after.get("stance") is not None and after["stance"] not in ("supports", "contests", "mixed"):
            raise ValueError(f"item edit proposal invalid 'stance': {after['stance']!r}")
        if "model_type" in after and after["model_type"] not in ("", "explanation", "process"):
            raise ValueError(f"item edit proposal invalid 'model_type': {after['model_type']!r}")
        if "grade" in after and after["grade"] is not None:
            if not isinstance(after["grade"], dict):
                raise ValueError("item edit proposal 'grade' must be an object or null")
            if after["grade"]:
                GradeAssessment.model_validate(after["grade"])
    elif pair == ("edit", "profile"):
        if "value" not in after or not isinstance(after["value"], str):
            raise ValueError("profile proposal requires string 'value' in 'after'")
        if "quote_id" in after and after["quote_id"] is not None and not isinstance(after["quote_id"], str):
            raise ValueError("profile proposal 'quote_id' must be a string or null")
    elif pair == ("edit", "card"):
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
    elif pair == ("edit", "collections"):
        add_list = _validate_str_or_str_list(after.get("add"), "collections proposal 'add'")
        rem_list = _validate_str_or_str_list(after.get("remove"), "collections proposal 'remove'")
        if not add_list and not rem_list:
            raise ValueError("a collections proposal needs `add` or `remove`: lists of collection names")
        if "reasons" in after and after["reasons"] is not None:
            if not isinstance(after["reasons"], dict) or not all(
                isinstance(k, str) and isinstance(v, str) for k, v in after["reasons"].items()
            ):
                raise ValueError("collections proposal 'reasons' must be an object mapping collection names to strings")
    elif pair == ("edit", "code_node"):
        if not after:
            raise ValueError("code_node edit proposal requires at least one field in 'after'")
    elif pair == ("edit", "code_assignment"):
        if not after:
            raise ValueError("code_assignment edit proposal requires at least one field in 'after'")
        if "code_id" in after and after["code_id"] is not None and not isinstance(after["code_id"], str):
            raise ValueError("code_assignment proposal 'code_id' must be a string")
        if "note" in after and after["note"] is not None and not isinstance(after["note"], str):
            raise ValueError("code_assignment proposal 'note' must be a string")
    elif pair == ("edit", "compare_cell"):
        _validate_compare_cell_after(after)
    elif pair == ("edit", "viz"):
        has_spec = "spec" in after and after["spec"] is not None
        has_patch = "patch" in after and after["patch"] is not None
        has_title = isinstance(after.get("title"), str) and bool(after["title"].strip())
        if not (has_spec or has_patch or has_title):
            raise ValueError("viz edit proposal requires 'spec', 'patch', or non-empty 'title'")
        if has_spec:
            viz_spec.normalize_spec(after["spec"])
        if has_patch and not isinstance(after["patch"], dict):
            raise ValueError("viz edit proposal 'patch' must be a JSON object")
        if "title" in after and after["title"] is not None and (not isinstance(after["title"], str) or not after["title"].strip()):
            raise ValueError("viz edit proposal 'title' must be a non-empty string")
        for sfield in ("prompt", "summary"):
            if sfield in after and after[sfield] is not None and not isinstance(after[sfield], str):
                raise ValueError(f"viz edit proposal {sfield!r} must be a string")
    elif kind == "drop":
        if "action" in after and after["action"] is not None and not isinstance(after["action"], str):
            raise ValueError("drop proposal 'action' must be a string")
    elif pair == ("link", "item"):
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
            if src.strip() != str(target_id).strip():
                raise ValueError("link proposal 'src_item_id' must match target_id")
        action = after.get("action")
        if action is not None and action not in ("link", "unlink"):
            raise ValueError("link proposal 'action' must be 'link' or 'unlink'")
    elif kind == "inclusion":
        decision = after.get("decision")
        if not isinstance(decision, str) or decision.strip() not in _VALID_INCLUSIONS:
            raise ValueError("inclusion decision must be include, exclude, or maybe")
        if "reason" in after and after["reason"] is not None and not isinstance(after["reason"], str):
            raise ValueError("inclusion proposal 'reason' must be a string")
    elif kind == "refinement":
        has_block = any(k in after for k in _REFINEMENT_BLOCK_KEYS)
        has_meta = any(k in after for k in _REFINEMENT_META_KEYS)
        if not has_block and not has_meta:
            raise ValueError(
                f"a refinement needs one of: {', '.join(sorted(_REFINEMENT_TEXT_KEYS | _REFINEMENT_META_KEYS))}"
            )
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
                if ":" in target_id and after["block_id"].strip() != target_id.split(":", 1)[1]:
                    raise ValueError("text refinement 'block_id' must match target_id")
            if target_type == "source" and ":" not in target_id and not (
                isinstance(after.get("block_id"), str) and after["block_id"].strip()
            ):
                raise ValueError("text refinement requires target_id '<source_id>:<block_id>' or 'block_id'")
        else:
            _extract_refinement_meta(after)
    elif pair == ("cluster_label", "cluster"):
        label = after.get("label") if "label" in after else after.get("name")
        if not isinstance(label, str) or not label.strip():
            raise ValueError("cluster_label proposal requires non-empty string 'label' or 'name'")
        for gkey in ("group_id", "group_index"):
            if gkey in after and after[gkey] is not None:
                gv = after[gkey]
                if isinstance(gv, bool) or not isinstance(gv, (str, int)):
                    raise ValueError(f"cluster_label proposal {gkey!r} must be a string or integer")


def _source_target_candidates(kind: str, target_type: str, target_id: str) -> list[str]:
    candidates = [target_id]
    if ":" in target_id:
        left, right = target_id.split(":", 1)
        candidates.append(left)
        if kind == "inclusion" or target_type in ("inclusion", "review_inclusion"):
            candidates.append(right)
    return list(dict.fromkeys(c for c in candidates if c))


def _resolve_viz_after(
    vrow: Any, after: dict[str, Any], *, fallback_on_error: bool = False,
) -> tuple[dict[str, Any], dict[str, Any], str, str]:
    old_spec = json.loads(vrow["spec_json"] or "{}")
    try:
        if isinstance(after.get("spec"), dict):
            final_spec = viz_spec.normalize_spec(after["spec"])
        elif isinstance(after.get("patch"), dict):
            final_spec = viz_spec.patch_spec(old_spec, after["patch"])
        else:
            final_spec = old_spec
    except ValueError:
        if not fallback_on_error:
            raise
        final_spec = old_spec
    title = str(after.get("title") or final_spec.get("title") or vrow["title"]).strip()
    prompt = str(after.get("prompt") or "").strip() or str(vrow["prompt"] or "")
    return old_spec, final_spec, title, prompt


def _parse_refinement_target(tid: str, after: dict[str, Any]) -> tuple[str, str, str | None]:
    src_id, block_id = tid.split(":", 1) if ":" in tid else (tid, str(after.get("block_id") or ""))
    new_text = next((after[k] for k in ("new_text", "after", "text") if isinstance(after.get(k), str)), None)
    return src_id, block_id, new_text


def _parse_cluster_target(tid: str, after: dict[str, Any]) -> tuple[str, str, str]:
    if ":" in tid:
        cid, gref = tid.split(":", 1)
    else:
        cid = tid
        raw_g = after.get("group_id") if after.get("group_id") is not None else after.get("group_index")
        gref = "" if raw_g is None else str(raw_g)
    label = str(after.get("label") or after.get("name") or "").strip()
    return cid, gref, label


def _by_source_id(ws: Workspace, kind: str, target_type: str, target_id: str) -> str:
    """Name the target's source by its ID, so that a rename keeps the proposal valid."""
    if kind == "inclusion":
        head, sep, ref = target_id.partition(":")
        prefix, suffix = head + sep, ""
    elif target_type in _SOURCE_TARGET_TYPES or kind == "refinement":
        ref, sep, rest = target_id.partition(":")
        prefix, suffix = "", sep + rest
    else:
        return target_id
    row = ws.db.conn.execute("SELECT id FROM sources WHERE slug = ?", (ref,)).fetchone()
    return f"{prefix}{row['id']}{suffix}" if row else target_id


def _normalize_after(val: Any) -> Any:
    """Canonicalize a proposal `after` payload for duplicate/dismissal matching."""
    if isinstance(val, dict):
        return {k: _normalize_after(v) for k, v in sorted(val.items())}
    if isinstance(val, list):
        return [_normalize_after(v) for v in val]
    if isinstance(val, str):
        return val.strip()
    return val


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
) -> dict[str, Any]:
    if actor == "agent":
        forbid_user_keys(after, "after")
        if target_type in _SOURCE_TARGET_TYPES or kind in ("inclusion", "refinement"):
            for cand in _source_target_candidates(kind, target_type, target_id):
                srow = ws.db.conn.execute(
                    "SELECT id FROM sources WHERE id = ? OR slug = ?",
                    (cand, cand),
                ).fetchone()
                if srow is not None:
                    require_non_manuscript(ws.db.conn, srow["id"], what="proposal")
            if kind == "inclusion" and ":" in target_id:
                rev_ref = target_id.split(":", 1)[0].strip()
                rrow = ws.db.conn.execute(
                    "SELECT slug, kind FROM reviews WHERE id = ? OR slug = ?",
                    (rev_ref, rev_ref),
                ).fetchone()
                if rrow is not None and rrow["kind"] != "review":
                    raise ManuscriptError(f"{rrow['slug']} is a manuscript evaluation and cannot be used in inclusion proposals")
    _validate_proposal(kind, target_type, target_id, after)
    if (kind, target_type) == ("edit", "viz") and isinstance(after.get("patch"), dict) and "spec" not in after:
        vrow = ws.db.conn.execute("SELECT spec_json FROM visualizations WHERE slug = ? OR id = ?", (target_id, target_id)).fetchone()
        if vrow is None:
            raise LookupError(f"visualization not found: {target_id}")
        viz_spec.patch_spec(json.loads(vrow["spec_json"] or "{}"), after["patch"])
    target_id = _by_source_id(ws, kind, target_type, target_id)
    norm_after_json = dump_json(_normalize_after(after))
    ts = now_iso()
    with ws.db.transaction(actor=actor, session_id=session_id, tool="propose", summary=f"propose {kind} {target_id}") as tx:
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
        pid = short_id("prop", {"kind": kind, "target_type": target_type, "target_id": target_id, "after": after, "ts": ts})
        nonce = 2
        while tx.fetch_one("proposals", {"id": pid}) is not None:
            pid = short_id("prop", {"kind": kind, "target_type": target_type, "target_id": target_id, "after": after, "ts": ts, "n": nonce})
            nonce += 1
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


def _find_cluster_group(groups: list[dict[str, Any]], gref: str) -> dict[str, Any] | None:
    """Locate a group in `clusters.groups_json` by id, 0-based index, or name."""
    for g in groups:
        if isinstance(g, dict) and str(g.get("id") or "") == gref:
            return g
    if gref.isdecimal():
        idx = int(gref)
        if 0 <= idx < len(groups) and isinstance(groups[idx], dict):
            return groups[idx]
    for g in groups:
        if isinstance(g, dict) and str(g.get("name") or "") == gref:
            return g
    return None


def _proposal_targets_manuscript(ws: Workspace, row: dict[str, Any]) -> bool:
    """True when a proposal's target references any manuscript source."""
    kind = str(row.get("kind") or "")
    ttype = str(row.get("target_type") or "")
    tid = str(row.get("target_id") or "")
    for cand in _source_target_candidates(kind, ttype, tid):
        hit = ws.db.conn.execute(
            "SELECT 1 FROM sources WHERE (id = ? OR slug = ?) AND kind = 'manuscript'",
            (cand, cand),
        ).fetchone()
        if hit is not None:
            return True
    if kind == "inclusion" and ":" in tid:
        rev_ref = tid.split(":", 1)[0].strip()
        if rev_ref and ws.db.conn.execute(
            "SELECT 1 FROM reviews WHERE (id = ? OR slug = ?) AND kind != 'review'",
            (rev_ref, rev_ref),
        ).fetchone() is not None:
            return True
    if ttype == "item" and tid:
        hit = ws.db.conn.execute(
            "SELECT 1 FROM items i JOIN sources s ON (s.id = i.source_id OR s.id = i.about_source_id) "
            "WHERE i.id = ? AND s.kind = 'manuscript' LIMIT 1",
            (tid,),
        ).fetchone()
        if hit is not None:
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


def _enrich_proposal(ws: Workspace, row: dict[str, Any], *, include_manuscripts: bool = True) -> dict[str, Any]:
    """Attach `before`, `after`, `target_label`, and `display` metadata, branching on `(kind, target_type)`."""
    before = json.loads(row["before_json"]) if row.get("before_json") else None
    after = json.loads(row.get("after_json") or "{}")
    kind, ttype, tid = row["kind"], row["target_type"], row["target_id"]
    malformed_reason = ""
    try:
        _validate_proposal(kind, ttype, tid, after)
    except ValueError as exc:
        malformed_reason = str(exc)

    if malformed_reason:
        return _malformed_proposal(row, malformed_reason)

    target_label = tid
    display: dict[str, Any] = {"mode": "diff"}
    ms_filter = "" if include_manuscripts else " AND kind != 'manuscript'"
    pair = (kind, ttype)

    if pair == ("link", "item"):
        src_id = str(after.get("src_item_id") or tid).strip()
        dst_id = str(after.get("dst_item_id") or "").strip()
        rel = str(after.get("rel") or "").strip()
        action = "unlink" if after.get("action") == "unlink" else "link"
        verb = _REL_VERBS.get(rel, rel)
        src_it = ws.db.conn.execute("SELECT id, kind, statement FROM items WHERE id = ?", (src_id,)).fetchone()
        dst_it = ws.db.conn.execute("SELECT id, kind, statement FROM items WHERE id = ?", (dst_id,)).fetchone()
        src_stmt = str(src_it["statement"] or src_id) if src_it is not None else src_id
        dst_stmt = str(dst_it["statement"] or dst_id) if dst_it is not None else dst_id
        target_label = f"{src_stmt} {verb} {dst_stmt}".strip()
        exists = ws.db.conn.execute(
            "SELECT 1 FROM item_relations WHERE src_item_id = ? AND rel = ? AND dst_item_id = ?",
            (src_id, rel, dst_id),
        ).fetchone()
        if before is None:
            before = {"linked": bool(exists), "rel": rel}
        display = {
            "mode": "link",
            "action": action,
            "rel": rel,
            "verb": verb,
            "subject_id": src_id,
            "subject_text": src_stmt,
            "object_id": dst_id,
            "object_text": dst_stmt,
            "currently_linked": bool(exists),
        }
    elif pair == ("drop", "item"):
        it = ws.db.conn.execute("SELECT * FROM items WHERE id = ?", (tid,)).fetchone()
        if it is not None:
            stmt = str(it["statement"] or "")
            src_slug, src_title = "", ""
            if it["source_id"]:
                src = ws.db.conn.execute("SELECT slug, title FROM sources WHERE id = ?", (it["source_id"],)).fetchone()
                if src is not None:
                    src_slug, src_title = str(src["slug"] or ""), str(src["title"] or src["slug"] or "")
            target_label = stmt or tid
            before = {"statement": stmt, "kind": it["kind"], "owner": it["owner"]}
            display = {
                "mode": "drop",
                "entity": "item",
                "item_id": tid,
                "item_kind": it["kind"],
                "owner": it["owner"],
                "statement": stmt,
                "source_slug": src_slug,
                "source_title": src_title,
                "dependents": _item_drop_dependents(ws, tid),
            }
    elif pair == ("edit", "item"):
        it = ws.db.conn.execute("SELECT * FROM items WHERE id = ?", (tid,)).fetchone()
        if it is not None:
            stmt = str(it["statement"] or "")
            src_slug, src_title = "", ""
            if it["source_id"]:
                src = ws.db.conn.execute("SELECT slug, title FROM sources WHERE id = ?", (it["source_id"],)).fetchone()
                if src is not None:
                    src_slug, src_title = str(src["slug"] or ""), str(src["title"] or src["slug"] or "")
            target_label = stmt or tid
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
                    elif k in it.keys():
                        cols[k] = it[k]
                before = cols or {"statement": stmt}
            display = {
                "mode": "edit_item",
                "item_id": tid,
                "item_kind": it["kind"],
                "statement": stmt,
                "source_slug": src_slug,
                "source_title": src_title,
            }
    elif pair == ("edit", "profile") and ":" in tid:
        src_id, field = tid.split(":", 1)
        src = ws.db.conn.execute(
            f"SELECT id, slug, title FROM sources WHERE (id = ? OR slug = ?){ms_filter}",
            (src_id, src_id),
        ).fetchone()
        if src is not None:
            src_title = str(src["title"] or src["slug"])
            target_label = f"{src_title} · {field}"
            if before is None:
                pf = ws.db.conn.execute(
                    "SELECT value, quote_id FROM source_profile_fields WHERE source_id = ? AND field = ?",
                    (src["id"], field),
                ).fetchone()
                before = {"value": pf["value"], "quote_id": pf["quote_id"]} if pf else {"value": ""}
            qtext, qpage = _quote_snippet(ws, after.get("quote_id"))
            display = {
                "mode": "profile",
                "source_slug": src["slug"],
                "source_title": src_title,
                "field": field,
                "before_value": str(before.get("value") or "") if isinstance(before, dict) else "",
                "after_value": str(after.get("value") or ""),
                "quote_id": after.get("quote_id"),
                "quote_text": qtext,
                "quote_page": qpage,
            }
    elif pair == ("edit", "card"):
        src = ws.db.conn.execute(
            f"SELECT id, slug, title, card_json FROM sources WHERE (id = ? OR slug = ?){ms_filter}",
            (tid, tid),
        ).fetchone()
        if src is not None:
            src_title = str(src["title"] or src["slug"])
            target_label = f"{src_title} · card"
            if before is None:
                before = json.loads(src["card_json"]) if src["card_json"] else {}
            display = {
                "mode": "card",
                "source_slug": src["slug"],
                "source_title": src_title,
            }
    elif pair == ("edit", "collections"):
        src = ws.db.conn.execute(
            f"SELECT id, slug, title, year, venue FROM sources WHERE (id = ? OR slug = ?){ms_filter}",
            (tid, tid),
        ).fetchone()
        if src is not None:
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
            suggestions = []
            for cname in add_items:
                cm = col_meta.get(cname, {})
                suggestions.append({
                    "id": cm.get("id", ""),
                    "name": cname,
                    "path": cm.get("path", cname),
                    "description": cm.get("description", ""),
                    "reason": str(reasons_map.get(cname) or ""),
                })
            removals = []
            for cname in rem_items:
                cm = col_meta.get(cname, {})
                removals.append({
                    "id": cm.get("id", ""),
                    "name": cname,
                    "path": cm.get("path", cname),
                })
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
    elif kind == "inclusion" and ":" in tid:
        rev_id, src_id = tid.split(":", 1)
        rev = ws.db.conn.execute("SELECT id, slug, title FROM reviews WHERE id = ? OR slug = ?", (rev_id, rev_id)).fetchone()
        src = ws.db.conn.execute(
            f"SELECT id, slug, title FROM sources WHERE (id = ? OR slug = ?){ms_filter}",
            (src_id, src_id),
        ).fetchone()
        if rev and src:
            rev_title = str(rev["title"] or rev["slug"])
            src_title = str(src["title"] or src["slug"])
            target_label = f"{rev_title} · {src_title}"
            if before is None:
                inc = ws.db.conn.execute(
                    "SELECT decision, reason FROM review_inclusions WHERE review_id = ? AND source_id = ?",
                    (rev["id"], src["id"]),
                ).fetchone()
                before = {"decision": inc["decision"], "reason": inc["reason"]} if inc else {"decision": "undecided"}
            display = {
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
            }
    elif kind == "refinement":
        src_id, block_id, new_text = _parse_refinement_target(tid, after)
        src = ws.db.conn.execute(
            f"SELECT * FROM sources WHERE (id = ? OR slug = ?){ms_filter}",
            (src_id, src_id),
        ).fetchone()
        if src is not None:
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
                display = {
                    "mode": "refinement_block",
                    "source_slug": src["slug"],
                    "source_title": src_title,
                    "block_id": block_id,
                    "before_text": old_text,
                    "after_text": new_text,
                    "before_speaker": old_speaker,
                    "after_speaker": str(after["speaker"]) if isinstance(after.get("speaker"), str) else None,
                }
            else:
                if before is None:
                    meta_map = {
                        "title": src["title"],
                        "authors": json.loads(src["authors_json"] or "[]"),
                        "year": src["year"],
                        "venue": src["venue"],
                        "doi": src["doi"],
                    }
                    before = {k: meta_map[k] for k in after if k in meta_map}
                display = {
                    "mode": "refinement_meta",
                    "source_slug": src["slug"],
                    "source_title": src_title,
                }
    elif pair == ("edit", "compare_cell") and (cell := describe_cell(ws, tid, after)):
        target_label, before, after = cell
        display = {"mode": "compare_cell"}
    elif pair == ("edit", "viz"):
        vrow = ws.db.conn.execute("SELECT * FROM visualizations WHERE slug = ? OR id = ?", (tid, tid)).fetchone()
        if vrow is not None:
            old_spec, new_spec, new_title, _ = _resolve_viz_after(vrow, after, fallback_on_error=True)
            target_label = f"{vrow['title']} ({vrow['slug']})"
            if before is None:
                before = {"title": vrow["title"], "kind": old_spec.get("kind")}
            diff_text = str(after.get("summary") or "").strip() or viz_diff_summary(
                old_spec,
                new_spec,
                old_title=str(vrow["title"] or ""),
                new_title=new_title,
            )
            display = {
                "mode": "viz",
                "viz_slug": str(vrow["slug"]),
                "viz_title": str(vrow["title"]),
                "new_title": new_title,
                "kind": str(new_spec.get("kind") or ""),
                "summary": diff_text,
            }
    elif pair in (("edit", "code_node"), ("drop", "code_node")):
        cn = ws.db.conn.execute("SELECT id, name, definition, color, parent_id, codebook_id FROM code_nodes WHERE id = ?", (tid,)).fetchone()
        if cn is not None:
            cb = ws.db.conn.execute("SELECT slug, title FROM codebooks WHERE id = ?", (cn["codebook_id"],)).fetchone()
            cb_slug = str(cb["slug"]) if cb else str(cn["codebook_id"])
            cb_title = str(cb["title"] or cb["slug"]) if cb else str(cn["codebook_id"])
            target_label = f"{cb_title} · {cn['name']}"
            if before is None:
                before = {"name": cn["name"], "definition": cn["definition"], "color": cn["color"], "parent_id": cn["parent_id"]}
            if kind == "drop":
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
    elif pair in (("edit", "code_assignment"), ("drop", "code_assignment")) and ":" in tid:
        cid, qid = tid.split(":", 1)
        ca = ws.db.conn.execute("SELECT code_id, quote_id, note FROM code_assignments WHERE code_id = ? AND quote_id = ?", (cid, qid)).fetchone()
        cn = ws.db.conn.execute("SELECT name, codebook_id FROM code_nodes WHERE id = ?", (cid,)).fetchone()
        q = ws.db.conn.execute("SELECT text, page, source_id FROM quotes WHERE id = ?", (qid,)).fetchone()
        src = ws.db.conn.execute("SELECT slug, title FROM sources WHERE id = ?", (q["source_id"],)).fetchone() if q else None
        old_name = str(cn["name"]) if cn else cid
        src_slug = str(src["slug"]) if src else ""
        src_title = str(src["title"] or src["slug"]) if src else ""
        qtext = str(q["text"] or "") if q else ""
        target_label = f"{old_name} · {src_title or qid}"
        if before is None:
            before = {"code_id": cid, "quote_id": qid, "note": ca["note"] if ca else ""}
        if kind == "drop":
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
            to_name = str(to_cn["name"]) if to_cn else to_code
            display = {
                "mode": "code_assignment",
                "from_code_id": cid,
                "from_code_name": old_name,
                "to_code_id": to_code,
                "to_code_name": to_name,
                "quote_id": qid,
                "quote_text": qtext,
                "source_slug": src_slug,
                "source_title": src_title,
                "before_note": str(ca["note"] or "") if ca else "",
                "after_note": str(after["note"]) if isinstance(after.get("note"), str) else None,
            }
    elif pair == ("cluster_label", "cluster"):
        cid, gref, new_label = _parse_cluster_target(tid, after)
        cl = ws.db.conn.execute("SELECT id, slug, title, groups_json FROM clusters WHERE id = ? OR slug = ?", (cid, cid)).fetchone()
        if cl is not None:
            cl_title = str(cl["title"] or cl["slug"])
            if gref:
                groups = json.loads(cl["groups_json"] or "[]")
                grp = _find_cluster_group(groups, gref)
                gname = str(grp.get("name") or gref) if grp else gref
                target_label = f"{cl_title} · {gname}"
                if before is None:
                    before = {"label": gname}
                display = {
                    "mode": "cluster_label",
                    "cluster_id": cl["id"],
                    "cluster_slug": cl["slug"],
                    "cluster_title": cl_title,
                    "group_id": str(grp.get("id") or gref) if grp else gref,
                    "from_label": gname,
                    "to_label": new_label,
                    "is_group": True,
                }
            else:
                target_label = f"{cl_title}"
                if before is None:
                    before = {"label": cl["title"]}
                display = {
                    "mode": "cluster_label",
                    "cluster_id": cl["id"],
                    "cluster_slug": cl["slug"],
                    "cluster_title": cl_title,
                    "from_label": str(cl["title"] or cl["slug"]),
                    "to_label": new_label,
                    "is_group": False,
                }

    return {**row, "before": before, "after": after, "target_label": target_label, "display": display}


def _target_exists(ws: Workspace, row: dict[str, Any]) -> bool:
    """False once what a proposal is about was deleted. It is hidden, not closed: Undo may bring the target back."""
    kind, ttype, tid = row["kind"], row["target_type"], row["target_id"]
    head, _, rest = tid.partition(":")

    def has(table: str, where: str, *args: str) -> bool:
        return ws.db.conn.execute(f"SELECT 1 FROM {table} WHERE {where}", args).fetchone() is not None

    if kind == "link":
        try:
            after = json.loads(row["after_json"] or "{}")
        except Exception:
            return True
        if not isinstance(after, dict):
            return True
        src_ref = after.get("src_item_id") or tid
        dst_ref = after.get("dst_item_id") or ""
        if not isinstance(src_ref, str) or not isinstance(dst_ref, str):
            return True
        return has("items", "id = ?", src_ref) and has("items", "id = ?", dst_ref)
    if kind == "cluster_label":
        try:
            after = json.loads(row["after_json"] or "{}")
        except Exception:
            after = {}
        cid, gref, _ = _parse_cluster_target(tid, after if isinstance(after, dict) else {})
        cl = ws.db.conn.execute("SELECT groups_json FROM clusters WHERE ? IN (id, slug)", (cid,)).fetchone()
        return cl is not None and (not gref or _find_cluster_group(json.loads(cl["groups_json"] or "[]"), gref) is not None)
    if kind == "inclusion":
        return has("reviews", "? IN (id, slug) AND kind = 'review'", head) and has("sources", "? IN (id, slug)", rest)
    if ttype == "item":
        return has("items", "id = ?", tid)
    if ttype == "code_node":
        return has("code_nodes", "id = ?", tid)
    if ttype == "code_assignment":
        return has("code_assignments", "code_id = ? AND quote_id = ?", head, rest)
    if ttype == "compare_cell":
        return has("compare_rows", "id = ? AND removed = 0", head) and has("compare_columns", "id = ? AND removed = 0", rest)
    if ttype == "viz":
        return has("visualizations", "slug = ? OR id = ?", tid, tid)
    if kind == "refinement" or ttype in _SOURCE_TARGET_TYPES:
        return has("sources", "? IN (id, slug)", head)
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
        pair = (kind, ttype)

        if pair == ("edit", "item"):
            edit_fields = dict(after)
            qids = edit_fields.pop("quote_ids", None)
            update_item(ws, tid, edit_fields, quote_ids=qids, actor="human")
        elif pair == ("edit", "profile"):
            if ":" not in tid:
                raise ValueError(f"profile proposal target_id must be 'source_id:field', got {tid!r}")
            src_id, field = tid.split(":", 1)
            if "quote_id" in after:
                qid = after["quote_id"]
            else:
                srow = tx.conn.execute("SELECT id FROM sources WHERE id = ? OR slug = ?", (src_id, src_id)).fetchone()
                pf = (
                    tx.fetch_one("source_profile_fields", {"source_id": srow["id"], "field": field})
                    if srow is not None
                    else None
                )
                qid = pf["quote_id"] if pf is not None else None
            set_profile_field(ws, src_id, field, after["value"], quote_id=qid, actor="human")
        elif pair == ("edit", "card"):
            srow = tx.conn.execute("SELECT card_json FROM sources WHERE id = ? OR slug = ?", (tid, tid)).fetchone()
            if srow is None:
                raise LookupError(f"source not found: {tid}")
            raw_card = json.loads(srow["card_json"] or "{}")
            existing_card = raw_card if isinstance(raw_card, dict) else {}
            set_card(ws, tid, {**existing_card, **after}, actor="human")
        elif pair == ("edit", "compare_cell"):
            row_id, _, column_id = tid.partition(":")
            set_cell(ws, row_id, column_id, str(after["value"]), note=str(after.get("note") or ""), evidence=after.get("evidence") or [])
        elif pair == ("edit", "viz"):
            vrow = tx.conn.execute("SELECT * FROM visualizations WHERE slug = ? OR id = ?", (tid, tid)).fetchone()
            if vrow is None:
                raise LookupError(f"visualization not found: {tid}")
            _, final_spec, new_title, new_prompt = _resolve_viz_after(vrow, after)
            ts = now_iso()
            tx.update_row(
                "visualizations",
                {"id": vrow["id"]},
                {
                    "title": new_title,
                    "prompt": new_prompt,
                    "spec_json": dump_json(final_spec),
                    "updated_at": ts,
                },
            )
            promote_record_to_human(tx, "visualizations", {"id": vrow["id"]}, ts=ts)
        elif pair == ("edit", "collections"):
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
        elif pair == ("link", "item"):
            src_item_id = str(after.get("src_item_id") or tid).strip()
            rel = str(after["rel"]).strip()
            dst_item_id = str(after["dst_item_id"]).strip()
            if after.get("action") == "unlink":
                unlink_items(ws, src_item_id, rel, dst_item_id, actor="human")
            else:
                link_items(ws, src_item_id, rel, dst_item_id, actor="human")
        elif pair == ("drop", "item"):
            drop_item(ws, tid, actor="human", _exclude_proposal_id=proposal_id)
        elif pair in (("inclusion", "review_inclusion"), ("inclusion", "inclusion")):
            if ":" not in tid:
                raise ValueError(f"inclusion proposal target_id must be 'review_id:source_id', got {tid!r}")
            raw_rev_id, raw_src_id = tid.split(":", 1)
            decision = str(after["decision"]).strip()
            rev_row = tx.conn.execute(
                "SELECT id, slug, kind FROM reviews WHERE id = ? OR slug = ?",
                (raw_rev_id, raw_rev_id),
            ).fetchone()
            if rev_row is None:
                raise LookupError(f"review not found: {raw_rev_id}")
            if rev_row["kind"] != "review":
                raise ValueError(f"{rev_row['slug']} is a manuscript evaluation, not a literature review")
            src_row = tx.conn.execute(
                "SELECT id FROM sources WHERE id = ? OR slug = ?",
                (raw_src_id, raw_src_id),
            ).fetchone()
            if src_row is None:
                raise LookupError(f"source not found: {raw_src_id}")
            rev_id, src_id = rev_row["id"], src_row["id"]
            require_non_manuscript(tx.conn, src_id, what="review inclusion")
            inc_reason = str(after.get("reason") or row["reason"] or "").strip()
            ts = now_iso()
            if tx.fetch_one("review_inclusions", {"review_id": rev_id, "source_id": src_id}):
                tx.update_row(
                    "review_inclusions",
                    {"review_id": rev_id, "source_id": src_id},
                    {"decision": decision, "reason": inc_reason, "updated_at": ts},
                )
                promote_record_to_human(tx, "review_inclusions", {"review_id": rev_id, "source_id": src_id}, ts=ts)
            else:
                tx.insert_row(
                    "review_inclusions",
                    {
                        "review_id": rev_id,
                        "source_id": src_id,
                        "decision": decision,
                        "reason": inc_reason,
                        "owner": "human",
                        "origin_actor": row["origin_actor"],
                        "origin_model": row["origin_model"],
                        "created_at": ts,
                        "updated_at": ts,
                        "approved_at": ts,
                    },
                    {"review_id": rev_id, "source_id": src_id},
                )
        elif pair in (("refinement", "source_block"), ("refinement", "source")):
            ts = now_iso()
            src_id, block_id, new_text = _parse_refinement_target(tid, after)
            src_row = tx.conn.execute("SELECT * FROM sources WHERE id = ? OR slug = ?", (src_id, src_id)).fetchone()
            if src_row is None:
                raise LookupError(f"source not found for refinement: {tid}")
            sid = src_row["id"]
            require_non_manuscript(tx.conn, sid, what="refinement")
            if block_id and new_text is not None:
                blk = tx.conn.execute(
                    "SELECT * FROM source_blocks WHERE source_id = ? AND block_id = ?",
                    (sid, block_id),
                ).fetchone()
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
                    ph = ", ".join("?" for _ in affected_qids)
                    for ir in tx.conn.execute(
                        f"SELECT DISTINCT i.id, i.check_state FROM item_quotes iq JOIN items i ON i.id = iq.item_id WHERE iq.quote_id IN ({ph})",
                        affected_qids,
                    ).fetchall():
                        if ir["check_state"] == "checked":
                            tx.update_row("items", {"id": ir["id"]}, {"check_state": "expired", "updated_at": ts})
                            _flag_basis_change(tx, ir["id"], "edited")
                    for tbl, pk_cols in (
                        ("source_profile_fields", ("source_id", "field")),
                        ("source_types", ("source_id", "label")),
                        ("source_paper_rqs", ("id",)),
                        ("code_assignments", ("code_id", "quote_id")),
                    ):
                        for r in tx.conn.execute(
                            f"SELECT * FROM {tbl} WHERE quote_id IN ({ph}) AND check_state = 'checked'",
                            affected_qids,
                        ).fetchall():
                            tx.update_row(tbl, {c: r[c] for c in pk_cols}, {"check_state": "expired", "updated_at": ts})
                    for cc in tx.conn.execute(
                        f"SELECT DISTINCT cc.row_id, cc.column_id FROM compare_evidence ce "
                        f"JOIN compare_cells cc ON cc.row_id = ce.row_id AND cc.column_id = ce.column_id "
                        f"WHERE ce.quote_id IN ({ph}) AND cc.check_state = 'checked'",
                        affected_qids,
                    ).fetchall():
                        tx.update_row(
                            "compare_cells",
                            {"row_id": cc["row_id"], "column_id": cc["column_id"]},
                            {"check_state": "expired", "updated_at": ts},
                        )
                    affected_set = set(affected_qids)
                    for cov in tx.conn.execute(
                        "SELECT source_id, rq_id, quote_ids_json FROM source_rq_coverage "
                        "WHERE source_id = ? AND check_state = 'checked'",
                        (sid,),
                    ).fetchall():
                        try:
                            cov_qids = json.loads(cov["quote_ids_json"] or "[]")
                        except Exception:
                            cov_qids = []
                        if isinstance(cov_qids, list) and any(q in affected_set for q in cov_qids):
                            tx.update_row(
                                "source_rq_coverage",
                                {"source_id": cov["source_id"], "rq_id": cov["rq_id"]},
                                {"check_state": "expired", "updated_at": ts},
                            )
                tx.update_row("sources", {"id": sid}, {"updated_at": ts})
            else:
                meta_updates = _extract_refinement_meta(after)
                if meta_updates:
                    meta_updates["updated_at"] = ts
                    tx.update_row("sources", {"id": sid}, meta_updates)
                    updated = promote_record_to_human(tx, "sources", {"id": sid}, ts=ts)
                    if "title" in meta_updates and meta_updates["title"] != src_row["title"]:
                        reindex_source_title(tx, sid, meta_updates["title"])
                    index_source(tx, updated)
        elif pair == ("drop", "code_node"):
            delete_code_node(ws, tid, actor="human")
        elif pair == ("edit", "code_node"):
            kw: dict[str, Any] = {}
            if "name" in after or "label" in after:
                kw["name"] = str(after.get("name") or after.get("label") or "")
            if "definition" in after:
                kw["definition"] = str(after["definition"] or "")
            if "color" in after:
                kw["color"] = str(after["color"] or "")
            if "parent_id" in after:
                kw["parent_id"] = after["parent_id"]
            update_code_node(ws, tid, actor="human", **kw)
        elif pair == ("drop", "code_assignment"):
            if ":" not in tid:
                raise ValueError(f"code_assignment target_id must be 'code_id:quote_id', got {tid!r}")
            cid, qid = tid.split(":", 1)
            unassign_code(ws, cid, qid, actor="human")
        elif pair == ("edit", "code_assignment"):
            if ":" not in tid:
                raise ValueError(f"code_assignment target_id must be 'code_id:quote_id', got {tid!r}")
            cid, qid = tid.split(":", 1)
            to_code = str(after.get("code_id") or cid)
            move_assignment(ws, cid, qid, to_code, note=after.get("note"), actor="human")
        elif pair == ("cluster_label", "cluster"):
            ts = now_iso()
            cid, gref, label = _parse_cluster_target(tid, after)
            cl = tx.conn.execute("SELECT * FROM clusters WHERE id = ? OR slug = ?", (cid, cid)).fetchone()
            if cl is None:
                raise LookupError(f"cluster not found: {cid}")
            if gref:
                groups = json.loads(cl["groups_json"] or "[]")
                grp = _find_cluster_group(groups, gref)
                if grp is None:
                    raise LookupError(f"cluster group not found: {cid}:{gref}")
                grp["name"] = label
                grp["owner"] = "human"
                tx.update_row("clusters", {"id": cl["id"]}, {"groups_json": dump_json(groups), "updated_at": ts})
            else:
                tx.update_row("clusters", {"id": cl["id"]}, {"title": label, "updated_at": ts})
        else:
            raise ValueError(f"unsupported proposal target: {kind}/{ttype}")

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
    return {
        "proposal_id": str(row["id"]),
        "status": str(row["status"]),
        "slug": str(vrow["slug"]),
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
        saved = tx.insert_row(
            "visualizations",
            {
                "id": vid,
                "slug": new_slug,
                "title": proposed_title,
                "scope_json": str(vrow["scope_json"] or "{}"),
                "source_id": vrow["source_id"],
                "collection_id": vrow["collection_id"],
                "prompt": proposed_prompt,
                "spec_json": dump_json(final_spec),
                "owner": "human",
                "origin_actor": "human",
                "origin_model": None,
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
) -> dict[str, Any]:
    """Create, replace, or merge an open collection-suggestion proposal for one paper (deduplicated per paper)."""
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
            pid = short_id(
                "prop",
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

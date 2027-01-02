"""Unified proposal queue: creation, deduplication, enrichment, acceptance, dismissal, and viz previews."""
from __future__ import annotations

import json
from typing import Any

from .. import viz_engine, viz_spec
from ..db import AuthorityError, ManuscriptError, require_non_manuscript
from ..models import Actor, forbid_user_keys, now_iso, short_id
from ._proposal_handlers import (
    ProposalHandler,
    _PROPOSAL_HANDLERS,
    _PROPOSAL_SPEC,
    _SOURCE_TARGET_TYPES,
    _canonical_target_id,
    _default_enriched,
    _exists_source_head,
    _find_cluster_group,
    _find_manuscript_target_error,
    _is_manuscript_source_ref,
    _merged_grading_viz_scope_json,
    _normalize_after,
    _resolve_about_source_id,
    _resolve_viz_after,
    _validate_str_or_str_list,
)
from .collections import _extract_collection_proposal_reason, _get_collection_row, add_to_collection
from .knowledge import BUILTIN_CLAIM_TYPES
from .synthesis import copy_viz_slug, resolve_viz_citation_labels, viz_allowed_dossier_ids, viz_diff_summary
from .workspace import Workspace, dump_json, refuse_remote, valid_slug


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
    try:
        after = json.loads(row["after_json"] or "{}")
    except json.JSONDecodeError as exc:
        raise ValueError(f"proposal 'after' payload is not valid JSON: {exc}") from exc
    _validate_proposal("edit", "viz", str(row["target_id"]), after)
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
        try:
            after = json.loads(prow["after_json"] or "{}")
        except json.JSONDecodeError as exc:
            raise ValueError(f"proposal 'after' payload is not valid JSON: {exc}") from exc
        _validate_proposal("edit", "viz", str(prow["target_id"]), after)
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


def _collection_token_maps(conn: Any) -> tuple[dict[str, str], dict[str, str]]:
    """Return `(id_to_name, name_to_id)` lookup maps for all collections."""
    id_to_name: dict[str, str] = {}
    name_to_id: dict[str, str] = {}
    for r in conn.execute("SELECT id, name FROM collections").fetchall():
        cid, cname = str(r["id"]), str(r["name"])
        id_to_name[cid] = cname
        name_to_id[cname] = cid
    return id_to_name, name_to_id


def _expand_collection_tokens(tokens: set[str], id_to_name: dict[str, str], name_to_id: dict[str, str]) -> set[str]:
    """Expand a set of collection IDs/names so both ID and name match for every referenced collection."""
    out = set(tokens)
    for tok in list(tokens):
        if tok in id_to_name:
            out.add(id_to_name[tok])
        if tok in name_to_id:
            out.add(name_to_id[tok])
    return out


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
        id_to_name, name_to_id = _collection_token_maps(tx.conn)
        if skip_dismissed:
            dismissed_cols: set[str] = set()
            last_dismissed: dict[str, Any] | None = None
            clean_add_expanded = _expand_collection_tokens(set(clean_add), id_to_name, name_to_id)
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
                d_names = _expand_collection_tokens(
                    {str(c).strip() for c in da_list if str(c).strip()},
                    id_to_name,
                    name_to_id,
                )
                if d_names:
                    dismissed_cols.update(d_names)
                    if last_dismissed is None and (d_names & clean_add_expanded):
                        last_dismissed = dict(drow)
            if dismissed_cols:
                remaining_add = [
                    c for c in clean_add
                    if not (_expand_collection_tokens({c}, id_to_name, name_to_id) & dismissed_cols)
                ]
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
                    eff_reason = "; ".join(
                        f"{c}: {clean_reasons[c]}" if c in clean_reasons else c for c in clean_add
                    )[:1000]
        existing = tx.conn.execute(
            "SELECT id, after_json, score FROM proposals WHERE status = 'open' AND kind = 'edit' AND target_type = 'collections' AND target_id = ? LIMIT 1",
            (source_id,),
        ).fetchone()
        if existing is not None:
            try:
                prev_after = json.loads(existing["after_json"] or "{}")
            except ValueError:
                prev_after = {}
            if not isinstance(prev_after, dict):
                prev_after = {}
            if merge:
                cur_member_tokens: set[str] = set()
                for r in tx.conn.execute(
                    """SELECT c.id, c.name FROM source_collections sc
                       JOIN collections c ON c.id = sc.collection_id
                       WHERE sc.source_id = ?""",
                    (source_id,),
                ).fetchall():
                    cur_member_tokens.add(str(r["id"]))
                    cur_member_tokens.add(str(r["name"]))
                raw_prev_add = prev_after.get("add")
                prev_add_list = [raw_prev_add] if isinstance(raw_prev_add, str) else (list(raw_prev_add) if isinstance(raw_prev_add, list) else [])
                prev_add = [
                    id_to_name.get(str(c).strip(), str(c).strip())
                    for c in prev_add_list
                    if str(c).strip() and str(c).strip() not in cur_member_tokens
                ]
                prev_reasons_raw = prev_after.get("reasons") if isinstance(prev_after.get("reasons"), dict) else {}
                prev_reasons_by_name: dict[str, str] = {}
                for rk, rv in prev_reasons_raw.items():
                    if isinstance(rk, str) and isinstance(rv, str) and rv.strip():
                        ck = rk.strip()
                        prev_reasons_by_name[id_to_name.get(ck, ck)] = rv.strip()[:500]
                merged_add = list(dict.fromkeys([*prev_add, *clean_add]))
                merged_reasons: dict[str, str] = {}
                for col_name in merged_add:
                    if col_name in clean_reasons:
                        merged_reasons[col_name] = clean_reasons[col_name]
                    elif col_name in prev_reasons_by_name:
                        merged_reasons[col_name] = prev_reasons_by_name[col_name]
                after_payload = {"add": merged_add}
                if merged_reasons:
                    after_payload["reasons"] = merged_reasons
                eff_reason = "; ".join(
                    f"{c}: {merged_reasons[c]}" if c in merged_reasons else c for c in merged_add
                )[:1000] or eff_reason
                if existing["score"] is not None:
                    eff_score = max(float(existing["score"]), float(eff_score)) if eff_score is not None else float(existing["score"])
            # Preserve any non-conflicting pending `remove` entries on existing open proposals (both merge=True and merge=False)
            raw_prev_rem = prev_after.get("remove")
            prev_rem_list = (
                [raw_prev_rem]
                if isinstance(raw_prev_rem, str)
                else (list(raw_prev_rem) if isinstance(raw_prev_rem, list) else [])
            )
            final_add_tokens = _expand_collection_tokens(
                set(after_payload.get("add") or []), id_to_name, name_to_id
            )
            clean_prev_rem = list(
                dict.fromkeys(
                    str(c).strip()
                    for c in prev_rem_list
                    if str(c).strip() and str(c).strip() not in final_add_tokens
                )
            )
            if clean_prev_rem:
                after_payload["remove"] = clean_prev_rem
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


def _prune_collection_from_proposal(
    tx: Any,
    prow: dict[str, Any],
    target_tokens: set[str],
    col_name: str,
    *,
    terminal_status: str,
    ts: str,
) -> tuple[bool, bool]:
    """Remove `target_tokens` from an open edit/collections proposal, resolving it if nothing remains."""
    try:
        after = json.loads(prow.get("after_json") or "{}")
    except Exception:
        return False, False
    if not isinstance(after, dict):
        return False, False
    try:
        add_list = _validate_str_or_str_list(after.get("add"), "collections proposal 'add'")
        rem_list = _validate_str_or_str_list(after.get("remove"), "collections proposal 'remove'")
    except ValueError:
        return False, False
    if not any(c in target_tokens for c in add_list):
        return False, False
    remaining_add = [c for c in add_list if c not in target_tokens]
    if not remaining_add and not rem_list:
        upd: dict[str, Any] = {"status": terminal_status, "resolved_at": ts}
        if terminal_status == "dismissed" and col_name not in add_list:
            upd["after_json"] = dump_json({"add": [col_name]})
        tx.update_row("proposals", {"id": prow["id"]}, upd)
        return True, True
    id_to_name, name_to_id = _collection_token_maps(tx.conn)
    rem_tokens = _expand_collection_tokens(set(remaining_add), id_to_name, name_to_id)
    reasons_raw = after.get("reasons") if isinstance(after.get("reasons"), dict) else {}
    rem_reasons: dict[str, str] = {}
    for k, v in reasons_raw.items():
        if not isinstance(k, str) or not isinstance(v, str) or not v.strip():
            continue
        ck = k.strip()
        if ck in rem_tokens:
            rem_reasons[ck] = v.strip()
    next_after: dict[str, Any] = {}
    if remaining_add:
        next_after["add"] = remaining_add
    if rem_reasons:
        next_after["reasons"] = rem_reasons
    if rem_list:
        next_after["remove"] = rem_list
    if remaining_add:
        parts: list[str] = []
        for c in remaining_add:
            rtxt = rem_reasons.get(c) or rem_reasons.get(id_to_name.get(c, "")) or rem_reasons.get(name_to_id.get(c, ""))
            label = id_to_name.get(c, c)
            parts.append(f"{label}: {rtxt}" if rtxt else label)
        next_reason = "; ".join(parts)[:1000]
    else:
        next_reason = str(prow.get("reason") or "")
    tx.update_row(
        "proposals",
        {"id": prow["id"]},
        {"after_json": dump_json(next_after), "reason": next_reason},
    )
    return True, False


def resolve_collection_proposal(
    ws: Workspace,
    collection_ref: str,
    proposal_id: str,
    *,
    decision: str,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Approve or exclude one collection's proposed addition without clobbering sibling collection suggestions."""
    if actor != "human":
        raise AuthorityError("resolving collection proposals is human-only")
    if decision not in ("approve", "exclude"):
        raise ValueError(f"decision must be 'approve' or 'exclude', got {decision!r}")

    ts = now_iso()
    terminal_status = "accepted" if decision == "approve" else "dismissed"
    with ws.db.transaction(
        actor="human",
        tool=f"collection_proposal_{decision}",
        summary=f"{decision} collection proposal {proposal_id}",
    ) as tx:
        col = _get_collection_row(ws, collection_ref)
        col_id = str(col["id"])
        col_name = str(col["name"])
        target_tokens = {col_name, col_id}

        prow = tx.fetch_one("proposals", {"id": proposal_id})
        if prow is None:
            raise LookupError(f"proposal not found: {proposal_id}")
        if prow["status"] != "open":
            raise ValueError(f"proposal {proposal_id} is already {prow['status']}")
        if prow["kind"] != "edit" or prow["target_type"] != "collections":
            raise ValueError(f"proposal {proposal_id} is not a collection proposal")

        srow = tx.conn.execute(
            "SELECT id, slug FROM sources WHERE id = ? OR slug = ?",
            (prow["target_id"], prow["target_id"]),
        ).fetchone()
        if srow is None:
            raise LookupError(f"source not found: {prow['target_id']}")
        source_id = str(srow["id"])
        source_slug = str(srow["slug"])
        require_non_manuscript(tx.conn, source_id, what="collections")

        try:
            after = json.loads(prow["after_json"] or "{}")
        except json.JSONDecodeError as exc:
            raise ValueError(f"proposal 'after' payload is not valid JSON: {exc}") from exc
        if not isinstance(after, dict):
            raise ValueError("proposal 'after' payload must be a JSON object")
        add_list = _validate_str_or_str_list(after.get("add"), "collections proposal 'add'")
        if not any(c in target_tokens for c in add_list):
            raise ValueError(f"proposal {proposal_id} does not propose adding to {col_name}")

        reason_txt = _extract_collection_proposal_reason(prow, after, add_list, col_name, col_id)
        if decision == "approve":
            add_to_collection(ws, source_id, col_name, reason=reason_txt or None, actor="human")

        _, fully_resolved = _prune_collection_from_proposal(
            tx, prow, target_tokens, col_name, terminal_status=terminal_status, ts=ts,
        )

        # Also prune duplicate open edit/collections proposals for the same (source, collection)
        sibling_rows = [
            dict(r)
            for r in tx.conn.execute(
                "SELECT * FROM proposals WHERE status = 'open' AND kind = 'edit' AND target_type = 'collections' "
                "AND (target_id = ? OR target_id = ?) AND id != ?",
                (source_id, source_slug, proposal_id),
            ).fetchall()
        ]
        for sprop in sibling_rows:
            _prune_collection_from_proposal(
                tx, sprop, target_tokens, col_name, terminal_status=terminal_status, ts=ts,
            )

        if decision == "exclude" and not fully_resolved:
            # Record a dismissed entry for this specific collection so skip_dismissed=True skips re-suggesting it.
            dismissed_after = {"add": [col_name]}
            pid = _next_proposal_id(
                tx,
                {"kind": "edit", "target_type": "collections", "target_id": source_id, "after": dismissed_after, "ts": ts},
            )
            tx.insert_row(
                "proposals",
                {
                    "id": pid,
                    "kind": "edit",
                    "target_type": "collections",
                    "target_id": source_id,
                    "before_json": None,
                    "after_json": dump_json(dismissed_after),
                    "reason": reason_txt or col_name,
                    "score": prow.get("score"),
                    "status": "dismissed",
                    "origin_actor": prow.get("origin_actor") or "agent",
                    "origin_model": prow.get("origin_model"),
                    "created_at": ts,
                    "resolved_at": ts,
                },
                {"id": pid},
            )

    return {
        "proposal_id": proposal_id,
        "collection_id": col_id,
        "collection_name": col_name,
        "source_id": source_id,
        "decision": decision,
        "status": terminal_status,
        "proposal_still_open": not fully_resolved,
    }

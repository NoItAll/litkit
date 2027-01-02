"""Multi-RQ literature reviews, blind second-reader grids, rubrics, and manuscript evaluations."""
from __future__ import annotations

from collections import defaultdict
import json
from typing import Any

from ..db import AuthorityError, JSON_EACH_SQL, json_id_array, promote_record_to_human, require_non_manuscript, require_write_permission
from ..models import Actor, PROFILE_FIELDS, canonical_digest, forbid_user_keys, new_provenance, now_iso, short_id
from . import citations as citations_svc, screening
from ._cascades import delete_review_rows
from .knowledge import STANCES, _hydrate_items, add_objection, list_items, verify_quote_in_source
from .sources import format_page_ref, get_source, list_sources, resolve_source_page_labels
from .workspace import Workspace, dump_json, refuse_remote, unique_slug, valid_slug

DEFAULT_RUBRIC_TEMPLATES: dict[str, dict[str, Any]] = {
    "expose-standard": {
        "title": "Exposée Assessment",
        "scale": ["Strong", "Acceptable", "Needs revision", "Missing"],
        "criteria": [
            {"key": "problem_gap", "label": "Problem statement & research gap", "description": "Clear motivation and well-grounded gap in the literature."},
            {"key": "rqs", "label": "Research questions & scope", "description": "Focused, answerable RQs aligned with the topic."},
            {"key": "literature", "label": "Literature grounding & citation fidelity", "description": "Key prior work accurately represented and cited."},
            {"key": "methodology", "label": "Planned methodology & feasibility", "description": "Appropriate design, sampling, analysis, and realistic timeline."},
            {"key": "structure", "label": "Clarity, structure & academic style", "description": "Coherent argument and clean formal presentation."},
        ],
    },
    "thesis-standard": {
        "title": "Thesis / Manuscript Grading",
        "scale": ["1.0", "1.3", "1.7", "2.0", "2.3", "2.7", "3.0", "3.3", "3.7", "4.0", "5.0"],
        "criteria": [
            {"key": "rqs_theory", "label": "Research questions & theoretical framing", "description": "Clear objectives grounded in relevant theory."},
            {"key": "literature_citations", "label": "Literature review & citation accuracy", "description": "Comprehensive, critical synthesis with accurate citations."},
            {"key": "methods_rigor", "label": "Methodology & execution rigor", "description": "Transparent, appropriate data collection and analysis."},
            {"key": "results_evidence", "label": "Results & empirical grounding", "description": "Claims backed by data, tables, or attached materials."},
            {"key": "discussion_limits", "label": "Discussion, contribution & limitations", "description": "Balanced interpretation without overclaiming."},
            {"key": "writing_form", "label": "Academic writing & formal quality", "description": "Structure, clarity, figures, and bibliography hygiene."},
        ],
    },
    "artifacts-interviews": {
        "title": "Intermediate Artifacts (Interviews / Data)",
        "scale": ["Ready", "Minor revisions", "Major revisions", "Insufficient"],
        "criteria": [
            {"key": "guide_alignment", "label": "Alignment with interview guide / RQs", "description": "Core questions covered cleanly across participants."},
            {"key": "interview_quality", "label": "Interview technique & neutrality", "description": "Non-leading prompts, adequate probing and follow-ups."},
            {"key": "data_hygiene", "label": "Transcription, coding & anonymization", "description": "Consistent formatting, clear speaker labels, no PII leaks."},
            {"key": "saturation_depth", "label": "Depth & analytic readiness", "description": "Sufficient richness to support the planned analysis."},
        ],
    },
}


_VALID_DOC_TYPES = frozenset({"expose", "manuscript", "thesis", "artifacts", "other"})


def _validate_review_columns(columns: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Validate review column definitions (profile columns must reference canonical PROFILE_FIELDS)."""
    cleaned: list[dict[str, Any]] = []
    for col in columns:
        if not isinstance(col, dict):
            raise ValueError("each review column must be an object")
        key = str(col.get("key") or "").strip()
        if not key:
            raise ValueError("review column key cannot be empty")
        if col.get("kind") == "profile" and key not in PROFILE_FIELDS:
            raise ValueError(
                f"unknown profile column key {key!r}; expected one of {', '.join(PROFILE_FIELDS)}"
            )
        raw_criteria = col.get("criteria")
        if raw_criteria is not None and not isinstance(raw_criteria, str):
            raise ValueError("review column criteria must be a string")
        entry = {**col, "key": key}
        clean_criteria = (raw_criteria or "").strip()[:500]
        if clean_criteria:
            entry["criteria"] = clean_criteria
        else:
            entry.pop("criteria", None)
        cleaned.append(entry)
    return cleaned


def _unique_review_slug(conn: Any, base: str) -> str:
    """Return a unique slug in `reviews`, reserving 'rubrics' and suffixing -2, -3, ... on collision."""
    return unique_slug(
        conn,
        "reviews",
        base,
        id_prefix="rev",
        reserved=("rubrics",),
        max_prefix=44,
        preserve_initial=True,
        fallback="review",
    )


def create_review(
    ws: Workspace,
    slug: str,
    *,
    title: str,
    kind: str = "review",
    scope: dict[str, Any] | None = None,
    criteria: dict[str, list[str]] | None = None,
    columns: list[dict[str, Any]] | None = None,
    questions: list[str] | None = None,
    appraisal: bool = False,
    manuscript_source_id: str | None = None,
    rubric_id: str | None = None,
    draft_label: str = "",
    doc_type: str = "manuscript",
    actor: Actor = "human",
    session_id: str | None = None,
) -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("creating reviews or evaluations is human-only")
    clean_slug = valid_slug(slug)
    if kind not in ("review", "evaluation"):
        raise ValueError("kind must be review or evaluation")
    resolved_ms_id: str | None = None
    if kind == "evaluation":
        if not manuscript_source_id or not str(manuscript_source_id).strip():
            raise ValueError("evaluation requires manuscript_source_id")
        ms_row = ws.db.conn.execute(
            "SELECT id, kind, parent_source_id FROM sources WHERE id = ? OR slug = ?",
            (manuscript_source_id, manuscript_source_id),
        ).fetchone()
        if ms_row is None:
            raise LookupError(f"manuscript source not found: {manuscript_source_id}")
        if ms_row["kind"] != "manuscript":
            raise ValueError(f"evaluation requires a manuscript source, got kind={ms_row['kind']!r}")
        if ms_row["parent_source_id"] is not None:
            raise ValueError("evaluation requires a root manuscript source, not an attachment")
        resolved_ms_id = ms_row["id"]
    elif manuscript_source_id is not None and str(manuscript_source_id).strip():
        raise ValueError("literature review cannot have a manuscript_source_id")
    if doc_type not in _VALID_DOC_TYPES:
        raise ValueError(f"invalid doc_type: {doc_type!r}")
    resolved_rubric_id = _resolve_rubric_id(ws, rubric_id)
    resolved_cols = (
        _validate_review_columns(list(columns))
        if columns
        else [{"key": f, "kind": "profile"} for f in PROFILE_FIELDS]
    )
    ts = now_iso()
    with ws.db.transaction(actor=actor, session_id=session_id, tool="review_new", summary=f"{kind} {clean_slug}") as tx:
        final_slug = _unique_review_slug(tx.conn, clean_slug)
        rid = short_id("rev", final_slug)
        tx.insert_row(
            "reviews",
            {
                "id": rid,
                "slug": final_slug,
                "kind": kind,
                "title": title.strip() or final_slug,
                "scope_json": dump_json(scope or {}),
                "criteria_json": dump_json(criteria or {}),
                "columns_json": dump_json(resolved_cols),
                "questions_json": dump_json(questions or []),
                "leads_json": "[]",
                "appraisal": 1 if appraisal else 0,
                "manuscript_source_id": resolved_ms_id,
                "rubric_id": resolved_rubric_id,
                "draft_label": draft_label,
                "doc_type": doc_type,
                "overall_grade": "",
                "overall_comment": "",
                "created_at": ts,
                "updated_at": ts,
            },
            {"id": rid},
        )
    return get_review(ws, rid)


def _resolve_rubric_id(ws: Workspace, rubric_id: str | None) -> str | None:
    if rubric_id is None:
        return None
    clean_rubric = rubric_id.strip()
    if not clean_rubric:
        return None
    rrow = ws.db.conn.execute("SELECT id FROM rubrics WHERE id = ? OR slug = ?", (clean_rubric, clean_rubric)).fetchone()
    if rrow is None:
        raise LookupError(f"rubric not found: {clean_rubric}")
    return str(rrow["id"])


def _hydrate_review(row: dict[str, Any]) -> dict[str, Any]:
    return {
        **row,
        "scope": json.loads(row["scope_json"] or "{}"),
        "criteria": json.loads(row["criteria_json"] or "{}"),
        "columns": json.loads(row["columns_json"] or "[]"),
        "questions": json.loads(row["questions_json"] or "[]"),
        "appraisal": bool(row["appraisal"]),
    }


def list_reviews(
    ws: Workspace,
    *,
    kind: str | None = None,
    with_included_counts: bool = False,
) -> list[dict[str, Any]]:
    """List reviews/evaluations; enforces manuscript_source_id IS NULL when kind == 'review'."""
    clauses: list[str] = []
    params: list[Any] = []
    if kind is not None:
        if kind not in ("review", "evaluation"):
            raise ValueError("kind must be review or evaluation")
        clauses.append("kind = ?")
        params.append(kind)
        if kind == "review":
            clauses.append("manuscript_source_id IS NULL")
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    order = "ORDER BY updated_at DESC, id ASC" if with_included_counts else "ORDER BY created_at DESC, id ASC"
    rows = ws.db.conn.execute(f"SELECT * FROM reviews {where} {order}", params).fetchall()
    inc_counts: dict[str, int] = {}
    if with_included_counts:
        inc_counts = {
            str(r["review_id"]): int(r["cnt"] or 0)
            for r in ws.db.conn.execute(
                "SELECT review_id, COUNT(*) AS cnt FROM review_inclusions WHERE decision = 'include' AND owner = 'human' GROUP BY review_id"
            ).fetchall()
        }
    out: list[dict[str, Any]] = []
    for r in rows:
        d = _hydrate_review(dict(r))
        if with_included_counts:
            d["included_count"] = inc_counts.get(str(d["id"]), 0)
        out.append(d)
    return out


def get_review(ws: Workspace, ref: str) -> dict[str, Any]:
    row = ws.db.conn.execute("SELECT * FROM reviews WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"review not found: {ref}")
    return _hydrate_review(dict(row))


def _collect_review_meta_updates(
    ws: Workspace, *, ts: str, title: str | None = None, doc_type: str | None = None,
    draft_label: str | None = None, rubric_id: str | None = None,
    overall_grade: str | None = None, overall_comment: str | None = None,
) -> dict[str, Any]:
    updates: dict[str, Any] = {"updated_at": ts}
    if title is not None:
        if not (clean := title.strip()):
            raise ValueError("title cannot be empty")
        updates["title"] = clean
    if doc_type is not None:
        if doc_type not in _VALID_DOC_TYPES:
            raise ValueError(f"invalid doc_type: {doc_type!r}")
        updates["doc_type"] = doc_type
    if draft_label is not None:
        updates["draft_label"] = draft_label.strip()
    if overall_grade is not None:
        updates["overall_grade"] = overall_grade.strip()
    if overall_comment is not None:
        updates["overall_comment"] = overall_comment.strip()
    if rubric_id is not None:
        updates["rubric_id"] = _resolve_rubric_id(ws, rubric_id)
    return updates


def update_review(
    ws: Workspace,
    ref: str,
    *,
    title: str | None = None,
    questions: list[str] | None = None,
    criteria: dict[str, Any] | None = None,
    columns: list[dict[str, Any]] | None = None,
    appraisal: bool | None = None,
    scope: dict[str, Any] | None = None,
    rubric_id: str | None = None,
    doc_type: str | None = None,
    draft_label: str | None = None,
    overall_grade: str | None = None,
    overall_comment: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Update a literature review or manuscript evaluation's metadata, rubric, or overall grade (human-only)."""
    if actor != "human":
        raise AuthorityError("updating a review is human-only")
    rev = get_review(ws, ref)
    updates = _collect_review_meta_updates(
        ws, ts=now_iso(), title=title, doc_type=doc_type, draft_label=draft_label,
        rubric_id=rubric_id, overall_grade=overall_grade, overall_comment=overall_comment,
    )
    if questions is not None:
        updates["questions_json"] = dump_json(list(questions))
    if criteria is not None:
        updates["criteria_json"] = dump_json(criteria)
    if columns is not None:
        updates["columns_json"] = dump_json(_validate_review_columns(list(columns)))
    if appraisal is not None:
        updates["appraisal"] = 1 if appraisal else 0
    if scope is not None:
        updates["scope_json"] = dump_json(scope)
    with ws.db.transaction(actor="human", tool="review_update", summary=f"update {rev['slug']}") as tx:
        tx.update_row("reviews", {"id": rev["id"]}, updates)
        if rev["kind"] == "evaluation" and rev.get("manuscript_source_id") and title is not None:
            tx.update_row("sources", {"id": rev["manuscript_source_id"]}, {"title": updates["title"], "updated_at": updates["updated_at"]})
    return get_review(ws, rev["id"])


def delete_review(ws: Workspace, ref: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete a literature review (human-only), keeping its findings with review_id cleared. Refuses evaluations."""
    if actor != "human":
        raise AuthorityError("deleting reviews is human-only")
    rev = get_review(ws, ref)
    if rev["kind"] != "review" or rev.get("manuscript_source_id"):
        raise ValueError("only literature reviews can be deleted here; delete grading dossiers via dossiers")
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="review_delete", summary=f"delete review {rev['slug']}") as tx:
        cleared_items, deleted_inclusions = delete_review_rows(tx, rev["id"], clear_review_col=True, ts=ts)
    return {
        "deleted": True,
        "id": rev["id"],
        "slug": rev["slug"],
        "cleared_items": cleared_items,
        "deleted_inclusions": deleted_inclusions,
    }


def update_evaluation_meta(
    ws: Workspace,
    ref: str,
    *,
    title: str | None = None,
    follows_source_id: str | None = None,
    clear_follows: bool = False,
    doc_type: str | None = None,
    draft_label: str | None = None,
    rubric_id: str | None = None,
    overall_grade: str | None = None,
    overall_comment: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Update a grading evaluation's title, follows-draft link, and metadata (human-only)."""
    if actor != "human":
        raise AuthorityError("updating an evaluation is human-only")
    rev = _resolve_evaluation_row(ws, ref)
    ts = now_iso()
    rev_updates = _collect_review_meta_updates(
        ws, ts=ts, title=title, doc_type=doc_type, draft_label=draft_label,
        rubric_id=rubric_id, overall_grade=overall_grade, overall_comment=overall_comment,
    )

    ms_id = rev.get("manuscript_source_id")
    src_updates: dict[str, Any] = {}
    if title is not None and ms_id:
        src_updates["title"] = rev_updates["title"]

    if clear_follows or (follows_source_id is not None and not str(follows_source_id).strip()):
        if ms_id:
            src_updates["follows_source_id"] = None
    elif follows_source_id is not None:
        if not ms_id:
            raise ValueError("evaluation has no linked manuscript source")
        raw_follow = str(follows_source_id).strip()
        fsrc = ws.db.conn.execute(
            "SELECT id, kind, parent_source_id FROM sources WHERE id = ? OR slug = ?",
            (raw_follow, raw_follow),
        ).fetchone()
        if fsrc is None:
            fev = ws.db.conn.execute(
                "SELECT manuscript_source_id FROM reviews WHERE kind = 'evaluation' AND (id = ? OR slug = ?)",
                (raw_follow, raw_follow),
            ).fetchone()
            if fev and fev["manuscript_source_id"]:
                fsrc = ws.db.conn.execute(
                    "SELECT id, kind, parent_source_id FROM sources WHERE id = ?",
                    (fev["manuscript_source_id"],),
                ).fetchone()
        if fsrc is None:
            raise LookupError(f"previous draft not found: {follows_source_id}")
        if fsrc["kind"] != "manuscript" or fsrc["parent_source_id"] is not None:
            raise ValueError("follows_source_id must reference a top-level manuscript dossier")
        target_ms_id = str(fsrc["id"])
        if target_ms_id == ms_id:
            raise ValueError("a manuscript dossier cannot follow itself")
        cur = target_ms_id
        seen = {ms_id}
        while cur:
            if cur in seen:
                raise ValueError("circular draft follow chain is not allowed")
            seen.add(cur)
            prow = ws.db.conn.execute("SELECT follows_source_id FROM sources WHERE id = ?", (cur,)).fetchone()
            cur = str(prow["follows_source_id"]) if (prow and prow["follows_source_id"]) else ""
        src_updates["follows_source_id"] = target_ms_id

    with ws.db.transaction(actor="human", tool="eval_meta_update", summary=f"update evaluation {rev['slug']}") as tx:
        tx.update_row("reviews", {"id": rev["id"]}, rev_updates)
        if ms_id and src_updates:
            src_updates["updated_at"] = ts
            tx.update_row("sources", {"id": ms_id}, src_updates)
    return get_evaluation(ws, rev["id"])


def upsert_review_inclusion(
    tx: Any,
    review_id: str,
    source_id: str,
    decision: str,
    *,
    reason: str = "",
    actor: Actor = "human",
    origin_actor: Actor | None = None,
    model: str | None = None,
    entity_label: str = "",
    ts: str | None = None,
) -> dict[str, Any]:
    """Insert or update a `review_inclusions` row inside an active transaction, promoting when human."""
    prov = new_provenance(actor, model, ts=ts)
    eff_origin_actor = origin_actor if origin_actor is not None else prov.origin_actor
    eff_origin_model = (model or "").strip() or None if eff_origin_actor == "agent" else prov.origin_model
    pk = {"review_id": review_id, "source_id": source_id}
    existing = tx.fetch_one("review_inclusions", pk)
    if existing:
        require_write_permission(existing, actor, entity=entity_label or f"inclusion {review_id}:{source_id}")
        row = tx.update_row(
            "review_inclusions",
            pk,
            {"decision": decision, "reason": reason, "updated_at": prov.updated_at},
        )
        if actor == "human":
            row = promote_record_to_human(tx, "review_inclusions", pk, ts=prov.updated_at)
        return row
    return tx.insert_row(
        "review_inclusions",
        {
            "review_id": review_id,
            "source_id": source_id,
            "decision": decision,
            "reason": reason,
            "owner": prov.owner,
            "origin_actor": eff_origin_actor,
            "origin_model": eff_origin_model,
            "created_at": prov.created_at,
            "updated_at": prov.updated_at,
            "approved_at": prov.approved_at,
        },
        pk,
    )


def set_inclusion(
    ws: Workspace,
    review_ref: str,
    source_ref: str,
    decision: str,
    *,
    reason: str = "",
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    if decision not in ("include", "exclude", "maybe"):
        raise ValueError("decision must be include, exclude, or maybe")
    rev = get_review(ws, review_ref)
    if rev["kind"] != "review":
        raise ValueError(f"{rev['slug']} is a manuscript evaluation, not a literature review")
    src = get_source(ws, source_ref)
    require_non_manuscript(ws.db.conn, src["id"], what="review inclusion")
    clean_reason = reason.strip()
    if clean_reason:
        refuse_remote({"reason": clean_reason}, where="set_inclusion")
    with ws.db.transaction(actor=actor, session_id=session_id, tool="review_include", summary=f"include {src['slug']}={decision}") as tx:
        return upsert_review_inclusion(
            tx,
            rev["id"],
            src["id"],
            decision,
            reason=clean_reason,
            actor=actor,
            model=model,
            entity_label=f"inclusion {rev['slug']}:{src['slug']}",
        )


def _load_review_syntheses_and_questions(ws: Workspace, rev: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    q_list = [str(q) for q in rev["questions"] if str(q)]
    q_stmt_map: dict[str, str] = {}
    if q_list:
        q_json = json_id_array(q_list)
        for qr in ws.db.conn.execute(
            f"SELECT id, statement FROM items WHERE id IN ({JSON_EACH_SQL})",
            (q_json,),
        ).fetchall():
            q_stmt_map[str(qr["id"])] = str(qr["statement"] or "")
        syn_rows = ws.db.conn.execute(
            f"""SELECT DISTINCT i.* FROM items i
               LEFT JOIN item_relations r ON r.src_item_id = i.id AND r.rel = 'answers'
               WHERE i.kind = 'synthesized' AND i.retracted = 0 AND i.check_state != 'rejected'
                 AND (i.review_id = ? OR (i.review_id IS NULL AND r.dst_item_id IN ({JSON_EACH_SQL})))
               ORDER BY i.created_at DESC, i.id""",
            (rev["id"], q_json),
        ).fetchall()
    else:
        syn_rows = ws.db.conn.execute(
            """SELECT * FROM items
               WHERE kind = 'synthesized' AND retracted = 0 AND check_state != 'rejected' AND review_id = ?
               ORDER BY created_at DESC, id""",
            (rev["id"],),
        ).fetchall()
    syntheses = _hydrate_items(ws, [dict(r) for r in syn_rows]) if syn_rows else []
    question_labels = [{"id": q, "statement": q_stmt_map.get(q) or q} for q in q_list]
    return syntheses, question_labels


def _load_grid_source_data(
    ws: Workspace,
    included_ids: list[str],
    *,
    include_critiques: bool,
) -> tuple[
    dict[str, dict[str, Any]],
    dict[str, dict[str, dict[str, Any]]],
    dict[str, dict[str, Any]],
    dict[str, list[dict[str, Any]]],
]:
    src_by_id: dict[str, dict[str, Any]] = {}
    profile_by_src: dict[str, dict[str, dict[str, Any]]] = {}
    profile_quotes_by_id: dict[str, dict[str, Any]] = {}
    critiques_by_src: dict[str, list[dict[str, Any]]] = {}
    if not included_ids:
        return src_by_id, profile_by_src, profile_quotes_by_id, critiques_by_src
    inc_json = json_id_array(included_ids)
    for sr in ws.db.conn.execute(
        f"SELECT id, slug, title, authors_json, year FROM sources WHERE id IN ({JSON_EACH_SQL})",
        (inc_json,),
    ).fetchall():
        src_by_id[sr["id"]] = dict(sr)
    for pr in ws.db.conn.execute(
        f"SELECT source_id, field, value, owner, check_state, check_note, quote_id "
        f"FROM source_profile_fields WHERE source_id IN ({JSON_EACH_SQL})",
        (inc_json,),
    ).fetchall():
        profile_by_src.setdefault(pr["source_id"], {})[pr["field"]] = dict(pr)
    profile_quote_ids = list({
        str(pf["quote_id"])
        for fmap in profile_by_src.values()
        for pf in fmap.values()
        if pf.get("quote_id")
    })
    if profile_quote_ids:
        pq_json = json_id_array(profile_quote_ids)
        for qr in ws.db.conn.execute(
            f"""SELECT q.id, q.text, q.page, q.block_id, q.locator, q.lines_json, s.pages, s.page_labels_json, s.page_offset
                FROM quotes q JOIN sources s ON s.id = q.source_id
                WHERE q.id IN ({JSON_EACH_SQL})""",
            (pq_json,),
        ).fetchall():
            qd = dict(qr)
            try:
                qlines = json.loads(qd["lines_json"]) if qd.get("lines_json") else None
            except (TypeError, ValueError):
                qlines = None
            page_ref = format_page_ref(qd.get("page"), resolve_source_page_labels(qd)) or None
            profile_quotes_by_id[str(qd["id"])] = {
                "id": qd["id"],
                "text": qd["text"],
                "page": qd["page"],
                "page_ref": page_ref,
                "block_id": qd["block_id"],
                "locator": qd["locator"],
                "lines": qlines,
            }
    if include_critiques:
        for cr in ws.db.conn.execute(
            f"""SELECT id, source_id, text, page, lines_json, speaker, locator, note, owner, check_state, created_at
               FROM quotes
               WHERE source_id IN ({JSON_EACH_SQL}) AND label = 'critique' AND check_state != 'rejected'
               ORDER BY COALESCE(page, 999999), created_at, id""",
            (inc_json,),
        ).fetchall():
            cd = dict(cr)
            cd["lines"] = json.loads(cd["lines_json"]) if cd.get("lines_json") else None
            critiques_by_src.setdefault(cr["source_id"], []).append(cd)
    return src_by_id, profile_by_src, profile_quotes_by_id, critiques_by_src


def _build_grid_rows(
    rev: dict[str, Any],
    included_ids: list[str],
    src_by_id: dict[str, dict[str, Any]],
    profile_by_src: dict[str, dict[str, dict[str, Any]]],
    profile_quotes_by_id: dict[str, dict[str, Any]],
    findings_by_cell: dict[tuple[str, str], list[dict[str, Any]]],
    critiques_by_src: dict[str, list[dict[str, Any]]],
    *,
    include_critiques: bool,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for sid in included_ids:
        src = src_by_id.get(sid)
        if src is None:
            continue
        prof_map = profile_by_src.get(sid, {})
        cells: dict[str, Any] = {}
        for col in rev["columns"]:
            ckey = col["key"]
            if col.get("kind") == "profile":
                pf = prof_map.get(ckey)
                qid = pf.get("quote_id") if pf else None
                cells[ckey] = (
                    {
                        "value": pf["value"],
                        "owner": pf["owner"],
                        "check_state": pf["check_state"],
                        "check_note": pf.get("check_note") or "",
                        "quote_id": qid,
                        "quote": profile_quotes_by_id.get(str(qid)) if qid else None,
                    }
                    if pf
                    else None
                )
            else:
                cells[ckey] = findings_by_cell.get((sid, ckey), [])
        row_entry: dict[str, Any] = {
            "source_id": sid,
            "slug": src["slug"],
            "title": src["title"],
            "authors": json.loads(src["authors_json"] or "[]"),
            "year": src["year"],
            "cells": cells,
        }
        if include_critiques:
            row_entry["critiques"] = critiques_by_src.get(sid, [])
        rows.append(row_entry)
    return rows


def review_grid(
    ws: Workspace,
    review_ref: str,
    *,
    include_abstracts: bool = False,
    include_critiques: bool = False,
) -> dict[str, Any]:
    """Assemble multi-RQ review grid over human-included sources only (agent proposals excluded)."""
    rev = get_review(ws, review_ref)
    if rev["kind"] != "review":
        raise ValueError(f"{rev['slug']} is a manuscript evaluation, not a literature review")
    inclusions = [
        dict(r)
        for r in ws.db.conn.execute(
            "SELECT * FROM review_inclusions WHERE review_id = ? ORDER BY source_id",
            (rev["id"],),
        ).fetchall()
    ]
    included_ids = [i["source_id"] for i in inclusions if i["decision"] == "include" and i["owner"] == "human"]
    findings_by_cell: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    if included_ids:
        for f in list_items(ws, kind="finding", review_id=rev["id"], active_only=True):
            if f.get("source_id"):
                findings_by_cell[(str(f["source_id"]), str(f.get("review_col") or ""))].append(f)

    syntheses, question_labels = _load_review_syntheses_and_questions(ws, rev)
    src_by_id, profile_by_src, profile_quotes_by_id, critiques_by_src = _load_grid_source_data(
        ws, included_ids, include_critiques=include_critiques
    )
    rows = _build_grid_rows(
        rev, included_ids, src_by_id, profile_by_src, profile_quotes_by_id,
        findings_by_cell, critiques_by_src, include_critiques=include_critiques,
    )
    blind_rows = ws.db.conn.execute(
        "SELECT b.source_id, b.stance, b.cells_json, b.updated_at FROM blind_extractions b "
        "JOIN review_inclusions ri ON ri.review_id = b.review_id AND ri.source_id = b.source_id "
        "WHERE b.review_id = ? AND ri.decision = 'include' AND ri.owner = 'human' ORDER BY b.source_id",
        (rev["id"],),
    ).fetchall()
    blind_extractions = [
        {
            "source_id": br["source_id"],
            "stance": br["stance"] or "",
            "cells": json.loads(br["cells_json"] or "{}"),
            "updated_at": br["updated_at"],
        }
        for br in blind_rows
    ]
    out: dict[str, Any] = {
        "review": rev,
        "question_labels": question_labels,
        "inclusions": inclusions,
        "rows": rows,
        "syntheses": syntheses,
        "blind_count": len(blind_extractions),
        "blind_extractions": blind_extractions,
    }
    if include_abstracts:
        out["abstracts"] = screening.get_abstracts_by_source(ws, allow_fallback=False)
    return out


def blind_review_metadata(ws: Workspace, review_ref: str) -> dict[str, Any]:
    """Return ONLY questions, columns, and human-included paper IDs/slugs (zero first-reader cells or syntheses)."""
    rev = get_review(ws, review_ref)
    if rev["kind"] != "review":
        raise ValueError(f"{rev['slug']} is not a literature review")
    rows = ws.db.conn.execute(
        "SELECT s.id, s.slug, s.title "
        "FROM review_inclusions ri JOIN sources s ON s.id = ri.source_id "
        "WHERE ri.review_id = ? AND ri.decision = 'include' AND ri.owner = 'human' AND s.kind != 'manuscript' "
        "ORDER BY ri.source_id",
        (rev["id"],),
    ).fetchall()
    included = [{"source_id": r["id"], "slug": r["slug"], "title": r["title"]} for r in rows]
    return {
        "review_id": rev["id"],
        "slug": rev["slug"],
        "title": rev["title"],
        "questions": rev["questions"],
        "columns": rev["columns"],
        "included_sources": included,
    }


def _hydrate_rubric(row: Any) -> dict[str, Any]:
    return {
        **dict(row),
        "scale": json.loads(row["scale_json"] or "[]"),
        "criteria": json.loads(row["criteria_json"] or "[]"),
    }


def list_rubrics(ws: Workspace) -> list[dict[str, Any]]:
    rows = ws.db.conn.execute("SELECT * FROM rubrics ORDER BY updated_at DESC").fetchall()
    return [_hydrate_rubric(r) for r in rows]


def delete_rubric(ws: Workspace, ref: str, *, actor: Actor = "human") -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("deleting rubrics is human-only")
    row = ws.db.conn.execute("SELECT id, slug FROM rubrics WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"rubric not found: {ref}")
    with ws.db.transaction(actor="human", tool="rubric_delete", summary=f"delete rubric {row['slug']}") as tx:
        tx.delete_row("rubrics", {"id": row["id"]})
    return {"deleted": True, "id": row["id"], "slug": row["slug"]}


def seed_rubric_template(ws: Workspace, template_key: str, *, actor: Actor = "human") -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("creating rubrics is human-only")
    tpl = DEFAULT_RUBRIC_TEMPLATES.get(template_key)
    if not tpl:
        raise LookupError(f"unknown rubric template: {template_key}")
    return upsert_rubric(ws, template_key, title=tpl["title"], scale=tpl["scale"], criteria=tpl["criteria"], actor="human")


def _resolve_evaluation_row(ws: Workspace, ref: str) -> dict[str, Any]:
    """Resolve an evaluation unambiguously: IDs first (eval id / manuscript source id), then manuscript source slug, then evaluation slug."""
    row = ws.db.conn.execute(
        "SELECT * FROM reviews WHERE kind = 'evaluation' AND (id = ? OR manuscript_source_id = ?) ORDER BY created_at DESC LIMIT 1",
        (ref, ref),
    ).fetchone()
    if row is None:
        srow = ws.db.conn.execute(
            "SELECT id FROM sources WHERE kind = 'manuscript' AND slug = ?",
            (ref,),
        ).fetchone()
        if srow is not None:
            row = ws.db.conn.execute(
                "SELECT * FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id = ? ORDER BY created_at DESC LIMIT 1",
                (srow["id"],),
            ).fetchone()
    if row is None:
        row = ws.db.conn.execute(
            "SELECT * FROM reviews WHERE kind = 'evaluation' AND slug = ?",
            (ref,),
        ).fetchone()
    if row is None:
        raise LookupError(f"manuscript evaluation not found: {ref}")
    return get_review(ws, row["id"])


def get_evaluation(ws: Workspace, eval_ref: str) -> dict[str, Any]:
    rev = _resolve_evaluation_row(ws, eval_ref)
    if rev["kind"] != "evaluation":
        raise ValueError(f"{rev['slug']} is not a manuscript evaluation")
    findings = [
        {**dict(r), "payload": json.loads(r["payload_json"] or "{}")}
        for r in ws.db.conn.execute(
            "SELECT * FROM evaluation_findings WHERE review_id = ? ORDER BY created_at",
            (rev["id"],),
        ).fetchall()
    ]
    marks = [
        dict(r)
        for r in ws.db.conn.execute(
            "SELECT * FROM evaluation_rubric_marks WHERE review_id = ? ORDER BY criterion_key",
            (rev["id"],),
        ).fetchall()
    ]
    manuscript: dict[str, Any] | None = None
    attachments: list[dict[str, Any]] = []
    follows: dict[str, Any] | None = None
    followup_seeds: list[dict[str, Any]] = []
    citation_summary: dict[str, Any] | None = None
    if rev.get("manuscript_source_id"):
        try:
            manuscript = get_source(ws, rev["manuscript_source_id"])
            attachments = list_sources(ws, kind="manuscript", parent_source_id=manuscript["id"])
            citation_summary = citations_svc.list_manuscript_citations(ws, manuscript["id"])["summary"]
            if manuscript.get("follows_source_id"):
                prev_src = ws.db.conn.execute(
                    "SELECT id, slug, title FROM sources WHERE id = ?",
                    (manuscript["follows_source_id"],),
                ).fetchone()
                prev_ev = ws.db.conn.execute(
                    "SELECT id, slug, title FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id = ? ORDER BY created_at DESC LIMIT 1",
                    (manuscript["follows_source_id"],),
                ).fetchone()
                if prev_src:
                    follows = {
                        "source_id": prev_src["id"],
                        "slug": prev_src["slug"],
                        "title": prev_src["title"],
                        "evaluation_id": prev_ev["id"] if prev_ev else None,
                        "evaluation_slug": prev_ev["slug"] if prev_ev else None,
                    }
                if prev_ev:
                    followup_seeds = [
                        {**dict(r), "payload": json.loads(r["payload_json"] or "{}")}
                        for r in ws.db.conn.execute(
                            "SELECT * FROM evaluation_findings WHERE review_id = ? AND owner = 'human' AND check_state = 'checked' ORDER BY created_at",
                            (prev_ev["id"],),
                        ).fetchall()
                    ]
        except LookupError:
            manuscript = None
    rubric = None
    if rev.get("rubric_id"):
        rrow = ws.db.conn.execute("SELECT * FROM rubrics WHERE id = ?", (rev["rubric_id"],)).fetchone()
        if rrow:
            rubric = _hydrate_rubric(rrow)
    return {
        "evaluation": rev,
        "manuscript": manuscript,
        "attachments": attachments,
        "follows": follows,
        "followup_seeds": followup_seeds,
        "rubric": rubric,
        "findings": findings,
        "rubric_marks": marks,
        "citation_summary": citation_summary,
    }


_batch_citation_summaries = citations_svc.batch_citation_summaries


def list_dossiers(ws: Workspace) -> list[dict[str, Any]]:
    """List all top-level manuscript dossiers joined with their evaluation, attachments, citations, and rubric status."""
    ms_list = list_sources(ws, kind="manuscript", top_level_only=True)
    cit_summaries = citations_svc.batch_citation_summaries(ws, [str(ms["id"]) for ms in ms_list])
    out: list[dict[str, Any]] = []
    for ms in ms_list:
        ev_row = ws.db.conn.execute(
            "SELECT * FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id = ? ORDER BY created_at DESC LIMIT 1",
            (ms["id"],),
        ).fetchone()
        if ev_row is None:
            # Ensure every top-level manuscript has a 1:1 evaluation record (guarded against concurrent auto-create)
            with ws.db.transaction(actor="human", tool="review_new", summary=f"evaluation {ms['slug']}") as tx:
                ev_row = tx.conn.execute(
                    "SELECT * FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id = ? ORDER BY created_at DESC LIMIT 1",
                    (ms["id"],),
                ).fetchone()
                if ev_row is None:
                    ev_slug = _unique_review_slug(tx.conn, valid_slug(ms["slug"]))
                    ev = create_review(ws, ev_slug, title=ms["title"], kind="evaluation", manuscript_source_id=ms["id"], actor="human")
                else:
                    ev = get_review(ws, ev_row["id"])
        else:
            ev = get_review(ws, ev_row["id"])
        att_rows = ws.db.conn.execute(
            "SELECT id, slug, title, resource_kind, pages, lines FROM sources WHERE parent_source_id = ? ORDER BY created_at",
            (ms["id"],),
        ).fetchall()
        f_rows = ws.db.conn.execute(
            "SELECT category, check_state, owner FROM evaluation_findings WHERE review_id = ?",
            (ev["id"],),
        ).fetchall()
        marks_cnt = 0
        rubric_total = 0
        rubric_title = ""
        if ev.get("rubric_id"):
            rrow = ws.db.conn.execute("SELECT title, criteria_json FROM rubrics WHERE id = ?", (ev["rubric_id"],)).fetchone()
            if rrow:
                rubric_title = rrow["title"]
                criteria_list = json.loads(rrow["criteria_json"] or "[]")
                rubric_total = len(criteria_list)
                active_keys = {
                    str(c.get("key") or "").strip()
                    for c in criteria_list
                    if isinstance(c, dict) and str(c.get("key") or "").strip()
                }
                if active_keys:
                    mark_rows = ws.db.conn.execute(
                        "SELECT criterion_key, mark FROM evaluation_rubric_marks WHERE review_id = ?",
                        (ev["id"],),
                    ).fetchall()
                    marks_cnt = sum(
                        1
                        for mr in mark_rows
                        if mr["criterion_key"] in active_keys and str(mr["mark"] or "").strip()
                    )
        cit_sum = cit_summaries[str(ms["id"])]
        follows_slug = ""
        if ms.get("follows_source_id"):
            frow = ws.db.conn.execute("SELECT slug FROM sources WHERE id = ?", (ms["follows_source_id"],)).fetchone()
            if frow:
                follows_slug = frow["slug"]
        out.append({
            "source_id": ms["id"],
            "slug": ms["slug"],
            "title": ms["title"],
            "authors": ms.get("authors") or [],
            "year": ms.get("year"),
            "venue": ms.get("venue") or "",
            "doi": ms.get("doi") or "",
            "has_body": ms["has_body"],
            "pages": ms["pages"],
            "lines": ms["lines"],
            "follows_source_id": ms.get("follows_source_id"),
            "follows_slug": follows_slug,
            "evaluation_id": ev["id"],
            "evaluation_slug": ev["slug"],
            "doc_type": ev.get("doc_type", "manuscript"),
            "draft_label": ev.get("draft_label", ""),
            "overall_grade": ev.get("overall_grade", ""),
            "overall_comment": ev.get("overall_comment", ""),
            "rubric_id": ev.get("rubric_id"),
            "rubric_title": rubric_title,
            "rubric_marked": marks_cnt,
            "rubric_total": rubric_total,
            "attachments": [dict(a) for a in att_rows],
            "attachments_count": len(att_rows),
            "findings_total": len(f_rows),
            "findings_confirmed": sum(1 for r in f_rows if r["owner"] == "human" and r["check_state"] == "checked"),
            "findings_open": sum(1 for r in f_rows if r["check_state"] in ("unchecked", "expired")),
            "citation_summary": cit_sum,
            "updated_at": max(ms["updated_at"], ev["updated_at"]),
            "created_at": ms["created_at"],
        })
    out.sort(key=lambda d: d["updated_at"], reverse=True)
    return out


def blind_write(ws: Workspace, review_ref: str, source_ref: str, *, stance: str | None = None, cells: dict[str, Any], session_id: str | None = None) -> dict[str, Any]:
    """Record blind second-reader extraction cells; a cell's quote must stand in the source, authority keys are forbidden."""
    forbid_user_keys(cells, "cells")
    if stance is not None and (not isinstance(stance, str) or stance not in STANCES):
        raise ValueError(f"invalid blind stance: {stance!r}")
    rev = get_review(ws, review_ref)
    if rev["kind"] != "review":
        raise ValueError(f"{rev['slug']} is a manuscript evaluation, not a literature review")
    src = get_source(ws, source_ref)
    require_non_manuscript(ws.db.conn, src["id"], what="blind extraction")
    inc = ws.db.conn.execute(
        "SELECT 1 FROM review_inclusions WHERE review_id = ? AND source_id = ? AND decision = 'include' AND owner = 'human'",
        (rev["id"], src["id"]),
    ).fetchone()
    if inc is None:
        raise ValueError(f"source {src['slug']} is not human-included in review {rev['slug']}")
    for key, cell in cells.items():
        if isinstance(cell, dict):
            cstance = cell.get("stance")
            if cstance not in (None, "") and (not isinstance(cstance, str) or cstance not in STANCES):
                raise ValueError(f"cell {key!r}: invalid blind stance {cstance!r}")
            if quote := str(cell.get("quote") or "").strip():
                try:
                    verify_quote_in_source(ws, src, quote, None, actor="agent")
                except ValueError as exc:
                    raise ValueError(f"cell {key!r}: {exc}") from exc
    ts = now_iso()
    with ws.db.transaction(actor="agent", session_id=session_id, tool="blind_write", summary=f"blind {rev['slug']}:{src['slug']}") as tx:
        if tx.fetch_one("blind_extractions", {"review_id": rev["id"], "source_id": src["id"]}):
            return tx.update_row("blind_extractions", {"review_id": rev["id"], "source_id": src["id"]}, {"stance": stance, "cells_json": dump_json(cells), "updated_at": ts})
        return tx.insert_row("blind_extractions", {"review_id": rev["id"], "source_id": src["id"], "stance": stance, "cells_json": dump_json(cells), "updated_at": ts}, {"review_id": rev["id"], "source_id": src["id"]})


def blind_comparison_counts(ws: Workspace, review_id: str) -> tuple[int, int]:
    """Return `(compared_sources, total_included)` for human-included papers in a literature review."""
    total_row = ws.db.conn.execute(
        "SELECT COUNT(*) AS cnt FROM review_inclusions WHERE review_id = ? AND decision = 'include' AND owner = 'human'",
        (review_id,),
    ).fetchone()
    compared_row = ws.db.conn.execute(
        "SELECT COUNT(*) AS cnt FROM blind_extractions b "
        "JOIN review_inclusions ri ON ri.review_id = b.review_id AND ri.source_id = b.source_id "
        "WHERE b.review_id = ? AND ri.decision = 'include' AND ri.owner = 'human'",
        (review_id,),
    ).fetchone()
    return int(compared_row["cnt"] or 0), int(total_row["cnt"] or 0)


def compare_blind(ws: Workspace, review_ref: str, *, session_id: str | None = None) -> list[dict[str, Any]]:
    """Compare blind second-reader extractions against first-reader findings and raise blind_reader objections."""
    rev = get_review(ws, review_ref)
    if rev["kind"] != "review":
        raise ValueError(f"{rev['slug']} is a manuscript evaluation, not a literature review")
    diffs: list[dict[str, Any]] = []
    seen_item_ids: set[str] = set()

    with ws.db.transaction(actor="agent", session_id=session_id, tool="compare_blind", summary=f"compare blind {rev['slug']}") as tx:
        blinds = tx.conn.execute(
            "SELECT b.* FROM blind_extractions b "
            "JOIN review_inclusions ri ON ri.review_id = b.review_id AND ri.source_id = b.source_id "
            "WHERE b.review_id = ? AND ri.decision = 'include' AND ri.owner = 'human'",
            (rev["id"],),
        ).fetchall()

        def _record_diff(fr: Any, source_id: str, col: str, bstance: str, bval: Any = None) -> None:
            if fr["id"] in seen_item_ids:
                return
            seen_item_ids.add(fr["id"])
            why = f"blind stance '{bstance}' differs from '{fr['stance']}'"
            existing_obj = tx.conn.execute(
                "SELECT 1 FROM item_objections WHERE item_id = ? AND who = 'blind_reader' AND ref = ? AND (settled = 0 OR why = ?) LIMIT 1",
                (fr["id"], rev["slug"], why),
            ).fetchone()
            if existing_obj is None:
                add_objection(ws, fr["id"], "blind_reader", why, ref=rev["slug"], actor="agent", session_id=session_id)
            blind_value = ""
            blind_quote = ""
            if isinstance(bval, dict):
                raw_val = bval.get("value") or bval.get("statement") or bval.get("text") or ""
                blind_value = str(raw_val) if raw_val is not None else ""
                raw_q = bval.get("quote") or ""
                blind_quote = str(raw_q) if raw_q is not None else ""
            elif bval is not None:
                blind_value = str(bval)
            diffs.append({
                "item_id": fr["id"],
                "source_id": source_id,
                "column": col,
                "first": fr["stance"],
                "blind": bstance,
                "first_value": fr["statement"] or "",
                "blind_value": blind_value,
                "blind_quote": blind_quote,
            })

        for b in blinds:
            cells = json.loads(b["cells_json"] or "{}")
            top_stance = b["stance"]
            explicit_cell_cols: set[str] = set()
            if isinstance(cells, dict):
                for col, bval in cells.items():
                    cell_stance = bval.get("stance") if isinstance(bval, dict) else None
                    if cell_stance:
                        explicit_cell_cols.add(col)
                    bstance = cell_stance or top_stance
                    if not bstance:
                        continue
                    frows = tx.conn.execute(
                        "SELECT id, statement, stance, review_col FROM items "
                        "WHERE review_id = ? AND source_id = ? AND review_col = ? AND retracted = 0 AND check_state != 'rejected'",
                        (rev["id"], b["source_id"], col),
                    ).fetchall()
                    for fr in frows:
                        if fr["stance"] and bstance != fr["stance"]:
                            _record_diff(fr, b["source_id"], col, bstance, bval)
            if top_stance:
                frows = tx.conn.execute(
                    "SELECT id, statement, stance, review_col FROM items "
                    "WHERE review_id = ? AND source_id = ? AND retracted = 0 AND check_state != 'rejected'",
                    (rev["id"], b["source_id"]),
                ).fetchall()
                for fr in frows:
                    col = fr["review_col"] or ""
                    if col in explicit_cell_cols:
                        continue
                    if fr["stance"] and top_stance != fr["stance"]:
                        bval = cells.get(col) if isinstance(cells, dict) else None
                        _record_diff(fr, b["source_id"], col, top_stance, bval)
    return diffs


def upsert_rubric(ws: Workspace, slug: str, *, title: str, scale: list[str], criteria: list[dict[str, str]], actor: Actor = "human") -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("rubrics are human-only")
    clean = valid_slug(slug)
    ts = now_iso()
    rid = short_id("rub", clean)
    with ws.db.transaction(actor="human", tool="rubric", summary=f"rubric {clean}") as tx:
        existing = tx.conn.execute("SELECT id FROM rubrics WHERE slug = ?", (clean,)).fetchone()
        if existing:
            row = tx.update_row("rubrics", {"id": existing["id"]}, {"title": title.strip(), "scale_json": dump_json(scale), "criteria_json": dump_json(criteria), "updated_at": ts})
        else:
            row = tx.insert_row("rubrics", {"id": rid, "slug": clean, "title": title.strip(), "scale_json": dump_json(scale), "criteria_json": dump_json(criteria), "updated_at": ts}, {"id": rid})
    return _hydrate_rubric(row)


def _verify_eval_payload_quotes(ws: Workspace, rev: dict[str, Any], payload: dict[str, Any], cit_id: str | None) -> None:
    """Verify agent-submitted verbatim quotes in evaluation_findings against manuscript / attachments / cited source."""
    ms_src = get_source(ws, rev["manuscript_source_id"]) if rev.get("manuscript_source_id") else None
    att_srcs = list_sources(ws, kind="manuscript", parent_source_id=ms_src["id"]) if ms_src else []

    for qk in ("thesis_quote", "claim_quote", "quote"):
        qtxt = str(payload.get(qk) or "").strip()
        if not qtxt:
            continue
        if ms_src is None:
            raise ValueError(f"{qk} cannot be verified without a manuscript source: {qtxt[:80]!r}")
        candidates = [ms_src, *att_srcs] if qk == "quote" else ([ms_src] if ms_src.get("has_body") else att_srcs)
        if not candidates:
            raise ValueError(f"{qk} cannot be verified: manuscript {ms_src['slug']} has no body text")
        matched = False
        for cand in candidates:
            try:
                verify_quote_in_source(ws, cand, qtxt, None)
                matched = True
                break
            except ValueError:
                continue
        if not matched:
            raise ValueError(f"{qk} not found verbatim in manuscript {ms_src['slug']}: {qtxt[:80]!r}")

    for qk in ("material_quote", "result_quote"):
        qtxt = str(payload.get(qk) or "").strip()
        if not qtxt:
            continue
        candidates = [s for s in ([ms_src] if ms_src else []) + att_srcs if s]
        matched = False
        for cand in candidates:
            try:
                verify_quote_in_source(ws, cand, qtxt, None)
                matched = True
                break
            except ValueError:
                continue
        if not matched:
            raise ValueError(f"{qk} not found verbatim in manuscript or attached materials: {qtxt[:80]!r}")

    for qk in ("cited_quote", "source_quote"):
        qtxt = str(payload.get(qk) or "").strip()
        if not qtxt:
            continue
        cited_ref = str(payload.get("cited_source_id") or payload.get("source_id") or payload.get("cited_source") or "").strip()
        if not cited_ref and cit_id:
            crow = ws.db.conn.execute("SELECT matched_source_id FROM manuscript_citations WHERE id = ?", (cit_id,)).fetchone()
            if crow and crow["matched_source_id"]:
                cited_ref = str(crow["matched_source_id"])
        if not cited_ref:
            raise ValueError(f"{qk} requires cited_source_id to verify verbatim: {qtxt[:80]!r}")
        csrc = get_source(ws, cited_ref)
        require_non_manuscript(ws.db.conn, csrc["id"], what="evaluation cited quote")
        try:
            verify_quote_in_source(ws, csrc, qtxt, None)
        except ValueError as exc:
            raise ValueError(f"{qk} not found verbatim in source {csrc['slug']}: {qtxt[:80]!r}") from exc


def record_eval_finding(
    ws: Workspace,
    review_ref: str,
    *,
    category: str,
    verdict_kind: str,
    payload: dict[str, Any],
    ai_comment: str = "",
    check_note: str = "",
    actor: Actor = "agent",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    if category not in ("cited_claims", "own_results", "materials", "quality", "draft_followup"):
        raise ValueError(f"invalid evaluation finding category: {category!r}")
    if actor == "agent":
        forbid_user_keys(payload, "payload")
    rev = _resolve_evaluation_row(ws, review_ref)
    if rev["kind"] != "evaluation":
        raise ValueError(f"{rev['slug']} is not a manuscript evaluation")
    cit_id = str(payload.get("citation_id") or "").strip() or None
    sig = canonical_digest({"category": category, "verdict_kind": verdict_kind, "payload": payload})
    fid = short_id("ev", {"review_id": rev["id"], "sig": sig}, length=8)
    prov = new_provenance(actor, model)
    # Pre-check write permissions and verify verbatim quotes BEFORE acquiring BEGIN IMMEDIATE write lock.
    if actor == "agent":
        pre_linked: dict[str, Any] | None = None
        if cit_id:
            pre_crow = ws.db.conn.execute(
                "SELECT id, source_id, finding_id FROM manuscript_citations WHERE id = ?",
                (cit_id,),
            ).fetchone()
            if pre_crow is None:
                raise LookupError(f"manuscript citation not found: {cit_id}")
            if pre_crow["source_id"] != rev["manuscript_source_id"]:
                raise ValueError(f"citation {cit_id} does not belong to manuscript {rev['manuscript_source_id']}")
            if pre_crow["finding_id"]:
                pre_linked_row = ws.db.conn.execute(
                    "SELECT * FROM evaluation_findings WHERE id = ?", (pre_crow["finding_id"],)
                ).fetchone()
                pre_linked = dict(pre_linked_row) if pre_linked_row is not None else None
        pre_by_id_row = ws.db.conn.execute("SELECT * FROM evaluation_findings WHERE id = ?", (fid,)).fetchone()
        pre_by_id = dict(pre_by_id_row) if pre_by_id_row is not None else None
        if pre_linked:
            require_write_permission(pre_linked, actor, entity=f"evaluation finding {pre_linked['id']}")
        if pre_by_id and (pre_linked is None or pre_by_id["id"] != pre_linked["id"]):
            require_write_permission(pre_by_id, actor, entity=f"evaluation finding {pre_by_id['id']}")
        _verify_eval_payload_quotes(ws, rev, payload, cit_id)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="eval_record", summary=f"eval finding {fid}") as tx:
        linked_existing: dict[str, Any] | None = None
        crow = None
        if cit_id:
            crow = tx.conn.execute(
                "SELECT id, source_id, finding_id FROM manuscript_citations WHERE id = ?",
                (cit_id,),
            ).fetchone()
            if crow is None:
                raise LookupError(f"manuscript citation not found: {cit_id}")
            if crow["source_id"] != rev["manuscript_source_id"]:
                raise ValueError(f"citation {cit_id} does not belong to manuscript {rev['manuscript_source_id']}")
            if crow["finding_id"]:
                linked_existing = tx.fetch_one("evaluation_findings", {"id": crow["finding_id"]})
        by_id = tx.fetch_one("evaluation_findings", {"id": fid})
        if linked_existing:
            require_write_permission(linked_existing, actor, entity=f"evaluation finding {linked_existing['id']}")
        if by_id and (linked_existing is None or by_id["id"] != linked_existing["id"]):
            require_write_permission(by_id, actor, entity=f"evaluation finding {by_id['id']}")
        existing = linked_existing or by_id
        if existing:
            clean_ai_comment = ai_comment.strip()
            upd: dict[str, Any] = {
                "category": category,
                "verdict_kind": verdict_kind,
                "ai_comment": clean_ai_comment if (clean_ai_comment or actor != "human") else existing["ai_comment"],
                "payload_json": dump_json(payload),
                "base_sig": sig,
                "updated_at": prov.updated_at,
            }
            if actor == "human":
                upd["owner"] = "human"
                upd["approved_at"] = existing.get("approved_at") or prov.approved_at
                upd["check_state"] = "checked"
                upd["check_sig"] = sig
                clean_check_note = check_note.strip()
                if clean_check_note:
                    upd["check_note"] = clean_check_note
                elif existing["check_state"] == "rejected":
                    upd["check_note"] = ""
            row = tx.update_row("evaluation_findings", {"id": existing["id"]}, upd)
            if crow is not None:
                tx.update_row("manuscript_citations", {"id": cit_id}, {"finding_id": existing["id"]})
            return {**row, "payload": json.loads(row["payload_json"] or "{}")}
        row = tx.insert_row(
            "evaluation_findings",
            {
                "id": fid,
                "review_id": rev["id"],
                "category": category,
                "verdict_kind": verdict_kind,
                "payload_json": dump_json(payload),
                "ai_comment": ai_comment.strip(),
                "base_sig": sig,
                "owner": prov.owner,
                "origin_actor": prov.origin_actor,
                "origin_model": prov.origin_model,
                "created_at": prov.created_at,
                "updated_at": prov.updated_at,
                "approved_at": prov.approved_at,
                "check_state": "checked" if actor == "human" else "unchecked",
                "check_sig": sig if actor == "human" else None,
                "check_note": check_note.strip() if actor == "human" else None,
            },
            {"id": fid},
        )
        if crow is not None:
            tx.update_row("manuscript_citations", {"id": cit_id}, {"finding_id": fid})
        return {**row, "payload": json.loads(row["payload_json"] or "{}")}


def update_eval_finding_note(ws: Workspace, finding_id: str, comment: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Update a human note on an evaluation finding without altering check_state or owner (human-only)."""
    if actor != "human":
        raise AuthorityError("editing evaluation notes is human-only")
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="eval_note", summary=f"note {finding_id}") as tx:
        row = tx.fetch_one("evaluation_findings", {"id": finding_id})
        if row is None:
            raise LookupError(f"evaluation finding not found: {finding_id}")
        updated = tx.update_row(
            "evaluation_findings",
            {"id": finding_id},
            {
                "check_note": comment.strip(),
                "updated_at": ts,
            },
        )
    return {**updated, "payload": json.loads(updated["payload_json"] or "{}")}


def delete_eval_finding(ws: Workspace, finding_id: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete an evaluation finding (human-only)."""
    if actor != "human":
        raise AuthorityError("deleting evaluation findings is human-only")
    row = ws.db.conn.execute("SELECT id FROM evaluation_findings WHERE id = ?", (finding_id,)).fetchone()
    if row is None:
        raise LookupError(f"evaluation finding not found: {finding_id}")
    with ws.db.transaction(actor="human", tool="eval_delete", summary=f"delete finding {finding_id}") as tx:
        tx.delete_row("evaluation_findings", {"id": finding_id})
    return {"deleted": True, "id": finding_id}


def check_eval_finding(ws: Workspace, finding_id: str, verdict: str, *, comment: str = "", actor: Actor = "human") -> dict[str, Any]:
    """Human confirm/dismiss on a manuscript evaluation finding; confirm promotes owner='human'."""
    if actor != "human":
        raise AuthorityError("confirming/dismissing evaluation findings is human-only")
    if verdict not in ("confirm", "dismiss"):
        raise ValueError("verdict must be confirm or dismiss")
    with ws.db.transaction(actor="human", tool="eval_check", summary=f"{verdict} {finding_id}") as tx:
        row = tx.fetch_one("evaluation_findings", {"id": finding_id})
        if row is None:
            raise LookupError(f"evaluation finding not found: {finding_id}")
        eff_note = comment.strip() if comment.strip() else row["check_note"]
        if verdict == "confirm":
            updated = promote_record_to_human(tx, "evaluation_findings", {"id": finding_id}, check_sig=row["base_sig"], check_note=eff_note)
            return {**updated, "payload": json.loads(updated["payload_json"] or "{}")}
        updated = tx.update_row(
            "evaluation_findings",
            {"id": finding_id},
            {"check_state": "rejected", "check_sig": row["base_sig"], "check_note": eff_note, "updated_at": now_iso()},
        )
        return {**updated, "payload": json.loads(updated["payload_json"] or "{}")}


def set_rubric_mark(ws: Workspace, review_ref: str, criterion_key: str, mark: str = "", *, comment: str = "", actor: Actor = "human") -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("rubric marks are human-only")
    rev = _resolve_evaluation_row(ws, review_ref)
    clean_mark = (mark or "").strip()
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="eval_rubric_mark", summary=f"mark {rev['slug']}:{criterion_key}") as tx:
        if tx.fetch_one("evaluation_rubric_marks", {"review_id": rev["id"], "criterion_key": criterion_key}):
            return tx.update_row("evaluation_rubric_marks", {"review_id": rev["id"], "criterion_key": criterion_key}, {"mark": clean_mark, "comment": comment.strip(), "updated_at": ts})
        return tx.insert_row("evaluation_rubric_marks", {"review_id": rev["id"], "criterion_key": criterion_key, "mark": clean_mark, "comment": comment.strip(), "updated_at": ts}, {"review_id": rev["id"], "criterion_key": criterion_key})

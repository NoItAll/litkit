"""Portable GFM Markdown & CSV exporters for literature reviews, evaluations, rubrics, comparisons, and RQ reports."""
from __future__ import annotations

import json
from typing import Any

from ..models import GLYPH
from ..services import comparisons, ingest, reviews, sources, synthesis
from ..services.workspace import Workspace
from ._md import (
    _check_badge,
    _claim_type_label,
    _grade_rows,
    _inline,
    _md_table,
    _owner_label,
    _prefixed_blockquote,
    _safe_loc_int,
)
from .registry import ExportBundle

_DOC_TYPE_LABELS = {
    "expose": "Exposé",
    "manuscript": "Manuscript",
    "thesis": "Thesis",
    "artifacts": "Intermediate artifacts",
    "other": "Other",
}

_EVAL_CATEGORY_LABELS = {
    "cited_claims": "Cited claims",
    "own_results": "Own results",
    "materials": "Attached materials",
    "quality": "Writing & rigor",
    "draft_followup": "Draft follow-up",
}

_EVAL_VERDICT_LABELS = {
    "supported": "Supported",
    "overstated": "Overstated",
    "misquoted": "Misquoted",
    "unsupported": "Unsupported",
    "contradicted": "Contradicted",
    "missing_source": "Source not in library",
    "comment": "Comment",
    "issue": "Issue",
    "resolved": "Resolved",
    "unresolved": "Unresolved",
}


def export_rq_tracking(ws: Workspace, _: str | None = None) -> ExportBundle:
    data = synthesis.rq_tracking_summary(ws)
    lines = ["# Research Question Tracking", "", "## Vault Research Questions (Mode A)", ""]
    for entry in data["mode_a_vault_rqs"]:
        rq = entry["rq"]
        lines += [f"### `{rq['id']}` — {rq['statement']} ({_owner_label(rq['owner'])})", ""]
        lines.append(f"- Answering items: {', '.join(f'`{i}`' for i in entry['answering_items']) or '—'}")
        if entry["paper_coverage"]:
            lines += ["", _md_table(["Source ID", "Coverage", "Note", "Owner"], [[c["source_id"], c["coverage"], c["note"], _owner_label(c["owner"])] for c in entry["paper_coverage"]])]
            lines += ["", *(f"> {' '.join(q['text'].split())} (`{q['source_id']}`, `{q['id']}`)\n" for c in entry["paper_coverage"] for q in c["passages"])]
        lines.append("")
    if data["mode_b_paper_rqs"]:
        lines += ["## Papers' Own Research Questions (Mode B)", ""]
        lines += [_md_table(["ID", "Source ID", "Question", "Passage", "Owner"], [[p["id"], p["source_id"], p["question"], p["quote_text"] or "", _owner_label(p["owner"])] for p in data["mode_b_paper_rqs"]]), ""]
    b = ExportBundle()
    b.add_text("rq-tracking.md", "\n".join(lines))
    return b


def export_comparison(
    ws: Workspace,
    rq_id: str,
    *,
    claim_type_labels: dict[str, str] | None = None,
) -> ExportBundle:
    data = comparisons.get_comparison(ws, rq_id)
    lines, rows = [f"# Comparison: {data['question']}", ""], []
    for t in data["tables"]:
        cols = t["capabilities"]
        if not t["candidates"] and not cols:
            continue
        body, sources_ = [], []
        for r in t["candidates"]:
            line = [f"{r['name']} (`{r['ref']}`)"]
            for c in cols:
                cell = r["cells"].get(c["id"])
                if cell is None:
                    line.append("")
                    continue
                value, mark = cell["value"].replace("_", " "), GLYPH.get(cell["check_state"], "")
                basis = comparisons.basis_text(cell)
                results = "; ".join(" · ".join(x for x in (e["result"], e["metric"], e["dataset"], e["setting"]) if x) for e in cell["evidence"] if e["result"])
                line.append(f"{value}{', ' + basis if basis else ''}{' [' + results + ']' if results else ''} ({_owner_label(cell['owner'])}, {mark})")
                sources_.append(f"- **{_inline(r['name'])} · {_inline(c['name'])}**{': ' + _inline(cell['note']) if cell['note'] else ''}")
                sources_ += [f"  - `{e['id']}`{' ' + e['source_slug'] if e['source_slug'] else ''}{' (withdrawn)' if e['withdrawn'] else ''}: {' '.join(e['text'].split())}" for e in cell["evidence"]]
                rows.append([t["type"], r["ref"], r["name"], c["name"], "yes" if c["essential"] else "", value, basis, results, cell["note"], cell["owner"], cell["check_state"], " ".join(e["id"] for e in cell["evidence"])])
            body.append(line)
        t_type = str(t["type"])
        t_heading = (
            _claim_type_label(ws, t_type[7:], claim_type_labels=claim_type_labels)
            if t_type.startswith("custom:")
            else {"explanation": "Explanations", "process": "Processes", "method": "Methods"}.get(t_type, t_type.title())
        )
        lines += [f"## {t_heading}", ""]
        lines += [_md_table(["Candidate", *(c["name"] + (" (essential)" if c["essential"] else "") for c in cols)], body), ""]
        if mixed := [c["name"] for c in cols if c["mixed_conditions"]]:
            lines += [f"Measured under different conditions, so not directly comparable: {', '.join(mixed)}.", ""]
        if sources_:
            lines += ["### Evidence", "", *sources_, ""]
    b = ExportBundle()
    b.add_text(f"comparison-{rq_id}.md", "\n".join(lines))
    b.add_csv(
        f"comparison-{rq_id}.csv",
        ["type", "candidate_id", "candidate", "capability", "essential", "value", "basis", "results", "note", "owner", "check_state", "evidence"],
        rows,
    )
    return b


def export_open_questions(ws: Workspace, _: str | None = None) -> ExportBundle:
    oqs = synthesis.open_questions(ws)
    lines = ["# Open Questions", ""]
    if oqs:
        lines += [_md_table(["ID", "Type", "Owner", "Question / Gap"], [[q["id"], q["type"], _owner_label(q["owner"]), q["text"]] for q in oqs]), ""]
    else:
        lines += ["No open questions.", ""]
    b = ExportBundle()
    b.add_text("open-questions.md", "\n".join(lines))
    return b


def export_review(ws: Workspace, ref: str, *, include_csv: bool = True) -> ExportBundle:
    grid = reviews.review_grid(ws, ref)
    rev = grid["review"]
    cols = rev["columns"]
    lines = [f"# Literature Review: {rev['title']}", ""]
    if rev["questions"]:
        lines += ["## Research Questions", ""]
        for q in rev["questions"]:
            qrow = ws.db.conn.execute("SELECT id, statement FROM items WHERE id = ?", (q,)).fetchone()
            if qrow is not None:
                lines.append(f"- {_inline(qrow['statement'])} (`{qrow['id']}`)")
            else:
                lines.append(f"- {_inline(q)}")
        lines.append("")

    criteria = rev.get("criteria") or {}
    inc_crit = [str(x).strip() for x in (criteria.get("include") or []) if str(x).strip()]
    exc_crit = [str(x).strip() for x in (criteria.get("exclude") or []) if str(x).strip()]
    if inc_crit or exc_crit:
        lines += ["## Eligibility Criteria", ""]
        if inc_crit:
            lines += ["### Inclusion Criteria", "", *(f"- {_inline(c)}" for c in inc_crit), ""]
        if exc_crit:
            lines += ["### Exclusion Criteria", "", *(f"- {_inline(c)}" for c in exc_crit), ""]

    blinds = [dict(r) for r in ws.db.conn.execute("SELECT * FROM blind_extractions WHERE review_id = ? ORDER BY source_id", (rev["id"],)).fetchall()]
    all_sids = list(dict.fromkeys([*(i["source_id"] for i in grid["inclusions"]), *(b["source_id"] for b in blinds)]))
    src_lookup: dict[str, tuple[str, str]] = {}
    if all_sids:
        ph = ", ".join("?" for _ in all_sids)
        for sr in ws.db.conn.execute(f"SELECT id, slug, title FROM sources WHERE id IN ({ph})", all_sids).fetchall():
            src_lookup[sr["id"]] = (sr["slug"], sr["title"] or sr["slug"])

    lines += ["## Screening Summary", ""]
    sorted_inclusions = sorted(
        grid["inclusions"],
        key=lambda i: (src_lookup.get(i["source_id"], (i["source_id"], ""))[0], i["source_id"]),
    )
    inc_rows = [
        [
            src_lookup.get(i["source_id"], (i["source_id"], i["source_id"]))[1],
            f"`{src_lookup.get(i['source_id'], (i['source_id'], ''))[0]}`",
            i["decision"],
            _owner_label(i["owner"]),
            i["reason"] or "—",
        ]
        for i in sorted_inclusions
    ]
    lines += [_md_table(["Paper", "Slug", "Decision", "Owner", "Reason"], inc_rows) if inc_rows else "No screened sources.", ""]

    lines += ["## Extraction Grid (Human-Included Sources)", ""]
    col_labels = [str(c.get("label") or c["key"]) for c in cols]
    headers = ["Slug", "Title", "Year", *col_labels]
    sorted_rows = sorted(grid["rows"], key=lambda r: (str(r["slug"]).lower(), str(r["title"]).lower()))
    grows = []
    csv_headers = ["Slug", "Title", "Year"]
    for lbl in col_labels:
        csv_headers.extend([lbl, f"{lbl} (Owner)", f"{lbl} (Check)"])
    csv_rows: list[list[Any]] = []
    for row in sorted_rows:
        vals = [row["slug"], row["title"], row["year"] or "—"]
        cvals: list[Any] = [row["slug"], row["title"], row["year"] or ""]
        for c in cols:
            cell = row["cells"].get(c["key"])
            if isinstance(cell, dict):
                vals.append(f"{cell['value']} ({_owner_label(cell['owner'])}, {_check_badge(cell['check_state'])})")
                cvals.extend([cell["value"], _owner_label(cell["owner"]), cell["check_state"]])
            elif isinstance(cell, list) and cell:
                vals.append(
                    "; ".join(
                        f"{_inline(it['statement'])} ({_owner_label(it['owner'])}, {_check_badge(it['effective_check_state'])})"
                        for it in cell
                    )
                )
                cvals.extend([
                    "; ".join(_inline(it["statement"]) for it in cell),
                    "; ".join(_owner_label(it["owner"]) for it in cell),
                    "; ".join(str(it["effective_check_state"]) for it in cell),
                ])
            else:
                vals.append("—")
                cvals.extend(["", "", ""])
        grows.append(vals)
        csv_rows.append(cvals)
    lines += [_md_table(headers, grows) if grows else "No included sources.", ""]

    if grid["syntheses"]:
        lines += ["## Synthesized Findings & GRADE Certainty", ""]
        for sf in grid["syntheses"]:
            lines.append(f"- `{sf['id']}` ({_owner_label(sf['owner'])}, {_check_badge(sf['effective_check_state'])}): {_inline(sf['statement'])}")
            if grade_rows := _grade_rows(sf.get("grade")):
                lines += ["", _md_table(["GRADE Domain", "Rating", "Note"], grade_rows), ""]
        lines.append("")

    if blinds:
        lines += ["## Blind Second-Reader Extractions & Disagreements", ""]
        col_label_map = {str(c["key"]): str(c.get("label") or c["key"]) for c in cols}
        blind_rows: list[list[Any]] = []
        for b_row in sorted(blinds, key=lambda b: src_lookup.get(b["source_id"], (b["source_id"], ""))[0]):
            bslug, btitle = src_lookup.get(b_row["source_id"], (b_row["source_id"], b_row["source_id"]))
            try:
                parsed_cells = json.loads(b_row["cells_json"] or "{}")
            except Exception:
                parsed_cells = {}
            cell_parts: list[str] = []
            if isinstance(parsed_cells, dict):
                for ck, cv in sorted(parsed_cells.items()):
                    cname = col_label_map.get(ck, ck)
                    if isinstance(cv, dict):
                        bits = [str(cv.get(k)).strip() for k in ("value", "statement", "stance", "note") if cv.get(k)]
                        cell_parts.append(f"{cname}: {', '.join(bits) if bits else '—'}")
                    elif cv not in (None, ""):
                        cell_parts.append(f"{cname}: {_inline(cv)}")
            blind_rows.append([btitle, f"`{bslug}`", b_row.get("stance") or "—", "; ".join(cell_parts) or "—"])
        lines += [_md_table(["Paper", "Slug", "Stance", "Extracted Cells"], blind_rows), ""]

    b = ExportBundle()
    b.add_text(f"{rev['slug']}.md", "\n".join(lines))
    if include_csv:
        b.add_csv(f"{rev['slug']}.csv", csv_headers, csv_rows)
    return b


def export_evaluation(
    ws: Workspace,
    ref: str,
    *,
    labels_by_src: dict[str, list[str]] | None = None,
) -> ExportBundle:
    if labels_by_src is None:
        ingest.ensure_workspace_pdf_page_labels(ws)
    ev_data = reviews.get_evaluation(ws, ref)
    rev = ev_data["evaluation"]
    marks = ev_data["rubric_marks"]
    rubric = ev_data.get("rubric")
    ms = ev_data.get("manuscript")
    follows = ev_data.get("follows")
    attachments = ev_data.get("attachments") or []
    cit_sum = ev_data.get("citation_summary") or {}
    confirmed = [
        f for f in ev_data["findings"]
        if f["owner"] == "human" and f["check_state"] == "checked"
    ]
    confirmed.sort(key=lambda f: (_safe_loc_int(f["payload"].get("page") or f["payload"].get("line")), f["category"], f["id"]))
    lines = [f"# Grading Report: {rev['title']}", ""]
    doc_type_key = str(rev.get("doc_type") or "manuscript")
    doc_type_label = _DOC_TYPE_LABELS.get(doc_type_key, doc_type_key.capitalize())
    meta_bits = [f"Type: {doc_type_label}"]
    if rev.get("draft_label"):
        meta_bits.append(f"Draft: {rev['draft_label']}")
    if rev.get("overall_grade"):
        meta_bits.append(f"Overall Grade: **{rev['overall_grade']}**")
    lines.append(" · ".join(meta_bits))
    lines.append("")
    if ms:
        lines.append(f"Manuscript: {ms['title']}" + ("" if ms.get("has_body") else " *(artifacts only, no body uploaded yet)*"))
        if follows and follows.get("title"):
            lines.append(f"Follows previous draft: {follows['title']}")
        lines.append("")
    if attachments:
        lines += ["## Attached Materials", ""]
        for att in attachments:
            kind_lbl = str(att.get("resource_kind") or "attachment").replace("_", " ")
            lines.append(f"- {att['title']} ({kind_lbl})")
        lines.append("")
    if rev.get("overall_comment"):
        lines += ["## Overall Assessment", "", rev["overall_comment"], ""]
    if rubric:
        criteria = [c for c in (rubric.get("criteria") or []) if isinstance(c, dict) and str(c.get("key") or "").strip()]
        marks_by_key = {str(m["criterion_key"]): m for m in marks}
        scale_list = [str(s) for s in (rubric.get("scale") or []) if str(s).strip()]
        if criteria:
            rub_head = f"**Rubric:** {rubric.get('title') or rubric.get('slug') or 'Assessment Rubric'}"
            if scale_list:
                rub_head += f" · Scale: {', '.join(scale_list)}"
            rub_rows = []
            for c in criteria:
                ckey = str(c["key"]).strip()
                clabel = str(c.get("label") or c.get("title") or ckey)
                m = marks_by_key.get(ckey)
                mark_val = str(m.get("mark") or "").strip() if m else ""
                comment_val = str(m.get("comment") or "").strip() if m else ""
                rub_rows.append([clabel, mark_val or "not marked", comment_val])
            lines += [
                "## Rubric Assessment",
                "",
                rub_head,
                "",
                _md_table(["Criterion", "Mark", "Comment"], rub_rows),
                "",
            ]
    if cit_sum.get("total_occurrences"):
        lines += [
            "## Citation Audit Summary",
            "",
            f"- Citations scanned: {cit_sum['total_occurrences']} ({cit_sum['unique_refs']} unique references)",
            f"- Checked against library: {cit_sum['in_library_occurrences']} occurrences ({cit_sum['in_library_refs']} refs) · Not in library: {cit_sum['missing_library_refs']} refs",
            f"- Verified: {cit_sum['verified_occurrences']} · Flagged issues: {cit_sum['issue_occurrences']} · Bibliography mismatches: {cit_sum['bib_only_count'] + cit_sum['missing_bib_count']}",
            "",
        ]
    ms_labels = (labels_by_src.get(str(ms["id"])) if (labels_by_src is not None and ms and ms.get("id")) else None) or ((ms.get("page_labels") or []) if ms else [])
    att_labels = {
        str(a["id"]): ((labels_by_src.get(str(a["id"])) if labels_by_src is not None else None) or (a.get("page_labels") or []))
        for a in attachments
        if a.get("id")
    }
    lines += ["## Confirmed Comments (Sorted by Location)", ""]
    if confirmed:
        for f in confirmed:
            att_id = str(f["payload"].get("attachment_source_id") or "")
            f_labels = att_labels.get(att_id, ms_labels) if att_id else ms_labels
            pg = (
                f"{sources.format_page_ref(f['payload']['page'], f_labels)} · "
                if f["payload"].get("page")
                else (f"l. {f['payload']['line']} · " if f["payload"].get("line") else "")
            )
            text = _inline(f["check_note"] or f["ai_comment"])
            cat_key = str(f.get("category") or "")
            verdict_key = str(f.get("verdict_kind") or "")
            cat_lbl = _EVAL_CATEGORY_LABELS.get(cat_key, cat_key.replace("_", " ").capitalize())
            verdict_lbl = _EVAL_VERDICT_LABELS.get(verdict_key, verdict_key.replace("_", " ").capitalize())
            tag = f"**{cat_lbl}** ({verdict_lbl})" if verdict_lbl else f"**{cat_lbl}**"
            lines.append(f"- {pg}{tag}: {text}")
            for qk in ("thesis_quote", "claim_quote", "quote"):
                if f["payload"].get(qk):
                    lines.extend(_prefixed_blockquote(str(f["payload"][qk]), indent="  ", first_prefix="Manuscript: ", quote_wrap=True))
                    break
            for sk in ("cited_quote", "source_quote", "result_quote", "material_quote"):
                if f["payload"].get(sk):
                    lines.extend(_prefixed_blockquote(str(f["payload"][sk]), indent="  ", first_prefix="Source: ", quote_wrap=True))
                    break
    else:
        lines.append("No confirmed comments yet.")
    lines.append("")
    b = ExportBundle()
    b.add_text(f"{rev['slug']}-report.md", "\n".join(lines))
    return b


def export_rubric(ws: Workspace, ref: str) -> ExportBundle:
    r = ws.db.conn.execute("SELECT * FROM rubrics WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if r is None:
        raise LookupError(f"rubric not found: {ref}")
    rub = dict(r)
    scale = json.loads(rub["scale_json"] or "[]")
    criteria = json.loads(rub["criteria_json"] or "[]")
    lines = [f"# Rubric: {rub['title']}", "", f"Scale: {', '.join(scale)}", ""]
    for c in criteria:
        heading = c.get("title") or c.get("label") or c.get("key") or ""
        lines += [f"## {heading} (`{c.get('key', '')}`)", "", c.get("description", ""), ""]
    b = ExportBundle()
    b.add_text(f"{rub['slug']}.md", "\n".join(lines))
    return b

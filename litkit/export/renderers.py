"""Portable GFM Markdown (and CSV/SVG/GraphML/JSON) exporters for every litkit artifact type."""
from __future__ import annotations

import csv
import io
import json
import re
from typing import Any

from ..models import GLYPH
from ..services import coding, comparisons, ingest, knowledge, methods, notes_chats, reviews, sources, synthesis
from ..services.workspace import Workspace, safe_child
from .registry import ExportBundle, csv_cell, register_exporter

_WIKILINK_RE = re.compile(r"\[\[([^\]|]+)(?:\|([^\]]+))?\]\]")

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


def _esc_md_label(text: str) -> str:
    return " ".join(str(text or "").split()).replace("[", "\\[").replace("]", "\\]")


def _resolve_wikilinks(ws: Workspace, text: str, *, rel_prefix: str = "../") -> str:
    """Resolve `[[target]]` / `[[target|alias]]` wikilinks in note prose into clean Markdown links or readable titles."""
    if not text or "[[" not in text:
        return text

    def _replace(match: re.Match[str]) -> str:
        raw_target = match.group(1).strip()
        alias = (match.group(2) or "").strip()
        if not raw_target:
            return alias
        try:
            resolved = notes_chats.resolve_reference(ws, raw_target)
        except (LookupError, ValueError):
            return _esc_md_label(alias or raw_target)
        kind = str(resolved.get("kind") or "")
        label = _esc_md_label(alias or str(resolved.get("label") or raw_target))
        ref_val = str(resolved.get("ref") or "")
        ent_id = str(resolved.get("id") or "")
        if kind == "item":
            return f"[{label} ({ent_id})]({rel_prefix}knowledge/{ref_val}.md)"
        if kind == "source":
            pg = resolved.get("page")
            src_data = resolved.get("data") if isinstance(resolved.get("data"), dict) else None
            pg_labels = src_data.get("page_labels") if src_data else None
            pg_part = f", {sources.format_page_ref(pg, pg_labels)}" if pg else ""
            return f"[{label}{pg_part} ({ref_val})]({rel_prefix}sources/{ref_val}.md)"
        if kind == "quote":
            return f"[{label} ({ent_id})]({rel_prefix}quotes/quotes.md)"
        if kind == "note":
            ndata = resolved.get("data") if isinstance(resolved.get("data"), dict) else None
            rel_note = _note_export_relpath(ws, ndata) if ndata else f"{ref_val}.md"
            return f"[{label}]({rel_prefix}notes/{rel_note})"
        if kind == "collection":
            return f"[{label}]({rel_prefix}collections/collection-{ent_id}.md)"
        if kind == "review":
            return f"[{label}]({rel_prefix}reviews/{ref_val}.md)"
        if kind == "viz":
            return f"[{label}]({rel_prefix}visualizations/{ref_val}.md)"
        if kind == "compare":
            rq_ref = ref_val.split(":", 1)[1] if ":" in ref_val else ref_val
            return f"[{label}]({rel_prefix}comparisons/comparison-{rq_ref}.md)"
        if kind == "map":
            of_ref = ref_val.split(":", 1)[1] if ":" in ref_val else ref_val
            return f"{label} ({of_ref})"
        return label

    return _WIKILINK_RE.sub(_replace, text)


def _owner_label(owner: str) -> str:
    return "Human" if owner == "human" else "AI"


def _check_badge(state: str, retracted: bool = False) -> str:
    glyph = GLYPH.get(state, "○")
    base = f"{glyph} {state}"
    return f"{base} · RETRACTED" if retracted else base


def _origin_note(row: dict[str, Any]) -> str:
    if row.get("owner") == "human" and row.get("origin_actor") == "agent":
        model = row.get("origin_model") or "agent"
        approved = row.get("approved_at") or ""
        return f"Originally extracted by `{model}`; approved by human ({approved})"
    return ""


def _md_table(headers: list[str], rows: list[list[Any]]) -> str:
    esc = lambda v: str(v if v is not None else "").replace("|", "\\|").replace("\n", " ")
    out = [
        "| " + " | ".join(esc(h) for h in headers) + " |",
        "| " + " | ".join("---" for _ in headers) + " |",
    ]
    for r in rows:
        out.append("| " + " | ".join(esc(c) for c in r) + " |")
    return "\n".join(out)


def _frontmatter(fields: dict[str, Any]) -> list[str]:
    entries = [(k, v) for k, v in fields.items() if v is not None and v != ""]
    if not entries:
        return []
    return ["---", *(f"{k}: {json.dumps(v, ensure_ascii=False)}" for k, v in entries), "---", ""]


def _inline(text: Any) -> str:
    return " ".join(str(text or "").split())


def _prefixed_blockquote(
    text: str,
    *,
    indent: str = "",
    first_prefix: str = "",
    quote_wrap: bool = False,
) -> list[str]:
    raw_lines = str(text or "").splitlines() or [""]
    if quote_wrap:
        raw_lines[0] = f'"{raw_lines[0]}'
        raw_lines[-1] = f'{raw_lines[-1]}"'
    return [f"{indent}> {first_prefix if idx == 0 else ''}{ln}" for idx, ln in enumerate(raw_lines)]


def _source_labels_map(ws: Workspace) -> dict[str, list[str]]:
    ingest.ensure_workspace_pdf_page_labels(ws)
    out: dict[str, list[str]] = {}
    for r in ws.db.conn.execute("SELECT id, pages, page_labels_json, page_offset FROM sources").fetchall():
        raw = json.loads(r["page_labels_json"]) if r["page_labels_json"] else []
        out[r["id"]] = sources.resolve_page_labels(int(r["pages"] or 0), raw, r["page_offset"])
    return out


def _quote_block(q: dict[str, Any], source_slug: str = "", page_labels: list[str] | None = None) -> str:
    loc = sources.format_page_ref(q.get("page"), page_labels) if q.get("page") else (q.get("locator") or q.get("locator_type", ""))
    who = _owner_label(q.get("owner", "agent"))
    cite = f"{source_slug}, {loc}" if source_slug else loc
    lbl = _inline(q.get("label") or "")
    lbl_part = f"; {lbl}" if lbl else ""
    lines = [
        *_prefixed_blockquote(str(q.get("text") or "")),
        f"> — `{q['id']}` ({cite}; {who}, {_check_badge(q.get('check_state', 'unchecked'))}{lbl_part})",
    ]
    if note := str(q.get("note") or "").strip():
        lines.extend(_prefixed_blockquote(note, first_prefix="Note: "))
    if cnote := str(q.get("check_note") or "").strip():
        lines.extend(_prefixed_blockquote(cnote, first_prefix="Check note: "))
    return "\n".join(lines)


def export_source(ws: Workspace, ref: str, *, include_text: bool = False, rel_prefix: str = "../") -> ExportBundle:
    ingest.ensure_source_page_labels(ws, ref)
    src = sources.get_source(ws, ref)
    sid, slug, kind = src["id"], src["slug"], src["kind"]
    lines = [f"# {src['title']}", ""]
    meta_rows = [
        ["Slug", f"`{slug}`"],
        ["Kind", kind],
        ["Authors", ", ".join(src["authors"]) or "—"],
        ["Year", src.get("year") or "—"],
        ["Venue", src.get("venue") or "—"],
        ["DOI", f"`{src['doi']}`" if src.get("doi") else "—"],
        ["Metadata Owner", _owner_label(src["owner"])],
    ]
    if src.get("resource_kind"):
        meta_rows.append(["Resource Kind", src["resource_kind"]])
    if src.get("follows_source_id"):
        meta_rows.append(["Follows Draft", f"`{src['follows_source_id']}`"])
    if src.get("collections"):
        meta_rows.append(["Collections", ", ".join(src["collections"])])
    lines += [_md_table(["Field", "Value"], meta_rows), ""]

    if kind == "manuscript":
        evals = [dict(r) for r in ws.db.conn.execute("SELECT id, slug, title FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id = ?", (sid,)).fetchall()]
        if evals:
            lines += ["## Linked Evaluations", ""] + [f"- `{e['slug']}` — {e['title']}" for e in evals] + [""]

    if card := src.get("card"):
        lines += ["## Source Card", "", *_prefixed_blockquote(card.get("summary") or "—"), ""]
    if src["types"]:
        lines += ["## Paper Types", ""]
        lines += [f"- **{_inline(t['label'])}** ({_owner_label(t['owner'])}, {_check_badge(t['check_state'])})" for t in src["types"]]
        lines.append("")
    if src["profile"]:
        lines += ["## Study Profile", ""]
        prows = [
            [f, p["value"], _owner_label(p["owner"]), _check_badge(p["check_state"]), f"`{p['quote_id']}`" if p.get("quote_id") else "—"]
            for f, p in sorted(src["profile"].items())
        ]
        lines += [_md_table(["Field", "Value", "Owner", "Check", "Quote"], prows), ""]
    if src["paper_questions"]:
        lines += ["## What This Paper Sets Out To Do", ""]
        lines += [f"- `{pq['id']}`: {_inline(pq['question'])} ({_owner_label(pq['owner'])})" for pq in src["paper_questions"]]
        lines.append("")
    if src["rq_coverage"]:
        lines += ["## Vault RQ Coverage", ""]
        lines += [_md_table(["RQ", "Coverage", "Note", "Owner"], [[c["rq_id"], "rejected (counts as not read)" if c["check_state"] == "rejected" else c["coverage"], c["note"], _owner_label(c["owner"])] for c in src["rq_coverage"]]), ""]
    if src["summaries"]:
        lines += ["## Targeted Summaries (Leads Only)", ""]
        for sm in src["summaries"]:
            lines += [f"### {_inline(sm['focus'])} ({_owner_label(sm['owner'])})", "", *_prefixed_blockquote(sm["summary"]), ""]

    page_labels = src.get("page_labels") or []
    figs = [dict(r) for r in ws.db.conn.execute("SELECT * FROM source_figures WHERE source_id = ? ORDER BY fig_id", (sid,)).fetchall()]
    if figs:
        lines += ["## Figures & Tables", ""]
        for fg in figs:
            fg_pg = sources.format_page_ref(fg.get("page"), page_labels) or "p. ?"
            lines += [f"- **{_inline(fg['label'] or fg['fig_id'])}** ({fg_pg}): {_inline(fg['caption'])}"]
            if fg.get("ai_description"):
                lines += [f"  - *AI description (lead only)*: {_inline(fg['ai_description'])}"]
        lines.append("")

    qrows = [dict(r) for r in ws.db.conn.execute("SELECT * FROM quotes WHERE source_id = ? ORDER BY created_at", (sid,)).fetchall()]
    ev_quotes = [q for q in qrows if q.get("check_state") != "rejected" and (q.get("label") or "") != "critique"]
    crit_quotes = [q for q in qrows if q.get("check_state") != "rejected" and (q.get("label") or "") == "critique"]
    rej_quotes = [q for q in qrows if q.get("check_state") == "rejected"]
    if ev_quotes:
        lines += ["## Verified Quotes", ""]
        for q in ev_quotes:
            lines += [_quote_block(q, slug, page_labels), ""]
    if crit_quotes:
        lines += ["## Critiques (not evidence)", ""]
        for q in crit_quotes:
            lines += [_quote_block(q, slug, page_labels), ""]
    if rej_quotes:
        lines += ["## Rejected Passages", ""]
        for q in rej_quotes:
            lines += [_quote_block(q, slug, page_labels), ""]

    items = knowledge.list_items(ws, source_id=sid)
    if items:
        lines += ["## Linked Knowledge Items", ""]
        for it in items:
            raw_stmt = _inline(it["statement"])
            stmt = f"~~{raw_stmt}~~" if it["retracted"] else raw_stmt
            lines.append(f"- [`{it['id']}`]({rel_prefix}knowledge/{it['id']}.md) **{it['kind']}** ({_owner_label(it['owner'])}, {_check_badge(it['effective_check_state'], it['retracted'])}): {stmt}")
        lines.append("")

    if include_text:
        raw_path = safe_child(ws.source_dir(sid, kind), "raw.md")
        if raw_path.is_file():
            lines += ["## Extracted Text", "", raw_path.read_text(encoding="utf-8", errors="replace"), ""]

    b = ExportBundle()
    b.add_text(f"{slug}.md", "\n".join(lines))
    return b


def export_item(
    ws: Workspace,
    item_id: str,
    *,
    rel_prefix: str = "../",
    item: dict[str, Any] | None = None,
    source_map: dict[str, tuple[str, str]] | None = None,
) -> ExportBundle:
    it = item if item is not None else knowledge.get_item(ws, item_id)
    raw_stmt = _inline(it["statement"])
    stmt = f"~~{raw_stmt}~~" if it["retracted"] else raw_stmt
    lines = [*_frontmatter({"project_id": it.get("project_id")}), f"# {it['id']} ({it['kind']})", "", stmt, ""]
    meta = [
        ["Owner", _owner_label(it["owner"])],
        ["Check State", _check_badge(it["effective_check_state"], it["retracted"])],
        ["Created", it["created_at"]],
    ]
    if it.get("source_id"):
        s_entry = source_map.get(it["source_id"]) if source_map is not None else None
        if s_entry is None:
            srow = ws.db.conn.execute("SELECT slug, title FROM sources WHERE id = ?", (it["source_id"],)).fetchone()
            s_entry = (srow["slug"], srow["title"]) if srow else None
        if s_entry is not None:
            meta.append(["Source", f"[{s_entry[1]}]({rel_prefix}sources/{s_entry[0]}.md)"])
    for label, key in (("Stance", "stance"), ("Design", "design"), ("Sample N", "sample_n"), ("Scope", "scope_text"), ("Method", "method"), ("Type", "model_type"), ("Predicts", "predicts"), ("Expected Answer", "expected_answer")):
        if it.get(key):
            meta.append([label, it[key]])
    if it.get("check_note"):
        cn_label = "Rejection Reason" if it["effective_check_state"] == "rejected" else "Check Note"
        meta.append([cn_label, it["check_note"]])
    if it["retracted"] and it.get("retracted_reason"):
        meta.append(["Retraction Reason", it["retracted_reason"]])
    if origin := _origin_note(it):
        meta.append(["Audit Provenance", origin])
    lines += [_md_table(["Field", "Value"], meta), ""]

    if grade := it.get("grade"):
        lines += ["## GRADE Certainty", ""]
        grows = [["Overall", grade.get("overall") or "—", grade.get("basis") or ""]]
        for dom, val in (grade.get("domains") or {}).items():
            grows.append([dom, val, (grade.get("notes") or {}).get(dom, "")])
        lines += [_md_table(["Domain", "Rating", "Note"], grows), ""]

    if it["quotes"]:
        def _q_slug(q: dict[str, Any]) -> str:
            qsid = q.get("source_id")
            if not qsid:
                return ""
            if source_map is not None and qsid in source_map:
                return source_map[qsid][0]
            r = ws.db.conn.execute("SELECT slug FROM sources WHERE id = ?", (qsid,)).fetchone()
            return r["slug"] if r else ""

        labels_by_src = _source_labels_map(ws)
        ev_qs = [q for q in it["quotes"] if q.get("check_state") != "rejected"]
        rej_qs = [q for q in it["quotes"] if q.get("check_state") == "rejected"]
        if ev_qs:
            lines += ["## Verbatim Quotes", ""]
            for q in ev_qs:
                lines += [_quote_block(q, _q_slug(q), labels_by_src.get(q.get("source_id") or "")), ""]
        if rej_qs:
            lines += ["## Rejected Passages", ""]
            for q in rej_qs:
                lines += [_quote_block(q, _q_slug(q), labels_by_src.get(q.get("source_id") or "")), ""]

    if it["critiques"]:
        lines += ["## Critique (not evidence)", "", *(f"- {_inline(c['note'])} ({_owner_label(c['owner'])}, `{c['id']}`)" for c in it["critiques"]), ""]

    if it["paper_questions"]:
        lines += ["## Answers Its Paper's Own Question", ""]
        lines += [f"- `{pq['id']}`: {_inline(pq['question'])} ({_owner_label(pq['owner'])})" for pq in it["paper_questions"]]
        lines.append("")

    if it["relations"]:
        lines += ["## Relations", ""]
        for rel in it["relations"]:
            lines.append(f"- **{rel['rel']}** -> [`{rel['dst_item_id']}`]({rel['dst_item_id']}.md) ({_owner_label(rel['owner'])})")
        lines.append("")

    if it["objections"]:
        lines += ["## Objections", ""]
        for o in it["objections"]:
            flag = "settled" if o["settled"] else "open"
            lines.append(f"- **{_inline(o['who'])}** ({flag}): {_inline(o['why'])}")
        lines.append("")

    b = ExportBundle()
    b.add_text(f"{it['id']}.md", "\n".join(lines))
    return b


def export_methods(ws: Workspace, _: str | None = None) -> ExportBundle:
    lines = ["# Methods", ""]
    labels_by_src = _source_labels_map(ws)
    for m in methods.list_methods(ws):
        lines += [f"## {_inline(m['name'])} (`{m['id']}`)", ""]
        if m["aliases"]:
            lines += [f"Also called: {', '.join(_inline(a) for a in m['aliases'])}", ""]
        if m["description"]:
            lines += [*_prefixed_blockquote(f"{m['description']} ({_owner_label(m['owner'])})"), ""]
        lines += [
            f"- {p['source_slug']}{', ' + sources.format_page_ref(p['page'], labels_by_src.get(p.get('source_id') or '')) if p['page'] else ''}: “{' '.join(p['text'].split())}” (`{p['id']}`)"
            for p in m["passages"]
        ]
        lines.append("")
    b = ExportBundle()
    b.add_text("methods.md", "\n".join(lines))
    return b


def export_quotes(ws: Workspace, source_ref: str | None = None) -> ExportBundle:
    if source_ref:
        ingest.ensure_source_page_labels(ws, source_ref)
        src = sources.get_source(ws, source_ref)
        rows = [dict(r) for r in ws.db.conn.execute("SELECT * FROM quotes WHERE source_id = ? ORDER BY created_at", (src["id"],)).fetchall()]
        title, fname = f"Verified Quotes — {src['title']}", f"{src['slug']}-quotes.md"
        slug_map = {src["id"]: src["slug"]}
        labels_by_src = {src["id"]: src.get("page_labels") or []}
    else:
        rows = [dict(r) for r in ws.db.conn.execute("SELECT * FROM quotes ORDER BY source_id, created_at").fetchall()]
        slug_map = {r["id"]: r["slug"] for r in ws.db.conn.execute("SELECT id, slug FROM sources").fetchall()}
        labels_by_src = _source_labels_map(ws)
        title, fname = "All Verified Quotes", "quotes.md"
    ev_rows = [q for q in rows if q.get("check_state") != "rejected" and (q.get("label") or "") != "critique"]
    crit_rows = [q for q in rows if q.get("check_state") != "rejected" and (q.get("label") or "") == "critique"]
    rej_rows = [q for q in rows if q.get("check_state") == "rejected"]
    lines = [f"# {title}", ""]
    for q in ev_rows:
        lines += [_quote_block(q, slug_map.get(q["source_id"], ""), labels_by_src.get(q["source_id"])), ""]
    if crit_rows:
        lines += ["## Critiques (not evidence)", ""]
        for q in crit_rows:
            lines += [_quote_block(q, slug_map.get(q["source_id"], ""), labels_by_src.get(q["source_id"])), ""]
    if rej_rows:
        lines += ["## Rejected Passages", ""]
        for q in rej_rows:
            lines += [_quote_block(q, slug_map.get(q["source_id"], ""), labels_by_src.get(q["source_id"])), ""]
    b = ExportBundle()
    b.add_text(fname, "\n".join(lines))
    return b


def export_single_quote(ws: Workspace, quote_id: str) -> ExportBundle:
    r = ws.db.conn.execute("SELECT * FROM quotes WHERE id = ?", (quote_id,)).fetchone()
    if r is None:
        raise LookupError(f"quote not found: {quote_id}")
    q = dict(r)
    if q.get("source_id"):
        ingest.ensure_source_page_labels(ws, q["source_id"])
    srow = ws.db.conn.execute("SELECT slug, pages, page_labels_json, page_offset FROM sources WHERE id = ?", (q["source_id"],)).fetchone()
    pg_labels = (
        sources.resolve_page_labels(int(srow["pages"] or 0), json.loads(srow["page_labels_json"]) if srow["page_labels_json"] else [], srow["page_offset"])
        if srow
        else []
    )
    lines = [f"# Quote `{q['id']}`", "", _quote_block(q, srow["slug"] if srow else "", pg_labels), ""]
    b = ExportBundle()
    b.add_text(f"{q['id']}.md", "\n".join(lines))
    return b


def export_work(ws: Workspace, ref: str) -> ExportBundle:
    r = ws.db.conn.execute("SELECT * FROM works WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if r is None:
        raise LookupError(f"work not found: {ref}")
    w = dict(r)
    meta = [
        ["Slug", f"`{w['slug']}`"],
        ["Authors", ", ".join(json.loads(w["authors_json"] or "[]")) or "—"],
        ["Year", w.get("year") or "—"],
        ["DOI", w.get("doi") or "—"],
    ]
    if w.get("matched_source_id"):
        ms = ws.db.conn.execute("SELECT slug, title FROM sources WHERE id = ?", (w["matched_source_id"],)).fetchone()
        if ms:
            meta.append(["Matched Paper", f"[{ms['title']}](../sources/{ms['slug']}.md)"])
    lines = [
        f"# {w['title'] or w['slug']}",
        "",
        _md_table(["Field", "Value"], meta),
        "",
        "## Reference",
        "",
        w["reference_text"] or "—",
        "",
    ]
    fa_items = [dict(x) for x in ws.db.conn.execute("SELECT id, statement, owner FROM items WHERE about_work_id = ? AND retracted = 0", (w["id"],)).fetchall()]
    if fa_items:
        lines += ["## Cited Claims About This Work", ""]
        for it in fa_items:
            lines.append(f"- [`{it['id']}`](../knowledge/{it['id']}.md) ({_owner_label(it['owner'])}): {it['statement']}")
        lines.append("")
    b = ExportBundle()
    b.add_text(f"{w['slug']}.md", "\n".join(lines))
    return b


def export_study(ws: Workspace, ref: str) -> ExportBundle:
    r = ws.db.conn.execute("SELECT * FROM studies WHERE id = ? OR name = ?", (ref, ref)).fetchone()
    if r is None:
        raise LookupError(f"study not found: {ref}")
    st = dict(r)
    prof = json.loads(st["profile_json"] or "{}")
    members = [dict(m) for m in ws.db.conn.execute("SELECT slug, title FROM sources WHERE study_id = ? ORDER BY slug", (st["id"],)).fetchall()]
    lines = [f"# Study: {st['name']}", ""]
    if prof:
        lines += ["## Study Profile", "", _md_table(["Field", "Value"], [[k, v] for k, v in sorted(prof.items())]), ""]
    if members:
        lines += ["## Transcripts", ""] + [f"- `{m['slug']}` — {m['title']}" for m in members] + [""]
    b = ExportBundle()
    b.add_text(f"study-{st['id']}.md", "\n".join(lines))
    return b


def export_collection(ws: Workspace, ref: str) -> ExportBundle:
    r = ws.db.conn.execute("SELECT * FROM collections WHERE id = ? OR name = ?", (ref, ref)).fetchone()
    if r is None:
        raise LookupError(f"collection not found: {ref}")
    col = dict(r)
    all_cols = sources.list_collections(ws)
    col_meta = next((c for c in all_cols if c["id"] == col["id"]), None)
    heading = col_meta["path"] if col_meta and col_meta.get("path") else col["name"]
    sub_cols = [c for c in all_cols if c.get("parent_id") == col["id"]]
    members = ws.db.conn.execute(
        "SELECT s.slug, s.title, s.year, sc.owner, sc.reason FROM source_collections sc JOIN sources s ON s.id = sc.source_id WHERE sc.collection_id = ? AND s.kind != 'manuscript' ORDER BY s.slug",
        (col["id"],),
    ).fetchall()
    lines = [f"# Collection: {heading}", "", col["description"] or "—", ""]
    if sub_cols:
        lines += [
            "## Sub-collections",
            "",
            *[f"- `{sc['name']}` ({sc.get('total_count', sc.get('source_count', 0))} papers)" for sc in sub_cols],
            "",
        ]
    if members:
        if any(str(m["reason"] or "").strip() for m in members):
            lines += [
                _md_table(
                    ["Slug", "Title", "Year", "Owner", "Relevance"],
                    [[m["slug"], m["title"], m["year"] or "—", _owner_label(m["owner"]), m["reason"] or "—"] for m in members],
                ),
                "",
            ]
        else:
            lines += [_md_table(["Slug", "Title", "Year", "Owner"], [[m["slug"], m["title"], m["year"] or "—", _owner_label(m["owner"])] for m in members]), ""]
    b = ExportBundle()
    b.add_text(f"collection-{col['id']}.md", "\n".join(lines))
    return b


def export_annotations(ws: Workspace, source_ref: str) -> ExportBundle:
    ingest.ensure_source_page_labels(ws, source_ref)
    src = sources.get_source(ws, source_ref)
    page_labels = src.get("page_labels") or []
    rows = [dict(r) for r in ws.db.conn.execute("SELECT * FROM annotations WHERE source_id = ? ORDER BY page, created_at", (src["id"],)).fetchall()]
    lines = [f"# Highlights & Annotations — {src['title']}", "", "*Reading pointers only; never evidence.*", ""]
    for a in rows:
        pg_lbl = sources.format_page_ref(a.get("page"), page_labels) or "p. ?"
        owner_tag = f" · {_owner_label(a.get('owner', 'human'))}" if a.get("owner") == "agent" else ""
        lines += [f"- **{pg_lbl}** ({a['color']}{owner_tag}): {_inline(a['text'])}"]
        if a.get("note"):
            lines.append(f"  - Note: {_inline(a['note'])}")
    lines.append("")
    b = ExportBundle()
    b.add_text(f"{src['slug']}-annotations.md", "\n".join(lines))
    return b


def export_cluster(ws: Workspace, ref: str) -> ExportBundle:
    r = ws.db.conn.execute("SELECT * FROM clusters WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if r is None:
        raise LookupError(f"cluster not found: {ref}")
    cl = dict(r)
    groups = json.loads(cl["groups_json"] or "[]")
    lines = [f"# {cl['title']} ({cl['kind']} codebook)", "", f"Method: `{cl['method']}` · Updated: {cl['updated_at']}", ""]
    for g in groups:
        lines += [f"## {g['name']} ({_owner_label(g.get('owner', 'agent'))})", ""]
        for lbl in g.get("labels") or []:
            lines.append(f"- **{_inline(lbl['name'])}** ({_owner_label(lbl.get('owner', 'agent'))}, {len(lbl.get('items') or [])} items)")
            if lbl.get("definition"):
                lines.append(f"  - *{_inline(lbl['definition'])}*")
            for iid in lbl.get("items") or []:
                lines.append(f"  - `{iid}`")
        lines.append("")
    b = ExportBundle()
    b.add_text(f"{cl['slug']}-codebook.md", "\n".join(lines))
    return b


def export_paper_map(ws: Workspace, ref: str) -> ExportBundle:
    proj = synthesis.project_paper_map(ws, ref)
    m = proj["map"]
    axes = m["axes"]
    pts = proj["points"]
    lines = [
        f"# Paper Map: {m['title']}",
        "",
        f"- X-axis: **{axes['x']['neg']}** ↔ **{axes['x']['pos']}**",
        f"- Y-axis: **{axes['y']['neg']}** ↔ **{axes['y']['pos']}**",
        "",
        _md_table(["Slug", "Title", "X", "Y"], [[p["slug"], p["title"], p["x"], p["y"]] for p in pts]),
        "",
    ]
    # Simple standalone SVG scatter
    svg_dots = []
    for p in pts:
        cx = 250 + max(-1.0, min(1.0, p["x"])) * 190
        cy = 180 - max(-1.0, min(1.0, p["y"])) * 140
        safe_lbl = p["slug"].replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        svg_dots.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="5" fill="#2563eb"/><text x="{cx + 7:.1f}" y="{cy + 4:.1f}" font-size="11">{safe_lbl}</text>')
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 360">'
        '<rect width="500" height="360" fill="#ffffff"/>'
        '<line x1="50" y1="180" x2="450" y2="180" stroke="#cbd5e1"/>'
        '<line x1="250" y1="30" x2="250" y2="330" stroke="#cbd5e1"/>'
        + "".join(svg_dots)
        + "</svg>"
    )
    b = ExportBundle()
    b.add_text(f"{m['slug']}.md", "\n".join(lines))
    b.add_text(f"{m['slug']}.svg", svg, sanitize_md=False)
    return b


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


def export_comparison(ws: Workspace, rq_id: str) -> ExportBundle:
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
        lines += ["## " + {"explanation": "Explanations", "process": "Processes", "method": "Methods"}[t["type"]], ""]
        lines += [_md_table(["Candidate", *(c["name"] + (" (essential)" if c["essential"] else "") for c in cols)], body), ""]
        if mixed := [c["name"] for c in cols if c["mixed_conditions"]]:
            lines += [f"Measured under different conditions, so not directly comparable: {', '.join(mixed)}.", ""]
        if sources_:
            lines += ["### Evidence", "", *sources_, ""]
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["type", "candidate_id", "candidate", "capability", "essential", "value", "basis", "results", "note", "owner", "check_state", "evidence"])
    w.writerows([csv_cell(x) for x in row] for row in rows)
    b = ExportBundle()
    b.add_text(f"comparison-{rq_id}.md", "\n".join(lines))
    b.add_text(f"comparison-{rq_id}.csv", buf.getvalue(), sanitize_md=False)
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


def export_viz(ws: Workspace, ref: str) -> ExportBundle:
    data = synthesis.render_viz(ws, ref, fmt="layout")
    svg = synthesis.render_viz(ws, ref, fmt="svg")
    meta = data["meta"]
    slug = meta["slug"]
    spec = data["spec"]
    lines = [
        f"# Visualization: {meta['title']}",
        "",
        f"Kind: `{spec.get('kind', 'graph')}` · Owner: {_owner_label(meta['owner'])} · *Lead only*",
        "",
        f"![{_esc_md_label(meta['title'])}](./{slug}.svg)",
        "",
    ]
    b = ExportBundle()
    b.add_text(f"{slug}.md", "\n".join(lines))
    b.add_text(f"{slug}.svg", svg, sanitize_md=False)
    b.add_text(f"{slug}.json", json.dumps(data, ensure_ascii=False, indent=2), sanitize_md=False)
    if spec.get("kind") in ("graph", "hierarchy", "flow"):
        b.add_text(f"{slug}.graphml", synthesis.render_viz(ws, ref, fmt="graphml"), sanitize_md=False)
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
            if grade := sf.get("grade"):
                grade_rows = [["Overall", grade.get("overall") or "—", grade.get("basis") or ""]]
                for dom, val in (grade.get("domains") or {}).items():
                    grade_rows.append([dom, val, (grade.get("notes") or {}).get(dom, "")])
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
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow([csv_cell(h) for h in csv_headers])
        for r in csv_rows:
            w.writerow([csv_cell(c) for c in r])
        b.add_text(f"{rev['slug']}.csv", buf.getvalue(), sanitize_md=False)
    return b


def _safe_loc_int(val: Any) -> int:
    try:
        return int(val)
    except (TypeError, ValueError):
        return 999999


def export_evaluation(ws: Workspace, ref: str) -> ExportBundle:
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
    ms_labels = (ms.get("page_labels") or []) if ms else []
    att_labels = {str(a["id"]): (a.get("page_labels") or []) for a in attachments if a.get("id")}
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


def _note_export_relpath(ws: Workspace, note: dict[str, Any]) -> str:
    """Return a portable, ZIP-safe relative Markdown path under `notes/` mirroring folder hierarchy."""
    from ..services.workspace import slugify

    slug = str(note.get("slug") or note.get("id") or "note")
    fid = note.get("folder_id")
    if not fid:
        return f"{slug}.md"
    by_id, _, _ = notes_chats._note_folder_tree_meta(ws)
    if str(fid) not in by_id:
        return f"{slug}.md"
    _, _, ancestors = notes_chats._note_folder_path(str(fid), by_id)
    segs = [slugify(a["name"], 40) for a in ancestors if a.get("name")]
    if segs and segs[0] == "versions":
        segs[0] = "versions-folder"
    return f"{'/'.join(segs)}/{slug}.md" if segs else f"{slug}.md"


def export_note(ws: Workspace, ref: str) -> ExportBundle:
    r = ws.db.conn.execute("SELECT * FROM notes WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if r is None:
        raise LookupError(f"note not found: {ref}")
    n = notes_chats._hydrate_note(ws, r)
    relpath = _note_export_relpath(ws, n)
    depth = relpath.count("/")
    rel_prefix = "../" * (depth + 1)
    ver_link_prefix = "../" * depth if depth > 0 else "./"
    marks = n["marks"]
    versions = [
        dict(v)
        for v in ws.db.conn.execute(
            "SELECT * FROM note_versions WHERE note_id = ? ORDER BY version_no ASC",
            (n["id"],),
        ).fetchall()
    ]
    inc_ev = bool(n.get("include_in_evidence"))
    if inc_ev:
        note_label = "*User note (included in evidence).*"
    elif n.get("owner") == "agent":
        note_label = "*AI-drafted note.*"
    else:
        note_label = "*User note.*"
    fm: dict[str, Any] = {"project_id": n.get("project_id"), "owner": n.get("owner"), "include_in_evidence": inc_ev}
    if n.get("folder_path"):
        fm["folder"] = n["folder_path"]
    lines = [
        *_frontmatter(fm),
        f"# {n['title']}",
        "",
        note_label,
        "",
        _resolve_wikilinks(ws, n["body_md"] or "", rel_prefix=rel_prefix),
        "",
    ]
    if marks:
        lines += ["## Point-Check Marks", "", _md_table(["Statement", "Mark", "Reason"], [[m.get("text", ""), f"{m.get('mark', '')} (stale)" if m.get("stale") else m.get("mark", ""), m.get("why", "")] for m in marks]), ""]
    if versions:
        lines += ["## Saved Versions", ""]
        for v in versions:
            desc = f" — {v['description']}" if v.get("description") else ""
            lines.append(f"- [v{v['version_no']}: {v['name']}]({ver_link_prefix}versions/{n['slug']}/v{v['version_no']}.md) ({v['created_at']}){desc}")
        lines.append("")
    b = ExportBundle()
    b.add_text(relpath, "\n".join(lines))
    for v in versions:
        v_lines = [
            *_frontmatter({
                "note_id": n["id"],
                "version_id": v["id"],
                "version_no": v["version_no"],
                "name": v["name"],
                "created_at": v["created_at"],
                "project_id": n.get("project_id"),
                **({"folder": n["folder_path"]} if n.get("folder_path") else {}),
            }),
            f"# {v['title']}",
            "",
        ]
        if v.get("description"):
            v_lines += [f"*{v['description']}*", ""]
        v_lines += [_resolve_wikilinks(ws, v["body_md"] or "", rel_prefix="../../../"), ""]
        b.add_text(f"versions/{n['slug']}/v{v['version_no']}.md", "\n".join(v_lines))
    return b


def export_synth_project(ws: Workspace, ref: str) -> ExportBundle:
    r = ws.db.conn.execute("SELECT * FROM synth_projects WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if r is None:
        raise LookupError(f"project not found: {ref}")
    proj = dict(r)
    scope = json.loads(proj["scope_json"] or "{}")
    notes = [
        dict(x)
        for x in ws.db.conn.execute(
            "SELECT id, slug, title, folder_id FROM notes WHERE project_id = ? ORDER BY slug",
            (proj["id"],),
        ).fetchall()
    ]
    items = [
        dict(x)
        for x in ws.db.conn.execute(
            "SELECT id, kind, statement, owner FROM items WHERE project_id = ? ORDER BY created_at",
            (proj["id"],),
        ).fetchall()
    ]
    chats = [
        dict(x)
        for x in ws.db.conn.execute(
            "SELECT id, title, kind FROM chats WHERE project_id = ? ORDER BY created_at",
            (proj["id"],),
        ).fetchall()
    ]
    lines = [
        *_frontmatter({
            "project_id": proj["id"],
            "slug": proj["slug"],
            "created_at": proj["created_at"],
            "updated_at": proj["updated_at"],
        }),
        f"# Project: {proj['title']}",
        "",
    ]
    if proj.get("description"):
        lines += [proj["description"], ""]
    if scope:
        scope_rows = [
            [k, ", ".join(str(v) for v in vals) if isinstance(vals, list) else str(vals)]
            for k, vals in sorted(scope.items())
            if vals
        ]
        if scope_rows:
            lines += ["## Scope", "", _md_table(["Dimension", "Values"], scope_rows), ""]
    if notes:
        lines += ["## Notes", ""] + [f"- [{n['title']}](../notes/{_note_export_relpath(ws, n)})" for n in notes] + [""]
    if items:
        lines += ["## Linked Knowledge Items", ""]
        lines += [f"- [`{it['id']}`](../knowledge/{it['id']}.md) ({it['kind']}, {_owner_label(it['owner'])}): {it['statement']}" for it in items]
        lines.append("")
    if chats:
        lines += ["## Chats", ""]
        lines += [
            f"- [{ch['title'] or ch['id']}](../{'manuscripts/chats' if ch['kind'] == 'manuscript' else 'chats'}/{ch['id']}.md) (`{ch['kind']}`)"
            for ch in chats
        ]
        lines.append("")
    b = ExportBundle()
    b.add_text(f"{proj['slug']}.md", "\n".join(lines))
    return b


def export_chat(ws: Workspace, chat_id: str) -> ExportBundle:
    r = ws.db.conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
    if r is None:
        raise LookupError(f"chat not found: {chat_id}")
    ch = dict(r)
    msgs = json.loads(ch["messages_json"] or "[]")
    lines = [*_frontmatter({"project_id": ch.get("project_id")}), f"# Chat: {ch['title']} ({ch['kind']})", ""]
    cited_ids: list[str] = []
    for m in msgs:
        txt = m.get("content", "")
        lines += [f"### {m.get('role', 'user').title()} ({m.get('at', '')})", "", txt, ""]
        for cid in re.findall(r"\b(?:fn|fa|sf|mo|rq|q)-[a-f0-9]{6,12}\b", txt):
            if cid not in cited_ids:
                cited_ids.append(cid)
    if cited_ids:
        lines += ["## Cited Claims & Quotes Appendix", ""]
        for cid in cited_ids:
            if cid.startswith("q-"):
                qrow = ws.db.conn.execute("SELECT * FROM quotes WHERE id = ?", (cid,)).fetchone()
                if qrow:
                    lines += [_quote_block(dict(qrow)), ""]
            else:
                irow = ws.db.conn.execute("SELECT id, kind, statement, owner FROM items WHERE id = ?", (cid,)).fetchone()
                if irow:
                    lines.append(f"- `{irow['id']}` ({irow['kind']}, {_owner_label(irow['owner'])}): {irow['statement']}")
        lines.append("")
    b = ExportBundle()
    b.add_text(f"{ch['id']}.md", "\n".join(lines))
    return b


def export_codebook(ws: Workspace, ref: str, *, include_csv: bool = True) -> ExportBundle:
    """Export a hierarchical qualitative codebook (up to 3 tiers) as GFM Markdown + formula-safe coding matrix CSV."""
    cb = coding.get_codebook(ws, ref, include_rejected=False)
    lines = [f"# Codebook: {cb['title']}", ""]
    if cb["description"]:
        lines += [cb["description"], ""]
    stats = cb["stats"]
    lines += [
        f"Codes: {stats['node_count']} ({stats['leaf_count']} leaf) · Max depth: {stats['max_depth']}/3 · "
        f"Coded passages: {stats['assignment_count']} · Sources: {stats['source_count']} · Updated: {cb['updated_at']}",
        "",
    ]

    labels_by_src = _source_labels_map(ws)
    assigns_by_code: dict[str, list[dict[str, Any]]] = {}
    for a in cb["assignments"]:
        if a["check_state"] != "rejected":
            assigns_by_code.setdefault(a["code_id"], []).append(a)

    def _emit_nodes(nodes_list: list[dict[str, Any]]) -> None:
        for n in nodes_list:
            depth = int(n["depth"])
            heading = "#" * min(depth + 1, 4)
            badge = f"{_owner_label(n['owner'])}, {_check_badge(n['check_state'])}"
            role = "leaf" if n["is_leaf"] else "group"
            lines.append(f"{heading} {n['name']} ({role} · {badge} · {n['total_count']})")
            lines.append("")
            if n["definition"]:
                def_lines = [f"> {ln}" for ln in str(n["definition"]).splitlines()]
                lines.extend([*def_lines, ""])
            if orig := _origin_note(n):
                lines.extend([f"*{orig}*", ""])
            if n["is_leaf"]:
                for a in assigns_by_code.get(n["id"], ()):
                    ltype = str(a.get("locator_type") or "page")
                    if a.get("page") and ltype == "page":
                        loc = sources.format_page_ref(a["page"], labels_by_src.get(a.get("source_id") or ""))
                    else:
                        loc = a["locator"] or (sources.format_page_ref(a["page"], labels_by_src.get(a.get("source_id") or "")) if a.get("page") else "")
                    sp = f" · {a['speaker']}" if a.get("speaker") else ""
                    ab = f"{_owner_label(a['owner'])}, {_check_badge(a['check_state'])}"
                    qtxt = " ".join(str(a["quote_text"] or "").splitlines())
                    lines.append(f"- `{a['quote_id']}` (`{a['source_slug']}` {loc}{sp}; {ab}): “{qtxt}”")
                    if a.get("note"):
                        ntxt = " ".join(str(a["note"]).splitlines())
                        lines.append(f"  - Memo: {ntxt}")
                    if aorig := _origin_note(a):
                        lines.append(f"  - *{aorig}*")
                if assigns_by_code.get(n["id"]):
                    lines.append("")
            if n.get("children"):
                _emit_nodes(n["children"])

    if cb["tree"]:
        _emit_nodes(cb["tree"])
    else:
        lines += ["*No codes defined yet.*", ""]

    mat = cb["matrix"]
    if mat["sources"] and mat["rows"]:
        lines += ["## Coding Matrix (Codes × Sources)", ""]
        headers = ["Code", "Tier", "Total", *[s["slug"] for s in mat["sources"]]]
        rows = [
            [
                ("  " * (int(r["depth"]) - 1)) + r["name"],
                str(r["depth"]),
                str(r["total_count"]),
                *[str(r["counts"].get(s["id"], 0)) for s in mat["sources"]],
            ]
            for r in mat["rows"]
        ]
        lines += [_md_table(headers, rows), ""]

    b = ExportBundle()
    b.add_text(f"{cb['slug']}-codebook.md", "\n".join(lines))
    if include_csv:
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow([csv_cell(h) for h in ["code_id", "path", "tier", "is_leaf", "total", *[s["slug"] for s in mat["sources"]]]])
        for r in mat["rows"]:
            writer.writerow([
                csv_cell(v)
                for v in [
                    r["code_id"],
                    r["path"],
                    r["depth"],
                    "yes" if r["is_leaf"] else "no",
                    r["total_count"],
                    *[r["counts"].get(s["id"], 0) for s in mat["sources"]],
                ]
            ])
        b.add_text(f"{cb['slug']}-matrix.csv", buf.getvalue(), sanitize_md=False)
    return b


def register_all() -> None:
    for kind in ("paper", "transcript", "resource", "manuscript"):
        register_exporter(kind, export_source)
    register_exporter("item", export_item)
    register_exporter("quote", export_single_quote)
    register_exporter("quotes", export_quotes)
    register_exporter("methods", export_methods)
    register_exporter("work", export_work)
    register_exporter("study", export_study)
    register_exporter("collection", export_collection)
    register_exporter("annotations", export_annotations)
    register_exporter("cluster", export_cluster)
    register_exporter("rq-cluster", export_cluster)
    register_exporter("codebook", export_codebook)
    register_exporter("paper-map", export_paper_map)
    register_exporter("rq-tracking", export_rq_tracking)
    register_exporter("questions", export_open_questions)
    register_exporter("comparison", export_comparison)
    register_exporter("viz", export_viz)
    register_exporter("review", export_review)
    register_exporter("evaluation", export_evaluation)
    register_exporter("rubric", export_rubric)
    register_exporter("project", export_synth_project)
    register_exporter("note", export_note)
    register_exporter("chat", export_chat)

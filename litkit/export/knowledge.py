"""Portable GFM Markdown exporters for sources, knowledge items, quotes, methods, works, studies, collections, and annotations."""
from __future__ import annotations

import json
from typing import Any

from ..services import ingest, knowledge, methods, sources
from ..services.workspace import Workspace, safe_child
from ._md import (
    _check_badge,
    _claim_type_label,
    _esc_md_label,
    _frontmatter,
    _grade_rows,
    _inline,
    _item_kind_label,
    _md_table,
    _origin_note,
    _owner_label,
    _prefixed_blockquote,
    _quote_block,
    _render_quote_sections,
    _source_labels_map,
)
from .registry import ExportBundle


def check_source_export_kind(src: dict[str, Any], expected_kind: str, ref: str) -> None:
    """Enforce that a resolved source matches the requested export kind (including resource attachments)."""
    if expected_kind == "resource":
        if src["kind"] != "manuscript" or not (src.get("parent_source_id") or src.get("resource_kind")):
            raise LookupError(f"{expected_kind} not found: {ref}")
    elif src["kind"] != expected_kind:
        raise LookupError(f"{expected_kind} not found: {ref}")


def export_source(
    ws: Workspace,
    ref: str,
    *,
    expected_kind: str | None = None,
    include_text: bool = False,
    rel_prefix: str = "../",
    labels_by_src: dict[str, list[str]] | None = None,
    claim_type_labels: dict[str, str] | None = None,
) -> ExportBundle:
    if not ref:
        raise LookupError(f"{expected_kind or 'source'} not found: {ref}")
    src = sources.get_source(ws, ref)
    if expected_kind is not None:
        check_source_export_kind(src, expected_kind, ref)
    if labels_by_src is None:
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

    page_labels = (labels_by_src.get(sid) if labels_by_src is not None else None) or src.get("page_labels") or []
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
    lines += _render_quote_sections(
        qrows,
        slug_for=lambda _q: slug,
        labels_for=lambda _q: page_labels,
        verified_heading="## Verified Quotes",
        split_critiques=True,
    )

    items = knowledge.list_items(ws, source_id=sid)
    if items:
        lines += ["## Linked Knowledge Items", ""]
        for it in items:
            raw_stmt = _inline(it["statement"])
            stmt = f"~~{raw_stmt}~~" if it["retracted"] else raw_stmt
            kind_lbl = _item_kind_label(ws, it, claim_type_labels=claim_type_labels)
            lines.append(f"- [`{it['id']}`]({rel_prefix}knowledge/{it['id']}.md) **{kind_lbl}** ({_owner_label(it['owner'])}, {_check_badge(it['effective_check_state'], it['retracted'])}): {stmt}")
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
    labels_by_src: dict[str, list[str]] | None = None,
    claim_type_labels: dict[str, str] | None = None,
) -> ExportBundle:
    it = item if item is not None else knowledge.get_item(ws, item_id)
    raw_stmt = _inline(it["statement"])
    stmt = f"~~{raw_stmt}~~" if it["retracted"] else raw_stmt
    ct = str(it.get("claim_type") or "").strip()
    kind_heading = _item_kind_label(ws, it, claim_type_labels=claim_type_labels)
    lines = [*_frontmatter({"project_id": it.get("project_id")}), f"# {it['id']} ({kind_heading})", "", stmt, ""]
    meta = [
        ["Owner", _owner_label(it["owner"])],
        ["Check State", _check_badge(it["effective_check_state"], it["retracted"])],
        ["Created", it["created_at"]],
    ]
    if ct:
        meta.append(["Claim Type", _claim_type_label(ws, ct, claim_type_labels=claim_type_labels)])
    if bool(it.get("synthesized")) and it["kind"] != "synthesized":
        meta.append(["Synthesized", "Yes"])
    if it.get("source_id"):
        s_entry = source_map.get(it["source_id"]) if source_map is not None else None
        if s_entry is None:
            srow = ws.db.conn.execute("SELECT slug, title FROM sources WHERE id = ?", (it["source_id"],)).fetchone()
            s_entry = (srow["slug"], srow["title"]) if srow else None
        if s_entry is not None:
            meta.append(["Source", f"[{_esc_md_label(s_entry[1])}]({rel_prefix}sources/{s_entry[0]}.md)"])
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

    if grows := _grade_rows(it.get("grade")):
        lines += ["## GRADE Certainty", "", _md_table(["Domain", "Rating", "Note"], grows), ""]

    if it["quotes"]:
        def _q_slug(q: dict[str, Any]) -> str:
            qsid = q.get("source_id")
            if not qsid:
                return ""
            if source_map is not None and qsid in source_map:
                return source_map[qsid][0]
            r = ws.db.conn.execute("SELECT slug FROM sources WHERE id = ?", (qsid,)).fetchone()
            return r["slug"] if r else ""

        eff_labels = labels_by_src if labels_by_src is not None else _source_labels_map(ws)
        lines += _render_quote_sections(
            it["quotes"],
            slug_for=_q_slug,
            labels_for=lambda q: eff_labels.get(q.get("source_id") or ""),
            verified_heading="## Verbatim Quotes",
            split_critiques=False,
        )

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


def export_methods(
    ws: Workspace,
    _: str | None = None,
    *,
    labels_by_src: dict[str, list[str]] | None = None,
) -> ExportBundle:
    lines = ["# Methods", ""]
    eff_labels = labels_by_src if labels_by_src is not None else _source_labels_map(ws)
    for m in methods.list_methods(ws):
        lines += [f"## {_inline(m['name'])} (`{m['id']}`)", ""]
        if m["aliases"]:
            lines += [f"Also called: {', '.join(_inline(a) for a in m['aliases'])}", ""]
        if m["description"]:
            lines += [*_prefixed_blockquote(f"{m['description']} ({_owner_label(m['owner'])})"), ""]
        lines += [
            f"- {p['source_slug']}{', ' + sources.format_page_ref(p['page'], eff_labels.get(p.get('source_id') or '')) if p['page'] else ''}: “{' '.join(p['text'].split())}” (`{p['id']}`)"
            for p in m["passages"]
        ]
        lines.append("")
    b = ExportBundle()
    b.add_text("methods.md", "\n".join(lines))
    return b


def export_quotes(
    ws: Workspace,
    source_ref: str | None = None,
    *,
    labels_by_src: dict[str, list[str]] | None = None,
) -> ExportBundle:
    if source_ref:
        if labels_by_src is None:
            ingest.ensure_source_page_labels(ws, source_ref)
        src = sources.get_source(ws, source_ref)
        rows = [dict(r) for r in ws.db.conn.execute("SELECT * FROM quotes WHERE source_id = ? ORDER BY created_at", (src["id"],)).fetchall()]
        title, fname = f"Verified Quotes — {src['title']}", f"{src['slug']}-quotes.md"
        slug_map = {src["id"]: src["slug"]}
        eff_labels = labels_by_src if labels_by_src is not None else {src["id"]: src.get("page_labels") or []}
    else:
        rows = [dict(r) for r in ws.db.conn.execute("SELECT * FROM quotes ORDER BY source_id, created_at").fetchall()]
        slug_map = {r["id"]: r["slug"] for r in ws.db.conn.execute("SELECT id, slug FROM sources").fetchall()}
        eff_labels = labels_by_src if labels_by_src is not None else _source_labels_map(ws)
        title, fname = "All Verified Quotes", "quotes.md"
    lines = [
        f"# {title}",
        "",
        *_render_quote_sections(
            rows,
            slug_for=lambda q: slug_map.get(q["source_id"], ""),
            labels_for=lambda q: eff_labels.get(q["source_id"]),
            verified_heading=None,
            split_critiques=True,
        ),
    ]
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
            meta.append(["Matched Paper", f"[{_esc_md_label(ms['title'])}](../sources/{ms['slug']}.md)"])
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


def export_annotations(
    ws: Workspace,
    source_ref: str,
    *,
    labels_by_src: dict[str, list[str]] | None = None,
) -> ExportBundle:
    if labels_by_src is None:
        ingest.ensure_source_page_labels(ws, source_ref)
    src = sources.get_source(ws, source_ref)
    page_labels = (labels_by_src.get(src["id"]) if labels_by_src is not None else None) or src.get("page_labels") or []
    rows = [dict(r) for r in ws.db.conn.execute("SELECT * FROM annotations WHERE source_id = ? ORDER BY page, created_at", (src["id"],)).fetchall()]
    lines = [f"# Annotations — {src['title']}", "", "*Reading pointers only; never evidence.*", ""]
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

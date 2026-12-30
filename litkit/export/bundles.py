"""Scoped bundle and full-workspace portable GFM Markdown exporters with relative links."""
from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

from ..services import knowledge, search, sources
from ..services.workspace import Workspace
from .registry import ExportBundle
from .renderers import (
    _claim_type_labels_map,
    _esc_md_label,
    _source_labels_map,
    export_annotations,
    export_chat,
    export_cluster,
    export_codebook,
    export_collection,
    export_comparison,
    export_evaluation,
    export_item,
    export_methods,
    export_note,
    export_open_questions,
    export_quotes,
    export_review,
    export_rq_tracking,
    export_rubric,
    export_source,
    export_study,
    export_synth_project,
    export_viz,
    export_work,
)


def _merge(dst: ExportBundle, prefix: str, sub: ExportBundle) -> list[str]:
    added = []
    for rel, data in sub.files.items():
        path = f"{prefix}/{rel}" if prefix else rel
        dst.add_bytes(path, data)
        added.append(path)
    return added


def _merge_index_entry(
    bundle: ExportBundle,
    folder: str,
    export_fn: Callable[[], ExportBundle],
    label: Any,
    *,
    fallback_path: str | None = None,
    skip_prefix: str | None = None,
    suffix: str = "",
) -> str | None:
    try:
        added = _merge(bundle, folder, export_fn())
    except LookupError:
        return None
    md_path = next(
        (p for p in added if p.endswith(".md") and (skip_prefix is None or not p.startswith(skip_prefix))),
        fallback_path,
    )
    if not md_path:
        return None
    return f"- [{_esc_md_label(str(label))}]({md_path}){suffix}"


def _export_sources_with_annotations(
    ws: Workspace,
    bundle: ExportBundle,
    source_rows: list[dict[str, Any]],
    *,
    folder: str,
    ann_folder: str | None,
    include_text: bool,
    show_kind: bool,
    labels_by_src: dict[str, list[str]],
    claim_type_labels: dict[str, str],
) -> tuple[list[str], list[str]]:
    """Export a list of sources (and optional per-source annotations) into `bundle`, returning INDEX link lines."""
    src_links: list[str] = []
    ann_links: list[str] = []
    annotated_sids: set[str] = set()
    if ann_folder is not None:
        annotated_sids = {
            str(r[0])
            for r in ws.db.conn.execute("SELECT DISTINCT source_id FROM annotations").fetchall()
            if r[0]
        }
    for src in source_rows:
        try:
            _merge(
                bundle,
                folder,
                export_source(
                    ws,
                    src["id"],
                    include_text=include_text,
                    rel_prefix="../",
                    labels_by_src=labels_by_src,
                    claim_type_labels=claim_type_labels,
                ),
            )
        except LookupError:
            continue
        kind_suffix = f" (`{src['kind']}`)" if show_kind else ""
        src_links.append(f"- [{_esc_md_label(src['title'])}]({folder}/{src['slug']}.md){kind_suffix}")
        if ann_folder is not None and src["id"] in annotated_sids:
            try:
                added = _merge(bundle, ann_folder, export_annotations(ws, src["id"], labels_by_src=labels_by_src))
                md_path = next((p for p in added if p.endswith(".md")), f"{ann_folder}/{src['slug']}-annotations.md")
                ann_links.append(f"- [{_esc_md_label(src['title'])}]({md_path})")
            except LookupError:
                pass
    return src_links, ann_links


def export_scoped_bundle(ws: Workspace, scope: dict[str, Any], *, include_text: bool = False) -> ExportBundle:
    """Export all artifacts belonging to a scope (collection, source, cluster, or review) as a linked bundle."""
    bundle = ExportBundle()
    labels_by_src = _source_labels_map(ws)
    claim_type_labels = _claim_type_labels_map(ws)
    resolved = search.resolve_scope(ws, scope)
    sids: set[str] | None = None if resolved is None else set(resolved)
    source_map = {r["id"]: (r["slug"], r["title"]) for r in ws.db.conn.execute("SELECT id, slug, title FROM sources").fetchall()}
    raw_review_refs: list[str] = []
    raw_reviews = scope.get("reviews")
    if isinstance(raw_reviews, list):
        raw_review_refs.extend(str(r).strip() for r in raw_reviews if str(r or "").strip())
    elif isinstance(raw_reviews, str) and raw_reviews.strip():
        raw_review_refs.append(raw_reviews.strip())
    if rev_single := scope.get("review"):
        if str(rev_single).strip():
            raw_review_refs.append(str(rev_single).strip())

    scoped_reviews: list[dict[str, Any]] = []
    scoped_review_ids: set[str] = set()
    review_rq_ids: set[str] = set()
    for rev_ref in dict.fromkeys(raw_review_refs):
        rrow = ws.db.conn.execute(
            "SELECT id, slug, title, questions_json FROM reviews WHERE (id = ? OR slug = ?) AND kind = 'review'",
            (rev_ref, rev_ref),
        ).fetchone()
        if rrow is None or str(rrow["id"]) in scoped_review_ids:
            continue
        rid = str(rrow["id"])
        scoped_review_ids.add(rid)
        scoped_reviews.append(dict(rrow))
        try:
            q_list = json.loads(rrow["questions_json"] or "[]")
        except (TypeError, ValueError):
            q_list = []
        if isinstance(q_list, list):
            review_rq_ids.update(str(q) for q in q_list if isinstance(q, str) and q.strip())
    index = ["# Scoped Knowledge Export", ""]

    scoped_sources = [
        src for src in sources.list_sources(ws, include_manuscripts=False)
        if sids is None or src["id"] in sids
    ]
    src_links, _ = _export_sources_with_annotations(
        ws,
        bundle,
        scoped_sources,
        folder="sources",
        ann_folder=None,
        include_text=include_text,
        show_kind=False,
        labels_by_src=labels_by_src,
        claim_type_labels=claim_type_labels,
    )
    if src_links:
        index += ["## Sources", "", *src_links, ""]

    all_items = knowledge.list_items(ws)
    if sids is None:
        selected_items = all_items
    else:
        by_id = {it["id"]: it for it in all_items}
        in_scope_ids: set[str] = set()
        for it in all_items:
            if it.get("source_id") and it["source_id"] in sids:
                in_scope_ids.add(it["id"])
            elif it.get("kind") in ("synthesized", "model", "question"):
                if scoped_review_ids and it.get("review_id") in scoped_review_ids:
                    in_scope_ids.add(it["id"])
                elif sids and it["id"] in review_rq_ids:
                    in_scope_ids.add(it["id"])
                elif any(q.get("source_id") in sids for q in (it.get("quotes") or []) if isinstance(q, dict)):
                    in_scope_ids.add(it["id"])
        closure_kinds = ("question", "synthesized", "model")
        rel_rows = ws.db.conn.execute(
            "SELECT src_item_id, rel, dst_item_id FROM item_relations WHERE rel IN ('supports', 'contests', 'answers')"
        ).fetchall()
        changed = True
        while changed:
            changed = False
            for r in rel_rows:
                src_id, rel, dst_id = r["src_item_id"], r["rel"], r["dst_item_id"]
                if src_id in in_scope_ids and dst_id not in in_scope_ids:
                    dst = by_id.get(dst_id)
                    if dst is not None and dst.get("kind") in closure_kinds and (not dst.get("source_id") or dst["source_id"] in sids):
                        in_scope_ids.add(dst_id)
                        changed = True
                if rel in ("supports", "contests") and dst_id in in_scope_ids and src_id not in in_scope_ids:
                    src = by_id.get(src_id)
                    if src is not None and src.get("kind") in closure_kinds and (not src.get("source_id") or src["source_id"] in sids):
                        in_scope_ids.add(src_id)
                        changed = True
        selected_items = [it for it in all_items if it["id"] in in_scope_ids]

    item_links = []
    for it in selected_items:
        try:
            _merge(
                bundle,
                "knowledge",
                export_item(
                    ws,
                    it["id"],
                    rel_prefix="../",
                    item=it,
                    source_map=source_map,
                    labels_by_src=labels_by_src,
                    claim_type_labels=claim_type_labels,
                ),
            )
        except LookupError:
            continue
        item_links.append(f"- [`{it['id']}`](knowledge/{it['id']}.md) ({it['kind']}) — {it['statement'][:100]}")
    if item_links:
        index += ["## Knowledge Items", "", *item_links, ""]

    review_links = [
        entry
        for rrow in scoped_reviews
        if (
            entry := _merge_index_entry(
                bundle,
                "reviews",
                lambda rid=rrow["id"]: export_review(ws, rid),
                rrow["title"] or rrow["slug"],
                fallback_path=f"reviews/{rrow['slug']}.md",
            )
        )
    ]
    if review_links:
        index += ["## Review" if len(review_links) == 1 else "## Reviews", "", *review_links, ""]

    bundle.add_text("INDEX.md", "\n".join(index))
    return bundle


def export_workspace_bundle(ws: Workspace, *, include_text: bool = False) -> ExportBundle:
    """Export the entire workspace (every artifact kind, keeping manuscripts segregated) with INDEX.md."""
    bundle = ExportBundle(max_files=None)
    labels_by_src = _source_labels_map(ws)
    claim_type_labels = _claim_type_labels_map(ws)
    source_map = {r["id"]: (r["slug"], r["title"]) for r in ws.db.conn.execute("SELECT id, slug, title FROM sources").fetchall()}
    index = ["# Litkit Knowledge Base Export", ""]

    # Non-manuscript sources + annotations
    src_links, ann_links = _export_sources_with_annotations(
        ws,
        bundle,
        sources.list_sources(ws, include_manuscripts=False),
        folder="sources",
        ann_folder="annotations",
        include_text=include_text,
        show_kind=True,
        labels_by_src=labels_by_src,
        claim_type_labels=claim_type_labels,
    )
    if src_links:
        index += ["## Sources", "", *src_links, ""]

    # Knowledge items (render directly from loaded rows so concurrent deletions cannot abort export)
    item_links = []
    for it in knowledge.list_items(ws):
        try:
            _merge(
                bundle,
                "knowledge",
                export_item(
                    ws,
                    it["id"],
                    rel_prefix="../",
                    item=it,
                    source_map=source_map,
                    labels_by_src=labels_by_src,
                    claim_type_labels=claim_type_labels,
                ),
            )
        except LookupError:
            continue
        item_links.append(f"- [`{it['id']}`](knowledge/{it['id']}.md) ({it['kind']}, {'Human' if it['owner'] == 'human' else 'AI'})")
    if item_links:
        index += ["## Knowledge Items", "", *item_links, ""]

    _merge(bundle, "quotes", export_quotes(ws, labels_by_src=labels_by_src))
    _merge(bundle, "", export_rq_tracking(ws))
    _merge(bundle, "", export_open_questions(ws))
    _merge(bundle, "", export_methods(ws, labels_by_src=labels_by_src))
    index += ["## Overview Reports", "", "- [All Quotes](quotes/quotes.md)", "- [RQ Tracking](rq-tracking.md)", "- [Open Questions](open-questions.md)", "- [Methods](methods.md)", ""]

    comp_links: list[str] = []
    for r in ws.db.conn.execute("SELECT rq_id FROM compare_rows UNION SELECT rq_id FROM compare_columns ORDER BY rq_id").fetchall():
        qrow = ws.db.conn.execute("SELECT statement FROM items WHERE id = ?", (r["rq_id"],)).fetchone()
        label = qrow["statement"] if (qrow and qrow["statement"]) else r["rq_id"]
        if entry := _merge_index_entry(
            bundle,
            "comparisons",
            lambda rid=r["rq_id"]: export_comparison(ws, rid, claim_type_labels=claim_type_labels),
            label,
            fallback_path=f"comparisons/comparison-{r['rq_id']}.md",
        ):
            comp_links.append(entry)

    section_links: dict[str, list[str]] = {}
    note_links: list[str] = []
    grading_note_links: list[str] = []
    for r in ws.db.conn.execute("SELECT id, title, slug, scope FROM notes ORDER BY slug").fetchall():
        is_grading = (r["scope"] or "research") == "grading"
        folder = "manuscripts/notes" if is_grading else "notes"
        if entry := _merge_index_entry(
            bundle,
            folder,
            lambda nid=r["id"]: export_note(ws, nid),
            r["title"] or r["slug"] or r["id"],
            skip_prefix=f"{folder}/versions/",
        ):
            (grading_note_links if is_grading else note_links).append(entry)
    if note_links:
        section_links["Notes"] = note_links

    section_specs = (
        ("synth_projects", "projects", "Projects", "title", "slug", lambda w, i: export_synth_project(w, i, claim_type_labels=claim_type_labels)),
        ("codebooks", "codebooks", "Codebooks", "title", "slug", lambda w, i: export_codebook(w, i, labels_by_src=labels_by_src)),
        ("clusters", "clusters", "Clusters", "title", "slug", lambda w, i: export_cluster(w, i, claim_type_labels=claim_type_labels)),
        ("collections", "collections", "Collections", "name", "id", export_collection),
        ("studies", "studies", "Studies", "name", "id", export_study),
        ("works", "works", "Cited Works", "title", "slug", export_work),
        ("rubrics", "rubrics", "Rubrics", "title", "slug", export_rubric),
    )
    for table, folder, heading, label_col, order_col, fn in section_specs:
        rows = ws.db.conn.execute(f"SELECT id, {label_col} AS _lbl, {order_col} AS _ord FROM {table} ORDER BY {order_col}").fetchall()
        links = [
            entry
            for r in rows
            if (
                entry := _merge_index_entry(
                    bundle,
                    folder,
                    lambda _fn=fn, _id=r["id"]: _fn(ws, _id),
                    r["_lbl"] or r["_ord"] or r["id"],
                )
            )
        ]
        if links:
            section_links[heading] = links

    viz_links: list[str] = []
    grading_viz_links: list[str] = []
    for r in ws.db.conn.execute("SELECT id, title, slug, scope FROM visualizations ORDER BY slug").fetchall():
        is_grading = (r["scope"] or "research") == "grading"
        folder = "manuscripts/visualizations" if is_grading else "visualizations"
        if entry := _merge_index_entry(
            bundle,
            folder,
            lambda vid=r["id"]: export_viz(ws, vid),
            r["title"] or r["slug"] or r["id"],
        ):
            (grading_viz_links if is_grading else viz_links).append(entry)
    if viz_links:
        section_links["Visualizations"] = viz_links

    review_links: list[str] = []
    eval_links: list[str] = []
    for r in ws.db.conn.execute("SELECT id, kind, title, slug FROM reviews ORDER BY slug").fetchall():
        is_review = r["kind"] == "review"
        folder = "reviews" if is_review else "evaluations"
        fallback = f"reviews/{r['slug']}.md" if is_review else f"evaluations/{r['slug']}-report.md"
        exp_fn = (
            (lambda rid=r["id"]: export_review(ws, rid))
            if is_review
            else (lambda rid=r["id"]: export_evaluation(ws, rid, labels_by_src=labels_by_src))
        )
        if entry := _merge_index_entry(bundle, folder, exp_fn, r["title"] or r["slug"], fallback_path=fallback):
            (review_links if is_review else eval_links).append(entry)

    chat_links: list[str] = []
    ms_chat_links: list[str] = []
    for r in ws.db.conn.execute("SELECT id, kind, title FROM chats ORDER BY created_at").fetchall():
        is_ms = r["kind"] in ("manuscript", "grading")
        folder = "manuscripts/chats" if is_ms else "chats"
        if entry := _merge_index_entry(
            bundle,
            folder,
            lambda cid=r["id"]: export_chat(ws, cid),
            r["title"] or r["id"],
            fallback_path=f"{folder}/{r['id']}.md",
            suffix=f" (`{r['kind']}`)",
        ):
            (ms_chat_links if is_ms else chat_links).append(entry)

    for heading, links in (
        ("Notes", section_links.get("Notes")),
        ("Projects", section_links.get("Projects")),
        ("Reviews", review_links),
        ("Comparisons", comp_links),
        ("Codebooks", section_links.get("Codebooks")),
        ("Clusters", section_links.get("Clusters")),
        ("Visualizations", section_links.get("Visualizations")),
        ("Collections", section_links.get("Collections")),
        ("Studies", section_links.get("Studies")),
        ("Cited Works", section_links.get("Cited Works")),
        ("Rubrics", section_links.get("Rubrics")),
        ("Annotations", ann_links),
        ("Chats", chat_links),
    ):
        if links:
            index += [f"## {heading}", "", *links, ""]

    # Manuscripts segregated strictly under manuscripts/ (never mixed into evidence index)
    ms_links, ms_ann_links = _export_sources_with_annotations(
        ws,
        bundle,
        sources.list_sources(ws, kind="manuscript"),
        folder="manuscripts",
        ann_folder="manuscripts/annotations",
        include_text=include_text,
        show_kind=False,
        labels_by_src=labels_by_src,
        claim_type_labels=claim_type_labels,
    )
    if ms_links:
        index += ["## Manuscripts (Segregated)", "", *ms_links, ""]
    if ms_ann_links:
        index += ["## Manuscript Annotations (Segregated)", "", *ms_ann_links, ""]
    if eval_links:
        index += ["## Grading Evaluations (Segregated)", "", *eval_links, ""]
    if grading_note_links:
        index += ["## Grading Notes (Segregated)", "", *grading_note_links, ""]
    if grading_viz_links:
        index += ["## Manuscript Visualizations (Segregated)", "", *grading_viz_links, ""]
    if ms_chat_links:
        index += ["## Manuscript Chats (Segregated)", "", *ms_chat_links, ""]

    bundle.add_text("INDEX.md", "\n".join(index))
    return bundle

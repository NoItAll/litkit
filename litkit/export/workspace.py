"""Portable GFM Markdown, SVG/GraphML, and CSV exporters for clusters, visualizations, notes, projects, chats, and codebooks."""
from __future__ import annotations

import json
import re
from typing import Any

from ..services import coding, notes_chats, sources, synthesis
from ..services.workspace import Workspace
from ._md import (
    _check_badge,
    _claim_type_label,
    _esc_md_label,
    _frontmatter,
    _inline,
    _md_table,
    _note_export_relpath,
    _origin_note,
    _owner_label,
    _prefixed_blockquote,
    _quote_block,
    _resolve_wikilinks,
    _source_labels_map,
)
from .registry import ExportBundle


def export_cluster(
    ws: Workspace,
    ref: str,
    *,
    claim_type_labels: dict[str, str] | None = None,
) -> ExportBundle:
    r = ws.db.conn.execute("SELECT * FROM clusters WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if r is None:
        raise LookupError(f"cluster not found: {ref}")
    cl = dict(r)
    try:
        raw_tree = json.loads(cl.get("tree_json") or "{}")
    except (TypeError, ValueError):
        raw_tree = {}

    if isinstance(raw_tree, dict) and raw_tree.get("version") == 2 and (raw_tree.get("nodes") or raw_tree.get("seed_ids")):
        full = synthesis.get_cluster(ws, cl["id"])
        tree = full["tree"]
        seed_items: dict[str, dict[str, Any]] = full.get("seed_items") or {}
        nodes = tree.get("nodes") or []
        item_type = str(full.get("item_type") or cl.get("kind") or "claims")
        item_type_label = (
            _claim_type_label(ws, item_type[7:], claim_type_labels=claim_type_labels)
            if item_type.startswith("custom:")
            else item_type
        )
        lines = [
            f"# {cl['title']} ({item_type_label} dendrogram)",
            "",
            f"Item type: `{item_type_label}` · Method: `{cl['method']}` · Updated: {cl['updated_at']}",
            "",
        ]
        children_by_parent: dict[str | None, list[dict[str, Any]]] = {}
        for n in nodes:
            children_by_parent.setdefault(n.get("parent_id"), []).append(n)

        def _fmt_leaf(iid: str) -> str:
            info = seed_items.get(iid)
            if not info:
                return f"- `{iid}`"
            meta_parts = [p for p in (_inline(info.get("source_title") or ""), str(info["year"]) if info.get("year") else "") if p]
            meta_str = f" *({', '.join(meta_parts)})*" if meta_parts else ""
            return f"- `{iid}`: {_inline(info.get('text') or '')}{meta_str}"

        def _emit_node(node: dict[str, Any], depth: int) -> None:
            hashes = "#" * min(depth + 2, 6)
            lvl = int(node.get("level") or 1)
            lines.append(f"{hashes} {_inline(node['label'])} (L{lvl} · {_owner_label(node.get('owner', 'agent'))})")
            lines.append("")
            if node.get("description"):
                lines.extend([*_prefixed_blockquote(str(node["description"])), ""])
            direct_items = node.get("item_ids") or []
            if direct_items:
                for iid in direct_items:
                    lines.append(_fmt_leaf(str(iid)))
                lines.append("")
            for child in children_by_parent.get(str(node["id"]), ()):
                _emit_node(child, depth + 1)

        for root in children_by_parent.get(None, ()):
            _emit_node(root, 0)

        ungrouped = full.get("ungrouped_ids") or []
        if ungrouped:
            lines += ["## Ungrouped", ""]
            for iid in ungrouped:
                lines.append(_fmt_leaf(str(iid)))
            lines.append("")

        dropped = tree.get("dropped_ids") or []
        if dropped:
            lines += ["## Dropped", ""]
            for iid in dropped:
                lines.append(_fmt_leaf(str(iid)))
            lines.append("")

        b = ExportBundle()
        b.add_text(f"{cl['slug']}-codebook.md", "\n".join(lines))
        return b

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


def export_note(ws: Workspace, ref: str) -> ExportBundle:
    r = ws.db.conn.execute("SELECT * FROM notes WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if r is None:
        raise LookupError(f"note not found: {ref}")
    n = notes_chats._hydrate_note(ws, r)
    note_scope = str(n.get("scope") or "research")
    relpath = _note_export_relpath(ws, n)
    depth = relpath.count("/")
    rel_prefix = ("../" * depth) if note_scope == "grading" else ("../" * (depth + 1))
    ver_link_prefix = "../" * depth if depth > 0 else "./"
    ver_body_prefix = "../../" if note_scope == "grading" else "../../../"
    marks = n["marks"]
    versions = [
        dict(v)
        for v in ws.db.conn.execute(
            "SELECT * FROM note_versions WHERE note_id = ? ORDER BY version_no ASC",
            (n["id"],),
        ).fetchall()
    ]
    inc_ev = bool(n.get("include_in_evidence"))
    if note_scope == "grading":
        note_label = "*Grading note.*"
    elif inc_ev:
        note_label = "*User note (included in evidence).*"
    elif n.get("owner") == "agent":
        note_label = "*AI-drafted note.*"
    else:
        note_label = "*User note.*"
    fm: dict[str, Any] = {"owner": n.get("owner")}
    if note_scope == "grading":
        fm["scope"] = "grading"
    else:
        fm["project_id"] = n.get("project_id")
        fm["include_in_evidence"] = inc_ev
    if n.get("folder_path"):
        fm["folder"] = n["folder_path"]
    lines = [
        *_frontmatter(fm),
        f"# {n['title']}",
        "",
        note_label,
        "",
        _resolve_wikilinks(ws, n["body_md"] or "", rel_prefix=rel_prefix, scope=note_scope),
        "",
    ]
    if marks:
        lines += ["## Point-Check Marks", "", _md_table(["Statement", "Mark", "Reason"], [[m.get("text", ""), f"{m.get('mark', '')} (stale)" if m.get("stale") else m.get("mark", ""), m.get("why", "")] for m in marks]), ""]
    if versions:
        lines += ["## Saved Versions", ""]
        for v in versions:
            desc = f" — {v['description']}" if v.get("description") else ""
            lines.append(f"- [v{v['version_no']}: {_esc_md_label(v['name'])}]({ver_link_prefix}versions/{n['slug']}/v{v['version_no']}.md) ({v['created_at']}){desc}")
        lines.append("")
    b = ExportBundle()
    b.add_text(relpath, "\n".join(lines))
    for v in versions:
        v_fm: dict[str, Any] = {
            "note_id": n["id"],
            "version_id": v["id"],
            "version_no": v["version_no"],
            "name": v["name"],
            "created_at": v["created_at"],
            **({"folder": n["folder_path"]} if n.get("folder_path") else {}),
        }
        if note_scope == "grading":
            v_fm["scope"] = "grading"
        else:
            v_fm["project_id"] = n.get("project_id")
        v_lines = [
            *_frontmatter(v_fm),
            f"# {v['title']}",
            "",
        ]
        if v.get("description"):
            v_lines += [f"*{v['description']}*", ""]
        v_lines += [_resolve_wikilinks(ws, v["body_md"] or "", rel_prefix=ver_body_prefix, scope=note_scope), ""]
        b.add_text(f"versions/{n['slug']}/v{v['version_no']}.md", "\n".join(v_lines))
    return b


def export_synth_project(
    ws: Workspace,
    ref: str,
    *,
    claim_type_labels: dict[str, str] | None = None,
) -> ExportBundle:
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
            "SELECT id, kind, claim_type, statement, owner FROM items WHERE project_id = ? ORDER BY created_at",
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
        lines += ["## Notes", ""] + [f"- [{_esc_md_label(n['title'])}](../notes/{_note_export_relpath(ws, n)})" for n in notes] + [""]
    if items:
        lines += ["## Linked Knowledge Items", ""]
        for it in items:
            ct = str(it.get("claim_type") or "").strip()
            kind_lbl = (
                f"{it['kind']} ({_claim_type_label(ws, ct, claim_type_labels=claim_type_labels)})"
                if ct and ct != it["kind"]
                else str(it["kind"])
            )
            lines.append(f"- [`{it['id']}`](../knowledge/{it['id']}.md) ({kind_lbl}, {_owner_label(it['owner'])}): {it['statement']}")
        lines.append("")
    if chats:
        lines += ["## Chats", ""]
        lines += [
            f"- [{_esc_md_label(ch['title'] or ch['id'])}](../{'manuscripts/chats' if ch['kind'] == 'manuscript' else 'chats'}/{ch['id']}.md) (`{ch['kind']}`)"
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


def export_codebook(
    ws: Workspace,
    ref: str,
    *,
    include_csv: bool = True,
    labels_by_src: dict[str, list[str]] | None = None,
) -> ExportBundle:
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

    eff_labels = labels_by_src if labels_by_src is not None else _source_labels_map(ws)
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
                        loc = sources.format_page_ref(a["page"], eff_labels.get(a.get("source_id") or ""))
                    else:
                        loc = a["locator"] or (sources.format_page_ref(a["page"], eff_labels.get(a.get("source_id") or "")) if a.get("page") else "")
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
        b.add_csv(
            f"{cb['slug']}-matrix.csv",
            ["code_id", "path", "tier", "is_leaf", "total", *[s["slug"] for s in mat["sources"]]],
            [
                [
                    r["code_id"],
                    r["path"],
                    r["depth"],
                    "yes" if r["is_leaf"] else "no",
                    r["total_count"],
                    *[r["counts"].get(s["id"], 0) for s in mat["sources"]],
                ]
                for r in mat["rows"]
            ],
        )
    return b

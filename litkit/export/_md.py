"""Shared GFM Markdown formatting, wikilink resolution, quote section, and label helpers for exporters."""
from __future__ import annotations

import json
import re
from collections.abc import Callable
from typing import Any

from ..models import GLYPH
from ..services import ingest, notes_chats, sources
from ..services.workspace import Workspace, slugify

_WIKILINK_RE = re.compile(r"\[\[([^\]|]+)(?:\|([^\]]+))?\]\]")


def _esc_md_label(text: str) -> str:
    return " ".join(str(text or "").split()).replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")


def _owner_label(owner: str) -> str:
    return "Human" if owner == "human" else "AI"


def _claim_type_labels_map(ws: Workspace) -> dict[str, str]:
    """Build a `{slug_lower: label}` map from workspace settings once per export bundle."""
    out: dict[str, str] = {}
    for ct in ws.get_settings().get("custom_claim_types") or []:
        if isinstance(ct, dict):
            slug = str(ct.get("slug") or "").strip().lower()
            lbl = str(ct.get("label") or "").strip()
            if slug and lbl:
                out[slug] = lbl
    return out


def _claim_type_label(ws: Workspace, slug: str, *, claim_type_labels: dict[str, str] | None = None) -> str:
    clean = str(slug or "").strip().lower()
    if not clean:
        return ""
    labels = claim_type_labels if claim_type_labels is not None else _claim_type_labels_map(ws)
    return labels.get(clean) or clean.replace("-", " ").title()


def _item_kind_label(
    ws: Workspace,
    item: dict[str, Any],
    *,
    claim_type_labels: dict[str, str] | None = None,
) -> str:
    kind = str(item["kind"])
    ct = str(item.get("claim_type") or "").strip()
    is_synth = bool(item.get("synthesized")) or kind == "synthesized"
    ct_lbl = _claim_type_label(ws, ct, claim_type_labels=claim_type_labels) if (ct and ct != kind) else ""
    if kind == "synthesized":
        return f"synthesized ({ct_lbl})" if ct_lbl else "synthesized"
    base = f"{kind} ({ct_lbl})" if ct_lbl else kind
    return f"synthesized {base}" if is_synth else base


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
    esc = lambda v: str(v if v is not None else "").replace("|", "\\|").replace("\r\n", " ").replace("\r", " ").replace("\n", " ")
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


def _render_quote_sections(
    quotes: list[dict[str, Any]],
    *,
    slug_for: Callable[[dict[str, Any]], str],
    labels_for: Callable[[dict[str, Any]], list[str] | None],
    verified_heading: str | None = "## Verified Quotes",
    split_critiques: bool = True,
) -> list[str]:
    """Render verified quotes, optional critique passages, and rejected passages as clean GFM sections."""
    lines: list[str] = []
    if split_critiques:
        ev_rows = [q for q in quotes if q.get("check_state") != "rejected" and (q.get("label") or "") != "critique"]
        crit_rows = [q for q in quotes if q.get("check_state") != "rejected" and (q.get("label") or "") == "critique"]
    else:
        ev_rows = [q for q in quotes if q.get("check_state") != "rejected"]
        crit_rows = []
    rej_rows = [q for q in quotes if q.get("check_state") == "rejected"]

    if ev_rows:
        if verified_heading:
            lines += [verified_heading, ""]
        for q in ev_rows:
            lines += [_quote_block(q, slug_for(q), labels_for(q)), ""]
    if crit_rows:
        lines += ["## Critiques (not evidence)", ""]
        for q in crit_rows:
            lines += [_quote_block(q, slug_for(q), labels_for(q)), ""]
    if rej_rows:
        lines += ["## Rejected Passages", ""]
        for q in rej_rows:
            lines += [_quote_block(q, slug_for(q), labels_for(q)), ""]
    return lines


def _grade_rows(grade: Any) -> list[list[Any]]:
    if not grade or not isinstance(grade, dict):
        return []
    rows: list[list[Any]] = [["Overall", grade.get("overall") or "—", grade.get("basis") or ""]]
    domains = grade.get("domains")
    notes = grade.get("notes")
    notes_map = notes if isinstance(notes, dict) else {}
    if isinstance(domains, dict):
        for dom, val in domains.items():
            rows.append([dom, val, notes_map.get(dom, "")])
    return rows


def _safe_loc_int(val: Any) -> int:
    try:
        return int(val)
    except (TypeError, ValueError):
        return 999999


def _note_export_relpath(ws: Workspace, note: dict[str, Any]) -> str:
    """Return a portable, ZIP-safe relative Markdown path under `notes/` mirroring folder hierarchy."""
    slug = str(note.get("slug") or note.get("id") or "note")
    fid = note.get("folder_id")
    if not fid:
        return f"{slug}.md"
    note_scope = str(note.get("scope") or "research")
    by_id, _, _ = notes_chats._note_folder_tree_meta(ws, scope=note_scope)
    if str(fid) not in by_id:
        return f"{slug}.md"
    _, _, ancestors = notes_chats._note_folder_path(str(fid), by_id)
    segs = [slugify(a["name"], 40) for a in ancestors if a.get("name")]
    if segs and segs[0] == "versions":
        segs[0] = "versions-folder"
    return f"{'/'.join(segs)}/{slug}.md" if segs else f"{slug}.md"


def _resolve_wikilinks(
    ws: Workspace,
    text: str,
    *,
    rel_prefix: str = "../",
    scope: str = "research",
) -> str:
    """Resolve `[[target]]` / `[[target|alias]]` wikilinks in note prose into clean Markdown links or readable titles."""
    if not text or "[[" not in text:
        return text

    def _replace(match: re.Match[str]) -> str:
        raw_target = match.group(1).strip()
        alias = (match.group(2) or "").strip()
        if not raw_target:
            return alias
        try:
            resolved = notes_chats.resolve_reference(ws, raw_target, scope=scope)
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
            if scope == "grading":
                return f"[{label}]({rel_prefix}{rel_note})"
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

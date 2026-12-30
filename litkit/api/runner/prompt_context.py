"""Pure prompt formatting and delta context-block builders for interactive chats."""
from __future__ import annotations

import json
import re
from typing import Any

from ...db.revisions import session_tree
from ...models import canonical_digest
from ...services import notes_chats, sources
from ...services.workspace import Workspace, escape_prompt_tags
from .._scope import grading_viz_allowed, item_in_allowed_papers, viz_in_reader_scope
from .policy import (
    _MAX_CONTEXT_ANNOTATIONS,
    _MAX_CONTEXT_PAGES,
    _MAX_PAGE_CHARS,
    _MAX_TOTAL_PAGE_CHARS,
    _MAX_UNPAGINATED_CHARS,
)


def _normalize_reader_pages(raw_pages: Any) -> list[int]:
    """Validate and deduplicate requested 1-based page numbers (order-preserving, capped)."""
    if raw_pages is None:
        return []
    if not isinstance(raw_pages, (list, tuple)):
        raise ValueError("reader_context.pages must be a list of positive integers")
    out: list[int] = []
    seen: set[int] = set()
    for p in raw_pages:
        if isinstance(p, bool) or not isinstance(p, int) or p < 1:
            raise ValueError("reader_context.pages entries must be positive integers")
        if p not in seen:
            seen.add(p)
            out.append(p)
            if len(out) >= _MAX_CONTEXT_PAGES:
                break
    return out


def _normalize_annotation_ids(raw_ids: Any) -> list[str] | None:
    """Validate optional explicit annotation ID filter (None = all source annotations)."""
    if raw_ids is None:
        return None
    if not isinstance(raw_ids, (list, tuple)):
        raise ValueError("reader_context.annotation_ids must be a list of strings")
    out: list[str] = []
    seen: set[str] = set()
    for item in raw_ids:
        if not isinstance(item, str):
            raise ValueError("reader_context.annotation_ids entries must be strings")
        clean = item.strip()
        if clean and clean not in seen:
            seen.add(clean)
            out.append(clean)
            if len(out) >= 200:
                break
    return out


def _format_tok_short(n: int) -> str:
    if n >= 1_000_000:
        return f"{n / 1_000_000:.1f}M"
    if n >= 1_000:
        return f"{n / 1_000:.0f}k" if n >= 100_000 else f"{n / 1_000:.1f}k"
    return str(max(0, int(n)))


def _escape_chat_tags(text: str) -> str:
    """Escape standard prompt framing tags (including chat-history, recent-chat, propose-mode)."""
    return escape_prompt_tags(text)


def _xml_attr(val: str) -> str:
    """Escape XML attribute metacharacters so untrusted titles/slugs cannot break framing tags."""
    return str(val or "").replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;").replace(">", "&gt;")


def _one_line_prompt_text(val: Any, max_len: int | None = None) -> str:
    """Collapse newlines/whitespace into single spaces and escape prompt tags for single-line prompt fields."""
    text = " ".join(str(val or "").split())
    if max_len is not None:
        text = text[:max_len]
    return _escape_chat_tags(text)


def _format_review_grid_hint(
    review_slug: str,
    *,
    review_id: str = "",
    title: str = "",
    include_write_hint: bool = False,
) -> str:
    """Build a sanitized prompt hint pointing agents to `litkit_review_grid(review_ref=...)`."""
    rslug = _xml_attr(" ".join(str(review_slug or "").split())[:120])
    call_hint = (
        f'call litkit_review_grid(review_ref="{rslug}") '
        f"to inspect the full extraction grid (columns, PICOTS profile, findings, syntheses)"
    )
    if include_write_hint:
        rid = _xml_attr(" ".join(str(review_id or "").split())[:64])
        rtitle = _xml_attr(" ".join(str(title or "").split())[:200])
        return (
            f'review={rslug} (id={rid}, title="{rtitle}") — {call_hint} '
            f'and pass review_id="{rid}" when recording synthesized findings for this review'
        )
    return f"  full grid: {call_hint}"


def _collect_tail_entries(valid: list[tuple[str, str]], *, max_turns: int, max_chars: int) -> list[str]:
    kept_rev: list[str] = []
    used = 0
    for role, txt in reversed(valid[-max_turns:]):
        entry = f"[{role}]: {txt}"
        if kept_rev and used + len(entry) + 1 > max_chars:
            break
        kept_rev.append(entry[:max_chars])
        used += len(kept_rev[-1]) + 1
    return list(reversed(kept_rev))


def _build_chat_history_payload(
    messages: list[dict[str, Any]],
    *,
    max_chars: int = 16000,
    max_turns: int = 24,
) -> tuple[str, int, int]:
    """Format prior chat turns (newest kept, tag-escaped, capped) -> (block, kept_count, total_count)."""
    if not messages:
        return "", 0, 0
    valid: list[tuple[str, str]] = []
    for m in messages:
        if not isinstance(m, dict) or m.get("role") not in ("user", "assistant"):
            continue
        role = "assistant" if m.get("role") == "assistant" else "user"
        txt = str(m.get("content") or "").strip()
        if not txt:
            continue
        if len(txt) > 2500:
            txt = txt[:2500] + f" [...truncated {len(txt) - 2500:,} chars]"
        valid.append((role, _escape_chat_tags(txt)))
    if not valid:
        return "", 0, 0
    kept = _collect_tail_entries(valid, max_turns=max_turns, max_chars=max_chars)
    if not kept:
        return "", 0, len(valid)
    header = "(Continuing this conversation in a new session; prior turns below, oldest to newest:)"
    if len(kept) < len(valid):
        header += f"\n[earlier messages omitted: showing newest {len(kept)} of {len(valid)} messages]"
    return "<chat-history>\n" + header + "\n" + "\n".join(kept) + "\n</chat-history>", len(kept), len(valid)


def _build_carried_briefs_blocks(
    briefs: list[dict[str, Any]],
    *,
    skip_source_ids: set[str] | None = None,
    max_total_chars: int = 6000,
    max_per_brief: int = 4000,
) -> list[str]:
    """Build bounded carried-over <source-extract> blocks newest-first (emitted oldest-to-newest)."""
    if not briefs:
        return []
    skip = skip_source_ids or set()
    kept_rev: list[str] = []
    budget = max_total_chars
    for b in reversed(briefs):
        if not isinstance(b, dict) or budget <= 0:
            continue
        sid = str(b.get("source_id") or "").strip()
        slug = str(b.get("slug") or "").strip()
        model = str(b.get("model") or "default").strip()
        txt = str(b.get("brief") or "").strip()
        if not sid or not txt or sid in skip:
            continue
        cap = min(max_per_brief, budget)
        clipped = txt[:cap]
        cut_note = f"\n[cut: carried brief truncated to {len(clipped):,} of {len(txt):,} chars]" if len(txt) > len(clipped) else ""
        kept_rev.append(
            f'<source-extract source_id="{_xml_attr(sid)}" slug="{_xml_attr(slug)}" '
            f'model="{_xml_attr(model)}" carried="true">\n'
            f"{_escape_chat_tags(clipped)}{cut_note}\n"
            "</source-extract>"
        )
        budget -= len(clipped)
    return list(reversed(kept_rev))


def _build_recent_chat_block(
    messages: list[dict[str, Any]],
    *,
    max_turns: int = 4,
    max_chars: int = 2500,
) -> str:
    """Compact tail of prior chat turns for small-reader pronoun/reference resolution (never evidence)."""
    if not messages:
        return ""
    valid: list[tuple[str, str]] = []
    for m in messages:
        if not isinstance(m, dict):
            continue
        if m.get("role") not in ("user", "assistant") or m.get("error") or m.get("stopped"):
            continue
        txt = str(m.get("content") or "").strip()
        if not txt or txt in ("(stopped)", "(no response)"):
            continue
        if len(txt) > 800:
            txt = txt[:800] + "…"
        valid.append((str(m["role"]), _escape_chat_tags(txt)))
    if not valid:
        return ""
    kept = _collect_tail_entries(valid, max_turns=max_turns, max_chars=max_chars)
    return ("<recent-chat>\n" + "\n".join(kept) + "\n</recent-chat>") if kept else ""


def _numbered_note(body: str, limit: int, *, can_read_note: bool = True) -> str:
    full = body or ""
    clipped = full[:limit]
    if not clipped:
        return ""
    out = "\n".join(f"{i}: {ln}" for i, ln in enumerate(clipped.splitlines(), 1))
    if len(full) > limit:
        omitted = len(full) - limit
        tail = "; read the rest with note_read" if can_read_note else ""
        out += f"\n[cut: {omitted:,} of {len(full):,} characters not shown{tail}]"
    return out


def _linked_ref_allowed(
    ws: Workspace,
    rk: str,
    data: dict[str, Any],
    *,
    chat_kind: str = "synth",
    allowed_paper_ids: set[str] | None = None,
    allowed_note_ids: set[str] | None = None,
    allowed_collection_ids: set[str] | None = None,
) -> bool:
    """Enforce chat-scope isolation on resolved <attached-context> refs (matching agent_app.py)."""
    if rk == "note":
        if chat_kind in ("manuscript", "grading"):
            return False
        if allowed_paper_ids is not None:
            return bool(allowed_note_ids and str(data.get("id") or "") in allowed_note_ids)
        return True
    if rk == "viz" and chat_kind == "grading":
        return False
    if allowed_paper_ids is None:
        return True
    if rk == "source":
        return str(data.get("id") or "") in allowed_paper_ids
    if rk == "quote":
        return str(data.get("source_id") or "") in allowed_paper_ids
    if rk == "item":
        return item_in_allowed_papers(ws, data, allowed_paper_ids)
    if rk == "review":
        return False
    if rk == "collection":
        return bool(allowed_collection_ids and str(data.get("id") or "") in allowed_collection_ids)
    if rk == "viz":
        meta = data.get("meta") if isinstance(data.get("meta"), dict) else {}
        return viz_in_reader_scope(
            meta.get("source_id"),
            meta.get("collection_id"),
            allowed_papers=allowed_paper_ids,
            allowed_collections=allowed_collection_ids,
        )
    return False


_LINKED_VIZ_RE = re.compile(r"^(?:viz|visualization):(.+)$", re.I)


def format_linked_context(
    ws: Workspace,
    refs: list[str],
    *,
    skip_note_ids: set[str],
    chat_kind: str = "synth",
    chat_id: str | None = None,
    allowed_paper_ids: set[str] | None = None,
    allowed_note_ids: set[str] | None = None,
    allowed_collection_ids: set[str] | None = None,
    dossier_ids: set[str] | None = None,
) -> str:
    """Resolve attached workspace references into a compact, grounded <attached-context> block."""
    lines: list[str] = []
    budget = 14000
    seen: set[str] = set()
    for raw_ref in sorted({str(r or "").strip() for r in refs if str(r or "").strip()}):
        ref = raw_ref
        if not ref or ref in seen or budget <= 0:
            continue
        seen.add(ref)
        grading_viz_handled = False
        if chat_kind in ("manuscript", "grading") and (m_viz := _LINKED_VIZ_RE.match(ref)):
            vref = m_viz.group(1).strip()
            vrow = ws.db.conn.execute(
                "SELECT id, slug, title, owner, prompt, spec_json, scope, scope_json, source_id FROM visualizations WHERE id = ? OR slug = ?",
                (vref, vref),
            ).fetchone()
            if vrow is not None and (vrow["scope"] or "research") == "grading":
                if not grading_viz_allowed(
                    dict(vrow),
                    chat_kind=chat_kind,
                    chat_id=chat_id,
                    dossier_ids=dossier_ids or set(),
                ):
                    continue
                try:
                    spec = json.loads(vrow["spec_json"] or "{}")
                except ValueError:
                    spec = {}
                rk, data = "viz", {"meta": dict(vrow), "spec": spec}
                grading_viz_handled = True
        if not grading_viz_handled:
            try:
                res = notes_chats.resolve_reference(ws, ref)
            except (LookupError, ValueError):
                continue
            rk = str(res.get("kind") or "")
            data = res.get("data") or {}
            if not _linked_ref_allowed(
                ws,
                rk,
                data,
                chat_kind=chat_kind,
                allowed_paper_ids=allowed_paper_ids,
                allowed_note_ids=allowed_note_ids,
                allowed_collection_ids=allowed_collection_ids,
            ):
                continue
        block = ""
        if rk == "note":
            if data.get("id") in skip_note_ids:
                continue
            body = _numbered_note(str(data.get("body_md") or ""), min(2500, budget))
            ev_tag = "included in evidence" if data.get("include_in_evidence") else "working note, not evidence"
            block = f'[Note "{_xml_attr(data.get("title") or data.get("slug") or ref)}" (slug={_xml_attr(data.get("slug") or "")}) — {ev_tag}]\n{_escape_chat_tags(body)}'
        elif rk == "source":
            authors = _one_line_prompt_text(", ".join(str(a) for a in (data.get("authors") or [])[:5]))
            card = data.get("card") if isinstance(data.get("card"), dict) else {}
            summary = _one_line_prompt_text(card.get("summary") or "", 400)
            bits = [f"Paper {_one_line_prompt_text(data.get('slug') or '')} ({data.get('id')}): {_one_line_prompt_text(data.get('title') or '')}"]
            meta_bits = [b for b in (authors, str(data.get("year") or ""), _one_line_prompt_text(data.get("venue") or "")) if b]
            if meta_bits:
                bits.append("  meta: " + " · ".join(meta_bits))
            if summary:
                bits.append("  summary (lead only): " + summary)
            block = "\n".join(bits)
        elif rk == "item":
            stmt = _one_line_prompt_text(data.get("statement") or "", 600)
            chk = data.get("effective_check_state") or data.get("check_state") or "unchecked"
            bits = [f"[{data.get('id')} · {data.get('kind')} · {data.get('owner')} · {chk}] {stmt}"]
            item_quotes = data.get("quotes") or []
            if allowed_paper_ids is not None:
                item_quotes = [q for q in item_quotes if isinstance(q, dict) and str(q.get("source_id") or "") in allowed_paper_ids]
            for q in item_quotes[:3]:
                loc = f"p.{q['page']}" if q.get("page") else _one_line_prompt_text(q.get("locator") or "")
                bits.append(f'  quote {q.get("id")} ({loc}): "{_one_line_prompt_text(q.get("text") or "", 280)}"')
            block = "\n".join(bits)
        elif rk == "quote":
            loc = f"p.{data['page']}" if data.get("page") else _one_line_prompt_text(data.get("locator") or "")
            block = f'[Quote {data.get("id")} · {_one_line_prompt_text(data.get("source_slug") or "")} {loc}] "{_one_line_prompt_text(data.get("text") or "", 500)}"'
        elif rk == "review":
            qs = data.get("questions") or []
            inc = data.get("inclusion_counts") or {}
            rslug_raw = " ".join(str(data.get("slug") or "").split())[:120]
            rslug = _xml_attr(rslug_raw)
            bits = [f"[Review {rslug} ({_xml_attr(str(data.get('id') or ''))}): {_one_line_prompt_text(data.get('title') or '')}] included={inc.get('include', 0)}"]
            if qs:
                bits.append("  RQs: " + "; ".join(_one_line_prompt_text(q, 160) for q in qs[:5]))
            col_parts: list[str] = []
            for c in (data.get("columns") or [])[:20]:
                if isinstance(c, dict) and c.get("key"):
                    ckey = _one_line_prompt_text(c["key"], 80)
                    clabel = _one_line_prompt_text(c.get("label") or "", 80)
                    col_parts.append(f"{ckey} ({clabel})" if clabel and clabel.lower() != ckey.lower() else ckey)
            if col_parts:
                bits.append("  columns: " + ", ".join(col_parts))
            bits.append(_format_review_grid_hint(rslug_raw))
            rev_items = ws.db.conn.execute(
                "SELECT id, kind, statement, review_col FROM items WHERE review_id = ? AND retracted = 0 AND check_state != 'rejected' ORDER BY updated_at DESC, id ASC LIMIT 12",
                (data.get("id"),),
            ).fetchall()
            for ri in rev_items:
                col_tag = f" ({_one_line_prompt_text(ri['review_col'])})" if ri["review_col"] else ""
                bits.append(f"  - {ri['id']}{col_tag}: {_one_line_prompt_text(ri['statement'], 220)}")
            block = "\n".join(bits)
        elif rk == "collection":
            raw_members = data.get("sources") or []
            if allowed_paper_ids is not None:
                raw_members = [m for m in raw_members if isinstance(m, dict) and str(m.get("id") or "") in allowed_paper_ids]
            members = [_one_line_prompt_text(m.get("slug") or m.get("id")) for m in raw_members[:25]]
            desc = _one_line_prompt_text(data.get("description") or "", 300)
            col_label = _one_line_prompt_text(data.get("path") or data.get("name") or "")
            cnt = len(raw_members) if allowed_paper_ids is not None else data.get("source_count", len(members))
            block = f"[Collection {col_label} ({cnt} papers)] {desc}\n  papers: {', '.join(members)}"
        elif rk == "viz":
            meta = data.get("meta") or {}
            spec = data.get("spec") if isinstance(data.get("spec"), dict) else {}
            vkind = _one_line_prompt_text(spec.get("kind") or "")
            vowner = _one_line_prompt_text(meta.get("owner") or "agent")
            counts = [
                f"{len(spec[k])} {k}"
                for k in ("nodes", "edges", "links", "series", "rows", "panels")
                if isinstance(spec.get(k), list) and spec[k]
            ]
            count_s = f" ({', '.join(counts)})" if counts else ""
            block = (
                f"[Visualization viz:{_one_line_prompt_text(meta.get('slug') or '')} "
                f"({vkind}, owner={vowner}){count_s}: {_one_line_prompt_text(meta.get('title') or '')}] "
                f"prompt={_one_line_prompt_text(meta.get('prompt') or '', 240)}"
            )
        if block:
            clipped = block[:budget]
            lines.append(clipped)
            budget -= len(clipped)
    return "\n\n".join(lines)


def collect_turn_viz_events(ws: Workspace, session_id: str, since_rev_id: int) -> list[dict[str, Any]]:
    """Collect visualizations created, updated, or proposed by `session_id` or its subagents in this turn."""
    sids = session_tree(ws.db.conn, [session_id])
    if not sids:
        return []
    ph = ", ".join("?" for _ in sids)
    revs = ws.db.conn.execute(
        f"SELECT rev_id, tool, deltas_json FROM revisions "
        f"WHERE rev_id > ? AND reverted_by_rev_id IS NULL AND session_id IN ({ph}) "
        f"ORDER BY rev_id ASC",
        [since_rev_id, *sids],
    ).fetchall()
    events_by_key: dict[tuple[str, str], dict[str, Any]] = {}
    order: list[tuple[str, str]] = []
    for rev in revs:
        try:
            deltas = json.loads(rev["deltas_json"] or "[]")
        except Exception:
            continue
        if not isinstance(deltas, list):
            continue
        for d in deltas:
            if not isinstance(d, dict):
                continue
            tbl = d.get("table")
            op = d.get("op")
            pk = d.get("pk") if isinstance(d.get("pk"), dict) else {}
            if tbl == "visualizations" and op in ("insert", "update"):
                vid = str(pk.get("id") or "")
                if not vid:
                    continue
                vrow = ws.db.conn.execute(
                    "SELECT id, slug, title, owner FROM visualizations WHERE id = ?",
                    (vid,),
                ).fetchone()
                if vrow is None:
                    continue
                key = ("viz", str(vrow["slug"]))
                prev_ev = events_by_key.get(key)
                action = "created" if (op == "insert" or (prev_ev and prev_ev["action"] == "created")) else "updated"
                if key not in events_by_key:
                    order.append(key)
                events_by_key[key] = {
                    "slug": str(vrow["slug"]),
                    "title": str(vrow["title"] or vrow["slug"]),
                    "owner": str(vrow["owner"] or "agent"),
                    "action": action,
                }
            elif tbl == "proposals" and op == "insert":
                pid = str(pk.get("id") or "")
                if not pid:
                    continue
                prow = ws.db.conn.execute(
                    "SELECT id, kind, target_type, target_id, after_json, status, reason FROM proposals WHERE id = ?",
                    (pid,),
                ).fetchone()
                if prow is None or prow["kind"] != "edit" or prow["target_type"] != "viz":
                    continue
                vrow = ws.db.conn.execute(
                    "SELECT slug, title FROM visualizations WHERE slug = ? OR id = ?",
                    (prow["target_id"], prow["target_id"]),
                ).fetchone()
                if vrow is None:
                    continue
                try:
                    after = json.loads(prow["after_json"] or "{}")
                except Exception:
                    after = {}
                key = ("prop", str(prow["id"]))
                if key not in events_by_key:
                    order.append(key)
                events_by_key[key] = {
                    "slug": str(vrow["slug"]),
                    "title": str(after.get("title") or vrow["title"] or vrow["slug"]),
                    "action": "proposed",
                    "proposal_id": str(prow["id"]),
                    "summary": str(after.get("summary") or prow["reason"] or "Proposed visualization update"),
                }
    return [events_by_key[k] for k in order]


def append_reader_annotations(
    ws: Workspace,
    *,
    source_ids: list[str],
    primary_source_id: str,
    slug_by_id: dict[str, str],
    include_annotations: bool,
    annotation_ids: list[str] | None,
    prev_hashes: dict[str, str],
    next_hashes: dict[str, str],
    blocks: list[str],
) -> None:
    """Hash-deduplicated <reader-annotations> injection (auto-on, toggleable & filterable by ID)."""
    if not include_annotations or not source_ids:
        if "reader_anns" in prev_hashes:
            blocks.append("<detached-annotations/>")
            next_hashes.pop("reader_anns", None)
        return
    ph_src = ", ".join("?" for _ in source_ids)
    total_anns = 0
    if annotation_ids is not None:
        if not annotation_ids:
            anns = []
        else:
            ph_ids = ", ".join("?" for _ in annotation_ids)
            anns = list(reversed(ws.db.conn.execute(
                f"SELECT id, source_id, page, section, color, owner, text, note FROM annotations "
                f"WHERE source_id IN ({ph_src}) AND id IN ({ph_ids}) "
                f"ORDER BY created_at DESC, rowid DESC LIMIT {_MAX_CONTEXT_ANNOTATIONS}",
                [*source_ids, *annotation_ids],
            ).fetchall()))
            total_anns = len(anns)
    else:
        total_anns = int(
            ws.db.conn.execute(
                f"SELECT COUNT(*) FROM annotations WHERE source_id IN ({ph_src})",
                source_ids,
            ).fetchone()[0]
        )
        anns = list(reversed(ws.db.conn.execute(
            f"SELECT id, source_id, page, section, color, owner, text, note FROM annotations "
            f"WHERE source_id IN ({ph_src}) ORDER BY created_at DESC, rowid DESC LIMIT {_MAX_CONTEXT_ANNOTATIONS}",
            source_ids,
        ).fetchall()))
    if not anns:
        if "reader_anns" in prev_hashes:
            blocks.append("<detached-annotations/>")
            next_hashes.pop("reader_anns", None)
        return
    hl_lines: list[str] = []
    for a in anns:
        loc = f"p.{a['page']}" if a["page"] is not None else (_one_line_prompt_text(a["section"] or "", 120) or "p.?")
        own = " AI" if a["owner"] == "agent" else ""
        src_tag = f"{_one_line_prompt_text(slug_by_id.get(a['source_id'], a['source_id']), 80)} " if a["source_id"] != primary_source_id else ""
        line = f"- [{src_tag}{loc} {a['color']}{own}] {_escape_chat_tags((a['text'] or '')[:300])}"
        if (a["note"] or "").strip():
            line += f" (note: {_escape_chat_tags(a['note'].strip()[:200])})"
        hl_lines.append(line)
    if annotation_ids is None and total_anns > len(anns):
        hl_lines.append(
            f"[cut: showing newest {len(anns)} of {total_anns} annotations; "
            f"{total_anns - len(anns)} older annotations not shown]"
        )
    ann_hash = canonical_digest(hl_lines)
    if ann_hash != prev_hashes.get("reader_anns"):
        blocks.append("<reader-annotations>\n" + "\n".join(hl_lines) + "\n</reader-annotations>")
        next_hashes["reader_anns"] = ann_hash


def append_source_pages(
    ws: Workspace,
    *,
    doc_src: dict[str, Any],
    include_current_page: bool,
    current_page: int | None,
    requested_pages: list[int],
    prev_hashes: dict[str, str],
    next_hashes: dict[str, str],
    prev_page_keys: dict[str, dict[str, Any]],
    next_page_keys: dict[str, dict[str, Any]],
    blocks: list[str],
) -> None:
    """Hash-deduplicated <source-page> injection for current page context and pinned whole pages."""
    total_pages = int(doc_src.get("pages") or 0)
    page_entries: list[dict[str, Any]] = []
    if total_pages > 0:
        want: list[int] = []
        seen_p: set[int] = set()
        if include_current_page and current_page is not None and 1 <= current_page <= total_pages:
            want.append(current_page)
            seen_p.add(current_page)
        for p in requested_pages:
            if 1 <= p <= total_pages and p not in seen_p:
                want.append(p)
                seen_p.add(p)
                if len(want) >= _MAX_CONTEXT_PAGES:
                    break
        if want:
            page_entries = sources.read_source_pages(ws, doc_src, sorted(want))
    elif include_current_page or requested_pages:
        page_entries = sources.read_source_pages(ws, doc_src, [], include_full_text_if_unpaginated=True)

    budget = _MAX_TOTAL_PAGE_CHARS
    omitted_pages = 0
    for entry in page_entries:
        pg = int(entry["page"])
        label = str(entry.get("label") or (f"p. {pg}" if pg > 0 else "Full text"))
        raw_txt = str(entry.get("text") or "").strip()
        is_cur = bool(include_current_page and ((pg > 0 and current_page == pg) or pg == 0))
        pk = f"{doc_src['id']}:{pg}"
        h_key = f"page:{pk}"
        per_cap = _MAX_UNPAGINATED_CHARS if pg == 0 else _MAX_PAGE_CHARS
        full_clipped = raw_txt[:per_cap] if raw_txt else "(no extracted text on this page)"
        if raw_txt and len(raw_txt) > len(full_clipped):
            full_clipped += f"\n[cut: showing first {len(full_clipped):,} of {len(raw_txt):,} chars; read the rest with source_read]"
        # Stable hash excludes `current` so scrolling across already-pinned pages does not re-emit them.
        stable_hash = canonical_digest({
            "source_id": doc_src["id"],
            "page": pg,
            "label": label,
            "text": full_clipped,
        })
        if stable_hash == prev_hashes.get(h_key):
            next_page_keys[pk] = {"source_id": doc_src["id"], "slug": doc_src["slug"], "page": pg, "label": label}
            continue
        if budget <= 0:
            omitted_pages += 1
            continue
        cap = min(per_cap, budget)
        if raw_txt:
            clipped = raw_txt[:cap]
            if len(raw_txt) > len(clipped):
                clipped += f"\n[cut: showing first {len(clipped):,} of {len(raw_txt):,} chars; read the rest with source_read]"
        else:
            clipped = "(no extracted text on this page)"
        p_hash = canonical_digest({
            "source_id": doc_src["id"],
            "page": pg,
            "label": label,
            "text": clipped,
        })
        next_page_keys[pk] = {"source_id": doc_src["id"], "slug": doc_src["slug"], "page": pg, "label": label}
        if p_hash != prev_hashes.get(h_key):
            budget -= len(clipped)
            cur_attr = ' current="true"' if is_cur else ""
            blocks.append(
                f'<source-page source_id="{_xml_attr(doc_src["id"])}" slug="{_xml_attr(doc_src["slug"])}" '
                f'page="{pg}" label="{_xml_attr(label)}"{cur_attr}>\n'
                f"{_escape_chat_tags(clipped)}\n"
                "</source-page>"
            )
            next_hashes[h_key] = p_hash
    if omitted_pages:
        blocks.append(
            f"<source-page-note>[cut: {omitted_pages} additional selected page(s) omitted due to size budget; read them with source_read]</source-page-note>"
        )
    for old_pk in sorted(set(prev_page_keys) - set(next_page_keys)):
        info = prev_page_keys.get(old_pk) or {}
        old_sid = str(info.get("source_id") or "")
        old_pg = info.get("page", "")
        blocks.append(f'<detached-page source_id="{_xml_attr(old_sid)}" page="{_xml_attr(str(old_pg))}"/>')
        next_hashes.pop(f"page:{old_pk}", None)


def format_source_id_list(ws: Workspace, sids: list[str]) -> str:
    srows = ws.db.conn.execute(
        "SELECT id, slug FROM sources WHERE id IN (SELECT value FROM json_each(?)) ORDER BY slug, id",
        (json.dumps(sorted(sids)),),
    ).fetchall()
    return ", ".join(f"{r['id']} ({r['slug']})" for r in srows) or ", ".join(sorted(sids))


def append_library_scope_block(
    ws: Workspace,
    *,
    eff_search_lib: bool,
    extra_lib_ids: list[str] | None,
    empty_label: str,
    disabled_label: str,
    prev_hashes: dict[str, str],
    next_hashes: dict[str, str],
    blocks: list[str],
) -> None:
    if eff_search_lib:
        if extra_lib_ids is None:
            lib_txt = "all non-manuscript library papers"
        elif not extra_lib_ids:
            lib_txt = empty_label
        else:
            lib_txt = format_source_id_list(ws, extra_lib_ids)
        lib_scope_hash = canonical_digest(lib_txt)
        if lib_scope_hash != prev_hashes.get("library_scope"):
            blocks.append(f"<library-scope>\nlibrary_papers={lib_txt}\n</library-scope>")
            next_hashes["library_scope"] = lib_scope_hash
    elif "library_scope" in prev_hashes:
        blocks.append(f"<library-scope>\nlibrary_papers={disabled_label}\n</library-scope>")
        next_hashes.pop("library_scope", None)


def append_viewport_context(
    *,
    tag: str,
    hash_key: str,
    static_lines: list[str],
    reader_context: dict[str, Any] | None,
    prev_hashes: dict[str, str],
    next_hashes: dict[str, str],
    prev_viewport: dict[str, Any],
    blocks: list[str],
    include_source_id: bool = False,
) -> tuple[int | None, str, dict[str, Any]]:
    rc = reader_context if isinstance(reader_context, dict) else {}
    vp_page = rc.get("page")
    vp_sec = str(rc.get("section") or "").strip()[:300]
    vp_sid = str(rc.get("source_id") or "").strip()[:120] if include_source_id else ""
    vp_sel = str(rc.get("selection") or "").strip()[:2000]
    static_hash = canonical_digest(static_lines)
    static_changed = static_hash != prev_hashes.get(hash_key)
    vp_lines: list[str] = []
    if vp_page is not None and (static_changed or vp_page != prev_viewport.get("page")):
        vp_lines.append(f"page={vp_page}")
    if include_source_id and vp_sid and (static_changed or vp_sid != prev_viewport.get("source_id")):
        vp_lines.append(f"active_source_id={_escape_chat_tags(vp_sid)}")
    if vp_sec and (static_changed or vp_sec != prev_viewport.get("section")):
        sec_label = "active_document" if include_source_id else "section"
        vp_lines.append(f"{sec_label}={_escape_chat_tags(vp_sec)}")
    if vp_sel:
        vp_lines.append(f"selection={_escape_chat_tags(vp_sel)}")
    next_vp: dict[str, Any] = {"page": vp_page, "section": vp_sec}
    if include_source_id:
        next_vp["source_id"] = vp_sid
    if static_changed:
        blocks.append(f"<{tag}>\n" + "\n".join([*static_lines[:-1], *vp_lines, static_lines[-1]]) + f"\n</{tag}>")
        next_hashes[hash_key] = static_hash
    elif vp_lines:
        blocks.append(f"<{tag}>\n" + "\n".join(vp_lines) + f"\n</{tag}>")
    return vp_page, vp_sid, next_vp

"""Source management service: metadata, slug rename, profiles, types, cards, studies, collections, works, removal."""
from __future__ import annotations

import json
import re
import secrets
import shutil
from pathlib import Path
from typing import Any

from .. import anchor
from .. import embeddings as emb_client
from .. import grounding
from ..db import (
    AuthorityError,
    delete_search_unit,
    delete_search_units_for_source,
    embed_key,
    index_note,
    index_source,
    promote_record_to_human,
    require_non_manuscript,
    require_write_permission,
    upsert_search_unit,
)
from ..models import (
    Actor,
    PROFILE_FIELDS,
    canonical_digest,
    forbid_user_keys,
    new_provenance,
    now_iso,
    short_id,
)
from . import screening, venues as venues_svc
from .workspace import Workspace, dump_json, refuse_remote, safe_child, slugify, valid_slug


_SLUG_STOP = frozenset({
    "a", "an", "the", "of", "in", "on", "for", "to", "and", "or", "with", "by", "from", "at", "as", "is", "are", "via",
})
_SUGGEST_STOP = _SLUG_STOP | frozenset({
    "this", "that", "these", "those", "their", "into", "over", "about", "using", "used", "based", "paper", "study",
    "work", "data", "results", "methods", "analysis", "model", "models", "have", "been", "were", "will", "which",
})
_ANNOTATION_COLORS = frozenset({"yellow", "green", "red", "blue"})


_SLUG_SKIP_SUFFIX = frozenset({"jr", "sr", "ii", "iii", "iv", "v", "phd", "md"})
_SLUG_LATIN_FOLD = str.maketrans({
    "ß": "ss", "ẞ": "ss",
    "ø": "o", "Ø": "o",
    "ł": "l", "Ł": "l",
    "æ": "ae", "Æ": "ae",
    "œ": "oe", "Œ": "oe",
    "đ": "d", "Đ": "d",
    "ð": "d", "Ð": "d",
})


def make_default_slug(title: str, authors: list[str] | None, year: int | None) -> str:
    """Build a concise default source slug (<surname>-<year>-<4-words> or <year>-<title>, <=50 chars)."""
    clean_title = " ".join(str(title or "").split()).translate(_SLUG_LATIN_FOLD)
    first_author = next((str(a).strip() for a in (authors or []) if str(a).strip()), "")
    if first_author:
        surname_src = first_author.split(",", 1)[0].strip() if "," in first_author else first_author
        author_words = re.findall(r"[a-z0-9]+", slugify(surname_src.translate(_SLUG_LATIN_FOLD), max_len=60))
        filtered = [w for w in author_words if len(w) > 1 and w not in _SLUG_SKIP_SUFFIX]
        surname = (filtered[-1] if filtered else (author_words[-1] if author_words else ""))
        title_words = re.findall(r"[a-z0-9]+", slugify(clean_title, max_len=200))
        sig_words = [w for w in title_words if w not in _SLUG_STOP] or title_words
        parts = ([surname] if surname else []) + ([str(year)] if year else []) + sig_words[:4]
        return slugify("-".join(parts) or clean_title, max_len=50)
    base = f"{year}-{clean_title}" if year and clean_title else (str(year) if year else clean_title)
    return slugify(base, max_len=50)


def _row(ws: Workspace, sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
    r = ws.db.conn.execute(sql, params).fetchone()
    return dict(r) if r is not None else None


def _require_source_quote(tx: Any, source_id: str, quote_id: str | None) -> None:
    if quote_id is None:
        return
    qrow = tx.fetch_one("quotes", {"id": quote_id})
    if qrow is None or qrow["source_id"] != source_id:
        raise ValueError("quote does not belong to this source")
    if (qrow["label"] or "").strip().lower() == "critique":
        raise ValueError("critique passage cannot be used as supporting evidence")


def normalize_pdf_page_labels(raw_labels: list[Any] | None, pages: int) -> list[str]:
    """Normalize embedded PDF /PageLabels to a 1:1 list of length `pages`, or [] when empty or identical to 1..N."""
    total = int(pages or 0)
    if total <= 0 or not raw_labels:
        return []
    cleaned = [str(lbl or "").strip()[:32] for lbl in raw_labels[:total]]
    if len(cleaned) < total:
        cleaned.extend([""] * (total - len(cleaned)))
    if not any(cleaned):
        return []
    if cleaned == [str(i) for i in range(1, total + 1)]:
        return []
    return cleaned


def resolve_page_labels(pages: int, raw_labels: list[Any] | None, page_offset: int | None) -> list[str]:
    """Resolve effective 1:1 reference page labels (manual page_offset overrides embedded PDF /PageLabels)."""
    total = int(pages or 0)
    if total <= 0:
        return []
    if page_offset is not None:
        off = int(page_offset)
        if off == 0:
            return []
        return [str(p + off) if (p + off) >= 1 else "" for p in range(1, total + 1)]
    return normalize_pdf_page_labels(raw_labels, total)


def format_page_ref(page: int | None, page_labels: list[str] | None = None) -> str:
    """Format a 1-based technical PDF page as a reference page label (e.g. 'p. 1', 'p. iv', 'PDF p. 2')."""
    if page is None:
        return ""
    try:
        pg = int(page)
    except (TypeError, ValueError):
        return ""
    if pg < 1:
        return ""
    if page_labels and pg <= len(page_labels):
        lbl = str(page_labels[pg - 1] or "").strip()
        return f"p. {lbl}" if lbl else f"PDF p. {pg}"
    return f"p. {pg}"


def get_source(ws: Workspace, ref: str) -> dict[str, Any]:
    """Fetch a source by immutable id or human-readable slug."""
    row = _row(ws, "SELECT * FROM sources WHERE id = ? OR slug = ?", (ref, ref))
    if row is None:
        raise LookupError(f"source not found: {ref}")
    return _hydrate_source(ws, row)


def _hydrate_source(ws: Workspace, row: dict[str, Any]) -> dict[str, Any]:
    sid = row["id"]
    col_rows = ws.db.conn.execute(
        "SELECT c.name, sc.reason FROM source_collections sc JOIN collections c ON c.id = sc.collection_id WHERE sc.source_id = ? ORDER BY c.name",
        (sid,),
    ).fetchall()
    cols = [r["name"] for r in col_rows]
    col_reasons = {r["name"]: str(r["reason"] or "") for r in col_rows if str(r["reason"] or "").strip()}
    profile = {
        r["field"]: dict(r)
        for r in ws.db.conn.execute("SELECT * FROM source_profile_fields WHERE source_id = ? ORDER BY field", (sid,)).fetchall()
    }
    types = [dict(r) for r in ws.db.conn.execute("SELECT * FROM source_types WHERE source_id = ? ORDER BY label", (sid,)).fetchall()]
    paper_rqs = [dict(r) for r in ws.db.conn.execute(
        "SELECT pq.*, q.text AS quote_text, q.page AS quote_page FROM source_paper_rqs pq "
        "LEFT JOIN quotes q ON q.id = pq.quote_id WHERE pq.source_id = ? ORDER BY pq.created_at, pq.id",
        (sid,),
    ).fetchall()]
    rq_cov = [dict(r) for r in ws.db.conn.execute(
        "SELECT c.*, i.statement AS question FROM source_rq_coverage c JOIN items i ON i.id = c.rq_id WHERE c.source_id = ? ORDER BY c.rq_id", (sid,)
    ).fetchall()]
    summaries = [dict(r) for r in ws.db.conn.execute("SELECT * FROM source_summaries WHERE source_id = ? ORDER BY focus_slug", (sid,)).fetchall()]
    figures = [
        {**dict(r), "mentions": json.loads(r["mentions_json"] or "[]")}
        for r in ws.db.conn.execute("SELECT * FROM source_figures WHERE source_id = ? ORDER BY page, fig_id", (sid,)).fetchall()
    ]
    quotes_count = int(ws.db.conn.execute("SELECT COUNT(*) FROM quotes WHERE source_id = ?", (sid,)).fetchone()[0])
    annotations_count = int(ws.db.conn.execute("SELECT COUNT(*) FROM annotations WHERE source_id = ?", (sid,)).fetchone()[0])
    attachments_count = int(ws.db.conn.execute("SELECT COUNT(*) FROM sources WHERE parent_source_id = ?", (sid,)).fetchone()[0])
    has_body = bool(int(row.get("pages") or 0) > 0 or int(row.get("lines") or 0) > 0)
    text_chars = int(
        ws.db.conn.execute(
            "SELECT COALESCE(SUM(LENGTH(TRIM(text))), 0) FROM source_blocks WHERE source_id = ?",
            (sid,),
        ).fetchone()[0]
    )
    if text_chars == 0 and has_body:
        raw_path = safe_child(ws.source_dir(sid, row["kind"]), "raw.md")
        if raw_path.is_file():
            try:
                raw_txt = raw_path.read_text(encoding="utf-8", errors="replace")
                cleaned = re.sub(r"<!--.*?-->", "", raw_txt, flags=re.S)
                text_chars = len("".join(cleaned.split()))
            except OSError:
                text_chars = 0
    empty_text = text_chars == 0
    study_name = ""
    if row.get("study_id"):
        st_row = ws.db.conn.execute("SELECT name FROM studies WHERE id = ?", (row["study_id"],)).fetchone()
        if st_row is not None:
            study_name = str(st_row["name"])
    raw_page_labels: list[Any] = []
    if row.get("page_labels_json"):
        try:
            parsed = json.loads(row["page_labels_json"])
            if isinstance(parsed, list):
                raw_page_labels = parsed
        except (TypeError, ValueError):
            raw_page_labels = []
    total_pages = int(row.get("pages") or 0)
    page_offset = row.get("page_offset")
    pdf_page_labels = normalize_pdf_page_labels(raw_page_labels, total_pages)
    page_labels = resolve_page_labels(total_pages, raw_page_labels, page_offset)
    return {
        **row,
        "study_name": study_name,
        "authors": json.loads(row["authors_json"] or "[]"),
        "page_labels": page_labels,
        "pdf_page_labels": pdf_page_labels,
        "page_offset": page_offset,
        "media_hashes": json.loads(row["media_hashes_json"] or "{}"),
        "card": json.loads(row["card_json"]) if row.get("card_json") else None,
        "collections": cols,
        "collection_reasons": col_reasons,
        "figures": figures,
        "quotes_count": quotes_count,
        "annotations_count": annotations_count,
        "attachments_count": attachments_count,
        "has_body": has_body,
        "text_chars": text_chars,
        "empty_text": empty_text,
        "profile": profile,
        "types": types,
        "paper_questions": paper_rqs,
        "rq_coverage": rq_cov,
        "summaries": summaries,
    }


def list_sources(
    ws: Workspace,
    *,
    kind: str | None = None,
    include_manuscripts: bool = True,
    parent_source_id: str | None = None,
    top_level_only: bool = False,
) -> list[dict[str, Any]]:
    clauses, params = [], []
    if kind:
        clauses.append("kind = ?")
        params.append(kind)
    elif not include_manuscripts:
        clauses.append("kind != 'manuscript'")
    if parent_source_id is not None:
        clauses.append("parent_source_id = ?")
        params.append(parent_source_id)
    elif top_level_only:
        clauses.append("parent_source_id IS NULL")
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = ws.db.conn.execute(f"SELECT * FROM sources {where} ORDER BY slug", params).fetchall()
    return [_hydrate_source(ws, dict(r)) for r in rows]


_SCOPE_TABLES = ("reviews", "clusters", "codebooks", "paper_maps", "visualizations", "synth_projects", "chats")
_SCOPE_KEYS = ("collections", "sources", "clusters", "codebooks", "studies", "review", "reviews")  # what resolve_scope restricts by


def _propagate_source_rename(tx: Any, src: dict[str, Any], new: str) -> None:
    """Keep what names a source by its slug pointing at it: note links, scopes, visualization citations.

    New proposals and UI scopes hold IDs. Manuscript slugs resolve nowhere, so those renames change nothing else.
    """
    old = src["slug"]
    if new == old or src["kind"] == "manuscript":
        return
    link = re.compile(rf"(\[\[\s*(?:map:\s*)?){re.escape(old)}(?=\s*[\]|#])")
    ref = re.compile(rf"^((?:map:)?){re.escape(old)}(?=#|$)")
    cite = re.compile(rf'"{re.escape(old)}(?="|#|, )')  # in JSON: "slug", "slug#p3", "slug, p. 3"
    like = f"%{old}%"
    for r in tx.conn.execute("SELECT * FROM notes WHERE body_md LIKE ? OR marks_json LIKE ?", (like, like)).fetchall():
        upd = {c: v for c in ("body_md", "marks_json") if (v := link.sub(rf"\g<1>{new}", r[c])) != r[c]}
        if upd:
            note = tx.update_row("notes", {"id": r["id"]}, upd)
            index_note(tx, note)
    for r in tx.conn.execute("SELECT id, body_md FROM note_versions WHERE body_md LIKE ?", (like,)).fetchall():
        if (body := link.sub(rf"\g<1>{new}", r["body_md"])) != r["body_md"]:
            tx.update_row("note_versions", {"id": r["id"]}, {"body_md": body})
    for r in tx.conn.execute("SELECT id, spec_json FROM visualizations WHERE spec_json LIKE ?", (like,)).fetchall():
        if (spec := cite.sub(f'"{new}', r["spec_json"])) != r["spec_json"]:
            tx.update_row("visualizations", {"id": r["id"]}, {"spec_json": spec})
    for tbl in _SCOPE_TABLES:
        for r in tx.conn.execute(f'SELECT id, scope_json FROM "{tbl}" WHERE scope_json LIKE ?', (like,)).fetchall():
            scope = json.loads(r["scope_json"])
            if isinstance(scope.get("sources"), list):
                scope["sources"] = list(dict.fromkeys(src["id"] if s == old else s for s in scope["sources"]))
            if isinstance(scope.get("linked_refs"), list):
                scope["linked_refs"] = [ref.sub(rf"\g<1>{new}", str(x)) for x in scope["linked_refs"]]
            if (text := dump_json(scope)) != r["scope_json"]:
                tx.update_row(tbl, {"id": r["id"]}, {"scope_json": text})


def rename_source(ws: Workspace, ref: str, new_slug: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Slug rename (human-only); internal FKs stay bound to the immutable source_id, written-out slugs follow."""
    if actor != "human":
        raise AuthorityError("renaming a source slug is human-only")
    slug = valid_slug(new_slug)
    src = get_source(ws, ref)
    if ws.db.conn.execute("SELECT 1 FROM sources WHERE slug = ? AND id != ?", (slug, src["id"])).fetchone():
        raise ValueError(f"slug already in use: {slug}")
    with ws.db.transaction(actor="human", tool="rename_slug", summary=f"rename {src['slug']} -> {slug}") as tx:
        updated = tx.update_row("sources", {"id": src["id"]}, {"slug": slug, "updated_at": now_iso()})
        _propagate_source_rename(tx, src, slug)
        index_source(tx, updated)
    return get_source(ws, src["id"])


def _reindex_source_title(tx: Any, source_id: str, new_title: str) -> None:
    """Rebuild search_units.embed_text, embed_hash, and search_fts when a non-manuscript source's title changes."""
    srow = tx.conn.execute("SELECT kind FROM sources WHERE id = ?", (source_id,)).fetchone()
    if srow is None or srow["kind"] == "manuscript":
        return
    rows = tx.conn.execute(
        "SELECT * FROM search_units WHERE source_id = ? AND unit_type IN ('chunk', 'figure')",
        (source_id,),
    ).fetchall()
    for r in rows:
        u = dict(r)
        if u["unit_type"] == "figure":
            new_embed = f"{new_title} | {u['text']}" if new_title else u["text"]
        elif u["unit_kind"] == "paragraph":
            new_embed = f"{new_title} | {u['section']}\n{u['text']}"
        else:
            new_embed = f"{new_title}\n{u['text']}"
        if new_embed != u["embed_text"]:
            upsert_search_unit(
                tx,
                {
                    "unit_id": u["unit_id"],
                    "unit_type": u["unit_type"],
                    "unit_kind": u["unit_kind"],
                    "source_id": u["source_id"],
                    "ref_id": u["ref_id"],
                    "page": u["page"],
                    "section": u["section"],
                    "text": u["text"],
                    "embed_text": new_embed,
                    "is_blind": bool(u["is_blind"]),
                    "is_active": bool(u["is_active"]),
                },
            )


def update_meta(
    ws: Workspace,
    ref: str,
    *,
    title: str | None = None,
    authors: list[str] | None = None,
    year: int | None = None,
    clear_year: bool = False,
    venue: str | None = None,
    doi: str | None = None,
    page_offset: int | None = None,
    clear_page_offset: bool = False,
    standardize_venue: bool = True,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    src = get_source(ws, ref)
    ts = now_iso()
    with ws.db.transaction(actor=actor, session_id=session_id, tool="update_meta", summary=f"meta {src['slug']}") as tx:
        cur = tx.fetch_one("sources", {"id": src["id"]})
        if cur is None:
            raise LookupError(f"source not found: {ref}")
        require_write_permission(cur, actor, entity=f"source metadata for {cur['slug']}")
        updates: dict[str, Any] = {"updated_at": ts}
        if title is not None:
            updates["title"] = title.strip()
        if authors is not None:
            updates["authors_json"] = dump_json(authors)
        if clear_year:
            updates["year"] = None
        elif year is not None:
            updates["year"] = year
        if venue is not None:
            raw_v = venue.strip()
            if raw_v and standardize_venue:
                existing_venues = [
                    str(r["venue"])
                    for r in tx.conn.execute(
                        "SELECT DISTINCT venue FROM sources WHERE venue != '' AND kind != 'manuscript' AND id != ?",
                        (src["id"],),
                    ).fetchall()
                ]
                canon_v = venues_svc.normalize_venue(raw_v, existing_venues=existing_venues)
                updates["venue"] = canon_v
                updates["venue_raw"] = raw_v if raw_v != canon_v else ""
            else:
                updates["venue"] = raw_v
                if not raw_v:
                    updates["venue_raw"] = ""
        if doi is not None:
            updates["doi"] = doi.strip()
        if clear_page_offset:
            updates["page_offset"] = None
        elif page_offset is not None:
            off = int(page_offset)
            if off < -10000 or off > 100000:
                raise ValueError("page_offset out of range (-10000..100000)")
            updates["page_offset"] = off
        updated = tx.update_row("sources", {"id": src["id"]}, updates)
        if "title" in updates and updates["title"] != cur["title"]:
            _reindex_source_title(tx, src["id"], updates["title"])
        index_source(tx, updated)
        if actor == "human":
            promote_record_to_human(tx, "sources", {"id": src["id"]}, ts=ts)
    return get_source(ws, src["id"])


def rename_from_meta(
    ws: Workspace,
    ref: str,
    *,
    title: str = "",
    authors: list[str] | None = None,
    year: int | None = None,
    venue: str = "",
    doi: str = "",
    slug: str = "",
    actor: Actor = "human",
    promote_human: bool = True,
    origin_actor: Actor | None = None,
    origin_model: str | None = None,
) -> dict[str, Any]:
    """Update bibliographic metadata and apply a clean slug in one atomic operation."""
    if actor != "human":
        raise AuthorityError("renaming a source from metadata is human-only")
    src = get_source(ws, ref)
    new_title = title.strip() or src["title"]
    new_authors = [str(a).strip() for a in authors if str(a).strip()] if authors is not None else src["authors"]
    new_year = year if year is not None else src["year"]
    raw_v = venue.strip()
    new_doi = doi.strip() if doi else src["doi"]

    ts = now_iso()
    with ws.db.transaction(actor="human", tool="rename_from_meta", summary=f"rename {src['slug']}") as tx:
        if raw_v:
            existing_venues = [
                str(r["venue"])
                for r in tx.conn.execute(
                    "SELECT DISTINCT venue FROM sources WHERE venue != '' AND kind != 'manuscript' AND id != ?",
                    (src["id"],),
                ).fetchall()
            ]
            new_venue = venues_svc.normalize_venue(raw_v, existing_venues=existing_venues)
            new_venue_raw = raw_v if raw_v != new_venue else ""
        else:
            new_venue = src["venue"]
            new_venue_raw = src.get("venue_raw") or ""

        if slug.strip():
            final_slug = valid_slug(slug.strip())
            if tx.conn.execute("SELECT 1 FROM sources WHERE slug = ? AND id != ?", (final_slug, src["id"])).fetchone():
                raise ValueError(f"slug already in use: {final_slug}")
        else:
            base = make_default_slug(new_title, new_authors, new_year)
            final_slug, n = base, 2
            while tx.conn.execute("SELECT 1 FROM sources WHERE slug = ? AND id != ?", (final_slug, src["id"])).fetchone():
                final_slug = f"{slugify(base, 44)}-{n}"
                n += 1

        updates: dict[str, Any] = {
            "title": new_title,
            "authors_json": dump_json(new_authors),
            "year": new_year,
            "venue": new_venue,
            "venue_raw": new_venue_raw,
            "doi": new_doi,
            "slug": final_slug,
            "updated_at": ts,
        }
        if not promote_human and origin_actor == "agent":
            updates["owner"] = "agent"
            updates["origin_actor"] = "agent"
            updates["origin_model"] = origin_model or ""
            updates["approved_at"] = None
        updated = tx.update_row("sources", {"id": src["id"]}, updates)
        if new_title != src["title"]:
            _reindex_source_title(tx, src["id"], new_title)
        index_source(tx, updated)
        _propagate_source_rename(tx, src, final_slug)
        if promote_human:
            promote_record_to_human(tx, "sources", {"id": src["id"]}, ts=ts)
    return get_source(ws, src["id"])


def standardize_workspace_venues(ws: Workspace, *, actor: Actor = "human") -> dict[str, Any]:
    """Normalize venue names across all non-manuscript sources offline (human-only)."""
    if actor != "human":
        raise AuthorityError("standardizing venues is human-only")
    rows = ws.db.conn.execute(
        "SELECT id, slug, venue, venue_raw FROM sources WHERE kind != 'manuscript' ORDER BY slug"
    ).fetchall()
    existing_canon: list[str] = []
    updated_items: list[dict[str, str]] = []
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="standardize_venues", summary="standardize venues") as tx:
        for r in rows:
            cur_v = str(r["venue"] or "").strip()
            stored_raw = str(r["venue_raw"] or "").strip()
            src_v = stored_raw or cur_v
            if not src_v:
                continue
            canon = venues_svc.normalize_venue(src_v, existing_venues=existing_canon)
            if canon and canon not in existing_canon:
                existing_canon.append(canon)
            if canon and canon != cur_v:
                prev_raw = stored_raw or cur_v
                updated = tx.update_row(
                    "sources",
                    {"id": r["id"]},
                    {"venue": canon, "venue_raw": prev_raw if prev_raw != canon else "", "updated_at": ts},
                )
                index_source(tx, updated)
                updated_items.append({"id": r["id"], "slug": r["slug"], "before": cur_v, "after": canon})
    return {"updated_count": len(updated_items), "updated": updated_items}


def set_card(
    ws: Workspace,
    ref: str,
    card: dict[str, Any],
    *,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    src = get_source(ws, ref)
    if actor == "agent":
        forbid_user_keys(card, "card")
    prov = new_provenance(actor, model)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_card", summary=f"card {src['slug']}") as tx:
        cur = tx.fetch_one("sources", {"id": src["id"]})
        if cur is None:
            raise LookupError(f"source not found: {ref}")
        require_non_manuscript(tx.conn, cur["id"], what="source card")
        if actor == "agent" and cur.get("card_owner") == "human":
            raise AuthorityError(f"card for {cur['slug']} is human-owned; submit an edit proposal instead")
        updated = tx.update_row(
            "sources",
            {"id": cur["id"]},
            {
                "card_json": dump_json(card),
                "card_owner": prov.owner,
                "card_origin_actor": cur.get("card_origin_actor") or prov.origin_actor,
                "card_origin_model": cur.get("card_origin_model") if cur.get("card_origin_actor") else prov.origin_model,
                "card_approved_at": prov.approved_at,
                "updated_at": prov.updated_at,
            },
        )
        index_source(tx, updated)
    return get_source(ws, src["id"])


def _profile_sig(field: str, value: str, quote_id: str | None) -> str:
    return canonical_digest({"field": field, "value": value, "quote_id": quote_id})


def set_profile_field(
    ws: Workspace,
    ref: str,
    field: str,
    value: str,
    *,
    quote_id: str | None = None,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    if field not in PROFILE_FIELDS:
        raise ValueError(f"unknown profile field {field!r}; expected one of {PROFILE_FIELDS}")
    src = get_source(ws, ref)
    prov = new_provenance(actor, model)
    sig = _profile_sig(field, value.strip(), quote_id)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_profile", summary=f"profile {src['slug']}:{field}") as tx:
        require_non_manuscript(tx.conn, src["id"], what="study profile")
        _require_source_quote(tx, src["id"], quote_id)
        existing = tx.fetch_one("source_profile_fields", {"source_id": src["id"], "field": field})
        if existing:
            require_write_permission(existing, actor, entity=f"profile {src['slug']}:{field}")
            if actor == "agent" and existing.get("check_state") == "rejected":
                raise AuthorityError(
                    f"profile {src['slug']}:{field} was rejected by you; submit an edit proposal instead"
                )
            tx.update_row(
                "source_profile_fields",
                {"source_id": src["id"], "field": field},
                {
                    "value": value.strip(),
                    "quote_id": quote_id,
                    "owner": prov.owner,
                    "updated_at": prov.updated_at,
                    "approved_at": prov.approved_at if actor == "human" else existing["approved_at"],
                    "check_state": "checked" if actor == "human" else "unchecked",
                    "check_sig": sig if actor == "human" else None,
                },
            )
            if actor == "human" and quote_id:
                promote_record_to_human(tx, "source_profile_fields", {"source_id": src["id"], "field": field}, check_sig=sig, cascade_quote_ids=[quote_id], ts=prov.updated_at)
        else:
            tx.insert_row(
                "source_profile_fields",
                {
                    "source_id": src["id"],
                    "field": field,
                    "value": value.strip(),
                    "quote_id": quote_id,
                    "owner": prov.owner,
                    "origin_actor": prov.origin_actor,
                    "origin_model": prov.origin_model,
                    "created_at": prov.created_at,
                    "updated_at": prov.updated_at,
                    "approved_at": prov.approved_at,
                    "check_state": "checked" if actor == "human" else "unchecked",
                    "check_sig": sig if actor == "human" else None,
                },
                {"source_id": src["id"], "field": field},
            )
            if actor == "human" and quote_id:
                promote_record_to_human(tx, "source_profile_fields", {"source_id": src["id"], "field": field}, check_sig=sig, cascade_quote_ids=[quote_id], ts=prov.updated_at)
    return _row(ws, "SELECT * FROM source_profile_fields WHERE source_id = ? AND field = ?", (src["id"], field)) or {}


def check_profile_field(
    ws: Workspace,
    ref: str,
    field: str,
    verdict: str,
    *,
    note: str = "",
    actor: Actor = "human",
) -> dict[str, Any]:
    """Human accept/reject on a study profile field; accept promotes owner='human' & cascades to quote."""
    if actor != "human":
        raise AuthorityError("checking profile fields is human-only")
    if verdict not in ("accept", "reject"):
        raise ValueError("verdict must be accept or reject")
    if verdict == "reject" and not note.strip():
        raise ValueError("rejecting a profile field requires a non-empty note")
    src = get_source(ws, ref)
    existing = _row(ws, "SELECT * FROM source_profile_fields WHERE source_id = ? AND field = ?", (src["id"], field))
    if not existing:
        raise LookupError(f"profile field not found: {src['slug']}:{field}")
    sig = _profile_sig(field, existing["value"], existing.get("quote_id"))
    with ws.db.transaction(actor="human", tool="profile_check", summary=f"{verdict} {src['slug']}:{field}") as tx:
        if verdict == "accept":
            return promote_record_to_human(
                tx,
                "source_profile_fields",
                {"source_id": src["id"], "field": field},
                check_sig=sig,
                check_note=note.strip(),
                cascade_quote_ids=[existing["quote_id"]] if existing.get("quote_id") else (),
            )
        return tx.update_row(
            "source_profile_fields",
            {"source_id": src["id"], "field": field},
            {"check_state": "rejected", "check_sig": sig, "check_note": note.strip(), "updated_at": now_iso()},
        )


def delete_profile_field(
    ws: Workspace,
    ref: str,
    field: str,
    *,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Delete a study profile field from a non-manuscript source (human-only; recorded in revisions audit log)."""
    if actor != "human":
        raise AuthorityError("deleting profile fields is human-only")
    if field not in PROFILE_FIELDS:
        raise ValueError(f"unknown profile field {field!r}; expected one of {PROFILE_FIELDS}")
    src = get_source(ws, ref)
    with ws.db.transaction(actor="human", tool="profile_delete", summary=f"delete profile {src['slug']}:{field}") as tx:
        require_non_manuscript(tx.conn, src["id"], what="study profile")
        existing = tx.fetch_one("source_profile_fields", {"source_id": src["id"], "field": field})
        if not existing:
            raise LookupError(f"profile field not found: {src['slug']}:{field}")
        tx.delete_row("source_profile_fields", {"source_id": src["id"], "field": field})
    return {"deleted": True, "source_id": src["id"], "field": field}


def set_source_type(
    ws: Workspace,
    ref: str,
    label: str,
    *,
    quote_id: str | None = None,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    src = get_source(ws, ref)
    clean = label.strip().lower()
    prov = new_provenance(actor, model)
    sig = canonical_digest({"label": clean, "quote_id": quote_id})
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_type", summary=f"type {src['slug']}:{clean}") as tx:
        require_non_manuscript(tx.conn, src["id"], what="paper type")
        _require_source_quote(tx, src["id"], quote_id)
        existing = tx.fetch_one("source_types", {"source_id": src["id"], "label": clean})
        if existing:
            require_write_permission(existing, actor, entity=f"type {src['slug']}:{clean}")
            tx.update_row(
                "source_types",
                {"source_id": src["id"], "label": clean},
                {"quote_id": quote_id, "owner": prov.owner, "updated_at": prov.updated_at, "check_state": "checked" if actor == "human" else "unchecked", "check_sig": sig if actor == "human" else None},
            )
        else:
            tx.insert_row(
                "source_types",
                {
                    "source_id": src["id"],
                    "label": clean,
                    "quote_id": quote_id,
                    "owner": prov.owner,
                    "origin_actor": prov.origin_actor,
                    "origin_model": prov.origin_model,
                    "created_at": prov.created_at,
                    "updated_at": prov.updated_at,
                    "approved_at": prov.approved_at,
                    "check_state": "checked" if actor == "human" else "unchecked",
                    "check_sig": sig if actor == "human" else None,
                },
                {"source_id": src["id"], "label": clean},
            )
        if actor == "human":
            promote_record_to_human(tx, "source_types", {"source_id": src["id"], "label": clean}, check_sig=sig, cascade_quote_ids=[quote_id] if quote_id else (), ts=prov.updated_at)
    return _row(ws, "SELECT * FROM source_types WHERE source_id = ? AND label = ?", (src["id"], clean)) or {}


def _collection_tree_meta(ws: Workspace) -> tuple[dict[str, dict[str, Any]], dict[str, list[str]], dict[str, set[str]]]:
    """Load all collections, parent->children adjacency, and direct non-manuscript source sets."""
    rows = [dict(r) for r in ws.db.conn.execute("SELECT * FROM collections ORDER BY name").fetchall()]
    by_id = {r["id"]: r for r in rows}
    children: dict[str, list[str]] = {r["id"]: [] for r in rows}
    for r in rows:
        pid = r.get("parent_id")
        if pid and pid in by_id and pid != r["id"]:
            children[pid].append(r["id"])
    direct_sources: dict[str, set[str]] = {r["id"]: set() for r in rows}
    for sr in ws.db.conn.execute(
        """SELECT sc.collection_id, sc.source_id
           FROM source_collections sc
           JOIN sources s ON s.id = sc.source_id
           WHERE s.kind != 'manuscript'"""
    ).fetchall():
        cid = sr["collection_id"]
        if cid in direct_sources:
            direct_sources[cid].add(sr["source_id"])
    return by_id, children, direct_sources


def _collection_path(cid: str, by_id: dict[str, dict[str, Any]]) -> tuple[str, int, list[dict[str, str]]]:
    chain: list[dict[str, str]] = []
    seen: set[str] = set()
    cur: str | None = cid
    while cur and cur in by_id and cur not in seen:
        seen.add(cur)
        row = by_id[cur]
        chain.append({"id": row["id"], "name": row["name"]})
        cur = row.get("parent_id")
    chain.reverse()
    return " / ".join(c["name"] for c in chain), len(chain), chain[:-1]


def _descendant_ids_from_map(root_id: str, children: dict[str, list[str]]) -> list[str]:
    out: list[str] = []
    stack = [root_id]
    seen: set[str] = set()
    while stack:
        cur = stack.pop()
        if cur in seen:
            continue
        seen.add(cur)
        out.append(cur)
        stack.extend(reversed(children.get(cur, [])))
    return out


def descendant_collection_ids(ws: Workspace, refs: list[str]) -> list[str]:
    """Expand collection IDs or names recursively to include all descendant sub-collections."""
    if not refs:
        return []
    by_id, children, _ = _collection_tree_meta(ws)
    by_name = {r["name"]: r["id"] for r in by_id.values()}
    result: list[str] = []
    seen: set[str] = set()
    for ref in refs:
        clean = " ".join(str(ref or "").split())
        cid = clean if clean in by_id else by_name.get(clean)
        if not cid:
            continue
        for did in _descendant_ids_from_map(cid, children):
            if did not in seen:
                seen.add(did)
                result.append(did)
    return result


def list_collections(ws: Workspace) -> list[dict[str, Any]]:
    """List all collections with hierarchy path, depth, direct_count, and recursive total_count."""
    by_id, children, direct_sources = _collection_tree_meta(ws)
    out: list[dict[str, Any]] = []
    for cid, row in by_id.items():
        path, depth, _ancestors = _collection_path(cid, by_id)
        desc_ids = _descendant_ids_from_map(cid, children)
        total_srcs: set[str] = set()
        for did in desc_ids:
            total_srcs.update(direct_sources.get(did, set()))
        direct_cnt = len(direct_sources.get(cid, set()))
        total_cnt = len(total_srcs)
        out.append({
            **row,
            "parent_id": row.get("parent_id"),
            "path": path,
            "depth": depth,
            "child_count": len(children.get(cid, [])),
            "direct_count": direct_cnt,
            "total_count": total_cnt,
            "source_count": total_cnt,
        })
    out.sort(key=lambda c: (c["path"].lower(), c["name"].lower()))
    return out


def get_collection_detail(ws: Workspace, ref: str, *, include_subcollections: bool = True) -> dict[str, Any]:
    """Return full detail for one collection: breadcrumbs, direct sub-collections, and assigned papers."""
    col = _get_collection_row(ws, ref)
    by_id, children, direct_sources = _collection_tree_meta(ws)
    cid = col["id"]
    path, depth, ancestors = _collection_path(cid, by_id)
    desc_ids = _descendant_ids_from_map(cid, children) if include_subcollections else [cid]
    all_desc_ids = _descendant_ids_from_map(cid, children)
    total_srcs: set[str] = set()
    for did in all_desc_ids:
        total_srcs.update(direct_sources.get(did, set()))

    # Direct sub-collections with their own counts
    sub_list: list[dict[str, Any]] = []
    for child_id in children.get(cid, []):
        crow = by_id[child_id]
        cpath, cdepth, _ = _collection_path(child_id, by_id)
        cdesc = _descendant_ids_from_map(child_id, children)
        ctotal: set[str] = set()
        for d in cdesc:
            ctotal.update(direct_sources.get(d, set()))
        sub_list.append({
            **crow,
            "path": cpath,
            "depth": cdepth,
            "child_count": len(children.get(child_id, [])),
            "direct_count": len(direct_sources.get(child_id, set())),
            "total_count": len(ctotal),
            "source_count": len(ctotal),
        })
    sub_list.sort(key=lambda c: c["name"].lower())

    # Map each included source -> which collection(s) in desc_ids it directly belongs to + persisted reasons
    src_via: dict[str, list[str]] = {}
    for did in desc_ids:
        dname = by_id[did]["name"]
        for sid in direct_sources.get(did, set()):
            src_via.setdefault(sid, []).append(dname)

    reasons_by_src_col: dict[tuple[str, str], str] = {}
    if desc_ids:
        dph = ", ".join("?" for _ in desc_ids)
        for rr in ws.db.conn.execute(
            f"SELECT source_id, collection_id, reason FROM source_collections WHERE collection_id IN ({dph})",
            desc_ids,
        ).fetchall():
            rtxt = str(rr["reason"] or "").strip()
            if rtxt:
                reasons_by_src_col[(str(rr["source_id"]), str(rr["collection_id"]))] = rtxt

    sources_out: list[dict[str, Any]] = []
    if src_via:
        sids = sorted(src_via)
        ph = ", ".join("?" for _ in sids)
        srows = ws.db.conn.execute(
            f"SELECT * FROM sources WHERE id IN ({ph}) AND kind != 'manuscript' ORDER BY year DESC, title ASC",
            sids,
        ).fetchall()
        for sr in srows:
            hydrated = _hydrate_source(ws, dict(sr))
            sid_str = str(sr["id"])
            direct_here = sid_str in direct_sources.get(cid, set())
            direct_reason = reasons_by_src_col.get((sid_str, cid), "")
            via_reasons: dict[str, str] = {}
            for did in desc_ids:
                rtxt = reasons_by_src_col.get((sid_str, did), "")
                if rtxt:
                    via_reasons[by_id[did]["name"]] = rtxt
            effective_reason = direct_reason or next(iter(via_reasons.values()), "")
            sources_out.append({
                **hydrated,
                "direct_member": direct_here,
                "via_collections": src_via.get(sid_str, []),
                "collection_reason": effective_reason,
                "direct_reason": direct_reason,
                "via_collection_reasons": via_reasons,
            })

    return {
        **col,
        "parent_id": col.get("parent_id"),
        "path": path,
        "depth": depth,
        "ancestors": ancestors,
        "child_count": len(sub_list),
        "direct_count": len(direct_sources.get(cid, set())),
        "total_count": len(total_srcs),
        "source_count": len(total_srcs),
        "children": sub_list,
        "sources": sources_out,
    }


def _get_collection_row(ws: Workspace, ref: str) -> dict[str, Any]:
    clean = " ".join(str(ref or "").split())
    row = _row(ws, "SELECT * FROM collections WHERE id = ? OR name = ?", (clean, clean))
    if row is None:
        raise LookupError(f"collection not found: {ref}")
    return row


def _resolve_collection_parent(ws: Workspace, parent_ref: str | None, *, self_id: str | None = None) -> str | None:
    if not parent_ref or not str(parent_ref).strip():
        return None
    parent = _get_collection_row(ws, str(parent_ref).strip())
    pid = parent["id"]
    if self_id:
        if pid == self_id:
            raise ValueError("collection cannot be its own parent")
        by_id, _, _ = _collection_tree_meta(ws)
        cur: str | None = pid
        seen: set[str] = set()
        while cur and cur in by_id and cur not in seen:
            if cur == self_id:
                raise ValueError("cannot move collection under one of its own sub-collections")
            seen.add(cur)
            cur = by_id[cur].get("parent_id")
    return pid


def _unique_collection_id(conn: Any, name: str) -> str:
    cid = short_id("col", name)
    while conn.execute("SELECT 1 FROM collections WHERE id = ?", (cid,)).fetchone() is not None:
        cid = short_id("col", f"{name}:{secrets.token_hex(4)}")
    return cid


def _propagate_collection_rename(tx: Any, old_name: str, new_name: str) -> None:
    """Propagate a collection rename into persisted scope_json, card touches_collections, and open proposals."""
    def _replace_list(vals: list[Any]) -> tuple[list[Any], bool]:
        changed = False
        out: list[Any] = []
        seen: set[Any] = set()
        for v in vals:
            nv = new_name if v == old_name else v
            if nv != v:
                changed = True
            if nv not in seen:
                seen.add(nv)
                out.append(nv)
            elif nv == new_name:
                changed = True
        return out, changed

    for tbl in _SCOPE_TABLES:
        for r in tx.conn.execute(f'SELECT id, scope_json FROM "{tbl}" WHERE scope_json IS NOT NULL AND scope_json != \'\'').fetchall():
            try:
                scope = json.loads(r["scope_json"] or "{}")
            except Exception:
                continue
            if isinstance(scope, dict) and isinstance(scope.get("collections"), list):
                updated_cols, changed = _replace_list(scope["collections"])
                if changed:
                    scope["collections"] = updated_cols
                    tx.update_row(tbl, {"id": r["id"]}, {"scope_json": dump_json(scope)})

    for r in tx.conn.execute(
        "SELECT id, card_json FROM sources WHERE card_json IS NOT NULL AND card_json != ''",
    ).fetchall():
        try:
            card = json.loads(r["card_json"] or "{}")
        except Exception:
            continue
        if isinstance(card, dict) and isinstance(card.get("touches_collections"), list):
            updated_tc, changed = _replace_list(card["touches_collections"])
            if changed:
                card["touches_collections"] = updated_tc
                tx.update_row("sources", {"id": r["id"]}, {"card_json": dump_json(card)})

    for r in tx.conn.execute(
        "SELECT id, target_type, after_json FROM proposals WHERE status = 'open' AND after_json IS NOT NULL AND after_json != ''",
    ).fetchall():
        try:
            after = json.loads(r["after_json"] or "{}")
        except Exception:
            continue
        if not isinstance(after, dict):
            continue
        changed = False
        if r["target_type"] == "collections":
            for key in ("add", "remove", "collections"):
                if isinstance(after.get(key), list):
                    updated_vals, did_change = _replace_list(after[key])
                    if did_change:
                        after[key] = updated_vals
                        changed = True
            if isinstance(after.get("reasons"), dict) and old_name in after["reasons"]:
                val = after["reasons"].pop(old_name)
                if new_name not in after["reasons"]:
                    after["reasons"][new_name] = val
                changed = True
        elif r["target_type"] == "card" and isinstance(after.get("touches_collections"), list):
            updated_tc, did_change = _replace_list(after["touches_collections"])
            if did_change:
                after["touches_collections"] = updated_tc
                changed = True
        if changed:
            tx.update_row("proposals", {"id": r["id"]}, {"after_json": dump_json(after)})


def upsert_collection(
    ws: Workspace,
    name: str,
    description: str = "",
    *,
    parent_id: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("editing collection descriptions is human-only")
    clean = " ".join(name.split())
    if not clean:
        raise ValueError("collection name cannot be empty")
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="collection", summary=f"collection {clean}") as tx:
        existing = _row(ws, "SELECT * FROM collections WHERE name = ?", (clean,))
        resolved_parent = _resolve_collection_parent(ws, parent_id, self_id=existing["id"] if existing else None)
        if existing:
            if parent_id is not None and resolved_parent != existing.get("parent_id"):
                raise ValueError(
                    f"collection {clean!r} already exists under a different parent; use update_collection to move it"
                )
            upd: dict[str, Any] = {"description": description.strip(), "updated_at": ts}
            row = tx.update_row("collections", {"id": existing["id"]}, upd)
        else:
            cid = _unique_collection_id(tx.conn, clean)
            row = tx.insert_row(
                "collections",
                {"id": cid, "parent_id": resolved_parent, "name": clean, "description": description.strip(), "updated_at": ts},
                {"id": cid},
            )
    return next((c for c in list_collections(ws) if c["id"] == row["id"]), row)


def update_collection(
    ws: Workspace,
    ref: str,
    *,
    name: str | None = None,
    description: str | None = None,
    parent_id: str | None = None,
    clear_parent: bool = False,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Rename, reparent, or update description of an existing collection (human-only)."""
    if actor != "human":
        raise AuthorityError("updating collections is human-only")
    with ws.db.transaction(actor="human", tool="collection_update", summary=f"update collection {ref}") as tx:
        col = _get_collection_row(ws, ref)
        old_name = col["name"]
        updates: dict[str, Any] = {"updated_at": now_iso()}
        new_name: str | None = None
        if name is not None:
            clean = " ".join(name.split())
            if not clean:
                raise ValueError("collection name cannot be empty")
            if tx.conn.execute("SELECT 1 FROM collections WHERE name = ? AND id != ?", (clean, col["id"])).fetchone():
                raise ValueError(f"collection name already exists: {clean}")
            updates["name"] = clean
            if clean != old_name:
                new_name = clean
        if description is not None:
            updates["description"] = description.strip()
        if clear_parent:
            updates["parent_id"] = None
        elif parent_id is not None:
            updates["parent_id"] = _resolve_collection_parent(ws, parent_id, self_id=col["id"])
        tx.update_row("collections", {"id": col["id"]}, updates)
        if new_name is not None:
            _propagate_collection_rename(tx, old_name, new_name)
    return next((c for c in list_collections(ws) if c["id"] == col["id"]), col)


def _propagate_collection_delete(tx: Any, col_name: str, col_id: str, ts: str) -> None:
    """Prune deleted collection references from scope_json, source cards, and open proposals.

    A scope's only restriction stays: the dead reference matches nothing, while an empty scope means the whole library.
    """
    dead = {col_name, col_id}

    def _strip_list(vals: list[Any]) -> tuple[list[Any], bool]:
        out = [v for v in vals if v not in dead]
        return out, len(out) != len(vals)

    for tbl in _SCOPE_TABLES:
        for r in tx.conn.execute(f'SELECT id, scope_json FROM "{tbl}" WHERE scope_json IS NOT NULL AND scope_json != \'\'').fetchall():
            try:
                scope = json.loads(r["scope_json"] or "{}")
            except Exception:
                continue
            if isinstance(scope, dict) and isinstance(scope.get("collections"), list):
                updated_cols, changed = _strip_list(scope["collections"])
                if changed and (updated_cols or any(scope.get(k) for k in _SCOPE_KEYS if k != "collections")):
                    scope["collections"] = updated_cols
                    tx.update_row(tbl, {"id": r["id"]}, {"scope_json": dump_json(scope)})

    for r in tx.conn.execute(
        "SELECT id, card_json FROM sources WHERE card_json IS NOT NULL AND card_json != ''",
    ).fetchall():
        try:
            card = json.loads(r["card_json"] or "{}")
        except Exception:
            continue
        if isinstance(card, dict) and isinstance(card.get("touches_collections"), list):
            updated_tc, changed = _strip_list(card["touches_collections"])
            if changed:
                card["touches_collections"] = updated_tc
                tx.update_row("sources", {"id": r["id"]}, {"card_json": dump_json(card)})

    for r in tx.conn.execute(
        "SELECT id, target_type, after_json FROM proposals WHERE status = 'open' AND after_json IS NOT NULL AND after_json != ''",
    ).fetchall():
        try:
            after = json.loads(r["after_json"] or "{}")
        except Exception:
            continue
        if not isinstance(after, dict):
            continue
        changed = False
        if r["target_type"] == "collections":
            for key in ("add", "remove", "collections"):
                if isinstance(after.get(key), list):
                    updated_vals, did_change = _strip_list(after[key])
                    if did_change:
                        after[key] = updated_vals
                        changed = True
            if isinstance(after.get("reasons"), dict):
                for dk in list(dead):
                    if dk in after["reasons"]:
                        after["reasons"].pop(dk, None)
                        changed = True
            if changed:
                has_remaining = any(
                    isinstance(after.get(k), list) and len(after[k]) > 0
                    for k in ("add", "remove", "collections")
                )
                upd: dict[str, Any] = {"after_json": dump_json(after)}
                if not has_remaining:
                    upd["status"] = "dismissed"
                    upd["resolved_at"] = ts
                tx.update_row("proposals", {"id": r["id"]}, upd)
        elif r["target_type"] == "card" and isinstance(after.get("touches_collections"), list):
            updated_tc, did_change = _strip_list(after["touches_collections"])
            if did_change:
                after["touches_collections"] = updated_tc
                tx.update_row("proposals", {"id": r["id"]}, {"after_json": dump_json(after)})


def delete_collection(ws: Workspace, ref: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete a collection, reparenting any direct sub-collections up to its parent (human-only)."""
    if actor != "human":
        raise AuthorityError("deleting collections is human-only")
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="collection_delete", summary=f"delete collection {ref}") as tx:
        col = _get_collection_row(ws, ref)
        new_parent = col.get("parent_id")
        child_rows = tx.conn.execute("SELECT id FROM collections WHERE parent_id = ?", (col["id"],)).fetchall()
        for ch in child_rows:
            tx.update_row("collections", {"id": ch["id"]}, {"parent_id": new_parent, "updated_at": ts})
        for sc in tx.conn.execute(
            "SELECT source_id FROM source_collections WHERE collection_id = ?",
            (col["id"],),
        ).fetchall():
            tx.delete_row("source_collections", {"source_id": sc["source_id"], "collection_id": col["id"]})
        for vz in tx.conn.execute(
            "SELECT id FROM visualizations WHERE collection_id = ?",
            (col["id"],),
        ).fetchall():
            tx.update_row("visualizations", {"id": vz["id"]}, {"collection_id": None})
        _propagate_collection_delete(tx, col["name"], col["id"], ts)
        tx.delete_row("collections", {"id": col["id"]})
    return {"deleted": True, "id": col["id"], "name": col["name"], "reparented_children": len(child_rows)}


def set_source_collections(
    ws: Workspace,
    source_ref: str,
    collection_refs: list[str],
    *,
    reasons: dict[str, str] | None = None,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """Replace the set of collections assigned to a non-manuscript source atomically."""
    src = get_source(ws, source_ref)
    require_non_manuscript(ws.db.conn, src["id"], what="collections")
    prov = new_provenance(actor, model)
    cleaned_refs = list(dict.fromkeys(" ".join(str(r or "").split()) for r in collection_refs if str(r or "").strip()))
    clean_reasons_in: dict[str, str] = {}
    if isinstance(reasons, dict):
        for k, v in reasons.items():
            ck = " ".join(str(k or "").split())
            if ck:
                cv = " ".join(str(v or "").split()).strip()[:500]
                if cv:
                    refuse_remote({"reason": cv}, where="set_source_collections")
                clean_reasons_in[ck] = cv

    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_collection", summary=f"set collections {src['slug']}") as tx:
        desired_ids: list[str] = []
        id_to_name: dict[str, str] = {}
        for cref in cleaned_refs:
            crow = tx.conn.execute("SELECT * FROM collections WHERE id = ? OR name = ?", (cref, cref)).fetchone()
            if crow is None:
                cid = _unique_collection_id(tx.conn, cref)
                crow = tx.insert_row("collections", {"id": cid, "name": cref, "description": "", "updated_at": prov.created_at}, {"id": cid})
            desired_ids.append(crow["id"])
            id_to_name[crow["id"]] = str(crow["name"])
        desired_set = set(desired_ids)

        existing_rows = [
            dict(r)
            for r in tx.conn.execute("SELECT * FROM source_collections WHERE source_id = ?", (src["id"],)).fetchall()
        ]
        existing_map = {r["collection_id"]: r for r in existing_rows}

        for cid, erow in existing_map.items():
            if cid not in desired_set:
                require_write_permission(erow, actor, entity=f"collection membership {src['slug']}:{cid}")
                tx.delete_row("source_collections", {"source_id": src["id"], "collection_id": cid})

        for cid in desired_ids:
            erow = existing_map.get(cid)
            cname = id_to_name.get(cid, "")
            has_reason_override = (cname in clean_reasons_in) or (cid in clean_reasons_in)
            reason_val = clean_reasons_in.get(cname, clean_reasons_in.get(cid, ""))
            if erow:
                if has_reason_override and reason_val != str(erow.get("reason") or ""):
                    require_write_permission(erow, actor, entity=f"collection membership {src['slug']}:{cid}")
                    tx.update_row(
                        "source_collections",
                        {"source_id": src["id"], "collection_id": cid},
                        {"reason": reason_val, "updated_at": prov.updated_at},
                    )
                    if actor == "human":
                        promote_record_to_human(tx, "source_collections", {"source_id": src["id"], "collection_id": cid}, ts=prov.updated_at)
                elif actor == "human" and erow["owner"] != "human":
                    promote_record_to_human(tx, "source_collections", {"source_id": src["id"], "collection_id": cid}, ts=prov.updated_at)
            else:
                tx.insert_row(
                    "source_collections",
                    {
                        "source_id": src["id"],
                        "collection_id": cid,
                        "reason": reason_val if has_reason_override else "",
                        "owner": prov.owner,
                        "origin_actor": prov.origin_actor,
                        "origin_model": prov.origin_model,
                        "created_at": prov.created_at,
                        "updated_at": prov.updated_at,
                        "approved_at": prov.approved_at,
                    },
                    {"source_id": src["id"], "collection_id": cid},
                )
    return get_source(ws, src["id"])


def _overlap_tokens(text: str) -> set[str]:
    return {
        w
        for w in re.findall(r"[a-z0-9]{3,}", grounding.fold(text))
        if w not in _SUGGEST_STOP
    }


_SHORT_STEM_SUFFIXES = frozenset({"s", "es", "ed", "er", "ers", "ing", "work", "mate", "mates"})


def _tokens_stem_match(col_tok: str, src_tok: str) -> bool:
    """Lightweight morphological/prefix match (e.g. team/teamwork, learn/learning, collaborate/collaboration)."""
    if col_tok == src_tok:
        return True
    shorter, longer = (col_tok, src_tok) if len(col_tok) <= len(src_tok) else (src_tok, col_tok)
    if len(shorter) < 4:
        return False
    if longer.startswith(shorter):
        if len(shorter) >= 5:
            return True
        return longer[len(shorter):] in _SHORT_STEM_SUFFIXES
    if len(shorter) >= 6:
        pref = 0
        for a, b in zip(shorter, longer):
            if a != b:
                break
            pref += 1
        if pref >= 6 and pref / len(shorter) >= 0.7:
            return True
    return False


def suggest_collections(ws: Workspace, source_ref: str, *, limit: int | None = 10) -> list[dict[str, Any]]:
    """Deterministically rank non-member collections by token & stem overlap with source title and abstract."""
    src = get_source(ws, source_ref)
    require_non_manuscript(ws.db.conn, src["id"], what="collections")
    abs_info = screening.get_source_abstract(ws, src["id"])
    abstract_text = str(abs_info.get("text") or "")
    src_tokens = _overlap_tokens(f"{src['title']} {abstract_text}")
    if not src_tokens:
        return []

    current = set(src["collections"])
    suggestions: list[dict[str, Any]] = []
    for col in list_collections(ws):
        if col["name"] in current:
            continue
        col_tokens = _overlap_tokens(f"{col['path']} {col['description']}")
        if not col_tokens:
            continue
        matched: list[str] = []
        weight = 0.0
        for ct in sorted(col_tokens):
            if ct in src_tokens:
                matched.append(ct)
                weight += 1.0
            elif any(_tokens_stem_match(ct, st) for st in src_tokens):
                matched.append(ct)
                weight += 0.75
        if not matched:
            continue
        score = round(weight / len(col_tokens), 4)
        reason = screening.pick_verbatim_reason_from_abstract(abstract_text, matched, max_sentences=2, max_chars=500)
        if not reason:
            reason = f"Title matches: {', '.join(matched[:6])}."
        suggestions.append({
            "id": col["id"],
            "name": col["name"],
            "path": col["path"],
            "description": col["description"],
            "score": score,
            "matched_terms": matched[:10],
            "reason": reason,
        })
    suggestions.sort(key=lambda x: (-x["score"], -len(x["matched_terms"]), x["name"]))
    return suggestions if limit is None else suggestions[:limit]


def add_to_collection(
    ws: Workspace,
    ref: str,
    collection_name: str,
    *,
    reason: str | None = None,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    clean = " ".join(str(collection_name or "").split())
    if not clean:
        raise ValueError("collection name cannot be empty")
    clean_reason = " ".join(str(reason).split()).strip()[:500] if reason is not None else None
    if clean_reason:
        refuse_remote({"reason": clean_reason}, where="add_to_collection")
    src = get_source(ws, ref)
    prov = new_provenance(actor, model)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_collection", summary=f"add {src['slug']} to {clean}") as tx:
        require_non_manuscript(tx.conn, src["id"], what="collections")
        crow = tx.conn.execute("SELECT * FROM collections WHERE name = ?", (clean,)).fetchone()
        col = dict(crow) if crow is not None else None
        if col is None:
            cid = _unique_collection_id(tx.conn, clean)
            col = tx.insert_row("collections", {"id": cid, "name": clean, "description": "", "updated_at": prov.created_at}, {"id": cid})
        existing = tx.fetch_one("source_collections", {"source_id": src["id"], "collection_id": col["id"]})
        if existing:
            if clean_reason is not None and clean_reason != str(existing.get("reason") or ""):
                require_write_permission(existing, actor, entity=f"collection membership {src['slug']}:{col['name']}")
                row = tx.update_row(
                    "source_collections",
                    {"source_id": src["id"], "collection_id": col["id"]},
                    {"reason": clean_reason, "updated_at": prov.updated_at},
                )
                if actor == "human":
                    return promote_record_to_human(tx, "source_collections", {"source_id": src["id"], "collection_id": col["id"]}, ts=prov.updated_at)
                return row
            if actor == "human" and existing["owner"] != "human":
                return promote_record_to_human(tx, "source_collections", {"source_id": src["id"], "collection_id": col["id"]}, ts=prov.updated_at)
            return existing
        return tx.insert_row(
            "source_collections",
            {
                "source_id": src["id"],
                "collection_id": col["id"],
                "reason": clean_reason or "",
                "owner": prov.owner,
                "origin_actor": prov.origin_actor,
                "origin_model": prov.origin_model,
                "created_at": prov.created_at,
                "updated_at": prov.updated_at,
                "approved_at": prov.approved_at,
            },
            {"source_id": src["id"], "collection_id": col["id"]},
        )


def set_collection_source_reason(
    ws: Workspace,
    collection_ref: str,
    source_ref: str,
    reason: str,
    *,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Update the persisted relevance explanation for a direct collection membership (human-only)."""
    if actor != "human":
        raise AuthorityError("editing collection relevance reasons is human-only")
    col = _get_collection_row(ws, collection_ref)
    src = get_source(ws, source_ref)
    require_non_manuscript(ws.db.conn, src["id"], what="collections")
    clean_reason = " ".join(str(reason or "").split()).strip()[:500]
    if clean_reason:
        refuse_remote({"reason": clean_reason}, where="set_collection_source_reason")
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="paper_collection", summary=f"collection reason {src['slug']}:{col['name']}") as tx:
        existing = tx.fetch_one("source_collections", {"source_id": src["id"], "collection_id": col["id"]})
        if existing is None:
            raise LookupError(f"source {src['slug']} is not directly assigned to collection {col['name']}")
        tx.update_row(
            "source_collections",
            {"source_id": src["id"], "collection_id": col["id"]},
            {"reason": clean_reason, "updated_at": ts},
        )
        return promote_record_to_human(tx, "source_collections", {"source_id": src["id"], "collection_id": col["id"]}, ts=ts)


def remove_from_collection(ws: Workspace, ref: str, collection_name: str, *, actor: Actor = "human", session_id: str | None = None) -> None:
    src = get_source(ws, ref)
    clean = " ".join(str(collection_name or "").split())
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_collection") as tx:
        crow = tx.conn.execute("SELECT * FROM collections WHERE name = ?", (clean,)).fetchone()
        if not crow:
            return
        existing = tx.fetch_one("source_collections", {"source_id": src["id"], "collection_id": crow["id"]})
        if not existing:
            return
        require_write_permission(existing, actor, entity=f"collection membership {src['slug']}:{crow['name']}")
        tx.delete_row("source_collections", {"source_id": src["id"], "collection_id": crow["id"]})


def list_studies(ws: Workspace) -> list[dict[str, Any]]:
    rows = ws.db.conn.execute(
        """SELECT st.*, COUNT(s.id) AS source_count
           FROM studies st
           LEFT JOIN sources s ON s.study_id = st.id AND s.kind != 'manuscript'
           GROUP BY st.id
           ORDER BY st.name"""
    ).fetchall()
    return [
        {**dict(r), "profile": json.loads(r["profile_json"] or "{}"), "source_count": int(r["source_count"] or 0)}
        for r in rows
    ]


def set_study_profile(ws: Workspace, study_name: str, profile: dict[str, str], *, actor: Actor = "human") -> dict[str, Any]:
    """Replace the profile of a study, by id or name; a new name creates the study. Blank fields are left out."""
    if actor != "human":
        raise AuthorityError("study profiles are human-only")
    clean = " ".join(str(study_name or "").split())
    if not clean:
        raise ValueError("study name cannot be empty")
    bad = set(profile) - set(PROFILE_FIELDS)
    if bad:
        raise ValueError(f"unknown study profile fields: {sorted(bad)}")
    profile = {k: v.strip() for k, v in profile.items() if v.strip()}
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="study_profile", summary=f"study {clean}") as tx:
        existing = tx.conn.execute("SELECT * FROM studies WHERE id = ? OR name = ?", (clean, clean)).fetchone()
        if existing:
            return tx.update_row("studies", {"id": existing["id"]}, {"profile_json": dump_json(profile), "updated_at": ts})
        sid = short_id("st", clean)
        return tx.insert_row("studies", {"id": sid, "name": clean, "profile_json": dump_json(profile), "updated_at": ts}, {"id": sid})


_HYPHEN_SPACE_RE = re.compile(r"(?<=[A-Za-z])-\s+(?=[A-Za-z])")
_MIN_AGENT_ANN_CHARS = 8
_MIN_AGENT_ANN_WORDS = 2


def _split_raw_md_pages(raw_md: str) -> list[tuple[int, str]]:
    """Split raw.md into [(page_no, text)] using <!-- page N --> markers."""
    pages: list[tuple[int, str]] = []
    cur_pg = 1
    buf: list[str] = []
    saw_marker = False
    for line in raw_md.splitlines():
        m = grounding.PAGE.match(line.strip())
        if m and "<!-- page " in line:
            if saw_marker or any(x.strip() for x in buf):
                pages.append((cur_pg, "\n".join(buf)))
            cur_pg = int(m.group(1))
            buf = []
            saw_marker = True
        else:
            buf.append(line)
    if saw_marker or any(x.strip() for x in buf):
        pages.append((cur_pg, "\n".join(buf)))
    return pages


def read_source_pages(
    ws: Workspace,
    src: dict[str, Any],
    pages: list[int],
    *,
    include_full_text_if_unpaginated: bool = False,
) -> list[dict[str, Any]]:
    """Extract clean page texts from raw.md (or source_blocks fallback) for requested 1-based PDF pages.

    For unpaginated text/transcript sources (pages == 0), returns a single page=0 entry when
    `include_full_text_if_unpaginated=True`.
    """
    total_pages = int(src.get("pages") or 0)
    raw_path = safe_child(ws.source_dir(src["id"], src["kind"]), "raw.md")
    raw_md = raw_path.read_text(encoding="utf-8", errors="replace") if raw_path.is_file() else ""
    if total_pages <= 0:
        if not include_full_text_if_unpaginated:
            return []
        txt = raw_md.strip()
        if not txt:
            rows = ws.db.conn.execute(
                "SELECT text FROM source_blocks WHERE source_id = ? ORDER BY rowid ASC",
                (src["id"],),
            ).fetchall()
            txt = "\n\n".join(str(r["text"] or "").strip() for r in rows if str(r["text"] or "").strip())
        if not txt:
            return []
        return [{"page": 0, "label": "Full text", "text": txt}]

    want = sorted({int(p) for p in pages if isinstance(p, int) and not isinstance(p, bool) and 1 <= p <= total_pages})
    if not want:
        return []
    page_map: dict[int, str] = {}
    if raw_md:
        for pg_no, pg_txt in _split_raw_md_pages(raw_md):
            if pg_no not in page_map:
                page_map[pg_no] = pg_txt.strip()
            elif pg_txt.strip():
                page_map[pg_no] = f"{page_map[pg_no]}\n\n{pg_txt.strip()}".strip()
    page_labels = src.get("page_labels") if isinstance(src.get("page_labels"), list) else None
    out: list[dict[str, Any]] = []
    for pg in want:
        txt = page_map.get(pg, "")
        if not txt:
            rows = ws.db.conn.execute(
                "SELECT text FROM source_blocks WHERE source_id = ? AND page = ? ORDER BY rowid ASC",
                (src["id"], pg),
            ).fetchall()
            txt = "\n\n".join(str(r["text"] or "").strip() for r in rows if str(r["text"] or "").strip())
        out.append({
            "page": pg,
            "label": format_page_ref(pg, page_labels) or f"p. {pg}",
            "text": txt,
        })
    return out


def _match_dehyphenated_ann(text: str, folded_haystacks: list[str]) -> str | None:
    if not _HYPHEN_SPACE_RE.search(text):
        return None
    for repl in ("", "-"):
        cand = _HYPHEN_SPACE_RE.sub(repl, text)
        nf = grounding.fold(cand, lines=False)
        if nf and any(grounding.find(h, nf) >= 0 for h in folded_haystacks):
            return cand
    return None


def _locate_annotation_passage(
    ws: Workspace,
    src: dict[str, Any],
    text: str,
    page: int | None,
) -> dict[str, Any]:
    """Verify verbatim passage for an AI annotation and resolve page, block_id, section, and PDF rects."""
    if "<!--" in text or "-->" in text:
        raise ValueError("annotation text cannot contain HTML comment markers")
    total_pages = int(src.get("pages") or 0)
    line_mode = src.get("kind") == "transcript" or total_pages <= 0
    needle = grounding.fold(text, lines=line_mode)
    if not needle or not any(ch.isalnum() for ch in needle):
        raise ValueError("annotation text has no verifiable content")

    mdir = ws.source_dir(src["id"], src["kind"])
    raw_path = safe_child(mdir, "raw.md")
    raw_md = raw_path.read_text(encoding="utf-8") if raw_path.is_file() else ""
    table_texts: list[tuple[str, str]] = []
    tables_dir = safe_child(mdir, "tables")
    if tables_dir.is_dir() and not tables_dir.is_symlink():
        for tf in sorted(tables_dir.glob("*.md")):
            tf_safe = safe_child(mdir, Path("tables") / tf.name)
            if tf_safe.is_file():
                table_texts.append((str(Path("tables") / tf.name), tf_safe.read_text(encoding="utf-8")))
    fig_rows = [
        dict(r)
        for r in ws.db.conn.execute(
            "SELECT page, caption, table_md_path FROM source_figures WHERE source_id = ?",
            (src["id"],),
        ).fetchall()
    ]
    block_rows = [
        dict(r)
        for r in ws.db.conn.execute(
            "SELECT block_id, page, line_start, line_end, section, text FROM source_blocks WHERE source_id = ? ORDER BY COALESCE(line_start, page, 0), rowid",
            (src["id"],),
        ).fetchall()
    ]

    haystacks: list[str] = []
    if raw_md:
        haystacks.append(raw_md)
    haystacks.extend(ttxt for _, ttxt in table_texts)
    haystacks.extend(str(f.get("caption") or "") for f in fig_rows if f.get("caption"))
    haystacks.extend(str(b.get("text") or "") for b in block_rows if b.get("text"))
    if not haystacks:
        raise ValueError(f"source {src['slug']} has no extracted text to verify verbatim passages against")
    folded_hays = [grounding.fold(h, lines=line_mode) for h in haystacks]
    matched_text = text
    if not any(grounding.find(fh, needle) >= 0 for fh in folded_hays):
        if not line_mode:
            dehyph = _match_dehyphenated_ann(text, folded_hays)
            if dehyph is not None:
                matched_text = dehyph
                needle = grounding.fold(matched_text, lines=False)
            else:
                raise ValueError(f"passage not found verbatim in source {src['slug']}")
        else:
            raise ValueError(f"passage not found verbatim in source {src['slug']}")

    in_table = any(grounding.find(grounding.fold(ttxt, lines=line_mode), needle) >= 0 for _, ttxt in table_texts)
    matched_blocks = [
        b for b in block_rows
        if grounding.find(grounding.fold(b["text"] or "", lines=line_mode), needle) >= 0
    ]

    words = re.findall(r"[^\W_]+", matched_text)
    if (len(matched_text) < _MIN_AGENT_ANN_CHARS or len(words) < _MIN_AGENT_ANN_WORDS) and not in_table:
        whole_block = bool(
            matched_blocks and grounding.fold(matched_blocks[0]["text"] or "", lines=line_mode) == needle
        )
        if not whole_block:
            raise ValueError(
                f"annotation passage is too short (minimum {_MIN_AGENT_ANN_WORDS} words and {_MIN_AGENT_ANN_CHARS} characters)"
            )

    if line_mode:
        chosen = matched_blocks[0] if matched_blocks else None
        resolved_block_id = chosen["block_id"] if chosen else None
        resolved_section = ""
        if chosen and chosen["line_start"] is not None:
            ls = int(chosen["line_start"])
            le = int(chosen["line_end"] if chosen["line_end"] is not None else ls)
            resolved_section = f"l.{ls}" if le == ls else f"l.{ls}-{le}"
        elif chosen and chosen.get("section"):
            resolved_section = str(chosen["section"])
        return {"text": matched_text, "page": None, "rects": [], "block_id": resolved_block_id, "section": resolved_section}

    matched_pages: list[int] = []
    if raw_md:
        raw_pages = _split_raw_md_pages(raw_md)
        folded_pages = [(pg_no, grounding.fold(ptxt, lines=False)) for pg_no, ptxt in raw_pages]
        for pg_no, fpg in folded_pages:
            if grounding.find(fpg, needle) >= 0:
                matched_pages.append(pg_no)
        if not matched_pages and len(folded_pages) >= 2:
            for (p1, f1), (_, f2) in zip(folded_pages, folded_pages[1:]):
                if grounding.find(f"{f1} {f2}", needle) >= 0:
                    matched_pages.append(p1)
    if not matched_pages and matched_blocks:
        for b in matched_blocks:
            if b["page"] is not None and int(b["page"]) not in matched_pages:
                matched_pages.append(int(b["page"]))
    if not matched_pages:
        for f in fig_rows:
            if f.get("page") and f.get("caption") and grounding.find(grounding.fold(f["caption"]), needle) >= 0:
                if int(f["page"]) not in matched_pages:
                    matched_pages.append(int(f["page"]))
            elif f.get("page") and f.get("table_md_path"):
                for rel_t, ttxt in table_texts:
                    if rel_t == f["table_md_path"] and grounding.find(grounding.fold(ttxt), needle) >= 0:
                        if int(f["page"]) not in matched_pages:
                            matched_pages.append(int(f["page"]))

    if matched_pages:
        resolved_page = page if (page is not None and page in matched_pages) else matched_pages[0]
    else:
        resolved_page = page if (page is not None and 1 <= page <= total_pages) else None

    rects: list[list[float]] = []
    pdf_path = safe_child(mdir, "source.pdf")
    if pdf_path.is_file() and resolved_page:
        try:
            rects = [list(r) for r in anchor.page_rects(pdf_path, resolved_page, matched_text)]
        except Exception:
            rects = []
        if not rects and len(matched_pages) > 1 and page is None:
            for alt_pg in matched_pages[1:]:
                try:
                    alt_rects = [list(r) for r in anchor.page_rects(pdf_path, alt_pg, matched_text)]
                except Exception:
                    alt_rects = []
                if alt_rects:
                    resolved_page = alt_pg
                    rects = alt_rects
                    break

    chosen = next((b for b in matched_blocks if b["page"] == resolved_page), matched_blocks[0] if matched_blocks else None)
    return {
        "text": matched_text,
        "page": resolved_page,
        "rects": rects,
        "block_id": chosen["block_id"] if chosen else None,
        "section": str(chosen.get("section") or "") if chosen else "",
    }


def add_annotation(
    ws: Workspace,
    ref: str,
    *,
    page: int | None,
    rects: list[list[float]],
    text: str,
    color: str = "yellow",
    note: str = "",
    block_id: str | None = None,
    section: str = "",
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    if color not in _ANNOTATION_COLORS:
        raise ValueError(f"invalid annotation color {color!r}; expected one of {sorted(_ANNOTATION_COLORS)}")
    src = get_source(ws, ref)
    clean_text = str(text or "").strip()
    clean_note = str(note or "").strip()
    if actor == "agent":
        refuse_remote(clean_text, where="annotate.text")
        refuse_remote(clean_note, where="annotate.note")
        loc = _locate_annotation_passage(ws, src, clean_text, page)
        clean_text = loc["text"]
        page = loc["page"]
        rects = loc["rects"]
        block_id = loc["block_id"]
        section = loc["section"]
    elif actor == "human" and not rects and clean_text and int(src.get("pages") or 0) > 0:
        resolved_rects: list[list[float]] = []
        try:
            loc = _locate_annotation_passage(ws, src, clean_text, page)
            resolved_rects = loc["rects"]
            if page is None and loc["page"] is not None:
                page = loc["page"]
            if block_id is None and loc["block_id"] is not None:
                block_id = loc["block_id"]
            if not section and loc["section"]:
                section = loc["section"]
        except Exception:
            resolved_rects = []
        if not resolved_rects and page is not None and 1 <= page <= int(src.get("pages") or 0):
            pdf_path = safe_child(ws.source_dir(src["id"], src["kind"]), "source.pdf")
            if pdf_path.is_file():
                try:
                    resolved_rects = [list(r) for r in anchor.page_rects(pdf_path, page, clean_text)]
                except Exception:
                    resolved_rects = []
        rects = resolved_rects
    ts = now_iso()
    prov = new_provenance(actor, model=model, ts=ts)
    aid = short_id("ann", {"source_id": src["id"], "page": page, "text": clean_text, "ts": ts, "r": secrets.token_hex(3)})
    with ws.db.transaction(actor=actor, session_id=session_id, tool="annotate", summary=f"highlight {src['slug']}") as tx:
        row = tx.insert_row(
            "annotations",
            {
                "id": aid,
                "source_id": src["id"],
                "page": page,
                "rects_json": dump_json(rects),
                "text": clean_text if actor == "agent" else text,
                "color": color,
                "note": clean_note if actor == "agent" else note,
                "block_id": block_id,
                "section": section,
                "owner": prov.owner,
                "origin_actor": prov.origin_actor,
                "origin_model": prov.origin_model,
                "approved_at": prov.approved_at,
                "created_at": ts,
                "updated_at": ts,
            },
            {"id": aid},
        )
    return {**row, "rects": json.loads(row["rects_json"] or "[]")}


def update_annotation(
    ws: Workspace,
    ann_id: str,
    *,
    color: str | None = None,
    note: str | None = None,
    actor: Actor = "human",
    session_id: str | None = None,
) -> dict[str, Any]:
    """Update color or note of an annotation (human edits promote AI annotations to human; agents never touch human ones)."""
    if color is not None and color not in _ANNOTATION_COLORS:
        raise ValueError(f"invalid annotation color {color!r}; expected one of {sorted(_ANNOTATION_COLORS)}")
    if note is not None and actor == "agent":
        refuse_remote(note, where="annotate.note")
    ts = now_iso()
    with ws.db.transaction(actor=actor, session_id=session_id, tool="annotate_update", summary=f"update highlight {ann_id}") as tx:
        existing = tx.fetch_one("annotations", {"id": ann_id})
        if existing is None:
            raise LookupError(f"annotation not found: {ann_id}")
        require_write_permission(existing, actor, entity=f"annotation {ann_id}")
        updates: dict[str, Any] = {"updated_at": ts}
        if color is not None:
            updates["color"] = color
        if note is not None:
            updates["note"] = note
        if actor == "human":
            updates["owner"] = "human"
            updates["approved_at"] = existing["approved_at"] or ts
        row = tx.update_row("annotations", {"id": ann_id}, updates)
    return {**row, "rects": json.loads(row["rects_json"] or "[]")}


def approve_annotation(ws: Workspace, ann_id: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Promote an AI-created annotation to human ownership while preserving origin provenance."""
    if actor != "human":
        raise AuthorityError("approving highlights/annotations is human-only")
    existing = _row(ws, "SELECT * FROM annotations WHERE id = ?", (ann_id,))
    if existing is None:
        raise LookupError(f"annotation not found: {ann_id}")
    with ws.db.transaction(actor="human", tool="annotate_approve", summary=f"approve highlight {ann_id}") as tx:
        row = promote_record_to_human(tx, "annotations", {"id": ann_id})
    return {**row, "rects": json.loads(row["rects_json"] or "[]")}


def delete_annotation(ws: Workspace, ann_id: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete a highlight/annotation (human-only)."""
    if actor != "human":
        raise AuthorityError("deleting highlights/annotations is human-only")
    existing = _row(ws, "SELECT * FROM annotations WHERE id = ?", (ann_id,))
    if existing is None:
        raise LookupError(f"annotation not found: {ann_id}")
    with ws.db.transaction(actor="human", tool="annotate_delete", summary=f"delete highlight {ann_id}") as tx:
        tx.delete_row("annotations", {"id": ann_id})
    return {"deleted": True, "id": ann_id}


def list_all_annotations(ws: Workspace) -> list[dict[str, Any]]:
    """List all highlights across the workspace joined with source slug, title, and kind."""
    rows = ws.db.conn.execute(
        """SELECT a.*, s.slug AS source_slug, s.title AS source_title, s.kind AS source_kind
           FROM annotations a
           JOIN sources s ON s.id = a.source_id
           WHERE s.kind != 'manuscript'
           ORDER BY a.created_at DESC"""
    ).fetchall()
    return [
        {
            **dict(r),
            "rects": json.loads(r["rects_json"] or "[]"),
            "slug": r["source_slug"],
            "title": r["source_title"],
            "kind": r["source_kind"],
        }
        for r in rows
    ]


def add_work(ws: Workspace, *, reference_text: str, title: str = "", authors: list[str] | None = None, year: int | None = None, doi: str = "", matched_source_id: str | None = None, actor: Actor = "human", session_id: str | None = None) -> dict[str, Any]:
    slug = slugify(f"{(authors or ['work'])[0]}-{year or ''}-{title or reference_text[:40]}")
    wid = short_id("wk", {"ref": reference_text.strip(), "doi": doi.strip()})
    if matched_source_id:
        require_non_manuscript(ws.db.conn, matched_source_id, what="cited works")
    with ws.db.transaction(actor=actor, session_id=session_id, tool="work_add", summary=f"work {slug}") as tx:
        existing = tx.fetch_one("works", {"id": wid})
        if existing:
            return existing
        base_slug, n = slug, 2
        while tx.conn.execute("SELECT 1 FROM works WHERE slug = ?", (slug,)).fetchone():
            slug = f"{base_slug}-{n}"
            n += 1
        return tx.insert_row(
            "works",
            {"id": wid, "slug": slug, "title": title.strip(), "authors_json": dump_json(authors or []), "year": year, "doi": doi.strip(), "reference_text": reference_text.strip(), "matched_source_id": matched_source_id, "cited_in_json": "[]", "notes_md": ""},
            {"id": wid},
        )


def set_figure_description(ws: Workspace, ref: str, fig_id: str, description: str, *, model: str | None = None, actor: Actor = "agent", session_id: str | None = None) -> dict[str, Any]:
    src = get_source(ws, ref)
    require_non_manuscript(ws.db.conn, src["id"], what="figure description")
    with ws.db.transaction(actor=actor, session_id=session_id, tool="describe", summary=f"describe {src['slug']}:{fig_id}") as tx:
        return tx.update_row(
            "source_figures",
            {"source_id": src["id"], "fig_id": fig_id},
            {"ai_description": description.strip(), "description_model": model or None},
        )


def set_summary(ws: Workspace, ref: str, focus: str, summary: str, *, actor: Actor = "human", model: str | None = None, session_id: str | None = None) -> dict[str, Any]:
    src = get_source(ws, ref)
    fslug = slugify(focus)
    prov = new_provenance(actor, model)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_summary_set", summary=f"summary {src['slug']}:{fslug}") as tx:
        require_non_manuscript(tx.conn, src["id"], what="targeted summary")
        existing = tx.fetch_one("source_summaries", {"source_id": src["id"], "focus_slug": fslug})
        if existing:
            require_write_permission(existing, actor, entity=f"summary {src['slug']}:{fslug}")
            return tx.update_row("source_summaries", {"source_id": src["id"], "focus_slug": fslug}, {"focus": focus.strip(), "summary": summary.strip(), "owner": prov.owner, "updated_at": prov.updated_at, "approved_at": prov.approved_at if actor == "human" else existing["approved_at"]})
        return tx.insert_row(
            "source_summaries",
            {"source_id": src["id"], "focus_slug": fslug, "focus": focus.strip(), "summary": summary.strip(), "owner": prov.owner, "origin_actor": prov.origin_actor, "origin_model": prov.origin_model, "created_at": prov.created_at, "updated_at": prov.updated_at, "approved_at": prov.approved_at},
            {"source_id": src["id"], "focus_slug": fslug},
        )


def add_paper_rq(ws: Workspace, ref: str, question: str, *, quote_id: str | None = None, actor: Actor = "human", model: str | None = None, session_id: str | None = None) -> dict[str, Any]:
    clean_q = question.strip()
    if not clean_q:
        raise ValueError("paper question must not be empty")
    src = get_source(ws, ref)
    pq_id = short_id("pq", {"source_id": src["id"], "question": clean_q.lower()}, length=6)
    prov = new_provenance(actor, model)
    sig = canonical_digest({"question": clean_q, "quote_id": quote_id})
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_rq_add", summary=f"paper-rq {src['slug']}") as tx:
        require_non_manuscript(tx.conn, src["id"], what="paper RQs")
        _require_source_quote(tx, src["id"], quote_id)
        existing = tx.fetch_one("source_paper_rqs", {"id": pq_id})
        if existing:
            require_write_permission(existing, actor, entity=f"paper RQ {pq_id}")
            eff_quote_id = quote_id if quote_id is not None else existing["quote_id"]
            eff_sig = canonical_digest({"question": clean_q, "quote_id": eff_quote_id})
            row = tx.update_row("source_paper_rqs", {"id": pq_id}, {"question": clean_q, "quote_id": eff_quote_id, "owner": prov.owner, "updated_at": prov.updated_at})
            if actor == "human":
                clear_note = "" if existing["check_state"] == "rejected" else None
                row = promote_record_to_human(tx, "source_paper_rqs", {"id": pq_id}, check_sig=eff_sig, check_note=clear_note, cascade_quote_ids=(eff_quote_id,) if eff_quote_id else (), ts=prov.updated_at)
            return row
        row = tx.insert_row(
            "source_paper_rqs",
            {"id": pq_id, "source_id": src["id"], "question": clean_q, "quote_id": quote_id, "owner": prov.owner, "origin_actor": prov.origin_actor, "origin_model": prov.origin_model, "created_at": prov.created_at, "updated_at": prov.updated_at, "approved_at": prov.approved_at, "check_state": "checked" if actor == "human" else "unchecked", "check_sig": sig if actor == "human" else None},
            {"id": pq_id},
        )
        if actor == "human" and quote_id:
            promote_record_to_human(tx, "source_paper_rqs", {"id": pq_id}, check_sig=sig, cascade_quote_ids=(quote_id,), ts=prov.updated_at)
        return row


def check_paper_rq(ws: Workspace, ref: str, paper_rq_id: str, verdict: str, *, note: str = "", actor: Actor = "human") -> dict[str, Any]:
    """Human accept/reject on one of a paper's own questions/aims; accept promotes owner='human' & cascades to its quote."""
    if actor != "human":
        raise AuthorityError("checking paper questions is human-only")
    if verdict not in ("accept", "reject"):
        raise ValueError("verdict must be accept or reject")
    if verdict == "reject" and not note.strip():
        raise ValueError("rejecting a paper question requires a non-empty note")
    src = get_source(ws, ref)
    with ws.db.transaction(actor="human", tool="paper_rq_check", summary=f"{verdict} {paper_rq_id}") as tx:
        row = tx.fetch_one("source_paper_rqs", {"id": paper_rq_id})
        if row is None or row["source_id"] != src["id"]:
            raise LookupError(f"paper question not found: {src['slug']}:{paper_rq_id}")
        sig = canonical_digest({"question": row["question"], "quote_id": row["quote_id"]})
        if verdict == "accept":
            return promote_record_to_human(
                tx,
                "source_paper_rqs",
                {"id": paper_rq_id},
                check_sig=sig,
                check_note=note.strip(),
                cascade_quote_ids=(row["quote_id"],) if row["quote_id"] else (),
            )
        return tx.update_row("source_paper_rqs", {"id": paper_rq_id}, {"check_state": "rejected", "check_sig": sig, "check_note": note.strip(), "updated_at": now_iso()})


def _coverage_sig(source_id: str, rq_id: str, coverage: str, note: str, quote_ids: list[str]) -> str:
    return canonical_digest({"source_id": source_id, "rq_id": rq_id, "coverage": coverage, "note": note, **({"quotes": quote_ids} if quote_ids else {})})


def check_rq_coverage(ws: Workspace, ref: str, rq_id: str, verdict: str, *, note: str = "", actor: Actor = "human") -> dict[str, Any]:
    """Human accept/reject on whether a source addresses a question; a rejected record counts as not read."""
    if actor != "human":
        raise AuthorityError("checking question coverage is human-only")
    if verdict not in ("accept", "reject"):
        raise ValueError("verdict must be accept or reject")
    if verdict == "reject" and not note.strip():
        raise ValueError("rejecting question coverage requires a non-empty note")
    src = get_source(ws, ref)
    pk = {"source_id": src["id"], "rq_id": rq_id}
    with ws.db.transaction(actor="human", tool="rq_coverage_check", summary=f"{verdict} rq-cov {src['slug']}:{rq_id}") as tx:
        row = tx.fetch_one("source_rq_coverage", pk)
        if row is None:
            raise LookupError(f"no coverage recorded: {src['slug']}:{rq_id}")
        qids = json.loads(row["quote_ids_json"])
        sig = _coverage_sig(src["id"], rq_id, row["coverage"], row["note"], qids)
        if verdict == "accept":
            return promote_record_to_human(tx, "source_rq_coverage", pk, check_sig=sig, check_note=note.strip(), cascade_quote_ids=qids)
        return tx.update_row("source_rq_coverage", pk, {"check_state": "rejected", "check_sig": sig, "check_note": note.strip(), "updated_at": now_iso()})


def set_rq_coverage(ws: Workspace, ref: str, rq_id: str, coverage: str, *, note: str = "", quote_ids: list[str] | None = None, actor: Actor = "human", model: str | None = None, session_id: str | None = None) -> dict[str, Any]:
    src = get_source(ws, ref)
    if coverage not in ("addressed", "not_addressed"):
        raise ValueError("coverage must be addressed or not_addressed")
    prov = new_provenance(actor, model)
    clean_note = note.strip()
    qids = list(dict.fromkeys(quote_ids or []))
    if qids and coverage != "addressed":
        raise ValueError("passages need coverage='addressed'")
    for qid in qids:
        if ws.db.conn.execute("SELECT 1 FROM quotes WHERE id = ? AND source_id = ?", (qid, src["id"])).fetchone() is None:
            raise ValueError(f"quote {qid} is not from {src['slug']}")
    sig = _coverage_sig(src["id"], rq_id, coverage, clean_note, qids)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_rq_coverage", summary=f"rq-cov {src['slug']}:{rq_id}") as tx:
        require_non_manuscript(tx.conn, src["id"], what="RQ coverage")
        existing = tx.fetch_one("source_rq_coverage", {"source_id": src["id"], "rq_id": rq_id})
        if existing:
            require_write_permission(existing, actor, entity=f"RQ coverage {src['slug']}:{rq_id}")
            return tx.update_row(
                "source_rq_coverage",
                {"source_id": src["id"], "rq_id": rq_id},
                {
                    "coverage": coverage,
                    "note": clean_note,
                    "quote_ids_json": dump_json(qids),
                    "owner": prov.owner,
                    "updated_at": prov.updated_at,
                    "approved_at": prov.approved_at if actor == "human" else existing["approved_at"],
                    "check_state": "checked" if actor == "human" else "unchecked",
                    "check_sig": sig if actor == "human" else None,
                },
            )
        return tx.insert_row(
            "source_rq_coverage",
            {
                "source_id": src["id"],
                "rq_id": rq_id,
                "coverage": coverage,
                "note": clean_note,
                "quote_ids_json": dump_json(qids),
                "owner": prov.owner,
                "origin_actor": prov.origin_actor,
                "origin_model": prov.origin_model,
                "created_at": prov.created_at,
                "updated_at": prov.updated_at,
                "approved_at": prov.approved_at,
                "check_state": "checked" if actor == "human" else "unchecked",
                "check_sig": sig if actor == "human" else None,
            },
            {"source_id": src["id"], "rq_id": rq_id},
        )


def _collect_descendant_sources(conn: Any, root_id: str) -> list[dict[str, Any]]:
    """Breadth-first traverse all descendant sources attached via parent_source_id (cycle-safe)."""
    out: list[dict[str, Any]] = []
    seen: set[str] = {root_id}
    queue: list[str] = [root_id]
    while queue:
        cur_id = queue.pop(0)
        rows = conn.execute(
            "SELECT id, slug, title, kind, resource_kind FROM sources WHERE parent_source_id = ? ORDER BY slug, id",
            (cur_id,),
        ).fetchall()
        for r in rows:
            cid = r["id"]
            if cid not in seen:
                seen.add(cid)
                out.append(dict(r))
                queue.append(cid)
    return out


def delete_source_plan(ws: Workspace, ref: str) -> dict[str, Any]:
    """Preview impact of removing a source and its child attachments, marking human-owned items (`owner == 'human'`)."""
    src = get_source(ws, ref)
    sid = src["id"]
    attachments = _collect_descendant_sources(ws.db.conn, sid)
    owned_ids = [sid, *(a["id"] for a in attachments)]
    ph_owned = ", ".join("?" for _ in owned_ids)
    direct_items = [
        dict(r)
        for r in ws.db.conn.execute(
            f"SELECT id, kind, statement, owner, check_state FROM items WHERE source_id IN ({ph_owned}) ORDER BY created_at",
            owned_ids,
        ).fetchall()
    ]
    for it in direct_items:
        it["pre_ticked"] = it["owner"] != "human"
        other_cnt = int(
            ws.db.conn.execute(
                f"""SELECT COUNT(DISTINCT q.source_id)
                   FROM item_quotes iq
                   JOIN quotes q ON q.id = iq.quote_id
                   WHERE iq.item_id = ? AND q.source_id NOT IN ({ph_owned})""",
                [it["id"], *owned_ids],
            ).fetchone()[0]
        )
        it["other_sources_count"] = other_cnt
    human_count = sum(1 for it in direct_items if it["owner"] == "human")
    quotes_count = int(ws.db.conn.execute(f"SELECT COUNT(*) FROM quotes WHERE source_id IN ({ph_owned})", owned_ids).fetchone()[0])
    annotations_count = int(ws.db.conn.execute(f"SELECT COUNT(*) FROM annotations WHERE source_id IN ({ph_owned})", owned_ids).fetchone()[0])
    chats_count = int(ws.db.conn.execute(f"SELECT COUNT(*) FROM chats WHERE source_id IN ({ph_owned})", owned_ids).fetchone()[0])
    code_assignments_count = int(
        ws.db.conn.execute(
            f"""SELECT COUNT(*)
               FROM code_assignments ca
               JOIN quotes q ON q.id = ca.quote_id
               WHERE q.source_id IN ({ph_owned})""",
            owned_ids,
        ).fetchone()[0]
    )
    evaluations_count = int(
        ws.db.conn.execute(
            f"SELECT COUNT(*) FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id IN ({ph_owned})",
            owned_ids,
        ).fetchone()[0]
    )
    direct_id_set = {it["id"] for it in direct_items}
    affected_by_id: dict[str, dict[str, Any]] = {}
    # Cross-source / synthesized claims directly citing quotes from this source
    for r in ws.db.conn.execute(
        f"""SELECT DISTINCT i.id, i.kind, i.statement, i.owner, i.check_state
            FROM item_quotes iq
            JOIN quotes q ON q.id = iq.quote_id
            JOIN items i ON i.id = iq.item_id
            WHERE q.source_id IN ({ph_owned})
              AND i.retracted = 0 AND i.check_state != 'rejected'
            ORDER BY i.created_at, i.id""",
        owned_ids,
    ).fetchall():
        if r["id"] not in direct_id_set:
            affected_by_id[r["id"]] = {**dict(r), "via": ["quote"]}
    # Cross-source / synthesized claims resting on direct items via supports/contests
    if direct_id_set:
        ph_dir = ", ".join("?" for _ in direct_id_set)
        for r in ws.db.conn.execute(
            f"""SELECT DISTINCT i.id, i.kind, i.statement, i.owner, i.check_state
                FROM item_relations rel
                JOIN items i ON i.id = rel.src_item_id
                WHERE rel.dst_item_id IN ({ph_dir})
                  AND rel.rel IN ('supports', 'contests')
                  AND i.retracted = 0 AND i.check_state != 'rejected'
                ORDER BY i.created_at, i.id""",
            list(direct_id_set),
        ).fetchall():
            if r["id"] not in direct_id_set:
                if r["id"] in affected_by_id:
                    if "relation" not in affected_by_id[r["id"]]["via"]:
                        affected_by_id[r["id"]]["via"].append("relation")
                else:
                    affected_by_id[r["id"]] = {**dict(r), "via": ["relation"]}
    affected_claims = list(affected_by_id.values())
    return {
        "source_id": sid,
        "slug": src["slug"],
        "title": src["title"],
        "kind": src["kind"],
        "quotes_count": quotes_count,
        "annotations_count": annotations_count,
        "chats_count": chats_count,
        "code_assignments_count": code_assignments_count,
        "attachments_count": len(attachments),
        "attachments": attachments,
        "evaluations_count": evaluations_count,
        "direct_items": direct_items,
        "human_owned_items": human_count,
        "affected_claims": affected_claims,
        "affected_claims_count": len(affected_claims),
    }


def _delete_orphaned_embeddings(ws: Workspace, tx: Any, removed_hashes: set[str]) -> int:
    """Delete cached embeddings for embed_hashes no longer referenced by any surviving search_unit."""
    if not removed_hashes:
        return 0
    remaining: set[str] = set()
    hash_list = list(removed_hashes)
    for i in range(0, len(hash_list), 500):
        chunk = hash_list[i : i + 500]
        ph = ", ".join("?" for _ in chunk)
        remaining.update(
            r["embed_hash"]
            for r in tx.conn.execute(
                f"SELECT DISTINCT embed_hash FROM search_units WHERE embed_hash IN ({ph})",
                chunk,
            ).fetchall()
        )
    orphaned = removed_hashes - remaining
    if not orphaned:
        return 0
    models = tx.conn.execute("SELECT DISTINCT provider, model FROM embeddings").fetchall()
    if not models:
        return 0
    cfg = ws.get_settings()
    s = emb_client.settings(
        model=str(cfg.get("embed_model") or ""),
        query_prefix=str(cfg.get("embed_query_prefix") or ""),
        doc_prefix=str(cfg.get("embed_doc_prefix") or ""),
    )
    prefixes = list(dict.fromkeys([s.doc, ""]))
    cand_keys: list[str] = []
    for row in models:
        prov, mod = str(row["provider"]), str(row["model"])
        for pfx in prefixes:
            for eh in orphaned:
                cand_keys.append(embed_key(prov, mod, pfx, eh))
    deleted = 0
    for i in range(0, len(cand_keys), 500):
        chunk = cand_keys[i : i + 500]
        ph = ", ".join("?" for _ in chunk)
        cur = tx.conn.execute(f"DELETE FROM embeddings WHERE key IN ({ph})", chunk)
        deleted += int(cur.rowcount or 0)
    if deleted > 0:
        tx.touched_tables.add("embeddings")
    return deleted


def _delete_orphaned_compare_cell_proposals(
    tx: Any,
    *,
    deleted_row_ids: set[str] = frozenset(),
    deleted_col_ids: set[str] = frozenset(),
    deleted_item_ids: set[str] = frozenset(),
    deleted_quote_ids: set[str] = frozenset(),
) -> None:
    """Delete compare_cell proposals whose target row/column or referenced evidence was deleted."""
    rows = tx.conn.execute(
        "SELECT id, target_id, after_json FROM proposals WHERE target_type = 'compare_cell'"
    ).fetchall()
    for r in rows:
        tid = str(r["target_id"] or "")
        row_id, _, col_id = tid.partition(":")
        drop = False
        if (
            row_id in deleted_row_ids
            or col_id in deleted_col_ids
            or (row_id and tx.conn.execute("SELECT 1 FROM compare_rows WHERE id = ?", (row_id,)).fetchone() is None)
            or (col_id and tx.conn.execute("SELECT 1 FROM compare_columns WHERE id = ?", (col_id,)).fetchone() is None)
        ):
            drop = True
        elif deleted_item_ids or deleted_quote_ids:
            try:
                after = json.loads(r["after_json"] or "{}")
            except Exception:
                after = {}
            ev = after.get("evidence") if isinstance(after, dict) else None
            if isinstance(ev, list) and any(
                isinstance(e, dict)
                and (str(e.get("id") or "") in deleted_quote_ids or str(e.get("id") or "") in deleted_item_ids)
                for e in ev
            ):
                drop = True
        if drop:
            tx.delete_row("proposals", {"id": r["id"]})


def delete_item_rows(tx: Any, iid: str) -> None:
    """Delete an item with every row that names it, all logged for Undo."""
    for r in tx.conn.execute("SELECT quote_id FROM item_quotes WHERE item_id = ?", (iid,)).fetchall():
        tx.delete_row("item_quotes", {"item_id": iid, "quote_id": r["quote_id"]})
    for r in tx.conn.execute("SELECT src_item_id, rel, dst_item_id FROM item_relations WHERE src_item_id = ? OR dst_item_id = ?", (iid, iid)).fetchall():
        tx.delete_row("item_relations", {"src_item_id": r["src_item_id"], "rel": r["rel"], "dst_item_id": r["dst_item_id"]})
    for r in tx.conn.execute("SELECT paper_rq_id FROM item_paper_rqs WHERE item_id = ?", (iid,)).fetchall():
        tx.delete_row("item_paper_rqs", {"item_id": iid, "paper_rq_id": r["paper_rq_id"]})
    # Objections on it, and those saying that it contests another claim.
    for r in tx.conn.execute("SELECT id FROM item_objections WHERE item_id = ? OR (who = 'contests' AND ref = ?)", (iid, iid)).fetchall():
        tx.delete_row("item_objections", {"id": r["id"]})
    for r in tx.conn.execute("SELECT source_id FROM source_rq_coverage WHERE rq_id = ?", (iid,)).fetchall():
        tx.delete_row("source_rq_coverage", {"source_id": r["source_id"], "rq_id": iid})
    for r in tx.conn.execute("SELECT id FROM compare_evidence WHERE item_id = ?", (iid,)).fetchall():
        tx.delete_row("compare_evidence", {"id": r["id"]})
    cmp_row_ids = [
        r["id"]
        for r in tx.conn.execute(
            "SELECT id FROM compare_rows WHERE rq_id = ? OR item_id = ?",
            (iid, iid),
        ).fetchall()
    ]
    cmp_col_ids = [
        r["id"]
        for r in tx.conn.execute(
            "SELECT id FROM compare_columns WHERE rq_id = ?",
            (iid,),
        ).fetchall()
    ]
    seen_ev: set[str] = set()
    seen_cells: set[tuple[str, str]] = set()
    for rid in cmp_row_ids:
        for ev in tx.conn.execute("SELECT id FROM compare_evidence WHERE row_id = ?", (rid,)).fetchall():
            if ev["id"] not in seen_ev:
                seen_ev.add(ev["id"])
                tx.delete_row("compare_evidence", {"id": ev["id"]})
        for cc in tx.conn.execute("SELECT column_id FROM compare_cells WHERE row_id = ?", (rid,)).fetchall():
            key = (rid, cc["column_id"])
            if key not in seen_cells:
                seen_cells.add(key)
                tx.delete_row("compare_cells", {"row_id": rid, "column_id": cc["column_id"]})
    for cid in cmp_col_ids:
        for ev in tx.conn.execute("SELECT id FROM compare_evidence WHERE column_id = ?", (cid,)).fetchall():
            if ev["id"] not in seen_ev:
                seen_ev.add(ev["id"])
                tx.delete_row("compare_evidence", {"id": ev["id"]})
        for cc in tx.conn.execute("SELECT row_id FROM compare_cells WHERE column_id = ?", (cid,)).fetchall():
            key = (cc["row_id"], cid)
            if key not in seen_cells:
                seen_cells.add(key)
                tx.delete_row("compare_cells", {"row_id": cc["row_id"], "column_id": cid})
    for rid in cmp_row_ids:
        tx.delete_row("compare_rows", {"id": rid})
    for cid in cmp_col_ids:
        tx.delete_row("compare_columns", {"id": cid})
    _delete_orphaned_compare_cell_proposals(
        tx,
        deleted_row_ids=set(cmp_row_ids),
        deleted_col_ids=set(cmp_col_ids),
        deleted_item_ids={iid},
    )
    for r in tx.conn.execute("SELECT id, questions_json FROM reviews WHERE EXISTS (SELECT 1 FROM json_each(questions_json) WHERE value = ?)", (iid,)).fetchall():
        tx.update_row("reviews", {"id": r["id"]}, {"questions_json": dump_json([q for q in json.loads(r["questions_json"]) if q != iid])})
    tx.delete_row("items", {"id": iid})
    delete_search_unit(tx, f"item:{iid}")


def _delete_orphaned_proposals(
    tx: Any,
    source_refs: set[str],
    deleted_item_ids: set[str],
    deleted_quote_ids: set[str] = frozenset(),
) -> None:
    """Remove proposals whose targets no longer exist after deleting a source, its quotes, and selected items."""
    rows = tx.conn.execute("SELECT id, kind, target_type, target_id, after_json FROM proposals").fetchall()
    for r in rows:
        kind = str(r["kind"] or "")
        ttype = str(r["target_type"] or "")
        tid = str(r["target_id"] or "")
        drop = False
        if ttype == "item" and tid in deleted_item_ids:
            drop = True
        elif kind == "link" or ttype == "link":
            if tid in deleted_item_ids:
                drop = True
            else:
                try:
                    after = json.loads(r["after_json"] or "{}")
                except Exception:
                    after = {}
                if isinstance(after, dict):
                    if str(after.get("src_item_id") or "") in deleted_item_ids or str(after.get("dst_item_id") or "") in deleted_item_ids:
                        drop = True
        elif kind == "refinement" or ttype in ("source_block", "refinement"):
            src_part = tid.split(":", 1)[0] if ":" in tid else tid
            if src_part in source_refs:
                drop = True
        elif ttype in ("source", "card", "collections") and tid in source_refs:
            drop = True
        elif ttype == "profile" and ":" in tid and tid.split(":", 1)[0] in source_refs:
            drop = True
        elif ttype == "code_assignment" and ":" in tid and tid.split(":", 1)[1] in deleted_quote_ids:
            drop = True
        elif (kind == "inclusion" or ttype in ("inclusion", "review_inclusion")) and ":" in tid:
            left, right = tid.split(":", 1)
            if left in source_refs or right in source_refs:
                drop = True
        if drop:
            tx.delete_row("proposals", {"id": r["id"]})
    _delete_orphaned_compare_cell_proposals(
        tx,
        deleted_item_ids=deleted_item_ids,
        deleted_quote_ids=deleted_quote_ids,
    )


def _open_basis_objection(tx: Any, item_id: str, why: str, ref: str, ts: str) -> None:
    """Open a `basis` objection on a live claim if no identical unsettled objection exists."""
    row = tx.conn.execute(
        "SELECT id FROM items WHERE id = ? AND retracted = 0 AND check_state != 'rejected'",
        (item_id,),
    ).fetchone()
    if row is None:
        return
    if tx.conn.execute(
        "SELECT 1 FROM item_objections WHERE item_id = ? AND who = 'basis' AND why = ? AND settled = 0",
        (item_id, why),
    ).fetchone():
        return
    oid = short_id("obj", {"item": item_id, "who": "basis", "why": why, "nonce": secrets.token_hex(4)})
    tx.insert_row(
        "item_objections",
        {"id": oid, "item_id": item_id, "who": "basis", "why": why, "ref": ref, "sig": "", "settled": 0, "created_at": ts},
        {"id": oid},
    )


def delete_source(ws: Workspace, ref: str, *, delete_item_ids: list[str] | None = None, actor: Actor = "human") -> dict[str, Any]:
    """Atomically remove a source (human-only), any child attachments, and selected dependent items, then remove media."""
    if actor != "human":
        raise AuthorityError("deleting a source is human-only")
    del_ids = list(dict.fromkeys(iid for iid in (delete_item_ids or []) if iid))
    del_id_set = set(del_ids)
    with ws.db.transaction(actor="human", tool="paper_delete", summary=f"delete source {ref}") as tx:
        srow = tx.conn.execute("SELECT * FROM sources WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
        if srow is None:
            raise LookupError(f"source not found: {ref}")
        src = dict(srow)
        sid = src["id"]
        children = _collect_descendant_sources(tx.conn, sid)
        media_dirs = [ws.source_dir(sid, src["kind"])] + [ws.source_dir(c["id"], c["kind"]) for c in children]
        owned_list = [sid, *(c["id"] for c in children)]
        owned_source_ids = set(owned_list)
        ph_owned = ", ".join("?" for _ in owned_list)
        source_refs = {sid, src["slug"]} | {c["id"] for c in children} | {c["slug"] for c in children}
        removed_hashes: set[str] = set()
        for r in tx.conn.execute(
            f"SELECT embed_hash FROM search_units WHERE source_id IN ({ph_owned}) AND unit_type != 'item'",
            owned_list,
        ).fetchall():
            if r["embed_hash"]:
                removed_hashes.add(r["embed_hash"])
        for iid in del_ids:
            su = tx.conn.execute("SELECT embed_hash FROM search_units WHERE unit_id = ?", (f"item:{iid}",)).fetchone()
            if su is not None and su["embed_hash"]:
                removed_hashes.add(su["embed_hash"])

        ts_del = now_iso()
        # Flag surviving live claims resting on deleted findings via supports/contests BEFORE removing relations
        for iid in del_ids:
            it_row = tx.fetch_one("items", {"id": iid})
            if it_row is None:
                continue
            if it_row.get("source_id") not in owned_source_ids:
                raise ValueError(f"item {iid} does not belong to source {sid}")
            why_del = f"evidence {iid} was deleted"
            for dep in tx.conn.execute(
                "SELECT DISTINCT r.src_item_id FROM item_relations r JOIN items i ON i.id = r.src_item_id "
                "WHERE r.dst_item_id = ? AND r.src_item_id != r.dst_item_id AND r.rel IN ('supports', 'contests') "
                "AND i.retracted = 0 AND i.check_state != 'rejected'",
                (iid,),
            ).fetchall():
                if dep["src_item_id"] not in del_id_set:
                    _open_basis_objection(tx, dep["src_item_id"], why_del, iid, ts_del)
            delete_item_rows(tx, iid)

        # Explicitly log nullifying source_id / about_source_id on preserved items so Undo conflict checks see them.
        for r in tx.conn.execute(
            f"SELECT id, source_id, about_source_id FROM items WHERE source_id IN ({ph_owned}) OR about_source_id IN ({ph_owned})",
            owned_list + owned_list,
        ).fetchall():
            upd: dict[str, Any] = {}
            if r["source_id"] in owned_source_ids:
                upd["source_id"] = None
            if r["about_source_id"] in owned_source_ids:
                upd["about_source_id"] = None
            if upd:
                tx.update_row("items", {"id": r["id"]}, upd)

        # Keep preserved items searchable after their source_id becomes NULL.
        tx.conn.execute(
            f"UPDATE search_units SET source_id = NULL WHERE unit_type = 'item' AND source_id IN ({ph_owned})",
            owned_list,
        )

        # Explicitly log deletions of child rows referencing deleted quotes before deleting quotes & sources.
        deleted_quote_ids = [
            r["id"]
            for r in tx.conn.execute(f"SELECT id FROM quotes WHERE source_id IN ({ph_owned})", owned_list).fetchall()
        ]
        deleted_quote_id_set = set(deleted_quote_ids)
        quote_affected_items: set[str] = set()
        for i in range(0, len(deleted_quote_ids), 500):
            qchunk = deleted_quote_ids[i : i + 500]
            qph = ", ".join("?" for _ in qchunk)
            for r in tx.conn.execute(f"SELECT item_id, quote_id FROM item_quotes WHERE quote_id IN ({qph})", qchunk).fetchall():
                if r["item_id"] not in del_id_set:
                    quote_affected_items.add(r["item_id"])
                tx.delete_row("item_quotes", {"item_id": r["item_id"], "quote_id": r["quote_id"]})
            for r in tx.conn.execute(f"SELECT method_id, quote_id FROM method_quotes WHERE quote_id IN ({qph})", qchunk).fetchall():
                tx.delete_row("method_quotes", {"method_id": r["method_id"], "quote_id": r["quote_id"]})
            for r in tx.conn.execute(f"SELECT id FROM compare_evidence WHERE quote_id IN ({qph})", qchunk).fetchall():
                tx.delete_row("compare_evidence", {"id": r["id"]})
            for r in tx.conn.execute(f"SELECT code_id, quote_id FROM code_assignments WHERE quote_id IN ({qph})", qchunk).fetchall():
                tx.delete_row("code_assignments", {"code_id": r["code_id"], "quote_id": r["quote_id"]})
            for tbl, pk_cols in (
                ("source_profile_fields", ("source_id", "field")),
                ("source_types", ("source_id", "label")),
                ("source_paper_rqs", ("id",)),
            ):
                sel = ", ".join(f'"{c}"' for c in pk_cols)
                for r in tx.conn.execute(
                    f'SELECT {sel} FROM "{tbl}" WHERE quote_id IN ({qph}) AND source_id NOT IN ({ph_owned})',
                    qchunk + owned_list,
                ).fetchall():
                    tx.update_row(tbl, {c: r[c] for c in pk_cols}, {"quote_id": None})

        # Flag surviving live claims that lost backing quotes from the deleted source (B1-6)
        for affected_iid in sorted(quote_affected_items):
            _open_basis_objection(tx, affected_iid, f"evidence source {src['slug']} was deleted", sid, ts_del)

        # Findings kept after their source goes lose the links to that paper's own questions.
        for r in tx.conn.execute(
            f"SELECT l.item_id, l.paper_rq_id FROM item_paper_rqs l JOIN source_paper_rqs pq ON pq.id = l.paper_rq_id WHERE pq.source_id IN ({ph_owned})",
            owned_list,
        ).fetchall():
            tx.delete_row("item_paper_rqs", {"item_id": r["item_id"], "paper_rq_id": r["paper_rq_id"]})

        # Explicitly log deletions of all cascaded source child tables.
        for tbl, pk_cols in (
            ("source_profile_fields", ("source_id", "field")),
            ("source_types", ("source_id", "label")),
            ("source_paper_rqs", ("id",)),
            ("source_rq_coverage", ("source_id", "rq_id")),
            ("source_summaries", ("source_id", "focus_slug")),
            ("source_collections", ("source_id", "collection_id")),
            ("review_inclusions", ("review_id", "source_id")),
            ("blind_extractions", ("review_id", "source_id")),
            ("annotations", ("id",)),
            ("chats", ("id",)),
            ("manuscript_citations", ("id",)),
            ("quotes", ("id",)),
            ("source_figures", ("source_id", "fig_id")),
            ("source_blocks", ("source_id", "block_id")),
        ):
            sel = ", ".join(f'"{c}"' for c in pk_cols)
            for r in tx.conn.execute(
                f'SELECT {sel} FROM "{tbl}" WHERE source_id IN ({ph_owned})',
                owned_list,
            ).fetchall():
                tx.delete_row(tbl, {c: r[c] for c in pk_cols})

        # Explicitly log ON DELETE SET NULL references from surviving tables.
        for r in tx.conn.execute(
            f"SELECT id, flags_json FROM manuscript_citations WHERE matched_source_id IN ({ph_owned})",
            owned_list,
        ).fetchall():
            old_flags = json.loads(r["flags_json"] or "[]")
            new_flags = [f for f in old_flags if f not in ("in_library", "quote_mismatch")]
            if "missing_from_library" not in new_flags:
                new_flags.insert(0, "missing_from_library")
            tx.update_row(
                "manuscript_citations",
                {"id": r["id"]},
                {
                    "matched_source_id": None,
                    "quote_match": "",
                    "flags_json": dump_json(new_flags),
                },
            )
        for r in tx.conn.execute(
            f"SELECT id FROM works WHERE matched_source_id IN ({ph_owned})",
            owned_list,
        ).fetchall():
            tx.update_row("works", {"id": r["id"]}, {"matched_source_id": None})
        for tbl in ("visualizations", "methods"):
            for r in tx.conn.execute(f'SELECT id FROM "{tbl}" WHERE source_id IN ({ph_owned})', owned_list).fetchall():
                tx.update_row(tbl, {"id": r["id"]}, {"source_id": None})
        for r in tx.conn.execute(
            f"SELECT id FROM sources WHERE follows_source_id IN ({ph_owned}) AND id NOT IN ({ph_owned})",
            owned_list + owned_list,
        ).fetchall():
            tx.update_row("sources", {"id": r["id"]}, {"follows_source_id": None})

        if src["kind"] == "manuscript" and not src.get("parent_source_id"):
            for er in tx.conn.execute(
                "SELECT id FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id = ?",
                (sid,),
            ).fetchall():
                rid = er["id"]
                for r in tx.conn.execute("SELECT id FROM items WHERE review_id = ?", (rid,)).fetchall():
                    tx.update_row("items", {"id": r["id"]}, {"review_id": None})
                for r in tx.conn.execute("SELECT id FROM evaluation_findings WHERE review_id = ?", (rid,)).fetchall():
                    for mc in tx.conn.execute("SELECT id FROM manuscript_citations WHERE finding_id = ?", (r["id"],)).fetchall():
                        tx.update_row("manuscript_citations", {"id": mc["id"]}, {"finding_id": None})
                    tx.delete_row("evaluation_findings", {"id": r["id"]})
                for r in tx.conn.execute("SELECT criterion_key FROM evaluation_rubric_marks WHERE review_id = ?", (rid,)).fetchall():
                    tx.delete_row("evaluation_rubric_marks", {"review_id": rid, "criterion_key": r["criterion_key"]})
                for r in tx.conn.execute("SELECT source_id FROM review_inclusions WHERE review_id = ?", (rid,)).fetchall():
                    tx.delete_row("review_inclusions", {"review_id": rid, "source_id": r["source_id"]})
                for r in tx.conn.execute("SELECT source_id FROM blind_extractions WHERE review_id = ?", (rid,)).fetchall():
                    tx.delete_row("blind_extractions", {"review_id": rid, "source_id": r["source_id"]})
                tx.delete_row("reviews", {"id": rid})
        for r in tx.conn.execute(
            f"SELECT id FROM reviews WHERE manuscript_source_id IN ({ph_owned})",
            owned_list,
        ).fetchall():
            tx.update_row("reviews", {"id": r["id"]}, {"manuscript_source_id": None})

        for s_id in owned_list:
            delete_search_units_for_source(tx, s_id)
            ws.embeddings.evict_manuscript(s_id)
        _delete_orphaned_embeddings(ws, tx, removed_hashes)
        _delete_orphaned_proposals(tx, source_refs, del_id_set, deleted_quote_id_set)
        for c in reversed(children):
            tx.delete_row("sources", {"id": c["id"]})
        tx.delete_row("sources", {"id": sid})
    for mdir in media_dirs:
        if mdir.exists():
            shutil.rmtree(mdir, ignore_errors=True)
    return {"deleted_source_id": sid, "slug": src["slug"], "deleted_items": del_ids}

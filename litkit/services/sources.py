"""Source management service: metadata, slug rename, profiles, types, cards, studies, collections, works, removal."""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
import json
import re
import secrets
from typing import Any

from .. import anchor, cleanup, grounding
from ..db import (
    AuthorityError,
    JSON_EACH_SQL,
    index_note,
    index_source,
    json_id_array,
    promote_record_to_human,
    reindex_source_title,
    require_non_manuscript,
    require_write_permission,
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
from . import _passage, venues as venues_svc
from ._common import LATIN_FOLD, distinct_venues
from ._cascades import (
    _collect_descendant_sources,
    _delete_orphaned_compare_cell_proposals,
    _delete_orphaned_embeddings,
    _delete_orphaned_proposals,
    delete_item_rows,
    delete_review_rows,
    delete_source,
    delete_source_plan,
    open_basis_objection,
    unlink_quote_references,
)
from .collections import (
    _SCOPE_KEYS,
    _SCOPE_TABLES,
    _SLUG_STOP,
    _SUGGEST_STOP,
    _collection_path,
    _collection_tree_meta,
    _descendant_ids_from_map,
    _get_collection_row,
    _overlap_tokens,
    _propagate_collection_delete,
    _propagate_collection_rename,
    _resolve_collection_parent,
    _rewrite_collection_refs,
    _tokens_stem_match,
    _unique_collection_id,
    add_to_collection,
    delete_collection,
    descendant_collection_ids,
    get_collection_detail,
    list_collections,
    remove_from_collection,
    set_collection_source_reason,
    set_source_collections,
    suggest_collections,
    update_collection,
    upsert_collection,
)
from .workspace import Workspace, dump_json, refuse_remote, safe_child, slugify, unique_slug, valid_slug

_ANNOTATION_COLORS = frozenset({"yellow", "green", "red", "blue"})


_SLUG_SKIP_SUFFIX = frozenset({"jr", "sr", "ii", "iii", "iv", "v", "phd", "md"})


def make_default_slug(title: str, authors: list[str] | None, year: int | None) -> str:
    """Build a concise default source slug (<surname>-<year>-<4-words> or <year>-<title>, <=50 chars)."""
    clean_title = " ".join(str(title or "").split()).translate(LATIN_FOLD)
    first_author = next((str(a).strip() for a in (authors or []) if str(a).strip()), "")
    if first_author:
        surname_src = first_author.split(",", 1)[0].strip() if "," in first_author else first_author
        author_words = re.findall(r"[a-z0-9]+", slugify(surname_src.translate(LATIN_FOLD), max_len=60))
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


def _require_source_quote(tx: Any, source_id: str, quote_id: str | None, *, actor: Actor = "human") -> None:
    if quote_id is None:
        return
    qrow = tx.fetch_one("quotes", {"id": quote_id})
    if qrow is None or qrow["source_id"] != source_id:
        raise ValueError("quote does not belong to this source")
    if (qrow["label"] or "").strip().lower() == "critique":
        raise ValueError("critique passage cannot be used as supporting evidence")
    if qrow["check_state"] == "rejected":
        if actor == "agent":
            raise AuthorityError(f"quote {quote_id} was rejected by you and cannot be used as evidence")
        raise ValueError(f"quote {quote_id} is rejected and cannot be used as evidence")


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


def _row_field(row: Any, key: str, default: Any = None) -> Any:
    if isinstance(row, dict):
        return row.get(key, default)
    try:
        return row[key]
    except (KeyError, IndexError, TypeError):
        return default


def resolve_source_page_labels(row: Any) -> list[str]:
    """Parse `page_labels_json` and resolve effective 1:1 reference page labels for a source row."""
    raw_labels: list[Any] = []
    raw_json = _row_field(row, "page_labels_json")
    if raw_json:
        try:
            parsed = json.loads(raw_json)
            if isinstance(parsed, list):
                raw_labels = parsed
        except (TypeError, ValueError):
            raw_labels = []
    return resolve_page_labels(int(_row_field(row, "pages") or 0), raw_labels, _row_field(row, "page_offset"))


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


def _hydrate_sources_batch(ws: Workspace, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Batch-hydrate source rows in constant SQL queries (avoids N+1 on list_sources)."""
    if not rows:
        return []
    sids = [str(r["id"]) for r in rows]
    sids_json = json_id_array(sids)

    cols_by_src: dict[str, list[str]] = defaultdict(list)
    col_reasons_by_src: dict[str, dict[str, str]] = defaultdict(dict)
    for r in ws.db.conn.execute(
        f"""SELECT sc.source_id, c.name, sc.reason
            FROM source_collections sc
            JOIN collections c ON c.id = sc.collection_id
            WHERE sc.source_id IN ({JSON_EACH_SQL})
            ORDER BY c.name""",
        (sids_json,),
    ).fetchall():
        sid = str(r["source_id"])
        cols_by_src[sid].append(r["name"])
        if str(r["reason"] or "").strip():
            col_reasons_by_src[sid][r["name"]] = str(r["reason"] or "")

    profile_by_src: dict[str, dict[str, dict[str, Any]]] = defaultdict(dict)
    for r in ws.db.conn.execute(
        f"SELECT * FROM source_profile_fields WHERE source_id IN ({JSON_EACH_SQL}) ORDER BY field",
        (sids_json,),
    ).fetchall():
        profile_by_src[str(r["source_id"])][r["field"]] = dict(r)

    types_by_src: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in ws.db.conn.execute(
        f"SELECT * FROM source_types WHERE source_id IN ({JSON_EACH_SQL}) ORDER BY label",
        (sids_json,),
    ).fetchall():
        types_by_src[str(r["source_id"])].append(dict(r))

    paper_rqs_by_src: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in ws.db.conn.execute(
        f"""SELECT pq.*, q.text AS quote_text, q.page AS quote_page
            FROM source_paper_rqs pq
            LEFT JOIN quotes q ON q.id = pq.quote_id
            WHERE pq.source_id IN ({JSON_EACH_SQL})
            ORDER BY pq.created_at, pq.id""",
        (sids_json,),
    ).fetchall():
        paper_rqs_by_src[str(r["source_id"])].append(dict(r))

    rq_cov_by_src: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in ws.db.conn.execute(
        f"""SELECT c.*, i.statement AS question
            FROM source_rq_coverage c
            JOIN items i ON i.id = c.rq_id
            WHERE c.source_id IN ({JSON_EACH_SQL})
            ORDER BY c.rq_id""",
        (sids_json,),
    ).fetchall():
        rq_cov_by_src[str(r["source_id"])].append(dict(r))

    summaries_by_src: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in ws.db.conn.execute(
        f"SELECT * FROM source_summaries WHERE source_id IN ({JSON_EACH_SQL}) ORDER BY focus_slug",
        (sids_json,),
    ).fetchall():
        summaries_by_src[str(r["source_id"])].append(dict(r))

    figures_by_src: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in ws.db.conn.execute(
        f"SELECT * FROM source_figures WHERE source_id IN ({JSON_EACH_SQL}) ORDER BY page, fig_id",
        (sids_json,),
    ).fetchall():
        figures_by_src[str(r["source_id"])].append({**dict(r), "mentions": json.loads(r["mentions_json"] or "[]")})

    quotes_cnt = {
        str(r["source_id"]): int(r["cnt"])
        for r in ws.db.conn.execute(
            f"SELECT source_id, COUNT(*) AS cnt FROM quotes WHERE source_id IN ({JSON_EACH_SQL}) GROUP BY source_id",
            (sids_json,),
        ).fetchall()
    }
    annotations_cnt = {
        str(r["source_id"]): int(r["cnt"])
        for r in ws.db.conn.execute(
            f"SELECT source_id, COUNT(*) AS cnt FROM annotations WHERE source_id IN ({JSON_EACH_SQL}) GROUP BY source_id",
            (sids_json,),
        ).fetchall()
    }
    attachments_cnt = {
        str(r["parent_source_id"]): int(r["cnt"])
        for r in ws.db.conn.execute(
            f"SELECT parent_source_id, COUNT(*) AS cnt FROM sources WHERE parent_source_id IN ({JSON_EACH_SQL}) GROUP BY parent_source_id",
            (sids_json,),
        ).fetchall()
    }
    text_chars_by_src = {
        str(r["source_id"]): int(r["chars"] or 0)
        for r in ws.db.conn.execute(
            f"SELECT source_id, COALESCE(SUM(LENGTH(TRIM(text))), 0) AS chars FROM source_blocks WHERE source_id IN ({JSON_EACH_SQL}) GROUP BY source_id",
            (sids_json,),
        ).fetchall()
    }
    study_ids = sorted({str(r["study_id"]) for r in rows if r.get("study_id")})
    study_names: dict[str, str] = {}
    if study_ids:
        study_names = {
            str(r["id"]): str(r["name"])
            for r in ws.db.conn.execute(
                f"SELECT id, name FROM studies WHERE id IN ({JSON_EACH_SQL})",
                (json_id_array(study_ids),),
            ).fetchall()
        }

    out: list[dict[str, Any]] = []
    for row in rows:
        sid = str(row["id"])
        has_body = bool(int(row.get("pages") or 0) > 0 or int(row.get("lines") or 0) > 0)
        text_chars = text_chars_by_src.get(sid, 0)
        if text_chars == 0 and has_body:
            raw_path = safe_child(ws.source_dir(sid, row["kind"]), "raw.md")
            if raw_path.is_file():
                try:
                    raw_txt = raw_path.read_text(encoding="utf-8", errors="replace")
                    cleaned = re.sub(r"<!--.*?-->", "", raw_txt, flags=re.S)
                    cleaned_lines = [
                        ln for ln in cleaned.splitlines()
                        if not (cleanup.FLOAT_START_RE.match(ln.strip()) or cleanup.FLOAT_END_RE.match(ln.strip()))
                    ]
                    text_chars = len("".join("\n".join(cleaned_lines).split()))
                except OSError:
                    text_chars = 0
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
        out.append({
            **row,
            "study_name": study_names.get(str(row.get("study_id") or ""), ""),
            "authors": json.loads(row["authors_json"] or "[]"),
            "page_labels": page_labels,
            "pdf_page_labels": pdf_page_labels,
            "page_offset": page_offset,
            "media_hashes": json.loads(row["media_hashes_json"] or "{}"),
            "card": json.loads(row["card_json"]) if row.get("card_json") else None,
            "collections": cols_by_src.get(sid, []),
            "collection_reasons": col_reasons_by_src.get(sid, {}),
            "figures": figures_by_src.get(sid, []),
            "quotes_count": quotes_cnt.get(sid, 0),
            "annotations_count": annotations_cnt.get(sid, 0),
            "attachments_count": attachments_cnt.get(sid, 0),
            "has_body": has_body,
            "text_chars": text_chars,
            "empty_text": text_chars == 0,
            "profile": profile_by_src.get(sid, {}),
            "types": types_by_src.get(sid, []),
            "paper_questions": paper_rqs_by_src.get(sid, []),
            "rq_coverage": rq_cov_by_src.get(sid, []),
            "summaries": summaries_by_src.get(sid, []),
        })
    return out


def _hydrate_source(ws: Workspace, row: dict[str, Any]) -> dict[str, Any]:
    return _hydrate_sources_batch(ws, [row])[0]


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
    rows = [dict(r) for r in ws.db.conn.execute(f"SELECT * FROM sources {where} ORDER BY slug", params).fetchall()]
    return _hydrate_sources_batch(ws, rows)


def _propagate_source_rename(tx: Any, src: dict[str, Any], new: str) -> None:
    """Keep what names a source by its slug pointing at it: note links, scopes, visualization citations.

    New proposals and UI scopes hold IDs. Manuscript slugs resolve nowhere, so those renames change nothing else.
    """
    old = src["slug"]
    if new == old or src["kind"] == "manuscript":
        return
    link = re.compile(rf"(\[\[\s*(?:map:\s*)?){re.escape(old)}(?=\s*[\]|#])")
    ref = re.compile(rf"^((?:map:)?){re.escape(old)}(?=#|$)")
    cite_val = re.compile(rf"^{re.escape(old)}(?=$|#|, )")  # "slug", "slug#p3", "slug, p. 3"
    like = f"%{old}%"

    def _rewrite_marks(raw: str) -> str:
        after_link = link.sub(rf"\g<1>{new}", raw)
        try:
            marks = json.loads(after_link or "[]")
        except ValueError:
            return after_link
        if not isinstance(marks, list):
            return after_link
        changed = False
        for m in marks:
            if not isinstance(m, dict) or not isinstance(m.get("quotes"), list):
                continue
            for q in m["quotes"]:
                if isinstance(q, dict):
                    for k in ("slug", "source_slug", "source", "source_id"):
                        if isinstance(q.get(k), str) and q[k].strip() == old:
                            q[k] = new
                            changed = True
        return dump_json(marks) if changed else after_link

    def _rewrite_viz_citations(obj: Any) -> Any:
        if isinstance(obj, dict):
            out: dict[str, Any] = {}
            for k, v in obj.items():
                if k == "citations" and isinstance(v, list):
                    out[k] = [cite_val.sub(new, x) if isinstance(x, str) else _rewrite_viz_citations(x) for x in v]
                else:
                    out[k] = _rewrite_viz_citations(v)
            return out
        if isinstance(obj, list):
            return [_rewrite_viz_citations(x) for x in obj]
        return obj

    for r in tx.conn.execute("SELECT * FROM notes WHERE scope = 'research' AND (body_md LIKE ? OR marks_json LIKE ?)", (like, like)).fetchall():
        upd: dict[str, Any] = {}
        if (body := link.sub(rf"\g<1>{new}", r["body_md"])) != r["body_md"]:
            upd["body_md"] = body
        if (marks_str := _rewrite_marks(r["marks_json"])) != r["marks_json"]:
            upd["marks_json"] = marks_str
        if upd:
            note = tx.update_row("notes", {"id": r["id"]}, upd)
            index_note(tx, note)
    from ._common import note_body_hash

    for r in tx.conn.execute(
        "SELECT nv.id, nv.title, nv.body_md FROM note_versions nv JOIN notes n ON n.id = nv.note_id WHERE n.scope = 'research' AND nv.body_md LIKE ?",
        (like,),
    ).fetchall():
        if (body := link.sub(rf"\g<1>{new}", r["body_md"])) != r["body_md"]:
            tx.update_row("note_versions", {"id": r["id"]}, {"body_md": body, "body_hash": note_body_hash(r["title"], body)})
    for r in tx.conn.execute("SELECT id, spec_json FROM visualizations WHERE spec_json LIKE ?", (like,)).fetchall():
        try:
            spec_obj = json.loads(r["spec_json"] or "{}")
        except ValueError:
            continue
        rewritten = _rewrite_viz_citations(spec_obj)
        if rewritten != spec_obj:
            tx.update_row("visualizations", {"id": r["id"]}, {"spec_json": dump_json(rewritten)})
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
    if src["kind"] == "manuscript" and slug == "rubrics":
        raise ValueError("slug 'rubrics' is reserved for manuscripts")
    if ws.db.conn.execute("SELECT 1 FROM sources WHERE slug = ? AND id != ?", (slug, src["id"])).fetchone():
        raise ValueError(f"slug already in use: {slug}")
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="rename_slug", summary=f"rename {src['slug']} -> {slug}") as tx:
        updated = tx.update_row("sources", {"id": src["id"]}, {"slug": slug, "updated_at": ts})
        _propagate_source_rename(tx, src, slug)
        index_source(tx, updated)
        promote_record_to_human(tx, "sources", {"id": src["id"]}, ts=ts)
    return get_source(ws, src["id"])


def _normalize_source_venue(tx: Any, source_id: str, raw_venue: str) -> tuple[str, str]:
    """Normalize `raw_venue` against existing library venues, returning `(canonical, venue_raw)`."""
    existing_venues = distinct_venues(tx.conn, exclude_id=source_id)
    canon = venues_svc.normalize_venue(raw_venue, existing_venues=existing_venues)
    return canon, (raw_venue if raw_venue != canon else "")


def apply_source_meta_updates(
    tx: Any,
    cur: dict[str, Any],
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
    promote_human: bool = False,
    ts: str | None = None,
) -> dict[str, Any]:
    """Apply bibliographic metadata updates inside an active transaction, reindexing and optionally promoting."""
    stamp = ts or now_iso()
    sid = cur["id"]
    updates: dict[str, Any] = {"updated_at": stamp}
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
            updates["venue"], updates["venue_raw"] = _normalize_source_venue(tx, sid, raw_v)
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
    updated = tx.update_row("sources", {"id": sid}, updates)
    if "title" in updates and updates["title"] != cur["title"]:
        if cur["kind"] == "manuscript":
            ev_row = tx.conn.execute(
                "SELECT id FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id = ? ORDER BY created_at DESC LIMIT 1",
                (sid,),
            ).fetchone()
            if ev_row is not None:
                tx.update_row("reviews", {"id": ev_row["id"]}, {"title": updates["title"], "updated_at": stamp})
        else:
            reindex_source_title(tx, sid, updates["title"])
    index_source(tx, updated)
    if promote_human:
        updated = promote_record_to_human(tx, "sources", {"id": sid}, ts=stamp)
    return updated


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
        apply_source_meta_updates(
            tx,
            cur,
            title=title,
            authors=authors,
            year=year,
            clear_year=clear_year,
            venue=venue,
            doi=doi,
            page_offset=page_offset,
            clear_page_offset=clear_page_offset,
            standardize_venue=standardize_venue,
            promote_human=(actor == "human"),
            ts=ts,
        )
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
            new_venue, new_venue_raw = _normalize_source_venue(tx, src["id"], raw_v)
        else:
            new_venue = src["venue"]
            new_venue_raw = src.get("venue_raw") or ""

        if slug.strip():
            final_slug = valid_slug(slug.strip())
            if src["kind"] == "manuscript" and final_slug == "rubrics":
                raise ValueError("slug 'rubrics' is reserved for manuscripts")
            if tx.conn.execute("SELECT 1 FROM sources WHERE slug = ? AND id != ?", (final_slug, src["id"])).fetchone():
                raise ValueError(f"slug already in use: {final_slug}")
        else:
            base = make_default_slug(new_title, new_authors, new_year)
            if src["kind"] == "manuscript" and base == "rubrics":
                base = "rubrics-manuscript"
            final_slug = unique_slug(
                tx.conn,
                "sources",
                base,
                reserved=("rubrics",) if src["kind"] == "manuscript" else (),
                extra_where="id != ?",
                extra_params=(src["id"],),
            )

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
            if src["kind"] == "manuscript":
                ev_row = tx.conn.execute(
                    "SELECT id FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id = ? ORDER BY created_at DESC LIMIT 1",
                    (src["id"],),
                ).fetchone()
                if ev_row is not None:
                    tx.update_row("reviews", {"id": ev_row["id"]}, {"title": new_title, "updated_at": ts})
            else:
                reindex_source_title(tx, src["id"], new_title)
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
    refuse_remote(card, where="card")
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
                "card_approved_at": (cur.get("card_approved_at") or prov.approved_at) if actor == "human" else cur.get("card_approved_at"),
                "updated_at": prov.updated_at,
            },
        )
        index_source(tx, updated)
    return get_source(ws, src["id"])


def _profile_sig(field: str, value: str, quote_id: str | None) -> str:
    return canonical_digest({"field": field, "value": value, "quote_id": quote_id})


def _upsert_checked_source_record(
    tx: Any,
    table: str,
    pk: dict[str, Any],
    fields: dict[str, Any],
    *,
    prov: Any,
    sig: str,
    actor: Actor,
    entity: str,
    cascade_quote_ids: Iterable[str] = (),
) -> dict[str, Any]:
    """Insert or update a checked source-level record, promoting ownership and cascading quotes when human."""
    existing = tx.fetch_one(table, pk)
    if existing is not None:
        require_write_permission(existing, actor, entity=entity)
        updates: dict[str, Any] = {
            **fields,
            "owner": prov.owner,
            "updated_at": prov.updated_at,
            "check_state": "checked" if actor == "human" else "unchecked",
            "check_sig": sig if actor == "human" else None,
        }
        if actor == "human":
            updates["approved_at"] = existing["approved_at"] or prov.approved_at
            if existing["check_state"] == "rejected":
                updates["check_note"] = ""
        row = tx.update_row(table, pk, updates)
    else:
        row = tx.insert_row(
            table,
            {
                **pk,
                **fields,
                "owner": prov.owner,
                "origin_actor": prov.origin_actor,
                "origin_model": prov.origin_model,
                "created_at": prov.created_at,
                "updated_at": prov.updated_at,
                "approved_at": prov.approved_at,
                "check_state": "checked" if actor == "human" else "unchecked",
                "check_sig": sig if actor == "human" else None,
            },
            pk,
        )
    if actor == "human" and cascade_quote_ids:
        row = promote_record_to_human(
            tx,
            table,
            pk,
            check_sig=sig,
            cascade_quote_ids=cascade_quote_ids,
            ts=prov.updated_at,
        )
    return row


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
    clean_val = value.strip()
    prov = new_provenance(actor, model)
    sig = _profile_sig(field, clean_val, quote_id)
    pk = {"source_id": src["id"], "field": field}
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_profile", summary=f"profile {src['slug']}:{field}") as tx:
        require_non_manuscript(tx.conn, src["id"], what="study profile")
        _require_source_quote(tx, src["id"], quote_id, actor=actor)
        return _upsert_checked_source_record(
            tx,
            "source_profile_fields",
            pk,
            {"value": clean_val, "quote_id": quote_id},
            prov=prov,
            sig=sig,
            actor=actor,
            entity=f"profile {src['slug']}:{field}",
            cascade_quote_ids=(quote_id,) if quote_id else (),
        )


def _check_source_record(
    ws: Workspace, ref: str, *, table: str, verdict: str, note: str, actor: Actor,
    auth_msg: str, reject_note_msg: str, tool: str, resolve: Any,
) -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError(auth_msg)
    if verdict not in ("accept", "reject"):
        raise ValueError("verdict must be accept or reject")
    clean_note = note.strip()
    if verdict == "reject" and not clean_note:
        raise ValueError(reject_note_msg)
    src = get_source(ws, ref)
    pk, missing_msg, summary, sig_and_quotes, check_src_id = resolve(src)
    with ws.db.transaction(actor="human", tool=tool, summary=summary) as tx:
        row = tx.fetch_one(table, pk)
        if row is None or (check_src_id and row["source_id"] != src["id"]):
            raise LookupError(missing_msg)
        sig, cascade_qids = sig_and_quotes(row)
        if verdict == "accept":
            return promote_record_to_human(tx, table, pk, check_sig=sig, check_note=clean_note, cascade_quote_ids=cascade_qids)
        return tx.update_row(table, pk, {"check_state": "rejected", "check_sig": sig, "check_note": clean_note, "updated_at": now_iso()})


def check_profile_field(
    ws: Workspace, ref: str, field: str, verdict: str, *, note: str = "", actor: Actor = "human",
) -> dict[str, Any]:
    """Human accept/reject on a study profile field; accept promotes owner='human' & cascades to quote."""
    return _check_source_record(
        ws, ref, table="source_profile_fields", verdict=verdict, note=note, actor=actor,
        auth_msg="checking profile fields is human-only",
        reject_note_msg="rejecting a profile field requires a non-empty note",
        tool="profile_check",
        resolve=lambda src: (
            {"source_id": src["id"], "field": field}, f"profile field not found: {src['slug']}:{field}", f"{verdict} {src['slug']}:{field}",
            lambda row: (_profile_sig(field, row["value"], row.get("quote_id")), (row["quote_id"],) if row.get("quote_id") else ()), False,
        ),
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
    if not clean:
        raise ValueError("source type label cannot be empty")
    prov = new_provenance(actor, model)
    sig = canonical_digest({"label": clean, "quote_id": quote_id})
    pk = {"source_id": src["id"], "label": clean}
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_type", summary=f"type {src['slug']}:{clean}") as tx:
        require_non_manuscript(tx.conn, src["id"], what="paper type")
        _require_source_quote(tx, src["id"], quote_id, actor=actor)
        return _upsert_checked_source_record(
            tx,
            "source_types",
            pk,
            {"quote_id": quote_id},
            prov=prov,
            sig=sig,
            actor=actor,
            entity=f"type {src['slug']}:{clean}",
            cascade_quote_ids=(quote_id,) if quote_id else (),
        )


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


def resolve_or_create_study(ws: Workspace, study_ref: str, *, actor: Actor = "human") -> str:
    """Resolve an existing study by ID or name, or create a new empty-profile study if absent."""
    clean = " ".join(str(study_ref or "").split())
    if not clean:
        raise ValueError("study name cannot be empty")
    row = ws.db.conn.execute("SELECT id FROM studies WHERE id = ? OR name = ?", (clean, clean)).fetchone()
    if row is not None:
        return str(row["id"])
    return str(set_study_profile(ws, clean, {}, actor=actor)["id"])


_MIN_AGENT_ANN_CHARS = 8
_MIN_AGENT_ANN_WORDS = 2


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
        for pg_no, pg_txt in _passage.split_raw_pages(raw_md):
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


def _locate_annotation_passage(
    ws: Workspace,
    src: dict[str, Any],
    text: str,
    page: int | None,
) -> dict[str, Any]:
    """Verify verbatim passage for an AI annotation and resolve page, block_id, section, and PDF rects."""
    line_mode = src.get("kind") == "transcript" or int(src.get("pages") or 0) <= 0
    loaded, matched_text, needle, in_table, matched_blocks = _passage.match_verbatim_haystacks(
        ws,
        src,
        text,
        line_mode=line_mode,
        kind_label="annotation",
        not_found_label="passage",
        no_text_noun="passages",
    )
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
        resolved_section = ""
        if chosen and chosen["line_start"] is not None:
            ls = int(chosen["line_start"])
            le = int(chosen["line_end"] if chosen["line_end"] is not None else ls)
            resolved_section = f"l.{ls}" if le == ls else f"l.{ls}-{le}"
        elif chosen and chosen.get("section"):
            resolved_section = str(chosen["section"])
        return {"text": matched_text, "page": None, "rects": [], "block_id": chosen["block_id"] if chosen else None, "section": resolved_section}

    resolved_page, rects, _ = _passage.resolve_pdf_page_and_rects(
        loaded, src, matched_text, needle, page, matched_blocks, cross_page_refold=False
    )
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
        raise AuthorityError("approving annotations is human-only")
    existing = _row(ws, "SELECT * FROM annotations WHERE id = ?", (ann_id,))
    if existing is None:
        raise LookupError(f"annotation not found: {ann_id}")
    with ws.db.transaction(actor="human", tool="annotate_approve", summary=f"approve highlight {ann_id}") as tx:
        row = promote_record_to_human(tx, "annotations", {"id": ann_id})
    return {**row, "rects": json.loads(row["rects_json"] or "[]")}


def delete_annotation(ws: Workspace, ann_id: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete an annotation (human-only)."""
    if actor != "human":
        raise AuthorityError("deleting annotations is human-only")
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
    matched_source_id = (matched_source_id or "").strip() or None
    if matched_source_id:
        if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (matched_source_id,)).fetchone() is None:
            raise LookupError(f"source not found: {matched_source_id}")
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
            return tx.update_row("source_summaries", {"source_id": src["id"], "focus_slug": fslug}, {"focus": focus.strip(), "summary": summary.strip(), "owner": prov.owner, "updated_at": prov.updated_at, "approved_at": (existing["approved_at"] or prov.approved_at) if actor == "human" else existing["approved_at"]})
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
        _require_source_quote(tx, src["id"], quote_id, actor=actor)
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
    return _check_source_record(
        ws, ref, table="source_paper_rqs", verdict=verdict, note=note, actor=actor,
        auth_msg="checking paper questions is human-only",
        reject_note_msg="rejecting a paper question requires a non-empty note",
        tool="paper_rq_check",
        resolve=lambda src: (
            {"id": paper_rq_id}, f"paper question not found: {src['slug']}:{paper_rq_id}", f"{verdict} {paper_rq_id}",
            lambda row: (canonical_digest({"question": row["question"], "quote_id": row["quote_id"]}), (row["quote_id"],) if row["quote_id"] else ()), True,
        ),
    )


def _coverage_sig(source_id: str, rq_id: str, coverage: str, note: str, quote_ids: list[str]) -> str:
    return canonical_digest({"source_id": source_id, "rq_id": rq_id, "coverage": coverage, "note": note, **({"quotes": quote_ids} if quote_ids else {})})


def check_rq_coverage(ws: Workspace, ref: str, rq_id: str, verdict: str, *, note: str = "", actor: Actor = "human") -> dict[str, Any]:
    """Human accept/reject on whether a source addresses a question; a rejected record counts as not read."""
    return _check_source_record(
        ws, ref, table="source_rq_coverage", verdict=verdict, note=note, actor=actor,
        auth_msg="checking question coverage is human-only",
        reject_note_msg="rejecting question coverage requires a non-empty note",
        tool="rq_coverage_check",
        resolve=lambda src: (
            {"source_id": src["id"], "rq_id": rq_id}, f"no coverage recorded: {src['slug']}:{rq_id}", f"{verdict} rq-cov {src['slug']}:{rq_id}",
            lambda row: (_coverage_sig(src["id"], rq_id, row["coverage"], row["note"], (qids := json.loads(row["quote_ids_json"]))), qids), False,
        ),
    )


def set_rq_coverage(ws: Workspace, ref: str, rq_id: str, coverage: str, *, note: str = "", quote_ids: list[str] | None = None, actor: Actor = "human", model: str | None = None, session_id: str | None = None) -> dict[str, Any]:
    src = get_source(ws, ref)
    if coverage not in ("addressed", "not_addressed"):
        raise ValueError("coverage must be addressed or not_addressed")
    prov = new_provenance(actor, model)
    clean_note = note.strip()
    qids = list(dict.fromkeys(quote_ids or []))
    if qids and coverage != "addressed":
        raise ValueError("passages need coverage='addressed'")
    sig = _coverage_sig(src["id"], rq_id, coverage, clean_note, qids)
    pk = {"source_id": src["id"], "rq_id": rq_id}
    with ws.db.transaction(actor=actor, session_id=session_id, tool="paper_rq_coverage", summary=f"rq-cov {src['slug']}:{rq_id}") as tx:
        require_non_manuscript(tx.conn, src["id"], what="RQ coverage")
        rq = tx.fetch_one("items", {"id": rq_id})
        if rq is None:
            raise LookupError(f"question not found: {rq_id}")
        if rq["kind"] != "question":
            raise ValueError(f"item {rq_id} is not a question")
        for qid in qids:
            _require_source_quote(tx, src["id"], qid, actor=actor)
        return _upsert_checked_source_record(
            tx,
            "source_rq_coverage",
            pk,
            {"coverage": coverage, "note": clean_note, "quote_ids_json": dump_json(qids)},
            prov=prov,
            sig=sig,
            actor=actor,
            entity=f"RQ coverage {src['slug']}:{rq_id}",
            cascade_quote_ids=qids,
        )



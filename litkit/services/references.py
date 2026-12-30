"""Wikilink reference autocomplete, cross-entity target resolution, and note outgoing/backlink graphs."""
from __future__ import annotations

import json
import re
from typing import Any

from ..db import JSON_EACH_SQL, json_id_array
from . import knowledge as knowledge_svc
from . import reviews as reviews_svc
from ._common import truncate_label
from .sources import descendant_collection_ids, get_source, list_collections
from .workspace import Workspace

_WIKILINK_RE = re.compile(r"\[\[([^\]|#]+)")
_FIGURE_PREFIX_RE = re.compile(r"^(?:map|compare):\s*", re.I)

_WIKILINK_PREFIX_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("note", re.compile(r"^(?:notes/|note:)(.+)$", re.I)),
    ("collection", re.compile(r"^(?:col|collection):(.+)$", re.I)),
    ("review", re.compile(r"^(?:rev|review):(.+)$", re.I)),
    ("viz", re.compile(r"^(?:viz|visualization):(.+)$", re.I)),
)


def parse_wikilink_prefix(raw: str) -> tuple[str, str] | None:
    """Parse a prefixed wikilink or citation (`notes/`, `note:`, `col:`, `rev:`, `viz:`) -> `(kind, ref)` or None."""
    clean = (raw or "").strip()
    for kind, pat in _WIKILINK_PREFIX_PATTERNS:
        m = pat.match(clean)
        if m is not None:
            ref = m.group(1)
            if kind == "note":
                ref = ref.split("#", 1)[0]
            return kind, ref.strip()
    return None

REF_PREFIX_MAP: dict[str, tuple[str, ...]] = {
    "paper": ("paper",),
    "papers": ("paper",),
    "source": ("paper",),
    "sources": ("paper",),
    "note": ("note",),
    "notes": ("note",),
    "rq": ("rq",),
    "rqs": ("rq",),
    "question": ("rq",),
    "finding": ("finding",),
    "findings": ("finding",),
    "claim": ("cited", "synthesized"),
    "claims": ("cited", "synthesized"),
    "cited": ("cited",),
    "synth": ("synthesized",),
    "synthesized": ("synthesized",),
    "model": ("model",),
    "models": ("model",),
    "quote": ("quote",),
    "quotes": ("quote",),
    "collection": ("collection",),
    "collections": ("collection",),
    "col": ("collection",),
    "review": ("review",),
    "reviews": ("review",),
    "rev": ("review",),
    "viz": ("viz",),
    "visualization": ("viz",),
    "visualizations": ("viz",),
    "map": ("paper", "finding", "cited", "synthesized", "model", "rq"),
    "compare": ("rq",),
}
# Figures drawn from live records: `[[map:<item or source>]]` and `[[compare:<rq>]]`.
_FIGURES = {"map": "Map", "compare": "Comparison"}


def _score_match(query: str, label: str, target: str, extra: str = "") -> int:
    if not query:
        return 10
    q = query.lower()
    lbl = label.lower()
    tgt = target.lower()
    ext = extra.lower()
    if lbl == q or tgt == q:
        return 100
    if lbl.startswith(q) or tgt.startswith(q):
        return 80
    if q in lbl:
        return 60
    if q in tgt:
        return 50
    if q in ext:
        return 30
    parts = [p for p in q.split() if p]
    if len(parts) > 1:
        hay = f"{lbl} {tgt} {ext}"
        if all(p in hay for p in parts):
            return 25
    return 0


def _collect_note_suggestions(
    ws: Workspace,
    search_q: str,
    *,
    scope: str,
) -> list[tuple[int, dict[str, Any]]]:
    out: list[tuple[int, dict[str, Any]]] = []
    for r in ws.db.conn.execute(
        "SELECT id, slug, title, body_md, updated_at FROM notes WHERE scope = ? ORDER BY updated_at DESC",
        (scope,),
    ).fetchall():
        label = r["title"] or r["slug"]
        snippet = truncate_label(r["body_md"] or "", 90)
        sc = _score_match(search_q, label, r["slug"], snippet)
        if sc > 0:
            out.append((sc, {
                "kind": "note",
                "id": r["id"],
                "target": f"notes/{r['slug']}",
                "label": label,
                "subtitle": snippet or r["slug"],
                "badge": "Note",
            }))
    return out


def suggest_references(
    ws: Workspace,
    q: str = "",
    *,
    kind: str | None = None,
    limit: int = 30,
    scope: str = "research",
) -> dict[str, Any]:
    """Suggest linkable workspace entities.

    In 'research' scope (default): papers, research notes, RQs, findings, claims, quotes, collections, reviews, and viz.
    In 'grading' scope: ONLY grading notes (strictly isolated from Research).
    Supports leading `prefix:` filtering in `q` (e.g. `collection:core`, `rq:model`, `review:`).
    Returned `label` values NEVER include the filter prefix. Strictly excludes manuscripts and grading evaluations.
    """
    eff_scope = (scope or "research").strip().lower()
    if eff_scope not in ("research", "grading"):
        raise ValueError(f"invalid reference scope: {scope!r}; expected 'research' or 'grading'")

    raw_q = (q or "").strip()
    active_filter: str | None = None
    allowed_kinds: set[str] | None = None
    search_q = raw_q

    if eff_scope == "grading":
        if ":" in raw_q:
            pfx, rest = raw_q.split(":", 1)
            if pfx.strip().lower() in ("note", "notes"):
                active_filter = pfx.strip().lower()
                search_q = rest.strip()
        if kind and kind.strip() and kind.strip().lower() not in ("note", "notes"):
            return {"query": search_q, "active_filter": kind.strip().lower(), "items": []}
        scored_grading = _collect_note_suggestions(ws, search_q, scope="grading")
        scored_grading.sort(key=lambda pair: (-pair[0], pair[1]["label"].lower()))
        cap = max(1, min(limit, 100))
        return {
            "query": search_q,
            "active_filter": active_filter,
            "items": [item for _, item in scored_grading[:cap]],
        }

    if kind and kind.strip():
        kkey = kind.strip().lower()
        if kkey in REF_PREFIX_MAP:
            allowed_kinds = set(REF_PREFIX_MAP[kkey])
            active_filter = kkey

    if ":" in raw_q:
        pfx, rest = raw_q.split(":", 1)
        pkey = pfx.strip().lower()
        if pkey in REF_PREFIX_MAP:
            allowed_kinds = set(REF_PREFIX_MAP[pkey])
            active_filter = pkey
            search_q = rest.strip()

    def _want(k: str) -> bool:
        return allowed_kinds is None or k in allowed_kinds

    scored: list[tuple[int, dict[str, Any]]] = []

    if _want("paper"):
        for r in ws.db.conn.execute(
            "SELECT id, slug, title, authors_json, year, venue, kind FROM sources WHERE kind != 'manuscript' ORDER BY updated_at DESC"
        ).fetchall():
            authors = json.loads(r["authors_json"] or "[]")
            first_auth = str(authors[0]) if authors else ""
            year_s = str(r["year"]) if r["year"] else ""
            sub_bits = [b for b in (first_auth, year_s, r["slug"]) if b]
            label = r["title"] or r["slug"]
            extra = f"{' '.join(str(a) for a in authors)} {year_s} {r['venue'] or ''} {r['id']}"
            sc = _score_match(search_q, label, r["slug"], extra)
            if sc > 0:
                scored.append((sc, {
                    "kind": "paper",
                    "id": r["id"],
                    "target": r["slug"],
                    "label": label,
                    "subtitle": " · ".join(sub_bits),
                    "badge": "Paper" if r["kind"] == "paper" else "Transcript",
                }))

    if _want("note"):
        scored.extend(_collect_note_suggestions(ws, search_q, scope="research"))

    item_kinds_wanted = [
        (db_k, ref_k, badge)
        for db_k, ref_k, badge in (
            ("question", "rq", "RQ"),
            ("finding", "finding", "Finding"),
            ("cited", "cited", "Claim"),
            ("synthesized", "synthesized", "Synthesis"),
            ("model", "model", "Explanation"),
        )
        if _want(ref_k)
    ]
    if item_kinds_wanted:
        kind_map = {db_k: (ref_k, badge) for db_k, ref_k, badge in item_kinds_wanted}
        for r in ws.db.conn.execute(
            f"SELECT i.id, i.kind, i.statement, i.scope_text, s.slug AS source_slug "
            f"FROM items i LEFT JOIN sources s ON s.id = i.source_id "
            f"WHERE i.kind IN ({JSON_EACH_SQL}) AND i.retracted = 0 AND i.check_state != 'rejected' "
            f"AND (s.kind IS NULL OR s.kind != 'manuscript') "
            f"ORDER BY i.updated_at DESC",
            (json_id_array(list(kind_map.keys())),),
        ).fetchall():
            ref_k, badge = kind_map[r["kind"]]
            label = truncate_label(r["statement"], 72)
            sub_bits = [r["id"], r["source_slug"] or ""]
            extra = f"{r['statement']} {r['scope_text'] or ''} {r['source_slug'] or ''}"
            sc = _score_match(search_q, label, r["id"], extra)
            if sc > 0:
                scored.append((sc, {
                    "kind": ref_k,
                    "id": r["id"],
                    "target": r["id"],
                    "label": label,
                    "subtitle": " · ".join(b for b in sub_bits if b),
                    "badge": badge,
                }))

    if _want("quote"):
        for r in ws.db.conn.execute(
            "SELECT q.id, q.text, q.page, q.locator, q.label AS qlabel, s.slug AS source_slug, s.title AS source_title "
            "FROM quotes q JOIN sources s ON s.id = q.source_id "
            "WHERE s.kind != 'manuscript' AND q.check_state != 'rejected' ORDER BY q.updated_at DESC"
        ).fetchall():
            label = truncate_label(r["text"], 72)
            loc = f"p. {r['page']}" if r["page"] else (r["locator"] or "")
            sub = " · ".join(b for b in (r["id"], r["source_slug"], loc) if b)
            extra = f"{r['text']} {r['source_slug']} {r['source_title'] or ''} {r['qlabel'] or ''}"
            sc = _score_match(search_q, label, r["id"], extra)
            if sc > 0:
                scored.append((sc, {
                    "kind": "quote",
                    "id": r["id"],
                    "target": r["id"],
                    "label": label,
                    "subtitle": sub,
                    "badge": "Quote",
                }))

    if _want("collection"):
        for col in list_collections(ws):
            label = col["path"] or col["name"]
            cnt = int(col.get("total_count", col.get("source_count", 0)))
            sub = f"{cnt} {'paper' if cnt == 1 else 'papers'}" + (f" · {truncate_label(col['description'], 50)}" if col.get("description") else "")
            sc = _score_match(search_q, label, col["id"], f"{col['name']} {col.get('description') or ''}")
            if sc > 0:
                scored.append((sc, {
                    "kind": "collection",
                    "id": col["id"],
                    "target": f"col:{col['id']}",
                    "label": label,
                    "subtitle": sub,
                    "badge": "Collection",
                }))

    if _want("review"):
        for r in reviews_svc.list_reviews(ws, kind="review"):
            label = r["title"] or r["slug"]
            qs = r["questions"]
            sub = f"{r['slug']} · {len(qs)} RQ{'s' if len(qs) != 1 else ''}"
            sc = _score_match(search_q, label, r["slug"], " ".join(str(x) for x in qs))
            if sc > 0:
                scored.append((sc, {
                    "kind": "review",
                    "id": r["id"],
                    "target": f"rev:{r['slug']}",
                    "label": label,
                    "subtitle": sub,
                    "badge": "Review",
                }))

    if _want("viz"):
        for r in ws.db.conn.execute(
            "SELECT id, slug, title, prompt, spec_json FROM visualizations WHERE scope = 'research' ORDER BY updated_at DESC"
        ).fetchall():
            label = r["title"] or r["slug"]
            spec = json.loads(r["spec_json"] or "{}")
            vkind = str(spec.get("kind") or "graph")
            sub = f"{r['slug']} · {vkind}"
            sc = _score_match(search_q, label, r["slug"], f"{r['prompt'] or ''} {vkind}")
            if sc > 0:
                scored.append((sc, {
                    "kind": "viz",
                    "id": r["id"],
                    "target": f"viz:{r['slug']}",
                    "label": label,
                    "subtitle": sub,
                    "badge": "Viz",
                }))

    if active_filter in _FIGURES:
        for _, hit in scored:
            hit.update(kind=active_filter, target=f"{active_filter}:{hit['target']}", badge=_FIGURES[active_filter])
    scored.sort(key=lambda pair: (-pair[0], pair[1]["label"].lower()))
    cap = max(1, min(limit, 100))
    return {
        "query": search_q,
        "active_filter": active_filter,
        "items": [item for _, item in scored[:cap]],
    }


def resolve_reference(
    ws: Workspace,
    target: str,
    *,
    _allow_figure: bool = True,
    scope: str = "research",
) -> dict[str, Any]:
    """Resolve a wikilink target into its entity kind, clean label, and hydrated pop-up payload.

    In 'research' scope (default): strictly excludes grading notes.
    In 'grading' scope: resolves ONLY grading notes (strictly excludes all Research entities).
    """
    from . import synthesis as synthesis_svc
    from .notes_chats import _hydrate_note, get_note

    eff_scope = (scope or "research").strip().lower()
    if eff_scope not in ("research", "grading"):
        raise ValueError(f"invalid reference scope: {scope!r}; expected 'research' or 'grading'")

    clean = (target or "").strip()
    if not clean:
        raise ValueError("target cannot be empty")

    prefixed = parse_wikilink_prefix(clean)

    if eff_scope == "grading":
        slug = prefixed[1] if (prefixed is not None and prefixed[0] == "note") else clean.split("#", 1)[0].strip()
        if not slug:
            raise LookupError(f"reference not found: {clean}")
        note = get_note(ws, slug, scope="grading")
        return {"kind": "note", "id": note["id"], "ref": note["slug"], "label": note["title"], "data": note}

    if prefixed is not None:
        pkind, pref = prefixed
        if pkind == "note":
            if not pref:
                raise LookupError(f"reference not found: {clean}")
            note = get_note(ws, pref, scope="research")
            return {"kind": "note", "id": note["id"], "ref": note["slug"], "label": note["title"], "data": note}
        if pkind == "collection":
            row = ws.db.conn.execute(
                "SELECT * FROM collections WHERE id = ? OR lower(name) = lower(?)",
                (pref, pref),
            ).fetchone()
            if row is None:
                raise LookupError(f"collection not found: {pref}")
            col = dict(row)
            all_cids = descendant_collection_ids(ws, [col["id"]]) or [col["id"]]
            srows = ws.db.conn.execute(
                f"SELECT DISTINCT s.id, s.slug, s.title, s.year, s.authors_json, s.kind "
                f"FROM source_collections sc JOIN sources s ON s.id = sc.source_id "
                f"WHERE sc.collection_id IN ({JSON_EACH_SQL}) AND s.kind != 'manuscript' ORDER BY s.year DESC, s.title ASC",
                (json_id_array(all_cids),),
            ).fetchall()
            members = [
                {
                    "id": sr["id"],
                    "slug": sr["slug"],
                    "title": sr["title"],
                    "year": sr["year"],
                    "authors": json.loads(sr["authors_json"] or "[]"),
                    "kind": sr["kind"],
                }
                for sr in srows
            ]
            col_meta = next((c for c in list_collections(ws) if c["id"] == col["id"]), None)
            col["path"] = col_meta["path"] if col_meta else col["name"]
            col["sources"] = members
            col["source_count"] = len(members)
            return {"kind": "collection", "id": col["id"], "ref": col["id"], "label": col["path"], "data": col}
        if pkind == "review":
            rev = reviews_svc.get_review(ws, pref)
            if rev.get("kind") != "review":
                raise LookupError(f"review not found: {pref}")
            inc_rows = ws.db.conn.execute(
                "SELECT decision, COUNT(*) AS cnt FROM review_inclusions WHERE review_id = ? AND owner = 'human' GROUP BY decision",
                (rev["id"],),
            ).fetchall()
            inc_counts = {ir["decision"]: int(ir["cnt"]) for ir in inc_rows}
            rev["inclusion_counts"] = {
                "include": inc_counts.get("include", 0),
                "exclude": inc_counts.get("exclude", 0),
                "maybe": inc_counts.get("maybe", 0),
            }
            return {"kind": "review", "id": rev["id"], "ref": rev["slug"], "label": rev["title"], "data": rev}
        if pkind == "viz":
            row = ws.db.conn.execute(
                "SELECT slug FROM visualizations WHERE scope = 'research' AND (id = ? OR slug = ?)",
                (pref, pref),
            ).fetchone()
            if row is None:
                raise LookupError(f"visualization not found: {pref}")
            layout = synthesis_svc.render_viz(ws, row["slug"], fmt="layout")
            meta = layout["meta"]
            return {"kind": "viz", "id": meta["id"], "ref": meta["slug"], "label": meta["title"], "data": layout}

    m_fig = re.match(r"^(map|compare):(.+)$", clean, re.I)
    if m_fig:
        if not _allow_figure:
            raise LookupError(f"nested figure reference not allowed: {clean}")
        kind, of = m_fig.group(1).lower(), resolve_reference(ws, m_fig.group(2), _allow_figure=False)
        if of["kind"] not in ("item", "source") or (kind == "compare" and of["data"].get("kind") != "question"):
            raise LookupError(f"nothing to draw for {clean}: a map starts from a claim, question or source, a comparison from a question")
        ref = f"{kind}:{of['ref']}"
        return {"kind": kind, "id": ref, "ref": ref, "label": f"{_FIGURES[kind]}: {of['label']}", "data": {"target": ref}}

    if re.match(r"^q-[a-z0-9_-]+$", clean, re.I):
        qrow = ws.db.conn.execute(
            "SELECT q.*, s.slug AS source_slug, s.title AS source_title, s.kind AS source_kind "
            "FROM quotes q JOIN sources s ON s.id = q.source_id WHERE q.id = ?",
            (clean,),
        ).fetchone()
        if qrow is None or qrow["source_kind"] == "manuscript":
            raise LookupError(f"quote not found: {clean}")
        qd = dict(qrow)
        qd["rects"] = json.loads(qd.get("rects_json") or "[]")
        qd["lines"] = json.loads(qd["lines_json"]) if qd.get("lines_json") else None
        return {"kind": "quote", "id": qd["id"], "ref": qd["id"], "label": truncate_label(qd["text"], 72), "data": qd}

    if re.match(r"^(fn|fa|sf|mo|rq)-[a-z0-9_-]+$", clean, re.I):
        item = knowledge_svc.get_item(ws, clean)
        if item.get("kind") == "question":
            cov_rows = ws.db.conn.execute(
                "SELECT c.source_id, c.coverage, c.note, s.slug AS source_slug, s.title AS source_title "
                "FROM source_rq_coverage c JOIN sources s ON s.id = c.source_id "
                "WHERE c.rq_id = ? AND c.check_state != 'rejected' AND s.kind != 'manuscript' ORDER BY s.title ASC",
                (item["id"],),
            ).fetchall()
            ans_rows = ws.db.conn.execute(
                "SELECT i.id, i.kind, i.statement, i.owner, i.check_state "
                "FROM item_relations r JOIN items i ON i.id = r.src_item_id "
                "WHERE r.dst_item_id = ? AND r.rel = 'answers' AND i.retracted = 0 AND i.check_state != 'rejected'",
                (item["id"],),
            ).fetchall()
            item["paper_coverage"] = [dict(r) for r in cov_rows]
            item["answering_items"] = [dict(r) for r in ans_rows]
        return {"kind": "item", "id": item["id"], "ref": item["id"], "label": truncate_label(item["statement"], 72), "data": item}

    ref_part, _, anchor_part = clean.partition("#")
    ref_part = ref_part.strip()
    page: int | None = None
    block_id: str | None = None
    if anchor_part:
        pm = re.match(r"^p(\d+)$", anchor_part.strip(), re.I)
        if pm:
            page = int(pm.group(1))
        else:
            block_id = anchor_part.strip().lstrip("^")

    srow = ws.db.conn.execute("SELECT id, kind FROM sources WHERE slug = ? OR id = ?", (ref_part, ref_part)).fetchone()
    if srow is not None and srow["kind"] != "manuscript":
        src = get_source(ws, srow["id"])
        return {
            "kind": "source",
            "id": src["id"],
            "ref": src["slug"],
            "label": src["title"] or src["slug"],
            "page": page,
            "block_id": block_id,
            "data": src,
        }

    nrow = ws.db.conn.execute(
        "SELECT * FROM notes WHERE (slug = ? OR id = ?) AND scope = 'research'",
        (ref_part, ref_part),
    ).fetchone()
    if nrow is not None:
        note = _hydrate_note(ws, nrow)
        return {"kind": "note", "id": note["id"], "ref": note["slug"], "label": note["title"], "data": note}

    raise LookupError(f"reference not found: {clean}")


def get_note_links(ws: Workspace, ref: str) -> dict[str, Any]:
    """Return categorized outgoing wikilink references from a note plus incoming note backlinks (within same scope)."""
    from .notes_chats import get_note

    note = get_note(ws, ref)
    note_scope = note.get("scope") or "research"
    body = note.get("body_md") or ""
    outgoing: list[dict[str, Any]] = []
    seen_targets: set[str] = set()
    for raw in _WIKILINK_RE.findall(body):
        tok = raw.strip()
        if not tok or tok in seen_targets:
            continue
        seen_targets.add(tok)
        try:
            resolved = resolve_reference(ws, tok, scope=note_scope)
            outgoing.append({
                "target": tok,
                "kind": resolved["kind"],
                "id": resolved["id"],
                "ref": resolved["ref"],
                "label": resolved["label"],
            })
        except (LookupError, ValueError):
            continue

    backlinks: list[dict[str, Any]] = []
    source_owns_slug = (
        note_scope == "research"
        and ws.db.conn.execute(
            "SELECT 1 FROM sources WHERE (slug = ? OR id = ?) AND kind != 'manuscript' LIMIT 1",
            (note["slug"], note["slug"]),
        ).fetchone() is not None
    )
    my_tokens = {
        note["id"].lower(),
        f"notes/{note['slug']}".lower(),
        f"notes/{note['id']}".lower(),
        f"note:{note['slug']}".lower(),
        f"note:{note['id']}".lower(),
    }
    if not source_owns_slug:
        my_tokens.add(note["slug"].lower())
    for other in ws.db.conn.execute(
        "SELECT id, slug, title, body_md, updated_at FROM notes WHERE id != ? AND scope = ? ORDER BY updated_at DESC",
        (note["id"], note_scope),
    ).fetchall():
        refs_in_other = {m.strip().lower() for m in _WIKILINK_RE.findall(other["body_md"] or "")}
        if refs_in_other & my_tokens:
            backlinks.append({
                "id": other["id"],
                "slug": other["slug"],
                "title": other["title"],
                "updated_at": other["updated_at"],
            })

    return {
        "note_id": note["id"],
        "outgoing": outgoing,
        "backlinks": backlinks,
    }

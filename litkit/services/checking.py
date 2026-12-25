"""What to check next: unchecked, objected, or changed claims that your own work rests on, and what was read lately."""
from __future__ import annotations

import random
from collections import defaultdict
from typing import Any

from .knowledge import CLAIMS, DERIVED, list_items
from .notes_chats import note_links
from .workspace import Workspace


def _needs_check(item: dict[str, Any]) -> bool:
    return item["kind"] in CLAIMS and item["effective_check_state"] != "checked"


def _hit_sort_key(item: dict[str, Any]) -> tuple[bool, str, int, str]:
    pages = [q["page"] for q in (item.get("quotes") or []) if isinstance(q.get("page"), int)]
    min_page = min(pages) if pages else 10**9
    return (item.get("source_id") is None, str(item.get("source_id") or ""), min_page, item["id"])


def check_queue(ws: Workspace) -> dict[str, Any]:
    """Group claims that need a check by the work of yours that uses them; list recent readings as news only."""
    items = {it["id"]: it for it in list_items(ws, active_only=True)}
    below: dict[str, list[str]] = defaultdict(list)
    for it in items.values():
        below[it["id"]] = [r["dst_item_id"] for r in it["relations"] if r["rel"] in ("supports", "contests")]

    def to_check(roots: list[str]) -> list[dict[str, Any]]:
        seen, todo, hits = set(), list(roots), []
        while todo:
            iid = todo.pop(0)
            if iid in seen or iid not in items:
                continue
            seen.add(iid)
            todo += below[iid]
            if _needs_check(items[iid]):
                hits.append(items[iid])
        return hits

    groups: list[dict[str, Any]] = []

    def add(kind: str, ref: str, title: str, roots: list[str]) -> None:
        if hits := to_check(roots):
            hits.sort(key=_hit_sort_key)
            groups.append({
                "kind": kind,
                "ref": ref,
                "title": title,
                "item_ids": [h["id"] for h in hits],
                "source_count": len({h["source_id"] for h in hits if h.get("source_id")}),
                "objections": sum(h["effective_check_state"] == "objection" for h in hits),
                "expired": sum(h["effective_check_state"] == "expired" for h in hits),
            })

    for it in items.values():
        if it["owner"] == "human" and it["kind"] in DERIVED:
            add(it["kind"], it["id"], it["statement"], below[it["id"]])
    included: dict[str, set[str]] = defaultdict(set)
    for r in ws.db.conn.execute(
        "SELECT review_id, source_id FROM review_inclusions WHERE decision = 'include' AND owner = 'human'"
    ).fetchall():
        included[r["review_id"]].add(r["source_id"])
    for rev in ws.db.conn.execute("SELECT id, slug, title FROM reviews WHERE kind = 'review' ORDER BY updated_at DESC").fetchall():
        used = [
            i["id"]
            for i in items.values()
            if i["review_id"] == rev["id"]
            and (i["source_id"] in included[rev["id"]] or i["kind"] in DERIVED)
        ]
        add("review", rev["slug"], rev["title"], used)
    for note in ws.db.conn.execute("SELECT slug, title, body_md FROM notes ORDER BY updated_at DESC").fetchall():
        add("note", note["slug"], note["title"], [ref for ref in note_links(note["body_md"]) if ref in items])

    grouped = {iid for g in groups for iid in g["item_ids"]}
    changed_items = sorted(
        (i for i in items.values() if i["owner"] == "human" and i["id"] not in grouped and _needs_check(i)),
        key=_hit_sort_key,
    )
    changed = [i["id"] for i in changed_items]
    if changed_items:
        states = [i["effective_check_state"] for i in changed_items]
        groups.insert(0, {
            "kind": "changed",
            "ref": "",
            "title": "",
            "item_ids": changed,
            "source_count": len({i["source_id"] for i in changed_items if i.get("source_id")}),
            "objections": states.count("objection"),
            "expired": states.count("expired"),
        })

    queued_ids = grouped | set(changed)
    grouped_sources = {items[iid]["source_id"] for iid in queued_ids if items[iid].get("source_id")}
    syn_items = sorted(
        (
            it
            for it in items.values()
            if it["origin_actor"] == "agent"
            and it["kind"] in DERIVED
            and _needs_check(it)
            and it["id"] not in queued_ids
        ),
        key=lambda it: it["id"],
    )
    syn_items.sort(key=lambda it: str(it.get("created_at") or ""), reverse=True)
    recent_syntheses = [
        {
            "id": it["id"],
            "kind": it["kind"],
            "model_type": it.get("model_type") or "",
            "statement": it["statement"],
            "effective_check_state": it["effective_check_state"],
            "created_at": it["created_at"],
            "review_id": it.get("review_id"),
            "project_id": it.get("project_id"),
            "support_count": len({dst for dst in below[it["id"]] if dst in items}),
        }
        for it in syn_items[:20]
    ]
    return {
        "groups": groups,
        "to_check": len(queued_ids),
        "recent": _recent_readings(ws, exclude_item_ids=queued_ids, grouped_source_ids=grouped_sources),
        "recent_syntheses": recent_syntheses,
    }


def _recent_readings(
    ws: Workspace,
    limit: int = 8,
    *,
    exclude_item_ids: set[str] | frozenset[str] = frozenset(),
    grouped_source_ids: set[str] | frozenset[str] = frozenset(),
) -> list[dict[str, Any]]:
    params: list[Any] = []
    item_clause = "origin_actor = 'agent'"
    if exclude_item_ids:
        sorted_ex = sorted(exclude_item_ids)
        ph = ", ".join("?" for _ in sorted_ex)
        item_clause += f" AND id NOT IN ({ph})"
        params.extend(sorted_ex)
    having_clause = ""
    if grouped_source_ids:
        sorted_gs = sorted(grouped_source_ids)
        gph = ", ".join("?" for _ in sorted_gs)
        having_clause = f" HAVING NOT (s.id IN ({gph}) AND SUM(r.what = 'finding') = 0 AND SUM(r.what = 'claim') = 0)"
        params.extend(sorted_gs)
    params.append(limit)
    rows = ws.db.conn.execute(
        f"""SELECT s.slug, s.title, s.kind, MAX(r.created_at) AS read_at,
                  SUM(r.what = 'aim') AS aims, SUM(r.what = 'finding') AS findings,
                  SUM(r.what = 'claim') AS claims, SUM(r.what = 'passage') AS passages
           FROM (
             SELECT source_id, created_at, 'aim' AS what FROM source_paper_rqs WHERE origin_actor = 'agent'
             UNION ALL
             SELECT source_id, created_at, CASE kind WHEN 'finding' THEN 'finding' ELSE 'claim' END FROM items WHERE {item_clause}
             UNION ALL
             SELECT source_id, created_at, 'passage' FROM quotes WHERE origin_actor = 'agent' AND label != ''
           ) r JOIN sources s ON s.id = r.source_id
           WHERE s.kind != 'manuscript' GROUP BY s.id{having_clause} ORDER BY read_at DESC LIMIT ?""",
        params,
    ).fetchall()
    return [dict(r) for r in rows]


def check_sample(ws: Workspace, *, count: int = 5) -> list[str]:
    """Random unchecked AI claims across the workspace, for estimating how reliable extraction is."""
    ids = [
        r["id"]
        for r in ws.db.conn.execute(
            "SELECT id FROM items WHERE origin_actor = 'agent' AND check_state = 'unchecked' AND retracted = 0 AND kind != 'question' ORDER BY id"
        ).fetchall()
    ]
    return random.sample(ids, min(count, len(ids)))

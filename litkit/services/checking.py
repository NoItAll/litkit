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
            groups.append({
                "kind": kind,
                "ref": ref,
                "title": title,
                "item_ids": [h["id"] for h in hits],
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
        used = [i["id"] for i in items.values() if i["review_id"] == rev["id"] and i["source_id"] in included[rev["id"]]]
        add("review", rev["slug"], rev["title"], used)
    for note in ws.db.conn.execute("SELECT slug, title, body_md FROM notes ORDER BY updated_at DESC").fetchall():
        add("note", note["slug"], note["title"], [ref for ref in note_links(note["body_md"]) if ref in items])

    grouped = {iid for g in groups for iid in g["item_ids"]}
    changed = [i["id"] for i in items.values() if i["owner"] == "human" and i["id"] not in grouped and _needs_check(i)]
    if changed:
        states = [items[i]["effective_check_state"] for i in changed]
        groups.insert(0, {
            "kind": "changed", "ref": "", "title": "", "item_ids": changed,
            "objections": states.count("objection"), "expired": states.count("expired"),
        })
    return {"groups": groups, "to_check": len(grouped | set(changed)), "recent": _recent_readings(ws)}


def _recent_readings(ws: Workspace, limit: int = 8) -> list[dict[str, Any]]:
    rows = ws.db.conn.execute(
        """SELECT s.slug, s.title, s.kind, MAX(r.created_at) AS read_at,
                  SUM(r.what = 'aim') AS aims, SUM(r.what = 'finding') AS findings,
                  SUM(r.what = 'claim') AS claims, SUM(r.what = 'passage') AS passages
           FROM (
             SELECT source_id, created_at, 'aim' AS what FROM source_paper_rqs WHERE origin_actor = 'agent'
             UNION ALL
             SELECT source_id, created_at, CASE kind WHEN 'finding' THEN 'finding' ELSE 'claim' END FROM items WHERE origin_actor = 'agent'
             UNION ALL
             SELECT source_id, created_at, 'passage' FROM quotes WHERE origin_actor = 'agent' AND label != ''
           ) r JOIN sources s ON s.id = r.source_id
           WHERE s.kind != 'manuscript' GROUP BY s.id ORDER BY read_at DESC LIMIT ?""",
        (limit,),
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

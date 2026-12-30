"""What to check next: unchecked, objected, or changed claims that your own work rests on, and what was read lately."""
from __future__ import annotations

import json
import random
from collections import defaultdict
from collections.abc import Callable
from typing import Any

from ..db import JSON_EACH_SQL, json_id_array
from .knowledge import CLAIMS, DERIVED, list_items
from .notes_chats import note_links
from .reviews import list_reviews
from .workspace import Workspace


def _needs_check(item: dict[str, Any]) -> bool:
    return item["kind"] in CLAIMS and item["effective_check_state"] != "checked"


def _quote_pos(q: dict[str, Any]) -> int | None:
    pg = q.get("page")
    if isinstance(pg, int) and not isinstance(pg, bool):
        return pg
    lines = q.get("lines")
    if lines is None and isinstance(q.get("lines_json"), str) and q["lines_json"]:
        try:
            lines = json.loads(q["lines_json"])
        except (TypeError, ValueError):
            lines = None
    if isinstance(lines, (list, tuple)) and lines and isinstance(lines[0], int) and not isinstance(lines[0], bool):
        return lines[0]
    return None


def _hit_sort_key(item: dict[str, Any]) -> tuple[bool, str, int, str]:
    positions = [pos for q in (item.get("quotes") or []) if (pos := _quote_pos(q)) is not None]
    min_pos = min(positions) if positions else 10**9
    return (item.get("source_id") is None, str(item.get("source_id") or ""), min_pos, item["id"])


def _make_group(kind: str, ref: str, title: str, hits: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "kind": kind,
        "ref": ref,
        "title": title,
        "item_ids": [h["id"] for h in hits],
        "source_count": len({h["source_id"] for h in hits if h.get("source_id")}),
        "objections": sum(h["effective_check_state"] == "objection" for h in hits),
        "expired": sum(h["effective_check_state"] == "expired" for h in hits),
    }


def _collect_to_check(
    items: dict[str, dict[str, Any]],
    below: dict[str, list[str]],
    roots: list[str],
    *,
    allowed: Callable[[dict[str, Any]], bool] | None = None,
    traverse_derived_only: bool = False,
) -> list[dict[str, Any]]:
    seen, todo, hits = set(), list(roots), []
    while todo:
        iid = todo.pop(0)
        if iid in seen or iid not in items:
            continue
        seen.add(iid)
        it = items[iid]
        if allowed is not None and not allowed(it):
            continue
        if not traverse_derived_only or it["kind"] in DERIVED:
            todo += below[iid]
        if _needs_check(it):
            hits.append(it)
    return hits


def _review_item_filter(
    rev: dict[str, Any],
    items: dict[str, dict[str, Any]],
    below: dict[str, list[str]],
    inc_sources: set[str],
) -> Callable[[dict[str, Any]], bool]:
    rid = rev["id"]
    active_finding_cols = {
        str(c.get("key") or "")
        for c in (rev.get("columns") or [])
        if c.get("kind") != "profile" and str(c.get("key") or "")
    }
    derived_ok_cache: dict[str, bool] = {}

    def _direct_ok(it: dict[str, Any]) -> bool:
        if it.get("review_id") not in (None, rid):
            return False
        if it.get("source_id") is not None and it["source_id"] not in inc_sources:
            return False
        if it.get("review_id") == rid and it.get("source_id") is not None and it.get("kind") == "finding":
            if str(it.get("review_col") or "") not in active_finding_cols:
                return False
        return True

    def _allowed(it: dict[str, Any], visiting: set[str] | None = None) -> bool:
        if not _direct_ok(it):
            return False
        if it.get("kind") in DERIVED and it.get("review_id") is None:
            iid = it["id"]
            if iid in derived_ok_cache:
                return derived_ok_cache[iid]
            vis = set(visiting or ())
            if iid in vis:
                return False
            vis.add(iid)
            targets = [items[t] for t in below[iid] if t in items]
            ok = bool(targets) and all(_allowed(t, vis) for t in targets)
            derived_ok_cache[iid] = ok
            return ok
        return True

    return _allowed


def _review_queue_groups(
    ws: Workspace,
    items: dict[str, dict[str, Any]],
    below: dict[str, list[str]],
) -> list[dict[str, Any]]:
    included: dict[str, set[str]] = defaultdict(set)
    for r in ws.db.conn.execute(
        "SELECT review_id, source_id FROM review_inclusions WHERE decision = 'include' AND owner = 'human'"
    ).fetchall():
        included[r["review_id"]].add(r["source_id"])
    groups: list[dict[str, Any]] = []
    for rev in sorted(list_reviews(ws, kind="review"), key=lambda r: str(r.get("updated_at") or ""), reverse=True):
        q_ids = set(rev.get("questions") or [])
        inc_sources = included[rev["id"]]
        allowed_in_review = _review_item_filter(rev, items, below, inc_sources)
        used: list[str] = []
        for i in items.values():
            if (
                i["review_id"] == rev["id"]
                and allowed_in_review(i)
                and (i["source_id"] in inc_sources or (i["kind"] in DERIVED and i["source_id"] is None))
            ):
                used.append(i["id"])
            elif (
                i["kind"] == "synthesized"
                and i.get("review_id") is None
                and bool(q_ids)
                and bool(q_ids & {r["dst_item_id"] for r in i["relations"] if r["rel"] == "answers"})
                and allowed_in_review(i)
            ):
                used.append(i["id"])
        hits = _collect_to_check(items, below, used, allowed=allowed_in_review, traverse_derived_only=True)
        if hits:
            hits.sort(key=_hit_sort_key)
            groups.append(_make_group("review", rev["slug"], rev["title"], hits))
    return groups


def _recent_syntheses_summary(
    items: dict[str, dict[str, Any]],
    below: dict[str, list[str]],
    queued_ids: set[str],
) -> tuple[list[dict[str, Any]], int]:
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
    recent = [
        {
            "id": it["id"],
            "kind": it["kind"],
            "model_type": it.get("model_type") or "",
            "claim_type": it.get("claim_type") or "",
            "statement": it["statement"],
            "effective_check_state": it["effective_check_state"],
            "created_at": it["created_at"],
            "review_id": it.get("review_id"),
            "project_id": it.get("project_id"),
            "support_count": len({dst for dst in below[it["id"]] if dst in items}),
        }
        for it in syn_items[:20]
    ]
    return recent, len(syn_items)


def check_queue(ws: Workspace, *, include_recent: bool = True) -> dict[str, Any]:
    """Group claims that need a check by the work of yours that uses them; list recent readings as news only."""
    items = {it["id"]: it for it in list_items(ws, active_only=True)}
    below: dict[str, list[str]] = defaultdict(list)
    for it in items.values():
        below[it["id"]] = [r["dst_item_id"] for r in it["relations"] if r["rel"] in ("supports", "contests")]

    groups: list[dict[str, Any]] = []
    for it in items.values():
        if it["owner"] == "human" and it["kind"] in DERIVED:
            if hits := _collect_to_check(items, below, below[it["id"]]):
                hits.sort(key=_hit_sort_key)
                groups.append(_make_group(it["kind"], it["id"], it["statement"], hits))
    groups.extend(_review_queue_groups(ws, items, below))
    for note in ws.db.conn.execute("SELECT slug, title, body_md FROM notes WHERE owner = 'human' AND scope = 'research' ORDER BY updated_at DESC").fetchall():
        roots = [ref for ref in note_links(note["body_md"]) if ref in items]
        if hits := _collect_to_check(items, below, roots):
            hits.sort(key=_hit_sort_key)
            groups.append(_make_group("note", note["slug"], note["title"], hits))

    grouped = {iid for g in groups for iid in g["item_ids"]}
    changed_items = sorted(
        (i for i in items.values() if i["owner"] == "human" and i["id"] not in grouped and _needs_check(i)),
        key=_hit_sort_key,
    )
    if changed_items:
        groups.insert(0, _make_group("changed", "", "", changed_items))

    queued_ids = grouped | {i["id"] for i in changed_items}
    if not include_recent:
        return {
            "groups": groups,
            "to_check": len(queued_ids),
            "recent": [],
            "recent_syntheses": [],
            "recent_syntheses_total": 0,
        }
    grouped_sources = {items[iid]["source_id"] for iid in queued_ids if items[iid].get("source_id")}
    recent_syntheses, recent_syntheses_total = _recent_syntheses_summary(items, below, queued_ids)
    return {
        "groups": groups,
        "to_check": len(queued_ids),
        "recent": _recent_readings(ws, exclude_item_ids=queued_ids, grouped_source_ids=grouped_sources),
        "recent_syntheses": recent_syntheses,
        "recent_syntheses_total": recent_syntheses_total,
    }


def _recent_readings(
    ws: Workspace,
    limit: int = 8,
    *,
    exclude_item_ids: set[str] | frozenset[str] = frozenset(),
    grouped_source_ids: set[str] | frozenset[str] = frozenset(),
) -> list[dict[str, Any]]:
    params: list[Any] = []
    item_clause = (
        "origin_actor = 'agent' AND owner = 'agent' AND retracted = 0 "
        "AND check_state != 'rejected' AND kind != 'question'"
    )
    if exclude_item_ids:
        item_clause += f" AND id NOT IN ({JSON_EACH_SQL})"
        params.append(json_id_array(sorted(exclude_item_ids)))
    having_clause = ""
    if grouped_source_ids:
        having_clause = (
            f" HAVING NOT (s.id IN ({JSON_EACH_SQL}) "
            "AND SUM(r.what = 'finding') = 0 AND SUM(r.what = 'claim') = 0)"
        )
        params.append(json_id_array(sorted(grouped_source_ids)))
    params.append(limit)
    rows = ws.db.conn.execute(
        f"""SELECT s.slug, s.title, s.kind, MAX(r.created_at) AS read_at,
                  SUM(r.what = 'aim') AS aims, SUM(r.what = 'finding') AS findings,
                  SUM(r.what = 'claim') AS claims, SUM(r.what = 'passage') AS passages
           FROM (
             SELECT source_id, created_at, 'aim' AS what
               FROM source_paper_rqs
               WHERE origin_actor = 'agent' AND owner = 'agent' AND check_state != 'rejected'
             UNION ALL
             SELECT source_id, created_at, CASE kind WHEN 'finding' THEN 'finding' ELSE 'claim' END
               FROM items
               WHERE {item_clause}
             UNION ALL
             SELECT source_id, created_at, 'passage'
               FROM quotes
               WHERE origin_actor = 'agent' AND owner = 'agent' AND check_state != 'rejected' AND label != ''
           ) r JOIN sources s ON s.id = r.source_id
           WHERE s.kind != 'manuscript' GROUP BY s.id{having_clause} ORDER BY read_at DESC LIMIT ?""",
        params,
    ).fetchall()
    return [dict(r) for r in rows]


def check_sample(ws: Workspace, *, count: int = 5) -> list[str]:
    """Random unchecked AI claims across the workspace, sorted by paper & page/line like check_queue."""
    ids = [
        r["id"]
        for r in ws.db.conn.execute(
            "SELECT id FROM items WHERE origin_actor = 'agent' AND check_state = 'unchecked' AND retracted = 0 AND kind != 'question' ORDER BY id"
        ).fetchall()
    ]
    chosen = random.sample(ids, min(count, len(ids)))
    if len(chosen) <= 1:
        return chosen
    chosen_json = json_id_array(chosen)
    item_rows = ws.db.conn.execute(
        f"SELECT id, source_id FROM items WHERE id IN ({JSON_EACH_SQL})",
        (chosen_json,),
    ).fetchall()
    quotes_by_item: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for qr in ws.db.conn.execute(
        f"""SELECT iq.item_id, q.page, q.lines_json
           FROM item_quotes iq JOIN quotes q ON q.id = iq.quote_id
           WHERE iq.item_id IN ({JSON_EACH_SQL})""",
        (chosen_json,),
    ).fetchall():
        quotes_by_item[qr["item_id"]].append(dict(qr))
    sampled = [
        {"id": r["id"], "source_id": r["source_id"], "quotes": quotes_by_item[r["id"]]}
        for r in item_rows
    ]
    sampled.sort(key=_hit_sort_key)
    return [it["id"] for it in sampled]

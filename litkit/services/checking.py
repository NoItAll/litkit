"""What to check next: unchecked, objected, or changed claims that your own work rests on, and what was read lately."""
from __future__ import annotations

import json
import random
from collections import defaultdict
from collections.abc import Callable
from typing import Any

from ..db import JSON_EACH_SQL, json_id_array
from . import coding, collections, comparisons
from .knowledge import CLAIMS, DERIVED, list_items
from .notes_chats import note_links
from .reviews import list_reviews
from .workspace import Workspace

_RECENT_LIMIT = 50


def _needs_check(item: dict[str, Any]) -> bool:
    return item["kind"] in CLAIMS and item["effective_check_state"] != "checked"


def _is_derived_or_synth(it: dict[str, Any]) -> bool:
    return it["kind"] in DERIVED or bool(it.get("synthesized"))


def _item_kind_key(it: dict[str, Any]) -> str:
    kind = str(it["kind"])
    ct = str(it.get("claim_type") or "").strip()
    is_synth = bool(it.get("synthesized")) or kind == "synthesized"
    if is_synth:
        if kind == "synthesized":
            return f"synthesized:{ct}" if ct else "synthesized"
        if kind == "finding":
            return f"synthesized:{ct}" if ct else "synthesized"
        if kind == "model":
            mt = str(it.get("model_type") or "").strip()
            return f"synthesized:model:{mt}" if mt else "synthesized:model"
        return f"synthesized:{kind}"
    if kind == "finding":
        return f"custom:{ct}" if ct else "finding"
    if kind == "model":
        mt = str(it.get("model_type") or "").strip()
        return f"model:{mt}" if mt else "model"
    return kind


def _item_ids_by_kind(hits: list[dict[str, Any]]) -> dict[str, list[str]]:
    by_kind: dict[str, list[str]] = defaultdict(list)
    for h in hits:
        by_kind[_item_kind_key(h)].append(h["id"])
    return {k: by_kind[k] for k in sorted(by_kind)}


def _item_collection_ids(
    iid: str,
    items: dict[str, dict[str, Any]],
    below: dict[str, list[str]],
    source_cols: dict[str, set[str]],
    cache: dict[str, frozenset[str]] | None = None,
    *,
    allowed_item: Callable[[dict[str, Any]], bool] | None = None,
    allowed_sources: set[str] | None = None,
) -> frozenset[str]:
    use_cache = cache is not None and allowed_item is None and allowed_sources is None
    if use_cache and iid in cache:
        return cache[iid]
    seen: set[str] = set()
    stack = [iid]
    cols: set[str] = set()
    while stack:
        cur = stack.pop()
        if cur in seen:
            continue
        seen.add(cur)
        if use_cache and cur in cache:
            cols.update(cache[cur])
            continue
        it = items.get(cur)
        if it is None:
            continue
        if allowed_item is not None and not allowed_item(it):
            continue
        sid = it.get("source_id")
        if sid and (allowed_sources is None or sid in allowed_sources):
            cols.update(source_cols.get(sid, ()))
        for q in it.get("quotes") or ():
            qsid = q.get("source_id")
            if qsid and q.get("check_state") != "rejected" and (allowed_sources is None or qsid in allowed_sources):
                cols.update(source_cols.get(qsid, ()))
        if _is_derived_or_synth(it):
            stack.extend(below.get(cur, ()))
    res = frozenset(cols)
    if use_cache:
        cache[iid] = res
    return res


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


def _make_group(
    kind: str,
    ref: str,
    title: str,
    hits: list[dict[str, Any]],
    *,
    model_type: str = "",
    claim_type: str = "",
    col_ids_of: Callable[[str], frozenset[str]] | None = None,
) -> dict[str, Any]:
    by_kind = _item_ids_by_kind(hits)
    return {
        "kind": kind,
        "ref": ref,
        "title": title,
        "model_type": model_type,
        "claim_type": claim_type,
        "item_ids": [h["id"] for h in hits],
        "source_count": len({h["source_id"] for h in hits if h.get("source_id")}),
        "objections": sum(h["effective_check_state"] == "objection" for h in hits),
        "expired": sum(h["effective_check_state"] == "expired" for h in hits),
        "kind_counts": {k: len(v) for k, v in by_kind.items()},
        "item_ids_by_kind": by_kind,
        "collection_ids": sorted({cid for h in hits for cid in col_ids_of(h["id"])}) if col_ids_of else [],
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
        if not traverse_derived_only or _is_derived_or_synth(it):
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
    source_cols: dict[str, set[str]],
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

            def _rev_cols(iid: str, _allow: Callable[[dict[str, Any]], bool] = allowed_in_review, _srcs: set[str] = inc_sources) -> frozenset[str]:
                return _item_collection_ids(iid, items, below, source_cols, allowed_item=_allow, allowed_sources=_srcs)

            groups.append(_make_group("review", rev["slug"], rev["title"], hits, col_ids_of=_rev_cols))
    return groups


def _recent_syntheses_summary(
    items: dict[str, dict[str, Any]],
    below: dict[str, list[str]],
    queued_ids: set[str],
    col_ids_of: Callable[[str], frozenset[str]],
) -> tuple[list[dict[str, Any]], int]:
    syn_items = sorted(
        (
            it
            for it in items.values()
            if it["origin_actor"] == "agent"
            and _is_derived_or_synth(it)
            and it["effective_check_state"] != "checked"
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
            "synthesized": bool(it.get("synthesized") or it["kind"] == "synthesized"),
            "statement": it["statement"],
            "effective_check_state": it["effective_check_state"],
            "created_at": it["created_at"],
            "review_id": it.get("review_id"),
            "project_id": it.get("project_id"),
            "support_count": len({dst for dst in below[it["id"]] if dst in items}),
            "collection_ids": sorted(col_ids_of(it["id"])),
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
    source_cols = collections.source_collection_map(ws)
    col_cache: dict[str, frozenset[str]] = {}

    def _cols(iid: str) -> frozenset[str]:
        return _item_collection_ids(iid, items, below, source_cols, col_cache)

    groups: list[dict[str, Any]] = []
    for it in items.values():
        if it["owner"] == "human" and _is_derived_or_synth(it):
            if hits := _collect_to_check(items, below, below[it["id"]]):
                hits.sort(key=_hit_sort_key)
                groups.append(
                    _make_group(
                        it["kind"],
                        it["id"],
                        it["statement"],
                        hits,
                        model_type=str(it.get("model_type") or ""),
                        claim_type=str(it.get("claim_type") or ""),
                        col_ids_of=_cols,
                    )
                )
    groups.extend(_review_queue_groups(ws, items, below, source_cols))
    for note in ws.db.conn.execute("SELECT slug, title, body_md FROM notes WHERE owner = 'human' AND scope = 'research' ORDER BY updated_at DESC").fetchall():
        roots = [ref for ref in note_links(note["body_md"]) if ref in items]
        if hits := _collect_to_check(items, below, roots):
            hits.sort(key=_hit_sort_key)
            groups.append(_make_group("note", note["slug"], note["title"], hits, col_ids_of=_cols))

    grouped = {iid for g in groups for iid in g["item_ids"]}
    changed_items = sorted(
        (i for i in items.values() if i["owner"] == "human" and i["id"] not in grouped and _needs_check(i)),
        key=_hit_sort_key,
    )
    if changed_items:
        groups.insert(0, _make_group("changed", "", "", changed_items, col_ids_of=_cols))

    already_queued = grouped | {i["id"] for i in changed_items}
    objected_items = sorted(
        (
            i
            for i in items.values()
            if i["kind"] in CLAIMS
            and i["effective_check_state"] == "objection"
            and i.get("review_id") is None
            and i["id"] not in already_queued
        ),
        key=_hit_sort_key,
    )
    if objected_items:
        groups.insert(1 if changed_items else 0, _make_group("objections", "", "", objected_items, col_ids_of=_cols))

    queued_ids = already_queued | {i["id"] for i in objected_items}
    if not include_recent:
        return {
            "groups": groups,
            "to_check": len(queued_ids),
            "recent": [],
            "recent_total": 0,
            "recent_syntheses": [],
            "recent_syntheses_total": 0,
            "coding_checks": [],
            "comparison_checks": [],
            "collections": [],
        }
    grouped_sources = {items[iid]["source_id"] for iid in queued_ids if items[iid].get("source_id")}
    recent_syntheses, recent_syntheses_total = _recent_syntheses_summary(items, below, queued_ids, _cols)
    synth_ids = {s["id"] for s in recent_syntheses}
    recent, recent_total = _recent_readings(
        ws,
        limit=_RECENT_LIMIT,
        exclude_item_ids=queued_ids | synth_ids,
        grouped_source_ids=grouped_sources,
        items=items,
        source_cols=source_cols,
    )
    coding_checks = coding.pending_codebook_checks(ws, source_collections=source_cols)
    comparison_checks = comparisons.pending_comparison_checks(ws, source_collections=source_cols, item_col_ids=_cols)
    used_col_ids: set[str] = set()
    for section in (groups, recent_syntheses, recent, coding_checks, comparison_checks):
        for entry in section:
            used_col_ids.update(entry.get("collection_ids") or ())
    cols_lookup = (
        [{"id": c["id"], "name": c["name"], "path": c["path"]} for c in collections.list_collections(ws) if c["id"] in used_col_ids]
        if used_col_ids
        else []
    )
    return {
        "groups": groups,
        "to_check": len(queued_ids),
        "recent": recent,
        "recent_total": recent_total,
        "recent_syntheses": recent_syntheses,
        "recent_syntheses_total": recent_syntheses_total,
        "coding_checks": coding_checks,
        "comparison_checks": comparison_checks,
        "collections": cols_lookup,
    }


def _recent_readings(
    ws: Workspace,
    limit: int = _RECENT_LIMIT,
    *,
    exclude_item_ids: set[str] | frozenset[str] = frozenset(),
    grouped_source_ids: set[str] | frozenset[str] = frozenset(),
    items: dict[str, dict[str, Any]] | None = None,
    source_cols: dict[str, set[str]] | None = None,
) -> tuple[list[dict[str, Any]], int]:
    params: list[Any] = []
    item_clause = (
        "origin_actor = 'agent' AND owner = 'agent' AND retracted = 0 "
        "AND check_state != 'rejected' AND kind IN ('finding', 'cited')"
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
    all_rows = ws.db.conn.execute(
        f"""SELECT s.id AS source_id, s.slug, s.title, s.kind, MAX(r.created_at) AS read_at,
                  SUM(r.what = 'aim') AS aims, SUM(r.what = 'finding') AS findings,
                  SUM(r.what = 'claim') AS claims, SUM(r.what = 'passage') AS passages,
                  SUM(r.what = 'profile') AS profiles, SUM(r.what = 'rq_coverage') AS rq_coverage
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
             UNION ALL
             SELECT source_id, created_at, 'profile' AS what
               FROM source_profile_fields
               WHERE origin_actor = 'agent' AND owner = 'agent' AND check_state != 'rejected' AND check_state != 'checked'
             UNION ALL
             SELECT c.source_id, c.created_at, 'rq_coverage' AS what
               FROM source_rq_coverage c JOIN items rq ON rq.id = c.rq_id
               WHERE c.origin_actor = 'agent' AND c.owner = 'agent' AND c.check_state != 'rejected' AND c.check_state != 'checked'
                 AND rq.retracted = 0 AND rq.check_state != 'rejected'
           ) r JOIN sources s ON s.id = r.source_id
           WHERE s.kind != 'manuscript' GROUP BY s.id{having_clause} ORDER BY read_at DESC, s.slug ASC""",
        params,
    ).fetchall()
    total = len(all_rows)
    if not all_rows or limit <= 0:
        return [], total
    if items is None:
        items = {it["id"]: it for it in list_items(ws, active_only=True)}
    if source_cols is None:
        source_cols = collections.source_collection_map(ws)
    shown_rows = all_rows[:limit]
    shown_source_ids = {r["source_id"] for r in shown_rows}
    by_source: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for it in items.values():
        sid = it.get("source_id")
        if (
            sid in shown_source_ids
            and it["origin_actor"] == "agent"
            and it["owner"] == "agent"
            and it["kind"] in ("finding", "cited")
            and it["id"] not in exclude_item_ids
        ):
            by_source[sid].append(it)
    out: list[dict[str, Any]] = []
    for r in shown_rows:
        sid = r["source_id"]
        src_items = sorted(by_source.get(sid, ()), key=_hit_sort_key)
        row_dict = {k: r[k] for k in r.keys() if k != "source_id"}
        row_dict["item_ids"] = [it["id"] for it in src_items]
        by_kind = _item_ids_by_kind(src_items)
        row_dict["kind_counts"] = {k: len(v) for k, v in by_kind.items()}
        row_dict["item_ids_by_kind"] = by_kind
        row_dict["collection_ids"] = sorted(source_cols.get(sid, ()))
        out.append(row_dict)
    return out, total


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

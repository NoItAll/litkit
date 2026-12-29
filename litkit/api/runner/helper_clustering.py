"""Dendrogram cluster merge and thematic grouping suggestions (LLM + offline TF-IDF fallback)."""
from __future__ import annotations

import queue
from typing import Any

from ... import cluster_tree
from ...agent import AgentDown, AgentHTTPError, NotSandboxed
from ...model_spec import parse_model_spec
from ...services import synthesis
from ...services.workspace import escape_prompt_tags, refuse_remote
from .prompt_context import _one_line_prompt_text


def _cluster_frontier_fallback(units: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[str]]:
    """Deterministic offline TF-IDF fallback grouping over dendrogram frontier units."""
    if len(units) < 2:
        return [], [u["id"] for u in units]
    X = cluster_tree.tfidf([u["text"] for u in units])
    k = max(2, min(5, round(len(units) ** 0.5))) if len(units) >= 4 else max(1, len(units) // 2)
    buckets = cluster_tree.group_similar(X, k)
    suggestions: list[dict[str, Any]] = []
    ungrouped: list[str] = []
    seen_labels: set[str] = set()
    for idx, bucket in enumerate(buckets, 1):
        if len(bucket) < 2:
            ungrouped.extend(units[i]["id"] for i in bucket)
            continue
        cids = [units[i]["id"] for i in bucket if units[i]["kind"] == "node"]
        iids = [units[i]["id"] for i in bucket if units[i]["kind"] == "item"]
        base_label = cluster_tree.cluster_label_from_texts([units[i]["text"] for i in bucket], fallback=f"Group {idx}")
        label = base_label
        suffix = 2
        while label.lower() in seen_labels:
            label = f"{base_label} {suffix}"
            suffix += 1
        seen_labels.add(label.lower())
        suggestions.append({
            "label": label,
            "description": f"Grouped {len(bucket)} related entries by shared terms.",
            "rationale": "Grouped by TF-IDF textual similarity (offline fallback).",
            "child_node_ids": cids,
            "item_ids": iids,
        })
    return suggestions, ungrouped


def _cluster_unit_text_helpers(
    tree: dict[str, Any],
    seed_items: dict[str, dict[str, Any]],
) -> tuple[dict[str, dict[str, Any]], dict[str, list[str]], Any, Any]:
    nodes = tree.get("nodes") or []
    nodes_by_id = {str(n["id"]): n for n in nodes}
    children_by_parent: dict[str, list[str]] = {}
    for n in nodes:
        pid = n.get("parent_id")
        if pid and str(pid) in nodes_by_id:
            children_by_parent.setdefault(str(pid), []).append(str(n["id"]))

    def _item_text(iid: str) -> str:
        s = seed_items.get(iid) or {}
        txt = _one_line_prompt_text(s.get("text") or iid, 280)
        meta = " ".join(filter(None, [_one_line_prompt_text(s.get("source_title") or "", 80), str(s.get("year") or "")]))
        return f"{txt} ({meta})" if meta else txt

    def _node_text(node: dict[str, Any]) -> str:
        sub_items = synthesis._collect_subtree_items(nodes_by_id, children_by_parent, str(node["id"]))
        reps = [_one_line_prompt_text((seed_items.get(iid) or {}).get("text") or iid, 160) for iid in sub_items[:3]]
        parts = [str(node.get("label") or "")]
        if node.get("description"):
            parts.append(_one_line_prompt_text(node["description"], 180))
        if reps:
            parts.append("examples: " + "; ".join(reps))
        return " | ".join(filter(None, parts))

    return nodes_by_id, children_by_parent, _item_text, _node_text


def _drop_selected_descendants(
    nodes_by_id: dict[str, dict[str, Any]],
    selected_nodes: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    selected_set = {str(n["id"]) for n in selected_nodes}
    out: list[dict[str, Any]] = []
    for n in selected_nodes:
        cur = n.get("parent_id")
        seen: set[str] = {str(n["id"])}
        has_selected_anc = False
        while cur:
            scur = str(cur)
            if scur in selected_set:
                has_selected_anc = True
                break
            if scur in seen or scur not in nodes_by_id:
                break
            seen.add(scur)
            cur = nodes_by_id[scur].get("parent_id")
        if not has_selected_anc:
            out.append(n)
    return out


def _select_merge_frontier(
    cl: dict[str, Any],
    nodes_by_id: dict[str, dict[str, Any]],
    *,
    node_ids: list[str] | None = None,
    item_ids: list[str] | None = None,
) -> tuple[list[dict[str, Any]], list[str]]:
    tree = cl["tree"]
    seed_items = cl["seed_items"]
    nodes = tree.get("nodes") or []
    dropped_set = set(tree.get("dropped_ids") or [])
    if node_ids is not None or item_ids is not None:
        eligible_nodes = [nodes_by_id[nid] for nid in dict.fromkeys(node_ids or []) if nid in nodes_by_id]
        eligible_nodes = _drop_selected_descendants(nodes_by_id, eligible_nodes)
        eligible_items = [iid for iid in dict.fromkeys(item_ids or []) if iid in seed_items and iid not in dropped_set]
        return eligible_nodes, eligible_items
    top_nodes = [n for n in nodes if not n.get("parent_id")]
    if len(top_nodes) >= 2:
        return top_nodes, []
    if len(top_nodes) == 1 and cl["ungrouped_ids"]:
        return top_nodes, list(cl["ungrouped_ids"])
    return [], list(cl["ungrouped_ids"])


def _format_previous_groups(previous_groups: list[dict[str, Any]] | None, *, include_nodes: bool) -> str:
    if not previous_groups:
        return ""
    prev_lines: list[str] = []
    for pg in previous_groups[:12]:
        if not isinstance(pg, dict):
            continue
        plbl = _one_line_prompt_text(pg.get("label") or pg.get("name") or "Group", 100)
        members = [*(pg.get("child_node_ids") or []), *(pg.get("item_ids") or [])] if include_nodes else list(pg.get("item_ids") or [])
        pmem = ", ".join(str(x) for x in members[:12])
        prev_lines.append(f"- {plbl}: [{pmem}]")
    if not prev_lines:
        return ""
    hint = (
        "Previously suggested/rejected groupings (DO NOT repeat these; propose a genuinely different alternative grouping):"
        if include_nodes
        else "Previously suggested/rejected groupings (DO NOT repeat these; propose a genuinely alternative organization):"
    )
    return f"\n{hint}\n<previous-groups>\n{escape_prompt_tags(chr(10).join(prev_lines))}\n</previous-groups>\n"


def _suggest_cluster_units(
    ws: Any,
    ref: str,
    *,
    include_nodes: bool,
    node_ids: list[str] | None = None,
    item_ids: list[str] | None = None,
    prompt: str = "",
    previous_groups: list[dict[str, Any]] | None = None,
    model: str | None = None,
    allow_llm: bool = True,
    runner: Any = None,
) -> dict[str, Any]:
    """Unified merge/grouping suggestion engine backing online LLM and offline TF-IDF wrappers."""
    clean_model = parse_model_spec(model) if allow_llm else None
    cl = synthesis.get_cluster(ws, ref)
    tree = cl["tree"]
    seed_items = cl["seed_items"]
    nodes = tree.get("nodes") or []
    nodes_by_id, _, _item_text, _node_text = _cluster_unit_text_helpers(tree, seed_items)

    if include_nodes:
        eligible_nodes, eligible_items = _select_merge_frontier(
            cl, nodes_by_id, node_ids=node_ids, item_ids=item_ids
        )
        short_note = "Need at least 2 nodes or items to suggest a merge."
    else:
        dropped_set = set(tree.get("dropped_ids") or [])
        eligible_nodes = []
        if item_ids is not None and len(item_ids) > 0:
            eligible_items = [iid for iid in dict.fromkeys(item_ids) if iid in seed_items and iid not in dropped_set]
        else:
            eligible_items = list(cl["ungrouped_ids"])
        short_note = "Need at least 2 items to suggest groupings."

    if len(eligible_nodes) + len(eligible_items) < 2:
        return {
            "suggestions": [],
            "ungrouped_ids": [str(n["id"]) for n in eligible_nodes] + eligible_items,
            "llm_used": False,
            "model": None,
            "note": short_note,
        }

    eff_model: str | None = None
    oc_ok = False
    if allow_llm and runner is not None:
        eff_model, oc_ok = runner._helper_model_and_status(clean_model, check_opencode=True, prefer_primary=True)

    if oc_ok and runner is not None:
        valid_node_ids = {str(n["id"]) for n in eligible_nodes}
        valid_item_ids = set(eligible_items)
        prev_ctx = _format_previous_groups(previous_groups, include_nodes=include_nodes)
        guidance = (
            f"\nUser guidance:\n<user-guidance>\n{escape_prompt_tags(prompt.strip()[:1000])}\n</user-guidance>\n"
            if (prompt or "").strip()
            else ""
        )
        if include_nodes:
            frontier_lines = [
                f"- [NODE id={n['id']}] label={_one_line_prompt_text(n['label'], 120)!r} | {_node_text(n)}"
                for n in eligible_nodes[:60]
            ] + [f"- [ITEM id={iid}] {_item_text(iid)}" for iid in eligible_items[:60]]
            full_prompt = (
                f"You are proposing the next higher-level groupings in a research dendrogram for cluster "
                f"{_one_line_prompt_text(cl['title'], 120)!r} (item type: {tree['item_type']}).\n"
                f"{prev_ctx}{guidance}"
                "Rules:\n"
                "- Combine 2 or more closely related NODEs and/or ITEMs into each higher-level group.\n"
                "- Leave genuine outliers ungrouped (do NOT force unrelated entries together).\n"
                "- Put NODE IDs in `child_node_ids` and ITEM IDs in `item_ids` (use ONLY exact IDs from <frontier>).\n"
                "- Never assign the same ID to more than one group.\n"
                "- Give each group a concise label, a 1-sentence description, and a brief rationale.\n"
                'Return ONLY a JSON object: {"suggestions": [{"label": "...", "description": "...", "rationale": "...", '
                '"child_node_ids": ["..."], "item_ids": ["..."]}]}.\n\n'
                f"<frontier>\n{escape_prompt_tags(chr(10).join(frontier_lines))}\n</frontier>"
            )
            session_title = "Suggest dendrogram merge"
            where = "suggest_cluster_merge"
        else:
            item_lines = [f"- [ITEM id={iid}] {_item_text(iid)}" for iid in eligible_items[:60]]
            existing_ctx = ""
            if nodes:
                existing_names = "\n".join(
                    f"- {_one_line_prompt_text(n['label'], 120)} (L{n.get('level', 1)})" for n in nodes[:40]
                )
                existing_ctx = f"\nExisting cluster groups (for context):\n<existing-groups>\n{escape_prompt_tags(existing_names)}\n</existing-groups>\n"
            full_prompt = (
                f"You are grouping research items into cohesive themes for dendrogram cluster "
                f"{_one_line_prompt_text(cl['title'], 120)!r} (item type: {tree['item_type']}).\n"
                f"{existing_ctx}{prev_ctx}{guidance}"
                "Rules:\n"
                "- Group 2 or more closely related items from <items> into each theme.\n"
                "- Leave outliers ungrouped if they do not fit cleanly.\n"
                "- Use ONLY exact IDs from <items> in `item_ids`; never assign the same ID to multiple groups.\n"
                "- Give each group a concise label, a 1-sentence description, and a brief rationale.\n"
                'Return ONLY a JSON object: {"suggestions": [{"label": "...", "description": "...", "rationale": "...", '
                '"item_ids": ["..."]}]}.\n\n'
                f"<items>\n{escape_prompt_tags(chr(10).join(item_lines))}\n</items>"
            )
            session_title = "Suggest dendrogram grouping"
            where = "suggest_cluster_grouping"

        try:
            parsed = runner._run_oneshot_json(session_title, full_prompt, model=eff_model, agent="helper")
        except (AgentDown, AgentHTTPError, NotSandboxed, TimeoutError, OSError, queue.Empty, Exception):  # noqa: BLE001
            parsed = None

        if isinstance(parsed, dict) and isinstance(parsed.get("suggestions"), list):
            used_nodes: set[str] = set()
            used_items: set[str] = set()
            out_sugs: list[dict[str, Any]] = []
            for raw_s in parsed["suggestions"][:20]:
                if not isinstance(raw_s, dict):
                    continue
                label = " ".join(str(raw_s.get("label") or raw_s.get("name") or "").split())[:120]
                if not label:
                    continue
                raw_cids = raw_s.get("child_node_ids") if (include_nodes and isinstance(raw_s.get("child_node_ids"), list)) else []
                raw_iids = raw_s.get("item_ids") if isinstance(raw_s.get("item_ids"), list) else []
                cids: list[str] = []
                iids: list[str] = []
                for tok in [*raw_cids, *raw_iids]:
                    s = str(tok or "").strip()
                    if include_nodes and s in valid_node_ids and s not in used_nodes and s not in cids:
                        cids.append(s)
                    elif s in valid_item_ids and s not in used_items and s not in iids:
                        iids.append(s)
                if len(cids) + len(iids) < 2:
                    continue
                if cids and synthesis._has_ancestor_descendant_pair(nodes_by_id, cids):
                    continue
                desc = " ".join(str(raw_s.get("description") or "").split())[:300]
                rat = " ".join(str(raw_s.get("rationale") or "").split())[:300]
                try:
                    refuse_remote({"label": label, "description": desc, "rationale": rat}, where=where)
                except ValueError:
                    continue
                used_nodes.update(cids)
                used_items.update(iids)
                out_sugs.append({
                    "label": label,
                    "description": desc,
                    "rationale": rat,
                    "child_node_ids": cids,
                    "item_ids": iids,
                })
            remaining = [str(n["id"]) for n in eligible_nodes if str(n["id"]) not in used_nodes] + [
                iid for iid in eligible_items if iid not in used_items
            ]
            return {
                "suggestions": out_sugs,
                "ungrouped_ids": remaining,
                "llm_used": True,
                "model": eff_model,
            }

    units = [
        {"id": str(n["id"]), "kind": "node", "text": _node_text(n)}
        for n in eligible_nodes
    ] + [
        {"id": iid, "kind": "item", "text": _item_text(iid)}
        for iid in eligible_items
    ]
    fallback_sugs, remaining = _cluster_frontier_fallback(units)
    return {
        "suggestions": fallback_sugs,
        "ungrouped_ids": remaining,
        "llm_used": False,
        "model": None,
        "note": "Offline TF-IDF fallback used (OpenCode unavailable).",
    }


class ClusteringHelperMixin:
    """Mixin implementing LLM + offline TF-IDF dendrogram merge and grouping suggestions."""

    _cluster_frontier_fallback = staticmethod(_cluster_frontier_fallback)
    _cluster_unit_text_helpers = staticmethod(_cluster_unit_text_helpers)
    _drop_selected_descendants = staticmethod(_drop_selected_descendants)
    _select_merge_frontier = staticmethod(_select_merge_frontier)

    def suggest_cluster_merge(
        self,
        ref: str,
        *,
        node_ids: list[str] | None = None,
        item_ids: list[str] | None = None,
        prompt: str = "",
        previous_groups: list[dict[str, Any]] | None = None,
        model: str | None = None,
    ) -> dict[str, Any]:
        """Suggest next-level dendrogram merges over top-level nodes and/or items (LLM with offline TF-IDF fallback)."""
        return _suggest_cluster_units(
            self.ws,
            ref,
            include_nodes=True,
            node_ids=node_ids,
            item_ids=item_ids,
            prompt=prompt,
            previous_groups=previous_groups,
            model=model,
            allow_llm=True,
            runner=self,
        )

    def suggest_cluster_grouping(
        self,
        ref: str,
        *,
        item_ids: list[str] | None = None,
        prompt: str = "",
        previous_groups: list[dict[str, Any]] | None = None,
        model: str | None = None,
    ) -> dict[str, Any]:
        """Suggest thematic groupings for ungrouped (or specified) cluster items, optionally avoiding previous rejected groups."""
        return _suggest_cluster_units(
            self.ws,
            ref,
            include_nodes=False,
            item_ids=item_ids,
            prompt=prompt,
            previous_groups=previous_groups,
            model=model,
            allow_llm=True,
            runner=self,
        )


def offline_suggest_cluster_merge(
    ws: Any,
    ref: str,
    *,
    node_ids: list[str] | None = None,
    item_ids: list[str] | None = None,
) -> dict[str, Any]:
    """Deterministic offline TF-IDF merge suggestion when no AgentRunner is attached."""
    return _suggest_cluster_units(
        ws,
        ref,
        include_nodes=True,
        node_ids=node_ids,
        item_ids=item_ids,
        allow_llm=False,
    )


def offline_suggest_cluster_grouping(
    ws: Any,
    ref: str,
    *,
    item_ids: list[str] | None = None,
) -> dict[str, Any]:
    """Deterministic offline TF-IDF grouping suggestion when no AgentRunner is attached."""
    return _suggest_cluster_units(
        ws,
        ref,
        include_nodes=False,
        item_ids=item_ids,
        allow_llm=False,
    )

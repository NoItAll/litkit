---
name: lit-propose-clusters
description: Use when proposing dendrogram cluster labels or groupings (/propose clusters|rq-clusters or Synth clustering requests).
---
Input: `clusters [--in <scope>] [--name <existing>] [--relabel]` | `rq-clusters [--in <scope>] [--name <existing>] [--relabel]`.

Follow `AGENTS.md` invariants (skip manuscripts, `retracted`, and `✗` items; never overwrite `owner == "human"` cluster nodes or labels).

## Procedure
1. Inspect `litkit_workspace_list(kind="clusters")` and active in-scope entries (`litkit_k_read`, `litkit_source_get`).
   - Clusters store a selectable `item_type` (`finding`, `cited`, `synthesized`, `model:explanation`, `model:process`, `question`, `custom:<slug>`, `future_work_questions`, or legacy `claims`/`quotes`/`rqs`) and a hierarchical dendrogram in `tree_json` (v2 multi-level `nodes`, `seed_ids`, `dropped_ids`, synced to `groups_json`).
2. Propose concise node/group/title labels via `litkit_propose(kind="cluster_label")` (respecting `owner == "human"` labels; re-propose existing agent labels only when `--relabel` is given), or return proposed multi-level groupings if no cluster exists yet.

Report proposed cluster labels/IDs, counts, and skipped human-owned labels concisely.

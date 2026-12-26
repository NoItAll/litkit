---
name: lit-propose-clusters
description: Use when proposing cluster labels or groupings (/propose clusters|rq-clusters or Synth clustering requests).
---
Input: `clusters [--in <scope>] [--name <existing>] [--relabel]` | `rq-clusters [--in <scope>] [--name <existing>] [--relabel]`.

Follow `AGENTS.md` invariants (skip manuscripts, `retracted`, and `✗` items; never overwrite `owner == "human"` cluster labels).

## Procedure
1. Inspect `litkit_workspace_list(kind="clusters")` and active in-scope items (`litkit_k_read`, `litkit_source_get`):
   - `claims`: active `cited`, `finding`, `synthesized`, and `model` items (never `question`).
   - `quotes`: backing or labelled quotes.
   - `rq-clusters`: `owner == "human"` `rq-` items only.
2. Propose concise group/title labels via `litkit_propose(kind="cluster_label")` (respecting human labels; re-propose existing agent labels only when `--relabel` is given), or return proposed groupings if no cluster exists yet.

Report proposed cluster labels/IDs, counts, and skipped human-owned labels concisely.

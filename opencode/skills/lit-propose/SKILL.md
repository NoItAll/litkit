---
name: lit-propose
description: Propose Synth-safe cross-paper syntheses, explanations/processes, workspace questions, cluster labels, RQ comparisons, and targeted focus summaries.
---
Input: `question [--in <scope>]` | `model [--in <scope>]` | `compare <rq-id> [--in <scope>]`
| `clusters [--in <scope>] [--name <existing>] [--relabel]`
| `rq-clusters [--in <scope>] [--name <existing>] [--relabel]`
| `summary --focus "<text>" [--in <scope>] [--force]` | synthesized findings (`sf-`) in Synth chat.

Follow `AGENTS.md` invariants & concept boundaries (skip manuscripts, `retracted`, and `✗` items; never overwrite `owner == "human"` records — submit `litkit_propose` with a concrete `reason`).

## Modes
- **Synthesized findings (`sf-`)**: create cross-paper claims backed by ≥2 active items via `litkit_k_add(kind="synthesized", statement, supports, contests?, answers?, review_id?, grade?)`. When synthesizing for a literature review, pass `review_id` (from `<ask-scope>` or `litkit_review_grid`) and link `answers: [rq-...]` whenever the review's `questions` reference workspace `rq-` IDs. Synth chat `project_id` auto-attaches server-side.
- **`model [--in <scope>]`**: synthesize active in-scope claims into one explanation or process via `litkit_k_add(kind="model", model_type="explanation"|"process", statement, predicts?, scope_text, supports, contests, grade)` (stop if evidence is insufficient). Suggest `/verify` on the new `mo-` ID.
- **`question [--in <scope>]`**: inspect `litkit_workspace_list(kind="questions")` and `rq_tracking`, contested pairs, `future-work` quotes, and gaps; propose workspace `rq-` items via `litkit_k_add(kind="question", statement, expected_answer, quote_ids)` without answering them.
- **`clusters` / `rq-clusters`**: inspect `litkit_workspace_list(kind="clusters")` and active in-scope items (`claims` = active `cited`/`finding`/`synthesized`/`model`, never `question`; `quotes` = backing/labelled quotes; `rq-clusters` = `owner == "human"` `rq-` items only). Propose concise group/title labels via `litkit_propose(kind="cluster_label")` (respecting human labels), or return proposed groupings if no cluster exists.
- **`summary --focus "<text>" [--in <scope>] [--force]`**: write grounded 2–4 sentence leads via `litkit_paper_summary_set` for in-scope sources, skipping human summaries and existing agent summaries unless `--force`.
- **`compare <rq-id> [--in <scope>]`**: start with `litkit_compare_show(rq_id)`.
  - Candidates: listed ones; if a type has none, add in-scope typed `mo-` (`litkit_k_read(kind="model", active_only=true)`) and `mt-` (`litkit_workspace_list(kind="methods")`) addressing the RQ. Reuse listed capability names exactly; add new ones only if asked by the RQ (≤ 5 per type, with description). Explanations always get `Coherence`.
  - Fill empty/agent `○` cells via `litkit_compare_set` (one call per cell) after reading candidate sources and active claims. Prefer `fn-` as evidence (`q-`/`fa-` only shows stated). For `Coherence`, cite passages that fit or contradict. Never cite critiques.
  - Methods: copy `result`, `metric`, `dataset`, `setting` verbatim; never convert, average, or rank.
  - `not_addressed` only after reading for it (state what you read in `note`); leave unsure/unread empty; never use general knowledge or pick a winner. Skip `✗` and `owner == "human"` cells unless contradicted by new evidence (becomes a proposal).

Report recorded/proposed IDs, counts, and skipped human-owned records concisely.

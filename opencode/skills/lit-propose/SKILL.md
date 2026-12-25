---
name: lit-propose
description: Propose review screening/cells, workspace questions, RQ answers, comparisons of candidates for an RQ, explanations or processes, cluster labels, targeted summaries, or claims from point-checked notes.
---
Input: `inclusion --review <name>` | `cells --review <name>` | `question [--in <scope>]`
| `answers <rq-id> [--in <scope>]` | `compare <rq-id> [--in <scope>]` | `model [--in <scope>]`
| `clusters [--in <scope>] [--name <existing analysis>] [--relabel]`
| `rq-clusters [--in <scope>] [--name <existing analysis>] [--relabel]`
| `summary --focus "<text>" [--in <scope>] [--force]` | `claims --note <slug>`.

## Invariants
- All writes start `owner: "agent"`, `check_state: "unchecked"` (`○`). Never overwrite, unlink, or drop any `owner == "human"` record (even if `expired` `↻`) — submit `litkit_propose` (`edit|link|drop|inclusion|refinement|cluster_label`) with a concrete `reason`.
- Skip manuscripts (`kind: "manuscript"`) and inactive items (`retracted` or `✗` rejected) everywhere.
- Concept boundaries:
  - **`model` (`mo-`)**: an **explanation** (how things relate, and why) or a **process** (what to do, in which order); set `model_type`. **Never** an AI/ML model or architecture (GPT-4, BERT, a Transformer).
  - **`question` (`rq-`)**: a workspace-level open research question across papers (distinct from a single paper's `pq-`).
  - **`synthesized` (`sf-`)**: a cross-paper claim backed by ≥2 source items (`supports`).
  - **`finding` (`fn-`) / `cited` (`fa-`)**: single-source own result vs. claim attributed to a cited work (`about_work_id`).

## Modes
- **`inclusion --review <name>`**: inspect `litkit_review_grid` and `litkit_source_get`; honor `review.scope.collections` when present in `litkit_review_grid` to restrict candidates to the review's collection scope. For unscreened in-scope non-manuscript sources only (skipping all existing human or agent decisions), read the opening lines via `litkit_source_read(file="raw.md", start_line=1, end_line=80)` to inspect title and abstract against the review's RQs and criteria (when in doubt, choose `"include"`), and call `litkit_review_include(decision="include"|"exclude", reason=...)` with a 1–2 sentence explanation using verbatim wording from the abstract whenever possible.
- **`cells --review <name>`**: for human-included rows in `litkit_review_grid`, fill missing/agent-owned PICOTS `profile` columns (empirical/reviews only, quote-backed), `effect` columns (`litkit_k_add(kind="finding", review_id, review_col, stance, answers?, quote_ids)` or `litkit_paper_rq_coverage(coverage="not_addressed")` when absent; revise `✗` agent cells via `litkit_k_set`), and, when `review.appraisal` is on, critiques of the included papers (`lit-read`, `--only critique`).
- **`model [--in <scope>]`**: synthesize active in-scope claims into one explanation or process via `litkit_k_add(kind="model", model_type, statement, predicts?, scope_text, supports, contests, grade)` (stop if evidence is insufficient). Suggest or invoke `verifier` on the new `mo-` ID.
- **`question [--in <scope>]`**: inspect `litkit_workspace_list(kind="questions")`, `litkit_workspace_list(kind="rq_tracking")`, contested pairs, `future-work` quotes, and gaps; propose grouped workspace `rq-` items via `litkit_k_add(kind="question", statement, expected_answer, quote_ids)` without answering them.
- **`clusters` / `rq-clusters`**: inspect `litkit_workspace_list(kind="clusters")` and active in-scope items (`claims` = active `cited`/`finding`/`synthesized`/`model`, never `question`; `quotes` = backing/labelled quotes; `rq-clusters` = `owner == "human"` `rq-` items only). Propose concise group/title labels on existing clusters via `litkit_propose(kind="cluster_label")` (respecting human labels), or return proposed groupings if no cluster exists yet.
- **`summary --focus "<text>" [--in <scope>] [--force]`**: write grounded 2–4 sentence leads via `litkit_paper_summary_set` for in-scope sources, skipping human-owned summaries and existing agent summaries unless `--force`.
- **`answers <rq-id> [--in <scope>]`**: load `lit-read` and apply its `--for <rq-id>` steps to each in-scope non-manuscript source without a coverage record, or with a `rejected` one (you cannot replace that; its `check_note` says what was wrong, so report your new reading). Report two groups, findings (those with a linked aim first) and cited claims, then interview passages.
- **`compare <rq-id> [--in <scope>]`**: what each candidate (explanation, process, or method) can do for the question. Start with `litkit_compare_show`.
  - Candidates: those listed; if a type has none, add in-scope typed `mo-` items (`litkit_k_read`) and methods (`litkit_workspace_list(kind="methods")`) that address the question. Capabilities: reuse listed names exactly; add a new one only if the question itself asks for it, at most 5 per type, with a description of when it is met. Explanations always get `Coherence`.
  - Fill empty and your own `○` cells with `litkit_compare_set`, one call per cell, after reading the candidate's sources and the active claims about it. Prefer a finding (`fn-`) as evidence; a passage or cited claim shows only what is *stated*. For `Coherence`, cite passages that fit together or contradict each other. Critiques are never evidence.
  - Methods: copy `result`, `metric`, `dataset`, `setting` as printed. Never convert, average, or rank them.
  - `not_addressed` only after reading for it, with a `note` on what you read. Not sure, or not read: leave the cell empty. Never fill a cell from general knowledge, and never name a best candidate.
  - Skip `✗` cells and those with `owner: "human"` unless new evidence contradicts them; your value then becomes a proposal.
- **`claims --note <slug>`**: inspect `litkit_note_read(note_ref="<slug>")` marks (`supported`, `implied`, `partly`; without `stale: true`; not already extracted). Re-read backing passages, verify quotes, and propose matching claims via `litkit_k_add` with `from_note_id` and `from_text` (one source → `fn-`/`fa-`; ≥2 sources → `sf-`; explanation or process → `mo-`; open gap → `rq-`). Skip unsupported deductions or duplicates; suggest `/verify` on new IDs.

Report recorded/proposed IDs, counts, and skipped human-owned records concisely.

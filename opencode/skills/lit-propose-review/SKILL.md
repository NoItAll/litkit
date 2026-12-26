---
name: lit-propose-review
description: Propose literature-review screening inclusions, review grid cells, cross-source RQ answers, and claims extracted from point-checked notes (build agent only).
---
Input: `inclusion --review <name>` | `cells --review <name>` | `answers <rq-id> [--in <scope>]` | `claims --note <slug>`.

Follow `AGENTS.md` invariants & concept boundaries (skip manuscripts, `retracted`, and `✗` items; never overwrite `owner == "human"` records — submit `litkit_propose`).

## Modes
- **`inclusion --review <name>`**:
  1. Call `litkit_review_grid(review_ref="<name>", view="rows")` and `litkit_source_get()`.
  2. When `review.scope.collections` is non-empty, call `litkit_workspace_list(kind="collections")` to expand each scoped parent collection to all its descendant sub-collections (matching `path` prefix / `parent_id` chain) so papers in sub-collections are included as candidates.
  3. For unscreened in-scope non-manuscript sources only (skip all existing human or agent decisions in `inclusions`), read opening lines via `litkit_source_read(ref, file="raw.md", start_line=1, end_line=80)` to inspect title and abstract against `question_labels` and `review.criteria` (when in doubt, choose `"include"`).
  4. Record each decision via `litkit_review_include(review_ref, source_ref, decision="include"|"exclude", reason=...)` with a 1–2 sentence explanation using verbatim wording from the abstract whenever possible.
- **`cells --review <name>`**:
  1. Inspect `litkit_review_grid(review_ref="<name>", view="rows")` (paginate with `offset`/`limit` if `rows_pagination.truncated` is true).
  2. For human-included rows, fill missing or agent-owned PICOTS `profile` columns (empirical/reviews only, quote-backed via `litkit_quote` + `litkit_paper_profile`) and `effect`/RQ columns (`litkit_k_add(kind="finding", review_id, review_col, stance, answers?, quote_ids)` or `litkit_paper_rq_coverage(coverage="not_addressed")` when absent; revise `✗` agent cells via `litkit_k_set`).
  3. When `review.appraisal` is enabled, load `lit-critique` and record paper-level critiques for included papers.
- **`answers <rq-id> [--in <scope>]`**:
  Load `lit-read` and apply its `--for <rq-id>` steps to each in-scope non-manuscript source without a coverage record, or with a `rejected` one (do not overwrite rejected coverage; inspect its `check_note` and report your new reading). Report two groups: findings (linked aim first) and cited claims, then interview passages.
- **`claims --note <slug>`**:
  Inspect `litkit_note_read(note_ref="<slug>")` marks (`supported`, `implied`, `partly`; without `stale: true`; not already extracted). Re-read backing passages, verify verbatim quotes (`litkit_quote`), and propose matching items via `litkit_k_add` with `from_note_id` and `from_text` (one source → `fn-`/`fa-`; ≥2 sources → `sf-`; explanation/process → `mo-`; open gap → `rq-`). Skip unsupported deductions or duplicates; suggest `/verify` on new IDs.

Report recorded/proposed IDs, counts, and skipped human-owned records concisely.

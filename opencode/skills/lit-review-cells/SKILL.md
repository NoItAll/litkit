---
name: lit-review-cells
description: Use for filling literature-review extraction grid cells (/propose cells --review <name>).
---
Input: `cells --review <name>` (`build` only).

Follow `AGENTS.md` invariants & concept boundaries (skip manuscripts, `retracted`, and `✗` items; never overwrite `owner == "human"` records — submit `litkit_propose`).

## Procedure
1. Inspect `litkit_review_grid(review_ref="<name>", view="rows")` (paginate with `offset`/`limit` if `rows_pagination.truncated` is true).
2. For **human-included rows only**, read relevant body/table sections (Results, Discussion, Methods, tables — never the Abstract) via `litkit_source_read` or `read` on `sources/papers/<id>/raw.md` & `tables/*.md` and fill missing or agent-owned columns:
   - **PICOTS `profile` columns** (empirical/reviews only): verify verbatim quotes via `litkit_quote` and record via `litkit_paper_profile`.
   - **`effect` / RQ columns**: verify verbatim quotes via `litkit_quote` and record via `litkit_k_add(kind="finding", review_id, review_col, stance, answers?, quote_ids)` — or `litkit_paper_rq_coverage(coverage="not_addressed")` when absent. Revise `✗` agent cells via `litkit_k_set` after addressing `check_note`.
   - Follow each column's `criteria` (when set on `review.columns`) when extracting cell values.
3. When `review.appraisal` is enabled, load `lit-critique` and record paper-level critiques for included papers.

Report recorded/revised IDs, cell counts, and skipped human-owned records concisely.

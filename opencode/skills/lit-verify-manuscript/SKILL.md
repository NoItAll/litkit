---
name: lit-verify-manuscript
description: Use for batch manuscript dossier evaluation (/verify --manuscript <eval-or-slug> [--only ...] [--citations ...]). Strictly isolates manuscripts from the Research library.
---
Input: `--manuscript <eval-or-slug> [--only <comma-list>] [--full] [--citations <id1,id2,...>]` (`--only` accepts one or comma-separated keys from `citations,quality,results,materials,followup`; `--full` reads full manuscript `raw.md` + `tables/*.md` instead of targeted grep/search).

## Isolation & authority
- Manuscripts & attached materials (`kind: "manuscript"`) live in `sources/manuscripts/` and NEVER enter knowledge items, search, reviews, or viz.
- Read manuscript, attachment, or allowed library files via `litkit_source_read(ref, file="raw.md"|"tables/<name>.md", start_line, end_line)` and `litkit_manuscript_grep(manuscript_ref, pattern)`.
- Rubrics, rubric marks, overall grades, Confirm/Dismiss verdicts, and report exports are **human-only**.

## Evaluation procedure (`verify --manuscript`)
1. Call `litkit_eval_read(eval_ref="<eval>")` to inspect `evaluation` (`doc_type`, `rubric_id`), `manuscript` (`has_body`, `follows_source_id`), `attachments`, `followup_seeds`, `findings`, and `rubric_marks` (`view="rubrics"` lists rubrics).
   - **Read depth**: without `--full` (`search` mode), read short manuscripts (< ~300 lines) whole or use `litkit_manuscript_grep` + targeted `litkit_source_read` ranges; with `--full`, read the full manuscript `raw.md` and `tables/*.md` (and attachments when checking `materials`) without skipping sections.
2. Respect `--only` and `--citations` strictly when given:
   - **`cited_claims`** (`--only citations`): call `litkit_eval_read(view="citations", eval_ref="<eval>", citation_ids=[...])` (passing ONLY `--citations` IDs when given; else focus on in-library unverified occurrences). Read each matched library paper directly (`read` / `litkit_source_read` on `sources/papers/<matched_source_id>/raw.md`, `tables/*.md`, and approved `✓` items via `litkit_k_read`). Verdicts: `supported | overstated | wrong_number | contradicted | not_in_source | not_in_workspace`. Payload: `citation_id`, `page`/`line`, verbatim `thesis_quote`, `cited_source_id`, verbatim `cited_quote`.
   - **`own_results`** (`--only results`, requires `manuscript.has_body`): check abstract, discussion, and conclusions against the manuscript's own results/tables. Verdicts: `not_carried | wrong_number | contradicted | overstated`. Payload: `page`, verbatim `claim_quote`, `result_quote`.
   - **`materials`** (`--only materials`): inspect attachments via `litkit_manuscript_grep` and `litkit_source_read(ref="<att_id>", file="raw.md")`. Verify body quotes/counts/codes against attachments (or, if `has_body == false`, audit artifact/interview quality, guide alignment, and cross-file consistency). Verdicts: `supported | contradicted | wrong_number | misquoted | quality_issue | gap`. Payload: `page`/`line`, `attachment_source_id`, `quote`, `material_quote`.
   - **`quality`** (`--only quality`): tailor rigor to `evaluation.doc_type` (`expose`, `manuscript`/`thesis`, `artifacts`). Cite verbatim `quote` + `page`/`line` (or section for `omission`). Verdicts: `method_gap | overclaim | coherence | omission | clarity`.
   - **`draft_followup`** (`--only followup`, when `followup_seeds` is non-empty): check whether each confirmed prior-draft finding was resolved. Verdicts: `addressed | partly | not_addressed` (include verbatim `quote` unless `not_addressed`).
3. Record findings via `litkit_eval_record(review_id=evaluation.id, category=..., verdict_kind=..., payload={...}, ai_comment="...")` (no forged authority/check keys in `payload`).
4. Report counts by category/verdict and remind the user that rubric marks, overall grade, Confirm/Dismiss verdicts, and GFM export are theirs in Grading Mode.

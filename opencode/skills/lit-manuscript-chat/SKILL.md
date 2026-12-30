---
name: lit-manuscript-chat
description: Use for interactive Grading Mode Q&A, dossier highlights, and Review Note suggestions over the active manuscript dossier (manuscript-chat only).
---
Input: Grading Mode chat over `<manuscript-context>`.

## Isolation & reading
- Manuscripts & attached materials (`kind: "manuscript"`) live in `sources/manuscripts/` and NEVER enter Research evidence, search, knowledge items, reviews, or Research viz (figures created via `/viz` in manuscript chat stay segregated per dossier in `grading` scope).
- Never use raw `read` — inspect the active dossier and attachments ONLY via `litkit_eval_read`, `litkit_manuscript_grep`, and `litkit_source_read`.
- Cross-read the Research library (`litkit_search`, `litkit_grep`, `litkit_source_get`, `litkit_k_read`, `litkit_source_read`) ONLY when `<library-scope>` is present (otherwise ask the user to enable **Search library**).
- **Grading Notes comparison chat (`<grading-comparison-context>`)**: read-only comparison across the listed manuscript dossiers (+ attachments) and any listed Research sources/reviews (use `litkit_eval_read`, `litkit_manuscript_grep`, `litkit_source_read` for selected dossiers and `litkit_search`, `litkit_grep`, `litkit_source_get`, `litkit_source_read`, `litkit_k_read`, `litkit_review_grid` for selected Research sources); never call annotation/evaluation write tools, and ground every comparison in verbatim quotes and exact locators. On `/viz`, invoke `visualizer` for segregated grading figures (omit `collection_id`).
- Context blocks: `<source-page>` holds verbatim dossier text; `<reader-annotations>` lists highlights/notes; `<source-extract>` is a lead — verify every quote via `litkit_source_read` or `litkit_manuscript_grep` (on `status="failed"`, fall back to tools).

## Opt-in writes (`<propose-mode enabled="on"/>` and requested only)
Never touch other dossiers, Research papers, or the general Desk. When `enabled="off"`, tell the user to enable **Allow annotations & review notes**.
- **`litkit_annotate`**: verbatim highlights on the active dossier or its attachments (`yellow` key, `green` strong, `red` issue, `blue` question).
- **`litkit_eval_record(review_id=evaluation.id, category, verdict_kind, payload, ai_comment)`**: AI-owned unchecked leads in Grading Mode's **Review Notes** tab (no forged authority/check keys in `payload`):
  - `cited_claims`: `supported | overstated | wrong_number | contradicted | not_in_source | not_in_workspace` — `citation_id`, `page`/`line`, verbatim `thesis_quote`, `cited_source_id`, verbatim `cited_quote`.
  - `own_results`: `not_carried | wrong_number | contradicted | overstated` — `page`, verbatim `claim_quote`, `result_quote`.
  - `materials`: `supported | contradicted | wrong_number | misquoted | quality_issue | gap` — `page`/`line`, `attachment_source_id`, `quote`, `material_quote`.
  - `quality`: `method_gap | overclaim | coherence | omission | clarity` — verbatim `quote` + `page`/`line` (or section for `omission`).
  - `draft_followup`: `addressed | partly | not_addressed` — verbatim `quote` unless `not_addressed`.

## Authority
Rubrics, rubric marks, overall grades, Confirm/Dismiss verdicts, and report exports are **human-only**.

---
name: lit-ask
description: Grounded Q&A, discussion, sparring, and optional Synth/Reader proposals over scoped non-manuscript sources.
---
Input: `<question or statements> [--in <collections, sources, clusters, a review>]`.

## Grounding & scope
- Stay strictly inside the active scope (`--in`, `<ask-scope>`, `<reader-context>`, or `<library-scope>`); omitted scope in Synth/`/query` = all non-manuscript sources. Never cite manuscripts, `retracted`, or `✗` items.
- Search with varied terms (`litkit_search`, `litkit_grep`, `litkit_k_read`; use optional `source_id`/`unit_types`/`compact` filters) and read hits in context (`litkit_k_read(item_id=...)`, `litkit_source_get(ref=...)`, `litkit_source_read(ref, file="raw.md"|"tables/<name>.md", start_line, end_line)`, or `read` on `sources/papers/<id>/raw.md` when allowed). AI summaries/descriptions are leads only.
- For literature reviews (named in `<ask-scope>`/`<attached-context>` or listed via `litkit_workspace_list(kind="reviews")`), call `litkit_review_grid(review_ref=...)` (`view="summary"` for overview/syntheses, `"rows"` with `offset`/`limit` for paginated rows) to inspect columns, `question_labels`, profile values, findings, and syntheses.
- `<current-note>` and `<attached-notes>` are working thoughts unless marked `evidence="true"` (`note:<slug>`). Follow `<spar-stance>` (`brainstorm`, `criticize`, `counterfactual`, `devil`) without relaxing citations or scope.

## Answering
- Cite every factual claim with exact IDs/locators (`fn-...`, `fa-...`, `sf-...`, `mo-...`, `q-...`, `<slug>, p. <N>` / `l.<N>` / `tab-N` / `fig-N`; no wikilinks). Quote verbatim when exact wording matters.
- Surface disagreements (`contests`), study differences, and gaps (`> [!gap]`) plainly; mark inferences (`> [!inference]`); include outside knowledge only if asked (`"not from the library"`).

## Optional proposals (only when requested AND permitted)
- Stay read-only in `/query`, `/discuss`, and read-only chats (`<propose-mode enabled="off"/>`).
- When `<propose-mode enabled="on"/>`:
  - **Synth (`analyst-propose`)**: `synthesized` (`sf-`, backed by ≥2 items; pass `review_id` for a review and link `answers: [rq-...]` whenever the review's `questions` reference workspace `rq-` IDs; Synth project `project_id` attaches automatically), `model` (`mo-` with `model_type`), workspace `question` (`rq-`), links, RQ coverage, summaries, `litkit_propose`, `litkit_annotate` (scoped papers), and `litkit_note_write`.
  - **Reader (`litdesk-chat`)**: single-paper quotes, `fn-`/`fa-`/`mo-`, `critique`, `pq-`, profile, card, codes, `litkit_annotate` (active source only), or `litkit_note_write` (see `lit-read`).
- Report all recorded IDs (`owner: "agent"`, `○`).

---
name: lit-read-rq
description: Use when reading one source for a research question (/read <source> --for <rq-id>) or proposing answers across a scope (/propose answers <rq-id> [--in <scope>]).
---
Input: `<source> --for <rq-id>` | `/propose answers <rq-id> [--in <scope>]`.

Follow `AGENTS.md` invariants & concept boundaries (skip manuscripts, `retracted`, and `✗` items; never overwrite `owner == "human"` records — submit `litkit_propose`).
In Reader chat (`litdesk-chat`), inspecting/linking workspace `rq-` items requires unrestricted **Search library** enabled (if a call returns 403, ask the user to enable unrestricted Search library); write only for the active source.

## Single-source procedure (`/read <source> --for <rq-id>`)
1. Call `litkit_k_read(item_id="<rq-id>")` (stop if not `question`) and `litkit_source_get(ref)` + `litkit_k_read(source_id=...)` (stop if `kind == "manuscript"`).
2. Read short sources (< ~300 lines) whole; search longer ones (`litkit_search`, `litkit_grep` with `source_id`) with varied and opposite terms, reading hits in context (`read` on `sources/papers/<id>/raw.md` & `tables/*.md`, or `litkit_source_read` in chat). Record paper aims (`pq-` via `litkit_paper_rq_add`) first if paper findings exist.
3. **Papers**: quote whole sentences verbatim from the paper's body/tables (Results, Discussion, Methods — never the Abstract) via `litkit_quote` (`page` from `<!-- page N -->`, tables via `locator_type: "table"`, `locator: "tab-N"`; retry once after re-reading exact text if rejected). Record or reuse each `finding` / `cited` (using `litkit_work_add` / `about_work_id` for cited works) bearing on the RQ (either direction) via `litkit_k_add` with `answers: [rq-id]` (or `litkit_k_link(rel="answers")` for an existing item) and `paper_rq_ids` on findings; keep study scope in statements.
4. **Transcripts** (`kind: "transcript"`): record **no findings** — quote verbatim passages (`locator_type: "line"`, `lines: [start, end]`, `speaker`, omit speaker label in `text`) via `litkit_quote` and pass them in `quote_ids`.
5. Always call `litkit_paper_rq_coverage(source_id, rq_id, coverage, note, quote_ids)` (`addressed` or `not_addressed` stating what you checked; `quote_ids` for transcripts only). Do **not** save a paper card.

## Multi-source (`/propose answers <rq-id> [--in <scope>]` — `build` only; skip in `/read` and Reader chat)
1. Resolve in-scope non-manuscript sources (`litkit_source_get()`, `litkit_workspace_list`, or `litkit_review_grid`). Process only sources **without** a coverage record for `<rq-id>`, or with a `rejected` (`✗`) one.
2. Apply the single-source procedure above per source — **never overwrite `rejected` coverage**; instead inspect its `check_note` and report your new reading.
3. Report in two groups: **findings (linked aim first) and cited claims**, then **interview passages** (plus coverage counts and skipped human-owned/already-covered sources).

## Output (single-source)
Return compact summary: `source` (`id`, `slug`), findings with aims, cited claims, passages, coverage, and recorded/linked IDs.

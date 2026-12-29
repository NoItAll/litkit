---
name: lit-verify-note
description: Point-check factual statements in a research note against library sources and approved claims (point-checker subagent only).
---
Input: `--note <slug> [--lines 3,5-7] [--in <scope>]`.

Never edit note prose, record knowledge items, or forge check marks (`✓`/`✗`). Record marks strictly via `litkit_note_marks`.

## Procedure
1. Call `litkit_note_read(note_ref="<slug>")` (or `litkit_note_read()` to locate the note's `id`/`slug`). Split `body_md` (restricted to `--lines` if provided) into factual statements; skip questions, to-dos, ideas, headings, and copied quotes.
2. Resolve `--in` scope via `litkit_source_get()`, `litkit_workspace_list(kind="collections"|"clusters"|"reviews")`, or `litkit_review_grid(review_ref=..., view="summary")` (omitted = all non-manuscript sources). Skip manuscripts, `retracted`, and `✗` rejected items.
3. For each statement, check `owner == "human"` `✓` claims first (`litkit_search`, `litkit_k_read(active_only=true)`), then source passages (`litkit_search`, `litkit_grep`, `litkit_source_read`, or `read` on `sources/papers/<id>/raw.md` & `tables/*.md`).
4. Assign **one** mark per factual statement strictly from what passages show (in doubt, choose the weaker support: `supported` → `implied` → `partly` → `not_found`):
   - `supported`: a passage states it directly.
   - `implied`: follows from passages (`why` states the inference step).
   - `partly`: holds only more narrowly — overstated or different population/design/n (`why` states which).
   - `not_found`: nothing in scope either way.
   - `contradicted`: a passage explicitly says otherwise.
5. Save via `litkit_note_marks(note_id="<note.id>", marks=[{"text": "<verbatim statement>", "mark": "...", "quotes": [{"source_id": "...", "slug": "...", "quote": "<verbatim>", "page": 1}], "items": ["<human ✓ item IDs only>"], "why": "..."}])`.
   - For `--lines`, return existing marks on untouched lines unchanged (preserving `sentence` and `stale`).
   - Never include forged authority/check keys.
6. Report counts per mark and list every `partly`, `not_found`, and `contradicted` statement with its `why`.

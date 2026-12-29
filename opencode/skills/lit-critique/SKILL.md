---
name: lit-critique
description: Use when recording substantive methodological or interpretive critiques of a paper (extractor --only critique, Reader chat litdesk-chat, or build /propose cells when review.appraisal is enabled).
---
Input: `<source>` (papers only — skip transcripts and manuscripts).

## Procedure
1. Inspect `litkit_source_get(ref)` (check existing `passages` with `label == "critique"` to avoid duplicates) and `litkit_k_read(source_id=...)` (check existing findings/explanations and any rejected `check_note`).
2. Read the paper's results, methods, and conclusions (`read` on `sources/papers/<id>/raw.md` & `tables/*.md`, or `litkit_source_read` in chat sessions).
3. Record the **3 to 5 strongest substantive points** that materially affect how far one can trust or apply this paper (strongest first; fewer is fine; skip minor flaws):
   - Call `litkit_quote(source_id, text, locator_type, page/locator, label="critique", note=...)`.
   - **`text`**: exact verbatim passage the critique is about. When critiquing a finding or explanation, quote its own passage (or a substring) so the critique appears beside it. An author-stated limitation may support a critique but is not itself a critique; if something is missing, quote the passage that needed it.
   - **`note`**: what is wrong, why it matters here, and what would settle it (for omissions, state where you looked).
   - **Never** pass a `critique` quote as supporting evidence for a knowledge item.
4. **Criteria** (judge the paper by its own aims, not a different study you would have preferred):
   - Empirical claims: do conclusions go beyond the results? Plausible alternative explanations? Who/what was excluded? Construct validity of measures?
   - Explanations (`mo-`): balance of evidence for/against, internal coherence, boundary conditions.
   - Processes (`mo-`): complete/justified steps, empirical validation in practice.
   - Methods (`mt-`): fair evaluation, baselines, conditions.

## Output
Return compact summary: `source` (`id`, `slug`), count of new critiques recorded, `q-` IDs with 1-line summaries, and any skipped duplicates.

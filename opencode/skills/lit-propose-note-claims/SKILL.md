---
name: lit-propose-note-claims
description: Use when extracting grounded knowledge claims from a point-checked note (/propose claims --note <slug>).
---
Input: `claims --note <slug>` (`build` only).

Follow `AGENTS.md` invariants & concept boundaries (skip manuscripts, `retracted`, and `✗` items; never overwrite `owner == "human"` records — submit `litkit_propose`).

## Procedure
1. Call `litkit_note_read(note_ref="<slug>")` and inspect point-check marks (`supported`, `implied`, `partly`; without `stale: true`; not already extracted).
2. Re-read backing body passages (Results, Discussion, Methods, tables — never the Abstract) directly via `litkit_source_read` and verify verbatim quotes via `litkit_quote`.
3. Propose matching items via `litkit_k_add` with `from_note_id` and `from_text`:
   - 1 source → `finding` (`fn-`) or `cited` (`fa-`);
   - ≥2 sources → `synthesized` (`sf-`);
   - explanation or process → `model` (`mo-` with `model_type`);
   - open gap → `question` (`rq-`).
4. Skip unsupported deductions or duplicates (check `litkit_k_read`). Suggest `/verify` on the new IDs.

Report recorded/proposed IDs, counts, and skipped marks concisely.

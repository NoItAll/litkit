---
name: lit-propose-compare
description: Use when filling or updating a research-question comparison matrix (/propose compare <rq-id> or Synth comparison requests).
---
Input: `compare <rq-id> [--in <scope>]`.

Follow `AGENTS.md` invariants & concept boundaries (skip manuscripts, `retracted`, and `✗` items; never overwrite `owner == "human"` cells unless contradicted by new evidence — becomes a proposal).

## Procedure
1. Start with `litkit_compare_show(rq_id)`.
2. **Candidates**: use listed ones; if a type has none, add in-scope `mt-` (`litkit_workspace_list(kind="methods")`), custom claim type findings (`litkit_k_read(kind="finding", claim_type="<slug>", active_only=true)` — discovered via `litkit_workspace_list(kind="claim_types")`), and existing typed `mo-` (`litkit_k_read(kind="model", active_only=true)`) addressing the RQ.
3. **Capabilities**: reuse listed capability names exactly; add new ones only if asked by the RQ (≤ 5 per type, with description). Explanations always get `Coherence`.
4. **Cells**: fill empty or agent `○` cells via `litkit_compare_set` (one call per cell) after reading candidate sources' body/tables (Results, Discussion, Methods, tables — never the Abstract; `litkit_source_read`) and active claims (`litkit_k_read`). Prefer `fn-` as evidence (`q-`/`fa-` only shows stated). For `Coherence`, cite passages that fit or contradict. Never cite critiques.
5. **Methods**: copy `result`, `metric`, `dataset`, `setting` verbatim; never convert, average, or rank.
6. **Abstention & protection**: record `not_addressed` only after reading for it (state what you read in `note`); leave unsure/unread empty; never use general knowledge or pick a winner. Skip `✗` and `owner == "human"` cells unless contradicted by new evidence (becomes a proposal).

Report recorded/proposed IDs, cell counts, and skipped human-owned records concisely.

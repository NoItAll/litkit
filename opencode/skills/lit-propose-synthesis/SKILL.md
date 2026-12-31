---
name: lit-propose-synthesis
description: Use when proposing cross-paper synthesized findings (sf-), explanation/process models (mo-), or open workspace research questions (rq-) in Synth chat or /propose question|model.
---
Input: `question [--in <scope>]` | `model [--in <scope>]` | synthesized findings (`sf-`) in Synth chat.

Follow `AGENTS.md` invariants & concept boundaries (skip manuscripts, `retracted`, and `✗` items; never overwrite `owner == "human"` records — submit `litkit_propose` with a concrete `reason`). Base `synthesized` (`sf-`) and `model` (`mo-`) items on **pre-extracted claims of a sensible category** (e.g., `finding`, `cited`, matching custom claim types — never questions/critiques) and/or verbatim passages from the papers' **Results/Discussion** sections — **never on abstracts**.

## Modes
- **Synthesized items (`sf-` or `synthesized=true`)**: create cross-paper claims backed by ≥2 active items via `litkit_k_add(kind="synthesized", statement, claim_type?, supports, contests?, answers?, review_id?, grade?)`. Attach `claim_type` (`future-work`, `limitation`, `assumption`, `definition`, or a workspace custom claim type slug) when synthesizing those types, or set `synthesized=true` on `kind="question"` for a synthesized open question. When synthesizing for a literature review, pass `review_id` (from `<ask-scope>` or `litkit_review_grid`) and link `answers: [rq-...]` whenever the review's `questions` reference workspace `rq-` IDs. Synth chat `project_id` auto-attaches server-side.
- **`model [--in <scope>]`**: synthesize active in-scope claims (`litkit_k_read`, `litkit_search`) into one explanation or process via `litkit_k_add(kind="model", model_type="explanation"|"process", statement, predicts?, scope_text, supports, contests, grade)` (never AI/ML models; stop if evidence is insufficient). Suggest `/verify` on the new `mo-` ID.
- **`question [--in <scope>]`**: inspect `litkit_workspace_list(kind="questions")`, `rq_tracking`, contested pairs, `future-work` quotes, and gaps; propose workspace `rq-` items via `litkit_k_add(kind="question", statement, expected_answer, quote_ids)` reusing existing `quote_ids`, without answering them.

Report recorded/proposed IDs, counts, and skipped human-owned records concisely.

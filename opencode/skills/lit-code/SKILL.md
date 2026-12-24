---
name: lit-code
description: Perform hierarchical qualitative coding (up to 3 tiers, leaf-only) of interview transcripts or papers into a codebook in deductive, style-guided, or hybrid mode without overwriting human decisions.
---
Input: `<codebook> [--mode deductive|style-guided|hybrid] [--in <scope>] [--source <slug|id>]`.
Default mode: `style-guided` when the codebook already has codes, or `hybrid` if the codebook is empty.
Rules: `AGENTS.md` ("Non-negotiable rules", "Grounding & vocabulary"). Every code node and code assignment written by
an agent starts as `owner: "agent"`, `check_state: "unchecked"` (`○`). Never overwrite or delete any `owner == "human"`
code or assignment — use `litkit_propose(kind="edit"|"drop", target_type="code_node"|"code_assignment", ...)` (for
`target_type="code_assignment"`, `target_id` must be `"<code_id>:<quote_id>"`) if suggesting a change to a human-owned
code. Skip manuscripts (`kind: "manuscript"`) everywhere.

## 0. Inspect codebook & target sources
1. Call `litkit_code_read(codebook_ref="<codebook>", view="style")` (and `litkit_code_read()` if the slug is ambiguous). Study:
   - `codes`: each node's `id`, `parent_id`, `depth` (`1..3`), `is_leaf`, `path`, `definition`, `owner`, and `examples`;
   - `human_examples`: how the user delimits passages and applies codes;
   - `rejected_examples`: previously `✗` rejected AI codings and their `check_note` — never repeat these mistakes.
2. Resolve target non-manuscript sources via `litkit_source_get()` (honoring `--source` or `--in` collection/study/slug
   filters; prefer `kind == "transcript"` when no filter is specified and transcripts exist, otherwise all matching sources).
3. For each target source, inspect `litkit_code_read(codebook_ref="<codebook>", source_id="<source_id>")` so you never
   duplicate existing human or agent assignments on the same passage.

## 1. Mode rules
- **`deductive`** (closed codebook):
  - Assign passages **strictly** to existing leaf codes (`is_leaf == true`).
  - **NEVER** call `litkit_code_node_add`. Leave passages uncoded if no existing leaf code fits its definition.
- **`style-guided`** (match user scheme & examples):
  - Follow `max_depth_used` (2 or 3 tiers, never > 3), `avg_code_words`, code definitions, and `human_examples`.
  - Strongly prefer reusing existing leaf codes whenever a passage fits their definition/examples.
  - Call `litkit_code_node_add` ONLY when a clear, recurring passage does not fit any existing leaf code — placing the
    new leaf under an existing non-leaf parent category/subcategory (never under a leaf that already has coded passages!).
- **`hybrid`** (deductive + inductive):
  - First apply all fitting existing leaf codes (`is_leaf == true`).
  - For genuinely emergent themes not covered by the codebook, propose new Tier-1 categories, Tier-2 subcategories/codes,
    and optional Tier-3 sub-codes (strictly `depth <= 3`) via `litkit_code_node_add` with concise, clear `definition`
    coding rules, then assign verbatim quotes strictly to the new leaf codes.

## 2. Read & code each source
1. Read `sources/papers/<source_id>/raw.md` in full for transcripts (or targeted sections for long papers).
2. Select meaningful, self-contained verbatim passages (avoid overly long whole-page dumps or fragmented 2-word clips).
3. Ground each passage first via `litkit_quote`:
   - Transcripts: `{"source_id": "...", "text": "<exact verbatim text>", "locator_type": "line", "lines": [start, end], "speaker": "<speaker>"}`
   - Papers: `{"source_id": "...", "text": "<exact verbatim text>", "locator_type": "page", "page": N}`
   If `litkit_quote` rejects a passage as non-verbatim, re-read the exact lines in `raw.md` and retry once.
4. Assign the returned `quote_id` strictly to one or more **leaf** codes (`is_leaf == true`) via:
   `litkit_code_assign(codebook_ref="<codebook>", quote_id="q-...", code_id="cd-...", note="<brief 1-line rationale>")`.
   Multi-coding (assigning the same quote to 2+ leaf codes) is allowed when distinct themes genuinely co-occur.
5. **Strict hierarchy invariants**:
   - Maximum depth is **3 tiers** (Tier 3 is optional).
   - Assignments go **ONLY to leaf codes** (`is_leaf == true`).
   - Never add a child under a code node that already has coded passages (suggest reorganization via `litkit_propose` instead).

## 3. Return a compact summary
Return ONLY:
- Codebook slug, mode (`deductive | style-guided | hybrid`), and sources processed
- Counts: new assignments recorded, new codes proposed (with tier & path), quotes skipped/already coded
- Brief note on any ambiguous passages or suggested codebook refinements (pointing to any `litkit_propose` IDs).

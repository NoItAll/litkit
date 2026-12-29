---
name: lit-code
description: Hierarchical qualitative coding (up to 3 tiers, leaf-only) of transcripts or papers in deductive, style-guided, or hybrid mode without overwriting human decisions.
---
Input: `<codebook> [--mode deductive|style-guided|hybrid] [--in <scope>] [--source <slug|id>]`.
Default mode: `style-guided` if the codebook already has codes, else `hybrid`. Skip manuscripts (`kind: "manuscript"`).
Every agent write starts `owner: "agent"`, `○`. Never overwrite `owner == "human"` codes or assignments — suggest changes via
`litkit_propose(kind="edit"|"drop", target_type="code_node"|"code_assignment", target_id=...)` (for `code_assignment`, `target_id` is `"<code_id>:<quote_id>"`).

## 0. Inspect codebook & sources
1. Call `litkit_code_read(codebook_ref="<codebook>", view="style")` (or `litkit_code_read()` if ambiguous) to inspect `codes` (`id`, `parent_id`, `depth` `1..3`, `is_leaf`, `path`, `definition`, `owner`, `examples`), `human_examples`, and `rejected_examples` (never repeat `✗` mistakes).
2. Resolve non-manuscript sources via `litkit_source_get()` honoring `--source`/`--in` (prefer `kind == "transcript"` if unspecified and transcripts exist).
3. Check `litkit_code_read(codebook_ref="<codebook>", source_id="<source_id>")` per source to avoid duplicate assignments.

## 1. Modes
- **`deductive`**: assign strictly to existing leaf codes (`is_leaf == true`); **never** call `litkit_code_node_add`.
- **`style-guided`**: match `max_depth_used` (≤ 3), naming style, definitions, and `human_examples`; prefer existing leaf codes; call `litkit_code_node_add` only for recurring uncodable passages under a non-leaf parent (never under a coded leaf).
- **`hybrid`**: apply fitting existing leaf codes first, then propose emergent Tier-1/2/3 codes (depth ≤ 3) via `litkit_code_node_add` with concise `definition` rules and assign quotes strictly to leaf codes.

## 2. Read & code
1. Read `sources/papers/<source_id>/raw.md` in full for transcripts (or targeted sections for long papers; use `litkit_source_read` when raw `read` is unavailable).
2. Ground each meaningful verbatim passage via `litkit_quote` (transcripts: `locator_type: "line"`, `lines: [start, end]`, `speaker`; papers: `locator_type: "page"`, `page`). Retry once after re-reading exact text if rejected.
3. Assign `quote_id` strictly to leaf code(s) (`is_leaf == true`) via `litkit_code_assign(codebook_ref, quote_id, code_id, note)`. Multi-coding is allowed when distinct themes co-occur.
4. Strict invariants: max depth **3**, leaf-only assignments, never add children under a coded leaf (use `litkit_propose` to suggest reorganization).

## 3. Summary
Return only: codebook slug, mode, sources processed, counts (new assignments, new codes with tier/path, skipped/already coded), and any `litkit_propose` IDs or ambiguous passages.

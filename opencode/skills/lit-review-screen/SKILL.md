---
name: lit-review-screen
description: Use for literature-review abstract screening (/propose inclusion --review <name>).
---
Input: `inclusion --review <name>` (`build` only).

Follow `AGENTS.md` invariants (skip manuscripts; never overwrite any existing screening decision).

## Procedure
1. Call `litkit_review_grid(review_ref="<name>", view="rows")` and `litkit_source_get()`.
2. When `review.scope.collections` is non-empty, call `litkit_workspace_list(kind="collections")` to expand each scoped parent collection to all its descendant sub-collections (matching `path` prefix / `parent_id` chain) so papers in sub-collections are included as candidates.
3. For unscreened in-scope non-manuscript sources only (skip all existing human or agent decisions in `inclusions`), read opening lines via `litkit_source_read(ref, file="raw.md", start_line=1, end_line=80)` to inspect title and abstract against `question_labels` and `review.criteria` (when in doubt, choose `"include"`).
4. Record each decision via `litkit_review_include(review_ref, source_ref, decision="include"|"exclude", reason=...)` with a 1–2 sentence explanation using verbatim wording from the abstract whenever possible.

Report included/excluded counts, source IDs, and skipped already-screened sources concisely.

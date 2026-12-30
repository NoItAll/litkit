# Reviews & Grading

Detail for [FEATURES.md](../FEATURES.md). Slash commands & export formats: [REFERENCE.md](../REFERENCE.md); manuscript isolation: [AGENT_ACCESS.md](../AGENT_ACCESS.md).

## Systematic Reviews
- Multi-RQ reviews with collection-scoped screening (notes, deterministic + LLM start/stop anchored abstracts selecting
  the closest abstract-like passage even without an "Abstract" heading, source card) and human-gated inclusion.
- Configurable study-profile checkboxes (Design + P/O default, descriptions, optional per-column extraction criteria) and
  extraction grids with selectable LLM (defaulting to Secondary LLM for Fill cells, Blind second-reader, and LLM-assisted
  Compare blind), floating overlay Cell Inspector (inline verbatim quotes + direct PDF links for all cells), separate
  reject (`✗`) vs permanent delete, critique guidance, blind `second-reader` diffs, and batch confirmations.
- Step 3 syntheses (review RQs, GRADE ratings & guidance, scoped Synth chat with `litkit_review_grid` access) plus GFM
  and CSV export.

## Grading Mode
- Artifact-first manuscript dossiers strictly segregated from Research (`sources/manuscripts/`), with automatic page-1
  title & bibliographic metadata detection (heuristic + optional page-1 auto-naming), PDF reference page labels, and
  manual `page_offset` support in dossier settings.
- Configurable `Check…` popover (selectable check types, `search`/`full` depth, optional model override defaulting to
  Secondary LLM) and deterministic citation inventory (`author_year`/`numbered`) with selective sampling, rubrics, and
  `Follows` draft comparison.
- Desk-isolated Grading review notes (`+ Review note` with auto-filled PDF line numbers, and opt-in
  **Allow annotations & review notes** in `manuscript-chat`), isolated Grading Markdown notes (`/grading/notes`,
  folders, versions, TODOs, Grading-only `[[` links) with read-only comparison chat (`kind = "grading"`, selectable
  manuscript dossiers & Research sources, attachable grading notes, segregated `/viz`), reports, and annotated PDF export.

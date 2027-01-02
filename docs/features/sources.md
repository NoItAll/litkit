# Sources, Collections & Reading

Detail for [FEATURES.md](../FEATURES.md). CLI/API arguments and export catalog: [REFERENCE.md](../REFERENCE.md).

## Ingestion
- PDF extraction (geometry-aware pypdfium2 or offline Docling + Tesseract in EN/DE/FR/ES, with paragraph reflow and
  `[Table/Figure — start/end]` delimiters) to immutable `sources/{papers,manuscripts}/<id>/` (`source.pdf`, `raw.md`,
  `tables/`, cropped `figures/*.png`), with page/pixel/text caps and page-1-verified bibliographic metadata.
- Line-cited transcripts and attached manuscript materials (`.pdf`, `.txt`, `.md`, `.csv`) with normalized block
  anchors (`p<page>-<hash6>`, `l<line>-<hash6>`).
- Server-side `inbox/` in `litkit-docker`: `/inbox` uses `litkit_inbox_list` (capped, tag-escaped page-1 text) and
  `litkit_inbox_file` (verbatim page-1 verification).

## Sources & Collections
- PICOTS + design profiles, source cards, cited works (*What to read next*), study profiles (including workspace-wide
  field deletion via `DELETE /api/sources/{ref}/profile/{field}`), PDF reference page labels & manual `page_offset`
  numbering, offline venue canonicalization, and human-only edits/renames/deletions.
- Hierarchical `/collections` tree (`Unassigned Sources`, title+abstract scan/match with in-collection review of
  AI-proposed additions via reader overlay/approve/exclude, relevance notes, new-collection suggestions, upload-date
  filtering, sorting, and `Uploaded` column).
- Strict manuscript segregation (`sources/manuscripts/`): never enters evidence, search, knowledge, collections,
  reviews, or visualizations.

## Reading
- Isolated `extractor` (`/read` — defaults to Secondary LLM for all modes: aims, linked findings, limitations, critique
  by default; `--only` adds `cited`, `questions`, `assumptions`, `future_work`, `definitions`, `methods`, `profile`, and
  workspace `custom:<slug>` types; `--full`, `--for`). Reader's `Extract…` popover defaults to `full` mode (CLI/TUI
  `/read` and `extract_on_add` default to search mode), supports inline `+ Custom type`, and saves `extract_defaults`
  via *Make this my default*. Manual PDF-Editor annotation & `+Claim` support all built-in/custom types and multi-quote
  findings; verbatim quotes store PDF `rects` and labels (`limitation`, `assumption`, `future-work`, `definition`,
  `critique`); shared `methods` (`mt-`, mergeable names).
- AI figure/table descriptions (on-demand or opt-in on upload via existing configured LLMs, optional `vision_model`
  override, cropped `GET /api/sources/{ref}/figures/{fig_id}.png`) and focus summaries stored as leads only (never
  evidence); server-side PDF page PNGs (`GET /api/sources/{ref}/page/{page}.png?q=…`) with quote highlights and
  toggleable **Fit** auto-scaling (on by default in Sources & Grading).

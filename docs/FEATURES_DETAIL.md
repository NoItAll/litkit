# Features by area

Appendix to [FEATURES.md](FEATURES.md). Arguments and export catalog: [REFERENCE.md](REFERENCE.md); rules live where linked.

## Ingestion
- PDF extraction (PyMuPDF or offline Docling + Tesseract in EN/DE/FR/ES) to immutable `sources/{papers,manuscripts}/<id>/` (`source.pdf`, `raw.md`, `tables/`), with page/pixel/text caps and automatic page-1-verified bibliographic metadata (title, authors, year, DOI, clean slug).
- Line-cited transcripts and attached manuscript materials (`.pdf`, `.txt`, `.md`, `.csv`) with normalized block anchors (`p<page>-<hash6>`, `l<line>-<hash6>`).
- Server-side `inbox/` in `litkit-docker`: `/inbox` uses `litkit_inbox_list` (capped, tag-escaped page-1 text) and `litkit_inbox_file` (verbatim page-1 verification).

## Sources
- PICOTS + design profiles, source cards, cited works, study profiles, offline venue canonicalization, and human-only edits/renames/deletions.
- Hierarchical `/collections` tree (`Unassigned Sources`, title+abstract scan/match to Desk with relevance notes, collection suggestions).
- Strict manuscript segregation (`sources/manuscripts/`): never enters evidence, search, knowledge, collections, reviews, or viz.

## Reading
- Isolated `extractor` (`/read`: aims, linked findings, limitations; `--only`, `--full`, `--for`); verbatim quotes with PDF `rects` and labels (`limitation`, `assumption`, `future-work`, `definition`, `critique`); shared `methods` (`mt-`, mergeable names).
- AI figure/table descriptions and focus summaries stored as leads only (never evidence); server-side PDF page PNGs (`GET /api/sources/{ref}/page/{page}.png?q=…`) with quote highlights.

## Knowledge
- 5 item kinds (`cited`, `finding`, `synthesized`, `model` — explanation or process, never an AI model — `question`), 4 relations (`supports`, `contests`, `answers`, `about`), GRADE ratings, impact graphs, and shared scoping.
- Unified `proposals` (`edit|link|drop|inclusion|refinement|cluster_label`) with provenance and human accept/dismiss.
- Desk surfaces unchecked AI syntheses and claims your own work rests on; `/check` groups the queue by paper beside each passage (jump popover, rejected-quote warnings).

## Checks & Undo
- Single check state (`○ ⚠ ✓ ✗ ↻`) + user-only `retracted`, UTC ISO-8601 timestamps, actor (`human | agent`).
- Approving (`✓`) or editing an AI fact promotes `owner = "human"` (cascading to backing quotes) while keeping immutable `origin_actor`/`origin_model`/`approved_at`; agents never overwrite, unlink, or drop human-owned records (even when `expired` `↻`).
- Append-only SQLite `revisions` logs exact row deltas per session for conflict-safe Undo & history ([UNDO](UNDO.md)).

## Verification
- Deterministic quote checks ([GROUNDING.md](GROUNDING.md)).
- `verifier` objections (numbers too), blind `second-reader` review grids, blind `blind-auditor` fact audits, and `/lint` repair (proposes fixes on human-owned items).

## Search & Synth
- SQLite FTS5 BM25 + `float32` embeddings (RRF), `Ctrl+Shift+F` search (`Ctrl+F` in viewers), persisted Embeddings toggle (Synth & Notes),
  default-on paragraph context; Ollama/custom models, Rebuild, presets, RRF/floors ([REFERENCE](REFERENCE.md#settings-models-embeddings--search)).
- Subprocess-isolated `grep` (ReDoS timeout + 4-worker cap), `glob` (`sources/papers/` only), `--in` scope resolution, whole-paper search (`/api/sources/{ref}/search`), and **Analyst** (`/query`, `/discuss`, `/brainstorm`, `/criticize`, `/counterfactual`, `/devil`).

## Coding
- `Coding` view for hierarchical qualitative coding up to 3 tiers (3rd tier optional; quotes attach strictly to leaf codes) with definitions, coding matrix (codes × sources), and GFM + CSV export.
- Speaker-aware transcript ingestion & Reader view (line numbers, speaker badges, inline code pills, disjoint `Auto-note` / `Auto-code` selection modes, `+ Code` popover, `Codes` tab) plus `/code` AI agent (`deductive`, `style-guided`, or `hybrid`).

## Clusters & RQs
- Claim/quote/`rq-` clusters, 2D paper maps, focus summaries, RQ tracking, open questions.
- **Comparison** per RQ: what each explanation, process or method can do; every cell cites evidence, stated or tested.

## Visualizations
- **Evidence map** (Knowledge, no agent): claim/RQ/source support graph + Timeline/Matrix overviews.
- **Figures** (Synth & Reader chat via `/viz` + `visualizer` subagent, Research-only): graphs, charts, matrices, flows,
  dashboards from papers/notes/collections/items; inline chat + Synth view; 1-click **Apply** on human figures; SVG/GraphML.

## Notes & Chats
- SQLite highlights (`annotations`) and Markdown notes (`notes` + `note_versions` diffs, CodeMirror 6 Live Preview +
  auto-save, `[[` entity pop-ups, offline Temml MathML + symbol picker, offline Mermaid), opt-in AI highlights/notes
  (`owner = "agent"`), `point-checker` marks, and sparring ([NOTES](NOTES.md)).
- Synth Projects, per-chat model/secondary-LLM & thinking selectors, `+ Link` entity context linking, and opt-in live-scoped **Search library** toggle for Reader & Grading chats.

## Reviews & Grading
- Multi-RQ reviews: collection-scoped screening (notes, abstracts, source card), human-gated inclusion, reject vs delete on grid cells, columns, critique, blind diffs, batch-run confirmations, Step 3 syntheses (review RQs, GRADE, scoped Synth), CSV.
- **Grading Mode**: artifact-first dossiers, deterministic citation inventory (`author_year`/`numbered`) with selective sampling, rubrics, `Follows` draft comparison, isolated `manuscript-chat`, reports.

## Portable Export
- `litkit/export/` covers all 26 artifact kinds, scoped bundles, and full-workspace `.zip`/directory export with `INDEX.md`, relative links, ZIP-slip checks, `sanitize_gfm()`, and formula-safe CSV.

## Browser UI
- Angular 21+ SPA (`ui/`: zoneless, Signals, `openapi-typescript` + `openapi-fetch`, `ngCspNonce`, no `[innerHTML]`,
  `SafeMarkdownComponent`, `SourceViewerComponent`), **Research | Grading** toggle, Settings (`small_model`, embeddings),
  and live SSE (`/api/events`).

## Isolation
- Dual-port FastAPI (`:8765`/`:8766`) behind `litkit-gate`; `sbx` mounts only `sources/` `:ro` and calls stdlib `mcp_proxy.py` ([SAFETY](SAFETY.md), [DATA_ACCESS](DATA_ACCESS.md)).

## Tests
- Deterministic Python unittests (`tests/run`) and Angular Vitest tests (`cd ui && npm test`), mocks only.

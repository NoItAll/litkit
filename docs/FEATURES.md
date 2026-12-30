# Features

- Runs only as: `litdesk` (Angular 21 UI) + FastAPI/SQLite backend + CLI in Docker (`bin/litkit-docker`), OpenCode v2 in `sbx` (`bin/litkit-sbx`); no native/host install.
- CLI: `bin/litkit-docker litkit <cmd>` (proxied via `/tmp/litdesk-cli/sock` when running); agents call `litkit_<tool>` via `mcp_proxy.py` -> `:8766`; slash commands run in OpenCode.
- Breakdown: [Sources](features/sources.md) · [Knowledge](features/knowledge.md) · [Synthesis](features/synthesis.md) ·
  [Reviews & Grading](features/reviews-grading.md) · [Notes](NOTES.md). Usage & exports: [REFERENCE.md](REFERENCE.md).
  See [VISION](VISION.md), [ARCHITECTURE](ARCHITECTURE.md), [SAFETY](SAFETY.md), [UNDO](UNDO.md).

## Built

| Area | Capabilities | Entry points |
|---|---|---|
| [**Ingestion**](features/sources.md#ingestion) | PDF/transcript/manuscript extraction to immutable `sources/`, offline Docling & venue standardization, `inbox/` + page-1 / multi-page auto-naming | `litkit ingest`, `/inbox`, `/api/sources/upload`, `/api/sources/{ref}/auto-name` |
| [**Sources**](features/sources.md#sources--collections) | Profiles, transcripts, hierarchical Collections (sub-collections, batch matching, upload-date filters, suggestions), works, safe rename/delete | `/api/sources/*`, `/api/collections/*`, `/api/collections/suggest-new` |
| [**Reading**](features/sources.md#reading) | Isolated `extractor` (`/read`; Reader `Extract…` defaults to `full` & Secondary LLM), typed quotes, PDF page labels/offset, figure/table leads, page PNGs with highlights | `/read`, `/api/sources/{ref}/page/{page}.png` |
| [**Knowledge**](features/knowledge.md#knowledge) | Verified quotes, 5 kinds + custom claim types, multi-quote findings, 4 relations, GRADE, impact, `proposals`, `/check` | `litkit k list\|check`, `/api/knowledge/*`, `/api/proposals/*` |
| [**Checks & Undo**](features/knowledge.md#checks--ownership) | `○ ⚠ ✓ ✗ ↻` + `retracted`; Desk TODO deadlines, syntheses & check queue; `✓` promotes `owner = "human"` (cascading); Undo ([UNDO](UNDO.md)) | `litkit k check`, `litkit undo`, `/api/check/queue`, `/api/undo` |
| [**Verification**](features/knowledge.md#verification) | Quote checks by code ([GROUNDING](GROUNDING.md)); `verifier` (numbers, direction, scope), blind `second-reader` & `blind-auditor`; `/lint` repair | `/verify`, `/lint`, `litkit_objection`, `litkit_blind_write` |
| [**Search & Synth**](features/synthesis.md#search--analyst) | FTS5 + `float32` vector search (live Ollama/custom embeddings & hybrid tuning), whole-paper search, `grep`, `glob`, **Analyst** (`/query`, `/discuss`) | `litkit index\|search\|grep`, `/query`, `/discuss`, `/api/search` |
| [**Coding**](features/synthesis.md#coding) | Top-level qualitative Coding view: up to 3-tier codebooks (leaf-only coding), speaker-aware transcript Reader coding, coding matrix, AI `/code` (`deductive\|style-guided\|hybrid`) | `bin/litkit-docker litkit code`, `/code`, `/api/codebooks/*` |
| [**Clusters & RQs**](features/synthesis.md#clusters-rqs--comparisons) | Single-type dendrogram clusters (manual & LLM merge/alternative grouping), targeted summaries, RQ tracking, comparisons, future work & open questions | `/propose`, `/api/synthesis/*`, `/api/clusters/*` |
| [**Visualizations**](features/synthesis.md#visualizations) | Evidence map; interactive graphs, charts, matrices, flows & dashboards via chat `/viz` (`visualizer` subagent); inline chat display & Synth Figures; offline SVG/GraphML | `/viz` in Synth/Reader/Grading chat, `/api/synthesis/viz/{slug}` |
| [**Notes & Chats**](NOTES.md) | Annotations, notes (folders, DnD multi-select, versions, `[[wikilinks]]`, `todo` blocks), Synth projects, draft-only empty chats, per-chat 2nd LLM | `/verify --note`, `/api/notes/*`, `/api/note-todos`, `/api/chats/*` |
| [**Reviews & Grading**](features/reviews-grading.md) | Multi-RQ reviews (screening, closest-abstract, PICOTS grids, selectable LLMs, critique, syntheses, blind diffs, CSV); **Grading** (dossiers, citations, rubrics, chat) | `/verify --manuscript`, `/api/reviews/*`, `/api/dossiers/*` |
| [**Portable Export**](REFERENCE.md#portable-gfm-markdown-export-litkitexport) | Complete GFM Markdown export (all 25 artifact kinds), annotated PDFs, scoped bundles, full-workspace `.zip` with `INDEX.md`, CSV & GFM safety | `bin/litkit-docker litkit export`, `/api/export/*` |
| [**Browser UI**](ARCHITECTURE.md) | Angular 21+ SPA (`Research \| Grading` toggle; `SourceViewerComponent`, streaming chat, live primary + secondary `small_model` & search/embedding settings) | `bin/litkit-docker`, `litkit openapi` |
| [**Isolation**](SAFETY.md) | Dual-port FastAPI (`:8765`/`:8766`), `litkit-gate`, `sbx` (`sources/papers/` `:ro`, stdlib `mcp_proxy.py`), authority-free DTOs | `bin/litkit-docker`, `bin/litkit-sbx`, [DATA_ACCESS](DATA_ACCESS.md), [AGENT_ACCESS](AGENT_ACCESS.md) |
| [**Tests**](ARCHITECTURE.md#safety-undo--testing) | Deterministic Python unittests + Angular Vitest unit tests (mocks only) | `tests/run`, `cd ui && npm test` |

## Ideas
- Figure search by image & verdicts; citation repair after re-extraction; comparability flags & number auditor.

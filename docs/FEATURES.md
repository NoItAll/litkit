# Features

- Runs only as: `litdesk` (Angular 21 UI) + FastAPI/SQLite backend + CLI in Docker (`bin/litkit-docker`), OpenCode v2 in `sbx` (`bin/litkit-sbx`); no native/host install.
- CLI: `bin/litkit-docker litkit <cmd>` (proxied via `/tmp/litdesk-cli/sock` when running); agents call `litkit_<tool>` via `mcp_proxy.py` -> `:8766`; slash commands run in OpenCode.
- Breakdown: [FEATURES_DETAIL.md](FEATURES_DETAIL.md). Usage & exports: [REFERENCE.md](REFERENCE.md). See [VISION](VISION.md), [ARCHITECTURE](ARCHITECTURE.md), [SAFETY](SAFETY.md), [UNDO](UNDO.md).

## Built

| Area | Capabilities | Entry points |
|---|---|---|
| [**Ingestion**](FEATURES_DETAIL.md#ingestion) | PDF/transcript/manuscript extraction to immutable `sources/`, offline Docling & venue standardization, `inbox/` + page-1 / multi-page auto-naming | `litkit ingest`, `/inbox`, `/api/sources/upload`, `/api/sources/{ref}/auto-name` |
| [**Sources**](FEATURES_DETAIL.md#sources) | Profiles, transcripts, hierarchical Collections (sub-collections, batch matching, new-collection suggestions), full-text/metadata filters, works, safe rename/delete | `/api/sources/*`, `/api/collections/*`, `/api/collections/suggest-new` |
| [**Reading**](FEATURES_DETAIL.md#reading) | Isolated `extractor` (`/read`), typed quotes, figure/table leads, server-side PDF page PNGs with quote highlights | `/read`, `/api/sources/{ref}/page/{page}.png` |
| [**Knowledge**](FEATURES_DETAIL.md#knowledge) | Verified quotes, 5 kinds (`cited`, `finding`, `synthesized`, `model`, `question`), 4 relations, GRADE, impact, unified `proposals` | `bin/litkit-docker litkit k list\|check`, `/api/knowledge/*`, `/api/proposals/*` |
| [**Checks & Undo**](FEATURES_DETAIL.md#checks--undo) | `○ ⚠ ✓ ✗ ↻` + `retracted`; check of claims your work rests on; approval promotes `owner = "human"` (cascading to quotes); SQLite `revisions` Undo | `bin/litkit-docker litkit k check`, `litkit undo`, `/api/check/queue`, `/api/undo` |
| [**Verification**](FEATURES_DETAIL.md#verification) | Quote checks by code; `verifier` (numbers, direction, scope), blind `second-reader` & `blind-auditor`; `/lint` repair | `/verify`, `/lint`, `litkit_objection`, `litkit_blind_write` |
| [**Search & Synth**](FEATURES_DETAIL.md#search--synth) | FTS5 + `float32` vector search (live Ollama/custom embeddings & hybrid tuning), whole-paper search, `grep`, `glob`, **Analyst** (`/query`, `/discuss`) | `litkit index\|search\|grep`, `/query`, `/discuss`, `/api/search` |
| [**Coding**](FEATURES_DETAIL.md#coding) | Top-level qualitative Coding view: up to 3-tier codebooks (leaf-only coding), speaker-aware transcript Reader coding, coding matrix, AI `/code` (`deductive\|style-guided\|hybrid`) | `bin/litkit-docker litkit code`, `/code`, `/api/codebooks/*` |
| [**Clusters & RQs**](FEATURES_DETAIL.md#clusters--rqs) | Claim/quote/`rq-` clusters, 2D paper maps, targeted summaries, 2-mode RQ tracking, open questions | `/propose`, `/api/synthesis/*` |
| [**Visualizations**](FEATURES_DETAIL.md#visualizations) | Evidence map; interactive graphs, charts, matrices, flows & dashboards via chat `/viz` (`visualizer` subagent); inline chat display & Synth Figures; offline SVG/GraphML | `/viz` in Synth/Reader chat, `/api/synthesis/viz/{slug}` |
| [**Notes & Chats**](FEATURES_DETAIL.md#notes--chats) | Highlights, Obsidian-style notes (versions, `[[wikilinks]]`), Synth projects & outputs, model-aware thinking & entity linking ([NOTES](NOTES.md)) | `/verify --note`, `/api/notes/*`, `/api/synth/projects/*`, `/api/chats/*` |
| [**Reviews & Grading**](FEATURES_DETAIL.md#reviews--grading) | Multi-RQ reviews (scoped screening, PICOTS grids, critique, syntheses, blind diffs, CSV); **Grading Mode** (dossiers, citation audit, rubrics, follow-up, chat) | `/verify --manuscript`, `/api/reviews/*`, `/api/dossiers/*` |
| [**Portable Export**](FEATURES_DETAIL.md#portable-export) | Complete GFM Markdown export (all 26 artifact kinds), scoped bundles, full-workspace `.zip` with `INDEX.md`, CSV & GFM safety | `bin/litkit-docker litkit export`, `/api/export/*` |
| [**Browser UI**](FEATURES_DETAIL.md#browser-ui) | Angular 21+ SPA (`Research \| Grading` toggle; `SourceViewerComponent`, streaming chat, live primary + secondary `small_model` & search/embedding settings) | `bin/litkit-docker`, `litkit openapi` |
| [**Isolation**](FEATURES_DETAIL.md#isolation) | Dual-port FastAPI (`:8765`/`:8766`), `litkit-gate`, `sbx` (`sources/` `:ro`, stdlib `mcp_proxy.py`), authority-free DTOs | `bin/litkit-docker`, `bin/litkit-sbx`, [DATA_ACCESS](DATA_ACCESS.md), [AGENT_ACCESS](AGENT_ACCESS.md) |
| [**Tests**](FEATURES_DETAIL.md#tests) | Deterministic Python unittests + Angular Vitest unit tests (mocks only) | `tests/run`, `cd ui && npm test` |

## Ideas
- Figure search by image & verdicts; citation repair after re-extraction; comparability flags & number auditor; Zotero highlight import.

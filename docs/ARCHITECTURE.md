# Architecture

- **Backend (`litkit/`)**: Python package (FastAPI + Uvicorn + Pydantic v2 + SQLite WAL/FTS5 + NumPy + pypdfium2 +
  pypdf + NetworkX + optional offline Docling; MIT) exposing two isolated ports inside `litkit-docker` (`human_app.py` `:8765`,
  `agent_app.py` `:8766`) plus a container-internal Unix socket (`/tmp/litdesk-cli/sock`) for CLI coherence.
- **Frontend (`ui/`)**: Angular 21+ SPA (zoneless, standalone components, Signals, `openapi-typescript` v7 +
  `openapi-fetch` generated from `litkit openapi`, per-request CSP nonce `ngCspNonce`, zero `bypassSecurityTrust*` /
  `[innerHTML]`, copy-only external links). Node 22 runs build-time only in `Dockerfile` (`ui-builder` stage); the
  runtime Docker image is Python-only (no Node, npm, or git).
- **Agents (`opencode/` + `mcp_proxy.py`)**: OpenCode v2 in `sbx` mounts only `sources/papers/` `:ro` and calls `litkit/mcp_proxy.py` (stdlib-only on system `python3`, zero Python venv) -> `litkit-gate` (`:8766`) -> `agent_app.py`.
- **Canonical storage**: single SQLite database (`$LITKIT_WORKSPACE/.litkit/litkit.db`) owned exclusively by `litkit-docker` + immutable `sources/` media + complete portable GFM Markdown export (`litkit/export/`). No external vault or vault git. Boundaries: [DATA_ACCESS.md](DATA_ACCESS.md).

## Layering
Enforced by `tests/test_architecture.py` (no import cycles; network clients restricted to `embeddings.py`, `agent.py`,
`mcp_proxy.py`, `cli.py` session lookup, and `api/` (UDS bridge); subprocesses restricted to `services/` (isolated `grep`, PDF extraction workers);
also module docstrings, no SQLite extension loading, Angular XSS/CSP rules, npm lockfile integrity).

```text
Entry / Proxy    __main__.py · cli.py · mcp_proxy.py (stdlib-only in sbx)
HTTP / Events    api/ (human_app :8765, routes/, agent_app :8766, _mcp_handlers, _scope, _agent_policy, agent_runner, runner/, middleware, events, cli_sock) · agent.py · hub.py
Export           export/ (registry, _md, renderers, knowledge, reviews, workspace, bundles) — 25 artifact kinds + scoped/workspace bundles
Domain Services  services/ (_common, _passage, _subproc, _pdf_extract, _cascades, _citation_parser, _proposal_handlers, workspace, ingest, inbox, pdf_viewer, venues, sources, collections, citations, reading, knowledge, methods, comparisons, coding, proposals, reviews, screening, checking, search, synthesis, clusters, notes_chats, todos, references, chats)
Storage / Index  db/ (schema, connection, guards, revisions, search_store)
Data Models      models/ (common, entities, agent_inputs) — Pydantic v2 StrictModel
Core Primitives  grounding · anchor · cleanup · model_spec · docling_md · embeddings · cluster_tree · viz_spec · viz_engine · viz_export
```

## Module map
| Layer | Path | Role |
|---|---|---|
| Primitives | `grounding.py` | verbatim quote matching (`norm`, `fold`, `find`), `support`, `remote_embeds`/`sanitize_gfm` |
| Primitives | `anchor.py`, `cleanup.py`, `model_spec.py` | PDF word alignment & fractional `page_rects`, lossless extraction cleanup, `provider/model` specs |
| Primitives | `docling_md.py`, `embeddings.py` | offline Docling PDF backend (TableFormer tables, Tesseract EN/DE/FR/ES OCR, figure captions; no EasyOCR/RapidOCR/local VLMs; pypdfium2 fallback); Ollama embedding HTTP client (no redirects) |
| Primitives | `cluster_tree.py`, `viz_spec.py`, `viz_engine.py`, `viz_export.py` | grouping by similarity; viz spec schema/bounds, NetworkX/NumPy layouts & analytics, offline SVG/GraphML |
| Models | `models/common.py` | `StrictModel` (`extra="forbid"`, `allow_inf_nan=False`), `Actor` (`human\|agent`), UTC ISO-8601 `now_iso()`, `CheckInfo` (`○ ⚠ ✓ ✗ ↻`), `Provenance`, `GradeAssessment`, `forbid_user_keys()` |
| Models | `models/entities.py` | single-source read/response models for all entities (sources, blocks, quotes, items, reviews, proposals, notes, chats, visualizations) |
| Models | `models/agent_inputs.py` | strictly authority-free `Agent*Input` DTOs physically omitting `owner`, `origin_*`, `approved_at`, `check_*`, `retracted*` |
| DB | `db/schema.py` | versioned SQLite DDL (`SCHEMA_VERSION = 20`): 50 relational tables (`meta_schema` + 49 domain tables: `collections` tree, `note_folders` tree, `synth_projects`, `codebooks`, `note_versions`) + `search_fts` FTS5 |
| DB | `db/connection.py` | hardened WAL `Database` (`0600`, `foreign_keys=ON`, `trusted_schema=OFF`, no `enable_load_extension`), atomic `BEGIN IMMEDIATE` `Tx` logging row deltas to `revisions` + commit listeners |
| DB | `db/guards.py` | `require_write_permission`, `require_quote_writable`, `require_non_manuscript`, atomic `promote_record_to_human` (cascading to backing quotes), `AuthorityError`/`ManuscriptError`/`UndoConflictError` |
| DB | `db/revisions.py` | append-only `revisions` queries, chronological `entity_history()`, conflict-safe atomic `undo_session()` |
| DB | `db/search_store.py` | tokenized FTS5 BM25 (progress-handler deadline) + `embeddings` L2-normalized `float32` BLOB store + epoch-invalidated NumPy matrix cache + RRF hybrid search |
| Services | `services/workspace.py` | `Workspace` root layout, `safe_child()` symlink/traversal confinement, `escape_prompt_tags()`, `refuse_remote()` |
| Services | `services/ingest.py`, `_pdf_extract.py`, `_subproc.py`, `inbox.py`, `pdf_viewer.py`, `venues.py`, `citations.py`, `_citation_parser.py`, `reading.py` | PDF/text/manuscript ingest, subprocess cleanup, venues, inbox, PDF PNGs; citation parser & sampling |
| Services | `services/_common.py`, `_passage.py`, `sources.py`, `collections.py`, `_cascades.py`, `knowledge.py`, `methods.py`, `comparisons.py`, `coding.py` | tree/passage helpers; sources, profiles, collections, cascades, RQs; quotes, items, relations; leaf-only codebooks |
| Services | `services/proposals.py`, `_proposal_handlers.py`, `services/reviews.py`, `services/screening.py` | unified `proposals` queue & domain handlers; reviews, blind diffs, evaluations; shared title+abstract screening & verbatim highlight spans |
| Services | `services/checking.py` | check queue: unchecked/objected/expired claims grouped by the user's work (plus all unlinked objected claims), `kind_counts`, involved `collections`/`collection_ids`, pending coding & comparison checks, recent AI syntheses & readings, random sample |
| Services | `services/search.py`, `synthesis.py`, `clusters.py`, `notes_chats.py`, `todos.py`, `references.py`, `chats.py` | scope resolution, embeddings, `glob_sources`, isolated `grep`; dendrogram clusters, RQ tracking, visualizations; notes, TODOs, `[[...]]` refs, marks, chats, Undo |
| Export | `export/registry.py`, `_md.py`, `renderers.py`, `knowledge.py`, `reviews.py`, `workspace.py`, `bundles.py` | extensible registry for 25 artifact kinds + `export_scoped_bundle` + `export_workspace_bundle`, ZIP-slip validation, `sanitize_gfm()`, formula-safe `csv_cell()` |
| API | `api/human_app.py`, `api/routes/` | `:8765` FastAPI app factory + domain routers (`workspace`, `sources`, `knowledge`, `reviews`, `coding`, `synthesis`, `notes`, `agent`; SPA + SSE + exports; runtime docs disabled) |
| API | `api/agent_app.py`, `_mcp_handlers.py`, `_scope.py`, `_agent_policy.py` | `:8766` FastAPI app mounting ONLY `/agent-mcp/tools` and `/agent-mcp/call` with `X-OpenCode-Session` verification on `/call`, per-agent allowlists, domain MCP handlers, serialized write lock for mutating tools |
| API | `api/agent_runner.py`, `api/runner/` | `AgentRunner` coordinator + helpers (`policy`, `prompt_context`, `jobs`, `chat`, `chat_session`, `chat_turn_prompt`, `briefs`, `_oneshot`, `helpers`, `helper_*`): OpenCode jobs, live chat turns, session policy, model routing |
| API | `api/middleware.py`, `events.py`, `cli_sock.py` | `HumanSecurityMiddleware` (Host, cookie, CSRF, CSP nonce, body caps); bounded SSE `EventBus` (32 subs, 256 queue, 6 h cap); `/tmp/litdesk-cli/sock` (`0700` dir, `0600` sock) |
| Integration | `agent.py`, `hub.py`, `cli.py`, `__main__.py`, `mcp_proxy.py` | OpenCode v2 client & event hub; dual-port `serve`, offline `openapi`, CLI & UDS proxy; stdlib stdio MCP proxy |
| UI & Ops | `ui/`, `bin/`, `docker/`, `opencode/` | Angular 21+ SPA (`Desk · Sources · Collections · Coding · Synth & Notes · Reviews · Knowledge`, `Grading`, `SourceViewer`, `ChatPanel`); POSIX launchers (`litkit-docker`, `litkit-sbx`); `gate.py`; OpenCode v2 |

## Workspace layout
| Path (in `$LITKIT_WORKSPACE`) | Owner | Role |
|---|---|---|
| `.litkit/litkit.db` (`-wal`, `-shm`) & `settings.json` | `litkit-docker` only | canonical SQLite DB (`0600`, WAL) + persisted settings (`0600`): sources, blocks, quotes, items, relations, checks, proposals, reviews, notes, chats, clusters, viz, FTS5, `embeddings`, `revisions` |
| `sources/papers/<id>/` | `litkit-docker` rw; `sbx` `:ro` | immutable extracted media: `source.pdf`/`.txt`, `raw.md`, `tables/`, `figures/` |
| `sources/manuscripts/<id>/` | `litkit-docker` rw (not mounted in `sbx`; MCP only for `verify`/`manuscript-chat`) | segregated manuscript bodies & attached materials (never enter Research evidence, search, knowledge, reviews, or Research viz) |
| `inbox/` | host / `litkit-docker` only (not mounted in `sbx`) | waiting PDFs/texts; `inbox` subagent reads capped page-1 excerpts via `litkit_inbox_list` and files via `litkit_inbox_file` |
| `exports/` | `litkit-docker` | CLI/agent export output directory (ZIP-slip and symlink checked) |

- External state: Docker volume `litkit-state-<id>` (or `$LITKIT_STATE_DIR`) mounted at `/home/litkit/.local` for container caches/config.
- IDs: deterministic prefixed hashes (`short_id`) and normalized block anchors (`p<page>-<hash6>`, `l<line>-<hash6>`).

## Grounding, ownership & verification
1. **Verbatim quotes**: `services/_passage.py` (shared by quotes and annotations) verifies passages against `raw.md`, `source_blocks`, captions, or `tables/` (never agent descriptions/summaries). Rules: [GROUNDING.md](GROUNDING.md).
2. **Unified data model & check state**: single actor enum (`human | agent`), UTC ISO-8601 timestamps everywhere, one check state (`○` unchecked, `⚠` objection, `✓` checked, `✗` rejected, `↻` expired) + orthogonal user-only `retracted`, unified `proposals` table.
3. **Human-approved ownership promotion**: approving (`✓`) or editing any AI fact atomically sets `owner = "human"` and
   `approved_at`, cascading `owner = "human"` + `check_state = "checked"` to directly cited backing quotes while
   preserving immutable `origin_actor` and `origin_model` for audit trails. Agents can
   never overwrite, unlink, or drop any `owner == "human"` record — even if `check_state == "expired"` (`↻`) — and must
   submit a proposal instead.
4. **Manuscript isolation**: `require_non_manuscript()` blocks manuscripts from Research evidence, search, knowledge,
   collections, reviews, and Research visualizations; evaluated via `/verify --manuscript` and opt-in `manuscript-chat`
   into `evaluation_findings` / `annotations` (with dossier-scoped `grading` visualizations).

## Safety, Undo & testing
- Isolation, MCP boundary, HTTP, DB & Docker guards: [SAFETY.md](SAFETY.md); atomic SQLite Undo: [UNDO.md](UNDO.md).
- Tests: `tests/run [unittest args]` (mocks only; in-process HTTP via `tests/asgi_client.py`, no `httpx`; full-stack E2E in
  `tests/test_e2e_fullstack.py`; opt-in `LITKIT_BROWSER_E2E=1` Playwright SPA E2E in `tests/test_browser_e2e.py`, with
  on-demand `LITKIT_E2E_SCREENSHOTS=1` capture via `tests/_visual_eval.py` for agent visual evaluation;
  `LITKIT_REAL_DOCKER=1`); Angular unit tests: `cd ui && npm test` (Vitest); OpenAPI schema
  refresh: `bin/litkit-docker litkit openapi > ui/openapi.json && cd ui && npm run codegen`.
- Dependencies & images: regenerate `requirements.txt` with
  `uv pip compile pyproject.toml --generate-hashes --universal --python-version 3.12 -o requirements.txt`
  (`requirements-docling.txt` per its header). Audit with `pip-audit -r requirements.txt`, scan images with
  `trivy`/`grype`, and run `bin/litkit-docker build --fresh` (`--no-cache`) for fresh OS security updates.

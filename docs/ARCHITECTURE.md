# Architecture

- **Backend (`litkit/`)**: Python package (FastAPI + Uvicorn + Pydantic v2 + SQLite WAL/FTS5 + NumPy + PyMuPDF +
  NetworkX + optional offline Docling; MIT) exposing two isolated ports inside `litkit-docker` (`human_app.py` `:8765`,
  `agent_app.py` `:8766`) plus a container-internal Unix socket (`/tmp/litdesk-cli/sock`) for CLI coherence.
- **Frontend (`ui/`)**: Angular 21+ SPA (zoneless, standalone components, Signals, `openapi-typescript` v7 +
  `openapi-fetch` generated from `litkit openapi`, per-request CSP nonce `ngCspNonce`, zero `bypassSecurityTrust*` /
  `[innerHTML]`, copy-only external links). Node 22 runs build-time only in `Dockerfile` (`ui-builder` stage); the
  runtime Docker image is Python-only (no Node, npm, or git).
- **Agents (`opencode/` + `mcp_proxy.py`)**: OpenCode v2.5.1 in `sbx` mounts only `sources/` `:ro` and calls `litkit/mcp_proxy.py` (stdlib-only on system `python3`, zero Python venv) -> `litkit-gate` (`:8766`) -> `agent_app.py`.
- **Canonical storage**: single SQLite database (`$LITKIT_WORKSPACE/.litkit/litkit.db`) owned exclusively by `litkit-docker` + immutable `sources/` media + complete portable GFM Markdown export (`litkit/export/`). No Obsidian vault or vault git. Boundaries: [DATA_ACCESS.md](DATA_ACCESS.md).

## Layering
Enforced by `tests/test_architecture.py` (no import cycles; network clients restricted to `embeddings.py`, `agent.py`,
`mcp_proxy.py`, `cli.py` session lookup, and `api/` (UDS bridge); subprocesses restricted to `services/` (isolated `grep`, PDF extraction workers);
also module docstrings, no SQLite extension loading, Angular XSS/CSP rules, npm lockfile integrity).

```text
Entry / Proxy    __main__.py · cli.py · mcp_proxy.py (stdlib-only in sbx)
HTTP / Events    api/ (human_app :8765, agent_app :8766, middleware, events, cli_sock) · agent.py · hub.py
Export           export/ (registry, renderers, bundles) — 26 artifact kinds + scoped/workspace bundles
Domain Services  services/ (workspace, ingest, sources, citations, reading, knowledge, methods, coding, proposals, reviews, search, synthesis, notes_chats)
Storage / Index  db/ (schema, connection, guards, revisions, search_store)
Data Models      models/ (common, entities, agent_inputs) — Pydantic v2 StrictModel
Core Primitives  grounding · anchor · cleanup · model_spec · docling_md · embeddings · cluster_tree · viz_spec · viz_engine · viz_export
```

## Module map
| Layer | Path | Role |
|---|---|---|
| Primitives | `grounding.py` | verbatim quote matching (`norm`, `fold`, `find`), `support`, `remote_embeds`/`sanitize_gfm` |
| Primitives | `anchor.py`, `cleanup.py`, `model_spec.py` | PDF word alignment & fractional `page_rects`, lossless extraction cleanup, `provider/model` specs |
| Primitives | `docling_md.py`, `embeddings.py` | offline Docling PDF backend (TableFormer tables, Tesseract EN/DE/FR/ES OCR, figure captions; no EasyOCR/RapidOCR/local VLMs; PyMuPDF fallback); Ollama embedding HTTP client (no redirects) |
| Primitives | `cluster_tree.py`, `viz_spec.py`, `viz_engine.py`, `viz_export.py` | grouping by similarity; viz spec schema/bounds, NetworkX/NumPy layouts & analytics, offline SVG/GraphML |
| Models | `models/common.py` | `StrictModel` (`extra="forbid"`, `allow_inf_nan=False`), `Actor` (`human\|agent`), UTC ISO-8601 `now_iso()`, `CheckInfo` (`○ ⚠ ✓ ✗ ↻`), `Provenance`, `GradeAssessment`, `forbid_user_keys()` |
| Models | `models/entities.py` | single-source read/response models for all entities (sources, blocks, quotes, items, reviews, proposals, notes, chats, visualizations) |
| Models | `models/agent_inputs.py` | strictly authority-free `Agent*Input` DTOs physically omitting `owner`, `origin_*`, `approved_at`, `check_*`, `retracted*` |
| DB | `db/schema.py` | versioned SQLite DDL (`SCHEMA_VERSION = 14`): 51 relational tables (`meta_schema` + 50 domain tables: `collections` tree, `note_folders` tree, `synth_projects`, `codebooks`, `note_versions`) + `search_fts` FTS5 |
| DB | `db/connection.py` | hardened WAL `Database` (`0600`, `foreign_keys=ON`, `trusted_schema=OFF`, no `enable_load_extension`), atomic `BEGIN IMMEDIATE` `Tx` logging row deltas to `revisions` + commit listeners |
| DB | `db/guards.py` | `require_write_permission`, `require_quote_writable`, `require_non_manuscript`, atomic `promote_record_to_human` (cascading to backing quotes), `AuthorityError`/`ManuscriptError`/`UndoConflictError` |
| DB | `db/revisions.py` | append-only `revisions` queries, chronological `entity_history()`, conflict-safe atomic `undo_session()` |
| DB | `db/search_store.py` | tokenized FTS5 BM25 (progress-handler deadline) + `embeddings` L2-normalized `float32` BLOB store + epoch-invalidated NumPy matrix cache + RRF hybrid search |
| Services | `services/workspace.py` | `Workspace` root layout, `safe_child()` symlink/traversal confinement, `escape_prompt_tags()`, `refuse_remote()` |
| Services | `services/ingest.py`, `services/venues.py`, `services/citations.py`, `services/reading.py` | PDF/transcript/manuscript ingestion, offline venue standardization, inbox staging/filing, server-side PDF PNG rendering; deterministic citation inventory & selective sampling |
| Services | `services/sources.py`, `services/knowledge.py`, `services/methods.py`, `services/comparisons.py`, `services/coding.py` | sources, cards, profiles, collections, studies, works, RQs; quotes, 5 item kinds, 4 relations; 3-tier leaf-only codebooks & AI style guides |
| Services | `services/proposals.py`, `services/reviews.py`, `services/screening.py` | unified `proposals` queue; reviews, blind diffs, evaluations; shared title+abstract screening & verbatim highlight spans |
| Services | `services/checking.py` | check queue: unchecked, objected, or expired claims grouped by the user's work resting on them; recent unchecked AI syntheses; recent readings; random sample |
| Services | `services/search.py`, `services/synthesis.py`, `services/notes_chats.py` | `--in` scope resolution, embedding indexing, `glob_sources`, subprocess-isolated `grep`; clusters, paper maps, RQ tracking, open questions, visualizations; notes, marks, chats, Undo |
| Export | `export/registry.py`, `renderers.py`, `bundles.py` | extensible registry for 26 artifact kinds + `export_scoped_bundle` + `export_workspace_bundle`, ZIP-slip validation, `sanitize_gfm()`, formula-safe `csv_cell()` |
| API | `api/human_app.py`, `api/routes/` | `:8765` FastAPI app factory + domain routers (`workspace`, `sources`, `knowledge`, `reviews`, `coding`, `synthesis`, `notes`, `agent`; SPA + SSE + exports; runtime docs disabled) |
| API | `api/agent_app.py` | `:8766` FastAPI app mounting ONLY `/agent-mcp/tools` and `/agent-mcp/call` with `X-OpenCode-Session` verification on `/call`, per-agent allowlists, serialized write lock for mutating tools |
| API | `api/agent_runner.py`, `api/runner/` | `AgentRunner` coordinator + helpers (`policy`, `prompt_context`, `jobs`, `chat`, `briefs`, `helpers`): OpenCode jobs, live chat turns, session policy, model routing |
| API | `api/middleware.py`, `events.py`, `cli_sock.py` | `HumanSecurityMiddleware` (Host, cookie, CSRF, CSP nonce, body caps); bounded SSE `EventBus` (32 subs, 256 queue, 6 h cap); `/tmp/litdesk-cli/sock` (`0700` dir, `0600` sock) |
| Integration | `agent.py`, `hub.py`, `cli.py`, `__main__.py`, `mcp_proxy.py` | OpenCode v2 HTTP/SSE clients; dual-port `serve`, offline `openapi`, CLI commands & UDS proxy; stdlib stdio MCP proxy for `sbx` |
| UI & Ops | `ui/`, `bin/`, `docker/`, `opencode/` | Angular 21+ SPA (`Desk · Sources · Collections · Coding · Synth & Notes · Reviews · Knowledge`; `Grading`: `Dossiers · Rubrics`, `SourceViewer`, `ChatPanel` w/ variants & linking); POSIX launchers; `gate.py`; OpenCode v2 |

## Workspace layout
| Path (in `$LITKIT_WORKSPACE`) | Owner | Role |
|---|---|---|
| `.litkit/litkit.db` (`-wal`, `-shm`) | `litkit-docker` only | canonical SQLite DB (`0600`, WAL): sources, blocks, quotes, items, relations, checks, proposals, reviews, notes, chats, clusters, viz, FTS5, `embeddings`, `revisions` |
| `sources/papers/<id>/` | `litkit-docker` rw; `sbx` `:ro` | immutable extracted media: `source.pdf`/`.txt`, `raw.md`, `tables/` |
| `sources/manuscripts/<id>/` | `litkit-docker` rw; `sbx` `:ro` (`verify` only) | segregated manuscript bodies & attached materials (never enter evidence, search, knowledge, reviews, or visualizations) |
| `inbox/` | host / `litkit-docker` only (not mounted in `sbx`) | waiting PDFs/texts; `inbox` subagent reads capped page-1 excerpts via `litkit_inbox_list` and files via `litkit_inbox_file` |
| `exports/` | `litkit-docker` | CLI/agent export output directory (ZIP-slip and symlink checked) |

- External state: Docker volume `litkit-state-<id>` (or `$LITKIT_STATE_DIR`) mounted at `/home/litkit/.local` for container caches/config.
- IDs: deterministic prefixed hashes (`short_id`) and normalized block anchors (`p<page>-<hash6>`, `l<line>-<hash6>`).

## Grounding, ownership & verification
1. **Verbatim quotes**: `knowledge.verify_quote_in_source` verifies quotes against `raw.md`, captions, or `tables/` (never agent descriptions/summaries). Rules: [GROUNDING.md](GROUNDING.md).
2. **Unified data model & check state**: single actor enum (`human | agent`), UTC ISO-8601 timestamps everywhere, one check state (`○` unchecked, `⚠` objection, `✓` checked, `✗` rejected, `↻` expired) + orthogonal user-only `retracted`, unified `proposals` table.
3. **Human-approved ownership promotion**: approving (`✓`) or editing any AI fact atomically sets `owner = "human"` and
   `approved_at`, cascading `owner = "human"` + `check_state = "checked"` to directly cited backing quotes while
   preserving immutable `origin_actor` and `origin_model` for audit trails. Agents can
   never overwrite, unlink, or drop any `owner == "human"` record — even if `check_state == "expired"` (`↻`) — and must
   submit a proposal instead.
4. **Manuscript isolation**: `require_non_manuscript()` blocks manuscripts from evidence, search, knowledge, collections, reviews, and visualizations; evaluated solely via `/verify --manuscript` into `evaluation_findings`.

## Safety, Undo & testing
- Isolation, MCP boundary, HTTP, DB & Docker guards: [SAFETY.md](SAFETY.md); atomic SQLite Undo: [UNDO.md](UNDO.md).
- Tests: `tests/run [unittest args]` (mocks only, including full-stack backend/MCP/CLI E2E in
  `tests/test_e2e_fullstack.py`; opt-in `LITKIT_BROWSER_E2E=1` Playwright SPA E2E in `tests/test_browser_e2e.py`,
  `LITKIT_REAL_DOCKER=1`); Angular unit tests: `cd ui && npm test` (Vitest); OpenAPI schema
  refresh: `bin/litkit-docker litkit openapi > ui/openapi.json && cd ui && npm run codegen`.
- Dependencies & images: regenerate `requirements.txt` with
  `uv pip compile pyproject.toml --generate-hashes --universal --python-version 3.12 -o requirements.txt`
  (`requirements-docling.txt` per its header). Audit with `pip-audit -r requirements.txt`, scan images with
  `trivy`/`grype`, and run `bin/litkit-docker build --fresh` (`--no-cache`) for fresh OS security updates.

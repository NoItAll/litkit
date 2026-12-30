# Reference

Command arguments, CLI reference, portable export catalog, and operational details for [FEATURES.md](FEATURES.md).
Setup and environment variables: [README](../README.md) and [SETUP.md](SETUP.md).

## Slash-command arguments

Run in OpenCode (`bin/litkit-sbx tui` attached to `serve`) or via `litdesk`. `<scope>` combines collections, sources,
clusters, codebooks, studies, or a review (manuscripts are always excluded).

| Command | Arguments |
|---|---|
| `/read <source>` | `--only <fields>` (default `paper_rqs,findings,limitations,critique`; optional `cited`, `questions`, `assumptions`, `future_work`, `definitions`, `methods`, `profile`, `custom:<slug>`) · `--full` (whole text) · `--for <rq-id>` |
| `/code <codebook>` | `[--mode deductive\|style-guided\|hybrid] [--in <scope>] [--source <slug\|id>]` (leaf-only, up to 3 tiers) |
| `/inbox` | files waiting PDFs/transcripts in `inbox/` via server-side `litkit_inbox_list` & `litkit_inbox_file` |
| `/query <question>` | `[--in <scope>]` (read-only grounded answer via `analyst`) |
| `/discuss`, `/brainstorm`, `/criticize`, `/counterfactual`, `/devil` | Read-only discussion modes via `analyst` (also triggerable via `/` in chat) |
| `/propose question` | `[--in <scope>]` |
| `/propose answers <rq-id>`, `/propose compare <rq-id>` | `[--in <scope>]` |
| `/propose model` | `[--in <scope>]` |
| `/propose clusters` | `[--in <scope>] [--name <existing analysis>] [--relabel]` |
| `/propose rq-clusters` | `[--in <scope>] [--name <existing analysis>] [--relabel]` |
| `/propose summary` | `--focus "<text>" [--in <scope>] [--force]` |
| `/propose inclusion`, `/propose cells` | `--review <name>` |
| `/verify` | `<claim>...`, `<source>`, or `--in <scope>`; omit for all unverified items |
| `/verify --blind` | `<review>` (second-reader grid) or `<source>`/`<claim>`/`--in <scope>` (blind fact audit, `[--search\|--full]`) |
| `/verify --manuscript` | `<dossier or slug> [--only <comma-list>] [--full] [--citations <id1,id2,...>]` (`citations,quality,results,materials,followup`) |
| `/verify --note`, `/propose claims --note` | `<note>`; `/verify` also `[--lines 3,5-7] [--in <scope>]` |
| `/lint` | `[<source> …]`; omit for whole workspace (proposes fixes on human-owned items, never overwrites them) |

## CLI commands (`bin/litkit-docker litkit <cmd>`)

When `litkit serve` is running inside `litkit-docker`, CLI invocations proxy transparently over `/tmp/litdesk-cli/sock`
so changes immediately hit the live SQLite connection, embedding cache, and SSE `/api/events` bus. Global option:
`--workspace <dir>` (alias `--vault`, default `$LITKIT_WORKSPACE`).

| Command | Purpose |
|---|---|
| `serve [--host H] [--port 8765] [--agent-port 8766] [--public-port P] [--opencode-url U]` | Run dual-port FastAPI server + UDS bridge (Docker entrypoint) |
| `mcp` | Run stdlib stdio JSON-RPC MCP proxy inside `sbx` (`litkit/mcp_proxy.py`) |
| `openapi [-o ui/openapi.json]` | Export `human_app` OpenAPI 3.1 schema offline for Angular `openapi-typescript` codegen |
| `ingest <path> [--kind paper\|transcript\|manuscript] [--title T] [--study S]` | Extract media into `sources/` and index blocks/units into SQLite |
| `delete <ref>... [--dry-run] [--delete-ai-items\|--delete-all-items]` | Delete source(s) and media (human-owned items preserved by default) |
| `export <kind> [entity_id] [-o OUT] [--collection C] [--review R] [--include-text]` | Export any artifact, `bundle`, or `workspace` to GFM Markdown / `.zip` / directory |
| `search "<query>" [-k N] [--lexical] [--[no-]context]` | Hybrid FTS5 + SQLite vector search (`--lexical` for BM25 only) |
| `grep "<regex>"` | Subprocess-isolated regex search over workspace units (ReDoS-guarded) |
| `index` | Compute & store missing L2-normalized `float32` embeddings in SQLite `embeddings` |
| `undo <session_id> [...]` | Atomically revert agent session(s) in SQLite `revisions` (refuses conflicts with later human edits) |
| `k list [--kind K]` | List knowledge items as JSON |
| `k check <item_id> accept\|reject [--note N] [--settle-objections]` | Record human verdict (`accept` promotes `owner = "human"` + cascades to backing quotes) |
| `code list\|create\|show\|style\|add-node\|assign\|check` | Manage hierarchical codebooks (up to 3 tiers, leaf-only) and approve/reject AI codings |

## Portable GFM Markdown export (`litkit/export/`)

Every artifact type renders to self-contained, GitHub-Flavored Markdown (sanitized with `grounding.sanitize_gfm()`;
tables/grids also offer formula-safe CSV via `csv_cell()`). All HTTP export downloads (`/api/export/*`) enforce
`Content-Security-Policy: sandbox; default-src 'none'` and sanitized `Content-Disposition: attachment` headers.

- **25 artifact kinds**: `paper`, `transcript`, `resource`, `manuscript`, `study`, `work`, `collection`,
  `annotations`, `quote`, `quotes`, `item`, `codebook`, `cluster`, `rq-cluster`, `rq-tracking`, `questions`, `viz`,
  `methods`, `comparison`, `review`, `evaluation`, `rubric`, `project`, `note`, `chat`.
- **Scoped bundle (`export bundle`)**: `--collection <name>` or `--review <slug>` (or `GET /api/export/bundle?collection=…&review=…`)
  produces a linked archive with `INDEX.md` and relative links across sources, items, and review reports.
- **Full workspace (`export workspace`)**: exports every artifact kind with `INDEX.md` and relative links, keeping
  manuscripts strictly segregated under `manuscripts/` (`GET /api/export/workspace?include_text=false`).
- **Annotated PDF export**: `GET /api/sources/{ref}/pdf` (and `/api/export/{paper|manuscript|resource}/{id}?fmt=pdf`)
  downloads the source PDF with annotations and notes baked in as PDF annotations (`Cache-Control: no-store`).
- **Output targets**: omit `-o` to print text exports to stdout; pass `-o file.md` (single file), `-o out.zip`
  (ZIP-slip-validated archive), or `-o dir/` (symlink-checked directory tree). Limits: 100,000 files / 200 MiB for
  scoped bundles; unlimited file count / 200 MiB for full workspace backup.

## Human-approved ownership & proposals

- **Promotion rule**: human-authored facts start with `owner = "human"`. Approving (`✓`) or editing an AI fact
  atomically sets `owner = "human"` and `approved_at` — cascading to directly cited backing verbatim quotes — while
  preserving immutable `origin_actor`, `origin_model`, and `approved_at` for audit history.
- **Immutability**: agents can never overwrite, unlink, or drop any `owner == "human"` record — even if its `check_state`
  becomes `expired` (`↻`) after an upstream change. Agents submit a proposal to the unified `proposals` table
  (`edit | link | drop | inclusion | refinement | cluster_label`) for human accept/dismiss (`POST /api/proposals/{id}/accept|dismiss`).
- **Reject vs Delete**: rejecting (`✗`) records a verdict and `check_note` (preserving rejection memory and blocking
  silent agent overwrites of rejected study profile fields); deleting (`Delete`) permanently removes the finding or
  workspace-wide study profile field (`DELETE /api/sources/{ref}/profile/{field}`) across all reviews.

## Settings: models, embeddings & search

- **Secondary LLM (`small_model`)**: configured in Settings alongside the primary chat model (and overridable per Reader
  or Grading chat for full-source briefs); routes lightweight jobs (`small-reader`, all `/read` jobs including
  `critique`/`--for`, `/verify --manuscript`, `/inbox`, `/lint`, auto-naming, closest-abstract, screening, Fill cells,
  Blind second-reader, Compare blind) to a fast model. Claim/note `/verify` & dendrogram suggestions use the primary model.
- **Verification models**: `verifier_model` (`verifier`, `point-checker`, and `/verify --manuscript`, which defaults to Secondary LLM when `verifier_model` is unset) and
  `second_reader_model` (`second-reader`, `blind-auditor`, falling back to `small_model`) override the default model for
  those checks (unless an explicit per-job model is chosen).
- **Auto-name, extract, claim types & TODOs**: `auto_name_on_upload` (on; optional multi-page `auto_name_inspect_more`)
  fills metadata on upload; `extract_on_add` (off) queues `/read` with `extract_defaults` (default
  `paper_rqs,findings,limitations,critique`; saved via Reader's *Make this my default*); `custom_claim_types` defines up
  to 25 workspace claim types; `todo_upcoming_days` (default 4) sets the Desk deadline window.
- **Check after `/read`** (`verify_after_read`, on): a `/read` started in litkit is followed by `/verify` on the claims it
  wrote. Undo of the read removes the warnings too. Not for `/read` typed in the OpenCode terminal.
- **Embeddings & index**: Settings includes a live Ollama model picker (via Ollama's `GET /api/tags`), custom model &
  query/document prefix fields, live index status, and **Rebuild Index**.
- **Hybrid search tuning**: Settings exposes `Lexical | Balanced | Semantic` presets, lexical/semantic weight slider,
  default limit, surrounding-paragraph context toggle (`search_context_paragraphs`, default on — returns `prev_text`/`next_text`
  for matched source chunks; overridable via `context` on `/api/search`, `litkit_search`/`litkit_blind_search`, and `litkit search --[no-]context`),
  RRF `k`, candidate pool size, opt-in `search_score_floor` (`search_min_cosine`, `search_near_margin`), inline auto-embed
  cap (`search_auto_embed_max`), and **Reset defaults**.
- **Extraction ontology**: `model` items are explanations or processes (`model_type`); `methods` (`mt-`: techniques, algorithms,
  AI models) hold one record per method, a passage per source, and mergeable names; quote `label` values are
  `limitation`, `assumption`, `future-work`, `definition`, and `critique` (your or an AI's criticism; shown beside claims, never evidence).

## Sources, notes & evaluations

- **What to read next** (Sources): works your papers cite that you do not have, most cited first, per collection. Read
  offline from their reference lists (APA, Harvard, IEEE, ACM, Nature, Vancouver, German styles); derived, not stored.
  Adding the paper takes it off the list and links it to the cited claims about it.
- **Scanned PDFs**: Docker Docling + Tesseract OCR covers English, German, French, and Spanish; text-layer PDFs work in
  any language.
- **Removing a source**: `GET /api/sources/{ref}/delete-plan` previews items resting solely vs partly on the source
  before `DELETE /api/sources/{ref}`.
- **Annotations, notes & sparring**: [NOTES.md](NOTES.md).
- **Manuscripts**: stored under `sources/manuscripts/<id>/`, blocked from Research evidence/search/knowledge/reviews/viz
  (manuscript `/viz` figures stay segregated in `grading` scope per dossier), and evaluated via `/verify --manuscript`
  or opt-in `manuscript-chat` (Review Notes & annotations) into `evaluation_findings` / `annotations` with papers-only coverage.
- **Live updates**: `litdesk` subscribes to `GET /api/events` (bounded SSE) for real-time SQLite commit invalidations.

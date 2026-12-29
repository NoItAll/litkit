# Setup

From a fresh clone to `litdesk` with agents. Short version: [README, Setup](../README.md#setup).
Runs via Docker (`bin/litkit-docker`) + Docker Sandboxes (`bin/litkit-sbx`); no native/host mode.

## What you need
| | For | Notes |
|---|---|---|
| **Docker Desktop** / Rancher Desktop | `litdesk` (Angular 21), FastAPI (`:8765`/`:8766`), SQLite, CLI, offline Docling | macOS/Windows (Linux Docker Engine uses `docker0`, not loopback; [SAFETY](SAFETY.md)) |
| **Docker Sandboxes** (`sbx` CLI) | OpenCode v2 agents | install & `sbx login`: [Get started](https://docs.docker.com/sandboxes/get-started/) |
| **Ollama** on the host | SQLite embeddings & optional local chat | `ollama pull embeddinggemma-2:740m` (and e.g. `qwen3:8b` for local chat); `OLLAMA_CONTEXT_LENGTH=32768` |

Clone outside cloud-synced folders (Docker binds and SQLite WAL need local POSIX files).

## Steps (on your machine, in the checkout)
1. **Workspace**: `cp .env.example .env` and set `LITKIT_WORKSPACE` (or `LITKIT_VAULT`) to a dedicated folder outside
   this checkout (created if missing). Workspaces inside the checkout or mixed with unrelated files are refused.
2. **Sandbox**: `bin/litkit-sbx setup [--kit <name>]` creates sandbox `litkit` (`LITDESK_SANDBOX` or `LITKIT_INSTANCE` renames it; default kit `opencode`, override via `--kit` or `LITKIT_SBX_KIT`):
   - mounts ONLY `$LITKIT_WORKSPACE/sources/papers:/workspace/sources/papers:ro` and `/opt/litkit/{bin,litkit,opencode}:ro` (no `.litkit/`, `manuscripts/`, or `inbox/`);
   - verifies system `python3` and OpenCode v2 (`2.*`) inside `sbx` (zero Python venv);
   - publishes `127.0.0.1:${LITKIT_OPENCODE_PORT:-4096}` and allows `localhost:${LITKIT_MCP_PORT:-8766}` (+ Ollama unless `LITKIT_NO_OLLAMA=1`);
   - ensures host-side bridge secrets exist in `~/.local/state/litkit/bridge-<sandbox>.env` (`0600`) when not passed via env.
3. **Models, plugins, auth & egress**: trusted and owned by the user / `sbx` kit (`bin/litkit-sbx shell`, `sbx policy`).
   `serve` starts the existing sandbox's default kit launcher via `sbx run`, so launch-time model discovery runs as
   usual. Litkit adds its file/tool/MCP configuration through an ephemeral overlay ([SAFETY](SAFETY.md)).

## Every session
- **Terminal 1**: `bin/litkit-sbx serve` (Ctrl-C stops). Attach a terminal UI anytime with `bin/litkit-sbx tui`.
- **Terminal 2**: `bin/litkit-docker` — loads the same host-side bridge secrets into `litkit-gate`, opens
  `http://127.0.0.1:8765/?token=…`, and exposes `agent-mcp` on `127.0.0.1:8766`.
- **Server / multi-instance**: set `LITKIT_INSTANCE=<id>`, distinct ports/workspace, `OPENCODE_SERVER_PASSWORD` + `LITKIT_AGENT_TOKEN` via env, `--no-build` (`LITKIT_NO_BUILD=1`), `LITKIT_NO_OPEN=1`, and optionally `LITKIT_NO_OLLAMA=1`.
- **First build**: builds Angular 21 in a Node 22 build stage (discarded from the Python-only runtime image) and bakes
  offline Docling + Tesseract (several GB). `bin/litkit-docker build --no-docling` builds a smaller pypdfium2-only image;
  `bin/litkit-docker build --fresh` rebuilds with `--no-cache` for fresh OS security updates.
- **CLI**: `bin/litkit-docker litkit <cmd>` proxies via `/tmp/litdesk-cli/sock` to the live server when running. Put
  files to ingest in `$LITKIT_WORKSPACE/inbox/`.
- **Stop**: `bin/litkit-docker stop`; `.litkit/litkit.db`, `sources/`, and state persist ([DATA_ACCESS](DATA_ACCESS.md)).

## Environment variables
Read from the environment or `$LITKIT_ENV` (default `<checkout>/.env`, template [.env.example](../.env.example)).
Internal bridge secrets (`OPENCODE_SERVER_PASSWORD`, `LITKIT_AGENT_TOKEN`) default to `~/.local/state/litkit/bridge-<sandbox>.env` (`0600`) on the host, or can be injected via caller env on a server (≥ 16 non-whitespace chars, no placeholder).

| Variable | Default | Use |
|---|---|---|
| `LITKIT_WORKSPACE` (`LITKIT_VAULT`) | none (required) | Dedicated workspace outside this checkout (`.litkit/litkit.db`, `sources/`, `inbox/`, `exports/`) |
| `LITKIT_EMBED_MODEL` | `embeddinggemma-2:740m` | Host Ollama embedding model (re-run `litkit index` after changing) |
| `LITKIT_OLLAMA_URL` | `http://localhost:11434` (`http://host.docker.internal:<port>` in container/sbx) | Host Ollama endpoint for embeddings and local chat discovery |
| `LITKIT_QUERY_PREFIX`, `LITKIT_DOC_PREFIX` | none (Qwen3 query prefix auto) | Optional embedding prefixes for query and document text |
| `LITKIT_EXTRACTOR` | `auto` | PDF backend: `auto` (Docling if installed, else pypdfium2), `pypdfium2`, or `docling` |
| `LITKIT_PORT` | `8765` | Host loopback port for the `litdesk` browser UI |
| `LITKIT_MCP_PORT` | `8766` | Host loopback port for the sandbox-to-backend MCP endpoint |
| `LITKIT_OPENCODE_PORT` | `4096` | Host loopback port publishing `sbx` OpenCode |
| `LITDESK_AGENT_URL` | `LITDESK_SANDBOX` port, else `LITKIT_OPENCODE_PORT`/`4096` | Override OpenCode URL routed through `litkit-gate` |
| `LITDESK_SANDBOX`, `LITKIT_SBX_KIT` | `litkit` (`litkit-<inst>`), `opencode` | Sandbox name and `sbx` kit |
| `LITKIT_INSTANCE` | none | Lowercase instance ID scoping container/network/sandbox names for multi-instance servers |
| `LITKIT_NO_OLLAMA`, `LITKIT_NO_BUILD`, `LITKIT_NO_OPEN` | `0` | Server/headless toggles: disable Ollama wiring, skip `docker build`, skip browser open |
| `LITKIT_STATE_DIR` | Docker volume `litkit-state-<id>` | Optional host folder for container caches/state |
| `LITKIT_AUTO_NAME_ON_UPLOAD`, `LITKIT_EXTRACT_ON_ADD` | `true`, `false` | Optional initial defaults for upload auto-naming & extract-on-add (persisted in Settings) |
| `OPENCODE_SERVER_USERNAME` | `opencode` | OpenCode Basic Auth username held by `litkit-gate` |

## Filing PDFs from `inbox/`
Drop PDFs into `$LITKIT_WORKSPACE/inbox/` (or upload in `litdesk`), then run `/inbox` (`litkit_inbox_list` returns
capped, tag-escaped page-1 text; `litkit_inbox_file` verifies metadata verbatim against page 1 server-side), or run
`bin/litkit-docker litkit ingest <path> --kind paper`.

## Troubleshooting
| Message | Fix |
|---|---|
| `no workspace set` / `set LITKIT_WORKSPACE` | step 1 (`.env`) |
| `sbx not found on PATH` | install `sbx` |
| `… litkit's folder` / `does not look like a litkit workspace` | use a dedicated `LITKIT_WORKSPACE` folder |
| `invalid X-Agent-Token` (HTTP 401 on `:8766`) | restart `bin/litkit-sbx serve` and `bin/litkit-docker` so both share the same bridge secrets |
| OpenCode HTTP 401 / 502 | start `bin/litkit-sbx serve` and restart `bin/litkit-docker` |
| Undo conflict (HTTP 409) | later human edit or active session; check history |

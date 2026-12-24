# Setup

From a fresh clone to `litdesk` with agents. Short version: [README, Setup](../README.md#setup).
Only Docker (`bin/litkit-docker`) + `sbx` (`bin/litkit-sbx`) is supported; there is no native/host install.

## What you need
| | For | Notes |
|---|---|---|
| **Docker Desktop** / Rancher Desktop | `litdesk` (Angular 21), FastAPI (`:8765`/`:8766`), SQLite, CLI, offline Docling | macOS/Windows (Linux Docker Engine uses `docker0`, not loopback; [SAFETY](SAFETY.md)) |
| **Docker Sandboxes** (`sbx` CLI) | OpenCode v2.5.1 agents | install & `sbx login`: [Get started](https://docs.docker.com/sandboxes/get-started/) |
| **Ollama** on the host | SQLite embeddings & optional local chat | `ollama pull embeddinggemma-2:740m`; `OLLAMA_CONTEXT_LENGTH=32768` |

Clone outside cloud-synced folders (Docker binds and SQLite WAL need local POSIX files).

## Steps (on your machine, in the checkout)
1. **Workspace**: `cp .env.example .env` and set `LITKIT_WORKSPACE` (or `LITKIT_VAULT`) to a dedicated folder outside
   this checkout (created if missing). Workspaces inside the checkout or mixed with unrelated files are refused.
2. **Sandbox**: `bin/litkit-sbx setup [--kit <name>]` creates sandbox `litkit` (`LITDESK_SANDBOX` renames it; default kit `opencode`, override via `--kit` or `LITKIT_SBX_KIT`). `sbx` needs a default-deny policy that still allows `registry.npmjs.org` during setup:
   - mounts ONLY `$LITKIT_WORKSPACE/sources:/workspace/sources:ro` and `/opt/litkit/{bin,litkit,opencode}:ro` (no `.litkit/litkit.db` or `inbox/` in `sbx`);
   - installs SHA-512-pinned OpenCode 2.5.1 and uses system `/usr/bin/python3` for stdlib `litkit/mcp_proxy.py` (zero Python venv in `sbx`);
   - generates `OPENCODE_SERVER_PASSWORD` & `LITKIT_AGENT_TOKEN` in `~/.config/litkit/env` (`0600`) with
     `LITKIT_MCP_URL=http://host.docker.internal:8766` (re-runs preserve keys, backfill missing tokens, and update
     `LITKIT_MCP_URL` when `LITKIT_MCP_PORT` changes), and publishes `127.0.0.1:4096`.
3. **Models & providers**: configured in your `sbx` `opencode` kit or OpenCode's own config/auth. `bin/opencode-litkit`
   forwards only safe model/provider keys (keeping `{env:...}` unexpanded), discovers models from OpenAI-compatible
   HTTPS providers (`/model/info` or `/v1/models`) and host Ollama (`/api/tags`) without contacting `models.opencode.ai`,
   and keeps `litkit`'s policies, permissions, and MCP authoritative.
4. **Egress**: `setup` allows `localhost:11434` (`POST /v1/**` inference + read-only `GET /api/tags` discovery, blocking
   other `/api/*` endpoints), `localhost:8766` (`LITKIT_MCP_PORT`), discovered HTTPS provider hosts, and repeatable
   `--allow-host <host>` (e.g. a gateway host, `api.anthropic.com`, or `models.opencode.ai`), denying all other rules
   for this sandbox only. `serve`, `tui`, and `check` verify the lock on every start.

## Every session
- **Terminal 1**: `bin/litkit-sbx serve` (Ctrl-C stops). Attach a terminal UI anytime with `bin/litkit-sbx tui`.
- **Terminal 2**:
  ```bash
  OPENCODE_SERVER_PASSWORD="$(bin/litkit-sbx password)" \
    LITKIT_AGENT_TOKEN="$(bin/litkit-sbx token)" \
    bin/litkit-docker
  ```
  Opens `http://127.0.0.1:8765/?token=…` and exposes `agent-mcp` on `127.0.0.1:8766`.
- **First build**: builds Angular 21 in a Node 22 build stage (discarded from the Python-only runtime image) and bakes
  offline Docling + Tesseract (several GB). `bin/litkit-docker build --no-docling` builds a smaller PyMuPDF-only image;
  `bin/litkit-docker build --fresh` rebuilds with `--no-cache` for fresh OS security updates.
- **CLI**: `bin/litkit-docker litkit <cmd>` proxies via `/tmp/litdesk-cli/sock` to the live server when running. Put
  files to ingest in `$LITKIT_WORKSPACE/inbox/`.
- **Stop**: `bin/litkit-docker stop`; `.litkit/litkit.db`, `sources/`, and state persist ([DATA_ACCESS](DATA_ACCESS.md)).

## Environment variables
Read from the environment or `$LITKIT_ENV` (default `<checkout>/.env`, template [.env.example](../.env.example)).
`OPENCODE_SERVER_PASSWORD` and `LITKIT_AGENT_TOKEN` live only in `bin/litkit-sbx env` (`0600`), never `.env`. A rotated password needs ≥ 16 non-whitespace chars and must not look like a placeholder (e.g. contain "replace").

| Variable | Default | Use |
|---|---|---|
| `LITKIT_WORKSPACE` (`LITKIT_VAULT`) | none (required) | Dedicated workspace outside this checkout (`.litkit/litkit.db`, `sources/`, `inbox/`, `exports/`) |
| `LITKIT_EMBED_MODEL` | `embeddinggemma-2:740m` | Host Ollama embedding model (re-run `litkit index` after changing) |
| `LITKIT_OLLAMA_URL` | `http://localhost:11434` (`http://host.docker.internal:<port>` in container/sbx) | Host Ollama endpoint for embeddings and local chat discovery |
| `LITKIT_QUERY_PREFIX`, `LITKIT_DOC_PREFIX` | none (Qwen3 query prefix auto) | Optional embedding prefixes for query and document text |
| `LITKIT_EXTRACTOR` | `auto` | PDF backend: `auto` (Docling if installed, else PyMuPDF), `pymupdf`, or `docling` |
| `LITKIT_PORT` | `8765` | Host loopback port for the `litdesk` browser UI |
| `LITKIT_MCP_PORT` | `8766` | Host loopback port for the sandbox-to-backend MCP endpoint |
| `LITKIT_OPENCODE_PORT` | `4096` | Host loopback port publishing `sbx` OpenCode |
| `LITDESK_AGENT_URL` | `LITDESK_SANDBOX` port, else `LITKIT_OPENCODE_PORT`/`4096` | Override OpenCode URL routed through `litkit-gate` |
| `LITDESK_SANDBOX` | `litkit` (`bin/litkit-sbx`); unset fallback in `bin/litkit-docker` | Name of the `sbx` sandbox running OpenCode |
| `LITKIT_STATE_DIR` | Docker volume `litkit-state-<id>` | Optional host folder for container caches/state |
| `OPENCODE_SERVER_USERNAME` | `opencode` | OpenCode Basic Auth username held by `litkit-gate` |

## Filing PDFs from `inbox/`
Drop PDFs into `$LITKIT_WORKSPACE/inbox/` (or upload in `litdesk`), then run `/inbox` (`litkit_inbox_list` returns
capped, tag-escaped page-1 text; `litkit_inbox_file` verifies metadata verbatim against page 1 server-side), or run
`bin/litkit-docker litkit ingest <path> --kind paper`.

## Troubleshooting
| Message | Fix |
|---|---|
| `no workspace set` / `set LITKIT_VAULT` | step 1 (`.env`) |
| `sbx not found on PATH` | install Docker Sandboxes (`sbx`) |
| `… litkit's folder` / `is non-empty and does not look like a litkit workspace` | point `LITKIT_WORKSPACE` / `LITKIT_VAULT` at a dedicated folder |
| `invalid X-Agent-Token` (HTTP 401 on `:8766`) | pass `LITKIT_AGENT_TOKEN="$(bin/litkit-sbx token)"` to `bin/litkit-docker` |
| OpenCode HTTP 401 / 502 | start `bin/litkit-sbx serve` and pass `OPENCODE_SERVER_PASSWORD="$(bin/litkit-sbx password)"` |
| `sbx egress policy is not default-deny` | step 4; re-run `bin/litkit-sbx setup [--allow-host <host>]` |
| `UndoConflictError` (HTTP 409) | a later human revision touched an affected row; check entity history first |

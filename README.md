# litkit — agent-assisted literature work

AI agents (OpenCode v2) read, structure, and synthesise papers; `litkit` verifies every quote deterministically, and
`/verify` has a second agent check claims (numbers, direction, scope) against them. Everything lives
in a local SQLite workspace (`$LITKIT_WORKSPACE/.litkit/litkit.db`) with immutable `sources/` media, an Angular 21
browser UI (`litdesk`), and complete portable GFM Markdown export. You make all decisions; agents propose.

License: [MIT](LICENSE). PyMuPDF, which litkit needs, is AGPL-3.0 (or commercial), and so is a build that bundles it.

See [VISION](docs/VISION.md) · [FEATURES](docs/FEATURES.md) · [REFERENCE](docs/REFERENCE.md) · [ARCHITECTURE](docs/ARCHITECTURE.md) · [GROUNDING](docs/GROUNDING.md) · [SAFETY](docs/SAFETY.md) · [UNDO](docs/UNDO.md) ·
[NOTES](docs/NOTES.md) · [SETUP](docs/SETUP.md) · [DATA_ACCESS](docs/DATA_ACCESS.md) · [AGENT_ACCESS](docs/AGENT_ACCESS.md) · [opencode/AGENTS.md](opencode/AGENTS.md).

## Setup

Clone outside cloud-synced folders. Requires Docker Desktop or Rancher Desktop, [Docker Sandboxes](https://docs.docker.com/sandboxes/get-started/)
(`sbx`, `sbx login`; litkit needs a default-deny `sbx` policy that still allows `registry.npmjs.org` during setup), and host Ollama (for local embeddings and optional local chat). Troubleshooting: [SETUP](docs/SETUP.md).
`.env` sets the workspace path; providers, keys, and models live in OpenCode / `sbx` (never `.env`).

### 1. Workspace and sandbox (once)
```bash
cp .env.example .env               # set LITKIT_WORKSPACE (full path or ~/...): dedicated folder outside checkout
ollama pull embeddinggemma-2:740m  # host: embeddings stored in SQLite for hybrid search (not a chat model)
bin/litkit-sbx setup               # sandbox litkit: OpenCode 2.5.1, sources/ :ro, code :ro, port 127.0.0.1:4096;
                                   # stdlib mcp_proxy on system python3 (no venv); egress locked to Ollama + MCP
```
Workspaces inside the checkout or mixed with unrelated files are refused. Before `sbx rm`: [recovery](docs/DATA_ACCESS.md#sandbox-recovery).

### 2. Models & providers (pick at least one chat model)
`litkit` does not manage model providers or API keys — pick either a local Ollama chat model or a remote provider
(or a custom `sbx` kit via `--kit <name>` / `LITKIT_SBX_KIT`), then select discovered models live in **Settings**:
- **(a) Local (Ollama)**: pull a chat model (set `OLLAMA_CONTEXT_LENGTH=32768`; `setup` already allows `POST /v1/**`
  and `GET /api/tags` on host Ollama, respecting `LITKIT_OLLAMA_URL`):
  ```bash
  ollama pull qwen3:8b             # example local chat model (discovered automatically)
  ```
- **(b) Remote provider / gateway**: add your provider key (or run `opencode auth login` inside `bin/litkit-sbx shell`)
  and allow its HTTPS host (repeatable; `setup` also auto-allows HTTPS hosts in OpenCode's config on first create):
  ```bash
  bin/litkit-sbx env                                    # add e.g. ANTHROPIC_API_KEY=... or gateway env vars
  bin/litkit-sbx setup --allow-host api.anthropic.com   # allow provider host (e.g. api.openai.com, gateway host)
  ```

### 3. Every session
```bash
bin/litkit-sbx serve                    # terminal 1: OpenCode server (also: tui [attaches], check, shell)
bin/litkit-docker                       # terminal 2: opens http://127.0.0.1:8765/?token=… (auto-reads sbx secrets)
bin/litkit-docker litkit search "spacing"     # any CLI command inside (proxied via UDS to live server)
bin/litkit-docker stop                  # also: open, url, logs, shell, build [--docling|--no-docling] [--fresh]
```
**Sandbox password & token**: `bin/litkit-sbx setup` generates `OPENCODE_SERVER_PASSWORD` and `LITKIT_AGENT_TOKEN` in
the sandbox's `~/.config/litkit/env` (`0600`). When `sbx` is on `PATH`, `bin/litkit-docker` fetches both automatically
via `bin/litkit-sbx password` and `bin/litkit-sbx token` (or pass them explicitly in the environment; never put them in
`.env`) and forwards them only to `litkit-gate`. To rotate the password manually (≥ 16 non-whitespace chars, no
placeholder), run `bin/litkit-sbx env`, edit `OPENCODE_SERVER_PASSWORD`, and restart `bin/litkit-sbx serve` and
`bin/litkit-docker`.

Only Docker + `sbx` is supported (`bin/litkit`, `bin/opencode-litkit` are internal entry points); never run bare
`opencode` (it skips `opencode/`). Guards: [SAFETY](docs/SAFETY.md), [DATA_ACCESS](docs/DATA_ACCESS.md), [AGENT_ACCESS](docs/AGENT_ACCESS.md).

## Chat modes & OpenCode flow

Interactive chat uses OpenCode `/prompt` (never `/command` jobs) with live server-side `Propose` / `Search library`
gating in `agent_app.py`. Full 19-agent / 47-tool matrix: [AGENT_ACCESS](docs/AGENT_ACCESS.md).

```mermaid
flowchart LR
  U["User / UI"] -->|"/discuss../devil, /viz, /compact"| BE["litkit backend"]
  BE -->|"Reader"| R["litdesk-chat"]
  BE -->|"Grading"| G["manuscript-chat"]
  BE -->|"Synth"| S["analyst-propose"]
  BE -. "Full brief (R/G)" .-> H["helper (0 tools)"]
  R -->|"subagent (/viz)"| V["visualizer"]
  S -->|"subagent (/viz)"| V
  R -->|"lit-*"| SK["Skills (skill tool)"]
  G -->|"lit-verify"| SK
  S -->|"lit-ask, lit-propose"| SK
  V -->|"lit-viz"| SK
  R -->|"28 MCP (no raw read)"| MCP["litkit_* MCP"]
  G -->|"12 MCP (no raw read)"| MCP
  S -->|"21 MCP + read"| MCP
  V -->|"3 viz_* MCP"| MCP
```

| Mode | Agent | Slash actions | Skills | Tools (built-in + `litkit_*` MCP) | Subagents / helpers |
|---|---|---|---|---|---|
| **Reader** | `litdesk-chat` | `/discuss`..`/devil`, `/viz`, `/compact` | `lit-*` (`lit-read`, `lit-ask`) | No raw `read`; 11R + 17W MCP (paper-pinned, gated) | `visualizer`; backend `helper` (`small-reader`) |
| **Grading** (`manuscript`) | `manuscript-chat` | `/discuss`..`/devil`, `/compact` | `lit-verify` | No raw `read`; 11R (`eval_read`, `manuscript_grep`, `READ_TOOLS`) + `annotate` | None; backend `helper` (`small-reader`) |
| **Synth** | `analyst-propose` | `/discuss`..`/devil`, `/viz`, `/compact` | `lit-ask`, `lit-propose` | `read` (`sources/papers/*`); 12R + 9W MCP (gated) | `visualizer` (3 `viz_*` MCP, `lit-viz`, `todowrite`) |

OpenCode `/command` jobs (`/read`, `/code`, `/propose`, `/verify`, `/inbox`, `/lint`, `/query`) run outside chat via
UI/Desk, backend hooks, or `sbx tui` on `build`, `coder`, `verify`, `analyst` -> subagents `extractor`, `inbox`, `lint`,
`verifier`, `point-checker`, `second-reader`, `blind-auditor`.

## Settings
- Dependencies: regenerate `requirements.txt` with `uv pip compile pyproject.toml --generate-hashes --universal --python-version 3.12 -o requirements.txt`; `requirements-docling.txt` as its header says;
  audit with `pip-audit -r requirements.txt`, scan images with `trivy`/`grype`, and pull fresh OS security updates with `bin/litkit-docker build --fresh` (`--no-cache`).
- Settings come from environment or `$LITKIT_ENV` (default `<checkout>/.env`, template [.env.example](.env.example)); sandbox runtime tokens live in `bin/litkit-sbx env`:

| Variable | Default | Use |
|---|---|---|
| `LITKIT_WORKSPACE` (`LITKIT_VAULT`) | none (required) | workspace directory (`--workspace DIR`): `.litkit/litkit.db`, `sources/`, `inbox/`, `exports/` |
| `LITKIT_EMBED_MODEL` | `embeddinggemma-2:740m` | host Ollama embedding model (re-run `litkit index` on change) |
| `LITKIT_OLLAMA_URL` | `http://localhost:11434` (container/sbx: `host.docker.internal:<port>`) | host Ollama for both `litkit-docker` (embeddings) and `litkit-sbx` (chat discovery/inference) |
| `LITKIT_QUERY_PREFIX`, `LITKIT_DOC_PREFIX` | none | query/document embedding prefixes (Qwen3 auto) |
| `LITKIT_EXTRACTOR` | `auto` | `auto` (Docling in default image, else PyMuPDF), `pymupdf`, `docling` |
| `LITKIT_PORT`, `LITKIT_MCP_PORT`, `LITKIT_OPENCODE_PORT` | `8765`, `8766`, `4096` | host loopback ports for human UI, `agent-mcp`, and `sbx` OpenCode host publication |
| `LITKIT_AGENT_TOKEN`, `LITKIT_MCP_URL` | generated (`0600` in `sbx`); `http://host.docker.internal:8766` | `X-Agent-Token` authenticating `sbx` `mcp_proxy.py` to `litkit-gate` (`bin/litkit-sbx token`) |
| `LITKIT_STATE_DIR` | Docker volume `litkit-state-<id>` | optional host folder for container state/caches (immune to Docker volume prune) |
| `LITDESK_AGENT_URL`, `LITDESK_SANDBOX` | `LITDESK_SANDBOX` port (`4096`); `litkit` | OpenCode URL (routed via `litkit-gate`) and `sbx` name; LLMs are selected live from OpenCode in Settings |
| `OPENCODE_SERVER_USERNAME`, `OPENCODE_SERVER_PASSWORD` | `opencode`, generated (`0600` in `sbx`, ≥ 16 chars) | OpenCode Basic Auth (`bin/litkit-sbx env`, `password`); `litkit-gate` injects it (`litkit-docker` never sees it) |

### Docling
Docling runs strictly offline (built-in PDF text, Tesseract CLI on scans in English/German/French/Spanish, TableFormer
tables, figure captions; no EasyOCR/RapidOCR/remote services/local VLMs). Included by default in Docker
(`requirements-docling.txt`; `--no-docling` builds PyMuPDF-only).

## Everyday use
Start OpenCode with `bin/litkit-sbx serve` (attach a terminal UI anytime with `bin/litkit-sbx tui`). Core slash commands (`opencode/AGENTS.md`):
```
/read <slug> [--only paper_rqs,findings,limitations,definitions,methods,cited,profile,models,critique] [--full] [--for <rq-id>]
/code <codebook> [--mode deductive|style-guided|hybrid] [--in <scope>]
/inbox
/query <question> [--in <scope>]
/discuss | /brainstorm | /criticize | /counterfactual | /devil
/propose question|model|clusters|rq-clusters [--in <scope>]   # also: answers|compare <rq-id>, summary --focus "<text>"
/propose inclusion|cells --review <name>
/verify [<slug-or-id> | --in <scope> | --manuscript <eval-or-slug>]
/verify --blind <review> | --blind <slug-or-id>|--in <scope> [--search|--full]
/lint [<slug> ...]
```
All arguments: [REFERENCE](docs/REFERENCE.md#slash-command-arguments). CLI commands run in `litkit-docker` (proxying
through `/tmp/litdesk-cli/sock` to the live server when running):
```bash
bin/litkit-docker litkit ingest inbox/paper.pdf --kind paper  # paper, transcript, or manuscript (relative to workspace)
bin/litkit-docker litkit index                              # compute & store float32 embeddings in SQLite
bin/litkit-docker litkit search "spacing" -k 10             # hybrid FTS5 + SQLite vector search (--lexical for BM25)
bin/litkit-docker litkit grep "p < 0\\.05"                  # subprocess-isolated regex search
bin/litkit-docker litkit k list --kind finding              # list knowledge items
bin/litkit-docker litkit k check <item_id> accept           # approve (✓ -> promotes owner="human") or reject (✗)
bin/litkit-docker litkit code list                          # manage 3-tier qualitative codebooks & AI codings
bin/litkit-docker litkit delete <ref> --dry-run             # preview/delete source(s) (human items preserved by default)
bin/litkit-docker litkit export paper <slug> -o paper.md    # GFM Markdown into exports/ (26 artifact kinds)
bin/litkit-docker litkit export workspace -o backup.zip     # full workspace export into exports/ with INDEX.md & links
bin/litkit-docker litkit undo <session_id>                  # atomic SQLite revision undo (refuses human conflicts)
bin/litkit-docker litkit openapi > ui/openapi.json          # export OpenAPI 3.1 schema offline for Angular codegen
```
- **Models & providers**: `bin/opencode-litkit` forwards only safe model/provider config from OpenCode / your `sbx` kit
  (stripping untrusted permissions, policies, MCP, and plugins). Inspect via `bin/litkit-sbx check`.
- **Browser UI (`litdesk`)**: Angular 21+ SPA with **Research | Grading** mode toggle (**Desk · Sources · Collections · Coding · Synth & Notes · Reviews · Knowledge** and **Dossiers · Rubrics**).

## Safety
- **Isolation, persistence & operator contracts**: [DATA_ACCESS](docs/DATA_ACCESS.md#operator-contracts).
- **Agent, HTTP, DB & Docker guards**: [SAFETY](docs/SAFETY.md).

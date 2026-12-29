# litkit — agent-assisted literature work

AI agents (OpenCode v2) read, structure, and synthesise papers; `litkit` verifies every quote deterministically, and
`/verify` has a second agent check claims (numbers, direction, scope) against them. Everything lives in a local SQLite
workspace (`$LITKIT_WORKSPACE/.litkit/litkit.db`) with immutable `sources/` media, a browser UI (`litdesk`), and
complete portable Markdown export. You make all decisions; agents propose.

License: [MIT](LICENSE).

See [VISION](docs/VISION.md) · [FEATURES](docs/FEATURES.md) · [REFERENCE](docs/REFERENCE.md) · [ARCHITECTURE](docs/ARCHITECTURE.md) · [GROUNDING](docs/GROUNDING.md) · [SAFETY](docs/SAFETY.md) · [UNDO](docs/UNDO.md) ·
[NOTES](docs/NOTES.md) · [SETUP](docs/SETUP.md) · [DATA_ACCESS](docs/DATA_ACCESS.md) · [AGENT_ACCESS](docs/AGENT_ACCESS.md) · [opencode/AGENTS.md](opencode/AGENTS.md).

## Setup

Clone outside cloud-synced folders. Requires Docker Desktop or Rancher Desktop, [Docker Sandboxes](https://docs.docker.com/sandboxes/get-started/)
(`sbx`, `sbx login`), and optionally host Ollama (for local embeddings and local chat). Setup details and
troubleshooting: [SETUP](docs/SETUP.md). `.env` sets the workspace path; providers, LLM keys, models, and remote egress
belong to OpenCode and your `sbx` kit (never `.env`).

### 1. Workspace and sandbox (once)
```bash
cp .env.example .env               # set LITKIT_WORKSPACE (full path or ~/...): dedicated folder outside checkout
ollama pull embeddinggemma-2:740m  # host: embeddings for hybrid search (not a chat model)
bin/litkit-sbx setup               # sandbox litkit: read-only sources/papers/, loopback port, MCP + Ollama allows
```
Workspaces inside the checkout or mixed with unrelated files are refused. Before `sbx rm`: [recovery](docs/DATA_ACCESS.md#sandbox-recovery).

### 2. Models & providers (pick at least one chat model)
`litkit` does not manage model providers, API keys, or remote egress. Pick a local Ollama chat model or configure a
remote provider inside `sbx` (or use your org's `sbx` kit via `--kit <name>` / `LITKIT_SBX_KIT`), then select models
live in **Settings**:
- **(a) Local (Ollama)**: pull a chat model (set `OLLAMA_CONTEXT_LENGTH=32768`; Ollama on your host is already allowed
  for the sandbox):
  ```bash
  ollama pull qwen3:8b             # example local chat model (discovered automatically)
  ```
- **(b) Remote provider / gateway**: configure auth/providers inside `bin/litkit-sbx shell` (e.g. `opencode auth login`
  or your kit's credentials) and allow any needed host with `sbx policy allow network --sandbox litkit <host>`.

### 3. Every session
```bash
bin/litkit-sbx serve                    # terminal 1: OpenCode server (also: tui, check, shell)
bin/litkit-docker                       # terminal 2: opens http://127.0.0.1:8765/?token=…
bin/litkit-docker litkit search "spacing"     # run any CLI command inside the container
bin/litkit-docker stop                  # also: open, url, logs, shell, build [--docling|--no-docling] [--fresh]
```
**Security boundary (`litkit-gate`)**: `litkit-gate` sits between the `litkit-docker` app container and the `sbx`
sandbox (and optional host Ollama), and relays agent tool calls back to the backend after checking `X-Agent-Token`.
`litkit-gate` holds the internal bridge secrets (`OPENCODE_SERVER_PASSWORD` and `LITKIT_AGENT_TOKEN`) — the app
container never sees them — and forwards only allowlisted traffic. Locally, those bridge secrets are auto-generated
once on the host (`~/.local/state/litkit/bridge-<sandbox>.env`, `0600`) and shared transparently between `litkit-sbx`
and `litkit-docker`; on a server, pass them via environment variables alongside `LITKIT_INSTANCE`.

Only Docker + `sbx` is supported; never run bare `opencode` (it skips `opencode/`). Guards: [SAFETY](docs/SAFETY.md),
[DATA_ACCESS](docs/DATA_ACCESS.md), [AGENT_ACCESS](docs/AGENT_ACCESS.md).

## Agents, skills & commands

Interactive chats in `litdesk` are read-only by default. Toggle **Search library** to widen reading scope, and toggle
**Allow proposals** (Research) or **Allow annotations & review notes** (Grading) per chat when you want the agent to
propose changes, annotations, or review notes. Full permission matrix: [AGENT_ACCESS](docs/AGENT_ACCESS.md).

- **Skills (19)**: `lit-ask`, `lit-read`, `lit-read-rq`, `lit-critique`, `lit-code`,
  `lit-propose-{synthesis,compare,clusters,summary,note-claims}`, `lit-review-{screen,cells}`,
  `lit-verify-{claims,blind-grid,blind-audit,note,manuscript}`, `lit-manuscript-chat`, `lit-viz`.
- **Chat-only commands (2)**: `/viz` (creates or updates figures via `visualizer` in Research chats) and `/compact`
  (condenses long chat history).
- **Slash commands (12)**:
  - `/read`, `/inbox`, `/lint` — run as subagents directly in `sbx tui` (and via `build` from backend hooks)
  - `/code` — qualitative coding (`coder`)
  - `/verify` — quote, claim, note, blind, and manuscript verification (`verify`)
  - `/propose` — grounded synthesis, review, and note proposals (`build`)
  - `/query` and sparring (`/discuss`, `/brainstorm`, `/criticize`, `/counterfactual`, `/devil`) — read-only cross-paper
    Q&A and critique (`analyst`)

| Agents | Role |
|---|---|
| `litdesk-chat`, `analyst-propose`, `manuscript-chat` | Interactive UI chats: **Reader** (single paper), **Synth** (cross-paper), and **Grading** (manuscript dossier) |
| `analyst`, `coder`, `verify`, `extractor`, `inbox`, `lint` | Core workflows: Q&A/sparring, qualitative coding, verification coordinator, paper extraction, inbox filing, workspace repair |
| `verifier`, `point-checker`, `second-reader`, `blind-auditor` | Independent checks: claim verification, note point-checks, blind review-grid extraction, blind fact audit |
| `visualizer`, `helper` | Research-chat figures (`/viz`) and small zero-tool helper tasks (briefs, auto-naming) |
| `build`, `general`, `plan`, `explore` | OpenCode built-ins without shell, web, or file edits: `build`/`general` may use `litkit` write tools (e.g. `/propose`), `plan` is read-only, `explore` has no `litkit` tools |

## Everyday use

Start OpenCode with `bin/litkit-sbx serve` (attach a terminal UI anytime with `bin/litkit-sbx tui`, and inspect loaded
agents and confirm sandbox authentication is enforced with `bin/litkit-sbx check`). Core slash commands (`opencode/AGENTS.md`):
```
/read <slug> [--only paper_rqs,findings,limitations,critique,cited,questions,assumptions,future_work,definitions,methods,profile,custom:<slug>] [--full] [--for <rq-id>]
/code <codebook> [--mode deductive|style-guided|hybrid] [--in <scope>]
/inbox
/query <question> [--in <scope>]
/discuss | /brainstorm | /criticize | /counterfactual | /devil
/propose question|model|clusters|rq-clusters [--in <scope>]   # also: answers|compare <rq-id>, summary --focus "<text>"
/propose inclusion|cells --review <name>                      # also: /propose claims --note <slug>
/verify [<slug-or-id> | --in <scope> | --note <slug> | --manuscript <eval-or-slug>]
/verify --blind <review> | --blind <slug-or-id>|--in <scope> [--search|--full]
/lint [<slug> ...]
```
All arguments: [REFERENCE](docs/REFERENCE.md#slash-command-arguments). Run CLI commands through `bin/litkit-docker`:
```bash
bin/litkit-docker litkit ingest inbox/paper.pdf --kind paper  # paper, transcript, or manuscript (relative to workspace)
bin/litkit-docker litkit index                              # build embeddings for hybrid search
bin/litkit-docker litkit search "spacing" -k 10             # hybrid keyword + semantic search (--lexical for BM25)
bin/litkit-docker litkit grep "p < 0\\.05"                  # regex search across sources
bin/litkit-docker litkit k list --kind finding              # list knowledge items
bin/litkit-docker litkit k check <item_id> accept           # approve (✓ -> promotes owner="human") or reject (✗)
bin/litkit-docker litkit code list                          # manage 3-tier qualitative codebooks & AI codings
bin/litkit-docker litkit delete <ref> --dry-run             # preview/delete source(s) (human items preserved by default)
bin/litkit-docker litkit export paper <slug> -o paper.md    # Markdown export into exports/ (25 artifact kinds)
bin/litkit-docker litkit export workspace -o backup.zip     # full workspace backup into exports/
bin/litkit-docker litkit undo <session_id>                  # atomic undo (refuses human conflicts)
```

- **Browser UI (`litdesk`)**: **Research | Grading** mode toggle — **Desk · Sources · Collections · Coding · Synth & Notes · Reviews · Knowledge** and **Dossiers · Rubrics**.
- **PDF extraction (Docling)**: runs strictly offline for PDF text, OCR on scans (English, German, French, Spanish),
  tables, and figure captions. Included by default; pass `--no-docling` to `bin/litkit-docker build` for a smaller
  pypdfium2-only image.

## Configuration

Common settings for `.env` (template: [.env.example](.env.example)). See [SETUP](docs/SETUP.md#environment-variables)
for the full list.

| Variable | Default | Use |
|---|---|---|
| `LITKIT_WORKSPACE` | none (required) | Dedicated workspace directory (`.litkit/litkit.db`, `sources/`, `inbox/`, `exports/`) |
| `LITKIT_EMBED_MODEL` | `embeddinggemma-2:740m` | Host Ollama embedding model (re-run `litkit index` after changing) |
| `LITKIT_OLLAMA_URL` | `http://localhost:11434` | Host Ollama address for embeddings and local chat |
| `LITKIT_EXTRACTOR` | `auto` | `auto` (Docling if installed, else pypdfium2), `pypdfium2`, or `docling` |
| `LITKIT_PORT` | `8765` | Local port for the `litdesk` browser UI |
| `LITKIT_OPENCODE_PORT` | `4096` | Local port publishing OpenCode from `sbx` |
| `LITDESK_SANDBOX` | `litkit` (`bin/litkit-sbx`) | Sandbox name (`bin/litkit-docker` falls back to `LITKIT_OPENCODE_PORT`/`4096` if unset) |
| `LITKIT_STATE_DIR` | Docker volume | Optional host folder for container caches/state |

## Safety
- **Isolation, persistence & operator contracts**: [DATA_ACCESS](docs/DATA_ACCESS.md#operator-contracts).
- **Agent, HTTP, DB & Docker guards**: [SAFETY](docs/SAFETY.md).

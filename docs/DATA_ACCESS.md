# Data locations and boundaries

Where litkit's data lives, what each component can reach, and what you keep in place as operator. Per-agent tool and
read access: [AGENT_ACCESS.md](AGENT_ACCESS.md); enforcement details: [SAFETY.md](SAFETY.md). `litdesk` and the CLI
run in Docker (`bin/litkit-docker`), OpenCode runs in `sbx` (`bin/litkit-sbx`) — the only supported setup.

## Access topology

```mermaid
flowchart LR
    subgraph Host["Host machine"]
        Browser["Browser (127.0.0.1:8765)"]
        HostFiles["Other host folders (~/.ssh, ~/Documents)"]
        Ollama["Host Ollama (11434)"]
        Provider["Remote model provider (opt.)"]
    end

    subgraph Data["Persistent data ($LITKIT_WORKSPACE)"]
        DB["SQLite DB (.litkit/litkit.db, WAL 0600)"]
        Sources["Immutable media (sources/papers/, sources/manuscripts/)"]
        Inbox["inbox/ + exports/"]
        StateVol["Docker state (/home/litkit/.local)"]
        SbxState["sbx filesystem (~/.config/litkit/env 0600, OpenCode DB)"]
    end

    subgraph Docker["Docker frontend"]
        Gate["litkit-gate (65534:65534; allowlists + secrets)"]
        App["litkit-docker (--read-only, --internal net, no web, no keys)"]
    end

    subgraph Sandbox["sbx sandbox: litkit (egress locked)"]
        OC["OpenCode v2 server (4096)"]
        Agents["Agents (AGENT_ACCESS.md)"]
        Proxy["litkit/mcp_proxy.py (stdlib, system python3)"]
    end

    Browser -->|"HTTP + cookie + CSP nonce"| Gate
    Gate -->|"TCP 8765"| App
    App -->|"POST /api/embed, GET /api/tags (local models)"| Gate --> Ollama
    App -->|"Allowlisted /api/session, /model, /event"| Gate -->|"Basic Auth"| OC

    App <-->|"exclusive rw"| DB
    App <-->|"rw bind"| Sources
    App <-->|"rw bind"| Inbox
    App <-->|"rw volume"| StateVol

    OC --> Agents
    OC <-->|"lost on sbx rm"| SbxState
    OC -->|"HTTPS (allowlisted host)"| Provider
    OC -->|"POST /v1/**, GET /api/tags (localhost:11434)"| Ollama

    Agents -->|"read-only (/workspace/sources:ro)"| Sources
    Agents -->|"stdio JSON-RPC"| Proxy
    Proxy -->|"X-Agent-Token + X-OpenCode-Session (host.docker.internal:8766)"| Gate
    Gate -->|"agent-mcp :8766"| App

    HostFiles -.-x|"refused by launcher"| App
    HostFiles -.-x|"outside sbx mounts"| OC
    DB -.-x|"not mounted in sbx"| OC
    Inbox -.-x|"not mounted in sbx"| OC
```

## Where data lives and what survives removal

| Store | Location | Contents | Persistence |
|---|---|---|---|
| **SQLite database** | `$LITKIT_WORKSPACE/.litkit/litkit.db` (`0600`, WAL) | Canonical store: sources, quotes, items, checks, proposals, reviews, notes, chats, FTS5, `embeddings`, `revisions` | **Persisted** on host; `litkit-docker` only (not in `sbx`). |
| **Source media** | `$LITKIT_WORKSPACE/sources/{papers,manuscripts}/<id>/` | Immutable extracted `source.pdf`/`.txt`, `raw.md`, `tables/` | **Persisted** on host; mounted `:ro` in `sbx` at `/workspace/sources:ro`. |
| **Inbox & exports** | `$LITKIT_WORKSPACE/inbox/`, `$LITKIT_WORKSPACE/exports/` | Waiting PDFs/texts; exported GFM Markdown, CSV, SVG, ZIP bundles | **Persisted** on host; `litkit-docker` only (never mounted in `sbx`). |
| **Container state** | `/home/litkit/.local` (`litkit-state-<id>` or `$LITKIT_STATE_DIR`) | Container caches & config | Survives `docker rm`; `$LITKIT_STATE_DIR` avoids `volume prune -a`. |
| **sbx state** | Inside `sbx` `litkit` | `~/.config/litkit/env` (`0600`: `OPENCODE_SERVER_PASSWORD`, `LITKIT_AGENT_TOKEN`, `LITKIT_MCP_URL`), OpenCode config & DB | Survives stop/start ([recovery](#sandbox-recovery)). |
| **Image / tmpfs** | Read-only `/app`, `/opt`; `/tmp` (1 GB tmpfs, `noexec,nosuid,nodev`) | Python runtime, built Angular `dist/`, offline Docling/Tesseract (`--no-docling` omits); `/tmp/litdesk-cli/sock` (`0700`) | Discarded on container removal. |

### Sandbox recovery

Before `sbx rm`, stop OpenCode and back up its data dir (`opencode debug paths`) and `~/.config/litkit/env` privately.
All knowledge, citations, chats, checks, and revision history live in `.litkit/litkit.db` on the host and survive
sandbox deletion completely; only OpenCode's live conversation state and generated tokens are reset on a fresh
`bin/litkit-sbx setup`.

## Operator contracts

- **Back up `.litkit/litkit.db` and `sources/` together**: SQLite WAL stores all structured state and embeddings;
  `litkit export workspace -o backup.zip` also produces a self-contained portable GFM Markdown archive anytime.
- **Verify read-only `sbx` mounts**: `bin/litkit-sbx setup` uses an empty scratch dir as `sbx`'s required rw primary
  workspace and mounts `$LITKIT_WORKSPACE/sources:/workspace/sources:ro` plus `/opt/litkit/{bin,litkit,opencode}:ro`.
  Confirm via `sbx inspect` — neither `.litkit/` nor `inbox/` is mounted.
- **Provision before untrusted data**: `setup` fetches OpenCode 2.5.1 (SHA-512-pinned) once; verify
  `sbx policy ls litkit --wide` allows only `localhost:11434` (`POST /v1/**` + `GET /api/tags`), `localhost:8766` (or
  `LITKIT_MCP_PORT`), and your discovered / `--allow-host` provider hosts. Disable Ollama cloud routing.
- **Loopback & live auth**: keep ports `4096`, `8765`, and `8766` on `127.0.0.1` only; pass both
  `OPENCODE_SERVER_PASSWORD` and `LITKIT_AGENT_TOKEN` via `bin/litkit-sbx password` and `bin/litkit-sbx token`; run
  `bin/litkit-sbx check` while `serve` runs (`GET /api/info` returns `401`).

## Who reaches what

| Component | `.litkit/litkit.db` | `sources/` | `inbox/` & `exports/` | Secrets & state | Network |
|---|---|---|---|---|---|
| **Browser UI** | Via `human_app.py` (`:8765`) | Page PNGs via API | Upload & export downloads (`FILE_CSP`) | Session cookie (`HttpOnly`, `SameSite=Strict`); no model keys | `127.0.0.1:$LITKIT_PORT` |
| **`litkit-docker`** | Exclusive read/write (WAL `0600`) | Read/Write | Read/Write | State volume; never sees `LITELLM_*`, `OPENCODE_SERVER_PASSWORD`, or `LITKIT_AGENT_TOKEN` | `--internal` bridge to `litkit-gate` only |
| **`litkit-gate`** | None | None | None | Holds `OPENCODE_SERVER_PASSWORD` & `LITKIT_AGENT_TOKEN` | Bridge <-> UI (`:8765`), `agent-mcp` (`:8766`), OpenCode (`:4096`), Ollama (`POST /api/embed`, `GET /api/tags`) |
| **Agents (`sbx`)** | Via `agent_app.py` DTOs | `:ro` (`/workspace/sources:ro`; manuscripts `verify` only) | Not mounted (`litkit_inbox_*`) | Sandbox env (`0600` tokens); auth in OpenCode / kit | No shell/web; `localhost:11434`, `localhost:8766`, allowed hosts |
| **`mcp_proxy.py`** | None (stateless HTTP forwarder) | None | None | Reads `LITKIT_AGENT_TOKEN` + `LITKIT_MCP_URL` | `host.docker.internal:8766` -> `litkit-gate` -> `agent_app.py` |

# Safety & isolation

How litkit confines agents, the browser UI, SQLite storage, and hostile PDFs. Structure:
[ARCHITECTURE.md](ARCHITECTURE.md); data boundaries: [DATA_ACCESS.md](DATA_ACCESS.md); per-agent tools:
[AGENT_ACCESS.md](AGENT_ACCESS.md); atomic Undo: [UNDO.md](UNDO.md).

## OpenCode & sandbox isolation (`bin/litkit-sbx`, `bin/opencode-litkit`)
Verified on OpenCode 2.5.1.
- **Read-only mounts only**: `bin/litkit-sbx setup` uses an empty scratch dir (`~/.local/state/litkit/sbx-work-<name>`)
  as `sbx`'s required rw primary workspace and mounts ONLY `$LITKIT_WORKSPACE/sources:/workspace/sources:ro` and
  `/opt/litkit/{bin,litkit,opencode}:ro`. `.litkit/litkit.db`, `inbox/`, and `exports/` are absent from `sbx`, and
  `require_safe_vault`/`require_ro_code` refuse legacy vault mounts or any exposed `.litkit/`, `inbox/`, or `exports/`.
- **Zero Python venv in `sbx`**: stdlib `mcp_proxy.py` runs on system `/usr/bin/python3` (`bin/litkit` runs with `-P`,
  scrubbing `PYTHONPATH`, `PYTHONINSPECT`, and `OPENCODE_CONFIG_CONTENT` for `mcp`).
- **Launch & egress**: `bin/opencode-litkit` checks OpenCode 2.5.1 first, sets `OPENCODE_DISABLE_PROJECT_CONFIG=1` and
  `OPENCODE_DISABLE_CLAUDE_CODE=1`, scrubs secrets before `debug config`, forwards only safe model/provider keys
  (`providers`, `provider`, `model`, `enabled_providers`, `disabled_providers`, `small_model`, `agents.title.model`) while keeping `{env:...}` unexpanded in
  `OPENCODE_CONFIG_CONTENT` (stripping untrusted permissions, policies, MCP, plugins, and cloud/registry Ollama models;
  unsetting `OPENCODE_CONFIG`), discovers models directly from OpenAI-compatible HTTPS providers (`/model/info` /
  `/v1/models`) and host Ollama (`/api/tags`) without contacting `models.opencode.ai`, and requires
  `OPENCODE_SERVER_PASSWORD` (≥ 16 chars) for `serve`; `tui` connects via `--server http://127.0.0.1:4096`.
  `lock_plan()` locks `--sandbox` egress to `localhost:11434` (`POST /v1/**` and read-only `GET /api/tags`, blocking
  `/api/{pull,push,create,delete,copy,blobs,generate,chat,embed,embeddings,show,ps,version,web_search,web_fetch}` and
  their `/**` subpaths), `localhost:8766` (`LITKIT_MCP_PORT`), discovered HTTPS provider hosts (auto-allowed on fresh
  sandbox create only; existing sandboxes require explicit `--allow-host <host>`), and repeatable `--allow-host <host>`
  (refusing loopback and `*.docker.internal`); `serve|tui|check` re-verify the lock.
- **Policies**: `* * deny` first, per-agent allowlists, and `policies` last in `opencode/opencode.json` (denying shell,
  web, code mode, plugins, dot files, built-in `grep`/`glob`, and all MCP servers except `litkit`).

## Agent MCP boundary (`mcp_proxy.py` -> `litkit-gate` -> `agent_app.py` `:8766`)
- **Transport & auth**: `litkit-gate` (`agent-mcp:` on `127.0.0.1:8766`) allows only `GET /agent-mcp/tools` and
  `POST /agent-mcp/call` (strict JSON re-serialization, 4 MiB cap, 600 s timeout), validating `X-Agent-Token`
  (`LITKIT_AGENT_TOKEN`, `0600` in `sbx`) in constant time and requiring a valid `X-OpenCode-Session`.
- **Server-side authorization**: `agent_app.py` verifies `X-OpenCode-Session` via `GET /api/session/<sid>` (never
  walking parent sessions for tool auth), enforces `AGENT_TOOL_ALLOWLIST[agent]` ∩ `session.allowed_tools`, binds
  interactive chat sessions 1-to-1 to `chats` (`agent <-> kind`), and gates `MUTATING_TOOLS` on turn-scoped `chats.propose_enabled`.
- **Authority-free DTOs & guards**: mutating tools validate against `Agent*Input` Pydantic v2 DTOs (`extra="forbid"`,
  `allow_inf_nan=False`, omitting `owner`, `origin_*`, `approved_at`, `check_*`, `retracted*`), run `forbid_user_keys()`
  and `refuse_remote()` (blocking auto-loading Markdown/HTML/Mermaid/MathJax embeds), and serialize under `write_lock`.
- **Human-owned immutability**: `require_write_permission()` and `require_quote_writable()` block agents from mutating,
  unlinking, or deleting any `owner == "human"` record (even when `expired` `↻`) or backing quote.
- **Subprocess-isolated `grep`**: `services/search.py` runs regex matching in a `python -I` subprocess
  (`start_new_session=True`, 10 s timeout, process-group `SIGKILL` ReDoS guard, 4-worker semaphore).
- **Inbox confinement**: `inbox/` stays in `litkit-docker`; `litkit_inbox_list` returns capped, tag-escaped page-1 text
  (`escape_prompt_tags()`); `litkit_inbox_file` verifies proposed metadata verbatim against page 1 server-side.

## SQLite & export hardening
- **Database (`db/connection.py`)**: owned exclusively by `litkit-docker`; `0600` file (`.litkit/` `0700`),
  `PRAGMA foreign_keys = ON`, `journal_mode = WAL`, `trusted_schema = OFF`, `busy_timeout = 10000`;
  `enable_load_extension` never enabled; parameterized SQL; FTS5 `fts_query()` strips operators, caps tokens, and sets
  a 5 s progress-handler deadline.
- **Paths & PDFs**: `safe_child()` blocks symlinks, `..`, hidden segments, and control chars; PDF caps (`MAX_PAGES`,
  `MAX_PIXELS`, `TEXT_CAP`).
- **Exports (`litkit/export/`)**: `validate_rel_path()` prevents ZIP-slip, dot segments, case collisions, and symlinks
  (100,000 files / 200 MiB max for scoped bundles; unlimited file count / 200 MiB for full workspace backup);
  `.md` runs `grounding.sanitize_gfm()`; CSV uses formula-safe `csv_cell()`.

## Human HTTP & Angular 21 UI (`human_app.py` `:8765`, `middleware.py`, `ui/`)
- **No runtime schema/docs**: `docs_url=None, redoc_url=None, openapi_url=None` (schema exported offline via `litkit openapi`).
- **Request guards**: localhost `Host`, `HttpOnly` `SameSite=Strict` cookie (`litdesk_tok_<port>`) from `/?token=…`,
  `X-Litdesk: 1` + same-origin `Origin`/`Sec-Fetch-Site` on mutations, streaming body caps (1/20/200 MiB), strict JSON,
  bounded SSE `/api/events` (32 subs, 256 queue with `resync`, 6 h cap).
- **XSS & CSP**: per-request CSP nonce (`<app-root ngCspNonce="...">`), zero `bypassSecurityTrust*` / `[innerHTML]`,
  `SafeMarkdownComponent` AST renderer with copy-only external links; exports send `FILE_CSP` (`sandbox; default-src 'none'`)
  + sanitized `Content-Disposition: attachment`; PDF page PNGs send `PDF_CSP`.

## Docker, Gate & UDS bridge
- **Image (`Dockerfile`)**: digest-pinned `ubuntu:26.04` + `node:22-alpine` (`ui-builder` runs `npm ci --ignore-scripts`
  and offline `ng build`; runtime image is Python-only — no Node, npm, or git). Python wheels are hash-locked; default
  `WITH_DOCLING=1` bakes commit-pinned `.json`/`.safetensors` models + Tesseract (`--no-docling` omits). Non-root UID/GID.
- **Containers**: `litkit-docker` runs `--read-only`, `--cap-drop ALL`, `no-new-privileges`, `tmpfs /tmp:noexec,nosuid,nodev,size=1g`,
  on an `--internal` bridge (`isolated` gateway). `litkit-gate` (`65534:65534`, no mounts) keeps `OPENCODE_SERVER_PASSWORD`
  and `LITKIT_AGENT_TOKEN` out of `litkit-docker` and filters OpenCode + Ollama (`GET /api/tags` & `POST /api/embed`, local models only).
- **CLI socket**: live `serve` binds `/tmp/litdesk-cli/sock` (`0700` dir, `0600` sock) inside `litkit-docker`.

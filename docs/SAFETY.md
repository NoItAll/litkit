# Safety & isolation

How litkit confines agents, the browser UI, SQLite storage, and hostile PDFs. Structure:
[ARCHITECTURE.md](ARCHITECTURE.md); data boundaries: [DATA_ACCESS.md](DATA_ACCESS.md); per-agent tools:
[AGENT_ACCESS.md](AGENT_ACCESS.md); atomic Undo: [UNDO.md](UNDO.md).

## OpenCode & sandbox isolation (`bin/litkit-sbx`, `bin/opencode-litkit`)
Verified on OpenCode v2.
- **Read-only mounts only**: `bin/litkit-sbx setup` uses an empty scratch dir (`~/.local/state/litkit/sbx-work-<name>`)
  as `sbx`'s required rw primary workspace and mounts ONLY `$LITKIT_WORKSPACE/sources/papers:/workspace/sources/papers:ro` and
  `/opt/litkit/{bin,litkit,opencode}:ro`. `require_safe_vault`/`require_ro_code` refuse legacy vault mounts or any
  exposed `.litkit/`, `sources/manuscripts/`, `inbox/`, or `exports/`.
- **Zero Python venv in `sbx`**: stdlib `mcp_proxy.py` runs on system `python3` (`bin/litkit` runs with `-I`,
  scrubbing `PYTHONPATH`, `PYTHONINSPECT`, `PYTHONUSERBASE`, `OPENCODE_CONFIG_CONTENT`, and `OPENCODE_SERVER_PASSWORD` for `mcp`).
- **Launch, overlay config & bridge auth**: `bin/opencode-litkit` checks OpenCode v2 (`2.*`), reads and unlinks the
  one-shot `0600` `LITKIT_BRIDGE_ENV_FILE` for `tui`/`check`, sets
  `OPENCODE_DISABLE_PROJECT_CONFIG=1` & `OPENCODE_DISABLE_CLAUDE_CODE=1`, and runs `bin/_opencode_cfg.py overlay`
  (with bridge secrets unset) to build a per-process ephemeral `0700` overlay `OPENCODE_CONFIG_DIR`
  (`${XDG_RUNTIME_DIR:-$HOME/.cache}/litkit/opencode-cfg-<pid>`, `/tmp/.litkit-cache-<uid>` fallback). The overlay symlinks kit/user non-litkit
  files (`plugins/`, `package.json`, `node_modules/`, `themes/`, etc.) and litkit's `:ro` assets (`AGENTS.md`,
  `agents/`, `commands/`, `skills/`), strips bridge-secret `{env:...}` refs and litkit-owned keys (`policies`,
  `permissions`/`permission`, `mcp`, `agents`/`agent`, `command`/`commands`, `instructions`, `skills`, `tools`,
  `update`/`autoupdate`, `share`) while preserving `agents.title.model`, overlays litkit's `opencode.json` on top into
  a `0600` merged `opencode.json`. For `serve`, `sbx run --name` receives a dedicated overlay directory and the bridge
  variables by name (`--env`, values off argv). `tui` attaches via `--server http://127.0.0.1:4096`. Bridge
  secrets come from caller env or race-safe `0600` `~/.local/state/litkit/bridge-<sandbox>.env` (never persisted in
  `sbx`; state-dir overlap with `LITKIT_WORKSPACE`/`LITKIT_STATE_DIR` refused). `setup` allows `localhost:$MCP_PORT`
  (and `localhost:$OLLAMA_PORT` unless `LITKIT_NO_OLLAMA=1`) and adds a best-effort deny on `localhost:$UI_PORT`;
  provider auth, plugins, and remote egress belong to the user / `sbx` kit.
- **Policies**: `* * deny` first, per-agent allowlists, and `policies` last in `opencode/opencode.json` (denying shell,
  web, code mode, dot files, built-in `grep`/`glob`, and all MCP servers except `litkit`).

## Agent MCP boundary (`mcp_proxy.py` -> `litkit-gate` -> `agent_app.py` `:8766`)
- **Transport & auth**: `litkit-gate` (`agent-mcp:` on `127.0.0.1:8766`) allows only `GET /agent-mcp/tools` and
  `POST /agent-mcp/call` (strict JSON re-serialization, 4 MiB cap, 600 s timeout), validating `X-Agent-Token`
  (`LITKIT_AGENT_TOKEN`, `0600` in `sbx`) in constant time and requiring `X-OpenCode-Session` on `/call`.
  `mcp_proxy.py` validates `LITKIT_MCP_URL` (local HTTP only) and caps upstream responses at 4 MiB.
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
- **Paths & PDFs**: `litkit-docker` and `litkit-sbx` refuse relative workspace/state/XDG paths; `Workspace`/`safe_child()` resolve relative roots and refuse
  symlink escapes, `..`, hidden segments, and control chars ([DATA_ACCESS.md](DATA_ACCESS.md#operator-contracts));
  PDF caps (`MAX_PAGES`, `MAX_PIXELS`, `TEXT_CAP`).
- **Exports (`litkit/export/`)**: `validate_rel_path()` prevents ZIP-slip, dot segments, and case collisions, while
  `ExportBundle.write_to_dir()` refuses symlinks on writes (100k files / 200 MiB max for scoped bundles; unlimited
  files / 200 MiB for full workspace backup); `.md` runs `grounding.sanitize_gfm()`; CSV uses formula-safe `csv_cell()`.

## Human HTTP & Angular 21 UI (`human_app.py` `:8765`, `middleware.py`, `ui/`)
- **No runtime schema/docs**: `docs_url=None, redoc_url=None, openapi_url=None` (schema exported offline via `litkit openapi`).
- **Request guards**: localhost `Host`, `HttpOnly` `SameSite=Strict` cookie (`litdesk_tok_<port>`) from `/?token=…`,
  `X-Litdesk: 1` + same-origin `Origin`/`Sec-Fetch-Site` on mutations, streaming body caps (1/20/200 MiB), strict JSON,
  bounded SSE `/api/events` (32 subs, 256 queue with `resync`, 6 h cap).
- **XSS & CSP**: per-request CSP nonce (`<app-root ngCspNonce="...">`), zero `bypassSecurityTrust*` / `[innerHTML]`,
  `SafeMarkdownComponent` AST renderer with copy-only external links, and `mermaid-sanitizer.ts` (offline `stricter`
  mode, SVG tag/attr/CSSOM allowlist, CSS nesting & root-sibling escape blocking); exports send `FILE_CSP`
  (`sandbox; default-src 'none'`) + sanitized `Content-Disposition: attachment`; PDF page PNGs send `PDF_CSP`.

## Docker, Gate & UDS bridge
- **Image (`Dockerfile`)**: digest-pinned `ubuntu:26.04` + `node:22-alpine` (`ui-builder` runs `npm ci --ignore-scripts`
  and offline `ng build`; Python-only runtime — no Node/npm/git). Hash-locked Python wheels; default
  `WITH_DOCLING=1` bakes commit-pinned `.json`/`.safetensors` models + Tesseract (`--no-docling` omits). Non-root UID/GID.
- **Containers**: `litkit-docker` runs `--read-only`, `--cap-drop ALL`, `no-new-privileges`, `tmpfs /tmp:noexec,nosuid,nodev,size=1g`,
  on an `--internal` bridge (`isolated` gateway). `litkit-gate` (`65534:65534`, `python3 -I -S`, no mounts) keeps
  `OPENCODE_SERVER_PASSWORD` and `LITKIT_AGENT_TOKEN` out of `litkit-docker`, enforces exact per-agent skill allowlists,
  strict `/form/reply` routing, and bounded SSE (`MAX_SSE_CONN = 8`), and filters OpenCode + Ollama (`GET /api/tags`,
  plus `POST /api/embed` local embedding models only; OpenCode chat models come from the user/kit).
- **CLI socket**: live `serve` binds `/tmp/litdesk-cli/sock` (`0700` dir, `0600` sock; threaded, 10 s timeout, 2 MiB cap) inside `litkit-docker`.

# Agent access

What each OpenCode agent may read, call, and change. Container/sandbox boundaries: [DATA_ACCESS.md](DATA_ACCESS.md);
enforcement details: [SAFETY.md](SAFETY.md).

Access is enforced in **two independent layers**:
1. **OpenCode client policy**: `opencode/opencode.json` (`permissions`, `policies`, `agents`) and `opencode/agents/*.md` (evaluated last-match-wins by OpenCode v2, with `policies` always applied last).
2. **Server-side authorization in `litkit/api/agent_app.py` (`:8766`)**: every `POST /agent-mcp/call` must carry a
   verified `X-OpenCode-Session` header looked up against OpenCode's `GET /api/session/<sid>`. `agent_app.py` checks
   `AGENT_TOOL_ALLOWLIST[session.agent]` (never walking parent sessions for tool authorization) plus any narrower
   per-session `allowed_tools`.

## Rules for every agent

- **No shell, web, code mode, or file edits**: `policies` deny them after all rules, and `sbx` mounts only `sources/papers/` `:ro` at `/workspace/sources/papers:ro`. Neither `.litkit/litkit.db`, `sources/manuscripts/`, `inbox/`, nor `exports/` is mounted in `sbx`.
- **All state changes go through `litkit_*` MCP tools**: `litkit/mcp_proxy.py` (stdlib, system `python3`) forwards JSON-RPC `tools/list` and `tools/call` over `host.docker.internal:8766` (`litkit-gate`, host `127.0.0.1:8766`) with `X-Agent-Token` and `X-OpenCode-Session`.
- **Authority-free inputs**: every mutating tool validates against a strict `Agent*Input` Pydantic v2 DTO
  (`litkit/models/agent_inputs.py`, `extra="forbid"`, `allow_inf_nan=False`) that physically omits `owner`,
  `origin_*`, `approved_at`, `check_*`, and `retracted*`. Free-form JSON dicts also run `forbid_user_keys()` and
  `refuse_remote()`.
- **Human-owned records are immutable**: approving (`✓`) or editing an AI fact promotes `owner = "human"` (including backing quotes). Agents cannot overwrite, unlink, or drop any `owner == "human"` record — even when `check_state == "expired"` (`↻`) — and must call `litkit_propose`.
- **Search & grep**: OpenCode's built-in `grep`/`glob` are disabled. `litkit_grep` and `litkit_blind_grep` run in killable subprocesses (`GREP_TIMEOUT_SEC`, max 4 concurrent); `litkit_glob` lists non-hidden files under `sources/papers/` only (never manuscripts or symlinks).
- **Inbox confinement**: `inbox/` stays inside `litkit-docker`. Only the `inbox` subagent can call `litkit_inbox_list` (capped, prompt-tag-escaped page-1 text) and `litkit_inbox_file` (server-side verbatim page-1 verification).
- **Manuscript isolation**: `sources/manuscripts/` is not mounted in `sbx`, denied in OpenCode's `policies`
  (defense-in-depth), and blocked by `agent_app.py` (`source_get`, `source_read`, `eval_*`, `manuscript_grep`) for every
  agent except `verify --manuscript` (fail-closed per-dossier scoped) and `manuscript-chat`.

## Agents

| Agent | Runs for | Reads in `/workspace/sources/papers:ro` | Starts subagents | Skills |
|---|---|---|---|---|
| `build` | Default agent & jobs (`/propose`; `/read`, `/inbox`, `/lint` via subagents) | `sources/papers/*` | `extractor`, `inbox`, `lint`, `verifier`, `second-reader`, `blind-auditor` | all `lit-*` |
| `general` | OpenCode built-in general subagent | `sources/papers/*` | `extractor`, `inbox`, `lint`, `verifier`, `second-reader`, `blind-auditor` | all `lit-*` |
| `plan` | OpenCode plan mode (read-only) | `sources/papers/*` | none | all `lit-*` |
| `explore` | OpenCode built-in search subagent | `sources/papers/*` | none | none |
| `extractor` | `/read`: aims, items, quotes, source profile, references, card | `sources/papers/*` | none | `lit-read`, `lit-read-rq`, `lit-critique` |
| `coder` | `/code`: hierarchical qualitative coding (`deductive\|style-guided\|hybrid`) | `sources/papers/*` | none | `lit-code` |
| `helper` | Minimal zero-tool helper (`small-reader`, `auto-name`, closest-abstract, collection/review screening, Compare blind, dendrogram clustering) | none | none | none |
| `inbox` | `/inbox`: names & files waiting PDFs via server-side tools | none | none | none |
| `lint` | `/lint`: repairs faulty AI items & proposes fixes on human items | `sources/papers/*` | none | none |
| `verify` | `/verify`: dispatches checkers & runs manuscript evaluations | `sources/papers/*` (manuscripts via `litkit_source_read` on `--manuscript` only) | `verifier`, `point-checker`, `second-reader`, `blind-auditor` | `lit-verify-manuscript` |
| `verifier` | Judges agent-written claims against their verbatim quotes | `sources/papers/*` | none | `lit-verify-claims` |
| `manuscript-chat` | Grading chat over active dossier + attachments (read-only by default; opt-in `litkit_annotate`/`litkit_eval_record` & library scope; `/viz` via subagent) | none (`litkit_source_read`) | `visualizer` | `lit-manuscript-chat` |
| `point-checker` | `/verify --note`: marks note statements (`litkit_note_marks`) | `sources/papers/*` | none | `lit-verify-note` |
| `second-reader` | `/verify --blind <review>`: blind extraction (`litkit_blind_write`) | `sources/papers/*` (`raw.md`, `tables/`, `source.pdf`) | none | `lit-verify-blind-grid` |
| `blind-auditor` | `/verify --blind`: blind fact audit (`litkit_objection`) | `sources/papers/*` (`raw.md`, `tables/`, `source.pdf`) | none | `lit-verify-blind-audit` |
| `litdesk-chat` | Single-paper Reader chat (read-only & local by default; live `Search library` & `Propose` gating; `/viz` via subagent) | none (uses `litkit_source_read`) | `visualizer` | `READER_SKILLS` |
| `analyst` | Read-only cross-paper Q&A (`/query`) and discussion/sparring jobs (`/discuss`, `/brainstorm`, `/criticize`, `/counterfactual`, `/devil`) | `sources/papers/*` | none | `lit-ask` |
| `analyst-propose` | Interactive Synth chat (read-only by default; live `Propose` gating via `chats.propose_enabled`; `/viz` via subagent) | `sources/papers/*` | `visualizer` | `SYNTH_SKILLS` |
| `visualizer` | Subagent for chat `/viz` (Synth, Reader, Grading/Manuscript): builds & patches scoped figures (`litkit_viz_*`) from parent chat's brief | none (reads via `litkit_viz_*`) | none | `lit-viz` |

`READER_SKILLS`: `lit-ask`, `lit-read`, `lit-read-rq`, `lit-critique`, `lit-code`, `lit-propose-summary`. `SYNTH_SKILLS`: `lit-ask`, `lit-propose-synthesis`, `lit-propose-compare`, `lit-propose-clusters`, `lit-propose-summary`.

Blind readers (`second-reader`, `blind-auditor`) have only `blind_search`, `blind_grep`, and `quote` (plus `blind_write`
or `objection`; `second-reader` also `blind_review_check`, `blind-auditor` also `blind_claims`, bare claims only): they
never see checks, notes, or first-reader cells, and `litkit_quote` strips labels/notes/metadata (`_BLIND_QUOTE_FIELDS`).

## Server-enforced tools per agent (`agent_app.py`)

Canonical `AGENT_TOOL_ALLOWLIST` in `litkit/api/agent_app.py` (`litkit_` prefix omitted).
`READ_TOOLS` (9) = `glob`, `grep`, `k_read`, `review_grid`, `search`, `source_get`, `source_read`, `viz_read`, `workspace_list`.
`CODE_READ` (1) = `code_read`; `CODE_WRITE` (2) = `code_node_add`, `code_assign`.

```text
helper (0):
    (none)
inbox (2):
    inbox_file inbox_list
visualizer (3):
    viz_export viz_read viz_save
second-reader (5):
    blind_grep blind_review_check blind_search blind_write quote
blind-auditor (5):
    blind_claims blind_grep blind_search objection quote
verifier (10):
    READ_TOOLS + objection
plan (10):
    READ_TOOLS + CODE_READ
point-checker (11):
    READ_TOOLS + note_marks note_read
analyst (11):
    READ_TOOLS + CODE_READ + note_read
manuscript-chat (13):
    READ_TOOLS + annotate eval_read eval_record manuscript_grep
lint (13):
    READ_TOOLS + k_drop k_set propose quote
verify (13):
    READ_TOOLS + eval_read eval_record manuscript_grep review_compare
coder (14):
    READ_TOOLS + CODE_READ + CODE_WRITE + quote propose
analyst-propose (21):
    analyst + annotate note_write compare_set compare_show k_add k_link k_set paper_rq_coverage paper_summary_set propose
extractor (22):
    READ_TOOLS + describe k_add k_link k_set method_add paper_card paper_profile paper_rq_add paper_rq_coverage
    paper_summary_set propose quote work_add
litdesk-chat (28):
    extractor + CODE_READ + CODE_WRITE + annotate note_read note_write
build, general (31):
    (READ_TOOLS - viz_read) + CODE_READ + CODE_WRITE + annotate compare_set compare_show describe k_add k_drop k_link k_set
    method_add note_read note_write paper_card paper_profile paper_rq_add paper_rq_coverage paper_summary_set
    propose quote review_include work_add
```

## Per-session narrowing & live cross-read scoping

Interactive chats use static per-view OpenCode permissions (`litdesk-chat`, `analyst-propose`, `manuscript-chat`) so
toggling `Search library`, scope, or `Allow proposals` / `Allow annotations & review notes` takes effect live in
`agent_app.py` without session resets. `agent_app.py` binds chat sessions 1-to-1 to `chats` (`agent <-> kind`), enforces
turn-scoped `chats.propose_enabled` fail-closed across `MUTATING_TOOLS` (reset on turn end, `stop_chat`, startup), pins
Reader writes (redacting out-of-scope `work_add`/`method_add` refs and rejecting out-of-scope `review_id`/`project_id`),
enforces `visualizer` parent-chat scope (fail-closed; Grading pins dossier-scoped `grading` figures), auto-attaches Synth `project_id` in
`k_add`, and scopes Synth reads (unioning `linked_refs`; keeping workspace `rq-`/`sf-`/unlinked `mo-` visible), while
`runner/prompt_context.py` filters `<attached-context>` `linked_refs`. Paginated list/grid tools (`review_grid`,
`blind_claims`, `k_read`, `source_get`, `note_read`, `viz_read`, `workspace_list`) and `source_id`/`unit_types` filters
prevent 40 KB truncation. `/query` and sparring stay read-only on `analyst`; `litkit-gate` refuses permission-widening
session creates.

## Changing an agent's access

Update `opencode/agents/<name>.md` (or `opencode/opencode.json`), `AGENT_TOOL_ALLOWLIST` in `litkit/api/agent_app.py`,
`docker/gate.py` if relevant, and this page together.

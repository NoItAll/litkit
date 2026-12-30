# Developing litkit

For repo developers. Literature agents' instructions: `opencode/AGENTS.md`. Structure & rules: `docs/ARCHITECTURE.md`
(enforced by `tests/test_architecture.py`).

## Rules
- Minimal: concise code, smallest vocabulary — actor (`human | agent`), UTC ISO-8601 timestamps, check state
  (`○ ⚠ ✓ ✗ ↻`) + user-only `retracted`, unified `proposals` (`edit|link|drop|inclusion|refinement|cluster_label`).
  Keep docs within `tests/test_docs.py` budgets; avoid repeating facts across docs.
- Grounding & authority: every fact/synthesis cites an exact verbatim passage; user decisions (checks, retractions,
  screening, deletions, edits) are human-only. Approving (`✓`) or editing an AI fact promotes `owner = "human"`
  (cascading to backing quotes) while keeping immutable `origin_actor`/`origin_model`/`approved_at`; agents never
  overwrite, unlink, or drop any `owner == "human"` record (even when `expired` `↻`).
- Canonical storage: SQLite WAL (`$LITKIT_WORKSPACE/.litkit/litkit.db`, owned by `litkit-docker`) + immutable
  `sources/` + portable GFM export (`litkit/export/`). No external vault or vault git.
- Offline: call only configured model providers. Never add or call another service/domain without asking.
- Isolation: no shell, web, or code execution for agents. `sbx` mounts only `sources/papers/` `:ro` and calls stdlib
  `litkit/mcp_proxy.py` (system `python3`) -> `litkit-gate` -> `litkit/api/agent_app.py` (`:8766`) with authority-free
  `Agent*Input` DTOs. Config/skills live in `opencode/`.
- Dual-port FastAPI (`human_app.py` `:8765`, `agent_app.py` `:8766`) + Angular 21+ SPA (`ui/`, Node build-time only).
- OpenCode is v2 only (`opencode --version` `2.*`, provided by the `sbx` kit). Verify behaviour offline against the real binary; record facts next to code/tests. Check current major versions before pinning.
- Tests never call real models (mocks only). Run targeted tests during work; full suite at the end. For on-demand
  E2E visual evaluation, run `LITKIT_BROWSER_E2E=1 LITKIT_E2E_SCREENSHOTS=1` and follow `.agents/skills/e2e-visual-eval/SKILL.md`.
- Runs only via Docker (`bin/litkit-docker`) and `sbx` (`bin/litkit-sbx`); no native/host mode.
- Keep `docs/` updated when facts change (one place per fact, link elsewhere).
- Match subagents/models/effort to complexity. Ask only when unsure, batched in one round.

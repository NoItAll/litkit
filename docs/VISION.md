# Vision

## Purpose
- One local browser UI (`litdesk`, Angular 21) and CLI (`litkit`) for literature analysis, synthesis, open questions, and evaluating manuscripts.
- Canonical structured knowledge lives in one local SQLite database (`$LITKIT_WORKSPACE/.litkit/litkit.db`) with immutable `sources/` media and portable GFM Markdown export (`litkit export`).
- Knowledge means justified claims traced to verbatim passages; revising or retracting a claim exposes everything that rests on it.
- Your notes on sources are point-checked and challenged by an agent; they become claims only with citations.

## What you should be able to ask of a source
1. What does it set out to do, and what does it find?
2. What does it say about *my* question?
3. How did it do it?
4. What is wrong with it?
5. How does it sit with what I already know?
6. What should I read next?

This holds for every kind of source: empirical, theoretical, technical, or an interview.

## Principles
1. **Fidelity first**: extracted `sources/` media is immutable; agents never alter source text, and AI output is marked.
2. **Code checks, agents judge, a second agent verifies**: quotes, IDs, and extraction are deterministic code; `verifier`, `second-reader`, and `blind-auditor` check numbers, paraphrases, and blind extractions independently.
3. **Every claim is grounded**: claims and synthesis sentences cite verbatim quotes linked to paragraph, line, figure, or table; inferences are marked, gaps are named.
4. **Meaning finds, quotes prove**: SQLite FTS5 + `float32` vector embeddings (and subprocess-isolated `grep`) surface passages; only the cited passage is evidence.
5. **SQLite as canonical store, Markdown as portable output**: one ACID WAL database eliminates vault/git sync fragility while `litkit/export/` exports every artifact, scoped bundle, or full workspace as GFM Markdown and CSV ([DATA_ACCESS](DATA_ACCESS.md)).
6. **The human decides, and approval promotes ownership**: checks (`✓`/`✗`), retractions, inclusion, and evaluation
   confirmations are human-only. Approving (`✓`) or editing an AI fact atomically promotes `owner = "human"` (cascading
   to backing verbatim quotes) while preserving immutable `origin_actor`/`origin_model`/`approved_at` for audit.
   Agents never overwrite, unlink, or drop any `owner == "human"` record (even when `expired` `↻`) —
   they submit proposals to the unified `proposals` queue.
7. **Disagreement shows where to look**: surface concrete disagreements between readers or sources, never model self-reported confidence.
8. **Least privilege, sandbox as boundary**: agents have no shell, web, or code mode; `sbx` mounts only `sources/` `:ro` and calls a token-authenticated MCP proxy (`:8766`) into `litkit-docker` behind `litkit-gate` ([SAFETY](SAFETY.md)).
9. **Local**: nothing leaves the machine except your configured model endpoint; papers come only from you, never online search.
10. **Small and auditable**: concise Python + Angular codebase (MIT, hash-pinned wheels, digest-pinned Docker images, Node build-time only) with deterministic tests.
11. **An ontology, not a pile of notes**: few, connected records. Quotes, paper aims, 5 item kinds (`cited`, `finding`, `synthesized`, `model`, `question`), actor enum (`human | agent`), check state (`○ ⚠ ✓ ✗ ↻`) + `retracted`, and 4 relations (`supports`, `contests`, `answers`, `about`).
12. **Agents write through authority-free DTOs**: `Agent*Input` Pydantic v2 models omit authority/check fields; server-side session checks enforce per-agent tool allowlists.
13. **Atomic history you can undo**: SQLite's append-only `revisions` table logs exact row deltas per session for conflict-safe Undo and entity audit history ([UNDO](UNDO.md)).
14. **Low friction**: commands, skills, subagents, and permissions ship in `opencode/`; `litdesk` streams live updates via SSE.

## Non-goals
- Writing manuscripts or managing citekeys; online paper search/downloads (use Zotero); Obsidian vault coupling or vault git; cloud/remote OCR.
- Native/host installs outside Docker/`sbx`; hosted/multi-user services; generic RAG frameworks; consensus scores hiding study quality; agents making human decisions.

## Success criteria
- Any claim leads to its exact passage in one click, and any finding shows which of its paper's own aims it answers.
- A side result never looks as strong as a main result, and unchecked never looks like checked.
- You see every open objection before you approve a claim.
- What an extraction returns is little enough that you do check it.
- [FEATURES.md](FEATURES.md) lists what is built so far.

# Jobs, History & Undo

How agent mutations are attributed, audited, and atomically undone via SQLite's append-only `revisions` table
(`litkit/db/revisions.py`, `litkit/db/connection.py`). Security and isolation rules: [SAFETY.md](SAFETY.md).

## Revision logging & attribution
- **Single source of history**: every mutating `Database.transaction()` (`BEGIN IMMEDIATE`) automatically records one
  row in the append-only `revisions` table on commit:
  `rev_id`, `at` (UTC ISO-8601), `actor` (`human | agent`), `session_id`, `job_id`, `tool`, `summary`, `deltas_json`,
  and `reverted_by_rev_id`.
- **Exact row-level deltas**: each `insert`, `update`, and `delete` on domain tables records `{"op", "table", "pk", "before", "after"}`
  inside `deltas_json` — including `ON DELETE CASCADE` deletes and `ON DELETE SET NULL` updates walked by
  `Tx.delete_row()` (unlogged index/meta tables — `revisions`, `meta_schema`, `search_units`, `search_fts`,
  `embeddings`, `jobs` — do not recursively log revisions). Nested `SAVEPOINT`s flush a separate revision if actor or
  session attribution differs.
- **Session attribution**: every mutating MCP tool call from `sbx` carries `X-OpenCode-Session`, verified server-side
  against OpenCode's `GET /api/session/<sid>` (`litkit/cli.py`, enforced by `litkit/api/agent_app.py`), and executes
  under a serialized `write_lock`. Calls without a valid session are refused (`403`).

## Atomic Undo (`litkit undo` / `POST /api/undo`)
- **Human-only**: Undo requires `actor == "human"` (available via `bin/litkit-docker litkit undo <session_id...>` or
  `POST /api/undo` in `litdesk`; never exposed to agents).
- **Session- and turn-scoped replay**: `undo_session(db, session_ids, after_rev_id?, max_rev_id?)` selects all
  non-reverted revisions where `actor = 'agent'` and `session_id` is one of the given sessions or their subagents
  (bounded to a single chat turn when `after_rev_id`/`max_rev_id` are provided). A subagent writes under its own
  session; the agent port records its parent (`session_parents`), so undoing a job or chat turn covers its tree without
  reverting unrelated sessions or earlier turns. Undoing a chat message (`POST /api/chats/{chat_id}/messages/{index}/undo`)
  also deletes that assistant reply and its preceding user message on success (and always succeeds when there are no
  recorded changes to undo).
- **Conflict refusal (later edits win)**: Undo scans all later non-reverted revisions, except earlier Undos. If you or
  another agent session changed a `(table, pk)` after the undone sessions did, Undo raises `UndoConflictError` (HTTP
  `409`) and leaves the database completely unchanged.
- **Dependents refusal**: Undo raises the same error if a row made outside the undone sessions still references a row it
  would delete, because the foreign key would silently delete or unlink it (your quote on an agent-filed paper, a finding
  from a later session). The message counts your rows, which you remove or unlink first, and names the agent sessions,
  which you undo first or together. Dependents come from live foreign keys plus JSON-array refs
  (`source_rq_coverage.quote_ids_json`, `reviews.questions_json`); `manuscript_citations` are re-derived by code and
  `basis` objections do not block.
- **Running work and restores**: Undo is refused while a job or chat turn of those sessions is running. Restoring a
  deleted row is skipped if its required parent is gone; nullable foreign keys are set to `NULL`. Search index rows
  (`search_units`, `search_fts`) are rebuilt for touched records.
- **All-or-nothing, column-scoped transaction**: when conflict-free, Undo replays every delta in reverse chronological
  order inside a single `BEGIN IMMEDIATE` transaction (`insert` -> `delete`, `delete` -> `insert` of `before`,
  `update` -> restore ONLY columns that changed between `before` and `after`), records the Undo itself as a `human`
  revision (`tool = "undo"`), and marks each undone revision row with `reverted_by_rev_id`.
- **Immutable source media**: extracted files in `sources/` (`source.pdf`/`.txt`, `raw.md`, `tables/`) are
  immutable on disk, so Undo never performs risky 3-way file merges or touches PDFs/images.

## Entity audit history
- `entity_history(db, table, pk_value)` (exposed at `GET /api/knowledge/items/{item_id}/history`) returns the complete
  chronological list of revisions touching that entity, including who created or modified it (`actor`, `session_id`,
  `tool`), when (`at`), and exact `before`/`after` field values — even after an AI fact has been promoted to
  `owner = "human"` (whose `origin_actor`, `origin_model`, and `approved_at` also remain immutable on the row).

## Live updates
- Every committed transaction (including Undo) invokes `Database` commit listeners, publishing a `{"t": "change", "rev_id", "tables"}`
  event on `EventBus` (`/api/events` SSE) so `litdesk` refreshes immediately without polling.

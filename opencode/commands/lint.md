---
description: Check quotes, citations, and items in the workspace and fix agent-owned errors (proposing fixes on human-owned items) by re-reading sources
agent: lint
subagent: true
---
Audit and repair workspace knowledge items and quotes for these source slugs/IDs (empty = whole workspace): $ARGUMENTS

Inspect sources via `litkit_source_get` and items via `litkit_k_read`, verify quotes against `sources/papers/<source_id>/raw.md` and `tables/*.md` with `litkit_quote`, fix `owner == "agent"` items via `litkit_k_set` / `litkit_k_drop`, and submit `litkit_propose` (`edit` or `drop`) for any `owner == "human"` item. Never overwrite or drop human-owned records.

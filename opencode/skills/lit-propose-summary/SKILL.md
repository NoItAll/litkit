---
name: lit-propose-summary
description: Use when writing targeted focus summaries for papers (/propose summary --focus "<text>" or Synth/Reader focus summary requests).
---
Input: `summary --focus "<text>" [--in <scope>] [--force]`.

Follow `AGENTS.md` invariants (skip manuscripts, `retracted`, and `✗` items; never overwrite `owner == "human"` summaries).
In Reader chat (`litdesk-chat`), write only for the active source (ignore `--in`).

## Procedure
1. Resolve target non-manuscript sources (`litkit_source_get`) and inspect existing summaries and active claims (`litkit_k_read`). Skip human summaries, and skip existing agent summaries unless `--force` is given.
2. Read relevant body passages (Results, Discussion, Methods, tables — never just the Abstract) in each source (`litkit_source_read`) focused on `<text>`.
3. Save a grounded 2–4 sentence focus lead per source via `litkit_paper_summary_set`.

Report updated source IDs/slugs, counts, and skipped human-owned or already-summarized sources concisely.

---
description: Propose questions, answers, comparisons, models, clusters, RQ clusters, targeted summaries, review inclusion, review grid cells or claims from a note
---
Load `lit-propose-review` for `inclusion`, `cells`, `answers`, or `claims`; otherwise load `lit-propose` and apply it to: $ARGUMENTS

Syntax: `inclusion --review <name>` | `cells --review <name>` | `question [--in <scope>]`
| `answers <rq-id> [--in <scope>]` | `compare <rq-id> [--in <scope>]` | `model [--in <scope>]`
| `clusters [--in <scope>] [--name <existing analysis>] [--relabel]`
| `rq-clusters [--in <scope>] [--name <existing analysis>] [--relabel]`
| `summary --focus "<text>" [--in <scope>] [--force]` | `claims --note <slug>`

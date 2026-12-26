---
description: Extract from a source (paper_rqs,findings,limitations by default; --only adds cited,profile,methods,definitions,models,critique; --full reads everything; --for <rq-id> reads for one question)
agent: extractor
subagent: true
---
Route by arguments and apply to: $ARGUMENTS
- `--for <rq-id>` → `lit-read-rq`
- `--only critique` alone → `lit-critique`
- mixed `--only <keys>,critique` → load both `lit-read` and `lit-critique`
- otherwise → `lit-read` (supports `--only <keys> --full`)

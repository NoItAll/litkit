---
description: Extract from a source (paper_rqs,findings,limitations,critique by default; --only adds cited,questions,assumptions,future_work,definitions,methods,profile,custom:<slug>; --full reads everything; --for <rq-id> reads for one question)
agent: extractor
subagent: true
---
Route by arguments and apply to: $ARGUMENTS
- `--for <rq-id>` → `lit-read-rq`
- `--only critique` alone → `lit-critique`
- mixed `--only <keys>,critique` (or default) → load both `lit-read` and `lit-critique`
- otherwise → `lit-read` (supports `--only <keys> --full`, including `custom:<slug>` types)

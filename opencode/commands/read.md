---
description: Extract from a source (paper_rqs,findings,limitations by default; --only adds cited,profile,methods,definitions,models,critique; --full reads everything; --for <rq-id> reads for one question)
agent: extractor
subagent: true
---
If `--only critique` is requested, load `lit-critique`; otherwise load `lit-read` and apply it to: $ARGUMENTS

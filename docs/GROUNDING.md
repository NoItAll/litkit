# Quote & number matching

How `grounding.py` decides that a quote or annotation passage is verbatim (`fold`, `find`; shared in
`services/_passage.py` for quotes and annotations); this runs whenever a passage is stored. Its number
rules (`support`) are tested but not applied to claims: they also flag correct rounding, number words and
derived values. Numbers in claims are checked by `/verify` ([Verification](features/knowledge.md#verification)) and by you.

## Quotes
- Matching uses `fold` (`norm` + Unicode hyphen/quote variants + multi-underscore emphasis stripping); ids hash `norm`
  only. Superscript/subscript folding (`SUPERS`) runs only in `support()`, not quote matching. PDF matching also closes
  line-end spaced hyphens (`improve- ment` -> `improvement` or `improve-ment`) and supports cross-page refolding.
- A match never cuts a word, number, decimal, sign, or hyphenated word (`significant` or `non-` does not match inside
  `non-significant`; `45` not inside `.45`; `5.1` not inside `-5.1`); an em-dash is a spaced dash, never a hyphen.
- Agent quotes require ≥ 10 chars and ≥ 2 words (except whole transcript turns or tables).

## What a claim rests on
- Agents need, for `finding` and `cited`, a quote from its source; for `synthesized`, a quote or ≥ 2 claims in
  `supports`/`contests`; for `model`, a quote or ≥ 1. Questions, retracted/rejected claims, rejected quotes, and
  `critique` passages never count as evidence. Your own items have no claim-count floor, but your `finding`/`cited`
  items also need a verified quote from their source.
- **No abstracts as evidence**: for papers with body text, agent `add_quote` rejects passages occurring only in the
  Abstract, and claim creation/updates block agents from reusing existing abstract-only quotes; claims, syntheses,
  models, and paper source chat must rest on the paper's body (Results, Discussion, Methods, tables) or pre-extracted
  claims of a sensible category. Abstract screening (`lit-review-screen`) is the only exception; human quotes are
  unrestricted.
- When evidence in `supports`/`contests` (or a backing quote/source) is edited, rejected, retracted, or deleted, each
  claim resting directly on it gets a `basis` objection: ⚠ with the reason, until you approve the claim again. Your
  earlier ✓ stays stored.

## Numbers
- "," before 3 digits groups thousands (`1,204` = `1204`, not `0,001`); other "," = "." (`5,9`); "." is decimal (`1.204` ≠ `1,204`).
- A leading "." is kept: `.45` = `0.45`, `p < .001` = `0.001`; `.45` ≠ `45`.
- "-"/"−" is a sign only with no letter/digit before it (`5-10`, `COVID-19` carry none; `β = − 0.21` is `-0.21`). A signed claim number needs
  the same sign in the source; an unsigned one matches either sign (`fell by 0.3` passes against `-0.3`).
- No digit added/dropped. Claim digits glued to a digit/letter (`P1`, `H2O`) are unchecked; source digits count (`to12%`).

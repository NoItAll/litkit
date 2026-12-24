# Quote & number matching

How `grounding.py` decides that a quote is verbatim (`fold`, `find`; used by `knowledge.verify_quote_in_source`); this runs whenever a quote is stored. Its number
rules (`support`) are tested but not applied to claims: they also flag correct rounding, number words and
derived values. Numbers in claims are checked by `/verify` ([Verification](FEATURES_DETAIL.md#verification)) and by you.

## Quotes
- Matching uses `fold` (`norm` + Unicode hyphen/quote variants); ids hash `norm` only.
- A match never cuts a word or number: no letter/digit glued on either side, and no hyphenated word cut
  (`significant` does not match inside `non-significant`); an em-dash is a spaced dash, never a hyphen.

## What a claim rests on
- Agents need, for `finding` and `cited`, a quote from its source; for `synthesized`, a quote or ≥ 2 claims in
  `supports`/`contests`; for `model`, a quote or ≥ 1. Questions and retracted or rejected claims do not count. Your own
  items have no claim-count floor, but your `finding`/`cited` items also need a verified quote from their source.
- When evidence in `supports`/`contests` is edited, rejected or retracted, each claim resting directly on it gets a
  `basis` objection: ⚠ with the reason, until you approve the claim again. Your earlier ✓ stays stored.

## Numbers
- "," before 3 digits groups thousands (`1,204` = `1204`, not `0,001`); other "," = "." (`5,9`); "." is decimal (`1.204` ≠ `1,204`).
- A leading "." is kept: `.45` = `0.45`, `p < .001` = `0.001`; `.45` ≠ `45`.
- "-"/"−" is a sign only with no letter/digit before it (`5-10`, `COVID-19` carry none; `β = − 0.21` is `-0.21`). A signed claim number needs
  the same sign in the source; an unsigned one matches either sign (`fell by 0.3` passes against `-0.3`).
- No digit added/dropped. Claim digits glued to a digit/letter (`P1`, `H2O`) are unchecked; source digits count (`to12%`).

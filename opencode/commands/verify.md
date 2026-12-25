---
description: Verify claims against quotes (single, paper, or --in scope), point-check a note (--note), run blind second reader (--blind) or manuscript check (--manuscript)
agent: verify
---
Route and execute `/verify` for: $ARGUMENTS
(Default: `verifier` -> `lit-verify-claims`; `--note <slug> [--lines …] [--in <scope>]`: `point-checker` -> `lit-verify-note`; `--blind <review>`: `second-reader` -> `lit-verify-blind-grid` + `litkit_review_compare`; other `--blind`: `blind-auditor` -> `lit-verify-blind-audit`; `--manuscript <eval-or-slug>`: load `lit-verify-manuscript`.)

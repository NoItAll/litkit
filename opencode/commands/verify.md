---
description: Verify claims against quotes (single, paper, or --in scope), point-check a note (--note), run blind second reader (--blind) or manuscript check (--manuscript)
agent: verify
---
Load the `lit-verify` skill and apply it to: $ARGUMENTS
(Default: paper slug, item id, `--in <scope>`, or nothing for all unverified claims via `verifier`;
`--note <slug> [--lines 3,5-7] [--in <scope>]` to point-check a note's statements via `point-checker`;
`--blind <review>` for review-grid blind extraction via `second-reader`; any other
`--blind [--in <scope>|<slug>|<id>] [--search|--full]` for blind fact audit via `blind-auditor`;
`--manuscript <eval-or-slug>` for a manuscript evaluation.)

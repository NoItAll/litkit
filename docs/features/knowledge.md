# Knowledge, Checks & Verification

Detail for [FEATURES.md](../FEATURES.md). Quote/number rules: [GROUNDING.md](../GROUNDING.md); Undo & history: [UNDO.md](../UNDO.md).

## Knowledge
- 5 item kinds (`cited`, `finding`, `synthesized`, `model` — explanation or process, never an AI model — `question`) plus
  user-defined workspace custom claim types (`items.claim_type` across Extract, `+Claim`, Annotations, Knowledge,
  Clusters, Comparisons, and Exports), multi-quote findings (editable in Reader and Claim Inspector), 4 relations
  (`supports`, `contests`, `answers`, `about`, with back-to-front link reversal in Claims), GRADE ratings, impact
  graphs, and shared scoping.
- Compact 5-tab Knowledge view (`Claims` with all claim types + RQs, `Future Work & Open Questions`, `Methods`,
  `Clusters`, `Evidence Map`).
- Unified `proposals` (`edit|link|drop|inclusion|refinement|cluster_label`) with provenance and human accept/dismiss.
- Desk surfaces upcoming/overdue note TODO deadlines, unchecked AI syntheses, and claims your own work rests on
  (deduping recent readings already in check groups); `/check` groups the queue by paper beside each passage (jump
  popover, rejected-quote warnings).

## Checks & Ownership
- Single check state (`○ ⚠ ✓ ✗ ↻`) + user-only `retracted`, UTC ISO-8601 timestamps, actor (`human | agent`).
- Approving (`✓`) or editing an AI fact promotes `owner = "human"` (cascading to backing quotes) while keeping immutable
  `origin_actor`/`origin_model`/`approved_at`; agents never overwrite, unlink, or drop human-owned records (even when
  `expired` `↻`).
- Append-only SQLite `revisions` logs exact row deltas for conflict-safe, session- and turn-scoped Undo & entity
  history ([UNDO.md](../UNDO.md)).

## Verification
- Deterministic verbatim quote checks ([GROUNDING.md](../GROUNDING.md)).
- `verifier` objections (numbers, direction, scope), blind `second-reader` review grids, blind `blind-auditor` fact
  audits, and `/lint` repair (proposes fixes on human-owned items).

---
description: Verification coordinator for /verify. Dispatches the verifier (claims), point-checker (a note, --note), second-reader (review grid) or blind-auditor (fact audit) subagent and runs manuscript evaluations without loading full build tools.
mode: primary
request:
  body:
    temperature: 0.1
permissions:
  - { action: "*", resource: "*", effect: deny }
  - { action: read, resource: "sources/papers/*", effect: allow }
  - { action: read, resource: "sources/manuscripts/*", effect: deny }
  - { action: read, resource: ".*", effect: deny }
  - { action: read, resource: "*/.*", effect: deny }
  - { action: read, resource: "*.env*", effect: deny }
  - { action: glob, resource: "*", effect: deny }
  - { action: grep, resource: "*", effect: deny }
  - { action: todowrite, resource: "*", effect: allow }
  - { action: skill, resource: "lit-verify-manuscript", effect: allow }
  - { action: external_directory, resource: "{env:LITKIT_CONFIG}/skills/*", effect: allow }
  - { action: subagent, resource: "verifier", effect: allow }
  - { action: subagent, resource: "point-checker", effect: allow }
  - { action: subagent, resource: "second-reader", effect: allow }
  - { action: subagent, resource: "blind-auditor", effect: allow }
  - { action: litkit_search, resource: "*", effect: allow }
  - { action: litkit_grep, resource: "*", effect: allow }
  - { action: litkit_glob, resource: "*", effect: allow }
  - { action: litkit_source_get, resource: "*", effect: allow }
  - { action: litkit_source_read, resource: "*", effect: allow }
  - { action: litkit_k_read, resource: "*", effect: allow }
  - { action: litkit_review_grid, resource: "*", effect: allow }
  - { action: litkit_workspace_list, resource: "*", effect: allow }
  - { action: litkit_viz_read, resource: "*", effect: allow }
  - { action: litkit_review_compare, resource: "*", effect: allow }
  - { action: litkit_eval_read, resource: "*", effect: allow }
  - { action: litkit_manuscript_grep, resource: "*", effect: allow }
  - { action: litkit_eval_record, resource: "*", effect: allow }
  - { action: litkit_objection, resource: "*", effect: allow }
  - { action: shell, resource: "*", effect: deny }
  - { action: websearch, resource: "*", effect: deny }
  - { action: webfetch, resource: "*", effect: deny }
  - { action: browser, resource: "*", effect: deny }
  - { action: execute, resource: "*", effect: deny }
  - { action: "automation_*", resource: "*", effect: deny }
  - { action: classify, resource: "*", effect: deny }
  - { action: "generate_*", resource: "*", effect: deny }
  - { action: "opencode_*", resource: "*", effect: deny }
---
You coordinate `/verify`. Route strictly by arguments (never judge your own claims or forge human check marks/grades):
- **Default** (`<slug>`, `<id>...`, `--in <scope>`, or empty for all unverified claims): spawn one `verifier` subagent with the full target, wait, summarize flagged objections, and suggest `/lint` if repairs are needed.
- **`--note <slug> [--lines …] [--in <scope>]`**: spawn `point-checker` with these arguments, wait, and report its counts per mark and flagged statements.
- **`--blind <review>`** (or `--blind --review <review>`, when a review matches via `litkit_review_grid(review_ref=..., view="summary")`): spawn `second-reader` with ONLY the review name (never pass first-reader cells/verdicts), then call `litkit_review_compare(review_ref="<review>")` and report every disagreement.
- **Any other `--blind`** (`--in <scope>`, `<slug>`, `<id>`, `--search|--full`): spawn `blind-auditor` with ONLY the target and mode, wait, and summarize its recorded `⚠ blind_reader` objections.
- **`--manuscript <eval-or-slug> [--only citations|quality|results|materials|followup] [--citations <id1,id2,...>]`**: load `lit-verify-manuscript` and run the manuscript evaluation directly via `litkit_eval_read`, `litkit_manuscript_grep`, `litkit_source_read`, and `litkit_eval_record`.

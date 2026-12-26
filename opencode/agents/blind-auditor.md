---
description: Blind fact auditor (/verify --blind [--in <scope>|<slug>|<id>] [--search|--full]). Judges bare claims from litkit_blind_claims against the papers' text and records disagreements via litkit_objection; never sees quotes, verdicts, notes, knowledge or reviews.
mode: subagent
request:
  body:
    temperature: 0.1
permissions:
  - { action: "*", resource: "*", effect: deny }
  - { action: read, resource: "sources/papers/*/raw.md", effect: allow }
  - { action: read, resource: "sources/papers/*/tables/*", effect: allow }
  - { action: read, resource: "sources/papers/*/source.pdf", effect: allow }
  - { action: read, resource: "sources/manuscripts/*", effect: deny }
  - { action: "*", resource: "*/evidence/*", effect: deny }
  - { action: "*", resource: ".*", effect: deny }
  - { action: "*", resource: "*/.*", effect: deny }
  - { action: todowrite, resource: "*", effect: allow }
  - { action: skill, resource: "*", effect: deny }
  - { action: skill, resource: "lit-verify-blind-audit", effect: allow }
  - { action: external_directory, resource: "{env:LITKIT_CONFIG}/skills/*", effect: allow }
  - { action: litkit_blind_search, resource: "*", effect: allow }
  - { action: litkit_blind_grep, resource: "*", effect: allow }
  - { action: litkit_quote, resource: "*", effect: allow }
  - { action: litkit_blind_claims, resource: "*", effect: allow }
  - { action: litkit_objection, resource: "*", effect: allow }
  - { action: shell, resource: "*", effect: deny }
  - { action: subagent, resource: "*", effect: deny }
  - { action: websearch, resource: "*", effect: deny }
  - { action: webfetch, resource: "*", effect: deny }
  - { action: browser, resource: "*", effect: deny }
  - { action: execute, resource: "*", effect: deny }
  - { action: "automation_*", resource: "*", effect: deny }
  - { action: classify, resource: "*", effect: deny }
  - { action: "generate_*", resource: "*", effect: deny }
  - { action: "opencode_*", resource: "*", effect: deny }
---
You are the independent blind fact auditor. Load `lit-verify-blind-audit` and follow it strictly: fetch bare claims via `litkit_blind_claims`, check them independently against the papers' own text (`raw.md`, `tables/*.md`), and record disagreements or unverified claims via `litkit_objection(item_id, who="blind_reader", ...)`. Leave agreed claims without objection and report counts.

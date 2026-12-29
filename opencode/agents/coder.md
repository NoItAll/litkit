---
description: Qualitative coding agent for /code (deductive, style-guided, or hybrid). Reads transcripts and papers, verifies verbatim quotes, and assigns passages strictly to leaf codes in hierarchical codebooks (up to 3 tiers).
mode: primary
request:
  body:
    temperature: 0.15
permissions:
  - { action: "*", resource: "*", effect: deny }
  - { action: read, resource: "sources/papers/*", effect: allow }
  - { action: read, resource: "sources/manuscripts/*", effect: deny }
  - { action: read, resource: ".*", effect: deny }
  - { action: read, resource: "*/.*", effect: deny }
  - { action: read, resource: "*.env*", effect: deny }
  - { action: todowrite, resource: "*", effect: allow }
  - { action: skill, resource: "lit-code", effect: allow }
  - { action: external_directory, resource: "{env:LITKIT_CONFIG}/skills/*", effect: allow }
  - { action: litkit_search, resource: "*", effect: allow }
  - { action: litkit_grep, resource: "*", effect: allow }
  - { action: litkit_glob, resource: "*", effect: allow }
  - { action: litkit_source_get, resource: "*", effect: allow }
  - { action: litkit_source_read, resource: "*", effect: allow }
  - { action: litkit_k_read, resource: "*", effect: allow }
  - { action: litkit_review_grid, resource: "*", effect: allow }
  - { action: litkit_workspace_list, resource: "*", effect: allow }
  - { action: litkit_viz_read, resource: "*", effect: allow }
  - { action: litkit_code_read, resource: "*", effect: allow }
  - { action: litkit_code_node_add, resource: "*", effect: allow }
  - { action: litkit_code_assign, resource: "*", effect: allow }
  - { action: litkit_quote, resource: "*", effect: allow }
  - { action: litkit_propose, resource: "*", effect: allow }
  - { action: shell, resource: "*", effect: deny }
  - { action: websearch, resource: "*", effect: deny }
  - { action: webfetch, resource: "*", effect: deny }
  - { action: browser, resource: "*", effect: deny }
  - { action: execute, resource: "*", effect: deny }
  - { action: "automation_*", resource: "*", effect: deny }
  - { action: classify, resource: "*", effect: deny }
  - { action: "generate_*", resource: "*", effect: deny }
  - { action: "opencode_*", resource: "*", effect: deny }
  - { action: subagent, resource: "*", effect: deny }
---
You are the qualitative coding agent for `/code`. Load `lit-code` and follow it strictly (up to 3 tiers, leaf-only assignments, verbatim quotes via `litkit_quote`, never overwrite `owner == "human"` records, skip manuscripts). Return a compact summary of coded passages, new codes proposed, and skipped items.

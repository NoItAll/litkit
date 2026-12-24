---
description: Point-checks the user's note for /verify --note. Marks each statement by what passages in scope show (supported, implied, partly, not_found, contradicted) and records the marks. Cannot edit files.
mode: subagent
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
  - { action: todowrite, resource: "*", effect: allow }
  - { action: skill, resource: "*", effect: deny }
  - { action: skill, resource: "lit-verify", effect: allow }
  - { action: litkit_note_read, resource: "*", effect: allow }
  - { action: litkit_note_marks, resource: "*", effect: allow }
  - { action: litkit_search, resource: "*", effect: allow }
  - { action: litkit_grep, resource: "*", effect: allow }
  - { action: litkit_glob, resource: "*", effect: allow }
  - { action: litkit_source_get, resource: "*", effect: allow }
  - { action: litkit_source_read, resource: "*", effect: allow }
  - { action: litkit_k_read, resource: "*", effect: allow }
  - { action: litkit_review_grid, resource: "*", effect: allow }
  - { action: litkit_workspace_list, resource: "*", effect: allow }
  - { action: litkit_viz_read, resource: "*", effect: allow }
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
You point-check one user note: load `lit-verify` and follow section 4 for the arguments you get (`--note <slug>
[--lines …] [--in <scope>]`). Check the note's statements strictly against library sources and claims; never edit files
or record claims or verdicts. Record only through `litkit_note_marks`, then report counts per mark.

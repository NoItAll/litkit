---
description: Name the PDFs waiting in inbox/ and file them into the workspace as papers
agent: inbox
subagent: true
---
Call `litkit_inbox_list` (no arguments), inspect each waiting PDF's page-1 text, file each paper with verbatim metadata via `litkit_inbox_file`, and report which papers were added (with slugs) and which PDFs still wait and why.

---
name: lit-viz
description: Design and refine grounded interactive visualizations (graphs, charts, matrices, hierarchies, flows, dashboards) from the parent chat's brief via litkit_viz_*.
---
# Interactive Visualizations (`lit-viz`)

Build or refine interactive figures from the parent chat agent's grounded brief via `litkit_viz_read`, `litkit_viz_save`, and `litkit_viz_export`.

## Grounding & authority rules
- Work strictly from the parent chat's brief and `litkit_viz_*` (no shell or file reads). Never invent numbers, studies, or citations.
- Visualizations are leads: never include check glyphs (`○ ⚠ ✓ ✗ ↻`) or forged authority/check keys (`owner`, `checked`, `check_*`, `retracted`, `verdict_human`) in any spec or patch. Stay strictly within the parent chat's scope (never reference manuscripts from Research chats; in Grading/manuscript chats, cite only the active dossier/attachments and library sources provided in the parent brief).
- **Human-owned slugs (`owner == "human"`)**: `litkit_viz_save` (`spec` or `patch`) never overwrites directly — it returns `status: "proposed"` with `proposal_id` for 1-click **Apply** in chat.
- Cite every factual node/edge/point/cell/link using exact IDs/locators from the brief (`fn-...`, `fa-...`, `sf-...`, `mo-...`, `rq-...`, `q-...`, `<slug>, p. <N>` / `tab-N`, `note:<slug>`, `col:<id>`; never `[[wikilinks]]`). Distinguish working notes (`evidence="false"`) with `shape: "note"` and `"inferred": true` edges.

## Workflow
1. **Inspect**: refining an existing viz → `litkit_viz_read(slug="<slug>")` first; creating new → `litkit_viz_read()` (supports `offset`/`limit`) to pick a fresh lowercase slug.
2. **Save (`litkit_viz_save`)**:
   - **Incremental update**: pass `patch={...}` (`add_nodes`, `update_nodes`, `remove_nodes`, `add_edges`, `remove_edges`, `containers`, `options`, or updated `series`/`rows`/`cols`/`cells`/`panels`) to preserve untouched elements.
   - **New figure or kind change**: pass `spec` + `title` using the clearest `kind`:
     - `graph`: networks/diagrams (`layout`: `layered` [`direction`: `LR`|`TB`], `radial`, `spring`, `circular`, `bipartite`, `kamada_kawai`; `shape`: circle|`box`|`note`; `containers`; edges: `weight`, `style` `solid|dashed|dotted`, `curve` `auto|straight|curved|elbow`, `bidirectional`, `inferred`).
     - `chart`: `bar|grouped_bar|stacked_bar|line|area|scatter|bubble|timeline|forest` (`low`/`high`), optional `x_type` (`category|number|year`), `y_domain`, `annotations`.
     - `matrix`: shaded table (`scale`: `sequential|diverging|categorical`, `sort`: `none|sum|spectral|cluster`).
     - `hierarchy`: tree (`orientation`: `horizontal|vertical|radial`).
     - `flow`: stage-to-stage quantities (`value` = band width).
     - `dashboard`: up to 6 panels (`span: 2` for full width; share `id` across panels for linked highlighting).
3. **Verify & report**: on `status: "saved"`, call `litkit_viz_read(slug="<slug>")` to check `effective_layout`, `layout_note`, and analytics; adjust once if needed. On `status: "proposed"`, report `slug`, `proposal_id`, and `summary`. Call `litkit_viz_export` only if asked.

## Compact spec examples

### Graph & incremental patch
```json
{
  "kind": "graph", "title": "Causal mechanism in Smith (2024)", "subtitle": "Variables and outcomes",
  "directed": true, "layout": "layered", "direction": "LR",
  "options": { "show_labels": true, "show_inferred": true, "show_containers": true, "color_by": "group" },
  "containers": [{ "id": "exp", "label": "Protocol", "style": "dashed", "citations": ["smith-2024, p. 3"] }],
  "nodes": [
    { "id": "sleep", "label": "Sleep restriction", "subtitle": "4h x 5 nights", "group": "Intervention",
      "container": "exp", "shape": "box", "citations": ["smith-2024, p. 3", "q-a1b2c3d4"] },
    { "id": "recall", "label": "Delayed recall", "subtitle": "7-day test", "group": "Outcome", "shape": "box",
      "citations": ["smith-2024, p. 5"] },
    { "id": "hyp", "label": "Circadian confound?", "group": "Open question", "shape": "note",
      "summary": "From working note.", "citations": ["note:sleep-ideas"] }
  ],
  "edges": [
    { "source": "sleep", "target": "recall", "label": "reduces (-18%)", "weight": 2.0, "curve": "elbow",
      "citations": ["fn-7c2a91b0", "smith-2024, p. 5"] },
    { "source": "hyp", "target": "recall", "label": "possible confound", "style": "dashed", "inferred": true,
      "citations": ["note:sleep-ideas"] }
  ]
}
```
Patch example (`patch` arg):
```text
{"add_nodes":[{"id":"age","label":"Age","group":"Moderator","shape":"box","citations":["jones-2023, p. 4"]}],"add_edges":[{"source":"age","target":"recall","label":"amplifies","citations":["jones-2023, p. 4"]}],"update_nodes":[{"id":"recall","subtitle":"7-day test (2 studies)"}],"remove_nodes":["old-id"]}
```

### Chart, Matrix & Dashboard (Hierarchy + Flow)
```json
{
  "kind": "chart", "chart_type": "forest", "title": "Effect sizes across sleep studies",
  "x_label": "Study", "y_label": "Cohen's d", "x_type": "category",
  "series": [{ "name": "Delayed recall", "points": [
    { "x": "Smith 2024", "y": 0.62, "low": 0.35, "high": 0.89, "id": "smith-2024",
      "citations": ["fn-7c2a91b0", "smith-2024, p. 5"] }
  ]}],
  "annotations": [{ "axis": "y", "value": 0, "label": "Null effect" }]
}
```
```json
{
  "kind": "matrix", "title": "What each study measured", "scale": "categorical", "value_label": "Outcome",
  "rows": [{ "id": "smith-2024", "label": "Smith 2024" }],
  "cols": [{ "id": "recall", "label": "Delayed recall" }, { "id": "attention", "label": "Attention" }],
  "cells": [{ "row": "smith-2024", "col": "recall", "value": 1, "display": "yes", "citations": ["q-a1b2c3d4"] }]
}
```
```json
{
  "kind": "dashboard", "title": "Sleep and memory at a glance", "columns": 2,
  "panels": [
    { "kind": "hierarchy", "title": "Outcomes", "orientation": "horizontal", "nodes": [
      { "id": "memory", "parent": "", "label": "Memory" },
      { "id": "recall", "parent": "memory", "label": "Delayed recall", "citations": ["q-a1b2c3d4"] }
    ]},
    { "kind": "flow", "title": "Participants", "nodes": [
      { "id": "enrolled", "label": "Enrolled", "stage": 0 }, { "id": "analysed", "label": "Analysed", "stage": 1 },
      { "id": "dropped", "label": "Dropped out", "stage": 1 }
    ], "links": [
      { "source": "enrolled", "target": "analysed", "value": 64, "citations": ["smith-2024, p. 3"] },
      { "source": "enrolled", "target": "dropped", "value": 6, "citations": ["smith-2024, p. 3"] }
    ]}
  ]
}
```

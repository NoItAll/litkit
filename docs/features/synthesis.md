# Search, Coding, Synthesis & Visualizations

Detail for [FEATURES.md](../FEATURES.md). Hybrid search settings: [REFERENCE.md](../REFERENCE.md#settings-models-embeddings--search).

## Search & Analyst
- SQLite FTS5 BM25 + `float32` embeddings (RRF), `Ctrl+Shift+F` global search (`Ctrl+F` in viewers), persisted
  Embeddings toggle (Synth & Notes), default-on surrounding-paragraph context, Ollama/custom models, Rebuild, presets,
  and cosine similarity floors.
- Subprocess-isolated `grep` (ReDoS timeout + 4-worker cap), `glob` (`sources/papers/` only), `--in` scope resolution,
  whole-paper search (`/api/sources/{ref}/search`), and **Analyst** (`/query`, `/discuss`, `/brainstorm`, `/criticize`,
  `/counterfactual`, `/devil`).

## Coding
- `Coding` view for hierarchical qualitative coding up to 3 tiers (3rd tier optional; quotes attach strictly to leaf
  codes) with definitions, coding matrix (codes × sources), and GFM + CSV export.
- Speaker-aware transcript ingestion & Reader view (line numbers, speaker badges, inline code pills, disjoint
  `Auto-note` / `Auto-code` selection modes, `+ Code` popover, `Codes` tab) plus `/code` AI agent (`deductive`,
  `style-guided`, or `hybrid`).

## Clusters, RQs & Comparisons
- **Dendrogram Clusters**: multi-way hierarchical clustering for any single claim type (including custom types) or Future
  Work & Open Questions, seeded from selected papers, collections, or literature reviews (*Sync seeds* pulls new matches);
  manual grouping/merging (with ancestor-descendant guards) plus LLM-assisted next-level merges and custom-prompt
  alternative groupings (defaulting to Primary LLM with per-run model picker and offline TF-IDF fallback).
- Focus summaries, RQ tracking & comparisons (what each explanation, process, or method can do; every cell cites stated
  or tested evidence), and Future Work & Open Questions.

## Visualizations
- **Evidence map** (Knowledge, no agent): claim/RQ/source support graph + Timeline overview.
- **Figures** (Synth, Reader, and Grading/Manuscript chat via `/viz` + `visualizer` subagent; Grading figures stay
  dossier-scoped & segregated from Research): graphs, charts, matrices, flows, and dashboards; inline chat + Synth view;
  1-click **Apply** on human figures; offline SVG/GraphML export.

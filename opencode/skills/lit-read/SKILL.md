---
name: lit-read
description: Use when extracting structured grounded knowledge from a paper or transcript (/read <source> [--full] [--only <keys>]).
---
Input: `<source> [--full] [--only <comma-list>]` (supports combined `--only <keys> --full`).
`--only` keys: `profile`, `findings`, `cited`, `claims` (`findings`+`cited`), `models`, `paper_rqs`, `methods`, `limitations`, `definitions`, `critique`.
For `--for <rq-id>`, load `lit-read-rq` instead; for `--only critique` alone, load `lit-critique` only; for mixed `--only <keys>,critique`, load both `lit-read` and `lit-critique`.

Follow `AGENTS.md` concept boundaries (`fn-`, `fa-`, `mo-` with required `model_type`, `mt-`, `pq-`; never tag AI/ML models as `model`).
Additional labels/profile:
- **PICOTS Profile** (`litkit_paper_profile` + `field="type"`): empirical/review study metadata (`population`, `intervention`, `comparison`, `outcome`, `time`, `setting`, `design`, `type`). Skip for transcripts, theoretical papers, or unreported fields.
- **Quote labels** (`litkit_quote(label=...)`): `limitation` (author-stated constraint), `assumption` (explicit premise), `future-work` (suggested next step), `definition` (explicit key-term definition).

## Core invariants
- Inspect `litkit_source_get(ref)` (includes existing `passages` & `methods`) and `litkit_k_read(source_id=...)` first; never duplicate records or repeat `✗` rejected items without addressing `check_note`. Stop if `kind == "manuscript"`.
- **Transcripts** (`kind: "transcript"`): cite by `locator_type: "line"` (`lines: [start, end]`, optional `speaker`, omit speaker label in `text`); extract only `findings`, `models`, `definitions` (no aims, methods, limitations, critique, `work_add`, `profile`/`type`, or tables). Attribute speaker: `"P3 reports …"`.
- **Methods** (`litkit_method_add`, `mt-`): at most ~5 core methods results depend on (proposed, baselines, main analysis; skip routine tools/passing mentions; 0 is fine). Call `litkit_workspace_list(kind="methods")` first when unrestricted library search is enabled (skip on 403/restricted scope — `litkit_method_add` checks similar names server-side); `quote_id` shows the paper uses it. On similar-name response: same method → reuse `method_id`; distinct variant → `new=true`.
- **Order**: aim quote → `pq-` (`litkit_paper_rq_add`) → finding quote → `fn-` with `paper_rq_ids` (empty if none fits). Complete any agent `pq-` missing `quote_id` by quoting and re-recording with the exact `question`.
- **Verbatim quotes**: quote whole sentences (include prior sentence if needed for pronouns like "this"/"that"); every number/fact in a statement must appear in its quote. `page` comes from `<!-- page N -->`; `lines` from `<!-- line N -->`; tables use `locator_type: "table"`, `locator: "tab-N"`. Verify via `litkit_quote` first; if rejected, re-read exact text and retry once, else drop and count.
- **Reading**: use `litkit_source_read(ref, file="raw.md"|"tables/<name>.md", start_line, end_line)` when raw `read` is denied (Reader chat), or `read` on `sources/papers/<id>/raw.md` & `tables/*.md`.

## Modes
- **Default** = `--only paper_rqs,findings,limitations` (`limitations` covers `limitation`, `assumption`, `future-work`; `profile` also sets `type`).
- **`--only <keys>`**: read short sources (< ~300 lines) whole; otherwise search (`litkit_search`, `litkit_grep` with `source_id`) and read targeted sections. Record findings answering aims + main abstract results (~5 max; no side-result padding). For transcript typos, optionally submit `litkit_propose(kind="refinement")`.
- **`--full`**: read `raw.md` section by section and all `tables/*.md`, no cap on findings, add `litkit_describe` for figures (leads only; skip if non-vision), and link comparable claims (`litkit_k_link` / `litkit_propose`).
- **Combined `--only <keys> --full`**: full-text read (`raw.md` + `tables/*.md`, no cap) restricted to the requested `<keys>`.
- **Card**: after `--only` (except `--only critique` alone) or `--full`, save `litkit_paper_card(read_mode="card"|"full", summary, touches_collections, touches_questions)` unless a card with that `read_mode` already exists.

## Output
Return compact summary only: `source` (`id`, `slug`), mode, counts (`new`, `already recorded`, `dropped` + brief reasons), IDs (`fn-`, `fa-`, `mo-`, `mt-`, `q-`, `wk-`, `pq-`), profile fields set/skipped, and card `read_mode`.

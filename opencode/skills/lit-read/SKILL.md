---
name: lit-read
description: Extract structured knowledge from a paper or transcript (aims, findings and limitations by default; --only, --full) or what it says about one question (--for) with clear concept boundaries and verbatim grounding.
---
Input: `<source> [--full] [--only <comma-list>] [--for <rq-id>]`
`--only` keys: `profile`, `findings`, `cited`, `claims` (`findings`+`cited`), `models`, `paper_rqs`, `methods`, `limitations`, `definitions`, `critique`.

## Concept guide (what goes where)
| Concept | Tool / ID | Extract when | Do NOT use for |
|---|---|---|---|
| **Finding** | `litkit_k_add(kind="finding")` (`fn-`) | What *this* source itself found: a result or measurement or, in a theoretical paper, the conclusions it argues for. | Background claims from cited papers (`cited`); cross-paper claims (`synthesized`); opinions, recommendations, or conclusions its results do not carry. |
| **Cited claim** | `litkit_work_add` + `litkit_k_add(kind="cited")` (`fa-`) | A claim this paper attributes to *another* cited work (`about_work_id`). | This paper's own results (`finding`). |
| **Explanation** | `litkit_k_add(kind="model", model_type="explanation")` (`mo-`) | How things relate **and why**, as this source argues it; `predicts` if it says what should then happen. | One measured relationship (`finding`). |
| **Process** | `litkit_k_add(kind="model", model_type="process")` (`mo-`) | What to do, in which order: stages, frameworks, procedures it proposes. Name the steps in the statement. | How this study itself was run (`profile`). |
| **Method** | `litkit_method_add` (`mt-`) | What is *applied or run* to get a result: an analysis technique, algorithm, architecture, or AI model (BERT, thematic analysis, multilevel regression). One record shared by all sources, with a passage from each. | Why it works (`explanation`); how well it did (`finding`); the study design (randomised trial, survey) or the treatment it tests (`profile`). |
| **Paper aim** | `litkit_paper_rq_add` (`pq-`) | What *this paper itself* sets out to do: each question it states or, if it states none, its own aim sentence. Always quoted. | Questions it only implies; workspace-wide open questions (`kind="question"` `rq-`). |
| **PICOTS Profile** | `litkit_paper_profile` (and `field="type"` for paper type) | Empirical/review study metadata: `population`, `intervention`, `comparison`, `outcome`, `time`, `setting`, `design`, plus paper `type`. | Transcripts, theoretical papers, or unreported fields (never guess). |
| **Limitations / Assumptions / Future work** | `litkit_quote(label=...)` | `limitation` (stated constraint/threat), `assumption` (explicit premise), `future-work` (suggested next step). | Your own criticism (`critique`). |
| **Definition** | `litkit_quote(label="definition")` | Explicit definition of a key term or construct. | Casual mentions or results. |
| **Critique** | `litkit_quote(label="critique", note=...)` | *Your* criticism of this source, tied to the passage it is about. Never evidence for a claim. | Limitations the authors state themselves. |

## Core invariants
- Inspect `litkit_source_get(ref)` (its `passages` are the limitations, critiques, … already recorded) and `litkit_k_read(source_id=...)` first; never duplicate existing records or repeat rejected (`✗`) items without addressing `check_note`.
- Manuscripts (`kind: "manuscript"`) are never extracted via `/read` — stop and report them.
- Transcripts (`kind: "transcript"`) cite by `locator_type: "line"` (`lines: [start, end]`, optional `speaker`) and take only `findings`, `models`, `definitions` (no aims, methods, limitations, critique, `work_add`, `profile`/`type`, or tables). Attribute what is said: "P3 reports …". Theoretical/position/whitepaper sources skip PICOTS `profile`.
- `models` covers explanations and processes; `model_type` is required. A paper that presents an architecture and argues why it works gives a method and an explanation.
- `methods`: at most about five per paper, those its results depend on: what it proposes, what it compares against, how it analysed the data. Skip routine tools (Excel, a t-test in passing), methods it only mentions, and anything it does not name. Recording none is fine. Call `litkit_workspace_list(kind="methods")` first and use its names. `quote_id` is the passage saying the paper *uses* it. If similar names are reported, decide: same method → its `method_id`; a different one, or a variant the paper treats as its own → `new=true`.
- Order: aim passage (`litkit_quote`) → aim (`pq-`) → finding passage → finding, with `paper_rq_ids` for the aims it helps to answer; leave it empty if none fits. An agent-owned aim in `paper_questions` without a `quote_id` is incomplete: quote its passage and record it again with exactly the same `question`.
- Quote whole sentences; line breaks do not matter. Everything a statement says, above all every number, must be in its passage. If the passage only makes sense with the sentence before ("this", "that"), quote both.
- `page` is the number in the `<!-- page N -->` marker above the passage; `lines` are the numbers in `<!-- line N -->`, and transcript quotes leave out the speaker label.
- Verify every passage verbatim via `litkit_quote` first (tables: `locator_type: "table"`, `locator: "tab-N"`). If rejected as non-verbatim, re-read exact text and retry; otherwise drop and count as dropped.
- In Reader chat sessions (where raw `read` is denied), read source passages via `litkit_source_read(ref, file="raw.md"|"tables/<name>.md", start_line, end_line)` instead of `read`.
- Every agent write starts `owner: "agent"`, `check_state: "unchecked"` (`○`). Never overwrite `owner == "human"` records (even when `expired` `↻`); submit `litkit_propose` with a concrete `reason`.

## Modes
- **No `--only`** — same as `--only paper_rqs,findings,limitations`.
- **`--only <keys>`** — extract only these keys. Read a short source (under about 300 lines) whole; otherwise search (`litkit_search`, `litkit_grep`) and `read` targeted parts of `sources/papers/<id>/raw.md` & `tables/*.md`. Record the `finding`s that answer the paper's aims, then results its abstract stresses even if no aim asks for them: at most about five, often fewer. Never fill up with other side results. `limitations` covers all three labels in the table. `profile` also sets the paper type. For raw transcript typos, optionally submit `litkit_propose(kind="refinement")`.
- **`--full`** — changes how you read, not what you extract: `raw.md` section by section and all `tables/*.md`, no cap on findings, plus figure descriptions via `litkit_describe` (leads only; skip gracefully if non-vision) and links between comparable claims (`litkit_k_link` or `litkit_propose`).
- **`--for <rq-id>`** — only what this source says about that workspace question (`litkit_k_read(item_id=rq-id)`; stop if it is not a `question`):
  1. Read a short source whole; search a longer one with varied terms, synonyms, and the opposite claim, and read each hit in context. If a paper has findings on it, record the paper's aims (`pq-`) first.
  2. Record or reuse (`litkit_k_read`) each `finding` and each `cited` claim that bears on the question, whichever way it points, with `answers: [rq-id]` (existing item: `litkit_k_link(rel="answers")`) and, for findings, `paper_rq_ids`. A paper that studied something else can still help: keep its scope (who, where, what was measured) in the statement.
  3. Transcripts: record no findings here; one person's words are data. Quote each passage that speaks to it, for or against (`speaker`, `lines`).
  4. Always end with `litkit_paper_rq_coverage(source_id, rq_id, coverage, note, quote_ids)`: `addressed` (transcripts only: with the quoted passages as `quote_ids`; papers answer through their findings and cited claims) or `not_addressed` with what you looked for. Saying nothing was found is a good result; never stretch a passage to fit. No card.
- After `--only` (other than `critique`) or `--full`, save `litkit_paper_card(read_mode="card" | "full", …)` with a `summary` of one or two sentences and existing collections/questions it touches (may be empty), also on human-owned sources, unless a card with that `read_mode` exists.
- **`--only critique`** (papers) — read results, methods, and conclusions, then record the three to five points that would change how far one can trust or use this paper, strongest first. Fewer is fine; small flaws are not worth recording.
  - `text`: the passage it is about. For a finding or explanation, quote its own passage or part of it, so the critique shows beside it. An author-stated limitation may support a critique but is not one. If something is missing, quote the passage that needed it.
  - `note`: what is wrong, why it matters here, and what would settle it. For something missing, also say where you looked.
  - Ask: do conclusions go beyond the results? Could something else explain them? Who or what was left out? Does the measure capture what the text claims? Judge a paper by its own aims, not by a study you would have preferred.
  - Explanations: evidence for and against, do its parts fit together, where does it stop applying? Processes: are steps complete and justified, did it work in practice? Methods: were results measured fairly, under which conditions?

## Output
Return a compact summary only: `source` (`id`, `slug`), mode, counts (`new`, `already recorded`, `dropped` with brief reasons), recorded IDs (`fn-`, `fa-`, `mo-`, `mt-`, `q-`, `wk-`, `pq-`), profile fields set/skipped, and card `read_mode`. With `--for`: findings (each with its aim or "no stated aim linked"), cited claims, passages, coverage.

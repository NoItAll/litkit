# Highlights and notes

Your highlights hold working thoughts; notes default to working thoughts and can be opted into evidence via the human-only **Include in evidence** toggle. Both live in SQLite (`annotations`, `notes`) and export to GFM Markdown (`litkit export annotations <source>`, `litkit export note <slug>`).

## Highlights (annotations)
- Colours: yellow = important, green = useful, red = doubt/disagree, blue = question/unclear. Each holds **one note**
  and fractional PDF `rects` or line locator.
- Arm a colour dot in the Reader so selections create human highlights; **Auto-note** (disjoint from **Auto-code**)
  opens the note popover, and clicking a highlight opens it in place. With **Allow annotations** (Grading) or
  **Propose** (Reader/Synth), agents can insert verbatim-verified AI highlights (`litkit_annotate`, `owner = "agent"`);
  approving (`✓`) or editing promotes them to `human`, and agents never modify human highlights.
- Use **+ Claim** (Reader) to turn a highlight into a human-owned finding/claim backed by a verbatim quote (`quotes`),
  or **+ Review note** (Grading) to add a review note to the report.

## Notes
- Stored in `notes` + `note_versions` + hierarchical `note_folders` (workspace-wide folder tree orthogonal to Synth
  Projects; `/api/note-folders`, `PATCH /api/notes/{ref}`, drag-and-drop move, nested GFM export under `notes/`),
  edited in **Synth & Notes** (`/synth`, `/notes`; *Note | Split | Chat*, projects, *Highlights*). Reader attaches
  notes to chat context and supports **→ Note**.
- **Live Preview & auto-save**: CodeMirror 6 (`EditorView.cspNonce`) renders Markdown live (headings, callouts, tasks,
  wikilinks, math, Mermaid) while revealing raw syntax on the active line; auto-save debounces ~450 ms (`Live`,
  `Split` = raw Markdown source + rendered preview, `Source`, `Preview`).
- **Entity references & pop-ups**: type `[[` (`Cmd/Ctrl+K`) to link papers, notes, RQs, findings, claims, models,
  quotes, collections, reviews, and visualizations (`/api/references/suggest`; prefix filters supported). Clicking opens
  `CiteModalComponent`.
- **Figures**: `[[map:<id>]]`, `[[compare:<rq-id>]]`, `[[viz:<slug>]]` on their own line draw from live records.
- **Math & Mermaid (offline, CSP-safe)**: `$…$` / `$$…$$` render via offline **Temml** (MathML Core, `\` autocomplete,
  **Symbols** finder `Cmd/Ctrl+Shift+M`). Notes render ```` ```mermaid ```` via lazy-loaded `mermaid` (`securityLevel:
  'stricter'`, sanitized SVG); chat/job Mermaid stays inert and exports run `grounding.sanitize_gfm`.
- **Named versions & diffs**: **Save version** snapshots a note (`/api/notes/{ref}/versions`; auto-saves never create
  versions); **Versions** shows unified/split diffs, previews, rename/delete, and restore.
- Search indexes notes (`unit_type = "note"`, carrying `include_in_evidence`); scoped search keeps notes whose linked papers match.
- With **Propose** enabled in Reader/Synth chat, agents can create AI-owned draft notes (`litkit_note_write`,
  `owner = "agent"`) or update their own; approving (`✓`) or editing promotes to `human`, and agents never overwrite
  human notes or note versions.

## Point-check
- `/verify --note <slug> [--lines 3,5-7] [--in <scope>]`: `point-checker` marks factual statements via
  `litkit_note_marks` (`supported` · `implied` · `partly` · `not_found` · `contradicted`), citing verified quotes and
  study designs (`notes.marks_json`, `forbid_user_keys`). Marks go `stale` if the sentence changes or a cited record is deleted, retracted or rejected.
- Per mark: *Extract claim…* (human) or `/propose claims --note <slug>` (agent proposes `○` items).

## Discussion & Sparring (`/discuss`)
- Chat uses one read-only-by-default agent per view (`litdesk-chat`, `analyst-propose`, `manuscript-chat`; live
  `Propose`/`Allow annotations & review notes` and `Search library` gating without session resets; Grading review notes
  stay confined to the active dossier and never land on Desk). Type `/` for `/discuss`,
  `/brainstorm`, `/criticize`, `/counterfactual`, `/devil`, `/viz` (Research chats only — delegates to the `visualizer`
  subagent without needing `Allow proposals`, renders figures inline, and uses 1-click **Apply** proposals for
  human-owned figures), or `/compact` (OpenCode session compaction). Follow-up messages can be enqueued while a turn runs.
- Reader & Grading chats let you load the current page context (`Current page`), pin whole pages (`+ Pages` or
  `p. N → Chat` from the viewer), toggle full-source briefs (`Read full source` via `small-reader`, with a per-chat
  **Secondary LLM** override shown as a `2nd` badge in the model menu), and toggle or pick highlights (`Annotations`,
  automatically on by default). The context size indicator stays visible in the toolbar with one-click **Compact**
  (`/api/chats/{id}/compact`).

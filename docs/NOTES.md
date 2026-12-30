# Annotations and notes

Annotations hold working thoughts; notes default to working thoughts and opt into evidence via the human-only
**Include in evidence** toggle. Both live in SQLite (`annotations`, `notes`) and export to GFM
(`litkit export annotations <source>`, `litkit export note <slug>`).

## Annotations
- Colours: yellow = important, green = useful, red = doubt/disagree, blue = question/unclear; each holds **one note**
  and fractional PDF `rects` or line locator.
- Arm a colour dot in the Reader to create human annotations; **Auto-note** (disjoint from **Auto-code**) opens the note
  popover. With **Allow annotations & review notes** (Grading) or **Allow proposals** (Reader/Synth), agents add
  verbatim-verified AI annotations (`litkit_annotate`, `owner = "agent"`); approving (`✓`) or editing promotes to
  `human`, and agents never modify human annotations.
- **+ Claim** (Reader) turns an annotation into a human finding/claim backed by one or more verbatim quotes (`quotes`);
  **+ Review note** (Grading) adds a report note.

## Notes
- Stored in `notes` + `note_versions` + `note_folders` (`scope`: `research` | `grading`, `/api/note-folders`,
  `PATCH /api/notes/{ref}`, drag-and-drop moves with `Shift+Click`/`Ctrl+Click` multi-select, nested GFM export).
  Research notes live in **Synth & Notes** (`/synth`, `/notes`); Grading notes live in `/grading/notes` and are
  strictly isolated (human-only, excluded from Research search/evidence/agents/Desk TODOs, and referenceable via `[[`
  only within Grading). Reader attaches Research notes to chat context and supports **→ Note**.
- **TODO containers & deadlines**: GFM tasks (`- [ ] … @due(YYYY-MM-DD)` or `due:YYYY-MM-DD`, toolbar `📅 Due`) are
  collected by interactive ```` ```todo ```` blocks (deadline & note/folder filters, in-place toggle via
  `/api/note-todos`, `/api/notes/{ref}/todos/toggle`). Overdue & upcoming deadlines (default 4 days,
  `todo_upcoming_days` in Settings) show on **Desk**.
- **Live Preview & auto-save**: CodeMirror 6 (`EditorView.cspNonce`) renders Markdown live (headings, callouts, tasks,
  wikilinks, math, Mermaid, TODO containers) and reveals raw syntax on the active line; auto-save debounces ~450 ms
  (`Live`, `Split`, `Source`, `Preview`).
- **References & figures**: `[[` (`Cmd/Ctrl+K`) links papers, notes, RQs, claims, quotes, collections, reviews, and viz
  (`/api/references/suggest`); clicking opens `CiteModalComponent`. Standalone `[[map:<id>]]`, `[[compare:<rq-id>]]`,
  `[[viz:<slug>]]` render live.
- **Math & Mermaid (offline, CSP-safe)**: `$…$`/`$$…$$` render via offline **Temml** (`\` autocomplete, **Symbols**
  `Cmd/Ctrl+Shift+M`); ```` ```mermaid ```` renders sanitized SVG (`securityLevel: 'stricter'`) with full-screen
  fit/zoom/pan viewing; chat/job Mermaid stays inert and exports run `grounding.sanitize_gfm`.
- **Versions & search**: **Save version** snapshots `/api/notes/{ref}/versions` (diffs, rename, restore). Search indexes
  notes (`unit_type = "note"`). With **Allow proposals**, agents can draft AI notes (`litkit_note_write`) but never
  overwrite human notes or versions.

## Point-check
- `/verify --note <slug> [--lines 3,5-7] [--in <scope>]`: `point-checker` marks statements (`supported` · `implied` ·
  `partly` · `not_found` · `contradicted`) citing quotes & designs (`notes.marks_json`, `forbid_user_keys`); marks go
  `stale` if edited or cited records change. Per mark: *Extract claim…* or `/propose claims --note <slug>`.

## Discussion & Sparring (`/discuss`)
- One read-only-by-default agent per view (`litdesk-chat`, `analyst-propose`, `manuscript-chat`; live
  `Allow proposals`/`Search library` gating; empty chats stay unsaved drafts until the first message is sent). Chat
  messages render safe Markdown, LaTeX math (`$`/`$$`/`\(`/`\[`), and Mermaid diagrams. `/` groups **Discussion modes**
  (`/discuss`, `/brainstorm`, `/criticize`, `/counterfactual`, `/devil`), **Subagents** (`/viz`), and **Commands**
  (`/compact`). Follow-ups enqueue while a turn runs.
- Reader & Grading chats support `Current page`, pinned pages (`+ Pages`, `p. N → Chat`), `Full source brief`
  (`small-reader` on `helper`, per-chat **Secondary LLM** `2nd` override), `Annotations` (on by default), and live
  context indicator + **Compact** (`/api/chats/{id}/compact`).

import {
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NoteFolderNode } from '../../core/note-tree';
import { ApiService } from '../../core/api.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { FocusTrapDirective } from '../../core/focus-trap';
import { ToastService } from '../../core/toast.service';
import { extractError, slugify } from '../../core/ui-utils';
import { UnsavedNotesService } from '../../core/unsaved-notes.service';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { NoteEditorComponent } from '../../shared/note-editor.component';
import { NoteVersionsPanelComponent } from '../../shared/note-versions-panel.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { SafeMarkdownComponent } from '../../shared/safe-markdown.component';

export type EditorView = 'live' | 'split' | 'source' | 'preview';

export function resolveNoteEditorMode(view: EditorView): 'live' | 'source' {
  return view === 'live' ? 'live' : 'source';
}

interface OutgoingNoteLink {
  target: string;
  kind: string;
  id: string;
  ref: string;
  label: string;
}

interface NoteBacklink {
  id: string;
  slug: string;
  title: string;
  updated_at: string;
}

interface MarkReceipt {
  label: string;
  target: string;
  quoteId?: string;
  itemId?: string;
  sourceRef?: string;
  page?: number;
  quoteText?: string;
}

export interface NoteDevilEvent {
  slug: string;
  statement: string;
  linkedSourceIds: string[];
  projectId: string;
}

@Component({
  selector: 'lk-note-pane',
  standalone: true,
  imports: [FormsModule, SafeMarkdownComponent, NoteEditorComponent, NoteVersionsPanelComponent, OwnerBadgeComponent, FocusTrapDirective],
  template: `
    <div class="note-pane-root" [class.compact-mode]="compact()">
      @if (activeNote() || noteDeletedElsewhere()) {
        <header class="note-topbar">
          <div class="title-group">
            <input
              type="text"
              class="note-title-input"
              [ngModel]="editTitle()"
              name="noteTitleInput"
              placeholder="Untitled note"
              aria-label="Note title"
              (ngModelChange)="onTitleChange($event)"
              (focus)="onTitleFocus()"
              (blur)="onTitleBlur()"
              (keydown)="onEditorKeydown($event)"
            />
            @if (activeNote()?.['owner'] === 'agent') {
              <lk-owner-badge
                owner="agent"
                [originActor]="activeNote()?.['origin_actor'] ? String(activeNote()?.['origin_actor']) : 'agent'"
                [originModel]="activeNote()?.['origin_model'] ? String(activeNote()?.['origin_model']) : null"
              />
              <button
                type="button"
                class="ghost sm"
                [disabled]="noteDeletedElsewhere() || approvingNote()"
                (click)="approveActiveNote()"
                title="Promote this AI-drafted note to human-owned so agents cannot overwrite it"
              >
                {{ approvingNote() ? 'Approving…' : 'Approve ✓' }}
              </button>
            }
            <label
              class="evidence-toggle"
              [class.active]="includeInEvidence()"
              [class.disabled]="noteDeletedElsewhere() || saveConflict() || togglingEvidence()"
              title="Allow agents to use and cite this note as evidence (off by default)"
            >
              <input
                type="checkbox"
                [checked]="includeInEvidence()"
                [disabled]="noteDeletedElsewhere() || saveConflict() || togglingEvidence()"
                (change)="toggleIncludeInEvidence($event)"
              />
              <span>Include in evidence</span>
            </label>
            <span
              class="autosave-pill"
              [attr.data-state]="
                saveConflict() || noteDeletedElsewhere()
                  ? 'conflict'
                  : saveError()
                    ? 'error'
                    : saving()
                      ? 'saving'
                      : dirty()
                        ? 'pending'
                        : 'saved'
              "
            >
              @if (noteDeletedElsewhere()) {
                Deleted elsewhere
              } @else if (saveConflict()) {
                Conflict
              } @else if (saveError()) {
                Save failed
                <button type="button" class="retry-btn" (click)="saveNow({ silent: false })">Retry</button>
              } @else if (saving() || dirty()) {
                Saving…
              } @else {
                Saved
              }
            </span>
          </div>

          <div class="topbar-actions">
            @if (folders().length > 0 && activeNote(); as note) {
              <select
                class="note-project-select"
                aria-label="Move note to folder"
                title="Move note to a folder"
                [value]="String(note['folder_id'] || '')"
                (change)="assignNoteFolder($any($event.target).value)"
              >
                <option value="" [selected]="String(note['folder_id'] || '') === ''">📁 No folder</option>
                @for (f of folders(); track f.id) {
                  <option
                    [value]="f.id"
                    [selected]="String(note['folder_id'] || '') === f.id"
                  >
                    📁 {{ f.path }}
                  </option>
                }
              </select>
            }

            @if (projects().length > 0 && activeNote(); as note) {
              <select
                class="note-project-select"
                aria-label="Assign note to synthesis project"
                title="Assign note to a synthesis project"
                [value]="String(note['project_id'] || '')"
                (change)="assignNoteProject($any($event.target).value)"
              >
                <option value="" [selected]="String(note['project_id'] || '') === ''">Standalone note</option>
                @for (pr of projects(); track pr['id']) {
                  <option
                    [value]="String(pr['id'])"
                    [selected]="String(note['project_id'] || '') === String(pr['id'] || '')"
                  >
                    {{ pr['title'] }}
                  </option>
                }
              </select>
            }

            <div class="seg" role="group" aria-label="Editor view mode">
              <button type="button" [class.active]="editorView() === 'live'" (click)="editorView.set('live')">Live</button>
              <button type="button" [class.active]="editorView() === 'split'" (click)="editorView.set('split')">Split</button>
              <button type="button" [class.active]="editorView() === 'source'" (click)="editorView.set('source')">Source</button>
              <button type="button" [class.active]="editorView() === 'preview'" (click)="editorView.set('preview')">Preview</button>
            </div>

            <div class="ver-pop-wrap">
              <button
                type="button"
                class="sm"
                [disabled]="noteDeletedElsewhere()"
                (click)="toggleSaveVersion($event)"
                [attr.aria-expanded]="saveVersionOpen()"
                title="Save an explicit named version of this note"
              >
                Save version
              </button>

              @if (saveVersionOpen()) {
                <form
                  class="ver-popover"
                  lkFocusTrap
                  [trapEscape]="true"
                  (escapeClose)="closeSaveVersion()"
                  (ngSubmit)="submitSaveVersion()"
                  (click)="$event.stopPropagation()"
                >
                  <div class="ver-pop-head">
                    <strong>Save Named Version</strong>
                    <button type="button" class="ghost sm" (click)="closeSaveVersion()" aria-label="Close">✕</button>
                  </div>
                  <input
                    type="text"
                    [(ngModel)]="newVersionName"
                    name="newVerName"
                    placeholder="Version name (e.g. Before advisor feedback)…"
                    required
                    data-autofocus
                  />
                  <textarea
                    [(ngModel)]="newVersionDesc"
                    name="newVerDesc"
                    rows="2"
                    placeholder="Short description of what changed (optional)…"
                  ></textarea>
                  <div class="row between">
                    <span class="muted ver-pop-hint">Explicit snapshot</span>
                    <button
                      type="submit"
                      class="primary sm"
                      [disabled]="(!newVersionName.trim() && !newVersionDesc.trim()) || savingVersion()"
                    >
                      {{ savingVersion() ? 'Saving…' : 'Save version' }}
                    </button>
                  </div>
                </form>
              }
            </div>

            <button
              type="button"
              class="sm"
              [disabled]="noteDeletedElsewhere()"
              (click)="openVersionsPanel()"
              title="Browse saved versions and view diffs"
            >
              Versions ({{ activeVersionCount() }})
            </button>

            <button
              type="button"
              class="sm"
              [disabled]="pointChecking() || !ws.online() || noteDeletedElsewhere()"
              (click)="runPointCheck()"
              [title]="ws.online() ? 'Check statements in this note against your library' : 'Agent offline'"
            >
              {{ pointChecking() ? 'Checking…' : 'Point-check' }}
            </button>

            <div class="overflow-wrap">
              <button
                type="button"
                class="ghost sm overflow-btn"
                (click)="toggleOverflow($event)"
                [attr.aria-expanded]="overflowOpen()"
                aria-label="More note actions"
                title="More actions"
              >
                ⋯
              </button>

              @if (overflowOpen()) {
                <div
                  class="overflow-menu"
                  role="menu"
                  lkFocusTrap
                  [trapEscape]="true"
                  (escapeClose)="closeOverflow()"
                  (click)="$event.stopPropagation()"
                >
                  <button type="button" class="menu-item" role="menuitem" (click)="copyNoteMarkdown()">
                    Export · Copy Markdown
                  </button>
                  <a
                    class="menu-item"
                    role="menuitem"
                    [href]="noteExportUrl()"
                    [attr.download]="noteSlug() + '.md'"
                    (click)="closeOverflow()"
                  >
                    Export · Download .md
                  </a>
                  <div class="menu-sep"></div>
                  @if (!confirmDeleteNote()) {
                    <button type="button" class="menu-item danger-item" role="menuitem" (click)="confirmDeleteNote.set(true)">
                      Delete note…
                    </button>
                  } @else {
                    <div class="confirm-box">
                      <span class="muted confirm-text">Delete this note?</span>
                      <div class="row between">
                        <button type="button" class="ghost sm" (click)="confirmDeleteNote.set(false)">Cancel</button>
                        <button type="button" class="danger sm" [disabled]="deletingNote()" (click)="deleteActiveNote()">
                          {{ deletingNote() ? 'Deleting…' : 'Confirm' }}
                        </button>
                      </div>
                    </div>
                  }
                </div>
              }
            </div>
          </div>
        </header>

        @if (noteDeletedElsewhere()) {
          <div class="note-status-banner deleted-banner" role="alert">
            <div class="banner-text">
              <strong>This note was deleted elsewhere.</strong>
              <span>Your local text is still preserved here — restore it to save again or close it.</span>
            </div>
            <div class="banner-actions">
              <button type="button" class="primary sm" [disabled]="saving()" (click)="restoreDeletedNote()">
                Restore it
              </button>
              <button type="button" class="ghost sm" (click)="closeDeletedNote()">Close</button>
            </div>
          </div>
        } @else if (saveConflict()) {
          <div class="note-status-banner conflict-banner" role="alert">
            <div class="banner-text">
              <strong>This note was modified in another window.</strong>
              <span>Choose whether to keep your version, load the newer server version, or keep both.</span>
            </div>
            <div class="banner-actions">
              <button type="button" class="primary sm" [disabled]="resolvingConflict()" (click)="resolveConflictKeepMine()">
                Keep mine
              </button>
              <button type="button" class="sm" [disabled]="resolvingConflict()" (click)="resolveConflictUseTheirs()">
                Use theirs
              </button>
              <button type="button" class="sm" [disabled]="resolvingConflict()" (click)="resolveConflictKeepBoth()">
                Keep both
              </button>
            </div>
          </div>
        }

        @if (outgoingLinks().length > 0 || backlinks().length > 0) {
          <div class="linked-strip" aria-label="Note references and backlinks">
            @if (outgoingLinks().length > 0) {
              <span class="linked-label">References</span>
              <div class="linked-chips">
                @for (lnk of outgoingLinks(); track lnk.target) {
                  <button
                    type="button"
                    class="paper-chip ref-link-chip"
                    (click)="citeModal.openTarget(lnk.target)"
                    [title]="lnk.kind + ': ' + lnk.label"
                  >
                    <span class="chip-kind-dot" [attr.data-kind]="lnk.kind"></span>
                    <span class="paper-chip-title">{{ lnk.label }}</span>
                  </button>
                }
              </div>
            }
            @if (backlinks().length > 0) {
              <span class="linked-label backlinks-lbl">Backlinks</span>
              <div class="linked-chips">
                @for (bl of backlinks(); track bl.id) {
                  <button
                    type="button"
                    class="paper-chip ref-link-chip"
                    (click)="citeModal.openNote(bl.slug)"
                    [title]="'Referenced by note: ' + bl.title"
                  >
                    <span class="chip-kind-dot" data-kind="note"></span>
                    <span class="paper-chip-title">{{ bl.title }}</span>
                  </button>
                }
              </div>
            }
          </div>
        }

        <div class="canvas-scroll">
          <div
            class="editor-stage"
            [class.split-mode]="editorView() === 'split'"
            [class.preview-mode]="editorView() === 'preview'"
          >
            <div class="pane edit-pane" [class.pane-hidden]="editorView() === 'preview'">
              <lk-note-editor
                [docKey]="noteSlug()"
                [value]="editBody()"
                [mode]="resolveEditorMode(editorView())"
                (valueChange)="onBodyChange($event)"
                (blurSave)="flushAutoSave()"
                (manualSave)="saveNow({ silent: false })"
              />
            </div>

            @if (editorView() === 'preview' || editorView() === 'split') {
              <div class="pane preview-pane">
                <article class="preview-reading prose">
                  @if (editBody().trim()) {
                    <lk-safe-markdown [markdown]="editBody()" [drawings]="true" />
                  } @else if (editorView() === 'split') {
                    <p class="muted">Nothing written yet. Start typing in the Markdown source pane.</p>
                  } @else {
                    <p class="muted">Nothing written yet. Switch to Live or Source to start drafting.</p>
                  }
                </article>
              </div>
            }
          </div>

          @if (activeMarks().length > 0) {
            <section class="marks-panel" [class.marks-collapsed]="marksCollapsed()" aria-label="Point-check marks">
              <div class="marks-head">
                <div class="marks-head-left">
                  <button
                    type="button"
                    class="ghost sm marks-toggle-btn"
                    [attr.aria-expanded]="!marksCollapsed()"
                    (click)="marksCollapsed.set(!marksCollapsed())"
                    [title]="marksCollapsed() ? 'Expand point-check marks' : 'Collapse point-check marks'"
                  >
                    {{ marksCollapsed() ? '▸' : '▾' }}
                  </button>
                  <div>
                    <h2>Point-Check Marks</h2>
                    @if (!marksCollapsed()) {
                      <p class="muted marks-sub">
                        Statements evaluated against your workspace library. Your note text is never modified.
                      </p>
                    }
                  </div>
                </div>
                <div class="marks-summary">
                  @for (s of markCounts(); track s.status) {
                    <span class="mark-badge" [attr.data-status]="s.status">
                      {{ formatMarkLabel(s.status) }} · {{ s.count }}
                    </span>
                  }
                </div>
              </div>

              @if (!marksCollapsed()) {
                <div class="marks-list">
                @for (mk of activeMarks(); track $index) {
                  <article class="mark-card">
                    <div class="mark-card-top">
                      <span class="mark-badge" [attr.data-status]="markStatus(mk)">
                        {{ formatMarkLabel(markStatus(mk)) }}
                      </span>
                      <div class="mark-statement prose">{{ mk['text'] }}</div>
                    </div>

                    @if (mk['why']) {
                      <p class="mark-why">{{ mk['why'] }}</p>
                    }

                    @if (markReceipts(mk).length > 0) {
                      <div class="receipts-row">
                        <span class="muted receipts-label">Receipts:</span>
                        @for (r of markReceipts(mk); track $index) {
                          <button
                            type="button"
                            class="receipt-chip mono"
                            (click)="openReceipt(r)"
                            [title]="r.quoteText || 'Inspect ' + r.target"
                          >
                            {{ r.label }}
                          </button>
                        }
                      </div>
                    }

                    <div class="mark-actions">
                      @if (isClaimExtractable(markStatus(mk))) {
                        <button type="button" class="ghost sm" (click)="openExtractForm($index, mk)">
                          Extract claim…
                        </button>
                      }
                      @if (markStatus(mk) === 'not_found') {
                        <button type="button" class="ghost sm" (click)="openQuestionForm($index, mk)">
                          Propose question
                        </button>
                      }
                      @if (markStatus(mk) === 'contradicted') {
                        <button type="button" class="ghost sm" (click)="openDevilsAdvocate(mk)">
                          Devil's advocate →
                        </button>
                      }
                      @if (createdFromMark()[$index]; as createdId) {
                        <button type="button" class="created-pill mono" (click)="citeModal.openItem(createdId)">
                          Saved {{ createdId }} ✓
                        </button>
                      }
                    </div>

                    @if (activeMarkForm()?.index === $index && activeMarkForm()?.mode === 'claim') {
                      <form
                        class="mark-mini-form"
                        lkFocusTrap
                        [trapEscape]="true"
                        (escapeClose)="closeMarkForm()"
                        (ngSubmit)="submitExtractedClaim($index, mk)"
                      >
                        <div class="mini-head">
                          <strong>Extract human-owned claim (✓)</strong>
                          <button type="button" class="ghost sm" (click)="closeMarkForm()">Cancel</button>
                        </div>
                        <div class="muted mini-evidence-note">{{ markEvidenceSummary(mk) }}</div>
                        <textarea
                          [(ngModel)]="markFormStatement"
                          name="claimStmt"
                          rows="2"
                          placeholder="Claim statement…"
                          required
                          data-autofocus
                        ></textarea>
                        <div class="row between">
                          <input
                            type="text"
                            [(ngModel)]="markFormContext"
                            name="claimCtx"
                            placeholder="Scope or origin context (optional)"
                            class="grow"
                          />
                          <button type="submit" class="primary sm" [disabled]="!markFormStatement.trim() || markFormBusy()">
                            {{ markFormBusy() ? 'Saving…' : 'Create claim ✓' }}
                          </button>
                        </div>
                      </form>
                    }

                    @if (activeMarkForm()?.index === $index && activeMarkForm()?.mode === 'question') {
                      <form
                        class="mark-mini-form"
                        lkFocusTrap
                        [trapEscape]="true"
                        (escapeClose)="closeMarkForm()"
                        (ngSubmit)="submitProposedQuestion($index)"
                      >
                        <div class="mini-head">
                          <strong>Propose research question (rq-)</strong>
                          <button type="button" class="ghost sm" (click)="closeMarkForm()">Cancel</button>
                        </div>
                        <textarea
                          [(ngModel)]="markFormStatement"
                          name="rqStmt"
                          rows="2"
                          placeholder="Research question…"
                          required
                          data-autofocus
                        ></textarea>
                        <div class="row between">
                          <input
                            type="text"
                            [(ngModel)]="markFormContext"
                            name="rqCtx"
                            placeholder="Expected answer or note context (optional)"
                            class="grow"
                          />
                          <button type="submit" class="primary sm" [disabled]="!markFormStatement.trim() || markFormBusy()">
                            {{ markFormBusy() ? 'Creating…' : 'Create question' }}
                          </button>
                        </div>
                      </form>
                    }
                  </article>
                }
                </div>
              }
            </section>
          }
        </div>
      } @else {
        <div class="empty-canvas">
          <div class="empty-editorial">
            @if (notesLoadError()) {
              <h1>Could not load notes</h1>
              <p class="prose muted">{{ notesLoadError() }}</p>
              <button type="button" class="primary" (click)="retryLoadNotes.emit()">Retry</button>
            } @else if (missingNoteSlug()) {
              <h1>Note not found</h1>
              <p class="prose muted">
                The note <code class="mono">{{ missingNoteSlug() }}</code> no longer exists or could not be found.
              </p>
              <div class="row empty-actions">
                @if (notes().length > 0) {
                  <button type="button" class="primary" (click)="openAvailableNote.emit()">Open notes</button>
                }
                <button type="button" (click)="creatingNote.set(true)">+ Create a new note</button>
              </div>
              @if (creatingNote()) {
                <form
                  class="empty-create-form"
                  lkFocusTrap
                  [trapEscape]="true"
                  (escapeClose)="creatingNote.set(false)"
                  (ngSubmit)="createFirstNote()"
                >
                  <input
                    type="text"
                    [(ngModel)]="firstNoteTitle"
                    name="firstNoteTitle"
                    placeholder="Give your note a title…"
                    class="grow"
                    data-autofocus
                  />
                  <button type="submit" class="primary" [disabled]="!firstNoteTitle.trim() || creatingBusy()">
                    {{ creatingBusy() ? 'Creating…' : 'Create' }}
                  </button>
                </form>
              }
            } @else if (activeProjectId() && notes().length > 0) {
              <h1>No notes in this project yet</h1>
              <p class="prose muted">
                Create a note in this project, or switch back to all workspace notes.
              </p>
              @if (!creatingNote()) {
                <div class="row empty-actions">
                  <button type="button" class="primary" (click)="creatingNote.set(true)">
                    + Create note in project
                  </button>
                  <button type="button" (click)="showAllNotes.emit()">Show all notes</button>
                </div>
              } @else {
                <form
                  class="empty-create-form"
                  lkFocusTrap
                  [trapEscape]="true"
                  (escapeClose)="creatingNote.set(false)"
                  (ngSubmit)="createFirstNote()"
                >
                  <input
                    type="text"
                    [(ngModel)]="firstNoteTitle"
                    name="firstNoteTitle"
                    placeholder="Give your note a title…"
                    class="grow"
                    data-autofocus
                  />
                  <button type="submit" class="primary" [disabled]="!firstNoteTitle.trim() || creatingBusy()">
                    {{ creatingBusy() ? 'Creating…' : 'Create' }}
                  </button>
                </form>
              }
            } @else {
              <h1>Your research notes</h1>
              <p class="prose muted">
                Write Markdown thought files, connect sources with <code class="mono">[[slug]]</code> wikilinks,
                point-check claims against your library, and spar directly beside your notes in Synth. Personal
                notes are always yours — never treated as evidence.
              </p>
              @if (!creatingNote()) {
                <button type="button" class="primary" (click)="creatingNote.set(true)">
                  + Create your first note
                </button>
              } @else {
                <form
                  class="empty-create-form"
                  lkFocusTrap
                  [trapEscape]="true"
                  (escapeClose)="creatingNote.set(false)"
                  (ngSubmit)="createFirstNote()"
                >
                  <input
                    type="text"
                    [(ngModel)]="firstNoteTitle"
                    name="firstNoteTitle"
                    placeholder="Give your note a title…"
                    class="grow"
                    data-autofocus
                  />
                  <button type="submit" class="primary" [disabled]="!firstNoteTitle.trim() || creatingBusy()">
                    {{ creatingBusy() ? 'Creating…' : 'Create' }}
                  </button>
                </form>
              }
            }
          </div>
        </div>
      }
    </div>

    @if (versionsOpen() && noteSlug()) {
      <lk-note-versions-panel
        [noteSlug]="noteSlug()"
        [noteTitle]="editTitle()"
        [currentBody]="editBody()"
        (closed)="versionsOpen.set(false)"
        (versionsChanged)="activeVersionCountOverride.set($event)"
        (restored)="onVersionRestored($event)"
      />
    }
  `,
  styles: [`
    :host { display: flex; flex-direction: column; height: 100%; min-width: 0; min-height: 0; }
    .note-pane-root {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
      background: var(--bg);
    }
    .note-topbar {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.65rem;
      padding: 0.55rem 1.05rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      flex-wrap: wrap;
    }
    .compact-mode .note-topbar { padding: 0.45rem 0.75rem; gap: 0.45rem; }
    .title-group {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.45rem;
      flex: 1 1 22rem;
      min-width: min(100%, 16rem);
    }
    .note-title-input {
      flex: 1 1 16rem;
      min-width: 16rem;
      border: 1px solid transparent;
      background: transparent;
      font-family: var(--font-read);
      font-size: 1.15rem;
      font-weight: 650;
      letter-spacing: -0.015em;
      padding: 0.18rem 0.4rem;
      min-height: 30px;
    }
    .compact-mode .title-group { flex: 1 1 12rem; min-width: min(100%, 10rem); }
    .compact-mode .note-title-input { font-size: 1.02rem; flex: 1 1 8rem; min-width: 8rem; }
    .note-title-input:hover { border-color: var(--border); background: var(--bg); }
    .note-title-input:focus { border-color: var(--accent); background: var(--surface); }
    .evidence-toggle {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      gap: 0.32rem;
      font-size: 0.74rem;
      color: var(--muted);
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 0.14rem 0.52rem;
      white-space: nowrap;
      cursor: pointer;
      user-select: none;
    }
    .evidence-toggle:hover:not(.disabled) { border-color: var(--border-strong); color: var(--text); }
    .evidence-toggle.active {
      color: var(--accent);
      background: var(--accent-soft);
      border-color: var(--accent);
    }
    .evidence-toggle.disabled { opacity: 0.55; cursor: default; }
    .evidence-toggle input { margin: 0; accent-color: var(--accent); cursor: inherit; }
    .autosave-pill {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      font-size: 0.72rem;
      color: var(--muted);
      padding: 0.12rem 0.42rem;
      border-radius: 999px;
      white-space: nowrap;
    }
    .autosave-pill[data-state='saved'] { color: var(--ok-fg); }
    .autosave-pill[data-state='error'] { background: var(--danger-bg); color: var(--danger-fg); }
    .autosave-pill[data-state='conflict'] { background: var(--warn-bg); color: var(--warn-fg); }
    .retry-btn { min-height: 0; padding: 0.05rem 0.35rem; font-size: 0.7rem; border-radius: 4px; }
    .note-status-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      flex-wrap: wrap;
      padding: 0.55rem 1.05rem;
      border-bottom: 1px solid var(--border);
      font-size: 0.82rem;
    }
    .conflict-banner { background: var(--warn-bg); color: var(--warn-fg); }
    .deleted-banner { background: var(--danger-bg); color: var(--danger-fg); }
    .banner-text { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.4rem; }
    .banner-actions { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; }
    .note-project-select {
      min-height: 27px;
      font-size: 0.76rem;
      max-width: 155px;
      padding: 0.1rem 0.4rem;
    }
    .topbar-actions {
      display: flex;
      align-items: center;
      gap: 0.4rem;
      flex-wrap: wrap;
    }
    .ver-pop-wrap { position: relative; }
    .ver-popover {
      position: absolute;
      right: 0;
      top: calc(100% + 6px);
      width: min(300px, calc(100vw - 2rem));
      padding: 0.75rem;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      z-index: 65;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .compact-mode .ver-pop-wrap { position: static; }
    .compact-mode .ver-popover {
      right: 0.75rem;
      left: auto;
      top: calc(100% + 4px);
      width: min(300px, calc(100% - 1.5rem));
    }
    @media (max-width: 1100px) {
      .ver-pop-wrap { position: static; }
      .ver-popover {
        right: 0.75rem;
        left: auto;
        top: calc(100% + 4px);
        width: min(300px, calc(100% - 1.5rem));
      }
    }
    .ver-pop-head { display: flex; align-items: center; justify-content: space-between; font-size: 0.85rem; }
    .ver-pop-hint { font-size: 0.74rem; }
    .overflow-wrap { position: relative; }
    .compact-mode .overflow-wrap { position: static; }
    .overflow-btn { min-width: 28px; padding: 0 0.4rem; font-size: 1rem; }
    .overflow-menu {
      position: absolute;
      right: 0;
      top: calc(100% + 4px);
      min-width: 196px;
      padding: 4px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      z-index: 60;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .compact-mode .overflow-menu {
      right: 0.75rem;
      left: auto;
      top: calc(100% + 4px);
    }
    @media (max-width: 1100px) {
      .overflow-wrap { position: static; }
      .overflow-menu {
        right: 0.75rem;
        left: auto;
        top: calc(100% + 4px);
      }
    }
    .menu-item {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      width: 100%;
      min-height: 30px;
      padding: 0.3rem 0.65rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--text);
      font-size: 0.84rem;
      font-weight: 450;
      text-decoration: none;
      cursor: pointer;
    }
    .menu-item:hover:not(:disabled) { background: var(--hover); text-decoration: none; }
    .danger-item { color: var(--danger-fg); }
    .danger-item:hover:not(:disabled) { background: var(--danger-bg); color: var(--danger-fg); }
    .menu-sep { height: 1px; background: var(--border); margin: 3px 4px; }
    .confirm-box { padding: 0.45rem 0.55rem; display: flex; flex-direction: column; gap: 0.4rem; }
    .confirm-text { font-size: 0.8rem; }

    .linked-strip {
      display: flex;
      align-items: center;
      gap: 0.55rem;
      padding: 0.38rem 1.05rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      flex-wrap: wrap;
    }
    .linked-label {
      font-size: 0.72rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
    }
    .backlinks-lbl { margin-left: 0.4rem; }
    .linked-chips { display: flex; flex-wrap: wrap; gap: 0.32rem; }
    .paper-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      padding: 0.1rem 0.5rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 0.76rem;
      max-width: 240px;
      min-height: 24px;
      cursor: pointer;
    }
    .paper-chip:hover { border-color: var(--accent); color: var(--accent); }
    .paper-chip-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .chip-kind-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); flex: 0 0 auto; }
    .chip-kind-dot[data-kind='source'] { background: var(--accent); }
    .chip-kind-dot[data-kind='note'] { background: var(--ok-fg); }
    .chip-kind-dot[data-kind='item'], .chip-kind-dot[data-kind='quote'] { background: var(--stale-fg); }
    .chip-kind-dot[data-kind='collection'], .chip-kind-dot[data-kind='review'], .chip-kind-dot[data-kind='viz'], .chip-kind-dot[data-kind='map'], .chip-kind-dot[data-kind='compare'] { background: var(--warn-fg); }

    .canvas-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
    }
    .editor-stage {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      min-height: 360px;
      width: 100%;
    }
    .editor-stage.preview-mode,
    .editor-stage.split-mode {
      flex: 1 0 auto;
    }
    .editor-stage.split-mode {
      display: grid;
      grid-template-columns: 1fr 1fr;
      align-items: stretch;
    }
    .pane { display: flex; flex-direction: column; min-width: 0; min-height: 0; width: 100%; }
    .pane.pane-hidden { display: none; }
    .edit-pane { background: var(--surface); flex: 1 1 auto; }
    .split-mode .edit-pane { border-right: 1px solid var(--border); }
    .preview-pane { background: var(--bg); flex: 1 1 auto; padding: 1.25rem 1.75rem 2.25rem; }
    .split-mode .preview-pane { padding: 1.15rem 1.45rem 1.75rem; }
    .preview-reading { width: 100%; max-width: none; margin: 0; }

    .marks-panel {
      flex: 0 0 auto;
      border-top: 1px solid var(--border);
      background: var(--bg);
      padding: 1.2rem 1.6rem 2.2rem;
    }
    .marks-panel.marks-collapsed {
      padding: 0.6rem 1.6rem;
    }
    .marks-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.85rem;
      flex-wrap: wrap;
      margin-bottom: 0.85rem;
      max-width: 900px;
    }
    .marks-collapsed .marks-head { margin-bottom: 0; align-items: center; }
    .marks-head-left { display: flex; align-items: flex-start; gap: 0.45rem; }
    .marks-collapsed .marks-head-left { align-items: center; }
    .marks-toggle-btn { min-width: 24px; min-height: 24px; padding: 0 0.25rem; font-size: 0.85rem; }
    .mini-evidence-note { font-size: 0.76rem; }
    .empty-actions { gap: 0.5rem; flex-wrap: wrap; justify-content: center; }
    .marks-sub { margin: 0.15rem 0 0; font-size: 0.82rem; }
    .marks-summary { display: flex; flex-wrap: wrap; gap: 0.35rem; }
    .marks-list { display: flex; flex-direction: column; gap: 0.7rem; max-width: 900px; }
    .mark-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 0.85rem 1rem;
      box-shadow: var(--shadow-sm);
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .mark-card-top { display: flex; align-items: flex-start; gap: 0.6rem; }
    .mark-statement { font-size: 0.94rem; line-height: 1.5; color: var(--text); }
    .mark-badge {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      padding: 0.1rem 0.48rem;
      border-radius: 999px;
      font-size: 0.72rem;
      font-weight: 600;
      text-transform: capitalize;
      background: var(--surface-2);
      color: var(--muted);
      border: 1px solid var(--border);
    }
    .mark-badge[data-status='supported'] { background: var(--ok-bg); color: var(--ok-fg); border-color: transparent; }
    .mark-badge[data-status='implied'] { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .mark-badge[data-status='partly'] { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; }
    .mark-badge[data-status='not_found'] { background: var(--surface-2); color: var(--muted); border-color: var(--border); }
    .mark-badge[data-status='contradicted'] { background: var(--danger-bg); color: var(--danger-fg); border-color: transparent; }
    .mark-badge[data-status='stale'] { background: var(--stale-bg); color: var(--stale-fg); border-color: transparent; }
    .mark-why { margin: 0; font-size: 0.85rem; color: var(--muted); line-height: 1.5; }
    .receipts-row { display: flex; align-items: center; flex-wrap: wrap; gap: 0.35rem; }
    .receipts-label { font-size: 0.75rem; }
    .receipt-chip {
      min-height: 22px;
      padding: 0.08rem 0.46rem;
      border-radius: 999px;
      font-size: 0.74rem;
      background: var(--accent-soft);
      color: var(--accent);
      border: 1px solid var(--border);
    }
    .receipt-chip:hover { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
    .mark-actions { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; padding-top: 0.1rem; }
    .created-pill {
      min-height: 24px;
      padding: 0.1rem 0.48rem;
      border-radius: 999px;
      font-size: 0.74rem;
      background: var(--ok-bg);
      color: var(--ok-fg);
      border: 1px solid transparent;
    }
    .mark-mini-form {
      margin-top: 0.2rem;
      padding: 0.7rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .mini-head { display: flex; align-items: center; justify-content: space-between; font-size: 0.84rem; }

    .empty-canvas {
      flex: 1 1 auto;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 2rem;
    }
    .empty-editorial {
      max-width: 460px;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.75rem;
    }
    .empty-editorial h1 { font-family: var(--font-read); font-size: 1.55rem; margin: 0; }
    .empty-create-form { display: flex; gap: 0.5rem; width: 100%; margin-top: 0.35rem; }
  `],
})
export class NotePaneComponent implements OnDestroy {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly unsaved = inject(UnsavedNotesService);
  readonly ws = inject(WorkspaceStateService);
  readonly citeModal = inject(CiteModalService);
  private readonly el = inject(ElementRef<HTMLElement>);

  readonly noteSlug = input<string>('');
  readonly notes = input<Record<string, unknown>[]>([]);
  readonly folders = input<NoteFolderNode[]>([]);
  readonly projects = input<Record<string, unknown>[]>([]);
  readonly activeProjectId = input<string>('');
  readonly compact = input<boolean>(false);
  readonly notesLoadError = input<string>('');
  readonly missingNoteSlug = input<string>('');

  readonly devilAdvocate = output<NoteDevilEvent>();
  readonly noteSaving = output<boolean>();
  readonly noteSaved = output<Record<string, unknown> | undefined>();
  readonly noteDeleted = output<string>();
  readonly noteCreated = output<{ slug: string; title: string }>();
  readonly noteCopyCreated = output<Record<string, unknown>>();
  readonly noteClosed = output<void>();
  readonly retryLoadNotes = output<void>();
  readonly showAllNotes = output<void>();
  readonly openAvailableNote = output<void>();

  readonly String = String;
  readonly resolveEditorMode = resolveNoteEditorMode;
  readonly editorView = signal<EditorView>('live');
  readonly linkedSources = signal<Record<string, unknown>[]>([]);
  readonly outgoingLinks = signal<OutgoingNoteLink[]>([]);
  readonly backlinks = signal<NoteBacklink[]>([]);

  readonly editTitle = signal('');
  readonly editBody = signal('');
  readonly dirty = signal(false);
  readonly saving = signal(false);
  readonly saveError = signal(false);
  readonly saveErrorMessage = signal('');
  readonly saveConflict = signal(false);
  readonly resolvingConflict = signal(false);
  readonly noteDeletedElsewhere = signal(false);
  readonly marksCollapsed = signal(false);
  readonly pointChecking = signal(false);
  readonly overflowOpen = signal(false);
  readonly confirmDeleteNote = signal(false);
  readonly deletingNote = signal(false);

  readonly creatingNote = signal(false);
  readonly creatingBusy = signal(false);
  firstNoteTitle = '';

  readonly saveVersionOpen = signal(false);
  readonly savingVersion = signal(false);
  readonly versionsOpen = signal(false);
  readonly activeVersionCountOverride = signal<number | null>(null);
  readonly includeInEvidenceOverride = signal<boolean | null>(null);
  readonly togglingEvidence = signal(false);
  newVersionName = '';
  newVersionDesc = '';

  readonly activeMarkForm = signal<{ index: number; mode: 'claim' | 'question' } | null>(null);
  markFormStatement = '';
  markFormContext = '';
  readonly markFormBusy = signal(false);
  readonly createdFromMark = signal<Record<number, string>>({});

  private autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private activeSavePromise: Promise<void> | null = null;
  private currentSaveJob: {
    slug: string;
    title: string;
    body: string;
    opts?: { silent?: boolean; force?: boolean; includeInEvidence?: boolean };
  } | null = null;
  private readonly deletingSlugs = new Set<string>();
  private readonly queuedSaves = new Map<
    string,
    { slug: string; title: string; body: string; opts?: { silent?: boolean; force?: boolean; includeInEvidence?: boolean } }
  >();
  private loadedSlug = '';
  private loadedBodyHash = '';
  private readonly slugHashes = new Map<string, string>();
  private titleFocused = false;
  private reloadSeq = 0;
  private lastKnownServerTitle = '';
  private lastKnownServerBody = '';
  private lastKnownIncludeInEvidence = false;
  private readonly supersededTitles = new Set<string>();
  private readonly supersededBodies = new Set<string>();

  readonly activeNote = computed<Record<string, unknown> | null>(() => {
    const slug = this.noteSlug();
    if (!slug) return null;
    return this.notes().find((n) => String(n['slug']) === slug) ?? null;
  });

  readonly activeVersionCount = computed<number>(() => {
    const override = this.activeVersionCountOverride();
    if (override !== null) return override;
    return Number(this.activeNote()?.['version_count'] ?? 0);
  });

  readonly includeInEvidence = computed<boolean>(() => {
    const override = this.includeInEvidenceOverride();
    if (override !== null) return override;
    return Boolean(this.activeNote()?.['include_in_evidence']);
  });

  readonly activeMarks = computed<Record<string, unknown>[]>(() => {
    const note = this.activeNote();
    return (note?.['marks'] as Record<string, unknown>[] | undefined) ?? [];
  });

  readonly markCounts = computed<Array<{ status: string; count: number }>>(() => {
    const order = ['supported', 'implied', 'partly', 'not_found', 'contradicted', 'stale'];
    const map = new Map<string, number>();
    for (const mk of this.activeMarks()) {
      const st = this.markStatus(mk);
      map.set(st, (map.get(st) ?? 0) + 1);
    }
    const out: Array<{ status: string; count: number }> = [];
    for (const st of order) {
      const c = map.get(st);
      if (c) out.push({ status: st, count: c });
    }
    for (const [st, c] of map.entries()) {
      if (!order.includes(st)) out.push({ status: st, count: c });
    }
    return out;
  });

  constructor() {
    effect(() => {
      const slug = this.noteSlug();
      const match = this.activeNote();
      if (!slug) {
        ++this.reloadSeq;
        if (this.autoSaveTimer) {
          clearTimeout(this.autoSaveTimer);
          this.autoSaveTimer = null;
        }
        const wasDirty = untracked(() => this.dirty());
        const wasDeleted = untracked(() => this.noteDeletedElsewhere());
        const wasConflict = untracked(() => this.saveConflict());
        if (wasDirty && this.loadedSlug && !this.deletingSlugs.has(this.loadedSlug) && !wasDeleted && !wasConflict) {
          const titleSnap = untracked(() => this.editTitle());
          const bodySnap = untracked(() => this.editBody());
          void this.saveSlug(this.loadedSlug, titleSnap, bodySnap, { silent: true });
        }
        this.dirty.set(false);
        this.saveError.set(false);
        this.saveErrorMessage.set('');
        this.saveConflict.set(false);
        this.noteDeletedElsewhere.set(false);
        this.includeInEvidenceOverride.set(null);
        this.loadedSlug = '';
        this.loadedBodyHash = '';
        this.lastKnownServerTitle = '';
        this.lastKnownServerBody = '';
        this.lastKnownIncludeInEvidence = false;
        this.supersededTitles.clear();
        this.supersededBodies.clear();
        this.editTitle.set('');
        this.editBody.set('');
        this.linkedSources.set([]);
        this.outgoingLinks.set([]);
        this.backlinks.set([]);
        return;
      }
      if (slug !== this.loadedSlug) {
        ++this.reloadSeq;
        if (this.autoSaveTimer) {
          clearTimeout(this.autoSaveTimer);
          this.autoSaveTimer = null;
        }
        const wasDirty = untracked(() => this.dirty());
        const wasDeleted = untracked(() => this.noteDeletedElsewhere());
        const wasConflict = untracked(() => this.saveConflict());
        if (wasDirty && this.loadedSlug && !this.deletingSlugs.has(this.loadedSlug) && !wasDeleted && !wasConflict) {
          const titleSnap = untracked(() => this.editTitle());
          const bodySnap = untracked(() => this.editBody());
          void this.saveSlug(this.loadedSlug, titleSnap, bodySnap, { silent: true });
        }
        this.activeVersionCountOverride.set(null);
        this.includeInEvidenceOverride.set(null);
        this.saveError.set(false);
        this.saveErrorMessage.set('');
        this.saveConflict.set(false);
        this.noteDeletedElsewhere.set(false);
        this.closeOverflow();
        this.saveVersionOpen.set(false);
        this.newVersionName = '';
        this.newVersionDesc = '';
        this.closeMarkForm();
        this.createdFromMark.set({});
        this.supersededTitles.clear();
        this.supersededBodies.clear();

        const inFlightDraft = this.unsaved.getInFlightDraft(slug);
        const pending = untracked(() => this.unsaved.get(slug));
        if (inFlightDraft) {
          const serverTitle = match ? String(match['title'] ?? slug) : inFlightDraft.title;
          const serverBody = match ? String(match['body_md'] ?? '') : '';
          const baseHash =
            inFlightDraft.baseHash || this.unsaved.getKnownHash(slug) || String(match?.['body_hash'] ?? '');
          this.lastKnownServerTitle = serverTitle;
          this.lastKnownServerBody = serverBody;
          this.loadedBodyHash = baseHash;
          this.slugHashes.set(slug, baseHash);
          this.editTitle.set(inFlightDraft.title);
          this.editBody.set(inFlightDraft.body_md);
          this.dirty.set(true);
          this.saving.set(true);
          this.loadedSlug = slug;
          void this.attachToInFlightSave(slug, inFlightDraft.title, inFlightDraft.body_md);
          if (match) void this.loadLinkedSources(slug);
        } else if (pending) {
          const serverTitle = match ? String(match['title'] ?? slug) : pending.title;
          const serverBody = match ? String(match['body_md'] ?? '') : '';
          const baseHash = pending.baseHash || String(match?.['body_hash'] ?? '');
          this.lastKnownServerTitle = serverTitle;
          this.lastKnownServerBody = serverBody;
          this.loadedBodyHash = baseHash;
          this.slugHashes.set(slug, baseHash);
          this.editTitle.set(pending.title);
          this.editBody.set(pending.body_md);
          this.dirty.set(true);
          this.loadedSlug = slug;
          if (pending.deletedElsewhere) {
            this.noteDeletedElsewhere.set(true);
          } else if (pending.conflict) {
            this.saveConflict.set(true);
          } else {
            this.saveError.set(true);
            this.saveErrorMessage.set(pending.error || 'Previous save failed');
            void this.unsaved.retrySlug(slug);
          }
          if (match) void this.loadLinkedSources(slug);
        } else if (match) {
          const nextTitle = String(match['title'] ?? slug);
          const nextBody = String(match['body_md'] ?? '');
          const nextHash = String(match['body_hash'] ?? '');
          this.lastKnownServerTitle = nextTitle;
          this.lastKnownServerBody = nextBody;
          this.lastKnownIncludeInEvidence = Boolean(match['include_in_evidence']);
          this.loadedBodyHash = nextHash;
          this.slugHashes.set(slug, nextHash);
          if (nextHash) this.unsaved.recordKnownHash(slug, nextHash);
          this.editTitle.set(nextTitle);
          this.editBody.set(nextBody);
          this.dirty.set(false);
          this.loadedSlug = slug;
          void this.loadLinkedSources(slug);
        } else {
          this.lastKnownServerTitle = '';
          this.lastKnownServerBody = '';
          this.loadedBodyHash = '';
          this.dirty.set(false);
          this.loadedSlug = '';
        }
      } else if (!match && this.loadedSlug === slug && !this.deletingSlugs.has(slug)) {
        if (this.autoSaveTimer) {
          clearTimeout(this.autoSaveTimer);
          this.autoSaveTimer = null;
        }
        this.noteDeletedElsewhere.set(true);
      } else if (match) {
        if (untracked(() => this.noteDeletedElsewhere())) {
          this.noteDeletedElsewhere.set(false);
        }
        if (!untracked(() => this.togglingEvidence())) {
          this.includeInEvidenceOverride.set(null);
          this.lastKnownIncludeInEvidence = Boolean(match['include_in_evidence']);
        }
        if (
          !untracked(() => this.dirty()) &&
          !untracked(() => this.saving()) &&
          !untracked(() => this.saveConflict()) &&
          !this.queuedSaves.has(slug) &&
          !this.unsaved.isSaving(slug)
        ) {
          const nextTitle = String(match['title'] ?? slug);
          const nextBody = String(match['body_md'] ?? '');
          const nextHash = String(match['body_hash'] ?? '');
          if (!this.titleFocused && nextTitle !== untracked(() => this.editTitle()) && !this.supersededTitles.has(nextTitle)) {
            this.editTitle.set(nextTitle);
            this.lastKnownServerTitle = nextTitle;
          }
          if (nextBody !== untracked(() => this.editBody()) && !this.supersededBodies.has(nextBody)) {
            this.editBody.set(nextBody);
            this.lastKnownServerBody = nextBody;
          }
          if (nextHash && !this.supersededBodies.has(nextBody)) {
            this.loadedBodyHash = nextHash;
            this.slugHashes.set(slug, nextHash);
            this.unsaved.recordKnownHash(slug, nextHash);
          }
        }
      }
    });

    effect(() => {
      const saved = this.unsaved.lastSavedNote();
      if (!saved) return;
      const slug = String(saved['slug'] ?? '');
      if (!slug) return;
      const newHash = String(saved['body_hash'] ?? '');
      if (newHash) this.slugHashes.set(slug, newHash);
      if (slug !== untracked(() => this.noteSlug())) return;
      const savedTitle = String(saved['title'] ?? slug);
      const savedBody = String(saved['body_md'] ?? '');
      if (newHash) this.loadedBodyHash = newHash;
      this.recordSuperseded(this.supersededTitles, this.lastKnownServerTitle, savedTitle);
      this.lastKnownServerTitle = savedTitle;
      this.recordSuperseded(this.supersededBodies, this.lastKnownServerBody, savedBody);
      this.lastKnownServerBody = savedBody;
      this.saveError.set(false);
      this.saveErrorMessage.set('');
      this.saveConflict.set(false);
      this.noteDeletedElsewhere.set(false);
      if (untracked(() => this.editBody()) === savedBody && !untracked(() => this.unsaved.has(slug))) {
        this.dirty.set(false);
      }
      this.noteSaved.emit(saved);
      void this.loadLinkedSources(slug);
    });
  }

  ngOnDestroy(): void {
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    if (
      this.dirty() &&
      this.loadedSlug &&
      !this.deletingSlugs.has(this.loadedSlug) &&
      !this.noteDeletedElsewhere() &&
      !this.saveConflict()
    ) {
      const titleSnap = this.editTitle();
      const bodySnap = this.editBody();
      void this.saveSlug(this.loadedSlug, titleSnap, bodySnap, { silent: true });
    }
  }

  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.dirty() && this.loadedSlug && !this.noteDeletedElsewhere() && !this.saveConflict()) {
      event.preventDefault();
      void this.saveSlug(this.loadedSlug, this.editTitle(), this.editBody(), { silent: true });
    }
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(ev: Event): void {
    if (this.overflowOpen() && !this.el.nativeElement.querySelector('.overflow-wrap')?.contains(ev.target as Node)) {
      this.closeOverflow();
    }
    if (this.saveVersionOpen() && !this.el.nativeElement.querySelector('.ver-pop-wrap')?.contains(ev.target as Node)) {
      this.closeSaveVersion();
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.overflowOpen()) this.closeOverflow();
    if (this.saveVersionOpen()) this.closeSaveVersion();
    if (this.activeMarkForm()) this.closeMarkForm();
  }

  async reloadFromServer(slugOverride?: string, opts?: { force?: boolean }): Promise<Record<string, unknown> | null> {
    const slug = slugOverride || this.noteSlug();
    if (!slug) return null;
    const seq = ++this.reloadSeq;
    try {
      const res = await this.api.client.GET('/api/notes/{ref}', { params: { path: { ref: slug } } });
      if (seq !== this.reloadSeq) return null;
      if (this.noteSlug() !== slug) return null;
      if (!opts?.force && (this.dirty() || this.saving() || this.saveConflict() || this.queuedSaves.has(slug) || this.unsaved.isSaving(slug))) {
        return null;
      }
      if (res.error) {
        if (res.response.status === 404) {
          this.noteDeletedElsewhere.set(true);
        }
        return null;
      }
      if (res.data) {
        const note = res.data as Record<string, unknown>;
        const nextTitle = String(note['title'] ?? slug);
        const nextBody = String(note['body_md'] ?? '');
        const nextHash = String(note['body_hash'] ?? '');
        if (opts?.force || this.loadedSlug !== slug) {
          this.supersededTitles.clear();
          this.supersededBodies.clear();
          this.lastKnownServerTitle = nextTitle;
          this.lastKnownServerBody = nextBody;
          this.loadedBodyHash = nextHash;
          this.slugHashes.set(slug, nextHash);
          this.editTitle.set(nextTitle);
          this.editBody.set(nextBody);
          this.loadedSlug = slug;
        } else {
          if (!this.titleFocused && !this.supersededTitles.has(nextTitle)) {
            this.editTitle.set(nextTitle);
            this.lastKnownServerTitle = nextTitle;
          }
          if (!this.supersededBodies.has(nextBody)) {
            this.editBody.set(nextBody);
            this.lastKnownServerBody = nextBody;
          }
          if (nextHash) {
            this.loadedBodyHash = nextHash;
            this.slugHashes.set(slug, nextHash);
            this.unsaved.recordKnownHash(slug, nextHash);
          }
        }
        this.dirty.set(false);
        this.saveConflict.set(false);
        this.saveError.set(false);
        this.saveErrorMessage.set('');
        this.noteDeletedElsewhere.set(false);
        this.includeInEvidenceOverride.set(null);
        this.lastKnownIncludeInEvidence = Boolean(note['include_in_evidence']);
        void this.loadLinkedSources(slug);
        return note;
      }
      return null;
    } catch {
      return null;
    }
  }

  async loadLinkedSources(slug: string): Promise<void> {
    if (!slug) {
      this.linkedSources.set([]);
      this.outgoingLinks.set([]);
      this.backlinks.set([]);
      return;
    }
    try {
      const [srcRes, lnkRes] = await Promise.all([
        this.api.client.GET('/api/notes/{ref}/linked-sources', {
          params: { path: { ref: slug } },
        }),
        this.api.client.GET('/api/notes/{ref}/links', {
          params: { path: { ref: slug } },
        }),
      ]);
      if (this.noteSlug() !== slug) return;
      if (srcRes.data) this.linkedSources.set(srcRes.data as Record<string, unknown>[]);
      if (lnkRes.data) {
        const data = lnkRes.data as Record<string, unknown>;
        this.outgoingLinks.set((data['outgoing'] as OutgoingNoteLink[] | undefined) ?? []);
        this.backlinks.set((data['backlinks'] as NoteBacklink[] | undefined) ?? []);
      }
    } catch {
      // Non-fatal metadata load failure
    }
  }

  async createFirstNote(): Promise<void> {
    const title = this.firstNoteTitle.trim();
    if (!title || this.creatingBusy()) return;
    this.creatingBusy.set(true);
    try {
      const slug = slugify(title, 48) || `note-${Date.now()}`;
      const pid = this.activeProjectId() || null;
      const res = await this.api.client.PUT('/api/notes/{slug}', {
        params: { path: { slug } },
        body: { title, body_md: '', create_only: true, ...(pid ? { project_id: pid } : {}) },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not create note'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      const finalSlug = String(created['slug'] || slug);
      this.firstNoteTitle = '';
      this.creatingNote.set(false);
      this.noteCreated.emit({ slug: finalSlug, title: String(created['title'] || title) });
      this.toast.show(`Created "${title}"`, 'success');
    } catch {
      this.toast.show('Could not create note', 'error');
    } finally {
      this.creatingBusy.set(false);
    }
  }

  async assignNoteFolder(folderId: string): Promise<void> {
    const slug = this.noteSlug();
    if (!slug) return;
    await this.flushAutoSave();
    this.noteSaving.emit(true);
    try {
      const res = await this.api.client.PATCH('/api/notes/{ref}', {
        params: { path: { ref: slug } },
        body: folderId ? { folder_id: folderId } : { clear_folder: true },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not move note to folder'), 'error');
        return;
      }
      const saved = (res.data as Record<string, unknown> | undefined) ?? undefined;
      this.noteSaved.emit(saved);
      this.toast.show(folderId ? 'Moved note to folder' : 'Moved note to root', 'success');
    } catch {
      this.toast.show('Could not move note to folder', 'error');
    } finally {
      this.noteSaving.emit(false);
    }
  }

  async assignNoteProject(projectId: string): Promise<void> {
    const slug = this.noteSlug();
    if (!slug) return;
    await this.flushAutoSave();
    this.noteSaving.emit(true);
    try {
      const res = await this.api.client.PUT('/api/notes/{slug}', {
        params: { path: { slug } },
        body: {
          title: this.editTitle().trim() || this.lastKnownServerTitle || slug,
          body_md: this.editBody(),
          ...(projectId ? { project_id: projectId } : { clear_project: true }),
        },
      });
      if (res.error) {
        this.toast.show('Could not update note project', 'error');
        return;
      }
      const saved = (res.data as Record<string, unknown> | undefined) ?? undefined;
      const nextHash = String(saved?.['body_hash'] ?? '');
      if (nextHash) {
        this.loadedBodyHash = nextHash;
        this.slugHashes.set(slug, nextHash);
        this.unsaved.recordKnownHash(slug, nextHash);
      }
      this.noteSaved.emit(saved);
      this.toast.show(projectId ? 'Assigned note to project' : 'Moved note to standalone', 'success');
    } catch {
      this.toast.show('Could not update note project', 'error');
    } finally {
      this.noteSaving.emit(false);
    }
  }

  async toggleIncludeInEvidence(ev: Event): Promise<void> {
    const inputEl = ev.target as HTMLInputElement | null;
    const nextVal = Boolean(inputEl?.checked);
    const slug = this.noteSlug();
    if (!slug || this.togglingEvidence() || this.noteDeletedElsewhere() || this.saveConflict()) {
      if (inputEl) inputEl.checked = this.includeInEvidence();
      return;
    }
    this.togglingEvidence.set(true);
    this.includeInEvidenceOverride.set(nextVal);
    this.noteSaving.emit(true);
    try {
      await this.flushAutoSave();
      if (this.noteSlug() !== slug || this.noteDeletedElsewhere() || this.saveConflict()) {
        this.includeInEvidenceOverride.set(null);
        if (inputEl) inputEl.checked = this.includeInEvidence();
        return;
      }
      const expectedHash = this.slugHashes.get(slug) || this.loadedBodyHash || undefined;
      const res = await this.api.client.PUT('/api/notes/{slug}', {
        params: { path: { slug } },
        body: {
          title: this.editTitle().trim() || this.lastKnownServerTitle || slug,
          body_md: this.editBody(),
          include_in_evidence: nextVal,
          ...(expectedHash ? { expected_hash: expectedHash } : {}),
        },
      });
      if (res.error) {
        const errObj = res.error as Record<string, unknown>;
        const msg = extractError(res.error, 'Could not update evidence setting');
        const isConflict = res.response.status === 409 || errObj['conflict'] === true;
        this.includeInEvidenceOverride.set(null);
        if (isConflict && this.noteSlug() === slug) {
          const deleted = /no longer exists/i.test(msg);
          this.noteDeletedElsewhere.set(deleted);
          this.saveConflict.set(!deleted);
        }
        if (inputEl) inputEl.checked = this.includeInEvidence();
        this.toast.show(msg, 'error');
        return;
      }
      const saved = (res.data as Record<string, unknown> | undefined) ?? undefined;
      const nextHash = String(saved?.['body_hash'] ?? '');
      if (nextHash) {
        this.loadedBodyHash = nextHash;
        this.slugHashes.set(slug, nextHash);
        this.unsaved.recordKnownHash(slug, nextHash);
      }
      this.lastKnownIncludeInEvidence = Boolean(saved?.['include_in_evidence'] ?? nextVal);
      this.noteSaved.emit(saved);
      this.includeInEvidenceOverride.set(null);
      this.toast.show(nextVal ? 'Note included in evidence' : 'Note removed from evidence', 'success');
    } catch {
      this.includeInEvidenceOverride.set(null);
      if (inputEl) inputEl.checked = this.includeInEvidence();
      this.toast.show('Could not update evidence setting', 'error');
    } finally {
      this.togglingEvidence.set(false);
      this.noteSaving.emit(false);
    }
  }

  markDirty(): void {
    this.dirty.set(true);
    this.saveError.set(false);
    if (!this.noteDeletedElsewhere() && !this.saveConflict()) {
      this.scheduleAutoSave();
    }
  }

  onTitleFocus(): void {
    this.titleFocused = true;
  }

  onTitleBlur(): void {
    this.titleFocused = false;
    if (!this.editTitle().trim() && this.loadedSlug) {
      const fallback = this.lastKnownServerTitle || this.loadedSlug;
      this.editTitle.set(fallback);
    }
    void this.flushAutoSave();
  }

  onTitleChange(nextTitle: string): void {
    if (nextTitle === this.editTitle()) return;
    this.editTitle.set(nextTitle);
    this.markDirty();
  }

  onBodyChange(nextBody: string): void {
    if (nextBody === this.editBody()) return;
    this.editBody.set(nextBody);
    this.markDirty();
  }

  private scheduleAutoSave(): void {
    if (this.noteDeletedElsewhere() || this.saveConflict()) return;
    if (this.autoSaveTimer) clearTimeout(this.autoSaveTimer);
    this.autoSaveTimer = setTimeout(() => {
      this.autoSaveTimer = null;
      void this.saveNow({ silent: true });
    }, 450);
  }

  async flushAutoSave(): Promise<void> {
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    const targetSlug = this.loadedSlug || this.noteSlug();
    if (this.dirty() && targetSlug && !this.noteDeletedElsewhere() && !this.saveConflict()) {
      await this.saveSlug(targetSlug, this.editTitle(), this.editBody(), { silent: true });
    } else if (this.activeSavePromise) {
      await this.activeSavePromise;
    } else if (targetSlug && this.unsaved.isSaving(targetSlug)) {
      await this.unsaved.waitForSave(targetSlug);
    }
  }

  async openVersionsPanel(): Promise<void> {
    await this.flushAutoSave();
    this.versionsOpen.set(true);
  }

  onEditorKeydown(ev: KeyboardEvent): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      if (!this.noteDeletedElsewhere() && !this.saveConflict()) {
        void this.saveNow({ silent: false });
      }
    }
  }

  async saveNow(opts?: { silent?: boolean; force?: boolean }): Promise<void> {
    const slug = this.loadedSlug || this.noteSlug();
    if (!slug) return;
    await this.saveSlug(slug, this.editTitle(), this.editBody(), opts);
  }

  private async attachToInFlightSave(slug: string, expectedTitle: string, expectedBody: string): Promise<void> {
    const res = await this.unsaved.waitForSave(slug);
    if (this.noteSlug() !== slug) return;
    if (!this.activeSavePromise && !this.unsaved.isSaving(slug)) {
      this.saving.set(false);
    }
    if (!res) return;
    if (!res.ok) {
      if (res.deletedElsewhere) {
        this.noteDeletedElsewhere.set(true);
        this.saveConflict.set(false);
      } else if (res.conflict) {
        this.saveConflict.set(true);
        this.noteDeletedElsewhere.set(false);
      } else {
        this.saveError.set(true);
        this.saveErrorMessage.set(res.error || 'Failed to save note');
      }
      return;
    }
    const saved = res.saved ?? undefined;
    const newHash = String(saved?.['body_hash'] ?? '');
    if (newHash) {
      this.loadedBodyHash = newHash;
      this.slugHashes.set(slug, newHash);
    }
    this.saveError.set(false);
    this.saveErrorMessage.set('');
    this.saveConflict.set(false);
    this.noteDeletedElsewhere.set(false);
    if (this.editTitle() === expectedTitle && this.editBody() === expectedBody && !this.unsaved.has(slug)) {
      this.dirty.set(false);
    }
  }

  private saveSlug(
    slug: string,
    snapshotTitle: string,
    snapshotBody: string,
    opts?: { silent?: boolean; force?: boolean; includeInEvidence?: boolean },
  ): Promise<void> {
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    if (this.deletingSlugs.has(slug)) {
      this.queuedSaves.delete(slug);
      return Promise.resolve();
    }
    if (this.activeSavePromise) {
      const cur = this.currentSaveJob;
      if (
        cur &&
        cur.slug === slug &&
        cur.title === snapshotTitle &&
        cur.body === snapshotBody &&
        !opts?.force &&
        opts?.includeInEvidence === undefined &&
        !this.queuedSaves.has(slug)
      ) {
        return this.activeSavePromise;
      }
      this.queuedSaves.set(slug, { slug, title: snapshotTitle, body: snapshotBody, opts });
      return this.activeSavePromise;
    }
    const run = this.drainSaveLoop(slug, snapshotTitle, snapshotBody, opts);
    this.activeSavePromise = run;
    return run;
  }

  private async drainSaveLoop(
    initialSlug: string,
    initialTitle: string,
    initialBody: string,
    initialOpts?: { silent?: boolean; force?: boolean; includeInEvidence?: boolean },
  ): Promise<void> {
    let current: { slug: string; title: string; body: string; opts?: { silent?: boolean; force?: boolean; includeInEvidence?: boolean } } | null = {
      slug: initialSlug,
      title: initialTitle,
      body: initialBody,
      opts: initialOpts,
    };
    this.saving.set(true);
    this.noteSaving.emit(true);
    try {
      while (current) {
        const job = current;
        current = null;
        this.currentSaveJob = job;
        if (!this.deletingSlugs.has(job.slug)) {
          await this.performSave(job.slug, job.title, job.body, job.opts);
        }
        const nextEntry = this.queuedSaves.entries().next();
        if (!nextEntry.done) {
          const [nextKey, nextVal] = nextEntry.value;
          this.queuedSaves.delete(nextKey);
          current = nextVal;
        }
      }
    } finally {
      this.currentSaveJob = null;
      this.saving.set(false);
      this.activeSavePromise = null;
      this.noteSaving.emit(false);
    }
  }

  private recordSuperseded(set: Set<string>, previous: string, current: string): void {
    if (previous !== current) {
      set.add(previous);
      if (set.size > 200) {
        const oldest = set.values().next().value;
        if (oldest !== undefined) set.delete(oldest);
      }
    }
    set.delete(current);
  }

  private async performSave(
    slug: string,
    snapshotTitle: string,
    snapshotBody: string,
    opts?: { silent?: boolean; force?: boolean; includeInEvidence?: boolean },
  ): Promise<void> {
    if (this.deletingSlugs.has(slug)) return;
    this.unsaved.cancelRetryTimer(slug);
    if (this.noteSlug() === slug) {
      this.saveError.set(false);
      this.saveErrorMessage.set('');
    }
    const expectedHash = opts?.force ? undefined : (this.slugHashes.get(slug) || this.unsaved.getKnownHash(slug) || undefined);
    const titlePayload = snapshotTitle.trim();
    const res = await this.unsaved.saveNote(slug, {
      title: snapshotTitle,
      body_md: snapshotBody,
      expectedHash,
      force: opts?.force,
      includeInEvidence: opts?.includeInEvidence,
    });
    if (this.deletingSlugs.has(slug)) return;
    if (!res.ok) {
      const msg = res.error || 'Failed to save note';
      if (res.conflict || res.deletedElsewhere) {
        const deleted = Boolean(res.deletedElsewhere);
        if (this.noteSlug() === slug) {
          if (deleted) {
            this.noteDeletedElsewhere.set(true);
            this.saveConflict.set(false);
          } else {
            this.saveConflict.set(true);
            this.noteDeletedElsewhere.set(false);
          }
        }
        this.toast.show(
          deleted ? 'This note was deleted elsewhere — restore or close' : 'Note was modified elsewhere — resolve conflict to save',
          'error',
        );
        return;
      }
      if (this.noteSlug() === slug) {
        this.saveError.set(true);
        this.saveErrorMessage.set(msg);
      }
      this.toast.show(msg, 'error');
      return;
    }

    const saved = res.saved ?? undefined;
    const savedTitle = String(saved?.['title'] ?? (titlePayload || this.lastKnownServerTitle || slug));
    const newHash = String(saved?.['body_hash'] ?? '');
    if (newHash) this.slugHashes.set(slug, newHash);
    if (this.loadedSlug === slug) {
      if (newHash) this.loadedBodyHash = newHash;
      this.recordSuperseded(this.supersededTitles, this.lastKnownServerTitle, savedTitle);
      this.lastKnownServerTitle = savedTitle;
      this.recordSuperseded(this.supersededBodies, this.lastKnownServerBody, snapshotBody);
      this.lastKnownServerBody = snapshotBody;
    }
    if (this.noteSlug() === slug) {
      this.saveConflict.set(false);
      this.noteDeletedElsewhere.set(false);
      if (this.editTitle() === snapshotTitle && this.editBody() === snapshotBody) {
        this.dirty.set(false);
      }
    }
    if (!opts?.silent) this.toast.show('Note saved', 'success');
    this.noteSaved.emit(saved);
    if (this.noteSlug() === slug) {
      await this.loadLinkedSources(slug);
    }
  }

  async resolveConflictKeepMine(): Promise<void> {
    const slug = this.loadedSlug || this.noteSlug();
    if (!slug || this.resolvingConflict()) return;
    this.resolvingConflict.set(true);
    try {
      this.saveConflict.set(false);
      await this.saveSlug(slug, this.editTitle(), this.editBody(), { silent: false, force: true });
    } finally {
      this.resolvingConflict.set(false);
    }
  }

  async resolveConflictUseTheirs(): Promise<void> {
    const slug = this.loadedSlug || this.noteSlug();
    if (!slug || this.resolvingConflict()) return;
    this.resolvingConflict.set(true);
    try {
      this.unsaved.clearDraft(slug);
      this.saveConflict.set(false);
      this.saveError.set(false);
      this.dirty.set(false);
      const reloaded = await this.reloadFromServer(slug, { force: true });
      if (reloaded) {
        this.noteSaved.emit(reloaded);
        this.toast.show('Loaded latest version from server', 'info');
      }
    } finally {
      this.resolvingConflict.set(false);
    }
  }

  async resolveConflictKeepBoth(): Promise<void> {
    const slug = this.loadedSlug || this.noteSlug();
    if (!slug || this.resolvingConflict()) return;
    this.resolvingConflict.set(true);
    try {
      const baseTitle = this.editTitle().trim() || this.lastKnownServerTitle || slug;
      const copyTitle = `${baseTitle} (copy)`;
      const copySlug = slugify(copyTitle, 48) || `${slug}-copy`;
      const pid = String(this.activeNote()?.['project_id'] ?? '') || this.activeProjectId() || null;
      const res = await this.api.client.PUT('/api/notes/{slug}', {
        params: { path: { slug: copySlug } },
        body: {
          title: copyTitle,
          body_md: this.editBody(),
          create_only: true,
          ...(pid ? { project_id: pid } : {}),
        },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not save conflict copy'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      this.noteCopyCreated.emit(created);
      this.unsaved.clearDraft(slug);
      this.saveConflict.set(false);
      this.saveError.set(false);
      this.dirty.set(false);
      const reloaded = await this.reloadFromServer(slug, { force: true });
      if (reloaded) this.noteSaved.emit(reloaded);
      this.toast.show(`Saved your copy as "${String(created['title'] || copyTitle)}" and loaded server version`, 'success');
    } catch {
      this.toast.show('Could not save conflict copy', 'error');
    } finally {
      this.resolvingConflict.set(false);
    }
  }

  async restoreDeletedNote(): Promise<void> {
    const slug = this.loadedSlug || this.noteSlug();
    if (!slug) return;
    this.noteDeletedElsewhere.set(false);
    await this.saveSlug(slug, this.editTitle().trim() || this.lastKnownServerTitle || slug, this.editBody(), {
      silent: false,
      force: true,
      includeInEvidence: this.lastKnownIncludeInEvidence,
    });
  }

  closeDeletedNote(): void {
    const slug = this.loadedSlug || this.noteSlug();
    if (slug) {
      this.unsaved.clearDraft(slug);
      this.queuedSaves.delete(slug);
    }
    this.dirty.set(false);
    this.saveError.set(false);
    this.saveConflict.set(false);
    this.noteDeletedElsewhere.set(false);
    this.loadedSlug = '';
    this.loadedBodyHash = '';
    this.noteClosed.emit();
  }

  toggleSaveVersion(ev: Event): void {
    ev.stopPropagation();
    this.saveVersionOpen.update((v) => !v);
  }

  closeSaveVersion(): void {
    this.saveVersionOpen.set(false);
  }

  async submitSaveVersion(): Promise<void> {
    const slug = this.noteSlug();
    const name = this.newVersionName.trim();
    const desc = this.newVersionDesc.trim();
    if (!slug || (!name && !desc) || this.savingVersion()) return;
    this.savingVersion.set(true);
    try {
      await this.flushAutoSave();
      const res = await this.api.client.POST('/api/notes/{ref}/versions', {
        params: { path: { ref: slug } },
        body: { name: name || desc.slice(0, 80), description: desc },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not save version'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      this.saveVersionOpen.set(false);
      this.newVersionName = '';
      this.newVersionDesc = '';
      this.activeVersionCountOverride.set(null);
      this.noteSaved.emit(undefined);
      this.toast.show(`Saved v${created['version_no']} (“${created['name']}”)`, 'success');
    } catch {
      this.toast.show('Could not save version', 'error');
    } finally {
      this.savingVersion.set(false);
    }
  }

  async onVersionRestored(note: Record<string, unknown>): Promise<void> {
    const slug = this.noteSlug();
    const nextTitle = String(note['title'] ?? slug);
    const nextBody = String(note['body_md'] ?? '');
    const nextHash = String(note['body_hash'] ?? '');
    this.supersededTitles.clear();
    this.supersededBodies.clear();
    this.lastKnownServerTitle = nextTitle;
    this.lastKnownServerBody = nextBody;
    if (nextHash) {
      this.loadedBodyHash = nextHash;
      if (slug) {
        this.slugHashes.set(slug, nextHash);
        this.unsaved.recordKnownHash(slug, nextHash);
      }
    }
    if (slug) this.unsaved.clearDraft(slug);
    this.saveConflict.set(false);
    this.saveError.set(false);
    this.noteDeletedElsewhere.set(false);
    this.editTitle.set(nextTitle);
    this.editBody.set(nextBody);
    this.dirty.set(false);
    this.activeVersionCountOverride.set(null);
    this.includeInEvidenceOverride.set(null);
    this.lastKnownIncludeInEvidence = Boolean(note['include_in_evidence']);
    this.noteSaved.emit(note);
    await this.loadLinkedSources(slug);
  }

  readonly approvingNote = signal(false);

  async approveActiveNote(): Promise<void> {
    const slug = this.noteSlug();
    if (!slug || this.approvingNote() || this.noteDeletedElsewhere()) return;
    this.approvingNote.set(true);
    try {
      const res = await this.api.client.POST('/api/notes/{ref}/approve', {
        params: { path: { ref: slug } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not approve note'), 'error');
        return;
      }
      this.toast.show('Note promoted to yours', 'success');
      this.noteSaved.emit((res.data as Record<string, unknown> | undefined) ?? undefined);
    } catch {
      this.toast.show('Could not approve note', 'error');
    } finally {
      this.approvingNote.set(false);
    }
  }

  async runPointCheck(): Promise<void> {
    const slug = this.noteSlug();
    if (!slug || this.pointChecking() || !this.ws.online()) return;
    if (this.dirty()) await this.saveNow({ silent: true });
    this.pointChecking.set(true);
    try {
      const res = await this.api.client.POST('/api/notes/{ref}/point-check', {
        params: { path: { ref: slug } },
        body: { model: this.ws.defaultModel() || null },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Point-check failed to start'), 'error');
        return;
      }
      this.toast.show('Point-check started — marks will appear when complete', 'success');
    } finally {
      this.pointChecking.set(false);
    }
  }

  toggleOverflow(ev: Event): void {
    ev.stopPropagation();
    this.overflowOpen.update((v) => !v);
    if (!this.overflowOpen()) this.confirmDeleteNote.set(false);
  }

  closeOverflow(): void {
    this.overflowOpen.set(false);
    this.confirmDeleteNote.set(false);
  }

  noteExportUrl(): string {
    return `/api/export/note/${encodeURIComponent(this.noteSlug())}?fmt=md`;
  }

  async copyNoteMarkdown(): Promise<void> {
    this.closeOverflow();
    try {
      const text = await this.api.fetchExportText(this.noteExportUrl());
      await navigator.clipboard.writeText(text);
      this.toast.show('Note Markdown copied', 'success');
    } catch (e) {
      this.toast.show(e instanceof Error ? e.message : 'Copy failed', 'error');
    }
  }

  async deleteActiveNote(): Promise<void> {
    const slug = this.noteSlug();
    if (!slug || this.deletingNote()) return;
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    this.queuedSaves.delete(slug);
    this.unsaved.cancelPendingFollowUp(slug);
    this.deletingSlugs.add(slug);
    this.deletingNote.set(true);
    try {
      if (this.activeSavePromise) {
        try {
          await this.activeSavePromise;
        } catch {
          // Ignore prior save errors before deleting
        }
      }
      if (this.unsaved.isSaving(slug)) {
        try {
          await this.unsaved.waitForSave(slug);
        } catch {
          // Ignore prior save errors before deleting
        }
      }
      this.queuedSaves.delete(slug);
      const res = await this.api.client.DELETE('/api/notes/{ref}', {
        params: { path: { ref: slug } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not delete note'), 'error');
        return;
      }
      this.closeOverflow();
      this.unsaved.clearDraft(slug);
      this.dirty.set(false);
      this.saveError.set(false);
      this.saveConflict.set(false);
      this.noteDeletedElsewhere.set(false);
      this.loadedSlug = '';
      this.loadedBodyHash = '';
      this.toast.show('Note deleted', 'info');
      this.noteDeleted.emit(slug);
    } finally {
      this.deletingSlugs.delete(slug);
      this.deletingNote.set(false);
    }
  }

  // --- Point-check marks helpers ---
  markStatus(mk: Record<string, unknown>): string {
    return mk['stale'] ? 'stale' : String(mk['mark'] ?? mk['status'] ?? 'not_found').toLowerCase().trim();
  }

  formatMarkLabel(status: string): string {
    return status.replace(/_/g, ' ');
  }

  isClaimExtractable(status: string): boolean {
    return status === 'supported' || status === 'implied' || status === 'partly';
  }

  markReceipts(mk: Record<string, unknown>): MarkReceipt[] {
    const out: MarkReceipt[] = [];
    const seen = new Set<string>();
    const itemIdOf = (val: string): string | undefined => (/^(fn|fa|sf|mo)-/i.test(val) ? val : undefined);
    const quoteIdOf = (val: string): string | undefined => (/^q-/i.test(val) ? val : undefined);
    const pushTarget = (target: string, label?: string, extra?: Partial<MarkReceipt>) => {
      const clean = target.trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      out.push({
        label: label || clean,
        target: clean,
        quoteId: extra?.quoteId ?? quoteIdOf(clean),
        itemId: extra?.itemId ?? itemIdOf(clean),
        ...extra,
      });
    };

    const rawQuotes = mk['quotes'];
    if (Array.isArray(rawQuotes)) {
      for (const q of rawQuotes) {
        if (typeof q === 'string') {
          pushTarget(q, q, { quoteId: quoteIdOf(q), itemId: itemIdOf(q) });
        } else if (q && typeof q === 'object') {
          const obj = q as Record<string, unknown>;
          const qid = String(obj['quote_id'] ?? obj['id'] ?? '').trim();
          const srcRef = String(obj['source_id'] ?? obj['source_slug'] ?? obj['slug'] ?? obj['source'] ?? '').trim();
          const displaySrc = String(obj['source_slug'] ?? obj['slug'] ?? obj['source_id'] ?? obj['source'] ?? '').trim();
          const page = obj['page'] ? Number(obj['page']) : undefined;
          const qtxt = String(obj['text'] ?? obj['quote'] ?? '').trim();
          if (qid) {
            pushTarget(qid, qid, { quoteId: qid, sourceRef: srcRef || undefined, page, quoteText: qtxt || undefined });
          } else if (srcRef) {
            const target = page ? `${srcRef}#p${page}` : srcRef;
            const lbl = page ? `${displaySrc || srcRef} p.${page}` : (displaySrc || srcRef);
            const dedupeKey = qtxt ? `${target}::${qtxt.slice(0, 60)}` : target;
            if (!seen.has(dedupeKey)) {
              seen.add(dedupeKey);
              out.push({ label: lbl, target, sourceRef: srcRef, page, quoteText: qtxt || undefined });
            }
          }
        }
      }
    }

    for (const key of ['quote_ids', 'citations', 'receipts', 'items', 'sources']) {
      const arr = mk[key];
      if (!Array.isArray(arr)) continue;
      for (const entry of arr) {
        if (typeof entry === 'string') {
          pushTarget(entry, entry, { quoteId: quoteIdOf(entry), itemId: itemIdOf(entry) });
        } else if (entry && typeof entry === 'object') {
          const obj = entry as Record<string, unknown>;
          const t = String(obj['target'] ?? obj['id'] ?? '').trim();
          const lbl = String(obj['label'] ?? t).trim();
          const srcRef = String(obj['source_id'] ?? obj['source_slug'] ?? obj['slug'] ?? obj['source'] ?? '').trim();
          const page = obj['page'] ? Number(obj['page']) : undefined;
          const qtxt = String(obj['text'] ?? obj['quote'] ?? '').trim();
          if (t) {
            pushTarget(t, lbl, {
              quoteId: quoteIdOf(t),
              itemId: itemIdOf(t),
              sourceRef: srcRef || undefined,
              page,
              quoteText: qtxt || undefined,
            });
          }
        }
      }
    }

    const why = String(mk['why'] ?? '');
    for (const m of why.matchAll(/\[\[([^\]]+)\]\]/g)) {
      const raw = m[1].split('|')[0].trim();
      pushTarget(raw, raw, { quoteId: quoteIdOf(raw), itemId: itemIdOf(raw) });
    }
    for (const m of why.matchAll(/\b((?:fn|fa|sf|mo|rq|q)-[a-z0-9_-]{4,})\b/gi)) {
      const id = m[1];
      pushTarget(id, id, { quoteId: quoteIdOf(id), itemId: itemIdOf(id) });
    }

    return out;
  }

  markEvidenceSummary(mk: Record<string, unknown>): string {
    const receipts = this.markReceipts(mk);
    const quoteCount = receipts.filter((r) => Boolean(r.quoteId || (r.sourceRef && r.quoteText))).length;
    const itemCount = new Set(receipts.map((r) => r.itemId).filter(Boolean)).size;
    const parts: string[] = [];
    if (quoteCount > 0) parts.push(`${quoteCount} ${quoteCount === 1 ? 'quote' : 'quotes'}`);
    if (itemCount > 0) parts.push(`${itemCount} ${itemCount === 1 ? 'backing finding' : 'backing findings'}`);
    if (parts.length === 0) return 'No verbatim quotes or backing findings attached to this mark.';
    return `Will attach: ${parts.join(' · ')}`;
  }

  openReceipt(r: MarkReceipt): void {
    if (r.sourceRef && (r.quoteText || r.page) && !/^(fn|fa|sf|mo|rq|q)-/i.test(r.target)) {
      this.citeModal.openSource(r.sourceRef, { page: r.page, quote: r.quoteText });
      return;
    }
    this.citeModal.openTarget(r.target);
  }

  openExtractForm(index: number, mk: Record<string, unknown>): void {
    this.activeMarkForm.set({ index, mode: 'claim' });
    this.markFormStatement = String(mk['text'] ?? '').trim();
    this.markFormContext = `From note [[${this.noteSlug()}]]`;
  }

  openQuestionForm(index: number, mk: Record<string, unknown>): void {
    this.activeMarkForm.set({ index, mode: 'question' });
    this.markFormStatement = String(mk['text'] ?? '').trim();
    this.markFormContext = `From note [[${this.noteSlug()}]]`;
  }

  closeMarkForm(): void {
    this.activeMarkForm.set(null);
    this.markFormStatement = '';
    this.markFormContext = '';
  }

  async submitExtractedClaim(index: number, mk: Record<string, unknown>): Promise<void> {
    const stmt = this.markFormStatement.trim();
    if (!stmt || this.markFormBusy()) return;
    this.markFormBusy.set(true);
    try {
      const receipts = this.markReceipts(mk);
      const quoteIds = new Set<string>(receipts.map((r) => r.quoteId).filter((x): x is string => Boolean(x)));
      const supportIds = Array.from(new Set(receipts.map((r) => r.itemId).filter((x): x is string => Boolean(x))));
      let unverifiedQuotes = 0;
      let failedQuotes = 0;

      for (const r of receipts) {
        if (r.quoteId || !r.sourceRef || !r.quoteText) continue;
        const page = r.page ?? null;
        let qRes = await this.api.client.POST('/api/quotes', {
          body: {
            source_id: r.sourceRef,
            text: r.quoteText,
            locator_type: page ? 'page' : 'line',
            page,
            locator: page ? `p. ${page}` : '',
            label: 'point-check',
            verify_verbatim: true,
          },
        });
        if (qRes.error && qRes.response.status === 400) {
          unverifiedQuotes += 1;
          qRes = await this.api.client.POST('/api/quotes', {
            body: {
              source_id: r.sourceRef,
              text: r.quoteText,
              locator_type: page ? 'page' : 'line',
              page,
              locator: page ? `p. ${page}` : '',
              label: 'point-check',
              verify_verbatim: false,
            },
          });
        }
        if (!qRes.error && qRes.data) {
          const qid = String((qRes.data as Record<string, unknown>)['id'] ?? '').trim();
          if (qid) quoteIds.add(qid);
        } else {
          failedQuotes += 1;
        }
      }

      const finalQuoteIds = Array.from(quoteIds);
      const noteId = this.activeNote()?.['id'] ? String(this.activeNote()!['id']) : null;
      const fromText = String(mk['text'] ?? '').trim() || null;
      const pid = String(this.activeNote()?.['project_id'] ?? '') || this.activeProjectId() || null;
      const res = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: 'synthesized',
          statement: stmt,
          quote_ids: finalQuoteIds,
          supports: supportIds,
          scope_text: this.markFormContext.trim(),
          from_note_id: noteId,
          from_text: fromText,
          ...(pid ? { project_id: pid } : {}),
        },
      });
      if (res.error) {
        if (finalQuoteIds.length > 0 || supportIds.length > 0) {
          const retry = await this.api.client.POST('/api/knowledge/items', {
            body: {
              kind: 'synthesized',
              statement: stmt,
              quote_ids: [],
              supports: [],
              scope_text: this.markFormContext.trim(),
              from_note_id: noteId,
              from_text: fromText,
              ...(pid ? { project_id: pid } : {}),
            },
          });
          if (!retry.error && retry.data) {
            const id = String((retry.data as Record<string, unknown>)['id'] ?? '');
            this.createdFromMark.update((m) => ({ ...m, [index]: id }));
            this.toast.show(
              `Created human-owned claim ${id} ✓ (warning: backing evidence could not be linked and was omitted)`,
              'info',
            );
            this.closeMarkForm();
            return;
          }
        }
        this.toast.show(extractError(res.error, 'Could not create claim'), 'error');
        return;
      }
      const id = String((res.data as Record<string, unknown>)['id'] ?? '');
      this.createdFromMark.update((m) => ({ ...m, [index]: id }));
      if (failedQuotes > 0 || unverifiedQuotes > 0) {
        const notes: string[] = [];
        if (unverifiedQuotes > 0) notes.push(`${unverifiedQuotes} unverified verbatim`);
        if (failedQuotes > 0) notes.push(`${failedQuotes} could not be attached`);
        this.toast.show(`Created human-owned claim ${id} ✓ (${notes.join(', ')})`, 'info');
      } else {
        this.toast.show(`Created human-owned claim ${id} ✓`, 'success');
      }
      this.closeMarkForm();
    } catch {
      this.toast.show('Could not create claim', 'error');
    } finally {
      this.markFormBusy.set(false);
    }
  }

  async submitProposedQuestion(index: number): Promise<void> {
    const stmt = this.markFormStatement.trim();
    if (!stmt || this.markFormBusy()) return;
    this.markFormBusy.set(true);
    try {
      const noteId = this.activeNote()?.['id'] ? String(this.activeNote()!['id']) : null;
      const pid = String(this.activeNote()?.['project_id'] ?? '') || this.activeProjectId() || null;
      const res = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: 'question',
          statement: stmt,
          expected_answer: this.markFormContext.trim(),
          quote_ids: [],
          from_note_id: noteId,
          from_text: stmt,
          ...(pid ? { project_id: pid } : {}),
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not create question'), 'error');
        return;
      }
      const id = String((res.data as Record<string, unknown>)['id'] ?? '');
      this.createdFromMark.update((m) => ({ ...m, [index]: id }));
      this.toast.show(`Created research question ${id}`, 'success');
      this.closeMarkForm();
    } finally {
      this.markFormBusy.set(false);
    }
  }

  openDevilsAdvocate(mk: Record<string, unknown>): void {
    const slug = this.noteSlug();
    const stmt = String(mk['text'] ?? '').trim();
    const ids = this.linkedSources().map((s) => String(s['id'] ?? '')).filter(Boolean);
    const pid = String(this.activeNote()?.['project_id'] ?? '');
    this.devilAdvocate.emit({ slug, statement: stmt, linkedSourceIds: ids, projectId: pid });
  }
}

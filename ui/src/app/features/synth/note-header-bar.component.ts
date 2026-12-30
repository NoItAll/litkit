import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FocusTrapDirective } from '../../core/focus-trap';
import { NoteFolderNode } from '../../core/note-tree';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import type { EditorView } from './note-pane.component';

@Component({
  selector: 'lk-note-header-bar',
  standalone: true,
  imports: [FormsModule, OwnerBadgeComponent, FocusTrapDirective],
  template: `
    <header class="note-topbar" [class.compact-mode]="compact()">
      <div class="title-group">
        <input
          type="text"
          class="note-title-input"
          [ngModel]="editTitle()"
          name="noteTitleInput"
          placeholder="Untitled note"
          aria-label="Note title"
          (ngModelChange)="titleChange.emit($event)"
          (focus)="titleFocus.emit()"
          (blur)="titleBlur.emit()"
          (keydown)="editorKeydown.emit($event)"
        />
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
            <button type="button" class="retry-btn" (click)="retrySave.emit()">Retry</button>
          } @else if (saving() || dirty()) {
            Saving…
          } @else {
            Saved
          }
        </span>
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
            (click)="approveNote.emit()"
            title="Promote this AI-drafted note to human-owned so agents cannot overwrite it"
          >
            {{ approvingNote() ? 'Approving…' : 'Approve ✓' }}
          </button>
        }
        @if (scope() !== 'grading') {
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
              (change)="toggleEvidence.emit($event)"
            />
            <span>Include in evidence</span>
          </label>
        }
      </div>

      <div class="topbar-actions">
        @if (scope() !== 'grading' && projects().length > 0 && activeNote(); as note) {
          <select
            class="note-project-select"
            aria-label="Assign note to synthesis project"
            title="Assign note to a synthesis project"
            [value]="String(note['project_id'] || '')"
            [disabled]="noteDeletedElsewhere() || saveConflict()"
            (change)="assignNoteProject.emit({ projectId: $any($event.target).value, selectEl: $any($event.target) })"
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
          <button type="button" [class.active]="editorView() === 'live'" (click)="editorViewChange.emit('live')">Live</button>
          <button type="button" [class.active]="editorView() === 'split'" (click)="editorViewChange.emit('split')">Split</button>
          <button type="button" [class.active]="editorView() === 'source'" (click)="editorViewChange.emit('source')">Source</button>
          <button type="button" [class.active]="editorView() === 'preview'" (click)="editorViewChange.emit('preview')">Preview</button>
        </div>

        <div class="ver-pop-wrap">
          <button
            type="button"
            class="sm"
            [disabled]="noteDeletedElsewhere() || saveConflict()"
            (click)="toggleSaveVersion.emit($event)"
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
              (escapeClose)="closeSaveVersion.emit()"
              (ngSubmit)="submitSaveVersion.emit()"
              (click)="$event.stopPropagation()"
            >
              <div class="ver-pop-head">
                <strong>Save Named Version</strong>
                <button type="button" class="ghost sm" (click)="closeSaveVersion.emit()" aria-label="Close">✕</button>
              </div>
              <input
                type="text"
                [ngModel]="newVersionName()"
                (ngModelChange)="newVersionNameChange.emit($event)"
                name="newVerName"
                placeholder="Version name (e.g. Before advisor feedback)…"
                required
                data-autofocus
              />
              <textarea
                [ngModel]="newVersionDesc()"
                (ngModelChange)="newVersionDescChange.emit($event)"
                name="newVerDesc"
                rows="2"
                placeholder="Short description of what changed (optional)…"
              ></textarea>
              <div class="row between">
                <span class="muted ver-pop-hint">Explicit snapshot</span>
                <button
                  type="submit"
                  class="primary sm"
                  [disabled]="(!newVersionName().trim() && !newVersionDesc().trim()) || savingVersion()"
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
          (click)="openVersions.emit()"
          title="Browse saved versions and view diffs"
        >
          Versions ({{ versionCount() }})
        </button>

        @if (scope() !== 'grading') {
          <button
            type="button"
            class="sm"
            [disabled]="pointChecking() || !online() || noteDeletedElsewhere()"
            (click)="runPointCheck.emit()"
            [title]="online() ? 'Check statements in this note against your library' : 'Agent offline'"
          >
            {{ pointChecking() ? 'Checking…' : 'Point-check' }}
          </button>
        }

        <div class="overflow-wrap">
          <button
            type="button"
            class="ghost sm overflow-btn"
            (click)="toggleOverflow.emit($event)"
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
              (escapeClose)="closeOverflow.emit()"
              (click)="$event.stopPropagation()"
            >
              <button type="button" class="menu-item" role="menuitem" (click)="copyMarkdown.emit()">
                Export · Copy Markdown
              </button>
              <a
                class="menu-item"
                role="menuitem"
                [href]="exportUrl()"
                [attr.download]="noteSlug() + '.md'"
                (click)="closeOverflow.emit()"
              >
                Export · Download .md
              </a>
              <div class="menu-sep"></div>
              @if (!confirmDeleteNote()) {
                <button type="button" class="menu-item danger-item" role="menuitem" (click)="confirmDeleteChange.emit(true)">
                  Delete note…
                </button>
              } @else {
                <div class="confirm-box">
                  <span class="muted confirm-text">Delete this note?</span>
                  <div class="row between">
                    <button type="button" class="ghost sm" (click)="confirmDeleteChange.emit(false)">Cancel</button>
                    <button type="button" class="danger sm" [disabled]="deletingNote()" (click)="deleteNote.emit()">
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
  `,
  styles: [`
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
    .note-topbar.compact-mode { padding: 0.45rem 0.75rem; gap: 0.45rem; }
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
    .evidence-toggle.active { color: var(--accent); background: var(--accent-soft); border-color: var(--accent); }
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
    .note-project-select { min-height: 27px; font-size: 0.76rem; max-width: 155px; padding: 0.1rem 0.4rem; }
    .topbar-actions { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; }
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
    .compact-mode .ver-popover { right: 0.75rem; left: auto; top: calc(100% + 4px); width: min(300px, calc(100% - 1.5rem)); }
    @media (max-width: 1100px) {
      .ver-pop-wrap { position: static; }
      .ver-popover { right: 0.75rem; left: auto; top: calc(100% + 4px); width: min(300px, calc(100% - 1.5rem)); }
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
    .compact-mode .overflow-menu { right: 0.75rem; left: auto; top: calc(100% + 4px); }
    @media (max-width: 1100px) {
      .overflow-wrap { position: static; }
      .overflow-menu { right: 0.75rem; left: auto; top: calc(100% + 4px); }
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
  `],
})
export class NoteHeaderBarComponent {
  readonly String = String;

  readonly compact = input<boolean>(false);
  readonly scope = input<'research' | 'grading'>('research');
  readonly activeNote = input<Record<string, unknown> | null>(null);
  readonly noteSlug = input<string>('');
  readonly editTitle = input<string>('');
  readonly approvingNote = input<boolean>(false);
  readonly includeInEvidence = input<boolean>(false);
  readonly togglingEvidence = input<boolean>(false);
  readonly noteDeletedElsewhere = input<boolean>(false);
  readonly saveConflict = input<boolean>(false);
  readonly saveError = input<boolean>(false);
  readonly saving = input<boolean>(false);
  readonly dirty = input<boolean>(false);
  readonly folders = input<NoteFolderNode[]>([]);
  readonly projects = input<Record<string, unknown>[]>([]);
  readonly editorView = input<EditorView>('live');
  readonly saveVersionOpen = input<boolean>(false);
  readonly newVersionName = input<string>('');
  readonly newVersionDesc = input<string>('');
  readonly savingVersion = input<boolean>(false);
  readonly versionCount = input<number>(0);
  readonly pointChecking = input<boolean>(false);
  readonly online = input<boolean>(true);
  readonly overflowOpen = input<boolean>(false);
  readonly exportUrl = input<string>('');
  readonly confirmDeleteNote = input<boolean>(false);
  readonly deletingNote = input<boolean>(false);

  readonly titleChange = output<string>();
  readonly titleFocus = output<void>();
  readonly titleBlur = output<void>();
  readonly editorKeydown = output<KeyboardEvent>();
  readonly approveNote = output<void>();
  readonly toggleEvidence = output<Event>();
  readonly retrySave = output<void>();
  readonly assignNoteFolder = output<{ folderId: string; selectEl: HTMLSelectElement }>();
  readonly assignNoteProject = output<{ projectId: string; selectEl: HTMLSelectElement }>();
  readonly editorViewChange = output<EditorView>();
  readonly toggleSaveVersion = output<Event>();
  readonly closeSaveVersion = output<void>();
  readonly newVersionNameChange = output<string>();
  readonly newVersionDescChange = output<string>();
  readonly submitSaveVersion = output<void>();
  readonly openVersions = output<void>();
  readonly runPointCheck = output<void>();
  readonly toggleOverflow = output<Event>();
  readonly closeOverflow = output<void>();
  readonly copyMarkdown = output<void>();
  readonly confirmDeleteChange = output<boolean>();
  readonly deleteNote = output<void>();
}

import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { formatWhen } from '../core/date-format';
import { FocusTrapDirective } from '../core/focus-trap';
import { NoteTreeController } from '../core/note-tree-controller';

@Component({
  selector: 'lk-note-tree-section',
  standalone: true,
  imports: [FormsModule, FocusTrapDirective],
  template: `
    <section class="rail-group">
      <div class="row between group-head">
        @if (collapsible()) {
          <button type="button" class="group-toggle" (click)="collapsedChange.emit(!collapsed())">
            <span class="chev">{{ collapsed() ? '▸' : '▾' }}</span>
            <span class="sec-lbl">Notes ({{ ctrl().filteredNotes().length }})</span>
          </button>
        } @else {
          <span class="sec-lbl">Notes ({{ ctrl().filteredNotes().length }})</span>
        }
        <div class="row group-head-actions">
          <button
            type="button"
            class="ghost sm tiny-btn"
            title="New folder"
            (click)="ctrl().toggleCreateFolder(null)"
          >
            {{ ctrl().creatingFolderOpen() ? '✕' : '+ Folder' }}
          </button>
          <button type="button" class="ghost sm tiny-btn" (click)="ctrl().toggleCreateNote(null)">
            {{ ctrl().creatingNoteOpen() ? '✕' : '+ Note' }}
          </button>
        </div>
      </div>

      @if (ctrl().creatingFolderOpen()) {
        <form
          class="inline-create"
          lkFocusTrap
          [trapEscape]="true"
          (escapeClose)="ctrl().creatingFolderOpen.set(false)"
          (ngSubmit)="ctrl().createNoteFolder()"
        >
          <input
            type="text"
            [(ngModel)]="ctrl().newFolderName"
            name="newFolderName"
            placeholder="Folder name…"
            class="filter-input"
            data-autofocus
          />
          @if (ctrl().folders.length > 0) {
            <select
              [(ngModel)]="ctrl().newFolderParentId"
              name="newFolderParent"
              class="filter-input"
              aria-label="Parent folder"
            >
              <option value="">Top-level folder</option>
              @for (f of ctrl().folders; track f.id) {
                <option [value]="f.id">Inside: {{ f.path }}</option>
              }
            </select>
          }
          <div class="row between">
            <button type="button" class="ghost sm tiny-btn" (click)="ctrl().creatingFolderOpen.set(false)">Cancel</button>
            <button type="submit" class="primary sm tiny-btn" [disabled]="!ctrl().newFolderName.trim() || ctrl().creatingFolderBusy()">
              {{ ctrl().creatingFolderBusy() ? 'Creating…' : 'Create' }}
            </button>
          </div>
        </form>
      }

      @if (ctrl().creatingNoteOpen()) {
        <form
          class="inline-create"
          lkFocusTrap
          [trapEscape]="true"
          (escapeClose)="ctrl().creatingNoteOpen.set(false)"
          (ngSubmit)="ctrl().createSidebarNote()"
        >
          <input
            type="text"
            [(ngModel)]="ctrl().newNoteTitle"
            name="newNoteTitle"
            placeholder="Note title…"
            class="filter-input"
            data-autofocus
          />
          @if (ctrl().folders.length > 0) {
            <select
              [(ngModel)]="ctrl().newNoteFolderId"
              name="newNoteFolder"
              class="filter-input"
              aria-label="Note folder"
            >
              <option value="">No folder (root)</option>
              @for (f of ctrl().folders; track f.id) {
                <option [value]="f.id">{{ f.path }}</option>
              }
            </select>
          }
          <div class="row between">
            <button type="button" class="ghost sm tiny-btn" (click)="ctrl().creatingNoteOpen.set(false)">Cancel</button>
            <button type="submit" class="primary sm tiny-btn" [disabled]="!ctrl().newNoteTitle.trim() || ctrl().creatingNoteBusy()">
              {{ ctrl().creatingNoteBusy() ? 'Creating…' : 'Create' }}
            </button>
          </div>
        </form>
      }

      @if (!collapsed()) {
        @if (ctrl().isTreeDragging()) {
          <div
            class="root-drop-zone"
            [class.drag-over]="ctrl().dragOverFolderId() === '__root__'"
            (dragover)="ctrl().onFolderDragOver($event, '__root__')"
            (dragleave)="ctrl().onFolderDragLeave($event, '__root__')"
            (drop)="ctrl().onDropToFolder($event, null)"
          >
            @if (ctrl().draggingItemCount() > 1) {
              Drop here to move {{ ctrl().draggingItemCount() }} items to root (no folder)
            } @else {
              Drop here to move to root (no folder)
            }
          </div>
        }

        @if (notesLoadError() && ctrl().noteTreeRows().length === 0) {
          <div class="rail-empty rail-error" role="alert">
            <div>Could not load notes</div>
            <button type="button" class="sm tiny-btn" (click)="retryLoad.emit()">Retry</button>
          </div>
        } @else if (ctrl().noteTreeRows().length === 0) {
          <div class="rail-empty muted">
            @if (ctrl().filterText.trim()) {
              {{ noMatchLabel() }}
            } @else if (activeProjectId()) {
              <div>No notes in this project yet.</div>
              <div class="rail-empty-actions">
                <button type="button" class="ghost sm tiny-btn" (click)="showAllNotes.emit()">Show all notes</button>
                <button type="button" class="ghost sm tiny-btn" (click)="ctrl().toggleCreateNote(null)">+ Note</button>
              </div>
            } @else {
              {{ emptyLabel() }}
            }
          </div>
        } @else {
          <div class="group-list note-tree" role="tree" aria-multiselectable="true" [attr.aria-label]="treeAriaLabel()">
            @for (row of ctrl().noteTreeRows(); track row.key) {
              @if (row.kind === 'folder') {
                @let f = row.folder;
                <div
                  class="folder-item"
                  role="treeitem"
                  [attr.aria-level]="row.depth + 1"
                  [attr.aria-expanded]="!ctrl().collapsedFolderIds().has(f.id)"
                  [attr.aria-selected]="ctrl().isTreeRowSelected(row.key)"
                  [class.selected]="ctrl().isTreeRowSelected(row.key)"
                  [class.drag-over]="ctrl().dragOverFolderId() === f.id"
                  [style.padding-left.px]="4 + row.depth * 14"
                  draggable="true"
                  (dragstart)="ctrl().onFolderDragStart($event, f.id, row.key)"
                  (dragend)="ctrl().clearNoteDrag()"
                  (dragover)="ctrl().onFolderDragOver($event, f.id)"
                  (dragleave)="ctrl().onFolderDragLeave($event, f.id)"
                  (drop)="ctrl().onDropToFolder($event, f.id)"
                >
                  @if (ctrl().renamingFolderId() === f.id) {
                    <form
                      class="folder-rename-form"
                      lkFocusTrap
                      [trapEscape]="true"
                      (escapeClose)="ctrl().cancelRenameFolder()"
                      (ngSubmit)="ctrl().submitRenameFolder(f.id)"
                    >
                      <input
                        type="text"
                        [(ngModel)]="ctrl().renameFolderName"
                        name="renameFolderName"
                        class="filter-input"
                        placeholder="Folder name…"
                        aria-label="Rename folder"
                        data-autofocus
                      />
                      <div class="row between">
                        <button type="button" class="ghost sm tiny-btn" (click)="ctrl().cancelRenameFolder()">Cancel</button>
                        <button type="submit" class="primary sm tiny-btn" [disabled]="!ctrl().renameFolderName.trim() || ctrl().renamingFolderBusy()">Save</button>
                      </div>
                    </form>
                  } @else {
                    <button
                      type="button"
                      class="folder-row-btn"
                      (click)="ctrl().onFolderRowClick($event, row)"
                      (dblclick)="ctrl().startRenameFolder(f, $event)"
                      [title]="f.path + ' (double-click to rename; drag to move)'"
                    >
                      <span class="folder-caret">{{ ctrl().collapsedFolderIds().has(f.id) ? '▸' : '▾' }}</span>
                      <span class="folder-glyph" aria-hidden="true">📁</span>
                      <span class="folder-name">{{ f.name }}</span>
                      <span class="muted mono folder-cnt">{{ row.visibleNoteCount }}</span>
                    </button>

                    @if (ctrl().confirmDeleteFolderId() === f.id) {
                      <div class="delete-confirm">
                        <button
                          type="button"
                          class="danger sm tiny-btn"
                          [disabled]="ctrl().deletingFolderId() === f.id"
                          (click)="ctrl().deleteNoteFolder(f.id)"
                          title="Delete folder (notes move up to parent)"
                        >
                          {{ ctrl().deletingFolderId() === f.id ? '…' : 'Del' }}
                        </button>
                        <button
                          type="button"
                          class="ghost sm tiny-btn"
                          [disabled]="ctrl().deletingFolderId() === f.id"
                          (click)="ctrl().confirmDeleteFolderId.set('')"
                        >
                          ✕
                        </button>
                      </div>
                    } @else {
                      <div class="folder-actions">
                        <button
                          type="button"
                          class="ghost sm folder-act-btn"
                          (click)="ctrl().toggleCreateNote(f.id)"
                          title="New note in this folder"
                          aria-label="New note in folder"
                        >
                          +
                        </button>
                        <button
                          type="button"
                          class="ghost sm folder-act-btn"
                          (click)="ctrl().toggleCreateFolder(f.id)"
                          title="New subfolder"
                          aria-label="New subfolder"
                        >
                          ⊞
                        </button>
                        <button
                          type="button"
                          class="ghost sm folder-act-btn"
                          (click)="ctrl().startRenameFolder(f, $event)"
                          title="Rename folder"
                          aria-label="Rename folder"
                        >
                          ✎
                        </button>
                        <button
                          type="button"
                          class="ghost sm chat-del"
                          (click)="ctrl().confirmDeleteFolderId.set(f.id)"
                          title="Delete folder (keeps notes)"
                          aria-label="Delete folder"
                        >
                          ×
                        </button>
                      </div>
                    }
                  }
                </div>
              } @else {
                @let n = row.note;
                @let isActive = ctrl().isNoteRowActive(String(n['slug']));
                <div
                  class="note-item"
                  role="treeitem"
                  [attr.aria-level]="row.depth + 1"
                  [attr.aria-selected]="ctrl().isTreeRowSelected(row.key)"
                  [style.padding-left.px]="4 + row.depth * 14"
                  [class.active]="isActive"
                  [class.selected]="ctrl().isTreeRowSelected(row.key)"
                  draggable="true"
                  (dragstart)="ctrl().onNoteDragStart($event, String(n['slug']), row.key)"
                  (dragend)="ctrl().clearNoteDrag()"
                >
                  <button
                    type="button"
                    class="note-row"
                    [attr.aria-current]="isActive ? 'true' : null"
                    [class.active]="isActive"
                    (click)="ctrl().onNoteRowClick($event, row)"
                  >
                    <div class="note-row-title">{{ n['title'] || n['slug'] }}</div>
                    <div class="note-row-meta">
                      <span class="muted">{{ formatShortDate(String(n['updated_at'] || '')) }}</span>
                      @if (ctrl().filterText.trim() && n['folder_path']) {
                        <span class="folder-pill" [title]="String(n['folder_path'])">{{ n['folder_path'] }}</span>
                      }
                      @if (showResearchBadges() && n['owner'] === 'agent') {
                        <span class="mark-pill" data-tone="ai" title="AI-drafted note (edit or approve to promote to yours)">AI</span>
                      }
                      @if (ctrl().unsaved.has(String(n['slug']))) {
                        <span class="mark-pill" data-tone="warn" title="Unsaved local changes pending retry">Unsaved</span>
                      }
                      @if (showResearchBadges() && !activeProjectId() && n['project_title']) {
                        <span class="project-pill" title="Synthesis project">{{ n['project_title'] }}</span>
                      }
                      @if (showResearchBadges() && noteMarksList()(n).length > 0) {
                        <span class="mark-pill" [attr.data-tone]="noteMarkTone()(n)">
                          {{ noteMarksList()(n).length }} {{ noteMarksList()(n).length === 1 ? 'mark' : 'marks' }}
                        </span>
                      }
                    </div>
                  </button>

                  @if (ctrl().confirmDeleteNoteSlug() === String(n['slug'])) {
                    <div class="delete-confirm">
                      <button
                        type="button"
                        class="danger sm tiny-btn"
                        [disabled]="ctrl().deletingNoteSlug() === String(n['slug'])"
                        (click)="ctrl().deleteNoteFromSidebar(String(n['slug']))"
                      >
                        {{ ctrl().deletingNoteSlug() === String(n['slug']) ? '…' : 'Del' }}
                      </button>
                      <button
                        type="button"
                        class="ghost sm tiny-btn"
                        [disabled]="ctrl().deletingNoteSlug() === String(n['slug'])"
                        (click)="ctrl().confirmDeleteNoteSlug.set('')"
                      >
                        ✕
                      </button>
                    </div>
                  } @else {
                    <button
                      type="button"
                      class="ghost sm chat-del"
                      (click)="ctrl().confirmDeleteNoteSlug.set(String(n['slug']))"
                      aria-label="Delete note"
                      title="Delete note"
                    >
                      ×
                    </button>
                  }
                </div>
              }
            }
          </div>
        }
      }
    </section>
  `,
  styles: [`
    :host { display: block; }
    .rail-group { display: flex; flex-direction: column; gap: 0.25rem; }
    .group-head { padding: 0.1rem 0.15rem; align-items: center; }
    .group-head-actions { gap: 0.15rem; }
    .sec-lbl {
      font-size: 0.7rem;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
    }
    .group-toggle {
      display: inline-flex;
      align-items: center;
      gap: 0.28rem;
      min-height: 22px;
      padding: 0.05rem 0.2rem;
      border: 0;
      background: transparent;
      color: var(--muted);
    }
    .group-toggle:hover { color: var(--text); }
    .chev { font-size: 0.75rem; width: 10px; }
    .tiny-btn { min-height: 22px; padding: 0.06rem 0.38rem; font-size: 0.72rem; }
    .filter-input { width: 100%; min-height: 28px; font-size: 0.82rem; }
    .inline-create {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      padding: 0.45rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .group-list { display: flex; flex-direction: column; gap: 2px; }
    .rail-empty { padding: 0.55rem 0.4rem; text-align: center; font-size: 0.79rem; display: flex; flex-direction: column; align-items: center; gap: 0.35rem; }
    .rail-error { color: var(--danger-fg); background: var(--danger-bg); border-radius: var(--radius-sm); }
    .rail-empty-actions { display: flex; align-items: center; justify-content: center; gap: 0.35rem; flex-wrap: wrap; }

    .root-drop-zone {
      margin-bottom: 0.3rem;
      padding: 0.32rem 0.45rem;
      border: 1px dashed var(--border);
      border-radius: var(--radius-sm);
      font-size: 0.72rem;
      color: var(--muted);
      text-align: center;
    }
    .root-drop-zone.drag-over {
      border-color: var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
    }

    .folder-item {
      display: flex;
      align-items: center;
      gap: 0.15rem;
      border-radius: var(--radius-sm);
      border: 1px solid transparent;
      min-height: 28px;
      padding-right: 0.14rem;
    }
    .folder-item:hover { background: var(--hover); }
    .folder-item.selected { background: var(--accent-soft); border-color: var(--accent); }
    .folder-item.drag-over { background: var(--accent-soft); border-color: var(--accent); }
    .folder-row-btn {
      flex: 1 1 auto;
      min-width: 0;
      min-height: 26px;
      display: flex;
      align-items: center;
      gap: 0.25rem;
      padding: 0.18rem 0.2rem;
      border: 0;
      background: transparent;
      text-align: left;
      font-size: 0.8rem;
      font-weight: 600;
      color: var(--text);
    }
    .folder-row-btn:hover { background: transparent; }
    .folder-caret { width: 11px; flex: 0 0 11px; color: var(--muted); font-size: 0.72rem; }
    .folder-glyph { font-size: 0.78rem; flex: 0 0 auto; }
    .folder-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1 1 auto; }
    .folder-cnt { font-size: 0.68rem; flex: 0 0 auto; }
    .folder-actions { display: none; align-items: center; gap: 1px; flex: 0 0 auto; }
    .folder-item:hover .folder-actions,
    .folder-item:focus-within .folder-actions { display: flex; }
    .folder-item:hover .chat-del,
    .folder-item:focus-within .chat-del { opacity: 1; }
    .folder-act-btn { min-width: 20px; min-height: 20px; padding: 0; font-size: 0.78rem; color: var(--muted); }
    .folder-act-btn:hover { color: var(--accent); background: var(--accent-soft); }
    .folder-rename-form {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
      padding: 0.25rem;
    }

    .note-item {
      display: flex;
      align-items: center;
      gap: 0.2rem;
      border-radius: var(--radius-sm);
      border: 1px solid transparent;
      padding: 0.06rem 0.16rem 0.06rem 0.06rem;
    }
    .note-item:hover { background: var(--hover); }
    .note-item.active { background: var(--accent-soft); border-color: var(--border); }
    .note-item.selected { background: var(--accent-soft); border-color: var(--accent); }
    .note-item:hover .chat-del, .note-item:focus-within .chat-del { opacity: 1; }
    .note-row {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.16rem;
      padding: 0.36rem 0.42rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      text-align: left;
      white-space: normal;
      min-height: 0;
    }
    .note-row:hover { background: transparent; }
    .note-row-title {
      font-size: 0.83rem;
      font-weight: 560;
      color: var(--text);
      line-height: 1.28;
      width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .note-item.active .note-row-title, .note-row.active .note-row-title { color: var(--accent); }
    .note-row-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      gap: 0.3rem;
      font-size: 0.71rem;
    }
    .project-pill {
      padding: 0.03rem 0.36rem;
      border-radius: 999px;
      font-size: 0.67rem;
      font-weight: 550;
      background: var(--accent-soft);
      color: var(--accent);
      max-width: 95px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .folder-pill {
      padding: 0.03rem 0.34rem;
      border-radius: 4px;
      font-size: 0.66rem;
      background: var(--surface-2);
      color: var(--muted);
      max-width: 110px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mark-pill {
      padding: 0.03rem 0.38rem;
      border-radius: 999px;
      font-size: 0.68rem;
      font-weight: 600;
      background: var(--surface-2);
      color: var(--muted);
    }
    .mark-pill[data-tone='ok'] { background: var(--ok-bg); color: var(--ok-fg); }
    .mark-pill[data-tone='warn'] { background: var(--warn-bg); color: var(--warn-fg); }
    .mark-pill[data-tone='danger'] { background: var(--danger-bg); color: var(--danger-fg); }
    .mark-pill[data-tone='ai'] { background: var(--ai-bg); color: var(--ai-fg); }
    .chat-del {
      flex: 0 0 auto;
      min-width: 22px;
      min-height: 22px;
      padding: 0;
      font-size: 0.85rem;
      opacity: 0.5;
    }
    .chat-del:hover { color: var(--danger-fg); background: var(--danger-bg); }
    .delete-confirm { display: flex; align-items: center; gap: 2px; flex: 0 0 auto; }
  `],
})
export class NoteTreeSectionComponent {
  readonly String = String;

  readonly ctrl = input.required<NoteTreeController>();
  readonly collapsible = input<boolean>(false);
  readonly collapsed = input<boolean>(false);
  readonly notesLoadError = input<string>('');
  readonly activeProjectId = input<string>('');
  readonly showResearchBadges = input<boolean>(false);
  readonly emptyLabel = input<string>('No notes yet.');
  readonly noMatchLabel = input<string>('No matching notes.');
  readonly treeAriaLabel = input<string>('Notes and folders');
  readonly noteMarksList = input<(n: Record<string, unknown>) => Record<string, unknown>[]>(() => []);
  readonly noteMarkTone = input<(n: Record<string, unknown>) => string>(() => '');

  readonly collapsedChange = output<boolean>();
  readonly retryLoad = output<void>();
  readonly showAllNotes = output<void>();

  formatShortDate(iso: string): string {
    return formatWhen(iso);
  }
}

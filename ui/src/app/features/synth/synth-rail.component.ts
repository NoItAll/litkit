import { Component, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FocusTrapDirective } from '../../core/focus-trap';
import { SynthStore } from './synth.store';

@Component({
  selector: 'lk-synth-rail',
  standalone: true,
  imports: [FormsModule, FocusTrapDirective],
  template: `
    <aside class="synth-rail" aria-label="Synth, notes, and annotations">
      <div class="rail-head-bar">
        <div class="seg grow-seg" role="tablist" aria-label="Workspace or Annotations">
          <button
            type="button"
            role="tab"
            [attr.aria-selected]="store.sidebarMode() === 'workspace'"
            [class.active]="store.sidebarMode() === 'workspace'"
            (click)="store.setSidebarMode('workspace')"
          >
            Workspace
          </button>
          <button
            type="button"
            role="tab"
            [attr.aria-selected]="store.sidebarMode() === 'highlights'"
            [class.active]="store.sidebarMode() === 'highlights'"
            (click)="store.setSidebarMode('highlights')"
          >
            Annotations
          </button>
        </div>
        <button
          type="button"
          class="ghost sm icon-btn"
          (click)="store.railCollapsed.set(true)"
          aria-label="Collapse sidebar"
          title="Collapse sidebar"
        >
          «
        </button>
      </div>

      @if (store.sidebarMode() === 'workspace') {
        <div class="proj-section">
          <div class="row between proj-head">
            <span class="sec-lbl">Projects</span>
            <button type="button" class="ghost sm tiny-btn" (click)="store.newProjectOpen.set(!store.newProjectOpen())">
              {{ store.newProjectOpen() ? '✕' : '+ Project' }}
            </button>
          </div>

          @if (store.newProjectOpen()) {
            <form
              class="proj-create"
              lkFocusTrap
              [trapEscape]="true"
              (escapeClose)="store.newProjectOpen.set(false)"
              (ngSubmit)="store.createProject()"
            >
              <input
                type="text"
                [(ngModel)]="store.newProjectTitle"
                name="npTitle"
                placeholder="Project title…"
                class="filter-input"
                required
                data-autofocus
              />
              <input
                type="text"
                [(ngModel)]="store.newProjectDesc"
                name="npDesc"
                placeholder="Goal / description (optional)"
                class="filter-input"
              />
              @if (store.collections().length > 0) {
                <div class="proj-col-picks">
                  @for (c of store.collections(); track c['id']) {
                    <button
                      type="button"
                      class="pill tiny-proj-pill"
                      [class.active]="store.newProjectCols().has(String(c['name']))"
                      (click)="store.toggleNewProjectCol(String(c['name']))"
                    >
                      {{ c['path'] || c['name'] }}
                    </button>
                  }
                </div>
              }
              <div class="row between">
                <button type="button" class="ghost sm tiny-btn" (click)="store.newProjectOpen.set(false)">Cancel</button>
                <button type="submit" class="primary sm tiny-btn" [disabled]="!store.newProjectTitle.trim() || store.creatingProject()">
                  {{ store.creatingProject() ? 'Creating…' : 'Create' }}
                </button>
              </div>
            </form>
          }

          <div class="proj-list">
            <button
              type="button"
              class="proj-item"
              [class.active]="store.activeProjectId() === ''"
              (click)="store.selectProject('')"
            >
              <span class="proj-name">All Workspace</span>
              <span class="muted mono proj-cnt">{{ store.notes().length + store.chats().length }}</span>
            </button>
            @for (pr of store.projects(); track pr['id']) {
              <div class="proj-item-row" [class.active]="store.activeProjectId() === String(pr['id'])">
                <button type="button" class="proj-item grow" (click)="store.selectProject(String(pr['id']))">
                  <span class="proj-name">{{ pr['title'] }}</span>
                  <span class="muted mono proj-cnt">{{ store.projectItemCount(pr) }}</span>
                </button>
                @if (store.confirmDeleteProjectId() === String(pr['id'])) {
                  <button type="button" class="danger sm tiny-btn" (click)="store.deleteProject(String(pr['id']))">Del</button>
                  <button type="button" class="ghost sm tiny-btn" (click)="store.confirmDeleteProjectId.set('')">✕</button>
                } @else {
                  <button type="button" class="ghost sm chat-del" (click)="store.confirmDeleteProjectId.set(String(pr['id']))" title="Delete project">×</button>
                }
              </div>
            }
          </div>
        </div>

        <div class="rail-filter">
          <input
            type="search"
            [ngModel]="store.railFilter()"
            (ngModelChange)="store.railFilter.set($event)"
            name="railFilter"
            placeholder="Filter notes &amp; chats…"
            class="filter-input"
            aria-label="Filter notes and chats"
          />
        </div>

        <div class="rail-scroll">
          <section class="rail-group">
            <div class="row between group-head">
              <button type="button" class="group-toggle" (click)="store.notesCollapsed.set(!store.notesCollapsed())">
                <span class="chev">{{ store.notesCollapsed() ? '▸' : '▾' }}</span>
                <span class="sec-lbl">Notes ({{ store.filteredNotes().length }})</span>
              </button>
              <div class="row group-head-actions">
                <button
                  type="button"
                  class="ghost sm tiny-btn"
                  title="New folder"
                  (click)="store.toggleCreateFolder(null)"
                >
                  {{ store.creatingFolderOpen() ? '✕' : '+ Folder' }}
                </button>
                <button type="button" class="ghost sm tiny-btn" (click)="store.toggleSidebarCreateNote(null)">
                  {{ store.creatingNoteOpen() ? '✕' : '+ Note' }}
                </button>
              </div>
            </div>

            @if (store.creatingFolderOpen()) {
              <form
                class="inline-create"
                lkFocusTrap
                [trapEscape]="true"
                (escapeClose)="store.creatingFolderOpen.set(false)"
                (ngSubmit)="store.createNoteFolder()"
              >
                <input
                  type="text"
                  [(ngModel)]="store.newFolderName"
                  name="newFolderName"
                  placeholder="Folder name…"
                  class="filter-input"
                  data-autofocus
                />
                @if (store.noteFolders().length > 0) {
                  <select
                    [(ngModel)]="store.newFolderParentId"
                    name="newFolderParent"
                    class="filter-input"
                    aria-label="Parent folder"
                  >
                    <option value="">Top-level folder</option>
                    @for (f of store.noteFolders(); track f.id) {
                      <option [value]="f.id">Inside: {{ f.path }}</option>
                    }
                  </select>
                }
                <div class="row between">
                  <button type="button" class="ghost sm tiny-btn" (click)="store.creatingFolderOpen.set(false)">Cancel</button>
                  <button type="submit" class="primary sm tiny-btn" [disabled]="!store.newFolderName.trim() || store.creatingFolderBusy()">
                    {{ store.creatingFolderBusy() ? 'Creating…' : 'Create' }}
                  </button>
                </div>
              </form>
            }

            @if (store.creatingNoteOpen()) {
              <form
                class="inline-create"
                lkFocusTrap
                [trapEscape]="true"
                (escapeClose)="store.creatingNoteOpen.set(false)"
                (ngSubmit)="store.createSidebarNote()"
              >
                <input
                  type="text"
                  [(ngModel)]="store.newSidebarNoteTitle"
                  name="newNoteTitle"
                  placeholder="Note title…"
                  class="filter-input"
                  data-autofocus
                />
                @if (store.noteFolders().length > 0) {
                  <select
                    [(ngModel)]="store.newSidebarNoteFolderId"
                    name="newNoteFolder"
                    class="filter-input"
                    aria-label="Note folder"
                  >
                    <option value="">No folder (root)</option>
                    @for (f of store.noteFolders(); track f.id) {
                      <option [value]="f.id">{{ f.path }}</option>
                    }
                  </select>
                }
                <div class="row between">
                  <button type="button" class="ghost sm tiny-btn" (click)="store.creatingNoteOpen.set(false)">Cancel</button>
                  <button type="submit" class="primary sm tiny-btn" [disabled]="!store.newSidebarNoteTitle.trim() || store.creatingNoteBusy()">
                    {{ store.creatingNoteBusy() ? 'Creating…' : 'Create' }}
                  </button>
                </div>
              </form>
            }

            @if (!store.notesCollapsed()) {
              @if (store.isTreeDragging()) {
                <div
                  class="root-drop-zone"
                  [class.drag-over]="store.dragOverFolderId() === '__root__'"
                  (dragover)="store.onFolderDragOver($event, '__root__')"
                  (dragleave)="store.onFolderDragLeave($event, '__root__')"
                  (drop)="store.onDropToFolder($event, null)"
                >
                  @if (store.draggingItemCount() > 1) {
                    Drop here to move {{ store.draggingItemCount() }} items to root (no folder)
                  } @else {
                    Drop here to move to root (no folder)
                  }
                </div>
              }

              @if (store.notesLoadError() && store.noteTreeRows().length === 0) {
                <div class="rail-empty rail-error" role="alert">
                  <div>Could not load notes</div>
                  <button type="button" class="sm tiny-btn" (click)="store.reloadNotesOnly()">Retry</button>
                </div>
              } @else if (store.noteTreeRows().length === 0) {
                <div class="rail-empty muted">
                  @if (store.railFilter().trim()) {
                    No matching notes.
                  } @else if (store.activeProjectId()) {
                    <div>No notes in this project yet.</div>
                    <div class="rail-empty-actions">
                      <button type="button" class="ghost sm tiny-btn" (click)="store.selectProject('')">Show all notes</button>
                      <button type="button" class="ghost sm tiny-btn" (click)="store.toggleSidebarCreateNote(null)">+ Note</button>
                    </div>
                  } @else {
                    No notes yet.
                  }
                </div>
              } @else {
                <div class="group-list note-tree" role="tree" aria-multiselectable="true" aria-label="Notes and folders">
                  @for (row of store.noteTreeRows(); track row.key) {
                    @if (row.kind === 'folder') {
                      @let f = row.folder;
                      <div
                        class="folder-item"
                        role="treeitem"
                        [attr.aria-level]="row.depth + 1"
                        [attr.aria-expanded]="!store.collapsedFolderIds().has(f.id)"
                        [attr.aria-selected]="store.isTreeRowSelected(row.key)"
                        [class.selected]="store.isTreeRowSelected(row.key)"
                        [class.drag-over]="store.dragOverFolderId() === f.id"
                        [style.padding-left.px]="4 + row.depth * 14"
                        draggable="true"
                        (dragstart)="store.onFolderDragStart($event, f.id, row.key)"
                        (dragend)="store.clearNoteDrag()"
                        (dragover)="store.onFolderDragOver($event, f.id)"
                        (dragleave)="store.onFolderDragLeave($event, f.id)"
                        (drop)="store.onDropToFolder($event, f.id)"
                      >
                        @if (store.renamingFolderId() === f.id) {
                          <form
                            class="folder-rename-form"
                            lkFocusTrap
                            [trapEscape]="true"
                            (escapeClose)="store.cancelRenameFolder()"
                            (ngSubmit)="store.submitRenameFolder(f.id)"
                          >
                            <input
                              type="text"
                              [(ngModel)]="store.renameFolderName"
                              name="renameFolderName"
                              class="filter-input"
                              placeholder="Folder name…"
                              aria-label="Rename folder"
                              data-autofocus
                            />
                            <div class="row between">
                              <button type="button" class="ghost sm tiny-btn" (click)="store.cancelRenameFolder()">Cancel</button>
                              <button type="submit" class="primary sm tiny-btn" [disabled]="!store.renameFolderName.trim() || store.renamingFolderBusy()">Save</button>
                            </div>
                          </form>
                        } @else {
                          <button
                            type="button"
                            class="folder-row-btn"
                            (click)="store.onFolderRowClick($event, row)"
                            (dblclick)="store.startRenameFolder(f, $event)"
                            [title]="f.path + ' (double-click to rename; drag to move)'"
                          >
                            <span class="folder-caret">{{ store.collapsedFolderIds().has(f.id) ? '▸' : '▾' }}</span>
                            <span class="folder-glyph" aria-hidden="true">📁</span>
                            <span class="folder-name">{{ f.name }}</span>
                            <span class="muted mono folder-cnt">{{ row.visibleNoteCount }}</span>
                          </button>

                          @if (store.confirmDeleteFolderId() === f.id) {
                            <div class="delete-confirm">
                              <button
                                type="button"
                                class="danger sm tiny-btn"
                                [disabled]="store.deletingFolderId() === f.id"
                                (click)="store.deleteNoteFolder(f.id)"
                                title="Delete folder (notes move up to parent)"
                              >
                                {{ store.deletingFolderId() === f.id ? '…' : 'Del' }}
                              </button>
                              <button
                                type="button"
                                class="ghost sm tiny-btn"
                                [disabled]="store.deletingFolderId() === f.id"
                                (click)="store.confirmDeleteFolderId.set('')"
                              >
                                ✕
                              </button>
                            </div>
                          } @else {
                            <div class="folder-actions">
                              <button
                                type="button"
                                class="ghost sm folder-act-btn"
                                (click)="store.toggleSidebarCreateNote(f.id)"
                                title="New note in this folder"
                                aria-label="New note in folder"
                              >
                                +
                              </button>
                              <button
                                type="button"
                                class="ghost sm folder-act-btn"
                                (click)="store.toggleCreateFolder(f.id)"
                                title="New subfolder"
                                aria-label="New subfolder"
                              >
                                ⊞
                              </button>
                              <button
                                type="button"
                                class="ghost sm folder-act-btn"
                                (click)="store.startRenameFolder(f, $event)"
                                title="Rename folder"
                                aria-label="Rename folder"
                              >
                                ✎
                              </button>
                              <button
                                type="button"
                                class="ghost sm chat-del"
                                (click)="store.confirmDeleteFolderId.set(f.id)"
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
                      <div
                        class="note-item"
                        role="treeitem"
                        [attr.aria-level]="row.depth + 1"
                        [attr.aria-selected]="store.isTreeRowSelected(row.key)"
                        [style.padding-left.px]="4 + row.depth * 14"
                        [class.active]="rightPaneMode() === 'note' && activeNoteSlug() === String(n['slug']) && stageView() !== 'chat'"
                        [class.selected]="store.isTreeRowSelected(row.key)"
                        draggable="true"
                        (dragstart)="store.onNoteDragStart($event, String(n['slug']), row.key)"
                        (dragend)="store.clearNoteDrag()"
                      >
                        <button
                          type="button"
                          class="note-row"
                          [attr.aria-current]="rightPaneMode() === 'note' && activeNoteSlug() === String(n['slug']) && stageView() !== 'chat' ? 'true' : null"
                          [class.active]="rightPaneMode() === 'note' && activeNoteSlug() === String(n['slug']) && stageView() !== 'chat'"
                          (click)="store.onNoteRowClick($event, row)"
                        >
                          <div class="note-row-title">{{ n['title'] || n['slug'] }}</div>
                          <div class="note-row-meta">
                            <span class="muted">{{ store.formatShortDate(String(n['updated_at'] || '')) }}</span>
                            @if (store.railFilter().trim() && n['folder_path']) {
                              <span class="folder-pill" [title]="String(n['folder_path'])">{{ n['folder_path'] }}</span>
                            }
                            @if (n['owner'] === 'agent') {
                              <span class="mark-pill" data-tone="ai" title="AI-drafted note (edit or approve to promote to yours)">AI</span>
                            }
                            @if (store.unsaved.has(String(n['slug']))) {
                              <span class="mark-pill" data-tone="warn" title="Unsaved local changes pending retry">Unsaved</span>
                            }
                            @if (!store.activeProjectId() && n['project_title']) {
                              <span class="project-pill" title="Synthesis project">{{ n['project_title'] }}</span>
                            }
                            @if (store.noteMarksList(n).length > 0) {
                              <span class="mark-pill" [attr.data-tone]="store.noteMarkTone(n)">
                                {{ store.noteMarksList(n).length }} {{ store.noteMarksList(n).length === 1 ? 'mark' : 'marks' }}
                              </span>
                            }
                          </div>
                        </button>

                        @if (store.confirmDeleteNoteSlug() === String(n['slug'])) {
                          <div class="delete-confirm">
                            <button
                              type="button"
                              class="danger sm tiny-btn"
                              [disabled]="store.deletingNoteSlug() === String(n['slug'])"
                              (click)="store.deleteNoteFromSidebar(String(n['slug']))"
                            >
                              {{ store.deletingNoteSlug() === String(n['slug']) ? '…' : 'Del' }}
                            </button>
                            <button
                              type="button"
                              class="ghost sm tiny-btn"
                              [disabled]="store.deletingNoteSlug() === String(n['slug'])"
                              (click)="store.confirmDeleteNoteSlug.set('')"
                            >
                              ✕
                            </button>
                          </div>
                        } @else {
                          <button
                            type="button"
                            class="ghost sm chat-del"
                            (click)="store.confirmDeleteNoteSlug.set(String(n['slug']))"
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

          <section class="rail-group">
            <div class="row between group-head">
              <button type="button" class="group-toggle" (click)="store.chatsCollapsed.set(!store.chatsCollapsed())">
                <span class="chev">{{ store.chatsCollapsed() ? '▸' : '▾' }}</span>
                <span class="sec-lbl">Chats ({{ store.filteredChats().length }})</span>
              </button>
              <button type="button" class="ghost sm tiny-btn" [disabled]="store.creatingChat()" (click)="store.createBlankChat()">
                + Chat
              </button>
            </div>

            @if (!store.chatsCollapsed()) {
              @if (store.filteredChats().length === 0) {
                <div class="rail-empty muted">
                  @if (store.railFilter().trim()) {
                    No matching chats.
                  } @else if (store.activeProjectId()) {
                    <div>No chats in this project yet.</div>
                    <div class="rail-empty-actions">
                      <button type="button" class="ghost sm tiny-btn" (click)="store.selectProject('')">Show all chats</button>
                    </div>
                  } @else {
                    No Synth chats yet.
                  }
                </div>
              } @else {
                <div class="group-list" role="list" aria-label="Saved Synth chats">
                  @for (ch of store.filteredChats(); track ch['id']) {
                    <div
                      class="chat-item"
                      role="listitem"
                      [class.active]="store.activeChatId() === String(ch['id']) && stageView() !== 'note'"
                    >
                      @if (store.renamingChatId() === String(ch['id'])) {
                        <form
                          class="chat-rename-form"
                          lkFocusTrap
                          [trapEscape]="true"
                          (escapeClose)="store.cancelRenameChat()"
                          (ngSubmit)="store.submitRenameChat(String(ch['id']))"
                        >
                          <input
                            type="text"
                            [(ngModel)]="store.renameChatTitle"
                            name="renameChatTitle"
                            class="filter-input"
                            placeholder="Chat title…"
                            aria-label="Chat title"
                            data-autofocus
                          />
                          <div class="row between">
                            <button type="button" class="ghost sm tiny-btn" (click)="store.cancelRenameChat()">Cancel</button>
                            <button
                              type="submit"
                              class="primary sm tiny-btn"
                              [disabled]="!store.renameChatTitle.trim() || store.renamingChatBusy()"
                            >
                              Save
                            </button>
                          </div>
                        </form>
                      } @else {
                        <button
                          type="button"
                          class="chat-select"
                          [attr.aria-current]="store.activeChatId() === String(ch['id']) ? 'true' : null"
                          (click)="store.selectChat(String(ch['id']))"
                          (dblclick)="store.startRenameChat(ch, $event)"
                          title="Double-click to rename chat"
                        >
                          <span class="chat-title">{{ ch['title'] || 'Synth session' }}</span>
                          <span class="chat-meta muted">{{ store.chatMetaSummary(ch) }}</span>
                        </button>

                        @if (store.confirmDeleteChatId() === String(ch['id'])) {
                          <div class="delete-confirm">
                            <button type="button" class="danger sm tiny-btn" (click)="store.deleteChat(String(ch['id']))">Del</button>
                            <button type="button" class="ghost sm tiny-btn" (click)="store.confirmDeleteChatId.set('')">✕</button>
                          </div>
                        } @else {
                          <button
                            type="button"
                            class="ghost sm chat-act-btn"
                            (click)="store.startRenameChat(ch, $event)"
                            aria-label="Rename chat"
                            title="Rename chat"
                          >
                            ✎
                          </button>
                          <button
                            type="button"
                            class="ghost sm chat-del"
                            (click)="store.confirmDeleteChatId.set(String(ch['id']))"
                            aria-label="Delete chat"
                            title="Delete chat"
                          >
                            ×
                          </button>
                        }
                      }
                    </div>
                  }
                </div>
              }
            }
          </section>

          <section class="rail-group">
            <div class="row between group-head">
              <button type="button" class="group-toggle" (click)="store.figuresCollapsed.set(!store.figuresCollapsed())">
                <span class="chev">{{ store.figuresCollapsed() ? '▸' : '▾' }}</span>
                <span class="sec-lbl">Figures ({{ store.filteredVisualizations().length }})</span>
              </button>
              <button
                type="button"
                class="ghost sm tiny-btn"
                (click)="store.startVizInChat()"
                title="Start a /viz visualizer subagent request in chat"
              >
                + /viz
              </button>
            </div>

            @if (!store.figuresCollapsed()) {
              @if (store.filteredVisualizations().length === 0) {
                <div class="rail-empty muted">
                  @if (store.railFilter().trim()) {
                    No matching figures.
                  } @else {
                    Type <code class="mono">/viz</code> in chat (visualizer subagent) to generate a figure from papers, notes, collections, or claims.
                  }
                </div>
              } @else {
                <div class="group-list" role="list" aria-label="Saved figures">
                  @for (vz of store.filteredVisualizations(); track String(vz['id'])) {
                    <div
                      class="note-item"
                      role="listitem"
                      [class.active]="rightPaneMode() === 'figure' && store.activeVizSlug() === String(vz['slug']) && stageView() !== 'chat'"
                    >
                      <button
                        type="button"
                        class="note-row"
                        [class.active]="rightPaneMode() === 'figure' && store.activeVizSlug() === String(vz['slug']) && stageView() !== 'chat'"
                        (click)="store.openFigureFromSidebar(String(vz['slug']))"
                      >
                        <div class="note-row-title">{{ vz['title'] || vz['slug'] }}</div>
                        <div class="note-row-meta">
                          <span class="muted mono">{{ vz['slug'] }}</span>
                          @if (vz['owner'] === 'human') {
                            <span class="mark-pill" title="Human-owned figure (agent refinements require 1-click Apply)">Human</span>
                          } @else {
                            <span class="mark-pill" data-tone="ai">AI</span>
                          }
                        </div>
                      </button>
                      <button
                        type="button"
                        class="ghost sm chat-act-btn"
                        (click)="store.attachRefToCurrentChat('viz:' + String(vz['slug']))"
                        title="Link figure to chat to refine it"
                        aria-label="Link figure to chat"
                      >
                        +
                      </button>
                    </div>
                  }
                </div>
              }
            }
          </section>

          @if (store.filteredReaderChats().length > 0) {
            <section class="rail-group">
              <div class="row between group-head">
                <button type="button" class="group-toggle" (click)="store.readerChatsCollapsed.set(!store.readerChatsCollapsed())">
                  <span class="chev">{{ store.readerChatsCollapsed() ? '▸' : '▾' }}</span>
                  <span class="sec-lbl">Source Chats ({{ store.filteredReaderChats().length }})</span>
                </button>
              </div>

              @if (!store.readerChatsCollapsed()) {
                <div class="group-list" role="listbox" aria-label="Past source chats">
                  @for (rc of store.filteredReaderChats(); track rc['id']) {
                    <button
                      type="button"
                      class="chat-item chat-select"
                      role="option"
                      [class.active]="store.activeChatId() === String(rc['id'])"
                      [attr.aria-selected]="store.activeChatId() === String(rc['id'])"
                      (click)="store.openPaperChat(rc)"
                    >
                      <span class="chat-title">{{ store.readerChatTitle(rc) }}</span>
                      <span class="chat-meta muted">{{ store.readerChatSummary(rc) }}</span>
                    </button>
                  }
                </div>
              }
            </section>
          }

          @if (store.activeProjectId() || store.projectItems().length > 0) {
            <section class="rail-group">
              <div class="row between group-head">
                <button type="button" class="group-toggle" (click)="store.outputsCollapsed.set(!store.outputsCollapsed())">
                  <span class="chev">{{ store.outputsCollapsed() ? '▸' : '▾' }}</span>
                  <span class="sec-lbl">Saved Outputs ({{ store.projectItems().length }})</span>
                </button>
              </div>

              @if (!store.outputsCollapsed()) {
                @if (store.projectItems().length === 0) {
                  <div class="rail-empty muted">Save findings from chat replies to reuse them here.</div>
                } @else {
                  <div class="outputs-rail-list">
                    @for (it of store.projectItems(); track String(it['id'])) {
                      <div class="out-card">
                        <div class="row between">
                          <span class="mono muted out-id">{{ it['id'] }}</span>
                          <span class="chip">{{ store.kindLabel(it, store.ws.customClaimTypes()) }}</span>
                        </div>
                        <div class="out-stmt">{{ store.snippetText(String(it['statement'] || ''), 105) }}</div>
                        <div class="row out-actions">
                          <button type="button" class="ghost sm tiny-btn" (click)="store.citeModal.openItem(String(it['id']))">Inspect</button>
                          <button type="button" class="ghost sm tiny-btn" (click)="store.attachRefToCurrentChat(String(it['id']))">+ Link</button>
                          <button type="button" class="ghost sm tiny-btn" (click)="store.startFollowupFromRef(String(it['id']), String(it['id']))">Follow-up →</button>
                        </div>
                      </div>
                    }
                  </div>
                }
              }
            </section>
          }
        </div>
      } @else {
        <div class="hl-sidebar-controls">
          <label class="filter-label">
            <span class="muted">Source</span>
            <select
              [ngModel]="store.hlPaperFilter()"
              (ngModelChange)="store.hlPaperFilter.set($event)"
              name="hlPaperFilter"
              class="filter-input"
            >
              <option value="">All sources ({{ store.annotations().length }})</option>
              @for (p of store.annotationPaperOptions(); track p.sourceId) {
                <option [value]="p.sourceId">{{ p.title }} ({{ p.count }})</option>
              }
            </select>
          </label>

          <div class="color-filters" role="group" aria-label="Filter by annotation color">
            <button type="button" class="pill color-pill" [class.active]="store.hlColorFilter() === 'all'" (click)="store.hlColorFilter.set('all')">All</button>
            <button type="button" class="pill color-pill" [class.active]="store.hlColorFilter() === 'yellow'" (click)="store.hlColorFilter.set('yellow')">
              <span class="swatch swatch-yellow"></span>Yellow
            </button>
            <button type="button" class="pill color-pill" [class.active]="store.hlColorFilter() === 'green'" (click)="store.hlColorFilter.set('green')">
              <span class="swatch swatch-green"></span>Green
            </button>
            <button type="button" class="pill color-pill" [class.active]="store.hlColorFilter() === 'red'" (click)="store.hlColorFilter.set('red')">
              <span class="swatch swatch-red"></span>Red
            </button>
            <button type="button" class="pill color-pill" [class.active]="store.hlColorFilter() === 'blue'" (click)="store.hlColorFilter.set('blue')">
              <span class="swatch swatch-blue"></span>Blue
            </button>
          </div>

          <input
            type="search"
            [ngModel]="store.hlSearch()"
            (ngModelChange)="store.hlSearch.set($event)"
            name="hlSearch"
            placeholder="Search annotations…"
            class="filter-input"
            aria-label="Search annotations"
          />

          <p class="muted hl-count">
            {{ store.filteredAnnotationsCount() }} annotation{{ store.filteredAnnotationsCount() === 1 ? '' : 's' }}
          </p>
        </div>
      }
    </aside>
  `,
  styles: [`
    :host { display: block; height: 100%; min-height: 0; overflow: hidden; }
    .synth-rail {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      border-right: 1px solid var(--border);
      background: var(--surface);
      overflow: hidden;
    }
    .rail-head-bar {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.55rem 0.6rem;
      border-bottom: 1px solid var(--border);
    }
    .grow-seg { flex: 1 1 auto; display: grid; grid-template-columns: 1fr 1fr; }
    .grow-seg button { width: 100%; }
    .icon-btn { min-width: 26px; padding: 0 0.35rem; }

    .proj-section {
      padding: 0.5rem 0.6rem;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }
    .proj-head { align-items: center; }
    .sec-lbl {
      font-size: 0.7rem;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
    }
    .proj-create, .inline-create {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      padding: 0.45rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .proj-col-picks { display: flex; flex-wrap: wrap; gap: 0.2rem; max-height: 82px; overflow-y: auto; }
    .tiny-proj-pill { font-size: 0.7rem; padding: 0.08rem 0.38rem; min-height: 20px; }
    .proj-list { display: flex; flex-direction: column; gap: 2px; max-height: 132px; overflow-y: auto; }
    .proj-item-row { display: flex; align-items: center; border-radius: var(--radius-sm); }
    .proj-item-row.active, .proj-item.active { background: var(--accent-soft); color: var(--accent); }
    .proj-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.35rem;
      width: 100%;
      min-height: 26px;
      padding: 0.2rem 0.42rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      text-align: left;
      font-size: 0.8rem;
      color: inherit;
    }
    .proj-item:hover { background: var(--hover); }
    .proj-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 530; }
    .proj-cnt { font-size: 0.7rem; }

    .rail-filter {
      padding: 0.45rem 0.6rem;
      border-bottom: 1px solid var(--border);
    }
    .filter-input { width: 100%; min-height: 28px; font-size: 0.82rem; }
    .rail-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      padding: 0.35rem 0.45rem 0.75rem;
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
    }
    .rail-group { display: flex; flex-direction: column; gap: 0.25rem; }
    .group-head { padding: 0.1rem 0.15rem; align-items: center; }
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
    .group-list { display: flex; flex-direction: column; gap: 2px; }
    .rail-empty { padding: 0.55rem 0.4rem; text-align: center; font-size: 0.79rem; display: flex; flex-direction: column; align-items: center; gap: 0.35rem; }
    .rail-error { color: var(--danger-fg); background: var(--danger-bg); border-radius: var(--radius-sm); }
    .rail-empty-actions { display: flex; align-items: center; justify-content: center; gap: 0.35rem; flex-wrap: wrap; }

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
    .note-item.selected, .folder-item.selected {
      background: var(--accent-soft);
      border-color: var(--accent);
    }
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
    .group-head-actions { gap: 0.15rem; }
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
    .folder-item.drag-over {
      background: var(--accent-soft);
      border-color: var(--accent);
    }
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
    .folder-actions {
      display: none;
      align-items: center;
      gap: 1px;
      flex: 0 0 auto;
    }
    .folder-item:hover .folder-actions,
    .folder-item:focus-within .folder-actions { display: flex; }
    .folder-item:hover .chat-del,
    .folder-item:focus-within .chat-del { opacity: 1; }
    .folder-act-btn {
      min-width: 20px;
      min-height: 20px;
      padding: 0;
      font-size: 0.78rem;
      color: var(--muted);
    }
    .folder-act-btn:hover { color: var(--accent); background: var(--accent-soft); }
    .folder-rename-form {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
      padding: 0.25rem;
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

    .chat-item {
      display: flex;
      align-items: center;
      gap: 0.2rem;
      border-radius: var(--radius-sm);
      border: 1px solid transparent;
      padding: 0.08rem 0.16rem 0.08rem 0.08rem;
    }
    .chat-item:hover { background: var(--hover); }
    .chat-item.active { background: var(--accent-soft); border-color: var(--border); }
    .chat-select {
      flex: 1 1 auto;
      min-width: 0;
      min-height: 0;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.1rem;
      padding: 0.32rem 0.4rem;
      border: 0;
      background: transparent;
      text-align: left;
      white-space: normal;
    }
    .chat-select:hover { background: transparent; }
    .chat-title {
      font-size: 0.83rem;
      font-weight: 560;
      color: var(--text);
      line-height: 1.25;
      width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .chat-item.active .chat-title { color: var(--accent); }
    .chat-meta { font-size: 0.71rem; width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .chat-del, .chat-act-btn {
      flex: 0 0 auto;
      min-width: 22px;
      min-height: 22px;
      padding: 0;
      font-size: 0.85rem;
      opacity: 0.5;
    }
    .chat-item:hover .chat-del, .chat-item:hover .chat-act-btn { opacity: 1; }
    .chat-del:hover { color: var(--danger-fg); background: var(--danger-bg); }
    .chat-act-btn:hover { color: var(--accent); background: var(--accent-soft); }
    .chat-rename-form {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
      padding: 0.32rem;
    }
    .delete-confirm { display: flex; align-items: center; gap: 2px; flex: 0 0 auto; }

    .outputs-rail-list { display: flex; flex-direction: column; gap: 0.35rem; }
    .out-card {
      padding: 0.45rem 0.55rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
    }
    .out-id { font-size: 0.7rem; }
    .out-stmt { font-size: 0.77rem; line-height: 1.38; color: var(--text); }
    .out-actions { gap: 0.25rem; flex-wrap: wrap; align-items: center; }

    .hl-sidebar-controls {
      padding: 0.75rem;
      display: flex;
      flex-direction: column;
      gap: 0.55rem;
    }
    .filter-label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.78rem; }
    .color-filters { display: flex; flex-wrap: wrap; gap: 0.3rem; }
    .color-pill { font-size: 0.74rem; padding: 0.1rem 0.45rem; min-height: 24px; }
    .swatch { width: 8px; height: 8px; border-radius: 50%; display: inline-block; border: 1px solid var(--border-strong); }
    .swatch-yellow { background: #e8b800; }
    .swatch-green { background: #2aa358; }
    .swatch-red { background: #d64545; }
    .swatch-blue { background: #3b7dd8; }
    .hl-count { margin: 0.2rem 0 0; font-size: 0.78rem; }
  `],
})
export class SynthRailComponent {
  readonly store = inject(SynthStore);
  readonly String = String;
  readonly rightPaneMode = this.store.rightPaneMode;
  readonly activeNoteSlug = this.store.activeNoteSlug;
  readonly stageView = this.store.stageView;
}

import { Location } from '@angular/common';
import {
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { mergeChatMetadata } from '../../core/chat-scope';
import { CiteModalService } from '../../core/cite-modal.service';
import { EventsService } from '../../core/events.service';
import { FocusTrapDirective } from '../../core/focus-trap';
import { buildNoteTreeRows, folderDescendantIds, NoteFolderNode, NoteTreeRow } from '../../core/note-tree';
import { buildReviewRqOptions, reconcileReviewRqSelection, saveSynthesizedFinding } from '../../core/synthesis';
import { ToastService } from '../../core/toast.service';
import { extractError, kindLabel, slugify, truncateText } from '../../core/ui-utils';
import { type VizPanel, toPanels } from '../../core/viz-model';
import { UnsavedNotesService } from '../../core/unsaved-notes.service';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { ChatPanelComponent, ChatSendEvent } from '../../shared/chat-panel.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { VizViewComponent } from '../../shared/viz-view.component';
import { HighlightColor, HighlightsPaneComponent } from './highlights-pane.component';
import { NoteDevilEvent, NotePaneComponent } from './note-pane.component';

type SidebarMode = 'workspace' | 'highlights';
type StageView = 'note' | 'split' | 'chat';

interface ScopeState {
  collections: string[];
  sources: string[];
  clusters: string[];
  codebooks: string[];
  studies: string[];
  review: string;
  note_ids: string[];
  linked_refs: string[];
}

function parseScope(raw: unknown): ScopeState {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const strArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
  return {
    collections: strArr(obj['collections']),
    sources: strArr(obj['sources']),
    clusters: strArr(obj['clusters']),
    codebooks: strArr(obj['codebooks']),
    studies: strArr(obj['studies']),
    review: typeof obj['review'] === 'string' ? obj['review'].trim() : '',
    note_ids: strArr(obj['note_ids']),
    linked_refs: strArr(obj['linked_refs']),
  };
}

function serializeScope(s: ScopeState): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (s.collections.length > 0) out['collections'] = s.collections;
  if (s.sources.length > 0) out['sources'] = s.sources;
  if (s.clusters.length > 0) out['clusters'] = s.clusters;
  if (s.codebooks.length > 0) out['codebooks'] = s.codebooks;
  if (s.studies.length > 0) out['studies'] = s.studies;
  if (s.review) out['review'] = s.review;
  if (s.note_ids.length > 0) out['note_ids'] = s.note_ids;
  if (s.linked_refs.length > 0) out['linked_refs'] = s.linked_refs;
  return out;
}

@Component({
  selector: 'lk-synth',
  standalone: true,
  imports: [
    FormsModule,
    ChatPanelComponent,
    ExportMenuComponent,
    NotePaneComponent,
    HighlightsPaneComponent,
    VizViewComponent,
    FocusTrapDirective,
  ],
  template: `
    <div class="synth-workspace" [class.rail-collapsed]="railCollapsed()">
      @if (!railCollapsed()) {
        <aside class="synth-rail" aria-label="Synth, notes, and highlights">
          <div class="rail-head-bar">
            <div class="seg grow-seg" role="tablist" aria-label="Workspace or Highlights">
              <button
                type="button"
                role="tab"
                [attr.aria-selected]="sidebarMode() === 'workspace'"
                [class.active]="sidebarMode() === 'workspace'"
                (click)="setSidebarMode('workspace')"
              >
                Workspace
              </button>
              <button
                type="button"
                role="tab"
                [attr.aria-selected]="sidebarMode() === 'highlights'"
                [class.active]="sidebarMode() === 'highlights'"
                (click)="setSidebarMode('highlights')"
              >
                Highlights
              </button>
            </div>
            <button
              type="button"
              class="ghost sm icon-btn"
              (click)="railCollapsed.set(true)"
              aria-label="Collapse sidebar"
              title="Collapse sidebar"
            >
              «
            </button>
          </div>

          @if (sidebarMode() === 'workspace') {
            <div class="proj-section">
              <div class="row between proj-head">
                <span class="sec-lbl">Projects</span>
                <button type="button" class="ghost sm tiny-btn" (click)="newProjectOpen.set(!newProjectOpen())">
                  {{ newProjectOpen() ? '✕' : '+ Project' }}
                </button>
              </div>

              @if (newProjectOpen()) {
                <form
                  class="proj-create"
                  lkFocusTrap
                  [trapEscape]="true"
                  (escapeClose)="newProjectOpen.set(false)"
                  (ngSubmit)="createProject()"
                >
                  <input
                    type="text"
                    [(ngModel)]="newProjectTitle"
                    name="npTitle"
                    placeholder="Project title…"
                    class="filter-input"
                    required
                    data-autofocus
                  />
                  <input
                    type="text"
                    [(ngModel)]="newProjectDesc"
                    name="npDesc"
                    placeholder="Goal / description (optional)"
                    class="filter-input"
                  />
                  @if (collections().length > 0) {
                    <div class="proj-col-picks">
                      @for (c of collections(); track c['id']) {
                        <button
                          type="button"
                          class="pill tiny-proj-pill"
                          [class.active]="newProjectCols().has(String(c['name']))"
                          (click)="toggleNewProjectCol(String(c['name']))"
                        >
                          {{ c['path'] || c['name'] }}
                        </button>
                      }
                    </div>
                  }
                  <div class="row between">
                    <button type="button" class="ghost sm tiny-btn" (click)="newProjectOpen.set(false)">Cancel</button>
                    <button type="submit" class="primary sm tiny-btn" [disabled]="!newProjectTitle.trim() || creatingProject()">
                      {{ creatingProject() ? 'Creating…' : 'Create' }}
                    </button>
                  </div>
                </form>
              }

              <div class="proj-list">
                <button
                  type="button"
                  class="proj-item"
                  [class.active]="activeProjectId() === ''"
                  (click)="selectProject('')"
                >
                  <span class="proj-name">All Workspace</span>
                  <span class="muted mono proj-cnt">{{ notes().length + chats().length }}</span>
                </button>
                @for (pr of projects(); track pr['id']) {
                  <div class="proj-item-row" [class.active]="activeProjectId() === String(pr['id'])">
                    <button type="button" class="proj-item grow" (click)="selectProject(String(pr['id']))">
                      <span class="proj-name">{{ pr['title'] }}</span>
                      <span class="muted mono proj-cnt">{{ projectItemCount(pr) }}</span>
                    </button>
                    @if (confirmDeleteProjectId() === String(pr['id'])) {
                      <button type="button" class="danger sm tiny-btn" (click)="deleteProject(String(pr['id']))">Del</button>
                      <button type="button" class="ghost sm tiny-btn" (click)="confirmDeleteProjectId.set('')">✕</button>
                    } @else {
                      <button type="button" class="ghost sm chat-del" (click)="confirmDeleteProjectId.set(String(pr['id']))" title="Delete project">×</button>
                    }
                  </div>
                }
              </div>
            </div>

            <div class="rail-filter">
              <input
                type="search"
                [ngModel]="railFilter()"
                (ngModelChange)="railFilter.set($event)"
                name="railFilter"
                placeholder="Filter notes &amp; chats…"
                class="filter-input"
                aria-label="Filter notes and chats"
              />
            </div>

            <div class="rail-scroll">
              <section class="rail-group">
                <div class="row between group-head">
                  <button type="button" class="group-toggle" (click)="notesCollapsed.set(!notesCollapsed())">
                    <span class="chev">{{ notesCollapsed() ? '▸' : '▾' }}</span>
                    <span class="sec-lbl">Notes ({{ filteredNotes().length }})</span>
                  </button>
                  <div class="row group-head-actions">
                    <button
                      type="button"
                      class="ghost sm tiny-btn"
                      title="New folder"
                      (click)="toggleCreateFolder(null)"
                    >
                      {{ creatingFolderOpen() ? '✕' : '+ Folder' }}
                    </button>
                    <button type="button" class="ghost sm tiny-btn" (click)="toggleSidebarCreateNote(null)">
                      {{ creatingNoteOpen() ? '✕' : '+ Note' }}
                    </button>
                  </div>
                </div>

                @if (creatingFolderOpen()) {
                  <form
                    class="inline-create"
                    lkFocusTrap
                    [trapEscape]="true"
                    (escapeClose)="creatingFolderOpen.set(false)"
                    (ngSubmit)="createNoteFolder()"
                  >
                    <input
                      type="text"
                      [(ngModel)]="newFolderName"
                      name="newFolderName"
                      placeholder="Folder name…"
                      class="filter-input"
                      data-autofocus
                    />
                    @if (noteFolders().length > 0) {
                      <select
                        [(ngModel)]="newFolderParentId"
                        name="newFolderParent"
                        class="filter-input"
                        aria-label="Parent folder"
                      >
                        <option value="">Top-level folder</option>
                        @for (f of noteFolders(); track f.id) {
                          <option [value]="f.id">Inside: {{ f.path }}</option>
                        }
                      </select>
                    }
                    <div class="row between">
                      <button type="button" class="ghost sm tiny-btn" (click)="creatingFolderOpen.set(false)">Cancel</button>
                      <button type="submit" class="primary sm tiny-btn" [disabled]="!newFolderName.trim() || creatingFolderBusy()">
                        {{ creatingFolderBusy() ? 'Creating…' : 'Create' }}
                      </button>
                    </div>
                  </form>
                }

                @if (creatingNoteOpen()) {
                  <form
                    class="inline-create"
                    lkFocusTrap
                    [trapEscape]="true"
                    (escapeClose)="creatingNoteOpen.set(false)"
                    (ngSubmit)="createSidebarNote()"
                  >
                    <input
                      type="text"
                      [(ngModel)]="newSidebarNoteTitle"
                      name="newNoteTitle"
                      placeholder="Note title…"
                      class="filter-input"
                      data-autofocus
                    />
                    @if (noteFolders().length > 0) {
                      <select
                        [(ngModel)]="newSidebarNoteFolderId"
                        name="newNoteFolder"
                        class="filter-input"
                        aria-label="Note folder"
                      >
                        <option value="">No folder (root)</option>
                        @for (f of noteFolders(); track f.id) {
                          <option [value]="f.id">{{ f.path }}</option>
                        }
                      </select>
                    }
                    <div class="row between">
                      <button type="button" class="ghost sm tiny-btn" (click)="creatingNoteOpen.set(false)">Cancel</button>
                      <button type="submit" class="primary sm tiny-btn" [disabled]="!newSidebarNoteTitle.trim() || creatingNoteBusy()">
                        {{ creatingNoteBusy() ? 'Creating…' : 'Create' }}
                      </button>
                    </div>
                  </form>
                }

                @if (!notesCollapsed()) {
                  @if (draggingNoteRef() || draggingFolderId()) {
                    <div
                      class="root-drop-zone"
                      [class.drag-over]="dragOverFolderId() === '__root__'"
                      (dragover)="onFolderDragOver($event, '__root__')"
                      (dragleave)="onFolderDragLeave($event, '__root__')"
                      (drop)="onDropToFolder($event, null)"
                    >
                      Drop here to move to root (no folder)
                    </div>
                  }

                  @if (notesLoadError() && noteTreeRows().length === 0) {
                    <div class="rail-empty rail-error" role="alert">
                      <div>Could not load notes</div>
                      <button type="button" class="sm tiny-btn" (click)="reloadNotesOnly()">Retry</button>
                    </div>
                  } @else if (noteTreeRows().length === 0) {
                    <div class="rail-empty muted">
                      @if (railFilter().trim()) {
                        No matching notes.
                      } @else if (activeProjectId()) {
                        <div>No notes in this project yet.</div>
                        <div class="rail-empty-actions">
                          <button type="button" class="ghost sm tiny-btn" (click)="selectProject('')">Show all notes</button>
                          <button type="button" class="ghost sm tiny-btn" (click)="toggleSidebarCreateNote(null)">+ Note</button>
                        </div>
                      } @else {
                        No notes yet.
                      }
                    </div>
                  } @else {
                    <div class="group-list note-tree" role="tree" aria-label="Notes and folders">
                      @for (row of noteTreeRows(); track row.key) {
                        @if (row.kind === 'folder') {
                          @let f = row.folder;
                          <div
                            class="folder-item"
                            role="treeitem"
                            [attr.aria-level]="row.depth + 1"
                            [attr.aria-expanded]="!collapsedFolderIds().has(f.id)"
                            [class.drag-over]="dragOverFolderId() === f.id"
                            [style.padding-left.px]="4 + row.depth * 14"
                            draggable="true"
                            (dragstart)="onFolderDragStart($event, f.id)"
                            (dragend)="clearNoteDrag()"
                            (dragover)="onFolderDragOver($event, f.id)"
                            (dragleave)="onFolderDragLeave($event, f.id)"
                            (drop)="onDropToFolder($event, f.id)"
                          >
                            @if (renamingFolderId() === f.id) {
                              <form
                                class="folder-rename-form"
                                lkFocusTrap
                                [trapEscape]="true"
                                (escapeClose)="cancelRenameFolder()"
                                (ngSubmit)="submitRenameFolder(f.id)"
                              >
                                <input
                                  type="text"
                                  [(ngModel)]="renameFolderName"
                                  name="renameFolderName"
                                  class="filter-input"
                                  placeholder="Folder name…"
                                  aria-label="Rename folder"
                                  data-autofocus
                                />
                                <select
                                  [(ngModel)]="renameFolderParentId"
                                  name="renameFolderParentId"
                                  class="filter-input"
                                  aria-label="Parent folder"
                                >
                                  <option value="">Top-level (root)</option>
                                  @for (cand of eligibleFolderParents(f.id); track cand.id) {
                                    <option [value]="cand.id">{{ cand.path }}</option>
                                  }
                                </select>
                                <div class="row between">
                                  <button type="button" class="ghost sm tiny-btn" (click)="cancelRenameFolder()">Cancel</button>
                                  <button type="submit" class="primary sm tiny-btn" [disabled]="!renameFolderName.trim() || renamingFolderBusy()">Save</button>
                                </div>
                              </form>
                            } @else {
                              <button
                                type="button"
                                class="folder-row-btn"
                                (click)="toggleFolderCollapse(f.id)"
                                (dblclick)="startRenameFolder(f, $event)"
                                [title]="f.path + ' (double-click to rename)'"
                              >
                                <span class="folder-caret">{{ collapsedFolderIds().has(f.id) ? '▸' : '▾' }}</span>
                                <span class="folder-glyph" aria-hidden="true">📁</span>
                                <span class="folder-name">{{ f.name }}</span>
                                <span class="muted mono folder-cnt">{{ row.visibleNoteCount }}</span>
                              </button>

                              @if (confirmDeleteFolderId() === f.id) {
                                <div class="delete-confirm">
                                  <button
                                    type="button"
                                    class="danger sm tiny-btn"
                                    [disabled]="deletingFolderId() === f.id"
                                    (click)="deleteNoteFolder(f.id)"
                                    title="Delete folder (notes move up to parent)"
                                  >
                                    {{ deletingFolderId() === f.id ? '…' : 'Del' }}
                                  </button>
                                  <button
                                    type="button"
                                    class="ghost sm tiny-btn"
                                    [disabled]="deletingFolderId() === f.id"
                                    (click)="confirmDeleteFolderId.set('')"
                                  >
                                    ✕
                                  </button>
                                </div>
                              } @else {
                                <div class="folder-actions">
                                  <button
                                    type="button"
                                    class="ghost sm folder-act-btn"
                                    (click)="toggleSidebarCreateNote(f.id)"
                                    title="New note in this folder"
                                    aria-label="New note in folder"
                                  >
                                    +
                                  </button>
                                  <button
                                    type="button"
                                    class="ghost sm folder-act-btn"
                                    (click)="toggleCreateFolder(f.id)"
                                    title="New subfolder"
                                    aria-label="New subfolder"
                                  >
                                    ⊞
                                  </button>
                                  <button
                                    type="button"
                                    class="ghost sm folder-act-btn"
                                    (click)="startRenameFolder(f, $event)"
                                    title="Rename folder"
                                    aria-label="Rename folder"
                                  >
                                    ✎
                                  </button>
                                  <button
                                    type="button"
                                    class="ghost sm chat-del"
                                    (click)="confirmDeleteFolderId.set(f.id)"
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
                            [style.padding-left.px]="4 + row.depth * 14"
                            [class.active]="activeNoteSlug() === String(n['slug']) && stageView() !== 'chat'"
                            draggable="true"
                            (dragstart)="onNoteDragStart($event, String(n['slug']))"
                            (dragend)="clearNoteDrag()"
                          >
                            <button
                              type="button"
                              class="note-row"
                              [attr.aria-current]="activeNoteSlug() === String(n['slug']) ? 'true' : null"
                              [class.active]="activeNoteSlug() === String(n['slug']) && stageView() !== 'chat'"
                              (click)="selectNoteFromSidebar(String(n['slug']))"
                            >
                              <div class="note-row-title">{{ n['title'] || n['slug'] }}</div>
                              <div class="note-row-meta">
                                <span class="muted">{{ formatShortDate(String(n['updated_at'] || '')) }}</span>
                                @if (railFilter().trim() && n['folder_path']) {
                                  <span class="folder-pill" [title]="String(n['folder_path'])">{{ n['folder_path'] }}</span>
                                }
                                @if (n['owner'] === 'agent') {
                                  <span class="mark-pill" data-tone="ai" title="AI-drafted note (edit or approve to promote to yours)">AI</span>
                                }
                                @if (unsaved.has(String(n['slug']))) {
                                  <span class="mark-pill" data-tone="warn" title="Unsaved local changes pending retry">Unsaved</span>
                                }
                                @if (!activeProjectId() && n['project_title']) {
                                  <span class="project-pill" title="Synthesis project">{{ n['project_title'] }}</span>
                                }
                                @if (noteMarksList(n).length > 0) {
                                  <span class="mark-pill" [attr.data-tone]="noteMarkTone(n)">
                                    {{ noteMarksList(n).length }} {{ noteMarksList(n).length === 1 ? 'mark' : 'marks' }}
                                  </span>
                                }
                              </div>
                            </button>

                            @if (confirmDeleteNoteSlug() === String(n['slug'])) {
                              <div class="delete-confirm">
                                <button
                                  type="button"
                                  class="danger sm tiny-btn"
                                  [disabled]="deletingNoteSlug() === String(n['slug'])"
                                  (click)="deleteNoteFromSidebar(String(n['slug']))"
                                >
                                  {{ deletingNoteSlug() === String(n['slug']) ? '…' : 'Del' }}
                                </button>
                                <button
                                  type="button"
                                  class="ghost sm tiny-btn"
                                  [disabled]="deletingNoteSlug() === String(n['slug'])"
                                  (click)="confirmDeleteNoteSlug.set('')"
                                >
                                  ✕
                                </button>
                              </div>
                            } @else {
                              <button
                                type="button"
                                class="ghost sm chat-del"
                                (click)="confirmDeleteNoteSlug.set(String(n['slug']))"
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
                  <button type="button" class="group-toggle" (click)="chatsCollapsed.set(!chatsCollapsed())">
                    <span class="chev">{{ chatsCollapsed() ? '▸' : '▾' }}</span>
                    <span class="sec-lbl">Chats ({{ filteredChats().length }})</span>
                  </button>
                  <button type="button" class="ghost sm tiny-btn" [disabled]="creatingChat()" (click)="createBlankChat()">
                    + Chat
                  </button>
                </div>

                @if (!chatsCollapsed()) {
                  @if (filteredChats().length === 0) {
                    <div class="rail-empty muted">
                      @if (railFilter().trim()) {
                        No matching chats.
                      } @else if (activeProjectId()) {
                        <div>No chats in this project yet.</div>
                        <div class="rail-empty-actions">
                          <button type="button" class="ghost sm tiny-btn" (click)="selectProject('')">Show all chats</button>
                        </div>
                      } @else {
                        No Synth chats yet.
                      }
                    </div>
                  } @else {
                    <div class="group-list" role="list" aria-label="Saved Synth chats">
                      @for (ch of filteredChats(); track ch['id']) {
                        <div
                          class="chat-item"
                          role="listitem"
                          [class.active]="activeChatId() === String(ch['id']) && stageView() !== 'note'"
                        >
                          @if (renamingChatId() === String(ch['id'])) {
                            <form
                              class="chat-rename-form"
                              lkFocusTrap
                              [trapEscape]="true"
                              (escapeClose)="cancelRenameChat()"
                              (ngSubmit)="submitRenameChat(String(ch['id']))"
                            >
                              <input
                                type="text"
                                [(ngModel)]="renameChatTitle"
                                name="renameChatTitle"
                                class="filter-input"
                                placeholder="Chat title…"
                                aria-label="Chat title"
                                data-autofocus
                              />
                              <div class="row between">
                                <button type="button" class="ghost sm tiny-btn" (click)="cancelRenameChat()">Cancel</button>
                                <button
                                  type="submit"
                                  class="primary sm tiny-btn"
                                  [disabled]="!renameChatTitle.trim() || renamingChatBusy()"
                                >
                                  Save
                                </button>
                              </div>
                            </form>
                          } @else {
                            <button
                              type="button"
                              class="chat-select"
                              [attr.aria-current]="activeChatId() === String(ch['id']) ? 'true' : null"
                              (click)="selectChat(String(ch['id']))"
                              (dblclick)="startRenameChat(ch, $event)"
                              title="Double-click to rename chat"
                            >
                              <span class="chat-title">{{ ch['title'] || 'Synth session' }}</span>
                              <span class="chat-meta muted">{{ chatMetaSummary(ch) }}</span>
                            </button>

                            @if (confirmDeleteChatId() === String(ch['id'])) {
                              <div class="delete-confirm">
                                <button type="button" class="danger sm tiny-btn" (click)="deleteChat(String(ch['id']))">Del</button>
                                <button type="button" class="ghost sm tiny-btn" (click)="confirmDeleteChatId.set('')">✕</button>
                              </div>
                            } @else {
                              <button
                                type="button"
                                class="ghost sm chat-act-btn"
                                (click)="startRenameChat(ch, $event)"
                                aria-label="Rename chat"
                                title="Rename chat"
                              >
                                ✎
                              </button>
                              <button
                                type="button"
                                class="ghost sm chat-del"
                                (click)="confirmDeleteChatId.set(String(ch['id']))"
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
                  <button type="button" class="group-toggle" (click)="figuresCollapsed.set(!figuresCollapsed())">
                    <span class="chev">{{ figuresCollapsed() ? '▸' : '▾' }}</span>
                    <span class="sec-lbl">Figures ({{ filteredVisualizations().length }})</span>
                  </button>
                  <button
                    type="button"
                    class="ghost sm tiny-btn"
                    (click)="startVizInChat()"
                    title="Start a /viz request in chat"
                  >
                    + /viz
                  </button>
                </div>

                @if (!figuresCollapsed()) {
                  @if (filteredVisualizations().length === 0) {
                    <div class="rail-empty muted">
                      @if (railFilter().trim()) {
                        No matching figures.
                      } @else {
                        Type <code class="mono">/viz</code> in chat to generate a figure from papers, notes, collections, or claims.
                      }
                    </div>
                  } @else {
                    <div class="group-list" role="list" aria-label="Saved figures">
                      @for (vz of filteredVisualizations(); track String(vz['id'])) {
                        <div
                          class="note-item"
                          role="listitem"
                          [class.active]="rightPaneMode() === 'figure' && activeVizSlug() === String(vz['slug']) && stageView() !== 'chat'"
                        >
                          <button
                            type="button"
                            class="note-row"
                            [class.active]="rightPaneMode() === 'figure' && activeVizSlug() === String(vz['slug']) && stageView() !== 'chat'"
                            (click)="openFigureFromSidebar(String(vz['slug']))"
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
                            (click)="attachRefToCurrentChat('viz:' + String(vz['slug']))"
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

              @if (filteredReaderChats().length > 0) {
                <section class="rail-group">
                  <div class="row between group-head">
                    <button type="button" class="group-toggle" (click)="readerChatsCollapsed.set(!readerChatsCollapsed())">
                      <span class="chev">{{ readerChatsCollapsed() ? '▸' : '▾' }}</span>
                      <span class="sec-lbl">Source Chats ({{ filteredReaderChats().length }})</span>
                    </button>
                  </div>

                  @if (!readerChatsCollapsed()) {
                    <div class="group-list" role="listbox" aria-label="Past source chats">
                      @for (rc of filteredReaderChats(); track rc['id']) {
                        <button
                          type="button"
                          class="chat-item chat-select"
                          role="option"
                          [class.active]="activeChatId() === String(rc['id'])"
                          [attr.aria-selected]="activeChatId() === String(rc['id'])"
                          (click)="openPaperChat(rc)"
                        >
                          <span class="chat-title">{{ readerChatTitle(rc) }}</span>
                          <span class="chat-meta muted">{{ readerChatSummary(rc) }}</span>
                        </button>
                      }
                    </div>
                  }
                </section>
              }

              @if (activeProjectId() || projectItems().length > 0) {
                <section class="rail-group">
                  <div class="row between group-head">
                    <button type="button" class="group-toggle" (click)="outputsCollapsed.set(!outputsCollapsed())">
                      <span class="chev">{{ outputsCollapsed() ? '▸' : '▾' }}</span>
                      <span class="sec-lbl">Saved Outputs ({{ projectItems().length }})</span>
                    </button>
                  </div>

                  @if (!outputsCollapsed()) {
                    @if (projectItems().length === 0) {
                      <div class="rail-empty muted">Save findings from chat replies to reuse them here.</div>
                    } @else {
                      <div class="outputs-rail-list">
                        @for (it of projectItems(); track String(it['id'])) {
                          <div class="out-card">
                            <div class="row between">
                              <span class="mono muted out-id">{{ it['id'] }}</span>
                              <span class="chip">{{ kindLabel(it) }}</span>
                            </div>
                            <div class="out-stmt">{{ snippetText(String(it['statement'] || ''), 105) }}</div>
                            <div class="row out-actions">
                              <button type="button" class="ghost sm tiny-btn" (click)="citeModal.openItem(String(it['id']))">Inspect</button>
                              <button type="button" class="ghost sm tiny-btn" (click)="attachRefToCurrentChat(String(it['id']))">+ Link</button>
                              <button type="button" class="ghost sm tiny-btn" (click)="startFollowupFromRef(String(it['id']), String(it['id']))">Follow-up →</button>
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
                  [ngModel]="hlPaperFilter()"
                  (ngModelChange)="hlPaperFilter.set($event)"
                  name="hlPaperFilter"
                  class="filter-input"
                >
                  <option value="">All sources ({{ annotations().length }})</option>
                  @for (p of annotationPaperOptions(); track p.sourceId) {
                    <option [value]="p.sourceId">{{ p.title }} ({{ p.count }})</option>
                  }
                </select>
              </label>

              <div class="color-filters" role="group" aria-label="Filter by highlight color">
                <button type="button" class="pill color-pill" [class.active]="hlColorFilter() === 'all'" (click)="hlColorFilter.set('all')">All</button>
                <button type="button" class="pill color-pill" [class.active]="hlColorFilter() === 'yellow'" (click)="hlColorFilter.set('yellow')">
                  <span class="swatch swatch-yellow"></span>Yellow
                </button>
                <button type="button" class="pill color-pill" [class.active]="hlColorFilter() === 'green'" (click)="hlColorFilter.set('green')">
                  <span class="swatch swatch-green"></span>Green
                </button>
                <button type="button" class="pill color-pill" [class.active]="hlColorFilter() === 'red'" (click)="hlColorFilter.set('red')">
                  <span class="swatch swatch-red"></span>Red
                </button>
                <button type="button" class="pill color-pill" [class.active]="hlColorFilter() === 'blue'" (click)="hlColorFilter.set('blue')">
                  <span class="swatch swatch-blue"></span>Blue
                </button>
              </div>

              <input
                type="search"
                [ngModel]="hlSearch()"
                (ngModelChange)="hlSearch.set($event)"
                name="hlSearch"
                placeholder="Search highlights…"
                class="filter-input"
                aria-label="Search highlights"
              />

              <p class="muted hl-count">
                {{ filteredAnnotationsCount() }} highlight{{ filteredAnnotationsCount() === 1 ? '' : 's' }}
              </p>
            </div>
          }
        </aside>
      }

      <section class="workspace-main">
        @if (sidebarMode() === 'highlights') {
          @if (railCollapsed()) {
            <header class="ws-topbar">
              <button type="button" class="ghost sm" (click)="railCollapsed.set(false)">» Highlights</button>
            </header>
          }
          <lk-highlights-pane
            [annotations]="annotations()"
            [paperFilter]="hlPaperFilter()"
            [colorFilter]="hlColorFilter()"
            [searchFilter]="hlSearch()"
            (annotationsChanged)="loadAnnotations()"
          />
        } @else {
          <header class="ws-topbar">
            <div class="ws-top-left">
              @if (railCollapsed()) {
                <button type="button" class="ghost sm" (click)="railCollapsed.set(false)" title="Show sidebar">
                  » Workspace
                </button>
              }
              @if (activeProject(); as pr) {
                <div class="active-proj-badge">
                  <strong>{{ pr['title'] }}</strong>
                  @if (pr['description']) {
                    <span class="muted proj-desc-inline" [title]="String(pr['description'])">{{ pr['description'] }}</span>
                  }
                  <button type="button" class="ghost sm tiny-btn" (click)="toggleEditProject()">
                    {{ editingProject() ? 'Close' : 'Edit' }}
                  </button>
                </div>
              } @else {
                <span class="ws-brand-lbl muted">Synth &amp; Notes</span>
              }
            </div>

            <div class="seg stage-seg" role="tablist" aria-label="Workspace view">
              <button
                type="button"
                role="tab"
                [attr.aria-selected]="stageView() === 'note'"
                [class.active]="stageView() === 'note'"
                (click)="setStageView('note')"
              >
                {{ rightPaneMode() === 'figure' ? 'Figure' : 'Note' }}
              </button>
              <button
                type="button"
                role="tab"
                [attr.aria-selected]="stageView() === 'split'"
                [class.active]="stageView() === 'split'"
                (click)="setStageView('split')"
                [title]="rightPaneMode() === 'figure' ? 'View Synth chat and Figure side by side' : 'View Synth chat and full Note editor side by side'"
              >
                Split
              </button>
              <button
                type="button"
                role="tab"
                [attr.aria-selected]="stageView() === 'chat'"
                [class.active]="stageView() === 'chat'"
                (click)="setStageView('chat')"
              >
                Chat
              </button>
            </div>

            @if (activeChatId() && stageView() !== 'note') {
              <div class="ws-top-right">
                <lk-export-menu kind="chat" [entityId]="activeChatId()" [compact]="true" />
              </div>
            }
          </header>

          @if (editingProject() && activeProject()) {
            <form class="proj-edit-strip" (ngSubmit)="saveEditedProject()">
              <input type="text" [(ngModel)]="editProjectTitle" name="epTitle" placeholder="Project title…" class="filter-input" required />
              <input type="text" [(ngModel)]="editProjectDesc" name="epDesc" placeholder="Description / synthesis goal…" class="filter-input grow" />
              @if (collections().length > 0) {
                <div class="proj-edit-cols">
                  @for (c of collections(); track c['id']) {
                    <button
                      type="button"
                      class="pill tiny-proj-pill"
                      [class.active]="editProjectCols().has(String(c['name']))"
                      (click)="toggleEditProjectCol(String(c['name']))"
                    >
                      {{ c['path'] || c['name'] }}
                    </button>
                  }
                </div>
              }
              <button type="submit" class="primary sm" [disabled]="!editProjectTitle.trim() || savingProject()">
                {{ savingProject() ? 'Saving…' : 'Save project' }}
              </button>
            </form>
          }

          <div class="stage-grid" [class.split-stage]="stageView() === 'split'">
            <section
              class="chat-column"
              [class.pane-hidden]="stageView() === 'note'"
              [attr.aria-hidden]="stageView() === 'note' ? 'true' : null"
              aria-label="Synthesis chat"
            >
                @if (activeChat()) {
                  <div class="context-bar">
                    <div class="scope-group">
                      @if (!hasPaperScope()) {
                        <span class="muted-badge">All sources</span>
                      } @else {
                        @for (col of activeScope().collections; track col) {
                          <span class="ctx-chip">
                            <span class="ctx-kind">Col</span>
                            <span>{{ col }}</span>
                            <button type="button" class="chip-x" (click)="removeScopeCollection(col)" aria-label="Remove collection">×</button>
                          </span>
                        }
                        @for (srcRef of activeScope().sources; track srcRef) {
                          <span class="ctx-chip">
                            <span>{{ sourceLabel(srcRef) }}</span>
                            <button type="button" class="chip-x" (click)="removeScopeSource(srcRef)" aria-label="Remove source">×</button>
                          </span>
                        }
                        @for (clRef of activeScope().clusters; track clRef) {
                          <span class="ctx-chip">
                            <span class="ctx-kind">Cluster</span>
                            <span>{{ clRef }}</span>
                            <button type="button" class="chip-x" (click)="removeScopeCluster(clRef)" aria-label="Remove cluster">×</button>
                          </span>
                        }
                        @for (cbRef of activeScope().codebooks; track cbRef) {
                          <span class="ctx-chip">
                            <span class="ctx-kind">Codebook</span>
                            <span>{{ cbRef }}</span>
                            <button type="button" class="chip-x" (click)="removeScopeCodebook(cbRef)" aria-label="Remove codebook">×</button>
                          </span>
                        }
                        @for (stRef of activeScope().studies; track stRef) {
                          <span class="ctx-chip">
                            <span class="ctx-kind">Study</span>
                            <span>{{ stRef }}</span>
                            <button type="button" class="chip-x" (click)="removeScopeStudy(stRef)" aria-label="Remove study">×</button>
                          </span>
                        }
                        @if (activeScope().review) {
                          <span class="ctx-chip">
                            <span class="ctx-kind">Review</span>
                            <span>{{ activeScope().review }}</span>
                            <button type="button" class="chip-x" (click)="clearScopeReview()" aria-label="Remove review">×</button>
                          </span>
                        }
                      }

                      <div class="popover-wrap scope-popover-wrap">
                        <button type="button" class="pill" [class.active]="scopePopoverOpen()" (click)="toggleScopePopover($event)">
                          + Scope
                        </button>

                        @if (scopePopoverOpen()) {
                          <div
                            class="popover-panel"
                            lkFocusTrap
                            [trapEscape]="true"
                            (escapeClose)="scopePopoverOpen.set(false)"
                            (click)="$event.stopPropagation()"
                          >
                            <div class="popover-head">
                              <input
                                type="search"
                                [ngModel]="scopeSearch()"
                                (ngModelChange)="scopeSearch.set($event)"
                                name="scopeSearch"
                                placeholder="Filter collections, sources, clusters, reviews…"
                                class="popover-search"
                                data-autofocus
                              />
                              @if (hasPaperScope()) {
                                <button type="button" class="ghost sm" (click)="clearAllPaperScope()">All sources</button>
                              }
                            </div>

                            <div class="popover-body">
                              @if (filteredCollections().length > 0) {
                                <div class="pop-section">
                                  <div class="pop-label">Collections</div>
                                  @for (c of filteredCollections(); track c['id']) {
                                    <button
                                      type="button"
                                      class="pop-option"
                                      [class.selected]="activeScope().collections.includes(String(c['name']))"
                                      (click)="toggleScopeCollection(String(c['name']))"
                                    >
                                      <span class="pop-check">{{ activeScope().collections.includes(String(c['name'])) ? '✓' : '' }}</span>
                                      <span class="pop-text">{{ c['path'] || c['name'] }}</span>
                                    </button>
                                  }
                                </div>
                              }

                              @if (filteredPapers().length > 0) {
                                <div class="pop-section">
                                  <div class="pop-label">Sources</div>
                                  @for (p of filteredPapers(); track p['id']) {
                                    <button
                                      type="button"
                                      class="pop-option"
                                      [class.selected]="isPaperInScope(p)"
                                      (click)="toggleScopeSource(p)"
                                    >
                                      <span class="pop-check">{{ isPaperInScope(p) ? '✓' : '' }}</span>
                                      <span class="pop-text">{{ p['title'] || p['slug'] }}</span>
                                    </button>
                                  }
                                </div>
                              }

                              @if (filteredCodebooks().length > 0) {
                                <div class="pop-section">
                                  <div class="pop-label">Codebooks</div>
                                  @for (cb of filteredCodebooks(); track cb['id']) {
                                    <button
                                      type="button"
                                      class="pop-option"
                                      [class.selected]="activeScope().codebooks.includes(String(cb['slug']))"
                                      (click)="toggleScopeCodebook(String(cb['slug']))"
                                    >
                                      <span class="pop-check">{{ activeScope().codebooks.includes(String(cb['slug'])) ? '✓' : '' }}</span>
                                      <span class="pop-text">{{ cb['title'] || cb['slug'] }}</span>
                                    </button>
                                  }
                                </div>
                              }

                              @if (filteredStudies().length > 0) {
                                <div class="pop-section">
                                  <div class="pop-label">Studies</div>
                                  @for (st of filteredStudies(); track st['id']) {
                                    <button
                                      type="button"
                                      class="pop-option"
                                      [class.selected]="activeScope().studies.includes(String(st['name']))"
                                      (click)="toggleScopeStudy(String(st['name']))"
                                    >
                                      <span class="pop-check">{{ activeScope().studies.includes(String(st['name'])) ? '✓' : '' }}</span>
                                      <span class="pop-text">{{ st['name'] }}</span>
                                    </button>
                                  }
                                </div>
                              }

                              @if (filteredClusters().length > 0) {
                                <div class="pop-section">
                                  <div class="pop-label">Clusters</div>
                                  @for (cl of filteredClusters(); track cl['id']) {
                                    <button
                                      type="button"
                                      class="pop-option"
                                      [class.selected]="activeScope().clusters.includes(String(cl['slug']))"
                                      (click)="toggleScopeCluster(String(cl['slug']))"
                                    >
                                      <span class="pop-check">{{ activeScope().clusters.includes(String(cl['slug'])) ? '✓' : '' }}</span>
                                      <span class="pop-text">{{ cl['title'] || cl['slug'] }}</span>
                                    </button>
                                  }
                                </div>
                              }

                              @if (filteredReviews().length > 0) {
                                <div class="pop-section">
                                  <div class="pop-label">Reviews</div>
                                  @for (rv of filteredReviews(); track rv['id']) {
                                    <button
                                      type="button"
                                      class="pop-option"
                                      [class.selected]="activeScope().review === String(rv['slug'])"
                                      (click)="toggleScopeReview(String(rv['slug']))"
                                    >
                                      <span class="pop-check">{{ activeScope().review === String(rv['slug']) ? '✓' : '' }}</span>
                                      <span class="pop-text">{{ rv['title'] || rv['slug'] }}</span>
                                    </button>
                                  }
                                </div>
                              }

                              @if (
                                filteredCollections().length === 0 &&
                                filteredPapers().length === 0 &&
                                filteredCodebooks().length === 0 &&
                                filteredStudies().length === 0 &&
                                filteredClusters().length === 0 &&
                                filteredReviews().length === 0
                              ) {
                                <div class="pop-empty muted">No matching items.</div>
                              }
                            </div>
                          </div>
                        }
                      </div>
                    </div>

                    <span class="bar-sep" aria-hidden="true"></span>

                    <div class="notes-group">
                      @if (primaryNote(); as pn) {
                        <span class="ctx-chip note-chip">
                          <span class="ctx-kind">Note</span>
                          <button type="button" class="chip-open-btn" (click)="openNoteInSplit(String(pn['slug']))" title="Open note beside chat">
                            {{ pn['title'] || pn['slug'] }}
                          </button>
                          <button type="button" class="chip-x" (click)="detachPrimaryNote()" aria-label="Detach note">×</button>
                        </span>
                      }

                      @for (en of extraAttachedNotes(); track en['id']) {
                        <span class="ctx-chip note-chip">
                          <span class="ctx-kind">Note</span>
                          <button type="button" class="chip-open-btn" (click)="openNoteInSplit(String(en['slug']))" title="Open note beside chat">
                            {{ en['title'] || en['slug'] }}
                          </button>
                          <button type="button" class="chip-x" (click)="detachExtraNote(String(en['id']), String(en['slug']))" aria-label="Detach note">×</button>
                        </span>
                      }

                      <div class="popover-wrap note-popover-wrap">
                        <button type="button" class="pill" [class.active]="notePopoverOpen()" (click)="toggleNotePopover($event)">
                          + Attach Note
                        </button>

                        @if (notePopoverOpen()) {
                          <div
                            class="popover-panel"
                            lkFocusTrap
                            [trapEscape]="true"
                            (escapeClose)="notePopoverOpen.set(false)"
                            (click)="$event.stopPropagation()"
                          >
                            <div class="popover-head">
                              <input
                                type="search"
                                [ngModel]="attachNoteSearch()"
                                (ngModelChange)="attachNoteSearch.set($event)"
                                name="attachNoteSearch"
                                placeholder="Search personal notes…"
                                class="popover-search"
                                data-autofocus
                              />
                            </div>

                            <div class="popover-body">
                              @if (filteredAttachNotes().length === 0) {
                                <div class="pop-empty muted">No personal notes found.</div>
                              } @else {
                                @for (n of filteredAttachNotes(); track n['id']) {
                                  <button
                                    type="button"
                                    class="pop-option"
                                    [class.selected]="isNoteAttached(n)"
                                    (click)="toggleAttachedNote(n)"
                                  >
                                    <span class="pop-check">{{ isNoteAttached(n) ? '✓' : '' }}</span>
                                    <span class="pop-text">{{ n['title'] || n['slug'] }}</span>
                                  </button>
                                }
                              }
                            </div>
                          </div>
                        }
                      </div>
                    </div>
                  </div>
                }

                @if (saveSynthOpen()) {
                  <section
                    class="save-synth-card"
                    aria-label="Save synthesized finding"
                    lkFocusTrap
                    [trapEscape]="true"
                    (escapeClose)="closeSaveSynthesis()"
                  >
                    <div class="row between save-synth-head">
                      <strong>Save as Synthesized Finding (sf-)</strong>
                      <button type="button" class="ghost sm" (click)="closeSaveSynthesis()">Cancel</button>
                    </div>
                    <form class="save-synth-form" (ngSubmit)="submitSynthesis()">
                      <textarea
                        [(ngModel)]="synthStatement"
                        name="synthStmt"
                        rows="3"
                        placeholder="Distill a concise synthesized finding statement…"
                        required
                        data-autofocus
                      ></textarea>
                      <div class="save-synth-fields">
                        <label class="field-col">
                          <span
                            class="muted"
                            title="GRADE (Grading of Recommendations, Assessment, Development, and Evaluation) rates certainty in the combined body of evidence from High to Very low"
                          >GRADE confidence (optional)</span>
                          <select [(ngModel)]="synthGrade" name="synthGrade">
                            <option value="">Not rated</option>
                            <option value="high">High</option>
                            <option value="moderate">Moderate</option>
                            <option value="low">Low</option>
                            <option value="very low">Very low</option>
                          </select>
                        </label>

                        <label class="field-col grow">
                          <span class="muted">GRADE basis (optional)</span>
                          <input
                            type="text"
                            [(ngModel)]="synthGradeBasis"
                            name="synthGradeBasis"
                            placeholder="e.g. 5 empirical studies, consistent results, small samples"
                          />
                        </label>

                        <label class="field-col grow">
                          <span class="muted">Answers Research Question (optional)</span>
                          @let rqOpts = synthRqOptions();
                          <select [(ngModel)]="synthRqId" name="synthRqId">
                            <option value="">None</option>
                            @if (rqOpts.reviewOptions.length > 0) {
                              <optgroup label="This review's research questions">
                                @for (opt of rqOpts.reviewOptions; track opt.value) {
                                  <option [value]="opt.value">{{ opt.label }}</option>
                                }
                              </optgroup>
                            }
                            @if (rqOpts.otherOptions.length > 0) {
                              @if (rqOpts.reviewOptions.length > 0) {
                                <optgroup label="Other workspace questions">
                                  @for (opt of rqOpts.otherOptions; track opt.value) {
                                    <option [value]="opt.value">{{ opt.label }}</option>
                                  }
                                </optgroup>
                              } @else {
                                @for (opt of rqOpts.otherOptions; track opt.value) {
                                  <option [value]="opt.value">{{ opt.label }}</option>
                                }
                              }
                            }
                          </select>
                        </label>

                        <button type="submit" class="primary sm save-synth-btn" [disabled]="!synthStatement.trim() || savingSynth()">
                          {{ savingSynth() ? 'Saving…' : 'Save sf- ✓' }}
                        </button>
                      </div>
                      <p class="muted save-synth-help">
                        <strong>GRADE</strong> rates your overall certainty in the combined evidence (High → Very low) based on study design, consistency, directness, and limitations. <em>Basis</em> is an optional short note explaining your rating.
                      </p>
                    </form>
                  </section>
                }

                @if (createNoteOpen()) {
                  <section
                    class="save-synth-card"
                    aria-label="Save reply as new note"
                    lkFocusTrap
                    [trapEscape]="true"
                    (escapeClose)="createNoteOpen.set(false)"
                  >
                    <div class="row between save-synth-head">
                      <strong>Create Synthesis Note{{ activeProject() ? ' in “' + activeProject()!['title'] + '”' : '' }}</strong>
                      <button type="button" class="ghost sm" (click)="createNoteOpen.set(false)">Cancel</button>
                    </div>
                    <form class="save-synth-form" (ngSubmit)="submitCreateNoteFromReply()">
                      <input
                        type="text"
                        [(ngModel)]="newNoteFromReplyTitle"
                        name="newNoteReplyTitle"
                        placeholder="Note title…"
                        required
                        data-autofocus
                      />
                      <textarea
                        [(ngModel)]="newNoteFromReplyBody"
                        name="newNoteReplyBody"
                        rows="4"
                        placeholder="Markdown note content…"
                        required
                      ></textarea>
                      <div class="row between">
                        <span class="muted">Opens beside the chat with Live Preview, versions &amp; [[wikilinks]].</span>
                        <button type="submit" class="primary sm" [disabled]="!newNoteFromReplyTitle.trim() || savingNewNote()">
                          {{ savingNewNote() ? 'Saving…' : 'Create Note' }}
                        </button>
                      </div>
                    </form>
                  </section>
                }

                <div class="chat-host">
                  @if (activeChat()) {
                    <lk-chat-panel
                      mode="synth"
                      [chat]="activeChat()"
                      [selectedModel]="selectedModel()"
                      [thinking]="selectedThinking()"
                      [syncRev]="chatSyncRev()"
                      [stance]="stance()"
                      [propose]="allowPropose()"
                      [sending]="isSendingActiveChat()"
                      [linkedRefs]="activeScope().linked_refs"
                      [emptyHint]="emptyChatHint()"
                      [showInsertVizInNote]="true"
                      (send)="onSendTurn($event)"
                      (stop)="onStopTurn()"
                      (modelChange)="onModelChange($event)"
                      (thinkingChange)="onThinkingChange($event)"
                      (stanceChange)="stance.set($event)"
                      (proposeChange)="onProposeChange($event)"
                      (linkedRefsChange)="onLinkedRefsChange($event)"
                      (chatUpdated)="onActiveChatUpdated($event)"
                      (sendToNote)="onSendToNote($event)"
                      (createNote)="openCreateNoteFromReply($event)"
                      (saveSynthesis)="openSaveSynthesis($event)"
                      (openViz)="openFigureFromChat($event)"
                      (insertVizInNote)="onInsertVizInNote($event)"
                    />
                  } @else if (missingChatId()) {
                    <div class="synth-empty">
                      <div class="synth-empty-inner">
                        @if (stageView() !== 'note') {
                          <h1>Chat not found</h1>
                        } @else {
                          <h2>Chat not found</h2>
                        }
                        <p class="prose muted">
                          The chat <code class="mono">{{ missingChatId() }}</code> no longer exists or could not be found.
                        </p>
                        <div class="row empty-btns">
                          @if (chats().length > 0) {
                            <button type="button" class="primary" (click)="openFirstAvailableChat()">Open latest chat</button>
                          }
                          <button type="button" [disabled]="creatingChat()" (click)="createBlankChat()">
                            {{ creatingChat() ? 'Starting…' : '+ Start a Synth chat' }}
                          </button>
                        </div>
                      </div>
                    </div>
                  } @else {
                    <div class="synth-empty">
                      <div class="synth-empty-inner">
                        @if (stageView() !== 'note') {
                          <h1>{{ activeProject() ? activeProject()!['title'] : 'Synth Sparring' }}</h1>
                        } @else {
                          <h2>{{ activeProject() ? activeProject()!['title'] : 'Synth Sparring' }}</h2>
                        }
                        <p class="prose muted">
                          @if (activeProject()?.['description']) {
                            {{ activeProject()!['description'] }}
                          } @else {
                            Synthesize across sources, collections, and reviews — or write and spar alongside your
                            research notes with verbatim citations and zero rigid pipeline.
                          }
                        </p>
                        <div class="row empty-btns">
                          <button type="button" class="primary" [disabled]="creatingChat()" (click)="createBlankChat()">
                            {{ creatingChat() ? 'Starting…' : '+ Start a Synth chat' }}
                          </button>
                          <button type="button" (click)="setStageView('note')">Open Notes</button>
                        </div>
                      </div>
                    </div>
                  }
                </div>
              </section>

            <section
              class="note-column"
              [class.pane-hidden]="stageView() === 'chat'"
              [attr.aria-hidden]="stageView() === 'chat' ? 'true' : null"
              [attr.aria-label]="rightPaneMode() === 'figure' ? 'Figure viewer' : 'Research note editor'"
            >
              @if (rightPaneMode() === 'figure') {
                <div class="figure-pane">
                  @if (activeViz(); as vz) {
                    <header class="figure-pane-head">
                      <div class="row figure-title-wrap">
                        <h2 class="mb-0">{{ vz.title }}</h2>
                        <span class="chip">{{ vz.kind }}</span>
                        <span class="chip">{{ vz.owner === 'human' ? 'Human' : 'AI' }}</span>
                      </div>
                      <div class="row figure-actions">
                        @if (activeChat()) {
                          <button type="button" class="sm" (click)="attachRefToCurrentChat('viz:' + vz.slug)" title="Link this figure to chat to refine or expand it">
                            + Link to chat
                          </button>
                        }
                        @if (vz.owner !== 'human') {
                          <button type="button" class="ghost sm" [disabled]="vizMutating()" (click)="approveActiveViz(vz.slug)" title="Approve & lock ownership so future agent edits require 1-click Apply">
                            ✓ Approve
                          </button>
                        }
                        <button type="button" class="ghost sm" (click)="copyVizLink(vz.slug)" title="Copy [[viz:slug]] for pasting into a note">Copy link</button>
                        <button type="button" class="ghost sm" (click)="vizRenameTitle = vz.title; vizAction.set('rename')">Rename</button>
                        <button type="button" class="ghost sm" (click)="vizAction.set('delete')">Delete…</button>
                        @if (vz.id) {
                          <lk-export-menu kind="viz" [entityId]="vz.id" [includeSvg]="true" [includeZip]="true" [compact]="true" />
                        }
                        <button type="button" class="ghost sm" (click)="closeFigurePane()" title="Back to Note editor">Close</button>
                      </div>
                    </header>

                    @if (vizAction() === 'rename') {
                      <form class="figure-inline-bar row" (ngSubmit)="renameActiveViz(vz)">
                        <input type="text" class="grow" name="synthVizTitle" [(ngModel)]="vizRenameTitle" aria-label="New figure title" required />
                        <button type="button" class="ghost sm" (click)="vizAction.set('')">Cancel</button>
                        <button type="submit" class="primary sm" [disabled]="vizMutating() || !vizRenameTitle.trim()">Save</button>
                      </form>
                    } @else if (vizAction() === 'delete') {
                      <div class="figure-inline-bar row between">
                        <span>Delete “{{ vz.title }}”? Notes referencing it will no longer render it.</span>
                        <span class="row">
                          <button type="button" class="ghost sm" (click)="vizAction.set('')">Cancel</button>
                          <button type="button" class="danger sm" [disabled]="vizMutating()" (click)="deleteActiveViz(vz)">Delete</button>
                        </span>
                      </div>
                    }

                    <div class="figure-pane-body">
                      <lk-viz-view [panels]="vz.panels" [sourceRefs]="sourceRefSet()" (openRecord)="openVizRecord($event)" />
                    </div>
                  } @else if (vizLoading()) {
                    <div class="synth-empty"><p class="muted">Loading figure…</p></div>
                  } @else {
                    <div class="synth-empty">
                      <div class="synth-empty-inner">
                        <h2>Figure not found</h2>
                        <p class="muted">Select a figure from the sidebar or type <code class="mono">/viz</code> in chat.</p>
                        <button type="button" class="ghost sm" (click)="closeFigurePane()">Back to Notes</button>
                      </div>
                    </div>
                  }
                </div>
              } @else {
                <lk-note-pane
                  [noteSlug]="activeNoteSlug()"
                  [notes]="notes()"
                  [folders]="noteFolders()"
                  [projects]="projects()"
                  [activeProjectId]="activeProjectId()"
                  [compact]="stageView() === 'split'"
                  [notesLoadError]="notesLoadError()"
                  [missingNoteSlug]="missingNoteSlug()"
                  (devilAdvocate)="onNoteDevilAdvocate($event)"
                  (noteSaving)="onNotePaneSaving($event)"
                  (noteSaved)="onNotePaneSaved($event)"
                  (noteDeleted)="onNotePaneDeleted($event)"
                  (noteCreated)="onNotePaneCreated($event)"
                  (noteCopyCreated)="onNotePaneCopyCreated($event)"
                  (noteClosed)="onNotePaneClosed()"
                  (retryLoadNotes)="reloadNotesOnly()"
                  (showAllNotes)="selectProject('')"
                  (openAvailableNote)="openFirstAvailableNote()"
                />
              }
            </section>
          </div>
        }
      </section>
    </div>
  `,
  styles: [`
    :host { display: block; height: 100%; }
    .synth-workspace {
      display: grid;
      grid-template-columns: 262px minmax(0, 1fr);
      height: 100%;
      overflow: hidden;
      background: var(--bg);
    }
    .synth-workspace.rail-collapsed {
      grid-template-columns: minmax(0, 1fr);
    }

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

    .workspace-main {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
    }
    .ws-topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.65rem;
      padding: 0.42rem 0.9rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      min-height: 44px;
      flex-wrap: wrap;
    }
    .ws-top-left, .ws-top-right { display: flex; align-items: center; gap: 0.45rem; min-width: 0; }
    .ws-top-left { flex: 1 1 160px; }
    .ws-brand-lbl { font-size: 0.82rem; font-weight: 560; }
    .active-proj-badge { display: inline-flex; align-items: center; gap: 0.45rem; min-width: 0; font-size: 0.84rem; }
    .proj-desc-inline {
      font-size: 0.78rem;
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .stage-seg button { min-width: 58px; }

    .proj-edit-strip {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.5rem 0.9rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      flex-wrap: wrap;
    }
    .proj-edit-cols { display: flex; flex-wrap: wrap; gap: 0.22rem; }

    .stage-grid {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .stage-grid.split-stage {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    }
    .chat-column, .note-column {
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      height: 100%;
      overflow: hidden;
    }
    .chat-column.pane-hidden, .note-column.pane-hidden { display: none; }
    .split-stage .chat-column { border-right: 1px solid var(--border); }

    .context-bar {
      position: relative;
      display: flex;
      align-items: center;
      gap: 0.45rem;
      padding: 0.45rem 0.85rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      flex-wrap: wrap;
    }
    .scope-group, .notes-group { display: inline-flex; align-items: center; gap: 0.32rem; flex-wrap: wrap; }
    .bar-sep { width: 1px; height: 16px; background: var(--border); margin: 0 0.1rem; }
    .muted-badge {
      display: inline-flex;
      align-items: center;
      padding: 0.12rem 0.5rem;
      border-radius: 999px;
      font-size: 0.75rem;
      color: var(--muted);
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .ctx-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.26rem;
      padding: 0.1rem 0.42rem 0.1rem 0.5rem;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 520;
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border);
      max-width: 210px;
    }
    .ctx-chip > span:not(.ctx-kind) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .note-chip { background: var(--accent-soft); border-color: var(--border); color: var(--accent); }
    .chip-open-btn {
      min-height: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      cursor: pointer;
    }
    .chip-open-btn:hover { text-decoration: underline; }
    .ctx-kind { font-size: 0.67rem; text-transform: uppercase; letter-spacing: 0.03em; color: var(--muted); font-weight: 650; }
    .note-chip .ctx-kind { color: var(--accent); opacity: 0.8; }
    .chip-x {
      min-height: 0;
      min-width: 16px;
      height: 16px;
      padding: 0;
      border: 0;
      border-radius: 50%;
      background: transparent;
      color: var(--muted);
      font-size: 0.82rem;
      line-height: 1;
    }
    .chip-x:hover { background: var(--hover); color: var(--text); }

    .popover-wrap { position: relative; display: inline-block; }
    .popover-panel {
      position: absolute;
      left: 0;
      top: calc(100% + 5px);
      width: 300px;
      max-width: calc(100vw - 2rem);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      z-index: 60;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    .split-stage .popover-wrap { position: static; }
    .split-stage .popover-panel {
      left: 0.65rem;
      right: 0.65rem;
      top: calc(100% + 4px);
      width: auto;
      max-width: min(320px, calc(100% - 1.3rem));
    }
    .popover-head {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.5rem;
      border-bottom: 1px solid var(--border);
      background: var(--bg);
    }
    .popover-search { flex: 1 1 auto; min-height: 28px; font-size: 0.82rem; }
    .popover-body { max-height: 290px; overflow-y: auto; padding: 0.35rem; display: flex; flex-direction: column; gap: 0.35rem; }
    .pop-section { display: flex; flex-direction: column; gap: 2px; }
    .pop-label { font-size: 0.7rem; font-weight: 650; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); padding: 0.25rem 0.45rem 0.1rem; }
    .pop-option {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      gap: 0.45rem;
      width: 100%;
      min-height: 28px;
      padding: 0.25rem 0.5rem;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      font-size: 0.82rem;
      font-weight: 450;
      text-align: left;
      white-space: normal;
    }
    .pop-option:hover { background: var(--hover); }
    .pop-option.selected { background: var(--accent-soft); color: var(--accent); font-weight: 560; }
    .pop-check { width: 14px; flex: 0 0 14px; font-weight: 700; }
    .pop-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pop-empty { padding: 0.8rem 0.5rem; text-align: center; font-size: 0.82rem; }

    .save-synth-card {
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      padding: 0.7rem 0.95rem;
      display: flex;
      flex-direction: column;
      gap: 0.48rem;
    }
    .save-synth-head { font-size: 0.85rem; }
    .save-synth-form { display: flex; flex-direction: column; gap: 0.5rem; }
    .save-synth-fields { display: flex; align-items: flex-end; gap: 0.6rem; flex-wrap: wrap; }
    .field-col { display: flex; flex-direction: column; gap: 0.2rem; font-size: 0.78rem; min-width: 140px; }
    .field-col select, .field-col input { min-height: 30px; font-size: 0.82rem; }
    .save-synth-btn { min-height: 30px; }
    .save-synth-help { margin: 0; font-size: 0.76rem; line-height: 1.4; }

    .chat-host {
      flex: 1 1 auto;
      min-height: 0;
      padding: 0.75rem 0.9rem 0.9rem;
      display: flex;
      flex-direction: column;
    }
    .chat-host lk-chat-panel { flex: 1 1 auto; min-height: 0; }

    .synth-empty {
      flex: 1 1 auto;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 2rem;
    }
    .synth-empty-inner {
      max-width: 460px;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.75rem;
    }
    .synth-empty-inner h1 { font-family: var(--font-read); font-size: 1.55rem; margin: 0; }
    .empty-btns { gap: 0.5rem; }

    .figure-pane {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      background: var(--surface);
    }
    .figure-pane-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.5rem;
      padding: 0.65rem 0.9rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
    }
    .figure-title-wrap { gap: 0.45rem; flex-wrap: wrap; }
    .figure-title-wrap h2 { font-size: 1rem; margin: 0; }
    .figure-actions { gap: 0.3rem; flex-wrap: wrap; }
    .figure-inline-bar {
      padding: 0.5rem 0.9rem;
      gap: 0.45rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      font-size: 0.84rem;
    }
    .figure-pane-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
      padding: 0.85rem 0.95rem;
    }
  `],
})
export class SynthComponent implements OnDestroy {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  private readonly ws = inject(WorkspaceStateService);
  readonly unsaved = inject(UnsavedNotesService);
  readonly citeModal = inject(CiteModalService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly el = inject(ElementRef<HTMLElement>);

  readonly chatPanel = viewChild(ChatPanelComponent);
  readonly notePane = viewChild(NotePaneComponent);
  readonly String = String;
  readonly kindLabel = kindLabel;

  // Layout state
  readonly railCollapsed = signal(false);
  readonly sidebarMode = signal<SidebarMode>('workspace');
  readonly stageView = signal<StageView>('chat');
  readonly notesCollapsed = signal(false);
  readonly chatsCollapsed = signal(false);
  readonly figuresCollapsed = signal(false);
  readonly readerChatsCollapsed = signal(true);
  readonly outputsCollapsed = signal(false);
  readonly rightPaneMode = signal<'note' | 'figure'>('note');
  readonly visualizations = signal<Record<string, unknown>[]>([]);
  readonly activeVizSlug = signal('');
  readonly activeViz = signal<{ id: string; slug: string; title: string; kind: string; owner: string; panels: VizPanel[] } | null>(null);
  readonly vizLoading = signal(false);
  readonly vizAction = signal<'' | 'rename' | 'delete'>('');
  readonly vizMutating = signal(false);
  vizRenameTitle = '';
  private vizLoadSeq = 0;
  readonly scopePopoverOpen = signal(false);
  readonly notePopoverOpen = signal(false);

  // Core data
  readonly projects = signal<Record<string, unknown>[]>([]);
  readonly activeProjectId = signal('');
  readonly activeProjectDetail = signal<Record<string, unknown> | null>(null);
  readonly chats = signal<Record<string, unknown>[]>([]);
  readonly readerChats = signal<Record<string, unknown>[]>([]);
  readonly activeChatId = signal('');
  readonly notes = signal<Record<string, unknown>[]>([]);
  readonly noteFolders = signal<NoteFolderNode[]>([]);
  readonly collapsedFolderIds = signal<Set<string>>(new Set());
  readonly creatingFolderOpen = signal(false);
  readonly creatingFolderBusy = signal(false);
  newFolderName = '';
  newFolderParentId = '';
  readonly renamingFolderId = signal('');
  readonly renamingFolderBusy = signal(false);
  renameFolderName = '';
  readonly confirmDeleteFolderId = signal('');
  readonly deletingFolderId = signal('');
  readonly draggingNoteRef = signal('');
  readonly draggingFolderId = signal('');
  readonly dragOverFolderId = signal('');
  newSidebarNoteFolderId = '';
  readonly activeNoteSlug = signal('');
  readonly annotations = signal<Record<string, unknown>[]>([]);
  readonly sources = signal<Record<string, unknown>[]>([]);
  readonly collections = signal<Record<string, unknown>[]>([]);
  readonly clusters = signal<Record<string, unknown>[]>([]);
  readonly codebooks = signal<Record<string, unknown>[]>([]);
  readonly studies = signal<Record<string, unknown>[]>([]);
  readonly reviews = signal<Record<string, unknown>[]>([]);
  readonly researchQuestions = signal<Record<string, unknown>[]>([]);

  // Project create / edit
  readonly newProjectOpen = signal(false);
  readonly creatingProject = signal(false);
  readonly confirmDeleteProjectId = signal('');
  newProjectTitle = '';
  newProjectDesc = '';
  readonly newProjectCols = signal<Set<string>>(new Set());

  readonly editingProject = signal(false);
  readonly savingProject = signal(false);
  editProjectTitle = '';
  editProjectDesc = '';
  readonly editProjectCols = signal<Set<string>>(new Set());

  // Sidebar quick note create / delete
  readonly creatingNoteOpen = signal(false);
  readonly creatingNoteBusy = signal(false);
  readonly confirmDeleteNoteSlug = signal('');
  readonly deletingNoteSlug = signal('');
  newSidebarNoteTitle = '';

  // Filters
  readonly railFilter = signal('');
  readonly scopeSearch = signal('');
  readonly attachNoteSearch = signal('');

  // Highlights filters
  readonly hlPaperFilter = signal('');
  readonly hlColorFilter = signal<HighlightColor>('all');
  readonly hlSearch = signal('');

  // Chat controls
  readonly selectedModel = signal('');
  readonly chatSyncRev = signal(0);
  readonly selectedThinking = signal('');
  readonly stance = signal('discuss');
  readonly allowPropose = signal(false);
  readonly sendingChatIds = signal<Set<string>>(new Set());
  readonly isSendingActiveChat = computed(() => {
    const id = this.activeChatId();
    return Boolean(id) && this.sendingChatIds().has(id);
  });
  readonly creatingChat = signal(false);
  readonly confirmDeleteChatId = signal('');
  readonly renamingChatId = signal('');
  readonly renamingChatBusy = signal(false);
  renameChatTitle = '';
  readonly notesLoadError = signal('');
  readonly missingNoteSlug = signal('');
  readonly missingChatId = signal('');

  // Create Note from reply card
  readonly createNoteOpen = signal(false);
  readonly savingNewNote = signal(false);
  newNoteFromReplyTitle = '';
  newNoteFromReplyBody = '';

  // Save as Synthesized Finding (sf-) card
  readonly saveSynthOpen = signal(false);
  synthStatement = '';
  synthGrade = '';
  synthGradeBasis = '';
  synthRqId = '';
  readonly savingSynth = signal(false);

  private readonly pendingPrefill = signal('');
  private handledQuerySig = '';
  private handlingQuery = false;
  private consumedRouteSlug = '';
  private consumedRouteChatId = '';
  private initialRouteSlug = '';
  private initialRouteChatId = '';
  private notesEverLoaded = false;
  private chatsEverLoaded = false;
  private readonly selfDeletedNoteSlugs = new Set<string>();
  private readonly chatPatchChains = new Map<string, Promise<void>>();
  private readonly chatPatchSeq = new Map<string, number>();
  private initialLoaded = false;
  private lastSelfNoteSaveAt = 0;
  private notesLoadSeq = 0;
  private noteSavingActive = false;
  private pendingNotesReload = false;
  private chatsLoadSeq = 0;
  private projectDetailSeq = 0;
  private readonly subs: Subscription[] = [];

  readonly activeChat = computed<Record<string, unknown> | null>(() => {
    const id = this.activeChatId();
    if (!id) return null;
    return this.chats().find((c) => String(c['id']) === id) ?? null;
  });

  readonly activeScope = computed<ScopeState>(() => parseScope(this.activeChat()?.['scope']));

  readonly scopedReview = computed<Record<string, unknown> | null>(() => {
    const ref = this.activeScope().review.trim();
    if (!ref) return null;
    return (
      this.reviews().find((r) => String(r['slug'] ?? '') === ref || String(r['id'] ?? '') === ref) ??
      null
    );
  });

  readonly synthRqOptions = computed(() => {
    const rev = this.scopedReview();
    const revQs = ((rev?.['questions'] as string[] | undefined) ?? []);
    return buildReviewRqOptions(revQs, this.researchQuestions());
  });

  readonly hasPaperScope = computed(() => {
    const s = this.activeScope();
    return (
      s.collections.length > 0 ||
      s.sources.length > 0 ||
      s.clusters.length > 0 ||
      s.codebooks.length > 0 ||
      s.studies.length > 0 ||
      Boolean(s.review)
    );
  });

  readonly primaryNote = computed<Record<string, unknown> | null>(() => {
    const ref = String(this.activeChat()?.['note_id'] ?? '').trim();
    if (!ref) return null;
    return this.findNote(ref) ?? { id: ref, slug: ref, title: ref };
  });

  readonly primaryNoteSlug = computed<string>(() => {
    const pn = this.primaryNote();
    return pn ? String(pn['slug'] ?? pn['id'] ?? '') : '';
  });

  readonly extraAttachedNotes = computed<Record<string, unknown>[]>(() => {
    const primary = this.primaryNote();
    const pId = primary ? String(primary['id'] ?? '') : '';
    const pSlug = primary ? String(primary['slug'] ?? '') : '';
    const out: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const ref of this.activeScope().note_ids) {
      const note = this.findNote(ref) ?? { id: ref, slug: ref, title: ref };
      const nid = String(note['id'] ?? '');
      const nslug = String(note['slug'] ?? '');
      if ((pId && nid === pId) || (pSlug && nslug === pSlug)) continue;
      if (seen.has(nid || nslug)) continue;
      seen.add(nid || nslug);
      out.push(note);
    }
    return out;
  });

  readonly allAttachedNoteSlugs = computed<string[]>(() => {
    const slugs: string[] = [];
    const p = this.primaryNoteSlug();
    if (p) slugs.push(p);
    for (const n of this.extraAttachedNotes()) {
      const s = String(n['slug'] ?? n['id'] ?? '');
      if (s && !slugs.includes(s)) slugs.push(s);
    }
    return slugs;
  });

  readonly activeProject = computed<Record<string, unknown> | null>(() => {
    const pid = this.activeProjectId();
    if (!pid) return null;
    return this.projects().find((p) => String(p['id']) === pid) ?? null;
  });

  readonly projectItems = computed<Record<string, unknown>[]>(() => {
    const det = this.activeProjectDetail();
    return (det?.['items'] as Record<string, unknown>[] | undefined) ?? [];
  });

  readonly projectScopedNotes = computed<Record<string, unknown>[]>(() => {
    const pid = this.activeProjectId();
    return pid ? this.notes().filter((n) => String(n['project_id'] ?? '') === pid) : this.notes();
  });

  readonly filteredNotes = computed<Record<string, unknown>[]>(() => {
    const q = this.railFilter().trim().toLowerCase();
    const list = this.projectScopedNotes();
    if (!q) return list;
    return list.filter((n) => `${n['title'] ?? ''} ${n['slug'] ?? ''} ${n['folder_path'] ?? ''} ${n['body_md'] ?? ''}`.toLowerCase().includes(q));
  });

  readonly noteTreeRows = computed<NoteTreeRow[]>(() =>
    buildNoteTreeRows(this.noteFolders(), this.projectScopedNotes(), {
      collapsedIds: this.collapsedFolderIds(),
      filter: this.railFilter(),
      hideEmptyFolders: false,
    }),
  );

  readonly filteredChats = computed<Record<string, unknown>[]>(() => {
    const q = this.railFilter().trim().toLowerCase();
    const pid = this.activeProjectId();
    const list = pid
      ? this.chats().filter((c) => String(c['project_id'] ?? '') === pid)
      : this.chats();
    if (!q) return list;
    return list.filter((c) => String(c['title'] ?? '').toLowerCase().includes(q));
  });

  readonly filteredReaderChats = computed<Record<string, unknown>[]>(() => {
    const q = this.railFilter().trim().toLowerCase();
    const list = this.readerChats().filter((c) => {
      const msgs = (c['messages'] as unknown[] | undefined) ?? [];
      return msgs.length > 0;
    });
    if (!q) return list;
    return list.filter((c) => {
      const hay = `${this.readerChatTitle(c)} ${this.readerChatSummary(c)}`.toLowerCase();
      return hay.includes(q);
    });
  });

  readonly filteredCollections = computed<Record<string, unknown>[]>(() => {
    const q = this.scopeSearch().trim().toLowerCase();
    return this.collections().filter((c) => !q || String(c['path'] || c['name'] || '').toLowerCase().includes(q));
  });

  readonly filteredPapers = computed<Record<string, unknown>[]>(() => {
    const q = this.scopeSearch().trim().toLowerCase();
    return this.sources().filter((s) => {
      if (String(s['kind'] ?? '') === 'manuscript') return false;
      if (!q) return true;
      return `${s['title'] ?? ''} ${s['slug'] ?? ''}`.toLowerCase().includes(q);
    });
  });

  readonly filteredClusters = computed<Record<string, unknown>[]>(() => {
    const q = this.scopeSearch().trim().toLowerCase();
    return this.clusters().filter((c) => !q || `${c['title'] ?? ''} ${c['slug'] ?? ''}`.toLowerCase().includes(q));
  });

  readonly filteredCodebooks = computed<Record<string, unknown>[]>(() => {
    const q = this.scopeSearch().trim().toLowerCase();
    return this.codebooks().filter((c) => !q || `${c['title'] ?? ''} ${c['slug'] ?? ''}`.toLowerCase().includes(q));
  });

  readonly filteredStudies = computed<Record<string, unknown>[]>(() => {
    const q = this.scopeSearch().trim().toLowerCase();
    return this.studies().filter((st) => !q || String(st['name'] ?? '').toLowerCase().includes(q));
  });

  readonly filteredReviews = computed<Record<string, unknown>[]>(() => {
    const q = this.scopeSearch().trim().toLowerCase();
    return this.reviews().filter(
      (r) => String(r['kind'] ?? '') !== 'evaluation' && (!q || `${r['title'] ?? ''} ${r['slug'] ?? ''}`.toLowerCase().includes(q)),
    );
  });

  readonly filteredAttachNotes = computed<Record<string, unknown>[]>(() => {
    const q = this.attachNoteSearch().trim().toLowerCase();
    return this.notes().filter((n) => !q || `${n['title'] ?? ''} ${n['slug'] ?? ''}`.toLowerCase().includes(q));
  });

  readonly annotationPaperOptions = computed<Array<{ sourceId: string; title: string; count: number }>>(() => {
    const counts = new Map<string, { sourceId: string; title: string; count: number }>();
    for (const a of this.annotations()) {
      const sid = String(a['source_id'] ?? '');
      if (!sid) continue;
      const cur = counts.get(sid);
      if (cur) cur.count += 1;
      else {
        counts.set(sid, {
          sourceId: sid,
          title: String(a['source_title'] || a['title'] || a['source_slug'] || a['slug'] || sid),
          count: 1,
        });
      }
    }
    return Array.from(counts.values()).sort((a, b) => a.title.localeCompare(b.title));
  });

  readonly filteredAnnotationsCount = computed(() => {
    const paper = this.hlPaperFilter();
    const color = this.hlColorFilter();
    const q = this.hlSearch().trim().toLowerCase();
    return this.annotations().filter((a) => {
      if (paper && String(a['source_id'] ?? '') !== paper) return false;
      if (color !== 'all' && String(a['color'] ?? 'yellow').toLowerCase() !== color) return false;
      if (q) {
        const hay = `${a['text'] ?? ''} ${a['note'] ?? ''} ${a['source_title'] ?? ''} ${a['source_slug'] ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).length;
  });

  readonly emptyChatHint = computed<string>(() => {
    const hasNotes = this.allAttachedNoteSlugs().length > 0;
    if (hasNotes && this.hasPaperScope()) {
      return 'Discuss your attached notes and scoped sources. Type / for /viz, /brainstorm, /criticize, /counterfactual, or /devil.';
    }
    if (hasNotes) {
      return 'Discuss your attached note against your library (type / for /viz or sparring modes). Your note is treated as your thoughts — never as evidence.';
    }
    return 'Discuss across your sources, compare ideas, or type / for /viz, /brainstorm, /criticize, /counterfactual, or /devil.';
  });

  readonly sourceRefSet = computed<ReadonlySet<string>>(() => {
    const out = new Set<string>();
    for (const s of this.sources()) {
      if (s['slug']) out.add(String(s['slug']));
      if (s['id']) out.add(String(s['id']));
    }
    return out;
  });

  readonly filteredVisualizations = computed<Record<string, unknown>[]>(() => {
    const q = this.railFilter().trim().toLowerCase();
    const pid = this.activeProjectId();
    const linked = new Set(this.activeScope().linked_refs.map((r) => r.toLowerCase()));
    return this.visualizations().filter((v) => {
      const slug = String(v['slug'] ?? '');
      if (pid && !linked.has(`viz:${slug.toLowerCase()}`)) {
        let vpid = '';
        try {
          const sc = JSON.parse(String(v['scope_json'] || '{}')) as Record<string, unknown>;
          vpid = String(sc['project_id'] ?? '');
        } catch {
          vpid = '';
        }
        if (vpid && vpid !== pid) return false;
      }
      if (!q) return true;
      const hay = `${v['title'] ?? ''} ${slug} ${v['prompt'] ?? ''}`.toLowerCase();
      return hay.includes(q);
    });
  });

  constructor() {
    const routeDataView = this.route.snapshot.data['initialView'] as StageView | undefined;
    const navState = ((typeof history !== 'undefined' ? history.state : null) ?? {}) as Record<string, unknown>;
    if (navState['stageView'] === 'split' || navState['stageView'] === 'note' || navState['stageView'] === 'chat') {
      this.stageView.set(navState['stageView'] as StageView);
    } else if (routeDataView) {
      this.stageView.set(routeDataView);
    }
    if (typeof navState['noteSlug'] === 'string' && navState['noteSlug']) {
      this.activeNoteSlug.set(navState['noteSlug']);
    }
    if (typeof navState['projectId'] === 'string' && navState['projectId']) {
      this.activeProjectId.set(navState['projectId']);
    }

    let lastProposeChatId = '';
    effect(() => {
      const cid = this.activeChatId();
      if (cid !== lastProposeChatId) {
        lastProposeChatId = cid;
        untracked(() => this.allowPropose.set(false));
      }
    });

    this.subs.push(
      this.route.paramMap.subscribe((params) => {
        const slug = params.get('slug') ?? '';
        const id = params.get('id') ?? '';
        if (slug) {
          this.consumedRouteSlug = slug;
          if (!this.notesEverLoaded) this.initialRouteSlug = slug;
          this.missingNoteSlug.set('');
          this.sidebarMode.set('workspace');
          this.rightPaneMode.set('note');
          this.activeNoteSlug.set(slug);
          if (this.stageView() === 'chat') this.stageView.set('note');
        }
        if (id) {
          this.consumedRouteChatId = id;
          if (!this.chatsEverLoaded) this.initialRouteChatId = id;
          this.missingChatId.set('');
          if (id !== this.activeChatId()) {
            this.sidebarMode.set('workspace');
            this.activeChatId.set(id);
            this.syncModelFromActiveChat();
            if (this.stageView() === 'note') this.stageView.set('chat');
          }
        }
      }),
    );

    this.subs.push(
      this.route.queryParamMap.subscribe((qp) => {
        const vizParam = (qp.get('viz') ?? '').trim();
        if (vizParam) {
          this.sidebarMode.set('workspace');
          void this.openFigureFromSidebar(vizParam);
        }
        const keys = ['note', 'sources', 'collections', 'collection', 'review', 'stance', 'prefill'];
        const hasAny = keys.some((k) => Boolean((qp.get(k) ?? '').trim()));
        if (!hasAny) {
          this.handledQuerySig = '';
          return;
        }
        const sig = keys.map((k) => `${k}=${qp.get(k) ?? ''}`).join('&');
        if (sig === this.handledQuerySig || this.handlingQuery) return;
        this.handledQuerySig = sig;
        const rawCols = [qp.get('collections') ?? '', qp.get('collection') ?? ''].map((s) => s.trim()).filter(Boolean).join(',');
        void this.bootstrapFromQueryParams({
          note: (qp.get('note') ?? '').trim(),
          sources: (qp.get('sources') ?? '').trim(),
          collections: rawCols,
          review: (qp.get('review') ?? '').trim(),
          stance: (qp.get('stance') ?? '').trim(),
          prefill: (qp.get('prefill') ?? '').trim(),
        });
      }),
    );

    effect(() => {
      this.events.revision();
      const mode = untracked(() => this.sidebarMode());
      if (!this.initialLoaded) {
        this.initialLoaded = true;
        void this.loadAll();
        if (mode === 'highlights') {
          void this.loadAnnotations();
        }
        return;
      }
      const tables = untracked(() => this.events.lastTables());
      if (tables.length > 0 && tables.every((t) => t === 'notes' || t === 'note_versions' || t === 'note_folders')) {
        if (tables.every((t) => t !== 'note_folders') && Date.now() - this.lastSelfNoteSaveAt < 1500) return;
        void this.reloadNotesOnly();
        return;
      }
      if (tables.length > 0 && tables.every((t) => t === 'chats')) {
        void this.reloadChatsOnly();
        return;
      }
      if (tables.length > 0 && tables.every((t) => t === 'annotations')) {
        if (mode === 'highlights') void this.loadAnnotations();
        return;
      }
      if (tables.length > 0 && tables.every((t) => t === 'visualizations')) {
        void this.reloadVisualizationsOnly();
        return;
      }
      void this.loadAll();
      if (mode === 'highlights') {
        void this.loadAnnotations();
      }
    });

    effect(() => {
      const prefill = this.pendingPrefill();
      const panel = this.chatPanel();
      if (prefill && panel && this.activeChat()) {
        panel.setDraft(prefill);
        this.pendingPrefill.set('');
      }
    });

    effect(() => {
      this.synthRqId = reconcileReviewRqSelection(this.synthRqId, this.synthRqOptions().reviewOptions);
    });

    effect(() => {
      const saved = this.unsaved.lastSavedNote();
      if (!saved || !saved['slug']) return;
      untracked(() => {
        ++this.notesLoadSeq;
        this.lastSelfNoteSaveAt = Date.now();
        this.upsertNote(saved);
      });
    });
  }

  ngOnDestroy(): void {
    for (const s of this.subs) s.unsubscribe();
  }

  @HostListener('document:click', ['$event'])
  onDocClick(ev: Event): void {
    const target = ev.target as Node;
    if (this.scopePopoverOpen() && !this.el.nativeElement.querySelector('.scope-popover-wrap')?.contains(target)) {
      this.scopePopoverOpen.set(false);
    }
    if (this.notePopoverOpen() && !this.el.nativeElement.querySelector('.note-popover-wrap')?.contains(target)) {
      this.notePopoverOpen.set(false);
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.scopePopoverOpen.set(false);
    this.notePopoverOpen.set(false);
    if (this.saveSynthOpen()) this.closeSaveSynthesis();
  }

  setSidebarMode(mode: SidebarMode): void {
    if (mode === 'highlights') {
      void this.notePane()?.flushAutoSave();
      void this.loadAnnotations();
    }
    this.sidebarMode.set(mode);
  }

  private setInternalUrl(url: string, state: Record<string, unknown>, replace = true): void {
    if (replace) {
      this.location.replaceState(url, '', state);
    } else {
      this.location.go(url, '', state);
    }
  }

  private syncStageUrl(view: StageView, replace = true): void {
    const noteSlug = this.activeNoteSlug();
    const chatId = this.activeChatId();
    const projectId = this.activeProjectId();
    if (view === 'note') {
      const url = noteSlug ? `/notes/${encodeURIComponent(noteSlug)}` : '/notes';
      this.setInternalUrl(url, { stageView: 'note', noteSlug, projectId }, replace);
    } else {
      const url = chatId ? `/synth/${encodeURIComponent(chatId)}` : '/synth';
      this.setInternalUrl(url, { stageView: view, noteSlug, projectId }, replace);
    }
  }

  private upsertNote(note: Record<string, unknown>): void {
    const slug = String(note['slug'] ?? '');
    if (!slug) return;
    this.notes.update((list) => {
      const idx = list.findIndex((n) => String(n['slug']) === slug);
      if (idx >= 0) {
        const next = [...list];
        next[idx] = { ...next[idx], ...note };
        return next;
      }
      return [note, ...list];
    });
  }

  async setStageView(view: StageView): Promise<void> {
    if (view === 'chat' && this.stageView() !== 'chat') {
      await this.notePane()?.flushAutoSave();
    }
    this.stageView.set(view);
    if (view === 'note' || view === 'split') {
      if (!this.activeNoteSlug() && !this.missingNoteSlug()) {
        const pn = this.primaryNoteSlug();
        const fallback = pn || (this.filteredNotes()[0] ? String(this.filteredNotes()[0]['slug']) : '');
        if (fallback) this.activeNoteSlug.set(fallback);
      }
    }
    if (view === 'chat' || view === 'split') {
      if (!this.activeChatId() && !this.missingChatId() && this.filteredChats().length > 0) {
        this.activeChatId.set(String(this.filteredChats()[0]['id']));
        this.syncModelFromActiveChat();
      }
    }
    this.syncStageUrl(view);
  }

  private applyNotesList(nlist: Record<string, unknown>[]): void {
    const wasLoaded = this.notesEverLoaded;
    this.notesEverLoaded = true;
    this.notesLoadError.set('');
    this.notes.set(nlist);
    const pid = this.activeProjectId();
    const scopedList = pid ? nlist.filter((n) => String(n['project_id'] ?? '') === pid) : nlist;
    const routeSlug = this.route.snapshot.paramMap.get('slug') ?? '';
    const freshRouteSlug = routeSlug && routeSlug !== this.consumedRouteSlug ? routeSlug : '';
    if (freshRouteSlug) this.consumedRouteSlug = freshRouteSlug;

    if (!wasLoaded && this.initialRouteSlug) {
      const targetSlug = this.initialRouteSlug;
      this.initialRouteSlug = '';
      if (nlist.some((n) => String(n['slug']) === targetSlug)) {
        this.missingNoteSlug.set('');
        if (this.activeNoteSlug() !== targetSlug) this.activeNoteSlug.set(targetSlug);
      } else {
        this.missingNoteSlug.set(targetSlug);
        this.activeNoteSlug.set('');
      }
      return;
    }

    const curSlug = freshRouteSlug || this.activeNoteSlug();
    if (curSlug) {
      if (nlist.some((n) => String(n['slug']) === curSlug)) {
        this.missingNoteSlug.set('');
        if (this.activeNoteSlug() !== curSlug) this.activeNoteSlug.set(curSlug);
      } else if (freshRouteSlug) {
        this.missingNoteSlug.set(freshRouteSlug);
        this.activeNoteSlug.set('');
      } else if (wasLoaded && !this.selfDeletedNoteSlugs.has(curSlug)) {
        // Keep activeNoteSlug intact so NotePane shows "deleted elsewhere" without jumping focus (U4-5)
      } else {
        this.selfDeletedNoteSlugs.delete(curSlug);
        const pn = this.primaryNoteSlug();
        const nextSlug = pn && scopedList.some((n) => String(n['slug']) === pn)
          ? pn
          : scopedList[0]
            ? String(scopedList[0]['slug'])
            : '';
        this.activeNoteSlug.set(nextSlug);
      }
    } else if (!this.missingNoteSlug() && scopedList.length > 0) {
      const pn = this.primaryNoteSlug();
      const nextSlug = pn && scopedList.some((n) => String(n['slug']) === pn) ? pn : String(scopedList[0]['slug']);
      this.activeNoteSlug.set(nextSlug);
    }
  }

  private applyChatsList(list: Record<string, unknown>[]): void {
    const wasLoaded = this.chatsEverLoaded;
    this.chatsEverLoaded = true;
    const sending = this.sendingChatIds();
    const mergedList = sending.size > 0
      ? (() => {
          const existingById = new Map(this.chats().map((c) => [String(c['id']), c]));
          return list.map((c) => {
            const cid = String(c['id']);
            if (!sending.has(cid)) return c;
            const existing = existingById.get(cid);
            return existing ? { ...c, messages: existing['messages'] ?? c['messages'] } : c;
          });
        })()
      : list;
    this.chats.set(mergedList);
    const pid = this.activeProjectId();
    const scopedList = pid ? list.filter((c) => String(c['project_id'] ?? '') === pid) : list;
    const routeId = this.route.snapshot.paramMap.get('id') ?? '';
    const freshRouteId = routeId && routeId !== this.consumedRouteChatId ? routeId : '';
    if (freshRouteId) this.consumedRouteChatId = freshRouteId;

    if (!wasLoaded && this.initialRouteChatId) {
      const targetId = this.initialRouteChatId;
      this.initialRouteChatId = '';
      if (list.some((c) => String(c['id']) === targetId)) {
        this.missingChatId.set('');
        if (this.activeChatId() !== targetId) this.activeChatId.set(targetId);
        this.syncModelFromActiveChat();
      } else {
        this.missingChatId.set(targetId);
        this.activeChatId.set('');
      }
      return;
    }

    const curId = freshRouteId || this.activeChatId();
    const curValid = Boolean(curId && list.some((c) => String(c['id']) === curId));
    if (curValid) {
      this.missingChatId.set('');
      if (this.activeChatId() !== curId) this.activeChatId.set(curId);
      this.syncModelFromActiveChat();
    } else if (freshRouteId) {
      this.missingChatId.set(freshRouteId);
      this.activeChatId.set('');
    } else if (!this.handlingQuery && !this.missingChatId() && scopedList.length > 0 && !curId) {
      this.activeChatId.set(String(scopedList[0]['id']));
      this.syncModelFromActiveChat();
    } else if (curId && !curValid) {
      this.activeChatId.set(scopedList[0] ? String(scopedList[0]['id']) : '');
      this.syncModelFromActiveChat();
    }
    const curNote = this.activeNoteSlug();
    const nlist = this.notes();
    const scopedNotes = pid ? nlist.filter((n) => String(n['project_id'] ?? '') === pid) : nlist;
    if (!curNote && !this.missingNoteSlug() && this.primaryNoteSlug()) {
      const pn = this.primaryNoteSlug();
      if (scopedNotes.some((n) => String(n['slug']) === pn)) {
        this.activeNoteSlug.set(pn);
      }
    }
  }

  async reloadNotesOnly(): Promise<void> {
    const seq = ++this.notesLoadSeq;
    try {
      const [notesRes, foldersRes] = await Promise.all([
        this.api.client.GET('/api/notes'),
        this.api.client.GET('/api/note-folders'),
      ]);
      if (seq !== this.notesLoadSeq || this.noteSavingActive) {
        if (this.noteSavingActive) this.pendingNotesReload = true;
        return;
      }
      if (foldersRes.data) {
        this.noteFolders.set(foldersRes.data as unknown as NoteFolderNode[]);
      }
      if (notesRes.error) {
        this.notesLoadError.set(extractError(notesRes.error, 'Could not load notes'));
        return;
      }
      if (notesRes.data) {
        this.applyNotesList(notesRes.data as Record<string, unknown>[]);
      }
    } catch {
      if (seq === this.notesLoadSeq) {
        this.notesLoadError.set('Could not load notes — check your connection and retry.');
      }
    }
  }

  async reloadChatsOnly(): Promise<void> {
    const seq = ++this.chatsLoadSeq;
    try {
      const [chatsRes, readerRes] = await Promise.all([
        this.api.client.GET('/api/chats', { params: { query: { kind: 'synth' } } }),
        this.api.client.GET('/api/chats', { params: { query: { kind: 'reader' } } }),
      ]);
      if (seq !== this.chatsLoadSeq) return;
      if (chatsRes.data) {
        this.applyChatsList(chatsRes.data as Record<string, unknown>[]);
      }
      if (readerRes.data) {
        this.readerChats.set(readerRes.data as Record<string, unknown>[]);
      }
    } catch {
      // Transient reload error; will refresh on next event or user action
    }
  }

  async loadAll(): Promise<void> {
    const chatsSeq = ++this.chatsLoadSeq;
    const notesSeq = ++this.notesLoadSeq;
    const settled = await Promise.allSettled([
      this.api.client.GET('/api/synth/projects'),
      this.api.client.GET('/api/chats', { params: { query: { kind: 'synth' } } }),
      this.api.client.GET('/api/chats', { params: { query: { kind: 'reader' } } }),
      this.api.client.GET('/api/notes'),
      this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
      this.api.client.GET('/api/collections'),
      this.api.client.GET('/api/synthesis/clusters'),
      this.api.client.GET('/api/codebooks'),
      this.api.client.GET('/api/studies'),
      this.api.client.GET('/api/reviews', { params: { query: { kind: 'review' } } }),
      this.api.client.GET('/api/knowledge/items', { params: { query: { kind: 'question', active_only: true } } }),
      this.api.client.GET('/api/synthesis/viz'),
      this.api.client.GET('/api/note-folders'),
    ]);

    const val = <T>(r: PromiseSettledResult<T>): T | null => (r.status === 'fulfilled' ? r.value : null);
    const projRes = val(settled[0]);
    const chatsRes = val(settled[1]);
    const readerRes = val(settled[2]);
    const notesRes = val(settled[3]);
    const sourcesRes = val(settled[4]);
    const colsRes = val(settled[5]);
    const clustersRes = val(settled[6]);
    const codebooksRes = val(settled[7]);
    const studiesRes = val(settled[8]);
    const reviewsRes = val(settled[9]);
    const rqRes = val(settled[10]);
    const vizRes = val(settled[11]);
    const foldersRes = val(settled[12]);

    if (projRes?.data) this.projects.set(projRes.data as Record<string, unknown>[]);
    if (foldersRes?.data) this.noteFolders.set(foldersRes.data as unknown as NoteFolderNode[]);
    if (sourcesRes?.data) this.sources.set(sourcesRes.data as Record<string, unknown>[]);
    if (colsRes?.data) this.collections.set(colsRes.data as Record<string, unknown>[]);
    if (clustersRes?.data) this.clusters.set(clustersRes.data as Record<string, unknown>[]);
    if (codebooksRes?.data) this.codebooks.set(codebooksRes.data as Record<string, unknown>[]);
    if (studiesRes?.data) this.studies.set(studiesRes.data as Record<string, unknown>[]);
    if (reviewsRes?.data) this.reviews.set(reviewsRes.data as Record<string, unknown>[]);
    if (rqRes?.data) this.researchQuestions.set(rqRes.data as Record<string, unknown>[]);
    if (vizRes?.data) this.applyVisualizationsList(vizRes.data as Record<string, unknown>[]);

    if (notesRes?.data) {
      if (notesSeq === this.notesLoadSeq && !this.noteSavingActive) {
        this.applyNotesList(notesRes.data as Record<string, unknown>[]);
      } else if (this.noteSavingActive) {
        this.pendingNotesReload = true;
      } else {
        void this.reloadNotesOnly();
      }
    } else if (notesSeq === this.notesLoadSeq && !this.noteSavingActive) {
      const errMsg = notesRes?.error
        ? extractError(notesRes.error, 'Could not load notes')
        : 'Could not load notes — check your connection and retry.';
      this.notesLoadError.set(errMsg);
    }

    if (this.activeProjectId()) {
      void this.loadProjectDetail(this.activeProjectId());
    }

    if (chatsSeq === this.chatsLoadSeq) {
      if (chatsRes?.data) this.applyChatsList(chatsRes.data as Record<string, unknown>[]);
      if (readerRes?.data) this.readerChats.set(readerRes.data as Record<string, unknown>[]);
    }
  }

  async loadAnnotations(): Promise<void> {
    const res = await this.api.client.GET('/api/annotations');
    if (res.data) this.annotations.set(res.data as Record<string, unknown>[]);
  }

  private async bootstrapFromQueryParams(params: {
    note: string;
    sources: string;
    collections: string;
    review: string;
    stance: string;
    prefill: string;
  }): Promise<void> {
    this.handlingQuery = true;
    ++this.chatsLoadSeq;
    try {
      const notesSeq = ++this.notesLoadSeq;
      const notesRes = await this.api.client.GET('/api/notes');
      if (notesRes.data && notesSeq === this.notesLoadSeq && !this.noteSavingActive) {
        this.notes.set(notesRes.data as Record<string, unknown>[]);
      }

      const scope: Record<string, unknown> = {};
      const srcList = params.sources ? params.sources.split(',').map((s) => s.trim()).filter(Boolean) : [];
      const colList = params.collections ? params.collections.split(',').map((s) => s.trim()).filter(Boolean) : [];
      if (srcList.length > 0) scope['sources'] = srcList;
      if (colList.length > 0) scope['collections'] = colList;
      if (params.review) scope['review'] = params.review;

      const matchedNote = params.note ? this.findNote(params.note) : null;
      const noteId = matchedNote ? String(matchedNote['id']) : null;
      const noteSlug = matchedNote ? String(matchedNote['slug']) : params.note;
      const noteTitle = matchedNote ? String(matchedNote['title'] || matchedNote['slug']) : params.note;
      const notePid = matchedNote && matchedNote['project_id'] ? String(matchedNote['project_id']) : null;

      let title = 'Synth session';
      if (noteTitle) {
        title = params.stance === 'devil' ? `Devil’s advocate: ${noteTitle}` : `Spar: ${noteTitle}`;
      } else if (params.review) {
        title = `Review: ${params.review}`;
      } else if (colList.length > 0) {
        title = `Synth: ${colList.join(', ')}`;
      } else if (srcList.length > 0) {
        title = `Synth (${srcList.length} ${srcList.length === 1 ? 'source' : 'sources'})`;
      }

      const res = await this.api.client.POST('/api/chats', {
        body: {
          kind: 'synth',
          title,
          scope,
          ...(notePid ? { project_id: notePid } : {}),
          ...(noteId ? { note_id: noteId } : {}),
          model: this.selectedModel() || '',
        },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not create Synth chat'), 'error');
        return;
      }

      const created = res.data as Record<string, unknown>;
      const newId = String(created['id']);
      if (params.stance) this.stance.set(params.stance);
      if (params.prefill) this.pendingPrefill.set(params.prefill);
      if (noteSlug) this.activeNoteSlug.set(noteSlug);
      if (notePid) this.activeProjectId.set(notePid);
      this.stageView.set(noteSlug ? 'split' : 'chat');

      ++this.chatsLoadSeq;
      this.chats.update((list) => [created, ...list.filter((c) => String(c['id']) !== newId)]);
      this.missingChatId.set('');
      this.activeChatId.set(newId);
      this.setInternalUrl(`/synth/${encodeURIComponent(newId)}`, {
        stageView: noteSlug ? 'split' : 'chat',
        noteSlug,
        projectId: notePid ?? '',
      });
    } finally {
      this.handlingQuery = false;
    }
  }

  private syncModelFromActiveChat(): void {
    const ch = this.activeChat();
    if (!ch) return;
    this.selectedModel.set(String(ch['model'] ?? '').trim());
    this.selectedThinking.set(String(ch['thinking'] ?? '').trim());
  }

  // --- Note Folders & Sidebar Note Actions ---
  toggleFolderCollapse(folderId: string): void {
    this.collapsedFolderIds.update((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }

  toggleCreateFolder(parentId: string | null = null): void {
    if (this.creatingFolderOpen() && (parentId ?? '') === this.newFolderParentId) {
      this.creatingFolderOpen.set(false);
      this.newFolderName = '';
      this.newFolderParentId = '';
      return;
    }
    this.creatingNoteOpen.set(false);
    this.newFolderName = '';
    this.newFolderParentId = parentId ?? '';
    this.creatingFolderOpen.set(true);
  }

  async createNoteFolder(): Promise<void> {
    const name = this.newFolderName.trim();
    if (!name || this.creatingFolderBusy()) return;
    this.creatingFolderBusy.set(true);
    try {
      const parentId = this.newFolderParentId.trim() || null;
      const res = await this.api.client.POST('/api/note-folders', {
        body: { name, ...(parentId ? { parent_id: parentId } : {}) },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not create folder'), 'error');
        return;
      }
      if (parentId) {
        this.collapsedFolderIds.update((prev) => {
          const next = new Set(prev);
          next.delete(parentId);
          return next;
        });
      }
      this.newFolderName = '';
      this.newFolderParentId = '';
      this.creatingFolderOpen.set(false);
      await this.reloadNotesOnly();
      this.toast.show(`Created folder "${name}"`, 'success');
    } catch {
      this.toast.show('Could not create folder', 'error');
    } finally {
      this.creatingFolderBusy.set(false);
    }
  }

  renameFolderParentId = '';

  eligibleFolderParents(folderId: string): NoteFolderNode[] {
    const blocked = folderDescendantIds(this.noteFolders(), folderId);
    return this.noteFolders().filter((f) => !blocked.has(f.id));
  }

  startRenameFolder(folder: NoteFolderNode, ev?: Event): void {
    ev?.stopPropagation();
    this.confirmDeleteFolderId.set('');
    this.renamingFolderId.set(folder.id);
    this.renameFolderName = folder.name;
    this.renameFolderParentId = folder.parent_id ?? '';
  }

  cancelRenameFolder(): void {
    this.renamingFolderId.set('');
    this.renameFolderName = '';
    this.renameFolderParentId = '';
  }

  async submitRenameFolder(folderId: string): Promise<void> {
    const name = this.renameFolderName.trim();
    if (!name || this.renamingFolderBusy()) return;
    this.renamingFolderBusy.set(true);
    try {
      const parentId = this.renameFolderParentId.trim();
      const body = parentId
        ? { name, parent_id: parentId }
        : { name, clear_parent: true };
      const res = await this.api.client.PATCH('/api/note-folders/{ref}', {
        params: { path: { ref: folderId } },
        body,
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not update folder'), 'error');
        return;
      }
      if (parentId) {
        this.collapsedFolderIds.update((prev) => {
          const next = new Set(prev);
          next.delete(parentId);
          return next;
        });
      }
      this.cancelRenameFolder();
      await this.reloadNotesOnly();
    } catch {
      this.toast.show('Could not update folder', 'error');
    } finally {
      this.renamingFolderBusy.set(false);
    }
  }

  async deleteNoteFolder(folderId: string): Promise<void> {
    if (this.deletingFolderId()) return;
    this.deletingFolderId.set(folderId);
    try {
      const res = await this.api.client.DELETE('/api/note-folders/{ref}', {
        params: { path: { ref: folderId } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not delete folder'), 'error');
        return;
      }
      this.confirmDeleteFolderId.set('');
      if (this.newFolderParentId === folderId) this.newFolderParentId = '';
      if (this.newSidebarNoteFolderId === folderId) this.newSidebarNoteFolderId = '';
      if (this.renamingFolderId() === folderId) this.cancelRenameFolder();
      await this.reloadNotesOnly();
      this.toast.show('Folder removed (notes kept)', 'info');
    } catch {
      this.toast.show('Could not delete folder', 'error');
    } finally {
      this.deletingFolderId.set('');
    }
  }

  onNoteDragStart(ev: DragEvent, slug: string): void {
    this.draggingFolderId.set('');
    this.draggingNoteRef.set(slug);
    ev.dataTransfer?.setData('text/plain', `note:${slug}`);
    if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
  }

  onFolderDragStart(ev: DragEvent, folderId: string): void {
    this.draggingNoteRef.set('');
    this.draggingFolderId.set(folderId);
    ev.dataTransfer?.setData('text/plain', `folder:${folderId}`);
    if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
  }

  onFolderDragOver(ev: DragEvent, targetKey: string): void {
    if (!this.draggingNoteRef() && !this.draggingFolderId()) return;
    const dragFid = this.draggingFolderId();
    if (dragFid && targetKey !== '__root__') {
      if (folderDescendantIds(this.noteFolders(), dragFid).has(targetKey)) return;
    }
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
    this.dragOverFolderId.set(targetKey);
  }

  onFolderDragLeave(ev: DragEvent, targetKey: string): void {
    const el = ev.currentTarget as HTMLElement | null;
    const rel = ev.relatedTarget as Node | null;
    if (el && rel && el.contains(rel)) return;
    if (this.dragOverFolderId() === targetKey) this.dragOverFolderId.set('');
  }

  clearNoteDrag(): void {
    this.draggingNoteRef.set('');
    this.draggingFolderId.set('');
    this.dragOverFolderId.set('');
  }

  async onDropToFolder(ev: DragEvent, targetFolderId: string | null): Promise<void> {
    ev.preventDefault();
    const noteSlug = this.draggingNoteRef();
    const folderId = this.draggingFolderId();
    this.clearNoteDrag();
    if (noteSlug) {
      const res = await this.api.client.PATCH('/api/notes/{ref}', {
        params: { path: { ref: noteSlug } },
        body: targetFolderId ? { folder_id: targetFolderId } : { clear_folder: true },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not move note'), 'error');
        return;
      }
      if (targetFolderId) {
        this.collapsedFolderIds.update((prev) => {
          const next = new Set(prev);
          next.delete(targetFolderId);
          return next;
        });
      }
      await this.reloadNotesOnly();
      this.toast.show(targetFolderId ? 'Moved note to folder' : 'Moved note to root', 'success');
    } else if (folderId) {
      if (targetFolderId && folderDescendantIds(this.noteFolders(), folderId).has(targetFolderId)) return;
      const res = await this.api.client.PATCH('/api/note-folders/{ref}', {
        params: { path: { ref: folderId } },
        body: targetFolderId ? { parent_id: targetFolderId } : { clear_parent: true },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not move folder'), 'error');
        return;
      }
      if (targetFolderId) {
        this.collapsedFolderIds.update((prev) => {
          const next = new Set(prev);
          next.delete(targetFolderId);
          return next;
        });
      }
      await this.reloadNotesOnly();
      this.toast.show(targetFolderId ? 'Moved folder' : 'Moved folder to root', 'success');
    }
  }

  toggleSidebarCreateNote(folderId: string | null = null): void {
    if (this.creatingNoteOpen() && (folderId ?? '') === this.newSidebarNoteFolderId) {
      this.creatingNoteOpen.set(false);
      this.newSidebarNoteTitle = '';
      this.newSidebarNoteFolderId = '';
      return;
    }
    this.creatingFolderOpen.set(false);
    this.newSidebarNoteTitle = '';
    this.newSidebarNoteFolderId = folderId ?? '';
    this.creatingNoteOpen.set(true);
  }

  async createSidebarNote(): Promise<void> {
    const title = this.newSidebarNoteTitle.trim();
    if (!title || this.creatingNoteBusy()) return;
    await this.notePane()?.flushAutoSave();
    this.creatingNoteBusy.set(true);
    try {
      const slug = slugify(title, 48) || `note-${Date.now()}`;
      const pid = this.activeProjectId() || null;
      const fid = this.newSidebarNoteFolderId.trim() || null;
      const res = await this.api.client.PUT('/api/notes/{slug}', {
        params: { path: { slug } },
        body: {
          title,
          body_md: '',
          create_only: true,
          ...(pid ? { project_id: pid } : {}),
          ...(fid ? { folder_id: fid } : {}),
        },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not create note'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      const finalSlug = String(created['slug'] || slug);
      ++this.notesLoadSeq;
      this.lastSelfNoteSaveAt = Date.now();
      this.notesLoadError.set('');
      this.missingNoteSlug.set('');
      this.upsertNote({ ...created, slug: finalSlug, title: created['title'] ?? title, body_md: created['body_md'] ?? '' });
      if (fid) {
        this.collapsedFolderIds.update((prev) => {
          const next = new Set(prev);
          next.delete(fid);
          return next;
        });
      }
      this.newSidebarNoteTitle = '';
      this.newSidebarNoteFolderId = '';
      this.creatingNoteOpen.set(false);
      this.rightPaneMode.set('note');
      this.activeNoteSlug.set(finalSlug);
      if (this.stageView() === 'chat') this.stageView.set('note');
      this.syncStageUrl(this.stageView());
      void this.loadAll();
      this.toast.show(`Created "${title}"`, 'success');
    } catch {
      this.toast.show('Could not create note', 'error');
    } finally {
      this.creatingNoteBusy.set(false);
    }
  }

  async selectNoteFromSidebar(slug: string): Promise<void> {
    this.confirmDeleteNoteSlug.set('');
    this.rightPaneMode.set('note');
    if (this.activeNoteSlug() && this.activeNoteSlug() !== slug) {
      await this.notePane()?.flushAutoSave();
    }
    this.missingNoteSlug.set('');
    this.activeNoteSlug.set(slug);
    if (this.stageView() !== 'split') {
      this.stageView.set('note');
      this.syncStageUrl('note', false);
    } else {
      this.syncStageUrl('split');
    }
  }

  private applyVisualizationsList(list: Record<string, unknown>[]): void {
    this.visualizations.set(list);
    const curSlug = this.activeVizSlug();
    if (this.rightPaneMode() === 'figure' && curSlug) {
      if (!list.some((v) => String(v['slug']) === curSlug)) {
        this.activeViz.set(null);
      } else {
        void this.loadActiveViz(curSlug, true);
      }
    }
  }

  async reloadVisualizationsOnly(): Promise<void> {
    try {
      const res = await this.api.client.GET('/api/synthesis/viz');
      if (res.data) this.applyVisualizationsList(res.data as Record<string, unknown>[]);
    } catch {
      // Transient reload error
    }
  }

  async openFigureFromSidebar(slug: string): Promise<void> {
    await this.notePane()?.flushAutoSave();
    this.rightPaneMode.set('figure');
    this.activeVizSlug.set(slug);
    this.vizAction.set('');
    if (this.stageView() === 'chat') {
      this.stageView.set('split');
    }
    await this.loadActiveViz(slug, false);
  }

  openFigureFromChat(slug: string): void {
    void this.openFigureFromSidebar(slug);
  }

  closeFigurePane(): void {
    this.rightPaneMode.set('note');
    this.vizAction.set('');
    if (this.route.snapshot.queryParamMap.has('viz')) {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { viz: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
  }

  private async loadActiveViz(slug: string, silent: boolean): Promise<void> {
    const seq = ++this.vizLoadSeq;
    if (!silent) this.vizLoading.set(true);
    try {
      const res = await this.api.client.GET('/api/synthesis/viz/{slug}', { params: { path: { slug } } });
      if (seq !== this.vizLoadSeq) return;
      if (res.error || !res.data) {
        if (!silent) this.activeViz.set(null);
        return;
      }
      const data = res.data as Record<string, unknown>;
      const meta = (data['meta'] as Record<string, unknown> | undefined) ?? {};
      const spec = (data['spec'] as Record<string, unknown> | undefined) ?? {};
      const layout = (data['layout'] as Record<string, unknown> | undefined) ?? {};
      this.activeViz.set({
        id: String(meta['id'] ?? ''),
        slug: String(meta['slug'] ?? slug),
        title: String(meta['title'] ?? slug),
        kind: String(spec['kind'] ?? 'graph'),
        owner: String(meta['owner'] ?? 'agent'),
        panels: toPanels(layout),
      });
    } finally {
      if (seq === this.vizLoadSeq) this.vizLoading.set(false);
    }
  }

  startVizInChat(): void {
    if (this.stageView() === 'note') {
      this.stageView.set('split');
    }
    if (!this.activeChat()) {
      this.pendingPrefill.set('/viz ');
      void this.createBlankChat();
      return;
    }
    this.chatPanel()?.setDraft('/viz ');
  }

  copyVizLink(slug: string): void {
    void this.toast.copy(`[[viz:${slug}]]`, 'Copied. Paste it on a line of its own in a note.');
  }

  async approveActiveViz(slug: string): Promise<void> {
    if (this.vizMutating()) return;
    this.vizMutating.set(true);
    try {
      const res = await this.api.client.POST('/api/synthesis/viz/{slug}/approve', { params: { path: { slug } } });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not approve figure'), 'error');
        return;
      }
      this.toast.show('Figure approved (human-owned)', 'success');
      await this.reloadVisualizationsOnly();
    } finally {
      this.vizMutating.set(false);
    }
  }

  async renameActiveViz(vz: { slug: string; title: string }): Promise<void> {
    const nextTitle = this.vizRenameTitle.trim();
    if (!nextTitle || this.vizMutating()) return;
    this.vizMutating.set(true);
    try {
      const res = await this.api.client.PATCH('/api/synthesis/viz/{slug}', {
        params: { path: { slug: vz.slug } },
        body: { title: nextTitle },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Rename failed'), 'error');
        return;
      }
      this.vizAction.set('');
      this.toast.show('Figure renamed', 'success');
      await this.reloadVisualizationsOnly();
    } finally {
      this.vizMutating.set(false);
    }
  }

  async deleteActiveViz(vz: { slug: string; title: string }): Promise<void> {
    if (this.vizMutating()) return;
    this.vizMutating.set(true);
    try {
      const res = await this.api.client.DELETE('/api/synthesis/viz/{slug}', { params: { path: { slug: vz.slug } } });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      this.vizAction.set('');
      this.activeViz.set(null);
      this.activeVizSlug.set('');
      this.rightPaneMode.set('note');
      if (this.route.snapshot.queryParamMap.has('viz')) {
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: { viz: null },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });
      }
      this.toast.show('Figure deleted', 'success');
      await this.reloadVisualizationsOnly();
    } finally {
      this.vizMutating.set(false);
    }
  }

  openVizRecord(ref: string): void {
    const src = this.sources().find((s) => String(s['slug']) === ref || String(s['id']) === ref);
    if (src) {
      this.citeModal.openSource(String(src['slug']));
      return;
    }
    this.citeModal.openTarget(ref);
  }

  async onInsertVizInNote(slug: string): Promise<void> {
    this.rightPaneMode.set('note');
    await this.onSendToNote(`[[viz:${slug}]]`);
  }

  async openFirstAvailableNote(): Promise<void> {
    this.missingNoteSlug.set('');
    const first = this.filteredNotes()[0] ?? this.notes()[0];
    if (first) {
      await this.selectNoteFromSidebar(String(first['slug']));
    } else {
      this.syncStageUrl('note');
    }
  }

  async openFirstAvailableChat(): Promise<void> {
    this.missingChatId.set('');
    const first = this.filteredChats()[0] ?? this.chats()[0];
    if (first) {
      await this.selectChat(String(first['id']));
    } else {
      this.syncStageUrl('chat');
    }
  }

  async openNoteInSplit(slug: string): Promise<void> {
    this.rightPaneMode.set('note');
    if (this.activeNoteSlug() && this.activeNoteSlug() !== slug) {
      await this.notePane()?.flushAutoSave();
    }
    this.missingNoteSlug.set('');
    this.activeNoteSlug.set(slug);
    this.stageView.set('split');
    this.syncStageUrl('split');
  }

  readerChatTitle(ch: Record<string, unknown>): string {
    const msgs = (ch['messages'] as Record<string, unknown>[] | undefined) ?? [];
    const firstUser = msgs.find((m) => m['role'] === 'user' && String(m['content'] ?? '').trim());
    if (firstUser) return this.snippetText(String(firstUser['content']), 56);
    const title = String(ch['title'] ?? '').trim();
    return title || 'Source chat';
  }

  readerChatSummary(ch: Record<string, unknown>): string {
    const sid = String(ch['source_id'] ?? '');
    const src = this.sources().find((s) => String(s['id']) === sid);
    const srcName = src ? String(src['slug'] || src['title'] || sid) : sid;
    const msgs = (ch['messages'] as unknown[] | undefined) ?? [];
    const parts = [srcName, `${msgs.length} ${msgs.length === 1 ? 'msg' : 'msgs'}`];
    const dt = this.formatShortDate(String(ch['updated_at'] || ''));
    if (dt) parts.push(dt);
    return parts.filter(Boolean).join(' · ');
  }

  openPaperChat(ch: Record<string, unknown>): void {
    const sid = String(ch['source_id'] ?? '');
    const src = this.sources().find((s) => String(s['id']) === sid);
    const ref = src ? String(src['slug'] || src['id']) : sid;
    if (!ref) return;
    void this.router.navigate(['/sources', ref], { queryParams: { chat: String(ch['id']) } });
  }

  async onNoteDevilAdvocate(ev: NoteDevilEvent): Promise<void> {
    await this.startSparFromNote(ev.slug, ev.linkedSourceIds, ev.projectId, 'devil', ev.statement);
  }

  private async startSparFromNote(
    slug: string,
    linkedSourceIds: string[],
    projectId: string,
    stance: string,
    prefill: string,
  ): Promise<void> {
    const matched = this.findNote(slug);
    const noteId = matched ? String(matched['id']) : null;
    const noteTitle = matched ? String(matched['title'] || matched['slug']) : slug;
    const scope: Record<string, unknown> = {};
    if (linkedSourceIds.length > 0) scope['sources'] = linkedSourceIds;
    const pid = projectId || this.activeProjectId() || null;

    const res = await this.api.client.POST('/api/chats', {
      body: {
        kind: 'synth',
        title: stance === 'devil' ? `Devil’s advocate: ${noteTitle}` : `Spar: ${noteTitle}`,
        scope,
        ...(pid ? { project_id: pid } : {}),
        ...(noteId ? { note_id: noteId } : {}),
        model: this.selectedModel() || '',
        thinking: this.selectedThinking() || '',
      },
    });
    if (res.error || !res.data) {
      this.toast.show(extractError(res.error, 'Could not create Synth chat'), 'error');
      return;
    }
    const created = res.data as Record<string, unknown>;
    const newId = String(created['id']);
    this.stance.set(stance);
    if (prefill) this.pendingPrefill.set(prefill);
    this.activeNoteSlug.set(slug);
    this.stageView.set('split');
    ++this.chatsLoadSeq;
    this.chats.update((list) => [created, ...list.filter((c) => String(c['id']) !== newId)]);
    this.missingChatId.set('');
    this.activeChatId.set(newId);
    this.setInternalUrl(`/synth/${encodeURIComponent(newId)}`, {
      stageView: 'split',
      noteSlug: slug,
      projectId: pid ?? '',
    }, false);
  }

  onNotePaneSaving(saving: boolean): void {
    ++this.notesLoadSeq;
    this.lastSelfNoteSaveAt = Date.now();
    this.noteSavingActive = saving;
    if (!saving && this.pendingNotesReload) {
      this.pendingNotesReload = false;
      void this.reloadNotesOnly();
    }
  }

  onNotePaneSaved(savedNote?: Record<string, unknown>): void {
    ++this.notesLoadSeq;
    this.lastSelfNoteSaveAt = Date.now();
    if (savedNote && savedNote['slug']) {
      this.upsertNote(savedNote);
    } else {
      void this.reloadNotesOnly();
    }
  }

  async onNotePaneCreated(ev: { slug: string; title: string }): Promise<void> {
    ++this.notesLoadSeq;
    this.lastSelfNoteSaveAt = Date.now();
    this.notesLoadError.set('');
    this.missingNoteSlug.set('');
    this.upsertNote({ slug: ev.slug, title: ev.title, body_md: '' });
    this.activeNoteSlug.set(ev.slug);
    this.syncStageUrl(this.stageView());
    void this.loadAll();
  }

  onNotePaneCopyCreated(copy: Record<string, unknown>): void {
    ++this.notesLoadSeq;
    this.lastSelfNoteSaveAt = Date.now();
    if (copy['slug']) this.upsertNote(copy);
  }

  onNotePaneClosed(): void {
    const pid = this.activeProjectId();
    const pool = pid ? this.notes().filter((n) => String(n['project_id'] ?? '') === pid) : this.notes();
    const next = this.filteredNotes()[0] ?? pool[0];
    const nextSlug = next ? String(next['slug']) : '';
    this.activeNoteSlug.set(nextSlug);
    if (this.stageView() === 'note') {
      this.syncStageUrl('note');
    }
  }

  async onNotePaneDeleted(deletedSlug: string): Promise<void> {
    ++this.notesLoadSeq;
    this.selfDeletedNoteSlugs.add(deletedSlug);
    if (this.confirmDeleteNoteSlug() === deletedSlug) this.confirmDeleteNoteSlug.set('');
    this.notes.update((list) => list.filter((n) => String(n['slug']) !== deletedSlug));
    const pid = this.activeProjectId();
    const pool = pid ? this.notes().filter((n) => String(n['project_id'] ?? '') === pid) : this.notes();
    const next = this.filteredNotes()[0] ?? pool[0];
    const nextSlug = next ? String(next['slug']) : '';
    this.activeNoteSlug.set(nextSlug);
    try {
      await this.loadAll();
    } finally {
      this.selfDeletedNoteSlugs.delete(deletedSlug);
    }
    if (this.stageView() === 'note') {
      this.syncStageUrl('note');
    }
  }

  async deleteNoteFromSidebar(slug: string): Promise<void> {
    const clean = slug.trim();
    if (!clean || this.deletingNoteSlug()) return;
    if (this.activeNoteSlug() === clean && this.notePane()) {
      this.deletingNoteSlug.set(clean);
      try {
        await this.notePane()!.deleteActiveNote();
      } catch {
        this.toast.show('Could not delete note', 'error');
      } finally {
        this.confirmDeleteNoteSlug.set('');
        this.deletingNoteSlug.set('');
      }
      return;
    }
    this.deletingNoteSlug.set(clean);
    try {
      this.unsaved.cancelPendingFollowUp(clean);
      if (this.unsaved.isSaving(clean)) {
        await this.unsaved.waitForSave(clean);
      }
      const res = await this.api.client.DELETE('/api/notes/{ref}', {
        params: { path: { ref: clean } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not delete note'), 'error');
        return;
      }
      this.confirmDeleteNoteSlug.set('');
      this.unsaved.clearDraft(clean);
      this.toast.show('Note deleted', 'info');
      if (this.activeNoteSlug() === clean) {
        await this.onNotePaneDeleted(clean);
      } else {
        ++this.notesLoadSeq;
        this.selfDeletedNoteSlugs.add(clean);
        this.notes.update((list) => list.filter((n) => String(n['slug']) !== clean));
        try {
          await this.loadAll();
        } finally {
          this.selfDeletedNoteSlugs.delete(clean);
        }
      }
    } catch {
      this.toast.show('Could not delete note', 'error');
    } finally {
      this.deletingNoteSlug.set('');
    }
  }

  // --- Synthesis Projects & Outputs ---
  projectItemCount(pr: Record<string, unknown>): number {
    return Number(pr['chat_count'] ?? 0) + Number(pr['note_count'] ?? 0);
  }

  toggleNewProjectCol(name: string): void {
    this.newProjectCols.update((set) => {
      const next = new Set(set);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  toggleEditProject(): void {
    const pr = this.activeProject();
    if (!pr) return;
    const next = !this.editingProject();
    this.editingProject.set(next);
    if (next) {
      this.editProjectTitle = String(pr['title'] ?? '');
      this.editProjectDesc = String(pr['description'] ?? '');
      const sc = parseScope(pr['scope']);
      this.editProjectCols.set(new Set(sc.collections));
    }
  }

  toggleEditProjectCol(name: string): void {
    this.editProjectCols.update((set) => {
      const next = new Set(set);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  async saveEditedProject(): Promise<void> {
    const pid = this.activeProjectId();
    const title = this.editProjectTitle.trim();
    if (!pid || !title || this.savingProject()) return;
    this.savingProject.set(true);
    try {
      const existingScope = (this.activeProject()?.['scope'] as Record<string, unknown> | undefined) ?? {};
      const nextScope: Record<string, unknown> = { ...existingScope };
      const cols = Array.from(this.editProjectCols());
      if (cols.length > 0) nextScope['collections'] = cols;
      else delete nextScope['collections'];
      const res = await this.api.client.PATCH('/api/synth/projects/{ref}', {
        params: { path: { ref: pid } },
        body: {
          title,
          description: this.editProjectDesc.trim(),
          scope: nextScope,
        },
      });
      if (res.error) {
        this.toast.show('Could not update project', 'error');
        return;
      }
      this.editingProject.set(false);
      this.toast.show('Project updated', 'success');
      await this.loadAll();
    } finally {
      this.savingProject.set(false);
    }
  }

  async createProject(): Promise<void> {
    const title = this.newProjectTitle.trim();
    if (!title || this.creatingProject()) return;
    this.creatingProject.set(true);
    try {
      const cols = Array.from(this.newProjectCols());
      const res = await this.api.client.POST('/api/synth/projects', {
        body: {
          title,
          description: this.newProjectDesc.trim(),
          scope: cols.length > 0 ? { collections: cols } : {},
        },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not create project'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      this.newProjectTitle = '';
      this.newProjectDesc = '';
      this.newProjectCols.set(new Set());
      this.newProjectOpen.set(false);
      this.toast.show(`Project "${title}" created`, 'success');
      await this.loadAll();
      await this.selectProject(String(created['id']));
    } finally {
      this.creatingProject.set(false);
    }
  }

  async selectProject(pid: string): Promise<void> {
    this.confirmDeleteNoteSlug.set('');
    await this.notePane()?.flushAutoSave();
    this.consumedRouteSlug = this.route.snapshot.paramMap.get('slug') ?? '';
    this.consumedRouteChatId = this.route.snapshot.paramMap.get('id') ?? '';
    this.missingNoteSlug.set('');
    this.missingChatId.set('');
    this.activeProjectId.set(pid);
    this.confirmDeleteProjectId.set('');
    this.editingProject.set(false);
    if (pid) {
      this.activeProjectDetail.set(null);
      void this.loadProjectDetail(pid);
      const projChats = this.chats().filter((c) => String(c['project_id'] ?? '') === pid);
      const projNotes = this.notes().filter((n) => String(n['project_id'] ?? '') === pid);
      this.activeChatId.set(projChats[0] ? String(projChats[0]['id']) : '');
      this.activeNoteSlug.set(projNotes[0] ? String(projNotes[0]['slug']) : '');
      this.syncModelFromActiveChat();
    } else {
      ++this.projectDetailSeq;
      this.activeProjectDetail.set(null);
      if (!this.activeChatId() && this.chats().length > 0) {
        this.activeChatId.set(String(this.chats()[0]['id']));
        this.syncModelFromActiveChat();
      }
      if (!this.activeNoteSlug() && this.notes().length > 0) {
        this.activeNoteSlug.set(String(this.notes()[0]['slug']));
      }
    }
    this.syncStageUrl(this.stageView());
  }

  async loadProjectDetail(pid: string): Promise<void> {
    const seq = ++this.projectDetailSeq;
    const res = await this.api.client.GET('/api/synth/projects/{ref}', { params: { path: { ref: pid } } });
    if (seq !== this.projectDetailSeq || this.activeProjectId() !== pid) return;
    if (res.data) this.activeProjectDetail.set(res.data as Record<string, unknown>);
  }

  async deleteProject(pid: string): Promise<void> {
    const res = await this.api.client.DELETE('/api/synth/projects/{ref}', { params: { path: { ref: pid } } });
    if (res.error) {
      this.toast.show('Could not delete project', 'error');
      return;
    }
    this.confirmDeleteProjectId.set('');
    if (this.activeProjectId() === pid) {
      ++this.projectDetailSeq;
      this.activeProjectId.set('');
      this.activeProjectDetail.set(null);
      this.editingProject.set(false);
    }
    this.toast.show('Project deleted', 'info');
    await this.loadAll();
  }

  async attachRefToCurrentChat(ref: string): Promise<void> {
    if (!this.activeChatId()) {
      await this.createBlankChat();
    }
    if (this.stageView() === 'note') this.stageView.set('split');
    const s = this.activeScope();
    if (s.linked_refs.includes(ref)) {
      this.toast.show('Already linked to current chat', 'info');
      return;
    }
    await this.patchActiveChat({ scope: serializeScope({ ...s, linked_refs: [...s.linked_refs, ref] }) });
    this.toast.show('Linked to current chat', 'success');
  }

  async startFollowupFromRef(ref: string, label: string): Promise<void> {
    if (this.creatingChat()) return;
    this.creatingChat.set(true);
    try {
      const pid = this.activeProjectId() || null;
      const projScope = (this.activeProject()?.['scope'] as Record<string, unknown> | undefined) ?? {};
      const res = await this.api.client.POST('/api/chats', {
        body: {
          kind: 'synth',
          title: `Follow-up: ${label.slice(0, 42)}`,
          project_id: pid,
          scope: { ...projScope, linked_refs: [ref] },
          model: this.selectedModel() || '',
          thinking: this.selectedThinking() || '',
        },
      });
      if (res.data) {
        const created = res.data as Record<string, unknown>;
        const id = String(created['id']);
        ++this.chatsLoadSeq;
        this.chats.update((list) => [created, ...list]);
        this.missingChatId.set('');
        this.activeChatId.set(id);
        if (this.stageView() === 'note') this.stageView.set('chat');
        this.syncStageUrl(this.stageView(), false);
        this.toast.show('Started follow-up chat with linked output', 'success');
      }
    } finally {
      this.creatingChat.set(false);
    }
  }

  openCreateNoteFromReply(text: string): void {
    const chTitle = String(this.activeChat()?.['title'] || 'Synthesis Note');
    this.newNoteFromReplyTitle = chTitle === 'Synth session' ? 'Synthesis Output' : `${chTitle} — Note`;
    this.newNoteFromReplyBody = text.trim();
    this.createNoteOpen.set(true);
  }

  async submitCreateNoteFromReply(): Promise<void> {
    const title = this.newNoteFromReplyTitle.trim();
    const body = this.newNoteFromReplyBody.trim();
    if (!title || !body || this.savingNewNote()) return;
    await this.notePane()?.flushAutoSave();
    this.savingNewNote.set(true);
    try {
      const slug = slugify(title, 48) || `synth-note-${Date.now()}`;
      const pid = this.activeProjectId() || null;
      const res = await this.api.client.PUT('/api/notes/{slug}', {
        params: { path: { slug } },
        body: { title, body_md: body, create_only: true, ...(pid ? { project_id: pid } : {}) },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not create note'), 'error');
        return;
      }
      const note = res.data as Record<string, unknown>;
      const finalSlug = String(note['slug'] || slug);
      ++this.notesLoadSeq;
      this.lastSelfNoteSaveAt = Date.now();
      this.notesLoadError.set('');
      this.missingNoteSlug.set('');
      this.upsertNote({ ...note, slug: finalSlug, title: note['title'] ?? title, body_md: note['body_md'] ?? body });
      this.createNoteOpen.set(false);
      if (this.activeChatId() && note['id']) {
        await this.patchActiveChat({ note_id: String(note['id']) });
      }
      this.rightPaneMode.set('note');
      this.activeNoteSlug.set(finalSlug);
      this.stageView.set('split');
      this.syncStageUrl('split');
      void this.loadAll();
      await this.notePane()?.reloadFromServer(finalSlug);
      this.toast.show(`Created note "${title}"`, 'success');
    } catch {
      this.toast.show('Could not create note', 'error');
    } finally {
      this.savingNewNote.set(false);
    }
  }

  findNote(ref: string): Record<string, unknown> | null {
    const clean = ref.trim();
    if (!clean) return null;
    return this.notes().find((n) => String(n['id']) === clean || String(n['slug']) === clean) ?? null;
  }

  sourceLabel(ref: string): string {
    const match = this.sources().find((s) => String(s['id']) === ref || String(s['slug']) === ref);
    return match ? String(match['slug'] || match['title'] || ref) : ref;
  }

  chatMetaSummary(ch: Record<string, unknown>): string {
    const sc = parseScope(ch['scope']);
    const parts: string[] = [];
    if (sc.review) parts.push(`review:${sc.review}`);
    if (sc.collections.length) parts.push(`${sc.collections.length} col`);
    if (sc.sources.length) parts.push(`${sc.sources.length} ${sc.sources.length === 1 ? 'source' : 'sources'}`);
    if (sc.clusters.length) parts.push(`${sc.clusters.length} cl`);
    if (parts.length === 0) parts.push('All sources');

    const noteCount = (ch['note_id'] ? 1 : 0) + sc.note_ids.length;
    if (noteCount > 0) parts.push(`${noteCount} ${noteCount === 1 ? 'note' : 'notes'}`);
    return parts.join(' · ');
  }

  noteMarksList(n: Record<string, unknown>): Record<string, unknown>[] {
    return (n['marks'] as Record<string, unknown>[] | undefined) ?? [];
  }

  noteMarkTone(n: Record<string, unknown>): string {
    const marks = this.noteMarksList(n);
    const statusOf = (m: Record<string, unknown>) => m['stale'] ? 'stale' : String(m['mark'] ?? m['status'] ?? '').toLowerCase();
    if (marks.some((m) => statusOf(m) === 'contradicted')) return 'danger';
    if (marks.some((m) => statusOf(m) === 'partly' || statusOf(m) === 'stale')) return 'warn';
    if (marks.some((m) => statusOf(m) === 'supported' || statusOf(m) === 'implied')) return 'ok';
    return 'neutral';
  }

  async selectChat(id: string): Promise<void> {
    await this.notePane()?.flushAutoSave();
    this.missingChatId.set('');
    this.activeChatId.set(id);
    this.confirmDeleteChatId.set('');
    this.renamingChatId.set('');
    this.syncModelFromActiveChat();
    const pnSlug = this.primaryNoteSlug();
    if (pnSlug && (!this.activeNoteSlug() || this.stageView() === 'split')) {
      this.activeNoteSlug.set(pnSlug);
    }
    const nextView: StageView = this.stageView() === 'split' ? 'split' : 'chat';
    this.stageView.set(nextView);
    this.syncStageUrl(nextView, false);
  }

  startRenameChat(ch: Record<string, unknown>, ev: Event): void {
    ev.stopPropagation();
    const id = String(ch['id'] ?? '');
    if (!id) return;
    this.confirmDeleteChatId.set('');
    this.renamingChatId.set(id);
    this.renameChatTitle = String(ch['title'] ?? '');
  }

  cancelRenameChat(): void {
    this.renamingChatId.set('');
    this.renameChatTitle = '';
  }

  async submitRenameChat(chatId: string): Promise<void> {
    const nextTitle = this.renameChatTitle.trim();
    if (!chatId || !nextTitle || this.renamingChatBusy()) return;
    this.renamingChatBusy.set(true);
    try {
      await this.patchChatById(chatId, { title: nextTitle });
      this.cancelRenameChat();
      this.toast.show('Chat renamed', 'success');
    } finally {
      this.renamingChatBusy.set(false);
    }
  }

  private deriveChatTitleFromMessage(content: string): string {
    const cleaned = content
      .replace(/^\s*\/[a-z_-]+\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return 'Synth session';
    return cleaned.length > 56 ? `${cleaned.slice(0, 55).trimEnd()}…` : cleaned;
  }

  private isDefaultChatTitle(title: string): boolean {
    const t = title.trim();
    return !t || t === 'Synth session' || t.endsWith(' — Chat');
  }

  async createBlankChat(): Promise<void> {
    if (this.creatingChat()) return;
    this.creatingChat.set(true);
    try {
      const pid = this.activeProjectId() || null;
      const proj = this.activeProject();
      const projScope = (proj?.['scope'] as Record<string, unknown> | undefined) ?? {};
      const res = await this.api.client.POST('/api/chats', {
        body: {
          kind: 'synth',
          title: proj ? `${String(proj['title'])} — Chat` : 'Synth session',
          project_id: pid,
          scope: proj ? projScope : {},
          model: this.selectedModel() || '',
          thinking: this.selectedThinking() || '',
        },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not create chat'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      const id = String(created['id']);
      ++this.chatsLoadSeq;
      this.chats.update((list) => [created, ...list]);
      this.missingChatId.set('');
      this.activeChatId.set(id);
      const nextView: StageView = this.stageView() === 'split' ? 'split' : 'chat';
      this.stageView.set(nextView);
      this.syncStageUrl(nextView, false);
    } finally {
      this.creatingChat.set(false);
    }
  }

  async deleteChat(chatId: string): Promise<void> {
    const res = await this.api.client.DELETE('/api/chats/{chat_id}', {
      params: { path: { chat_id: chatId } },
    });
    if (res.error) {
      this.toast.show(extractError(res.error, 'Delete failed'), 'error');
      return;
    }
    this.confirmDeleteChatId.set('');
    this.ws.clearChatQueue(chatId);
    this.ws.setChatDraft(chatId, '');
    this.ws.setChatError(chatId, '');
    if (this.renamingChatId() === chatId) this.cancelRenameChat();
    ++this.chatsLoadSeq;
    this.chats.update((list) => list.filter((c) => String(c['id']) !== chatId));
    if (this.activeChatId() === chatId) {
      const pid = this.activeProjectId();
      const pool = pid ? this.chats().filter((c) => String(c['project_id'] ?? '') === pid) : this.chats();
      const next = this.filteredChats()[0] ?? pool[0];
      const nextId = next ? String(next['id']) : '';
      this.activeChatId.set(nextId);
      if (nextId) {
        this.syncModelFromActiveChat();
      } else {
        this.selectedModel.set('');
        this.selectedThinking.set('');
      }
      if (this.stageView() !== 'note') {
        this.syncStageUrl(this.stageView());
      }
    }
    this.toast.show('Chat deleted', 'info');
  }

  // --- Scope & Note Attachment Mutations ---
  toggleScopePopover(ev: Event): void {
    ev.stopPropagation();
    this.notePopoverOpen.set(false);
    this.scopePopoverOpen.update((v) => !v);
    if (this.scopePopoverOpen()) this.scopeSearch.set('');
  }

  toggleNotePopover(ev: Event): void {
    ev.stopPropagation();
    this.scopePopoverOpen.set(false);
    this.notePopoverOpen.update((v) => !v);
    if (this.notePopoverOpen()) this.attachNoteSearch.set('');
  }

  private async patchActiveChat(patch: {
    title?: string;
    model?: string;
    thinking?: string;
    scope?: Record<string, unknown>;
    note_id?: string | null;
    clear_note?: boolean;
  }): Promise<void> {
    const chatId = this.activeChatId();
    if (!chatId) return;
    await this.patchChatById(chatId, patch);
  }

  private async patchChatById(
    chatId: string,
    patch: {
      title?: string;
      model?: string;
      thinking?: string;
      scope?: Record<string, unknown>;
      note_id?: string | null;
      clear_note?: boolean;
    },
  ): Promise<void> {
    if (!chatId) return;
    const seq = (this.chatPatchSeq.get(chatId) ?? 0) + 1;
    this.chatPatchSeq.set(chatId, seq);

    // Apply optimistically so rapid clicks read the latest state immediately (U4-23)
    this.chats.update((list) =>
      list.map((c) => {
        if (String(c['id']) !== chatId) return c;
        const next: Record<string, unknown> = { ...c };
        if (patch.title !== undefined) next['title'] = patch.title;
        if (patch.model !== undefined) next['model'] = patch.model;
        if (patch.thinking !== undefined) next['thinking'] = patch.thinking;
        if (patch.scope !== undefined) next['scope'] = patch.scope;
        if (patch.clear_note) next['note_id'] = null;
        else if (patch.note_id !== undefined) next['note_id'] = patch.note_id;
        return next;
      }),
    );

    const prevChain = this.chatPatchChains.get(chatId) ?? Promise.resolve();
    const run = prevChain
      .catch(() => {})
      .then(async () => {
        try {
          const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
            params: { path: { chat_id: chatId } },
            body: patch,
          });
          if (res.error) {
            this.toast.show(extractError(res.error, 'Could not update chat'), 'error');
            if (seq === this.chatPatchSeq.get(chatId)) {
              void this.reloadChatsOnly();
              if (this.activeChatId() === chatId) {
                this.syncModelFromActiveChat();
                this.chatSyncRev.update((v) => v + 1);
              }
            }
            return;
          }
          if (res.data && seq === this.chatPatchSeq.get(chatId)) {
            ++this.chatsLoadSeq;
            const updated = res.data as Record<string, unknown>;
            this.chats.update((list) =>
              list.map((c) => {
                if (String(c['id']) !== chatId) return c;
                return this.sendingChatIds().has(chatId) ? mergeChatMetadata(c, updated) : updated;
              }),
            );
            if (this.activeChatId() === chatId) {
              this.syncModelFromActiveChat();
            }
          }
        } catch {
          this.toast.show('Could not update chat', 'error');
          if (seq === this.chatPatchSeq.get(chatId)) {
            void this.reloadChatsOnly();
            if (this.activeChatId() === chatId) {
              this.syncModelFromActiveChat();
              this.chatSyncRev.update((v) => v + 1);
            }
          }
        }
      });

    this.chatPatchChains.set(chatId, run);
    await run;
    if (this.chatPatchChains.get(chatId) === run) {
      this.chatPatchChains.delete(chatId);
    }
  }

  isPaperInScope(p: Record<string, unknown>): boolean {
    const srcs = this.activeScope().sources;
    return srcs.includes(String(p['id'])) || srcs.includes(String(p['slug']));
  }

  async toggleScopeCollection(name: string): Promise<void> {
    const s = this.activeScope();
    const cols = s.collections.includes(name) ? s.collections.filter((x) => x !== name) : [...s.collections, name];
    await this.patchActiveChat({ scope: serializeScope({ ...s, collections: cols }) });
  }

  async removeScopeCollection(name: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, collections: s.collections.filter((x) => x !== name) }) });
  }

  async toggleScopeSource(p: Record<string, unknown>): Promise<void> {
    const id = String(p['id']);
    const slug = String(p['slug']);
    const s = this.activeScope();
    const present = s.sources.includes(id) || s.sources.includes(slug);
    const next = present ? s.sources.filter((x) => x !== id && x !== slug) : [...s.sources, id];
    await this.patchActiveChat({ scope: serializeScope({ ...s, sources: next }) });
  }

  async removeScopeSource(ref: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, sources: s.sources.filter((x) => x !== ref) }) });
  }

  async toggleScopeCluster(slug: string): Promise<void> {
    const s = this.activeScope();
    const next = s.clusters.includes(slug) ? s.clusters.filter((x) => x !== slug) : [...s.clusters, slug];
    await this.patchActiveChat({ scope: serializeScope({ ...s, clusters: next }) });
  }

  async removeScopeCluster(slug: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, clusters: s.clusters.filter((x) => x !== slug) }) });
  }

  async toggleScopeCodebook(slug: string): Promise<void> {
    const s = this.activeScope();
    const next = s.codebooks.includes(slug) ? s.codebooks.filter((x) => x !== slug) : [...s.codebooks, slug];
    await this.patchActiveChat({ scope: serializeScope({ ...s, codebooks: next }) });
  }

  async removeScopeCodebook(slug: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, codebooks: s.codebooks.filter((x) => x !== slug) }) });
  }

  async toggleScopeStudy(name: string): Promise<void> {
    const s = this.activeScope();
    const next = s.studies.includes(name) ? s.studies.filter((x) => x !== name) : [...s.studies, name];
    await this.patchActiveChat({ scope: serializeScope({ ...s, studies: next }) });
  }

  async removeScopeStudy(name: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, studies: s.studies.filter((x) => x !== name) }) });
  }

  async toggleScopeReview(slug: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, review: s.review === slug ? '' : slug }) });
  }

  async clearScopeReview(): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, review: '' }) });
  }

  async clearAllPaperScope(): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({
      scope: serializeScope({ collections: [], sources: [], clusters: [], codebooks: [], studies: [], review: '', note_ids: s.note_ids, linked_refs: s.linked_refs }),
    });
  }

  isNoteAttached(note: Record<string, unknown>): boolean {
    const id = String(note['id'] ?? '');
    const slug = String(note['slug'] ?? '');
    const p = this.primaryNote();
    if (p && (String(p['id']) === id || String(p['slug']) === slug)) return true;
    return this.extraAttachedNotes().some((n) => String(n['id']) === id || String(n['slug']) === slug);
  }

  async toggleAttachedNote(note: Record<string, unknown>): Promise<void> {
    const id = String(note['id']);
    const slug = String(note['slug']);
    const p = this.primaryNote();
    if (!p) {
      await this.patchActiveChat({ note_id: id });
      return;
    }
    if (String(p['id']) === id || String(p['slug']) === slug) {
      await this.detachPrimaryNote();
      return;
    }
    const s = this.activeScope();
    const alreadyExtra = s.note_ids.some((x) => x === id || x === slug);
    const nextIds = alreadyExtra ? s.note_ids.filter((x) => x !== id && x !== slug) : [...s.note_ids, id];
    await this.patchActiveChat({ scope: serializeScope({ ...s, note_ids: nextIds }) });
  }

  async detachPrimaryNote(): Promise<void> {
    const extras = this.extraAttachedNotes();
    const s = this.activeScope();
    if (extras.length > 0) {
      const promote = extras[0];
      const promoteId = String(promote['id']);
      const promoteSlug = String(promote['slug']);
      const remaining = s.note_ids.filter((x) => x !== promoteId && x !== promoteSlug);
      await this.patchActiveChat({
        note_id: promoteId,
        scope: serializeScope({ ...s, note_ids: remaining }),
      });
    } else {
      await this.patchActiveChat({ clear_note: true });
    }
  }

  async detachExtraNote(id: string, slug: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({
      scope: serializeScope({ ...s, note_ids: s.note_ids.filter((x) => x !== id && x !== slug) }),
    });
  }

  // --- Chat Turns & Actions ---
  onModelChange(model: string): void {
    this.selectedModel.set(model);
    if (this.activeChatId()) void this.patchActiveChat({ model });
  }

  onThinkingChange(thinking: string): void {
    this.selectedThinking.set(thinking);
    if (this.activeChatId()) void this.patchActiveChat({ thinking });
  }

  onLinkedRefsChange(refs: string[]): void {
    const s = this.activeScope();
    if (this.activeChatId()) {
      void this.patchActiveChat({ scope: serializeScope({ ...s, linked_refs: refs }) });
    }
  }

  onProposeChange(val: boolean): void {
    this.allowPropose.set(val);
  }

  async onSendTurn(ev: ChatSendEvent): Promise<void> {
    const chatId = this.activeChatId();
    if (!chatId || this.sendingChatIds().has(chatId)) return;
    const allSlugs = this.allAttachedNoteSlugs();
    if (allSlugs.length > 0) {
      await this.notePane()?.flushAutoSave();
    }
    const prevChat = this.chats().find((c) => String(c['id']) === chatId) ?? null;
    const prevMsgs = (prevChat?.['messages'] as Record<string, unknown>[] | undefined) ?? [];
    const shouldAutoTitle =
      Boolean(prevChat) &&
      prevMsgs.length === 0 &&
      this.isDefaultChatTitle(String(prevChat?.['title'] ?? ''));
    const autoTitle = shouldAutoTitle ? this.deriveChatTitleFromMessage(ev.content) : '';
    if (prevChat) {
      this.chats.update((list) =>
        list.map((c) =>
          String(c['id']) === chatId
            ? { ...c, messages: [...prevMsgs, { role: 'user', content: ev.content, stance: ev.stance || 'discuss' }] }
            : c,
        ),
      );
    }
    this.sendingChatIds.update((set) => {
      const next = new Set(set);
      next.add(chatId);
      return next;
    });
    try {
      const primarySlug = this.primaryNoteSlug();
      const res = await this.api.client.POST('/api/chats/{chat_id}/turn', {
        params: { path: { chat_id: chatId } },
        body: {
          content: ev.content,
          model: ev.model || null,
          thinking: ev.thinking,
          stance: ev.stance || 'discuss',
          propose: ev.propose,
          note_slug: primarySlug || null,
          note_slugs: allSlugs.length > 0 ? allSlugs : null,
          linked_refs: ev.linkedRefs.length > 0 ? ev.linkedRefs : null,
        },
      });
      if (res.error) {
        if (prevChat) {
          this.chats.update((list) => list.map((c) => (String(c['id']) === chatId ? prevChat : c)));
        }
        if (this.ws.queuedChatMessages(chatId).length > 0) this.ws.setChatQueuePaused(chatId, true);
        const errMsg = extractError(res.error, 'Synth turn failed');
        this.ws.setChatError(chatId, errMsg);
        this.toast.show(errMsg, 'error');
        return;
      }
      if (res.data) {
        ++this.chatsLoadSeq;
        const updated = res.data as Record<string, unknown>;
        this.chats.update((list) => list.map((c) => (String(c['id']) === chatId ? updated : c)));
        if (autoTitle && this.isDefaultChatTitle(String(updated['title'] ?? ''))) {
          void this.patchChatById(chatId, { title: autoTitle });
        }
      }
    } catch {
      if (prevChat) {
        this.chats.update((list) => list.map((c) => (String(c['id']) === chatId ? prevChat : c)));
      }
      if (this.ws.queuedChatMessages(chatId).length > 0) this.ws.setChatQueuePaused(chatId, true);
      this.ws.setChatError(chatId, 'Synth turn failed — network error');
      this.toast.show('Synth turn failed — network error', 'error');
    } finally {
      this.ws.markChatInactive(chatId);
      this.sendingChatIds.update((set) => {
        const next = new Set(set);
        next.delete(chatId);
        return next;
      });
    }
  }

  onActiveChatUpdated(updated: Record<string, unknown>): void {
    const cid = String(updated['id'] ?? '');
    if (!cid) return;
    ++this.chatsLoadSeq;
    this.chats.update((list) => list.map((c) => (String(c['id']) === cid ? updated : c)));
  }

  async onStopTurn(): Promise<void> {
    const chatId = this.activeChatId();
    const isActive = Boolean(
      chatId &&
        (this.sendingChatIds().has(chatId) ||
          this.ws.activeChatStream(chatId)?.running ||
          this.activeChat()?.['running']),
    );
    if (!chatId || !isActive) return;
    const res = await this.api.client.POST('/api/chats/{chat_id}/stop', {
      params: { path: { chat_id: chatId } },
    });
    if (res.error) {
      this.toast.show(extractError(res.error, 'Could not stop turn'), 'error');
      return;
    }
    this.toast.show('Stopped generation', 'info');
  }

  async onSendToNote(text: string): Promise<void> {
    const chunk = text.trim();
    if (!chunk) return;
    await this.notePane()?.flushAutoSave();
    const existingSlug = this.activeNoteSlug() || this.primaryNoteSlug();
    const targetRef = existingSlug || 'synth-notes';
    const res = await this.api.client.POST('/api/notes/{ref}/append', {
      params: { path: { ref: targetRef } },
      body: {
        text: chunk,
        create_title: existingSlug ? null : 'Synth Notes',
        ...(this.activeProjectId() ? { project_id: this.activeProjectId() } : {}),
      },
    });
    if (res.error || !res.data) {
      this.toast.show(extractError(res.error, 'Could not append to note'), 'error');
      return;
    }
    const note = res.data as Record<string, unknown>;
    const noteId = String(note['id'] ?? '');
    const noteSlug = String(note['slug'] || targetRef);
    const noteTitle = String(note['title'] || noteSlug);
    ++this.notesLoadSeq;
    this.lastSelfNoteSaveAt = Date.now();
    this.upsertNote({ ...note, slug: noteSlug, title: noteTitle });
    if (!this.primaryNoteSlug() && noteId && this.activeChatId()) {
      await this.patchActiveChat({ note_id: noteId });
    }
    this.rightPaneMode.set('note');
    this.activeNoteSlug.set(noteSlug);
    this.stageView.set('split');
    this.syncStageUrl('split');
    void this.loadAll();
    await this.notePane()?.reloadFromServer(noteSlug);
    queueMicrotask(() => void this.notePane()?.reloadFromServer(noteSlug));
    this.toast.show(`Appended to "${noteTitle}"`, 'success');
  }

  openSaveSynthesis(text: string): void {
    this.synthStatement = text.trim();
    this.synthGrade = '';
    this.synthGradeBasis = '';
    this.synthRqId = '';
    this.saveSynthOpen.set(true);
  }

  closeSaveSynthesis(): void {
    this.saveSynthOpen.set(false);
    this.synthStatement = '';
    this.synthGrade = '';
    this.synthGradeBasis = '';
    this.synthRqId = '';
  }

  private async resolveScopedReviewId(scopeReview: string): Promise<string | null> {
    const ref = scopeReview.trim();
    if (!ref) return null;
    const findMatch = (list: Record<string, unknown>[]) =>
      list.find((r) => String(r['slug'] ?? '') === ref || String(r['id'] ?? '') === ref);
    let matched = findMatch(this.reviews());
    if (!matched) {
      const revRes = await this.api.client.GET('/api/reviews', { params: { query: { kind: 'review' } } });
      if (revRes.data) {
        const list = revRes.data as Record<string, unknown>[];
        this.reviews.set(list);
        matched = findMatch(list);
      }
    }
    if (matched?.['id']) return String(matched['id']);
    return ref.startsWith('rev-') ? ref : null;
  }

  async submitSynthesis(): Promise<void> {
    const stmt = this.synthStatement.trim();
    if (!stmt || this.savingSynth()) return;
    this.savingSynth.set(true);
    try {
      const scopeReview = this.activeScope().review.trim();
      const reviewId = scopeReview ? await this.resolveScopedReviewId(scopeReview) : null;
      if (scopeReview && !reviewId) {
        this.toast.show(`Could not resolve scoped review "${scopeReview}"`, 'error');
        return;
      }

      const result = await saveSynthesizedFinding(this.api, {
        statement: stmt,
        answerRqId: this.synthRqId,
        reviewOptions: this.synthRqOptions().reviewOptions,
        reviewId,
        projectId: this.activeProjectId() || null,
        gradeLevel: this.synthGrade,
        gradeBasis: this.synthGradeBasis,
        omitBlankBasis: true,
        requireData: true,
        saveErrorFallback: 'Could not save finding',
        onRqResolved: (rqId, createdRq) => {
          this.synthRqId = rqId;
          if (createdRq) {
            this.researchQuestions.update((list) =>
              list.some((it) => String(it['id']) === rqId) ? list : [...list, createdRq],
            );
          }
        },
      });
      if (!result.ok) {
        this.toast.show(result.error, 'error');
        return;
      }
      const id = String(result.data?.['id'] ?? '');
      this.toast.show(id ? `Saved synthesized finding ${id} ✓` : 'Saved synthesized finding ✓', 'success');
      if (this.activeProjectId()) void this.loadProjectDetail(this.activeProjectId());
      this.closeSaveSynthesis();
    } catch (e) {
      this.toast.show(extractError(e, 'Could not save finding'), 'error');
    } finally {
      this.savingSynth.set(false);
    }
  }

  snippetText(text: string, max = 180): string {
    return truncateText(text, max, { collapseWhitespace: true });
  }

  formatShortDate(iso: string): string {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
}

import { Component, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FocusTrapDirective } from '../../core/focus-trap';
import { NoteTreeSectionComponent } from '../../shared/note-tree-section.component';
import { SynthStore } from './synth.store';

@Component({
  selector: 'lk-synth-rail',
  standalone: true,
  imports: [FormsModule, FocusTrapDirective, NoteTreeSectionComponent],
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
          <lk-note-tree-section
            [ctrl]="store.noteTree"
            [collapsible]="true"
            [collapsed]="store.notesCollapsed()"
            [notesLoadError]="store.notesLoadError()"
            [activeProjectId]="store.activeProjectId()"
            [showResearchBadges]="true"
            [noteMarksList]="noteMarksListBound"
            [noteMarkTone]="noteMarkToneBound"
            (collapsedChange)="store.notesCollapsed.set($event)"
            (retryLoad)="store.reloadNotesOnly()"
            (showAllNotes)="store.selectProject('')"
          />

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
    .mark-pill {
      padding: 0.03rem 0.38rem;
      border-radius: 999px;
      font-size: 0.68rem;
      font-weight: 600;
      background: var(--surface-2);
      color: var(--muted);
    }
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
  readonly noteMarksListBound = (n: Record<string, unknown>) => this.store.noteMarksList(n);
  readonly noteMarkToneBound = (n: Record<string, unknown>) => this.store.noteMarkTone(n);
}

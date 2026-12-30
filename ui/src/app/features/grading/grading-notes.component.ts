import {
  Component,
  ElementRef,
  HostListener,
  effect,
  inject,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DRAFT_CHAT_ID } from '../../core/chat-scope';
import { FocusTrapDirective } from '../../core/focus-trap';
import { ChatPanelComponent } from '../../shared/chat-panel.component';
import { ChatScopeBarComponent } from '../../shared/chat-scope-bar.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { NoteTreeSectionComponent } from '../../shared/note-tree-section.component';
import { WorkspaceChatListComponent } from '../../shared/workspace-chat-list.component';
import { NotePaneComponent } from '../synth/note-pane.component';
import { GradingNotesStore } from './grading-notes.store';

@Component({
  selector: 'lk-grading-notes',
  standalone: true,
  providers: [GradingNotesStore],
  imports: [
    FormsModule,
    FocusTrapDirective,
    NoteTreeSectionComponent,
    WorkspaceChatListComponent,
    NotePaneComponent,
    ChatScopeBarComponent,
    ChatPanelComponent,
    ExportMenuComponent,
  ],
  template: `
    <div class="gn-workspace" [class.rail-collapsed]="store.railCollapsed()">
      @if (!store.railCollapsed()) {
        <aside class="gn-rail" aria-label="Grading notes, folders, and comparison chats">
          <div class="rail-head-bar">
            <span class="rail-brand">Grading Notes</span>
            <button
              type="button"
              class="ghost sm icon-btn"
              (click)="store.railCollapsed.set(true)"
              aria-label="Collapse notes sidebar"
              title="Collapse sidebar"
            >
              «
            </button>
          </div>

          <div class="rail-filter">
            <input
              type="search"
              [ngModel]="store.railFilter()"
              (ngModelChange)="store.railFilter.set($event)"
              name="gnRailFilter"
              placeholder="Filter grading notes &amp; chats…"
              class="filter-input"
              aria-label="Filter grading notes and chats"
            />
          </div>

          <div class="rail-scroll">
            <lk-note-tree-section
              [ctrl]="store.noteTree"
              [collapsible]="true"
              [collapsed]="store.notesCollapsed()"
              [notesLoadError]="store.notesLoadError()"
              emptyLabel="No grading notes yet."
              noMatchLabel="No matching grading notes."
              treeAriaLabel="Grading notes and folders"
              (collapsedChange)="store.notesCollapsed.set($event)"
              (retryLoad)="store.reloadNotes()"
            />

            <lk-workspace-chat-list
              [chats]="store.filteredChats()"
              [activeChatId]="store.activeChatId()"
              [chatVisible]="store.stageView() !== 'note'"
              [collapsed]="store.chatsCollapsed()"
              [creatingChat]="store.creatingChat()"
              [renamingChatId]="store.renamingChatId()"
              [renamingChatBusy]="store.renamingChatBusy()"
              [renameChatTitle]="store.renameChatTitle"
              [confirmDeleteChatId]="store.confirmDeleteChatId()"
              emptyLabel="No comparison chats yet."
              [filterActive]="!!store.railFilter().trim()"
              [metaSummary]="chatMetaSummaryBound"
              defaultTitle="Comparison chat"
              listAriaLabel="Saved comparison chats"
              (collapsedChange)="store.chatsCollapsed.set($event)"
              (createChat)="store.createBlankChat()"
              (selectChat)="store.selectChat($event)"
              (startRename)="store.startRenameChat($event.chat, $event.event)"
              (cancelRename)="store.cancelRenameChat()"
              (submitRename)="store.submitRenameChat($event)"
              (renameTitleChange)="store.renameChatTitle = $event"
              (confirmDeleteChange)="store.confirmDeleteChatId.set($event)"
              (deleteChat)="store.deleteChat($event)"
            />
          </div>
        </aside>
      }

      <section class="workspace-main" aria-label="Grading notes and comparison workspace">
        <header class="ws-topbar">
          <div class="ws-top-left">
            @if (store.railCollapsed()) {
              <button type="button" class="ghost sm" (click)="store.railCollapsed.set(false)" title="Show grading notes sidebar">
                » Grading Notes
              </button>
            } @else {
              <span class="ws-brand-lbl muted">Grading Notes</span>
            }
          </div>

          <div class="seg stage-seg" role="tablist" aria-label="Grading workspace view">
            <button
              type="button"
              role="tab"
              [attr.aria-selected]="store.stageView() === 'note'"
              [class.active]="store.stageView() === 'note'"
              (click)="store.setStageView('note')"
            >
              Note
            </button>
            <button
              type="button"
              role="tab"
              [attr.aria-selected]="store.stageView() === 'split'"
              [class.active]="store.stageView() === 'split'"
              (click)="store.setStageView('split')"
              title="View Grading Note editor and comparison chat side by side"
            >
              Split
            </button>
            <button
              type="button"
              role="tab"
              [attr.aria-selected]="store.stageView() === 'chat'"
              [class.active]="store.stageView() === 'chat'"
              (click)="store.setStageView('chat')"
            >
              Chat
            </button>
          </div>

          @if (store.activeChatId() && store.activeChatId() !== DRAFT_CHAT_ID && store.stageView() !== 'note') {
            <div class="ws-top-right">
              <lk-export-menu kind="chat" [entityId]="store.activeChatId()" [compact]="true" />
            </div>
          }
        </header>

        <div class="stage-grid" [class.split-stage]="store.stageView() === 'split'">
          <section
            class="note-column"
            [class.pane-hidden]="store.stageView() === 'chat'"
            [attr.aria-hidden]="store.stageView() === 'chat' ? 'true' : null"
            aria-label="Grading note editor"
          >
            <lk-note-pane
              scope="grading"
              [noteSlug]="store.activeNoteSlug()"
              [notes]="store.notes()"
              [folders]="store.noteFolders()"
              [compact]="store.stageView() === 'split'"
              [notesLoadError]="store.notesLoadError()"
              [missingNoteSlug]="store.missingNoteSlug()"
              (noteSaving)="store.onNotePaneSaving($event)"
              (noteSaved)="store.onNotePaneSaved($event)"
              (noteDeleted)="store.onNotePaneDeleted($event)"
              (noteCreated)="store.onNotePaneCreated($event)"
              (noteCopyCreated)="store.onNotePaneCopyCreated($event)"
              (noteClosed)="store.onNotePaneClosed()"
              (retryLoadNotes)="store.reloadNotes()"
              (openAvailableNote)="store.openFirstAvailableNote()"
            />
          </section>

          <section
            class="chat-column"
            [class.pane-hidden]="store.stageView() === 'note'"
            [attr.aria-hidden]="store.stageView() === 'note' ? 'true' : null"
            aria-label="Grading comparison chat"
          >
            <div class="chat-stage-wrap">
              @if (store.activeChat()) {
                <lk-chat-scope-bar
                  mode="grading"
                  [splitStage]="store.stageView() === 'split'"
                  [scope]="store.activeScope()"
                  [scopePopoverOpen]="store.scopePopoverOpen()"
                  [notePopoverOpen]="store.notePopoverOpen()"
                  [scopeSearch]="store.scopeSearch()"
                  [attachNoteSearch]="store.attachNoteSearch()"
                  [manuscripts]="store.filteredManuscripts()"
                  [collections]="store.filteredCollections()"
                  [papers]="store.filteredPapers()"
                  [reviews]="store.filteredReviews()"
                  [studies]="store.filteredStudies()"
                  [clusters]="store.filteredClusters()"
                  [primaryNote]="store.primaryNote()"
                  [extraAttachedNotes]="store.extraAttachedNotes()"
                  [attachableNotes]="store.filteredAttachNotes()"
                  [sourceLabel]="sourceLabelBound"
                  [manuscriptLabel]="manuscriptLabelBound"
                  [isPaperInScope]="isPaperInScopeBound"
                  [isManuscriptInScope]="isManuscriptInScopeBound"
                  [isNoteAttached]="isNoteAttachedBound"
                  (toggleScopePopover)="store.toggleScopePopover($event)"
                  (closeScopePopover)="store.scopePopoverOpen.set(false)"
                  (scopeSearchChange)="store.scopeSearch.set($event)"
                  (toggleNotePopover)="store.toggleNotePopover($event)"
                  (closeNotePopover)="store.notePopoverOpen.set(false)"
                  (attachNoteSearchChange)="store.attachNoteSearch.set($event)"
                  (toggleManuscript)="store.toggleScopeManuscript($event)"
                  (removeManuscript)="store.removeScopeManuscript($event)"
                  (toggleAllResearch)="store.toggleAllResearch()"
                  (clearAllScope)="store.clearAllScope()"
                  (toggleCollection)="store.toggleScopeCollection($event)"
                  (removeCollection)="store.removeScopeCollection($event)"
                  (toggleSource)="store.toggleScopeSource($event)"
                  (removeSource)="store.removeScopeSource($event)"
                  (toggleStudy)="store.toggleScopeStudy($event)"
                  (removeStudy)="store.removeScopeStudy($event)"
                  (toggleCluster)="store.toggleScopeCluster($event)"
                  (removeCluster)="store.removeScopeCluster($event)"
                  (toggleReview)="store.toggleScopeReview($event)"
                  (clearReview)="store.clearScopeReview()"
                  (openNote)="store.openNoteInSplit($event)"
                  (toggleNote)="store.toggleAttachedNote($event)"
                  (detachPrimaryNote)="store.detachPrimaryNote()"
                  (detachExtraNote)="store.detachExtraNote($event.id, $event.slug)"
                />
              }

              @if (store.createNoteOpen()) {
                <section
                  class="save-note-card"
                  aria-label="Save reply as new grading note"
                  lkFocusTrap
                  [trapEscape]="true"
                  (escapeClose)="store.createNoteOpen.set(false)"
                >
                  <div class="row between save-note-head">
                    <strong>Create Grading Note</strong>
                    <button type="button" class="ghost sm" (click)="store.createNoteOpen.set(false)">Cancel</button>
                  </div>
                  <form class="save-note-form" (ngSubmit)="store.submitCreateNoteFromReply()">
                    <input
                      type="text"
                      [(ngModel)]="store.newNoteFromReplyTitle"
                      name="gnNewNoteReplyTitle"
                      placeholder="Note title…"
                      required
                      data-autofocus
                    />
                    <textarea
                      [(ngModel)]="store.newNoteFromReplyBody"
                      name="gnNewNoteReplyBody"
                      rows="4"
                      placeholder="Markdown note content…"
                      required
                    ></textarea>
                    <div class="row between">
                      <span class="muted">Opens beside the chat with Live Preview &amp; versions.</span>
                      <button type="submit" class="primary sm" [disabled]="!store.newNoteFromReplyTitle.trim() || store.savingNewNote()">
                        {{ store.savingNewNote() ? 'Saving…' : 'Create Note' }}
                      </button>
                    </div>
                  </form>
                </section>
              }

              <div class="chat-host">
                @if (store.activeChat()) {
                  <lk-chat-panel
                    mode="grading"
                    [chat]="store.activeChat()"
                    [selectedModel]="store.selectedModel()"
                    [thinking]="store.selectedThinking()"
                    [syncRev]="store.chatSyncRev()"
                    [stance]="store.stance()"
                    [propose]="false"
                    [sending]="store.isSendingActiveChat()"
                    [linkedRefs]="store.activeScope().linked_refs"
                    [emptyHint]="store.emptyChatHint()"
                    (send)="store.onSendTurn($event)"
                    (stop)="store.onStopTurn()"
                    (modelChange)="store.onModelChange($event)"
                    (thinkingChange)="store.onThinkingChange($event)"
                    (stanceChange)="store.stance.set($event)"
                    (linkedRefsChange)="store.onLinkedRefsChange($event)"
                    (chatUpdated)="store.onActiveChatUpdated($event)"
                    (sendToNote)="store.onSendToNote($event)"
                    (createNote)="store.openCreateNoteFromReply($event)"
                  />
                } @else {
                  <div class="chat-empty-state">
                    <div class="chat-empty-inner">
                      @if (store.stageView() !== 'note') {
                        <h1>Grading Chat</h1>
                      } @else {
                        <h2>Grading Chat</h2>
                      }
                      <p class="prose muted">
                        Discuss and cross-check manuscripts alongside selectable Research collections,
                        sources, reviews, studies, or clusters — strictly read-only.
                      </p>
                      <div class="row empty-btns">
                        <button type="button" class="primary" [disabled]="store.creatingChat()" (click)="store.createBlankChat()">
                          {{ store.creatingChat() ? 'Starting…' : '+ Start a Grading chat' }}
                        </button>
                      </div>
                    </div>
                  </div>
                }
              </div>
            </div>
          </section>
        </div>
      </section>
    </div>
  `,
  styles: [`
    :host { display: block; height: 100%; }
    .gn-workspace {
      display: grid;
      grid-template-columns: 262px minmax(0, 1fr);
      height: 100%;
      overflow: hidden;
      background: var(--bg);
    }
    .gn-workspace.rail-collapsed {
      grid-template-columns: minmax(0, 1fr);
    }
    .gn-rail {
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
      justify-content: space-between;
      gap: 0.35rem;
      padding: 0.55rem 0.7rem;
      border-bottom: 1px solid var(--border);
    }
    .rail-brand {
      font-size: 0.86rem;
      font-weight: 650;
      color: var(--text);
    }
    .icon-btn { min-width: 26px; padding: 0 0.35rem; }
    .rail-filter { padding: 0.45rem 0.6rem; border-bottom: 1px solid var(--border); }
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
    .ws-top-left { flex: 1 1 140px; }
    .ws-brand-lbl { font-size: 0.82rem; font-weight: 560; }
    .stage-seg button { min-width: 58px; }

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
    .split-stage .note-column { border-right: 1px solid var(--border); }

    .chat-stage-wrap {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      min-width: 0;
      overflow: hidden;
    }
    .save-note-card {
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      padding: 0.7rem 0.95rem;
      display: flex;
      flex-direction: column;
      gap: 0.48rem;
    }
    .save-note-head { font-size: 0.85rem; }
    .save-note-form { display: flex; flex-direction: column; gap: 0.5rem; }
    .chat-host {
      flex: 1 1 auto;
      min-height: 0;
      padding: 0.75rem 0.9rem 0.9rem;
      display: flex;
      flex-direction: column;
    }
    .chat-host lk-chat-panel { flex: 1 1 auto; min-height: 0; }
    .chat-empty-state {
      flex: 1 1 auto;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 2rem;
    }
    .chat-empty-inner {
      max-width: 460px;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.75rem;
    }
    .chat-empty-inner h1 { font-family: var(--font-read); font-size: 1.55rem; margin: 0; }
    .empty-btns { gap: 0.5rem; }
  `],
})
export class GradingNotesComponent {
  readonly store = inject(GradingNotesStore, { optional: true }) ?? new GradingNotesStore();
  private readonly el = inject(ElementRef<HTMLElement>, { optional: true });

  readonly DRAFT_CHAT_ID = DRAFT_CHAT_ID;
  readonly notePane = viewChild(NotePaneComponent);
  readonly chatPanel = viewChild(ChatPanelComponent);

  // Forwarded aliases for backwards compatibility with existing callers & tests
  readonly unsaved = this.store.unsaved;
  readonly railCollapsed = this.store.railCollapsed;
  readonly railFilter = this.store.railFilter;
  readonly stageView = this.store.stageView;
  readonly notes = this.store.notes;
  readonly noteFolders = this.store.noteFolders;
  readonly activeNoteSlug = this.store.activeNoteSlug;
  readonly notesLoadError = this.store.notesLoadError;
  readonly missingNoteSlug = this.store.missingNoteSlug;
  readonly noteTree = this.store.noteTree;
  readonly chats = this.store.chats;
  readonly activeChatId = this.store.activeChatId;
  readonly activeChat = this.store.activeChat;
  readonly activeScope = this.store.activeScope;
  readonly dossiers = this.store.dossiers;
  readonly collections = this.store.collections;
  readonly sources = this.store.sources;

  readonly chatMetaSummaryBound = (ch: Record<string, unknown>) => this.store.chatMetaSummary(ch);
  readonly sourceLabelBound = (ref: string) => this.store.sourceLabel(ref);
  readonly manuscriptLabelBound = (ref: string) => this.store.manuscriptLabel(ref);
  readonly isPaperInScopeBound = (p: Record<string, unknown>) => this.store.isPaperInScope(p);
  readonly isManuscriptInScopeBound = (m: Record<string, unknown>) => this.store.isManuscriptInScope(m);
  readonly isNoteAttachedBound = (n: Record<string, unknown>) => this.store.isNoteAttached(n);

  get newFolderName(): string { return this.store.noteTree.newFolderName; }
  set newFolderName(v: string) { this.store.noteTree.newFolderName = v; }
  get newNoteTitle(): string { return this.store.noteTree.newNoteTitle; }
  set newNoteTitle(v: string) { this.store.noteTree.newNoteTitle = v; }

  constructor() {
    effect(() => this.store.notePaneRef.set(this.notePane()));
    effect(() => this.store.chatPanelRef.set(this.chatPanel()));
  }

  @HostListener('document:click', ['$event'])
  onDocClick(ev: Event): void {
    const target = ev.target as Node;
    const root = this.el?.nativeElement;
    if (!root) return;
    if (this.store.scopePopoverOpen() && !root.querySelector('.scope-popover-wrap')?.contains(target)) {
      this.store.scopePopoverOpen.set(false);
    }
    if (this.store.notePopoverOpen() && !root.querySelector('.note-popover-wrap')?.contains(target)) {
      this.store.notePopoverOpen.set(false);
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.store.scopePopoverOpen.set(false);
    this.store.notePopoverOpen.set(false);
  }

  createNoteFolder(): Promise<void> { return this.store.noteTree.createNoteFolder(); }
  createSidebarNote(): Promise<void> { return this.store.noteTree.createSidebarNote(); }
  deleteNoteFromSidebar(slug: string): Promise<void> { return this.store.noteTree.deleteNoteFromSidebar(slug); }
  reloadNotes(): Promise<void> { return this.store.reloadNotes(); }
  selectNote(slug: string): Promise<void> { return this.store.selectNote(slug); }
  onNotePaneClosed(): void { this.store.onNotePaneClosed(); }

  canDeactivate(): boolean {
    const pane = this.notePane();
    if (!pane) return true;
    if (!pane.saveConflict() && !pane.saveError() && !pane.noteDeletedElsewhere()) return true;
    if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
    return window.confirm('A grading note has an unresolved save conflict, error, or deleted-elsewhere draft. Leave without resolving?');
  }
}

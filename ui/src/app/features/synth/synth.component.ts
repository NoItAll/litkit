import {
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  computed,
  effect,
  inject,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NoteFolderNode } from '../../core/note-tree';
import { ChatSendEvent } from '../../shared/chat-panel.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { HighlightsPaneComponent } from './highlights-pane.component';
import { NoteDevilEvent, NotePaneComponent } from './note-pane.component';
import { SynthChatStageComponent } from './synth-chat-stage.component';
import { SynthFigurePaneComponent } from './synth-figure-pane.component';
import { SynthRailComponent } from './synth-rail.component';
import {
  type ActiveVizState,
  type ScopeState,
  type SidebarMode,
  type StageView,
  SynthStore,
  parseScope,
  serializeScope,
} from './synth.store';

export {
  type ActiveVizState,
  type ScopeState,
  type SidebarMode,
  type StageView,
  SynthStore,
  parseScope,
  serializeScope,
};

@Component({
  selector: 'lk-synth',
  standalone: true,
  providers: [SynthStore],
  imports: [
    FormsModule,
    ExportMenuComponent,
    NotePaneComponent,
    HighlightsPaneComponent,
    SynthRailComponent,
    SynthChatStageComponent,
    SynthFigurePaneComponent,
  ],
  template: `
    <div class="synth-workspace" [class.rail-collapsed]="store.railCollapsed()">
      @if (!store.railCollapsed()) {
        <lk-synth-rail />
      }

      <section class="workspace-main">
        @if (store.sidebarMode() === 'highlights') {
          @if (store.railCollapsed()) {
            <header class="ws-topbar">
              <button type="button" class="ghost sm" (click)="store.railCollapsed.set(false)">» Annotations</button>
            </header>
          }
          <lk-highlights-pane
            [annotations]="store.annotations()"
            [paperFilter]="store.hlPaperFilter()"
            [colorFilter]="store.hlColorFilter()"
            [searchFilter]="store.hlSearch()"
            (annotationsChanged)="store.loadAnnotations()"
          />
        } @else {
          <header class="ws-topbar">
            <div class="ws-top-left">
              @if (store.railCollapsed()) {
                <button type="button" class="ghost sm" (click)="store.railCollapsed.set(false)" title="Show sidebar">
                  » Workspace
                </button>
              }
              @if (store.activeProject(); as pr) {
                <div class="active-proj-badge">
                  <strong>{{ pr['title'] }}</strong>
                  @if (pr['description']) {
                    <span class="muted proj-desc-inline" [title]="String(pr['description'])">{{ pr['description'] }}</span>
                  }
                  <button type="button" class="ghost sm tiny-btn" (click)="store.toggleEditProject()">
                    {{ store.editingProject() ? 'Close' : 'Edit' }}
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
                [attr.aria-selected]="store.stageView() === 'note'"
                [class.active]="store.stageView() === 'note'"
                (click)="store.setStageView('note')"
              >
                {{ store.rightPaneMode() === 'figure' ? 'Figure' : 'Note' }}
              </button>
              <button
                type="button"
                role="tab"
                [attr.aria-selected]="store.stageView() === 'split'"
                [class.active]="store.stageView() === 'split'"
                (click)="store.setStageView('split')"
                [title]="store.rightPaneMode() === 'figure' ? 'View Figure and Synth chat side by side' : 'View full Note editor and Synth chat side by side'"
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

            @if (store.activeChatId() && store.activeChatId() !== '__draft__' && store.stageView() !== 'note') {
              <div class="ws-top-right">
                <lk-export-menu kind="chat" [entityId]="store.activeChatId()" [compact]="true" />
              </div>
            }
          </header>

          @if (store.editingProject() && store.activeProject()) {
            <form class="proj-edit-strip" (ngSubmit)="store.saveEditedProject()">
              <input type="text" [(ngModel)]="store.editProjectTitle" name="epTitle" placeholder="Project title…" class="filter-input" required />
              <input type="text" [(ngModel)]="store.editProjectDesc" name="epDesc" placeholder="Description / synthesis goal…" class="filter-input grow" />
              @if (store.collections().length > 0) {
                <div class="proj-edit-cols">
                  @for (c of store.collections(); track c['id']) {
                    <button
                      type="button"
                      class="pill tiny-proj-pill"
                      [class.active]="store.editProjectCols().has(String(c['name']))"
                      (click)="store.toggleEditProjectCol(String(c['name']))"
                    >
                      {{ c['path'] || c['name'] }}
                    </button>
                  }
                </div>
              }
              <button type="submit" class="primary sm" [disabled]="!store.editProjectTitle.trim() || store.savingProject()">
                {{ store.savingProject() ? 'Saving…' : 'Save project' }}
              </button>
            </form>
          }

          <div class="stage-grid" [class.split-stage]="store.stageView() === 'split'">
            <section
              class="note-column"
              [class.pane-hidden]="store.stageView() === 'chat'"
              [attr.aria-hidden]="store.stageView() === 'chat' ? 'true' : null"
              [attr.aria-label]="store.rightPaneMode() === 'figure' ? 'Figure viewer' : 'Research note editor'"
            >
              @if (store.rightPaneMode() === 'figure') {
                <lk-synth-figure-pane />
              } @else {
                <lk-note-pane
                  [noteSlug]="store.activeNoteSlug()"
                  [notes]="store.notes()"
                  [folders]="store.noteFolders()"
                  [projects]="store.projects()"
                  [activeProjectId]="store.activeProjectId()"
                  [compact]="store.stageView() === 'split'"
                  [notesLoadError]="store.notesLoadError()"
                  [missingNoteSlug]="store.missingNoteSlug()"
                  (devilAdvocate)="store.onNoteDevilAdvocate($event)"
                  (noteSaving)="store.onNotePaneSaving($event)"
                  (noteSaved)="store.onNotePaneSaved($event)"
                  (noteDeleted)="store.onNotePaneDeleted($event)"
                  (noteCreated)="store.onNotePaneCreated($event)"
                  (noteCopyCreated)="store.onNotePaneCopyCreated($event)"
                  (noteClosed)="store.onNotePaneClosed()"
                  (retryLoadNotes)="store.reloadNotesOnly()"
                  (showAllNotes)="store.selectProject('')"
                  (openAvailableNote)="store.openFirstAvailableNote()"
                />
              }
            </section>

            <section
              class="chat-column"
              [class.pane-hidden]="store.stageView() === 'note'"
              [attr.aria-hidden]="store.stageView() === 'note' ? 'true' : null"
              aria-label="Synthesis chat"
            >
              <lk-synth-chat-stage />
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
    .filter-input { width: 100%; min-height: 28px; font-size: 0.82rem; }
    .tiny-proj-pill { font-size: 0.7rem; padding: 0.08rem 0.38rem; min-height: 20px; }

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
    .split-stage .note-column { border-right: 1px solid var(--border); }
  `],
})
export class SynthComponent implements OnDestroy {
  readonly store = inject(SynthStore, { optional: true }) ?? new SynthStore();
  private readonly el = inject(ElementRef<HTMLElement>);

  readonly chatStage = viewChild(SynthChatStageComponent);
  readonly notePane = viewChild(NotePaneComponent);
  readonly chatPanel = computed(() => this.chatStage()?.chatPanel());
  readonly String = String;

  // Forwarded service & signal aliases for backwards compatibility with callers/tests
  readonly ws = this.store.ws;
  readonly unsaved = this.store.unsaved;
  readonly citeModal = this.store.citeModal;
  readonly kindLabel = this.store.kindLabel;

  readonly railCollapsed = this.store.railCollapsed;
  readonly sidebarMode = this.store.sidebarMode;
  readonly stageView = this.store.stageView;
  readonly notesCollapsed = this.store.notesCollapsed;
  readonly chatsCollapsed = this.store.chatsCollapsed;
  readonly figuresCollapsed = this.store.figuresCollapsed;
  readonly readerChatsCollapsed = this.store.readerChatsCollapsed;
  readonly outputsCollapsed = this.store.outputsCollapsed;
  readonly rightPaneMode = this.store.rightPaneMode;
  readonly visualizations = this.store.visualizations;
  readonly activeVizSlug = this.store.activeVizSlug;
  readonly activeViz = this.store.activeViz;
  readonly vizLoading = this.store.vizLoading;
  readonly vizAction = this.store.vizAction;
  readonly vizMutating = this.store.vizMutating;
  readonly scopePopoverOpen = this.store.scopePopoverOpen;
  readonly notePopoverOpen = this.store.notePopoverOpen;

  readonly projects = this.store.projects;
  readonly activeProjectId = this.store.activeProjectId;
  readonly activeProjectDetail = this.store.activeProjectDetail;
  readonly chats = this.store.chats;
  readonly readerChats = this.store.readerChats;
  readonly activeChatId = this.store.activeChatId;
  readonly notes = this.store.notes;
  readonly noteFolders = this.store.noteFolders;
  readonly collapsedFolderIds = this.store.collapsedFolderIds;
  readonly creatingFolderOpen = this.store.creatingFolderOpen;
  readonly creatingFolderBusy = this.store.creatingFolderBusy;
  readonly renamingFolderId = this.store.renamingFolderId;
  readonly renamingFolderBusy = this.store.renamingFolderBusy;
  readonly confirmDeleteFolderId = this.store.confirmDeleteFolderId;
  readonly deletingFolderId = this.store.deletingFolderId;
  readonly draggingNoteRef = this.store.draggingNoteRef;
  readonly draggingFolderId = this.store.draggingFolderId;
  readonly dragOverFolderId = this.store.dragOverFolderId;
  readonly activeNoteSlug = this.store.activeNoteSlug;
  readonly annotations = this.store.annotations;
  readonly sources = this.store.sources;
  readonly collections = this.store.collections;
  readonly clusters = this.store.clusters;
  readonly codebooks = this.store.codebooks;
  readonly studies = this.store.studies;
  readonly reviews = this.store.reviews;
  readonly researchQuestions = this.store.researchQuestions;

  readonly newProjectOpen = this.store.newProjectOpen;
  readonly creatingProject = this.store.creatingProject;
  readonly confirmDeleteProjectId = this.store.confirmDeleteProjectId;
  readonly newProjectCols = this.store.newProjectCols;
  readonly editingProject = this.store.editingProject;
  readonly savingProject = this.store.savingProject;
  readonly editProjectCols = this.store.editProjectCols;

  readonly creatingNoteOpen = this.store.creatingNoteOpen;
  readonly creatingNoteBusy = this.store.creatingNoteBusy;
  readonly confirmDeleteNoteSlug = this.store.confirmDeleteNoteSlug;
  readonly deletingNoteSlug = this.store.deletingNoteSlug;

  readonly railFilter = this.store.railFilter;
  readonly scopeSearch = this.store.scopeSearch;
  readonly attachNoteSearch = this.store.attachNoteSearch;
  readonly hlPaperFilter = this.store.hlPaperFilter;
  readonly hlColorFilter = this.store.hlColorFilter;
  readonly hlSearch = this.store.hlSearch;

  readonly selectedModel = this.store.selectedModel;
  readonly chatSyncRev = this.store.chatSyncRev;
  readonly selectedThinking = this.store.selectedThinking;
  readonly stance = this.store.stance;
  readonly allowPropose = this.store.allowPropose;
  readonly sendingChatIds = this.store.sendingChatIds;
  readonly isSendingActiveChat = this.store.isSendingActiveChat;
  readonly creatingChat = this.store.creatingChat;
  readonly confirmDeleteChatId = this.store.confirmDeleteChatId;
  readonly renamingChatId = this.store.renamingChatId;
  readonly renamingChatBusy = this.store.renamingChatBusy;
  readonly notesLoadError = this.store.notesLoadError;
  readonly missingNoteSlug = this.store.missingNoteSlug;
  readonly missingChatId = this.store.missingChatId;

  readonly createNoteOpen = this.store.createNoteOpen;
  readonly savingNewNote = this.store.savingNewNote;
  readonly savingSynth = this.store.savingSynth;

  readonly activeChat = this.store.activeChat;
  readonly activeScope = this.store.activeScope;
  readonly scopedReview = this.store.scopedReview;
  readonly synthRqOptions = this.store.synthRqOptions;
  readonly hasPaperScope = this.store.hasPaperScope;
  readonly primaryNote = this.store.primaryNote;
  readonly primaryNoteSlug = this.store.primaryNoteSlug;
  readonly extraAttachedNotes = this.store.extraAttachedNotes;
  readonly allAttachedNoteSlugs = this.store.allAttachedNoteSlugs;
  readonly activeProject = this.store.activeProject;
  readonly projectItems = this.store.projectItems;
  readonly projectScopedNotes = this.store.projectScopedNotes;
  readonly filteredNotes = this.store.filteredNotes;
  readonly noteTreeRows = this.store.noteTreeRows;
  readonly filteredChats = this.store.filteredChats;
  readonly filteredReaderChats = this.store.filteredReaderChats;
  readonly filteredCollections = this.store.filteredCollections;
  readonly filteredPapers = this.store.filteredPapers;
  readonly filteredClusters = this.store.filteredClusters;
  readonly filteredCodebooks = this.store.filteredCodebooks;
  readonly filteredStudies = this.store.filteredStudies;
  readonly filteredReviews = this.store.filteredReviews;
  readonly filteredAttachNotes = this.store.filteredAttachNotes;
  readonly annotationPaperOptions = this.store.annotationPaperOptions;
  readonly filteredAnnotationsCount = this.store.filteredAnnotationsCount;
  readonly emptyChatHint = this.store.emptyChatHint;
  readonly sourceRefSet = this.store.sourceRefSet;
  readonly filteredVisualizations = this.store.filteredVisualizations;

  get vizRenameTitle(): string { return this.store.vizRenameTitle; }
  set vizRenameTitle(v: string) { this.store.vizRenameTitle = v; }
  get newFolderName(): string { return this.store.newFolderName; }
  set newFolderName(v: string) { this.store.newFolderName = v; }
  get newFolderParentId(): string { return this.store.newFolderParentId; }
  set newFolderParentId(v: string) { this.store.newFolderParentId = v; }
  get renameFolderName(): string { return this.store.renameFolderName; }
  set renameFolderName(v: string) { this.store.renameFolderName = v; }
  get renameFolderParentId(): string { return this.store.renameFolderParentId; }
  set renameFolderParentId(v: string) { this.store.renameFolderParentId = v; }
  get newSidebarNoteFolderId(): string { return this.store.newSidebarNoteFolderId; }
  set newSidebarNoteFolderId(v: string) { this.store.newSidebarNoteFolderId = v; }
  get newProjectTitle(): string { return this.store.newProjectTitle; }
  set newProjectTitle(v: string) { this.store.newProjectTitle = v; }
  get newProjectDesc(): string { return this.store.newProjectDesc; }
  set newProjectDesc(v: string) { this.store.newProjectDesc = v; }
  get editProjectTitle(): string { return this.store.editProjectTitle; }
  set editProjectTitle(v: string) { this.store.editProjectTitle = v; }
  get editProjectDesc(): string { return this.store.editProjectDesc; }
  set editProjectDesc(v: string) { this.store.editProjectDesc = v; }
  get newSidebarNoteTitle(): string { return this.store.newSidebarNoteTitle; }
  set newSidebarNoteTitle(v: string) { this.store.newSidebarNoteTitle = v; }
  get renameChatTitle(): string { return this.store.renameChatTitle; }
  set renameChatTitle(v: string) { this.store.renameChatTitle = v; }
  get newNoteFromReplyTitle(): string { return this.store.newNoteFromReplyTitle; }
  set newNoteFromReplyTitle(v: string) { this.store.newNoteFromReplyTitle = v; }
  get newNoteFromReplyBody(): string { return this.store.newNoteFromReplyBody; }
  set newNoteFromReplyBody(v: string) { this.store.newNoteFromReplyBody = v; }
  get synthStatement(): string { return this.store.synthStatement; }
  set synthStatement(v: string) { this.store.synthStatement = v; }
  get synthGrade(): string { return this.store.synthGrade; }
  set synthGrade(v: string) { this.store.synthGrade = v; }
  get synthGradeBasis(): string { return this.store.synthGradeBasis; }
  set synthGradeBasis(v: string) { this.store.synthGradeBasis = v; }
  get synthRqId(): string { return this.store.synthRqId; }
  set synthRqId(v: string) { this.store.synthRqId = v; }

  constructor() {
    effect(() => this.store.notePaneRef.set(this.notePane()));
    effect(() => this.store.chatPanelRef.set(this.chatPanel()));
  }

  ngOnDestroy(): void {
    this.store.ngOnDestroy();
  }

  @HostListener('document:click', ['$event'])
  onDocClick(ev: Event): void {
    const target = ev.target as Node;
    if (this.store.scopePopoverOpen() && !this.el.nativeElement.querySelector('.scope-popover-wrap')?.contains(target)) {
      this.store.scopePopoverOpen.set(false);
    }
    if (this.store.notePopoverOpen() && !this.el.nativeElement.querySelector('.note-popover-wrap')?.contains(target)) {
      this.store.notePopoverOpen.set(false);
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.store.scopePopoverOpen.set(false);
    this.store.notePopoverOpen.set(false);
  }

  // Delegated public methods for backwards compatibility with unit tests
  setSidebarMode(mode: SidebarMode): void { this.store.setSidebarMode(mode); }
  openNotesPane(): void { this.store.openNotesPane(); }
  setStageView(view: StageView): Promise<void> { return this.store.setStageView(view); }
  reloadNotesOnly(): Promise<void> { return this.store.reloadNotesOnly(); }
  reloadChatsOnly(): Promise<void> { return this.store.reloadChatsOnly(); }
  loadAll(): Promise<void> { return this.store.loadAll(); }
  loadAnnotations(): Promise<void> { return this.store.loadAnnotations(); }
  toggleFolderCollapse(folderId: string): void { this.store.toggleFolderCollapse(folderId); }
  toggleCreateFolder(parentId: string | null = null): void { this.store.toggleCreateFolder(parentId); }
  createNoteFolder(): Promise<void> { return this.store.createNoteFolder(); }
  eligibleFolderParents(folderId: string): NoteFolderNode[] { return this.store.eligibleFolderParents(folderId); }
  startRenameFolder(folder: NoteFolderNode, ev?: Event): void { this.store.startRenameFolder(folder, ev); }
  cancelRenameFolder(): void { this.store.cancelRenameFolder(); }
  submitRenameFolder(folderId: string): Promise<void> { return this.store.submitRenameFolder(folderId); }
  deleteNoteFolder(folderId: string): Promise<void> { return this.store.deleteNoteFolder(folderId); }
  onNoteDragStart(ev: DragEvent, slug: string): void { this.store.onNoteDragStart(ev, slug); }
  onFolderDragStart(ev: DragEvent, folderId: string): void { this.store.onFolderDragStart(ev, folderId); }
  onFolderDragOver(ev: DragEvent, targetKey: string): void { this.store.onFolderDragOver(ev, targetKey); }
  onFolderDragLeave(ev: DragEvent, targetKey: string): void { this.store.onFolderDragLeave(ev, targetKey); }
  clearNoteDrag(): void { this.store.clearNoteDrag(); }
  onDropToFolder(ev: DragEvent, targetFolderId: string | null): Promise<void> { return this.store.onDropToFolder(ev, targetFolderId); }
  toggleSidebarCreateNote(folderId: string | null = null): void { this.store.toggleSidebarCreateNote(folderId); }
  createSidebarNote(): Promise<void> { return this.store.createSidebarNote(); }
  selectNoteFromSidebar(slug: string): Promise<void> { return this.store.selectNoteFromSidebar(slug); }
  reloadVisualizationsOnly(): Promise<void> { return this.store.reloadVisualizationsOnly(); }
  openFigureFromSidebar(slug: string): Promise<void> { return this.store.openFigureFromSidebar(slug); }
  openFigureFromChat(slug: string): void { this.store.openFigureFromChat(slug); }
  closeFigurePane(): void { this.store.closeFigurePane(); }
  startVizInChat(): void { this.store.startVizInChat(); }
  copyVizLink(slug: string): void { this.store.copyVizLink(slug); }
  approveActiveViz(slug: string): Promise<void> { return this.store.approveActiveViz(slug); }
  renameActiveViz(vz: { slug: string; title: string }): Promise<void> { return this.store.renameActiveViz(vz); }
  deleteActiveViz(vz: { slug: string; title: string }): Promise<void> { return this.store.deleteActiveViz(vz); }
  openVizRecord(ref: string): void { this.store.openVizRecord(ref); }
  onInsertVizInNote(slug: string): Promise<void> { return this.store.onInsertVizInNote(slug); }
  openFirstAvailableNote(): Promise<void> { return this.store.openFirstAvailableNote(); }
  openFirstAvailableChat(): Promise<void> { return this.store.openFirstAvailableChat(); }
  openNoteInSplit(slug: string): Promise<void> { return this.store.openNoteInSplit(slug); }
  readerChatTitle(ch: Record<string, unknown>): string { return this.store.readerChatTitle(ch); }
  readerChatSummary(ch: Record<string, unknown>): string { return this.store.readerChatSummary(ch); }
  openPaperChat(ch: Record<string, unknown>): void { this.store.openPaperChat(ch); }
  onNoteDevilAdvocate(ev: NoteDevilEvent): Promise<void> { return this.store.onNoteDevilAdvocate(ev); }
  onNotePaneSaving(saving: boolean): void { this.store.onNotePaneSaving(saving); }
  onNotePaneSaved(savedNote?: Record<string, unknown>): void { this.store.onNotePaneSaved(savedNote); }
  onNotePaneCreated(ev: { slug: string; title: string }): Promise<void> { return this.store.onNotePaneCreated(ev); }
  onNotePaneCopyCreated(copy: Record<string, unknown>): void { this.store.onNotePaneCopyCreated(copy); }
  onNotePaneClosed(): void { this.store.onNotePaneClosed(); }
  onNotePaneDeleted(deletedSlug: string): Promise<void> { return this.store.onNotePaneDeleted(deletedSlug); }
  deleteNoteFromSidebar(slug: string): Promise<void> { return this.store.deleteNoteFromSidebar(slug); }
  projectItemCount(pr: Record<string, unknown>): number { return this.store.projectItemCount(pr); }
  toggleNewProjectCol(name: string): void { this.store.toggleNewProjectCol(name); }
  toggleEditProject(): void { this.store.toggleEditProject(); }
  toggleEditProjectCol(name: string): void { this.store.toggleEditProjectCol(name); }
  saveEditedProject(): Promise<void> { return this.store.saveEditedProject(); }
  createProject(): Promise<void> { return this.store.createProject(); }
  selectProject(pid: string): Promise<void> { return this.store.selectProject(pid); }
  loadProjectDetail(pid: string): Promise<void> { return this.store.loadProjectDetail(pid); }
  deleteProject(pid: string): Promise<void> { return this.store.deleteProject(pid); }
  attachRefToCurrentChat(ref: string): Promise<void> { return this.store.attachRefToCurrentChat(ref); }
  startFollowupFromRef(ref: string, label: string): Promise<void> { return this.store.startFollowupFromRef(ref, label); }
  openCreateNoteFromReply(text: string): void { this.store.openCreateNoteFromReply(text); }
  submitCreateNoteFromReply(): Promise<void> { return this.store.submitCreateNoteFromReply(); }
  findNote(ref: string): Record<string, unknown> | null { return this.store.findNote(ref); }
  sourceLabel(ref: string): string { return this.store.sourceLabel(ref); }
  chatMetaSummary(ch: Record<string, unknown>): string { return this.store.chatMetaSummary(ch); }
  noteMarksList(n: Record<string, unknown>): Record<string, unknown>[] { return this.store.noteMarksList(n); }
  noteMarkTone(n: Record<string, unknown>): string { return this.store.noteMarkTone(n); }
  selectChat(id: string): Promise<void> { return this.store.selectChat(id); }
  startRenameChat(ch: Record<string, unknown>, ev: Event): void { this.store.startRenameChat(ch, ev); }
  cancelRenameChat(): void { this.store.cancelRenameChat(); }
  submitRenameChat(chatId: string): Promise<void> { return this.store.submitRenameChat(chatId); }
  createBlankChat(): Promise<void> { return this.store.createBlankChat(); }
  deleteChat(chatId: string): Promise<void> { return this.store.deleteChat(chatId); }
  toggleScopePopover(ev: Event): void { this.store.toggleScopePopover(ev); }
  toggleNotePopover(ev: Event): void { this.store.toggleNotePopover(ev); }
  isPaperInScope(p: Record<string, unknown>): boolean { return this.store.isPaperInScope(p); }
  toggleScopeCollection(name: string): Promise<void> { return this.store.toggleScopeCollection(name); }
  removeScopeCollection(name: string): Promise<void> { return this.store.removeScopeCollection(name); }
  toggleScopeSource(p: Record<string, unknown>): Promise<void> { return this.store.toggleScopeSource(p); }
  removeScopeSource(ref: string): Promise<void> { return this.store.removeScopeSource(ref); }
  toggleScopeCluster(slug: string): Promise<void> { return this.store.toggleScopeCluster(slug); }
  removeScopeCluster(slug: string): Promise<void> { return this.store.removeScopeCluster(slug); }
  toggleScopeCodebook(slug: string): Promise<void> { return this.store.toggleScopeCodebook(slug); }
  removeScopeCodebook(slug: string): Promise<void> { return this.store.removeScopeCodebook(slug); }
  toggleScopeStudy(name: string): Promise<void> { return this.store.toggleScopeStudy(name); }
  removeScopeStudy(name: string): Promise<void> { return this.store.removeScopeStudy(name); }
  toggleScopeReview(slug: string): Promise<void> { return this.store.toggleScopeReview(slug); }
  clearScopeReview(): Promise<void> { return this.store.clearScopeReview(); }
  clearAllPaperScope(): Promise<void> { return this.store.clearAllPaperScope(); }
  isNoteAttached(note: Record<string, unknown>): boolean { return this.store.isNoteAttached(note); }
  toggleAttachedNote(note: Record<string, unknown>): Promise<void> { return this.store.toggleAttachedNote(note); }
  detachPrimaryNote(): Promise<void> { return this.store.detachPrimaryNote(); }
  detachExtraNote(id: string, slug: string): Promise<void> { return this.store.detachExtraNote(id, slug); }
  onModelChange(model: string): void { this.store.onModelChange(model); }
  onThinkingChange(thinking: string): void { this.store.onThinkingChange(thinking); }
  onLinkedRefsChange(refs: string[]): void { this.store.onLinkedRefsChange(refs); }
  onProposeChange(val: boolean): void { this.store.onProposeChange(val); }
  onSendTurn(ev: ChatSendEvent): Promise<void> { return this.store.onSendTurn(ev); }
  onActiveChatUpdated(updated: Record<string, unknown>): void { this.store.onActiveChatUpdated(updated); }
  onStopTurn(): Promise<void> { return this.store.onStopTurn(); }
  onSendToNote(text: string): Promise<void> { return this.store.onSendToNote(text); }
  submitSynthesis(): Promise<void> { return this.store.submitSynthesis(); }
  snippetText(text: string, max = 180): string { return this.store.snippetText(text, max); }
  formatShortDate(iso: string): string { return this.store.formatShortDate(iso); }
}

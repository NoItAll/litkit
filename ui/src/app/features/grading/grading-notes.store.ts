import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { ApiService } from '../../core/api.service';
import {
  DRAFT_CHAT_ID,
  hasAnyGradingScope,
  hasResearchScope,
  parseScope,
  serializeScope,
} from '../../core/chat-scope';
import { EventsService, watchEventsTables } from '../../core/events.service';
import { NoteFolderNode } from '../../core/note-tree';
import { NoteTreeController } from '../../core/note-tree-controller';
import { ScopedNotesController } from '../../core/scoped-notes-controller';
import { ToastService } from '../../core/toast.service';
import { extractError } from '../../core/ui-utils';
import { UnsavedNotesService } from '../../core/unsaved-notes.service';
import { WorkspaceChatController } from '../../core/workspace-chat-controller';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { ChatPanelComponent, ChatSendEvent } from '../../shared/chat-panel.component';
import { NotePaneComponent } from '../synth/note-pane.component';
import { type StageView } from '../synth/synth.store';

const NOTE_SSE_TABLES = new Set(['notes', 'note_versions', 'note_folders']);
const SCOPE_SSE_TABLES = new Set([
  'sources',
  'collections',
  'reviews',
  'clusters',
  'studies',
  'dossiers',
  'evaluation_findings',
]);

@Injectable()
export class GradingNotesStore {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly ws = inject(WorkspaceStateService, { optional: true });
  readonly unsaved = inject(UnsavedNotesService);

  // Component pane references synced by GradingNotesComponent
  readonly notePaneRef = signal<NotePaneComponent | undefined>(undefined);
  readonly chatPanelRef = signal<ChatPanelComponent | undefined>(undefined);

  private readonly paramMap = toSignal(this.route.paramMap);
  readonly routeSlug = computed(() => this.paramMap()?.get('slug') ?? '');

  // Layout state
  readonly railCollapsed = signal(false);
  readonly railFilter = signal('');
  readonly notesCollapsed = signal(false);
  readonly chatsCollapsed = signal(false);
  readonly stageView = signal<StageView>('note');
  readonly scopePopoverOpen = signal(false);
  readonly notePopoverOpen = signal(false);
  readonly scopeSearch = signal('');
  readonly attachNoteSearch = signal('');

  // Scope datasets (manuscripts + research library)
  readonly dossiers = signal<Record<string, unknown>[]>([]);
  readonly collections = signal<Record<string, unknown>[]>([]);
  readonly sources = signal<Record<string, unknown>[]>([]);
  readonly reviews = signal<Record<string, unknown>[]>([]);
  readonly clusters = signal<Record<string, unknown>[]>([]);
  readonly studies = signal<Record<string, unknown>[]>([]);

  private loadedOnce = false;
  private scopeLoadSeq = 0;

  // Shared controllers
  readonly notesCtrl: ScopedNotesController = new ScopedNotesController({
    scope: 'grading',
    defaultAppendSlug: 'comparison-notes',
    defaultAppendTitle: 'Comparison Notes',
    defaultReplyTitle: 'Comparison Note',
    defaultChatTitle: 'Comparison chat',
    slugFallbackPrefix: 'grading-note',
    appendErrorLabel: 'Could not append to grading note',
    createErrorLabel: 'Could not create grading note',
    selfSaveGraceMs: 900,
    api: this.api,
    toast: this.toast,
    getActiveChat: () => this.chatCtrl.activeChat(),
    getActiveChatId: () => this.chatCtrl.activeChatId(),
    getPrimaryNoteSlug: () => this.chatCtrl.primaryNoteSlug(),
    getNotePane: () => this.notePaneRef(),
    patchActiveChatNoteId: (noteId) => this.chatCtrl.patchActiveChat({ note_id: noteId }),
    reloadNotes: () => this.reloadNotes(),
    onNoteOpenedInSplit: async (noteSlug) => {
      this.stageView.set('split');
      await this.router.navigate(['/grading/notes', noteSlug], { replaceUrl: true });
      void this.reloadNotes();
    },
  });

  readonly chatCtrl: WorkspaceChatController = new WorkspaceChatController({
    kind: 'grading',
    defaultTitle: 'Comparison chat',
    createErrorLabel: 'Could not create comparison chat',
    turnErrorLabel: 'Comparison chat turn failed',
    clearSearchLibraryOnScopeChange: true,
    allowPropose: false,
    api: this.api,
    toast: this.toast,
    ws: this.ws,
    findNote: (ref) => this.notesCtrl.findNote(ref),
    flushNoteAutoSave: async () => {
      await this.notePaneRef()?.flushAutoSave();
    },
    reloadChats: () => this.reloadChatsOnly(),
    getFallbackNextChat: () => this.filteredChats()[0] ?? this.chats()[0],
  });

  // Public signal aliases (preserving template & spec API)
  readonly notes = this.notesCtrl.notes;
  readonly noteFolders = this.notesCtrl.noteFolders;
  readonly activeNoteSlug = this.notesCtrl.activeNoteSlug;
  readonly notesLoadError = this.notesCtrl.notesLoadError;
  readonly missingNoteSlug = this.notesCtrl.missingNoteSlug;
  readonly createNoteOpen = this.notesCtrl.createNoteOpen;
  readonly savingNewNote = this.notesCtrl.savingNewNote;

  get newNoteFromReplyTitle(): string { return this.notesCtrl.newNoteFromReplyTitle; }
  set newNoteFromReplyTitle(v: string) { this.notesCtrl.newNoteFromReplyTitle = v; }
  get newNoteFromReplyBody(): string { return this.notesCtrl.newNoteFromReplyBody; }
  set newNoteFromReplyBody(v: string) { this.notesCtrl.newNoteFromReplyBody = v; }

  readonly chats = this.chatCtrl.chats;
  readonly draftChat = this.chatCtrl.draftChat;
  readonly activeChatId = this.chatCtrl.activeChatId;
  readonly selectedModel = this.chatCtrl.selectedModel;
  readonly selectedThinking = this.chatCtrl.selectedThinking;
  readonly chatSyncRev = this.chatCtrl.chatSyncRev;
  readonly stance = this.chatCtrl.stance;
  readonly sendingChatIds = this.chatCtrl.sendingChatIds;
  readonly isSendingActiveChat = this.chatCtrl.isSendingActiveChat;
  readonly creatingChat = this.chatCtrl.creatingChat;
  readonly confirmDeleteChatId = this.chatCtrl.confirmDeleteChatId;
  readonly renamingChatId = this.chatCtrl.renamingChatId;
  readonly renamingChatBusy = this.chatCtrl.renamingChatBusy;
  readonly activeChat = this.chatCtrl.activeChat;
  readonly activeScope = this.chatCtrl.activeScope;
  readonly primaryNote = this.chatCtrl.primaryNote;
  readonly primaryNoteSlug = this.chatCtrl.primaryNoteSlug;
  readonly extraAttachedNotes = this.chatCtrl.extraAttachedNotes;
  readonly allAttachedNoteSlugs = this.chatCtrl.allAttachedNoteSlugs;

  get renameChatTitle(): string { return this.chatCtrl.renameChatTitle; }
  set renameChatTitle(v: string) { this.chatCtrl.renameChatTitle = v; }

  readonly noteTree = new NoteTreeController({
    scope: 'grading',
    api: this.api,
    toast: this.toast,
    unsaved: this.unsaved,
    getNotes: () => this.notes(),
    getNoteFolders: () => this.noteFolders(),
    getFilter: () => this.railFilter(),
    getActiveNoteSlug: () => this.activeNoteSlug(),
    isNoteActive: (slug) => this.activeNoteSlug() === slug && this.stageView() !== 'chat',
    reloadNotes: () => this.reloadNotes(),
    selectNote: (slug) => this.selectNote(slug),
    getNotePane: () => this.notePaneRef(),
    onNoteCreated: (created, finalSlug, fallbackTitle) => {
      this.notesCtrl.markSelfSaved(finalSlug);
      this.notesCtrl.upsertNote(created);
      this.missingNoteSlug.set('');
      this.activeNoteSlug.set(finalSlug);
      if (this.stageView() === 'chat') this.stageView.set('note');
      void this.router.navigate(['/grading/notes', finalSlug], { replaceUrl: true });
      this.toast.show(`Created "${String(created['title'] || fallbackTitle)}"`, 'success');
    },
    onNoteDeleted: (slug) => this.onNotePaneDeleted(slug),
  });

  readonly filteredChats = computed<Record<string, unknown>[]>(() => {
    const q = this.railFilter().trim().toLowerCase();
    const list = this.chats();
    if (!q) return list;
    return list.filter((c) => String(c['title'] ?? '').toLowerCase().includes(q));
  });

  readonly filteredManuscripts = computed<Record<string, unknown>[]>(() => {
    const q = this.scopeSearch().trim().toLowerCase();
    return this.dossiers().filter((d) => {
      if (!q) return true;
      return `${d['title'] ?? ''} ${d['slug'] ?? ''} ${d['doc_type'] ?? ''} ${d['draft_label'] ?? ''}`
        .toLowerCase()
        .includes(q);
    });
  });

  readonly filteredCollections = computed<Record<string, unknown>[]>(() => {
    const q = this.scopeSearch().trim().toLowerCase();
    return this.collections().filter(
      (c) => !q || String(c['path'] || c['name'] || '').toLowerCase().includes(q),
    );
  });

  readonly filteredPapers = computed<Record<string, unknown>[]>(() => {
    const q = this.scopeSearch().trim().toLowerCase();
    return this.sources().filter((s) => {
      if (String(s['kind'] ?? '') === 'manuscript') return false;
      if (!q) return true;
      return `${s['title'] ?? ''} ${s['slug'] ?? ''}`.toLowerCase().includes(q);
    });
  });

  readonly filteredReviews = computed<Record<string, unknown>[]>(() => {
    const q = this.scopeSearch().trim().toLowerCase();
    return this.reviews().filter(
      (r) =>
        String(r['kind'] ?? '') !== 'evaluation' &&
        (!q || `${r['title'] ?? ''} ${r['slug'] ?? ''}`.toLowerCase().includes(q)),
    );
  });

  readonly filteredStudies = computed<Record<string, unknown>[]>(() => {
    const q = this.scopeSearch().trim().toLowerCase();
    return this.studies().filter((st) => !q || String(st['name'] ?? '').toLowerCase().includes(q));
  });

  readonly filteredClusters = computed<Record<string, unknown>[]>(() => {
    const q = this.scopeSearch().trim().toLowerCase();
    return this.clusters().filter(
      (cl) => !q || `${cl['title'] ?? ''} ${cl['slug'] ?? ''}`.toLowerCase().includes(q),
    );
  });

  readonly filteredAttachNotes = computed<Record<string, unknown>[]>(() => {
    const q = this.attachNoteSearch().trim().toLowerCase();
    return this.notes().filter((n) => !q || `${n['title'] ?? ''} ${n['slug'] ?? ''}`.toLowerCase().includes(q));
  });

  readonly emptyChatHint = computed<string>(() => {
    const s = this.activeScope();
    const hasMs = s.manuscripts.length > 0;
    const hasRes = s.search_library || hasResearchScope(s);
    if (hasMs && hasRes) {
      return 'Discuss across your manuscripts and scoped research sources. Type / for discussion modes or /compact.';
    }
    if (hasMs) {
      return 'Discuss across your manuscripts (or add Research sources in + Scope). Type / for discussion modes or /compact.';
    }
    if (hasRes) {
      return 'Discuss across your scoped research sources (or add Manuscripts in + Scope). Type / for discussion modes or /compact.';
    }
    return 'Select manuscripts and/or research sources in + Scope above to discuss. Type / for discussion modes or /compact.';
  });

  constructor() {
    effect(() => {
      const slug = this.routeSlug();
      untracked(() => this.applyRouteSlug(slug));
    });

    effect(() => {
      const saved = this.unsaved.lastSavedNote();
      if (!saved || !saved['slug']) return;
      untracked(() => this.notesCtrl.handleUnsavedSavedNote(saved));
    });

    let pendingTables: string[] | null = null;
    watchEventsTables(
      this.events,
      (tables) => {
        pendingTables = tables;
        return true;
      },
      () => {
        const tables = pendingTables;
        pendingTables = null;
        this.handleTableRefresh(tables);
      },
      { loadImmediately: true },
    );
  }

  private handleTableRefresh(tables: string[] | null): void {
    if (tables && tables.length > 0) {
      if (tables.every((t) => NOTE_SSE_TABLES.has(t))) {
        if (this.notesCtrl.shouldSkipSseReload(tables)) return;
        void this.reloadNotes();
        return;
      }
      if (tables.every((t) => t === 'chats')) {
        void this.reloadChatsOnly();
        return;
      }
      if (tables.every((t) => SCOPE_SSE_TABLES.has(t))) {
        void this.reloadScopeDatasets();
        return;
      }
    }
    void this.loadAll();
  }

  private applyRouteSlug(slug: string): void {
    if (!slug) {
      this.missingNoteSlug.set('');
      const list = this.notes();
      if (this.loadedOnce && !this.activeNoteSlug() && list.length > 0) {
        this.activeNoteSlug.set(String(list[0]['slug'] ?? ''));
      }
      return;
    }
    if (!this.loadedOnce) {
      this.activeNoteSlug.set(slug);
      return;
    }
    if (this.notes().some((n) => String(n['slug']) === slug)) {
      this.missingNoteSlug.set('');
      this.activeNoteSlug.set(slug);
    } else {
      this.activeNoteSlug.set('');
      this.missingNoteSlug.set(slug);
    }
  }

  async loadAll(): Promise<void> {
    await Promise.all([this.reloadNotes(), this.reloadChatsOnly(), this.reloadScopeDatasets()]);
  }

  async reloadNotes(): Promise<void> {
    const seq = this.notesCtrl.nextLoadSeq();
    try {
      const [nRes, fRes] = await Promise.all([
        this.api.client.GET('/api/notes', { params: { query: { scope: 'grading' } } }),
        this.api.client.GET('/api/note-folders', { params: { query: { scope: 'grading' } } }),
      ]);
      if (!this.notesCtrl.isCurrentLoadSeq(seq) || this.notesCtrl.isSavingActive()) {
        if (this.notesCtrl.isSavingActive()) this.notesCtrl.markPendingReload();
        return;
      }
      if (nRes.error) {
        this.notesLoadError.set(extractError(nRes.error, 'Could not load grading notes'));
        return;
      }
      const wasLoaded = this.loadedOnce;
      const curActive = this.activeNoteSlug();
      this.notesLoadError.set('');
      const nextNotes = Array.isArray(nRes.data) ? (nRes.data as Record<string, unknown>[]) : [];
      this.notes.set(nextNotes);
      if (Array.isArray(fRes.data)) {
        this.noteFolders.set(fRes.data as unknown as NoteFolderNode[]);
      }
      this.loadedOnce = true;

      const wanted = this.routeSlug();
      if (wanted) {
        if (nextNotes.some((n) => String(n['slug']) === wanted)) {
          this.missingNoteSlug.set('');
          this.activeNoteSlug.set(wanted);
        } else if (wasLoaded && curActive === wanted && !this.notesCtrl.isSelfDeleted(wanted)) {
          // Preserve activeNoteSlug so NotePaneComponent shows the "deleted elsewhere" recovery banner
          this.missingNoteSlug.set('');
        } else {
          this.activeNoteSlug.set('');
          this.missingNoteSlug.set(wanted);
        }
      } else {
        this.missingNoteSlug.set('');
        if (curActive && nextNotes.some((n) => String(n['slug']) === curActive)) {
          return;
        }
        if (wasLoaded && curActive && !this.notesCtrl.isSelfDeleted(curActive)) {
          // Preserve activeNoteSlug so NotePaneComponent shows the "deleted elsewhere" recovery banner
          return;
        }
        this.activeNoteSlug.set(nextNotes.length > 0 ? String(nextNotes[0]['slug'] ?? '') : '');
      }
    } catch (err) {
      if (this.notesCtrl.isCurrentLoadSeq(seq)) {
        this.notesLoadError.set(extractError(err, 'Could not load grading notes'));
      }
    }
  }

  async reloadChatsOnly(): Promise<void> {
    const seq = this.chatCtrl.nextLoadSeq();
    try {
      const res = await this.api.client.GET('/api/chats', { params: { query: { kind: 'grading' } } });
      if (!this.chatCtrl.isCurrentLoadSeq(seq) || res.error || !Array.isArray(res.data)) return;
      this.applyChatsList(res.data as Record<string, unknown>[]);
    } catch {
      // Transient reload error; will refresh on next event or user action
    }
  }

  private applyChatsList(list: Record<string, unknown>[]): void {
    const mergedList = this.chatCtrl.mergeIncomingChats(list);
    this.chats.set(mergedList);

    const curId = this.activeChatId();
    if (curId === DRAFT_CHAT_ID && this.draftChat()) return;
    if (curId && mergedList.some((c) => String(c['id']) === curId)) {
      this.chatCtrl.syncModelFromActiveChat();
    } else if (curId && !mergedList.some((c) => String(c['id']) === curId)) {
      this.activeChatId.set(mergedList[0] ? String(mergedList[0]['id']) : '');
      this.chatCtrl.syncModelFromActiveChat();
    } else if (!curId && mergedList.length > 0 && this.stageView() !== 'note') {
      this.activeChatId.set(String(mergedList[0]['id']));
      this.chatCtrl.syncModelFromActiveChat();
    }
  }

  async reloadScopeDatasets(): Promise<void> {
    const seq = ++this.scopeLoadSeq;
    const settled = await Promise.allSettled([
      this.api.client.GET('/api/dossiers'),
      this.api.client.GET('/api/collections'),
      this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
      this.api.client.GET('/api/reviews', { params: { query: { kind: 'review' } } }),
      this.api.client.GET('/api/synthesis/clusters'),
      this.api.client.GET('/api/studies'),
    ]);
    if (seq !== this.scopeLoadSeq) return;
    const arr = (r: PromiseSettledResult<{ data?: unknown }>): Record<string, unknown>[] | null =>
      r.status === 'fulfilled' && Array.isArray(r.value?.data)
        ? (r.value.data as Record<string, unknown>[])
        : null;
    const dos = arr(settled[0]);
    const cols = arr(settled[1]);
    const srcs = arr(settled[2]);
    const revs = arr(settled[3]);
    const cls = arr(settled[4]);
    const stds = arr(settled[5]);
    if (dos) this.dossiers.set(dos);
    if (cols) this.collections.set(cols);
    if (srcs) this.sources.set(srcs);
    if (revs) this.reviews.set(revs);
    if (cls) this.clusters.set(cls);
    if (stds) this.studies.set(stds);
  }

  // --- Stage & Navigation ---
  async setStageView(view: StageView): Promise<void> {
    if (view === 'chat' && this.stageView() !== 'chat') {
      await this.notePaneRef()?.flushAutoSave();
    }
    this.stageView.set(view);
    if (view === 'note' || view === 'split') {
      if (!this.activeNoteSlug() && !this.missingNoteSlug()) {
        const pn = this.primaryNoteSlug();
        const fallback = pn || (this.notes()[0] ? String(this.notes()[0]['slug']) : '');
        if (fallback) this.activeNoteSlug.set(fallback);
      }
    }
    if (view === 'chat' || view === 'split') {
      if (!this.activeChatId() && this.filteredChats().length > 0) {
        this.activeChatId.set(String(this.filteredChats()[0]['id']));
        this.chatCtrl.syncModelFromActiveChat();
      }
    }
  }

  async selectNote(slug: string): Promise<void> {
    if (!slug) return;
    this.noteTree.confirmDeleteNoteSlug.set('');
    if (slug !== this.activeNoteSlug()) {
      await this.notePaneRef()?.flushAutoSave();
    }
    this.missingNoteSlug.set('');
    this.activeNoteSlug.set(slug);
    if (this.stageView() === 'chat') {
      this.stageView.set('note');
    }
    void this.router.navigate(['/grading/notes', slug], { replaceUrl: true });
  }

  async openNoteInSplit(slug: string): Promise<void> {
    if (!slug) return;
    if (slug !== this.activeNoteSlug()) {
      await this.notePaneRef()?.flushAutoSave();
    }
    this.missingNoteSlug.set('');
    this.activeNoteSlug.set(slug);
    this.stageView.set('split');
    void this.router.navigate(['/grading/notes', slug], { replaceUrl: true });
  }

  async openFirstAvailableNote(): Promise<void> {
    const first = this.notes()[0];
    if (first && first['slug']) {
      await this.selectNote(String(first['slug']));
    }
  }

  // --- Note Pane Callbacks ---
  onNotePaneSaving(saving: boolean): void { this.notesCtrl.onNotePaneSaving(saving); }
  onNotePaneSaved(savedNote?: Record<string, unknown>): void { this.notesCtrl.onNotePaneSaved(savedNote); }
  onNotePaneCopyCreated(copy: Record<string, unknown>): void { this.notesCtrl.onNotePaneCopyCreated(copy); }

  async onNotePaneCreated(ev: { slug: string; title: string }): Promise<void> {
    this.notesCtrl.markSelfSaved(ev.slug);
    await this.reloadNotes();
    await this.selectNote(ev.slug);
  }

  onNotePaneClosed(): void {
    const next = this.notes()[0] ? String(this.notes()[0]['slug']) : '';
    this.missingNoteSlug.set('');
    this.activeNoteSlug.set(next);
    void this.router.navigate(next ? ['/grading/notes', next] : ['/grading/notes'], { replaceUrl: true });
  }

  async onNotePaneDeleted(deletedSlug: string): Promise<void> {
    this.notesCtrl.markSelfDeleted(deletedSlug);
    const remaining = this.notes().filter((n) => String(n['slug']) !== deletedSlug);
    this.notes.set(remaining);
    if (this.activeNoteSlug() === deletedSlug) {
      const next = remaining[0] ? String(remaining[0]['slug']) : '';
      this.activeNoteSlug.set(next);
      await this.router.navigate(next ? ['/grading/notes', next] : ['/grading/notes'], { replaceUrl: true });
    }
    await this.reloadNotes();
  }

  // --- Helpers ---
  findNote(ref: string): Record<string, unknown> | null {
    return this.notesCtrl.findNote(ref);
  }

  manuscriptRef(m: Record<string, unknown>): string {
    return String(m['source_id'] || m['id'] || m['slug'] || '').trim();
  }

  manuscriptLabel(ref: string): string {
    const match = this.dossiers().find(
      (d) => String(d['source_id'] ?? '') === ref || String(d['id'] ?? '') === ref || String(d['slug'] ?? '') === ref,
    );
    return match ? String(match['title'] || match['slug'] || ref) : ref;
  }

  sourceLabel(ref: string): string {
    const match = this.sources().find((s) => String(s['id']) === ref || String(s['slug']) === ref);
    return match ? String(match['slug'] || match['title'] || ref) : ref;
  }

  chatMetaSummary(ch: Record<string, unknown>): string {
    const sc = parseScope(ch['scope']);
    const parts: string[] = [];
    if (sc.manuscripts.length > 0) parts.push(`${sc.manuscripts.length} MS`);
    if (sc.search_library && !hasResearchScope(sc)) {
      parts.push('All research');
    } else {
      if (sc.review) parts.push(`review:${sc.review}`);
      if (sc.collections.length) parts.push(`${sc.collections.length} col`);
      if (sc.sources.length) parts.push(`${sc.sources.length} ${sc.sources.length === 1 ? 'source' : 'sources'}`);
      if (sc.clusters.length) parts.push(`${sc.clusters.length} cl`);
      if (sc.studies.length) parts.push(`${sc.studies.length} ${sc.studies.length === 1 ? 'study' : 'studies'}`);
    }
    if (!hasAnyGradingScope(sc)) parts.push('No sources');

    const noteCount = (ch['note_id'] ? 1 : 0) + sc.note_ids.length;
    if (noteCount > 0) parts.push(`${noteCount} ${noteCount === 1 ? 'note' : 'notes'}`);
    return parts.join(' · ');
  }

  // --- Chat Lifecycle ---
  async createBlankChat(): Promise<void> {
    if (this.creatingChat()) return;
    const activeNote = this.activeNoteSlug() ? this.findNote(this.activeNoteSlug()) : null;
    const noteId = activeNote?.['id'] ? String(activeNote['id']) : null;
    const draft: Record<string, unknown> = {
      id: DRAFT_CHAT_ID,
      _draft: true,
      kind: 'grading',
      title: 'Comparison chat',
      scope: {},
      note_id: noteId,
      model: this.selectedModel() || '',
      thinking: this.selectedThinking() || '',
      messages: [],
    };
    this.draftChat.set(draft);
    this.activeChatId.set(DRAFT_CHAT_ID);
    if (this.stageView() === 'note') {
      this.stageView.set(this.activeNoteSlug() ? 'split' : 'chat');
    }
  }

  async selectChat(id: string): Promise<void> {
    await this.notePaneRef()?.flushAutoSave();
    this.draftChat.set(null);
    this.activeChatId.set(id);
    this.confirmDeleteChatId.set('');
    this.renamingChatId.set('');
    this.chatCtrl.syncModelFromActiveChat();
    const pnSlug = this.primaryNoteSlug();
    const matchedPrimary = pnSlug ? this.findNote(pnSlug) : null;
    if (matchedPrimary && (!this.activeNoteSlug() || this.stageView() === 'split')) {
      const resolvedSlug = String(matchedPrimary['slug'] ?? pnSlug);
      this.missingNoteSlug.set('');
      this.activeNoteSlug.set(resolvedSlug);
      await this.router.navigate(['/grading/notes', resolvedSlug], { replaceUrl: true });
    }
    if (this.stageView() === 'note') {
      this.stageView.set(this.activeNoteSlug() ? 'split' : 'chat');
    }
  }

  startRenameChat(ch: Record<string, unknown>, ev: Event): void { this.chatCtrl.startRenameChat(ch, ev); }
  cancelRenameChat(): void { this.chatCtrl.cancelRenameChat(); }
  submitRenameChat(chatId: string): Promise<void> { return this.chatCtrl.submitRenameChat(chatId); }
  deleteChat(chatId: string): Promise<void> { return this.chatCtrl.deleteChat(chatId); }

  // --- Scope & Note Popovers ---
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

  // --- Grading-specific Scope Mutations ---
  isManuscriptInScope(m: Record<string, unknown>): boolean {
    const ms = this.activeScope().manuscripts;
    const keys = [m['source_id'], m['id'], m['slug']].map((v) => String(v ?? '').trim()).filter(Boolean);
    return keys.some((k) => ms.includes(k));
  }

  async toggleScopeManuscript(m: Record<string, unknown>): Promise<void> {
    const ref = this.manuscriptRef(m);
    if (!ref) return;
    const keys = new Set([m['source_id'], m['id'], m['slug']].map((v) => String(v ?? '').trim()).filter(Boolean));
    const s = this.activeScope();
    const present = s.manuscripts.some((x) => keys.has(x));
    const next = present ? s.manuscripts.filter((x) => !keys.has(x)) : [...s.manuscripts, ref];
    await this.chatCtrl.patchActiveChat({ scope: serializeScope({ ...s, manuscripts: next }) });
  }

  async removeScopeManuscript(ref: string): Promise<void> {
    const s = this.activeScope();
    await this.chatCtrl.patchActiveChat({
      scope: serializeScope({ ...s, manuscripts: s.manuscripts.filter((x) => x !== ref) }),
    });
  }

  async toggleAllResearch(): Promise<void> {
    const s = this.activeScope();
    const allOn = s.search_library && !hasResearchScope(s);
    if (allOn) {
      await this.chatCtrl.patchActiveChat({ scope: serializeScope({ ...s, search_library: false }) });
    } else {
      await this.chatCtrl.patchActiveChat({
        scope: serializeScope({
          ...s,
          search_library: true,
          collections: [],
          sources: [],
          clusters: [],
          codebooks: [],
          studies: [],
          review: '',
        }),
      });
    }
  }

  clearAllScope(): Promise<void> { return this.chatCtrl.clearAllScope(); }
  isPaperInScope(p: Record<string, unknown>): boolean { return this.chatCtrl.isPaperInScope(p); }
  toggleScopeCollection(name: string): Promise<void> { return this.chatCtrl.toggleScopeCollection(name); }
  removeScopeCollection(name: string): Promise<void> { return this.chatCtrl.removeScopeCollection(name); }
  toggleScopeSource(p: Record<string, unknown>): Promise<void> { return this.chatCtrl.toggleScopeSource(p); }
  removeScopeSource(ref: string): Promise<void> { return this.chatCtrl.removeScopeSource(ref); }
  toggleScopeCluster(slug: string): Promise<void> { return this.chatCtrl.toggleScopeCluster(slug); }
  removeScopeCluster(slug: string): Promise<void> { return this.chatCtrl.removeScopeCluster(slug); }
  toggleScopeStudy(name: string): Promise<void> { return this.chatCtrl.toggleScopeStudy(name); }
  removeScopeStudy(name: string): Promise<void> { return this.chatCtrl.removeScopeStudy(name); }
  toggleScopeReview(slug: string): Promise<void> { return this.chatCtrl.toggleScopeReview(slug); }
  clearScopeReview(): Promise<void> { return this.chatCtrl.clearScopeReview(); }

  // --- Note Attachment Mutations ---
  isNoteAttached(note: Record<string, unknown>): boolean { return this.chatCtrl.isNoteAttached(note); }
  toggleAttachedNote(note: Record<string, unknown>): Promise<void> { return this.chatCtrl.toggleAttachedNote(note); }
  detachPrimaryNote(): Promise<void> { return this.chatCtrl.detachPrimaryNote(); }
  detachExtraNote(id: string, slug: string): Promise<void> { return this.chatCtrl.detachExtraNote(id, slug); }

  // --- Chat Turns & Actions ---
  onModelChange(model: string): void { this.chatCtrl.onModelChange(model); }
  onThinkingChange(thinking: string): void { this.chatCtrl.onThinkingChange(thinking); }
  onLinkedRefsChange(refs: string[]): void { this.chatCtrl.onLinkedRefsChange(refs); }
  onSendTurn(ev: ChatSendEvent): Promise<void> { return this.chatCtrl.onSendTurn(ev); }
  onActiveChatUpdated(updated: Record<string, unknown>): void { this.chatCtrl.onActiveChatUpdated(updated); }
  onStopTurn(): Promise<void> { return this.chatCtrl.onStopTurn(); }

  // --- Send to Note & Create Note from Reply ---
  onSendToNote(text: string): Promise<void> { return this.notesCtrl.onSendToNote(text); }
  openCreateNoteFromReply(text: string): void { this.notesCtrl.openCreateNoteFromReply(text); }
  submitCreateNoteFromReply(): Promise<void> { return this.notesCtrl.submitCreateNoteFromReply(); }
}

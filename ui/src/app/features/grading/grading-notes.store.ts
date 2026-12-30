import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { ApiService } from '../../core/api.service';
import {
  DRAFT_CHAT_ID,
  type ScopeState,
  hasAnyGradingScope,
  hasResearchScope,
  mergeChatMetadata,
  parseScope,
  serializeScope,
} from '../../core/chat-scope';
import { EventsService, watchEventsTables } from '../../core/events.service';
import { NoteFolderNode } from '../../core/note-tree';
import { NoteTreeController } from '../../core/note-tree-controller';
import { ToastService } from '../../core/toast.service';
import { extractError, slugify } from '../../core/ui-utils';
import { UnsavedNotesService } from '../../core/unsaved-notes.service';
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

  // Grading notes & folders
  readonly notes = signal<Record<string, unknown>[]>([]);
  readonly noteFolders = signal<NoteFolderNode[]>([]);
  readonly activeNoteSlug = signal('');
  readonly notesLoadError = signal('');
  readonly missingNoteSlug = signal('');

  // Grading comparison chats
  readonly chats = signal<Record<string, unknown>[]>([]);
  readonly draftChat = signal<Record<string, unknown> | null>(null);
  readonly activeChatId = signal('');

  // Scope datasets (manuscripts + research library)
  readonly dossiers = signal<Record<string, unknown>[]>([]);
  readonly collections = signal<Record<string, unknown>[]>([]);
  readonly sources = signal<Record<string, unknown>[]>([]);
  readonly reviews = signal<Record<string, unknown>[]>([]);
  readonly clusters = signal<Record<string, unknown>[]>([]);
  readonly studies = signal<Record<string, unknown>[]>([]);

  // Chat controls
  readonly selectedModel = signal('');
  readonly selectedThinking = signal('');
  readonly chatSyncRev = signal(0);
  readonly stance = signal('discuss');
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

  // Create Grading Note from reply card
  readonly createNoteOpen = signal(false);
  readonly savingNewNote = signal(false);
  newNoteFromReplyTitle = '';
  newNoteFromReplyBody = '';

  private loadedOnce = false;
  private loadSeq = 0;
  private chatsLoadSeq = 0;
  private scopeLoadSeq = 0;
  private notePaneSaving = false;
  private pendingNotesReload = false;
  private lastSelfSaveAt = 0;
  private readonly selfDeletedNoteSlugs = new Set<string>();
  private readonly chatPatchChains = new Map<string, Promise<void>>();
  private readonly chatPatchSeq = new Map<string, number>();
  private activeDraftCancel: { cancelled: boolean } | null = null;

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
      ++this.loadSeq;
      this.selfDeletedNoteSlugs.delete(finalSlug);
      this.lastSelfSaveAt = Date.now();
      this.upsertLocalNote(created);
      this.missingNoteSlug.set('');
      this.activeNoteSlug.set(finalSlug);
      if (this.stageView() === 'chat') this.stageView.set('note');
      void this.router.navigate(['/grading/notes', finalSlug], { replaceUrl: true });
      this.toast.show(`Created "${String(created['title'] || fallbackTitle)}"`, 'success');
    },
    onNoteDeleted: (slug) => this.onNotePaneDeleted(slug),
  });

  readonly activeChat = computed<Record<string, unknown> | null>(() => {
    const id = this.activeChatId();
    if (!id) return null;
    if (id === DRAFT_CHAT_ID) return this.draftChat();
    return this.chats().find((c) => String(c['id']) === id) ?? null;
  });

  readonly activeScope = computed<ScopeState>(() => parseScope(this.activeChat()?.['scope']));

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
      if (saved['scope'] && String(saved['scope']) !== 'grading') return;
      untracked(() => {
        ++this.loadSeq;
        this.selfDeletedNoteSlugs.delete(String(saved['slug']));
        this.lastSelfSaveAt = Date.now();
        this.upsertLocalNote(saved);
      });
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
        if (this.notePaneSaving) {
          this.pendingNotesReload = true;
          return;
        }
        if (tables.every((t) => t !== 'note_folders') && Date.now() - this.lastSelfSaveAt < 900) return;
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
    const seq = ++this.loadSeq;
    try {
      const [nRes, fRes] = await Promise.all([
        this.api.client.GET('/api/notes', { params: { query: { scope: 'grading' } } }),
        this.api.client.GET('/api/note-folders', { params: { query: { scope: 'grading' } } }),
      ]);
      if (seq !== this.loadSeq || this.notePaneSaving) {
        if (this.notePaneSaving) this.pendingNotesReload = true;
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
        } else if (wasLoaded && curActive === wanted && !this.selfDeletedNoteSlugs.has(wanted)) {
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
        if (wasLoaded && curActive && !this.selfDeletedNoteSlugs.has(curActive)) {
          // Preserve activeNoteSlug so NotePaneComponent shows the "deleted elsewhere" recovery banner
          return;
        }
        this.activeNoteSlug.set(nextNotes.length > 0 ? String(nextNotes[0]['slug'] ?? '') : '');
      }
    } catch (err) {
      if (seq === this.loadSeq) {
        this.notesLoadError.set(extractError(err, 'Could not load grading notes'));
      }
    }
  }

  async reloadChatsOnly(): Promise<void> {
    const seq = ++this.chatsLoadSeq;
    try {
      const res = await this.api.client.GET('/api/chats', { params: { query: { kind: 'grading' } } });
      if (seq !== this.chatsLoadSeq || res.error || !Array.isArray(res.data)) return;
      this.applyChatsList(res.data as Record<string, unknown>[]);
    } catch {
      // Transient reload error; will refresh on next event or user action
    }
  }

  private applyChatsList(list: Record<string, unknown>[]): void {
    const sending = this.sendingChatIds();
    const mergedList =
      sending.size > 0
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

    const curId = this.activeChatId();
    if (curId === DRAFT_CHAT_ID && this.draftChat()) return;
    if (curId && mergedList.some((c) => String(c['id']) === curId)) {
      this.syncModelFromActiveChat();
    } else if (curId && !mergedList.some((c) => String(c['id']) === curId)) {
      this.activeChatId.set(mergedList[0] ? String(mergedList[0]['id']) : '');
      this.syncModelFromActiveChat();
    } else if (!curId && mergedList.length > 0 && this.stageView() !== 'note') {
      this.activeChatId.set(String(mergedList[0]['id']));
      this.syncModelFromActiveChat();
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

  private upsertLocalNote(note: Record<string, unknown>): void {
    const slug = String(note['slug'] ?? '');
    if (!slug) return;
    this.notes.update((prev) => {
      const idx = prev.findIndex((n) => String(n['slug']) === slug);
      if (idx < 0) return [note, ...prev];
      const next = [...prev];
      next[idx] = { ...prev[idx], ...note };
      return next;
    });
  }

  private syncModelFromActiveChat(): void {
    const ch = this.activeChat();
    if (!ch) return;
    this.selectedModel.set(String(ch['model'] ?? '').trim());
    this.selectedThinking.set(String(ch['thinking'] ?? '').trim());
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
        this.syncModelFromActiveChat();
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
  onNotePaneSaving(saving: boolean): void {
    if (saving) {
      ++this.loadSeq;
      this.lastSelfSaveAt = Date.now();
    }
    this.notePaneSaving = saving;
    if (!saving) {
      this.lastSelfSaveAt = Date.now();
      if (this.pendingNotesReload) {
        this.pendingNotesReload = false;
        void this.reloadNotes();
      }
    }
  }

  onNotePaneSaved(savedNote?: Record<string, unknown>): void {
    ++this.loadSeq;
    this.lastSelfSaveAt = Date.now();
    if (savedNote && savedNote['slug']) {
      this.selfDeletedNoteSlugs.delete(String(savedNote['slug']));
      this.upsertLocalNote(savedNote);
    } else {
      void this.reloadNotes();
    }
  }

  async onNotePaneCreated(ev: { slug: string; title: string }): Promise<void> {
    ++this.loadSeq;
    this.selfDeletedNoteSlugs.delete(ev.slug);
    this.lastSelfSaveAt = Date.now();
    await this.reloadNotes();
    await this.selectNote(ev.slug);
  }

  onNotePaneCopyCreated(copy: Record<string, unknown>): void {
    ++this.loadSeq;
    this.lastSelfSaveAt = Date.now();
    if (copy['slug']) this.selfDeletedNoteSlugs.delete(String(copy['slug']));
    this.upsertLocalNote(copy);
  }

  onNotePaneClosed(): void {
    const next = this.notes()[0] ? String(this.notes()[0]['slug']) : '';
    this.missingNoteSlug.set('');
    this.activeNoteSlug.set(next);
    void this.router.navigate(next ? ['/grading/notes', next] : ['/grading/notes'], { replaceUrl: true });
  }

  async onNotePaneDeleted(deletedSlug: string): Promise<void> {
    ++this.loadSeq;
    this.selfDeletedNoteSlugs.add(deletedSlug);
    this.lastSelfSaveAt = Date.now();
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
    const clean = ref.trim();
    if (!clean) return null;
    return this.notes().find((n) => String(n['id']) === clean || String(n['slug']) === clean) ?? null;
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
    this.syncModelFromActiveChat();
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

  async deleteChat(chatId: string): Promise<void> {
    const res = await this.api.client.DELETE('/api/chats/{chat_id}', {
      params: { path: { chat_id: chatId } },
    });
    if (res.error) {
      this.toast.show(extractError(res.error, 'Delete failed'), 'error');
      return;
    }
    this.confirmDeleteChatId.set('');
    this.ws?.clearChatQueue(chatId);
    this.ws?.setChatDraft(chatId, '');
    this.ws?.setChatError(chatId, '');
    if (this.renamingChatId() === chatId) this.cancelRenameChat();
    ++this.chatsLoadSeq;
    this.chats.update((list) => list.filter((c) => String(c['id']) !== chatId));
    if (this.activeChatId() === chatId) {
      const next = this.filteredChats()[0] ?? this.chats()[0];
      const nextId = next ? String(next['id']) : '';
      this.activeChatId.set(nextId);
      if (nextId) {
        this.syncModelFromActiveChat();
      } else {
        this.selectedModel.set('');
        this.selectedThinking.set('');
      }
    }
    this.toast.show('Chat deleted', 'info');
  }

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
    if (chatId === DRAFT_CHAT_ID) {
      this.draftChat.update((c) => {
        if (!c) return c;
        const next: Record<string, unknown> = { ...c };
        if (patch.title !== undefined) next['title'] = patch.title;
        if (patch.model !== undefined) next['model'] = patch.model;
        if (patch.thinking !== undefined) next['thinking'] = patch.thinking;
        if (patch.scope !== undefined) next['scope'] = patch.scope;
        if (patch.clear_note) next['note_id'] = null;
        else if (patch.note_id !== undefined) next['note_id'] = patch.note_id;
        return next;
      });
      return;
    }
    const seq = (this.chatPatchSeq.get(chatId) ?? 0) + 1;
    this.chatPatchSeq.set(chatId, seq);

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

  // --- Scope Mutations ---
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
    await this.patchActiveChat({ scope: serializeScope({ ...s, manuscripts: next }) });
  }

  async removeScopeManuscript(ref: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({
      scope: serializeScope({ ...s, manuscripts: s.manuscripts.filter((x) => x !== ref) }),
    });
  }

  async toggleAllResearch(): Promise<void> {
    const s = this.activeScope();
    const allOn = s.search_library && !hasResearchScope(s);
    if (allOn) {
      await this.patchActiveChat({ scope: serializeScope({ ...s, search_library: false }) });
    } else {
      await this.patchActiveChat({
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

  async clearAllScope(): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({
      scope: serializeScope({
        ...s,
        manuscripts: [],
        search_library: false,
        collections: [],
        sources: [],
        clusters: [],
        codebooks: [],
        studies: [],
        review: '',
      }),
    });
  }

  isPaperInScope(p: Record<string, unknown>): boolean {
    const srcs = this.activeScope().sources;
    return srcs.includes(String(p['id'])) || srcs.includes(String(p['slug']));
  }

  async toggleScopeCollection(name: string): Promise<void> {
    const s = this.activeScope();
    const cols = s.collections.includes(name) ? s.collections.filter((x) => x !== name) : [...s.collections, name];
    await this.patchActiveChat({
      scope: serializeScope({ ...s, search_library: false, collections: cols }),
    });
  }

  async removeScopeCollection(name: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({
      scope: serializeScope({ ...s, collections: s.collections.filter((x) => x !== name) }),
    });
  }

  async toggleScopeSource(p: Record<string, unknown>): Promise<void> {
    const id = String(p['id']);
    const slug = String(p['slug']);
    const s = this.activeScope();
    const present = s.sources.includes(id) || s.sources.includes(slug);
    const next = present ? s.sources.filter((x) => x !== id && x !== slug) : [...s.sources, id];
    await this.patchActiveChat({
      scope: serializeScope({ ...s, search_library: false, sources: next }),
    });
  }

  async removeScopeSource(ref: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({
      scope: serializeScope({ ...s, sources: s.sources.filter((x) => x !== ref) }),
    });
  }

  async toggleScopeCluster(slug: string): Promise<void> {
    const s = this.activeScope();
    const next = s.clusters.includes(slug) ? s.clusters.filter((x) => x !== slug) : [...s.clusters, slug];
    await this.patchActiveChat({
      scope: serializeScope({ ...s, search_library: false, clusters: next }),
    });
  }

  async removeScopeCluster(slug: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({
      scope: serializeScope({ ...s, clusters: s.clusters.filter((x) => x !== slug) }),
    });
  }

  async toggleScopeStudy(name: string): Promise<void> {
    const s = this.activeScope();
    const next = s.studies.includes(name) ? s.studies.filter((x) => x !== name) : [...s.studies, name];
    await this.patchActiveChat({
      scope: serializeScope({ ...s, search_library: false, studies: next }),
    });
  }

  async removeScopeStudy(name: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({
      scope: serializeScope({ ...s, studies: s.studies.filter((x) => x !== name) }),
    });
  }

  async toggleScopeReview(slug: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({
      scope: serializeScope({ ...s, search_library: false, review: s.review === slug ? '' : slug }),
    });
  }

  async clearScopeReview(): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, review: '' }) });
  }

  // --- Note Attachment Mutations ---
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

  private deriveChatTitleFromMessage(content: string): string {
    const cleaned = content
      .replace(/^\s*\/[a-z_-]+\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return 'Comparison chat';
    return cleaned.length > 56 ? `${cleaned.slice(0, 55).trimEnd()}…` : cleaned;
  }

  private isDefaultChatTitle(title: string): boolean {
    const t = title.trim();
    return !t || t === 'Comparison chat';
  }

  async onSendTurn(ev: ChatSendEvent): Promise<void> {
    const initialChatId = this.activeChatId();
    if (!initialChatId || this.sendingChatIds().has(initialChatId)) return;
    const allSlugs = this.allAttachedNoteSlugs();
    const primarySlug = this.primaryNoteSlug();

    const wasDraft = initialChatId === DRAFT_CHAT_ID;
    const draftSnap = wasDraft ? this.draftChat() : null;
    if (wasDraft && !draftSnap) return;
    const draftCancel = wasDraft ? { cancelled: false } : null;
    if (draftCancel) this.activeDraftCancel = draftCancel;

    this.sendingChatIds.update((set) => {
      const next = new Set(set);
      next.add(initialChatId);
      return next;
    });

    let chatId = initialChatId;
    let prevChat = wasDraft ? draftSnap : (this.chats().find((c) => String(c['id']) === chatId) ?? null);
    let createdOnServer = false;
    let lockedId = initialChatId;

    const releaseSending = (id: string) => {
      this.sendingChatIds.update((set) => {
        const next = new Set(set);
        next.delete(id);
        return next;
      });
    };

    try {
      if (allSlugs.length > 0) {
        await this.notePaneRef()?.flushAutoSave();
      }

      if (wasDraft && draftSnap) {
        if (draftCancel?.cancelled || this.activeChatId() !== DRAFT_CHAT_ID || this.draftChat() !== draftSnap) {
          return;
        }
        const draftTitle = String(draftSnap['title'] ?? '');
        const title = this.isDefaultChatTitle(draftTitle)
          ? this.deriveChatTitleFromMessage(ev.content)
          : draftTitle;
        const draftScope = (draftSnap['scope'] as Record<string, unknown> | undefined) ?? {};
        const draftNoteId = draftSnap['note_id'] ? String(draftSnap['note_id']) : null;
        const resCreate = await this.api.client.POST('/api/chats', {
          body: {
            kind: 'grading',
            title,
            scope: draftScope,
            ...(draftNoteId ? { note_id: draftNoteId } : {}),
            model: ev.model || String(draftSnap['model'] ?? '') || '',
            thinking: ev.thinking || String(draftSnap['thinking'] ?? '') || '',
          },
        });
        if (resCreate.error || !resCreate.data) {
          if (draftCancel?.cancelled) return;
          const errMsg = extractError(resCreate.error, 'Could not create comparison chat');
          this.ws?.setChatError(DRAFT_CHAT_ID, errMsg);
          this.toast.show(errMsg, 'error');
          return;
        }
        const created = resCreate.data as Record<string, unknown>;
        const newId = String(created['id'] ?? '').trim();
        if (!newId) return;
        if (draftCancel?.cancelled || this.activeChatId() !== DRAFT_CHAT_ID || this.draftChat() !== draftSnap) {
          void this.api.client.DELETE('/api/chats/{chat_id}', { params: { path: { chat_id: newId } } });
          return;
        }
        if (this.activeDraftCancel === draftCancel) this.activeDraftCancel = null;
        chatId = newId;
        createdOnServer = true;
        prevChat = created;
        releaseSending(DRAFT_CHAT_ID);
        lockedId = chatId;
        this.sendingChatIds.update((set) => {
          const next = new Set(set);
          next.add(chatId);
          return next;
        });
        ++this.chatsLoadSeq;
        this.chats.update((list) => [created, ...list.filter((c) => String(c['id']) !== chatId)]);
        this.draftChat.set(null);
        this.activeChatId.set(chatId);
      }

      const prevMsgs = (prevChat?.['messages'] as Record<string, unknown>[] | undefined) ?? [];
      const shouldAutoTitle =
        !wasDraft &&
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

      const res = await this.api.client.POST('/api/chats/{chat_id}/turn', {
        params: { path: { chat_id: chatId } },
        body: {
          content: ev.content,
          model: ev.model || null,
          thinking: ev.thinking,
          stance: ev.stance || 'discuss',
          propose: false,
          note_slug: primarySlug || null,
          note_slugs: allSlugs.length > 0 ? allSlugs : null,
          linked_refs: ev.linkedRefs.length > 0 ? ev.linkedRefs : null,
        },
      });
      if (res.error) {
        let errorKey = chatId;
        if (createdOnServer && draftSnap) {
          void this.api.client.DELETE('/api/chats/{chat_id}', { params: { path: { chat_id: chatId } } });
          this.ws?.migrateChatState?.(chatId, DRAFT_CHAT_ID);
          this.chats.update((list) => list.filter((c) => String(c['id']) !== chatId));
          if (this.activeChatId() === chatId) {
            this.draftChat.set(draftSnap);
            this.activeChatId.set(DRAFT_CHAT_ID);
            errorKey = DRAFT_CHAT_ID;
          } else {
            errorKey = DRAFT_CHAT_ID;
          }
        } else if (prevChat) {
          this.chats.update((list) => list.map((c) => (String(c['id']) === chatId ? prevChat! : c)));
        }
        if ((this.ws?.queuedChatMessages(errorKey).length ?? 0) > 0) this.ws?.setChatQueuePaused(errorKey, true);
        const errMsg = extractError(res.error, 'Comparison chat turn failed');
        this.ws?.setChatError(errorKey, errMsg);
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
      if (draftCancel?.cancelled) return;
      if (prevChat && !createdOnServer) {
        this.chats.update((list) => list.map((c) => (String(c['id']) === chatId ? prevChat! : c)));
      }
      const errKey = chatId;
      if ((this.ws?.queuedChatMessages(errKey).length ?? 0) > 0) this.ws?.setChatQueuePaused(errKey, true);
      this.ws?.setChatError(errKey, 'Comparison chat turn failed — network error');
      this.toast.show('Comparison chat turn failed — network error', 'error');
    } finally {
      if (draftCancel && this.activeDraftCancel === draftCancel) {
        this.activeDraftCancel = null;
      }
      if (chatId && chatId !== DRAFT_CHAT_ID) this.ws?.markChatInactive(chatId);
      if (!(lockedId === DRAFT_CHAT_ID && draftCancel?.cancelled && this.activeDraftCancel !== null)) {
        releaseSending(lockedId);
      }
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
          this.ws?.activeChatStream(chatId)?.running ||
          this.activeChat()?.['running']),
    );
    if (!chatId || !isActive) return;
    if (chatId === DRAFT_CHAT_ID) {
      if (this.activeDraftCancel) {
        this.activeDraftCancel.cancelled = true;
        this.activeDraftCancel = null;
      }
      this.sendingChatIds.update((set) => {
        if (!set.has(DRAFT_CHAT_ID)) return set;
        const next = new Set(set);
        next.delete(DRAFT_CHAT_ID);
        return next;
      });
      this.toast.show('Stopped generation', 'info');
      return;
    }
    const res = await this.api.client.POST('/api/chats/{chat_id}/stop', {
      params: { path: { chat_id: chatId } },
    });
    if (res.error) {
      this.toast.show(extractError(res.error, 'Could not stop turn'), 'error');
      return;
    }
    this.toast.show('Stopped generation', 'info');
  }

  // --- Send to Note & Create Note from Reply ---
  async onSendToNote(text: string): Promise<void> {
    const chunk = text.trim();
    if (!chunk) return;
    await this.notePaneRef()?.flushAutoSave();
    const existingSlug = this.activeNoteSlug() || this.primaryNoteSlug();
    const targetRef = existingSlug || 'comparison-notes';
    const res = await this.api.client.POST('/api/notes/{ref}/append', {
      params: { path: { ref: targetRef } },
      body: {
        text: chunk,
        create_title: existingSlug ? null : 'Comparison Notes',
        scope: 'grading',
      },
    });
    if (res.error || !res.data) {
      this.toast.show(extractError(res.error, 'Could not append to grading note'), 'error');
      return;
    }
    const note = res.data as Record<string, unknown>;
    const noteId = String(note['id'] ?? '');
    const noteSlug = String(note['slug'] || targetRef);
    const noteTitle = String(note['title'] || noteSlug);
    ++this.loadSeq;
    this.lastSelfSaveAt = Date.now();
    this.upsertLocalNote({ ...note, slug: noteSlug, title: noteTitle, scope: 'grading' });
    if (!this.primaryNoteSlug() && noteId && this.activeChatId()) {
      await this.patchActiveChat({ note_id: noteId });
    }
    this.missingNoteSlug.set('');
    this.activeNoteSlug.set(noteSlug);
    this.stageView.set('split');
    await this.router.navigate(['/grading/notes', noteSlug], { replaceUrl: true });
    void this.reloadNotes();
    await this.notePaneRef()?.reloadFromServer(noteSlug);
    queueMicrotask(() => void this.notePaneRef()?.reloadFromServer(noteSlug));
    this.toast.show(`Appended to "${noteTitle}"`, 'success');
  }

  openCreateNoteFromReply(text: string): void {
    const chTitle = String(this.activeChat()?.['title'] || 'Comparison Note');
    this.newNoteFromReplyTitle = chTitle === 'Comparison chat' ? 'Comparison Note' : `${chTitle} — Note`;
    this.newNoteFromReplyBody = text.trim();
    this.createNoteOpen.set(true);
  }

  async submitCreateNoteFromReply(): Promise<void> {
    const title = this.newNoteFromReplyTitle.trim();
    const body = this.newNoteFromReplyBody.trim();
    if (!title || !body || this.savingNewNote()) return;
    this.savingNewNote.set(true);
    try {
      await this.notePaneRef()?.flushAutoSave();
      const slug = slugify(title, 48) || `grading-note-${Date.now()}`;
      const res = await this.api.client.PUT('/api/notes/{slug}', {
        params: { path: { slug } },
        body: { title, body_md: body, scope: 'grading', create_only: true },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not create grading note'), 'error');
        return;
      }
      const note = res.data as Record<string, unknown>;
      const finalSlug = String(note['slug'] || slug);
      ++this.loadSeq;
      this.lastSelfSaveAt = Date.now();
      this.notesLoadError.set('');
      this.missingNoteSlug.set('');
      this.upsertLocalNote({
        ...note,
        slug: finalSlug,
        title: note['title'] ?? title,
        body_md: note['body_md'] ?? body,
        scope: 'grading',
      });
      this.createNoteOpen.set(false);
      if (this.activeChatId() && note['id']) {
        await this.patchActiveChat({ note_id: String(note['id']) });
      }
      this.activeNoteSlug.set(finalSlug);
      this.stageView.set('split');
      await this.router.navigate(['/grading/notes', finalSlug], { replaceUrl: true });
      void this.reloadNotes();
      await this.notePaneRef()?.reloadFromServer(finalSlug);
      this.toast.show(`Created note "${title}"`, 'success');
    } catch {
      this.toast.show('Could not create grading note', 'error');
    } finally {
      this.savingNewNote.set(false);
    }
  }
}

import { Location } from '@angular/common';
import {
  Injectable,
  OnDestroy,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription } from 'rxjs';
import { ApiService } from '../../core/api.service';
import {
  DRAFT_CHAT_ID,
  type ScopeState,
  hasResearchScope,
  parseScope,
  serializeScope,
} from '../../core/chat-scope';
import { CiteModalService } from '../../core/cite-modal.service';
import { formatWhen } from '../../core/date-format';
import { EventsService, watchEventsTables } from '../../core/events.service';
import {
  NoteFolderNode,
  NoteTreeRow,
} from '../../core/note-tree';
import { NoteTreeController } from '../../core/note-tree-controller';
import { ScopedNotesController } from '../../core/scoped-notes-controller';
import { buildReviewRqOptions, reconcileReviewRqSelection, saveSynthesizedFinding } from '../../core/synthesis';
import { ToastService } from '../../core/toast.service';
import { extractError, kindLabel, truncateText } from '../../core/ui-utils';
import { UnsavedNotesService } from '../../core/unsaved-notes.service';
import { type VizPanel, toPanels } from '../../core/viz-model';
import { WorkspaceChatController } from '../../core/workspace-chat-controller';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { ChatPanelComponent, ChatSendEvent } from '../../shared/chat-panel.component';
import { HighlightColor } from './highlights-pane.component';
import { NoteDevilEvent, NotePaneComponent } from './note-pane.component';

export type SidebarMode = 'workspace' | 'highlights';
export type StageView = 'note' | 'split' | 'chat';
export { DRAFT_CHAT_ID, type ScopeState, parseScope, serializeScope };

export interface ActiveVizState {
  id: string;
  slug: string;
  title: string;
  kind: string;
  owner: string;
  panels: VizPanel[];
}

@Injectable()
export class SynthStore implements OnDestroy {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  readonly ws = inject(WorkspaceStateService);
  readonly unsaved = inject(UnsavedNotesService);
  readonly citeModal = inject(CiteModalService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly location = inject(Location);

  readonly kindLabel = kindLabel;

  // Component pane references synced by SynthComponent
  readonly chatPanelRef = signal<ChatPanelComponent | undefined>(undefined);
  readonly notePaneRef = signal<NotePaneComponent | undefined>(undefined);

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
  readonly activeViz = signal<ActiveVizState | null>(null);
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
  readonly readerChats = signal<Record<string, unknown>[]>([]);
  readonly annotations = signal<Record<string, unknown>[]>([]);
  readonly sources = signal<Record<string, unknown>[]>([]);
  readonly collections = signal<Record<string, unknown>[]>([]);
  readonly clusters = signal<Record<string, unknown>[]>([]);
  readonly codebooks = signal<Record<string, unknown>[]>([]);
  readonly studies = signal<Record<string, unknown>[]>([]);
  readonly reviews = signal<Record<string, unknown>[]>([]);
  readonly researchQuestions = signal<Record<string, unknown>[]>([]);

  // Shared notes & chats controllers
  readonly notesCtrl: ScopedNotesController = new ScopedNotesController({
    scope: 'research',
    defaultAppendSlug: 'synth-notes',
    defaultAppendTitle: 'Synth Notes',
    defaultReplyTitle: 'Synthesis Output',
    defaultChatTitle: 'Synth session',
    slugFallbackPrefix: 'synth-note',
    appendErrorLabel: 'Could not append to note',
    createErrorLabel: 'Could not create note',
    selfSaveGraceMs: 1500,
    api: this.api,
    toast: this.toast,
    getActiveChat: () => this.chatCtrl.activeChat(),
    getActiveChatId: () => this.chatCtrl.activeChatId(),
    getPrimaryNoteSlug: () => this.chatCtrl.primaryNoteSlug(),
    getActiveProjectId: () => this.activeProjectId(),
    getNotePane: () => this.notePaneRef(),
    patchActiveChatNoteId: (noteId) => this.chatCtrl.patchActiveChat({ note_id: noteId }),
    reloadNotes: () => this.reloadNotesOnly(),
    onNoteOpenedInSplit: () => {
      this.rightPaneMode.set('note');
      this.stageView.set('split');
      this.syncStageUrl('split');
      void this.loadAll();
    },
  });

  readonly chatCtrl: WorkspaceChatController = new WorkspaceChatController({
    kind: 'synth',
    defaultTitle: 'Synth session',
    createErrorLabel: 'Could not create Synth chat',
    turnErrorLabel: 'Synth turn failed',
    clearSearchLibraryOnScopeChange: false,
    allowPropose: true,
    api: this.api,
    toast: this.toast,
    ws: this.ws,
    findNote: (ref) => this.notesCtrl.findNote(ref),
    flushNoteAutoSave: async () => {
      await this.notePaneRef()?.flushAutoSave();
    },
    reloadChats: () => this.reloadChatsOnly(),
    isDefaultTitle: (title) => {
      const t = title.trim();
      return !t || t === 'Synth session' || t.endsWith(' — Chat');
    },
    getFallbackNextChat: () => {
      const pid = this.activeProjectId();
      const pool = pid ? this.chats().filter((c) => String(c['project_id'] ?? '') === pid) : this.chats();
      return this.filteredChats()[0] ?? pool[0];
    },
    onDraftPromoted: () => this.syncStageUrl(this.stageView()),
    onDraftRolledBack: () => this.syncStageUrl(this.stageView()),
    onAfterDeleteActiveChat: () => {
      if (this.stageView() !== 'note') {
        this.syncStageUrl(this.stageView());
      }
    },
  });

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
  readonly chatSyncRev = this.chatCtrl.chatSyncRev;
  readonly selectedThinking = this.chatCtrl.selectedThinking;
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

  // Filters
  readonly railFilter = signal('');

  // Shared Notes & Folders tree controller (reused by GradingNotesComponent)
  readonly noteTree = new NoteTreeController({
    scope: 'research',
    api: this.api,
    toast: this.toast,
    unsaved: this.unsaved,
    getNotes: () => this.projectScopedNotes(),
    getNoteFolders: () => this.noteFolders(),
    getFilter: () => this.railFilter(),
    getActiveNoteSlug: () => this.activeNoteSlug(),
    getActiveProjectId: () => this.activeProjectId(),
    isNoteActive: (slug) =>
      this.rightPaneMode() === 'note' && this.activeNoteSlug() === slug && this.stageView() !== 'chat',
    reloadNotes: () => this.reloadNotesOnly(),
    selectNote: (slug) => this.selectNoteFromSidebar(slug),
    getNotePane: () => this.notePaneRef(),
    onNoteCreated: (created, finalSlug, fallbackTitle) => {
      this.notesCtrl.markSelfSaved(finalSlug);
      this.notesLoadError.set('');
      this.missingNoteSlug.set('');
      this.notesCtrl.upsertNote({
        ...created,
        slug: finalSlug,
        title: created['title'] ?? fallbackTitle,
        body_md: created['body_md'] ?? '',
      });
      this.rightPaneMode.set('note');
      this.activeNoteSlug.set(finalSlug);
      if (this.stageView() === 'chat') this.stageView.set('note');
      this.syncStageUrl(this.stageView());
      void this.loadAll();
      this.toast.show(`Created "${fallbackTitle}"`, 'success');
    },
    onNoteDeleted: async (clean) => {
      if (this.activeNoteSlug() === clean) {
        await this.onNotePaneDeleted(clean);
      } else {
        this.notesCtrl.markSelfDeleted(clean);
        this.notes.update((list) => list.filter((n) => String(n['slug']) !== clean));
        try {
          await this.loadAll();
        } finally {
          this.notesCtrl.clearSelfDeleted(clean);
        }
      }
    },
  });

  readonly collapsedFolderIds = this.noteTree.collapsedFolderIds;
  readonly creatingFolderOpen = this.noteTree.creatingFolderOpen;
  readonly creatingFolderBusy = this.noteTree.creatingFolderBusy;
  readonly renamingFolderId = this.noteTree.renamingFolderId;
  readonly renamingFolderBusy = this.noteTree.renamingFolderBusy;
  readonly confirmDeleteFolderId = this.noteTree.confirmDeleteFolderId;
  readonly deletingFolderId = this.noteTree.deletingFolderId;
  readonly draggingNoteRef = this.noteTree.draggingNoteRef;
  readonly draggingFolderId = this.noteTree.draggingFolderId;
  readonly dragOverFolderId = this.noteTree.dragOverFolderId;
  readonly selectedTreeKeys = this.noteTree.selectedTreeKeys;
  readonly treeSelectionAnchor = this.noteTree.treeSelectionAnchor;
  readonly draggingTreeKeys = this.noteTree.draggingTreeKeys;
  readonly isTreeDragging = this.noteTree.isTreeDragging;
  readonly draggingItemCount = this.noteTree.draggingItemCount;
  readonly creatingNoteOpen = this.noteTree.creatingNoteOpen;
  readonly creatingNoteBusy = this.noteTree.creatingNoteBusy;
  readonly confirmDeleteNoteSlug = this.noteTree.confirmDeleteNoteSlug;
  readonly deletingNoteSlug = this.noteTree.deletingNoteSlug;
  readonly filteredNotes = this.noteTree.filteredNotes;
  readonly noteTreeRows = this.noteTree.noteTreeRows;

  get newFolderName(): string { return this.noteTree.newFolderName; }
  set newFolderName(v: string) { this.noteTree.newFolderName = v; }
  get newFolderParentId(): string { return this.noteTree.newFolderParentId; }
  set newFolderParentId(v: string) { this.noteTree.newFolderParentId = v; }
  get renameFolderName(): string { return this.noteTree.renameFolderName; }
  set renameFolderName(v: string) { this.noteTree.renameFolderName = v; }
  get renameFolderParentId(): string { return this.noteTree.renameFolderParentId; }
  set renameFolderParentId(v: string) { this.noteTree.renameFolderParentId = v; }
  get newSidebarNoteFolderId(): string { return this.noteTree.newNoteFolderId; }
  set newSidebarNoteFolderId(v: string) { this.noteTree.newNoteFolderId = v; }
  get newSidebarNoteTitle(): string { return this.noteTree.newNoteTitle; }
  set newSidebarNoteTitle(v: string) { this.noteTree.newNoteTitle = v; }
  readonly scopeSearch = signal('');
  readonly attachNoteSearch = signal('');

  // Highlights filters
  readonly hlPaperFilter = signal('');
  readonly hlColorFilter = signal<HighlightColor>('all');
  readonly hlSearch = signal('');

  // Chat controls
  readonly allowPropose = signal(false);
  readonly missingChatId = signal('');

  // Synthesized Finding (sf-) state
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
  private projectDetailSeq = 0;
  private readonly subs: Subscription[] = [];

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

  readonly hasPaperScope = computed(() => hasResearchScope(this.activeScope()));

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
      return 'Discuss attached notes and scoped sources. Type / for modes, /viz (visualizer subagent), or /compact.';
    }
    if (hasNotes) {
      return 'Discuss your attached note against your library (type / for modes, /viz subagent, or /compact). Your note is treated as your thoughts — never as evidence.';
    }
    return 'Discuss across your sources, or type / for modes, /viz (visualizer subagent), or /compact.';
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

    effect(() => {
      const prefill = this.pendingPrefill();
      const panel = this.chatPanelRef();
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
      untracked(() => this.notesCtrl.handleUnsavedSavedNote(saved));
    });
  }

  ngOnDestroy(): void {
    for (const s of this.subs) s.unsubscribe();
  }

  private handleTableRefresh(tables: string[] | null): void {
    const mode = untracked(() => this.sidebarMode());
    if (tables && tables.length > 0) {
      if (tables.every((t) => t === 'notes' || t === 'note_versions' || t === 'note_folders')) {
        if (this.notesCtrl.shouldSkipSseReload(tables)) return;
        void this.reloadNotesOnly();
        return;
      }
      if (tables.every((t) => t === 'chats')) {
        void this.reloadChatsOnly();
        return;
      }
      if (tables.every((t) => t === 'annotations')) {
        if (mode === 'highlights') void this.loadAnnotations();
        return;
      }
      if (tables.every((t) => t === 'visualizations')) {
        void this.reloadVisualizationsOnly();
        return;
      }
    }
    void this.loadAll();
    if (mode === 'highlights') {
      void this.loadAnnotations();
    }
  }

  setSidebarMode(mode: SidebarMode): void {
    if (mode === 'highlights') {
      void this.notePaneRef()?.flushAutoSave();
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
      const url = chatId && chatId !== DRAFT_CHAT_ID ? `/synth/${encodeURIComponent(chatId)}` : '/synth';
      this.setInternalUrl(url, { stageView: view, noteSlug, projectId }, replace);
    }
  }

  openNotesPane(): void {
    this.rightPaneMode.set('note');
    void this.setStageView('note');
  }

  async setStageView(view: StageView): Promise<void> {
    if (view === 'chat' && this.stageView() !== 'chat') {
      await this.notePaneRef()?.flushAutoSave();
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
      } else if (wasLoaded && !this.notesCtrl.isSelfDeleted(curSlug)) {
        // Keep activeNoteSlug intact so NotePane shows "deleted elsewhere" without jumping focus (U4-5)
      } else {
        this.notesCtrl.clearSelfDeleted(curSlug);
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
    const mergedList = this.chatCtrl.mergeIncomingChats(list);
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
        this.chatCtrl.syncModelFromActiveChat();
      } else {
        this.missingChatId.set(targetId);
        this.activeChatId.set('');
      }
      return;
    }

    const curId = freshRouteId || this.activeChatId();
    if (!freshRouteId && curId === DRAFT_CHAT_ID && this.draftChat()) {
      return;
    }
    const curValid = Boolean(curId && list.some((c) => String(c['id']) === curId));
    if (curValid) {
      this.missingChatId.set('');
      if (this.activeChatId() !== curId) this.activeChatId.set(curId);
      this.chatCtrl.syncModelFromActiveChat();
    } else if (freshRouteId) {
      this.missingChatId.set(freshRouteId);
      this.activeChatId.set('');
    } else if (!this.handlingQuery && !this.missingChatId() && scopedList.length > 0 && !curId) {
      this.activeChatId.set(String(scopedList[0]['id']));
      this.chatCtrl.syncModelFromActiveChat();
    } else if (curId && !curValid) {
      this.activeChatId.set(scopedList[0] ? String(scopedList[0]['id']) : '');
      this.chatCtrl.syncModelFromActiveChat();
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
    const seq = this.notesCtrl.nextLoadSeq();
    try {
      const [notesRes, foldersRes] = await Promise.all([
        this.api.client.GET('/api/notes'),
        this.api.client.GET('/api/note-folders'),
      ]);
      if (!this.notesCtrl.isCurrentLoadSeq(seq) || this.notesCtrl.isSavingActive()) {
        if (this.notesCtrl.isSavingActive()) this.notesCtrl.markPendingReload();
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
      if (this.notesCtrl.isCurrentLoadSeq(seq)) {
        this.notesLoadError.set('Could not load notes — check your connection and retry.');
      }
    }
  }

  async reloadChatsOnly(): Promise<void> {
    const seq = this.chatCtrl.nextLoadSeq();
    try {
      const [chatsRes, readerRes] = await Promise.all([
        this.api.client.GET('/api/chats', { params: { query: { kind: 'synth' } } }),
        this.api.client.GET('/api/chats', { params: { query: { kind: 'reader' } } }),
      ]);
      if (!this.chatCtrl.isCurrentLoadSeq(seq)) return;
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

  private datasetsLoadSeq = 0;
  private annotationsLoadSeq = 0;
  private vizListLoadSeq = 0;

  async loadAll(): Promise<void> {
    const chatsSeq = this.chatCtrl.nextLoadSeq();
    const notesSeq = this.notesCtrl.nextLoadSeq();
    const dataSeq = ++this.datasetsLoadSeq;
    const vizSeq = ++this.vizListLoadSeq;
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

    if (dataSeq === this.datasetsLoadSeq) {
      if (projRes?.data) this.projects.set(projRes.data as Record<string, unknown>[]);
      if (foldersRes?.data) this.noteFolders.set(foldersRes.data as unknown as NoteFolderNode[]);
      if (sourcesRes?.data) this.sources.set(sourcesRes.data as Record<string, unknown>[]);
      if (colsRes?.data) this.collections.set(colsRes.data as Record<string, unknown>[]);
      if (clustersRes?.data) this.clusters.set(clustersRes.data as Record<string, unknown>[]);
      if (codebooksRes?.data) this.codebooks.set(codebooksRes.data as Record<string, unknown>[]);
      if (studiesRes?.data) this.studies.set(studiesRes.data as Record<string, unknown>[]);
      if (reviewsRes?.data) this.reviews.set(reviewsRes.data as Record<string, unknown>[]);
      if (rqRes?.data) this.researchQuestions.set(rqRes.data as Record<string, unknown>[]);
    }
    if (vizSeq === this.vizListLoadSeq && vizRes?.data) {
      this.applyVisualizationsList(vizRes.data as Record<string, unknown>[]);
    }

    if (notesRes?.data) {
      if (this.notesCtrl.isCurrentLoadSeq(notesSeq) && !this.notesCtrl.isSavingActive()) {
        this.applyNotesList(notesRes.data as Record<string, unknown>[]);
      } else if (this.notesCtrl.isSavingActive()) {
        this.notesCtrl.markPendingReload();
      } else {
        void this.reloadNotesOnly();
      }
    } else if (this.notesCtrl.isCurrentLoadSeq(notesSeq) && !this.notesCtrl.isSavingActive()) {
      const errMsg = notesRes?.error
        ? extractError(notesRes.error, 'Could not load notes')
        : 'Could not load notes — check your connection and retry.';
      this.notesLoadError.set(errMsg);
    }

    if (this.activeProjectId()) {
      void this.loadProjectDetail(this.activeProjectId());
    }

    if (this.chatCtrl.isCurrentLoadSeq(chatsSeq)) {
      if (chatsRes?.data) this.applyChatsList(chatsRes.data as Record<string, unknown>[]);
      if (readerRes?.data) this.readerChats.set(readerRes.data as Record<string, unknown>[]);
    }
  }

  async loadAnnotations(): Promise<void> {
    const seq = ++this.annotationsLoadSeq;
    try {
      const res = await this.api.client.GET('/api/annotations');
      if (seq === this.annotationsLoadSeq && res.data) {
        this.annotations.set(res.data as Record<string, unknown>[]);
      }
    } catch {
      // Non-fatal; retried on next refresh
    }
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
    this.chatCtrl.bumpLoadSeq();
    try {
      const notesSeq = this.notesCtrl.nextLoadSeq();
      const notesRes = await this.api.client.GET('/api/notes');
      if (notesRes.data && this.notesCtrl.isCurrentLoadSeq(notesSeq) && !this.notesCtrl.isSavingActive()) {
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

      const draft: Record<string, unknown> = {
        id: DRAFT_CHAT_ID,
        _draft: true,
        kind: 'synth',
        title,
        scope,
        project_id: notePid,
        note_id: noteId,
        model: this.selectedModel() || '',
        thinking: this.selectedThinking() || '',
        messages: [],
      };
      if (params.stance) this.stance.set(params.stance);
      if (params.prefill) this.pendingPrefill.set(params.prefill);
      if (noteSlug) {
        this.rightPaneMode.set('note');
        this.activeNoteSlug.set(noteSlug);
      }
      if (notePid) this.activeProjectId.set(notePid);
      this.stageView.set(noteSlug ? 'split' : 'chat');

      this.missingChatId.set('');
      this.draftChat.set(draft);
      this.activeChatId.set(DRAFT_CHAT_ID);
      this.setInternalUrl('/synth', {
        stageView: noteSlug ? 'split' : 'chat',
        noteSlug,
        projectId: notePid ?? '',
      });
    } finally {
      this.handlingQuery = false;
    }
  }

  private syncModelFromActiveChat(): void {
    this.chatCtrl.syncModelFromActiveChat();
  }

  // --- Note Folders & Sidebar Note Actions (delegated to shared NoteTreeController) ---
  toggleFolderCollapse(folderId: string): void { this.noteTree.toggleFolderCollapse(folderId); }
  toggleCreateFolder(parentId: string | null = null): void { this.noteTree.toggleCreateFolder(parentId); }
  createNoteFolder(): Promise<void> { return this.noteTree.createNoteFolder(); }
  eligibleFolderParents(folderId: string): NoteFolderNode[] { return this.noteTree.eligibleFolderParents(folderId); }
  startRenameFolder(folder: NoteFolderNode, ev?: Event): void { this.noteTree.startRenameFolder(folder, ev); }
  cancelRenameFolder(): void { this.noteTree.cancelRenameFolder(); }
  submitRenameFolder(folderId: string): Promise<void> { return this.noteTree.submitRenameFolder(folderId); }
  deleteNoteFolder(folderId: string): Promise<void> { return this.noteTree.deleteNoteFolder(folderId); }
  isTreeRowSelected(key: string): boolean { return this.noteTree.isTreeRowSelected(key); }
  onFolderRowClick(ev: MouseEvent, row: Extract<NoteTreeRow, { kind: 'folder' }>): void { this.noteTree.onFolderRowClick(ev, row); }
  onNoteRowClick(ev: MouseEvent, row: Extract<NoteTreeRow, { kind: 'note' }>): Promise<void> { return this.noteTree.onNoteRowClick(ev, row); }
  onNoteDragStart(ev: DragEvent, slug: string, rowKey?: string): void { this.noteTree.onNoteDragStart(ev, slug, rowKey); }
  onFolderDragStart(ev: DragEvent, folderId: string, rowKey?: string): void { this.noteTree.onFolderDragStart(ev, folderId, rowKey); }
  onFolderDragOver(ev: DragEvent, targetKey: string): void { this.noteTree.onFolderDragOver(ev, targetKey); }
  onFolderDragLeave(ev: DragEvent, targetKey: string): void { this.noteTree.onFolderDragLeave(ev, targetKey); }
  clearNoteDrag(): void { this.noteTree.clearNoteDrag(); }
  onDropToFolder(ev: DragEvent, targetFolderId: string | null): Promise<void> { return this.noteTree.onDropToFolder(ev, targetFolderId); }
  toggleSidebarCreateNote(folderId: string | null = null): void { this.noteTree.toggleCreateNote(folderId); }
  createSidebarNote(): Promise<void> { return this.noteTree.createSidebarNote(); }

  async selectNoteFromSidebar(slug: string): Promise<void> {
    this.confirmDeleteNoteSlug.set('');
    this.rightPaneMode.set('note');
    if (this.activeNoteSlug() && this.activeNoteSlug() !== slug) {
      await this.notePaneRef()?.flushAutoSave();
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
    const seq = ++this.vizListLoadSeq;
    try {
      const res = await this.api.client.GET('/api/synthesis/viz');
      if (seq === this.vizListLoadSeq && res.data) {
        this.applyVisualizationsList(res.data as Record<string, unknown>[]);
      }
    } catch {
      // Transient reload error
    }
  }

  async openFigureFromSidebar(slug: string): Promise<void> {
    await this.notePaneRef()?.flushAutoSave();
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
    this.chatPanelRef()?.setDraft('/viz ');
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
      await this.notePaneRef()?.flushAutoSave();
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

    const draft: Record<string, unknown> = {
      id: DRAFT_CHAT_ID,
      _draft: true,
      kind: 'synth',
      title: stance === 'devil' ? `Devil’s advocate: ${noteTitle}` : `Spar: ${noteTitle}`,
      scope,
      project_id: pid,
      note_id: noteId,
      model: this.selectedModel() || '',
      thinking: this.selectedThinking() || '',
      messages: [],
    };
    this.stance.set(stance);
    if (prefill) this.pendingPrefill.set(prefill);
    this.rightPaneMode.set('note');
    this.activeNoteSlug.set(slug);
    this.stageView.set('split');
    this.missingChatId.set('');
    this.draftChat.set(draft);
    this.activeChatId.set(DRAFT_CHAT_ID);
    this.setInternalUrl('/synth', {
      stageView: 'split',
      noteSlug: slug,
      projectId: pid ?? '',
    }, false);
  }

  onNotePaneSaving(saving: boolean): void { this.notesCtrl.onNotePaneSaving(saving); }
  onNotePaneSaved(savedNote?: Record<string, unknown>): void { this.notesCtrl.onNotePaneSaved(savedNote); }
  onNotePaneCopyCreated(copy: Record<string, unknown>): void { this.notesCtrl.onNotePaneCopyCreated(copy); }

  async onNotePaneCreated(ev: { slug: string; title: string }): Promise<void> {
    this.notesCtrl.markSelfSaved(ev.slug);
    this.notesLoadError.set('');
    this.missingNoteSlug.set('');
    this.notesCtrl.upsertNote({ slug: ev.slug, title: ev.title, body_md: '' });
    this.activeNoteSlug.set(ev.slug);
    this.syncStageUrl(this.stageView());
    void this.loadAll();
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
    this.notesCtrl.markSelfDeleted(deletedSlug);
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
      this.notesCtrl.clearSelfDeleted(deletedSlug);
    }
    if (this.stageView() === 'note') {
      this.syncStageUrl('note');
    }
  }

  deleteNoteFromSidebar(slug: string): Promise<void> {
    return this.noteTree.deleteNoteFromSidebar(slug);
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
    await this.notePaneRef()?.flushAutoSave();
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
    await this.chatCtrl.patchActiveChat({ scope: serializeScope({ ...s, linked_refs: [...s.linked_refs, ref] }) });
    this.toast.show('Linked to current chat', 'success');
  }

  async startFollowupFromRef(ref: string, label: string): Promise<void> {
    if (this.creatingChat()) return;
    const pid = this.activeProjectId() || null;
    const projScope = (this.activeProject()?.['scope'] as Record<string, unknown> | undefined) ?? {};
    const draft: Record<string, unknown> = {
      id: DRAFT_CHAT_ID,
      _draft: true,
      kind: 'synth',
      title: `Follow-up: ${label.slice(0, 42)}`,
      project_id: pid,
      scope: { ...projScope, linked_refs: [ref] },
      note_id: null,
      model: this.selectedModel() || '',
      thinking: this.selectedThinking() || '',
      messages: [],
    };
    this.missingChatId.set('');
    this.draftChat.set(draft);
    this.activeChatId.set(DRAFT_CHAT_ID);
    if (this.stageView() === 'note') this.stageView.set('chat');
    this.syncStageUrl(this.stageView(), false);
    this.toast.show('Started follow-up chat with linked output', 'success');
  }

  openCreateNoteFromReply(text: string): void { this.notesCtrl.openCreateNoteFromReply(text); }
  submitCreateNoteFromReply(): Promise<void> { return this.notesCtrl.submitCreateNoteFromReply(); }
  findNote(ref: string): Record<string, unknown> | null { return this.notesCtrl.findNote(ref); }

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
    await this.notePaneRef()?.flushAutoSave();
    this.missingChatId.set('');
    this.draftChat.set(null);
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

  startRenameChat(ch: Record<string, unknown>, ev: Event): void { this.chatCtrl.startRenameChat(ch, ev); }
  cancelRenameChat(): void { this.chatCtrl.cancelRenameChat(); }
  submitRenameChat(chatId: string): Promise<void> { return this.chatCtrl.submitRenameChat(chatId); }

  async createBlankChat(): Promise<void> {
    if (this.creatingChat()) return;
    const pid = this.activeProjectId() || null;
    const proj = this.activeProject();
    const projScope = (proj?.['scope'] as Record<string, unknown> | undefined) ?? {};
    const draft: Record<string, unknown> = {
      id: DRAFT_CHAT_ID,
      _draft: true,
      kind: 'synth',
      title: proj ? `${String(proj['title'])} — Chat` : 'Synth session',
      project_id: pid,
      scope: proj ? { ...projScope } : {},
      note_id: null,
      model: this.selectedModel() || '',
      thinking: this.selectedThinking() || '',
      messages: [],
    };
    this.missingChatId.set('');
    this.draftChat.set(draft);
    this.activeChatId.set(DRAFT_CHAT_ID);
    const nextView: StageView = this.stageView() === 'split' ? 'split' : 'chat';
    this.stageView.set(nextView);
    this.syncStageUrl(nextView, false);
  }

  deleteChat(chatId: string): Promise<void> { return this.chatCtrl.deleteChat(chatId); }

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

  isPaperInScope(p: Record<string, unknown>): boolean { return this.chatCtrl.isPaperInScope(p); }
  toggleScopeCollection(name: string): Promise<void> { return this.chatCtrl.toggleScopeCollection(name); }
  removeScopeCollection(name: string): Promise<void> { return this.chatCtrl.removeScopeCollection(name); }
  toggleScopeSource(p: Record<string, unknown>): Promise<void> { return this.chatCtrl.toggleScopeSource(p); }
  removeScopeSource(ref: string): Promise<void> { return this.chatCtrl.removeScopeSource(ref); }
  toggleScopeCluster(slug: string): Promise<void> { return this.chatCtrl.toggleScopeCluster(slug); }
  removeScopeCluster(slug: string): Promise<void> { return this.chatCtrl.removeScopeCluster(slug); }
  toggleScopeCodebook(slug: string): Promise<void> { return this.chatCtrl.toggleScopeCodebook(slug); }
  removeScopeCodebook(slug: string): Promise<void> { return this.chatCtrl.removeScopeCodebook(slug); }
  toggleScopeStudy(name: string): Promise<void> { return this.chatCtrl.toggleScopeStudy(name); }
  removeScopeStudy(name: string): Promise<void> { return this.chatCtrl.removeScopeStudy(name); }
  toggleScopeReview(slug: string): Promise<void> { return this.chatCtrl.toggleScopeReview(slug); }
  clearScopeReview(): Promise<void> { return this.chatCtrl.clearScopeReview(); }
  clearAllPaperScope(): Promise<void> { return this.chatCtrl.clearAllScope(); }

  isNoteAttached(note: Record<string, unknown>): boolean { return this.chatCtrl.isNoteAttached(note); }
  toggleAttachedNote(note: Record<string, unknown>): Promise<void> { return this.chatCtrl.toggleAttachedNote(note); }
  detachPrimaryNote(): Promise<void> { return this.chatCtrl.detachPrimaryNote(); }
  detachExtraNote(id: string, slug: string): Promise<void> { return this.chatCtrl.detachExtraNote(id, slug); }

  // --- Chat Turns & Actions ---
  onModelChange(model: string): void { this.chatCtrl.onModelChange(model); }
  onThinkingChange(thinking: string): void { this.chatCtrl.onThinkingChange(thinking); }
  onLinkedRefsChange(refs: string[]): void { this.chatCtrl.onLinkedRefsChange(refs); }
  onProposeChange(val: boolean): void { this.allowPropose.set(val); }
  onSendTurn(ev: ChatSendEvent): Promise<void> { return this.chatCtrl.onSendTurn(ev); }
  onActiveChatUpdated(updated: Record<string, unknown>): void { this.chatCtrl.onActiveChatUpdated(updated); }
  onStopTurn(): Promise<void> { return this.chatCtrl.onStopTurn(); }
  onSendToNote(text: string): Promise<void> { return this.notesCtrl.onSendToNote(text); }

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
      this.synthStatement = '';
      this.synthGrade = '';
      this.synthGradeBasis = '';
      this.synthRqId = '';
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
    return formatWhen(iso);
  }
}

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
import { mergeChatMetadata } from '../../core/chat-scope';
import { CiteModalService } from '../../core/cite-modal.service';
import { formatWhen } from '../../core/date-format';
import { EventsService, watchEventsTables } from '../../core/events.service';
import {
  applyTreeSelectionClick,
  buildNoteTreeRows,
  canDropTreeBatchOnTarget,
  folderDescendantIds,
  NoteFolderNode,
  NoteTreeRow,
  resolveTreeDragBatch,
  type TreeDragBatch,
} from '../../core/note-tree';
import { buildReviewRqOptions, reconcileReviewRqSelection, saveSynthesizedFinding } from '../../core/synthesis';
import { ToastService } from '../../core/toast.service';
import { extractError, kindLabel, slugify, truncateText } from '../../core/ui-utils';
import { UnsavedNotesService } from '../../core/unsaved-notes.service';
import { type VizPanel, toPanels } from '../../core/viz-model';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { ChatPanelComponent, ChatSendEvent } from '../../shared/chat-panel.component';
import { HighlightColor } from './highlights-pane.component';
import { NoteDevilEvent, NotePaneComponent } from './note-pane.component';

export type SidebarMode = 'workspace' | 'highlights';
export type StageView = 'note' | 'split' | 'chat';
export const DRAFT_CHAT_ID = '__draft__';

export interface ScopeState {
  collections: string[];
  sources: string[];
  clusters: string[];
  codebooks: string[];
  studies: string[];
  review: string;
  note_ids: string[];
  linked_refs: string[];
}

export interface ActiveVizState {
  id: string;
  slug: string;
  title: string;
  kind: string;
  owner: string;
  panels: VizPanel[];
}

export function parseScope(raw: unknown): ScopeState {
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

export function serializeScope(s: ScopeState): Record<string, unknown> {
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
  renameFolderParentId = '';
  readonly confirmDeleteFolderId = signal('');
  readonly deletingFolderId = signal('');
  readonly draggingNoteRef = signal('');
  readonly draggingFolderId = signal('');
  readonly dragOverFolderId = signal('');
  readonly selectedTreeKeys = signal<Set<string>>(new Set());
  readonly treeSelectionAnchor = signal<string | null>(null);
  readonly draggingTreeKeys = signal<string[]>([]);
  readonly isTreeDragging = computed(
    () => this.draggingTreeKeys().length > 0 || Boolean(this.draggingNoteRef()) || Boolean(this.draggingFolderId()),
  );
  readonly draggingItemCount = computed(() => {
    if (!this.isTreeDragging()) return 0;
    const batch = this.resolveActiveDragBatch();
    return batch.folderIds.length + batch.noteSlugs.length;
  });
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
  private readonly selfDeletedNoteSlugs = new Set<string>();
  private readonly chatPatchChains = new Map<string, Promise<void>>();
  private readonly chatPatchSeq = new Map<string, number>();
  private lastSelfNoteSaveAt = 0;
  private notesLoadSeq = 0;
  private noteSavingActive = false;
  private pendingNotesReload = false;
  private chatsLoadSeq = 0;
  private projectDetailSeq = 0;
  private readonly subs: Subscription[] = [];

  readonly draftChat = signal<Record<string, unknown> | null>(null);

  readonly activeChat = computed<Record<string, unknown> | null>(() => {
    const id = this.activeChatId();
    if (!id) return null;
    if (id === DRAFT_CHAT_ID) return this.draftChat();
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

  private handleTableRefresh(tables: string[] | null): void {
    const mode = untracked(() => this.sidebarMode());
    if (tables && tables.length > 0) {
      if (tables.every((t) => t === 'notes' || t === 'note_versions' || t === 'note_folders')) {
        if (tables.every((t) => t !== 'note_folders') && Date.now() - this.lastSelfNoteSaveAt < 1500) return;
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
    if (!freshRouteId && curId === DRAFT_CHAT_ID && this.draftChat()) {
      return;
    }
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
      const res = await this.api.client.PATCH('/api/note-folders/{ref}', {
        params: { path: { ref: folderId } },
        body: { name },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not rename folder'), 'error');
        return;
      }
      this.cancelRenameFolder();
      await this.reloadNotesOnly();
    } catch {
      this.toast.show('Could not rename folder', 'error');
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

  private activeNoteRowKey(): string | null {
    const slug = this.activeNoteSlug();
    if (!slug) return null;
    const row = this.noteTreeRows().find((r) => r.kind === 'note' && String(r.note['slug'] ?? '') === slug);
    return row ? row.key : null;
  }

  isTreeRowSelected(key: string): boolean {
    return this.selectedTreeKeys().has(key);
  }

  onFolderRowClick(ev: MouseEvent, row: Extract<NoteTreeRow, { kind: 'folder' }>): void {
    const next = applyTreeSelectionClick(this.noteTreeRows(), row.key, {
      shiftKey: ev.shiftKey,
      ctrlKey: ev.ctrlKey,
      metaKey: ev.metaKey,
      selected: this.selectedTreeKeys(),
      anchor: this.treeSelectionAnchor(),
      activeNoteKey: this.activeNoteRowKey(),
    });
    this.selectedTreeKeys.set(next.selected);
    this.treeSelectionAnchor.set(next.anchor);
    if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
      ev.preventDefault();
      return;
    }
    this.toggleFolderCollapse(row.folder.id);
  }

  async onNoteRowClick(ev: MouseEvent, row: Extract<NoteTreeRow, { kind: 'note' }>): Promise<void> {
    const next = applyTreeSelectionClick(this.noteTreeRows(), row.key, {
      shiftKey: ev.shiftKey,
      ctrlKey: ev.ctrlKey,
      metaKey: ev.metaKey,
      selected: this.selectedTreeKeys(),
      anchor: this.treeSelectionAnchor(),
      activeNoteKey: this.activeNoteRowKey(),
    });
    this.selectedTreeKeys.set(next.selected);
    this.treeSelectionAnchor.set(next.anchor);
    if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
      ev.preventDefault();
      return;
    }
    await this.selectNoteFromSidebar(String(row.note['slug']));
  }

  private resolveActiveDragBatch(): TreeDragBatch {
    const dragKeys = this.draggingTreeKeys();
    if (dragKeys.length > 0) {
      return resolveTreeDragBatch(dragKeys[0], new Set(dragKeys), this.noteTreeRows(), this.noteFolders());
    }
    const noteSlug = this.draggingNoteRef();
    const folderId = this.draggingFolderId();
    return {
      folderIds: folderId ? [folderId] : [],
      noteSlugs: noteSlug ? [noteSlug] : [],
    };
  }

  onNoteDragStart(ev: DragEvent, slug: string, rowKey?: string): void {
    const key =
      rowKey ||
      this.noteTreeRows().find((r) => r.kind === 'note' && String(r.note['slug'] ?? '') === slug)?.key ||
      `note:${slug}`;
    const sel = this.selectedTreeKeys();
    const keys = sel.has(key) && sel.size > 1 ? Array.from(sel) : [key];
    this.draggingTreeKeys.set(keys);
    this.draggingFolderId.set('');
    this.draggingNoteRef.set(keys.length === 1 ? slug : '');
    ev.dataTransfer?.setData('text/plain', keys.join(','));
    if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
  }

  onFolderDragStart(ev: DragEvent, folderId: string, rowKey?: string): void {
    const key = rowKey || `folder:${folderId}`;
    const sel = this.selectedTreeKeys();
    const keys = sel.has(key) && sel.size > 1 ? Array.from(sel) : [key];
    this.draggingTreeKeys.set(keys);
    this.draggingNoteRef.set('');
    this.draggingFolderId.set(keys.length === 1 ? folderId : '');
    ev.dataTransfer?.setData('text/plain', keys.join(','));
    if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
  }

  onFolderDragOver(ev: DragEvent, targetKey: string): void {
    if (!this.isTreeDragging()) return;
    const batch = this.resolveActiveDragBatch();
    const targetFolderId = targetKey === '__root__' ? null : targetKey;
    if (!canDropTreeBatchOnTarget(batch, targetFolderId, this.noteFolders())) return;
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
    this.draggingTreeKeys.set([]);
    this.draggingNoteRef.set('');
    this.draggingFolderId.set('');
    this.dragOverFolderId.set('');
  }

  async onDropToFolder(ev: DragEvent, targetFolderId: string | null): Promise<void> {
    ev.preventDefault();
    const batch = this.resolveActiveDragBatch();
    this.clearNoteDrag();
    if (!canDropTreeBatchOnTarget(batch, targetFolderId, this.noteFolders())) return;

    const total = batch.folderIds.length + batch.noteSlugs.length;
    if (total === 0) return;

    let moved = 0;
    let firstErr = '';
    const failedKeys = new Set<string>();
    const rowKeyForNote = (slug: string): string =>
      this.noteTreeRows().find((r) => r.kind === 'note' && String(r.note['slug'] ?? '') === slug)?.key ?? `note:${slug}`;
    for (const fid of batch.folderIds) {
      try {
        const res = await this.api.client.PATCH('/api/note-folders/{ref}', {
          params: { path: { ref: fid } },
          body: targetFolderId ? { parent_id: targetFolderId } : { clear_parent: true },
        });
        if (res.error) {
          failedKeys.add(`folder:${fid}`);
          if (!firstErr) firstErr = extractError(res.error, 'Could not move folder');
        } else {
          moved += 1;
        }
      } catch (err) {
        failedKeys.add(`folder:${fid}`);
        if (!firstErr) firstErr = extractError(err, 'Could not move folder');
      }
    }
    for (const slug of batch.noteSlugs) {
      try {
        const res = await this.api.client.PATCH('/api/notes/{ref}', {
          params: { path: { ref: slug } },
          body: targetFolderId ? { folder_id: targetFolderId } : { clear_folder: true },
        });
        if (res.error) {
          failedKeys.add(rowKeyForNote(slug));
          if (!firstErr) firstErr = extractError(res.error, 'Could not move note');
        } else {
          moved += 1;
        }
      } catch (err) {
        failedKeys.add(rowKeyForNote(slug));
        if (!firstErr) firstErr = extractError(err, 'Could not move note');
      }
    }

    if (moved > 0) {
      if (targetFolderId) {
        this.collapsedFolderIds.update((prev) => {
          const next = new Set(prev);
          next.delete(targetFolderId);
          return next;
        });
      }
      if (total > 1) {
        this.selectedTreeKeys.set(failedKeys);
      }
      await this.reloadNotesOnly();
    }

    if (firstErr && moved === 0) {
      this.toast.show(firstErr, 'error');
    } else if (firstErr) {
      this.toast.show(`Moved ${moved} of ${total} items (${firstErr})`, 'error');
    } else if (total > 1) {
      this.toast.show(targetFolderId ? `Moved ${moved} items to folder` : `Moved ${moved} items to root`, 'success');
    } else if (batch.folderIds.length === 1) {
      this.toast.show(targetFolderId ? 'Moved folder' : 'Moved folder to root', 'success');
    } else {
      this.toast.show(targetFolderId ? 'Moved note to folder' : 'Moved note to root', 'success');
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
    await this.notePaneRef()?.flushAutoSave();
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
    try {
      const res = await this.api.client.GET('/api/synthesis/viz');
      if (res.data) this.applyVisualizationsList(res.data as Record<string, unknown>[]);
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

  onNotePaneSaving(saving: boolean): void {
    if (saving) {
      ++this.notesLoadSeq;
      this.lastSelfNoteSaveAt = Date.now();
    }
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
    if (this.activeNoteSlug() === clean && this.notePaneRef()) {
      this.deletingNoteSlug.set(clean);
      try {
        await this.notePaneRef()!.deleteActiveNote();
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
    await this.patchActiveChat({ scope: serializeScope({ ...s, linked_refs: [...s.linked_refs, ref] }) });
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
    await this.notePaneRef()?.flushAutoSave();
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
      await this.notePaneRef()?.reloadFromServer(finalSlug);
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
    const initialChatId = this.activeChatId();
    if (!initialChatId || this.sendingChatIds().has(initialChatId)) return;
    const allSlugs = this.allAttachedNoteSlugs();
    const primarySlug = this.primaryNoteSlug();

    const wasDraft = initialChatId === DRAFT_CHAT_ID;
    const draftSnap = wasDraft ? this.draftChat() : null;
    if (wasDraft && !draftSnap) return;

    // Lock immediately before any await (flushAutoSave / POST /api/chats) to prevent double-submit races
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
        if (this.activeChatId() !== DRAFT_CHAT_ID || this.draftChat() !== draftSnap) {
          return;
        }
        const draftTitle = String(draftSnap['title'] ?? '');
        const title = this.isDefaultChatTitle(draftTitle)
          ? this.deriveChatTitleFromMessage(ev.content)
          : draftTitle;
        const draftScope = (draftSnap['scope'] as Record<string, unknown> | undefined) ?? {};
        const draftPid = draftSnap['project_id'] ? String(draftSnap['project_id']) : null;
        const draftNoteId = draftSnap['note_id'] ? String(draftSnap['note_id']) : null;
        const resCreate = await this.api.client.POST('/api/chats', {
          body: {
            kind: 'synth',
            title,
            scope: draftScope,
            ...(draftPid ? { project_id: draftPid } : {}),
            ...(draftNoteId ? { note_id: draftNoteId } : {}),
            model: ev.model || String(draftSnap['model'] ?? '') || '',
            thinking: ev.thinking || String(draftSnap['thinking'] ?? '') || '',
          },
        });
        if (resCreate.error || !resCreate.data) {
          const errMsg = extractError(resCreate.error, 'Could not create Synth chat');
          this.ws.setChatError(DRAFT_CHAT_ID, errMsg);
          this.toast.show(errMsg, 'error');
          return;
        }
        const created = resCreate.data as Record<string, unknown>;
        const newId = String(created['id'] ?? '').trim();
        if (!newId) return;
        // If the user switched away from this draft while creation was in flight, delete the empty chat and abort
        if (this.activeChatId() !== DRAFT_CHAT_ID || this.draftChat() !== draftSnap) {
          void this.api.client.DELETE('/api/chats/{chat_id}', { params: { path: { chat_id: newId } } });
          return;
        }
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
        this.syncStageUrl(this.stageView());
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
          propose: ev.propose,
          note_slug: primarySlug || null,
          note_slugs: allSlugs.length > 0 ? allSlugs : null,
          linked_refs: ev.linkedRefs.length > 0 ? ev.linkedRefs : null,
        },
      });
      if (res.error) {
        let errorKey = chatId;
        if (createdOnServer && draftSnap) {
          void this.api.client.DELETE('/api/chats/{chat_id}', { params: { path: { chat_id: chatId } } });
          this.chats.update((list) => list.filter((c) => String(c['id']) !== chatId));
          if (this.activeChatId() === chatId) {
            this.draftChat.set(draftSnap);
            this.activeChatId.set(DRAFT_CHAT_ID);
            this.syncStageUrl(this.stageView());
            errorKey = DRAFT_CHAT_ID;
          }
        } else if (prevChat) {
          this.chats.update((list) => list.map((c) => (String(c['id']) === chatId ? prevChat! : c)));
        }
        if (this.ws.queuedChatMessages(errorKey).length > 0) this.ws.setChatQueuePaused(errorKey, true);
        const errMsg = extractError(res.error, 'Synth turn failed');
        this.ws.setChatError(errorKey, errMsg);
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
      // On network drop mid-turn, backend may have already persisted the user message; keep chat and show error on live ID
      if (prevChat && !createdOnServer) {
        this.chats.update((list) => list.map((c) => (String(c['id']) === chatId ? prevChat! : c)));
      }
      const errKey = this.activeChatId() || chatId;
      if (this.ws.queuedChatMessages(errKey).length > 0) this.ws.setChatQueuePaused(errKey, true);
      this.ws.setChatError(errKey, 'Synth turn failed — network error');
      this.toast.show('Synth turn failed — network error', 'error');
    } finally {
      if (chatId && chatId !== DRAFT_CHAT_ID) this.ws.markChatInactive(chatId);
      releaseSending(lockedId);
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
    await this.notePaneRef()?.flushAutoSave();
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
    await this.notePaneRef()?.reloadFromServer(noteSlug);
    queueMicrotask(() => void this.notePaneRef()?.reloadFromServer(noteSlug));
    this.toast.show(`Appended to "${noteTitle}"`, 'success');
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

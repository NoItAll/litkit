import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { ApiService, UploadError } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { ClaimSubmissionService } from '../../core/claim-submission.service';
import {
  findRunningCollectionJob,
  startSuggestCollectionsJob,
  stopCollectionJob,
} from '../../core/collection-filter';
import { DocChatController, toDocChatTarget } from '../../core/doc-chat';
import { EventsService, watchEventsJobEvents, watchEventsTables } from '../../core/events.service';
import {
  DEFAULT_EXTRACT_ONLY,
  SOURCE_EXTRACT_ENTRIES,
  buildClaimKindOptions,
  claimActionLabelForKind,
  claimHintForKind,
  claimPlaceholderForKind,
  extractAnnotationLocator,
  isLabeledPassageKind as isLabeledPassageKindUtil,
} from '../../core/extraction-types';
import {
  describePageNumbering,
  formatPageRef,
  offsetToAnchorPair,
  sourcePdfPageLabels,
  validateSourceMetaDraft,
} from '../../core/page-labels';
import {
  computeSourceFacets,
  countActiveSourceFilters,
  filterSourcesByCriteria,
} from '../../core/source-filter';
import { ToastService } from '../../core/toast.service';
import {
  PROFILE_FIELD_OPTIONS,
  asStringList,
  extractError,
  kindLabel,
  readSplitPct,
  runMutation,
  shortModelName,
  truncateText,
} from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import {
  buildAnnotationJumpTarget,
  hasAnnotationComment,
} from '../../shared/annotations-overview.component';
import {
  CodedLinePill,
  SourceJumpTarget,
  SourceSelectionEvent,
} from '../../shared/source-viewer.component';
import {
  ClaimDraft,
  ClaimDraftQuote,
  ClaimKind,
  CodeDraft,
  CodingMode,
  DrawerKind,
  InboxDraft,
  LAST_CB_STORAGE_KEY,
  LAST_CODE_STORAGE_PREFIX,
  PAPER_SPLIT_DEFAULT_PCT,
  PAPER_SPLIT_STORAGE_KEY,
  PASSAGE_GROUPS,
  READER_PANEL_TABLES,
  SourceKind,
  ReaderTab,
  UploadSummary,
  buildSourceClaimsSubtabs,
  computeFixedPopoverPos,
  quoteToDraftFields,
  resolveUploadCollections,
  sourceAuthors,
  sourceCollections,
  sourceFigures,
  sourceMetaLine,
  sourceShortSub,
} from './papers-helpers';

export interface PapersHostHooks {
  loadLibrary?: (includeInbox?: boolean) => Promise<void>;
  refreshReaderPanels?: (sourceId: string) => Promise<void>;
  loadReaderSource?: (src: Record<string, unknown>) => Promise<void>;
  focusAddColName?: () => void;
  focusCodeFilter?: () => void;
}

@Injectable()
export class PapersStore {
  readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  readonly toast = inject(ToastService);
  readonly ws = inject(WorkspaceStateService);
  readonly citeModal = inject(CiteModalService);
  readonly check = inject(CheckService);
  private readonly claimSubmit = inject(ClaimSubmissionService, { optional: true }) ?? new ClaimSubmissionService();

  readonly splitStorageKey = PAPER_SPLIT_STORAGE_KEY;
  readonly splitDefaultPct = PAPER_SPLIT_DEFAULT_PCT;
  readonly picotsFields = PROFILE_FIELD_OPTIONS;
  readonly kindLabel = kindLabel;

  private hostHooks: PapersHostHooks | null = null;
  bindHost(hooks: PapersHostHooks): void {
    this.hostHooks = hooks;
  }

  private readonly paramMap = toSignal(this.route.paramMap);
  private readonly queryParamMap = toSignal(this.route.queryParamMap);
  readonly activeSlug = computed(() => this.paramMap()?.get('slug') ?? '');

  // Library state
  readonly sources = signal<Record<string, unknown>[]>([]);
  readonly loadingSources = signal(true);
  readonly libraryError = signal('');
  readonly inbox = signal<Record<string, unknown>[]>([]);
  readonly allCollections = signal<Record<string, unknown>[]>([]);
  readonly allStudies = signal<Record<string, unknown>[]>([]);
  readonly codebooks = signal<Record<string, unknown>[]>([]);
  readonly dragOver = signal(false);
  readonly uploading = signal(false);
  readonly uploadStatus = signal('');
  readonly uploadKind = signal<SourceKind>('paper');
  readonly stageToInbox = signal(false);
  private userToggledStage = false;
  readonly duplicateNotice = signal<{ title: string; slug: string } | null>(null);
  readonly uploadSummary = signal<UploadSummary | null>(null);
  readonly autoNamingActive = signal(false);
  private autoNamingJobId = '';
  private readonly completedJobIds = new Set<string>();

  readonly inboxBusy = signal(false);
  readonly inboxRowBusy = signal('');
  readonly expandedInboxId = signal('');
  private readonly inboxDrafts = signal<Record<string, InboxDraft>>({});

  readonly searchQuery = signal('');
  readonly kindFilter = signal<'all' | SourceKind>('all');
  readonly activeCollections = signal<Set<string>>(new Set());
  readonly colMatchMode = signal<'any' | 'all'>('any');
  readonly searchMode = signal<'filter' | 'fulltext'>('filter');
  readonly fullTextLoading = signal(false);
  readonly fullTextContext = signal(true);
  private userToggledFullTextContext = false;
  private fullTextReqSeq = 0;
  readonly fullTextRan = signal(false);
  readonly fullTextQuery = signal('');
  readonly fullTextMode = signal('');
  readonly fullTextHitCount = signal(0);
  readonly fullTextCapped = signal(false);
  readonly fullTextHitsBySource = signal<Record<string, Record<string, unknown>[]>>({});
  readonly fullTextOrder = signal<string[]>([]);
  readonly filtersOpen = signal(false);
  readonly sortBy = signal<'title' | 'year_desc' | 'year_asc' | 'recent'>('title');
  readonly activeVenues = signal<Set<string>>(new Set());
  readonly yearMin = signal('');
  readonly yearMax = signal('');
  readonly authorFilter = signal('');
  readonly typeFilter = signal('');
  readonly metadataOwnerFilter = signal<'all' | 'human' | 'agent'>('all');
  readonly unassignedOnly = signal(false);

  readonly claimFocusTick = signal(0);
  readonly chatFocusTick = signal(0);
  readonly newAimFocusTick = signal(0);
  readonly standardizingVenues = signal(false);
  readonly startingBulkSuggest = signal(false);
  readonly localBulkSuggestJobId = signal('');
  readonly bulkMatchProgress = signal<{ current: number; total: number } | null>(null);
  readonly activeBulkSuggestJob = computed(() => findRunningCollectionJob(this.ws.runningJobs?.() ?? [], 'suggest_collections'));
  readonly bulkSuggestingCols = computed(
    () => this.startingBulkSuggest() || this.activeBulkSuggestJob() !== null || Boolean(this.localBulkSuggestJobId()),
  );
  private destroyed = false;
  readonly autoNameInspectMore = signal(false);
  readonly addColOpen = signal(false);
  readonly addColPos = signal<{ top: number; left: number } | null>(null);
  readonly addColError = signal('');
  readonly bulkColOpen = signal(false);
  readonly bulkColPos = signal<{ top: number; left: number } | null>(null);
  readonly bulkColFilter = signal('');
  readonly selectedIds = signal<Set<string>>(new Set());
  readonly rowMenuId = signal('');
  readonly rowMenuPos = signal<{ top: number; right: number } | null>(null);
  readonly autoNamingId = signal('');

  uploadCollectionsText = '';
  uploadStudyText = '';
  newColName = '';
  newColDesc = '';

  // Reader state
  readonly selectedDetail = signal<Record<string, unknown> | null>(null);
  readonly page = signal(1);
  readonly viewerJump = signal<SourceJumpTarget | null>(null);
  readonly viewerRefreshTick = signal(0);

  readonly claimDraft = signal<ClaimDraft | null>(null);
  readonly claimDiscardConfirm = signal(false);
  readonly savingClaimDraft = signal(false);
  readonly addingCustomType = signal(false);
  readonly savingCustomType = signal(false);
  readonly customTypeErr = signal('');
  newCustomTypeName = '';
  newCustomTypeDesc = '';
  readonly addingAim = signal(false);
  newAimText = '';
  readonly savingAim = signal(false);

  readonly codeDraft = signal<CodeDraft | null>(null);
  readonly codeFilter = signal('');
  readonly savingCodeDraft = signal(false);
  readonly draftCodebookDetail = signal<Record<string, unknown> | null>(null);
  readonly sourceCodes = signal<Record<string, unknown>[]>([]);
  readonly confirmUnassignCodeKey = signal('');
  readonly readerPanelError = signal('');
  readonly readerAiCodebook = signal('');
  readonly readerAiMode = signal<CodingMode>('style-guided');
  readonly readerAiModel = signal('');

  readonly panelOpen = signal(true);
  readonly leftPanePct = signal<number>(readSplitPct(PAPER_SPLIT_STORAGE_KEY, PAPER_SPLIT_DEFAULT_PCT));
  readonly splitDragging = signal(false);
  readonly readerTab = signal<ReaderTab>('chat');
  readonly claimsSubtab = signal<string>('all');
  readonly describingFigures = signal(false);
  readonly describingFigId = signal('');
  readonly drawer = signal<DrawerKind>(null);
  readonly extractOpen = signal(false);
  readonly extractFor = signal(false);
  readonly questions = signal<Record<string, unknown>[]>([]);
  extractRq = '';
  extractNewRq = '';
  readonly moreMenuOpen = signal(false);

  readonly extractOnly = signal<Set<string>>(new Set(DEFAULT_EXTRACT_ONLY));
  private userToggledExtract = false;
  readonly extractMode = signal<'search' | 'full'>('full');
  readonly extractModel = signal('');
  readonly extractAddingCustomType = signal(false);
  readonly extractSavingCustomType = signal(false);
  readonly extractCustomTypeErr = signal('');
  extractNewCustomTypeName = '';
  extractNewCustomTypeDesc = '';

  readonly annotations = signal<Record<string, unknown>[]>([]);
  readonly sourceClaims = signal<Record<string, unknown>[]>([]);
  readonly sourceQuotes = signal<Record<string, unknown>[]>([]);
  readonly sourceMethods = signal<Record<string, unknown>[]>([]);
  readonly sourceVisualizations = signal<Record<string, unknown>[]>([]);
  readonly editingStudy = signal('');
  studyDraft: Record<string, string> = {};

  // Management drawers
  metaTitle = '';
  metaAuthors = '';
  metaYear = '';
  metaVenue = '';
  metaDoi = '';
  metaSlug = '';
  metaPageOffsetActive = false;
  metaPdfAnchor = 1;
  metaRefAnchor = 1;
  readonly metaError = signal('');
  readonly savingMeta = signal(false);
  readonly editColSelection = signal<Set<string>>(new Set());
  readonly suggestedCols = signal<Record<string, unknown>[]>([]);
  readonly suggestingCols = signal(false);
  readonly savingCols = signal(false);
  readonly deletePlan = signal<Record<string, unknown> | null>(null);
  readonly deletePlanError = signal('');
  readonly deleteCheckedIds = signal<Set<string>>(new Set());
  readonly deleteModalSources = signal<Record<string, unknown>[]>([]);
  readonly deleteModalPlans = signal<Record<string, Record<string, unknown>>>({});
  readonly deleteModalLoading = signal(false);
  readonly deleteModalError = signal('');
  readonly deleteModalCheckedIds = signal<Set<string>>(new Set());
  readonly deleting = signal(false);

  // Inline editors
  readonly editingProfileField = signal('');
  editingProfileVal = '';
  readonly rejectingProfileField = signal('');
  rejectProfileReason = '';
  readonly rejectingClaimId = signal('');
  readonly rejectingAimId = signal('');
  rejectAimReason = '';
  readonly rejectingCoverage = signal('');
  rejectCoverageReason = '';
  rejectClaimReason = '';

  // Internal lifecycle fields (exposed for host/test introspection)
  pendingDrawer: DrawerKind = null;
  loadedSourceId = '';
  inboxLoadedOnce = false;
  readerPanelSeq = 0;
  private lastAppliedQueryPageKey = '';
  private jumpSeq = 0;
  private draftCodebookSeq = 0;
  private deleteModalSeq = 0;
  private deletePlanSeq = 0;
  private librarySeq = 0;
  private inboxSeq = 0;
  private savedLibraryScrollTop = 0;
  private hadActiveSlug = false;

  readonly docChat = new DocChatController({
    mode: 'reader',
    titlePrefix: 'Reader:',
    api: this.api,
    toast: this.toast,
    ws: this.ws,
    getContextKey: () => this.loadedSourceId,
    getTargetSource: () => toDocChatTarget(this.selected()),
    getReaderContext: (overrideTarget) => {
      const target = overrideTarget ?? this.selected();
      return { page: Number(target?.['pages'] ?? 0) > 0 ? this.page() : null, section: '' };
    },
    quoteSelectionInContent: true,
    linkedRefsWhenLibraryOff: 'viz-only',
    contextPagesMode: 'flat',
    turnErrorFallback: 'Chat turn failed',
    onHistoryToggle: () => {
      this.closeExtractMenu();
      this.moreMenuOpen.set(false);
    },
    onClearQueryChat: () => {
      if (this.queryParamMap()?.has('chat')) {
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: { chat: null },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });
      }
    },
    getQueryChat: (target) => {
      const rawId = (this.queryParamMap()?.get('chat') ?? '').trim();
      if (!rawId) return null;
      return { rawId, key: `${target.slug || target.id}:${rawId}` };
    },
  });

  readonly selected = computed<Record<string, unknown> | null>(() => {
    const slug = this.activeSlug();
    if (!slug) return null;
    const det = this.selectedDetail();
    if (det && (String(det['slug']) === slug || String(det['id']) === slug)) return det;
    return this.sources().find((s) => String(s['slug']) === slug || String(s['id']) === slug) ?? null;
  });

  private readonly facets = computed(() => computeSourceFacets(this.sources()));
  readonly venueFacets = computed(() => this.facets().venues);
  readonly allAuthors = computed(() => this.facets().authors);
  readonly allPaperTypes = computed(() => this.facets().paperTypes);

  readonly selectableSourceQuotes = computed(() =>
    this.sourceQuotes().filter((q) => String(q['check_state'] ?? '') !== 'rejected'),
  );

  readonly sourceTypeSelectValue = computed<string>(() => {
    const t = this.typeFilter().trim();
    if (t) return `type:${t}`;
    const k = this.kindFilter();
    if (k !== 'all') return `kind:${k}`;
    return '';
  });

  readonly activeFilterCount = computed(() =>
    countActiveSourceFilters({
      kind: this.kindFilter(),
      venues: this.activeVenues(),
      yearMin: this.yearMin(),
      yearMax: this.yearMax(),
      author: this.authorFilter(),
      paperType: this.typeFilter(),
      owner: this.metadataOwnerFilter(),
      unassignedOnly: this.unassignedOnly(),
    }),
  );

  readonly hasAnyFilter = computed(() =>
    Boolean(
      this.searchQuery().trim() ||
      this.fullTextRan() ||
      this.kindFilter() !== 'all' ||
      this.activeCollections().size > 0 ||
      this.activeFilterCount() > 0,
    ),
  );

  readonly filteredBulkCollections = computed(() => {
    const q = this.bulkColFilter().trim().toLowerCase();
    const list = this.allCollections();
    if (!q) return list;
    return list.filter((c) => String(c['path'] || c['name'] || '').toLowerCase().includes(q));
  });

  readonly filteredSources = computed(() => {
    const sMode = this.searchMode();
    const ftRan = this.fullTextRan();
    const ftOrder = this.fullTextOrder();
    const base = filterSourcesByCriteria(this.sources(), this.allCollections(), {
      kind: this.kindFilter(),
      collections: this.activeCollections(),
      collectionMatchMode: this.colMatchMode(),
      venues: this.activeVenues(),
      yearMin: this.yearMin(),
      yearMax: this.yearMax(),
      author: this.authorFilter(),
      paperType: this.typeFilter(),
      owner: this.metadataOwnerFilter(),
      unassignedOnly: this.unassignedOnly(),
      query: sMode === 'fulltext' ? '' : this.searchQuery(),
    });

    if (sMode === 'fulltext' && ftRan) {
      const ftSet = new Set(ftOrder);
      const rank = new Map(ftOrder.map((id, idx) => [id, idx]));
      return base
        .filter((src) => ftSet.has(String(src['id'])))
        .sort((a, b) => (rank.get(String(a['id'])) ?? 9999) - (rank.get(String(b['id'])) ?? 9999));
    }

    const sort = this.sortBy();
    return [...base].sort((a, b) => {
      if (sort === 'year_desc') return Number(b['year'] ?? 0) - Number(a['year'] ?? 0) || String(a['title'] ?? '').localeCompare(String(b['title'] ?? ''));
      if (sort === 'year_asc') return Number(a['year'] ?? 9999) - Number(b['year'] ?? 9999) || String(a['title'] ?? '').localeCompare(String(b['title'] ?? ''));
      if (sort === 'recent') return String(b['updated_at'] ?? '').localeCompare(String(a['updated_at'] ?? ''));
      return String(a['title'] ?? '').localeCompare(String(b['title'] ?? ''));
    });
  });

  readonly visibleSelectedIds = computed<string[]>(() => {
    const sel = this.selectedIds();
    if (sel.size === 0) return [];
    return this.filteredSources().map((s) => String(s['id'])).filter((id) => sel.has(id));
  });

  readonly hiddenSelectedCount = computed<number>(() =>
    Math.max(0, this.selectedIds().size - this.visibleSelectedIds().length),
  );

  readonly allVisibleSelected = computed(() => {
    const vis = this.filteredSources();
    if (vis.length === 0) return false;
    const sel = this.selectedIds();
    return vis.every((s) => sel.has(String(s['id'])));
  });

  readonly passageGroups = computed(() => {
    const groups = new Map<string, Record<string, unknown>[]>(PASSAGE_GROUPS.map((g) => [g.label, []]));
    for (const q of this.sourceQuotes()) {
      const tag = String(q['label'] ?? '').trim();
      if (!tag || q['check_state'] === 'rejected' || ['finding', 'cited', 'question'].includes(tag)) continue;
      const label = PASSAGE_GROUPS.find((g) => g.match === tag.split('/')[0])?.label ?? tag;
      groups.set(label, [...(groups.get(label) ?? []), q]);
    }
    return [...groups].filter(([, quotes]) => quotes.length > 0).map(([label, quotes]) => ({ label, quotes }));
  });

  readonly deleteModalItems = computed(() => {
    const plans = this.deleteModalPlans();
    const byId = new Map<string, {
      itemId: string;
      sourceSlugs: string[];
      kind: string;
      statement: string;
      owner: string;
      preTicked: boolean;
      rawOtherSourcesCount: number;
    }>();
    for (const src of this.deleteModalSources()) {
      const sid = String(src['id']);
      const dp = plans[sid];
      if (!dp) continue;
      const slug = String(dp['slug'] ?? src['slug'] ?? '');
      for (const it of this.deleteDirectItems(dp)) {
        const itemId = String(it['id']);
        const existing = byId.get(itemId);
        if (existing) {
          if (slug && !existing.sourceSlugs.includes(slug)) existing.sourceSlugs.push(slug);
          existing.preTicked = existing.preTicked || Boolean(it['pre_ticked']);
        } else {
          byId.set(itemId, {
            itemId,
            sourceSlugs: slug ? [slug] : [],
            kind: String(it['kind'] ?? ''),
            statement: String(it['statement'] ?? ''),
            owner: String(it['owner'] ?? 'agent'),
            preTicked: Boolean(it['pre_ticked']),
            rawOtherSourcesCount: Number(it['other_sources_count'] ?? 0),
          });
        }
      }
    }
    return Array.from(byId.values()).map((e) => ({
      itemId: e.itemId,
      sourceSlugs: e.sourceSlugs,
      kind: e.kind,
      statement: e.statement,
      owner: e.owner,
      preTicked: e.preTicked,
      otherSourcesCount: Math.max(0, e.rawOtherSourcesCount - Math.max(0, e.sourceSlugs.length - 1)),
    }));
  });

  readonly deleteModalStats = computed(() => {
    const plans = this.deleteModalPlans();
    let quotes = 0;
    let annotations = 0;
    let chats = 0;
    let codings = 0;
    for (const src of this.deleteModalSources()) {
      const dp = plans[String(src['id'])];
      if (!dp) continue;
      quotes += Number(dp['quotes_count'] ?? 0);
      annotations += Number(dp['annotations_count'] ?? 0);
      chats += Number(dp['chats_count'] ?? 0);
      codings += Number(dp['code_assignments_count'] ?? 0);
    }
    const humanItems = this.deleteModalItems().filter((e) => e.owner === 'human').length;
    return { quotes, annotations, chats, codings, humanItems };
  });

  readonly commentedAnnotationsCount = computed(() =>
    this.annotations().reduce((n, a) => n + (hasAnnotationComment(a) ? 1 : 0), 0),
  );

  readonly activeSourceCodes = computed(() =>
    this.sourceCodes().filter((ca) => String(ca['check_state'] ?? 'unchecked') !== 'rejected'),
  );

  readonly viewerCodedLines = computed<Record<number, CodedLinePill[]>>(() => {
    const map: Record<number, CodedLinePill[]> = {};
    for (const ca of this.activeSourceCodes()) {
      const lines = ca['lines'] as number[] | null | undefined;
      if (!Array.isArray(lines) || lines.length === 0) continue;
      const start = Number(lines[0]);
      if (!Number.isFinite(start) || start < 1) continue;
      const pill: CodedLinePill = {
        code_id: String(ca['code_id']),
        codebook_slug: String(ca['codebook_slug'] ?? ''),
        path: String(ca['path'] ?? ca['code_name'] ?? ''),
        owner: String(ca['owner'] ?? 'agent'),
        check_state: String(ca['check_state'] ?? 'unchecked'),
      };
      (map[start] ??= []).push(pill);
    }
    return map;
  });

  readonly draftLeafCodes = computed(() => {
    const det = this.draftCodebookDetail();
    const nodes = (det?.['nodes'] as Record<string, unknown>[] | undefined) ?? [];
    return nodes.filter((n) => Boolean(n['is_leaf']) && String(n['check_state'] ?? '') !== 'rejected');
  });

  readonly filteredDraftLeafCodes = computed(() => {
    const list = this.draftLeafCodes();
    const tokens = this.codeFilter().trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return list;
    return list.filter((n) => {
      const hay = `${String(n['path'] ?? '')} ${String(n['name'] ?? '')} ${String(n['definition'] ?? '')}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  });

  readonly selectedDraftLeafDef = computed(() => {
    const id = this.codeDraft()?.codeId;
    if (!id) return '';
    const hit = this.draftLeafCodes().find((n) => String(n['id']) === id);
    return hit ? String(hit['definition'] ?? '') : '';
  });

  readonly chatContextChips = computed(() => [] as string[]);

  readonly extractChanged = computed(() => {
    const valid = this.validExtractKeys();
    const now = new Set([...this.extractOnly()].filter((k) => valid.has(k)));
    const saved = new Set(this.extractDefaults());
    return now.size > 0 && (now.size !== saved.size || [...now].some((k) => !saved.has(k)));
  });

  constructor() {
    effect(() => {
      const cfg = this.ws.settings();
      if (!cfg) return;
      if (!this.userToggledFullTextContext) {
        this.fullTextContext.set(cfg['search_context_paragraphs'] !== false);
      }
      if (!this.userToggledStage) this.stageToInbox.set(Boolean(cfg['auto_name_on_upload']));
      if (!this.userToggledExtract) {
        this.extractOnly.set(new Set(this.extractDefaults()));
      }
      this.autoNameInspectMore.set(Boolean(cfg['auto_name_inspect_more']));
    });

    effect(() => {
      if (!this.autoNamingActive()) return;
      const jobs = typeof this.ws.jobs === 'function' ? this.ws.jobs() : [];
      const trackedId = this.autoNamingJobId;
      const match = trackedId ? jobs.find((j) => String(j['id'] ?? '') === trackedId) : undefined;
      const st = match ? String(match['status'] ?? '') : '';
      if (st === 'done' || st === 'error' || st === 'stopped') {
        untracked(() => {
          this.autoNamingActive.set(false);
          this.autoNamingJobId = '';
          this.uploadSummary.update((u) => (u && u.autoNamingRunning ? { ...u, autoNamingRunning: false } : u));
          void this.invokeLoadLibrary(true);
        });
      }
    });

    const onScroll = () => {
      if (this.rowMenuId()) this.rowMenuId.set('');
      if (this.addColOpen()) this.addColOpen.set(false);
      if (this.bulkColOpen()) this.bulkColOpen.set(false);
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    }
    const jobSub = this.events.jobEvents$.subscribe((je) => {
      const et = String(je.event['t'] ?? '');
      const isTerminal = et === 'done' || et === 'error' || et === 'stopped';
      if (isTerminal && je.job_id) {
        this.completedJobIds.add(je.job_id);
        if (this.completedJobIds.size > 64) {
          const oldest = this.completedJobIds.values().next().value;
          if (oldest) this.completedJobIds.delete(oldest);
        }
      }
      const activeBulkId = this.activeBulkSuggestJob()?.id || this.localBulkSuggestJobId();
      if (activeBulkId && je.job_id === activeBulkId && isTerminal) {
        this.localBulkSuggestJobId.set('');
        this.bulkMatchProgress.set(null);
        void this.ws.refresh();
      }
      if (!this.autoNamingActive()) return;
      if (this.autoNamingJobId && je.job_id !== this.autoNamingJobId) return;
      if (isTerminal) {
        this.autoNamingActive.set(false);
        this.autoNamingJobId = '';
        this.uploadSummary.update((u) => (u && u.autoNamingRunning ? { ...u, autoNamingRunning: false } : u));
        void this.invokeLoadLibrary(true);
      }
    });
    watchEventsJobEvents(this.events, (evWrap) => {
      const ev = evWrap.event;
      if (String(ev['t'] ?? '') !== 'progress') return;
      const cur = Number(ev['current'] ?? 0);
      const tot = Number(ev['total'] ?? 0);
      if (!Number.isFinite(cur) || !Number.isFinite(tot) || tot <= 0) return;
      const targetId = this.activeBulkSuggestJob()?.id || this.localBulkSuggestJobId();
      if (targetId && evWrap.job_id === targetId) {
        this.bulkMatchProgress.set({ current: cur, total: tot });
        if (!this.localBulkSuggestJobId()) this.localBulkSuggestJobId.set(evWrap.job_id);
      }
    });
    effect(() => {
      const jobs = this.ws.jobs?.() ?? [];
      const activeBulk = this.activeBulkSuggestJob();
      if (activeBulk && !untracked(() => this.localBulkSuggestJobId())) {
        this.localBulkSuggestJobId.set(activeBulk.id);
      }
      const localId = this.localBulkSuggestJobId();
      if (localId) {
        const row = jobs.find((j) => String(j['id'] ?? '') === localId);
        if (row && String(row['status'] ?? '') !== 'running') {
          this.localBulkSuggestJobId.set('');
          this.bulkMatchProgress.set(null);
        }
      } else if (!activeBulk && !untracked(() => this.startingBulkSuggest())) {
        if (untracked(() => this.bulkMatchProgress())) this.bulkMatchProgress.set(null);
      }
    });
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      if (typeof document !== 'undefined') {
        document.removeEventListener('scroll', onScroll, { capture: true });
      }
      jobSub.unsubscribe();
    });

    // SSE watcher 1: Reader companion panels
    watchEventsTables(this.events, READER_PANEL_TABLES, () => {
      if (this.loadedSourceId) void this.invokeRefreshReaderPanels(this.loadedSourceId);
    });

    // SSE watcher 2: Library & Inbox (skip chat/job-only changes once inbox loaded)
    let matchedNonWildcardTables: string[] | null = null;
    watchEventsTables(
      this.events,
      (tables) => {
        if (this.inboxLoadedOnce && tables.every((t) => t === 'chats' || t === 'jobs')) return false;
        matchedNonWildcardTables = tables;
        return true;
      },
      () => {
        const tables = matchedNonWildcardTables;
        matchedNonWildcardTables = null;
        const shouldReloadInbox =
          !this.inboxLoadedOnce ||
          tables === null ||
          (tables.includes('sources') && untracked(() => this.inbox().length > 0));
        const readerAlreadyRefreshed = tables !== null && tables.some((t) => READER_PANEL_TABLES.has(t));
        void this.invokeLoadLibrary(shouldReloadInbox, !readerAlreadyRefreshed);
      },
      { loadImmediately: true },
    );

    effect(() => {
      this.events.inboxRevision();
      if (this.inboxLoadedOnce) void this.loadInboxOnly();
    });

    effect(() => {
      const slug = this.activeSlug();
      const srcs = this.sources();
      if (!slug) {
        const returningFromReader = this.hadActiveSlug;
        this.hadActiveSlug = false;
        ++this.readerPanelSeq;
        this.loadedSourceId = '';
        this.lastAppliedQueryPageKey = '';
        this.selectedDetail.set(null);
        this.readerPanelError.set('');
        this.sourceClaims.set([]);
        this.sourceQuotes.set([]);
        this.sourceMethods.set([]);
        this.sourceVisualizations.set([]);
        this.sourceCodes.set([]);
        this.annotations.set([]);
        this.docChat.reset();
        if (returningFromReader && this.savedLibraryScrollTop > 0 && typeof requestAnimationFrame === 'function') {
          const targetTop = this.savedLibraryScrollTop;
          requestAnimationFrame(() => {
            const scroller = document.querySelector<HTMLElement>('.shell-main');
            if (scroller) scroller.scrollTop = targetTop;
          });
        }
        return;
      }
      this.hadActiveSlug = true;
      const match = srcs.find((s) => String(s['slug']) === slug || String(s['id']) === slug);
      if (!match) {
        if (!untracked(() => this.loadingSources()) && this.loadedSourceId) {
          ++this.readerPanelSeq;
          this.loadedSourceId = '';
          this.selectedDetail.set(null);
          this.sourceClaims.set([]);
          this.sourceQuotes.set([]);
          this.sourceMethods.set([]);
          this.sourceVisualizations.set([]);
          this.sourceCodes.set([]);
          this.annotations.set([]);
          this.docChat.reset();
        }
        return;
      }
      const sid = String(match['id']);
      if (sid !== this.loadedSourceId) {
        this.loadedSourceId = sid;
        void this.invokeLoadReaderSource(match);
      }
    });

    effect(() => {
      const slug = this.activeSlug();
      const rawPage = this.queryParamMap()?.get('page') ?? '';
      const rawLine = this.queryParamMap()?.get('line') ?? '';
      const rawQuote = (this.queryParamMap()?.get('quote') ?? '').trim();
      const sel = this.selected();
      if (!slug || !sel) return;
      const parsePosInt = (raw: string): number | null => {
        if (!raw) return null;
        const n = Number(raw);
        return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null;
      };
      const line = parsePosInt(rawLine);
      const page = Number(sel['pages'] ?? 0) > 0 ? parsePosInt(rawPage) : null;
      let key = '';
      let target: Omit<SourceJumpTarget, 'seq'> | null = null;
      if (line !== null) {
        key = `${slug}:line:${line}:${rawQuote}`;
        target = { line, quote: rawQuote || undefined };
      } else if (page !== null) {
        key = `${slug}:${page}:${rawQuote}`;
        target = { page, quote: rawQuote || undefined };
      } else if (rawQuote) {
        key = `${slug}:quote:${rawQuote}`;
        target = { quote: rawQuote };
      }
      if (!target || key === this.lastAppliedQueryPageKey) return;
      this.lastAppliedQueryPageKey = key;
      this.viewerJump.set({ ...target, seq: ++this.jumpSeq });
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { page: null, line: null, quote: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    });

    effect(() => {
      const slug = this.activeSlug();
      const chatId = (this.queryParamMap()?.get('chat') ?? '').trim();
      const sel = this.selected();
      if (!slug || !chatId || !sel) return;
      const target = toDocChatTarget(sel);
      if (target && this.docChat.applyQueryChat(target, chatId)) {
        this.panelOpen.set(true);
        this.readerTab.set('chat');
      }
    });
  }

  private invokeLoadLibrary(includeInbox = true, refreshReader = true): Promise<void> {
    return this.hostHooks?.loadLibrary ? this.hostHooks.loadLibrary(includeInbox) : this.loadLibrary(includeInbox, refreshReader);
  }

  private invokeRefreshReaderPanels(sourceId: string): Promise<void> {
    return this.hostHooks?.refreshReaderPanels
      ? this.hostHooks.refreshReaderPanels(sourceId)
      : this.refreshReaderPanels(sourceId);
  }

  private invokeLoadReaderSource(src: Record<string, unknown>): Promise<void> {
    return this.hostHooks?.loadReaderSource
      ? this.hostHooks.loadReaderSource(src)
      : this.loadReaderSource(src);
  }

  closeAllMenus(): void {
    this.rowMenuId.set('');
    this.addColOpen.set(false);
    this.bulkColOpen.set(false);
    this.closeExtractMenu();
    this.moreMenuOpen.set(false);
    this.docChat.closeHistory();
  }

  handleEscape(ev: Event): void {
    if (this.deleteModalSources().length > 0) {
      ev.preventDefault();
      this.closeDeleteModal();
      return;
    }
    if (this.codeDraft()) {
      ev.preventDefault();
      this.closeCodeDraft();
      return;
    }
    if (this.addingCustomType()) {
      ev.preventDefault();
      this.cancelAddCustomType();
      return;
    }
    if (this.extractAddingCustomType()) {
      ev.preventDefault();
      this.cancelExtractAddCustomType();
      return;
    }
    if (this.claimDraft()) {
      ev.preventDefault();
      this.closeClaimDraft(false);
      return;
    }
    if (this.drawer()) {
      ev.preventDefault();
      this.drawer.set(null);
      this.metaError.set('');
      return;
    }
    if (
      this.rowMenuId() ||
      this.addColOpen() ||
      this.bulkColOpen() ||
      this.extractOpen() ||
      this.moreMenuOpen() ||
      this.docChat.historyOpen() ||
      this.docChat.confirmDeleteId()
    ) {
      ev.preventDefault();
      this.closeAllMenus();
    }
  }

  // ==================== LIBRARY ====================
  private pruneInboxDrafts(items: readonly Record<string, unknown>[]): void {
    const valid = new Set(items.map((it) => String(it['inbox_id'] ?? '')).filter(Boolean));
    this.inboxDrafts.update((prev) => {
      const keys = Object.keys(prev);
      if (!keys.some((k) => !valid.has(k))) return prev;
      const next: typeof prev = {};
      for (const k of keys) {
        if (valid.has(k)) next[k] = prev[k];
      }
      return next;
    });
  }

  async loadLibrary(includeInbox = true, refreshReader = true): Promise<void> {
    const seq = ++this.librarySeq;
    try {
      const [srcs, cols, sts, cbs, inb] = await Promise.all([
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
        this.api.client.GET('/api/collections'),
        this.api.client.GET('/api/studies'),
        this.api.client.GET('/api/codebooks'),
        includeInbox ? this.api.client.GET('/api/inbox') : Promise.resolve({ data: null, error: null }),
      ]);
      if (seq !== this.librarySeq) return;
      if (srcs.error) {
        this.libraryError.set(extractError(srcs.error, 'Could not load sources'));
      } else {
        this.libraryError.set('');
      }
      if (srcs.data) {
        const list = srcs.data as Record<string, unknown>[];
        this.sources.set(list);
        const validIds = new Set(list.map((s) => String(s['id'])));
        this.selectedIds.update((prev) => {
          let changed = false;
          const next = new Set<string>();
          for (const id of prev) {
            if (validIds.has(id)) next.add(id);
            else changed = true;
          }
          return changed ? next : prev;
        });
        const det = this.selectedDetail();
        if (det && !validIds.has(String(det['id']))) {
          ++this.readerPanelSeq;
          this.loadedSourceId = '';
          this.selectedDetail.set(null);
          this.sourceClaims.set([]);
          this.sourceQuotes.set([]);
          this.sourceMethods.set([]);
          this.sourceVisualizations.set([]);
          this.sourceCodes.set([]);
          this.annotations.set([]);
          this.docChat.reset();
        }
      }
      if (cols.data) this.allCollections.set(cols.data as Record<string, unknown>[]);
      if (sts.data) this.allStudies.set(sts.data as Record<string, unknown>[]);
      if (cbs.data) {
        const list = cbs.data as Record<string, unknown>[];
        this.codebooks.set(list);
        const cur = this.readerAiCodebook();
        if (!cur || !list.some((c) => String(c['slug']) === cur)) {
          this.readerAiCodebook.set(list.length > 0 ? String(list[0]['slug']) : '');
        }
      }
      if (inb && inb.data) {
        const items = inb.data as Record<string, unknown>[];
        this.inbox.set(items);
        this.pruneInboxDrafts(items);
        this.inboxLoadedOnce = true;
        if (items.length === 0 && this.autoNamingActive()) {
          this.autoNamingActive.set(false);
          this.autoNamingJobId = '';
        }
      }
      this.loadingSources.set(false);
      if (refreshReader) {
        const cur = this.selected();
        if (cur && this.loadedSourceId === String(cur['id'])) void this.invokeRefreshReaderPanels(String(cur['id']));
      }
    } catch (err) {
      if (seq !== this.librarySeq) return;
      this.libraryError.set(extractError(err, 'Could not load sources'));
      this.loadingSources.set(false);
    }
  }

  async loadInboxOnly(): Promise<void> {
    const seq = ++this.inboxSeq;
    try {
      const inb = await this.api.client.GET('/api/inbox');
      if (seq !== this.inboxSeq) return;
      if (inb.data) {
        const items = inb.data as Record<string, unknown>[];
        this.inbox.set(items);
        this.pruneInboxDrafts(items);
        this.inboxLoadedOnce = true;
        if (items.length === 0 && this.autoNamingActive()) {
          this.autoNamingActive.set(false);
          this.autoNamingJobId = '';
        }
      }
    } catch {
      // Non-fatal; retried on next inbox event
    }
  }

  private captureLibraryScroll(): void {
    const scroller = typeof document !== 'undefined' ? document.querySelector<HTMLElement>('.shell-main') : null;
    if (scroller) this.savedLibraryScrollTop = scroller.scrollTop;
  }

  openPaper(slug: string): void {
    this.captureLibraryScroll();
    this.rowMenuId.set('');
    void this.router.navigate(['/sources', slug]);
  }

  openPaperWithDrawer(slug: string, kind: DrawerKind): void {
    this.captureLibraryScroll();
    this.rowMenuId.set('');
    this.pendingDrawer = kind;
    void this.router.navigate(['/sources', slug]);
  }

  backToLibrary(): void {
    this.drawer.set(null);
    void this.router.navigate(['/sources']);
  }

  onStageToggle(checked: boolean): void {
    this.userToggledStage = true;
    this.stageToInbox.set(checked);
  }

  onFileSelect(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length > 0) void this.uploadFiles(files);
  }

  async uploadFiles(files: File[]): Promise<void> {
    this.uploading.set(true);
    this.duplicateNotice.set(null);
    this.uploadSummary.set(null);
    const { resolved: cols, newNames } = resolveUploadCollections(this.uploadCollectionsText, this.allCollections());
    let addedCount = 0;
    let stagedCount = 0;
    let autoNamingRunning = false;
    let autoNamingJobId = '';
    const warnings: UploadSummary['warnings'] = [];
    const failures: UploadSummary['failures'] = [];
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (!/\.(pdf|txt|md)$/i.test(file.name)) {
          failures.push({ filename: file.name, reason: 'only PDF, .txt, and .md files are supported' });
          continue;
        }
        this.uploadStatus.set(`Uploading ${i + 1}/${files.length}: ${file.name}…`);
        const inferredKind: SourceKind = /\.(txt|md)$/i.test(file.name) ? 'transcript' : this.uploadKind();
        try {
          const res = await this.api.uploadSource(file, inferredKind, {
            stage: this.stageToInbox(),
            collections: cols.length > 0 ? cols : undefined,
            study: inferredKind === 'transcript' && this.uploadStudyText.trim() ? this.uploadStudyText.trim() : undefined,
          });
          if (this.stageToInbox() || res['staged']) {
            stagedCount += 1;
            const job = res['auto_naming_job'] as Record<string, unknown> | null | undefined;
            if (job && typeof job === 'object') {
              autoNamingRunning = true;
              if (job['id']) autoNamingJobId = String(job['id']);
            }
            const inb = res['inbox'] as Record<string, unknown> | undefined;
            if (inferredKind === 'paper' && inb && !String(inb['page1_excerpt'] ?? '').trim()) {
              warnings.push({ filename: file.name, text: 'no text extracted from page 1 (scanned PDF?)' });
            }
          } else {
            addedCount += 1;
            const hasNoText =
              inferredKind === 'paper' &&
              (res['has_body'] === false || Number(res['pages'] ?? 1) === 0 || res['empty_text'] === true || Number(res['text_chars'] ?? 1) === 0);
            if (hasNoText) {
              warnings.push({
                filename: file.name,
                text: 'no text could be read from this PDF (scanned?)',
                slug: res['slug'] ? String(res['slug']) : undefined,
              });
            }
          }
        } catch (err) {
          if (err instanceof UploadError && err.duplicate) {
            const ex = err.existing;
            const exTitle = String(ex?.['title'] ?? file.name);
            const exSlug = String(ex?.['slug'] ?? ex?.['id'] ?? '');
            failures.push({
              filename: file.name,
              reason: `already in library as "${exTitle}"`,
              duplicateSlug: exSlug || undefined,
              duplicateTitle: exTitle,
            });
            if (exSlug) this.duplicateNotice.set({ title: exTitle, slug: exSlug });
          } else {
            const reason = err instanceof Error ? err.message : 'upload failed';
            failures.push({ filename: file.name, reason });
          }
        }
      }
      if (autoNamingRunning && autoNamingJobId && this.isJobTerminal(autoNamingJobId)) {
        autoNamingRunning = false;
      }
      if (autoNamingRunning) {
        this.autoNamingJobId = autoNamingJobId;
        this.autoNamingActive.set(true);
      }
      if (addedCount > 0 || stagedCount > 0 || warnings.length > 0 || failures.length > 0) {
        this.uploadSummary.set({
          added: addedCount,
          staged: stagedCount,
          autoNamingRunning,
          autoNamingJobId,
          newCollections: (addedCount > 0 || stagedCount > 0) ? newNames : [],
          warnings,
          failures,
        });
      }
      if (failures.length > 0) {
        const failPreview = failures.slice(0, 3).map((f) => `${f.filename} (${f.reason})`).join('; ');
        const more = failures.length > 3 ? ` +${failures.length - 3} more` : '';
        const okPrefix = addedCount > 0 ? `Added ${addedCount}. ` : (stagedCount > 0 ? `Staged ${stagedCount}. ` : '');
        this.toast.show(`${okPrefix}Not added: ${failPreview}${more}`, 'error');
      } else if (stagedCount > 0) {
        this.toast.show(
          autoNamingRunning
            ? `Staged ${stagedCount} file(s) — auto-naming running in background`
            : `Staged ${stagedCount} file(s) into Inbox`,
          'success',
        );
      } else if (addedCount > 0) {
        this.toast.show(
          warnings.length > 0
            ? `Added ${addedCount} source(s) (${warnings.length} with no extracted text)`
            : `Added ${addedCount} source(s) to Library`,
          warnings.length > 0 ? 'info' : 'success',
        );
      }
      if (addedCount > 0 || stagedCount > 0) {
        await this.invokeLoadLibrary();
      }
    } finally {
      this.uploading.set(false);
      this.uploadStatus.set('');
    }
  }

  // --- Inbox ---
  private isJobTerminal(jobId: string): boolean {
    if (this.completedJobIds.has(jobId)) return true;
    const jobs = typeof this.ws.jobs === 'function' ? this.ws.jobs() : [];
    const match = jobs.find((j) => String(j['id'] ?? '') === jobId);
    const st = match ? String(match['status'] ?? '') : '';
    return st === 'done' || st === 'error' || st === 'stopped';
  }

  inboxDraft(item: Record<string, unknown>): InboxDraft {
    const id = String(item['inbox_id']);
    const existing = this.inboxDrafts()[id];
    if (existing) return existing;
    const sugg = (item['suggested_meta'] as Record<string, unknown> | undefined) ?? {};
    return {
      title: String(item['title'] || sugg['title'] || ''),
      year: sugg['year'] ? String(sugg['year']) : '',
      slug: String(item['slug'] || ''),
    };
  }

  updateInboxDraft(item: Record<string, unknown>, field: keyof InboxDraft, val: string): void {
    const id = String(item['inbox_id']);
    const cur = this.inboxDraft(item);
    this.inboxDrafts.update((m) => ({ ...m, [id]: { ...cur, [field]: val } }));
  }

  toggleInboxPreview(id: string): void {
    this.expandedInboxId.update((cur) => (cur === id ? '' : id));
  }

  async runInbox(fileNames: boolean): Promise<void> {
    this.inboxBusy.set(true);
    try {
      if (fileNames) {
        const items = [...this.inbox()];
        let filedCount = 0;
        const errors: Array<{ filename: string; reason: string }> = [];
        for (const item of items) {
          const id = String(item['inbox_id']);
          const filename = String(item['filename'] || id);
          const draft = this.inboxDraft(item);
          const sugg = (item['suggested_meta'] as Record<string, unknown> | undefined) ?? {};
          const yrNum = draft.year.trim() ? Number(draft.year.trim()) : null;
          const res = await this.api.client.POST('/api/inbox/{inbox_id}/file', {
            params: { path: { inbox_id: id } },
            body: {
              title: draft.title.trim(),
              year: yrNum && Number.isFinite(yrNum) ? yrNum : null,
              slug: draft.slug.trim() || null,
              authors: (sugg['authors'] as string[] | undefined) ?? [],
              venue: String(sugg['venue'] ?? ''),
              doi: String(sugg['doi'] ?? ''),
              use_filename: !draft.title.trim(),
            },
          });
          if (res.error) errors.push({ filename, reason: extractError(res.error, 'could not be filed') });
          else filedCount += 1;
        }
        await this.invokeLoadLibrary();
        if (errors.length > 0) {
          const detail = errors.map((e) => `${e.filename} (${e.reason})`).join('; ');
          this.toast.show(`Filed ${filedCount}. Not filed: ${detail}`, 'error');
        } else {
          this.toast.show(`Filed ${filedCount} item${filedCount === 1 ? '' : 's'} into Library`, 'success');
        }
        return;
      }
      const res = await this.api.client.POST('/api/inbox/run', { body: { file_names: false } });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Inbox action failed'), 'error');
        return;
      }
      const data = (res.data as Record<string, unknown> | undefined) ?? {};
      const errs = (data['errors'] as Record<string, unknown>[] | undefined) ?? [];
      if (errs.length > 0) {
        const filedLen = (data['filed'] as unknown[] | undefined)?.length ?? 0;
        const detail = errs.map((e) => `${String(e['filename'] ?? e['inbox_id'] ?? 'file')} (${String(e['error'] ?? 'failed')})`).join('; ');
        this.toast.show(`Filed ${filedLen}. Not filed: ${detail}`, 'error');
      } else {
        const jobId = data['id'] ?? data['job_id'] ?? (data['job'] as Record<string, unknown> | undefined)?.['id'];
        const jobIdStr = jobId ? String(jobId) : '';
        if (!jobIdStr || !this.isJobTerminal(jobIdStr)) {
          this.autoNamingJobId = jobIdStr;
          this.autoNamingActive.set(true);
        }
        this.toast.show('Started /inbox auto-naming job in background', 'success');
      }
      await this.invokeLoadLibrary();
    } finally {
      this.inboxBusy.set(false);
    }
  }

  async fileInboxItem(item: Record<string, unknown>): Promise<void> {
    const id = String(item['inbox_id']);
    const draft = this.inboxDraft(item);
    const sugg = (item['suggested_meta'] as Record<string, unknown> | undefined) ?? {};
    const yrNum = draft.year.trim() ? Number(draft.year.trim()) : null;
    this.inboxRowBusy.set(id);
    try {
      await runMutation({
        toast: this.toast,
        task: () =>
          this.api.client.POST('/api/inbox/{inbox_id}/file', {
            params: { path: { inbox_id: id } },
            body: {
              title: draft.title.trim(),
              year: yrNum && Number.isFinite(yrNum) ? yrNum : null,
              slug: draft.slug.trim() || null,
              authors: (sugg['authors'] as string[] | undefined) ?? [],
              venue: String(sugg['venue'] ?? ''),
              doi: String(sugg['doi'] ?? ''),
              use_filename: !draft.title.trim(),
            },
          }),
        okMsg: 'Filed into Library',
        errMsg: 'Could not file item',
        onSuccess: async () => {
          await this.invokeLoadLibrary();
        },
      });
    } finally {
      this.inboxRowBusy.set('');
    }
  }

  async removeInboxItem(id: string): Promise<void> {
    this.inboxRowBusy.set(id);
    try {
      const res = await this.api.client.DELETE('/api/inbox/{inbox_id}', { params: { path: { inbox_id: id } } });
      if (res.error) {
        this.toast.show('Remove failed', 'error');
        return;
      }
      this.toast.show('Removed from Inbox', 'info');
      await this.invokeLoadLibrary();
    } finally {
      this.inboxRowBusy.set('');
    }
  }

  // --- Search & Metadata Filters ---
  setSearchMode(mode: 'filter' | 'fulltext'): void {
    this.searchMode.set(mode);
    if (mode === 'filter') this.clearFullTextSearch();
    else if (this.searchQuery().trim()) void this.runFullTextSearch();
  }

  onSearchInput(val: string): void {
    this.searchQuery.set(val);
    if (this.searchMode() === 'fulltext' && !val.trim()) this.clearFullTextSearch();
  }

  onFullTextContextChange(val: boolean): void {
    this.userToggledFullTextContext = true;
    this.fullTextContext.set(val);
    if (this.fullTextRan() && this.searchQuery().trim()) void this.runFullTextSearch();
  }

  async runFullTextSearch(): Promise<void> {
    const q = this.searchQuery().trim();
    if (!q) return;
    const seq = ++this.fullTextReqSeq;
    this.fullTextLoading.set(true);
    try {
      const limit = 200;
      const res = await this.api.client.GET('/api/search', {
        params: { query: { q, limit, active_only: true, context: this.fullTextContext() } },
      });
      if (seq !== this.fullTextReqSeq) return;
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Full-text search failed'), 'error');
        return;
      }
      const data = res.data as { mode?: string; hits?: Record<string, unknown>[]; truncated?: boolean };
      const hits = data.hits ?? [];
      const bySource: Record<string, Record<string, unknown>[]> = {};
      const order: string[] = [];
      for (const h of hits) {
        const sid = String(h['source_id'] ?? '');
        if (!sid) continue;
        if (!bySource[sid]) {
          bySource[sid] = [];
          order.push(sid);
        }
        bySource[sid].push(h);
      }
      this.fullTextHitsBySource.set(bySource);
      this.fullTextOrder.set(order);
      this.fullTextHitCount.set(hits.length);
      this.fullTextCapped.set(Boolean(data.truncated) || hits.length >= limit);
      this.fullTextMode.set(String(data.mode ?? ''));
      this.fullTextQuery.set(q);
      this.fullTextRan.set(true);
    } finally {
      if (seq === this.fullTextReqSeq) this.fullTextLoading.set(false);
    }
  }

  clearFullTextSearch(): void {
    ++this.fullTextReqSeq;
    this.fullTextLoading.set(false);
    this.fullTextRan.set(false);
    this.fullTextQuery.set('');
    this.fullTextHitCount.set(0);
    this.fullTextCapped.set(false);
    this.fullTextHitsBySource.set({});
    this.fullTextOrder.set([]);
  }

  fullTextHitsFor(sourceId: string): Record<string, unknown>[] {
    return this.fullTextHitsBySource()[sourceId] ?? [];
  }

  openPaperAtPage(slug: string, page: unknown, kind = ''): void {
    this.captureLibraryScroll();
    const pg = Number(page);
    if (Number.isFinite(pg) && pg > 0) {
      const qp = kind === 'transcript' ? { line: Math.floor(pg) } : { page: Math.floor(pg) };
      void this.router.navigate(['/sources', slug], { queryParams: qp });
    } else {
      void this.router.navigate(['/sources', slug]);
    }
  }

  toggleVenueFilter(venue: string): void {
    this.activeVenues.update((set) => {
      const next = new Set(set);
      if (next.has(venue)) next.delete(venue);
      else next.add(venue);
      return next;
    });
  }

  onSourceTypeFilterChange(val: string): void {
    const clean = String(val ?? '').trim();
    if (clean === 'kind:paper') {
      this.kindFilter.set('paper');
      this.typeFilter.set('');
    } else if (clean === 'kind:transcript') {
      this.kindFilter.set('transcript');
      this.typeFilter.set('');
    } else if (clean.startsWith('type:')) {
      this.kindFilter.set('all');
      this.typeFilter.set(clean.slice(5));
    } else {
      this.kindFilter.set('all');
      this.typeFilter.set('');
    }
  }

  clearAllFilters(): void {
    this.activeVenues.set(new Set());
    this.yearMin.set('');
    this.yearMax.set('');
    this.authorFilter.set('');
    this.kindFilter.set('all');
    this.typeFilter.set('');
    this.metadataOwnerFilter.set('all');
    this.unassignedOnly.set(false);
  }

  clearEverythingFilters(): void {
    this.searchQuery.set('');
    this.clearFullTextSearch();
    this.kindFilter.set('all');
    this.activeCollections.set(new Set());
    this.clearAllFilters();
  }

  async standardizeAllVenues(): Promise<void> {
    if (this.standardizingVenues()) return;
    await runMutation({
      busy: this.standardizingVenues,
      toast: this.toast,
      task: () => this.api.client.POST('/api/sources/standardize-venues'),
      errMsg: 'Venue standardization failed',
      okMsg: (res) => {
        const cnt = Number(((res.data as Record<string, unknown> | undefined) ?? {})['updated_count'] ?? 0);
        return cnt > 0 ? `Standardized ${cnt} source venue(s)` : 'All venues are already standardized';
      },
      onSuccess: async (res) => {
        const cnt = Number(((res.data as Record<string, unknown> | undefined) ?? {})['updated_count'] ?? 0);
        if (cnt > 0) await this.invokeLoadLibrary();
      },
    });
  }

  stopBulkSuggestCollections(): void {
    const jobId = this.activeBulkSuggestJob()?.id || this.localBulkSuggestJobId();
    if (!jobId) return;
    void stopCollectionJob(this.api, this.toast, jobId, () => this.ws.refreshJobs()).then((ok) => {
      if (ok) {
        this.localBulkSuggestJobId.set('');
        this.bulkMatchProgress.set(null);
      }
    });
  }

  async runBulkSuggestCollections(): Promise<void> {
    const ids = this.visibleSelectedIds();
    if (ids.length === 0 || this.bulkSuggestingCols()) return;
    this.startingBulkSuggest.set(true);
    try {
      await startSuggestCollectionsJob({
        api: this.api,
        toast: this.toast,
        sourceIds: ids,
        isDestroyed: () => this.destroyed,
        onStarted: (jobId, alreadyRunning) => {
          this.localBulkSuggestJobId.set(jobId);
          if (!alreadyRunning && !this.bulkMatchProgress()) {
            this.bulkMatchProgress.set({ current: 0, total: ids.length });
          }
        },
        onRefreshJobs: () => this.ws.refreshJobs?.() ?? Promise.resolve(),
        errorFallback: 'Could not suggest collections',
      });
    } finally {
      this.startingBulkSuggest.set(false);
    }
  }

  // --- Collections & Bulk ---
  toggleCollectionFilter(name: string): void {
    this.activeCollections.update((set) => {
      const next = new Set(set);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  toggleAddCol(ev: Event): void {
    ev.stopPropagation();
    const opening = !this.addColOpen();
    if (opening) {
      this.addColError.set('');
      this.addColPos.set(computeFixedPopoverPos(ev.currentTarget as HTMLElement | null, 280, 210));
      this.addColOpen.set(true);
      queueMicrotask(() => this.hostHooks?.focusAddColName?.());
    } else {
      this.addColOpen.set(false);
    }
    this.bulkColOpen.set(false);
    this.rowMenuId.set('');
  }

  async createCollection(): Promise<void> {
    const name = this.newColName.trim();
    if (!name) return;
    const duplicate = this.allCollections().find(
      (c) => String(c['name'] ?? '').trim().toLowerCase() === name.toLowerCase(),
    );
    if (duplicate) {
      const msg = `A collection named "${String(duplicate['name'])}" already exists.`;
      this.addColError.set(msg);
      this.toast.show(msg, 'error');
      return;
    }
    this.addColError.set('');
    const res = await this.api.client.POST('/api/collections', { body: { name, description: this.newColDesc.trim() } });
    if (res.error) {
      const msg = extractError(res.error, 'Could not create collection');
      this.addColError.set(msg);
      this.toast.show(msg, 'error');
      return;
    }
    this.newColName = '';
    this.newColDesc = '';
    this.addColError.set('');
    this.addColOpen.set(false);
    this.toast.show(`Collection "${name}" created`, 'success');
    await this.invokeLoadLibrary();
  }

  toggleSelectOne(id: string, checked: boolean): void {
    this.selectedIds.update((set) => {
      const next = new Set(set);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  toggleSelectAllVisible(checked: boolean): void {
    const vis = this.filteredSources();
    this.selectedIds.update((set) => {
      const next = new Set(set);
      for (const s of vis) {
        if (checked) next.add(String(s['id']));
        else next.delete(String(s['id']));
      }
      return next;
    });
  }

  deselectHidden(): void {
    const visible = new Set(this.filteredSources().map((s) => String(s['id'])));
    this.selectedIds.update((set) => {
      const next = new Set<string>();
      for (const id of set) {
        if (visible.has(id)) next.add(id);
      }
      return next;
    });
  }

  clearSelection(): void {
    this.selectedIds.set(new Set());
    this.bulkColOpen.set(false);
  }

  toggleBulkCol(ev: Event): void {
    ev.stopPropagation();
    const opening = !this.bulkColOpen();
    if (opening) {
      this.bulkColFilter.set('');
      this.bulkColPos.set(computeFixedPopoverPos(ev.currentTarget as HTMLElement | null, 320, 300));
      this.bulkColOpen.set(true);
    } else {
      this.bulkColOpen.set(false);
    }
    this.addColOpen.set(false);
    this.rowMenuId.set('');
  }

  async bulkAddToCollection(colName: string): Promise<void> {
    this.bulkColOpen.set(false);
    const ids = this.visibleSelectedIds();
    let ok = 0;
    let failed = 0;
    let firstErr = '';
    for (const id of ids) {
      const src = this.sources().find((s) => String(s['id']) === id);
      if (!src) continue;
      const cur = new Set(sourceCollections(src));
      cur.add(colName);
      const res = await this.api.client.PUT('/api/sources/{ref}/collections', {
        params: { path: { ref: id } },
        body: { collections: Array.from(cur) },
      });
      if (res.error) {
        failed += 1;
        if (!firstErr) firstErr = extractError(res.error, 'Update failed');
      } else {
        ok += 1;
      }
    }
    if (failed > 0 && ok === 0) {
      this.toast.show(firstErr || `Could not add to "${colName}"`, 'error');
    } else if (failed > 0) {
      this.toast.show(`Added ${ok} source(s) to "${colName}", ${failed} failed (${firstErr})`, 'error');
    } else if (ok > 0) {
      this.toast.show(`Added ${ok} source(s) to "${colName}"`, 'success');
    }
    await this.invokeLoadLibrary();
  }

  async runBulkVerify(blind: boolean): Promise<void> {
    const slugs = this.visibleSelectedIds()
      .map((id) => this.sources().find((s) => String(s['id']) === id))
      .filter((s): s is Record<string, unknown> => Boolean(s))
      .map((s) => String(s['slug']));
    if (slugs.length === 0) return;
    const prefix = blind ? '--blind ' : '';
    const maxLen = 480;
    const batches: string[][] = [];
    let cur: string[] = [];
    let curLen = prefix.length;
    for (const sl of slugs) {
      const addLen = (cur.length > 0 ? 1 : 0) + sl.length;
      if (cur.length > 0 && curLen + addLen > maxLen) {
        batches.push(cur);
        cur = [sl];
        curLen = prefix.length + sl.length;
      } else {
        cur.push(sl);
        curLen += addLen;
      }
    }
    if (cur.length > 0) batches.push(cur);
    let started = 0;
    let failed = 0;
    let firstErr = '';
    for (const batch of batches) {
      const res = await this.api.client.POST('/api/jobs', { body: { cmd: 'verify', text: prefix + batch.join(' ') } });
      if (res.error) {
        failed += 1;
        if (!firstErr) firstErr = extractError(res.error, 'Could not start /verify');
      } else {
        started += 1;
      }
    }
    if (failed > 0 && started === 0) {
      this.toast.show(firstErr || 'Could not start /verify', 'error');
      return;
    }
    if (failed > 0) {
      this.toast.show(`Started ${started} batch(es), ${failed} failed (${firstErr})`, 'error');
      return;
    }
    const label = blind ? 'blind audit' : 'verification';
    this.toast.show(
      batches.length > 1 ? `Started ${started} ${label} batches (${slugs.length} sources)` : `Started ${label} job`,
      'success',
    );
  }

  toggleRowMenu(id: string, ev: Event): void {
    ev.stopPropagation();
    const opening = this.rowMenuId() !== id;
    if (opening) {
      const btn = ev.currentTarget as HTMLElement | null;
      if (btn && typeof window !== 'undefined') {
        const rect = btn.getBoundingClientRect();
        const menuHeight = 180;
        const menuWidth = 210;
        const spaceBelow = window.innerHeight - rect.bottom - 8;
        const top = spaceBelow >= menuHeight ? rect.bottom + 4 : Math.max(8, rect.top - menuHeight - 4);
        const right = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, window.innerWidth - rect.right));
        this.rowMenuPos.set({ top, right });
      }
      this.rowMenuId.set(id);
    } else {
      this.rowMenuId.set('');
    }
    this.addColOpen.set(false);
    this.bulkColOpen.set(false);
  }

  // ==================== READER LIFECYCLE ====================
  async loadReaderSource(src: Record<string, unknown>): Promise<void> {
    const sid = String(src['id']);
    this.selectedDetail.set(src);
    const validSubtabs = buildSourceClaimsSubtabs({
      isTranscript: this.isTranscript(src),
      claims: [],
      aims: this.paperQuestions(src),
      methods: [],
      quotes: [],
      figures: sourceFigures(src),
      customClaimTypes: this.ws.customClaimTypes(),
    });
    if (!validSubtabs.some((t) => t.id === this.claimsSubtab())) {
      this.claimsSubtab.set('all');
    }
    this.sourceClaims.set([]);
    this.sourceQuotes.set([]);
    this.sourceMethods.set([]);
    this.sourceCodes.set([]);
    this.confirmUnassignCodeKey.set('');
    this.annotations.set([]);
    this.claimDraft.set(null);
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
    this.closeExtractMenu();
    this.codeDraft.set(null);
    this.addingAim.set(false);
    this.newAimText = '';
    this.rejectingAimId.set('');
    this.rejectAimReason = '';
    this.editingProfileField.set('');
    this.editingStudy.set('');
    this.editingProfileVal = '';
    this.rejectingProfileField.set('');
    this.rejectProfileReason = '';
    this.rejectingClaimId.set('');
    this.rejectClaimReason = '';
    this.docChat.reset({ keepQueryChatKey: true });
    this.deletePlan.set(null);
    this.suggestedCols.set([]);
    this.sourceVisualizations.set([]);
    await this.invokeRefreshReaderPanels(sid);
    if (this.loadedSourceId !== sid) return;
    const queryEdit = this.queryParamMap()?.get('edit');
    if (this.pendingDrawer) {
      const target = this.pendingDrawer;
      this.pendingDrawer = null;
      this.openDrawer(target, this.selectedDetail() ?? src);
    } else if (queryEdit === 'meta' || queryEdit === 'collections') {
      this.openDrawer(queryEdit, this.selectedDetail() ?? src);
    } else {
      this.drawer.set(null);
    }
    if (this.readerTab() === 'chat') void this.docChat.ensureChat(this.selectedDetail() ?? src);
  }

  private isReaderActiveFor(sourceId: string, oldSlug = ''): boolean {
    if (this.loadedSourceId) return this.loadedSourceId === sourceId;
    const slug = this.activeSlug();
    if (!slug) return false;
    if (String(this.selectedDetail()?.['id'] ?? '') === sourceId) return true;
    return Boolean(oldSlug && slug === oldSlug) || slug === sourceId;
  }

  async refreshReaderPanels(sourceId: string): Promise<void> {
    if (this.loadedSourceId !== sourceId) return;
    const seq = ++this.readerPanelSeq;
    this.readerPanelError.set('');
    try {
      const [det, items, scodes, quotes, methods, vizs] = await Promise.all([
        this.api.client.GET('/api/sources/{ref}', { params: { path: { ref: sourceId } } }),
        this.api.client.GET('/api/knowledge/items', { params: { query: { source_id: sourceId } } }),
        this.api.client.GET('/api/sources/{ref}/codes', { params: { path: { ref: sourceId } } }),
        this.api.client.GET('/api/quotes', { params: { query: { source_id: sourceId } } }),
        this.api.client.GET('/api/methods', { params: { query: { source_id: sourceId } } }),
        this.api.client.GET('/api/synthesis/viz'),
      ]);
      if (seq !== this.readerPanelSeq || this.loadedSourceId !== sourceId) return;
      const firstErr = det.error || items.error || scodes.error || quotes.error || methods.error || vizs.error;
      if (firstErr) this.readerPanelError.set(extractError(firstErr, 'Could not load source panel data'));
      if (det.data) this.selectedDetail.set(det.data as Record<string, unknown>);
      if (items.data) this.sourceClaims.set(items.data as Record<string, unknown>[]);
      if (quotes.data) this.sourceQuotes.set(quotes.data as Record<string, unknown>[]);
      if (methods.data) this.sourceMethods.set(methods.data as Record<string, unknown>[]);
      if (vizs.data) {
        const list = (vizs.data as Record<string, unknown>[]).filter((v) => String(v['source_id'] ?? '') === sourceId);
        this.sourceVisualizations.set(list);
      }
      if (scodes.data) {
        const d = scodes.data as Record<string, unknown>;
        this.sourceCodes.set((d['assignments'] as Record<string, unknown>[] | undefined) ?? []);
      }
    } catch (err) {
      if (seq !== this.readerPanelSeq || this.loadedSourceId !== sourceId) return;
      this.readerPanelError.set(extractError(err, 'Could not load source panel data'));
    }
  }

  closeExtractMenu(): void {
    this.extractOpen.set(false);
    this.cancelExtractAddCustomType();
  }

  toggleExtractMenu(ev: Event): void {
    ev.stopPropagation();
    if (this.extractOpen()) this.closeExtractMenu();
    else this.extractOpen.set(true);
    this.moreMenuOpen.set(false);
    this.docChat.closeHistory();
  }

  toggleMoreMenu(ev: Event): void {
    ev.stopPropagation();
    this.moreMenuOpen.update((v) => !v);
    this.closeExtractMenu();
    this.docChat.closeHistory();
  }

  toggleExtractAddCustomType(): void {
    this.extractCustomTypeErr.set('');
    this.extractAddingCustomType.update((v) => !v);
  }

  cancelExtractAddCustomType(): void {
    this.extractAddingCustomType.set(false);
    this.extractCustomTypeErr.set('');
    this.extractNewCustomTypeName = '';
    this.extractNewCustomTypeDesc = '';
  }

  onExtractCustomTypeCreated(created: { slug: string }): void {
    this.toggleExtractOnly(`custom:${created.slug}`, true);
    this.cancelExtractAddCustomType();
  }

  async saveExtractInlineCustomType(): Promise<void> {
    if (!this.extractNewCustomTypeName.trim() || this.extractSavingCustomType()) return;
    this.extractSavingCustomType.set(true);
    this.extractCustomTypeErr.set('');
    try {
      const created = await this.ws.addCustomClaimType(this.extractNewCustomTypeName, this.extractNewCustomTypeDesc);
      this.onExtractCustomTypeCreated(created);
      this.toast.show(`Added custom claim type "${created.label}"`, 'success');
    } catch (e) {
      this.extractCustomTypeErr.set(extractError(e, 'Could not add custom claim type'));
    } finally {
      this.extractSavingCustomType.set(false);
    }
  }

  toggleExtractOnly(key: string, checked: boolean): void {
    this.userToggledExtract = true;
    this.extractOnly.update((set) => {
      const next = new Set(set);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  isTranscript(sel: Record<string, unknown>): boolean {
    return sel['kind'] === 'transcript';
  }

  extractTargets(sel: Record<string, unknown>) {
    const base = SOURCE_EXTRACT_ENTRIES
      .filter((e) => !e.paperOnly || !this.isTranscript(sel))
      .map((e) => ({ key: e.extractKey, label: e.label, hint: e.extractHint }));
    const custom = this.ws.customClaimTypes().map((ct) => ({
      key: `custom:${ct.slug}`,
      label: ct.label,
      hint: ct.description || `Custom claim type (${ct.label})`,
    }));
    return [...base, ...custom];
  }

  claimKindOptions(sel: Record<string, unknown>): Array<{ kind: ClaimKind; label: string; hint: string }> {
    const customTypes = this.ws.customClaimTypes();
    return buildClaimKindOptions(this.isTranscript(sel), customTypes).map((opt) => ({
      kind: opt.value,
      label: opt.label,
      hint: claimHintForKind(opt.value, customTypes),
    }));
  }

  private validExtractKeys(): Set<string> {
    return new Set<string>([
      ...SOURCE_EXTRACT_ENTRIES.map((e) => e.extractKey),
      ...this.ws.customClaimTypes().map((ct) => `custom:${ct.slug}`),
    ]);
  }

  extractDefaults(): string[] {
    const saved = (this.ws.settings()?.['extract_defaults'] as string[] | undefined) ?? [];
    const valid = this.validExtractKeys();
    const expanded = (saved.length > 0 ? saved : [...DEFAULT_EXTRACT_ONLY])
      .flatMap((k) => {
        if (k === 'claims') return ['findings', 'cited'];
        if (k === 'future-work') return ['future_work'];
        return [k];
      })
      .filter((k) => valid.has(k));
    return expanded.length > 0 ? expanded : [...DEFAULT_EXTRACT_ONLY];
  }

  saveExtractDefaults(): void {
    const allKeys = [
      ...SOURCE_EXTRACT_ENTRIES.map((e) => e.extractKey),
      ...this.ws.customClaimTypes().map((ct) => `custom:${ct.slug}`),
    ];
    const keys = allKeys.filter((k) => this.extractOnly().has(k));
    void this.ws.updateSettings({ extract_defaults: keys });
  }

  extractKeys(sel: Record<string, unknown>): string[] {
    return this.extractTargets(sel).map((t) => t.key).filter((k) => this.extractOnly().has(k));
  }

  extractModelPlaceholder(_sel?: Record<string, unknown>): string {
    const primary = this.ws.defaultModel();
    const small = this.ws.smallModel();
    if (small) return `Secondary (${shortModelName(small)})`;
    return primary ? `Primary (${shortModelName(primary)})` : 'Primary (OpenCode default)';
  }

  startExtractFor(): void {
    this.extractFor.set(true);
    this.cancelExtractAddCustomType();
    void this.loadQuestions();
  }

  private async loadQuestions(): Promise<void> {
    const res = await this.api.client.GET('/api/knowledge/items', { params: { query: { kind: 'question' } } });
    if (res.data) {
      this.questions.set(
        (res.data as Record<string, unknown>[]).filter((q) => !q['retracted'] && q['check_state'] !== 'rejected'),
      );
    }
  }

  async runExtract(sel: Record<string, unknown>): Promise<void> {
    const parts = [String(sel['slug'])];
    if (this.extractFor()) {
      if (!this.extractRq) {
        const made = await this.api.client.POST('/api/knowledge/items', {
          body: { kind: 'question', statement: this.extractNewRq.trim() },
        });
        if (made.error) {
          this.toast.show(extractError(made.error, 'Could not save the question'), 'error');
          return;
        }
        this.extractRq = String((made.data as Record<string, unknown>)['id']);
        this.extractNewRq = '';
        await this.loadQuestions();
      }
      parts.push(`--for ${this.extractRq}`);
    } else {
      const only = this.extractKeys(sel);
      if (only.length === 0) return;
      parts.push(`--only ${only.join(',')}`);
      if (this.extractMode() === 'full') parts.push('--full');
    }
    this.closeExtractMenu();
    const chosenModel = this.extractModel().trim();
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/jobs', {
          body: { cmd: 'read', text: parts.join(' '), model: chosenModel || null },
        }),
      okMsg: `Started /read for ${String(sel['slug'])}${chosenModel ? ` (${chosenModel})` : ''}`,
      errMsg: 'Could not start /read',
    });
  }

  // ==================== MANAGEMENT DRAWERS ====================
  openDrawer(kind: DrawerKind, sel: Record<string, unknown>): void {
    this.moreMenuOpen.set(false);
    this.drawer.set(kind);
    if (kind === 'meta') {
      this.metaTitle = String(sel['title'] ?? '');
      this.metaAuthors = sourceAuthors(sel).join('; ');
      this.metaYear = sel['year'] ? String(sel['year']) : '';
      this.metaVenue = String(sel['venue'] ?? '');
      this.metaDoi = String(sel['doi'] ?? '');
      this.metaSlug = String(sel['slug'] ?? '');
      const hasManualOffset = sel['page_offset'] !== null && sel['page_offset'] !== undefined;
      this.metaPageOffsetActive = hasManualOffset;
      const anchor = offsetToAnchorPair(hasManualOffset ? Number(sel['page_offset']) : null);
      this.metaPdfAnchor = anchor.pdfPage;
      this.metaRefAnchor = anchor.refPage;
      this.metaError.set('');
    } else if (kind === 'collections') {
      this.editColSelection.set(new Set(sourceCollections(sel)));
      this.suggestedCols.set([]);
    } else if (kind === 'delete') {
      this.deletePlan.set(null);
      this.deletePlanError.set('');
      this.deleteCheckedIds.set(new Set());
      void this.loadDeletePlan(String(sel['id']));
    }
  }

  async autoNameSource(src: Record<string, unknown>, inspectMore?: boolean): Promise<void> {
    const sid = String(src['id']);
    const oldSlug = String(src['slug'] ?? '');
    this.rowMenuId.set('');
    this.moreMenuOpen.set(false);
    this.autoNamingId.set(sid);
    try {
      const res = await this.api.client.POST('/api/sources/{ref}/auto-name', {
        params: { path: { ref: sid } },
        body: { apply: true, inspect_more: inspectMore ?? this.autoNameInspectMore() },
      });
      if (res.error) {
        this.toast.show('Auto-name failed', 'error');
        return;
      }
      const data = (res.data as Record<string, unknown> | undefined) ?? {};
      if (data['applied']) {
        const updated = (data['source'] as Record<string, unknown> | undefined) ?? null;
        this.toast.show(`Auto-named via ${String(data['method'] ?? 'page 1')}`, 'success');
        await this.invokeLoadLibrary();
        if (updated && this.isReaderActiveFor(sid, oldSlug)) {
          this.selectedDetail.set(updated);
          if (this.drawer() === 'meta') this.openDrawer('meta', updated);
          const newSlug = String(updated['slug'] ?? '');
          if (newSlug && newSlug !== this.activeSlug()) {
            void this.router.navigate(['/sources', newSlug], { replaceUrl: true });
          }
        }
      } else {
        this.toast.show('No verified bibliographic metadata found on page 1', 'info');
      }
    } finally {
      if (this.autoNamingId() === sid) this.autoNamingId.set('');
    }
  }

  async saveMetadata(sel: Record<string, unknown>): Promise<void> {
    const sid = String(sel['id']);
    const oldSlug = String(sel['slug'] ?? '');
    const title = this.metaTitle.trim();
    if (!title) {
      this.metaError.set('Title cannot be empty.');
      return;
    }
    const validated = validateSourceMetaDraft({
      year: this.metaYear,
      authors: this.metaAuthors,
      pages: Number(sel['pages'] || 0),
      existingPageOffset: sel['page_offset'],
      pageOffsetActive: this.metaPageOffsetActive,
      pdfAnchor: this.metaPdfAnchor,
      refAnchor: this.metaRefAnchor,
    });
    if (!validated.ok) {
      this.metaError.set(validated.error);
      return;
    }
    this.metaError.set('');
    const { year: yr, authors, pageOffset, clearPageOffset } = validated;
    const rawYear = this.metaYear.trim();
    const newSlug = this.metaSlug.trim();
    this.savingMeta.set(true);
    try {
      const metaBody = {
        title,
        authors,
        year: yr,
        clear_year: !rawYear,
        venue: this.metaVenue.trim(),
        doi: this.metaDoi.trim(),
        ...(pageOffset !== undefined ? { page_offset: pageOffset } : {}),
        clear_page_offset: clearPageOffset,
      };
      const mRes = await this.api.client.PATCH('/api/sources/{ref}/meta', {
        params: { path: { ref: sid } },
        body: metaBody,
      });
      if (mRes.error) {
        const msg = extractError(mRes.error, 'Metadata update failed');
        if (this.isReaderActiveFor(sid, oldSlug)) this.metaError.set(msg);
        this.toast.show(msg, 'error');
        return;
      }
      let slugRenamed = false;
      let effectiveSlug = newSlug;
      let renamedData: Record<string, unknown> | null = null;
      if (newSlug && newSlug !== oldSlug) {
        const rRes = await this.api.client.POST('/api/sources/{ref}/rename', {
          params: { path: { ref: sid } },
          body: { slug: newSlug },
        });
        if (rRes.error) {
          const msg = extractError(rRes.error, 'Slug rename failed');
          if (this.isReaderActiveFor(sid, oldSlug)) this.metaError.set(msg);
          this.toast.show(msg, 'error');
          await this.invokeLoadLibrary();
          await this.invokeRefreshReaderPanels(sid);
          return;
        }
        slugRenamed = true;
        renamedData = rRes.data && typeof rRes.data === 'object' ? (rRes.data as Record<string, unknown>) : null;
        effectiveSlug = String(renamedData?.['slug'] ?? newSlug) || newSlug;
      }
      if (slugRenamed) {
        this.sources.update((list) =>
          list.map((s) => (String(s['id']) === sid ? { ...s, ...(renamedData ?? {}), slug: effectiveSlug } : s)),
        );
        if (this.isReaderActiveFor(sid, oldSlug)) {
          if (this.selectedDetail() && String(this.selectedDetail()?.['id']) === sid) {
            this.selectedDetail.update((d) => (d ? { ...d, ...(renamedData ?? {}), slug: effectiveSlug } : d));
          }
          await this.router.navigate(['/sources', effectiveSlug], { replaceUrl: true });
        }
      }
      await this.invokeLoadLibrary();
      await this.invokeRefreshReaderPanels(sid);
      if (this.isReaderActiveFor(sid, oldSlug) || (slugRenamed && this.activeSlug() === effectiveSlug)) {
        this.drawer.set(null);
      }
      this.toast.show('Metadata saved', 'success');
    } finally {
      this.savingMeta.set(false);
    }
  }

  toggleEditCol(name: string, checked: boolean): void {
    this.editColSelection.update((set) => {
      const next = new Set(set);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  private suggestColsSeq = 0;

  async suggestCollections(sel: Record<string, unknown>): Promise<void> {
    const startId = String(sel['id'] ?? '');
    const seq = ++this.suggestColsSeq;
    this.suggestingCols.set(true);
    try {
      const res = await this.api.client.GET('/api/sources/{ref}/suggest-collections', {
        params: { path: { ref: startId } },
      });
      if (seq !== this.suggestColsSeq || String(this.selected()?.['id'] ?? '') !== startId) return;
      if (res.data) {
        const list = res.data as Record<string, unknown>[];
        this.suggestedCols.set(list);
        if (list.length === 0) this.toast.show('No matching collections suggested', 'info');
      } else if (res.error) {
        this.toast.show(extractError(res.error, 'Could not suggest collections'), 'error');
      }
    } catch (err) {
      if (seq === this.suggestColsSeq && String(this.selected()?.['id'] ?? '') === startId) {
        this.toast.show(extractError(err, 'Could not suggest collections'), 'error');
      }
    } finally {
      if (seq === this.suggestColsSeq) this.suggestingCols.set(false);
    }
  }

  async saveSourceCollections(sel: Record<string, unknown>): Promise<void> {
    await runMutation({
      busy: this.savingCols,
      toast: this.toast,
      task: () =>
        this.api.client.PUT('/api/sources/{ref}/collections', {
          params: { path: { ref: String(sel['id']) } },
          body: { collections: Array.from(this.editColSelection()) },
        }),
      okMsg: 'Collections updated',
      errMsg: 'Could not save collections',
      onSuccess: async () => {
        this.drawer.set(null);
        await this.invokeLoadLibrary();
      },
    });
  }

  retryDeletePlan(sel: Record<string, unknown>): void {
    this.deletePlan.set(null);
    this.deletePlanError.set('');
    void this.loadDeletePlan(String(sel['id']));
  }

  private async loadDeletePlan(sourceId: string): Promise<void> {
    const seq = ++this.deletePlanSeq;
    this.deletePlanError.set('');
    try {
      const res = await this.api.client.GET('/api/sources/{ref}/delete-plan', { params: { path: { ref: sourceId } } });
      if (seq !== this.deletePlanSeq || this.loadedSourceId !== sourceId) return;
      if (res.error || !res.data) {
        this.deletePlanError.set(extractError(res.error, 'Could not load delete impact plan.'));
        return;
      }
      const dp = res.data as Record<string, unknown>;
      this.deletePlan.set(dp);
      const items = this.deleteDirectItems(dp);
      this.deleteCheckedIds.set(new Set(items.filter((it) => Boolean(it['pre_ticked'])).map((it) => String(it['id']))));
    } catch (err) {
      if (seq !== this.deletePlanSeq || this.loadedSourceId !== sourceId) return;
      this.deletePlanError.set(extractError(err, 'Could not load delete impact plan.'));
    }
  }

  deleteDirectItems(dp: Record<string, unknown>): Record<string, unknown>[] {
    return (dp['direct_items'] as Record<string, unknown>[] | undefined) ?? [];
  }

  toggleDeleteItem(id: string, checked: boolean): void {
    this.deleteCheckedIds.update((set) => {
      const next = new Set(set);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  openDeleteSelected(): void {
    const ids = new Set(this.visibleSelectedIds());
    const targets = this.sources().filter((s) => ids.has(String(s['id'])));
    if (targets.length === 0) return;
    void this.openDeleteModal(targets);
  }

  async openDeleteModal(targets: Record<string, unknown>[]): Promise<void> {
    if (targets.length === 0) return;
    const seq = ++this.deleteModalSeq;
    this.rowMenuId.set('');
    this.bulkColOpen.set(false);
    this.deleteModalSources.set(targets);
    this.deleteModalPlans.set({});
    this.deleteModalCheckedIds.set(new Set());
    this.deleteModalError.set('');
    this.deleteModalLoading.set(true);
    try {
      const results = await Promise.all(
        targets.map(async (src) => {
          const sid = String(src['id']);
          const title = String(src['title'] ?? src['slug'] ?? sid);
          try {
            const res = await this.api.client.GET('/api/sources/{ref}/delete-plan', { params: { path: { ref: sid } } });
            return {
              sid,
              title,
              plan: (res.data as Record<string, unknown> | undefined) ?? null,
              failed: Boolean(res.error || !res.data),
            };
          } catch {
            return { sid, title, plan: null, failed: true };
          }
        }),
      );
      if (seq !== this.deleteModalSeq || this.deleteModalSources().length === 0) return;
      const planMap: Record<string, Record<string, unknown>> = {};
      const preTicked = new Set<string>();
      const failedTitles: string[] = [];
      for (const r of results) {
        if (r.failed || !r.plan) {
          failedTitles.push(r.title);
          continue;
        }
        planMap[r.sid] = r.plan;
        for (const it of this.deleteDirectItems(r.plan)) {
          if (Boolean(it['pre_ticked'])) preTicked.add(String(it['id']));
        }
      }
      this.deleteModalPlans.set(planMap);
      this.deleteModalCheckedIds.set(preTicked);
      if (failedTitles.length > 0) {
        this.deleteModalError.set(
          `Could not load delete impact plan for ${failedTitles.join(', ')}. Close and retry before deleting.`,
        );
      }
    } catch (err) {
      if (seq !== this.deleteModalSeq || this.deleteModalSources().length === 0) return;
      this.deleteModalError.set(extractError(err, 'Could not load delete impact plan. Close and retry before deleting.'));
    } finally {
      if (seq === this.deleteModalSeq) this.deleteModalLoading.set(false);
    }
  }

  closeDeleteModal(): void {
    if (this.deleting()) return;
    ++this.deleteModalSeq;
    this.deleteModalSources.set([]);
    this.deleteModalPlans.set({});
    this.deleteModalCheckedIds.set(new Set());
    this.deleteModalError.set('');
    this.deleteModalLoading.set(false);
  }

  toggleDeleteModalItem(id: string, checked: boolean): void {
    this.deleteModalCheckedIds.update((set) => {
      const next = new Set(set);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  setDeleteModalPreset(preset: 'ai' | 'all' | 'none'): void {
    if (preset === 'none') {
      this.deleteModalCheckedIds.set(new Set());
      return;
    }
    const items = this.deleteModalItems();
    const ids = preset === 'all'
      ? items.map((e) => e.itemId)
      : items.filter((e) => e.preTicked).map((e) => e.itemId);
    this.deleteModalCheckedIds.set(new Set(ids));
  }

  async confirmDeleteModal(): Promise<void> {
    const targets = this.deleteModalSources();
    if (targets.length === 0 || this.deleteModalLoading() || this.deleteModalError()) return;
    const plans = this.deleteModalPlans();
    if (targets.some((src) => !plans[String(src['id'])])) {
      this.deleteModalError.set('Delete impact plan could not be loaded for all selected sources. Close and retry.');
      this.toast.show('Could not load delete plan for all selected sources', 'error');
      return;
    }
    this.deleting.set(true);
    const checked = this.deleteModalCheckedIds();
    const deletedIds: string[] = [];
    let failed = 0;
    let firstErr = '';
    try {
      for (const src of targets) {
        const sid = String(src['id']);
        const dp = plans[sid];
        const itemIds = dp
          ? this.deleteDirectItems(dp).map((it) => String(it['id'])).filter((id) => checked.has(id))
          : [];
        const res = await this.api.client.DELETE('/api/sources/{ref}', {
          params: { path: { ref: sid }, query: { delete_items: itemIds.join(',') } },
        });
        if (res.error) {
          failed += 1;
          if (!firstErr) firstErr = extractError(res.error, 'Delete failed');
        } else {
          deletedIds.push(sid);
        }
      }
      if (deletedIds.length > 0) {
        const delSet = new Set(deletedIds);
        this.selectedIds.update((set) => {
          const next = new Set(set);
          for (const id of delSet) next.delete(id);
          return next;
        });
      }
      await this.invokeLoadLibrary();
      this.deleteModalSources.set([]);
      this.deleteModalPlans.set({});
      this.deleteModalCheckedIds.set(new Set());
      if (failed > 0 && deletedIds.length === 0) {
        this.toast.show(firstErr || 'Delete failed', 'error');
      } else if (failed > 0) {
        this.toast.show(`Deleted ${deletedIds.length}, failed ${failed}${firstErr ? `: ${firstErr}` : ''}`, 'error');
      } else if (targets.length === 1) {
        this.toast.show(`Deleted "${String(targets[0]['slug'])}"`, 'info');
      } else {
        this.toast.show(`Deleted ${deletedIds.length} sources`, 'info');
      }
    } finally {
      this.deleting.set(false);
    }
  }

  async confirmDeleteSource(sel: Record<string, unknown>): Promise<void> {
    this.deleting.set(true);
    try {
      const sid = String(sel['id']);
      const ids = Array.from(this.deleteCheckedIds());
      const res = await this.api.client.DELETE('/api/sources/{ref}', {
        params: { path: { ref: sid }, query: { delete_items: ids.join(',') } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      this.selectedIds.update((set) => {
        const next = new Set(set);
        next.delete(sid);
        return next;
      });
      this.toast.show(`Deleted "${String(sel['slug'])}"`, 'info');
      this.drawer.set(null);
      await this.invokeLoadLibrary();
      this.backToLibrary();
    } finally {
      this.deleting.set(false);
    }
  }

  // ==================== VIEWER & CLAIM SUBMISSION ====================
  onViewerPageChange(pg: number): void {
    this.page.set(pg);
  }

  onViewerDiscuss(ev: SourceSelectionEvent, sel: Record<string, unknown>): void {
    this.docChat.selection.set(ev.text);
    this.panelOpen.set(true);
    this.openReaderChatTab(sel);
    this.chatFocusTick.update((n) => n + 1);
  }

  onViewerCreateClaim(ev: SourceSelectionEvent, sel: Record<string, unknown>): void {
    const sid = String(sel['id']);
    const lines = ev.line ? [ev.line, ev.endLine && ev.endLine >= ev.line ? ev.endLine : ev.line] : null;
    const existing = this.claimDraft();
    if (
      existing &&
      existing.sourceId === sid &&
      this.claimSupportsMultipleQuotes(existing.kind) &&
      (existing.quoteId || existing.text.trim())
    ) {
      const nextExtra: ClaimDraftQuote = {
        text: ev.text,
        page: ev.page,
        lines,
        speaker: ev.speaker ?? '',
        locatorType: ev.page ? 'page' : 'line',
        locator: '',
      };
      this.claimDraft.set({
        ...existing,
        extraQuotes: [...(existing.extraQuotes ?? []), nextExtra],
      });
      this.toast.show('Added quotation to current finding draft', 'info');
      this.claimFocusTick.update((n) => n + 1);
      return;
    }
    this.codeDraft.set(null);
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
    this.claimDraft.set({
      sourceId: sid,
      text: ev.text,
      extraQuotes: [],
      page: ev.page,
      lines,
      speaker: ev.speaker ?? '',
      locatorType: ev.page ? 'page' : 'line',
      locator: '',
      kind: 'finding',
      profileField: 'population',
      statement: '',
      paperRqIds: [],
    });
    this.claimFocusTick.update((n) => n + 1);
  }

  openClaimDraftFromChat(text: string, sel: Record<string, unknown>): void {
    const statement = String(text ?? '').trim();
    this.codeDraft.set(null);
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
    const hasPages = Number(sel['pages'] ?? 0) > 0;
    const selText = this.docChat.selection().trim();
    let quoteFields: Pick<ClaimDraft, 'quoteId' | 'text' | 'page' | 'lines' | 'speaker' | 'locatorType' | 'locator'> = {
      quoteId: undefined,
      text: selText,
      page: hasPages ? this.page() : null,
      lines: null,
      speaker: '',
      locatorType: hasPages ? 'page' : 'line',
      locator: '',
    };

    if (!selText) {
      const citedIds = new Set((statement.match(/\bqt-[0-9a-f]+\b/gi) ?? []).map((id) => id.toLowerCase()));
      const hit = citedIds.size > 0
        ? this.selectableSourceQuotes().find((q) => citedIds.has(String(q['id'] ?? '').toLowerCase()))
        : undefined;
      if (hit) quoteFields = quoteToDraftFields(hit);
    }

    this.claimDraft.set({
      sourceId: String(sel['id']),
      ...quoteFields,
      fromChat: true,
      kind: 'finding',
      profileField: 'population',
      statement,
      paperRqIds: [],
    });
    this.claimFocusTick.update((n) => n + 1);
  }

  setClaimDraftQuoteId(quoteId: string): void {
    const clean = String(quoteId ?? '').trim();
    if (!clean) {
      this.claimDraft.update((d) =>
        d ? { ...d, quoteId: undefined, text: '', locator: '', locatorType: d.page !== null ? 'page' : 'line' } : null,
      );
      return;
    }
    const hit = this.selectableSourceQuotes().find((q) => String(q['id']) === clean);
    if (!hit) return;
    const fields = quoteToDraftFields(hit);
    this.claimDraft.update((d) => (d ? { ...d, ...fields } : null));
  }

  setClaimDraftText(text: string): void {
    this.claimDraft.update((d) => (d ? { ...d, text, quoteId: undefined } : null));
  }

  claimSupportsMultipleQuotes(kind: ClaimKind): boolean {
    return kind === 'finding' || kind === 'cited' || kind === 'question' || kind.startsWith('custom:');
  }

  addClaimDraftExtraQuote(): void {
    this.claimDraft.update((d) => {
      if (!d) return null;
      const extra: ClaimDraftQuote = {
        quoteId: undefined,
        text: '',
        page: d.page,
        lines: null,
        speaker: '',
        locatorType: d.page !== null ? 'page' : 'line',
        locator: '',
      };
      return { ...d, extraQuotes: [...(d.extraQuotes ?? []), extra] };
    });
  }

  removeClaimDraftExtraQuote(index: number): void {
    this.claimDraft.update((d) => {
      if (!d) return null;
      const list = [...(d.extraQuotes ?? [])];
      if (index < 0 || index >= list.length) return d;
      list.splice(index, 1);
      return { ...d, extraQuotes: list };
    });
  }

  setClaimDraftExtraQuoteId(index: number, quoteId: string): void {
    const clean = String(quoteId ?? '').trim();
    this.claimDraft.update((d) => {
      if (!d) return null;
      const list = [...(d.extraQuotes ?? [])];
      const cur = list[index];
      if (!cur) return d;
      if (!clean) {
        list[index] = { ...cur, quoteId: undefined, text: '', locator: '' };
      } else {
        const hit = this.selectableSourceQuotes().find((q) => String(q['id']) === clean);
        if (!hit) return d;
        list[index] = quoteToDraftFields(hit);
      }
      return { ...d, extraQuotes: list };
    });
  }

  setClaimDraftExtraQuoteText(index: number, text: string): void {
    this.claimDraft.update((d) => {
      if (!d) return null;
      const list = [...(d.extraQuotes ?? [])];
      const cur = list[index];
      if (!cur) return d;
      list[index] = { ...cur, text, quoteId: undefined };
      return { ...d, extraQuotes: list };
    });
  }

  async checkPassage(sel: Record<string, unknown>, id: string, verdict: 'accept' | 'reject'): Promise<void> {
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/quotes/{quote_id}/check', {
          params: { path: { quote_id: id } },
          body: { verdict, note: '' },
        }),
      errMsg: 'Could not save the check',
      onSuccess: async () => {
        await this.invokeRefreshReaderPanels(String(sel['id']));
      },
    });
  }

  openClaimDraftFromAnnotation(sel: Record<string, unknown>, ann: Record<string, unknown>): void {
    const text = String(ann['text'] ?? '').trim();
    if (!text) return;
    this.codeDraft.set(null);
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
    const loc = extractAnnotationLocator(ann);
    this.claimDraft.set({
      sourceId: String(sel['id']),
      text,
      page: loc.page,
      lines: loc.lines,
      speaker: loc.speaker,
      locatorType: loc.locatorType,
      locator: loc.locator,
      kind: 'finding',
      profileField: 'population',
      statement: String(ann['note'] ?? '').trim(),
      paperRqIds: [],
    });
    this.claimFocusTick.update((n) => n + 1);
  }

  setClaimDraftKind(kind: ClaimKind): void {
    const keepsAims = kind === 'finding' || kind.startsWith('custom:');
    this.claimDraft.update((d) => (d ? { ...d, kind, paperRqIds: keepsAims ? d.paperRqIds : [] } : null));
  }

  setClaimDraftProfileField(profileField: string): void {
    this.claimDraft.update((d) => (d ? { ...d, profileField } : null));
  }

  toggleAddCustomType(): void {
    this.customTypeErr.set('');
    this.addingCustomType.update((v) => !v);
  }

  cancelAddCustomType(): void {
    this.addingCustomType.set(false);
    this.customTypeErr.set('');
    this.newCustomTypeName = '';
    this.newCustomTypeDesc = '';
  }

  onClaimCustomTypeCreated(created: { slug: string }): void {
    this.cancelAddCustomType();
    this.setClaimDraftKind(`custom:${created.slug}`);
  }

  async saveInlineCustomType(): Promise<void> {
    if (!this.newCustomTypeName.trim() || this.savingCustomType()) return;
    this.savingCustomType.set(true);
    this.customTypeErr.set('');
    try {
      const created = await this.ws.addCustomClaimType(this.newCustomTypeName, this.newCustomTypeDesc);
      this.onClaimCustomTypeCreated(created);
      this.toast.show(`Added custom claim type "${created.label}"`, 'success');
    } catch (e) {
      this.customTypeErr.set(extractError(e, 'Could not add custom claim type'));
    } finally {
      this.savingCustomType.set(false);
    }
  }

  toggleClaimDraftAim(aimId: string, checked: boolean): void {
    this.claimDraft.update((d) => {
      if (!d) return null;
      const next = checked
        ? (d.paperRqIds.includes(aimId) ? d.paperRqIds : [...d.paperRqIds, aimId])
        : d.paperRqIds.filter((id) => id !== aimId);
      return { ...d, paperRqIds: next };
    });
  }

  isLabeledPassageKind(kind: ClaimKind): boolean {
    return isLabeledPassageKindUtil(kind);
  }

  canSubmitClaimDraft(draft: ClaimDraft): boolean {
    if (this.savingClaimDraft()) return false;
    const hasGrounding = Boolean(draft.quoteId || draft.text.trim());
    if (!hasGrounding) return false;
    if (this.isLabeledPassageKind(draft.kind)) return Boolean(draft.text.trim());
    if (draft.kind === 'profile') return Boolean(draft.statement.trim() && draft.profileField);
    return Boolean(draft.statement.trim());
  }

  claimDraftActionLabel(kind: ClaimKind): string {
    return claimActionLabelForKind(kind, this.ws.customClaimTypes());
  }

  claimHint(kind: ClaimKind): string {
    return claimHintForKind(kind, this.ws.customClaimTypes());
  }

  claimPlaceholder(kind: ClaimKind): string {
    return claimPlaceholderForKind(kind, this.ws.customClaimTypes());
  }

  setClaimDraftStatement(statement: string): void {
    this.claimDiscardConfirm.set(false);
    this.claimDraft.update((d) => (d ? { ...d, statement } : null));
  }

  closeClaimDraft(force = false): void {
    const draft = this.claimDraft();
    if (!force && draft && draft.statement.trim() && !this.claimDiscardConfirm()) {
      this.claimDiscardConfirm.set(true);
      return;
    }
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
    this.claimDraft.set(null);
  }

  onClaimDraftKeydown(ev: KeyboardEvent, sel: Record<string, unknown>): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.submitClaimDraft(sel);
    }
  }

  async submitClaimDraft(sel: Record<string, unknown>): Promise<void> {
    const draft = this.claimDraft();
    if (!draft || !this.canSubmitClaimDraft(draft)) return;
    this.savingClaimDraft.set(true);
    try {
      const activeIds = new Set(this.activeAims(sel).map((a) => String(a['id'])));
      const validAimIds = (draft.kind === 'finding' || draft.kind.startsWith('custom:'))
        ? draft.paperRqIds.filter((id) => activeIds.has(id))
        : [];
      const validExtras = this.claimSupportsMultipleQuotes(draft.kind)
        ? (draft.extraQuotes ?? []).filter((q) => Boolean(q.quoteId || q.text.trim()))
        : [];
      const quotes = [
        {
          quoteId: draft.quoteId,
          text: draft.text,
          locatorType: draft.locatorType as 'page' | 'line',
          page: draft.page,
          lines: draft.lines,
          speaker: draft.speaker,
          locator: draft.locator,
        },
        ...validExtras.map((q) => ({
          quoteId: q.quoteId,
          text: q.text,
          locatorType: q.locatorType as 'page' | 'line',
          page: q.page,
          lines: q.lines,
          speaker: q.speaker,
          locator: q.locator,
        })),
      ];
      const res = await this.claimSubmit.submitGroundedEntry({
        sourceId: draft.sourceId,
        kind: draft.kind,
        statement: draft.statement,
        text: draft.text,
        quoteId: draft.quoteId,
        quotes,
        locatorType: draft.locatorType as 'page' | 'line',
        page: draft.page,
        lines: draft.lines,
        speaker: draft.speaker,
        locator: draft.locator,
        profileField: draft.profileField,
        paperRqIds: validAimIds,
        customTypes: this.ws.customClaimTypes(),
      });
      if (!res.ok) return;
      const startSourceId = String(sel['id'] ?? '');
      const curSourceId = String(this.selected()?.['id'] ?? this.loadedSourceId ?? '');
      if (curSourceId && curSourceId !== startSourceId) return;
      this.cancelAddCustomType();
      this.claimDraft.set(null);
      await this.invokeRefreshReaderPanels(startSourceId);
      const afterSourceId = String(this.selected()?.['id'] ?? this.loadedSourceId ?? '');
      if (afterSourceId && afterSourceId !== startSourceId) return;
      this.panelOpen.set(true);
      this.readerTab.set(res.targetTab);
    } catch (e) {
      this.toast.show(extractError(e, 'Could not save entry'), 'error');
    } finally {
      this.savingClaimDraft.set(false);
    }
  }

  // ==================== RIGHT PANEL: CHAT, HIGHLIGHTS, PROFILE, CLAIMS ====================
  openReaderChatTab(sel: Record<string, unknown>): void {
    this.readerTab.set('chat');
    void this.docChat.ensureChat(sel);
  }

  async onViewerAddPageToChat(ev: { sourceId: string; page: number | null }, sel: Record<string, unknown>): Promise<void> {
    this.panelOpen.set(true);
    this.readerTab.set('chat');
    await this.docChat.addPageToChat(ev, sel, sel);
  }

  async appendTextToNote(text: string, sel: Record<string, unknown>): Promise<void> {
    const slug = `notes-${String(sel['slug'])}`;
    const createTitle = `Notes: ${String(sel['title'])}`;
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/notes/{ref}/append', {
          params: { path: { ref: slug } },
          body: { text, create_title: createTitle },
        }),
      okMsg: `Appended to note "${slug}"`,
      errMsg: 'Could not append to note',
      onSuccess: async () => {
        await this.invokeRefreshReaderPanels(String(sel['id']));
      },
    });
  }

  jumpToAnnotation(ann: Record<string, unknown>): void {
    const target = buildAnnotationJumpTarget(ann, ++this.jumpSeq);
    if (target) this.viewerJump.set(target);
  }

  jumpToFigure(fig: Record<string, unknown>): void {
    const pg = Number(fig['page'] ?? 0);
    if (Number.isFinite(pg) && pg >= 1) {
      const rects = Array.isArray(fig['rects']) ? (fig['rects'] as number[][]).filter((r) => Array.isArray(r) && r.length >= 4) : [];
      const quote = String(fig['label'] || fig['caption'] || '');
      this.viewerJump.set({
        page: Math.floor(pg),
        rects: rects.length > 0 ? rects : undefined,
        quote: quote || undefined,
        seq: ++this.jumpSeq,
      });
    }
  }

  jumpToQuote(sel: Record<string, unknown>, q: Record<string, unknown>): void {
    const line = Number((q['lines'] as number[] | null)?.[0] ?? 0);
    const page = Number(q['page'] ?? 0);
    const rects = Array.isArray(q['rects']) ? (q['rects'] as number[][]).filter((r) => Array.isArray(r) && r.length >= 4) : [];
    if (line) {
      this.viewerJump.set({ line, quote: String(q['text'] ?? ''), seq: ++this.jumpSeq });
    } else if (page) {
      this.viewerJump.set({
        page,
        rects: rects.length > 0 ? rects : undefined,
        quote: String(q['text'] ?? ''),
        seq: ++this.jumpSeq,
      });
    } else {
      this.openQuoteCite(sel, q);
    }
  }

  quoteLocLabel(q: Record<string, unknown>): string {
    const lines = q['lines'] as number[] | null | undefined;
    if (Array.isArray(lines) && lines.length > 0) {
      return lines.length > 1 && lines[1] !== lines[0] ? `l. ${lines[0]}–${lines[1]}` : `l. ${lines[0]}`;
    }
    if (q['page']) return formatPageRef(this.selected(), Number(q['page']));
    if (q['locator']) return String(q['locator']);
    return '';
  }

  profileFieldQuote(sel: Record<string, unknown>, field: string): Record<string, unknown> | null {
    const pf = this.profileField(sel, field);
    if (!pf) return null;
    const qid = String(pf['quote_id'] ?? '').trim();
    if (qid) {
      const hit = this.sourceQuotes().find((q) => String(q['id']) === qid);
      if (hit) return hit;
    }
    if (pf['quote_text']) {
      return {
        text: pf['quote_text'],
        page: pf['quote_page'] ?? null,
        lines: pf['quote_lines'] ?? null,
      };
    }
    return null;
  }

  openQuoteCite(sel: Record<string, unknown>, q: Record<string, unknown>): void {
    this.citeModal.openSource(String(sel['id']), {
      page: q['page'] ? Number(q['page']) : undefined,
      quote: String(q['text'] ?? ''),
    });
  }

  studyOf(sel: Record<string, unknown>): Record<string, unknown> | null {
    return this.allStudies().find((st) => st['id'] === sel['study_id']) ?? null;
  }

  studyProfile(st: Record<string, unknown>): Record<string, string> {
    return (st['profile'] as Record<string, string> | undefined) ?? {};
  }

  startEditStudy(st: Record<string, unknown>): void {
    this.studyDraft = { ...this.studyProfile(st) };
    this.editingStudy.set(String(st['id']));
  }

  async saveStudy(st: Record<string, unknown>): Promise<void> {
    const profile = Object.fromEntries(Object.entries(this.studyDraft).filter(([, v]) => v.trim()));
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.PUT('/api/studies/{study}', {
          params: { path: { study: String(st['id']) } },
          body: { profile },
        }),
      okMsg: 'Study saved',
      errMsg: 'Could not save the study',
      onSuccess: async () => {
        this.editingStudy.set('');
        await this.invokeLoadLibrary(false);
      },
    });
  }

  profileField(sel: Record<string, unknown>, field: string): Record<string, unknown> | null {
    return ((sel['profile'] as Record<string, Record<string, unknown>> | undefined) ?? {})[field] ?? null;
  }

  startEditProfile(sel: Record<string, unknown>, field: string): void {
    this.editingProfileField.set(field);
    this.editingProfileVal = String(this.profileField(sel, field)?.['value'] ?? '');
    this.rejectingProfileField.set('');
  }

  async saveProfileField(sel: Record<string, unknown>, field: string): Promise<void> {
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.PUT('/api/sources/{ref}/profile/{field}', {
          params: { path: { ref: String(sel['id']), field } },
          body: { value: this.editingProfileVal.trim() },
        }),
      okMsg: 'Profile field saved',
      errMsg: 'Save failed',
      onSuccess: async () => {
        this.editingProfileField.set('');
        await this.invokeRefreshReaderPanels(String(sel['id']));
      },
    });
  }

  async approveProfileField(sel: Record<string, unknown>, field: string): Promise<void> {
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/sources/{ref}/profile/{field}/check', {
          params: { path: { ref: String(sel['id']), field } },
          body: { verdict: 'accept', note: '' },
        }),
      okMsg: 'Profile field approved',
      errMsg: 'Approve failed',
      onSuccess: async () => {
        await this.invokeRefreshReaderPanels(String(sel['id']));
      },
    });
  }

  startRejectProfile(field: string): void {
    this.rejectingProfileField.set(field);
    this.rejectProfileReason = '';
    this.editingProfileField.set('');
  }

  async confirmRejectProfile(sel: Record<string, unknown>, field: string): Promise<void> {
    const note = this.rejectProfileReason.trim();
    if (!note) return;
    const res = await this.api.client.POST('/api/sources/{ref}/profile/{field}/check', {
      params: { path: { ref: String(sel['id']), field } },
      body: { verdict: 'reject', note },
    });
    if (res.error) {
      this.toast.show('Reject failed', 'error');
      return;
    }
    this.rejectingProfileField.set('');
    this.rejectProfileReason = '';
    this.toast.show('Profile field rejected', 'info');
    await this.invokeRefreshReaderPanels(String(sel['id']));
  }

  paperQuestions(sel: Record<string, unknown>): Record<string, unknown>[] {
    return (sel['paper_questions'] as Record<string, unknown>[] | undefined) ?? [];
  }

  activeAims(sel: Record<string, unknown>): Record<string, unknown>[] {
    return this.paperQuestions(sel).filter((q) => q['check_state'] !== 'rejected');
  }

  unlinkedAims(sel: Record<string, unknown>, item: Record<string, unknown>): Record<string, unknown>[] {
    const linked = new Set(this.paperQuestions(item).map((q) => q['id']));
    return this.activeAims(sel).filter((q) => !linked.has(q['id']));
  }

  openAddPaperAim(): void {
    this.claimsSubtab.set('paper_rqs');
    this.addingAim.set(true);
    this.newAimFocusTick.update((n) => n + 1);
  }

  async describeFigures(sel: Record<string, unknown>, figId?: string, force = false): Promise<void> {
    if (this.describingFigures() || !this.ws.online()) return;
    const sid = String(sel['id'] ?? '');
    if (!sid) return;
    this.describingFigures.set(true);
    this.describingFigId.set(figId ?? '');
    try {
      const body: { fig_id?: string | null; model?: string | null; force: boolean } = { force: Boolean(force) };
      if (figId) body.fig_id = figId;
      const res = await this.api.client.POST('/api/sources/{ref}/figures/describe', {
        params: { path: { ref: sid } },
        body,
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not describe figure images'), 'error');
        return;
      }
      const data = (res.data ?? {}) as Record<string, unknown>;
      const described = Number(data['described'] ?? 0);
      const skipped = Number(data['skipped'] ?? 0);
      const errors = Array.isArray(data['errors'])
        ? (data['errors'] as Array<Record<string, unknown>>)
        : [];
      const firstErr = String(errors[0]?.['error'] ?? '').trim() || 'Could not describe figure images';
      if (errors.length > 0 && described === 0) {
        this.toast.show(firstErr, 'error');
      } else if (errors.length > 0 && described > 0) {
        this.toast.show(
          `Described ${described} figure image${described === 1 ? '' : 's'}; ${errors.length} failed (${firstErr})`,
          'info',
        );
      } else if (described > 0) {
        this.toast.show(
          figId ? 'Figure image described' : `Described ${described} figure image${described === 1 ? '' : 's'}`,
          'success',
        );
      } else if (skipped > 0) {
        this.toast.show('Figure images are already described', 'info');
      } else {
        this.toast.show('No cropped figure images available to describe', 'info');
      }
      await this.invokeRefreshReaderPanels(sid);
    } catch (e) {
      this.toast.show(extractError(e, 'Could not describe figure images'), 'error');
    } finally {
      this.describingFigures.set(false);
      this.describingFigId.set('');
    }
  }

  async addPaperAim(sel: Record<string, unknown>): Promise<void> {
    const q = this.newAimText.trim();
    if (!q || this.savingAim()) return;
    await runMutation({
      busy: this.savingAim,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/sources/{ref}/paper-questions', {
          params: { path: { ref: String(sel['id']) } },
          body: { question: q, quote_id: null },
        }),
      okMsg: 'Paper aim added',
      errMsg: 'Could not add paper aim',
      onSuccess: async () => {
        this.newAimText = '';
        this.addingAim.set(false);
        await this.invokeRefreshReaderPanels(String(sel['id']));
      },
    });
  }

  async setAimLinks(sel: Record<string, unknown>, item: Record<string, unknown>, aimId: string, linked: boolean): Promise<void> {
    if (!aimId) return;
    const ids = this.paperQuestions(item).map((q) => String(q['id'])).filter((id) => id !== aimId);
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.PUT('/api/knowledge/items/{item_id}/paper-questions', {
          params: { path: { item_id: String(item['id']) } },
          body: { paper_rq_ids: linked ? [...ids, aimId] : ids },
        }),
      errMsg: 'Could not change the link',
      onSuccess: async () => {
        await this.invokeRefreshReaderPanels(String(sel['id']));
      },
    });
  }

  async checkAim(sel: Record<string, unknown>, aimId: string, verdict: 'accept' | 'reject'): Promise<void> {
    const note = verdict === 'reject' ? this.rejectAimReason.trim() : '';
    if (verdict === 'reject' && !note) return;
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/sources/{ref}/paper-questions/{paper_rq_id}/check', {
          params: { path: { ref: String(sel['id']), paper_rq_id: aimId } },
          body: { verdict, note },
        }),
      errMsg: 'Could not save the check',
      onSuccess: async () => {
        this.rejectingAimId.set('');
        await this.invokeRefreshReaderPanels(String(sel['id']));
      },
    });
  }

  async checkCoverage(sel: Record<string, unknown>, rqId: string, verdict: 'accept' | 'reject'): Promise<void> {
    const note = verdict === 'reject' ? this.rejectCoverageReason.trim() : '';
    if (verdict === 'reject' && !note) return;
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/sources/{ref}/rq-coverage/{rq_id}/check', {
          params: { path: { ref: String(sel['id']), rq_id: rqId } },
          body: { verdict, note },
        }),
      errMsg: 'Could not save the check',
      onSuccess: async () => {
        this.rejectingCoverage.set('');
        await this.invokeRefreshReaderPanels(String(sel['id']));
      },
    });
  }

  async refineFigureInReaderChat(slug: string, sel: Record<string, unknown>): Promise<void> {
    const ref = `viz:${slug}`;
    this.readerTab.set('chat');
    await this.docChat.ensureChat(sel);
    const cur = this.docChat.linkedRefs();
    if (!cur.includes(ref)) await this.docChat.onLinkedRefsChange([...cur, ref]);
    this.toast.show(`Linked ${ref} to Reader chat`, 'info');
  }

  summaries(sel: Record<string, unknown>): Record<string, unknown>[] {
    return (sel['summaries'] as Record<string, unknown>[] | undefined) ?? [];
  }

  rqCoverage(sel: Record<string, unknown>): Record<string, unknown>[] {
    return (sel['rq_coverage'] as Record<string, unknown>[] | undefined) ?? [];
  }

  claimFirstQuote(item: Record<string, unknown>): Record<string, unknown> | null {
    return ((item['quotes'] as Record<string, unknown>[] | undefined) ?? [])[0] ?? null;
  }

  claimQuotes(item: Record<string, unknown>): Record<string, unknown>[] {
    return (item['quotes'] as Record<string, unknown>[] | undefined) ?? [];
  }

  readonly addingQuoteForClaimId = signal('');
  addClaimQuoteId = '';
  addClaimQuoteText = '';
  readonly savingClaimQuote = signal(false);

  openAddQuoteToClaim(itemId: string): void {
    this.addingQuoteForClaimId.set(itemId);
    this.addClaimQuoteId = '';
    this.addClaimQuoteText = '';
  }

  closeAddQuoteToClaim(): void {
    this.addingQuoteForClaimId.set('');
    this.addClaimQuoteId = '';
    this.addClaimQuoteText = '';
  }

  availableQuotesForClaim(item: Record<string, unknown>): Record<string, unknown>[] {
    const existing = new Set(this.claimQuotes(item).map((q) => String(q['id'] ?? '')));
    return this.selectableSourceQuotes().filter((q) => !existing.has(String(q['id'] ?? '')));
  }

  canRemoveQuoteFromClaim(item: Record<string, unknown>, quote: Record<string, unknown>): boolean {
    const quotes = this.claimQuotes(item);
    if (quotes.length <= 1) return false;
    const itemSid = String(item['source_id'] ?? '').trim();
    const kind = String(item['kind'] ?? '');
    const qid = String(quote['id'] ?? '');
    if ((kind === 'finding' || kind === 'cited') && itemSid) {
      return quotes.some((q) => String(q['id'] ?? '') !== qid && String(q['source_id'] ?? '') === itemSid);
    }
    return true;
  }

  async addQuoteToExistingClaim(sel: Record<string, unknown>, item: Record<string, unknown>): Promise<void> {
    if (this.savingClaimQuote()) return;
    const itemId = String(item['id'] ?? '');
    const sid = String(sel['id'] ?? '');
    const existingIds = this.claimQuotes(item).map((q) => String(q['id'] ?? '')).filter(Boolean);
    let newQuoteId = this.addClaimQuoteId.trim();
    let unverifiedFallback = false;
    this.savingClaimQuote.set(true);
    try {
      if (!newQuoteId) {
        const text = this.addClaimQuoteText.trim();
        if (!text) return;
        const qRes = await this.claimSubmit.createVerifiedQuote({
          source_id: sid,
          text,
          locator_type: Number(sel['pages'] ?? 0) > 0 ? 'page' : 'line',
          page: null,
        });
        unverifiedFallback = qRes.unverifiedFallback;
        if (!qRes.ok || !qRes.quoteId) {
          this.toast.show(qRes.error || 'Could not create backing quote', 'error');
          return;
        }
        newQuoteId = qRes.quoteId;
      }
      if (existingIds.includes(newQuoteId)) {
        this.toast.show('Quotation is already linked to this claim', 'info');
        this.closeAddQuoteToClaim();
        return;
      }
      const res = await this.api.client.PATCH('/api/knowledge/items/{item_id}', {
        params: { path: { item_id: itemId } },
        body: { quote_ids: [...existingIds, newQuoteId] },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not attach quotation'), 'error');
        return;
      }
      this.closeAddQuoteToClaim();
      this.toast.show(
        unverifiedFallback ? 'Quotation added to claim (exact verbatim verification failed)' : 'Quotation added to claim',
        unverifiedFallback ? 'info' : 'success',
      );
      await this.invokeRefreshReaderPanels(sid);
    } finally {
      this.savingClaimQuote.set(false);
    }
  }

  async removeQuoteFromExistingClaim(
    sel: Record<string, unknown>,
    item: Record<string, unknown>,
    quoteId: string,
  ): Promise<void> {
    const existingIds = this.claimQuotes(item).map((q) => String(q['id'] ?? '')).filter(Boolean);
    const nextIds = existingIds.filter((id) => id !== quoteId);
    if (nextIds.length === 0) return;
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: String(item['id']) } },
          body: { quote_ids: nextIds },
        }),
      okMsg: 'Quotation removed from claim',
      errMsg: 'Could not remove quotation',
      onSuccess: async () => {
        await this.invokeRefreshReaderPanels(String(sel['id']));
      },
    });
  }

  openObjections(item: Record<string, unknown>): Record<string, unknown>[] {
    return ((item['objections'] as Record<string, unknown>[] | undefined) ?? []).filter((o) => !o['settled']);
  }

  async approveClaim(item: Record<string, unknown>): Promise<void> {
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/knowledge/items/{item_id}/check', {
          params: { path: { item_id: String(item['id']) } },
          body: { verdict: 'accept', note: '', settle_objections: this.openObjections(item).length > 0 },
        }),
      okMsg: 'Claim approved',
      errMsg: 'Approve failed',
      onSuccess: async () => {
        const sel = this.selected();
        if (sel) await this.invokeRefreshReaderPanels(String(sel['id']));
      },
    });
  }

  passagesOf(method: Record<string, unknown>): Record<string, unknown>[] {
    return (method['passages'] as Record<string, unknown>[] | undefined) ?? [];
  }

  critiquesOf(item: Record<string, unknown>): Record<string, unknown>[] {
    return (item['critiques'] as Record<string, unknown>[] | undefined) ?? [];
  }

  uncheckedClaimIds(): string[] {
    return this.sourceClaims()
      .filter((c) => !c['retracted'] && !['checked', 'rejected'].includes(String(c['effective_check_state'])))
      .map((c) => String(c['id']));
  }

  startRejectClaim(itemId: string): void {
    this.rejectingClaimId.set(itemId);
    this.rejectClaimReason = '';
  }

  async confirmRejectClaim(itemId: string): Promise<void> {
    const note = this.rejectClaimReason.trim();
    if (!note) return;
    const res = await this.api.client.POST('/api/knowledge/items/{item_id}/check', {
      params: { path: { item_id: itemId } },
      body: { verdict: 'reject', note },
    });
    if (res.error) {
      this.toast.show('Reject failed', 'error');
      return;
    }
    this.rejectingClaimId.set('');
    this.rejectClaimReason = '';
    this.toast.show('Claim rejected', 'info');
    const sel = this.selected();
    if (sel) await this.invokeRefreshReaderPanels(String(sel['id']));
  }

  async runSourceVerify(sel: Record<string, unknown>, blind: boolean): Promise<void> {
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/jobs', {
          body: { cmd: 'verify', text: blind ? `--blind ${String(sel['slug'])}` : String(sel['slug']) },
        }),
      okMsg: blind ? 'Started blind audit' : 'Started verification',
      errMsg: 'Could not start /verify',
    });
  }

  // ==================== IN-READER CODING ====================
  onViewerCode(ev: SourceSelectionEvent, sel: Record<string, unknown>): void {
    const cbs = this.codebooks();
    let defaultSlug = '';
    try {
      const stored = localStorage.getItem(LAST_CB_STORAGE_KEY) ?? '';
      if (stored && cbs.some((c) => String(c['slug']) === stored)) defaultSlug = stored;
    } catch { /* ignore */ }
    if (!defaultSlug && cbs.length > 0) defaultSlug = String(cbs[0]['slug']);
    const lines = ev.line ? [ev.line, ev.endLine && ev.endLine >= ev.line ? ev.endLine : ev.line] : null;
    this.claimDraft.set(null);
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
    this.codeFilter.set('');
    this.codeDraft.set({
      sourceId: String(sel['id']),
      text: ev.text,
      page: ev.page,
      lines,
      speaker: ev.speaker ?? '',
      mode: 'existing',
      codebookSlug: defaultSlug,
      codeId: '',
      tier1: '',
      tier2: '',
      tier3: '',
      definition: '',
      note: '',
    });
    if (defaultSlug) void this.loadDraftCodebook(defaultSlug);
    queueMicrotask(() => this.hostHooks?.focusCodeFilter?.());
  }

  private async loadDraftCodebook(slug: string): Promise<void> {
    const seq = ++this.draftCodebookSeq;
    const res = await this.api.client.GET('/api/codebooks/{ref}', { params: { path: { ref: slug } } });
    if (seq !== this.draftCodebookSeq) return;
    const curDraft = this.codeDraft();
    if (!curDraft || curDraft.codebookSlug !== slug) return;
    if (res.data) {
      const cb = res.data as Record<string, unknown>;
      this.draftCodebookDetail.set(cb);
      const leaves = ((cb['nodes'] as Record<string, unknown>[] | undefined) ?? []).filter(
        (n) => Boolean(n['is_leaf']) && String(n['check_state'] ?? '') !== 'rejected',
      );
      let preferredId = '';
      try {
        const lastCode = localStorage.getItem(`${LAST_CODE_STORAGE_PREFIX}${slug}`) ?? '';
        if (lastCode && leaves.some((n) => String(n['id']) === lastCode)) preferredId = lastCode;
      } catch { /* ignore */ }
      if (!preferredId && leaves.length > 0) preferredId = String(leaves[0]['id']);
      this.codeDraft.update((d) => {
        if (!d || d.codebookSlug !== slug) return d;
        return { ...d, codeId: preferredId, mode: leaves.length > 0 ? d.mode : 'new' };
      });
      queueMicrotask(() => this.hostHooks?.focusCodeFilter?.());
    }
  }

  onCodeDraftCodebookChange(slug: string): void {
    try { localStorage.setItem(LAST_CB_STORAGE_KEY, slug); } catch { /* ignore */ }
    this.codeFilter.set('');
    this.codeDraft.update((d) => (d ? { ...d, codebookSlug: slug, codeId: '' } : null));
    if (slug) void this.loadDraftCodebook(slug);
  }

  onCodeFilterChange(val: string): void {
    this.codeFilter.set(val);
    const filtered = this.filteredDraftLeafCodes();
    const curId = this.codeDraft()?.codeId ?? '';
    if (filtered.length > 0 && !filtered.some((n) => String(n['id']) === curId)) {
      this.setCodeDraftField('codeId', String(filtered[0]['id']));
    }
  }

  onCodeFilterKeydown(ev: KeyboardEvent, sel: Record<string, unknown>): void {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      const filtered = this.filteredDraftLeafCodes();
      if (filtered.length > 0) {
        if (!filtered.some((n) => String(n['id']) === this.codeDraft()?.codeId)) {
          this.setCodeDraftField('codeId', String(filtered[0]['id']));
        }
        void this.submitCodeDraft(sel);
      }
    }
  }

  setCodeDraftField<K extends keyof CodeDraft>(key: K, value: CodeDraft[K]): void {
    this.codeDraft.update((d) => (d ? { ...d, [key]: value } : null));
  }

  closeCodeDraft(): void {
    this.codeFilter.set('');
    this.codeDraft.set(null);
  }

  onCodeDraftKeydown(ev: KeyboardEvent, sel: Record<string, unknown>): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.submitCodeDraft(sel);
    }
  }

  async submitCodeDraft(sel: Record<string, unknown>): Promise<void> {
    const d = this.codeDraft();
    if (!d || !d.codebookSlug || this.savingCodeDraft()) return;
    try {
      localStorage.setItem(LAST_CB_STORAGE_KEY, d.codebookSlug);
      if (d.mode === 'existing' && d.codeId) {
        localStorage.setItem(`${LAST_CODE_STORAGE_PREFIX}${d.codebookSlug}`, d.codeId);
      }
    } catch { /* ignore */ }
    const newPath = d.mode === 'new' ? [d.tier1, d.tier2, d.tier3].map((s) => s.trim()).filter(Boolean) : undefined;
    await runMutation({
      busy: this.savingCodeDraft,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/codebooks/{ref}/assignments', {
          params: { path: { ref: d.codebookSlug } },
          body: {
            source_id: String(sel['id']),
            text: d.text,
            code_id: d.mode === 'existing' ? d.codeId : undefined,
            new_path: newPath,
            definition: d.mode === 'new' ? d.definition.trim() : '',
            page: d.page,
            lines: d.lines,
            speaker: d.speaker,
            note: d.note.trim(),
          },
        }),
      okMsg: 'Passage coded',
      errMsg: 'Could not assign code',
      onSuccess: async () => {
        const startSourceId = String(sel['id'] ?? '');
        const curSourceId = String(this.selected()?.['id'] ?? this.loadedSourceId ?? '');
        if (curSourceId && curSourceId !== startSourceId) return;
        this.codeFilter.set('');
        this.codeDraft.set(null);
        this.panelOpen.set(true);
        this.readerTab.set('codes');
        await this.invokeRefreshReaderPanels(startSourceId);
      },
    });
  }

  jumpToCodeAssignment(ca: Record<string, unknown>): void {
    const lines = ca['lines'] as number[] | null | undefined;
    const rects = Array.isArray(ca['rects']) ? (ca['rects'] as number[][]).filter((r) => Array.isArray(r) && r.length >= 4) : [];
    const quote = String(ca['quote_text'] ?? '');
    if (Array.isArray(lines) && lines.length > 0) {
      this.viewerJump.set({ line: Number(lines[0]), quote: quote || undefined, seq: ++this.jumpSeq });
    } else if (ca['page']) {
      this.viewerJump.set({
        page: Number(ca['page']),
        rects: rects.length > 0 ? rects : undefined,
        quote: quote || undefined,
        seq: ++this.jumpSeq,
      });
    }
  }

  formatCodeLoc(ca: Record<string, unknown>): string {
    const lines = ca['lines'] as number[] | null | undefined;
    if (Array.isArray(lines) && lines.length > 0) {
      return lines.length > 1 && lines[0] !== lines[lines.length - 1]
        ? `l. ${lines[0]}–${lines[lines.length - 1]}`
        : `l. ${lines[0]}`;
    }
    const ltype = String(ca['locator_type'] ?? 'page');
    if (ca['page'] && ltype === 'page') return formatPageRef(this.selected(), Number(ca['page']));
    if (ca['locator']) return String(ca['locator']);
    if (ca['page']) return formatPageRef(this.selected(), Number(ca['page']));
    return 'passage';
  }

  async checkReaderCode(ca: Record<string, unknown>, verdict: 'accept' | 'reject', sel: Record<string, unknown>): Promise<void> {
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/codebooks/{ref}/assignments/check', {
          params: { path: { ref: String(ca['codebook_id']) } },
          body: { items: [{ code_id: String(ca['code_id']), quote_id: String(ca['quote_id']) }], verdict, note: '' },
        }),
      okMsg: verdict === 'accept' ? 'Coding approved' : 'Coding rejected',
      errMsg: 'Action failed',
      onSuccess: async () => {
        await this.invokeRefreshReaderPanels(String(sel['id']));
      },
    });
  }

  async unassignReaderCode(ca: Record<string, unknown>, sel: Record<string, unknown>): Promise<void> {
    const res = await this.api.client.DELETE('/api/codebooks/{ref}/assignments', {
      params: {
        path: { ref: String(ca['codebook_id']) },
        query: { code_id: String(ca['code_id']), quote_id: String(ca['quote_id']) },
      },
    });
    this.confirmUnassignCodeKey.set('');
    if (res.error) {
      this.toast.show(extractError(res.error, 'Could not unassign'), 'error');
      return;
    }
    await this.invokeRefreshReaderPanels(String(sel['id']));
    this.toast.show('Unassigned code', 'info');
  }

  async runSourceAiCode(sel: Record<string, unknown>): Promise<void> {
    const cb = this.readerAiCodebook();
    if (!cb) return;
    const chosenModel = this.readerAiModel().trim();
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/jobs', {
          body: {
            cmd: 'code',
            text: `${cb} --mode ${this.readerAiMode()} --source ${String(sel['slug'])}`,
            model: chosenModel || null,
          },
        }),
      okMsg: `Started /code (${this.readerAiMode()}) on ${String(sel['slug'])}${chosenModel ? ` (${chosenModel})` : ''}`,
      errMsg: 'Could not start /code',
    });
  }

  // ==================== FORMATTERS ====================
  sourcePageLabels(sel: Record<string, unknown>): string[] {
    return asStringList(sel['page_labels']);
  }

  describePageNumbering(sel: Record<string, unknown>): string {
    return describePageNumbering(sel);
  }

  hasPdfPageLabels(sel: Record<string, unknown>): boolean {
    return sourcePdfPageLabels(sel).length > 0;
  }

  formatRefPage(sel: Record<string, unknown>, pg: number): string {
    return formatPageRef(sel, pg);
  }

  setMetaPageAnchor(pdfPage: number, refPage: number): void {
    this.metaPageOffsetActive = true;
    this.metaPdfAnchor = Math.max(1, Math.floor(Number(pdfPage) || 1));
    this.metaRefAnchor = Math.max(1, Math.floor(Number(refPage) || 1));
  }

  clearMetaPageAnchor(): void {
    this.metaPageOffsetActive = false;
    this.metaPdfAnchor = 1;
    this.metaRefAnchor = 1;
  }

  readonly sourceFigures = sourceFigures;
  readonly sourceAuthors = sourceAuthors;
  readonly sourceCollections = sourceCollections;
  readonly sourceMetaLine = sourceMetaLine;
  readonly sourceShortSub = sourceShortSub;

  truncate(s: string, max: number): string {
    return truncateText(s, max, { trim: true });
  }
}

import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { ClaimSubmissionService } from '../../core/claim-submission.service';
import { DocChatController, toDocChatTarget } from '../../core/doc-chat';
import { EventsService, watchEventsJobEvents, watchEventsTables } from '../../core/events.service';
import {
  describePageNumbering,
  formatPageRef,
  sourcePdfPageLabels,
} from '../../core/page-labels';
import { ToastService } from '../../core/toast.service';
import {
  PROFILE_FIELD_OPTIONS,
  asStringList,
  extractError,
  kindLabel,
  readSplitPct,
  runMutation,
  truncateText,
} from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import {
  buildAnnotationJumpTarget,
  hasAnnotationComment,
} from '../../shared/annotations-overview.component';
import {
  SourceJumpTarget,
  SourceSelectionEvent,
} from '../../shared/source-viewer.component';
import { PaperClaimDraftController } from './paper-claim-draft.controller';
import { PaperCodingController } from './paper-coding.controller';
import { PaperReaderPanelsController } from './paper-reader-panels.controller';
import {
  ClaimDraft,
  ClaimKind,
  CodeDraft,
  DrawerKind,
  InboxDraft,
  PAPER_SPLIT_DEFAULT_PCT,
  PAPER_SPLIT_STORAGE_KEY,
  READER_PANEL_TABLES,
  ReaderTab,
  buildSourceClaimsSubtabs,
  filterValidRects,
  sourceCollections,
  sourceFigures,
  sourceMetaLine,
  sourceShortSub,
} from './papers-helpers';
import { PapersLibraryFilterController } from './papers-library-filter.controller';
import { PapersManagementController } from './papers-management.controller';
import { PapersUploadInboxController } from './papers-upload-inbox.controller';

export interface PapersHostHooks {
  /** Must synchronously delegate to `store.loadLibrary(includeInbox)` (before any `await`) so `suppressNextReaderRefresh` is consumed cleanly. */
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

  // Core shared datasets
  readonly sources = signal<Record<string, unknown>[]>([]);
  readonly loadingSources = signal(true);
  readonly libraryError = signal('');
  readonly allCollections = signal<Record<string, unknown>[]>([]);
  readonly allStudies = signal<Record<string, unknown>[]>([]);
  readonly codebooks = signal<Record<string, unknown>[]>([]);

  // Core reader shell state
  readonly selectedDetail = signal<Record<string, unknown> | null>(null);
  readonly page = signal(1);
  readonly viewerJump = signal<SourceJumpTarget | null>(null);
  readonly viewerRefreshTick = signal(0);
  readonly panelOpen = signal(true);
  readonly leftPanePct = signal<number>(readSplitPct(PAPER_SPLIT_STORAGE_KEY, PAPER_SPLIT_DEFAULT_PCT));
  readonly splitDragging = signal(false);
  readonly readerTab = signal<ReaderTab>('chat');
  readonly claimsSubtab = signal<string>('all');
  readonly moreMenuOpen = signal(false);
  readonly readerPanelError = signal('');
  readonly chatFocusTick = signal(0);
  readonly annotations = signal<Record<string, unknown>[]>([]);
  readonly sourceClaims = signal<Record<string, unknown>[]>([]);
  readonly sourceQuotes = signal<Record<string, unknown>[]>([]);
  readonly sourceMethods = signal<Record<string, unknown>[]>([]);
  readonly sourceVisualizations = signal<Record<string, unknown>[]>([]);
  readonly chatContextChips = computed(() => [] as string[]);

  // Internal lifecycle fields (exposed for host/test introspection)
  pendingDrawer: DrawerKind = null;
  loadedSourceId = '';
  inboxLoadedOnce = false;
  readerPanelSeq = 0;
  private destroyed = false;
  private lastAppliedQueryPageKey = '';
  private jumpSeq = 0;
  private librarySeq = 0;
  private inboxSeq = 0;
  private savedLibraryScrollTop = 0;
  private hadActiveSlug = false;
  private suppressNextReaderRefresh = false;

  readonly selected = computed<Record<string, unknown> | null>(() => {
    const slug = this.activeSlug();
    if (!slug) return null;
    const det = this.selectedDetail();
    if (det && (String(det['slug']) === slug || String(det['id']) === slug)) return det;
    return this.sources().find((s) => String(s['slug']) === slug || String(s['id']) === slug) ?? null;
  });

  readonly commentedAnnotationsCount = computed(() =>
    this.annotations().reduce((n, a) => n + (hasAnnotationComment(a) ? 1 : 0), 0),
  );

  // ==================== COMPOSED CONTROLLERS ====================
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
      this.mgmt.closeExtractMenu();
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

  private readonly libFilter = new PapersLibraryFilterController({
    api: this.api,
    toast: this.toast,
    ws: this.ws,
    getSources: () => this.sources(),
    getAllCollections: () => this.allCollections(),
    isDestroyed: () => this.destroyed,
    loadLibrary: (includeInbox, refreshReader) => this.invokeLoadLibrary(includeInbox, refreshReader),
    focusAddColName: () => this.hostHooks?.focusAddColName?.(),
    navigatePaperAtPage: (slug, page, kind) => this.navigatePaperAtPage(slug, page, kind),
  });

  private readonly uploadCtrl = new PapersUploadInboxController({
    api: this.api,
    toast: this.toast,
    ws: this.ws,
    getAllCollections: () => this.allCollections(),
    loadLibrary: (includeInbox, refreshReader) => this.invokeLoadLibrary(includeInbox, refreshReader),
  });

  private readonly mgmt = new PapersManagementController({
    api: this.api,
    toast: this.toast,
    ws: this.ws,
    getSelected: () => this.selected(),
    getSelectedDetail: () => this.selectedDetail(),
    setSelectedDetail: (v) => this.selectedDetail.set(v),
    updateSelectedDetail: (fn) => this.selectedDetail.update(fn),
    getSources: () => this.sources(),
    updateSources: (fn) => this.sources.update(fn),
    getVisibleSelectedIds: () => this.libFilter.visibleSelectedIds(),
    removeSelectedIds: (ids) => this.libFilter.removeSelectedIds(ids),
    getActiveSlug: () => this.activeSlug(),
    getLoadedSourceId: () => this.loadedSourceId,
    isReaderActiveFor: (sid, oldSlug) => this.isReaderActiveFor(sid, oldSlug),
    isTranscript: (sel) => this.isTranscript(sel),
    closeSiblingMenus: () => {
      this.moreMenuOpen.set(false);
      this.docChat.closeHistory();
    },
    clearRowMenu: () => this.libFilter.rowMenuId.set(''),
    clearBulkColMenu: () => this.libFilter.bulkColOpen.set(false),
    loadLibrary: (includeInbox, refreshReader) => this.invokeLoadLibrary(includeInbox, refreshReader),
    refreshReaderPanels: (sid) => this.invokeRefreshReaderPanels(sid),
    backToLibrary: () => this.backToLibrary(),
    navigateSlug: (slug) => this.router.navigate(['/sources', slug], { replaceUrl: true }),
  });

  private readonly panels = new PaperReaderPanelsController({
    api: this.api,
    toast: this.toast,
    ws: this.ws,
    claimSubmit: this.claimSubmit,
    getSelected: () => this.selected(),
    getAllStudies: () => this.allStudies(),
    getSourceClaims: () => this.sourceClaims(),
    getSourceQuotes: () => this.sourceQuotes(),
    setClaimsSubtab: (tab) => this.claimsSubtab.set(tab),
    loadLibrary: (includeInbox, refreshReader) => this.invokeLoadLibrary(includeInbox, refreshReader),
    refreshReaderPanels: (sid) => this.invokeRefreshReaderPanels(sid),
  });

  private readonly claimDraftCtrl: PaperClaimDraftController = new PaperClaimDraftController({
    toast: this.toast,
    ws: this.ws,
    claimSubmit: this.claimSubmit,
    getSelected: () => this.selected(),
    getLoadedSourceId: () => this.loadedSourceId,
    getPage: () => this.page(),
    getChatSelection: () => this.docChat.selection(),
    getSelectableSourceQuotes: () => this.panels.selectableSourceQuotes(),
    getActiveAims: (sel) => this.panels.activeAims(sel),
    isTranscript: (sel) => this.isTranscript(sel),
    closeSiblingDraft: () => this.codingCtrl.closeCodeDraft(),
    setPanelOpen: (open) => this.panelOpen.set(open),
    setReaderTab: (tab) => this.readerTab.set(tab),
    refreshReaderPanels: (sid) => this.invokeRefreshReaderPanels(sid),
  });

  private readonly codingCtrl: PaperCodingController = new PaperCodingController({
    api: this.api,
    toast: this.toast,
    getSelected: () => this.selected(),
    getLoadedSourceId: () => this.loadedSourceId,
    getCodebooks: () => this.codebooks(),
    closeSiblingDraft: () => this.claimDraftCtrl.reset(),
    setPanelOpen: (open) => this.panelOpen.set(open),
    setReaderTab: (tab) => this.readerTab.set(tab),
    jumpViewer: (target) => this.jumpViewer(target),
    focusCodeFilter: () => this.hostHooks?.focusCodeFilter?.(),
    refreshReaderPanels: (sid) => this.invokeRefreshReaderPanels(sid),
  });

  // ==================== FORWARDED SIGNALS (PUBLIC STORE CONTRACT) ====================
  // Upload & Inbox
  readonly inbox = this.uploadCtrl.inbox;
  readonly dragOver = this.uploadCtrl.dragOver;
  readonly uploading = this.uploadCtrl.uploading;
  readonly uploadStatus = this.uploadCtrl.uploadStatus;
  readonly uploadKind = this.uploadCtrl.uploadKind;
  readonly stageToInbox = this.uploadCtrl.stageToInbox;
  readonly duplicateNotice = this.uploadCtrl.duplicateNotice;
  readonly uploadSummary = this.uploadCtrl.uploadSummary;
  readonly autoNamingActive = this.uploadCtrl.autoNamingActive;
  readonly inboxBusy = this.uploadCtrl.inboxBusy;
  readonly inboxRowBusy = this.uploadCtrl.inboxRowBusy;
  readonly expandedInboxId = this.uploadCtrl.expandedInboxId;

  // Library Filter / Search / Selection / Bulk
  readonly searchQuery = this.libFilter.searchQuery;
  readonly kindFilter = this.libFilter.kindFilter;
  readonly activeCollections = this.libFilter.activeCollections;
  readonly colMatchMode = this.libFilter.colMatchMode;
  readonly searchMode = this.libFilter.searchMode;
  readonly fullTextLoading = this.libFilter.fullTextLoading;
  readonly fullTextContext = this.libFilter.fullTextContext;
  readonly fullTextRan = this.libFilter.fullTextRan;
  readonly fullTextQuery = this.libFilter.fullTextQuery;
  readonly fullTextMode = this.libFilter.fullTextMode;
  readonly fullTextHitCount = this.libFilter.fullTextHitCount;
  readonly fullTextCapped = this.libFilter.fullTextCapped;
  readonly fullTextHitsBySource = this.libFilter.fullTextHitsBySource;
  readonly fullTextOrder = this.libFilter.fullTextOrder;
  readonly filtersOpen = this.libFilter.filtersOpen;
  readonly sortBy = this.libFilter.sortBy;
  readonly activeVenues = this.libFilter.activeVenues;
  readonly yearMin = this.libFilter.yearMin;
  readonly yearMax = this.libFilter.yearMax;
  readonly authorFilter = this.libFilter.authorFilter;
  readonly typeFilter = this.libFilter.typeFilter;
  readonly metadataOwnerFilter = this.libFilter.metadataOwnerFilter;
  readonly unassignedOnly = this.libFilter.unassignedOnly;
  readonly standardizingVenues = this.libFilter.standardizingVenues;
  readonly startingBulkSuggest = this.libFilter.startingBulkSuggest;
  readonly localBulkSuggestJobId = this.libFilter.localBulkSuggestJobId;
  readonly bulkMatchProgress = this.libFilter.bulkMatchProgress;
  readonly activeBulkSuggestJob = this.libFilter.activeBulkSuggestJob;
  readonly bulkSuggestingCols = this.libFilter.bulkSuggestingCols;
  readonly addColOpen = this.libFilter.addColOpen;
  readonly addColPos = this.libFilter.addColPos;
  readonly addColError = this.libFilter.addColError;
  readonly bulkColOpen = this.libFilter.bulkColOpen;
  readonly bulkColPos = this.libFilter.bulkColPos;
  readonly bulkColFilter = this.libFilter.bulkColFilter;
  readonly selectedIds = this.libFilter.selectedIds;
  readonly rowMenuId = this.libFilter.rowMenuId;
  readonly rowMenuPos = this.libFilter.rowMenuPos;
  readonly venueFacets = this.libFilter.venueFacets;
  readonly allAuthors = this.libFilter.allAuthors;
  readonly allPaperTypes = this.libFilter.allPaperTypes;
  readonly sourceTypeSelectValue = this.libFilter.sourceTypeSelectValue;
  readonly activeFilterCount = this.libFilter.activeFilterCount;
  readonly hasAnyFilter = this.libFilter.hasAnyFilter;
  readonly filteredBulkCollections = this.libFilter.filteredBulkCollections;
  readonly filteredSources = this.libFilter.filteredSources;
  readonly visibleSelectedIds = this.libFilter.visibleSelectedIds;
  readonly hiddenSelectedCount = this.libFilter.hiddenSelectedCount;
  readonly allVisibleSelected = this.libFilter.allVisibleSelected;

  // Management Drawers, Delete Modal & Extract Popover
  readonly drawer = this.mgmt.drawer;
  readonly autoNameInspectMore = this.mgmt.autoNameInspectMore;
  readonly autoNamingId = this.mgmt.autoNamingId;
  readonly metaError = this.mgmt.metaError;
  readonly savingMeta = this.mgmt.savingMeta;
  readonly editColSelection = this.mgmt.editColSelection;
  readonly suggestedCols = this.mgmt.suggestedCols;
  readonly suggestingCols = this.mgmt.suggestingCols;
  readonly savingCols = this.mgmt.savingCols;
  readonly deletePlan = this.mgmt.deletePlan;
  readonly deletePlanError = this.mgmt.deletePlanError;
  readonly deleteCheckedIds = this.mgmt.deleteCheckedIds;
  readonly deleteModalSources = this.mgmt.deleteModalSources;
  readonly deleteModalPlans = this.mgmt.deleteModalPlans;
  readonly deleteModalLoading = this.mgmt.deleteModalLoading;
  readonly deleteModalError = this.mgmt.deleteModalError;
  readonly deleteModalCheckedIds = this.mgmt.deleteModalCheckedIds;
  readonly deleting = this.mgmt.deleting;
  readonly deleteModalItems = this.mgmt.deleteModalItems;
  readonly deleteModalStats = this.mgmt.deleteModalStats;
  readonly extractOpen = this.mgmt.extractOpen;
  readonly extractFor = this.mgmt.extractFor;
  readonly questions = this.mgmt.questions;
  readonly extractOnly = this.mgmt.extractOnly;
  readonly extractMode = this.mgmt.extractMode;
  readonly extractModel = this.mgmt.extractModel;
  readonly extractAddingCustomType = this.mgmt.extractAddingCustomType;
  readonly extractSavingCustomType = this.mgmt.extractSavingCustomType;
  readonly extractCustomTypeErr = this.mgmt.extractCustomTypeErr;
  readonly extractChanged = this.mgmt.extractChanged;

  // Reader Panels (Claims / Profile / Study / Coding)
  readonly claimDraft = this.claimDraftCtrl.claimDraft;
  readonly claimDiscardConfirm = this.claimDraftCtrl.claimDiscardConfirm;
  readonly savingClaimDraft = this.claimDraftCtrl.savingClaimDraft;
  readonly claimFocusTick = this.claimDraftCtrl.claimFocusTick;
  readonly addingCustomType = this.claimDraftCtrl.addingCustomType;
  readonly customTypeErr = this.claimDraftCtrl.customTypeErr;
  readonly addingAim = this.panels.addingAim;
  readonly savingAim = this.panels.savingAim;
  readonly newAimFocusTick = this.panels.newAimFocusTick;
  readonly describingFigures = this.panels.describingFigures;
  readonly describingFigId = this.panels.describingFigId;
  readonly editingStudy = this.panels.editingStudy;
  readonly editingProfileField = this.panels.editingProfileField;
  readonly rejectingProfileField = this.panels.rejectingProfileField;
  readonly rejectingClaimId = this.panels.rejectingClaimId;
  readonly rejectingAimId = this.panels.rejectingAimId;
  readonly rejectingCoverage = this.panels.rejectingCoverage;
  readonly addingQuoteForClaimId = this.panels.addingQuoteForClaimId;
  readonly savingClaimQuote = this.panels.savingClaimQuote;
  readonly selectableSourceQuotes = this.panels.selectableSourceQuotes;
  readonly passageGroups = this.panels.passageGroups;
  readonly codeDraft = this.codingCtrl.codeDraft;
  readonly codeFilter = this.codingCtrl.codeFilter;
  readonly savingCodeDraft = this.codingCtrl.savingCodeDraft;
  readonly draftCodebookDetail = this.codingCtrl.draftCodebookDetail;
  readonly sourceCodes = this.codingCtrl.sourceCodes;
  readonly confirmUnassignCodeKey = this.codingCtrl.confirmUnassignCodeKey;
  readonly readerAiCodebook = this.codingCtrl.readerAiCodebook;
  readonly readerAiMode = this.codingCtrl.readerAiMode;
  readonly readerAiModel = this.codingCtrl.readerAiModel;
  readonly activeSourceCodes = this.codingCtrl.activeSourceCodes;
  readonly viewerCodedLines = this.codingCtrl.viewerCodedLines;
  readonly draftLeafCodes = this.codingCtrl.draftLeafCodes;
  readonly filteredDraftLeafCodes = this.codingCtrl.filteredDraftLeafCodes;
  readonly selectedDraftLeafDef = this.codingCtrl.selectedDraftLeafDef;

  // Forwarded mutable template/test form properties
  get uploadCollectionsText(): string { return this.uploadCtrl.uploadCollectionsText; }
  set uploadCollectionsText(v: string) { this.uploadCtrl.uploadCollectionsText = v; }
  get uploadStudyText(): string { return this.uploadCtrl.uploadStudyText; }
  set uploadStudyText(v: string) { this.uploadCtrl.uploadStudyText = v; }
  get newColName(): string { return this.libFilter.newColName; }
  set newColName(v: string) { this.libFilter.newColName = v; }
  get newColDesc(): string { return this.libFilter.newColDesc; }
  set newColDesc(v: string) { this.libFilter.newColDesc = v; }
  get extractRq(): string { return this.mgmt.extractRq; }
  set extractRq(v: string) { this.mgmt.extractRq = v; }
  get extractNewRq(): string { return this.mgmt.extractNewRq; }
  set extractNewRq(v: string) { this.mgmt.extractNewRq = v; }
  get extractNewCustomTypeName(): string { return this.mgmt.extractNewCustomTypeName; }
  set extractNewCustomTypeName(v: string) { this.mgmt.extractNewCustomTypeName = v; }
  get extractNewCustomTypeDesc(): string { return this.mgmt.extractNewCustomTypeDesc; }
  set extractNewCustomTypeDesc(v: string) { this.mgmt.extractNewCustomTypeDesc = v; }
  get metaTitle(): string { return this.mgmt.metaTitle; }
  set metaTitle(v: string) { this.mgmt.metaTitle = v; }
  get metaAuthors(): string { return this.mgmt.metaAuthors; }
  set metaAuthors(v: string) { this.mgmt.metaAuthors = v; }
  get metaYear(): string { return this.mgmt.metaYear; }
  set metaYear(v: string) { this.mgmt.metaYear = v; }
  get metaVenue(): string { return this.mgmt.metaVenue; }
  set metaVenue(v: string) { this.mgmt.metaVenue = v; }
  get metaDoi(): string { return this.mgmt.metaDoi; }
  set metaDoi(v: string) { this.mgmt.metaDoi = v; }
  get metaSlug(): string { return this.mgmt.metaSlug; }
  set metaSlug(v: string) { this.mgmt.metaSlug = v; }
  get metaPageOffsetActive(): boolean { return this.mgmt.metaPageOffsetActive; }
  set metaPageOffsetActive(v: boolean) { this.mgmt.metaPageOffsetActive = v; }
  get metaPdfAnchor(): number { return this.mgmt.metaPdfAnchor; }
  set metaPdfAnchor(v: number) { this.mgmt.metaPdfAnchor = v; }
  get metaRefAnchor(): number { return this.mgmt.metaRefAnchor; }
  set metaRefAnchor(v: number) { this.mgmt.metaRefAnchor = v; }
  get newCustomTypeName(): string { return this.claimDraftCtrl.newCustomTypeName; }
  set newCustomTypeName(v: string) { this.claimDraftCtrl.newCustomTypeName = v; }
  get newCustomTypeDesc(): string { return this.claimDraftCtrl.newCustomTypeDesc; }
  set newCustomTypeDesc(v: string) { this.claimDraftCtrl.newCustomTypeDesc = v; }
  get newAimText(): string { return this.panels.newAimText; }
  set newAimText(v: string) { this.panels.newAimText = v; }
  get studyDraft(): Record<string, string> { return this.panels.studyDraft; }
  set studyDraft(v: Record<string, string>) { this.panels.studyDraft = v; }
  get editingProfileVal(): string { return this.panels.editingProfileVal; }
  set editingProfileVal(v: string) { this.panels.editingProfileVal = v; }
  get rejectProfileReason(): string { return this.panels.rejectProfileReason; }
  set rejectProfileReason(v: string) { this.panels.rejectProfileReason = v; }
  get rejectAimReason(): string { return this.panels.rejectAimReason; }
  set rejectAimReason(v: string) { this.panels.rejectAimReason = v; }
  get rejectCoverageReason(): string { return this.panels.rejectCoverageReason; }
  set rejectCoverageReason(v: string) { this.panels.rejectCoverageReason = v; }
  get rejectClaimReason(): string { return this.panels.rejectClaimReason; }
  set rejectClaimReason(v: string) { this.panels.rejectClaimReason = v; }
  get addClaimQuoteId(): string { return this.panels.addClaimQuoteId; }
  set addClaimQuoteId(v: string) { this.panels.addClaimQuoteId = v; }
  get addClaimQuoteText(): string { return this.panels.addClaimQuoteText; }
  set addClaimQuoteText(v: string) { this.panels.addClaimQuoteText = v; }

  constructor() {
    effect(() => {
      const cfg = this.ws.settings();
      if (!cfg) return;
      this.libFilter.syncSettings(cfg);
      this.uploadCtrl.syncSettings(cfg);
      this.mgmt.syncSettings(cfg);
    });

    effect(() => {
      const jobs = typeof this.ws.jobs === 'function' ? this.ws.jobs() : [];
      const activeBulk = this.libFilter.activeBulkSuggestJob();
      const autoNaming = this.uploadCtrl.autoNamingActive();
      untracked(() => {
        if (autoNaming) this.uploadCtrl.reconcileAutoNamingJobs(jobs);
        this.libFilter.reconcileBulkJobStatus(jobs, activeBulk);
      });
    });

    const onScroll = () => this.libFilter.closeFloatingMenus();
    if (typeof document !== 'undefined') {
      document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    }
    watchEventsJobEvents(this.events, (je) => {
      this.uploadCtrl.handleJobEvent(je.job_id, je.event);
      this.libFilter.handleJobEvent(je.job_id, je.event);
    });
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      if (typeof document !== 'undefined') {
        document.removeEventListener('scroll', onScroll, { capture: true });
      }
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
        this.clearReaderData();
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
          this.clearReaderData();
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
      this.jumpViewer(target);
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

  private clearReaderData(): void {
    ++this.readerPanelSeq;
    this.loadedSourceId = '';
    this.lastAppliedQueryPageKey = '';
    this.selectedDetail.set(null);
    this.readerPanelError.set('');
    this.sourceClaims.set([]);
    this.sourceQuotes.set([]);
    this.sourceMethods.set([]);
    this.sourceVisualizations.set([]);
    this.codingCtrl.sourceCodes.set([]);
    this.annotations.set([]);
    this.docChat.reset();
  }

  private jumpViewer(target: Omit<SourceJumpTarget, 'seq'>): void {
    this.viewerJump.set({ ...target, seq: ++this.jumpSeq });
  }

  private invokeLoadLibrary(includeInbox = true, refreshReader = true): Promise<void> {
    if (this.hostHooks?.loadLibrary) {
      this.suppressNextReaderRefresh = !refreshReader;
      try {
        return this.hostHooks.loadLibrary(includeInbox);
      } finally {
        this.suppressNextReaderRefresh = false;
      }
    }
    return this.loadLibrary(includeInbox, refreshReader);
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
    this.libFilter.closeFloatingMenus();
    this.mgmt.closeExtractMenu();
    this.moreMenuOpen.set(false);
    this.docChat.closeHistory();
  }

  handleEscape(ev: Event): void {
    if (this.mgmt.deleteModalSources().length > 0) {
      ev.preventDefault();
      this.mgmt.closeDeleteModal();
      return;
    }
    if (this.codingCtrl.codeDraft()) {
      ev.preventDefault();
      this.codingCtrl.closeCodeDraft();
      return;
    }
    if (this.claimDraftCtrl.addingCustomType()) {
      ev.preventDefault();
      this.claimDraftCtrl.cancelAddCustomType();
      return;
    }
    if (this.mgmt.extractAddingCustomType()) {
      ev.preventDefault();
      this.mgmt.cancelExtractAddCustomType();
      return;
    }
    if (this.claimDraftCtrl.claimDraft()) {
      ev.preventDefault();
      this.claimDraftCtrl.closeClaimDraft(false);
      return;
    }
    if (this.mgmt.drawer()) {
      ev.preventDefault();
      this.mgmt.drawer.set(null);
      this.mgmt.metaError.set('');
      return;
    }
    if (
      this.libFilter.rowMenuId() ||
      this.libFilter.addColOpen() ||
      this.libFilter.bulkColOpen() ||
      this.mgmt.extractOpen() ||
      this.moreMenuOpen() ||
      this.docChat.historyOpen() ||
      this.docChat.confirmDeleteId()
    ) {
      ev.preventDefault();
      this.closeAllMenus();
    }
  }

  // ==================== LIBRARY & READER LIFECYCLE ====================
  async loadLibrary(includeInbox = true, refreshReader = true): Promise<void> {
    const effectiveRefreshReader = this.suppressNextReaderRefresh ? false : refreshReader;
    this.suppressNextReaderRefresh = false;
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
        this.libFilter.pruneSelectionToValid(validIds);
        const det = this.selectedDetail();
        if (det && !validIds.has(String(det['id']))) {
          this.clearReaderData();
        }
      }
      if (cols.data) this.allCollections.set(cols.data as Record<string, unknown>[]);
      if (sts.data) this.allStudies.set(sts.data as Record<string, unknown>[]);
      if (cbs.data) {
        const list = cbs.data as Record<string, unknown>[];
        this.codebooks.set(list);
        this.codingCtrl.syncCodebooks(list);
      }
      if (inb && inb.data) {
        this.uploadCtrl.applyInboxItems(inb.data as Record<string, unknown>[]);
        this.inboxLoadedOnce = true;
      }
      this.loadingSources.set(false);
      if (effectiveRefreshReader) {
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
        this.uploadCtrl.applyInboxItems(inb.data as Record<string, unknown>[]);
        this.inboxLoadedOnce = true;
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
    this.libFilter.rowMenuId.set('');
    void this.router.navigate(['/sources', slug]);
  }

  openPaperWithDrawer(slug: string, kind: DrawerKind): void {
    this.captureLibraryScroll();
    this.libFilter.rowMenuId.set('');
    this.pendingDrawer = kind;
    void this.router.navigate(['/sources', slug]);
  }

  private navigatePaperAtPage(slug: string, page: unknown, kind = ''): void {
    this.captureLibraryScroll();
    const pg = Number(page);
    if (Number.isFinite(pg) && pg > 0) {
      const qp = kind === 'transcript' ? { line: Math.floor(pg) } : { page: Math.floor(pg) };
      void this.router.navigate(['/sources', slug], { queryParams: qp });
    } else {
      void this.router.navigate(['/sources', slug]);
    }
  }

  backToLibrary(): void {
    this.mgmt.drawer.set(null);
    void this.router.navigate(['/sources']);
  }

  async loadReaderSource(src: Record<string, unknown>): Promise<void> {
    const sid = String(src['id']);
    this.selectedDetail.set(src);
    const validSubtabs = buildSourceClaimsSubtabs({
      isTranscript: this.isTranscript(src),
      claims: [],
      aims: this.panels.paperQuestions(src),
      methods: [],
      quotes: [],
      figures: sourceFigures(src),
      customClaimTypes: this.ws.customClaimTypes(),
    });
    if (!validSubtabs.some((t) => t.id === this.claimsSubtab())) {
      this.claimsSubtab.set('all');
    }
    this.readerPanelError.set('');
    this.sourceClaims.set([]);
    this.sourceQuotes.set([]);
    this.sourceMethods.set([]);
    this.annotations.set([]);
    this.sourceVisualizations.set([]);
    this.panels.resetOnSourceChange();
    this.claimDraftCtrl.reset();
    this.codingCtrl.reset();
    this.mgmt.resetOnSourceChange();
    this.docChat.reset({ keepQueryChatKey: true });
    await this.invokeRefreshReaderPanels(sid);
    if (this.loadedSourceId !== sid) return;
    const queryEdit = this.queryParamMap()?.get('edit');
    if (this.pendingDrawer) {
      const target = this.pendingDrawer;
      this.pendingDrawer = null;
      this.mgmt.openDrawer(target, this.selectedDetail() ?? src);
    } else if (queryEdit === 'meta' || queryEdit === 'collections') {
      this.mgmt.openDrawer(queryEdit, this.selectedDetail() ?? src);
    } else {
      this.mgmt.drawer.set(null);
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
        this.codingCtrl.sourceCodes.set((d['assignments'] as Record<string, unknown>[] | undefined) ?? []);
      }
    } catch (err) {
      if (seq !== this.readerPanelSeq || this.loadedSourceId !== sourceId) return;
      this.readerPanelError.set(extractError(err, 'Could not load source panel data'));
    }
  }

  toggleMoreMenu(ev: Event): void {
    ev.stopPropagation();
    this.moreMenuOpen.update((v) => !v);
    this.mgmt.closeExtractMenu();
    this.docChat.closeHistory();
  }

  isTranscript(sel: Record<string, unknown>): boolean {
    return sel['kind'] === 'transcript';
  }

  // ==================== VIEWER & READER NAVIGATION ====================
  onViewerPageChange(pg: number): void {
    this.page.set(pg);
  }

  onViewerDiscuss(ev: SourceSelectionEvent, sel: Record<string, unknown>): void {
    this.docChat.selection.set(ev.text);
    this.panelOpen.set(true);
    this.openReaderChatTab(sel);
    this.chatFocusTick.update((n) => n + 1);
  }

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

  async refineFigureInReaderChat(slug: string, sel: Record<string, unknown>): Promise<void> {
    const ref = `viz:${slug}`;
    this.readerTab.set('chat');
    await this.docChat.ensureChat(sel);
    const cur = this.docChat.linkedRefs();
    if (!cur.includes(ref)) await this.docChat.onLinkedRefsChange([...cur, ref]);
    this.toast.show(`Linked ${ref} to Reader chat`, 'info');
  }

  jumpToAnnotation(ann: Record<string, unknown>): void {
    const target = buildAnnotationJumpTarget(ann, ++this.jumpSeq);
    if (target) this.viewerJump.set(target);
  }

  jumpToFigure(fig: Record<string, unknown>): void {
    const pg = Number(fig['page'] ?? 0);
    if (Number.isFinite(pg) && pg >= 1) {
      const quote = String(fig['label'] || fig['caption'] || '');
      this.jumpViewer({
        page: Math.floor(pg),
        rects: filterValidRects(fig['rects']),
        quote: quote || undefined,
      });
    }
  }

  jumpToQuote(sel: Record<string, unknown>, q: Record<string, unknown>): void {
    const line = Number((q['lines'] as number[] | null)?.[0] ?? 0);
    const page = Number(q['page'] ?? 0);
    if (line) {
      this.jumpViewer({ line, quote: String(q['text'] ?? '') });
    } else if (page) {
      this.jumpViewer({
        page,
        rects: filterValidRects(q['rects']),
        quote: String(q['text'] ?? ''),
      });
    } else {
      this.openQuoteCite(sel, q);
    }
  }

  openQuoteCite(sel: Record<string, unknown>, q: Record<string, unknown>): void {
    this.citeModal.openSource(String(sel['id']), {
      page: q['page'] ? Number(q['page']) : undefined,
      quote: String(q['text'] ?? ''),
    });
  }

  // ==================== FORWARDED METHODS ====================
  // Upload & Inbox
  onStageToggle(checked: boolean): void { this.uploadCtrl.onStageToggle(checked); }
  onFileSelect(ev: Event): void { this.uploadCtrl.onFileSelect(ev); }
  uploadFiles(files: File[]): Promise<void> { return this.uploadCtrl.uploadFiles(files); }
  inboxDraft(item: Record<string, unknown>): InboxDraft { return this.uploadCtrl.inboxDraft(item); }
  updateInboxDraft(item: Record<string, unknown>, field: keyof InboxDraft, val: string): void { this.uploadCtrl.updateInboxDraft(item, field, val); }
  toggleInboxPreview(id: string): void { this.uploadCtrl.toggleInboxPreview(id); }
  runInbox(fileNames: boolean): Promise<void> { return this.uploadCtrl.runInbox(fileNames); }
  fileInboxItem(item: Record<string, unknown>): Promise<void> { return this.uploadCtrl.fileInboxItem(item); }
  removeInboxItem(id: string): Promise<void> { return this.uploadCtrl.removeInboxItem(id); }

  // Library Filter / Search / Bulk
  setSearchMode(mode: 'filter' | 'fulltext'): void { this.libFilter.setSearchMode(mode); }
  onSearchInput(val: string): void { this.libFilter.onSearchInput(val); }
  onFullTextContextChange(val: boolean): void { this.libFilter.onFullTextContextChange(val); }
  runFullTextSearch(): Promise<void> { return this.libFilter.runFullTextSearch(); }
  clearFullTextSearch(): void { this.libFilter.clearFullTextSearch(); }
  fullTextHitsFor(sourceId: string): Record<string, unknown>[] { return this.libFilter.fullTextHitsFor(sourceId); }
  openPaperAtPage(slug: string, page: unknown, kind = ''): void { this.libFilter.openPaperAtPage(slug, page, kind); }
  toggleVenueFilter(venue: string): void { this.libFilter.toggleVenueFilter(venue); }
  onSourceTypeFilterChange(val: string): void { this.libFilter.onSourceTypeFilterChange(val); }
  clearAllFilters(): void { this.libFilter.clearAllFilters(); }
  clearEverythingFilters(): void { this.libFilter.clearEverythingFilters(); }
  standardizeAllVenues(): Promise<void> { return this.libFilter.standardizeAllVenues(); }
  stopBulkSuggestCollections(): void { this.libFilter.stopBulkSuggestCollections(); }
  runBulkSuggestCollections(): Promise<void> { return this.libFilter.runBulkSuggestCollections(); }
  toggleCollectionFilter(name: string): void { this.libFilter.toggleCollectionFilter(name); }
  toggleAddCol(ev: Event): void { this.libFilter.toggleAddCol(ev); }
  createCollection(): Promise<void> { return this.libFilter.createCollection(); }
  toggleSelectOne(id: string, checked: boolean): void { this.libFilter.toggleSelectOne(id, checked); }
  toggleSelectAllVisible(checked: boolean): void { this.libFilter.toggleSelectAllVisible(checked); }
  deselectHidden(): void { this.libFilter.deselectHidden(); }
  clearSelection(): void { this.libFilter.clearSelection(); }
  toggleBulkCol(ev: Event): void { this.libFilter.toggleBulkCol(ev); }
  bulkAddToCollection(colName: string): Promise<void> { return this.libFilter.bulkAddToCollection(colName); }
  runBulkVerify(blind: boolean): Promise<void> { return this.libFilter.runBulkVerify(blind); }
  toggleRowMenu(id: string, ev: Event): void { this.libFilter.toggleRowMenu(id, ev); }

  // Management Drawers & Extract
  closeExtractMenu(): void { this.mgmt.closeExtractMenu(); }
  toggleExtractMenu(ev: Event): void { this.mgmt.toggleExtractMenu(ev); }
  toggleExtractAddCustomType(): void { this.mgmt.toggleExtractAddCustomType(); }
  cancelExtractAddCustomType(): void { this.mgmt.cancelExtractAddCustomType(); }
  onExtractCustomTypeCreated(created: { slug: string }): void { this.mgmt.onExtractCustomTypeCreated(created); }
  saveExtractInlineCustomType(): Promise<void> { return this.mgmt.saveExtractInlineCustomType(); }
  toggleExtractOnly(key: string, checked: boolean): void { this.mgmt.toggleExtractOnly(key, checked); }
  extractTargets(sel: Record<string, unknown>) { return this.mgmt.extractTargets(sel); }
  extractDefaults(): string[] { return this.mgmt.extractDefaults(); }
  saveExtractDefaults(): void { this.mgmt.saveExtractDefaults(); }
  extractKeys(sel: Record<string, unknown>): string[] { return this.mgmt.extractKeys(sel); }
  extractModelPlaceholder(sel?: Record<string, unknown>): string { return this.mgmt.extractModelPlaceholder(sel); }
  startExtractFor(): void { this.mgmt.startExtractFor(); }
  runExtract(sel: Record<string, unknown>): Promise<void> { return this.mgmt.runExtract(sel); }
  openDrawer(kind: DrawerKind, sel: Record<string, unknown>): void { this.mgmt.openDrawer(kind, sel); }
  setMetaPageAnchor(pdfPage: number, refPage: number): void { this.mgmt.setMetaPageAnchor(pdfPage, refPage); }
  clearMetaPageAnchor(): void { this.mgmt.clearMetaPageAnchor(); }
  autoNameSource(src: Record<string, unknown>, inspectMore?: boolean): Promise<void> { return this.mgmt.autoNameSource(src, inspectMore); }
  saveMetadata(sel: Record<string, unknown>): Promise<void> { return this.mgmt.saveMetadata(sel); }
  toggleEditCol(name: string, checked: boolean): void { this.mgmt.toggleEditCol(name, checked); }
  suggestCollections(sel: Record<string, unknown>): Promise<void> { return this.mgmt.suggestCollections(sel); }
  saveSourceCollections(sel: Record<string, unknown>): Promise<void> { return this.mgmt.saveSourceCollections(sel); }
  retryDeletePlan(sel: Record<string, unknown>): void { this.mgmt.retryDeletePlan(sel); }
  deleteDirectItems(dp: Record<string, unknown>): Record<string, unknown>[] { return this.mgmt.deleteDirectItems(dp); }
  toggleDeleteItem(id: string, checked: boolean): void { this.mgmt.toggleDeleteItem(id, checked); }
  openDeleteSelected(): void { this.mgmt.openDeleteSelected(); }
  openDeleteModal(targets: Record<string, unknown>[]): Promise<void> { return this.mgmt.openDeleteModal(targets); }
  closeDeleteModal(): void { this.mgmt.closeDeleteModal(); }
  toggleDeleteModalItem(id: string, checked: boolean): void { this.mgmt.toggleDeleteModalItem(id, checked); }
  setDeleteModalPreset(preset: 'ai' | 'all' | 'none'): void { this.mgmt.setDeleteModalPreset(preset); }
  confirmDeleteModal(): Promise<void> { return this.mgmt.confirmDeleteModal(); }
  confirmDeleteSource(sel: Record<string, unknown>): Promise<void> { return this.mgmt.confirmDeleteSource(sel); }

  // Reader Panels (Claims / Profile / Study / Coding)
  claimKindOptions(sel: Record<string, unknown>) { return this.claimDraftCtrl.claimKindOptions(sel); }
  onViewerCreateClaim(ev: SourceSelectionEvent, sel: Record<string, unknown>): void { this.claimDraftCtrl.onViewerCreateClaim(ev, sel); }
  openClaimDraftFromChat(text: string, sel: Record<string, unknown>): void { this.claimDraftCtrl.openClaimDraftFromChat(text, sel); }
  openClaimDraftFromAnnotation(sel: Record<string, unknown>, ann: Record<string, unknown>): void { this.claimDraftCtrl.openClaimDraftFromAnnotation(sel, ann); }
  setClaimDraftQuoteId(quoteId: string): void { this.claimDraftCtrl.setClaimDraftQuoteId(quoteId); }
  setClaimDraftText(text: string): void { this.claimDraftCtrl.setClaimDraftText(text); }
  claimSupportsMultipleQuotes(kind: ClaimKind): boolean { return this.claimDraftCtrl.claimSupportsMultipleQuotes(kind); }
  addClaimDraftExtraQuote(): void { this.claimDraftCtrl.addClaimDraftExtraQuote(); }
  removeClaimDraftExtraQuote(index: number): void { this.claimDraftCtrl.removeClaimDraftExtraQuote(index); }
  setClaimDraftExtraQuoteId(index: number, quoteId: string): void { this.claimDraftCtrl.setClaimDraftExtraQuoteId(index, quoteId); }
  setClaimDraftExtraQuoteText(index: number, text: string): void { this.claimDraftCtrl.setClaimDraftExtraQuoteText(index, text); }
  setClaimDraftKind(kind: ClaimKind): void { this.claimDraftCtrl.setClaimDraftKind(kind); }
  setClaimDraftProfileField(profileField: string): void { this.claimDraftCtrl.setClaimDraftProfileField(profileField); }
  toggleAddCustomType(): void { this.claimDraftCtrl.toggleAddCustomType(); }
  cancelAddCustomType(): void { this.claimDraftCtrl.cancelAddCustomType(); }
  onClaimCustomTypeCreated(created: { slug: string }): void { this.claimDraftCtrl.onClaimCustomTypeCreated(created); }
  toggleClaimDraftAim(aimId: string, checked: boolean): void { this.claimDraftCtrl.toggleClaimDraftAim(aimId, checked); }
  isLabeledPassageKind(kind: ClaimKind): boolean { return this.claimDraftCtrl.isLabeledPassageKind(kind); }
  canSubmitClaimDraft(draft: ClaimDraft): boolean { return this.claimDraftCtrl.canSubmitClaimDraft(draft); }
  claimDraftActionLabel(kind: ClaimKind): string { return this.claimDraftCtrl.claimDraftActionLabel(kind); }
  claimHint(kind: ClaimKind): string { return this.claimDraftCtrl.claimHint(kind); }
  claimPlaceholder(kind: ClaimKind): string { return this.claimDraftCtrl.claimPlaceholder(kind); }
  setClaimDraftStatement(statement: string): void { this.claimDraftCtrl.setClaimDraftStatement(statement); }
  closeClaimDraft(force = false): void { this.claimDraftCtrl.closeClaimDraft(force); }
  onClaimDraftKeydown(ev: KeyboardEvent, sel: Record<string, unknown>): void { this.claimDraftCtrl.onClaimDraftKeydown(ev, sel); }
  submitClaimDraft(sel: Record<string, unknown>): Promise<void> { return this.claimDraftCtrl.submitClaimDraft(sel); }
  checkPassage(sel: Record<string, unknown>, id: string, verdict: 'accept' | 'reject'): Promise<void> { return this.panels.checkPassage(sel, id, verdict); }
  profileFieldQuote(sel: Record<string, unknown>, field: string): Record<string, unknown> | null { return this.panels.profileFieldQuote(sel, field); }
  studyOf(sel: Record<string, unknown>): Record<string, unknown> | null { return this.panels.studyOf(sel); }
  studyProfile(st: Record<string, unknown>): Record<string, string> { return this.panels.studyProfile(st); }
  startEditStudy(st: Record<string, unknown>): void { this.panels.startEditStudy(st); }
  saveStudy(st: Record<string, unknown>): Promise<void> { return this.panels.saveStudy(st); }
  profileField(sel: Record<string, unknown>, field: string): Record<string, unknown> | null { return this.panels.profileField(sel, field); }
  startEditProfile(sel: Record<string, unknown>, field: string): void { this.panels.startEditProfile(sel, field); }
  saveProfileField(sel: Record<string, unknown>, field: string): Promise<void> { return this.panels.saveProfileField(sel, field); }
  approveProfileField(sel: Record<string, unknown>, field: string): Promise<void> { return this.panels.approveProfileField(sel, field); }
  startRejectProfile(field: string): void { this.panels.startRejectProfile(field); }
  confirmRejectProfile(sel: Record<string, unknown>, field: string): Promise<void> { return this.panels.confirmRejectProfile(sel, field); }
  paperQuestions(sel: Record<string, unknown>): Record<string, unknown>[] { return this.panels.paperQuestions(sel); }
  activeAims(sel: Record<string, unknown>): Record<string, unknown>[] { return this.panels.activeAims(sel); }
  unlinkedAims(sel: Record<string, unknown>, item: Record<string, unknown>): Record<string, unknown>[] { return this.panels.unlinkedAims(sel, item); }
  openAddPaperAim(): void { this.panels.openAddPaperAim(); }
  describeFigures(sel: Record<string, unknown>, figId?: string, force = false): Promise<void> { return this.panels.describeFigures(sel, figId, force); }
  addPaperAim(sel: Record<string, unknown>): Promise<void> { return this.panels.addPaperAim(sel); }
  setAimLinks(sel: Record<string, unknown>, item: Record<string, unknown>, aimId: string, linked: boolean): Promise<void> { return this.panels.setAimLinks(sel, item, aimId, linked); }
  checkAim(sel: Record<string, unknown>, aimId: string, verdict: 'accept' | 'reject'): Promise<void> { return this.panels.checkAim(sel, aimId, verdict); }
  checkCoverage(sel: Record<string, unknown>, rqId: string, verdict: 'accept' | 'reject'): Promise<void> { return this.panels.checkCoverage(sel, rqId, verdict); }
  summaries(sel: Record<string, unknown>): Record<string, unknown>[] { return this.panels.summaries(sel); }
  rqCoverage(sel: Record<string, unknown>): Record<string, unknown>[] { return this.panels.rqCoverage(sel); }
  claimQuotes(item: Record<string, unknown>): Record<string, unknown>[] { return this.panels.claimQuotes(item); }
  openAddQuoteToClaim(itemId: string): void { this.panels.openAddQuoteToClaim(itemId); }
  closeAddQuoteToClaim(): void { this.panels.closeAddQuoteToClaim(); }
  availableQuotesForClaim(item: Record<string, unknown>): Record<string, unknown>[] { return this.panels.availableQuotesForClaim(item); }
  canRemoveQuoteFromClaim(item: Record<string, unknown>, quote: Record<string, unknown>): boolean { return this.panels.canRemoveQuoteFromClaim(item, quote); }
  addQuoteToExistingClaim(sel: Record<string, unknown>, item: Record<string, unknown>): Promise<void> { return this.panels.addQuoteToExistingClaim(sel, item); }
  removeQuoteFromExistingClaim(sel: Record<string, unknown>, item: Record<string, unknown>, quoteId: string): Promise<void> { return this.panels.removeQuoteFromExistingClaim(sel, item, quoteId); }
  openObjections(item: Record<string, unknown>): Record<string, unknown>[] { return this.panels.openObjections(item); }
  approveClaim(item: Record<string, unknown>): Promise<void> { return this.panels.approveClaim(item); }
  passagesOf(method: Record<string, unknown>): Record<string, unknown>[] { return this.panels.passagesOf(method); }
  critiquesOf(item: Record<string, unknown>): Record<string, unknown>[] { return this.panels.critiquesOf(item); }
  uncheckedClaimIds(): string[] { return this.panels.uncheckedClaimIds(); }
  startRejectClaim(itemId: string): void { this.panels.startRejectClaim(itemId); }
  confirmRejectClaim(itemId: string): Promise<void> { return this.panels.confirmRejectClaim(itemId); }
  runSourceVerify(sel: Record<string, unknown>, blind: boolean): Promise<void> { return this.panels.runSourceVerify(sel, blind); }
  onViewerCode(ev: SourceSelectionEvent, sel: Record<string, unknown>): void { this.codingCtrl.onViewerCode(ev, sel); }
  onCodeDraftCodebookChange(slug: string): void { this.codingCtrl.onCodeDraftCodebookChange(slug); }
  onCodeFilterChange(val: string): void { this.codingCtrl.onCodeFilterChange(val); }
  onCodeFilterKeydown(ev: KeyboardEvent, sel: Record<string, unknown>): void { this.codingCtrl.onCodeFilterKeydown(ev, sel); }
  setCodeDraftField<K extends keyof CodeDraft>(key: K, value: CodeDraft[K]): void { this.codingCtrl.setCodeDraftField(key, value); }
  closeCodeDraft(): void { this.codingCtrl.closeCodeDraft(); }
  onCodeDraftKeydown(ev: KeyboardEvent, sel: Record<string, unknown>): void { this.codingCtrl.onCodeDraftKeydown(ev, sel); }
  submitCodeDraft(sel: Record<string, unknown>): Promise<void> { return this.codingCtrl.submitCodeDraft(sel); }
  jumpToCodeAssignment(ca: Record<string, unknown>): void { this.codingCtrl.jumpToCodeAssignment(ca); }
  formatCodeLoc(ca: Record<string, unknown>): string { return this.codingCtrl.formatCodeLoc(ca); }
  checkReaderCode(ca: Record<string, unknown>, verdict: 'accept' | 'reject', sel: Record<string, unknown>): Promise<void> { return this.codingCtrl.checkReaderCode(ca, verdict, sel); }
  unassignReaderCode(ca: Record<string, unknown>, sel: Record<string, unknown>): Promise<void> { return this.codingCtrl.unassignReaderCode(ca, sel); }
  runSourceAiCode(sel: Record<string, unknown>): Promise<void> { return this.codingCtrl.runSourceAiCode(sel); }

  // ==================== FORMATTERS ====================
  quoteLocLabel(q: Record<string, unknown>): string {
    const lines = q['lines'] as number[] | null | undefined;
    if (Array.isArray(lines) && lines.length > 0) {
      return lines.length > 1 && lines[1] !== lines[0] ? `l. ${lines[0]}–${lines[1]}` : `l. ${lines[0]}`;
    }
    if (q['page']) return formatPageRef(this.selected(), Number(q['page']));
    if (q['locator']) return String(q['locator']);
    return '';
  }

  sourcePageLabels(sel: Record<string, unknown>): string[] { return asStringList(sel['page_labels']); }
  describePageNumbering(sel: Record<string, unknown>): string { return describePageNumbering(sel); }
  hasPdfPageLabels(sel: Record<string, unknown>): boolean { return sourcePdfPageLabels(sel).length > 0; }
  formatRefPage(sel: Record<string, unknown>, pg: number): string { return formatPageRef(sel, pg); }

  readonly sourceFigures = sourceFigures;
  readonly sourceCollections = sourceCollections;
  readonly sourceMetaLine = sourceMetaLine;
  readonly sourceShortSub = sourceShortSub;

  truncate(s: string, max: number): string {
    return truncateText(s, max, { trim: true });
  }
}

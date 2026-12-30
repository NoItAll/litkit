import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { ApiService, UploadError } from '../../core/api.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { DocChatController, toDocChatTarget } from '../../core/doc-chat';
import { EventsService, watchEventsJobEvents, watchEventsTables } from '../../core/events.service';
import {
  computePageOffset,
  describePageNumbering,
  formatPageRef,
  offsetToAnchorPair,
  sourcePdfPageLabels,
} from '../../core/page-labels';
import { ToastService } from '../../core/toast.service';
import {
  asRecord,
  asStringList,
  extractError,
  readSplitPct,
  runMutation,
  shortModelName,
  slugify,
  truncateText,
} from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import {
  buildAnnotationJumpTarget,
  hasAnnotationComment,
} from '../../shared/annotations-overview.component';
import { formatJobLiveEvent } from '../../shared/jobs-list.component';
import {
  SourceJumpTarget,
  SourceSelectionEvent,
} from '../../shared/source-viewer.component';
import {
  CheckTargetKey,
  CitationViewMode,
  CriterionSaveState,
  DocType,
  FindingCategory,
  FindingQuoteEntry,
  GRADING_SPLIT_DEFAULT_PCT,
  GRADING_SPLIT_STORAGE_KEY,
  GradeStatusFilter,
  LAST_DOCTYPE_KEY,
  LAST_RUBRIC_KEY,
  PRESET_RUBRIC_DEFS,
  RubricCriterionRow,
  VALID_DOC_TYPES,
  WorkbenchTab,
  buildRubricCriteriaFromRows,
  categoryLabel,
  countRubricUsage,
  criterionRowStatus,
  docTypeLabel,
  extractFindingJumpLocator,
  extractFindingQuoteJumpLocator,
  filterVerifiableCitationIds,
  findRubricCollision,
  findingQuotes,
  isCitationVerifiable,
  isOffScaleMark,
  nextUniqueRubricSlug,
  parseAnnotationLine,
  parseBulkCriteriaText,
  readGradingSession,
  readStoredPreference,
  rubricCriteria,
  rubricScale,
  titleFromFilename,
  writeGradingSession,
  writeStoredPreference,
} from './grading-helpers';

export interface GradingDomHooks {
  scrollRubricForm?: () => void;
  getViewerCurrentLineHint?: () => number | null;
  resolveViewerVisualLine?: (page: number | null, rects: number[][] | undefined, quote: string) => number | null;
}

@Injectable()
export class GradingStore {
  readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  readonly toast = inject(ToastService);
  readonly ws = inject(WorkspaceStateService);
  readonly cite = inject(CiteModalService);

  readonly splitStorageKey = GRADING_SPLIT_STORAGE_KEY;
  readonly splitDefaultPct = GRADING_SPLIT_DEFAULT_PCT;
  readonly stringList = asStringList;
  readonly truncate = truncateText;
  readonly docTypeLabel = docTypeLabel;
  readonly categoryLabel = categoryLabel;
  readonly rubricScale = rubricScale;
  readonly rubricCriteria = rubricCriteria;
  readonly findingQuotes = findingQuotes;

  private domHooks: GradingDomHooks | null = null;
  bindDomHooks(hooks: GradingDomHooks): void {
    this.domHooks = hooks;
  }

  private readonly paramMap = toSignal(this.route.paramMap);
  private readonly urlSegs = toSignal(this.route.url);

  readonly isRubricsRoute = computed(() => (this.urlSegs() ?? []).some((s) => s.path === 'rubrics'));
  readonly activeSlug = computed(() => (this.isRubricsRoute() ? '' : (this.paramMap()?.get('slug') ?? '')));

  readonly gradingPermissions = computed(() =>
    this.ws.permissions().filter((p) => Boolean(p['is_grading'])),
  );
  readonly gradingQuestions = computed(() =>
    this.ws.questions().filter((q) => Boolean(q['is_grading'])),
  );
  readonly dossierJobs = signal<Record<string, unknown>[]>([]);
  readonly runningDossierJobsCount = computed(
    () => this.dossierJobs().filter((j) => j['status'] === 'running').length,
  );
  readonly jobLiveMap = signal<Record<string, string>>({});
  private dossierJobsSeq = 0;

  // List & Rubric state
  readonly dossiers = signal<Record<string, unknown>[]>([]);
  readonly rubrics = signal<Record<string, unknown>[]>([]);
  readonly loading = signal(false);
  readonly listLoading = signal(true);
  readonly listLoadedOnce = signal(false);
  readonly listError = signal('');
  readonly rubricsError = signal('');
  readonly saving = signal(false);
  readonly searchQuery = signal('');
  readonly typeFilter = signal<'all' | DocType>('all');
  readonly gradeFilter = signal<GradeStatusFilter>('all');
  readonly createOpen = signal(false);

  newTitle = '';
  newDocType: DocType = 'expose';
  newDraftLabel = '';
  newRubricId = '';
  newFollowsId = '';
  newBodyFile: File | null = null;

  quickDocType: Exclude<DocType, 'artifacts'> = (() => {
    const saved = readStoredPreference(LAST_DOCTYPE_KEY);
    return saved === 'expose' || saved === 'thesis' || saved === 'manuscript' || saved === 'other'
      ? saved
      : 'expose';
  })();
  readonly quickRubricId = signal(readStoredPreference(LAST_RUBRIC_KEY));
  quickDraftLabel = '';
  readonly dossierDragOver = signal(false);
  readonly batchUploading = signal(false);
  readonly batchUploadStatus = signal('');
  readonly dossierUploadSummary = signal<{
    created: Array<{ title: string; slug: string }>;
    failures: Array<{ filename: string; reason: string }>;
  } | null>(null);

  // Rubric editor & inline delete confirmations
  readonly rubricFormOpen = signal(false);
  readonly confirmDeleteRubricId = signal('');
  readonly confirmDeleteDossierSlug = signal('');
  readonly deletingDossierSlug = signal('');
  readonly confirmDeleteAttId = signal('');
  readonly deletingAttId = signal('');
  readonly confirmDeleteFindingId = signal('');
  readonly deletingFindingId = signal('');
  readonly pendingPresetCollision = signal('');
  readonly rubricFormCollision = signal<Record<string, unknown> | null>(null);
  readonly confirmSaveInUseRubric = signal(false);
  readonly rubricFormError = signal('');
  editingRubricSlug = '';
  readonly editingRubricId = signal('');
  private editingRubricOrigScale = '';
  private editingRubricOrigKeys = '';
  rbTitle = '';
  rbScaleText = '1.0, 1.3, 1.7, 2.0, 2.3, 2.7, 3.0, 3.3, 3.7, 4.0, 5.0';
  rbCriteriaText = '';
  rbCriteriaRows: RubricCriterionRow[] = [{ key: '', label: '', description: '' }];

  // Inline rubric creator on Grade tab
  readonly inlineRubricOpen = signal(false);
  inlineRbTitle = '';
  inlineRbScale = '1.0, 1.3, 1.7, 2.0, 2.3, 2.7, 3.0, 3.3, 3.7, 4.0, 5.0';
  inlineRbRows: RubricCriterionRow[] = [{ key: '', label: '', description: '' }];

  // Workbench state
  readonly dossierData = signal<Record<string, unknown> | null>(null);
  readonly citationsData = signal<Record<string, unknown> | null>(null);
  readonly panelOpen = signal(true);
  readonly leftPanePct = signal<number>(readSplitPct(GRADING_SPLIT_STORAGE_KEY, GRADING_SPLIT_DEFAULT_PCT));
  readonly splitDragging = signal(false);
  readonly tab = signal<WorkbenchTab>('overview');
  readonly activeDocId = signal('');
  readonly annotations = signal<Record<string, unknown>[]>([]);
  readonly commentedAnnotationsCount = computed(() =>
    this.annotations().reduce((n, a) => n + (hasAnnotationComment(a) ? 1 : 0), 0),
  );
  readonly viewerJump = signal<SourceJumpTarget | null>(null);
  readonly viewerRefreshTick = signal(0);
  readonly viewerRemountTick = signal(0);
  readonly viewerPage = signal(1);
  readonly uploadingBody = signal(false);
  readonly confirmReplaceBody = signal(false);
  readonly pendingReplaceFile = signal<File | null>(null);
  readonly uploadingAtt = signal(false);
  readonly attachBarOpen = signal(false);
  attachKind = 'transcript';
  attachTitle = '';

  // Dossier meta & grade drafts
  metaTitle = '';
  metaAuthors = '';
  metaYear = '';
  metaVenue = '';
  metaDoi = '';
  metaDocType: DocType = 'manuscript';
  metaDraftLabel = '';
  metaFollowsId = '';
  metaPageOffsetActive = false;
  metaPdfAnchor = 1;
  metaRefAnchor = 1;
  overallGradeDraft = '';
  overallCommentDraft = '';
  readonly metaError = signal('');
  readonly autoNaming = signal(false);
  readonly metaDirty = signal(false);
  readonly gradeDirty = signal(false);
  private hydratedDossierSlug = '';
  readonly selectedRubricId = signal('');
  private readonly markDrafts = signal<Record<string, string>>({});
  private readonly commentDrafts = signal<Record<string, string>>({});
  readonly savingCriteria = signal<Set<string>>(new Set());
  private markSaveSeq: Record<string, number> = {};

  // Citations tab
  readonly citBusy = signal(false);
  readonly scanVerifyBusy = signal(false);
  readonly checkStarting = signal(false);
  readonly verifyingCitations = signal(false);
  readonly citView = signal<CitationViewMode>('refs');
  readonly citFilter = signal('');
  readonly selectedCitationIds = signal<Set<string>>(new Set());
  readonly citDragOver = signal(false);
  readonly citUploadingPapers = signal(false);
  readonly citUploadStatus = signal('');
  readonly presetSection = signal('');
  readonly dismissedMismatchIds = signal<Set<string>>(new Set());
  readonly dismissingMismatchId = signal('');

  // Findings tab
  readonly findingFilter = signal<FindingCategory>('all');
  readonly commentFormOpen = signal(false);
  readonly reviewNoteFocusTick = signal(0);
  readonly commentSaving = signal(false);
  newCommentCategory: Exclude<FindingCategory, 'all'> = 'quality';
  newCommentVerdict = 'note';
  newCommentPage: number | null = null;
  newCommentLine: number | null = null;
  newCommentSourceId = '';
  newCommentSourceLabel = '';
  newCommentQuote = '';
  newCommentText = '';
  readonly editingFindingId = signal('');
  readonly savingFindingNote = signal(false);
  readonly confirmDiscardFindingNote = signal(false);
  editingFindingNote = '';
  private editingFindingOrigNote = '';

  // Chat tab & Check popover
  readonly checkMenuOpen = signal(false);
  readonly checkSelected = signal<Set<CheckTargetKey>>(
    new Set(['quality', 'results', 'citations', 'materials', 'followup']),
  );
  readonly checkMode = signal<'search' | 'full'>('full');
  readonly checkModel = signal('');
  readonly docChat = new DocChatController({
    mode: 'manuscript',
    titlePrefix: 'Grading:',
    api: this.api,
    toast: this.toast,
    ws: this.ws,
    getContextKey: () => this.activeSlug(),
    getTargetSource: () => toDocChatTarget(this.asRecord(this.dossierData()?.['manuscript'])),
    getActiveDocId: () => String(this.activeDoc()?.['id'] ?? ''),
    getReaderContext: () => {
      const doc = this.activeDoc();
      return {
        sourceId: doc ? String(doc['id'] || '') : '',
        page: doc && Number(doc['pages'] || 0) > 0 ? this.viewerPage() : null,
        section: doc ? String(doc['title'] || doc['slug']) : '',
      };
    },
    quoteSelectionInContent: false,
    linkedRefsWhenLibraryOff: 'viz-only',
    contextPagesMode: 'byDoc',
    turnErrorFallback: 'Chat failed',
    onHistoryToggle: () => this.checkMenuOpen.set(false),
    clearSelectionOnNewChat: true,
    useFullBusyGuard: true,
    trimLabelEnd: true,
  });

  private jumpSeq = 0;
  private dossierSwitchSeq = 0;
  private dossierLoadSeq = 0;
  private citationsLoadSeq = 0;
  private citationPresetSeq = 0;
  private rubricSelectSeq = 0;
  private pendingRestorePageSlug = '';
  private shouldRestoreLastDossier = false;
  private bypassDeactivateConfirm = false;

  readonly gradedDossiersCount = computed(
    () => this.dossiers().filter((d) => Boolean(String(d['overall_grade'] ?? '').trim())).length,
  );

  readonly filteredDossiers = computed(() => {
    const q = this.searchQuery().trim().toLowerCase();
    const tf = this.typeFilter();
    const gf = this.gradeFilter();
    return this.dossiers().filter((d) => {
      if (tf !== 'all' && String(d['doc_type'] ?? 'manuscript') !== tf) return false;
      const isGraded = Boolean(String(d['overall_grade'] ?? '').trim());
      if (gf === 'graded' && !isGraded) return false;
      if (gf === 'ungraded' && isGraded) return false;
      if (!q) return true;
      const authors = asStringList(d['authors']).join(' ');
      return `${d['title'] ?? ''} ${d['slug'] ?? ''} ${d['draft_label'] ?? ''} ${authors} ${d['year'] ?? ''} ${d['venue'] ?? ''} ${d['doi'] ?? ''}`
        .toLowerCase()
        .includes(q);
    });
  });

  readonly otherDossiers = computed(() => {
    const curMsId = String(this.asRecord(this.dossierData()?.['manuscript'])['id'] ?? '');
    return this.dossiers().filter((d) => String(d['source_id'] ?? '') !== curMsId);
  });

  readonly nextUngradedDossier = computed(() => {
    const curSlug = this.activeSlug();
    if (!curSlug) return null;
    const ungraded = this.dossiers().filter(
      (d) => String(d['slug'] ?? '') !== curSlug && !String(d['overall_grade'] ?? '').trim(),
    );
    return ungraded[0] ?? null;
  });

  readonly editingRubricUsageCount = computed(() =>
    this.editingRubricId() ? countRubricUsage(this.editingRubricId(), this.dossiers()) : 0,
  );

  readonly attachments = computed(() => (this.dossierData()?.['attachments'] as Record<string, unknown>[] | undefined) ?? []);
  readonly findings = computed(() => (this.dossierData()?.['findings'] as Record<string, unknown>[] | undefined) ?? []);
  readonly rubricMarks = computed(() => (this.dossierData()?.['rubric_marks'] as Record<string, unknown>[] | undefined) ?? []);
  readonly followsInfo = computed(() => (this.dossierData()?.['follows'] as Record<string, unknown> | null | undefined) ?? null);

  readonly editingFinding = computed<Record<string, unknown> | null>(() => {
    const id = this.editingFindingId();
    if (!id) return null;
    return this.findings().find((f) => String(f['id']) === id) ?? null;
  });

  readonly activeDoc = computed<Record<string, unknown> | null>(() => {
    const dd = this.dossierData();
    if (!dd) return null;
    const ms = dd['manuscript'] as Record<string, unknown> | null | undefined;
    const atts = this.attachments();
    const wanted = this.activeDocId();
    if (wanted) {
      if (ms && String(ms['id']) === wanted && Boolean(ms['has_body'])) return ms;
      const hit = atts.find((a) => String(a['id']) === wanted);
      if (hit) return hit;
    }
    if (ms && Boolean(ms['has_body'])) return ms;
    return atts[0] ?? null;
  });

  readonly citationSummary = computed<Record<string, unknown>>(() => {
    return (
      (this.citationsData()?.['summary'] as Record<string, unknown> | undefined) ??
      (this.dossierData()?.['citation_summary'] as Record<string, unknown> | undefined) ??
      {}
    );
  });
  readonly citationTotal = computed(() => Number(this.citationSummary()['total_occurrences'] ?? 0));
  readonly citationRefs = computed(() => (this.citationsData()?.['references'] as Record<string, unknown>[] | undefined) ?? []);
  readonly citationOccurrences = computed(() => (this.citationsData()?.['occurrences'] as Record<string, unknown>[] | undefined) ?? []);
  readonly selectedVerifiableIds = computed(() =>
    filterVerifiableCitationIds(this.selectedCitationIds(), this.citationOccurrences()),
  );
  readonly citationAnomalies = computed(() => (this.citationsData()?.['anomalies'] as Record<string, unknown>[] | undefined) ?? []);
  readonly citationSections = computed(() => ((this.citationSummary()['sections'] as string[] | undefined) ?? []));

  readonly filteredCitationRefs = computed(() => {
    const q = this.citFilter().trim().toLowerCase();
    if (!q) return this.citationRefs();
    return this.citationRefs().filter((r) => `${r['ref_key'] ?? ''} ${r['ref_text'] ?? ''} ${r['matched_title'] ?? ''}`.toLowerCase().includes(q));
  });

  readonly filteredCitationOccurrences = computed(() => {
    const q = this.citFilter().trim().toLowerCase();
    if (!q) return this.citationOccurrences();
    return this.citationOccurrences().filter((o) =>
      `${o['ref_key'] ?? ''} ${o['citing_text'] ?? ''} ${o['section'] ?? ''} ${o['matched_slug'] ?? ''}`.toLowerCase().includes(q),
    );
  });

  readonly filteredFindings = computed(() => {
    const ff = this.findingFilter();
    if (ff === 'all') return this.findings();
    return this.findings().filter((f) => String(f['category'] ?? '') === ff);
  });

  readonly confirmedFindingsCount = computed(
    () => this.findings().filter((f) => f['owner'] === 'human' && f['check_state'] === 'checked').length,
  );
  readonly openFindingsCount = computed(
    () => this.findings().filter((f) => f['check_state'] === 'unchecked' || f['check_state'] === 'expired').length,
  );

  readonly activeRubric = computed(() => {
    const id = this.selectedRubricId();
    if (!id) return null;
    return this.rubrics().find((r) => String(r['id']) === id || String(r['slug']) === id) ?? null;
  });

  readonly activeRubricCriteria = computed(() => {
    const rb = this.activeRubric();
    return rb ? rubricCriteria(rb) : [];
  });

  readonly activeRubricGradedCount = computed(() => {
    const validKeys = new Set(this.activeRubricCriteria().map((c) => c.key));
    if (validKeys.size === 0) return 0;
    const seen = new Set<string>();
    for (const m of this.rubricMarks()) {
      const k = String(m['criterion_key'] ?? '');
      if (validKeys.has(k) && String(m['mark'] ?? '').trim()) seen.add(k);
    }
    return seen.size;
  });

  readonly activeDocPageLabels = computed<string[]>(() => {
    const doc = this.activeDoc();
    const raw = doc?.['page_labels'];
    return Array.isArray(raw) ? (raw as unknown[]).map(String) : [];
  });

  readonly chatContextChips = computed(() => {
    const chips: string[] = [];
    const doc = this.activeDoc();
    if (doc) chips.push(`Viewing: ${String(doc['title'] || doc['slug'])}`);
    return chips;
  });

  constructor() {
    const prevUrl = this.router.currentNavigation()?.previousNavigation?.finalUrl?.toString() ?? '';
    if (prevUrl.startsWith('/grading')) {
      this.shouldRestoreLastDossier = false;
      if (!this.isRubricsRoute() && !this.activeSlug()) {
        const s = readGradingSession();
        if (s.lastSlug) writeGradingSession({ ...s, lastSlug: '' });
      }
    } else if (!this.isRubricsRoute() && !this.activeSlug()) {
      this.shouldRestoreLastDossier = Boolean(readGradingSession().lastSlug);
    }

    effect(() => {
      const edId = this.editingFindingId();
      const list = this.findings();
      if (edId && !list.some((f) => String(f['id']) === edId)) {
        untracked(() => this.discardFindingNoteEdits());
      }
    });

    // SSE watcher: reload lists + background dossier refresh on non-chat/non-job table changes
    watchEventsTables(
      this.events,
      (tables) => !tables.every((t) => t === 'chats' || t === 'jobs'),
      () => {
        void this.loadLists();
        const rev = untracked(() => this.events.revision());
        if (rev > 0) {
          const slug = untracked(() => this.activeSlug());
          if (slug) void this.loadDossier(slug, true);
        }
      },
      { loadImmediately: true },
    );

    effect(() => {
      const slug = this.activeSlug();
      this.events.jobsRevision();
      if (!slug) {
        this.dossierJobs.set([]);
        return;
      }
      void this.loadDossierJobs(slug);
    });

    watchEventsJobEvents(this.events, (evWrap) => {
      const { msg, clear } = formatJobLiveEvent(evWrap.event);
      if (msg || clear) {
        this.jobLiveMap.update((m) => ({ ...m, [evWrap.job_id]: msg }));
      }
    });

    effect(() => {
      const slug = this.activeSlug();
      this.resetWorkbenchState();
      if (!slug) {
        this.loading.set(false);
        return;
      }
      this.activeDocId.set('');
      const session = readGradingSession();
      const restoredTab = session.tabBySlug[slug] ?? 'overview';
      this.tab.set(restoredTab);
      this.pendingRestorePageSlug = (session.pageBySlug[slug] ?? 1) > 1 ? slug : '';
      writeGradingSession({
        ...session,
        lastSlug: slug,
        tabBySlug: { ...session.tabBySlug, [slug]: restoredTab },
      });
      void this.loadDossier(slug, false);
    });

    effect(() => {
      const doc = this.activeDoc();
      untracked(() => {
        if (!doc) this.annotations.set([]);
        this.docChat.selectedAnnotationIds.set(null);
      });
    });
  }

  /** Centralizes per-dossier transient workbench state reset on dossier navigation (U7-5). */
  resetWorkbenchState(): void {
    ++this.dossierSwitchSeq;
    ++this.dossierLoadSeq;
    ++this.citationsLoadSeq;
    ++this.citationPresetSeq;
    this.markSaveSeq = {};
    this.docChat.reset();
    this.citBusy.set(false);
    this.scanVerifyBusy.set(false);
    this.checkStarting.set(false);
    this.verifyingCitations.set(false);
    this.confirmDeleteAttId.set('');
    this.confirmDeleteFindingId.set('');
    this.confirmReplaceBody.set(false);
    this.pendingReplaceFile.set(null);
    this.attachBarOpen.set(false);
    this.inlineRubricOpen.set(false);
    this.checkMenuOpen.set(false);
    this.commentFormOpen.set(false);
    this.commentSaving.set(false);
    this.newCommentCategory = 'quality';
    this.newCommentVerdict = 'note';
    this.newCommentPage = null;
    this.newCommentLine = null;
    this.newCommentSourceId = '';
    this.newCommentSourceLabel = '';
    this.newCommentQuote = '';
    this.newCommentText = '';
    this.citFilter.set('');
    this.presetSection.set('');
    this.findingFilter.set('all');
    this.dismissedMismatchIds.set(new Set());
    this.dismissingMismatchId.set('');
    this.viewerJump.set(null);
    this.annotations.set([]);
    this.discardFindingNoteEdits();
    this.markDrafts.set({});
    this.commentDrafts.set({});
    this.savingCriteria.set(new Set());
    this.metaDirty.set(false);
    this.metaError.set('');
    this.autoNaming.set(false);
    this.metaAuthors = '';
    this.metaYear = '';
    this.metaVenue = '';
    this.metaDoi = '';
    this.gradeDirty.set(false);
    this.hydratedDossierSlug = '';
    this.dossierData.set(null);
    this.citationsData.set(null);
    this.selectedCitationIds.set(new Set());
  }

  closeMenus(): void {
    if (this.checkMenuOpen()) this.checkMenuOpen.set(false);
    if (this.docChat.historyOpen()) this.docChat.closeHistory();
  }

  handleEscape(ev?: Event): void {
    if (this.checkMenuOpen()) {
      ev?.stopPropagation();
      this.checkMenuOpen.set(false);
      return;
    }
    if (this.docChat.historyOpen()) {
      ev?.stopPropagation();
      this.docChat.closeHistory();
    }
  }

  toggleCheckMenu(ev: Event): void {
    ev.stopPropagation();
    this.docChat.closeHistory();
    this.checkMenuOpen.set(!this.checkMenuOpen());
  }

  closeCheckMenu(): void {
    this.checkMenuOpen.set(false);
  }

  checkTargets(ms: Record<string, unknown>): Array<{ key: CheckTargetKey; label: string; hint: string }> {
    const out: Array<{ key: CheckTargetKey; label: string; hint: string }> = [
      {
        key: 'quality',
        label: 'Critique & Rigor',
        hint: 'Methodological rigor, overclaims, coherence, omissions, and clarity',
      },
    ];
    if (ms['has_body']) {
      out.push(
        {
          key: 'results',
          label: 'Own Results',
          hint: 'Check abstract, discussion, and conclusions against own results/tables',
        },
        {
          key: 'citations',
          label: 'Citations',
          hint: 'Verify in-library citations against their source PDFs',
        },
      );
    }
    if (this.attachments().length > 0) {
      out.push({
        key: 'materials',
        label: 'Attached Materials',
        hint: 'Cross-check quotes/counts against attached interviews, CSVs, or appendices',
      });
    }
    if (this.followsInfo()) {
      out.push({
        key: 'followup',
        label: 'Draft Follow-up',
        hint: 'Check whether confirmed review notes from the previous draft were addressed',
      });
    }
    return out;
  }

  toggleCheckTarget(key: CheckTargetKey, checked: boolean): void {
    this.checkSelected.update((set) => {
      const next = new Set(set);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  selectedCheckKeys(ms: Record<string, unknown>): CheckTargetKey[] {
    const sel = this.checkSelected();
    return this.checkTargets(ms)
      .map((t) => t.key)
      .filter((k) => sel.has(k));
  }

  checkModelPlaceholder(): string {
    const verifier = String(this.ws.settings()?.['verifier_model'] ?? '').trim();
    if (verifier) return `Verifier (${shortModelName(verifier)})`;
    const small = this.ws.smallModel();
    if (small) return `Secondary (${shortModelName(small)})`;
    const primary = this.ws.defaultModel();
    return primary ? `Primary (${shortModelName(primary)})` : 'Primary (OpenCode default)';
  }

  runSelectedChecks(ms: Record<string, unknown>): void {
    const targets = this.checkTargets(ms);
    const chosen = this.selectedCheckKeys(ms);
    if (chosen.length === 0) return;
    this.checkMenuOpen.set(false);
    const only: '' | CheckTargetKey[] = chosen.length === targets.length ? '' : chosen;
    void this.runCheck(only, this.checkModel().trim() || undefined, this.checkMode() === 'full');
  }

  runCheckFromMenu(only: '' | CheckTargetKey): void {
    this.checkMenuOpen.set(false);
    void this.runCheck(only);
  }

  scanAndVerifyCitationsFromMenu(): void {
    this.checkMenuOpen.set(false);
    void this.scanAndVerifyCitations();
  }

  hasUnsavedChanges(): boolean {
    if (this.gradeDirty() || this.metaDirty()) return true;
    if (this.commentFormOpen() && this.newCommentText.trim().length > 0) return true;
    if (this.editingFindingId() && this.editingFindingNote.trim() !== this.editingFindingOrigNote.trim()) return true;
    for (const key of Object.keys(this.markDrafts())) {
      if (this.isCriterionDirty(key)) return true;
    }
    for (const key of Object.keys(this.commentDrafts())) {
      if (this.isCriterionDirty(key)) return true;
    }
    return false;
  }

  canDeactivate(): boolean {
    if (this.bypassDeactivateConfirm) {
      this.bypassDeactivateConfirm = false;
      return true;
    }
    if (!this.hasUnsavedChanges()) return true;
    if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
    return window.confirm('You have unsaved grading changes (overall grade, notes, or comment). Leave without saving?');
  }

  markMetaDirty(): void { this.metaDirty.set(true); }
  markGradeDirty(): void { this.gradeDirty.set(true); }

  setActiveTab(next: WorkbenchTab): void {
    this.tab.set(next);
    const slug = this.activeSlug();
    if (slug) {
      const s = readGradingSession();
      writeGradingSession({ ...s, lastSlug: slug, tabBySlug: { ...s.tabBySlug, [slug]: next } });
    }
  }

  onViewerPageChange(pg: number): void {
    this.viewerPage.set(pg);
    const slug = this.activeSlug();
    const doc = this.activeDoc();
    const msId = String(this.asRecord(this.dossierData()?.['manuscript'])['id'] ?? '');
    if (slug && doc && String(doc['id'] ?? '') === msId && pg >= 1) {
      const s = readGradingSession();
      if (s.pageBySlug[slug] !== pg) {
        writeGradingSession({ ...s, lastSlug: slug, pageBySlug: { ...s.pageBySlug, [slug]: pg } });
      }
    }
  }

  viewerMountKey(doc: Record<string, unknown>): string {
    return `${String(doc['id'] ?? '')}:${this.viewerRemountTick()}:${String(doc['media_hashes_json'] ?? '')}`;
  }

  retryLoadLists(): void {
    this.listLoading.set(true);
    void this.loadLists();
  }

  private listsLoadSeq = 0;
  private foregroundDossierLoads = 0;
  private citMutationSeq = 0;

  async loadLists(): Promise<void> {
    const seq = ++this.listsLoadSeq;
    if (!this.listLoadedOnce()) this.listLoading.set(true);
    try {
      const [dRes, rRes] = await Promise.all([
        this.api.client.GET('/api/dossiers').catch((err: unknown) => ({ data: undefined, error: err })),
        this.api.client.GET('/api/rubrics').catch((err: unknown) => ({ data: undefined, error: err })),
      ]);
      if (seq !== this.listsLoadSeq) return;
      if (dRes.error) {
        this.listError.set(extractError(dRes.error, 'Could not load grading dossiers'));
      } else if (dRes.data) {
        this.listError.set('');
        const list = dRes.data as Record<string, unknown>[];
        this.dossiers.set(list);
        this.listLoadedOnce.set(true);
        if (this.shouldRestoreLastDossier && !this.isRubricsRoute() && !this.activeSlug()) {
          this.shouldRestoreLastDossier = false;
          const savedSlug = readGradingSession().lastSlug;
          if (savedSlug && list.some((d) => String(d['slug'] ?? '') === savedSlug)) {
            void this.router.navigate(['/grading', savedSlug], { replaceUrl: true });
          }
        }
      }
      if (rRes.error) {
        this.rubricsError.set(extractError(rRes.error, 'Could not load rubrics'));
      } else if (rRes.data) {
        this.rubricsError.set('');
        const rlist = rRes.data as Record<string, unknown>[];
        this.rubrics.set(rlist);
        const curQuick = this.quickRubricId();
        if (curQuick && !rlist.some((r) => String(r['id'] ?? '') === curQuick)) {
          this.quickRubricId.set('');
          writeStoredPreference(LAST_RUBRIC_KEY, '');
        }
        this.listLoadedOnce.set(true);
      }
    } finally {
      if (seq === this.listsLoadSeq) this.listLoading.set(false);
    }
  }

  async loadDossier(ref: string, background = false): Promise<void> {
    const seq = ++this.dossierLoadSeq;
    if (!background) {
      this.foregroundDossierLoads += 1;
      this.loading.set(true);
    }
    try {
      const res = await this.api.client.GET('/api/dossiers/{ref}', { params: { path: { ref } } });
      if (seq !== this.dossierLoadSeq || this.activeSlug() !== ref) return;
      if (res.error) {
        if (!background) {
          this.dossierData.set(null);
          this.citationsData.set(null);
          this.toast.show(extractError(res.error, 'Could not load dossier'), 'error');
        }
        return;
      }
      if (res.data) {
        const dd = res.data as Record<string, unknown>;
        this.dossierData.set(dd);
        const ev = this.asRecord(dd['evaluation']);
        const ms = this.asRecord(dd['manuscript']);
        const fl = dd['follows'] && typeof dd['follows'] === 'object' ? (dd['follows'] as Record<string, unknown>) : null;
        const sameDossier = this.hydratedDossierSlug === ref;
        if (!sameDossier || !this.metaDirty()) {
          this.metaTitle = String(ev['title'] ?? ms['title'] ?? '');
          this.metaAuthors = asStringList(ms['authors']).join('; ');
          this.metaYear = ms['year'] ? String(ms['year']) : '';
          this.metaVenue = String(ms['venue'] ?? '');
          this.metaDoi = String(ms['doi'] ?? '');
          this.metaError.set('');
          this.metaDocType = (String(ev['doc_type'] || 'manuscript') as DocType);
          this.metaDraftLabel = String(ev['draft_label'] ?? '');
          this.metaFollowsId = String(fl?.['id'] ?? ms['follows_source_id'] ?? '');
          const hasManualOffset = ms['page_offset'] !== null && ms['page_offset'] !== undefined;
          this.metaPageOffsetActive = hasManualOffset;
          const anchor = offsetToAnchorPair(hasManualOffset ? Number(ms['page_offset']) : null);
          this.metaPdfAnchor = anchor.pdfPage;
          this.metaRefAnchor = anchor.refPage;
          if (!sameDossier) this.metaDirty.set(false);
        }
        if (!sameDossier || !this.gradeDirty()) {
          this.overallGradeDraft = String(ev['overall_grade'] ?? '');
          this.overallCommentDraft = String(ev['overall_comment'] ?? '');
          if (!sameDossier) this.gradeDirty.set(false);
        }
        this.hydratedDossierSlug = ref;
        this.selectedRubricId.set(String(ev['rubric_id'] ?? ''));
        if (ms['has_body']) {
          void this.loadCitations(ref, String(ms['id'] ?? ''));
          if (this.pendingRestorePageSlug === ref) {
            this.pendingRestorePageSlug = '';
            const savedPage = readGradingSession().pageBySlug[ref] ?? 1;
            const maxPages = Number(ms['pages'] ?? 0);
            if (savedPage > 1 && maxPages >= savedPage) {
              this.viewerJump.set({ page: savedPage, seq: ++this.jumpSeq });
            }
          }
        } else {
          ++this.citationsLoadSeq;
          this.citationsData.set(null);
        }
        if (this.tab() === 'chat') void this.docChat.ensureChat();
      }
    } catch (err) {
      if (!background && seq === this.dossierLoadSeq && this.activeSlug() === ref) {
        this.toast.show(extractError(err, 'Could not load dossier'), 'error');
      }
    } finally {
      if (!background) {
        this.foregroundDossierLoads = Math.max(0, this.foregroundDossierLoads - 1);
        if (this.foregroundDossierLoads === 0) this.loading.set(false);
      }
    }
  }

  private activeDossierRef(): string {
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    return String(ms['id'] || this.activeSlug());
  }

  async loadCitations(slug: string, apiRef = ''): Promise<void> {
    const seq = ++this.citationsLoadSeq;
    const ref = apiRef || this.activeDossierRef() || slug;
    try {
      const res = await this.api.client.GET('/api/dossiers/{ref}/citations', { params: { path: { ref } } });
      if (seq !== this.citationsLoadSeq || this.activeSlug() !== slug) return;
      if (res.data) {
        const d = res.data as Record<string, unknown>;
        this.citationsData.set(d);
        this.pruneSelectedCitations(d);
      }
    } catch {
      // Non-fatal; retried on next refresh
    }
  }

  private pruneSelectedCitations(data: Record<string, unknown>): void {
    const occs = (data['occurrences'] as Record<string, unknown>[] | undefined) ?? [];
    const valid = new Set(occs.filter((o) => isCitationVerifiable(o)).map((o) => String(o['id'])));
    this.selectedCitationIds.update((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }

  // ==================== QUICK MULTI-FILE DOSSIER DROP ====================
  onQuickDocTypeChange(val: Exclude<DocType, 'artifacts'>): void {
    this.quickDocType = val;
    writeStoredPreference(LAST_DOCTYPE_KEY, val);
  }

  onQuickRubricChange(val: string): void {
    this.quickRubricId.set(val);
    writeStoredPreference(LAST_RUBRIC_KEY, val);
  }

  onNewDossierCardDragOver(ev: DragEvent): void {
    const types = ev.dataTransfer?.types;
    if (!types || !Array.from(types).includes('Files')) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
  }

  onNewDossierCardDrop(ev: DragEvent): void {
    const types = ev.dataTransfer?.types;
    if (!types || !Array.from(types).includes('Files')) return;
    ev.preventDefault();
    ev.stopPropagation();
    this.dossierDragOver.set(false);
    const file = ev.dataTransfer?.files?.[0] ?? null;
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.pdf') && !lower.endsWith('.txt') && !lower.endsWith('.md')) {
      this.toast.show('Only .pdf, .txt, and .md files can be used as a manuscript file', 'error');
      return;
    }
    this.newBodyFile = file;
  }

  onDossierFileSelect(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length > 0) void this.uploadDossierFiles(files);
  }

  async uploadDossierFiles(files: File[]): Promise<void> {
    if (this.batchUploading() || files.length === 0) return;
    this.batchUploading.set(true);
    this.dossierUploadSummary.set(null);
    const created: Array<{ title: string; slug: string }> = [];
    const failures: Array<{ filename: string; reason: string }> = [];
    const wantedRubric = this.quickRubricId();
    const rubricId =
      wantedRubric && this.rubrics().some((r) => String(r['id'] ?? '') === wantedRubric)
        ? wantedRubric
        : null;
    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const lower = file.name.toLowerCase();
        if (!lower.endsWith('.pdf') && !lower.endsWith('.txt') && !lower.endsWith('.md')) {
          failures.push({ filename: file.name, reason: 'Only .pdf, .txt, and .md files are supported for manuscript dossiers.' });
          continue;
        }
        this.batchUploadStatus.set(
          files.length > 1 ? `Uploading ${i + 1} of ${files.length}: ${file.name}…` : `Uploading ${file.name}…`,
        );
        const title = titleFromFilename(file.name) || file.name;
        const res = await this.api.client.POST('/api/dossiers', {
          body: {
            title,
            doc_type: this.quickDocType,
            draft_label: this.quickDraftLabel.trim(),
            rubric_id: rubricId,
            follows_source_id: null,
          },
        });
        if (res.error || !res.data) {
          failures.push({ filename: file.name, reason: extractError(res.error, 'Could not create dossier') });
          continue;
        }
        const rec = res.data as Record<string, unknown>;
        const src = this.asRecord(rec['source']);
        const sid = String(src['id'] ?? '');
        const slug = String(src['slug'] ?? '');
        try {
          const uploaded = await this.api.uploadDossierBody(sid || slug, file, { autoMeta: true, autoTitle: true });
          const finalSlug = String(uploaded?.['slug'] || slug);
          const finalTitle = String(uploaded?.['title'] || title);
          created.push({ title: finalTitle, slug: finalSlug });
        } catch (err) {
          if (sid || slug) {
            await this.api.client.DELETE('/api/dossiers/{ref}', { params: { path: { ref: sid || slug } } }).catch(() => undefined);
          }
          failures.push({ filename: file.name, reason: err instanceof Error ? err.message : 'Manuscript upload failed' });
        }
      }
      if (created.length > 0) await this.loadLists();
      const stillOnList = !this.activeSlug() && !this.isRubricsRoute();
      if (created.length === 1 && failures.length === 0) {
        this.toast.show('Dossier created & citations scanned', 'success');
        if (stillOnList) this.openDossier(created[0].slug, true);
      } else {
        if (stillOnList) this.dossierUploadSummary.set({ created, failures });
        if (created.length > 0 && failures.length === 0) {
          this.toast.show(`Created ${created.length} dossiers`, 'success');
        } else if (failures.length > 0) {
          this.toast.show(`Created ${created.length}, failed ${failures.length}`, created.length > 0 ? 'info' : 'error');
        }
      }
    } finally {
      this.batchUploading.set(false);
      this.batchUploadStatus.set('');
    }
  }

  // ==================== DOSSIERS LIST ACTIONS ====================
  toggleCreateOpen(): void {
    const next = !this.createOpen();
    this.createOpen.set(next);
    if (next) {
      const savedType = readStoredPreference(LAST_DOCTYPE_KEY);
      if (VALID_DOC_TYPES.includes(savedType as DocType)) this.newDocType = savedType as DocType;
      if (!this.newRubricId) {
        const savedRubric = readStoredPreference(LAST_RUBRIC_KEY);
        if (savedRubric && this.rubrics().some((r) => String(r['id'] ?? '') === savedRubric)) {
          this.newRubricId = savedRubric;
        }
      }
    }
  }

  onNewBodyFile(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    this.newBodyFile = file;
    input.value = '';
  }

  async createDossier(): Promise<void> {
    if (this.saving()) return;
    const userTitle = this.newTitle.trim();
    const bodyFile = this.newBodyFile;
    if (!userTitle && !bodyFile) return;
    const title = userTitle || (bodyFile ? (titleFromFilename(bodyFile.name) || bodyFile.name) : '');
    this.saving.set(true);
    try {
      const chosenType = this.newDocType;
      const chosenRubric = this.newRubricId;
      const res = await this.api.client.POST('/api/dossiers', {
        body: {
          title,
          doc_type: chosenType,
          draft_label: this.newDraftLabel.trim(),
          rubric_id: chosenRubric || null,
          follows_source_id: this.newFollowsId || null,
        },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not create dossier'), 'error');
        return;
      }
      writeStoredPreference(LAST_DOCTYPE_KEY, chosenType);
      if (chosenType !== 'artifacts') this.quickDocType = chosenType;
      if (chosenRubric) {
        writeStoredPreference(LAST_RUBRIC_KEY, chosenRubric);
        this.quickRubricId.set(chosenRubric);
      }
      const created = res.data as Record<string, unknown>;
      const src = this.asRecord(created['source']);
      const sid = String(src['id'] ?? '');
      let finalSlug = String(src['slug'] ?? '');
      if (bodyFile && (sid || finalSlug)) {
        try {
          const uploaded = await this.api.uploadDossierBody(sid || finalSlug, bodyFile, {
            autoMeta: true,
            autoTitle: !userTitle,
          });
          if (uploaded?.['slug']) finalSlug = String(uploaded['slug']);
        } catch (err) {
          this.toast.show(err instanceof Error ? err.message : 'Manuscript upload failed', 'error');
        }
      }
      this.newTitle = '';
      this.newDraftLabel = '';
      this.newRubricId = '';
      this.newFollowsId = '';
      this.newBodyFile = null;
      this.createOpen.set(false);
      this.toast.show('Dossier created', 'success');
      await this.loadLists();
      if (finalSlug) this.openDossier(finalSlug, true);
    } finally {
      this.saving.set(false);
    }
  }

  async deleteDossier(ref: string, slug = ref): Promise<void> {
    if (this.deletingDossierSlug()) return;
    this.deletingDossierSlug.set(slug);
    try {
      const res = await this.api.client.DELETE('/api/dossiers/{ref}', { params: { path: { ref } } });
      this.confirmDeleteDossierSlug.set('');
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      const s = readGradingSession();
      if (s.lastSlug === slug) writeGradingSession({ ...s, lastSlug: '' });
      this.toast.show('Dossier deleted', 'info');
      await this.loadLists();
      if (this.activeSlug() === slug || this.activeSlug() === ref) this.backToDossiers(true);
    } finally {
      this.deletingDossierSlug.set('');
    }
  }

  openDossier(slug: string, skipConfirm = false): void {
    if (skipConfirm) this.bypassDeactivateConfirm = true;
    void this.router.navigate(['/grading', slug]).finally(() => {
      this.bypassDeactivateConfirm = false;
    });
  }

  backToDossiers(skipConfirm = false): void {
    if (skipConfirm) this.bypassDeactivateConfirm = true;
    void this.router
      .navigate(['/grading'])
      .then((navigated) => {
        if (navigated) {
          const s = readGradingSession();
          writeGradingSession({ ...s, lastSlug: '' });
        }
      })
      .finally(() => {
        this.bypassDeactivateConfirm = false;
      });
  }

  openRubricsPage(): void {
    void this.router.navigate(['/grading/rubrics']);
  }

  // ==================== RUBRICS MANAGER ====================
  rubricUsageCount(rubricId: string): number {
    return countRubricUsage(rubricId, this.dossiers());
  }

  presetTitle(templateKey: string): string {
    return PRESET_RUBRIC_DEFS[templateKey]?.title ?? templateKey;
  }

  nextCopySlugForTitle(title: string): string {
    return nextUniqueRubricSlug(
      slugify(title, 48) || 'rubric',
      this.rubrics().map((r) => String(r['slug'] ?? '')),
    );
  }

  async seedRubric(templateKey: string): Promise<void> {
    if (this.saving()) return;
    const exists = this.rubrics().some((r) => String(r['slug'] ?? '') === templateKey);
    if (exists) {
      this.pendingPresetCollision.set(templateKey);
      return;
    }
    await this.confirmOverwritePreset(templateKey);
  }

  async confirmOverwritePreset(templateKey: string): Promise<void> {
    if (this.saving()) return;
    await runMutation({
      busy: this.saving,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/rubrics/seed/{template_key}', {
          params: { path: { template_key: templateKey } },
        }),
      okMsg: 'Rubric preset added',
      errMsg: 'Could not load preset',
      onSuccess: async () => {
        this.pendingPresetCollision.set('');
        await this.loadLists();
      },
    });
    this.pendingPresetCollision.set('');
  }

  async addPresetCopy(templateKey: string): Promise<void> {
    if (this.saving()) return;
    const tpl = PRESET_RUBRIC_DEFS[templateKey];
    if (!tpl) {
      await this.confirmOverwritePreset(templateKey);
      return;
    }
    const copySlug = nextUniqueRubricSlug(
      templateKey,
      this.rubrics().map((r) => String(r['slug'] ?? '')),
    );
    const suffix = copySlug.replace(new RegExp(`^${templateKey}-`), '') || 'copy';
    await runMutation({
      busy: this.saving,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/rubrics', {
          body: {
            slug: copySlug,
            title: `${tpl.title} (${suffix})`,
            scale: [...tpl.scale],
            criteria: tpl.criteria.map((c) => ({ ...c })),
          },
        }),
      okMsg: 'Rubric copy added',
      errMsg: 'Could not add preset copy',
      onSuccess: async () => {
        this.pendingPresetCollision.set('');
        await this.loadLists();
      },
    });
    this.pendingPresetCollision.set('');
  }

  private resetRubricForm(open: boolean): void {
    this.editingRubricSlug = '';
    this.editingRubricId.set('');
    this.editingRubricOrigScale = '';
    this.editingRubricOrigKeys = '';
    this.rbTitle = '';
    if (open) this.rbScaleText = '1.0, 1.3, 1.7, 2.0, 2.3, 2.7, 3.0, 3.3, 3.7, 4.0, 5.0';
    this.rbCriteriaText = '';
    this.rbCriteriaRows = [{ key: '', label: '', description: '' }];
    this.rubricFormCollision.set(null);
    this.confirmSaveInUseRubric.set(false);
    this.rubricFormError.set('');
    this.rubricFormOpen.set(open);
  }

  toggleRubricForm(): void { this.resetRubricForm(!this.rubricFormOpen()); }

  editRubric(rb: Record<string, unknown>): void {
    this.editingRubricSlug = String(rb['slug'] ?? '');
    this.editingRubricId.set(String(rb['id'] ?? ''));
    this.rbTitle = String(rb['title'] ?? '');
    const scale = rubricScale(rb);
    this.rbScaleText = scale.join(', ');
    this.editingRubricOrigScale = scale.join('|');
    const crits = rubricCriteria(rb);
    this.editingRubricOrigKeys = crits.map((c) => c.key).join('|');
    this.rbCriteriaRows = crits.length > 0
      ? crits.map((c) => ({ key: c.key, label: c.label, description: c.description ?? '' }))
      : [{ key: '', label: '', description: '' }];
    this.rbCriteriaText = '';
    this.rubricFormCollision.set(null);
    this.confirmSaveInUseRubric.set(false);
    this.rubricFormError.set('');
    this.rubricFormOpen.set(true);
    setTimeout(() => this.domHooks?.scrollRubricForm?.(), 0);
  }

  cancelRubricForm(): void { this.resetRubricForm(false); }

  addCriterionRow(): void {
    this.rbCriteriaRows = [...this.rbCriteriaRows, { key: '', label: '', description: '' }];
    this.rubricFormError.set('');
  }

  updateCriterionRow(index: number, field: 'label' | 'description', value: string): void {
    this.rbCriteriaRows = this.rbCriteriaRows.map((row, idx) =>
      idx === index ? { ...row, [field]: value } : row,
    );
    this.rubricFormError.set('');
  }

  removeCriterionRow(index: number): void {
    if (this.rbCriteriaRows.length <= 1) return;
    this.rbCriteriaRows = this.rbCriteriaRows.filter((_, idx) => idx !== index);
  }

  onBulkCriteriaTextChange(val: string): void {
    this.rbCriteriaText = val;
    this.rubricFormError.set('');
  }

  private collectFormCriteria(): Array<{ key: string; label: string; description: string }> {
    const structured = buildRubricCriteriaFromRows(this.rbCriteriaRows);
    const bulk = parseBulkCriteriaText(this.rbCriteriaText);
    if (structured.length === 0) return bulk;
    if (bulk.length === 0) return structured;
    return buildRubricCriteriaFromRows([...structured, ...bulk]);
  }

  async saveRubric(confirmedInUse = false, forceCopySlug = ''): Promise<void> {
    if (this.saving()) return;
    const title = this.rbTitle.trim();
    const scale = [...new Set(this.rbScaleText.split(',').map((s) => s.trim()).filter(Boolean))];
    const criteria = this.collectFormCriteria();
    if (!title) {
      this.rubricFormError.set('Enter a rubric title.');
      return;
    }
    if (criteria.length === 0) {
      this.rubricFormError.set('Add at least one criterion.');
      this.toast.show('Add at least one criterion', 'error');
      return;
    }
    this.rubricFormError.set('');

    if (!this.editingRubricSlug && !forceCopySlug) {
      const collision = findRubricCollision(title, this.rubrics());
      if (collision) {
        this.rubricFormCollision.set(collision);
        return;
      }
    }

    if (this.editingRubricSlug && !confirmedInUse && this.editingRubricUsageCount() > 0) {
      const scaleChanged = scale.join('|') !== this.editingRubricOrigScale;
      const keysChanged = criteria.map((c) => c.key).join('|') !== this.editingRubricOrigKeys;
      if (scaleChanged || keysChanged) {
        this.confirmSaveInUseRubric.set(true);
        return;
      }
    }

    const slug = forceCopySlug || this.editingRubricSlug || slugify(title, 48) || 'rubric';
    await runMutation({
      busy: this.saving,
      toast: this.toast,
      task: () => this.api.client.POST('/api/rubrics', { body: { slug, title, scale, criteria } }),
      okMsg: 'Rubric saved',
      errMsg: 'Save rubric failed',
      onSuccess: async () => {
        this.cancelRubricForm();
        await this.loadLists();
      },
    });
  }

  async saveRubricAsCopy(): Promise<void> {
    const copySlug = this.nextCopySlugForTitle(this.rbTitle);
    this.rubricFormCollision.set(null);
    await this.saveRubric(false, copySlug);
  }

  async deleteRubric(id: string): Promise<void> {
    const res = await this.api.client.DELETE('/api/rubrics/{ref}', { params: { path: { ref: id } } });
    this.confirmDeleteRubricId.set('');
    if (res.error) {
      this.toast.show(extractError(res.error, 'Delete rubric failed'), 'error');
      return;
    }
    this.toast.show('Rubric deleted', 'info');
    await this.loadLists();
  }

  // ==================== WORKBENCH: BODY & ATTACHMENTS ====================
  selectActiveDoc(sourceId: string): void {
    const curId = String(this.activeDoc()?.['id'] ?? '');
    if (sourceId !== curId) this.annotations.set([]);
    this.viewerJump.set(null);
    this.activeDocId.set(sourceId);
  }

  onUploadBody(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    if (ms['has_body']) {
      this.pendingReplaceFile.set(file);
      this.confirmReplaceBody.set(true);
      return;
    }
    void this.performUploadBody(file);
  }

  cancelReplaceBody(): void {
    this.confirmReplaceBody.set(false);
    this.pendingReplaceFile.set(null);
  }

  async confirmUploadReplacementBody(): Promise<void> {
    const file = this.pendingReplaceFile();
    if (!file) return;
    await this.performUploadBody(file);
  }

  async performUploadBody(file: File): Promise<void> {
    const startSlug = this.activeSlug();
    const switchSeq = this.dossierSwitchSeq;
    const ref = this.activeDossierRef();
    if (!ref || this.uploadingBody()) return;
    const isSameDossier = () => this.activeSlug() === startSlug && this.dossierSwitchSeq === switchSeq;
    this.uploadingBody.set(true);
    try {
      const updated = await this.api.uploadDossierBody(ref, file, { autoMeta: true, autoTitle: false });
      this.toast.show('Manuscript uploaded & citations scanned', 'success');
      if (isSameDossier()) {
        this.confirmReplaceBody.set(false);
        this.pendingReplaceFile.set(null);
        this.activeDocId.set(String(updated['id'] ?? ''));
        this.viewerRemountTick.update((n) => n + 1);
        if (startSlug) await this.loadDossier(startSlug);
      }
    } catch (err) {
      this.toast.show(err instanceof Error ? err.message : 'Manuscript upload failed', 'error');
    } finally {
      this.uploadingBody.set(false);
    }
  }

  async onUploadAttachments(ev: Event): Promise<void> {
    const input = ev.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    const startSlug = this.activeSlug();
    const switchSeq = this.dossierSwitchSeq;
    const ref = this.activeDossierRef();
    if (!files.length || !ref) return;
    const isSameDossier = () => this.activeSlug() === startSlug && this.dossierSwitchSeq === switchSeq;
    const attachTitle = files.length === 1 ? this.attachTitle.trim() : '';
    const attachKind = this.attachKind;
    this.uploadingAtt.set(true);
    try {
      let lastId = '';
      for (const f of files) {
        const res = await this.api.uploadDossierAttachment(ref, f, {
          title: attachTitle,
          resource_kind: attachKind,
        });
        lastId = String(res['id'] ?? '');
      }
      this.toast.show(`Attached ${files.length} material(s)`, 'success');
      if (isSameDossier()) {
        this.attachTitle = '';
        this.attachBarOpen.set(false);
        if (lastId) this.activeDocId.set(lastId);
        if (startSlug) await this.loadDossier(startSlug);
      }
    } catch (err) {
      this.toast.show(err instanceof Error ? err.message : 'Attachment upload failed', 'error');
    } finally {
      this.uploadingAtt.set(false);
    }
  }

  async deleteAttachment(attId: string): Promise<void> {
    if (this.deletingAttId()) return;
    this.deletingAttId.set(attId);
    try {
      const res = await this.api.client.DELETE('/api/sources/{ref}', { params: { path: { ref: attId } } });
      this.confirmDeleteAttId.set('');
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not remove attachment'), 'error');
        return;
      }
      if (this.activeDocId() === attId) this.activeDocId.set('');
      this.toast.show('Attachment removed', 'info');
      if (this.activeSlug()) await this.loadDossier(this.activeSlug());
    } finally {
      this.deletingAttId.set('');
    }
  }

  async saveDossierMeta(): Promise<void> {
    if (this.saving() || this.autoNaming()) return;
    const startSlug = this.activeSlug();
    const switchSeq = this.dossierSwitchSeq;
    const ev = this.asRecord(this.dossierData()?.['evaluation']);
    const id = String(ev['id'] ?? '');
    const cleanTitle = this.metaTitle.trim();
    if (!id || !cleanTitle) return;
    const isSameDossier = () => this.activeSlug() === startSlug && this.dossierSwitchSeq === switchSeq;
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    const msId = String(ms['id'] ?? '');
    this.metaError.set('');
    const rawYear = this.metaYear.trim();
    let parsedYear: number | null = null;
    if (rawYear !== '') {
      if (!/^\d{4}$/.test(rawYear)) {
        this.metaError.set('Enter a valid 4-digit year (e.g. 2024), or leave blank to clear.');
        return;
      }
      const yr = Number(rawYear);
      const maxYear = new Date().getFullYear() + 5;
      if (yr < 1400 || yr > maxYear) {
        this.metaError.set(`Year must be between 1400 and ${maxYear}.`);
        return;
      }
      parsedYear = yr;
    }
    const parsedAuthors = this.metaAuthors
      .split(/[;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    let nextOffset: number | undefined;
    let clearOffset = false;
    if (msId && Number(ms['pages'] || 0) > 0) {
      const hadManualOffset = ms['page_offset'] !== null && ms['page_offset'] !== undefined;
      if (this.metaPageOffsetActive) {
        const pdfP = Math.max(1, Math.floor(Number(this.metaPdfAnchor) || 1));
        const refP = Math.max(1, Math.floor(Number(this.metaRefAnchor) || 1));
        const computedVal = computePageOffset(pdfP, refP);
        if (!Number.isFinite(computedVal) || computedVal < -10000 || computedVal > 100000) {
          this.toast.show('Page offset must be between -10000 and 100000.', 'error');
          return;
        }
        if (!hadManualOffset || Number(ms['page_offset']) !== computedVal) nextOffset = computedVal;
      } else if (hadManualOffset) {
        clearOffset = true;
      }
    }
    this.saving.set(true);
    try {
      const body = {
        title: cleanTitle,
        doc_type: this.metaDocType,
        draft_label: this.metaDraftLabel.trim(),
        follows_source_id: this.metaFollowsId || null,
        clear_follows: !this.metaFollowsId,
      };
      try {
        await this.api.rawRequest('PATCH', `/api/evaluations/${encodeURIComponent(id)}`, body);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'Not Found' || msg === 'Method Not Allowed') {
          const fallback = await this.api.client.PATCH('/api/reviews/{ref}', {
            params: { path: { ref: id } },
            body,
          });
          if (fallback.error) {
            this.toast.show(extractError(fallback.error, 'Could not save settings'), 'error');
            return;
          }
        } else {
          this.toast.show(msg || 'Could not save settings', 'error');
          return;
        }
      }
      if (msId) {
        const pmRes = await this.api.client.PATCH('/api/sources/{ref}/meta', {
          params: { path: { ref: msId } },
          body: {
            authors: parsedAuthors,
            year: parsedYear,
            clear_year: parsedYear === null,
            venue: this.metaVenue.trim(),
            doi: this.metaDoi.trim(),
            ...(nextOffset !== undefined ? { page_offset: nextOffset } : {}),
            clear_page_offset: clearOffset,
          },
        });
        if (pmRes.error) {
          this.toast.show(extractError(pmRes.error, 'Could not save paper metadata'), 'error');
          return;
        }
      }
      this.toast.show('Dossier updated', 'success');
      if (isSameDossier()) {
        this.metaDirty.set(false);
        if (startSlug) await this.loadDossier(startSlug);
      }
      void this.loadLists();
    } finally {
      this.saving.set(false);
    }
  }

  async autoNameDossier(): Promise<void> {
    if (this.autoNaming() || this.saving()) return;
    const startSlug = this.activeSlug();
    const switchSeq = this.dossierSwitchSeq;
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    const msId = String(ms['id'] ?? '');
    if (!msId || !ms['has_body']) return;
    const isSameDossier = () => this.activeSlug() === startSlug && this.dossierSwitchSeq === switchSeq;
    this.autoNaming.set(true);
    try {
      const res = await this.api.client.POST('/api/sources/{ref}/auto-name', {
        params: { path: { ref: msId } },
        body: { apply: true, inspect_more: false },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Auto-name failed'), 'error');
        return;
      }
      const data = this.asRecord(res.data);
      if (data['applied']) {
        const updated = this.asRecord(data['source']);
        this.toast.show(`Auto-named via ${String(data['method'] ?? 'page 1')}`, 'success');
        void this.loadLists();
        if (isSameDossier()) {
          this.metaDirty.set(false);
          const newSlug = String(updated['slug'] ?? '');
          if (newSlug && newSlug !== startSlug) {
            this.bypassDeactivateConfirm = true;
            void this.router
              .navigate(['/grading', newSlug], { replaceUrl: true })
              .finally(() => {
                this.bypassDeactivateConfirm = false;
              });
          } else if (startSlug) {
            await this.loadDossier(startSlug);
          }
        }
      } else {
        this.toast.show('No verified bibliographic metadata found on page 1', 'info');
      }
    } catch (err) {
      this.toast.show(extractError(err, 'Auto-name failed'), 'error');
    } finally {
      this.autoNaming.set(false);
    }
  }

  dossierMetaSummary(d: Record<string, unknown>): string {
    const authors = asStringList(d['authors']);
    const authorPart =
      authors.length > 2 ? `${authors[0]} et al.` : authors.join(', ');
    const yearPart = d['year'] ? String(d['year']) : '';
    const venuePart = String(d['venue'] ?? '').trim();
    return [authorPart, yearPart, venuePart].filter(Boolean).join(' · ');
  }

  // ==================== CHECKS & SELECTIVE CITATION AUDIT ====================
  openCitationsTab(): void {
    this.setActiveTab('citations');
    if (this.activeSlug() && !this.citationsData()) {
      void this.loadCitations(this.activeSlug(), this.activeDossierRef());
    }
  }

  async runCheck(
    only: '' | CheckTargetKey | CheckTargetKey[],
    model?: string,
    full = false,
  ): Promise<void> {
    if (this.checkStarting()) return;
    const ref = this.activeDossierRef();
    if (!ref) return;
    const onlyList = Array.isArray(only) ? only.filter(Boolean) : only ? [only] : [];
    const parts = [`--manuscript ${ref}`];
    if (onlyList.length > 0) parts.push(`--only ${onlyList.join(',')}`);
    if (full) parts.push('--full');
    const text = parts.join(' ');
    const labelMap: Record<CheckTargetKey, string> = {
      quality: 'Critique & Rigor',
      results: 'Own Results',
      citations: 'Citations',
      materials: 'Attached Materials',
      followup: 'Draft Follow-up',
    };
    const label = onlyList.length === 0
      ? 'full check'
      : onlyList.map((k) => labelMap[k] ?? k).join(', ');
    const chosenModel = (model ?? '').trim();
    await runMutation({
      busy: this.checkStarting,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/jobs', {
          body: { cmd: 'verify', text, ...(chosenModel ? { model: chosenModel } : {}) },
        }),
      okMsg: `Started /verify (${label}${full ? ', full text' : ''})${chosenModel ? ` · ${chosenModel}` : ''}`,
      errMsg: 'Could not start /verify',
    });
  }

  async scanAndVerifyCitations(): Promise<void> {
    if (this.scanVerifyBusy() || this.citBusy()) return;
    const slug = this.activeSlug();
    const ref = this.activeDossierRef();
    if (!ref) return;
    this.scanVerifyBusy.set(true);
    try {
      const scanned = await this.scanCitations();
      if (!scanned || this.activeSlug() !== slug) return;
      const selRes = await this.api.client.POST('/api/dossiers/{ref}/citations/select', {
        params: { path: { ref } },
        body: { preset: 'all_in_library', count: 50, section: null, only_in_library: true, unverified_only: true },
      });
      if (this.activeSlug() !== slug) return;
      if (selRes.error) {
        this.toast.show(extractError(selRes.error, 'Could not select citations'), 'error');
        return;
      }
      const ids = (((selRes.data as Record<string, unknown> | undefined)?.['citation_ids'] as string[] | undefined) ?? []).map(String);
      this.selectedCitationIds.set(new Set(ids));
      if (ids.length === 0) {
        this.toast.show('No unverified in-library citations to check', 'info');
        return;
      }
      await this.verifySelectedCitations();
    } catch (err) {
      this.toast.show(extractError(err, 'Could not scan and verify citations'), 'error');
    } finally {
      this.scanVerifyBusy.set(false);
    }
  }

  async scanCitations(): Promise<boolean> {
    const slug = this.activeSlug();
    const ref = this.activeDossierRef();
    if (!ref) return false;
    const seq = ++this.citationsLoadSeq;
    const mutSeq = ++this.citMutationSeq;
    this.citBusy.set(true);
    try {
      const res = await this.api.client.POST('/api/dossiers/{ref}/citations/scan', { params: { path: { ref } } });
      if (res.error) {
        if (this.activeSlug() === slug) this.toast.show(extractError(res.error, 'Citation scan failed'), 'error');
        return false;
      }
      if (res.data && this.activeSlug() === slug && seq >= this.citationsLoadSeq) {
        const d = res.data as Record<string, unknown>;
        this.citationsData.set(d);
        this.pruneSelectedCitations(d);
        this.toast.show('Citation inventory rescanned', 'success');
      } else if (this.activeSlug() === slug) {
        this.toast.show('Citation inventory rescanned', 'success');
      }
      return true;
    } catch (err) {
      if (this.activeSlug() === slug) this.toast.show(extractError(err, 'Citation scan failed'), 'error');
      return false;
    } finally {
      if (mutSeq === this.citMutationSeq) this.citBusy.set(false);
    }
  }

  async rematchCitations(): Promise<void> {
    const slug = this.activeSlug();
    const ref = this.activeDossierRef();
    if (!ref) return;
    const seq = ++this.citationsLoadSeq;
    const mutSeq = ++this.citMutationSeq;
    this.citBusy.set(true);
    try {
      const res = await this.api.client.POST('/api/dossiers/{ref}/citations/rematch', { params: { path: { ref } } });
      if (res.error) {
        if (this.activeSlug() === slug) this.toast.show(extractError(res.error, 'Citation rematch failed'), 'error');
        return;
      }
      if (res.data && this.activeSlug() === slug && seq >= this.citationsLoadSeq) {
        const d = res.data as Record<string, unknown>;
        this.citationsData.set(d);
        this.pruneSelectedCitations(d);
        this.toast.show('Citations rematched against Research library', 'success');
      } else if (this.activeSlug() === slug) {
        this.toast.show('Citations rematched against Research library', 'success');
      }
    } catch (err) {
      if (this.activeSlug() === slug) this.toast.show(extractError(err, 'Citation rematch failed'), 'error');
    } finally {
      if (mutSeq === this.citMutationSeq) this.citBusy.set(false);
    }
  }

  async applyCitationPreset(
    preset: 'spot_check' | 'high_risk' | 'core_refs' | 'section' | 'all_in_library',
    count: number,
    section?: string,
  ): Promise<void> {
    const slug = this.activeSlug();
    const ref = this.activeDossierRef();
    if (!ref) return;
    const seq = ++this.citationPresetSeq;
    const res = await this.api.client.POST('/api/dossiers/{ref}/citations/select', {
      params: { path: { ref } },
      body: { preset, count, section: section ?? null, only_in_library: true, unverified_only: true },
    });
    if (seq !== this.citationPresetSeq || this.activeSlug() !== slug) return;
    if (res.error) {
      this.toast.show(extractError(res.error, 'Could not apply citation preset'), 'error');
      return;
    }
    if (res.data) {
      const d = res.data as Record<string, unknown>;
      const ids = ((d['citation_ids'] as string[] | undefined) ?? []).map(String);
      this.selectedCitationIds.set(new Set(ids));
      this.toast.show(`Selected ${ids.length} citation occurrence(s)`, ids.length ? 'success' : 'info');
    }
  }

  onSelectPresetSection(sec: string): void {
    this.presetSection.set(sec);
    if (sec) void this.applyCitationPreset('section', 30, sec);
  }

  clearSelectedCitations(): void { this.selectedCitationIds.set(new Set()); }
  isRefVerifiable(r: Record<string, unknown>): boolean { return isCitationVerifiable(r); }
  isOccVerifiable(o: Record<string, unknown>): boolean { return isCitationVerifiable(o); }

  toggleCitationId(id: string, checked: boolean): void {
    const occ = this.citationOccurrences().find((o) => String(o['id']) === id);
    if (checked && !isCitationVerifiable(occ)) return;
    this.selectedCitationIds.update((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  isRefSelected(r: Record<string, unknown>): boolean {
    if (!isCitationVerifiable(r)) return false;
    const ids = (r['occurrence_ids'] as string[] | undefined) ?? [];
    if (!ids.length) return false;
    const sel = this.selectedCitationIds();
    return ids.every((id) => sel.has(String(id)));
  }

  isRefIndeterminate(r: Record<string, unknown>): boolean {
    if (!isCitationVerifiable(r)) return false;
    const ids = (r['occurrence_ids'] as string[] | undefined) ?? [];
    if (ids.length <= 1) return false;
    const sel = this.selectedCitationIds();
    const count = ids.filter((id) => sel.has(String(id))).length;
    return count > 0 && count < ids.length;
  }

  toggleRefSelection(r: Record<string, unknown>, checked: boolean): void {
    if (checked && !isCitationVerifiable(r)) return;
    const ids = (r['occurrence_ids'] as string[] | undefined) ?? [];
    this.selectedCitationIds.update((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (checked) next.add(String(id));
        else next.delete(String(id));
      }
      return next;
    });
  }

  isCitationMismatchActive(o: Record<string, unknown>): boolean {
    if (o['quote_match'] !== 'mismatch') return false;
    if (o['finding_verdict'] === 'supported') return false;
    return !this.dismissedMismatchIds().has(String(o['id'] ?? ''));
  }

  async dismissQuoteMismatch(o: Record<string, unknown>): Promise<void> {
    const citId = String(o['id'] ?? '');
    const ev = this.asRecord(this.dossierData()?.['evaluation']);
    const evalId = String(ev['id'] ?? '');
    const startSlug = this.activeSlug();
    if (!citId || !evalId || this.dismissingMismatchId()) return;
    this.dismissingMismatchId.set(citId);
    try {
      const payload: Record<string, unknown> = { citation_id: citId };
      if (o['page']) payload['page'] = Number(o['page']);
      if (o['line_no']) payload['line'] = Number(o['line_no']);
      if (typeof o['citing_text'] === 'string' && o['citing_text'].trim()) {
        payload['claim_quote'] = o['citing_text'].trim();
      }
      if (o['matched_source_id']) payload['cited_source_id'] = String(o['matched_source_id']);
      await runMutation({
        toast: this.toast,
        task: () =>
          this.api.client.POST('/api/evaluations/{ref}/findings', {
            params: { path: { ref: evalId } },
            body: {
              category: 'cited_claims',
              verdict_kind: 'supported',
              payload,
              comment: 'Quote mismatch warning dismissed',
            },
          }),
        okMsg: 'Quote mismatch warning dismissed',
        errMsg: 'Could not dismiss quote mismatch',
        onSuccess: async () => {
          if (this.activeSlug() !== startSlug) return;
          this.dismissedMismatchIds.update((prev) => {
            const next = new Set(prev);
            next.add(citId);
            return next;
          });
          if (startSlug) await this.loadDossier(startSlug, true);
        },
      });
    } finally {
      if (this.dismissingMismatchId() === citId) this.dismissingMismatchId.set('');
    }
  }

  async verifySelectedCitations(): Promise<void> {
    if (this.verifyingCitations()) return;
    const ref = this.activeDossierRef();
    const ids = this.selectedVerifiableIds();
    if (!ref || ids.length === 0) return;
    this.verifyingCitations.set(true);
    try {
      const prefix = `--manuscript ${ref} --only citations --citations `;
      const batches: string[][] = [];
      let cur: string[] = [];
      let curLen = prefix.length;
      for (const id of ids) {
        const addLen = (cur.length > 0 ? 1 : 0) + id.length;
        if (cur.length > 0 && (cur.length >= 28 || curLen + addLen > 480)) {
          batches.push(cur);
          cur = [id];
          curLen = prefix.length + id.length;
        } else {
          cur.push(id);
          curLen += addLen;
        }
      }
      if (cur.length > 0) batches.push(cur);

      let started = 0;
      let queuedCount = 0;
      let failed = 0;
      let firstErr = '';
      for (const batch of batches) {
        const text = prefix + batch.join(',');
        const res = await this.api.client.POST('/api/jobs', { body: { cmd: 'verify', text } });
        if (res.error) {
          failed += 1;
          if (!firstErr) firstErr = extractError(res.error, 'Could not start citation audit');
        } else {
          started += 1;
          queuedCount += batch.length;
        }
      }
      if (failed > 0 && started === 0) {
        this.toast.show(firstErr || 'Could not start citation audit', 'error');
        return;
      }
      if (failed > 0) {
        this.toast.show(`Queued ${queuedCount}/${ids.length} citation(s) (${failed} batch failed: ${firstErr})`, 'error');
        return;
      }
      this.toast.show(
        batches.length > 1
          ? `Verifying ${queuedCount} selected citation(s) in ${started} batches`
          : `Verifying ${queuedCount} selected citation(s)`,
        'success',
      );
    } finally {
      this.verifyingCitations.set(false);
    }
  }

  onCitBatchUpload(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length > 0) void this.uploadMissingPapersBatch(files);
  }

  async uploadMissingPapersBatch(files: File[]): Promise<void> {
    const startSlug = this.activeSlug();
    const switchSeq = this.dossierSwitchSeq;
    const ref = this.activeDossierRef();
    if (!startSlug || !ref || files.length === 0 || this.citUploadingPapers()) return;
    const isSameDossier = () => this.activeSlug() === startSlug && this.dossierSwitchSeq === switchSeq;
    this.citUploadingPapers.set(true);
    let added = 0;
    let duplicates = 0;
    let failed = 0;
    let firstErr = '';
    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        if (!file.name.toLowerCase().endsWith('.pdf')) {
          failed += 1;
          if (!firstErr) firstErr = `${file.name}: only .pdf files can be added as cited papers`;
          continue;
        }
        if (isSameDossier()) {
          this.citUploadStatus.set(
            files.length > 1 ? `Uploading ${i + 1} of ${files.length}: ${file.name}…` : `Uploading ${file.name}…`,
          );
        }
        try {
          await this.api.uploadSource(file, 'paper', {});
          added += 1;
        } catch (err) {
          if (err instanceof UploadError && err.duplicate) {
            duplicates += 1;
          } else {
            failed += 1;
            if (!firstErr) firstErr = `${file.name}: ${err instanceof Error ? err.message : 'upload failed'}`;
          }
        }
      }
      if (added > 0 || duplicates > 0) {
        const sameBeforeRematch = isSameDossier();
        if (sameBeforeRematch) this.citUploadStatus.set('Rematching citations…');
        const seq = sameBeforeRematch ? ++this.citationsLoadSeq : -1;
        const rematchRes = await this.api.client.POST('/api/dossiers/{ref}/citations/rematch', {
          params: { path: { ref } },
        });
        if (rematchRes.data && isSameDossier() && seq === this.citationsLoadSeq) {
          const d = rematchRes.data as Record<string, unknown>;
          this.citationsData.set(d);
          this.pruneSelectedCitations(d);
        }
      }
      const bits: string[] = [];
      if (added > 0) bits.push(`Added ${added} PDF${added === 1 ? '' : 's'}`);
      if (duplicates > 0) bits.push(`${duplicates} already in library`);
      if (failed > 0) bits.push(`${failed} failed${firstErr ? ` (${firstErr})` : ''}`);
      if (bits.length > 0) {
        this.toast.show(bits.join(' · '), failed > 0 && added === 0 ? 'error' : 'success');
      }
    } finally {
      this.citUploadingPapers.set(false);
      this.citUploadStatus.set('');
    }
  }

  async uploadMissingPaper(ev: Event, _ref: Record<string, unknown>): Promise<void> {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    await this.uploadMissingPapersBatch([file]);
  }

  // ==================== FINDINGS & VIEWER HOOKS ====================
  private captureActiveAttachmentForComment(): void {
    const doc = this.activeDoc();
    if (doc && doc['parent_source_id']) {
      this.newCommentSourceId = String(doc['id'] ?? '');
      this.newCommentSourceLabel = String(doc['title'] || doc['slug'] || 'Attachment');
    } else {
      this.newCommentSourceId = '';
      this.newCommentSourceLabel = '';
    }
  }

  toggleCommentForm(): void {
    if (this.commentFormOpen()) {
      this.clearCommentForm();
      return;
    }
    this.captureActiveAttachmentForComment();
    if (this.newCommentSourceId) this.newCommentCategory = 'materials';
    else if (this.newCommentCategory === 'materials') this.newCommentCategory = 'quality';
    const doc = this.activeDoc();
    this.newCommentPage = doc && Number(doc['pages'] || 0) > 0 ? this.viewerPage() : null;
    this.newCommentLine = this.domHooks?.getViewerCurrentLineHint?.() ?? null;
    this.commentFormOpen.set(true);
    this.reviewNoteFocusTick.update((n) => n + 1);
  }

  openReviewNoteFromChat(text: string): void {
    this.captureActiveAttachmentForComment();
    if (this.newCommentSourceId) this.newCommentCategory = 'materials';
    else if (this.newCommentCategory === 'materials') this.newCommentCategory = 'quality';
    this.newCommentText = String(text ?? '').trim();
    this.newCommentQuote = this.docChat.selection().trim();
    const doc = this.activeDoc();
    this.newCommentPage = doc && Number(doc['pages'] || 0) > 0 ? this.viewerPage() : null;
    this.newCommentLine = this.domHooks?.getViewerCurrentLineHint?.() ?? null;
    this.commentFormOpen.set(true);
    this.panelOpen.set(true);
    this.setActiveTab('findings');
    this.reviewNoteFocusTick.update((n) => n + 1);
  }

  clearCommentTargetAttachment(): void {
    this.newCommentSourceId = '';
    this.newCommentSourceLabel = '';
  }

  onDiscussSelection(sel: SourceSelectionEvent): void {
    this.docChat.selection.set(sel.text);
    this.panelOpen.set(true);
    this.openChatTab();
  }

  onSelectionAddComment(sel: SourceSelectionEvent): void {
    this.captureActiveAttachmentForComment();
    this.newCommentQuote = sel.text;
    this.newCommentPage = sel.page;
    this.newCommentLine = sel.line ?? sel.visualLine ?? null;
    this.newCommentText = '';
    if (this.newCommentSourceId) this.newCommentCategory = 'materials';
    else if (this.newCommentCategory === 'materials') this.newCommentCategory = 'quality';
    this.commentFormOpen.set(true);
    this.panelOpen.set(true);
    this.setActiveTab('findings');
    this.reviewNoteFocusTick.update((n) => n + 1);
  }

  onAnnotationAddComment(ann: Record<string, unknown>): void {
    this.captureActiveAttachmentForComment();
    this.newCommentQuote = String(ann['text'] ?? '');
    this.newCommentPage = ann['page'] ? Number(ann['page']) : null;
    this.newCommentLine =
      parseAnnotationLine(ann) ??
      this.domHooks?.resolveViewerVisualLine?.(
        this.newCommentPage,
        ann['rects'] as number[][] | undefined,
        this.newCommentQuote,
      ) ??
      null;
    this.newCommentText = String(ann['note'] ?? '');
    if (this.newCommentSourceId) this.newCommentCategory = 'materials';
    else if (this.newCommentCategory === 'materials') this.newCommentCategory = 'quality';
    this.commentFormOpen.set(true);
    this.panelOpen.set(true);
    this.setActiveTab('findings');
    this.reviewNoteFocusTick.update((n) => n + 1);
  }

  onSelectionCheckCitation(sel: SourceSelectionEvent): void {
    const low = sel.text.toLowerCase();
    const hit = this.citationOccurrences().find(
      (o) =>
        (sel.page && Number(o['page'] ?? 0) === sel.page && String(o['citing_text'] ?? '').toLowerCase().includes(low.slice(0, 30))) ||
        String(o['citing_text'] ?? '').toLowerCase().includes(low.slice(0, 40)),
    );
    if (hit) {
      this.citView.set('occurrences');
      this.panelOpen.set(true);
      this.setActiveTab('citations');
      if (isCitationVerifiable(hit)) {
        const curFilter = this.citFilter().trim().toLowerCase();
        if (curFilter) {
          const hay = `${hit['ref_key'] ?? ''} ${hit['citing_text'] ?? ''} ${hit['section'] ?? ''} ${hit['matched_slug'] ?? ''}`.toLowerCase();
          if (!hay.includes(curFilter)) this.citFilter.set('');
        }
        this.selectedCitationIds.set(new Set([String(hit['id'])]));
        this.toast.show(`Selected citation ${String(hit['ref_key'])} — click Verify selected`, 'info');
      } else {
        this.citFilter.set(String(hit['ref_key'] ?? ''));
        this.toast.show(`Citation ${String(hit['ref_key'])} is not in your Research library — upload its PDF first to verify`, 'info');
      }
    } else {
      this.docChat.selection.set(sel.text);
      this.panelOpen.set(true);
      this.openChatTab();
      this.toast.show('Passed selection to Grading Chat to check citation', 'info');
    }
  }

  clearCommentForm(): void {
    this.newCommentQuote = '';
    this.newCommentText = '';
    this.newCommentPage = null;
    this.newCommentLine = null;
    this.newCommentSourceId = '';
    this.newCommentSourceLabel = '';
    this.commentFormOpen.set(false);
  }

  onReviewNoteKeydown(ev: KeyboardEvent): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.submitHumanComment();
    } else if (ev.key === 'Escape') {
      ev.stopPropagation();
      this.clearCommentForm();
    }
  }

  async submitHumanComment(): Promise<void> {
    if (this.commentSaving()) return;
    const ev = this.asRecord(this.dossierData()?.['evaluation']);
    const id = String(ev['id'] ?? '');
    if (!id || !this.newCommentText.trim()) return;
    const payload: Record<string, unknown> = {};
    if (this.newCommentPage) payload['page'] = this.newCommentPage;
    if (this.newCommentLine) payload['line'] = this.newCommentLine;
    if (this.newCommentQuote.trim()) payload['quote'] = this.newCommentQuote.trim();
    if (this.newCommentSourceId) payload['attachment_source_id'] = this.newCommentSourceId;
    await runMutation({
      busy: this.commentSaving,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/evaluations/{ref}/findings', {
          params: { path: { ref: id } },
          body: {
            category: this.newCommentCategory,
            verdict_kind: this.newCommentVerdict.trim() || 'note',
            payload,
            comment: this.newCommentText.trim(),
          },
        }),
      okMsg: 'Review note added',
      errMsg: 'Could not save review note',
      onSuccess: async () => {
        this.clearCommentForm();
        if (this.activeSlug()) await this.loadDossier(this.activeSlug());
      },
    });
  }

  async checkFinding(findingId: string, verdict: 'confirm' | 'dismiss'): Promise<void> {
    await runMutation({
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/evaluations/findings/{finding_id}/check', {
          params: { path: { finding_id: findingId } },
          body: { verdict, comment: '' },
        }),
      okMsg: verdict === 'confirm' ? 'Confirmed ✓' : 'Dismissed ✗',
      errMsg: 'Update failed',
      onSuccess: async () => {
        if (this.activeSlug()) await this.loadDossier(this.activeSlug());
      },
    });
  }

  startEditFindingNote(f: Record<string, unknown>): void {
    this.editingFindingId.set(String(f['id']));
    const initial = String(f['check_note'] || f['ai_comment'] || '');
    this.editingFindingNote = initial;
    this.editingFindingOrigNote = initial;
    this.confirmDiscardFindingNote.set(false);
  }

  cancelEditFindingNote(): void {
    if (this.savingFindingNote()) return;
    if (this.confirmDiscardFindingNote()) {
      this.discardFindingNoteEdits();
      return;
    }
    if (this.editingFindingNote.trim() !== this.editingFindingOrigNote.trim()) {
      this.confirmDiscardFindingNote.set(true);
      return;
    }
    this.discardFindingNoteEdits();
  }

  discardFindingNoteEdits(): void {
    this.confirmDiscardFindingNote.set(false);
    this.editingFindingId.set('');
    this.editingFindingNote = '';
    this.editingFindingOrigNote = '';
  }

  onFindingNoteKeydown(ev: KeyboardEvent, f: Record<string, unknown>): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.saveFindingNote(String(f['id']), String(f['check_state'] || 'unchecked'));
    }
  }

  async saveAndConfirmFindingNote(findingId: string): Promise<void> {
    if (this.savingFindingNote()) return;
    this.savingFindingNote.set(true);
    let patched = false;
    try {
      const note = this.editingFindingNote.trim();
      if (!note) {
        const patchRes = await this.api.client.PATCH('/api/evaluations/findings/{finding_id}', {
          params: { path: { finding_id: findingId } },
          body: { comment: '' },
        });
        if (patchRes.error) {
          this.toast.show(extractError(patchRes.error, 'Save note failed'), 'error');
          return;
        }
        patched = true;
      }
      const chkRes = await this.api.client.POST('/api/evaluations/findings/{finding_id}/check', {
        params: { path: { finding_id: findingId } },
        body: { verdict: 'confirm', comment: note },
      });
      if (chkRes.error) {
        this.toast.show(extractError(chkRes.error, 'Confirm failed'), 'error');
        if (patched && this.activeSlug()) await this.loadDossier(this.activeSlug());
        return;
      }
      this.discardFindingNoteEdits();
      this.toast.show('Review note saved and confirmed ✓', 'success');
      if (this.activeSlug()) await this.loadDossier(this.activeSlug());
    } finally {
      this.savingFindingNote.set(false);
    }
  }

  async saveFindingNote(findingId: string, prevState = ''): Promise<void> {
    if (this.savingFindingNote()) return;
    await runMutation({
      busy: this.savingFindingNote,
      toast: this.toast,
      task: () =>
        this.api.client.PATCH('/api/evaluations/findings/{finding_id}', {
          params: { path: { finding_id: findingId } },
          body: { comment: this.editingFindingNote.trim() },
        }),
      errMsg: 'Save review note failed',
      okMsg: (res) => {
        const updated = this.asRecord(res.data);
        const becameChecked =
          (prevState === 'unchecked' || prevState === 'expired') &&
          String(updated['check_state'] ?? '') === 'checked';
        return becameChecked ? 'Review note saved (confirmed)' : 'Review note updated';
      },
      onSuccess: async () => {
        this.discardFindingNoteEdits();
        if (this.activeSlug()) await this.loadDossier(this.activeSlug());
      },
    });
  }

  async deleteFinding(findingId: string): Promise<void> {
    if (this.deletingFindingId()) return;
    this.deletingFindingId.set(findingId);
    try {
      const res = await this.api.client.DELETE('/api/evaluations/findings/{finding_id}', {
        params: { path: { finding_id: findingId } },
      });
      this.confirmDeleteFindingId.set('');
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      this.toast.show('Review note removed', 'info');
      if (this.activeSlug()) await this.loadDossier(this.activeSlug());
    } finally {
      this.deletingFindingId.set('');
    }
  }

  findingAttachmentTitle(f: Record<string, unknown>): string {
    const attId = String(this.asRecord(f['payload'])['attachment_source_id'] ?? '').trim();
    if (!attId) return '';
    const hit = this.attachments().find((a) => String(a['id'] ?? '') === attId);
    return hit ? String(hit['title'] || hit['slug'] || 'Attachment') : 'Attachment';
  }

  jumpToLocation(sourceId: string, page: unknown, line: unknown, quote?: unknown): void {
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    const isMain = String(ms['id'] ?? '') === sourceId && Boolean(ms['has_body']);
    const isAtt = this.attachments().some((a) => String(a['id'] ?? '') === sourceId);
    if (!isMain && !isAtt) {
      this.toast.show('Referenced document is not available in this dossier', 'info');
      return;
    }
    const curId = String(this.activeDoc()?.['id'] ?? '');
    if (sourceId !== curId) this.annotations.set([]);
    this.activeDocId.set(sourceId);
    const pgNum = Number(page ?? 0);
    const lnNum = Number(line ?? 0);
    const q = typeof quote === 'string' && quote.trim() ? quote.trim() : undefined;
    this.viewerJump.set({
      page: Number.isFinite(pgNum) && pgNum >= 1 ? Math.floor(pgNum) : null,
      line: Number.isFinite(lnNum) && lnNum >= 1 ? Math.floor(lnNum) : null,
      quote: q,
      seq: ++this.jumpSeq,
    });
  }

  jumpToAnnotation(ann: Record<string, unknown>): void {
    const target = buildAnnotationJumpTarget(ann, ++this.jumpSeq);
    if (target) this.viewerJump.set(target);
  }

  jumpToFinding(f: Record<string, unknown>): void {
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    const loc = extractFindingJumpLocator(f, String(ms['id'] ?? ''));
    if (loc) this.jumpToLocation(loc.sourceId, loc.page, loc.line, loc.quote);
  }

  jumpToFindingQuote(f: Record<string, unknown>, ex: FindingQuoteEntry): void {
    if (ex.key === 'cited_quote') {
      if (ex.citedSource) this.cite.openSource(ex.citedSource, { quote: ex.text });
      else this.toast.show('Cited paper is not matched in your Research library', 'info');
      return;
    }
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    const loc = extractFindingQuoteJumpLocator(f, ex, String(ms['id'] ?? ''));
    if (loc) this.jumpToLocation(loc.sourceId, loc.page, loc.line, loc.quote);
  }

  // ==================== GRADE & RUBRIC ====================
  async saveOverallGrade(): Promise<void> {
    if (this.saving()) return;
    const startSlug = this.activeSlug();
    const switchSeq = this.dossierSwitchSeq;
    const ev = this.asRecord(this.dossierData()?.['evaluation']);
    const id = String(ev['id'] ?? '');
    if (!id) return;
    const isSameDossier = () => this.activeSlug() === startSlug && this.dossierSwitchSeq === switchSeq;
    await runMutation({
      busy: this.saving,
      toast: this.toast,
      task: () =>
        this.api.client.PATCH('/api/reviews/{ref}', {
          params: { path: { ref: id } },
          body: { overall_grade: this.overallGradeDraft.trim(), overall_comment: this.overallCommentDraft.trim() },
        }),
      okMsg: 'Overall grade saved',
      errMsg: 'Save grade failed',
      onSuccess: async () => {
        if (isSameDossier()) {
          this.gradeDirty.set(false);
          if (startSlug) await this.loadDossier(startSlug);
        }
        void this.loadLists();
      },
    });
  }

  async selectRubric(rubricId: string): Promise<void> {
    const startSlug = this.activeSlug();
    const switchSeq = this.dossierSwitchSeq;
    const seq = ++this.rubricSelectSeq;
    this.selectedRubricId.set(rubricId);
    const ev = this.asRecord(this.dossierData()?.['evaluation']);
    const id = String(ev['id'] ?? '');
    if (!id) {
      if (rubricId) writeStoredPreference(LAST_RUBRIC_KEY, rubricId);
      return;
    }
    const isSameDossier = () => this.activeSlug() === startSlug && this.dossierSwitchSeq === switchSeq;
    const isCurrent = () => isSameDossier() && this.rubricSelectSeq === seq;
    const rollbackToConfirmed = () => {
      if (!isCurrent()) return;
      const confirmed = String(this.asRecord(this.dossierData()?.['evaluation'])['rubric_id'] ?? '');
      this.selectedRubricId.set(confirmed);
    };
    try {
      const res = await this.api.client.PATCH('/api/reviews/{ref}', {
        params: { path: { ref: id } },
        body: { rubric_id: rubricId || '' },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not bind rubric'), 'error');
        rollbackToConfirmed();
        return;
      }
      if (isSameDossier()) {
        this.dossierData.update((dd) => {
          if (!dd) return dd;
          const curEv = this.asRecord(dd['evaluation']);
          if (String(curEv['id'] ?? '') !== id) return dd;
          return { ...dd, evaluation: { ...curEv, rubric_id: rubricId || '' } };
        });
      }
      if (rubricId && this.rubricSelectSeq === seq) writeStoredPreference(LAST_RUBRIC_KEY, rubricId);
      if (isCurrent() && startSlug) await this.loadDossier(startSlug);
    } catch (err) {
      this.toast.show(extractError(err, 'Could not bind rubric'), 'error');
      rollbackToConfirmed();
    }
  }

  async applyOrSeedPresetOnDossier(templateKey: string): Promise<void> {
    if (this.saving()) return;
    const startSlug = this.activeSlug();
    const existing = this.rubrics().find((r) => String(r['slug'] ?? '') === templateKey);
    if (existing) {
      await this.selectRubric(String(existing['id'] ?? ''));
      return;
    }
    this.saving.set(true);
    try {
      const res = await this.api.client.POST('/api/rubrics/seed/{template_key}', {
        params: { path: { template_key: templateKey } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not load preset'), 'error');
        return;
      }
      await this.loadLists();
      if (this.activeSlug() !== startSlug) return;
      const created = this.asRecord(res.data);
      const rid = String(created['id'] ?? this.rubrics().find((r) => String(r['slug'] ?? '') === templateKey)?.['id'] ?? '');
      if (rid) await this.selectRubric(rid);
    } catch (err) {
      this.toast.show(extractError(err, 'Could not load preset'), 'error');
    } finally {
      this.saving.set(false);
    }
  }

  toggleInlineRubric(): void {
    const next = !this.inlineRubricOpen();
    this.inlineRubricOpen.set(next);
    if (next && this.inlineRbRows.length === 0) {
      this.inlineRbRows = [{ key: '', label: '', description: '' }];
    }
  }

  addInlineCriterionRow(): void {
    this.inlineRbRows = [...this.inlineRbRows, { key: '', label: '', description: '' }];
  }

  updateInlineCriterionRow(index: number, field: 'label' | 'description', value: string): void {
    this.inlineRbRows = this.inlineRbRows.map((row, idx) =>
      idx === index ? { ...row, [field]: value } : row,
    );
  }

  removeInlineCriterionRow(index: number): void {
    if (this.inlineRbRows.length <= 1) return;
    this.inlineRbRows = this.inlineRbRows.filter((_, idx) => idx !== index);
  }

  async createAndBindInlineRubric(): Promise<void> {
    if (this.saving()) return;
    const startSlug = this.activeSlug();
    const title = this.inlineRbTitle.trim();
    const scale = [...new Set(this.inlineRbScale.split(',').map((s) => s.trim()).filter(Boolean))];
    const criteria = buildRubricCriteriaFromRows(this.inlineRbRows);
    if (!title || criteria.length === 0) {
      this.toast.show('Enter a title and at least one criterion', 'error');
      return;
    }
    const slug = nextUniqueRubricSlug(
      slugify(title, 48) || 'rubric',
      this.rubrics().map((r) => String(r['slug'] ?? '')),
    );
    await runMutation({
      busy: this.saving,
      toast: this.toast,
      task: () => this.api.client.POST('/api/rubrics', { body: { slug, title, scale, criteria } }),
      okMsg: 'Rubric created and bound',
      errMsg: 'Create rubric failed',
      onSuccess: async (res) => {
        this.inlineRbTitle = '';
        this.inlineRbRows = [{ key: '', label: '', description: '' }];
        this.inlineRubricOpen.set(false);
        await this.loadLists();
        if (this.activeSlug() !== startSlug) return;
        const created = this.asRecord(res.data);
        const rid = String(created['id'] ?? this.rubrics().find((r) => String(r['slug'] ?? '') === slug)?.['id'] ?? '');
        if (rid) await this.selectRubric(rid);
      },
    });
  }

  isMarkOffScale(mark: string, scale: readonly string[]): boolean {
    return isOffScaleMark(mark, scale);
  }

  private savedRubricMarkRow(criterionKey: string): Record<string, unknown> | undefined {
    return this.rubricMarks().find((m) => String(m['criterion_key']) === criterionKey);
  }

  markDraft(criterionKey: string): string {
    const d = this.markDrafts();
    if (criterionKey in d) return d[criterionKey];
    const hit = this.savedRubricMarkRow(criterionKey);
    return hit ? String(hit['mark'] ?? '') : '';
  }

  setMarkDraft(criterionKey: string, val: string): void {
    this.markDrafts.update((m) => ({ ...m, [criterionKey]: val }));
  }

  markCommentDraft(criterionKey: string): string {
    const d = this.commentDrafts();
    if (criterionKey in d) return d[criterionKey];
    const hit = this.savedRubricMarkRow(criterionKey);
    return hit ? String(hit['comment'] ?? '') : '';
  }

  setMarkCommentDraft(criterionKey: string, val: string): void {
    this.commentDrafts.update((m) => ({ ...m, [criterionKey]: val }));
  }

  isCriterionDirty(criterionKey: string): boolean {
    const hit = this.savedRubricMarkRow(criterionKey);
    const savedMark = hit ? String(hit['mark'] ?? '') : '';
    const savedComment = hit ? String(hit['comment'] ?? '') : '';
    return this.markDraft(criterionKey).trim() !== savedMark.trim() ||
      this.markCommentDraft(criterionKey).trim() !== savedComment.trim();
  }

  criterionStatus(criterionKey: string): CriterionSaveState {
    const hit = this.savedRubricMarkRow(criterionKey);
    return criterionRowStatus({
      saving: this.savingCriteria().has(criterionKey),
      dirty: this.isCriterionDirty(criterionKey),
      savedMark: hit ? String(hit['mark'] ?? '') : '',
      savedComment: hit ? String(hit['comment'] ?? '') : '',
    });
  }

  onRubricMarkSelectChange(criterionKey: string, val: string): void {
    this.setMarkDraft(criterionKey, val);
    void this.saveRubricMark(criterionKey, true);
  }

  onRubricNoteBlur(criterionKey: string): void {
    if (!this.isCriterionDirty(criterionKey)) return;
    void this.saveRubricMark(criterionKey, true);
  }

  async saveRubricMark(criterionKey: string, silent = false): Promise<void> {
    const ev = this.asRecord(this.dossierData()?.['evaluation']);
    const id = String(ev['id'] ?? '');
    if (!id) return;
    const startSlug = this.activeSlug();
    const switchSeq = this.dossierSwitchSeq;
    const sentMark = this.markDraft(criterionKey).trim();
    const sentComment = this.markCommentDraft(criterionKey).trim();
    const seq = (this.markSaveSeq[criterionKey] ?? 0) + 1;
    this.markSaveSeq[criterionKey] = seq;
    this.savingCriteria.update((s) => {
      const next = new Set(s);
      next.add(criterionKey);
      return next;
    });
    const isCurrentDossier = (): boolean =>
      this.dossierSwitchSeq === switchSeq &&
      this.activeSlug() === startSlug &&
      String(this.asRecord(this.dossierData()?.['evaluation'])['id'] ?? '') === id;
    try {
      const res = await this.api.client.POST('/api/evaluations/{ref}/rubric-mark', {
        params: { path: { ref: id } },
        body: { criterion_key: criterionKey, mark: sentMark, comment: sentComment },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not save mark'), 'error');
        return;
      }
      if (!isCurrentDossier()) return;
      if (this.markSaveSeq[criterionKey] === seq) {
        this.dossierData.update((dd) => {
          if (!dd) return dd;
          const prevMarks = (dd['rubric_marks'] as Record<string, unknown>[] | undefined) ?? [];
          const idx = prevMarks.findIndex((m) => String(m['criterion_key']) === criterionKey);
          const nextRow = {
            ...(idx >= 0 ? prevMarks[idx] : { criterion_key: criterionKey }),
            mark: sentMark,
            comment: sentComment,
          };
          const nextMarks = idx >= 0
            ? prevMarks.map((m, i) => (i === idx ? nextRow : m))
            : [...prevMarks, nextRow];
          return { ...dd, rubric_marks: nextMarks };
        });
        this.markDrafts.update((m) => {
          if (!(criterionKey in m) || m[criterionKey].trim() !== sentMark) return m;
          const next = { ...m };
          delete next[criterionKey];
          return next;
        });
        this.commentDrafts.update((m) => {
          if (!(criterionKey in m) || m[criterionKey].trim() !== sentComment) return m;
          const next = { ...m };
          delete next[criterionKey];
          return next;
        });
      }
      if (!silent) this.toast.show('Rubric mark saved', 'success');
      if (this.activeSlug()) void this.loadDossier(this.activeSlug(), true);
    } catch {
      this.toast.show('Could not save mark', 'error');
    } finally {
      if (isCurrentDossier() && this.markSaveSeq[criterionKey] === seq) {
        this.savingCriteria.update((s) => {
          if (!s.has(criterionKey)) return s;
          const next = new Set(s);
          next.delete(criterionKey);
          return next;
        });
      }
    }
  }

  // ==================== GRADING CHAT & JOBS ====================
  openChatTab(): void {
    this.setActiveTab('chat');
    void this.docChat.ensureChat();
  }

  async onViewerAddPageToChat(ev: { sourceId: string; page: number | null }): Promise<void> {
    this.panelOpen.set(true);
    this.setActiveTab('chat');
    await this.docChat.addPageToChat(ev, this.activeDoc());
  }

  async loadDossierJobs(slug: string): Promise<void> {
    const seq = ++this.dossierJobsSeq;
    const res = await this.api.client.GET('/api/jobs', {
      params: { query: { limit: 10, scope: 'grading', dossier_ref: slug } },
    });
    if (seq !== this.dossierJobsSeq || this.activeSlug() !== slug) return;
    if (res.data) this.dossierJobs.set(res.data as Record<string, unknown>[]);
  }

  onDossierJobsChanged(): void {
    const slug = this.activeSlug();
    if (slug) {
      void Promise.all([this.loadDossierJobs(slug), this.loadDossier(slug, true), this.ws.refresh()]);
    }
  }

  // ==================== HELPERS ====================
  asRecord(v: unknown): Record<string, unknown> {
    return asRecord(v, { allowArray: true }) ?? {};
  }

  findingPage(f: Record<string, unknown>): number | null {
    const p = this.asRecord(f['payload'])['page'];
    return p ? Number(p) : null;
  }

  findingLine(f: Record<string, unknown>): number | null {
    const l = this.asRecord(f['payload'])['line'];
    return l ? Number(l) : null;
  }

  formatDocPage(doc: Record<string, unknown> | null | undefined, pg: number): string {
    return formatPageRef(doc, pg);
  }

  formatFindingPage(f: Record<string, unknown>): string {
    const pg = this.findingPage(f);
    if (!pg) return '';
    const p = this.asRecord(f['payload']);
    const attId = String(p['attachment_source_id'] ?? '').trim();
    const hasManuscriptQuote = Boolean(
      (typeof p['thesis_quote'] === 'string' && p['thesis_quote'].trim()) ||
      (typeof p['claim_quote'] === 'string' && p['claim_quote'].trim()) ||
      (typeof p['quote'] === 'string' && p['quote'].trim() && typeof p['material_quote'] === 'string' && p['material_quote'].trim()),
    );
    const ms = this.asRecord(this.dossierData()?.['manuscript']);
    const targetDoc =
      !hasManuscriptQuote && attId
        ? this.attachments().find((a) => String(a['id'] ?? '') === attId)
        : ms;
    return formatPageRef(targetDoc, pg);
  }

  formatFindingLocator(f: Record<string, unknown>): string {
    const pg = this.findingPage(f);
    const ln = this.findingLine(f);
    const parts: string[] = [];
    if (pg) parts.push(this.formatFindingPage(f));
    if (ln) parts.push(`l. ${ln}`);
    return parts.join(' · ');
  }

  describePageNumbering(src: Record<string, unknown>): string { return describePageNumbering(src); }
  hasPdfPageLabels(src: Record<string, unknown>): boolean { return sourcePdfPageLabels(src).length > 0; }

  isViewingMainManuscript(): boolean {
    const msId = String(this.asRecord(this.dossierData()?.['manuscript'])['id'] ?? '');
    const docId = String(this.activeDoc()?.['id'] ?? '');
    return Boolean(msId && docId === msId);
  }

  setMetaPageAnchor(pdfPage: number, refPage: number): void {
    this.metaPageOffsetActive = true;
    this.metaPdfAnchor = Math.max(1, Math.floor(Number(pdfPage) || 1));
    this.metaRefAnchor = Math.max(1, Math.floor(Number(refPage) || 1));
    this.markMetaDirty();
  }

  clearMetaPageAnchor(): void {
    this.metaPageOffsetActive = false;
    this.metaPdfAnchor = 1;
    this.metaRefAnchor = 1;
    this.markMetaDirty();
  }
}

import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { ClaimSubmissionService } from '../../core/claim-submission.service';
import { EventsService, watchEventsTables } from '../../core/events.service';
import { ToastService } from '../../core/toast.service';
import { asRecord, asStringList, downloadTextFile, extractError, isSynthesizedItem } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import {
  BatchConfirmKind,
  BlindCellInfo,
  BlindDiff,
  GridSortMode,
  PendingBatchConfirm,
  REVIEWS_SSE_TABLES,
  ReviewStep,
  ScreenStatusFilter,
  ScreeningStatus,
  SelectedCell,
  buildReviewRqOptions,
  extractBlindData,
  extractReviewScopeCollections,
  filterCandidatesByCollections,
  mergeScopeCollections,
  parseStepParam,
  resolveQuestionLabel,
  sortGridRows,
  stepToParam,
} from './review-helpers';
import {
  type ReviewsBatchContext,
  buildPendingBatchConfirm,
  executeBatchConfirm,
  resolveGridModelPlaceholder,
  runCompareBlind,
  runLaunchReviewJob,
} from './reviews-batch.helpers';
import { ReviewsScreeningController, type ScreenProgress } from './reviews-screening.helpers';

export type { ScreenProgress };

export interface InspectorHooks {
  cancel: () => boolean;
  reset: () => void;
}

export interface ReviewsDomHooks {
  focusReason: (sourceId: string) => void;
  scrollInspectorIfNotSticky: () => void;
}

@Injectable()
export class ReviewsStore {
  readonly api = inject(ApiService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly events = inject(EventsService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  readonly toast = inject(ToastService);
  readonly check = inject(CheckService);
  readonly wsState = inject(WorkspaceStateService);
  readonly cite = inject(CiteModalService);
  private readonly claimSubmit = inject(ClaimSubmissionService, { optional: true }) ?? new ClaimSubmissionService();

  readonly activeSlug = toSignal(
    this.route.paramMap.pipe(map((pm) => pm.get('slug') ?? '')),
    { initialValue: '' },
  );
  private readonly queryParamMap = toSignal(this.route.queryParamMap);

  readonly configOpen = signal(false);
  readonly confirmDeleteReview = signal(false);
  readonly pendingBatchConfirm = signal<PendingBatchConfirm | null>(null);
  readonly step = signal<ReviewStep>('scope');
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly mutating = signal(false);
  readonly comparingBlind = signal(false);
  readonly launchingJob = signal(false);
  readonly exportingCsv = signal(false);
  readonly error = signal('');
  readonly refreshError = signal('');

  readonly reviews = signal<Record<string, unknown>[]>([]);
  readonly papers = signal<Record<string, unknown>[]>([]);
  readonly collections = signal<Record<string, unknown>[]>([]);
  readonly inclusionProposals = signal<Record<string, unknown>[]>([]);
  readonly vaultItems = signal<Record<string, unknown>[]>([]);
  readonly grid = signal<Record<string, unknown> | null>(null);

  private readonly rawSelectedCellKey = signal<{ sourceId: string; colKey: string } | null>(null);
  readonly gridLlmModel = signal('');
  readonly blindDiffs = signal<BlindDiff[]>([]);
  readonly blindChecked = signal(false);
  readonly blindHasData = signal(false);
  readonly blindComparedCount = signal(0);
  readonly blindLlmUsed = signal(false);
  readonly blindLlmModel = signal<string | null>(null);
  private readonly extraBlindPayload = signal<unknown>(null);

  // Screening filter, focus & per-row state
  readonly screenFilter = signal('');
  readonly undecidedOnly = signal(false);
  readonly screenStatusFilter = signal<ScreenStatusFilter>('all');
  readonly focusedSourceId = signal('');
  readonly focusedRowAnnouncement = signal('');
  readonly selectedSourceCardId = signal('');
  readonly showAbstracts = signal(true);
  readonly reasonDrafts = signal<Record<string, string>>({});
  readonly reasonStatuses = signal<Record<string, 'saving' | 'saved'>>({});
  readonly busySources = signal<Record<string, boolean>>({});
  readonly rowErrors = signal<Record<string, string>>({});
  readonly screeningReview = signal(false);
  readonly screeningReviewId = signal('');
  readonly screenProgress = signal<ScreenProgress | null>(null);

  // Grid sorting & roving focus
  readonly gridSort = signal<GridSortMode>('title');
  readonly activeGridCellPos = signal('0:0');

  // Monotonic reset signals for colocated child drafts
  readonly resetSeq = signal(0);
  readonly inspectorResetSeq = signal(0);

  private baseLoadSeq = 0;
  private detailLoadSeq = 0;
  private sseReloadTimer: ReturnType<typeof setTimeout> | null = null;
  private inspectorHooks: InspectorHooks | null = null;
  private domHooks: ReviewsDomHooks | null = null;

  private readonly screening = new ReviewsScreeningController({
    api: this.api,
    toast: this.toast,
    activeSlug: () => this.activeSlug(),
    activeReviewId: () => this.activeReviewId(),
    grid: () => this.grid(),
    screenableCandidates: () => this.screenableCandidates(),
    inclusionsBySource: () => this.inclusionsBySource(),
    proposalsBySource: () => this.proposalsBySource(),
    screeningReview: this.screeningReview,
    screeningReviewId: this.screeningReviewId,
    screenProgress: this.screenProgress,
    reasonDrafts: this.reasonDrafts,
    reasonStatuses: this.reasonStatuses,
    busySources: this.busySources,
    rowErrors: this.rowErrors,
    error: this.error,
    isReviewStillActive: (revId, startSlug) => this.isReviewStillActive(revId, startSlug),
    loadDetail: (ref) => this.loadDetail(ref),
    loadBase: () => this.loadBase(),
    focusReason: (sourceId) => this.domHooks?.focusReason(sourceId),
  });

  private readonly batchCtx: ReviewsBatchContext = {
    api: this.api,
    toast: this.toast,
    wsState: this.wsState,
    activeSlug: () => this.activeSlug(),
    activeReviewId: () => this.activeReviewId(),
    activeReviewSlug: () => this.activeReviewSlug(),
    activeReviewAppraisal: () => this.activeReviewAppraisal(),
    grid: () => this.grid(),
    sortedGridRows: () => this.sortedGridRows(),
    gridColumnsList: () => this.gridColumnsList(),
    screenableCandidates: () => this.screenableCandidates(),
    gridLlmModel: this.gridLlmModel,
    comparingBlind: this.comparingBlind,
    launchingJob: this.launchingJob,
    error: this.error,
    blindDiffs: this.blindDiffs,
    blindChecked: this.blindChecked,
    blindHasData: this.blindHasData,
    blindComparedCount: this.blindComparedCount,
    blindLlmUsed: this.blindLlmUsed,
    blindLlmModel: this.blindLlmModel,
    extraBlindPayload: this.extraBlindPayload,
    pendingBatchConfirm: this.pendingBatchConfirm,
    loadDetail: (ref) => this.loadDetail(ref),
    screenReviewAbstracts: (ids, targetGrid, model) => this.screenReviewAbstracts(ids, targetGrid, model),
  };

  // --- Canonical review accessors ---
  readonly activeReview = computed<Record<string, unknown> | null>(() => asRecord(this.grid()?.['review']));
  readonly activeReviewId = computed(() => String(this.activeReview()?.['id'] ?? ''));
  readonly activeReviewSlug = computed(() => String(this.activeReview()?.['slug'] ?? ''));
  readonly activeReviewTitle = computed(() => String(this.activeReview()?.['title'] ?? ''));
  readonly activeReviewAppraisal = computed(() => Boolean(this.activeReview()?.['appraisal']));
  readonly activeReviewQuestions = computed<string[]>(() => asStringList(this.activeReview()?.['questions']));
  readonly activeReviewScope = computed<Record<string, unknown>>(() => asRecord(this.activeReview()?.['scope']) ?? {});
  readonly activeReviewIncludeCriteria = computed<string[]>(() => asStringList(asRecord(this.activeReview()?.['criteria'])?.['include']));
  readonly activeReviewExcludeCriteria = computed<string[]>(() => asStringList(asRecord(this.activeReview()?.['criteria'])?.['exclude']));
  readonly inclusionsCount = computed(() => ((this.grid()?.['inclusions'] as unknown[] | undefined) ?? []).length);

  readonly reviewList = computed(() => this.reviews().filter((r) => r['kind'] !== 'evaluation'));

  readonly vaultRqs = computed(() =>
    this.vaultItems().filter(
      (it) => it['kind'] === 'question' && !it['retracted'] && String(it['check_state'] ?? '') !== 'rejected',
    ),
  );

  readonly rqLabelById = computed<Map<string, string>>(() => {
    const byId = new Map<string, string>();
    for (const it of this.vaultItems()) {
      if (it['kind'] === 'question' && it['id'] && it['statement']) {
        byId.set(String(it['id']), String(it['statement']));
      }
    }
    return byId;
  });

  readonly activeReviewQuestionLabels = computed<string[]>(() => {
    const byId = this.rqLabelById();
    return this.activeReviewQuestions().map((q) => resolveQuestionLabel(q, byId));
  });

  readonly sortedGridRows = computed<Record<string, unknown>[]>(() => {
    const raw = (this.grid()?.['rows'] as Record<string, unknown>[] | undefined) ?? [];
    return sortGridRows(raw, this.gridSort());
  });

  readonly gridColumnsList = computed<Record<string, unknown>[]>(() =>
    (this.activeReview()?.['columns'] as Record<string, unknown>[] | undefined) ?? [],
  );

  readonly gridRowsById = computed<Map<string, Record<string, unknown>>>(() => {
    const byId = new Map<string, Record<string, unknown>>();
    for (const row of this.sortedGridRows()) {
      const sid = String(row['source_id'] ?? '');
      if (sid) byId.set(sid, row);
    }
    return byId;
  });

  readonly columnDataCounts = computed<Record<string, number>>(() => {
    const counts: Record<string, number> = {};
    for (const row of this.sortedGridRows()) {
      const cells = asRecord(row['cells']);
      if (!cells) continue;
      for (const [k, val] of Object.entries(cells)) {
        if (Array.isArray(val)) counts[k] = (counts[k] ?? 0) + val.length;
        else if (asRecord(val)) counts[k] = (counts[k] ?? 0) + 1;
      }
    }
    return counts;
  });

  readonly blindDataMemo = computed(() => extractBlindData(this.grid(), this.extraBlindPayload()));

  readonly inclusionsBySource = computed<Map<string, Record<string, unknown>>>(() => {
    const byId = new Map<string, Record<string, unknown>>();
    for (const inc of ((this.grid()?.['inclusions'] as Record<string, unknown>[] | undefined) ?? [])) {
      const sid = String(inc['source_id'] ?? '');
      if (sid) byId.set(sid, inc);
    }
    return byId;
  });

  readonly proposalsBySource = computed<Map<string, Record<string, unknown>>>(() => {
    const byId = new Map<string, Record<string, unknown>>();
    const revId = this.activeReviewId();
    const revSlug = this.activeReviewSlug();
    if (!revId && !revSlug) return byId;
    for (const p of this.inclusionProposals()) {
      const tid = String(p['target_id'] ?? '');
      const sep = tid.indexOf(':');
      if (sep <= 0) continue;
      const prefix = tid.slice(0, sep);
      const suffix = tid.slice(sep + 1);
      if (suffix && ((revId && prefix === revId) || (revSlug && prefix === revSlug)) && !byId.has(suffix)) {
        byId.set(suffix, p);
      }
    }
    return byId;
  });

  readonly selectedCell = computed<SelectedCell | null>(() => {
    const key = this.rawSelectedCellKey();
    if (!key) return null;
    const row = this.gridRowsById().get(key.sourceId);
    const col = this.gridColumnsList().find((c) => String(c['key'] ?? '') === key.colKey);
    if (!row || !col) return null;
    return {
      sourceId: String(row['source_id']),
      sourceSlug: String(row['slug']),
      sourceTitle: String(row['title']),
      colKey: String(col['key']),
      colLabel: String(col['label'] || col['key']),
      colKind: String(col['kind'] || 'finding'),
    };
  });

  readonly synthRqOptions = computed(() => buildReviewRqOptions(this.activeReviewQuestions(), this.vaultRqs()));

  readonly linkedSyntheses = computed(() => {
    const g = this.grid();
    if (!g) return [];
    const revId = this.activeReviewId();
    const fromGrid = (g['syntheses'] as Record<string, unknown>[] | undefined) ?? [];
    const fromItems = this.vaultItems().filter(
      (it) => isSynthesizedItem(it) && !it['retracted'] && String(it['review_id'] ?? '') === revId,
    );
    const seen = new Set<string>();
    const merged: Record<string, unknown>[] = [];
    for (const it of [...fromGrid, ...fromItems]) {
      const id = String(it['id'] ?? '');
      if (id && !seen.has(id)) {
        seen.add(id);
        merged.push(it);
      }
    }
    return merged;
  });

  readonly activeScopeCollections = computed(() => extractReviewScopeCollections(this.grid()));

  readonly scopedPapers = computed(() =>
    filterCandidatesByCollections(this.papers(), this.activeScopeCollections(), this.collections()),
  );

  readonly outOfScopeDecidedCount = computed(() => {
    if (this.activeScopeCollections().length === 0) return 0;
    const inScope = new Set(this.scopedPapers().map((p) => String(p['id'])));
    let count = 0;
    for (const src of this.papers()) {
      const sid = String(src['id']);
      if (inScope.has(sid)) continue;
      const st = this.candidateStatus(sid, String(src['slug']));
      if (st.owner === 'human' && (st.decision === 'include' || st.decision === 'exclude')) count++;
    }
    return count;
  });

  readonly filteredCandidates = computed(() => {
    const q = this.screenFilter().trim().toLowerCase();
    const undOnly = this.undecidedOnly();
    const stFilter = this.screenStatusFilter();
    const list = [...this.scopedPapers()].sort((a, b) =>
      String(a['title'] ?? a['slug'] ?? '').localeCompare(String(b['title'] ?? b['slug'] ?? ''), undefined, {
        numeric: true,
        sensitivity: 'base',
      }),
    );
    return list.filter((p) => {
      const sid = String(p['id']);
      const sslug = String(p['slug']);
      const st = this.candidateStatus(sid, sslug);
      if (undOnly && (st.cssClass === 'included' || st.cssClass === 'excluded')) return false;
      if (stFilter !== 'all' && st.cssClass !== stFilter) return false;
      if (!q) return true;
      const authors = Array.isArray(p['authors']) ? (p['authors'] as unknown[]).join(' ') : String(p['authors'] ?? '');
      return `${p['title'] ?? ''} ${sslug} ${p['year'] ?? ''} ${authors}`.toLowerCase().includes(q);
    });
  });

  readonly selectedSourceCard = computed<Record<string, unknown> | null>(() => {
    const id = this.selectedSourceCardId();
    return id ? (this.filteredCandidates().find((p) => String(p['id']) === id) ?? null) : null;
  });

  readonly screeningStats = computed(() => {
    let included = 0;
    let excluded = 0;
    let proposed = 0;
    let undecided = 0;
    for (const src of this.scopedPapers()) {
      const st = this.candidateStatus(String(src['id']), String(src['slug']));
      if (st.cssClass === 'included') included++;
      else if (st.cssClass === 'excluded') excluded++;
      else if (st.cssClass === 'proposed') proposed++;
      else undecided++;
    }
    return { included, excluded, proposed, undecided };
  });

  readonly screenableCandidates = computed(() =>
    this.scopedPapers().filter((src) => this.candidateStatus(String(src['id']), String(src['slug'])).cssClass === 'undecided'),
  );

  readonly gridAbstracts = computed<Record<string, { text?: string; is_abstract?: boolean }>>(
    () => (this.grid()?.['abstracts'] as Record<string, { text?: string; is_abstract?: boolean }> | undefined) ?? {},
  );

  readonly screeningStatusBySource = computed<Map<string, ScreeningStatus>>(() => {
    const byId = new Map<string, ScreeningStatus>();
    for (const src of this.filteredCandidates()) {
      const sid = String(src['id']);
      byId.set(sid, this.candidateStatus(sid, String(src['slug'])));
    }
    return byId;
  });

  readonly currentProfileCell = computed<Record<string, unknown> | null>(() => {
    const sc = this.selectedCell();
    if (!sc) return null;
    const cells = asRecord(this.gridRowsById().get(sc.sourceId)?.['cells']);
    return asRecord(cells?.[sc.colKey]);
  });

  readonly currentFindingCells = computed<Record<string, unknown>[]>(() => {
    const sc = this.selectedCell();
    if (!sc) return [];
    const val = asRecord(this.gridRowsById().get(sc.sourceId)?.['cells'])?.[sc.colKey];
    return Array.isArray(val) ? (val as Record<string, unknown>[]) : [];
  });

  readonly currentBlindCell = computed<BlindCellInfo | null>(() => {
    const sc = this.selectedCell();
    if (!sc) return null;
    const srcEntry = this.blindDataMemo().bySource.get(sc.sourceId);
    const colEntry = srcEntry?.cells[sc.colKey];
    const diff = this.blindDiffs().find((d) => d.source_id === sc.sourceId && d.column === sc.colKey);
    const value = colEntry?.value || diff?.blind_value || '';
    const fallbackStance = sc.colKind === 'profile' ? '' : (srcEntry?.stance || '');
    const stance = colEntry?.stance || diff?.blind || fallbackStance;
    const quote = colEntry?.quote || diff?.blind_quote || '';
    return value || stance || quote ? { value, stance, quote } : null;
  });

  registerInspectorHooks(hooks: InspectorHooks): () => void {
    this.inspectorHooks = hooks;
    return () => {
      if (this.inspectorHooks === hooks) this.inspectorHooks = null;
    };
  }

  registerDomHooks(hooks: ReviewsDomHooks): void {
    this.domHooks = hooks;
  }

  cancelActiveInspectorSubform(): boolean {
    return this.inspectorHooks?.cancel() ?? false;
  }

  private resetInspectorSubforms(): void {
    this.inspectorHooks?.reset();
    this.inspectorResetSeq.update((n) => n + 1);
  }

  private clearSseReloadTimer(): void {
    if (this.sseReloadTimer !== null) {
      clearTimeout(this.sseReloadTimer);
      this.sseReloadTimer = null;
    }
  }

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.screening.dispose();
      this.clearSseReloadTimer();
    });

    let loadedOnce = false;
    watchEventsTables(
      this.events,
      REVIEWS_SSE_TABLES,
      () => {
        if (!loadedOnce) {
          loadedOnce = true;
          void this.loadBase();
          return;
        }
        if (this.screeningReview()) {
          this.screening.pendingSseReloadAfterScreen = true;
          return;
        }
        this.clearSseReloadTimer();
        this.sseReloadTimer = setTimeout(() => {
          this.sseReloadTimer = null;
          void this.loadBase();
          const slug = this.activeSlug();
          if (slug) void this.loadDetail(slug);
        }, 250);
      },
      { loadImmediately: true },
    );

    // Reset review-scoped state & child drafts when switching activeSlug
    effect(() => {
      const slug = this.activeSlug();
      ++this.detailLoadSeq;
      this.screening.clearReasonStatusTimers();
      this.reasonDrafts.set({});
      this.reasonStatuses.set({});
      this.rowErrors.set({});
      this.selectedSourceCardId.set('');
      this.focusedSourceId.set('');
      this.focusedRowAnnouncement.set('');
      this.activeGridCellPos.set('0:0');
      this.refreshError.set('');
      this.confirmDeleteReview.set(false);
      this.pendingBatchConfirm.set(null);
      this.grid.set(null);
      this.rawSelectedCellKey.set(null);
      this.configOpen.set(false);
      this.blindChecked.set(false);
      this.blindDiffs.set([]);
      this.blindHasData.set(false);
      this.blindComparedCount.set(0);
      this.blindLlmUsed.set(false);
      this.blindLlmModel.set(null);
      this.extraBlindPayload.set(null);
      untracked(() => {
        this.resetInspectorSubforms();
        this.resetSeq.update((n) => n + 1);
      });
      if (!slug) {
        this.loading.set(false);
        return;
      }
      untracked(() => void this.loadDetail(slug));
    });

    // Clear stale cell selection / inspector forms if Config removes the column or SSE removes the row
    effect(() => {
      const raw = this.rawSelectedCellKey();
      const g = this.grid();
      const resolved = this.selectedCell();
      if (raw && g && !resolved) {
        untracked(() => {
          this.rawSelectedCellKey.set(null);
          this.resetInspectorSubforms();
        });
      }
    });

    // Clear selectedSourceCardId if filters or scope hide the selected source
    effect(() => {
      const id = this.selectedSourceCardId();
      const visible = this.selectedSourceCard();
      if (id && this.papers().length > 0 && !visible) {
        untracked(() => this.selectedSourceCardId.set(''));
      }
    });

    // Sync active step and selected cell from URL query params (U6-14)
    effect(() => {
      const slug = this.activeSlug();
      const qpm = this.queryParamMap();
      if (!slug || !qpm) return;
      const desiredStep = parseStepParam(qpm.get('step'));
      if (untracked(() => this.step()) !== desiredStep) this.step.set(desiredStep);
      const cellParam = (qpm.get('cell') ?? '').trim();
      const g = this.grid();
      if (desiredStep === 'grid' && cellParam && g) {
        const sepIdx = cellParam.indexOf(':');
        if (sepIdx > 0) {
          const sid = cellParam.slice(0, sepIdx);
          const colKey = cellParam.slice(sepIdx + 1);
          const cur = untracked(() => this.selectedCell());
          if (!cur || cur.sourceId !== sid || cur.colKey !== colKey) {
            const row = this.gridRowsById().get(sid);
            const col = this.gridColumnsList().find((c) => String(c['key']) === colKey);
            if (row && col) this.setSelectedCellInternal(row, col);
          }
        }
      } else if (!cellParam && untracked(() => this.rawSelectedCellKey())) {
        this.rawSelectedCellKey.set(null);
        this.resetInspectorSubforms();
      }
    });
  }

  /** Shared mutation wrapper collapsing repeated mutating-guard/toast/reload boilerplate. */
  async runMutation<T = unknown>(
    task: () => Promise<{ error?: unknown; data?: T } | void>,
    opts: {
      okMsg?: string;
      okKind?: 'success' | 'info';
      errMsg: string;
      reloadDetail?: boolean;
      reloadBase?: boolean;
      onSuccess?: (data?: T) => void | Promise<void>;
    },
  ): Promise<boolean> {
    if (this.mutating()) return false;
    this.mutating.set(true);
    try {
      const res = await task();
      if (res && res.error) {
        this.toast.show(extractError(res.error, opts.errMsg), 'error');
        return false;
      }
      await opts.onSuccess?.(res?.data);
      if (opts.okMsg) this.toast.show(opts.okMsg, opts.okKind ?? 'success');
      const revId = this.activeReviewId();
      const reloads: Promise<void>[] = [];
      if (opts.reloadDetail && revId) reloads.push(this.loadDetail(revId));
      if (opts.reloadBase) reloads.push(this.loadBase());
      if (reloads.length > 0) await Promise.all(reloads);
      return true;
    } catch (e) {
      this.toast.show(extractError(e, opts.errMsg), 'error');
      return false;
    } finally {
      this.mutating.set(false);
    }
  }

  async loadBase(): Promise<void> {
    const seq = ++this.baseLoadSeq;
    try {
      const [r, p, prop, items, cols] = await Promise.all([
        this.api.client.GET('/api/reviews', { params: { query: { kind: 'review' } } }),
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
        this.api.client.GET('/api/proposals', { params: { query: { status: 'open', kind: 'inclusion' } } }),
        this.api.client.GET('/api/knowledge/items'),
        this.api.client.GET('/api/collections'),
      ]);
      if (seq !== this.baseLoadSeq) return;
      if (r.data) this.reviews.set(r.data as Record<string, unknown>[]);
      if (p.data) this.papers.set(p.data as Record<string, unknown>[]);
      if (prop.data) this.inclusionProposals.set(prop.data as Record<string, unknown>[]);
      if (items.data) this.vaultItems.set(items.data as Record<string, unknown>[]);
      if (cols.data) this.collections.set(cols.data as Record<string, unknown>[]);
    } catch {
      // Transient base refresh failure should not crash the page.
    }
  }

  async loadDetail(ref: string): Promise<void> {
    const seq = ++this.detailLoadSeq;
    if (!untracked(() => this.grid())) this.loading.set(true);
    this.error.set('');
    try {
      const res = await this.api.client.GET('/api/reviews/{ref}/grid', { params: { path: { ref } } });
      const active = this.activeSlug();
      if (seq !== this.detailLoadSeq || !active) return;
      if (res.data) {
        const data = res.data as Record<string, unknown>;
        const revObj = asRecord(data['review']) ?? {};
        const returnedSlug = String(revObj['slug'] ?? '');
        const returnedId = String(revObj['id'] ?? '');
        if ((returnedSlug || returnedId) && active !== returnedSlug && active !== returnedId) return;
        this.grid.set(data);
        this.refreshError.set('');
      } else if (res.error) {
        const msg = extractError(res.error, 'Failed to load review');
        if ((res.response?.status ?? 0) === 404 || !this.grid()) {
          this.grid.set(null);
          this.error.set(msg);
        } else {
          this.refreshError.set(msg);
          this.toast.show(msg, 'error');
        }
      }
    } catch (e) {
      if (seq !== this.detailLoadSeq || !this.activeSlug()) return;
      const msg = e instanceof Error ? e.message : 'Failed to refresh review';
      if (!this.grid()) this.error.set(msg);
      else {
        this.refreshError.set(msg);
        this.toast.show(msg, 'error');
      }
    } finally {
      if (seq === this.detailLoadSeq) this.loading.set(false);
    }
  }

  retryLoadDetail(): void {
    const slug = this.activeSlug();
    if (slug) void this.loadDetail(slug);
  }

  openReview(slug: string): void {
    this.step.set('scope');
    this.rawSelectedCellKey.set(null);
    this.resetInspectorSubforms();
    void this.router.navigate(['/reviews', slug], { queryParams: { step: '1' } });
  }

  backToList(): void {
    void this.router.navigate(['/reviews']);
  }

  setStep(next: ReviewStep): void {
    this.step.set(next);
    this.pendingBatchConfirm.set(null);
    const queryParams: Record<string, string | null> = { step: stepToParam(next) };
    if (next !== 'scope') this.selectedSourceCardId.set('');
    if (next !== 'grid') {
      this.rawSelectedCellKey.set(null);
      this.resetInspectorSubforms();
      queryParams['cell'] = null;
    }
    void this.router.navigate([], { relativeTo: this.route, queryParams, queryParamsHandling: 'merge' });
  }

  isReviewStillActive(revId: string, startSlug: string): boolean {
    const active = this.activeSlug();
    if (startSlug && active !== startSlug) return false;
    if (this.grid() !== null) return this.activeReviewId() === revId;
    return Boolean(active) && (active === startSlug || active === revId);
  }

  async saveReviewConfig(body: {
    title: string;
    questions: string[];
    columns: Record<string, unknown>[];
    criteria: { include: string[]; exclude: string[] };
    appraisal: boolean;
    scope: Record<string, unknown>;
  }): Promise<boolean> {
    const revId = this.activeReviewId();
    const startSlug = this.activeSlug();
    if (!revId || !body.title.trim()) return false;
    this.saving.set(true);
    this.error.set('');
    try {
      const res = await this.api.client.PATCH('/api/reviews/{ref}', { params: { path: { ref: revId } }, body });
      if (res.error) {
        const msg = extractError(res.error, 'Update review failed');
        if (this.isReviewStillActive(revId, startSlug)) this.error.set(msg);
        this.toast.show(msg, 'error');
        return false;
      }
      const stillActive = this.isReviewStillActive(revId, startSlug);
      if (stillActive) this.configOpen.set(false);
      this.toast.show('Review configuration saved', 'success');
      if (stillActive) await Promise.all([this.loadDetail(revId), this.loadBase()]);
      else await this.loadBase();
      return true;
    } catch (e) {
      const msg = extractError(e, 'Update review failed');
      if (this.isReviewStillActive(revId, startSlug)) this.error.set(msg);
      this.toast.show(msg, 'error');
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  async deleteReview(reviewId = this.activeReviewId()): Promise<void> {
    if (!reviewId || this.mutating()) return;
    if (this.screeningReviewId() === reviewId) this.stopReviewScreen();
    const ok = await this.runMutation(
      async () => {
        await this.api.rawRequest('DELETE', `/api/reviews/${encodeURIComponent(reviewId)}`);
      },
      {
        okMsg: 'Review deleted',
        okKind: 'info',
        errMsg: 'Failed to delete review',
        onSuccess: async () => {
          ++this.detailLoadSeq;
          this.confirmDeleteReview.set(false);
          this.grid.set(null);
          this.rawSelectedCellKey.set(null);
          this.resetInspectorSubforms();
          await this.loadBase();
        },
      },
    );
    if (ok) void this.router.navigate(['/reviews']);
  }

  async toggleReviewScopeCollection(name: string): Promise<void> {
    const clean = name.trim();
    if (!clean) return;
    const current = this.activeScopeCollections();
    const next = current.includes(clean) ? current.filter((c) => c !== clean) : [...current, clean];
    await this.setReviewScopeCollections(next);
  }

  async setReviewScopeCollections(nextCollections: string[]): Promise<void> {
    const revId = this.activeReviewId();
    const startSlug = this.activeSlug();
    if (!revId) return;
    const nextScope = mergeScopeCollections(this.activeReviewScope(), nextCollections);
    await this.runMutation(
      () => this.api.client.PATCH('/api/reviews/{ref}', { params: { path: { ref: revId } }, body: { scope: nextScope } }),
      {
        errMsg: 'Failed to update collection scope',
        onSuccess: async (data) => {
          const stillActive = this.isReviewStillActive(revId, startSlug);
          if (stillActive) {
            this.grid.update((cur) => {
              if (!cur) return cur;
              const curRev = asRecord(cur['review']) ?? {};
              if (String(curRev['id'] ?? '') !== revId) return cur;
              const returned = asRecord(data);
              return { ...cur, review: returned?.['id'] ? returned : { ...curRev, scope: nextScope } };
            });
            if (this.activeSlug()) await Promise.all([this.loadDetail(revId), this.loadBase()]);
          } else if (this.activeSlug() || startSlug) {
            await this.loadBase();
          }
        },
      },
    );
  }

  // --- Step 1: Screening (delegated to ReviewsScreeningController) ---
  toggleUndecidedOnly(): void {
    this.undecidedOnly.update((v) => !v);
    if (this.undecidedOnly()) {
      const sf = this.screenStatusFilter();
      if (sf === 'included' || sf === 'excluded') this.screenStatusFilter.set('all');
    }
  }

  toggleStatusFilter(target: ScreenStatusFilter): void {
    if (this.screenStatusFilter() === target) {
      this.screenStatusFilter.set('all');
    } else {
      this.screenStatusFilter.set(target);
      if (target === 'included' || target === 'excluded') this.undecidedOnly.set(false);
    }
  }

  clearScreeningFilters(): void {
    this.screenFilter.set('');
    this.undecidedOnly.set(false);
    this.screenStatusFilter.set('all');
  }

  toggleShowAbstracts(): void {
    this.showAbstracts.update((v) => !v);
  }

  toggleSourceCard(sourceId: string): void {
    this.focusedSourceId.set(sourceId);
    this.selectedSourceCardId.update((cur) => (cur === sourceId ? '' : sourceId));
  }

  closeSourceCard(): void {
    this.selectedSourceCardId.set('');
  }

  stopReviewScreen(): void {
    this.screening.stopReviewScreen();
  }

  screenReviewAbstracts(
    candidateIdsSnapshot?: readonly string[],
    targetGrid?: Record<string, unknown> | null,
    model?: string,
  ): Promise<void> {
    return this.screening.screenReviewAbstracts(candidateIdsSnapshot, targetGrid, model);
  }

  candidateStatus(sourceId: string, sourceSlug: string): ScreeningStatus {
    return this.screening.candidateStatus(sourceId, sourceSlug);
  }

  setReasonDraft(sourceId: string, value: string): void {
    this.reasonDrafts.update((m) => ({ ...m, [sourceId]: value }));
  }

  clearRowError(sourceId: string): void {
    this.screening.clearRowError(sourceId);
  }

  saveReasonIfChanged(sourceId: string, st: ScreeningStatus): Promise<void> {
    return this.screening.saveReasonIfChanged(sourceId, st);
  }

  decideSource(
    sourceId: string,
    sourceSlug: string,
    decision: 'include' | 'exclude' | 'maybe',
    proposalId: string,
  ): Promise<void> {
    return this.screening.decideSource(sourceId, sourceSlug, decision, proposalId);
  }

  // --- Step 2: Grid & Cell Inspector ---
  private setSelectedCellInternal(row: Record<string, unknown>, col: Record<string, unknown>, rIdx?: number, cIdx?: number): void {
    this.resetInspectorSubforms();
    this.rawSelectedCellKey.set({ sourceId: String(row['source_id']), colKey: String(col['key']) });
    if (rIdx !== undefined && cIdx !== undefined) this.activeGridCellPos.set(`${rIdx}:${cIdx}`);
  }

  selectCell(row: Record<string, unknown>, col: Record<string, unknown>, rIdx?: number, cIdx?: number): void {
    this.setSelectedCellInternal(row, col, rIdx, cIdx);
    const cellVal = `${String(row['source_id'])}:${String(col['key'])}`;
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { step: '2', cell: cellVal },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    this.domHooks?.scrollInspectorIfNotSticky();
  }

  openCellByIds(sourceId: string, colKey: string): void {
    const rows = this.sortedGridRows();
    const cols = this.gridColumnsList();
    const rIdx = rows.findIndex((r) => String(r['source_id']) === sourceId);
    const cIdx = cols.findIndex((c) => String(c['key']) === colKey);
    if (rIdx >= 0 && cIdx >= 0) this.selectCell(rows[rIdx], cols[cIdx], rIdx, cIdx);
  }

  closeCellInspector(): void {
    this.rawSelectedCellKey.set(null);
    this.resetInspectorSubforms();
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { cell: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  // --- Cell Inspector CRUD mutations ---
  saveProfileCellEdit(sc: SelectedCell, value: string, quoteId: string | null, onSuccess?: () => void): Promise<boolean> {
    const clean = value.trim();
    if (!clean) return Promise.resolve(false);
    return this.runMutation(
      () =>
        this.api.client.PUT('/api/sources/{ref}/profile/{field}', {
          params: { path: { ref: sc.sourceId, field: sc.colKey } },
          body: { value: clean, quote_id: quoteId },
        }),
      { okMsg: 'Profile value saved', errMsg: 'Failed to save profile value', reloadDetail: true, onSuccess },
    );
  }

  saveFindingEdit(
    itemId: string,
    statement: string,
    stance: 'supports' | 'contests' | 'mixed' | '',
    onSuccess?: () => void,
  ): Promise<boolean> {
    const clean = statement.trim();
    if (!clean) return Promise.resolve(false);
    return this.runMutation(
      () =>
        this.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { statement: clean, stance: stance || null },
        }),
      { okMsg: 'Finding updated', errMsg: 'Failed to update finding', reloadDetail: true, onSuccess },
    );
  }

  submitAddFinding(
    sc: SelectedCell,
    payload: {
      statement: string;
      stance: 'supports' | 'contests' | 'mixed' | '';
      quoteId: string;
      quoteText: string;
      quotes?: Array<{ quoteId: string; text: string }>;
    },
    onSuccess?: () => void,
  ): Promise<boolean> {
    const statement = payload.statement.trim();
    const revId = this.activeReviewId();
    if (!statement || !revId) return Promise.resolve(false);
    const quoteInputs =
      payload.quotes && payload.quotes.length > 0
        ? payload.quotes
        : [{ quoteId: payload.quoteId, text: payload.quoteText }];
    return this.runMutation(
      async () => {
        const quoteIds: string[] = [];
        for (const entry of quoteInputs) {
          let qid = (entry.quoteId || '').trim();
          if (!qid) {
            const qText = (entry.text || '').trim();
            if (!qText) continue;
            const qRes = await this.claimSubmit.createVerifiedQuote({
              source_id: sc.sourceId,
              text: qText,
              allowUnverifiedFallback: false,
              fallbackError: 'Could not verify verbatim quote in source',
            });
            if (!qRes.ok || !qRes.quoteId) {
              return { error: qRes.error ?? 'Could not verify verbatim quote in source' };
            }
            qid = qRes.quoteId;
          }
          if (qid && !quoteIds.includes(qid)) quoteIds.push(qid);
        }
        if (quoteIds.length === 0) {
          return { error: 'Select or paste a verbatim backing quote' };
        }
        return this.api.client.POST('/api/knowledge/items', {
          body: {
            kind: 'finding',
            statement,
            source_id: sc.sourceId,
            review_id: revId,
            review_col: sc.colKey,
            stance: payload.stance || null,
            quote_ids: quoteIds,
          },
        });
      },
      { okMsg: 'Finding added to cell', errMsg: 'Failed to add finding', reloadDetail: true, onSuccess },
    );
  }

  addQuoteToFinding(
    sc: SelectedCell,
    itemId: string,
    existingQuoteIds: string[],
    payload: { quoteId: string; quoteText: string },
    onSuccess?: () => void,
  ): Promise<boolean> {
    return this.runMutation(
      async () => {
        let qid = payload.quoteId.trim();
        if (!qid) {
          const qText = payload.quoteText.trim();
          if (!qText) return { error: 'Select or paste a verbatim backing quote' };
          const qRes = await this.claimSubmit.createVerifiedQuote({
            source_id: sc.sourceId,
            text: qText,
            allowUnverifiedFallback: false,
            fallbackError: 'Could not verify verbatim quote in source',
          });
          if (!qRes.ok || !qRes.quoteId) {
            return { error: qRes.error ?? 'Could not verify verbatim quote in source' };
          }
          qid = qRes.quoteId;
        }
        if (!qid || existingQuoteIds.includes(qid)) {
          return { data: {} };
        }
        return this.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { quote_ids: [...existingQuoteIds, qid] },
        });
      },
      { okMsg: 'Quotation added to finding', errMsg: 'Failed to add quotation', reloadDetail: true, onSuccess },
    );
  }

  removeQuoteFromFinding(itemId: string, existingQuoteIds: string[], quoteId: string): Promise<boolean> {
    const nextIds = existingQuoteIds.filter((id) => id !== quoteId);
    if (nextIds.length === 0) return Promise.resolve(false);
    return this.runMutation(
      () =>
        this.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { quote_ids: nextIds },
        }),
      { okMsg: 'Quotation removed from finding', errMsg: 'Failed to remove quotation', reloadDetail: true },
    );
  }

  approveProfileCell(sourceId: string, field: string): Promise<boolean> {
    return this.runMutation(
      () =>
        this.api.client.POST('/api/sources/{ref}/profile/{field}/check', {
          params: { path: { ref: sourceId, field } },
          body: { verdict: 'accept', note: '' },
        }),
      { okMsg: 'Cell approved', errMsg: 'Approve failed', reloadDetail: true },
    );
  }

  rejectProfileCell(sourceId: string, field: string, note: string, onSuccess?: () => void): Promise<boolean> {
    const clean = note.trim();
    if (!clean) return Promise.resolve(false);
    return this.runMutation(
      () =>
        this.api.client.POST('/api/sources/{ref}/profile/{field}/check', {
          params: { path: { ref: sourceId, field } },
          body: { verdict: 'reject', note: clean },
        }),
      { okMsg: 'Cell rejected', okKind: 'info', errMsg: 'Reject failed', reloadDetail: true, onSuccess },
    );
  }

  deleteProfileCell(sourceId: string, field: string, onSuccess?: () => void): Promise<boolean> {
    return this.runMutation(
      () => this.api.client.DELETE('/api/sources/{ref}/profile/{field}', { params: { path: { ref: sourceId, field } } }),
      { okMsg: 'Profile field deleted', okKind: 'info', errMsg: 'Delete failed', reloadDetail: true, onSuccess },
    );
  }

  approveFinding(itemId: string): Promise<boolean> {
    return this.runMutation(
      async () => {
        if ((await this.check.approve(itemId, 'Finding approved')) && this.activeReviewId()) {
          await this.loadDetail(this.activeReviewId());
        }
      },
      { errMsg: 'Approve failed' },
    );
  }

  rejectFinding(itemId: string, note: string, onSuccess?: () => void): Promise<boolean> {
    const clean = note.trim();
    if (!clean) return Promise.resolve(false);
    return this.runMutation(
      () =>
        this.api.client.POST('/api/knowledge/items/{item_id}/check', {
          params: { path: { item_id: itemId } },
          body: { verdict: 'reject', note: clean },
        }),
      { okMsg: 'Finding rejected', okKind: 'info', errMsg: 'Reject failed', reloadDetail: true, onSuccess },
    );
  }

  deleteFindingCell(itemId: string, onSuccess?: () => void): Promise<boolean> {
    return this.runMutation(
      () => this.api.client.DELETE('/api/knowledge/items/{item_id}', { params: { path: { item_id: itemId } } }),
      { okMsg: 'Finding deleted', okKind: 'info', errMsg: 'Delete failed', reloadDetail: true, onSuccess },
    );
  }

  // --- Blind comparison & Batch jobs (delegated to reviews-batch.helpers.ts) ---
  gridModelPlaceholder(action?: 'fill_cells' | 'blind_second_reader' | 'compare_blind' | 'screen_abstracts'): string {
    return resolveGridModelPlaceholder(this.wsState, action);
  }

  compareBlind(overrideModel?: string): Promise<void> {
    return runCompareBlind(this.batchCtx, overrideModel);
  }

  // --- Step 3: Synthesize & Export ---
  openInSynth(): void {
    void this.router.navigate(['/synth'], { queryParams: { review: this.activeReviewSlug() } });
  }

  async exportReviewCsv(): Promise<void> {
    const revId = this.activeReviewId();
    if (!revId || this.exportingCsv()) return;
    this.exportingCsv.set(true);
    try {
      const csv = await this.api.fetchExportText(`/api/export/review/${encodeURIComponent(revId)}?fmt=csv`);
      downloadTextFile(`review-${this.activeReviewSlug() || revId}.csv`, csv, 'text/csv;charset=utf-8');
      this.toast.show('Review exported as CSV', 'success');
    } catch (e) {
      this.toast.show(extractError(e, 'CSV export failed'), 'error');
    } finally {
      this.exportingCsv.set(false);
    }
  }

  requestBatchConfirm(kind: BatchConfirmKind): void {
    const pending = buildPendingBatchConfirm(this.batchCtx, kind);
    if (pending) this.pendingBatchConfirm.set(pending);
  }

  cancelBatchConfirm(): void {
    this.pendingBatchConfirm.set(null);
  }

  confirmBatchAction(overrideModel?: string): Promise<void> {
    return executeBatchConfirm(this.batchCtx, overrideModel);
  }

  launchJob(cmd: 'propose' | 'verify', text: string, successMsg: string, model?: string): Promise<void> {
    return runLaunchReviewJob(this.batchCtx, cmd, text, successMsg, model);
  }

  // --- Navigation / Citation helpers ---
  openQuoteRef(sourceSlug: string, quoteId: string): void {
    if (quoteId.startsWith('q-')) this.cite.openItem(quoteId);
    else this.cite.openSource(sourceSlug);
  }

  openQuoteObj(sourceSlug: string, q: Record<string, unknown>): void {
    this.cite.openSource(sourceSlug, {
      page: typeof q['page'] === 'number' ? q['page'] : undefined,
      quote: q['text'] ? String(q['text']) : undefined,
      blockId: q['block_id'] ? String(q['block_id']) : undefined,
    });
  }

  openFindingInCheck(itemId: string): void {
    void this.check.open([itemId]);
  }
}

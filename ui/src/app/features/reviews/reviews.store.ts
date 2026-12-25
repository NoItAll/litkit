import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { EventsService } from '../../core/events.service';
import { ToastService } from '../../core/toast.service';
import { asRecord, asStringList, extractError } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import {
  BatchConfirmKind,
  BlindCellInfo,
  BlindDiff,
  GridSortMode,
  OFFLINE_AGENT_TOOLTIP,
  PendingBatchConfirm,
  REVIEWS_SSE_TABLES,
  ReviewStep,
  ScreenStatusFilter,
  ScreeningStatus,
  SelectedCell,
  buildBatchConfirmDetails,
  buildReviewRqOptions,
  extractBlindData,
  extractReviewScopeCollections,
  filterCandidatesByCollections,
  mergeScopeCollections,
  parseCompareBlindResponse,
  parseStepParam,
  planScreeningAction,
  resolveQuestionLabel,
  resolveScreeningReason,
  sortGridRows,
  stepToParam,
} from './review-helpers';

export interface ScreenProgress {
  current: number;
  total: number;
  included: number;
  excluded: number;
}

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
  readonly blindDiffs = signal<BlindDiff[]>([]);
  readonly blindChecked = signal(false);
  readonly blindHasData = signal(false);
  readonly blindComparedCount = signal(0);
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
  private pendingSseReloadAfterScreen = false;
  private cancelReviewScreen = false;
  private readonly reasonStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private inspectorHooks: InspectorHooks | null = null;
  private domHooks: ReviewsDomHooks | null = null;

  // --- Canonical review accessors (replaces 13 review*(g) methods) ---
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
      (it) => it['kind'] === 'synthesized' && !it['retracted'] && String(it['review_id'] ?? '') === revId,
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

  private clearReasonStatusTimers(): void {
    for (const timer of this.reasonStatusTimers.values()) clearTimeout(timer);
    this.reasonStatusTimers.clear();
  }

  private clearSseReloadTimer(): void {
    if (this.sseReloadTimer !== null) {
      clearTimeout(this.sseReloadTimer);
      this.sseReloadTimer = null;
    }
  }

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.cancelReviewScreen = true;
      this.clearReasonStatusTimers();
      this.clearSseReloadTimer();
    });

    const openedAt = this.events.revision();
    effect(() => {
      const rev = this.events.revision();
      const tables = untracked(() => this.events.lastTables());
      if (rev > openedAt && tables.length > 0 && !tables.some((t) => REVIEWS_SSE_TABLES.has(t))) return;
      untracked(() => {
        if (rev === openedAt) {
          void this.loadBase();
          return;
        }
        if (this.screeningReview()) {
          this.pendingSseReloadAfterScreen = true;
          return;
        }
        this.clearSseReloadTimer();
        this.sseReloadTimer = setTimeout(() => {
          this.sseReloadTimer = null;
          void this.loadBase();
          const slug = this.activeSlug();
          if (slug) void this.loadDetail(slug);
        }, 250);
      });
    });

    // Reset review-scoped state & child drafts when switching activeSlug
    effect(() => {
      const slug = this.activeSlug();
      ++this.detailLoadSeq;
      this.clearReasonStatusTimers();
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

  async saveReviewConfig(body: {
    title: string;
    questions: string[];
    columns: Record<string, unknown>[];
    criteria: { include: string[]; exclude: string[] };
    appraisal: boolean;
    scope: Record<string, unknown>;
  }): Promise<boolean> {
    const revId = this.activeReviewId();
    if (!revId || !body.title.trim()) return false;
    this.saving.set(true);
    this.error.set('');
    try {
      const res = await this.api.client.PATCH('/api/reviews/{ref}', { params: { path: { ref: revId } }, body });
      if (res.error) {
        const msg = extractError(res.error, 'Update review failed');
        this.error.set(msg);
        this.toast.show(msg, 'error');
        return false;
      }
      this.configOpen.set(false);
      this.toast.show('Review configuration saved', 'success');
      await Promise.all([this.loadDetail(revId), this.loadBase()]);
      return true;
    } catch (e) {
      const msg = extractError(e, 'Update review failed');
      this.error.set(msg);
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
    if (!revId) return;
    const nextScope = mergeScopeCollections(this.activeReviewScope(), nextCollections);
    await this.runMutation(
      () => this.api.client.PATCH('/api/reviews/{ref}', { params: { path: { ref: revId } }, body: { scope: nextScope } }),
      {
        errMsg: 'Failed to update collection scope',
        onSuccess: async (data) => {
          this.grid.update((cur) => {
            if (!cur) return cur;
            const curRev = asRecord(cur['review']) ?? {};
            const returned = asRecord(data);
            return { ...cur, review: returned?.['id'] ? returned : { ...curRev, scope: nextScope } };
          });
          if (this.activeSlug()) await Promise.all([this.loadDetail(revId), this.loadBase()]);
        },
      },
    );
  }

  // --- Step 1: Screening ---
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
    this.cancelReviewScreen = true;
  }

  async screenReviewAbstracts(candidateIdsSnapshot?: readonly string[], targetGrid?: Record<string, unknown> | null): Promise<void> {
    const revObj = asRecord((targetGrid ?? this.grid())?.['review']);
    const revId = String(revObj?.['id'] ?? '');
    const revSlug = String(revObj?.['slug'] ?? '');
    const candidates = candidateIdsSnapshot
      ? [...candidateIdsSnapshot]
      : this.screenableCandidates().map((s) => String(s['id']));
    if (!revId || candidates.length === 0 || this.screeningReview()) return;
    this.screeningReview.set(true);
    this.screeningReviewId.set(revId);
    this.cancelReviewScreen = false;
    this.pendingSseReloadAfterScreen = false;
    let totalIncluded = 0;
    let totalExcluded = 0;
    let attempted = 0;
    let failed = 0;
    let abortedNotFound = false;
    let firstErr = '';
    try {
      for (let i = 0; i < candidates.length; i++) {
        if (this.cancelReviewScreen) break;
        this.screenProgress.set({ current: i + 1, total: candidates.length, included: totalIncluded, excluded: totalExcluded });
        attempted += 1;
        try {
          const res = await this.api.client.POST('/api/reviews/{ref}/screen-sources', {
            params: { path: { ref: revId } },
            body: { source_ids: [candidates[i]] },
          });
          if (res.error || !res.data) {
            failed += 1;
            if (!firstErr) firstErr = extractError(res.error, 'Screening failed');
            if (res.response?.status === 404) {
              abortedNotFound = true;
              break;
            }
            continue;
          }
          const d = res.data as Record<string, unknown>;
          totalIncluded += Number(d['included'] ?? 0);
          totalExcluded += Number(d['excluded'] ?? 0);
          this.screenProgress.set({ current: i + 1, total: candidates.length, included: totalIncluded, excluded: totalExcluded });
        } catch (err) {
          failed += 1;
          if (!firstErr) firstErr = extractError(err, 'Screening failed');
        }
      }
      const needsReload = totalIncluded + totalExcluded > 0 || this.pendingSseReloadAfterScreen;
      this.pendingSseReloadAfterScreen = false;
      if (needsReload) {
        const active = this.activeSlug();
        const stillOnReview =
          (this.grid() !== null && this.activeReviewId() === revId) ||
          (Boolean(active) && (active === revSlug || active === revId));
        if (stillOnReview) await Promise.all([this.loadDetail(revId), this.loadBase()]);
        else await this.loadBase();
      }
      const stopped = this.cancelReviewScreen && attempted < candidates.length;
      const stoppedNote = stopped ? ` (stopped after ${attempted} of ${candidates.length})` : '';
      const failNote = failed > 0 ? ` (${failed} failed)` : '';
      if (abortedNotFound && totalIncluded + totalExcluded === 0) {
        this.toast.show(firstErr || 'Review no longer exists', 'error');
      } else if (failed > 0 && totalIncluded + totalExcluded === 0) {
        this.toast.show(`${firstErr || 'Screening failed'}${stoppedNote}`, 'error');
      } else if (totalIncluded + totalExcluded > 0) {
        this.toast.show(
          `Screened ${totalIncluded + totalExcluded} source(s): ${totalIncluded} proposed include, ${totalExcluded} proposed exclude${stoppedNote}${failNote}`,
          failed > 0 ? 'info' : 'success',
        );
      } else {
        this.toast.show(`No undecided sources screened${stoppedNote}`, 'info');
      }
    } finally {
      this.screeningReview.set(false);
      this.screeningReviewId.set('');
      this.screenProgress.set(null);
      this.cancelReviewScreen = false;
      this.pendingSseReloadAfterScreen = false;
    }
  }

  candidateStatus(sourceId: string, sourceSlug: string): ScreeningStatus {
    const inc = this.inclusionsBySource().get(sourceId);
    const prop = this.proposalsBySource().get(sourceId) ?? this.proposalsBySource().get(sourceSlug);
    const propId = prop ? String(prop['id'] ?? '') : '';
    const propAfter = asRecord(prop?.['after']) ?? {};
    const propDec = String(propAfter['decision'] ?? '');
    const propReason = String(propAfter['reason'] ?? '');
    const proposed = (reason: string): ScreeningStatus => ({
      decision: propDec || 'maybe',
      owner: 'agent',
      reason,
      label: propDec ? `Proposed: ${propDec}` : 'Proposed',
      cssClass: 'proposed',
      proposalId: propId,
    });

    if (inc && String(inc['owner']) === 'human') {
      const dec = String(inc['decision'] ?? 'maybe');
      const reason = String(inc['reason'] ?? '');
      if (dec === 'include') return { decision: dec, owner: 'human', reason, label: 'Included', cssClass: 'included', proposalId: propId };
      if (dec === 'exclude') return { decision: dec, owner: 'human', reason, label: 'Excluded', cssClass: 'excluded', proposalId: propId };
      if (prop) return proposed(propReason || reason);
      return { decision: 'maybe', owner: 'human', reason, label: 'Undecided', cssClass: 'undecided', proposalId: propId };
    }
    if (prop) return proposed(propReason);
    if (inc && String(inc['owner']) !== 'human') {
      const dec = String(inc['decision'] ?? '');
      return {
        decision: dec,
        owner: String(inc['owner'] ?? 'agent'),
        reason: String(inc['reason'] ?? ''),
        label: dec ? `Proposed: ${dec}` : 'Proposed',
        cssClass: 'proposed',
        proposalId: propId,
      };
    }
    return { decision: '', owner: '', reason: '', label: 'Undecided', cssClass: 'undecided', proposalId: '' };
  }

  setReasonDraft(sourceId: string, value: string): void {
    this.reasonDrafts.update((m) => ({ ...m, [sourceId]: value }));
  }

  private setSourceBusy(sourceId: string, busy: boolean): void {
    this.busySources.update((m) => {
      const next = { ...m };
      if (busy) next[sourceId] = true;
      else delete next[sourceId];
      return next;
    });
  }

  private setRowError(sourceId: string, msg: string): void {
    this.rowErrors.update((m) => ({ ...m, [sourceId]: msg }));
  }

  clearRowError(sourceId: string): void {
    this.rowErrors.update((m) => {
      if (!(sourceId in m)) return m;
      const next = { ...m };
      delete next[sourceId];
      return next;
    });
  }

  private markReasonSaved(sourceId: string): void {
    const prev = this.reasonStatusTimers.get(sourceId);
    if (prev) clearTimeout(prev);
    this.reasonStatuses.update((m) => ({ ...m, [sourceId]: 'saved' }));
    const timer = setTimeout(() => {
      this.reasonStatuses.update((m) => {
        if (m[sourceId] !== 'saved') return m;
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
      this.reasonStatusTimers.delete(sourceId);
    }, 2200);
    this.reasonStatusTimers.set(sourceId, timer);
  }

  /** Save typed screening reason on Enter/blur when row already has a human decision (U6-3). */
  async saveReasonIfChanged(sourceId: string, st: ScreeningStatus): Promise<void> {
    const reviewId = this.activeReviewId();
    if (!reviewId || st.owner !== 'human' || (st.decision !== 'include' && st.decision !== 'exclude')) return;
    const drafts = this.reasonDrafts();
    if (!Object.prototype.hasOwnProperty.call(drafts, sourceId)) return;
    const nextReason = drafts[sourceId].trim();
    if (nextReason === st.reason.trim() || this.busySources()[sourceId]) return;

    this.setSourceBusy(sourceId, true);
    this.clearRowError(sourceId);
    this.reasonStatuses.update((m) => ({ ...m, [sourceId]: 'saving' }));
    const clearStatus = () =>
      this.reasonStatuses.update((m) => {
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
    try {
      const res = await this.api.client.POST('/api/reviews/{ref}/inclusion', {
        params: { path: { ref: reviewId } },
        body: { source_id: sourceId, decision: st.decision as 'include' | 'exclude', reason: nextReason },
      });
      if (res.error) {
        const msg = extractError(res.error, 'Failed to save reason');
        this.setRowError(sourceId, msg);
        this.toast.show(msg, 'error');
        clearStatus();
        return;
      }
      this.reasonDrafts.update((m) => {
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
      this.markReasonSaved(sourceId);
      await this.loadDetail(reviewId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to save reason';
      this.setRowError(sourceId, msg);
      this.toast.show(msg, 'error');
      clearStatus();
    } finally {
      this.setSourceBusy(sourceId, false);
    }
  }

  async decideSource(
    sourceId: string,
    sourceSlug: string,
    decision: 'include' | 'exclude' | 'maybe',
    proposalId: string,
  ): Promise<void> {
    const reviewId = this.activeReviewId();
    if (!reviewId || this.busySources()[sourceId]) return;
    this.setSourceBusy(sourceId, true);
    this.clearRowError(sourceId);
    this.error.set('');
    try {
      const st = this.candidateStatus(sourceId, sourceSlug);
      const effectiveStatus: ScreeningStatus = { ...st, proposalId: proposalId || st.proposalId };
      const reason = resolveScreeningReason(this.reasonDrafts(), sourceId, decision, effectiveStatus);
      const plan = planScreeningAction(decision, effectiveStatus, reason);

      if (plan.mode === 'accept_proposal' && effectiveStatus.proposalId) {
        const acc = await this.api.client.POST('/api/proposals/{proposal_id}/accept', {
          params: { path: { proposal_id: effectiveStatus.proposalId } },
          body: {},
        });
        if (acc.error) {
          const msg = extractError(acc.error, 'Failed to accept screening proposal');
          this.setRowError(sourceId, msg);
          this.toast.show(msg, 'error');
          return;
        }
        if (plan.updateReasonAfterAccept) {
          const upd = await this.api.client.POST('/api/reviews/{ref}/inclusion', {
            params: { path: { ref: reviewId } },
            body: { source_id: sourceId, decision, reason },
          });
          if (upd.error) {
            const msg = extractError(upd.error, 'Decision accepted, but failed to update reason');
            this.setRowError(sourceId, msg);
            this.toast.show(msg, 'error');
            return;
          }
        }
      } else {
        const res = await this.api.client.POST('/api/reviews/{ref}/inclusion', {
          params: { path: { ref: reviewId } },
          body: { source_id: sourceId, decision, reason },
        });
        if (res.error) {
          const msg = extractError(res.error, 'Failed to save screening decision');
          this.setRowError(sourceId, msg);
          this.toast.show(msg, 'error');
          return;
        }
        if (plan.dismissProposal && effectiveStatus.proposalId) {
          const dis = await this.api.client.POST('/api/proposals/{proposal_id}/dismiss', {
            params: { path: { proposal_id: effectiveStatus.proposalId } },
          });
          if (dis.error) {
            const msg = extractError(dis.error, 'Decision saved, but failed to dismiss AI proposal');
            this.setRowError(sourceId, msg);
            this.toast.show(msg, 'error');
            await Promise.all([this.loadDetail(reviewId), this.loadBase()]);
            return;
          }
        }
      }

      this.reasonDrafts.update((m) => {
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
      const label = decision === 'include' ? 'Included' : decision === 'exclude' ? 'Excluded' : 'Cleared';
      this.toast.show(`Screening saved: ${label}`, 'success');
      await Promise.all([this.loadDetail(reviewId), this.loadBase()]);

      if (decision === 'exclude' && !reason) this.domHooks?.focusReason(sourceId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to save screening decision';
      this.setRowError(sourceId, msg);
      this.toast.show(msg, 'error');
    } finally {
      this.setSourceBusy(sourceId, false);
    }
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

  // --- Cell Inspector CRUD mutations (collapsed via runMutation) ---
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
    payload: { statement: string; stance: 'supports' | 'contests' | 'mixed' | ''; quoteId: string; quoteText: string },
    onSuccess?: () => void,
  ): Promise<boolean> {
    const statement = payload.statement.trim();
    const revId = this.activeReviewId();
    if (!statement || !revId) return Promise.resolve(false);
    return this.runMutation(
      async () => {
        let quoteId = payload.quoteId.trim();
        if (!quoteId) {
          const qText = payload.quoteText.trim();
          if (!qText) return { error: 'Select or paste a verbatim backing quote' };
          const qRes = await this.api.client.POST('/api/quotes', {
            body: { source_id: sc.sourceId, text: qText, verify_verbatim: true },
          });
          if (qRes.error || !qRes.data) {
            return { error: extractError(qRes.error, 'Could not verify verbatim quote in source') };
          }
          quoteId = String((qRes.data as Record<string, unknown>)['id'] ?? '');
        }
        return this.api.client.POST('/api/knowledge/items', {
          body: {
            kind: 'finding',
            statement,
            source_id: sc.sourceId,
            review_id: revId,
            review_col: sc.colKey,
            stance: payload.stance || null,
            quote_ids: [quoteId],
          },
        });
      },
      { okMsg: 'Finding added to cell', errMsg: 'Failed to add finding', reloadDetail: true, onSuccess },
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

  async compareBlind(): Promise<void> {
    const reviewId = this.activeReviewId();
    if (!reviewId || this.comparingBlind()) return;
    this.comparingBlind.set(true);
    this.error.set('');
    const activeBefore = this.activeSlug();
    const stillActive = () => {
      if (activeBefore && this.activeSlug() !== activeBefore) return false;
      return !this.grid() || this.activeReviewId() === reviewId;
    };
    try {
      const res = await this.api.client.POST('/api/reviews/{ref}/compare-blind', { params: { path: { ref: reviewId } } });
      if (!stillActive()) return;
      if (res.error) {
        const msg = extractError(res.error, 'Blind comparison failed');
        this.error.set(msg);
        this.toast.show(msg, 'error');
        return;
      }
      this.extraBlindPayload.set(res.data);
      await this.loadDetail(reviewId);
      if (!stillActive()) return;
      const parsed = parseCompareBlindResponse(res.data, this.grid());
      this.blindDiffs.set(parsed.diffs);
      this.blindHasData.set(parsed.hasBlindData);
      this.blindComparedCount.set(parsed.blindCount);
      this.blindChecked.set(true);
      if (!parsed.hasBlindData) {
        this.toast.show('No second-reader extraction yet — run blind second reader first', 'info');
      } else if (parsed.diffs.length === 0) {
        this.toast.show(`Blind comparison: 0 disagreements (${parsed.blindCount} paper(s) compared)`, 'success');
      } else {
        this.toast.show(`Blind comparison: ${parsed.diffs.length} disagreement(s)`, 'info');
      }
    } catch (e) {
      const msg = extractError(e, 'Blind comparison failed');
      this.error.set(msg);
      this.toast.show(msg, 'error');
    } finally {
      this.comparingBlind.set(false);
    }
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
      const blobUrl = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = `review-${this.activeReviewSlug() || revId}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      this.toast.show('Review exported as CSV', 'success');
    } catch (e) {
      this.toast.show(extractError(e, 'CSV export failed'), 'error');
    } finally {
      this.exportingCsv.set(false);
    }
  }

  // --- Batch Cost Confirmation & Agent Jobs ---
  requestBatchConfirm(kind: BatchConfirmKind): void {
    const revId = this.activeReviewId();
    const revSlug = this.activeReviewSlug();
    if (!revId) return;
    if (kind === 'screen_abstracts') {
      const candidateIds = this.screenableCandidates().map((s) => String(s['id']));
      if (candidateIds.length === 0) return;
      this.pendingBatchConfirm.set({
        ...buildBatchConfirmDetails({
          kind,
          paperCount: candidateIds.length,
          online: this.wsState.online(),
          settings: this.wsState.settings(),
        }),
        reviewId: revId,
        reviewSlug: revSlug,
        candidateIds,
      });
      return;
    }
    const rows = this.sortedGridRows();
    const cols = this.gridColumnsList();
    if (!this.wsState.online() || rows.length === 0) return;
    let emptyCellCount = 0;
    if (kind === 'fill_cells') {
      for (const row of rows) {
        const cells = asRecord(row['cells']) ?? {};
        for (const col of cols) {
          const val = cells[String(col['key'] ?? '')];
          if (!val || (Array.isArray(val) && val.length === 0)) emptyCellCount += 1;
        }
      }
    }
    this.pendingBatchConfirm.set({
      ...buildBatchConfirmDetails({
        kind,
        paperCount: rows.length,
        columnCount: cols.length,
        emptyCellCount,
        totalCellCount: rows.length * cols.length,
        appraisal: this.activeReviewAppraisal(),
        settings: this.wsState.settings(),
      }),
      reviewId: revId,
      reviewSlug: revSlug,
    });
  }

  cancelBatchConfirm(): void {
    this.pendingBatchConfirm.set(null);
  }

  async confirmBatchAction(): Promise<void> {
    if (this.launchingJob()) return;
    const dlg = this.pendingBatchConfirm();
    this.pendingBatchConfirm.set(null);
    if (!dlg || !this.grid() || this.activeReviewId() !== dlg.reviewId) return;
    if (dlg.kind === 'fill_cells' || dlg.kind === 'blind_second_reader') {
      if (!this.wsState.online()) {
        this.toast.show(OFFLINE_AGENT_TOOLTIP, 'error');
        return;
      }
      if (this.sortedGridRows().length === 0) {
        this.toast.show('Include at least one paper in Step 1 first', 'info');
        return;
      }
    }
    if (dlg.kind === 'fill_cells') {
      await this.launchJob('propose', 'cells --review ' + dlg.reviewSlug, 'Extraction fill job started');
    } else if (dlg.kind === 'blind_second_reader') {
      await this.launchJob('verify', '--blind ' + dlg.reviewSlug, 'Blind second-reader job started');
    } else if (dlg.kind === 'screen_abstracts') {
      await this.screenReviewAbstracts(dlg.candidateIds);
    }
  }

  async launchJob(cmd: 'propose' | 'verify', text: string, successMsg: string): Promise<void> {
    if (this.launchingJob()) return;
    this.launchingJob.set(true);
    try {
      const res = await this.api.client.POST('/api/jobs', { body: { cmd, text } });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Failed to start job'), 'error');
        return;
      }
      this.toast.show(successMsg, 'success');
    } catch (e) {
      this.toast.show(extractError(e, 'Failed to start job'), 'error');
    } finally {
      this.launchingJob.set(false);
    }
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

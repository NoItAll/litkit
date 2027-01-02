import { computed, signal } from '@angular/core';
import { ApiService } from '../../core/api.service';
import {
  findRunningCollectionJob,
  startSuggestCollectionsJob,
  stopCollectionJob,
} from '../../core/collection-filter';
import {
  computeSourceFacets,
  countActiveSourceFilters,
  filterSourcesByCriteria,
} from '../../core/source-filter';
import { ToastService } from '../../core/toast.service';
import { extractError, runMutation } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import {
  SourceKind,
  computeFixedPopoverPos,
  sourceCollections,
} from './papers-helpers';

export interface PapersLibraryFilterConfig {
  api: ApiService;
  toast: ToastService;
  ws: WorkspaceStateService;
  getSources: () => Record<string, unknown>[];
  getAllCollections: () => Record<string, unknown>[];
  isDestroyed: () => boolean;
  loadLibrary: (includeInbox?: boolean, refreshReader?: boolean) => Promise<void>;
  focusAddColName: () => void;
  navigatePaperAtPage: (slug: string, page: unknown, kind?: string) => void;
}

/**
 * Plain-TS Signal controller for the Papers Library view:
 * owns search, full-text search, facets, filters, sorting, multi-selection,
 * collection popovers, bulk actions, row menus, and venue standardization.
 */
export class PapersLibraryFilterController {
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

  readonly standardizingVenues = signal(false);
  readonly startingBulkSuggest = signal(false);
  readonly localBulkSuggestJobId = signal('');
  readonly bulkMatchProgress = signal<{ current: number; total: number } | null>(null);
  readonly activeBulkSuggestJob = computed(() =>
    findRunningCollectionJob(this.cfg.ws.runningJobs?.() ?? [], 'suggest_collections'),
  );
  readonly bulkSuggestingCols = computed(
    () => this.startingBulkSuggest() || this.activeBulkSuggestJob() !== null || Boolean(this.localBulkSuggestJobId()),
  );

  readonly addColOpen = signal(false);
  readonly addColPos = signal<{ top: number; left: number } | null>(null);
  readonly addColError = signal('');
  readonly bulkColOpen = signal(false);
  readonly bulkColPos = signal<{ top: number; left: number } | null>(null);
  readonly bulkColFilter = signal('');
  readonly selectedIds = signal<Set<string>>(new Set());
  readonly rowMenuId = signal('');
  readonly rowMenuPos = signal<{ top: number; right: number } | null>(null);

  newColName = '';
  newColDesc = '';
  private creatingCol = false;

  private readonly facets = computed(() => computeSourceFacets(this.cfg.getSources()));
  readonly venueFacets = computed(() => this.facets().venues);
  readonly allAuthors = computed(() => this.facets().authors);
  readonly allPaperTypes = computed(() => this.facets().paperTypes);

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
    const list = this.cfg.getAllCollections();
    if (!q) return list;
    return list.filter((c) => String(c['path'] || c['name'] || '').toLowerCase().includes(q));
  });

  readonly filteredSources = computed(() => {
    const sMode = this.searchMode();
    const ftRan = this.fullTextRan();
    const ftOrder = this.fullTextOrder();
    const base = filterSourcesByCriteria(this.cfg.getSources(), this.cfg.getAllCollections(), {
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

  constructor(private readonly cfg: PapersLibraryFilterConfig) {}

  syncSettings(cfg: Record<string, unknown>): void {
    if (!this.userToggledFullTextContext) {
      this.fullTextContext.set(cfg['search_context_paragraphs'] !== false);
    }
  }

  handleJobEvent(jobId: string, ev: Record<string, unknown>): void {
    const et = String(ev['t'] ?? '');
    const activeBulkId = this.activeBulkSuggestJob()?.id || this.localBulkSuggestJobId();
    if (et === 'done' || et === 'error' || et === 'stopped') {
      if (activeBulkId && jobId === activeBulkId) {
        this.localBulkSuggestJobId.set('');
        this.bulkMatchProgress.set(null);
        void this.cfg.ws.refresh();
      }
      return;
    }
    if (et === 'progress') {
      const cur = Number(ev['current'] ?? 0);
      const tot = Number(ev['total'] ?? 0);
      if (!Number.isFinite(cur) || !Number.isFinite(tot) || tot <= 0) return;
      if (activeBulkId && jobId === activeBulkId) {
        this.bulkMatchProgress.set({ current: cur, total: tot });
        if (!this.localBulkSuggestJobId()) this.localBulkSuggestJobId.set(jobId);
      }
    }
  }

  reconcileBulkJobStatus(jobs: Record<string, unknown>[], activeBulk: { id: string } | null): void {
    if (activeBulk && !this.localBulkSuggestJobId()) {
      this.localBulkSuggestJobId.set(activeBulk.id);
    }
    const localId = this.localBulkSuggestJobId();
    if (localId) {
      const row = jobs.find((j) => String(j['id'] ?? '') === localId);
      if (row && String(row['status'] ?? '') !== 'running') {
        this.localBulkSuggestJobId.set('');
        this.bulkMatchProgress.set(null);
      }
    } else if (!activeBulk && !this.startingBulkSuggest()) {
      if (this.bulkMatchProgress()) this.bulkMatchProgress.set(null);
    }
  }

  pruneSelectionToValid(validIds: Set<string>): void {
    this.selectedIds.update((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }

  removeSelectedIds(ids: Iterable<string>): void {
    this.selectedIds.update((set) => {
      const next = new Set(set);
      for (const id of ids) next.delete(id);
      return next;
    });
  }

  closeFloatingMenus(): void {
    if (this.rowMenuId()) this.rowMenuId.set('');
    if (this.addColOpen()) this.addColOpen.set(false);
    if (this.bulkColOpen()) this.bulkColOpen.set(false);
  }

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
      const res = await this.cfg.api.client.GET('/api/search', {
        params: { query: { q, limit, active_only: true, context: this.fullTextContext() } },
      });
      if (seq !== this.fullTextReqSeq) return;
      if (res.error || !res.data) {
        this.cfg.toast.show(extractError(res.error, 'Full-text search failed'), 'error');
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
    } catch (err) {
      if (seq === this.fullTextReqSeq) {
        this.cfg.toast.show(extractError(err, 'Full-text search failed'), 'error');
      }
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
    this.cfg.navigatePaperAtPage(slug, page, kind);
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
      toast: this.cfg.toast,
      task: () => this.cfg.api.client.POST('/api/sources/standardize-venues'),
      errMsg: 'Venue standardization failed',
      okMsg: (res) => {
        const cnt = Number(((res.data as Record<string, unknown> | undefined) ?? {})['updated_count'] ?? 0);
        return cnt > 0 ? `Standardized ${cnt} source venue(s)` : 'All venues are already standardized';
      },
      onSuccess: async (res) => {
        const cnt = Number(((res.data as Record<string, unknown> | undefined) ?? {})['updated_count'] ?? 0);
        if (cnt > 0) await this.cfg.loadLibrary();
      },
    });
  }

  stopBulkSuggestCollections(): void {
    const jobId = this.activeBulkSuggestJob()?.id || this.localBulkSuggestJobId();
    if (!jobId) return;
    void stopCollectionJob(this.cfg.api, this.cfg.toast, jobId, () => this.cfg.ws.refreshJobs()).then((ok) => {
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
        api: this.cfg.api,
        toast: this.cfg.toast,
        sourceIds: ids,
        isDestroyed: () => this.cfg.isDestroyed(),
        onStarted: (jobId, alreadyRunning) => {
          this.localBulkSuggestJobId.set(jobId);
          if (!alreadyRunning && !this.bulkMatchProgress()) {
            this.bulkMatchProgress.set({ current: 0, total: ids.length });
          }
        },
        onRefreshJobs: () => this.cfg.ws.refreshJobs?.() ?? Promise.resolve(),
        errorFallback: 'Could not suggest collections',
      });
    } finally {
      this.startingBulkSuggest.set(false);
    }
  }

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
      queueMicrotask(() => this.cfg.focusAddColName());
    } else {
      this.addColOpen.set(false);
    }
    this.bulkColOpen.set(false);
    this.rowMenuId.set('');
  }

  async createCollection(): Promise<void> {
    if (this.creatingCol) return;
    const name = this.newColName.trim();
    if (!name) return;
    const duplicate = this.cfg.getAllCollections().find(
      (c) => String(c['name'] ?? '').trim().toLowerCase() === name.toLowerCase(),
    );
    if (duplicate) {
      const msg = `A collection named "${String(duplicate['name'])}" already exists.`;
      this.addColError.set(msg);
      this.cfg.toast.show(msg, 'error');
      return;
    }
    this.addColError.set('');
    this.creatingCol = true;
    try {
      const res = await this.cfg.api.client.POST('/api/collections', { body: { name, description: this.newColDesc.trim() } });
      if (res.error) {
        const msg = extractError(res.error, 'Could not create collection');
        this.addColError.set(msg);
        this.cfg.toast.show(msg, 'error');
        return;
      }
      this.newColName = '';
      this.newColDesc = '';
      this.addColError.set('');
      this.addColOpen.set(false);
      this.cfg.toast.show(`Collection "${name}" created`, 'success');
      await this.cfg.loadLibrary();
    } catch (err) {
      const msg = extractError(err, 'Could not create collection');
      this.addColError.set(msg);
      this.cfg.toast.show(msg, 'error');
    } finally {
      this.creatingCol = false;
    }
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
    const sources = this.cfg.getSources();
    let ok = 0;
    let failed = 0;
    let firstErr = '';
    for (const id of ids) {
      const src = sources.find((s) => String(s['id']) === id);
      if (!src) continue;
      const cur = new Set(sourceCollections(src));
      cur.add(colName);
      try {
        const res = await this.cfg.api.client.PUT('/api/sources/{ref}/collections', {
          params: { path: { ref: id } },
          body: { collections: Array.from(cur) },
        });
        if (res.error) {
          failed += 1;
          if (!firstErr) firstErr = extractError(res.error, 'Update failed');
        } else {
          ok += 1;
        }
      } catch (err) {
        failed += 1;
        if (!firstErr) firstErr = extractError(err, 'Update failed');
      }
    }
    if (failed > 0 && ok === 0) {
      this.cfg.toast.show(firstErr || `Could not add to "${colName}"`, 'error');
    } else if (failed > 0) {
      this.cfg.toast.show(`Added ${ok} source(s) to "${colName}", ${failed} failed (${firstErr})`, 'error');
    } else if (ok > 0) {
      this.cfg.toast.show(`Added ${ok} source(s) to "${colName}"`, 'success');
    }
    await this.cfg.loadLibrary();
  }

  async runBulkVerify(blind: boolean): Promise<void> {
    const sources = this.cfg.getSources();
    const slugs = this.visibleSelectedIds()
      .map((id) => sources.find((s) => String(s['id']) === id))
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
      try {
        const res = await this.cfg.api.client.POST('/api/jobs', { body: { cmd: 'verify', text: prefix + batch.join(' ') } });
        if (res.error) {
          failed += 1;
          if (!firstErr) firstErr = extractError(res.error, 'Could not start /verify');
        } else {
          started += 1;
        }
      } catch (err) {
        failed += 1;
        if (!firstErr) firstErr = extractError(err, 'Could not start /verify');
      }
    }
    if (failed > 0 && started === 0) {
      this.cfg.toast.show(firstErr || 'Could not start /verify', 'error');
      return;
    }
    if (failed > 0) {
      this.cfg.toast.show(`Started ${started} batch(es), ${failed} failed (${firstErr})`, 'error');
      return;
    }
    const label = blind ? 'blind audit' : 'verification';
    this.cfg.toast.show(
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
}

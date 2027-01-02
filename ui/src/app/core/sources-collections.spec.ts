import '@angular/compiler';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DestroyRef, ElementRef, Injector, runInInjectionContext, signal } from '@angular/core';
import { ActivatedRoute, Router, UrlSegment, convertToParamMap } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app.routes';
import { CollectionsComponent } from '../features/collections/collections.component';
import { PapersComponent } from '../features/papers/papers.component';
import { ReadingListComponent } from '../features/papers/reading-list.component';
import { AnnotationNotePopoverComponent } from '../shared/annotation-note-popover.component';
import { AnnotationsOverviewComponent } from '../shared/annotations-overview.component';
import { SourceViewerComponent } from '../shared/source-viewer.component';
import { HighlightsPaneComponent } from '../features/synth/highlights-pane.component';
import { ApiService } from './api.service';
import { CheckService } from './check.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { GlobalSearchService } from './global-search.service';
import {
  FakeDestroyRef,
  baseAngularProviders,
  createTestEffectScheduler,
  installRelativeRequest,
  jsonResponse,
  restoreRequest,
} from './test-harness';
import { ToastService } from './toast.service';
import { READER_SPLIT_MAX_PCT, READER_SPLIT_MIN_PCT, clampSplitPct, readSplitPct, writeSplitPct } from './ui-utils';
import { WorkspaceStateService } from './workspace-state.service';

describe('Routing matchers', () => {
  it('matches both /sources and /sources/:slug on a single route config', () => {
    const srcRoutes = routes.filter((r) => typeof r.matcher === 'function');
    const matchedList = srcRoutes.find((r) => r.matcher!([new UrlSegment('sources', {})], {} as never, r));
    const matchedDetail = srcRoutes.find((r) =>
      r.matcher!([new UrlSegment('sources', {}), new UrlSegment('smith-2024', {})], {} as never, r),
    );
    expect(matchedList).toBeTruthy();
    expect(matchedList).toBe(matchedDetail);
    const detailRes = matchedDetail!.matcher!(
      [new UrlSegment('sources', {}), new UrlSegment('smith-2024', {})],
      {} as never,
      matchedDetail!,
    );
    expect(detailRes?.posParams?.['slug']?.path).toBe('smith-2024');
  });

  it('matches both /collections and /collections/:id on a single route config', () => {
    const colRoutes = routes.filter((r) => typeof r.matcher === 'function');
    const matchedList = colRoutes.find((r) => r.matcher!([new UrlSegment('collections', {})], {} as never, r));
    const matchedDetail = colRoutes.find((r) =>
      r.matcher!([new UrlSegment('collections', {}), new UrlSegment('col-1', {})], {} as never, r),
    );
    expect(matchedList).toBeTruthy();
    expect(matchedList).toBe(matchedDetail);
    const detailRes = matchedDetail!.matcher!(
      [new UrlSegment('collections', {}), new UrlSegment('col-1', {})],
      {} as never,
      matchedDetail!,
    );
    expect(detailRes?.posParams?.['id']?.path).toBe('col-1');
  });
});

describe('PapersComponent, CollectionsComponent & ReadingListComponent', () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  const origES = globalThis.EventSource;
  let destroyRef: FakeDestroyRef;

  beforeEach(() => {
    installRelativeRequest();
    destroyRef = new FakeDestroyRef();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    (globalThis as Record<string, unknown>)['document'] = {
      hidden: false,
      activeElement: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      querySelector: () => null,
    };
  });

  afterEach(() => {
    destroyRef.destroy();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['document'] = origDoc;
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    restoreRequest();
    vi.restoreAllMocks();
  });

  function makePapersInjector(fetchImpl: typeof fetch) {
    globalThis.fetch = fetchImpl;
    const paramMap$ = new BehaviorSubject(convertToParamMap({}));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
    const router = { navigate: vi.fn(() => Promise.resolve(true)) };
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        ToastService,
        EventsService,
        WorkspaceStateService,
        CiteModalService,
        CheckService,
        { provide: Router, useValue: router },
        { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: queryParamMap$.asObservable() } },
      ],
    });
    return { injector, paramMap$, queryParamMap$, router };
  }

  it('splits library filter into tokens, scopes bulk selection to visible rows, and guards duplicate collection creation', async () => {
    const calls: string[] = [];
    const { injector } = makePapersInjector(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      return jsonResponse([]);
    }) as typeof fetch);

    const comp = runInInjectionContext(injector, () => new PapersComponent());
    comp.sources.set([
      { id: 's1', slug: 'smith-2021', kind: 'paper', title: 'Sleep Consolidation', authors: ['Alice Smith'], year: 2021, venue: 'Nature', collections: ['Sleep'] },
      { id: 's2', slug: 'doe-2024', kind: 'paper', title: 'Attention Networks', authors: ['Jane Doe'], year: 2024, venue: 'NeurIPS', collections: ['ML'] },
    ]);
    comp.allCollections.set([{ id: 'c1', name: 'Sleep', path: 'Sleep', description: 'Sleep research' }]);

    // U2-9: Multi-token search across author + year
    comp.searchQuery.set('smith 2021');
    expect(comp.filteredSources().map((s) => s['id'])).toEqual(['s1']);

    // U2-22: Bulk selection scoped to visible rows when hidden rows are selected
    comp.selectedIds.set(new Set(['s1', 's2']));
    expect(comp.visibleSelectedIds()).toEqual(['s1']);
    expect(comp.hiddenSelectedCount()).toBe(1);

    // U2-4: Existing collection name (case-insensitive) is blocked before POST
    const callsBefore = calls.length;
    comp.newColName = 'sleep';
    comp.newColDesc = '';
    await comp.createCollection();
    expect(comp.addColError()).toContain('already exists');
    expect(calls.length).toBe(callsBefore);
  });

  it('validates metadata year/title, enforces claim/code mutual exclusion, Escape guard, and 2-step note highlight delete', async () => {
    const patchBodies: unknown[] = [];
    const { injector } = makePapersInjector(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = req ? req.method : (init?.method ?? 'GET');
      if (url.includes('/meta') && method.toUpperCase() === 'PATCH') {
        const txt = req ? await req.text() : (typeof init?.body === 'string' ? init.body : '');
        patchBodies.push(txt ? JSON.parse(txt) : null);
        return jsonResponse({ id: 's1', slug: 'smith-2021' });
      }
      return jsonResponse([]);
    }) as typeof fetch);

    const comp = runInInjectionContext(injector, () => new PapersComponent());
    const sel = { id: 's1', slug: 'smith-2021', title: 'Sleep Consolidation', year: 2021 };

    // U2-10: Invalid year rejected without calling PATCH
    comp.metaTitle = 'Sleep Consolidation';
    comp.metaYear = '2021a';
    comp.metaSlug = 'smith-2021';
    await comp.saveMetadata(sel);
    expect(comp.metaError()).toContain('4-digit year');
    expect(patchBodies.length).toBe(0);

    // U2-10: Empty year explicitly clears to null
    comp.metaYear = '';
    await comp.saveMetadata(sel);
    expect(comp.metaError()).toBe('');
    expect(patchBodies.length).toBe(1);
    expect((patchBodies[0] as Record<string, unknown>)['year']).toBeNull();

    // U3-12 & U3-13: "+ Claim" closes Code form; Escape guards unsaved claim text
    comp.codeDraft.set({
      sourceId: 's1',
      text: 'code passage',
      page: 1,
      lines: null,
      speaker: '',
      mode: 'existing',
      codebookSlug: 'cb1',
      codeId: 'cd1',
      tier1: '',
      tier2: '',
      tier3: '',
      definition: '',
      note: '',
    });
    comp.onViewerCreateClaim({ text: 'claim passage', page: 1, line: null, rects: [] }, sel);
    expect(comp.codeDraft()).toBeNull();
    expect(comp.claimDraft()?.text).toBe('claim passage');

    comp.setClaimDraftStatement('Important finding');
    const escEv1 = { preventDefault: vi.fn() } as unknown as Event;
    comp.onEscape(escEv1);
    expect(escEv1.preventDefault).toHaveBeenCalled();
    expect(comp.claimDraft()).not.toBeNull();
    expect(comp.claimDiscardConfirm()).toBe(true);

    const escEv2 = { preventDefault: vi.fn() } as unknown as Event;
    comp.onEscape(escEv2);
    expect(comp.claimDraft()).toBeNull();

    // U8-7: Highlight with note requires two-click confirmation in AnnotationsOverviewComponent
    const annInjector = Injector.create({
      parent: injector,
      providers: [{ provide: ElementRef, useValue: new ElementRef({ querySelector: () => null }) }],
    });
    const annOverview = runInInjectionContext(annInjector, () => new AnnotationsOverviewComponent());
    annOverview.requestDeleteAnnotation({ id: 'ann-1', note: 'My note' });
    expect(annOverview.confirmDeleteAnnId()).toBe('ann-1');
  });

  it('blocks duplicate collection names in CollectionsComponent and tokenizes detail filtering', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([]));
    const { injector } = makePapersInjector(fetchMock as unknown as typeof fetch);
    const col = runInInjectionContext(injector, () => new CollectionsComponent());
    col.collections.set([
      {
        id: 'c1',
        parent_id: null,
        name: 'Sleep',
        path: 'Sleep',
        description: 'Sleep research',
        depth: 1,
        child_count: 0,
        direct_count: 1,
        total_count: 1,
        updated_at: '',
      },
    ]);
    col.newName = 'SLEEP';
    col.newDesc = '';
    const callsBefore = fetchMock.mock.calls.length;
    await col.submitCreate();
    expect(col.createError()).toContain('already exists');
    expect(fetchMock.mock.calls.length).toBe(callsBefore);

    col.detail.set({
      id: 'c1',
      name: 'Sleep',
      sources: [
        { id: 's1', slug: 'hopper-2018', title: 'Naps and Memory', authors: ['Grace Hopper'], year: 2018, venue: 'Sleep' },
        { id: 's2', slug: 'turing-2020', title: 'Computing', authors: ['Alan Turing'], year: 2020, venue: 'Mind' },
      ],
    });
    col.paperSearch.set('hopper 2018');
    expect(col.filteredDetailPapers().map((s) => s['id'])).toEqual(['s1']);
  });

  it('scans non-member library sources for a collection (excluding direct and sub-collection members)', async () => {
    const scanCalls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      let body: Record<string, unknown> | null = null;
      if (req && method !== 'GET') {
        try { body = (await req.clone().json()) as Record<string, unknown>; } catch { body = null; }
      } else if (typeof init?.body === 'string') {
        try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
      }
      if (url.includes('/scan-sources') && method === 'POST') {
        scanCalls.push({ url, body });
        const sids = (body?.['source_ids'] as string[] | undefined) ?? [];
        return jsonResponse({
          id: 'job-scan-1',
          cmd: 'assign-collections',
          status: 'running',
          collection_id: 'c1',
          collection_name: 'Teamwork',
          total: sids.length,
          tools: [{ kind: 'scan_collection', collection_id: 'c1', collection_name: 'Teamwork', total: sids.length }],
        });
      }
      return jsonResponse([]);
    });

    const { injector } = makePapersInjector(fetchMock as unknown as typeof fetch);
    const col = runInInjectionContext(injector, () => new CollectionsComponent());
    col.collections.set([
      { id: 'c1', parent_id: null, name: 'Teamwork', path: 'Teamwork', description: 'Teamwork & AI', depth: 1, child_count: 1, direct_count: 1, total_count: 2, updated_at: '' },
      { id: 'c2', parent_id: 'c1', name: 'Pair Coding', path: 'Teamwork / Pair Coding', description: '', depth: 2, child_count: 0, direct_count: 1, total_count: 1, updated_at: '' },
    ]);
    col.allSources.set([
      { id: 's1', slug: 'direct-1', title: 'Direct Member', collections: ['Teamwork'] },
      { id: 's2', slug: 'sub-1', title: 'Sub Member', collections: ['Pair Coding'] },
      { id: 's3', slug: 'collab-1', title: 'AI Collaboration Study', collections: [] },
      { id: 's4', slug: 'other-1', title: 'Other Topic', collections: ['Unrelated'] },
    ]);
    const detail = { id: 'c1', name: 'Teamwork', sources: [] };
    col.detail.set(detail);

    // Excludes direct (s1) and sub-collection (s2) members; includes unassigned (s3) and other-collection (s4) sources
    expect(col.scannableSourcesForDetail().map((s) => s['id'])).toEqual(['s3', 's4']);

    await col.scanLibraryForCollection(detail);
    expect(scanCalls).toHaveLength(1);
    expect(scanCalls[0].url).toContain('/api/collections/c1/scan-sources');
    expect(scanCalls[0].body).toEqual({ source_ids: ['s3', 's4'], background: true });
    expect(col.scanningCollection()).toBe(true);
    expect(col.scanningCollectionId()).toBe('c1');
    expect(col.scanningCollectionName()).toBe('Teamwork');

    // Supports stopping the background scan job via POST /api/jobs/{id}/stop and surfaces 404 errors cleanly
    const stoppedJobIds: string[] = [];
    let mode: 'run' | '404' = 'run';
    let nfCalls = 0;
    let col2!: CollectionsComponent;
    const { injector: inj2 } = makePapersInjector(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      if (url.includes('/scan-sources') && method === 'POST') {
        if (mode === 'run') {
          return jsonResponse({
            id: 'job-scan-2',
            cmd: 'assign-collections',
            status: 'running',
            collection_id: 'c1',
            collection_name: 'Teamwork',
            total: 2,
          });
        }
        nfCalls += 1;
        return jsonResponse({ detail: 'collection not found' }, 404);
      }
      if (url.includes('/api/jobs/job-scan-2/stop') && method === 'POST') {
        stoppedJobIds.push('job-scan-2');
        return jsonResponse({ id: 'job-scan-2', status: 'stopped' });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch);
    col2 = runInInjectionContext(inj2, () => new CollectionsComponent());
    col2.collections.set([{ id: 'c1', parent_id: null, name: 'Teamwork', path: 'Teamwork', description: '', depth: 1, child_count: 0, direct_count: 0, total_count: 0, updated_at: '' }]);
    col2.allSources.set([
      { id: 's3', slug: 'collab-1', title: 'Collab 1', collections: [] },
      { id: 's4', slug: 'collab-2', title: 'Collab 2', collections: [] },
    ]);
    col2.detail.set({ id: 'c1', name: 'Teamwork', sources: [] });
    await col2.scanLibraryForCollection({ id: 'c1', name: 'Teamwork' });
    expect(col2.scanningCollectionId()).toBe('c1');
    col2.stopCollectionScan();
    await new Promise((r) => setTimeout(r, 0));
    expect(stoppedJobIds).toEqual(['job-scan-2']);
    expect(col2.scanningCollectionId()).toBe('');

    // 404 surfaces error cleanly without leaving scan state stuck
    mode = '404';
    await col2.scanLibraryForCollection({ id: 'c1', name: 'Teamwork' });
    expect(nfCalls).toBe(1);
    expect(col2.scanningCollection()).toBe(false);

    // Inline editing a persisted collection relevance note calls PATCH /api/collections/{ref}/sources/{source_ref}
    const patchCalls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    const { injector: inj3 } = makePapersInjector(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      let body: Record<string, unknown> | null = null;
      if (req && method !== 'GET') {
        try { body = (await req.clone().json()) as Record<string, unknown>; } catch { body = null; }
      } else if (typeof init?.body === 'string') {
        try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
      }
      if (url.includes('/api/collections/c1/sources/s1') && method === 'PATCH') {
        patchCalls.push({ url, body });
        return jsonResponse({ source_id: 's1', collection_id: 'c1', reason: body?.['reason'] ?? '' });
      }
      if (url.includes('/api/collections/c1')) {
        return jsonResponse({
          id: 'c1',
          name: 'Teamwork',
          sources: [{ id: 's1', slug: 'p1', title: 'Paper 1', direct_member: true, collection_reason: 'Updated verbatim reason.' }],
        });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch);
    const col3 = runInInjectionContext(inj3, () => new CollectionsComponent());
    const src1 = { id: 's1', slug: 'p1', title: 'Paper 1', direct_member: true, collection_reason: 'Old reason', direct_reason: 'Old reason' };
    col3.detail.set({ id: 'c1', name: 'Teamwork', sources: [src1] });
    col3.paperSearch.set('old reason');
    expect(col3.filteredDetailPapers().map((s) => s['id'])).toEqual(['s1']);
    col3.startEditReason(src1);
    col3.editingReasonDraft.set('Updated verbatim reason.');
    await col3.saveCollectionReason(src1, { id: 'c1', name: 'Teamwork' });
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].body).toEqual({ reason: 'Updated verbatim reason.' });
    expect(col3.editingReasonSourceId()).toBe('');
  });

  it('clears stale reading list when reload fails (U2-28)', async () => {
    let shouldFail = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.includes('/api/collections')) return jsonResponse([]);
      if (shouldFail) return jsonResponse({ error: 'Database unavailable' }, 500);
      return jsonResponse({ works: [{ title: 'Cited Work', authors: ['A'], year: 2020, doi: '', entry: 'A 2020', cited_by: [] }], total: 1, papers: 1, unread: [] });
    }) as typeof fetch;

    const injector = Injector.create({
      providers: [...baseAngularProviders(destroyRef), ApiService, ToastService],
    });
    const rl = runInInjectionContext(injector, () => new ReadingListComponent());
    // Call private load via retry()
    rl.retry();
    await new Promise((r) => setTimeout(r, 20));
    expect(rl.list()?.works.length).toBe(1);

    shouldFail = true;
    rl.retry();
    await new Promise((r) => setTimeout(r, 20));
    expect(rl.list()).toBeNull();
    expect(rl.error()).toContain('Database unavailable');
  });

  it('clamps and persists reader split-pane percentages cleanly', () => {
    expect(clampSplitPct(10, 60)).toBe(READER_SPLIT_MIN_PCT);
    expect(clampSplitPct(95, 60)).toBe(READER_SPLIT_MAX_PCT);
    expect(clampSplitPct(72.34, 60)).toBe(72.3);
    expect(clampSplitPct(Number.NaN, 60)).toBe(60);

    const store = new Map<string, string>();
    const origLS = (globalThis as Record<string, unknown>)['localStorage'];
    (globalThis as Record<string, unknown>)['localStorage'] = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    };
    try {
      expect(readSplitPct('split-key', 60)).toBe(60);
      writeSplitPct('split-key', 74.5);
      expect(readSplitPct('split-key', 60)).toBe(74.5);
      writeSplitPct('split-key', 99);
      expect(readSplitPct('split-key', 60)).toBe(READER_SPLIT_MAX_PCT);
    } finally {
      (globalThis as Record<string, unknown>)['localStorage'] = origLS;
    }
  });

  it('supports creating paper aims, linking them in + Claim, and saving critiques in HighlightsPane', async () => {
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      let body: Record<string, unknown> | null = null;
      if (input instanceof Request && method !== 'GET') {
        try { body = (await input.clone().json()) as Record<string, unknown>; } catch { body = null; }
      } else if (typeof init?.body === 'string') {
        try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
      }
      requests.push({ url, method, body });
      if (url.includes('/api/quotes') && method === 'POST') return jsonResponse({ id: 'q-1' });
      if (url.includes('/paper-questions') && method === 'POST') return jsonResponse({ id: 'pq-1', owner: 'human' });
      if (url.includes('/profile/') && method === 'PUT') return jsonResponse({ field: 'population', value: 'Undergraduates' });
      if (url.includes('/api/knowledge/items') && method === 'POST') return jsonResponse({ id: 'fn-1' });
      if (url.includes('/api/sources/s1')) return jsonResponse({ id: 's1', slug: 'p1', kind: 'paper', paper_questions: [] });
      return jsonResponse([]);
    });

    const { injector } = makePapersInjector(fetchMock as unknown as typeof fetch);
    const comp = runInInjectionContext(injector, () => new PapersComponent());
    const sel: Record<string, unknown> = {
      id: 's1',
      slug: 'p1',
      kind: 'paper',
      paper_questions: [{ id: 'pq-1', question: 'Does spacing help?', check_state: 'checked' }],
    };

    // 1. + Claim -> Paper aim creates quote + POST /paper-questions
    comp.onViewerCreateClaim({ text: 'We ask whether spacing helps.', page: 1, line: null, rects: [] }, sel);
    comp.setClaimDraftKind('paper_rq');
    comp.setClaimDraftStatement('Does spacing help?');
    await comp.submitClaimDraft(sel);
    expect(requests.some((r) => r.url.includes('/api/sources/s1/paper-questions') && r.body?.['quote_id'] === 'q-1')).toBe(true);

    // 2. + Claim -> Finding with linked paper aim passes paper_rq_ids on POST /api/knowledge/items
    comp.onViewerCreateClaim({ text: 'Retention rose by 25%.', page: 2, line: null, rects: [] }, sel);
    comp.toggleClaimDraftAim('pq-1', true);
    comp.setClaimDraftStatement('Spacing increased retention by 25%.');
    await comp.submitClaimDraft(sel);
    const itemReq = requests.find((r) => r.url.includes('/api/knowledge/items') && r.method === 'POST');
    expect(itemReq?.body?.['paper_rq_ids']).toEqual(['pq-1']);

    // 3. + Claim -> PICOTS Profile creates quote + PUT /api/sources/{ref}/profile/{field} with quote_id and opens profile tab
    comp.onViewerCreateClaim({ text: 'Participants were 120 university undergraduates.', page: 3, line: null, rects: [] }, sel);
    comp.setClaimDraftKind('profile');
    comp.setClaimDraftProfileField('population');
    comp.setClaimDraftStatement('120 university undergraduates');
    expect(comp.claimDraftActionLabel('profile')).toBe('Save PICOTS Profile');
    await comp.submitClaimDraft(sel);
    const profReq = requests.find((r) => r.url.includes('/api/sources/s1/profile/population') && r.method === 'PUT');
    expect(profReq?.body).toEqual({ value: '120 university undergraduates', quote_id: 'q-1' });
    expect(comp.readerTab()).toBe('profile');

    // 4. HighlightsPane -> Critique creates a critique quote without creating a knowledge item
    const itemsBefore = requests.filter((r) => r.url.includes('/api/knowledge/items') && r.method === 'POST').length;
    const hl = runInInjectionContext(injector, () => new HighlightsPaneComponent());
    hl.claimKind.set('critique');
    hl.claimStatement = 'Sample size is too small.';
    await hl.submitClaimFromAnnotation({ id: 'ann-1', source_id: 's1', text: 'Only 12 subjects.', page: 1 });
    const critQuote = requests.filter((r) => r.url.includes('/api/quotes') && r.method === 'POST').at(-1);
    expect(critQuote?.body?.['label']).toBe('critique');
    expect(critQuote?.body?.['note']).toBe('Sample size is too small.');
    expect(requests.filter((r) => r.url.includes('/api/knowledge/items') && r.method === 'POST').length).toBe(itemsBefore);

    // 5. HighlightsPane -> PICOTS Profile submits PUT /api/sources/{ref}/profile/{field}
    hl.claimKind.set('profile');
    hl.claimProfileField = 'design';
    hl.claimStatement = 'Randomized controlled trial';
    await hl.submitClaimFromAnnotation({ id: 'ann-2', source_id: 's1', text: 'We ran an RCT.', page: 2 });
    const hlProfReq = requests.find((r) => r.url.includes('/api/sources/s1/profile/design') && r.method === 'PUT');
    expect(hlProfReq?.body).toEqual({ value: 'Randomized controlled trial', quote_id: 'q-1' });

    // 6. +Claim template has NO group headers ("Claims", "Passages & Critique", "Source") and HighlightsPane has NO Explanation/Process
    const claimPopoverSrc = readFileSync(
      fileURLToPath(new URL('../features/papers/paper-claim-popover.component.ts', import.meta.url)),
      'utf8',
    );
    const claimKindsStart = claimPopoverSrc.indexOf('<div class="claim-kind-groups"');
    const claimKindsEnd = claimPopoverSrc.indexOf('<span class="muted claim-quote-hint">');
    expect(claimKindsStart).toBeGreaterThan(-1);
    const claimKindsBlock = claimPopoverSrc.slice(claimKindsStart, claimKindsEnd > claimKindsStart ? claimKindsEnd : undefined);
    expect(claimKindsBlock).not.toContain('Passages &amp; Critique');
    expect(claimKindsBlock).not.toContain('<span class="field-lbl">Claims</span>');
    expect(claimKindsBlock).not.toContain('<span class="field-lbl">Source</span>');
    expect(hl.claimKindOptions({ id: 'ann-1', source_id: 's1' }).map((o) => o.kind)).not.toContain('explanation');
    expect(hl.claimKindOptions({ id: 'ann-1', source_id: 's1' }).map((o) => o.kind)).not.toContain('process');
  });

  it('forwards quote query param on line, page, and quote-only jumps and clears it from URL (FF-5)', () => {
    const { effectScheduler } = createTestEffectScheduler();
    globalThis.fetch = vi.fn(async () => jsonResponse([])) as unknown as typeof fetch;
    const paramMap$ = new BehaviorSubject(convertToParamMap({ slug: 'smith-2024' }));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({ page: '3', quote: 'Exact finding.' }));
    const router = { navigate: vi.fn(() => Promise.resolve(true)) };
    const route = { paramMap: paramMap$.asObservable(), queryParamMap: queryParamMap$.asObservable() };
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        ApiService,
        ToastService,
        EventsService,
        WorkspaceStateService,
        CiteModalService,
        CheckService,
        { provide: Router, useValue: router },
        { provide: ActivatedRoute, useValue: route },
      ],
    });
    const comp = runInInjectionContext(injector, () => new PapersComponent());
    comp.sources.set([{ id: 's1', slug: 'smith-2024', title: 'Smith', pages: 10 }]);

    // Page + quote jump
    effectScheduler.flush();
    expect(comp.viewerJump()).toMatchObject({ page: 3, quote: 'Exact finding.' });
    expect(router.navigate).toHaveBeenLastCalledWith([], {
      relativeTo: route,
      queryParams: { page: null, line: null, quote: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });

    // Line + quote jump
    queryParamMap$.next(convertToParamMap({ line: '18', quote: 'Line passage.' }));
    effectScheduler.flush();
    expect(comp.viewerJump()).toMatchObject({ line: 18, quote: 'Line passage.' });

    // Quote-only jump (no page or line)
    queryParamMap$.next(convertToParamMap({ quote: 'Standalone quote.' }));
    effectScheduler.flush();
    expect(comp.viewerJump()).toMatchObject({ quote: 'Standalone quote.' });
    expect(comp.viewerJump()?.page).toBeUndefined();
    expect(comp.viewerJump()?.line).toBeUndefined();
    expect(router.navigate).toHaveBeenLastCalledWith([], {
      relativeTo: route,
      queryParams: { page: null, line: null, quote: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });

    // Invalid line or page alongside a valid quote falls through to quote jump
    queryParamMap$.next(convertToParamMap({ line: '0', quote: 'Fallback line quote.' }));
    effectScheduler.flush();
    expect(comp.viewerJump()).toMatchObject({ quote: 'Fallback line quote.' });
    expect(comp.viewerJump()?.line).toBeUndefined();

    queryParamMap$.next(convertToParamMap({ page: '-2', quote: 'Fallback page quote.' }));
    effectScheduler.flush();
    expect(comp.viewerJump()).toMatchObject({ quote: 'Fallback page quote.' });
    expect(comp.viewerJump()?.page).toBeUndefined();
  });

  it('launches background job for runBulkSuggestCollections and suppresses post-destroy toasts on destroy (FF-10)', async () => {
    const requestedBodies: Array<{ source_ids: string[]; background?: boolean }> = [];
    let releaseFirst: ((res: Response) => void) | null = null;
    const { injector } = makePapersInjector(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      if (url.includes('/suggest-collections-batch')) {
        const body = req ? (await req.clone().json()) as { source_ids: string[]; background?: boolean } : JSON.parse(String(init?.body ?? '{}'));
        requestedBodies.push(body);
        return new Promise<Response>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch);

    const comp = runInInjectionContext(injector, () => new PapersComponent());
    const toast = injector.get(ToastService);
    const toastSpy = vi.spyOn(toast, 'show');
    comp.sources.set([
      { id: 's1', slug: 'p1', title: 'P1', kind: 'paper' },
      { id: 's2', slug: 'p2', title: 'P2', kind: 'paper' },
      { id: 's3', slug: 'p3', title: 'P3', kind: 'paper' },
    ]);
    comp.selectedIds.set(new Set(['s1', 's2', 's3']));

    const runPromise = comp.runBulkSuggestCollections();
    await new Promise((r) => setTimeout(r, 0));
    expect(requestedBodies).toEqual([{ source_ids: ['s1', 's2', 's3'], background: true }]);

    // Destroy component injector while request is in flight
    (injector as unknown as { destroy(): void }).destroy();
    releaseFirst?.(jsonResponse({ id: 'job-bg-1', cmd: 'assign-collections', status: 'running' }));
    await runPromise;

    expect(toastSpy).not.toHaveBeenCalled();
  });

  it('UI-SSE-1: SourceViewerComponent and PapersComponent handle targeted tables and SSE reconnect via bumpRevision()', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();

    const fetchedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      fetchedUrls.push(url);
      if (url.includes('/api/sources/s1')) {
        return jsonResponse({ id: 's1', slug: 'smith-2024', title: 'Smith', kind: 'paper', pages: 2, has_pdf_pages: false });
      }
      return jsonResponse([]);
    }) as typeof fetch;

    const paramMap$ = new BehaviorSubject(convertToParamMap({}));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        ApiService,
        ToastService,
        EventsService,
        GlobalSearchService,
        WorkspaceStateService,
        CiteModalService,
        CheckService,
        { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)) } },
        { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: queryParamMap$.asObservable() } },
      ],
    });

    const events = injector.get(EventsService);
    const bumpRevision = (tables: string[] | null) =>
      (events as unknown as { bumpRevision: (t: string[] | null) => void }).bumpRevision(tables);

    // 1. SourceViewerComponent ignores unrelated tables, refreshes on 'annotations', and refreshes on SSE reconnect (null)
    const viewer = runInInjectionContext(injector, () => new SourceViewerComponent());
    const sourceSig = signal<Record<string, unknown> | null>({ id: 's1', slug: 'smith-2024', pages: 1 });
    Object.defineProperty(viewer, 'source', { value: sourceSig });
    const refreshAnnSpy = vi.spyOn(
      viewer as unknown as { refreshAnnotationsOnly: (sid: string) => Promise<void> },
      'refreshAnnotationsOnly',
    ).mockResolvedValue();
    flushEffects();
    refreshAnnSpy.mockClear();

    bumpRevision(['chats']);
    flushEffects();
    expect(refreshAnnSpy).not.toHaveBeenCalled();

    bumpRevision(['annotations']);
    flushEffects();
    expect(refreshAnnSpy).toHaveBeenCalledTimes(1);
    expect(refreshAnnSpy).toHaveBeenCalledWith('s1');
    refreshAnnSpy.mockClear();

    bumpRevision(null);
    flushEffects();
    expect(refreshAnnSpy).toHaveBeenCalledTimes(1);
    expect(refreshAnnSpy).toHaveBeenCalledWith('s1');

    // 2. PapersComponent skips chat-only updates, refreshes panels on reader-table updates, and reloads inbox on SSE reconnect (null)
    const papers = runInInjectionContext(injector, () => new PapersComponent());
    const papersInternals = papers as unknown as {
      loadedSourceId: string;
      inboxLoadedOnce: boolean;
      refreshReaderPanels: (sid: string) => Promise<void>;
      loadLibrary: (includeInbox?: boolean) => Promise<void>;
    };
    const refreshReaderSpy = vi.spyOn(papersInternals, 'refreshReaderPanels').mockResolvedValue();
    const loadLibrarySpy = vi.spyOn(papersInternals, 'loadLibrary').mockResolvedValue();
    flushEffects();
    papersInternals.loadedSourceId = 's1';
    papersInternals.inboxLoadedOnce = true;
    refreshReaderSpy.mockClear();
    loadLibrarySpy.mockClear();

    bumpRevision(['chats']);
    flushEffects();
    expect(refreshReaderSpy).not.toHaveBeenCalled();
    expect(loadLibrarySpy).not.toHaveBeenCalled();

    bumpRevision(['items']);
    flushEffects();
    expect(refreshReaderSpy).toHaveBeenCalledTimes(1);
    expect(refreshReaderSpy).toHaveBeenCalledWith('s1');
    expect(loadLibrarySpy).toHaveBeenCalledTimes(1);
    expect(loadLibrarySpy).toHaveBeenCalledWith(false);
    refreshReaderSpy.mockClear();
    loadLibrarySpy.mockClear();

    bumpRevision(null);
    flushEffects();
    expect(refreshReaderSpy).toHaveBeenCalledTimes(1);
    expect(refreshReaderSpy).toHaveBeenCalledWith('s1');
    expect(loadLibrarySpy).toHaveBeenCalledTimes(1);
    expect(loadLibrarySpy).toHaveBeenCalledWith(true);
  });

  it('UI2-5: PapersComponent reads ?quote= with page/line and supports quote-only jumps while clearing quote param', () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    globalThis.fetch = vi.fn(async () => jsonResponse([])) as unknown as typeof fetch;

    const paramMap$ = new BehaviorSubject(convertToParamMap({ slug: 'smith-2024' }));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({ page: '3', quote: 'memory consolidation' }));
    const navCalls: Array<Record<string, unknown>> = [];
    const router = {
      navigate: vi.fn(async (_cmds: unknown[], extras?: Record<string, unknown>) => {
        if (extras) navCalls.push(extras);
        return true;
      }),
    };
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        ApiService,
        ToastService,
        EventsService,
        WorkspaceStateService,
        CiteModalService,
        CheckService,
        { provide: Router, useValue: router },
        { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: queryParamMap$.asObservable() } },
      ],
    });

    const papers = runInInjectionContext(injector, () => new PapersComponent());
    vi.spyOn(papers as unknown as { loadLibrary: () => Promise<void> }, 'loadLibrary').mockResolvedValue();
    vi.spyOn(papers as unknown as { loadReaderSource: () => Promise<void> }, 'loadReaderSource').mockResolvedValue();
    papers.sources.set([{ id: 's1', slug: 'smith-2024', title: 'Smith', kind: 'paper', pages: 10 }]);

    // 1. Page + quote jump passes quote and clears page/line/quote
    flushEffects();
    expect(papers.viewerJump()).toMatchObject({ page: 3, quote: 'memory consolidation' });
    expect(navCalls[navCalls.length - 1]?.['queryParams']).toEqual({ page: null, line: null, quote: null });

    // 2. Line + quote jump passes quote and clears page/line/quote
    queryParamMap$.next(convertToParamMap({ line: '42', quote: 'sleep spindle' }));
    flushEffects();
    expect(papers.viewerJump()).toMatchObject({ line: 42, quote: 'sleep spindle' });
    expect(navCalls[navCalls.length - 1]?.['queryParams']).toEqual({ page: null, line: null, quote: null });

    // 3. Quote-only jump (without page/line) still sets viewerJump and clears quote param
    queryParamMap$.next(convertToParamMap({ quote: 'hippocampal replay' }));
    flushEffects();
    expect(papers.viewerJump()).toMatchObject({ quote: 'hippocampal replay' });
    expect(navCalls[navCalls.length - 1]?.['queryParams']).toEqual({ page: null, line: null, quote: null });
  });

  it('UI2-10: PapersComponent cancels runBulkSuggestCollections on destroy and catches per-item network rejections', async () => {
    const requested: string[] = [];
    let callIdx = 0;
    const stopped: string[] = [];
    const { injector } = makePapersInjector(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (url === '/api/sources/suggest-collections-batch') {
        const body = (await req.json()) as { source_ids: string[]; background?: boolean };
        requested.push(...body.source_ids);
        callIdx++;
        if (callIdx === 1) throw new TypeError('NetworkError');
        return jsonResponse({ id: 'job-col-2', cmd: 'assign-collections', status: 'running' });
      }
      if (url === '/api/jobs/job-col-2/stop') {
        stopped.push('job-col-2');
        return jsonResponse({ id: 'job-col-2', status: 'stopped' });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch);

    const papers = runInInjectionContext(injector, () => new PapersComponent());
    const toast = injector.get(ToastService);
    const ws = injector.get(WorkspaceStateService);
    vi.spyOn(ws, 'refreshJobs').mockResolvedValue([]);
    papers.sources.set([
      { id: 's1', slug: 'a', title: 'A', kind: 'paper' },
      { id: 's2', slug: 'b', title: 'B', kind: 'paper' },
      { id: 's3', slug: 'c', title: 'C', kind: 'paper' },
      { id: 's4', slug: 'd', title: 'D', kind: 'paper' },
    ]);
    papers.selectedIds.set(new Set(['s1', 's2']));

    // 1. Network error surfaces error toast and resets busy state
    await papers.runBulkSuggestCollections();
    expect(requested).toEqual(['s1', 's2']);
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('NetworkError'))).toBe(true);
    expect(papers.store.bulkSuggestingCols()).toBe(false);

    // 2. Starting background job marks running and Stop sends POST /api/jobs/{id}/stop
    requested.length = 0;
    papers.selectedIds.set(new Set(['s3', 's4']));
    await papers.runBulkSuggestCollections();
    expect(requested).toEqual(['s3', 's4']);
    expect(papers.store.bulkSuggestingCols()).toBe(true);
    papers.store.stopBulkSuggestCollections();
    await new Promise((r) => setTimeout(r, 0));
    expect(stopped).toEqual(['job-col-2']);
    expect(papers.store.bulkSuggestingCols()).toBe(false);
    destroyRef.destroy();
  });

  it('UI2-10: SourceViewerComponent.refreshAnnotationsOnly drops stale responses via annRefreshSeq and loadSourceContent bumps it', async () => {
    const resolvers: Array<(res: Response) => void> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (url === '/api/sources/s1/text') {
        return await new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        ToastService,
        EventsService,
        GlobalSearchService,
        WorkspaceStateService,
      ],
    });
    const viewer = runInInjectionContext(injector, () => new SourceViewerComponent());
    const srcSig = signal<Record<string, unknown> | null>({ id: 's1', slug: 'smith-2024', pages: 1 });
    Object.defineProperty(viewer, 'source', { value: srcSig });
    const priv = viewer as unknown as {
      loadedSourceId: string;
      refreshAnnotationsOnly: (sid: string) => Promise<void>;
    };
    priv.loadedSourceId = 's1';

    // 1. Two overlapping refreshAnnotationsOnly calls: stale #1 resolves after #2 -> #2 wins
    const r1 = priv.refreshAnnotationsOnly('s1');
    const r2 = priv.refreshAnnotationsOnly('s1');
    await new Promise((r) => setTimeout(r, 0));
    resolvers[1](jsonResponse({ annotations: [{ id: 'ann-new' }] }));
    await r2;
    expect(viewer.annotations().map((a) => a['id'])).toEqual(['ann-new']);
    resolvers[0](jsonResponse({ annotations: [{ id: 'ann-stale' }] }));
    await r1;
    expect(viewer.annotations().map((a) => a['id'])).toEqual(['ann-new']);

    // 2. loadSourceContent bumps annRefreshSeq so an earlier in-flight refreshAnnotationsOnly is ignored
    const r3 = priv.refreshAnnotationsOnly('s1');
    const loadP = viewer.loadSourceContent('s1');
    await new Promise((r) => setTimeout(r, 0));
    resolvers[3](jsonResponse({ raw_md: 'body', annotations: [{ id: 'ann-from-load' }] }));
    await loadP;
    expect(viewer.annotations().map((a) => a['id'])).toEqual(['ann-from-load']);
    resolvers[2](jsonResponse({ annotations: [{ id: 'ann-stale-before-load' }] }));
    await r3;
    expect(viewer.annotations().map((a) => a['id'])).toEqual(['ann-from-load']);
  });

  it('UI2-9: CollectionsComponent.loadDetail catches network rejections, sets detailError, and shows error toast', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('NetworkError');
    }) as unknown as typeof fetch;

    const paramMap$ = new BehaviorSubject(convertToParamMap({}));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        ToastService,
        EventsService,
        WorkspaceStateService,
        CiteModalService,
        { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)) } },
        { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: queryParamMap$.asObservable() } },
      ],
    });
    const comp = runInInjectionContext(injector, () => new CollectionsComponent());
    const toast = injector.get(ToastService);
    comp.selectedId.set('col-1');

    await expect(comp.loadDetail('col-1')).resolves.toBeUndefined();
    expect(comp.detail()).toBeNull();
    expect(comp.detailError()).toBeTruthy();
    expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);
  });

  it('SourceViewerComponent mounted when events.revision() > 0 does not trigger a redundant annotation refresh on mount', () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    globalThis.fetch = vi.fn(async () => jsonResponse({})) as unknown as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        ApiService,
        ToastService,
        EventsService,
        GlobalSearchService,
        WorkspaceStateService,
      ],
    });

    const events = injector.get(EventsService);
    const bumpRevision = (tables: string[] | null) =>
      (events as unknown as { bumpRevision: (t: string[] | null) => void }).bumpRevision(tables);

    // Prior SSE events happened before SourceViewerComponent is mounted
    bumpRevision(['annotations']);
    bumpRevision(['sources']);
    expect(events.revision()).toBeGreaterThan(0);

    const viewer = runInInjectionContext(injector, () => new SourceViewerComponent());
    const sourceSig = signal<Record<string, unknown> | null>({ id: 's1', slug: 'smith-2024', pages: 1 });
    Object.defineProperty(viewer, 'source', { value: sourceSig });
    const refreshAnnSpy = vi.spyOn(
      viewer as unknown as { refreshAnnotationsOnly: (sid: string) => Promise<void> },
      'refreshAnnotationsOnly',
    ).mockResolvedValue();
    vi.spyOn(viewer, 'loadSourceContent').mockResolvedValue();

    // Initial effect flush on mount must NOT call refreshAnnotationsOnly
    flushEffects();
    expect(refreshAnnSpy).not.toHaveBeenCalled();

    // Subsequent annotations SSE event after mount DOES trigger refreshAnnotationsOnly
    bumpRevision(['annotations']);
    flushEffects();
    expect(refreshAnnSpy).toHaveBeenCalledTimes(1);
    expect(refreshAnnSpy).toHaveBeenCalledWith('s1');
  });

  it('Sources filters unify Source type dropdown, separate Metadata & Not-in-collection, and use bordered buttons (Finding 9)', async () => {
    const { injector } = makePapersInjector(vi.fn(async () => jsonResponse([])) as typeof fetch);
    const comp = runInInjectionContext(injector, () => new PapersComponent());
    comp.sources.set([
      { id: 's1', slug: 'smith-2021', kind: 'paper', title: 'Sleep Study', owner: 'human', collections: ['Sleep'], types: [{ label: 'Empirical' }] },
      { id: 's2', slug: 'doe-2024', kind: 'paper', title: 'Review Paper', owner: 'agent', collections: [], types: [{ label: 'Survey' }] },
      { id: 's3', slug: 'int-1', kind: 'transcript', title: 'Interview P1', owner: 'agent', collections: [], types: [] },
    ]);

    // Unified Source type dropdown filters Papers / Transcripts / extracted paper categories
    comp.onSourceTypeFilterChange('kind:paper');
    expect(comp.kindFilter()).toBe('paper');
    expect(comp.typeFilter()).toBe('');
    expect(comp.sourceTypeSelectValue()).toBe('kind:paper');
    expect(comp.activeFilterCount()).toBe(1);
    expect(comp.filteredSources().map((s) => s['id'])).toEqual(['s2', 's1']);

    comp.onSourceTypeFilterChange('kind:transcript');
    expect(comp.kindFilter()).toBe('transcript');
    expect(comp.filteredSources().map((s) => s['id'])).toEqual(['s3']);

    comp.onSourceTypeFilterChange('type:Empirical');
    expect(comp.kindFilter()).toBe('all');
    expect(comp.typeFilter()).toBe('Empirical');
    expect(comp.sourceTypeSelectValue()).toBe('type:Empirical');
    expect(comp.filteredSources().map((s) => s['id'])).toEqual(['s1']);

    comp.onSourceTypeFilterChange('');
    expect(comp.kindFilter()).toBe('all');
    expect(comp.typeFilter()).toBe('');
    expect(comp.activeFilterCount()).toBe(0);

    // Separate Metadata (All / Human / AI-named) and Not in any collection filters work independently
    comp.metadataOwnerFilter.set('agent');
    expect(comp.activeFilterCount()).toBe(1);
    expect(comp.filteredSources().map((s) => s['id'])).toEqual(['s3', 's2']);

    comp.metadataOwnerFilter.set('human');
    expect(comp.filteredSources().map((s) => s['id'])).toEqual(['s1']);

    comp.metadataOwnerFilter.set('agent');
    comp.unassignedOnly.set(true);
    expect(comp.activeFilterCount()).toBe(2);
    expect(comp.filteredSources().map((s) => s['id'])).toEqual(['s3', 's2']);

    comp.metadataOwnerFilter.set('human');
    expect(comp.filteredSources().map((s) => s['id'])).toEqual([]);

    comp.clearAllFilters();
    expect(comp.kindFilter()).toBe('all');
    expect(comp.typeFilter()).toBe('');
    expect(comp.metadataOwnerFilter()).toBe('all');
    expect(comp.unassignedOnly()).toBe(false);
    expect(comp.activeFilterCount()).toBe(0);
    expect(comp.filteredSources().map((s) => s['id'])).toEqual(['s3', 's2', 's1']);

    // Disambiguated unified dropdown: category literally named "Papers" does not collide with kind:paper
    comp.sources.set([
      { id: 's1', slug: 'smith-2021', kind: 'paper', title: 'Sleep Study', owner: 'human', collections: ['Sleep'], types: [{ label: 'Papers' }] },
      { id: 's2', slug: 'doe-2024', kind: 'paper', title: 'Review Paper', owner: 'agent', collections: [], types: [{ label: 'Survey' }] },
      { id: 's3', slug: 'int-1', kind: 'transcript', title: 'Interview P1', owner: 'agent', collections: [], types: [] },
    ]);
    comp.onSourceTypeFilterChange('type:Papers');
    expect(comp.kindFilter()).toBe('all');
    expect(comp.typeFilter()).toBe('Papers');
    expect(comp.sourceTypeSelectValue()).toBe('type:Papers');
    expect(comp.filteredSources().map((s) => s['id'])).toEqual(['s1']);

    comp.onSourceTypeFilterChange('kind:paper');
    expect(comp.kindFilter()).toBe('paper');
    expect(comp.typeFilter()).toBe('');
    expect(comp.sourceTypeSelectValue()).toBe('kind:paper');
    expect(comp.filteredSources().map((s) => s['id'])).toEqual(['s2', 's1']);

    // Template verification: no separate kind-chips, bordered Filters + Standardize venues buttons, separated Metadata & Collections blocks
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(
      fileURLToPath(new URL('../features/papers/papers-library.component.ts', import.meta.url)),
      'utf-8',
    );
    const panelSrc = readFileSync(
      fileURLToPath(new URL('../shared/source-meta-filter-panel.component.ts', import.meta.url)),
      'utf-8',
    );
    expect(src).not.toContain('kind-chips');
    expect(src).toContain('class="sm filter-toggle-btn"');
    expect(src).toContain('<lk-source-meta-filter-panel');
    expect(src).toContain('sourceTypeMode="unified"');
    expect(src).toContain('[paperType]="store.sourceTypeSelectValue()"');
    expect(panelSrc).toContain('<option value="kind:paper">Papers</option>');
    expect(panelSrc).toContain('<option value="kind:transcript">Transcripts</option>');
    expect(panelSrc).toContain('<optgroup label="Category">');
    expect(panelSrc).toContain(`[value]="'type:' + t"`);
    expect(src).toContain('Not in any collection');
    expect(src).toContain('AI-named');
    expect(src).toMatch(/class="sm"\s+\[disabled\]="store\.standardizingVenues\(\)"/);
    expect(src).not.toMatch(/class="ghost sm"\s+\[disabled\]="store\.standardizingVenues\(\)"/);
  });

  it('SourceViewerComponent.openAnnNotePopover bumps noteFocusTick and AnnotationNotePopoverComponent focuses annNoteTextarea after zoneless render via afterRenderEffect (Finding 8)', () => {
    const afterRenderHooks: Array<() => void> = [];
    const { effectScheduler } = createTestEffectScheduler();
    const afterRenderManager = {
      impl: {
        register: (seq: { hooks?: Array<() => void> }) => {
          if (Array.isArray(seq?.hooks)) {
            for (const h of seq.hooks) if (typeof h === 'function') afterRenderHooks.push(h);
          }
          return { destroy: () => {} };
        },
        unregister: () => {},
      },
      execute: () => {
        for (const h of afterRenderHooks) h();
      },
    };
    globalThis.fetch = vi.fn(async () => jsonResponse({})) as unknown as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler, afterRenderManager }),
        ApiService,
        ToastService,
        EventsService,
        GlobalSearchService,
        WorkspaceStateService,
      ],
    });
    const viewer = runInInjectionContext(injector, () => new SourceViewerComponent());
    const popover = runInInjectionContext(injector, () => new AnnotationNotePopoverComponent());
    const taSig = signal<ElementRef<HTMLTextAreaElement> | undefined>(undefined);
    Object.defineProperty(popover, 'taRef', { value: taSig });
    Object.defineProperty(popover, 'focusTick', { value: viewer.noteFocusTick });

    // Open popover before zoneless Angular has rendered the textarea
    viewer.openAnnNotePopover({ id: 'ann-1', text: 'Important quote', note: 'Initial' });
    expect(viewer.activeNoteAnnId()).toBe('ann-1');
    expect(viewer.annPopoverNote).toBe('Initial');
    expect(viewer.noteFocusTick()).toBe(1);

    // Simulate zoneless render mounting the textarea inside AnnotationNotePopoverComponent
    const focusSpy = vi.fn();
    const setRangeSpy = vi.fn();
    const fakeTa = { value: 'Initial', focus: focusSpy, setSelectionRange: setRangeSpy } as unknown as HTMLTextAreaElement;
    taSig.set(new ElementRef(fakeTa));
    for (const h of afterRenderHooks) h();

    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(setRangeSpy).toHaveBeenCalledWith(7, 7);

    // Subsequent unrelated renders must not re-focus or jump cursor
    for (const h of afterRenderHooks) h();
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // Switching to another annotation focuses again with cursor at end of new note
    fakeTa.value = 'Second note';
    viewer.openAnnNotePopover({ id: 'ann-2', text: 'Other quote', note: 'Second note' });
    expect(viewer.annPopoverNote).toBe('Second note');
    for (const h of afterRenderHooks) h();
    expect(focusSpy).toHaveBeenCalledTimes(2);
    expect(setRangeSpy).toHaveBeenLastCalledWith(11, 11);
  });

  it('Chat Save finding: removed from Synth, opens grounded claim draft in Sources Chat and links cited quote IDs directly (Finding 10)', async () => {
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      let body: Record<string, unknown> | null = null;
      if (req && method !== 'GET') {
        try { body = (await req.clone().json()) as Record<string, unknown>; } catch { body = null; }
      } else if (typeof init?.body === 'string') {
        try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
      }
      requests.push({ url, method, body });
      if (url.includes('/api/quotes') && method === 'POST') return jsonResponse({ id: 'qt-new99' });
      if (url.includes('/api/knowledge/items') && method === 'POST') return jsonResponse({ id: 'fn-chat1' });
      return jsonResponse([]);
    });

    const { injector } = makePapersInjector(fetchMock as unknown as typeof fetch);
    const comp = runInInjectionContext(injector, () => new PapersComponent());
    const sel: Record<string, unknown> = { id: 's1', slug: 'smith-2024', kind: 'paper', pages: 8 };
    comp.sourceQuotes.set([
      { id: 'qt-abc123', text: 'Spaced review doubled recall.', page: 4, check_state: 'checked' },
    ]);

    // 1. Reply citing an existing quote ID pre-selects that quote and submits without duplicating POST /api/quotes
    comp.openClaimDraftFromChat('  Spaced review doubles recall (see qt-abc123).  ', sel);
    expect(comp.claimDraft()?.statement).toBe('Spaced review doubles recall (see qt-abc123).');
    expect(comp.claimDraft()?.kind).toBe('finding');
    expect(comp.claimDraft()?.quoteId).toBe('qt-abc123');
    expect(comp.claimDraft()?.text).toBe('Spaced review doubled recall.');

    await comp.submitClaimDraft(sel);
    expect(requests.some((r) => r.url.includes('/api/quotes') && r.method === 'POST')).toBe(false);
    const itemPost = requests.find((r) => r.url.includes('/api/knowledge/items') && r.method === 'POST');
    expect(itemPost?.body?.['quote_ids']).toEqual(['qt-abc123']);
    expect(itemPost?.body?.['statement']).toBe('Spaced review doubles recall (see qt-abc123).');

    // 2. Reply without selection or cited quote requires grounding before submitting
    requests.length = 0;
    comp.openClaimDraftFromChat('Ungrounded draft statement', sel);
    expect(comp.claimDraft()?.text).toBe('');
    expect(comp.claimDraft()?.quoteId).toBeUndefined();
    await comp.submitClaimDraft(sel);
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0);

    // Pasting a verbatim passage enables grounded submission (creates quote + item)
    comp.setClaimDraftText('Exact verbatim text from page 2.');
    await comp.submitClaimDraft(sel);
    expect(requests.some((r) => r.url.includes('/api/quotes') && r.method === 'POST')).toBe(true);
    const itemPost2 = requests.find((r) => r.url.includes('/api/knowledge/items') && r.method === 'POST');
    expect(itemPost2?.body?.['quote_ids']).toEqual(['qt-new99']);

    // 3. Verify ChatPanelComponent & SynthComponent templates match Finding 10
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const chatPanelSrc = readFileSync(
      fileURLToPath(new URL('../shared/chat-panel.component.ts', import.meta.url)),
      'utf-8',
    );
    const chatMessageListSrc = readFileSync(
      fileURLToPath(new URL('../shared/chat-message-list.component.ts', import.meta.url)),
      'utf-8',
    );
    const synthSrc = readFileSync(
      fileURLToPath(new URL('../features/synth/synth.component.ts', import.meta.url)),
      'utf-8',
    );
    expect(chatPanelSrc).not.toContain('saveSynthesis');
    expect(chatMessageListSrc).not.toContain('saveSynthesis');
    expect(chatMessageListSrc).toMatch(/@if \(mode\(\) === 'reader'\)[\s\S]*?Save finding/);
    expect(chatMessageListSrc).toMatch(/@if \(mode\(\) === 'manuscript'\)[\s\S]*?Save review note/);
    expect(synthSrc).not.toContain('(saveSynthesis)');
    expect(synthSrc).not.toContain('saveSynthOpen');
  });

  it('HighlightsPaneComponent parses transcript section lines, guards Escape for inline custom type, catches errors, and flags unverified method/paper_rq fallback', async () => {
    const postedQuotes: Record<string, unknown>[] = [];
    let failFirstQuote = false;
    let throwNetwork = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (throwNetwork) throw new TypeError('NetworkError');
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (req.method === 'POST' && url === '/api/quotes') {
        const body = (await req.clone().json()) as Record<string, unknown>;
        postedQuotes.push(body);
        if (failFirstQuote && body['verify_verbatim'] === true) {
          return new Response(JSON.stringify({ detail: 'Not verbatim' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return jsonResponse({ id: 'qt-hl1' });
      }
      if (req.method === 'POST' && url === '/api/methods') return jsonResponse({ id: 'mt-1' });
      if (req.method === 'POST' && url.endsWith('/paper-questions')) return jsonResponse({ id: 'pq-1' });
      return jsonResponse({ id: 'fn-1' });
    });

    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        ToastService,
        EventsService,
        WorkspaceStateService,
      ],
    });
    const comp = runInInjectionContext(injector, () => new HighlightsPaneComponent());
    const toast = injector.get(ToastService);

    // 1. Transcript annotation with section="l. 12–15" falls back to parseAnnotationSectionLines
    const transcriptAnn = { id: 'ann-t1', source_id: 's-tr', source_kind: 'transcript', text: 'Spoken line', section: 'l. 12–15' };
    comp.startClaimFromAnnotation(transcriptAnn);
    comp.claimStatement = 'Participant described workflow';
    await comp.submitClaimFromAnnotation(transcriptAnn);
    expect(postedQuotes[0]).toMatchObject({
      locator_type: 'line',
      lines: [12, 15],
      locator: 'l. 12–15',
    });

    // 2. Escape while inline + Custom type is open cancels only custom type form, keeping claim form open
    comp.startClaimFromAnnotation(transcriptAnn);
    comp.toggleAddCustomType();
    comp.newCustomTypeName = 'Theme';
    const stopPropagation = vi.fn();
    comp.onClaimFormEscape({ stopPropagation } as unknown as Event);
    expect(comp.addingCustomType()).toBe(false);
    expect(comp.newCustomTypeName).toBe('');
    expect(comp.claimingAnnId()).toBe('ann-t1');
    comp.onClaimFormEscape({ stopPropagation } as unknown as Event);
    expect(comp.claimingAnnId()).toBe('');

    // 3. Unverified fallback shows info toast with '(exact verbatim verification failed)' for method and paper_rq
    failFirstQuote = true;
    const paperAnn = { id: 'ann-p1', source_id: 's-p1', source_kind: 'paper', text: 'Uses LoRA', page: 3 };
    toast.toasts.set([]);
    comp.startClaimFromAnnotation(paperAnn);
    comp.claimKind.set('method');
    comp.claimStatement = 'LoRA';
    await comp.submitClaimFromAnnotation(paperAnn);
    expect(toast.toasts().at(-1)).toMatchObject({
      kind: 'info',
      message: 'Method saved (exact verbatim verification failed)',
    });

    toast.toasts.set([]);
    comp.startClaimFromAnnotation(paperAnn);
    comp.claimKind.set('paper_rq');
    comp.claimStatement = 'Does LoRA match full fine-tuning?';
    await comp.submitClaimFromAnnotation(paperAnn);
    expect(toast.toasts().at(-1)).toMatchObject({
      kind: 'info',
      message: 'Paper aim saved (exact verbatim verification failed)',
    });

    // 4. Network error is caught and toasted without rejecting
    failFirstQuote = false;
    throwNetwork = true;
    toast.toasts.set([]);
    comp.startClaimFromAnnotation(paperAnn);
    comp.claimStatement = 'Some finding';
    await expect(comp.submitClaimFromAnnotation(paperAnn)).resolves.toBeUndefined();
    expect(toast.toasts().at(-1)?.kind).toBe('error');
    expect(comp.creatingClaimFromAnn()).toBe(false);
  });

  it('PapersComponent closes/resets inline custom type state cleanly in Extract & Claim drafts and preserves table quote locators', async () => {
    const postedQuotes: Record<string, unknown>[] = [];
    let failFirstQuote = false;
    const { injector } = makePapersInjector(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (req.method === 'POST' && url === '/api/quotes') {
        const body = (await req.clone().json()) as Record<string, unknown>;
        postedQuotes.push(body);
        if (failFirstQuote && body['verify_verbatim'] === true) {
          return new Response(JSON.stringify({ detail: 'Not verbatim' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return jsonResponse({ id: 'qt-tbl-new' });
      }
      if (req.method === 'POST' && url === '/api/methods') return jsonResponse({ id: 'mt-p1' });
      if (req.method === 'POST' && url.endsWith('/paper-questions')) return jsonResponse({ id: 'pq-p1' });
      return jsonResponse([]);
    }) as typeof fetch);

    const comp = runInInjectionContext(injector, () => new PapersComponent());
    const toast = injector.get(ToastService);
    const sel: Record<string, unknown> = { id: 's1', slug: 'smith-2024', kind: 'paper', pages: 10 };

    // 1. closeExtractMenu() and startExtractFor() reset inline custom type draft
    comp.extractOpen.set(true);
    comp.extractAddingCustomType.set(true);
    comp.extractNewCustomTypeName = 'Benchmark';
    comp.extractNewCustomTypeDesc = 'Evaluation benchmarks';
    comp.extractCustomTypeErr.set('dup');
    comp.startExtractFor();
    expect(comp.extractFor()).toBe(true);
    expect(comp.extractAddingCustomType()).toBe(false);
    expect(comp.extractNewCustomTypeName).toBe('');
    expect(comp.extractCustomTypeErr()).toBe('');

    comp.extractAddingCustomType.set(true);
    comp.extractNewCustomTypeName = 'Dataset';
    comp.closeExtractMenu();
    expect(comp.extractOpen()).toBe(false);
    expect(comp.extractAddingCustomType()).toBe(false);
    expect(comp.extractNewCustomTypeName).toBe('');

    // 2. Opening a new claim draft or pressing Escape clears inline custom type inputs
    comp.addingCustomType.set(true);
    comp.newCustomTypeName = 'Stale';
    comp.newCustomTypeDesc = 'Desc';
    comp.onEscape({ preventDefault: vi.fn() } as unknown as Event);
    expect(comp.addingCustomType()).toBe(false);
    expect(comp.newCustomTypeName).toBe('');
    expect(comp.newCustomTypeDesc).toBe('');

    // 3. Table quote locator_type and locator are preserved from quoteToDraftFields through submitClaimDraft (e.g. labeled passage)
    comp.sourceQuotes.set([
      { id: 'qt-ab12cd', text: 'Accuracy: 94.2%', page: 6, locator_type: 'table', locator: 'Table 2, row 3', check_state: 'checked' },
    ]);
    comp.openClaimDraftFromChat('Table 2 reports 94.2% (qt-ab12cd).', sel);
    expect(comp.claimDraft()?.locatorType).toBe('table');
    expect(comp.claimDraft()?.locator).toBe('Table 2, row 3');

    // Switching to a quote-only labeled passage sends preserved locator_type='table' and locator='Table 2, row 3'
    comp.setClaimDraftKind('limitation');
    await comp.submitClaimDraft(sel);
    expect(postedQuotes[0]).toMatchObject({
      locator_type: 'table',
      locator: 'Table 2, row 3',
      page: 6,
      label: 'limitation',
    });

    // 4. Unverified fallback shows info toast on method and paper_rq
    failFirstQuote = true;
    toast.toasts.set([]);
    comp.onViewerCreateClaim({ text: 'Uses AdamW', page: 4, line: null, rects: [] }, sel);
    comp.setClaimDraftKind('method');
    comp.setClaimDraftStatement('AdamW');
    await comp.submitClaimDraft(sel);
    expect(toast.toasts().at(-1)).toMatchObject({
      kind: 'info',
      message: 'Method saved (exact verbatim verification failed)',
    });

    toast.toasts.set([]);
    comp.onViewerCreateClaim({ text: 'We ask whether X improves Y', page: 1, line: null, rects: [] }, sel);
    comp.setClaimDraftKind('paper_rq');
    comp.setClaimDraftStatement('Does X improve Y?');
    await comp.submitClaimDraft(sel);
    expect(toast.toasts().at(-1)).toMatchObject({
      kind: 'info',
      message: 'Paper aim saved (exact verbatim verification failed)',
    });
  });

  it('displays AI-proposed additions per collection, opens reader overlay, and approves or excludes via targeted collection endpoint', async () => {
    const resolveCalls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    let failNext = false;
    let releaseSlow: ((res: Response) => void) | null = null;
    let holdNext = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      let body: Record<string, unknown> | null = null;
      if (req && method !== 'GET') {
        try { body = (await req.clone().json()) as Record<string, unknown>; } catch { body = null; }
      } else if (typeof init?.body === 'string') {
        try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
      }
      if (url.includes('/api/collections/') && url.includes('/proposals/') && method === 'POST') {
        resolveCalls.push({ url, body });
        if (holdNext) {
          holdNext = false;
          return await new Promise<Response>((resolve) => {
            releaseSlow = resolve;
          });
        }
        if (failNext) {
          failNext = false;
          return jsonResponse({ detail: 'proposal already resolved' }, 400);
        }
        return jsonResponse({ status: body?.['decision'] === 'approve' ? 'accepted' : 'dismissed' });
      }
      if (url.endsWith('/api/collections')) {
        return jsonResponse([
          {
            id: 'c1',
            parent_id: null,
            name: 'Sleep',
            path: 'Sleep',
            description: 'Sleep papers',
            depth: 1,
            child_count: 1,
            direct_count: 1,
            total_count: 1,
            direct_proposed_count: 1,
            proposed_count: 2,
            updated_at: '',
          },
          {
            id: 'c2',
            parent_id: 'c1',
            name: 'REM',
            path: 'Sleep / REM',
            description: '',
            depth: 2,
            child_count: 0,
            direct_count: 0,
            total_count: 0,
            direct_proposed_count: 1,
            proposed_count: 1,
            updated_at: '',
          },
        ]);
      }
      if (url.includes('/api/collections/c1')) {
        return jsonResponse({
          id: 'c1',
          name: 'Sleep',
          sources: [{ id: 's0', slug: 'assigned-1', title: 'Assigned Paper', direct_member: true }],
          proposed_sources: [
            {
              id: 's1',
              slug: 'spindles-2025',
              title: 'Sleep Spindles and Consolidation',
              proposal_id: 'prop-1',
              target_collection_id: 'c1',
              target_collection_name: 'Sleep',
              direct_target: true,
              proposed_reason: 'Directly examines slow-wave sleep spindles.',
              proposed_model: 'openai/gpt-5',
            },
            {
              id: 's2',
              slug: 'rem-2024',
              title: 'REM Theta Waves',
              proposal_id: 'prop-2',
              target_collection_id: 'c2',
              target_collection_name: 'REM',
              direct_target: false,
              proposed_reason: 'Focuses on REM oscillations.',
              proposed_model: 'heuristic',
            },
          ],
        });
      }
      return jsonResponse([]);
    });

    const { injector } = makePapersInjector(fetchMock as unknown as typeof fetch);
    const col = runInInjectionContext(injector, () => new CollectionsComponent());
    const cite = injector.get(CiteModalService);
    const toast = injector.get(ToastService);

    await col.loadAll();
    expect(col.collections()[0].proposed_count).toBe(2);
    expect(col.collections()[0].direct_proposed_count).toBe(1);
    await col.loadDetail('c1');
    expect(col.proposedSources()).toHaveLength(2);

    // 1. Reader overlay opens via CiteModalService.openSource
    col.openProposedInReader(col.proposedSources()[0]);
    expect(cite.state()).toEqual({
      kind: 'source',
      sourceRef: 'spindles-2025',
      page: undefined,
      quote: undefined,
      blockId: undefined,
    });

    // 2. Approve sends POST to target_collection_id and prevents concurrent duplicate clicks
    holdNext = true;
    const p1 = col.resolveProposedAddition(col.proposedSources()[0], 'approve');
    expect(col.busyProposals()['prop-1:c1']).toBe('approve');
    // Duplicate click while in flight is ignored
    await col.resolveProposedAddition(col.proposedSources()[0], 'approve');
    await new Promise((r) => setTimeout(r, 0));
    expect(resolveCalls).toHaveLength(1);
    releaseSlow?.(jsonResponse({ status: 'accepted' }));
    await p1;
    expect(col.busyProposals()['prop-1:c1']).toBeUndefined();
    expect(resolveCalls[0].url).toContain('/api/collections/c1/proposals/prop-1');
    expect(resolveCalls[0].body).toEqual({ decision: 'approve' });
    expect(toast.toasts().at(-1)?.kind).toBe('success');

    // 3. Exclude on sub-collection proposal targets the sub-collection id (c2), not parent id (c1)
    await col.resolveProposedAddition(col.proposedSources()[1], 'exclude');
    expect(resolveCalls[1].url).toContain('/api/collections/c2/proposals/prop-2');
    expect(resolveCalls[1].body).toEqual({ decision: 'exclude' });
    expect(toast.toasts().at(-1)?.kind).toBe('info');

    // 4. Backend error surfaces error toast and clears busy state
    failNext = true;
    await col.resolveProposedAddition(col.proposedSources()[0], 'approve');
    expect(col.busyProposals()['prop-1:c1']).toBeUndefined();
    expect(toast.toasts().at(-1)).toMatchObject({ kind: 'error', message: 'proposal already resolved' });

    // 5. Bug 4 regression: busyProposals stays set until loadDetail completes, and post-destroy resolution skips loadAll/navigate
    let releaseDetail: ((res: Response) => void) | null = null;
    let detailStarted!: () => void;
    const detailStartedP = new Promise<void>((r) => { detailStarted = r; });
    let postStarted!: () => void;
    const postStartedP = new Promise<void>((r) => { postStarted = r; });
    let holdDetailAfterPost = false;
    const { injector: inj2, router: router2 } = makePapersInjector(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      if (url.includes('/proposals/') && method === 'POST') {
        if (holdNext) {
          holdNext = false;
          postStarted();
          return await new Promise<Response>((resolve) => {
            releaseSlow = resolve;
          });
        }
        holdDetailAfterPost = true;
        return jsonResponse({ status: 'accepted' });
      }
      if (url.endsWith('/api/collections')) {
        return jsonResponse([
          { id: 'c1', parent_id: null, name: 'Sleep', path: 'Sleep', description: '', depth: 1, child_count: 0, direct_count: 1, total_count: 1, direct_proposed_count: 0, proposed_count: 0, updated_at: '' },
        ]);
      }
      if (url.includes('/api/collections/c1')) {
        if (holdDetailAfterPost) {
          holdDetailAfterPost = false;
          detailStarted();
          return await new Promise<Response>((resolve) => {
            releaseDetail = resolve;
          });
        }
        return jsonResponse({ id: 'c1', name: 'Sleep', sources: [], proposed_sources: [] });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch);
    const col2 = runInInjectionContext(inj2, () => new CollectionsComponent());
    col2.selectedId.set('c1');
    const propRow = { id: 's1', slug: 'spindles-2025', title: 'Spindles', proposal_id: 'prop-1', target_collection_id: 'c1', target_collection_name: 'Sleep' };
    const resolveP = col2.resolveProposedAddition(propRow, 'approve');
    await detailStartedP;
    // loadDetail is still pending -> row MUST remain busy so user cannot double-submit
    expect(col2.busyProposals()['prop-1:c1']).toBe('approve');
    releaseDetail?.(jsonResponse({ id: 'c1', name: 'Sleep', sources: [], proposed_sources: [] }));
    await resolveP;
    expect(col2.busyProposals()['prop-1:c1']).toBeUndefined();

    // Navigating away (destroy) while POST is in flight must not trigger loadAll or router.navigate
    const loadAllSpy = vi.spyOn(col2, 'loadAll');
    holdNext = true;
    const inflightP = col2.resolveProposedAddition(propRow, 'exclude');
    await postStartedP;
    (inj2 as unknown as { destroy(): void }).destroy();
    releaseSlow?.(jsonResponse({ status: 'dismissed' }));
    await inflightP;
    expect(loadAllSpy).not.toHaveBeenCalled();
    expect(router2.navigate).not.toHaveBeenCalled();
  });
});

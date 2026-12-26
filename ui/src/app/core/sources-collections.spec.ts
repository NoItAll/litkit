import '@angular/compiler';
import {
  DestroyRef,
  ElementRef,
  Injector,
  runInInjectionContext,
  ɵAfterRenderManager,
  ɵChangeDetectionScheduler,
  ɵEffectScheduler,
} from '@angular/core';
import { ActivatedRoute, Router, UrlSegment, convertToParamMap } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app.routes';
import { CollectionsComponent } from '../features/collections/collections.component';
import { PapersComponent } from '../features/papers/papers.component';
import { ReadingListComponent } from '../features/papers/reading-list.component';
import { AnnotationsOverviewComponent } from '../shared/annotations-overview.component';
import { HighlightsPaneComponent } from '../features/synth/highlights-pane.component';
import { ApiService } from './api.service';
import { CheckService } from './check.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { ToastService } from './toast.service';
import { READER_SPLIT_MAX_PCT, READER_SPLIT_MIN_PCT, clampSplitPct, readSplitPct, writeSplitPct } from './ui-utils';
import { WorkspaceStateService } from './workspace-state.service';

const OrigRequest = globalThis.Request;

function installRelativeRequest(): void {
  class RelativeRequest extends OrigRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      const resolved =
        typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:8765${input}` : input;
      super(resolved, init);
    }
  }
  (globalThis as Record<string, unknown>)['Request'] = RelativeRequest;
}

class FakeDestroyRef extends DestroyRef {
  private readonly callbacks: Array<() => void> = [];
  override destroyed = false;

  override onDestroy(callback: () => void): () => void {
    this.callbacks.push(callback);
    return () => {
      const idx = this.callbacks.indexOf(callback);
      if (idx >= 0) this.callbacks.splice(idx, 1);
    };
  }

  destroy(): void {
    this.destroyed = true;
    for (const cb of [...this.callbacks]) cb();
    this.callbacks.length = 0;
  }
}

function baseAngularProviders(destroyRef: DestroyRef) {
  return [
    { provide: DestroyRef, useValue: destroyRef },
    { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
    { provide: ɵEffectScheduler, useValue: { add: () => {}, flush: () => {}, remove: () => {} } },
    {
      provide: ɵAfterRenderManager,
      useValue: { impl: { register: () => ({ destroy: () => {} }), unregister: () => {} }, execute: () => {} },
    },
  ];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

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
    (globalThis as Record<string, unknown>)['Request'] = OrigRequest;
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
        const matched = sids.includes('s3') ? 1 : 0;
        return jsonResponse({ collection_id: 'c1', collection_name: 'Teamwork', scanned: sids.length, matched, created: matched ? [{ id: 'prop-1' }] : [], skipped: [], method: 'opencode' });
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
    expect(scanCalls.map((c) => c.body?.['source_ids'])).toEqual([['s3'], ['s4']]);
    expect(scanCalls.every((c) => c.url.includes('/api/collections/c1/scan-sources'))).toBe(true);
    expect(col.lastScanSummary()).toEqual({
      collectionId: 'c1',
      collectionName: 'Teamwork',
      matched: 1,
      scanned: 2,
      stopped: false,
    });

    // Supports stopping mid-scan and aborts cleanly on 404 (e.g. collection deleted concurrently)
    let mode: 'stop' | '404' = 'stop';
    let c2Calls = 0;
    let nfCalls = 0;
    let col2!: CollectionsComponent;
    const { injector: inj2 } = makePapersInjector(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      if (url.includes('/scan-sources') && method === 'POST') {
        if (mode === 'stop') {
          c2Calls += 1;
          expect(col2.scanningCollectionId()).toBe('c1');
          expect(col2.scanningCollectionName()).toBe('Teamwork');
          col2.stopCollectionScan();
          return jsonResponse({ collection_id: 'c1', collection_name: 'Teamwork', scanned: 1, matched: 1, created: [{ id: 'p1' }], skipped: [], method: 'opencode' });
        }
        nfCalls += 1;
        return jsonResponse({ detail: 'collection not found' }, 404);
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
    expect(c2Calls).toBe(1);
    expect(col2.lastScanSummary()?.stopped).toBe(true);
    expect(col2.scanningCollectionId()).toBe('');

    // 404 aborts immediately without scanning remaining sources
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

    // 3. HighlightsPane -> Critique creates a critique quote without creating a knowledge item
    const itemsBefore = requests.filter((r) => r.url.includes('/api/knowledge/items') && r.method === 'POST').length;
    const hl = runInInjectionContext(injector, () => new HighlightsPaneComponent());
    hl.claimKind.set('critique');
    hl.claimStatement = 'Sample size is too small.';
    await hl.submitClaimFromAnnotation({ id: 'ann-1', source_id: 's1', text: 'Only 12 subjects.', page: 1 });
    const critQuote = requests.filter((r) => r.url.includes('/api/quotes') && r.method === 'POST').at(-1);
    expect(critQuote?.body?.['label']).toBe('critique');
    expect(critQuote?.body?.['note']).toBe('Sample size is too small.');
    expect(requests.filter((r) => r.url.includes('/api/knowledge/items') && r.method === 'POST').length).toBe(itemsBefore);
  });

  it('forwards quote query param on line, page, and quote-only jumps and clears it from URL (FF-5)', () => {
    const effects = new Set<{ run(): void }>();
    const effectScheduler = {
      add: (e: { run(): void }) => effects.add(e),
      schedule: (e: { run(): void }) => effects.add(e),
      remove: (e: { run(): void }) => effects.delete(e),
      flush: () => {
        for (const e of [...effects]) e.run();
      },
    };
    globalThis.fetch = vi.fn(async () => jsonResponse([])) as unknown as typeof fetch;
    const paramMap$ = new BehaviorSubject(convertToParamMap({ slug: 'smith-2024' }));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({ page: '3', quote: 'Exact finding.' }));
    const router = { navigate: vi.fn(() => Promise.resolve(true)) };
    const route = { paramMap: paramMap$.asObservable(), queryParamMap: queryParamMap$.asObservable() };
    const injector = Injector.create({
      providers: [
        { provide: DestroyRef, useValue: destroyRef },
        { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
        { provide: ɵEffectScheduler, useValue: effectScheduler },
        { provide: ɵAfterRenderManager, useValue: { impl: { register: () => ({ destroy: () => {} }) }, execute: () => {} } },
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

  it('cancels in-flight runBulkSuggestCollections loop and suppresses post-destroy toasts on destroy (FF-10)', async () => {
    const requestedIds: string[] = [];
    let releaseFirst: ((res: Response) => void) | null = null;
    const { injector } = makePapersInjector(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      if (url.includes('/suggest-collections-batch')) {
        const body = req ? (await req.clone().json()) as { source_ids: string[] } : JSON.parse(String(init?.body ?? '{}'));
        requestedIds.push(...body.source_ids);
        if (requestedIds.length === 1) {
          return new Promise<Response>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return jsonResponse({ created: [] });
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
    expect(requestedIds).toEqual(['s1']);

    // Destroy component injector while first item is in flight
    (injector as unknown as { destroy(): void }).destroy();
    releaseFirst?.(jsonResponse({ created: [] }));
    await runPromise;

    expect(requestedIds).toEqual(['s1']);
    expect(toastSpy).not.toHaveBeenCalled();
  });
});

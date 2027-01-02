import '@angular/compiler';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PapersComponent } from '../features/papers/papers.component';
import { ChatPanelComponent } from '../shared/chat-panel.component';
import { SourceViewerComponent } from '../shared/source-viewer.component';
import { AnnotationsService } from './annotations.service';
import { ApiService } from './api.service';
import { computeChatContextUsage, formatLibrarySummary } from './chat-panel-helpers';
import { CheckService } from './check.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { GlobalSearchService } from './global-search.service';
import { localDehyphenatedSearch, mapAnnotationsByLine } from './source-viewer-helpers';
import {
  FakeDestroyRef,
  baseAngularProviders,
  createTestEffectScheduler,
  installRelativeRequest,
  jsonResponse,
  restoreRequest,
} from './test-harness';
import { ToastService } from './toast.service';
import { WorkspaceStateService } from './workspace-state.service';

describe('Refactored UI seams and bug-fix regressions', () => {
  const origFetch = globalThis.fetch;
  const origES = globalThis.EventSource;
  let destroyRef: FakeDestroyRef;

  beforeEach(() => {
    destroyRef = new FakeDestroyRef();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
  });

  afterEach(() => {
    destroyRef.destroy();
    restoreRequest();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('source-viewer-helpers: localDehyphenatedSearch joins hyphenated line breaks and mapAnnotationsByLine respects page isolation', () => {
    const lines = [
      { lineNo: 1, pageNo: 1, text: 'The exper-', speaker: '', pageBreakBefore: false, figureCaption: false, vlmDescription: false },
      { lineNo: 2, pageNo: 1, text: 'iment succeeded clearly.', speaker: '', pageBreakBefore: false, figureCaption: false, vlmDescription: false },
      { lineNo: 3, pageNo: 2, text: 'Another line on page two.', speaker: '', pageBreakBefore: true, figureCaption: false, vlmDescription: false },
    ];
    const hits = localDehyphenatedSearch(lines, 'experiment succeeded');
    expect(hits).toHaveLength(1);
    expect(hits[0].line).toBe(1);
    expect(hits[0].page).toBe(1);

    const anns = [
      { id: 'a1', page: 1, section: 'l.1-2', text: 'experiment', rects: [] },
      { id: 'a2', page: 2, section: 'l.1-2', text: 'Another line on page two', rects: [] },
    ];
    const byLine = mapAnnotationsByLine(lines, [], anns);
    expect(byLine.get(1)?.map((a) => a['id'])).toEqual(['a1']);
    expect(byLine.get(3)?.map((a) => a['id'])).toEqual(['a2']);
  });

  it('chat-panel-helpers: computeChatContextUsage and formatLibrarySummary handle live, saved, legacy, and compacted states', () => {
    const legacy = computeChatContextUsage({
      chat: { id: 'c1' },
      messages: [{ role: 'user', content: 'a'.repeat(400) }],
      liveUsage: null,
      effectiveModelId: 'm1',
      modelContextLimit: 1000,
      modelsCount: 1,
    });
    expect(legacy?.tokens).toBe(100);
    expect(legacy?.estimated).toBe(true);
    expect(legacy?.level).toBe('ok');

    const danger = computeChatContextUsage({
      chat: { id: 'c1', context_usage: { tokens: 920, limit: 1000, model: 'm1' } },
      messages: [],
      liveUsage: null,
      effectiveModelId: 'm1',
      modelContextLimit: 1000,
      modelsCount: 1,
    });
    expect(danger?.pct).toBe(92);
    expect(danger?.level).toBe('danger');

    const compacted = computeChatContextUsage({
      chat: { id: 'c1', context_usage: { tokens: 0, compacted: true, compacted_at: '2026-01-01T00:00:00Z' } },
      messages: [{ role: 'user', content: 'a'.repeat(400) }],
      liveUsage: null,
      effectiveModelId: 'm1',
      modelContextLimit: 1000,
      modelsCount: 1,
    });
    expect(compacted?.tokens).toBe(0);

    expect(
      formatLibrarySummary({
        searchLibrary: true,
        collections: ['col-1'],
        sources: ['src-1', 'src-2'],
        collectionOptions: [{ id: 'col-1', name: 'Methods', path: 'Methods' }],
        sourceOptions: [],
      }),
    ).toBe('Library: Methods · 2 sources');
  });

  it('ChatPanelComponent.reconcileChatFromServer does not schedule poll timers after ngOnDestroy', async () => {
    vi.useFakeTimers();
    let resolveChats!: (r: Response) => void;
    globalThis.fetch = vi.fn(
      () => new Promise<Response>((resolve) => { resolveChats = resolve; }),
    ) as unknown as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        EventsService,
        ToastService,
        WorkspaceStateService,
        { provide: CiteModalService, useValue: { openTarget: vi.fn(), openViz: vi.fn() } },
      ],
    });
    const panel = runInInjectionContext(injector, () => new ChatPanelComponent());
    Object.defineProperty(panel, 'chat', { value: signal<Record<string, unknown> | null>({ id: 'c1', kind: 'synth', messages: [] }) });

    const p = (panel as unknown as { reconcileChatFromServer: (id: string) => Promise<void> }).reconcileChatFromServer('c1');
    panel.ngOnDestroy();
    resolveChats(jsonResponse([{ id: 'c1', kind: 'synth', running: true, messages: [] }]));
    await p;

    expect((panel as unknown as { reconcilePollTimer: unknown }).reconcilePollTimer).toBeNull();
  });

  it('SourceViewerComponent guards post-destroy loadSourceContent and source-switch recolorAnnotation', async () => {
    let resolveText!: (r: Response) => void;
    let resolvePatch!: (r: Response) => void;
    const textCalls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      if (req.method === 'GET' && path.endsWith('/text')) {
        textCalls.push(path);
        return new Promise<Response>((resolve) => { resolveText = resolve; });
      }
      if (req.method === 'PATCH') {
        return new Promise<Response>((resolve) => { resolvePatch = resolve; });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        AnnotationsService,
        EventsService,
        GlobalSearchService,
        WorkspaceStateService,
        ToastService,
      ],
    });
    const viewer = runInInjectionContext(injector, () => new SourceViewerComponent());
    const srcSig = signal<Record<string, unknown> | null>({ id: 's1', pages: 1, title: 'Paper 1' });
    Object.defineProperty(viewer, 'source', { value: srcSig });
    (viewer as unknown as { loadedSourceId: string }).loadedSourceId = 's1';

    const loadP = viewer.loadSourceContent('s1');
    viewer.ngOnDestroy();
    resolveText(jsonResponse({ raw_md: 'should not apply', blocks: [], annotations: [] }));
    await loadP;
    expect(viewer.rawText()).toBe('');

    // Re-instantiate fresh viewer to test source-switch guard on recolorAnnotation
    const viewer2 = runInInjectionContext(injector, () => new SourceViewerComponent());
    const srcSig2 = signal<Record<string, unknown> | null>({ id: 's1', pages: 1, title: 'Paper 1' });
    Object.defineProperty(viewer2, 'source', { value: srcSig2 });
    textCalls.length = 0;
    const recolorP = viewer2.recolorAnnotation('ann-1', 'green');
    await new Promise((r) => setTimeout(r, 0));
    srcSig2.set({ id: 's2', pages: 1, title: 'Paper 2' });
    resolvePatch(jsonResponse({ id: 'ann-1', color: 'green' }));
    await recolorP;
    expect(textCalls).toEqual([]);
  });

  it('PapersStore avoids double refreshReaderPanels on reader-table SSE and clears inline editors on source switch + catches network errors', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    let failAll = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (failAll) throw new TypeError('NetworkError');
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      if (path === '/api/sources/s1' || path === '/api/sources/s2') {
        return jsonResponse({ id: path.slice(-2), slug: path.slice(-2), title: path.slice(-2), pages: 1 });
      }
      if (path.endsWith('/codes')) return jsonResponse({ assignments: [] });
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    const paramMap$ = new BehaviorSubject(convertToParamMap({ slug: 's1' }));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        ApiService,
        ToastService,
        EventsService,
        WorkspaceStateService,
        CiteModalService,
        CheckService,
        { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)) } },
        { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: queryParamMap$.asObservable() } },
      ],
    });
    const comp = runInInjectionContext(injector, () => new PapersComponent());
    const toast = injector.get(ToastService);

    // 1. Source switch clears stale addingQuoteForClaimId, rejectingCoverage, metaError, deletePlanError, readerPanelError
    comp.store.openAddQuoteToClaim('item-1');
    comp.store.rejectingCoverage.set('rq-1');
    comp.store.metaError.set('old error');
    comp.store.deletePlanError.set('old plan error');
    comp.store.readerPanelError.set('old panel error');
    comp.loadedSourceId = 's2';
    await comp.store.loadReaderSource({ id: 's2', slug: 's2', title: 'S2', pages: 1 });
    expect(comp.store.addingQuoteForClaimId()).toBe('');
    expect(comp.store.rejectingCoverage()).toBe('');
    expect(comp.store.metaError()).toBe('');
    expect(comp.store.deletePlanError()).toBe('');
    expect(comp.store.readerPanelError()).toBe('');

    // 2. Reader-table SSE update refreshes panels only once (loadLibrary suppresses duplicate refreshReaderPanels)
    const refreshSpy = vi.spyOn(comp, 'refreshReaderPanels').mockResolvedValue(undefined);
    const loadLibSpy = vi.spyOn(comp, 'loadLibrary');
    comp.loadedSourceId = 's2';
    comp.sources.set([{ id: 's2', slug: 's2', title: 'S2', pages: 1 }]);
    comp.selectedDetail.set({ id: 's2', slug: 's2', title: 'S2', pages: 1 });
    paramMap$.next(convertToParamMap({ slug: 's2' }));
    comp.inboxLoadedOnce = true;
    flushEffects();
    refreshSpy.mockClear();
    loadLibSpy.mockClear();

    const events = injector.get(EventsService);
    (events as unknown as { revision: { update: (fn: (n: number) => number) => void } }).revision.update((n) => n + 1);
    vi.spyOn(events, 'tablesSince').mockReturnValue(['items']);
    flushEffects();
    await new Promise((r) => setTimeout(r, 0));
    expect(loadLibSpy).toHaveBeenCalledWith(false);
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // 3. Network rejections in createCollection / saveMetadata / runFullTextSearch are caught cleanly with error toasts
    failAll = true;
    toast.toasts.set([]);
    comp.newColName = 'MyCol';
    await expect(comp.createCollection()).resolves.toBeUndefined();
    expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);

    toast.toasts.set([]);
    comp.metaTitle = 'Valid Title';
    comp.metaYear = '2024';
    comp.metaPageOffsetActive = false;
    await expect(comp.saveMetadata({ id: 's2', slug: 's2', pages: 1 })).resolves.toBeUndefined();
    expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);

    toast.toasts.set([]);
    comp.store.searchQuery.set('query');
    await expect(comp.store.runFullTextSearch()).resolves.toBeUndefined();
    expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);
  });
});

import '@angular/compiler';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { Router } from '@angular/router';
import { describe, expect, it, vi } from 'vitest';
import { ApiService } from './api.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { GlobalSearchService, formatSearchModeLabel, formatSearchScoreTitle, formatSearchToggleLabel } from './global-search.service';
import { baseAngularProviders, createTestEffectScheduler } from './test-harness';
import { ToastService } from './toast.service';
import { WorkspaceStateService } from './workspace-state.service';
import {
  GlobalSearchModalComponent,
  buildHitSnippet,
  highlightSearchTerms,
  resolveSearchContextDefault,
  searchHitCategory,
  searchHitTypeLabel,
  truncateContextParagraph,
} from '../shared/global-search-modal.component';

describe('GlobalSearchService & modal helpers', () => {
  it('tracks active source viewers idempotently for Ctrl+F scoping', () => {
    const svc = new GlobalSearchService();
    expect(svc.hasActiveViewer()).toBe(false);
    expect(svc.isOpen()).toBe(false);

    const releaseA = svc.registerViewer();
    const releaseB = svc.registerViewer();
    expect(svc.hasActiveViewer()).toBe(true);

    releaseA();
    releaseA(); // idempotent
    expect(svc.hasActiveViewer()).toBe(true);

    releaseB();
    expect(svc.hasActiveViewer()).toBe(false);

    svc.open();
    expect(svc.isOpen()).toBe(true);
    expect(svc.focusTick()).toBe(1);
    svc.toggle();
    expect(svc.isOpen()).toBe(false);
  });

  it('persists workspace and in-document embeddings toggles independently', () => {
    const store = new Map<string, string>();
    const prevStorage = (globalThis as Record<string, unknown>)['localStorage'];
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
      },
    });
    try {
      const svc1 = new GlobalSearchService();
      expect(svc1.workspaceEmbeddings()).toBe(true);
      expect(svc1.docEmbeddings()).toBe(false);

      svc1.setWorkspaceEmbeddings(false);
      svc1.setDocEmbeddings(true);
      expect(svc1.workspaceEmbeddings()).toBe(false);
      expect(svc1.docEmbeddings()).toBe(true);

      const svc2 = new GlobalSearchService();
      expect(svc2.workspaceEmbeddings()).toBe(false);
      expect(svc2.docEmbeddings()).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
    }
  });

  it('labels search toggles and active modes clearly as Hybrid, Embeddings only, or Keyword only', () => {
    expect(formatSearchToggleLabel(null)).toBe('Hybrid (keyword + embeddings)');
    expect(formatSearchToggleLabel({ search_semantic_weight: 0.5 })).toBe('Hybrid (keyword + embeddings)');
    expect(formatSearchToggleLabel({ search_semantic_weight: 1 })).toBe('Embeddings only');
    expect(formatSearchToggleLabel({ search_semantic_weight: 0.5 }, true)).toBe('Hybrid (+ embeddings)');
    expect(formatSearchToggleLabel({ search_semantic_weight: 1 }, true)).toBe('Embeddings only');

    expect(formatSearchModeLabel('hybrid')).toBe('Hybrid (keyword + embeddings)');
    expect(formatSearchModeLabel('semantic')).toBe('Embeddings only');
    expect(formatSearchModeLabel('lexical')).toBe('Keyword only');
    expect(formatSearchModeLabel('')).toBe('');

    expect(formatSearchScoreTitle(0.842, 'semantic', 0.842)).toBe('Cosine similarity: 0.842');
    expect(formatSearchScoreTitle(0.91, 'hybrid', 0.765)).toBe('Hybrid relevance: 0.910 (cosine 0.765)');
    expect(formatSearchScoreTitle(0.5, 'hybrid', undefined)).toBe('Hybrid relevance: 0.500');
    expect(formatSearchScoreTitle(0.5, 'hybrid', '')).toBe('Hybrid relevance: 0.500');
    expect(formatSearchScoreTitle(4.123, 'lexical')).toBe('Keyword BM25 score: 4.123');
    expect(formatSearchScoreTitle(undefined, 'semantic')).toBe('');
    expect(formatSearchScoreTitle(null, 'semantic')).toBe('');
    expect(formatSearchScoreTitle('', 'semantic')).toBe('');
  });

  it('defaults surrounding-paragraph search context to true unless disabled in settings', () => {
    expect(resolveSearchContextDefault(null)).toBe(true);
    expect(resolveSearchContextDefault({})).toBe(true);
    expect(resolveSearchContextDefault({ search_context_paragraphs: true })).toBe(true);
    expect(resolveSearchContextDefault({ search_context_paragraphs: false })).toBe(false);
  });

  it('categorizes and labels search hits clearly', () => {
    expect(searchHitCategory({ unit_type: 'source', unit_kind: 'paper' })).toBe('source');
    expect(searchHitCategory({ unit_type: 'source', unit_kind: 'transcript' })).toBe('source');
    expect(searchHitCategory({ unit_type: 'chunk', unit_kind: 'paragraph' })).toBe('chunk');
    expect(searchHitCategory({ unit_type: 'item', unit_kind: 'finding' })).toBe('item');
    expect(searchHitCategory({ unit_type: 'note', unit_kind: 'note' })).toBe('note');
    expect(searchHitCategory({ unit_type: 'figure', unit_kind: 'table' })).toBe('figure');

    expect(searchHitTypeLabel({ unit_type: 'source', unit_kind: 'paper' })).toBe('Paper');
    expect(searchHitTypeLabel({ unit_type: 'source', unit_kind: 'transcript' })).toBe('Transcript');
    expect(searchHitTypeLabel({ unit_type: 'chunk', unit_kind: 'paragraph' })).toBe('Passage');
    expect(searchHitTypeLabel({ unit_type: 'chunk', unit_kind: 'line' })).toBe('Transcript');
    expect(searchHitTypeLabel({ unit_type: 'item', unit_kind: 'finding' })).toBe('Claim · finding');
    expect(searchHitTypeLabel({ unit_type: 'figure', unit_kind: 'table' })).toBe('Table');
  });

  it('highlights matched query terms safely without HTML injection and truncates long context & bodies', () => {
    const segs = highlightSearchTerms('Sleep consolidates memory in <script> tests.', 'sleep memory');
    expect(segs.filter((s) => s.match).map((s) => s.text.toLowerCase())).toEqual(['sleep', 'memory']);
    expect(segs.map((s) => s.text).join('')).toBe('Sleep consolidates memory in <script> tests.');

    expect(highlightSearchTerms('Plain text', '')).toEqual([{ text: 'Plain text', match: false }]);

    const longText = 'word '.repeat(80);
    const short = truncateContextParagraph(longText, 50);
    expect(short.length).toBeLessThanOrEqual(50);
    expect(short.endsWith('…')).toBe(true);

    const longNote = `${'intro '.repeat(80)}needlephrase appears deep inside the note ${'tail '.repeat(80)}`;
    const snippet = buildHitSnippet(longNote, 'needlephrase', 180);
    expect(snippet.length).toBeLessThanOrEqual(182);
    expect(snippet).toContain('needlephrase');
    expect(snippet.startsWith('…')).toBe(true);
  });

  it('opens paper-spanning global search only on Ctrl+Shift+F and leaves plain Ctrl+F for current page', () => {
    const searchSvc = new GlobalSearchService();
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(),
        { provide: GlobalSearchService, useValue: searchSvc },
        { provide: ApiService, useValue: { client: { GET: vi.fn() } } },
        { provide: WorkspaceStateService, useValue: { settings: () => null, settingsOpen: () => false, closeSettings: vi.fn(), openSettings: vi.fn() } },
        { provide: CiteModalService, useValue: { openItem: vi.fn(), openSource: vi.fn(), openTarget: vi.fn() } },
        { provide: EventsService, useValue: { revision: () => 0, tablesSince: () => [] } },
        { provide: ToastService, useValue: { show: vi.fn() } },
        { provide: Router, useValue: { navigate: vi.fn() } },
      ],
    });
    const modal = runInInjectionContext(injector, () => new GlobalSearchModalComponent());

    // Plain Ctrl+F while modal is closed must NOT prevent default or open global search
    const plainPrevent = vi.fn();
    modal.onGlobalKeydown({
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      key: 'f',
      isComposing: false,
      keyCode: 70,
      preventDefault: plainPrevent,
    } as unknown as KeyboardEvent);
    expect(plainPrevent).not.toHaveBeenCalled();
    expect(searchSvc.isOpen()).toBe(false);

    // Ctrl+Shift+F opens paper-spanning global search and prevents default
    const shiftPrevent = vi.fn();
    modal.onGlobalKeydown({
      ctrlKey: true,
      metaKey: false,
      shiftKey: true,
      altKey: false,
      key: 'F',
      isComposing: false,
      keyCode: 70,
      preventDefault: shiftPrevent,
    } as unknown as KeyboardEvent);
    expect(shiftPrevent).toHaveBeenCalledTimes(1);
    expect(searchSvc.isOpen()).toBe(true);
  });

  it('clears stale results on clearQuery and opens paper hits in Reader while closing CiteModal', async () => {
    const searchSvc = new GlobalSearchService();
    const citeClose = vi.fn();
    const routerNav = vi.fn().mockResolvedValue(true);
    const apiGet = vi.fn().mockImplementation((path: string) => {
      if (path === '/api/sources/{ref}') {
        return Promise.resolve({ data: { id: 'src-1', slug: 'vaswani-2017' } });
      }
      return Promise.resolve({ data: [] });
    });
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(),
        { provide: GlobalSearchService, useValue: searchSvc },
        { provide: ApiService, useValue: { client: { GET: apiGet } } },
        { provide: WorkspaceStateService, useValue: { settings: () => null, settingsOpen: () => false, closeSettings: vi.fn(), openSettings: vi.fn() } },
        { provide: CiteModalService, useValue: { openItem: vi.fn(), openSource: vi.fn(), openTarget: vi.fn(), close: citeClose } },
        { provide: EventsService, useValue: { revision: () => 0, tablesSince: () => [] } },
        { provide: ToastService, useValue: { show: vi.fn() } },
        { provide: Router, useValue: { navigate: routerNav } },
      ],
    });
    const modal = runInInjectionContext(injector, () => new GlobalSearchModalComponent());

    modal.hits.set([
      { unit_id: 'source:src-1', unit_type: 'source', unit_kind: 'paper', source_id: 'src-1', ref_id: 'src-1', text: 'Ashish Vaswani · 2017 · NeurIPS' },
    ]);
    modal.hasSearched.set(true);
    modal.lastQuery.set('Vaswani');
    expect(modal.categoryTabs().map((t) => t.label)).toEqual(['All', 'Papers']);

    modal.openHit(modal.hits()[0]);
    await Promise.resolve();
    expect(citeClose).toHaveBeenCalledTimes(1);
    expect(routerNav).toHaveBeenCalledWith(['/sources', 'vaswani-2017']);

    modal.clearQuery();
    expect(modal.query()).toBe('');
    expect(modal.hits()).toEqual([]);
    expect(modal.hasSearched()).toBe(false);
    expect(modal.lastQuery()).toBe('');
  });

  it('UI-SSE-1: refreshes cached lookup metadata on matching tables or SSE reconnect via tablesSince()', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    const revSig = signal(0);
    const revHistory: Array<{ rev: number; tables: string[] | null }> = [];
    const bumpRevision = (tables: string[] | null) => {
      const nextRev = revSig() + 1;
      revHistory.push({ rev: nextRev, tables: tables && tables.length > 0 ? [...tables] : null });
      revSig.set(nextRev);
    };
    const tablesSince = (prevRev: number): string[] | null => {
      if (revSig() <= prevRev) return [];
      const merged = new Set<string>();
      for (const entry of revHistory) {
        if (entry.rev <= prevRev) continue;
        if (entry.tables === null) return null;
        for (const t of entry.tables) merged.add(t);
      }
      return Array.from(merged);
    };
    const searchSvc = new GlobalSearchService();
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(undefined, { effectScheduler }),
        { provide: GlobalSearchService, useValue: searchSvc },
        { provide: ApiService, useValue: { client: { GET: vi.fn().mockResolvedValue({ data: [] }) } } },
        { provide: WorkspaceStateService, useValue: { settings: () => null, settingsOpen: () => false, closeSettings: vi.fn(), openSettings: vi.fn() } },
        { provide: CiteModalService, useValue: { openItem: vi.fn(), openSource: vi.fn(), openTarget: vi.fn() } },
        {
          provide: EventsService,
          useValue: {
            revision: revSig,
            tablesSince,
          },
        },
        { provide: ToastService, useValue: { show: vi.fn() } },
        { provide: Router, useValue: { navigate: vi.fn() } },
      ],
    });
    const modal = runInInjectionContext(injector, () => new GlobalSearchModalComponent());
    const internals = modal as unknown as { metaLoaded: boolean; loadLookupMeta: () => Promise<void> };
    internals.metaLoaded = true;
    const loadSpy = vi.spyOn(internals, 'loadLookupMeta').mockResolvedValue();
    flushEffects();
    loadSpy.mockClear();

    // Unrelated table mutation does not trigger metadata reload
    bumpRevision(['chats']);
    flushEffects();
    expect(loadSpy).not.toHaveBeenCalled();

    // Matching table mutation reloads metadata
    bumpRevision(['sources']);
    flushEffects();
    expect(loadSpy).toHaveBeenCalledTimes(1);

    // SSE reconnect records a wildcard revision (tablesSince() === null) and reloads metadata
    bumpRevision(null);
    flushEffects();
    expect(loadSpy).toHaveBeenCalledTimes(2);
  });
});

import '@angular/compiler';
import { ElementRef, Injector, runInInjectionContext, signal } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, Subject, of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppComponent } from '../app.component';
import { gradingNotesMatcher, routes } from '../app.routes';
import { CodingComponent } from '../features/coding/coding.component';
import { CollectionsComponent } from '../features/collections/collections.component';
import { DeskComponent } from '../features/desk/desk.component';
import { GradingComponent } from '../features/grading/grading.component';
import { PapersComponent } from '../features/papers/papers.component';
import { ReviewSynthesizeComponent } from '../features/reviews/review-synthesize.component';
import { ReviewsStore } from '../features/reviews/reviews.store';
import { NotePaneComponent } from '../features/synth/note-pane.component';
import { ChatVizCardComponent, type ChatVizEvent } from '../shared/chat-viz-card.component';
import { EvidenceMapComponent } from '../shared/evidence-map.component';
import { ApiService } from './api.service';
import { CheckService } from './check.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { GlobalSearchService } from './global-search.service';
import { buildNoteTreeRows } from './note-tree';
import {
  FakeDestroyRef,
  baseAngularProviders,
  createTestEffectScheduler,
  installRelativeRequest,
  jsonResponse,
  restoreRequest,
} from './test-harness';
import { ThemeService } from './theme.service';
import { ToastService } from './toast.service';
import { UnsavedNotesService } from './unsaved-notes.service';
import { chartScene, toPanels } from './viz-model';
import { WorkspaceStateService } from './workspace-state.service';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static readonly CLOSED = 2;
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  closed = false;

  constructor(public readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  emit(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

describe('Adversarial UI Fixes', () => {
  const origES = globalThis.EventSource;
  const origDoc = globalThis.document;
  const origFetch = globalThis.fetch;
  let destroyRef: FakeDestroyRef;

  beforeEach(() => {
    destroyRef = new FakeDestroyRef();
    FakeEventSource.instances = [];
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
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    (globalThis as Record<string, unknown>)['document'] = origDoc;
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('viz-model ticks() terminates on large-magnitude/small-span forest data and guards non-finite y_domain', () => {
    const panels = toPanels({
      kind: 'chart',
      chart_type: 'forest',
      series: [
        {
          name: 'S',
          points: [
            { id: 'p1', label: 'A', x: 'A', y: 999999999999.9998 },
            { id: 'p2', label: 'B', x: 'B', y: 1000000000000.0 },
          ],
        },
      ],
    });
    const scene = chartScene(panels[0].chart!);
    expect(scene.xTicks.length).toBeGreaterThan(0);
    expect(scene.xTicks.length).toBeLessThanOrEqual(32);
    expect(scene.marks.every((m) => Number.isFinite(m.x) && Number.isFinite(m.y))).toBe(true);

    const badDomPanels = toPanels({
      kind: 'chart',
      chart_type: 'bar',
      y_domain: ['bad', 'val'],
      series: [{ name: 'S', points: [{ id: 'p1', label: 'A', x: 'A', y: 5 }] }],
    });
    expect(badDomPanels[0].chart!.yDomain).toBeUndefined();
    const xy = chartScene(badDomPanels[0].chart!);
    expect(xy.marks.every((m) => Number.isFinite(m.x) && Number.isFinite(m.y) && Number.isFinite(m.h))).toBe(true);

    // Extreme float64 single point (>= 2^53) and near-MAX_VALUE bar must produce finite marks and non-empty ticks
    const hugeForest = chartScene(
      toPanels({
        kind: 'chart',
        chart_type: 'forest',
        series: [{ name: 'S', points: [{ id: 'p1', label: 'A', x: 'A', y: 1e17 }] }],
      })[0].chart!,
    );
    expect(hugeForest.marks.every((m) => Number.isFinite(m.x) && Number.isFinite(m.y))).toBe(true);
    expect(hugeForest.xTicks.length).toBeGreaterThan(0);

    const maxBar = chartScene(
      toPanels({
        kind: 'chart',
        chart_type: 'bar',
        series: [{ name: 'S', points: [{ id: 'p1', label: 'A', x: 'A', y: 1.7e308 }] }],
      })[0].chart!,
    );
    expect(maxBar.marks.every((m) => Number.isFinite(m.x) && Number.isFinite(m.y) && Number.isFinite(m.h))).toBe(true);
    expect(maxBar.yTicks.length).toBeGreaterThan(0);
  });

  it('EventsService.tablesSince merges batched SSE changes and returns null on resync/reconnect', () => {
    (globalThis as Record<string, unknown>)['EventSource'] = FakeEventSource;
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: ApiService, useClass: ApiService, deps: [] },
        { provide: EventsService, useClass: EventsService, deps: [] },
      ],
    });
    const events = injector.get(EventsService);
    const es = FakeEventSource.instances[0];
    es.onopen?.();
    const rev0 = events.revision();

    es.emit({ t: 'change', tables: ['notes'] });
    es.emit({ t: 'change', tables: ['chats'] });
    const merged = events.tablesSince(rev0);
    expect(merged).toEqual(expect.arrayContaining(['notes', 'chats']));

    const rev1 = events.revision();
    es.emit({ t: 'resync' });
    es.emit({ t: 'change', tables: ['chats'] });
    expect(events.tablesSince(rev1)).toBeNull();
  });

  it('buildNoteTreeRows preserves multi-node cyclic folders, respects collapsedIds and hideEmptyFolders', () => {
    const folders = [
      { id: 'fb', name: 'Folder B', parent_id: 'fa', path: 'Folder B', depth: 0, child_count: 1, direct_count: 1, total_count: 1 },
      { id: 'fa', name: 'Folder A', parent_id: 'fb', path: 'Folder A', depth: 0, child_count: 1, direct_count: 0, total_count: 1 },
    ];
    const notes = [{ id: 'n2', slug: 'n2', title: 'Note in B', folder_id: 'fb' }];

    const expanded = buildNoteTreeRows(folders, notes, { collapsedIds: new Set<string>(), hideEmptyFolders: true, filter: '' });
    expect(expanded.map((r) => `${r.key}@${r.depth}`)).toEqual(['folder:fa@0', 'folder:fb@1', 'note:n2@2']);
    expect(expanded[0].kind === 'folder' && expanded[0].visibleNoteCount).toBe(1);

    // Collapsing canonical root 'fa' hides child 'fb' instead of popping it out to depth 0
    const collapsed = buildNoteTreeRows(folders, notes, { collapsedIds: new Set<string>(['fa']), hideEmptyFolders: true, filter: '' });
    expect(collapsed.map((r) => `${r.key}@${r.depth}`)).toEqual(['folder:fa@0']);

    // When only 'fa' has a note and 'fb' is empty, hideEmptyFolders hides empty child 'fb'
    const onlyA = buildNoteTreeRows(
      folders,
      [{ id: 'n1', slug: 'n1', title: 'Note in A', folder_id: 'fa' }],
      { collapsedIds: new Set<string>(), hideEmptyFolders: true, filter: '' },
    );
    expect(onlyA.map((r) => `${r.key}@${r.depth}`)).toEqual(['folder:fa@0', 'note:n1@1']);
  });

  it('grading routes all register canDeactivate guards', () => {
    const gradingRoutes = routes.filter((r) => r.path?.startsWith('grading') || r.matcher === gradingNotesMatcher);
    expect(gradingRoutes.length).toBe(4);
    for (const r of gradingRoutes) {
      expect(r.canDeactivate?.length).toBeGreaterThan(0);
    }
  });

  it('NotePaneComponent allows server revert/undo after save and preserves queued edits on note switch', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    const savedBodies: Record<string, string[]> = {};
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (url.endsWith('/linked-sources')) return jsonResponse([]);
      if (url.endsWith('/links')) return jsonResponse({ outgoing: [], backlinks: [] });
      if (req.method === 'PUT') {
        const slug = url.split('/').pop()!;
        const body = (await req.json()) as Record<string, unknown>;
        (savedBodies[slug] ??= []).push(String(body['body_md']));
        if (slug === 'note-a') await gateA;
        return jsonResponse({ id: slug, slug, title: body['title'], body_md: body['body_md'], body_hash: `h-${body['body_md']}` });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    try {
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef, { effectScheduler }),
          { provide: ApiService, useClass: ApiService, deps: [] },
          { provide: EventsService, useClass: EventsService, deps: [] },
          { provide: ToastService, useClass: ToastService, deps: [] },
          { provide: UnsavedNotesService, useClass: UnsavedNotesService, deps: [] },
          { provide: GlobalSearchService, useClass: GlobalSearchService, deps: [] },
          { provide: CiteModalService, useValue: { openItem: vi.fn(), openTarget: vi.fn(), openSource: vi.fn(), openNote: vi.fn() } },
          { provide: WorkspaceStateService, useValue: { online: () => true, defaultModel: () => '' } },
          { provide: ElementRef, useValue: new ElementRef({ querySelector: () => null }) },
        ],
      });

      const pane = runInInjectionContext(injector, () => new NotePaneComponent());
      const slugSig = signal('note-a');
      const notesSig = signal<Record<string, unknown>[]>([
        { id: 'a', slug: 'note-a', title: 'A', body_md: 'v1', body_hash: 'h-v1' },
        { id: 'b', slug: 'note-b', title: 'B', body_md: 'B orig', body_hash: 'h-b0' },
        { id: 'c', slug: 'note-c', title: 'C', body_md: 'C orig', body_hash: 'h-c0' },
      ]);
      Object.defineProperty(pane, 'noteSlug', { value: slugSig });
      Object.defineProperty(pane, 'notes', { value: notesSig });

      // 1. Load note-a (v1), edit to v2, switch to note-b -> note-a PUT in flight
      flushEffects();
      expect(pane.editBody()).toBe('v1');
      pane.onBodyChange('v2');
      slugSig.set('note-b');
      flushEffects();

      // Edit note-b while note-a is still in flight -> switch to note-c -> switch back to note-b
      pane.onBodyChange('B IMPORTANT EDITS');
      slugSig.set('note-c');
      flushEffects();
      slugSig.set('note-b');
      flushEffects();
      // Queued edits MUST be preserved, not overwritten with stale 'B orig'
      expect(pane.editBody()).toBe('B IMPORTANT EDITS');
      expect(pane.dirty()).toBe(true);

      // Finish saves
      releaseA();
      await new Promise((r) => setTimeout(r, 30));
      expect(savedBodies['note-b']).toContain('B IMPORTANT EDITS');

      // 2. Server revert/Undo back to v1 on note-a MUST update editor and loadedBodyHash
      slugSig.set('note-a');
      notesSig.set([
        { id: 'a', slug: 'note-a', title: 'A', body_md: 'v2', body_hash: 'h-v2' },
        { id: 'b', slug: 'note-b', title: 'B', body_md: 'B IMPORTANT EDITS', body_hash: 'h-B IMPORTANT EDITS' },
        { id: 'c', slug: 'note-c', title: 'C', body_md: 'C orig', body_hash: 'h-c0' },
      ]);
      flushEffects();
      expect(pane.editBody()).toBe('v2');

      // Now server reverts note-a to v1 (new object snapshot)
      notesSig.set([
        { id: 'a', slug: 'note-a', title: 'A', body_md: 'v1', body_hash: 'h-v1' },
        { id: 'b', slug: 'note-b', title: 'B', body_md: 'B IMPORTANT EDITS', body_hash: 'h-B IMPORTANT EDITS' },
        { id: 'c', slug: 'note-c', title: 'C', body_md: 'C orig', body_hash: 'h-c0' },
      ]);
      flushEffects();
      expect(pane.editBody()).toBe('v1');
    } finally {
      restoreRequest();
    }
  });

  it('Bug 1: components use tablesSince() instead of lastTables() so coalesced SSE frames are never dropped', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');

    // Static check: no component/store outside events.service.ts may read lastTables()
    const appDir = fileURLToPath(new URL('..', import.meta.url));
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (!name.endsWith('.ts') || name.endsWith('.spec.ts') || name === 'events.service.ts') continue;
        if (readFileSync(full, 'utf-8').includes('lastTables(')) {
          offenders.push(full.slice(appDir.length));
        }
      }
    };
    walk(appDir);
    expect(offenders).toEqual([]);

    // Behavioral check: coalesced ['proposals'] + ['chats'], ['collections'] + ['chats'],
    // ['items'] + ['chats'], ['visualizations'] + ['chats'] in one frame must all trigger reloads
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = FakeEventSource;
    const requestedPaths: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      requestedPaths.push(path);
      if (path.startsWith('/api/knowledge/map')) return jsonResponse({ nodes: [], edges: [], lost: [] });
      if (path.startsWith('/api/synthesis/viz/')) return jsonResponse({ slug: 'v1', title: 'Viz', spec: { kind: 'chart', series: [] } });
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    try {
      const paramMap$ = new BehaviorSubject(convertToParamMap({}));
      const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef, { effectScheduler }),
          { provide: ApiService, useClass: ApiService, deps: [] },
          { provide: EventsService, useClass: EventsService, deps: [] },
          { provide: ToastService, useClass: ToastService, deps: [] },
          { provide: CheckService, useValue: {} },
          { provide: CiteModalService, useValue: { openItem: vi.fn(), openSource: vi.fn(), openTarget: vi.fn() } },
          { provide: WorkspaceStateService, useValue: { online: () => true, settings: () => ({}), summary: () => ({}) } },
          { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)), url: '/desk', events: new Subject() } },
          { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: queryParamMap$.asObservable() } },
        ],
      });
      const events = injector.get(EventsService);
      const es = FakeEventSource.instances[0];
      es.onopen?.();

      const desk = runInInjectionContext(injector, () => new DeskComponent());
      const cols = runInInjectionContext(injector, () => new CollectionsComponent());
      const map = runInInjectionContext(injector, () => new EvidenceMapComponent());
      Object.defineProperty(map, 'root', { value: signal('rq-1') });
      const vizCard = runInInjectionContext(injector, () => new ChatVizCardComponent());
      Object.defineProperty(vizCard, 'event', {
        value: signal<ChatVizEvent>({ action: 'created', slug: 'v1', title: 'Viz' }),
      });

      expect(desk).toBeTruthy();
      expect(cols).toBeTruthy();
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));
      requestedPaths.length = 0;

      // Two SSE frames arrive before Angular runs effects: domain table first, trailing ['chats'] second
      es.emit({ t: 'change', tables: ['proposals'] });
      es.emit({ t: 'change', tables: ['collections'] });
      es.emit({ t: 'change', tables: ['items'] });
      es.emit({ t: 'change', tables: ['visualizations'] });
      es.emit({ t: 'change', tables: ['chats'] });
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));

      expect(requestedPaths).toContain('/api/proposals');
      expect(requestedPaths).toContain('/api/collections');
      expect(requestedPaths.some((p) => p.startsWith('/api/knowledge/map'))).toBe(true);
      expect(requestedPaths).toContain('/api/synthesis/viz/v1');
    } finally {
      restoreRequest();
    }
  });

  it('Bug 2: PapersComponent.saveMetadata validates page_offset client-side and runs PATCH /meta before POST /rename', async () => {
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    const calls: string[] = [];
    let failMeta = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      calls.push(`${req.method.toUpperCase()} ${path}`);
      if (req.method === 'PATCH' && path === '/api/sources/s1/meta') {
        if (failMeta) return jsonResponse({ detail: 'metadata rejected' }, 400);
        return jsonResponse({ id: 's1', slug: 'old-slug', title: 'Updated' });
      }
      if (req.method === 'POST' && path === '/api/sources/s1/rename') {
        return jsonResponse({ id: 's1', slug: 'new-slug', title: 'Updated' });
      }
      if (path === '/api/sources/s1') {
        return jsonResponse({ id: 's1', slug: 'new-slug', title: 'Updated' });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    try {
      const paramMap$ = new BehaviorSubject(convertToParamMap({ slug: 'old-slug' }));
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
      const comp = runInInjectionContext(injector, () => new PapersComponent());
      const sel = { id: 's1', slug: 'old-slug', title: 'Old', year: 2024, pages: 10, page_offset: null };
      comp.sources.set([sel]);
      comp.selectedDetail.set(sel);

      // A. Out-of-bounds page_offset (> 100000) must fail client-side with ZERO requests
      comp.metaTitle = 'Updated';
      comp.metaYear = '2024';
      comp.metaSlug = 'new-slug';
      comp.metaPageOffsetActive = true;
      comp.metaPdfAnchor = 1;
      comp.metaRefAnchor = 200000;
      calls.length = 0;
      await comp.saveMetadata(sel);
      expect(comp.metaError()).toMatch(/-10000.*100000/);
      expect(calls).toEqual([]);

      // B. Valid form where PATCH /meta fails must NOT call POST /rename or leave orphaned slug
      comp.metaPageOffsetActive = false;
      failMeta = true;
      calls.length = 0;
      await comp.saveMetadata(sel);
      expect(comp.metaError()).toContain('metadata rejected');
      expect(calls).toEqual(['PATCH /api/sources/s1/meta']);
      expect(router.navigate).not.toHaveBeenCalled();

      // C. When both succeed, PATCH /meta runs before POST /rename and URL navigates to new-slug
      failMeta = false;
      calls.length = 0;
      await comp.saveMetadata(sel);
      const patchIdx = calls.indexOf('PATCH /api/sources/s1/meta');
      const renameIdx = calls.indexOf('POST /api/sources/s1/rename');
      expect(patchIdx).toBeGreaterThanOrEqual(0);
      expect(renameIdx).toBeGreaterThan(patchIdx);
      expect(router.navigate).toHaveBeenCalledWith(['/sources', 'new-slug'], { replaceUrl: true });
    } finally {
      restoreRequest();
    }
  });

  it('Bug 3: AppComponent.setMode does not flip sidebar mode when navigation is cancelled by canDeactivate', async () => {
    const routerEvents$ = new Subject<unknown>();
    let allowNav = false;
    const router = {
      url: '/grading/ms-1',
      events: routerEvents$.asObservable(),
      navigate: vi.fn(async () => allowNav),
    };
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: Router, useValue: router },
        { provide: ApiService, useValue: { signedOut: () => false, signedOutMessage: () => '' } },
        { provide: EventsService, useValue: { connected: () => true, connectionLost: () => false } },
        { provide: GlobalSearchService, useValue: { open: vi.fn(), isOpen: () => false } },
        {
          provide: WorkspaceStateService,
          useValue: {
            summary: () => ({}),
            permissions: () => [],
            questions: () => [],
            online: () => true,
            agentError: () => '',
          },
        },
        { provide: ThemeService, useValue: { mode: () => 'system', resolved: () => 'light', toggle: vi.fn() } },
        { provide: ToastService, useClass: ToastService, deps: [] },
      ],
    });
    const app = runInInjectionContext(injector, () => new AppComponent());
    expect(app.mode()).toBe('grading');

    // Cancelled navigation (e.g., canDeactivateGrading returns false) must keep mode === 'grading'
    await app.setMode('research');
    expect(router.navigate).toHaveBeenCalledWith(['/desk']);
    expect(app.mode()).toBe('grading');

    // Confirmed navigation updates mode to 'research'
    allowNav = true;
    await app.setMode('research');
    expect(app.mode()).toBe('research');
  });

  it('Bug 4: NotePaneComponent.toggleIncludeInEvidence and patchNoteMeta use PATCH without clobbering concurrent PUT edits', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    const requests: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
    let patchGate: Promise<void> | null = null;
    let failPatch = false;
    let patchReturnBody = 'v1';
    let patchReturnHash = 'h-v1';
    let putCount = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const method = req.method.toUpperCase();
      const path = new URL(req.url).pathname;
      const body = method === 'PATCH' || method === 'PUT' ? ((await req.json()) as Record<string, unknown>) : {};
      requests.push({ method, path, body });
      if (path.endsWith('/linked-sources')) return jsonResponse([]);
      if (path.endsWith('/links')) return jsonResponse({ outgoing: [], backlinks: [] });
      if (method === 'PATCH' && path === '/api/notes/alpha') {
        if (patchGate) await patchGate;
        if (failPatch) return jsonResponse({ detail: 'server error' }, 500);
        return jsonResponse({
          id: 'n1',
          slug: 'alpha',
          title: 'Alpha',
          body_md: patchReturnBody,
          body_hash: patchReturnHash,
          include_in_evidence:
            body['include_in_evidence'] !== undefined ? Boolean(body['include_in_evidence']) : true,
          ...(body['folder_id'] !== undefined ? { folder_id: body['folder_id'], folder_path: 'Refs' } : {}),
        });
      }
      if (method === 'PUT' && path === '/api/notes/alpha') {
        putCount += 1;
        const expected = putCount === 1 ? 'h-v1' : 'h-v2';
        const nextHash = putCount === 1 ? 'h-v2' : 'h-v3';
        if (body['expected_hash'] && body['expected_hash'] !== expected) {
          return jsonResponse({ detail: 'conflict', conflict: true }, 409);
        }
        return jsonResponse({
          id: 'n1',
          slug: 'alpha',
          title: String(body['title'] ?? 'Alpha'),
          body_md: String(body['body_md'] ?? ''),
          body_hash: nextHash,
        });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    try {
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef, { effectScheduler }),
          { provide: ApiService, useClass: ApiService, deps: [] },
          { provide: EventsService, useClass: EventsService, deps: [] },
          { provide: ToastService, useClass: ToastService, deps: [] },
          { provide: UnsavedNotesService, useClass: UnsavedNotesService, deps: [] },
          { provide: GlobalSearchService, useClass: GlobalSearchService, deps: [] },
          { provide: CiteModalService, useValue: { openItem: vi.fn(), openTarget: vi.fn(), openSource: vi.fn(), openNote: vi.fn() } },
          { provide: WorkspaceStateService, useValue: { online: () => true, defaultModel: () => '' } },
          { provide: ElementRef, useValue: new ElementRef({ querySelector: () => null }) },
        ],
      });

      const pane = runInInjectionContext(injector, () => new NotePaneComponent());
      const slugSig = signal('alpha');
      const notesSig = signal<Record<string, unknown>[]>([
        { id: 'n1', slug: 'alpha', title: 'Alpha', body_md: 'v1', body_hash: 'h-v1', include_in_evidence: false, folder_id: null },
      ]);
      Object.defineProperty(pane, 'noteSlug', { value: slugSig });
      Object.defineProperty(pane, 'notes', { value: notesSig });

      // Mirror SynthComponent.upsertNote on noteSaved emissions
      pane.noteSaved.subscribe((ev) => {
        if (!ev || !ev['slug']) return;
        notesSig.update((list) =>
          list.map((n) => (String(n['slug']) === String(ev['slug']) ? { ...n, ...ev } : n)),
        );
      });
      flushEffects();

      // 1. toggleIncludeInEvidence sends PATCH (not PUT) and does not clobber concurrent PUT edits via noteSaved
      let releasePatch1!: () => void;
      patchGate = new Promise<void>((r) => {
        releasePatch1 = r;
      });
      const toggleP = pane.toggleIncludeInEvidence({ target: { checked: true } } as unknown as Event);
      await new Promise((r) => setTimeout(r, 0));

      const patchReq = requests.find((r) => r.method === 'PATCH' && r.path === '/api/notes/alpha');
      expect(patchReq).toBeDefined();
      expect(patchReq?.body).toEqual({ include_in_evidence: true });
      expect(requests.filter((r) => r.method === 'PUT')).toHaveLength(0);

      // Concurrent edit + save finishes while PATCH is still in-flight (advances server hash to h-v2)
      pane.onBodyChange('v2');
      await pane.saveNow();
      flushEffects();
      expect(pane.saveConflict()).toBe(false);

      // Finish PATCH returning stale pre-PUT body_md 'v1' / body_hash 'h-v1'
      releasePatch1();
      await toggleP;
      flushEffects();

      const internals = pane as unknown as { slugHashes: Map<string, string>; loadedBodyHash: string };
      expect(pane.saveConflict()).toBe(false);
      expect(notesSig()[0]['body_md']).toBe('v2');
      expect(notesSig()[0]['body_hash']).toBe('h-v2');
      expect(pane.editBody()).toBe('v2');
      expect(internals.slugHashes.get('alpha')).toBe('h-v2');
      expect(internals.loadedBodyHash).toBe('h-v2');
      expect(pane.includeInEvidence()).toBe(true);

      // 2. PATCH error on toggleIncludeInEvidence cleanly rolls back includeInEvidence and checkbox DOM
      patchGate = null;
      failPatch = true;
      const checkboxEl = { checked: false } as unknown as HTMLInputElement;
      await pane.toggleIncludeInEvidence({ target: checkboxEl } as unknown as Event);
      expect(pane.includeInEvidence()).toBe(true);
      expect(checkboxEl.checked).toBe(true);
      failPatch = false;

      // 3. Sibling patchNoteMeta (assignNoteFolder) racing with concurrent PUT save must also preserve editBody & hash
      patchReturnBody = 'v2';
      patchReturnHash = 'h-v2';
      let releasePatch2!: () => void;
      patchGate = new Promise<void>((r) => {
        releasePatch2 = r;
      });
      const folderP = pane.assignNoteFolder('fld-1');
      await new Promise((r) => setTimeout(r, 0));

      pane.onBodyChange('v3');
      await pane.saveNow();
      flushEffects();
      expect(pane.saveConflict()).toBe(false);

      releasePatch2();
      await folderP;
      flushEffects();

      expect(notesSig()[0]['body_md']).toBe('v3');
      expect(notesSig()[0]['body_hash']).toBe('h-v3');
      expect(pane.editBody()).toBe('v3');
      expect(internals.slugHashes.get('alpha')).toBe('h-v3');
      expect(internals.loadedBodyHash).toBe('h-v3');
      expect(notesSig()[0]['folder_id']).toBe('fld-1');
    } finally {
      restoreRequest();
    }
  });

  it('Sibling Bug 2: GradingComponent.saveDossierMeta validates page_offset bounds before PATCH /api/evaluations', async () => {
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      calls.push(`${req.method.toUpperCase()} ${new URL(req.url).pathname}`);
      return jsonResponse({});
    }) as unknown as typeof fetch;

    try {
      const api = new ApiService();
      const toast = new ToastService();
      const cite = new CiteModalService();
      const events = runInInjectionContext(
        Injector.create({ providers: [{ provide: ApiService, useValue: api }] }),
        () => new EventsService(),
      );
      const ws = runInInjectionContext(
        Injector.create({
          providers: [
            ...baseAngularProviders(destroyRef),
            { provide: ApiService, useValue: api },
            { provide: EventsService, useValue: events },
            { provide: ToastService, useValue: toast },
          ],
        }),
        () => new WorkspaceStateService(),
      );
      const paramMap$ = new BehaviorSubject(convertToParamMap({}));
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef),
          { provide: ApiService, useValue: api },
          { provide: EventsService, useValue: events },
          { provide: ToastService, useValue: toast },
          { provide: WorkspaceStateService, useValue: ws },
          { provide: CiteModalService, useValue: cite },
          {
            provide: ActivatedRoute,
            useValue: {
              url: of([]),
              paramMap: paramMap$.asObservable(),
              queryParamMap: of(convertToParamMap({})),
            },
          },
          { provide: Router, useValue: { navigate: vi.fn(), currentNavigation: () => null } },
        ],
      });
      const comp = runInInjectionContext(injector, () => new GradingComponent());
      comp.dossierData.set({
        evaluation: { id: 'ev-1', slug: 'ms-1', title: 'Draft 1' },
        manuscript: { id: 'ms-src-1', pages: 10, page_offset: null },
      });
      comp.metaTitle = 'Draft 1 Revised';
      comp.metaPageOffsetActive = true;
      comp.metaPdfAnchor = 1;
      comp.metaRefAnchor = 200000; // offset = 199999 > 100000
      calls.length = 0;

      await comp.saveDossierMeta();
      expect(calls).toEqual([]);
      expect(toast.toasts().some((t) => t.kind === 'error' && /-10000.*100000/.test(t.message))).toBe(true);
    } finally {
      restoreRequest();
    }
  });

  it('Round 2 Bug 1: PapersComponent.autoNameSource, saveMetadata, and refreshReaderPanels do not hijack active Reader on paper switch', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    const paperA = { id: 's1', slug: 'paper-a', title: 'Paper A', year: 2024, pages: 10, page_offset: null };
    const paperB = { id: 's2', slug: 'paper-b', title: 'Paper B', year: 2025, pages: 12, page_offset: null };
    const paperARenamed = { ...paperA, slug: 'paper-a-renamed', title: 'Paper A Renamed' };

    let autoNameGate: Promise<void> | null = null;
    let saveMetaGate: Promise<void> | null = null;
    let paperBPanelGate: Promise<void> | null = null;
    let currentSources: Record<string, unknown>[] = [paperA, paperB];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const method = req.method.toUpperCase();
      const url = new URL(req.url);
      const path = url.pathname;
      if (method === 'POST' && path === '/api/sources/s1/auto-name') {
        if (autoNameGate) await autoNameGate;
        currentSources = [paperARenamed, paperB];
        return jsonResponse({ applied: true, method: 'doi', source: paperARenamed });
      }
      if (method === 'PATCH' && path === '/api/sources/s1/meta') {
        if (saveMetaGate) await saveMetaGate;
        return jsonResponse({ ...paperA, title: 'Paper A Edited' });
      }
      if (method === 'POST' && path === '/api/sources/s1/rename') {
        currentSources = [{ ...paperA, slug: 'paper-a-v2', title: 'Paper A Edited' }, paperB];
        return jsonResponse({ ...paperA, slug: 'paper-a-v2', title: 'Paper A Edited' });
      }
      if (path === '/api/sources') return jsonResponse(currentSources);
      if (path === '/api/sources/s2') {
        if (paperBPanelGate) await paperBPanelGate;
        return jsonResponse({ ...paperB, title: 'Paper B Fresh Detail' });
      }
      if (path === '/api/sources/s1') return jsonResponse(currentSources.find((s) => s['id'] === 's1') ?? paperA);
      if (path === '/api/sources/s1/codes' || path === '/api/sources/s2/codes') return jsonResponse({ assignments: [] });
      if (path === '/api/knowledge/items' && url.searchParams.get('source_id') === 's2') {
        if (paperBPanelGate) await paperBPanelGate;
        return jsonResponse([{ id: 'cl-b1', statement: 'Claim from Paper B' }]);
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    try {
      const paramMap$ = new BehaviorSubject(convertToParamMap({ slug: 'paper-a' }));
      const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
      const router = { navigate: vi.fn(() => Promise.resolve(true)) };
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
      const comp = runInInjectionContext(injector, () => new PapersComponent());
      comp.sources.set(currentSources);
      flushEffects();
      await new Promise((r) => setTimeout(r, 10));

      // A. autoNameSource(paperA) resolves after user switched to paper-b
      let releaseAutoName!: () => void;
      autoNameGate = new Promise<void>((r) => {
        releaseAutoName = r;
      });
      const autoP = comp.autoNameSource(paperA);
      await new Promise((r) => setTimeout(r, 0));

      paramMap$.next(convertToParamMap({ slug: 'paper-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 10));
      comp.drawer.set('meta');
      router.navigate.mockClear();

      releaseAutoName();
      await autoP;
      await new Promise((r) => setTimeout(r, 10));

      expect(comp.selectedDetail()?.['id']).toBe('s2');
      expect(router.navigate).not.toHaveBeenCalledWith(['/sources', 'paper-a-renamed'], { replaceUrl: true });

      // B. saveMetadata(paperA) resolves while paper-b's refreshReaderPanels is still in-flight
      currentSources = [paperA, paperB];
      comp.sources.set(currentSources);
      paramMap$.next(convertToParamMap({ slug: 'paper-a' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 10));

      comp.metaTitle = 'Paper A Edited';
      comp.metaYear = '2024';
      comp.metaSlug = 'paper-a-v2';
      let releaseSaveMeta!: () => void;
      saveMetaGate = new Promise<void>((r) => {
        releaseSaveMeta = r;
      });
      const saveP = comp.saveMetadata(paperA);
      await new Promise((r) => setTimeout(r, 0));

      // Switch to paper-b with its panel load still pending
      let releasePaperB!: () => void;
      paperBPanelGate = new Promise<void>((r) => {
        releasePaperB = r;
      });
      paramMap$.next(convertToParamMap({ slug: 'paper-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));
      comp.drawer.set('collections');
      router.navigate.mockClear();

      // Finish Paper A's saveMetadata while Paper B's panel load is still in-flight
      releaseSaveMeta();
      await saveP;

      expect(router.navigate).not.toHaveBeenCalledWith(['/sources', 'paper-a-v2'], { replaceUrl: true });
      expect(comp.drawer()).toBe('collections');

      // Direct check: refreshReaderPanels('s1') while loadedSourceId === 's2' returns before bumping readerPanelSeq
      const seqBefore = (comp as unknown as { readerPanelSeq: number }).readerPanelSeq;
      await comp.refreshReaderPanels('s1');
      expect((comp as unknown as { readerPanelSeq: number }).readerPanelSeq).toBe(seqBefore);

      // Now finish Paper B's panel load
      releasePaperB();
      await new Promise((r) => setTimeout(r, 20));

      expect(comp.selectedDetail()?.['id']).toBe('s2');
      expect(comp.selectedDetail()?.['title']).toBe('Paper B Fresh Detail');
      expect(comp.sourceClaims().map((c) => c['id'])).toEqual(['cl-b1']);

      // C. Staying on paper-a during self-rename when loadLibrary() + effect clears loadedSourceId BEFORE navigate
      //    must STILL update selectedDetail, navigate to the new slug, and close the drawer!
      currentSources = [paperA, paperB];
      comp.sources.set(currentSources);
      paramMap$.next(convertToParamMap({ slug: 'paper-a' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      expect(comp.selectedDetail()?.['id']).toBe('s1');

      // Hook loadLibrary so effects flush right after sources updates (simulating Angular CD/SSE clearing loadedSourceId)
      const origLoadLib = comp.loadLibrary.bind(comp);
      vi.spyOn(comp, 'loadLibrary').mockImplementation(async (...args) => {
        await origLoadLib(...args);
        flushEffects();
      });

      // C1. autoNameSource self-rename while staying on paper-a
      comp.drawer.set('meta');
      router.navigate.mockClear();
      await comp.autoNameSource(paperA);
      expect(comp.selectedDetail()?.['slug']).toBe('paper-a-renamed');
      expect(router.navigate).toHaveBeenCalledWith(['/sources', 'paper-a-renamed'], { replaceUrl: true });

      // C2. saveMetadata self-rename while staying on paper-a (even if router.navigate updates route slug immediately)
      currentSources = [paperA, paperB];
      comp.sources.set(currentSources);
      paramMap$.next(convertToParamMap({ slug: 'paper-a' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      comp.drawer.set('meta');
      comp.metaTitle = 'Paper A Edited';
      comp.metaYear = '2024';
      comp.metaSlug = 'paper-a-v2';
      router.navigate.mockReset();
      router.navigate.mockImplementation(async (cmds: unknown[]) => {
        if (Array.isArray(cmds) && cmds[0] === '/sources' && typeof cmds[1] === 'string') {
          paramMap$.next(convertToParamMap({ slug: cmds[1] }));
          flushEffects();
        }
        return true;
      });
      await comp.saveMetadata(paperA);
      expect(router.navigate).toHaveBeenCalledWith(['/sources', 'paper-a-v2'], { replaceUrl: true });
      expect(comp.drawer()).toBeNull();
      expect(comp.selectedDetail()?.['slug']).toBe('paper-a-v2');
    } finally {
      restoreRequest();
    }
  });

  it('Round 2 Bug 2: GradingComponent guards cross-dossier races on body/attachment uploads, citation rematch, and dirty-flag clears', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    let dossierBGate: Promise<void> | null = null;
    let citationsBGate: Promise<void> | null = null;
    let saveMetaGate: Promise<void> | null = null;
    let saveGradeGate: Promise<void> | null = null;

    const dossierA = {
      evaluation: { id: 'ev-a', slug: 'ms-a', title: 'Dossier A', overall_grade: 'B', overall_comment: '' },
      manuscript: { id: 'src-a', slug: 'ms-a', title: 'MS A', has_body: true, pages: 5 },
      attachments: [],
      findings: [],
      rubric_marks: [],
    };
    const dossierB = {
      evaluation: { id: 'ev-b', slug: 'ms-b', title: 'Dossier B', overall_grade: 'A', overall_comment: '' },
      manuscript: { id: 'src-b', slug: 'ms-b', title: 'MS B', has_body: true, pages: 8 },
      attachments: [],
      findings: [],
      rubric_marks: [],
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const method = req.method.toUpperCase();
      const path = new URL(req.url).pathname;
      if (path === '/api/dossiers/ms-a') return jsonResponse(dossierA);
      if (path === '/api/dossiers/ms-b') {
        if (dossierBGate) await dossierBGate;
        return jsonResponse(dossierB);
      }
      if (path === '/api/dossiers/src-b/citations' || path === '/api/dossiers/ms-b/citations') {
        if (citationsBGate) await citationsBGate;
        return jsonResponse({ references: [{ ref_key: 'B2025' }], occurrences: [] });
      }
      if (path.endsWith('/citations')) return jsonResponse({ references: [], occurrences: [] });
      if (method === 'POST' && path.endsWith('/citations/rematch')) {
        return jsonResponse({ references: [{ ref_key: 'A2024' }], occurrences: [] });
      }
      if (method === 'PATCH' && path === '/api/evaluations/ev-a') {
        if (saveMetaGate) await saveMetaGate;
        return jsonResponse({ ok: true });
      }
      if (method === 'PATCH' && path === '/api/reviews/ev-a') {
        if (saveGradeGate) await saveGradeGate;
        return jsonResponse({ ok: true });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    try {
      const api = new ApiService();
      const toast = new ToastService();
      const cite = new CiteModalService();
      const events = runInInjectionContext(
        Injector.create({ providers: [{ provide: ApiService, useValue: api }] }),
        () => new EventsService(),
      );
      const ws = runInInjectionContext(
        Injector.create({
          providers: [
            ...baseAngularProviders(destroyRef, { effectScheduler }),
            { provide: ApiService, useValue: api },
            { provide: EventsService, useValue: events },
            { provide: ToastService, useValue: toast },
          ],
        }),
        () => new WorkspaceStateService(),
      );
      const paramMap$ = new BehaviorSubject(convertToParamMap({ slug: 'ms-a' }));
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef, { effectScheduler }),
          { provide: ApiService, useValue: api },
          { provide: EventsService, useValue: events },
          { provide: ToastService, useValue: toast },
          { provide: WorkspaceStateService, useValue: ws },
          { provide: CiteModalService, useValue: cite },
          {
            provide: ActivatedRoute,
            useValue: {
              url: of([]),
              paramMap: paramMap$.asObservable(),
              queryParamMap: of(convertToParamMap({})),
            },
          },
          { provide: Router, useValue: { navigate: vi.fn(), currentNavigation: () => null } },
        ],
      });
      const comp = runInInjectionContext(injector, () => new GradingComponent());
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      expect(comp.dossierData()?.['evaluation']).toBeTruthy();

      // A. Body upload on ms-a finishes after switching to ms-b (while ms-b load is in-flight)
      let releaseBody!: (v: Record<string, unknown>) => void;
      vi.spyOn(api, 'uploadDossierBody').mockImplementationOnce(
        () => new Promise<Record<string, unknown>>((r) => { releaseBody = r; }),
      );
      const tickBefore = comp.viewerRemountTick();
      const bodyFile = new File(['pdf'], 'a.pdf', { type: 'application/pdf' });
      const bodyP = (comp as unknown as { performUploadBody: (f: File) => Promise<void> }).performUploadBody(bodyFile);
      await new Promise((r) => setTimeout(r, 0));

      let releaseDossierB!: () => void;
      dossierBGate = new Promise<void>((r) => { releaseDossierB = r; });
      paramMap$.next(convertToParamMap({ slug: 'ms-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));

      releaseBody({ id: 'src-a-new' });
      await bodyP;
      releaseDossierB();
      dossierBGate = null;
      await new Promise((r) => setTimeout(r, 20));

      expect(comp.activeDocId()).not.toBe('src-a-new');
      expect(comp.viewerRemountTick()).toBe(tickBefore);
      expect((comp.dossierData()?.['evaluation'] as Record<string, unknown> | undefined)?.['slug']).toBe('ms-b');

      // B. Attachment upload on ms-a finishes after switching to ms-b
      paramMap$.next(convertToParamMap({ slug: 'ms-a' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      let releaseAtt!: (v: Record<string, unknown>) => void;
      vi.spyOn(api, 'uploadDossierAttachment').mockImplementationOnce(
        () => new Promise<Record<string, unknown>>((r) => { releaseAtt = r; }),
      );
      const attEv = { target: { files: [new File(['csv'], 'data.csv')], value: '' } } as unknown as Event;
      const attP = comp.onUploadAttachments(attEv);
      await new Promise((r) => setTimeout(r, 0));

      dossierBGate = new Promise<void>((r) => { releaseDossierB = r; });
      paramMap$.next(convertToParamMap({ slug: 'ms-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));

      releaseAtt({ id: 'att-a-1' });
      await attP;
      releaseDossierB();
      dossierBGate = null;
      await new Promise((r) => setTimeout(r, 20));

      expect(comp.activeDocId()).not.toBe('att-a-1');
      expect((comp.dossierData()?.['evaluation'] as Record<string, unknown> | undefined)?.['slug']).toBe('ms-b');

      // C. uploadMissingPapersBatch on ms-a must NOT increment citationsLoadSeq and cancel ms-b's citation load
      paramMap$.next(convertToParamMap({ slug: 'ms-a' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      let releaseUploadSrc!: (v: Record<string, unknown>) => void;
      vi.spyOn(api, 'uploadSource').mockImplementationOnce(
        () => new Promise<Record<string, unknown>>((r) => { releaseUploadSrc = r; }),
      );
      const batchP = comp.uploadMissingPapersBatch([new File(['pdf'], 'cited.pdf', { type: 'application/pdf' })]);
      await new Promise((r) => setTimeout(r, 0));

      let releaseCitB!: () => void;
      citationsBGate = new Promise<void>((r) => { releaseCitB = r; });
      paramMap$.next(convertToParamMap({ slug: 'ms-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20)); // ms-b dossier loaded, ms-b citations in-flight

      releaseUploadSrc({ id: 'cited-1' });
      await batchP;
      releaseCitB();
      citationsBGate = null;
      await new Promise((r) => setTimeout(r, 20));

      const refsB = (comp.citationsData()?.['references'] as Array<Record<string, unknown>> | undefined) ?? [];
      expect(refsB.map((r) => r['ref_key'])).toEqual(['B2025']);

      // D. saveDossierMeta and saveOverallGrade on ms-a must NOT clear ms-b's dirty flags or overwrite ms-b drafts
      paramMap$.next(convertToParamMap({ slug: 'ms-a' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));

      let releaseMeta!: () => void;
      saveMetaGate = new Promise<void>((r) => { releaseMeta = r; });
      comp.metaTitle = 'Dossier A Updated';
      comp.markMetaDirty();
      const metaP = comp.saveDossierMeta();
      await new Promise((r) => setTimeout(r, 0));

      paramMap$.next(convertToParamMap({ slug: 'ms-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      comp.metaTitle = 'Unsaved B Edit';
      comp.markMetaDirty();

      releaseMeta();
      saveMetaGate = null;
      await metaP;
      await new Promise((r) => setTimeout(r, 10));

      expect(comp.metaDirty()).toBe(true);
      expect(comp.metaTitle).toBe('Unsaved B Edit');

      // Now test saveOverallGrade
      paramMap$.next(convertToParamMap({ slug: 'ms-a' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));

      let releaseGrade!: () => void;
      saveGradeGate = new Promise<void>((r) => { releaseGrade = r; });
      comp.overallGradeDraft = 'A-';
      comp.markGradeDirty();
      const gradeP = comp.saveOverallGrade();
      await new Promise((r) => setTimeout(r, 0));

      paramMap$.next(convertToParamMap({ slug: 'ms-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      comp.overallGradeDraft = 'B+ Unsaved';
      comp.markGradeDirty();

      releaseGrade();
      saveGradeGate = null;
      await gradeP;
      await new Promise((r) => setTimeout(r, 10));

      expect(comp.gradeDirty()).toBe(true);
      expect(comp.overallGradeDraft).toBe('B+ Unsaved');
    } finally {
      restoreRequest();
    }
  });

  it('Round 2 Bug 3: GradingComponent.selectRubric rolls back on API/network error and only persists preference after success', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    const storage = new Map<string, string>();
    const origLS = (globalThis as Record<string, unknown>)['localStorage'];
    (globalThis as Record<string, unknown>)['localStorage'] = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };

    let patchMode: 'http500' | 'throw' | 'ok' = 'http500';
    let patchGate: Promise<void> | null = null;
    let patchHandler: ((rubricId: string) => Promise<Response>) | null = null;
    let serverRubricId = 'rb-1';
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const method = req.method.toUpperCase();
      const path = new URL(req.url).pathname;
      if (method === 'PATCH' && path === '/api/reviews/ev-1') {
        if (patchHandler) {
          const body = (await req.json()) as Record<string, unknown>;
          return patchHandler(String(body['rubric_id'] ?? ''));
        }
        if (patchGate) await patchGate;
        if (patchMode === 'throw') throw new TypeError('network down');
        if (patchMode === 'http500') return jsonResponse({ detail: 'rubric bind failed' }, 500);
        return jsonResponse({ id: 'ev-1', rubric_id: 'rb-2' });
      }
      if (path === '/api/dossiers/ms-1') {
        return jsonResponse({
          evaluation: { id: 'ev-1', slug: 'ms-1', title: 'MS 1', rubric_id: serverRubricId },
          manuscript: { id: 'src-1', slug: 'ms-1', has_body: false },
        });
      }
      if (path === '/api/dossiers/ms-2') {
        return jsonResponse({
          evaluation: { id: 'ev-2', slug: 'ms-2', title: 'MS 2', rubric_id: 'rb-b' },
          manuscript: { id: 'src-2', slug: 'ms-2', has_body: false },
        });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    try {
      const api = new ApiService();
      const toast = new ToastService();
      const cite = new CiteModalService();
      const events = runInInjectionContext(
        Injector.create({ providers: [{ provide: ApiService, useValue: api }] }),
        () => new EventsService(),
      );
      const ws = runInInjectionContext(
        Injector.create({
          providers: [
            ...baseAngularProviders(destroyRef, { effectScheduler }),
            { provide: ApiService, useValue: api },
            { provide: EventsService, useValue: events },
            { provide: ToastService, useValue: toast },
          ],
        }),
        () => new WorkspaceStateService(),
      );
      const paramMap$ = new BehaviorSubject(convertToParamMap({ slug: 'ms-1' }));
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef, { effectScheduler }),
          { provide: ApiService, useValue: api },
          { provide: EventsService, useValue: events },
          { provide: ToastService, useValue: toast },
          { provide: WorkspaceStateService, useValue: ws },
          { provide: CiteModalService, useValue: cite },
          {
            provide: ActivatedRoute,
            useValue: {
              url: of([]),
              paramMap: paramMap$.asObservable(),
              queryParamMap: of(convertToParamMap({})),
            },
          },
          { provide: Router, useValue: { navigate: vi.fn(), currentNavigation: () => null } },
        ],
      });
      const comp = runInInjectionContext(injector, () => new GradingComponent());
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      expect(comp.selectedRubricId()).toBe('rb-1');

      // A. HTTP 500 error rolls back selectedRubricId and does not persist LAST_RUBRIC_KEY
      patchMode = 'http500';
      await comp.selectRubric('rb-2');
      expect(comp.selectedRubricId()).toBe('rb-1');
      expect(storage.get('litkit-grading-last-rubric')).toBeUndefined();
      expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);

      // B. Thrown network error is caught, shows toast, rolls back selectedRubricId, does not persist
      patchMode = 'throw';
      await expect(comp.selectRubric('rb-2')).resolves.toBeUndefined();
      expect(comp.selectedRubricId()).toBe('rb-1');
      expect(storage.get('litkit-grading-last-rubric')).toBeUndefined();

      // C. Cross-dossier switch mid-PATCH does not clobber newly opened dossier's rubric
      patchMode = 'http500';
      let releasePatch!: () => void;
      patchGate = new Promise<void>((r) => { releasePatch = r; });
      const selP = comp.selectRubric('rb-2');
      await new Promise((r) => setTimeout(r, 0));

      paramMap$.next(convertToParamMap({ slug: 'ms-2' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      expect(comp.selectedRubricId()).toBe('rb-b');

      releasePatch();
      patchGate = null;
      await selP;
      expect(comp.selectedRubricId()).toBe('rb-b');

      // D. Rapid rb-1 -> rb-2 (fail) -> rb-3 (fail) rolls back to server-confirmed rb-1 (NOT optimistic rb-2)
      serverRubricId = 'rb-1';
      paramMap$.next(convertToParamMap({ slug: 'ms-1' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      expect(comp.selectedRubricId()).toBe('rb-1');

      const gates = new Map<string, { promise: Promise<void>; release: () => void }>();
      const makeGate = (k: string) => {
        let release!: () => void;
        const promise = new Promise<void>((r) => { release = r; });
        gates.set(k, { promise, release });
      };
      makeGate('rb-2');
      makeGate('rb-3');
      patchHandler = async (rid) => {
        await gates.get(rid)?.promise;
        return jsonResponse({ detail: `${rid} failed` }, 500);
      };
      const p2Fail = comp.selectRubric('rb-2');
      const p3Fail = comp.selectRubric('rb-3');
      await new Promise((r) => setTimeout(r, 0));
      gates.get('rb-2')!.release();
      await p2Fail;
      expect(comp.selectedRubricId()).toBe('rb-3'); // superseded failure must not clobber in-flight rb-3
      gates.get('rb-3')!.release();
      await p3Fail;
      expect(comp.selectedRubricId()).toBe('rb-1'); // rolls back to server-confirmed rb-1

      // E. Rapid rb-1 -> rb-2 (succeed) -> rb-3 (fail) rolls back to newly server-confirmed rb-2
      makeGate('rb-2');
      makeGate('rb-3');
      patchHandler = async (rid) => {
        await gates.get(rid)?.promise;
        if (rid === 'rb-2') {
          serverRubricId = 'rb-2';
          return jsonResponse({ id: 'ev-1', rubric_id: 'rb-2' });
        }
        return jsonResponse({ detail: 'rb-3 failed' }, 500);
      };
      const p2Ok = comp.selectRubric('rb-2');
      const p3Fail2 = comp.selectRubric('rb-3');
      await new Promise((r) => setTimeout(r, 0));
      gates.get('rb-2')!.release();
      await p2Ok;
      gates.get('rb-3')!.release();
      await p3Fail2;
      expect(comp.selectedRubricId()).toBe('rb-2');

      // F. Rapid rb-2 -> rb-1 (fail) -> rb-3 (succeed) stays on rb-3
      makeGate('rb-1');
      makeGate('rb-3');
      patchHandler = async (rid) => {
        await gates.get(rid)?.promise;
        if (rid === 'rb-3') {
          serverRubricId = 'rb-3';
          return jsonResponse({ id: 'ev-1', rubric_id: 'rb-3' });
        }
        return jsonResponse({ detail: 'rb-1 failed' }, 500);
      };
      const p1Fail = comp.selectRubric('rb-1');
      const p3Ok = comp.selectRubric('rb-3');
      await new Promise((r) => setTimeout(r, 0));
      gates.get('rb-3')!.release();
      await p3Ok;
      gates.get('rb-1')!.release();
      await p1Fail;
      expect(comp.selectedRubricId()).toBe('rb-3');
      expect(storage.get('litkit-grading-last-rubric')).toBe('rb-3');
      patchHandler = null;
    } finally {
      (globalThis as Record<string, unknown>)['localStorage'] = origLS;
      restoreRequest();
    }
  });

  it('Round 2 Bug 4: ReviewsStore & ReviewSynthesizeComponent guard cross-review races so newly opened review is not stranded or corrupted', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    let revBGridGate: Promise<void> | null = null;
    let patchRevAGate: Promise<void> | null = null;
    let inclusionGate: Promise<void> | null = null;
    let synthItemGate: Promise<void> | null = null;

    const gridA = {
      review: { id: 'rev-a', slug: 'review-a', title: 'Review A', scope: { collections: ['col-a'] }, columns: [], questions: [], criteria: { include: [], exclude: [] } },
      inclusions: [{ source_id: 's1', owner: 'human', decision: 'include', reason: 'initial' }],
      rows: [],
      syntheses: [],
    };
    const gridB = {
      review: { id: 'rev-b', slug: 'review-b', title: 'Review B', scope: { collections: ['col-b'] }, columns: [], questions: [], criteria: { include: [], exclude: [] } },
      inclusions: [],
      rows: [],
      syntheses: [],
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const method = req.method.toUpperCase();
      const path = new URL(req.url).pathname;
      if (path === '/api/reviews/review-a/grid' || path === '/api/reviews/rev-a/grid') return jsonResponse(gridA);
      if (path === '/api/reviews/review-b/grid' || path === '/api/reviews/rev-b/grid') {
        if (revBGridGate) await revBGridGate;
        return jsonResponse(gridB);
      }
      if (method === 'PATCH' && path === '/api/reviews/rev-a') {
        if (patchRevAGate) await patchRevAGate;
        return jsonResponse({ ...gridA.review, title: 'Review A Updated', scope: { collections: ['col-a', 'col-x'] } });
      }
      if (method === 'POST' && path === '/api/reviews/rev-a/inclusion') {
        if (inclusionGate) await inclusionGate;
        return jsonResponse({ ok: true });
      }
      if (method === 'POST' && path === '/api/knowledge/items') {
        if (synthItemGate) await synthItemGate;
        return jsonResponse({ id: 'sf-1', kind: 'synthesized', statement: 'Finding A' });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    try {
      const paramMap$ = new BehaviorSubject(convertToParamMap({ slug: 'review-a' }));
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
          ReviewsStore,
          { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)) } },
          { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: queryParamMap$.asObservable() } },
        ],
      });
      const store = injector.get(ReviewsStore);
      const synth = runInInjectionContext(injector, () => new ReviewSynthesizeComponent());
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      expect(store.activeReviewId()).toBe('rev-a');

      // A. saveReviewConfig on rev-a finishing while rev-b grid load is in-flight must NOT strand rev-b with grid() === null
      let releasePatch!: () => void;
      patchRevAGate = new Promise<void>((r) => { releasePatch = r; });
      const cfgP = store.saveReviewConfig({
        title: 'Review A Updated',
        questions: [],
        columns: [],
        criteria: { include: [], exclude: [] },
        appraisal: false,
        scope: { collections: ['col-a'] },
      });
      await new Promise((r) => setTimeout(r, 0));

      let releaseRevB!: () => void;
      revBGridGate = new Promise<void>((r) => { releaseRevB = r; });
      paramMap$.next(convertToParamMap({ slug: 'review-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));
      store.configOpen.set(true);

      releasePatch();
      patchRevAGate = null;
      await cfgP;
      releaseRevB();
      revBGridGate = null;
      await new Promise((r) => setTimeout(r, 20));

      expect(store.activeReviewId()).toBe('rev-b');
      expect(store.configOpen()).toBe(true);

      // B. setReviewScopeCollections on rev-a finishing after rev-b already loaded must NOT corrupt rev-b's grid().review
      paramMap$.next(convertToParamMap({ slug: 'review-a' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));

      patchRevAGate = new Promise<void>((r) => { releasePatch = r; });
      const scopeP = store.setReviewScopeCollections(['col-a', 'col-x']);
      await new Promise((r) => setTimeout(r, 0));

      paramMap$.next(convertToParamMap({ slug: 'review-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      expect(store.activeReviewId()).toBe('rev-b');

      releasePatch();
      patchRevAGate = null;
      await scopeP;
      await new Promise((r) => setTimeout(r, 10));

      expect(store.activeReviewId()).toBe('rev-b');
      expect(store.activeScopeCollections()).toEqual(['col-b']);

      // C. saveReasonIfChanged on rev-a finishing after switching to rev-b must NOT wipe rev-b's reasonDrafts or strand rev-b
      paramMap$.next(convertToParamMap({ slug: 'review-a' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));

      let releaseInc!: () => void;
      inclusionGate = new Promise<void>((r) => { releaseInc = r; });
      store.setReasonDraft('s1', 'Reason for A');
      const reasonP = store.saveReasonIfChanged('s1', {
        decision: 'include',
        owner: 'human',
        reason: 'initial',
        label: 'Included',
        cssClass: 'included',
        proposalId: '',
      });
      await new Promise((r) => setTimeout(r, 0));

      revBGridGate = new Promise<void>((r) => { releaseRevB = r; });
      paramMap$.next(convertToParamMap({ slug: 'review-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));
      store.setReasonDraft('s1', 'Draft for B');

      releaseInc();
      inclusionGate = null;
      await reasonP;
      releaseRevB();
      revBGridGate = null;
      await new Promise((r) => setTimeout(r, 20));

      expect(store.activeReviewId()).toBe('rev-b');
      expect(store.reasonDrafts()['s1']).toBe('Draft for B');
      expect(store.reasonStatuses()['s1']).toBeUndefined();

      // D. decideSource on rev-a finishing while rev-b is loading must NOT strand rev-b or wipe rev-b's draft
      paramMap$.next(convertToParamMap({ slug: 'review-a' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));

      inclusionGate = new Promise<void>((r) => { releaseInc = r; });
      const decP = store.decideSource('s1', 'src-1', 'exclude', '');
      await new Promise((r) => setTimeout(r, 0));

      revBGridGate = new Promise<void>((r) => { releaseRevB = r; });
      paramMap$.next(convertToParamMap({ slug: 'review-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));
      store.setReasonDraft('s1', 'B screening note');

      releaseInc();
      inclusionGate = null;
      await decP;
      releaseRevB();
      revBGridGate = null;
      await new Promise((r) => setTimeout(r, 20));

      expect(store.activeReviewId()).toBe('rev-b');
      expect(store.reasonDrafts()['s1']).toBe('B screening note');

      // E. ReviewSynthesizeComponent.saveSynthFinding on rev-a finishing while rev-b is loading must NOT clear rev-b's sfStatement or strand rev-b
      paramMap$.next(convertToParamMap({ slug: 'review-a' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));

      let releaseSynth!: () => void;
      synthItemGate = new Promise<void>((r) => { releaseSynth = r; });
      synth.sfStatement = 'Synthesis for A';
      const sfP = synth.saveSynthFinding();
      await new Promise((r) => setTimeout(r, 0));

      revBGridGate = new Promise<void>((r) => { releaseRevB = r; });
      paramMap$.next(convertToParamMap({ slug: 'review-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));
      synth.sfStatement = 'Unsaved synthesis for B';

      releaseSynth();
      synthItemGate = null;
      await sfP;
      releaseRevB();
      revBGridGate = null;
      await new Promise((r) => setTimeout(r, 20));

      expect(store.activeReviewId()).toBe('rev-b');
      expect(synth.sfStatement).toBe('Unsaved synthesis for B');
    } finally {
      restoreRequest();
    }
  });

  it('Round 2 Bug 5: CodingComponent guards cross-codebook races so finishing mutations do not overwrite active codebook or ?code= param', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    let addNodeGate: Promise<void> | null = null;
    let cbBGate: Promise<void> | null = null;

    const cbA = {
      id: 'cb-1',
      slug: 'cb-a',
      title: 'Codebook A',
      nodes: [{ id: 'node-a1', name: 'A1', is_leaf: true, depth: 1, parent_id: null }],
      assignments: [],
    };
    const cbB = {
      id: 'cb-2',
      slug: 'cb-b',
      title: 'Codebook B',
      nodes: [{ id: 'node-b1', name: 'B1', is_leaf: true, depth: 1, parent_id: null }],
      assignments: [],
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const method = req.method.toUpperCase();
      const path = new URL(req.url).pathname;
      if (path === '/api/codebooks') return jsonResponse([cbA, cbB]);
      if (path === '/api/codebooks/cb-a' || path === '/api/codebooks/cb-1') return jsonResponse(cbA);
      if (path === '/api/codebooks/cb-b' || path === '/api/codebooks/cb-2') {
        if (cbBGate) await cbBGate;
        return jsonResponse(cbB);
      }
      if (method === 'POST' && path === '/api/codebooks/cb-1/nodes') {
        if (addNodeGate) await addNodeGate;
        return jsonResponse({ id: 'node-a-new', name: 'New A Node' });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    try {
      const paramMap$ = new BehaviorSubject(convertToParamMap({ slug: 'cb-a' }));
      const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
      const router = { navigate: vi.fn(() => Promise.resolve(true)) };
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef, { effectScheduler }),
          ApiService,
          ToastService,
          EventsService,
          WorkspaceStateService,
          CiteModalService,
          { provide: Router, useValue: router },
          { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: queryParamMap$.asObservable() } },
        ],
      });
      const comp = runInInjectionContext(injector, () => new CodingComponent());
      flushEffects();
      await new Promise((r) => setTimeout(r, 20));
      expect(comp.activeCodebook()?.['id']).toBe('cb-1');

      // A. submitAddNode on cb-1 finishes while cb-b is loading
      let releaseAdd!: () => void;
      addNodeGate = new Promise<void>((r) => { releaseAdd = r; });
      comp.addNodeName = 'New A Node';
      const addP = comp.submitAddNode('cb-1', null);
      await new Promise((r) => setTimeout(r, 0));

      let releaseCbB!: () => void;
      cbBGate = new Promise<void>((r) => { releaseCbB = r; });
      paramMap$.next(convertToParamMap({ slug: 'cb-b' }));
      flushEffects();
      await new Promise((r) => setTimeout(r, 0));
      router.navigate.mockClear();

      releaseAdd();
      addNodeGate = null;
      await addP;

      releaseCbB();
      cbBGate = null;
      await new Promise((r) => setTimeout(r, 20));

      expect(comp.activeCodebook()?.['slug']).toBe('cb-b');
      expect(comp.selectedNodeId()).toBe('node-b1');
      expect(router.navigate).not.toHaveBeenCalledWith(
        [],
        expect.objectContaining({ queryParams: expect.objectContaining({ code: 'node-a-new' }) }),
      );

      // B. Direct stale loadCodebookDetail('cb-1') while routeSlug is 'cb-b' must NOT overwrite cb-b
      await comp.loadCodebookDetail('cb-1');
      expect(comp.activeCodebook()?.['slug']).toBe('cb-b');
    } finally {
      restoreRequest();
    }
  });

  it('Round 2 Bug 6: CollectionsComponent.saveCollectionReason guards cross-collection race and catches network errors', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    let patchGate: Promise<void> | null = null;
    let colBGate: Promise<void> | null = null;
    let throwPatch = false;

    const colA = { id: 'col-a', name: 'Col A', path: 'Col A', sources: [] };
    const colB = { id: 'col-b', name: 'Col B', path: 'Col B', sources: [{ id: 'src-2', title: 'S2' }] };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const method = req.method.toUpperCase();
      const path = new URL(req.url).pathname;
      if (method === 'PATCH' && path === '/api/collections/col-a/sources/src-1') {
        if (patchGate) await patchGate;
        if (throwPatch) throw new TypeError('network offline');
        return jsonResponse({ ok: true });
      }
      if (path === '/api/collections/col-a') return jsonResponse(colA);
      if (path === '/api/collections/col-b') {
        if (colBGate) await colBGate;
        return jsonResponse(colB);
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    try {
      const paramMap$ = new BehaviorSubject(convertToParamMap({}));
      const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
      const toast = new ToastService();
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef, { effectScheduler }),
          ApiService,
          { provide: ToastService, useValue: toast },
          EventsService,
          WorkspaceStateService,
          { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)) } },
          { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: queryParamMap$.asObservable() } },
        ],
      });
      const comp = runInInjectionContext(injector, () => new CollectionsComponent());
      flushEffects();
      await new Promise((r) => setTimeout(r, 10));

      // A. Cross-collection race: PATCH on col-a resolves while col-b loadDetail is in-flight & user edits src-2 reason on col-b
      comp.selectedId.set('col-a');
      comp.detail.set(colA);
      comp.startEditReason({ id: 'src-1', direct_reason: 'Old A' });
      comp.editingReasonDraft.set('New A');

      let releasePatch!: () => void;
      patchGate = new Promise<void>((r) => { releasePatch = r; });
      const saveP = comp.saveCollectionReason({ id: 'src-1' }, colA);
      await new Promise((r) => setTimeout(r, 0));

      let releaseColB!: () => void;
      colBGate = new Promise<void>((r) => { releaseColB = r; });
      comp.selectCollection('col-b');
      comp.startEditReason({ id: 'src-2', direct_reason: 'Draft B' });

      releasePatch();
      patchGate = null;
      await saveP;

      releaseColB();
      colBGate = null;
      await new Promise((r) => setTimeout(r, 20));

      expect(comp.detail()?.['id']).toBe('col-b');
      expect(comp.editingReasonSourceId()).toBe('src-2');
      expect(comp.editingReasonDraft()).toBe('Draft B');

      // B. Network error is caught cleanly with error toast and savingReason reset
      comp.selectedId.set('col-a');
      comp.startEditReason({ id: 'src-1', direct_reason: 'Old A' });
      throwPatch = true;
      await expect(comp.saveCollectionReason({ id: 'src-1' }, colA)).resolves.toBeUndefined();
      expect(comp.savingReason()).toBe(false);
      expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);
    } finally {
      restoreRequest();
    }
  });
});

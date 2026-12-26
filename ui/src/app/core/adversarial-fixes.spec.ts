import '@angular/compiler';
import {
  DestroyRef,
  ElementRef,
  Injector,
  runInInjectionContext,
  signal,
  ɵAfterRenderManager,
  ɵChangeDetectionScheduler,
  ɵEffectScheduler,
} from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app.routes';
import { NotePaneComponent } from '../features/synth/note-pane.component';
import { ApiService } from './api.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { GlobalSearchService } from './global-search.service';
import { buildNoteTreeRows } from './note-tree';
import { ToastService } from './toast.service';
import { UnsavedNotesService } from './unsaved-notes.service';
import { chartScene, toPanels } from './viz-model';
import { WorkspaceStateService } from './workspace-state.service';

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
        { provide: DestroyRef, useValue: destroyRef },
        { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
        { provide: ɵEffectScheduler, useValue: { add: () => {}, flush: () => {}, remove: () => {} } },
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
    const gradingRoutes = routes.filter((r) => r.path?.startsWith('grading'));
    expect(gradingRoutes.length).toBe(3);
    for (const r of gradingRoutes) {
      expect(r.canDeactivate?.length).toBeGreaterThan(0);
    }
  });

  it('NotePaneComponent allows server revert/undo after save and preserves queued edits on note switch', async () => {
    const effects: Array<() => void> = [];
    const flushEffects = () => {
      for (const fn of [...effects]) fn();
    };
    const OrigRequest = globalThis.Request;
    class RelativeRequest extends OrigRequest {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        const resolved = typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:8765${input}` : input;
        super(resolved, init);
      }
    }
    (globalThis as Record<string, unknown>)['Request'] = RelativeRequest;
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    const savedBodies: Record<string, string[]> = {};
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (url.endsWith('/linked-sources')) return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/links')) return new Response('{"outgoing":[],"backlinks":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (req.method === 'PUT') {
        const slug = url.split('/').pop()!;
        const body = (await req.json()) as Record<string, unknown>;
        (savedBodies[slug] ??= []).push(String(body['body_md']));
        if (slug === 'note-a') await gateA;
        return new Response(
          JSON.stringify({ id: slug, slug, title: body['title'], body_md: body['body_md'], body_hash: `h-${body['body_md']}` }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;

    try {
      const injector = Injector.create({
        providers: [
          { provide: DestroyRef, useValue: destroyRef },
          { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
          {
            provide: ɵEffectScheduler,
            useValue: {
              add: (eff: { run?: () => void }) => {
                if (typeof eff?.run === 'function') effects.push(() => eff.run!());
              },
              schedule: (eff: { run?: () => void }) => {
                if (typeof eff?.run === 'function' && !effects.includes(eff.run)) effects.push(() => eff.run!());
              },
              flush: flushEffects,
              remove: () => {},
            },
          },
          { provide: ɵAfterRenderManager, useValue: { impl: { register: () => ({ destroy: () => {} }) }, execute: () => {} } },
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
      (globalThis as Record<string, unknown>)['Request'] = OrigRequest;
    }
  });
});

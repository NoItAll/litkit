import '@angular/compiler';
import { ElementRef, Injector, runInInjectionContext, signal } from '@angular/core';
import { ActivatedRoute, Router, UrlSegment, convertToParamMap } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gradingNotesMatcher } from '../app.routes';
import { GradingNotesComponent } from '../features/grading/grading-notes.component';
import { NotePaneComponent } from '../features/synth/note-pane.component';
import { CiteModalComponent } from '../shared/cite-modal.component';
import { SourcePageStageComponent } from '../shared/source-page-stage.component';
import { TodoContainerComponent } from '../shared/todo-container.component';
import {
  DEFAULT_PDF_ZOOM,
  PDF_AUTOFIT_STORAGE_KEY,
  PDF_BASE_WIDTH_PX,
  PDF_ZOOM_STORAGE_KEY,
  SourceViewerComponent,
  computeAutoFitWidthPx,
  parsePageAspectRatio,
} from '../shared/source-viewer.component';
import { ApiService } from './api.service';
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
import { UnsavedNotesService } from './unsaved-notes.service';
import { WorkspaceStateService } from './workspace-state.service';

describe('Grading Notes UI & scoped references', () => {
  const origFetch = globalThis.fetch;
  const origEventSource = (globalThis as Record<string, unknown>)['EventSource'];
  const origLocalStorage = (globalThis as Record<string, unknown>)['localStorage'];
  const origWindow = (globalThis as Record<string, unknown>)['window'];

  afterEach(() => {
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['EventSource'] = origEventSource;
    (globalThis as Record<string, unknown>)['localStorage'] = origLocalStorage;
    (globalThis as Record<string, unknown>)['window'] = origWindow;
    restoreRequest();
  });

  it('CiteModalService keeps grading targets strictly inside grading scope', () => {
    const cite = new CiteModalService();

    cite.openTarget('notes/rubric-notes', { scope: 'grading' });
    expect(cite.state()).toEqual({ kind: 'note', noteRef: 'rubric-notes', scope: 'grading' });

    // Non-note Research targets must NOT jump to source/item/quote/collection/review/viz/figure in grading scope
    for (const target of ['alpha-2024#p2', 'col:c-1', 'rev:r-1', 'viz:v-1', 'map:alpha-2024', 'q-123', 'fn-123', 'alpha-2024']) {
      cite.openTarget(target, { scope: 'grading' });
      expect(cite.state()).toEqual({ kind: 'resolve', target, scope: 'grading' });
    }

    // Default (research) scope still routes directly
    cite.openTarget('alpha-2024#p2');
    expect(cite.state()).toEqual({ kind: 'source', sourceRef: 'alpha-2024', page: 2, quote: undefined, blockId: undefined });
  });

  it('GradingNotesComponent loads, creates, and deletes grading-scoped notes and folders', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const notesStore: Array<Record<string, unknown>> = [
      { id: 'note-g1', slug: 'cohort-a', title: 'Cohort A', body_md: 'Initial', scope: 'grading', body_hash: 'h1', updated_at: '2026-12-30T10:00:00Z' },
    ];
    const foldersStore: Array<Record<string, unknown>> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const parsed = new URL(req.url, 'http://localhost');
      const fullUrl = parsed.pathname + parsed.search;
      const bodyText = req.method === 'GET' || req.method === 'DELETE' ? '' : await req.clone().text();
      const body = bodyText ? JSON.parse(bodyText) : undefined;
      calls.push({ method: req.method, url: fullUrl, body });

      if (req.method === 'GET' && parsed.pathname === '/api/notes') {
        expect(parsed.searchParams.get('scope')).toBe('grading');
        return jsonResponse(notesStore);
      }
      if (req.method === 'GET' && parsed.pathname === '/api/note-folders') {
        expect(parsed.searchParams.get('scope')).toBe('grading');
        return jsonResponse(foldersStore);
      }
      if (req.method === 'POST' && parsed.pathname === '/api/note-folders') {
        const created = { id: 'nf-1', parent_id: null, name: body.name, path: body.name, depth: 0, child_count: 0, direct_count: 0, total_count: 0, scope: body.scope };
        foldersStore.push(created);
        return jsonResponse(created);
      }
      if (req.method === 'PUT' && parsed.pathname.startsWith('/api/notes/')) {
        const slug = parsed.pathname.slice('/api/notes/'.length);
        const created = { id: `note-${slug}`, slug, title: body.title, body_md: body.body_md, scope: body.scope, body_hash: `h-${slug}`, updated_at: '2026-12-30T11:00:00Z' };
        notesStore.unshift(created);
        return jsonResponse(created);
      }
      if (req.method === 'DELETE' && parsed.pathname.startsWith('/api/notes/')) {
        const slug = parsed.pathname.slice('/api/notes/'.length);
        const idx = notesStore.findIndex((n) => n['slug'] === slug);
        if (idx >= 0) notesStore.splice(idx, 1);
        return jsonResponse({ deleted: true, ref: slug });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const paramMap$ = new BehaviorSubject(convertToParamMap({}));
    const navigate = vi.fn().mockResolvedValue(true);
    const destroyRef = new FakeDestroyRef();

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable() } },
        { provide: Router, useValue: { navigate } },
        { provide: EventsService, useFactory: () => new EventsService() },
        { provide: ApiService, useFactory: () => new ApiService() },
        { provide: ToastService, useFactory: () => new ToastService() },
        { provide: UnsavedNotesService, useFactory: () => new UnsavedNotesService() },
      ],
    });

    const comp = runInInjectionContext(injector, () => new GradingNotesComponent());
    flushEffects();
    await new Promise((r) => setTimeout(r, 10));

    expect(comp.notes().length).toBe(1);
    expect(comp.activeNoteSlug()).toBe('cohort-a');

    comp.newFolderName = 'Fall 2026';
    await comp.createNoteFolder();
    const folderPost = calls.find((c) => c.method === 'POST' && c.url === '/api/note-folders');
    expect(folderPost?.body).toMatchObject({ name: 'Fall 2026', scope: 'grading' });

    comp.newNoteTitle = 'Rubric Calibration';
    await comp.createSidebarNote();
    const notePut = calls.find((c) => c.method === 'PUT' && c.url.startsWith('/api/notes/'));
    expect(notePut?.body).toMatchObject({ title: 'Rubric Calibration', scope: 'grading', create_only: true });
    expect(comp.activeNoteSlug()).toBe('rubric-calibration');
    expect(navigate).toHaveBeenCalledWith(['/grading/notes', 'rubric-calibration'], { replaceUrl: true });

    await comp.deleteNoteFromSidebar('rubric-calibration');
    expect(comp.activeNoteSlug()).toBe('cohort-a');

    // Simulate external deletion of active note in another tab: reloadNotes keeps activeNoteSlug intact
    // so NotePaneComponent can display the "deleted elsewhere" recovery banner
    notesStore.length = 0;
    notesStore.push({ id: 'note-g2', slug: 'cohort-b', title: 'Cohort B', body_md: 'Next', scope: 'grading', body_hash: 'h2', updated_at: '2026-12-30T12:00:00Z' });
    await comp.reloadNotes();
    expect(comp.activeNoteSlug()).toBe('cohort-a');
    expect(comp.missingNoteSlug()).toBe('');

    // Closing the deleted-elsewhere banner advances to the next available grading note
    comp.onNotePaneClosed();
    expect(comp.activeNoteSlug()).toBe('cohort-b');
  });

  it('CiteModalComponent keeps grading scope label and hides Research payloads on 404 grading wikilinks', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    const destroyRef = new FakeDestroyRef();
    installRelativeRequest();

    globalThis.fetch = vi.fn(async () => jsonResponse({ error: 'reference not found' }, 404)) as unknown as typeof fetch;

    const cite = new CiteModalService();
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        { provide: CiteModalService, useValue: cite },
        { provide: ApiService, useFactory: () => new ApiService() },
        { provide: Router, useValue: { navigate: vi.fn() } },
        { provide: WorkspaceStateService, useValue: { customClaimTypes: () => [] } },
      ],
    });

    const modal = runInInjectionContext(injector, () => new CiteModalComponent());
    cite.openTarget('alpha-2024#p2', { scope: 'grading' });
    flushEffects();
    await new Promise((r) => setTimeout(r, 10));

    expect(modal.activeKind()).toBe('note');
    expect(modal.noteScope()).toBe('grading');
    expect(modal.note()).toBeNull();
    expect(modal.item()).toBeNull();
    expect(modal.source()).toBeNull();
    expect(modal.error()).toContain('not found');
  });

  it('NotePaneComponent in grading scope sends scope=grading on save and skips linked-sources', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const parsed = new URL(req.url, 'http://localhost');
      const bodyText = req.method === 'GET' ? '' : await req.clone().text();
      const body = bodyText ? JSON.parse(bodyText) : undefined;
      calls.push({ method: req.method, url: parsed.pathname + parsed.search, body });
      if (parsed.pathname === '/api/notes/g1/links') {
        return jsonResponse({ note_id: 'note-g1', outgoing: [], backlinks: [] });
      }
      if (req.method === 'PUT' && parsed.pathname === '/api/notes/g1') {
        return jsonResponse({ id: 'note-g1', slug: 'g1', title: body.title, body_md: body.body_md, scope: 'grading', body_hash: 'h2' });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const destroyRef = new FakeDestroyRef();
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        { provide: ElementRef, useValue: new ElementRef({ querySelector: () => null }) },
        { provide: EventsService, useFactory: () => new EventsService() },
        { provide: ApiService, useFactory: () => new ApiService() },
        { provide: ToastService, useFactory: () => new ToastService() },
        { provide: CiteModalService, useFactory: () => new CiteModalService() },
        { provide: WorkspaceStateService, useFactory: () => ({ online: () => true, defaultModel: () => '', customClaimTypes: () => [] }) },
        { provide: UnsavedNotesService, useFactory: () => new UnsavedNotesService() },
      ],
    });

    const pane = runInInjectionContext(injector, () => new NotePaneComponent());
    Object.defineProperty(pane, 'scope', { value: signal<'research' | 'grading'>('grading') });
    Object.defineProperty(pane, 'noteSlug', { value: signal('g1') });
    Object.defineProperty(pane, 'notes', {
      value: signal<Record<string, unknown>[]>([
        { id: 'note-g1', slug: 'g1', title: 'G1', body_md: 'hello', body_hash: 'h1', scope: 'grading' },
      ]),
    });
    flushEffects();
    await new Promise((r) => setTimeout(r, 10));

    expect(calls.some((c) => c.url.includes('/linked-sources'))).toBe(false);
    expect(calls.some((c) => c.url === '/api/notes/g1/links')).toBe(true);

    pane.onBodyChange('updated grading body');
    await pane.saveNow({ silent: true });
    const put = calls.find((c) => c.method === 'PUT' && c.url === '/api/notes/g1');
    expect(put?.body).toMatchObject({ body_md: 'updated grading body', scope: 'grading' });
  });

  it('TodoContainerComponent fetches metadata and todos strictly for its bound scope without research leak', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    const destroyRef = new FakeDestroyRef();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    const urls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const parsed = new URL(req.url, 'http://localhost');
      urls.push(parsed.pathname + parsed.search);
      if (parsed.pathname === '/api/note-todos') {
        return jsonResponse({ items: [], upcoming_days: 4, effective_days: 4, today: '2026-12-30' });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        { provide: Router, useValue: { navigate: vi.fn() } },
        { provide: EventsService, useFactory: () => new EventsService() },
        { provide: ApiService, useFactory: () => new ApiService() },
        { provide: ToastService, useFactory: () => new ToastService() },
        { provide: WorkspaceStateService, useFactory: () => ({ settings: () => ({ todo_upcoming_days: 4 }) }) },
      ],
    });

    const todo = runInInjectionContext(injector, () => new TodoContainerComponent());
    Object.defineProperty(todo, 'scope', { value: signal<'research' | 'grading'>('grading') });
    flushEffects();
    await new Promise((r) => setTimeout(r, 10));

    expect(urls.some((u) => u.includes('scope=research'))).toBe(false);
    expect(urls.some((u) => u.startsWith('/api/notes?') && u.includes('scope=grading'))).toBe(true);
    expect(urls.some((u) => u.startsWith('/api/note-folders?') && u.includes('scope=grading'))).toBe(true);
    expect(urls.some((u) => u.startsWith('/api/note-todos?') && u.includes('scope=grading'))).toBe(true);
  });

  it('gradingNotesMatcher matches /grading/notes and /grading/notes/:slug on one route', () => {
    const segs = (...parts: string[]) => parts.map((p) => new UrlSegment(p, {}));
    const rootMatch = gradingNotesMatcher(segs('grading', 'notes'));
    expect(rootMatch?.posParams).toEqual({});
    const slugMatch = gradingNotesMatcher(segs('grading', 'notes', 'cohort-1'));
    expect(slugMatch?.posParams?.['slug']?.path).toBe('cohort-1');
    expect(gradingNotesMatcher(segs('grading', 'rubrics'))).toBeNull();
    expect(gradingNotesMatcher(segs('grading', 'notes', 'a', 'b'))).toBeNull();
  });
});

describe('PDF Autoscale (Fit to available space)', () => {
  const origLocalStorage = (globalThis as Record<string, unknown>)['localStorage'];
  const origEventSource = (globalThis as Record<string, unknown>)['EventSource'];
  const origFetch = globalThis.fetch;

  afterEach(() => {
    (globalThis as Record<string, unknown>)['localStorage'] = origLocalStorage;
    (globalThis as Record<string, unknown>)['EventSource'] = origEventSource;
    globalThis.fetch = origFetch;
    restoreRequest();
  });

  it('computes fitted width cleanly for scroll and single-page layouts', () => {
    expect(parsePageAspectRatio('612 / 792')).toBeCloseTo(612 / 792, 5);
    expect(parsePageAspectRatio('invalid')).toBeCloseTo(8.5 / 11, 5);

    // Scroll layout fills available width minus padding and 4px border margin
    expect(
      computeAutoFitWidthPx({
        containerWidth: 900,
        containerHeight: 700,
        layout: 'scroll',
        aspectRatio: 8.5 / 11,
        padX: 32,
        padY: 32,
      }),
    ).toBe(864);

    // Single-page layout fits within both width and height
    expect(
      computeAutoFitWidthPx({
        containerWidth: 1200,
        containerHeight: 700,
        layout: 'page',
        aspectRatio: 0.75,
        padX: 32,
        padY: 32,
      }),
    ).toBe(Math.floor((700 - 32 - 4) * 0.75));

    // Narrow pane clamps to MIN_PDF_FIT_WIDTH_PX floor (200px)
    expect(
      computeAutoFitWidthPx({
        containerWidth: 180,
        containerHeight: 500,
        layout: 'scroll',
        aspectRatio: 0.75,
        padX: 32,
        padY: 32,
      }),
    ).toBe(200);
  });

  it('SourcePageStageComponent uses fitWidthPx when set and falls back to zoom otherwise', () => {
    const injector = Injector.create({ providers: [] });
    const stage = runInInjectionContext(injector, () => new SourcePageStageComponent());
    const zoomSig = signal(100);
    const fitSig = signal<number | null>(null);
    Object.defineProperty(stage, 'zoom', { value: zoomSig });
    Object.defineProperty(stage, 'fitWidthPx', { value: fitSig });
    expect(stage.stageWidthPx()).toBe(720);

    fitSig.set(945);
    expect(stage.stageWidthPx()).toBe(945);

    fitSig.set(null);
    zoomSig.set(125);
    expect(stage.stageWidthPx()).toBe(900);
  });

  it('SourceViewerComponent defaults autoFit on, persists toggle, locks zoom when turning off, and disables autoFit on manual zoom', () => {
    const storage = new Map<string, string>();
    (globalThis as Record<string, unknown>)['localStorage'] = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    const { effectScheduler } = createTestEffectScheduler();
    const destroyRef = new FakeDestroyRef();
    installRelativeRequest();

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        { provide: EventsService, useFactory: () => new EventsService() },
        { provide: ApiService, useFactory: () => new ApiService() },
        { provide: ToastService, useFactory: () => new ToastService() },
        { provide: GlobalSearchService, useFactory: () => ({ docEmbeddings: () => false }) },
        { provide: WorkspaceStateService, useFactory: () => ({ settings: () => ({}) }) },
      ],
    });

    const viewer = runInInjectionContext(injector, () => new SourceViewerComponent());
    expect(viewer.autoFit()).toBe(true);
    expect(viewer.zoom()).toBe(DEFAULT_PDF_ZOOM);

    // Simulate a 900px-wide container -> fitWidthPx = 864 -> displayZoom = 120%
    viewer.pdfContainerSize.set({ width: 900, height: 700, padX: 32, padY: 32 });
    expect(viewer.fitWidthPx()).toBe(864);
    expect(viewer.displayZoom()).toBe(Math.round((864 / PDF_BASE_WIDTH_PX) * 100));

    // Stepping zoom from auto-fit turns autoFit OFF and steps from displayZoom (120 + 10 = 130)
    viewer.stepZoom(1);
    expect(viewer.autoFit()).toBe(false);
    expect(storage.get(PDF_AUTOFIT_STORAGE_KEY)).toBe('0');
    expect(viewer.zoom()).toBe(130);
    expect(viewer.fitWidthPx()).toBeNull();
    expect(viewer.displayZoom()).toBe(130);

    // Turning autoFit back ON restores fitted width and persists '1'
    viewer.toggleAutoFit();
    expect(viewer.autoFit()).toBe(true);
    expect(storage.get(PDF_AUTOFIT_STORAGE_KEY)).toBe('1');
    expect(viewer.fitWidthPx()).toBe(864);
    expect(viewer.displayZoom()).toBe(120);

    // Turning autoFit OFF via toggle locks current fitted zoom (120%) without jumping back to 130%
    viewer.toggleAutoFit();
    expect(viewer.autoFit()).toBe(false);
    expect(viewer.zoom()).toBe(120);
    expect(storage.get(PDF_ZOOM_STORAGE_KEY)).toBe('120');

    // A fresh viewer instance reads persisted autoFit = false from localStorage
    const viewer2 = runInInjectionContext(injector, () => new SourceViewerComponent());
    expect(viewer2.autoFit()).toBe(false);
    expect(viewer2.zoom()).toBe(120);

    // Narrow pane (<50% displayZoom): zooming out must be a no-op (not invert and zoom IN to 50%)
    viewer.toggleAutoFit(); // back ON
    viewer.pdfContainerSize.set({ width: 320, height: 700, padX: 32, padY: 32 });
    expect(viewer.displayZoom()).toBeLessThan(50);
    viewer.stepZoom(-1);
    expect(viewer.autoFit()).toBe(true);

    // Mixed-orientation PDF in single-page layout uses per-page aspect ratio
    viewer.pdfContainerSize.set({ width: 1200, height: 700, padX: 32, padY: 32 });
    viewer.pdfLayout.set('page');
    viewer.pageAspectRatios.set({ 1: 11 / 8.5, 2: 8.5 / 11 });
    viewer.page.set(1);
    const landscapeFit = viewer.fitWidthPx()!;
    viewer.page.set(2);
    const portraitFit = viewer.fitWidthPx()!;
    expect(landscapeFit).toBeGreaterThan(portraitFit);
    expect(portraitFit).toBe(Math.floor((700 - 32 - 4) * (8.5 / 11)));
  });
});

import '@angular/compiler';
import { ElementRef, Injector, runInInjectionContext, signal } from '@angular/core';
import { ActivatedRoute, Router, UrlSegment, convertToParamMap } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gradingNotesMatcher } from '../app.routes';
import { GradingNotesComponent } from '../features/grading/grading-notes.component';
import { NotePaneComponent } from '../features/synth/note-pane.component';
import { ChatPanelComponent } from '../shared/chat-panel.component';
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
import {
  DRAFT_CHAT_ID,
  hasAnyGradingScope,
  hasResearchScope,
  parseScope,
  serializeScope,
} from './chat-scope';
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

  it('parseScope and serializeScope handle manuscripts and search_library while preserving Synth compatibility', () => {
    const empty = parseScope({});
    expect(empty.manuscripts).toEqual([]);
    expect(empty.search_library).toBe(false);
    expect(serializeScope(empty)).toEqual({});
    expect(hasResearchScope(empty)).toBe(false);
    expect(hasAnyGradingScope(empty)).toBe(false);

    const synthScope = parseScope({ collections: ['Methods'], sources: ['src-1'] });
    expect(serializeScope(synthScope)).toEqual({ collections: ['Methods'], sources: ['src-1'] });
    expect('manuscripts' in serializeScope(synthScope)).toBe(false);
    expect('search_library' in serializeScope(synthScope)).toBe(false);
    expect(hasResearchScope(synthScope)).toBe(true);
    expect(hasAnyGradingScope(synthScope)).toBe(true);

    const gradingScope = parseScope({
      manuscripts: ['ms-1', 'ms-2'],
      search_library: true,
      note_ids: ['note-g2'],
    });
    expect(gradingScope.manuscripts).toEqual(['ms-1', 'ms-2']);
    expect(gradingScope.search_library).toBe(true);
    expect(hasResearchScope(gradingScope)).toBe(false);
    expect(hasAnyGradingScope(gradingScope)).toBe(true);
    expect(serializeScope(gradingScope)).toEqual({
      manuscripts: ['ms-1', 'ms-2'],
      search_library: true,
      note_ids: ['note-g2'],
    });
  });

  it('GradingNotesStore supports comparison chat across manuscripts and research sources, plus grading note actions', async () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    const notesStore: Array<Record<string, unknown>> = [
      { id: 'note-g1', slug: 'cohort-a', title: 'Cohort A', body_md: 'Initial', scope: 'grading', body_hash: 'h1' },
      { id: 'note-g2', slug: 'cohort-b', title: 'Cohort B', body_md: 'Second', scope: 'grading', body_hash: 'h2' },
    ];
    const chatsStore: Array<Record<string, unknown>> = [
      {
        id: 'chat-g-old',
        kind: 'grading',
        title: 'Previous comparison',
        scope: { manuscripts: ['ms-1'] },
        note_id: 'note-g2',
        messages: [],
      },
    ];
    const dossiersFixture = [
      { source_id: 'ms-1', slug: 'thesis-v1', title: 'Thesis Draft 1', doc_type: 'thesis', draft_label: 'v1' },
      { source_id: 'ms-2', slug: 'thesis-v2', title: 'Thesis Draft 2', doc_type: 'thesis', draft_label: 'v2' },
    ];
    const collectionsFixture = [{ id: 'col-1', name: 'Methods', path: 'Methods' }];
    const sourcesFixture = [{ id: 'src-1', slug: 'smith-2024', title: 'Smith 2024', kind: 'paper' }];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const parsed = new URL(req.url, 'http://localhost');
      const fullUrl = parsed.pathname + parsed.search;
      const bodyText = req.method === 'GET' || req.method === 'DELETE' ? '' : await req.clone().text();
      const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : undefined;
      calls.push({ method: req.method, url: fullUrl, body });

      if (req.method === 'GET' && parsed.pathname === '/api/notes') return jsonResponse(notesStore);
      if (req.method === 'GET' && parsed.pathname === '/api/note-folders') return jsonResponse([]);
      if (req.method === 'GET' && parsed.pathname === '/api/chats') {
        expect(parsed.searchParams.get('kind')).toBe('grading');
        return jsonResponse(chatsStore);
      }
      if (req.method === 'GET' && parsed.pathname === '/api/dossiers') return jsonResponse(dossiersFixture);
      if (req.method === 'GET' && parsed.pathname === '/api/collections') return jsonResponse(collectionsFixture);
      if (req.method === 'GET' && parsed.pathname === '/api/sources') return jsonResponse(sourcesFixture);
      if (req.method === 'GET' && parsed.pathname === '/api/reviews') return jsonResponse([]);
      if (req.method === 'GET' && parsed.pathname === '/api/synthesis/clusters') return jsonResponse([]);
      if (req.method === 'GET' && parsed.pathname === '/api/studies') return jsonResponse([]);

      if (req.method === 'POST' && parsed.pathname === '/api/chats') {
        const created = {
          id: 'chat-g-new',
          kind: body?.['kind'],
          title: body?.['title'],
          scope: body?.['scope'] ?? {},
          note_id: body?.['note_id'] ?? null,
          model: body?.['model'] ?? '',
          thinking: body?.['thinking'] ?? '',
          messages: [],
        };
        chatsStore.unshift(created);
        return jsonResponse(created);
      }
      if (req.method === 'POST' && parsed.pathname === '/api/chats/chat-g-new/turn') {
        const updated = {
          ...chatsStore[0],
          messages: [
            { role: 'user', content: body?.['content'] },
            { role: 'assistant', content: 'Comparison table between Thesis Draft 1, Thesis Draft 2, and Smith 2024.' },
          ],
        };
        chatsStore[0] = updated;
        return jsonResponse(updated);
      }
      if (req.method === 'PATCH' && parsed.pathname.startsWith('/api/chats/')) {
        const id = parsed.pathname.slice('/api/chats/'.length);
        const existing = chatsStore.find((c) => c['id'] === id) ?? { id };
        const updated = { ...existing, ...body };
        return jsonResponse(updated);
      }
      if (req.method === 'POST' && parsed.pathname.endsWith('/append')) {
        const ref = parsed.pathname.slice('/api/notes/'.length, -'/append'.length);
        const updated = { id: 'note-g1', slug: ref, title: 'Cohort A', body_md: `Initial\n\n${body?.['text']}`, scope: body?.['scope'] };
        return jsonResponse(updated);
      }
      if (req.method === 'PUT' && parsed.pathname.startsWith('/api/notes/')) {
        const slug = parsed.pathname.slice('/api/notes/'.length);
        const created = {
          id: `note-${slug}`,
          slug,
          title: body?.['title'],
          body_md: body?.['body_md'],
          scope: body?.['scope'],
          body_hash: `h-${slug}`,
        };
        notesStore.unshift(created);
        return jsonResponse(created);
      }
      return jsonResponse([]);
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
    const store = comp.store;
    flushEffects();
    await new Promise((r) => setTimeout(r, 15));

    // Initial load fetches grading notes, grading chats, dossiers, and research scope lists
    expect(store.notes()).toHaveLength(2);
    expect(store.chats()).toHaveLength(1);
    expect(store.dossiers()).toHaveLength(2);
    expect(store.collections()).toHaveLength(1);
    expect(store.sources()).toHaveLength(1);
    expect(store.stageView()).toBe('note');

    // Starting a blank comparison chat auto-attaches active grading note and opens Split view
    await store.createBlankChat();
    expect(store.activeChatId()).toBe(DRAFT_CHAT_ID);
    expect(store.stageView()).toBe('split');
    expect(store.primaryNoteSlug()).toBe('cohort-a');

    // Toggle manuscripts + All research + specific research collections/sources + extra grading note
    await store.toggleScopeManuscript(dossiersFixture[0]);
    await store.toggleScopeManuscript(dossiersFixture[1]);
    expect(store.activeScope().manuscripts).toEqual(['ms-1', 'ms-2']);

    await store.toggleAllResearch();
    expect(store.activeScope().search_library).toBe(true);

    // Selecting a specific collection/source replaces search_library with explicit filters
    await store.toggleScopeCollection('Methods');
    await store.toggleScopeSource(sourcesFixture[0]);
    expect(store.activeScope().search_library).toBe(false);
    expect(store.activeScope().collections).toEqual(['Methods']);
    expect(store.activeScope().sources).toEqual(['src-1']);

    await store.toggleAttachedNote(notesStore[1]);
    expect(store.allAttachedNoteSlugs()).toEqual(['cohort-a', 'cohort-b']);

    // Sending first turn creates a kind='grading' chat with combined scope and runs turn with propose=false
    await store.onSendTurn({
      content: 'Compare methods across drafts against Smith 2024',
      model: 'openai/gpt-5',
      thinking: 'medium',
      stance: 'discuss',
      propose: true, // ignored — grading comparison chat forces propose: false
      fullSource: false,
      searchLibrary: false,
      libraryCollections: [],
      librarySources: [],
      linkedRefs: [],
      includeCurrentPage: false,
      contextPages: [],
      includeAnnotations: false,
      selectedAnnotationIds: null,
    });

    const createCall = calls.find((c) => c.method === 'POST' && c.url === '/api/chats');
    expect(createCall?.body).toMatchObject({
      kind: 'grading',
      note_id: 'note-g1',
      scope: {
        manuscripts: ['ms-1', 'ms-2'],
        collections: ['Methods'],
        sources: ['src-1'],
        note_ids: ['note-g2'],
      },
    });

    const turnCall = calls.find((c) => c.method === 'POST' && c.url === '/api/chats/chat-g-new/turn');
    expect(turnCall?.body).toMatchObject({
      content: 'Compare methods across drafts against Smith 2024',
      propose: false,
      note_slug: 'cohort-a',
      note_slugs: ['cohort-a', 'cohort-b'],
    });
    expect(store.activeChatId()).toBe('chat-g-new');

    // → Note appends strictly in scope='grading'
    await store.onSendToNote('Key comparison takeaway');
    const appendCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/append'));
    expect(appendCall?.body).toMatchObject({ text: 'Key comparison takeaway', scope: 'grading' });
    expect(store.stageView()).toBe('split');

    // + New Note creates a grading-scoped note and attaches it
    store.openCreateNoteFromReply('Summary comparison table');
    store.newNoteFromReplyTitle = 'Draft Comparison Summary';
    await store.submitCreateNoteFromReply();
    const putCall = calls.find((c) => c.method === 'PUT' && c.url === '/api/notes/draft-comparison-summary');
    expect(putCall?.body).toMatchObject({
      title: 'Draft Comparison Summary',
      body_md: 'Summary comparison table',
      scope: 'grading',
      create_only: true,
    });
    expect(store.activeNoteSlug()).toBe('draft-comparison-summary');
    expect(store.stageView()).toBe('split');
    expect(navigate).toHaveBeenCalledWith(['/grading/notes', 'draft-comparison-summary'], { replaceUrl: true });

    // Selecting a saved chat with a different primary note syncs route navigation and clears missingNoteSlug
    store.missingNoteSlug.set('old-missing');
    await store.selectChat('chat-g-old');
    expect(store.activeNoteSlug()).toBe('cohort-b');
    expect(store.missingNoteSlug()).toBe('');
    expect(navigate).toHaveBeenCalledWith(['/grading/notes', 'cohort-b'], { replaceUrl: true });
  });

  it('ChatPanelComponent in grading mode hides +Link, disables options badge, enables /viz, and shows viz: Refine chips only', () => {
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    globalThis.fetch = vi.fn(async () => jsonResponse({})) as unknown as typeof fetch;

    const destroyRef = new FakeDestroyRef();
    const api = new ApiService();
    const toast = new ToastService();
    const citeModal = new CiteModalService();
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
    const panel = runInInjectionContext(
      Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef),
          { provide: ApiService, useValue: api },
          { provide: CiteModalService, useValue: citeModal },
          { provide: EventsService, useValue: events },
          { provide: WorkspaceStateService, useValue: ws },
          { provide: ToastService, useValue: toast },
        ],
      }),
      () => new ChatPanelComponent(),
    );

    Object.defineProperty(panel, 'mode', { value: signal<'reader' | 'synth' | 'manuscript' | 'grading'>('grading') });
    Object.defineProperty(panel, 'searchLibrary', { value: signal(true) });
    Object.defineProperty(panel, 'propose', { value: signal(true) });
    Object.defineProperty(panel, 'linkedRefs', { value: signal(['viz:cohort-cmp', 'alpha-2024', 'notes/rubric']) });

    expect(panel.showLinkButton()).toBe(false);
    expect(panel.activeOptionsCount()).toBe(0);
    expect(panel.slashModes().some((m) => m.key === 'viz')).toBe(true);
    expect(panel.slashModes().some((m) => m.key === 'compact')).toBe(true);
    expect(panel.visibleLinkedRefs()).toEqual(['viz:cohort-cmp']);
    expect(panel.composerPlaceholder()).toContain('/viz subagent');

    destroyRef.destroy();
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

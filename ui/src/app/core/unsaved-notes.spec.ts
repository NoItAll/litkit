import '@angular/compiler';
import { Location } from '@angular/common';
import {
  DestroyRef,
  ElementRef,
  Injector,
  runInInjectionContext,
  ɵAfterRenderManager,
  ɵChangeDetectionScheduler,
  ɵEffectScheduler,
} from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HighlightsPaneComponent } from '../features/synth/highlights-pane.component';
import { NotePaneComponent } from '../features/synth/note-pane.component';
import { SynthComponent } from '../features/synth/synth.component';
import { NoteVersionsPanelComponent } from '../shared/note-versions-panel.component';
import { ApiService } from './api.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { GlobalSearchService } from './global-search.service';
import { ToastService } from './toast.service';
import { UnsavedNotesService, retryBackoffMs } from './unsaved-notes.service';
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

function restoreRequest(): void {
  (globalThis as Record<string, unknown>)['Request'] = OrigRequest;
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function baseAngularProviders(destroyRef: DestroyRef) {
  return [
    { provide: DestroyRef, useValue: destroyRef },
    { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
    { provide: ɵEffectScheduler, useValue: { add: () => {}, flush: () => {}, remove: () => {} } },
    {
      provide: ɵAfterRenderManager,
      useValue: { impl: { register: () => ({ destroy: () => {} }) }, execute: () => {} },
    },
  ];
}

describe('UnsavedNotesService (U4-2)', () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  const origES = globalThis.EventSource;
  let destroyRef: FakeDestroyRef;

  beforeEach(() => {
    installRelativeRequest();
    vi.useFakeTimers();
    destroyRef = new FakeDestroyRef();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    (globalThis as Record<string, unknown>)['document'] = {
      hidden: false,
      activeElement: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });

  afterEach(() => {
    destroyRef.destroy();
    restoreRequest();
    vi.useRealTimers();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['document'] = origDoc;
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    vi.restoreAllMocks();
  });

  function createService(fetchImpl: typeof fetch) {
    globalThis.fetch = fetchImpl;
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: ApiService, useClass: ApiService, deps: [] },
        { provide: EventsService, useClass: EventsService, deps: [] },
        { provide: UnsavedNotesService, useClass: UnsavedNotesService, deps: [] },
      ],
    });
    const events = injector.get(EventsService);
    const unsaved = injector.get(UnsavedNotesService);
    return { events, unsaved };
  }

  it('computes exponential backoff capped at 30s', () => {
    expect(retryBackoffMs(0)).toBe(2000);
    expect(retryBackoffMs(1)).toBe(4000);
    expect(retryBackoffMs(2)).toBe(8000);
    expect(retryBackoffMs(3)).toBe(16000);
    expect(retryBackoffMs(4)).toBe(30000);
    expect(retryBackoffMs(10)).toBe(30000);
  });

  it('retries failed note draft with backoff and clears draft on success', async () => {
    let attempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      attempts += 1;
      const req = input instanceof Request ? input : new Request(input, init);
      const body = (await req.json()) as Record<string, unknown>;
      expect(body['expected_hash']).toBe('hash-1');
      if (attempts === 1) {
        return jsonResponse({ error: 'disk full' }, 500);
      }
      return jsonResponse({
        id: 'note-1',
        slug: 'my-note',
        title: body['title'],
        body_md: body['body_md'],
        body_hash: 'hash-2',
      });
    });

    const { unsaved } = createService(fetchMock as unknown as typeof fetch);
    unsaved.setDraft('my-note', {
      title: 'My Note',
      body_md: 'Unsaved paragraph',
      baseHash: 'hash-1',
      error: 'initial error',
    });

    expect(unsaved.has('my-note')).toBe(true);
    expect(unsaved.pendingCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(2000);
    expect(attempts).toBe(1);
    expect(unsaved.get('my-note')?.retryCount).toBe(1);
    expect(unsaved.get('my-note')?.error).toBe('disk full');

    await vi.advanceTimersByTimeAsync(4000);
    expect(attempts).toBe(2);
    expect(unsaved.has('my-note')).toBe(false);
    expect(unsaved.lastSavedNote()?.['body_hash']).toBe('hash-2');
  });

  it('stops auto-retrying and flags conflict on HTTP 409', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: 'note was modified since you loaded it', conflict: true }, 409),
    );
    const { unsaved } = createService(fetchMock as unknown as typeof fetch);
    unsaved.setDraft('my-note', {
      title: 'My Note',
      body_md: 'Local draft',
      baseHash: 'old-hash',
      error: 'offline',
    });

    const ok = await unsaved.retrySlug('my-note');
    expect(ok).toBe(false);
    expect(unsaved.get('my-note')?.conflict).toBe(true);
    expect(unsaved.get('my-note')?.deletedElsewhere).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('handles network rejection without throwing and retries on reconnect', async () => {
    let online = false;
    const fetchMock = vi.fn(async () => {
      if (!online) throw new TypeError('Failed to fetch');
      return jsonResponse({ id: 'note-1', slug: 'my-note', title: 'T', body_md: 'B', body_hash: 'h2' });
    });

    const { unsaved } = createService(fetchMock as unknown as typeof fetch);
    unsaved.setDraft(
      'my-note',
      { title: 'T', body_md: 'B', baseHash: 'h1', error: 'offline' },
      { scheduleRetry: false },
    );

    expect(await unsaved.retrySlug('my-note')).toBe(false);
    expect(unsaved.get('my-note')?.error).toContain('Failed to fetch');

    online = true;
    await unsaved.retryAllNow();
    expect(unsaved.has('my-note')).toBe(false);
    expect(unsaved.lastSavedNote()?.['body_hash']).toBe('h2');
  });

  it('serializes concurrent saveNote calls for the same slug without triggering a self-collision 409', async () => {
    const seenHashes: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let call = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      call += 1;
      const req = input as Request;
      const body = (await req.json()) as Record<string, unknown>;
      seenHashes.push(String(body['expected_hash'] ?? ''));
      if (call === 1) {
        await firstGate;
        return jsonResponse({ id: 'n1', slug: 'race-note', title: body['title'], body_md: body['body_md'], body_hash: 'h2' });
      }
      return jsonResponse({ id: 'n1', slug: 'race-note', title: body['title'], body_md: body['body_md'], body_hash: 'h3' });
    });

    const { unsaved } = createService(fetchMock as unknown as typeof fetch);
    const p1 = unsaved.saveNote('race-note', { title: 'T', body_md: 'v1', expectedHash: 'h1' });
    // Second save while first PUT is in flight queues a follow-up instead of firing a concurrent PUT with stale h1
    const p2 = unsaved.saveNote('race-note', { title: 'T', body_md: 'v2', expectedHash: 'h1' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(seenHashes).toEqual(['h1', 'h2']);
    expect(unsaved.has('race-note')).toBe(false);
  });

  it('stops retrying on HTTP 401 and bails out of retries while signed out', async () => {
    let status = 401;
    const fetchMock = vi.fn(async () =>
      status === 401
        ? jsonResponse({ error: 'authentication required' }, 401)
        : jsonResponse({ id: 'n1', slug: 'auth-note', title: 'T', body_md: 'B', body_hash: 'h2' }),
    );
    const { unsaved } = createService(fetchMock as unknown as typeof fetch);

    const res = await unsaved.saveNote('auth-note', { title: 'T', body_md: 'B', expectedHash: 'h1' });
    expect(res.ok).toBe(false);
    expect(unsaved.has('auth-note')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // No retry timer fires and explicit retry helpers bail while signed out
    await vi.advanceTimersByTimeAsync(60_000);
    await unsaved.retryAllNow();
    expect(await unsaved.retrySlug('auth-note')).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After signing back in, retryAllNow succeeds and clears draft
    status = 200;
    (unsaved as unknown as { api: ApiService }).api.clearSignedOut();
    await unsaved.retryAllNow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(unsaved.has('auth-note')).toBe(false);
  });

  it('does not schedule a retry timer on network catch when already signed out', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('offline');
    });
    const { unsaved } = createService(fetchMock as unknown as typeof fetch);
    (unsaved as unknown as { api: ApiService }).api.signedOut.set(true);

    const res = await unsaved.saveNote('net-signedout', { title: 'T', body_md: 'B', expectedHash: 'h1' });
    expect(res.ok).toBe(false);
    expect(unsaved.get('net-signedout')?.error).toBe('offline');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('NotePaneComponent, NoteVersionsPanelComponent, HighlightsPaneComponent & SynthComponent (Wave 5A-2)', () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  const origES = globalThis.EventSource;
  const origHistory = (globalThis as Record<string, unknown>)['history'];
  let destroyRef: FakeDestroyRef;

  beforeEach(() => {
    installRelativeRequest();
    destroyRef = new FakeDestroyRef();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    (globalThis as Record<string, unknown>)['history'] = { state: {} };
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
    restoreRequest();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['document'] = origDoc;
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    (globalThis as Record<string, unknown>)['history'] = origHistory;
    vi.restoreAllMocks();
  });

  function makeNotePane(fetchImpl: typeof fetch) {
    globalThis.fetch = fetchImpl;
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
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
    return {
      pane,
      toast: injector.get(ToastService),
      unsaved: injector.get(UnsavedNotesService),
    };
  }

  it('U4-2 & U4-4: catches network error on save without sticking in Saving…, persists draft, and handles 409 conflict actions', async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    let mode: 'throw' | 'conflict' | 'ok' = 'throw';
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      const body = req.method === 'PUT' || req.method === 'POST' ? ((await req.json()) as Record<string, unknown>) : undefined;
      calls.push({ url, method: req.method, body });
      if (url === '/api/notes/alpha/linked-sources') return jsonResponse([]);
      if (url === '/api/notes/alpha/links') return jsonResponse({ outgoing: [], backlinks: [] });
      if (req.method === 'GET' && url === '/api/notes/alpha') {
        return jsonResponse({ id: 'n1', slug: 'alpha', title: 'Alpha Server', body_md: 'From B', body_hash: 'h-server' });
      }
      if (req.method === 'PUT' && body?.['create_only']) {
        return jsonResponse({ id: 'n2', slug: 'alpha-copy', title: body['title'], body_md: body['body_md'], body_hash: 'h-copy' });
      }
      if (mode === 'throw') throw new TypeError('NetworkError');
      if (mode === 'conflict' && body?.['expected_hash']) {
        return jsonResponse({ error: 'note was modified since you loaded it', conflict: true }, 409);
      }
      return jsonResponse({ id: 'n1', slug: 'alpha', title: body?.['title'] || 'Alpha', body_md: body?.['body_md'], body_hash: 'h-new' });
    });

    const { pane, unsaved, toast } = makeNotePane(fetchMock as unknown as typeof fetch);
    const internals = pane as unknown as {
      loadedSlug: string;
      loadedBodyHash: string;
      slugHashes: Map<string, string>;
      lastKnownServerTitle: string;
      performSave: (slug: string, t: string, b: string, opts?: { silent?: boolean; force?: boolean }) => Promise<void>;
    };
    internals.loadedSlug = 'alpha';
    internals.loadedBodyHash = 'h-init';
    internals.slugHashes.set('alpha', 'h-init');
    internals.lastKnownServerTitle = 'Alpha';
    pane.editTitle.set('Alpha');
    pane.editBody.set('Draft text');
    pane.dirty.set(true);

    // 1. Offline / thrown fetch error: never stuck saving, persists to UnsavedNotesService, toasts error
    await pane.saveNow({ silent: true });
    expect(pane.saving()).toBe(false);
    expect(unsaved.get('alpha')?.body_md).toBe('Draft text');
    expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);
    unsaved.clearDraft('alpha');

    // 2. HTTP 409 conflict: sets conflict draft and allows Keep both (create_only: true + reload)
    mode = 'conflict';
    pane.editBody.set('Local edit');
    await internals.performSave('alpha', 'Alpha', 'Local edit', { silent: true });
    expect(unsaved.get('alpha')?.conflict).toBe(true);

    await pane.resolveConflictKeepBoth();
    const createCall = calls.find((c) => c.method === 'PUT' && c.body?.['create_only'] === true);
    expect(createCall).toBeTruthy();
    expect(createCall?.body?.['body_md']).toBe('Local edit');
    expect(unsaved.has('alpha')).toBe(false);

    // 3. Keep mine force-saves without expected_hash
    internals.slugHashes.set('alpha', 'h-stale');
    pane.editBody.set('My forced text');
    await pane.resolveConflictKeepMine();
    const lastPut = [...calls].reverse().find((c) => c.method === 'PUT' && c.url === '/api/notes/alpha');
    expect(lastPut?.body?.['expected_hash']).toBeUndefined();
    expect(lastPut?.body?.['body_md']).toBe('My forced text');
  });

  it('U4-3 & U4-9: createFirstNote sends create_only=true and empty title while typing does not inject slug', async () => {
    const putBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (req.method === 'PUT') {
        const body = (await req.json()) as Record<string, unknown>;
        putBodies.push(body);
        return jsonResponse({ id: 'n1', slug: 'note-1', title: body['title'] || 'Original Title', body_md: body['body_md'], body_hash: 'h1' });
      }
      if (url.endsWith('/linked-sources')) return jsonResponse([]);
      if (url.endsWith('/links')) return jsonResponse({ outgoing: [], backlinks: [] });
      return jsonResponse({});
    });

    const { pane } = makeNotePane(fetchMock as unknown as typeof fetch);
    pane.firstNoteTitle = 'Weekly Supervision';
    await pane.createFirstNote();
    expect(putBodies[0]?.['create_only']).toBe(true);

    // Clear title while focused -> sends empty string (server preserves old title), does not overwrite with slug
    const internals = pane as unknown as { loadedSlug: string; lastKnownServerTitle: string };
    internals.loadedSlug = 'note-1';
    internals.lastKnownServerTitle = 'Original Title';
    pane.onTitleFocus();
    pane.onTitleChange('');
    await pane.saveNow({ silent: true });
    expect(putBodies[1]?.['title']).toBe('');
    expect(pane.editTitle()).toBe('');

    // On blur with empty title -> falls back to lastKnownServerTitle
    pane.onTitleBlur();
    expect(pane.editTitle()).toBe('Original Title');
  });

  it('U4-19: Extract claim creates verified quotes from point-check receipts and links backing fn- items', async () => {
    const quotePosts: Array<Record<string, unknown>> = [];
    const itemPosts: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      const body = (await req.json()) as Record<string, unknown>;
      if (url === '/api/quotes') {
        quotePosts.push(body);
        return jsonResponse({ id: 'q-verified-1' });
      }
      if (url === '/api/knowledge/items') {
        itemPosts.push(body);
        return jsonResponse({ id: 'sf-extracted-1' });
      }
      return jsonResponse({});
    });

    const { pane } = makeNotePane(fetchMock as unknown as typeof fetch);
    const mark = {
      text: 'Treatment accelerates recovery by 22%.',
      mark: 'supported',
      why: 'Matches [[fn-abc12345]] verbatim.',
      quotes: [
        { source_id: 'src-1', slug: 'trial-2025', quote: '22% faster recovery in the treatment arm', page: 3 },
      ],
    };

    pane.openExtractForm(0, mark);
    expect(pane.markEvidenceSummary(mark)).toContain('1 quote');
    expect(pane.markEvidenceSummary(mark)).toContain('1 backing finding');

    await pane.submitExtractedClaim(0, mark);
    expect(quotePosts).toHaveLength(1);
    expect(quotePosts[0]?.['source_id']).toBe('src-1');
    expect(quotePosts[0]?.['text']).toBe('22% faster recovery in the treatment arm');
    expect(quotePosts[0]?.['verify_verbatim']).toBe(true);

    expect(itemPosts).toHaveLength(1);
    expect(itemPosts[0]?.['quote_ids']).toEqual(['q-verified-1']);
    expect(itemPosts[0]?.['supports']).toEqual(['fn-abc12345']);
    expect(pane.createdFromMark()[0]).toBe('sf-extracted-1');
  });

  it('U4-8: NoteVersionsPanel defaults saveBeforeRestore to true with a prefilled snapshot name', () => {
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: ApiService, useClass: ApiService, deps: [] },
        { provide: ToastService, useClass: ToastService, deps: [] },
      ],
    });
    const panel = runInInjectionContext(injector, () => new NoteVersionsPanelComponent());
    panel.openRestore({
      id: 'v1',
      note_id: 'n1',
      version_no: 2,
      name: 'Draft v2',
      description: '',
      title: 'Note',
      body_md: 'Old body',
      body_hash: 'h',
      created_at: '2026-01-01T00:00:00Z',
    });
    expect(panel.saveBeforeRestore()).toBe(true);
    expect(panel.restoreSaveName).toBe('Before restoring v2');
  });

  it('U4-10: HighlightsPane auto-saves edited highlight note when switching highlights or unmounting', async () => {
    const patches: Array<{ url: string; note: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const body = (await req.json()) as Record<string, unknown>;
      patches.push({ url: new URL(req.url).pathname, note: body['note'] });
      return jsonResponse({ id: 'ann-1', note: body['note'] });
    }) as unknown as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: ApiService, useClass: ApiService, deps: [] },
        { provide: ToastService, useClass: ToastService, deps: [] },
      ],
    });
    const hl = runInInjectionContext(injector, () => new HighlightsPaneComponent());

    hl.startEditAnnotation({ id: 'ann-1', note: 'Old note' });
    hl.editingAnnNote = 'Updated thought on highlight 1';
    hl.startEditAnnotation({ id: 'ann-2', note: '' });
    await new Promise((r) => setTimeout(r, 10));

    expect(patches.some((p) => p.url === '/api/annotations/ann-1' && p.note === 'Updated thought on highlight 1')).toBe(true);

    hl.editingAnnNote = 'Thought on highlight 2 before close';
    hl.ngOnDestroy();
    await new Promise((r) => setTimeout(r, 10));

    expect(patches.some((p) => p.url === '/api/annotations/ann-2' && p.note === 'Thought on highlight 2 before close')).toBe(true);
  });

  it('U4-3, U4-23, U4-24, U4-26: SynthComponent handles create_only, notes load error, rapid scope toggles, missing URL targets, and chat auto-title/rename', async () => {
    const patchScopes: Array<Record<string, unknown>> = [];
    const patchTitles: string[] = [];
    const deletedNoteUrls: string[] = [];
    let notesShouldFail = true;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (url === '/api/notes' && req.method === 'GET') {
        if (notesShouldFail) return jsonResponse({ error: 'database unavailable' }, 500);
        return jsonResponse([{ id: 'n1', slug: 'real-note', title: 'Real Note', body_md: 'hi', body_hash: 'h1' }]);
      }
      if (url.startsWith('/api/notes/') && req.method === 'DELETE') {
        deletedNoteUrls.push(url);
        return jsonResponse({ deleted: true });
      }
      if (url.startsWith('/api/notes/') && req.method === 'PUT') {
        const body = (await req.json()) as Record<string, unknown>;
        return jsonResponse({ id: 'n2', slug: 'new-note', title: body['title'], body_md: '', body_hash: 'h2', create_only_echo: body['create_only'] });
      }
      if (url === '/api/chats' && req.method === 'GET') {
        return jsonResponse([{ id: 'chat-1', title: patchTitles[patchTitles.length - 1] ?? 'Synth session', scope: {}, messages: [] }]);
      }
      if (url === '/api/chats/chat-1' && req.method === 'PATCH') {
        const body = (await req.json()) as Record<string, unknown>;
        if (body['scope']) patchScopes.push(body['scope'] as Record<string, unknown>);
        if (typeof body['title'] === 'string') patchTitles.push(body['title']);
        return jsonResponse({ id: 'chat-1', title: body['title'] ?? 'Synth session', scope: body['scope'] ?? {}, messages: [] });
      }
      if (url === '/api/chats/chat-1/turn' && req.method === 'POST') {
        return jsonResponse({
          id: 'chat-1',
          title: 'Synth session',
          scope: {},
          messages: [
            { role: 'user', content: '/devil Does sleep spindle density predict recall?' },
            { role: 'assistant', content: 'Evidence is mixed.' },
          ],
        });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    const paramMap$ = new BehaviorSubject(convertToParamMap({ slug: 'does-not-exist' }));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
    const locationMock = { replaceState: vi.fn(), go: vi.fn() };
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: ApiService, useClass: ApiService, deps: [] },
        { provide: EventsService, useClass: EventsService, deps: [] },
        { provide: ToastService, useClass: ToastService, deps: [] },
        { provide: UnsavedNotesService, useClass: UnsavedNotesService, deps: [] },
        { provide: GlobalSearchService, useClass: GlobalSearchService, deps: [] },
        { provide: CiteModalService, useValue: { openItem: vi.fn(), openTarget: vi.fn(), openSource: vi.fn(), openNote: vi.fn() } },
        {
          provide: WorkspaceStateService,
          useValue: {
            online: () => true,
            defaultModel: () => '',
            settings: () => null,
            openSettings: vi.fn(),
            queuedChatMessages: () => [],
            setChatQueuePaused: vi.fn(),
            setChatError: vi.fn(),
            clearChatQueue: vi.fn(),
            setChatDraft: vi.fn(),
            markChatInactive: vi.fn(),
          },
        },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { data: { initialView: 'note' }, paramMap: convertToParamMap({ slug: 'does-not-exist' }) },
            paramMap: paramMap$.asObservable(),
            queryParamMap: queryParamMap$.asObservable(),
          },
        },
        { provide: Router, useValue: { navigate: vi.fn() } },
        { provide: Location, useValue: locationMock },
        { provide: ElementRef, useValue: new ElementRef({ querySelector: () => null }) },
      ],
    });

    const synth = runInInjectionContext(injector, () => new SynthComponent());

    // U4-3: /api/notes error sets notesLoadError instead of silently showing empty state
    await synth.reloadNotesOnly();
    expect(synth.notesLoadError()).toContain('database unavailable');

    // U4-24: missing slug in URL sets missingNoteSlug instead of opening real-note
    notesShouldFail = false;
    await synth.reloadNotesOnly();
    expect(synth.notesLoadError()).toBe('');
    expect(synth.missingNoteSlug()).toBe('does-not-exist');
    expect(synth.activeNoteSlug()).toBe('');

    // U4-23: rapid scope source toggles serialize and preserve all selected sources
    synth.chats.set([{ id: 'chat-1', title: 'Synth session', scope: {}, messages: [] }]);
    synth.activeChatId.set('chat-1');
    const p1 = synth.toggleScopeSource({ id: 'src-1', slug: 'paper-1' });
    const p2 = synth.toggleScopeSource({ id: 'src-2', slug: 'paper-2' });
    const p3 = synth.toggleScopeSource({ id: 'src-3', slug: 'paper-3' });
    await Promise.all([p1, p2, p3]);
    expect(synth.activeScope().sources).toEqual(['src-1', 'src-2', 'src-3']);
    expect(patchScopes[patchScopes.length - 1]?.['sources']).toEqual(['src-1', 'src-2', 'src-3']);

    // U4-26: first message auto-titles default "Synth session" chat (stripping slash command)
    await synth.onSendTurn({
      content: '/devil Does sleep spindle density predict recall?',
      model: '',
      thinking: '',
      stance: 'devil',
      propose: false,
      linkedRefs: [],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(patchTitles).toContain('Does sleep spindle density predict recall?');

    // U4-3: createSidebarNote passes create_only=true
    synth.newSidebarNoteTitle = 'Weekly Supervision';
    await synth.createSidebarNote();
    expect(synth.notes().some((n) => n['create_only_echo'] === true)).toBe(true);

    // U4-26: inline rename updates chat title
    synth.startRenameChat({ id: 'chat-1', title: 'Old' }, new Event('click'));
    synth.renameChatTitle = 'Sleep Spindles & Recall';
    await synth.submitRenameChat('chat-1');
    expect(patchTitles).toContain('Sleep Spindles & Recall');
    expect(synth.chats()[0]?.['title']).toBe('Sleep Spindles & Recall');

    // U4-25: toggling stageView updates URL via Location without Router navigation
    await synth.setStageView('split');
    expect(locationMock.replaceState).toHaveBeenCalled();

    // Sidebar note deletion deletes an inactive note without disrupting activeNoteSlug
    synth.notes.set([
      { id: 'n1', slug: 'real-note', title: 'Real Note', body_md: '' },
      { id: 'n2', slug: 'new-note', title: 'Weekly Supervision', body_md: '' },
    ]);
    synth.activeNoteSlug.set('real-note');
    await synth.deleteNoteFromSidebar('new-note');
    expect(deletedNoteUrls).toContain('/api/notes/new-note');
    expect(synth.activeNoteSlug()).toBe('real-note');
    expect(synth.notes().some((n) => n['slug'] === 'new-note')).toBe(false);
  });
});

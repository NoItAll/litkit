import '@angular/compiler';
import { Location } from '@angular/common';
import { ElementRef, Injector, runInInjectionContext, signal } from '@angular/core';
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
import {
  FakeDestroyRef,
  baseAngularProviders,
  installRelativeRequest,
  jsonResponse,
  restoreRequest,
} from './test-harness';
import { ToastService } from './toast.service';
import { UnsavedNotesService, retryBackoffMs } from './unsaved-notes.service';
import { WorkspaceStateService } from './workspace-state.service';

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

  it('clears stale failed draft v1 after newer save v2 succeeds (never overwrites v2 after 2s) while preserving a mid-flight v3 draft', async () => {
    const savedBodies: string[] = [];
    let failNext = true;
    let releaseV2!: () => void;
    let blockV2 = false;
    const v2Gate = new Promise<void>((r) => {
      releaseV2 = r;
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const body = (await req.json()) as Record<string, unknown>;
      const text = String(body['body_md'] ?? '');
      if (failNext) {
        failNext = false;
        return jsonResponse({ error: 'temporary 500' }, 500);
      }
      if (blockV2) {
        blockV2 = false;
        await v2Gate;
      }
      savedBodies.push(text);
      return jsonResponse({
        id: 'n1',
        slug: 'my-note',
        title: body['title'],
        body_md: text,
        body_hash: `hash-${savedBodies.length}`,
      });
    });

    const { unsaved } = createService(fetchMock as unknown as typeof fetch);

    // 1. Save v1 fails -> stores stale draft v1 and schedules 2s retry timer
    const r1 = await unsaved.saveNote('my-note', { title: 'My Note', body_md: 'v1', expectedHash: 'h0' });
    expect(r1.ok).toBe(false);
    expect(unsaved.get('my-note')?.body_md).toBe('v1');

    // 2. User edits to v2 and save succeeds -> stale draft v1 MUST be cleared
    const r2 = await unsaved.saveNote('my-note', { title: 'My Note', body_md: 'v2', expectedHash: 'h0' });
    expect(r2.ok).toBe(true);
    expect(unsaved.has('my-note')).toBe(false);
    expect(savedBodies).toEqual(['v2']);

    // Advancing past the 2s retry backoff MUST NOT re-send stale v1
    await vi.advanceTimersByTimeAsync(10_000);
    expect(savedBodies).toEqual(['v2']);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 3. Newer draft v3 explicitly written mid-flight while v2-next is saving MUST be preserved (with conflict flag)
    blockV2 = true;
    const p2Next = unsaved.saveNote('my-note', { title: 'My Note', body_md: 'v2-next', expectedHash: 'hash-1' });
    unsaved.setDraft(
      'my-note',
      { title: 'My Note', body_md: 'v3', baseHash: 'hash-1', error: 'conflict', conflict: true },
      { scheduleRetry: false },
    );
    releaseV2();
    const r2Next = await p2Next;
    expect(r2Next.ok).toBe(true);
    expect(unsaved.get('my-note')?.body_md).toBe('v3');
    expect(unsaved.get('my-note')?.baseHash).toBe('hash-2');
    expect(unsaved.get('my-note')?.conflict).toBe(true);
  });
});

describe('NotePaneComponent, NoteVersionsPanelComponent, HighlightsPaneComponent & SynthComponent', () => {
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

  it('UI-NOTE-1: NotePaneComponent.onBeforeUnload warns on saveConflict, noteDeletedElsewhere, or pending unsaved drafts without blindly saving conflicted/deleted notes', () => {
    const putCalls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method === 'PUT') putCalls.push(new URL(req.url).pathname);
      return jsonResponse({ id: 'n1', slug: 'alpha', title: 'Alpha', body_md: 'Draft', body_hash: 'h2' });
    });

    const { pane, unsaved } = makeNotePane(fetchMock as unknown as typeof fetch);
    const internals = pane as unknown as { loadedSlug: string };
    internals.loadedSlug = 'alpha';
    pane.editTitle.set('Alpha');
    pane.editBody.set('Unsaved edits');
    pane.dirty.set(true);

    // 1. saveConflict = true: MUST call preventDefault(), MUST NOT trigger saveSlug (PUT)
    pane.saveConflict.set(true);
    const ev1 = { preventDefault: vi.fn() } as unknown as BeforeUnloadEvent;
    pane.onBeforeUnload(ev1);
    expect(ev1.preventDefault).toHaveBeenCalledTimes(1);
    expect(putCalls).toHaveLength(0);

    // 2. noteDeletedElsewhere = true: MUST call preventDefault(), MUST NOT trigger saveSlug (PUT)
    pane.saveConflict.set(false);
    pane.noteDeletedElsewhere.set(true);
    const ev2 = { preventDefault: vi.fn() } as unknown as BeforeUnloadEvent;
    pane.onBeforeUnload(ev2);
    expect(ev2.preventDefault).toHaveBeenCalledTimes(1);
    expect(putCalls).toHaveLength(0);

    // 3. Current note clean, but another note has pending unsaved draft: MUST call preventDefault(), MUST NOT save current
    pane.noteDeletedElsewhere.set(false);
    pane.dirty.set(false);
    unsaved.setDraft('other-note', { title: 'Other', body_md: 'Pending', baseHash: 'h0', error: 'network' });
    const ev3 = { preventDefault: vi.fn() } as unknown as BeforeUnloadEvent;
    pane.onBeforeUnload(ev3);
    expect(ev3.preventDefault).toHaveBeenCalledTimes(1);
    expect(putCalls).toHaveLength(0);

    // 4. Normal dirty note with no conflict/deletion: calls preventDefault() AND triggers opportunistic saveSlug
    unsaved.clearDraft('other-note');
    pane.dirty.set(true);
    const ev4 = { preventDefault: vi.fn() } as unknown as BeforeUnloadEvent;
    pane.onBeforeUnload(ev4);
    expect(ev4.preventDefault).toHaveBeenCalledTimes(1);
    expect(putCalls).toContain('/api/notes/alpha');
  });

  it('UI2-2: NotePaneComponent.assignNoteProject guards conflict/deletion, handles PATCH errors, and guards slug change', async () => {
    const patchBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    let mode: 'error' | 'slow-ok' = 'error';
    let resolveSlow!: (resp: Response) => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      const body = req.method === 'PATCH' || req.method === 'PUT' ? ((await req.json()) as Record<string, unknown>) : {};
      if (req.method === 'PATCH') patchBodies.push({ url, body });
      if (mode === 'error') {
        return jsonResponse({ error: 'note was modified since you loaded it', conflict: true }, 409);
      }
      return await new Promise<Response>((resolve) => {
        resolveSlow = resolve;
      });
    });

    const { pane, toast } = makeNotePane(fetchMock as unknown as typeof fetch);
    const internals = pane as unknown as {
      loadedSlug: string;
      loadedBodyHash: string;
      slugHashes: Map<string, string>;
      lastKnownServerTitle: string;
      lastKnownIncludeInEvidence: boolean;
    };
    const slugSig = signal('alpha');
    Object.defineProperty(pane, 'noteSlug', { value: slugSig });
    internals.loadedSlug = 'alpha';
    internals.loadedBodyHash = 'h-alpha';
    internals.slugHashes.set('alpha', 'h-alpha');
    internals.lastKnownServerTitle = 'Alpha';
    pane.editTitle.set('Alpha');
    pane.editBody.set('Body A');

    // 1. Blocked immediately when saveConflict or noteDeletedElsewhere is already set
    pane.saveConflict.set(true);
    await pane.assignNoteProject('proj-1');
    expect(patchBodies).toHaveLength(0);
    pane.saveConflict.set(false);
    pane.noteDeletedElsewhere.set(true);
    await pane.assignNoteProject('proj-1');
    expect(patchBodies).toHaveLength(0);
    pane.noteDeletedElsewhere.set(false);

    // 2. Sends PATCH /api/notes/{ref} and surfaces error toast on HTTP 409
    await pane.assignNoteProject('proj-1');
    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0].body).toEqual({ project_id: 'proj-1' });
    expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);

    // 3. Switching note while PATCH is in-flight does not clobber new note's loadedBodyHash
    //    but STILL emits noteSaved(saved) for the original note so sidebar stays fresh
    mode = 'slow-ok';
    const savedEvents: unknown[] = [];
    pane.noteSaved.subscribe((ev) => savedEvents.push(ev));
    const pending = pane.assignNoteProject('proj-2');
    await new Promise((r) => setTimeout(r, 0));
    slugSig.set('beta');
    internals.loadedSlug = 'beta';
    internals.loadedBodyHash = 'h-beta';
    const savedAlpha1 = { id: 'n1', slug: 'alpha', title: 'Alpha', body_md: 'Body A', body_hash: 'h-alpha-2' };
    resolveSlow(jsonResponse(savedAlpha1));
    await pending;
    expect(internals.loadedBodyHash).toBe('h-beta');
    expect(savedEvents).toEqual([savedAlpha1]);

    // 4. Sibling toggleIncludeInEvidence(): switching note while PUT is in-flight does not clobber
    //    new note's loadedBodyHash or lastKnownIncludeInEvidence, while STILL emitting noteSaved(saved)
    slugSig.set('alpha');
    internals.loadedSlug = 'alpha';
    internals.loadedBodyHash = 'h-alpha-2';
    internals.lastKnownIncludeInEvidence = false;
    savedEvents.length = 0;
    const toggleP = pane.toggleIncludeInEvidence({ target: { checked: true } } as unknown as Event);
    await new Promise((r) => setTimeout(r, 0));
    slugSig.set('beta');
    internals.loadedSlug = 'beta';
    internals.loadedBodyHash = 'h-beta';
    internals.lastKnownIncludeInEvidence = false;
    const savedAlpha2 = { id: 'n1', slug: 'alpha', title: 'Alpha', body_md: 'Body A', body_hash: 'h-alpha-3', include_in_evidence: true };
    resolveSlow(jsonResponse(savedAlpha2));
    await toggleP;
    expect(internals.loadedBodyHash).toBe('h-beta');
    expect(internals.lastKnownIncludeInEvidence).toBe(false);
    expect(savedEvents).toEqual([savedAlpha2]);
  });

  it('flushes autosave in patchNoteMeta, refcounts noteSaving, restores select DOM on error/404, and guards Save version on saveConflict', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const noteHeaderSrc = readFileSync(
      fileURLToPath(new URL('../features/synth/note-header-bar.component.ts', import.meta.url)),
      'utf-8',
    );
    expect(noteHeaderSrc).toContain('[disabled]="noteDeletedElsewhere() || saveConflict()"');
    expect(noteHeaderSrc).not.toContain('aria-label="Move note to folder"');
    expect(noteHeaderSrc).toContain('(change)="assignNoteProject.emit({ projectId: $any($event.target).value, selectEl: $any($event.target) })"');

    const callOrder: string[] = [];
    let putResponse: () => Promise<Response> = async () =>
      jsonResponse({ id: 'n1', slug: 'alpha', title: 'Alpha', body_md: 'Edited', body_hash: 'h-2' });
    let patchResponse: () => Promise<Response> = async () =>
      jsonResponse({ id: 'n1', slug: 'alpha', title: 'Alpha', body_md: 'Edited', body_hash: 'h-2', folder_id: 'fld-2' });
    let versionCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (req.method === 'PUT' && url === '/api/notes/alpha') {
        callOrder.push('PUT');
        return await putResponse();
      }
      if (req.method === 'PATCH' && url === '/api/notes/alpha') {
        callOrder.push('PATCH');
        return await patchResponse();
      }
      if (req.method === 'POST' && url === '/api/notes/alpha/versions') {
        versionCalls += 1;
        return jsonResponse({ version_no: 1, name: 'v1' });
      }
      return jsonResponse([]);
    });

    const { pane, toast } = makeNotePane(fetchMock as unknown as typeof fetch);
    const slugSig = signal('alpha');
    const notesSig = signal<Record<string, unknown>[]>([
      { id: 'n1', slug: 'alpha', title: 'Alpha', body_md: 'Init', body_hash: 'h-1', folder_id: 'fld-1', project_id: 'proj-1' },
    ]);
    Object.defineProperty(pane, 'noteSlug', { value: slugSig });
    Object.defineProperty(pane, 'notes', { value: notesSig });
    const internals = pane as unknown as { loadedSlug: string; loadedBodyHash: string; slugHashes: Map<string, string> };
    internals.loadedSlug = 'alpha';
    internals.loadedBodyHash = 'h-1';
    internals.slugHashes.set('alpha', 'h-1');
    pane.editTitle.set('Alpha');
    pane.editBody.set('Edited');
    pane.dirty.set(true);

    // 1. patchNoteMeta flushes pending autosave BEFORE sending PATCH and refcounts noteSaving (single true -> single false)
    let resolvePut!: (r: Response) => void;
    let resolvePatch!: (r: Response) => void;
    putResponse = () => new Promise<Response>((r) => { resolvePut = r; });
    patchResponse = () => new Promise<Response>((r) => { resolvePatch = r; });

    const savingEmissions: boolean[] = [];
    pane.noteSaving.subscribe((v) => savingEmissions.push(v));

    const moveP = pane.assignNoteFolder('fld-2');
    await new Promise((r) => setTimeout(r, 0));
    expect(callOrder).toEqual(['PUT']);
    expect(savingEmissions).toEqual([true]);

    // Resolving nested drainSaveLoop MUST NOT emit noteSaving(false) while patchNoteMeta is still running
    resolvePut(jsonResponse({ id: 'n1', slug: 'alpha', title: 'Alpha', body_md: 'Edited', body_hash: 'h-2' }));
    await new Promise((r) => setTimeout(r, 0));
    expect(callOrder).toEqual(['PUT', 'PATCH']);
    expect(savingEmissions).toEqual([true]);

    resolvePatch(jsonResponse({ id: 'n1', slug: 'alpha', title: 'Alpha', body_md: 'Edited', body_hash: 'h-2', folder_id: 'fld-2' }));
    await moveP;
    expect(savingEmissions).toEqual([true, false]);

    // 2. Failed PATCH (network error) restores <select>.value to activeNote's field
    const folderSel = { value: 'fld-bad' } as HTMLSelectElement;
    patchResponse = async () => { throw new TypeError('offline'); };
    await pane.assignNoteFolder('fld-bad', folderSel);
    expect(folderSel.value).toBe('fld-1');
    expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);

    // 3. HTTP 404 on PATCH restores <select>.value AND sets noteDeletedElsewhere(true)
    const projSel = { value: 'proj-99' } as HTMLSelectElement;
    patchResponse = async () => jsonResponse({ error: 'Note not found' }, 404);
    await pane.assignNoteProject('proj-99', projSel);
    expect(projSel.value).toBe('proj-1');
    expect(pane.noteDeletedElsewhere()).toBe(true);

    // 4. submitSaveVersion is guarded on saveConflict() both before and after flushAutoSave()
    pane.noteDeletedElsewhere.set(false);
    pane.saveConflict.set(true);
    pane.newVersionName = 'Snapshot 1';
    await pane.submitSaveVersion();
    expect(versionCalls).toBe(0);

    pane.saveConflict.set(false);
    pane.dirty.set(true);
    putResponse = async () => jsonResponse({ error: 'note was modified since you loaded it', conflict: true }, 409);
    await pane.submitSaveVersion();
    expect(pane.saveConflict()).toBe(true);
    expect(versionCalls).toBe(0);
  });

  it('SynthComponent.onDropToFolder catches network rejections on note/folder PATCH and aligns sidebar aria-current with stageView', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const noteTreeSectionSrc = readFileSync(
      fileURLToPath(new URL('../shared/note-tree-section.component.ts', import.meta.url)),
      'utf-8',
    );
    expect(noteTreeSectionSrc).toContain(`[attr.aria-current]="isActive ? 'true' : null"`);
    const synthStoreSrc = readFileSync(
      fileURLToPath(new URL('../features/synth/synth.store.ts', import.meta.url)),
      'utf-8',
    );
    expect(synthStoreSrc).toContain(
      `this.rightPaneMode() === 'note' && this.activeNoteSlug() === slug && this.stageView() !== 'chat'`,
    );

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method === 'PATCH') throw new TypeError('network drop');
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    const paramMap$ = new BehaviorSubject(convertToParamMap({}));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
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
            snapshot: { data: { initialView: 'note' }, paramMap: convertToParamMap({}) },
            paramMap: paramMap$.asObservable(),
            queryParamMap: queryParamMap$.asObservable(),
          },
        },
        { provide: Router, useValue: { navigate: vi.fn() } },
        { provide: Location, useValue: { replaceState: vi.fn(), go: vi.fn() } },
        { provide: ElementRef, useValue: new ElementRef({ querySelector: () => null }) },
      ],
    });

    const synth = runInInjectionContext(injector, () => new SynthComponent());
    const toast = injector.get(ToastService);

    // Note drop network error is caught and toasted
    synth.draggingNoteRef.set('alpha');
    await expect(synth.onDropToFolder({ preventDefault: vi.fn() } as unknown as DragEvent, 'fld-1')).resolves.toBeUndefined();
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('network drop'))).toBe(true);

    // Folder drop network error is caught and toasted
    toast.toasts.set([]);
    synth.draggingFolderId.set('fld-2');
    await expect(synth.onDropToFolder({ preventDefault: vi.fn() } as unknown as DragEvent, 'fld-1')).resolves.toBeUndefined();
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('network drop'))).toBe(true);
  });

  it('guards folder selector template and assignNoteFolder during saveConflict or noteDeletedElsewhere', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(
      fileURLToPath(new URL('../features/synth/note-header-bar.component.ts', import.meta.url)),
      'utf-8',
    );
    const folderSelectMatch = src.match(/<select\b[^>]*aria-label="Move note to folder"[^>]*>/);
    expect(folderSelectMatch).toBeNull();
    const projectSelectMatch = src.match(/<select\b[^>]*aria-label="Assign note to synthesis project"[^>]*>/);
    expect(projectSelectMatch).not.toBeNull();
    expect(projectSelectMatch?.[0]).toContain('[disabled]="noteDeletedElsewhere() || saveConflict()"');

    const patchBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      const body = req.method === 'PATCH' ? ((await req.json()) as Record<string, unknown>) : {};
      if (req.method === 'PATCH') patchBodies.push({ url, body });
      return jsonResponse({ id: 'n1', slug: 'alpha', title: 'Alpha', body_md: 'Body A', folder_id: body['folder_id'] ?? null });
    });

    const { pane } = makeNotePane(fetchMock as unknown as typeof fetch);
    Object.defineProperty(pane, 'noteSlug', { value: signal('alpha') });

    pane.saveConflict.set(true);
    await pane.assignNoteFolder('fld-1');
    expect(patchBodies).toHaveLength(0);

    pane.saveConflict.set(false);
    pane.noteDeletedElsewhere.set(true);
    await pane.assignNoteFolder('fld-1');
    expect(patchBodies).toHaveLength(0);

    pane.noteDeletedElsewhere.set(false);
    await pane.assignNoteFolder('fld-1');
    await pane.assignNoteFolder('');
    expect(patchBodies).toEqual([
      { url: '/api/notes/alpha', body: { folder_id: 'fld-1' } },
      { url: '/api/notes/alpha', body: { clear_folder: true } },
    ]);
  });

  it('SynthStore blames the original chatId on network error after switching chats and cancels draft turns without posting to __draft__/stop', async () => {
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((r) => {
      releaseCreate = r;
    });
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((r) => {
      releaseTurn = r;
    });
    const requests: Array<{ method: string; url: string }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      requests.push({ method: req.method, url });
      if (url === '/api/chats/chat-a/turn' && req.method === 'POST') {
        await turnGate;
        throw new TypeError('network drop');
      }
      if (url === '/api/chats' && req.method === 'POST') {
        await createGate;
        return jsonResponse({ id: 'chat-created-orphan', title: 'Draft', scope: {}, messages: [] });
      }
      if (url.startsWith('/api/chats/') && req.method === 'DELETE') {
        return jsonResponse({ deleted: true });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    const setChatError = vi.fn();
    const setChatQueuePaused = vi.fn();
    const queuedChatMessages = vi.fn((id: string) => (id === 'chat-a' ? [{ content: 'queued' }] : []));
    const paramMap$ = new BehaviorSubject(convertToParamMap({}));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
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
            queuedChatMessages,
            setChatQueuePaused,
            setChatError,
            clearChatQueue: vi.fn(),
            setChatDraft: vi.fn(),
            markChatInactive: vi.fn(),
            activeChatStream: () => null,
          },
        },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { data: { initialView: 'chat' }, paramMap: convertToParamMap({}) },
            paramMap: paramMap$.asObservable(),
            queryParamMap: queryParamMap$.asObservable(),
          },
        },
        { provide: Router, useValue: { navigate: vi.fn() } },
        { provide: Location, useValue: { replaceState: vi.fn(), go: vi.fn() } },
        { provide: ElementRef, useValue: new ElementRef({ querySelector: () => null }) },
      ],
    });

    const synth = runInInjectionContext(injector, () => new SynthComponent());
    synth.chats.set([
      { id: 'chat-a', title: 'Chat A', scope: {}, messages: [] },
      { id: 'chat-b', title: 'Chat B', scope: {}, messages: [] },
    ]);
    synth.activeChatId.set('chat-a');

    // 1. Start turn on chat-a, switch to chat-b before network drop -> error & pause must target chat-a, not chat-b
    const turnPromise = synth.onSendTurn({
      content: 'Hello A',
      model: '',
      thinking: '',
      stance: 'discuss',
      propose: false,
      linkedRefs: [],
    });
    synth.activeChatId.set('chat-b');
    releaseTurn();
    await turnPromise;
    expect(setChatError).toHaveBeenCalledWith('chat-a', 'Synth turn failed — network error');
    expect(setChatQueuePaused).toHaveBeenCalledWith('chat-a', true);

    // 2. Stop draft chat mid-creation -> must NOT POST /api/chats/__draft__/stop and must DELETE orphan chat once created
    await synth.createBlankChat();
    const draftTurn = synth.onSendTurn({
      content: 'Draft question',
      model: '',
      thinking: '',
      stance: 'discuss',
      propose: false,
      linkedRefs: [],
    });
    await synth.onStopTurn();
    expect(requests.some((r) => r.url.includes('__draft__/stop'))).toBe(false);
    expect(synth.store.sendingChatIds().has('__draft__')).toBe(false);

    releaseCreate();
    await draftTurn;
    await new Promise((r) => setTimeout(r, 0));
    expect(requests.some((r) => r.method === 'DELETE' && r.url === '/api/chats/chat-created-orphan')).toBe(true);
    expect(requests.some((r) => r.url === '/api/chats/chat-created-orphan/turn')).toBe(false);
  });

  it('ScopedNotesController.onSendToNote catches network rejections cleanly', async () => {
    const { ScopedNotesController } = await import('./scoped-notes-controller');
    const toast = new ToastService();
    const ctrl = new ScopedNotesController({
      scope: 'research',
      api: { client: { POST: vi.fn(async () => { throw new Error('offline'); }) } } as never,
      toast,
      unsaved: { isSaving: () => false, has: () => false } as never,
      getNotePane: () => undefined,
      getPrimaryNoteSlug: () => 'note-1',
      getActiveChat: () => null,
      getActiveChatId: () => '',
      patchActiveChatNoteId: async () => {},
      onNoteOpenedInSplit: async () => {},
      reloadNotes: async () => {},
      defaultAppendSlug: 'scratch',
      defaultAppendTitle: 'Scratch',
      defaultReplyTitle: 'Note',
      defaultChatTitle: 'Chat',
      appendErrorLabel: 'Could not append to note',
    });

    await expect(ctrl.onSendToNote('Important quote')).resolves.toBeUndefined();
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('Could not append to note'))).toBe(true);
  });

  it('NotePaneComponent.resolveConflictUseTheirs keeps local draft if server reload fails', async () => {
    const toast = new ToastService();
    const drafts = new Map<string, unknown>([['my-note', { title: 'My Local Title', body: 'My precious local draft' }]]);
    const unsavedStub = {
      lastSavedNote: signal<Record<string, unknown> | null>(null),
      has: (s: string) => drafts.has(s),
      get: (s: string) => drafts.get(s),
      isSaving: () => false,
      clearDraft: (s: string) => drafts.delete(s),
      recordKnownHash: () => {},
    };
    const getSpy = vi.fn(async () => ({ error: { error: 'server down' }, response: { status: 500 } }));
    const localDestroyRef = new FakeDestroyRef();
    const env = Injector.create({
      providers: [
        ...baseAngularProviders(localDestroyRef),
        { provide: ApiService, useValue: { client: { GET: getSpy, PUT: vi.fn(), POST: vi.fn() } } },
        { provide: ToastService, useValue: toast },
        { provide: UnsavedNotesService, useValue: unsavedStub },
        { provide: EventsService, useValue: { revision: signal(0), lastTables: signal<string[]>([]), lastEvent: signal(null) } },
        { provide: WorkspaceStateService, useValue: { refresh: vi.fn() } },
        { provide: CiteModalService, useValue: { open: vi.fn() } },
        { provide: ElementRef, useValue: { nativeElement: { querySelector: () => null } } },
        { provide: Router, useValue: { navigate: vi.fn() } },
      ],
    });

    try {
      const comp = runInInjectionContext(env, () => new NotePaneComponent());
      Object.defineProperty(comp, 'noteSlug', { value: signal('my-note') });
      (comp as unknown as { loadedSlug: string }).loadedSlug = 'my-note';
      comp.editTitle.set('My Local Title');
      comp.editBody.set('My precious local draft');
      comp.dirty.set(true);
      comp.saveConflict.set(true);

      await comp.resolveConflictUseTheirs();

      expect(getSpy).toHaveBeenCalled();
      expect(drafts.has('my-note')).toBe(true);
      expect(comp.saveConflict()).toBe(true);
      expect(comp.dirty()).toBe(true);
      expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('local draft was kept'))).toBe(true);
    } finally {
      localDestroyRef.destroy();
    }
  });
});

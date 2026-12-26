import { Injector, runInInjectionContext } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiService } from './api.service';
import { EventsService } from './events.service';

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];
  url: string;
  readyState = 0;
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }

  emitOpen(): void {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.();
  }

  emitMessage(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  emitError(closed = false): void {
    if (closed) this.readyState = FakeEventSource.CLOSED;
    this.onerror?.();
  }
}

class FakeDocument {
  hidden = false;
  private listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, fn: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  setHidden(val: boolean): void {
    this.hidden = val;
    for (const fn of this.listeners.get('visibilitychange') ?? []) {
      fn();
    }
  }
}

const OrigRequest = globalThis.Request;

function installBrowserRelativeRequest(): void {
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

describe('ApiService 401 handling', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    installBrowserRelativeRequest();
  });

  afterEach(() => {
    restoreRequest();
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('sets signedOut on 401 from openapi-fetch client and clears on authenticated 200', async () => {
    let status = 401;
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(status === 401 ? { error: 'authentication required' } : { ok: true }), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const api = new ApiService();
    expect(api.signedOut()).toBe(false);

    await api.client.GET('/api/settings');
    expect(api.signedOut()).toBe(true);

    status = 200;
    await api.client.GET('/api/settings');
    expect(api.signedOut()).toBe(false);
  });

  it('does not clear signedOut on unauthenticated /api/health 200', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const resp = new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
      Object.defineProperty(resp, 'url', { value: url });
      return resp;
    }) as typeof fetch;

    const api = new ApiService();
    api.markSignedOut();
    await api.client.GET('/api/health');
    expect(api.signedOut()).toBe(true);
  });

  it('sets signedOut on 401 from rawRequest and fetchExportText', async () => {
    globalThis.fetch = vi.fn(async () => new Response('{"error":"authentication required"}', { status: 401 })) as typeof fetch;

    const api = new ApiService();
    await expect(api.rawRequest('GET', '/api/settings')).rejects.toThrow();
    expect(api.signedOut()).toBe(true);

    api.clearSignedOut();
    await expect(api.fetchExportText('/api/export/note/foo?fmt=md')).rejects.toThrow();
    expect(api.signedOut()).toBe(true);
  });
});

describe('EventsService visibility & disconnect/auth handling', () => {
  const origES = globalThis.EventSource;
  const origDoc = globalThis.document;
  const origFetch = globalThis.fetch;

  let fakeDoc: FakeDocument;

  beforeEach(() => {
    installBrowserRelativeRequest();
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    fakeDoc = new FakeDocument();
    (globalThis as Record<string, unknown>)['EventSource'] = FakeEventSource;
    (globalThis as Record<string, unknown>)['document'] = fakeDoc;
  });

  afterEach(() => {
    restoreRequest();
    vi.useRealTimers();
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    (globalThis as Record<string, unknown>)['document'] = origDoc;
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  function createServices(): { api: ApiService; events: EventsService } {
    const api = new ApiService();
    const injector = Injector.create({
      providers: [{ provide: ApiService, useValue: api }],
    });
    const events = runInInjectionContext(injector, () => new EventsService());
    return { api, events };
  }

  it('closes EventSource when tab is hidden and reconnects + refreshes when visible again', () => {
    const { events } = createServices();
    expect(FakeEventSource.instances).toHaveLength(1);
    const es1 = FakeEventSource.instances[0];
    es1.emitOpen();
    expect(events.connected()).toBe(true);
    expect(events.reconnectRevision()).toBe(0);

    fakeDoc.setHidden(true);
    expect(es1.closed).toBe(true);
    expect(events.connected()).toBe(false);
    expect(events.connectionLost()).toBe(false);

    // Staying hidden does not trigger connectionLost banner
    vi.advanceTimersByTime(10_000);
    expect(events.connectionLost()).toBe(false);

    fakeDoc.setHidden(false);
    expect(FakeEventSource.instances).toHaveLength(2);
    const es2 = FakeEventSource.instances[1];
    es2.emitOpen();
    expect(events.connected()).toBe(true);
    expect(events.reconnectRevision()).toBe(1);
    expect(events.revision()).toBe(1);

    events.ngOnDestroy();
    expect(es2.closed).toBe(true);
  });

  it('does not open EventSource initially if document is hidden until visible', () => {
    fakeDoc.hidden = true;
    const { events } = createServices();
    expect(FakeEventSource.instances).toHaveLength(0);

    fakeDoc.setHidden(false);
    expect(FakeEventSource.instances).toHaveLength(1);
    FakeEventSource.instances[0].emitOpen();
    expect(events.connected()).toBe(true);
    expect(events.reconnectRevision()).toBe(1);

    events.ngOnDestroy();
  });

  it('probes /api/settings on EventSource error and marks signedOut on 401', async () => {
    globalThis.fetch = vi.fn(async () => new Response('{"error":"authentication required"}', { status: 401 })) as typeof fetch;

    const { api, events } = createServices();
    const es = FakeEventSource.instances[0];
    es.emitError();

    await Promise.resolve();
    await Promise.resolve();
    await vi.runAllTimersAsync();

    expect(api.signedOut()).toBe(true);
    expect(es.closed).toBe(true);
    expect(events.connectionLost()).toBe(false);

    // Becoming visible again does not reconnect while signed out
    fakeDoc.setHidden(true);
    fakeDoc.setHidden(false);
    expect(FakeEventSource.instances).toHaveLength(1);

    events.ngOnDestroy();
  });

  it('shows connectionLost after a disconnect delay when server is unreachable (non-401)', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    const { api, events } = createServices();
    const es = FakeEventSource.instances[0];
    es.emitOpen();
    es.emitError();

    expect(events.connectionLost()).toBe(false);
    await vi.advanceTimersByTimeAsync(4500);
    expect(api.signedOut()).toBe(false);
    expect(events.connectionLost()).toBe(true);

    // Clears connectionLost upon reconnect
    es.emitOpen();
    expect(events.connectionLost()).toBe(false);
    expect(events.connected()).toBe(true);

    events.ngOnDestroy();
  });

  it('emits agent SSE online/offline transitions and auto-reconnects after EventSource.CLOSED (503)', async () => {
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as typeof fetch;

    const { events } = createServices();
    const seen: boolean[] = [];
    const sub = events.agentEvents$.subscribe((ev) => seen.push(ev.online));

    const es1 = FakeEventSource.instances[0];
    es1.emitOpen();
    es1.emitMessage({ t: 'agent', online: false });
    es1.emitMessage({ t: 'agent', online: true });
    expect(seen).toEqual([false, true]);

    // Simulate HTTP 503 permanently closing EventSource (readyState === CLOSED)
    es1.emitError(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(FakeEventSource.instances.length).toBeGreaterThanOrEqual(2);

    sub.unsubscribe();
    events.ngOnDestroy();
  });

  it('does not connect when already signed out and disconnects immediately on error when signed out', () => {
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    // Already signed out before construction: no EventSource opened
    const api1 = new ApiService();
    api1.markSignedOut();
    const events1 = runInInjectionContext(
      Injector.create({ providers: [{ provide: ApiService, useValue: api1 }] }),
      () => new EventsService(),
    );
    expect(FakeEventSource.instances).toHaveLength(0);
    events1.ngOnDestroy();

    // Signed out externally while EventSource is open: onerror disconnects without probing or scheduling reconnect
    const { api, events } = createServices();
    expect(FakeEventSource.instances).toHaveLength(1);
    const es = FakeEventSource.instances[0];
    es.emitOpen();
    api.markSignedOut();
    es.emitError(true);

    expect(es.closed).toBe(true);
    expect(events.connected()).toBe(false);
    expect(events.connectionLost()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(10_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(events.connectionLost()).toBe(false);
    events.ngOnDestroy();
  });
});

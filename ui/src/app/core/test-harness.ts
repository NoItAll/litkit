import {
  DestroyRef,
  StaticProvider,
  ɵAfterRenderManager,
  ɵChangeDetectionScheduler,
  ɵEffectScheduler,
} from '@angular/core';

const ORIG_REQUEST = globalThis.Request;

export function installRelativeRequest(origin = 'http://127.0.0.1:8765'): void {
  class RelativeRequest extends ORIG_REQUEST {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      const resolved = typeof input === 'string' && input.startsWith('/') ? `${origin}${input}` : input;
      super(resolved, init);
    }
  }
  (globalThis as Record<string, unknown>)['Request'] = RelativeRequest;
}

export function restoreRequest(): void {
  (globalThis as Record<string, unknown>)['Request'] = ORIG_REQUEST;
}

export class FakeDestroyRef extends DestroyRef {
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

export interface TestEffect {
  run: () => void;
}

export interface TestEffectScheduler {
  add: (e: TestEffect) => void;
  schedule: (e: TestEffect) => void;
  flush: () => void;
  remove: (e: TestEffect) => void;
}

export function createTestEffectScheduler(): {
  effectScheduler: TestEffectScheduler;
  flushEffects: () => void;
} {
  const pendingEffects = new Set<TestEffect>();
  const flushEffects = () => {
    for (const eff of [...pendingEffects]) {
      pendingEffects.delete(eff);
      eff.run();
    }
  };
  const effectScheduler: TestEffectScheduler = {
    add: (e) => {
      pendingEffects.add(e);
    },
    schedule: (e) => {
      pendingEffects.add(e);
    },
    flush: flushEffects,
    remove: (e) => {
      pendingEffects.delete(e);
    },
  };
  return { effectScheduler, flushEffects };
}

export interface BaseAngularProviderOptions {
  effectScheduler?: unknown;
  afterRenderManager?: unknown;
}

export function baseAngularProviders(
  destroyRef: DestroyRef | { onDestroy: (cb: () => void) => () => void } = { onDestroy: () => () => {} },
  opts: BaseAngularProviderOptions = {},
): StaticProvider[] {
  return [
    { provide: DestroyRef, useValue: destroyRef },
    { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
    {
      provide: ɵEffectScheduler,
      useValue: opts.effectScheduler ?? { add: () => {}, schedule: () => {}, flush: () => {}, remove: () => {} },
    },
    {
      provide: ɵAfterRenderManager,
      useValue: opts.afterRenderManager ?? {
        impl: { register: () => ({ destroy: () => {} }), unregister: () => {} },
        execute: () => {},
      },
    },
  ];
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export interface MockBrowserEnvOptions {
  document?: unknown;
}

export interface MockBrowserEnvHelpers {
  effectScheduler: TestEffectScheduler;
  flushEffects: () => void;
}

export function withMockBrowserEnv<T>(
  fetchImpl: typeof fetch,
  fn: (helpers: MockBrowserEnvHelpers) => Promise<T> | T,
  opts?: MockBrowserEnvOptions,
): Promise<T> {
  const prevRequest = globalThis.Request;
  const origFetch = globalThis.fetch;
  const origES = globalThis.EventSource;
  const mutateDoc = opts !== undefined && 'document' in opts;
  const origDoc = mutateDoc ? globalThis.document : undefined;

  installRelativeRequest();
  (globalThis as Record<string, unknown>)['EventSource'] = undefined;
  globalThis.fetch = fetchImpl;
  if (mutateDoc) {
    (globalThis as Record<string, unknown>)['document'] = opts.document;
  }

  const helpers = createTestEffectScheduler();
  return Promise.resolve()
    .then(() => fn(helpers))
    .finally(() => {
      (globalThis as Record<string, unknown>)['Request'] = prevRequest;
      globalThis.fetch = origFetch;
      (globalThis as Record<string, unknown>)['EventSource'] = origES;
      if (mutateDoc) {
        (globalThis as Record<string, unknown>)['document'] = origDoc;
      }
    });
}

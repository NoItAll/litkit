import '@angular/compiler';
import {
  DestroyRef,
  Injector,
  runInInjectionContext,
  ɵAfterRenderManager,
  ɵChangeDetectionScheduler,
  ɵEffectScheduler,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { ApiService } from './api.service';
import { CheckService } from './check.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { ToastService } from './toast.service';
import { WorkspaceStateService } from './workspace-state.service';
import { CheckComponent } from '../features/check/check.component';
import { DeskComponent } from '../features/desk/desk.component';
import {
  KnowledgeComponent,
  deduplicateOpenQuestions,
  isUngroundedHumanItem,
  matchesSearchTokens,
  nextUniqueSlug,
  sortClaims,
} from '../features/knowledge/knowledge.component';
import { adaptDarkColor, isDarkTheme } from '../shared/chart-canvas.component';
import { IMPACT_COLORS } from '../shared/evidence-map.component';
import { effectiveCircleRadius, sameGraphNodeIds } from '../shared/graph-canvas.component';
import { layoutPaperMapPoints } from '../shared/paper-map-canvas.component';
import { findDetailInPanels } from '../shared/viz-view.component';
import { toPanels } from './viz-model';

describe('Knowledge & visualization helpers', () => {
  it('matches multi-word search tokens regardless of word order (U5-13)', () => {
    const text = 'A 90-minute afternoon nap improves episodic recall in healthy adults.';
    expect(matchesSearchTokens(text, 'nap recall 90-minute')).toBe(true);
    expect(matchesSearchTokens(text, 'nap missing')).toBe(false);
    expect(matchesSearchTokens(text, '   ')).toBe(true);
  });

  it('sorts claims by statement, check state, source, and updated timestamp (U5-13)', () => {
    const items = [
      { id: 'fn-1', kind: 'finding', statement: 'Beta', owner: 'agent', effective_check_state: 'checked', source_id: 's2', updated_at: '2026-01-01T00:00:00Z' },
      { id: 'fn-2', kind: 'finding', statement: 'Alpha', owner: 'human', effective_check_state: 'objection', source_id: 's1', updated_at: '2026-01-03T00:00:00Z' },
      { id: 'sf-3', kind: 'synthesized', statement: 'Gamma', owner: 'human', effective_check_state: 'unchecked', source_id: '', updated_at: '2026-01-02T00:00:00Z' },
    ];
    const slugOf = (id: string) => (id === 's1' ? 'alpha-2024' : id === 's2' ? 'zulu-2024' : '');
    expect(sortClaims(items, 'statement', 'asc', slugOf).map((x) => x['id'])).toEqual(['fn-2', 'fn-1', 'sf-3']);
    expect(sortClaims(items, 'check', 'asc', slugOf).map((x) => x['id'])).toEqual(['fn-2', 'sf-3', 'fn-1']);
    expect(sortClaims(items, 'source', 'desc', slugOf).map((x) => x['id'])).toEqual(['fn-1', 'fn-2', 'sf-3']);
    expect(sortClaims(items, 'updated', 'desc', slugOf).map((x) => x['id'])).toEqual(['fn-2', 'sf-3', 'fn-1']);
  });

  it('flags human non-question claims with neither quotes nor supporting claims as ungrounded (U8-23 / U5-28 / U5-29)', () => {
    expect(isUngroundedHumanItem({ owner: 'human', kind: 'synthesized', retracted: false, quote_ids: [], relations: [] })).toBe(true);
    expect(isUngroundedHumanItem({ owner: 'human', kind: 'synthesized', retracted: false, quote_ids: ['q-1'], relations: [] })).toBe(false);
    expect(isUngroundedHumanItem({
      owner: 'human', kind: 'synthesized', retracted: false, quote_ids: [],
      relations: [{ rel: 'supports', dst_item_id: 'fn-1' }],
    })).toBe(false);
    expect(isUngroundedHumanItem({ owner: 'human', kind: 'question', retracted: false, quote_ids: [], relations: [] })).toBe(false);
    expect(isUngroundedHumanItem({ owner: 'agent', kind: 'synthesized', retracted: false, quote_ids: [], relations: [] })).toBe(false);
    expect(isUngroundedHumanItem({ owner: 'human', kind: 'synthesized', retracted: true, quote_ids: [], relations: [] })).toBe(false);
  });

  it('deduplicates Open Questions so each RQ appears once with unanswered flag and no raw ID prefix (U8-19)', () => {
    const raw = [
      { id: 'rq-0b67d758', type: 'yours', owner: 'human', text: 'Does sleep consolidate memory?' },
      { id: 'rq-11111111', type: 'yours', owner: 'human', text: 'Answered question?' },
      { id: 'oq-gap-0b67d758', type: 'unanswered_rq', owner: 'human', text: 'No answering synthesis/finding yet for `rq-0b67d758`: Does sleep consolidate memory?' },
      { id: 'oq-gap-orphan', type: 'unanswered_rq', owner: 'agent', text: 'No answering synthesis/finding yet for `rq-99999999`: Orphan question?' },
      { id: 'oq-fw-1', type: 'future_work', owner: 'agent', text: 'Test long-term follow-up.' },
    ];
    const deduped = deduplicateOpenQuestions(raw);
    expect(deduped).toHaveLength(4);
    expect(deduped[0]).toMatchObject({ id: 'rq-0b67d758', type: 'yours', unanswered: true, text: 'Does sleep consolidate memory?' });
    expect(deduped[1]).toMatchObject({ id: 'rq-11111111', type: 'yours' });
    expect(deduped[1]['unanswered']).toBeUndefined();
    expect(deduped[2]).toMatchObject({ id: 'oq-gap-orphan', text: 'Orphan question?', unanswered: true });
    expect(deduped[3]).toMatchObject({ id: 'oq-fw-1', type: 'future_work' });
  });

  it('generates non-colliding slugs for Save as new paper maps (U5-1)', () => {
    const existing = new Set(['sleep-map', 'sleep-map-2']);
    expect(nextUniqueSlug('sleep-map', existing)).toBe('sleep-map-3');
    expect(nextUniqueSlug('fresh-map', existing)).toBe('fresh-map');
  });

  it('separates origin/unmatched papers and auto-scales positioned points on paper maps (U5-22)', () => {
    const layout = layoutPaperMapPoints([
      { id: 's1', label: 'smith-2024', x: 0.1, y: 0.05 },
      { id: 's2', label: 'doe-2023', x: 0.1, y: 0.05 },
      { id: 's3', label: 'unmatched-2022', x: 0, y: 0 },
    ]);
    expect(layout.unmatched.map((u) => u.id)).toEqual(['s3']);
    expect(layout.positioned).toHaveLength(2);
    expect(layout.scaleX).toBeLessThan(0.2);
    // Identical positioned papers are fanned apart so they don't overlap on the exact same pixel.
    expect(layout.positioned[0].cx !== layout.positioned[1].cx || layout.positioned[0].cy !== layout.positioned[1].cy).toBe(true);
  });

  it('enforces minimum readable circle radius and preserves graph state when node IDs match (U5-6 / U5-18)', () => {
    expect(effectiveCircleRadius(12, 1)).toBe(12);
    expect(effectiveCircleRadius(12, 4)).toBe(26);
    expect(sameGraphNodeIds([{ id: 'a' }, { id: 'b' }], [{ id: 'b' }, { id: 'a' }])).toBe(true);
    expect(sameGraphNodeIds([{ id: 'a' }, { id: 'b' }], [{ id: 'a' }, { id: 'c' }])).toBe(false);
    expect(sameGraphNodeIds([{ id: 'a' }], [{ id: 'a' }, { id: 'b' }])).toBe(false);
  });

  it('finds selected element detail across refreshed viz panels (U5-18)', () => {
    const panels = toPanels({
      kind: 'graph',
      nodes: [{ id: 'sf-1', label: 'Updated title', summary: 'Fresh summary' }],
      edges: [{ source: 'sf-1', target: 'sf-1', label: 'self' }],
    });
    const detail = findDetailInPanels(panels, 'sf-1');
    expect(detail?.label).toBe('Updated title');
    expect(findDetailInPanels(panels, 'missing-id')).toBeNull();
  });

  it('brightens dark-mode first palette colors and keeps distinct impact colors (U5-37 / U5-20)', () => {
    expect(isDarkTheme('dark', false)).toBe(true);
    expect(isDarkTheme('light', true)).toBe(false);
    expect(isDarkTheme('auto', true)).toBe(true);
    expect(adaptDarkColor('#3346D3', true)).not.toBe('#3346D3');
    expect(adaptDarkColor('#4F46E5', true)).not.toBe('#4F46E5');
    expect(adaptDarkColor('#3346D3', false)).toBe('#3346D3');
    expect(new Set(Object.values(IMPACT_COLORS)).size).toBe(4);
  });
});

describe('Knowledge, Check & Desk component regressions (FF-3, FF-4, FF-8, FF-11)', () => {
  function withMockEnv<T>(
    fetchImpl: typeof fetch,
    fn: (helpers: { flushEffects: () => void; effectScheduler: { add: (e: { run(): void }) => void; schedule: (e: { run(): void }) => void; remove: (e: { run(): void }) => void; flush: () => void } }) => Promise<T> | T,
  ): Promise<T> {
    const OrigRequest = globalThis.Request;
    const origFetch = globalThis.fetch;
    const origES = globalThis.EventSource;
    class RelativeRequest extends OrigRequest {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        const resolved =
          typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:8765${input}` : input;
        super(resolved, init);
      }
    }
    (globalThis as Record<string, unknown>)['Request'] = RelativeRequest;
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    globalThis.fetch = fetchImpl;
    const effects = new Set<{ run(): void }>();
    const effectScheduler = {
      add: (e: { run(): void }) => effects.add(e),
      schedule: (e: { run(): void }) => effects.add(e),
      remove: (e: { run(): void }) => effects.delete(e),
      flush: () => {
        for (const e of [...effects]) e.run();
      },
    };
    return Promise.resolve()
      .then(() => fn({ flushEffects: () => effectScheduler.flush(), effectScheduler }))
      .finally(() => {
        (globalThis as Record<string, unknown>)['Request'] = OrigRequest;
        globalThis.fetch = origFetch;
        (globalThis as Record<string, unknown>)['EventSource'] = origES;
      });
  }

  it('imports RouterLink on KnowledgeComponent (FF-3) and clears activePreset on startMap and routeMap (FF-4)', async () => {
    const cmpDef = (KnowledgeComponent as unknown as { ɵcmp?: { dependencies?: (() => unknown[]) | unknown[] } }).ɵcmp;
    const deps = typeof cmpDef?.dependencies === 'function' ? cmpDef.dependencies() : (cmpDef?.dependencies ?? []);
    expect(deps).toContain(RouterLink);

    await withMockEnv(
      vi.fn(async () => new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
      ({ flushEffects, effectScheduler }) => {
        const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
        const injector = Injector.create({
          providers: [
            { provide: DestroyRef, useValue: { onDestroy: () => () => {} } },
            { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
            { provide: ɵEffectScheduler, useValue: effectScheduler },
            { provide: ɵAfterRenderManager, useValue: { impl: { register: () => ({ destroy: () => {} }) }, execute: () => {} } },
            ApiService,
            ToastService,
            EventsService,
            WorkspaceStateService,
            CiteModalService,
            CheckService,
            { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)) } },
            {
              provide: ActivatedRoute,
              useValue: {
                snapshot: { paramMap: convertToParamMap({ tab: 'viz' }), queryParamMap: convertToParamMap({}) },
                paramMap: of(convertToParamMap({ tab: 'viz' })),
                queryParamMap: queryParamMap$.asObservable(),
              },
            },
          ],
        });
        const comp = runInInjectionContext(injector, () => new KnowledgeComponent());

        // Start a preset overview, then open an evidence map via startMap()
        comp.buildPreset('timeline');
        expect(comp.activePreset()).toBe('timeline');
        comp.startMap('rq-1');
        expect(comp.activePreset()).toBe('');
        expect(comp.mapRoot()).toBe('rq-1');

        // Also clear activePreset when routeMap query param activates an evidence map
        comp.buildPreset('matrix');
        expect(comp.activePreset()).toBe('matrix');
        queryParamMap$.next(convertToParamMap({ map: 'rq-2' }));
        flushEffects();
        expect(comp.activePreset()).toBe('');
        expect(comp.mapRoot()).toBe('rq-2');
      },
    );
  });

  it('catches network errors and guards stale show/saveEdit/verdict calls in CheckComponent (FF-8)', async () => {
    let failGet = true;
    let resolveSourceA: ((res: Response) => void) | null = null;
    let resolveVerdict: ((res: Response) => void) | null = null;
    let failPatch = false;

    await withMockEnv(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : null;
        const url = req ? req.url : typeof input === 'string' ? input : String(input);
        const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
        if (method === 'GET' && url.includes('/api/knowledge/items/fn-1')) {
          if (failGet) return Promise.reject(new Error('network down'));
          return new Response(
            JSON.stringify({
              id: 'fn-1',
              statement: 'Claim 1',
              current_sig: 'sig-1',
              quotes: [],
              relations: [
                { rel: 'supports', dst_item_id: 'fn-rel-ok' },
                { rel: 'supports', dst_item_id: 'fn-rel-bad' },
              ],
              objections: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (method === 'GET' && url.includes('/api/knowledge/items/fn-rel-ok')) {
          return new Response(JSON.stringify({ id: 'fn-rel-ok', statement: 'Good support' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (method === 'GET' && url.includes('/api/knowledge/items/fn-rel-bad')) {
          return Promise.reject(new Error('related item network failure'));
        }
        if (method === 'GET' && url.includes('/api/sources/src-a')) {
          return new Promise<Response>((resolve) => {
            resolveSourceA = resolve;
          });
        }
        if (method === 'GET' && url.includes('/api/sources/src-b')) {
          return new Response(JSON.stringify({ id: 'src-b', slug: 'b' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (method === 'PATCH' && url.includes('/api/knowledge/items/fn-1')) {
          if (failPatch) return Promise.reject(new Error('patch failed'));
          return new Response(JSON.stringify({ id: 'fn-1', current_sig: 'sig-2' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (method === 'POST' && url.includes('/check')) {
          return new Promise<Response>((resolve) => {
            resolveVerdict = resolve;
          });
        }
        return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch,
      async ({ flushEffects, effectScheduler }) => {
        const queryParamMap$ = new BehaviorSubject(convertToParamMap({ items: 'fn-1,fn-2' }));
        const router = { navigate: vi.fn(() => Promise.resolve(true)), navigateByUrl: vi.fn() };
        const injector = Injector.create({
          providers: [
            { provide: DestroyRef, useValue: { onDestroy: () => () => {} } },
            { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
            { provide: ɵEffectScheduler, useValue: effectScheduler },
            { provide: ɵAfterRenderManager, useValue: { impl: { register: () => ({ destroy: () => {} }) }, execute: () => {} } },
            ApiService,
            CiteModalService,
            ToastService,
            { provide: Router, useValue: router },
            { provide: ActivatedRoute, useValue: { queryParamMap: queryParamMap$.asObservable() } },
          ],
        });
        const comp = runInInjectionContext(injector, () => new CheckComponent());
        const toast = injector.get(ToastService);
        const toastSpy = vi.spyOn(toast, 'show');

        // 1. Network error on load() sets loadError and shows toast with extracted message
        flushEffects();
        await new Promise((r) => setTimeout(r, 10));
        expect(comp.loadError()).toBe('network down');
        expect(toastSpy).toHaveBeenCalledWith('network down', 'error');

        // 2. Stale show() response does not overwrite newer quote selection; failed related item doesn't break primary load
        failGet = false;
        comp.retryLoad();
        await new Promise((r) => setTimeout(r, 10));
        expect(comp.item()?.['id']).toBe('fn-1');
        expect(comp.supportingBasis().map((b) => b['id'])).toEqual(['fn-rel-ok']);
        const showA = comp.show({ id: 'q-a', source_id: 'src-a', text: 'A' });
        const showB = comp.show({ id: 'q-b', source_id: 'src-b', text: 'B' });
        await showB;
        expect(comp.source()?.['id']).toBe('src-b');
        resolveSourceA?.(new Response(JSON.stringify({ id: 'src-a', slug: 'a' }), { status: 200, headers: { 'content-type': 'application/json' } }));
        await showA;
        expect(comp.source()?.['id']).toBe('src-b');
        expect(comp.quoteId()).toBe('q-b');

        // 3. saveEdit() resets busy on network throw and surfaces extracted error
        failPatch = true;
        comp.draft = 'Edited statement';
        await comp.saveEdit();
        expect(comp.busy()).toBe(false);
        expect(toastSpy).toHaveBeenCalledWith('patch failed', 'error');

        // 4. Stale verdict() after navigating away does not advance queue a second time
        const approvePromise = comp.approve();
        await new Promise((r) => setTimeout(r, 0));
        comp.goToIndex(1);
        flushEffects();
        expect(comp.index()).toBe(1);
        resolveVerdict?.(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
        await approvePromise;
        expect(comp.index()).toBe(1);
        expect(comp.busy()).toBe(false);
      },
    );
  });

  it('prevents concurrent per-proposal and bulk proposal actions in DeskComponent (FF-11)', async () => {
    const calls: string[] = [];
    let releaseBulk: ((res: Response) => void) | null = null;

    await withMockEnv(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : null;
        const url = req ? req.url : typeof input === 'string' ? input : String(input);
        const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
        if (method === 'POST' && url.includes('/api/proposals/')) {
          calls.push(url);
          if (calls.length === 1) {
            return new Promise<Response>((resolve) => {
              releaseBulk = resolve;
            });
          }
        }
        return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch,
      async ({ effectScheduler }) => {
        const injector = Injector.create({
          providers: [
            { provide: DestroyRef, useValue: { onDestroy: () => () => {} } },
            { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
            { provide: ɵEffectScheduler, useValue: effectScheduler },
            { provide: ɵAfterRenderManager, useValue: { impl: { register: () => ({ destroy: () => {} }) }, execute: () => {} } },
            ApiService,
            ToastService,
            EventsService,
            WorkspaceStateService,
            CiteModalService,
            CheckService,
            { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)) } },
          ],
        });
        const comp = runInInjectionContext(injector, () => new DeskComponent());
        const p1 = { id: 'p-1', kind: 'edit', target_type: 'item', status: 'open' };
        const p2 = { id: 'p-2', kind: 'edit', target_type: 'item', status: 'open' };
        comp.proposals.set([p1, p2]);

        // Bulk approve blocks concurrent single accept/dismiss
        const bulkPromise = comp.approveAllSafeProposals();
        await new Promise((r) => setTimeout(r, 0));
        expect(comp.bulkBusy()).toBe(true);
        expect(comp.proposalBusy()).toBe(true);
        await comp.acceptProposal(p2);
        await comp.dismissProposal('p-2');
        expect(calls).toHaveLength(1);

        releaseBulk?.(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
        await bulkPromise;
        expect(comp.bulkBusy()).toBe(false);
        expect(comp.proposalBusy()).toBe(false);

        // Active single busyId sets proposalBusy and blocks bulk approve/dismiss
        comp.busyId.set('p-1');
        expect(comp.proposalBusy()).toBe(true);
        const countBefore = calls.length;
        await comp.approveAllSafeProposals();
        await comp.dismissAllProposals();
        expect(calls.length).toBe(countBefore);
        comp.busyId.set('');
        expect(comp.proposalBusy()).toBe(false);
      },
    );
  });
});

import '@angular/compiler';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComparisonComponent } from '../features/knowledge/comparison.component';
import { RecordFigureComponent } from '../shared/record-figure.component';
import { Router } from '@angular/router';
import { ApiService } from './api.service';
import { CiteModalService } from './cite-modal.service';
import { type Candidate, type Capability, type CellValue, type CompareCell, type CompareTable, type Comparison, basisText, compareTypeLabel, contrast, remaining, resultText } from './comparison';
import { EventsService } from './events.service';
import {
  baseAngularProviders,
  createTestEffectScheduler,
  installRelativeRequest,
  jsonResponse,
  restoreRequest,
} from './test-harness';
import { ToastService } from './toast.service';
import { WorkspaceStateService } from './workspace-state.service';

const cell = (over: Partial<CompareCell> = {}): CompareCell => ({
  value: 'yes', note: '', owner: 'human', origin_actor: 'human', origin_model: null, check_state: 'checked', check_note: '', basis: 'tested', by: 'others', evidence: [], ...over,
});

describe('comparison', () => {
  it('says how well a cell is backed', () => {
    expect(basisText(cell())).toBe('tested by others');
    expect(basisText(cell({ basis: 'stated', by: 'authors' }))).toBe('stated by the authors');
    expect(basisText(cell({ basis: 'tested', by: '' }))).toBe('tested');
    expect(basisText(cell({ basis: '' }))).toBe('no evidence left');
    expect(basisText(cell({ basis: '', value: 'not_addressed' }))).toBe('');
  });

  it('shows a result with the conditions that are known', () => {
    const e = { id: 'q-1', kind: 'quote', text: '', result: '88', metric: 'F1', dataset: '', setting: 'zero-shot' };
    expect(resultText(e)).toBe('88 · F1 · zero-shot');
    expect(resultText({ ...e, result: '' })).toBe('');
  });

  const cap = (id: string, essential = false): Capability => ({ id, name: `Can ${id}`, description: '', essential, owner: 'human', mixed_conditions: false });
  const row = (id: string, values: Record<string, CellValue | CompareCell>): Candidate => ({
    id, ref: `mo-${id}`, type: 'explanation', name: id, owner: 'human', withdrawn: false, source_slug: null, source_ids: [], aims: [], critiques: [],
    cells: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, typeof v === 'string' ? cell({ value: v }) : v])),
  });
  const table = (capabilities: Capability[], ...candidates: Candidate[]): CompareTable => ({ type: 'explanation', candidates, capabilities, suggested: [] });
  const ids = (l: { id: string }[]) => l.map((x) => x.id);
  const all = { checkedOnly: false, differences: true, picked: new Set<string>() };

  it('hides capabilities on which everyone agrees, but never one with a gap', () => {
    const t = table([cap('a'), cap('b'), cap('c'), cap('d')], row('x', { a: 'yes', b: 'yes', c: 'yes' }), row('y', { a: 'yes', b: 'no' }));
    expect(ids(contrast(t, all).capabilities)).toEqual(['b', 'c', 'd']);
    expect(contrast(t, all).agreed).toBe(1);
    expect(ids(contrast(t, { ...all, differences: false }).capabilities)).toEqual(['a', 'b', 'c', 'd']);
    expect(ids(contrast(table([cap('a')], row('x', { a: 'yes' })), all).capabilities)).toEqual(['a']);
  });

  it('puts two candidates side by side and compares only those', () => {
    const t = table([cap('a')], row('x', { a: 'yes' }), row('y', { a: 'yes' }), row('z', { a: 'no' }));
    expect(ids(contrast(t, all).capabilities)).toEqual(['a']);
    const two = contrast(t, { ...all, picked: new Set(['x', 'y']) });
    expect([ids(two.candidates), ids(two.capabilities)]).toEqual([['x', 'y'], []]);
    expect(contrast(t, { ...all, picked: new Set(['x']) }).candidates).toHaveLength(3);
  });

  it('rules out only on a clear no; gaps stay open', () => {
    const caps = [cap('a', true), cap('b', true), cap('c')];
    const t = table(caps, row('x', { a: 'yes', b: 'yes', c: 'no' }), row('y', { a: 'yes', b: 'partly' }), row('z', { a: 'no' }), row('w', { a: cell({ value: 'no', check_state: 'rejected' }), b: 'yes' }));
    const r = remaining(t, false)!;
    expect(ids(r.meets)).toEqual(['x']);
    expect(r.open.map((o) => [o.candidate.id, o.missing])).toEqual([['y', ['Can b']], ['w', ['Can a']]]);
    expect(r.out.map((o) => [o.candidate.id, o.missing])).toEqual([['z', ['Can a']]]);
    expect(remaining(table([cap('a')], row('x', {})), false)).toBeNull();
  });

  it('counts only approved cells when asked to', () => {
    const t = table([cap('a', true)], row('x', { a: cell({ value: 'no', check_state: 'unchecked' }) }));
    expect(remaining(t, false)!.out).toHaveLength(1);
    expect(remaining(t, true)!.open).toHaveLength(1);
  });

  it('formats comparison table headers with compareTypeLabel()', () => {
    const custom = [{ slug: 'architecture', label: 'Architecture', description: '' }];
    expect(compareTypeLabel('method', custom)).toBe('Methods');
    expect(compareTypeLabel('explanation', custom)).toBe('Explanations');
    expect(compareTypeLabel('process', custom)).toBe('Processes');
    expect(compareTypeLabel('custom:architecture', custom)).toBe('Architecture');
    expect(compareTypeLabel('custom:legacy-type', custom)).toBe('legacy type');
    expect(compareTypeLabel('custom:legacy-type')).toBe('legacy type');
  });
});

describe('ComparisonComponent (UI2-3)', () => {
  const origFetch = globalThis.fetch;
  const origES = globalThis.EventSource;

  beforeEach(() => {
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
  });

  afterEach(() => {
    restoreRequest();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    vi.restoreAllMocks();
  });

  function makeComp(
    fetchImpl: typeof fetch,
    customClaimTypes: Array<{ slug: string; label: string; description: string }> = [],
  ) {
    globalThis.fetch = fetchImpl;
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    const rqIdSig = signal('rq-1');
    const itemsSig = signal<Record<string, unknown>[]>([]);
    const methodsSig = signal<Record<string, unknown>[]>([]);
    const customTypesSig = signal(customClaimTypes);
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(undefined, { effectScheduler }),
        ApiService,
        EventsService,
        ToastService,
        { provide: CiteModalService, useValue: { openItem: vi.fn(), openSource: vi.fn() } },
        {
          provide: WorkspaceStateService,
          useValue: {
            online: () => true,
            customClaimTypes: customTypesSig,
            claimTypeLabel: (slug: string) => customTypesSig().find((t) => t.slug === slug)?.label ?? slug.replace(/-/g, ' '),
          },
        },
      ],
    });
    const comp = runInInjectionContext(injector, () => new ComparisonComponent());
    Object.defineProperty(comp, 'rqId', { value: rqIdSig });
    Object.defineProperty(comp, 'items', { value: itemsSig });
    Object.defineProperty(comp, 'methods', { value: methodsSig });
    return { comp, rqIdSig, itemsSig, methodsSig, customTypesSig, toast: injector.get(ToastService), flushEffects };
  }

  it('resets open/capability/pendingAction/asking/picked/evidence/quotes on rqId change, guards run() against rqId switch, and catches network errors', async () => {
    let resolvePost!: (res: Response) => void;
    let shouldThrow = false;
    const mkComparison = (rqId: string): Comparison => ({ rq_id: rqId, tables: [], untyped: [] });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (shouldThrow) throw new TypeError('NetworkError');
      if (req.method === 'POST' && url.includes('/candidates')) {
        return await new Promise<Response>((resolve) => {
          resolvePost = resolve;
        });
      }
      if (url.startsWith('/api/comparisons/')) {
        const id = url.split('/').pop() || 'rq-1';
        return jsonResponse(mkComparison(id));
      }
      return jsonResponse([]);
    });

    const { comp, rqIdSig, toast, flushEffects } = makeComp(fetchMock as unknown as typeof fetch);
    flushEffects();
    await Promise.resolve();

    // Seed transient editor state on rq-1
    const sampleCap: Capability = { id: 'c1', name: 'Cap 1', description: '', essential: false, owner: 'human', mixed_conditions: false };
    const sampleRow: Candidate = {
      id: 'r1', ref: 'mo-1', type: 'explanation', name: 'R1', owner: 'human', withdrawn: false,
      source_slug: null, source_ids: [], aims: [], critiques: [], cells: {},
    };
    comp.open.set({ type: 'explanation', row: sampleRow, col: sampleCap });
    comp.capability.set(sampleCap);
    comp.pendingAction.set(() => {});
    comp.asking.set('reject');
    comp.picked.set(new Set(['r1']));
    comp.evidence.set([{ id: 'q-1', kind: 'quote', text: 'x', source_slug: null, page: 1, result: '', metric: '', dataset: '', setting: '' }]);
    comp.quotes.set([{ id: 'q-1', text: 'x' }]);

    // Start a mutation on rq-1, then switch rqId to rq-2 before it finishes
    const addPromise = comp.addCandidate('mo-2');
    await Promise.resolve();
    rqIdSig.set('rq-2');
    flushEffects();

    // All transient UI state (including data) must reset immediately on rqId change
    expect(comp.data()).toBeNull();
    expect(comp.open()).toBeNull();
    expect(comp.capability()).toBeNull();
    expect(comp.pendingAction()).toBeNull();
    expect(comp.asking()).toBe('');
    expect(comp.picked().size).toBe(0);
    expect(comp.evidence()).toEqual([]);
    expect(comp.quotes()).toBeNull();

    // Wait for rq-2 load to finish, then resolve stale rq-1 mutation
    await new Promise((r) => setTimeout(r, 0));
    expect(comp.data()?.rq_id).toBe('rq-2');
    resolvePost(jsonResponse(mkComparison('rq-1')));
    await addPromise;
    expect(comp.data()?.rq_id).toBe('rq-2');

    // Network rejections in load(), loadQuotes(), suggest(), and run() must be caught and toasted;
    // switching to rq-3 when load(rq-3) fails must leave data() as null (not stale rq-2)
    shouldThrow = true;
    rqIdSig.set('rq-3');
    flushEffects();
    expect(comp.data()).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    expect(comp.data()).toBeNull();

    toast.toasts.set([]);
    const priv = comp as unknown as { load: (id: string) => Promise<void>; loadQuotes: () => Promise<void> };
    await expect(priv.load('rq-3')).resolves.toBeUndefined();
    await expect(priv.loadQuotes()).resolves.toBeUndefined();
    await expect(comp.suggest()).resolves.toBeUndefined();
    await expect(comp.addCandidate('mo-3')).resolves.toBe(false);
    expect(toast.toasts().filter((t) => t.kind === 'error').length).toBeGreaterThanOrEqual(4);
  });

  it('resets busy() on rqId switch and prevents a stale run() from clearing busy() of a newer mutation', async () => {
    const postResolvers: Array<(res: Response) => void> = [];
    const mkComparison = (rqId: string): Comparison => ({ rq_id: rqId, tables: [], untyped: [] });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (req.method === 'POST' && url.includes('/candidates')) {
        return await new Promise<Response>((resolve) => {
          postResolvers.push(resolve);
        });
      }
      if (url.startsWith('/api/comparisons/')) {
        const id = url.split('/').pop() || 'rq-1';
        return jsonResponse(mkComparison(id));
      }
      return jsonResponse([]);
    });

    const { comp, rqIdSig, flushEffects } = makeComp(fetchMock as unknown as typeof fetch);
    flushEffects();
    await Promise.resolve();

    // Start slow mutation on rq-1
    const p1 = comp.addCandidate('mo-1');
    expect(comp.busy()).toBe(true);
    await Promise.resolve();

    // Switch to rq-2 -> busy() resets immediately
    rqIdSig.set('rq-2');
    flushEffects();
    expect(comp.busy()).toBe(false);

    // Start mutation on rq-2
    const p2 = comp.addCandidate('mo-2');
    expect(comp.busy()).toBe(true);
    await Promise.resolve();

    // Stale rq-1 mutation settles -> must NOT clear busy() for active rq-2 mutation
    postResolvers[0](jsonResponse(mkComparison('rq-1')));
    await p1;
    expect(comp.busy()).toBe(true);

    // Active rq-2 mutation settles -> clears busy()
    postResolvers[1](jsonResponse(mkComparison('rq-2')));
    await p2;
    expect(comp.busy()).toBe(false);
  });

  it('supports custom claim types in choices(), tableTypeLabel(), evidenceMeta(), and pool(), while hiding empty legacy groups', () => {
    const fetchMock = vi.fn(async () => jsonResponse({ rq_id: 'rq-1', tables: [], untyped: [] })) as unknown as typeof fetch;
    const { comp, itemsSig, methodsSig } = makeComp(fetchMock, [
      { slug: 'architecture', label: 'Architecture', description: 'System architectures' },
      { slug: 'benchmark', label: 'Benchmark', description: 'Evaluation suites' },
    ]);

    itemsSig.set([
      { id: 'fn-1', kind: 'finding', claim_type: 'architecture', statement: 'Transformer encoder-decoder', source_id: 's1', check_state: 'checked' },
      { id: 'fn-2', kind: 'finding', claim_type: 'legacy-slug', statement: 'Orphan typed finding', source_id: 's1', check_state: 'unchecked' },
      { id: 'fn-3', kind: 'finding', claim_type: 'architecture', statement: 'Retracted architecture', retracted: true },
      { id: 'fn-4', kind: 'finding', claim_type: '', statement: 'Standard finding', source_id: 's1', check_state: 'checked' },
    ]);
    methodsSig.set([{ id: 'mt-1', name: 'LoRA' }]);

    // choices() lists configured custom types (non-empty), orphan custom slugs, Methods, and hides empty Explanations/Processes
    const groups = comp.choices();
    expect(groups.map((g) => g.label)).toEqual(['Architecture', 'legacy slug', 'Methods']);
    expect(groups[0].options).toEqual([{ ref: 'fn-1', name: 'Transformer encoder-decoder' }]);
    expect(groups[1].options).toEqual([{ ref: 'fn-2', name: 'Orphan typed finding' }]);

    // tableTypeLabel() formats built-ins and custom:<slug>
    expect(comp.tableTypeLabel('method')).toBe('Methods');
    expect(comp.tableTypeLabel('custom:architecture')).toBe('Architecture');
    expect(comp.tableTypeLabel('custom:legacy-slug')).toBe('legacy slug');

    // pool() preserves claim_type and evidenceMeta() resolves custom label
    comp.quotes.set([{ id: 'q-1', source_id: 's1', source_slug: 'smith-2024', text: 'Verbatim', page: 4 }]);
    const poolArch = comp.pool()?.find((e) => e.id === 'fn-1');
    expect(poolArch?.claim_type).toBe('architecture');
    expect(comp.evidenceMeta(poolArch!)).toBe('Architecture · smith-2024');
  });

  it('gives unique group keys even when a custom type label matches Methods, exposes untyped entries for removal, and resets newCapability on rqId switch', async () => {
    const deleted: string[] = [];
    const mkCompData = (rqId: string, untyped: Comparison['untyped'] = []): Comparison => ({ rq_id: rqId, tables: [], untyped });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (req.method === 'DELETE' && url.includes('/entries/')) {
        const entryId = url.split('/').pop()!;
        deleted.push(entryId);
        return jsonResponse(mkCompData('rq-1', []));
      }
      if (url.startsWith('/api/comparisons/')) {
        const id = url.split('/').pop() || 'rq-1';
        return jsonResponse(
          id === 'rq-1'
            ? mkCompData('rq-1', [{ id: 'row-u1', ref: 'fn-9', name: 'Untyped former custom finding' }])
            : mkCompData(id, []),
        );
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    const { comp, rqIdSig, itemsSig, methodsSig, flushEffects } = makeComp(fetchMock, [
      { slug: 'methods', label: 'Methods', description: 'Custom type whose label collides with built-in Methods' },
    ]);
    itemsSig.set([
      { id: 'fn-1', kind: 'finding', claim_type: 'methods', statement: 'Custom method finding', source_id: 's1', check_state: 'checked' },
    ]);
    methodsSig.set([{ id: 'mt-1', name: 'LoRA' }]);

    // Unique group keys even with identical 'Methods' labels
    const groups = comp.choices();
    expect(groups.map((g) => g.label)).toEqual(['Methods', 'Methods']);
    expect(groups.map((g) => g.key)).toEqual(['custom:methods', 'builtin:method']);
    expect(new Set(groups.map((g) => g.key)).size).toBe(2);

    // Loads untyped entries and allows removing them via remove(u.id)
    flushEffects();
    await new Promise((r) => setTimeout(r, 0));
    expect(comp.untypedEntries()).toEqual([{ id: 'row-u1', ref: 'fn-9', name: 'Untyped former custom finding' }]);
    await comp.remove('row-u1');
    expect(deleted).toEqual(['row-u1']);
    expect(comp.untypedEntries()).toEqual([]);

    // newCapability drafts reset when rqId switches
    comp.newCapability = { method: 'Draft cap', 'custom:methods': 'Other cap' };
    rqIdSig.set('rq-2');
    flushEffects();
    expect(comp.newCapability).toEqual({});
  });

  it('RecordFigureComponent formats custom comparison table headers via WorkspaceStateService and falls back cleanly without it', () => {
    const customTypes = signal([{ slug: 'architecture', label: 'Architecture', description: '' }]);
    const mkFig = (withWs: boolean) => {
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(),
          ApiService,
          EventsService,
          { provide: Router, useValue: { navigate: vi.fn() } },
          { provide: CiteModalService, useValue: { openTarget: vi.fn(), close: vi.fn() } },
          ...(withWs ? [{ provide: WorkspaceStateService, useValue: { customClaimTypes: customTypes } }] : []),
        ],
      });
      return runInInjectionContext(injector, () => new RecordFigureComponent());
    };

    const withWs = mkFig(true);
    expect(withWs.tableTypeLabel('method')).toBe('Methods');
    expect(withWs.tableTypeLabel('custom:architecture')).toBe('Architecture');
    expect(withWs.tableTypeLabel('custom:removed-type')).toBe('removed type');

    const withoutWs = mkFig(false);
    expect(withoutWs.tableTypeLabel('custom:architecture')).toBe('architecture');
    expect(withoutWs.tableTypeLabel('custom:removed-type')).toBe('removed type');
  });
});

import '@angular/compiler';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { EvidenceMapComponent } from '../shared/evidence-map.component';
import { ApiService } from './api.service';
import { type EvidenceMap, KEEPS, LOSES, MAP_KINDS, type MapView, mapPanel } from './evidence-map';
import { EventsService } from './events.service';
import { baseAngularProviders } from './test-harness';
import { ToastService } from './toast.service';

const node = (id: string, kind: string, over = {}) => ({ id, kind, text: `Text ${id}`, x: 0, y: 0, more: 0, check_state: 'checked', ...over });
const data: EvidenceMap = {
  root: 'src',
  nodes: [
    node('src', 'paper', { slug: 'smith-2024', year: 2024, check_state: undefined }),
    node('fn-1', 'finding', { year: 2024, more: 2, quote_ids: ['q-1'] }),
    node('sf-1', 'synthesized', { check_state: 'unchecked' }),
    node('sf-2', 'synthesized', { weak: ['fn-9'] }),
    node('fn-3', 'finding', { retracted: true, year: 1999 }),
  ],
  edges: [
    { source: 'src', target: 'fn-1', rel: 'source' },
    { source: 'fn-1', target: 'sf-1', rel: 'supports' },
    { source: 'fn-3', target: 'sf-2', rel: 'contests' },
  ],
  hidden: 0,
  support: { loses: [{ id: 'sf-1', statement: 'x' }], keeps: [{ id: 'sf-2', statement: 'y' }] },
};
const all: MapView = { hiddenKinds: new Set(), checked: 'all', disagreements: true, fromYear: null, loss: false };
const graph = (view: Partial<MapView> = {}) => mapPanel(data, { ...all, ...view }).graph!;
const ids = (view: Partial<MapView>) => graph(view).nodes.map((n) => n.id);

describe('evidence map', () => {
  it('shows state, withdrawn support and hidden neighbours on each card', () => {
    const by = new Map(graph().nodes.map((n) => [n.id, n]));
    expect(by.get('src')).toMatchObject({ label: 'smith-2024', subtitle: 'Source · 2024', color: MAP_KINDS['paper'].color });
    expect(by.get('fn-1')?.subtitle).toBe('✓ Finding · +2');
    expect(by.get('fn-1')?.detail?.citations).toEqual(['q-1']);
    expect(by.get('sf-2')?.subtitle).toBe('✓ support withdrawn');
    expect(by.get('fn-3')?.subtitle).toBe('retracted');
  });

  it('names explanations and processes, and says why a claim is marked', () => {
    const cards = mapPanel({ ...data, nodes: [
      node('src', 'model', { model_type: 'process' }),
      node('mo-2', 'model', { model_type: '', check_state: 'objection', objections: ['evidence fn-1 was edited'] }),
    ] }, all).graph!.nodes;
    expect(cards.map((n) => n.subtitle)).toEqual(['✓ Process', '⚠ Explanation/process']);
    expect(cards[1].detail?.summary).toContain('Objections: evidence fn-1 was edited.');
  });

  it('draws disagreement without a direction and support from the evidence', () => {
    const [source, supports, contests] = graph().edges;
    expect([source.directed, supports.directed, contests.directed]).toEqual([true, true, false]);
    expect(supports.detail?.label).toBe('supports');
    expect(source.detail?.citations).toEqual(['fn-1']);
    expect(graph({ disagreements: false }).edges).toHaveLength(2);
  });

  it('filters by kind, check and year but always keeps the start', () => {
    expect(ids({ hiddenKinds: new Set(['paper', 'synthesized']) })).toEqual(['src', 'fn-1', 'fn-3']);
    expect(ids({ checked: 'checked' })).toEqual(['src', 'fn-1', 'sf-2']);
    expect(ids({ checked: 'open' })).toEqual(['src', 'sf-1', 'fn-3']);
    expect(ids({ fromYear: 2020 })).not.toContain('fn-3');
  });

  it('colours claims by what they would lose', () => {
    const colour = new Map(graph({ loss: true }).nodes.map((n) => [n.id, n.color]));
    expect([colour.get('sf-1'), colour.get('sf-2')]).toEqual([LOSES, KEEPS]);
  });

  it('UI2-9: EvidenceMapComponent.load catches network rejections, sets error, clears data, and shows error toast', async () => {
    const origES = globalThis.EventSource;
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    try {
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(),
          {
            provide: ApiService,
            useValue: {
              client: {
                GET: vi.fn(async () => {
                  throw new TypeError('NetworkError');
                }),
              },
            },
          },
          EventsService,
          ToastService,
        ],
      });
      const comp = runInInjectionContext(injector, () => new EvidenceMapComponent());
      Object.defineProperty(comp, 'root', { value: signal('fn-1') });
      const toast = injector.get(ToastService);
      const priv = comp as unknown as {
        data: { set: (v: EvidenceMap | null) => void; (): EvidenceMap | null };
        error: () => string;
        load: (root: string, expand: string[]) => Promise<void>;
      };
      priv.data.set(data);

      await expect(priv.load('fn-1', [])).resolves.toBeUndefined();
      expect(priv.data()).toBeNull();
      expect(priv.error()).toBeTruthy();
      expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>)['EventSource'] = origES;
      vi.restoreAllMocks();
    }
  });
});

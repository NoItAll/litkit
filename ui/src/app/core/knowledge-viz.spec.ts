import '@angular/compiler';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { ActivatedRoute, Router, RouterLink, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { CheckComponent } from '../features/check/check.component';
import { DeskComponent } from '../features/desk/desk.component';
import {
  ClusterDendrogramComponent,
  buildSeedScope,
  itemTypeLabel,
} from '../features/knowledge/cluster-dendrogram.component';
import {
  KnowledgeComponent,
  VALID_TABS,
  deduplicateOpenQuestions,
  isUngroundedHumanItem,
  matchesClaimKindFilter,
  matchesSearchTokens,
  sortClaims,
} from '../features/knowledge/knowledge.component';
import { ApiService } from './api.service';
import { CheckService } from './check.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import {
  baseAngularProviders,
  createTestEffectScheduler,
  jsonResponse,
  withMockBrowserEnv,
} from './test-harness';
import { ToastService } from './toast.service';
import { kindLabel } from './ui-utils';
import { WorkspaceStateService } from './workspace-state.service';
import { adaptDarkColor, isDarkTheme } from '../shared/chart-canvas.component';
import { ChatVizCardComponent, type ChatVizEvent } from '../shared/chat-viz-card.component';
import { CiteModalComponent } from '../shared/cite-modal.component';
import { IMPACT_COLORS } from '../shared/evidence-map.component';
import { effectiveCircleRadius, sameGraphNodeIds } from '../shared/graph-canvas.component';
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

  it('deduplicates Open Questions so each user RQ appears once with unanswered flag (U8-19)', () => {
    const raw = [
      { id: 'rq-0b67d758', type: 'yours', owner: 'human', text: 'Does sleep consolidate memory?' },
      { id: 'rq-11111111', type: 'yours', owner: 'human', text: 'Answered question?' },
      { id: 'oq-gap-0b67d758', type: 'unanswered_rq', owner: 'human', text: 'No answering synthesis/finding yet for `rq-0b67d758`: Does sleep consolidate memory?' },
      { id: 'oq-gap-orphan', type: 'unanswered_rq', owner: 'agent', text: 'No answering synthesis/finding yet for `rq-99999999`: Orphan question?' },
      { id: 'oq-fw-1', type: 'future_work', owner: 'agent', text: 'Test long-term follow-up.', source_id: 's1' },
    ];
    const deduped = deduplicateOpenQuestions(raw);
    expect(deduped).toHaveLength(4);
    expect(deduped[0]).toMatchObject({ id: 'rq-0b67d758', type: 'yours', unanswered: true, text: 'Does sleep consolidate memory?' });
    expect(deduped[1]).toMatchObject({ id: 'rq-11111111', type: 'yours' });
    expect(deduped[1]['unanswered']).toBeUndefined();
    expect(deduped[2]).toMatchObject({ id: 'oq-gap-orphan', text: 'Orphan question?', unanswered: true });
    expect(deduped[3]).toMatchObject({ id: 'oq-fw-1', type: 'future_work', source_id: 's1' });
  });

  it('matches standard kinds, explanations, processes, custom claim types, and questions in Claims filter and kindLabel()', () => {
    const customTypes = [{ slug: 'architecture', label: 'Architecture', description: 'System architectures' }];
    const stdFinding = { id: 'fn-1', kind: 'finding', claim_type: '' };
    const customFinding = { id: 'fn-2', kind: 'finding', claim_type: 'architecture' };
    const explanation = { id: 'mo-1', kind: 'model', model_type: 'explanation' };
    const process = { id: 'mo-2', kind: 'model', model_type: 'process' };
    const question = { id: 'rq-1', kind: 'question' };

    expect(kindLabel(customFinding, customTypes)).toBe('Architecture');
    expect(kindLabel(stdFinding, customTypes)).toBe('finding');
    expect(matchesClaimKindFilter(stdFinding, 'finding')).toBe(true);
    expect(matchesClaimKindFilter(customFinding, 'finding')).toBe(false);
    expect(matchesClaimKindFilter(customFinding, 'custom:architecture')).toBe(true);
    expect(matchesClaimKindFilter(stdFinding, 'custom:architecture')).toBe(false);
    expect(matchesClaimKindFilter(explanation, 'explanation')).toBe(true);
    expect(matchesClaimKindFilter(process, 'explanation')).toBe(false);
    expect(matchesClaimKindFilter(process, 'process')).toBe(true);
    expect(matchesClaimKindFilter(question, 'question')).toBe(true);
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

  it('shrinks Knowledge tabs to 5, redirects /knowledge/maps -> viz and /knowledge/rqs -> claims?kind=question, and keeps collapsible RQ panel independent', async () => {
    expect(VALID_TABS).toEqual(['claims', 'questions', 'methods', 'clusters', 'viz']);

    await withMockBrowserEnv(
      vi.fn(async () => jsonResponse([])) as unknown as typeof fetch,
      ({ flushEffects, effectScheduler }) => {
        const paramMap$ = new BehaviorSubject(convertToParamMap({ tab: 'maps' }));
        const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
        const router = { navigate: vi.fn(() => Promise.resolve(true)) };
        const injector = Injector.create({
          providers: [
            ...baseAngularProviders(undefined, { effectScheduler }),
            ApiService,
            EventsService,
            ToastService,
            CheckService,
            WorkspaceStateService,
            CiteModalService,
            { provide: Router, useValue: router },
            {
              provide: ActivatedRoute,
              useValue: {
                snapshot: { paramMap: paramMap$.value, queryParamMap: queryParamMap$.value },
                paramMap: paramMap$.asObservable(),
                queryParamMap: queryParamMap$.asObservable(),
              },
            },
          ],
        });

        const comp = runInInjectionContext(injector, () => new KnowledgeComponent());
        const ws = injector.get(WorkspaceStateService);
        ws.settings.set({
          custom_claim_types: [{ slug: 'benchmark', label: 'Benchmark', description: 'Benchmark results' }],
        });

        // /knowledge/maps gracefully resolves to viz and redirects
        expect(comp.tab()).toBe('viz');
        flushEffects();
        expect(router.navigate).toHaveBeenCalledWith(['/knowledge', 'viz'], { replaceUrl: true });

        // /knowledge/rqs gracefully resolves to claims with kind=question and expands RQ tracking
        router.navigate.mockClear();
        paramMap$.next(convertToParamMap({ tab: 'rqs' }));
        expect(comp.tab()).toBe('claims');
        flushEffects();
        expect(comp.claimKind()).toBe('question');
        expect(comp.showRqTracking()).toBe(true);
        expect(router.navigate).toHaveBeenCalledWith(['/knowledge', 'claims'], {
          queryParams: { kind: 'question' },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });

        // Collapsing RQ Tracking panel preserves claimKind() === 'question'
        comp.toggleRqPanel();
        expect(comp.showRqTracking()).toBe(false);
        expect(comp.claimKind()).toBe('question');
        flushEffects();
        expect(comp.showRqTracking()).toBe(false);
        expect(comp.claimKind()).toBe('question');
        comp.toggleRqPanel();
        expect(comp.showRqTracking()).toBe(true);

        // Future Work & Open Questions exposes only the active question types
        expect(comp.questionTypes.map((qt) => qt.value)).toEqual([
          'all',
          'future_work',
          'yours',
          'proposed',
          'disagreement',
          'unanswered_rq',
        ]);
        expect(comp.visibleQuestionTypes().map((qt) => qt.value)).toEqual([
          'all',
          'future_work',
          'yours',
          'proposed',
          'disagreement',
          'unanswered_rq',
        ]);

        // Scope filtering for disagreement entries uses source_ids
        comp.sources.set([
          { id: 's1', slug: 'smith-2024', title: 'Smith 2024', kind: 'paper', year: 2024, collections: ['Sleep'] },
          { id: 's2', slug: 'doe-2023', title: 'Doe 2023', kind: 'paper', year: 2023, collections: ['Memory'] },
          { id: 's3', slug: 'lee-2022', title: 'Lee 2022', kind: 'paper', year: 2022, collections: ['Other'] },
        ]);
        comp.openQuestions.set([
          { id: 'dis-in', type: 'disagreement', text: 'Smith vs Lee', source_ids: ['s1', 's3'] },
          { id: 'dis-out', type: 'disagreement', text: 'Doe vs Lee', source_ids: ['s2', 's3'] },
          { id: 'oq-global', type: 'yours', text: 'Unattached global RQ' },
        ]);
        comp.sourceIdFilter.set('s1');
        expect(comp.filteredOpenQuestions().map((q) => q['id'])).toEqual(['dis-in', 'oq-global']);
        comp.includeUnattached.set(false);
        expect(comp.filteredOpenQuestions().map((q) => q['id'])).toEqual(['dis-in']);
        comp.sourceIdFilter.set('');
        comp.includeUnattached.set(true);

        // Custom claim types work in filteredClaims and displayKind
        comp.items.set([
          { id: 'fn-1', kind: 'finding', claim_type: '', statement: 'Plain finding', owner: 'agent', check_state: 'unchecked' },
          { id: 'fn-2', kind: 'finding', claim_type: 'benchmark', statement: '99% accuracy on MMLU', owner: 'agent', check_state: 'unchecked' },
          { id: 'fn-3', kind: 'finding', claim_type: 'legacy-metric', statement: 'Removed custom type finding', owner: 'agent', check_state: 'unchecked' },
        ]);
        comp.claimKind.set('custom:benchmark');
        expect(comp.filteredClaims().map((i) => i['id'])).toEqual(['fn-2']);
        expect(comp.displayKind(comp.filteredClaims()[0])).toBe('Benchmark');

        // removedCustomTypes exposes unconfigured claim_type slugs from items and selected claimKind
        expect(comp.removedCustomTypes()).toEqual([{ slug: 'legacy-metric', label: 'legacy metric' }]);
        comp.claimKind.set('custom:selected-gone');
        expect(comp.removedCustomTypes()).toEqual([
          { slug: 'legacy-metric', label: 'legacy metric' },
          { slug: 'selected-gone', label: 'selected gone' },
        ]);
      },
    );
  });

  it('UI-KNOW-1: safely locates compare RQ card when compare query param contains CSS selector characters', () => {
    const origDoc = globalThis.document;
    const origES = globalThis.EventSource;
    const afterRenderHooks: Array<() => void> = [];
    const scrollIntoView = vi.fn();
    const maliciousRq = 'rq-1"][data-evil="x';
    const matchingCard = {
      getAttribute: (name: string) => (name === 'data-rq-card' ? maliciousRq : null),
      scrollIntoView,
    };
    const otherCard = {
      getAttribute: (name: string) => (name === 'data-rq-card' ? 'rq-other' : null),
      scrollIntoView: vi.fn(),
    };
    const querySelector = vi.fn((sel: string) => {
      throw new DOMException(`Failed to execute 'querySelector' on 'Document': '${sel}' is not a valid selector.`, 'SyntaxError');
    });
    const querySelectorAll = vi.fn((sel: string) => (sel === '[data-rq-card]' ? [otherCard, matchingCard] : []));

    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    (globalThis as Record<string, unknown>)['document'] = {
      hidden: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      querySelector,
      querySelectorAll,
    };

    try {
      const paramMap$ = new BehaviorSubject(convertToParamMap({}));
      const queryParamMap$ = new BehaviorSubject(convertToParamMap({ compare: maliciousRq }));
      const { effectScheduler, flushEffects } = createTestEffectScheduler();
      const afterRenderManager = {
        impl: {
          register: (seq: { hooks?: Array<() => void> }) => {
            if (Array.isArray(seq?.hooks)) {
              for (const h of seq.hooks) if (typeof h === 'function') afterRenderHooks.push(h);
            }
            return { destroy: () => {} };
          },
          unregister: () => {},
        },
        execute: () => {
          for (const h of afterRenderHooks) h();
        },
      };
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(undefined, { effectScheduler, afterRenderManager }),
          ApiService,
          EventsService,
          ToastService,
          CheckService,
          WorkspaceStateService,
          CiteModalService,
          { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)) } },
          {
            provide: ActivatedRoute,
            useValue: {
              snapshot: { paramMap: paramMap$.value, queryParamMap: queryParamMap$.value },
              paramMap: paramMap$.asObservable(),
              queryParamMap: queryParamMap$.asObservable(),
            },
          },
        ],
      });

      const comp = runInInjectionContext(injector, () => new KnowledgeComponent());
      vi.spyOn(comp, 'load').mockResolvedValue();
      comp.compareRq.set(maliciousRq);
      (comp as unknown as { compareScrollTick: { update: (fn: (n: number) => number) => void } }).compareScrollTick.update((n) => n + 1);

      flushEffects();
      for (const h of afterRenderHooks) h();

      expect(querySelector).not.toHaveBeenCalled();
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as Record<string, unknown>)['document'] = origDoc;
      (globalThis as Record<string, unknown>)['EventSource'] = origES;
      vi.restoreAllMocks();
    }
  });

  it('UI2-6: CiteModalComponent produces unique detail track keys for items with multiple critiques', () => {
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(),
        { provide: CiteModalService, useValue: { target: () => null, close: vi.fn() } },
        { provide: ApiService, useValue: { client: { GET: vi.fn() } } },
        { provide: Router, useValue: { navigate: vi.fn() } },
      ],
    });
    const comp = runInInjectionContext(injector, () => new CiteModalComponent());
    const details = comp.itemDetails({
      design: 'RCT',
      critiques: [{ note: 'Small sample' }, { note: 'No blinding' }, { note: 'Small sample' }],
    }) as Array<{ key?: string; label: string; value: string }>;
    expect(details).toHaveLength(4);
    const keys = details.map((d) => d.key);
    expect(keys.every((k) => typeof k === 'string' && k.length > 0)).toBe(true);
    expect(new Set(keys).size).toBe(details.length);
  });

  it('UI2-9: KnowledgeComponent.load catches network rejections, sets loadFailed/error, and shows error toast', async () => {
    await withMockBrowserEnv(
      vi.fn(async () => {
        throw new TypeError('NetworkError');
      }) as unknown as typeof fetch,
      async () => {
        const paramMap$ = new BehaviorSubject(convertToParamMap({}));
        const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
        const injector = Injector.create({
          providers: [
            ...baseAngularProviders(),
            ApiService,
            EventsService,
            ToastService,
            CheckService,
            WorkspaceStateService,
            CiteModalService,
            { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)) } },
            {
              provide: ActivatedRoute,
              useValue: {
                snapshot: { paramMap: paramMap$.value, queryParamMap: queryParamMap$.value },
                paramMap: paramMap$.asObservable(),
                queryParamMap: queryParamMap$.asObservable(),
              },
            },
          ],
        });
        const comp = runInInjectionContext(injector, () => new KnowledgeComponent());
        const toast = injector.get(ToastService);

        await expect(comp.load()).resolves.toBeUndefined();
        expect(comp.loadFailed()).toBe(true);
        expect(comp.error()).toBeTruthy();
        expect(comp.loading()).toBe(false);
        expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);
      },
    ).finally(() => vi.restoreAllMocks());
  });

  it('UI2-10: ChatVizCardComponent resets loadedTitle, vizId, vizKind, owner, proposalStatus, and proposalSummary on changedKey', () => {
    const origES = globalThis.EventSource;
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    try {
      const { effectScheduler, flushEffects } = createTestEffectScheduler();
      const eventSig = signal<ChatVizEvent>({ action: 'proposed', slug: 'viz-a', proposal_id: 'p-1', title: 'A' });
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(undefined, { effectScheduler }),
          { provide: ApiService, useValue: { client: { GET: vi.fn(() => new Promise(() => {})) } } },
          EventsService,
          ToastService,
          { provide: CiteModalService, useValue: { openItem: vi.fn(), openSource: vi.fn(), openTarget: vi.fn() } },
        ],
      });
      const card = runInInjectionContext(injector, () => new ChatVizCardComponent());
      Object.defineProperty(card, 'event', { value: eventSig });
      flushEffects();

      card.loadedTitle.set('Old Title');
      card.vizId.set('viz-1');
      card.vizKind.set('chart');
      card.owner.set('human');
      card.proposalStatus.set('accepted');
      card.proposalSummary.set('Old summary');

      eventSig.set({ action: 'created', slug: 'viz-b', title: 'B' });
      flushEffects();

      expect(card.loadedTitle()).toBe('');
      expect(card.vizId()).toBe('');
      expect(card.vizKind()).toBe('');
      expect(card.owner()).toBe('');
      expect(card.proposalStatus()).toBe('open');
      expect(card.proposalSummary()).toBe('');
    } finally {
      (globalThis as Record<string, unknown>)['EventSource'] = origES;
      vi.restoreAllMocks();
    }
  });
});

describe('ClusterDendrogramComponent workbench', () => {
  it('formats item type labels including custom types and builds seed scope cleanly', () => {
    const customTypes = [{ slug: 'architecture', label: 'Architecture', description: '' }];
    expect(itemTypeLabel('finding', customTypes)).toBe('Findings');
    expect(itemTypeLabel('future_work_questions', customTypes)).toBe('Future Work & Open Questions');
    expect(itemTypeLabel('custom:architecture', customTypes)).toBe('Architecture');
    expect(buildSeedScope(new Set(), new Set(), new Set())).toBeNull();
    expect(buildSeedScope(new Set(['rev-1']), new Set(['Sleep']), new Set(['s-1']))).toEqual({
      reviews: ['rev-1'],
      collections: ['Sleep'],
      sources: ['s-1'],
    });
  });

  it('includes custom claim types in ClusterDendrogramComponent.itemTypeOptions and omits model:explanation/process unless used by an existing cluster', async () => {
    await withMockBrowserEnv(
      vi.fn(async () => jsonResponse([])) as unknown as typeof fetch,
      ({ effectScheduler }) => {
        const injector = Injector.create({
          providers: [
            ...baseAngularProviders(undefined, { effectScheduler }),
            ApiService,
            EventsService,
            ToastService,
            WorkspaceStateService,
          ],
        });
        const ws = injector.get(WorkspaceStateService);
        ws.settings.set({
          custom_claim_types: [{ slug: 'architecture', label: 'Architecture', description: '' }],
        });
        const comp = runInInjectionContext(injector, () => new ClusterDendrogramComponent());
        Object.defineProperty(comp, 'clusters', { value: signal<Record<string, unknown>[]>([]) });
        Object.defineProperty(comp, 'sources', { value: signal<Record<string, unknown>[]>([]) });
        Object.defineProperty(comp, 'collections', { value: signal<Record<string, unknown>[]>([]) });
        Object.defineProperty(comp, 'reviews', { value: signal<Record<string, unknown>[]>([]) });

        const values = comp.itemTypeOptions().map((o) => o.value);
        expect(values).toContain('custom:architecture');
        expect(values).not.toContain('model:explanation');
        expect(values).not.toContain('model:process');

        // When a legacy cluster uses model:explanation, it is included dynamically
        Object.defineProperty(comp, 'clusters', {
          value: signal<Record<string, unknown>[]>([{ id: 'cl-legacy', item_type: 'model:explanation' }]),
        });
        const compLegacy = runInInjectionContext(injector, () => new ClusterDendrogramComponent());
        Object.defineProperty(compLegacy, 'clusters', {
          value: signal<Record<string, unknown>[]>([{ id: 'cl-legacy', item_type: 'model:explanation' }]),
        });
        Object.defineProperty(compLegacy, 'sources', { value: signal<Record<string, unknown>[]>([]) });
        Object.defineProperty(compLegacy, 'collections', { value: signal<Record<string, unknown>[]>([]) });
        Object.defineProperty(compLegacy, 'reviews', { value: signal<Record<string, unknown>[]>([]) });
        expect(compLegacy.itemTypeOptions().map((o) => o.value)).toContain('model:explanation');
        expect(compLegacy.itemTypeOptions().map((o) => o.value)).not.toContain('model:process');
      },
    );
  });

  it('exposes custom Claim type in CiteModalComponent.itemDetails and gates legacy model options in KnowledgeComponent', async () => {
    await withMockBrowserEnv(
      vi.fn(async () => jsonResponse([])) as unknown as typeof fetch,
      ({ effectScheduler }) => {
        const injector = Injector.create({
          providers: [
            ...baseAngularProviders(undefined, { effectScheduler }),
            ApiService,
            EventsService,
            ToastService,
            CheckService,
            WorkspaceStateService,
            CiteModalService,
            { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)) } },
            {
              provide: ActivatedRoute,
              useValue: {
                paramMap: of(convertToParamMap({ tab: 'claims' })),
                queryParamMap: of(convertToParamMap({})),
                snapshot: { queryParamMap: convertToParamMap({}) },
              },
            },
          ],
        });
        const ws = injector.get(WorkspaceStateService);
        ws.settings.set({
          custom_claim_types: [{ slug: 'architecture', label: 'System Architecture', description: 'Arch' }],
        });

        const modal = runInInjectionContext(injector, () => new CiteModalComponent());
        const details = modal.itemDetails({ id: 'fn-1', kind: 'finding', claim_type: 'architecture', statement: 'Encoder' });
        expect(details.some((d) => d.label === 'Claim type' && d.value === 'System Architecture')).toBe(true);
        const removedDetails = modal.itemDetails({ id: 'fn-3', kind: 'finding', claim_type: 'old-custom-type', statement: 'Legacy' });
        expect(removedDetails.some((d) => d.label === 'Claim type' && d.value === 'old custom type')).toBe(true);
        expect(modal.itemDetails({ id: 'fn-2', kind: 'finding', claim_type: '', statement: 'Plain' }).some((d) => d.label === 'Claim type')).toBe(false);

        const knowledge = runInInjectionContext(injector, () => new KnowledgeComponent());
        knowledge.items.set([
          { id: 'sf-1', kind: 'synthesized', statement: 'Synthesis A' },
          { id: 'fn-1', kind: 'finding', claim_type: 'architecture', statement: 'Arch A' },
        ]);
        expect(knowledge.hasLegacyModels()).toBe(false);
        expect(knowledge.mapStarts().find((g) => g.label === 'Syntheses')).toBeTruthy();
        expect(knowledge.answerGroups({ answeringIds: ['sf-1'] }).map((g) => g.title)).toEqual(['Syntheses']);

        knowledge.items.set([
          { id: 'mo-1', kind: 'model', model_type: 'explanation', statement: 'Legacy explanation' },
        ]);
        expect(knowledge.hasLegacyModels()).toBe(true);
        expect(knowledge.mapStarts().find((g) => g.label === 'Syntheses, explanations and processes')).toBeTruthy();
      },
    );
  });

  it('supports seed preview, blank manual dendrogram creation, manual node create/merge/dissolve, and LLM suggest-merge / suggest-group + selective apply', async () => {
    const requests: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
    const baseSeedItems = {
      'fn-1': { id: 'fn-1', text: 'Sleep improves recall', kind: 'finding', claim_type: '', source_id: 's1', source_title: 'Smith 2024', year: 2024, quote_id: 'q-1' },
      'fn-2': { id: 'fn-2', text: 'Naps consolidate memory', kind: 'finding', claim_type: '', source_id: 's2', source_title: 'Doe 2023', year: 2023, quote_id: 'q-2' },
      'fn-3': { id: 'fn-3', text: 'REM aids creativity', kind: 'finding', claim_type: '', source_id: 's2', source_title: 'Doe 2023', year: 2023, quote_id: 'q-3' },
    };

    const blankClusterResponse = {
      id: 'cl-1',
      slug: 'sleep-findings',
      title: 'Sleep Findings',
      kind: 'claims',
      item_type: 'finding',
      tree: { version: 2, item_type: 'finding', seed_ids: ['fn-1', 'fn-2', 'fn-3'], nodes: [], dropped_ids: [] },
      ungrouped_ids: ['fn-1', 'fn-2', 'fn-3'],
      seed_items: baseSeedItems,
      dropped: [],
    };

    await withMockBrowserEnv(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : null;
        const url = req ? req.url : typeof input === 'string' ? input : String(input);
        const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
        let body: Record<string, unknown> | null = null;
        if (req) {
          const raw = await req.clone().text();
          if (raw) body = JSON.parse(raw) as Record<string, unknown>;
        } else if (typeof init?.body === 'string' && init.body) {
          body = JSON.parse(init.body) as Record<string, unknown>;
        }
        const path = new URL(url, 'http://localhost').pathname;
        requests.push({ method, path, body });

        if (method === 'POST' && path === '/api/synthesis/clusters/preview-seeds') {
          return jsonResponse({ count: 3, items: Object.values(baseSeedItems) });
        }
        if (method === 'POST' && path === '/api/synthesis/clusters') {
          return jsonResponse(blankClusterResponse);
        }
        if (method === 'GET' && path === '/api/clusters/sleep-findings') {
          return jsonResponse(blankClusterResponse);
        }
        if (method === 'POST' && path === '/api/clusters/sleep-findings/edit') {
          const op = String(body?.['op'] ?? '');
          const payload = (body?.['payload'] as Record<string, unknown>) ?? {};
          if (op === 'create_node') {
            return jsonResponse({
              ...blankClusterResponse,
              tree: {
                ...blankClusterResponse.tree,
                nodes: [
                  { id: 'n-1', label: String(payload['label']), description: String(payload['description'] ?? ''), parent_id: null, level: 1, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: ['fn-1', 'fn-2'] },
                  { id: 'n-2', label: 'Creativity', description: '', parent_id: null, level: 1, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: ['fn-3'] },
                ],
              },
              ungrouped_ids: [],
            });
          }
          if (op === 'merge_nodes') {
            return jsonResponse({
              ...blankClusterResponse,
              tree: {
                ...blankClusterResponse.tree,
                nodes: [
                  { id: 'n-1', label: 'Memory', description: '', parent_id: 'n-3', level: 1, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: ['fn-1', 'fn-2'] },
                  { id: 'n-2', label: 'Creativity', description: '', parent_id: 'n-3', level: 1, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: ['fn-3'] },
                  { id: 'n-3', label: String(payload['label']), description: '', parent_id: null, level: 2, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: [] },
                ],
              },
              ungrouped_ids: [],
            });
          }
          if (op === 'dissolve_node') {
            return jsonResponse({
              ...blankClusterResponse,
              tree: {
                ...blankClusterResponse.tree,
                nodes: [
                  { id: 'n-1', label: 'Memory', description: '', parent_id: null, level: 1, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: ['fn-1', 'fn-2'] },
                  { id: 'n-2', label: 'Creativity', description: '', parent_id: null, level: 1, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: ['fn-3'] },
                ],
              },
              ungrouped_ids: [],
            });
          }
          if (op === 'apply_suggestions') {
            const groups = (payload['groups'] as Array<Record<string, unknown>>) ?? [];
            return jsonResponse({
              ...blankClusterResponse,
              tree: {
                ...blankClusterResponse.tree,
                nodes: groups.map((g, idx) => ({
                  id: `n-s${idx + 1}`,
                  label: String(g['label']),
                  description: String(g['description'] ?? ''),
                  parent_id: null,
                  level: 1,
                  owner: 'human',
                  origin_actor: 'agent',
                  origin_model: 'gpt-5-mini',
                  item_ids: (g['item_ids'] as string[]) ?? [],
                })),
              },
              ungrouped_ids: ['fn-3'],
            });
          }
        }
        if (method === 'POST' && path === '/api/clusters/sleep-findings/suggest-merge') {
          return jsonResponse({
            suggestions: [
              { label: 'Sleep Cognition', description: 'Combined cognitive effects', rationale: 'Both address sleep cognition', child_node_ids: ['n-1', 'n-2'], item_ids: [] },
            ],
            ungrouped_ids: [],
            llm_used: true,
            model: 'gpt-5-mini',
          });
        }
        if (method === 'POST' && path === '/api/clusters/sleep-findings/suggest-group') {
          return jsonResponse({
            suggestions: [
              { label: 'Memory Consolidation', description: 'Recall & naps', rationale: 'Shared recall theme', child_node_ids: [], item_ids: ['fn-1', 'fn-2'] },
              { label: 'REM Creativity', description: 'Divergent thinking', rationale: 'REM specific', child_node_ids: [], item_ids: ['fn-3'] },
            ],
            ungrouped_ids: [],
            llm_used: true,
            model: 'gpt-5-mini',
          });
        }
        return jsonResponse({});
      }) as unknown as typeof fetch,
      async ({ effectScheduler }) => {
        const injector = Injector.create({
          providers: [
            ...baseAngularProviders(undefined, { effectScheduler }),
            ApiService,
            EventsService,
            ToastService,
            WorkspaceStateService,
          ],
        });
        const comp = runInInjectionContext(injector, () => new ClusterDendrogramComponent());

        // 1. Seed preview with scope + cherry-pick exclusion
        comp.startCreating();
        comp.toggleReviewScope('rev-1');
        await comp.previewSeeds();
        expect(comp.previewItems()).toHaveLength(3);
        expect(comp.activeSeedCount()).toBe(3);
        comp.togglePreviewSeed('fn-3');
        expect(comp.activeSeedCount()).toBe(2);
        comp.togglePreviewSeed('fn-3'); // restore all 3

        // 2. Blank manual dendrogram creation
        comp.onWizardTitleInput('Sleep Findings');
        await comp.createCluster('blank');
        const createReq = requests.find((r) => r.method === 'POST' && r.path === '/api/synthesis/clusters');
        expect(createReq?.body).toMatchObject({
          slug: 'sleep-findings',
          title: 'Sleep Findings',
          item_type: 'finding',
          mode: 'blank',
          scope: { reviews: ['rev-1'] },
        });
        expect(comp.activeCluster()?.ungrouped_ids).toEqual(['fn-1', 'fn-2', 'fn-3']);

        // 3. Manual node creation from selected ungrouped items
        comp.toggleItemSelect('fn-1');
        comp.toggleItemSelect('fn-2');
        comp.openManualGroupForm('group');
        comp.manualNodeLabel = 'Memory';
        comp.manualNodeDesc = 'Recall and consolidation';
        await comp.submitManualGroup();
        expect(comp.activeCluster()?.tree.nodes).toHaveLength(2);

        // 4. Manual merge of 2 nodes into Level 2 parent
        comp.toggleNodeSelect('n-1');
        comp.toggleNodeSelect('n-2');
        expect(comp.canMergeSelected()).toBe(true);
        comp.openManualGroupForm('merge');
        comp.manualNodeLabel = 'Cognitive Benefits';
        await comp.submitManualGroup();
        expect(comp.maxLevel()).toBe(2);
        expect(comp.rootNodes().map((n) => n.id)).toEqual(['n-3']);

        // 5. Dissolve Level 2 parent without deleting items
        await comp.dissolveNode('n-3');
        expect(comp.maxLevel()).toBe(1);
        expect(comp.rootNodes().map((n) => n.id)).toEqual(['n-1', 'n-2']);

        // 6. LLM suggest-merge preview + alternative grouping passes previous_groups in merge mode too
        comp.mergePrompt = 'Group by cognitive domain';
        await comp.suggestMerge();
        expect(comp.suggestions()).toHaveLength(1);
        expect(comp.suggestions()[0].label).toBe('Sleep Cognition');
        comp.altPrompt = 'Try methodology angle';
        await comp.requestAlternativeGrouping();
        const mergeReqs = requests.filter((r) => r.path === '/api/clusters/sleep-findings/suggest-merge');
        expect(mergeReqs).toHaveLength(2);
        expect(mergeReqs[0].body).toMatchObject({ prompt: 'Group by cognitive domain' });
        expect(Array.isArray(mergeReqs[1].body?.['previous_groups'])).toBe(true);
        expect((mergeReqs[1].body?.['previous_groups'] as unknown[]).length).toBe(1);
        comp.altPrompt = '';

        // 7. LLM custom-prompt suggest-group + selective apply (uncheck 2nd group) + alternative grouping passes previous_groups
        comp.ungroupPrompt = 'Group by mechanism';
        await comp.suggestUngrouped(false);
        expect(comp.suggestions()).toHaveLength(2);
        comp.altPrompt = 'Group by sleep stage instead';
        await comp.requestAlternativeGrouping();
        const groupReqs = requests.filter((r) => r.path === '/api/clusters/sleep-findings/suggest-group');
        expect(groupReqs).toHaveLength(2);
        expect(groupReqs[1].body?.['prompt']).toBe('Group by sleep stage instead');
        expect(Array.isArray(groupReqs[1].body?.['previous_groups'])).toBe(true);

        // Uncheck 2nd suggestion so only the 1st is applied
        comp.toggleSuggestion(1);
        expect(comp.selectedSuggestionCount()).toBe(1);
        await comp.applySelectedSuggestions();
        const applyReq = requests.filter((r) => r.path === '/api/clusters/sleep-findings/edit').pop();
        expect(applyReq?.body?.['op']).toBe('apply_suggestions');
        const appliedPayload = applyReq?.body?.['payload'] as Record<string, unknown>;
        expect(appliedPayload['accept_as_human']).toBe(true);
        expect((appliedPayload['groups'] as unknown[]).length).toBe(1);
        expect(comp.suggestions()).toHaveLength(0);
      },
    );
  });

  it('handles legacy listClusterCounts, llmModelPlaceholder defaults, group-mode child_node_ids isolation, and ancestor-descendant merge guard', async () => {
    const editRequests: Array<Record<string, unknown>> = [];

    await withMockBrowserEnv(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : null;
        const url = req ? req.url : typeof input === 'string' ? input : String(input);
        const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
        const path = new URL(url, 'http://localhost').pathname;
        if (method === 'POST' && path.endsWith('/edit')) {
          const raw = req ? await req.clone().text() : typeof init?.body === 'string' ? init.body : '';
          const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          editRequests.push(parsed);
          return jsonResponse({
            id: 'cl-1',
            slug: 'demo',
            title: 'Demo',
            kind: 'claims',
            item_type: 'finding',
            updated_at: '2026-01-02T00:00:00Z',
            tree: {
              version: 2,
              item_type: 'finding',
              seed_ids: ['fn-1', 'fn-2', 'fn-3'],
              nodes: [
                { id: 'n-parent', label: 'Parent', description: '', parent_id: null, level: 2, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: [] },
                { id: 'n-child', label: 'Child', description: '', parent_id: 'n-parent', level: 1, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: ['fn-1'] },
                { id: 'n-new', label: 'Ungrouped Only', description: '', parent_id: null, level: 1, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: ['fn-2'] },
              ],
              dropped_ids: [],
            },
            ungrouped_ids: ['fn-3'],
            seed_items: {},
            dropped: [],
          });
        }
        return jsonResponse({});
      }) as unknown as typeof fetch,
      async ({ effectScheduler }) => {
        const injector = Injector.create({
          providers: [
            ...baseAngularProviders(undefined, { effectScheduler }),
            ApiService,
            EventsService,
            ToastService,
            WorkspaceStateService,
          ],
        });
        const comp = runInInjectionContext(injector, () => new ClusterDendrogramComponent());
        const ws = injector.get(WorkspaceStateService);

        // 1. llmModelPlaceholder always reflects Primary LLM (even when small_model is configured)
        ws.settings.set({});
        ws.agentStatus.set({});
        expect(comp.llmModelPlaceholder()).toBe('Primary (OpenCode default)');
        ws.settings.set({ default_model: 'openai/gpt-5' });
        expect(comp.llmModelPlaceholder()).toBe('Primary (gpt-5)');
        ws.settings.set({ default_model: 'openai/gpt-5', small_model: 'openai/gpt-5-mini' });
        expect(comp.llmModelPlaceholder()).toBe('Primary (gpt-5)');

        // 2. listClusterCounts falls back to groups_json for legacy clusters (empty/non-v2 tree_json)
        expect(
          comp.listClusterCounts({
            slug: 'legacy-cluster',
            tree_json: '{}',
            groups_json: JSON.stringify([
              { id: 'g1', name: 'Group A', labels: [{ label: 'L1', items: ['fn-1', 'fn-2'] }] },
              { id: 'g2', name: 'Group B', labels: [{ label: 'L2', items: ['fn-3'] }] },
            ]),
          }),
        ).toBe('2 nodes · 3 seeds');
        expect(
          comp.listClusterCounts({
            slug: 'v2-cluster',
            tree_json: JSON.stringify({ version: 2, nodes: [{ id: 'n1' }], seed_ids: ['fn-1'] }),
          }),
        ).toBe('1 node · 1 seed');

        // 3. hasAncestorDescendantSelection blocks merging a parent with its own child
        comp.activeCluster.set({
          id: 'cl-1',
          slug: 'demo',
          title: 'Demo',
          kind: 'claims',
          item_type: 'finding',
          updated_at: '2026-01-01T00:00:00Z',
          tree: {
            version: 2,
            item_type: 'finding',
            seed_ids: ['fn-1', 'fn-2', 'fn-3'],
            nodes: [
              { id: 'n-parent', label: 'Parent', description: '', parent_id: null, level: 2, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: [] },
              { id: 'n-child', label: 'Child', description: '', parent_id: 'n-parent', level: 1, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: ['fn-1'] },
              { id: 'n-sibling', label: 'Sibling', description: '', parent_id: null, level: 1, owner: 'human', origin_actor: 'human', origin_model: null, item_ids: [] },
            ],
            dropped_ids: [],
          },
          ungrouped_ids: ['fn-2', 'fn-3'],
          seed_items: {},
          dropped: [],
        });

        comp.toggleNodeSelect('n-parent');
        comp.toggleNodeSelect('n-sibling');
        expect(comp.hasAncestorDescendantSelection()).toBe(false);

        comp.toggleNodeSelect('n-sibling');
        comp.toggleNodeSelect('n-child');
        expect(comp.hasAncestorDescendantSelection()).toBe(true);
        comp.openManualGroupForm('merge');
        expect(comp.manualFormMode()).toBe('');

        // 4. 'group' mode in submitManualGroup ALWAYS sends child_node_ids: [] even when tree nodes are checked
        comp.toggleItemSelect('fn-2');
        comp.openManualGroupForm('group');
        expect(comp.manualFormMode()).toBe('group');
        comp.manualNodeLabel = 'Ungrouped Only';
        await comp.submitManualGroup();
        expect(editRequests).toHaveLength(1);
        expect(editRequests[0]).toMatchObject({
          op: 'create_node',
          payload: {
            label: 'Ungrouped Only',
            child_node_ids: [],
            item_ids: ['fn-2'],
          },
        });
      },
    );
  });

  it('supports Create with initial groups popover, createWithInitialGroups(), and Suggest next merge line popover model propagation', async () => {
    const requests: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
    const baseSeedItems = {
      'fn-1': { id: 'fn-1', text: 'Sleep improves recall', kind: 'finding', claim_type: '', source_id: 's1', source_title: 'Smith 2024', year: 2024, quote_id: 'q-1' },
      'fn-2': { id: 'fn-2', text: 'Naps consolidate memory', kind: 'finding', claim_type: '', source_id: 's2', source_title: 'Doe 2023', year: 2023, quote_id: 'q-2' },
    };
    const blankClusterResponse = {
      id: 'cl-init',
      slug: 'init-findings',
      title: 'Init Findings',
      kind: 'claims',
      item_type: 'finding',
      tree: { version: 2, item_type: 'finding', seed_ids: ['fn-1', 'fn-2'], nodes: [], dropped_ids: [] },
      ungrouped_ids: ['fn-1', 'fn-2'],
      seed_items: baseSeedItems,
      dropped: [],
    };

    await withMockBrowserEnv(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : null;
        const url = req ? req.url : typeof input === 'string' ? input : String(input);
        const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
        let body: Record<string, unknown> | null = null;
        if (req) {
          const raw = await req.clone().text();
          if (raw) body = JSON.parse(raw) as Record<string, unknown>;
        } else if (typeof init?.body === 'string' && init.body) {
          body = JSON.parse(init.body) as Record<string, unknown>;
        }
        const path = new URL(url, 'http://localhost').pathname;
        requests.push({ method, path, body });

        if (method === 'POST' && path === '/api/synthesis/clusters/preview-seeds') {
          return jsonResponse({ count: 2, items: Object.values(baseSeedItems) });
        }
        if (method === 'POST' && path === '/api/synthesis/clusters') {
          return jsonResponse(blankClusterResponse);
        }
        if (method === 'GET' && path === '/api/clusters/init-findings') {
          return jsonResponse(blankClusterResponse);
        }
        if (method === 'POST' && path === '/api/clusters/init-findings/suggest-group') {
          return jsonResponse({
            suggestions: [
              { label: 'Sleep Memory', description: 'Recall & naps', rationale: 'Both address memory', child_node_ids: [], item_ids: ['fn-1', 'fn-2'] },
            ],
            ungrouped_ids: [],
            llm_used: true,
            model: String(body?.['model'] ?? 'anthropic/claude-sonnet-4'),
          });
        }
        if (method === 'POST' && path === '/api/clusters/init-findings/suggest-merge') {
          return jsonResponse({
            suggestions: [
              { label: 'Merged Theme', description: 'Top theme', rationale: 'Shared construct', child_node_ids: [], item_ids: ['fn-1', 'fn-2'] },
            ],
            ungrouped_ids: [],
            llm_used: true,
            model: String(body?.['model'] ?? 'anthropic/claude-sonnet-4'),
          });
        }
        return jsonResponse({});
      }) as unknown as typeof fetch,
      async ({ effectScheduler }) => {
        const injector = Injector.create({
          providers: [
            ...baseAngularProviders(undefined, { effectScheduler }),
            ApiService,
            EventsService,
            ToastService,
            WorkspaceStateService,
          ],
        });
        const comp = runInInjectionContext(injector, () => new ClusterDendrogramComponent());

        comp.startCreating();
        await comp.previewSeeds();
        expect(comp.activeSeedCount()).toBe(2);
        comp.onWizardTitleInput('Init Findings');

        // Popover open/close via toggle, outside click, and Escape
        const stopProp = vi.fn();
        comp.toggleInitialGroupsPopover({ stopPropagation: stopProp } as unknown as Event);
        expect(stopProp).toHaveBeenCalledTimes(1);
        expect(comp.initialGroupsPopOpen()).toBe(true);
        comp.onDocumentClick();
        expect(comp.initialGroupsPopOpen()).toBe(false);

        comp.toggleInitialGroupsPopover();
        expect(comp.initialGroupsPopOpen()).toBe(true);
        comp.onEscapeKey();
        expect(comp.initialGroupsPopOpen()).toBe(false);

        // Create with initial groups: creates blank dendrogram + immediately runs suggest-group with chosen model & guidance
        comp.toggleInitialGroupsPopover();
        comp.initialGroupPrompt = 'Group by experimental paradigm';
        comp.llmModel.set('anthropic/claude-opus-4');
        await comp.createWithInitialGroups();

        expect(comp.initialGroupsPopOpen()).toBe(false);
        const createReq = requests.find((r) => r.method === 'POST' && r.path === '/api/synthesis/clusters');
        expect(createReq?.body).toMatchObject({ slug: 'init-findings', mode: 'blank' });
        const groupReq = requests.find((r) => r.method === 'POST' && r.path === '/api/clusters/init-findings/suggest-group');
        expect(groupReq?.body).toMatchObject({
          prompt: 'Group by experimental paradigm',
          model: 'anthropic/claude-opus-4',
        });
        expect(comp.suggestions()).toHaveLength(1);
        expect(comp.suggestions()[0].label).toBe('Sleep Memory');
        expect(comp.suggestLoading()).toBe(false);

        // Suggest next merge line popover: toggle, confirm closes popover and sends chosen model & guidance
        comp.toggleMergePopover();
        expect(comp.mergePopOpen()).toBe(true);
        expect(comp.initialGroupsPopOpen()).toBe(false);
        comp.mergePrompt = 'Merge by cognitive mechanism';
        comp.llmModel.set('openai/gpt-5');
        await comp.confirmSuggestMerge();

        expect(comp.mergePopOpen()).toBe(false);
        const mergeReq = requests.find((r) => r.method === 'POST' && r.path === '/api/clusters/init-findings/suggest-merge');
        expect(mergeReq?.body).toMatchObject({
          prompt: 'Merge by cognitive mechanism',
          model: 'openai/gpt-5',
        });
        expect(comp.suggestions()[0].label).toBe('Merged Theme');
      },
    );
  });

  it('guards createWithInitialGroups against openCluster failure, stale in-flight suggestions across cluster switches, and < 2 loaded seeds', async () => {
    const requests: Array<{ method: string; path: string }> = [];
    let failOpenNew = true;
    let resolveStaleMerge: ((res: Response) => void) | null = null;
    let resolveStaleGroup: ((res: Response) => void) | null = null;

    const clusterA = {
      id: 'cl-a',
      slug: 'cluster-a',
      title: 'Cluster A',
      kind: 'claims',
      item_type: 'finding',
      tree: { version: 2, item_type: 'finding', seed_ids: ['fn-1', 'fn-2'], nodes: [], dropped_ids: [] },
      ungrouped_ids: ['fn-1', 'fn-2'],
      seed_items: {},
      dropped: [],
    };
    const clusterB = {
      id: 'cl-b',
      slug: 'cluster-b',
      title: 'Cluster B',
      kind: 'claims',
      item_type: 'finding',
      tree: { version: 2, item_type: 'finding', seed_ids: ['fn-3', 'fn-4'], nodes: [], dropped_ids: [] },
      ungrouped_ids: ['fn-3', 'fn-4'],
      seed_items: {},
      dropped: [],
    };
    const singleSeedCluster = {
      id: 'cl-one',
      slug: 'single-seed',
      title: 'Single Seed',
      kind: 'claims',
      item_type: 'finding',
      tree: { version: 2, item_type: 'finding', seed_ids: ['fn-1'], nodes: [], dropped_ids: [] },
      ungrouped_ids: ['fn-1'],
      seed_items: {},
      dropped: [],
    };

    await withMockBrowserEnv(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : null;
        const url = req ? req.url : typeof input === 'string' ? input : String(input);
        const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
        const path = new URL(url, 'http://localhost').pathname;
        requests.push({ method, path });

        if (method === 'POST' && path === '/api/synthesis/clusters/preview-seeds') {
          return jsonResponse({
            count: 2,
            items: [
              { id: 'fn-1', text: 'One', kind: 'finding', claim_type: '' },
              { id: 'fn-2', text: 'Two', kind: 'finding', claim_type: '' },
            ],
          });
        }
        if (method === 'POST' && path === '/api/synthesis/clusters') {
          return jsonResponse({ id: 'cl-new', slug: 'new-cluster' });
        }
        if (method === 'GET' && path === '/api/clusters/broken-new') {
          if (failOpenNew) {
            return new Response(JSON.stringify({ detail: 'Cluster not found' }), {
              status: 404,
              headers: { 'content-type': 'application/json' },
            });
          }
          return jsonResponse(clusterB);
        }
        if (method === 'GET' && path === '/api/clusters/cluster-a') {
          return jsonResponse(clusterA);
        }
        if (method === 'GET' && path === '/api/clusters/cluster-b') {
          return jsonResponse(clusterB);
        }
        if (method === 'GET' && path === '/api/clusters/single-seed') {
          return jsonResponse(singleSeedCluster);
        }
        if (method === 'POST' && path === '/api/clusters/cluster-a/suggest-merge') {
          return new Promise<Response>((resolve) => {
            resolveStaleMerge = resolve;
          });
        }
        if (method === 'POST' && path === '/api/clusters/cluster-b/suggest-group') {
          return new Promise<Response>((resolve) => {
            resolveStaleGroup = resolve;
          });
        }
        return jsonResponse({});
      }) as unknown as typeof fetch,
      async ({ effectScheduler }) => {
        const injector = Injector.create({
          providers: [
            ...baseAngularProviders(undefined, { effectScheduler }),
            ApiService,
            EventsService,
            ToastService,
            WorkspaceStateService,
          ],
        });
        const comp = runInInjectionContext(injector, () => new ClusterDendrogramComponent());
        const toast = injector.get(ToastService);

        // 1. Open Cluster A first, then attempt createWithInitialGroups() where GET /api/clusters/broken-new fails
        expect(await comp.openCluster('cluster-a')).toBe(true);
        expect(comp.activeCluster()?.id).toBe('cl-a');

        comp.startCreating();
        await comp.previewSeeds();
        comp.onWizardTitleInput('Broken New');
        comp.initialGroupPrompt = 'Should stay untouched on failure';
        await comp.createWithInitialGroups();

        // Must NOT call suggest-group against previous Cluster A
        expect(requests.some((r) => r.path.endsWith('/suggest-group'))).toBe(false);
        expect(comp.error()).toContain('Cluster not found');
        expect(toast.toasts().some((t) => t.message.includes('Blank dendrogram created'))).toBe(false);

        // 2. Stale in-flight suggestMerge and suggestUngrouped responses are ignored after switching clusters
        expect(await comp.openCluster('cluster-a')).toBe(true);
        comp.mergePrompt = 'Merge A';
        const mergePromise = comp.suggestMerge();
        await new Promise((r) => setTimeout(r, 0));
        expect(comp.suggestLoading()).toBe(true);

        // Switch to Cluster B while Cluster A's suggest-merge is still in-flight
        expect(await comp.openCluster('cluster-b')).toBe(true);
        expect(comp.activeCluster()?.id).toBe('cl-b');
        expect(comp.mergePrompt).toBe('');
        expect(comp.suggestLoading()).toBe(false);

        // Resolve stale Cluster A merge response -> must be ignored
        resolveStaleMerge?.(
          jsonResponse({
            suggestions: [{ label: 'Stale A Merge', description: '', rationale: '', child_node_ids: [], item_ids: ['fn-1'] }],
            model: 'gpt-5',
          }),
        );
        await mergePromise;
        expect(comp.suggestions()).toHaveLength(0);

        // Now start suggestUngrouped on Cluster B, switch back to Cluster A before it resolves -> must be ignored
        const groupPromise = comp.suggestUngrouped(false);
        await new Promise((r) => setTimeout(r, 0));
        expect(comp.suggestLoading()).toBe(true);

        expect(await comp.openCluster('cluster-a')).toBe(true);
        resolveStaleGroup?.(
          jsonResponse({
            suggestions: [{ label: 'Stale B Group', description: '', rationale: '', child_node_ids: [], item_ids: ['fn-3'] }],
            model: 'gpt-5',
          }),
        );
        await groupPromise;
        expect(comp.suggestions()).toHaveLength(0);

        // 3. createWithInitialGroups() uses loaded ungrouped_ids.length (1) rather than stale previewCount (2)
        // and skips suggest-group with a helpful note
        failOpenNew = false;
        const groupCallsBefore = requests.filter((r) => r.path.endsWith('/suggest-group')).length;
        comp.startCreating();
        await comp.previewSeeds();
        expect(comp.activeSeedCount()).toBe(2); // stale preview says 2
        comp.onWizardTitleInput('Single Seed');
        comp.initialGroupPrompt = 'Group by theme';
        await comp.createWithInitialGroups();

        expect(comp.activeCluster()?.id).toBe('cl-one');
        expect(comp.initialGroupPrompt).toBe('');
        expect(requests.filter((r) => r.path.endsWith('/suggest-group')).length).toBe(groupCallsBefore);
        expect(comp.suggestionNote()).toBe('Need at least 2 seed items to generate initial groups.');
        expect(toast.toasts().some((t) => t.message.includes('Blank dendrogram created'))).toBe(false);
      },
    );
  });
});

describe('Knowledge, Check & Desk component regressions (FF-3, FF-4, FF-8, FF-11)', () => {
  it('imports RouterLink on KnowledgeComponent (FF-3) and clears activePreset on startMap and routeMap (FF-4)', async () => {
    const cmpDef = (KnowledgeComponent as unknown as { ɵcmp?: { dependencies?: (() => unknown[]) | unknown[] } }).ɵcmp;
    const deps = typeof cmpDef?.dependencies === 'function' ? cmpDef.dependencies() : (cmpDef?.dependencies ?? []);
    expect(deps).toContain(RouterLink);

    await withMockBrowserEnv(
      vi.fn(async () => jsonResponse([])) as unknown as typeof fetch,
      ({ flushEffects, effectScheduler }) => {
        const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
        const injector = Injector.create({
          providers: [
            ...baseAngularProviders(undefined, { effectScheduler }),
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

        // Start Timeline overview, then open an evidence map via startMap()
        comp.buildPreset('timeline');
        expect(comp.activePreset()).toBe('timeline');
        comp.startMap('rq-1');
        expect(comp.activePreset()).toBe('');
        expect(comp.mapRoot()).toBe('rq-1');

        // Also clear activePreset when routeMap query param activates an evidence map
        comp.buildPreset('timeline');
        expect(comp.activePreset()).toBe('timeline');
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

    await withMockBrowserEnv(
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
            ...baseAngularProviders(undefined, { effectScheduler }),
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

        flushEffects();
        await new Promise((r) => setTimeout(r, 10));
        expect(comp.loadError()).toBe('network down');
        expect(toastSpy).toHaveBeenCalledWith('network down', 'error');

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

        failPatch = true;
        comp.draft = 'Edited statement';
        await comp.saveEdit();
        expect(comp.busy()).toBe(false);
        expect(toastSpy).toHaveBeenCalledWith('patch failed', 'error');

        const approvePromise = comp.approve();
        await new Promise((r) => setTimeout(r, 0));
        comp.goToIndex(1);
        expect(comp.index()).toBe(0);
        comp.index.set(1);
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

    await withMockBrowserEnv(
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
            ...baseAngularProviders(undefined, { effectScheduler }),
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

import '@angular/compiler';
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
import { of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { ApiService } from './api.service';
import { CheckService } from './check.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { ToastService } from './toast.service';
import { WorkspaceStateService } from './workspace-state.service';
import {
  CODING_OFFLINE_AGENT_TOOLTIP,
  buildCodingMatrixCsv,
  buildPassageReaderParams,
  compareAssignmentsByLocator,
  computeCodeDeleteImpact,
  computeRejectedNodeIds,
  csvEscapeCell,
  extractFirstLineNumber,
  filterCodeTreeNodes,
  matchesPassageFilters,
} from '../features/coding/coding.component';
import {
  COLUMN_PRESETS,
  OFFLINE_AGENT_TOOLTIP,
  PROFILE_FIELD_OPTIONS,
  ReviewsComponent,
  extractBlindData,
  getColumnPresetMeta,
  parseCompareBlindResponse,
  parseReviewQuestions,
  parseStepParam,
  planScreeningAction,
  resolveScreeningReason,
  sortGridRows,
  stepToParam,
  summarizeCellBadge,
  syncColumnsWithQuestions,
} from '../features/reviews/reviews.component';

describe('Reviews helpers', () => {
  it('never reuses AI inclusion reason when human clicks Exclude (U6-2)', () => {
    const aiInclude = { decision: 'include', reason: 'AI reason: controlled trial in adults, cohort 4' };
    // Clicking Exclude without typing clears the AI inclusion reason
    expect(resolveScreeningReason({}, 'src-1', 'exclude', aiInclude)).toBe('');
    // Clicking Include without typing reuses the matching reason
    expect(resolveScreeningReason({}, 'src-1', 'include', aiInclude)).toBe('AI reason: controlled trial in adults, cohort 4');
    // Explicit human-typed reason is always used
    expect(resolveScreeningReason({ 'src-1': 'No control group' }, 'src-1', 'exclude', aiInclude)).toBe('No control group');
    // Switching human Exclude to Include without typing does not keep exclusion reason
    const humanExclude = { decision: 'exclude', reason: 'Wrong population' };
    expect(resolveScreeningReason({}, 'src-1', 'include', humanExclude)).toBe('');
  });

  it('plans accepting open AI inclusion proposals when human agrees and dismissing on override (U6-24)', () => {
    const proposedInclude = {
      decision: 'include',
      owner: 'agent',
      reason: 'Matches PICOTS',
      proposalId: 'prop-123',
    };
    // Agreeing with AI proposal accepts it directly (preserving origin)
    expect(planScreeningAction('include', proposedInclude, 'Matches PICOTS')).toEqual({
      mode: 'accept_proposal',
      updateReasonAfterAccept: false,
      dismissProposal: false,
    });
    // Agreeing with a modified reason accepts proposal then updates reason
    expect(planScreeningAction('include', proposedInclude, 'Verified RCT')).toEqual({
      mode: 'accept_proposal',
      updateReasonAfterAccept: true,
      dismissProposal: false,
    });
    // Overriding AI include with Exclude sets inclusion and dismisses proposal
    expect(planScreeningAction('exclude', proposedInclude, 'Not peer-reviewed')).toEqual({
      mode: 'set_inclusion',
      updateReasonAfterAccept: false,
      dismissProposal: true,
    });
  });

  it('parses questions one per line without splitting commas inside questions (U6-12)', () => {
    const raw = [
      'Effects of sleep, diet, and exercise on mood in shift workers',
      'Does caffeine, light, or napping improve alertness?',
      'Effects of sleep, diet, and exercise on mood in shift workers',
    ].join('\n');
    expect(parseReviewQuestions(raw)).toEqual([
      'Effects of sleep, diet, and exercise on mood in shift workers',
      'Does caffeine, light, or napping improve alertness?',
    ]);
  });

  it('syncs RQ grid column headers when questions are edited while keeping non-RQ columns (U6-11)', () => {
    const existing = [
      { key: 'population', label: 'Population', kind: 'profile' },
      { key: 'rq_1', label: 'RQ1: Old question', kind: 'finding' },
      { key: 'rq_2', label: 'RQ2: Second old question', kind: 'finding' },
    ];
    const updated = syncColumnsWithQuestions(existing, ['Does diet improve mood?', 'Does exercise improve mood?', 'Long-term adherence?']);
    expect(updated.map((c) => c.key)).toEqual(['population', 'rq_1', 'rq_2', 'rq_3']);
    expect(updated[1].label).toBe('RQ1: Does diet improve mood?');
    expect(updated[2].label).toBe('RQ2: Does exercise improve mood?');
    expect(updated[3].label).toBe('RQ3: Long-term adherence?');
  });

  it('syncs step query params bidirectionally (U6-14)', () => {
    expect(parseStepParam('1')).toBe('scope');
    expect(parseStepParam('2')).toBe('grid');
    expect(parseStepParam('3')).toBe('synthesize');
    expect(parseStepParam('grid')).toBe('grid');
    expect(parseStepParam('synthesize')).toBe('synthesize');
    expect(parseStepParam(null)).toBe('scope');
    expect(stepToParam('scope')).toBe('1');
    expect(stepToParam('grid')).toBe('2');
    expect(stepToParam('synthesize')).toBe('3');
  });

  it('aggregates worst check state, owner, and count across all findings in a cell (U6-18)', () => {
    const mixed = [
      { id: 'fn-new', owner: 'human', effective_check_state: 'checked', retracted: false },
      { id: 'fn-old', owner: 'agent', effective_check_state: 'objection', retracted: false },
    ];
    expect(summarizeCellBadge(mixed)).toEqual({
      state: 'objection',
      glyph: '⚠',
      owner: 'agent',
      count: 2,
    });

    const allHumanExpiredAndChecked = [
      { id: 'fn-1', owner: 'human', effective_check_state: 'checked', retracted: false },
      { id: 'fn-2', owner: 'human', effective_check_state: 'expired', retracted: false },
    ];
    expect(summarizeCellBadge(allHumanExpiredAndChecked)).toEqual({
      state: 'expired',
      glyph: '↻',
      owner: 'human',
      count: 2,
    });

    const checkedAndRejected = [
      { id: 'fn-1', owner: 'human', effective_check_state: 'checked', retracted: false },
      { id: 'fn-2', owner: 'human', effective_check_state: 'rejected', retracted: false },
    ];
    expect(summarizeCellBadge(checkedAndRejected)).toEqual({
      state: 'checked',
      glyph: '✓',
      owner: 'human',
      count: 2,
    });
  });

  it('sorts extraction grid rows deterministically with natural order (U6-20)', () => {
    const rows = [
      { source_id: 's3', title: 'Trial 10', slug: 'trial-10', year: 2021, authors: ['Zulu, A.'] },
      { source_id: 's1', title: 'Trial 2', slug: 'trial-2', year: 2024, authors: ['Alpha, B.'] },
      { source_id: 's2', title: 'Trial 1', slug: 'trial-1', year: 2019, authors: ['Mid, C.'] },
    ];
    expect(sortGridRows(rows, 'title').map((r) => r['title'])).toEqual(['Trial 1', 'Trial 2', 'Trial 10']);
    expect(sortGridRows(rows, 'year_asc').map((r) => r['year'])).toEqual([2019, 2021, 2024]);
    expect(sortGridRows(rows, 'year_desc').map((r) => r['year'])).toEqual([2024, 2021, 2019]);
    expect(sortGridRows(rows, 'author').map((r) => r['slug'])).toEqual(['trial-2', 'trial-1', 'trial-10']);
  });

  it('detects missing vs present second-reader extractions in Compare blind (U6-9)', () => {
    const emptyGrid = { review: { id: 'rev-1' }, rows: [{ source_id: 's1', title: 'Paper 1', cells: {} }] };
    expect(parseCompareBlindResponse([], emptyGrid)).toEqual({
      diffs: [],
      blindCount: 0,
      hasBlindData: false,
    });

    const gridWithBlinds = {
      review: { id: 'rev-1' },
      rows: [{ source_id: 's1', title: 'Paper 1', cells: {} }],
      blind_extractions: [
        {
          source_id: 's1',
          stance: 'contests',
          cells: { rq_1: { value: 'No effect observed', stance: 'contests', quote: 'p = 0.42' } },
        },
      ],
    };
    const parsedZeroDiff = parseCompareBlindResponse([], gridWithBlinds);
    expect(parsedZeroDiff.hasBlindData).toBe(true);
    expect(parsedZeroDiff.blindCount).toBe(1);
    expect(parsedZeroDiff.diffs).toHaveLength(0);

    const extracted = extractBlindData(gridWithBlinds);
    expect(extracted.bySource.get('s1')?.cells['rq_1']).toEqual({
      value: 'No effect observed',
      stance: 'contests',
      quote: 'p = 0.42',
    });

    const parsedWithDiff = parseCompareBlindResponse(
      [{ item_id: 'fn-1', source_id: 's1', column: 'rq_1', first: 'supports', blind: 'contests' }],
      emptyGrid,
    );
    expect(parsedWithDiff.hasBlindData).toBe(true);
    expect(parsedWithDiff.blindCount).toBe(1);
    expect(parsedWithDiff.diffs).toHaveLength(1);
  });

  it('uses descriptive offline agent tooltip strings (U6-33)', () => {
    expect(OFFLINE_AGENT_TOOLTIP).toContain('bin/litkit-sbx serve');
    expect(CODING_OFFLINE_AGENT_TOOLTIP).toContain('bin/litkit-sbx serve');
  });

  it('explains every Literature Review column preset with matching columns', () => {
    expect(COLUMN_PRESETS.map((p) => p.key)).toEqual(['picots', 'picot', 'design', 'none']);
    for (const preset of COLUMN_PRESETS) {
      expect(preset.optionLabel.length).toBeGreaterThan(preset.label.length);
      expect(preset.summary.length).toBeGreaterThan(20);
      expect(getColumnPresetMeta(preset.key)).toBe(preset);
      for (const col of preset.columns) {
        expect(preset.optionLabel).toContain(col.label);
        expect(preset.summary).toContain(col.label);
      }
    }
    expect(getColumnPresetMeta('picots').columns.map((c) => c.key)).toEqual([
      'population',
      'intervention',
      'comparison',
      'outcome',
      'time',
      'setting',
    ]);
    expect(getColumnPresetMeta('picot').columns.map((c) => c.key)).toEqual([
      'population',
      'intervention',
      'comparison',
      'outcome',
      'time',
    ]);
    expect(getColumnPresetMeta('design').columns.map((c) => c.key)).toEqual(['design', 'population', 'outcome']);
    expect(getColumnPresetMeta('none').columns).toEqual([]);
  });
});

describe('Coding helpers', () => {
  it('computes exact descendant code and passage deletion impact (U6-7)', () => {
    const nodes = [
      { id: 'n1', name: 'Theme 1', parent_id: null },
      { id: 'n2', name: 'Sub 1.1', parent_id: 'n1' },
      { id: 'n3', name: 'Code 1.1.1', parent_id: 'n2' },
      { id: 'n4', name: 'Code 1.1.2', parent_id: 'n2' },
      { id: 'n5', name: 'Other Theme', parent_id: null },
    ];
    const assignments = [
      { code_id: 'n3', quote_id: 'q1' },
      { code_id: 'n3', quote_id: 'q2' },
      { code_id: 'n4', quote_id: 'q3' },
      { code_id: 'n5', quote_id: 'q4' },
    ];
    expect(computeCodeDeleteImpact(nodes, assignments, 'n1')).toEqual({
      descendantCount: 3,
      passageCount: 3,
    });
    expect(computeCodeDeleteImpact(nodes, assignments, 'n3')).toEqual({
      descendantCount: 0,
      passageCount: 2,
    });
  });

  it('sorts coded passages numerically by page and line number (U6-21)', () => {
    const passages = [
      { source_slug: 'iv-1', lines: [20], locator: 'l. 20', created_at: '2026-01-01T00:00:05Z' },
      { source_slug: 'iv-1', lines: [11, 12], locator: 'l. 11–12', created_at: '2026-01-01T00:00:01Z' },
      { source_slug: 'iv-1', lines: [2], locator: 'l. 2', created_at: '2026-01-01T00:00:04Z' },
      { source_slug: 'iv-1', lines: [17], locator: 'l. 17', created_at: '2026-01-01T00:00:03Z' },
      { source_slug: 'iv-1', lines: [14], locator: 'l. 14', created_at: '2026-01-01T00:00:02Z' },
    ];
    const sorted = [...passages].sort(compareAssignmentsByLocator);
    expect(sorted.map((p) => extractFirstLineNumber(p))).toEqual([2, 11, 14, 17, 20]);
  });

  it('builds Reader jump query params with page, line, and quote (U6-22)', () => {
    expect(
      buildPassageReaderParams({
        page: 4,
        lines: [74, 75],
        quote_text: 'After three consecutive night shifts I cannot sleep.',
      }),
    ).toEqual({
      page: 4,
      line: 74,
      quote: 'After three consecutive night shifts I cannot sleep.',
    });
    expect(buildPassageReaderParams({ locator: 'l. 12', quote_text: 'Short quote' })).toEqual({
      line: 12,
      quote: 'Short quote',
    });
  });

  it('filters code tree nodes while preserving matching ancestors and filters passages by text, speaker, source, study (U6-28)', () => {
    const nodes = [
      { id: 't1', name: 'Recovery', path: 'Recovery', parent_id: null, definition: '' },
      { id: 't2', name: 'Sleep', path: 'Recovery › Sleep', parent_id: 't1', definition: 'Circadian rest' },
      { id: 't3', name: 'Exercise', path: 'Recovery › Exercise', parent_id: 't1', definition: '' },
    ];
    expect(filterCodeTreeNodes(nodes, 'circadian').map((n) => n['id'])).toEqual(['t1', 't2']);
    expect(filterCodeTreeNodes(nodes, '').map((n) => n['id'])).toEqual(['t1', 't2', 't3']);

    const passage = {
      source_id: 's1',
      source_slug: 'iv-nurse-1',
      source_title: 'Nurse Interview 1',
      speaker: 'P1',
      quote_text: 'Night shifts disrupt morning recovery.',
      note: 'mentions ward schedule',
      code_name: 'Sleep',
    };
    const studyLookup = (sid: string) => (sid === 's1' ? 'Shift Study' : '');
    expect(
      matchesPassageFilters(passage, {
        search: 'disrupt ward',
        speaker: 'P1',
        study: 'Shift Study',
        sourceId: 's1',
        studyNameOfSource: studyLookup,
      }),
    ).toBe(true);
    expect(
      matchesPassageFilters(passage, {
        search: '',
        speaker: 'P2',
        study: '',
        sourceId: '',
        studyNameOfSource: studyLookup,
      }),
    ).toBe(false);
    expect(
      matchesPassageFilters(passage, {
        search: '',
        speaker: '',
        study: 'Other Study',
        sourceId: '',
        studyNameOfSource: studyLookup,
      }),
    ).toBe(false);
  });

  it('generates formula-safe RFC 4180 CSV for the coding matrix (U6-31)', () => {
    expect(csvEscapeCell('=CMD()', false)).toBe("'=CMD()");
    expect(csvEscapeCell('+SUM(A1)', false)).toBe("'+SUM(A1)");
    expect(csvEscapeCell('  =CMD()', false)).toBe("'  =CMD()");
    expect(csvEscapeCell('|calc', false)).toBe("'|calc");
    expect(csvEscapeCell('A, "B"', false)).toBe('"A, ""B"""');
    expect(csvEscapeCell(12, true)).toBe('12');

    const csv = buildCodingMatrixCsv(
      [{ id: 's1', slug: 'iv-1' }, { id: 's2', slug: '=evil,src' }],
      [
        {
          code_id: 'c1',
          name: '=Injected, Code',
          depth: 2,
          path: 'Theme 1 › =Injected, Code',
          total_count: 3,
          counts: { s1: 2, s2: 1 },
        },
      ],
    );
    const lines = csv.trim().split('\r\n');
    expect(lines[0]).toBe('Code,Tier,Path,Total,iv-1,"\'=evil,src"');
    expect(lines[1]).toBe('"\'=Injected, Code",T2,"Theme 1 › =Injected, Code",3,2,1');
  });

  it('excludes rejected nodes and their descendants via computeRejectedNodeIds and exposes canonical PROFILE_FIELD_OPTIONS', () => {
    const nodes = [
      { id: 'a', parent_id: null, check_state: 'checked' },
      { id: 'b', parent_id: 'a', check_state: 'rejected' },
      { id: 'c', parent_id: 'b', check_state: 'unchecked' },
      { id: 'd', parent_id: 'a', check_state: 'unchecked' },
    ];
    const rej = computeRejectedNodeIds(nodes);
    expect(rej.has('b')).toBe(true);
    expect(rej.has('c')).toBe(true);
    expect(rej.has('a')).toBe(false);
    expect(rej.has('d')).toBe(false);

    expect(PROFILE_FIELD_OPTIONS.map((o) => o.key)).toEqual([
      'population',
      'intervention',
      'comparison',
      'outcome',
      'time',
      'setting',
      'design',
    ]);
  });

  it('recognizes 0-disagreement blind comparisons when review_grid includes blind_extractions and blind_count', () => {
    const grid = {
      blind_count: 1,
      blind_extractions: [
        {
          source_id: 's1',
          stance: 'supports',
          cells: {
            'rq:rq-1': { value: 'Blind agrees: -20% RAM', stance: 'supports', quote: 'cut memory usage by 20 percent' },
          },
        },
      ],
      rows: [],
    };
    const parsed = parseCompareBlindResponse([], grid);
    expect(parsed.hasBlindData).toBe(true);
    expect(parsed.blindCount).toBe(1);
    expect(parsed.diffs).toEqual([]);
    const extracted = extractBlindData(grid);
    expect(extracted.count).toBe(1);
    expect(extracted.bySource.get('s1')?.cells['rq:rq-1']?.value).toBe('Blind agrees: -20% RAM');
    expect(extracted.bySource.get('s1')?.cells['rq:rq-1']?.quote).toBe('cut memory usage by 20 percent');
  });

  it('screens undecided review sources via title+abstract endpoint and builds annotated abstract previews', async () => {
    const screenCalls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      let body: Record<string, unknown> | null = null;
      if (req && method !== 'GET') {
        try { body = (await req.clone().json()) as Record<string, unknown>; } catch { body = null; }
      } else if (typeof init?.body === 'string') {
        try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
      }
      if (url.includes('/api/reviews/rev-1/screen-sources') && method === 'POST') {
        screenCalls.push({ url, body });
        const sids = (body?.['source_ids'] as string[] | undefined) ?? [];
        const inc = sids.includes('s1') ? 1 : 0;
        const exc = sids.includes('s3') ? 1 : 0;
        return new Response(JSON.stringify({ review_id: 'rev-1', scanned: sids.length, included: inc, excluded: exc, results: [], skipped: [], method: 'opencode' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const origFetch = globalThis.fetch;
    const OrigReq = globalThis.Request;
    class RelRequest extends OrigReq {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        const resolved = typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:8765${input}` : input;
        super(resolved, init);
      }
    }
    (globalThis as Record<string, unknown>)['Request'] = RelRequest;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      const api = new ApiService();
      const injector = Injector.create({
        providers: [
          { provide: ApiService, useValue: api },
          { provide: DestroyRef, useValue: { onDestroy: () => () => {} } },
          { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
          { provide: ɵEffectScheduler, useValue: { add: () => {}, flush: () => {}, remove: () => {} } },
          { provide: ɵAfterRenderManager, useValue: { execute: () => {}, impl: null } },
          { provide: EventsService, useValue: { revision: () => 0, lastTables: () => [] } },
          { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({})), queryParamMap: of(convertToParamMap({})) } },
          { provide: Router, useValue: { navigate: vi.fn() } },
          { provide: ToastService, useValue: { show: vi.fn() } },
          { provide: CheckService, useValue: {} },
          { provide: CiteModalService, useValue: { openSource: vi.fn() } },
          { provide: WorkspaceStateService, useValue: { online: () => true } },
          { provide: ElementRef, useValue: { nativeElement: { querySelector: () => null } } },
        ],
      });
      const comp = runInInjectionContext(injector, () => new ReviewsComponent());
      comp.papers.set([
        { id: 's1', slug: 'p1', title: 'AI Teamwork' },
        { id: 's2', slug: 'p2', title: 'Already Decided' },
        { id: 's3', slug: 'p3', title: 'Qubits' },
      ]);
      const gridData = {
        review: { id: 'rev-1', slug: 'ai-rev', title: 'AI Review' },
        inclusions: [
          { source_id: 's2', decision: 'include', owner: 'human', reason: 'Confirmed' },
        ],
        rows: [],
        abstracts: {
          s1: {
            text: 'Context intro. We evaluate AI pair programming across 42 engineering teams. Closing remarks.',
            is_abstract: true,
          },
        },
      };
      comp.grid.set(gridData);

      // Only undecided s1 and s3 are screenable (s2 already decided by human)
      expect(comp.screenableCandidates().map((s) => s['id'])).toEqual(['s1', 's3']);

      await comp.screenReviewAbstracts(gridData);
      expect(screenCalls.map((c) => c.body?.['source_ids'])).toEqual([['s1'], ['s3']]);

      // Annotated abstract preview highlights the verbatim reason inline and toggles full view
      const prev = comp.candidateAbstractPreview('s1', 'We evaluate AI pair programming across 42 engineering teams.');
      expect(prev.hasAbstract).toBe(true);
      expect(prev.hasMatch).toBe(true);
      expect(prev.snippetSegments.some((seg) => seg.highlight && seg.text.includes('42 engineering teams'))).toBe(true);
      expect(comp.isAbstractExpanded('s1')).toBe(false);
      comp.toggleAbstractExpanded('s1');
      expect(comp.isAbstractExpanded('s1')).toBe(true);

      // Navigating to another review mid-screening does not overwrite the newly opened review's grid
      const gridB = { review: { id: 'rev-2', slug: 'other-rev', title: 'Other Review' }, inclusions: [], rows: [], abstracts: {} };
      comp.grid.set(gridB);
      const gridCallsBefore = fetchMock.mock.calls.filter(([u]) => String(u instanceof Request ? u.url : u).includes('/api/reviews/rev-1/grid')).length;
      await comp.screenReviewAbstracts(gridData);
      const gridCallsAfter = fetchMock.mock.calls.filter(([u]) => String(u instanceof Request ? u.url : u).includes('/api/reviews/rev-1/grid')).length;
      expect(gridCallsAfter).toBe(gridCallsBefore);
      expect((comp.grid()?.['review'] as Record<string, unknown>)?.['id']).toBe('rev-2');
    } finally {
      globalThis.fetch = origFetch;
      (globalThis as Record<string, unknown>)['Request'] = OrigReq;
    }
  });
});

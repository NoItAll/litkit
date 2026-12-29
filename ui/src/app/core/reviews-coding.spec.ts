import '@angular/compiler';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ElementRef, Injector, runInInjectionContext } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { ApiService } from './api.service';
import { CheckService } from './check.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import {
  baseAngularProviders,
  installRelativeRequest,
  jsonResponse,
  restoreRequest,
  withMockBrowserEnv,
} from './test-harness';
import { ToastService } from './toast.service';
import { WorkspaceStateService } from './workspace-state.service';
import {
  CODING_OFFLINE_AGENT_TOOLTIP,
  CodingComponent,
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
import { PROFILE_FIELD_OPTIONS } from './ui-utils';
import {
  COLUMN_PRESETS,
  OFFLINE_AGENT_TOOLTIP,
  STUDY_PROFILE_FIELDS,
  buildBatchConfirmDetails,
  buildReviewRqOptions,
  extractBlindData,
  extractReviewScopeCollections,
  filterCandidatesByCollections,
  formatRqColumnLabel,
  formatSourceAuthorsShort,
  getColumnPresetMeta,
  getStudyProfileFieldDef,
  mergeScopeCollections,
  parseCompareBlindResponse,
  parseReviewQuestions,
  parseStepParam,
  planScreeningAction,
  resolveScreeningReason,
  sortGridRows,
  statusIconMeta,
  stepToParam,
  summarizeCellBadge,
  syncColumnsWithQuestions,
} from '../features/reviews/review-helpers';
import { ReviewsComponent } from '../features/reviews/reviews.component';
import { ReviewsStore } from '../features/reviews/reviews.store';
import { ReviewCellInspectorComponent } from '../features/reviews/review-cell-inspector.component';
import { ReviewConfigFormComponent } from '../features/reviews/review-config-form.component';
import { ReviewGridComponent } from '../features/reviews/review-grid.component';
import { ReviewScreeningComponent } from '../features/reviews/review-screening.component';
import { ReviewSynthesizeComponent } from '../features/reviews/review-synthesize.component';
import { SourceCardComponent, extractSourceCardView } from '../shared/source-card.component';
import { Location } from '@angular/common';
import { SynthComponent } from '../features/synth/synth.component';
import { UnsavedNotesService } from './unsaved-notes.service';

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

  it('syncs RQ grid column headers when questions are edited while preserving custom labels, removed columns, and resolved rq- IDs (U6-11 / FE-H1)', () => {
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

    // Custom labels are preserved and explicitly removed rq_N columns are not resurrected
    const withCustom = [
      { key: 'population', label: 'Population', kind: 'profile' },
      { key: 'rq_1', label: 'Primary efficacy', kind: 'finding' },
    ];
    const synced = syncColumnsWithQuestions(
      withCustom,
      ['Updated Q1', 'Q2 removed previously', 'Brand new Q3'],
      {},
      {
        previousQuestions: ['Original Q1', 'Q2 removed previously'],
        removedKeys: new Set(['rq_2']),
      },
    );
    expect(synced.map((c) => c.key)).toEqual(['population', 'rq_1', 'rq_3']);
    expect(synced[1].label).toBe('Primary efficacy');
    expect(synced[2].label).toBe('RQ3: Brand new Q3');

    // Workspace rq- IDs resolve to their statement text instead of raw IDs
    const rqMap = new Map([['rq-a1b2c3d4', 'Does sleep restriction impair memory?']]);
    expect(formatRqColumnLabel('rq-a1b2c3d4', 0, rqMap)).toBe('RQ1: Does sleep restriction impair mem…');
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
    installRelativeRequest();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      const api = new ApiService();
      const baseInjector = Injector.create({
        providers: [
          { provide: ApiService, useValue: api },
          ...baseAngularProviders(),
          { provide: EventsService, useValue: { revision: () => 0, tablesSince: () => [] } },
          { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({})), queryParamMap: of(convertToParamMap({})) } },
          { provide: Router, useValue: { navigate: vi.fn() } },
          { provide: ToastService, useValue: { show: vi.fn() } },
          { provide: CheckService, useValue: {} },
          { provide: CiteModalService, useValue: { openSource: vi.fn() } },
          { provide: WorkspaceStateService, useValue: { online: () => true, settings: () => ({ default_model: 'litellm/main', small_model: 'litellm/small', second_reader_model: '' }) } },
          { provide: ElementRef, useValue: { nativeElement: { querySelector: () => null } } },
        ],
      });
      const store = runInInjectionContext(baseInjector, () => new ReviewsStore());
      const injector = Injector.create({
        parent: baseInjector,
        providers: [{ provide: ReviewsStore, useValue: store }],
      });
      const screening = runInInjectionContext(injector, () => new ReviewScreeningComponent());
      store.papers.set([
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
      store.grid.set(gridData);

      // Only undecided s1 and s3 are screenable (s2 already decided by human)
      expect(store.screenableCandidates().map((s) => s['id'])).toEqual(['s1', 's3']);

      await store.screenReviewAbstracts(undefined, gridData);
      expect(screenCalls.map((c) => c.body?.['source_ids'])).toEqual([['s1'], ['s3']]);

      // Annotated abstract preview highlights the verbatim reason inline and is shown by default
      const prev = screening.candidateAbstractPreview('s1', 'We evaluate AI pair programming across 42 engineering teams.');
      expect(prev.hasAbstract).toBe(true);
      expect(prev.hasMatch).toBe(true);
      expect(prev.snippetSegments.some((seg) => seg.highlight && seg.text.includes('42 engineering teams'))).toBe(true);
      expect(store.showAbstracts()).toBe(true);
      expect(screening.isAbstractVisible('s1')).toBe(true);
      screening.toggleAbstractVisible('s1');
      expect(screening.isAbstractVisible('s1')).toBe(false);
      expect(screening.collapsedAbstracts().has('s1')).toBe(true);
      screening.toggleAbstractVisible('s1');
      expect(screening.isAbstractVisible('s1')).toBe(true);

      // Navigating to another review mid-screening does not overwrite the newly opened review's grid
      const gridB = { review: { id: 'rev-2', slug: 'other-rev', title: 'Other Review' }, inclusions: [], rows: [], abstracts: {} };
      store.grid.set(gridB);
      const gridCallsBefore = fetchMock.mock.calls.filter(([u]) => String(u instanceof Request ? u.url : u).includes('/api/reviews/rev-1/grid')).length;
      await store.screenReviewAbstracts(undefined, gridData);
      const gridCallsAfter = fetchMock.mock.calls.filter(([u]) => String(u instanceof Request ? u.url : u).includes('/api/reviews/rev-1/grid')).length;
      expect(gridCallsAfter).toBe(gridCallsBefore);
      expect((store.grid()?.['review'] as Record<string, unknown>)?.['id']).toBe('rev-2');
    } finally {
      globalThis.fetch = origFetch;
      restoreRequest();
    }
  });
});

describe('Literature Reviews UI improvements', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const reviewsSrc = readFileSync(resolve(here, '../features/reviews/reviews.component.ts'), 'utf-8');
  const reviewGridSrc = readFileSync(resolve(here, '../features/reviews/review-grid.component.ts'), 'utf-8');
  const reviewScreeningSrc = readFileSync(resolve(here, '../features/reviews/review-screening.component.ts'), 'utf-8');
  const reviewInspectorSrc = readFileSync(resolve(here, '../features/reviews/review-cell-inspector.component.ts'), 'utf-8');
  const reviewConfigSrc = readFileSync(resolve(here, '../features/reviews/review-config-form.component.ts'), 'utf-8');
  const citeModalSrc = readFileSync(resolve(here, '../shared/cite-modal.component.ts'), 'utf-8');
  const batchConfirmSrc = readFileSync(resolve(here, '../features/reviews/batch-confirm-modal.component.ts'), 'utf-8');
  const sourceCardSrc = readFileSync(resolve(here, '../shared/source-card.component.ts'), 'utf-8');

  function makeReviewsComponent(
    fetchImpl: (url: string, method: string, body: Record<string, unknown> | null) => Response | Promise<Response>,
  ): {
    comp: ReviewsComponent;
    store: ReviewsStore;
    injector: Injector;
    toastShow: ReturnType<typeof vi.fn>;
    cleanup: () => void;
  } {
    const origFetch = globalThis.fetch;
    installRelativeRequest();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      let body: Record<string, unknown> | null = null;
      if (req && method !== 'GET' && method !== 'DELETE') {
        try {
          body = (await req.clone().json()) as Record<string, unknown>;
        } catch {
          body = null;
        }
      } else if (typeof init?.body === 'string') {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          body = null;
        }
      }
      return fetchImpl(url, method, body);
    }) as unknown as typeof fetch;

    const toastShow = vi.fn();
    const api = new ApiService();
    const baseInjector = Injector.create({
      providers: [
        { provide: ApiService, useValue: api },
        ...baseAngularProviders(),
        { provide: EventsService, useValue: { revision: () => 0, tablesSince: () => [] } },
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({})), queryParamMap: of(convertToParamMap({})) } },
        { provide: Router, useValue: { navigate: vi.fn() } },
        { provide: ToastService, useValue: { show: toastShow, copy: vi.fn() } },
        { provide: CheckService, useValue: {} },
        { provide: CiteModalService, useValue: { openSource: vi.fn(), state: () => null } },
        { provide: WorkspaceStateService, useValue: { online: () => true, settings: () => ({ default_model: 'litellm/main', small_model: 'litellm/small', second_reader_model: '' }) } },
        { provide: ElementRef, useValue: { nativeElement: { querySelector: () => null } } },
      ],
    });
    const store = runInInjectionContext(baseInjector, () => new ReviewsStore());
    const injector = Injector.create({
      parent: baseInjector,
      providers: [{ provide: ReviewsStore, useValue: store }],
    });
    const comp = runInInjectionContext(injector, () => new ReviewsComponent());
    return {
      comp,
      store,
      injector,
      toastShow,
      cleanup: () => {
        globalThis.fetch = origFetch;
        restoreRequest();
      },
    };
  }

  it('maps screening statuses to accessible icon glyphs, labels, and kinds', () => {
    expect(statusIconMeta({ decision: '', owner: '', cssClass: 'undecided', label: 'Undecided' })).toEqual({
      glyph: '○',
      label: 'Undecided',
      kind: 'undecided',
    });
    expect(statusIconMeta({ decision: 'include', owner: 'human', cssClass: 'included', label: 'Included' })).toEqual({
      glyph: '✓',
      label: 'Included',
      kind: 'included',
    });
    expect(statusIconMeta({ decision: 'exclude', owner: 'human', cssClass: 'excluded', label: 'Excluded' })).toEqual({
      glyph: '✗',
      label: 'Excluded',
      kind: 'excluded',
    });
    expect(statusIconMeta({ decision: 'include', owner: 'agent', cssClass: 'proposed', label: 'Proposed: include' })).toEqual({
      glyph: '✓',
      label: 'Proposed: include (AI)',
      kind: 'proposed-include',
    });
    expect(statusIconMeta({ decision: 'exclude', owner: 'agent', cssClass: 'proposed', label: 'Proposed: exclude' })).toEqual({
      glyph: '✗',
      label: 'Proposed: exclude (AI)',
      kind: 'proposed-exclude',
    });
    expect(statusIconMeta({ decision: 'maybe', owner: 'agent', cssClass: 'proposed', label: 'Proposed: maybe' })).toEqual({
      glyph: '?',
      label: 'Proposed: maybe (AI)',
      kind: 'proposed-maybe',
    });
  });

  it('renders Step 1 columns in Source | Reason | Status | Decision order with multi-line textarea, accessible controls, and honest Delete copy', () => {
    // Parent wires all 6 extracted child components
    expect(reviewsSrc).toContain('<lk-review-config-form');
    expect(reviewsSrc).toContain('<lk-review-screening');
    expect(reviewsSrc).toContain('<lk-review-grid');
    expect(reviewsSrc).toContain('<lk-review-cell-inspector');
    expect(reviewsSrc).toContain('<lk-review-synthesize');
    expect(reviewsSrc).toContain('<lk-batch-confirm-modal');
    expect(reviewsSrc).toContain('textarea[data-reason-src=');

    // Step 1 Screening table & source card drawer live in ReviewScreeningComponent
    const theadMatch = reviewScreeningSrc.match(
      /<th>Source<\/th>\s*<th class="reason-col">Reason<\/th>\s*<th class="status-col">Status<\/th>\s*<th class="col-screen">Decision<\/th>/,
    );
    expect(theadMatch).not.toBeNull();
    expect(reviewScreeningSrc).toMatch(/<textarea\b[^>]*\brows="3"[^>]*\bclass="inline-reason"/s);
    expect(reviewScreeningSrc).toContain('<lk-source-card');
    expect(reviewScreeningSrc).toContain('aria-live="polite"');

    // Cell Inspector close button, rejection note, and honest Delete copy live in ReviewCellInspectorComponent
    expect(reviewInspectorSrc).toContain('aria-label="Close cell inspector"');
    expect(reviewInspectorSrc).toContain('class="ghost sm icon-close-btn"');
    expect(reviewInspectorSrc).not.toContain('Delete entry from grid');
    expect(reviewInspectorSrc).not.toContain('Reject & Delete');
    expect(reviewInspectorSrc).toContain('Delete profile field from this paper (affects all reviews)?');
    expect(reviewInspectorSrc).toContain('Delete finding everywhere?');
    expect(reviewInspectorSrc).toContain("pcell['check_note']");
    expect(reviewInspectorSrc).toContain("pcell['check_state'] === 'rejected' ? 'Rejection note:' : 'Note:'");
    // Dynamic [name] on NgModel controls must also bind [attr.name] so the DOM name attribute is rendered
    expect(reviewInspectorSrc).toMatch(/<input\b[^>]*\[name\]="name"[^>]*\[attr\.name\]="name"/s);
    expect(reviewInspectorSrc).toMatch(/<select\b[^>]*\[name\]="name"[^>]*\[attr\.name\]="name"/s);

    // Batch confirmation modal backdrop and autofocus cancel button live in BatchConfirmModalComponent
    expect(batchConfirmSrc).toContain('background: var(--backdrop)');
    expect(batchConfirmSrc).toMatch(/<button\b[^>]*\bdata-autofocus\b[^>]*\(click\)="cancel\.emit\(\)"/);
  });

  it('filters candidate papers by collection scope including nested sub-collections and preserves out-of-scope decisions', async () => {
    const collections = [
      { id: 'c-root', name: 'Medicine', path: 'Medicine', parent_id: null },
      { id: 'c-child', name: 'Sleep', path: 'Medicine › Sleep', parent_id: 'c-root' },
      { id: 'c-grand', name: 'Insomnia', path: 'Medicine › Sleep › Insomnia', parent_id: 'c-child' },
      { id: 'c-other', name: 'Finance', path: 'Finance', parent_id: null },
    ];
    const papers = [
      { id: 's1', slug: 'p-root', title: 'General Medicine', collections: ['Medicine'] },
      { id: 's2', slug: 'p-child', title: 'Sleep Architecture', collections: ['Sleep'] },
      { id: 's3', slug: 'p-grand', title: 'Insomnia CBT', collections: ['Insomnia'] },
      { id: 's4', slug: 'p-other', title: 'Stock Markets', collections: ['Finance'] },
    ];

    expect(filterCandidatesByCollections(papers, [], collections).map((p) => p['id'])).toEqual(['s1', 's2', 's3', 's4']);
    expect(filterCandidatesByCollections(papers, ['Medicine'], collections).map((p) => p['id'])).toEqual(['s1', 's2', 's3']);
    expect(filterCandidatesByCollections(papers, ['Sleep'], collections).map((p) => p['id'])).toEqual(['s2', 's3']);
    expect(filterCandidatesByCollections(papers, ['Finance'], collections).map((p) => p['id'])).toEqual(['s4']);

    expect(mergeScopeCollections({ studies: ['cohort-1'] }, ['Medicine'])).toEqual({
      studies: ['cohort-1'],
      collections: ['Medicine'],
    });
    expect(mergeScopeCollections({ studies: ['cohort-1'], collections: ['Medicine'] }, [])).toEqual({
      studies: ['cohort-1'],
    });

    const patchCalls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    const postCalls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    const { comp, store, cleanup } = makeReviewsComponent((url, method, body) => {
      if (method === 'PATCH' && url.includes('/api/reviews/rev-1')) {
        patchCalls.push({ url, body });
        return new Response(JSON.stringify({ id: 'rev-1', slug: 'r1', title: 'R1', scope: body?.['scope'] ?? {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'POST' && url.endsWith('/api/reviews')) {
        postCalls.push({ url, body });
        return new Response(JSON.stringify({ id: 'rev-new', slug: 'scoped-rev', title: 'Scoped Review' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    try {
      store.collections.set(collections);
      store.papers.set(papers);
      const gridData = {
        review: { id: 'rev-1', slug: 'r1', title: 'R1', scope: { studies: ['st-1'], collections: ['Sleep'] } },
        inclusions: [
          { source_id: 's4', decision: 'include', owner: 'human', reason: 'Kept from earlier' },
        ],
        rows: [],
        abstracts: {},
      };
      store.grid.set(gridData);

      expect(extractReviewScopeCollections(gridData)).toEqual(['Sleep']);
      expect(store.scopedPapers().map((p) => p['id'])).toEqual(['s2', 's3']);
      expect(store.screenableCandidates().map((p) => p['id'])).toEqual(['s2', 's3']);
      expect(store.screeningStats()).toEqual({ included: 0, excluded: 0, proposed: 0, undecided: 2 });
      expect(store.outOfScopeDecidedCount()).toBe(1);

      // Toggling collection persists via PATCH while preserving other scope keys
      await store.toggleReviewScopeCollection('Finance');
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0].body).toEqual({ scope: { studies: ['st-1'], collections: ['Sleep', 'Finance'] } });
      expect(store.scopedPapers().map((p) => p['id'])).toEqual(['s2', 's3', 's4']);
      expect(store.outOfScopeDecidedCount()).toBe(0);

      // Creating a new review with selected collections sends scope: { collections: [...] }
      comp.newTitle = 'Scoped Review';
      comp.newScopeCollections.set(['Medicine']);
      await comp.createReview();
      expect(postCalls).toHaveLength(1);
      expect(postCalls[0].body?.['scope']).toEqual({ collections: ['Medicine'] });
    } finally {
      cleanup();
    }
  });

  it('extracts and renders SourceCardComponent fields cleanly, filtering rejected items and without external anchors or unsafe HTML', () => {
    const sampleSource: Record<string, unknown> = {
      id: 'src-1',
      slug: 'smith-2025-sleep',
      title: 'Sleep Duration and Executive Control',
      year: 2025,
      authors: ['Smith, A.', 'Lee, B.'],
      venue: 'Nature Neuroscience',
      doi: '10.1038/s41593-025-0001-x',
      study_name: 'Cohort Alpha',
      collections: ['Medicine', 'Sleep', 'Medicine'],
      types: [
        { label: 'RCT', check_state: 'checked' },
        { label: 'BadType', check_state: 'rejected' },
        { label: 'RetractedType', retracted: true },
        'Empirical',
        'RCT',
      ],
      card: {
        summary: 'Controlled trial measuring working memory after sleep restriction.',
        main_result: 'Restricted sleep reduced accuracy by 14%.',
        read_mode: 'full',
      },
      card_owner: 'human',
      paper_questions: [
        { id: 'pq-1', question: 'Does 5h sleep impair executive control?', owner: 'human', check_state: 'checked' },
        { id: 'pq-2', question: 'Retracted aim', retracted: true },
        { id: 'pq-3', question: 'Rejected aim', owner: 'agent', check_state: 'rejected' },
      ],
      profile: {
        outcome: { value: 'Working memory accuracy', owner: 'human', check_state: 'checked' },
        population: { value: 'Healthy adults (N=120)', owner: 'agent', check_state: 'unchecked' },
        setting: { value: 'Rejected setting', owner: 'agent', check_state: 'rejected' },
        time: { value: 'Retracted time', owner: 'agent', retracted: true },
      },
    };

    const view = extractSourceCardView(sampleSource);
    expect(view.slug).toBe('smith-2025-sleep');
    expect(view.authors).toEqual(['Smith, A.', 'Lee, B.']);
    expect(view.doi).toBe('10.1038/s41593-025-0001-x');
    expect(view.studyName).toBe('Cohort Alpha');
    expect(view.collections).toEqual(['Medicine', 'Sleep']);
    expect(view.types).toEqual(['RCT', 'Empirical']);
    expect(view.hasCardSummary).toBe(true);
    expect(view.cardSummary).toContain('working memory');
    expect(view.cardMainResult).toContain('14%');
    expect(view.cardReadMode).toBe('full');
    expect(view.cardOwner).toBe('human');
    expect(view.paperQuestions.map((q) => q.question)).toEqual(['Does 5h sleep impair executive control?']);
    // Canonical PICOTS ordering puts population before outcome and excludes rejected/retracted entries
    expect(view.profileEntries.map((e) => e.key)).toEqual(['population', 'outcome']);

    // Whitespace-only title falls back to slug then 'Untitled source'
    expect(extractSourceCardView({ slug: 'fallback-slug', title: '   ' }).title).toBe('fallback-slug');
    expect(extractSourceCardView({ title: '   ' }).title).toBe('Untitled source');

    // Edge inputs: null/undefined, string authors (; and newlines), custom non-PICOTS sorting, main_result-only card
    const emptyView = extractSourceCardView(null);
    expect(emptyView.title).toBe('Untitled source');
    expect(emptyView.authors).toEqual([]);
    expect(emptyView.hasCardSummary).toBe(false);
    expect(emptyView.profileEntries).toEqual([]);

    const edgeView = extractSourceCardView({
      title: 'Edge Paper',
      authors: 'Ada Lovelace; Alan Turing\nGrace Hopper',
      card: { summary: '   ', main_result: 'Accuracy improved by 9%.' },
      profile: {
        zeta_metric: { value: 'Zeta', owner: 'agent', check_state: 'unchecked' },
        alpha_metric: 'Alpha plain string',
        design: { value: 'Cohort', owner: 'human', check_state: 'checked' },
        population: { value: 'Adults', owner: 'human', check_state: 'checked' },
        rejected_custom: { value: 'Bad', owner: 'agent', check_state: 'rejected' },
      },
      types: [
        { label: 'Cohort', check_state: 'checked' },
        { name: 'RejectedKind', check_state: 'rejected' },
      ],
      paper_questions: [
        { id: 'pq-ok', statement: 'Fallback statement text', owner: 'agent', check_state: 'unchecked' },
        { id: 'pq-rej', question: 'Should be hidden', owner: 'agent', check_state: 'rejected' },
      ],
    });
    expect(edgeView.authors).toEqual(['Ada Lovelace', 'Alan Turing', 'Grace Hopper']);
    expect(edgeView.hasCardSummary).toBe(true);
    expect(edgeView.cardSummary).toBe('');
    expect(edgeView.cardMainResult).toBe('Accuracy improved by 9%.');
    // Canonical PICOTS keys (population, design) precede custom keys sorted alphabetically (alpha_metric, zeta_metric)
    expect(edgeView.profileEntries.map((e) => e.key)).toEqual(['population', 'design', 'alpha_metric', 'zeta_metric']);
    expect(edgeView.types).toEqual(['Cohort']);
    expect(edgeView.paperQuestions.map((q) => q.question)).toEqual(['Fallback statement text']);

    // Verify template structure and copy-only DOI (no external anchors, href, or window.open)
    expect(sourceCardSrc).toContain('aria-label="Close source card"');
    expect(sourceCardSrc).toContain('Open in Reader →');
    expect(sourceCardSrc).toContain('openLabel');
    expect(sourceCardSrc).toContain('<mark class="abs-hl">');
    expect(sourceCardSrc).not.toMatch(/<a[\s>]|href\s*=|window\.open/i);

    // Instantiate SourceCardComponent in injection context and verify DOI copy helper
    const copySpy = vi.fn();
    const injector = Injector.create({
      providers: [{ provide: ToastService, useValue: { copy: copySpy, show: vi.fn() } }],
    });
    const cardComp = runInInjectionContext(injector, () => new SourceCardComponent());
    cardComp.copyDoi('10.1038/s41593-025-0001-x');
    expect(copySpy).toHaveBeenCalledWith('10.1038/s41593-025-0001-x', 'DOI copied');
    expect(cardComp.showStatusTag('agent', 'unchecked')).toBe(true);
    expect(cardComp.showStatusTag('human', 'checked')).toBe(false);
    expect(cardComp.statusTagText('agent', 'unchecked')).toBe('○ AI');
  });

  it('strictly separates ✗ Reject (verdict + required check_note) from explicit Delete (FE-H2)', async () => {
    const requests: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    const { store, injector, cleanup } = makeReviewsComponent((url, method, body) => {
      requests.push({ method, url, body });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      const colPop = { key: 'population', label: 'Population', kind: 'profile' };
      const gridData = {
        review: { id: 'rev-1', slug: 'r1', title: 'R1', columns: [colPop] },
        inclusions: [],
        rows: [{ source_id: 'src-1', slug: 'p1', title: 'Paper 1', cells: {} }],
        abstracts: {},
      };
      store.grid.set(gridData);
      const inspector = runInInjectionContext(injector, () => new ReviewCellInspectorComponent());
      store.selectCell(gridData.rows[0], colPop);

      // Profile cell: reject requires a non-empty note and NEVER calls DELETE
      inspector.openRejectTarget('profile:src-1:population');
      inspector.rejectNote = '';
      await inspector.executeReject('profile', '');
      expect(requests).toHaveLength(0);

      inspector.rejectNote = 'Wrong cohort';
      await inspector.executeReject('profile', '');
      expect(requests.some((r) => r.method === 'DELETE')).toBe(false);
      const checkProfileReq = requests.find((r) => r.url.includes('/api/sources/src-1/profile/population/check'));
      expect(checkProfileReq).toBeDefined();
      expect(checkProfileReq?.method).toBe('POST');
      expect(checkProfileReq?.body).toEqual({ verdict: 'reject', note: 'Wrong cohort' });

      // Finding cell: reject requires a non-empty note and NEVER calls DELETE
      inspector.openRejectTarget('item:fn-42');
      inspector.rejectNote = '   ';
      const beforeFindingRej = requests.length;
      await inspector.executeReject('finding', 'fn-42');
      expect(requests.length).toBe(beforeFindingRej);

      inspector.rejectNote = 'Unsupported claim';
      await inspector.executeReject('finding', 'fn-42');
      expect(requests.some((r) => r.method === 'DELETE')).toBe(false);
      const checkFindingReq = requests.find((r) => r.url.includes('/api/knowledge/items/fn-42/check'));
      expect(checkFindingReq).toBeDefined();
      expect(checkFindingReq?.body).toEqual({ verdict: 'reject', note: 'Unsupported claim' });

      // Explicit delete methods perform hard DELETE separately
      await store.deleteProfileCell('src-2', 'outcome');
      expect(requests.some((r) => r.method === 'DELETE' && r.url.includes('/api/sources/src-2/profile/outcome'))).toBe(true);
      await store.deleteFindingCell('fn-99');
      expect(requests.some((r) => r.method === 'DELETE' && r.url.includes('/api/knowledge/items/fn-99'))).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('preserves custom column labels and removed rq_N columns on saveConfig and resolves workspace rq- IDs (FE-H1)', async () => {
    const patchBodies: Array<Record<string, unknown> | null> = [];
    const { store, injector, cleanup } = makeReviewsComponent((url, method, body) => {
      if (method === 'PATCH' && url.includes('/api/reviews/rev-1')) {
        patchBodies.push(body);
      }
      return new Response(JSON.stringify({ id: 'rev-1', slug: 'r1', title: 'R1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      store.vaultItems.set([
        { id: 'rq-111111', kind: 'question', statement: 'Does caffeine improve reaction time?', retracted: false, check_state: 'checked' },
      ]);
      const gridData = {
        review: {
          id: 'rev-1',
          slug: 'r1',
          title: 'Caffeine Review',
          questions: ['rq-111111', 'What are side effects?'],
          columns: [
            { key: 'population', label: 'Population', kind: 'profile' },
            { key: 'rq_1', label: 'RQ1: Does caffeine improve reaction…', kind: 'finding' },
            { key: 'rq_2', label: 'RQ2: What are side effects?', kind: 'finding' },
          ],
        },
        inclusions: [],
        rows: [],
      };
      store.grid.set(gridData);

      const cfg = runInInjectionContext(injector, () => new ReviewConfigFormComponent());
      // Config textarea displays resolved statement text rather than raw rq- ID
      expect(cfg.cfgQuestionsText).toBe('Does caffeine improve reaction time?\nWhat are side effects?');

      // User renames rq_1 and removes rq_2
      cfg.updateColLabel(1, 'Reaction Time Delta');
      cfg.confirmRemoveCol('rq_2');
      await cfg.saveConfig();

      expect(patchBodies).toHaveLength(1);
      expect(patchBodies[0]?.['columns']).toEqual([
        { key: 'population', label: 'Population', kind: 'profile' },
        { key: 'rq_1', label: 'Reaction Time Delta', kind: 'finding' },
      ]);
      // Unchanged resolved rq- question keeps its canonical rq- ID
      expect(patchBodies[0]?.['questions']).toEqual(['rq-111111', 'What are side effects?']);
    } finally {
      cleanup();
    }
  });

  it('guards openAddFindingForm against stale quote responses, checks proposal dismiss errors, and splits string authors (FE-H3 / FE-M4)', async () => {
    expect(formatSourceAuthorsShort({ authors: 'Smith, A.; Lee, B.; Kim, C.' })).toBe('Smith, A. et al.');
    expect(formatSourceAuthorsShort({ authors: 'Smith, A.\nLee, B.' })).toBe('Smith, A., Lee, B.');

    let resolveFirstQuotes!: (res: Response) => void;
    let resolveSecondQuotes!: (res: Response) => void;
    const { comp, store, injector, toastShow, cleanup } = makeReviewsComponent((url, method) => {
      if (method === 'GET' && url.includes('/api/quotes') && url.includes('source_id=s1')) {
        return new Promise<Response>((r) => {
          resolveFirstQuotes = r;
        });
      }
      if (method === 'GET' && url.includes('/api/quotes') && url.includes('source_id=s2')) {
        return new Promise<Response>((r) => {
          resolveSecondQuotes = r;
        });
      }
      if (method === 'POST' && url.includes('/api/proposals/prop-err/dismiss')) {
        return new Response(JSON.stringify({ detail: 'Dismiss failed' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      const gridData = {
        review: {
          id: 'rev-1',
          slug: 'r1',
          title: 'R1',
          columns: [{ key: 'rq_1', label: 'RQ1', kind: 'finding' }],
        },
        inclusions: [],
        rows: [
          { source_id: 's1', slug: 'p1', title: 'Paper 1', cells: {} },
          { source_id: 's2', slug: 'p2', title: 'Paper 2', cells: {} },
        ],
      };
      store.grid.set(gridData);
      store.inclusionProposals.set([
        { id: 'prop-err', target_id: 'rev-1:s1', after: { decision: 'include', reason: 'AI' } },
      ]);

      // Proposal dismiss error is surfaced rather than silently ignored
      await store.decideSource('s1', 'p1', 'exclude', 'prop-err');
      expect(toastShow).toHaveBeenCalledWith('Dismiss failed', 'error');
      expect(store.rowErrors()['s1']).toBe('Dismiss failed');

      // Stale quote response from Paper 1 cannot overwrite Paper 2's add-finding dropdown
      const inspector = runInInjectionContext(injector, () => new ReviewCellInspectorComponent());
      store.selectCell(gridData.rows[0], gridData.review.columns[0]);
      const p1Req = inspector.openAddFindingForm();
      store.selectCell(gridData.rows[1], gridData.review.columns[0]);
      const p2Req = inspector.openAddFindingForm();

      resolveSecondQuotes(
        new Response(JSON.stringify([{ id: 'q-p2', text: 'Quote from Paper 2' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await p2Req;
      expect(inspector.cellSourceQuotes().map((q) => q['id'])).toEqual(['q-p2']);
      expect(inspector.addFindingQuoteId).toBe('q-p2');

      resolveFirstQuotes(
        new Response(JSON.stringify([{ id: 'q-p1', text: 'Stale quote from Paper 1' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await p1Req;
      expect(inspector.cellSourceQuotes().map((q) => q['id'])).toEqual(['q-p2']);
      expect(inspector.addFindingQuoteId).toBe('q-p2');

      // Escape cancels active inspector subform first, then closes inspector on second press
      store.step.set('grid');
      expect(inspector.addingFindingOpen()).toBe(true);
      const fakeTextarea = { tagName: 'TEXTAREA', isContentEditable: false } as unknown as HTMLElement;
      comp.onDocumentKeydown({ key: 'Escape', target: fakeTextarea, preventDefault: vi.fn() } as unknown as KeyboardEvent);
      expect(inspector.addingFindingOpen()).toBe(false);
      expect(store.selectedCell()).not.toBeNull();
      comp.onDocumentKeydown({ key: 'Escape', target: { tagName: 'BODY' }, preventDefault: vi.fn() } as unknown as KeyboardEvent);
      expect(store.selectedCell()).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('resolves review_id, GRADE basis, and plain-text review RQs in SynthComponent.submitSynthesis (FE-M3)', async () => {
    const postedItems: Array<Record<string, unknown>> = [];
    let fetchedReviews = false;
    const origFetch = globalThis.fetch;
    installRelativeRequest();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      let body: Record<string, unknown> | null = null;
      if (req && method !== 'GET') {
        try { body = (await req.clone().json()) as Record<string, unknown>; } catch { body = null; }
      }
      if (method === 'GET' && url.includes('/api/reviews')) {
        fetchedReviews = true;
        return jsonResponse([
          { id: 'rev-42', slug: 'sleep-rev', title: 'Sleep Review', questions: ['Does sleep aid memory?'] },
        ]);
      }
      if (method === 'POST' && url.includes('/api/knowledge/items') && body) {
        postedItems.push(body);
        const id = body['kind'] === 'question' ? 'rq-synth1' : 'sf-synth1';
        return jsonResponse({ id, ...body });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    try {
      const api = new ApiService();
      const injector = Injector.create({
        providers: [
          { provide: ApiService, useValue: api },
          ...baseAngularProviders(),
          { provide: EventsService, useValue: { revision: () => 0, tablesSince: () => [] } },
          { provide: ToastService, useValue: { show: vi.fn(), copy: vi.fn() } },
          { provide: WorkspaceStateService, useValue: { online: () => true, settings: () => ({}), queuedChatMessages: () => [], activeChatStream: () => null } },
          { provide: UnsavedNotesService, useValue: { lastSavedNote: () => null, has: () => false } },
          { provide: CiteModalService, useValue: { openItem: vi.fn(), openSource: vi.fn() } },
          {
            provide: ActivatedRoute,
            useValue: {
              snapshot: { data: {}, paramMap: convertToParamMap({}) },
              paramMap: of(convertToParamMap({})),
              queryParamMap: of(convertToParamMap({})),
            },
          },
          { provide: Router, useValue: { navigate: vi.fn() } },
          { provide: Location, useValue: { replaceState: vi.fn(), go: vi.fn() } },
          { provide: ElementRef, useValue: { nativeElement: { querySelector: () => null } } },
        ],
      });
      const synth = runInInjectionContext(injector, () => new SynthComponent());
      synth.chats.set([{ id: 'ch-1', title: 'Review: sleep-rev', scope: { review: 'sleep-rev' } }]);
      synth.activeChatId.set('ch-1');
      // reviews() is empty initially — submitSynthesis must fetch /api/reviews rather than silently dropping review_id
      synth.reviews.set([]);
      synth.synthStatement = 'Sleep consolidates declarative memory.';
      synth.synthGrade = 'moderate';
      synth.synthGradeBasis = '4 empirical studies';
      synth.synthRqId = 'review-q:0';

      await synth.submitSynthesis();
      expect(fetchedReviews).toBe(true);
      expect(postedItems).toHaveLength(2);
      expect(postedItems[0]).toMatchObject({
        kind: 'question',
        statement: 'Does sleep aid memory?',
        review_id: 'rev-42',
      });
      expect(postedItems[1]).toMatchObject({
        kind: 'synthesized',
        statement: 'Sleep consolidates declarative memory.',
        review_id: 'rev-42',
        answers: ['rq-synth1'],
        grade: { overall: 'moderate', basis: '4 empirical studies' },
      });

      // Scoped review RQs surface in synthRqOptions() once reviews() is hydrated
      expect(synth.synthRqOptions().reviewOptions.map((o) => o.statement)).toEqual(['Does sleep aid memory?']);
      expect(synth.synthRqOptions().reviewOptions[0].existingId).toBe('rq-synth1');

      // Unresolvable scoped review slug aborts cleanly with an error toast and posts no item
      const toastMock = injector.get(ToastService) as unknown as { show: ReturnType<typeof vi.fn> };
      postedItems.length = 0;
      synth.chats.set([{ id: 'ch-missing', title: 'Review: gone-rev', scope: { review: 'gone-rev' } }]);
      synth.activeChatId.set('ch-missing');
      synth.synthStatement = 'Should not be saved without review';
      synth.synthRqId = '';
      await synth.submitSynthesis();
      expect(postedItems).toHaveLength(0);
      expect(toastMock.show).toHaveBeenCalledWith(expect.stringContaining('gone-rev'), 'error');
    } finally {
      globalThis.fetch = origFetch;
      restoreRequest();
    }
  });

  it('populates Step 3 Answers Research Question options from review RQs first and deduplicates against workspace rq- items (including Unicode)', () => {
    const res = buildReviewRqOptions(
      ['How does AI accelerate discovery?', 'What are the main bottlenecks?', 'rq-direct', 'Wie wirkt sich KI auf Forschung aus (Überblick)?', '人工知能は研究を加速するか？'],
      [
        { id: 'rq-match', kind: 'question', statement: 'How does AI accelerate discovery?', retracted: false, check_state: 'checked' },
        { id: 'rq-direct', kind: 'question', statement: 'Direct ID question', retracted: false, check_state: 'checked' },
        { id: 'rq-de', kind: 'question', statement: 'Wie wirkt sich KI auf Forschung aus — Überblick?', retracted: false, check_state: 'checked' },
        { id: 'rq-jp', kind: 'question', statement: '人工知能は研究を加速するか', retracted: false, check_state: 'checked' },
        { id: 'rq-other', kind: 'question', statement: 'Unrelated workspace question', retracted: false, check_state: 'unchecked' },
        { id: 'rq-rej', kind: 'question', statement: 'Rejected question', retracted: false, check_state: 'rejected' },
        { id: 'rq-ret', kind: 'question', statement: 'Retracted question', retracted: true, check_state: 'checked' },
      ],
    );
    expect(res.reviewOptions.map((o) => ({ value: o.value, existingId: o.existingId, fromReview: o.fromReview }))).toEqual([
      { value: 'rq-match', existingId: 'rq-match', fromReview: true },
      { value: 'review-q:1', existingId: null, fromReview: true },
      { value: 'rq-direct', existingId: 'rq-direct', fromReview: true },
      { value: 'rq-de', existingId: 'rq-de', fromReview: true },
      { value: 'rq-jp', existingId: 'rq-jp', fromReview: true },
    ]);
    expect(res.reviewOptions[1].statement).toBe('What are the main bottlenecks?');
    expect(res.otherOptions.map((o) => o.value)).toEqual(['rq-other']);
  });

  it('auto-creates a workspace rq- item when saving a synthesized finding for a plain-text review RQ and handles SSE sync race', async () => {
    const createdBodies: Array<Record<string, unknown>> = [];
    const { store, injector, cleanup } = makeReviewsComponent((url, method, body) => {
      if (method === 'POST' && url.includes('/api/knowledge/items') && body) {
        createdBodies.push(body);
        const id = body['kind'] === 'question' ? 'rq-created1' : 'sf-created1';
        return new Response(JSON.stringify({ id, ...body }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ review: { id: 'rev-1', slug: 'ai-sci', title: 'AI', questions: ['How does AI help?'], columns: [] }, inclusions: [], rows: [], syntheses: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      store.grid.set({
        review: { id: 'rev-1', slug: 'ai-sci', title: 'AI', questions: ['How does AI help?'], columns: [] },
        inclusions: [],
        rows: [],
        syntheses: [],
      });
      store.vaultItems.set([]);
      expect(store.synthRqOptions().reviewOptions).toHaveLength(1);
      expect(store.synthRqOptions().reviewOptions[0].value).toBe('review-q:0');

      const synth = runInInjectionContext(injector, () => new ReviewSynthesizeComponent());
      synth.sfStatement = 'AI speeds up literature synthesis.';
      synth.sfAnswerRqId = 'review-q:0';
      synth.sfGradeLevel = 'moderate';
      synth.sfGradeBasis = '4 empirical studies';
      await synth.saveSynthFinding('rev-1');

      expect(createdBodies).toHaveLength(2);
      expect(createdBodies[0]).toMatchObject({ kind: 'question', statement: 'How does AI help?', review_id: 'rev-1' });
      expect(createdBodies[1]).toMatchObject({
        kind: 'synthesized',
        statement: 'AI speeds up literature synthesis.',
        review_id: 'rev-1',
        answers: ['rq-created1'],
        grade: { overall: 'moderate', basis: '4 empirical studies' },
      });

      // SSE race: vaultItems refreshes with matching rq- while sfAnswerRqId still holds 'review-q:0'
      createdBodies.length = 0;
      store.vaultItems.set([
        { id: 'rq-synced', kind: 'question', statement: 'How does AI help?', retracted: false, check_state: 'checked' },
      ]);
      synth.sfStatement = 'Second synthesized finding.';
      synth.sfAnswerRqId = 'review-q:0';
      await synth.saveSynthFinding('rev-1');
      expect(createdBodies).toHaveLength(1);
      expect(createdBodies[0]).toMatchObject({
        kind: 'synthesized',
        statement: 'Second synthesized finding.',
        answers: ['rq-synced'],
      });
    } finally {
      cleanup();
    }
  });

  it('recovers cleanly in Step 3 saveSynthFinding when rq- creation succeeds but synthesized POST fails, or when rq- POST returns duplicate/error (TEST-M2)', async () => {
    const createdBodies: Array<Record<string, unknown>> = [];
    let failFirstSynth = true;
    let rqPostMode: 'ok' | 'dup' | 'err' = 'ok';
    const { store, injector, toastShow, cleanup } = makeReviewsComponent((url, method, body) => {
      if (method === 'POST' && url.includes('/api/knowledge/items') && body) {
        createdBodies.push(body);
        if (body['kind'] === 'question') {
          if (rqPostMode === 'dup') {
            return new Response(JSON.stringify({ detail: 'Duplicate question exists: rq-deadbeef' }), {
              status: 409,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (rqPostMode === 'err') {
            return new Response(JSON.stringify({ detail: 'Database busy' }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ id: 'rq-persisted1', ...body }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (failFirstSynth) {
          failFirstSynth = false;
          return new Response(JSON.stringify({ detail: 'Synthesis save failed' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ id: 'sf-saved1', ...body }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'GET' && url.includes('/grid')) {
        return new Response(JSON.stringify({ review: { id: 'rev-1', slug: 'ai-sci', title: 'AI', questions: ['Q1?', 'Q2?', 'Q3?'], columns: [] }, inclusions: [], rows: [], syntheses: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      store.grid.set({
        review: { id: 'rev-1', slug: 'ai-sci', title: 'AI', questions: ['Q1?', 'Q2?', 'Q3?'], columns: [] },
        inclusions: [],
        rows: [],
        syntheses: [],
      });
      store.vaultItems.set([]);
      const synth = runInInjectionContext(injector, () => new ReviewSynthesizeComponent());

      // 1. rq- POST succeeds, synthesized POST fails -> rq- ID is stored optimistically in sfAnswerRqId & vaultItems
      synth.sfStatement = 'Retried synthesis claim.';
      synth.sfAnswerRqId = 'review-q:0';
      await synth.saveSynthFinding('rev-1');
      expect(synth.sfAnswerRqId).toBe('rq-persisted1');
      expect(store.vaultItems().some((it) => it['id'] === 'rq-persisted1')).toBe(true);
      expect(toastShow).toHaveBeenCalledWith('Synthesis save failed', 'error');

      // Retrying skips re-creating rq- and posts synthesized finding directly with answers: ['rq-persisted1']
      createdBodies.length = 0;
      await synth.saveSynthFinding('rev-1');
      expect(createdBodies).toHaveLength(1);
      expect(createdBodies[0]).toMatchObject({
        kind: 'synthesized',
        statement: 'Retried synthesis claim.',
        answers: ['rq-persisted1'],
      });

      // 2. Duplicate rq- error regex recovery reuses existing rq-deadbeef
      createdBodies.length = 0;
      rqPostMode = 'dup';
      synth.sfStatement = 'Finding linked via dup recovery.';
      synth.sfAnswerRqId = 'review-q:1';
      await synth.saveSynthFinding('rev-1');
      expect(createdBodies).toHaveLength(2);
      expect(createdBodies[1]).toMatchObject({
        kind: 'synthesized',
        answers: ['rq-deadbeef'],
      });

      // 3. Non-duplicate rq- error aborts before posting synthesized finding
      createdBodies.length = 0;
      rqPostMode = 'err';
      synth.sfStatement = 'Should abort on rq error.';
      synth.sfAnswerRqId = 'review-q:2';
      await synth.saveSynthFinding('rev-1');
      expect(createdBodies).toHaveLength(1);
      expect(createdBodies[0]['kind']).toBe('question');
      expect(toastShow).toHaveBeenCalledWith('Database busy', 'error');
    } finally {
      cleanup();
    }
  });

  it('gates batch review operations behind a cost confirmation dialog with accurate model and scope details', async () => {
    const jobs: Array<Record<string, unknown>> = [];
    const screenCalls: Array<Record<string, unknown>> = [];
    const { store, cleanup } = makeReviewsComponent((url, method, body) => {
      if (method === 'POST' && url.includes('/api/jobs') && body) {
        jobs.push(body);
        return new Response(JSON.stringify({ id: 'job-1', status: 'running' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'POST' && url.includes('/screen-sources') && body) {
        screenCalls.push(body);
        return new Response(JSON.stringify({ included: 1, excluded: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      const fillDetails = buildBatchConfirmDetails({
        kind: 'fill_cells',
        paperCount: 5,
        columnCount: 4,
        emptyCellCount: 18,
        totalCellCount: 20,
        appraisal: true,
        settings: { default_model: 'anthropic/sonnet', small_model: 'anthropic/haiku' },
      });
      expect(fillDetails.modelLabel).toContain('anthropic/haiku');
      expect(fillDetails.modelPlaceholder).toBe('Secondary (haiku)');
      expect(fillDetails.selectedModel).toBe('');
      expect(fillDetails.summary).toContain('5 included papers');
      expect(fillDetails.summary).toContain('18 of 20 currently empty');
      expect(fillDetails.notes.some((n) => n.includes('Include critique is enabled'))).toBe(true);

      const fillFallbackPrimary = buildBatchConfirmDetails({
        kind: 'fill_cells',
        paperCount: 2,
        columnCount: 3,
        settings: { default_model: 'anthropic/sonnet', small_model: '' },
      });
      expect(fillFallbackPrimary.modelLabel).toContain('anthropic/sonnet');
      expect(fillFallbackPrimary.modelPlaceholder).toBe('Secondary → Primary (sonnet)');

      const blindDefaultSecondary = buildBatchConfirmDetails({
        kind: 'blind_second_reader',
        paperCount: 3,
        settings: { default_model: 'anthropic/sonnet', small_model: 'anthropic/haiku', second_reader_model: '' },
      });
      expect(blindDefaultSecondary.modelLabel).toContain('anthropic/haiku');
      expect(blindDefaultSecondary.modelPlaceholder).toBe('Secondary (haiku)');

      const blindDetails = buildBatchConfirmDetails({
        kind: 'blind_second_reader',
        paperCount: 3,
        settings: { default_model: 'anthropic/sonnet', small_model: 'anthropic/haiku', second_reader_model: 'openai/o3' },
      });
      expect(blindDetails.modelLabel).toContain('openai/o3');
      expect(blindDetails.modelPlaceholder).toBe('Second-reader (o3)');

      const screenDetails = buildBatchConfirmDetails({
        kind: 'screen_abstracts',
        paperCount: 12,
        online: true,
        settings: { default_model: 'anthropic/sonnet', small_model: 'anthropic/haiku' },
      });
      expect(screenDetails.modelLabel).toContain('anthropic/haiku');
      expect(screenDetails.modelPlaceholder).toBe('Secondary (haiku)');

      const screenOffline = buildBatchConfirmDetails({
        kind: 'screen_abstracts',
        paperCount: 4,
        online: false,
        settings: { default_model: 'anthropic/sonnet', small_model: 'anthropic/haiku' },
      });
      expect(screenOffline.modelLabel).toContain('Offline keyword heuristic');

      const gridData = {
        review: {
          id: 'rev-1',
          slug: 'ai-sci',
          title: 'AI',
          appraisal: true,
          columns: [{ key: 'population', label: 'Population', kind: 'profile' }],
        },
        inclusions: [],
        rows: [{ source_id: 's1', slug: 'p1', title: 'Paper 1', cells: { population: null } }],
      };
      store.grid.set(gridData);
      store.papers.set([{ id: 's2', slug: 'p2', title: 'Undecided Paper' }]);

      // Request + cancel does NOT launch job
      store.requestBatchConfirm('fill_cells');
      expect(store.pendingBatchConfirm()?.kind).toBe('fill_cells');
      store.cancelBatchConfirm();
      expect(store.pendingBatchConfirm()).toBeNull();
      expect(jobs).toHaveLength(0);

      // Request + confirm launches /propose cells
      store.requestBatchConfirm('fill_cells');
      await store.confirmBatchAction();
      expect(store.pendingBatchConfirm()).toBeNull();
      expect(jobs).toEqual([{ cmd: 'propose', text: 'cells --review ai-sci' }]);

      // Request + confirm blind_second_reader launches /verify --blind
      store.requestBatchConfirm('blind_second_reader');
      await store.confirmBatchAction();
      expect(jobs[1]).toEqual({ cmd: 'verify', text: '--blind ai-sci' });

      // Request + confirm screen_abstracts runs screening
      store.requestBatchConfirm('screen_abstracts');
      expect(store.pendingBatchConfirm()?.kind).toBe('screen_abstracts');
      await store.confirmBatchAction();
      expect(screenCalls).toEqual([{ source_ids: ['s2'] }]);

      // Empty/offline guards in requestBatchConfirm and confirmBatchAction (TEST-M2)
      store.papers.set([]);
      store.requestBatchConfirm('screen_abstracts');
      expect(store.pendingBatchConfirm()).toBeNull();

      const emptyRowsGrid = { ...gridData, rows: [] };
      store.grid.set(emptyRowsGrid);
      store.requestBatchConfirm('fill_cells');
      expect(store.pendingBatchConfirm()).toBeNull();
      store.requestBatchConfirm('blind_second_reader');
      expect(store.pendingBatchConfirm()).toBeNull();

      // Offline guard blocks fill_cells & blind_second_reader both at request and confirm time
      store.grid.set(gridData);
      const wsAny = (store as unknown as { wsState: { online: () => boolean } }).wsState;
      wsAny.online = () => false;
      store.requestBatchConfirm('fill_cells');
      expect(store.pendingBatchConfirm()).toBeNull();
      store.requestBatchConfirm('blind_second_reader');
      expect(store.pendingBatchConfirm()).toBeNull();

      // If agent goes offline after modal opened, confirmBatchAction aborts without launching jobs
      wsAny.online = () => true;
      store.requestBatchConfirm('fill_cells');
      expect(store.pendingBatchConfirm()?.kind).toBe('fill_cells');
      wsAny.online = () => false;
      const jobsBeforeOffline = jobs.length;
      await store.confirmBatchAction();
      expect(jobs.length).toBe(jobsBeforeOffline);
    } finally {
      cleanup();
    }
  });

  it('passes selected LLM overrides for Fill cells, Blind second-reader, Screen abstracts, and Compare blind (and renders LLM pickers)', async () => {
    const jobs: Array<Record<string, unknown>> = [];
    const compareCalls: Array<Record<string, unknown> | null> = [];
    const screenCalls: Array<Record<string, unknown>> = [];
    const gridPayload = {
      review: {
        id: 'rev-1',
        slug: 'ai-sci',
        title: 'AI',
        columns: [{ key: 'rq_1', label: 'RQ1', kind: 'finding' }],
      },
      inclusions: [],
      rows: [{ source_id: 's1', slug: 'p1', title: 'Paper 1', cells: { rq_1: [] } }],
      blind_count: 1,
    };
    const { comp, store, injector, cleanup } = makeReviewsComponent((url, method, body) => {
      if (method === 'POST' && url.includes('/api/jobs') && body) {
        jobs.push(body);
        return jsonResponse({ id: 'job-1', status: 'running' });
      }
      if (method === 'POST' && url.includes('/compare-blind')) {
        compareCalls.push(body);
        return jsonResponse({
          diffs: [
            {
              item_id: 'fn-1',
              source_id: 's1',
              column: 'rq_1',
              first: 'supports',
              blind: 'contests',
              blind_value: 'No measurable gain',
              reason: 'Second reader found null effect in primary endpoint',
            },
          ],
          compared_sources: 1,
          total_included: 1,
          llm_used: true,
          model: (body?.['model'] as string | null) || 'litellm/small',
        });
      }
      if (method === 'POST' && url.includes('/screen-sources') && body) {
        screenCalls.push(body);
        return jsonResponse({ included: 1, excluded: 0 });
      }
      if (method === 'GET' && url.includes('/api/reviews/rev-1/grid')) {
        return jsonResponse(gridPayload);
      }
      return jsonResponse({ ok: true });
    });

    try {
      store.grid.set(gridPayload);
      store.papers.set([{ id: 's2', slug: 'p2', title: 'Undecided Paper' }]);

      // Default placeholders use Secondary LLM
      expect(store.gridModelPlaceholder()).toBe('Secondary (small)');
      expect(store.gridModelPlaceholder('fill_cells')).toBe('Secondary (small)');
      expect(store.gridModelPlaceholder('blind_second_reader')).toBe('Secondary (small)');
      expect(store.gridModelPlaceholder('compare_blind')).toBe('Secondary (small)');

      // Selecting an explicit toolbar model passes `model` in POST /api/jobs for Fill cells
      store.gridLlmModel.set('anthropic/claude-opus');
      store.requestBatchConfirm('fill_cells');
      expect(store.pendingBatchConfirm()?.selectedModel).toBe('anthropic/claude-opus');
      await store.confirmBatchAction();
      expect(jobs[0]).toEqual({
        cmd: 'propose',
        text: 'cells --review ai-sci',
        model: 'anthropic/claude-opus',
      });

      // Modal override changes model for Blind second-reader and syncs toolbar for grid actions only
      comp.onBatchModalModelChange('blind_second_reader', 'openai/o3');
      expect(store.gridLlmModel()).toBe('openai/o3');
      comp.onBatchModalModelChange('screen_abstracts', 'openai/gpt-4o-mini');
      expect(store.gridLlmModel()).toBe('openai/o3');

      store.requestBatchConfirm('blind_second_reader');
      await store.confirmBatchAction('openai/o3');
      expect(jobs[1]).toEqual({
        cmd: 'verify',
        text: '--blind ai-sci',
        model: 'openai/o3',
      });

      // Screen abstracts modal override passes model in POST /api/reviews/{ref}/screen-sources
      store.requestBatchConfirm('screen_abstracts');
      expect(store.pendingBatchConfirm()?.selectedModel).toBe('');
      await store.confirmBatchAction('openai/gpt-4o-mini');
      expect(screenCalls).toEqual([{ source_ids: ['s2'], model: 'openai/gpt-4o-mini' }]);

      // Compare blind sends selected model and stores llm_used / model / diff reason
      await store.compareBlind();
      expect(compareCalls[0]).toEqual({ model: 'openai/o3' });
      expect(store.blindLlmUsed()).toBe(true);
      expect(store.blindLlmModel()).toBe('openai/o3');
      expect(store.blindDiffs()[0]?.reason).toBe('Second reader found null effect in primary endpoint');

      const gridComp = runInInjectionContext(injector, () => new ReviewGridComponent());
      expect(gridComp.blindComparisonModeLabel()).toBe('stance + semantic via o3');

      // Clearing toolbar model sends { model: null } so backend applies Secondary default
      store.gridLlmModel.set('');
      await store.compareBlind();
      expect(compareCalls[1]).toEqual({ model: null });
      expect(store.blindLlmModel()).toBe('litellm/small');
      expect(gridComp.blindComparisonModeLabel()).toBe('stance + semantic via small');

      // Template & CSP checks for grid toolbar and batch confirm modal
      expect(reviewGridSrc).toContain('<lk-model-picker');
      expect(reviewGridSrc).toContain('ariaLabel="Extraction grid LLM"');
      expect(reviewGridSrc).toContain('d.reason');
      expect(reviewGridSrc).toContain('blindComparisonModeLabel()');
      expect(batchConfirmSrc).toContain('<lk-model-picker');
      expect(batchConfirmSrc).toContain('isSelectedModelUnavailable()');
      expect(batchConfirmSrc).toContain('modelChange');
    } finally {
      cleanup();
    }
  });

  it('guards onDocumentKeydown against open modal dialogs and keeps 2-step Escape intact when grid cells bubble (UX-2)', () => {
    const origDoc = globalThis.document;
    let modalOpen = false;
    (globalThis as Record<string, unknown>)['document'] = {
      querySelector: vi.fn((sel: string) =>
        modalOpen && sel.includes('[role="dialog"]') ? { role: 'dialog' } : null,
      ),
    };
    const { comp, store, injector, cleanup } = makeReviewsComponent(() => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    try {
      const gridData = {
        review: {
          id: 'rev-1',
          slug: 'r1',
          title: 'R1',
          columns: [{ key: 'population', label: 'Population', kind: 'profile' }],
        },
        inclusions: [],
        rows: [{ source_id: 's1', slug: 'p1', title: 'Paper 1', cells: { population: { value: 'Adults', check_state: 'rejected', check_note: 'Wrong cohort' } } }],
      };
      store.grid.set(gridData);
      store.papers.set([{ id: 's1', slug: 'p1', title: 'Paper 1' }]);
      store.step.set('grid');
      const gridComp = runInInjectionContext(injector, () => new ReviewGridComponent());
      const inspector = runInInjectionContext(injector, () => new ReviewCellInspectorComponent());
      store.selectCell(gridData.rows[0], gridData.review.columns[0], 0, 0);
      inspector.editingProfileCell.set(true);

      // 1. When a global modal dialog (Settings / Search) is open, Escape and Step 1 hotkeys are ignored
      modalOpen = true;
      const tdTarget = { tagName: 'TD', isContentEditable: false } as unknown as HTMLElement;
      comp.onDocumentKeydown({ key: 'Escape', target: tdTarget, preventDefault: vi.fn() } as unknown as KeyboardEvent);
      expect(inspector.editingProfileCell()).toBe(true);
      expect(store.selectedCell()).not.toBeNull();

      store.step.set('scope');
      store.focusedSourceId.set('');
      comp.onDocumentKeydown({ key: 'j', target: { tagName: 'BODY' }, preventDefault: vi.fn() } as unknown as KeyboardEvent);
      expect(store.focusedSourceId()).toBe('');

      // Batch confirmation dialog Escape still works because pendingBatchConfirm is checked before the generic dialog guard
      store.requestBatchConfirm('fill_cells');
      expect(store.pendingBatchConfirm()).not.toBeNull();
      comp.onDocumentKeydown({ key: 'Escape', target: { tagName: 'BODY' }, preventDefault: vi.fn() } as unknown as KeyboardEvent);
      expect(store.pendingBatchConfirm()).toBeNull();

      // 2. With no modal open and focus on a .grid-cell, Escape bubbling through onGridCellKeydown -> onDocumentKeydown
      // cancels ONLY the subform on first press and closes the Cell Inspector on second press
      modalOpen = false;
      store.step.set('grid');
      expect(inspector.editingProfileCell()).toBe(true);
      expect(store.selectedCell()).not.toBeNull();

      const escEv1 = { key: 'Escape', target: tdTarget, preventDefault: vi.fn() } as unknown as KeyboardEvent;
      gridComp.onGridCellKeydown(escEv1, 0, 0, gridData.rows[0], gridData.review.columns[0]);
      comp.onDocumentKeydown(escEv1);
      expect(inspector.editingProfileCell()).toBe(false);
      expect(store.selectedCell()).not.toBeNull();

      const escEv2 = { key: 'Escape', target: tdTarget, preventDefault: vi.fn() } as unknown as KeyboardEvent;
      gridComp.onGridCellKeydown(escEv2, 0, 0, gridData.rows[0], gridData.review.columns[0]);
      comp.onDocumentKeydown(escEv2);
      expect(store.selectedCell()).toBeNull();
    } finally {
      (globalThis as Record<string, unknown>)['document'] = origDoc;
      cleanup();
    }
  });

  it('renders Cell Inspector as a fixed overlay with zero grid reflow and unifies verbatim quote links without Check view or duplicate Open in Reader', () => {
    // 1. Overlay layout: grid never toggles .with-inspector reflow layout
    expect(reviewGridSrc).not.toContain('with-inspector');
    expect(reviewGridSrc).toContain('.grid-workspace { position: relative; display: block; }');
    expect(reviewInspectorSrc).toContain('position: fixed;');
    expect(reviewInspectorSrc).not.toContain('position: sticky');
    expect(reviewInspectorSrc).toContain('@media (max-width: 640px)');
    expect(reviewsSrc).toContain('scrollInspectorIfNotSticky: () => {}');

    // 2. Profile & finding cells share inline #quoteSnippet + unified PDF link copy; no Check view button
    expect(reviewInspectorSrc).toContain('<ng-template #quoteSnippet');
    expect(reviewInspectorSrc).toContain("View verbatim quote on PDF {{ pageRef || 'p. ' + page }} →");
    expect(reviewInspectorSrc).toContain('View verbatim quote in source →');
    expect(reviewInspectorSrc).toContain('quoteObj: pquote');
    expect(reviewInspectorSrc).toContain('store.openQuoteObj(slug, quoteObj)');
    expect(reviewInspectorSrc).toContain("store.openQuoteRef(sc.sourceSlug, String(pcell['quote_id']))");
    expect(reviewInspectorSrc).not.toContain('Check view');
    expect(reviewInspectorSrc).not.toContain('openFindingInCheck');

    // 3. CiteModal quote view uses unified PDF label and removes bottom duplicate Open in Reader button
    expect(citeModalSrc).toContain("'View verbatim quote on PDF '");
    expect(citeModalSrc).toContain("'View verbatim quote in source →'");
    const quoteBodyMatch = citeModalSrc.match(/@else if \(activeKind\(\) === 'quote' && quote\(\); as q\)(.*?)@else if \(activeKind\(\) === 'note'/s);
    expect(quoteBodyMatch).not.toBeNull();
    expect(quoteBodyMatch![1]).not.toContain('Open in Reader');

    // 4. Runtime check: profileCellQuote extracts hydrated quote and store.openQuoteObj opens source directly
    const { store, injector, cleanup } = makeReviewsComponent(() => new Response(JSON.stringify({}), { status: 200 }));
    try {
      const openSourceSpy = vi.fn();
      (store.cite as unknown as { openSource: ReturnType<typeof vi.fn> }).openSource = openSourceSpy;
      const inspector = runInInjectionContext(injector, () => new ReviewCellInspectorComponent());
      const hydratedQuote = { id: 'q-1', text: 'Sample of 120 adults aged 18-35', page: 4, block_id: 'b-2' };
      expect(inspector.profileCellQuote({ value: '120 adults', quote_id: 'q-1', quote: hydratedQuote })).toEqual(hydratedQuote);
      expect(inspector.profileCellQuote({ value: '120 adults', quote_id: 'q-1' })).toBeNull();
      expect(inspector.profileCellQuote({ value: '120 adults', quote: { id: 'q-2', text: '   ' } })).toBeNull();

      store.openQuoteObj('smith-2025', hydratedQuote);
      expect(openSourceSpy).toHaveBeenCalledWith('smith-2025', {
        page: 4,
        quote: 'Sample of 120 adults aged 18-35',
        blockId: 'b-2',
      });
    } finally {
      cleanup();
    }
  });

  it('defaults review creation to Design + P/O study profile checkboxes with descriptions and custom extraction criteria', async () => {
    expect(STUDY_PROFILE_FIELDS.map((f) => f.key)).toEqual([
      'design',
      'population',
      'intervention',
      'comparison',
      'outcome',
      'time',
      'setting',
    ]);
    expect(STUDY_PROFILE_FIELDS.filter((f) => f.defaultSelected).map((f) => f.key)).toEqual([
      'design',
      'population',
      'outcome',
    ]);
    for (const f of STUDY_PROFILE_FIELDS) {
      expect(f.description.length).toBeGreaterThan(20);
      expect(f.defaultCriteria.length).toBeGreaterThan(20);
      expect(getStudyProfileFieldDef(f.key)).toBe(f);
    }

    expect(reviewsSrc).not.toContain('id="new-review-preset"');
    expect(reviewsSrc).toContain('Study profile columns');
    expect(reviewsSrc).toContain("'Default: ' + pf.defaultCriteria");
    expect(reviewConfigSrc).toContain('colCriteriaPlaceholder(col)');

    const postBodies: Array<Record<string, unknown> | null> = [];
    const { comp, cleanup } = makeReviewsComponent((url, method, body) => {
      if (method === 'POST' && url.endsWith('/api/reviews')) {
        postBodies.push(body);
        return new Response(JSON.stringify({ id: 'rev-new', slug: 'sleep-design', title: 'Sleep Design Review' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    try {
      // Defaults to Design + P/O checked
      expect(comp.selectedProfileFields()).toEqual(['design', 'population', 'outcome']);
      expect(comp.isPresetActive('design')).toBe(true);
      expect(comp.isPresetActive('picots')).toBe(false);

      // Quick preset switching works
      comp.applyProfilePreset('picots');
      expect(comp.selectedProfileFields()).toEqual(['population', 'intervention', 'comparison', 'outcome', 'time', 'setting']);
      expect(comp.isPresetActive('picots')).toBe(true);

      comp.applyProfilePreset('none');
      expect(comp.selectedProfileFields()).toEqual([]);
      expect(comp.previewFindingColsLabel()).toBe('Key Finding');

      comp.applyProfilePreset('design');
      comp.toggleProfileField('setting');
      expect(comp.selectedProfileFields()).toEqual(['design', 'population', 'outcome', 'setting']);

      // Custom criteria included on POST /api/reviews (trimmed) and omitted when blank
      comp.newTitle = 'Sleep Design Review';
      comp.setProfileCriteria('design', '  Classify as RCT, cohort, or lab experiment  ');
      comp.setProfileCriteria('population', '   ');
      await comp.createReview();

      expect(postBodies).toHaveLength(1);
      expect(postBodies[0]?.['columns']).toEqual([
        { key: 'design', label: 'Design', kind: 'profile', criteria: 'Classify as RCT, cohort, or lab experiment' },
        { key: 'population', label: 'Population', kind: 'profile' },
        { key: 'outcome', label: 'Outcome', kind: 'profile' },
        { key: 'setting', label: 'Setting', kind: 'profile' },
        { key: 'finding', label: 'Key Finding', kind: 'finding' },
      ]);

      // Form resets back to Design + P/O and clears criteria after creation
      expect(comp.selectedProfileFields()).toEqual(['design', 'population', 'outcome']);
      expect(comp.profileCriteria()).toEqual({});

      // Closing/canceling the form also resets profile checkboxes and criteria
      comp.createOpen.set(true);
      comp.toggleProfileField('time');
      comp.setProfileCriteria('time', 'Follow-up in weeks');
      comp.closeCreate();
      expect(comp.createOpen()).toBe(false);
      expect(comp.selectedProfileFields()).toEqual(['design', 'population', 'outcome']);
      expect(comp.profileCriteria()).toEqual({});
    } finally {
      cleanup();
    }
  });

  it('preserves and updates column extraction criteria in ReviewConfigFormComponent and syncColumnsWithQuestions', async () => {
    const patchBodies: Array<Record<string, unknown> | null> = [];
    const { store, injector, cleanup } = makeReviewsComponent((url, method, body) => {
      if (method === 'PATCH' && url.includes('/api/reviews/rev-1')) {
        patchBodies.push(body);
      }
      return new Response(JSON.stringify({ id: 'rev-1', slug: 'r1', title: 'R1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      store.grid.set({
        review: {
          id: 'rev-1',
          slug: 'r1',
          title: 'Criteria Review',
          questions: ['Does sleep affect memory?'],
          columns: [
            { key: 'design', label: 'Design', kind: 'profile', criteria: 'Specify randomization and blinding' },
            { key: 'rq_1', label: 'RQ1: Does sleep affect memory?', kind: 'finding', criteria: 'Report Cohen d if given' },
          ],
        },
        inclusions: [],
        rows: [],
      });

      const cfg = runInInjectionContext(injector, () => new ReviewConfigFormComponent());
      expect(cfg.cfgColumns()[0].criteria).toBe('Specify randomization and blinding');
      expect(cfg.cfgColumns()[1].criteria).toBe('Report Cohen d if given');
      expect(cfg.colCriteriaPlaceholder(cfg.cfgColumns()[0])).toContain('Default: Record study design');
      expect(cfg.colCriteriaPlaceholder(cfg.cfgColumns()[1])).toBe('Optional extraction criteria / guidance for AI…');

      // Editing questions preserves existing RQ column criteria
      cfg.onQuestionsChanged('Does sleep duration affect working memory?');
      expect(cfg.cfgColumns()[1].criteria).toBe('Report Cohen d if given');

      // Updating criteria and saving sends trimmed criteria in PATCH payload
      cfg.updateColCriteria(0, '  Specify RCT vs observational  ');
      await cfg.saveConfig();

      expect(patchBodies).toHaveLength(1);
      expect(patchBodies[0]?.['columns']).toEqual([
        { key: 'design', label: 'Design', kind: 'profile', criteria: 'Specify RCT vs observational' },
        { key: 'rq_1', label: 'RQ1: Does sleep duration affect workin…', kind: 'finding', criteria: 'Report Cohen d if given' },
      ]);
    } finally {
      cleanup();
    }
  });

  it('never displays metadata fallback as abstract when is_abstract is false in ReviewScreeningComponent', () => {
    const { store, injector, cleanup } = makeReviewsComponent(() => new Response(JSON.stringify({}), { status: 200 }));
    try {
      store.grid.set({
        review: { id: 'rev-1', slug: 'r1', title: 'R1' },
        inclusions: [],
        rows: [],
        abstracts: {
          s_real: { text: 'We ran a randomized trial of sleep restriction in 80 adults.', is_abstract: true },
          s_meta: { text: 'Author One, University of Nowhere, Department of Biology, email@example.edu', is_abstract: false },
          s_empty: { text: '   ', is_abstract: true },
        },
      });
      const screening = runInInjectionContext(injector, () => new ReviewScreeningComponent());

      // True abstract is shown
      expect(screening.candidateAbstractText('s_real')).toContain('randomized trial');
      expect(screening.candidateAbstractPreview('s_real', '').hasAbstract).toBe(true);
      expect(screening.hasNoAbstractEntry('s_real')).toBe(false);

      // Metadata fallback (is_abstract === false) is NEVER shown as an abstract
      expect(screening.candidateAbstractText('s_meta')).toBe('');
      expect(screening.candidateAbstractPreview('s_meta', 'Author One').hasAbstract).toBe(false);
      expect(screening.hasNoAbstractEntry('s_meta')).toBe(true);

      // Empty abstract entry also sets hasNoAbstractEntry
      expect(screening.candidateAbstractPreview('s_empty', '').hasAbstract).toBe(false);
      expect(screening.hasNoAbstractEntry('s_empty')).toBe(true);

      // Missing source key has no entry and no hint
      expect(screening.hasNoAbstractEntry('s_unknown')).toBe(false);
      expect(reviewScreeningSrc).toContain('No abstract detected');
    } finally {
      cleanup();
    }
  });
});

describe('Review child components', () => {
  function makeChildStoreContext(): { store: ReviewsStore; injector: Injector } {
    const baseInjector = Injector.create({
      providers: [
        { provide: ApiService, useValue: new ApiService() },
        ...baseAngularProviders(),
        { provide: EventsService, useValue: { revision: () => 0, tablesSince: () => [] } },
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({})), queryParamMap: of(convertToParamMap({})) } },
        { provide: Router, useValue: { navigate: vi.fn() } },
        { provide: ToastService, useValue: { show: vi.fn(), copy: vi.fn() } },
        { provide: CheckService, useValue: {} },
        { provide: CiteModalService, useValue: { openSource: vi.fn(), openItem: vi.fn(), state: () => null } },
        { provide: WorkspaceStateService, useValue: { online: () => true, settings: () => ({}) } },
        { provide: ElementRef, useValue: { nativeElement: { querySelector: () => null } } },
      ],
    });
    const store = runInInjectionContext(baseInjector, () => new ReviewsStore());
    const injector = Injector.create({
      parent: baseInjector,
      providers: [{ provide: ReviewsStore, useValue: store }],
    });
    return { store, injector };
  }

  it('ReviewConfigFormComponent filters profile fields and handles add/remove column flows', () => {
    const { store, injector } = makeChildStoreContext();
    store.grid.set({
      review: {
        id: 'rev-1',
        slug: 'r1',
        title: 'R1',
        columns: [
          { key: 'population', label: 'Population', kind: 'profile' },
          { key: 'rq_1', label: 'RQ1', kind: 'finding' },
        ],
      },
      rows: [
        { source_id: 's1', cells: { population: { value: 'Adults' } } },
        { source_id: 's2', cells: { population: { value: 'Youth' } } },
      ],
      inclusions: [],
    });
    const comp = runInInjectionContext(injector, () => new ReviewConfigFormComponent());

    // Filters already-used profile fields out of resolvedProfileFields
    expect(comp.resolvedProfileFields().some((f) => f.key === 'population')).toBe(false);
    expect(comp.resolvedProfileFields().some((f) => f.key === 'outcome')).toBe(true);
    expect(comp.columnFindingCount('population')).toBe(2);
    expect(comp.columnFindingCount('missing')).toBe(0);

    // Removing a populated column asks for confirmation first; removing an empty one removes immediately
    comp.requestRemoveCol('population', 2);
    expect(comp.pendingRemoveColKey()).toBe('population');
    expect(comp.cfgColumns().map((c) => c.key)).toEqual(['population', 'rq_1']);
    comp.confirmRemoveCol('population');
    expect(comp.pendingRemoveColKey()).toBe('');
    expect(comp.cfgColumns().map((c) => c.key)).toEqual(['rq_1']);

    comp.requestRemoveCol('rq_1', 0);
    expect(comp.cfgColumns().map((c) => c.key)).toEqual([]);

    // Adding finding & profile columns updates cfgColumns and resets finding label
    comp.newColLabel.set('  Effect size  ');
    comp.submitAddCol();
    expect(comp.cfgColumns()).toEqual([{ key: 'effect_size', label: 'Effect size', kind: 'finding' }]);
    expect(comp.newColLabel()).toBe('');

    comp.onNewColKindChange('profile');
    const firstProfile = comp.resolvedProfileFields()[0];
    expect(comp.newColProfileKey()).toBe(firstProfile.key);
    comp.submitAddCol();
    expect(comp.cfgColumns()[1]).toEqual({ key: firstProfile.key, label: firstProfile.label, kind: 'profile' });
  });

  it('ReviewGridComponent builds cell aria-labels, badge summaries, and blind diff lookups', () => {
    const { store, injector } = makeChildStoreContext();
    const longStatement = 'A'.repeat(95);
    const row: Record<string, unknown> = {
      source_id: 's1',
      slug: 'smith-2025',
      title: 'Sleep Study',
      cells: {
        population: { value: 'Adults (N=80)', owner: 'human', check_state: 'checked' },
        rq_1: [
          { id: 'fn-1', statement: longStatement, owner: 'agent', effective_check_state: 'objection' },
          { id: 'fn-2', statement: 'Secondary finding', owner: 'human', effective_check_state: 'checked' },
        ],
      },
    };
    const colPop = { key: 'population', label: 'Population', kind: 'profile' };
    const colRq1 = { key: 'rq_1', label: 'RQ1', kind: 'finding' };
    const colEmpty = { key: 'outcome', label: 'Outcome', kind: 'profile' };
    store.grid.set({
      review: { id: 'rev-1', slug: 'r1', title: 'R1', columns: [colPop, colRq1, colEmpty] },
      rows: [row],
      inclusions: [],
      blind_extractions: [
        { source_id: 's1', stance: 'contests', cells: { rq_1: { value: 'Blind says no effect', stance: 'contests', quote: '' } } },
      ],
    });
    const comp = runInInjectionContext(injector, () => new ReviewGridComponent());

    expect(comp.cellAriaLabel(row, colEmpty)).toBe('Sleep Study, Outcome: empty');
    expect(comp.cellAriaLabel(row, colPop)).toBe('Sleep Study, Population: Adults (N=80) (yours, checked)');
    expect(comp.cellAriaLabel(row, colRq1)).toContain('… (AI, objection)');
    expect(comp.cellBadgeSummary(row, 'rq_1')).toEqual({
      state: 'objection',
      glyph: '⚠',
      owner: 'agent',
      count: 2,
    });
    expect(comp.sourceTitleById('s1')).toBe('Sleep Study');
    expect(comp.colLabelByKey('rq_1')).toBe('RQ1');
    expect(
      comp.blindDiffSummaryText({ item_id: 'fn-1', source_id: 's1', column: 'rq_1', first: 'supports', blind: 'contests' }),
    ).toBe('Blind says no effect');
  });

  it('ReviewScreeningComponent toggles per-source abstract previews and resolves selected source cards', () => {
    const { store, injector } = makeChildStoreContext();
    store.collections.set([{ name: 'Sleep', path: 'Medicine › Sleep' }]);
    store.papers.set([{ id: 's1', slug: 'p1', title: 'Sleep Trial', collections: ['Sleep'] }]);
    store.grid.set({
      review: { id: 'rev-1', slug: 'r1', title: 'R1', scope: { collections: ['Sleep'] } },
      inclusions: [],
      rows: [],
      abstracts: {
        s1: { text: 'Intro sentence. Sleep restriction reduced working memory accuracy by 14 percent. End sentence.', is_abstract: true },
      },
    });
    store.selectedSourceCardId.set('s1');
    const comp = runInInjectionContext(injector, () => new ReviewScreeningComponent());

    const prev = comp.candidateAbstractPreview('s1', 'Sleep restriction reduced working memory accuracy by 14 percent.');
    expect(prev.hasAbstract).toBe(true);
    expect(prev.hasMatch).toBe(true);
    expect(store.selectedSourceCard()?.['slug']).toBe('p1');
    expect(comp.scopeCollectionOptions()).toEqual([{ name: 'Sleep', path: 'Medicine › Sleep' }]);

    expect(comp.isAbstractVisible('s1')).toBe(true);
    comp.toggleAbstractVisible('s1');
    expect(comp.isAbstractVisible('s1')).toBe(false);
    comp.toggleAbstractVisible('s1');
    expect(comp.isAbstractVisible('s1')).toBe(true);

    // When global showAbstracts is false, per-row toggle expands individual abstracts
    store.showAbstracts.set(false);
    expect(comp.isAbstractVisible('s1')).toBe(false);
    comp.toggleAbstractVisible('s1');
    expect(comp.isAbstractVisible('s1')).toBe(true);

    expect(comp.isAbstractFullExpanded('s1')).toBe(false);
    comp.toggleAbstractFullExpanded('s1');
    expect(comp.isAbstractFullExpanded('s1')).toBe(true);
  });

  it('ReviewSynthesizeComponent extracts GRADE levels and resolves answered research questions', () => {
    const { store, injector } = makeChildStoreContext();
    store.vaultItems.set([
      { id: 'rq-1', kind: 'question', statement: 'Does sleep restriction impair memory?' },
    ]);
    const comp = runInInjectionContext(injector, () => new ReviewSynthesizeComponent());

    expect(comp.gradeLevel({ grade: { overall: 'moderate' } })).toBe('moderate');
    expect(comp.gradeLevel({ grade: { level: 'high' } })).toBe('high');
    expect(comp.gradeLevel({ grade: null })).toBe('');

    expect(
      comp.answeredQuestions({
        relations: [
          { rel: 'answers', dst_item_id: 'rq-1' },
          { rel: 'supports', dst_item_id: 'fn-9' },
          { rel: 'answers', dst_item_id: 'rq-unknown' },
        ],
      }),
    ).toEqual(['Does sleep restriction impair memory?', 'rq-unknown']);
  });

  it('UI2-4: CodingComponent.jumpFromMatrix and submitAddNode sync URL ?code= so query param effect does not snap back', async () => {
    const navCalls: Array<Record<string, unknown>> = [];
    const nodes = [
      { id: 'c1', name: 'Old Code', parent_id: null, is_leaf: true, depth: 1, direct_count: 1 },
      { id: 'c2', name: 'Target Code', parent_id: null, is_leaf: true, depth: 1, direct_count: 1 },
    ];
    await withMockBrowserEnv(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url).pathname;
        if (req.method === 'POST' && url.includes('/nodes')) {
          nodes.push({ id: 'c3', name: 'New Code', parent_id: null, is_leaf: true, depth: 1, direct_count: 0 });
          return jsonResponse({ id: 'c3', name: 'New Code' });
        }
        if (url.startsWith('/api/codebooks/')) {
          return jsonResponse({ id: 'cb1', slug: 'cb-1', title: 'CB', nodes, assignments: [] });
        }
        return jsonResponse([]);
      }) as unknown as typeof fetch,
      async () => {
        const route = {
          paramMap: of(convertToParamMap({ slug: 'cb-1' })),
          queryParamMap: of(convertToParamMap({ view: 'matrix', code: 'c1' })),
        };
        const router = {
          navigate: vi.fn(async (_cmds: unknown[], extras?: Record<string, unknown>) => {
            if (extras) navCalls.push(extras);
            return true;
          }),
        };
        const injector = Injector.create({
          providers: [
            ...baseAngularProviders(),
            ApiService,
            EventsService,
            ToastService,
            CiteModalService,
            CheckService,
            WorkspaceStateService,
            { provide: Router, useValue: router },
            { provide: ActivatedRoute, useValue: route },
          ],
        });
        const comp = runInInjectionContext(injector, () => new CodingComponent());
        comp.activeCodebook.set({ id: 'cb1', slug: 'cb-1', title: 'CB', nodes, assignments: [] });
        comp.selectedNodeId.set('c1');

        // 1. jumpFromMatrix must navigate with both view: 'tree' AND code: 'c2'
        comp.jumpFromMatrix('c2', 's1');
        expect(navCalls[navCalls.length - 1]).toMatchObject({
          queryParams: { view: 'tree', code: 'c2' },
          queryParamsHandling: 'merge',
        });

        // 2. submitAddNode must sync ?code=c3 when selecting the newly created node
        navCalls.length = 0;
        comp.addingUnderParent.set('');
        comp.addNodeName = 'New Code';
        await comp.submitAddNode('cb1', null);
        expect(comp.selectedNodeId()).toBe('c3');
        expect(navCalls.some((c) => {
          const qp = c['queryParams'] as Record<string, unknown> | undefined;
          return qp?.['code'] === 'c3';
        })).toBe(true);
      },
    ).finally(() => vi.restoreAllMocks());
  });
});

describe('CodingComponent URL query param sync (FF-2)', () => {
  it('syncs ?code= on jumpFromMatrix, submitAddNode, submitMerge, and deleteNode', async () => {
    let nodes: Record<string, unknown>[] = [
      { id: 'c1', name: 'Alpha', parent_id: null, is_leaf: true },
      { id: 'c2', name: 'Beta', parent_id: null, is_leaf: true },
    ];
    await withMockBrowserEnv(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : null;
        const url = req ? req.url : typeof input === 'string' ? input : String(input);
        const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
        if (method === 'POST' && url.endsWith('/nodes')) {
          nodes = [...nodes, { id: 'c3', name: 'Gamma', parent_id: null, is_leaf: true }];
          return jsonResponse({ id: 'c3', name: 'Gamma' });
        }
        if (method === 'POST' && url.includes('/merge')) {
          nodes = nodes.filter((n) => n['id'] !== 'c3');
          return jsonResponse({ ok: true });
        }
        if (method === 'DELETE' && url.includes('/nodes/c2')) {
          nodes = nodes.filter((n) => n['id'] !== 'c2');
          return jsonResponse({ ok: true });
        }
        if (method === 'GET' && url.includes('/api/codebooks/cb1')) {
          return jsonResponse({ id: 'cb1', slug: 'cb1', title: 'CB', nodes, assignments: [] });
        }
        return jsonResponse([]);
      }) as unknown as typeof fetch,
      async () => {
        const router = { navigate: vi.fn(() => Promise.resolve(true)) };
        const route = {
          paramMap: of(convertToParamMap({ slug: 'cb1' })),
          queryParamMap: of(convertToParamMap({ code: 'c1' })),
        };
        const injector = Injector.create({
          providers: [
            ...baseAngularProviders(),
            ApiService,
            ToastService,
            EventsService,
            WorkspaceStateService,
            CiteModalService,
            CheckService,
            { provide: Router, useValue: router },
            { provide: ActivatedRoute, useValue: route },
          ],
        });
        const comp = runInInjectionContext(injector, () => new CodingComponent());

        comp.jumpFromMatrix('c2', 's1');
        expect(router.navigate).toHaveBeenLastCalledWith([], {
          relativeTo: route,
          queryParams: { code: 'c2', view: 'tree' },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });

        comp.addNodeName = 'Gamma';
        await comp.submitAddNode('cb1', null);
        expect(comp.selectedNodeId()).toBe('c3');
        expect(router.navigate).toHaveBeenLastCalledWith([], {
          relativeTo: route,
          queryParams: { code: 'c3' },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });

        comp.mergeTargetId = 'c2';
        await comp.submitMerge('cb1', 'c3');
        expect(comp.selectedNodeId()).toBe('c2');
        expect(router.navigate).toHaveBeenLastCalledWith([], {
          relativeTo: route,
          queryParams: { code: 'c2' },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });

        await comp.deleteNode('cb1', 'c2');
        expect(comp.selectedNodeId()).toBe('c1');
        expect(router.navigate).toHaveBeenLastCalledWith([], {
          relativeTo: route,
          queryParams: { code: 'c1' },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });
      },
    );
  });
});

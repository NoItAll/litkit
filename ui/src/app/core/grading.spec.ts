import '@angular/compiler';
import { ElementRef, Injector, WritableSignal, runInInjectionContext, signal } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiService } from './api.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import {
  baseAngularProviders,
  createTestEffectScheduler,
  installRelativeRequest,
  restoreRequest,
} from './test-harness';
import { ToastService } from './toast.service';
import { WorkspaceStateService } from './workspace-state.service';
import {
  GradingComponent,
  buildRubricCriteriaFromRows,
  countRubricUsage,
  criterionRowStatus,
  extractFindingJumpLocator,
  extractFindingQuoteJumpLocator,
  filterVerifiableCitationIds,
  findRubricCollision,
  isCitationVerifiable,
  isOffScaleMark,
  nextUniqueRubricSlug,
  parseAnnotationLine,
  parseBulkCriteriaText,
  readGradingSession,
  titleFromFilename,
  writeGradingSession,
} from '../features/grading/grading.component';
import { findQuoteMatchInRows } from '../shared/source-viewer.component';

describe('Grading helpers', () => {
  it('computes per-row rubric save badges including note-only saved rows (U7-2 / U7-4)', () => {
    expect(criterionRowStatus({ saving: true, dirty: true, savedMark: '', savedComment: '' })).toBe('saving');
    expect(criterionRowStatus({ saving: false, dirty: true, savedMark: '1.3', savedComment: '' })).toBe('unsaved');
    expect(criterionRowStatus({ saving: false, dirty: false, savedMark: '1.3', savedComment: '' })).toBe('saved');
    // Note saved without a mark is still shown as Saved (U7-4)
    expect(criterionRowStatus({ saving: false, dirty: false, savedMark: '', savedComment: 'Needs revision' })).toBe('saved');
    // Cleared row with neither mark nor note shows no badge
    expect(criterionRowStatus({ saving: false, dirty: false, savedMark: '', savedComment: '' })).toBe('');
  });

  it('detects off-scale saved marks and counts dossiers using a rubric (U7-3)', () => {
    const scale = ['Strong', 'Acceptable', 'Weak'];
    expect(isOffScaleMark('1.3', scale)).toBe(true);
    expect(isOffScaleMark('Strong', scale)).toBe(false);
    expect(isOffScaleMark('', scale)).toBe(false);
    expect(isOffScaleMark('1.3', [])).toBe(false);

    const dossiers = [
      { source_id: 's1', rubric_id: 'rb-1' },
      { source_id: 's2', rubric_id: 'rb-2' },
      { source_id: 's3', rubric_id: 'rb-1' },
      { source_id: 's4', rubric_id: null },
    ];
    expect(countRubricUsage('rb-1', dossiers)).toBe(2);
    expect(countRubricUsage('rb-2', dossiers)).toBe(1);
    expect(countRubricUsage('rb-9', dossiers)).toBe(0);
  });

  it('detects rubric title/slug collisions and generates unique copy slugs (U7-20)', () => {
    const existing = [
      { id: 'rb-1', slug: 'seminar-2026', title: 'Seminar 2026' },
      { id: 'rb-2', slug: 'seminar-2026-2', title: 'Seminar 2026 (2)' },
    ];
    expect(findRubricCollision('Seminar 2026', existing)?.['id']).toBe('rb-1');
    expect(findRubricCollision('seminar 2026', existing)?.['id']).toBe('rb-1');
    expect(findRubricCollision('Fresh Rubric', existing)).toBeNull();

    expect(nextUniqueRubricSlug('seminar-2026', existing.map((r) => r.slug))).toBe('seminar-2026-3');
    expect(nextUniqueRubricSlug('fresh-rubric', existing.map((r) => r.slug))).toBe('fresh-rubric');
  });

  it('builds structured criterion rows without mangling labels and ensures unique keys (U7-21)', () => {
    const structured = buildRubricCriteriaFromRows([
      { key: '', label: 'Writing: style', description: 'Clarity and tone' },
      { key: '', label: 'Writing: structure', description: 'Coherent sections' },
      { key: 'methods_rigor', label: 'Methods: design and analysis', description: '' },
      { key: '', label: '   ', description: 'ignored blank row' },
    ]);
    expect(structured).toEqual([
      { key: 'writing-style', label: 'Writing: style', description: 'Clarity and tone' },
      { key: 'writing-structure', label: 'Writing: structure', description: 'Coherent sections' },
      { key: 'methods_rigor', label: 'Methods: design and analysis', description: '' },
    ]);

    // Duplicate labels still receive unique keys
    const dupes = buildRubricCriteriaFromRows([
      { label: 'Clarity' },
      { label: 'Clarity' },
    ]);
    expect(dupes.map((c) => c.key)).toEqual(['clarity', 'clarity-2']);

    // Bulk paste keeps lowercase `key: Label` syntax while leaving title-cased colons intact
    const bulk = parseBulkCriteriaText(
      'rigor: Methodological rigor | Solid design\n' +
      'Writing: style\n' +
      'Writing: structure\n' +
      'Methods: design and analysis\n',
    );
    expect(bulk).toEqual([
      { key: 'rigor', label: 'Methodological rigor', description: 'Solid design' },
      { key: 'writing-style', label: 'Writing: style', description: '' },
      { key: 'writing-structure', label: 'Writing: structure', description: '' },
      { key: 'methods-design-and-analysis', label: 'Methods: design and analysis', description: '' },
    ]);
  });

  it('extracts exact page, line, quote, and attachment source locators for jumps (U7-17 / U7-19)', () => {
    const attFinding = {
      payload: {
        attachment_source_id: 'src-att-1',
        line: 42,
        quote: 'We interviewed twelve clinicians.',
      },
    };
    expect(extractFindingJumpLocator(attFinding, 'src-ms-1')).toEqual({
      sourceId: 'src-att-1',
      page: null,
      line: 42,
      quote: 'We interviewed twelve clinicians.',
    });

    const msFinding = {
      payload: {
        page: 12,
        claim_quote: 'Prior trials reported large latency gains.',
      },
    };
    expect(extractFindingJumpLocator(msFinding, 'src-ms-1')).toEqual({
      sourceId: 'src-ms-1',
      page: 12,
      line: null,
      quote: 'Prior trials reported large latency gains.',
    });

    expect(parseAnnotationLine({ section: 'l.18-22' })).toBe(18);
    expect(parseAnnotationLine({ line: 7 })).toBe(7);
    expect(parseAnnotationLine({ section: 'Introduction' })).toBeNull();
  });

  it('derives clean dossier titles from uploaded filenames (U8-20)', () => {
    expect(titleFromFilename('thesis_final_draft.pdf')).toBe('thesis final draft');
    expect(titleFromFilename('Clara-Zyxwv.md')).toBe('Clara-Zyxwv');
    expect(titleFromFilename('')).toBe('');
  });

  it('persists and restores last active dossier slug, tab, and viewer page in sessionStorage (U7-26)', () => {
    const mem = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, v);
      },
    };

    expect(readGradingSession(fakeStorage)).toEqual({ lastSlug: '', tabBySlug: {}, pageBySlug: {} });

    writeGradingSession(
      {
        lastSlug: 'anna-thesis',
        tabBySlug: { 'anna-thesis': 'grade' },
        pageBySlug: { 'anna-thesis': 9 },
      },
      fakeStorage,
    );

    expect(readGradingSession(fakeStorage)).toEqual({
      lastSlug: 'anna-thesis',
      tabBySlug: { 'anna-thesis': 'grade' },
      pageBySlug: { 'anna-thesis': 9 },
    });
  });

  it('treats only in-library citations as verifiable and filters out missing-paper selections', () => {
    const occs = [
      { id: 'mc-1', ref_key: 'smith-2020', matched_source_id: 'src-1' },
      { id: 'mc-2', ref_key: 'doe-2021', matched_source_id: null },
      { id: 'mc-3', ref_key: 'lee-2022', matched_source_id: '' },
      { id: 'mc-4', ref_key: 'smith-2020', matched_source_id: 'src-1' },
    ];
    expect(isCitationVerifiable(occs[0])).toBe(true);
    expect(isCitationVerifiable(occs[1])).toBe(false);
    expect(isCitationVerifiable(occs[2])).toBe(false);
    expect(isCitationVerifiable(null)).toBe(false);

    expect(filterVerifiableCitationIds(['mc-2', 'mc-3'], occs)).toEqual([]);
    expect(filterVerifiableCitationIds(['mc-1', 'mc-2', 'mc-4', 'mc-1'], occs)).toEqual(['mc-1', 'mc-4']);
  });

  it('routes clickable finding passages to the right document and quote locator', () => {
    const qualityFinding = {
      payload: {
        page: 7,
        quote: 'Therefore the intervention proves causality across all populations.',
      },
    };
    expect(
      extractFindingQuoteJumpLocator(
        qualityFinding,
        { key: 'quote', label: 'Passage', text: 'Therefore the intervention proves causality across all populations.' },
        'src-ms-1',
      ),
    ).toEqual({
      sourceId: 'src-ms-1',
      page: 7,
      line: null,
      quote: 'Therefore the intervention proves causality across all populations.',
    });

    // Own-results quote clears claim page hint so the viewer locates it on the results page
    const resultsFinding = {
      payload: {
        page: 2,
        claim_quote: 'Accuracy rose by 40%.',
        result_quote: 'Table 3 shows a 12% accuracy gain.',
      },
    };
    expect(
      extractFindingQuoteJumpLocator(
        resultsFinding,
        { key: 'result_quote', label: 'Own results', text: 'Table 3 shows a 12% accuracy gain.' },
        'src-ms-1',
      ),
    ).toEqual({
      sourceId: 'src-ms-1',
      page: null,
      line: null,
      quote: 'Table 3 shows a 12% accuracy gain.',
    });

    // Attached material quote jumps to attachment source without misleading manuscript page numbers
    const matFinding = {
      payload: {
        page: 5,
        attachment_source_id: 'src-att-9',
        quote: 'Participant 4 declined follow-up.',
        material_quote: 'P4: I cannot join next week.',
      },
    };
    expect(
      extractFindingQuoteJumpLocator(
        matFinding,
        { key: 'material_quote', label: 'Attached material', text: 'P4: I cannot join next week.' },
        'src-ms-1',
      ),
    ).toEqual({
      sourceId: 'src-att-9',
      page: null,
      line: null,
      quote: 'P4: I cannot join next week.',
    });

    // On a `materials` finding with both quotes, the manuscript `quote` still routes to the manuscript
    expect(
      extractFindingQuoteJumpLocator(
        matFinding,
        { key: 'quote', label: 'Passage', text: 'Participant 4 declined follow-up.' },
        'src-ms-1',
      ),
    ).toEqual({
      sourceId: 'src-ms-1',
      page: 5,
      line: null,
      quote: 'Participant 4 declined follow-up.',
    });

    // Primary finding locator also routes dual-quote materials findings to the manuscript (matching page 5)
    expect(extractFindingJumpLocator(matFinding, 'src-ms-1')).toEqual({
      sourceId: 'src-ms-1',
      page: 5,
      line: null,
      quote: 'Participant 4 declined follow-up.',
    });

    // Cited quotes belong to library sources, never the manuscript/attachment
    expect(
      extractFindingQuoteJumpLocator(
        matFinding,
        { key: 'cited_quote', label: 'Cited paper', text: 'Some cited claim.', citedSource: 'src-lib-1' },
        'src-ms-1',
      ),
    ).toBeNull();
  });

  it('locates single-line, multi-line, cross-page, and Unicode quotes in viewer rows', () => {
    const rows = [
      { lineNo: 1, text: 'Introduction to spaced repetition memory studies.', pageNo: 1 },
      { lineNo: 2, text: 'Our cohort showed significant reten-', pageNo: 2 },
      { lineNo: 3, text: 'tion gains over six weeks of practice.', pageNo: 2 },
      { lineNo: 4, text: 'Limitations include small sample size and attrition.', pageNo: 4 },
      { lineNo: 5, text: 'Die Prüfung ergab größere Überlegenheit bei Schlafmangel.', pageNo: 5 },
    ];

    // Resolves hyphenated line-wrapped quote and discovers pageNo 2 when no page hint is given
    expect(findQuoteMatchInRows(rows, 'significant retention gains over six weeks', null)).toEqual({
      lineNo: 2,
      pageNo: 2,
    });

    // Falls back to full document when pageHint doesn't contain the quote
    expect(findQuoteMatchInRows(rows, 'small sample size and attrition', 1)).toEqual({
      lineNo: 4,
      pageNo: 4,
    });

    // Handles accented Unicode text (German umlauts / eszett)
    expect(findQuoteMatchInRows(rows, 'Prüfung ergab größere Überlegenheit', null)).toEqual({
      lineNo: 5,
      pageNo: 5,
    });

    // Returns null when quote is absent
    expect(findQuoteMatchInRows(rows, 'completely unrelated sentence here', null)).toBeNull();
  });
});

describe('GradingComponent — manuscript chat Secondary LLM (TEST-M2)', () => {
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

  function createGrading(
    fetchImpl: (url: string, method: string, body: Record<string, unknown> | null) => Response | Promise<Response>,
  ): {
    comp: GradingComponent;
    toast: ToastService;
    paramMap$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
    flushEffects: () => void;
  } {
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

    const api = new ApiService();
    const toast = new ToastService();
    const cite = new CiteModalService();
    const destroyRef = { onDestroy: () => () => {} };
    const events = runInInjectionContext(
      Injector.create({ providers: [{ provide: ApiService, useValue: api }] }),
      () => new EventsService(),
    );
    const ws = runInInjectionContext(
      Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef),
          { provide: ApiService, useValue: api },
          { provide: EventsService, useValue: events },
          { provide: ToastService, useValue: toast },
        ],
      }),
      () => new WorkspaceStateService(),
    );
    const paramMap$ = new BehaviorSubject(convertToParamMap({}));
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        { provide: ApiService, useValue: api },
        { provide: EventsService, useValue: events },
        { provide: ToastService, useValue: toast },
        { provide: WorkspaceStateService, useValue: ws },
        { provide: CiteModalService, useValue: cite },
        {
          provide: ActivatedRoute,
          useValue: {
            url: of([]),
            paramMap: paramMap$.asObservable(),
            queryParamMap: of(convertToParamMap({})),
          },
        },
        { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)), currentNavigation: () => null } },
      ],
    });
    const comp = runInInjectionContext(injector, () => new GradingComponent());
    return { comp, toast, paramMap$, flushEffects };
  }

  it('patches chatSmallModel optimistically and rolls back on error without clobbering concurrent messages', async () => {
    let failNext = false;
    const patchCalls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    const { comp, toast } = createGrading((url, method, body) => {
      if (method === 'PATCH' && url.includes('/api/chats/')) {
        patchCalls.push({ url, body });
        if (failNext) {
          failNext = false;
          return new Response(JSON.stringify({ detail: 'Invalid secondary model' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            id: 'gchat-1',
            source_id: 'ms-1',
            scope: body?.['scope'] ?? {},
            messages: [{ role: 'user', content: 'old message' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const initialChat: Record<string, unknown> = {
      id: 'gchat-1',
      source_id: 'ms-1',
      scope: { search_library: true },
      messages: [
        { role: 'user', content: 'old message' },
        { role: 'assistant', content: 'fresh live reply' },
      ],
    };
    comp.docChat.chats.set([initialChat]);
    comp.docChat.chat.set(initialChat);

    // 1. Successful update persists scope.small_model to active chat & list without wiping newer messages
    await comp.docChat.onSmallModelChange('litellm/mock-fast');
    expect(comp.docChat.smallModel()).toBe('litellm/mock-fast');
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].body?.['scope']).toEqual({ search_library: true, small_model: 'litellm/mock-fast' });
    expect((comp.docChat.chat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('litellm/mock-fast');
    expect((comp.docChat.chats()[0]['scope'] as Record<string, unknown>)['small_model']).toBe('litellm/mock-fast');
    expect((comp.docChat.chat()?.['messages'] as unknown[]).length).toBe(2);

    // 2. Failed update rolls back smallModel & scope.small_model WITHOUT clobbering concurrent messages
    failNext = true;
    const errPromise = comp.docChat.onSmallModelChange('ollama/bad:cloud');
    comp.docChat.chat.update((c) => ({
      ...c!,
      messages: [...(c!['messages'] as unknown[]), { role: 'user', content: 'concurrent message' }],
    }));
    await errPromise;

    expect(comp.docChat.smallModel()).toBe('litellm/mock-fast');
    expect((comp.docChat.chat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('litellm/mock-fast');
    expect((comp.docChat.chat()?.['scope'] as Record<string, unknown>)['search_library']).toBe(true);
    expect((comp.docChat.chat()?.['messages'] as unknown[]).length).toBe(3);
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('Invalid secondary model'))).toBe(true);
  });

  it('carries chatSmallModel forward on startNewGradingChat and persists across chat switching', async () => {
    const postBodies: Array<Record<string, unknown> | null> = [];
    const { comp } = createGrading((url, method, body) => {
      if (method === 'POST' && url.endsWith('/api/chats')) {
        postBodies.push(body);
        return new Response(
          JSON.stringify({
            id: `gchat-new-${postBodies.length}`,
            source_id: 'ms-1',
            model: body?.['model'] ?? '',
            thinking: body?.['thinking'] ?? '',
            scope: body?.['scope'] ?? {},
            messages: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    comp.dossierData.set({ manuscript: { id: 'ms-1', slug: 'thesis-1', title: 'Thesis 1', has_body: true } });
    comp.docChat.model.set('anthropic/claude-sonnet');
    comp.docChat.smallModel.set('litellm/mock-fast');

    // Creating a new chat keeps an unsaved draft (no empty POST) carrying chatSmallModel in scope until first message is sent
    await comp.docChat.startNewChat(true);
    expect(postBodies).toHaveLength(0);
    expect(comp.docChat.smallModel()).toBe('litellm/mock-fast');
    expect((comp.docChat.chat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('litellm/mock-fast');

    await comp.docChat.sendTurn({
      content: 'Check methodology',
      model: 'anthropic/claude-sonnet',
      smallModel: 'litellm/mock-fast',
      thinking: '',
      stance: 'discuss',
      propose: false,
      fullSource: false,
      searchLibrary: false,
      libraryCollections: [],
      librarySources: [],
      linkedRefs: [],
      includeCurrentPage: false,
      contextPages: [],
      includeAnnotations: true,
      selectedAnnotationIds: null,
    });
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toMatchObject({
      kind: 'manuscript',
      source_id: 'ms-1',
      model: 'anthropic/claude-sonnet',
      scope: { small_model: 'litellm/mock-fast' },
    });

    // Switching chats restores each chat's persisted scope.small_model
    const chatA: Record<string, unknown> = {
      id: 'gchat-a',
      source_id: 'ms-1',
      scope: { small_model: 'litellm/fast-a' },
      messages: [],
    };
    const chatB: Record<string, unknown> = {
      id: 'gchat-b',
      source_id: 'ms-1',
      scope: { small_model: '' },
      messages: [],
    };
    comp.docChat.chats.set([chatA, chatB]);
    comp.docChat.selectChat(chatA);
    expect(comp.docChat.smallModel()).toBe('litellm/fast-a');
    comp.docChat.selectChat(chatB);
    expect(comp.docChat.smallModel()).toBe('');
    comp.docChat.selectChat(chatA);
    expect(comp.docChat.smallModel()).toBe('litellm/fast-a');

    // New chat with empty smallModel omits scope rather than sending empty small_model when persisted on first turn
    comp.docChat.selectChat(chatB);
    await comp.docChat.startNewChat(true);
    expect(postBodies).toHaveLength(1);
    await comp.docChat.sendTurn({
      content: 'Second chat message',
      model: '',
      smallModel: '',
      thinking: '',
      stance: 'discuss',
      propose: false,
      fullSource: false,
      searchLibrary: false,
      libraryCollections: [],
      librarySources: [],
      linkedRefs: [],
      includeCurrentPage: false,
      contextPages: [],
      includeAnnotations: true,
      selectedAnnotationIds: null,
    });
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]?.['scope']).toBeUndefined();
  });

  it('forwards small_model as null when untouched, explicit model when overridden, and empty string when explicitly cleared mid-flight', async () => {
    const turnBodies: Array<Record<string, unknown> | null> = [];
    let releasePendingClearPatch: ((res: Response) => void) | null = null;
    const { comp } = createGrading((url, method, body) => {
      if (method === 'POST' && url.includes('/turn')) {
        turnBodies.push(body);
        return new Response(
          JSON.stringify({
            id: 'gchat-1',
            source_id: 'ms-1',
            scope: {},
            messages: [{ role: 'user', content: String(body?.['content'] ?? '') }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'PATCH' && url.includes('/api/chats/gchat-1')) {
        return new Promise<Response>((resolve) => {
          releasePendingClearPatch = resolve;
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    comp.dossierData.set({ manuscript: { id: 'ms-1', slug: 'thesis-1', title: 'Thesis 1', has_body: true, pages: 10 } });
    const baseChat: Record<string, unknown> = {
      id: 'gchat-1',
      source_id: 'ms-1',
      scope: { small_model: 'litellm/persisted' },
      messages: [],
    };
    comp.docChat.chats.set([baseChat]);
    comp.docChat.chat.set(baseChat);

    const baseEv = {
      content: 'Check methodology',
      model: 'anthropic/claude-sonnet',
      smallModel: '',
      thinking: '',
      stance: 'discuss',
      propose: false,
      fullSource: true,
      searchLibrary: false,
      libraryCollections: [] as string[],
      librarySources: [] as string[],
      linkedRefs: [] as string[],
      includeCurrentPage: false,
      contextPages: [] as number[],
      includeAnnotations: true,
      selectedAnnotationIds: null,
    };

    // 1. Untouched empty smallModel sends null (preserves server-side scope.small_model)
    await comp.docChat.sendTurn(baseEv);
    expect(turnBodies[0]?.['small_model']).toBeNull();

    // 2. Explicit smallModel override forwards that model string
    await comp.docChat.sendTurn({ ...baseEv, smallModel: 'openai/gpt-4o-mini' });
    expect(turnBodies[1]?.['small_model']).toBe('openai/gpt-4o-mini');

    // 3. Explicitly clearing smallModel while PATCH is still in flight sends '' to clear server-side value
    comp.docChat.smallModel.set('litellm/persisted');
    const clearPatch = comp.docChat.onSmallModelChange('');
    await comp.docChat.sendTurn({ ...baseEv, smallModel: '' });
    expect(turnBodies[2]?.['small_model']).toBe('');

    releasePendingClearPatch?.(
      new Response(JSON.stringify({ id: 'gchat-1', source_id: 'ms-1', scope: {}, messages: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await clearPatch;
  });

  it('preserves smallModelTouchedChatId when a superseded pick PATCH resolves before a queued reset PATCH', async () => {
    const patchResolvers: Array<(res: Response) => void> = [];
    const patchBodies: Array<Record<string, unknown> | null> = [];
    const turnBodies: Array<Record<string, unknown> | null> = [];
    const { comp } = createGrading((url, method, body) => {
      if (method === 'PATCH' && url.includes('/api/chats/gchat-race')) {
        patchBodies.push(body);
        return new Promise<Response>((resolve) => {
          patchResolvers.push(resolve);
        });
      }
      if (method === 'POST' && url.includes('/api/chats/gchat-race/turn')) {
        turnBodies.push(body);
        return new Response(
          JSON.stringify({ id: 'gchat-race', source_id: 'ms-1', scope: {}, messages: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    comp.dossierData.set({ manuscript: { id: 'ms-1', slug: 'thesis-1', title: 'Thesis 1', has_body: true, pages: 10 } });
    const baseChat: Record<string, unknown> = {
      id: 'gchat-race',
      source_id: 'ms-1',
      scope: { small_model: 'litellm/persisted' },
      messages: [],
    };
    comp.docChat.chats.set([baseChat]);
    comp.docChat.chat.set(baseChat);

    const pPick = comp.docChat.onSmallModelChange('litellm/mock-fast');
    const pReset = comp.docChat.onSmallModelChange('');
    await new Promise((r) => setTimeout(r, 0));
    expect(patchResolvers).toHaveLength(1);

    // Superseded pick PATCH resolves first -> must NOT clear smallModelTouchedChatId, and advances queue to reset PATCH
    patchResolvers[0](
      new Response(JSON.stringify({ id: 'gchat-race', source_id: 'ms-1', scope: { small_model: 'litellm/mock-fast' }, messages: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await pPick;
    await new Promise((r) => setTimeout(r, 0));
    expect(patchResolvers).toHaveLength(2);
    expect((patchBodies[1]?.['scope'] as Record<string, unknown> | undefined)?.['small_model']).toBeUndefined();

    const baseEv = {
      content: 'Audit citations',
      model: 'anthropic/claude-sonnet',
      smallModel: '',
      thinking: '',
      stance: 'discuss',
      propose: false,
      fullSource: true,
      searchLibrary: false,
      libraryCollections: [] as string[],
      librarySources: [] as string[],
      linkedRefs: [] as string[],
      includeCurrentPage: false,
      contextPages: [] as number[],
      includeAnnotations: true,
      selectedAnnotationIds: null,
    };

    await comp.docChat.sendTurn(baseEv);
    expect(turnBodies[0]?.['small_model']).toBe('');

    // Once the reset PATCH commits as latest, smallModelTouchedChatId clears
    patchResolvers[1](
      new Response(JSON.stringify({ id: 'gchat-race', source_id: 'ms-1', scope: {}, messages: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await pReset;

    await comp.docChat.sendTurn(baseEv);
    expect(turnBodies[1]?.['small_model']).toBeNull();
  });

  it('reactively recomputes editingRubricUsageCount when editingRubricId changes (FF-1)', () => {
    const { comp } = createGrading(() => new Response(JSON.stringify({}), { status: 200 }));
    comp.dossiers.set([
      { source_id: 's1', rubric_id: 'rb-1' },
      { source_id: 's2', rubric_id: 'rb-1' },
      { source_id: 's3', rubric_id: 'rb-2' },
    ]);
    expect(comp.editingRubricUsageCount()).toBe(0);

    comp.editRubric({ id: 'rb-1', slug: 'thesis-rb', title: 'Thesis', scale: ['1.0', '2.0'], criteria: [] });
    expect(comp.editingRubricId()).toBe('rb-1');
    expect(comp.editingRubricUsageCount()).toBe(2);

    comp.editRubric({ id: 'rb-2', slug: 'seminar-rb', title: 'Seminar', scale: ['1.0'], criteria: [] });
    expect(comp.editingRubricUsageCount()).toBe(1);

    comp.cancelRubricForm();
    expect(comp.editingRubricId()).toBe('');
    expect(comp.editingRubricUsageCount()).toBe(0);
  });

  it('discards stale saveRubricMark responses after dossier switch and handles network errors (FF-9)', async () => {
    let resolveMarkSave: ((res: Response) => void) | null = null;
    let shouldThrow = false;
    const dossierGets: string[] = [];
    const { comp, toast, paramMap$, flushEffects } = createGrading((url, method) => {
      if (method === 'POST' && url.includes('/rubric-mark')) {
        if (shouldThrow) return Promise.reject(new Error('offline'));
        return new Promise<Response>((resolve) => {
          resolveMarkSave = resolve;
        });
      }
      if (method === 'GET' && url.includes('/api/dossiers/')) {
        dossierGets.push(url);
        return new Response(
          JSON.stringify({
            evaluation: { id: 'ev-b' },
            manuscript: { id: 'ms-b', slug: 'dossier-b' },
            rubric_marks: [{ criterion_key: 'clarity', mark: '3.0', comment: 'B note' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    paramMap$.next(convertToParamMap({ slug: 'dossier-a' }));
    flushEffects();
    await new Promise((r) => setTimeout(r, 0));
    comp.dossierData.set({
      evaluation: { id: 'ev-a' },
      manuscript: { id: 'ms-a', slug: 'dossier-a' },
      rubric_marks: [{ criterion_key: 'clarity', mark: '2.0', comment: '' }],
    });
    comp.setMarkDraft('clarity', '1.3');
    const inFlight = comp.saveRubricMark('clarity', true);
    await new Promise((r) => setTimeout(r, 0));

    // Switch to dossier B while dossier A's save is in flight
    paramMap$.next(convertToParamMap({ slug: 'dossier-b' }));
    flushEffects();
    await new Promise((r) => setTimeout(r, 0));
    const getsBeforeResolve = dossierGets.length;

    resolveMarkSave?.(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await inFlight;

    // Dossier B's rubric marks must NOT be overwritten by dossier A's stale save, nor reload triggered
    expect(comp.rubricMarks()).toEqual([{ criterion_key: 'clarity', mark: '3.0', comment: 'B note' }]);
    expect(dossierGets.length).toBe(getsBeforeResolve);

    // Network error shows toast and clears saving indicator
    shouldThrow = true;
    const toastSpy = vi.spyOn(toast, 'show');
    comp.setMarkDraft('clarity', '1.0');
    await comp.saveRubricMark('clarity', true);
    expect(toastSpy).toHaveBeenCalledWith('Could not save mark', 'error');
    expect(comp.criterionStatus('clarity')).toBe('unsaved');
  });

  it('UI-GRADE-1: saveRubricMark does not mutate new evaluation dossierData, drafts, savingCriteria, or trigger reload after switching evaluations mid-flight', async () => {
    let resolveMarkA!: (res: Response) => void;
    const requestedUrls: string[] = [];
    const { comp, toast, paramMap$, flushEffects } = createGrading((url, method) => {
      requestedUrls.push(`${method} ${url}`);
      if (method === 'POST' && url.includes('/api/evaluations/ev-A/rubric-mark')) {
        return new Promise<Response>((resolve) => {
          resolveMarkA = resolve;
        });
      }
      if (method === 'GET' && url.includes('/api/dossiers/eval-b')) {
        return new Response(
          JSON.stringify({
            evaluation: { id: 'ev-B', slug: 'eval-b' },
            rubric_marks: [{ criterion_key: 'clarity', mark: '3.0', comment: 'Old B' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const toastSpy = vi.spyOn(toast, 'show');
    paramMap$.next(convertToParamMap({ slug: 'eval-a' }));
    comp.dossierData.set({
      evaluation: { id: 'ev-A', slug: 'eval-a' },
      rubric_marks: [{ criterion_key: 'clarity', mark: '2.0', comment: 'Old A' }],
    });
    comp.setMarkDraft('clarity', '1.0');
    comp.setMarkCommentDraft('clarity', 'Great A');

    const internals = comp as unknown as { savingCriteria: WritableSignal<Set<string>> };
    // Start saving rubric mark on ev-A
    const saveA = comp.saveRubricMark('clarity', false);
    await new Promise((r) => setTimeout(r, 0));
    expect(internals.savingCriteria().has('clarity')).toBe(true);

    // User switches to ev-B while ev-A's POST is still in flight
    paramMap$.next(convertToParamMap({ slug: 'eval-b' }));
    flushEffects();
    await new Promise((r) => setTimeout(r, 0));
    // Suppose ev-B happens to have its own draft and saving state on the same criterion key
    comp.setMarkDraft('clarity', '1.0');
    comp.setMarkCommentDraft('clarity', 'Great A');
    internals.savingCriteria.set(new Set(['clarity']));

    const urlsBeforeResolve = requestedUrls.length;
    resolveMarkA(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    await saveA;

    // Stale ev-A completion must NOT overwrite ev-B's rubric_marks, drafts, savingCriteria, or reload ev-B
    const marksB = (comp.dossierData()?.['rubric_marks'] as Record<string, unknown>[]) ?? [];
    expect(marksB[0]?.['mark']).toBe('3.0');
    expect(marksB[0]?.['comment']).toBe('Old B');
    expect(comp.markDraft('clarity')).toBe('1.0');
    expect(comp.markCommentDraft('clarity')).toBe('Great A');
    expect(internals.savingCriteria().has('clarity')).toBe(true);
    expect(requestedUrls.slice(urlsBeforeResolve)).toEqual([]);
    expect(toastSpy).not.toHaveBeenCalledWith('Rubric mark saved', 'success');
  });

  it('saveRubric and createAndBindInlineRubric deduplicate scale entries and grading template tracks scale options by $index', async () => {
    const postBodies: Array<Record<string, unknown> | null> = [];
    const { comp } = createGrading((url, method, body) => {
      if (method === 'POST' && url.includes('/api/rubrics')) {
        postBodies.push(body);
        return new Response(JSON.stringify({ slug: 'new-rubric', title: 'New Rubric', scale: body?.['scale'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    comp.rbTitle = 'Dedup Rubric';
    comp.rbScaleText = '1.0, 2.0, 1.0,  2.0 , 3.0';
    comp.rbCriteriaRows = [{ key: '', label: 'Clarity', description: 'Clear writing' }];
    await comp.saveRubric();

    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]?.['scale']).toEqual(['1.0', '2.0', '3.0']);

    comp.inlineRbTitle = 'Inline Dedup Rubric';
    comp.inlineRbScale = 'A, B, A,  B , C';
    comp.inlineRbRows = [{ key: '', label: 'Rigor', description: 'Sound methods' }];
    await comp.createAndBindInlineRubric();

    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]?.['scale']).toEqual(['A', 'B', 'C']);

    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(
      fileURLToPath(new URL('../features/grading/grading-rubric-grade-tab.component.ts', import.meta.url)),
      'utf-8',
    );
    expect(src).toContain('@for (opt of scale; track $index)');
    expect(src).not.toContain('@for (opt of scale; track opt)');
  });

  it('Manuscript chat Save review note opens pre-filled review note form and focuses textarea after zoneless render (Findings 8 & 10)', async () => {
    const afterRenderHooks: Array<() => void> = [];
    const postedFindings: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      let body: Record<string, unknown> | null = null;
      if (req && method !== 'GET') {
        try { body = (await req.clone().json()) as Record<string, unknown>; } catch { body = null; }
      } else if (typeof init?.body === 'string') {
        try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
      }
      if (method === 'POST' && url.includes('/findings')) {
        postedFindings.push({ url, body });
        return new Response(JSON.stringify({ id: 'gf-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'GET' && url.includes('/api/dossiers/')) {
        return new Response(
          JSON.stringify({
            evaluation: { id: 'ev-1', slug: 'thesis-1' },
            manuscript: { id: 'ms-1', slug: 'thesis-1', title: 'Thesis 1', pages: 12, has_body: true },
            attachments: [{ id: 'att-1', parent_source_id: 'ms-1', slug: 'int-p1', title: 'Interview P1', pages: 0 }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const api = new ApiService();
    const toast = new ToastService();
    const cite = new CiteModalService();
    const destroyRef = { onDestroy: () => () => {} };
    const events = runInInjectionContext(
      Injector.create({ providers: [{ provide: ApiService, useValue: api }] }),
      () => new EventsService(),
    );
    const ws = runInInjectionContext(
      Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef),
          { provide: ApiService, useValue: api },
          { provide: EventsService, useValue: events },
          { provide: ToastService, useValue: toast },
        ],
      }),
      () => new WorkspaceStateService(),
    );
    const { effectScheduler } = createTestEffectScheduler();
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
        ...baseAngularProviders(destroyRef, { effectScheduler, afterRenderManager }),
        { provide: ApiService, useValue: api },
        { provide: EventsService, useValue: events },
        { provide: ToastService, useValue: toast },
        { provide: WorkspaceStateService, useValue: ws },
        { provide: CiteModalService, useValue: cite },
        {
          provide: ActivatedRoute,
          useValue: {
            url: of([]),
            paramMap: new BehaviorSubject(convertToParamMap({ slug: 'thesis-1' })).asObservable(),
            queryParamMap: of(convertToParamMap({})),
          },
        },
        { provide: Router, useValue: { navigate: vi.fn(() => Promise.resolve(true)), currentNavigation: () => null } },
      ],
    });
    const comp = runInInjectionContext(injector, () => new GradingComponent());
    comp.dossierData.set({
      evaluation: { id: 'ev-1', slug: 'thesis-1' },
      manuscript: { id: 'ms-1', slug: 'thesis-1', title: 'Thesis 1', pages: 12, has_body: true },
      attachments: [{ id: 'att-1', parent_source_id: 'ms-1', slug: 'int-p1', title: 'Interview P1', pages: 0 }],
    });
    comp.viewerPage.set(5);
    comp.docChat.selection.set('Selected manuscript passage');
    comp.panelOpen.set(false);
    comp.setActiveTab('chat');

    const taSig = signal<ElementRef<HTMLTextAreaElement> | undefined>(undefined);
    Object.defineProperty(comp, 'reviewNoteTextarea', { value: taSig });

    comp.openReviewNoteFromChat('  Methodology lacks a control group.  ');
    expect(comp.commentFormOpen()).toBe(true);
    expect(comp.panelOpen()).toBe(true);
    expect(comp.tab()).toBe('findings');
    expect(comp.newCommentCategory).toBe('quality');
    expect(comp.newCommentText).toBe('Methodology lacks a control group.');
    expect(comp.newCommentQuote).toBe('Selected manuscript passage');
    expect(comp.newCommentPage).toBe(5);

    // Simulate zoneless render mounting reviewNoteTextarea
    const focusSpy = vi.fn();
    const setRangeSpy = vi.fn();
    taSig.set(
      new ElementRef({
        value: comp.newCommentText,
        focus: focusSpy,
        setSelectionRange: setRangeSpy,
      } as unknown as HTMLTextAreaElement),
    );
    for (const h of afterRenderHooks) h();
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(setRangeSpy).toHaveBeenCalledWith(comp.newCommentText.length, comp.newCommentText.length);

    // Submitting posts strictly to grading evaluation findings (isolated from Research knowledge items)
    await comp.submitHumanComment();
    expect(postedFindings).toHaveLength(1);
    expect(postedFindings[0].url).toContain('/api/evaluations/ev-1/findings');
    expect(postedFindings[0].body).toMatchObject({
      category: 'quality',
      comment: 'Methodology lacks a control group.',
      payload: { page: 5, quote: 'Selected manuscript passage' },
    });

    // When viewing an attachment, openReviewNoteFromChat binds that attachment and defaults category to 'materials'
    comp.activeDocId.set('att-1');
    comp.docChat.selection.set('');
    comp.openReviewNoteFromChat('Transcript P1 contradicts Table 2.');
    expect(comp.newCommentCategory).toBe('materials');
    expect(comp.newCommentSourceId).toBe('att-1');
    expect(comp.newCommentText).toBe('Transcript P1 contradicts Table 2.');

    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(
      fileURLToPath(new URL('../features/grading/grading-workbench.component.ts', import.meta.url)),
      'utf-8',
    );
    expect(src).toContain('(saveFinding)="openReviewNoteFromChat($event)"');
  });

  it('Check… popover mirrors Extract… with selectable manuscript check targets, comma --only, and model override', async () => {
    const jobPosts: Array<Record<string, unknown> | null> = [];
    const ms = { id: 'src-ms1', slug: 'ms-alpha', title: 'Alpha Draft', has_body: true, pages: 10 };
    const dossierPayload = {
      evaluation: { id: 'ev-1', slug: 'ms-alpha', title: 'Alpha Draft' },
      manuscript: ms,
      attachments: [{ id: 'att-1', title: 'Interview 1' }],
      follows: { source_id: 'src-prev', slug: 'ms-prev', title: 'Prev' },
    };
    const { comp, paramMap$, flushEffects } = createGrading((url, method, body) => {
      if (method === 'GET' && url.includes('/api/dossiers/ms-alpha')) {
        return new Response(JSON.stringify(dossierPayload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'POST' && url.includes('/api/jobs')) {
        jobPosts.push(body);
        return new Response(JSON.stringify({ id: 'job-1', status: 'running' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    paramMap$.next(convertToParamMap({ slug: 'ms-alpha' }));
    flushEffects();
    await new Promise((r) => setTimeout(r, 0));
    comp.store.dossierData.set(dossierPayload);

    // All 5 manuscript check types available when body + attachments + follows exist
    expect(comp.store.checkTargets(ms).map((t) => t.key)).toEqual([
      'quality',
      'results',
      'citations',
      'materials',
      'followup',
    ]);

    // All ticked + full mode by default (matching Research Extract…) -> full verify with --full
    comp.store.runSelectedChecks(ms);
    await new Promise((r) => setTimeout(r, 0));
    expect(jobPosts).toHaveLength(1);
    expect(jobPosts[0]).toEqual({ cmd: 'verify', text: '--manuscript src-ms1 --full' });

    // Uncheck some types + switch to search mode + set model override -> comma-separated --only without --full + model
    comp.store.toggleCheckTarget('citations', false);
    comp.store.toggleCheckTarget('materials', false);
    comp.store.toggleCheckTarget('followup', false);
    comp.store.checkMode.set('search');
    comp.store.checkModel.set('openai/gpt-5');
    comp.store.runSelectedChecks(ms);
    await new Promise((r) => setTimeout(r, 0));
    expect(jobPosts).toHaveLength(2);
    expect(jobPosts[1]).toEqual({
      cmd: 'verify',
      text: '--manuscript src-ms1 --only quality,results',
      model: 'openai/gpt-5',
    });

    // Placeholder defaults to Secondary LLM (falling back to Primary) unless Verifier override is set
    comp.store.ws.settings.set({ default_model: 'anthropic/claude', small_model: 'openai/gpt-4o-mini', verifier_model: '' });
    expect(comp.store.checkModelPlaceholder()).toBe('Secondary (gpt-4o-mini)');
    comp.store.ws.settings.set({ default_model: 'anthropic/claude', small_model: '', verifier_model: '' });
    expect(comp.store.checkModelPlaceholder()).toBe('Primary (claude)');
    comp.store.ws.settings.set({ default_model: 'anthropic/claude', small_model: 'openai/gpt-4o-mini', verifier_model: 'openai/o3' });
    expect(comp.store.checkModelPlaceholder()).toBe('Verifier (o3)');
  });

  it('Manuscript upload & Dossier Settings extract, display, and save paper title & bibliographic metadata', async () => {
    const patchCalls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    const bodyUploadUrls: string[] = [];
    const { comp, paramMap$, flushEffects } = createGrading((url, method, body) => {
      if (method === 'POST' && url.endsWith('/api/dossiers')) {
        return new Response(
          JSON.stringify({ source: { id: 'src-new', slug: 'raw-file', title: 'raw file' }, evaluation_id: 'ev-new' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'POST' && url.includes('/api/dossiers/src-new/body')) {
        bodyUploadUrls.push(url);
        return new Response(
          JSON.stringify({
            id: 'src-new',
            slug: 'extracted-slug',
            title: 'Extracted Paper Title',
            authors: ['Alice Mercer', 'Bob Chen'],
            year: 2025,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'PATCH') {
        patchCalls.push({ url, body });
        return new Response(JSON.stringify({ id: 'src-new' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'GET' && url.includes('/api/dossiers/extracted-slug')) {
        return new Response(
          JSON.stringify({
            evaluation: { id: 'ev-new', slug: 'extracted-slug', title: 'Extracted Paper Title', doc_type: 'manuscript' },
            manuscript: {
              id: 'src-new',
              slug: 'extracted-slug',
              title: 'Extracted Paper Title',
              authors: ['Alice Mercer', 'Bob Chen'],
              year: 2025,
              venue: 'ICML',
              doi: '10.1234/test',
              has_body: true,
              pages: 8,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    // Drop upload requests auto_meta=true & auto_title=true
    const fakeFile = new File(['%PDF-1.4'], 'raw_file.pdf', { type: 'application/pdf' });
    await comp.store.uploadDossierFiles([fakeFile]);
    expect(bodyUploadUrls).toHaveLength(1);
    expect(bodyUploadUrls[0]).toContain('auto_meta=true');
    expect(bodyUploadUrls[0]).toContain('auto_title=true');

    // Create dossier with file and blank title succeeds and passes auto_title=true
    comp.store.newTitle = '';
    comp.store.newBodyFile = fakeFile;
    await comp.store.createDossier();
    expect(bodyUploadUrls).toHaveLength(2);
    expect(bodyUploadUrls[1]).toContain('auto_title=true');

    // Hydrating and saving Dossier Settings patches authors/year/venue/doi to /api/sources/{ref}/meta
    paramMap$.next(convertToParamMap({ slug: 'extracted-slug' }));
    flushEffects();
    await new Promise((r) => setTimeout(r, 0));
    expect(comp.store.metaAuthors).toBe('Alice Mercer; Bob Chen');
    expect(comp.store.metaYear).toBe('2025');
    expect(comp.store.metaVenue).toBe('ICML');
    expect(comp.store.metaDoi).toBe('10.1234/test');
    expect(comp.store.dossierMetaSummary({ authors: ['Alice Mercer', 'Bob Chen', 'Cara Diaz'], year: 2025, venue: 'ICML' }))
      .toBe('Alice Mercer et al. · 2025 · ICML');

    comp.store.metaAuthors = 'Alice Mercer; Cara Diaz';
    comp.store.metaYear = '2026';
    comp.store.metaVenue = 'NeurIPS';
    comp.store.metaDoi = '10.9999/updated';
    await comp.store.saveDossierMeta();
    const metaPatch = patchCalls.find((c) => c.url.includes('/api/sources/src-new/meta'));
    expect(metaPatch?.body).toMatchObject({
      authors: ['Alice Mercer', 'Cara Diaz'],
      year: 2026,
      clear_year: false,
      venue: 'NeurIPS',
      doi: '10.9999/updated',
    });
  });
});

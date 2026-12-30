import '@angular/compiler';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GradingFindingsTabComponent } from '../features/grading/grading-findings-tab.component';
import { GradingStore } from '../features/grading/grading.store';
import { PaperClaimsTabComponent } from '../features/papers/paper-claims-tab.component';
import { buildSourceClaimsSubtabs } from '../features/papers/papers-helpers';
import { PapersStore } from '../features/papers/papers.store';
import { parseSourceTextLines } from '../shared/source-text-view.component';
import { SourceViewerComponent } from '../shared/source-viewer.component';
import { SubtabBarComponent } from '../shared/subtab-bar.component';
import { ApiService } from './api.service';
import { CheckService } from './check.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { GlobalSearchService } from './global-search.service';
import {
  FakeDestroyRef,
  baseAngularProviders,
  createTestEffectScheduler,
  installRelativeRequest,
  jsonResponse,
  restoreRequest,
} from './test-harness';
import { ToastService } from './toast.service';
import { WorkspaceStateService } from './workspace-state.service';

function readUiSource(relFromCore: string): string {
  return readFileSync(fileURLToPath(new URL(relFromCore, import.meta.url)), 'utf8');
}

describe('SubtabBarComponent & Claims subtabs', () => {
  const origFetch = globalThis.fetch;
  const origEventSource = (globalThis as Record<string, unknown>)['EventSource'];

  afterEach(() => {
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['EventSource'] = origEventSource;
    restoreRequest();
  });

  it('SubtabBarComponent initializes inputs and emits activeIdChange cleanly', () => {
    const injector = Injector.create({ providers: [] });
    const bar = runInInjectionContext(injector, () => new SubtabBarComponent());
    const emitted: string[] = [];
    bar.activeIdChange.subscribe((id) => emitted.push(id));
    bar.activeIdChange.emit('custom:architecture');
    expect(emitted).toEqual(['custom:architecture']);
  });

  it('builds ordered subtabs for papers with built-in, configured custom, removed custom, legacy, aims, methods, passages, and figures', () => {
    const tabs = buildSourceClaimsSubtabs({
      isTranscript: false,
      claims: [
        { id: 'fn-1', kind: 'finding', statement: 'Std finding' },
        { id: 'fa-1', kind: 'cited', statement: 'Cited claim' },
        { id: 'rq-1', kind: 'question', statement: 'Open Q' },
        { id: 'fn-2', kind: 'finding', claim_type: 'architecture', statement: 'Arch claim' },
        { id: 'fn-3', kind: 'finding', claim_type: 'old-type', statement: 'Removed custom claim' },
        { id: 'sf-1', kind: 'synthesized', statement: 'Legacy synth' },
        { id: 'mo-1', kind: 'model', model_type: 'explanation', statement: 'Legacy model' },
      ],
      aims: [{ id: 'pq-1', question: 'Paper aim 1' }],
      methods: [{ id: 'mt-1', name: 'BERT' }],
      quotes: [
        { id: 'q-1', label: 'limitation', text: 'Small N', check_state: 'unchecked' },
        { id: 'q-2', label: 'critique', text: 'No baseline', check_state: 'unchecked' },
        { id: 'q-3', label: 'assumption', text: 'Rejected one', check_state: 'rejected' },
        { id: 'q-4', label: 'finding', text: 'Claim quote', check_state: 'checked' },
      ],
      figures: [{ fig_id: 'fig-1', kind: 'figure', label: 'Figure 1' }],
      customClaimTypes: [
        { slug: 'architecture', label: 'Architecture', description: 'Model architecture notes' },
        { slug: 'dataset', label: 'Dataset', description: 'Dataset properties' },
      ],
    });

    expect(tabs.map((t) => ({ id: t.id, label: t.label, count: t.count, empty: t.empty }))).toEqual([
      { id: 'all', label: 'All', count: 12, empty: false },
      { id: 'finding', label: 'Findings', count: 1, empty: false },
      { id: 'cited', label: 'Cited', count: 1, empty: false },
      { id: 'question', label: 'Questions', count: 1, empty: false },
      { id: 'custom:architecture', label: 'Architecture', count: 1, empty: false },
      { id: 'custom:dataset', label: 'Dataset', count: 0, empty: true },
      { id: 'custom:old-type', label: 'old type (removed)', count: 1, empty: false },
      { id: 'synthesized', label: 'Syntheses', count: 1, empty: false },
      { id: 'model', label: 'Explanations & Processes', count: 1, empty: false },
      { id: 'paper_rqs', label: 'Aims', count: 1, empty: false },
      { id: 'method', label: 'Methods', count: 1, empty: false },
      { id: 'limitation', label: 'Limitations', count: 1, empty: false },
      { id: 'assumption', label: 'Assumptions', count: 0, empty: true },
      { id: 'future-work', label: 'Future work', count: 0, empty: true },
      { id: 'definition', label: 'Definitions', count: 0, empty: true },
      { id: 'critique', label: 'Critique', count: 1, empty: false },
      { id: 'figures', label: 'Figures & Tables', count: 1, empty: false },
    ]);
  });

  it('gates paper-only subtabs on transcripts unless items exist and omits empty legacy synthesized/model tabs', () => {
    const emptyTranscriptTabs = buildSourceClaimsSubtabs({
      isTranscript: true,
      claims: [{ id: 'fn-1', kind: 'finding', statement: 'Interview result' }],
      aims: [],
      methods: [],
      quotes: [],
      figures: [],
      customClaimTypes: [],
    });

    const ids = emptyTranscriptTabs.map((t) => t.id);
    expect(ids).not.toContain('cited');
    expect(ids).not.toContain('paper_rqs');
    expect(ids).not.toContain('limitation');
    expect(ids).not.toContain('figures');
    expect(ids).not.toContain('synthesized');
    expect(ids).not.toContain('model');
    expect(ids).toEqual(['all', 'finding', 'question', 'method', 'assumption', 'future-work', 'definition', 'critique']);

    const populatedTranscriptTabs = buildSourceClaimsSubtabs({
      isTranscript: true,
      claims: [{ id: 'fa-1', kind: 'cited', statement: 'Cited' }],
      aims: [{ id: 'pq-1', question: 'Aim' }],
      methods: [],
      quotes: [{ id: 'q-1', label: 'limitation', text: 'Lim' }],
      figures: [{ fig_id: 'tab-1', kind: 'table', label: 'Table 1' }],
      customClaimTypes: [],
    });
    const popIds = populatedTranscriptTabs.map((t) => t.id);
    expect(popIds).toContain('cited');
    expect(popIds).toContain('paper_rqs');
    expect(popIds).toContain('limitation');
    expect(popIds).toContain('figures');
  });

  it('PaperClaimsTabComponent & PapersStore switch to paper_rqs on openAddPaperAim, reset invalid subtabs on source switch, and call /figures/describe', async () => {
    const { effectScheduler } = createTestEffectScheduler();
    const destroyRef = new FakeDestroyRef();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const parsed = new URL(req.url, 'http://localhost');
      const rawBody = req.method === 'GET' ? '' : await req.clone().text();
      calls.push({ method: req.method, url: parsed.pathname, body: rawBody ? JSON.parse(rawBody) : undefined });
      if (req.method === 'POST' && parsed.pathname.endsWith('/figures/describe')) {
        return jsonResponse({ described: 2 });
      }
      if (parsed.pathname.endsWith('/codes')) return jsonResponse({ assignments: [] });
      if (parsed.pathname.startsWith('/api/sources/')) return jsonResponse({ id: 'src-paper', kind: 'paper', figures: [] });
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    const customTypesSig = signal([{ slug: 'dataset', label: 'Dataset', description: 'Dataset facts' }]);
    const onlineSig = signal(true);
    const paramMap$ = new BehaviorSubject(convertToParamMap({}));

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: of(convertToParamMap({})) } },
        { provide: Router, useValue: { navigate: vi.fn().mockResolvedValue(true) } },
        { provide: ApiService, useFactory: () => new ApiService() },
        { provide: EventsService, useFactory: () => new EventsService() },
        { provide: ToastService, useFactory: () => new ToastService() },
        { provide: CiteModalService, useFactory: () => new CiteModalService() },
        { provide: CheckService, useValue: { open: vi.fn() } },
        {
          provide: WorkspaceStateService,
          useValue: {
            settings: signal({}),
            online: onlineSig,
            customClaimTypes: customTypesSig,
            smallModel: () => '',
            defaultModel: () => '',
            opencodeDefaultModel: () => '',
          },
        },
        PapersStore,
      ],
    });

    const store = injector.get(PapersStore);
    const tab = runInInjectionContext(injector, () => new PaperClaimsTabComponent());
    const sourceSig = signal<Record<string, unknown>>({
      id: 'src-paper',
      kind: 'paper',
      paper_questions: [],
      figures: [{ fig_id: 'fig-1', kind: 'figure', label: 'Figure 1', image_path: 'figures/fig-1.png' }],
    });
    Object.defineProperty(tab, 'source', { value: sourceSig });

    store.sourceClaims.set([
      { id: 'fn-1', kind: 'finding', statement: 'Finding 1' },
      { id: 'fn-2', kind: 'finding', claim_type: 'dataset', statement: 'Dataset 1' },
    ]);

    expect(tab.activeSubtab()).toBe('all');
    store.claimsSubtab.set('custom:dataset');
    expect(tab.activeSubtab()).toBe('custom:dataset');
    expect(tab.filteredClaims().map((c) => c['id'])).toEqual(['fn-2']);

    // openAddPaperAim switches to paper_rqs and bumps newAimFocusTick
    const beforeTick = store.newAimFocusTick();
    store.openAddPaperAim();
    expect(store.claimsSubtab()).toBe('paper_rqs');
    expect(store.addingAim()).toBe(true);
    expect(store.newAimFocusTick()).toBe(beforeTick + 1);

    // Switching to a transcript resets paper-only subtab back to 'all'
    store.claimsSubtab.set('figures');
    await store.loadReaderSource({ id: 'src-tr', kind: 'transcript' });
    expect(store.claimsSubtab()).toBe('all');

    // Describing all figures and a single figure hits POST /api/sources/{ref}/figures/describe via typed client
    store.loadedSourceId = 'src-paper';
    await store.describeFigures({ id: 'src-paper' });
    await store.describeFigures({ id: 'src-paper' }, 'fig-1');
    const describeCalls = calls.filter((c) => c.method === 'POST' && c.url === '/api/sources/src-paper/figures/describe');
    expect(describeCalls).toHaveLength(2);
    expect(describeCalls[0].body).toEqual({ force: false });
    expect(describeCalls[1].body).toEqual({ fig_id: 'fig-1', force: false });
  });

  it('describeFigures surfaces backend HTTP errors, per-figure errors, partial failures, skipped, and empty results accurately', async () => {
    const { effectScheduler } = createTestEffectScheduler();
    const destroyRef = new FakeDestroyRef();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    let nextResponse: () => Response = () => jsonResponse({ described: 0, skipped: 0, errors: [] });
    let refreshCalls = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const parsed = new URL(req.url, 'http://localhost');
      if (req.method === 'POST' && parsed.pathname.endsWith('/figures/describe')) {
        return nextResponse();
      }
      if (parsed.pathname.endsWith('/codes')) return jsonResponse({ assignments: [] });
      if (parsed.pathname.startsWith('/api/sources/')) return jsonResponse({ id: 'src-1', kind: 'paper', figures: [] });
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    const paramMap$ = new BehaviorSubject(convertToParamMap({}));
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: of(convertToParamMap({})) } },
        { provide: Router, useValue: { navigate: vi.fn().mockResolvedValue(true) } },
        { provide: ApiService, useFactory: () => new ApiService() },
        { provide: EventsService, useFactory: () => new EventsService() },
        { provide: ToastService, useFactory: () => new ToastService() },
        { provide: CiteModalService, useFactory: () => new CiteModalService() },
        { provide: CheckService, useValue: { open: vi.fn() } },
        {
          provide: WorkspaceStateService,
          useValue: {
            settings: signal({}),
            online: signal(true),
            customClaimTypes: signal([]),
            smallModel: () => '',
            defaultModel: () => '',
            opencodeDefaultModel: () => '',
          },
        },
        PapersStore,
      ],
    });

    const store = injector.get(PapersStore);
    const toast = injector.get(ToastService);
    store.bindHost({
      refreshReaderPanels: async () => {
        refreshCalls += 1;
      },
    });

    // 1) All failed with errors array (HTTP 200)
    nextResponse = () =>
      jsonResponse({
        described: 0,
        skipped: 0,
        errors: [{ fig_id: 'fig-1', error: 'Model does not support image input' }],
      });
    await store.describeFigures({ id: 'src-1' });
    expect(toast.toasts().at(-1)).toMatchObject({
      kind: 'error',
      message: 'Model does not support image input',
    });

    // 2) Partial failure (some described, some failed)
    nextResponse = () =>
      jsonResponse({
        described: 1,
        skipped: 0,
        errors: [{ fig_id: 'fig-2', error: 'VLM timeout' }],
      });
    await store.describeFigures({ id: 'src-1' });
    expect(toast.toasts().at(-1)).toMatchObject({
      kind: 'info',
      message: 'Described 1 figure image; 1 failed (VLM timeout)',
    });
    expect(refreshCalls).toBeGreaterThanOrEqual(2);

    // 3) All skipped (already described)
    nextResponse = () => jsonResponse({ described: 0, skipped: 3, errors: [] });
    await store.describeFigures({ id: 'src-1' });
    expect(toast.toasts().at(-1)).toMatchObject({
      kind: 'info',
      message: 'Figure images are already described',
    });

    // 4) None available
    nextResponse = () => jsonResponse({ described: 0, skipped: 0, errors: [] });
    await store.describeFigures({ id: 'src-1' });
    expect(toast.toasts().at(-1)).toMatchObject({
      kind: 'info',
      message: 'No cropped figure images available to describe',
    });

    // 5) HTTP 503 error
    const beforeRefresh = refreshCalls;
    nextResponse = () => jsonResponse({ detail: 'No LLM configured' }, 503);
    await store.describeFigures({ id: 'src-1' }, 'fig-1', true);
    expect(toast.toasts().at(-1)).toMatchObject({
      kind: 'error',
      message: 'No LLM configured',
    });
    expect(refreshCalls).toBe(beforeRefresh);
  });

  it('hasFigureEntries requires kind === figure and image_path, markFigImgFailed hides broken images, and non-standard passage labels get dynamic subtabs', () => {
    const { effectScheduler } = createTestEffectScheduler();
    const destroyRef = new FakeDestroyRef();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    globalThis.fetch = vi.fn(async () => jsonResponse([])) as unknown as typeof fetch;

    const paramMap$ = new BehaviorSubject(convertToParamMap({}));
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: of(convertToParamMap({})) } },
        { provide: Router, useValue: { navigate: vi.fn().mockResolvedValue(true) } },
        { provide: ApiService, useFactory: () => new ApiService() },
        { provide: EventsService, useFactory: () => new EventsService() },
        { provide: ToastService, useFactory: () => new ToastService() },
        { provide: CiteModalService, useFactory: () => new CiteModalService() },
        { provide: CheckService, useValue: { open: vi.fn() } },
        {
          provide: WorkspaceStateService,
          useValue: {
            settings: signal({}),
            online: signal(true),
            customClaimTypes: signal([]),
            smallModel: () => '',
            defaultModel: () => '',
            opencodeDefaultModel: () => '',
          },
        },
        PapersStore,
      ],
    });

    const store = injector.get(PapersStore);
    const tab = runInInjectionContext(injector, () => new PaperClaimsTabComponent());
    const sourceSig = signal<Record<string, unknown>>({
      id: 'src-a',
      kind: 'paper',
      paper_questions: [],
      figures: [
        { fig_id: 'tab-1', kind: 'table', label: 'Table 1', image_path: 'figures/tab-1.png' },
        { fig_id: 'fig-no-img', kind: 'figure', label: 'Figure 1' },
      ],
    });
    Object.defineProperty(tab, 'source', { value: sourceSig });

    // Table with image_path and figure without image_path do NOT enable Describe images
    expect(tab.hasFigureEntries()).toBe(false);

    sourceSig.set({
      id: 'src-a',
      kind: 'paper',
      paper_questions: [],
      figures: [
        { fig_id: 'tab-1', kind: 'table', label: 'Table 1' },
        { fig_id: 'fig-1', kind: 'figure', label: 'Figure 1', image_path: 'figures/fig-1.png' },
      ],
    });
    expect(tab.hasFigureEntries()).toBe(true);
    expect(tab.showFigureImage({ fig_id: 'fig-1', image_path: 'figures/fig-1.png' })).toBe(true);
    tab.markFigImgFailed('fig-1');
    expect(tab.showFigureImage({ fig_id: 'fig-1', image_path: 'figures/fig-1.png' })).toBe(false);

    // Switching source resets failedFigImgIds
    sourceSig.set({ id: 'src-b', kind: 'paper', paper_questions: [], figures: [] });
    effectScheduler.flush();
    expect(tab.showFigureImage({ fig_id: 'fig-1', image_path: 'figures/fig-1.png' })).toBe(true);

    // Non-standard passage labels produce dynamic subtabs so All count equals sum of subtabs
    store.sourceQuotes.set([
      { id: 'q-1', label: 'limitation', text: 'Small sample', check_state: 'unchecked' },
      { id: 'q-2', label: 'custom-note/sub', text: 'Extra passage', check_state: 'unchecked' },
    ]);
    const tabs = tab.subtabs();
    const allCount = tabs.find((t) => t.id === 'all')!.count;
    const sumOther = tabs.filter((t) => t.id !== 'all').reduce((s, t) => s + t.count, 0);
    expect(allCount).toBe(sumOther);
    expect(tabs.some((t) => t.id === 'passage:custom-note' && t.count === 1)).toBe(true);
    store.claimsSubtab.set('passage:custom-note');
    expect(tab.isPassageSubtab('passage:custom-note')).toBe(true);
    expect(tab.activePassageQuotes().map((q) => q['id'])).toEqual(['q-2']);
  });

  it('GradingFindingsTabComponent computes live per-category subtab counts', () => {
    const findingsSig = signal<Record<string, unknown>[]>([
      { id: 'f1', category: 'quality' },
      { id: 'f2', category: 'quality' },
      { id: 'f3', category: 'cited_claims' },
      { id: 'f4', category: 'own_results' },
    ]);
    const filterSig = signal('all');
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(new FakeDestroyRef()),
        {
          provide: GradingStore,
          useValue: {
            findings: findingsSig,
            findingFilter: filterSig,
            reviewNoteFocusTick: signal(0),
            commentFormOpen: signal(false),
          },
        },
      ],
    });
    const comp = runInInjectionContext(injector, () => new GradingFindingsTabComponent());
    expect(comp.findingTabs().map((t) => [t.id, t.count, t.empty])).toEqual([
      ['all', 4, false],
      ['quality', 2, false],
      ['cited_claims', 1, false],
      ['materials', 0, true],
      ['own_results', 1, false],
      ['draft_followup', 0, true],
    ]);
    comp.setFindingFilter('quality');
    expect(filterSig()).toBe('quality');
  });
});

describe('Quote-card styling & comment-above-quote order across views', () => {
  it('defines shared .lk-quote-box and .lk-quote-box-btn classes in global styles.css', () => {
    const styles = readUiSource('../../styles.css');
    expect(styles).toContain('.lk-quote-box {');
    expect(styles).toContain('background: var(--surface-2);');
    expect(styles).toContain('.lk-quote-box-btn {');
    expect(styles).toContain('.lk-quote-box-btn:hover:not(:disabled)');
  });

  it('AnnotationsOverviewComponent places comments and + Add comment above quotes, with lk-quote-box on quotes only', () => {
    const src = readUiSource('../shared/annotations-overview.component.ts');
    const commentIdx = src.indexOf('class="ann-comment-box"');
    const commentQuoteIdx = src.indexOf('class="ann-quote-btn lk-quote-box lk-quote-box-btn"', commentIdx);
    expect(commentIdx).toBeGreaterThan(-1);
    expect(commentQuoteIdx).toBeGreaterThan(commentIdx);

    const addCommentIdx = src.indexOf('+ Add comment…');
    const noCommentQuoteIdx = src.indexOf('class="ann-quote-btn lk-quote-box lk-quote-box-btn"', addCommentIdx);
    expect(addCommentIdx).toBeGreaterThan(-1);
    expect(noCommentQuoteIdx).toBeGreaterThan(addCommentIdx);

    // Comment box uses transparent normal background (not --surface-2)
    expect(src).toMatch(/\.ann-comment-box\s*\{[^}]*background:\s*transparent;/);
    expect(src).not.toMatch(/class="ann-comment-box[^"]*lk-quote-box/);
  });

  it('HighlightsPaneComponent places note form/trigger above quote and styles quote with lk-quote-box', () => {
    const src = readUiSource('../features/synth/highlights-pane.component.ts');
    const noteTriggerIdx = src.indexOf('class="hl-note-trigger"');
    const quoteIdx = src.indexOf('class="hl-quote lk-quote-box"');
    expect(noteTriggerIdx).toBeGreaterThan(-1);
    expect(quoteIdx).toBeGreaterThan(noteTriggerIdx);
    expect(src).toMatch(/\.hl-note-trigger\s*\{[^}]*background:\s*transparent;/);
    expect(src).not.toMatch(/class="hl-note-trigger[^"]*lk-quote-box/);
  });

  it('Citations, Codes, Code Inspector, CiteModal, and ClaimInspector keep user/AI text above quotes on surface-2', () => {
    const citSrc = readUiSource('../features/grading/grading-citations-tab.component.ts');
    expect(citSrc.indexOf("o['finding_comment']")).toBeLessThan(citSrc.indexOf('lk-quote-box lk-quote-box-btn quote-snippet'));

    const paperCodesSrc = readUiSource('../features/papers/paper-codes-tab.component.ts');
    expect(paperCodesSrc.indexOf("ca['note']")).toBeLessThan(paperCodesSrc.indexOf('class="ann-quote lk-quote-box"'));

    const codeInspSrc = readUiSource('../features/coding/code-inspector-pane.component.ts');
    expect(codeInspSrc.indexOf("a['note']")).toBeLessThan(codeInspSrc.indexOf('class="pass-quote lk-quote-box"'));
    expect(codeInspSrc.indexOf("a['check_note']")).toBeLessThan(codeInspSrc.indexOf('class="pass-quote lk-quote-box"'));

    const citeModalSrc = readUiSource('../shared/cite-modal.component.ts');
    expect(citeModalSrc.indexOf("q['note']")).toBeLessThan(citeModalSrc.indexOf('class="quote-card lk-quote-box"'));

    const claimDrawerSrc = readUiSource('../features/knowledge/claim-inspector-drawer.component.ts');
    expect(claimDrawerSrc).toMatch(/\.quote-card\s*\{[^}]*background:\s*var\(--surface-2\);/);
  });

  it('AnnotationNotePopoverComponent, GradingFindingsTabComponent, ReviewCellInspectorComponent, and PaperClaimsTabComponent align text-above-quote and surface-2 semantics', () => {
    const annPopSrc = readUiSource('../shared/annotation-note-popover.component.ts');
    const annTaIdx = annPopSrc.indexOf('<textarea');
    const annQuoteIdx = annPopSrc.indexOf('class="lk-quote-box ann-pop-quote"');
    expect(annTaIdx).toBeGreaterThan(-1);
    expect(annQuoteIdx).toBeGreaterThan(annTaIdx);

    const gradingFormSrc = readUiSource('../features/grading/grading-findings-tab.component.ts');
    const revTaIdx = gradingFormSrc.indexOf('#reviewNoteTextarea');
    const revQuoteIdx = gradingFormSrc.indexOf('store.newCommentQuote');
    expect(revTaIdx).toBeGreaterThan(-1);
    expect(revQuoteIdx).toBeGreaterThan(revTaIdx);

    const revInspSrc = readUiSource('../features/reviews/review-cell-inspector.component.ts');
    expect(revInspSrc).toContain('class="lk-quote-box quote-snippet"');
    expect(revInspSrc).not.toMatch(/\.quote-snippet\s*\{[^}]*background:\s*var\(--surface\);/);

    const claimsTabSrc = readUiSource('../features/papers/paper-claims-tab.component.ts');
    expect(claimsTabSrc).toMatch(/\.fig-ai-desc\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--stale-bg\) 45%, var\(--surface\)\);/);
    expect(claimsTabSrc).toContain("fig['kind'] === 'figure' && fig['image_path']");
    expect(claimsTabSrc).toContain('(error)="markFigImgFailed(');
  });

  it('SettingsDrawerComponent exposes optional Image description LLM override with Primary LLM fallback and describe_figures_on_upload checkbox', () => {
    const src = readUiSource('../shared/settings-drawer.component.ts');
    expect(src).toContain("cfg['vision_model']");
    expect(src).toContain('Image description LLM');
    const visionIdx = src.indexOf("cfg['vision_model']");
    const visionSnippet = src.slice(visionIdx, visionIdx + 300);
    expect(visionSnippet).toContain('placeholder="Use Primary LLM"');
    expect(src).toContain("savePatch({ vision_model: $event })");
    expect(src).toContain("cfg['describe_figures_on_upload']");
    expect(src).toContain('Describe PDF figure images automatically on upload');
  });
});

describe('SourceTextView table/figure boundaries & VLM descriptions', () => {
  const origEventSource = (globalThis as Record<string, unknown>)['EventSource'];

  afterEach(() => {
    (globalThis as Record<string, unknown>)['EventSource'] = origEventSource;
    restoreRequest();
  });

  it('parses Table/Figure start & end boundaries, strips hidden litkit markers, and attaches VLM descriptions', () => {
    const md = [
      '<!-- page 1 -->',
      'Intro paragraph before table.',
      '[Table 1 — start]',
      '| Method | Score |',
      '| Ours | 94.2 |',
      '[Table 1 — end]',
      '<!-- page 2 -->',
      '<!-- litkit:fig-imageabcd1234 -->',
      '[Image 1 — start]',
      '[Image 1 — end]',
      '[Figure 2 — start]',
      'Figure 2. Architecture overview showing encoder and decoder.',
      '[Figure 2 — end]',
      'Closing paragraph.',
    ].join('\n');

    const rows = parseSourceTextLines({
      orig: '',
      md,
      blocks: [],
      figures: [
        {
          fig_id: 'fig-imageabcd1234',
          kind: 'figure',
          label: 'Image 1',
          page: 2,
          ai_description: 'Scatter plot of latency vs throughput.',
        },
        {
          fig_id: 'fig-2',
          kind: 'figure',
          label: 'Figure 2',
          page: 2,
          caption: 'Architecture overview showing encoder and decoder.',
          ai_description: 'Block diagram with 6 encoder layers and 6 decoder layers.',
        },
      ],
    });

    // Hidden <!-- litkit:... --> marker must be stripped cleanly
    expect(rows.some((r) => r.text.includes('litkit:fig-image'))).toBe(false);

    // Table boundary rows
    const tabStart = rows.find((r) => r.text === '[Table 1 — start]')!;
    const tabInner = rows.find((r) => r.text === '| Ours | 94.2 |')!;
    const tabEnd = rows.find((r) => r.text === '[Table 1 — end]')!;
    expect(tabStart).toMatchObject({ blockKind: 'table', blockEdge: 'start', blockLabel: 'Table 1' });
    expect(tabInner).toMatchObject({ blockKind: 'table', blockEdge: null, blockLabel: 'Table 1' });
    expect(tabEnd).toMatchObject({ blockKind: 'table', blockEdge: 'end', blockLabel: 'Table 1' });

    // Uncaptioned image matched via stripped <!-- litkit:fig-image... --> comment
    const imgStart = rows.find((r) => r.text === '[Image 1 — start]')!;
    const imgEnd = rows.find((r) => r.text === '[Image 1 — end]')!;
    expect(imgStart).toMatchObject({ blockKind: 'figure', blockEdge: 'start', figureId: 'fig-imageabcd1234' });
    expect(imgEnd).toMatchObject({
      blockKind: 'figure',
      blockEdge: 'end',
      figureId: 'fig-imageabcd1234',
      aiDescription: 'Scatter plot of latency vs throughput.',
    });

    // Captioned figure matched via label/caption
    const figStart = rows.find((r) => r.text === '[Figure 2 — start]')!;
    const figInner = rows.find((r) => r.text.startsWith('Figure 2. Architecture'))!;
    const figEnd = rows.find((r) => r.text === '[Figure 2 — end]')!;
    expect(figStart).toMatchObject({ blockKind: 'figure', blockEdge: 'start', figureId: 'fig-2' });
    expect(figInner).toMatchObject({ blockKind: 'figure', blockEdge: null, figureId: 'fig-2' });
    expect(figEnd).toMatchObject({
      blockKind: 'figure',
      blockEdge: 'end',
      figureId: 'fig-2',
      aiDescription: 'Block diagram with 6 encoder layers and 6 decoder layers.',
    });

    // Regular text outside frames has null blockKind
    expect(rows.find((r) => r.text === 'Closing paragraph.')?.blockKind).toBeNull();
  });

  it('ignores unpaired/literal hyphen markers and resets unpaired float delimiters across page boundaries', () => {
    const md = [
      '<!-- page 1 -->',
      '[Table 1 - start]',
      'Literal hyphen table line',
      '[Table 1 - end]',
      '[Phase 1 - end]',
      '[Table 2 — start]',
      'Unpaired start on page 1',
      '<!-- page 2 -->',
      '[Table 2 — end]',
      '[Figure 1 — start]',
      'Figure 1 caption.',
      '[Figure 2 — end]',
      '[Figure 1 — end]',
      '[Extended Data Figure 3 — start]',
      'Extended caption.',
      '[Extended Data Figure 3 — end]',
    ].join('\n');

    const rows = parseSourceTextLines({
      orig: '',
      md,
      blocks: [],
      figures: [
        { fig_id: 'fig-1', kind: 'figure', label: 'Figure 1', page: 2, ai_description: 'Desc 1.' },
      ],
    });

    // ASCII hyphen markers & unrelated end markers stay plain lines
    expect(rows.find((r) => r.text === '[Table 1 - start]')?.blockKind).toBeNull();
    expect(rows.find((r) => r.text === 'Literal hyphen table line')?.blockKind).toBeNull();
    expect(rows.find((r) => r.text === '[Table 1 - end]')?.blockKind).toBeNull();
    expect(rows.find((r) => r.text === '[Phase 1 - end]')?.blockKind).toBeNull();

    // Unpaired [Table 2 — start] on page 1 does NOT pair with [Table 2 — end] on page 2
    expect(rows.find((r) => r.text === '[Table 2 — start]')?.blockKind).toBeNull();
    expect(rows.find((r) => r.text === 'Unpaired start on page 1')?.blockKind).toBeNull();
    expect(rows.find((r) => r.text === '[Table 2 — end]')?.blockKind).toBeNull();

    // Mismatched [Figure 2 — end] inside [Figure 1 — start] does NOT close Figure 1 early
    expect(rows.find((r) => r.text === '[Figure 1 — start]')).toMatchObject({ blockKind: 'figure', blockEdge: 'start' });
    expect(rows.find((r) => r.text === '[Figure 2 — end]')).toMatchObject({ blockKind: 'figure', blockEdge: null });
    expect(rows.find((r) => r.text === '[Figure 1 — end]')).toMatchObject({
      blockKind: 'figure',
      blockEdge: 'end',
      aiDescription: 'Desc 1.',
    });

    // Extended Data Figure paired on same page works
    expect(rows.find((r) => r.text === '[Extended Data Figure 3 — start]')).toMatchObject({
      blockKind: 'figure',
      blockEdge: 'start',
      blockLabel: 'Extended Data Figure 3',
    });
    expect(rows.find((r) => r.text === '[Extended Data Figure 3 — end]')).toMatchObject({
      blockKind: 'figure',
      blockEdge: 'end',
      blockLabel: 'Extended Data Figure 3',
    });
  });

  it('SourceViewerComponent.onTextMouseUp strips .fig-vlm-block and chrome when selections cross boundaries', () => {
    const { effectScheduler } = createTestEffectScheduler();
    const destroyRef = new FakeDestroyRef();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    const origWindow = (globalThis as Record<string, unknown>)['window'];
    const origHTMLElement = (globalThis as Record<string, unknown>)['HTMLElement'];

    class FakeEl {
      classes: Set<string>;
      dataset: Record<string, string>;
      children: FakeEl[] = [];
      parentElement: FakeEl | null = null;
      private _text: string;

      constructor(classes: string[], text = '', dataset: Record<string, string> = {}) {
        this.classes = new Set(classes);
        this._text = text;
        this.dataset = dataset;
      }

      append(child: FakeEl): FakeEl {
        child.parentElement = this;
        this.children.push(child);
        return child;
      }

      remove(): void {
        if (!this.parentElement) return;
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
      }

      get textContent(): string {
        return this.children.length > 0 ? this.children.map((c) => c.textContent).join('') : this._text;
      }

      matches(sel: string): boolean {
        return sel.split(',').some((part) => {
          const s = part.trim();
          const lineDataMatch = s.match(/^\.text-line\[data-line\]$/);
          if (lineDataMatch) return this.classes.has('text-line') && Boolean(this.dataset['line']);
          if (s.startsWith('.')) return this.classes.has(s.slice(1));
          return false;
        });
      }

      closest(sel: string): FakeEl | null {
        let cur: FakeEl | null = this;
        while (cur) {
          if (cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }

      querySelectorAll(sel: string): FakeEl[] {
        const res: FakeEl[] = [];
        const walk = (node: FakeEl) => {
          for (const child of node.children) {
            if (child.matches(sel)) res.push(child);
            walk(child);
          }
        };
        walk(this);
        return res;
      }
    }

    try {
      (globalThis as Record<string, unknown>)['HTMLElement'] = FakeEl;
      const injector = Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef, { effectScheduler }),
          { provide: EventsService, useFactory: () => new EventsService() },
          { provide: ApiService, useFactory: () => new ApiService() },
          { provide: ToastService, useFactory: () => new ToastService() },
          { provide: GlobalSearchService, useFactory: () => ({ docEmbeddings: () => false }) },
          { provide: WorkspaceStateService, useFactory: () => ({ settings: () => ({}) }) },
        ],
      });

      const viewer = runInInjectionContext(injector, () => new SourceViewerComponent());
      const container = { contains: () => true };
      Object.defineProperty(viewer, 'textScrollContainer', { value: () => ({ nativeElement: container }) });
      Object.defineProperty(viewer, 'source', { value: signal<Record<string, unknown>>({ id: 'src-1', pages: 2 }) });

      // Case 1: Selection crosses .text-line -> .fig-vlm-block -> .text-page-sep -> .text-line
      const line1 = new FakeEl(['text-line'], '', { line: '10', page: '1' });
      const body1 = line1.append(new FakeEl(['line-body'], 'Real caption text.'));
      const vlm = new FakeEl(['fig-vlm-block']);
      const vlmText = vlm.append(new FakeEl(['fig-vlm-text'], 'AI lead description'));
      const line2 = new FakeEl(['text-line'], '', { line: '11', page: '2' });
      const body2 = line2.append(new FakeEl(['line-body'], 'Next real line.'));

      const makeFrag = () => {
        const root = new FakeEl(['root']);
        const fLine1 = root.append(new FakeEl(['text-line']));
        fLine1.append(new FakeEl(['line-no'], '10'));
        fLine1.append(new FakeEl(['line-speaker'], 'Alice'));
        fLine1.append(new FakeEl(['line-body'], 'Real caption text.'));
        fLine1.append(new FakeEl(['line-codes'], 'CodeA'));
        const fVlm = root.append(new FakeEl(['fig-vlm-block']));
        fVlm.append(new FakeEl(['fig-vlm-badge'], 'AI image description'));
        fVlm.append(new FakeEl(['fig-vlm-text'], 'AI lead description'));
        root.append(new FakeEl(['text-page-sep'], 'Page 2'));
        const fLine2 = root.append(new FakeEl(['text-line']));
        fLine2.append(new FakeEl(['line-no'], '11'));
        fLine2.append(new FakeEl(['line-body'], 'Next real line.'));
        return root;
      };

      (globalThis as Record<string, unknown>)['window'] = {
        getSelection: () => ({
          isCollapsed: false,
          rangeCount: 1,
          removeAllRanges: () => {},
          getRangeAt: () => ({
            commonAncestorContainer: container,
            startContainer: body1,
            endContainer: body2,
            endOffset: 5,
            cloneContents: makeFrag,
          }),
        }),
      };

      viewer.onTextMouseUp();
      expect(viewer.selectionReady()).toBe(true);
      expect(viewer.selectionText()).toBe('Real caption text.\nNext real line.');
      expect(viewer.selectionText()).not.toContain('AI lead description');
      expect(viewer.selectionText()).not.toContain('Page 2');
      expect(viewer.selectionText()).not.toContain('CodeA');
      expect(viewer.selectionText()).not.toContain('Alice');

      // Case 2: Selection ends inside .fig-vlm-block with no .line-body in fragment -> bails out cleanly
      (globalThis as Record<string, unknown>)['window'] = {
        getSelection: () => ({
          isCollapsed: false,
          rangeCount: 1,
          removeAllRanges: () => {},
          getRangeAt: () => ({
            commonAncestorContainer: container,
            startContainer: vlmText,
            endContainer: line2,
            endOffset: 0,
            cloneContents: () => {
              const root = new FakeEl(['root']);
              root.append(new FakeEl(['fig-vlm-block'], 'AI lead description'));
              root.append(new FakeEl(['line-no'], '11'));
              return root;
            },
          }),
        }),
      };

      viewer.onTextMouseUp();
      expect(viewer.selectionReady()).toBe(false);
      expect(viewer.selectionText()).toBe('');
    } finally {
      (globalThis as Record<string, unknown>)['window'] = origWindow;
      (globalThis as Record<string, unknown>)['HTMLElement'] = origHTMLElement;
    }
  });

  it('SourceViewerComponent displayLines wires source figures into parseSourceTextLines and SourceTextView renders non-selectable VLM block', () => {
    const { effectScheduler } = createTestEffectScheduler();
    const destroyRef = new FakeDestroyRef();
    installRelativeRequest();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        { provide: EventsService, useFactory: () => new EventsService() },
        { provide: ApiService, useFactory: () => new ApiService() },
        { provide: ToastService, useFactory: () => new ToastService() },
        { provide: GlobalSearchService, useFactory: () => ({ docEmbeddings: () => false }) },
        { provide: WorkspaceStateService, useFactory: () => ({ settings: () => ({}) }) },
      ],
    });

    const viewer = runInInjectionContext(injector, () => new SourceViewerComponent());
    Object.defineProperty(viewer, 'source', {
      value: signal<Record<string, unknown>>({
        id: 'src-1',
        pages: 2,
        figures: [{ fig_id: 'fig-1', kind: 'figure', label: 'Figure 1', page: 1, ai_description: 'Bar chart of accuracy.' }],
      }),
    });
    viewer.rawText.set('<!-- page 1 -->\n[Figure 1 — start]\nFigure 1. Accuracy.\n[Figure 1 — end]');

    const rows = viewer.displayLines();
    const endRow = rows.find((r) => r.blockEdge === 'end');
    expect(endRow?.aiDescription).toBe('Bar chart of accuracy.');

    // Verify SourceTextViewComponent renders .fig-vlm-block with user-select: none outside .line-body
    const tvSrc = readUiSource('../shared/source-text-view.component.ts');
    expect(tvSrc).toContain('class="fig-vlm-block"');
    expect(tvSrc).toContain('AI image description · lead only (not quotable)');
    expect(tvSrc).toMatch(/\.fig-vlm-block\s*\{[^}]*user-select:\s*none;/);
  });
});

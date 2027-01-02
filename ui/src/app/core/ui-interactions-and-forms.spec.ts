import '@angular/compiler';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DestroyRef, Injector, runInInjectionContext, signal } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodingComponent } from '../features/coding/coding.component';
import { CodebookTreePaneComponent } from '../features/coding/codebook-tree-pane.component';
import { FileDropDirective } from '../shared/file-drop.directive';
import { GlobalSearchModalComponent } from '../shared/global-search-modal.component';
import { SettingsSearchComponent } from '../shared/settings-search.component';
import { SourceViewerComponent } from '../shared/source-viewer.component';
import { VizViewComponent } from '../shared/viz-view.component';
import { ApiService } from './api.service';
import { CiteModalService } from './cite-modal.service';
import { ClaimSubmissionService } from './claim-submission.service';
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
import { ThemeService } from './theme.service';
import { ToastService } from './toast.service';
import { WorkspaceStateService } from './workspace-state.service';

describe('UI interactions, shortcuts, styles, and form submission', () => {
  let destroyRef: FakeDestroyRef;
  let origFetch: typeof fetch;
  let origDoc: Document | undefined;

  beforeEach(() => {
    destroyRef = new FakeDestroyRef();
    origFetch = globalThis.fetch;
    origDoc = globalThis.document;
    installRelativeRequest();
  });

  afterEach(() => {
    destroyRef.destroy();
    globalThis.fetch = origFetch;
    if (origDoc === undefined) {
      delete (globalThis as Record<string, unknown>)['document'];
    } else {
      (globalThis as Record<string, unknown>)['document'] = origDoc;
    }
    restoreRequest();
  });

  it('FileDropDirective allows native text drops, prevents browser navigation when disabled, and supports reset()', () => {
    const injector = Injector.create({ providers: baseAngularProviders(destroyRef) });
    const dir = runInInjectionContext(injector, () => new FileDropDirective());
    const disabledSig = signal(false);
    Object.defineProperty(dir, 'disabled', { value: disabledSig });

    const dropped: File[][] = [];
    const dragStates: boolean[] = [];
    dir.filesDropped.subscribe((files) => dropped.push(files));
    dir.dragOverChange.subscribe((v) => dragStates.push(v));

    // 1. Text drag/drop does NOT call preventDefault
    const textPrevent = vi.fn();
    dir.onDrop({
      dataTransfer: { types: ['text/plain'], files: [] },
      preventDefault: textPrevent,
    } as unknown as DragEvent);
    expect(textPrevent).not.toHaveBeenCalled();
    expect(dropped).toEqual([]);

    // 2. File dragenter sets dragOver; reset() clears it and emits false
    const enterPrevent = vi.fn();
    dir.onDragEnter({
      dataTransfer: { types: ['Files'] },
      preventDefault: enterPrevent,
    } as unknown as DragEvent);
    expect(enterPrevent).toHaveBeenCalledTimes(1);
    expect(dir.dragOver()).toBe(true);
    expect(dragStates).toEqual([true]);

    dir.reset();
    expect(dir.dragOver()).toBe(false);
    expect(dragStates).toEqual([true, false]);
    dir.reset();
    expect(dragStates).toEqual([true, false]);

    // 3. Disabled state still calls preventDefault & sets dropEffect='none' without emitting filesDropped
    disabledSig.set(true);
    const overDt = { types: ['Files'], dropEffect: 'copy' };
    const overPrevent = vi.fn();
    dir.onDragOver({ dataTransfer: overDt, preventDefault: overPrevent } as unknown as DragEvent);
    expect(overPrevent).toHaveBeenCalledTimes(1);
    expect(overDt.dropEffect).toBe('none');

    const fakeFile = { name: 'paper.pdf' } as File;
    const dropPrevent = vi.fn();
    dir.onDrop({
      dataTransfer: { types: ['Files'], files: [fakeFile] },
      preventDefault: dropPrevent,
    } as unknown as DragEvent);
    expect(dropPrevent).toHaveBeenCalledTimes(1);
    expect(dir.dragOver()).toBe(false);
    expect(dropped).toEqual([]);

    // Template check: dossiers-list wires #pageDrop="lkFileDrop" and calls pageDrop.reset()
    const dossiersSrc = readFileSync(
      fileURLToPath(new URL('../features/grading/dossiers-list.component.ts', import.meta.url)),
      'utf-8',
    );
    expect(dossiersSrc).toContain('#pageDrop="lkFileDrop"');
    expect(dossiersSrc).toContain('pageDrop.reset(); store.onNewDossierCardDrop($event)');
  });

  it('SourceViewerComponent and VizViewComponent suppress global shortcuts when a chat popover [role="dialog"] is open', () => {
    let chatPopoverOpen = true;
    (globalThis as Record<string, unknown>)['document'] = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      querySelector: vi.fn((sel: string) => {
        if (chatPopoverOpen && sel.includes('[role="dialog"]')) return { role: 'dialog' };
        return null;
      }),
    };
    globalThis.fetch = vi.fn(async () => jsonResponse({})) as unknown as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        ToastService,
        EventsService,
        CiteModalService,
        GlobalSearchService,
        WorkspaceStateService,
        ThemeService,
      ],
    });

    // SourceViewerComponent
    const viewer = runInInjectionContext(injector, () => new SourceViewerComponent());
    Object.defineProperty(viewer, 'source', { value: signal({ id: 's1', pages: 2 }) });
    viewer.annotations.set([{ id: 'ann-1', text: 'Quote', note: '' }]);
    viewer.activeNoteAnnId.set('ann-1');

    const ctrlFPrevent = vi.fn();
    viewer.onKeydown({
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      key: 'f',
      defaultPrevented: false,
      preventDefault: ctrlFPrevent,
    } as unknown as KeyboardEvent);
    expect(ctrlFPrevent).not.toHaveBeenCalled();
    expect(viewer.searchOpen()).toBe(false);

    // When only .ann-note-popover is open (querySelector for :not(.ann-note-popover) returns null), Escape closes it
    chatPopoverOpen = false;
    const escPrevent = vi.fn();
    viewer.onKeydown({
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      key: 'Escape',
      defaultPrevented: false,
      preventDefault: escPrevent,
    } as unknown as KeyboardEvent);
    expect(escPrevent).toHaveBeenCalledTimes(1);
    expect(viewer.activeNoteAnnId()).toBe('');

    // VizViewComponent suppresses Escape when chat popover is open
    const viz = runInInjectionContext(injector, () => new VizViewComponent());
    const vizAny = viz as unknown as { selected: { set: (v: unknown) => void; (): unknown }; onEscape: () => void };
    vizAny.selected.set({ id: 'n1', label: 'Node 1', kind: 'node', items: [] });
    chatPopoverOpen = true;
    vizAny.onEscape();
    expect(vizAny.selected()).not.toBeNull();

    chatPopoverOpen = false;
    vizAny.onEscape();
    expect(vizAny.selected()).toBeNull();
  });

  it('styles.css preserves dark FOUC media query, .nowrap text/row rules, .modal-foot.between, and .tiny-pill after .pill', () => {
    const css = readFileSync(fileURLToPath(new URL('../../styles.css', import.meta.url)), 'utf-8');
    expect(css).toContain('@media (prefers-color-scheme: dark)');
    expect(css).toContain(':root:not([data-theme="light"])');
    expect(css).toContain('.nowrap { white-space: nowrap; }');
    expect(css).toContain('.row.nowrap { flex-wrap: nowrap; }');
    expect(css).toContain('.modal-foot.between');

    const pillIdx = css.indexOf('.pill {');
    const tinyPillIdx = css.indexOf('.pill.tiny-pill');
    expect(pillIdx).toBeGreaterThan(-1);
    expect(tinyPillIdx).toBeGreaterThan(pillIdx);
    const tinyRuleBlock = css.slice(tinyPillIdx, css.indexOf('}', tinyPillIdx) + 1);
    expect(tinyRuleBlock).toContain('font-size: 0.72rem');
    expect(tinyRuleBlock).toContain('min-height: 22px');
    expect(tinyRuleBlock).not.toContain('border-radius');
  });

  it('SettingsSearchComponent emits null in finally on preset, slider commit, and reset even when updateSettings fails', async () => {
    const updateSettings = vi.fn().mockResolvedValue(false);
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: WorkspaceStateService, useValue: { updateSettings, settings: () => ({ search_semantic_weight: 0.5 }) } },
      ],
    });
    const comp = runInInjectionContext(injector, () => new SettingsSearchComponent());
    const emitted: Array<number | null> = [];
    comp.semanticWeightChange.subscribe((v) => emitted.push(v));

    await comp.setSemanticPreset(1);
    expect(emitted).toEqual([1, null]);

    emitted.length = 0;
    await comp.onSemanticSliderCommit({ target: { value: '0.25' } } as unknown as Event);
    expect(emitted).toEqual([0.25, null]);

    emitted.length = 0;
    await comp.resetSearchDefaults();
    expect(emitted).toEqual([0.5, null]);
  });

  it('GlobalSearchModalComponent blocks Cmd/Ctrl+Shift+F while SafeMermaid fullscreen (.mmd-fullscreen) is open', () => {
    const mmdSrc = readFileSync(fileURLToPath(new URL('../shared/safe-mermaid.component.ts', import.meta.url)), 'utf-8');
    expect(mmdSrc).toContain('class="mmd-backdrop mmd-fullscreen"');

    const searchSvc = new GlobalSearchService();
    (globalThis as Record<string, unknown>)['document'] = {
      querySelector: vi.fn((sel: string) => (sel === '.mmd-fullscreen' ? { className: 'mmd-fullscreen' } : null)),
    };
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: GlobalSearchService, useValue: searchSvc },
        { provide: ApiService, useValue: { client: { GET: vi.fn() } } },
        { provide: WorkspaceStateService, useValue: { settings: () => null, settingsOpen: () => false, closeSettings: vi.fn(), openSettings: vi.fn() } },
        { provide: CiteModalService, useValue: { openItem: vi.fn(), openSource: vi.fn(), openTarget: vi.fn() } },
        { provide: EventsService, useValue: { revision: () => 0, tablesSince: () => [] } },
        { provide: ToastService, useValue: { show: vi.fn() } },
        { provide: Router, useValue: { navigate: vi.fn() } },
      ],
    });
    const modal = runInInjectionContext(injector, () => new GlobalSearchModalComponent());
    const preventDefault = vi.fn();
    modal.onGlobalKeydown({
      ctrlKey: true,
      metaKey: false,
      shiftKey: true,
      altKey: false,
      key: 'F',
      isComposing: false,
      keyCode: 70,
      preventDefault,
    } as unknown as KeyboardEvent);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(searchSvc.isOpen()).toBe(false);
  });

  it('Coding Tier-1 root form preserves typed draft on POST failure and clears on POST success or external close', async () => {
    const { effectScheduler } = createTestEffectScheduler();
    let failPost = true;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (req.method === 'POST' && url.endsWith('/nodes')) {
        if (failPost) return jsonResponse({ detail: 'Duplicate name' }, 409);
        return jsonResponse({ id: 'c-new', name: 'Themes' }, 201);
      }
      if (url.endsWith('/api/codebooks/cb-1')) {
        return jsonResponse({ id: 'cb-1', slug: 'cb-1', title: 'CB', nodes: [], assignments: [] });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    const paramMap$ = new BehaviorSubject(convertToParamMap({ slug: 'cb-1' }));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        ApiService,
        ToastService,
        EventsService,
        CiteModalService,
        WorkspaceStateService,
        { provide: Router, useValue: { navigate: vi.fn().mockResolvedValue(true) } },
        { provide: ActivatedRoute, useValue: { paramMap: paramMap$.asObservable(), queryParamMap: queryParamMap$.asObservable() } },
      ],
    });

    const comp = runInInjectionContext(injector, () => new CodingComponent());
    const pane = runInInjectionContext(injector, () => new CodebookTreePaneComponent());
    comp.activeCodebook.set({ id: 'cb-1', slug: 'cb-1', title: 'CB', nodes: [], assignments: [] });

    // Open root form, type draft via CodebookTreePaneComponent inputs/outputs
    comp.openAddNode(null);
    comp.addNodeName = 'Themes';
    comp.addNodeDef = 'Overarching themes';
    Object.defineProperty(pane, 'rootName', { value: signal(comp.addNodeName) });
    Object.defineProperty(pane, 'rootDef', { value: signal(comp.addNodeDef) });

    // Submit while POST fails -> draft is preserved
    let emittedPayload: { name: string; definition: string } | null = null;
    pane.addRootNode.subscribe((p) => { emittedPayload = p; });
    pane.submitRoot();
    expect(emittedPayload).toEqual({ name: 'Themes', definition: 'Overarching themes' });
    await comp.submitAddNode('cb-1', null);
    expect(comp.addingUnderParent()).toBe('__ROOT__');
    expect(comp.addNodeName).toBe('Themes');
    expect(comp.addNodeDef).toBe('Overarching themes');

    // Submit when POST succeeds -> draft cleared and form closed
    failPost = false;
    await comp.submitAddNode('cb-1', null);
    expect(comp.addingUnderParent()).toBeNull();
    expect(comp.addNodeName).toBe('');
    expect(comp.addNodeDef).toBe('');

    // External close (selecting a node) clears draft
    comp.openAddNode(null);
    comp.addNodeName = 'Stale draft';
    comp.selectNode('c-other');
    expect(comp.addingUnderParent()).toBeNull();
    expect(comp.addNodeName).toBe('');
  });

  it('ClaimSubmissionService and WorkspaceStateService preserve specific error fallback strings', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method === 'POST' && new URL(req.url).pathname === '/api/quotes') {
        return new Response('{}', { status: 400, headers: { 'content-type': 'application/json' } });
      }
      if (req.method === 'PATCH' && new URL(req.url).pathname === '/api/settings') {
        return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        ToastService,
        EventsService,
        ClaimSubmissionService,
        WorkspaceStateService,
      ],
    });
    const claimSvc = injector.get(ClaimSubmissionService);
    const ws = injector.get(WorkspaceStateService);

    const critiqueRes = await claimSvc.submitGroundedEntry({
      sourceId: 's1',
      kind: 'critique',
      statement: 'Weak baseline',
      text: 'Non-verbatim excerpt',
      page: 1,
    });
    expect(critiqueRes.ok).toBe(false);
    expect(critiqueRes.error).toBe('Could not save critique (passage must match source verbatim)');

    await expect(ws.addCustomClaimType('Limitation', 'Study limitation')).rejects.toThrow(
      'Failed to add custom claim type',
    );
  });

  it('ClaimSubmissionService.createVerifiedQuote defaults locator_type to page when page and lines are omitted, and line when lines are provided without page', async () => {
    const postedBodies: Record<string, unknown>[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method === 'POST' && new URL(req.url).pathname === '/api/quotes') {
        const body = (await req.clone().json()) as Record<string, unknown>;
        postedBodies.push(body);
        return jsonResponse({ id: `qt-${postedBodies.length}`, ...body });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        ToastService,
        ClaimSubmissionService,
      ],
    });
    const claimSvc = injector.get(ClaimSubmissionService);

    // Omitting locator_type, page, and lines defaults to 'page'
    const pdfRes = await claimSvc.createVerifiedQuote({
      source_id: 's-pdf',
      text: 'Exact passage from PDF without explicit page',
    });
    expect(pdfRes.ok).toBe(true);
    expect(postedBodies[0]).toMatchObject({
      source_id: 's-pdf',
      locator_type: 'page',
      page: null,
      lines: null,
    });

    // Providing lines without page defaults to 'line'
    const lineRes = await claimSvc.createVerifiedQuote({
      source_id: 's-tr',
      text: 'Exact passage from transcript',
      lines: [12, 14],
    });
    expect(lineRes.ok).toBe(true);
    expect(postedBodies[1]).toMatchObject({
      source_id: 's-tr',
      locator_type: 'line',
      page: null,
      lines: [12, 14],
      locator: 'l. 12–14',
    });

    // Explicit empty lines without page still defaults to 'page'
    const emptyLinesRes = await claimSvc.createVerifiedQuote({
      source_id: 's-pdf-2',
      text: 'Passage with empty lines array',
      lines: [],
    });
    expect(emptyLinesRes.ok).toBe(true);
    expect(postedBodies[2]).toMatchObject({
      source_id: 's-pdf-2',
      locator_type: 'page',
    });

    // Explicit locator_type override is preserved
    const explicitRes = await claimSvc.createVerifiedQuote({
      source_id: 's-tr-2',
      text: 'Explicit line source quote without line numbers',
      locator_type: 'line',
    });
    expect(explicitRes.ok).toBe(true);
    expect(postedBodies[3]).toMatchObject({
      source_id: 's-tr-2',
      locator_type: 'line',
    });
  });
});

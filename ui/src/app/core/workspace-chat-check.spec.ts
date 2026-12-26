import '@angular/compiler';
import {
  DestroyRef,
  Injector,
  runInInjectionContext,
  signal,
  ɵAfterRenderManager,
  ɵChangeDetectionScheduler,
  ɵEffectScheduler,
} from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CheckComponent } from '../features/check/check.component';
import { DeskComponent } from '../features/desk/desk.component';
import { PapersComponent } from '../features/papers/papers.component';
import { AgentPromptsCardComponent } from '../shared/agent-prompts-card.component';
import { ChatPanelComponent, parsePageSelectionInput } from '../shared/chat-panel.component';
import { ChatVizCardComponent, type ChatVizEvent } from '../shared/chat-viz-card.component';
import { EvidenceMapComponent } from '../shared/evidence-map.component';
import { computeExportMenuPosition } from '../shared/export-menu.component';
import { JobsListComponent } from '../shared/jobs-list.component';
import { RecordFigureComponent } from '../shared/record-figure.component';
import { SourceViewerComponent } from '../shared/source-viewer.component';
import { ApiService } from './api.service';
import { ChatScopePatcher, mergeChatMetadata } from './chat-scope';
import { DocChatController } from './doc-chat';
import { GlobalSearchService } from './global-search.service';
import { saveSynthesizedFinding } from './synthesis';
import { PROFILE_FIELD_OPTIONS } from './ui-utils';
import { CheckService } from './check.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { ToastService } from './toast.service';
import { WorkspaceStateService, firstLine, formatJobLabel } from './workspace-state.service';

const OrigRequest = globalThis.Request;

function installRelativeRequest(): void {
  class RelativeRequest extends OrigRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      const resolved =
        typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:8765${input}` : input;
      super(resolved, init);
    }
  }
  (globalThis as Record<string, unknown>)['Request'] = RelativeRequest;
}

function restoreRequest(): void {
  (globalThis as Record<string, unknown>)['Request'] = OrigRequest;
}

class FakeDestroyRef extends DestroyRef {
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

function baseAngularProviders(destroyRef: DestroyRef) {
  return [
    { provide: DestroyRef, useValue: destroyRef },
    { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
    { provide: ɵEffectScheduler, useValue: { add: () => {}, flush: () => {}, remove: () => {} } },
    {
      provide: ɵAfterRenderManager,
      useValue: { impl: { register: () => ({ destroy: () => {} }) }, execute: () => {} },
    },
  ];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Workspace job formatting helpers', () => {
  it('extracts first non-empty line and formats job labels', () => {
    expect(firstLine('\n  Rate limit reached\nsecond line')).toBe('Rate limit reached');
    expect(firstLine('')).toBe('');
    expect(formatJobLabel({ cmd: 'read', args_text: 'smith-2024' })).toBe('/read smith-2024');
    expect(formatJobLabel({ cmd: 'lint', args_text: '' })).toBe('/lint');
  });
});

describe('WorkspaceStateService — jobs, agent polling, model availability, chat streams', () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  const origES = globalThis.EventSource;
  let destroyRef: FakeDestroyRef;

  beforeEach(() => {
    installRelativeRequest();
    vi.useFakeTimers();
    destroyRef = new FakeDestroyRef();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    (globalThis as Record<string, unknown>)['document'] = {
      hidden: false,
      activeElement: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });

  afterEach(() => {
    destroyRef.destroy();
    restoreRequest();
    vi.useRealTimers();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['document'] = origDoc;
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    vi.restoreAllMocks();
  });

  function createWorkspace(fetchImpl: typeof fetch): {
    api: ApiService;
    events: EventsService;
    toast: ToastService;
    ws: WorkspaceStateService;
  } {
    globalThis.fetch = fetchImpl;
    const api = new ApiService();
    const toast = new ToastService();
    const eventsInjector = Injector.create({
      providers: [{ provide: ApiService, useValue: api }],
    });
    const events = runInInjectionContext(eventsInjector, () => new EventsService());
    const wsInjector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: ApiService, useValue: api },
        { provide: EventsService, useValue: events },
        { provide: ToastService, useValue: toast },
      ],
    });
    const ws = runInInjectionContext(wsInjector, () => new WorkspaceStateService());
    return { api, events, toast, ws };
  }

  it('tracks running jobs, emits toasts on failure and completion', async () => {
    let jobsPayload: Record<string, unknown>[] = [
      { id: 'job-1', cmd: 'read', args_text: 'alpha-2024', status: 'running', output_md: '' },
    ];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/jobs')) return jsonResponse(jobsPayload);
      if (url.includes('/api/agent/status')) return jsonResponse({ check: { ok: true, version: '2.5.1' }, models: [] });
      if (url.includes('/api/stances')) return jsonResponse({});
      if (url.includes('/api/workspace/summary')) return jsonResponse({});
      if (url.includes('/api/settings')) return jsonResponse({});
      if (url.includes('/api/embeddings/models')) return jsonResponse({ ok: false, models: [] });
      return jsonResponse({});
    }) as typeof fetch;

    const { ws, toast } = createWorkspace(fetchMock);
    await ws.refreshJobs();
    expect(ws.runningJobCount()).toBe(1);

    // Transition running job to error
    jobsPayload = [
      { id: 'job-1', cmd: 'read', args_text: 'alpha-2024', status: 'error', output_md: 'Rate limit reached\ndetails' },
      { id: 'job-2', cmd: 'verify', args_text: '', status: 'running', output_md: '' },
    ];
    await ws.refreshJobs();
    expect(ws.runningJobCount()).toBe(1);
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('Rate limit reached'))).toBe(true);

    // Transition job-2 to done -> emits success toast
    jobsPayload = [
      { id: 'job-1', cmd: 'read', args_text: 'alpha-2024', status: 'error', output_md: 'Rate limit reached' },
      { id: 'job-2', cmd: 'verify', args_text: '', status: 'done', output_md: 'All good' },
    ];
    await ws.refreshJobs();
    expect(ws.runningJobCount()).toBe(0);
    expect(toast.toasts().some((t) => t.kind === 'success' && t.message.includes('/verify'))).toBe(true);
  });

  it('polls agent status when offline and flags unavailable configured models', async () => {
    let agentOnline = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/agent/status')) {
        return jsonResponse(
          agentOnline
            ? {
                check: { ok: true, version: '2.5.1' },
                models: [{ id: 'anthropic/claude-sonnet', name: 'Claude Sonnet' }],
              }
            : {
                check: { ok: false, error: 'Authentication failed (HTTP 401)' },
                models: [],
              },
        );
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { ws } = createWorkspace(fetchMock);
    await ws.refreshAgent();
    expect(ws.online()).toBe(false);
    expect(ws.agentError()).toBe('Authentication failed (HTTP 401)');
    // When offline, models are unknown -> not flagged unavailable yet
    expect(ws.isModelUnavailable('removed/old-model')).toBe(false);

    agentOnline = true;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ws.online()).toBe(true);
    expect(ws.isModelUnavailable('anthropic/claude-sonnet')).toBe(false);
    expect(ws.isModelUnavailable('removed/old-model')).toBe(true);
    expect(ws.isModelUnavailable('')).toBe(false);
  });

  it('accumulates chat stream deltas per chatId across switches and isolates per-chat drafts', () => {
    const fetchMock = vi.fn(async () => jsonResponse({})) as typeof fetch;
    const { events, ws } = createWorkspace(fetchMock);

    ws.setChatDraft('chat-a', 'Draft for A');
    ws.setChatDraft('chat-b', 'Draft for B');
    expect(ws.getChatDraft('chat-a')).toBe('Draft for A');
    expect(ws.getChatDraft('chat-b')).toBe('Draft for B');

    events.chatEvents$.next({ chat_id: 'chat-a', seq: 1, event: { t: 'delta', part: 'p1', text: 'Hello ' } });
    events.chatEvents$.next({ chat_id: 'chat-a', seq: 2, event: { t: 'delta', part: 'p1', text: 'world!' } });
    events.chatEvents$.next({
      chat_id: 'chat-a',
      seq: 3,
      event: { t: 'tool', part: 't1', tool: 'search', status: 'running', title: 'query' },
    });

    const st = ws.activeChatStream('chat-a');
    expect(st?.running).toBe(true);
    expect(st?.text).toBe('Hello world!');
    expect(st?.tools).toHaveLength(1);
    expect(ws.activeChatStream('chat-b')).toBeNull();

    events.chatEvents$.next({ chat_id: 'chat-a', seq: 4, event: { t: 'done' } });
    expect(ws.activeChatStream('chat-a')).toBeNull();
    expect(ws.lastCompletedChat()?.chatId).toBe('chat-a');
  });
});

describe('ChatPanelComponent — IME guard & draft preservation', () => {
  const origFetch = globalThis.fetch;
  const origES = globalThis.EventSource;
  let destroyRef: FakeDestroyRef;

  beforeEach(() => {
    installRelativeRequest();
    destroyRef = new FakeDestroyRef();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    globalThis.fetch = vi.fn(async () => jsonResponse({})) as typeof fetch;
  });

  afterEach(() => {
    destroyRef.destroy();
    restoreRequest();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    vi.restoreAllMocks();
  });

  function createChatPanel(): {
    panel: ChatPanelComponent;
    ws: WorkspaceStateService;
    events: EventsService;
    toast: ToastService;
  } {
    const api = new ApiService();
    const toast = new ToastService();
    const citeModal = new CiteModalService();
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
    const panelInjector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: ApiService, useValue: api },
        { provide: CiteModalService, useValue: citeModal },
        { provide: EventsService, useValue: events },
        { provide: WorkspaceStateService, useValue: ws },
        { provide: ToastService, useValue: toast },
      ],
    });
    const panel = runInInjectionContext(panelInjector, () => new ChatPanelComponent());
    return { panel, ws, events, toast };
  }

  it('ignores Enter while IME composition is active (isComposing or keyCode 229)', () => {
    const { panel } = createChatPanel();
    const sendSpy = vi.fn();
    panel.send.subscribe(sendSpy);
    panel.draft.set('日本語');

    // Simulate IME composition via isComposing
    panel.onKeydown({
      key: 'Enter',
      shiftKey: false,
      isComposing: true,
      keyCode: 13,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(panel.draft()).toBe('日本語');

    // Simulate legacy IME keyCode 229
    panel.onKeydown({
      key: 'Enter',
      shiftKey: false,
      isComposing: false,
      keyCode: 229,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(panel.draft()).toBe('日本語');
  });

  it('clears draft on send and toggles propose cleanly without wiping transcript', () => {
    const { panel } = createChatPanel();
    const sent: unknown[] = [];
    const proposed: boolean[] = [];
    panel.send.subscribe((ev) => sent.push(ev));
    panel.proposeChange.subscribe((val) => proposed.push(val));

    // Provide active chat via Signal input override for unit check
    Object.defineProperty(panel, 'chat', {
      value: () => ({ id: 'chat-1', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] }),
    });

    panel.onDraftInput('Follow-up question');
    panel.submit();
    expect(sent).toHaveLength(1);
    // Draft is cleared immediately so the user can compose or enqueue follow-ups
    expect(panel.draft()).toBe('');

    panel.onTogglePropose(true);
    expect(proposed).toEqual([true]);
    expect(panel.messages()).toHaveLength(2);
  });

  it('enqueues follow-up messages while running, supports edit/remove/pause/resume', () => {
    const { panel, ws } = createChatPanel();
    const sent: Array<{ content: string; stance: string }> = [];
    panel.send.subscribe((ev) => sent.push({ content: ev.content, stance: ev.stance }));

    const running = signal(true);
    Object.defineProperty(panel, 'chat', {
      value: () => ({
        id: 'chat-ms-1',
        running: running(),
        messages: [{ role: 'user', content: 'Evaluate this section.' }],
      }),
    });

    // While a turn is running, submitting enqueues instead of locking out the composer
    panel.onDraftInput('Also check Table 2');
    panel.submit();
    expect(sent).toHaveLength(0);
    expect(panel.draft()).toBe('');
    expect(panel.queuedMessages()).toHaveLength(1);
    expect(panel.queuedMessages()[0].content).toBe('Also check Table 2');

    // Leading slash commands work on queued messages too
    panel.onDraftInput('/criticize Weak sample size?');
    panel.submit();
    expect(panel.queuedMessages()).toHaveLength(2);
    expect(panel.queuedMessages()[1].stance).toBe('criticize');
    expect(panel.queuedMessages()[1].content).toBe('Weak sample size?');

    // Editing moves a queued message back into the composer
    const first = panel.queuedMessages()[0];
    panel.editQueuedMessage(first);
    expect(panel.queuedMessages()).toHaveLength(1);
    expect(panel.draft()).toBe('Also check Table 2');

    // Stopping pauses any remaining queued messages instead of silently firing them
    panel.onDraftInput('');
    void panel.onStop();
    expect(panel.queuePaused()).toBe(true);
    expect(ws.isChatQueuePaused('chat-ms-1')).toBe(true);

    // Resuming once idle dispatches the next queued message
    running.set(false);
    panel.resumeQueue();
    expect(panel.queuePaused()).toBe(false);
    expect(sent).toEqual([{ content: 'Weak sample size?', stance: 'criticize' }]);
    expect(panel.queuedMessages()).toHaveLength(0);

    // markChatInactive removes stale active_chat_ids so isRunning() does not stay stuck
    ws.agentStatus.set({ check: { ok: true }, active_chat_ids: ['chat-ms-1', 'chat-other'] });
    expect(panel.isRunning()).toBe(true);
    ws.markChatInactive('chat-ms-1');
    expect(panel.isRunning()).toBe(false);
    expect(ws.activeChatIds()).toEqual(['chat-other']);
  });

  it('separates Chat options from Model & thinking popovers and tracks active indicators per mode', () => {
    const { panel } = createChatPanel();
    const mode = signal<'reader' | 'synth' | 'manuscript'>('synth');
    const propose = signal(false);
    const fullSource = signal(false);
    const searchLibrary = signal(false);
    Object.defineProperty(panel, 'mode', { value: mode });
    Object.defineProperty(panel, 'propose', { value: propose });
    Object.defineProperty(panel, 'fullSource', { value: fullSource });
    Object.defineProperty(panel, 'searchLibrary', { value: searchLibrary });

    const noopEv = { stopPropagation: vi.fn() } as unknown as Event;

    // Opening Chat options vs Model & thinking are mutually exclusive
    panel.toggleOptionsMenu(noopEv);
    expect(panel.optionsMenuOpen()).toBe(true);
    expect(panel.modelMenuOpen()).toBe(false);

    panel.toggleModelMenu(noopEv);
    expect(panel.modelMenuOpen()).toBe(true);
    expect(panel.optionsMenuOpen()).toBe(false);

    panel.toggleSlashMenu(noopEv);
    expect(panel.slashButtonOpen()).toBe(true);
    expect(panel.modelMenuOpen()).toBe(false);

    panel.toggleModelMenu(noopEv);
    expect(panel.modelMenuOpen()).toBe(true);
    panel.toggleLinkMenu(noopEv);
    expect(panel.linkMenuOpen()).toBe(true);
    expect(panel.modelMenuOpen()).toBe(false);

    panel.toggleModelMenu(noopEv);
    panel.onDocClick();
    expect(panel.modelMenuOpen()).toBe(false);
    expect(panel.optionsMenuOpen()).toBe(false);

    panel.toggleOptionsMenu(noopEv);
    panel.onDocEscape(noopEv);
    expect(panel.modelMenuOpen()).toBe(false);
    expect(panel.optionsMenuOpen()).toBe(false);

    // Synth mode counts propose only (ignores reader/manuscript-only flags)
    expect(panel.activeOptionsCount()).toBe(0);
    expect(panel.hasSlowOption()).toBe(false);
    propose.set(true);
    fullSource.set(true);
    searchLibrary.set(true);
    expect(panel.activeOptionsCount()).toBe(1);
    expect(panel.hasSlowOption()).toBe(false);

    // Reader and manuscript modes count all active options and flag slow full-source brief
    mode.set('reader');
    expect(panel.activeOptionsCount()).toBe(3);
    expect(panel.hasSlowOption()).toBe(true);

    mode.set('manuscript');
    expect(panel.activeOptionsCount()).toBe(3);
    expect(panel.hasSlowOption()).toBe(true);

    fullSource.set(false);
    expect(panel.activeOptionsCount()).toBe(2);
    expect(panel.hasSlowOption()).toBe(false);
  });

  it('displays context usage meter levels, live SSE usage, brief failures, rotation notices, and live propose toast cleanly', () => {
    const { panel, ws, events, toast } = createChatPanel();
    ws.agentStatus.set({
      check: { ok: true, version: '2.5.1' },
      models: [{ id: 'anthropic/claude', name: 'Claude', variants: [], context_limit: 100000 }],
      default_model: { id: 'anthropic/claude' },
    });
    const chatSig = signal<Record<string, unknown> | null>({
      id: 'chat-ctx-1',
      messages: [{ role: 'user', content: 'Hi' }],
      context_usage: { tokens: 15400, limit: 100000, model: 'anthropic/claude', input: 12000, output: 400, cache_read: 3000, estimated: false, has_brief: true },
    });
    const modelSig = signal('anthropic/claude');
    Object.defineProperty(panel, 'chat', { value: chatSig });
    Object.defineProperty(panel, 'selectedModel', { value: modelSig });

    // Provider usage + normal level
    expect(panel.contextUsage()?.label).toBe('15.4k / 100k');
    expect(panel.contextUsage()?.level).toBe('ok');
    expect(panel.contextUsage()?.pct).toBe(15);

    // Live SSE usage event updates context meter in real time and falls back cleanly on done
    events.chatEvents$.next({
      chat_id: 'chat-ctx-1',
      event: { t: 'usage', tokens: 82000, input: 80000, output: 2000, cache_read: 50000 },
      seq: 901,
    });
    expect(panel.contextUsage()?.label).toBe('82.0k / 100k');
    expect(panel.contextUsage()?.level).toBe('warn');
    events.chatEvents$.next({ chat_id: 'chat-ctx-1', event: { t: 'done' }, seq: 902 });
    expect(panel.contextUsage()?.label).toBe('15.4k / 100k');

    // Danger (>=90%) threshold
    chatSig.set({ id: 'chat-ctx-1', messages: [{ role: 'user', content: 'Hi' }], context_usage: { tokens: 95000, limit: 100000, model: 'anthropic/claude', estimated: false } });
    expect(panel.contextUsage()?.level).toBe('danger');

    // Switching to a model with unknown context_limit does NOT reuse previous model's saved limit
    modelSig.set('ollama/local-unknown');
    expect(panel.contextUsage()?.limit).toBeNull();
    expect(panel.contextUsage()?.label).toBe('95.0k tok');

    // Estimated fallback without known model limit
    chatSig.set({ id: 'chat-ctx-1', messages: [{ role: 'user', content: 'Hi' }], context_usage: { tokens: 2400, limit: null, estimated: true } });
    expect(panel.contextUsage()?.label).toBe('~2.4k tok');
    expect(panel.contextUsage()?.pct).toBeNull();

    // Context popover is mutually exclusive with options & model popovers
    const noopEv = { stopPropagation: vi.fn() } as unknown as Event;
    panel.toggleContextMenu(noopEv);
    expect(panel.contextMenuOpen()).toBe(true);
    panel.toggleOptionsMenu(noopEv);
    expect(panel.contextMenuOpen()).toBe(false);
    expect(panel.optionsMenuOpen()).toBe(true);

    // Toggling Propose shows live-gating toast (no stale session-reset claim)
    const toastSpy = vi.spyOn(toast, 'show');
    panel.onTogglePropose(true);
    expect(toastSpy).toHaveBeenCalledWith('Proposals enabled for next turn', 'info');
    panel.onTogglePropose(false);
    expect(toastSpy).toHaveBeenCalledWith('Proposals disabled — read-only mode', 'info');

    // Brief failure banner & rotation notice helpers
    expect(panel.msgBriefFailure({ tools: [{ tool: 'small-reader', status: 'error', title: 'Full-source brief failed: OOM' }] })).toContain('OOM');
    expect(panel.msgBriefFailure({ tools: [{ tool: 'small-reader', status: 'completed', brief: 'ok' }] })).toBe('');
    expect(panel.msgRotationNotice({ session_rotated: { carried: 8, total: 10, has_brief: true } })).toBe(
      'Continued in a fresh session (carried over 8/10 messages + full-source brief)',
    );
  });

  it('always shows context size (empty & legacy chats), parses page ranges, manages page/annotation context, and compacts via OpenCode', async () => {
    const compactCalls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const req = input instanceof Request ? input : null;
      const method = req?.method ?? init?.method ?? 'GET';
      if (url.includes('/api/chats/chat-cmp-1/compact') && method === 'POST') {
        compactCalls.push(url);
        return jsonResponse({
          id: 'chat-cmp-1',
          session_id: 'ses-1',
          updated_at: '2026-12-23T14:30:00Z',
          messages: [
            { role: 'user', content: 'Long question' },
            { role: 'assistant', content: 'Long answer' },
            { role: 'notice', content: 'Chat history compacted via OpenCode (20.0k → 1.2k tokens)' },
          ],
          context_usage: { tokens: 1200, limit: 100000, model: 'anthropic/claude', estimated: false, compacted: true, compacted_at: '2026-12-23T14:30:00Z' },
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { panel, ws, events, toast } = createChatPanel();
    ws.agentStatus.set({
      check: { ok: true, version: '2.5.1' },
      models: [{ id: 'anthropic/claude', name: 'Claude', variants: [], context_limit: 100000 }],
      default_model: { id: 'anthropic/claude' },
    });
    const chatSig = signal<Record<string, unknown> | null>({
      id: 'chat-cmp-1',
      session_id: null,
      updated_at: '2026-12-23T14:00:00Z',
      messages: [],
      context_usage: null,
    });
    const modeSig = signal<'reader' | 'synth' | 'manuscript'>('reader');
    const modelSig = signal('anthropic/claude');
    const curPageSig = signal<number | null>(3);
    const totalPagesSig = signal(10);
    const pageLabelsSig = signal<string[]>(['i', 'ii', '1', '2', '3', '4', '5', '6', '7', '8']);
    const annsSig = signal<Record<string, unknown>[]>([
      { id: 'ann-1', page: 1, color: 'yellow', text: 'First quote', note: 'note 1', owner: 'human' },
      { id: 'ann-2', page: 3, color: 'green', text: 'Second quote', note: '', owner: 'human' },
    ]);
    const incCurSig = signal(false);
    const ctxPagesSig = signal<number[]>([]);
    const incAnnsSig = signal(true);
    const selAnnsSig = signal<string[] | null>(null);
    Object.defineProperty(panel, 'chat', { value: chatSig });
    Object.defineProperty(panel, 'mode', { value: modeSig });
    Object.defineProperty(panel, 'selectedModel', { value: modelSig });
    Object.defineProperty(panel, 'currentPage', { value: curPageSig });
    Object.defineProperty(panel, 'totalPages', { value: totalPagesSig });
    Object.defineProperty(panel, 'pageLabels', { value: pageLabelsSig });
    Object.defineProperty(panel, 'annotations', { value: annsSig });
    Object.defineProperty(panel, 'includeCurrentPage', { value: incCurSig });
    Object.defineProperty(panel, 'contextPages', { value: ctxPagesSig });
    Object.defineProperty(panel, 'includeAnnotations', { value: incAnnsSig });
    Object.defineProperty(panel, 'selectedAnnotationIds', { value: selAnnsSig });

    // 1. Empty chat still shows context size ("0 / 100k") and cannot compact yet
    expect(panel.contextUsage()?.label).toBe('0 / 100k');
    expect(panel.contextUsage()?.tokens).toBe(0);
    expect(panel.canCompact()).toBe(false);

    // 2. Legacy chat with messages but null context_usage shows estimated tokens
    chatSig.set({
      id: 'chat-cmp-1',
      session_id: 'ses-1',
      updated_at: '2026-12-23T14:05:00Z',
      messages: [
        { role: 'user', content: 'A'.repeat(400) },
        { role: 'assistant', content: 'B'.repeat(800) },
      ],
      context_usage: null,
    });
    expect(panel.contextUsage()?.estimated).toBe(true);
    expect(panel.contextUsage()?.tokens).toBe(300);
    expect(panel.contextUsage()?.label).toBe('~300 / 100k');
    expect(panel.canCompact()).toBe(true);

    // 3. Page range parser handles numbers, ranges, "p. 2-5", space-separated ranges, printed & hyphenated labels, clamping, and dedup
    expect(parsePageSelectionInput('1, 3-5, 4', 10)).toEqual([1, 3, 4, 5]);
    expect(parsePageSelectionInput('p. 2-4', 10)).toEqual([2, 3, 4]);
    expect(parsePageSelectionInput('2 4-6', 10)).toEqual([2, 4, 5, 6]);
    expect(parsePageSelectionInput('A-1', 5, ['1', '2', '3', 'A-1', 'A-2'])).toEqual([4]);
    expect(parsePageSelectionInput('i-ii, #4', 10, ['i', 'ii', '1', '2', '3', '4', '5', '6', '7', '8'])).toEqual([1, 2, 4]);
    expect(parsePageSelectionInput('99, -2', 5)).toEqual([]);

    // 4. Page & annotation context helpers emit changes cleanly
    const pageEmits: number[][] = [];
    const curPageEmits: boolean[] = [];
    const annToggleEmits: boolean[] = [];
    const annSelEmits: (string[] | null)[] = [];
    panel.contextPagesChange.subscribe((p) => { pageEmits.push(p); ctxPagesSig.set(p); });
    panel.includeCurrentPageChange.subscribe((v) => { curPageEmits.push(v); incCurSig.set(v); });
    panel.includeAnnotationsChange.subscribe((v) => { annToggleEmits.push(v); incAnnsSig.set(v); });
    panel.selectedAnnotationIdsChange.subscribe((v) => { annSelEmits.push(v); selAnnsSig.set(v); });

    panel.toggleIncludeCurrentPage();
    expect(curPageEmits).toEqual([true]);
    panel.pageRangeDraft.set('2, 4-5');
    panel.addPagesFromDraft();
    expect(pageEmits.at(-1)).toEqual([4, 6, 7]); // printed labels '2'->PDF 4, '4'-'5'->PDF 6-7
    panel.pinCurrentPage();
    expect(pageEmits.at(-1)).toEqual([3, 4, 6, 7]);
    panel.removeContextPage(4);
    expect(pageEmits.at(-1)).toEqual([3, 6, 7]);

    // Annotations default ON; specific selection & toggling off work
    expect(panel.activeAnnotationsCountLabel()).toBe('2');
    panel.enableSpecificAnnotations();
    expect(annSelEmits.at(-1)).toEqual(['ann-1', 'ann-2']);
    panel.toggleAnnotationId('ann-2');
    expect(annSelEmits.at(-1)).toEqual(['ann-1']);
    expect(panel.activeAnnotationsCountLabel()).toBe('1/2');
    panel.onToggleIncludeAnnotations(false);
    expect(annToggleEmits.at(-1)).toBe(false);

    // 5. Compaction status event updates live stream status
    events.chatEvents$.next({ chat_id: 'chat-cmp-1', event: { t: 'compaction', phase: 'started' }, seq: 910 });
    expect(panel.streamStatus()).toBe('Compacting chat history…');
    events.chatEvents$.next({ chat_id: 'chat-cmp-1', event: { t: 'done' }, seq: 911 });

    // 6. Submitting `/compact` calls POST /api/chats/{id}/compact and emits chatUpdated
    const updatedChats: Record<string, unknown>[] = [];
    panel.chatUpdated.subscribe((c) => updatedChats.push(c));
    const toastSpy = vi.spyOn(toast, 'show');
    panel.draft.set('/compact');
    panel.submit();
    await new Promise((r) => setTimeout(r, 0));
    expect(compactCalls).toHaveLength(1);
    expect(updatedChats).toHaveLength(1);
    expect(panel.contextUsage()?.tokens).toBe(1200);
    expect(panel.contextUsage()?.label).toBe('1.2k / 100k');
    expect(toastSpy).toHaveBeenCalledWith('Chat history compacted', 'success');
  });

  it('anchors the + Pages popover to the top of the chat window without clipping and toggles/dismisses cleanly', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(
      fileURLToPath(new URL('../shared/chat-panel.component.ts', import.meta.url)),
      'utf-8',
    );
    const wrapIdx = src.indexOf('<div class="messages-wrap">');
    const popIdx = src.indexOf('class="options-popover page-ctx-popover"');
    const msgIdx = src.indexOf('<div class="messages"');
    const compIdx = src.indexOf('<div class="composer">');
    expect(wrapIdx).toBeGreaterThan(-1);
    expect(popIdx).toBeGreaterThan(wrapIdx);
    expect(popIdx).toBeLessThan(msgIdx);
    expect(msgIdx).toBeLessThan(compIdx);
    expect(src).toMatch(/\.messages-wrap\s*\{[^}]*position:\s*relative;/);
    expect(src).toMatch(/\.page-ctx-popover\s*\{[^}]*top:\s*4px;[^}]*bottom:\s*auto;[^}]*max-height:\s*min\(410px,\s*calc\(100%\s*-\s*8px\)\);/);

    const { panel } = createChatPanel();
    panel.optionsMenuOpen.set(true);
    panel.togglePageContextMenu({ stopPropagation: vi.fn() } as unknown as Event);
    expect(panel.pageContextMenuOpen()).toBe(true);
    expect(panel.optionsMenuOpen()).toBe(false);

    panel.onDocClick();
    expect(panel.pageContextMenuOpen()).toBe(false);

    panel.togglePageContextMenu({ stopPropagation: vi.fn() } as unknown as Event);
    expect(panel.pageContextMenuOpen()).toBe(true);
    panel.onDocEscape({ stopPropagation: vi.fn() } as unknown as Event);
    expect(panel.pageContextMenuOpen()).toBe(false);
  });

  it('surfaces per-chat Secondary LLM override state, workspace placeholder, and unavailability cleanly', () => {
    const { panel, ws } = createChatPanel();
    ws.agentStatus.set({
      check: { ok: true, version: '2.5.1' },
      models: [
        { id: 'anthropic/claude-sonnet', name: 'Claude Sonnet', variants: [] },
        { id: 'litellm/mock-fast', name: 'Mock Fast', variants: [] },
      ],
      default_model: { id: 'anthropic/claude-sonnet' },
    });
    ws.settings.set({ default_model: 'anthropic/claude-sonnet', small_model: 'litellm/mock-fast' });

    const modeSig = signal<'reader' | 'synth' | 'manuscript'>('reader');
    const modelSig = signal('');
    const smallModelSig = signal('');
    Object.defineProperty(panel, 'mode', { value: modeSig });
    Object.defineProperty(panel, 'selectedModel', { value: modelSig });
    Object.defineProperty(panel, 'smallModel', { value: smallModelSig });

    // Workspace secondary default
    expect(panel.hasSecondaryOverride()).toBe(false);
    expect(panel.smallModelPlaceholder()).toBe('Default: Secondary (mock-fast)');
    expect(panel.secondaryBriefModelLabel()).toBe('mock-fast');
    expect(panel.modelTriggerTitle()).toBe('Model & thinking');
    expect(panel.effectiveSmallModelUnavailable()).toBe(false);

    // Explicit per-chat Secondary LLM override
    smallModelSig.set('anthropic/claude-sonnet');
    expect(panel.hasSecondaryOverride()).toBe(true);
    expect(panel.secondaryBriefModelLabel()).toBe('claude-sonnet');
    expect(panel.modelTriggerTitle()).toContain('claude-sonnet');
    expect(panel.effectiveSmallModelUnavailable()).toBe(false);

    // Unavailable per-chat override
    smallModelSig.set('removed/stale-small');
    expect(panel.effectiveSmallModelUnavailable()).toBe(true);

    // Synth mode never reports a doc-chat secondary override
    modeSig.set('synth');
    expect(panel.isDocChat()).toBe(false);
    expect(panel.hasSecondaryOverride()).toBe(false);
    expect(panel.modelTriggerTitle()).toBe('Model & thinking');

    // When workspace small_model is unset, placeholder falls back to Chat model and effectiveSmallModelId uses primary
    modeSig.set('reader');
    ws.settings.set({ default_model: 'anthropic/claude-sonnet', small_model: '' });
    smallModelSig.set('');
    expect(panel.smallModelPlaceholder()).toBe('Default: Chat model');
    expect(panel.effectiveSmallModelId()).toBe('anthropic/claude-sonnet');
    expect(panel.secondaryBriefModelLabel()).toBe('claude-sonnet');

    // onSmallModelSelected emits smallModelChange and submit() emits smallModel in ChatSendEvent
    const smallEmits: string[] = [];
    const sentSmall: Array<string | undefined> = [];
    panel.smallModelChange.subscribe((v) => smallEmits.push(v));
    panel.send.subscribe((ev) => sentSmall.push(ev.smallModel));
    panel.onSmallModelSelected('litellm/mock-fast');
    expect(smallEmits).toEqual(['litellm/mock-fast']);

    smallModelSig.set('litellm/mock-fast');
    Object.defineProperty(panel, 'chat', { value: () => ({ id: 'chat-sm-1', messages: [] }) });
    panel.onDraftInput('Summarize methods');
    panel.submit();
    expect(sentSmall).toEqual(['litellm/mock-fast']);
  });
});

describe('PapersComponent — extractModelPlaceholder & Reader chat Secondary LLM (TEST-M2)', () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  const origES = globalThis.EventSource;
  let destroyRef: FakeDestroyRef;

  beforeEach(() => {
    installRelativeRequest();
    destroyRef = new FakeDestroyRef();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    (globalThis as Record<string, unknown>)['document'] = {
      hidden: false,
      activeElement: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      querySelector: vi.fn(() => null),
    };
  });

  afterEach(() => {
    destroyRef.destroy();
    restoreRequest();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['document'] = origDoc;
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    vi.restoreAllMocks();
  });

  function createPapers(fetchImpl: typeof fetch): {
    comp: PapersComponent;
    ws: WorkspaceStateService;
    toast: ToastService;
  } {
    globalThis.fetch = fetchImpl;
    const api = new ApiService();
    const toast = new ToastService();
    const citeModal = new CiteModalService();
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
    const router = { url: '/sources', navigate: vi.fn(async () => true), navigateByUrl: vi.fn(async () => true) };
    const check = runInInjectionContext(
      Injector.create({
        providers: [
          ...baseAngularProviders(destroyRef),
          { provide: ApiService, useValue: api },
          { provide: ToastService, useValue: toast },
          { provide: Router, useValue: router },
        ],
      }),
      () => new CheckService(),
    );
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: ApiService, useValue: api },
        { provide: EventsService, useValue: events },
        { provide: ToastService, useValue: toast },
        { provide: WorkspaceStateService, useValue: ws },
        { provide: CiteModalService, useValue: citeModal },
        { provide: CheckService, useValue: check },
        { provide: Router, useValue: router },
        {
          provide: ActivatedRoute,
          useValue: {
            paramMap: of(convertToParamMap({})),
            queryParamMap: of(convertToParamMap({})),
          },
        },
      ],
    });
    const comp = runInInjectionContext(injector, () => new PapersComponent());
    return { comp, ws, toast };
  }

  it('switches extractModelPlaceholder based on extractFor, critique, transcript kind, and default model fallbacks', () => {
    const { comp, ws } = createPapers(vi.fn(async () => jsonResponse([])) as typeof fetch);
    ws.settings.set({ default_model: 'anthropic/claude-sonnet', small_model: 'litellm/mock-fast' });
    const paper = { id: 's1', slug: 'paper-1', kind: 'paper' };
    const transcript = { id: 's2', slug: 'iv-1', kind: 'transcript' };

    // Default extraction without critique uses Secondary LLM
    comp.extractFor.set(false);
    comp.extractOnly.set(new Set(['card', 'findings']));
    expect(comp.extractModelPlaceholder(paper)).toBe('Secondary (mock-fast)');

    // Enabling critique on a paper switches to Primary LLM
    comp.extractOnly.set(new Set(['card', 'findings', 'critique']));
    expect(comp.extractModelPlaceholder(paper)).toBe('Primary (claude-sonnet)');

    // Transcripts strip critique from extractKeys(sel), so they remain on Secondary LLM
    expect(comp.extractKeys(transcript)).not.toContain('critique');
    expect(comp.extractModelPlaceholder(transcript)).toBe('Secondary (mock-fast)');

    // For-a-question mode always uses Primary LLM even on transcripts without critique
    comp.extractFor.set(true);
    comp.extractOnly.set(new Set(['findings']));
    expect(comp.extractModelPlaceholder(paper)).toBe('Primary (claude-sonnet)');
    expect(comp.extractModelPlaceholder(transcript)).toBe('Primary (claude-sonnet)');

    // Falls back to OpenCode default model when settings.default_model is blank
    ws.settings.set({ default_model: '', small_model: '' });
    ws.agentStatus.set({ check: { ok: true }, default_model: { id: 'openai/gpt-5' }, models: [] });
    expect(comp.extractModelPlaceholder(paper)).toBe('Primary (gpt-5)');

    ws.agentStatus.set({ check: { ok: true }, models: [] });
    expect(comp.extractModelPlaceholder(paper)).toBe('Primary (OpenCode default)');
  });

  it('rolls back PapersComponent.onChatSmallModelChange on error without clobbering concurrent messages', async () => {
    let failPatch = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      if (method === 'PATCH' && url.includes('/api/chats/rchat-1')) {
        if (failPatch) {
          failPatch = false;
          return jsonResponse({ detail: 'Blocked remote ollama model' }, 400);
        }
        const body = req ? (await req.clone().json()) : JSON.parse(String(init?.body ?? '{}'));
        return jsonResponse({ id: 'rchat-1', source_id: 's1', scope: body['scope'] ?? {}, messages: [] });
      }
      return jsonResponse([]);
    }) as typeof fetch;

    const { comp, toast } = createPapers(fetchMock);
    const chat: Record<string, unknown> = {
      id: 'rchat-1',
      source_id: 's1',
      scope: { search_library: true },
      messages: [{ role: 'user', content: 'Initial question' }],
    };
    comp.docChat.chats.set([chat]);
    comp.docChat.chat.set(chat);

    await comp.docChat.onSmallModelChange('litellm/mock-fast');
    expect(comp.docChat.smallModel()).toBe('litellm/mock-fast');
    expect((comp.docChat.chat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('litellm/mock-fast');

    failPatch = true;
    const pErr = comp.docChat.onSmallModelChange('ollama/llama3:cloud');
    comp.docChat.chat.update((c) => ({
      ...c!,
      messages: [...(c!['messages'] as unknown[]), { role: 'assistant', content: 'Concurrent answer' }],
    }));
    await pErr;

    expect(comp.docChat.smallModel()).toBe('litellm/mock-fast');
    expect((comp.docChat.chat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('litellm/mock-fast');
    expect((comp.docChat.chat()?.['scope'] as Record<string, unknown>)['search_library']).toBe(true);
    expect((comp.docChat.chat()?.['messages'] as unknown[]).length).toBe(2);
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('Blocked remote ollama model'))).toBe(true);
  });

  it('uses canonical PROFILE_FIELD_OPTIONS and preserves smallModelTouchedChatId during pick-then-reset race (SCOPE-2 / BUG-3)', async () => {
    const patchResolvers: Array<(res: Response) => void> = [];
    const turnBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      if (method === 'PATCH' && url.includes('/api/chats/rchat-race')) {
        return new Promise<Response>((resolve) => {
          patchResolvers.push(resolve);
        });
      }
      if (method === 'POST' && url.includes('/api/chats/rchat-race/turn')) {
        const body = req ? (await req.clone().json()) : JSON.parse(String(init?.body ?? '{}'));
        turnBodies.push(body as Record<string, unknown>);
        return jsonResponse({ id: 'rchat-race', source_id: 's1', scope: {}, messages: [] });
      }
      return jsonResponse([]);
    }) as typeof fetch;

    const { comp } = createPapers(fetchMock);
    expect(comp.picotsFields).toBe(PROFILE_FIELD_OPTIONS);

    const chat: Record<string, unknown> = {
      id: 'rchat-race',
      source_id: 's1',
      scope: { small_model: 'litellm/initial' },
      messages: [],
    };
    comp.docChat.chats.set([chat]);
    comp.docChat.chat.set(chat);

    // Rapid pick -> reset while both PATCHes are in flight
    const pPick = comp.docChat.onSmallModelChange('litellm/mock-fast');
    const pReset = comp.docChat.onSmallModelChange('');
    await new Promise((r) => setTimeout(r, 0));
    expect(patchResolvers).toHaveLength(2);

    // Superseded pick PATCH resolves first -> must NOT clear smallModelTouchedChatId
    patchResolvers[0](jsonResponse({ id: 'rchat-race', source_id: 's1', scope: { small_model: 'litellm/mock-fast' }, messages: [] }));
    await pPick;

    const turnEv = {
      content: 'Summarize',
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
    await comp.docChat.sendTurn(turnEv, { id: 's1', pages: 5 });
    expect(turnBodies[0]?.['small_model']).toBe('');

    // Once the reset PATCH commits as latest, smallModelTouchedChatId clears and subsequent turns send null
    patchResolvers[1](jsonResponse({ id: 'rchat-race', source_id: 's1', scope: {}, messages: [] }));
    await pReset;
    await comp.docChat.sendTurn(turnEv, { id: 's1', pages: 5 });
    expect(turnBodies[1]?.['small_model']).toBeNull();
  });
});

describe('CheckComponent — dialog guard, expected_sig 409 handling, and provenance', () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  let destroyRef: FakeDestroyRef;

  beforeEach(() => {
    installRelativeRequest();
    destroyRef = new FakeDestroyRef();
  });

  afterEach(() => {
    destroyRef.destroy();
    restoreRequest();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['document'] = origDoc;
    vi.restoreAllMocks();
  });

  function createCheck(
    fetchImpl: typeof fetch,
    queryParams: Record<string, string> = { items: 'fn-1,fn-2' },
  ): {
    comp: CheckComponent;
    toast: ToastService;
    routerNavSpy: ReturnType<typeof vi.fn>;
  } {
    globalThis.fetch = fetchImpl;
    const api = new ApiService();
    const toast = new ToastService();
    const citeModal = new CiteModalService();
    const routerNavSpy = vi.fn(async () => true);
    const router = {
      navigate: routerNavSpy,
      navigateByUrl: vi.fn(async () => true),
    };
    const paramMap$ = new BehaviorSubject(convertToParamMap(queryParams));
    const route = { queryParamMap: paramMap$.asObservable() };
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: ApiService, useValue: api },
        { provide: CiteModalService, useValue: citeModal },
        { provide: ToastService, useValue: toast },
        { provide: Router, useValue: router },
        { provide: ActivatedRoute, useValue: route },
      ],
    });
    const comp = runInInjectionContext(injector, () => new CheckComponent());
    return { comp, toast, routerNavSpy };
  }

  it('blocks keyboard shortcuts whenever any [role="dialog"] exists in the DOM (U1-5)', () => {
    (globalThis as Record<string, unknown>)['document'] = {
      querySelector: vi.fn((sel: string) => (sel === '[role="dialog"]' ? { role: 'dialog' } : null)),
    };
    const { comp } = createCheck(vi.fn(async () => jsonResponse({})) as typeof fetch);
    comp.item.set({ id: 'fn-1', statement: 'Test claim', current_sig: 'sig-1', objections: [] });
    const approveSpy = vi.spyOn(comp, 'approve').mockResolvedValue();

    comp.onKey({
      key: 'a',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 65,
      target: null,
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent);

    expect(approveSpy).not.toHaveBeenCalled();
  });

  it('sends expected_sig and reloads without advancing on 409 conflict (S2-4)', async () => {
    (globalThis as Record<string, unknown>)['document'] = {
      querySelector: vi.fn(() => null),
    };
    const postedBodies: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const req = input instanceof Request ? input : null;
      const method = req?.method ?? init?.method ?? 'GET';
      if (url.includes('/api/knowledge/items/fn-1/check') && method === 'POST') {
        const text = req ? await req.clone().text() : String(init?.body ?? '{}');
        postedBodies.push(JSON.parse(text) as Record<string, unknown>);
        return jsonResponse({ error: 'stale check' }, 409);
      }
      if (url.includes('/api/knowledge/items/fn-1') && method === 'GET') {
        return jsonResponse({
          id: 'fn-1',
          statement: 'Updated claim text',
          current_sig: 'sig-v2',
          quotes: [],
          relations: [],
          objections: [],
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { comp, toast } = createCheck(fetchMock);
    comp.item.set({ id: 'fn-1', statement: 'Old claim text', current_sig: 'sig-v1', objections: [] });
    expect(comp.index()).toBe(0);

    await comp.approve();

    expect(postedBodies).toHaveLength(1);
    expect(postedBodies[0]['expected_sig']).toBe('sig-v1');
    expect(comp.index()).toBe(0);
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('changed while you were reading'))).toBe(true);
  });

  it('formats source author & year byline cleanly (U1-7)', () => {
    const { comp } = createCheck(vi.fn(async () => jsonResponse({})) as typeof fetch);
    expect(comp.sourceByline({ authors: ['Smith, A.'], year: 2024 })).toBe('Smith, A., 2024');
    expect(comp.sourceByline({ authors: ['Smith, A.', 'Jones, B.'], year: 2023 })).toBe('Smith, A. & Jones, B., 2023');
    expect(comp.sourceByline({ authors: ['Smith, A.', 'Jones, B.', 'Lee, C.'], year: 2022 })).toBe('Smith, A. et al., 2022');
    expect(comp.sourceByline({ authors: [], year: 2021 })).toBe('2021');
    expect(comp.sourceByline(null)).toBe('');
  });

  it('reads queue title, tracks multi-paper progress, renders queue groups, and jumps cleanly', async () => {
    (globalThis as Record<string, unknown>)['document'] = {
      querySelector: vi.fn(() => null),
    };
    const seenUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      const u = new URL(url, 'http://127.0.0.1:8765');
      if (u.pathname === '/api/knowledge/items') {
        return jsonResponse([
          { id: 'fn-1', source_id: 'src-a', statement: 'Claim one in A', quotes: [] },
          { id: 'fn-2', source_id: 'src-a', statement: 'Claim two in A', quotes: [] },
          { id: 'fn-3', source_id: 'src-b', statement: 'Claim one in B', quotes: [] },
        ]);
      }
      if (u.pathname === '/api/sources') {
        return jsonResponse([
          { id: 'src-a', slug: 'alpha-2024', title: 'Alpha Paper' },
          { id: 'src-b', slug: 'beta-2025', title: 'Beta Paper' },
        ]);
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { comp, routerNavSpy } = createCheck(fetchMock, {
      items: 'fn-1,fn-2,fn-3',
      title: 'Review: AI and Science',
    });

    expect(comp.queueTitle()).toBe('Review: AI and Science');
    await comp.loadQueueMeta();

    // FE-H4: loadQueueMeta narrows fetches to active items and non-manuscript sources
    expect(seenUrls.some((u) => u.includes('/api/knowledge/items') && u.includes('active_only=true'))).toBe(true);
    expect(seenUrls.some((u) => u.includes('/api/sources') && u.includes('include_manuscripts=false'))).toBe(true);

    expect(comp.paperCount()).toBe(2);
    expect(comp.currentPaperNumber()).toBe(1);
    expect(comp.paperClaimPos()).toBe('claim 1 of 2 in this paper');
    expect(comp.queueGroups().map((g) => ({ title: g.sourceTitle, count: g.entries.length }))).toEqual([
      { title: 'Alpha Paper', count: 2 },
      { title: 'Beta Paper', count: 1 },
    ]);

    // Outcome badges reflect current claim and recorded outcomes
    comp.outcomes.set({ 'fn-2': 'approved' });
    const entries = comp.queueEntries();
    expect(comp.entryBadgeSymbol(entries[0])).toBe('●');
    expect(comp.entryBadgeSymbol(entries[1])).toBe('✓');
    expect(comp.entryBadgeSymbol(entries[2])).toBe('○');

    // FE-M2: while Queue popover is open, claim shortcuts (a/s/r/e/p) are blocked; Escape closes it
    comp.item.set({ id: 'fn-1', statement: 'Claim one in A', current_sig: 's1', objections: [] });
    const approveSpy = vi.spyOn(comp, 'approve').mockResolvedValue();
    comp.toggleQueue({ stopPropagation: vi.fn() } as unknown as Event);
    expect(comp.queueOpen()).toBe(true);
    comp.onKey({
      key: 'a',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 65,
      target: null,
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent);
    expect(approveSpy).not.toHaveBeenCalled();
    expect(comp.queueOpen()).toBe(true);

    comp.onKey({
      key: 'Escape',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 27,
      target: null,
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent);
    expect(comp.queueOpen()).toBe(false);

    comp.toggleQueue({ stopPropagation: vi.fn() } as unknown as Event);
    comp.goToIndex(2);
    expect(comp.queueOpen()).toBe(false);
    expect(comp.index()).toBe(2);
    expect(comp.currentPaperNumber()).toBe(2);
    expect(comp.paperClaimPos()).toBe('');
    expect(routerNavSpy).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ queryParams: { at: 2 }, queryParamsHandling: 'merge', replaceUrl: true }),
    );
  });

  it('preserves terminal outcomes on Skip, updates queue metadata on edit, handles 404 as missing, clamps title, and guards leave()', async () => {
    (globalThis as Record<string, unknown>)['document'] = {
      querySelector: vi.fn(() => null),
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const req = input instanceof Request ? input : null;
      const method = req?.method ?? init?.method ?? 'GET';
      const u = new URL(url, 'http://127.0.0.1:8765');
      if (u.pathname === '/api/knowledge/items/fn-1' && method === 'PATCH') {
        return jsonResponse({ id: 'fn-1', statement: 'Edited statement', current_sig: 'sig-v2' });
      }
      if (u.pathname === '/api/knowledge/items/fn-1/check' && method === 'POST') {
        return jsonResponse({ ok: true });
      }
      if (u.pathname === '/api/knowledge/items/fn-404' && method === 'GET') {
        return jsonResponse({ error: 'Not found' }, 404);
      }
      return jsonResponse([]);
    }) as typeof fetch;

    const longTitle = 'T'.repeat(160);
    const { comp } = createCheck(fetchMock, {
      items: 'fn-1,fn-404,fn-3',
      title: longTitle,
      back: '//evil.example/phish',
    });

    // Title is clamped to 120 chars
    expect(comp.queueTitle().length).toBeLessThanOrEqual(120);
    expect(comp.queueTitle().endsWith('…')).toBe(true);

    // saveEdit updates queueMetaById statement immediately and records 'edited'
    comp.item.set({ id: 'fn-1', statement: 'Old statement', current_sig: 'sig-v1', objections: [] });
    comp.draft = 'Edited statement';
    await comp.saveEdit();
    expect(comp.outcomes()['fn-1']).toBe('edited');
    expect(comp.queueEntries().find((e) => e.id === 'fn-1')?.statement).toBe('Edited statement');

    // Revisiting an already-edited/approved claim and pressing Skip preserves the terminal outcome
    comp.goToIndex(0);
    comp.next('skipped');
    expect(comp.outcomes()['fn-1']).toBe('edited');

    // 404 during load marks entry as 'missing' under Unavailable rather than unchecked under No paper attached
    await (comp as unknown as { load: (id: string) => Promise<void> }).load('fn-404');
    expect(comp.outcomes()['fn-404']).toBe('missing');
    const missingGroup = comp.queueGroups().find((g) => g.entries.some((e) => e.id === 'fn-404'));
    expect(missingGroup?.sourceTitle).toBe('Unavailable');
    expect(comp.entryBadgeSymbol(missingGroup!.entries[0])).toBe('–');
    expect(comp.summary()).toContain('1 edited');
    expect(comp.summary()).toContain('1 missing');

    // leave() rejects protocol-relative //evil.example URLs
    const router = (comp as unknown as { router: { navigateByUrl: ReturnType<typeof vi.fn> } }).router;
    comp.leave();
    expect(router.navigateByUrl).toHaveBeenCalledWith('/desk');
  });

  it('groups unlinked items under No paper attached, excludes them from paperCount, handles loadQueueMeta errors, and closes popover on document click (TEST-M2)', async () => {
    (globalThis as Record<string, unknown>)['document'] = {
      querySelector: vi.fn(() => null),
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(url, 'http://127.0.0.1:8765');
      if (u.pathname === '/api/knowledge/items') {
        return jsonResponse([
          { id: 'sf-1', source_id: null, statement: 'Cross-paper synthesis claim', quotes: [] },
          { id: 'fn-2', source_id: 'src-a', statement: 'Paper-linked finding', quotes: [] },
        ]);
      }
      if (u.pathname === '/api/sources') {
        return jsonResponse([{ id: 'src-a', slug: 'alpha-2024', title: 'Alpha Paper' }]);
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { comp } = createCheck(fetchMock, { items: 'sf-1,fn-2' });
    await comp.loadQueueMeta();

    // Unlinked item appears under 'No paper attached' and is excluded from paperCount() / currentPaperNumber()
    expect(comp.paperCount()).toBe(1);
    expect(comp.currentPaperNumber()).toBe(0); // index 0 is unlinked sf-1
    expect(comp.queueGroups().map((g) => ({ key: g.sourceKey, title: g.sourceTitle, ids: g.entries.map((e) => e.id) }))).toEqual([
      { key: '__unlinked__', title: 'No paper attached', ids: ['sf-1'] },
      { key: 'src-a', title: 'Alpha Paper', ids: ['fn-2'] },
    ]);

    // onDocClick closes open queue popover
    comp.toggleQueue({ stopPropagation: vi.fn() } as unknown as Event);
    expect(comp.queueOpen()).toBe(true);
    comp.onDocClick();
    expect(comp.queueOpen()).toBe(false);

    // loadQueueMeta network failure degrades gracefully without throwing
    const failingCheck = createCheck(
      vi.fn(async () => {
        throw new Error('network down');
      }) as typeof fetch,
      { items: 'sf-1,fn-2' },
    );
    await expect(failingCheck.comp.loadQueueMeta()).resolves.toBeUndefined();
    expect(failingCheck.comp.queueEntries().map((e) => e.id)).toEqual(['sf-1', 'fn-2']);
    expect(failingCheck.comp.queueGroups()[0]?.sourceTitle).toBe('No paper attached');
  });
});

describe('ChatScopePatcher — sequenced optimistic scope updates & safe rollbacks', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    installRelativeRequest();
  });

  afterEach(() => {
    restoreRequest();
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('prevents A -> B out-of-order races, syncs chat list, preserves messages post-turn, and rolls back only patched keys', async () => {
    const pending: Array<{ url: string; body: Record<string, unknown>; resolve: (res: Response) => void }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const req = input instanceof Request ? input : null;
      const text = req ? await req.clone().text() : String(init?.body ?? '{}');
      return new Promise<Response>((resolve) => {
        pending.push({ url, body: JSON.parse(text) as Record<string, unknown>, resolve });
      });
    }) as typeof fetch;

    const api = new ApiService();
    const toast = new ToastService();
    const activeChat = signal<Record<string, unknown> | null>({
      id: 'c1',
      scope: { search_library: false },
      messages: [{ role: 'user', content: 'm1' }],
    });
    const chatList = signal<Record<string, unknown>[]>([
      activeChat()!,
      { id: 'c2', scope: {}, messages: [] },
    ]);
    const smallModelSig = signal('');

    const patcher = new ChatScopePatcher({
      api,
      toast,
      getChat: () => activeChat(),
      setChat: (next) => activeChat.set(next),
      updateChatList: (chatId, updater) =>
        chatList.update((list) => list.map((c) => (String(c['id']) === chatId ? updater(c) : c))),
    });

    // Rapid A -> B picks on small_model
    smallModelSig.set('provider/model-a');
    const pA = patcher.patchScope({
      patch: { small_model: 'provider/model-a' },
      errorMessage: 'Could not save secondary model',
      rollbackSignals: () => smallModelSig.set(''),
    });
    smallModelSig.set('provider/model-b');
    const pB = patcher.patchScope({
      patch: { small_model: 'provider/model-b' },
      errorMessage: 'Could not save secondary model',
      rollbackSignals: () => smallModelSig.set('provider/model-a'),
    });

    // Optimistically synced to BOTH activeChat and chatList immediately
    expect((activeChat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-b');
    expect((chatList()[0]['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-b');

    // Simulate a fast chat turn completing while PATCH B is still in flight
    activeChat.update((c) => ({
      ...c!,
      messages: [...(c!['messages'] as unknown[]), { role: 'assistant', content: 'reply-1' }],
    }));

    // Wait for async fetch calls to enqueue
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(2);

    // Resolve B first, then resolve stale A out of order
    pending[1].resolve(
      jsonResponse({
        id: 'c1',
        scope: { search_library: false, small_model: 'provider/model-b' },
        messages: [{ role: 'user', content: 'm1' }], // stale server messages
      }),
    );
    expect(await pB).toBe(true);

    // Post-turn messages are NOT clobbered by PATCH response
    expect((activeChat()?.['messages'] as unknown[]).length).toBe(2);
    expect((activeChat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-b');

    // Stale A resolves (or fails) later -> returns false and is completely ignored!
    pending[0].resolve(jsonResponse({ error: 'stale failure' }, 500));
    expect(await pA).toBe(false);
    expect(smallModelSig()).toBe('provider/model-b');
    expect((activeChat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-b');
    expect(toast.toasts()).toHaveLength(0);

    // Superseded 200 OK response also returns false (BUG-3)
    const pC = patcher.patchScope({ patch: { small_model: 'provider/model-c' }, errorMessage: 'err' });
    const pD = patcher.patchScope({ patch: { small_model: 'provider/model-d' }, errorMessage: 'err' });
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(4);
    pending[2].resolve(jsonResponse({ id: 'c1', scope: { search_library: false, small_model: 'provider/model-c' } }));
    expect(await pC).toBe(false);
    pending[3].resolve(jsonResponse({ id: 'c1', scope: { search_library: false, small_model: 'provider/model-d' } }));
    expect(await pD).toBe(true);
    expect((activeChat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-d');

    // Now test error rollback on a latest PATCH: preserves concurrent messages AND other scope keys
    const pErr = patcher.patchScope({
      patch: { small_model: 'bad/model' },
      errorMessage: 'Could not save secondary model',
      rollbackSignals: () => smallModelSig.set('provider/model-b'),
    });
    activeChat.update((c) => ({
      ...c!,
      scope: { ...(c!['scope'] as Record<string, unknown>), search_library: true },
      messages: [...(c!['messages'] as unknown[]), { role: 'user', content: 'm2' }],
    }));
    await new Promise((r) => setTimeout(r, 0));
    pending[4].resolve(jsonResponse({ error: 'invalid model' }, 400));
    expect(await pErr).toBe(false);

    expect(smallModelSig()).toBe('provider/model-b');
    expect((activeChat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-d');
    expect((activeChat()?.['scope'] as Record<string, unknown>)['search_library']).toBe(true);
    expect((activeChat()?.['messages'] as unknown[]).length).toBe(3);
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('invalid model'))).toBe(true);

    // mergeChatMetadata preserves live messages
    const merged = mergeChatMetadata(
      { id: 'c1', model: 'old', messages: [{ role: 'user', content: 'keep' }] },
      { id: 'c1', model: 'new', messages: [] },
    );
    expect(merged['model']).toBe('new');
    expect(merged['messages']).toEqual([{ role: 'user', content: 'keep' }]);
  });
});

describe('CheckService & DeskComponent — queue titles, paper counts, and New from synthesis', () => {
  const origFetch = globalThis.fetch;
  const origES = globalThis.EventSource;
  let destroyRef: FakeDestroyRef;

  beforeEach(() => {
    installRelativeRequest();
    destroyRef = new FakeDestroyRef();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
  });

  afterEach(() => {
    destroyRef.destroy();
    restoreRequest();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    vi.restoreAllMocks();
  });

  it('CheckService.open passes title query param when provided and omits it otherwise', async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({})) as typeof fetch;
    const navSpy = vi.fn(async () => true);
    const router = { url: '/desk', navigate: navSpy };
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        ToastService,
        { provide: Router, useValue: router },
        CheckService,
      ],
    });
    const svc = injector.get(CheckService);

    await svc.open(['fn-1', 'fn-2'], 'Review: AI and Science');
    expect(navSpy).toHaveBeenLastCalledWith(['/check'], {
      queryParams: { items: 'fn-1,fn-2', back: '/desk', title: 'Review: AI and Science' },
    });

    await svc.open(['fn-3']);
    expect(navSpy).toHaveBeenLastCalledWith(['/check'], {
      queryParams: { items: 'fn-3', back: '/desk' },
    });
  });

  it('DeskComponent loads recent_syntheses & total, surfaces synthesis count in subtitle, and passes Random spot-check title', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/proposals')) return jsonResponse([]);
      if (url.includes('/api/sources')) return jsonResponse([{ id: 's1', slug: 'alpha-2024', title: 'Alpha' }]);
      if (url.includes('/api/check/sample')) return jsonResponse(['fn-10', 'fn-11']);
      if (url.includes('/api/check/queue')) {
        return jsonResponse({
          groups: [
            {
              kind: 'review',
              ref: 'ai-and-science',
              title: 'Review AI and Science',
              item_ids: Array.from({ length: 36 }, (_, i) => `fn-${i}`),
              objections: 0,
              expired: 0,
              source_count: 12,
            },
          ],
          recent: [],
          recent_syntheses: [
            { id: 'sf-1', kind: 'synthesized', statement: 'LLMs speed up literature triage', support_count: 3, effective_check_state: 'objection' },
            { id: 'mo-2', kind: 'model', statement: 'Iterative human-in-the-loop verification loop', support_count: 1, effective_check_state: 'unchecked' },
          ],
          recent_syntheses_total: 24,
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const navSpy = vi.fn(async () => true);
    const router = { url: '/desk', navigate: navSpy };
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        EventsService,
        ToastService,
        CiteModalService,
        WorkspaceStateService,
        { provide: Router, useValue: router },
        CheckService,
      ],
    });
    const desk = runInInjectionContext(injector, () => new DeskComponent());

    await desk.loadWorkspaceData();

    expect(desk.recentSyntheses()).toHaveLength(2);
    expect(desk.recentSynthesesTotal()).toBe(24);
    expect(desk.recentSynthesisIds()).toEqual(['sf-1', 'mo-2']);
    expect(desk.synthesisKindLabel(desk.recentSyntheses()[0])).toBe('Synthesis');
    expect(desk.synthesisKindLabel(desk.recentSyntheses()[1])).toBe('Explanation or process');
    expect(desk.synthesisSupportText(desk.recentSyntheses()[0])).toBe('based on 3 claims');
    expect(desk.synthesisSupportText(desk.recentSyntheses()[1])).toBe('based on 1 claim');
    expect(desk.synthesisSupportText({ id: 'sf-3', support_count: 0 })).toBe('');

    // Subtitle surfaces both to_check and new syntheses counts
    desk.ws.summary.set({ sources: 1, items: 5, open_proposals: 0, to_check: 0, reviews: 1 });
    expect(desk.summarySubtitle()).toContain('0 to check · 24 new syntheses');

    // checkSample opens Check with 'Random spot-check' title
    await desk.checkSample();
    expect(navSpy).toHaveBeenLastCalledWith(['/check'], {
      queryParams: { items: 'fn-10,fn-11', back: '/desk', title: 'Random spot-check' },
    });

    const revGroup = desk.checkGroups()[0];
    expect(desk.groupWhy(revGroup)).toBe('36 unchecked · 12 papers');
    expect(desk.groupCheckTitle(revGroup)).toBe('Review: Review AI and Science');
    expect(desk.groupCheckTitle({ kind: 'changed', ref: '', title: '' })).toBe('Your changed claims');
    expect(desk.groupCheckTitle({ kind: 'note', ref: 'n1', title: 'Methods memo' })).toBe('Note: Methods memo');
    expect(desk.groupWhy({ item_ids: ['fn-1'], objections: 0, expired: 0, source_count: 1 })).toBe('1 unchecked');
  });

  it('suppresses empty-workspace banner and formats summary subtitle when only recentSyntheses exist with to_check == 0 (TEST-M2)', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/proposals')) return jsonResponse([]);
      if (url.includes('/api/sources')) return jsonResponse([{ id: 's1', slug: 'alpha-2024', title: 'Alpha' }]);
      if (url.includes('/api/check/queue')) {
        return jsonResponse({
          groups: [],
          recent: [],
          recent_syntheses: [
            { id: 'sf-solo', kind: 'synthesized', statement: 'Only synthesis waiting', support_count: 2, effective_check_state: 'unchecked' },
          ],
          recent_syntheses_total: 1,
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        EventsService,
        ToastService,
        CiteModalService,
        WorkspaceStateService,
        { provide: Router, useValue: { url: '/desk', navigate: vi.fn(async () => true) } },
        CheckService,
      ],
    });
    const desk = runInInjectionContext(injector, () => new DeskComponent());

    await desk.loadWorkspaceData();
    desk.ws.summary.set({ sources: 1, items: 1, open_proposals: 0, to_check: 0, reviews: 0 });

    // Empty-workspace banner predicate is false because recentSyntheses is non-empty
    expect(desk.loaded()).toBe(true);
    expect(desk.checkGroups()).toHaveLength(0);
    expect(desk.proposals()).toHaveLength(0);
    expect(desk.recent()).toHaveLength(0);
    expect(desk.recentSyntheses()).toHaveLength(1);
    const isNothingWaiting =
      desk.checkGroups().length + desk.proposals().length + desk.recent().length + desk.recentSyntheses().length === 0;
    expect(isNothingWaiting).toBe(false);

    // Subtitle uses singular '1 new synthesis' alongside '0 to check'
    expect(desk.summarySubtitle()).toBe('1 source · 1 claim · 0 open proposals · 0 to check · 1 new synthesis · 0 reviews');

    // UX-3: overflow queryParams & label adapt dynamically to kinds and check states
    expect(desk.recentSynthesesOverflowQuery()).toEqual({ check: 'unchecked', kind: 'synthesized' });
    expect(desk.recentSynthesesOverflowLabel()).toBe('unchecked syntheses');

    desk.recentSyntheses.set([
      { id: 'mo-1', kind: 'model', effective_check_state: 'unchecked' },
    ]);
    expect(desk.recentSynthesesOverflowQuery()).toEqual({ check: 'unchecked', kind: 'model' });
    expect(desk.recentSynthesesOverflowLabel()).toBe('models to check');

    desk.recentSyntheses.set([
      { id: 'sf-1', kind: 'synthesized', effective_check_state: 'unchecked' },
      { id: 'mo-1', kind: 'model', effective_check_state: 'unchecked' },
    ]);
    expect(desk.recentSynthesesOverflowQuery()).toEqual({ check: 'unchecked' });
    expect(desk.recentSynthesesOverflowLabel()).toBe('syntheses & models to check');

    desk.recentSyntheses.set([
      { id: 'sf-1', kind: 'synthesized', effective_check_state: 'objection' },
      { id: 'sf-2', kind: 'synthesized', effective_check_state: 'unchecked' },
    ]);
    expect(desk.recentSynthesesOverflowQuery()).toEqual({ owner: 'agent', sort: 'check', dir: 'asc', kind: 'synthesized' });
    expect(desk.recentSynthesesOverflowLabel()).toBe('syntheses to check');

    desk.recentSyntheses.set([
      { id: 'sf-1', kind: 'synthesized', effective_check_state: 'objection' },
      { id: 'mo-1', kind: 'model', effective_check_state: 'unchecked' },
    ]);
    expect(desk.recentSynthesesOverflowQuery()).toEqual({ owner: 'agent', sort: 'check', dir: 'asc' });
    expect(desk.recentSynthesesOverflowLabel()).toBe('syntheses & models to check');

    desk.recentSyntheses.set([
      { id: 'mo-1', kind: 'model', effective_check_state: 'objection' },
    ]);
    expect(desk.recentSynthesesOverflowQuery()).toEqual({ owner: 'agent', sort: 'check', dir: 'asc', kind: 'model' });
    expect(desk.recentSynthesesOverflowLabel()).toBe('models to check');
  });
});

describe('ExportMenuComponent floating position', () => {
  it('places the menu below the trigger when space permits and right-aligns it', () => {
    const pos = computeExportMenuPosition(
      { top: 100, bottom: 128, left: 700, right: 780 },
      { width: 168, height: 110 },
      { width: 1024, height: 768 },
    );
    expect(pos).toEqual({ top: 132, left: 612 });
  });

  it('flips above the trigger near the bottom of the viewport and clamps horizontally', () => {
    const pos = computeExportMenuPosition(
      { top: 710, bottom: 738, left: 20, right: 90 },
      { width: 168, height: 120 },
      { width: 1024, height: 768 },
    );
    expect(pos).toEqual({ top: 586, left: 8 });
  });

  it('clamps top to viewport margin when trigger is scrolled past the top edge', () => {
    const pos = computeExportMenuPosition(
      { top: -30, bottom: -2, left: 400, right: 480 },
      { width: 168, height: 110 },
      { width: 1024, height: 768 },
    );
    expect(pos.top).toBe(8);
  });
});

describe('Frontend core & shared regressions (FC-1..4, FC-7, FC-9..11)', () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  const origES = globalThis.EventSource;
  const origWin = (globalThis as Record<string, unknown>)['window'];
  let destroyRef: FakeDestroyRef;

  beforeEach(() => {
    installRelativeRequest();
    destroyRef = new FakeDestroyRef();
    (globalThis as Record<string, unknown>)['EventSource'] = undefined;
    (globalThis as Record<string, unknown>)['document'] = {
      hidden: false,
      activeElement: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });

  afterEach(() => {
    destroyRef.destroy();
    restoreRequest();
    vi.useRealTimers();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>)['document'] = origDoc;
    (globalThis as Record<string, unknown>)['EventSource'] = origES;
    (globalThis as Record<string, unknown>)['window'] = origWin;
    vi.restoreAllMocks();
  });

  function makeSharedInjector(fetchImpl: typeof fetch, navSpy = vi.fn(async () => true)) {
    globalThis.fetch = fetchImpl;
    const api = new ApiService();
    const toast = new ToastService();
    const citeModal = new CiteModalService();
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
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: ApiService, useValue: api },
        { provide: EventsService, useValue: events },
        { provide: ToastService, useValue: toast },
        { provide: CiteModalService, useValue: citeModal },
        { provide: WorkspaceStateService, useValue: ws },
        { provide: GlobalSearchService, useValue: {} },
        { provide: Router, useValue: { url: '/desk', navigate: navSpy } },
        CheckService,
      ],
    });
    return { injector, api, toast, citeModal, events, ws, navSpy };
  }

  it('FC-1: ChatPanelComponent.reconcileChatFromServer emits chatUpdated', async () => {
    const serverChat = { id: 'c-rec', kind: 'synth', running: false, messages: [{ role: 'assistant', content: 'done' }] };
    const { injector } = makeSharedInjector(vi.fn(async () => jsonResponse([serverChat])) as typeof fetch);
    const panel = runInInjectionContext(injector, () => new ChatPanelComponent());
    Object.defineProperty(panel, 'chat', { value: () => ({ id: 'c-rec', kind: 'synth', running: true, messages: [] }) });

    const emitted: Record<string, unknown>[] = [];
    panel.chatUpdated.subscribe((c) => emitted.push(c));
    await (panel as unknown as { reconcileChatFromServer: (id: string) => Promise<void> }).reconcileChatFromServer('c-rec');
    expect(emitted).toEqual([serverChat]);
  });

  it('FC-2: SourceViewerComponent avoids page-relative secMatch on paged PDF highlights and omits section on PDF drag highlights', async () => {
    let postedBody: Record<string, unknown> | null = null;
    const { injector } = makeSharedInjector(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url).pathname;
        if (req.method === 'POST' && url.endsWith('/annotations')) {
          postedBody = (await req.json()) as Record<string, unknown>;
          return jsonResponse({ id: 'ann-new', ...postedBody });
        }
        return jsonResponse({});
      }) as typeof fetch,
    );
    (globalThis as Record<string, unknown>)['window'] = { getSelection: () => ({ removeAllRanges: () => {} }) };

    const viewer = runInInjectionContext(injector, () => new SourceViewerComponent());
    // Two pages of text: lines 1..2 on page 1, lines 3..4 on page 2
    viewer.rawText.set('<!-- page 1 -->\nPage one alpha\nPage one beta\n<!-- page 2 -->\nPage two gamma\nPage two target phrase');
    // Legacy PDF drag highlight on page 2 with page-relative section "l.1-2" and rects
    viewer.annotations.set([
      { id: 'a-pdf', page: 2, section: 'l.1-2', rects: [[0.1, 0.2, 0.3, 0.4]], text: 'Page two target phrase' },
    ]);
    const byLine = viewer.annotationsByLine();
    expect(byLine.get(1)).toBeUndefined();
    expect(byLine.get(4)?.[0]?.['id']).toBe('a-pdf');

    // Non-PDF (or text-view without rects) highlight on matching page keeps secMatch
    viewer.annotations.set([
      { id: 'a-text', page: 2, section: 'l.3-4', rects: [], text: 'different text' },
    ]);
    expect(viewer.annotationsByLine().get(3)?.[0]?.['id']).toBe('a-text');
    expect(viewer.annotationsByLine().get(4)?.[0]?.['id']).toBe('a-text');

    // Creating a PDF drag highlight (isPdf && rects.length > 0) does not persist section
    viewer.selectionText.set('Page two target phrase');
    viewer.selectedRects.set([[0.1, 0.2, 0.3, 0.4]]);
    viewer.selectionLine.set(2);
    viewer.selectionEndLine.set(2);
    viewer.selectionPage.set(2);
    await viewer.createHighlightFromSelection({ id: 's1', pages: 2, mime: 'application/pdf' }, 'yellow');
    expect(postedBody?.['section']).toBe('');
    expect(postedBody?.['page']).toBe(2);
  });

  it('FC-3 & FC-4: DocChatController handles ensureChat errors and guards patchChatField races & rejections', async () => {
    let listMode: 'error' | 'reject' | 'empty' = 'error';
    let postFails = true;
    const patchResolvers: Array<(r: Response | Error) => void> = [];
    const postCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (req.method === 'GET' && url === '/api/chats') {
        if (listMode === 'reject') throw new TypeError('offline');
        if (listMode === 'error') return jsonResponse({ error: 'db locked' }, 500);
        return jsonResponse([]);
      }
      if (req.method === 'POST' && url === '/api/chats') {
        postCalls.push(url);
        return postFails ? jsonResponse({ error: 'create failed' }, 500) : jsonResponse({ id: 'c1', source_id: 's1' });
      }
      if (req.method === 'PATCH' && url.startsWith('/api/chats/')) {
        return await new Promise<Response>((resolve, reject) => {
          patchResolvers.push((res) => (res instanceof Error ? reject(res) : resolve(res)));
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { api, toast, ws } = makeSharedInjector(fetchMock);
    const ctrl = new DocChatController({
      mode: 'reader',
      titlePrefix: 'Reader:',
      api,
      toast,
      ws,
      getContextKey: () => 's1',
      getTargetSource: () => ({ id: 's1', title: 'Paper' }),
      getReaderContext: () => ({ sourceId: 's1', page: 1, section: '' }),
      quoteSelectionInContent: false,
      linkedRefsWhenLibraryOff: 'null',
      contextPagesMode: 'flat',
      turnErrorFallback: 'turn failed',
    });

    // FC-3: GET error does not wipe existing chats or POST a new chat
    ctrl.chats.set([{ id: 'existing', source_id: 's0' }]);
    await ctrl.ensureChat({ id: 's1', title: 'Paper' });
    expect(ctrl.chats()).toHaveLength(1);
    expect(postCalls).toHaveLength(0);
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('db locked'))).toBe(true);

    // FC-3: GET network rejection is caught cleanly
    listMode = 'reject';
    await expect(ctrl.ensureChat({ id: 's1', title: 'Paper' })).resolves.toBeUndefined();

    // FC-3: POST error toasts without throwing
    listMode = 'empty';
    await ctrl.ensureChat({ id: 's1', title: 'Paper' });
    expect(postCalls).toHaveLength(1);
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('create failed'))).toBe(true);

    // FC-4: out-of-order PATCH responses/errors do not clobber newer model choice, and rejection rolls back latest
    ctrl.activateChat({ id: 'c1', source_id: 's1', model: 'm0', thinking: '' });
    const p1 = ctrl.onModelChange('m1');
    const p2 = ctrl.onModelChange('m2');
    await Promise.resolve();
    expect(patchResolvers).toHaveLength(2);
    // Older p1 fails after p2 started -> ignored, signal stays m2
    patchResolvers[0](jsonResponse({ error: 'stale err' }, 500));
    await p1;
    expect(ctrl.model()).toBe('m2');
    // Newer p2 succeeds
    patchResolvers[1](jsonResponse({ id: 'c1', source_id: 's1', model: 'm2' }));
    await p2;
    expect(ctrl.model()).toBe('m2');
    // Latest PATCH network rejection rolls back cleanly and toasts
    const p3 = ctrl.onModelChange('m3');
    await Promise.resolve();
    patchResolvers[2](new TypeError('network down'));
    await p3;
    expect(ctrl.model()).toBe('m2');
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('network down'))).toBe(true);

    // Double-failure rollback restores last server-confirmed value (m2), not uncommitted m3
    const p4 = ctrl.onModelChange('m3');
    const p5 = ctrl.onModelChange('m4');
    await Promise.resolve();
    patchResolvers[3](jsonResponse({ error: 'err1' }, 500));
    patchResolvers[4](jsonResponse({ error: 'err2' }, 500));
    await Promise.all([p4, p5]);
    expect(ctrl.model()).toBe('m2');
  });

  it('FC-7: catches network rejections across CheckService, synthesis, EvidenceMap, AgentPromptsCard, ChatVizCard, and JobsList', async () => {
    const netFail = vi.fn(async () => {
      throw new TypeError('Network unreachable');
    }) as typeof fetch;
    const { injector, api, toast } = makeSharedInjector(netFail);
    const toastSpy = vi.spyOn(toast, 'show');

    // CheckService.approve
    const checkSvc = injector.get(CheckService);
    expect(await checkSvc.approve('fn-1', 'Approved')).toBe(false);

    // saveSynthesizedFinding
    const synthRes = await saveSynthesizedFinding(api, {
      statement: 'S',
      answerRqId: '',
      reviewOptions: [],
      gradeLevel: '',
      gradeBasis: '',
      omitBlankBasis: true,
      saveErrorFallback: 'Save failed',
    });
    expect(synthRes.ok).toBe(false);
    if (!synthRes.ok) expect(synthRes.error).toContain('Network unreachable');

    // EvidenceMapComponent.load
    const mapComp = runInInjectionContext(injector, () => new EvidenceMapComponent());
    const mapInternals = mapComp as unknown as {
      load: (r: string, e: string[]) => Promise<void>;
      data: () => unknown;
      error: () => string;
    };
    await mapInternals.load('fn-1', []);
    expect(mapInternals.data()).toBeNull();
    expect(mapInternals.error()).toContain('Network unreachable');

    // AgentPromptsCardComponent
    const prompts = runInInjectionContext(injector, () => new AgentPromptsCardComponent());
    await prompts.replyPerm({ session_id: 's1', id: 'p1' }, 'once');
    await prompts.sendQuestionAnswer({ session_id: 's1', id: 'q1' });
    await prompts.dismissQuestion({ session_id: 's1', id: 'q1' });
    expect(prompts.busyId()).toBe('');

    // ChatVizCardComponent
    const vizCard = runInInjectionContext(injector, () => new ChatVizCardComponent());
    Object.defineProperty(vizCard, 'event', {
      value: (): ChatVizEvent => ({ slug: 'fig-1', action: 'proposed', proposal_id: 'prop-1' }),
    });
    await vizCard.applyProposal();
    await vizCard.applyProposalAsCopy();
    await vizCard.dismissProposal();
    expect(vizCard.busy()).toBe(false);

    // JobsListComponent
    const jobsList = runInInjectionContext(injector, () => new JobsListComponent());
    await jobsList.undoJob({ id: 'j1', session_id: 'sess-1' });
    expect(jobsList.undoError()).toContain('Network unreachable');
    await jobsList.stopJob('j1');

    expect(toastSpy.mock.calls.filter((c) => c[1] === 'error')).toHaveLength(9);
  });

  it('FC-9: WorkspaceStateService.refreshJobs reschedules poll in finally after a transient error', async () => {
    vi.useFakeTimers();
    let call = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/jobs')) {
        call += 1;
        if (call === 1) return jsonResponse([{ id: 'j1', cmd: 'read', status: 'running' }]);
        if (call === 2) throw new TypeError('temporary drop');
        return jsonResponse([{ id: 'j1', cmd: 'read', status: 'done' }]);
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { ws } = makeSharedInjector(fetchMock);
    await ws.refreshJobs();
    expect(ws.runningJobCount()).toBe(1);

    // Poll fires -> throws -> finally must reschedule the next poll
    await vi.advanceTimersByTimeAsync(10_000);
    expect(call).toBeGreaterThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(call).toBeGreaterThanOrEqual(3);
    expect(ws.runningJobCount()).toBe(0);
  });

  it('FC-10: RecordFigureComponent guards unknown and prototype figure kinds', () => {
    const { injector, navSpy } = makeSharedInjector(vi.fn(async () => jsonResponse({})) as typeof fetch);
    const fig = runInInjectionContext(injector, () => new RecordFigureComponent());
    const targetSig = signal('unknown:abc');
    Object.defineProperty(fig, 'target', { value: targetSig });

    expect(fig.knownKind()).toBe(false);
    fig.open('abc');
    expect(navSpy).not.toHaveBeenCalled();

    // Prototype key like "toString" must also be rejected
    targetSig.set('toString:abc');
    expect(fig.knownKind()).toBe(false);
    fig.open('abc');
    expect(navSpy).not.toHaveBeenCalled();

    targetSig.set('viz:my-chart');
    expect(fig.knownKind()).toBe(true);
    fig.open('my-chart');
    expect(navSpy).toHaveBeenCalledWith(['/synth'], { queryParams: { viz: 'my-chart' } });
  });

  it('FC-11: ChatVizCardComponent resolves vizId on accepted proposals, applyProposal, and applyProposalAsCopy', async () => {
    let resolveSlow!: (r: Response) => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (url === '/api/proposals/prop-1/preview') {
        return jsonResponse({ status: 'accepted', proposed_title: 'Fig', layout: { kind: 'empty', panels: [] } });
      }
      if (url === '/api/proposals/prop-2/accept') {
        return jsonResponse({ ok: true });
      }
      if (url === '/api/proposals/prop-a/accept') {
        return new Promise<Response>((r) => { resolveSlow = r; });
      }
      if (url === '/api/proposals/prop-3/apply-copy') {
        return jsonResponse({ viz: { id: 'viz-copy-id', slug: 'fig-copy' } });
      }
      if (url === '/api/synthesis/viz/fig-accepted') {
        return jsonResponse({ meta: { id: 'viz-acc-id', title: 'Fig' } });
      }
      if (url === '/api/synthesis/viz/fig-applied') {
        return jsonResponse({ meta: { id: 'viz-app-id', title: 'Fig' } });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { injector } = makeSharedInjector(fetchMock);
    const card = runInInjectionContext(injector, () => new ChatVizCardComponent());
    const evSig = signal<ChatVizEvent>({ slug: 'fig-accepted', action: 'proposed', proposal_id: 'prop-1' });
    Object.defineProperty(card, 'event', { value: evSig });

    // Loading an already-accepted proposal resolves vizId
    await (card as unknown as { load: (ev: ChatVizEvent) => Promise<void> }).load(evSig());
    expect(card.proposalStatus()).toBe('accepted');
    expect(card.vizId()).toBe('viz-acc-id');

    // applyProposal resolves vizId for the updated slug
    card.vizId.set('');
    evSig.set({ slug: 'fig-applied', action: 'proposed', proposal_id: 'prop-2' });
    await card.applyProposal();
    expect(card.proposalStatus()).toBe('accepted');
    expect(card.vizId()).toBe('viz-app-id');

    // applyProposalAsCopy sets vizId directly from returned viz
    card.vizId.set('');
    evSig.set({ slug: 'fig-orig', action: 'proposed', proposal_id: 'prop-3' });
    await card.applyProposalAsCopy();
    expect(card.savedCopySlug()).toBe('fig-copy');
    expect(card.vizId()).toBe('viz-copy-id');

    // Switching event() mid-flight prevents stale proposal action from mutating the new card
    card.proposalStatus.set('open');
    evSig.set({ slug: 'fig-a', action: 'proposed', proposal_id: 'prop-a' });
    const inFlight = card.applyProposal();
    await Promise.resolve();
    evSig.set({ slug: 'fig-b', action: 'proposed', proposal_id: 'prop-b' });
    resolveSlow(jsonResponse({ ok: true }));
    await inFlight;
    expect(card.proposalStatus()).toBe('open');
    expect(card.busy()).toBe(false);
  });
});

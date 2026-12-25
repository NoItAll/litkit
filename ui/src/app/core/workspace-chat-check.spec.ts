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
import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CheckComponent } from '../features/check/check.component';
import { DeskComponent } from '../features/desk/desk.component';
import { ChatPanelComponent, parsePageSelectionInput } from '../shared/chat-panel.component';
import { computeExportMenuPosition } from '../shared/export-menu.component';
import {
  CHATS_PAGE_SIZE,
  JOBS_PAGE_SIZE,
  SettingsDrawerComponent,
  toUndoableChatSessions,
} from '../shared/settings-drawer.component';
import { ApiService } from './api.service';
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

  it('tracks running jobs, emits toasts on failure/completion, and clears unseen failed count on openSettings(jobs)', async () => {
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
    expect(ws.unseenFailedCount()).toBe(0);

    // Transition running job to error
    jobsPayload = [
      { id: 'job-1', cmd: 'read', args_text: 'alpha-2024', status: 'error', output_md: 'Rate limit reached\ndetails' },
      { id: 'job-2', cmd: 'verify', args_text: '', status: 'running', output_md: '' },
    ];
    await ws.refreshJobs();
    expect(ws.runningJobCount()).toBe(1);
    expect(ws.unseenFailedCount()).toBe(1);
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('Rate limit reached'))).toBe(true);

    // Opening Jobs clears unseenFailedCount
    ws.openSettings('jobs');
    expect(ws.unseenFailedCount()).toBe(0);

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
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/knowledge/items')) {
        return jsonResponse([
          { id: 'fn-1', source_id: 'src-a', statement: 'Claim one in A', quotes: [] },
          { id: 'fn-2', source_id: 'src-a', statement: 'Claim two in A', quotes: [] },
          { id: 'fn-3', source_id: 'src-b', statement: 'Claim one in B', quotes: [] },
        ]);
      }
      if (url.endsWith('/api/sources')) {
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

    // Opening queue popover, closing via Escape, and jumping to paper 2
    comp.toggleQueue({ stopPropagation: vi.fn() } as unknown as Event);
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

  it('DeskComponent loads recent_syntheses, formats paper counts on Claims to check, and renders New from synthesis', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const deskSrc = readFileSync(
      fileURLToPath(new URL('../features/desk/desk.component.ts', import.meta.url)),
      'utf-8',
    );
    expect(deskSrc).toContain('<h2>New from synthesis</h2>');
    expect(deskSrc).toContain("check.open(recentSynthesisIds(), 'New syntheses')");
    expect(deskSrc).toContain("check.open([String(s['id'])], synthesisKindLabel(s))");
    expect(deskSrc).toContain('check.open(groupIds(g), groupCheckTitle(g))');

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/proposals')) return jsonResponse([]);
      if (url.includes('/api/sources')) return jsonResponse([{ id: 's1', slug: 'alpha-2024', title: 'Alpha' }]);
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
            { id: 'sf-1', kind: 'synthesized', statement: 'LLMs speed up literature triage', support_count: 3 },
            { id: 'mo-2', kind: 'model', statement: 'Iterative human-in-the-loop verification loop', support_count: 1 },
          ],
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const router = { url: '/desk', navigate: vi.fn(async () => true) };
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
    expect(desk.recentSynthesisIds()).toEqual(['sf-1', 'mo-2']);
    expect(desk.synthesisKindLabel(desk.recentSyntheses()[0])).toBe('Synthesis');
    expect(desk.synthesisKindLabel(desk.recentSyntheses()[1])).toBe('Explanation or process');
    expect(desk.synthesisSupportText(desk.recentSyntheses()[0])).toBe('based on 3 claims');
    expect(desk.synthesisSupportText(desk.recentSyntheses()[1])).toBe('based on 1 claim');
    expect(desk.synthesisSupportText({ id: 'sf-3', support_count: 0 })).toBe('');

    const revGroup = desk.checkGroups()[0];
    expect(desk.groupWhy(revGroup)).toBe('36 unchecked · 12 papers');
    expect(desk.groupCheckTitle(revGroup)).toBe('Review: Review AI and Science');
    expect(desk.groupCheckTitle({ kind: 'changed', ref: '', title: '' })).toBe('Your changed claims');
    expect(desk.groupCheckTitle({ kind: 'note', ref: 'n1', title: 'Methods memo' })).toBe('Note: Methods memo');
    expect(desk.groupWhy({ item_ids: ['fn-1'], objections: 0, expired: 0, source_count: 1 })).toBe('1 unchecked');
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

describe('SettingsDrawerComponent — Jobs & Chats pagination', () => {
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

  it('caps visible recent jobs and chat sessions to page size and paginates on demand without exact-boundary false positives', async () => {
    const allJobs = Array.from({ length: 20 }, (_, idx) => ({
      id: `job-${idx}`,
      cmd: 'lint',
      args_text: `arg-${idx}`,
      status: 'done',
      session_id: `ses-job-${idx}`,
      started_at: `2026-01-01T00:${String(idx).padStart(2, '0')}:00Z`,
    }));
    const allChats = Array.from({ length: 12 }, (_, idx) => ({
      id: `chat-${idx}`,
      title: `Chat ${idx}`,
      kind: 'synth',
      session_id: `ses-chat-${idx}`,
      messages: [],
      updated_at: `2026-01-01T00:${String(idx).padStart(2, '0')}:00Z`,
    }));
    const seenUrls: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(rawUrl);
      const u = new URL(rawUrl, 'http://127.0.0.1:8765');
      if (u.pathname === '/api/jobs') {
        const limit = Number(u.searchParams.get('limit') ?? 100);
        const offset = Number(u.searchParams.get('offset') ?? 0);
        return jsonResponse(allJobs.slice(offset, offset + limit));
      }
      if (u.pathname === '/api/chats') {
        const limit = Number(u.searchParams.get('limit') ?? allChats.length);
        const offset = Number(u.searchParams.get('offset') ?? 0);
        return jsonResponse(allChats.slice(offset, offset + limit));
      }
      return jsonResponse({});
    }) as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        EventsService,
        ToastService,
        WorkspaceStateService,
      ],
    });
    const drawer = runInInjectionContext(injector, () => new SettingsDrawerComponent());

    await drawer.loadJobs();
    await drawer.loadUndoableChats();

    // Only the initial page size is visible for both jobs and chats
    expect(drawer.visibleRecentJobs()).toHaveLength(JOBS_PAGE_SIZE);
    expect(drawer.hasMoreRecentJobs()).toBe(true);
    expect(drawer.jobsCountLabel()).toBe(`Showing ${JOBS_PAGE_SIZE}+`);
    expect(drawer.visibleChats()).toHaveLength(CHATS_PAGE_SIZE);
    expect(drawer.hasMoreChats()).toBe(true);
    expect(drawer.chatsCountLabel()).toBe(`Showing ${CHATS_PAGE_SIZE}+`);

    // Initial requests are strictly bounded
    const firstJobCall = seenUrls.find((u) => u.includes('/api/jobs')) ?? '';
    expect(firstJobCall).toContain(`limit=${JOBS_PAGE_SIZE + 1}`);
    expect(firstJobCall).toContain('offset=0');
    const firstChatCall = seenUrls.find((u) => u.includes('/api/chats')) ?? '';
    expect(firstChatCall).toContain('has_session=true');
    expect(firstChatCall).toContain(`limit=${CHATS_PAGE_SIZE + 1}`);
    expect(firstChatCall).toContain('offset=0');

    // Expand chats via server pagination and collapse back
    await drawer.showMoreChats();
    expect(drawer.visibleChats()).toHaveLength(CHATS_PAGE_SIZE * 2);
    expect(drawer.canCollapseChats()).toBe(true);
    expect(seenUrls.some((u) => u.includes('/api/chats') && u.includes(`offset=${CHATS_PAGE_SIZE}`))).toBe(true);
    drawer.showLessChats();
    expect(drawer.visibleChats()).toHaveLength(CHATS_PAGE_SIZE);
    expect(drawer.chatsCountLabel()).toBe(`Showing ${CHATS_PAGE_SIZE} of ${CHATS_PAGE_SIZE * 2}+`);

    // Expand jobs to exact 20 boundary: no false "Show more jobs" after reaching 20
    await drawer.showMoreJobs();
    await drawer.showMoreJobs();
    await drawer.showMoreJobs();
    expect(drawer.visibleRecentJobs()).toHaveLength(20);
    expect(drawer.hasMoreRecentJobs()).toBe(false);
    expect(drawer.jobsCountLabel()).toBe('20');
    drawer.showLessJobs();
    expect(drawer.visibleRecentJobs()).toHaveLength(JOBS_PAGE_SIZE);
    expect(drawer.jobsCountLabel()).toBe(`Showing ${JOBS_PAGE_SIZE} of 20`);

    // Session extraction skips job session IDs and empty chats
    const filtered = toUndoableChatSessions(
      [
        { id: 'c1', title: 'A', kind: 'synth', session_id: 'ses-job-0', messages: [] },
        { id: 'c2', title: 'B', kind: 'reader', session_id: '', messages: [{ session_id: 'ses-msg' }] },
      ],
      new Set(['ses-job-0']),
    );
    expect(filtered).toEqual([
      { id: 'c2', title: 'B', kind: 'reader', sessionIds: ['ses-msg'], updatedAt: '' },
    ]);
  });

  it('clears loadingMoreChats when SSE reload supersedes showMoreChats and does not bump count on error', async () => {
    const allChats = Array.from({ length: 12 }, (_, idx) => ({
      id: `chat-${idx}`,
      title: `Chat ${idx}`,
      kind: 'synth',
      session_id: `ses-chat-${idx}`,
      messages: [],
      updated_at: `2026-01-01T00:${String(idx).padStart(2, '0')}:00Z`,
    }));
    let releaseSlowPage!: (res: Response) => void;
    let failNextChatFetch = false;

    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(rawUrl, 'http://127.0.0.1:8765');
      if (u.pathname === '/api/chats') {
        const limit = Number(u.searchParams.get('limit') ?? allChats.length);
        const offset = Number(u.searchParams.get('offset') ?? 0);
        if (failNextChatFetch) {
          failNextChatFetch = false;
          return Promise.resolve(jsonResponse({ error: 'boom' }, 500));
        }
        if (offset > 0) {
          return new Promise<Response>((resolve) => {
            releaseSlowPage = resolve;
          });
        }
        return Promise.resolve(jsonResponse(allChats.slice(offset, offset + limit)));
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        ApiService,
        EventsService,
        ToastService,
        WorkspaceStateService,
      ],
    });
    const drawer = runInInjectionContext(injector, () => new SettingsDrawerComponent());
    const toast = injector.get(ToastService);

    await drawer.loadUndoableChats();
    expect(drawer.visibleChats()).toHaveLength(CHATS_PAGE_SIZE);

    // Start slow showMoreChats, then supersede with SSE loadUndoableChats
    const slowPromise = drawer.showMoreChats();
    expect(drawer.loadingMoreChats()).toBe(true);
    await drawer.loadUndoableChats();
    expect(drawer.loadingMoreChats()).toBe(false);
    releaseSlowPage(jsonResponse(allChats.slice(CHATS_PAGE_SIZE, CHATS_PAGE_SIZE * 2 + 1)));
    await slowPromise;
    expect(drawer.loadingMoreChats()).toBe(false);
    expect(drawer.chatsVisibleCount()).toBe(CHATS_PAGE_SIZE);

    // Failed showMoreChats keeps visible count unchanged and emits an error toast
    failNextChatFetch = true;
    await drawer.showMoreChats();
    expect(drawer.chatsVisibleCount()).toBe(CHATS_PAGE_SIZE);
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('Could not load more chats'))).toBe(true);
  });
});

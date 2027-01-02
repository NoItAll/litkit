import '@angular/compiler';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CheckComponent } from '../features/check/check.component';
import { DeskComponent, claimKindKeyLabel } from '../features/desk/desk.component';
import { PapersComponent } from '../features/papers/papers.component';
import { AgentPromptsCardComponent } from '../shared/agent-prompts-card.component';
import { ChatPanelComponent, groupContextPageChips, isPermissionToolError, isSubagentTool, parsePageSelectionInput, toolDetailTitle } from '../shared/chat-panel.component';
import { SourcePageStageComponent } from '../shared/source-page-stage.component';
import { PDF_ZOOM_STORAGE_KEY, SourceViewerComponent, clampPdfZoom } from '../shared/source-viewer.component';
import { ChatVizCardComponent, type ChatVizEvent } from '../shared/chat-viz-card.component';
import { EvidenceMapComponent } from '../shared/evidence-map.component';
import { computeExportMenuPosition } from '../shared/export-menu.component';
import { JobsListComponent, formatJobLiveEvent } from '../shared/jobs-list.component';
import { RecordFigureComponent } from '../shared/record-figure.component';
import { SourceViewerComponent } from '../shared/source-viewer.component';
import { ApiService } from './api.service';
import { ChatScopePatcher, mergeChatMetadata } from './chat-scope';
import { DocChatController } from './doc-chat';
import { GlobalSearchService } from './global-search.service';
import { saveSynthesizedFinding } from './synthesis';
import {
  FakeDestroyRef,
  baseAngularProviders,
  createTestEffectScheduler,
  installRelativeRequest,
  jsonResponse,
  restoreRequest,
} from './test-harness';
import { PROFILE_FIELD_OPTIONS } from './ui-utils';
import { CheckService } from './check.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { ToastService } from './toast.service';
import { WorkspaceStateService, firstLine, formatJobLabel } from './workspace-state.service';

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

  it('propagates permission_denied on tool events and tracks permission / permission-done lifecycle', () => {
    const fetchMock = vi.fn(async () => jsonResponse({})) as typeof fetch;
    const { events, ws } = createWorkspace(fetchMock);

    // Tool event with permission_denied: true sets explicit stream status & flag
    events.chatEvents$.next({
      chat_id: 'chat-perm',
      seq: 10,
      event: {
        t: 'tool',
        part: 't-deny',
        tool: 'litkit_propose_finding',
        status: 'error',
        title: 'Proposals are disabled for this chat',
        permission_denied: true,
      },
    });
    let st = ws.activeChatStream('chat-perm');
    expect(st?.status).toBe('Permission denied: litkit_propose_finding');
    expect(st?.tools).toHaveLength(1);
    expect(st?.tools[0]).toMatchObject({
      part: 't-deny',
      tool: 'litkit_propose_finding',
      status: 'error',
      title: 'Proposals are disabled for this chat',
      permission_denied: true,
    });

    // Interactive permission wait event upserts perm:<id> entry without redundant "permission (...)" wrapper
    events.chatEvents$.next({
      chat_id: 'chat-perm',
      seq: 11,
      event: {
        t: 'permission',
        id: 'p-1',
        permission: 'external_directory',
        title: 'Read file',
        patterns: ['/etc/hosts', '/tmp/secret'],
      },
    });
    st = ws.activeChatStream('chat-perm');
    expect(st?.status).toBe('Waiting for permission…');
    expect(st?.tools[1]).toEqual({
      part: 'perm:p-1',
      tool: 'Read file: external_directory',
      status: 'waiting',
      title: '/etc/hosts, /tmp/secret',
    });

    // Rejected permission-done marks perm:<id> as error + permission_denied with backend-aligned " - " separator
    events.chatEvents$.next({
      chat_id: 'chat-perm',
      seq: 12,
      event: { t: 'permission-done', id: 'p-1', decision: 'reject' },
    });
    st = ws.activeChatStream('chat-perm');
    expect(st?.status).toBe('Thinking…');
    expect(st?.tools[1]).toMatchObject({
      part: 'perm:p-1',
      status: 'error',
      permission_denied: true,
      title: '/etc/hosts, /tmp/secret - Permission denied (rejected)',
    });

    // Granted permission-done marks perm:<id> as completed
    events.chatEvents$.next({
      chat_id: 'chat-perm',
      seq: 13,
      event: { t: 'permission', id: 'p-2', permission: 'read', title: '', patterns: ['sources/a.md'] },
    });
    events.chatEvents$.next({
      chat_id: 'chat-perm',
      seq: 14,
      event: { t: 'permission-done', id: 'p-2', decision: 'once' },
    });
    st = ws.activeChatStream('chat-perm');
    expect(st?.tools[2]).toMatchObject({
      part: 'perm:p-2',
      tool: 'read',
      status: 'completed',
      permission_denied: false,
      title: 'sources/a.md',
    });

    // Bare permission name 'permission' does not render as 'permission (permission)' and empty decision -> cancelled
    events.chatEvents$.next({
      chat_id: 'chat-perm',
      seq: 15,
      event: { t: 'permission', id: 'p-cancel', permission: 'permission', title: '', patterns: [] },
    });
    st = ws.activeChatStream('chat-perm');
    expect(st?.tools[3]).toEqual({
      part: 'perm:p-cancel',
      tool: 'permission',
      status: 'waiting',
      title: '',
    });
    events.chatEvents$.next({
      chat_id: 'chat-perm',
      seq: 16,
      event: { t: 'permission-done', id: 'p-cancel', decision: '' },
    });
    st = ws.activeChatStream('chat-perm');
    expect(st?.tools[3]).toMatchObject({
      part: 'perm:p-cancel',
      tool: 'permission',
      status: 'cancelled',
      permission_denied: false,
    });

    // Rejected permission-done (accepts 'denied' / 'rejected' / permission_denied flag) without prior permission event
    events.chatEvents$.next({
      chat_id: 'chat-perm',
      seq: 17,
      event: {
        t: 'permission-done',
        id: 'p-3',
        decision: 'denied',
        permission: 'bash',
        title: 'Shell',
        patterns: ['rm -rf /'],
      },
    });
    st = ws.activeChatStream('chat-perm');
    expect(st?.tools[4]).toMatchObject({
      part: 'perm:p-3',
      tool: 'Shell: bash',
      status: 'error',
      permission_denied: true,
      title: 'rm -rf / - Permission denied (rejected)',
    });

    // Subsequent failed tool event for the same tool deduplicates the rejected perm:<id> entry
    events.chatEvents$.next({
      chat_id: 'chat-perm',
      seq: 18,
      event: {
        t: 'tool',
        part: 't-bash',
        tool: 'bash',
        status: 'error',
        title: 'rm -rf / - Permission denied: bash is forbidden',
        permission_denied: true,
      },
    });
    st = ws.activeChatStream('chat-perm');
    expect(st?.tools.some((x) => x.part === 'perm:p-3')).toBe(false);
    expect(st?.tools.filter((x) => x.tool === 'bash' || x.tool === 'Shell: bash')).toHaveLength(1);
    expect(st?.tools.find((x) => x.part === 't-bash')).toMatchObject({
      part: 't-bash',
      tool: 'bash',
      status: 'error',
      permission_denied: true,
    });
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

    // Danger (>=90%) threshold and uncapped pct > 100%
    chatSig.set({ id: 'chat-ctx-1', messages: [{ role: 'user', content: 'Hi' }], context_usage: { tokens: 95000, limit: 100000, model: 'anthropic/claude', estimated: false } });
    expect(panel.contextUsage()?.level).toBe('danger');
    chatSig.set({ id: 'chat-ctx-1', messages: [{ role: 'user', content: 'Hi' }], context_usage: { tokens: 120000, limit: 100000, model: 'anthropic/claude', estimated: false } });
    expect(panel.contextUsage()?.pct).toBe(120);
    expect(panel.contextUsage()?.level).toBe('danger');

    // Post-compaction tokens === 0 uses 'Awaiting next turn' instead of 'Empty chat'
    chatSig.set({
      id: 'chat-ctx-1',
      messages: [{ role: 'user', content: 'Hi' }, { role: 'notice', content: 'Compacted' }],
      context_usage: { tokens: 0, limit: 100000, model: 'anthropic/claude', estimated: false, compacted: true, compacted_at: '2026-12-27T00:00:00Z' },
    });
    expect(panel.contextUsage()?.tokens).toBe(0);
    expect(panel.contextSourceLabel(panel.contextUsage()!)).toBe('Awaiting next turn');

    // Truly empty chat uses 'Empty chat'
    chatSig.set({ id: 'chat-ctx-1', messages: [], context_usage: null });
    expect(panel.contextUsage()?.tokens).toBe(0);
    expect(panel.contextSourceLabel(panel.contextUsage()!)).toBe('Empty chat');

    // Live usage with tokens === 0 does not zero out saved prompt/output breakdown
    chatSig.set({
      id: 'chat-ctx-1',
      messages: [{ role: 'user', content: 'Hi' }],
      context_usage: { tokens: 95000, limit: 100000, model: 'anthropic/claude', input: 80000, output: 15000, cache_read: 5000, estimated: false },
    });
    ws.activeChatStreams.set({
      'chat-ctx-1': {
        running: true,
        textParts: {},
        text: '',
        tools: [],
        usage: { tokens: 0, input: 0, output: 0, cache_read: 0 },
        status: 'Thinking…',
        error: '',
        updatedAt: Date.now(),
      },
    });
    expect(panel.contextUsage()?.tokens).toBe(95000);
    expect(panel.contextUsage()?.input).toBe(80000);
    expect(panel.contextUsage()?.output).toBe(15000);
    expect(panel.contextUsage()?.cacheRead).toBe(5000);
    ws.clearChatStream('chat-ctx-1');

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

    // 3b. Consecutive page runs > 2 collapse into a single range chip (e.g. p. 1-7); 1–2 consecutive pages stay separate
    const fmt = (pg: number) => `p. ${pg}`;
    expect(groupContextPageChips([1], fmt).map((c) => c.label)).toEqual(['p. 1']);
    expect(groupContextPageChips([1, 2], fmt).map((c) => c.label)).toEqual(['p. 1', 'p. 2']);
    expect(groupContextPageChips([1, 2, 3], fmt)).toEqual([{ key: '1-3', label: 'p. 1-3', pages: [1, 2, 3] }]);
    expect(groupContextPageChips([1, 2, 3, 4, 5, 6, 7], fmt)).toEqual([
      { key: '1-7', label: 'p. 1-7', pages: [1, 2, 3, 4, 5, 6, 7] },
    ]);
    expect(groupContextPageChips([1, 2, 4, 5, 6, 7, 10], fmt).map((c) => c.label)).toEqual([
      'p. 1',
      'p. 2',
      'p. 4-7',
      'p. 10',
    ]);
    expect(
      groupContextPageChips([1, 2, 3, 4, 5, 6, 7], (pg) => (pg <= 3 ? `PDF p. ${pg}` : `p. ${pg - 3}`)).map(
        (c) => c.label,
      ),
    ).toEqual(['PDF p. 1-p. 4']);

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
    panel.removeContextPages([3, 6]);
    expect(pageEmits.at(-1)).toEqual([7]);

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
    const pagePopSrc = readFileSync(
      fileURLToPath(new URL('../shared/chat-page-context-popover.component.ts', import.meta.url)),
      'utf-8',
    );
    const wrapIdx = src.indexOf('<div class="messages-wrap">');
    const popIdx = src.indexOf('<lk-chat-page-context-popover');
    const msgIdx = src.indexOf('<div class="messages"');
    const compIdx = src.indexOf('<div class="composer">');
    expect(wrapIdx).toBeGreaterThan(-1);
    expect(popIdx).toBeGreaterThan(wrapIdx);
    expect(popIdx).toBeLessThan(msgIdx);
    expect(msgIdx).toBeLessThan(compIdx);
    expect(src).toMatch(/\.messages-wrap\s*\{[^}]*position:\s*relative;/);
    expect(pagePopSrc).toContain('class="options-popover page-ctx-popover"');
    expect(pagePopSrc).toMatch(/\.page-ctx-popover\s*\{[^}]*top:\s*4px;[^}]*bottom:\s*auto;[^}]*max-height:\s*min\(410px,\s*calc\(100%\s*-\s*8px\)\);/);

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

  it('UI-CHAT-1: reconcileChatFromServer emits chatUpdated and clears syncedChatOverride once chat() catches up', async () => {
    const serverChat: Record<string, unknown> = {
      id: 'chat-rec-1',
      kind: 'reader',
      source_id: 'src-1',
      running: false,
      updated_at: '2026-12-26T10:05:00Z',
      messages: [
        { role: 'user', content: 'Question 1' },
        { role: 'assistant', content: 'Answer 1' },
      ],
    };
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(url, 'http://127.0.0.1:8765').pathname === '/api/chats') {
        return jsonResponse([serverChat]);
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { panel } = createChatPanel();
    const chatSig = signal<Record<string, unknown> | null>({
      id: 'chat-rec-1',
      kind: 'reader',
      source_id: 'src-1',
      running: true,
      updated_at: '2026-12-26T10:00:00Z',
      messages: [{ role: 'user', content: 'Question 1' }],
    });
    Object.defineProperty(panel, 'chat', { value: chatSig });

    const emitted: Record<string, unknown>[] = [];
    panel.chatUpdated.subscribe((c) => {
      emitted.push(c);
      chatSig.set(c);
    });

    await (panel as unknown as { reconcileChatFromServer: (id: string) => Promise<void> }).reconcileChatFromServer(
      'chat-rec-1',
    );

    // Must emit chatUpdated so parent controllers (e.g. DocChatController.busy()) stop seeing stale running: true
    expect(emitted).toHaveLength(1);
    expect(emitted[0]['running']).toBe(false);
    expect(chatSig()?.['running']).toBe(false);

    // Once chat() catches up, syncedChatOverride must be cleared so next-turn optimistic messages are never hidden
    const ov = (panel as unknown as { syncedChatOverride: () => Record<string, unknown> | null }).syncedChatOverride();
    expect(ov).toBeNull();

    // Next-turn optimistic user message (with older updated_at) must be visible in effectiveChat()
    chatSig.set({
      ...serverChat,
      updated_at: '2026-12-26T10:05:00Z',
      messages: [...(serverChat['messages'] as Record<string, unknown>[]), { role: 'user', content: 'Follow-up' }],
    });
    const effMsgs = (panel.effectiveChat()?.['messages'] as Record<string, unknown>[]) ?? [];
    expect(effMsgs).toHaveLength(3);
    expect(effMsgs[2]?.['content']).toBe('Follow-up');

    // Stale in-flight reconcileChatFromServer returning older snapshot must NOT emit chatUpdated or clobber newer/optimistic chat()
    emitted.length = 0;
    await (panel as unknown as { reconcileChatFromServer: (id: string) => Promise<void> }).reconcileChatFromServer(
      'chat-rec-1',
    );
    expect(emitted).toHaveLength(0);
    expect(((panel.effectiveChat()?.['messages'] as Record<string, unknown>[]) ?? []).length).toBe(3);

    // When sending() is true while reconcileChatFromServer resolves, it must NOT emit chatUpdated or clobber optimistic turn
    const sendingSig = signal(true);
    Object.defineProperty(panel, 'sending', { value: sendingSig });
    chatSig.set({
      id: 'chat-rec-1',
      kind: 'reader',
      source_id: 'src-1',
      running: true,
      updated_at: '2026-12-26T10:00:00Z',
      messages: [{ role: 'user', content: 'Optimistic in-flight' }],
    });
    emitted.length = 0;
    await (panel as unknown as { reconcileChatFromServer: (id: string) => Promise<void> }).reconcileChatFromServer(
      'chat-rec-1',
    );
    expect(emitted).toHaveLength(0);
    expect((panel.effectiveChat()?.['messages'] as Record<string, unknown>[])[0]?.['content']).toBe('Optimistic in-flight');
  });

  it('undoChatSession deletes undone turn (user + assistant) on success (including nothing-to-undo) and keeps it on 409 conflict', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const updatedAfterUndo: Record<string, unknown> = {
      id: 'chat-undo-1',
      kind: 'reader',
      source_id: 'src-1',
      updated_at: '2026-12-28T13:00:00Z',
      messages: [
        { role: 'user', content: 'Q1' },
        { role: 'assistant', content: 'A1', session_id: 'ses-1', ts: '2026-12-28T12:59:00Z' },
      ],
    };
    const updatedAfterNoop: Record<string, unknown> = {
      id: 'chat-undo-1',
      kind: 'reader',
      source_id: 'src-1',
      updated_at: '2026-12-28T13:00:00Z',
      messages: [],
    };

    let mode: 'ok' | 'noop' | 'conflict' = 'ok';
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url, 'http://127.0.0.1:8765').pathname;
      if (path.endsWith('/undo')) {
        const rawBody = input instanceof Request ? await input.clone().text() : (init?.body ? String(init.body) : '');
        calls.push({ url: path, body: rawBody ? JSON.parse(rawBody) : null });
        if (mode === 'conflict') {
          return jsonResponse({ error: 'Cannot undo: human modified item' }, 409);
        }
        if (mode === 'noop') {
          return jsonResponse({
            undone_revisions: [],
            reverted_deltas: 0,
            deleted_message: true,
            deleted_user_message: true,
            chat: updatedAfterNoop,
          });
        }
        return jsonResponse({
          undone_revisions: [42],
          reverted_deltas: 2,
          deleted_message: true,
          deleted_user_message: true,
          chat: updatedAfterUndo,
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { panel, toast } = createChatPanel();
    const toastSpy = vi.spyOn(toast, 'show');
    const initialMsgs: Record<string, unknown>[] = [
      { role: 'user', content: 'Q1' },
      { role: 'assistant', content: 'A1', session_id: 'ses-1', ts: '2026-12-28T12:59:00Z' },
      { role: 'user', content: 'Q2' },
      { role: 'assistant', content: 'A2', session_id: 'ses-1', ts: '2026-12-28T13:00:00Z' },
    ];
    const chatSig = signal<Record<string, unknown> | null>({
      id: 'chat-undo-1',
      kind: 'reader',
      source_id: 'src-1',
      updated_at: '2026-12-28T13:00:00Z',
      messages: initialMsgs,
    });
    Object.defineProperty(panel, 'chat', { value: chatSig });

    const emitted: Record<string, unknown>[] = [];
    panel.chatUpdated.subscribe((c) => {
      emitted.push(c);
      chatSig.set(c);
    });

    // 1. Conflict (409): neither message is deleted
    mode = 'conflict';
    await panel.undoChatSession(initialMsgs[3], 3);
    expect(calls[0].url).toBe('/api/chats/chat-undo-1/messages/3/undo');
    expect(calls[0].body).toEqual({ expected_ts: '2026-12-28T13:00:00Z', expected_session_id: 'ses-1' });
    expect(emitted).toHaveLength(0);
    expect(panel.messages()).toHaveLength(4);
    expect(toastSpy).toHaveBeenLastCalledWith('Cannot undo: human modified item', 'error');

    // 2. Success with revisions undone: turn (Q2 + A2) deleted and chatUpdated emitted
    mode = 'ok';
    await panel.undoChatSession(initialMsgs[3], 3);
    expect(emitted).toHaveLength(1);
    expect(panel.messages()).toHaveLength(2);
    expect(toastSpy).toHaveBeenLastCalledWith('Chat changes undone', 'success');

    // 3. Nothing to undo: still succeeds and deletes turn (Q1 + A1) even with identical updated_at
    mode = 'noop';
    await panel.undoChatSession(panel.messages()[1], 1);
    expect(calls[2].url).toBe('/api/chats/chat-undo-1/messages/1/undo');
    expect(emitted).toHaveLength(2);
    expect(panel.messages()).toHaveLength(0);
    expect(toastSpy).toHaveBeenLastCalledWith('Messages removed (no recorded changes to undo)', 'success');
  });

  it('detects permission tool errors via explicit flag and fallback titles without false positives, formats titles, and counts persisted & live errors', async () => {
    // Explicit boolean permission_denied flag (both true and false override regex)
    expect(isPermissionToolError({ tool: 'bash', status: 'error', title: 'blocked', permission_denied: true })).toBe(true);
    expect(isPermissionToolError({ part: 't1', tool: 'skill', status: 'error', title: '', permission_denied: true })).toBe(true);
    expect(isPermissionToolError({ tool: 'read', status: 'error', title: 'Permission denied: read-only', permission_denied: false })).toBe(false);

    // Fallback title matching for legacy/persisted error entries synced with backend
    for (const title of [
      'Permission denied: skill',
      'permission.rejected by policy',
      'Action is not permitted in this scope',
      'Agent is not allowed to write files',
      'Permissions do not allow this call',
      'HTTP 403 Forbidden',
      'Proposals are disabled in this chat',
      'Workspace is read-only',
      'Cannot modify human-owned record',
      'Unverified OpenCode session header',
      'Path outside the allowed sources directory',
      'Path outside active scope',
      'Library search is disabled for this chat',
      'Tool is disabled when library search is off',
      'Research library access is off',
      'Reader chat can only inspect this source',
      'Chat session is no longer registered',
      'AI annotations and review notes are disabled',
      'Manuscripts are restricted to manuscript workspace',
      'Manuscript chat cannot modify research records',
      'Use verify --manuscript for manuscripts',
    ]) {
      expect(isPermissionToolError({ tool: 'x', status: 'error', title })).toBe(true);
    }

    // No false positives on manuscript filenames/errors, tool arguments before separator, or non-error tools
    expect(isPermissionToolError({ tool: 'litkit_source_get', status: 'error', title: 'manuscript not found' })).toBe(false);
    expect(isPermissionToolError({ tool: 'litkit_read_page', status: 'error', title: 'manuscript-draft.pdf - page 99 out of range' })).toBe(false);
    expect(isPermissionToolError({ tool: 'litkit_search', status: 'error', title: 'read-only-notes.md - timeout waiting for index' })).toBe(false);
    expect(isPermissionToolError({ tool: 'litkit_viz_get', status: 'error', title: 'visualization not found: foo' })).toBe(false);
    expect(isPermissionToolError({ tool: 'small-reader', status: 'error', title: 'Full-source brief failed: OOM' })).toBe(false);
    expect(isPermissionToolError({ tool: 'litkit_search', status: 'completed', title: 'manuscript read-only query' })).toBe(false);
    expect(isPermissionToolError(null)).toBe(false);

    // toolDetailTitle strips redundant "Permission denied" prefixes when isPermErr is true
    expect(toolDetailTitle({ title: 'Permission denied: Proposals are disabled' }, true)).toBe('Proposals are disabled');
    expect(toolDetailTitle({ title: 'sources/a.md - Permission denied: read-only' }, true)).toBe('sources/a.md - read-only');
    expect(toolDetailTitle({ title: 'Permission denied (rejected)' }, true)).toBe('rejected by user');
    expect(toolDetailTitle({ title: 'Permission denied' }, true)).toBe('rejected by user');
    expect(toolDetailTitle({ title: '/etc/hosts - Permission denied (rejected)' }, true)).toBe('/etc/hosts - rejected by user');
    expect(toolDetailTitle({ title: '' }, true)).toBe('');
    expect(toolDetailTitle({ title: 'Permission denied: raw' }, false)).toBe('Permission denied: raw');

    // Counts on persisted messages & live streams (including waiting permission count)
    const { panel, events } = createChatPanel();
    const chatSig = signal<Record<string, unknown> | null>({ id: 'chat-perm-ui', messages: [] });
    Object.defineProperty(panel, 'chat', { value: chatSig });

    const persistedMsg = {
      role: 'assistant',
      content: 'Could not run that tool.',
      tools: [
        { tool: 'litkit_search', status: 'completed', title: 'ok' },
        { tool: 'litkit_viz_get', status: 'error', title: 'visualization not found: foo' },
        { tool: 'skill', status: 'error', title: 'Permission denied: skill' },
        { tool: 'litkit_propose', status: 'error', title: 'disabled', permission_denied: true },
      ],
    };
    expect(panel.msgPermissionErrorCount(persistedMsg)).toBe(2);
    expect(panel.msgFailedToolCount(persistedMsg)).toBe(3);

    events.chatEvents$.next({
      chat_id: 'chat-perm-ui',
      seq: 2001,
      event: { t: 'tool', part: 'a', tool: 'litkit_viz_get', status: 'error', title: 'visualization not found: bar' },
    });
    expect(panel.streamPermissionErrorCount()).toBe(0);
    expect(panel.streamFailedToolCount()).toBe(1);
    expect(panel.streamWaitingPermCount()).toBe(0);

    events.chatEvents$.next({
      chat_id: 'chat-perm-ui',
      seq: 2002,
      event: { t: 'permission', id: 'perm-x', permission: 'skill', title: 'Skill', patterns: ['read'] },
    });
    expect(panel.streamWaitingPermCount()).toBe(1);

    events.chatEvents$.next({
      chat_id: 'chat-perm-ui',
      seq: 2003,
      event: { t: 'permission-done', id: 'perm-x', decision: 'reject' },
    });
    expect(panel.streamWaitingPermCount()).toBe(0);
    expect(panel.streamPermissionErrorCount()).toBe(1);
    expect(panel.streamFailedToolCount()).toBe(2);

    // Template renders consistent auto-open, independent otherFailCount, clean pills, waiting badge, and chat-scoped tracking
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const msgListSrc = readFileSync(
      fileURLToPath(new URL('../shared/chat-message-list.component.ts', import.meta.url)),
      'utf-8',
    );
    const toolTraceSrc = readFileSync(
      fileURLToPath(new URL('../shared/chat-tool-trace.component.ts', import.meta.url)),
      'utf-8',
    );
    const ctxPopSrc = readFileSync(
      fileURLToPath(new URL('../shared/chat-context-popover.component.ts', import.meta.url)),
      'utf-8',
    );
    expect(msgListSrc).toContain("@for (m of messages(); track chatId() + ':' + $index)");
    expect(msgListSrc).toContain('<lk-chat-tool-trace [tools]="msgTools(m)" [live]="false" />');
    expect(msgListSrc).toContain('<lk-chat-tool-trace [tools]="streamTools()" [live]="true" />');
    expect(msgListSrc).toContain('[markdown]="isVizMsg ? stripVizCommandText(userContent) : userContent"');
    expect(msgListSrc).toContain('[preserveLineBreaks]="true"');
    expect(msgListSrc).toContain('<lk-safe-markdown [markdown]="String(m[\'content\'] || \'\')" [renderMermaid]="true" />');
    expect(msgListSrc).toContain('<lk-safe-markdown [markdown]="streamText()" [renderMermaid]="true" [streaming]="true" />');
    expect(toolTraceSrc).toContain('[class.has-perm-error]="permCount > 0"');
    expect(toolTraceSrc).toContain("[attr.open]=\"permCount > 0 || (live() && waitCount > 0) ? '' : null\"");
    expect(toolTraceSrc).toContain('class="tool-perm-summary"');
    expect(toolTraceSrc).not.toContain('<span class="tool-perm-summary">· ');
    expect(toolTraceSrc).toContain('class="tool-wait-summary"');
    expect(toolTraceSrc).toContain('@if (otherFailCount > 0)');
    expect(toolTraceSrc).toContain('class="tool-perm-tag"');
    expect(toolTraceSrc).toContain('class="tool-perm-detail"');
    expect(toolTraceSrc).toContain('class="tool-wait-tag"');
    expect(ctxPopSrc).toContain("{{ cu.estimated && cu.tokens > 0 ? '~' : '' }}");
  });

  it('groups slash modes, subagents, and commands, maps keyboard indices, and identifies subagent prompts/tools', () => {
    const { panel } = createChatPanel();
    const modeSig = signal<'reader' | 'synth' | 'manuscript'>('synth');
    const chatSig = signal<Record<string, unknown> | null>({ id: 'chat-slash-1', session_id: 'ses-1', messages: [] });
    Object.defineProperty(panel, 'mode', { value: modeSig });
    Object.defineProperty(panel, 'chat', { value: chatSig });

    const groups = panel.groupedSlashModes();
    expect(groups.map((g) => g.label)).toEqual(['Discussion modes', 'Subagents', 'Commands']);
    expect(groups.flatMap((g) => g.items.map((e) => e.flatIndex))).toEqual(panel.slashModes().map((_, i) => i));

    modeSig.set('manuscript');
    expect(panel.groupedSlashModes().map((g) => g.label)).toEqual(['Discussion modes', 'Subagents', 'Commands']);
    expect(panel.isVizCommandText('/viz Plot')).toBe(true);
    expect(panel.stripVizCommandText('/viz Plot')).toBe('Plot');
    modeSig.set('synth');

    panel.onDraftInput('/subagent');
    expect(panel.filteredSlashModes().map((o) => o.key)).toEqual(['viz']);
    panel.onDraftInput('/visualizer');
    expect(panel.filteredSlashModes().map((o) => o.key)).toEqual(['viz']);
    panel.onDraftInput('/command');
    expect(panel.filteredSlashModes().map((o) => o.key)).toEqual(['compact']);

    const keyEv = (key: string) =>
      ({ key, shiftKey: false, isComposing: false, keyCode: 0, preventDefault: vi.fn(), stopPropagation: vi.fn() }) as unknown as KeyboardEvent;
    panel.onDraftInput('/');
    for (let i = 0; i < 5; i++) panel.onKeydown(keyEv('ArrowDown'));
    expect(panel.filteredSlashModes()[panel.slashIndex()].key).toBe('viz');
    panel.onKeydown(keyEv('Enter'));
    expect(panel.draft()).toBe('/viz ');

    expect(panel.isVizCommandText('/viz Plot effect sizes')).toBe(true);
    expect(panel.stripVizCommandText('/viz Plot effect sizes')).toBe('Plot effect sizes');
    expect(isSubagentTool({ tool: 'visualizer: litkit_viz_save', status: 'completed' })).toBe(true);
    expect(isSubagentTool({ tool: 'small-reader', status: 'completed' })).toBe(true);
    expect(isSubagentTool({ tool: 'litkit_search', status: 'completed' })).toBe(false);
  });

  it('JobsListComponent formats permission live events and surfaces permission warning badge on job rows', async () => {
    expect(formatJobLiveEvent({ t: 'permission', permission: 'bash' })).toEqual({
      msg: 'Waiting for permission…',
      clear: false,
    });
    expect(formatJobLiveEvent({ t: 'permission-done', decision: 'reject' })).toEqual({
      msg: 'Permission denied',
      clear: false,
    });
    expect(formatJobLiveEvent({ t: 'permission-done', decision: 'denied' })).toEqual({
      msg: 'Permission denied',
      clear: false,
    });
    expect(formatJobLiveEvent({ t: 'permission-done', decision: 'once' })).toEqual({
      msg: '',
      clear: true,
    });
    expect(
      formatJobLiveEvent({ t: 'tool', tool: 'litkit_propose', status: 'error', permission_denied: true }),
    ).toEqual({
      msg: 'litkit_propose (permission denied)',
      clear: false,
    });
    expect(formatJobLiveEvent({ t: 'tool', tool: 'litkit_search', status: 'running' })).toEqual({
      msg: 'litkit_search (running)',
      clear: false,
    });

    const api = new ApiService();
    const toast = new ToastService();
    const jobsList = runInInjectionContext(
      Injector.create({
        providers: [
          { provide: ApiService, useValue: api },
          { provide: ToastService, useValue: toast },
        ],
      }),
      () => new JobsListComponent(),
    );
    const jobWithPerm = {
      id: 'j-perm',
      cmd: 'read',
      status: 'done',
      tools: [
        { tool: 'litkit_search', status: 'completed', title: 'ok' },
        { tool: 'skill', status: 'error', title: 'Permission denied: skill', permission_denied: true },
        { tool: 'litkit_read_page', status: 'error', title: 'manuscript-draft.pdf - page 99 out of range' },
      ],
    };
    expect(jobsList.jobPermissionErrors(jobWithPerm)).toHaveLength(1);
    expect(jobsList.jobPermissionTooltip(jobWithPerm)).toBe('skill: Permission denied: skill');
    expect(jobsList.jobPermissionErrors({ id: 'j-clean', cmd: 'lint', status: 'done', tools: [] })).toHaveLength(0);

    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const jobsSrc = readFileSync(
      fileURLToPath(new URL('../shared/jobs-list.component.ts', import.meta.url)),
      'utf-8',
    );
    expect(jobsSrc).toContain('class="chip perm-err-chip"');
    expect(jobsSrc).toContain('[title]="jobPermissionTooltip(j)"');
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

  it('defaults extractMode to full and uses Secondary LLM for ALL Extract modes when small_model is configured', () => {
    const { comp, ws } = createPapers(vi.fn(async () => jsonResponse([])) as typeof fetch);
    ws.settings.set({ default_model: 'anthropic/claude-sonnet', small_model: 'litellm/mock-fast' });
    const paper = { id: 's1', slug: 'paper-1', kind: 'paper' };
    const transcript = { id: 's2', slug: 'iv-1', kind: 'transcript' };

    // Extract mode defaults to full
    expect(comp.extractMode()).toBe('full');

    // Normal extraction uses Secondary LLM
    comp.extractFor.set(false);
    comp.extractOnly.set(new Set(['findings']));
    expect(comp.extractModelPlaceholder(paper)).toBe('Secondary (mock-fast)');

    // Critique on paper and transcript also uses Secondary LLM
    comp.extractOnly.set(new Set(['findings', 'critique']));
    expect(comp.extractModelPlaceholder(paper)).toBe('Secondary (mock-fast)');
    expect(comp.extractKeys(transcript)).toContain('critique');
    expect(comp.extractModelPlaceholder(transcript)).toBe('Secondary (mock-fast)');

    // For-a-question mode also defaults to Secondary LLM when configured
    comp.extractFor.set(true);
    expect(comp.extractModelPlaceholder(paper)).toBe('Secondary (mock-fast)');
    expect(comp.extractModelPlaceholder(transcript)).toBe('Secondary (mock-fast)');

    // Falls back to Primary LLM when small_model is blank
    ws.settings.set({ default_model: 'anthropic/claude-sonnet', small_model: '' });
    expect(comp.extractModelPlaceholder(paper)).toBe('Primary (claude-sonnet)');

    // Falls back to OpenCode default model when settings.default_model is blank
    ws.settings.set({ default_model: '', small_model: '' });
    ws.agentStatus.set({ check: { ok: true }, default_model: { id: 'openai/gpt-5' }, models: [] });
    expect(comp.extractModelPlaceholder(paper)).toBe('Primary (gpt-5)');

    ws.agentStatus.set({ check: { ok: true }, models: [] });
    expect(comp.extractModelPlaceholder(paper)).toBe('Primary (OpenCode default)');
  });

  it('keeps Extract targets and +Claim kinds 100% consistent for papers & transcripts, excludes models/explanation/process, and auto-ticks inline custom types in Extract', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = req ? req.url : typeof input === 'string' ? input : String(input);
      const method = (req ? req.method : (init?.method ?? 'GET')).toUpperCase();
      if (method === 'PATCH' && url.includes('/api/settings')) {
        const body = req ? (await req.clone().json()) : JSON.parse(String(init?.body ?? '{}'));
        return jsonResponse({ custom_claim_types: body['custom_claim_types'] ?? [] });
      }
      return jsonResponse([]);
    }) as typeof fetch;

    const { comp, ws, toast } = createPapers(fetchMock);
    ws.settings.set({
      custom_claim_types: [
        { slug: 'architecture', label: 'Architecture', description: 'Software or system architecture described in the paper.' },
      ],
    });
    const paper = { id: 's1', slug: 'paper-1', kind: 'paper' };
    const transcript = { id: 's2', slug: 'iv-1', kind: 'transcript' };

    expect(comp.extractOnly().has('critique')).toBe(true);

    // Paper: Extract and +Claim have identical length, order, and custom types; NO models/explanation/process
    const paperExtract = comp.extractTargets(paper);
    const paperClaim = comp.claimKindOptions(paper);
    expect(paperExtract.map((t) => t.key)).toEqual([
      'paper_rqs', 'findings', 'cited', 'questions', 'limitations',
      'assumptions', 'future_work', 'definitions', 'methods', 'profile', 'critique',
      'custom:architecture',
    ]);
    expect(paperClaim.map((c) => c.kind)).toEqual([
      'paper_rq', 'finding', 'cited', 'question', 'limitation',
      'assumption', 'future-work', 'definition', 'method', 'profile', 'critique',
      'custom:architecture',
    ]);
    expect(paperExtract.some((t) => t.key === 'models')).toBe(false);
    expect(paperClaim.some((c) => c.kind === ('explanation' as string) || c.kind === ('process' as string))).toBe(false);
    expect(paperExtract.find((t) => t.key === 'critique')?.hint).not.toContain('Primary LLM');

    // Transcript: same paper-only entries filtered out in both Extract and +Claim
    const trExtract = comp.extractTargets(transcript);
    const trClaim = comp.claimKindOptions(transcript);
    expect(trExtract.map((t) => t.key)).toEqual([
      'findings', 'questions', 'assumptions', 'future_work', 'definitions', 'critique', 'custom:architecture',
    ]);
    expect(trClaim.map((c) => c.kind)).toEqual([
      'finding', 'question', 'assumption', 'future-work', 'definition', 'critique', 'custom:architecture',
    ]);

    // Every kind has a distinct hint
    const hints = paperClaim.map((c) => comp.claimHint(c.kind));
    expect(new Set(hints).size).toBe(paperClaim.length);
    expect(comp.claimHint('custom:architecture')).toBe('Software or system architecture described in the paper.');

    // Inline + Custom type in Extract auto-ticks the new custom type, closes form, and toasts
    comp.toggleExtractAddCustomType();
    expect(comp.extractAddingCustomType()).toBe(true);
    comp.extractNewCustomTypeName = 'Benchmark';
    comp.extractNewCustomTypeDesc = 'Evaluation benchmark or dataset.';
    await comp.saveExtractInlineCustomType();
    expect(comp.extractAddingCustomType()).toBe(false);
    expect(comp.extractOnly().has('custom:benchmark')).toBe(true);
    expect(comp.extractTargets(paper).some((t) => t.key === 'custom:benchmark')).toBe(true);
    expect(toast.toasts().some((t) => t.kind === 'success' && t.message.includes('Benchmark'))).toBe(true);

    // extractDefaults normalizes future-work -> future_work, expands claims, and drops legacy models
    ws.settings.set({
      ...ws.settings(),
      extract_defaults: ['claims', 'future-work', 'models', 'assumptions'],
    });
    const priv = comp as unknown as { extractDefaults: () => string[] };
    expect(priv.extractDefaults()).toEqual(['findings', 'cited', 'future_work', 'assumptions']);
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

  it('uses canonical PROFILE_FIELD_OPTIONS and preserves smallModelTouchedChatId during pick-then-reset race', async () => {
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

    // Rapid pick -> reset: serialized per chat so reset waits for pick to settle before dispatching
    const pPick = comp.docChat.onSmallModelChange('litellm/mock-fast');
    const pReset = comp.docChat.onSmallModelChange('');
    await new Promise((r) => setTimeout(r, 0));
    expect(patchResolvers).toHaveLength(1);

    // Superseded pick PATCH resolves first -> must NOT clear smallModelTouchedChatId, and advances queue to reset PATCH
    patchResolvers[0](jsonResponse({ id: 'rchat-race', source_id: 's1', scope: { small_model: 'litellm/mock-fast' }, messages: [] }));
    await pPick;
    await new Promise((r) => setTimeout(r, 0));
    expect(patchResolvers).toHaveLength(2);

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

  it('UI-CHECK-1: resets busy and surfaces error toasts/loadError when saveEdit, verdict, or load throw network errors', async () => {
    (globalThis as Record<string, unknown>)['document'] = {
      querySelector: vi.fn(() => null),
    };
    const throwingFetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    const { comp, toast } = createCheck(throwingFetch, { items: 'fn-1,fn-2' });
    const toastSpy = vi.spyOn(toast, 'show');
    comp.item.set({ id: 'fn-1', statement: 'Original', current_sig: 'sig-1', objections: [] });

    // 1. saveEdit network failure must reset busy() to false and show error toast
    comp.draft = 'Edited text';
    await expect(comp.saveEdit()).resolves.toBeUndefined();
    expect(comp.busy()).toBe(false);
    expect(toastSpy).toHaveBeenCalledWith('Failed to fetch', 'error');

    // 2. approve()/verdict() network failure must reset busy() to false and show error toast
    toastSpy.mockClear();
    await expect(comp.approve()).resolves.toBeUndefined();
    expect(comp.busy()).toBe(false);
    expect(toastSpy).toHaveBeenCalledWith('Failed to fetch', 'error');

    // 3. load() network failure must set loadError (not leave infinite spinner) and show error toast
    toastSpy.mockClear();
    await expect((comp as unknown as { load: (id: string) => Promise<void> }).load('fn-1')).resolves.toBeUndefined();
    expect(comp.loadError()).toBe('Failed to fetch');
    expect(toastSpy).toHaveBeenCalledWith('Failed to fetch', 'error');

    // 4. Stale load() rejection after a newer load starts must not overwrite loadError
    let rejectFirst!: (err: unknown) => void;
    let callNum = 0;
    const raceFetch = vi.fn(async () => {
      callNum += 1;
      if (callNum === 1) {
        return new Promise<Response>((_, reject) => {
          rejectFirst = reject;
        });
      }
      return jsonResponse({ id: 'fn-2', statement: 'Loaded ok', quotes: [], relations: [], objections: [] });
    }) as typeof fetch;
    const race = createCheck(raceFetch, { items: 'fn-1,fn-2' });
    const raceToastSpy = vi.spyOn(race.toast, 'show');
    const p1 = (race.comp as unknown as { load: (id: string) => Promise<void> }).load('fn-1');
    const p2 = (race.comp as unknown as { load: (id: string) => Promise<void> }).load('fn-2');
    await p2;
    rejectFirst(new TypeError('stale network failure'));
    await p1;
    expect(race.comp.loadError()).toBe('');
    expect(race.comp.item()?.['id']).toBe('fn-2');
    expect(raceToastSpy).not.toHaveBeenCalled();
  });

  it('UI2-7: guards goToIndex when busy, records verdict outcome against verified id without wrong advance, and holds busy across saveEdit -> verdict', async () => {
    let resolveCheck!: (res: Response) => void;
    let resolvePatch!: (res: Response) => void;
    let busyObservedBetweenPatchAndCheck: boolean | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (req.method === 'PATCH' && url.includes('/api/knowledge/items/')) {
        return await new Promise<Response>((resolve) => {
          resolvePatch = resolve;
        });
      }
      if (req.method === 'POST' && url.endsWith('/check')) {
        busyObservedBetweenPatchAndCheck = comp.busy();
        return await new Promise<Response>((resolve) => {
          resolveCheck = resolve;
        });
      }
      return jsonResponse({ id: 'fn-1', statement: 'Claim 1', current_sig: 's1', quotes: [], relations: [], objections: [] });
    }) as unknown as typeof fetch;

    const { comp } = createCheck(fetchMock, { items: 'fn-1,fn-2,fn-3' });
    comp.item.set({ id: 'fn-1', statement: 'Claim 1', current_sig: 's1', objections: [] });

    // 1. goToIndex must be ignored while verdict() is in-flight
    const approveP = comp.approve();
    expect(comp.busy()).toBe(true);
    comp.goToIndex(2);
    expect(comp.index()).toBe(0);

    // If index somehow moved externally before verdict resolves, verdict must still record outcomes['fn-1']
    // and NOT overwrite outcomes['fn-2'] or advance past index 1
    await new Promise((r) => setTimeout(r, 0));
    comp.index.set(1);
    resolveCheck(jsonResponse({ ok: true }));
    await approveP;
    expect(comp.outcomes()['fn-1']).toBe('approved');
    expect(comp.outcomes()['fn-2']).toBeUndefined();
    expect(comp.index()).toBe(1);
    expect(comp.busy()).toBe(false);

    // 2. saveEdit() must keep busy() true continuously across PATCH -> POST /check (never drop busy in between)
    const busyDrops: boolean[] = [];
    comp.index.set(0);
    comp.item.set({ id: 'fn-1', statement: 'Claim 1', current_sig: 's1', objections: [] });
    comp.draft = 'Edited claim 1';
    busyObservedBetweenPatchAndCheck = null;
    const editP = comp.saveEdit();
    expect(comp.busy()).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    resolvePatch(jsonResponse({ id: 'fn-1', statement: 'Edited claim 1', current_sig: 's2' }));
    await new Promise((r) => setTimeout(r, 0));
    busyDrops.push(comp.busy());
    resolveCheck(jsonResponse({ ok: true }));
    await editP;
    expect(busyObservedBetweenPatchAndCheck).toBe(true);
    expect(busyDrops).toEqual([true]);
    expect(comp.outcomes()['fn-1']).toBe('edited');
    expect(comp.index()).toBe(1);
    expect(comp.busy()).toBe(false);
  });

  it('prevents passage flex-shrink overlap and supports resizable split handle in CheckComponent', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(fileURLToPath(new URL('../features/check/check.component.ts', import.meta.url)), 'utf-8');
    expect(src).toContain('<lk-split-handle');
    expect(src).toContain('.check-right-scroll > * { flex: 0 0 auto; }');
    expect(src).toContain('.check-actions-bar');
    const passageBlock = src.slice(src.indexOf('.passage {'), src.indexOf('.passage.active'));
    expect(passageBlock).toContain('flex: 0 0 auto;');
    expect(passageBlock).toContain('min-height: auto;');
    expect(passageBlock).toContain('align-items: stretch;');
    expect(passageBlock).toContain('justify-content: flex-start;');
    expect(passageBlock).toContain('overflow-wrap: anywhere;');

    const { comp } = createCheck(vi.fn(async () => jsonResponse({})) as typeof fetch);
    expect(comp.leftPanePct()).toBe(60);
    comp.leftPanePct.set(48);
    expect(comp.leftPanePct()).toBe(48);
  });
});

describe('ChatScopePatcher — serialized optimistic scope updates & safe rollbacks', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    installRelativeRequest();
  });

  afterEach(() => {
    restoreRequest();
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('serializes A -> B -> C per chat, coalesces superseded queued writes, preserves messages post-turn, and rolls back only live keys', async () => {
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

    const syncSmallModel = (revertedScope: Record<string, unknown>, revertedKeys: readonly string[]) => {
      if (revertedKeys.includes('small_model')) {
        smallModelSig.set(String(revertedScope['small_model'] ?? ''));
      }
    };

    // Rapid A -> B -> C picks on small_model
    smallModelSig.set('provider/model-a');
    const pA = patcher.patchScope({
      patch: { small_model: 'provider/model-a' },
      errorMessage: 'Could not save secondary model',
      rollbackSignals: syncSmallModel,
    });
    smallModelSig.set('provider/model-b');
    const pB = patcher.patchScope({
      patch: { small_model: 'provider/model-b' },
      errorMessage: 'Could not save secondary model',
      rollbackSignals: syncSmallModel,
    });
    smallModelSig.set('provider/model-c');
    const pC = patcher.patchScope({
      patch: { small_model: 'provider/model-c' },
      errorMessage: 'Could not save secondary model',
      rollbackSignals: syncSmallModel,
    });

    // Optimistically synced to BOTH activeChat and chatList immediately
    expect((activeChat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-c');
    expect((chatList()[0]['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-c');

    // Simulate a fast chat turn completing while PATCH A is in flight
    activeChat.update((c) => ({
      ...c!,
      messages: [...(c!['messages'] as unknown[]), { role: 'assistant', content: 'reply-1' }],
    }));

    // Strict serialization: ONLY PATCH A is on the wire until A settles
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(1);
    expect((pending[0].body['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-a');

    // Stale A fails (500) -> superseded by C so returns false without rolling back or toasting;
    // intermediate queued B is coalesced/skipped and C dispatches next!
    pending[0].resolve(jsonResponse({ error: 'stale failure' }, 500));
    expect(await pA).toBe(false);
    expect(await pB).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(2);
    expect((pending[1].body['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-c');
    expect(toast.toasts()).toHaveLength(0);

    // Resolve C with stale server messages -> live post-turn messages are NOT clobbered
    pending[1].resolve(
      jsonResponse({
        id: 'c1',
        scope: { search_library: false, small_model: 'provider/model-c' },
        messages: [{ role: 'user', content: 'm1' }],
      }),
    );
    expect(await pC).toBe(true);
    expect((activeChat()?.['messages'] as unknown[]).length).toBe(2);
    expect((activeChat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-c');
    expect(smallModelSig()).toBe('provider/model-c');

    // Superseded 200 OK response also returns false, coalesces intermediate d-mid, does not clobber optimistic d2, and advances to d2
    const pD1 = patcher.patchScope({ patch: { small_model: 'provider/model-d1' }, errorMessage: 'err' });
    const pDMid = patcher.patchScope({ patch: { small_model: 'provider/model-d-mid' }, errorMessage: 'err' });
    const pD2 = patcher.patchScope({ patch: { small_model: 'provider/model-d2' }, errorMessage: 'err' });
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(3);
    pending[2].resolve(jsonResponse({ id: 'c1', scope: { search_library: false, small_model: 'provider/model-d1' } }));
    expect(await pD1).toBe(false);
    expect(await pDMid).toBe(false);
    expect((activeChat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-d2');
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(4);
    expect((pending[3].body['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-d2');
    pending[3].resolve(jsonResponse({ id: 'c1', scope: { search_library: false, small_model: 'provider/model-d2' } }));
    expect(await pD2).toBe(true);
    expect((activeChat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-d2');

    // Disjoint keys: A fails while B is queued -> A rolls back ONLY its key + signal + toast immediately, and B sends clean committed state + B's key
    smallModelSig.set('bad/model-disjoint');
    const pDisjointFail = patcher.patchScope({
      patch: { small_model: 'bad/model-disjoint' },
      errorMessage: 'Could not save secondary model',
      rollbackSignals: syncSmallModel,
    });
    const pDisjointOk = patcher.patchScope({
      patch: { include_current_page: true },
      errorMessage: 'Could not save page context',
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(5);
    pending[4].resolve(jsonResponse({ error: 'bad model' }, 400));
    expect(await pDisjointFail).toBe(false);
    expect(smallModelSig()).toBe('provider/model-d2');
    expect((activeChat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-d2');
    expect((activeChat()?.['scope'] as Record<string, unknown>)['include_current_page']).toBe(true);
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('bad model'))).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(6);
    expect(pending[5].body['scope']).toEqual({
      search_library: false,
      small_model: 'provider/model-d2',
      include_current_page: true,
    });
    pending[5].resolve(
      jsonResponse({
        id: 'c1',
        scope: { search_library: false, small_model: 'provider/model-d2', include_current_page: true },
      }),
    );
    expect(await pDisjointOk).toBe(true);
    expect((activeChat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-d2');
    expect((activeChat()?.['scope'] as Record<string, unknown>)['include_current_page']).toBe(true);

    // Double failure on same key rolls back to last server-confirmed value (never an uncommitted failed intermediate)
    toast.toasts.set([]);
    smallModelSig.set('bad/1');
    const pFail1 = patcher.patchScope({
      patch: { small_model: 'bad/1' },
      errorMessage: 'err1',
      rollbackSignals: syncSmallModel,
    });
    smallModelSig.set('bad/2');
    const pFail2 = patcher.patchScope({
      patch: { small_model: 'bad/2' },
      errorMessage: 'Could not save secondary model',
      rollbackSignals: syncSmallModel,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(7);
    pending[6].resolve(jsonResponse({ error: 'fail 1' }, 400));
    expect(await pFail1).toBe(false);
    expect(toast.toasts()).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(8);
    // Concurrent external mutation on untouched scope key + messages while pFail2 is in flight
    activeChat.update((c) => ({
      ...c!,
      scope: { ...(c!['scope'] as Record<string, unknown>), search_library: true },
      messages: [...(c!['messages'] as unknown[]), { role: 'user', content: 'm2' }],
    }));
    pending[7].resolve(jsonResponse({ error: 'invalid model' }, 400));
    expect(await pFail2).toBe(false);

    expect(smallModelSig()).toBe('provider/model-d2');
    expect((activeChat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('provider/model-d2');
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

  it('ChatScopePatcher & DocChatController handle double/coalesced signal rollback, partial key overlap, external mutations, disjoint normalization, and sync PATCH throws', async () => {
    const pending: Array<{ body: Record<string, unknown>; resolve: (res: Response) => void }> = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      return (req ? req.clone().text() : Promise.resolve(String(init?.body ?? '{}'))).then(
        (text) =>
          new Promise<Response>((resolve) => {
            pending.push({ body: JSON.parse(text) as Record<string, unknown>, resolve });
          }),
      );
    }) as typeof fetch;

    const api = new ApiService();
    const toast = new ToastService();
    const docChat = new DocChatController({
      mode: 'reader',
      titlePrefix: 'Reader:',
      api,
      toast,
      ws: { online: signal(true), queuedChatMessages: () => [], setChatQueuePaused: () => {}, setChatError: () => {} } as unknown as WorkspaceStateService,
      getContextKey: () => 'src-1',
      getTargetSource: () => ({ id: 'src-1', slug: 's1', title: 'S1' }),
      getReaderContext: () => ({ page: 1, section: '' }),
      quoteSelectionInContent: false,
      linkedRefsWhenLibraryOff: 'viz-only',
      contextPagesMode: 'flat',
      turnErrorFallback: 'turn failed',
    });

    const baseChat: Record<string, unknown> = {
      id: 'c-edge',
      source_id: 'src-1',
      scope: { search_library: false, small_model: 'persisted/model' },
      messages: [],
    };
    docChat.chats.set([baseChat]);
    docChat.activateChat(baseChat);

    // 1. Real DocChatController double failure: UI signal rolls back to server-confirmed 'persisted/model' (NOT 'bad/1')
    const pBad1 = docChat.onSmallModelChange('bad/1');
    const pBad2 = docChat.onSmallModelChange('bad/2');
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(1);
    pending[0].resolve(jsonResponse({ error: 'bad 1' }, 400));
    await pBad1;
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(2);
    pending[1].resolve(jsonResponse({ error: 'bad 2' }, 400));
    await pBad2;
    expect(docChat.smallModel()).toBe('persisted/model');
    expect((docChat.chat()?.['scope'] as Record<string, unknown>)['small_model']).toBe('persisted/model');

    // 2. Coalesced-intermediate failure (reset '' -> pick 'mock-fast' [coalesced] -> reset '' [fails]):
    //    reset1 commits {}, mock-fast is skipped, reset2 fails -> smallModel rolls back to '' (NEVER 'mock-fast')
    const pReset1 = docChat.onSmallModelChange('');
    const pPickCoalesced = docChat.onSmallModelChange('mock-fast');
    const pReset2 = docChat.onSmallModelChange('');
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(3);
    pending[2].resolve(jsonResponse({ id: 'c-edge', scope: { search_library: false } }));
    await pReset1;
    await pPickCoalesced;
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(4);
    expect((pending[3].body['scope'] as Record<string, unknown>)['small_model']).toBeUndefined();
    pending[3].resolve(jsonResponse({ error: 'transient 500' }, 500));
    await pReset2;
    expect(docChat.smallModel()).toBe('');
    expect((docChat.chat()?.['scope'] as Record<string, unknown>)['small_model']).toBeUndefined();

    // 3. Partial multi-key overlap while queued + real server-side normalization & server-added untouched key:
    //    Server has search_library: false. Patch A (pHold) sends unsorted context_pages: [3, 1].
    //    Queued: pSearchOn ({search_library: true}) -> pLibScope ({search_library: true, collections: ['c1'], sources: ['s1']}) -> pSearchOff ({search_library: false}).
    //    - pSearchOn is fully coalesced (all keys superseded by pSearchOff).
    //    - pLibScope must send ONLY its live keys (collections/sources), NOT the superseded search_library: true!
    //    - Server normalizes context_pages to [1, 3] and adds server_added: 'ok' in pHold's response; both + external_tag must survive!
    //    - If pLibScope fails, it reverts collections/sources WITHOUT clobbering searchLibrary or pHold's normalized scope/updated_at.
    docChat.onContextPagesChange([3, 1]);
    const pSearchOn = docChat.onSearchLibraryChange(true);
    const pLibScope = docChat.onLibraryScopeChange({ collections: ['c1'], sources: ['s1'] });
    const pSearchOff = docChat.onSearchLibraryChange(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(5);
    // External mutation on untouched key while pHold is in flight must be preserved by queued patches!
    docChat.chat.update((c) => ({
      ...c!,
      scope: { ...(c!['scope'] as Record<string, unknown>), external_tag: 'keep-me' },
    }));
    // Resolve pHold with server-normalized context_pages [1, 3], server-added untouched key, and updated_at
    pending[4].resolve(
      jsonResponse({
        id: 'c-edge',
        updated_at: '2027-01-01T00:00:01Z',
        scope: { search_library: false, context_pages: [1, 3], server_added: 'ok' },
      }),
    );
    await pSearchOn;
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(6);
    // Server normalization & server_added already applied to activeChat while pLibScope is pending
    expect((docChat.chat()?.['scope'] as Record<string, unknown>)['context_pages']).toEqual([1, 3]);
    expect((docChat.chat()?.['scope'] as Record<string, unknown>)['server_added']).toBe('ok');
    // Patch B preserved external_tag + server_added AND stripped superseded search_library: true (stays server's false)
    expect(pending[5].body['scope']).toEqual({
      search_library: false,
      context_pages: [1, 3],
      server_added: 'ok',
      external_tag: 'keep-me',
      collections: ['c1'],
      sources: ['s1'],
    });
    // Fail Patch B -> collections/sources roll back, searchLibrary stays false, and pHold's normalized scope & updated_at survive!
    pending[5].resolve(jsonResponse({ error: 'collections rejected' }, 400));
    await pLibScope;
    expect(docChat.libraryCollections()).toEqual([]);
    expect(docChat.librarySources()).toEqual([]);
    expect(docChat.searchLibrary()).toBe(false);
    expect(docChat.chat()?.['updated_at']).toBe('2027-01-01T00:00:01Z');
    expect((docChat.chat()?.['scope'] as Record<string, unknown>)['context_pages']).toEqual([1, 3]);
    expect((docChat.chat()?.['scope'] as Record<string, unknown>)['server_added']).toBe('ok');
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(7);
    expect(pending[6].body['scope']).toEqual({
      search_library: false,
      context_pages: [1, 3],
      server_added: 'ok',
      external_tag: 'keep-me',
    });
    pending[6].resolve(
      jsonResponse({
        id: 'c-edge',
        updated_at: '2027-01-01T00:00:02Z',
        scope: { search_library: false, context_pages: [1, 3], server_added: 'ok', external_tag: 'keep-me' },
      }),
    );
    await pSearchOff;
    expect((docChat.chat()?.['scope'] as Record<string, unknown>)['external_tag']).toBe('keep-me');

    // 4. Synchronous throw directly from api.client.PATCH cleans up tailByChat/committedScopeByChat so next call sees live external state
    vi.spyOn(api.client, 'PATCH').mockImplementationOnce(() => {
      throw new Error('sync patch boom');
    });
    await docChat.onSmallModelChange('sync/boom');
    expect(docChat.smallModel()).toBe('');
    docChat.chat.update((c) => ({
      ...c!,
      scope: { ...(c!['scope'] as Record<string, unknown>), after_sync_throw: true },
    }));
    const pAfter = docChat.onSmallModelChange('ok/model');
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(8);
    expect(pending[7].body['scope']).toMatchObject({ after_sync_throw: true, small_model: 'ok/model' });
    pending[7].resolve(
      jsonResponse({ id: 'c-edge', scope: { ...(pending[7].body['scope'] as Record<string, unknown>) } }),
    );
    await pAfter;
    expect(docChat.smallModel()).toBe('ok/model');
  });

  it('UI2-8: DocChatController.patchChatField sequences model/thinking PATCHes, catches network errors with rollback, and preserves pending scope', async () => {
    const pending: Array<{ body: Record<string, unknown>; resolve: (r: Response) => void; reject: (e: unknown) => void }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const body = (await req.json()) as Record<string, unknown>;
      return await new Promise<Response>((resolve, reject) => {
        pending.push({ body, resolve, reject });
      });
    }) as unknown as typeof fetch;

    const api = new ApiService();
    const toast = new ToastService();
    const ws = {
      activeChatIds: signal<string[]>([]),
      clearChatQueue: vi.fn(),
      setChatDraft: vi.fn(),
      setChatError: vi.fn(),
    } as unknown as WorkspaceStateService;
    const ctrl = new DocChatController({
      mode: 'reader',
      titlePrefix: 'Reader:',
      api,
      toast,
      ws,
      getContextKey: () => 'src-1',
      getTargetSource: () => ({ id: 'src-1', title: 'Paper 1' }),
      getReaderContext: () => ({ sourceId: 'src-1', page: 1, section: '' }),
      quoteSelectionInContent: false,
      linkedRefsWhenLibraryOff: 'viz-only',
      contextPagesMode: 'flat',
      turnErrorFallback: 'Failed',
    });

    const initialChat = {
      id: 'c1',
      source_id: 'src-1',
      model: 'm0',
      thinking: 'low',
      scope: { search_library: false },
      messages: [{ role: 'user', content: 'hi' }],
    };
    ctrl.chats.set([initialChat]);
    ctrl.activateChat(initialChat);

    // 1. Out-of-order model PATCH: m1 is slow, m2 completes first, then stale m1 returns -> m2 must win
    const p1 = ctrl.onModelChange('m1');
    const p2 = ctrl.onModelChange('m2');
    expect(ctrl.model()).toBe('m2');
    await new Promise((r) => setTimeout(r, 0));
    pending[1].resolve(jsonResponse({ id: 'c1', model: 'm2', thinking: 'low', scope: { search_library: false }, updated_at: 't2' }));
    await p2;
    pending[0].resolve(jsonResponse({ id: 'c1', model: 'm1', thinking: 'low', scope: { search_library: false }, updated_at: 't1' }));
    await p1;
    expect(ctrl.model()).toBe('m2');
    expect(ctrl.chat()?.['model']).toBe('m2');

    // 2. Concurrent scope PATCH + model PATCH: model PATCH returning stale server scope must NOT clobber optimistic scope
    const pScope = ctrl.onSearchLibraryChange(true);
    expect((ctrl.chat()?.['scope'] as Record<string, unknown>)['search_library']).toBe(true);
    const pModel = ctrl.onModelChange('m3');
    await new Promise((r) => setTimeout(r, 0));
    pending[3].resolve(jsonResponse({ id: 'c1', model: 'm3', thinking: 'low', scope: { search_library: false }, updated_at: 't3' }));
    await pModel;
    expect(ctrl.chat()?.['model']).toBe('m3');
    expect((ctrl.chat()?.['scope'] as Record<string, unknown>)['search_library']).toBe(true);
    pending[2].resolve(jsonResponse({ id: 'c1', model: 'm3', thinking: 'low', scope: { search_library: true }, updated_at: 't4' }));
    await pScope;

    // 3. Network rejection on thinking PATCH must be caught, roll back thinking signal, and show error toast
    toast.toasts.set([]);
    const pThink = ctrl.onThinkingChange('high');
    expect(ctrl.thinking()).toBe('high');
    await new Promise((r) => setTimeout(r, 0));
    pending[4].reject(new TypeError('NetworkError'));
    await expect(pThink).resolves.toBeUndefined();
    expect(ctrl.thinking()).toBe('low');
    expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);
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
    expect(desk.synthesisKindLabel(desk.recentSyntheses()[0])).toBe('Synthesized finding');
    expect(desk.synthesisKindLabel(desk.recentSyntheses()[1])).toBe('Explanation or process');
    desk.ws.settings.set({
      custom_claim_types: [{ slug: 'architecture', label: 'System Architecture', description: '' }],
    });
    expect(desk.synthesisKindLabel({ id: 'fn-ct', kind: 'finding', claim_type: 'architecture' })).toBe('System Architecture');
    expect(desk.groupCheckTitle({ kind: 'model', claim_type: 'architecture', ref: 'fn-ct', title: 'Core design' })).toBe('System Architecture: Core design');
    expect(desk.synthesisSupportText(desk.recentSyntheses()[0])).toBe('based on 3 claims');
    expect(desk.synthesisSupportText(desk.recentSyntheses()[1])).toBe('based on 1 claim');
    expect(desk.synthesisSupportText({ id: 'sf-3', support_count: 0 })).toBe('');

    // Subtitle surfaces both to_check and new syntheses counts
    desk.ws.summary.set({ sources: 1, items: 5, open_proposals: 0, to_check: 0, reviews: 1 });
    expect(desk.summarySubtitle()).toContain('0 claims to check · 24 new syntheses');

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

    // Subtitle uses singular '1 new synthesis' alongside '0 claims to check'
    expect(desk.summarySubtitle()).toBe('1 source · 1 claim · 0 open proposals · 0 claims to check · 1 new synthesis · 0 reviews');

    // UX-3: overflow queryParams & label adapt dynamically to kinds and check states
    expect(desk.recentSynthesesOverflowQuery()).toEqual({ check: 'unchecked', synthesized: '1' });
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
    expect(desk.recentSynthesesOverflowQuery()).toEqual({ owner: 'agent', sort: 'check', dir: 'asc', synthesized: '1' });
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

  it('UI2-9: DeskComponent.approveAllSafeProposals and dismissAllProposals isolate per-item network rejections and still refresh + toast', async () => {
    const called: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (url.includes('/api/proposals/p1/')) {
        called.push(url);
        throw new TypeError('NetworkError');
      }
      if (url.includes('/api/proposals/p2/')) {
        called.push(url);
        return jsonResponse({ ok: true });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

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
    const toast = injector.get(ToastService);
    const loadSpy = vi.spyOn(desk, 'loadWorkspaceData').mockResolvedValue();
    const wsRefreshSpy = vi.spyOn(desk.ws, 'refresh').mockResolvedValue();

    desk.proposals.set([
      { id: 'p1', kind: 'edit', target_type: 'item', status: 'open' },
      { id: 'p2', kind: 'edit', target_type: 'item', status: 'open' },
    ]);

    await expect(desk.approveAllSafeProposals()).resolves.toBeUndefined();
    expect(called).toEqual(['/api/proposals/p1/accept', '/api/proposals/p2/accept']);
    expect(toast.toasts().some((t) => t.message.includes('Approved 1, failed 1'))).toBe(true);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(wsRefreshSpy).toHaveBeenCalledTimes(1);
    expect(desk.bulkBusy()).toBe(false);

    called.length = 0;
    toast.toasts.set([]);
    await expect(desk.dismissAllProposals()).resolves.toBeUndefined();
    expect(called).toEqual(['/api/proposals/p1/dismiss', '/api/proposals/p2/dismiss']);
    expect(toast.toasts().some((t) => t.message.includes('Dismissed 1, failed 1'))).toBe(true);
    expect(loadSpy).toHaveBeenCalledTimes(2);
    expect(wsRefreshSpy).toHaveBeenCalledTimes(2);
    expect(desk.bulkBusy()).toBe(false);
  });

  it('categorizes proposals, filters proposals & bulk actions by category pill, and resets filter when category empties', async () => {
    const called: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url).pathname;
      if (url.startsWith('/api/proposals/')) {
        called.push(url);
        return jsonResponse({ ok: true });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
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
    vi.spyOn(desk, 'loadWorkspaceData').mockResolvedValue();
    vi.spyOn(desk.ws, 'refresh').mockResolvedValue();

    const mixed: Record<string, unknown>[] = [
      { id: 'c1', kind: 'edit', target_type: 'collections', suggestions: [{ name: 'Methods', path: 'Methods' }] },
      { id: 'c2', kind: 'edit', target_type: 'collections', suggestions: [{ name: 'Theory', path: 'Theory' }] },
      { id: 'i1', kind: 'inclusion', target_type: 'review_inclusion' },
      { id: 'd1', kind: 'drop', target_type: 'item' },
      { id: 'd2', kind: 'drop', target_type: 'code_node' },
      { id: 'l1', kind: 'link', target_type: 'item_relation' },
      { id: 'r1', kind: 'refinement', target_type: 'source_block' },
      { id: 'k1', kind: 'edit', target_type: 'code_assignment' },
      { id: 'e1', kind: 'edit', target_type: 'item' },
      { id: 'e2', kind: 'cluster_label', target_type: 'cluster' },
    ];
    desk.proposals.set(mixed);

    expect(desk.proposalCategory(mixed[0])).toBe('collections');
    expect(desk.proposalCategory(mixed[2])).toBe('inclusion');
    expect(desk.proposalCategory(mixed[3])).toBe('drop');
    expect(desk.proposalCategory(mixed[4])).toBe('drop');
    expect(desk.proposalCategory(mixed[5])).toBe('link');
    expect(desk.proposalCategory(mixed[6])).toBe('refinement');
    expect(desk.proposalCategory(mixed[7])).toBe('coding');
    expect(desk.proposalCategory(mixed[8])).toBe('other');
    expect(desk.proposalCategory(mixed[9])).toBe('other');

    expect(desk.proposalCategories()).toEqual([
      { key: 'collections', label: 'Collections', count: 2 },
      { key: 'inclusion', label: 'Review screening', count: 1 },
      { key: 'other', label: 'Claims & edits', count: 2 },
      { key: 'link', label: 'Links', count: 1 },
      { key: 'refinement', label: 'Source fixes', count: 1 },
      { key: 'coding', label: 'Coding', count: 1 },
      { key: 'drop', label: 'Deletions', count: 2 },
    ]);

    // Default 'all' filter
    expect(desk.filteredProposals()).toHaveLength(10);
    expect(desk.filteredSafeApproveProposals()).toHaveLength(8);
    expect(desk.bulkApproveLabel()).toBe('Approve all safe edits (8)');
    expect(desk.bulkDismissLabel()).toBe('Dismiss all (10)');

    // Filter to Collections -> bulk actions target only Collections
    desk.proposalFilter.set('collections');
    expect(desk.filteredProposals().map((p) => p['id'])).toEqual(['c1', 'c2']);
    expect(desk.filteredSafeApproveProposals().map((p) => p['id'])).toEqual(['c1', 'c2']);
    expect(desk.bulkApproveLabel()).toBe('Approve safe in Collections (2)');
    expect(desk.bulkDismissLabel()).toBe('Dismiss Collections (2)');

    await desk.approveAllSafeProposals();
    expect(called).toEqual(['/api/proposals/c1/accept', '/api/proposals/c2/accept']);

    // Filter to Deletions -> no safe approves, Dismiss targets only Deletions
    called.length = 0;
    desk.proposalFilter.set('drop');
    expect(desk.filteredSafeApproveProposals()).toHaveLength(0);
    expect(desk.bulkDismissLabel()).toBe('Dismiss Deletions (2)');
    await desk.dismissAllProposals();
    expect(called).toEqual(['/api/proposals/d1/dismiss', '/api/proposals/d2/dismiss']);

    // Effect resets proposalFilter to 'all' when active category becomes empty
    flushEffects();
    expect(desk.proposalFilter()).toBe('drop');
    desk.proposals.set(mixed.filter((p) => p['kind'] !== 'drop'));
    flushEffects();
    expect(desk.proposalFilter()).toBe('all');
    expect(desk.filteredProposals()).toHaveLength(8);
  });

  it('Desk & JobsList templates use collapsible cards, clear headings, subtitles, category pills, and UI sans-serif job rows', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const deskSrc =
      readFileSync(
        fileURLToPath(new URL('../features/desk/desk.component.ts', import.meta.url)),
        'utf-8',
      ) +
      '\n' +
      readFileSync(
        fileURLToPath(new URL('../features/desk/desk-proposals-card.component.ts', import.meta.url)),
        'utf-8',
      );
    const collapsibleSrc = readFileSync(
      fileURLToPath(new URL('../shared/collapsible-card.component.ts', import.meta.url)),
      'utf-8',
    );
    const jobsSrc = readFileSync(
      fileURLToPath(new URL('../shared/jobs-list.component.ts', import.meta.url)),
      'utf-8',
    );

    const filterPillsSrc = readFileSync(
      fileURLToPath(new URL('../shared/filter-pills.component.ts', import.meta.url)),
      'utf-8',
    );
    const codingSrc = readFileSync(
      fileURLToPath(new URL('../features/coding/coding.component.ts', import.meta.url)),
      'utf-8',
    );

    // FilterPillsComponent provides reusable WAI-ARIA pill bar
    expect(filterPillsSrc).toContain("selector: 'lk-filter-pills'");
    expect(filterPillsSrc).toContain('role="group"');
    expect(filterPillsSrc).toContain('[attr.aria-pressed]="active() === opt.key"');

    // Coding sidebar pill includes both pending_ai_count and pending_ai_nodes
    expect(codingSrc).toContain('pendingCodebookCount(cb)');
    expect(codingSrc).toContain("Number(cb['pending_ai_count'] || 0) + Number(cb['pending_ai_nodes'] || 0)");

    // CollapsibleCardComponent uses semantic h2 + WAI-ARIA disclosure button
    expect(collapsibleSrc).toContain('<h2 class="section-title">');
    expect(collapsibleSrc).toContain('[attr.aria-expanded]="!collapsed()"');
    expect(collapsibleSrc).toContain('[attr.aria-controls]="resolvedBodyId()"');
    expect(collapsibleSrc).toContain('[attr.aria-label]="ariaLabel() || heading()"');

    // Proposed AI changes collapsible card, heading, aria-label, explanatory subtitle, error fallback, and lk-filter-pills reuse
    expect(deskSrc).toContain('heading="Proposed AI changes"');
    expect(deskSrc).toContain('ariaLabel="Proposed AI changes"');
    expect(deskSrc).toContain(
      'Pending AI suggestions across your entire workspace — collection assignments, review screening, claim edits, links, and deletions — awaiting your approval.',
    );
    expect(deskSrc).toContain('Could not load proposed AI changes');
    expect(deskSrc).toContain('class="proposal-filters"');
    expect(deskSrc).toContain('<lk-filter-pills');
    expect(deskSrc).toContain('ariaLabel="Filter proposed AI changes by category"');
    expect(deskSrc).toContain('ariaLabel="Filter Desk checks by collection"');
    expect(deskSrc).toContain('ariaLabel="Filter claims to check by kind"');
    expect(deskSrc).toContain('ariaLabel="Filter new syntheses by kind"');
    expect(deskSrc).toContain('ariaLabel="Filter recently extracted sources by kind"');
    expect(deskSrc).toContain('@if (!collapsed() && filteredProposals().length > 1)');
    expect(deskSrc).not.toContain('Suggested changes');

    // Claims to check, Coding to check, and Comparisons to check collapsible cards
    expect(deskSrc).toContain('heading="Claims to check"');
    expect(deskSrc).toContain('ariaLabel="Your work rests on this"');
    expect(deskSrc).toContain(
      'Your changed claims, open verification objections, and claims your syntheses, reviews, or notes depend on.',
    );
    expect(deskSrc).toContain("@case ('objections')");
    expect(deskSrc).toContain('heading="Coding to check"');
    expect(deskSrc).toContain('AI-proposed codes and coded passages in your codebooks awaiting your approval.');
    expect(deskSrc).toContain('heading="Comparisons to check"');
    expect(deskSrc).toContain('Unchecked AI comparison cells or checked cells whose backing evidence changed.');

    // Recently extracted by AI heading, aria-label, and explanatory subtitle
    expect(deskSrc).toContain('heading="Recently extracted by AI"');
    expect(deskSrc).toContain('ariaLabel="Recently extracted by AI"');
    expect(deskSrc).toContain(
      'Sources recently processed by AI with unapproved claims, aims, passages, profiles, or RQ links not yet used in a review, synthesis, or note.',
    );
    expect(deskSrc).not.toContain('New from reading');

    // New from synthesis explanatory subtitle
    expect(deskSrc).toContain('heading="New from synthesis"');
    expect(deskSrc).toContain(
      'Unchecked AI-generated syntheses and conceptual models not yet linked to another review or note.',
    );

    // Active & Recent Jobs uses CollapsibleCardComponent (which renders <h2>, not <h3>)
    expect(deskSrc).toContain('heading="Active & Recent Jobs"');
    expect(deskSrc).toContain('ariaLabel="Jobs"');
    expect(deskSrc).not.toContain('<h3>Active &amp; Recent Jobs</h3>');

    // JobsList does not apply .mono to .job-cmd or .job-args
    expect(jobsSrc).toContain('<span class="job-cmd">/{{ j[\'cmd\'] }}</span>');
    expect(jobsSrc).toContain('<span class="muted job-args">{{ j[\'args_text\'] }}</span>');
    expect(jobsSrc).not.toMatch(/class="[^"]*\bmono\b[^"]*\bjob-cmd\b/);
    expect(jobsSrc).not.toMatch(/class="[^"]*\bmono\b[^"]*\bjob-args\b/);
  });

  it('DeskComponent persists collapsible section state to localStorage, recovers from corrupt JSON, and toggles all visible sections', () => {
    const store = new Map<string, string>();
    const prevLS = (globalThis as Record<string, unknown>)['localStorage'];
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
    });
    globalThis.fetch = vi.fn(async () => jsonResponse([])) as typeof fetch;

    const makeDesk = () => {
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
      return runInInjectionContext(injector, () => new DeskComponent());
    };

    try {
      // Malformed JSON recovers cleanly to all-expanded
      store.set('litkit-desk-collapsed', '{bad-json');
      const d1 = makeDesk();
      expect(d1.isSectionCollapsed('jobs')).toBe(false);
      expect(d1.isSectionCollapsed('claims')).toBe(false);

      // Non-array JSON also recovers cleanly
      store.set('litkit-desk-collapsed', '{"jobs":true}');
      const d2 = makeDesk();
      expect(d2.isSectionCollapsed('jobs')).toBe(false);

      // Valid keys persist and unknown keys are ignored on reload
      store.set('litkit-desk-collapsed', JSON.stringify(['jobs', 'not-a-real-key', 42]));
      const d3 = makeDesk();
      expect(d3.isSectionCollapsed('jobs')).toBe(true);
      expect(d3.isSectionCollapsed('claims')).toBe(false);

      d3.setSectionCollapsed('claims', true);
      expect(d3.isSectionCollapsed('claims')).toBe(true);
      expect(JSON.parse(store.get('litkit-desk-collapsed') || '[]')).toEqual(['jobs', 'claims']);

      // Reload picks up persisted keys
      const d4 = makeDesk();
      expect(d4.isSectionCollapsed('jobs')).toBe(true);
      expect(d4.isSectionCollapsed('claims')).toBe(true);

      // toggleAllSections collapses and expands all visible sections
      d4.checkGroups.set([{ kind: 'objections', ref: '', title: '', item_ids: ['fn-1'] }]);
      d4.codingChecks.set([{ id: 'cb1', slug: 'themes', title: 'Themes', pending_codes: 1, pending_assignments: 0, source_count: 1 }]);
      expect(d4.visibleCollapsibleKeys()).toEqual(['claims', 'coding', 'jobs']);
      expect(d4.allSectionsCollapsed()).toBe(false);

      d4.toggleAllSections();
      expect(d4.allSectionsCollapsed()).toBe(true);
      expect(d4.isSectionCollapsed('coding')).toBe(true);
      expect(new Set(JSON.parse(store.get('litkit-desk-collapsed') || '[]'))).toEqual(new Set(['jobs', 'claims', 'coding']));

      // Hide coding while collapsed, then click Expand all -> hidden collapsed key is also cleared
      d4.codingChecks.set([]);
      expect(d4.visibleCollapsibleKeys()).toEqual(['claims', 'jobs']);
      expect(d4.allSectionsCollapsed()).toBe(true);

      d4.toggleAllSections();
      expect(d4.allSectionsCollapsed()).toBe(false);
      expect(d4.isSectionCollapsed('jobs')).toBe(false);
      expect(d4.isSectionCollapsed('claims')).toBe(false);
      expect(d4.isSectionCollapsed('coding')).toBe(false);
      expect(JSON.parse(store.get('litkit-desk-collapsed') || '[]')).toEqual([]);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevLS });
    }
  });

  it('DeskComponent loads coding_checks, comparison_checks, objections, profiles/rq_coverage counts, and suppresses empty state', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/proposals')) return jsonResponse([]);
      if (url.includes('/api/sources')) return jsonResponse([{ id: 's1', slug: 'alpha-2024', title: 'Alpha' }]);
      if (url.includes('/api/check/queue')) {
        return jsonResponse({
          to_check: 4,
          groups: [
            {
              kind: 'objections',
              ref: '',
              title: '',
              item_ids: ['fn-1', 'fn-2'],
              objections: 2,
              expired: 0,
              source_count: 2,
            },
          ],
          coding_checks: [
            {
              id: 'cb-1',
              slug: 'qual-themes',
              title: 'Qualitative Themes',
              pending_codes: 2,
              pending_assignments: 5,
              source_count: 2,
            },
            {
              id: 'cb-2',
              slug: 'methods',
              title: 'Methods',
              pending_codes: 1,
              pending_assignments: 0,
              source_count: 1,
            },
          ],
          comparison_checks: [
            {
              rq_id: 'rq-1',
              question: 'How do methods compare on latency?',
              unchecked: 3,
              expired: 1,
              total: 4,
            },
          ],
          recent: [
            {
              slug: 'alpha-2024',
              title: 'Alpha Paper',
              aims: 1,
              findings: 0,
              claims: 0,
              passages: 0,
              profiles: 2,
              rq_coverage: 1,
            },
            {
              slug: 'beta-2024',
              title: 'Beta Paper',
              aims: 0,
              findings: 2,
              claims: 1,
              passages: 3,
              profiles: 0,
              rq_coverage: 0,
            },
          ],
          recent_syntheses: [],
          recent_syntheses_total: 0,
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

    // claimsToCheckCount prefers to_check from queue, falls back to unique IDs when null
    expect(desk.claimsToCheckCount()).toBe(4);
    desk.toCheckCount.set(null);
    expect(desk.claimsToCheckCount()).toBe(2);

    // objections group title
    expect(desk.groupCheckTitle(desk.checkGroups()[0])).toBe('Claims with open objections');

    // codingChecks & summaries
    expect(desk.codingChecks()).toHaveLength(2);
    expect(desk.codingPendingTotal()).toBe(8);
    expect(desk.codingCheckSummary(desk.codingChecks()[0])).toBe('2 proposed codes · 5 coded passages · 2 sources');
    expect(desk.codingCheckSummary(desk.codingChecks()[1])).toBe('1 proposed code · 1 source');

    // comparisonChecks & summaries
    expect(desk.comparisonChecks()).toHaveLength(1);
    expect(desk.comparisonPendingTotal()).toBe(4);
    expect(desk.comparisonCheckSummary(desk.comparisonChecks()[0])).toBe('3 unchecked · 1 changed since the check');

    // summarySubtitle includes coding & comparison counts only when > 0
    desk.ws.summary.set({ sources: 1, items: 5, open_proposals: 0, to_check: 4, reviews: 1 });
    expect(desk.summarySubtitle()).toBe(
      '1 source · 5 claims · 0 open proposals · 4 claims to check · 8 coding to check · 4 comparison cells to check · 1 review',
    );

    // readingCounts includes profiles & rq_coverage; hasRecentClaims distinguishes claims vs non-claim extractions
    expect(desk.readingCounts(desk.recent()[0])).toBe('1 aim, 2 profile fields, 1 RQ assessment');
    expect(desk.hasRecentClaims(desk.recent()[0])).toBe(false);
    expect(desk.readingCounts(desk.recent()[1])).toBe('2 findings, 1 other claim, 3 passages');
    expect(desk.hasRecentClaims(desk.recent()[1])).toBe(true);

    // jobsBadge reports running count first, then preview count, then empty string
    expect(desk.jobsBadge()).toBe('');
    desk.jobs.set([{ id: 'j1', status: 'done' }, { id: 'j2', status: 'done' }]);
    expect(desk.jobsBadge()).toBe(2);
    desk.jobs.set([{ id: 'j1', status: 'running' }, { id: 'j2', status: 'done' }]);
    expect(desk.jobsBadge()).toBe('1 running');

    // Empty-workspace predicate is false when only codingChecks or only comparisonChecks is non-empty
    const isNothingWaiting = () =>
      desk.upcomingTodos().length +
      desk.checkGroups().length +
      desk.proposals().length +
      desk.codingChecks().length +
      desk.comparisonChecks().length +
      desk.recent().length +
      desk.recentSyntheses().length === 0;

    desk.checkGroups.set([]);
    desk.recent.set([]);
    desk.comparisonChecks.set([]);
    expect(isNothingWaiting()).toBe(false); // codingChecks still non-empty

    desk.codingChecks.set([]);
    expect(isNothingWaiting()).toBe(true); // everything empty

    desk.comparisonChecks.set([{ rq_id: 'rq-1', question: 'Q?', unchecked: 1, expired: 0, total: 1 }]);
    expect(isNothingWaiting()).toBe(false); // comparisonChecks non-empty
    expect(desk.summarySubtitle()).toBe(
      '1 source · 5 claims · 0 open proposals · 4 claims to check · 1 comparison cell to check · 1 review',
    );
  });

  it('DeskComponent supports collection filtering across check queues, kind transparency/filtering for claims/syntheses/recent, and auto-resets', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/proposals')) return jsonResponse([]);
      if (url.includes('/api/sources')) return jsonResponse([{ id: 's1', slug: 'alpha-2024', title: 'Alpha' }]);
      if (url.includes('/api/check/queue')) {
        return jsonResponse({
          to_check: 5,
          collections: [
            { id: 'col-1', name: 'Methods', path: 'Methods' },
            { id: 'col-2', name: 'Evaluation', path: 'Methods / Evaluation' },
          ],
          groups: [
            {
              kind: 'review',
              ref: 'rev-1',
              title: 'Methods Review',
              item_ids: ['fn-1', 'fn-2', 'fn-3', 'fa-1'],
              objections: 0,
              expired: 0,
              source_count: 2,
              kind_counts: { finding: 3, cited: 1 },
              item_ids_by_kind: { finding: ['fn-1', 'fn-2', 'fn-3'], cited: ['fa-1'] },
              collection_ids: ['col-1'],
            },
            {
              kind: 'note',
              ref: 'note-1',
              title: 'Dataset Note',
              item_ids: ['fn-4'],
              objections: 1,
              expired: 0,
              source_count: 1,
              kind_counts: { 'custom:dataset': 1 },
              item_ids_by_kind: { 'custom:dataset': ['fn-4'] },
              collection_ids: [],
            },
          ],
          coding_checks: [
            { id: 'cb-1', slug: 'qual', title: 'Qual', pending_codes: 1, pending_assignments: 2, source_count: 1, collection_ids: ['col-1'] },
            { id: 'cb-2', slug: 'other', title: 'Other', pending_codes: 1, pending_assignments: 0, source_count: 1, collection_ids: ['col-2'] },
          ],
          comparison_checks: [
            { rq_id: 'rq-1', question: 'Q1?', unchecked: 2, expired: 0, total: 2, collection_ids: ['col-2'] },
          ],
          recent_syntheses: [
            { id: 'sf-1', kind: 'synthesized', statement: 'Synth A', support_count: 2, effective_check_state: 'unchecked', collection_ids: ['col-1'] },
            { id: 'mo-1', kind: 'model', model_type: 'explanation', statement: 'Expl B', support_count: 1, effective_check_state: 'unchecked', collection_ids: ['col-1', 'col-2'] },
            { id: 'mo-2', kind: 'model', model_type: 'process', statement: 'Proc C', support_count: 1, effective_check_state: 'unchecked', collection_ids: [] },
          ],
          recent_syntheses_total: 3,
          recent: [
            {
              slug: 'alpha-2024',
              title: 'Alpha Paper',
              aims: 1,
              findings: 2,
              claims: 2,
              passages: 1,
              profiles: 0,
              rq_coverage: 0,
              item_ids: ['fn-10', 'fn-11', 'fa-10', 'fn-12'],
              kind_counts: { finding: 2, cited: 1, 'custom:dataset': 1 },
              item_ids_by_kind: { finding: ['fn-10', 'fn-11'], cited: ['fa-10'], 'custom:dataset': ['fn-12'] },
              collection_ids: ['col-1'],
            },
            {
              slug: 'beta-2024',
              title: 'Beta Paper',
              aims: 0,
              findings: 0,
              claims: 0,
              passages: 0,
              profiles: 2,
              rq_coverage: 1,
              item_ids: [],
              kind_counts: {},
              collection_ids: [],
            },
          ],
          recent_total: 25,
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    const injector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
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
    desk.ws.settings.set({
      custom_claim_types: [{ slug: 'dataset', label: 'Dataset', description: '' }],
    });

    await desk.loadWorkspaceData();

    // Pure claimKindKeyLabel helper
    expect(claimKindKeyLabel('finding')).toBe('Finding');
    expect(claimKindKeyLabel('cited')).toBe('Cited claim');
    expect(claimKindKeyLabel('synthesized')).toBe('Synthesized finding');
    expect(claimKindKeyLabel('model:explanation')).toBe('Explanation');
    expect(claimKindKeyLabel('model:process')).toBe('Process');
    expect(claimKindKeyLabel('model')).toBe('Explanation or process');
    expect(claimKindKeyLabel('custom:dataset', desk.ws.customClaimTypes())).toBe('Dataset');

    // Queue collections & collectionLabels
    expect(desk.queueCollections()).toHaveLength(2);
    expect(desk.collectionLabels(desk.recentSyntheses()[1])).toEqual(['Methods', 'Methods / Evaluation']);
    expect(desk.collectionFilterOptions()).toEqual([
      { key: 'all', label: 'All collections', count: 10 },
      { key: 'col-1', label: 'Methods', count: 5 },
      { key: 'col-2', label: 'Methods / Evaluation', count: 3 },
      { key: '__unassigned__', label: 'Unassigned', count: 3 },
    ]);

    // Claims to check: kind options, groupKindSummary, and filtering
    expect(desk.groupKindSummary(desk.checkGroups()[0])).toBe('3 findings · 1 cited claim');
    expect(desk.groupKindSummary(desk.checkGroups()[1])).toBe('1 Dataset');
    expect(desk.claimsKindOptions()).toEqual([
      { key: 'all', label: 'All', count: 5 },
      { key: 'finding', label: 'Finding', count: 3 },
      { key: 'cited', label: 'Cited claim', count: 1 },
      { key: 'custom:dataset', label: 'Dataset', count: 1 },
    ]);
    desk.claimsKindFilter.set('cited');
    expect(desk.filteredCheckGroups().map((g) => g['ref'])).toEqual(['rev-1']);
    expect(desk.filteredGroupIds(desk.checkGroups()[0])).toEqual(['fa-1']);
    expect(desk.filteredClaimsToCheckCount()).toBe(1);
    desk.claimsKindFilter.set('custom:dataset');
    expect(desk.filteredCheckGroups().map((g) => g['ref'])).toEqual(['note-1']);
    expect(desk.filteredGroupIds(desk.checkGroups()[1])).toEqual(['fn-4']);
    expect(desk.filteredClaimsToCheckCount()).toBe(1);
    desk.claimsKindFilter.set('all');

    // New from synthesis: kind options, filtering, and filteredRecentSynthesisIds
    expect(desk.synthesisKindOptions()).toEqual([
      { key: 'all', label: 'All', count: 3 },
      { key: 'synthesized', label: 'Synthesized finding', count: 1 },
      { key: 'model:explanation', label: 'Explanation', count: 1 },
      { key: 'model:process', label: 'Process', count: 1 },
    ]);
    desk.synthesisKindFilter.set('model:explanation');
    expect(desk.filteredRecentSynthesisIds()).toEqual(['mo-1']);
    desk.synthesisKindFilter.set('all');

    // Recently extracted by AI: readingCounts with kind_counts, recentItemIds, recentTotal, recentKindOptions & filter
    expect(desk.recentTotal()).toBe(25);
    expect(desk.recentItemIds(desk.recent()[0])).toEqual(['fn-10', 'fn-11', 'fa-10', 'fn-12']);
    expect(desk.recentItemIds(desk.recent()[1])).toEqual([]);
    expect(desk.readingCounts(desk.recent()[0])).toBe('1 aim, 2 findings, 1 cited claim, 1 Dataset, 1 passage');
    expect(desk.recentKindOptions()).toEqual([
      { key: 'all', label: 'All', count: 2 },
      { key: 'finding', label: 'Finding', count: 1 },
      { key: 'cited', label: 'Cited claim', count: 1 },
      { key: 'custom:dataset', label: 'Dataset', count: 1 },
      { key: 'aims', label: 'Aim', count: 1 },
      { key: 'passages', label: 'Passage', count: 1 },
      { key: 'profiles', label: 'Profile field', count: 1 },
      { key: 'rq_coverage', label: 'RQ assessment', count: 1 },
    ]);
    desk.recentKindFilter.set('cited');
    expect(desk.filteredRecentItemIds(desk.recent()[0])).toEqual(['fa-10']);
    desk.recentKindFilter.set('profiles');
    expect(desk.filteredRecent().map((r) => r['slug'])).toEqual(['beta-2024']);
    desk.recentKindFilter.set('all');
    expect(desk.filteredRecentItemIds(desk.recent()[0])).toEqual(['fn-10', 'fn-11', 'fa-10', 'fn-12']);

    // Collection filter applies across all 5 check queues
    desk.collectionFilter.set('col-1');
    expect(desk.filteredCheckGroups().map((g) => g['ref'])).toEqual(['rev-1']);
    expect(desk.filteredCodingChecks().map((c) => c['slug'])).toEqual(['qual']);
    expect(desk.filteredComparisonChecks()).toEqual([]);
    expect(desk.filteredRecentSynthesisIds()).toEqual(['sf-1', 'mo-1']);
    expect(desk.filteredRecent().map((r) => r['slug'])).toEqual(['alpha-2024']);

    // Unassigned collection filter
    desk.collectionFilter.set('__unassigned__');
    expect(desk.filteredCheckGroups().map((g) => g['ref'])).toEqual(['note-1']);
    expect(desk.filteredCodingChecks()).toEqual([]);
    expect(desk.filteredComparisonChecks()).toEqual([]);
    expect(desk.filteredRecentSynthesisIds()).toEqual(['mo-2']);
    expect(desk.filteredRecent().map((r) => r['slug'])).toEqual(['beta-2024']);

    // Effects auto-reset filters when their active option disappears OR when kind pills collapse below 2 distinct kinds
    desk.collectionFilter.set('col-2');
    desk.synthesisKindFilter.set('model:explanation');
    flushEffects();
    expect(desk.collectionFilter()).toBe('col-2');
    // col-2 only has 1 synthesis kind (mo-1 -> explanation), so synthesisKindOptions has length 2 (< 3) and resets to 'all'
    expect(desk.synthesisKindFilter()).toBe('all');

    desk.collectionFilter.set('col-1');
    desk.synthesisKindFilter.set('model:explanation');
    flushEffects();
    expect(desk.collectionFilter()).toBe('col-1');
    expect(desk.synthesisKindFilter()).toBe('model:explanation');

    desk.queueCollections.set([{ id: 'col-2', name: 'Evaluation', path: 'Evaluation' }]);
    flushEffects();
    expect(desk.collectionFilter()).toBe('all');

    desk.recentSyntheses.set([
      { id: 'sf-1', kind: 'synthesized', statement: 'Only synth', support_count: 1, collection_ids: ['col-1'] },
    ]);
    flushEffects();
    expect(desk.synthesisKindFilter()).toBe('all');

    // Singular '1 claim to check' in summarySubtitle
    desk.ws.summary.set({ sources: 1, items: 1, open_proposals: 0, to_check: 1, reviews: 0 });
    expect(desk.summarySubtitle()).toContain('1 claim to check');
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

describe('Frontend core & shared component state and guards', () => {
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

    const { injector, api, toast, ws } = makeSharedInjector(fetchMock);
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

    // FC-3: empty chat list uses an unsaved local draft (no POST until first message is sent), and POST error on send toasts without throwing
    listMode = 'empty';
    await ctrl.ensureChat({ id: 's1', title: 'Paper' });
    expect(postCalls).toHaveLength(0);
    expect(ctrl.chat()?.['_draft']).toBe(true);
    expect(String(ctrl.chat()?.['id'] ?? '')).toMatch(/^__draft__:/);

    // ChatPanelComponent.submit() dispatches turns on a draft chat (regression for Manuscript-Chat submit bug)
    const draftPanel = runInInjectionContext(injector, () => new ChatPanelComponent());
    Object.defineProperty(draftPanel, 'mode', { value: signal<'reader' | 'synth' | 'manuscript'>('manuscript') });
    Object.defineProperty(draftPanel, 'chat', { value: ctrl.chat });
    Object.defineProperty(draftPanel, 'sending', { value: ctrl.sending });
    const emittedTurns: unknown[] = [];
    draftPanel.send.subscribe((ev) => emittedTurns.push(ev));
    draftPanel.draft.set('Check section 2 methodology');
    draftPanel.submit();
    expect(emittedTurns).toHaveLength(1);
    expect((emittedTurns[0] as Record<string, unknown>)['content']).toBe('Check section 2 methodology');

    await ctrl.sendTurn({
      content: 'Hello',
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
    expect(postCalls).toHaveLength(1);
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('create failed'))).toBe(true);
    expect(ws.chatErrors()[String(ctrl.chat()?.['id'] ?? '')]).toContain('create failed');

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

    expect(toastSpy.mock.calls.filter((c) => c[1] === 'error')).toHaveLength(10);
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

  it('DocChatController.patchChatField does not resurrect a chat deleted while PATCH is in flight', async () => {
    let resolvePatch!: (r: Response) => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method === 'PATCH' && new URL(req.url).pathname === '/api/chats/c1') {
        return await new Promise<Response>((r) => { resolvePatch = r; });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { injector, api, toast, ws } = makeSharedInjector(fetchMock);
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

    const chat = { id: 'c1', source_id: 's1', model: 'm0', thinking: 'low', scope: {} };
    ctrl.chats.set([chat]);
    ctrl.activateChat(chat);

    const p = ctrl.onModelChange('m1');
    await Promise.resolve();

    // Simulate chat deleted while PATCH is still in flight
    ctrl.chats.set([]);
    ctrl.chat.set(null);

    resolvePatch(jsonResponse({ id: 'c1', source_id: 's1', model: 'm1', thinking: 'low', updated_at: 't2' }));
    await p;

    expect(ctrl.chats()).toEqual([]);
    expect(ctrl.chat()).toBeNull();
  });

  it('ChatVizCardComponent.load clears panels() to null when fetch throws a network error', async () => {
    let shouldThrow = false;
    const fetchMock = vi.fn(async () => {
      if (shouldThrow) throw new TypeError('network error');
      return jsonResponse({
        meta: { id: 'v1', title: 'Chart' },
        spec: { kind: 'bar' },
        layout: { kind: 'single', panels: [{ id: 'p1', kind: 'bar', title: 'P1', rows: [] }] },
      });
    }) as typeof fetch;

    const { injector } = makeSharedInjector(fetchMock);
    const card = runInInjectionContext(injector, () => new ChatVizCardComponent());
    const ev: ChatVizEvent = { slug: 'fig-1', action: 'saved' };
    Object.defineProperty(card, 'event', { value: signal(ev) });

    await (card as unknown as { load: (e: ChatVizEvent) => Promise<void> }).load(ev);
    expect(card.panels()).not.toBeNull();

    shouldThrow = true;
    await (card as unknown as { load: (e: ChatVizEvent) => Promise<void> }).load(ev);
    expect(card.panels()).toBeNull();
    expect(card.error()).toContain('network error');
  });

  it('CheckComponent.load 404 branch records missing and advances cleanly even when busy() is true', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.includes('/api/knowledge/items/fn-1')) {
        return jsonResponse({ error: 'Not found' }, 404);
      }
      return jsonResponse({});
    }) as typeof fetch;

    const { injector, navSpy } = makeSharedInjector(fetchMock);
    const checkInjector = Injector.create({
      parent: injector,
      providers: [
        { provide: ActivatedRoute, useValue: { queryParamMap: new BehaviorSubject(convertToParamMap({ items: 'fn-1,fn-2' })).asObservable() } },
      ],
    });
    const comp = runInInjectionContext(checkInjector, () => new CheckComponent());
    comp.busy.set(true);

    await (comp as unknown as { load: (id: string) => Promise<void> }).load('fn-1');
    expect(comp.outcomes()['fn-1']).toBe('missing');
    expect(comp.index()).toBe(1);
    expect(navSpy).toHaveBeenCalled();
  });

  it('SourceViewerComponent supports configurable zoom (50–300%), ±10% steps, Ctrl/Cmd+wheel, localStorage, and dynamic stage width', () => {
    expect(clampPdfZoom(10)).toBe(50);
    expect(clampPdfZoom(113.4)).toBe(113);
    expect(clampPdfZoom(500)).toBe(300);
    expect(clampPdfZoom(Number.NaN)).toBe(100);

    const store = new Map<string, string>([[PDF_ZOOM_STORAGE_KEY, '115']]);
    const prevLS = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
    });
    let viewer: SourceViewerComponent | null = null;
    try {
      const { injector } = makeSharedInjector(vi.fn(async () => jsonResponse({})) as typeof fetch);
      viewer = runInInjectionContext(injector, () => new SourceViewerComponent());
      expect(viewer.zoom()).toBe(115);

      viewer.stepZoom(1);
      expect(viewer.zoom()).toBe(125);
      expect(store.get(PDF_ZOOM_STORAGE_KEY)).toBe('125');

      viewer.setZoom(137);
      expect(viewer.zoom()).toBe(137);
      expect(store.get(PDF_ZOOM_STORAGE_KEY)).toBe('137');

      // Clearing the zoom input restores current zoom instead of clamping "" -> 0 -> 50%
      const fakeZoomEl = { value: '', blur: vi.fn() } as unknown as HTMLInputElement;
      viewer.onZoomInputChange({ target: fakeZoomEl } as unknown as Event);
      expect(viewer.zoom()).toBe(137);
      expect(fakeZoomEl.value).toBe('137');
      expect(fakeZoomEl.blur).not.toHaveBeenCalled();

      const preventDefault = vi.fn();
      viewer.onPdfWheel({ ctrlKey: true, metaKey: false, deltaY: -100, preventDefault } as unknown as WheelEvent);
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(viewer.zoom()).toBe(147);

      const stage = runInInjectionContext(injector, () => new SourcePageStageComponent());
      const zoomSig = signal(150);
      Object.defineProperty(stage, 'zoom', { value: zoomSig });
      expect(stage.stageWidthPx()).toBe(1080);
      zoomSig.set(110);
      expect(stage.stageWidthPx()).toBe(792);
    } finally {
      viewer?.ngOnDestroy();
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevLS });
    }
  });

  it('Switching from a busy real chat to a new blank draft chat does not steal its pending send or queue', () => {
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    const { api, toast, ws, injector } = makeSharedInjector(vi.fn(async () => jsonResponse({})) as typeof fetch);
    const panelInjector = Injector.create({
      parent: injector,
      providers: [
        ...baseAngularProviders({ onDestroy: () => () => {} }, { effectScheduler }),
        { provide: ApiService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: WorkspaceStateService, useValue: ws },
      ],
    });
    const panel = runInInjectionContext(panelInjector, () => new ChatPanelComponent());
    const chatSig = signal<Record<string, unknown> | null>({ id: 'chat-A', kind: 'synth', messages: [] });
    const sendingSig = signal(false);
    Object.defineProperty(panel, 'mode', { value: signal<'reader' | 'synth' | 'manuscript'>('synth') });
    Object.defineProperty(panel, 'chat', { value: chatSig });
    Object.defineProperty(panel, 'sending', { value: sendingSig });
    flushEffects();

    // Send on real chat-A, mark sending=true, and queue a follow-up on chat-A
    panel.draft.set('First prompt on A');
    panel.submit();
    sendingSig.set(true);
    flushEffects();
    panel.draft.set('Queued follow-up on A');
    panel.submit();
    expect(ws.queuedChatMessages('chat-A')).toHaveLength(1);

    // User clicks + New chat while chat-A is still running -> switches to __draft__ (idle)
    chatSig.set({ id: '__draft__', _draft: true, kind: 'synth', messages: [] });
    sendingSig.set(false);
    flushEffects();

    // __draft__ must stay clean (no stolen draft, no false error, no stolen queue) and chat-A keeps its queue
    expect(panel.draft()).toBe('');
    expect(ws.chatErrors()['__draft__'] ?? '').toBe('');
    expect(ws.queuedChatMessages('__draft__')).toHaveLength(0);
    expect(ws.queuedChatMessages('chat-A')).toHaveLength(1);
    panel.ngOnDestroy();
  });

  it('enables /viz cards, viz: Refine chips (library off), and grading-safe CiteModal in manuscript mode', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost').pathname;
      if (url === '/api/synthesis/viz/ms-flow') {
        return jsonResponse({ meta: { id: 'viz-1', slug: 'ms-flow', title: 'Method Flow', scope: 'grading' }, spec: { kind: 'graph' }, layout: { kind: 'graph', nodes: [], edges: [] } });
      }
      if (url === '/api/sources/student-draft') {
        return jsonResponse({ id: 'src-ms', slug: 'student-draft', title: 'Student Draft', kind: 'manuscript', pages: 0 });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const { injector } = makeSharedInjector(fetchMock);
    const panel = runInInjectionContext(injector, () => new ChatPanelComponent());
    const modeSig = signal<'reader' | 'synth' | 'manuscript'>('manuscript');
    const searchLibSig = signal(false);
    const linkedSig = signal<string[]>(['viz:ms-flow', 'smith-2024']);
    const chatSig = signal<Record<string, unknown> | null>({
      id: 'chat-ms-1',
      kind: 'manuscript',
      messages: [
        { role: 'user', content: '/viz Map the student method' },
        { role: 'assistant', content: 'See [[viz:ms-flow]].', viz_events: [{ slug: 'ms-flow', title: 'Method Flow', action: 'created' }] },
      ],
    });
    Object.defineProperty(panel, 'mode', { value: modeSig });
    Object.defineProperty(panel, 'searchLibrary', { value: searchLibSig });
    Object.defineProperty(panel, 'linkedRefs', { value: linkedSig });
    Object.defineProperty(panel, 'chat', { value: chatSig });

    expect(panel.messageVizByIndex()[1].events.map((e) => e.slug)).toEqual(['ms-flow']);
    expect(panel.visibleLinkedRefs()).toEqual(['viz:ms-flow']);

    const sent: unknown[] = [];
    panel.send.subscribe((ev) => sent.push(ev));
    panel.draft.set('/viz Refine method flow');
    panel.submit();
    expect(sent).toHaveLength(1);
    expect((sent[0] as { content: string; linkedRefs: string[] }).content).toBe('/viz Refine method flow');
    expect((sent[0] as { content: string; linkedRefs: string[] }).linkedRefs).toEqual(['viz:ms-flow']);
    panel.ngOnDestroy();

    // CiteModalComponent opens grading viz directly via /api/synthesis/viz/{slug} and hides Synth/Reader jumps for grading
    const { CiteModalComponent } = await import('../shared/cite-modal.component');
    const cite = new CiteModalService();
    const { effectScheduler, flushEffects } = createTestEffectScheduler();
    const modalInjector = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef, { effectScheduler }),
        { provide: CiteModalService, useValue: cite },
        { provide: ApiService, useFactory: () => new ApiService() },
        { provide: Router, useValue: { navigate: vi.fn() } },
        { provide: WorkspaceStateService, useValue: { customClaimTypes: () => [] } },
      ],
    });
    const modal = runInInjectionContext(modalInjector, () => new CiteModalComponent());
    cite.openViz('ms-flow');
    flushEffects();
    await new Promise((r) => setTimeout(r, 15));
    expect(modal.activeKind()).toBe('viz');
    expect(modal.vizSlug()).toBe('ms-flow');
    expect(modal.vizScope()).toBe('grading');

    cite.openSource('student-draft');
    flushEffects();
    await new Promise((r) => setTimeout(r, 15));
    expect(modal.activeKind()).toBe('source');
    expect(modal.isManuscriptSource()).toBe(true);

    // openVizRecord routes bare text-only manuscript/attachment slugs to direct source lookup in grading viz
    cite.openVizRecord('interview-1', true);
    expect(cite.state()).toEqual({ kind: 'source', sourceRef: 'interview-1', page: undefined, quote: undefined, blockId: undefined });
    cite.openVizRecord('fn-123', true);
    expect(cite.state()).toEqual({ kind: 'item', itemId: 'fn-123' });
    cite.openVizRecord('interview-1', false);
    expect(cite.state()).toEqual({ kind: 'resolve', target: 'interview-1' });
  });

  it('Desk queue: filtered group summary/why, overflow kind mapping, filtered badge, and Coding expired filter', async () => {
    const { DeskComponent } = await import('../features/desk/desk.component');
    const { formatFilteredBadge } = await import('../features/desk/desk-queue.helpers');

    expect(formatFilteredBadge(2, 5, true)).toBe('2/5');
    expect(formatFilteredBadge(5, 5, true)).toBe(5);
    expect(formatFilteredBadge(2, 5, false)).toBe(2);

    const fetchMock = vi.fn(async () => jsonResponse({})) as unknown as typeof fetch;
    const { injector } = makeSharedInjector(fetchMock);
    const desk = runInInjectionContext(injector, () => new DeskComponent());

    const grp = {
      kind: 'review',
      ref: 'rev-1',
      title: 'Sleep Review',
      item_ids: ['f1', 'f2', 'c1'],
      objections: 0,
      expired: 0,
      source_count: 2,
      kind_counts: { finding: 2, cited: 1 },
      item_ids_by_kind: { finding: ['f1', 'f2'], cited: ['c1'] },
      collection_ids: ['col-1'],
    };
    desk.checkGroups.set([grp]);
    desk.queueCollections.set([{ id: 'col-1', name: 'Only Col', path: 'Only Col' }]);
    // Single collection + 0 unassigned produces 2 pills (< 3 threshold, so bar stays hidden)
    expect(desk.collectionFilterOptions().length).toBe(2);

    // Filtered groupKindSummary & groupWhy stay aligned with Check N
    desk.claimsKindFilter.set('finding');
    expect(desk.groupKindSummary(grp)).toBe('2 findings');
    expect(desk.groupWhy(grp)).toBe('of 3 in group');
    expect(desk.claimsCardBadge()).toBe('2/3');

    // Synthesis overflow query maps model:explanation -> explanation for Knowledge <select>
    desk.recentSyntheses.set([
      { id: 's1', kind: 'synthesized', effective_check_state: 'unchecked', collection_ids: [] },
      { id: 'm1', kind: 'model', model_type: 'explanation', effective_check_state: 'unchecked', collection_ids: [] },
    ]);
    desk.recentSynthesesTotal.set(25);
    desk.synthesisKindFilter.set('model:explanation');
    expect(desk.recentSynthesesOverflowQuery()['kind']).toBe('explanation');
    expect(desk.synthesesCardBadge()).toBe('1/2');

    // ChatStreamStoreService.migrateChatState preserves queued messages on draft rollback
    const { ChatStreamStoreService } = await import('./chat-stream-store.service');
    const streamStore = runInInjectionContext(injector, () => new ChatStreamStoreService());
    streamStore.enqueueChatMessage('chat-99', { rawDraft: 'follow up', content: 'follow up', stance: 'discuss' });
    streamStore.setChatDraft('chat-99', 'partial draft');
    streamStore.migrateChatState('chat-99', '__draft__');
    expect(streamStore.queuedChatMessages('chat-99')).toEqual([]);
    expect(streamStore.queuedChatMessages('__draft__').map((m) => m.content)).toEqual(['follow up']);
    expect(streamStore.getChatDraft('__draft__')).toBe('partial draft');
  });

  it('WorkspaceChatController.submitRenameChat preserves rename mode on failed PATCH and catches network errors on delete/stop', async () => {
    const { WorkspaceChatController } = await import('./workspace-chat-controller');
    const toast = new ToastService();
    const patchMock = vi.fn(async () => ({ error: { error: 'boom' } }));
    const deleteMock = vi.fn(async () => { throw new Error('offline'); });
    const stopMock = vi.fn(async () => { throw new Error('offline'); });

    const ctrl = new WorkspaceChatController({
      kind: 'synth',
      api: { client: { PATCH: patchMock, DELETE: deleteMock, POST: stopMock } } as never,
      toast,
      reloadChats: vi.fn(async () => {}),
      buildNewChatPayload: () => ({ kind: 'synth', title: 'New' }),
      buildTurnBody: () => ({}),
      turnErrorFallback: 'Turn failed',
    });
    ctrl.chats.set([{ id: 'chat-1', title: 'Old Title', running: true }]);
    ctrl.activeChatId.set('chat-1');
    ctrl.renamingChatId.set('chat-1');
    ctrl.renameChatTitle = 'New Title';

    await ctrl.submitRenameChat('chat-1');
    expect(ctrl.renamingChatId()).toBe('chat-1');
    expect(toast.toasts().some((t) => t.kind === 'success' && t.message === 'Chat renamed')).toBe(false);
    expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);

    await expect(ctrl.deleteChat('chat-1')).resolves.toBeUndefined();
    expect(toast.toasts().some((t) => t.message.includes('Delete failed'))).toBe(true);

    await expect(ctrl.onStopTurn()).resolves.toBeUndefined();
    expect(toast.toasts().some((t) => t.message.includes('Could not stop turn'))).toBe(true);
  });

  it('DocChatController migrates queued draft state forward on promotion and reports HTTP error on stopChat', async () => {
    const { DocChatController } = await import('./doc-chat');
    const toast = new ToastService();
    const migrated: Array<[string, string]> = [];
    const postMock = vi.fn(async (url: string) => {
      if (url === '/api/chats') {
        return { data: { id: 'chat-real-1', kind: 'reader', source_id: 'src-1', messages: [], scope: {} } };
      }
      if (url === '/api/chats/{chat_id}/turn') {
        return { data: { id: 'chat-real-1', kind: 'reader', source_id: 'src-1', messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }], scope: {} } };
      }
      if (url === '/api/chats/{chat_id}/stop') {
        return { error: { error: 'cannot stop' } };
      }
      return { data: {} };
    });

    const ctrl = new DocChatController({
      mode: 'reader',
      titlePrefix: 'Reader:',
      api: { client: { POST: postMock, GET: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() } } as never,
      ws: {
        queuedChatMessages: () => [],
        setChatQueuePaused: () => {},
        setChatError: () => {},
        markChatInactive: () => {},
        migrateChatState: (from: string, to: string) => migrated.push([from, to]),
      } as never,
      toast,
      getContextKey: () => 'src-1',
      getTargetSource: () => ({ id: 'src-1', title: 'Paper 1' }),
      getReaderContext: () => ({ page: 1, section: '' }),
      turnErrorFallback: 'Chat failed',
    });

    ctrl.chat.set({ id: '__draft__:reader:src-1', _draft: true, kind: 'reader', source_id: 'src-1', messages: [], scope: {} });
    await ctrl.sendTurn({
      content: 'Hi',
      propose: false,
      model: '',
      thinking: '',
      linkedRefs: [],
      stance: 'discuss',
      fullSource: false,
      searchLibrary: false,
      libraryCollections: [],
      librarySources: [],
      includeCurrentPage: false,
      contextPages: [],
      includeAnnotations: false,
      selectedAnnotationIds: null,
    });
    expect(migrated).toEqual([['__draft__:reader:src-1', 'chat-real-1']]);

    await ctrl.stopChat();
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('cannot stop'))).toBe(true);
  });
});

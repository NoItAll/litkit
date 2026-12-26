import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { ApiService } from './api.service';
import { EventsService } from './events.service';
import { ToastService } from './toast.service';

export interface WorkspaceModelOption {
  id: string;
  name?: string;
  provider?: string;
  model?: string;
  variants?: string[];
  context_limit?: number | null;
}

export interface EmbeddingModelOption {
  id: string;
  name: string;
  likely_embedding: boolean;
  parameter_size?: string;
  family?: string;
}

export interface EmbeddingStatus {
  ok: boolean;
  provider: string;
  default_model: string;
  active_model: string;
  configured_model: string;
  models: EmbeddingModelOption[];
  indexed_units: number;
  total_units: number;
  error: string;
}

export interface StanceMeta {
  label?: string;
  command?: string;
  hint?: string;
  description?: string;
  instruction?: string;
}

export interface ChatLiveTool {
  part: string;
  tool: string;
  status: string;
  title: string;
}

export interface ChatLiveUsage {
  tokens: number;
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  estimated?: boolean;
}

export interface ChatLiveStream {
  running: boolean;
  textParts: Record<string, string>;
  text: string;
  tools: ChatLiveTool[];
  usage?: ChatLiveUsage | null;
  status: string;
  error: string;
  updatedAt: number;
}

export interface QueuedChatMessage {
  id: string;
  rawDraft: string;
  content: string;
  stance: string;
  selection?: string;
  createdAt: number;
}

export function resolveSettingModel(
  settings: Record<string, unknown> | null | undefined,
  key: string,
): string {
  return String(settings?.[key] ?? '').trim();
}

export function firstLine(raw: unknown, maxLen = 160): string {
  const txt = String(raw ?? '').trim();
  if (!txt) return '';
  const line = txt.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? '';
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}

export function formatJobLabel(job: Record<string, unknown>): string {
  const cmd = String(job['cmd'] ?? '').trim();
  const args = String(job['args_text'] ?? '').trim();
  if (!cmd) return 'Background job';
  return args ? `/${cmd} ${args}` : `/${cmd}`;
}

const AGENT_POLL_OFFLINE_MS = 15_000;
const AGENT_POLL_ONLINE_MS = 60_000;
const JOBS_POLL_RUNNING_MS = 4_000;

@Injectable({ providedIn: 'root' })
export class WorkspaceStateService {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly summary = signal<Record<string, unknown> | null>(null);
  readonly signedOut = this.api.signedOut;
  readonly agentStatus = signal<Record<string, unknown> | null>(null);
  readonly embeddingStatus = signal<EmbeddingStatus | null>(null);
  readonly settings = signal<Record<string, unknown> | null>(null);
  readonly settingsLoaded = computed(() => this.settings() !== null);
  readonly stances = signal<Record<string, StanceMeta>>({});
  readonly settingsOpen = signal(false);
  readonly refreshingAgent = signal(false);
  readonly refreshingEmbeddings = signal(false);
  readonly jobs = signal<Record<string, unknown>[]>([]);
  readonly activeChatStreams = signal<Record<string, ChatLiveStream>>({});
  readonly lastCompletedChat = signal<{ chatId: string; seq: number } | null>(null);
  readonly chatQueues = signal<Record<string, QueuedChatMessage[]>>({});
  readonly chatQueuePaused = signal<Record<string, boolean>>({});
  readonly chatErrors = signal<Record<string, string>>({});
  lastSettingsTrigger: HTMLElement | null = null;

  private readonly chatDrafts = new Map<string, string>();
  private queuedMsgSeq = 0;
  private readonly seenJobStatuses = new Map<string, string>();
  private initialJobsLoaded = false;
  private chatCompleteSeq = 0;
  private lastChatEventSeq = 0;
  private refreshSeq = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private agentPollTimer: ReturnType<typeof setTimeout> | null = null;
  private jobsPollTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private refreshQueued = false;
  private initialRefreshDone = false;
  private settingsPatchSeq = 0;
  private agentReqSeq = 0;
  private embedReqSeq = 0;
  private jobsReqSeq = 0;
  private readonly onVisibilityChange = (): void => this.handleVisibilityChange();

  readonly online = computed<boolean>(() => {
    const chk = this.agentStatus()?.['check'] as Record<string, unknown> | undefined;
    return Boolean(chk?.['ok']);
  });

  readonly agentVersion = computed<string>(() => {
    const chk = this.agentStatus()?.['check'] as Record<string, unknown> | undefined;
    return String(chk?.['version'] ?? '');
  });

  readonly agentError = computed<string>(() => {
    const chk = this.agentStatus()?.['check'] as Record<string, unknown> | undefined;
    return String(chk?.['error'] ?? '').trim();
  });

  readonly activeChatIds = computed<string[]>(() => {
    const raw = this.agentStatus()?.['active_chat_ids'];
    return Array.isArray(raw) ? raw.map((x) => String(x ?? '')).filter(Boolean) : [];
  });

  readonly runningJobs = computed(() => this.jobs().filter((j) => j['status'] === 'running'));
  readonly recentJobs = computed(() => this.jobs().filter((j) => j['status'] !== 'running'));
  readonly runningJobCount = computed(() => this.runningJobs().length);
  readonly failedJobs = computed(() => this.jobs().filter((j) => j['status'] === 'error'));
  readonly latestFailedJob = computed(() => this.failedJobs()[0] ?? null);

  readonly models = computed<WorkspaceModelOption[]>(() => {
    const raw = (this.agentStatus()?.['models'] as Record<string, unknown>[] | undefined) ?? [];
    return raw
      .map((m) => {
        const rawLim = m['context_limit'];
        const context_limit = typeof rawLim === 'number' && Number.isFinite(rawLim) && rawLim > 0 ? Math.round(rawLim) : null;
        return {
          id: String(m['id'] ?? ''),
          name: m['name'] ? String(m['name']) : undefined,
          provider: m['provider'] ? String(m['provider']) : undefined,
          model: m['model'] ? String(m['model']) : undefined,
          variants: Array.isArray(m['variants'])
            ? (m['variants'] as unknown[]).map((v) => String(v ?? '').trim()).filter(Boolean)
            : [],
          context_limit,
        };
      })
      .filter((m) => Boolean(m.id));
  });

  isModelUnavailable(modelId: string): boolean {
    const id = (modelId || '').trim();
    if (!id) return false;
    if (!this.online() || this.models().length === 0) return false;
    return !this.models().some((m) => m.id === id);
  }

  modelVariants(modelId: string): string[] {
    const eff = this.effectivePrimaryModel(modelId);
    if (!eff) return [];
    return this.models().find((m) => m.id === eff)?.variants ?? [];
  }

  modelContextLimit(modelId: string): number | null {
    const eff = this.effectivePrimaryModel(modelId);
    if (!eff) return null;
    return this.models().find((m) => m.id === eff)?.context_limit ?? null;
  }

  readonly opencodeDefaultModel = computed<string>(() => {
    const dm = this.agentStatus()?.['default_model'] as Record<string, unknown> | string | null | undefined;
    if (!dm) return '';
    if (typeof dm === 'string') return dm;
    return String(dm['id'] ?? '');
  });

  readonly defaultModel = computed<string>(() =>
    resolveSettingModel(this.settings(), 'default_model') || this.opencodeDefaultModel(),
  );

  readonly smallModel = computed<string>(() => resolveSettingModel(this.settings(), 'small_model'));

  effectivePrimaryModel(override?: string | null): string {
    return (override || '').trim() || this.defaultModel();
  }

  effectiveSmallModel(override?: string | null, fallbackPrimary?: string | null): string {
    return (override || '').trim() || this.smallModel() || this.effectivePrimaryModel(fallbackPrimary);
  }


  readonly permissions = computed<Record<string, unknown>[]>(
    () => (this.agentStatus()?.['permissions'] as Record<string, unknown>[] | undefined) ?? [],
  );

  readonly questions = computed<Record<string, unknown>[]>(
    () => (this.agentStatus()?.['questions'] as Record<string, unknown>[] | undefined) ?? [],
  );

  constructor() {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    const chatSub = this.events.chatEvents$.subscribe((evWrap) => {
      if (!evWrap.chat_id || evWrap.seq === this.lastChatEventSeq) return;
      this.lastChatEventSeq = evWrap.seq;
      this.handleChatStreamEvent(evWrap.chat_id, evWrap.event);
    });
    const agentSub = this.events.agentEvents$.subscribe((ev) => {
      if (this.api.signedOut()) return;
      this.agentStatus.update((prev) => {
        const prevChk = (prev?.['check'] as Record<string, unknown> | undefined) ?? {};
        return {
          ...(prev ?? {}),
          hub_connected: ev.online,
          check: {
            ...prevChk,
            ok: ev.online,
          },
        };
      });
      void this.refreshAgent();
    });
    this.destroyRef.onDestroy(() => {
      chatSub.unsubscribe();
      agentSub.unsubscribe();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
      }
      if (this.refreshTimer !== null) {
        clearTimeout(this.refreshTimer);
        this.refreshTimer = null;
      }
      if (this.agentPollTimer !== null) {
        clearTimeout(this.agentPollTimer);
        this.agentPollTimer = null;
      }
      if (this.jobsPollTimer !== null) {
        clearTimeout(this.jobsPollTimer);
        this.jobsPollTimer = null;
      }
    });
    void this.loadStances();
    effect(() => {
      this.events.revision();
      if (untracked(() => this.api.signedOut())) return;
      if (!this.initialRefreshDone) {
        this.initialRefreshDone = true;
        void this.refresh();
      } else {
        this.scheduleRefresh();
      }
    });
    effect(() => {
      this.events.jobsRevision();
      this.events.reconnectRevision();
      if (untracked(() => this.api.signedOut())) return;
      void this.refreshAgent();
      void this.refreshJobs();
    });
  }

  private isDocumentHidden(): boolean {
    return typeof document !== 'undefined' && Boolean(document.hidden);
  }

  private handleVisibilityChange(): void {
    if (this.isDocumentHidden()) {
      if (this.agentPollTimer !== null) {
        clearTimeout(this.agentPollTimer);
        this.agentPollTimer = null;
      }
      if (this.jobsPollTimer !== null) {
        clearTimeout(this.jobsPollTimer);
        this.jobsPollTimer = null;
      }
      return;
    }
    if (this.api.signedOut()) return;
    void this.refreshAgent();
    void this.refreshJobs();
  }

  private scheduleAgentPoll(): void {
    if (this.agentPollTimer !== null) {
      clearTimeout(this.agentPollTimer);
      this.agentPollTimer = null;
    }
    if (this.isDocumentHidden() || this.api.signedOut()) return;
    const delay = this.online() ? AGENT_POLL_ONLINE_MS : AGENT_POLL_OFFLINE_MS;
    this.agentPollTimer = setTimeout(() => {
      this.agentPollTimer = null;
      if (this.isDocumentHidden() || this.api.signedOut()) return;
      void this.refreshAgent();
    }, delay);
  }

  private scheduleJobsPoll(): void {
    if (this.jobsPollTimer !== null) {
      clearTimeout(this.jobsPollTimer);
      this.jobsPollTimer = null;
    }
    if (this.runningJobCount() === 0 || this.isDocumentHidden() || this.api.signedOut()) return;
    this.jobsPollTimer = setTimeout(() => {
      this.jobsPollTimer = null;
      if (this.runningJobCount() === 0 || this.isDocumentHidden() || this.api.signedOut()) return;
      void this.refreshJobs();
    }, JOBS_POLL_RUNNING_MS);
  }

  getChatDraft(chatId: string): string {
    return chatId ? (this.chatDrafts.get(chatId) ?? '') : '';
  }

  setChatDraft(chatId: string, text: string): void {
    if (!chatId) return;
    if (text) this.chatDrafts.set(chatId, text);
    else this.chatDrafts.delete(chatId);
  }

  queuedChatMessages(chatId: string): QueuedChatMessage[] {
    return chatId ? (this.chatQueues()[chatId] ?? []) : [];
  }

  isChatQueuePaused(chatId: string): boolean {
    return chatId ? Boolean(this.chatQueuePaused()[chatId]) : false;
  }

  enqueueChatMessage(
    chatId: string,
    msg: { rawDraft: string; content: string; stance: string; selection?: string },
  ): QueuedChatMessage | null {
    if (!chatId) return null;
    const item: QueuedChatMessage = {
      id: `qmsg-${++this.queuedMsgSeq}`,
      rawDraft: msg.rawDraft,
      content: msg.content,
      stance: msg.stance,
      selection: msg.selection || undefined,
      createdAt: Date.now(),
    };
    this.chatQueues.update((map) => ({
      ...map,
      [chatId]: [...(map[chatId] ?? []), item],
    }));
    return item;
  }

  unshiftQueuedChatMessage(
    chatId: string,
    msg: { rawDraft: string; content: string; stance: string; selection?: string },
  ): QueuedChatMessage | null {
    if (!chatId) return null;
    const item: QueuedChatMessage = {
      id: `qmsg-${++this.queuedMsgSeq}`,
      rawDraft: msg.rawDraft,
      content: msg.content,
      stance: msg.stance,
      selection: msg.selection || undefined,
      createdAt: Date.now(),
    };
    this.chatQueues.update((map) => ({
      ...map,
      [chatId]: [item, ...(map[chatId] ?? [])],
    }));
    return item;
  }

  setChatError(chatId: string, err: string): void {
    if (!chatId) return;
    this.chatErrors.update((map) => {
      if (!err && !(chatId in map)) return map;
      const next = { ...map };
      if (err) next[chatId] = err;
      else delete next[chatId];
      return next;
    });
  }

  markChatInactive(chatId: string): void {
    if (!chatId) return;
    const st = this.agentStatus();
    if (!st) return;
    const raw = st['active_chat_ids'];
    if (!Array.isArray(raw) || !raw.some((x) => String(x ?? '') === chatId)) return;
    this.agentStatus.set({
      ...st,
      active_chat_ids: raw.filter((x) => String(x ?? '') !== chatId),
    });
  }

  shiftQueuedChatMessage(chatId: string): QueuedChatMessage | null {
    if (!chatId) return null;
    const list = this.chatQueues()[chatId] ?? [];
    if (list.length === 0) return null;
    const [head, ...rest] = list;
    this.chatQueues.update((map) => {
      const next = { ...map };
      if (rest.length > 0) next[chatId] = rest;
      else delete next[chatId];
      return next;
    });
    if (rest.length === 0) {
      this.setChatQueuePaused(chatId, false);
    }
    return head;
  }

  removeQueuedChatMessage(chatId: string, msgId: string): void {
    if (!chatId || !msgId) return;
    let emptyNow = false;
    this.chatQueues.update((map) => {
      const cur = map[chatId];
      if (!cur) return map;
      const rest = cur.filter((m) => m.id !== msgId);
      const next = { ...map };
      if (rest.length > 0) next[chatId] = rest;
      else {
        delete next[chatId];
        emptyNow = true;
      }
      return next;
    });
    if (emptyNow) this.setChatQueuePaused(chatId, false);
  }

  clearChatQueue(chatId: string): void {
    if (!chatId) return;
    this.chatQueues.update((map) => {
      if (!(chatId in map)) return map;
      const next = { ...map };
      delete next[chatId];
      return next;
    });
    this.setChatQueuePaused(chatId, false);
  }

  setChatQueuePaused(chatId: string, paused: boolean): void {
    if (!chatId) return;
    this.chatQueuePaused.update((map) => {
      if (!paused && !(chatId in map)) return map;
      const next = { ...map };
      if (paused) next[chatId] = true;
      else delete next[chatId];
      return next;
    });
  }

  activeChatStream(chatId: string): ChatLiveStream | null {
    return chatId ? (this.activeChatStreams()[chatId] ?? null) : null;
  }

  markChatStreamStart(chatId: string): void {
    if (!chatId) return;
    this.activeChatStreams.update((map) => ({
      ...map,
      [chatId]: {
        running: true,
        textParts: {},
        text: '',
        tools: [],
        status: 'Thinking…',
        error: '',
        updatedAt: Date.now(),
      },
    }));
  }

  clearChatStream(chatId: string): void {
    if (!chatId) return;
    this.markChatInactive(chatId);
    this.activeChatStreams.update((map) => {
      if (!(chatId in map)) return map;
      const next = { ...map };
      delete next[chatId];
      return next;
    });
  }

  private handleChatStreamEvent(chatId: string, ev: Record<string, unknown>): void {
    const t = String(ev['t'] ?? '');
    if (t === 'done' || t === 'stopped') {
      this.clearChatStream(chatId);
      this.lastCompletedChat.set({ chatId, seq: ++this.chatCompleteSeq });
      return;
    }
    this.activeChatStreams.update((map) => {
      const prev: ChatLiveStream = map[chatId] ?? {
        running: true,
        textParts: {},
        text: '',
        tools: [],
        status: 'Thinking…',
        error: '',
        updatedAt: Date.now(),
      };
      if (t === 'delta') {
        const part = String(ev['part'] ?? 'default');
        const chunk = String(ev['text'] ?? '');
        const textParts = { ...prev.textParts, [part]: (prev.textParts[part] ?? '') + chunk };
        return {
          ...map,
          [chatId]: {
            ...prev,
            running: true,
            textParts,
            text: Object.values(textParts).join('\n\n'),
            status: 'Writing…',
            updatedAt: Date.now(),
          },
        };
      }
      if (t === 'text') {
        const part = String(ev['part'] ?? 'default');
        const full = String(ev['text'] ?? '');
        if (!full) return map;
        const textParts = { ...prev.textParts, [part]: full };
        return {
          ...map,
          [chatId]: {
            ...prev,
            running: true,
            textParts,
            text: Object.values(textParts).join('\n\n'),
            status: 'Writing…',
            updatedAt: Date.now(),
          },
        };
      }
      if (t === 'tool') {
        const part = String(ev['part'] ?? `${ev['tool']}:${prev.tools.length}`);
        const tool = String(ev['tool'] ?? 'tool');
        const status = String(ev['status'] ?? 'running');
        const title = String(ev['title'] ?? '');
        const item: ChatLiveTool = { part, tool, status, title };
        const idx = prev.tools.findIndex((x) => x.part === part);
        const tools = idx >= 0 ? prev.tools.map((x, i) => (i === idx ? item : x)) : [...prev.tools, item];
        return {
          ...map,
          [chatId]: {
            ...prev,
            running: true,
            tools,
            status: status === 'running' ? `Running ${tool}…` : 'Thinking…',
            updatedAt: Date.now(),
          },
        };
      }
      if (t === 'usage') {
        const tokens = Number(ev['tokens'] ?? 0);
        if (!Number.isFinite(tokens) || tokens <= 0) return map;
        return {
          ...map,
          [chatId]: {
            ...prev,
            running: true,
            usage: {
              tokens: Math.round(tokens),
              input: Number(ev['input'] ?? 0) || 0,
              output: Number(ev['output'] ?? 0) || 0,
              cache_read: Number(ev['cache_read'] ?? 0) || 0,
              cache_write: Number(ev['cache_write'] ?? 0) || 0,
              estimated: Boolean(ev['estimated']),
            },
            updatedAt: Date.now(),
          },
        };
      }
      if (t === 'compaction') {
        const phase = String(ev['phase'] ?? '');
        const usage = ev['usage'] as Record<string, unknown> | undefined;
        const nextUsage =
          usage && Number(usage['tokens'] ?? 0) > 0
            ? {
                tokens: Math.round(Number(usage['tokens'])),
                input: Number(usage['input'] ?? 0) || 0,
                output: Number(usage['output'] ?? 0) || 0,
                cache_read: Number(usage['cache_read'] ?? 0) || 0,
                cache_write: Number(usage['cache_write'] ?? 0) || 0,
                estimated: Boolean(usage['estimated']),
              }
            : prev.usage;
        return {
          ...map,
          [chatId]: {
            ...prev,
            running: true,
            usage: nextUsage,
            status: phase === 'started' ? 'Compacting chat history…' : (prev.text ? prev.status : 'Thinking…'),
            updatedAt: Date.now(),
          },
        };
      }
      if (t === 'status') {
        const st = String(ev['status'] ?? '');
        return {
          ...map,
          [chatId]: {
            ...prev,
            running: true,
            status: st === 'compacting' ? 'Compacting chat history…' : (prev.text ? prev.status : 'Thinking…'),
            updatedAt: Date.now(),
          },
        };
      }
      if (t === 'retry') {
        return {
          ...map,
          [chatId]: {
            ...prev,
            running: true,
            status: `Retrying… ${String(ev['message'] ?? '')}`.trim(),
            updatedAt: Date.now(),
          },
        };
      }
      if (t === 'error') {
        const msg = String(ev['message'] ?? 'Agent error');
        return {
          ...map,
          [chatId]: {
            ...prev,
            error: msg,
            status: msg,
            updatedAt: Date.now(),
          },
        };
      }
      return map;
    });
  }

  private scheduleRefresh(delayMs = 500): void {
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      if (this.api.signedOut()) return;
      void this.refresh();
    }, delayMs);
  }

  private async loadStances(): Promise<void> {
    try {
      const res = await this.api.client.GET('/api/stances');
      if (res.data) {
        this.stances.set(res.data as Record<string, StanceMeta>);
      }
    } catch {
      // Ignore transient network errors
    }
  }

  async refresh(): Promise<void> {
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.refreshInFlight) {
      this.refreshQueued = true;
      await this.refreshInFlight;
      return;
    }
    const run = (async () => {
      try {
        do {
          this.refreshQueued = false;
          const seq = ++this.refreshSeq;
          try {
            const [sum, set] = await Promise.all([
              this.api.client.GET('/api/workspace/summary'),
              this.api.client.GET('/api/settings'),
            ]);
            if (seq !== this.refreshSeq) continue;
            if (sum.data) this.summary.set(sum.data as Record<string, unknown>);
            if (set.data) this.settings.set(set.data as Record<string, unknown>);
          } catch {
            // Ignore transient network errors
          }
        } while (this.refreshQueued && !this.api.signedOut());
      } finally {
        this.refreshInFlight = null;
      }
    })();
    this.refreshInFlight = run;
    await run;
  }

  async refreshAgent(): Promise<void> {
    const seq = ++this.agentReqSeq;
    this.refreshingAgent.set(true);
    try {
      const st = await this.api.client.GET('/api/agent/status');
      if (seq !== this.agentReqSeq) return;
      if (st.data) this.agentStatus.set(st.data as Record<string, unknown>);
    } catch {
      // Ignore transient network errors
    } finally {
      if (seq === this.agentReqSeq) {
        this.refreshingAgent.set(false);
        this.scheduleAgentPoll();
      }
    }
  }

  async refreshJobs(limit = 20): Promise<Record<string, unknown>[] | null> {
    const seq = ++this.jobsReqSeq;
    try {
      const res = await this.api.client.GET('/api/jobs', { params: { query: { limit } } });
      if (seq !== this.jobsReqSeq) return null;
      if (res.error || !res.data) return null;
      const list = res.data as Record<string, unknown>[];
      this.reconcileJobNotifications(list);
      this.jobs.set(list);
      return list;
    } catch {
      return null;
    } finally {
      if (seq === this.jobsReqSeq) this.scheduleJobsPoll();
    }
  }

  private reconcileJobNotifications(list: Record<string, unknown>[]): void {
    if (!this.initialJobsLoaded) {
      this.initialJobsLoaded = true;
      for (const j of list) {
        const id = String(j['id'] ?? '');
        if (id) this.seenJobStatuses.set(id, String(j['status'] ?? ''));
      }
      return;
    }
    for (const j of list) {
      const id = String(j['id'] ?? '');
      if (!id) continue;
      const nextStatus = String(j['status'] ?? '');
      const prevStatus = this.seenJobStatuses.get(id);
      this.seenJobStatuses.set(id, nextStatus);
      if (prevStatus === nextStatus) continue;
      if (nextStatus === 'error' && (prevStatus === 'running' || prevStatus === undefined)) {
        const reason = firstLine(j['output_md'] || j['error']);
        const label = formatJobLabel(j);
        this.toast.show(reason ? `${label} failed: ${reason}` : `${label} failed`, 'error');
      } else if (nextStatus === 'done' && prevStatus === 'running') {
        const label = formatJobLabel(j);
        this.toast.show(`${label} finished`, 'success');
      }
    }
  }

  async refreshEmbeddings(): Promise<void> {
    const seq = ++this.embedReqSeq;
    this.refreshingEmbeddings.set(true);
    try {
      const st = await this.api.client.GET('/api/embeddings/models');
      if (seq !== this.embedReqSeq) return;
      if (st.data) this.embeddingStatus.set(st.data as unknown as EmbeddingStatus);
    } catch {
      // Ignore transient network errors
    } finally {
      if (seq === this.embedReqSeq) this.refreshingEmbeddings.set(false);
    }
  }

  async updateSettings(patch: Record<string, unknown>): Promise<boolean> {
    const patchSeq = ++this.settingsPatchSeq;
    this.refreshSeq++;
    try {
      const res = await this.api.client.PATCH('/api/settings', {
        body: patch as never,
      });
      if (res.error) {
        this.toast.show(String((res.error as Record<string, unknown>)['error'] ?? 'Failed to save settings'), 'error');
        return false;
      }
      if (res.data && patchSeq === this.settingsPatchSeq) {
        this.refreshSeq++;
        this.settings.set(res.data as Record<string, unknown>);
      }
      if ('embed_model' in patch || 'embed_doc_prefix' in patch || 'embed_query_prefix' in patch) {
        void this.refreshEmbeddings();
      }
      this.toast.show('Settings saved', 'success');
      return true;
    } catch {
      this.toast.show('Failed to save settings', 'error');
      return false;
    }
  }

  openSettings(): void {
    if (
      typeof document !== 'undefined' &&
      typeof HTMLElement !== 'undefined' &&
      document.activeElement instanceof HTMLElement
    ) {
      this.lastSettingsTrigger = document.activeElement;
    }
    this.settingsOpen.set(true);
    void this.refresh();
    void this.refreshAgent();
    void this.refreshEmbeddings();
  }

  closeSettings(): void {
    this.settingsOpen.set(false);
  }
}

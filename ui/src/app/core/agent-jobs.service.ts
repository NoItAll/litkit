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
export class AgentJobsService {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly agentStatus = signal<Record<string, unknown> | null>(null);
  readonly refreshingAgent = signal(false);
  readonly jobs = signal<Record<string, unknown>[]>([]);

  private readonly seenJobStatuses = new Map<string, string>();
  private initialJobsLoaded = false;
  private agentPollTimer: ReturnType<typeof setTimeout> | null = null;
  private jobsPollTimer: ReturnType<typeof setTimeout> | null = null;
  private agentReqSeq = 0;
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
        const context_limit =
          typeof rawLim === 'number' && Number.isFinite(rawLim) && rawLim > 0 ? Math.round(rawLim) : null;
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

  readonly opencodeDefaultModel = computed<string>(() => {
    const dm = this.agentStatus()?.['default_model'] as Record<string, unknown> | string | null | undefined;
    if (!dm) return '';
    if (typeof dm === 'string') return dm;
    return String(dm['id'] ?? '');
  });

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
      agentSub.unsubscribe();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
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

  isModelUnavailable(modelId: string): boolean {
    const id = (modelId || '').trim();
    if (!id) return false;
    if (!this.online() || this.models().length === 0) return false;
    return !this.models().some((m) => m.id === id);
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
}

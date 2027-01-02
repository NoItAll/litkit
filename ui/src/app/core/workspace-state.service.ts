import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { AgentJobsService, type WorkspaceModelOption, firstLine, formatJobLabel } from './agent-jobs.service';
import { ApiService } from './api.service';
import {
  type ChatLiveStream,
  type ChatLiveTool,
  type ChatLiveUsage,
  ChatStreamStoreService,
  type QueuedChatMessage,
} from './chat-stream-store.service';
import { EventsService } from './events.service';
import { ToastService } from './toast.service';
import { CustomClaimType, extractError, formatClaimTypeSlug, slugifyClaimType } from './ui-utils';

export {
  firstLine,
  formatJobLabel,
  type WorkspaceModelOption,
} from './agent-jobs.service';
export {
  type ChatLiveStream,
  type ChatLiveTool,
  type ChatLiveUsage,
  type QueuedChatMessage,
} from './chat-stream-store.service';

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

export function resolveSettingModel(
  settings: Record<string, unknown> | null | undefined,
  key: string,
): string {
  return String(settings?.[key] ?? '').trim();
}

@Injectable({ providedIn: 'root' })
export class WorkspaceStateService {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly chatStreams = inject(ChatStreamStoreService, { optional: true }) ?? new ChatStreamStoreService();
  readonly agentJobs = inject(AgentJobsService, { optional: true }) ?? new AgentJobsService();

  readonly summary = signal<Record<string, unknown> | null>(null);
  readonly signedOut = this.api.signedOut;
  readonly agentStatus = this.agentJobs.agentStatus;
  readonly embeddingStatus = signal<EmbeddingStatus | null>(null);
  readonly settings = signal<Record<string, unknown> | null>(null);
  readonly settingsLoaded = computed(() => this.settings() !== null);
  readonly stances = signal<Record<string, StanceMeta>>({});
  readonly settingsOpen = signal(false);
  readonly refreshingAgent = this.agentJobs.refreshingAgent;
  readonly refreshingEmbeddings = signal(false);
  readonly jobs = this.agentJobs.jobs;
  readonly activeChatStreams = this.chatStreams.activeChatStreams;
  readonly lastCompletedChat = this.chatStreams.lastCompletedChat;
  readonly completedChats$ = this.chatStreams.completedChats$;
  readonly chatQueues = this.chatStreams.chatQueues;
  readonly chatQueuePaused = this.chatStreams.chatQueuePaused;
  readonly chatErrors = this.chatStreams.chatErrors;

  private refreshSeq = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private refreshQueued = false;
  private initialRefreshDone = false;
  private settingsPatchSeq = 0;
  private embedReqSeq = 0;

  readonly online = this.agentJobs.online;
  readonly agentVersion = this.agentJobs.agentVersion;
  readonly agentError = this.agentJobs.agentError;
  readonly activeChatIds = this.agentJobs.activeChatIds;
  readonly runningJobs = this.agentJobs.runningJobs;
  readonly recentJobs = this.agentJobs.recentJobs;
  readonly runningJobCount = this.agentJobs.runningJobCount;
  readonly failedJobs = this.agentJobs.failedJobs;
  readonly latestFailedJob = this.agentJobs.latestFailedJob;
  readonly models = this.agentJobs.models;
  readonly opencodeDefaultModel = this.agentJobs.opencodeDefaultModel;
  readonly permissions = this.agentJobs.permissions;
  readonly questions = this.agentJobs.questions;

  isModelUnavailable(modelId: string): boolean {
    return this.agentJobs.isModelUnavailable(modelId);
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

  readonly defaultModel = computed<string>(() =>
    resolveSettingModel(this.settings(), 'default_model') || this.opencodeDefaultModel(),
  );

  readonly smallModel = computed<string>(() => resolveSettingModel(this.settings(), 'small_model'));

  readonly secondReaderModel = computed<string>(() => resolveSettingModel(this.settings(), 'second_reader_model'));

  readonly customClaimTypes = computed<CustomClaimType[]>(() => {
    const raw = this.settings()?.['custom_claim_types'];
    if (!Array.isArray(raw)) return [];
    const out: CustomClaimType[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const slug = String(rec['slug'] ?? '').trim().toLowerCase();
      const label = String(rec['label'] ?? '').trim();
      const description = String(rec['description'] ?? '').trim();
      if (slug && label) out.push({ slug, label, description });
    }
    return out;
  });

  claimTypeBySlug(slug: string | null | undefined): CustomClaimType | undefined {
    const clean = (slug || '').trim().toLowerCase();
    if (!clean) return undefined;
    return this.customClaimTypes().find((t) => t.slug === clean);
  }

  claimTypeLabel(slug: string | null | undefined): string {
    return formatClaimTypeSlug(String(slug ?? ''), this.customClaimTypes());
  }

  async addCustomClaimType(label: string, description = ''): Promise<CustomClaimType> {
    const cleanLabel = (label || '').trim();
    if (!cleanLabel) throw new Error('Claim type name is required.');
    const slug = slugifyClaimType(cleanLabel);
    if (!slug) throw new Error('Claim type name must include letters or digits.');
    const cur = this.customClaimTypes();
    if (cur.some((t) => t.slug === slug)) {
      throw new Error(`Claim type "${cleanLabel}" already exists.`);
    }
    const created: CustomClaimType = { slug, label: cleanLabel, description: (description || '').trim() };
    const next: CustomClaimType[] = [...cur, created];
    const result = await this.patchSettingsGuarded(
      { custom_claim_types: next },
      { silentToast: true, fallbackError: 'Failed to add custom claim type' },
    );
    if (!result.ok) {
      throw new Error(result.error ?? 'Failed to add custom claim type');
    }
    return created;
  }

  effectivePrimaryModel(override?: string | null): string {
    return (override || '').trim() || this.defaultModel();
  }

  effectiveSmallModel(override?: string | null, fallbackPrimary?: string | null): string {
    return (override || '').trim() || this.smallModel() || this.effectivePrimaryModel(fallbackPrimary);
  }

  constructor() {
    const unsubClear = this.chatStreams.onStreamCleared((chatId) => this.agentJobs.markChatInactive(chatId));
    this.destroyRef.onDestroy(() => {
      unsubClear();
      if (this.refreshTimer !== null) {
        clearTimeout(this.refreshTimer);
        this.refreshTimer = null;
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
  }

  getChatDraft(chatId: string): string {
    return this.chatStreams.getChatDraft(chatId);
  }

  setChatDraft(chatId: string, text: string): void {
    this.chatStreams.setChatDraft(chatId, text);
  }

  queuedChatMessages(chatId: string): QueuedChatMessage[] {
    return this.chatStreams.queuedChatMessages(chatId);
  }

  isChatQueuePaused(chatId: string): boolean {
    return this.chatStreams.isChatQueuePaused(chatId);
  }

  enqueueChatMessage(
    chatId: string,
    msg: { rawDraft: string; content: string; stance: string; selection?: string },
  ): QueuedChatMessage | null {
    return this.chatStreams.enqueueChatMessage(chatId, msg);
  }

  unshiftQueuedChatMessage(
    chatId: string,
    msg: { rawDraft: string; content: string; stance: string; selection?: string },
  ): QueuedChatMessage | null {
    return this.chatStreams.unshiftQueuedChatMessage(chatId, msg);
  }

  setChatError(chatId: string, err: string): void {
    this.chatStreams.setChatError(chatId, err);
  }

  markChatInactive(chatId: string): void {
    this.agentJobs.markChatInactive(chatId);
  }

  shiftQueuedChatMessage(chatId: string): QueuedChatMessage | null {
    return this.chatStreams.shiftQueuedChatMessage(chatId);
  }

  removeQueuedChatMessage(chatId: string, msgId: string): void {
    this.chatStreams.removeQueuedChatMessage(chatId, msgId);
  }

  clearChatQueue(chatId: string): void {
    this.chatStreams.clearChatQueue(chatId);
  }

  setChatQueuePaused(chatId: string, paused: boolean): void {
    this.chatStreams.setChatQueuePaused(chatId, paused);
  }

  activeChatStream(chatId: string): ChatLiveStream | null {
    return this.chatStreams.activeChatStream(chatId);
  }

  markChatStreamStart(chatId: string): void {
    this.chatStreams.markChatStreamStart(chatId);
  }

  clearChatStream(chatId: string): void {
    this.chatStreams.clearChatStream(chatId);
  }

  migrateChatState(fromId: string, toId: string): void {
    this.chatStreams.migrateChatState(fromId, toId);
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
          if (Object.keys(this.stances()).length === 0) {
            void this.loadStances();
          }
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
    await this.agentJobs.refreshAgent();
  }

  async refreshJobs(limit = 20): Promise<Record<string, unknown>[] | null> {
    return this.agentJobs.refreshJobs(limit);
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

  private async patchSettingsGuarded(
    patch: Record<string, unknown>,
    opts?: { silentToast?: boolean; fallbackError?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    const fallback = opts?.fallbackError ?? 'Failed to save settings';
    const patchSeq = ++this.settingsPatchSeq;
    this.refreshSeq++;
    try {
      const res = await this.api.client.PATCH('/api/settings', {
        body: patch as never,
      });
      if (res.error) {
        const msg = extractError(res.error, fallback);
        if (!opts?.silentToast) this.toast.show(msg, 'error');
        return { ok: false, error: msg };
      }
      if (res.data && patchSeq === this.settingsPatchSeq) {
        this.refreshSeq++;
        this.settings.set(res.data as Record<string, unknown>);
      }
      if ('embed_model' in patch || 'embed_doc_prefix' in patch || 'embed_query_prefix' in patch) {
        void this.refreshEmbeddings();
      }
      if (!opts?.silentToast) this.toast.show('Settings saved', 'success');
      return { ok: true };
    } catch (e) {
      const msg = extractError(e, fallback);
      if (!opts?.silentToast) this.toast.show(msg, 'error');
      return { ok: false, error: msg };
    }
  }

  async updateSettings(patch: Record<string, unknown>): Promise<boolean> {
    const res = await this.patchSettingsGuarded(patch);
    return res.ok;
  }

  openSettings(): void {
    this.settingsOpen.set(true);
    void this.refresh();
    void this.refreshAgent();
    void this.refreshEmbeddings();
  }

  closeSettings(): void {
    this.settingsOpen.set(false);
  }
}

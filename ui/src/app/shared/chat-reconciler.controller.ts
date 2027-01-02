import { computed, signal } from '@angular/core';
import { ApiService } from '../core/api.service';
import { isDraftChatId } from '../core/chat-scope';
import { ToastService } from '../core/toast.service';
import { extractError } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';

export interface PendingSend {
  chatId: string;
  originDraftId?: string;
  rawDraft: string;
  content: string;
  stance: string;
  selection?: string;
  prevCount: number;
  sawRunning: boolean;
  stopped?: boolean;
}

export interface ChatReconcilerConfig {
  api: ApiService;
  ws: WorkspaceStateService;
  toast: ToastService;
  isDestroyed: () => boolean;
  getChat: () => Record<string, unknown> | null;
  getChatId: () => string;
  getSending: () => boolean;
  getIsRunning: () => boolean;
  getHasSessionHistory: () => boolean;
  getMessages: () => Record<string, unknown>[];
  getDraft: () => string;
  setDraftOnly: (text: string) => void;
  getMapped: () => Record<string, unknown> | null;
  clearMapped: () => void;
  closeMenusForCompact: () => void;
  emitChatUpdated: (updated: Record<string, unknown>) => void;
  emitStop: () => void;
}

/**
 * Plain-TS Signal controller for chat server reconciliation, optimistic overrides,
 * pending-send failure recovery / draft promotion, stop, undo, and compaction.
 */
export class ChatReconcilerController {
  readonly syncedChatOverride = signal<Record<string, unknown> | null>(null);
  private syncedOverrideFromBase: Record<string, unknown> | null = null;
  readonly undoingMessageIndex = signal<number | null>(null);
  private readonly compactingChatIds = signal<Set<string>>(new Set());
  readonly compacting = computed<boolean>(() => {
    const cid = this.cfg.getChatId();
    return Boolean(cid && this.compactingChatIds().has(cid));
  });
  private readonly pendingSends = signal<Map<string, PendingSend>>(new Map());
  private readonly prevSendingByChat = new Map<string, boolean>();
  reconcilePollTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcileBackoffMs = 3000;
  private reconcileSeq = 0;

  readonly currentPendingSend = computed<PendingSend | null>(() => this.getPendingSend(this.cfg.getChatId()));

  constructor(private readonly cfg: ChatReconcilerConfig) {}

  dispose(): void {
    this.stopReconcilePoll();
  }

  getPendingSend(chatId: string): PendingSend | null {
    return chatId ? (this.pendingSends().get(chatId) ?? null) : null;
  }

  setPendingSend(chatId: string, token: PendingSend | null): void {
    if (!chatId) return;
    this.pendingSends.update((map) => {
      const next = new Map(map);
      if (token) next.set(chatId, token);
      else next.delete(chatId);
      return next;
    });
  }

  hasChatCaughtUp(base: Record<string, unknown> | null, ov: Record<string, unknown>): boolean {
    if (!base || String(base['id'] ?? '') !== String(ov['id'] ?? '')) return false;
    if (base === ov) return true;
    if (this.syncedOverrideFromBase !== null && base === this.syncedOverrideFromBase) return false;
    const baseMsgs = (base['messages'] as Record<string, unknown>[] | undefined) ?? [];
    const ovMsgs = (ov['messages'] as Record<string, unknown>[] | undefined) ?? [];
    if (baseMsgs.length > ovMsgs.length) return true;
    if (baseMsgs.length < ovMsgs.length) return false;
    if (Boolean(base['running']) && !Boolean(ov['running'])) return false;
    return String(base['updated_at'] ?? '') >= String(ov['updated_at'] ?? '');
  }

  clearOverrideIfCaughtUp(base: Record<string, unknown> | null): void {
    const ov = this.syncedChatOverride();
    if (ov && this.hasChatCaughtUp(base, ov)) {
      this.syncedOverrideFromBase = null;
      this.syncedChatOverride.set(null);
    }
  }

  applySyncedChat(chatId: string, updated: Record<string, unknown>, fromBase: Record<string, unknown> | null): void {
    if (this.cfg.getChatId() === chatId) {
      this.syncedOverrideFromBase = fromBase;
      this.syncedChatOverride.set(updated);
    }
    this.cfg.emitChatUpdated(updated);
    if (this.hasChatCaughtUp(this.cfg.getChat(), updated)) {
      this.syncedOverrideFromBase = null;
      this.syncedChatOverride.set(null);
    }
  }

  /**
   * Handles chat ID transitions: returns true when migrating state across a draft promotion/rollback,
   * or false for a normal chat switch so the caller can close popovers and reload the new chat draft.
   */
  handleChatIdChange(prevCid: string, cid: string): boolean {
    this.syncedOverrideFromBase = null;
    this.syncedChatOverride.set(null);
    this.undoingMessageIndex.set(null);
    this.stopReconcilePoll();

    const prevPending = prevCid ? this.getPendingSend(prevCid) : null;
    const promotingDraft = Boolean(
      prevCid &&
      cid &&
      isDraftChatId(prevCid) &&
      !isDraftChatId(cid) &&
      prevPending &&
      this.cfg.getSending() &&
      this.cfg.getMessages().length <= 1,
    );
    const rollingBackDraft = Boolean(
      prevCid &&
      cid &&
      !isDraftChatId(prevCid) &&
      isDraftChatId(cid) &&
      prevPending &&
      prevPending.originDraftId === cid,
    );
    if (!promotingDraft && !rollingBackDraft) {
      return false;
    }
    if (prevPending) {
      this.setPendingSend(prevCid, null);
      this.setPendingSend(cid, {
        ...prevPending,
        chatId: cid,
        originDraftId: promotingDraft ? prevCid : undefined,
        sawRunning: prevPending.sawRunning || this.cfg.getSending(),
      });
    }
    const wasPrevSending = this.prevSendingByChat.get(prevCid);
    if (wasPrevSending !== undefined) {
      this.prevSendingByChat.delete(prevCid);
      this.prevSendingByChat.set(cid, wasPrevSending);
    }
    const prevQueued = this.cfg.ws.queuedChatMessages(prevCid);
    const wasPaused = Boolean(this.cfg.ws.chatQueuePaused()[prevCid]);
    if (prevQueued.length > 0) {
      for (const qm of prevQueued) {
        this.cfg.ws.enqueueChatMessage(cid, {
          rawDraft: qm.rawDraft,
          content: qm.content,
          stance: qm.stance,
          selection: qm.selection,
        });
      }
      this.cfg.ws.clearChatQueue(prevCid);
      if (wasPaused) {
        this.cfg.ws.setChatQueuePaused(cid, true);
      }
    }
    const curDraft = this.cfg.getDraft();
    if (curDraft) {
      this.cfg.ws.setChatDraft(prevCid, '');
      this.cfg.ws.setChatDraft(cid, curDraft);
    } else {
      this.cfg.setDraftOnly(this.cfg.ws.getChatDraft(cid));
    }
    return true;
  }

  reconcilePendingSendOutcome(
    cid: string,
    isSendingNow: boolean,
    msgs: Record<string, unknown>[],
    recordedErr: string,
    pending: PendingSend | null,
  ): void {
    const prevSending = cid ? (this.prevSendingByChat.get(cid) ?? false) : false;
    if (pending && pending.chatId === cid) {
      let curPending = pending;
      if (isSendingNow && !curPending.sawRunning) {
        curPending = { ...curPending, sawRunning: true };
        this.setPendingSend(cid, curPending);
      }
      const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
      const gotReply = msgs.length > curPending.prevCount && lastMsg !== null && String(lastMsg['role'] ?? '') !== 'user';
      if (gotReply) {
        this.cfg.ws.setChatError(cid, '');
        this.cfg.ws.clearChatStream(cid);
        this.setPendingSend(cid, null);
      } else if (!isSendingNow && ((prevSending && curPending.sawRunning) || Boolean(recordedErr))) {
        if (curPending.stopped) {
          this.cfg.ws.clearChatStream(cid);
          this.setPendingSend(cid, null);
        } else {
          // Turn ended without a reply — preserve failed message without overwriting anything user is typing
          let preservedInQueue = false;
          if (!this.cfg.getDraft().trim()) {
            this.cfg.setDraftOnly(curPending.rawDraft);
            this.cfg.ws.setChatDraft(cid, curPending.rawDraft);
          } else {
            this.cfg.ws.unshiftQueuedChatMessage(cid, {
              rawDraft: curPending.rawDraft,
              content: curPending.content,
              stance: curPending.stance,
              selection: curPending.selection,
            });
            preservedInQueue = true;
          }
          if (this.cfg.ws.queuedChatMessages(cid).length > 0) {
            this.cfg.ws.setChatQueuePaused(cid, true);
          }
          const streamErr = this.cfg.ws.activeChatStream(cid)?.error || '';
          const latestToastErr = [...this.cfg.toast.toasts()].reverse().find((t) => t.kind === 'error')?.message ?? '';
          const offlineErr = !this.cfg.ws.online()
            ? (this.cfg.ws.agentError() || 'Agent server is offline. Start it with bin/litkit-sbx serve and try again.')
            : '';
          const fallback = preservedInQueue
            ? 'Message could not be sent — moved back to the front of your paused queue.'
            : 'Message could not be sent. Your draft was preserved — try again.';
          this.cfg.ws.setChatError(cid, recordedErr || streamErr || latestToastErr || offlineErr || fallback);
          this.cfg.ws.clearChatStream(cid);
          this.setPendingSend(cid, null);
          void this.cfg.ws.refreshAgent();
        }
      }
    }
    if (cid) {
      this.prevSendingByChat.set(cid, isSendingNow);
    }
  }

  stopReconcilePoll(): void {
    this.reconcileBackoffMs = 3000;
    if (this.reconcilePollTimer) {
      clearTimeout(this.reconcilePollTimer);
      this.reconcilePollTimer = null;
    }
  }

  scheduleReconcilePoll(chatId: string, delayMs = 3000): void {
    if (this.cfg.isDestroyed()) return;
    if (this.reconcilePollTimer) {
      clearTimeout(this.reconcilePollTimer);
      this.reconcilePollTimer = null;
    }
    this.reconcilePollTimer = setTimeout(() => {
      this.reconcilePollTimer = null;
      if (this.cfg.isDestroyed() || this.cfg.getChatId() !== chatId || this.cfg.getSending()) return;
      void this.reconcileChatFromServer(chatId);
    }, delayMs);
  }

  async reconcileChatFromServer(chatId: string): Promise<void> {
    if (this.cfg.isDestroyed() || !chatId || isDraftChatId(chatId)) return;
    const seq = ++this.reconcileSeq;
    const rescheduleOnError = () => {
      if (!this.cfg.isDestroyed() && seq === this.reconcileSeq && this.cfg.getChatId() === chatId && !this.cfg.getSending()) {
        const delay = this.reconcileBackoffMs;
        this.reconcileBackoffMs = Math.min(15_000, this.reconcileBackoffMs * 2);
        this.scheduleReconcilePoll(chatId, delay);
      }
    };
    try {
      const ch = this.cfg.getChat();
      const query: { kind?: string; source_id?: string } = {};
      if (ch?.['kind']) query.kind = String(ch['kind']);
      if (ch?.['source_id']) query.source_id = String(ch['source_id']);
      const res = await this.cfg.api.client.GET('/api/chats', { params: { query } });
      if (this.cfg.isDestroyed() || seq !== this.reconcileSeq || this.cfg.getChatId() !== chatId) return;
      if (res.error || !res.data) {
        rescheduleOnError();
        return;
      }
      this.reconcileBackoffMs = 3000;
      if (this.cfg.getSending()) {
        this.stopReconcilePoll();
        return;
      }
      const found = (res.data as Record<string, unknown>[]).find((c) => String(c['id'] ?? '') === chatId);
      if (!found) return;
      if (!this.hasChatCaughtUp(this.cfg.getChat(), found)) {
        this.applySyncedChat(chatId, found, null);
      }
      if (Boolean(found['running']) && !this.cfg.getSending()) {
        this.scheduleReconcilePoll(chatId);
      } else {
        this.stopReconcilePoll();
      }
    } catch {
      rescheduleOnError();
    }
  }

  async onStop(): Promise<void> {
    const cid = this.cfg.getChatId();
    const curPending = this.getPendingSend(cid);
    if (curPending && curPending.chatId === cid) {
      this.setPendingSend(cid, { ...curPending, stopped: true });
    }
    if (cid && this.cfg.ws.queuedChatMessages(cid).length > 0) {
      this.cfg.ws.setChatQueuePaused(cid, true);
    }
    this.cfg.emitStop();
    if (cid && !isDraftChatId(cid) && !this.cfg.getSending()) {
      try {
        const res = await this.cfg.api.client.POST('/api/chats/{chat_id}/stop', { params: { path: { chat_id: cid } } });
        if (res.error) {
          this.cfg.toast.show(extractError(res.error, 'Could not stop chat'), 'error');
        }
      } catch (err) {
        this.cfg.toast.show(extractError(err, 'Could not stop chat'), 'error');
      }
      if (this.cfg.isDestroyed()) return;
      this.cfg.ws.clearChatStream(cid);
      void this.reconcileChatFromServer(cid);
    }
  }

  async undoChatSession(msgOrSessionId: Record<string, unknown> | string, msgIndex?: number): Promise<void> {
    if (this.cfg.getIsRunning() || this.undoingMessageIndex() !== null) return;
    const isObj = typeof msgOrSessionId === 'object' && msgOrSessionId !== null;
    const sid = (isObj ? String(msgOrSessionId['session_id'] ?? '') : String(msgOrSessionId ?? '')).trim();
    const cid = this.cfg.getChatId();
    const idx =
      typeof msgIndex === 'number' && Number.isInteger(msgIndex) && msgIndex >= 0
        ? msgIndex
        : isObj
          ? this.cfg.getMessages().indexOf(msgOrSessionId)
          : -1;
    if (cid && !isDraftChatId(cid) && idx >= 0) {
      const body: { expected_ts?: string; expected_session_id?: string } = {};
      if (isObj) {
        const msgTs = String(msgOrSessionId['ts'] ?? msgOrSessionId['at'] ?? '');
        if (msgTs) body.expected_ts = msgTs;
        if (sid) body.expected_session_id = sid;
      }
      this.undoingMessageIndex.set(idx);
      try {
        const res = await this.cfg.api.client.POST('/api/chats/{chat_id}/messages/{message_index}/undo', {
          params: { path: { chat_id: cid, message_index: idx } },
          body,
        });
        if (res.error) {
          this.cfg.toast.show(extractError(res.error, 'Undo conflict'), 'error');
          return;
        }
        const data = (res.data ?? {}) as Record<string, unknown>;
        const updated = data['chat'] as Record<string, unknown> | undefined;
        if (isObj && this.cfg.getMapped() === msgOrSessionId) {
          this.cfg.clearMapped();
        }
        const pending = this.getPendingSend(cid);
        if (pending) {
          const removed = (data['deleted_message'] ? 1 : 0) + (data['deleted_user_message'] ? 1 : 0);
          this.setPendingSend(cid, { ...pending, prevCount: Math.max(0, pending.prevCount - removed) });
        }
        if (updated && String(updated['id'] ?? '') === cid) {
          this.applySyncedChat(cid, updated, this.cfg.getChat());
        }
        const undone = (data['undone_revisions'] as unknown[] | undefined)?.length ?? 0;
        const deletedTurn = Boolean(data['deleted_user_message']);
        this.cfg.toast.show(
          undone
            ? 'Chat changes undone'
            : deletedTurn
              ? 'Messages removed (no recorded changes to undo)'
              : 'Message removed (no recorded changes to undo)',
          'success',
        );
        await this.cfg.ws.refresh();
      } catch {
        this.cfg.toast.show('Undo failed', 'error');
      } finally {
        this.undoingMessageIndex.set(null);
      }
      return;
    }
    if (!sid) return;
    const revAfter = isObj && typeof msgOrSessionId['rev_after'] === 'number' ? msgOrSessionId['rev_after'] : undefined;
    const revMax = isObj && typeof msgOrSessionId['rev_max'] === 'number' ? msgOrSessionId['rev_max'] : undefined;
    const body: { session_ids: string[]; after_rev_id?: number; max_rev_id?: number } = { session_ids: [sid] };
    if (revAfter !== undefined && revMax !== undefined) {
      body.after_rev_id = revAfter;
      body.max_rev_id = revMax;
    }
    try {
      const res = await this.cfg.api.client.POST('/api/undo', { body });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Undo conflict'), 'error');
        return;
      }
      const undone = (res.data?.['undone_revisions'] as unknown[] | undefined)?.length ?? 0;
      this.cfg.toast.show(undone ? 'Chat changes undone' : 'Nothing to undo', 'success');
      await this.cfg.ws.refresh();
    } catch {
      this.cfg.toast.show('Undo failed', 'error');
    }
  }

  async compactChat(): Promise<void> {
    const cid = this.cfg.getChatId();
    if (!cid || isDraftChatId(cid) || this.compactingChatIds().has(cid)) return;
    if (!this.cfg.getHasSessionHistory()) {
      this.cfg.toast.show('Send at least one message before compacting this chat.', 'info');
      return;
    }
    if (this.cfg.getIsRunning()) {
      this.cfg.toast.show('Wait for the current turn to finish before compacting.', 'info');
      return;
    }
    this.cfg.closeMenusForCompact();
    this.compactingChatIds.update((set) => {
      const next = new Set(set);
      next.add(cid);
      return next;
    });
    this.cfg.ws.setChatError(cid, '');
    try {
      const res = await this.cfg.api.client.POST('/api/chats/{chat_id}/compact', {
        params: { path: { chat_id: cid } },
      });
      if (res.error || !res.data) {
        const msg = extractError(res.error, 'Could not compact chat history');
        this.cfg.ws.setChatError(cid, msg);
        this.cfg.toast.show(msg, 'error');
        return;
      }
      const updated = res.data as Record<string, unknown>;
      if (!this.cfg.isDestroyed()) {
        this.applySyncedChat(cid, updated, this.cfg.getChat());
        this.cfg.toast.show('Chat history compacted', 'success');
      }
    } catch {
      const msg = 'Could not compact chat history — network error';
      this.cfg.ws.setChatError(cid, msg);
      this.cfg.toast.show(msg, 'error');
    } finally {
      this.compactingChatIds.update((set) => {
        if (!set.has(cid)) return set;
        const next = new Set(set);
        next.delete(cid);
        return next;
      });
      this.cfg.ws.clearChatStream(cid);
    }
  }
}

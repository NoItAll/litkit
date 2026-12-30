import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { Subject } from 'rxjs';
import { EventsService } from './events.service';

export interface ChatLiveTool {
  part: string;
  tool: string;
  status: string;
  title: string;
  permission_denied?: boolean;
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

export function parseLiveUsage(raw: Record<string, unknown> | null | undefined): ChatLiveUsage | null {
  if (!raw) return null;
  const tokens = Number(raw['tokens'] ?? 0);
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  return {
    tokens: Math.round(tokens),
    input: Number(raw['input'] ?? 0) || 0,
    output: Number(raw['output'] ?? 0) || 0,
    cache_read: Number(raw['cache_read'] ?? 0) || 0,
    cache_write: Number(raw['cache_write'] ?? 0) || 0,
    estimated: Boolean(raw['estimated']),
  };
}

function formatPermissionEvent(ev: Record<string, unknown>): {
  permName: string;
  toolLabel: string;
  patternsText: string;
} {
  const permName = String(ev['permission'] ?? 'permission').trim() || 'permission';
  const permTitle = String(ev['title'] ?? '').trim();
  const rawPatterns = Array.isArray(ev['patterns']) ? ev['patterns'] : [];
  const patterns = rawPatterns.map((p) => String(p ?? '').trim()).filter(Boolean);
  return {
    permName,
    toolLabel: permTitle ? `${permTitle}: ${permName}` : permName,
    patternsText: patterns.join(', '),
  };
}

function createInitialStream(now: number): ChatLiveStream {
  return {
    running: true,
    textParts: {},
    text: '',
    tools: [],
    status: 'Thinking…',
    error: '',
    updatedAt: now,
  };
}

/**
 * Pure reducer for a single chat stream event.
 * Returns `null` when the stream ends (`done` / `stopped`), `'unchanged'` when no state update is needed,
 * or the next `ChatLiveStream` snapshot.
 */
export function reduceChatStreamEvent(
  current: ChatLiveStream | undefined,
  ev: Record<string, unknown>,
  now = Date.now(),
): ChatLiveStream | null | 'unchanged' {
  const t = String(ev['t'] ?? '');
  if (t === 'done' || t === 'stopped') {
    return null;
  }
  const prev = current ?? createInitialStream(now);

  if (t === 'delta') {
    const part = String(ev['part'] ?? 'default');
    const chunk = String(ev['text'] ?? '');
    const textParts = { ...prev.textParts, [part]: (prev.textParts[part] ?? '') + chunk };
    return {
      ...prev,
      running: true,
      textParts,
      text: Object.values(textParts).join('\n\n'),
      status: 'Writing…',
      updatedAt: now,
    };
  }
  if (t === 'text') {
    const part = String(ev['part'] ?? 'default');
    const full = String(ev['text'] ?? '');
    if (!full) return 'unchanged';
    const textParts = { ...prev.textParts, [part]: full };
    return {
      ...prev,
      running: true,
      textParts,
      text: Object.values(textParts).join('\n\n'),
      status: 'Writing…',
      updatedAt: now,
    };
  }
  if (t === 'tool') {
    const part = String(ev['part'] ?? `${ev['tool']}:${prev.tools.length}`);
    const tool = String(ev['tool'] ?? 'tool');
    const status = String(ev['status'] ?? 'running');
    const title = String(ev['title'] ?? '');
    const permission_denied = Boolean(ev['permission_denied']);
    const item: ChatLiveTool = permission_denied
      ? { part, tool, status, title, permission_denied: true }
      : { part, tool, status, title };
    const baseTools =
      status === 'error' && permission_denied
        ? prev.tools.filter(
            (x) =>
              !(
                x.part.startsWith('perm:') &&
                x.status === 'error' &&
                x.permission_denied &&
                (x.tool === tool || x.tool.endsWith(`: ${tool}`) || x.tool === 'permission')
              ),
          )
        : prev.tools;
    const idx = baseTools.findIndex((x) => x.part === part);
    const tools = idx >= 0 ? baseTools.map((x, i) => (i === idx ? item : x)) : [...baseTools, item];
    const nextStatus =
      status === 'running'
        ? `Running ${tool}…`
        : status === 'error' && permission_denied
          ? `Permission denied: ${tool}`
          : 'Thinking…';
    return {
      ...prev,
      running: true,
      tools,
      status: nextStatus,
      updatedAt: now,
    };
  }
  if (t === 'permission') {
    const permId = String(ev['id'] ?? `${prev.tools.length}`);
    const part = `perm:${permId}`;
    const { toolLabel, patternsText } = formatPermissionEvent(ev);
    const item: ChatLiveTool = {
      part,
      tool: toolLabel,
      status: 'waiting',
      title: patternsText,
    };
    const idx = prev.tools.findIndex((x) => x.part === part);
    const tools = idx >= 0 ? prev.tools.map((x, i) => (i === idx ? item : x)) : [...prev.tools, item];
    return {
      ...prev,
      running: true,
      tools,
      status: 'Waiting for permission…',
      updatedAt: now,
    };
  }
  if (t === 'permission-done') {
    const permId = String(ev['id'] ?? '');
    const part = `perm:${permId}`;
    const decision = String(ev['decision'] ?? '').trim().toLowerCase();
    const rejected =
      ['reject', 'rejected', 'deny', 'denied'].includes(decision) || Boolean(ev['permission_denied']);
    const cancelled = !rejected && !decision;
    const idx = prev.tools.findIndex((x) => x.part === part);
    let tools = prev.tools;
    if (idx >= 0) {
      const cur = prev.tools[idx];
      const suffix = 'Permission denied (rejected)';
      const nextTitle = rejected
        ? cur.title.includes(suffix)
          ? cur.title
          : cur.title
            ? `${cur.title} - ${suffix}`
            : suffix
        : cur.title;
      const updated: ChatLiveTool = rejected
        ? { ...cur, status: 'error', title: nextTitle, permission_denied: true }
        : cancelled
          ? { ...cur, status: 'cancelled', permission_denied: false }
          : { ...cur, status: 'completed', permission_denied: false };
      tools = prev.tools.map((x, i) => (i === idx ? updated : x));
    } else if (rejected) {
      const { permName, toolLabel, patternsText } = formatPermissionEvent(ev);
      const already = prev.tools.some(
        (x) =>
          !x.part.startsWith('perm:') &&
          x.status === 'error' &&
          x.permission_denied &&
          (x.tool === toolLabel || x.tool === permName),
      );
      if (!already) {
        tools = [
          ...prev.tools,
          {
            part,
            tool: toolLabel,
            status: 'error',
            title: patternsText ? `${patternsText} - Permission denied (rejected)` : 'Permission denied (rejected)',
            permission_denied: true,
          },
        ];
      }
    }
    const stillWaiting = tools.some((x) => x.status === 'waiting');
    const nextStatus = stillWaiting
      ? 'Waiting for permission…'
      : prev.text
        ? prev.status === 'Waiting for permission…'
          ? 'Writing…'
          : prev.status
        : 'Thinking…';
    return {
      ...prev,
      running: true,
      tools,
      status: nextStatus,
      updatedAt: now,
    };
  }
  if (t === 'usage') {
    const parsed = parseLiveUsage(ev);
    if (!parsed) return 'unchanged';
    return {
      ...prev,
      running: true,
      usage: parsed,
      updatedAt: now,
    };
  }
  if (t === 'compaction') {
    const phase = String(ev['phase'] ?? '');
    const parsedUsage = parseLiveUsage(ev['usage'] as Record<string, unknown> | undefined);
    return {
      ...prev,
      running: true,
      usage: parsedUsage ?? prev.usage,
      status: phase === 'started' ? 'Compacting chat history…' : prev.text ? prev.status : 'Thinking…',
      updatedAt: now,
    };
  }
  if (t === 'status') {
    const st = String(ev['status'] ?? '');
    return {
      ...prev,
      running: true,
      status: st === 'compacting' ? 'Compacting chat history…' : prev.text ? prev.status : 'Thinking…',
      updatedAt: now,
    };
  }
  if (t === 'retry') {
    return {
      ...prev,
      running: true,
      status: `Retrying… ${String(ev['message'] ?? '')}`.trim(),
      updatedAt: now,
    };
  }
  if (t === 'error') {
    const msg = String(ev['message'] ?? 'Agent error');
    return {
      ...prev,
      error: msg,
      status: msg,
      updatedAt: now,
    };
  }
  return 'unchanged';
}

@Injectable({ providedIn: 'root' })
export class ChatStreamStoreService {
  private readonly events = inject(EventsService);
  private readonly destroyRef = inject(DestroyRef);

  readonly activeChatStreams = signal<Record<string, ChatLiveStream>>({});
  readonly lastCompletedChat = signal<{ chatId: string; seq: number } | null>(null);
  readonly completedChats$ = new Subject<{ chatId: string; seq: number }>();
  readonly chatQueues = signal<Record<string, QueuedChatMessage[]>>({});
  readonly chatQueuePaused = signal<Record<string, boolean>>({});
  readonly chatErrors = signal<Record<string, string>>({});

  private readonly chatDrafts = new Map<string, string>();
  private queuedMsgSeq = 0;
  private chatCompleteSeq = 0;
  private lastChatEventSeq = 0;
  private readonly clearListeners = new Set<(chatId: string) => void>();

  constructor() {
    const chatSub = this.events.chatEvents$.subscribe((evWrap) => {
      if (!evWrap.chat_id || evWrap.seq === this.lastChatEventSeq) return;
      this.lastChatEventSeq = evWrap.seq;
      this.handleChatStreamEvent(evWrap.chat_id, evWrap.event);
    });
    this.destroyRef.onDestroy(() => {
      chatSub.unsubscribe();
      this.clearListeners.clear();
    });
  }

  onStreamCleared(cb: (chatId: string) => void): () => void {
    this.clearListeners.add(cb);
    return () => this.clearListeners.delete(cb);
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

  private insertQueuedChatMessage(
    chatId: string,
    msg: { rawDraft: string; content: string; stance: string; selection?: string },
    position: 'push' | 'unshift',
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
    this.chatQueues.update((map) => {
      const cur = map[chatId] ?? [];
      return {
        ...map,
        [chatId]: position === 'unshift' ? [item, ...cur] : [...cur, item],
      };
    });
    return item;
  }

  enqueueChatMessage(
    chatId: string,
    msg: { rawDraft: string; content: string; stance: string; selection?: string },
  ): QueuedChatMessage | null {
    return this.insertQueuedChatMessage(chatId, msg, 'push');
  }

  unshiftQueuedChatMessage(
    chatId: string,
    msg: { rawDraft: string; content: string; stance: string; selection?: string },
  ): QueuedChatMessage | null {
    return this.insertQueuedChatMessage(chatId, msg, 'unshift');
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
      [chatId]: createInitialStream(Date.now()),
    }));
  }

  clearChatStream(chatId: string): void {
    if (!chatId) return;
    for (const cb of this.clearListeners) cb(chatId);
    this.activeChatStreams.update((map) => {
      if (!(chatId in map)) return map;
      const next = { ...map };
      delete next[chatId];
      return next;
    });
  }

  migrateChatState(fromId: string, toId: string): void {
    if (!fromId || !toId || fromId === toId) return;
    const draft = this.chatDrafts.get(fromId);
    if (draft !== undefined) {
      if (!this.chatDrafts.has(toId)) this.chatDrafts.set(toId, draft);
      this.chatDrafts.delete(fromId);
    }
    const fromQueue = this.chatQueues()[fromId];
    if (fromQueue && fromQueue.length > 0) {
      this.chatQueues.update((map) => {
        const existing = map[toId] ?? [];
        const next = { ...map, [toId]: [...fromQueue, ...existing] };
        delete next[fromId];
        return next;
      });
    }
    if (this.chatQueuePaused()[fromId]) {
      this.chatQueuePaused.update((map) => {
        const next = { ...map, [toId]: true };
        delete next[fromId];
        return next;
      });
    }
    const err = this.chatErrors()[fromId];
    if (err) {
      this.chatErrors.update((map) => {
        const next = { ...map, [toId]: map[toId] || err };
        delete next[fromId];
        return next;
      });
    }
  }

  private handleChatStreamEvent(chatId: string, ev: Record<string, unknown>): void {
    const t = String(ev['t'] ?? '');
    if (t === 'done' || t === 'stopped') {
      this.clearChatStream(chatId);
      const payload = { chatId, seq: ++this.chatCompleteSeq };
      this.lastCompletedChat.set(payload);
      this.completedChats$.next(payload);
      return;
    }
    this.activeChatStreams.update((map) => {
      const next = reduceChatStreamEvent(map[chatId], ev);
      if (next === 'unchanged' || next === null) return map;
      return { ...map, [chatId]: next };
    });
  }
}

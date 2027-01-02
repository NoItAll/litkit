import { ApiService } from './api.service';
import { ToastService } from './toast.service';
import { asRecord, extractError } from './ui-utils';

export type ChatRecord = Record<string, unknown>;

export const DRAFT_CHAT_PREFIX = '__draft__';
export const DRAFT_CHAT_ID = DRAFT_CHAT_PREFIX;

export interface ScopeState {
  manuscripts: string[];
  search_library: boolean;
  collections: string[];
  sources: string[];
  clusters: string[];
  codebooks: string[];
  studies: string[];
  review: string;
  note_ids: string[];
  linked_refs: string[];
}

export function parseScope(raw: unknown): ScopeState {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const strArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
  return {
    manuscripts: strArr(obj['manuscripts']),
    search_library: Boolean(obj['search_library']),
    collections: strArr(obj['collections']),
    sources: strArr(obj['sources']),
    clusters: strArr(obj['clusters']),
    codebooks: strArr(obj['codebooks']),
    studies: strArr(obj['studies']),
    review: typeof obj['review'] === 'string' ? obj['review'].trim() : '',
    note_ids: strArr(obj['note_ids']),
    linked_refs: strArr(obj['linked_refs']),
  };
}

export function serializeScope(s: ScopeState): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (s.manuscripts.length > 0) out['manuscripts'] = s.manuscripts;
  if (s.search_library) out['search_library'] = true;
  if (s.collections.length > 0) out['collections'] = s.collections;
  if (s.sources.length > 0) out['sources'] = s.sources;
  if (s.clusters.length > 0) out['clusters'] = s.clusters;
  if (s.codebooks.length > 0) out['codebooks'] = s.codebooks;
  if (s.studies.length > 0) out['studies'] = s.studies;
  if (s.review) out['review'] = s.review;
  if (s.note_ids.length > 0) out['note_ids'] = s.note_ids;
  if (s.linked_refs.length > 0) out['linked_refs'] = s.linked_refs;
  return out;
}

export function hasResearchScope(s: ScopeState): boolean {
  return (
    s.collections.length > 0 ||
    s.sources.length > 0 ||
    s.clusters.length > 0 ||
    s.codebooks.length > 0 ||
    s.studies.length > 0 ||
    Boolean(s.review)
  );
}

export function hasAnyGradingScope(s: ScopeState): boolean {
  return s.manuscripts.length > 0 || s.search_library || hasResearchScope(s);
}

export function isDraftChatId(id: string | null | undefined): boolean {
  const clean = String(id ?? '').trim();
  return !clean || clean === DRAFT_CHAT_PREFIX || clean.startsWith(`${DRAFT_CHAT_PREFIX}:`);
}

export function isDraftChat(ch: ChatRecord | null | undefined): boolean {
  if (!ch) return false;
  return Boolean(ch['_draft']) || isDraftChatId(String(ch['id'] ?? ''));
}

export interface ChatScopePatcherOptions {
  api: ApiService;
  toast: ToastService;
  getChat: () => ChatRecord | null;
  setChat: (next: ChatRecord) => void;
  updateChatList: (chatId: string, updater: (chat: ChatRecord) => ChatRecord) => void;
  /** Optional context key (e.g. active sourceId or dossier slug) captured at call time to guard against cross-context races. */
  getContextKey?: () => string;
}

export interface ChatScopePatchRequest {
  /** Keys to merge into chat.scope. Passing `undefined` deletes the key from scope. */
  patch: Record<string, unknown>;
  /** Fallback toast message on API or network error. */
  errorMessage: string;
  /**
   * Invoked on rollback when at least one patched key is still live and the chat is active.
   * Receives the last server-confirmed scope and the exact list of keys reverted so callers
   * can restore only live keys from server-confirmed state without clobbering newer writes.
   */
  rollbackSignals?: (revertedScope: Record<string, unknown>, revertedKeys: readonly string[]) => void;
}

export function applyScopePatch(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next;
}

/**
 * Merges non-message chat metadata returned by PATCH /api/chats/{chat_id} into a live
 * chat record without ever overwriting `messages` (preventing post-turn clobbering).
 */
export function mergeChatMetadata(
  live: ChatRecord,
  serverData: ChatRecord,
): ChatRecord {
  const merged: ChatRecord = { ...live, ...serverData };
  if (Array.isArray(live['messages'])) {
    merged['messages'] = live['messages'];
  }
  return merged;
}

/**
 * Serialized optimistic scope patcher shared by PapersComponent and GradingComponent.
 *
 * - Serializes PATCH /api/chats/{chat_id} requests per chat ID so concurrent clicks can never
 *   commit out of order on the server and clobber newer keys.
 * - Coalesces intermediate queued patches when every key they touch has already been superseded
 *   by a newer queued patch for the same chat.
 * - Optimistically updates both the active chat signal and the corresponding chat list entry.
 * - Merges only `scope` (and `updated_at`) on resolve, never clobbering `messages`.
 * - Rolls back only still-live patched keys to the last server-confirmed scope on error,
 *   never restoring a stale full-chat snapshot or clobbering concurrent disjoint keys.
 */
export class ChatScopePatcher {
  private nextSeq = 0;
  private readonly chatSeq = new Map<string, number>();
  private readonly keySeqByChat = new Map<string, Map<string, number>>();
  private readonly tailByChat = new Map<string, { promise: Promise<void>; done: boolean }>();
  private readonly committedScopeByChat = new Map<string, Record<string, unknown>>();

  constructor(private readonly opts: ChatScopePatcherOptions) {}

  patchScope(req: ChatScopePatchRequest): Promise<boolean> {
    const ch = this.opts.getChat();
    if (!ch) return Promise.resolve(false);
    if (isDraftChat(ch)) {
      this.opts.setChat({
        ...ch,
        scope: applyScopePatch(asRecord(ch['scope']) ?? {}, req.patch),
      });
      return Promise.resolve(true);
    }
    const chatId = String(ch['id'] ?? '').trim();
    if (!chatId) return Promise.resolve(false);
    const startContextKey = this.opts.getContextKey ? this.opts.getContextKey() : '';

    const prevScope = asRecord(ch['scope']) ?? {};
    const patchedKeys = Object.keys(req.patch);
    const prevEntry = this.tailByChat.get(chatId);
    const prevTail = prevEntry && !prevEntry.done ? prevEntry.promise : null;
    if (!prevTail) {
      this.committedScopeByChat.set(chatId, { ...prevScope });
    }

    const seq = ++this.nextSeq;
    this.chatSeq.set(chatId, seq);
    let keySeq = this.keySeqByChat.get(chatId);
    if (!keySeq) {
      keySeq = new Map<string, number>();
      this.keySeqByChat.set(chatId, keySeq);
    }
    for (const key of patchedKeys) {
      keySeq.set(key, seq);
    }

    const applyOptimistic = (target: ChatRecord): ChatRecord => ({
      ...target,
      scope: applyScopePatch(asRecord(target['scope']) ?? {}, req.patch),
    });

    this.opts.setChat(applyOptimistic(ch));
    this.opts.updateChatList(chatId, applyOptimistic);

    const entry: { promise: Promise<void>; done: boolean } = {
      promise: Promise.resolve(),
      done: false,
    };
    const runPatch = async (): Promise<boolean> => {
      try {
        const liveKeys = () => {
          const map = this.keySeqByChat.get(chatId);
          return patchedKeys.filter((k) => map?.get(k) === seq);
        };

        const dispatchKeys = liveKeys();
        // Skip redundant network dispatch when every patched key was already superseded while queued.
        if (patchedKeys.length > 0 && dispatchKeys.length === 0) {
          return false;
        }

        // Build base from last server-confirmed scope, preserving untouched keys mutated externally on activeChat.
        const committed = this.committedScopeByChat.get(chatId) ?? prevScope;
        const baseForRequest: Record<string, unknown> = { ...committed };
        const activeKeyMap = this.keySeqByChat.get(chatId);
        const contextActiveNow =
          !this.opts.getContextKey || this.opts.getContextKey() === startContextKey;
        const curActiveBeforeSend = contextActiveNow ? this.opts.getChat() : null;
        if (curActiveBeforeSend && String(curActiveBeforeSend['id'] ?? '') === chatId) {
          const liveScope = asRecord(curActiveBeforeSend['scope']) ?? {};
          for (const [k, v] of Object.entries(liveScope)) {
            if (!activeKeyMap?.has(k)) {
              baseForRequest[k] = v;
            }
          }
          for (const k of Object.keys(baseForRequest)) {
            if (!activeKeyMap?.has(k) && !Object.prototype.hasOwnProperty.call(liveScope, k)) {
              delete baseForRequest[k];
            }
          }
        }
        // Only send still-live keys from this patch so partially superseded patches never write stale keys.
        const livePatch: Record<string, unknown> = {};
        for (const k of dispatchKeys) {
          livePatch[k] = req.patch[k];
        }
        const bodyScope = applyScopePatch(baseForRequest, livePatch);

        const rollback = (toastMessage: string): false => {
          const keysToRevert = liveKeys();
          if (patchedKeys.length > 0 && keysToRevert.length === 0) {
            return false;
          }
          const baseCommitted = this.committedScopeByChat.get(chatId) ?? prevScope;
          const revertScope = (target: ChatRecord): ChatRecord => {
            const curScope = { ...(asRecord(target['scope']) ?? {}) };
            for (const key of keysToRevert) {
              if (Object.prototype.hasOwnProperty.call(baseCommitted, key)) {
                curScope[key] = baseCommitted[key];
              } else {
                delete curScope[key];
              }
            }
            return { ...target, scope: curScope };
          };
          const contextStillActive =
            !this.opts.getContextKey || this.opts.getContextKey() === startContextKey;
          if (contextStillActive) {
            this.opts.updateChatList(chatId, revertScope);
          }
          const curActive = this.opts.getChat();
          const stillActive =
            contextStillActive &&
            Boolean(curActive && String(curActive['id'] ?? '') === chatId);
          if (stillActive && curActive) {
            this.opts.setChat(revertScope(curActive));
            if (keysToRevert.length > 0) {
              req.rollbackSignals?.({ ...baseCommitted }, keysToRevert);
            }
          }
          this.opts.toast.show(toastMessage, 'error');
          return false;
        };

        try {
          const res = await this.opts.api.client.PATCH('/api/chats/{chat_id}', {
            params: { path: { chat_id: chatId } },
            body: { scope: bodyScope },
          });
          if (res.error) {
            return rollback(extractError(res.error, req.errorMessage));
          }
          const serverData = res.data as ChatRecord | undefined;
          const serverScope = serverData ? (asRecord(serverData['scope']) ?? bodyScope) : bodyScope;
          this.committedScopeByChat.set(chatId, { ...serverScope });

          const resolvedLiveKeys = liveKeys();
          if (patchedKeys.length > 0 && resolvedLiveKeys.length === 0) {
            return false;
          }
          if (serverData) {
            const mergeScope = (target: ChatRecord): ChatRecord => {
              const targetScope = asRecord(target['scope']) ?? {};
              const curKeyMap = this.keySeqByChat.get(chatId);
              const nextScope: Record<string, unknown> = { ...serverScope };
              const allKeys = new Set([
                ...Object.keys(targetScope),
                ...Object.keys(baseForRequest),
                ...Object.keys(serverScope),
              ]);
              for (const key of allKeys) {
                const ownerSeq = curKeyMap?.get(key);
                const ownedByNewer = ownerSeq !== undefined && ownerSeq > seq;
                const untouched = ownerSeq === undefined;
                const hadTarget = Object.prototype.hasOwnProperty.call(targetScope, key);
                const hadBase = Object.prototype.hasOwnProperty.call(baseForRequest, key);
                const externallyMutated =
                  untouched && (hadTarget !== hadBase || (hadTarget && targetScope[key] !== baseForRequest[key]));
                if (ownedByNewer || externallyMutated) {
                  if (hadTarget) nextScope[key] = targetScope[key];
                  else delete nextScope[key];
                }
              }
              const next: ChatRecord = { ...target, scope: nextScope };
              if (serverData['updated_at'] !== undefined) {
                next['updated_at'] = serverData['updated_at'];
              }
              return next;
            };
            const contextStillActive =
              !this.opts.getContextKey || this.opts.getContextKey() === startContextKey;
            if (contextStillActive) {
              this.opts.updateChatList(chatId, mergeScope);
            }
            const curActive = this.opts.getChat();
            const stillActive =
              contextStillActive &&
              Boolean(curActive && String(curActive['id'] ?? '') === chatId);
            if (stillActive && curActive) {
              this.opts.setChat(mergeScope(curActive));
            }
          }
          return true;
        } catch {
          return rollback(`${req.errorMessage} — network error`);
        }
      } finally {
        entry.done = true;
        const tail = this.tailByChat.get(chatId);
        if (!tail || tail === entry || tail.done) {
          this.tailByChat.delete(chatId);
          this.committedScopeByChat.delete(chatId);
          this.keySeqByChat.delete(chatId);
        }
      }
    };

    const resultPromise = prevTail ? prevTail.then(runPatch) : runPatch();
    entry.promise = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    if (!entry.done) {
      this.tailByChat.set(chatId, entry);
    }
    return resultPromise;
  }
}

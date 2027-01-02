import { WritableSignal, computed, signal } from '@angular/core';
import { ApiService } from './api.service';
import { ChatRecord, ChatScopePatcher, DRAFT_CHAT_PREFIX, isDraftChat, isDraftChatId } from './chat-scope';
import { formatShortMonthDay } from './date-format';
import { formatPageRef } from './page-labels';
import { ToastService } from './toast.service';
import { asRecord, asStringList, extractError, truncateText } from './ui-utils';
import { WorkspaceStateService } from './workspace-state.service';
import type { ChatSendEvent } from '../shared/chat-panel.component';

export interface DocChatTarget { id: string; title: string; slug?: string; }
export interface DocChatReaderContext { sourceId?: string; page: number | null; section: string; }

export interface DocChatConfig {
  mode: 'reader' | 'manuscript';
  titlePrefix: 'Reader:' | 'Grading:';
  api: ApiService;
  toast: ToastService;
  ws: WorkspaceStateService;
  getContextKey: () => string;
  getTargetSource: () => DocChatTarget | null;
  getActiveDocId?: () => string;
  getReaderContext: (overrideTarget?: Record<string, unknown>) => DocChatReaderContext;
  quoteSelectionInContent: boolean;
  linkedRefsWhenLibraryOff: 'viz-only' | 'null';
  contextPagesMode: 'flat' | 'byDoc';
  turnErrorFallback: string;
  onHistoryToggle?: () => void;
  onClearQueryChat?: () => void;
  getQueryChat?: (target: DocChatTarget) => { rawId: string; key: string } | null;
  clearSelectionOnNewChat?: boolean;
  useFullBusyGuard?: boolean;
  trimLabelEnd?: boolean;
}

export function toDocChatTarget(rec: Record<string, unknown> | null | undefined): DocChatTarget | null {
  if (!rec) return null;
  const id = String(rec['id'] ?? '').trim();
  return id ? { id, title: String(rec['title'] ?? ''), slug: rec['slug'] ? String(rec['slug']) : undefined } : null;
}

const cleanPageList = (raw: unknown): number[] =>
  Array.isArray(raw) ? (raw as unknown[]).map(Number).filter((p) => Number.isInteger(p) && p >= 1) : [];

/**
 * Stateful document-chat controller shared by PapersComponent ('reader') and GradingComponent ('manuscript').
 * Owned by the parent component so tab switches away from 'chat' never wipe active state, drafts, or races.
 */
export class DocChatController {
  readonly mode: 'reader' | 'manuscript';
  readonly chats = signal<ChatRecord[]>([]);
  readonly chat = signal<ChatRecord | null>(null);
  readonly historyOpen = signal(false);
  readonly creating = signal(false);
  readonly deletingId = signal('');
  readonly confirmDeleteId = signal('');
  readonly model = signal('');
  readonly smallModel = signal('');
  readonly thinking = signal('');
  readonly linkedRefs = signal<string[]>([]);
  readonly searchLibrary = signal(false);
  readonly libraryCollections = signal<string[]>([]);
  readonly librarySources = signal<string[]>([]);
  readonly stance = signal('discuss');
  readonly propose = signal(false);
  readonly fullSource = signal(false);
  readonly includeCurrentPage = signal(false);
  readonly contextPages = signal<number[]>([]);
  readonly contextPagesByDoc = signal<Record<string, number[]>>({});
  readonly includeAnnotations = signal(true);
  readonly selectedAnnotationIds = signal<string[] | null>(null);
  readonly sending = signal(false);
  readonly selection = signal('');

  readonly busy = computed(() => {
    if (this.sending() || this.creating() || this.deletingId() !== '') return true;
    const ch = this.chat();
    const cid = String(ch?.['id'] ?? '');
    return Boolean(ch && (ch['running'] || (cid !== '' && !isDraftChatId(cid) && this.cfg.ws.activeChatIds().includes(cid))));
  });
  readonly interactionBlocked = computed(() => (this.cfg.useFullBusyGuard ? this.busy() : this.sending()));
  readonly createDisabled = computed(() => (this.cfg.useFullBusyGuard ? this.busy() : this.creating() || this.sending()));
  readonly deleteConfirmDisabled = computed(() =>
    this.cfg.useFullBusyGuard ? this.busy() : this.sending() || this.deletingId() !== '',
  );
  readonly activeContextPages = computed<number[]>(() => {
    if (this.cfg.contextPagesMode === 'flat') return this.contextPages();
    const did = this.cfg.getActiveDocId?.() ?? '';
    return did ? (this.contextPagesByDoc()[did] ?? []) : [];
  });

  private chatSeq = 0;
  private turnSeq = 0;
  private smallModelTouchedChatId = '';
  private lastAppliedQueryChatKey = '';
  private readonly ensureInFlight = new Map<string, { seq: number; promise: Promise<void> }>();
  private readonly fieldPatchSeq = new Map<string, number>();
  private readonly scopePatcher: ChatScopePatcher;

  constructor(private readonly cfg: DocChatConfig) {
    this.mode = cfg.mode;
    this.scopePatcher = new ChatScopePatcher({
      api: cfg.api,
      toast: cfg.toast,
      getChat: () => this.chat(),
      setChat: (next) => this.chat.set(next),
      updateChatList: (chatId, updater) =>
        this.chats.update((list) => list.map((c) => (String(c['id']) === chatId ? updater(c) : c))),
      getContextKey: () => cfg.getContextKey(),
    });
  }

  reset(opts?: { keepQueryChatKey?: boolean; keepSelection?: boolean }): void {
    ++this.chatSeq;
    ++this.turnSeq;
    this.ensureInFlight.clear();
    this.fieldPatchSeq.clear();
    if (!opts?.keepQueryChatKey) this.lastAppliedQueryChatKey = '';
    this.smallModelTouchedChatId = '';
    this.chats.set([]); this.chat.set(null); this.historyOpen.set(false);
    this.creating.set(false); this.deletingId.set(''); this.confirmDeleteId.set('');
    this.model.set(''); this.smallModel.set(''); this.thinking.set('');
    this.linkedRefs.set([]); this.searchLibrary.set(false);
    this.libraryCollections.set([]); this.librarySources.set([]);
    this.stance.set('discuss'); this.propose.set(false); this.fullSource.set(false);
    this.includeCurrentPage.set(false); this.contextPages.set([]); this.contextPagesByDoc.set({});
    this.includeAnnotations.set(true); this.selectedAnnotationIds.set(null); this.sending.set(false);
    if (!opts?.keepSelection) this.selection.set('');
  }

  toggleHistory(ev: Event): void {
    ev.stopPropagation();
    this.cfg.onHistoryToggle?.();
    this.historyOpen.update((v) => !v);
    this.confirmDeleteId.set('');
  }

  closeHistory(): void {
    this.historyOpen.set(false);
    this.confirmDeleteId.set('');
  }

  activateChat(ch: ChatRecord): void {
    const switched = String(ch['id'] ?? '') !== String(this.chat()?.['id'] ?? '');
    this.chat.set(ch);
    this.model.set(String(ch['model'] ?? '').trim());
    this.thinking.set(String(ch['thinking'] ?? '').trim());
    if (switched) {
      this.smallModelTouchedChatId = '';
      this.stance.set('discuss');
      this.propose.set(false);
      this.fullSource.set(false);
    }
    const sc = asRecord(ch['scope']) ?? {};
    this.selectedAnnotationIds.set(null);
    this.syncScopeSignals(sc, undefined, switched);
  }

  private syncScopeSignals(sc: Record<string, unknown>, keys?: readonly string[], resetMissingByDoc = true): void {
    const include = (k: string) => !keys || keys.includes(k);
    if (include('small_model')) this.smallModel.set(String(sc['small_model'] ?? '').trim());
    if (include('linked_refs')) this.linkedRefs.set(asStringList(sc['linked_refs']));
    if (include('search_library')) this.searchLibrary.set(Boolean(sc['search_library']));
    if (include('collections')) this.libraryCollections.set(asStringList(sc['collections']));
    if (include('sources')) this.librarySources.set(asStringList(sc['sources']));
    if (include('include_current_page')) this.includeCurrentPage.set(Boolean(sc['include_current_page']));
    if (include('include_annotations')) this.includeAnnotations.set(sc['include_annotations'] !== false);
    if (this.cfg.contextPagesMode === 'flat') {
      if (include('context_pages')) this.contextPages.set(cleanPageList(sc['context_pages']));
    } else if (include('context_pages_by_doc')) {
      const rawMap = asRecord(sc['context_pages_by_doc']);
      if (rawMap) {
        const cleanMap: Record<string, number[]> = {};
        for (const [k, v] of Object.entries(rawMap)) {
          if (Array.isArray(v)) cleanMap[k] = cleanPageList(v);
        }
        this.contextPagesByDoc.set(cleanMap);
      } else if (resetMissingByDoc) {
        this.contextPagesByDoc.set({});
      }
    }
  }

  private syncChatInList(updated: ChatRecord, moveToTop = false): void {
    const cid = String(updated['id'] ?? '');
    if (!cid) return;
    this.chats.update((list) => {
      const rest = list.filter((c) => String(c['id']) !== cid);
      return moveToTop || rest.length === list.length ? [updated, ...rest] : list.map((c) => (String(c['id']) === cid ? updated : c));
    });
  }

  selectChat(ch: ChatRecord): void {
    if (this.interactionBlocked()) return;
    this.closeHistory();
    this.activateChat(ch);
    this.cfg.onClearQueryChat?.();
  }

  applyQueryChat(target: DocChatTarget, chatId: string): boolean {
    const key = `${target.slug || target.id}:${chatId}`;
    if (!chatId || key === this.lastAppliedQueryChatKey) return false;
    this.lastAppliedQueryChatKey = key;
    const existing = this.chats().find((c) => String(c['id']) === chatId);
    if (existing) {
      this.activateChat(existing);
      this.cfg.onClearQueryChat?.();
    } else {
      void this.ensureChat(target, chatId);
    }
    return true;
  }

  private resolveTarget(overrideTarget?: DocChatTarget | Record<string, unknown> | null): DocChatTarget | null {
    if (!overrideTarget) return this.cfg.getTargetSource();
    return 'id' in overrideTarget && typeof overrideTarget['id'] === 'string' && 'title' in overrideTarget
      ? (overrideTarget as DocChatTarget)
      : toDocChatTarget(overrideTarget as Record<string, unknown>);
  }

  private isContextStillValid(startCtx: string, expectedSid: string, hasExplicitTarget: boolean): boolean {
    if (this.cfg.getContextKey() !== startCtx) return false;
    if (!hasExplicitTarget) {
      const liveId = this.cfg.getTargetSource()?.id ?? '';
      if (liveId && liveId !== expectedSid) return false;
    }
    return true;
  }

  private makeDraftChat(target: DocChatTarget): ChatRecord {
    const sm = this.smallModel().trim();
    return {
      id: `${DRAFT_CHAT_PREFIX}:${this.cfg.mode}:${target.id}`,
      _draft: true,
      kind: this.cfg.mode,
      title: `${this.cfg.titlePrefix} ${target.title || target.slug || target.id}`,
      source_id: target.id,
      model: this.model() || '',
      thinking: this.thinking() || '',
      scope: sm ? { small_model: sm } : {},
      messages: [],
    };
  }

  private postNewChat(target: DocChatTarget, draft?: ChatRecord | null) {
    const draftScope = asRecord(draft?.['scope']);
    const sm = this.smallModel().trim();
    const scope: Record<string, unknown> = draftScope ? { ...draftScope } : {};
    if (sm) scope['small_model'] = sm;
    else delete scope['small_model'];
    return this.cfg.api.client.POST('/api/chats', {
      body: {
        kind: this.cfg.mode,
        title: String(draft?.['title'] || `${this.cfg.titlePrefix} ${target.title || target.slug || target.id}`),
        source_id: target.id,
        model: this.model() || '',
        thinking: this.thinking() || '',
        ...(Object.keys(scope).length > 0 ? { scope } : {}),
      },
    });
  }

  ensureChat(overrideTarget?: DocChatTarget | Record<string, unknown> | null, preferredChatId?: string): Promise<void> {
    const target = this.resolveTarget(overrideTarget);
    if (!target) return Promise.resolve();
    const sid = target.id;
    const q = this.cfg.getQueryChat?.(target) ?? null;
    const wantId = (preferredChatId ?? (q && q.key !== this.lastAppliedQueryChatKey ? q.rawId : '')).trim();
    const consumeQuery = () => {
      if (wantId) {
        if (q) this.lastAppliedQueryChatKey = q.key;
        this.cfg.onClearQueryChat?.();
      }
    };
    const cur = this.chat();
    if (cur && String(cur['source_id']) === sid && (!wantId || String(cur['id']) === wantId)) {
      consumeQuery();
      return Promise.resolve();
    }
    const inFlight = this.ensureInFlight.get(sid);
    if (inFlight && !wantId && inFlight.seq === this.chatSeq) return inFlight.promise;
    const seq = ++this.chatSeq;
    const startCtx = this.cfg.getContextKey();
    const hasExplicitTarget = Boolean(overrideTarget);
    let run!: Promise<void>;
    run = (async () => {
      try {
        const list = await this.cfg.api.client.GET('/api/chats', { params: { query: { kind: this.cfg.mode, source_id: sid } } });
        if (seq !== this.chatSeq || !this.isContextStillValid(startCtx, sid, hasExplicitTarget)) return;
        if (list.error || !list.data) {
          this.cfg.toast.show(extractError(list.error, 'Could not load chats'), 'error');
          return;
        }
        const forSource = (list.data as ChatRecord[]).filter((c) => String(c['source_id']) === sid);
        this.chats.set(forSource);
        const existing = (wantId ? forSource.find((c) => String(c['id']) === wantId) : undefined) ?? forSource[0];
        if (existing) {
          this.activateChat(existing);
          consumeQuery();
          return;
        }
        // Do not persist empty chats: keep an in-memory draft until the first message is sent.
        this.activateChat(this.makeDraftChat(target));
        consumeQuery();
      } catch (err) {
        if (seq === this.chatSeq && this.isContextStillValid(startCtx, sid, hasExplicitTarget)) {
          this.cfg.toast.show(extractError(err, 'Could not load chat'), 'error');
        }
      } finally {
        if (this.ensureInFlight.get(sid)?.promise === run) this.ensureInFlight.delete(sid);
      }
    })();
    this.ensureInFlight.set(sid, { seq, promise: run });
    return run;
  }

  async startNewChat(
    silent = false,
    allowDuringDelete = false,
    overrideTarget?: DocChatTarget | Record<string, unknown> | null,
  ): Promise<void> {
    if (this.creating() || this.sending()) return;
    if (!allowDuringDelete && this.cfg.useFullBusyGuard && this.busy()) return;
    const target = this.resolveTarget(overrideTarget);
    if (!target) return;
    ++this.chatSeq;
    const draft = this.makeDraftChat(target);
    this.activateChat(draft);
    if (this.cfg.clearSelectionOnNewChat) this.selection.set('');
    this.cfg.onClearQueryChat?.();
    this.closeHistory();
    if (!silent) this.cfg.toast.show('Started new chat', 'info');
  }

  async deleteChat(chatId: string, overrideTarget?: DocChatTarget | Record<string, unknown> | null): Promise<void> {
    if (!chatId || this.deleteConfirmDisabled()) return;
    const startCtx = this.cfg.getContextKey();
    this.deletingId.set(chatId);
    try {
      const res = await this.cfg.api.client.DELETE('/api/chats/{chat_id}', { params: { path: { chat_id: chatId } } });
      if (res.error) { this.cfg.toast.show('Could not delete chat', 'error'); return; }
      this.cfg.ws.clearChatQueue(chatId);
      this.cfg.ws.setChatDraft(chatId, '');
      this.cfg.ws.setChatError(chatId, '');
      if (this.cfg.getContextKey() !== startCtx) return;
      this.confirmDeleteId.set('');
      const remaining = this.chats().filter((c) => String(c['id']) !== chatId);
      this.chats.set(remaining);
      if (String(this.chat()?.['id'] ?? '') === chatId) {
        if (remaining.length > 0) this.activateChat(remaining[0]);
        else { this.chat.set(null); await this.startNewChat(true, true, overrideTarget); }
      }
      this.cfg.toast.show('Chat deleted', 'info');
    } catch {
      this.cfg.toast.show('Could not delete chat', 'error');
    } finally {
      if (this.deletingId() === chatId) this.deletingId.set('');
    }
  }

  chatLabel(ch: ChatRecord): string {
    const msgs = (ch['messages'] as ChatRecord[] | undefined) ?? [];
    const firstUser = msgs.find((m) => m['role'] === 'user' && String(m['content'] ?? '').trim());
    const trimEnd = Boolean(this.cfg.trimLabelEnd);
    if (firstUser) return truncateText(String(firstUser['content']), 46, { collapseWhitespace: true, trimEnd });
    const title = String(ch['title'] ?? '').trim();
    return title && !title.startsWith(this.cfg.titlePrefix) ? truncateText(title, 46, { trim: true, trimEnd }) : 'New chat';
  }

  chatMeta(ch: ChatRecord): string {
    const count = ((ch['messages'] as ChatRecord[] | undefined) ?? []).length;
    const msgLabel = count === 0 ? 'Empty' : `${count} ${count === 1 ? 'msg' : 'msgs'}`;
    const dt = formatShortMonthDay(ch['updated_at'] || ch['created_at']);
    return dt ? `${msgLabel} · ${dt}` : msgLabel;
  }

  private async patchChatField(field: 'model' | 'thinking', value: string): Promise<void> {
    const ch = this.chat();
    const sig = field === 'model' ? this.model : this.thinking;
    sig.set(value);
    if (!ch) return;
    if (isDraftChat(ch)) {
      this.chat.set({ ...ch, [field]: value });
      return;
    }
    const chatId = String(ch['id']);
    const startCtx = this.cfg.getContextKey();
    const key = `${chatId}:${field}`;
    const seq = (this.fieldPatchSeq.get(key) ?? 0) + 1;
    this.fieldPatchSeq.set(key, seq);
    const fallback = field === 'model' ? 'Could not update chat model' : 'Could not update thinking mode';
    const isLatest = () => this.fieldPatchSeq.get(key) === seq;
    const rollback = (err: unknown) => {
      if (!isLatest()) return;
      if (this.cfg.getContextKey() === startCtx && String(this.chat()?.['id'] ?? '') === chatId) {
        sig.set(String(this.chat()?.[field] ?? '').trim());
      }
      this.cfg.toast.show(extractError(err, fallback), 'error');
    };
    try {
      const res = await this.cfg.api.client.PATCH('/api/chats/{chat_id}', {
        params: { path: { chat_id: chatId } },
        body: field === 'model' ? { model: value } : { thinking: value },
      });
      if (!isLatest()) return;
      if (res.error) {
        rollback(res.error);
        return;
      }
      if (!res.data || this.cfg.getContextKey() !== startCtx) return;
      const updated = res.data as ChatRecord;
      const applyField = (target: ChatRecord): ChatRecord => {
        const next: ChatRecord = {
          ...target,
          [field]: updated[field] !== undefined ? updated[field] : value,
        };
        if (updated['updated_at'] !== undefined) next['updated_at'] = updated['updated_at'];
        return next;
      };
      const cur = this.chat();
      this.chats.update((list) =>
        list.map((c) => (String(c['id']) === chatId ? applyField(c) : c)),
      );
      if (cur && String(cur['id']) === chatId) this.chat.set(applyField(cur));
    } catch (err) {
      rollback(err);
    }
  }

  private patchScopeSignal<T>(sig: WritableSignal<T>, next: T, scopeKey: string, errorMessage: string): Promise<boolean> {
    sig.set(next);
    return this.scopePatcher.patchScope({
      patch: { [scopeKey]: next },
      errorMessage,
      rollbackSignals: (revertedScope, revertedKeys) => this.syncScopeSignals(revertedScope, revertedKeys),
    });
  }

  onModelChange(model: string): Promise<void> { return this.patchChatField('model', model); }
  onThinkingChange(thinking: string): Promise<void> { return this.patchChatField('thinking', thinking); }

  async onSearchLibraryChange(enabled: boolean): Promise<void> {
    await this.patchScopeSignal(this.searchLibrary, enabled, 'search_library', 'Could not update library search setting');
  }

  async onLibraryScopeChange(sel: { collections: string[]; sources: string[] }): Promise<void> {
    this.libraryCollections.set(sel.collections);
    this.librarySources.set(sel.sources);
    await this.scopePatcher.patchScope({
      patch: { search_library: this.searchLibrary(), collections: sel.collections, sources: sel.sources },
      errorMessage: 'Could not update library scope',
      rollbackSignals: (revertedScope, revertedKeys) => this.syncScopeSignals(revertedScope, revertedKeys),
    });
  }

  async onLinkedRefsChange(refs: string[]): Promise<void> {
    await this.patchScopeSignal(this.linkedRefs, refs, 'linked_refs', 'Could not update linked references');
  }

  async onSmallModelChange(model: string): Promise<void> {
    const ch = this.chat();
    const next = model.trim();
    this.smallModel.set(next);
    if (!ch) return;
    const chatId = String(ch['id'] ?? '');
    if (!next) this.smallModelTouchedChatId = chatId;
    else if (this.smallModelTouchedChatId === chatId) this.smallModelTouchedChatId = '';
    const ok = await this.scopePatcher.patchScope({
      patch: { small_model: next || undefined },
      errorMessage: 'Could not save secondary model',
      rollbackSignals: (revertedScope, revertedKeys) => {
        this.syncScopeSignals(revertedScope, revertedKeys);
        if (revertedKeys.includes('small_model') && this.smallModelTouchedChatId === chatId) {
          this.smallModelTouchedChatId = '';
        }
      },
    });
    if (!next && ok && this.smallModelTouchedChatId === chatId) this.smallModelTouchedChatId = '';
  }

  onIncludeCurrentPageChange(enabled: boolean): void {
    void this.patchScopeSignal(this.includeCurrentPage, enabled, 'include_current_page', 'Could not save chat context');
  }

  onContextPagesChange(pages: number[], overrideDocId?: string): void {
    if (this.cfg.contextPagesMode === 'flat') {
      void this.patchScopeSignal(this.contextPages, pages, 'context_pages', 'Could not save chat context');
      return;
    }
    const did = overrideDocId ?? (this.cfg.getActiveDocId?.() ?? '');
    if (!did) return;
    void this.patchScopeSignal(this.contextPagesByDoc, { ...this.contextPagesByDoc(), [did]: pages }, 'context_pages_by_doc', 'Could not save chat context');
  }

  onIncludeAnnotationsChange(enabled: boolean): void {
    void this.patchScopeSignal(this.includeAnnotations, enabled, 'include_annotations', 'Could not save chat context');
  }

  onChatUpdated(updated: ChatRecord): void {
    const cid = String(updated['id'] ?? '');
    if (!cid) return;
    this.syncChatInList(updated);
    if (String(this.chat()?.['id'] ?? '') === cid) this.chat.set(updated);
  }

  async addPageToChat(
    ev: { sourceId: string; page: number | null },
    doc: Record<string, unknown> | null,
    overrideTarget?: DocChatTarget | Record<string, unknown> | null,
  ): Promise<void> {
    const startCtx = this.cfg.getContextKey();
    await this.ensureChat(overrideTarget);
    if (this.cfg.getContextKey() !== startCtx) return;
    const useByDoc = this.cfg.contextPagesMode === 'byDoc';
    if (ev.page !== null && ev.page >= 1 && (!useByDoc || ev.sourceId)) {
      const cur = useByDoc ? (this.contextPagesByDoc()[ev.sourceId] ?? []) : this.contextPages();
      const lbl = doc ? formatPageRef(doc, ev.page) : `p. ${ev.page}`;
      if (cur.includes(ev.page)) { this.cfg.toast.show(`${lbl} is already in chat context`, 'info'); return; }
      if (cur.length >= 12) { this.cfg.toast.show('Up to 12 whole pages can be pinned at once — remove one first.', 'info'); return; }
      this.onContextPagesChange([...cur, ev.page].sort((a, b) => a - b), useByDoc ? ev.sourceId : undefined);
      this.cfg.toast.show(`Added ${lbl} to chat context`, 'info');
    } else {
      this.onIncludeCurrentPageChange(true);
      this.cfg.toast.show('Document text added to chat context', 'info');
    }
  }

  private resolveSmallModelTurnParam(evSmallModel: string | undefined, chatId: string): string | null {
    const trimmed = (evSmallModel ?? '').trim();
    return trimmed || (this.smallModelTouchedChatId === chatId ? '' : null);
  }

  private failTurn(seq: number, chatId: string, prevChat: ChatRecord, errMsg: string, errorKeyOverride?: string): void {
    if (seq === this.turnSeq && String(this.chat()?.['id'] ?? '') === chatId) this.chat.set(prevChat);
    const errKey = errorKeyOverride !== undefined ? errorKeyOverride : chatId;
    if (this.cfg.ws.queuedChatMessages(errKey).length > 0) this.cfg.ws.setChatQueuePaused(errKey, true);
    this.cfg.ws.setChatError(errKey, errMsg);
    this.cfg.toast.show(errMsg, 'error');
  }

  async sendTurn(ev: ChatSendEvent, overrideTarget?: Record<string, unknown>): Promise<void> {
    const initialChat = this.chat();
    if (!initialChat || this.sending()) return;
    const startCtx = this.cfg.getContextKey();
    const seq = ++this.turnSeq;
    const wasDraft = isDraftChat(initialChat);
    const initialDraftId = String(initialChat['id'] ?? '').trim();
    let ch = initialChat;
    let chatId = initialDraftId;

    this.sending.set(true);
    let createdOnServer = false;
    try {
      if (wasDraft) {
        const target =
          this.resolveTarget(overrideTarget) ??
          (String(initialChat['source_id'] ?? '').trim()
            ? { id: String(initialChat['source_id']), title: String(initialChat['title'] ?? '') }
            : null);
        if (!target) {
          this.sending.set(false);
          return;
        }
        const created = await this.postNewChat(target, initialChat);
        if (seq !== this.turnSeq || this.cfg.getContextKey() !== startCtx) {
          if (created.data && String((created.data as ChatRecord)['id'] ?? '')) {
            void this.cfg.api.client.DELETE('/api/chats/{chat_id}', {
              params: { path: { chat_id: String((created.data as ChatRecord)['id']) } },
            });
          }
          return;
        }
        if (created.error || !created.data) {
          this.failTurn(seq, initialDraftId, initialChat, extractError(created.error, 'Could not start chat'), initialDraftId);
          return;
        }
        ch = created.data as ChatRecord;
        chatId = String(ch['id'] ?? '').trim();
        createdOnServer = Boolean(chatId);
        if (createdOnServer) {
          this.cfg.ws.migrateChatState?.(initialDraftId, chatId);
        }
      }
      if (!chatId || isDraftChatId(chatId)) return;

      const prevMessages = (ch['messages'] as ChatRecord[] | undefined) ?? [];
      const selPassage = (ev.selection !== undefined ? ev.selection : this.selection()).trim();
      if (ev.selection === undefined && selPassage) this.selection.set('');
      const content =
        this.cfg.quoteSelectionInContent && selPassage
          ? `> ${selPassage.replace(/\r?\n/g, '\n> ')}\n\n${ev.content}`
          : ev.content;
      const effLinked = ev.searchLibrary
        ? ev.linkedRefs
        : this.cfg.linkedRefsWhenLibraryOff === 'viz-only' ? ev.linkedRefs.filter((r) => /^viz:/i.test(r)) : [];
      this.chat.set({ ...ch, messages: [...prevMessages, { role: 'user', content, stance: ev.stance || 'discuss' }] });
      const rCtx = this.cfg.getReaderContext(overrideTarget);

      const res = await this.cfg.api.client.POST('/api/chats/{chat_id}/turn', {
        params: { path: { chat_id: chatId } },
        body: {
          content,
          propose: ev.propose,
          model: ev.model || null,
          small_model: this.resolveSmallModelTurnParam(ev.smallModel, chatId),
          thinking: ev.thinking,
          linked_refs: effLinked.length > 0 ? effLinked : null,
          stance: ev.stance || 'discuss',
          full_source: ev.fullSource,
          search_library: ev.searchLibrary,
          library_collections: ev.libraryCollections,
          library_sources: ev.librarySources,
          ...(this.cfg.mode === 'reader' ? { note_slug: null } : {}),
          reader_context: {
            ...(rCtx.sourceId !== undefined ? { source_id: rCtx.sourceId } : {}),
            page: rCtx.page,
            section: rCtx.section,
            selection: selPassage,
            include_current_page: ev.includeCurrentPage,
            pages: ev.contextPages,
            include_annotations: ev.includeAnnotations,
            annotation_ids: ev.selectedAnnotationIds,
          } as never,
        },
      });
      if (res.error) {
        if (createdOnServer) {
          void this.cfg.api.client.DELETE('/api/chats/{chat_id}', { params: { path: { chat_id: chatId } } });
          this.cfg.ws.migrateChatState?.(chatId, initialDraftId);
          this.failTurn(seq, chatId, initialChat, extractError(res.error, this.cfg.turnErrorFallback), initialDraftId);
        } else {
          this.failTurn(seq, chatId, ch, extractError(res.error, this.cfg.turnErrorFallback));
        }
        return;
      }
      if (res.data && this.cfg.getContextKey() === startCtx) {
        const updated = res.data as ChatRecord;
        this.syncChatInList(updated, true);
        if (seq === this.turnSeq && String(this.chat()?.['id'] ?? '') === chatId) this.chat.set(updated);
      }
    } catch {
      if (createdOnServer && chatId && !isDraftChatId(chatId)) {
        // Network drop mid-turn: backend may have already persisted the user message; keep chat and report on active ID
        this.syncChatInList(ch, true);
        this.failTurn(seq, chatId, ch, `${this.cfg.turnErrorFallback} — network error`);
      } else if (wasDraft) {
        this.failTurn(seq, initialDraftId, initialChat, `${this.cfg.turnErrorFallback} — network error`, initialDraftId);
      } else {
        this.failTurn(seq, chatId, ch, `${this.cfg.turnErrorFallback} — network error`);
      }
    } finally {
      if (chatId && !isDraftChatId(chatId)) this.cfg.ws.markChatInactive(chatId);
      if (seq === this.turnSeq) this.sending.set(false);
    }
  }

  async stopChat(): Promise<void> {
    const ch = this.chat();
    if (!ch) return;
    if (isDraftChat(ch)) {
      if (this.sending()) {
        ++this.turnSeq;
        this.sending.set(false);
      }
      return;
    }
    try {
      const res = await this.cfg.api.client.POST('/api/chats/{chat_id}/stop', { params: { path: { chat_id: String(ch['id']) } } });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Could not stop chat'), 'error');
      }
    } catch {
      this.cfg.toast.show('Could not stop chat', 'error');
    }
  }
}

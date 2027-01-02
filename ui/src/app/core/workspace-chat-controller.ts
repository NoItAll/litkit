import { computed, signal } from '@angular/core';
import { ApiService } from './api.service';
import {
  DRAFT_CHAT_ID,
  type ScopeState,
  mergeChatMetadata,
  parseScope,
  serializeScope,
} from './chat-scope';
import { ToastService } from './toast.service';
import { extractError } from './ui-utils';
import { WorkspaceStateService } from './workspace-state.service';
import type { ChatSendEvent } from '../shared/chat-panel.component';

export interface WorkspaceChatPatch {
  title?: string;
  model?: string;
  thinking?: string;
  scope?: Record<string, unknown>;
  note_id?: string | null;
  clear_note?: boolean;
}

export interface WorkspaceChatControllerConfig {
  kind: 'synth' | 'grading';
  defaultTitle: string;
  createErrorLabel: string;
  turnErrorLabel: string;
  /** When true, toggling any research scope chip clears `search_library` (Grading comparison chats). */
  clearSearchLibraryOnScopeChange?: boolean;
  /** When false, `propose` is always sent as `false` (Grading comparison chats). */
  allowPropose?: boolean;
  api: ApiService;
  toast: ToastService;
  ws: WorkspaceStateService | null;
  findNote: (ref: string) => Record<string, unknown> | null;
  flushNoteAutoSave: () => Promise<void>;
  reloadChats: () => Promise<void>;
  getFallbackNextChat?: (deletedId: string) => Record<string, unknown> | undefined;
  isDefaultTitle?: (title: string) => boolean;
  onDraftPromoted?: (newChatId: string) => void;
  onDraftRolledBack?: () => void;
  onAfterDeleteActiveChat?: (nextChatId: string) => void;
}

/**
 * Shared stateful controller for multi-chat workspace stores
 * (Research `SynthStore` and Grading `GradingNotesStore`).
 *
 * Encapsulates chat selection/draft lifecycle, serialized optimistic `PATCH /api/chats/{id}`,
 * scope/note-attachment mutations, turn submission/rollback, and stop handling.
 */
export class WorkspaceChatController {
  readonly chats = signal<Record<string, unknown>[]>([]);
  readonly draftChat = signal<Record<string, unknown> | null>(null);
  readonly activeChatId = signal('');

  readonly selectedModel = signal('');
  readonly selectedThinking = signal('');
  readonly chatSyncRev = signal(0);
  readonly stance = signal('discuss');
  readonly sendingChatIds = signal<Set<string>>(new Set());
  readonly isSendingActiveChat = computed(() => {
    const id = this.activeChatId();
    return Boolean(id) && this.sendingChatIds().has(id);
  });
  readonly creatingChat = signal(false);
  readonly confirmDeleteChatId = signal('');
  readonly renamingChatId = signal('');
  readonly renamingChatBusy = signal(false);
  renameChatTitle = '';

  private loadSeq = 0;
  private readonly patchChains = new Map<string, Promise<unknown>>();
  private readonly patchSeq = new Map<string, number>();
  private activeDraftCancel: { cancelled: boolean } | null = null;

  readonly activeChat = computed<Record<string, unknown> | null>(() => {
    const id = this.activeChatId();
    if (!id) return null;
    if (id === DRAFT_CHAT_ID) return this.draftChat();
    return this.chats().find((c) => String(c['id']) === id) ?? null;
  });

  readonly activeScope = computed<ScopeState>(() => parseScope(this.activeChat()?.['scope']));

  readonly primaryNote = computed<Record<string, unknown> | null>(() => {
    const ref = String(this.activeChat()?.['note_id'] ?? '').trim();
    if (!ref) return null;
    return this.cfg.findNote(ref) ?? { id: ref, slug: ref, title: ref };
  });

  readonly primaryNoteSlug = computed<string>(() => {
    const pn = this.primaryNote();
    return pn ? String(pn['slug'] ?? pn['id'] ?? '') : '';
  });

  readonly extraAttachedNotes = computed<Record<string, unknown>[]>(() => {
    const primary = this.primaryNote();
    const pId = primary ? String(primary['id'] ?? '') : '';
    const pSlug = primary ? String(primary['slug'] ?? '') : '';
    const out: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const ref of this.activeScope().note_ids) {
      const note = this.cfg.findNote(ref) ?? { id: ref, slug: ref, title: ref };
      const nid = String(note['id'] ?? '');
      const nslug = String(note['slug'] ?? '');
      if ((pId && nid === pId) || (pSlug && nslug === pSlug)) continue;
      if (seen.has(nid || nslug)) continue;
      seen.add(nid || nslug);
      out.push(note);
    }
    return out;
  });

  readonly allAttachedNoteSlugs = computed<string[]>(() => {
    const slugs: string[] = [];
    const p = this.primaryNoteSlug();
    if (p) slugs.push(p);
    for (const n of this.extraAttachedNotes()) {
      const s = String(n['slug'] ?? n['id'] ?? '');
      if (s && !slugs.includes(s)) slugs.push(s);
    }
    return slugs;
  });

  constructor(private readonly cfg: WorkspaceChatControllerConfig) {}

  nextLoadSeq(): number {
    return ++this.loadSeq;
  }

  bumpLoadSeq(): void {
    ++this.loadSeq;
  }

  isCurrentLoadSeq(seq: number): boolean {
    return seq === this.loadSeq;
  }

  /** Preserves optimistic messages for chats that currently have an in-flight turn. */
  mergeIncomingChats(list: Record<string, unknown>[]): Record<string, unknown>[] {
    const sending = this.sendingChatIds();
    if (sending.size === 0) return list;
    const existingById = new Map(this.chats().map((c) => [String(c['id']), c]));
    return list.map((c) => {
      const cid = String(c['id']);
      if (!sending.has(cid)) return c;
      const existing = existingById.get(cid);
      return existing ? { ...c, messages: existing['messages'] ?? c['messages'] } : c;
    });
  }

  syncModelFromActiveChat(): void {
    const ch = this.activeChat();
    if (!ch) return;
    this.selectedModel.set(String(ch['model'] ?? '').trim());
    this.selectedThinking.set(String(ch['thinking'] ?? '').trim());
  }

  startRenameChat(ch: Record<string, unknown>, ev: Event): void {
    ev.stopPropagation();
    const id = String(ch['id'] ?? '');
    if (!id) return;
    this.confirmDeleteChatId.set('');
    this.renamingChatId.set(id);
    this.renameChatTitle = String(ch['title'] ?? '');
  }

  cancelRenameChat(): void {
    this.renamingChatId.set('');
    this.renameChatTitle = '';
  }

  async submitRenameChat(chatId: string): Promise<void> {
    const nextTitle = this.renameChatTitle.trim();
    if (!chatId || !nextTitle || this.renamingChatBusy()) return;
    this.renamingChatBusy.set(true);
    try {
      const ok = await this.patchChatById(chatId, { title: nextTitle });
      if (ok) {
        this.cancelRenameChat();
        this.cfg.toast.show('Chat renamed', 'success');
      }
    } finally {
      this.renamingChatBusy.set(false);
    }
  }

  async deleteChat(chatId: string): Promise<void> {
    let res: { error?: unknown };
    try {
      res = await this.cfg.api.client.DELETE('/api/chats/{chat_id}', {
        params: { path: { chat_id: chatId } },
      });
    } catch {
      this.cfg.toast.show('Delete failed — network error', 'error');
      return;
    }
    if (res.error) {
      this.cfg.toast.show(extractError(res.error, 'Delete failed'), 'error');
      return;
    }
    this.confirmDeleteChatId.set('');
    this.cfg.ws?.clearChatQueue(chatId);
    this.cfg.ws?.setChatDraft(chatId, '');
    this.cfg.ws?.setChatError(chatId, '');
    if (this.renamingChatId() === chatId) this.cancelRenameChat();
    ++this.loadSeq;
    this.chats.update((list) => list.filter((c) => String(c['id']) !== chatId));
    if (this.activeChatId() === chatId) {
      const next = this.cfg.getFallbackNextChat ? this.cfg.getFallbackNextChat(chatId) : this.chats()[0];
      const nextId = next ? String(next['id']) : '';
      this.activeChatId.set(nextId);
      if (nextId) {
        this.syncModelFromActiveChat();
      } else {
        this.selectedModel.set('');
        this.selectedThinking.set('');
      }
      this.cfg.onAfterDeleteActiveChat?.(nextId);
    }
    this.cfg.toast.show('Chat deleted', 'info');
  }

  async patchActiveChat(patch: WorkspaceChatPatch): Promise<void> {
    const chatId = this.activeChatId();
    if (!chatId) return;
    await this.patchChatById(chatId, patch);
  }

  private applyLocalPatch(chat: Record<string, unknown>, patch: WorkspaceChatPatch): Record<string, unknown> {
    const next: Record<string, unknown> = { ...chat };
    if (patch.title !== undefined) next['title'] = patch.title;
    if (patch.model !== undefined) next['model'] = patch.model;
    if (patch.thinking !== undefined) next['thinking'] = patch.thinking;
    if (patch.scope !== undefined) next['scope'] = patch.scope;
    if (patch.clear_note) next['note_id'] = null;
    else if (patch.note_id !== undefined) next['note_id'] = patch.note_id;
    return next;
  }

  async patchChatById(chatId: string, patch: WorkspaceChatPatch): Promise<boolean> {
    if (!chatId) return false;
    if (chatId === DRAFT_CHAT_ID) {
      this.draftChat.update((c) => (c ? this.applyLocalPatch(c, patch) : c));
      return true;
    }
    const seq = (this.patchSeq.get(chatId) ?? 0) + 1;
    this.patchSeq.set(chatId, seq);

    this.chats.update((list) =>
      list.map((c) => (String(c['id']) === chatId ? this.applyLocalPatch(c, patch) : c)),
    );

    const handleFailure = (message: string): false => {
      this.cfg.toast.show(message, 'error');
      if (seq === this.patchSeq.get(chatId)) {
        void this.cfg.reloadChats();
        if (this.activeChatId() === chatId) {
          this.syncModelFromActiveChat();
          this.chatSyncRev.update((v) => v + 1);
        }
      }
      return false;
    };

    const prevChain = this.patchChains.get(chatId) ?? Promise.resolve();
    const run = prevChain
      .catch(() => {})
      .then(async (): Promise<boolean> => {
        try {
          const res = await this.cfg.api.client.PATCH('/api/chats/{chat_id}', {
            params: { path: { chat_id: chatId } },
            body: patch,
          });
          if (res.error) {
            return handleFailure(extractError(res.error, 'Could not update chat'));
          }
          if (res.data && seq === this.patchSeq.get(chatId)) {
            ++this.loadSeq;
            const updated = res.data as Record<string, unknown>;
            this.chats.update((list) =>
              list.map((c) => {
                if (String(c['id']) !== chatId) return c;
                return this.sendingChatIds().has(chatId) ? mergeChatMetadata(c, updated) : updated;
              }),
            );
            if (this.activeChatId() === chatId) {
              this.syncModelFromActiveChat();
            }
          }
          return true;
        } catch {
          return handleFailure('Could not update chat');
        }
      });

    this.patchChains.set(chatId, run);
    try {
      return await run;
    } finally {
      if (this.patchChains.get(chatId) === run) {
        this.patchChains.delete(chatId);
      }
    }
  }

  // --- Shared Scope Mutations ---
  private withSearchLibraryFlag(next: ScopeState): ScopeState {
    return this.cfg.clearSearchLibraryOnScopeChange ? { ...next, search_library: false } : next;
  }

  isPaperInScope(p: Record<string, unknown>): boolean {
    const srcs = this.activeScope().sources;
    return srcs.includes(String(p['id'])) || srcs.includes(String(p['slug']));
  }

  async toggleScopeCollection(name: string): Promise<void> {
    const s = this.activeScope();
    const cols = s.collections.includes(name) ? s.collections.filter((x) => x !== name) : [...s.collections, name];
    await this.patchActiveChat({ scope: serializeScope(this.withSearchLibraryFlag({ ...s, collections: cols })) });
  }

  async removeScopeCollection(name: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, collections: s.collections.filter((x) => x !== name) }) });
  }

  async toggleScopeSource(p: Record<string, unknown>): Promise<void> {
    const id = String(p['id']);
    const slug = String(p['slug']);
    const s = this.activeScope();
    const present = s.sources.includes(id) || s.sources.includes(slug);
    const next = present ? s.sources.filter((x) => x !== id && x !== slug) : [...s.sources, id];
    await this.patchActiveChat({ scope: serializeScope(this.withSearchLibraryFlag({ ...s, sources: next })) });
  }

  async removeScopeSource(ref: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, sources: s.sources.filter((x) => x !== ref) }) });
  }

  async toggleScopeCluster(slug: string): Promise<void> {
    const s = this.activeScope();
    const next = s.clusters.includes(slug) ? s.clusters.filter((x) => x !== slug) : [...s.clusters, slug];
    await this.patchActiveChat({ scope: serializeScope(this.withSearchLibraryFlag({ ...s, clusters: next })) });
  }

  async removeScopeCluster(slug: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, clusters: s.clusters.filter((x) => x !== slug) }) });
  }

  async toggleScopeCodebook(slug: string): Promise<void> {
    const s = this.activeScope();
    const next = s.codebooks.includes(slug) ? s.codebooks.filter((x) => x !== slug) : [...s.codebooks, slug];
    await this.patchActiveChat({ scope: serializeScope(this.withSearchLibraryFlag({ ...s, codebooks: next })) });
  }

  async removeScopeCodebook(slug: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, codebooks: s.codebooks.filter((x) => x !== slug) }) });
  }

  async toggleScopeStudy(name: string): Promise<void> {
    const s = this.activeScope();
    const next = s.studies.includes(name) ? s.studies.filter((x) => x !== name) : [...s.studies, name];
    await this.patchActiveChat({ scope: serializeScope(this.withSearchLibraryFlag({ ...s, studies: next })) });
  }

  async removeScopeStudy(name: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, studies: s.studies.filter((x) => x !== name) }) });
  }

  async toggleScopeReview(slug: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({
      scope: serializeScope(this.withSearchLibraryFlag({ ...s, review: s.review === slug ? '' : slug })),
    });
  }

  async clearScopeReview(): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({ scope: serializeScope({ ...s, review: '' }) });
  }

  async clearAllScope(): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({
      scope: serializeScope({
        ...s,
        manuscripts: [],
        search_library: false,
        collections: [],
        sources: [],
        clusters: [],
        codebooks: [],
        studies: [],
        review: '',
      }),
    });
  }

  // --- Note Attachment Mutations ---
  isNoteAttached(note: Record<string, unknown>): boolean {
    const id = String(note['id'] ?? '');
    const slug = String(note['slug'] ?? '');
    const p = this.primaryNote();
    if (p && (String(p['id']) === id || String(p['slug']) === slug)) return true;
    return this.extraAttachedNotes().some((n) => String(n['id']) === id || String(n['slug']) === slug);
  }

  async toggleAttachedNote(note: Record<string, unknown>): Promise<void> {
    const id = String(note['id']);
    const slug = String(note['slug']);
    const p = this.primaryNote();
    if (!p) {
      await this.patchActiveChat({ note_id: id });
      return;
    }
    if (String(p['id']) === id || String(p['slug']) === slug) {
      await this.detachPrimaryNote();
      return;
    }
    const s = this.activeScope();
    const alreadyExtra = s.note_ids.some((x) => x === id || x === slug);
    const nextIds = alreadyExtra ? s.note_ids.filter((x) => x !== id && x !== slug) : [...s.note_ids, id];
    await this.patchActiveChat({ scope: serializeScope({ ...s, note_ids: nextIds }) });
  }

  async detachPrimaryNote(): Promise<void> {
    const extras = this.extraAttachedNotes();
    const s = this.activeScope();
    if (extras.length > 0) {
      const promote = extras[0];
      const promoteId = String(promote['id']);
      const promoteSlug = String(promote['slug']);
      const remaining = s.note_ids.filter((x) => x !== promoteId && x !== promoteSlug);
      await this.patchActiveChat({
        note_id: promoteId,
        scope: serializeScope({ ...s, note_ids: remaining }),
      });
    } else {
      await this.patchActiveChat({ clear_note: true });
    }
  }

  async detachExtraNote(id: string, slug: string): Promise<void> {
    const s = this.activeScope();
    await this.patchActiveChat({
      scope: serializeScope({ ...s, note_ids: s.note_ids.filter((x) => x !== id && x !== slug) }),
    });
  }

  // --- Chat Controls & Turns ---
  onModelChange(model: string): void {
    this.selectedModel.set(model);
    if (this.activeChatId()) void this.patchActiveChat({ model });
  }

  onThinkingChange(thinking: string): void {
    this.selectedThinking.set(thinking);
    if (this.activeChatId()) void this.patchActiveChat({ thinking });
  }

  onLinkedRefsChange(refs: string[]): void {
    const s = this.activeScope();
    if (this.activeChatId()) {
      void this.patchActiveChat({ scope: serializeScope({ ...s, linked_refs: refs }) });
    }
  }

  private deriveChatTitleFromMessage(content: string): string {
    const cleaned = content
      .replace(/^\s*\/[a-z_-]+\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return this.cfg.defaultTitle;
    return cleaned.length > 56 ? `${cleaned.slice(0, 55).trimEnd()}…` : cleaned;
  }

  private isDefaultChatTitle(title: string): boolean {
    if (this.cfg.isDefaultTitle) return this.cfg.isDefaultTitle(title);
    const t = title.trim();
    return !t || t === this.cfg.defaultTitle;
  }

  async onSendTurn(ev: ChatSendEvent): Promise<void> {
    const initialChatId = this.activeChatId();
    if (!initialChatId || this.sendingChatIds().has(initialChatId)) return;
    const allSlugs = this.allAttachedNoteSlugs();
    const primarySlug = this.primaryNoteSlug();

    const wasDraft = initialChatId === DRAFT_CHAT_ID;
    const draftSnap = wasDraft ? this.draftChat() : null;
    if (wasDraft && !draftSnap) return;
    const draftCancel = wasDraft ? { cancelled: false } : null;
    if (draftCancel) this.activeDraftCancel = draftCancel;

    this.sendingChatIds.update((set) => {
      const next = new Set(set);
      next.add(initialChatId);
      return next;
    });

    let chatId = initialChatId;
    let prevChat = wasDraft ? draftSnap : (this.chats().find((c) => String(c['id']) === chatId) ?? null);
    let createdOnServer = false;
    let lockedId = initialChatId;

    const releaseSending = (id: string) => {
      this.sendingChatIds.update((set) => {
        const next = new Set(set);
        next.delete(id);
        return next;
      });
    };

    try {
      if (allSlugs.length > 0) {
        await this.cfg.flushNoteAutoSave();
      }

      if (wasDraft && draftSnap) {
        if (draftCancel?.cancelled || this.activeChatId() !== DRAFT_CHAT_ID || this.draftChat() !== draftSnap) {
          return;
        }
        const draftTitle = String(draftSnap['title'] ?? '');
        const title = this.isDefaultChatTitle(draftTitle)
          ? this.deriveChatTitleFromMessage(ev.content)
          : draftTitle;
        const draftScope = (draftSnap['scope'] as Record<string, unknown> | undefined) ?? {};
        const draftPid = draftSnap['project_id'] ? String(draftSnap['project_id']) : null;
        const draftNoteId = draftSnap['note_id'] ? String(draftSnap['note_id']) : null;
        const resCreate = await this.cfg.api.client.POST('/api/chats', {
          body: {
            kind: this.cfg.kind,
            title,
            scope: draftScope,
            ...(draftPid ? { project_id: draftPid } : {}),
            ...(draftNoteId ? { note_id: draftNoteId } : {}),
            model: ev.model || String(draftSnap['model'] ?? '') || '',
            thinking: ev.thinking || String(draftSnap['thinking'] ?? '') || '',
          },
        });
        if (resCreate.error || !resCreate.data) {
          if (draftCancel?.cancelled) return;
          const errMsg = extractError(resCreate.error, this.cfg.createErrorLabel);
          this.cfg.ws?.setChatError(DRAFT_CHAT_ID, errMsg);
          this.cfg.toast.show(errMsg, 'error');
          return;
        }
        const created = resCreate.data as Record<string, unknown>;
        const newId = String(created['id'] ?? '').trim();
        if (!newId) return;
        if (draftCancel?.cancelled || this.activeChatId() !== DRAFT_CHAT_ID || this.draftChat() !== draftSnap) {
          void this.cfg.api.client.DELETE('/api/chats/{chat_id}', { params: { path: { chat_id: newId } } });
          return;
        }
        if (this.activeDraftCancel === draftCancel) this.activeDraftCancel = null;
        chatId = newId;
        createdOnServer = true;
        prevChat = created;
        releaseSending(DRAFT_CHAT_ID);
        lockedId = chatId;
        this.sendingChatIds.update((set) => {
          const next = new Set(set);
          next.add(chatId);
          return next;
        });
        ++this.loadSeq;
        this.chats.update((list) => [created, ...list.filter((c) => String(c['id']) !== chatId)]);
        this.draftChat.set(null);
        this.activeChatId.set(chatId);
        this.cfg.onDraftPromoted?.(chatId);
      }

      const prevMsgs = (prevChat?.['messages'] as Record<string, unknown>[] | undefined) ?? [];
      const shouldAutoTitle =
        !wasDraft &&
        Boolean(prevChat) &&
        prevMsgs.length === 0 &&
        this.isDefaultChatTitle(String(prevChat?.['title'] ?? ''));
      const autoTitle = shouldAutoTitle ? this.deriveChatTitleFromMessage(ev.content) : '';
      if (prevChat) {
        this.chats.update((list) =>
          list.map((c) =>
            String(c['id']) === chatId
              ? { ...c, messages: [...prevMsgs, { role: 'user', content: ev.content, stance: ev.stance || 'discuss' }] }
              : c,
          ),
        );
      }

      const res = await this.cfg.api.client.POST('/api/chats/{chat_id}/turn', {
        params: { path: { chat_id: chatId } },
        body: {
          content: ev.content,
          model: ev.model || null,
          thinking: ev.thinking,
          stance: ev.stance || 'discuss',
          propose: this.cfg.allowPropose ? ev.propose : false,
          note_slug: primarySlug || null,
          note_slugs: allSlugs.length > 0 ? allSlugs : null,
          linked_refs: ev.linkedRefs.length > 0 ? ev.linkedRefs : null,
        },
      });
      if (res.error) {
        let errorKey = chatId;
        if (createdOnServer && draftSnap) {
          void this.cfg.api.client.DELETE('/api/chats/{chat_id}', { params: { path: { chat_id: chatId } } });
          this.cfg.ws?.migrateChatState?.(chatId, DRAFT_CHAT_ID);
          this.chats.update((list) => list.filter((c) => String(c['id']) !== chatId));
          if (this.activeChatId() === chatId) {
            this.draftChat.set(draftSnap);
            this.activeChatId.set(DRAFT_CHAT_ID);
            this.cfg.onDraftRolledBack?.();
          }
          errorKey = DRAFT_CHAT_ID;
        } else if (prevChat) {
          this.chats.update((list) => list.map((c) => (String(c['id']) === chatId ? prevChat! : c)));
        }
        if ((this.cfg.ws?.queuedChatMessages(errorKey).length ?? 0) > 0) {
          this.cfg.ws?.setChatQueuePaused(errorKey, true);
        }
        const errMsg = extractError(res.error, this.cfg.turnErrorLabel);
        this.cfg.ws?.setChatError(errorKey, errMsg);
        this.cfg.toast.show(errMsg, 'error');
        return;
      }
      if (res.data) {
        ++this.loadSeq;
        const updated = res.data as Record<string, unknown>;
        this.chats.update((list) => list.map((c) => (String(c['id']) === chatId ? updated : c)));
        if (autoTitle && this.isDefaultChatTitle(String(updated['title'] ?? ''))) {
          void this.patchChatById(chatId, { title: autoTitle });
        }
      }
    } catch {
      if (draftCancel?.cancelled) return;
      if (prevChat && !createdOnServer) {
        this.chats.update((list) => list.map((c) => (String(c['id']) === chatId ? prevChat! : c)));
      }
      const errKey = chatId;
      if ((this.cfg.ws?.queuedChatMessages(errKey).length ?? 0) > 0) {
        this.cfg.ws?.setChatQueuePaused(errKey, true);
      }
      const netErr = `${this.cfg.turnErrorLabel} — network error`;
      this.cfg.ws?.setChatError(errKey, netErr);
      this.cfg.toast.show(netErr, 'error');
    } finally {
      if (draftCancel && this.activeDraftCancel === draftCancel) {
        this.activeDraftCancel = null;
      }
      if (chatId && chatId !== DRAFT_CHAT_ID) this.cfg.ws?.markChatInactive(chatId);
      if (!(lockedId === DRAFT_CHAT_ID && draftCancel?.cancelled && this.activeDraftCancel !== null)) {
        releaseSending(lockedId);
      }
    }
  }

  onActiveChatUpdated(updated: Record<string, unknown>): void {
    const cid = String(updated['id'] ?? '');
    if (!cid) return;
    ++this.loadSeq;
    this.chats.update((list) => list.map((c) => (String(c['id']) === cid ? updated : c)));
  }

  async onStopTurn(): Promise<void> {
    const chatId = this.activeChatId();
    const isActive = Boolean(
      chatId &&
        (this.sendingChatIds().has(chatId) ||
          this.cfg.ws?.activeChatStream(chatId)?.running ||
          this.cfg.ws?.activeChatIds().includes(chatId) ||
          this.activeChat()?.['running']),
    );
    if (!chatId || !isActive) return;
    if (chatId === DRAFT_CHAT_ID) {
      if (this.activeDraftCancel) {
        this.activeDraftCancel.cancelled = true;
        this.activeDraftCancel = null;
      }
      this.sendingChatIds.update((set) => {
        if (!set.has(DRAFT_CHAT_ID)) return set;
        const next = new Set(set);
        next.delete(DRAFT_CHAT_ID);
        return next;
      });
      this.cfg.toast.show('Stopped generation', 'info');
      return;
    }
    try {
      const res = await this.cfg.api.client.POST('/api/chats/{chat_id}/stop', {
        params: { path: { chat_id: chatId } },
      });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Could not stop turn'), 'error');
        return;
      }
      this.cfg.toast.show('Stopped generation', 'info');
    } catch {
      this.cfg.toast.show('Could not stop turn — network error', 'error');
    }
  }
}

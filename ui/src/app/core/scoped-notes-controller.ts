import { signal } from '@angular/core';
import { ApiService } from './api.service';
import type { NoteFolderNode } from './note-tree';
import { ToastService } from './toast.service';
import { extractError, slugify } from './ui-utils';

export interface ScopedNotesControllerConfig {
  scope: 'research' | 'grading';
  defaultAppendSlug: string;
  defaultAppendTitle: string;
  defaultReplyTitle: string;
  defaultChatTitle: string;
  slugFallbackPrefix: string;
  appendErrorLabel: string;
  createErrorLabel: string;
  selfSaveGraceMs: number;
  api: ApiService;
  toast: ToastService;
  getActiveChat: () => Record<string, unknown> | null;
  getActiveChatId: () => string;
  getPrimaryNoteSlug: () => string;
  getActiveProjectId?: () => string;
  getNotePane: () =>
    | {
        flushAutoSave: () => Promise<unknown>;
        reloadFromServer: (slug?: string) => Promise<unknown>;
      }
    | undefined;
  patchActiveChatNoteId: (noteId: string) => Promise<void>;
  reloadNotes: () => Promise<void>;
  onNoteOpenedInSplit: (noteSlug: string, reason: 'append' | 'create_from_reply') => Promise<void> | void;
}

/**
 * Shared stateful controller for scoped notes collections
 * (Research `SynthStore` and Grading `GradingNotesStore`).
 *
 * Encapsulates note list/folder signals, SSE echo & self-delete guards,
 * `NotePane` save callbacks, append-to-note, and create-note-from-reply flows.
 */
export class ScopedNotesController {
  readonly notes = signal<Record<string, unknown>[]>([]);
  readonly noteFolders = signal<NoteFolderNode[]>([]);
  readonly activeNoteSlug = signal('');
  readonly notesLoadError = signal('');
  readonly missingNoteSlug = signal('');

  readonly createNoteOpen = signal(false);
  readonly savingNewNote = signal(false);
  newNoteFromReplyTitle = '';
  newNoteFromReplyBody = '';

  private loadSeq = 0;
  private savingActive = false;
  private pendingReload = false;
  private lastSelfSaveAt = 0;
  private readonly selfDeletedSlugs = new Set<string>();

  constructor(private readonly cfg: ScopedNotesControllerConfig) {}

  nextLoadSeq(): number {
    return ++this.loadSeq;
  }

  bumpLoadSeq(): void {
    ++this.loadSeq;
  }

  isCurrentLoadSeq(seq: number): boolean {
    return seq === this.loadSeq;
  }

  isSavingActive(): boolean {
    return this.savingActive;
  }

  markPendingReload(): void {
    this.pendingReload = true;
  }

  shouldSkipSseReload(tables: string[]): boolean {
    if (this.savingActive) {
      this.pendingReload = true;
      return true;
    }
    return (
      tables.every((t) => t !== 'note_folders') &&
      Date.now() - this.lastSelfSaveAt < this.cfg.selfSaveGraceMs
    );
  }

  markSelfSaved(slug?: string): void {
    ++this.loadSeq;
    this.lastSelfSaveAt = Date.now();
    if (slug) this.selfDeletedSlugs.delete(slug);
  }

  markSelfDeleted(slug: string): void {
    ++this.loadSeq;
    this.lastSelfSaveAt = Date.now();
    this.selfDeletedSlugs.add(slug);
  }

  clearSelfDeleted(slug: string): void {
    this.selfDeletedSlugs.delete(slug);
  }

  isSelfDeleted(slug: string): boolean {
    return this.selfDeletedSlugs.has(slug);
  }

  upsertNote(note: Record<string, unknown>): void {
    const slug = String(note['slug'] ?? '');
    if (!slug) return;
    this.notes.update((prev) => {
      const idx = prev.findIndex((n) => String(n['slug']) === slug);
      if (idx < 0) return [note, ...prev];
      const next = [...prev];
      next[idx] = { ...prev[idx], ...note };
      return next;
    });
  }

  findNote(ref: string): Record<string, unknown> | null {
    const clean = ref.trim();
    if (!clean) return null;
    return this.notes().find((n) => String(n['id']) === clean || String(n['slug']) === clean) ?? null;
  }

  handleUnsavedSavedNote(saved: Record<string, unknown> | null): void {
    if (!saved || !saved['slug']) return;
    if (this.cfg.scope === 'grading' && saved['scope'] && String(saved['scope']) !== 'grading') return;
    this.markSelfSaved(String(saved['slug']));
    this.upsertNote(saved);
  }

  onNotePaneSaving(saving: boolean): void {
    if (saving) {
      ++this.loadSeq;
      this.lastSelfSaveAt = Date.now();
    }
    this.savingActive = saving;
    if (!saving) {
      this.lastSelfSaveAt = Date.now();
      if (this.pendingReload) {
        this.pendingReload = false;
        void this.cfg.reloadNotes();
      }
    }
  }

  onNotePaneSaved(savedNote?: Record<string, unknown>): void {
    const slug = savedNote?.['slug'] ? String(savedNote['slug']) : undefined;
    this.markSelfSaved(slug);
    if (savedNote && slug) {
      this.upsertNote(savedNote);
    } else {
      void this.cfg.reloadNotes();
    }
  }

  onNotePaneCopyCreated(copy: Record<string, unknown>): void {
    const slug = copy['slug'] ? String(copy['slug']) : undefined;
    this.markSelfSaved(slug);
    if (slug) this.upsertNote(copy);
  }

  async onSendToNote(text: string): Promise<void> {
    const chunk = text.trim();
    if (!chunk) return;
    await this.cfg.getNotePane()?.flushAutoSave();
    const existingSlug = this.activeNoteSlug() || this.cfg.getPrimaryNoteSlug();
    const targetRef = existingSlug || this.cfg.defaultAppendSlug;
    const pid = this.cfg.scope === 'research' ? this.cfg.getActiveProjectId?.() : '';
    let res: { data?: unknown; error?: unknown };
    try {
      res = await this.cfg.api.client.POST('/api/notes/{ref}/append', {
        params: { path: { ref: targetRef } },
        body: {
          text: chunk,
          create_title: existingSlug ? null : this.cfg.defaultAppendTitle,
          ...(this.cfg.scope === 'grading' ? { scope: 'grading' as const } : {}),
          ...(pid ? { project_id: pid } : {}),
        },
      });
    } catch {
      this.cfg.toast.show(`${this.cfg.appendErrorLabel} — network error`, 'error');
      return;
    }
    if (res.error || !res.data) {
      this.cfg.toast.show(extractError(res.error, this.cfg.appendErrorLabel), 'error');
      return;
    }
    const note = res.data as Record<string, unknown>;
    const noteId = String(note['id'] ?? '');
    const noteSlug = String(note['slug'] || targetRef);
    const noteTitle = String(note['title'] || noteSlug);
    this.markSelfSaved(noteSlug);
    this.upsertNote({
      ...note,
      slug: noteSlug,
      title: noteTitle,
      ...(this.cfg.scope === 'grading' ? { scope: 'grading' } : {}),
    });
    if (!this.cfg.getPrimaryNoteSlug() && noteId && this.cfg.getActiveChatId()) {
      await this.cfg.patchActiveChatNoteId(noteId);
    }
    this.missingNoteSlug.set('');
    this.activeNoteSlug.set(noteSlug);
    await this.cfg.onNoteOpenedInSplit(noteSlug, 'append');
    await this.cfg.getNotePane()?.reloadFromServer(noteSlug);
    queueMicrotask(() => void this.cfg.getNotePane()?.reloadFromServer(noteSlug));
    this.cfg.toast.show(`Appended to "${noteTitle}"`, 'success');
  }

  openCreateNoteFromReply(text: string): void {
    const chTitle = String(this.cfg.getActiveChat()?.['title'] || this.cfg.defaultReplyTitle);
    this.newNoteFromReplyTitle =
      chTitle === this.cfg.defaultChatTitle ? this.cfg.defaultReplyTitle : `${chTitle} — Note`;
    this.newNoteFromReplyBody = text.trim();
    this.createNoteOpen.set(true);
  }

  async submitCreateNoteFromReply(): Promise<void> {
    const title = this.newNoteFromReplyTitle.trim();
    const body = this.newNoteFromReplyBody.trim();
    if (!title || !body || this.savingNewNote()) return;
    this.savingNewNote.set(true);
    try {
      await this.cfg.getNotePane()?.flushAutoSave();
      const slug = slugify(title, 48) || `${this.cfg.slugFallbackPrefix}-${Date.now()}`;
      const pid = this.cfg.scope === 'research' ? this.cfg.getActiveProjectId?.() || null : null;
      const res = await this.cfg.api.client.PUT('/api/notes/{slug}', {
        params: { path: { slug } },
        body: {
          title,
          body_md: body,
          create_only: true,
          ...(this.cfg.scope === 'grading' ? { scope: 'grading' as const } : {}),
          ...(pid ? { project_id: pid } : {}),
        },
      });
      if (res.error || !res.data) {
        this.cfg.toast.show(extractError(res.error, this.cfg.createErrorLabel), 'error');
        return;
      }
      const note = res.data as Record<string, unknown>;
      const finalSlug = String(note['slug'] || slug);
      this.markSelfSaved(finalSlug);
      this.notesLoadError.set('');
      this.missingNoteSlug.set('');
      this.upsertNote({
        ...note,
        slug: finalSlug,
        title: note['title'] ?? title,
        body_md: note['body_md'] ?? body,
        ...(this.cfg.scope === 'grading' ? { scope: 'grading' } : {}),
      });
      this.createNoteOpen.set(false);
      if (this.cfg.getActiveChatId() && note['id']) {
        await this.cfg.patchActiveChatNoteId(String(note['id']));
      }
      this.activeNoteSlug.set(finalSlug);
      await this.cfg.onNoteOpenedInSplit(finalSlug, 'create_from_reply');
      await this.cfg.getNotePane()?.reloadFromServer(finalSlug);
      this.cfg.toast.show(`Created note "${title}"`, 'success');
    } catch {
      this.cfg.toast.show(this.cfg.createErrorLabel, 'error');
    } finally {
      this.savingNewNote.set(false);
    }
  }
}

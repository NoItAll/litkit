import { computed, signal } from '@angular/core';
import { ApiService } from './api.service';
import {
  NoteFolderNode,
  NoteTreeRow,
  type TreeDragBatch,
  applyTreeSelectionClick,
  buildNoteTreeRows,
  canDropTreeBatchOnTarget,
  folderDescendantIds,
  resolveTreeDragBatch,
} from './note-tree';
import { ToastService } from './toast.service';
import { extractError, slugify } from './ui-utils';
import { UnsavedNotesService } from './unsaved-notes.service';

export interface NoteTreeControllerConfig {
  scope: 'research' | 'grading';
  api: ApiService;
  toast: ToastService;
  unsaved: UnsavedNotesService;
  getNotes: () => Record<string, unknown>[];
  getNoteFolders: () => NoteFolderNode[];
  getFilter: () => string;
  getActiveNoteSlug: () => string;
  getActiveProjectId?: () => string;
  isNoteActive?: (slug: string) => boolean;
  reloadNotes: () => Promise<void>;
  selectNote: (slug: string) => Promise<void>;
  getNotePane?: () => { flushAutoSave: () => Promise<void>; deleteActiveNote: () => Promise<void> } | undefined;
  onNoteCreated: (created: Record<string, unknown>, finalSlug: string, fallbackTitle: string) => Promise<void> | void;
  onNoteDeleted: (deletedSlug: string) => Promise<void> | void;
}

/**
 * Shared stateful controller for a scoped Notes & Folders tree sidebar
 * (used by both Research Synth & Notes and Grading Notes).
 */
export class NoteTreeController {
  readonly scope: 'research' | 'grading';
  readonly unsaved: UnsavedNotesService;
  private readonly cfg: NoteTreeControllerConfig;

  readonly collapsedFolderIds = signal<Set<string>>(new Set());
  readonly creatingFolderOpen = signal(false);
  readonly creatingFolderBusy = signal(false);
  newFolderName = '';
  newFolderParentId = '';

  readonly renamingFolderId = signal('');
  readonly renamingFolderBusy = signal(false);
  renameFolderName = '';
  renameFolderParentId = '';

  readonly confirmDeleteFolderId = signal('');
  readonly deletingFolderId = signal('');

  readonly creatingNoteOpen = signal(false);
  readonly creatingNoteBusy = signal(false);
  newNoteTitle = '';
  newNoteFolderId = '';

  readonly confirmDeleteNoteSlug = signal('');
  readonly deletingNoteSlug = signal('');

  readonly draggingNoteRef = signal('');
  readonly draggingFolderId = signal('');
  readonly dragOverFolderId = signal('');
  readonly selectedTreeKeys = signal<Set<string>>(new Set());
  readonly treeSelectionAnchor = signal<string | null>(null);
  readonly draggingTreeKeys = signal<string[]>([]);

  readonly isTreeDragging = computed(
    () => this.draggingTreeKeys().length > 0 || Boolean(this.draggingNoteRef()) || Boolean(this.draggingFolderId()),
  );

  readonly filteredNotes = computed(() => {
    const q = this.cfg.getFilter().trim().toLowerCase();
    const list = this.cfg.getNotes();
    if (!q) return list;
    return list.filter((n) =>
      `${n['title'] ?? ''} ${n['slug'] ?? ''} ${n['folder_path'] ?? ''} ${n['body_md'] ?? ''}`.toLowerCase().includes(q),
    );
  });

  readonly noteTreeRows = computed<NoteTreeRow[]>(() =>
    buildNoteTreeRows(this.cfg.getNoteFolders(), this.cfg.getNotes(), {
      collapsedIds: this.collapsedFolderIds(),
      filter: this.cfg.getFilter(),
      hideEmptyFolders: false,
    }),
  );

  readonly draggingItemCount = computed(() => {
    if (!this.isTreeDragging()) return 0;
    const batch = this.resolveActiveDragBatch();
    return batch.folderIds.length + batch.noteSlugs.length;
  });

  constructor(cfg: NoteTreeControllerConfig) {
    this.cfg = cfg;
    this.scope = cfg.scope;
    this.unsaved = cfg.unsaved;
  }

  get folders(): NoteFolderNode[] {
    return this.cfg.getNoteFolders();
  }

  get filterText(): string {
    return this.cfg.getFilter();
  }

  isNoteRowActive(slug: string): boolean {
    if (this.cfg.isNoteActive) return this.cfg.isNoteActive(slug);
    return this.cfg.getActiveNoteSlug() === slug;
  }

  toggleFolderCollapse(folderId: string): void {
    this.collapsedFolderIds.update((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }

  toggleCreateFolder(parentId: string | null = null): void {
    if (this.creatingFolderOpen() && (parentId ?? '') === this.newFolderParentId) {
      this.creatingFolderOpen.set(false);
      this.newFolderName = '';
      this.newFolderParentId = '';
      return;
    }
    this.creatingNoteOpen.set(false);
    this.newFolderName = '';
    this.newFolderParentId = parentId ?? '';
    this.creatingFolderOpen.set(true);
  }

  async createNoteFolder(): Promise<void> {
    const name = this.newFolderName.trim();
    if (!name || this.creatingFolderBusy()) return;
    this.creatingFolderBusy.set(true);
    try {
      const parentId = this.newFolderParentId.trim() || null;
      const body: { name: string; parent_id?: string; scope?: 'research' | 'grading' } = {
        name,
        ...(parentId ? { parent_id: parentId } : {}),
        ...(this.scope === 'grading' ? { scope: 'grading' } : {}),
      };
      const res = await this.cfg.api.client.POST('/api/note-folders', { body });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Could not create folder'), 'error');
        return;
      }
      if (parentId) {
        this.collapsedFolderIds.update((prev) => {
          const next = new Set(prev);
          next.delete(parentId);
          return next;
        });
      }
      this.newFolderName = '';
      this.newFolderParentId = '';
      this.creatingFolderOpen.set(false);
      await this.cfg.reloadNotes();
      this.cfg.toast.show(`Created folder "${name}"`, 'success');
    } catch {
      this.cfg.toast.show('Could not create folder', 'error');
    } finally {
      this.creatingFolderBusy.set(false);
    }
  }

  eligibleFolderParents(folderId: string): NoteFolderNode[] {
    const folders = this.cfg.getNoteFolders();
    const blocked = folderDescendantIds(folders, folderId);
    return folders.filter((f) => !blocked.has(f.id));
  }

  startRenameFolder(folder: NoteFolderNode, ev?: Event): void {
    ev?.stopPropagation();
    this.confirmDeleteFolderId.set('');
    this.renamingFolderId.set(folder.id);
    this.renameFolderName = folder.name;
    this.renameFolderParentId = folder.parent_id ?? '';
  }

  cancelRenameFolder(): void {
    this.renamingFolderId.set('');
    this.renameFolderName = '';
    this.renameFolderParentId = '';
  }

  async submitRenameFolder(folderId: string): Promise<void> {
    const name = this.renameFolderName.trim();
    if (!name || this.renamingFolderBusy()) return;
    this.renamingFolderBusy.set(true);
    try {
      const res = await this.cfg.api.client.PATCH('/api/note-folders/{ref}', {
        params: { path: { ref: folderId } },
        body: { name },
      });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Could not rename folder'), 'error');
        return;
      }
      this.cancelRenameFolder();
      await this.cfg.reloadNotes();
    } catch {
      this.cfg.toast.show('Could not rename folder', 'error');
    } finally {
      this.renamingFolderBusy.set(false);
    }
  }

  async deleteNoteFolder(folderId: string): Promise<void> {
    if (this.deletingFolderId()) return;
    this.deletingFolderId.set(folderId);
    try {
      const res = await this.cfg.api.client.DELETE('/api/note-folders/{ref}', {
        params: { path: { ref: folderId } },
      });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Could not delete folder'), 'error');
        return;
      }
      this.confirmDeleteFolderId.set('');
      if (this.newFolderParentId === folderId) this.newFolderParentId = '';
      if (this.newNoteFolderId === folderId) this.newNoteFolderId = '';
      if (this.renamingFolderId() === folderId) this.cancelRenameFolder();
      await this.cfg.reloadNotes();
      this.cfg.toast.show('Folder removed (notes kept)', 'info');
    } catch {
      this.cfg.toast.show('Could not delete folder', 'error');
    } finally {
      this.deletingFolderId.set('');
    }
  }

  toggleCreateNote(folderId: string | null = null): void {
    if (this.creatingNoteOpen() && (folderId ?? '') === this.newNoteFolderId) {
      this.creatingNoteOpen.set(false);
      this.newNoteTitle = '';
      this.newNoteFolderId = '';
      return;
    }
    this.creatingFolderOpen.set(false);
    this.newNoteTitle = '';
    this.newNoteFolderId = folderId ?? '';
    this.creatingNoteOpen.set(true);
  }

  async createSidebarNote(): Promise<void> {
    const title = this.newNoteTitle.trim();
    if (!title || this.creatingNoteBusy()) return;
    this.creatingNoteBusy.set(true);
    try {
      await this.cfg.getNotePane?.()?.flushAutoSave();
      const slug = slugify(title, 48) || `note-${Date.now()}`;
      const pid = this.scope === 'grading' ? null : (this.cfg.getActiveProjectId?.() || null);
      const fid = this.newNoteFolderId.trim() || null;
      const res = await this.cfg.api.client.PUT('/api/notes/{slug}', {
        params: { path: { slug } },
        body: {
          title,
          body_md: '',
          create_only: true,
          ...(this.scope === 'grading' ? { scope: 'grading' as const } : {}),
          ...(pid ? { project_id: pid } : {}),
          ...(fid ? { folder_id: fid } : {}),
        },
      });
      if (res.error || !res.data) {
        this.cfg.toast.show(extractError(res.error, 'Could not create note'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      const finalSlug = String(created['slug'] || slug);
      if (fid) {
        this.collapsedFolderIds.update((prev) => {
          const next = new Set(prev);
          next.delete(fid);
          return next;
        });
      }
      this.newNoteTitle = '';
      this.newNoteFolderId = '';
      this.creatingNoteOpen.set(false);
      await this.cfg.onNoteCreated(created, finalSlug, title);
    } catch {
      this.cfg.toast.show('Could not create note', 'error');
    } finally {
      this.creatingNoteBusy.set(false);
    }
  }

  async deleteNoteFromSidebar(slug: string): Promise<void> {
    const clean = slug.trim();
    if (!clean || this.deletingNoteSlug()) return;
    const pane = this.cfg.getNotePane?.();
    if (this.cfg.getActiveNoteSlug() === clean && pane) {
      this.deletingNoteSlug.set(clean);
      try {
        await pane.deleteActiveNote();
      } catch {
        this.cfg.toast.show('Could not delete note', 'error');
      } finally {
        this.confirmDeleteNoteSlug.set('');
        this.deletingNoteSlug.set('');
      }
      return;
    }
    this.deletingNoteSlug.set(clean);
    try {
      this.unsaved.cancelPendingFollowUp(clean);
      if (this.unsaved.isSaving(clean)) {
        await this.unsaved.waitForSave(clean);
      }
      const res = await this.cfg.api.client.DELETE('/api/notes/{ref}', {
        params: { path: { ref: clean } },
      });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Could not delete note'), 'error');
        return;
      }
      this.confirmDeleteNoteSlug.set('');
      this.unsaved.clearDraft(clean);
      this.cfg.toast.show('Note deleted', 'info');
      await this.cfg.onNoteDeleted(clean);
    } catch {
      this.cfg.toast.show('Could not delete note', 'error');
    } finally {
      this.deletingNoteSlug.set('');
    }
  }

  private activeNoteRowKey(): string | null {
    const slug = this.cfg.getActiveNoteSlug();
    if (!slug) return null;
    const row = this.noteTreeRows().find((r) => r.kind === 'note' && String(r.note['slug'] ?? '') === slug);
    return row ? row.key : null;
  }

  isTreeRowSelected(key: string): boolean {
    return this.selectedTreeKeys().has(key);
  }

  onFolderRowClick(ev: MouseEvent, row: Extract<NoteTreeRow, { kind: 'folder' }>): void {
    const next = applyTreeSelectionClick(this.noteTreeRows(), row.key, {
      shiftKey: ev.shiftKey,
      ctrlKey: ev.ctrlKey,
      metaKey: ev.metaKey,
      selected: this.selectedTreeKeys(),
      anchor: this.treeSelectionAnchor(),
      activeNoteKey: this.activeNoteRowKey(),
    });
    this.selectedTreeKeys.set(next.selected);
    this.treeSelectionAnchor.set(next.anchor);
    if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
      ev.preventDefault();
      return;
    }
    this.toggleFolderCollapse(row.folder.id);
  }

  async onNoteRowClick(ev: MouseEvent, row: Extract<NoteTreeRow, { kind: 'note' }>): Promise<void> {
    const next = applyTreeSelectionClick(this.noteTreeRows(), row.key, {
      shiftKey: ev.shiftKey,
      ctrlKey: ev.ctrlKey,
      metaKey: ev.metaKey,
      selected: this.selectedTreeKeys(),
      anchor: this.treeSelectionAnchor(),
      activeNoteKey: this.activeNoteRowKey(),
    });
    this.selectedTreeKeys.set(next.selected);
    this.treeSelectionAnchor.set(next.anchor);
    if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
      ev.preventDefault();
      return;
    }
    await this.cfg.selectNote(String(row.note['slug']));
  }

  private resolveActiveDragBatch(): TreeDragBatch {
    const dragKeys = this.draggingTreeKeys();
    if (dragKeys.length > 0) {
      return resolveTreeDragBatch(dragKeys[0], new Set(dragKeys), this.noteTreeRows(), this.cfg.getNoteFolders());
    }
    const noteSlug = this.draggingNoteRef();
    const folderId = this.draggingFolderId();
    return {
      folderIds: folderId ? [folderId] : [],
      noteSlugs: noteSlug ? [noteSlug] : [],
    };
  }

  onNoteDragStart(ev: DragEvent, slug: string, rowKey?: string): void {
    const key =
      rowKey ||
      this.noteTreeRows().find((r) => r.kind === 'note' && String(r.note['slug'] ?? '') === slug)?.key ||
      `note:${slug}`;
    const sel = this.selectedTreeKeys();
    const keys = sel.has(key) && sel.size > 1 ? Array.from(sel) : [key];
    this.draggingTreeKeys.set(keys);
    this.draggingFolderId.set('');
    this.draggingNoteRef.set(keys.length === 1 ? slug : '');
    ev.dataTransfer?.setData('text/plain', keys.join(','));
    if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
  }

  onFolderDragStart(ev: DragEvent, folderId: string, rowKey?: string): void {
    const key = rowKey || `folder:${folderId}`;
    const sel = this.selectedTreeKeys();
    const keys = sel.has(key) && sel.size > 1 ? Array.from(sel) : [key];
    this.draggingTreeKeys.set(keys);
    this.draggingNoteRef.set('');
    this.draggingFolderId.set(keys.length === 1 ? folderId : '');
    ev.dataTransfer?.setData('text/plain', keys.join(','));
    if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
  }

  onFolderDragOver(ev: DragEvent, targetKey: string): void {
    if (!this.isTreeDragging()) return;
    const batch = this.resolveActiveDragBatch();
    const targetFolderId = targetKey === '__root__' ? null : targetKey;
    if (!canDropTreeBatchOnTarget(batch, targetFolderId, this.cfg.getNoteFolders())) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
    this.dragOverFolderId.set(targetKey);
  }

  onFolderDragLeave(ev: DragEvent, targetKey: string): void {
    const el = ev.currentTarget as HTMLElement | null;
    const rel = ev.relatedTarget as Node | null;
    if (el && rel && el.contains(rel)) return;
    if (this.dragOverFolderId() === targetKey) this.dragOverFolderId.set('');
  }

  clearNoteDrag(): void {
    this.draggingTreeKeys.set([]);
    this.draggingNoteRef.set('');
    this.draggingFolderId.set('');
    this.dragOverFolderId.set('');
  }

  async onDropToFolder(ev: DragEvent, targetFolderId: string | null): Promise<void> {
    ev.preventDefault();
    const batch = this.resolveActiveDragBatch();
    this.clearNoteDrag();
    if (!canDropTreeBatchOnTarget(batch, targetFolderId, this.cfg.getNoteFolders())) return;

    const total = batch.folderIds.length + batch.noteSlugs.length;
    if (total === 0) return;

    let moved = 0;
    let firstErr = '';
    const failedKeys = new Set<string>();
    const rowKeyForNote = (slug: string): string =>
      this.noteTreeRows().find((r) => r.kind === 'note' && String(r.note['slug'] ?? '') === slug)?.key ?? `note:${slug}`;

    for (const fid of batch.folderIds) {
      try {
        const res = await this.cfg.api.client.PATCH('/api/note-folders/{ref}', {
          params: { path: { ref: fid } },
          body: targetFolderId ? { parent_id: targetFolderId } : { clear_parent: true },
        });
        if (res.error) {
          failedKeys.add(`folder:${fid}`);
          if (!firstErr) firstErr = extractError(res.error, 'Could not move folder');
        } else {
          moved += 1;
        }
      } catch (err) {
        failedKeys.add(`folder:${fid}`);
        if (!firstErr) firstErr = extractError(err, 'Could not move folder');
      }
    }

    for (const slug of batch.noteSlugs) {
      try {
        const res = await this.cfg.api.client.PATCH('/api/notes/{ref}', {
          params: { path: { ref: slug } },
          body: targetFolderId ? { folder_id: targetFolderId } : { clear_folder: true },
        });
        if (res.error) {
          failedKeys.add(rowKeyForNote(slug));
          if (!firstErr) firstErr = extractError(res.error, 'Could not move note');
        } else {
          moved += 1;
        }
      } catch (err) {
        failedKeys.add(rowKeyForNote(slug));
        if (!firstErr) firstErr = extractError(err, 'Could not move note');
      }
    }

    if (moved > 0) {
      if (targetFolderId) {
        this.collapsedFolderIds.update((prev) => {
          const next = new Set(prev);
          next.delete(targetFolderId);
          return next;
        });
      }
      if (total > 1) {
        this.selectedTreeKeys.set(failedKeys);
      }
      await this.cfg.reloadNotes();
    }

    if (firstErr && moved === 0) {
      this.cfg.toast.show(firstErr, 'error');
    } else if (firstErr) {
      this.cfg.toast.show(`Moved ${moved} of ${total} items (${firstErr})`, 'error');
    } else if (total > 1) {
      this.cfg.toast.show(targetFolderId ? `Moved ${moved} items to folder` : `Moved ${moved} items to root`, 'success');
    } else if (batch.folderIds.length === 1) {
      this.cfg.toast.show(targetFolderId ? 'Moved folder' : 'Moved folder to root', 'success');
    } else {
      this.cfg.toast.show(targetFolderId ? 'Moved note to folder' : 'Moved note to root', 'success');
    }
  }
}

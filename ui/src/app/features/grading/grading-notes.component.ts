import {
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { EventsService, watchEventsTables } from '../../core/events.service';
import { NoteFolderNode } from '../../core/note-tree';
import { NoteTreeController } from '../../core/note-tree-controller';
import { ToastService } from '../../core/toast.service';
import { extractError } from '../../core/ui-utils';
import { UnsavedNotesService } from '../../core/unsaved-notes.service';
import { NoteTreeSectionComponent } from '../../shared/note-tree-section.component';
import { NotePaneComponent } from '../synth/note-pane.component';

const NOTE_SSE_TABLES = new Set(['notes', 'note_folders']);

@Component({
  selector: 'lk-grading-notes',
  standalone: true,
  imports: [FormsModule, NoteTreeSectionComponent, NotePaneComponent],
  template: `
    <div class="gn-workspace" [class.rail-collapsed]="railCollapsed()">
      @if (!railCollapsed()) {
        <aside class="gn-rail" aria-label="Grading notes and folders">
          <div class="rail-head-bar">
            <span class="rail-brand">Grading Notes</span>
            <button
              type="button"
              class="ghost sm icon-btn"
              (click)="railCollapsed.set(true)"
              aria-label="Collapse notes sidebar"
              title="Collapse sidebar"
            >
              «
            </button>
          </div>

          <div class="rail-filter">
            <input
              type="search"
              [ngModel]="railFilter()"
              (ngModelChange)="railFilter.set($event)"
              name="gnRailFilter"
              placeholder="Filter grading notes…"
              class="filter-input"
              aria-label="Filter grading notes"
            />
          </div>

          <div class="rail-scroll">
            <lk-note-tree-section
              [ctrl]="noteTree"
              [notesLoadError]="notesLoadError()"
              emptyLabel="No grading notes yet."
              noMatchLabel="No matching grading notes."
              treeAriaLabel="Grading notes and folders"
              (retryLoad)="reloadNotes()"
            />
          </div>
        </aside>
      }

      <section class="workspace-main" aria-label="Grading note editor">
        @if (railCollapsed()) {
          <header class="ws-topbar">
            <button type="button" class="ghost sm" (click)="railCollapsed.set(false)" title="Show grading notes sidebar">
              » Grading Notes
            </button>
          </header>
        }

        <lk-note-pane
          scope="grading"
          [noteSlug]="activeNoteSlug()"
          [notes]="notes()"
          [folders]="noteFolders()"
          [notesLoadError]="notesLoadError()"
          [missingNoteSlug]="missingNoteSlug()"
          (noteSaving)="onNotePaneSaving($event)"
          (noteSaved)="onNotePaneSaved($event)"
          (noteDeleted)="onNotePaneDeleted($event)"
          (noteCreated)="onNotePaneCreated($event)"
          (noteCopyCreated)="onNotePaneCopyCreated($event)"
          (noteClosed)="onNotePaneClosed()"
          (retryLoadNotes)="reloadNotes()"
          (openAvailableNote)="openFirstAvailableNote()"
        />
      </section>
    </div>
  `,
  styles: [`
    :host { display: block; height: 100%; }
    .gn-workspace {
      display: grid;
      grid-template-columns: 262px minmax(0, 1fr);
      height: 100%;
      overflow: hidden;
      background: var(--bg);
    }
    .gn-workspace.rail-collapsed {
      grid-template-columns: minmax(0, 1fr);
    }
    .gn-rail {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      border-right: 1px solid var(--border);
      background: var(--surface);
      overflow: hidden;
    }
    .rail-head-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.35rem;
      padding: 0.55rem 0.7rem;
      border-bottom: 1px solid var(--border);
    }
    .rail-brand {
      font-size: 0.86rem;
      font-weight: 650;
      color: var(--text);
    }
    .icon-btn { min-width: 26px; padding: 0 0.35rem; }
    .rail-filter { padding: 0.45rem 0.6rem; border-bottom: 1px solid var(--border); }
    .filter-input { width: 100%; min-height: 28px; font-size: 0.82rem; }
    .rail-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      padding: 0.5rem 0.5rem 1.25rem;
      display: flex;
      flex-direction: column;
      gap: 0.75rem;
    }
    .workspace-main {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
    }
    .ws-topbar {
      display: flex;
      align-items: center;
      padding: 0.38rem 0.8rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      min-height: 40px;
    }
  `],
})
export class GradingNotesComponent {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  readonly unsaved = inject(UnsavedNotesService);

  readonly notePane = viewChild(NotePaneComponent);

  private readonly paramMap = toSignal(this.route.paramMap);
  readonly routeSlug = computed(() => this.paramMap()?.get('slug') ?? '');

  readonly railCollapsed = signal(false);
  readonly railFilter = signal('');
  readonly notes = signal<Record<string, unknown>[]>([]);
  readonly noteFolders = signal<NoteFolderNode[]>([]);
  readonly activeNoteSlug = signal('');
  readonly notesLoadError = signal('');
  readonly missingNoteSlug = signal('');

  readonly noteTree = new NoteTreeController({
    scope: 'grading',
    api: this.api,
    toast: this.toast,
    unsaved: this.unsaved,
    getNotes: () => this.notes(),
    getNoteFolders: () => this.noteFolders(),
    getFilter: () => this.railFilter(),
    getActiveNoteSlug: () => this.activeNoteSlug(),
    reloadNotes: () => this.reloadNotes(),
    selectNote: (slug) => this.selectNote(slug),
    getNotePane: () => this.notePane(),
    onNoteCreated: (created, finalSlug, fallbackTitle) => {
      this.lastSelfSaveAt = Date.now();
      this.upsertLocalNote(created);
      this.missingNoteSlug.set('');
      this.activeNoteSlug.set(finalSlug);
      void this.router.navigate(['/grading/notes', finalSlug], { replaceUrl: true });
      this.toast.show(`Created "${String(created['title'] || fallbackTitle)}"`, 'success');
    },
    onNoteDeleted: (slug) => this.onNotePaneDeleted(slug),
  });

  // Convenience proxies for direct callers and unit tests
  get newFolderName(): string { return this.noteTree.newFolderName; }
  set newFolderName(v: string) { this.noteTree.newFolderName = v; }
  get newNoteTitle(): string { return this.noteTree.newNoteTitle; }
  set newNoteTitle(v: string) { this.noteTree.newNoteTitle = v; }
  createNoteFolder(): Promise<void> { return this.noteTree.createNoteFolder(); }
  createSidebarNote(): Promise<void> { return this.noteTree.createSidebarNote(); }
  deleteNoteFromSidebar(slug: string): Promise<void> { return this.noteTree.deleteNoteFromSidebar(slug); }

  private loadedOnce = false;
  private loadSeq = 0;
  private notePaneSaving = false;
  private lastSelfSaveAt = 0;

  constructor() {
    effect(() => {
      const slug = this.routeSlug();
      untracked(() => this.applyRouteSlug(slug));
    });

    watchEventsTables(
      this.events,
      NOTE_SSE_TABLES,
      () => {
        if (this.notePaneSaving || Date.now() - this.lastSelfSaveAt < 900) return;
        void this.reloadNotes();
      },
      { loadImmediately: true },
    );
  }

  private applyRouteSlug(slug: string): void {
    if (!slug) {
      this.missingNoteSlug.set('');
      const list = this.notes();
      if (this.loadedOnce && !this.activeNoteSlug() && list.length > 0) {
        this.activeNoteSlug.set(String(list[0]['slug'] ?? ''));
      }
      return;
    }
    if (!this.loadedOnce) {
      this.activeNoteSlug.set(slug);
      return;
    }
    if (this.notes().some((n) => String(n['slug']) === slug)) {
      this.missingNoteSlug.set('');
      this.activeNoteSlug.set(slug);
    } else {
      this.activeNoteSlug.set('');
      this.missingNoteSlug.set(slug);
    }
  }

  async reloadNotes(): Promise<void> {
    const seq = ++this.loadSeq;
    try {
      const [nRes, fRes] = await Promise.all([
        this.api.client.GET('/api/notes', { params: { query: { scope: 'grading' } } }),
        this.api.client.GET('/api/note-folders', { params: { query: { scope: 'grading' } } }),
      ]);
      if (seq !== this.loadSeq) return;
      if (nRes.error) {
        this.notesLoadError.set(extractError(nRes.error, 'Could not load grading notes'));
        return;
      }
      const wasLoaded = this.loadedOnce;
      const curActive = this.activeNoteSlug();
      this.notesLoadError.set('');
      const nextNotes = (nRes.data as Record<string, unknown>[] | undefined) ?? [];
      this.notes.set(nextNotes);
      if (Array.isArray(fRes.data)) {
        this.noteFolders.set(fRes.data as unknown as NoteFolderNode[]);
      }
      this.loadedOnce = true;

      const wanted = this.routeSlug();
      if (wanted) {
        if (nextNotes.some((n) => String(n['slug']) === wanted)) {
          this.missingNoteSlug.set('');
          this.activeNoteSlug.set(wanted);
        } else if (wasLoaded && curActive === wanted) {
          // Preserve activeNoteSlug so NotePaneComponent shows the "deleted elsewhere" recovery banner
          this.missingNoteSlug.set('');
        } else {
          this.activeNoteSlug.set('');
          this.missingNoteSlug.set(wanted);
        }
      } else {
        this.missingNoteSlug.set('');
        if (curActive && nextNotes.some((n) => String(n['slug']) === curActive)) {
          return;
        }
        if (wasLoaded && curActive) {
          // Preserve activeNoteSlug so NotePaneComponent shows the "deleted elsewhere" recovery banner
          return;
        }
        this.activeNoteSlug.set(nextNotes.length > 0 ? String(nextNotes[0]['slug'] ?? '') : '');
      }
    } catch (err) {
      if (seq === this.loadSeq) {
        this.notesLoadError.set(extractError(err, 'Could not load grading notes'));
      }
    }
  }

  private upsertLocalNote(note: Record<string, unknown>): void {
    const slug = String(note['slug'] ?? '');
    if (!slug) return;
    this.notes.update((prev) => {
      const idx = prev.findIndex((n) => String(n['slug']) === slug);
      if (idx < 0) return [note, ...prev];
      const merged = { ...prev[idx], ...note };
      const next = [...prev];
      next[idx] = merged;
      return next;
    });
  }

  async selectNote(slug: string): Promise<void> {
    if (!slug) return;
    this.noteTree.confirmDeleteNoteSlug.set('');
    if (slug !== this.activeNoteSlug()) {
      await this.notePane()?.flushAutoSave();
    }
    this.missingNoteSlug.set('');
    this.activeNoteSlug.set(slug);
    void this.router.navigate(['/grading/notes', slug], { replaceUrl: true });
  }

  async openFirstAvailableNote(): Promise<void> {
    const first = this.notes()[0];
    if (first && first['slug']) {
      await this.selectNote(String(first['slug']));
    }
  }

  onNotePaneSaving(saving: boolean): void {
    this.notePaneSaving = saving;
    if (!saving) this.lastSelfSaveAt = Date.now();
  }

  onNotePaneSaved(savedNote?: Record<string, unknown>): void {
    this.lastSelfSaveAt = Date.now();
    if (savedNote && savedNote['slug']) {
      this.upsertLocalNote(savedNote);
    } else {
      void this.reloadNotes();
    }
  }

  async onNotePaneCreated(ev: { slug: string; title: string }): Promise<void> {
    this.lastSelfSaveAt = Date.now();
    await this.reloadNotes();
    await this.selectNote(ev.slug);
  }

  onNotePaneCopyCreated(copy: Record<string, unknown>): void {
    this.lastSelfSaveAt = Date.now();
    this.upsertLocalNote(copy);
  }

  onNotePaneClosed(): void {
    const next = this.notes()[0] ? String(this.notes()[0]['slug']) : '';
    this.missingNoteSlug.set('');
    this.activeNoteSlug.set(next);
    void this.router.navigate(next ? ['/grading/notes', next] : ['/grading/notes'], { replaceUrl: true });
  }

  async onNotePaneDeleted(deletedSlug: string): Promise<void> {
    this.lastSelfSaveAt = Date.now();
    const remaining = this.notes().filter((n) => String(n['slug']) !== deletedSlug);
    this.notes.set(remaining);
    if (this.activeNoteSlug() === deletedSlug) {
      const next = remaining[0] ? String(remaining[0]['slug']) : '';
      this.activeNoteSlug.set(next);
      await this.router.navigate(next ? ['/grading/notes', next] : ['/grading/notes'], { replaceUrl: true });
    }
    await this.reloadNotes();
  }

  canDeactivate(): boolean {
    const pane = this.notePane();
    if (!pane) return true;
    if (!pane.saveConflict() && !pane.saveError() && !pane.noteDeletedElsewhere()) return true;
    if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
    return window.confirm('A grading note has an unresolved save conflict, error, or deleted-elsewhere draft. Leave without resolving?');
  }
}

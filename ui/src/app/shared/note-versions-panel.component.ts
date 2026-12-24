import { Component, HostListener, computed, effect, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../core/api.service';
import { FocusTrapDirective } from '../core/focus-trap';
import { DiffResult, computeTextDiff } from '../core/text-diff';
import { ToastService } from '../core/toast.service';
import { SafeMarkdownComponent } from './safe-markdown.component';

export interface NoteVersionRecord {
  id: string;
  note_id: string;
  version_no: number;
  name: string;
  description: string;
  title: string;
  body_md: string;
  body_hash: string;
  created_at: string;
  line_count?: number;
  added_lines?: number;
  removed_lines?: number;
}

type DiffViewMode = 'unified' | 'split' | 'preview';

@Component({
  selector: 'lk-note-versions-panel',
  standalone: true,
  imports: [FormsModule, SafeMarkdownComponent, FocusTrapDirective],
  template: `
    <div class="ver-backdrop" (click)="closed.emit()">
      <section class="ver-modal" role="dialog" aria-modal="true" aria-label="Note versions and diff" lkFocusTrap (click)="$event.stopPropagation()">
        <header class="ver-head">
          <div>
            <h2>Saved Versions — {{ noteTitle() || noteSlug() }}</h2>
            <p class="muted head-sub">
              Compare any two saved versions or inspect changes against your current live note.
            </p>
          </div>
          <button type="button" class="ghost sm" (click)="closed.emit()" aria-label="Close versions">✕</button>
        </header>

        <div class="ver-body">
          <aside class="ver-list-pane" aria-label="Version list">
            <div class="ver-list-head">
              <span class="muted">{{ versions().length }} saved {{ versions().length === 1 ? 'version' : 'versions' }}</span>
            </div>

            @if (loading()) {
              <div class="ver-empty muted">Loading versions…</div>
            } @else if (loadError()) {
              <div class="ver-empty">
                <div class="alert">{{ loadError() }}</div>
                <button type="button" class="sm retry-btn" (click)="loadVersions(noteSlug())">Retry</button>
              </div>
            } @else if (versions().length === 0) {
              <div class="ver-empty muted">
                No saved versions yet. Use <strong>Save version</strong> in the note toolbar to capture a named snapshot.
              </div>
            } @else {
              <div class="ver-list">
                @for (v of versions(); track v.id) {
                  <div class="ver-item" [class.active]="fromId() === v.id">
                    @if (editingId() === v.id) {
                      <form class="edit-ver-form" (ngSubmit)="saveEdit(v)">
                        <input
                          type="text"
                          [(ngModel)]="editName"
                          name="editVerName"
                          placeholder="Version name…"
                          required
                        />
                        <textarea
                          [(ngModel)]="editDesc"
                          name="editVerDesc"
                          rows="2"
                          placeholder="Description (optional)…"
                        ></textarea>
                        <div class="row between">
                          <button type="button" class="ghost sm" (click)="cancelEdit()">Cancel</button>
                          <button type="submit" class="primary sm" [disabled]="!editName.trim() || savingEdit()">
                            {{ savingEdit() ? 'Saving…' : 'Save' }}
                          </button>
                        </div>
                      </form>
                    } @else {
                      <button type="button" class="ver-select" (click)="selectVersion(v.id)">
                        <div class="ver-top-row">
                          <span class="ver-no mono">v{{ v.version_no }}</span>
                          <span class="ver-name">{{ v.name }}</span>
                        </div>
                        @if (v.description) {
                          <div class="ver-desc muted">{{ v.description }}</div>
                        }
                        <div class="ver-meta">
                          <span class="muted">{{ formatTimestamp(v.created_at) }}</span>
                          <span class="mono diff-stat">
                            <span class="stat-add">+{{ v.added_lines ?? 0 }}</span>
                            <span class="stat-del">−{{ v.removed_lines ?? 0 }}</span>
                          </span>
                        </div>
                      </button>

                      <div class="ver-item-actions">
                        <button type="button" class="ghost sm" (click)="startEdit(v)">Rename</button>
                        @if (confirmDeleteId() === v.id) {
                          <button type="button" class="ghost sm" (click)="confirmDeleteId.set('')">Cancel</button>
                          <button type="button" class="danger sm" [disabled]="busyId() === v.id" (click)="deleteVersion(v)">Confirm</button>
                        } @else {
                          <button type="button" class="ghost sm danger-text" (click)="confirmDeleteId.set(v.id)">Delete</button>
                        }
                      </div>
                    }
                  </div>
                }
              </div>
            }
          </aside>

          <main class="ver-diff-pane">
            @if (loadError() && versions().length === 0) {
              <div class="diff-empty muted">{{ loadError() }}</div>
            } @else if (versions().length === 0) {
              <div class="diff-empty muted">Save a version first to compare diffs or restore previous states.</div>
            } @else {
              <div class="diff-controls">
                <div class="compare-pickers">
                  <label class="cmp-lbl">
                    <span class="muted">{{ diffMode() === 'preview' ? 'Version' : 'From' }}</span>
                    <select [ngModel]="fromId()" (ngModelChange)="selectVersion($event)" name="fromSel">
                      @for (v of versions(); track v.id) {
                        <option [value]="v.id">v{{ v.version_no }} · {{ v.name }}</option>
                      }
                    </select>
                  </label>
                  @if (diffMode() !== 'preview') {
                    <span class="muted">→</span>
                    <label class="cmp-lbl">
                      <span class="muted">To</span>
                      <select [ngModel]="toId()" (ngModelChange)="toId.set($event)" name="toSel">
                        <option value="current">Current live note</option>
                        @for (v of versions(); track v.id) {
                          <option [value]="v.id">v{{ v.version_no }} · {{ v.name }}</option>
                        }
                      </select>
                    </label>
                  }
                </div>

                <div class="row">
                  <div class="seg" role="group" aria-label="Diff display mode">
                    <button type="button" [class.active]="diffMode() === 'unified'" (click)="diffMode.set('unified')">Unified</button>
                    <button type="button" [class.active]="diffMode() === 'split'" (click)="diffMode.set('split')">Split</button>
                    <button type="button" [class.active]="diffMode() === 'preview'" (click)="diffMode.set('preview')">Preview</button>
                  </div>
                  @if (selectedFromVersion(); as fv) {
                    <button type="button" class="sm" (click)="copyVersionMd(fv)">Copy .md</button>
                    <button type="button" class="primary sm" (click)="openRestore(fv)">Restore v{{ fv.version_no }}</button>
                  }
                </div>
              </div>

              @if (restoreTarget(); as rt) {
                <form class="restore-banner" (ngSubmit)="confirmRestore(rt)">
                  <div class="restore-head">
                    <strong>Restore note to v{{ rt.version_no }} (“{{ rt.name }}”)?</strong>
                    <button type="button" class="ghost sm" (click)="cancelRestore()">Cancel</button>
                  </div>
                  <label class="restore-check">
                    <input
                      type="checkbox"
                      [ngModel]="saveBeforeRestore()"
                      (ngModelChange)="saveBeforeRestore.set($event)"
                      name="saveBefore"
                    />
                    <span>Save current live note as a named version before restoring</span>
                  </label>
                  @if (saveBeforeRestore()) {
                    <div class="restore-save-inputs">
                      <input
                        type="text"
                        [(ngModel)]="restoreSaveName"
                        name="restoreSaveName"
                        placeholder="Version name for current draft (required)…"
                        class="grow"
                        required
                      />
                      <input
                        type="text"
                        [(ngModel)]="restoreSaveDesc"
                        name="restoreSaveDesc"
                        placeholder="Description (optional)…"
                        class="grow"
                      />
                    </div>
                  }
                  <div class="row between">
                    <span class="muted restore-note">Your live note title and body will be replaced with v{{ rt.version_no }}.</span>
                    <button
                      type="submit"
                      class="primary sm"
                      [disabled]="restoring() || (saveBeforeRestore() && !restoreSaveName.trim())"
                    >
                      {{ restoring() ? 'Restoring…' : 'Confirm Restore' }}
                    </button>
                  </div>
                </form>
              }

              <div class="diff-summary-bar">
                @if (diffMode() === 'preview') {
                  @if (selectedFromVersion(); as fv) {
                    <span><strong>v{{ fv.version_no }} · {{ fv.name }}</strong></span>
                    @if (fv.description) {
                      <span class="muted">— {{ fv.description }}</span>
                    }
                  }
                } @else {
                  <span class="mono diff-stat">
                    <span class="stat-add">+{{ diff().added }} added</span>
                    <span class="stat-del">−{{ diff().removed }} removed</span>
                  </span>
                  @if (titleChanged()) {
                    <span class="title-diff-pill">Title changed: “{{ fromSide().title }}” → “{{ toSide().title }}”</span>
                  }
                  @if (diff().added === 0 && diff().removed === 0 && !titleChanged()) {
                    <span class="muted">No differences between selected snapshots.</span>
                  }
                }
              </div>

              <div class="diff-scroll">
                @if (diffMode() === 'preview') {
                  <article class="ver-preview prose">
                    <h1>{{ fromSide().title }}</h1>
                    <lk-safe-markdown [markdown]="fromSide().body" [drawings]="true" />
                  </article>
                } @else if (diffMode() === 'unified') {
                  <div class="diff-table mono">
                    @for (row of diff().unified; track $index) {
                      <div class="diff-row" [attr.data-kind]="row.kind">
                        <span class="ln">{{ row.oldLine ?? '' }}</span>
                        <span class="ln">{{ row.newLine ?? '' }}</span>
                        <span class="sig">{{ row.kind === 'insert' ? '+' : row.kind === 'delete' ? '−' : ' ' }}</span>
                        <span class="code">
                          @if (row.segments) {
                            @for (seg of row.segments; track $index) {
                              <span [class.word-ins]="seg.kind === 'insert'" [class.word-del]="seg.kind === 'delete'">{{ seg.text }}</span>
                            }
                          } @else {
                            {{ row.text }}
                          }
                        </span>
                      </div>
                    }
                  </div>
                } @else {
                  <div class="split-table mono">
                    @for (row of diff().split; track $index) {
                      <div class="split-row">
                        <div class="split-cell" [attr.data-kind]="row.leftKind">
                          <span class="ln">{{ row.leftLine ?? '' }}</span>
                          <span class="code">
                            @if (row.leftSegments) {
                              @for (seg of row.leftSegments; track $index) {
                                <span [class.word-del]="seg.kind === 'delete'">{{ seg.text }}</span>
                              }
                            } @else {
                              {{ row.leftText }}
                            }
                          </span>
                        </div>
                        <div class="split-cell" [attr.data-kind]="row.rightKind">
                          <span class="ln">{{ row.rightLine ?? '' }}</span>
                          <span class="code">
                            @if (row.rightSegments) {
                              @for (seg of row.rightSegments; track $index) {
                                <span [class.word-ins]="seg.kind === 'insert'">{{ seg.text }}</span>
                              }
                            } @else {
                              {{ row.rightText }}
                            }
                          </span>
                        </div>
                      </div>
                    }
                  </div>
                }
              </div>
            }
          </main>
        </div>
      </section>
    </div>
  `,
  styles: [`
    .ver-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(16, 16, 20, 0.56);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.25rem;
      z-index: 92;
    }
    .ver-modal {
      width: min(1160px, 96vw);
      height: min(84vh, 820px);
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      overflow: hidden;
    }
    .ver-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.8rem 1.1rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
    }
    .ver-head h2 { margin: 0; font-size: 1.02rem; }
    .head-sub { margin: 0.15rem 0 0; font-size: 0.8rem; }
    .ver-body {
      flex: 1 1 auto;
      min-height: 0;
      display: grid;
      grid-template-columns: 300px minmax(0, 1fr);
    }
    .ver-list-pane {
      display: flex;
      flex-direction: column;
      min-height: 0;
      border-right: 1px solid var(--border);
      background: var(--bg);
    }
    .ver-list-head {
      padding: 0.5rem 0.75rem;
      border-bottom: 1px solid var(--border);
      font-size: 0.78rem;
    }
    .ver-list {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 0.45rem;
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
    }
    .ver-empty, .diff-empty {
      padding: 1.5rem 1rem;
      text-align: center;
      font-size: 0.85rem;
    }
    .retry-btn { margin-top: 0.55rem; }
    .ver-item {
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      overflow: hidden;
    }
    .ver-item.active { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent-soft); }
    .ver-select {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.22rem;
      width: 100%;
      padding: 0.55rem 0.65rem;
      border: 0;
      background: transparent;
      text-align: left;
      white-space: normal;
      min-height: 0;
    }
    .ver-select:hover { background: var(--hover); }
    .ver-top-row { display: flex; align-items: center; gap: 0.4rem; width: 100%; }
    .ver-no {
      padding: 0.04rem 0.36rem;
      border-radius: 4px;
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 0.72rem;
      font-weight: 650;
    }
    .ver-name { font-weight: 600; font-size: 0.86rem; color: var(--text); word-break: break-word; }
    .ver-desc { font-size: 0.78rem; line-height: 1.35; word-break: break-word; }
    .ver-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      font-size: 0.72rem;
      margin-top: 0.1rem;
    }
    .ver-item-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 0.25rem;
      padding: 0.22rem 0.45rem;
      border-top: 1px solid var(--border);
      background: var(--surface-2);
    }
    .edit-ver-form {
      padding: 0.55rem;
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
    }
    .diff-stat { display: inline-flex; gap: 0.4rem; font-size: 0.75rem; }
    .stat-add { color: var(--ok-fg); font-weight: 600; }
    .stat-del { color: var(--danger-fg); font-weight: 600; }
    .danger-text { color: var(--danger-fg); }
    .danger-text:hover:not(:disabled) { background: var(--danger-bg); }

    .ver-diff-pane {
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      background: var(--surface);
    }
    .diff-controls {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.65rem;
      padding: 0.55rem 0.9rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      flex-wrap: wrap;
    }
    .compare-pickers { display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; }
    .cmp-lbl { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.78rem; }
    .cmp-lbl select { min-height: 28px; font-size: 0.8rem; max-width: 210px; }
    .restore-banner {
      padding: 0.7rem 0.95rem;
      border-bottom: 1px solid var(--border);
      background: var(--warn-bg);
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
      font-size: 0.84rem;
    }
    .restore-head { display: flex; align-items: center; justify-content: space-between; }
    .restore-check { display: inline-flex; align-items: center; gap: 0.4rem; cursor: pointer; font-size: 0.82rem; }
    .restore-save-inputs { display: flex; gap: 0.45rem; flex-wrap: wrap; }
    .restore-note { font-size: 0.78rem; }

    .diff-summary-bar {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      padding: 0.4rem 0.9rem;
      border-bottom: 1px solid var(--border);
      background: var(--bg);
      font-size: 0.8rem;
      flex-wrap: wrap;
    }
    .title-diff-pill {
      padding: 0.08rem 0.48rem;
      border-radius: 999px;
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 0.76rem;
    }
    .diff-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
    }
    .ver-preview {
      max-width: 68ch;
      margin: 0 auto;
      padding: 1.35rem 1.75rem 2.5rem;
    }
    .diff-table { font-size: 0.8rem; line-height: 1.55; }
    .diff-row {
      display: grid;
      grid-template-columns: 44px 44px 20px minmax(0, 1fr);
      border-bottom: 1px solid transparent;
    }
    .diff-row[data-kind='insert'] { background: var(--ok-bg); }
    .diff-row[data-kind='delete'] { background: var(--danger-bg); }
    .ln {
      padding: 0.05rem 0.4rem;
      text-align: right;
      color: var(--muted);
      user-select: none;
      border-right: 1px solid var(--border);
      font-size: 0.74rem;
    }
    .sig {
      text-align: center;
      user-select: none;
      color: var(--muted);
      font-weight: 700;
    }
    .diff-row[data-kind='insert'] .sig { color: var(--ok-fg); }
    .diff-row[data-kind='delete'] .sig { color: var(--danger-fg); }
    .code {
      padding: 0.05rem 0.65rem;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .word-ins { background: rgba(26, 110, 67, 0.24); border-radius: 2px; }
    .word-del { background: rgba(176, 42, 34, 0.24); border-radius: 2px; text-decoration: line-through; }

    .split-table { font-size: 0.79rem; line-height: 1.52; }
    .split-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      border-bottom: 1px solid var(--border);
    }
    .split-cell {
      display: grid;
      grid-template-columns: 42px minmax(0, 1fr);
      min-width: 0;
    }
    .split-cell:first-child { border-right: 1px solid var(--border); }
    .split-cell[data-kind='delete'] { background: var(--danger-bg); }
    .split-cell[data-kind='insert'] { background: var(--ok-bg); }
    .split-cell[data-kind='empty'] { background: var(--surface-2); }
  `],
})
export class NoteVersionsPanelComponent {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);

  readonly noteSlug = input.required<string>();
  readonly noteTitle = input<string>('');
  readonly currentBody = input<string>('');

  readonly closed = output<void>();
  readonly versionsChanged = output<number>();
  readonly restored = output<Record<string, unknown>>();

  readonly loading = signal(false);
  readonly loadError = signal('');
  readonly versions = signal<NoteVersionRecord[]>([]);
  readonly fromId = signal<string>('');
  readonly toId = signal<string>('current');
  readonly diffMode = signal<DiffViewMode>('unified');

  readonly editingId = signal('');
  editName = '';
  editDesc = '';
  readonly savingEdit = signal(false);
  readonly confirmDeleteId = signal('');
  readonly busyId = signal('');

  readonly restoreTarget = signal<NoteVersionRecord | null>(null);
  readonly saveBeforeRestore = signal(false);
  restoreSaveName = '';
  restoreSaveDesc = '';
  readonly restoring = signal(false);
  private loadSeq = 0;

  readonly selectedFromVersion = computed<NoteVersionRecord | null>(() => {
    const id = this.fromId();
    return this.versions().find((v) => v.id === id) ?? null;
  });

  readonly fromSide = computed<{ title: string; body: string }>(() => {
    const v = this.selectedFromVersion();
    return v ? { title: v.title, body: v.body_md } : { title: this.noteTitle(), body: this.currentBody() };
  });

  readonly toSide = computed<{ title: string; body: string }>(() => {
    const tid = this.toId();
    if (tid === 'current') {
      return { title: this.noteTitle(), body: this.currentBody() };
    }
    const v = this.versions().find((x) => x.id === tid);
    return v ? { title: v.title, body: v.body_md } : { title: this.noteTitle(), body: this.currentBody() };
  });

  readonly titleChanged = computed(() => this.fromSide().title !== this.toSide().title);

  readonly diff = computed<DiffResult>(() => computeTextDiff(this.fromSide().body, this.toSide().body));

  constructor() {
    effect(() => {
      const slug = this.noteSlug();
      if (slug) void this.loadVersions(slug);
    });
  }

  @HostListener('document:keydown.escape')
  onEsc(): void {
    if (document.querySelector('.mmd-fullscreen, .cite-backdrop')) return;
    if (this.restoreTarget()) {
      this.cancelRestore();
    } else if (this.editingId()) {
      this.cancelEdit();
    } else {
      this.closed.emit();
    }
  }

  async loadVersions(slug: string): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading.set(true);
    this.loadError.set('');
    try {
      const res = await this.api.client.GET('/api/notes/{ref}/versions', {
        params: { path: { ref: slug } },
      });
      if (seq !== this.loadSeq) return;
      if (res.error) {
        this.loadError.set(String((res.error as Record<string, unknown>)['error'] ?? 'Could not load saved versions.'));
        return;
      }
      const list = (res.data as unknown as NoteVersionRecord[] | undefined) ?? [];
      this.versions.set(list);
      this.versionsChanged.emit(list.length);
      if (list.length > 0 && !list.some((v) => v.id === this.fromId())) {
        this.fromId.set(list[0].id);
      }
      if (this.toId() !== 'current' && !list.some((v) => v.id === this.toId())) {
        this.toId.set('current');
      }
    } catch {
      if (seq === this.loadSeq) {
        this.loadError.set('Could not load saved versions. Please try again.');
      }
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
    }
  }

  selectVersion(id: string): void {
    this.fromId.set(id);
    this.confirmDeleteId.set('');
    this.cancelRestore();
  }

  startEdit(v: NoteVersionRecord): void {
    this.editingId.set(v.id);
    this.editName = v.name;
    this.editDesc = v.description;
  }

  cancelEdit(): void {
    this.editingId.set('');
    this.editName = '';
    this.editDesc = '';
  }

  async saveEdit(v: NoteVersionRecord): Promise<void> {
    const name = this.editName.trim();
    if (!name || this.savingEdit()) return;
    this.savingEdit.set(true);
    try {
      const res = await this.api.client.PATCH('/api/notes/{ref}/versions/{version_id}', {
        params: { path: { ref: this.noteSlug(), version_id: v.id } },
        body: { name, description: this.editDesc.trim() },
      });
      if (res.error) {
        this.toast.show(String((res.error as Record<string, unknown>)['error'] ?? 'Could not update version'), 'error');
        return;
      }
      this.cancelEdit();
      this.toast.show('Version updated', 'success');
      await this.loadVersions(this.noteSlug());
    } catch {
      this.toast.show('Could not update version', 'error');
    } finally {
      this.savingEdit.set(false);
    }
  }

  async deleteVersion(v: NoteVersionRecord): Promise<void> {
    if (this.busyId()) return;
    this.busyId.set(v.id);
    try {
      const res = await this.api.client.DELETE('/api/notes/{ref}/versions/{version_id}', {
        params: { path: { ref: this.noteSlug(), version_id: v.id } },
      });
      if (res.error) {
        this.toast.show(String((res.error as Record<string, unknown>)['error'] ?? 'Could not delete version'), 'error');
        return;
      }
      this.confirmDeleteId.set('');
      if (this.restoreTarget()?.id === v.id) {
        this.cancelRestore();
      }
      this.toast.show(`Deleted v${v.version_no}`, 'info');
      await this.loadVersions(this.noteSlug());
    } catch {
      this.toast.show('Could not delete version', 'error');
    } finally {
      this.busyId.set('');
    }
  }

  openRestore(v: NoteVersionRecord): void {
    this.restoreTarget.set(v);
    this.saveBeforeRestore.set(true);
    this.restoreSaveName = `Before restoring v${v.version_no}`;
    this.restoreSaveDesc = '';
  }

  cancelRestore(): void {
    this.restoreTarget.set(null);
    this.saveBeforeRestore.set(false);
    this.restoreSaveName = '';
    this.restoreSaveDesc = '';
  }

  async confirmRestore(v: NoteVersionRecord): Promise<void> {
    if (this.restoring()) return;
    if (this.saveBeforeRestore() && !this.restoreSaveName.trim()) return;
    this.restoring.set(true);
    try {
      const res = await this.api.client.POST('/api/notes/{ref}/versions/{version_id}/restore', {
        params: { path: { ref: this.noteSlug(), version_id: v.id } },
        body: this.saveBeforeRestore()
          ? {
              save_current_name: this.restoreSaveName.trim(),
              save_current_description: this.restoreSaveDesc.trim(),
            }
          : {},
      });
      if (res.error || !res.data) {
        this.toast.show(String((res.error as Record<string, unknown> | undefined)?.['error'] ?? 'Restore failed'), 'error');
        return;
      }
      this.cancelRestore();
      this.toast.show(`Restored to v${v.version_no} (“${v.name}”)`, 'success');
      await this.loadVersions(this.noteSlug());
      this.restored.emit(res.data as Record<string, unknown>);
      this.closed.emit();
    } catch {
      this.toast.show('Restore failed', 'error');
    } finally {
      this.restoring.set(false);
    }
  }

  async copyVersionMd(v: NoteVersionRecord): Promise<void> {
    try {
      await navigator.clipboard.writeText(v.body_md);
      this.toast.show(`Copied v${v.version_no} Markdown`, 'success');
    } catch {
      this.toast.show('Clipboard copy failed', 'error');
    }
  }

  formatTimestamp(iso: string): string {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
    return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
}

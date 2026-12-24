import {
  Component,
  ElementRef,
  OnDestroy,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../core/api.service';
import { formatPageRef } from '../core/page-labels';
import { ToastService } from '../core/toast.service';
import { extractError } from '../core/ui-utils';
import { OwnerBadgeComponent } from './owner-badge.component';
import { HlColor, SourceJumpTarget } from './source-viewer.component';

const HL_COLORS: HlColor[] = ['yellow', 'green', 'red', 'blue'];

export function parseAnnotationSectionLines(ann: Record<string, unknown>): number[] | null {
  const sec = String(ann['section'] ?? '').trim();
  const m = sec.match(/^l\.\s*(\d+)(?:\s*[-–—]\s*(\d+))?$/i);
  if (m) {
    const lo = Number(m[1]);
    const hi = m[2] ? Number(m[2]) : lo;
    return [lo, hi];
  }
  const direct = Number(ann['line'] ?? 0);
  if (Number.isFinite(direct) && direct >= 1) {
    const n = Math.floor(direct);
    return [n, n];
  }
  return null;
}

export function annotationLocationLabel(
  ann: Record<string, unknown>,
  source: Record<string, unknown> | null,
): string {
  const pg = Number(ann['page'] ?? 0);
  const lines = parseAnnotationSectionLines(ann);
  if (pg >= 1) return formatPageRef(source, pg);
  if (lines) return lines[1] > lines[0] ? `l. ${lines[0]}–${lines[1]}` : `l. ${lines[0]}`;
  return '';
}

export function buildAnnotationJumpTarget(ann: Record<string, unknown>, seq: number): SourceJumpTarget | null {
  const pg = Number(ann['page'] ?? 0);
  const rects = Array.isArray(ann['rects'])
    ? (ann['rects'] as number[][]).filter((r) => Array.isArray(r) && r.length >= 4)
    : [];
  const lines = parseAnnotationSectionLines(ann);
  const annId = String(ann['id'] ?? '');
  const quote = String(ann['text'] ?? '');
  if (pg >= 1) {
    return {
      page: Math.floor(pg),
      line: lines ? lines[0] : null,
      rects: rects.length > 0 ? rects : undefined,
      quote,
      annotationId: annId,
      seq,
    };
  }
  if (lines) {
    return {
      line: lines[0],
      quote,
      annotationId: annId,
      seq,
    };
  }
  if (quote) {
    return {
      quote,
      annotationId: annId,
      seq,
    };
  }
  return null;
}

export function hasAnnotationComment(ann: Record<string, unknown>): boolean {
  return String(ann['note'] ?? '').trim().length > 0;
}

export function sortAnnotationsByLocation(list: ReadonlyArray<Record<string, unknown>>): Record<string, unknown>[] {
  const orderKey = (a: Record<string, unknown>): [number, number, string] => {
    const pg = Number(a['page'] ?? 0);
    if (pg >= 1) {
      const rects = Array.isArray(a['rects']) ? (a['rects'] as number[][]) : [];
      const y = rects.length > 0 && Array.isArray(rects[0]) && rects[0].length >= 2 ? Number(rects[0][1]) : 0;
      return [pg, Number.isFinite(y) ? y : 0, String(a['created_at'] ?? '')];
    }
    const lines = parseAnnotationSectionLines(a);
    if (lines) return [lines[0], lines[1], String(a['created_at'] ?? '')];
    return [Number.MAX_SAFE_INTEGER, 0, String(a['created_at'] ?? '')];
  };
  return [...list].sort((a, b) => {
    const ka = orderKey(a);
    const kb = orderKey(b);
    if (ka[0] !== kb[0]) return ka[0] - kb[0];
    if (ka[1] !== kb[1]) return ka[1] - kb[1];
    return ka[2].localeCompare(kb[2]);
  });
}

export function filterAnnotationsOverview(
  list: ReadonlyArray<Record<string, unknown>>,
  opts: {
    color: 'all' | HlColor;
    commentsOnly: boolean;
    query: string;
    source: Record<string, unknown> | null;
  },
): Record<string, unknown>[] {
  const q = opts.query.trim().toLowerCase();
  const filtered = list.filter((a) => {
    if (opts.color !== 'all' && String(a['color'] || 'yellow') !== opts.color) return false;
    if (opts.commentsOnly && !hasAnnotationComment(a)) return false;
    if (q) {
      const hay = [
        String(a['note'] ?? ''),
        String(a['text'] ?? ''),
        annotationLocationLabel(a, opts.source),
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return sortAnnotationsByLocation(filtered);
}

@Component({
  selector: 'lk-annotations-overview',
  standalone: true,
  imports: [FormsModule, OwnerBadgeComponent],
  template: `
    <div class="ann-overview">
      @if (docLabel()) {
        <div class="ann-doc-scope muted">
          Showing highlights for: <strong>{{ docLabel() }}</strong>
        </div>
      }

      @if (annotations().length > 0) {
        <div class="ann-summary-bar row between">
          <span class="muted ann-stats">
            {{ annotations().length }} {{ annotations().length === 1 ? 'highlight' : 'highlights' }}
            · <strong>{{ commentedCount() }}</strong> {{ commentedCount() === 1 ? 'comment' : 'comments' }}
          </span>
          <button
            type="button"
            class="pill"
            [class.active]="commentsOnly()"
            [attr.aria-pressed]="commentsOnly()"
            (click)="commentsOnly.set(!commentsOnly())"
            title="Show only highlights that have a comment"
          >
            Comments only ({{ commentedCount() }})
          </button>
        </div>

        <div class="row hl-filter-bar" role="group" aria-label="Filter highlights by color">
          <button
            type="button"
            class="pill"
            [class.active]="colorFilter() === 'all'"
            [attr.aria-pressed]="colorFilter() === 'all'"
            (click)="colorFilter.set('all')"
          >
            All
          </button>
          @for (c of hlColors; track c) {
            <button
              type="button"
              class="pill"
              [class.active]="colorFilter() === c"
              [attr.aria-pressed]="colorFilter() === c"
              (click)="colorFilter.set(c)"
            >
              <span [class]="'mini-dot dot-' + c" aria-hidden="true"></span> {{ capitalize(c) }}
            </button>
          }
        </div>

        <input
          type="search"
          class="ann-search-in"
          [ngModel]="query()"
          (ngModelChange)="query.set($event)"
          name="annOverviewSearch"
          placeholder="Filter comments &amp; highlighted passages…"
          aria-label="Filter annotation comments and highlights"
        />
      }

      @if (filtered().length === 0) {
        <div class="empty ann-empty">
          @if (annotations().length === 0) {
            Drag across text on the PDF or transcript to create highlights and annotation comments.
          } @else if (commentsOnly() && commentedCount() === 0) {
            <span>No annotation comments yet. Click any highlight to add a comment, or turn off <strong>Comments only</strong>.</span>
            <button type="button" class="sm" (click)="resetFilters()">Show all highlights</button>
          } @else {
            <span>No highlights or comments match the current filter.</span>
            <button type="button" class="sm" (click)="resetFilters()">Reset filters</button>
          }
        </div>
      } @else {
        <div class="ann-list">
          @for (a of filtered(); track String(a['id'])) {
            @let annId = String(a['id']);
            @let curColor = String(a['color'] || 'yellow');
            <article [class]="'ann-card ann-border-' + curColor">
              <div class="row between ann-top">
                <div class="row">
                  <button
                    type="button"
                    class="link-btn mono page-jump"
                    (click)="jump.emit(a)"
                    title="Jump to this highlight in the document"
                  >
                    {{ locLabel(a) || 'text' }}
                  </button>
                  @if (a['owner'] === 'agent') {
                    <lk-owner-badge
                      owner="agent"
                      [originActor]="a['origin_actor'] ? String(a['origin_actor']) : 'agent'"
                      [originModel]="a['origin_model'] ? String(a['origin_model']) : null"
                    />
                  }
                </div>
                <div class="row hl-dots" role="group" aria-label="Highlight color">
                  @for (c of hlColors; track c) {
                    <button
                      type="button"
                      [class]="'hl-dot dot-' + c + (curColor === c ? ' armed' : '')"
                      [attr.aria-label]="'Recolor ' + c"
                      [attr.aria-pressed]="curColor === c"
                      [title]="'Recolor ' + c"
                      [disabled]="recoloringAnnId() === annId"
                      (click)="recolorAnnotation(a, c)"
                    ></button>
                  }
                </div>
              </div>

              @if (editingAnnId() === annId) {
                <form class="ann-edit-form" (ngSubmit)="saveAnnotationNote(annId)" (keydown.escape)="onFormEscape($event, annId)">
                  <textarea
                    #editTextarea
                    [(ngModel)]="editingAnnNote"
                    name="annNote"
                    rows="3"
                    class="ann-note-ta"
                    placeholder="Comment on this passage…"
                    aria-label="Highlight note"
                    [disabled]="savingNote()"
                    (keydown)="onEditKeydown($event, annId)"
                  ></textarea>
                  <div class="row between">
                    <span class="muted ann-edit-hint">{{ saveShortcutHint }} · Esc</span>
                    <div class="row">
                      <button type="button" class="ghost sm" [disabled]="savingNote()" (click)="cancelEditAnnNote(annId)">Cancel</button>
                      <button type="submit" class="primary sm" [disabled]="savingNote()">
                        {{ savingNote() ? 'Saving…' : 'Save' }}
                      </button>
                    </div>
                  </div>
                </form>
                <button
                  type="button"
                  class="ann-quote-btn prose"
                  (click)="jump.emit(a)"
                  title="Jump to this passage in the document"
                >
                  “{{ a['text'] }}”
                </button>
              } @else if (hasComment(a)) {
                <button
                  type="button"
                  class="ann-comment-box"
                  [attr.data-ann-trigger]="annId"
                  (click)="startEditAnnNote(a)"
                  title="Click to edit annotation comment"
                >
                  <span class="ann-comment-lbl">Comment</span>
                  <span class="ann-comment-body">{{ a['note'] }}</span>
                </button>
                <button
                  type="button"
                  class="ann-quote-btn prose"
                  (click)="jump.emit(a)"
                  title="Jump to this passage in the document"
                >
                  “{{ a['text'] }}”
                </button>
              } @else {
                <button
                  type="button"
                  class="ann-quote-btn prose"
                  (click)="jump.emit(a)"
                  title="Jump to this passage in the document"
                >
                  “{{ a['text'] }}”
                </button>
                <div class="ann-note-row">
                  <button
                    type="button"
                    class="link-btn muted note-trigger"
                    [attr.data-ann-trigger]="annId"
                    (click)="startEditAnnNote(a)"
                  >
                    + Add comment…
                  </button>
                </div>
              }

              <div class="row ann-actions">
                @if (a['owner'] === 'agent') {
                  <button
                    type="button"
                    class="ghost sm"
                    [disabled]="approvingAnnId() !== ''"
                    (click)="approveAnnotation(annId)"
                    title="Promote this AI highlight to human-owned"
                  >
                    {{ approvingAnnId() === annId ? 'Approving…' : 'Approve ✓' }}
                  </button>
                }
                <button type="button" class="ghost sm" (click)="promote.emit(a)">
                  {{ mode() === 'grading' ? '+ Review note' : '+ Create Claim' }}
                </button>
                @if (confirmDeleteAnnId() === annId) {
                  <button
                    type="button"
                    class="danger sm"
                    [disabled]="deletingAnnId() === annId"
                    (click)="deleteAnnotation(annId)"
                  >
                    {{ deletingAnnId() === annId ? 'Deleting…' : 'Delete with note?' }}
                  </button>
                  <button
                    type="button"
                    class="ghost sm"
                    [disabled]="deletingAnnId() === annId"
                    (click)="confirmDeleteAnnId.set('')"
                  >
                    Cancel
                  </button>
                } @else {
                  <button
                    type="button"
                    class="ghost sm danger-text"
                    [disabled]="deletingAnnId() === annId"
                    (click)="requestDeleteAnnotation(a)"
                  >
                    {{ deletingAnnId() === annId ? 'Deleting…' : 'Delete' }}
                  </button>
                }
              </div>
            </article>
          }
        </div>
      }
    </div>
  `,
  styles: [`
    .ann-overview { display: flex; flex-direction: column; gap: 0.55rem; }
    .ann-doc-scope { font-size: 0.76rem; }
    .ann-doc-scope strong { color: var(--text); }
    .ann-summary-bar { gap: 0.4rem; }
    .ann-stats { font-size: 0.78rem; }
    .ann-stats strong { color: var(--text); }
    .hl-filter-bar { gap: 0.28rem; }
    .mini-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .ann-search-in { width: 100%; min-height: 30px; font-size: 0.82rem; }
    .ann-empty { display: flex; flex-direction: column; align-items: center; gap: 0.55rem; }
    .ann-list { display: flex; flex-direction: column; gap: 0.6rem; }
    .ann-card {
      padding: 0.65rem 0.75rem;
      border: 1px solid var(--border);
      border-left-width: 3px;
      border-radius: var(--radius-sm);
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 0.42rem;
    }
    .ann-border-yellow { border-left-color: #d9ae00; }
    .ann-border-green { border-left-color: #2eb860; }
    .ann-border-red { border-left-color: #dd4a4a; }
    .ann-border-blue { border-left-color: #3d7fe0; }
    .ann-top { gap: 0.4rem; }
    .page-jump { color: var(--accent); font-size: 0.78rem; font-weight: 600; }
    .hl-dots { gap: 0.22rem; }
    .hl-dot {
      width: 20px;
      height: 20px;
      min-height: 20px;
      padding: 0;
      border-radius: 50%;
      border: 1.5px solid var(--border-strong);
      cursor: pointer;
      transition: transform 100ms ease, border-color 100ms ease;
    }
    .hl-dot:hover:not(:disabled) { transform: scale(1.1); border-color: var(--text); }
    .hl-dot.armed { border-color: var(--text); box-shadow: 0 0 0 1.5px var(--surface), 0 0 0 3px var(--accent); }
    .dot-yellow, .hl-dot.dot-yellow:hover:not(:disabled) { background: #e8c42a; }
    .dot-green, .hl-dot.dot-green:hover:not(:disabled) { background: #36b968; }
    .dot-red, .hl-dot.dot-red:hover:not(:disabled) { background: #e25852; }
    .dot-blue, .hl-dot.dot-blue:hover:not(:disabled) { background: #4987e4; }
    .ann-comment-box {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.14rem;
      width: 100%;
      min-height: 0;
      padding: 0.42rem 0.58rem;
      border: 1px solid var(--border);
      border-left: 2.5px solid var(--accent);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      color: var(--text);
      text-align: left;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      font-weight: 400;
      line-height: 1.44;
    }
    .ann-comment-box:hover:not(:disabled) {
      background: var(--hover);
      border-color: var(--border-strong);
      border-left-color: var(--accent);
    }
    .ann-comment-lbl {
      font-size: 0.72rem;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--accent);
    }
    .ann-comment-body {
      font-size: 0.84rem;
      color: var(--text);
    }
    .ann-quote-btn {
      display: block;
      width: 100%;
      min-height: 0;
      margin: 0;
      padding: 0.12rem 0.2rem;
      border: 0;
      border-radius: 3px;
      background: transparent;
      text-align: left;
      white-space: normal;
      font-size: 0.84rem;
      font-weight: 400;
      line-height: 1.46;
      color: var(--muted);
      overflow-wrap: anywhere;
    }
    .ann-quote-btn:hover:not(:disabled) {
      background: var(--surface-2);
      border-color: transparent;
      color: var(--text);
    }
    .ann-note-row { display: flex; }
    .note-trigger { font-size: 0.8rem; font-weight: 450; }
    .ann-edit-form { display: flex; flex-direction: column; gap: 0.4rem; }
    .ann-note-ta { width: 100%; font-size: 0.84rem; line-height: 1.45; }
    .ann-edit-hint { font-size: 0.72rem; }
    .ann-actions { gap: 0.3rem; }
    .danger-text { color: var(--danger-fg); }
  `],
})
export class AnnotationsOverviewComponent implements OnDestroy {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly hostEl = inject(ElementRef<HTMLElement>);

  readonly editTextarea = viewChild<ElementRef<HTMLTextAreaElement>>('editTextarea');

  readonly String = String;
  readonly hlColors = HL_COLORS;
  readonly saveShortcutHint =
    typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '')
      ? '⌘↵ save'
      : 'Ctrl+↵ save';

  readonly annotations = input<Record<string, unknown>[]>([]);
  readonly source = input<Record<string, unknown> | null>(null);
  readonly mode = input<'paper' | 'grading'>('paper');
  readonly docLabel = input<string>('');

  readonly jump = output<Record<string, unknown>>();
  readonly promote = output<Record<string, unknown>>();
  readonly changed = output<void>();

  readonly colorFilter = signal<'all' | HlColor>('all');
  readonly commentsOnly = signal(false);
  readonly query = signal('');
  readonly editingAnnId = signal('');
  readonly savingNote = signal(false);
  readonly approvingAnnId = signal('');
  readonly recoloringAnnId = signal('');
  readonly deletingAnnId = signal('');
  readonly confirmDeleteAnnId = signal('');
  editingAnnNote = '';
  private editingOrigNote = '';
  private pendingFocusEditId = '';
  private readonly pendingRestoreTriggerId = signal('');
  private lastSourceId = '';

  readonly commentedCount = computed(() =>
    this.annotations().reduce((n, a) => n + (hasAnnotationComment(a) ? 1 : 0), 0),
  );

  readonly filtered = computed(() =>
    filterAnnotationsOverview(this.annotations(), {
      color: this.colorFilter(),
      commentsOnly: this.commentsOnly(),
      query: this.query(),
      source: this.source(),
    }),
  );

  constructor() {
    effect(() => {
      const sid = String(this.source()?.['id'] ?? '');
      if (sid !== this.lastSourceId) {
        this.lastSourceId = sid;
        untracked(() => {
          this.editingAnnId.set('');
          this.editingAnnNote = '';
          this.editingOrigNote = '';
          this.confirmDeleteAnnId.set('');
          this.colorFilter.set('all');
          this.commentsOnly.set(false);
          this.query.set('');
        });
      }
    });

    effect(() => {
      const ids = new Set(this.annotations().map((a) => String(a['id'] ?? '')));
      untracked(() => {
        const curEdit = this.editingAnnId();
        if (curEdit && !ids.has(curEdit)) {
          this.editingAnnId.set('');
          this.editingAnnNote = '';
          this.editingOrigNote = '';
        }
        const curDel = this.confirmDeleteAnnId();
        if (curDel && !ids.has(curDel)) {
          this.confirmDeleteAnnId.set('');
        }
      });
    });

    afterRenderEffect(() => {
      const edId = this.editingAnnId();
      const ta = this.editTextarea()?.nativeElement;
      if (edId && edId === this.pendingFocusEditId && ta) {
        this.pendingFocusEditId = '';
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
      const restoreId = this.pendingRestoreTriggerId();
      if (restoreId && !edId) {
        untracked(() => this.pendingRestoreTriggerId.set(''));
        const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(restoreId) : restoreId;
        const btn = (this.hostEl.nativeElement as HTMLElement).querySelector(`[data-ann-trigger="${esc}"]`) as HTMLElement | null;
        btn?.focus();
      }
    });
  }

  capitalize(s: string): string {
    return s ? s[0].toUpperCase() + s.slice(1) : '';
  }

  hasComment(a: Record<string, unknown>): boolean {
    return hasAnnotationComment(a);
  }

  locLabel(a: Record<string, unknown>): string {
    return annotationLocationLabel(a, this.source());
  }

  resetFilters(): void {
    this.colorFilter.set('all');
    this.commentsOnly.set(false);
    this.query.set('');
  }

  startEditAnnNote(a: Record<string, unknown>): void {
    if (this.savingNote()) return;
    const prevId = this.editingAnnId();
    const id = String(a['id']);
    if (prevId && prevId !== id && this.editingAnnNote.trim() !== this.editingOrigNote.trim()) {
      void this.flushPendingNote(prevId, this.editingAnnNote.trim());
    }
    this.confirmDeleteAnnId.set('');
    const initial = String(a['note'] ?? '');
    this.editingAnnNote = initial;
    this.editingOrigNote = initial;
    this.pendingFocusEditId = id;
    this.editingAnnId.set(id);
  }

  ngOnDestroy(): void {
    const prevId = this.editingAnnId();
    if (prevId && !this.savingNote() && this.editingAnnNote.trim() !== this.editingOrigNote.trim()) {
      void this.flushPendingNote(prevId, this.editingAnnNote.trim());
    }
  }

  private async flushPendingNote(annId: string, note: string): Promise<void> {
    try {
      const res = await this.api.client.PATCH('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
        body: { note },
      });
      if (!res.error) this.changed.emit();
    } catch {
      // Best-effort flush on switch/destroy
    }
  }

  cancelEditAnnNote(annId: string): void {
    if (this.savingNote()) return;
    this.editingAnnId.set('');
    this.editingAnnNote = '';
    this.editingOrigNote = '';
    this.restoreTriggerFocus(annId);
  }

  onFormEscape(ev: Event, annId: string): void {
    ev.preventDefault();
    ev.stopPropagation();
    this.cancelEditAnnNote(annId);
  }

  onEditKeydown(ev: KeyboardEvent, annId: string): void {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      this.cancelEditAnnNote(annId);
      return;
    }
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.saveAnnotationNote(annId);
    }
  }

  private restoreTriggerFocus(annId: string): void {
    this.pendingRestoreTriggerId.set(annId);
  }

  async saveAnnotationNote(annId: string): Promise<void> {
    if (this.savingNote()) return;
    const srcId = String(this.source()?.['id'] ?? '');
    this.savingNote.set(true);
    try {
      const res = await this.api.client.PATCH('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
        body: { note: this.editingAnnNote.trim() },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not save comment'), 'error');
        return;
      }
      if (String(this.source()?.['id'] ?? '') === srcId && this.editingAnnId() === annId) {
        this.editingAnnId.set('');
        this.editingAnnNote = '';
        this.editingOrigNote = '';
        this.restoreTriggerFocus(annId);
      }
      this.changed.emit();
      this.toast.show('Comment saved', 'success');
    } catch {
      this.toast.show('Could not save comment', 'error');
    } finally {
      this.savingNote.set(false);
    }
  }

  async approveAnnotation(annId: string): Promise<void> {
    if (!annId || this.approvingAnnId()) return;
    this.approvingAnnId.set(annId);
    try {
      const res = await this.api.client.POST('/api/annotations/{ann_id}/approve', {
        params: { path: { ann_id: annId } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not approve highlight'), 'error');
        return;
      }
      this.changed.emit();
      this.toast.show('Highlight promoted to yours ✓', 'success');
    } catch {
      this.toast.show('Could not approve highlight', 'error');
    } finally {
      if (this.approvingAnnId() === annId) this.approvingAnnId.set('');
    }
  }

  async recolorAnnotation(a: Record<string, unknown>, color: HlColor): Promise<void> {
    if (String(a['color'] || 'yellow') === color) return;
    const annId = String(a['id']);
    if (this.recoloringAnnId() === annId) return;
    this.recoloringAnnId.set(annId);
    try {
      const res = await this.api.client.PATCH('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
        body: { color },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not update highlight color'), 'error');
        return;
      }
      this.changed.emit();
    } catch {
      this.toast.show('Could not update highlight color', 'error');
    } finally {
      if (this.recoloringAnnId() === annId) this.recoloringAnnId.set('');
    }
  }

  requestDeleteAnnotation(a: Record<string, unknown>): void {
    const id = String(a['id']);
    if (this.deletingAnnId()) return;
    const hasUnsavedDraft = this.editingAnnId() === id && this.editingAnnNote.trim().length > 0;
    if (hasAnnotationComment(a) || hasUnsavedDraft) {
      this.confirmDeleteAnnId.set(id);
    } else {
      void this.deleteAnnotation(id);
    }
  }

  async deleteAnnotation(annId: string): Promise<void> {
    if (!annId || this.deletingAnnId()) return;
    const srcId = String(this.source()?.['id'] ?? '');
    this.deletingAnnId.set(annId);
    try {
      const res = await this.api.client.DELETE('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not delete highlight'), 'error');
        return;
      }
      if (String(this.source()?.['id'] ?? '') === srcId) {
        if (this.confirmDeleteAnnId() === annId) this.confirmDeleteAnnId.set('');
        if (this.editingAnnId() === annId) {
          this.editingAnnId.set('');
          this.editingAnnNote = '';
        }
      }
      this.changed.emit();
      this.toast.show('Highlight removed', 'info');
    } catch {
      this.toast.show('Could not delete highlight', 'error');
    } finally {
      if (this.deletingAnnId() === annId) this.deletingAnnId.set('');
    }
  }
}

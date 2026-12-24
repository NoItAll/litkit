import { Component, ElementRef, OnDestroy, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { ToastService } from '../../core/toast.service';
import { extractError } from '../../core/ui-utils';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';

export type HighlightColor = 'all' | 'yellow' | 'green' | 'red' | 'blue';

interface AnnotationGroup {
  sourceId: string;
  slug: string;
  title: string;
  items: Record<string, unknown>[];
}

const VALID_COLORS: ReadonlyArray<'yellow' | 'green' | 'red' | 'blue'> = ['yellow', 'green', 'red', 'blue'];

@Component({
  selector: 'lk-highlights-pane',
  standalone: true,
  imports: [FormsModule, RouterLink, OwnerBadgeComponent],
  template: `
    <div class="highlights-canvas">
      <header class="highlights-head">
        <div>
          <h1>Highlights</h1>
          <p class="muted">All PDF and text annotations across your library.</p>
        </div>
      </header>

      @if (groupedAnnotations().length === 0) {
        <div class="empty">
          {{ annotations().length === 0 ? 'No highlights yet. Highlight passages while reading sources to collect them here.' : 'No highlights match the current filter.' }}
        </div>
      } @else {
        @for (grp of groupedAnnotations(); track grp.sourceId) {
          <section class="hl-group">
            <div class="hl-group-head">
              <div class="row">
                <h2 class="hl-paper-title">{{ grp.title }}</h2>
                <span class="chip">{{ grp.items.length }}</span>
              </div>
              <a class="open-paper-link" [routerLink]="['/sources', grp.slug]">Open source →</a>
            </div>

            <div class="hl-list">
              @for (ann of grp.items; track ann['id']) {
                <article class="hl-card" [attr.data-color]="annColor(ann)">
                  <div class="hl-quote-head">
                    <div class="hl-quote prose">“{{ ann['text'] }}”</div>
                    @if (ann['owner'] === 'agent') {
                      <lk-owner-badge
                        owner="agent"
                        [originActor]="ann['origin_actor'] ? String(ann['origin_actor']) : 'agent'"
                        [originModel]="ann['origin_model'] ? String(ann['origin_model']) : null"
                      />
                    }
                  </div>

                  @if (editingAnnId() === String(ann['id'])) {
                    <form class="hl-note-form" (ngSubmit)="saveAnnotationNote(String(ann['id']))">
                      <textarea
                        [(ngModel)]="editingAnnNote"
                        name="editAnnNote"
                        rows="2"
                        placeholder="Write a personal note on this highlight…"
                      ></textarea>
                      <div class="row between">
                        <button type="button" class="ghost sm" (click)="cancelEditAnnotation()">Cancel</button>
                        <button type="submit" class="primary sm" [disabled]="savingAnnId() === String(ann['id'])">
                          {{ savingAnnId() === String(ann['id']) ? 'Saving…' : 'Save note' }}
                        </button>
                      </div>
                    </form>
                  } @else {
                    <button
                      type="button"
                      class="hl-note-trigger"
                      (click)="startEditAnnotation(ann)"
                      title="Click to edit note"
                    >
                      @if (String(ann['note'] || '').trim()) {
                        <span class="hl-note-text">{{ ann['note'] }}</span>
                      } @else {
                        <span class="muted">+ Add note…</span>
                      }
                    </button>
                  }

                  <div class="hl-foot">
                    <div class="row">
                      <div class="recolor-dots" role="group" aria-label="Highlight color">
                        @for (c of colorOptions; track c) {
                          <button
                            type="button"
                            class="recolor-dot"
                            [attr.data-color]="c"
                            [class.active]="annColor(ann) === c"
                            [title]="'Change color to ' + c"
                            [attr.aria-label]="'Color ' + c"
                            (click)="recolorAnnotation(String(ann['id']), c)"
                          ></button>
                        }
                      </div>

                      <a
                        class="hl-page-link"
                        [routerLink]="['/sources', grp.slug]"
                        [queryParams]="ann['page'] ? { page: ann['page'] } : null"
                      >
                        {{ ann['page'] ? 'Open p. ' + ann['page'] + ' →' : 'Open source →' }}
                      </a>
                    </div>

                    <div class="row">
                      @if (ann['owner'] === 'agent') {
                        <button
                          type="button"
                          class="ghost sm"
                          [disabled]="approvingAnnId() === String(ann['id'])"
                          (click)="approveAnnotation(String(ann['id']))"
                          title="Promote this AI highlight to human-owned"
                        >
                          {{ approvingAnnId() === String(ann['id']) ? 'Approving…' : 'Approve ✓' }}
                        </button>
                      }
                      <button
                        type="button"
                        class="ghost sm"
                        (click)="startClaimFromAnnotation(ann)"
                      >
                        + Create Claim
                      </button>

                      @if (confirmDeleteAnnId() === String(ann['id'])) {
                        <button type="button" class="ghost sm" (click)="confirmDeleteAnnId.set('')">Cancel</button>
                        <button
                          type="button"
                          class="danger sm"
                          [disabled]="deletingAnnId() === String(ann['id'])"
                          (click)="deleteAnnotation(String(ann['id']))"
                        >
                          {{ deletingAnnId() === String(ann['id']) ? 'Deleting…' : 'Confirm' }}
                        </button>
                      } @else {
                        <button
                          type="button"
                          class="ghost sm danger-text"
                          (click)="confirmDeleteAnnId.set(String(ann['id']))"
                        >
                          Delete
                        </button>
                      }
                    </div>
                  </div>

                  @if (claimingAnnId() === String(ann['id'])) {
                    <form class="hl-claim-form" (ngSubmit)="submitClaimFromAnnotation(ann)">
                      <div class="row between">
                        <span class="muted hl-claim-lbl">
                          {{ claimKind() === 'critique' ? 'Your criticism of this passage (shows beside findings, never evidence)' : 'New claim grounded in this verbatim passage' }}
                        </span>
                        <div class="seg hl-claim-seg" role="group" aria-label="Claim kind">
                          <button type="button" [class.active]="claimKind() === 'finding'" (click)="claimKind.set('finding')">Finding</button>
                          <button type="button" [class.active]="claimKind() === 'cited'" (click)="claimKind.set('cited')">Cited claim</button>
                          <button type="button" [class.active]="claimKind() === 'question'" (click)="claimKind.set('question')">Question</button>
                          <button type="button" [class.active]="claimKind() === 'critique'" (click)="claimKind.set('critique')">Critique</button>
                        </div>
                      </div>
                      <textarea
                        #hlClaimTextarea
                        [(ngModel)]="claimStatement"
                        name="hlClaimStmt"
                        rows="2"
                        [placeholder]="claimKind() === 'critique' ? 'State your criticism of this passage… (Cmd/Ctrl+Enter to save)' : 'State the finding, cited claim, or question… (Cmd/Ctrl+Enter to save)'"
                        (keydown)="onClaimKeydown($event, ann)"
                      ></textarea>
                      <div class="row between">
                        <button type="button" class="ghost sm" (click)="cancelClaimFromAnnotation()">Cancel</button>
                        <button
                          type="submit"
                          class="primary sm"
                          [disabled]="!claimStatement.trim() || creatingClaimFromAnn()"
                        >
                          {{ creatingClaimFromAnn() ? 'Saving…' : claimKind() === 'critique' ? 'Save Critique' : 'Create Claim' }}
                        </button>
                      </div>
                    </form>
                  }
                </article>
              }
            </div>
          </section>
        }
      }
    </div>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; height: 100%; min-width: 0; min-height: 0; }
    .highlights-canvas {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      padding: 1.5rem 2rem 3rem;
      max-width: 960px;
      width: 100%;
      margin: 0 auto;
    }
    .highlights-head { margin-bottom: 1.25rem; }
    .highlights-head h1 { font-family: var(--font-read); font-size: 1.5rem; margin-bottom: 0.2rem; }
    .hl-group { margin-bottom: 1.75rem; }
    .hl-group-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      margin-bottom: 0.65rem;
      padding-bottom: 0.35rem;
      border-bottom: 1px solid var(--border);
    }
    .hl-paper-title { font-size: 1rem; font-weight: 620; margin: 0; }
    .open-paper-link { font-size: 0.82rem; font-weight: 550; }
    .hl-list { display: flex; flex-direction: column; gap: 0.75rem; }
    .hl-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-left-width: 4px;
      border-radius: var(--radius);
      padding: 0.85rem 1.05rem;
      box-shadow: var(--shadow-sm);
      display: flex;
      flex-direction: column;
      gap: 0.55rem;
    }
    .hl-card[data-color='yellow'] { border-left-color: #e2b000; }
    .hl-card[data-color='green'] { border-left-color: #2aa358; }
    .hl-card[data-color='red'] { border-left-color: #d64545; }
    .hl-card[data-color='blue'] { border-left-color: #3b7dd8; }
    .hl-quote { font-size: 0.96rem; line-height: 1.62; color: var(--text); }
    .hl-note-trigger {
      display: block;
      width: 100%;
      min-height: 0;
      padding: 0.35rem 0.55rem;
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      background: var(--bg);
      text-align: left;
      white-space: normal;
      font-size: 0.86rem;
      font-weight: 400;
    }
    .hl-note-trigger:hover { border-color: var(--border); background: var(--surface-2); }
    .hl-note-text { color: var(--text); }
    .hl-quote-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.6rem;
    }
    .hl-quote-head .hl-quote { flex: 1 1 0; min-width: 0; }
    .hl-note-form { display: flex; flex-direction: column; gap: 0.45rem; }
    .hl-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.6rem;
      flex-wrap: wrap;
      padding-top: 0.2rem;
    }
    .hl-claim-form {
      margin-top: 0.45rem;
      padding-top: 0.55rem;
      border-top: 1px dashed var(--border);
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
    }
    .hl-claim-lbl { font-size: 0.76rem; }
    .hl-claim-seg { flex-wrap: wrap; max-width: 100%; }
    .recolor-dots { display: inline-flex; align-items: center; gap: 0.32rem; }
    .recolor-dot {
      width: 16px;
      height: 16px;
      min-height: 0;
      padding: 0;
      border-radius: 50%;
      border: 2px solid transparent;
    }
    .recolor-dot[data-color='yellow'] { background: #e8b800; }
    .recolor-dot[data-color='green'] { background: #2aa358; }
    .recolor-dot[data-color='red'] { background: #d64545; }
    .recolor-dot[data-color='blue'] { background: #3b7dd8; }
    .recolor-dot.active { border-color: var(--text); box-shadow: 0 0 0 2px var(--surface); }
    .hl-page-link { font-size: 0.8rem; font-weight: 550; color: var(--accent); margin-left: 0.35rem; }
    .danger-text { color: var(--danger-fg); }
    .danger-text:hover:not(:disabled) { background: var(--danger-bg); color: var(--danger-fg); }
  `],
})
export class HighlightsPaneComponent implements OnDestroy {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);

  readonly annotations = input<Record<string, unknown>[]>([]);
  readonly paperFilter = input<string>('');
  readonly colorFilter = input<HighlightColor>('all');
  readonly searchFilter = input<string>('');
  readonly annotationsChanged = output<void>();

  readonly String = String;
  readonly colorOptions = VALID_COLORS;

  readonly editingAnnId = signal('');
  readonly approvingAnnId = signal('');
  editingAnnNote = '';
  private editingAnnOriginal = '';
  readonly savingAnnId = signal('');
  readonly hlClaimTextarea = viewChild<ElementRef<HTMLTextAreaElement>>('hlClaimTextarea');
  readonly claimingAnnId = signal('');
  readonly claimKind = signal<'finding' | 'cited' | 'question' | 'critique'>('finding');
  readonly creatingClaimFromAnn = signal(false);
  claimStatement = '';
  readonly confirmDeleteAnnId = signal('');
  readonly deletingAnnId = signal('');

  readonly filteredAnnotations = computed<Record<string, unknown>[]>(() => {
    const paper = this.paperFilter();
    const color = this.colorFilter();
    const q = this.searchFilter().trim().toLowerCase();
    return this.annotations().filter((a) => {
      if (paper && String(a['source_id'] ?? '') !== paper) return false;
      if (color !== 'all' && this.annColor(a) !== color) return false;
      if (q) {
        const hay = `${a['text'] ?? ''} ${a['note'] ?? ''} ${a['source_title'] ?? ''} ${a['source_slug'] ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  readonly groupedAnnotations = computed<AnnotationGroup[]>(() => {
    const groups = new Map<string, AnnotationGroup>();
    for (const a of this.filteredAnnotations()) {
      const sid = String(a['source_id'] ?? '');
      const slug = String(a['source_slug'] || a['slug'] || sid);
      const title = String(a['source_title'] || a['title'] || slug);
      let grp = groups.get(sid);
      if (!grp) {
        grp = { sourceId: sid, slug, title, items: [] };
        groups.set(sid, grp);
      }
      grp.items.push(a);
    }
    return Array.from(groups.values());
  });

  ngOnDestroy(): void {
    const openId = this.editingAnnId();
    if (openId && this.editingAnnNote !== this.editingAnnOriginal) {
      void this.persistAnnotationNote(openId, this.editingAnnNote, { silent: true, clearEditor: false });
    }
  }

  annColor(ann: Record<string, unknown>): 'yellow' | 'green' | 'red' | 'blue' {
    const c = String(ann['color'] ?? 'yellow').toLowerCase();
    return (VALID_COLORS as readonly string[]).includes(c) ? (c as 'yellow' | 'green' | 'red' | 'blue') : 'yellow';
  }

  startEditAnnotation(ann: Record<string, unknown>): void {
    const nextId = String(ann['id'] ?? '');
    const prevId = this.editingAnnId();
    if (prevId && prevId !== nextId && this.editingAnnNote !== this.editingAnnOriginal) {
      void this.persistAnnotationNote(prevId, this.editingAnnNote, { silent: true, clearEditor: false });
    }
    this.editingAnnId.set(nextId);
    const nextNote = String(ann['note'] ?? '');
    this.editingAnnNote = nextNote;
    this.editingAnnOriginal = nextNote;
  }

  cancelEditAnnotation(): void {
    this.editingAnnId.set('');
    this.editingAnnNote = '';
    this.editingAnnOriginal = '';
  }

  async saveAnnotationNote(annId: string): Promise<void> {
    await this.persistAnnotationNote(annId, this.editingAnnNote, { silent: false, clearEditor: true });
  }

  private async persistAnnotationNote(
    annId: string,
    noteText: string,
    opts: { silent: boolean; clearEditor: boolean },
  ): Promise<void> {
    this.savingAnnId.set(annId);
    try {
      const res = await this.api.client.PATCH('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
        body: { note: noteText },
      });
      if (res.error) {
        this.toast.show(String((res.error as Record<string, unknown>)['error'] ?? 'Could not update note'), 'error');
        return;
      }
      if (opts.clearEditor && this.editingAnnId() === annId) {
        this.cancelEditAnnotation();
      }
      if (!opts.silent) {
        this.toast.show('Highlight note saved', 'success');
      }
      this.annotationsChanged.emit();
    } catch {
      this.toast.show('Could not update highlight note', 'error');
    } finally {
      if (this.savingAnnId() === annId) {
        this.savingAnnId.set('');
      }
    }
  }

  async recolorAnnotation(annId: string, color: 'yellow' | 'green' | 'red' | 'blue'): Promise<void> {
    const res = await this.api.client.PATCH('/api/annotations/{ann_id}', {
      params: { path: { ann_id: annId } },
      body: { color },
    });
    if (res.error) {
      this.toast.show(String((res.error as Record<string, unknown>)['error'] ?? 'Recolor failed'), 'error');
      return;
    }
    this.annotationsChanged.emit();
  }

  startClaimFromAnnotation(ann: Record<string, unknown>): void {
    const annId = String(ann['id'] ?? '');
    if (!annId) return;
    if (this.claimingAnnId() === annId) {
      this.cancelClaimFromAnnotation();
      return;
    }
    this.claimingAnnId.set(annId);
    this.claimKind.set('finding');
    this.claimStatement = String(ann['note'] ?? '').trim();
    queueMicrotask(() => this.hlClaimTextarea()?.nativeElement.focus());
  }

  onClaimKeydown(ev: KeyboardEvent, ann: Record<string, unknown>): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.submitClaimFromAnnotation(ann);
    } else if (ev.key === 'Escape') {
      ev.stopPropagation();
      this.cancelClaimFromAnnotation();
    }
  }

  cancelClaimFromAnnotation(): void {
    this.claimingAnnId.set('');
    this.claimStatement = '';
  }

  async submitClaimFromAnnotation(ann: Record<string, unknown>): Promise<void> {
    const sourceId = String(ann['source_id'] ?? '');
    const text = String(ann['text'] ?? '').trim();
    const stmt = this.claimStatement.trim();
    if (!sourceId || !text || !stmt || this.creatingClaimFromAnn()) return;
    this.creatingClaimFromAnn.set(true);
    try {
      const page = ann['page'] ? Number(ann['page']) : null;
      const rawLines = Array.isArray(ann['lines']) ? (ann['lines'] as unknown[]).map(Number).filter(Number.isFinite) : null;
      const annLine = ann['line'] ? Number(ann['line']) : null;
      const lines = rawLines && rawLines.length > 0 ? rawLines : (annLine ? [annLine, annLine] : null);
      let locator = '';
      if (page) {
        locator = `p. ${page}`;
      } else if (lines && lines.length > 0) {
        locator = lines.length > 1 && lines[0] !== lines[1] ? `l. ${lines[0]}–${lines[1]}` : `l. ${lines[0]}`;
      }
      const kind = this.claimKind();
      const isCritique = kind === 'critique';
      let qRes = await this.api.client.POST('/api/quotes', {
        body: {
          source_id: sourceId,
          text,
          locator_type: page !== null ? 'page' : 'line',
          page,
          lines,
          locator,
          label: isCritique ? 'critique' : '',
          note: isCritique ? stmt : '',
          verify_verbatim: true,
        },
      });
      let unverifiedFallback = false;
      if (qRes.error && qRes.response.status === 400 && !isCritique) {
        unverifiedFallback = true;
        qRes = await this.api.client.POST('/api/quotes', {
          body: {
            source_id: sourceId,
            text,
            locator_type: page !== null ? 'page' : 'line',
            page,
            lines,
            locator,
            label: '',
            verify_verbatim: false,
          },
        });
      }
      if (qRes.error || !qRes.data) {
        this.toast.show(
          extractError(
            qRes.error,
            isCritique ? 'Could not save critique (passage must match source verbatim)' : 'Could not create backing quote',
          ),
          'error',
        );
        return;
      }
      if (kind === 'critique') {
        this.cancelClaimFromAnnotation();
        this.toast.show('Critique saved', 'success');
        return;
      }
      const quoteId = String((qRes.data as Record<string, unknown>)['id']);
      const iRes = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind,
          statement: stmt,
          source_id: sourceId,
          quote_ids: [quoteId],
        },
      });
      if (iRes.error) {
        this.toast.show(extractError(iRes.error, 'Could not create claim'), 'error');
        return;
      }
      this.cancelClaimFromAnnotation();
      if (unverifiedFallback) {
        this.toast.show(
          `Created ${this.claimKind()} (warning: exact verbatim passage match could not be verified)`,
          'info',
        );
      } else {
        this.toast.show(`Created ${this.claimKind()} grounded in verbatim quote`, 'success');
      }
    } finally {
      this.creatingClaimFromAnn.set(false);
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
      this.toast.show('Highlight promoted to yours', 'success');
      this.annotationsChanged.emit();
    } catch {
      this.toast.show('Could not approve highlight', 'error');
    } finally {
      this.approvingAnnId.set('');
    }
  }

  async deleteAnnotation(annId: string): Promise<void> {
    if (this.deletingAnnId()) return;
    this.deletingAnnId.set(annId);
    try {
      const res = await this.api.client.DELETE('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
      });
      if (res.error) {
        this.toast.show(String((res.error as Record<string, unknown>)['error'] ?? 'Delete failed'), 'error');
        return;
      }
      this.confirmDeleteAnnId.set('');
      this.toast.show('Highlight deleted', 'info');
      this.annotationsChanged.emit();
    } finally {
      this.deletingAnnId.set('');
    }
  }
}

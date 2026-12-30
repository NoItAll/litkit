import { Component, ElementRef, OnDestroy, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { ClaimSubmissionService } from '../../core/claim-submission.service';
import {
  type SourceClaimKind,
  buildClaimKindOptions,
  claimActionLabelForKind,
  claimHintForKind,
  claimPlaceholderForKind,
  extractAnnotationLocator,
  isLabeledPassageKind,
} from '../../core/extraction-types';
import { ToastService } from '../../core/toast.service';
import { type CustomClaimType, PROFILE_FIELD_OPTIONS, extractError } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { InlineCustomTypeFormComponent } from '../../shared/inline-custom-type-form.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';

export type HighlightColor = 'all' | 'yellow' | 'green' | 'red' | 'blue';
export type HighlightClaimKind = SourceClaimKind;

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
  imports: [FormsModule, RouterLink, OwnerBadgeComponent, InlineCustomTypeFormComponent],
  template: `
    <div class="highlights-canvas">
      <header class="highlights-head">
        <div>
          <h1>Annotations</h1>
          <p class="muted">All PDF and text annotations across your library.</p>
        </div>
      </header>

      @if (groupedAnnotations().length === 0) {
        <div class="empty">
          {{ annotations().length === 0 ? 'No annotations yet. Annotate passages while reading sources to collect them here.' : 'No annotations match the current filter.' }}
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
                  <div class="hl-note-head">
                    @if (editingAnnId() === String(ann['id'])) {
                      <form class="hl-note-form" (ngSubmit)="saveAnnotationNote(String(ann['id']))">
                        <textarea
                          [(ngModel)]="editingAnnNote"
                          name="editAnnNote"
                          rows="2"
                          placeholder="Write a personal note on this annotation…"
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
                    @if (ann['owner'] === 'agent') {
                      <lk-owner-badge
                        owner="agent"
                        [originActor]="ann['origin_actor'] ? String(ann['origin_actor']) : 'agent'"
                        [originModel]="ann['origin_model'] ? String(ann['origin_model']) : null"
                      />
                    }
                  </div>

                  <div class="hl-quote lk-quote-box">“{{ ann['text'] }}”</div>

                  <div class="hl-foot">
                    <div class="row">
                      <div class="recolor-dots" role="group" aria-label="Annotation color">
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
                          title="Promote this AI annotation to human-owned"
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
                    <form class="hl-claim-form" (ngSubmit)="submitClaimFromAnnotation(ann)" (keydown.escape)="onClaimFormEscape($event)">
                      <div class="hl-claim-head">
                        <div class="hl-claim-pills" role="group" aria-label="Claim kind">
                          @for (opt of claimKindOptions(ann); track opt.kind) {
                            <button
                              type="button"
                              class="hl-kind-pill"
                              [class.active]="claimKind() === opt.kind"
                              [title]="opt.hint"
                              (click)="claimKind.set(opt.kind)"
                            >
                              {{ opt.label }}
                            </button>
                          }
                          @if (ws) {
                            <button
                              type="button"
                              class="hl-kind-pill hl-kind-add"
                              [class.active]="addingCustomType()"
                              (click)="toggleAddCustomType()"
                            >
                              + Custom type
                            </button>
                          }
                        </div>
                        @if (addingCustomType()) {
                          <lk-inline-custom-type-form
                            fieldPrefix="hlInlineCt"
                            namePlaceholder="Custom type name (e.g. Architecture)"
                            descriptionPlaceholder="Description (optional)"
                            submitLabel="Add"
                            (created)="onCustomTypeCreated($event)"
                            (cancelled)="cancelAddCustomType()"
                          />
                        }
                        <span class="muted hl-claim-lbl">{{ claimHint(claimKind()) }}</span>
                        @if (claimKind() === 'profile') {
                          <label class="hl-profile-field">
                            <span class="muted hl-claim-lbl">PICOTS field</span>
                            <select
                              [(ngModel)]="claimProfileField"
                              name="hlClaimProfileField"
                              aria-label="PICOTS profile field"
                            >
                              @for (pf of profileFieldOptions; track pf.key) {
                                <option [value]="pf.key">{{ pf.label }}</option>
                              }
                            </select>
                          </label>
                        }
                      </div>
                      <textarea
                        #hlClaimTextarea
                        [(ngModel)]="claimStatement"
                        name="hlClaimStmt"
                        rows="2"
                        [placeholder]="claimPlaceholder(claimKind())"
                        (keydown)="onClaimKeydown($event, ann)"
                      ></textarea>
                      <div class="row between">
                        <button type="button" class="ghost sm" (click)="cancelClaimFromAnnotation()">Cancel</button>
                        <button
                          type="submit"
                          class="primary sm"
                          [disabled]="!canSubmitClaim() || creatingClaimFromAnn()"
                        >
                          {{ creatingClaimFromAnn() ? 'Saving…' : claimActionLabel(claimKind()) }}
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
    .hl-note-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 0.6rem; }
    .hl-note-head .hl-note-trigger,
    .hl-note-head .hl-note-form { flex: 1 1 0; min-width: 0; }
    .hl-note-trigger {
      display: block;
      width: 100%;
      min-height: 0;
      padding: 0.15rem 0.25rem;
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      background: transparent;
      text-align: left;
      white-space: normal;
      font-size: 0.88rem;
      font-weight: 400;
      line-height: 1.48;
    }
    .hl-note-trigger:hover { border-color: var(--border); background: var(--hover); }
    .hl-note-text { color: var(--text); }
    .hl-note-form { display: flex; flex-direction: column; gap: 0.45rem; }
    .hl-quote { font-size: 0.92rem; line-height: 1.56; }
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
    .hl-claim-head { display: flex; flex-direction: column; gap: 0.35rem; }
    .hl-claim-lbl { font-size: 0.76rem; }
    .hl-claim-pills { display: flex; flex-wrap: wrap; gap: 0.25rem; }
    .hl-kind-pill { min-height: 24px; padding: 0.14rem 0.5rem; font-size: 0.76rem; font-weight: 500; border-radius: var(--radius-sm); border: 1px solid var(--border); background: var(--surface-2); color: var(--text); cursor: pointer; }
    .hl-kind-pill:hover { border-color: var(--accent); color: var(--accent); }
    .hl-kind-pill.active { background: var(--accent); border-color: var(--accent); color: #ffffff; }
    .hl-kind-add { border-style: dashed; color: var(--muted); }
    .hl-kind-add.active { border-style: solid; }
    .hl-profile-field { display: flex; flex-direction: column; gap: 0.2rem; max-width: 240px; }
    .recolor-dots { display: inline-flex; align-items: center; gap: 0.32rem; }
    .recolor-dot { width: 16px; height: 16px; min-height: 0; padding: 0; border-radius: 50%; border: 2px solid transparent; }
    .recolor-dot[data-color='yellow'] { background: #e8b800; }
    .recolor-dot[data-color='green'] { background: #2aa358; }
    .recolor-dot[data-color='red'] { background: #d64545; }
    .recolor-dot[data-color='blue'] { background: #3b7dd8; }
    .recolor-dot.active { border-color: var(--text); box-shadow: 0 0 0 2px var(--surface); }
    .hl-page-link { font-size: 0.8rem; font-weight: 550; color: var(--accent); margin-left: 0.35rem; }
    .danger-text:hover:not(:disabled) { background: var(--danger-bg); color: var(--danger-fg); }
  `],
})
export class HighlightsPaneComponent implements OnDestroy {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly claimSubmission = inject(ClaimSubmissionService, { optional: true }) ?? new ClaimSubmissionService();
  readonly ws = inject(WorkspaceStateService, { optional: true });

  readonly annotations = input<Record<string, unknown>[]>([]);
  readonly paperFilter = input<string>('');
  readonly colorFilter = input<HighlightColor>('all');
  readonly searchFilter = input<string>('');
  readonly annotationsChanged = output<void>();

  readonly String = String;
  readonly colorOptions = VALID_COLORS;
  readonly profileFieldOptions = PROFILE_FIELD_OPTIONS;
  readonly customClaimTypes = computed(() => this.ws?.customClaimTypes() ?? []);

  readonly editingAnnId = signal('');
  readonly approvingAnnId = signal('');
  editingAnnNote = '';
  private editingAnnOriginal = '';
  readonly savingAnnId = signal('');
  readonly hlClaimTextarea = viewChild<ElementRef<HTMLTextAreaElement>>('hlClaimTextarea');
  readonly claimingAnnId = signal('');
  readonly claimKind = signal<HighlightClaimKind>('finding');
  claimProfileField = 'population';
  readonly addingCustomType = signal(false);
  readonly savingCustomType = signal(false);
  readonly customTypeErr = signal('');
  newCustomTypeName = '';
  newCustomTypeDesc = '';
  readonly creatingClaimFromAnn = signal(false);
  claimStatement = '';
  readonly confirmDeleteAnnId = signal('');
  readonly deletingAnnId = signal('');

  customClaimKind(slug: string): `custom:${string}` {
    return `custom:${slug}`;
  }

  claimKindOptions(ann: Record<string, unknown>): Array<{ kind: HighlightClaimKind; label: string; hint: string }> {
    const isTranscript = String(ann['source_kind'] ?? '') === 'transcript';
    const customTypes = this.customClaimTypes();
    return buildClaimKindOptions(isTranscript, customTypes).map((opt) => ({
      kind: opt.value,
      label: opt.label,
      hint: claimHintForKind(opt.value, customTypes),
    }));
  }

  toggleAddCustomType(): void {
    this.customTypeErr.set('');
    this.addingCustomType.update((v) => !v);
  }

  cancelAddCustomType(): void {
    this.addingCustomType.set(false);
    this.customTypeErr.set('');
    this.newCustomTypeName = '';
    this.newCustomTypeDesc = '';
  }

  onCustomTypeCreated(created: CustomClaimType): void {
    this.cancelAddCustomType();
    this.claimKind.set(`custom:${created.slug}`);
  }

  async saveInlineCustomType(): Promise<void> {
    if (!this.ws || !this.newCustomTypeName.trim() || this.savingCustomType()) return;
    this.savingCustomType.set(true);
    this.customTypeErr.set('');
    try {
      const created = await this.ws.addCustomClaimType(this.newCustomTypeName, this.newCustomTypeDesc);
      this.onCustomTypeCreated(created);
      this.toast.show(`Added custom claim type "${created.label}"`, 'success');
    } catch (e) {
      this.customTypeErr.set(extractError(e, 'Could not add custom claim type'));
    } finally {
      this.savingCustomType.set(false);
    }
  }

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
        this.toast.show('Annotation note saved', 'success');
      }
      this.annotationsChanged.emit();
    } catch {
      this.toast.show('Could not update annotation note', 'error');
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
    this.claimProfileField = 'population';
    this.cancelAddCustomType();
    this.claimStatement = String(ann['note'] ?? '').trim();
    queueMicrotask(() => this.hlClaimTextarea()?.nativeElement.focus());
  }

  onClaimFormEscape(ev: Event): void {
    ev.stopPropagation();
    if (this.addingCustomType()) {
      this.cancelAddCustomType();
      return;
    }
    this.cancelClaimFromAnnotation();
  }

  onClaimKeydown(ev: KeyboardEvent, ann: Record<string, unknown>): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.submitClaimFromAnnotation(ann);
    } else if (ev.key === 'Escape') {
      this.onClaimFormEscape(ev);
    }
  }

  cancelClaimFromAnnotation(): void {
    this.claimingAnnId.set('');
    this.claimStatement = '';
    this.cancelAddCustomType();
  }

  canSubmitClaim(): boolean {
    const kind = this.claimKind();
    if (isLabeledPassageKind(kind)) return true;
    if (kind === 'profile') return Boolean(this.claimStatement.trim() && this.claimProfileField);
    return Boolean(this.claimStatement.trim());
  }

  claimActionLabel(kind: HighlightClaimKind): string {
    return claimActionLabelForKind(kind, this.ws?.customClaimTypes());
  }

  claimHint(kind: HighlightClaimKind): string {
    return claimHintForKind(kind, this.ws?.customClaimTypes());
  }

  claimPlaceholder(kind: HighlightClaimKind): string {
    return claimPlaceholderForKind(kind, this.ws?.customClaimTypes());
  }

  async submitClaimFromAnnotation(ann: Record<string, unknown>): Promise<void> {
    const sourceId = String(ann['source_id'] ?? '');
    const text = String(ann['text'] ?? '').trim();
    const stmt = this.claimStatement.trim();
    const kind = this.claimKind();
    const isLabeledPassage = isLabeledPassageKind(kind);
    if (!sourceId || !text || (!isLabeledPassage && !stmt) || this.creatingClaimFromAnn()) return;
    this.creatingClaimFromAnn.set(true);
    try {
      const loc = extractAnnotationLocator(ann);
      const res = await this.claimSubmission.submitGroundedEntry({
        sourceId,
        kind,
        statement: stmt,
        text,
        locatorType: loc.locatorType,
        page: loc.page,
        lines: loc.lines,
        speaker: loc.speaker,
        locator: loc.locator,
        profileField: this.claimProfileField || 'population',
        customTypes: this.ws?.customClaimTypes(),
      });
      if (res.ok) {
        this.cancelClaimFromAnnotation();
      }
    } catch (e) {
      this.toast.show(extractError(e, 'Could not save entry'), 'error');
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
        this.toast.show(extractError(res.error, 'Could not approve annotation'), 'error');
        return;
      }
      this.toast.show('Annotation promoted to yours', 'success');
      this.annotationsChanged.emit();
    } catch {
      this.toast.show('Could not approve annotation', 'error');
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
      this.toast.show('Annotation deleted', 'info');
      this.annotationsChanged.emit();
    } finally {
      this.deletingAnnId.set('');
    }
  }
}

import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { PROFILE_FIELD_OPTIONS, slugify } from '../../core/ui-utils';
import {
  ReviewColumn,
  buildScopeCollectionOptions,
  extractReviewScopeCollections,
  getStudyProfileFieldDef,
  mergeScopeCollections,
  normalizeQuestionText,
  parseReviewQuestions,
  resolveQuestionLabel,
  syncColumnsWithQuestions,
} from './review-helpers';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';
import { ReviewsStore } from './reviews.store';

export interface ProfileFieldOption {
  key: string;
  label: string;
}

@Component({
  selector: 'lk-review-config-form',
  standalone: true,
  imports: [FormsModule],
  template: `
    <section class="card config-card">
      <div class="row between mb-sm">
        <h2>Review Configuration</h2>
        <button type="button" class="ghost sm" (click)="close()">Close</button>
      </div>
      <form class="stack" (ngSubmit)="saveConfig()">
        <label class="field">
          <span class="label">Title</span>
          <input type="text" [(ngModel)]="cfgTitle" name="ctitle" required />
        </label>
        <label class="field">
          <span class="label">Research Questions (one question per line — updates grid RQ headers)</span>
          <textarea
            [ngModel]="cfgQuestionsText"
            (ngModelChange)="onQuestionsChanged($event)"
            name="cqs"
            rows="3"
          ></textarea>
        </label>
        <div class="form-grid">
          <label class="field grow">
            <span class="label">Inclusion Criteria (one per line)</span>
            <textarea [(ngModel)]="cfgIncludeText" name="cinc" rows="3" placeholder="Peer-reviewed empirical studies…"></textarea>
          </label>
          <label class="field grow">
            <span class="label">Exclusion Criteria (one per line)</span>
            <textarea [(ngModel)]="cfgExcludeText" name="cexc" rows="3" placeholder="Case reports, non-English…"></textarea>
          </label>
        </div>

        @if (store.collections().length > 0 || cfgScopeCollections().length > 0) {
          <div class="field">
            <span class="label">Collection scope (leave unselected for all sources)</span>
            <div class="row scope-pills" role="group" aria-label="Restrict review to collections">
              <button
                type="button"
                class="pill"
                [class.active]="cfgScopeCollections().length === 0"
                [attr.aria-pressed]="cfgScopeCollections().length === 0"
                (click)="cfgScopeCollections.set([])"
              >
                All sources
              </button>
              @for (col of scopeCollectionOptions(); track col.name) {
                <button
                  type="button"
                  class="pill"
                  [class.active]="cfgScopeCollections().includes(col.name)"
                  [attr.aria-pressed]="cfgScopeCollections().includes(col.name)"
                  [title]="col.path"
                  (click)="toggleScopeCollection(col.name)"
                >
                  {{ col.path }}
                </button>
              }
            </div>
          </div>
        }

        <!-- Configurable Extraction Grid Columns (U6-11) -->
        <div class="cfg-cols-box">
          <div class="row between mb-xs">
            <span class="label">Extraction Grid Columns ({{ cfgColumns().length }})</span>
            <span class="muted sub-meta">Keys stay stable; editing questions above updates RQ column labels.</span>
          </div>
          <div class="stack col-edit-list">
            @for (col of cfgColumns(); track col.key; let i = $index) {
              @let fcnt = columnFindingCount(col.key);
              <div class="col-edit-item">
                <div class="row col-edit-row">
                  <span class="mono muted col-key-tag">{{ col.key }}</span>
                  <span class="chip">{{ col.kind }}</span>
                  <input
                    type="text"
                    class="grow"
                    [ngModel]="col.label"
                    (ngModelChange)="updateColLabel(i, $event)"
                    [name]="'ccol_' + col.key"
                    [attr.name]="'ccol_' + col.key"
                    aria-label="Column label"
                  />
                  @if (fcnt > 0) {
                    <span class="muted sub-meta" [title]="fcnt + ' populated cell(s) in this column'">{{ fcnt }} filled</span>
                  }
                  @if (pendingRemoveColKey() === col.key) {
                    <span class="danger-text sub-meta">Hides {{ fcnt }} filled cell(s)?</span>
                    <button type="button" class="danger sm" (click)="confirmRemoveCol(col.key)">Remove</button>
                    <button type="button" class="ghost sm" (click)="pendingRemoveColKey.set('')">Cancel</button>
                  } @else {
                    <button type="button" class="ghost sm danger-text" (click)="requestRemoveCol(col.key, fcnt)">
                      Remove
                    </button>
                  }
                </div>
                <input
                  type="text"
                  class="col-criteria-input"
                  [ngModel]="col.criteria || ''"
                  (ngModelChange)="updateColCriteria(i, $event)"
                  [name]="'ccol_crit_' + col.key"
                  [attr.name]="'ccol_crit_' + col.key"
                  [attr.aria-label]="'Extraction criteria for ' + (col.label || col.key)"
                  [placeholder]="colCriteriaPlaceholder(col)"
                />
              </div>
            }
          </div>
          <div class="row mt-xs">
            @if (newColKind() === 'profile') {
              <select
                [ngModel]="newColProfileKey()"
                (ngModelChange)="newColProfileKey.set($event)"
                name="newColProfileKey"
                aria-label="Profile field"
                class="grow"
                [disabled]="resolvedProfileFields().length === 0"
              >
                @if (resolvedProfileFields().length === 0) {
                  <option value="">All profile fields already added</option>
                } @else {
                  <option value="">Select profile field…</option>
                  @for (pf of resolvedProfileFields(); track pf.key) {
                    <option [value]="pf.key">{{ pf.label }} ({{ pf.key }})</option>
                  }
                }
              </select>
            } @else {
              <input
                type="text"
                [ngModel]="newColLabel()"
                (ngModelChange)="newColLabel.set($event)"
                name="newColLabel"
                placeholder="New column label…"
                class="grow"
              />
            }
            <select
              [ngModel]="newColKind()"
              (ngModelChange)="onNewColKindChange($event)"
              name="newColKind"
              aria-label="New column kind"
            >
              <option value="finding">Finding</option>
              <option value="profile">Profile</option>
            </select>
            <button
              type="button"
              class="sm"
              [disabled]="newColKind() === 'profile' ? !newColProfileKey() : !newColLabel().trim()"
              (click)="submitAddCol()"
            >
              + Add column
            </button>
          </div>
        </div>

        <div class="critique-field">
          <label class="row check-opt">
            <input type="checkbox" [(ngModel)]="cfgAppraisal" name="capp" />
            <span>Include critical appraisal (critique)</span>
          </label>
          <p class="muted sub-meta critique-explain">
            When running <strong>Fill cells</strong>, the AI also critiques each included paper for overclaiming, confounders, methodological flaws, or gaps (distinct from author-stated limitations) and shows critiques beside findings in the Extraction Grid. Uses extra LLM calls.
          </p>
        </div>

        <div class="row end">
          <button type="button" class="ghost" (click)="close()">Cancel</button>
          <button type="submit" class="primary" [disabled]="store.saving()">
            {{ store.saving() ? 'Saving…' : 'Save Config' }}
          </button>
        </div>
      </form>
    </section>
  `,
  styles: [
    REVIEWS_SHARED_STYLES,
    `
      :host { display: block; }
      .config-card { margin-bottom: 1rem; }
      .cfg-cols-box { padding: 0.65rem 0.75rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
      .col-edit-list { gap: 0.5rem; }
      .col-edit-item { display: flex; flex-direction: column; gap: 0.25rem; }
      .col-edit-row { flex-wrap: wrap; }
      .col-key-tag { min-width: 96px; font-size: 0.76rem; }
      .col-criteria-input { width: 100%; font-size: 0.8rem; min-height: 28px; }
    `,
  ],
})
export class ReviewConfigFormComponent {
  readonly store = inject(ReviewsStore);

  cfgTitle = '';
  cfgQuestionsText = '';
  cfgIncludeText = '';
  cfgExcludeText = '';
  cfgAppraisal = false;
  readonly cfgScopeCollections = signal<string[]>([]);
  readonly cfgColumns = signal<ReviewColumn[]>([]);

  readonly pendingRemoveColKey = signal('');
  readonly newColKind = signal<'finding' | 'profile'>('finding');
  readonly newColLabel = signal('');
  readonly newColProfileKey = signal('');

  private cfgPrevQuestions: string[] = [];
  private cfgRemovedColKeys = new Set<string>();
  private cfgResolvedRqIdByLine = new Map<string, string>();

  readonly resolvedProfileFields = computed<readonly ProfileFieldOption[]>(() => {
    const used = new Set(this.cfgColumns().map((c) => c.key));
    return PROFILE_FIELD_OPTIONS.filter((f) => !used.has(f.key));
  });

  readonly scopeCollectionOptions = computed(() =>
    buildScopeCollectionOptions(this.store.collections(), this.cfgScopeCollections()),
  );

  constructor() {
    this.initFromStore();

    let prevReset = untracked(() => this.store.resetSeq());
    effect(() => {
      const seq = this.store.resetSeq();
      if (seq !== prevReset) {
        prevReset = seq;
        untracked(() => this.initFromStore());
      }
    });

    effect(() => {
      const cols = this.cfgColumns();
      const pending = untracked(() => this.pendingRemoveColKey());
      if (pending && !cols.some((c) => c.key === pending)) this.pendingRemoveColKey.set('');
    });

    effect(() => {
      if (this.newColKind() !== 'profile') return;
      const avail = this.resolvedProfileFields();
      const cur = untracked(() => this.newColProfileKey());
      if (!avail.some((f) => f.key === cur)) this.newColProfileKey.set(avail[0]?.key ?? '');
    });
  }

  initFromStore(): void {
    const g = this.store.grid();
    if (!g) return;
    this.cfgTitle = this.store.activeReviewTitle();
    const rqMap = this.store.rqLabelById();
    this.cfgResolvedRqIdByLine = new Map<string, string>();
    const displayQuestions = this.store.activeReviewQuestions().map((q) => {
      const resolved = resolveQuestionLabel(q, rqMap);
      if (resolved !== q) this.cfgResolvedRqIdByLine.set(normalizeQuestionText(resolved), q);
      return resolved;
    });
    this.cfgQuestionsText = displayQuestions.join('\n');
    this.cfgPrevQuestions = [...displayQuestions];
    this.cfgIncludeText = this.store.activeReviewIncludeCriteria().join('\n');
    this.cfgExcludeText = this.store.activeReviewExcludeCriteria().join('\n');
    this.cfgAppraisal = this.store.activeReviewAppraisal();
    this.cfgScopeCollections.set(extractReviewScopeCollections(g));
    const cols: ReviewColumn[] = this.store.gridColumnsList().map((c) => {
      const criteria = typeof c['criteria'] === 'string' ? c['criteria'] : '';
      return {
        key: String(c['key'] ?? ''),
        label: String(c['label'] || c['key'] || ''),
        kind: String(c['kind'] || 'finding'),
        ...(criteria ? { criteria } : {}),
      };
    });
    this.cfgColumns.set(cols);
    const colKeySet = new Set(cols.map((c) => c.key));
    this.cfgRemovedColKeys = new Set<string>();
    for (let idx = 0; idx < displayQuestions.length; idx++) {
      const rqKey = `rq_${idx + 1}`;
      if (!colKeySet.has(rqKey)) this.cfgRemovedColKeys.add(rqKey);
    }
    this.pendingRemoveColKey.set('');
  }

  columnFindingCount(key: string): number {
    return this.store.columnDataCounts()[key] ?? 0;
  }

  toggleScopeCollection(name: string): void {
    const clean = name.trim();
    if (!clean) return;
    this.cfgScopeCollections.update((list) => (list.includes(clean) ? list.filter((c) => c !== clean) : [...list, clean]));
  }

  onQuestionsChanged(raw: string): void {
    this.cfgQuestionsText = raw;
    const newQs = parseReviewQuestions(raw);
    this.cfgColumns.update((cols) =>
      syncColumnsWithQuestions(cols, newQs, this.store.columnDataCounts(), {
        previousQuestions: this.cfgPrevQuestions,
        removedKeys: this.cfgRemovedColKeys,
        rqLabelById: this.store.rqLabelById(),
      }),
    );
    this.cfgPrevQuestions = newQs;
  }

  updateColLabel(index: number, label: string): void {
    this.cfgColumns.update((cols) => cols.map((c, idx) => (idx === index ? { ...c, label } : c)));
  }

  updateColCriteria(index: number, criteria: string): void {
    this.cfgColumns.update((cols) => cols.map((c, idx) => (idx === index ? { ...c, criteria } : c)));
  }

  colCriteriaPlaceholder(col: ReviewColumn): string {
    if (col.kind === 'profile') {
      const def = getStudyProfileFieldDef(col.key);
      if (def) return `Default: ${def.defaultCriteria}`;
    }
    return 'Optional extraction criteria / guidance for AI…';
  }

  onNewColKindChange(kind: 'finding' | 'profile'): void {
    this.newColKind.set(kind);
    if (kind === 'profile') {
      const avail = this.resolvedProfileFields();
      if (!avail.some((f) => f.key === this.newColProfileKey())) this.newColProfileKey.set(avail[0]?.key ?? '');
    }
  }

  requestRemoveCol(key: string, filledCount: number): void {
    if (filledCount > 0) this.pendingRemoveColKey.set(key);
    else this.confirmRemoveCol(key);
  }

  confirmRemoveCol(key: string): void {
    this.pendingRemoveColKey.set('');
    this.cfgColumns.update((cols) => cols.filter((c) => c.key !== key));
    if (/^rq_\d+$/.test(key)) this.cfgRemovedColKeys.add(key);
  }

  submitAddCol(): void {
    if (this.newColKind() === 'profile') {
      const opt = PROFILE_FIELD_OPTIONS.find((f) => f.key === this.newColProfileKey());
      if (!opt || this.cfgColumns().some((c) => c.key === opt.key)) return;
      this.cfgColumns.update((cols) => [...cols, { key: opt.key, label: opt.label, kind: 'profile' }]);
      return;
    }
    const label = this.newColLabel().trim();
    if (!label) return;
    const baseKey = slugify(label, 28).replace(/-/g, '_') || 'col';
    const existingKeys = new Set(this.cfgColumns().map((c) => c.key));
    let key = baseKey;
    let n = 2;
    while (existingKeys.has(key)) key = `${baseKey}_${n++}`;
    this.cfgRemovedColKeys.delete(key);
    this.cfgColumns.update((cols) => [...cols, { key, label, kind: 'finding' }]);
    this.newColLabel.set('');
  }

  async saveConfig(): Promise<void> {
    if (!this.cfgTitle.trim()) return;
    const questions = parseReviewQuestions(this.cfgQuestionsText).map(
      (line) => this.cfgResolvedRqIdByLine.get(normalizeQuestionText(line)) ?? line,
    );
    const inc = this.cfgIncludeText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const exc = this.cfgExcludeText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const columns: Record<string, unknown>[] = this.cfgColumns().map((c) => {
      const criteria = (c.criteria ?? '').trim();
      return {
        key: c.key,
        label: c.label.trim() || c.key,
        kind: c.kind || 'finding',
        ...(criteria ? { criteria } : {}),
      };
    });
    await this.store.saveReviewConfig({
      title: this.cfgTitle.trim(),
      questions,
      columns,
      criteria: { include: inc, exclude: exc },
      appraisal: this.cfgAppraisal,
      scope: mergeScopeCollections(this.store.activeReviewScope(), this.cfgScopeCollections()),
    });
  }

  close(): void {
    this.store.configOpen.set(false);
  }
}

import { Component, computed, effect, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { PROFILE_FIELD_OPTIONS } from '../../core/ui-utils';
import { ReviewColumn } from './review-helpers';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';

export interface ProfileFieldOption {
  key: string;
  label: string;
}

export type AddReviewColumnEvent =
  | { kind: 'finding'; label: string }
  | { kind: 'profile'; profileKey: string };

@Component({
  selector: 'lk-review-config-form',
  standalone: true,
  imports: [FormsModule],
  template: `
    <section class="card config-card">
      <div class="row between mb-sm">
        <h2>Review Configuration</h2>
        <button type="button" class="ghost sm" (click)="close.emit()">Close</button>
      </div>
      <form class="stack" (ngSubmit)="save.emit()">
        <label class="field">
          <span class="label">Title</span>
          <input
            type="text"
            [ngModel]="title()"
            (ngModelChange)="titleChange.emit($event)"
            name="ctitle"
            required
          />
        </label>
        <label class="field">
          <span class="label">Research Questions (one question per line — updates grid RQ headers)</span>
          <textarea
            [ngModel]="questionsText()"
            (ngModelChange)="questionsTextChange.emit($event)"
            name="cqs"
            rows="3"
          ></textarea>
        </label>
        <div class="form-grid">
          <label class="field grow">
            <span class="label">Inclusion Criteria (one per line)</span>
            <textarea
              [ngModel]="includeText()"
              (ngModelChange)="includeTextChange.emit($event)"
              name="cinc"
              rows="3"
              placeholder="Peer-reviewed empirical studies…"
            ></textarea>
          </label>
          <label class="field grow">
            <span class="label">Exclusion Criteria (one per line)</span>
            <textarea
              [ngModel]="excludeText()"
              (ngModelChange)="excludeTextChange.emit($event)"
              name="cexc"
              rows="3"
              placeholder="Case reports, non-English…"
            ></textarea>
          </label>
        </div>

        @if (collections().length > 0 || scopeCollections().length > 0) {
          <div class="field">
            <span class="label">Collection scope (leave unselected for all sources)</span>
            <div class="row scope-pills" role="group" aria-label="Restrict review to collections">
              <button
                type="button"
                class="pill"
                [class.active]="scopeCollections().length === 0"
                [attr.aria-pressed]="scopeCollections().length === 0"
                (click)="clearScopeCollections.emit()"
              >
                All sources
              </button>
              @for (col of scopeCollectionOptions(); track col.name) {
                <button
                  type="button"
                  class="pill"
                  [class.active]="scopeCollections().includes(col.name)"
                  [attr.aria-pressed]="scopeCollections().includes(col.name)"
                  [title]="col.path"
                  (click)="toggleScopeCollection.emit(col.name)"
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
            <span class="label">Extraction Grid Columns ({{ columns().length }})</span>
            <span class="muted sub-meta">Keys stay stable; editing questions above updates RQ column labels.</span>
          </div>
          <div class="stack col-edit-list">
            @for (col of columns(); track col.key; let i = $index) {
              @let fcnt = columnFindingCount(col.key);
              <div class="row col-edit-row">
                <span class="mono muted col-key-tag">{{ col.key }}</span>
                <span class="chip">{{ col.kind }}</span>
                <input
                  type="text"
                  class="grow"
                  [ngModel]="col.label"
                  (ngModelChange)="columnLabelChange.emit({ index: i, label: $event })"
                  [name]="'ccol_' + col.key"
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
            <input
              type="checkbox"
              [ngModel]="appraisal()"
              (ngModelChange)="appraisalChange.emit($event)"
              name="capp"
            />
            <span>Include critical appraisal (critique)</span>
          </label>
          <p class="muted sub-meta critique-explain">
            When running <strong>Fill cells</strong>, the AI also critiques each included paper for overclaiming, confounders, methodological flaws, or gaps (distinct from author-stated limitations) and shows critiques beside findings in the Extraction Grid. Uses extra Primary LLM calls.
          </p>
        </div>

        <div class="row end">
          <button type="button" class="ghost" (click)="close.emit()">Cancel</button>
          <button type="submit" class="primary" [disabled]="saving()">
            {{ saving() ? 'Saving…' : 'Save Config' }}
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
      .danger-text { color: var(--danger-fg); }
      .cfg-cols-box {
        padding: 0.65rem 0.75rem;
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: var(--surface-2);
      }
      .col-edit-list { gap: 0.4rem; }
      .col-edit-row { flex-wrap: wrap; }
      .col-key-tag { min-width: 96px; font-size: 0.76rem; }
    `,
  ],
})
export class ReviewConfigFormComponent {
  readonly title = input.required<string>();
  readonly questionsText = input.required<string>();
  readonly includeText = input.required<string>();
  readonly excludeText = input.required<string>();
  readonly appraisal = input(false);
  readonly scopeCollections = input<readonly string[]>([]);
  readonly columns = input<readonly ReviewColumn[]>([]);
  readonly collections = input<readonly Record<string, unknown>[]>([]);
  readonly availableProfileFields = input<readonly ProfileFieldOption[] | undefined>(undefined);
  readonly columnFindingCounts = input<Readonly<Record<string, number>>>({});
  readonly saving = input(false);

  readonly titleChange = output<string>();
  readonly questionsTextChange = output<string>();
  readonly includeTextChange = output<string>();
  readonly excludeTextChange = output<string>();
  readonly appraisalChange = output<boolean>();
  readonly clearScopeCollections = output<void>();
  readonly toggleScopeCollection = output<string>();
  readonly columnLabelChange = output<{ index: number; label: string }>();
  readonly removeColumn = output<string>();
  readonly addColumn = output<AddReviewColumnEvent>();
  readonly save = output<void>();
  readonly close = output<void>();

  readonly pendingRemoveColKey = signal('');
  readonly newColKind = signal<'finding' | 'profile'>('finding');
  readonly newColLabel = signal('');
  readonly newColProfileKey = signal('');

  readonly resolvedProfileFields = computed<readonly ProfileFieldOption[]>(() => {
    const provided = this.availableProfileFields();
    if (provided !== undefined) return provided;
    const used = new Set(this.columns().map((c) => c.key));
    return PROFILE_FIELD_OPTIONS.filter((f) => !used.has(f.key));
  });

  readonly scopeCollectionOptions = computed<{ name: string; path: string }[]>(() => {
    const seen = new Set<string>();
    const out: { name: string; path: string }[] = [];
    for (const col of this.collections()) {
      const name = String(col['name'] ?? '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({ name, path: String(col['path'] || name) });
    }
    for (const name of this.scopeCollections()) {
      if (name && !seen.has(name)) {
        seen.add(name);
        out.push({ name, path: name });
      }
    }
    return out;
  });

  constructor() {
    effect(() => {
      const cols = this.columns();
      const pending = untracked(() => this.pendingRemoveColKey());
      if (pending && !cols.some((c) => c.key === pending)) {
        this.pendingRemoveColKey.set('');
      }
    });

    effect(() => {
      const kind = this.newColKind();
      const avail = this.resolvedProfileFields();
      if (kind !== 'profile') return;
      const cur = untracked(() => this.newColProfileKey());
      if (!avail.some((f) => f.key === cur)) {
        this.newColProfileKey.set(avail[0]?.key ?? '');
      }
    });
  }

  columnFindingCount(key: string): number {
    return this.columnFindingCounts()[key] ?? 0;
  }

  onNewColKindChange(kind: 'finding' | 'profile'): void {
    this.newColKind.set(kind);
    if (kind === 'profile') {
      const avail = this.resolvedProfileFields();
      if (!avail.some((f) => f.key === this.newColProfileKey())) {
        this.newColProfileKey.set(avail[0]?.key ?? '');
      }
    }
  }

  requestRemoveCol(key: string, filledCount: number): void {
    if (filledCount > 0) {
      this.pendingRemoveColKey.set(key);
    } else {
      this.confirmRemoveCol(key);
    }
  }

  confirmRemoveCol(key: string): void {
    this.pendingRemoveColKey.set('');
    this.removeColumn.emit(key);
  }

  submitAddCol(): void {
    if (this.newColKind() === 'profile') {
      const profileKey = this.newColProfileKey();
      if (!profileKey) return;
      this.addColumn.emit({ kind: 'profile', profileKey });
      return;
    }
    const label = this.newColLabel().trim();
    if (!label) return;
    this.addColumn.emit({ kind: 'finding', label });
    this.newColLabel.set('');
  }
}

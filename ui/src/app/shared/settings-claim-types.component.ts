import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { type CustomClaimType, slugifyClaimType } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';

@Component({
  selector: 'lk-settings-claim-types',
  standalone: true,
  imports: [FormsModule],
  template: `
    <div class="field-group">
      <div class="row between">
        <h3>Custom Claim Types</h3>
        <span class="mono small-val">{{ ws.customClaimTypes().length }} / 25</span>
      </div>
      <p class="field-hint muted">
        Extra claim types available in Extract, + Claim, Annotations, Knowledge, Clusters, and Comparisons.
      </p>

      @if (ws.customClaimTypes().length === 0) {
        <p class="field-hint muted">No custom claim types configured yet.</p>
      } @else {
        <div class="ct-list">
          @for (ct of ws.customClaimTypes(); track ct.slug) {
            <div class="ct-card">
              @if (editingSlug() === ct.slug) {
                <form class="ct-form" (ngSubmit)="saveEdit(ct.slug)">
                  <div class="row between">
                    <span class="field-hint muted">Editing <code class="mono">{{ ct.slug }}</code></span>
                  </div>
                  <input
                    type="text"
                    [(ngModel)]="editLabel"
                    name="editCtLabel"
                    maxlength="48"
                    placeholder="Label (e.g. Architecture)"
                    aria-label="Edit custom claim type label"
                  />
                  <input
                    type="text"
                    [(ngModel)]="editDesc"
                    name="editCtDesc"
                    maxlength="240"
                    placeholder="Description (optional)"
                    aria-label="Edit custom claim type description"
                  />
                  <div class="row between">
                    <button type="button" class="ghost sm" (click)="cancelEdit()">Cancel</button>
                    <button type="submit" class="primary sm" [disabled]="!editLabel.trim() || saving()">
                      {{ saving() ? 'Saving…' : 'Save' }}
                    </button>
                  </div>
                </form>
              } @else {
                <div class="row between ct-row-head">
                  <div class="ct-title-wrap">
                    <strong>{{ ct.label }}</strong>
                    <code class="mono small-val">{{ ct.slug }}</code>
                  </div>
                  <div class="row">
                    <button type="button" class="ghost sm" [disabled]="saving()" (click)="startEdit(ct)">Edit</button>
                    @if (confirmDeleteSlug() === ct.slug) {
                      <button type="button" class="ghost sm" (click)="confirmDeleteSlug.set('')">Cancel</button>
                      <button type="button" class="danger sm" [disabled]="saving()" (click)="deleteType(ct.slug)">
                        {{ saving() ? 'Removing…' : 'Remove' }}
                      </button>
                    } @else {
                      <button
                        type="button"
                        class="ghost sm ct-danger-btn"
                        [disabled]="saving()"
                        (click)="confirmDeleteSlug.set(ct.slug)"
                      >
                        Delete
                      </button>
                    }
                  </div>
                </div>
                @if (ct.description) {
                  <p class="field-hint muted">{{ ct.description }}</p>
                }
                @if (confirmDeleteSlug() === ct.slug) {
                  <p class="ct-warn">
                    Existing claims keep their stored <code class="mono">{{ ct.slug }}</code> label. Remove this type from workspace settings?
                  </p>
                }
              }
            </div>
          }
        </div>
      }

      <form class="ct-add-form" (ngSubmit)="addType()">
        <div class="ct-add-fields">
          <label class="field-block">
            <span class="ct-lbl">Label</span>
            <input
              type="text"
              [(ngModel)]="newLabel"
              (ngModelChange)="error.set('')"
              name="newCtLabel"
              maxlength="48"
              placeholder="e.g. Architecture"
              aria-label="New custom claim type label"
            />
          </label>
          <label class="field-block">
            <span class="ct-lbl">Description</span>
            <input
              type="text"
              [(ngModel)]="newDesc"
              (ngModelChange)="error.set('')"
              name="newCtDesc"
              maxlength="240"
              placeholder="Software or system architecture described in a paper"
              aria-label="New custom claim type description"
            />
          </label>
        </div>
        @if (newLabel.trim()) {
          <span class="field-hint muted">Slug: <code class="mono">{{ slugifyClaimType(newLabel) || '(invalid)' }}</code></span>
        }
        @if (error()) {
          <p class="agent-error">{{ error() }}</p>
        }
        <div class="row between">
          <span class="field-hint muted"></span>
          <button
            type="submit"
            class="primary sm"
            [disabled]="!newLabel.trim() || saving() || ws.customClaimTypes().length >= 25"
          >
            {{ saving() ? 'Adding…' : '+ Add claim type' }}
          </button>
        </div>
      </form>
    </div>
  `,
  styles: [`
    .field-group { display: flex; flex-direction: column; gap: 0.65rem; padding: 0.85rem 0; border-top: 1px solid var(--border); }
    .field-block { display: flex; flex-direction: column; gap: 0.2rem; }
    .field-hint { margin: 0; font-size: 0.77rem; line-height: 1.4; }
    .small-val { font-size: 0.78rem; color: var(--muted); }
    .agent-error { margin-top: 0.25rem; font-size: 0.78rem; color: var(--danger-fg); overflow-wrap: anywhere; }
    .ct-list { display: flex; flex-direction: column; gap: 0.45rem; }
    .ct-card { display: flex; flex-direction: column; gap: 0.25rem; padding: 0.55rem 0.7rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
    .ct-row-head { align-items: center; gap: 0.5rem; }
    .ct-title-wrap { display: flex; align-items: baseline; gap: 0.45rem; min-width: 0; flex-wrap: wrap; }
    .ct-form, .ct-add-form { display: flex; flex-direction: column; gap: 0.4rem; }
    .ct-add-form { padding: 0.6rem 0.7rem; border: 1px dashed var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
    .ct-add-fields { display: flex; flex-direction: column; gap: 0.4rem; }
    .ct-lbl { font-size: 0.75rem; font-weight: 600; color: var(--muted); }
    .ct-warn { margin: 0.15rem 0 0; font-size: 0.76rem; color: var(--warn-fg); }
    .ct-danger-btn:hover:not(:disabled) { background: var(--danger-bg); color: var(--danger-fg); }
  `],
})
export class SettingsClaimTypesComponent {
  readonly ws = inject(WorkspaceStateService);
  readonly slugifyClaimType = slugifyClaimType;

  readonly saving = signal(false);
  readonly editingSlug = signal('');
  readonly confirmDeleteSlug = signal('');
  readonly error = signal('');
  newLabel = '';
  newDesc = '';
  editLabel = '';
  editDesc = '';

  startEdit(ct: CustomClaimType): void {
    this.confirmDeleteSlug.set('');
    this.error.set('');
    this.editingSlug.set(ct.slug);
    this.editLabel = ct.label;
    this.editDesc = ct.description;
  }

  cancelEdit(): void {
    this.editingSlug.set('');
    this.editLabel = '';
    this.editDesc = '';
  }

  async saveEdit(slug: string): Promise<void> {
    const label = this.editLabel.trim();
    if (!label || this.saving()) return;
    const desc = this.editDesc.trim();
    const next = this.ws.customClaimTypes().map((ct) =>
      ct.slug === slug ? { slug: ct.slug, label, description: desc } : { ...ct },
    );
    this.saving.set(true);
    try {
      const ok = await this.ws.updateSettings({ custom_claim_types: next });
      if (ok) this.cancelEdit();
    } finally {
      this.saving.set(false);
    }
  }

  async deleteType(slug: string): Promise<void> {
    if (this.saving()) return;
    const next = this.ws.customClaimTypes()
      .filter((ct) => ct.slug !== slug)
      .map((ct) => ({ ...ct }));
    this.saving.set(true);
    try {
      const ok = await this.ws.updateSettings({ custom_claim_types: next });
      if (ok) this.confirmDeleteSlug.set('');
    } finally {
      this.saving.set(false);
    }
  }

  async addType(): Promise<void> {
    const label = this.newLabel.trim();
    if (!label || this.saving()) return;
    const slug = slugifyClaimType(label);
    if (!slug) {
      this.error.set('Name must include at least one ASCII letter or digit.');
      return;
    }
    const cur = this.ws.customClaimTypes();
    if (cur.some((ct) => ct.slug === slug)) {
      this.error.set(`Claim type "${slug}" already exists.`);
      return;
    }
    this.error.set('');
    const next: CustomClaimType[] = [
      ...cur.map((ct) => ({ ...ct })),
      { slug, label, description: this.newDesc.trim() },
    ];
    this.saving.set(true);
    try {
      const ok = await this.ws.updateSettings({ custom_claim_types: next });
      if (ok) {
        this.newLabel = '';
        this.newDesc = '';
      }
    } finally {
      this.saving.set(false);
    }
  }
}

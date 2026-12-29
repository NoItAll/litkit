import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { CollectionNode } from './collections-sidebar.component';

export interface SuggestedNewCollection {
  key: string;
  selected: boolean;
  name: string;
  parent_id: string;
  description: string;
  source_ids: string[];
  reason: string;
}

@Component({
  selector: 'lk-collections-suggestions-panel',
  standalone: true,
  imports: [FormsModule],
  template: `
    <div class="detail-wrap sug-wrap">
      <section class="card sug-panel" aria-label="Suggested new collections">
        <div class="row between sug-head">
          <div>
            <div class="row">
              <h2>Suggested New Collections ({{ suggestions().length }})</h2>
              @if (methodLabel()) {
                <span class="chip mono">{{ methodLabel() }}</span>
              }
            </div>
            <p class="muted tiny-txt mb-0">
              Review, rename, adjust descriptions or source memberships, then create the selected collections.
            </p>
          </div>
          <div class="row">
            <button
              type="button"
              class="primary sm"
              [disabled]="applying() || selectedCount() === 0"
              (click)="apply.emit()"
            >
              {{ applying() ? 'Creating…' : 'Create selected (' + selectedCount() + ')' }}
            </button>
            <button type="button" class="ghost sm" [disabled]="applying()" (click)="dismiss.emit()">Dismiss</button>
          </div>
        </div>

        <div class="sug-list">
          @for (sug of suggestions(); track sug.key; let idx = $index) {
            <div class="sug-item" [class.sug-muted]="!sug.selected">
              <div class="row between sug-item-top">
                <label class="check-inline">
                  <input
                    type="checkbox"
                    [checked]="sug.selected"
                    (change)="updateSuggestion.emit({ key: sug.key, patch: { selected: $any($event.target).checked } })"
                  />
                  <strong>Collection {{ idx + 1 }}</strong>
                </label>
                @if (sug.reason) {
                  <span class="muted tiny-txt">{{ sug.reason }}</span>
                }
              </div>

              <div class="edit-grid">
                <label class="field">
                  <span class="label">Name</span>
                  <input
                    type="text"
                    [ngModel]="sug.name"
                    (ngModelChange)="updateSuggestion.emit({ key: sug.key, patch: { name: $event } })"
                    [name]="'sugName_' + sug.key"
                  />
                </label>
                <label class="field">
                  <span class="label">Parent Collection</span>
                  <select
                    [ngModel]="sug.parent_id"
                    (ngModelChange)="updateSuggestion.emit({ key: sug.key, patch: { parent_id: $event } })"
                    [name]="'sugParent_' + sug.key"
                  >
                    <option value="">Top-level (no parent)</option>
                    @for (c of collections(); track c.id) {
                      <option [value]="c.id">{{ c.path }}</option>
                    }
                  </select>
                </label>
              </div>

              <label class="field">
                <span class="label">Description</span>
                <textarea
                  rows="2"
                  [ngModel]="sug.description"
                  (ngModelChange)="updateSuggestion.emit({ key: sug.key, patch: { description: $event } })"
                  [name]="'sugDesc_' + sug.key"
                ></textarea>
              </label>

              <div class="row sug-sources">
                <span class="label">Sources ({{ sug.source_ids.length }}):</span>
                @for (sid of sug.source_ids; track sid) {
                  <span class="chip sug-src-chip">
                    {{ sourceTitleFn()(sid) }}
                    <button
                      type="button"
                      class="chip-x"
                      title="Remove source from this suggested collection"
                      (click)="removeSource.emit({ key: sug.key, sid })"
                    >
                      ×
                    </button>
                  </span>
                }
              </div>
            </div>
          }
        </div>
      </section>
    </div>
  `,
  styles: [`
    .detail-wrap {
      max-width: 1060px;
      margin: 0 auto;
      padding: 1.35rem 1.75rem 0;
      display: flex;
      flex-direction: column;
      gap: 1.1rem;
    }
    .sug-panel {
      padding: 0.95rem 1.1rem;
      border-left: 3px solid var(--accent);
      display: flex;
      flex-direction: column;
      gap: 0.75rem;
    }
    .sug-head { align-items: flex-start; gap: 0.75rem; flex-wrap: wrap; }
    .sug-head h2 { margin: 0; font-size: 1rem; }
    .sug-list { display: flex; flex-direction: column; gap: 0.65rem; }
    .sug-item {
      padding: 0.75rem 0.85rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .sug-muted { opacity: 0.55; }
    .sug-item-top { gap: 0.5rem; flex-wrap: wrap; }
    .edit-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; }
    .sug-sources { gap: 0.35rem; flex-wrap: wrap; align-items: center; }
    .sug-src-chip { display: inline-flex; align-items: center; gap: 0.25rem; }
    .tiny-txt { font-size: 0.74rem; }
  `],
})
export class CollectionsSuggestionsPanelComponent {
  readonly suggestions = input<SuggestedNewCollection[]>([]);
  readonly collections = input<CollectionNode[]>([]);
  readonly methodLabel = input<string>('');
  readonly selectedCount = input<number>(0);
  readonly applying = input<boolean>(false);
  readonly sourceTitleFn = input<(sid: string) => string>((sid) => sid);

  readonly apply = output<void>();
  readonly dismiss = output<void>();
  readonly updateSuggestion = output<{ key: string; patch: Partial<SuggestedNewCollection> }>();
  readonly removeSource = output<{ key: string; sid: string }>();
}

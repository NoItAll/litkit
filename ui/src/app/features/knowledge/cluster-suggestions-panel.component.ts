import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { truncateText } from '../../core/ui-utils';
import type { DendrogramSuggestion } from './cluster-dendrogram-helpers';

@Component({
  selector: 'lk-cluster-suggestions-panel',
  standalone: true,
  imports: [FormsModule],
  template: `
    <section class="card suggest-panel">
      <div class="row between mb-xs">
        <div>
          <strong>{{ suggestMode() === 'merge' ? 'Suggested Next Merge Line' : 'Suggested Grouping' }}</strong>
          @if (!suggestLoading() && suggestionModel()) {
            <span class="chip tiny-chip ml-xs">{{ suggestionModel() }}</span>
          }
          @if (suggestLoading()) {
            <div class="muted tiny-hint" role="status">
              {{ suggestLoadingLabel() || (suggestMode() === 'merge' ? 'Generating merge suggestions…' : 'Generating grouping suggestions…') }}
            </div>
          } @else if (suggestionNote()) {
            <div class="muted tiny-hint">{{ suggestionNote() }}</div>
          }
        </div>
        @if (!suggestLoading()) {
          <button type="button" class="ghost sm" (click)="dismiss.emit()">Dismiss</button>
        }
      </div>

      @if (suggestions().length > 0) {
        <div class="stack-xs mb-sm">
          @for (sg of suggestions(); track $index) {
            <div class="suggest-card" [class.suggest-unchecked]="!sg.selected">
              <div class="row suggest-head">
                <input
                  type="checkbox"
                  [checked]="sg.selected"
                  (change)="toggleSuggestion.emit($index)"
                  [attr.aria-label]="'Select suggested group ' + sg.label"
                />
                <input
                  type="text"
                  class="grow sg-label-in"
                  [ngModel]="sg.label"
                  (ngModelChange)="updateField.emit({ index: $index, field: 'label', value: $event })"
                  [name]="'sgLbl_' + $index"
                  placeholder="Group label"
                  aria-label="Group label"
                />
              </div>
              <div class="sg-desc-wrap">
                <textarea
                  rows="2"
                  class="sg-desc-in"
                  [ngModel]="sg.description"
                  (ngModelChange)="updateField.emit({ index: $index, field: 'description', value: $event })"
                  [name]="'sgDesc_' + $index"
                  placeholder="Description (optional)"
                  aria-label="Group description"
                ></textarea>
              </div>
              @if (sg.rationale) {
                <div class="muted tiny-hint sg-rationale">{{ sg.rationale }}</div>
              }
              <div class="sg-members">
                @for (cid of sg.child_node_ids; track cid) {
                  <span class="chip member-chip">Node: {{ nodeLabelFn()(cid) }}</span>
                }
                @for (iid of sg.item_ids; track iid) {
                  <span class="chip member-chip">{{ truncate(seedTextFn()(iid), 72) }}</span>
                }
              </div>
            </div>
          }
        </div>

        <div class="suggest-foot stack-xs">
          <textarea
            rows="2"
            class="full-textarea"
            [ngModel]="altPrompt()"
            (ngModelChange)="altPromptChange.emit($event)"
            name="dAltPrompt"
            placeholder="Custom angle for an alternative grouping…"
            aria-label="Custom angle for alternative grouping"
          ></textarea>
          <div class="row between suggest-foot-actions">
            <button
              type="button"
              class="sm"
              [disabled]="suggestLoading() || mutating()"
              (click)="requestAlternative.emit()"
            >
              {{ suggestLoading() ? 'Thinking…' : 'Try alternative grouping' }}
            </button>
            <div class="row nowrap">
              <button type="button" class="ghost sm" [disabled]="suggestLoading()" (click)="dismiss.emit()">Dismiss</button>
              <button
                type="button"
                class="primary sm"
                [disabled]="selectedCount() === 0 || mutating() || suggestLoading()"
                (click)="applySelected.emit()"
              >
                Accept selected ({{ selectedCount() }})
              </button>
            </div>
          </div>
        </div>
      }
    </section>
  `,
  styles: [`
    .tiny-chip { font-size: 0.72rem; padding: 0.05rem 0.4rem; }
    .tiny-hint { font-size: 0.78rem; }
    .full-textarea { width: 100%; resize: vertical; line-height: 1.4; font-size: 0.84rem; min-height: 52px; }
    .suggest-panel { margin-bottom: 0; border-color: var(--accent); background: var(--surface); }
    .suggest-card {
      padding: 0.6rem 0.7rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
      display: flex;
      flex-direction: column;
      gap: 0.38rem;
    }
    .suggest-unchecked { opacity: 0.58; }
    .suggest-head { gap: 0.45rem; align-items: center; flex-wrap: nowrap; }
    .sg-label-in { font-weight: 600; min-height: 30px; font-size: 0.86rem; width: 100%; }
    .sg-desc-wrap { padding-left: 1.5rem; }
    .sg-desc-in { resize: vertical; width: 100%; line-height: 1.4; min-height: 52px; font-size: 0.82rem; }
    .sg-rationale { padding-left: 1.5rem; }
    .sg-members { display: flex; flex-wrap: wrap; gap: 0.28rem; padding-left: 1.5rem; }
    .member-chip { font-size: 0.74rem; border-radius: var(--radius-sm); max-width: 100%; overflow-wrap: anywhere; }
    .suggest-foot { gap: 0.45rem; }
    .suggest-foot-actions { gap: 0.5rem; flex-wrap: wrap; align-items: center; }
  `],
})
export class ClusterSuggestionsPanelComponent {
  readonly truncate = truncateText;

  readonly suggestMode = input<'merge' | 'group'>('merge');
  readonly suggestLoading = input<boolean>(false);
  readonly suggestLoadingLabel = input<string>('');
  readonly suggestionModel = input<string>('');
  readonly suggestionNote = input<string>('');
  readonly suggestions = input<DendrogramSuggestion[]>([]);
  readonly selectedCount = input<number>(0);
  readonly altPrompt = input<string>('');
  readonly mutating = input<boolean>(false);
  readonly nodeLabelFn = input<(id: string) => string>((id) => id);
  readonly seedTextFn = input<(id: string) => string>((id) => id);

  readonly dismiss = output<void>();
  readonly toggleSuggestion = output<number>();
  readonly updateField = output<{ index: number; field: 'label' | 'description'; value: string }>();
  readonly altPromptChange = output<string>();
  readonly requestAlternative = output<void>();
  readonly applySelected = output<void>();
}

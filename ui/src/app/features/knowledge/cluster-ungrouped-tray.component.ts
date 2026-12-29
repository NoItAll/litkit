import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ModelPickerComponent } from '../../shared/model-picker.component';
import type { DendrogramNode, SeedItem } from './cluster-dendrogram-helpers';

@Component({
  selector: 'lk-cluster-ungrouped-tray',
  standalone: true,
  imports: [FormsModule, ModelPickerComponent],
  template: `
    <section class="card ungrouped-card">
      <div class="row between mb-xs">
        <div class="row">
          <h3 class="mb-0">Ungrouped Items ({{ ungroupedIds().length }})</h3>
          @if (ungroupedIds().length > 0) {
            <button type="button" class="ghost sm" (click)="toggleSelectAll.emit()">
              {{ allSelected() ? 'Deselect all' : 'Select all' }}
            </button>
          }
        </div>
        @if (selectedItemIds().size > 0) {
          <button type="button" class="primary sm" [disabled]="mutating()" (click)="openManualGroup.emit()">
            Group selected ({{ selectedItemIds().size }})
          </button>
        }
      </div>

      @if (ungroupedIds().length > 0) {
        <div class="ungroup-llm-bar stack-xs mb-sm">
          <textarea
            rows="2"
            class="full-textarea"
            [ngModel]="ungroupPrompt()"
            (ngModelChange)="ungroupPromptChange.emit($event)"
            name="dUngroupPrompt"
            placeholder="Custom prompt for grouping these items (e.g. group by architectural layer, or ask for an alternative angle)…"
            aria-label="Custom prompt for grouping ungrouped items"
          ></textarea>
          <div class="row between ungroup-llm-actions">
            <div class="row ungroup-model-wrap">
              <span class="muted tiny-hint">Model</span>
              <lk-model-picker
                [model]="llmModel()"
                (modelChange)="llmModelChange.emit($event)"
                [placeholder]="llmModelPlaceholder()"
                ariaLabel="Grouping model"
              />
            </div>
            <div class="row">
              <button
                type="button"
                class="sm"
                [disabled]="suggestLoading() || mutating()"
                (click)="suggestGrouping.emit(false)"
              >
                {{ suggestLoading() && suggestMode() === 'group' ? 'Thinking…' : 'Suggest grouping (LLM)' }}
              </button>
              @if (hasPreviousGroupings()) {
                <button
                  type="button"
                  class="ghost sm"
                  [disabled]="suggestLoading() || mutating()"
                  (click)="suggestGrouping.emit(true)"
                >
                  Alternative grouping (LLM)
                </button>
              }
            </div>
          </div>
        </div>
      }

      @if (ungroupedIds().length === 0) {
        <p class="muted tiny-hint mb-0">All seed items are placed in the dendrogram above.</p>
      } @else {
        <div class="stack-xs">
          @for (iid of ungroupedIds(); track iid) {
            @let item = seedItemFn()(iid);
            <div class="ungrouped-row" [class.ungrouped-selected]="selectedItemIds().has(iid)">
              <input
                type="checkbox"
                [checked]="selectedItemIds().has(iid)"
                (change)="toggleItemSelect.emit(iid)"
                [attr.aria-label]="'Select item ' + iid"
              />
              <div class="grow">
                <button type="button" class="link-btn leaf-text" (click)="openSeedCite.emit(iid)">
                  {{ item ? item.text : iid }}
                </button>
                @if (item && (item.source_title || item.year)) {
                  <div class="muted tiny-hint">
                    {{ item.source_title }}@if (item.year) { ({{ item.year }})}
                  </div>
                }
              </div>
              <div class="row nowrap leaf-ctrls">
                @if (treeNodes().length > 0) {
                  <select
                    #addSel
                    class="compact-select"
                    [disabled]="mutating()"
                    [name]="'addg_' + iid"
                    aria-label="Add to existing group"
                    (change)="addToGroupSelect.emit({ itemId: iid, targetNodeId: addSel.value, selectEl: addSel })"
                  >
                    <option value="">Add to group…</option>
                    @for (nd of treeNodes(); track nd.id) {
                      <option [value]="nd.id">L{{ nd.level }} · {{ nd.label }}</option>
                    }
                  </select>
                }
                <button type="button" class="ghost sm danger-link" [disabled]="mutating()" (click)="dropItem.emit(iid)">
                  Exclude
                </button>
              </div>
            </div>
          }
        </div>
      }
    </section>

    @if (droppedIds().length > 0) {
      <details class="card dropped-card mt-xs">
        <summary>Excluded Items ({{ droppedIds().length }})</summary>
        <div class="stack-xs mt-xs">
          @for (iid of droppedIds(); track iid) {
            @let item = seedItemFn()(iid);
            <div class="ungrouped-row">
              <button type="button" class="link-btn grow leaf-text" (click)="openSeedCite.emit(iid)">
                {{ item ? item.text : iid }}
              </button>
              <button type="button" class="sm" [disabled]="mutating()" (click)="restoreItem.emit(iid)">
                Restore
              </button>
            </div>
          }
        </div>
      </details>
    }
  `,
  styles: [`
    .tiny-hint { font-size: 0.78rem; }
    .danger-link { color: var(--danger-fg); }
    .full-textarea { width: 100%; resize: vertical; line-height: 1.4; font-size: 0.84rem; min-height: 52px; }
    .ungrouped-card, .dropped-card { margin-bottom: 0; }
    .ungroup-llm-bar { gap: 0.45rem; }
    .ungroup-llm-actions { gap: 0.5rem; flex-wrap: wrap; align-items: center; }
    .ungroup-model-wrap { gap: 0.35rem; align-items: center; flex-wrap: wrap; }
    .ungrouped-row {
      display: flex;
      align-items: flex-start;
      gap: 0.5rem;
      padding: 0.42rem 0.55rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
    }
    .ungrouped-selected { border-color: var(--accent); background: var(--accent-soft); }
    .leaf-text { text-align: left; font-size: 0.82rem; line-height: 1.38; white-space: normal; word-break: break-word; }
    .leaf-ctrls { gap: 0.25rem; flex: 0 0 auto; align-items: center; }
    .compact-select { min-height: 24px; font-size: 0.76rem; padding: 0 0.35rem; max-width: 148px; }
    @media (max-width: 640px) {
      .ungrouped-row { flex-wrap: wrap; }
    }
  `],
})
export class ClusterUngroupedTrayComponent {
  readonly ungroupedIds = input<string[]>([]);
  readonly droppedIds = input<string[]>([]);
  readonly treeNodes = input<DendrogramNode[]>([]);
  readonly selectedItemIds = input<ReadonlySet<string>>(new Set());
  readonly allSelected = input<boolean>(false);
  readonly ungroupPrompt = input<string>('');
  readonly llmModel = input<string>('');
  readonly llmModelPlaceholder = input<string>('');
  readonly suggestLoading = input<boolean>(false);
  readonly suggestMode = input<'merge' | 'group'>('merge');
  readonly hasPreviousGroupings = input<boolean>(false);
  readonly mutating = input<boolean>(false);
  readonly seedItemFn = input<(itemId: string) => SeedItem | undefined>(() => undefined);

  readonly toggleSelectAll = output<void>();
  readonly openManualGroup = output<void>();
  readonly ungroupPromptChange = output<string>();
  readonly llmModelChange = output<string>();
  readonly suggestGrouping = output<boolean>();
  readonly toggleItemSelect = output<string>();
  readonly openSeedCite = output<string>();
  readonly addToGroupSelect = output<{ itemId: string; targetNodeId: string; selectEl: HTMLSelectElement }>();
  readonly dropItem = output<string>();
  readonly restoreItem = output<string>();
}

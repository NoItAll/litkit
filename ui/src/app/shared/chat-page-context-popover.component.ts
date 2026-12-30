import { Component, computed, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { type ContextPageChip, groupContextPageChips } from '../core/chat-panel-helpers';

@Component({
  selector: 'lk-chat-page-context-popover',
  standalone: true,
  imports: [FormsModule],
  template: `
    <div class="options-popover page-ctx-popover" role="dialog" aria-label="Page and annotation context" (click)="$event.stopPropagation()">
      <div class="opt-head">
        <span class="opt-title">Page &amp; annotation context</span>
        <button type="button" class="ghost sm" (click)="close.emit()" aria-label="Close">×</button>
      </div>

      <div class="opt-section">
        <label class="opt-toggle">
          <input
            type="checkbox"
            [checked]="includeCurrentPage()"
            [disabled]="isRunning()"
            (change)="includeCurrentPageChange.emit($any($event.target).checked)"
          />
          <span class="opt-toggle-body">
            <span class="opt-toggle-title">
              {{ totalPages() > 0 ? 'Include current page (' + currentPageLabel() + ')' : 'Include document text' }}
            </span>
            <span class="opt-toggle-hint muted">
              {{ totalPages() > 0 ? 'Automatically loads the full text of the page you are viewing' : 'Loads extracted text of this document into chat' }}
            </span>
          </span>
        </label>

        @if (totalPages() > 0) {
          <div class="page-add-box">
            <div class="page-add-row">
              <input
                type="text"
                class="page-range-in mono"
                [ngModel]="pageRangeDraft()"
                (ngModelChange)="pageRangeDraftChange.emit($event)"
                (keydown.enter)="$event.preventDefault(); addPages.emit()"
                name="chatPageRange"
                [placeholder]="'Pages or ranges (1–' + totalPages() + ', e.g. 2, 5-7)'"
                [disabled]="isRunning()"
              />
              <button
                type="button"
                class="sm"
                [disabled]="isRunning() || !pageRangeDraft().trim()"
                (click)="addPages.emit()"
              >
                Add
              </button>
            </div>
            <div class="page-quick-row">
              @if (currentPage(); as cp) {
                <button
                  type="button"
                  class="pill tiny-pill"
                  [disabled]="isRunning() || contextPages().includes(cp)"
                  (click)="pinCurrentPage.emit()"
                >
                  {{ contextPages().includes(cp) ? '✓ ' + currentPageLabel() + ' pinned' : '+ Pin ' + currentPageLabel() }}
                </button>
              }
              @if (totalPages() <= 12) {
                <button
                  type="button"
                  class="pill tiny-pill"
                  [disabled]="isRunning()"
                  (click)="addAllPages.emit()"
                >
                  All {{ totalPages() }} pages
                </button>
              }
              @if (contextPages().length > 0) {
                <button
                  type="button"
                  class="ghost sm tiny-pill"
                  [disabled]="isRunning()"
                  (click)="clearContextPages.emit()"
                >
                  Clear pages
                </button>
              }
            </div>
            @if (contextPageChips().length > 0) {
              <div class="page-pinned-chips">
                @for (chip of contextPageChips(); track chip.key) {
                  <span class="chip linked-chip page-chip">
                    <span class="page-chip-lbl">{{ chip.label }}</span>
                    <button
                      type="button"
                      class="linked-chip-x"
                      [disabled]="isRunning()"
                      (click)="onRemoveChip(chip)"
                      [attr.aria-label]="'Remove ' + chip.label"
                    >
                      ×
                    </button>
                  </span>
                }
              </div>
            }
          </div>
        }
      </div>

      <div class="opt-section opt-divider">
        <label class="opt-toggle">
          <input
            type="checkbox"
            [checked]="includeAnnotations()"
            [disabled]="isRunning()"
            (change)="toggleIncludeAnnotations.emit($any($event.target).checked)"
          />
          <span class="opt-toggle-body">
            <span class="opt-toggle-title">Include annotations ({{ annotations().length }})</span>
            <span class="opt-toggle-hint muted">Automatically on — includes annotations &amp; margin notes in chat context</span>
          </span>
        </label>

        @if (includeAnnotations() && annotations().length > 0) {
          <div class="lib-scope-box">
            <div class="lib-scope-modes" role="group" aria-label="Annotation selection">
              <button
                type="button"
                class="pill tiny-pill"
                [class.active]="!annotationsRestricted()"
                [disabled]="isRunning()"
                (click)="selectAllAnnotations.emit()"
              >
                All ({{ annotations().length }})
              </button>
              <button
                type="button"
                class="pill tiny-pill"
                [class.active]="annotationsRestricted()"
                [disabled]="isRunning()"
                (click)="enableSpecificAnnotations.emit()"
              >
                Select specific…
              </button>
            </div>

            @if (annotationsRestricted()) {
              <div class="ann-pick-list">
                @for (ann of annotations(); track String(ann['id'])) {
                  <label class="ann-pick-opt">
                    <input
                      type="checkbox"
                      [checked]="isAnnotationSelected()(String(ann['id']))"
                      [disabled]="isRunning()"
                      (change)="toggleAnnotationId.emit(String(ann['id']))"
                    />
                    <span [class]="'ann-dot dot-' + String(ann['color'] || 'yellow')"></span>
                    <span class="ann-pick-main">
                      <span class="ann-pick-head">
                        <span class="mono muted">{{ formatAnnotationLoc()(ann) }}</span>
                        @if (ann['owner'] === 'agent') {
                          <span class="ann-ai-tag">AI</span>
                        }
                      </span>
                      <span class="ann-pick-txt">{{ String(ann['text'] || '') }}</span>
                      @if (ann['note']) {
                        <span class="ann-pick-note muted">Note: {{ String(ann['note']) }}</span>
                      }
                    </span>
                  </label>
                }
              </div>
            }
          </div>
        }
      </div>
    </div>
  `,
  styles: [`
    .options-popover {
      position: absolute;
      left: 0.75rem;
      right: 0.75rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.55rem 0.65rem;
      z-index: 46;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      overflow-y: auto;
    }
    .page-ctx-popover {
      top: 4px;
      bottom: auto;
      max-height: min(410px, calc(100% - 8px));
    }
    .opt-head { display: flex; align-items: center; justify-content: space-between; gap: 0.35rem; }
    .opt-title { font-size: 0.8rem; font-weight: 640; color: var(--text); }
    .opt-section { display: flex; flex-direction: column; gap: 0.4rem; }
    .opt-divider { padding-top: 0.45rem; border-top: 1px solid var(--border); }
    .opt-toggle { display: flex; align-items: flex-start; gap: 0.45rem; cursor: pointer; font-size: 0.8rem; }
    .opt-toggle input[type="checkbox"] { margin-top: 0.16rem; }
    .opt-toggle-body { display: flex; flex-direction: column; min-width: 0; }
    .opt-toggle-title { font-weight: 560; color: var(--text); }
    .opt-toggle-hint { font-size: 0.73rem; }
    .page-add-box { display: flex; flex-direction: column; gap: 0.35rem; margin-left: 1.35rem; }
    .page-add-row { display: flex; gap: 0.35rem; align-items: center; }
    .page-range-in { flex: 1 1 auto; min-height: 28px; font-size: 0.78rem; }
    .page-quick-row, .page-pinned-chips { display: flex; flex-wrap: wrap; gap: 0.25rem; }
    .linked-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.2rem;
      padding: 0.1rem 0.35rem 0.1rem 0.5rem;
      background: var(--accent-soft);
      color: var(--accent);
      border-color: var(--border);
      max-width: 150px;
    }
    .page-chip-lbl { font-size: 0.75rem; font-weight: 550; white-space: nowrap; }
    .linked-chip-x {
      min-height: 16px;
      min-width: 16px;
      padding: 0;
      border: 0;
      border-radius: 50%;
      background: transparent;
      color: var(--muted);
      font-size: 0.82rem;
      line-height: 1;
    }
    .linked-chip-x:hover { color: var(--danger-fg); background: var(--danger-bg); }
    .lib-scope-box {
      margin-left: 1.35rem;
      padding: 0.45rem 0.5rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .lib-scope-modes { display: flex; gap: 0.3rem; flex-wrap: wrap; }
    .ann-pick-list {
      display: flex;
      flex-direction: column;
      gap: 3px;
      max-height: 160px;
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 4px;
    }
    .ann-pick-opt {
      display: grid;
      grid-template-columns: 16px 8px minmax(0, 1fr);
      align-items: start;
      gap: 0.35rem;
      padding: 0.22rem 0.3rem;
      border-radius: var(--radius-sm);
      cursor: pointer;
      font-size: 0.76rem;
    }
    .ann-pick-opt:hover { background: var(--hover); }
    .ann-pick-opt input[type="checkbox"] { margin-top: 0.14rem; }
    .ann-dot { width: 8px; height: 8px; border-radius: 50%; margin-top: 0.32rem; }
    .ann-dot.dot-yellow { background: #eab308; }
    .ann-dot.dot-green { background: #22c55e; }
    .ann-dot.dot-red { background: #ef4444; }
    .ann-dot.dot-blue { background: #3b82f6; }
    .ann-pick-main { display: flex; flex-direction: column; min-width: 0; gap: 1px; }
    .ann-pick-head { display: flex; align-items: center; gap: 0.3rem; font-size: 0.7rem; }
    .ann-ai-tag { padding: 0 0.25rem; border-radius: 3px; background: var(--ai-bg); color: var(--ai-fg); font-size: 0.65rem; font-weight: 650; }
    .ann-pick-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
    .ann-pick-note { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.71rem; }
  `],
})
export class ChatPageContextPopoverComponent {
  readonly String = String;

  readonly isRunning = input<boolean>(false);
  readonly includeCurrentPage = input<boolean>(false);
  readonly totalPages = input<number>(0);
  readonly currentPage = input<number | null>(null);
  readonly currentPageLabel = input<string>('');
  readonly pageRangeDraft = input<string>('');
  readonly contextPages = input<number[]>([]);
  readonly sortedContextPages = input<number[]>([]);
  readonly includeAnnotations = input<boolean>(true);
  readonly annotations = input<Record<string, unknown>[]>([]);
  readonly annotationsRestricted = input<boolean>(false);
  readonly formatPageChip = input.required<(pg: number) => string>();
  readonly isAnnotationSelected = input.required<(id: string) => boolean>();
  readonly formatAnnotationLoc = input.required<(ann: Record<string, unknown>) => string>();

  readonly close = output<void>();
  readonly includeCurrentPageChange = output<boolean>();
  readonly pageRangeDraftChange = output<string>();
  readonly addPages = output<void>();
  readonly pinCurrentPage = output<void>();
  readonly addAllPages = output<void>();
  readonly clearContextPages = output<void>();
  readonly removeContextPage = output<number>();
  readonly removeContextPages = output<number[]>();
  readonly toggleIncludeAnnotations = output<boolean>();
  readonly selectAllAnnotations = output<void>();
  readonly enableSpecificAnnotations = output<void>();
  readonly toggleAnnotationId = output<string>();

  readonly contextPageChips = computed<ContextPageChip[]>(() =>
    groupContextPageChips(this.sortedContextPages(), this.formatPageChip()),
  );

  onRemoveChip(chip: ContextPageChip): void {
    this.removeContextPages.emit(chip.pages);
    if (chip.pages.length === 1) {
      this.removeContextPage.emit(chip.pages[0]);
    }
  }
}

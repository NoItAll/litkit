import { Component, ElementRef, input, output, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { slugify, truncateText } from '../../core/ui-utils';
import { ModelPickerComponent } from '../../shared/model-picker.component';
import type { FixedPopoverPos, ItemTypeOption, SeedItem } from './cluster-dendrogram-helpers';

@Component({
  selector: 'lk-cluster-wizard',
  standalone: true,
  imports: [FormsModule, ModelPickerComponent],
  template: `
    <section class="card wizard-card">
      <div class="row between mb-sm">
        <div>
          <h2 class="mb-0">New Dendrogram</h2>
          <p class="muted tiny-hint mb-0">Pick one item type and seed sources, then group manually or with LLM suggestions.</p>
        </div>
        @if (canCancel()) {
          <button type="button" class="ghost sm" (click)="cancelWizard.emit()">Cancel</button>
        }
      </div>

      <div class="wiz-step">
        <div class="step-head">1. Item type <span class="muted tiny-hint">(one type per dendrogram)</span></div>
        <div class="row type-pills">
          @for (opt of itemTypeOptions(); track opt.value) {
            <button
              type="button"
              class="pill"
              [class.active]="newItemType() === opt.value"
              [attr.aria-pressed]="newItemType() === opt.value"
              (click)="selectItemType.emit(opt.value)"
            >
              {{ opt.label }}
            </button>
          }
        </div>
      </div>

      <div class="wiz-step">
        <div class="row between step-head-row">
          <div class="step-head">2. Seed sources <span class="muted tiny-hint">(leave empty for whole library)</span></div>
          @if (hasWizardScope()) {
            <button type="button" class="ghost sm" (click)="clearScope.emit()">Use whole library</button>
          }
        </div>

        <div class="stack-xs">
          @if (reviews().length > 0) {
            <div class="scope-group">
              <span class="label">Literature Reviews</span>
              <div class="row wrap-pills">
                @for (r of reviews(); track String(r['id'] || r['slug'])) {
                  @let rid = String(r['id'] || r['slug']);
                  <button
                    type="button"
                    class="pill"
                    [class.active]="selectedReviewIds().has(rid)"
                    (click)="toggleReview.emit(rid)"
                  >
                    {{ r['title'] || r['slug'] }}
                  </button>
                }
              </div>
            </div>
          }

          @if (collections().length > 0) {
            <div class="scope-group">
              <span class="label">Collections</span>
              <div class="row wrap-pills">
                @for (col of collections(); track String(col['id'] || col['name'])) {
                  @let cname = String(col['name'] ?? '');
                  <button
                    type="button"
                    class="pill"
                    [class.active]="selectedCollectionNames().has(cname)"
                    (click)="toggleCollection.emit(cname)"
                  >
                    {{ col['path'] || cname }}
                  </button>
                }
              </div>
            </div>
          }

          @if (totalSourcesCount() > 0) {
            <div class="scope-group">
              <div class="row between">
                <span class="label">Papers / Sources @if (selectedSourceIds().size > 0) { ({{ selectedSourceIds().size }} selected) }</span>
                <button type="button" class="ghost sm" (click)="toggleSourcePicker.emit()">
                  {{ sourcePickerOpen() ? 'Hide papers ▴' : 'Pick specific papers ▾' }}
                </button>
              </div>
              @if (sourcePickerOpen()) {
                <input
                  type="search"
                  class="paper-search"
                  [ngModel]="sourceSearch()"
                  (ngModelChange)="sourceSearchChange.emit($event)"
                  name="dSourceSearch"
                  placeholder="Search papers by title, slug, year…"
                  aria-label="Search papers"
                />
                <div class="paper-list">
                  @for (s of filteredSources(); track String(s['id'])) {
                    @let sid = String(s['id']);
                    <label class="paper-opt">
                      <input
                        type="checkbox"
                        [checked]="selectedSourceIds().has(sid)"
                        (change)="toggleSource.emit(sid)"
                      />
                      <span class="grow">{{ s['title'] || s['slug'] }}</span>
                      @if (s['year']) {
                        <span class="muted mono tiny-hint">{{ s['year'] }}</span>
                      }
                    </label>
                  }
                </div>
              }
            </div>
          }
        </div>

        <div class="preview-bar row between">
          <div class="row">
            @if (previewLoading()) {
              <span class="chip">Counting seeds…</span>
            } @else {
              <span class="chip ready-chip">
                {{ activeSeedCount() }} item{{ activeSeedCount() === 1 ? '' : 's' }} ready
                @if (excludedPreviewIds().size > 0) {
                  (of {{ previewItems().length }})
                }
              </span>
            }
            <span class="muted tiny-hint">{{ scopeSummary() }}</span>
          </div>
          @if (previewItems().length > 0) {
            <button type="button" class="ghost sm" (click)="togglePreviewExpanded.emit()">
              {{ previewExpanded() ? 'Hide preview ▴' : 'Preview & cherry-pick ▾' }}
            </button>
          }
        </div>

        @if (previewExpanded() && previewItems().length > 0) {
          <div class="preview-list">
            @for (item of previewItems(); track item.id) {
              <label class="preview-row">
                <input
                  type="checkbox"
                  [checked]="!excludedPreviewIds().has(item.id)"
                  (change)="togglePreviewSeed.emit(item.id)"
                />
                <span class="grow">
                  <span class="preview-text">{{ truncate(item.text, 160) }}</span>
                  @if (item.source_title) {
                    <span class="muted tiny-hint"> · {{ item.source_title }}@if (item.year) { ({{ item.year }})}</span>
                  }
                </span>
              </label>
            }
          </div>
        }
      </div>

      <div class="wiz-step">
        <div class="step-head">3. Title &amp; start mode</div>
        <div class="stack-xs">
          <input
            type="text"
            [ngModel]="newTitle()"
            (ngModelChange)="titleInput.emit($event)"
            name="dTitle"
            placeholder="Dendrogram title…"
            aria-label="Dendrogram title"
          />
          @if (titleCollision()) {
            <p class="danger-text mb-0">A dendrogram with slug “{{ slugify(newTitle()) }}” already exists. Pick a distinct title.</p>
          }
          <div class="row wiz-actions">
            <button
              type="button"
              class="primary"
              [disabled]="!canCreateCluster()"
              (click)="createBlank.emit()"
            >
              Create blank (manual)
            </button>
            <div class="pop-anchor">
              <button
                #initialGroupsBtn
                type="button"
                [class.active-btn]="initialGroupsPopOpen()"
                [attr.aria-expanded]="initialGroupsPopOpen()"
                aria-haspopup="dialog"
                [disabled]="!canCreateCluster() || (!previewLoading() && activeSeedCount() < 2)"
                [title]="!previewLoading() && activeSeedCount() < 2 ? 'Need at least 2 seed items to generate initial groups' : ''"
                (click)="toggleInitialGroupsPopover.emit($event)"
              >
                Create with initial groups…
              </button>
              @if (initialGroupsPopOpen()) {
                <div
                  class="popover-box fixed-popover dendro-pop"
                  role="dialog"
                  aria-label="Create with initial groups"
                  [style.top.px]="initialGroupsPopPos()?.top"
                  [style.bottom.px]="initialGroupsPopPos()?.bottom"
                  [style.left.px]="initialGroupsPopPos()?.left ?? 16"
                  [style.width.px]="initialGroupsPopPos()?.width ?? 360"
                  (click)="$event.stopPropagation()"
                >
                  <div class="stack-xs">
                    <label class="label" for="dInitialGroupPrompt">Optional grouping guidance</label>
                    <textarea
                      #initialGroupPromptInput
                      id="dInitialGroupPrompt"
                      class="pop-textarea"
                      rows="2"
                      [ngModel]="initialGroupPrompt()"
                      (ngModelChange)="initialGroupPromptChange.emit($event)"
                      name="dInitialGroupPrompt"
                      placeholder="Optional grouping guidance (e.g. group by method, theme, or domain)…"
                    ></textarea>
                  </div>
                  <div class="pop-model-row">
                    <span class="label">Model</span>
                    <lk-model-picker
                      [model]="llmModel()"
                      (modelChange)="llmModelChange.emit($event)"
                      [placeholder]="llmModelPlaceholder()"
                      ariaLabel="Initial groups model"
                    />
                    @if (!online()) {
                      <span class="muted tiny-hint">OpenCode is offline — will use offline TF-IDF fallback.</span>
                    }
                  </div>
                  <div class="row between">
                    <button type="button" class="ghost sm" (click)="closeInitialGroupsPopover.emit()">Cancel</button>
                    <button
                      type="button"
                      class="primary sm"
                      [disabled]="!canCreateCluster() || (!previewLoading() && activeSeedCount() < 2)"
                      (click)="createWithInitialGroups.emit()"
                    >
                      Create
                    </button>
                  </div>
                </div>
              }
            </div>
          </div>
        </div>
      </div>
    </section>
  `,
  styles: [`
    .tiny-hint { font-size: 0.78rem; }
    .wizard-card { display: flex; flex-direction: column; gap: 0.85rem; margin-bottom: 0; overflow: visible; }
    .wiz-step {
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
      padding-top: 0.65rem;
      border-top: 1px solid var(--border);
    }
    .wiz-step:first-of-type { padding-top: 0.25rem; }
    .step-head { font-weight: 600; font-size: 0.86rem; color: var(--text); }
    .step-head-row { gap: 0.5rem; }
    .type-pills, .wrap-pills { gap: 0.35rem; flex-wrap: wrap; }
    .scope-group { display: flex; flex-direction: column; gap: 0.28rem; }
    .paper-search { max-width: 340px; }
    .paper-list {
      max-height: 170px;
      overflow-y: auto;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
      padding: 0.3rem 0.45rem;
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
    }
    .paper-opt { display: flex; align-items: center; gap: 0.45rem; font-size: 0.83rem; cursor: pointer; }
    .preview-bar {
      padding: 0.45rem 0.65rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
      gap: 0.5rem;
      flex-wrap: wrap;
    }
    .ready-chip { background: var(--ok-bg); color: var(--ok-fg); font-weight: 600; }
    .preview-list {
      max-height: 220px;
      overflow-y: auto;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      padding: 0.35rem 0.5rem;
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
    }
    .preview-row { display: flex; align-items: flex-start; gap: 0.45rem; font-size: 0.82rem; cursor: pointer; }
    .preview-text { line-height: 1.35; }
    .wiz-actions { gap: 0.5rem; flex-wrap: wrap; margin-top: 0.15rem; }
    .pop-anchor { position: relative; }
    .popover-box {
      position: fixed;
      z-index: 80;
      min-width: 240px;
      max-width: calc(100vw - 24px);
      max-height: calc(100vh - 24px);
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.65rem 0.75rem;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .dendro-pop { width: min(360px, calc(100vw - 24px)); }
    .pop-model-row {
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
      padding-top: 0.35rem;
      border-top: 1px solid var(--border);
    }
    .pop-model-row lk-model-picker { width: 100%; --model-picker-max-width: 100%; }
    .pop-textarea { width: 100%; resize: vertical; line-height: 1.4; font-size: 0.84rem; min-height: 52px; }
  `],
})
export class ClusterWizardComponent {
  readonly String = String;
  readonly slugify = (text: string) => slugify(text, 48);
  readonly truncate = truncateText;

  readonly initialGroupsBtn = viewChild<ElementRef<HTMLButtonElement>>('initialGroupsBtn');
  readonly initialGroupPromptInput = viewChild<ElementRef<HTMLTextAreaElement>>('initialGroupPromptInput');

  readonly canCancel = input<boolean>(false);
  readonly itemTypeOptions = input<ItemTypeOption[]>([]);
  readonly newItemType = input<string>('finding');
  readonly hasWizardScope = input<boolean>(false);
  readonly reviews = input<Record<string, unknown>[]>([]);
  readonly collections = input<Record<string, unknown>[]>([]);
  readonly totalSourcesCount = input<number>(0);
  readonly filteredSources = input<Record<string, unknown>[]>([]);
  readonly selectedReviewIds = input<ReadonlySet<string>>(new Set());
  readonly selectedCollectionNames = input<ReadonlySet<string>>(new Set());
  readonly selectedSourceIds = input<ReadonlySet<string>>(new Set());
  readonly sourcePickerOpen = input<boolean>(false);
  readonly sourceSearch = input<string>('');
  readonly previewLoading = input<boolean>(false);
  readonly previewExpanded = input<boolean>(false);
  readonly previewItems = input<SeedItem[]>([]);
  readonly excludedPreviewIds = input<ReadonlySet<string>>(new Set());
  readonly activeSeedCount = input<number>(0);
  readonly scopeSummary = input<string>('');
  readonly newTitle = input<string>('');
  readonly titleCollision = input<boolean>(false);
  readonly canCreateCluster = input<boolean>(false);
  readonly initialGroupsPopOpen = input<boolean>(false);
  readonly initialGroupsPopPos = input<FixedPopoverPos | null>(null);
  readonly initialGroupPrompt = input<string>('');
  readonly llmModel = input<string>('');
  readonly llmModelPlaceholder = input<string>('');
  readonly online = input<boolean>(true);

  readonly cancelWizard = output<void>();
  readonly selectItemType = output<string>();
  readonly clearScope = output<void>();
  readonly toggleReview = output<string>();
  readonly toggleCollection = output<string>();
  readonly toggleSourcePicker = output<void>();
  readonly sourceSearchChange = output<string>();
  readonly toggleSource = output<string>();
  readonly togglePreviewExpanded = output<void>();
  readonly togglePreviewSeed = output<string>();
  readonly titleInput = output<string>();
  readonly createBlank = output<void>();
  readonly toggleInitialGroupsPopover = output<Event>();
  readonly closeInitialGroupsPopover = output<void>();
  readonly initialGroupPromptChange = output<string>();
  readonly llmModelChange = output<string>();
  readonly createWithInitialGroups = output<void>();
}

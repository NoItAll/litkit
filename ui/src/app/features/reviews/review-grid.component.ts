import { Component, ElementRef, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { shortModelName } from '../../core/ui-utils';
import { ModelPickerComponent } from '../../shared/model-picker.component';
import { BlindDiff, OFFLINE_AGENT_TOOLTIP, summarizeCellBadge } from './review-helpers';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';
import { ReviewsStore } from './reviews.store';

@Component({
  selector: 'lk-review-grid',
  standalone: true,
  imports: [FormsModule, ModelPickerComponent],
  template: `
    @let rows = store.sortedGridRows();
    @let cols = store.gridColumnsList();
    @let isOnline = store.wsState.online();

    <div class="row between mb-sm">
      <div class="row">
        <span class="muted">Click or press Enter on any cell to inspect, edit, approve, or reject.</span>
        <label class="row sort-picker">
          <span class="muted sub-meta">Sort</span>
          <select
            [ngModel]="store.gridSort()"
            (ngModelChange)="store.gridSort.set($event)"
            name="gsort"
            aria-label="Sort extraction grid rows"
          >
            <option value="title">Title (A–Z)</option>
            <option value="year_asc">Year (oldest first)</option>
            <option value="year_desc">Year (newest first)</option>
            <option value="author">Author (A–Z)</option>
          </select>
        </label>
      </div>
      <div class="row grid-actions">
        <label class="row model-bar-picker" title="LLM used for Fill cells, Blind second-reader, and Compare blind (defaults to Secondary LLM)">
          <span class="muted sub-meta">LLM</span>
          <lk-model-picker
            [model]="store.gridLlmModel()"
            [placeholder]="store.gridModelPlaceholder()"
            ariaLabel="Extraction grid LLM"
            [disabled]="!isOnline"
            (modelChange)="store.gridLlmModel.set($event)"
          />
        </label>
        <button
          type="button"
          class="sm"
          (click)="store.requestBatchConfirm('fill_cells')"
          [disabled]="!isOnline || rows.length === 0 || store.launchingJob()"
          [title]="!isOnline
            ? offlineAgentTooltip
            : rows.length === 0
              ? 'Include at least one paper in Step 1 first'
              : 'Ask selected LLM (defaults to Secondary LLM) to extract grid cell values across included papers'"
        >
          Fill cells (/propose)
        </button>
        <button
          type="button"
          class="sm"
          (click)="store.requestBatchConfirm('blind_second_reader')"
          [disabled]="!isOnline || rows.length === 0 || store.launchingJob()"
          [title]="!isOnline
            ? offlineAgentTooltip
            : rows.length === 0
              ? 'Include at least one paper in Step 1 first'
              : 'Run an independent blind second-reader extraction with selected LLM (defaults to second-reader override or Secondary LLM)'"
        >
          Blind second-reader (/verify)
        </button>
        <button
          type="button"
          class="sm"
          [disabled]="store.comparingBlind()"
          (click)="store.compareBlind()"
          [title]="!isOnline
            ? 'Compare first and blind extractions (offline: deterministic stance check only)'
            : 'Compare first and blind extractions (stance + semantic check via selected LLM, defaults to Secondary LLM; falls back to deterministic stance check if offline)'"
        >
          {{ store.comparingBlind() ? 'Comparing…' : 'Compare blind' }}
        </button>
      </div>
    </div>

    @if (store.blindChecked()) {
      @if (!store.blindHasData()) {
        <div class="alert warn row between" role="status">
          <span>No second-reader extraction yet — run blind second reader first.</span>
          <button type="button" class="ghost sm" (click)="store.blindChecked.set(false)">Dismiss</button>
        </div>
      } @else if (store.blindDiffs().length === 0) {
        <div class="alert ok row between" role="status">
          <span>
            Blind comparison complete — compared {{ store.blindComparedCount() }} of {{ rows.length }} paper(s) ({{ blindComparisonModeLabel() }}), 0 disagreements found.
          </span>
          <button type="button" class="ghost sm" (click)="store.blindChecked.set(false)">Dismiss</button>
        </div>
      } @else {
        <div class="alert warn" role="status">
          <div class="row between mb-xs">
            <strong>
              {{ store.blindDiffs().length }} blind second-reader disagreement(s) flagged
              @if (store.blindComparedCount() > 0) {
                (compared {{ store.blindComparedCount() }} of {{ rows.length }} paper(s), {{ blindComparisonModeLabel() }})
              }
            </strong>
            <button type="button" class="ghost sm" (click)="store.blindChecked.set(false)">Dismiss</button>
          </div>
          <ul class="clean-list">
            @for (d of store.blindDiffs(); track d.item_id + d.column) {
              @let bval = blindDiffSummaryText(d);
              <li>
                <button type="button" class="link-btn" (click)="store.openCellByIds(d.source_id, d.column)">
                  {{ sourceTitleById(d.source_id) }} · {{ colLabelByKey(d.column) }}
                </button>
                @if (d.first || d.blind) {
                  — first <strong>{{ d.first }}</strong> vs blind <strong>{{ d.blind }}</strong>
                }
                @if (d.reason) {
                  <span class="blind-reason"> — {{ d.reason }}</span>
                }
                @if (bval) {
                  <span class="muted"> · Second reader wrote: “{{ bval }}”</span>
                }
                <span class="mono muted"> ({{ d.item_id }})</span>
              </li>
            }
          </ul>
        </div>
      }
    }

    @if (rows.length === 0) {
      <div class="empty">
        No human-included sources yet. Return to <strong>1 · Scope &amp; Screening</strong> to include sources.
      </div>
    } @else {
      <div class="grid-workspace">
        <div class="table-wrap grid-scroll">
          <table class="grid-table" role="grid">
            <thead>
              <tr>
                <th class="sticky-col">Source</th>
                <th class="year-col">Year</th>
                @for (col of cols; track col['key']) {
                  <th>{{ col['label'] || col['key'] }}</th>
                }
              </tr>
            </thead>
            <tbody>
              @for (row of rows; track row['source_id']; let rIdx = $index) {
                <tr>
                  <td class="sticky-col">
                    <button type="button" class="link-btn" (click)="store.cite.openSource(String(row['slug']))">
                      {{ row['title'] }}
                    </button>
                    <div class="muted mono sub-meta">{{ row['slug'] }}</div>
                  </td>
                  <td class="muted mono year-col">{{ row['year'] || '—' }}</td>
                  @for (col of cols; track col['key']; let cIdx = $index) {
                    <td
                      class="grid-cell"
                      role="gridcell"
                      [attr.tabindex]="isGridCellTabbable(rIdx, cIdx, row, col) ? 0 : -1"
                      [attr.aria-label]="cellAriaLabel(row, col)"
                      [attr.data-cell-pos]="rIdx + ':' + cIdx"
                      [attr.aria-selected]="isCellSelected(String(row['source_id']), String(col['key']))"
                      [class.selected-cell]="isCellSelected(String(row['source_id']), String(col['key']))"
                      (click)="store.selectCell(row, col, rIdx, cIdx)"
                      (keydown)="onGridCellKeydown($event, rIdx, cIdx, row, col)"
                    >
                      <div class="cell-preview">{{ formatCell(row, String(col['key'])) }}</div>
                      @let meta = cellBadgeSummary(row, String(col['key']));
                      @if (meta) {
                        <div class="cell-meta">
                          <span class="tiny-state" [attr.data-state]="meta.state">{{ meta.glyph }}</span>
                          <span class="muted">{{ meta.owner === 'human' ? 'Yours' : 'AI' }}</span>
                          @if (meta.count > 1) {
                            <span class="cell-count mono" [title]="meta.count + ' findings in this cell'">({{ meta.count }})</span>
                          }
                        </div>
                      }
                    </td>
                  }
                </tr>
              }
            </tbody>
          </table>
        </div>

        <ng-content select="[inspector]" />
      </div>
    }
  `,
  styles: [
    REVIEWS_SHARED_STYLES,
    `
      :host { display: block; }
      .sort-picker select { min-height: 28px; font-size: 0.82rem; }
      .grid-actions { gap: 0.45rem; flex-wrap: wrap; align-items: center; }
      .model-bar-picker { gap: 0.35rem; align-items: center; }
      .model-bar-picker .sub-meta { margin-top: 0; }
      .blind-reason { font-style: italic; }
      .grid-workspace { position: relative; display: block; }
      .grid-scroll { max-height: calc(100vh - 260px); min-height: 300px; overflow: auto; }
      .grid-table { border-collapse: separate; border-spacing: 0; }
      .grid-table th, .grid-table td { min-width: 150px; border-bottom: 1px solid var(--border); border-right: 1px solid var(--border); }
      .grid-table thead th { position: sticky; top: 0; z-index: 3; background: var(--surface-2); }
      .grid-table .year-col { min-width: 68px; width: 68px; }
      .grid-table .sticky-col { position: sticky; left: 0; z-index: 2; background: var(--surface); min-width: 210px; max-width: 280px; border-right: 1px solid var(--border-strong); }
      .grid-table thead th.sticky-col { top: 0; left: 0; z-index: 4; background: var(--surface-2); }
      .grid-cell { cursor: pointer; transition: background-color 100ms ease; }
      .grid-cell:hover { background: var(--hover); }
      .grid-cell:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
      .grid-cell.selected-cell { background: var(--accent-soft); box-shadow: inset 0 0 0 1.5px var(--accent); }
      .cell-preview { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; font-size: 0.86rem; }
      .cell-meta { display: flex; align-items: center; gap: 0.35rem; margin-top: 0.25rem; font-size: 0.72rem; }
      .cell-count { font-size: 0.7rem; color: var(--muted); }
      .tiny-state { font-weight: 700; color: var(--muted); }
      .tiny-state[data-state='checked'] { color: var(--ok-fg); }
      .tiny-state[data-state='objection'] { color: var(--warn-fg); }
      .tiny-state[data-state='rejected'] { color: var(--danger-fg); }
      .tiny-state[data-state='expired'] { color: var(--stale-fg); }
    `,
  ],
})
export class ReviewGridComponent {
  readonly store = inject(ReviewsStore);
  private readonly el: ElementRef<HTMLElement> = inject(ElementRef);
  readonly String = String;
  readonly offlineAgentTooltip = OFFLINE_AGENT_TOOLTIP;

  formatCell(row: Record<string, unknown>, colKey: string): string {
    const val = ((row['cells'] as Record<string, unknown> | undefined) ?? {})[colKey];
    if (!val) return '—';
    if (Array.isArray(val)) {
      return val.map((it) => String((it as Record<string, unknown>)['statement'] ?? '')).filter(Boolean).join('; ') || '—';
    }
    return typeof val === 'object' ? String((val as Record<string, unknown>)['value'] ?? '—') : String(val);
  }

  cellBadgeSummary(row: Record<string, unknown>, colKey: string) {
    return summarizeCellBadge(((row['cells'] as Record<string, unknown> | undefined) ?? {})[colKey]);
  }

  cellAriaLabel(row: Record<string, unknown>, col: Record<string, unknown>): string {
    const title = String(row['title'] || row['slug'] || 'Source');
    const colKey = String(col['key'] ?? '');
    const colLabel = String(col['label'] || colKey || 'Column');
    const preview = this.formatCell(row, colKey);
    const meta = this.cellBadgeSummary(row, colKey);
    if (!meta || preview === '—') return `${title}, ${colLabel}: empty`;
    const shortVal = preview.length > 80 ? `${preview.slice(0, 77)}…` : preview;
    return `${title}, ${colLabel}: ${shortVal} (${meta.owner === 'human' ? 'yours' : 'AI'}, ${meta.state})`;
  }

  isCellSelected(sourceId: string, colKey: string): boolean {
    const sc = this.store.selectedCell();
    return Boolean(sc && sc.sourceId === sourceId && sc.colKey === colKey);
  }

  isGridCellTabbable(
    rIdx: number,
    cIdx: number,
    row: Record<string, unknown>,
    col: Record<string, unknown>,
  ): boolean {
    const sc = this.store.selectedCell();
    if (sc) return sc.sourceId === String(row['source_id']) && sc.colKey === String(col['key']);
    const [ar, ac] = this.store.activeGridCellPos().split(':').map(Number);
    const maxR = this.store.sortedGridRows().length - 1;
    const maxC = this.store.gridColumnsList().length - 1;
    if (!Number.isInteger(ar) || !Number.isInteger(ac) || ar < 0 || ar > maxR || ac < 0 || ac > maxC) {
      return rIdx === 0 && cIdx === 0;
    }
    return rIdx === ar && cIdx === ac;
  }

  onGridCellKeydown(
    ev: KeyboardEvent,
    rIdx: number,
    cIdx: number,
    row: Record<string, unknown>,
    col: Record<string, unknown>,
  ): void {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      this.store.selectCell(row, col, rIdx, cIdx);
      return;
    }
    const maxR = this.store.sortedGridRows().length - 1;
    const maxC = this.store.gridColumnsList().length - 1;
    let nr = rIdx;
    let nc = cIdx;
    if (ev.key === 'ArrowRight') nc = Math.min(maxC, cIdx + 1);
    else if (ev.key === 'ArrowLeft') nc = Math.max(0, cIdx - 1);
    else if (ev.key === 'ArrowDown') nr = Math.min(maxR, rIdx + 1);
    else if (ev.key === 'ArrowUp') nr = Math.max(0, rIdx - 1);
    else return;

    ev.preventDefault();
    this.store.activeGridCellPos.set(`${nr}:${nc}`);
    this.el.nativeElement.querySelector<HTMLElement>(`td[data-cell-pos="${nr}:${nc}"]`)?.focus();
  }

  blindComparisonModeLabel(): string {
    if (!this.store.blindLlmUsed()) return 'stance only';
    const m = this.store.blindLlmModel();
    return m ? `stance + semantic via ${shortModelName(m)}` : 'stance + semantic';
  }

  blindDiffSummaryText(d: BlindDiff): string {
    return d.blind_value || this.store.blindDataMemo().bySource.get(d.source_id)?.cells[d.column]?.value || '';
  }

  sourceTitleById(sourceId: string): string {
    const row = this.store.gridRowsById().get(sourceId);
    if (row?.['title']) return String(row['title']);
    const p = this.store.papers().find((x) => String(x['id']) === sourceId);
    return p?.['title'] ? String(p['title']) : p?.['slug'] ? String(p['slug']) : sourceId;
  }

  colLabelByKey(colKey: string): string {
    const col = this.store.gridColumnsList().find((c) => String(c['key']) === colKey);
    return col ? String(col['label'] || col['key']) : colKey;
  }
}

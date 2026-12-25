import { Component, ElementRef, computed, inject, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  BlindDiff,
  BlindSourceEntry,
  GridSortMode,
  OFFLINE_AGENT_TOOLTIP,
  SelectedCell,
  summarizeCellBadge,
} from './review-helpers';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';

@Component({
  selector: 'lk-review-grid',
  standalone: true,
  imports: [FormsModule],
  template: `
    <div class="row between mb-sm">
      <div class="row">
        <span class="muted">
          Click or press Enter on any cell to inspect, edit, approve, or reject.
        </span>
        <label class="row sort-picker">
          <span class="muted sub-meta">Sort</span>
          <select
            [ngModel]="gridSort()"
            (ngModelChange)="gridSortChange.emit($event)"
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
      <div class="row">
        <button
          type="button"
          class="sm"
          (click)="requestBatch.emit('fill_cells')"
          [disabled]="!online() || rows().length === 0 || launchingJob()"
          [title]="!online()
            ? offlineAgentTooltip
            : rows().length === 0
              ? 'Include at least one paper in Step 1 first'
              : 'Ask Primary LLM to extract grid cell values across included papers'"
        >
          Fill cells (/propose)
        </button>
        <button
          type="button"
          class="sm"
          (click)="requestBatch.emit('blind_second_reader')"
          [disabled]="!online() || rows().length === 0 || launchingJob()"
          [title]="!online()
            ? offlineAgentTooltip
            : rows().length === 0
              ? 'Include at least one paper in Step 1 first'
              : 'Run an independent blind second-reader extraction (Primary LLM or second-reader override)'"
        >
          Blind second-reader (/verify)
        </button>
        <button type="button" class="sm" [disabled]="comparingBlind()" (click)="compareBlind.emit()">
          {{ comparingBlind() ? 'Comparing…' : 'Compare blind' }}
        </button>
      </div>
    </div>

    @if (blindChecked()) {
      @if (!blindHasData()) {
        <div class="alert warn row between" role="status">
          <span>No second-reader extraction yet — run blind second reader first.</span>
          <button type="button" class="ghost sm" (click)="dismissBlind.emit()">Dismiss</button>
        </div>
      } @else if (blindDiffs().length === 0) {
        <div class="alert ok row between" role="status">
          <span>
            Blind comparison complete — compared {{ blindComparedCount() }} of {{ rows().length }} paper(s) (stance only), 0 stance disagreements found.
          </span>
          <button type="button" class="ghost sm" (click)="dismissBlind.emit()">Dismiss</button>
        </div>
      } @else {
        <div class="alert warn" role="status">
          <div class="row between mb-xs">
            <strong>
              {{ blindDiffs().length }} blind second-reader disagreement(s) flagged
              @if (blindComparedCount() > 0) {
                (compared {{ blindComparedCount() }} of {{ rows().length }} paper(s))
              }
            </strong>
            <button type="button" class="ghost sm" (click)="dismissBlind.emit()">Dismiss</button>
          </div>
          <ul class="clean-list">
            @for (d of blindDiffs(); track d.item_id + d.column) {
              @let bval = blindDiffSummaryText(d);
              <li>
                <button
                  type="button"
                  class="link-btn"
                  (click)="openCellByIds.emit({ sourceId: d.source_id, colKey: d.column })"
                >
                  {{ sourceTitleById(d.source_id) }} · {{ colLabelByKey(d.column) }}
                </button>
                — first <strong>{{ d.first }}</strong> vs blind <strong>{{ d.blind }}</strong>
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

    @if (rows().length === 0) {
      <div class="empty">
        No human-included sources yet. Return to <strong>1 · Scope &amp; Screening</strong> to include sources.
      </div>
    } @else {
      <div class="grid-workspace" [class.with-inspector]="Boolean(selectedCell())">
        <div class="table-wrap grid-scroll">
          <table class="grid-table" role="grid">
            <thead>
              <tr>
                <th class="sticky-col">Source</th>
                <th class="year-col">Year</th>
                @for (col of columns(); track col['key']) {
                  <th>{{ col['label'] || col['key'] }}</th>
                }
              </tr>
            </thead>
            <tbody>
              @for (row of rows(); track row['source_id']; let rIdx = $index) {
                <tr>
                  <td class="sticky-col">
                    <button type="button" class="link-btn" (click)="openSource.emit(String(row['slug']))">
                      {{ row['title'] }}
                    </button>
                    <div class="muted mono sub-meta">{{ row['slug'] }}</div>
                  </td>
                  <td class="muted mono year-col">{{ row['year'] || '—' }}</td>
                  @for (col of columns(); track col['key']; let cIdx = $index) {
                    <td
                      class="grid-cell"
                      role="gridcell"
                      [attr.tabindex]="isGridCellTabbable(rIdx, cIdx, row, col) ? 0 : -1"
                      [attr.aria-label]="cellAriaLabel(row, col)"
                      [attr.data-cell-pos]="rIdx + ':' + cIdx"
                      [attr.aria-selected]="isCellSelected(String(row['source_id']), String(col['key']))"
                      [class.selected-cell]="isCellSelected(String(row['source_id']), String(col['key']))"
                      (click)="selectCell.emit({ row, col, rIdx, cIdx })"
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
      .grid-workspace { display: block; }
      .grid-workspace.with-inspector {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 380px;
        gap: 1rem;
        align-items: start;
      }
      @media (max-width: 960px) {
        .grid-workspace.with-inspector {
          grid-template-columns: minmax(0, 1fr);
        }
      }
      .grid-scroll {
        max-height: calc(100vh - 260px);
        min-height: 300px;
        overflow: auto;
      }
      .grid-table {
        border-collapse: separate;
        border-spacing: 0;
      }
      .grid-table th, .grid-table td {
        min-width: 150px;
        border-bottom: 1px solid var(--border);
        border-right: 1px solid var(--border);
      }
      .grid-table thead th {
        position: sticky;
        top: 0;
        z-index: 3;
        background: var(--surface-2);
      }
      .grid-table .year-col { min-width: 68px; width: 68px; }
      .grid-table .sticky-col {
        position: sticky;
        left: 0;
        z-index: 2;
        background: var(--surface);
        min-width: 210px;
        max-width: 280px;
        border-right: 1px solid var(--border-strong);
      }
      .grid-table thead th.sticky-col {
        top: 0;
        left: 0;
        z-index: 4;
        background: var(--surface-2);
      }
      .grid-cell { cursor: pointer; transition: background-color 100ms ease; }
      .grid-cell:hover { background: var(--hover); }
      .grid-cell:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: -2px;
      }
      .grid-cell.selected-cell {
        background: var(--accent-soft);
        box-shadow: inset 0 0 0 1.5px var(--accent);
      }
      .cell-preview {
        display: -webkit-box;
        -webkit-line-clamp: 3;
        -webkit-box-orient: vertical;
        overflow: hidden;
        font-size: 0.86rem;
      }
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
  private readonly el: ElementRef<HTMLElement> = inject(ElementRef);
  readonly String = String;
  readonly Boolean = Boolean;
  readonly offlineAgentTooltip = OFFLINE_AGENT_TOOLTIP;

  readonly rows = input.required<Record<string, unknown>[]>();
  readonly columns = input.required<Record<string, unknown>[]>();
  readonly gridSort = input.required<GridSortMode>();
  readonly online = input<boolean>(false);
  readonly launchingJob = input<boolean>(false);
  readonly comparingBlind = input<boolean>(false);
  readonly blindChecked = input<boolean>(false);
  readonly blindHasData = input<boolean>(false);
  readonly blindComparedCount = input<number>(0);
  readonly blindDiffs = input<BlindDiff[]>([]);
  readonly blindBySource = input<ReadonlyMap<string, BlindSourceEntry>>(new Map());
  readonly papers = input<Record<string, unknown>[]>([]);
  readonly selectedCell = input<SelectedCell | null>(null);
  readonly activeGridCellPos = input<string>('0:0');

  readonly gridSortChange = output<GridSortMode>();
  readonly requestBatch = output<'fill_cells' | 'blind_second_reader'>();
  readonly compareBlind = output<void>();
  readonly dismissBlind = output<void>();
  readonly openSource = output<string>();
  readonly openCellByIds = output<{ sourceId: string; colKey: string }>();
  readonly selectCell = output<{ row: Record<string, unknown>; col: Record<string, unknown>; rIdx: number; cIdx: number }>();
  readonly activeGridCellPosChange = output<string>();

  private readonly rowsById = computed<Map<string, Record<string, unknown>>>(() => {
    const byId = new Map<string, Record<string, unknown>>();
    for (const row of this.rows()) {
      const sid = String(row['source_id'] ?? '');
      if (sid) byId.set(sid, row);
    }
    return byId;
  });

  formatCell(row: Record<string, unknown>, colKey: string): string {
    const cells = (row['cells'] as Record<string, unknown> | undefined) ?? {};
    const val = cells[colKey];
    if (!val) return '—';
    if (Array.isArray(val)) {
      return val.map((it) => String((it as Record<string, unknown>)['statement'] ?? '')).filter(Boolean).join('; ') || '—';
    }
    if (typeof val === 'object') {
      return String((val as Record<string, unknown>)['value'] ?? '—');
    }
    return String(val);
  }

  cellBadgeSummary(
    row: Record<string, unknown>,
    colKey: string,
  ): { state: string; glyph: string; owner: 'human' | 'agent'; count: number } | null {
    const cells = (row['cells'] as Record<string, unknown> | undefined) ?? {};
    return summarizeCellBadge(cells[colKey]);
  }

  cellAriaLabel(row: Record<string, unknown>, col: Record<string, unknown>): string {
    const title = String(row['title'] || row['slug'] || 'Source');
    const colKey = String(col['key'] ?? '');
    const colLabel = String(col['label'] || colKey || 'Column');
    const preview = this.formatCell(row, colKey);
    const meta = this.cellBadgeSummary(row, colKey);
    if (!meta || preview === '—') {
      return `${title}, ${colLabel}: empty`;
    }
    const ownerLabel = meta.owner === 'human' ? 'yours' : 'AI';
    const shortVal = preview.length > 80 ? `${preview.slice(0, 77)}…` : preview;
    return `${title}, ${colLabel}: ${shortVal} (${ownerLabel}, ${meta.state})`;
  }

  isCellSelected(sourceId: string, colKey: string): boolean {
    const sc = this.selectedCell();
    return Boolean(sc && sc.sourceId === sourceId && sc.colKey === colKey);
  }

  isGridCellTabbable(
    rIdx: number,
    cIdx: number,
    row: Record<string, unknown>,
    col: Record<string, unknown>,
  ): boolean {
    const sc = this.selectedCell();
    if (sc) {
      return sc.sourceId === String(row['source_id']) && sc.colKey === String(col['key']);
    }
    const parts = this.activeGridCellPos().split(':');
    const ar = Number(parts[0]);
    const ac = Number(parts[1]);
    const maxR = this.rows().length - 1;
    const maxC = this.columns().length - 1;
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
      this.selectCell.emit({ row, col, rIdx, cIdx });
      return;
    }
    const maxR = this.rows().length - 1;
    const maxC = this.columns().length - 1;
    let nr = rIdx;
    let nc = cIdx;
    if (ev.key === 'ArrowRight') nc = Math.min(maxC, cIdx + 1);
    else if (ev.key === 'ArrowLeft') nc = Math.max(0, cIdx - 1);
    else if (ev.key === 'ArrowDown') nr = Math.min(maxR, rIdx + 1);
    else if (ev.key === 'ArrowUp') nr = Math.max(0, rIdx - 1);
    else return;

    ev.preventDefault();
    this.activeGridCellPosChange.emit(`${nr}:${nc}`);
    const target = this.el.nativeElement.querySelector<HTMLElement>(`td[data-cell-pos="${nr}:${nc}"]`);
    target?.focus();
  }

  blindDiffSummaryText(d: BlindDiff): string {
    if (d.blind_value) return d.blind_value;
    const entry = this.blindBySource().get(d.source_id);
    return entry?.cells[d.column]?.value || '';
  }

  sourceTitleById(sourceId: string): string {
    const row = this.rowsById().get(sourceId);
    if (row?.['title']) return String(row['title']);
    const p = this.papers().find((x) => String(x['id']) === sourceId);
    if (p?.['title']) return String(p['title']);
    return p?.['slug'] ? String(p['slug']) : sourceId;
  }

  colLabelByKey(colKey: string): string {
    const col = this.columns().find((c) => String(c['key']) === colKey);
    return col ? String(col['label'] || col['key']) : colKey;
  }
}

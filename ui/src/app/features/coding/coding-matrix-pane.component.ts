import { Component, input, output } from '@angular/core';

@Component({
  selector: 'lk-coding-matrix-pane',
  standalone: true,
  template: `
    <section class="matrix-pane">
      @if (sources().length === 0 || rows().length === 0) {
        <div class="empty">No coded passages yet. Code passages in the Reader or run <span class="mono">/code</span> to populate the coding matrix.</div>
      } @else {
        <div class="row between mb-xs matrix-toolbar">
          <span class="muted sub-meta">
            {{ rows().length }} codes × {{ sources().length }} sources
          </span>
          <button type="button" class="sm" (click)="exportCsv.emit()">
            Export CSV
          </button>
        </div>
        <div class="table-wrap matrix-scroll">
          <table class="matrix-table">
            <thead>
              <tr>
                <th class="mat-code-col">Code (Tier)</th>
                <th class="num-col">Total</th>
                @for (s of sources(); track String(s['id'])) {
                  <th class="num-col" [title]="String(s['title'])">
                    <button type="button" class="link-btn mono" (click)="openSource.emit(String(s['slug']))">
                      {{ s['slug'] }}
                    </button>
                  </th>
                }
              </tr>
            </thead>
            <tbody>
              @for (r of rows(); track String(r['code_id'])) {
                @let depth = Number(r['depth'] || 1);
                <tr [class]="r['is_leaf'] ? 'mat-leaf' : 'mat-group'">
                  <td [class]="'mat-name depth-pad-' + depth">
                    <button type="button" class="link-btn" (click)="jumpCell.emit({ codeId: String(r['code_id']), sourceId: '' })">
                      <span class="tier-tag mono">T{{ depth }}</span>
                      <span>{{ r['name'] }}</span>
                    </button>
                  </td>
                  <td class="num-col mono"><strong>{{ r['total_count'] }}</strong></td>
                  @for (s of sources(); track String(s['id'])) {
                    @let cnt = cellCount(r, String(s['id']));
                    <td class="num-col mono">
                      @if (cnt > 0) {
                        <button
                          type="button"
                          class="cell-btn"
                          (click)="jumpCell.emit({ codeId: String(r['code_id']), sourceId: String(s['id']) })"
                        >
                          {{ cnt }}
                        </button>
                      } @else {
                        <span class="muted">·</span>
                      }
                    </td>
                  }
                </tr>
              }
            </tbody>
          </table>
        </div>
      }
    </section>
  `,
  styles: [`
    :host { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; overflow: hidden; }
    .matrix-pane {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      padding: 0.85rem 1.25rem;
    }
    .matrix-toolbar { flex: 0 0 auto; }
    .matrix-scroll {
      flex: 1 1 auto;
      min-height: 0;
      max-height: 100%;
      overflow: auto;
    }
    .matrix-table {
      border-collapse: separate;
      border-spacing: 0;
    }
    .matrix-table th, .matrix-table td {
      white-space: nowrap;
      border-bottom: 1px solid var(--border);
      border-right: 1px solid var(--border);
    }
    .matrix-table thead th {
      position: sticky;
      top: 0;
      z-index: 3;
      background: var(--surface-2);
    }
    .matrix-table .mat-code-col,
    .matrix-table .mat-name {
      position: sticky;
      left: 0;
      z-index: 2;
      background: var(--surface);
      min-width: 240px;
      border-right: 1px solid var(--border-strong);
    }
    .matrix-table thead th.mat-code-col {
      top: 0;
      left: 0;
      z-index: 4;
      background: var(--surface-2);
    }
    .num-col { text-align: center; min-width: 68px; }
    .mat-group td { background: var(--surface-2); font-weight: 600; }
    .mat-group td.mat-name { background: var(--surface-2); }
    .depth-pad-1 { padding-left: 0.6rem; }
    .depth-pad-2 { padding-left: 1.6rem; }
    .depth-pad-3 { padding-left: 2.6rem; }
    .tier-tag {
      font-size: 0.68rem;
      padding: 0.04rem 0.3rem;
      border-radius: 4px;
      background: var(--surface-2);
      color: var(--muted);
      margin-right: 0.35rem;
    }
    .cell-btn {
      min-width: 28px;
      padding: 0.12rem 0.45rem;
      border-radius: 999px;
      border: 1px solid var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
      font-family: var(--font-mono);
      font-size: 0.78rem;
      font-weight: 600;
    }
  `],
})
export class CodingMatrixPaneComponent {
  readonly String = String;
  readonly Number = Number;

  readonly sources = input<Record<string, unknown>[]>([]);
  readonly rows = input<Record<string, unknown>[]>([]);

  readonly exportCsv = output<void>();
  readonly openSource = output<string>();
  readonly jumpCell = output<{ codeId: string; sourceId: string }>();

  cellCount(row: Record<string, unknown>, sourceId: string): number {
    const counts = row['counts'] as Record<string, number> | undefined;
    return Number(counts?.[sourceId] ?? 0);
  }
}

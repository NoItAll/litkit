import { Component, computed, input, output } from '@angular/core';

export interface MapPoint {
  id: string;
  label: string;
  x: number;
  y: number;
}

export interface PlottedMapPoint extends MapPoint {
  cx: number;
  cy: number;
  lx: number;
  ly: number;
  anchor: 'start' | 'end';
}

export interface PaperMapLayout {
  positioned: PlottedMapPoint[];
  unmatched: MapPoint[];
  scaleX: number;
  scaleY: number;
}

const ORIGIN_EPS = 1e-6;
const CX0 = 280;
const CY0 = 180;
const HALF_W = 200;
const HALF_H = 126;

/**
 * Separates unmatched/origin papers (no pole word overlap) from positioned papers,
 * auto-scales axes to the data range, and spreads overlapping points and labels cleanly.
 */
export function layoutPaperMapPoints(points: readonly MapPoint[]): PaperMapLayout {
  const unmatched: MapPoint[] = [];
  const rawPositioned: MapPoint[] = [];
  for (const p of points) {
    if (Math.abs(p.x) <= ORIGIN_EPS && Math.abs(p.y) <= ORIGIN_EPS) {
      unmatched.push(p);
    } else {
      rawPositioned.push(p);
    }
  }
  const maxAbsX = rawPositioned.reduce((m, p) => Math.max(m, Math.abs(p.x)), 0);
  const maxAbsY = rawPositioned.reduce((m, p) => Math.max(m, Math.abs(p.y)), 0);
  const scaleX = Math.min(1, Math.max(0.05, maxAbsX * 1.15 || 1));
  const scaleY = Math.min(1, Math.max(0.05, maxAbsY * 1.15 || 1));

  // Group points that land at virtually identical coordinates and fan them slightly on a small ring.
  const bucketCounts = new Map<string, number>();
  const bucketSeen = new Map<string, number>();
  const keyOf = (p: MapPoint) => `${Math.round((p.x / scaleX) * 40)},${Math.round((p.y / scaleY) * 40)}`;
  for (const p of rawPositioned) {
    const k = keyOf(p);
    bucketCounts.set(k, (bucketCounts.get(k) ?? 0) + 1);
  }

  const labelBoxes: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  const positioned: PlottedMapPoint[] = rawPositioned.map((p) => {
    const k = keyOf(p);
    const total = bucketCounts.get(k) ?? 1;
    const idx = bucketSeen.get(k) ?? 0;
    bucketSeen.set(k, idx + 1);

    const nx = Math.max(-1, Math.min(1, p.x / scaleX));
    const ny = Math.max(-1, Math.min(1, p.y / scaleY));
    let cx = CX0 + nx * HALF_W;
    let cy = CY0 - ny * HALF_H;
    if (total > 1) {
      const angle = (2 * Math.PI * idx) / total;
      const spread = Math.min(18, 7 + total * 1.5);
      cx = Math.max(64, Math.min(496, cx + Math.cos(angle) * spread));
      cy = Math.max(42, Math.min(318, cy + Math.sin(angle) * spread));
    }

    const anchor: 'start' | 'end' = cx > 400 ? 'end' : 'start';
    const lx = anchor === 'end' ? cx - 9 : cx + 9;
    const estW = Math.min(140, Math.max(36, p.label.length * 5.8));
    const boxFor = (ly: number) => ({
      x0: anchor === 'end' ? lx - estW : lx,
      x1: anchor === 'end' ? lx : lx + estW,
      y0: ly - 10,
      y1: ly + 3,
    });
    const overlaps = (b: { x0: number; y0: number; x1: number; y1: number }) =>
      labelBoxes.some((o) => b.x0 < o.x1 && o.x0 < b.x1 && b.y0 < o.y1 && o.y0 < b.y1);

    let ly = cy + 4;
    const offsets = [0, -13, 13, -26, 26, -39, 39];
    for (const dy of offsets) {
      const candY = Math.max(38, Math.min(326, cy + 4 + dy));
      if (!overlaps(boxFor(candY))) {
        ly = candY;
        break;
      }
    }
    labelBoxes.push(boxFor(ly));

    return {
      ...p,
      cx: Number(cx.toFixed(1)),
      cy: Number(cy.toFixed(1)),
      lx: Number(lx.toFixed(1)),
      ly: Number(ly.toFixed(1)),
      anchor,
    };
  });

  return { positioned, unmatched, scaleX, scaleY };
}

/** Papers projected onto two bipolar axes; coordinates are TF-IDF cosine scores auto-scaled to data range. */
@Component({
  selector: 'lk-paper-map-canvas',
  standalone: true,
  template: `
    @let lay = layout();
    <div class="chart-wrap">
      <svg class="canvas" viewBox="0 0 560 360" role="group" aria-label="Paper map">
        <line class="axis" x1="60" y1="180" x2="500" y2="180" />
        <line class="axis" x1="280" y1="36" x2="280" y2="324" />
        <text class="pole" x="56" y="172" text-anchor="start">{{ xNeg() }}</text>
        <text class="pole" x="504" y="172" text-anchor="end">{{ xPos() }}</text>
        <text class="pole" x="280" y="24" text-anchor="middle">{{ yPos() }}</text>
        <text class="pole" x="280" y="346" text-anchor="middle">{{ yNeg() }}</text>
        @if (lay.positioned.length === 0 && points().length > 0) {
          <text class="empty-msg" x="280" y="168" text-anchor="middle">No papers matched the current pole words.</text>
        }
        @for (p of lay.positioned; track p.id) {
          <g
            class="pt"
            role="button"
            tabindex="0"
            [attr.aria-label]="p.label + ' (' + p.x.toFixed(2) + ', ' + p.y.toFixed(2) + ')'"
            (click)="pointSelected.emit(p)"
            (keydown.enter)="pointSelected.emit(p)"
            (keydown.space)="$event.preventDefault(); pointSelected.emit(p)"
          >
            <title>{{ p.label }} ({{ p.x.toFixed(2) }}, {{ p.y.toFixed(2) }})</title>
            <circle [attr.cx]="p.cx" [attr.cy]="p.cy" r="6" />
            <text class="pt-label" [attr.x]="p.lx" [attr.y]="p.ly" [attr.text-anchor]="p.anchor">{{ p.label }}</text>
          </g>
        }
      </svg>
      <p class="muted caption">
        Papers are placed by shared words with each axis pole.
        @if (lay.positioned.length > 0) {
          Axes scaled to ±{{ lay.scaleX.toFixed(2) }} (X) and ±{{ lay.scaleY.toFixed(2) }} (Y).
        }
      </p>
      @if (lay.unmatched.length > 0) {
        <div class="unmatched">
          <div class="muted unmatched-head">
            {{ lay.unmatched.length }} paper{{ lay.unmatched.length === 1 ? '' : 's' }} matched no pole words (listed here instead of piling at the origin):
          </div>
          <div class="unmatched-list">
            @for (u of lay.unmatched; track u.id) {
              <button type="button" class="link-btn mono unmatched-item" (click)="pointSelected.emit(u)">{{ u.label }}</button>
            }
          </div>
        </div>
      }
    </div>
  `,
  styles: [`
    .chart-wrap { border: 1px solid var(--border); border-radius: var(--radius); padding: 0.65rem; background: var(--surface); }
    .canvas { width: 100%; height: 340px; display: block; background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius-sm); }
    .axis { stroke: var(--border-strong); stroke-width: 1.5; }
    .pole { font-size: 11px; fill: var(--muted); font-weight: 600; }
    .empty-msg { font-size: 12px; fill: var(--muted); }
    .pt { cursor: pointer; }
    .pt:focus { outline: none; }
    .pt circle { fill: var(--accent); stroke: var(--surface); stroke-width: 1.5; }
    .pt:hover circle, .pt:focus-visible circle { fill: var(--human); stroke: var(--accent); stroke-width: 2.5; }
    .pt-label { font-size: 10px; fill: var(--fg); stroke: var(--bg); stroke-width: 2.5; paint-order: stroke; }
    .caption { margin: 0.45rem 0 0; font-size: 0.8rem; }
    .unmatched { margin-top: 0.55rem; padding-top: 0.5rem; border-top: 1px solid var(--border); }
    .unmatched-head { font-size: 0.8rem; margin-bottom: 0.3rem; }
    .unmatched-list { display: flex; flex-wrap: wrap; gap: 0.35rem 0.75rem; }
    .unmatched-item { font-size: 0.82rem; }
  `],
})
export class PaperMapCanvasComponent {
  readonly points = input<MapPoint[]>([]);
  readonly xNeg = input('X−');
  readonly xPos = input('X+');
  readonly yNeg = input('Y−');
  readonly yPos = input('Y+');
  readonly pointSelected = output<MapPoint>();

  protected readonly layout = computed(() => layoutPaperMapPoints(this.points()));
}

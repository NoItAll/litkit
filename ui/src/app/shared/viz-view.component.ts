import { Component, ElementRef, HostListener, OnDestroy, afterRenderEffect, computed, inject, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { CiteModalService } from '../core/cite-modal.service';
import { FocusTrapDirective } from '../core/focus-trap';
import { ThemeService, isThemeDark } from '../core/theme.service';
import { lockBodyScroll, scrollIntoViewRespectingMotion } from '../core/ui-utils';
import {
  FLOW_H,
  FLOW_W,
  type MatrixCell,
  type VizDetail,
  type VizPanel,
  adaptDarkColor,
  citationTarget,
  clip,
  isRecordId,
} from '../core/viz-model';
import { ChartCanvasComponent } from './chart-canvas.component';
import { GraphCanvasComponent } from './graph-canvas.component';

/** Finds a previously selected item/node/point/cell inside refreshed panels so SSE updates preserve selection (U5-18). */
export function findDetailInPanels(panels: readonly VizPanel[], id: string): VizDetail | null {
  for (const p of panels) {
    if (p.graph) {
      const n = p.graph.nodes.find((x) => x.id === id);
      if (n) return n.detail ?? { id: n.id, label: n.label || n.id, group: n.group, citations: [] };
      const e = p.graph.edges.find((x) => (x.detail?.id ?? `${x.source} → ${x.target}`) === id);
      if (e) return e.detail ?? { id: `${e.source} → ${e.target}`, label: e.label ?? 'link', citations: [] };
    }
    if (p.chart) {
      for (const s of p.chart.series) {
        const pt = s.points.find((x) => x.id === id);
        if (pt) return pt.detail ?? { id: pt.id, label: pt.label, value: String(pt.y), citations: [] };
      }
    }
    if (p.flow) {
      const n = p.flow.nodes.find((x) => x.id === id);
      if (n) return n.detail;
      const b = p.flow.bands.find((x) => x.detail.id === id);
      if (b) return b.detail;
    }
    if (p.matrix) {
      const r = p.matrix.rows.find((x) => x.id === id);
      if (r) return r;
      const c = p.matrix.cols.find((x) => x.id === id);
      if (c) return c;
      for (const row of p.matrix.cells) {
        for (const cell of row) {
          if (cell && cell.detail.id === id) return cell.detail;
        }
      }
    }
  }
  return null;
}

const UNFILLED_MATRIX_LABELS = new Set(['not read for this', 'not addressed', '—', '']);

/** Draws every panel of a visualization, shares one selection between them, and shows its evidence below. */
@Component({
  selector: 'lk-viz-view',
  standalone: true,
  imports: [FocusTrapDirective, GraphCanvasComponent, ChartCanvasComponent],
  template: `
    @if (allowFullscreen() && showFullscreenButton() && panels().length > 0) {
      <div class="viz-toolbar">
        <button
          type="button"
          class="ghost sm"
          (click)="openFullscreen()"
          title="Open visualization in full screen"
          aria-label="Open visualization in full screen"
        >Full screen</button>
      </div>
    }

    <div
      class="viz-shell"
      [class.viz-fs-backdrop]="fullscreen()"
      (click)="fullscreen() && closeFullscreen()"
    >
      <section
        class="viz-stage"
        [class.viz-fs-modal]="fullscreen()"
        [attr.role]="fullscreen() ? 'dialog' : null"
        [attr.aria-modal]="fullscreen() ? 'true' : null"
        [attr.aria-label]="fullscreen() ? fullscreenTitle() : null"
        [lkFocusTrap]="fullscreen()"
        [trapEscape]="fullscreen()"
        (escapeClose)="closeFullscreen()"
        (click)="fullscreen() && $event.stopPropagation()"
      >
        @if (fullscreen()) {
          <header class="viz-fs-head">
            <span class="viz-fs-title">{{ fullscreenTitle() }}</span>
            <button
              type="button"
              class="ghost sm"
              (click)="closeFullscreen()"
              title="Exit full screen (Esc)"
              aria-label="Exit full screen"
            >✕</button>
          </header>
        }

        <div class="viz-body" [class.viz-fs-body]="fullscreen()">
          <div class="panels" [class.multi]="panels().length > 1" [class.is-fs]="fullscreen()">
            @for (p of panels(); track $index) {
              <section class="panel" [class.wide]="p.wide">
                @if (panels().length > 1 && p.title) {
                  <h3 class="mb-0">{{ p.title }}</h3>
                }
                @if (p.subtitle) {
                  <p class="muted mb-0">{{ p.subtitle }}</p>
                }
                @if (p.graph; as g) {
                  <lk-graph-canvas
                    [graph]="g"
                    [selectedId]="selected()?.id ?? null"
                    [fullscreen]="fullscreen()"
                    (nodeSelect)="selectDetail($event)"
                    (clearSelect)="selected.set(null)"
                  />
                }
                @if (p.chart; as c) {
                  <lk-chart-canvas [chart]="c" [selectedId]="selected()?.id ?? null" [fullscreen]="fullscreen()" (pointSelect)="selectDetail($event)" />
                }
                @if (p.flow; as f) {
                  <svg class="flow" [class.fs]="fullscreen()" [attr.viewBox]="'-135 -8 ' + (FLOW_W + 270) + ' ' + (FLOW_H + 16)" role="group" aria-label="Flow diagram">
                    @for (b of f.bands; track $index) {
                      <path
                        class="band"
                        role="button"
                        tabindex="0"
                        [attr.aria-label]="b.label"
                        [class.selected]="selected()?.id === b.detail.id"
                        [attr.d]="b.path"
                        [attr.fill]="themeColor(b.color)"
                        (click)="selectDetail(b.detail)"
                        (keydown.enter)="selectDetail(b.detail)"
                      ><title>{{ b.label }}</title></path>
                    }
                    @for (n of f.nodes; track n.id) {
                      <g class="stage" role="button" tabindex="0" [attr.aria-label]="n.label" [class.selected]="selected()?.id === n.id"
                        (click)="selectDetail(n.detail)" (keydown.enter)="selectDetail(n.detail)">
                        <title>{{ n.label }}: {{ n.detail.value }}</title>
                        <rect [attr.x]="n.x - 7" [attr.y]="n.y0" width="14" [attr.height]="max(n.y1 - n.y0, 4)" rx="3" [attr.fill]="themeColor(n.color)" />
                        <text [attr.x]="n.x > FLOW_W / 2 ? n.x + 11 : n.x - 11" [attr.y]="(n.y0 + n.y1) / 2 + 4"
                          [attr.text-anchor]="n.x > FLOW_W / 2 ? 'start' : 'end'">{{ clip(n.label, 22) }}</text>
                      </g>
                    }
                  </svg>
                }
                @if (p.matrix; as m) {
                  <div class="table-wrap matrix" [class.fs]="fullscreen()">
                    <table>
                      <thead>
                        <tr>
                          <th>{{ m.valueLabel }}</th>
                          @for (c of m.cols; track c.id) {
                            <th [class.selected]="selected()?.id === c.id" [title]="c.summary || c.label">
                              <button type="button" class="link-btn" (click)="selectDetail(c)">{{ c.label }}</button>
                            </th>
                          }
                        </tr>
                      </thead>
                      <tbody>
                        @for (r of m.rows; track r.id; let ri = $index) {
                          <tr>
                            <th [class.selected]="selected()?.id === r.id" [title]="r.summary || r.label">
                              <button type="button" class="link-btn" (click)="selectDetail(r)">{{ r.label }}</button>
                            </th>
                            @for (cell of m.cells[ri]; track $index) {
                              @if (cell) {
                                <td class="cell" [class.unfilled]="isUnfilledCell(cell)" [class.selected]="isCellSelected(cell)">
                                  @if (!isUnfilledCell(cell)) {
                                    <span class="shade" [style.background]="themeColor(cell.color)" [style.opacity]="cell.opacity"></span>
                                  }
                                  <button type="button" class="cell-btn mono" [class.muted]="isUnfilledCell(cell)" [attr.aria-label]="cell.detail.label + ': ' + cell.text" (click)="selectDetail(cell.detail)">
                                    {{ cell.text }}
                                  </button>
                                </td>
                              } @else {
                                <td class="cell muted" title="Not read for this">—</td>
                              }
                            }
                          </tr>
                        }
                      </tbody>
                    </table>
                  </div>
                }
                @if (p.description) {
                  <p class="prose-sm mb-0">{{ p.description }}</p>
                }
              </section>
            }
          </div>

          @if (selected(); as d) {
            <div #detailEl class="node-detail" aria-live="polite" tabindex="-1">
              <div class="row between mb-xs">
                <div class="row">
                  <strong>{{ d.label }}</strong>
                  @if (d.id !== d.label) {
                    <span class="mono muted">{{ d.id }}</span>
                  }
                  @if (d.group) {
                    <span class="chip">{{ d.group }}</span>
                  }
                  @if (d.value) {
                    <span class="mono">{{ d.value }}</span>
                  }
                </div>
                <div class="row">
                  @for (a of actions()(d.id); track a.label) {
                    <button type="button" class="sm" (click)="a.run()">{{ a.label }}</button>
                  }
                  @if (canOpen(d.id)) {
                    <button type="button" class="sm primary" (click)="openRecord.emit(d.id)">Open →</button>
                  }
                  <button type="button" class="ghost sm" (click)="selected.set(null)">Close</button>
                </div>
              </div>
              @if (d.summary && d.summary !== d.label) {
                <p class="prose-sm mb-xs">{{ d.summary }}</p>
              }
              @if (d.citations.length > 0) {
                <div class="evidence-row">
                  <span class="evidence-label muted">Evidence:</span>
                  @for (c of d.citations; track $index) {
                    <button
                      type="button"
                      class="evidence-chip"
                      [attr.title]="citationTitle(c) || null"
                      (click)="openCitation(c)"
                    >{{ citationLabel(c) }}</button>
                  }
                </div>
              }
            </div>
          }
        </div>
      </section>
    </div>
  `,
  styles: [`
    .viz-toolbar { display: flex; justify-content: flex-end; margin-bottom: 0.35rem; }
    .panels { display: grid; gap: 0.9rem; }
    .panels.multi { grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); }
    .panel { display: grid; gap: 0.45rem; align-content: start; min-width: 0; }
    .panel.wide { grid-column: 1 / -1; }
    .flow { width: 100%; max-height: 480px; display: block; background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius-sm); }
    .flow.fs { max-height: calc(100vh - 200px); }
    .band { fill-opacity: 0.32; cursor: pointer; }
    .band:hover, .band:focus-visible, .band.selected { fill-opacity: 0.6; outline: none; }
    .stage { cursor: pointer; }
    .stage:focus { outline: none; }
    .stage text { font-size: 12px; fill: var(--fg); }
    .stage.selected rect, .stage:hover rect, .stage:focus-visible rect { stroke: var(--human); stroke-width: 2.5; }
    .matrix { max-height: 520px; overflow: auto; }
    .matrix.fs { max-height: calc(100vh - 200px); }
    .cell { position: relative; text-align: center; padding: 0; }
    .cell.unfilled { background: transparent; }
    .shade { position: absolute; inset: 1px; border-radius: 2px; pointer-events: none; }
    .cell-btn { position: relative; width: 100%; border: 0; background: none; color: var(--fg); padding: 0.35rem 0.5rem; cursor: pointer; }
    .cell-btn.muted { color: var(--muted); }
    .selected.cell, th.selected { box-shadow: inset 0 0 0 2px var(--human); }
    .node-detail { margin-top: 0.75rem; padding: 0.65rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
    .mb-xs { margin-bottom: 0.3rem; }
    .evidence-row { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0.35rem 0.45rem; }
    .evidence-label { font-size: var(--text-xs); flex: 0 0 auto; padding-top: 0.22rem; }
    .evidence-chip {
      display: inline-flex;
      align-items: center;
      min-height: 24px;
      max-width: 100%;
      padding: 0.2rem 0.55rem;
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      background: var(--surface);
      color: var(--accent);
      font-family: var(--font-ui);
      font-size: var(--text-xs);
      font-weight: 500;
      line-height: 1.3;
      text-align: left;
      white-space: normal;
      overflow-wrap: anywhere;
      cursor: pointer;
    }
    .evidence-chip:hover:not(:disabled) {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: var(--accent);
    }
    .viz-fs-backdrop {
      position: fixed;
      inset: 0;
      padding: 0;
      background: var(--surface);
      display: flex;
      z-index: 93;
    }
    .viz-fs-modal {
      width: 100vw;
      height: 100vh;
      max-width: none;
      max-height: none;
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border: 0;
      border-radius: 0;
      overflow: hidden;
    }
    .viz-fs-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      padding: 0.45rem 0.9rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      flex: 0 0 auto;
    }
    .viz-fs-title {
      font-size: 0.9rem;
      font-weight: 600;
      color: var(--text);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .viz-fs-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
      padding: 0.95rem 1.15rem;
    }
  `],
})
export class VizViewComponent implements OnDestroy {
  protected readonly cite = inject(CiteModalService);
  private readonly theme = inject(ThemeService);

  readonly panels = input.required<VizPanel[]>();
  /** Optional title shown in the full-screen header (named vizTitle to avoid colliding with HTML title tooltip). */
  readonly vizTitle = input<string>('');
  /** Whether to allow full-screen mode. */
  readonly allowFullscreen = input<boolean>(true);
  /** Whether to render the built-in inline Full screen toolbar button (set false when hosted in a card header). */
  readonly showFullscreenButton = input<boolean>(true);
  /** True for manuscript/grading visualizations so bare dossier source refs open directly instead of research reference resolution. */
  readonly grading = input<boolean>(false);
  /** Source slugs and ids that can be opened, next to knowledge items and quotes. */
  readonly sourceRefs = input<ReadonlySet<string>>(new Set());
  /** Extra buttons for the selected element. */
  readonly actions = input<(id: string) => { label: string; run: () => void }[]>(() => []);
  readonly openRecord = output<string>();

  readonly fullscreen = signal(false);
  private unlockBodyScroll: (() => void) | null = null;

  protected readonly fullscreenTitle = computed<string>(() => {
    const t = this.vizTitle().trim();
    if (t) return t;
    const ps = this.panels();
    if (ps.length === 1 && ps[0].title) return ps[0].title;
    return 'Visualization';
  });

  private readonly detailEl = viewChild<ElementRef<HTMLElement>>('detailEl');
  private readonly scrollDetailTick = signal(0);
  private readonly dark = computed(() => isThemeDark(this.theme));

  protected readonly citationLabels = computed<Record<string, string>>(() => {
    const merged: Record<string, string> = {};
    for (const p of this.panels()) {
      if (p.citationLabels) {
        Object.assign(merged, p.citationLabels);
      }
    }
    return merged;
  });

  protected readonly selected = linkedSignal<VizPanel[], VizDetail | null>({
    source: this.panels,
    computation: (panels, previous) => {
      const prev = previous?.value;
      if (!prev) return null;
      return findDetailInPanels(panels, prev.id);
    },
  });

  protected readonly FLOW_W = FLOW_W;
  protected readonly FLOW_H = FLOW_H;
  protected readonly max = Math.max;
  protected readonly clip = clip;

  constructor() {
    let lastTick = 0;
    afterRenderEffect(() => {
      const tick = this.scrollDetailTick();
      const el = this.detailEl()?.nativeElement;
      if (!el || tick === lastTick) return;
      lastTick = tick;
      scrollIntoViewRespectingMotion(el, { block: 'nearest' });
    });
  }

  ngOnDestroy(): void {
    this.releaseBodyScroll();
  }

  openFullscreen(): void {
    if (!this.allowFullscreen() || this.panels().length === 0 || this.fullscreen()) return;
    this.unlockBodyScroll = lockBodyScroll();
    this.fullscreen.set(true);
  }

  closeFullscreen(): void {
    this.fullscreen.set(false);
    this.releaseBodyScroll();
  }

  private releaseBodyScroll(): void {
    if (this.unlockBodyScroll) {
      const fn = this.unlockBodyScroll;
      this.unlockBodyScroll = null;
      fn();
    }
  }

  @HostListener('document:keydown.escape')
  protected onEscape(): void {
    if (!this.selected()) return;
    if (typeof document !== 'undefined' && document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
    this.selected.set(null);
  }

  protected selectDetail(detail: VizDetail): void {
    this.selected.set(detail);
    this.scrollDetailTick.update((n) => n + 1);
  }

  protected themeColor(hex: string): string {
    return adaptDarkColor(hex, this.dark());
  }

  protected isUnfilledCell(cell: MatrixCell): boolean {
    return cell.opacity <= 0 || UNFILLED_MATRIX_LABELS.has(cell.text.trim().toLowerCase());
  }

  protected canOpen(id: string): boolean {
    return isRecordId(id) || this.sourceRefs().has(id);
  }

  protected isCellSelected(cell: MatrixCell): boolean {
    const id = this.selected()?.id;
    return id === cell.detail.id || id === cell.row || id === cell.col;
  }

  openCitation(raw: string): void {
    const target = citationTarget(raw);
    if (this.grading()) {
      this.cite.openVizRecord(target, true);
    } else {
      this.cite.openTarget(target);
    }
  }

  citationLabel(raw: string): string {
    const labels = this.citationLabels();
    const resolved = labels[raw] ?? labels[raw.trim()];
    return resolved && resolved.trim() ? resolved : raw;
  }

  citationTitle(raw: string): string {
    const label = this.citationLabel(raw);
    return label !== raw ? raw : '';
  }
}

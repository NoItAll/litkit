import { Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { ThemeService, type ThemeMode } from '../core/theme.service';
import { CHART_H, CHART_W, type ChartModel, type ChartPoint, type ChartScene, type VizDetail, chartScene, vizColor } from '../core/viz-model';

const DARK_PALETTE_MAP: Readonly<Record<string, string>> = {
  '#3346D3': '#7C8CFF',
  '#4F46E5': '#938CFF',
  '#2563EB': '#60A5FA',
  '#7C3AED': '#A78BFA',
  '#DC2626': '#F87171',
  '#0D9488': '#2DD4BF',
  '#059669': '#34D399',
  '#DB2777': '#F472B6',
  '#D97706': '#FBBF24',
  '#EA580C': '#FB923C',
  '#64748B': '#94A3B8',
};

/** Maps palette colors to brighter, WCAG-legible variants when rendered on dark surfaces (U5-37). */
export function adaptDarkColor(hex: string, dark: boolean): string {
  if (!dark || !hex) return hex;
  return DARK_PALETTE_MAP[hex.trim().toUpperCase()] ?? hex;
}

export function isDarkTheme(mode: ThemeMode, systemDark: boolean): boolean {
  return mode === 'dark' || (mode === 'auto' && systemDark);
}

/** Bar, line, area, scatter, timeline and forest charts; all geometry comes from `chartScene`. */
@Component({
  selector: 'lk-chart-canvas',
  standalone: true,
  template: `
    @let s = scene();
    @let h = viewH();
    <div class="chart-wrap">
      <svg class="canvas" [class.tall]="h > H" [attr.viewBox]="'0 0 ' + W + ' ' + h" role="group" [attr.aria-label]="chart().type + ' chart'">
        @for (t of s.yTicks; track $index) {
          @if (!s.xGrid) {
            <line class="grid" [attr.x1]="s.plot.x" [attr.x2]="s.plot.x + s.plot.w" [attr.y1]="t.at" [attr.y2]="t.at" />
          }
          <text class="tick" [attr.x]="s.plot.x - 7" [attr.y]="t.at + 3" text-anchor="end">{{ t.label }}</text>
        }
        @for (t of s.xTicks; track $index) {
          @if (s.xGrid) {
            <line class="grid" [attr.x1]="t.at" [attr.x2]="t.at" [attr.y1]="s.plot.y" [attr.y2]="s.plot.y + s.plot.h" />
          }
          <text class="tick" [attr.x]="t.at" [attr.y]="s.plot.y + s.plot.h + 15" text-anchor="middle">{{ t.label }}</text>
        }
        <line class="axis" [attr.x1]="s.plot.x" [attr.x2]="s.plot.x + s.plot.w" [attr.y1]="s.plot.y + s.plot.h" [attr.y2]="s.plot.y + s.plot.h" />
        @if (s.zero !== undefined) {
          <line class="axis" [attr.x1]="s.plot.x" [attr.x2]="s.plot.x + s.plot.w" [attr.y1]="s.zero" [attr.y2]="s.zero" />
        }
        @for (l of s.lines; track $index) {
          @if (l.fill) {
            <path [attr.d]="l.fill" [attr.fill]="l.color" fill-opacity="0.16" />
          }
          <path [attr.d]="l.path" fill="none" [attr.stroke]="l.color" stroke-width="2.2" />
        }
        @for (m of s.marks; track $index) {
          <g
            class="pt"
            role="button"
            tabindex="0"
            [attr.aria-label]="m.title"
            [class.selected]="selectedId() === m.point.id"
            (click)="pick(m.point)"
            (keydown.enter)="pick(m.point)"
            (keydown.space)="$event.preventDefault(); pick(m.point)"
          >
            <title>{{ m.title }}</title>
            @if (m.stem !== undefined) {
              <line [attr.x1]="m.x" [attr.x2]="m.x" [attr.y1]="m.stem" [attr.y2]="m.y" [attr.stroke]="m.color" stroke-opacity="0.4" />
            }
            @if (m.whisker; as w) {
              <line [attr.x1]="w.x1" [attr.x2]="w.x2" [attr.y1]="m.y" [attr.y2]="m.y" [attr.stroke]="m.color" stroke-width="2" />
              <line [attr.x1]="w.x1" [attr.x2]="w.x1" [attr.y1]="m.y - 4" [attr.y2]="m.y + 4" [attr.stroke]="m.color" stroke-width="2" />
              <line [attr.x1]="w.x2" [attr.x2]="w.x2" [attr.y1]="m.y - 4" [attr.y2]="m.y + 4" [attr.stroke]="m.color" stroke-width="2" />
            }
            @if (m.shape === 'rect') {
              <rect class="mark" [attr.x]="m.x" [attr.y]="m.y" [attr.width]="m.w" [attr.height]="m.h" rx="2" [attr.fill]="m.color" />
            } @else {
              <circle class="mark" [attr.cx]="m.x" [attr.cy]="m.y" [attr.r]="m.r" [attr.fill]="m.color" fill-opacity="0.88" />
            }
          </g>
        }
        @for (g of s.guides; track $index) {
          <line class="guide" [attr.x1]="g.x1" [attr.x2]="g.x2" [attr.y1]="g.y1" [attr.y2]="g.y2" [attr.stroke]="g.color" />
          <text class="guide-label" [attr.x]="g.x2 - 4" [attr.y]="g.y1 + 11" text-anchor="end">{{ g.label }}</text>
        }
        @if (chart().type === 'forest') {
          <text class="axis-label" [attr.x]="s.plot.x + s.plot.w / 2" [attr.y]="h - 8" text-anchor="middle">{{ chart().yLabel }}</text>
        } @else {
          <text class="axis-label" [attr.x]="s.plot.x + s.plot.w / 2" [attr.y]="h - 8" text-anchor="middle">{{ chart().xLabel }}</text>
          <text class="axis-label" x="14" [attr.y]="s.plot.y + s.plot.h / 2" text-anchor="middle"
            [attr.transform]="'rotate(-90 14 ' + (s.plot.y + s.plot.h / 2) + ')'">{{ chart().yLabel }}</text>
        }
      </svg>
      @if (chart().series.length > 1) {
        <div class="row legend">
          @for (x of legend(); track $index) {
            <span class="muted"><span class="swatch" [style.background]="x.color"></span>{{ x.name }}</span>
          }
        </div>
      }
    </div>
  `,
  styles: [`
    .chart-wrap { border: 1px solid var(--border); border-radius: var(--radius); padding: 0.65rem; background: var(--surface); overflow-y: auto; max-height: 640px; }
    .canvas { width: 100%; max-height: 460px; display: block; background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius-sm); }
    .canvas.tall { max-height: none; }
    .grid { stroke: var(--border); stroke-width: 1; }
    .axis { stroke: var(--border-strong); stroke-width: 1.5; }
    .guide { stroke-width: 1.4; stroke-dasharray: 5, 4; }
    .guide-label { font-size: 10px; fill: var(--fg); stroke: var(--bg); stroke-width: 3; paint-order: stroke; font-weight: 600; }
    .tick { font-size: 10px; fill: var(--muted); }
    .axis-label { font-size: 11px; fill: var(--fg); }
    .pt { cursor: pointer; }
    .pt:focus { outline: none; }
    .pt:hover .mark, .pt:focus-visible .mark { stroke: var(--accent); stroke-width: 2.5; }
    .pt.selected .mark { stroke: var(--human); stroke-width: 3; }
    .legend { gap: 0.9rem; margin-top: 0.5rem; flex-wrap: wrap; }
    .swatch { display: inline-block; width: 0.7rem; height: 0.7rem; border-radius: 2px; margin-right: 0.3rem; }
  `],
})
export class ChartCanvasComponent {
  private readonly theme = inject(ThemeService);
  private readonly destroyRef = inject(DestroyRef);

  readonly chart = input.required<ChartModel>();
  readonly selectedId = input<string | null>(null);
  readonly pointSelect = output<VizDetail>();

  private readonly systemDark = signal(
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false,
  );
  private readonly dark = computed(() => isDarkTheme(this.theme.mode(), this.systemDark()));

  protected readonly W = CHART_W;
  protected readonly H = CHART_H;

  private readonly rawScene = computed(() => chartScene(this.chart()));

  /** Expand forest plots vertically when many studies are plotted so row labels never overlap (U5-21). */
  protected readonly viewH = computed(() => {
    if (this.chart().type !== 'forest') return CHART_H;
    const rows = this.rawScene().marks.length;
    return rows > 16 ? Math.max(CHART_H, rows * 18 + 64) : CHART_H;
  });

  protected readonly scene = computed<ChartScene>(() => {
    const base = this.rawScene();
    const dark = this.dark();
    const h = this.viewH();
    const color = (c: string) => adaptDarkColor(c, dark);

    if (this.chart().type === 'forest' && h > CHART_H) {
      const plotH = h - 60;
      const step = plotH / Math.max(base.marks.length, 1);
      const rowY = (i: number) => Number((base.plot.y + (i + 0.5) * step).toFixed(1));
      return {
        ...base,
        plot: { ...base.plot, h: plotH },
        yTicks: base.yTicks.map((t, i) => ({ ...t, at: rowY(i) })),
        guides: base.guides.map((g) => ({ ...g, y2: base.plot.y + plotH, color: color(g.color) })),
        lines: base.lines.map((l) => ({ ...l, color: color(l.color) })),
        marks: base.marks.map((m, i) => ({ ...m, y: rowY(i), color: color(m.color) })),
      };
    }

    return {
      ...base,
      guides: base.guides.map((g) => ({ ...g, color: color(g.color) })),
      lines: base.lines.map((l) => ({ ...l, color: color(l.color) })),
      marks: base.marks.map((m) => ({ ...m, color: color(m.color) })),
    };
  });

  protected readonly legend = computed(() => {
    const dark = this.dark();
    return this.chart().series.map((s, i) => ({ name: s.name, color: adaptDarkColor(vizColor(s.color, i), dark) }));
  });

  constructor() {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      const onChange = (e: MediaQueryListEvent) => this.systemDark.set(e.matches);
      mql.addEventListener?.('change', onChange);
      this.destroyRef.onDestroy(() => mql.removeEventListener?.('change', onChange));
    }
  }

  protected pick(p: ChartPoint): void {
    this.pointSelect.emit(p.detail ?? { id: p.id, label: p.label, value: String(p.y), citations: [] });
  }
}

import { Component, DestroyRef, ElementRef, computed, inject, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { ThemeService } from '../core/theme.service';
import { type Box, type GraphModel, type PlacedNode, type VizDetail, boundsOf, clip, edgePath, fittingLabels, placeNodes, vizColor } from '../core/viz-model';
import { adaptDarkColor, isDarkTheme } from './chart-canvas.component';

const DRAG_THRESHOLD = 4;
const unitOf = (v: Box): number => Math.max(1, v.w / 740, v.h / 460);

/** Minimum readable screen radius (in SVG drawing units) so circle nodes never shrink to tiny dots (U5-6). */
export function effectiveCircleRadius(baseHw: number, unit: number): number {
  return Math.max(baseHw, 6.5 * unit);
}

/** True when two node lists contain the exact same set of node IDs (for preserving zoom/pan across SSE updates, U5-18). */
export function sameGraphNodeIds(prev: readonly { id: string }[], next: readonly { id: string }[]): boolean {
  if (prev.length !== next.length) return false;
  const set = new Set(prev.map((n) => n.id));
  if (set.size !== prev.length) return false;
  return next.every((n) => set.has(n.id));
}

/** Interactive node-link diagram: select, drag nodes, pan the background, zoom with the buttons or Ctrl/Cmd + wheel. */
@Component({
  selector: 'lk-graph-canvas',
  standalone: true,
  template: `
    <div class="graph-wrap" (keydown.escape)="clearSelect.emit()">
      <div class="row between mb-sm">
        <span class="muted mono">{{ graph().nodes.length }} nodes · {{ graph().edges.length }} edges</span>
        <div class="row">
          <button type="button" class="sm" (click)="zoom(0.8)" aria-label="Zoom in">+</button>
          <button type="button" class="sm" (click)="zoom(1.25)" aria-label="Zoom out">−</button>
          <button type="button" class="sm ghost" (click)="reset()">Reset</button>
          @if (!asList()) {
            <button type="button" class="sm ghost" [attr.aria-pressed]="expanded()" (click)="expanded.set(!expanded())">
              {{ expanded() ? 'Compact' : 'Larger' }}
            </button>
          }
          <button type="button" class="sm ghost" [attr.aria-pressed]="asList()" (click)="asList.set(!asList())">
            {{ asList() ? 'Graph' : 'List' }}
          </button>
        </div>
      </div>
      @if (graph().nodes.length === 0) {
        <div class="muted empty-graph">No nodes to display.</div>
      } @else if (asList()) {
        <ul class="plain-list">
          @for (n of placed(); track n.id) {
            <li>
              <button type="button" class="link-btn" (click)="pick(n)">{{ n.label || n.id }}</button>
              @for (e of outgoing(n.id); track $index) {
                <div class="muted sub">{{ e }}</div>
              }
            </li>
          }
        </ul>
      } @else {
        <svg
          #svg
          class="canvas"
          [class.expanded]="expanded()"
          [attr.viewBox]="viewBox()"
          role="group"
          aria-label="Graph"
          (pointerdown)="startPan($event)"
          (pointermove)="move($event)"
          (pointerup)="end($event)"
          (pointercancel)="end($event)"
          (wheel)="wheel($event)"
        >
          @for (c of frames(); track c.id) {
            <rect class="frame" [attr.x]="c.x" [attr.y]="c.y" [attr.width]="c.w" [attr.height]="c.h" rx="10"
              [attr.fill]="c.color" [attr.stroke]="c.color" [attr.stroke-dasharray]="c.dashed ? '6,4' : null" />
            <text class="frame-label" [attr.x]="c.x + 10" [attr.y]="c.y + 16" [attr.fill]="c.color">{{ c.title }}</text>
          }
          @for (e of edges(); track $index) {
            <g class="edge" [class.dim]="!e.near" (click)="nodeSelect.emit(e.detail)">
              <path class="edge-hit" [attr.d]="e.path" />
              <path class="edge-line" [attr.d]="e.path" [style.stroke]="e.color" [attr.stroke-width]="e.width" [attr.stroke-dasharray]="e.dash" />
              @for (a of e.arrows; track $index) {
                <polygon [class.edge-arrow]="!e.color" [attr.points]="a" [attr.fill]="e.color" />
              }
              @if (e.label && (unit() < 1.8 || (focused() && e.near))) {
                <text class="edge-label" [style.font-size.px]="10 * unit()" [attr.x]="e.lx" [attr.y]="e.ly">{{ e.label }}</text>
              }
            </g>
          }
          @for (n of placed(); track n.id) {
            <g
              class="node"
              role="button"
              tabindex="0"
              [attr.aria-label]="n.label || n.id"
              [class.selected]="selectedId() === n.id"
              [class.dim]="!near().has(n.id)"
              (pointerdown)="startNode($event, n)"
              (keydown.enter)="pick(n)"
              (keydown.space)="$event.preventDefault(); pick(n)"
            >
              <title>{{ nodeTooltip(n) }}</title>
              @if (n.boxed) {
                <rect class="box" [attr.x]="n.cx - n.hw" [attr.y]="n.cy - n.hh" [attr.width]="n.hw * 2" [attr.height]="n.hh * 2" rx="7" [attr.stroke]="nodeColor(n)" />
                <path [attr.d]="strip(n)" [attr.fill]="nodeColor(n)" />
                @for (l of n.lines; track $index) {
                  <text class="node-label" [attr.x]="n.cx + 2" [attr.y]="lineY(n, $index)">{{ l }}</text>
                }
                @if (n.subtitle) {
                  <text class="node-sub" [attr.x]="n.cx + 2" [attr.y]="lineY(n, n.lines.length)">{{ clip(n.subtitle, 28) }}</text>
                }
              } @else {
                @let r = circleRadius(n);
                <circle [attr.cx]="n.cx" [attr.cy]="n.cy" [attr.r]="r" [attr.fill]="nodeColor(n)" />
                <text class="node-label" [class.crowded]="!labelled().has(n.id)" [style.font-size.px]="11 * unit()"
                  [attr.x]="n.cx" [attr.y]="n.cy + r + 2 + 11 * unit()">{{ n.lines[0] }}</text>
              }
            </g>
          }
        </svg>
      }
    </div>
  `,
  styles: [`
    .graph-wrap { border: 1px solid var(--border); border-radius: var(--radius); padding: 0.65rem; background: var(--surface); }
    .mb-sm { margin-bottom: 0.45rem; }
    .empty-graph { padding: 1.5rem 1rem; text-align: center; background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius-sm); }
    .canvas {
      width: 100%; height: 460px; display: block; background: var(--bg); border: 1px solid var(--border);
      border-radius: var(--radius-sm); cursor: grab; touch-action: none; user-select: none;
    }
    .canvas.expanded { height: min(75vh, 720px); }
    .canvas:active { cursor: grabbing; }
    .frame { fill-opacity: 0.06; stroke-opacity: 0.5; stroke-width: 1.4; }
    .frame-label { font-size: 11px; font-weight: 700; }
    .edge { cursor: pointer; }
    .edge-hit { fill: none; stroke: transparent; stroke-width: 12; }
    .edge-line { fill: none; stroke: var(--muted); stroke-opacity: 0.75; }
    .edge-arrow { fill: var(--muted); }
    .edge-label { font-size: 10px; fill: var(--fg); text-anchor: middle; stroke: var(--bg); stroke-width: 3; paint-order: stroke; }
    .node { cursor: pointer; }
    .node circle { stroke: var(--surface); stroke-width: 2; }
    .node .box { fill: var(--surface); stroke-width: 1.8; }
    .node:hover circle, .node:hover .box, .node:focus-visible circle, .node:focus-visible .box { stroke: var(--accent); stroke-width: 3; }
    .node:focus { outline: none; }
    .node.selected circle, .node.selected .box { stroke: var(--human); stroke-width: 3.5; }
    .node-label { font-size: 11px; font-weight: 600; fill: var(--fg); text-anchor: middle; }
    .node:not(:hover, :focus-visible) .crowded { opacity: 0; }
    .node circle ~ .node-label { stroke: var(--bg); stroke-width: 3; paint-order: stroke; }
    .node-sub { font-size: 9.5px; fill: var(--muted); text-anchor: middle; }
    .dim { opacity: 0.28; }
    .plain-list { max-height: 460px; overflow: auto; margin: 0; padding-left: 1.1rem; }
    .plain-list li { margin-bottom: 0.3rem; }
    .sub { font-size: 0.82rem; }
  `],
})
export class GraphCanvasComponent {
  private readonly theme = inject(ThemeService);
  private readonly destroyRef = inject(DestroyRef);

  readonly graph = input.required<GraphModel>();
  readonly selectedId = input<string | null>(null);
  readonly nodeSelect = output<VizDetail>();
  readonly clearSelect = output<void>();

  protected readonly clip = clip;
  protected readonly asList = signal(false);
  protected readonly expanded = signal(false);
  private readonly svg = viewChild<ElementRef<SVGSVGElement>>('svg');
  private readonly systemDark = signal(
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false,
  );
  private readonly dark = computed(() => isDarkTheme(this.theme.mode(), this.systemDark()));

  private readonly base = computed(() => placeNodes(this.graph().nodes));
  private readonly moved = linkedSignal<PlacedNode[], ReadonlyMap<string, { cx: number; cy: number }>>({
    source: this.base,
    computation: (nodes, previous) => {
      if (previous && sameGraphNodeIds(previous.source, nodes)) return previous.value;
      return new Map();
    },
  });
  private readonly view = linkedSignal<PlacedNode[], Box>({
    source: this.base,
    computation: (nodes, previous) => {
      if (previous && sameGraphNodeIds(previous.source, nodes)) return previous.value;
      return this.fit(nodes);
    },
  });
  private drag: { pointer: number; x: number; y: number; node: PlacedNode | null; active: boolean; onBg: boolean } | null = null;

  constructor() {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      const onChange = (e: MediaQueryListEvent) => this.systemDark.set(e.matches);
      mql.addEventListener?.('change', onChange);
      this.destroyRef.onDestroy(() => mql.removeEventListener?.('change', onChange));
    }
  }

  protected readonly viewBox = computed(() => {
    const v = this.view();
    return `${v.x} ${v.y} ${v.w} ${v.h}`;
  });

  /** Drawing units per screen pixel (at the usual panel size), so circle labels keep their size when a graph is large. */
  protected readonly unit = computed(() => unitOf(this.view()));

  protected readonly placed = computed(() => {
    const moved = this.moved();
    return moved.size ? this.base().map((n) => ({ ...n, ...moved.get(n.id) })) : this.base();
  });

  /** Selected node and its neighbours; every node when nothing in this graph is selected. */
  protected readonly near = computed<ReadonlySet<string>>(() => {
    const sel = this.selectedId();
    const all = new Set(this.graph().nodes.map((n) => n.id));
    if (!sel || !all.has(sel)) return all;
    const out = new Set([sel]);
    for (const e of this.graph().edges) {
      if (e.source === sel) out.add(e.target);
      if (e.target === sel) out.add(e.source);
    }
    return out;
  });

  protected readonly focused = computed(() => !!this.selectedId() && this.graph().nodes.some((n) => n.id === this.selectedId()));

  /** Labels with room to be read: the selection first, then the best connected nodes. */
  protected readonly labelled = computed(() => {
    const links = new Map<string, number>();
    for (const e of this.graph().edges) for (const id of [e.source, e.target]) links.set(id, (links.get(id) ?? 0) + 1);
    const near = this.near();
    const rank = (n: PlacedNode) => (n.id === this.selectedId() ? 1e9 : 0) + (near.has(n.id) ? 1e6 : 0) + (links.get(n.id) ?? 0);
    return fittingLabels([...this.placed()].sort((a, b) => rank(b) - rank(a)), this.unit());
  });

  protected readonly edges = computed(() => {
    const { edges, vertical } = this.graph();
    const u = this.unit();
    const dark = this.dark();
    const byId = new Map(
      this.placed().map((n) => {
        if (n.boxed) return [n.id, n] as const;
        const r = effectiveCircleRadius(n.hw, u);
        return [n.id, { ...n, hw: r, hh: r }] as const;
      }),
    );
    const pair = (s: string, t: string) => (s < t ? `${s}\u0000${t}` : `${t}\u0000${s}`);
    const totals = new Map<string, number>();
    const seen = new Map<string, number>();
    for (const e of edges) totals.set(pair(e.source, e.target), (totals.get(pair(e.source, e.target)) ?? 0) + 1);
    const sel = this.selectedId();
    const focused = this.focused();
    return edges.flatMap((e) => {
      const a = byId.get(e.source);
      const b = byId.get(e.target);
      if (!a || !b) return [];
      const key = pair(e.source, e.target);
      const slot = seen.get(key) ?? 0;
      seen.set(key, slot + 1);
      return [{
        ...edgePath(e, a, b, slot, totals.get(key) ?? 1, vertical),
        label: e.label ? clip(e.label, 26) : '',
        color: e.color ? adaptDarkColor(vizColor(e.color), dark) : null,
        near: !focused || e.source === sel || e.target === sel,
        detail: e.detail ?? { id: `${e.source} → ${e.target}`, label: e.label ?? 'link', citations: [] },
      }];
    });
  });

  protected readonly frames = computed(() => {
    const nodes = this.placed();
    const dark = this.dark();
    return this.graph().containers.flatMap((c, i) => {
      const inside = nodes.filter((n) => n.container === c.id);
      if (!inside.length) return [];
      const b = boundsOf(inside, 18);
      return [{
        ...b,
        y: b.y - 12,
        h: b.h + 12,
        id: c.id,
        dashed: c.dashed,
        color: adaptDarkColor(vizColor(c.color, i), dark),
        title: clip(c.subtitle ? `${c.label} — ${c.subtitle}` : c.label, 48),
      }];
    });
  });

  /** The whole graph, with room for circle labels at the left and right edge. */
  private fit(nodes: PlacedNode[]): Box {
    const b = boundsOf(nodes, this.graph().containers.length ? 44 : 24);
    const half = (n: PlacedNode) => (n.boxed ? 0 : n.lines[0].length * 4 * unitOf(b));
    const left = Math.min(b.x, ...nodes.map((n) => n.cx - half(n)));
    const right = Math.max(b.x + b.w, ...nodes.map((n) => n.cx + half(n)));
    return { ...b, x: left, w: right - left };
  }

  protected circleRadius(n: PlacedNode): number {
    return effectiveCircleRadius(n.hw, this.unit());
  }

  protected nodeColor(n: PlacedNode): string {
    return adaptDarkColor(n.fill, this.dark());
  }

  protected nodeTooltip(n: PlacedNode): string {
    const main = n.label || n.id;
    return n.subtitle ? `${main} (${n.subtitle})` : main;
  }

  protected strip(n: PlacedNode): string {
    return `M${n.cx - n.hw + 7} ${n.cy - n.hh} a7 7 0 0 0 -7 7 v${n.hh * 2 - 14} a7 7 0 0 0 7 7 Z`;
  }

  protected lineY(n: PlacedNode, index: number): number {
    const rows = n.lines.length + (n.subtitle ? 1 : 0);
    return n.cy - (rows * 13) / 2 + 10 + index * 13;
  }

  protected outgoing(id: string): string[] {
    const label = new Map(this.graph().nodes.map((n) => [n.id, n.label || n.id]));
    return this.graph().edges.filter((e) => e.source === id).map((e) => `${e.label ?? '→'} ${label.get(e.target) ?? e.target}`);
  }

  protected pick(n: PlacedNode): void {
    this.nodeSelect.emit(n.detail ?? { id: n.id, label: n.label || n.id, group: n.group, citations: [] });
  }

  protected startPan(ev: PointerEvent): void {
    const target = ev.target as Element | null;
    const onBg = !target?.closest?.('.edge, .node');
    this.begin(ev, null, onBg);
  }

  protected startNode(ev: PointerEvent, n: PlacedNode): void {
    ev.stopPropagation();
    this.begin(ev, n, false);
  }

  private begin(ev: PointerEvent, node: PlacedNode | null, onBg: boolean): void {
    if (ev.button !== 0) return;
    this.drag = { pointer: ev.pointerId, x: ev.clientX, y: ev.clientY, node, active: false, onBg };
  }

  protected move(ev: PointerEvent): void {
    const d = this.drag;
    const el = this.svg()?.nativeElement;
    if (!d || !el || ev.pointerId !== d.pointer) return;
    const [px, py] = [ev.clientX - d.x, ev.clientY - d.y];
    if (!d.active) {
      if (Math.hypot(px, py) < DRAG_THRESHOLD) return;
      d.active = true;
      // Capture only once it is a drag, so plain clicks on edges still reach the edge.
      el.setPointerCapture(ev.pointerId);
    }
    const unit = this.unitsPerPixel(el);
    d.x = ev.clientX;
    d.y = ev.clientY;
    if (d.node) {
      const cur = this.moved().get(d.node.id) ?? d.node;
      this.moved.set(new Map(this.moved()).set(d.node.id, { cx: cur.cx + px * unit, cy: cur.cy + py * unit }));
    } else {
      this.view.update((v) => ({ ...v, x: v.x - px * unit, y: v.y - py * unit }));
    }
  }

  protected end(ev: PointerEvent): void {
    const d = this.drag;
    this.drag = null;
    if (d?.node && !d.active && ev.type === 'pointerup') {
      this.pick(d.node);
    } else if (d && !d.node && !d.active && d.onBg && ev.type === 'pointerup' && this.selectedId()) {
      this.clearSelect.emit();
    }
  }

  protected wheel(ev: WheelEvent): void {
    if (!ev.ctrlKey && !ev.metaKey) return;
    ev.preventDefault();
    this.zoom(ev.deltaY > 0 ? 1.12 : 0.89);
  }

  protected zoom(factor: number): void {
    const full = boundsOf(this.base(), 24);
    this.view.update((v) => {
      const w = Math.min(full.w * 4, Math.max(full.w / 12, v.w * factor));
      const h = (v.h * w) / v.w;
      return { x: v.x + (v.w - w) / 2, y: v.y + (v.h - h) / 2, w, h };
    });
  }

  protected reset(): void {
    this.moved.set(new Map());
    this.view.set(this.fit(this.base()));
  }

  private unitsPerPixel(el: SVGSVGElement): number {
    const r = el.getBoundingClientRect();
    const v = this.view();
    return Math.max(v.w / Math.max(r.width, 1), v.h / Math.max(r.height, 1));
  }
}

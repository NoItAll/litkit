/**
 * Turns computed visualization layouts (`litkit/viz_engine.py`) into drawable panels and plain SVG geometry.
 * Pure functions only: the drawing rules follow `litkit/viz_export.py`, so screen and SVG export agree.
 */

export const VIZ_PALETTE = ['#3346D3', '#0D9488', '#D97706', '#DC2626', '#7C3AED', '#2563EB', '#059669', '#DB2777', '#EA580C', '#4F46E5'];
const COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** What the detail bar shows for any selected node, edge, point or cell. */
export interface VizDetail {
  id: string;
  label: string;
  group?: string;
  value?: string;
  summary?: string;
  citations: string[];
}

export interface GraphNode {
  id: string;
  label?: string;
  x?: number;
  y?: number;
  group?: string;
  subtitle?: string;
  boxed?: boolean;
  size?: number;
  color?: string;
  container?: string;
  detail?: VizDetail;
}

export interface GraphEdge {
  source: string;
  target: string;
  label?: string;
  directed?: boolean;
  bidirectional?: boolean;
  weight?: number;
  line?: 'solid' | 'dashed' | 'dotted';
  curve?: 'auto' | 'straight' | 'curved' | 'elbow' | 'tree' | 'around';
  color?: string;
  detail?: VizDetail;
}

export interface GraphContainer {
  id: string;
  label: string;
  subtitle?: string;
  color?: string;
  dashed?: boolean;
}

export interface GraphModel {
  nodes: GraphNode[];
  edges: GraphEdge[];
  containers: GraphContainer[];
  vertical: boolean;
}

export interface FlowModel {
  nodes: { id: string; label: string; x: number; y0: number; y1: number; color: string; detail: VizDetail }[];
  bands: { path: string; color: string; label: string; detail: VizDetail }[];
}

export type ChartType = 'bar' | 'stacked_bar' | 'line' | 'area' | 'scatter' | 'timeline' | 'forest';

export interface ChartPoint {
  id: string;
  label: string;
  x: number | string;
  y: number | null;
  low?: number;
  high?: number;
  r?: number;
  detail?: VizDetail;
}

export interface ChartSeries {
  name: string;
  color?: string;
  points: ChartPoint[];
}

export interface ChartModel {
  type: ChartType;
  series: ChartSeries[];
  xType?: 'category' | 'number' | 'year';
  xLabel?: string;
  yLabel?: string;
  yDomain?: [number, number];
  guides?: { axis: 'x' | 'y'; value: number | string; label: string; color?: string }[];
}

export interface MatrixCell {
  value: number | null;
  text: string;
  color: string;
  opacity: number;
  row: string;
  col: string;
  detail: VizDetail;
}

export interface MatrixModel {
  rows: VizDetail[];
  cols: VizDetail[];
  cells: (MatrixCell | null)[][];
  valueLabel: string;
}

export interface VizPanel {
  title: string;
  subtitle: string;
  description: string;
  wide: boolean;
  graph?: GraphModel;
  flow?: FlowModel;
  chart?: ChartModel;
  matrix?: MatrixModel;
}

type Rec = Record<string, unknown>;

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const list = (v: unknown): Rec[] => (Array.isArray(v) ? (v as Rec[]) : []);
const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const round = (v: number, digits = 2): number => Number(v.toFixed(digits));

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function vizColor(value: unknown, index = 0): string {
  const s = str(value).trim();
  return COLOR_RE.test(s) ? s : VIZ_PALETTE[Math.abs(index) % VIZ_PALETTE.length];
}

/** Map agent citation forms (`slug, p. 3`, `slug, tab-2`, `note:slug`, `col:id`) onto targets the reference resolver understands. */
export function citationTarget(citation: string): string {
  const clean = citation.trim();
  const notePref = clean.match(/^note:(.+)$/i);
  if (notePref) return `notes/${notePref[1].trim()}`;
  const m = clean.match(/^([a-z0-9][a-z0-9._-]*)\s*,\s*(.+)$/i);
  if (!m) return clean;
  const page = m[2].match(/^pp?\.?\s*(\d+)/i);
  return page ? `${m[1]}#p${page[1]}` : m[1];
}

/**
 * Reading of a stored relation. `supports` runs from a claim to what it rests on; `contests` is recorded in either
 * direction, so it is worded (and drawn) without one.
 */
export function relationLabel(rel: string, incoming = false): string {
  const names: Record<string, [string, string]> = {
    supports: ['supported by', 'supports'],
    contests: ['disagrees with', 'disagrees with'],
    answers: ['answers', 'answered by'],
    about: ['about', 'subject of'],
  };
  return names[rel]?.[incoming ? 1 : 0] ?? rel;
}

/** True for ids that name a knowledge item, quote, note, collection, review, or visualization. */
export function isRecordId(id: string): boolean {
  return /^(?:(?:fn|fa|sf|mo|rq|q)-[a-z0-9_-]+|(?:note|col|collection|rev|review|viz|visualization):.+|notes\/.+)$/i.test(id);
}

function detailOf(raw: Rec, id: string, label: string, value?: string): VizDetail {
  return {
    id,
    label,
    group: str(raw['group']) || undefined,
    value,
    summary: str(raw['summary']) || undefined,
    citations: Array.isArray(raw['citations']) ? raw['citations'].map(String) : [],
  };
}

// --- Layout payload -> panels ---

export function toPanels(layout: Rec): VizPanel[] {
  if (layout['kind'] === 'dashboard') return list(layout['panels']).flatMap((p) => toPanels(p));
  const panel: VizPanel = {
    title: str(layout['title']),
    subtitle: str(layout['subtitle']),
    description: str(layout['description']),
    wide: layout['span'] === 2,
  };
  switch (str(layout['kind']) || 'graph') {
    case 'chart':
      return [{ ...panel, chart: toChart(layout) }];
    case 'matrix':
      return [{ ...panel, matrix: toMatrix(layout) }];
    case 'flow':
      return [{ ...panel, flow: toFlow(layout) }];
    default:
      return [{ ...panel, graph: toGraph(layout) }];
  }
}

function toGraph(layout: Rec): GraphModel {
  const tree = layout['kind'] === 'hierarchy';
  const opts = (layout['options'] as Rec | undefined) ?? {};
  const showInferred = opts['show_inferred'] !== false;
  const vertical = tree ? layout['orientation'] === 'vertical' : layout['direction'] === 'TB';
  const nodes = list(layout['nodes']).map((n): GraphNode => {
    const id = str(n['id']);
    const label = str(n['label']) || id;
    return {
      id,
      label,
      x: finite(n['x']),
      y: finite(n['y']),
      group: str(n['group']) || undefined,
      subtitle: str(n['subtitle']) || undefined,
      boxed: tree || str(n['shape'] ?? 'circle') !== 'circle',
      size: finite(n['size']),
      color: str(n['color']) || undefined,
      container: str(n['container']) || undefined,
      detail: detailOf(n, id, label, n['value'] !== undefined && n['value'] !== null ? str(n['value']) : undefined),
    };
  });
  const edges = list(layout['edges'])
    .filter((e) => showInferred || !e['inferred'])
    .map((e): GraphEdge => {
      const source = str(e['source'] ?? e['from']);
      const target = str(e['target'] ?? e['to']);
      const label = str(e['label']) || str(e['relation']);
      return {
        source,
        target,
        label: label || undefined,
        directed: !tree && (e['directed'] ?? layout['directed'] ?? true) !== false,
        bidirectional: e['bidirectional'] === true,
        weight: finite(e['weight']),
        line: e['inferred'] ? 'dashed' : ((str(e['style']) || 'solid') as GraphEdge['line']),
        curve: tree ? (layout['orientation'] === 'radial' ? 'straight' : 'tree') : ((str(e['curve']) || 'auto') as GraphEdge['curve']),
        color: str(e['color']) || undefined,
        detail: detailOf(e, `${source} → ${target}`, `${label || 'link'}${e['inferred'] ? ' (inferred)' : ''}`),
      };
    });
  const containers =
    opts['show_containers'] === false
      ? []
      : list(layout['containers']).map((c) => ({
          id: str(c['id']),
          label: str(c['label']) || str(c['id']),
          subtitle: str(c['subtitle']) || undefined,
          color: str(c['color']) || undefined,
          dashed: c['style'] === 'dashed',
        }));
  return { nodes, edges, containers, vertical };
}

export const FLOW_W = 900;
export const FLOW_H = 460;

function toFlow(layout: Rec): FlowModel {
  const nodes = list(layout['nodes']).map((n, i) => {
    const id = str(n['id']);
    const label = str(n['label']) || id;
    return {
      id,
      label,
      x: (finite(n['x']) ?? 0.5) * FLOW_W,
      y0: (finite(n['y0']) ?? 0) * FLOW_H,
      y1: (finite(n['y1']) ?? 0) * FLOW_H,
      color: vizColor(n['color'], i),
      detail: detailOf(n, id, label, str(n['total'])),
    };
  });
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const bands = list(layout['links']).flatMap((l) => {
    const s = byId.get(str(l['source']));
    const t = byId.get(str(l['target']));
    if (!s || !t) return [];
    const [sy0, sy1, ty0, ty1] = ['sy0', 'sy1', 'ty0', 'ty1'].map((k) => round((finite(l[k]) ?? 0) * FLOW_H, 1));
    const x0 = round(s.x + 7, 1);
    const x1 = round(t.x - 7, 1);
    const xm = round((x0 + x1) / 2, 1);
    return [
      {
        path: `M${x0} ${sy0} C${xm} ${sy0} ${xm} ${ty0} ${x1} ${ty0} L${x1} ${ty1} C${xm} ${ty1} ${xm} ${sy1} ${x0} ${sy1} Z`,
        color: str(l['color']) ? vizColor(l['color']) : s.color,
        label: `${s.label} → ${t.label}: ${str(l['value'])}`,
        detail: detailOf(l, `${s.id} → ${t.id}`, str(l['label']) || `${s.label} → ${t.label}`, str(l['value'])),
      },
    ];
  });
  return { nodes, bands };
}

const CHART_TYPES: Record<string, ChartType> = {
  grouped_bar: 'bar',
  stacked_bar: 'stacked_bar',
  line: 'line',
  area: 'area',
  scatter: 'scatter',
  bubble: 'scatter',
  timeline: 'timeline',
  forest: 'forest',
};

function toChart(layout: Rec): ChartModel {
  const dom = layout['y_domain'];
  const xType = str(layout['x_type']);
  return {
    // `radar` has no renderer of its own: its axes become bar groups, which keeps every value readable.
    type: CHART_TYPES[str(layout['chart_type'])] ?? 'bar',
    series: list(layout['series']).map((s, si) => ({
      name: str(s['name']) || `Series ${si + 1}`,
      color: str(s['color']) || undefined,
      points: list(s['points']).map((p, pi): ChartPoint => {
        const x = typeof p['x'] === 'number' ? (finite(p['x']) ?? '') : str(p['x']);
        const label = str(p['label']) || str(x) || str(pi + 1);
        const id = str(p['id']) || label;
        const y = finite(p['y']) ?? null;
        const low = finite(p['low']);
        const high = finite(p['high']);
        const interval = low !== undefined && high !== undefined ? ` [${low}, ${high}]` : '';
        const value = y === null ? undefined : `${y}${interval}`;
        return { id, label, x, y, low, high, r: finite(p['r']), detail: detailOf(p, id, label, value) };
      }),
    })),
    xType: xType === 'number' || xType === 'year' ? xType : 'category',
    xLabel: str(layout['x_label']) || undefined,
    yLabel: str(layout['y_label']) || undefined,
    yDomain: (() => {
      if (!Array.isArray(dom) || dom.length !== 2) return undefined;
      const d0 = finite(dom[0]);
      const d1 = finite(dom[1]);
      return d0 !== undefined && d1 !== undefined ? [d0, d1] as [number, number] : undefined;
    })(),
    guides: list(layout['annotations']).flatMap((a): NonNullable<ChartModel['guides']> => {
      if (a['axis'] !== 'x' && a['axis'] !== 'y') return [];
      const num = finite(a['value']);
      if (num !== undefined) {
        return [{ axis: a['axis'] as 'x' | 'y', value: num, label: str(a['label']), color: str(a['color']) || undefined }];
      }
      if (a['axis'] === 'x' && typeof a['value'] === 'string' && a['value'].trim()) {
        return [{ axis: 'x', value: a['value'].trim(), label: str(a['label']), color: str(a['color']) || undefined }];
      }
      return [];
    }),
  };
}

function toMatrix(layout: Rec): MatrixModel {
  const axis = (key: string): VizDetail[] => list(layout[key]).map((r) => detailOf(r, str(r['id']), str(r['label']) || str(r['id'])));
  const rows = axis('rows');
  const cols = axis('cols');
  const raw = list(layout['cells']);
  const vals = raw.map((c) => finite(c['value'])).filter((v): v is number => v !== undefined);
  const lo = vals.length ? Math.min(...vals) : 0;
  const hi = vals.length ? Math.max(...vals) : 1;
  const span = hi - lo;
  const scale = str(layout['scale']) || 'sequential';
  const byKey = new Map(raw.map((c) => [`${str(c['row'])}\u0000${str(c['col'])}`, c]));
  const cells = rows.map((r) =>
    cols.map((c): MatrixCell | null => {
      const cell = byKey.get(`${r.id}\u0000${c.id}`);
      if (!cell) return null;
      const v = finite(cell['value']) ?? null;
      const label = `${r.label} × ${c.label}`;
      if (v === null) {
        const text = str(cell['display']) || str(cell['label']) || '—';
        return { value: null, text, color: '#94a3b8', opacity: 0, row: r.id, col: c.id, detail: detailOf(cell, `${r.id} × ${c.id}`, label, text) };
      }
      const text = str(cell['display']) || str(cell['label']) || str(round(v));
      let color = VIZ_PALETTE[0];
      let opacity = span === 0 ? 0.3 : 0.08 + 0.52 * ((v - lo) / span);
      if (scale === 'categorical') {
        color = vizColor('', Math.round(v));
        opacity = 0.35;
      } else if (scale === 'diverging') {
        color = v >= 0 ? VIZ_PALETTE[1] : VIZ_PALETTE[3];
        opacity = 0.08 + (0.52 * Math.abs(v)) / Math.max(Math.abs(lo), Math.abs(hi), 1e-9);
      }
      return { value: v, text, color, opacity: round(opacity), row: r.id, col: c.id, detail: detailOf(cell, `${r.id} × ${c.id}`, label, text) };
    }),
  );
  return { rows, cols, cells, valueLabel: str(layout['value_label']) };
}

// --- Graph geometry ---

export interface PlacedNode extends GraphNode {
  cx: number;
  cy: number;
  hw: number;
  hh: number;
  lines: string[];
  fill: string;
}

export interface EdgePath {
  path: string;
  lx: number;
  ly: number;
  arrows: string[];
  width: number;
  dash: string | null;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

function wrap(text: string, width: number, maxLines: number): string[] {
  const lines: string[] = [];
  let cur = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (cur && cur.length + 1 + word.length > width) {
      lines.push(cur);
      cur = word;
    } else {
      cur = cur ? `${cur} ${word}` : word;
    }
  }
  if (cur) lines.push(cur);
  const kept = lines.slice(0, maxLines).map((l) => clip(l, width));
  if (lines.length > maxLines) kept[maxLines - 1] = clip(`${kept[maxLines - 1]} …`, width);
  return kept.length ? kept : [''];
}

/** Scale unit coordinates so that no two nodes (including their labels) overlap, then size and colour each node. */
export function placeNodes(nodes: GraphNode[]): PlacedNode[] {
  const groups = Array.from(new Set(nodes.map((n) => n.group ?? '')));
  const sized = nodes.map((n, i) => {
    const label = n.label || n.id;
    const lines = n.boxed ? wrap(label, 22, 3) : [clip(label, 26)];
    const longest = Math.max(...lines.map((l) => l.length), n.boxed ? Math.min(26, (n.subtitle ?? '').length) : 0);
    const r = 8 + 4 * Math.min(n.size ?? 1, 3);
    const angle = (2 * Math.PI * i) / Math.max(nodes.length, 1);
    return {
      ...n,
      lines,
      hw: n.boxed ? Math.max(40, Math.min(92, longest * 3.3 + 12)) : r,
      hh: n.boxed ? (lines.length * 13 + (n.subtitle ? 13 : 0) + 14) / 2 : r,
      labelHalf: n.boxed ? 0 : longest * 2.9,
      cx: n.x ?? 0.5 + 0.43 * Math.cos(angle),
      cy: n.y ?? 0.5 + 0.43 * Math.sin(angle),
      fill: vizColor(n.color, groups.indexOf(n.group ?? '')),
    };
  });
  const base = { w: 640, h: 400 };
  let scale = 1;
  for (let i = 0; i < sized.length; i++) {
    for (let j = i + 1; j < sized.length; j++) {
      const a = sized[i];
      const b = sized[j];
      const dx = Math.abs(a.cx - b.cx) * base.w;
      const dy = Math.abs(a.cy - b.cy) * base.h;
      const needX = Math.max(a.hw, a.labelHalf) + Math.max(b.hw, b.labelHalf) + (a.boxed && b.boxed ? 40 : 14);
      const needY = a.hh + b.hh + (a.boxed && b.boxed ? 16 : 30);
      scale = Math.max(scale, Math.min(dx > 0 ? needX / dx : Infinity, dy > 0 ? needY / dy : Infinity, 5));
    }
  }
  return sized.map(({ labelHalf: _drop, ...n }) => ({ ...n, cx: round(n.cx * base.w * scale, 1), cy: round(n.cy * base.h * scale, 1) }));
}

/**
 * Circle labels that fit side by side at `unit` drawing units per pixel, earlier nodes first. The rest appear on hover
 * or after zooming in, so a large graph stays readable instead of showing every label too small.
 */
export function fittingLabels(nodes: PlacedNode[], unit: number): Set<string> {
  const taken: Box[] = [];
  const shown = new Set<string>();
  for (const n of nodes) {
    if (n.boxed) continue;
    const w = n.lines[0].length * 6.8 * unit;
    const box = { x: n.cx - w / 2, y: n.cy + n.hh, w, h: 15 * unit };
    if (taken.some((t) => box.x < t.x + t.w && t.x < box.x + box.w && box.y < t.y + t.h && t.y < box.y + box.h)) continue;
    taken.push(box);
    shown.add(n.id);
  }
  return shown;
}

function border(from: PlacedNode, ux: number, uy: number, gap: number): [number, number] {
  const reach = from.boxed
    ? Math.min(ux ? from.hw / Math.abs(ux) : Infinity, uy ? from.hh / Math.abs(uy) : Infinity)
    : from.hw;
  return [from.cx + ux * (reach + gap), from.cy + uy * (reach + gap)];
}

function arrow(x: number, y: number, ux: number, uy: number, width: number): string {
  const s = 5 + width;
  const bx = x - ux * s * 1.6;
  const by = y - uy * s * 1.6;
  const pts = [
    [x, y],
    [bx - uy * s * 0.7, by + ux * s * 0.7],
    [bx + uy * s * 0.7, by - ux * s * 0.7],
  ];
  return pts.map(([px, py]) => `${round(px, 1)},${round(py, 1)}`).join(' ');
}

/** SVG path, label position and arrowheads for one edge; `slot`/`total` fan out parallel edges. */
export function edgePath(e: GraphEdge, a: PlacedNode, b: PlacedNode, slot: number, total: number, vertical: boolean): EdgePath {
  const width = round(Math.min(4.5, 1.2 + Math.log1p(Math.max(0, e.weight ?? 1)) * 0.6));
  const dash = e.line === 'dashed' ? '6,4' : e.line === 'dotted' ? '2,3' : null;
  const f = (v: number) => round(v, 1);
  const out = (pts: string, lx: number, ly: number, end: number[], start: number[]): EdgePath => ({
    path: pts,
    lx: f(lx),
    ly: f(ly),
    width,
    dash,
    arrows: e.directed
      ? [arrow(end[0], end[1], end[2], end[3], width), ...(e.bidirectional ? [arrow(start[0], start[1], start[2], start[3], width)] : [])]
      : [],
  });

  if (a.id === b.id) {
    const top = a.cy - a.hh;
    const x0 = a.cx - a.hw * 0.4;
    const x1 = a.cx + a.hw * 0.4;
    return out(
      `M${f(x0)} ${f(top)} C${f(x0 - 26)} ${f(top - 44)} ${f(x1 + 26)} ${f(top - 44)} ${f(x1)} ${f(top)}`,
      a.cx, top - 36, [x1, top, -0.5, 0.86], [x0, top, 0.5, 0.86],
    );
  }

  if (e.curve === 'tree' || e.curve === 'elbow') {
    const sign = vertical ? Math.sign(b.cy - a.cy) || 1 : Math.sign(b.cx - a.cx) || 1;
    const [sx, sy] = vertical ? [a.cx, a.cy + sign * a.hh] : [a.cx + sign * a.hw, a.cy];
    const [tx, ty] = vertical ? [b.cx, b.cy - sign * b.hh] : [b.cx - sign * b.hw, b.cy];
    const [mx, my] = [(sx + tx) / 2, (sy + ty) / 2];
    const dir = vertical ? [0, sign] : [sign, 0];
    const mid = vertical ? [sx, my, tx, my] : [mx, sy, mx, ty];
    const path =
      e.curve === 'tree'
        ? `M${f(sx)} ${f(sy)} C${f(mid[0])} ${f(mid[1])} ${f(mid[2])} ${f(mid[3])} ${f(tx)} ${f(ty)}`
        : `M${f(sx)} ${f(sy)} L${f(mid[0])} ${f(mid[1])} L${f(mid[2])} ${f(mid[3])} L${f(tx)} ${f(ty)}`;
    return out(path, mx, my - 4, [tx, ty, dir[0], dir[1]], [sx, sy, -dir[0], -dir[1]]);
  }

  if (e.curve === 'around' && Math.abs(a.cx - b.cx) < a.hw + b.hw) {
    // Same column: pass beside the cards in between instead of behind them.
    const [sx, tx] = [a.cx + a.hw, b.cx + b.hw];
    const far = Math.max(sx, tx) + 56;
    return out(`M${f(sx)} ${f(a.cy)} C${f(far)} ${f(a.cy)} ${f(far)} ${f(b.cy)} ${f(tx)} ${f(b.cy)}`, far - 14, (a.cy + b.cy) / 2, [tx, b.cy, -1, 0], [sx, a.cy, -1, 0]);
  }

  const dx = b.cx - a.cx;
  const dy = b.cy - a.cy;
  const d = Math.hypot(dx, dy) || 1;
  const bend = total > 1 ? (slot - (total - 1) / 2) * 34 : e.curve === 'curved' ? 28 : 0;
  // The perpendicular is taken from the ordered id pair, so A→B and B→A bend to different sides.
  const side = a.id < b.id ? 1 : -1;
  const qx = (a.cx + b.cx) / 2 - (dy / d) * bend * side;
  const qy = (a.cy + b.cy) / 2 + (dx / d) * bend * side;
  const ds = Math.hypot(qx - a.cx, qy - a.cy) || 1;
  const dt = Math.hypot(b.cx - qx, b.cy - qy) || 1;
  const us = [(qx - a.cx) / ds, (qy - a.cy) / ds];
  const ut = [(b.cx - qx) / dt, (b.cy - qy) / dt];
  const [sx, sy] = border(a, us[0], us[1], 2);
  const [tx, ty] = border(b, -ut[0], -ut[1], 2);
  const path = bend ? `M${f(sx)} ${f(sy)} Q${f(qx)} ${f(qy)} ${f(tx)} ${f(ty)}` : `M${f(sx)} ${f(sy)} L${f(tx)} ${f(ty)}`;
  const lx = bend ? (sx + 2 * qx + tx) / 4 : (sx + tx) / 2;
  const ly = bend ? (sy + 2 * qy + ty) / 4 : (sy + ty) / 2;
  return out(path, lx, ly - 4, [tx, ty, ut[0], ut[1]], [sx, sy, -us[0], -us[1]]);
}

export function boundsOf(nodes: PlacedNode[], pad: number): Box {
  if (!nodes.length) return { x: 0, y: 0, w: 640, h: 400 };
  const side = (n: PlacedNode) => (n.boxed ? n.hw : Math.max(n.hw, n.lines[0].length * 2.9));
  const x0 = Math.min(...nodes.map((n) => n.cx - side(n))) - pad;
  const x1 = Math.max(...nodes.map((n) => n.cx + side(n))) + pad;
  const y0 = Math.min(...nodes.map((n) => n.cy - n.hh)) - pad;
  const y1 = Math.max(...nodes.map((n) => n.cy + n.hh + (n.boxed ? 0 : 16))) + pad;
  return { x: round(x0, 1), y: round(y0, 1), w: round(x1 - x0, 1), h: round(y1 - y0, 1) };
}

// --- Chart geometry ---

export const CHART_W = 640;
export const CHART_H = 360;

export interface ChartMark {
  shape: 'rect' | 'circle';
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
  color: string;
  whisker?: { x1: number; x2: number };
  stem?: number;
  title: string;
  point: ChartPoint;
}

export interface ChartScene {
  plot: Box;
  xTicks: { at: number; label: string }[];
  yTicks: { at: number; label: string }[];
  xGrid: boolean;
  /** Height of the zero line when values lie on both sides of it. */
  zero?: number;
  lines: { path: string; fill: string | null; color: string }[];
  guides: { x1: number; y1: number; x2: number; y2: number; label: string; color: string }[];
  marks: ChartMark[];
}

function normalizeRange(lo: number, hi: number): [number, number] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [0, 1];
  let a = lo;
  let b = hi;
  if (b <= a) {
    b = a + Math.max(1, Math.abs(a) * 1e-6);
  }
  if (!Number.isFinite(b) || !Number.isFinite(b - a) || b <= a) return [0, 1];
  return [a, b];
}

/** About five round steps (1, 2 or 5 times a power of ten) covering lo..hi, with their labels. */
function ticks(lo: number, hi: number): { step: number; at: { value: number; label: string }[] } {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { step: 1, at: [] };
  const span = hi - lo;
  if (!Number.isFinite(span) || span <= 0) {
    return { step: 1, at: [{ value: lo, label: String(lo) }] };
  }
  const raw = span / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = mag * (raw / mag <= 1 ? 1 : raw / mag <= 2 ? 2 : raw / mag <= 5 ? 5 : 10);
  if (!Number.isFinite(step) || step <= 0) {
    return { step: span, at: [{ value: lo, label: String(lo) }, { value: hi, label: String(hi) }] };
  }
  const start = Math.ceil(lo / step - 1e-9);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(start + 32)) {
    return { step: span, at: [{ value: lo, label: String(lo) }, { value: hi, label: String(hi) }] };
  }
  const digits = Math.min(12, Math.max(0, -Math.floor(Math.log10(step) + 1e-9)));
  const at = [];
  for (let i = start; i * step <= hi + step * 1e-9 && at.length < 32; i++) {
    const value = i * step + 0; // + 0 turns -0 into 0
    if (!Number.isFinite(value)) break;
    at.push({ value, label: value.toFixed(digits) });
  }
  return { step, at };
}

export function chartScene(chart: ChartModel): ChartScene {
  return chart.type === 'forest' ? forestScene(chart) : xyScene(chart);
}

function markTitle(s: ChartSeries, p: ChartPoint): string {
  return `${s.name} · ${p.label}: ${p.detail?.value ?? p.y}`;
}

/** Estimate (`y`) and interval on the horizontal axis, one row per study: row order never stands in for a value. */
function forestScene(chart: ChartModel): ChartScene {
  const rows = chart.series.flatMap((s, si) =>
    s.points
      .filter((p): p is ChartPoint & { y: number } => p.y !== null)
      .map((p) => ({ s, p, color: vizColor(s.color, si) })),
  );
  const plot: Box = { x: 170, y: 16, w: CHART_W - 190, h: CHART_H - 60 };
  const vals = rows.flatMap(({ p }) => [p.y, p.low ?? p.y, p.high ?? p.y]);
  const numericGuides = (chart.guides ?? []).filter((g): g is { axis: 'x' | 'y'; value: number; label: string; color?: string } => typeof g.value === 'number');
  const guideVals = numericGuides.map((g) => g.value);
  let [x0, x1] = chart.yDomain ?? (vals.length || guideVals.length ? [Math.min(...vals, ...guideVals), Math.max(...vals, ...guideVals)] : [0, 1]);
  [x0, x1] = normalizeRange(x0, x1);
  if (!chart.yDomain) {
    const pad = (x1 - x0) * 0.08 || Math.max(0.5, Math.abs(x0) * 1e-6);
    const [p0, p1] = [x0 - pad, x1 + pad];
    if (Number.isFinite(p0) && Number.isFinite(p1) && Number.isFinite(p1 - p0) && p1 > p0) {
      [x0, x1] = [p0, p1];
    }
  }
  const at = (v: number) => round(plot.x + ((Math.max(x0, Math.min(x1, v)) - x0) / (x1 - x0)) * plot.w, 1);
  const step = plot.h / Math.max(rows.length, 1);
  const rowY = (i: number) => round(plot.y + (i + 0.5) * step, 1);
  return {
    plot,
    xGrid: true,
    xTicks: ticks(x0, x1).at.map((t) => ({ at: at(t.value), label: t.label })),
    yTicks: rows.map(({ p }, i) => ({ at: rowY(i), label: clip(p.label, 26) })),
    lines: [],
    guides: numericGuides.map((g) => ({
      x1: at(g.value), x2: at(g.value), y1: plot.y, y2: plot.y + plot.h, label: g.label, color: vizColor(g.color, 3),
    })),
    marks: rows.map(({ s, p, color }, i) => ({
      shape: 'circle', x: at(p.y), y: rowY(i), w: 0, h: 0, r: 5, color, title: markTitle(s, p), point: p,
      whisker: p.low !== undefined && p.high !== undefined ? { x1: at(p.low), x2: at(p.high) } : undefined,
    })),
  };
}

function xyScene(chart: ChartModel): ChartScene {
  const { type, series } = chart;
  const pts = series.flatMap((s) => s.points);
  const validPts = pts.filter((p): p is ChartPoint & { y: number } => p.y !== null);
  const plot: Box = { x: 62, y: 18, w: CHART_W - 82, h: CHART_H - 70 };
  const numeric =
    pts.length > 0 &&
    (chart.xType === 'number' || chart.xType === 'year' || type === 'scatter' || type === 'timeline') &&
    pts.every((p) => typeof p.x === 'number');
  const cats = Array.from(new Set(pts.map((p) => String(p.x))));
  const slot = plot.w / Math.max(cats.length, 1);
  const stacked = type === 'stacked_bar';
  const totals = (positive: boolean) =>
    stacked ? cats.map((c) => validPts.filter((p) => String(p.x) === c && p.y > 0 === positive).reduce((sum, p) => sum + p.y, 0)) : [];
  const ys = [0, ...validPts.map((p) => p.y), ...totals(true), ...totals(false)];
  let [y0, y1] = chart.yDomain ?? [Math.min(...ys), Math.max(...ys)];
  [y0, y1] = normalizeRange(y0, y1);
  if (!chart.yDomain) {
    const { step } = ticks(y0, y1);
    const [s0, s1] = [Math.floor(y0 / step + 1e-9) * step, Math.ceil(y1 / step - 1e-9) * step];
    if (Number.isFinite(s0) && Number.isFinite(s1) && Number.isFinite(s1 - s0) && s1 > s0) {
      [y0, y1] = [s0, s1];
    }
  }

  const bars = type === 'bar' || stacked;
  const xs = numeric ? pts.map((p) => Number(p.x)) : [0];
  const [xLo, xHi] = [Math.min(...xs), Math.max(...xs)];
  // Keep points (and whole bars) off the frame; a single x value sits in the middle.
  const xPad = xHi > xLo ? (xHi - xLo) * (bars ? 0.5 / Math.max(cats.length - 1, 1) + 0.02 : 0.04) : 1;
  const [x0, x1] = [xLo - xPad, xHi + xPad];
  const atNum = (v: number) => plot.x + ((v - x0) / (x1 - x0)) * plot.w;
  const xAt = (p: ChartPoint) => (numeric ? atNum(Number(p.x)) : plot.x + (cats.indexOf(String(p.x)) + 0.5) * slot);
  const yAt = (v: number) => plot.y + plot.h - ((Math.max(y0, Math.min(y1, v)) - y0) / (y1 - y0)) * plot.h;
  const baseline = yAt(0);

  const barW = Math.max(3, Math.min(56, (slot * 0.7) / (stacked ? 1 : Math.max(series.length, 1))));
  const sums = { up: new Map<string, number>(), down: new Map<string, number>() };
  const marks: ChartMark[] = [];
  const lines: ChartScene['lines'] = [];
  series.forEach((s, si) => {
    const color = vizColor(s.color, si);
    if (type === 'line' || type === 'area') {
      const ordered = [...s.points].sort((a, b) => xAt(a) - xAt(b));
      const segments: (ChartPoint & { y: number })[][] = [];
      let cur: (ChartPoint & { y: number })[] = [];
      for (const p of ordered) {
        if (p.y === null) {
          if (cur.length) {
            segments.push(cur);
            cur = [];
          }
        } else {
          cur.push(p as ChartPoint & { y: number });
        }
      }
      if (cur.length) segments.push(cur);
      for (const seg of segments) {
        if (seg.length > 1) {
          const path = seg.map((p, i) => `${i ? 'L' : 'M'}${round(xAt(p), 1)} ${round(yAt(p.y), 1)}`).join(' ');
          const [first, last] = [xAt(seg[0]), xAt(seg[seg.length - 1])];
          const fill = type === 'area' ? `${path} L${round(last, 1)} ${round(baseline, 1)} L${round(first, 1)} ${round(baseline, 1)} Z` : null;
          lines.push({ path, fill, color });
        }
      }
    }
    for (const p of s.points) {
      if (p.y === null) continue;
      const cx = xAt(p);
      const common = { color, title: markTitle(s, p), point: p };
      if (bars) {
        const key = String(p.x);
        const acc = p.y >= 0 ? sums.up : sums.down;
        const from = stacked ? (acc.get(key) ?? 0) : 0;
        acc.set(key, from + p.y);
        const [top, bottom] = [yAt(Math.max(from, from + p.y)), yAt(Math.min(from, from + p.y))];
        const left = stacked ? cx - barW / 2 : cx - (series.length * barW) / 2 + si * barW;
        marks.push({ ...common, shape: 'rect', x: round(left, 1), y: round(top, 1), w: round(barW - 1, 1), h: round(Math.max(1, bottom - top), 1), r: 0 });
      } else {
        const r = type === 'line' || type === 'area' ? 4 : Math.max(4, Math.min(20, p.r ?? 5));
        marks.push({ ...common, shape: 'circle', x: round(cx, 1), y: round(yAt(p.y), 1), w: 0, h: 0, r, stem: type === 'timeline' ? round(baseline, 1) : undefined });
      }
    }
  });

  const whole = chart.xType === 'year' || (type === 'timeline' && Number.isInteger(xLo));
  const distinct = Array.from(new Set(xs)).sort((a, b) => a - b);
  const xValues =
    distinct.length <= 8
      ? distinct.map((value) => ({ value, label: String(whole ? Math.round(value) : round(value)) }))
      : ticks(xLo, xHi).at.filter((t) => !whole || Number.isInteger(t.value));
  const everyNth = Math.ceil(cats.length / 12);
  return {
    plot,
    xGrid: false,
    xTicks: numeric
      ? xValues.map((t) => ({ at: round(atNum(t.value), 1), label: t.label }))
      : cats.flatMap((c, i) => (i % everyNth ? [] : [{ at: round(plot.x + (i + 0.5) * slot, 1), label: clip(c, Math.max(6, Math.floor((slot * everyNth) / 6))) }])),
    yTicks: ticks(y0, y1).at.map((t) => ({ at: round(yAt(t.value), 1), label: t.label })),
    zero: y0 < 0 && y1 > 0 ? round(baseline, 1) : undefined,
    lines,
    guides: (chart.guides ?? []).flatMap((g) => {
      const common = { label: g.label, color: vizColor(g.color, 3) };
      if (g.axis === 'y') {
        if (typeof g.value !== 'number' || g.value < y0 || g.value > y1) return [];
        const gy = round(yAt(g.value), 1);
        return [{ ...common, x1: plot.x, x2: plot.x + plot.w, y1: gy, y2: gy }];
      }
      if (numeric) {
        if (typeof g.value !== 'number' || g.value < x0 || g.value > x1) return [];
        const gx = round(atNum(g.value), 1);
        return [{ ...common, x1: gx, x2: gx, y1: plot.y, y2: plot.y + plot.h }];
      }
      const idx = cats.indexOf(String(g.value));
      if (idx < 0) return [];
      const gx = round(plot.x + (idx + 0.5) * slot, 1);
      return [{ ...common, x1: gx, x2: gx, y1: plot.y, y2: plot.y + plot.h }];
    }),
    marks,
  };
}

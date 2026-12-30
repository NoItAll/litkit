/**
 * Shared visualization types, palette/color utilities, and reference helpers.
 */

export const VIZ_PALETTE = ['#3346D3', '#0D9488', '#D97706', '#DC2626', '#7C3AED', '#2563EB', '#059669', '#DB2777', '#EA580C', '#4F46E5'];
const COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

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
  citationLabels?: Record<string, string>;
  graph?: GraphModel;
  flow?: FlowModel;
  chart?: ChartModel;
  matrix?: MatrixModel;
}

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

export const FLOW_W = 900;
export const FLOW_H = 460;
export const CHART_W = 640;
export const CHART_H = 360;

export type VizRec = Record<string, unknown>;

export const vizStr = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
export const vizList = (v: unknown): VizRec[] => (Array.isArray(v) ? (v as VizRec[]) : []);
export const vizFinite = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;
export const vizRound = (v: number, digits = 2): number => Number(v.toFixed(digits));

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function vizColor(value: unknown, index = 0): string {
  const s = vizStr(value).trim();
  return COLOR_RE.test(s) ? s : VIZ_PALETTE[Math.abs(index) % VIZ_PALETTE.length];
}

/** Map agent citation forms (`slug, p. 3`, `slug, PDF p. 3`, `slug, tab-2`, `note:slug`, `col:id`) onto targets the reference resolver understands. */
export function citationTarget(citation: string): string {
  const clean = citation.trim();
  const notePref = clean.match(/^note:(.+)$/i);
  if (notePref) return `notes/${notePref[1].trim()}`;
  const m = clean.match(/^([a-z0-9][a-z0-9._-]*)\s*,\s*(.+)$/i);
  if (!m) return clean;
  if (/^(?:fn|fa|sf|mo|rq|q)-[a-z0-9_-]+$/i.test(m[1])) return m[1];
  const page = m[2].match(/^(?:pdf\s+)?pp?\.?\s*(\d+)/i);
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

/** True for ids that name a knowledge item, quote, source, note, collection, review, or visualization. */
export function isRecordId(id: string): boolean {
  return /^(?:(?:fn|fa|sf|mo|rq|q)-[a-z0-9_-]+|src-[0-9a-f]{10}|(?:note|col|collection|rev|review|viz|visualization):.+|notes\/.+)$/i.test(id);
}

export function detailOf(raw: VizRec, id: string, label: string, value?: string): VizDetail {
  return {
    id,
    label,
    group: vizStr(raw['group']) || undefined,
    value,
    summary: vizStr(raw['summary']) || undefined,
    citations: Array.isArray(raw['citations']) ? raw['citations'].map(String) : [],
  };
}

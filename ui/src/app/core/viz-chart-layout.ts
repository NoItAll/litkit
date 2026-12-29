/**
 * Chart & Matrix layout conversion and pure SVG geometry helpers.
 */
import {
  type Box,
  CHART_H,
  CHART_W,
  type ChartMark,
  type ChartModel,
  type ChartPoint,
  type ChartScene,
  type ChartSeries,
  type ChartType,
  type MatrixCell,
  type MatrixModel,
  VIZ_PALETTE,
  type VizDetail,
  type VizRec,
  clip,
  detailOf,
  vizColor,
  vizFinite,
  vizList,
  vizRound,
  vizStr,
} from './viz-types';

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

export function toChart(layout: VizRec): ChartModel {
  const dom = layout['y_domain'];
  const domLo = Array.isArray(dom) && dom.length === 2 ? vizFinite(dom[0]) : undefined;
  const domHi = Array.isArray(dom) && dom.length === 2 ? vizFinite(dom[1]) : undefined;
  const xType = vizStr(layout['x_type']);
  return {
    type: CHART_TYPES[vizStr(layout['chart_type'])] ?? 'bar',
    series: vizList(layout['series']).map((s, si) => ({
      name: vizStr(s['name']) || `Series ${si + 1}`,
      color: vizStr(s['color']) || undefined,
      points: vizList(s['points']).map((p, pi): ChartPoint => {
        const x = typeof p['x'] === 'number' ? (vizFinite(p['x']) ?? '') : vizStr(p['x']);
        const label = vizStr(p['label']) || vizStr(x) || vizStr(pi + 1);
        const id = vizStr(p['id']) || label;
        const y = vizFinite(p['y']) ?? null;
        const low = vizFinite(p['low']);
        const high = vizFinite(p['high']);
        const interval = low !== undefined && high !== undefined ? ` [${low}, ${high}]` : '';
        const value = y === null ? undefined : `${y}${interval}`;
        return { id, label, x, y, low, high, r: vizFinite(p['r']), detail: detailOf(p, id, label, value) };
      }),
    })),
    xType: xType === 'number' || xType === 'year' ? xType : 'category',
    xLabel: vizStr(layout['x_label']) || undefined,
    yLabel: vizStr(layout['y_label']) || undefined,
    yDomain: domLo !== undefined && domHi !== undefined ? [domLo, domHi] : undefined,
    guides: vizList(layout['annotations']).flatMap((a): NonNullable<ChartModel['guides']> => {
      if (a['axis'] !== 'x' && a['axis'] !== 'y') return [];
      const num = vizFinite(a['value']);
      if (num !== undefined) {
        return [{ axis: a['axis'] as 'x' | 'y', value: num, label: vizStr(a['label']), color: vizStr(a['color']) || undefined }];
      }
      if (a['axis'] === 'x' && typeof a['value'] === 'string' && a['value'].trim()) {
        return [{ axis: 'x', value: a['value'].trim(), label: vizStr(a['label']), color: vizStr(a['color']) || undefined }];
      }
      return [];
    }),
  };
}

export function toMatrix(layout: VizRec): MatrixModel {
  const axis = (key: string): VizDetail[] =>
    vizList(layout[key]).map((r) => detailOf(r, vizStr(r['id']), vizStr(r['label']) || vizStr(r['id'])));
  const rows = axis('rows');
  const cols = axis('cols');
  const raw = vizList(layout['cells']);
  const vals = raw.map((c) => vizFinite(c['value'])).filter((v): v is number => v !== undefined);
  const lo = vals.length ? Math.min(...vals) : 0;
  const hi = vals.length ? Math.max(...vals) : 1;
  const span = hi - lo;
  const scale = vizStr(layout['scale']) || 'sequential';
  const byKey = new Map(raw.map((c) => [`${vizStr(c['row'])}\u0000${vizStr(c['col'])}`, c]));
  const cells = rows.map((r) =>
    cols.map((c): MatrixCell | null => {
      const cell = byKey.get(`${r.id}\u0000${c.id}`);
      if (!cell) return null;
      const v = vizFinite(cell['value']) ?? null;
      const label = `${r.label} × ${c.label}`;
      if (v === null) {
        const text = vizStr(cell['display']) || vizStr(cell['label']) || '—';
        return {
          value: null,
          text,
          color: '#94a3b8',
          opacity: 0,
          row: r.id,
          col: c.id,
          detail: detailOf(cell, `${r.id} × ${c.id}`, label, text),
        };
      }
      const text = vizStr(cell['display']) || vizStr(cell['label']) || vizStr(vizRound(v));
      let color = VIZ_PALETTE[0];
      let opacity = span === 0 ? 0.3 : 0.08 + 0.52 * ((v - lo) / span);
      if (scale === 'categorical') {
        color = vizColor('', Math.round(v));
        opacity = 0.35;
      } else if (scale === 'diverging') {
        color = v >= 0 ? VIZ_PALETTE[1] : VIZ_PALETTE[3];
        opacity = 0.08 + (0.52 * Math.abs(v)) / Math.max(Math.abs(lo), Math.abs(hi), 1e-9);
      }
      return {
        value: v,
        text,
        color,
        opacity: vizRound(opacity),
        row: r.id,
        col: c.id,
        detail: detailOf(cell, `${r.id} × ${c.id}`, label, text),
      };
    }),
  );
  return { rows, cols, cells, valueLabel: vizStr(layout['value_label']) };
}

function normalizeRange(lo: number, hi: number): [number, number] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [0, 1];
  const a = lo;
  let b = hi;
  if (b <= a) {
    b = a + Math.max(1, Math.abs(a) * 1e-6);
  }
  if (!Number.isFinite(b) || !Number.isFinite(b - a) || b <= a) return [0, 1];
  return [a, b];
}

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
    const value = i * step + 0;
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

function forestScene(chart: ChartModel): ChartScene {
  const rows = chart.series.flatMap((s, si) =>
    s.points
      .filter((p): p is ChartPoint & { y: number } => typeof p.y === 'number' && Number.isFinite(p.y))
      .map((p) => ({ s, p, color: vizColor(s.color, si) })),
  );
  const plot: Box = { x: 170, y: 16, w: CHART_W - 190, h: CHART_H - 60 };
  const vals = rows.flatMap(({ p }) => [p.y, vizFinite(p.low) ?? p.y, vizFinite(p.high) ?? p.y]);
  const numericGuides = (chart.guides ?? []).filter(
    (g): g is { axis: 'x' | 'y'; value: number; label: string; color?: string } =>
      typeof g.value === 'number' && Number.isFinite(g.value),
  );
  const guideVals = numericGuides.map((g) => g.value);
  const validDomain =
    chart.yDomain && Number.isFinite(chart.yDomain[0]) && Number.isFinite(chart.yDomain[1]) ? chart.yDomain : undefined;
  let [x0, x1] =
    validDomain ?? (vals.length || guideVals.length ? [Math.min(...vals, ...guideVals), Math.max(...vals, ...guideVals)] : [0, 1]);
  [x0, x1] = normalizeRange(x0, x1);
  if (!validDomain) {
    const pad = (x1 - x0) * 0.08 || Math.max(0.5, Math.abs(x0) * 1e-6);
    const [p0, p1] = [x0 - pad, x1 + pad];
    if (Number.isFinite(p0) && Number.isFinite(p1) && Number.isFinite(p1 - p0) && p1 > p0) {
      [x0, x1] = [p0, p1];
    }
  }
  const at = (v: number) => vizRound(plot.x + ((Math.max(x0, Math.min(x1, v)) - x0) / (x1 - x0)) * plot.w, 1);
  const step = plot.h / Math.max(rows.length, 1);
  const rowY = (i: number) => vizRound(plot.y + (i + 0.5) * step, 1);
  return {
    plot,
    xGrid: true,
    xTicks: ticks(x0, x1).at.map((t) => ({ at: at(t.value), label: t.label })),
    yTicks: rows.map(({ p }, i) => ({ at: rowY(i), label: clip(p.label, 26) })),
    lines: [],
    guides: numericGuides.map((g) => ({
      x1: at(g.value),
      x2: at(g.value),
      y1: plot.y,
      y2: plot.y + plot.h,
      label: g.label,
      color: vizColor(g.color, 3),
    })),
    marks: rows.map(({ s, p, color }, i) => {
      const lo = vizFinite(p.low);
      const hi = vizFinite(p.high);
      return {
        shape: 'circle',
        x: at(p.y),
        y: rowY(i),
        w: 0,
        h: 0,
        r: 5,
        color,
        title: markTitle(s, p),
        point: p,
        whisker: lo !== undefined && hi !== undefined ? { x1: at(lo), x2: at(hi) } : undefined,
      };
    }),
  };
}

function xyScene(chart: ChartModel): ChartScene {
  const { type, series } = chart;
  const pts = series.flatMap((s) => s.points);
  const validPts = pts.filter((p): p is ChartPoint & { y: number } => typeof p.y === 'number' && Number.isFinite(p.y));
  const plot: Box = { x: 62, y: 18, w: CHART_W - 82, h: CHART_H - 70 };
  const numeric =
    pts.length > 0 &&
    (chart.xType === 'number' || chart.xType === 'year' || type === 'scatter' || type === 'timeline') &&
    pts.every((p) => typeof p.x === 'number' && Number.isFinite(p.x));
  const cats = Array.from(new Set(pts.map((p) => String(p.x))));
  const slot = plot.w / Math.max(cats.length, 1);
  const stacked = type === 'stacked_bar';
  const totals = (positive: boolean) =>
    stacked
      ? cats.map((c) => validPts.filter((p) => String(p.x) === c && p.y > 0 === positive).reduce((sum, p) => sum + p.y, 0))
      : [];
  const ys = [0, ...validPts.map((p) => p.y), ...totals(true), ...totals(false)];
  const validDomain =
    chart.yDomain && Number.isFinite(chart.yDomain[0]) && Number.isFinite(chart.yDomain[1]) ? chart.yDomain : undefined;
  let [y0, y1] = validDomain ?? [Math.min(...ys), Math.max(...ys)];
  [y0, y1] = normalizeRange(y0, y1);
  if (!validDomain) {
    const { step } = ticks(y0, y1);
    const [s0, s1] = [Math.floor(y0 / step + 1e-9) * step, Math.ceil(y1 / step - 1e-9) * step];
    if (Number.isFinite(s0) && Number.isFinite(s1) && Number.isFinite(s1 - s0) && s1 > s0) {
      [y0, y1] = [s0, s1];
    }
  }

  const bars = type === 'bar' || stacked;
  const xs = numeric ? pts.map((p) => Number(p.x)) : [0];
  const [xLo, xHi] = [Math.min(...xs), Math.max(...xs)];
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
        if (typeof p.y !== 'number' || !Number.isFinite(p.y)) {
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
          const path = seg.map((p, i) => `${i ? 'L' : 'M'}${vizRound(xAt(p), 1)} ${vizRound(yAt(p.y), 1)}`).join(' ');
          const [first, last] = [xAt(seg[0]), xAt(seg[seg.length - 1])];
          const fill =
            type === 'area'
              ? `${path} L${vizRound(last, 1)} ${vizRound(baseline, 1)} L${vizRound(first, 1)} ${vizRound(baseline, 1)} Z`
              : null;
          lines.push({ path, fill, color });
        }
      }
    }
    for (const p of s.points) {
      if (typeof p.y !== 'number' || !Number.isFinite(p.y)) continue;
      const cx = xAt(p);
      const common = { color, title: markTitle(s, p), point: p };
      if (bars) {
        const key = String(p.x);
        const acc = p.y >= 0 ? sums.up : sums.down;
        const from = stacked ? (acc.get(key) ?? 0) : 0;
        acc.set(key, from + p.y);
        const [top, bottom] = [yAt(Math.max(from, from + p.y)), yAt(Math.min(from, from + p.y))];
        const left = stacked ? cx - barW / 2 : cx - (series.length * barW) / 2 + si * barW;
        marks.push({
          ...common,
          shape: 'rect',
          x: vizRound(left, 1),
          y: vizRound(top, 1),
          w: vizRound(barW - 1, 1),
          h: vizRound(Math.max(1, bottom - top), 1),
          r: 0,
        });
      } else {
        const r = type === 'line' || type === 'area' ? 4 : Math.max(4, Math.min(20, p.r ?? 5));
        marks.push({
          ...common,
          shape: 'circle',
          x: vizRound(cx, 1),
          y: vizRound(yAt(p.y), 1),
          w: 0,
          h: 0,
          r,
          stem: type === 'timeline' ? vizRound(baseline, 1) : undefined,
        });
      }
    }
  });

  const whole = chart.xType === 'year' || (type === 'timeline' && Number.isInteger(xLo));
  const distinct = Array.from(new Set(xs)).sort((a, b) => a - b);
  const xValues =
    distinct.length <= 8
      ? distinct.map((value) => ({ value, label: String(whole ? Math.round(value) : vizRound(value)) }))
      : ticks(xLo, xHi).at.filter((t) => !whole || Number.isInteger(t.value));
  const everyNth = Math.ceil(cats.length / 12);
  return {
    plot,
    xGrid: false,
    xTicks: numeric
      ? xValues.map((t) => ({ at: vizRound(atNum(t.value), 1), label: t.label }))
      : cats.flatMap((c, i) =>
          i % everyNth
            ? []
            : [{ at: vizRound(plot.x + (i + 0.5) * slot, 1), label: clip(c, Math.max(6, Math.floor((slot * everyNth) / 6))) }],
        ),
    yTicks: ticks(y0, y1).at.map((t) => ({ at: vizRound(yAt(t.value), 1), label: t.label })),
    zero: y0 < 0 && y1 > 0 ? vizRound(baseline, 1) : undefined,
    lines,
    guides: (chart.guides ?? []).flatMap((g) => {
      const common = { label: g.label, color: vizColor(g.color, 3) };
      if (g.axis === 'y') {
        if (typeof g.value !== 'number' || g.value < y0 || g.value > y1) return [];
        const gy = vizRound(yAt(g.value), 1);
        return [{ ...common, x1: plot.x, x2: plot.x + plot.w, y1: gy, y2: gy }];
      }
      if (numeric) {
        if (typeof g.value !== 'number' || g.value < x0 || g.value > x1) return [];
        const gx = vizRound(atNum(g.value), 1);
        return [{ ...common, x1: gx, x2: gx, y1: plot.y, y2: plot.y + plot.h }];
      }
      const idx = cats.indexOf(String(g.value));
      if (idx < 0) return [];
      const gx = vizRound(plot.x + (idx + 0.5) * slot, 1);
      return [{ ...common, x1: gx, x2: gx, y1: plot.y, y2: plot.y + plot.h }];
    }),
    marks,
  };
}

/**
 * Graph & Flow layout conversion and pure SVG geometry helpers.
 */
import {
  type Box,
  type EdgePath,
  FLOW_H,
  FLOW_W,
  type FlowModel,
  type GraphEdge,
  type GraphModel,
  type GraphNode,
  type PlacedNode,
  type VizRec,
  clip,
  detailOf,
  vizColor,
  vizFinite,
  vizList,
  vizRound,
  vizStr,
} from './viz-types';

export function toGraph(layout: VizRec): GraphModel {
  const tree = layout['kind'] === 'hierarchy';
  const opts = (layout['options'] as VizRec | undefined) ?? {};
  const showInferred = opts['show_inferred'] !== false;
  const vertical = tree ? layout['orientation'] === 'vertical' : layout['direction'] === 'TB';
  const nodes = vizList(layout['nodes']).map((n): GraphNode => {
    const id = vizStr(n['id']);
    const label = vizStr(n['label']) || id;
    return {
      id,
      label,
      x: vizFinite(n['x']),
      y: vizFinite(n['y']),
      group: vizStr(n['group']) || undefined,
      subtitle: vizStr(n['subtitle']) || undefined,
      boxed: tree || vizStr(n['shape'] ?? 'circle') !== 'circle',
      size: vizFinite(n['size']),
      color: vizStr(n['color']) || undefined,
      container: vizStr(n['container']) || undefined,
      detail: detailOf(n, id, label, n['value'] !== undefined && n['value'] !== null ? vizStr(n['value']) : undefined),
    };
  });
  const edges = vizList(layout['edges'])
    .filter((e) => showInferred || !e['inferred'])
    .map((e): GraphEdge => {
      const source = vizStr(e['source'] ?? e['from']);
      const target = vizStr(e['target'] ?? e['to']);
      const label = vizStr(e['label']) || vizStr(e['relation']);
      return {
        source,
        target,
        label: label || undefined,
        directed: !tree && (e['directed'] ?? layout['directed'] ?? true) !== false,
        bidirectional: e['bidirectional'] === true,
        weight: vizFinite(e['weight']),
        line: e['inferred'] ? 'dashed' : ((vizStr(e['style']) || 'solid') as GraphEdge['line']),
        curve: tree
          ? layout['orientation'] === 'radial'
            ? 'straight'
            : 'tree'
          : ((vizStr(e['curve']) || 'auto') as GraphEdge['curve']),
        color: vizStr(e['color']) || undefined,
        detail: detailOf(e, `${source} → ${target}`, `${label || 'link'}${e['inferred'] ? ' (inferred)' : ''}`),
      };
    });
  const containers =
    opts['show_containers'] === false
      ? []
      : vizList(layout['containers']).map((c) => ({
          id: vizStr(c['id']),
          label: vizStr(c['label']) || vizStr(c['id']),
          subtitle: vizStr(c['subtitle']) || undefined,
          color: vizStr(c['color']) || undefined,
          dashed: c['style'] === 'dashed',
        }));
  return { nodes, edges, containers, vertical };
}

export function toFlow(layout: VizRec): FlowModel {
  const nodes = vizList(layout['nodes']).map((n, i) => {
    const id = vizStr(n['id']);
    const label = vizStr(n['label']) || id;
    return {
      id,
      label,
      x: (vizFinite(n['x']) ?? 0.5) * FLOW_W,
      y0: (vizFinite(n['y0']) ?? 0) * FLOW_H,
      y1: (vizFinite(n['y1']) ?? 0) * FLOW_H,
      color: vizColor(n['color'], i),
      detail: detailOf(n, id, label, vizStr(n['total'])),
    };
  });
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const bands = vizList(layout['links']).flatMap((l) => {
    const s = byId.get(vizStr(l['source']));
    const t = byId.get(vizStr(l['target']));
    if (!s || !t) return [];
    const [sy0, sy1, ty0, ty1] = ['sy0', 'sy1', 'ty0', 'ty1'].map((k) =>
      vizRound((vizFinite(l[k]) ?? 0) * FLOW_H, 1),
    );
    const x0 = vizRound(s.x + 7, 1);
    const x1 = vizRound(t.x - 7, 1);
    const xm = vizRound((x0 + x1) / 2, 1);
    return [
      {
        path: `M${x0} ${sy0} C${xm} ${sy0} ${xm} ${ty0} ${x1} ${ty0} L${x1} ${ty1} C${xm} ${ty1} ${xm} ${sy1} ${x0} ${sy1} Z`,
        color: vizStr(l['color']) ? vizColor(l['color']) : s.color,
        label: `${s.label} → ${t.label}: ${vizStr(l['value'])}`,
        detail: detailOf(l, `${s.id} → ${t.id}`, vizStr(l['label']) || `${s.label} → ${t.label}`, vizStr(l['value'])),
      },
    ];
  });
  return { nodes, bands };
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
  return sized.map(({ labelHalf: _drop, ...n }) => ({
    ...n,
    cx: vizRound(n.cx * base.w * scale, 1),
    cy: vizRound(n.cy * base.h * scale, 1),
  }));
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
    if (taken.some((t) => box.x < t.x + t.w && t.x < box.x + box.w && box.y < t.y + t.h && t.y < box.y + box.h)) {
      continue;
    }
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
  return pts.map(([px, py]) => `${vizRound(px, 1)},${vizRound(py, 1)}`).join(' ');
}

/** SVG path, label position and arrowheads for one edge; `slot`/`total` fan out parallel edges. */
export function edgePath(
  e: GraphEdge,
  a: PlacedNode,
  b: PlacedNode,
  slot: number,
  total: number,
  vertical: boolean,
): EdgePath {
  const width = vizRound(Math.min(4.5, 1.2 + Math.log1p(Math.max(0, e.weight ?? 1)) * 0.6));
  const dash = e.line === 'dashed' ? '6,4' : e.line === 'dotted' ? '2,3' : null;
  const f = (v: number) => vizRound(v, 1);
  const out = (pts: string, lx: number, ly: number, end: number[], start: number[]): EdgePath => ({
    path: pts,
    lx: f(lx),
    ly: f(ly),
    width,
    dash,
    arrows: e.directed
      ? [
          arrow(end[0], end[1], end[2], end[3], width),
          ...(e.bidirectional ? [arrow(start[0], start[1], start[2], start[3], width)] : []),
        ]
      : [],
  });

  if (a.id === b.id) {
    const top = a.cy - a.hh;
    const x0 = a.cx - a.hw * 0.4;
    const x1 = a.cx + a.hw * 0.4;
    return out(
      `M${f(x0)} ${f(top)} C${f(x0 - 26)} ${f(top - 44)} ${f(x1 + 26)} ${f(top - 44)} ${f(x1)} ${f(top)}`,
      a.cx,
      top - 36,
      [x1, top, -0.5, 0.86],
      [x0, top, 0.5, 0.86],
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
    const [sx, tx] = [a.cx + a.hw, b.cx + b.hw];
    const far = Math.max(sx, tx) + 56;
    return out(
      `M${f(sx)} ${f(a.cy)} C${f(far)} ${f(a.cy)} ${f(far)} ${f(b.cy)} ${f(tx)} ${f(b.cy)}`,
      far - 14,
      (a.cy + b.cy) / 2,
      [tx, b.cy, -1, 0],
      [sx, a.cy, -1, 0],
    );
  }

  const dx = b.cx - a.cx;
  const dy = b.cy - a.cy;
  const d = Math.hypot(dx, dy) || 1;
  const bend = total > 1 ? (slot - (total - 1) / 2) * 34 : e.curve === 'curved' ? 28 : 0;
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
  return { x: vizRound(x0, 1), y: vizRound(y0, 1), w: vizRound(x1 - x0, 1), h: vizRound(y1 - y0, 1) };
}

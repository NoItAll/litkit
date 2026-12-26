"""Offline SVG and GraphML exporters for computed visualizations and diagrams.

Tier 2 module: turns computed visualization dicts from `viz_engine` into standalone XML-safe SVG
strings (all 6 kinds, 8 diagram shapes, containers, 10 chart types) or NetworkX GraphML XML
(`graph`, `hierarchy`, `flow`). Reads/writes no files.
"""
import json, math, re
from collections import defaultdict
from xml.sax.saxutils import escape

import networkx as nx

from . import viz_engine as ve

_XML_ILLEGAL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufffe\uffff]")


def _esc(s):
    return escape(_XML_ILLEGAL_RE.sub("", str(s or "")), {'"': "&quot;", "'": "&apos;"})


def _col(c, fallback="#64748b"):
    return s if ve.COLOR_RE.match(s := str(c or "").strip()) else fallback


def _clip(s, n=28):
    return s if len(s := str(s or "").strip()) <= n else s[:n - 1] + "…"


def _wrap(s, width=20, max_lines=3):
    lines, cur = [], ""
    for w in str(s or "").split():
        if cur and len(cur) + 1 + len(w) > width:
            lines.append(cur); cur = w
            if len(lines) == max_lines - 1: break
        else:
            cur = f"{cur} {w}".strip()
    if cur: lines.append(_clip(cur, width))
    return lines or [""]


def _node_box(n):
    r, sh = round(8 + 6 * min(float(n.get("size", 1.0)), 3.0), 1), n.get("shape", "circle")
    if sh == "box":
        lines, sub = _wrap(n.get("label") or n["id"], 20, 3), _clip(n.get("subtitle") or "", 24)
        bw = max(92.0, min(164.0, max(max(len(x) for x in lines), len(sub)) * 6.4 + 22))
        bh = max(36.0, len(lines) * 13 + (14 if sub else 0) + 14)
        return bw / 2, bh / 2, r, lines, sub
    if sh == "pill": return r * 1.4, r * 0.78, r, [], ""
    if sh in ("rect", "note", "cylinder"): return r * 1.25, r * 0.85, r, [], ""
    return r * 1.1, r * 1.1, r, [], ""


def _trim_end(x1, y1, x2, y2, rx, ry):
    if (d := math.hypot(dx := x2 - x1, dy := y2 - y1)) < 1e-3: return x2, y2
    ux, uy = dx / d, dy / d
    step = min(d * 0.45, math.hypot(ux * rx, uy * ry) + 3.0)
    return x2 - ux * step, y2 - uy * step


def _svg_containers(v, w, h, ox, oy):
    nodes = v.get("nodes") or []
    explicit = {c["id"]: c for c in (v.get("containers") or ())}
    has_exp = bool(explicit) or any(n.get("container") for n in nodes)
    show = (v.get("options") or {}).get("show_containers")
    if show is False or (not has_exp and not show): return []
    members = defaultdict(list)
    for n in nodes:
        if cid := n.get("container") or (n.get("group") if (n.get("group") in explicit or not has_exp) else ""):
            members[cid].append(n)
    out = []
    for i, (cid, ns) in enumerate(members.items()):
        meta = explicit.get(cid) or {"id": cid, "label": cid, "subtitle": "", "color": "", "style": "dashed"}
        xs0, xs1, ys0, ys1 = [], [], [], []
        for n in ns:
            rx, ry, _, _, _ = _node_box(n)
            cx, cy = ox + n["x"] * w, oy + n["y"] * h
            xs0.append(cx - rx); xs1.append(cx + rx); ys0.append(cy - ry); ys1.append(cy + ry + (0 if n.get("shape") == "box" else 16))
        x0, y0, x1, y1 = min(xs0) - 18, min(ys0) - 28, max(xs1) + 18, max(ys1) + 16
        col = _col(meta.get("color"), ve.PALETTE[i % len(ve.PALETTE)])
        dash = ' stroke-dasharray="6,4"' if meta.get("style") == "dashed" else ""
        hdr = f"{meta['label']} — {meta['subtitle']}" if meta.get("subtitle") else meta["label"]
        out.append(f'<rect x="{x0:.1f}" y="{y0:.1f}" width="{x1 - x0:.1f}" height="{y1 - y0:.1f}" rx="10" fill="{col}" fill-opacity="0.06" stroke="{col}" stroke-opacity="0.45" stroke-width="1.4"{dash}/>'
                   f'<text x="{x0 + 10:.1f}" y="{y0 + 15:.1f}" font-size="10.5" font-weight="700" fill="{col}">{_esc(_clip(hdr, 44))}</text>')
    return out


def _edge_path(e, s, t, sbox, tbox, w, h, ox, oy, slot, total, v):
    x1, y1, x2, y2 = ox + s["x"] * w, oy + s["y"] * h, ox + t["x"] * w, oy + t["y"] * h
    if e["source"] == e["target"]:
        rx, ry = sbox[0], sbox[1]
        return (f"M {x1 - rx * 0.4:.1f} {y1 - ry:.1f} C {x1 - rx - 26:.1f} {y1 - ry - 44:.1f} {x1 + rx + 26:.1f} {y1 - ry - 44:.1f} {x1 + rx * 0.4:.1f} {y1 - ry:.1f}", x1, y1 - ry - 34)
    if v.get("kind") == "hierarchy":
        ori = v.get("orientation", "horizontal")
        if ori == "vertical":
            ym = (y1 + y2) / 2
            return f"M {x1:.1f} {y1:.1f} C {x1:.1f} {ym:.1f} {x2:.1f} {ym:.1f} {x2:.1f} {y2:.1f}", (x1 + x2) / 2, ym
        if ori == "radial":
            return f"M {x1:.1f} {y1:.1f} L {x2:.1f} {y2:.1f}", (x1 + x2) / 2, (y1 + y2) / 2
        xm = (x1 + x2) / 2
        return f"M {x1:.1f} {y1:.1f} C {xm:.1f} {y1:.1f} {xm:.1f} {y2:.1f} {x2:.1f} {y2:.1f}", xm, (y1 + y2) / 2
    sx, sy = _trim_end(x2, y2, x1, y1, sbox[0], sbox[1])
    tx, ty = _trim_end(x1, y1, x2, y2, tbox[0], tbox[1])
    cv = e.get("curve", "auto")
    if cv == "elbow":
        if v.get("direction") == "TB":
            ym = (sy + ty) / 2
            return f"M {sx:.1f} {sy:.1f} L {sx:.1f} {ym:.1f} L {tx:.1f} {ym:.1f} L {tx:.1f} {ty:.1f}", (sx + tx) / 2, ym - 4
        xm = (sx + tx) / 2
        return f"M {sx:.1f} {sy:.1f} L {xm:.1f} {sy:.1f} L {xm:.1f} {ty:.1f} L {tx:.1f} {ty:.1f}", xm, (sy + ty) / 2 - 4
    bend = (slot - (total - 1) / 2) * 32.0 if total > 1 else (26.0 if cv == "curved" else 0.0)
    if abs(bend) > 0.5:
        dx, dy = tx - sx, ty - sy
        d, sign = math.hypot(dx, dy) or 1.0, 1.0 if e["source"] < e["target"] else -1.0
        cx, cy = (sx + tx) / 2 - (dy / d) * bend * sign, (sy + ty) / 2 + (dx / d) * bend * sign
        return f"M {sx:.1f} {sy:.1f} Q {cx:.1f} {cy:.1f} {tx:.1f} {ty:.1f}", (sx + 2 * cx + tx) / 4, (sy + 2 * cy + ty) / 4 - 4
    return f"M {sx:.1f} {sy:.1f} L {tx:.1f} {ty:.1f}", (sx + tx) / 2, (sy + ty) / 2 - 4


def _svg_shape(n, cx, cy, box, col):
    rx, ry, r, lines, sub = box
    sh, col = n.get("shape", "circle"), _col(col, ve.PALETTE[0])
    if sh == "box":
        parts = [f'<rect x="{cx - rx:.1f}" y="{cy - ry:.1f}" width="{rx * 2:.1f}" height="{ry * 2:.1f}" rx="7" fill="#ffffff" stroke="{col}" stroke-width="2"/>',
                 f'<rect x="{cx - rx:.1f}" y="{cy - ry:.1f}" width="5" height="{ry * 2:.1f}" rx="2" fill="{col}"/>']
        y0 = cy - (len(lines) * 13 + (13 if sub else 0)) / 2 + 10
        parts += [f'<text x="{cx + 2:.1f}" y="{y0 + i * 13:.1f}" text-anchor="middle" font-size="10.5" font-weight="600" fill="#0f172a">{_esc(ln)}</text>' for i, ln in enumerate(lines)]
        if sub: parts.append(f'<text x="{cx + 2:.1f}" y="{y0 + len(lines) * 13 + 1:.1f}" text-anchor="middle" font-size="9" fill="#64748b">{_esc(sub)}</text>')
        return parts
    if sh == "rect": return [f'<rect x="{cx - rx:.1f}" y="{cy - ry:.1f}" width="{rx * 2:.1f}" height="{ry * 2:.1f}" rx="4" fill="{col}" stroke="#ffffff" stroke-width="1.5"/>']
    if sh == "pill": return [f'<rect x="{cx - rx:.1f}" y="{cy - ry:.1f}" width="{rx * 2:.1f}" height="{ry * 2:.1f}" rx="{ry:.1f}" fill="{col}" stroke="#ffffff" stroke-width="1.5"/>']
    if sh == "diamond":
        pts = f"{cx:.1f},{cy - ry:.1f} {cx + rx:.1f},{cy:.1f} {cx:.1f},{cy + ry:.1f} {cx - rx:.1f},{cy:.1f}"
        return [f'<polygon points="{pts}" fill="{col}" stroke="#ffffff" stroke-width="1.5"/>']
    if sh == "hex":
        pts = " ".join(f"{cx + rx * math.cos(math.pi / 3 * i - math.pi / 6):.1f},{cy + ry * math.sin(math.pi / 3 * i - math.pi / 6):.1f}" for i in range(6))
        return [f'<polygon points="{pts}" fill="{col}" stroke="#ffffff" stroke-width="1.5"/>']
    if sh == "cylinder":
        eh = max(4.0, ry * 0.32)
        d = f"M {cx - rx:.1f} {cy - ry + eh:.1f} L {cx - rx:.1f} {cy + ry - eh:.1f} A {rx:.1f} {eh:.1f} 0 0 0 {cx + rx:.1f} {cy + ry - eh:.1f} L {cx + rx:.1f} {cy - ry + eh:.1f} Z"
        return [f'<path d="{d}" fill="{col}" stroke="#ffffff" stroke-width="1.5"/><ellipse cx="{cx:.1f}" cy="{cy - ry + eh:.1f}" rx="{rx:.1f}" ry="{eh:.1f}" fill="{col}" stroke="#ffffff" stroke-width="1.3"/>']
    if sh == "note":
        f = min(9.0, rx * 0.45)
        pts = f"{cx - rx:.1f},{cy - ry:.1f} {cx + rx - f:.1f},{cy - ry:.1f} {cx + rx:.1f},{cy - ry + f:.1f} {cx + rx:.1f},{cy + ry:.1f} {cx - rx:.1f},{cy + ry:.1f}"
        return [f'<polygon points="{pts}" fill="{col}" stroke="#ffffff" stroke-width="1.5"/>']
    return [f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r:.1f}" fill="{col}" stroke="#ffffff" stroke-width="1.5"/>']


def _svg_graph(v, w, h, ox=0, oy=0, arr_id="v-arr"):
    out = [f'<defs><marker id="{arr_id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b"/></marker></defs>'] if v.get("kind") != "hierarchy" else []
    out.extend(_svg_containers(v, w, h, ox, oy))
    nmap = {n["id"]: n for n in v.get("nodes") or ()}
    boxes = {nid: _node_box(n) for nid, n in nmap.items()}
    pair_cnt, pair_seen = defaultdict(int), defaultdict(int)
    for e in v.get("edges") or ():
        if e["source"] != e["target"]: pair_cnt[tuple(sorted((e["source"], e["target"])))] += 1
    for e in v.get("edges") or ():
        s, t = nmap.get(e["source"]), nmap.get(e["target"])
        if not s or not t: continue
        key = tuple(sorted((e["source"], e["target"])))
        slot = pair_seen[key]; pair_seen[key] += 1
        d, lx, ly = _edge_path(e, s, t, boxes[s["id"]], boxes[t["id"]], w, h, ox, oy, slot, pair_cnt[key], v)
        dash = ' stroke-dasharray="6,4"' if e.get("style") == "dashed" else (' stroke-dasharray="2,3"' if e.get("style") == "dotted" else "")
        sw = round(min(4.5, 1.2 + math.log1p(float(e.get("weight", 1.0))) * 0.9), 2)
        col = _col(e.get("color"), "#94a3b8" if e.get("inferred") else "#64748b")
        directed = v.get("kind") != "hierarchy" and e.get("directed", v.get("directed", True))
        mk = (f' marker-end="url(#{arr_id})"' if directed else "") + (f' marker-start="url(#{arr_id})"' if directed and e.get("bidirectional") else "")
        out.append(f'<path d="{d}" fill="none" stroke="{col}" stroke-width="{sw}" stroke-opacity="0.78"{dash}{mk}/>')
        if lbl := e.get("label") or e.get("relation"):
            out.append(f'<text x="{lx:.1f}" y="{ly:.1f}" text-anchor="middle" font-size="9" fill="#334155" stroke="#ffffff" stroke-width="3" paint-order="stroke">{_esc(_clip(lbl, 22))}</text>')
    for n in v.get("nodes") or ():
        cx, cy, box = ox + n["x"] * w, oy + n["y"] * h, boxes[n["id"]]
        out.extend(_svg_shape(n, cx, cy, box, _col(n.get("color"), ve.PALETTE[0])))
        if n.get("shape") != "box":
            out.append(f'<text x="{cx:.1f}" y="{cy + box[1] + 12:.1f}" text-anchor="middle" font-size="10.5" font-weight="600" fill="#1e293b">{_esc(_clip(n.get("label"), 26))}</text>')
    return out


def _svg_legend(series, ox, oy, w):
    if len(series) <= 1:
        return [], 0.0
    out, x, y, row_h = [], ox + 20.0, oy + 8.0, 16.0
    max_x = ox + max(w - 20.0, 120.0)
    for si, s in enumerate(series):
        name = _clip(s.get("name") or f"Series {si + 1}", 24)
        col = _col(s.get("color"), ve.PALETTE[si % len(ve.PALETTE)])
        item_w = 16.0 + max(len(name), 3) * 6.0 + 14.0
        if x > ox + 20.0 and x + item_w > max_x:
            x = ox + 20.0
            y += row_h
        out.append(
            f'<rect x="{x:.1f}" y="{y:.1f}" width="10" height="10" rx="2" fill="{col}"/>'
            f'<text x="{x + 14:.1f}" y="{y + 9:.1f}" font-size="10" fill="#334155">{_esc(name)}</text>'
        )
        x += item_w
    return out, (y - oy) + row_h + 4.0


def _svg_radar(v, w, h, ox, oy):
    series = v.get("series") or []
    leg, leg_h = _svg_legend(series, ox, oy, w)
    axes = list(dict.fromkeys(str(p.get("x", "")) for s in series for p in s.get("points") or ()))
    cx, cy, rad = ox + w / 2, oy + leg_h + (h - leg_h) / 2 + 6, min(w, max(h - leg_h, 80)) * 0.34
    max_v = max([float(p["y"]) for s in series for p in s.get("points") or () if p.get("y") is not None] + [1e-6])
    out = [*leg, *(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{rad * t:.1f}" fill="none" stroke="#e2e8f0"/>' for t in (0.25, 0.5, 0.75, 1.0))]
    for i, a in enumerate(axes):
        ang = 2 * math.pi * i / max(len(axes), 1) - math.pi / 2
        out.append(f'<line x1="{cx:.1f}" y1="{cy:.1f}" x2="{cx + rad * math.cos(ang):.1f}" y2="{cy + rad * math.sin(ang):.1f}" stroke="#e2e8f0"/>'
                   f'<text x="{cx + (rad + 16) * math.cos(ang):.1f}" y="{cy + (rad + 14) * math.sin(ang):.1f}" text-anchor="middle" font-size="9.5" fill="#475569">{_esc(_clip(a, 16))}</text>')
    for si, s in enumerate(series):
        col = _col(s.get("color"), ve.PALETTE[si % len(ve.PALETTE)])
        pmap = {str(p.get("x", "")): float(p["y"]) for p in s.get("points") or () if p.get("y") is not None}
        pts = " ".join(f"{cx + rad * max(0.0, pmap.get(a, 0.0)) / max_v * math.cos(2 * math.pi * i / max(len(axes), 1) - math.pi / 2):.1f},"
                       f"{cy + rad * max(0.0, pmap.get(a, 0.0)) / max_v * math.sin(2 * math.pi * i / max(len(axes), 1) - math.pi / 2):.1f}" for i, a in enumerate(axes))
        out.append(f'<polygon points="{pts}" fill="{col}" fill-opacity="0.22" stroke="{col}" stroke-width="2"/>')
    return out


def _svg_forest(v, w, h, ox, oy):
    series = v.get("series") or []
    leg, leg_h = _svg_legend(series, ox, oy, w)
    pts = [(si, _col(s.get("color"), ve.PALETTE[si % len(ve.PALETTE)]), p) for si, s in enumerate(series) for p in s.get("points") or () if p.get("y") is not None]
    px, py, pw, ph = ox + 132, oy + 24 + leg_h, max(w - 156, 80), max(h - 68 - leg_h, 60)
    vals = [float(p[k]) for _, _, p in pts for k in ("y", "low", "high") if p.get(k) is not None] or [0.0, 1.0]
    x0, x1 = (v["y_domain"][0], v["y_domain"][1]) if v.get("y_domain") else (min(vals), max(vals))
    pad = (x1 - x0) * 0.08 or 0.5
    x0, x1 = (x0, x1) if v.get("y_domain") else (x0 - pad, x1 + pad)
    xp = lambda val: px + ((float(val) - x0) / max(x1 - x0, 1e-6)) * pw
    out = [*leg, f'<line x1="{px}" y1="{py + ph}" x2="{px + pw}" y2="{py + ph}" stroke="#cbd5e1"/>']
    for t in (0.0, 0.25, 0.5, 0.75, 1.0):
        val = x0 + t * (x1 - x0)
        out.append(f'<line x1="{xp(val):.1f}" y1="{py}" x2="{xp(val):.1f}" y2="{py + ph}" stroke="#f1f5f9"/>'
                   f'<text x="{xp(val):.1f}" y="{py + ph + 15:.1f}" text-anchor="middle" font-size="9.5" fill="#475569">{round(val, 2)}</text>')
    for a in v.get("annotations") or ():
        if isinstance(a.get("value"), (int, float)):
            acol = _col(a.get("color"), "#DC2626")
            ax = xp(a["value"])
            out.append(f'<line x1="{ax:.1f}" y1="{py}" x2="{ax:.1f}" y2="{py + ph}" stroke="{acol}" stroke-dasharray="5,4"/>')
            if albl := a.get("label"):
                out.append(f'<text x="{ax + 4:.1f}" y="{py + 11:.1f}" text-anchor="start" font-size="9.5" font-weight="600" fill="{acol}">{_esc(_clip(albl, 32))}</text>')
    step = ph / max(len(pts), 1)
    for i, (_, col, p) in enumerate(pts):
        cy, cx = py + (i + 0.5) * step, xp(p["y"])
        out.append(f'<text x="{px - 8:.1f}" y="{cy + 3:.1f}" text-anchor="end" font-size="10" fill="#1e293b">{_esc(_clip(p.get("label") or p.get("x"), 20))}</text>')
        if p.get("low") is not None and p.get("high") is not None:
            lx, hx = xp(p["low"]), xp(p["high"])
            out.append(f'<line x1="{lx:.1f}" y1="{cy:.1f}" x2="{hx:.1f}" y2="{cy:.1f}" stroke="{col}" stroke-width="2"/>'
                       f'<line x1="{lx:.1f}" y1="{cy - 4:.1f}" x2="{lx:.1f}" y2="{cy + 4:.1f}" stroke="{col}" stroke-width="2"/>'
                       f'<line x1="{hx:.1f}" y1="{cy - 4:.1f}" x2="{hx:.1f}" y2="{cy + 4:.1f}" stroke="{col}" stroke-width="2"/>')
        out.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="5" fill="{col}" stroke="#ffffff" stroke-width="1.3"/>')
    if yl := v.get("y_label"):
        out.append(f'<text x="{px + pw / 2:.1f}" y="{oy + h - 8:.1f}" text-anchor="middle" font-size="11" fill="#334155">{_esc(yl)}</text>')
    return out


def _svg_chart_marks(series, ctype, cats, num_x, pw, x_pos, y_pos, base_y):
    out, stacked = [], ctype == "stacked_bar"
    p_acc, n_acc = defaultdict(float), defaultdict(float)
    bw = max(6.0, (pw / max(len(cats), 1)) * 0.65 / (1 if stacked else max(len(series), 1)))
    for si, s in enumerate(series):
        col = _col(s.get("color"), ve.PALETTE[si % len(ve.PALETTE)])
        raw_sp = s.get("points") or []
        sp = sorted(raw_sp, key=lambda p: float(p["x"])) if (num_x and ctype in ("line", "area")) else raw_sp
        if ctype in ("line", "area"):
            segments, cur = [], []
            for p in sp:
                if p.get("y") is None:
                    if cur:
                        segments.append(cur)
                        cur = []
                else:
                    cur.append(p)
            if cur:
                segments.append(cur)
            for seg in segments:
                if len(seg) > 1:
                    d = " ".join(f"{'M' if i == 0 else 'L'} {x_pos(p):.1f} {y_pos(p['y']):.1f}" for i, p in enumerate(seg))
                    if ctype == "area":
                        out.append(f'<path d="{d} L {x_pos(seg[-1]):.1f} {base_y:.1f} L {x_pos(seg[0]):.1f} {base_y:.1f} Z" fill="{col}" fill-opacity="0.16"/>')
                    out.append(f'<path d="{d}" fill="none" stroke="{col}" stroke-width="2.2"/>')
        for p in sp:
            if p.get("y") is None:
                continue
            cx, val = x_pos(p), float(p["y"])
            if ctype in ("bar", "grouped_bar", "stacked_bar"):
                if stacked:
                    acc = p_acc if val >= 0 else n_acc
                    b0 = acc[str(p["x"])]
                    b1 = b0 + val
                    acc[str(p["x"])] = b1
                    bx = cx - bw / 2
                    top, bot = y_pos(max(b0, b1)), y_pos(min(b0, b1))
                else:
                    bx = cx - (len(series) * bw) / 2 + si * bw
                    cy = y_pos(val)
                    top, bot = min(cy, base_y), max(cy, base_y)
                out.append(f'<rect x="{bx:.1f}" y="{top:.1f}" width="{max(2.0, bw - 1):.1f}" height="{max(1.5, bot - top):.1f}" rx="2" fill="{col}"/>')
            else:
                cy = y_pos(val)
                if ctype == "timeline": out.append(f'<line x1="{cx:.1f}" y1="{base_y:.1f}" x2="{cx:.1f}" y2="{cy:.1f}" stroke="{col}" stroke-opacity="0.35"/>')
                rad = min(18.0, max(4.0, float(p.get("r", 5.0)))) if ctype in ("bubble", "timeline") else 5.0
                out.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{rad:.1f}" fill="{col}" fill-opacity="0.82" stroke="#fff"/>')
    return out


def _svg_chart(v, w, h, ox=0, oy=0):
    ctype = v.get("chart_type", "bar")
    if ctype == "radar": return _svg_radar(v, w, h, ox, oy)
    if ctype == "forest": return _svg_forest(v, w, h, ox, oy)
    series = v.get("series") or []
    leg, leg_h = _svg_legend(series, ox, oy, w)
    out = list(leg)
    pts = [p for s in series for p in s.get("points") or ()]
    valid_pts = [p for p in pts if p.get("y") is not None]
    cats = list(dict.fromkeys(str(p.get("x", "")) for p in pts))
    num_x = (v.get("x_type") in ("number", "year") or ctype in ("scatter", "bubble", "timeline")) and pts and all(isinstance(p.get("x"), (int, float)) for p in pts)
    rotate_cats = not num_x and len(cats) > 12
    bot_pad = 96 if rotate_cats else 72
    px, py, pw, ph = ox + 58, oy + 26 + leg_h, max(w - 84, 80), max(h - bot_pad - leg_h, 60)
    pos_s = [sum(max(0.0, float(p["y"])) for p in valid_pts if str(p.get("x", "")) == c) for c in cats] if ctype == "stacked_bar" else [0.0]
    neg_s = [sum(min(0.0, float(p["y"])) for p in valid_pts if str(p.get("x", "")) == c) for c in cats] if ctype == "stacked_bar" else [0.0]
    ys = [float(p["y"]) for p in valid_pts] + pos_s + neg_s or [0.0, 1.0]
    y0, y1 = (v["y_domain"][0], v["y_domain"][1]) if v.get("y_domain") else (min(0.0, min(ys)), max(0.0, max(ys)))
    y1 = y1 if y1 > y0 else y0 + 1.0
    xs_num = [float(p["x"]) for p in pts] if num_x else []
    x0, x1 = (min(xs_num), max(xs_num)) if xs_num else (0.0, max(len(cats) - 1, 1))
    x1 = x1 if x1 > x0 else x0 + 1.0
    x_pos = lambda p: (px + ((float(p["x"]) - x0) / (x1 - x0)) * pw) if num_x else (px + (cats.index(str(p.get("x", ""))) + 0.5) * (pw / max(len(cats), 1)))
    y_pos = lambda val: py + ph - ((float(val) - y0) / (y1 - y0)) * ph
    base_y = y_pos(min(max(0.0, y0), y1))
    for t in (0.0, 0.25, 0.5, 0.75, 1.0):
        val = y0 + t * (y1 - y0)
        out.append(f'<line x1="{px}" y1="{y_pos(val):.1f}" x2="{px + pw}" y2="{y_pos(val):.1f}" stroke="#f1f5f9"/>'
                   f'<text x="{px - 6}" y="{y_pos(val) + 3:.1f}" text-anchor="end" font-size="9" fill="#64748b">{round(val, 2)}</text>')
    out.append(f'<line x1="{px}" y1="{py + ph}" x2="{px + pw}" y2="{py + ph}" stroke="#cbd5e1"/><line x1="{px}" y1="{py}" x2="{px}" y2="{py + ph}" stroke="#cbd5e1"/>')
    for a in v.get("annotations") or ():
        col = _col(a.get("color"), "#DC2626")
        albl = a.get("label")
        if a["axis"] == "y" and isinstance(a["value"], (int, float)):
            ay = y_pos(a["value"])
            out.append(f'<line x1="{px}" y1="{ay:.1f}" x2="{px + pw}" y2="{ay:.1f}" stroke="{col}" stroke-dasharray="5,4"/>')
            if albl:
                out.append(f'<text x="{px + pw - 4:.1f}" y="{ay - 4:.1f}" text-anchor="end" font-size="9.5" font-weight="600" fill="{col}">{_esc(_clip(albl, 32))}</text>')
        elif a["axis"] == "x" and num_x and isinstance(a["value"], (int, float)):
            ax = px + ((float(a["value"]) - x0) / (x1 - x0)) * pw
            out.append(f'<line x1="{ax:.1f}" y1="{py}" x2="{ax:.1f}" y2="{py + ph}" stroke="{col}" stroke-dasharray="5,4"/>')
            if albl:
                out.append(f'<text x="{ax + 4:.1f}" y="{py + 12:.1f}" text-anchor="start" font-size="9.5" font-weight="600" fill="{col}">{_esc(_clip(albl, 32))}</text>')
        elif a["axis"] == "x" and not num_x and str(a.get("value", "")) in cats:
            idx = cats.index(str(a["value"]))
            ax = px + (idx + 0.5) * (pw / max(len(cats), 1))
            out.append(f'<line x1="{ax:.1f}" y1="{py}" x2="{ax:.1f}" y2="{py + ph}" stroke="{col}" stroke-dasharray="5,4"/>')
            if albl:
                out.append(f'<text x="{ax + 4:.1f}" y="{py + 12:.1f}" text-anchor="start" font-size="9.5" font-weight="600" fill="{col}">{_esc(_clip(albl, 32))}</text>')
    out.extend(_svg_chart_marks(series, ctype, cats, num_x, pw, x_pos, y_pos, base_y))
    if num_x:
        ticks = [(px + t * pw, str(round(x0 + t * (x1 - x0), 1))) for t in (0, 0.25, 0.5, 0.75, 1)]
        out.extend(f'<text x="{lx:.1f}" y="{py + ph + 16:.1f}" text-anchor="middle" font-size="9.5" fill="#475569">{_esc(lbl)}</text>' for lx, lbl in ticks)
    else:
        step = 1 if len(cats) <= 40 else max(1, math.ceil(len(cats) / 36))
        shown_idxs = list(range(0, len(cats), step))
        if cats and (len(cats) - 1) not in shown_idxs:
            shown_idxs.append(len(cats) - 1)
        for i in shown_idxs:
            lx = px + (i + 0.5) * (pw / max(len(cats), 1))
            lbl = _clip(cats[i], 14)
            if rotate_cats:
                ly = py + ph + 14
                out.append(f'<text x="{lx:.1f}" y="{ly:.1f}" text-anchor="end" font-size="9" fill="#475569" transform="rotate(-35 {lx:.1f} {ly:.1f})">{_esc(lbl)}</text>')
            else:
                out.append(f'<text x="{lx:.1f}" y="{py + ph + 16:.1f}" text-anchor="middle" font-size="9.5" fill="#475569">{_esc(lbl)}</text>')
    if xl := v.get("x_label"): out.append(f'<text x="{px + pw / 2:.1f}" y="{oy + h - 8:.1f}" text-anchor="middle" font-size="11" fill="#334155">{_esc(xl)}</text>')
    if yl := v.get("y_label"): out.append(f'<text x="{ox + 16:.1f}" y="{py + ph / 2:.1f}" text-anchor="middle" font-size="11" fill="#334155" transform="rotate(-90 {ox + 16:.1f} {py + ph / 2:.1f})">{_esc(yl)}</text>')
    return out


def _svg_matrix(v, w, h, ox=0, oy=0):
    rows, cols = v.get("rows") or [], v.get("cols") or []
    cmap, (lo, hi), scale = {(c["row"], c["col"]): c for c in v.get("cells") or ()}, v.get("value_range") or [0.0, 1.0], v.get("scale", "sequential")
    span, lx, ty = hi - lo, ox + 120, oy + 76
    cw, ch = max(12.0, (w - 136) / max(len(cols), 1)), max(12.0, (h - 92) / max(len(rows), 1))
    out = []
    for ci, c in enumerate(cols):
        cx, cy = lx + ci * cw + cw / 2, ty - 6
        if cw < 54:
            out.append(f'<text x="{cx:.1f}" y="{cy:.1f}" text-anchor="start" font-size="9" fill="#334155" transform="rotate(-45 {cx:.1f} {cy:.1f})">{_esc(_clip(c["label"], 14))}</text>')
        else:
            out.append(f'<text x="{cx:.1f}" y="{cy:.1f}" text-anchor="middle" font-size="9.5" fill="#334155">{_esc(_clip(c["label"], 12))}</text>')
    for ri, r in enumerate(rows):
        out.append(f'<text x="{lx - 6:.1f}" y="{ty + ri * ch + ch / 2 + 3:.1f}" text-anchor="end" font-size="9.5" fill="#334155">{_esc(_clip(r["label"], 18))}</text>')
        for ci, c in enumerate(cols):
            cell = cmap.get((r["id"], c["id"]))
            has_val = cell is not None and cell.get("value") is not None
            val = float(cell["value"]) if has_val else 0.0
            col = "#94a3b8" if not has_val else (ve.PALETTE[abs(round(val)) % len(ve.PALETTE)] if scale == "categorical" else ("#0D9488" if val >= 0 else "#DC2626") if scale == "diverging" else "#3346D3")
            op = 0.05 if not has_val else (0.2 + 0.76 * min(1.0, abs(val) / max(abs(lo), abs(hi), 1.0)) if scale == "diverging" else (0.65 if span == 0 else 0.14 + 0.82 * max(0.0, min(1.0, (val - lo) / span))))
            out.append(f'<rect x="{lx + ci * cw + 1:.1f}" y="{ty + ri * ch + 1:.1f}" width="{cw - 2:.1f}" height="{ch - 2:.1f}" rx="2" fill="{col}" fill-opacity="{op:.2f}"/>')
            if has_val and (txt := cell.get("display") or (str(round(val, 2)) if cw >= 26 else "")):
                out.append(f'<text x="{lx + ci * cw + cw / 2:.1f}" y="{ty + ri * ch + ch / 2 + 3:.1f}" text-anchor="middle" font-size="9" fill="#0f172a">{_esc(_clip(txt, 6))}</text>')
            elif cell is not None and not has_val and (txt := cell.get("display")):
                out.append(f'<text x="{lx + ci * cw + cw / 2:.1f}" y="{ty + ri * ch + ch / 2 + 3:.1f}" text-anchor="middle" font-size="9" fill="#64748b">{_esc(_clip(txt, 6))}</text>')
    return out


def _svg_flow(v, w, h, ox=0, oy=0):
    nmap, out = {n["id"]: n for n in v.get("nodes") or ()}, []
    for l in v.get("links") or ():
        s, t = nmap.get(l["source"]), nmap.get(l["target"])
        if not s or not t: continue
        x0, x1 = ox + s["x"] * w + 7, ox + t["x"] * w - 7
        xm, sy0, sy1, ty0, ty1 = (x0 + x1) / 2, oy + l["sy0"] * h, oy + l["sy1"] * h, oy + l["ty0"] * h, oy + l["ty1"] * h
        d = f"M {x0:.1f} {sy0:.1f} C {xm:.1f} {sy0:.1f} {xm:.1f} {ty0:.1f} {x1:.1f} {ty0:.1f} L {x1:.1f} {ty1:.1f} C {xm:.1f} {ty1:.1f} {xm:.1f} {sy1:.1f} {x0:.1f} {sy1:.1f} Z"
        out.append(f'<path d="{d}" fill="{_col(l.get("color"), "#64748b")}" fill-opacity="0.34"/>')
    for i, n in enumerate(v.get("nodes") or ()):
        x, y0, y1, col = ox + n["x"] * w, oy + n["y0"] * h, oy + n["y1"] * h, _col(n.get("color"), ve.PALETTE[i % len(ve.PALETTE)])
        out.append(f'<rect x="{x - 7:.1f}" y="{y0:.1f}" width="14" height="{max(y1 - y0, 4):.1f}" rx="3" fill="{col}"/><text x="{x:.1f}" y="{max(y0 - 4, oy + 12):.1f}" text-anchor="middle" font-size="10" fill="#1e293b">{_esc(_clip(n["label"], 20))}</text>')
    return out


def _svg_panel(v, w, h, ox=0, oy=0, arr_id="v-arr"):
    kind = v.get("kind", "graph")
    if kind in ("graph", "hierarchy"): return _svg_graph(v, w, h, ox, oy, arr_id=arr_id)
    return _svg_chart(v, w, h, ox, oy) if kind == "chart" else (_svg_matrix(v, w, h, ox, oy) if kind == "matrix" else _svg_flow(v, w, h, ox, oy) if kind == "flow" else [])


def _panel_min_size(v):
    if v.get("kind") == "matrix":
        nrows, ncols = len(v.get("rows") or ()), len(v.get("cols") or ())
        return 140 + ncols * 14, 96 + nrows * 14
    return 0, 0


def export_svg(computed, width=960, height=620):
    """Render any computed visualization spec to a standalone offline SVG document string."""
    title, sub = _esc(computed.get("title") or "Visualization"), _esc(computed.get("subtitle") or "")
    head_h = 48 if sub else 34
    if computed.get("kind") == "dashboard":
        panels, cols, placed, r, c = computed.get("panels") or [], computed.get("columns", 2), [], 0, 0
        for p in panels:
            span = min(cols, 2 if p.get("span") == 2 else 1)
            if c + span > cols: r, c = r + 1, 0
            placed.append((p, r, c, span)); c += span
            if c >= cols: r, c = r + 1, 0
        nrows = max((row for _, row, _, _ in placed), default=0) + 1
        req_cw = max((( _panel_min_size(p)[0] + 24) / span for p, _, _, span in placed), default=0)
        req_rh = max((_panel_min_size(p)[1] + 40 for p, _, _, _ in placed), default=0)
        width = max(width, int(math.ceil(req_cw * cols + 24)))
        height = max(height, int(math.ceil(head_h + req_rh * nrows + 16)))
    else:
        mw, mh = _panel_min_size(computed)
        width = max(width, mw + 16)
        height = max(height, head_h + mh + 16)
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}" font-family="system-ui,-apple-system,sans-serif">',
             f'<rect width="{width}" height="{height}" fill="#ffffff"/><text x="20" y="24" font-size="16" font-weight="700" fill="#0f172a">{title}</text>']
    if sub: parts.append(f'<text x="20" y="42" font-size="11.5" fill="#64748b">{sub}</text>')
    if computed.get("kind") == "dashboard":
        cw, rh = (width - 24) / cols, (height - head_h - 16) / nrows
        for idx, (p, row, col, span) in enumerate(placed):
            ox, oy, pw = 12 + col * cw, head_h + row * rh, cw * span
            parts.append(f'<rect x="{ox + 4:.1f}" y="{oy + 4:.1f}" width="{pw - 8:.1f}" height="{rh - 8:.1f}" rx="6" fill="#f8fafc" stroke="#e2e8f0"/>'
                         f'<text x="{ox + 14:.1f}" y="{oy + 22:.1f}" font-size="12" font-weight="600" fill="#1e293b">{_esc(p.get("title") or "")}</text>')
            parts.extend(_svg_panel(p, pw - 16, rh - 32, ox + 8, oy + 26, arr_id=f"v-arr-{idx}"))
    else:
        parts.extend(_svg_panel(computed, width, height - head_h, 0, head_h))
    parts.append("</svg>")
    return "\n".join(parts)


def export_graphml(spec):
    """Export a graph, hierarchy, or flow visualization to GraphML XML via NetworkX."""
    kind = spec.get("kind", "graph")
    if kind not in ("graph", "hierarchy", "flow"):
        raise ValueError(f"GraphML export applies to graph, hierarchy, or flow (not {kind!r})")
    directed, raw_e = (kind != "graph" or spec.get("directed", True)), spec.get("edges" if kind == "graph" else "links") or ()
    pairs = [(e["source"], e["target"]) if directed else tuple(sorted((e["source"], e["target"]))) for e in raw_e]
    multi = kind in ("graph", "flow") and len(pairs) != len(set(pairs))
    G = (nx.MultiDiGraph() if directed else nx.MultiGraph()) if multi else (nx.DiGraph() if directed else nx.Graph())
    for n in spec.get("nodes") or ():
        ny = (float(n["y0"]) + float(n["y1"])) / 2 if kind == "flow" and "y0" in n and "y1" in n else float(n.get("y", 0.0))
        G.add_node(n["id"], label=str(n.get("label", n["id"])), subtitle=str(n.get("subtitle", "")),
                   group=str(n.get("group", "")), container=str(n.get("container", "")), kind=str(n.get("kind", "")),
                   shape=str(n.get("shape", "")), color=str(n.get("color", "")), x=float(n.get("x", 0.0)), y=ny,
                   summary=str(n.get("summary", "")), citations="; ".join(n.get("citations") or ()), attrs=json.dumps(n.get("attrs") or {}, ensure_ascii=False))
    if kind == "hierarchy":
        for n in spec.get("nodes") or ():
            if n.get("parent"): G.add_edge(n["parent"], n["id"], weight=float(n.get("value") or 1.0))
    else:
        for e in raw_e:
            G.add_edge(e["source"], e["target"], weight=float(e.get("weight", e.get("value", 1.0))),
                       relation=str(e.get("relation", "")), label=str(e.get("label", "")), curve=str(e.get("curve", "")),
                       bidirectional=bool(e.get("bidirectional", False)), summary=str(e.get("summary", "")), citations="; ".join(e.get("citations") or ()))
    return "\n".join(nx.generate_graphml(G))

"""Visualization spec schema, validation, normalization, and incremental patching.

Tier 2 module: validates interactive visualization & diagram specs across 6 kinds (`graph`, `chart`,
`matrix`, `hierarchy`, `flow`, `dashboard`), rejects forged check/status keys and unsafe glyphs,
and applies incremental patches. Reads/writes no files.
"""
import math, re

from .models.common import FORGED_USER_KEYS

KINDS = ("graph", "chart", "matrix", "hierarchy", "flow", "dashboard")
LAYOUTS = ("spring", "forceatlas2", "arf", "layered", "radial", "circular", "shell", "bipartite",
           "spectral", "spiral", "planar", "kamada_kawai")
SHAPES = ("circle", "rect", "box", "diamond", "pill", "hex", "cylinder", "note")
EDGE_STYLES, EDGE_CURVES, DIRECTIONS = ("solid", "dashed", "dotted"), ("auto", "straight", "curved", "elbow"), ("LR", "TB")
COLOR_BY = ("group", "community", "pagerank", "betweenness")
SIZE_BY = ("default", "degree", "pagerank", "betweenness")
CHART_TYPES = ("bar", "grouped_bar", "stacked_bar", "line", "area", "scatter", "bubble", "timeline", "forest", "radar")
SCALES, MATRIX_SORTS, HIER_MODES = ("sequential", "diverging", "categorical"), ("none", "sum", "spectral", "cluster"), ("horizontal", "vertical", "radial")
PALETTE = ("#3346D3", "#0D9488", "#D97706", "#DC2626", "#7C3AED", "#2563EB", "#059669", "#DB2777", "#EA580C", "#4F46E5")
FORGED_GLYPHS = re.compile(r"[✓✗⚠↻]")
FORGED_ATTR = re.compile(r"\b(?:checked|mark|verdict|owner)\s*=", re.I)
FORGED_KEYS = FORGED_USER_KEYS | frozenset({"mark", "verdict", "verdict_note", "status", "status_note"})
COLOR_RE, CTRL_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$"), re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufffe\uffff]")
MAX_NODES, MAX_EDGES, MAX_SERIES, MAX_POINTS, MAX_MATRIX, MAX_PANELS, MAX_CONTAINERS = 400, 2000, 24, 1000, 120, 6, 40


def _no_forged(d, where):
    if bad := [k for k in d if str(k).strip().lower() in FORGED_KEYS]: raise ValueError(f"forged check/status field '{bad[0]}' in {where}: visualizations carry no check mark")

def _obj(x, where):
    if not isinstance(x, dict): raise ValueError(f"{where} must be an object")
    _no_forged(x, where); return x

def _list_arg(d, k):
    if (v := d.get(k)) is None: return ()
    if not isinstance(v, list): raise ValueError(f"{k} must be a list")
    return v

def _uid(d, where, ids, limit=120):
    if not (nid := safe_str(d.get("id"), f"{where}.id", limit=limit)) or nid in ids: raise ValueError(f"{where} missing or duplicate id {nid!r}")
    ids.add(nid); return nid

def safe_str(v, what, multiline=False, limit=2000):
    """Validate text against control chars, forged check glyphs/attributes, and HTML comments."""
    s = "" if v is None else str(v)
    if len(s) > limit: raise ValueError(f"{what} too long ({len(s)} > {limit})")
    if CTRL_RE.search(s): raise ValueError(f"control characters not allowed in {what}")
    if not multiline and ("\n" in s or "\r" in s): s = " ".join(s.split())
    if FORGED_GLYPHS.search(s) or FORGED_ATTR.search(s) or "<!--" in s or "-->" in s:
        raise ValueError(f"unsafe or forged check content in {what}: visualizations carry no check mark")
    return s.strip()

def _safe_num(v, what, default=None, lo=-1e12, hi=1e12):
    if v is None or v == "": return default
    if isinstance(v, bool): raise ValueError(f"{what} must be a number")
    try: f = float(v)
    except (TypeError, ValueError, OverflowError): raise ValueError(f"{what} must be a number") from None
    if not math.isfinite(f): raise ValueError(f"{what} must be finite")
    if (lo is not None and f < lo) or (hi is not None and f > hi): raise ValueError(f"{what} out of range [{lo}, {hi}]")
    return f

def _safe_color(v):
    return s if COLOR_RE.match(s := str(v or "").strip()) else ""

def _safe_cites(raw):
    if not raw: return []
    if not isinstance(raw, list): raise ValueError("citations must be a list of strings")
    return [safe_str(c, "citation", limit=300) for c in raw[:40] if str(c or "").strip()]

def _safe_attrs(raw):
    if not raw: return {}
    out = {}
    for k, v in list(_obj(raw, "attrs").items())[:24]:
        if not (ks := safe_str(k, "attr key", limit=60)): continue
        if isinstance(v, (bool, int, float)):
            if not isinstance(v, bool): _safe_num(v, f"attr {ks}")
            out[ks] = v
        elif v is not None: out[ks] = safe_str(v, f"attr {ks}", limit=300)
    return out


def _clean_opts(raw):
    opts, out = (raw if isinstance(raw, dict) else {}), {}
    _no_forged(opts, "options")
    for k, v in opts.items():
        if isinstance(v, str):
            v = safe_str(v, f"options.{k}", limit=120)
        if k in ("show_labels", "show_inferred", "show_values", "show_containers") and isinstance(v, bool):
            out[k] = v
        elif (k == "color_by" and v in COLOR_BY) or (k == "size_by" and v in SIZE_BY):
            out[k] = v
    return out


def _norm_containers(raw):
    if not raw:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_CONTAINERS:
        raise ValueError(f"containers must be a list of at most {MAX_CONTAINERS} objects")
    out, ids = [], set()
    for i, c in enumerate(raw):
        c = _obj(c, f"container[{i}]")
        cid = _uid(c, f"container[{i}]", ids, limit=80)
        st = "dashed" if str(c.get("style") or "solid").strip().lower() == "dashed" else "solid"
        out.append({"id": cid, "label": safe_str(c.get("label") or cid, "container label", limit=140),
                    "subtitle": safe_str(c.get("subtitle") or "", "container subtitle", limit=120),
                    "color": _safe_color(c.get("color")), "style": st,
                    "summary": safe_str(c.get("summary") or "", "container summary", multiline=True, limit=1200),
                    "citations": _safe_cites(c.get("citations"))})
    return out


def _norm_node(n, i, ids):
    n = _obj(n, f"node[{i}]")
    nid, sh = _uid(n, f"node[{i}]", ids), str(n.get("shape") or "circle").strip().lower()
    node = {"id": nid, "label": safe_str(n.get("label") or nid, "node label", limit=180),
            "subtitle": safe_str(n.get("subtitle") or "", "node subtitle", limit=120),
            "group": safe_str(n.get("group") or "", "node group", limit=80),
            "container": safe_str(n.get("container") or "", "node container", limit=80),
            "kind": safe_str(n.get("kind") or "", "node kind", limit=60),
            "size": _safe_num(n.get("size"), "node size", default=1.0, lo=0.3, hi=5.0),
            "color": _safe_color(n.get("color")), "shape": sh if sh in SHAPES else "circle",
            "pinned": bool(n.get("pinned", False)),
            "summary": safe_str(n.get("summary") or "", "node summary", multiline=True, limit=1600),
            "attrs": _safe_attrs(n.get("attrs")), "citations": _safe_cites(n.get("citations"))}
    xv, yv = n.get("x"), n.get("y")
    if xv is not None and xv != "" and yv is not None and yv != "":
        node["x"], node["y"] = _safe_num(xv, "node x"), _safe_num(yv, "node y")
    else:
        node["pinned"] = False
    return node


def _norm_edge(e, i, ids):
    e = _obj(e, f"edge[{i}]")
    src, dst = safe_str(e.get("source"), "edge.source", limit=120), safe_str(e.get("target"), "edge.target", limit=120)
    if src not in ids or dst not in ids:
        raise ValueError(f"edge[{i}] references unknown node ({src!r} -> {dst!r})")
    st, cv = str(e.get("style") or "solid").strip().lower(), str(e.get("curve") or "auto").strip().lower()
    return {"source": src, "target": dst, "label": safe_str(e.get("label") or "", "edge label", limit=120),
            "relation": safe_str(e.get("relation") or "", "edge relation", limit=80),
            "weight": _safe_num(e.get("weight"), "edge weight", default=1.0, lo=0.01, hi=1000.0),
            "style": st if st in EDGE_STYLES else "solid", "curve": cv if cv in EDGE_CURVES else "auto",
            "bidirectional": bool(e.get("bidirectional", False)), "color": _safe_color(e.get("color")),
            "summary": safe_str(e.get("summary") or "", "edge summary", multiline=True, limit=1200),
            "citations": _safe_cites(e.get("citations")), "inferred": bool(e.get("inferred", False)),
            **({"directed": bool(e["directed"])} if "directed" in e and e["directed"] is not None else {})}


def _norm_graph(spec):
    rn, re_ = spec.get("nodes") or [], spec.get("edges") or []
    if not isinstance(rn, list) or not isinstance(re_, list):
        raise ValueError("graph requires 'nodes' and 'edges' arrays")
    if len(rn) > MAX_NODES or len(re_) > MAX_EDGES:
        raise ValueError(f"graph exceeds limits ({MAX_NODES} nodes, {MAX_EDGES} edges)")
    if (layout := str(spec.get("layout") or "spring").strip().lower()) not in LAYOUTS:
        raise ValueError(f"unknown layout {layout!r}; use one of {', '.join(LAYOUTS)}")
    direction, ids = str(spec.get("direction") or "LR").strip().upper(), set()
    return {"directed": bool(spec.get("directed", True)), "layout": layout,
            "direction": direction if direction in DIRECTIONS else "LR",
            "containers": _norm_containers(spec.get("containers")),
            "nodes": [_norm_node(n, i, ids) for i, n in enumerate(rn)],
            "edges": [_norm_edge(e, i, ids) for i, e in enumerate(re_)]}


def _norm_point(p, pi, num_x=False):
    p = _obj(p, f"point[{pi}]")
    xv = p.get("x")
    if isinstance(xv, (int, float)) and not isinstance(xv, bool):
        xc = _safe_num(xv, "point.x")
    elif num_x and isinstance(xv, str) and xv.strip():
        try: xc = _safe_num(xv, "point.x")
        except ValueError: xc = safe_str(xv, "point.x", limit=160)
    else:
        xc = safe_str(xv, "point.x", limit=160)
    yv = p.get("y")
    yc = None if (yv is None or yv == "") else _safe_num(yv, "point.y")
    pt = {"x": xc, "y": yc, "id": safe_str(p.get("id") or "", "point.id", limit=120),
          "label": safe_str(p.get("label") or "", "point.label", limit=180), "group": safe_str(p.get("group") or "", "point.group", limit=80),
          "summary": safe_str(p.get("summary") or "", "point.summary", multiline=True, limit=1200), "citations": _safe_cites(p.get("citations"))}
    if (rv := p.get("r") if p.get("r") is not None else p.get("size")) is not None and rv != "":
        pt["r"] = _safe_num(rv, "point.r", lo=0.5)
    for k in ("low", "high"):
        if p.get(k) is not None and p.get(k) != "":
            pt[k] = _safe_num(p.get(k), f"point.{k}")
    return pt


def _norm_chart(spec):
    if (ctype := str(spec.get("chart_type") or "bar").strip().lower()) not in CHART_TYPES:
        raise ValueError(f"unknown chart_type {ctype!r}; use one of {', '.join(CHART_TYPES)}")
    xt = v if (v := str(spec.get("x_type") or "category").strip().lower()) in ("category", "number", "year") else "category"
    raw_s = spec.get("series") or []
    if not isinstance(raw_s, list) or not (1 <= len(raw_s) <= MAX_SERIES):
        raise ValueError(f"chart needs 1..{MAX_SERIES} series")
    series, total = [], 0
    for si, s in enumerate(raw_s):
        s = _obj(s, f"series[{si}]")
        if not isinstance(s.get("points"), list):
            raise ValueError(f"series[{si}] needs a 'points' list")
        if (total := total + len(s["points"])) > MAX_POINTS:
            raise ValueError(f"chart exceeds {MAX_POINTS} total points")
        series.append({"name": safe_str(s.get("name") or f"Series {si + 1}", "series name", limit=120),
                       "color": _safe_color(s.get("color")),
                       "points": [_norm_point(p, pi, num_x=xt in ("number", "year")) for pi, p in enumerate(s["points"])]})
    raw_a, anns = spec.get("annotations"), []
    if raw_a is not None and not isinstance(raw_a, list):
        raise ValueError("annotations must be a list")
    for a in (raw_a or [])[:20]:
        if isinstance(a, dict) and a.get("axis") in ("x", "y") and a.get("value") is not None:
            _no_forged(a, "annotation")
            v = a["value"]
            val = _safe_num(v, "annotation.value") if isinstance(v, (int, float)) and not isinstance(v, bool) else safe_str(v, "annotation.value", limit=120)
            anns.append({"axis": a["axis"], "value": val, "label": safe_str(a.get("label") or "", "annotation", limit=120), "color": _safe_color(a.get("color"))})
    y_dom = None
    if (yd := spec.get("y_domain")) is not None:
        if not isinstance(yd, list) or len(yd) != 2:
            raise ValueError("y_domain must be [min, max]")
        lo, hi = _safe_num(yd[0], "y_domain[0]"), _safe_num(yd[1], "y_domain[1]")
        if lo is None or hi is None or lo >= hi:
            raise ValueError("y_domain needs finite [min, max] with min < max")
        y_dom = [lo, hi]
    return {"chart_type": ctype, "x_label": safe_str(spec.get("x_label") or "", "x_label", limit=120),
            "y_label": safe_str(spec.get("y_label") or "", "y_label", limit=120),
            "x_type": xt, "y_domain": y_dom, "series": series, "annotations": anns}


def _norm_matrix_axes(raw, what):
    if not isinstance(raw, list) or not (1 <= len(raw) <= MAX_MATRIX):
        raise ValueError(f"matrix {what} needs 1..{MAX_MATRIX} entries")
    out, ids = [], set()
    for i, item in enumerate(raw):
        d = _obj({"id": item, "label": item} if isinstance(item, str) else item, f"{what}[{i}]")
        aid = _uid(d, f"{what}[{i}]", ids)
        out.append({"id": aid, "label": safe_str(d.get("label") or aid, f"{what}.label", limit=160),
                    "group": safe_str(d.get("group") or "", f"{what}.group", limit=80),
                    "summary": safe_str(d.get("summary") or "", f"{what}.summary", multiline=True, limit=1000),
                    "citations": _safe_cites(d.get("citations"))})
    return out, ids


def _norm_matrix(spec):
    rows, rids = _norm_matrix_axes(spec.get("rows") or [], "rows")
    cols, cids = _norm_matrix_axes(spec.get("cols") or [], "cols")
    raw_c = spec.get("cells") or []
    if not isinstance(raw_c, list) or len(raw_c) > MAX_MATRIX * MAX_MATRIX:
        raise ValueError("matrix 'cells' must be a list within size limits")
    cells = []
    for i, c in enumerate(raw_c):
        c = _obj(c, f"cell[{i}]")
        r, col = safe_str(c.get("row"), "cell.row", limit=120), safe_str(c.get("col"), "cell.col", limit=120)
        if r not in rids or col not in cids:
            raise ValueError(f"cell[{i}] references unknown row/col ({r!r}, {col!r})")
        cv = c.get("value")
        cval = None if (cv is None or cv == "") else _safe_num(cv, "cell.value")
        cells.append({"row": r, "col": col, "value": cval,
                      "display": safe_str(c.get("display") or "", "cell.display", limit=40),
                      "label": safe_str(c.get("label") or "", "cell.label", limit=120),
                      "summary": safe_str(c.get("summary") or "", "cell.summary", multiline=True, limit=1200),
                      "citations": _safe_cites(c.get("citations"))})
    scale, sort = str(spec.get("scale") or "sequential").strip().lower(), str(spec.get("sort") or "none").strip().lower()
    return {"rows": rows, "cols": cols, "cells": cells, "scale": scale if scale in SCALES else "sequential",
            "sort": sort if sort in MATRIX_SORTS else "none", "value_label": safe_str(spec.get("value_label") or "", "value_label", limit=100)}


def _norm_hierarchy(spec):
    raw = spec.get("nodes") or []
    if not isinstance(raw, list) or not (1 <= len(raw) <= MAX_NODES):
        raise ValueError(f"hierarchy needs 1..{MAX_NODES} nodes")
    nodes, ids = [], set()
    for i, n in enumerate(raw):
        n = _obj(n, f"hierarchy node[{i}]")
        nid = _uid(n, f"hierarchy node[{i}]", ids)
        nodes.append({"id": nid, "parent": safe_str(n.get("parent") or "", "node.parent", limit=120),
                      "label": safe_str(n.get("label") or nid, "node.label", limit=180),
                      "subtitle": safe_str(n.get("subtitle") or "", "node.subtitle", limit=120),
                      "group": safe_str(n.get("group") or "", "node.group", limit=80), "kind": safe_str(n.get("kind") or "", "node.kind", limit=60),
                      "value": _safe_num(n.get("value"), "node.value", default=1.0, lo=0.0), "color": _safe_color(n.get("color")),
                      "summary": safe_str(n.get("summary") or "", "node.summary", multiline=True, limit=1400),
                      "citations": _safe_cites(n.get("citations"))})
    pmap = {n["id"]: n["parent"] for n in nodes}
    for n in nodes:
        if n["parent"] and n["parent"] not in ids:
            raise ValueError(f"hierarchy node {n['id']!r} references missing parent {n['parent']!r}")
        cur, seen = n["id"], set()
        while cur:
            if cur in seen:
                raise ValueError(f"cycle detected in hierarchy at {cur!r}")
            seen.add(cur); cur = pmap.get(cur) or ""
    ori = str(spec.get("orientation") or "horizontal").strip().lower()
    return {"orientation": ori if ori in HIER_MODES else "horizontal", "nodes": nodes}


def _norm_flow(spec):
    rn, rl = spec.get("nodes") or [], spec.get("links") or []
    if not isinstance(rn, list) or not isinstance(rl, list) or not (1 <= len(rn) <= MAX_NODES) or len(rl) > MAX_EDGES:
        raise ValueError("flow requires bounded 'nodes' and 'links' arrays")
    nodes, ids = [], set()
    for i, n in enumerate(rn):
        n = _obj(n, f"flow node[{i}]")
        nid, st = _uid(n, f"flow node[{i}]", ids), n.get("stage")
        nodes.append({"id": nid, "label": safe_str(n.get("label") or nid, "flow label", limit=160),
                      "stage": int(st) if isinstance(st, int) and not isinstance(st, bool) and 0 <= st <= 20 else None,
                      "group": safe_str(n.get("group") or "", "flow group", limit=80), "color": _safe_color(n.get("color")),
                      "summary": safe_str(n.get("summary") or "", "flow summary", multiline=True, limit=1400),
                      "citations": _safe_cites(n.get("citations"))})
    links = []
    for i, l in enumerate(rl):
        l = _obj(l, f"flow link[{i}]")
        s, t = safe_str(l.get("source"), "link.source", limit=120), safe_str(l.get("target"), "link.target", limit=120)
        if s not in ids or t not in ids or s == t:
            raise ValueError(f"flow link[{i}] has invalid endpoints ({s!r} -> {t!r})")
        links.append({"source": s, "target": t, "value": _safe_num(l.get("value"), "link.value", default=1.0, lo=0.001),
                      "label": safe_str(l.get("label") or "", "link.label", limit=120), "color": _safe_color(l.get("color")),
                      "summary": safe_str(l.get("summary") or "", "link.summary", multiline=True, limit=1200),
                      "citations": _safe_cites(l.get("citations"))})
    return {"nodes": nodes, "links": links}


def normalize_spec(spec, depth=0):
    """Validate and normalize any visualization spec -> clean dict (rejects forged check marks)."""
    spec = _obj(spec, "visualization")
    if (kind := str(spec.get("kind") or "graph").strip().lower()) not in KINDS:
        raise ValueError(f"unknown visualization kind {kind!r}; use one of {', '.join(KINDS)}")
    if kind == "dashboard" and depth > 0:
        raise ValueError("nested dashboards are not allowed")
    base = {"kind": kind, "title": safe_str(spec.get("title"), "title", limit=200) or "Untitled visualization",
            "subtitle": safe_str(spec.get("subtitle") or "", "subtitle", limit=300),
            "description": safe_str(spec.get("description") or "", "description", multiline=True, limit=2000),
            "notes": safe_str(spec.get("notes") or "", "notes", multiline=True, limit=2000),
            "options": _clean_opts(spec.get("options"))}
    if kind == "dashboard":
        raw_p = spec.get("panels") or []
        if not isinstance(raw_p, list) or not (1 <= len(raw_p) <= MAX_PANELS):
            raise ValueError(f"dashboard needs 1..{MAX_PANELS} panels")
        panels = [{**normalize_spec(p, depth=depth + 1), "id": safe_str(p.get("id") or f"panel-{i + 1}", "panel.id", limit=60),
                   "span": 2 if p.get("span") == 2 else 1} for i, p in enumerate(raw_p)]
        if (sum(len(p.get("nodes") or ()) for p in panels) > 600
                or sum(len(p.get("edges") or p.get("links") or ()) for p in panels) > 3000
                or sum(len(p.get("cells") or ()) for p in panels) > 14400
                or sum(len(p.get("rows") or ()) * len(p.get("cols") or ()) for p in panels) > MAX_MATRIX * MAX_MATRIX
                or sum(len(s.get("points") or ()) for p in panels for s in p.get("series") or ()) > 2000):
            raise ValueError("dashboard exceeds aggregate item limits")
        cols_n = spec.get("columns")
        return {**base, "columns": cols_n if type(cols_n) is int and cols_n in (1, 2, 3) else 2, "panels": panels}
    return {**base, **{"graph": _norm_graph, "chart": _norm_chart, "matrix": _norm_matrix,
                       "hierarchy": _norm_hierarchy, "flow": _norm_flow}[kind](spec)}


def json_copy(obj):
    """Deep-copy plain JSON structures."""
    return ({k: json_copy(v) for k, v in obj.items()} if isinstance(obj, dict)
            else [json_copy(x) for x in obj] if isinstance(obj, list) else obj)


def _patch_nodes(out, patch, is_graph):
    if not any(k in patch for k in ("remove_nodes", "add_nodes", "update_nodes", "unpin_nodes", "pin_nodes", "remove_edges", "add_edges")): return
    if (raw_n := out.get("nodes")) is not None and (not isinstance(raw_n, list) or any(not isinstance(n, dict) or not n.get("id") for n in raw_n)):
        raise ValueError("nodes must be a list of objects with id")
    by_id = {str(n["id"]): n for n in raw_n or ()}
    for nid in _list_arg(patch, "remove_nodes"):
        by_id.pop(str(nid), None)
    for n in _list_arg(patch, "add_nodes"):
        if isinstance(n, dict) and n.get("id"):
            by_id[str(n["id"])] = n
    for n in _list_arg(patch, "update_nodes"):
        if isinstance(n, dict) and str(n.get("id")) in by_id:
            by_id[str(n["id"])] = {**by_id[str(n["id"])], **n}
    if is_graph:
        unpin = lambda d: {f: v for f, v in d.items() if f not in ("x", "y")} | {"pinned": False}
        for nid in _list_arg(patch, "unpin_nodes"):
            if (k := str(nid)) in by_id: by_id[k] = unpin(by_id[k])
        pins = patch.get("pin_nodes")
        if pins is not None and not isinstance(pins, dict):
            raise ValueError("pin_nodes must be an object")
        for nid, xy in (pins or {}).items():
            if nid not in by_id: continue
            if xy is None or xy is False: by_id[nid] = unpin(by_id[nid])
            elif isinstance(xy, dict) and "x" in xy and "y" in xy:
                by_id[nid] = {**by_id[nid], "x": xy["x"], "y": xy["y"], "pinned": bool(xy.get("pinned", True))}
            elif isinstance(xy, (list, tuple)) and len(xy) == 2:
                by_id[nid] = {**by_id[nid], "x": xy[0], "y": xy[1], "pinned": True}
    out["nodes"] = list(by_id.values())
    if is_graph:
        if (raw_e := out.get("edges")) is not None and (not isinstance(raw_e, list) or any(not isinstance(e, dict) or "source" not in e or "target" not in e for e in raw_e)):
            raise ValueError("edges must be a list of objects with source and target")
        rm_e = {(str(e["source"]), str(e["target"])) for e in _list_arg(patch, "remove_edges")
                if isinstance(e, dict) and e.get("source") is not None and e.get("target") is not None}
        out["edges"] = [e for e in (raw_e or ()) if str(e["source"]) in by_id and str(e["target"]) in by_id and (str(e["source"]), str(e["target"])) not in rm_e] + [e for e in _list_arg(patch, "add_edges") if isinstance(e, dict)]
    elif out.get("kind") == "flow":
        if (raw_l := out.get("links")) is not None and (not isinstance(raw_l, list) or any(not isinstance(l, dict) or "source" not in l or "target" not in l for l in raw_l)):
            raise ValueError("links must be a list of objects with source and target")
        out["links"] = [l for l in (raw_l or ()) if str(l["source"]) in by_id and str(l["target"]) in by_id]


def patch_spec(spec, patch):
    """Apply an incremental patch dict to a spec and return the normalized result."""
    patch, out = _obj(patch, "patch"), json_copy(spec)
    for k in ("title", "subtitle", "description", "notes", "layout", "direction", "directed", "containers",
              "chart_type", "x_label", "y_label", "x_type", "y_domain", "scale", "sort", "value_label",
              "orientation", "columns", "nodes", "edges", "series", "annotations", "rows", "cols", "cells", "links", "panels"):
        if k in patch: out[k] = patch[k]
    if "options" in patch: out["options"] = {**(out.get("options") or {}), **_obj(patch["options"], "options")}
    if (kind := out.get("kind", "graph")) in ("graph", "hierarchy", "flow"): _patch_nodes(out, patch, kind == "graph")
    return normalize_spec(out)

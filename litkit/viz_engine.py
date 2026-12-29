"""NetworkX + NumPy visualization layout, analytics, seriation, and flow geometry engine.

Tier 2 module: converts validated specs from `viz_spec` into NetworkX graphs, computes pure-NumPy
PageRank, centrality, communities, 12 layouts (zero SciPy dependency), matrix seriation, hierarchy
tree coordinates, Sankey/flow geometry, and ad-hoc graph queries (`analyze_graph`). Reads/writes no files.
"""
import math
from collections import defaultdict, deque

import networkx as nx
import numpy as np

from .viz_spec import (CHART_TYPES, COLOR_RE, CTRL_RE, DIRECTIONS, EDGE_CURVES, FORGED_KEYS, HIER_MODES, KINDS, LAYOUTS,
                       MATRIX_SORTS, PALETTE, SCALES, SHAPES, normalize_spec, patch_spec, safe_str)

__all__ = ["KINDS", "LAYOUTS", "SHAPES", "EDGE_CURVES", "DIRECTIONS", "CHART_TYPES", "SCALES",
           "MATRIX_SORTS", "HIER_MODES", "PALETTE", "COLOR_RE", "CTRL_RE", "FORGED_KEYS", "normalize_spec", "patch_spec",
           "safe_str", "to_networkx", "pagerank_numpy", "compute_layout", "compute_analytics",
           "compute_viz", "analyze_graph"]


def to_networkx(spec):
    """Build a NetworkX Graph or DiGraph from a normalized graph/hierarchy/flow spec."""
    kind = spec.get("kind") or "graph"
    G = nx.DiGraph() if (kind != "graph" or spec.get("directed", True)) else nx.Graph()
    for n in spec.get("nodes") or ():
        G.add_node(n["id"], label=n.get("label", n["id"]), group=n.get("group", ""), kind=n.get("kind", ""))
    if kind == "hierarchy":
        for n in spec.get("nodes") or ():
            if n.get("parent"):
                G.add_edge(n["parent"], n["id"], weight=float(n.get("value") or 1.0))
    else:
        for e in spec.get("edges" if kind == "graph" else "links") or ():
            u, v, w = e["source"], e["target"], float(e.get("weight", e.get("value", 1.0)))
            if G.has_edge(u, v):
                G[u][v]["weight"] = float(G[u][v].get("weight", 0.0)) + w
            else:
                G.add_edge(u, v, weight=w, relation=e.get("relation", ""), label=e.get("label", ""))
    return G


def pagerank_numpy(G, alpha=0.85, max_iter=60, tol=1e-6):
    """Pure-NumPy PageRank (zero SciPy dependency) -> {node_id: score}."""
    nodes = list(G.nodes())
    if not (n := len(nodes)):
        return {}
    idx, M = {u: i for i, u in enumerate(nodes)}, np.zeros((n, n), dtype=np.float64)
    for u, v, d in G.edges(data=True):
        w = max(float(d.get("weight", 1.0)), 1e-9)
        M[idx[v], idx[u]] += w
        if not G.is_directed() and u != v:
            M[idx[u], idx[v]] += w
    col_sum = M.sum(axis=0)
    dangling = col_sum == 0
    M[:, ~dangling] /= col_sum[~dangling]
    r, base = np.full(n, 1.0 / n, dtype=np.float64), (1.0 - alpha) / n
    for _ in range(max_iter):
        r_new = alpha * (M @ r + r[dangling].sum() / n) + base
        if np.abs(r_new - r).sum() < tol:
            r = r_new; break
        r = r_new
    return {u: round(float(r[i]), 5) for i, u in enumerate(nodes)}


def _layered_pos(G, direction="LR"):
    layers = []
    if G.is_directed() and nx.is_directed_acyclic_graph(G):
        layers = [sorted(g) for g in nx.topological_generations(G)]
    else:
        rem, seen = set(G.nodes()), set()
        while rem:
            roots = sorted([u for u in rem if (G.in_degree(u) if G.is_directed() else 0) == 0]) or [max(rem, key=lambda u: (G.degree(u), u))]
            q, lvl = deque((r, 0) for r in roots), {}
            while q:
                u, d = q.popleft()
                if u in seen:
                    continue
                seen.add(u); lvl[u] = d
                for v in sorted(list(G.successors(u)) if G.is_directed() else list(G.neighbors(u))):
                    if v not in seen:
                        q.append((v, d + 1))
            rem -= set(lvl)
            off = len(layers)
            for u, d in lvl.items():
                while len(layers) <= off + d:
                    layers.append([])
                layers[off + d].append(u)
    # Order each layer by the mean position of its neighbours (back and forth a few times), so fewer edges cross.
    layers = [sorted(layer) for layer in layers]
    rank = {u: j / max(len(layer) - 1, 1) if len(layer) > 1 else 0.5 for layer in layers for j, u in enumerate(layer)}
    for sweep in range(6):
        for layer in layers if sweep % 2 == 0 else reversed(layers):
            near = {u: [rank[v] for v in nx.all_neighbors(G, u) if v != u] for u in layer}
            layer.sort(key=lambda u: (sum(near[u]) / len(near[u]) if near[u] else rank[u], u))
            for j, u in enumerate(layer):
                rank[u] = j / (len(layer) - 1) if len(layer) > 1 else 0.5
    # A long layer continues in neighbouring slots, filled row by row, so its nodes stay readable.
    longest = max(10, round(1.3 * math.sqrt(len(G))))
    width = [max(1, math.ceil(len(layer) / longest)) for layer in layers]
    total, start, pos = max(sum(width), 1), 0, {}
    for layer, w in zip(layers, width):
        rows = math.ceil(len(layer) / w)
        for j, u in enumerate(layer):
            primary = 0.5 if total == 1 else (start + j % w) / (total - 1)
            secondary = 0.5 if rows == 1 else (j // w) / (rows - 1)
            pos[u] = (secondary, primary) if direction == "TB" else (primary, secondary)
        start += w
    return pos


def _radial_pos(G, pr):
    U = G.to_undirected()
    root = max(G.nodes(), key=lambda u: (pr.get(u, 0.0), G.degree(u), u))
    dist = nx.single_source_shortest_path_length(U, root)
    maxd, rings = max(dist.values(), default=0), defaultdict(list)
    for u in sorted(G.nodes()):
        rings[dist.get(u, maxd + 1)].append(u)
    rmax, pos = max(rings) or 1, {}
    for d, us in rings.items():
        if d == 0 and len(us) == 1:
            pos[us[0]] = (0.5, 0.5); continue
        r = 0.44 * (d / rmax)
        for i, u in enumerate(us):
            ang = 2 * math.pi * i / len(us) - math.pi / 2
            pos[u] = (0.5 + r * math.cos(ang), 0.5 + r * math.sin(ang))
    return pos


def _clamp_pin(n):
    return round(min(max(float(n["x"]), 0.02), 0.98), 4), round(min(max(float(n["y"]), 0.02), 0.98), 4)


def _raw_layout(G, layout, nodes, pr, direction="LR"):
    U, by_g = G.to_undirected(), defaultdict(list)
    for n in nodes or ():
        by_g[n.get("group") or ""].append(n["id"])
    if layout == "spring":
        pinned = {n["id"]: _clamp_pin(n) for n in (nodes or ())
                  if n.get("pinned") and "x" in n and "y" in n and n["id"] in G}
        kw = {"seed": 42, "k": 1.4 / math.sqrt(len(G)), "iterations": 80}
        if 0 < len(pinned) < len(G):
            kw.update({"pos": pinned, "fixed": list(pinned)})
        return nx.spring_layout(G, **kw), layout, ""
    if layout == "forceatlas2":
        return nx.forceatlas2_layout(U, seed=42, max_iter=120), layout, ""
    if layout == "arf":
        return nx.arf_layout(U, seed=42, max_iter=80), layout, ""
    if layout == "layered":
        return _layered_pos(G, direction=direction), layout, ""
    if layout == "radial":
        return _radial_pos(G, pr or {}), layout, ""
    if layout == "circular":
        return nx.circular_layout(G), layout, ""
    if layout == "spiral":
        return nx.spiral_layout(G), layout, ""
    if layout == "spectral":
        return (nx.spectral_layout(U) if nx.is_connected(U) and len(G) >= 3 else nx.spring_layout(G, seed=42)), layout, ""
    if layout == "shell":
        shells = [sorted(v) for _, v in sorted(by_g.items(), key=lambda kv: (len(kv[1]), kv[0]))]
        return nx.shell_layout(G, nlist=shells if len(shells) > 1 else None), layout, ""
    if layout == "bipartite":
        top = sorted(by_g.items(), key=lambda kv: -len(kv[1]))[0][1] if len(by_g) >= 2 else list(G.nodes())[:len(G) // 2]
        return nx.bipartite_layout(G, top), layout, ""
    if layout == "planar":
        return (nx.planar_layout(U), layout, "") if nx.check_planarity(U)[0] else (nx.arf_layout(U, seed=42, max_iter=80), "arf", "non-planar; used arf")
    if layout == "kamada_kawai":
        try:
            return nx.kamada_kawai_layout(U), layout, ""
        except ImportError:
            return nx.arf_layout(U, seed=42, max_iter=80), "arf", "kamada_kawai needs SciPy; used arf"
    return nx.spring_layout(G, seed=42), "spring", ""


def compute_layout(G, layout="spring", nodes=None, pr=None, direction="LR"):
    """Compute deterministic 2D coords normalized to [0.07, 0.93] x [0.09, 0.91] -> (pos, eff_layout, note)."""
    if not G:
        return {}, layout, ""
    if len(G) == 1:
        u = next(iter(G.nodes()))
        pin = next((_clamp_pin(n) for n in (nodes or ()) if n["id"] == u and n.get("pinned") and "x" in n and "y" in n), (0.5, 0.5))
        return {u: pin}, layout, ""
    try:
        raw, eff, note = _raw_layout(G, layout, nodes, pr, direction=direction)
    except Exception:  # noqa: BLE001 - safe fallback on degenerate graphs
        raw, eff, note = nx.spring_layout(G, seed=42), "spring", f"{layout} fallback to spring"
    if any(not (math.isfinite(float(raw[u][0])) and math.isfinite(float(raw[u][1]))) for u in G.nodes()):
        raw, eff, note = nx.spring_layout(G, seed=42), "spring", f"{layout} non-finite; fallback to spring"
    xs, ys = [float(raw[u][0]) for u in G.nodes()], [float(raw[u][1]) for u in G.nodes()]
    x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
    dx, dy = (x1 - x0) or 1.0, (y1 - y0) or 1.0
    pos = {u: (round(0.07 + 0.86 * (float(raw[u][0]) - x0) / dx, 4),
               round(0.09 + 0.82 * (float(raw[u][1]) - y0) / dy, 4)) for u in G.nodes()}
    for n in nodes or ():
        if n.get("pinned") and "x" in n and "y" in n and n["id"] in pos:
            pos[n["id"]] = _clamp_pin(n)
    return pos, eff, note


def compute_analytics(G):
    """Pure NetworkX + NumPy graph analytics -> (per_node_metrics, summary_dict)."""
    n, m = G.number_of_nodes(), G.number_of_edges()
    if not n:
        return {}, {"nodes": 0, "edges": 0, "directed": G.is_directed(), "density": 0.0, "components": 0,
                    "is_dag": G.is_directed(), "avg_clustering": 0.0, "communities": 0, "bridges": 0, "top_hubs": []}
    U, pr = G.to_undirected(), pagerank_numpy(G)
    btw = nx.betweenness_centrality(G) if n <= 250 else {u: 0.0 for u in G.nodes()}
    clo = nx.closeness_centrality(G) if n <= 250 else {u: 0.0 for u in G.nodes()}
    clu = nx.clustering(U)
    try:
        comms = list(nx.community.louvain_communities(U, seed=42)) if m else [{u} for u in G.nodes()]
    except Exception:  # noqa: BLE001
        comms = list(nx.connected_components(U))
    comms = sorted(comms, key=lambda c: (-len(c), min(c)))
    cmap = {u: i for i, c in enumerate(comms) for u in c}
    metrics = {}
    for u in G.nodes():
        eds = list(G.in_edges(u, data=True)) + list(G.out_edges(u, data=True)) if G.is_directed() else G.edges(u, data=True)
        metrics[u] = {
            "degree": int(G.degree(u)), "weighted_degree": round(sum(float(d.get("weight", 1.0)) for _, _, d in eds), 3),
            "in_degree": int(G.in_degree(u)) if G.is_directed() else int(G.degree(u)),
            "out_degree": int(G.out_degree(u)) if G.is_directed() else int(G.degree(u)),
            "pagerank": pr.get(u, 0.0), "betweenness": round(float(btw.get(u, 0.0)), 4),
            "closeness": round(float(clo.get(u, 0.0)), 4), "clustering": round(float(clu.get(u, 0.0)), 4),
            "community": cmap.get(u, 0),
        }
    hubs = [{"id": u, "label": G.nodes[u].get("label", u), "pagerank": pr.get(u, 0.0), "degree": int(G.degree(u))}
            for u in sorted(G.nodes(), key=lambda x: (-pr.get(x, 0.0), -G.degree(x), x))[:5]]
    summary = {
        "nodes": n, "edges": m, "directed": G.is_directed(), "density": round(float(nx.density(G)), 4),
        "components": nx.number_weakly_connected_components(G) if G.is_directed() else nx.number_connected_components(U),
        "is_dag": bool(nx.is_directed_acyclic_graph(G)) if G.is_directed() else False,
        "avg_clustering": round(float(sum(clu.values()) / n), 4),
        "communities": len(comms), "bridges": sum(1 for _ in nx.bridges(U)) if n <= 250 else 0, "top_hubs": hubs,
    }
    return metrics, summary


def _seriate(M, sort):
    sim = M @ M.T
    if sort == "spectral" and M.shape[0] >= 3:
        w = np.maximum(sim, 0.0); np.fill_diagonal(w, 0.0)
        if float(w.sum()) > 1e-12:
            vals, vecs = np.linalg.eigh(np.diag(w.sum(axis=1)) - w)
            if float(vals[1]) > 1e-9:
                return list(np.argsort(vecs[:, 1]))
        return sorted(range(M.shape[0]), key=lambda i: -float(M[i].sum()))
    G = nx.Graph()
    G.add_nodes_from(range(M.shape[0]))
    for i in range(M.shape[0]):
        for j in range(i + 1, M.shape[0]):
            if sim[i, j] > 0:
                G.add_edge(i, j, weight=float(sim[i, j]))
    comms = list(nx.community.louvain_communities(G, seed=42)) if G.number_of_edges() else [{i} for i in range(M.shape[0])]
    return [i for c in sorted(comms, key=lambda s: (-len(s), min(s))) for i in sorted(c, key=lambda k: -float(M[k].sum()))]


def _compute_matrix(spec):
    rows, cols, cells = spec["rows"], spec["cols"], spec["cells"]
    rmap, cmap = {r["id"]: i for i, r in enumerate(rows)}, {c["id"]: i for i, c in enumerate(cols)}
    mat, vals = np.zeros((len(rows), len(cols)), dtype=np.float64), []
    for c in cells:
        if c.get("value") is None:
            continue
        mat[rmap[c["row"]], cmap[c["col"]]] = float(c["value"]); vals.append(float(c["value"]))
    sort = spec.get("sort", "none")
    r_ord, c_ord = list(range(len(rows))), list(range(len(cols)))
    if sort == "sum":
        r_ord = sorted(r_ord, key=lambda i: (-float(mat[i].sum()), rows[i]["label"].lower()))
        c_ord = sorted(c_ord, key=lambda j: (-float(mat[:, j].sum()), cols[j]["label"].lower()))
    elif sort in ("spectral", "cluster"):
        if len(rows) > 1:
            r_ord = _seriate(mat, sort)
        if len(cols) > 1:
            c_ord = _seriate(mat.T, sort)
    lo, hi = (min(vals), max(vals)) if vals else (0.0, 1.0)
    return {**spec, "rows": [rows[i] for i in r_ord], "cols": [cols[j] for j in c_ord], "value_range": [round(lo, 4), round(hi, 4)]}


def _compute_hierarchy(spec):
    nodes = [dict(n) for n in spec["nodes"]]
    by_id, kids, roots = {n["id"]: n for n in nodes}, defaultdict(list), []
    for n in nodes:
        (kids[n["parent"]] if n["parent"] else roots).append(n["id"])
    order, depth, sub_val, sub_cnt, leaf_n = {}, {}, {}, {}, [0]

    def dfs(u, d):
        depth[u] = d
        if not (ch := kids.get(u, [])):
            order[u], sub_val[u], sub_cnt[u] = leaf_n[0], float(by_id[u].get("value") or 1.0), 1
            leaf_n[0] += 1
            return order[u]
        ys = [dfs(v, d + 1) for v in ch]
        order[u], sub_val[u], sub_cnt[u] = sum(ys) / len(ys), sum(sub_val[v] for v in ch), sum(sub_cnt[v] for v in ch) + 1
        return order[u]

    for r in roots:
        dfs(r, 0)
    maxd, n_leaves, ori = max(depth.values(), default=0) or 1, max(leaf_n[0], 1), spec["orientation"]
    for n in nodes:
        d, y = depth[n["id"]], order[n["id"]]
        u_d, u_y = d / maxd, (0.5 if n_leaves == 1 else y / (n_leaves - 1))
        if ori == "vertical":
            n["x"], n["y"] = round(0.08 + 0.84 * u_y, 4), round(0.10 + 0.80 * u_d, 4)
        elif ori == "radial":
            ang, rad = 2 * math.pi * (y / n_leaves) - math.pi / 2, 0.42 * u_d
            n["x"], n["y"] = round(0.5 + rad * math.cos(ang), 4), round(0.5 + rad * math.sin(ang), 4)
        else:
            n["x"], n["y"] = round(0.10 + 0.80 * u_d, 4), round(0.08 + 0.84 * u_y, 4)
        n["depth"], n["subtree_count"], n["subtree_value"] = d, sub_cnt[n["id"]], round(sub_val[n["id"]], 3)
    return {**spec, "nodes": nodes, "edges": [{"source": n["parent"], "target": n["id"]} for n in nodes if n["parent"]]}


def _compute_flow(spec):
    nodes, links = [dict(n) for n in spec["nodes"]], [dict(l) for l in spec["links"]]
    in_s, out_s, G = defaultdict(float), defaultdict(float), to_networkx(spec)
    for l in links:
        out_s[l["source"]] += l["value"]; in_s[l["target"]] += l["value"]
    by_id, stage = {n["id"]: n for n in nodes}, {}
    seq = list(nx.topological_sort(G)) if nx.is_directed_acyclic_graph(G) else [n["id"] for n in nodes]
    for u in seq:
        if by_id[u]["stage"] is not None:
            stage[u] = by_id[u]["stage"]
        else:
            preds = [stage[p] for p in G.predecessors(u) if p in stage]
            stage[u] = (max(preds) + 1) if preds else 0
    cols = defaultdict(list)
    for n in nodes:
        n["stage"], n["total"] = stage[n["id"]], round(max(in_s[n["id"]], out_s[n["id"]], 0.001), 3)
        cols[n["stage"]].append(n)
    st_keys = sorted(cols)
    ns = max(len(st_keys), 1)
    for si, sk in enumerate(st_keys):
        grp = cols[sk]
        gap = min(0.025, 0.35 / max(len(grp) - 1, 1)) if len(grp) > 1 else 0.0
        tot, avail = sum(n["total"] for n in grp) or 1.0, max(0.2, 0.84 - gap * max(len(grp) - 1, 0))
        cur, x = 0.08, 0.5 if ns == 1 else 0.08 + 0.84 * si / (ns - 1)
        for n in grp:
            h = avail * (n["total"] / tot)
            n["x"], n["y0"], n["y1"] = round(x, 4), round(cur, 4), round(cur + h, 4)
            cur += h + gap
    so, to = {n["id"]: n["y0"] for n in nodes}, {n["id"]: n["y0"] for n in nodes}
    for l in links:
        sn, tn = by_id[l["source"]], by_id[l["target"]]
        sh = (sn["y1"] - sn["y0"]) * (l["value"] / max(out_s[sn["id"]], sn["total"]))
        th = (tn["y1"] - tn["y0"]) * (l["value"] / max(in_s[tn["id"]], tn["total"]))
        l["sy0"], l["sy1"], l["ty0"], l["ty1"] = round(so[sn["id"]], 4), round(so[sn["id"]] + sh, 4), round(to[tn["id"]], 4), round(to[tn["id"]] + th, 4)
        so[sn["id"]] += sh; to[tn["id"]] += th
    return {**spec, "nodes": nodes, "links": links, "stages": len(st_keys)}


def compute_viz(spec, layout_override=None, direction_override=None):
    """Normalize and compute coordinates/analytics for any visualization spec."""
    norm = normalize_spec(spec)
    kind = norm["kind"]
    if kind == "dashboard":
        return {
            **norm,
            "panels": [
                {**compute_viz(p, layout_override=layout_override, direction_override=direction_override), "id": p["id"], "span": p["span"]}
                for p in norm["panels"]
            ],
        }
    if kind in ("chart", "matrix", "hierarchy", "flow"):
        return {"chart": lambda s: s, "matrix": _compute_matrix, "hierarchy": _compute_hierarchy, "flow": _compute_flow}[kind](norm)
    G = to_networkx(norm)
    metrics, summary = compute_analytics(G)
    summary["edges"] = len(norm["edges"])
    want_layout = (layout_override or norm["layout"]).strip().lower()
    if want_layout not in LAYOUTS:
        raise ValueError(f"unknown layout {want_layout!r}")
    want_dir = (direction_override or norm.get("direction") or "LR").strip().upper()
    if want_dir not in DIRECTIONS:
        raise ValueError(f"unknown direction {want_dir!r}")
    pos, eff_layout, note = compute_layout(G, want_layout, nodes=norm["nodes"],
                                           pr={u: m["pagerank"] for u, m in metrics.items()}, direction=want_dir)
    groups = list(dict.fromkeys(n["group"] for n in norm["nodes"] if n["group"]))
    g_colors = {g: PALETTE[i % len(PALETTE)] for i, g in enumerate(groups)}
    nodes = [{**n, "x": pos[n["id"]][0], "y": pos[n["id"]][1], "metrics": metrics[n["id"]],
              "color": n["color"] or g_colors.get(n["group"], PALETTE[metrics[n["id"]]["community"] % len(PALETTE)])}
             for n in norm["nodes"]]
    return {**norm, "layout": want_layout, "direction": want_dir, "effective_layout": eff_layout,
            "layout_note": note, "nodes": nodes, "analytics": summary, "group_colors": g_colors}


def analyze_graph(spec, ops=None):
    """Run NetworkX analytics, layout recomputation, shortest path, or ego subgraph on a graph spec."""
    ops = ops or {}
    norm = normalize_spec(spec)
    if norm["kind"] != "graph":
        raise ValueError("analyze requires a 'graph' visualization spec")
    G, query = to_networkx(norm), {}
    if ego := ops.get("ego"):
        nid = str(ego.get("node") or "") if isinstance(ego, dict) else str(ego)
        raw_r = 1 if (not isinstance(ego, dict) or ego.get("radius") is None) else ego["radius"]
        if isinstance(raw_r, bool) or not isinstance(raw_r, int):
            raise ValueError("ego.radius must be an integer")
        rad = max(1, min(raw_r, 4))
        if nid not in G:
            raise LookupError(f"node {nid!r} not in graph")
        keep = set(nx.ego_graph(G.to_undirected(), nid, radius=rad).nodes())
        norm["nodes"] = [n for n in norm["nodes"] if n["id"] in keep]
        norm["edges"] = [e for e in norm["edges"] if e["source"] in keep and e["target"] in keep]
        query["ego"], G = {"node": nid, "radius": rad, "nodes": sorted(keep)}, to_networkx(norm)
    if sp := ops.get("shortest_path"):
        if not isinstance(sp, (list, tuple)) or len(sp) != 2:
            raise ValueError("shortest_path needs [source, target]")
        s, t = str(sp[0]), str(sp[1])
        if s not in G or t not in G:
            raise LookupError(f"shortest_path nodes must exist ({s!r}, {t!r})")
        try:
            path = nx.shortest_path(G, s, t)
            query["shortest_path"] = {"source": s, "target": t, "directed": G.is_directed(), "path": path, "length": len(path) - 1}
        except nx.NetworkXNoPath:
            try:
                path = nx.shortest_path(G.to_undirected(), s, t)
                query["shortest_path"] = {"source": s, "target": t, "directed": False, "path": path, "length": len(path) - 1}
            except nx.NetworkXNoPath:
                query["shortest_path"] = {"source": s, "target": t, "path": [], "length": None}
    return {**compute_viz(norm, layout_override=ops.get("layout"), direction_override=ops.get("direction")), "query": query}

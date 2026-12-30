"""Isolated PDF subprocess extraction, figure/table detection, and lazy /PageLabels backfill."""
from __future__ import annotations

import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

from .. import cleanup, grounding
from ..db import JSON_EACH_SQL, json_id_array
from .sources import normalize_pdf_page_labels
from .workspace import Workspace, dump_json, safe_child, slugify

MAX_PDF_BYTES = 200 * 1024 * 1024
MAX_PAGES = 2000
MAX_PIXELS = 50_000_000
TEXT_CAP = 20_000_000
INBOX_PAGE1_CAP = 8000
PDF_PAGE1_TIMEOUT_SEC = 30.0
PDF_FULL_TIMEOUT_SEC = 120.0
PDF_WORKER_MEM_BYTES = 1536 * 1024 * 1024
_PDF_SEM = threading.Semaphore(4)
_CAPTION_RE = re.compile(
    r"(?i:^((?:Extended\s+Data\s+)?(?:Figure|Fig\.|Table|Tab\.))\s+([A-Z]{0,2}\d+))(?:\s*(?:[.:|–—-]\s*\S|$)|\s+[A-Z]).*"
)
_HTML_COMMENT_OPEN_RE = re.compile(r"<!--(?:\s*litkit:(fig-image[0-9a-f]{16})\s*-->)?")
_MAX_UNCAP_PAGE = 5
_MAX_UNCAP_DOC = 40


class PdfUnreadableError(ValueError):
    """Raised when a PDF is damaged, encrypted, empty, times out, or exceeds memory/size limits."""


def _ingest_attr(name: str, default: Any) -> Any:
    """Resolve live module attributes on `litkit.services.ingest` so test monkeypatches apply cleanly."""
    mod = sys.modules.get("litkit.services.ingest")
    return getattr(mod, name, default) if mod is not None else default


def _check_pdf_header(pdf_path: Path) -> None:
    max_bytes = int(_ingest_attr("MAX_PDF_BYTES", MAX_PDF_BYTES))
    if pdf_path.stat().st_size > max_bytes:
        raise ValueError(f"PDF exceeds {max_bytes} byte limit")
    with pdf_path.open("rb") as fh:
        if fh.read(5) != b"%PDF-":
            raise ValueError("file does not start with %PDF- magic header")


def _extract_docling_figures(page_chunks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Collect figure/table records from Docling page chunk `regions` dicts."""
    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for page_no, ch in enumerate(page_chunks, 1):
        regions = ch.get("regions") or {}
        if not isinstance(regions, dict) or not regions:
            continue
        paras = [p.strip() for p in re.split(r"\n\s*\n", ch.get("text") or "") if p.strip()]
        norm_to_para: dict[str, str] = {}
        for p in paras:
            inner_lines = [
                ln for ln in p.splitlines()
                if not (cleanup.FLOAT_START_RE.match(ln.strip()) or cleanup.FLOAT_END_RE.match(ln.strip()))
            ]
            inner = "\n".join(inner_lines).strip()
            if inner:
                norm_to_para.setdefault(grounding.norm(inner), inner)
                for ln in inner_lines:
                    lns = ln.strip()
                    if lns:
                        norm_to_para.setdefault(grounding.norm(lns), lns)

        grouped: dict[int, tuple[dict[str, Any], list[str]]] = {}
        for k, reg in regions.items():
            if not isinstance(reg, dict):
                continue
            rid = id(reg)
            if rid not in grouped:
                grouped[rid] = (reg, [str(k)])
            else:
                grouped[rid][1].append(str(k))

        for reg_idx, (reg, keys) in enumerate(grouped.values(), 1):
            id_key = next((k[3:] for k in keys if k.startswith("id:")), "")
            other_keys = [k for k in keys if not k.startswith("id:")]
            raw_kind = str(reg.get("kind") or "").lower()
            if raw_kind in ("figure", "table"):
                kind = raw_kind
            elif reg.get("table_md") or id_key.startswith("tab"):
                kind = "table"
            else:
                kind = "figure"

            caption = str(reg.get("caption") or "").strip()
            if not caption:
                for ok in other_keys:
                    if ok in norm_to_para:
                        caption = norm_to_para[ok]
                        break
            label = str(reg.get("label") or "").strip()
            if not label and caption:
                m = _CAPTION_RE.match(caption)
                if m:
                    label = f"{'Table' if kind == 'table' else 'Figure'} {m.group(2)}"
            if not label and id_key:
                parts = id_key.split("-", 1)
                suffix = parts[1].upper() if len(parts) > 1 else str(reg_idx)
                label = f"{'Table' if kind == 'table' else 'Figure'} {suffix}"
            if not label:
                label = f"{'Table' if kind == 'table' else 'Figure'} {reg_idx}"

            fig_id = id_key or (other_keys[0] if other_keys and other_keys[0].startswith(("fig-", "tab-")) else "")
            if not fig_id:
                prefix = "tab" if kind == "table" else "fig"
                fig_id = f"{prefix}-{slugify(label, 24)}-{page_no}"
            if fig_id in seen_ids:
                fig_id = f"{fig_id}-p{page_no}-{reg_idx}"
            seen_ids.add(fig_id)
            out.append({
                "fig_id": fig_id,
                "kind": kind,
                "label": label,
                "page": int(reg.get("page") or page_no),
                "caption": caption[:1000],
                "bbox": reg.get("bbox"),
                "table_md": reg.get("table_md"),
            })
    return out


def _detect_caption_figures(blocks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Detect figure/table captions from page blocks when Docling did not emit regions."""
    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for blk in blocks:
        page = blk.get("page")
        text = (blk.get("text") or "").strip()
        if not text:
            continue
        lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
        if not lines:
            continue
        m0 = _CAPTION_RE.match(lines[0])
        if m0:
            candidates = [(m0, " ".join(lines))]
        else:
            candidates = [(m, ln) for ln in lines if (m := _CAPTION_RE.match(ln))]
        for m, cap_text in candidates:
            head, num = m.group(1).lower(), m.group(2)
            kind = "table" if head.startswith("tab") else "figure"
            prefix = "tab" if kind == "table" else "fig"
            fig_id = f"{prefix}-{num}"
            if fig_id in seen_ids:
                continue
            seen_ids.add(fig_id)
            out.append({
                "fig_id": fig_id,
                "kind": kind,
                "label": f"{'Table' if kind == 'table' else 'Figure'} {num}",
                "page": page,
                "caption": cap_text[:1000],
                "bbox": None,
                "table_md": None,
            })
    return out


_PDF_WORKER_CODE = """
import json, os, re, sys

req = json.loads(sys.stdin.read())
mem = int(req.get("mem_bytes") or 0)
if mem > 0:
    try:
        import resource
        _, hard = resource.getrlimit(resource.RLIMIT_AS)
        if hard != resource.RLIM_INFINITY and mem > hard:
            mem = hard
        resource.setrlimit(resource.RLIMIT_AS, (mem, mem))
    except Exception:
        pass

pdf_path = req["pdf_path"]
pdf_name = req.get("pdf_name") or os.path.basename(pdf_path)
mode = req.get("mode", "full")
max_pages = int(req.get("max_pages", 2000))
max_pixels = int(req.get("max_pixels", 50000000))
text_cap = int(req.get("text_cap", 20000000))
page1_cap = int(req.get("page1_cap", 8000))

def fail(code, message):
    sys.stdout.write(json.dumps({"ok": False, "code": code, "error": message}, ensure_ascii=False))
    sys.exit(0)

try:
    import pypdfium2 as pdfium
    import pypdfium2.raw as pdfium_c
except MemoryError:
    fail("memory", "This PDF used too much memory to read")

try:
    doc = pdfium.PdfDocument(pdf_path)
except MemoryError:
    fail("memory", "This PDF used too much memory to read")
except Exception as exc:
    low = str(exc).lower()
    if getattr(exc, "err_code", None) == pdfium_c.FPDF_ERR_PASSWORD or "encrypted" in low or "password" in low:
        fail("encrypted", f"{pdf_name} is password-protected")
    try:
        from pypdf import PdfReader
        reader = PdfReader(pdf_path)
        if reader.is_encrypted:
            fail("encrypted", f"{pdf_name} is password-protected")
        if len(reader.pages) == 0:
            fail("empty", "the PDF has no readable pages; it may be an incomplete download")
    except MemoryError:
        fail("memory", "This PDF used too much memory to read")
    except Exception:
        pass
    fail("damaged", f"{pdf_name} is damaged and cannot be opened")

_W_LIST_RE = re.compile(r"^(?:[-*+\\u2022\\u25aa\\u25e6\\u2023]\\s+|(?:\\d{1,3}[.)]|\\(\\d{1,3}\\)|\\[\\d{1,3}\\])\\s+)")
_W_CAP_RE = re.compile(r"(?i:^(?:Extended\\s+Data\\s+)?(?:Figure|Fig\\.|Table|Tab\\.)\\s+[A-Z]{0,2}\\d+)(?:\\s*(?:[.:|\\u2013\\u2014-]\\s*\\S|$)|\\s+[A-Z])")
_W_SENT_END_RE = re.compile(r'''[.!?:]["\\u201d\\u2019)\\]]*$''')

def _page_text(pg):
    tp = pg.get_textpage()
    try:
        raw = tp.get_text_range().replace("\\r\\n", "\\n").replace("\\r", "\\n")
        return raw.replace("\\ufffe\\n", "-\\n").replace("\\ufffe", "-\\n")
    finally:
        tp.close()

def _page_box(pg):
    for getter in (pg.get_cropbox, pg.get_mediabox):
        try:
            box = getter()
            if box and len(box) == 4 and box[2] > box[0] and box[3] > box[1]:
                return (float(box[0]), float(box[1]), float(box[2]), float(box[3]))
        except Exception:
            continue
    w, h = pg.get_size()
    return (0.0, 0.0, float(w) or 1.0, float(h) or 1.0)

def _pdf_rect_to_norm(rect, box, rot):
    cx0, cy0, cx1, cy1 = box
    cw = max(float(cx1 - cx0), 1e-6)
    ch = max(float(cy1 - cy0), 1e-6)
    r = int(rot or 0) % 360
    def _pt(px, py):
        u = (float(px) - cx0) / cw
        v = (float(py) - cy0) / ch
        if r == 90:
            return v, u
        if r == 180:
            return 1.0 - u, v
        if r == 270:
            return 1.0 - v, 1.0 - u
        return u, 1.0 - v
    ax, ay = _pt(rect[0], rect[1])
    bx, by = _pt(rect[2], rect[3])
    return (min(ax, bx), min(ay, by), max(ax, bx), max(ay, by))

def _utf16_offsets(text):
    offs = [0] * (len(text) + 1)
    pos = 0
    for i, ch in enumerate(text):
        pos += 2 if ord(ch) > 0xFFFF else 1
        offs[i + 1] = pos
    return offs

def _page_word_boxes(pg, disp_w, disp_h, box, rot):
    tp = pg.get_textpage()
    try:
        n_chars = tp.count_chars()
        if n_chars <= 0:
            return []
        txt = tp.get_text_range(0, n_chars)
        if not txt:
            return []
        u16 = _utf16_offsets(txt) if len(txt) != n_chars else None
        out = []
        for m in re.finditer(r"[^\\s\\ufffe]+", txt):
            tok = m.group()
            end_i = m.end()
            if end_i < len(txt) and txt[end_i] == "\\ufffe":
                tok = tok + "-"
                end_i += 1
            s = u16[m.start()] if u16 is not None else m.start()
            e = u16[end_i] if u16 is not None else end_i
            cnt = e - s
            if cnt <= 0:
                continue
            nrects = tp.count_rects(s, cnt)
            if nrects <= 0:
                continue
            r0 = tp.get_rect(0)
            if nrects > 1:
                rects = [r0, *(tp.get_rect(j) for j in range(1, nrects))]
                x0 = min(r[0] for r in rects)
                y0 = min(r[1] for r in rects)
                x1 = max(r[2] for r in rects)
                y1 = max(r[3] for r in rects)
                h0 = max(r0[3] - r0[1], 1.0)
                pdf_r = (x0, y0, x1, y1) if (y1 - y0) <= h0 * 2.2 else r0
            else:
                pdf_r = r0
            nx0, ny0, nx1, ny1 = _pdf_rect_to_norm(pdf_r, box, rot)
            if nx1 <= nx0 or ny1 <= ny0:
                continue
            out.append((nx0 * disp_w, ny0 * disp_h, nx1 * disp_w, ny1 * disp_h, tok))
        return out
    finally:
        tp.close()

def _page_image_boxes(pg, disp_w, disp_h, box, rot, remaining_doc):
    if remaining_doc <= 0:
        return []
    out = []
    seen = []
    cap = min(5, remaining_doc)
    try:
        for obj in pg.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_IMAGE]):
            if len(out) >= cap:
                break
            try:
                b = obj.get_bounds()
                if not b or len(b) != 4:
                    continue
                nx0, ny0, nx1, ny1 = _pdf_rect_to_norm(b, box, rot)
                nx0 = max(0.0, min(1.0, nx0))
                ny0 = max(0.0, min(1.0, ny0))
                nx1 = max(0.0, min(1.0, nx1))
                ny1 = max(0.0, min(1.0, ny1))
                x0, y0, x1, y1 = nx0 * disp_w, ny0 * disp_h, nx1 * disp_w, ny1 * disp_h
                if (x1 - x0) <= 40.0 or (y1 - y0) <= 40.0:
                    continue
                if any(abs(x0 - sx0) < 4.0 and abs(y0 - sy0) < 4.0 and abs(x1 - sx1) < 4.0 and abs(y1 - sy1) < 4.0 for sx0, sy0, sx1, sy1 in seen):
                    continue
                seen.append((x0, y0, x1, y1))
                out.append({"bbox": [round(x0, 2), round(y0, 2), round(x1, 2), round(y1, 2)]})
            except Exception:
                continue
    except Exception:
        return []
    out.sort(key=lambda item: (item["bbox"][1], item["bbox"][0]))
    return out

def _group_segments(pt_words):
    if not pt_words:
        return []
    ordered = sorted(pt_words, key=lambda w: ((w[1] + w[3]) * 0.5, w[0]))
    rows = []
    for w in ordered:
        y_mid = (w[1] + w[3]) * 0.5
        wh = max(w[3] - w[1], 1.0)
        if not rows:
            rows.append([y_mid, wh, [w]])
        else:
            ry, rh, rwords = rows[-1]
            if abs(y_mid - ry) <= 0.45 * max(rh, wh):
                rwords.append(w)
                rows[-1][0] = (ry * (len(rwords) - 1) + y_mid) / len(rwords)
                rows[-1][1] = max(rh, wh)
            else:
                rows.append([y_mid, wh, [w]])
    segs = []
    for _ry, rh, rwords in rows:
        rwords.sort(key=lambda w: w[0])
        gap_thr = max(14.0, 1.8 * rh)
        cur = [rwords[0]]
        for w in rwords[1:]:
            if w[0] - cur[-1][2] > gap_thr:
                segs.append((
                    min(x[0] for x in cur), min(x[1] for x in cur),
                    max(x[2] for x in cur), max(x[3] for x in cur),
                    " ".join(x[4] for x in cur), len(cur),
                ))
                cur = [w]
            else:
                cur.append(w)
        segs.append((
            min(x[0] for x in cur), min(x[1] for x in cur),
            max(x[2] for x in cur), max(x[3] for x in cur),
            " ".join(x[4] for x in cur), len(cur),
        ))
    return segs

def _merge_band_lines(segs):
    if not segs:
        return []
    ordered = sorted(segs, key=lambda s: ((s[1] + s[3]) * 0.5, s[0]))
    rows = []
    for s in ordered:
        y_mid = (s[1] + s[3]) * 0.5
        sh = max(s[3] - s[1], 1.0)
        if not rows:
            rows.append([y_mid, sh, [s]])
        else:
            ry, rh, rsegs = rows[-1]
            if abs(y_mid - ry) <= 0.45 * max(rh, sh):
                rsegs.append(s)
                rows[-1][0] = (ry * (len(rsegs) - 1) + y_mid) / len(rsegs)
                rows[-1][1] = max(rh, sh)
            else:
                rows.append([y_mid, sh, [s]])
    lines = []
    for _ry, _rh, rsegs in rows:
        rsegs.sort(key=lambda s: s[0])
        lines.append((
            min(x[0] for x in rsegs), min(x[1] for x in rsegs),
            max(x[2] for x in rsegs), max(x[3] for x in rsegs),
            " ".join(x[4] for x in rsegs),
        ))
    return lines

def _detect_two_column(segs, disp_w):
    if len(segs) < 8 or disp_w <= 0:
        return None
    best = None
    for step in range(17):
        gx = 0.42 + step * 0.01
        left = []
        right = []
        cross = 0
        for s in segs:
            nx0, nx1 = s[0] / disp_w, s[2] / disp_w
            is_l = nx1 <= gx + 0.005
            is_r = nx0 >= gx - 0.005
            if is_l and not is_r:
                left.append(s)
            elif is_r and not is_l:
                right.append(s)
            else:
                cross += 1
        if len(left) >= 4 and len(right) >= 4 and cross <= 0.15 * len(segs):
            if sum(1 for s in left if s[5] >= 2) >= 3 and sum(1 for s in right if s[5] >= 2) >= 3:
                cand = (cross, abs(gx - 0.50), gx)
                if best is None or cand < best:
                    best = cand
    return best[2] if best is not None else None

def _format_band(lines, disp_w, two_col, captions_out=None):
    if not lines:
        return ""
    lines = sorted(lines, key=lambda ln: ((ln[1] + ln[3]) * 0.5, ln[0]))
    x0s = sorted(ln[0] for ln in lines)
    x1s = sorted(ln[2] for ln in lines)
    col_left = x0s[len(x0s) // 10]
    col_right = x1s[min(len(x1s) - 1, int(len(x1s) * 0.9))]
    col_width = max(col_right - col_left, (0.35 if two_col else 0.60) * disp_w)
    heights = sorted(max(ln[3] - ln[1], 1.0) for ln in lines)
    h_med = heights[len(heights) // 2]
    dys = [
        max(0.0, lines[i][1] - lines[i - 1][3])
        for i in range(1, len(lines))
        if lines[i][1] - lines[i - 1][3] >= -0.3 * h_med
    ]
    normal_dys = sorted(d for d in dys if d <= 2.5 * h_med)
    if normal_dys:
        dy_med = normal_dys[int(len(normal_dys) * 0.4)]
    elif dys:
        dy_med = sorted(dys)[len(dys) // 2]
    else:
        dy_med = 0.35 * h_med
    outdent_count = sum(
        1 for i in range(1, len(lines))
        if (lines[i - 1][0] - col_left > 0.6 * h_med) and (lines[i][0] - col_left <= 0.35 * h_med)
    )
    hanging_band = outdent_count >= 2
    paras = [[lines[0][4]]]
    para_ys = [[lines[0][1], lines[0][3]]]
    for i in range(1, len(lines)):
        px0, py0, px1, py1, ptext = lines[i - 1]
        x0, y0, x1, y1, text = lines[i]
        dy = y0 - py1
        cur_h = max(y1 - y0, 1.0)
        prev_h = max(py1 - py0, 1.0)
        cur_w = max(x1 - x0, 0.0)
        prev_w = max(px1 - px0, 0.0)
        cur_is_list = bool(_W_LIST_RE.match(text))
        prev_is_list = bool(_W_LIST_RE.match(ptext))
        cur_is_cap = bool(_W_CAP_RE.match(text))
        prev_sent_end = bool(_W_SENT_END_RE.search(ptext.rstrip()))
        cur_indented = (x0 - col_left) > 0.6 * h_med
        prev_indented = (px0 - col_left) > 0.6 * h_med
        cur_at_margin = (x0 - col_left) <= 0.35 * h_med
        gap_break = dy > max(1.45 * dy_med, h_med * 0.65)
        font_break = (cur_h >= 1.2 * h_med and cur_w < 0.85 * col_width) or (prev_h >= 1.2 * h_med and prev_w < 0.85 * col_width)
        outdent_break = prev_indented and cur_at_margin
        if hanging_band:
            indent_break = cur_at_margin and (prev_sent_end or prev_indented)
            short_end_break = prev_w < 0.78 * col_width and prev_sent_end and not cur_indented
        else:
            indent_break = (x0 - col_left > 0.8 * h_med) and (prev_sent_end or prev_w < 0.85 * col_width) and not prev_is_list
            short_end_break = prev_w < 0.78 * col_width and prev_sent_end
        struct_break = cur_is_cap or (cur_is_list and not prev_is_list)
        if gap_break or font_break or outdent_break or indent_break or short_end_break or struct_break:
            paras.append([text])
            para_ys.append([y0, y1])
        else:
            paras[-1].append(text)
            para_ys[-1][0] = min(para_ys[-1][0], y0)
            para_ys[-1][1] = max(para_ys[-1][1], y1)
    if captions_out is not None:
        for p_lines, (py0, py1) in zip(paras, para_ys):
            if _W_CAP_RE.match(p_lines[0]):
                captions_out.append({"text": " ".join(p_lines), "y0": round(py0, 2), "y1": round(py1, 2)})
    return "\\n\\n".join("\\n".join(p) for p in paras)

def _structure_page(pg, raw_txt, disp_w, disp_h, box, rot):
    try:
        pt_words = _page_word_boxes(pg, disp_w, disp_h, box, rot)
    except Exception:
        return raw_txt.strip(), []
    if not pt_words:
        return raw_txt.strip(), []
    segs = _group_segments(pt_words)
    if not segs:
        return raw_txt.strip(), []
    gx = _detect_two_column(segs, disp_w)
    if gx is None:
        caps = []
        return _format_band(_merge_band_lines(segs), disp_w, False, caps), caps
    left_segs, right_segs, cross_segs = [], [], []
    for s in segs:
        nx0, nx1 = s[0] / disp_w, s[2] / disp_w
        is_l = nx1 <= gx + 0.005
        is_r = nx0 >= gx - 0.005
        if is_l and not is_r:
            left_segs.append(s)
        elif is_r and not is_l:
            right_segs.append(s)
        else:
            cross_segs.append(s)
    col_segs = left_segs + right_segs
    cross_segs.sort(key=lambda s: (s[1] + s[3]) * 0.5)
    # Partition into alternating full-width bands and two-column slices
    cross_bands = []
    for cs in cross_segs:
        cy = (cs[1] + cs[3]) * 0.5
        ch = max(cs[3] - cs[1], 1.0)
        if not cross_bands:
            cross_bands.append([cy, cy, ch, [cs]])
        else:
            prev_hi = cross_bands[-1][1]
            prev_h = cross_bands[-1][2]
            has_col_between = any(
                prev_hi + 0.45 * max(prev_h, max(s[3] - s[1], 1.0))
                < (s[1] + s[3]) * 0.5
                < cy - 0.45 * max(ch, max(s[3] - s[1], 1.0))
                for s in col_segs
            )
            if has_col_between:
                cross_bands.append([cy, cy, ch, [cs]])
            else:
                cross_bands[-1][1] = cy
                cross_bands[-1][2] = max(prev_h, ch)
                cross_bands[-1][3].append(cs)
    # Fold any left/right segments vertically aligned with a cross-band into that band
    assigned_l = set()
    assigned_r = set()
    for seg_list, assigned in ((left_segs, assigned_l), (right_segs, assigned_r)):
        for idx, s in enumerate(seg_list):
            sy = (s[1] + s[3]) * 0.5
            sh = max(s[3] - s[1], 1.0)
            best_bi = None
            best_dist = None
            for bi, (b_lo, b_hi, b_h, _b_segs) in enumerate(cross_bands):
                tol = 0.45 * max(b_h, sh)
                if b_lo - tol <= sy <= b_hi + tol:
                    dist = 0.0 if b_lo <= sy <= b_hi else min(abs(sy - b_lo), abs(sy - b_hi))
                    if best_dist is None or dist < best_dist:
                        best_dist = dist
                        best_bi = bi
            if best_bi is not None:
                cross_bands[best_bi][3].append(s)
                assigned.add(idx)
    out_bands = []
    caps = []
    for b_lo, _b_hi, _b_h, b_segs in cross_bands:
        l_slice = []
        for idx, s in enumerate(left_segs):
            if idx not in assigned_l and (s[1] + s[3]) * 0.5 <= b_lo:
                l_slice.append(s)
                assigned_l.add(idx)
        r_slice = []
        for idx, s in enumerate(right_segs):
            if idx not in assigned_r and (s[1] + s[3]) * 0.5 <= b_lo:
                r_slice.append(s)
                assigned_r.add(idx)
        if l_slice:
            out_bands.append(_format_band(_merge_band_lines(l_slice), disp_w, True, caps))
        if r_slice:
            out_bands.append(_format_band(_merge_band_lines(r_slice), disp_w, True, caps))
        out_bands.append(_format_band(_merge_band_lines(b_segs), disp_w, False, caps))
    l_tail = [s for idx, s in enumerate(left_segs) if idx not in assigned_l]
    r_tail = [s for idx, s in enumerate(right_segs) if idx not in assigned_r]
    if l_tail:
        out_bands.append(_format_band(_merge_band_lines(l_tail), disp_w, True, caps))
    if r_tail:
        out_bands.append(_format_band(_merge_band_lines(r_tail), disp_w, True, caps))
    return "\\n\\n".join(b for b in out_bands if b), caps

try:
    pages = len(doc)
    if pages == 0:
        fail("empty", "the PDF has no readable pages; it may be an incomplete download")
    if pages > max_pages:
        fail("limit", f"PDF has {pages} pages (max {max_pages})")
    pdf_meta = {
        str(k).lower(): v
        for k, v in (doc.get_metadata_dict() or {}).items()
        if isinstance(v, (str, int, float, bool)) or v is None
    }
    if mode == "page1":
        pg = doc[0]
        try:
            w, h = pg.get_size()
            if w * h > max_pixels:
                fail("limit", "PDF page 1 exceeds pixel cap")
            text = _page_text(pg)[:page1_cap]
        finally:
            pg.close()
        sys.stdout.write(json.dumps({"ok": True, "pages": pages, "page1": text, "pdf_meta": pdf_meta}, ensure_ascii=False))
    elif mode == "labels":
        page_labels = []
        for idx0 in range(pages):
            try:
                lbl = str(doc.get_page_label(idx0) or "").strip()[:32]
            except Exception:
                lbl = ""
            page_labels.append(lbl)
        sys.stdout.write(json.dumps({"ok": True, "pages": pages, "page_labels": page_labels}, ensure_ascii=False))
    else:
        strip_pages = mode == "full"
        raw_pages = []
        structured_pages = []
        page_images = []
        page_captions = []
        page_heights = []
        page_labels = []
        total_chars = 0
        total_images = 0
        for idx0 in range(pages):
            pg = doc[idx0]
            try:
                w, h = pg.get_size()
                if w * h > max_pixels:
                    fail("limit", f"PDF page {idx0 + 1} exceeds pixel cap")
                txt = _page_text(pg)
                disp_w = float(w) or 1.0
                disp_h = float(h) or 1.0
                if strip_pages:
                    box = _page_box(pg)
                    rot = int(pg.get_rotation() or 0) % 360
                    stxt, pcaps = _structure_page(pg, txt, disp_w, disp_h, box, rot)
                    imgs = _page_image_boxes(pg, disp_w, disp_h, box, rot, 40 - total_images)
                    total_images += len(imgs)
                else:
                    stxt = txt
                    pcaps = []
                    imgs = []
            finally:
                pg.close()
            if strip_pages:
                txt = txt.strip()
            total_chars += max(len(txt), len(stxt))
            if total_chars > text_cap:
                fail("limit", f"extracted PDF text exceeds {text_cap} character cap")
            raw_pages.append(txt)
            if strip_pages:
                structured_pages.append(stxt)
                page_images.append(imgs)
                page_captions.append(pcaps)
                page_heights.append(round(disp_h, 2))
            try:
                lbl = str(doc.get_page_label(idx0) or "").strip()[:32]
            except Exception:
                lbl = ""
            page_labels.append(lbl)
        res_obj = {"ok": True, "pages": pages, "raw_pages": raw_pages, "page_labels": page_labels, "pdf_meta": pdf_meta}
        if strip_pages:
            res_obj["structured_pages"] = structured_pages
            res_obj["page_images"] = page_images
            res_obj["page_captions"] = page_captions
            res_obj["page_heights"] = page_heights
        sys.stdout.write(json.dumps(res_obj, ensure_ascii=False))
except MemoryError:
    fail("memory", "This PDF used too much memory to read")
except Exception as exc:
    low = str(exc).lower()
    if "memory" in low or "alloc" in low or "bad_alloc" in low:
        fail("memory", "This PDF used too much memory to read")
    if getattr(exc, "err_code", None) == pdfium_c.FPDF_ERR_PASSWORD or "closed or encrypted" in low or "password" in low:
        fail("encrypted", f"{pdf_name} is password-protected")
    fail("damaged", f"{pdf_name} is damaged and cannot be opened")
finally:
    doc.close()
"""


def _run_pdf_worker(
    pdf_path: Path,
    *,
    mode: str = "full",
    timeout_sec: float | None = None,
    mem_bytes: int | None = None,
) -> dict[str, Any]:
    """Run pypdfium2 text extraction in a killable, memory-capped child process (prevents GIL freeze and OOM)."""
    p1_timeout = float(_ingest_attr("PDF_PAGE1_TIMEOUT_SEC", PDF_PAGE1_TIMEOUT_SEC))
    full_timeout = float(_ingest_attr("PDF_FULL_TIMEOUT_SEC", PDF_FULL_TIMEOUT_SEC))
    eff_timeout = float(timeout_sec if timeout_sec is not None else (p1_timeout if mode == "page1" else full_timeout))
    eff_mem = int(mem_bytes if mem_bytes is not None else _ingest_attr("PDF_WORKER_MEM_BYTES", PDF_WORKER_MEM_BYTES))
    payload = json.dumps(
        {
            "pdf_path": str(pdf_path),
            "pdf_name": pdf_path.name,
            "mode": mode,
            "mem_bytes": eff_mem,
            "max_pages": int(_ingest_attr("MAX_PAGES", MAX_PAGES)),
            "max_pixels": int(_ingest_attr("MAX_PIXELS", MAX_PIXELS)),
            "text_cap": int(_ingest_attr("TEXT_CAP", TEXT_CAP)),
            "page1_cap": int(_ingest_attr("INBOX_PAGE1_CAP", INBOX_PAGE1_CAP)),
        },
        ensure_ascii=False,
    )
    if not _PDF_SEM.acquire(timeout=eff_timeout):
        raise TimeoutError("PDF worker pool busy")
    proc: subprocess.Popen[str] | None = None
    try:
        proc = subprocess.Popen(
            [sys.executable, "-I", "-c", _PDF_WORKER_CODE],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        out, err = proc.communicate(payload, timeout=eff_timeout)
        if proc.returncode != 0:
            err_low = (err or "").lower()
            if proc.returncode < 0 or any(tok in err_low for tok in ("memory", "bad_alloc", "alloc")):
                raise PdfUnreadableError("This PDF used too much memory to read")
            raise PdfUnreadableError(f"{pdf_path.name} is damaged and cannot be opened")
        try:
            data = json.loads(out or "{}")
        except json.JSONDecodeError as exc:
            raise PdfUnreadableError(f"{pdf_path.name} is damaged and cannot be opened") from exc
        if not data.get("ok"):
            raise PdfUnreadableError(str(data.get("error") or f"{pdf_path.name} could not be read"))
        return data
    except subprocess.TimeoutExpired as exc:
        if proc is not None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
            proc.wait()
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    stream.close()
        raise PdfUnreadableError("This PDF could not be read in time") from exc
    finally:
        _PDF_SEM.release()


def _escape_untrusted_comments(text: str, trusted_uids: set[str] | None = None) -> str:
    """Neutralize untrusted `<!--` in PDF text while preserving trusted `<!-- litkit:fig-image... -->` markers."""
    allowed = trusted_uids or set()
    if not allowed:
        return text.replace("<!--", "&lt;!--")

    def _repl(m: re.Match[str]) -> str:
        uid = m.group(1)
        if uid and uid in allowed:
            return m.group(0)
        return "&lt;!--" + m.group(0)[4:]

    return _HTML_COMMENT_OPEN_RE.sub(_repl, text)


def _match_caption_pos(
    p: str,
    first_line: str,
    cap_key: tuple[str, str],
    page_caps: list[dict[str, Any]],
    used_cap_idxs: set[int],
) -> tuple[int | None, float | None, float | None]:
    """Locate a caption's vertical `(y0, y1)` on its page by normalized text prefix (or label key fallback)."""
    p_norm = grounding.norm(p)
    f_norm = grounding.norm(first_line)
    for idx, cap in enumerate(page_caps):
        if idx in used_cap_idxs:
            continue
        cn = cap["norm"]
        if not cn:
            continue
        pref_len = min(len(cn), len(p_norm), 48)
        f_pref_len = min(len(cn), len(f_norm), 48)
        if (
            cn == p_norm
            or (pref_len >= 6 and p_norm[:pref_len] == cn[:pref_len])
            or (f_pref_len >= 6 and f_norm[:f_pref_len] == cn[:f_pref_len])
        ):
            return idx, cap["y0"], cap["y1"]
    for idx, cap in enumerate(page_caps):
        if idx in used_cap_idxs or not cap["is_fig"]:
            continue
        if cap["key"] == cap_key:
            return idx, cap["y0"], cap["y1"]
    return None, None, None


def _pair_figure_images(
    fig_records: list[tuple[int, int | None, float | None, float | None]],
    avail_imgs: list[list[float]],
    page_caps: list[dict[str, Any]],
    page_h: float,
) -> tuple[dict[int, list[float]], list[list[float]]]:
    """Match figure captions to nearest vertically proximate raster images without crossing other figure captions."""
    max_gap = 0.45 * max(page_h, 1.0)
    fig_caps = [(idx, c["y0"], c["y1"]) for idx, c in enumerate(page_caps) if c["is_fig"]]
    candidates: list[tuple[float, int, int, int]] = []
    for rec_pos, cap_idx, cap_y0, cap_y1 in fig_records:
        if cap_y0 is None or cap_y1 is None:
            continue
        for img_idx, box in enumerate(avail_imgs):
            _ix0, iy0, _ix1, iy1 = box
            if iy1 <= cap_y0:
                gap = cap_y0 - iy1
                above = True
                lo_y, hi_y = iy1, cap_y0
            elif iy0 >= cap_y1:
                gap = iy0 - cap_y1
                above = False
                lo_y, hi_y = cap_y1, iy0
            else:
                gap = 0.0
                above = (iy0 + iy1) * 0.5 <= (cap_y0 + cap_y1) * 0.5
                lo_y, hi_y = 0.0, 0.0
            if gap > max_gap:
                continue
            if lo_y < hi_y and any(
                other_idx != cap_idx and lo_y < (oy0 + oy1) * 0.5 < hi_y
                for other_idx, oy0, oy1 in fig_caps
            ):
                continue
            candidates.append((round(gap, 2), 0 if above else 1, rec_pos, img_idx))
    candidates.sort()
    assigned_rec: dict[int, list[float]] = {}
    used_imgs: set[int] = set()
    for _gap, _side, rec_pos, img_idx in candidates:
        if rec_pos in assigned_rec or img_idx in used_imgs:
            continue
        assigned_rec[rec_pos] = avail_imgs[img_idx]
        used_imgs.add(img_idx)
    leftover = [box for idx, box in enumerate(avail_imgs) if idx not in used_imgs]
    return assigned_rec, leftover


def _wrap_pypdfium2_floats(
    cleaned_pages: list[str],
    page_images_raw: list[Any],
    page_captions_raw: list[Any] | None = None,
    page_heights_raw: list[Any] | None = None,
) -> tuple[list[str], list[dict[str, Any]]]:
    """Wrap caption-anchored tables/figures and unmatched embedded raster images with float delimiters."""
    wrapped_pages: list[str] = []
    figures: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    uncap_doc = 0
    use_proximity = page_captions_raw is not None

    for page_no, page_text in enumerate(cleaned_pages, 1):
        paras = [p.strip() for p in re.split(r"\n\s*\n", page_text or "") if p.strip()]
        raw_imgs = page_images_raw[page_no - 1] if page_no - 1 < len(page_images_raw) else []
        avail_imgs: list[list[float]] = []
        if isinstance(raw_imgs, list):
            for im in raw_imgs:
                if isinstance(im, dict) and isinstance(im.get("bbox"), list) and len(im["bbox"]) == 4:
                    avail_imgs.append([float(v) for v in im["bbox"]])

        page_caps: list[dict[str, Any]] = []
        if use_proximity and page_no - 1 < len(page_captions_raw or []):
            raw_caps = page_captions_raw[page_no - 1]
            if isinstance(raw_caps, list):
                for c in raw_caps:
                    if not isinstance(c, dict):
                        continue
                    ctext = str(c.get("text") or "").strip()
                    if not ctext:
                        continue
                    cm = _CAPTION_RE.match(ctext)
                    is_fig = True
                    ckey = ("", "")
                    if cm:
                        ch_low = cm.group(1).lower()
                        is_fig = "tab" not in ch_low
                        ckey = ("ed" if ch_low.startswith("ext") else "", cm.group(2).lower())
                    page_caps.append({
                        "text": ctext,
                        "norm": grounding.norm(cleanup.chars(ctext)),
                        "y0": float(c.get("y0") or 0.0),
                        "y1": float(c.get("y1") or 0.0),
                        "is_fig": is_fig,
                        "key": ckey,
                    })

        raw_h = page_heights_raw[page_no - 1] if page_heights_raw and page_no - 1 < len(page_heights_raw) else 0.0
        page_h = float(raw_h) if raw_h and float(raw_h) > 0 else 792.0

        out_blocks: list[str] = []
        page_fig_entries: list[dict[str, Any]] = []
        fig_pos_records: list[tuple[int, int | None, float | None, float | None]] = []
        used_cap_idxs: set[int] = set()
        i = 0
        while i < len(paras):
            p = paras[i]
            first_line = p.splitlines()[0].strip() if p else ""
            m = _CAPTION_RE.match(first_line)
            if m:
                head_raw, num = m.group(1), m.group(2)
                head_low = head_raw.lower()
                is_tab = "tab" in head_low
                ed = "ed" if head_low.startswith("ext") else ""
                kind = "table" if is_tab else "figure"
                prefix = "tab" if is_tab else "fig"
                ed_lbl = "Extended Data " if ed else ""
                label = f"{ed_lbl}{'Table' if is_tab else 'Figure'} {num}"
                fig_id = f"{prefix}-{ed}{num.lower()}"
                if fig_id in seen_ids:
                    base_id = f"{fig_id}-p{page_no}"
                    fig_id = base_id
                    n = 2
                    while fig_id in seen_ids:
                        fig_id = f"{base_id}-{n}"
                        n += 1
                seen_ids.add(fig_id)

                if kind == "table":
                    body = p
                    table_md: str | None = None
                    if i + 1 < len(paras) and cleanup.is_compact_tabular_block(paras[i + 1]):
                        nxt = paras[i + 1]
                        body = f"{p}\n\n{nxt}"
                        if all(ln.strip().startswith("|") for ln in nxt.splitlines() if ln.strip()):
                            table_md = nxt
                        i += 2
                    else:
                        i += 1
                    out_blocks.append(cleanup.wrap_float_block("table", label, body))
                    figures.append({
                        "fig_id": fig_id,
                        "kind": "table",
                        "label": label,
                        "page": page_no,
                        "caption": p[:1000],
                        "bbox": None,
                        "table_md": table_md,
                    })
                else:
                    entry = {
                        "fig_id": fig_id,
                        "kind": "figure",
                        "label": label,
                        "page": page_no,
                        "caption": p[:1000],
                        "bbox": None,
                        "table_md": None,
                    }
                    if use_proximity:
                        cap_idx, cap_y0, cap_y1 = _match_caption_pos(p, first_line, (ed, num.lower()), page_caps, used_cap_idxs)
                        if cap_idx is not None:
                            used_cap_idxs.add(cap_idx)
                        fig_pos_records.append((len(page_fig_entries), cap_idx, cap_y0, cap_y1))
                    else:
                        entry["bbox"] = avail_imgs.pop(0) if avail_imgs else None
                    out_blocks.append(cleanup.wrap_float_block("figure", label, p))
                    page_fig_entries.append(entry)
                    figures.append(entry)
                    i += 1
            else:
                out_blocks.append(p)
                i += 1

        if use_proximity:
            assigned_imgs, avail_imgs = _pair_figure_images(fig_pos_records, avail_imgs, page_caps, page_h)
            for rec_pos, box in assigned_imgs.items():
                page_fig_entries[rec_pos]["bbox"] = box

        page_uncap = 0
        for box in avail_imgs:
            if page_uncap >= _MAX_UNCAP_PAGE or uncap_doc >= _MAX_UNCAP_DOC:
                break
            page_uncap += 1
            uncap_doc += 1
            region = ",".join(f"{x:.2f}" for x in box)
            uid = "fig-image" + hashlib.sha256(f"{page_no}:{region}".encode()).hexdigest()[:16]
            if uid in seen_ids:
                uid = f"{uid}-{uncap_doc}"
            seen_ids.add(uid)
            img_label = f"Image {uncap_doc}"
            out_blocks.append(cleanup.wrap_float_block("image", img_label, f"<!-- litkit:{uid} -->"))
            figures.append({
                "fig_id": uid,
                "kind": "figure",
                "label": img_label,
                "page": page_no,
                "caption": "",
                "bbox": box,
                "table_md": None,
            })

        wrapped_pages.append("\n\n".join(out_blocks))
    return wrapped_pages, figures


def _extract_pdf_text(pdf_path: Path) -> tuple[str, int, str, list[dict[str, Any]], dict[str, Any], list[str]]:
    """Extract markdown text, figures, metadata, and PDF /PageLabels from a PDF."""
    _check_pdf_header(pdf_path)
    worker = _ingest_attr("_run_pdf_worker", _run_pdf_worker)
    res = worker(pdf_path, mode="full")
    pages = int(res["pages"])
    raw_pages = [str(p) for p in (res.get("raw_pages") or [])]
    structured_pages = [str(p) for p in (res.get("structured_pages") or raw_pages)]
    page_images = res.get("page_images") or []
    page_captions = res.get("page_captions")
    page_heights = res.get("page_heights") or []
    pdf_meta = dict(res.get("pdf_meta") or {})
    page_labels = normalize_pdf_page_labels(res.get("page_labels"), pages)
    text_cap = int(_ingest_attr("TEXT_CAP", TEXT_CAP))

    from .. import docling_md

    page_chunks, meta = docling_md.pages(pdf_path, pages)
    if page_chunks is not None:
        trusted_uids = {
            str(k)
            for ch in page_chunks
            for k in (ch.get("regions") or {})
            if isinstance(k, str) and k.startswith("fig-image")
        }
        docling_texts = [
            _escape_untrusted_comments(str(ch.get("text") or ""), trusted_uids)
            for ch in page_chunks
        ]
        cleaned_docling = cleanup.pages(docling_texts, raw_pages)
        cleaned_chunks = [{**ch, "text": txt} for ch, txt in zip(page_chunks, cleaned_docling)]
        raw_md = "\n\n".join(
            f"<!-- page {idx} -->\n\n{_escape_untrusted_comments(txt.strip(), trusted_uids)}"
            for idx, txt in enumerate(cleaned_docling, 1)
        )
        if len(raw_md) > text_cap:
            raise ValueError(f"extracted PDF text exceeds {text_cap} character cap")
        return raw_md, pages, str(meta.get("name") or "docling"), _extract_docling_figures(cleaned_chunks), pdf_meta, page_labels

    escaped_structured = [_escape_untrusted_comments(p) for p in structured_pages]
    cleaned = [_escape_untrusted_comments(p) for p in cleanup.pages(escaped_structured, raw_pages)]
    wrapped_pages, extracted_figs = _wrap_pypdfium2_floats(
        cleaned,
        page_images,
        page_captions_raw=page_captions,
        page_heights_raw=page_heights,
    )
    trusted_uids = {f["fig_id"] for f in extracted_figs if f["fig_id"].startswith("fig-image")}
    raw_md = "\n\n".join(
        f"<!-- page {idx} -->\n\n{_escape_untrusted_comments(txt.strip(), trusted_uids)}"
        for idx, txt in enumerate(wrapped_pages, 1)
    )
    if len(raw_md) > text_cap:
        raise ValueError(f"extracted PDF text exceeds {text_cap} character cap")
    return raw_md, pages, "pypdfium2", extracted_figs, pdf_meta, page_labels


def ensure_source_page_labels(ws: Workspace, ref: str) -> None:
    """Lazily extract and cache embedded PDF /PageLabels via the isolated PDF worker (no revision logged)."""
    row = ws.db.conn.execute(
        "SELECT id, kind, pages, page_labels_json FROM sources WHERE id = ? OR slug = ?",
        (ref, ref),
    ).fetchone()
    if row is None or row["page_labels_json"] is not None or int(row["pages"] or 0) <= 0:
        return
    pdf_path = safe_child(ws.source_dir(row["id"], row["kind"]), "source.pdf")
    labels: list[str] = []
    if pdf_path.is_file():
        try:
            worker = _ingest_attr("_run_pdf_worker", _run_pdf_worker)
            p1_timeout = float(_ingest_attr("PDF_PAGE1_TIMEOUT_SEC", PDF_PAGE1_TIMEOUT_SEC))
            res = worker(pdf_path, mode="labels", timeout_sec=p1_timeout)
            labels = normalize_pdf_page_labels(res.get("page_labels"), int(row["pages"] or res.get("pages") or 0))
        except Exception:
            labels = []
    try:
        with ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.conn.execute(
                "UPDATE sources SET page_labels_json = ? WHERE id = ? AND page_labels_json IS NULL",
                (dump_json(labels), row["id"]),
            )
    except Exception:
        return


def ensure_workspace_pdf_page_labels(ws: Workspace, source_ids: list[str] | None = None) -> None:
    """Backfill embedded PDF /PageLabels for any pre-v8 PDF sources still having page_labels_json IS NULL."""
    if source_ids is not None:
        clean_ids = [sid for sid in dict.fromkeys(source_ids) if sid]
        if not clean_ids:
            return
        rows = ws.db.conn.execute(
            f"SELECT id FROM sources WHERE pages > 0 AND page_labels_json IS NULL AND id IN ({JSON_EACH_SQL})",
            (json_id_array(clean_ids),),
        ).fetchall()
    else:
        rows = ws.db.conn.execute(
            "SELECT id FROM sources WHERE pages > 0 AND page_labels_json IS NULL",
        ).fetchall()
    for r in rows:
        ensure_source_page_labels(ws, r["id"])

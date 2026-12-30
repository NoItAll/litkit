"""PDF viewer & annotation export service: word boxes, per-source text search, PNG rendering, and annotated PDFs."""
from __future__ import annotations

import functools
import io
import json
import math
import re
import struct
import unicodedata
import zlib
from pathlib import Path
from typing import Any

import numpy as np

from .. import anchor, cleanup, grounding
from ._pdf_extract import MAX_PIXELS, _ingest_attr, _run_pdf_worker
from .sources import get_source
from .workspace import Workspace, safe_child


@functools.lru_cache(maxsize=128)
def _get_page_words_cached(
    pdf_str: str, mtime_ns: int, size: int, page: int
) -> tuple[int, float, float, tuple[tuple[float, float, float, float, str], ...], tuple[int, ...]]:
    import pypdfium2 as pdfium

    with anchor.PDFIUM_LOCK:
        doc = pdfium.PdfDocument(pdf_str)
        try:
            total = len(doc)
            if page < 1 or page > total:
                raise ValueError(f"page {page} out of range 1..{total}")
            pg = doc[page - 1]
            try:
                w, h, raw_words = anchor.page_word_boxes(pg)
            finally:
                pg.close()
        finally:
            doc.close()

    def _clamp(v: float) -> float:
        return round(max(0.0, min(1.0, v)), 5)

    word_list: list[tuple[float, float, float, float, str]] = []
    line_nums: list[int] = []
    cur_line = 0
    prev_y_mid = -1.0
    prev_h = 0.0
    for rx0, ry0, rx1, ry1, word in raw_words:
        nx0, ny0, nx1, ny1 = _clamp(rx0), _clamp(ry0), _clamp(rx1), _clamp(ry1)
        y_mid = (ny0 + ny1) * 0.5
        wh = max(0.004, ny1 - ny0)
        if cur_line == 0:
            cur_line = 1
            prev_y_mid = y_mid
            prev_h = wh
        else:
            tol = max(prev_h, wh) * 0.45
            if abs(y_mid - prev_y_mid) > tol:
                cur_line += 1
                prev_y_mid = y_mid
                prev_h = wh
            else:
                prev_y_mid = (prev_y_mid + y_mid) * 0.5
                prev_h = max(prev_h, wh)
        word_list.append((nx0, ny0, nx1, ny1, word))
        line_nums.append(cur_line)
    return total, w, h, tuple(word_list), tuple(line_nums)


def get_page_words(ws: Workspace, ref: str, page: int) -> dict[str, Any]:
    """Return normalized [x0, y0, x1, y1, word] boxes (0..1 clamped) and parallel 1-based visual line numbers."""
    src = get_source(ws, ref)
    pdf_path = safe_child(ws.source_dir(src["id"], src["kind"]), "source.pdf")
    if not pdf_path.is_file():
        raise FileNotFoundError(f"source.pdf not found for {src['slug']}")
    st = pdf_path.stat()
    total, w, h, words, word_lines = _get_page_words_cached(str(pdf_path), st.st_mtime_ns, st.st_size, page)
    return {
        "page": page,
        "pages": total,
        "width": w,
        "height": h,
        "words": [list(t) for t in words],
        "word_lines": list(word_lines),
    }


@functools.lru_cache(maxsize=32)
def _pdf_page_texts_cached(pdf_str: str, mtime_ns: int, size: int) -> tuple[str, ...]:
    worker = _ingest_attr("_run_pdf_worker", _run_pdf_worker)
    res = worker(Path(pdf_str), mode="raw_pages")
    return tuple(str(p) for p in (res.get("raw_pages") or []))


def _norm_doc_search(text: str, *, dehyphenate: bool = False) -> str:
    """Normalize ligatures, NFC accents, soft hyphens, and optional line-end hyphens for document search."""
    t = unicodedata.normalize("NFC", cleanup.chars(str(text or "")))
    if dehyphenate:
        t = re.sub(r"(?<=[^\W\d_])-[ \t]*\n[ \t]*(?=[^\W\d_])", "", t)
    return " ".join(t.split())


def search_source(ws: Workspace, ref: str, query: str, *, limit: int = 200) -> dict[str, Any]:
    """Search every page of a PDF (or every line of a text source) for case-insensitive matches with snippets."""
    q = str(query or "").strip()
    src = get_source(ws, ref)
    q_low = _norm_doc_search(q).lower()
    if not q_low:
        return {"query": "", "total": 0, "pages_matched": 0, "truncated": False, "hits": []}
    q_len = len(q_low)
    cap = max(1, min(int(limit), 500))
    hits: list[dict[str, Any]] = []
    pages_seen: set[int] = set()
    total = 0

    def _emit_matches(collapsed: str, *, page_no: int | None, line_no: int | None) -> None:
        nonlocal total
        low = collapsed.lower()
        pos = 0
        while (idx := low.find(q_low, pos)) >= 0:
            total += 1
            if page_no is not None:
                pages_seen.add(page_no)
            elif line_no is not None:
                pages_seen.add(line_no)
            if len(hits) < cap:
                s0 = max(0, idx - 55)
                s1 = min(len(collapsed), idx + q_len + 75)
                prefix = "…" if s0 > 0 else ""
                suffix = "…" if s1 < len(collapsed) else ""
                snippet = prefix + collapsed[s0:s1] + suffix
                m_start = len(prefix) + (idx - s0)
                hits.append({
                    "index": len(hits),
                    "page": page_no,
                    "line": line_no,
                    "snippet": snippet,
                    "match_start": m_start,
                    "match_end": m_start + q_len,
                })
            pos = idx + max(1, q_len)

    pdf_path = safe_child(ws.source_dir(src["id"], src["kind"]), "source.pdf")
    if int(src.get("pages") or 0) > 0 and pdf_path.is_file():
        st = pdf_path.stat()
        page_texts = _pdf_page_texts_cached(str(pdf_path), st.st_mtime_ns, st.st_size)
        raw_folded_by_page: dict[int, str] = {}
        for pg_no, raw_pg in enumerate(page_texts, 1):
            collapsed = _norm_doc_search(raw_pg, dehyphenate=True)
            raw_folded_by_page[pg_no] = grounding.fold(collapsed)
            _emit_matches(collapsed, page_no=pg_no, line_no=None)
        for blk in ws.db.conn.execute(
            "SELECT page, text FROM source_blocks WHERE source_id = ? ORDER BY page, rowid",
            (src["id"],),
        ).fetchall():
            b_norm = _norm_doc_search(blk["text"] or "", dehyphenate=True)
            if q_low in b_norm.lower():
                pg_no = blk["page"] or 1
                raw_f = raw_folded_by_page.get(pg_no, "")
                b_f = grounding.fold(b_norm)
                if b_f and grounding.find(raw_f, b_f) < 0:
                    _emit_matches(b_norm, page_no=pg_no, line_no=None)
    else:
        sdir = ws.source_dir(src["id"], src["kind"])
        orig_path = safe_child(sdir, "raw.orig.txt")
        numbered_lines: list[tuple[int, str]] = []
        if orig_path.is_file():
            orig_text = orig_path.read_text(encoding="utf-8", errors="replace")
            raw_lines = re.split(r"\r\n|\r|\n", orig_text)
            if raw_lines and raw_lines[-1] == "":
                raw_lines = raw_lines[:-1]
            numbered_lines = list(enumerate(raw_lines, 1))
        else:
            raw_path = safe_child(sdir, "raw.md")
            raw_md = raw_path.read_text(encoding="utf-8", errors="replace") if raw_path.is_file() else ""
            cur_line: int | None = None
            last_emitted = 0
            fallback_ln = 0
            for raw_ln in raw_md.splitlines():
                m = grounding.PAGE.match(raw_ln.strip())
                if m:
                    cur_line = int(m.group(1))
                    continue
                if cur_line is not None:
                    if not raw_ln.strip():
                        continue
                    ln_no = cur_line if cur_line > last_emitted else last_emitted + 1
                    numbered_lines.append((ln_no, raw_ln))
                    last_emitted = ln_no
                    cur_line = ln_no + 1
                else:
                    fallback_ln += 1
                    ln_no = max(fallback_ln, last_emitted + 1)
                    numbered_lines.append((ln_no, raw_ln))
                    last_emitted = ln_no

        raw_all_folded = grounding.fold("\n".join(_norm_doc_search(ln) for _, ln in numbered_lines), lines=True)
        for ln_no, line in numbered_lines:
            _emit_matches(_norm_doc_search(line), page_no=None, line_no=ln_no)
        for blk in ws.db.conn.execute(
            "SELECT line_start, text FROM source_blocks WHERE source_id = ? ORDER BY line_start, rowid",
            (src["id"],),
        ).fetchall():
            b_norm = _norm_doc_search(blk["text"] or "")
            if q_low in b_norm.lower():
                b_f = grounding.fold(b_norm, lines=True)
                if b_f and grounding.find(raw_all_folded, b_f) < 0:
                    _emit_matches(b_norm, page_no=None, line_no=blk["line_start"] or 1)

    return {
        "query": q,
        "total": total,
        "pages_matched": len(pages_seen),
        "truncated": total > len(hits),
        "hits": hits,
    }


def _encode_png_rgb(rgb: np.ndarray) -> bytes:
    """Encode an `(H, W, 3)` uint8 RGB numpy array into standard PNG bytes using stdlib zlib."""
    if rgb.ndim == 3 and rgb.shape[2] == 4:
        rgb = rgb[:, :, :3]
    h, w, _ = rgb.shape
    raw = np.empty((h, w * 3 + 1), dtype=np.uint8)
    raw[:, 0] = 0
    raw[:, 1:] = np.ascontiguousarray(rgb).reshape(h, w * 3)
    comp = zlib.compress(raw.tobytes(), level=1)

    def _chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", comp) + _chunk(b"IEND", b"")


@functools.lru_cache(maxsize=64)
def _render_page_png_cached(
    pdf_str: str, mtime_ns: int, size: int, page: int, quote: str, dpi: int, max_pixels: int = MAX_PIXELS
) -> tuple[bytes, int, int]:
    import pypdfium2 as pdfium

    with anchor.PDFIUM_LOCK:
        doc = pdfium.PdfDocument(pdf_str)
        try:
            total = len(doc)
            if page < 1 or page > total:
                raise ValueError(f"page {page} out of range 1..{total}")
            pg = doc[page - 1]
            try:
                w_pt, h_pt = pg.get_size()
                eff_dpi = float(min(max(dpi, 72), 250))
                area_pt2 = max(float(w_pt) * float(h_pt), 1.0)
                if area_pt2 > max_pixels:
                    raise ValueError(f"PDF page {page} exceeds pixel cap")
                if area_pt2 * ((eff_dpi / 72.0) ** 2) > max_pixels:
                    eff_dpi = max(1.0, float(math.floor(72.0 * math.sqrt(max_pixels / area_pt2))))

                bm = pg.render(scale=eff_dpi / 72.0, rev_byteorder=True)
                try:
                    arr = np.array(bm.to_numpy(), copy=True)
                finally:
                    bm.close()

                rects = anchor.page_rects(Path(pdf_str), page, quote) if quote else []
            finally:
                pg.close()
        finally:
            doc.close()

    hits = 0
    if rects:
        h_px, w_px = arr.shape[0], arr.shape[1]
        for rx0, ry0, rx1, ry1 in rects:
            px0 = max(0, min(w_px, int(round(rx0 * w_px))))
            px1 = max(0, min(w_px, int(round(rx1 * w_px))))
            py0 = max(0, min(h_px, int(round(ry0 * h_px))))
            py1 = max(0, min(h_px, int(round(ry1 * h_px))))
            if px1 > px0 and py1 > py0:
                region = arr[py0:py1, px0:px1, :3].astype(np.float32)
                region[..., 1] *= 0.92
                region[..., 2] *= 0.35
                arr[py0:py1, px0:px1, :3] = region.astype(np.uint8)
                hits += 1

    return _encode_png_rgb(arr), total, hits


_PDF_HL_COLORS: dict[str, tuple[float, float, float]] = {
    "yellow": (1.0, 0.84, 0.0),
    "green": (0.20, 0.76, 0.41),
    "red": (0.91, 0.33, 0.33),
    "blue": (0.29, 0.55, 0.94),
}


def render_region_png(
    pdf_path: Path,
    page: int,
    bbox: list[float] | tuple[float, float, float, float],
    *,
    dpi: int = 150,
    max_dim: int = 1600,
) -> bytes | None:
    """Render and crop a PDF page region `[x0, y0, x1, y1]` (top-left PDF points) to PNG bytes, or None if invalid."""
    if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
        return None
    try:
        x0, y0, x1, y1 = (float(v) for v in bbox)
        pg_num = int(page)
    except (TypeError, ValueError):
        return None
    if not all(math.isfinite(v) for v in (x0, y0, x1, y1)) or x1 <= x0 or y1 <= y0 or pg_num < 1:
        return None
    p = Path(pdf_path)
    if not p.is_file():
        return None

    import pypdfium2 as pdfium

    max_pixels = int(_ingest_attr("MAX_PIXELS", MAX_PIXELS))
    try:
        with anchor.PDFIUM_LOCK:
            doc = pdfium.PdfDocument(str(p))
            try:
                if pg_num > len(doc):
                    return None
                pg = doc[pg_num - 1]
                try:
                    w_pt, h_pt = pg.get_size()
                    w_pt_f, h_pt_f = float(w_pt), float(h_pt)
                    if w_pt_f <= 0.0 or h_pt_f <= 0.0:
                        return None
                    pad = 4.0
                    cx0 = max(0.0, min(w_pt_f, x0 - pad))
                    cy0 = max(0.0, min(h_pt_f, y0 - pad))
                    cx1 = max(0.0, min(w_pt_f, x1 + pad))
                    cy1 = max(0.0, min(h_pt_f, y1 + pad))
                    if cx1 <= cx0 + 1.0 or cy1 <= cy0 + 1.0:
                        return None

                    eff_dpi = float(min(max(int(dpi), 72), 250))
                    area_pt2 = max(w_pt_f * h_pt_f, 1.0)
                    if area_pt2 > max_pixels:
                        return None
                    if area_pt2 * ((eff_dpi / 72.0) ** 2) > max_pixels:
                        eff_dpi = max(1.0, float(math.floor(72.0 * math.sqrt(max_pixels / area_pt2))))

                    bm = pg.render(scale=eff_dpi / 72.0, rev_byteorder=True)
                    try:
                        arr = np.array(bm.to_numpy(), copy=True)
                    finally:
                        bm.close()
                finally:
                    pg.close()
            finally:
                doc.close()
    except Exception:  # noqa: BLE001
        return None

    h_px, w_px = arr.shape[0], arr.shape[1]
    px0 = max(0, min(w_px, int(math.floor((cx0 / w_pt_f) * w_px))))
    px1 = max(0, min(w_px, int(math.ceil((cx1 / w_pt_f) * w_px))))
    py0 = max(0, min(h_px, int(math.floor((cy0 / h_pt_f) * h_px))))
    py1 = max(0, min(h_px, int(math.ceil((cy1 / h_pt_f) * h_px))))
    if px1 <= px0 or py1 <= py0:
        return None
    crop = arr[py0:py1, px0:px1, :3]
    max_side = max(crop.shape[0], crop.shape[1])
    if max_dim > 0 and max_side > max_dim:
        step = int(math.ceil(max_side / float(max_dim)))
        crop = crop[::step, ::step, :]
    if crop.shape[0] <= 0 or crop.shape[1] <= 0:
        return None
    return _encode_png_rgb(crop)


def render_page_png(ws: Workspace, ref: str, page: int, *, quote: str | None = None, dpi: int = 150) -> tuple[bytes, int, int]:
    """Render a PDF page PNG server-side with optional verbatim quote highlight (LRU cached)."""
    src = get_source(ws, ref)
    pdf_path = safe_child(ws.source_dir(src["id"], src["kind"]), "source.pdf")
    if not pdf_path.is_file():
        raise FileNotFoundError(f"source.pdf not found for {src['slug']}")
    st = pdf_path.stat()
    max_pixels = int(_ingest_attr("MAX_PIXELS", MAX_PIXELS))
    return _render_page_png_cached(str(pdf_path), st.st_mtime_ns, st.st_size, page, (quote or "").strip(), int(dpi), max_pixels)


def _rgb_to_hex(rgb: tuple[float, float, float]) -> str:
    return "".join(f"{max(0, min(255, int(round(c * 255.0)))):02x}" for c in rgb)


def export_annotated_pdf(ws: Workspace, ref: str) -> tuple[bytes, str]:
    """Return `(pdf_bytes, filename)` with the source's highlights and annotation notes baked into the PDF."""
    from pypdf import PdfReader, PdfWriter
    from pypdf.annotations import Highlight, Text
    from pypdf.generic import ArrayObject, FloatObject, NameObject, NumberObject, TextStringObject

    src = get_source(ws, ref)
    pdf_path = safe_child(ws.source_dir(src["id"], src["kind"]), "source.pdf")
    if not pdf_path.is_file():
        raise FileNotFoundError(f"source.pdf not found for {src['slug']}")

    anns = [
        dict(r)
        for r in ws.db.conn.execute(
            "SELECT page, rects_json, text, color, note FROM annotations WHERE source_id = ? ORDER BY COALESCE(page, 0), created_at",
            (src["id"],),
        ).fetchall()
    ]

    reader = PdfReader(str(pdf_path))
    writer = PdfWriter()
    writer.append(reader)
    total = len(writer.pages)

    pdfium_doc = None
    try:
        sticky_offsets: dict[int, int] = {}
        for ann in anns:
            pg_num = ann.get("page")
            if pg_num is None:
                continue
            try:
                pg_idx = int(pg_num) - 1
            except (TypeError, ValueError):
                continue
            if pg_idx < 0 or pg_idx >= total:
                continue
            pg = writer.pages[pg_idx]
            cb = pg.cropbox
            box = (float(cb.left), float(cb.bottom), float(cb.right), float(cb.top))
            cw = max(box[2] - box[0], 1.0)
            ch = max(box[3] - box[1], 1.0)
            rot = int(pg.rotation or 0) % 360
            disp_w, disp_h = (ch, cw) if rot in (90, 270) else (cw, ch)
            rgb = _PDF_HL_COLORS.get(str(ann.get("color") or "yellow").lower(), _PDF_HL_COLORS["yellow"])
            note = str(ann.get("note") or "").strip()
            text = str(ann.get("text") or "").strip()

            raw_rects: list[Any] = []
            try:
                parsed = json.loads(ann.get("rects_json") or "[]")
                if isinstance(parsed, list):
                    raw_rects = parsed
            except (TypeError, ValueError):
                raw_rects = []

            pdf_rects: list[tuple[float, float, float, float]] = []
            for r in raw_rects:
                if not isinstance(r, (list, tuple)) or len(r) < 4:
                    continue
                try:
                    fx0, fy0, fx1, fy1 = float(r[0]), float(r[1]), float(r[2]), float(r[3])
                except (TypeError, ValueError):
                    continue
                if not all(math.isfinite(v) for v in (fx0, fy0, fx1, fy1)):
                    continue
                x0 = max(0.0, min(1.0, fx0))
                y0 = max(0.0, min(1.0, fy0))
                x1 = max(0.0, min(1.0, fx1))
                y1 = max(0.0, min(1.0, fy1))
                if x1 <= x0 or y1 <= y0:
                    continue
                px0, py0, px1, py1 = anchor.norm_rect_to_pdf((x0, y0, x1, y1), box, rot)
                if px1 > px0 and py1 > py0:
                    pdf_rects.append((px0, py0, px1, py1))

            if not pdf_rects and text:
                probe = " ".join(text.split())[:200]
                if probe:
                    with anchor.PDFIUM_LOCK:
                        if pdfium_doc is None:
                            import pypdfium2 as pdfium
                            pdfium_doc = pdfium.PdfDocument(str(pdf_path))
                        if pg_idx < len(pdfium_doc):
                            fpg = pdfium_doc[pg_idx]
                            try:
                                tp = fpg.get_textpage()
                                try:
                                    searcher = tp.search(probe, match_case=False)
                                    try:
                                        while (hit := searcher.get_next()) is not None:
                                            idx, cnt = hit
                                            for j in range(tp.count_rects(idx, cnt)):
                                                rx0, ry0, rx1, ry1 = tp.get_rect(j)
                                                if rx1 > rx0 and ry1 > ry0:
                                                    pdf_rects.append((float(rx0), float(ry0), float(rx1), float(ry1)))
                                    finally:
                                        searcher.close()
                                finally:
                                    tp.close()
                            finally:
                                fpg.close()

            if pdf_rects:
                bx0 = min(r[0] for r in pdf_rects)
                by0 = min(r[1] for r in pdf_rects)
                bx1 = max(r[2] for r in pdf_rects)
                by1 = max(r[3] for r in pdf_rects)
                quads: list[FloatObject] = []
                for rx0, ry0, rx1, ry1 in pdf_rects:
                    quads.extend(FloatObject(v) for v in (rx0, ry1, rx1, ry1, rx0, ry0, rx1, ry0))
                hl = Highlight(
                    rect=(bx0, by0, bx1, by1),
                    quad_points=ArrayObject(quads),
                    highlight_color=_rgb_to_hex(rgb),
                )
                hl[NameObject("/CA")] = FloatObject(0.45)
                hl[NameObject("/T")] = TextStringObject("litkit")
                hl[NameObject("/F")] = NumberObject(4)
                if note:
                    hl[NameObject("/Contents")] = TextStringObject(note)
                writer.add_annotation(page_number=pg_idx, annotation=hl)
            elif note or text:
                idx_off = sticky_offsets.get(pg_idx, 0)
                sticky_offsets[pg_idx] = idx_off + 1
                x_pos = min(24.0, disp_w * 0.5)
                y_pos = min(24.0 + idx_off * 22.0, max(24.0, disp_h - 24.0))
                nx0 = max(0.0, min(1.0, x_pos / disp_w))
                ny0 = max(0.0, min(1.0, y_pos / disp_h))
                nx1 = max(nx0 + 1e-4, min(1.0, (x_pos + 20.0) / disp_w))
                ny1 = max(ny0 + 1e-4, min(1.0, (y_pos + 20.0) / disp_h))
                st_rect = anchor.norm_rect_to_pdf((nx0, ny0, nx1, ny1), box, rot)
                st_ann = Text(text=note or text, rect=st_rect, title_bar="litkit")
                st_ann[NameObject("/C")] = ArrayObject([FloatObject(c) for c in rgb])
                st_ann[NameObject("/F")] = NumberObject(4)
                writer.add_annotation(page_number=pg_idx, annotation=st_ann)

        buf = io.BytesIO()
        writer.write(buf)
        slug_base = str(src["slug"] or src["id"])[:110]
        return buf.getvalue(), f"{slug_base}.pdf"
    finally:
        if pdfium_doc is not None:
            with anchor.PDFIUM_LOCK:
                pdfium_doc.close()

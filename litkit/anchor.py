"""PDF anchors (pypdfium2): where a passage of the extraction sits on its PDF page, as word-aligned rects.

Used by pdf_viewer.py (highlights) and by _passage.py / sources.py (rects stored with a quote).
Reads sources/{papers,manuscripts}/<id>/source.pdf; writes nothing.
"""
import difflib
import re
import threading
import unicodedata

# PDFium C library is not thread-safe across concurrent document/page operations.
PDFIUM_LOCK = threading.RLock()
_HYPHEN_ENDS = ("-", "\u00ad", "\u2010", "\u2011")


def plain_words(md):
    """Words of a markdown block as they would appear on the PDF page."""
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", md)
    t = re.sub(r"\[\[(?:[^\]|]*\|)?([^\]]*)\]\]", r"\1", t)
    t = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"^\s*(?:#{1,6}|[-*+]|\d+[.)]|>)\s+", "", t, flags=re.M)
    t = re.sub(r"<!--.*?-->|[*_`|]", " ", t, flags=re.S)
    return t.split()


def _word(w):
    return re.sub(r"\W+", "", unicodedata.normalize("NFKC", w).lower())


def page_box(page):
    """Unrotated PDF cropbox (cx0, cy0, cx1, cy1), falling back to mediabox."""
    for getter in (page.get_cropbox, page.get_mediabox):
        try:
            box = getter()
            if box and len(box) == 4 and box[2] > box[0] and box[3] > box[1]:
                return (float(box[0]), float(box[1]), float(box[2]), float(box[3]))
        except Exception:
            continue
    w, h = page.get_size()
    return (0.0, 0.0, float(w) or 1.0, float(h) or 1.0)


def pdf_rect_to_norm(rect, box, rot):
    """Map an unrotated PDF user-space rect (x0, y0, x1, y1) to normalized display coords (0..1, top-left origin)."""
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


def norm_rect_to_pdf(norm_rect, box, rot):
    """Map a normalized display rect (0..1, top-left origin) back to unrotated PDF user space (x0, y0, x1, y1)."""
    cx0, cy0, cx1, cy1 = box
    cw = max(float(cx1 - cx0), 1e-6)
    ch = max(float(cy1 - cy0), 1e-6)
    r = int(rot or 0) % 360

    def _pt(nx, ny):
        if r == 90:
            u, v = ny, nx
        elif r == 180:
            u, v = 1.0 - nx, ny
        elif r == 270:
            u, v = 1.0 - ny, 1.0 - nx
        else:
            u, v = nx, 1.0 - ny
        return cx0 + u * cw, cy0 + v * ch

    ax, ay = _pt(float(norm_rect[0]), float(norm_rect[1]))
    bx, by = _pt(float(norm_rect[2]), float(norm_rect[3]))
    return (min(ax, bx), min(ay, by), max(ax, bx), max(ay, by))


def _utf16_offsets(text):
    """Map each Python string index (0..len(text)) to its UTF-16 code-unit offset for PDFium text APIs."""
    offs = [0] * (len(text) + 1)
    pos = 0
    for i, ch in enumerate(text):
        pos += 2 if ord(ch) > 0xFFFF else 1
        offs[i + 1] = pos
    return offs


def page_word_boxes(page):
    """Return `(disp_w, disp_h, [(nx0, ny0, nx1, ny1, word), ...])` in normalized [0..1] display coordinates."""
    w, h = page.get_size()
    w = float(w) or 1.0
    h = float(h) or 1.0
    box = page_box(page)
    rot = int(page.get_rotation() or 0) % 360
    tp = page.get_textpage()
    try:
        n_chars = tp.count_chars()
        if n_chars <= 0:
            return w, h, []
        txt = tp.get_text_range(0, n_chars)
        if not txt:
            return w, h, []
        u16 = _utf16_offsets(txt) if len(txt) != n_chars else None
        out = []
        for m in re.finditer(r"[^\s\ufffe]+", txt):
            tok = m.group()
            end_i = m.end()
            if end_i < len(txt) and txt[end_i] == "\ufffe":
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
            nx0, ny0, nx1, ny1 = pdf_rect_to_norm(pdf_r, box, rot)
            if nx1 <= 0.0 or nx0 >= 1.0 or ny1 <= 0.0 or ny0 >= 1.0:
                continue
            nx0 = max(0.0, min(1.0, nx0))
            ny0 = max(0.0, min(1.0, ny0))
            nx1 = max(0.0, min(1.0, nx1))
            ny1 = max(0.0, min(1.0, ny1))
            if nx1 <= nx0 or ny1 <= ny0:
                continue
            out.append((nx0, ny0, nx1, ny1, tok))
        return w, h, out
    finally:
        tp.close()


def find_on_page(page, text):
    """Normalized display rects (one per line) where `text` sits on a PDF page. Aligns word sequences, so
    ligatures (ﬁ), hyphenation, line breaks and punctuation differences between note and PDF do not matter."""
    q = [w for w in map(_word, plain_words(text or "")) if w]
    if not q:
        return []
    w, h, raw_words = page_word_boxes(page)
    if not raw_words:
        return []

    # Rejoin line-end hyphenated tokens (keeping both rects so both line halves get highlighted).
    words = []
    i = 0
    n = len(raw_words)
    while i < n:
        nx0, ny0, nx1, ny1, tok = raw_words[i]
        r = (nx0, ny0, nx1, ny1)
        if i + 1 < n and len(tok) >= 2 and tok.endswith(_HYPHEN_ENDS):
            mx0, my0, mx1, my1, nxt = raw_words[i + 1]
            same_line = abs(my0 - ny0) < max(0.004, (ny1 - ny0) * 0.5) and mx0 >= nx0
            if not same_line and _word(nxt):
                joined = _word(tok[:-1] + nxt)
                if joined:
                    words.append(([r, (mx0, my0, mx1, my1)], joined))
                    i += 2
                    continue
        cleaned = _word(tok)
        if cleaned:
            words.append(([r], cleaned))
        i += 1

    if not words:
        return []
    sm = difflib.SequenceMatcher(None, [tok for _, tok in words], q, autojunk=False)
    runs = [b for b in sm.get_matching_blocks() if b.size >= min(3, len(q))]
    if not runs:
        return []
    main = max(runs, key=lambda b: b.size)
    lo, hi = main.a - 2 * len(q), main.a + main.size + 2 * len(q)  # ignore stray matches elsewhere
    near_runs = [b for b in runs if lo <= b.a <= hi]
    if sum(b.size for b in near_runs) * 2 < len(q):
        return []

    y_tol = max(0.004, 2.0 / h)
    dx_min = -2.0 / w
    dx_max = 20.0 / w
    lines = []
    for b in near_runs:
        for rects, _ in words[b.a:b.a + b.size]:
            for r in rects:
                if lines and abs(lines[-1][1] - r[1]) < y_tol and dx_min < r[0] - lines[-1][2] < dx_max:
                    p = lines[-1]
                    lines[-1] = (min(p[0], r[0]), min(p[1], r[1]), max(p[2], r[2]), max(p[3], r[3]))
                else:
                    lines.append(r)
    return lines


def page_rects(pdf, n, text):
    """[[x0, y0, x1, y1]] as fractions of page n (1-based) where `text` sits; [] when the words do not align
    (tables, two columns, a page break), the page does not exist, or the PDF cannot be read."""
    with PDFIUM_LOCK:
        doc = None
        try:
            import pypdfium2 as pdfium
            doc = pdfium.PdfDocument(str(pdf))
            if not 1 <= n <= len(doc):
                return []
            page = doc[n - 1]
            try:
                w, h = page.get_size()
                if w <= 0 or h <= 0:
                    return []
                return [
                    [
                        round(max(0.0, min(1.0, r[0])), 4),
                        round(max(0.0, min(1.0, r[1])), 4),
                        round(max(0.0, min(1.0, r[2])), 4),
                        round(max(0.0, min(1.0, r[3])), 4),
                    ]
                    for r in find_on_page(page, text)
                ]
            finally:
                page.close()
        except (ImportError, RuntimeError, ValueError, OSError):  # PdfiumError subclasses RuntimeError
            return []
        finally:
            if doc is not None:
                doc.close()

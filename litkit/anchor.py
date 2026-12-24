"""PDF anchors (pymupdf): where a passage of the extraction sits on its PDF page, as word-aligned rects.

Used by litdesk (desk/pdf.py: highlights) and by quotes.py (rects stored with a quote).
Reads papers/<slug>/source.pdf; writes nothing.
"""
import difflib, re, unicodedata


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


def _flags():
    import pymupdf
    return pymupdf.TEXT_DEHYPHENATE | pymupdf.TEXT_MEDIABOX_CLIP  # no TEXT_PRESERVE_LIGATURES: ﬁ -> fi


def find_on_page(page, text):
    """Rects (one per line) where `text` sits on a PDF page. Aligns word sequences, so ligatures
    (ﬁ), hyphenation, line breaks and punctuation differences between note and PDF do not matter."""
    import pymupdf
    q = [w for w in map(_word, plain_words(text or "")) if w]
    if not q:
        return []
    words = [(pymupdf.Rect(w[:4]), _word(w[4])) for w in page.get_text("words", flags=_flags())]
    words = [(r, w) for r, w in words if w]
    sm = difflib.SequenceMatcher(None, [w for _, w in words], q, autojunk=False)
    runs = [b for b in sm.get_matching_blocks() if b.size >= min(3, len(q))]
    if not runs:
        return []
    main = max(runs, key=lambda b: b.size)
    lo, hi = main.a - 2 * len(q), main.a + main.size + 2 * len(q)  # ignore stray matches elsewhere
    near_runs = [b for b in runs if lo <= b.a <= hi]
    if sum(b.size for b in near_runs) * 2 < len(q):
        return []
    lines = []
    for b in near_runs:
        for r, _ in words[b.a:b.a + b.size]:
            if lines and abs(lines[-1].y0 - r.y0) < 2 and -2 < r.x0 - lines[-1].x1 < 20:
                lines[-1] |= r
            else:
                lines.append(pymupdf.Rect(r))
    return lines


def page_rects(pdf, n, text):
    """[[x0, y0, x1, y1]] as fractions of page n (1-based) where `text` sits; [] when the words do not align
    (tables, two columns, a page break), the page does not exist, or the PDF cannot be read."""
    try:
        import pymupdf
        with pymupdf.open(pdf) as doc:
            if not 1 <= n <= len(doc):
                return []
            page = doc[n - 1]
            W, H = page.rect.width, page.rect.height
            if W <= 0 or H <= 0:
                return []
            mat = page.rotation_matrix
            return [
                [
                    round(max(0.0, min(1.0, rr.x0 / W)), 4),
                    round(max(0.0, min(1.0, rr.y0 / H)), 4),
                    round(max(0.0, min(1.0, rr.x1 / W)), 4),
                    round(max(0.0, min(1.0, rr.y1 / H)), 4),
                ]
                for r in find_on_page(page, text)
                for rr in (r * mat,)
            ]
    except (ImportError, RuntimeError, ValueError, OSError):  # pymupdf raises RuntimeError subclasses
        return []

"""Deterministic cleanup of the extracted page markdown (both extractors) before extract.py writes raw.md.

Fidelity first: wording and numbers never change, only layout artifacts go.
- Characters: ligatures (ﬁ ﬂ ﬀ ﬃ ﬄ ﬅ ﬆ) spelled out; Unicode hyphens (U+2010-2012, 2043) become "-"; soft hyphens and zero-width spaces
  dropped; no-break and thin spaces become spaces; runs of spaces inside a line become one; trailing spaces go (code fences keep theirs).
- Running headers and footers: a short paragraph among the first or last EDGE of a page whose text (case and
  markdown marks ignored) recurs there on at least MIN_PAGES pages and SHARE of pages 2..N is dropped: the same each
  time, or with a number that follows the page number; bare page numbers (first or last paragraph) alike; never a
  heading, caption or table. Page 1 loses only page numbers: naming reads its title block and dated lines.
- Hyphens at line ends: the PDF's text layer (`printed`) shows "data-\\ndriven"; the extractors join such words,
  even numbers ("datadriven", "pages 10-\\n20" -> "1020"), or leave "x- ray". The printed hyphen comes back where
  the word is a compound: the paper prints "data-driven" more often than "datadriven" elsewhere; or, with no such
  evidence, the parts say so (a number, a one-letter or all-caps first part, a capitalised second part after a
  lower-case or hyphenated first part, "state-of-the-", "end-" + "to-end"). A joined form the paper prints itself
  elsewhere is never changed; anything unclear stays as the extractor wrote it: "Git-\\nHub", "Java-\\nScript" and
  "Monte-\\nCarlo" are joined unless the paper prints "Monte-Carlo" elsewhere. "W- R" and a line-end hyphen left in
  the markdown follow the same rule.
- Paragraph reflow & float boundaries: spurious mid-paragraph single line breaks are unwrapped while preserving
  code fences, pipe tables, headings, list items, blockquotes, HTML comments, blank lines, and `[Table|Figure|Image ... — start/end]` delimiters.
Reads and writes nothing: `pages(texts, printed)` returns the cleaned page texts.
"""
import re
from collections import Counter

CHARS = str.maketrans({"ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl", "ﬅ": "st", "ﬆ": "st",
                       "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2043": "-", "\u00ad": None, "\u200b": None, "\u00a0": " ", "\u2009": " ", "\u202f": " "})
FENCE = re.compile(r"^\s*(```|~~~)")
EDGE, MIN_PAGES, SHARE, SHORT = 3, 3, 0.4, 15  # paragraphs at each end of a page; recurrence; at most SHORT words
PAGENO = re.compile(r"(?:page )?[-–—]? ?# ?[-–—]?(?: ?(?:/|of) ?#)?")  # "12", "- 12 -", "Page 3 of 12" (digits: #)
LINK = {"the", "of", "to", "and", "or", "in", "on", "by", "for", "a", "an", "as", "per", "vs"}  # state-of-the-art
BREAK = re.compile(r"(?<!\S)(\S*\w)-\n[ \t]*(\w\S*)")  # a word hyphenated at a line end
WORD = re.compile(r"\w+(?:-\w+)*")
FLOAT_START_RE = re.compile(r"^\[(?:Extended\s+Data\s+)?(Table|Figure|Image)[^\]]*\s—\sstart\]$")
FLOAT_END_RE = re.compile(r"^\[(?:Extended\s+Data\s+)?(Table|Figure|Image)[^\]]*\s—\send\]$")
_LIST_ITEM_RE = re.compile(r"^[ \t]*(?:[-*+•▪◦‣]\s+|(?:\d{1,3}[.)]|\(\d{1,3}\)|\[\d{1,3}\])\s+)")
_HEADING_MD_RE = re.compile(r"^[ \t]*#{1,6}\s")
_HR_RE = re.compile(r"^[ \t]*(?:[-*_][ \t]*){3,}$")
_NUM_HEADING_RE = re.compile(r"^(?:\d+(?:\.\d+)*\.?|[IVXL]+\.)\s+[A-Z][A-Za-z0-9\s:–—-]{1,75}$")
_CAPTION_START_RE = re.compile(
    r"^(?:Extended\s+Data\s+)?(?:Figure|Fig\.|Table|Tab\.)\s*(?:[A-Z]{0,2}\d+|[IVXL]+)\b\s*(?:[.:|–—]|-\s|$)",
    re.I,
)
_SENT_END_RE = re.compile(r"""[.!?:]["”’)\]]*$""")
_TAB_NUM_RE = re.compile(r"(?<![A-Za-z])\d+(?:[.,]\d+)?%?")
_TAB_MULTI_NUM_RE = re.compile(r"(?:(?<![A-Za-z])\d+(?:[.,]\d+)?%?|—|–)")
_TAB_VAL_END_RE = re.compile(r"(?:\d%?|—|–|\b(?:yes|no|n/a|true|false|none))\s*[\])%†‡*]*$", re.I)
_PROSE_MID_SENT_RE = re.compile(r"[a-z]{3,}[.!?]\s+[A-Z]")
_PROSE_END_WORD_RE = re.compile(
    r"\b(?:the|a|an|and|or|of|to|in|on|for|with|by|from|that|which|are|is|was|were)\s*$",
    re.I,
)
_SMALL_TITLE_WORDS = frozenset({
    "a", "an", "the", "and", "or", "but", "for", "nor", "on", "at", "to", "from", "by",
    "of", "in", "with", "via", "as", "vs", "vs.", "per", "et", "al.", "del", "de", "van", "von",
})


def wrap_float_block(kind: str, label: str, body: str) -> str:
    """Wrap a table, figure, or image block with unambiguous `[<label> — start]` / `[<label> — end]` delimiters."""
    k = str(kind or "").strip().lower()
    default_lbl = "Table" if k == "table" else ("Image" if k == "image" else "Figure")
    lbl = " ".join(str(label or "").split()).replace("[", "").replace("]", "")
    if not lbl:
        lbl = default_lbl
    elif not re.match(r"^(?:Extended\s+Data\s+)?(?:Table|Figure|Image)\b", lbl):
        lbl = f"{default_lbl} {lbl}"
    clean_body = str(body or "").strip()
    if clean_body:
        return f"[{lbl} — start]\n{clean_body}\n[{lbl} — end]"
    return f"[{lbl} — start]\n[{lbl} — end]"


def chars(text):
    """`text` with ligatures spelled out, invisible characters dropped and spaces inside lines collapsed."""
    out, fence = [], False
    for line in text.translate(CHARS).split("\n"):
        if FENCE.match(line):
            fence = not fence
        elif not fence:
            ind = len(line) - len(line.lstrip(" \t"))
            line = line[:ind] + re.sub(r"[ \t]{2,}", " ", line[ind:])
        out.append(line if fence else line.rstrip())
    return "\n".join(out)


def _candidates(ps):
    """{index: (key, numbers)} of a page's paragraphs that could be a running header or footer: short, among the
    first or last EDGE (a bare page number: first or last only), no heading, caption, table, comment or float delimiter.
    The key is the text with case, markdown marks and digits (#) ignored."""
    out, last = {}, len(ps) - 1
    for i in sorted(set(range(len(ps))[:EDGE]) | set(range(len(ps))[-EDGE:])):
        if any(FLOAT_START_RE.match(ln.strip()) or FLOAT_END_RE.match(ln.strip()) for ln in ps[i].splitlines()):
            continue
        text = " ".join(re.sub(r"[#*_`>]", " ", ps[i]).lower().split())
        key = re.sub(r"\d+", "#", text)
        if (text and len(text.split()) <= SHORT and not re.match(r"\s*(?:[|#]|<!--|[*_]*(?:fig|tab))", ps[i], re.I)
                and (i in (0, last) or not PAGENO.fullmatch(key))):
            nums = re.findall(r"\d+", text)
            if all(len(n) <= 100 for n in nums):
                out[i] = (key, tuple(int(n) for n in nums))
    return out


def _recurs(seen, n):
    """Is a key seen as [(page index, its numbers)] running? On at least MIN_PAGES and SHARE of the `n` pages after
    the first, with the same numbers each time or one that follows the page number ("Journal 12 (2026) 101")."""
    if len(seen) < max(MIN_PAGES, SHARE * n) or len({len(ns) for _, ns in seen}) > 1:
        return False
    return len({ns for _, ns in seen}) == 1 or any(len({ns[j] - p for p, ns in seen}) == 1 for j in range(len(seen[0][1])))


def running(texts):
    """The page texts without running headers, footers and page numbers (module doc)."""
    pages = [[p for p in re.split(r"\n\s*\n", t) if p.strip()] for t in texts]
    cands, seen = [_candidates(ps) for ps in pages], {}
    for no, c in enumerate(cands[1:], 1):
        for key, ns in dict(c.values()).items():
            seen.setdefault(key, []).append((no, ns))
    run = {k for k, v in seen.items() if _recurs(v, len(pages) - 1)}
    return ["\n\n".join(p for i, p in enumerate(ps) if not (i in c and c[i][0] in run and (no or PAGENO.fullmatch(c[i][0]))))
            for no, (ps, c) in enumerate(zip(pages, cands))]


def vocabulary(texts):
    """How often each word (lowercase) is printed outside line-end hyphenations; a hyphenated word also counts its
    parts and neighbouring pairs ("semi-supervised-learning": semi, supervised, ..., semi-supervised, ...)."""
    c = Counter()
    for w in WORD.findall(BREAK.sub(" ", "\n".join(texts).translate(CHARS)).lower()):
        parts = w.split("-")
        c.update([w] + (parts + [f"{a}-{b}" for a, b in zip(parts, parts[1:])] if len(parts) > 1 else []))
    return c


def compound(w, nxt, vocab):
    """Is the line-end hyphen of `w`-\\n`nxt` part of a compound ("data-driven"), not a split word ("evalu-ation")?"""
    left, right = re.search(r"[^\W\d_]*$", w).group(), re.match(r"\w*", nxt).group()
    h, j = vocab[f"{left}-{right}".lower()], vocab[(left + right).lower()]
    if left and right and h != j:
        return h > j
    # "Git-\nHub" (GitHub) and "Monte-\nCarlo", "RoBERTa-\nLarge" (hyphenated) look alike: without the paper's own
    # spelling elsewhere (above), a capitalised right part keeps the printed hyphen
    return (not left or not right or right[0].isdigit() or len(left) == 1
            or (left.isupper() and not right.isupper()) or (right[0].isupper() and not right.isupper())
            or ("-" in w and left.lower() in LINK) or nxt[len(right):].startswith("-"))


def repairs(printed, vocab):
    """{as an extractor wrote it: as printed} for the words the PDF hyphenates at a line end: "datadriven" and
    "data- driven" -> "data-driven" (a compound the paper never prints joined), "evalu- ation" -> "evaluation"."""
    text = "\n".join(printed).translate(CHARS)
    flat, out = " ".join(BREAK.sub(" ", text).split()), {}
    for m in BREAK.finditer(text):
        w, nxt = re.sub(r"^\W+", "", m.group(1)), m.group(2)
        right = re.match(r"\w*", nxt).group()
        joined, spaced = w + right, f"{w}- {right}"
        if not w or not right:
            continue
        if compound(w, nxt, vocab):
            out |= {} if vocab[joined.lower()] else {joined: f"{w}-{right}"}
            out |= {} if spaced in flat else {spaced: f"{w}-{right}"}
        elif spaced not in flat:  # "pre- and post-" printed elsewhere: such a space is real
            out[spaced] = joined
    return out


def _is_atomic_line(line: str) -> bool:
    s = line.strip()
    return (
        not s
        or bool(FENCE.match(line))
        or s.startswith("|")
        or bool(_HEADING_MD_RE.match(line))
        or s.startswith("<!--")
        or s.endswith("-->")
        or bool(FLOAT_START_RE.match(s))
        or bool(FLOAT_END_RE.match(s))
        or bool(_HR_RE.match(line))
        or s.startswith(">")
    )


def _starts_new_block(line: str) -> bool:
    s = line.strip()
    return bool(_LIST_ITEM_RE.match(line) or _CAPTION_START_RE.match(s) or _NUM_HEADING_RE.match(s))


_BIB_OR_SECTION_HEAD_RE = re.compile(
    r"^(?:Proceedings\s+of|Journal\s+of|Transactions\s+on|International\s+Conference|"
    r"Conference\s+on|Symposium\s+on|Workshop\s+on|Accepted\s+(?:at|to|in)|Published\s+in|"
    r"DOI:|arXiv:|Appendix(?:\s+[A-Z0-9]+)?\b|"
    r"(?:Abstract|Introduction|Background|Related\s+Work|Methods?|Methodology|Results?|"
    r"Discussion|Conclusions?|References|Reference\s+List|Bibliography|"
    r"Literatur(?:verzeichnis|angaben)?|Acknowledgm?ents?)\b)",
    re.I,
)


def _is_heading_like(line: str) -> bool:
    s = line.strip()
    if not s or len(s) > 120:
        return False
    if _NUM_HEADING_RE.match(s) and not s.endswith((".", ",", ";")):
        return True
    if _BIB_OR_SECTION_HEAD_RE.match(s) and len(s.split()) <= 16 and not s.endswith((".", ",", ";", "-", "—")):
        return True
    if len(s) > 75:
        return False
    if s.endswith((",", ";", "-", "—")):
        return False
    if _SENT_END_RE.search(s):
        return s.endswith(":") and len(s.split()) <= 3
    letters = [c for c in s if c.isalpha()]
    if len(letters) >= 2 and s == s.upper():
        return True
    words = s.split()
    if 1 <= len(words) <= 9:
        has_upper = False
        for raw_w in words:
            w = raw_w.strip("()[]{}.,:;\"'“”‘’*†‡")
            if not w:
                continue
            if w.lower() in _SMALL_TITLE_WORDS:
                continue
            if w[0].isupper():
                has_upper = True
                continue
            if w[0].isdigit():
                continue
            return False
        return has_upper
    return False


def is_compact_tabular_block(para: str) -> bool:
    """True when `para` looks like a compact table body (pipe table or short numeric/columnar rows)."""
    lines = [ln.strip() for ln in para.splitlines() if ln.strip()]
    if not lines:
        return False
    if all(ln.startswith("|") for ln in lines):
        return True
    if len(lines) < 2 or len(lines) > 40:
        return False
    if (
        _CAPTION_START_RE.match(lines[0])
        or lines[0].startswith(("#", ">", "<!--"))
        or FENCE.match(lines[0])
        or FLOAT_START_RE.match(lines[0])
        or FLOAT_END_RE.match(lines[0])
        or any(_LIST_ITEM_RE.match(ln) for ln in lines)
    ):
        return False
    lengths = [len(ln) for ln in lines]
    if max(lengths) > 140 or (sum(lengths) / len(lines)) > 90:
        return False
    if any(_PROSE_MID_SENT_RE.search(ln) for ln in lines):
        return False
    if any(_SENT_END_RE.search(ln) for ln in lines):
        return False
    tok_counts = [len(ln.split()) for ln in lines]
    if sum(1 for c in tok_counts if c <= 12) * 2 < len(lines):
        return False
    digit_lines = sum(1 for ln in lines if _TAB_NUM_RE.search(ln))
    if digit_lines < 2:
        return False
    val_end_lines = sum(1 for ln in lines if _TAB_VAL_END_RE.search(ln))
    avg_tokens = sum(tok_counts) / len(lines)
    if val_end_lines < 2 and any(_PROSE_END_WORD_RE.search(ln) for ln in lines):
        return False
    multi_num_lines = sum(1 for ln in lines if len(_TAB_MULTI_NUM_RE.findall(ln)) >= 2)
    if multi_num_lines * 2 >= len(lines) and (val_end_lines >= 2 or avg_tokens <= 7):
        return True
    if len(lines) >= 3 and max(tok_counts) <= 10 and (val_end_lines >= 2 or avg_tokens <= 6):
        return True
    if len(lines) == 2 and digit_lines == 2 and val_end_lines == 2 and max(tok_counts) <= 8:
        return True
    return False


def _reflow_paragraph(lines: list[str]) -> list[str]:
    """Reflow a single contiguous non-atomic paragraph while preserving headings, lists, and compact tables."""
    if not lines:
        return []
    if is_compact_tabular_block("\n".join(lines)):
        return list(lines)
    out: list[str] = []
    prev_raw: str | None = None
    prev_merged = False
    for line in lines:
        s = line.strip()
        if prev_raw is None or _starts_new_block(line):
            out.append(line)
            prev_raw = line
            prev_merged = False
            continue
        prev_s = prev_raw.strip()
        prev_ind = len(prev_raw) - len(prev_raw.lstrip(" \t"))
        cur_ind = len(line) - len(line.lstrip(" \t"))
        keep_break = (
            (not prev_merged and _is_heading_like(prev_raw) and not s[0].islower())
            or (bool(_SENT_END_RE.search(prev_s)) and (cur_ind > prev_ind + 1 or _is_heading_like(line)))
        )
        if keep_break:
            out.append(line)
            prev_raw = line
            prev_merged = False
        else:
            out[-1] = out[-1].rstrip() + " " + s
            prev_raw = line
            prev_merged = True
    return out


def reflow(text: str) -> str:
    """Unwrap spurious mid-paragraph single line breaks into spaces while preserving structural markdown."""
    out: list[str] = []
    buf: list[str] = []
    fence = False
    in_table_float = False

    def _flush() -> None:
        if buf:
            out.extend(_reflow_paragraph(buf))
            buf.clear()

    for line in text.split("\n"):
        if FENCE.match(line):
            _flush()
            fence = not fence
            out.append(line)
            continue
        if fence:
            out.append(line)
            continue
        s = line.strip()
        m_start = FLOAT_START_RE.match(s)
        if m_start and m_start.group(1) == "Table":
            _flush()
            in_table_float = True
            out.append(line)
            continue
        m_end = FLOAT_END_RE.match(s)
        if m_end and m_end.group(1) == "Table":
            _flush()
            in_table_float = False
            out.append(line)
            continue
        if in_table_float:
            out.append(line)
            continue
        if _is_atomic_line(line):
            _flush()
            out.append(line)
            continue
        buf.append(line)
    _flush()
    return "\n".join(out)


def pages(texts, printed=None):
    """The cleaned page texts (module doc). `printed`: the PDF's text layer per page (e.g. pypdfium2 text extraction),
    the evidence for line-end hyphens; without it the texts' own words are."""
    texts = running([chars(t) for t in texts])
    vocab = vocabulary(printed if printed is not None else texts)
    fix = repairs(printed or [], vocab)
    rx = re.compile(r"(?<![\w-])(?:" + "|".join(map(re.escape, sorted(fix, key=len, reverse=True))) + r")(?!\w)")
    out = []
    for t in texts:
        t = BREAK.sub(lambda m: m.group(1) + "-" * compound(m.group(1), m.group(2), vocab) + m.group(2), t)
        t = rx.sub(lambda m: fix[m.group()], t) if fix else t
        out.append(reflow(t))
    return out

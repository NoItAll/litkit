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
    first or last EDGE (a bare page number: first or last only), no heading, caption, table or comment. The key is
    the text with case, markdown marks and digits (#) ignored."""
    out, last = {}, len(ps) - 1
    for i in sorted(set(range(len(ps))[:EDGE]) | set(range(len(ps))[-EDGE:])):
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
        out.append(rx.sub(lambda m: fix[m.group()], t) if fix else t)
    return out

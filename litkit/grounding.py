"""Grounding: is a text the paper's own words, where is it, and does a claim stay within what it cites?

Pure text functions; services/knowledge.py passes them raw.md, tables/*.md and captions. remote_embeds/sanitize_gfm:
detects and sanitizes content Markdown viewers would auto-load (remote/reference images, loading HTML
tags/attributes, MathJax CSS/require macros, and non-code drawn fences like Mermaid).
"""
import html, re, unicodedata

PAGE = re.compile(r"<!-- (?:page|line) (\d+) -->")  # line: a transcript's unit starts at that line (transcript.py)
LIST = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s")
QUOTES = str.maketrans({"‘": "'", "’": "'", "“": '"', "”": '"', "–": "-", "—": "-", "−": "-", "­": None,
                       "\u2060": None})  # a word joiner: neutralize()
# what only matching folds (fold): other quotation marks and hyphens, which norm() must leave alone as ids hash it; an
# em-dash reads as a spaced dash, so a quote may end or start at one ("we studied—but": never a hyphenated word)
FOLDS = QUOTES | str.maketrans({"—": " - ", "‚": "'", "‹": "'", "›": "'", "„": '"', "«": '"', "»": '"', "‐": "-", "‑": "-",
                                "‒": "-", "⁃": "-"})
HYPHEN = "-\u2010\u2011\u2012\u2043"  # NFKC turns U+2011 into U+2010 only
# superscript/subscript letters (ª º ⁿ): NFKC would make them plain letters, "ª95" a label like "P95"; a space instead
SUPERS = str.maketrans({chr(i): " " for i in range(0x80, 0x3200)
                        if unicodedata.decomposition(chr(i)).startswith(("<super>", "<sub>"))
                        and unicodedata.normalize("NFKC", chr(i)).isalpha()})
# a claim's number, not the digits of a label ("P1", "H2", "P1,5"): after a digit, a visible Latin, Greek or Cyrillic
# letter or a digit and separator it does not count; after any other character it does (a filler, ʼ, · or a mark hides
# nothing). A source's numbers count after a letter too: extraction glues words ("fell to12%"). Both keep a leading "."
# (".45", "p < .001") and a sign ("-", "−") unless a letter or digit comes before it ("5-10", "COVID-19": no sign).
LETTER = "A-Za-zÀ-ÖØ-öø-ɏͰ-ϿЀ-ӿḀ-ỿ"
SIGNED = rf"(?:(?<![\d{LETTER}])-(?=\.?\d))?(?:(?<![\d{LETTER}])\.(?=\d))?\d+(?:[.,]\d+)*"
NUM = re.compile(rf"(?<![\d{LETTER}])(?<!\d[.,]){SIGNED}")
SRC_NUM = re.compile(rf"(?<!\d)(?<!\d[.,])(?:(?:(?<=[=(\[:<>] )|^)- (?=\.?\d))?{SIGNED}")  # PDFs space a sign: "β = − 0.21"
STOP = set("""that this with from were have been their there which these those than then into also more most
other such only over about after before between both each very when where while they them what will would
could should does using used based show shows shown paper study work""".split())


def norm(text, lines=False, fold=False):
    """Forgive layout (line wraps, hyphenation, emphasis marks), never wording or numbers. `lines`: a transcript's
    text (lined), where a hyphen at a line end is speech ("the first day-"), never hyphenation. This form is what ids
    hash (blocks, quotes, items, findings) and never changes; `fold` (see fold()) is for matching only."""
    text = unicodedata.normalize("NFKC", text).replace("­", "")
    text = re.sub(r"<!--.*?-->", " ", text, flags=re.S)
    if not lines:
        text = re.sub(rf"(?<=[^\W\d])[{HYPHEN if fold else '-'}][ \t]*\n\s*(?=[^\W\d])", "", text)  # hyphen-\nation
    text = re.sub(r"[*`]|(?<!\w)_+|_+(?!\w)" if fold else r"[*`]|(?<!\w)_|_(?!\w)", "", text)
    text = text.translate(FOLDS if fold else QUOTES)
    return " ".join(text.split()).lower()


def fold(text, lines=False):
    """norm() for matching, never for ids: Unicode hyphens (‐ ‑ ‒ ⁃) and German/French quotation marks („ « ‹ …) read
    like their ASCII forms. A text matches if its fold occurs in the fold of the source."""
    return norm(text, lines, True)


def num_key(n):
    """A number's value as written: a "," followed by exactly 3 digits is a thousands separator and goes ("1,204" =
    "1204"; never after a lone 0: "0,001" = "0.001"), any other "," is a decimal point ("5,9" = "5.9"), a "." always
    is ("1.204" ≠ "1,204"), a leading one reads as "0." (".45" = "0.45"); the sign stays. Digits are never dropped."""
    return re.sub(r"^(-?)\.", r"\g<1>0.", re.sub(r"(?<!(?<!\d)0),(?=\d{3}(?!\d))", "", n.replace(" ", "")).replace(",", "."))


def has_num(k, have):
    """Is a claim's number (num_key `k`) among a source's (`have`)? A signed one needs the same sign, an unsigned one
    may match either ("fell by 0.3" for "-0.3")."""
    return k in have or k[:1] != "-" and "-" + k in have


def find(hay, q, start=0):
    """Offset of the first word-bounded occurrence of normalised `q` in normalised `hay` (from `start`), or -1: a
    match never cuts a word or number in half (5.1 inside 15.1, 5.1 inside -5.1, 45 inside .45, .5 inside 12.5,
    "significant" or "-significant" inside "non-significant": a hyphen between letters joins a word; fold() spaces an
    em-dash, so it never joins)."""
    if not q:
        return -1
    i, n = hay.find(q, start), len(q)
    while i >= 0:
        first, last = hay[i], hay[i + n - 1]
        pre, post = hay[max(i - 2, 0):i], hay[i + n:i + n + 2]  # the two characters before / after the match
        after_first = hay[i + 1:i + 2]
        before_last = hay[i + n - 2:i + n - 1] if i + n >= 2 else ""
        dash = pre[-1:] == "-" and (pre[-2:-1].isalpha() or first.isdigit() and not pre[-2:-1].isalnum())
        cut_left = (
            first.isalnum() and bool(pre) and (
                pre[-1].isalnum() or dash or bool(re.search(r"\d[.,]$", pre)) or (first.isdigit() and pre[-1:] == ".")
            )
            or first in ".," and after_first.isdigit() and (
                pre[-1:].isdigit() or first == "." and pre[-1:] == "-" and not pre[-2:-1].isalnum()
            )
            or first == "-" and pre[-1:].isalnum() and after_first.isalnum()
        )
        cut_right = (
            last.isalnum() and bool(post) and (post[0].isalnum() or bool(re.match(r"[.,]\d|-[^\W\d_]", post)))
            or last in ".," and before_last.isdigit() and post[:1].isdigit()
            or last == "-" and before_last.isalnum() and post[:1].isalnum()
        )
        if not (cut_left or cut_right):
            return i
        i = hay.find(q, i + 1)
    return -1


def _words(t):
    """Content words of normalised text: longer than 3 letters, no stopwords, crude plural folding."""
    return {w[:-1] if w.endswith("s") and not w.endswith("ss") else w
            for w in re.findall(r"[^\W\d_]{4,}", t) if w not in STOP}


def support(text, sources):
    """Problems of `text` (a claim) against `sources` (the paper's own words it cites: blocks, captions,
    tables; never AI descriptions), [] if none. Links/cites in `text` are ignored. Every number and
    every "quoted span" (3+ words) must occur in a source, and text must share a content word."""
    t_raw = LIST.sub("", re.sub(r"\[\[[^\]]*\]\]|\[@[^\]]*\]|(?<!\S)\^[\w-]+", " ", text).strip(), count=1)
    t_num = fold(t_raw.translate(SUPERS))
    t = fold(t_raw)
    src_num = [fold(s.translate(SUPERS)) for s in sources if s]
    src = [fold(s) for s in sources if s]
    have = {num_key(n) for s in src_num for n in SRC_NUM.findall(s)}  # whole numbers only: 4.8 is not in 74.8
    out = [f"number {n} not in the cited source" for n in dict.fromkeys(NUM.findall(t_num)) if not has_num(num_key(n), have)]
    for q in re.findall(r'"([^"]+)"', t):
        parts = [p.strip(" .,;:") for p in re.split(r"\[?\.\.\.\]?", q)]  # elisions: each part must occur
        if len(q.split()) >= 3 and not all(any(find(s, p) >= 0 for s in src) for p in parts if p):
            out.append(f'quoted text not in the cited source: "{q.strip()}"')
    if (w := _words(t)) and not w & {x for s in src for x in _words(s)}:
        out.append("shares no content words with the cited source")
    return out


# Content a Markdown viewer would auto-load (remote_embeds):
# remote or reference-style images, loading HTML tags/attributes, MathJax \style/\bbox/\mmlToken/\require,
# and non-code drawn fences (e.g. mermaid). Clickable plain links [x](https://...) are fine.
IMAGE = re.compile(r"!\[(?:[^\[\]\\]|\\.|\[(?:[^\[\]\\]|\\.)*\])*\]\(\s*(<[^<>\n]*>|[^\s)]*)", re.S)
MD_LINK = re.compile(r"\]\(\s*(<[^<>\n]*>|[^\s)]*)", re.S)
REF_LINK = re.compile(
    r"^[ \t]*(?:(?:>|[-*+]|\d+[.)])[ \t]*)*\[(?:[^\[\]\\]|\\.)+\]:[ \t]*(?:\r?\n[ \t>]*)?(<[^<>\r\n]*>|[^\s]+)",
    re.M,
)
AUTOLINK = re.compile(r"<([^<>\s\r\n][^<>\r\n]*)>")
LOADS = re.compile(r"<(?:img|image|picture|source|svg|video|audio|track|iframe|frame|object|embed|link|script|style"
                   r"|meta|base|form)(?![^\s/>])", re.I)
ATTR = re.compile(
    r"(?<![\w-])(src|srcset|background|poster|lowsrc|dynsrc|ping|formaction|xlink:href|on[a-z]{3,}|style|href)[ \t\r\n\f]*=",
    re.I,
)
ATTR_VAL = re.compile(r"""[ \t\r\n\f]*("[^"]*(?:"|$)|'[^']*(?:'|$)|[^ \t\r\n\f>]*)""")
CSS = re.compile(r"\\|@import|(?:url|src|image|image-set|cross-fade|element)\s*\(", re.I)
HREF_BAD = re.compile(r"^(?:javascript|vbscript|data):", re.I)
TEX = re.compile(
    r"(?<!\\)(\\+)(?:style|bbox|mmltoken|require|href|url|htmlstyle|htmlclass|htmlid|htmldata|includegraphics|csname|class|cssid|unicode|input)(?![a-z])",
    re.I,
)
FENCE = re.compile(r"(?:`{3,}|~{3,})([^`\r\n]*)")
PLAIN = re.compile(r"[ \t]*(\S*)(?:[ \t].*)?")
CODE = set("""text txt plain python py python3 ipython pycon r julia matlab octave stata sas spss sql bash sh shell zsh
console powershell js javascript jsx ts typescript tsx json yaml yml toml xml html css scss md markdown latex tex bibtex
bib c cpp c++ cs csharp java kotlin scala swift go rust ruby perl php lua haskell ocaml elixir erlang clojure lisp scheme
stan fortran diff ini dockerfile makefile""".split()) | {""}
WJ = "\u2060"


def _remote(target):
    """Is a link target, once Markdown unescapes it, anything but a relative path (scheme, //, /, \\)?"""
    t = html.unescape(re.sub(r"\\([!-/:-@\[-`{-~])", r"\1", target.strip("<>")))
    return bool(re.match(r"[a-z][a-z0-9+.-]*:|[/\\]", re.sub(r"[\x00-\x20\x7f\"']", "", t), re.I))


def _bad_href(target):
    t = html.unescape(re.sub(r"\\([!-/:-@\[-`{-~])", r"\1", target.strip("<>\"'")))
    return bool(HREF_BAD.match(re.sub(r"[\x00-\x20\x7f]+", "", t)))


def _plain(info):
    """Does a fence with this info string show as plain code?"""
    return bool(m := PLAIN.fullmatch(info)) and m.group(1).lower() in CODE


def _tag_mask(text):
    """Return a bytearray of HTML5 start-tag state bits inside `<[a-z]...>` (strictly O(N)).

    Bits: 1=TAG_NAME, 2=BEFORE_NAME, 4=IN_NAME, 8=AFTER_NAME, 16=AFTER_EQ, 32=IN_UNQUOTED, 64=IN_DQ, 128=IN_SQ.
    """
    n = len(text)
    mask = bytearray(n)
    ws = " \t\r\n\f"
    for m in re.finditer(r"<[a-z]", text, re.I):
        i, state = m.start() + 1, 1
        while i < n:
            if mask[i] & state:
                break
            mask[i] |= state
            ch = text[i]
            if state == 1:  # TAG_NAME
                if ch in ws or ch == "/":
                    state = 2
                elif ch == ">":
                    break
            elif state == 2:  # BEFORE_NAME
                if ch == ">":
                    break
                if ch not in ws and ch != "/":
                    state = 4
            elif state == 4:  # IN_NAME
                if ch == "=":
                    state = 16
                elif ch in ws:
                    state = 8
                elif ch == "/":
                    state = 2
                elif ch == ">":
                    break
            elif state == 8:  # AFTER_NAME
                if ch == "=":
                    state = 16
                elif ch == "/":
                    state = 2
                elif ch == ">":
                    break
                elif ch not in ws:
                    state = 4
            elif state == 16:  # AFTER_EQ
                if ch == '"':
                    state = 64
                elif ch == "'":
                    state = 128
                elif ch == ">":
                    break
                elif ch not in ws:
                    state = 32
            elif state == 32:  # IN_UNQUOTED
                if ch in ws:
                    state = 2
                elif ch == ">":
                    break
            elif state == 64:  # IN_DQ
                if ch == '"':
                    state = 2
            else:  # 128: IN_SQ
                if ch == "'":
                    state = 2
            i += 1
    return mask


def _attr_hits(text, tags):
    """Offsets of dangerous HTML attributes (loading attrs, event handlers, CSS url/@import, dangerous hrefs)."""
    if not tags:
        return []
    mask = _tag_mask(text)
    hits: list[int] = []
    for m in ATTR.finditer(text, tags[0] + 2):
        if not (mask[m.start()] & (2 | 4 | 8)):
            continue
        name = m.group(1).lower()
        if name == "style":
            val = ATTR_VAL.match(text, m.end()).group(1)
            if CSS.search(html.unescape(val)):
                hits.append(m.start())
        elif name == "href":
            val = ATTR_VAL.match(text, m.end()).group(1)
            cleaned = re.sub(r"[\x00-\x20\x7f]+", "", html.unescape(val.strip("\"'")))
            if HREF_BAD.match(cleaned):
                hits.append(m.start())
        else:
            hits.append(m.start())
    return hits


def _embeds(text, drawn=True):
    """([offsets to report], [offsets of characters to neutralize]) for portable GFM/HTML/MathJax/Mermaid."""
    shown = [p for p in (m.start() for m in re.finditer(r"!\[", text))
             if not (m := IMAGE.match(text, p)) or _remote(m.group(1))]
    md_bad = [m.start(1) for m in MD_LINK.finditer(text) if _bad_href(m.group(1))]
    ref_bad = [m.start(1) for m in REF_LINK.finditer(text) if _bad_href(m.group(1))]
    auto_bad = [m.start() for m in AUTOLINK.finditer(text) if _bad_href(m.group(1))]
    tags = [m.start() for m in re.finditer(r"<[a-z]", text, re.I)]
    attrs = _attr_hits(text, tags)
    loads = [p for p in tags if LOADS.match(text, p)]
    tex = [m.end(1) - 1 for m in TEX.finditer(text) if len(m.group(1)) % 2]
    fence = [(m.start(1) - 1,) * 2 for m in FENCE.finditer(text) if not _plain(m.group(1))] if drawn else []
    last = max(attrs, default=-1)
    return (sorted(shown + md_bad + ref_bad + auto_bad + attrs + loads + tex + [r for r, _ in fence]),
            sorted({*shown, *md_bad, *ref_bad, *auto_bad, *loads, *tex, *(w for _, w in fence), *(p for p in tags if p < last)}))


def remote_embeds(text, drawn=True):
    """[(line, excerpt)] of auto-loading GFM/HTML/MathJax/Mermaid embeds, first hit per line."""
    out, line, at = [], 1, 0
    for p in _embeds(text, drawn)[0]:
        line, at = line + text.count("\n", at, p), p
        if not out or out[-1][0] != line:
            out.append((line, " ".join(text[p:p + 80].split())[:60]))
    return out


def sanitize_gfm(text):
    """Sanitize assembled Markdown exports cleanly without invisible word joiners so remote_embeds() == []."""
    out = text
    for _ in range(4):
        prev = out
        # 1. Strip any run of '!' before '[' unless it starts a single-bang relative inline image
        parts, at = [], 0
        for m in re.finditer(r"(?<!!)!+\[", out):
            bang_pos = m.end() - 2  # position of the final '!' directly before '['
            im = IMAGE.match(out, bang_pos)
            if im and not _remote(im.group(1)):
                # Keep exactly one '!' for safe relative inline images, stripping any extra leading '!'
                parts.extend((out[at:m.start()], "!["))
            else:
                parts.extend((out[at:m.start()], "["))
            at = m.end()
        out = "".join(parts) + out[at:]
        # 1b. Neutralize javascript:/vbscript:/data: Markdown inline links, reference definitions, and autolinks
        out = MD_LINK.sub(
            lambda m: (m.group(0)[:m.start(1) - m.start()] + "#" + m.group(0)[m.end(1) - m.start():])
            if _bad_href(m.group(1)) else m.group(0),
            out,
        )
        out = REF_LINK.sub(
            lambda m: (m.group(0)[:m.start(1) - m.start()] + "#" + m.group(0)[m.end(1) - m.start():])
            if _bad_href(m.group(1)) else m.group(0),
            out,
        )
        out = AUTOLINK.sub(
            lambda m: f"&lt;{m.group(1)}&gt;" if _bad_href(m.group(1)) else m.group(0),
            out,
        )
        # 2. Downgrade non-code fences (e.g. ```mermaid) to ```text
        out = FENCE.sub(lambda m: m.group(0) if _plain(m.group(1)) else m.group(0)[:m.start(1) - m.start()] + "text", out)
        # 3. Escape raw HTML loading tags and tags preceding dangerous attributes
        tags = [m.start() for m in re.finditer(r"<[a-z]", out, re.I)]
        attrs = _attr_hits(out, tags)
        last_attr = max(attrs, default=-1)
        esc_pos = {p for p in tags if LOADS.match(out, p) or p < last_attr}
        if esc_pos:
            buf, at = [], 0
            for p in sorted(esc_pos):
                buf.extend((out[at:p], "&lt;"))
                at = p + 1
            out = "".join(buf) + out[at:]
        # 4. Neutralize MathJax \style/\bbox/\mmlToken/\require macros
        out = TEX.sub(lambda m: ("\\" + m.group(0)) if len(m.group(1)) % 2 else m.group(0), out)
        if out == prev or not remote_embeds(out):
            break
    return out

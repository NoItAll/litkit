"""Pure-Python deterministic citation parser: bibliography splitting, marker extraction, and sentence/quote pairing."""
from __future__ import annotations

import re
import unicodedata
from collections import defaultdict
from typing import Any

from .. import grounding
from ._common import LATIN_FOLD, norm_doi

_BIB_HEADING_RE = re.compile(
    r"^\s*(?:#{1,4}\s*)?(?:\d+(?:\.\d+)*\.?\s+)?"
    r"(?:references(?:\s+and\s+notes)?|bibliography|works\s+cited|literature(?:\s+cited)?|"
    r"literatur(?:verzeichnis)?|quellen(?:verzeichnis)?)\s*$",
    re.I | re.M,
)

_POST_BIB_HEADING_RE = re.compile(
    r"^\s*(?:"
    r"#{1,4}\s+(?:[A-Z]\.?\s+|\d+(?:\.\d+)*\.?\s+)?"
    r"(?:appendi(?:x|ces)|anhang|anhänge|supplementary(?:\s+materials?)?|supplement|"
    r"acknowledg(?:e)?ments?|danksagung|declaration|eidesstattliche\s+erklärung|"
    r"list\s+of\s+(?:figures|tables|abbreviations)|abbildungsverzeichnis|tabellenverzeichnis)\b.*|"
    r"(?:[A-Z]\.?\s+|\d+(?:\.\d+)*\.?\s+)?(?:appendi(?:x|ces)|anhang|anhänge)"
    r"(?:\s+[A-Z0-9]+)?(?:\s*[:\-–—]\s*\S.{0,80})?"
    r")\s*$",
    re.I | re.M,
)

# Numbered bracket citations: [12], [1, 3-5], [2; 4]
_NUM_CITE_RE = re.compile(r"\[(\s*\d+(?:\s*(?:[-–—]|,|;)\s*\d+)*\s*)\]")

# Author-year building blocks (bounded quantifiers to avoid ReDoS)
_LU = "".join(chr(c) for c in (*range(0x0041, 0x0250), *range(0x1E00, 0x1F00)) if chr(c).isupper())
_LETTER = r"[^\W\d_]"
_ARXIV_ID_RE = re.compile(r"\barxiv\s*:\s*\d{4}\.\d{4,5}(?:v\d+)?\b", re.I)
_PARTICLE = r"(?:van|von|de|del|der|den|la|le|da|di|du|dos|das)"
_SURNAME = (
    rf"(?:{_PARTICLE}\s+){{0,2}}"
    rf"[{_LU}](?:{_LETTER}|['’-])+"
    rf"(?:\s+{_PARTICLE}\s+[{_LU}](?:{_LETTER}|['’-])+){{0,2}}"
)
_AUTHOR_LIST = (
    rf"{_SURNAME}"
    rf"(?:"
    rf"\s+et\s+al\.?"
    rf"|(?:,\s*{_SURNAME}){{0,6}}(?:,?\s*(?:&|and|und)\s+{_SURNAME})"
    rf")?"
)
_YEAR_TOKEN = r"(?:19|20)\d{2}[a-z]?"
_YEAR_LIST = rf"{_YEAR_TOKEN}(?:\s*,\s*(?:{_YEAR_TOKEN}|[a-f](?=\s*(?:[,;)]|$)))){{0,8}}"

# Author-year parenthetical citations: (Müller, 2021), (Smith, Jones, & Brown, 2020), (Smith, 2019, 2020)
_PAREN_BLOCK_RE = re.compile(r"\(([^()]{4,220})\)")
_AUTHOR_YEAR_SEG_RE = re.compile(
    r"(?:(?i:see(?:\s+also)?|cf\.?|e\.g\.?,?|vgl\.?|siehe(?:\s+auch)?|z\.?\s*b\.?,?|cited\s+in|adapted\s+from)\s+){0,2}"
    rf"({_AUTHOR_LIST})"
    rf"(?:,\s*|\s+)({_YEAR_LIST})"
)
# Narrative author-year citations: Müller (2021), Smith et al. (2019, 2020), Smith (2020; see also Jones, 2019)
_NARRATIVE_CITE_RE = re.compile(
    rf"\b({_AUTHOR_LIST})"
    rf"\s*\(({_YEAR_LIST})([^()]{{0,220}})\)"
)

_DOI_RE = re.compile(r"\b(10\.\d{4,9}/[^\s\"'<>\]\)]+)", re.I)
_norm_doi = norm_doi
_YEAR_RE = re.compile(r"\b((?:19|20)\d{2})([a-z])?\b")
_NUM_SIGNAL_RE = re.compile(
    r"(?:\b\d+(?:[.,]\d+)?\s*%|\bp\s*[<=>≤≥]\s*0?\.\d+|\b[nN]\s*=\s*\d+|\b(?:r|d|g|β|beta|OR|HR|CI|SD|M)\s*=\s*-?\d|\b\d+(?:[.,]\d+)?\s*(?:times|fold|points|hours|days|months|years|participants|patients|students|interviews))",
    re.I,
)
_QUOTE_RE = re.compile(
    r'"([^"\n]{18,400})"'
    r'|“([^”\n]{18,400})”'
    r'|„([^“”\n]{18,400})[“”]'
    r'|«([^»\n]{18,400})»'
)
_CLAUSE_BREAK_RE = re.compile(
    r"[;]|\b(?:while|whereas|although|though|but|however|yet|contrasting|unlike|"
    r"während|aber|jedoch|hingegen|dagegen)\b",
    re.I,
)
_KEY_SECTION_RE = re.compile(
    r"\b(?:method|methodology|methodik|design|result|finding|ergebnis|discussion|diskussion|"
    r"hypothesis|hypothesen|research\s+question|forschungsfrage|analysis|analyse|conclusion|fazit)\b",
    re.I,
)
_NUM_BIB_ENTRY_RE = re.compile(r"^\s*(?:[-*•]\s+)?(?:\[(\d+)\]|(\d+)\.)\s+(.+)$")
_STOP_TITLE = frozenset({
    "the", "and", "for", "with", "from", "that", "this", "into", "over", "about", "using", "study",
    "der", "die", "das", "und", "eine", "einer", "einem", "einen", "von", "mit", "für", "auf", "zur", "zum",
})
_NON_AUTHOR_WORDS = frozenset({
    # Months (EN/DE + abbreviations)
    "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
    "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
    "januar", "februar", "marz", "mai", "juni", "juli", "oktober", "dezember",
    # Prepositions, conjunctions, temporal & intro words (EN/DE)
    "in", "on", "at", "by", "for", "from", "since", "during", "before", "after", "until", "till", "between",
    "through", "throughout", "around", "circa", "about", "over", "under", "within", "without", "as", "of",
    "to", "into", "onto", "per", "via", "vs", "versus", "and", "or", "nor", "but", "yet", "so", "if", "then",
    "than", "when", "while", "where", "that", "this", "these", "those", "the", "see", "also", "cf", "eg", "ie",
    "vgl", "siehe", "seit", "von", "vom", "bis", "ab", "im", "am", "um", "zum", "zur", "nach", "vor",
    "wahrend", "zwischen", "uber", "unter", "durch", "bei", "beim", "mit", "fur", "aus", "gegen", "ohne",
    "et", "al",
    # Structural / document / generic nouns (EN/DE)
    "table", "tables", "figure", "figures", "fig", "section", "sections", "sec", "chapter", "chapters", "chap",
    "appendix", "appendices", "part", "page", "pages", "line", "lines", "box", "panel", "chart", "graph",
    "model", "study", "studies", "experiment", "trial", "phase", "stage", "wave", "cohort", "group", "sample",
    "dataset", "data", "year", "years", "month", "months", "day", "days", "spring", "summer", "autumn", "fall",
    "winter", "quarter", "version", "draft", "report", "survey", "census", "act", "law", "directive",
    "regulation", "standard", "iso", "ieee", "acm", "tabelle", "abbildung", "abb", "kapitel", "abschnitt",
    "anhang", "seite", "jahr", "jahre", "studie", "modell", "beispiel", "note", "notes", "source", "sources",
    "total", "mean", "median", "range", "baseline", "followup", "pre", "post", "early", "late", "mid",
    "updated", "revised", "published", "accessed", "retrieved", "copyright", "edition", "vol", "volume", "issue",
})


def _clean_surname(raw_author: str) -> str:
    s = re.sub(r"(?:\b(?:et\s+al\.?|and|und)|&).*$", "", raw_author, flags=re.I).strip(" ,.;:")
    if "," in s:
        s = s.split(",", 1)[0].strip()
    folded = unicodedata.normalize("NFKD", grounding.fold(s).translate(LATIN_FOLD)).encode("ascii", "ignore").decode("ascii")
    toks = re.findall(r"[a-z0-9]+", folded)
    return toks[-1] if toks else ""


def _extract_marker_authors(raw_author_list: str) -> tuple[list[str], bool]:
    """Extract ordered folded surnames and whether `et al.` was used from an in-text author list."""
    has_et_al = bool(re.search(r"\bet\s+al\.?", raw_author_list, re.I))
    cleaned = re.sub(r"\bet\s+al\.?", "", raw_author_list, flags=re.I)
    parts = [p.strip() for p in re.split(r",?\s*(?:&|\band\b|\bund\b)\s*|,\s*", cleaned, flags=re.I) if p.strip()]
    surnames: list[str] = []
    for p in parts:
        sn = _clean_surname(p)
        if _is_valid_author_surname(sn) and sn not in surnames:
            surnames.append(sn)
    return surnames, has_et_al


def _split_bib_authors(lead: str) -> list[str]:
    """Split an author-year bibliography author prefix like 'Smith, A., Jones, B., & Lee, C.' into individual authors."""
    # Split between trailing initials ('A.' or 'A. B.') and the next author's surname
    chunks = re.split(r"\s*(?:;|&|\band\b|\bund\b)\s*", lead, flags=re.I)
    out: list[str] = []
    init_split = re.compile(rf"(?<=\.),\s*(?=(?:{_PARTICLE}\s+){{0,2}}[{_LU}])")
    for ch in chunks:
        for sub in init_split.split(ch):
            s = sub.strip(" ,;:")
            if s:
                out.append(s)
    return out[:8]


def _extract_bib_year(entry_clean: str, style: str) -> tuple[int | None, str, re.Match[str] | None]:
    """Extract publication year outside arXiv IDs and DOIs (preferring '(YYYY)' for author-year, last year for numbered)."""
    masked = _ARXIV_ID_RE.sub(lambda m: " " * len(m.group(0)), entry_clean)
    masked = _DOI_RE.sub(lambda m: " " * len(m.group(0)), masked)
    if style == "author_year":
        pm = re.search(r"\(\s*((?:19|20)\d{2})([a-z])?\s*\)", masked)
        if pm:
            return int(pm.group(1)), (pm.group(2) or ""), pm
    matches = list(_YEAR_RE.finditer(masked))
    if not matches:
        return None, "", None
    chosen = matches[0] if style == "author_year" else matches[-1]
    return int(chosen.group(1)), (chosen.group(2) or ""), chosen


def _is_valid_author_surname(surname: str) -> bool:
    return bool(surname) and len(surname) >= 2 and not surname.isdigit() and surname not in _NON_AUTHOR_WORDS


def _expand_year_list(years_str: str) -> list[str]:
    out: list[str] = []
    last_base = ""
    last_had_suffix = False
    for part in years_str.split(","):
        p = part.strip()
        if not p:
            continue
        m = re.fullmatch(r"((?:19|20)\d{2})([a-z])?", p)
        if m:
            last_base = m.group(1)
            last_had_suffix = bool(m.group(2))
            out.append(f"{m.group(1)}{m.group(2) or ''}")
        elif re.fullmatch(r"[a-f]", p) and last_base and last_had_suffix:
            out.append(f"{last_base}{p}")
    return out


def _extract_quote_spans(text: str) -> list[tuple[int, int, str]]:
    out: list[tuple[int, int, str]] = []
    for m in _QUOTE_RE.finditer(text):
        qt = (m.group(1) or m.group(2) or m.group(3) or m.group(4) or "").strip()
        if qt:
            out.append((m.start(), m.end(), qt))
    return out


def _split_body_and_bib(raw_md: str) -> tuple[str, str]:
    """Split manuscript raw.md into (body_md, bibliography_md) at the last References/Literatur heading."""
    matches = list(_BIB_HEADING_RE.finditer(raw_md))
    if not matches:
        return raw_md, ""
    back_matches = [
        m for m in matches
        if m.start() > 0 and (m.start() >= len(raw_md) * 0.05 or len(raw_md[: m.start()].strip()) >= 80)
    ]
    if not back_matches:
        return raw_md, ""
    cut = back_matches[-1]
    bib_part = raw_md[cut.end() :]
    post_m = _POST_BIB_HEADING_RE.search(bib_part)
    if post_m:
        bib_part = bib_part[: post_m.start()]
    return raw_md[: cut.start()], bib_part


def _reconstruct_bib_lines(bib_md: str) -> list[str]:
    """Strip page/line markers while preserving real blank lines (not synthetic gaps between consecutive <!-- line N -->)."""
    out: list[str] = []
    last_line_no: int | None = None
    saw_line_markers = False
    for raw_ln in bib_md.splitlines():
        s = raw_ln.strip()
        m = grounding.PAGE.match(s)
        if m:
            if "<!-- line " in s:
                saw_line_markers = True
                num = int(m.group(1))
                if last_line_no is not None and num > last_line_no + 1:
                    out.append("")
                last_line_no = num
            continue
        if not s:
            if not saw_line_markers:
                out.append("")
            continue
        out.append(raw_ln)
    return out


def _parse_bibliography(bib_md: str, style: str) -> dict[str, dict[str, Any]]:
    """Parse bibliography entries keyed by ref_key (e.g. '12' or 'muller-2021')."""
    if not bib_md.strip():
        return {}
    cleaned_lines = _reconstruct_bib_lines(bib_md)
    raw_entries: list[str] = []
    if style == "numbered":
        cur: list[str] = []
        for ln in cleaned_lines:
            s = ln.strip()
            if not s:
                if cur:
                    raw_entries.append(" ".join(cur))
                    cur = []
                continue
            if _NUM_BIB_ENTRY_RE.match(s) and cur:
                raw_entries.append(" ".join(cur))
                cur = [s]
            else:
                cur.append(s)
        if cur:
            raw_entries.append(" ".join(cur))
    else:
        # Author-year: split on blank lines or lines starting with Surname, I.
        cur = []
        entry_start = re.compile(rf"^(?:{_PARTICLE}\s+){{0,2}}[{_LU}](?:{_LETTER}|['’-])+,\s*[{_LU}]")
        for ln in cleaned_lines:
            s = ln.strip()
            if not s:
                if cur:
                    raw_entries.append(" ".join(cur))
                    cur = []
                continue
            if entry_start.match(s) and cur and len(" ".join(cur)) > 35:
                raw_entries.append(" ".join(cur))
                cur = [s]
            else:
                cur.append(s)
        if cur:
            raw_entries.append(" ".join(cur))

        # Attach orphan continuation lines (e.g. "Education, 3, 1-9.") that have neither entry_start nor a year
        merged_entries: list[str] = []
        for ent in raw_entries:
            if (
                merged_entries
                and not entry_start.match(ent)
                and not _YEAR_RE.search(_ARXIV_ID_RE.sub(" ", _DOI_RE.sub(" ", ent)))
            ):
                merged_entries[-1] = f"{merged_entries[-1]} {ent}"
            else:
                merged_entries.append(ent)
        raw_entries = merged_entries

    entries: dict[str, dict[str, Any]] = {}
    for idx, entry in enumerate(raw_entries, 1):
        entry_clean = " ".join(entry.split())
        if len(entry_clean) < 12:
            continue
        doi_m = _DOI_RE.search(entry_clean)
        doi = doi_m.group(1).rstrip(".,;:)]}>") if doi_m else ""
        year, year_suffix, ym = _extract_bib_year(entry_clean, style)

        if style == "numbered":
            nm = _NUM_BIB_ENTRY_RE.match(entry_clean)
            key = (nm.group(1) or nm.group(2)) if nm else str(idx)
            body = nm.group(3) if nm else entry_clean
            first_part = body.split(".", 1)[0]
            authors = [a.strip() for a in re.split(r",|&|\band\b|\bund\b", first_part) if a.strip()][:6]
            title_cand = ""
            parts = [p.strip() for p in body.split(".") if len(p.strip()) > 12]
            if len(parts) >= 2:
                title_cand = parts[1][:240]
            elif parts:
                title_cand = parts[0][:240]
            entries[key] = {
                "ref_key": key,
                "ref_text": entry_clean[:600],
                "authors": authors,
                "year": year,
                "title": title_cand,
                "doi": doi,
            }
        else:
            lead = entry_clean.split("(", 1)[0] if "(" in entry_clean else entry_clean.split(".", 1)[0]
            surname = _clean_surname(lead)
            if not surname:
                continue
            base_key = f"{surname}-{year}" if year else surname
            key = f"{base_key}{year_suffix}"
            if year and not year_suffix:
                if key in entries or f"{base_key}a" in entries:
                    if key in entries:
                        first_entry = entries.pop(key)
                        first_entry["ref_key"] = f"{base_key}a"
                        entries[f"{base_key}a"] = first_entry
                    for code in range(ord("b"), ord("z") + 1):
                        cand = f"{base_key}{chr(code)}"
                        if cand not in entries:
                            key = cand
                            break
                    else:
                        n = 2
                        while f"{base_key}-{n}" in entries:
                            n += 1
                        key = f"{base_key}-{n}"
            elif key in entries:
                n = 2
                while f"{key}-{n}" in entries:
                    n += 1
                key = f"{key}-{n}"
            after_yr = entry_clean[ym.end() :].lstrip("). ,;:") if ym else entry_clean
            title_cand = after_yr.split(".", 1)[0].strip()[:240] if after_yr else ""
            authors = _split_bib_authors(lead)
            entries[key] = {
                "ref_key": key,
                "ref_text": entry_clean[:600],
                "authors": authors,
                "year": year,
                "title": title_cand,
                "doi": doi,
            }
    return entries


def _detect_style(body_md: str) -> str:
    """Detect whether the manuscript uses consistent numbered brackets [12] or author-year (Smith, 2020)."""
    num_hits = sum(1 for m in _NUM_CITE_RE.finditer(body_md) if _expand_num_list(m.group(1)))
    ay_hits = sum(
        1 for m in _NARRATIVE_CITE_RE.finditer(body_md)
        if _is_valid_author_surname(_clean_surname(m.group(1)))
    )
    for m in _PAREN_BLOCK_RE.finditer(body_md):
        if any(
            _is_valid_author_surname(_clean_surname(sm.group(1)))
            for sm in _AUTHOR_YEAR_SEG_RE.finditer(m.group(1))
        ):
            ay_hits += 1
    if num_hits > ay_hits and num_hits >= 2:
        return "numbered"
    return "author_year"


def _expand_num_list(spec: str) -> list[str]:
    """Expand a numbered bracket list like '1, 3-5'; reject math intervals/years like [0, 1] or [2020]."""
    out: list[str] = []
    for part in re.split(r"[,;]", spec):
        p = part.strip()
        if not p:
            continue
        m = re.match(r"^(\d+)\s*[-–—]\s*(\d+)$", p, re.ASCII)
        if m:
            raw_lo, raw_hi = m.group(1), m.group(2)
            if raw_lo.startswith("0") or raw_hi.startswith("0"):
                return []
            lo, hi = int(raw_lo), int(raw_hi)
            if lo <= 0 or hi < lo or hi >= 1000 or (hi - lo) > 25:
                return []
            out.extend(str(n) for n in range(lo, hi + 1))
        elif p.isascii() and p.isdigit():
            if p.startswith("0"):
                return []
            n = int(p)
            if n <= 0 or n >= 1000:
                return []
            out.append(str(n))
        else:
            return []
    return out


_ABBREV_WORDS = frozenset({
    "al", "cf", "vs", "vgl", "dr", "prof", "mr", "mrs", "ms", "fig", "tab", "eq", "sec",
    "vol", "no", "pp", "p", "etc", "ca", "approx", "ed", "eds", "st", "jr", "sr", "inc", "ltd",
    "bzw", "usw", "e.g", "i.e", "z.b", "d.h", "u.a", "s.o",
})


def _is_abbrev_period(text: str, dot_pos: int) -> bool:
    """True when the period at `dot_pos` ends an abbreviation (et al., e.g., Dr., initial, ...) rather than a sentence."""
    if dot_pos <= 0 or dot_pos >= len(text) or text[dot_pos] != ".":
        return False
    if dot_pos >= 2 and text[dot_pos - 2 : dot_pos + 1] == "...":
        return True
    prefix = text[max(0, dot_pos - 16) : dot_pos]
    if re.search(r"\bet\s+al$", prefix, re.I):
        return True
    m = re.search(r"([^\W\d_]+(?:\.[^\W\d_]+)*)$", prefix)
    if not m:
        return False
    tok = m.group(1)
    if tok.lower() in _ABBREV_WORDS:
        return True
    if len(tok) == 1 and tok.isupper():
        return True
    return False


def _sentence_bounds(text: str, start: int, end: int) -> tuple[int, int]:
    """Return (s0, s1) slice bounds for the sentence containing [start, end] in a paragraph."""
    s0 = 0
    pos = start
    while pos > 0:
        cand_dot = text.rfind(". ", 0, pos)
        cand_q = text.rfind("? ", 0, pos)
        cand_ex = text.rfind("! ", 0, pos)
        cand_nl = text.rfind("\n", 0, pos)
        left = max(cand_dot, cand_q, cand_ex, cand_nl)
        if left < 0:
            s0 = 0
            break
        if left == cand_dot and _is_abbrev_period(text, left):
            pos = left
            continue
        s0 = left + 1 if left == cand_nl else left + 2
        break

    s1 = len(text)
    pos = end
    while pos < len(text):
        cands = [i for i in (text.find(". ", pos), text.find("? ", pos), text.find("! ", pos), text.find("\n", pos)) if i >= 0]
        if not cands:
            s1 = len(text)
            break
        right = min(cands)
        if text[right] == "." and _is_abbrev_period(text, right):
            pos = right + 1
            continue
        s1 = right + 1
        break
    return s0, s1


def _sentence_around(text: str, start: int, end: int) -> str:
    """Extract the sentence containing [start, end] from a paragraph."""
    s0, s1 = _sentence_bounds(text, start, end)
    sent = " ".join(text[s0:s1].split())
    if len(sent) > 500:
        lo = max(0, start - 180)
        hi = min(len(text), end + 180)
        sent = " ".join(text[lo:hi].split())
    return sent


def _extract_occurrences(body_md: str, style: str, *, is_line_mode: bool) -> list[dict[str, Any]]:
    """Extract in-text citation occurrences with page/line, section, citing sentence, and nearest direct quotes."""
    occurrences: list[dict[str, Any]] = []
    cur_page: int | None = 1 if not is_line_mode else None
    cur_line: int | None = 1 if is_line_mode else None
    para_start_line: int | None = cur_line
    last_line_no: int | None = None
    section = ""
    buf: list[str] = []

    def process_para(para_lines: list[str], start_line: int | None) -> None:
        if not para_lines:
            return
        para = " ".join(ln.strip() for ln in para_lines if ln.strip())
        if not para:
            return
        # (ref_key, start, end, raw_marker, marker_surnames, has_et_al)
        found: list[tuple[str, int, int, str, list[str], bool]] = []
        if style == "numbered":
            for m in _NUM_CITE_RE.finditer(para):
                for num in _expand_num_list(m.group(1)):
                    found.append((num, m.start(), m.end(), m.group(0), [], False))
        else:
            seen_spans: list[tuple[int, int]] = []
            for m in _NARRATIVE_CITE_RE.finditer(para):
                surname = _clean_surname(m.group(1))
                if not _is_valid_author_surname(surname):
                    continue
                seen_spans.append((m.start(), m.end()))
                m_surnames, m_etal = _extract_marker_authors(m.group(1))
                for yr in _expand_year_list(m.group(2)):
                    found.append((f"{surname}-{yr}", m.start(), m.end(), f"{m.group(1)} ({yr})", m_surnames, m_etal))
                tail = m.group(3)
                tail_base = m.start(3)
                pos = 0
                for seg in tail.split(";"):
                    for sm in _AUTHOR_YEAR_SEG_RE.finditer(seg):
                        s_sn = _clean_surname(sm.group(1))
                        if not _is_valid_author_surname(s_sn):
                            continue
                        seg_st = tail_base + pos + sm.start()
                        seg_en = tail_base + pos + sm.end()
                        sm_surnames, sm_etal = _extract_marker_authors(sm.group(1))
                        for yr in _expand_year_list(sm.group(2)):
                            found.append((f"{s_sn}-{yr}", seg_st, seg_en, f"({sm.group(0).strip()})", sm_surnames, sm_etal))
                    pos += len(seg) + 1

            for pm in _PAREN_BLOCK_RE.finditer(para):
                if any(s0 <= pm.start() and pm.end() <= s1 for s0, s1 in seen_spans):
                    continue
                inner = pm.group(1)
                inner_base = pm.start(1)
                pos = 0
                for seg in inner.split(";"):
                    for sm in _AUTHOR_YEAR_SEG_RE.finditer(seg):
                        surname = _clean_surname(sm.group(1))
                        if not _is_valid_author_surname(surname):
                            continue
                        seg_st = inner_base + pos + sm.start()
                        seg_en = inner_base + pos + sm.end()
                        sm_surnames, sm_etal = _extract_marker_authors(sm.group(1))
                        for yr in _expand_year_list(sm.group(2)):
                            found.append((f"{surname}-{yr}", seg_st, seg_en, f"({seg.strip()})", sm_surnames, sm_etal))
                    pos += len(seg) + 1

        if not found:
            return
        found.sort(key=lambda item: (item[1], item[2]))

        by_sent: dict[tuple[int, int], list[tuple[str, int, int, str, list[str], bool]]] = defaultdict(list)
        for item in found:
            bounds = _sentence_bounds(para, item[1], item[2])
            by_sent[bounds].append(item)

        for (s0, s1), sent_cites in by_sent.items():
            sent_raw = para[s0:s1]
            sent_quotes = [(s0 + qs, s0 + qe, qt) for qs, qe, qt in _extract_quote_spans(sent_raw)]
            assigned_quote: dict[int, str] = {}
            for q_st, q_en, qtext in sent_quotes:
                best_idx = 0
                best_score: tuple[int, int] | None = None
                for idx, (_, st, en, _, _, _) in enumerate(sent_cites):
                    if en <= q_st:
                        gap = para[en:q_st]
                        sc = len(gap)
                        if _CLAUSE_BREAK_RE.search(gap):
                            sc += 200
                        if any(
                            j != idx and en <= o_st and o_en <= q_st and (o_st != st or o_en != en)
                            for j, (_, o_st, o_en, _, _, _) in enumerate(sent_cites)
                        ):
                            sc += 300
                    elif st >= q_en:
                        gap = para[q_en:st]
                        if gap.strip(" ,.;:()[]") == "":
                            sc = -5 + len(gap)
                        else:
                            sc = len(gap) + 20
                            if _CLAUSE_BREAK_RE.search(gap):
                                sc += 200
                            if any(
                                j != idx and q_en <= o_st and o_en <= st and (o_st != st or o_en != en)
                                for j, (_, o_st, o_en, _, _, _) in enumerate(sent_cites)
                            ):
                                sc += 300
                    else:
                        sc = 0
                    cand = (sc, idx)
                    if best_score is None or cand < best_score:
                        best_score = cand
                        best_idx = idx
                if best_idx not in assigned_quote:
                    assigned_quote[best_idx] = qtext

            seen_in_sent: dict[tuple[str, tuple[str, ...], str], dict[str, Any]] = {}
            for idx, (ref_key, st, en, raw_marker, m_surnames, m_etal) in enumerate(sent_cites):
                sent = _sentence_around(para, st, en)
                quoted = assigned_quote.get(idx, "")
                sent_sig = (ref_key, tuple(m_surnames), grounding.norm(sent))
                if sent_sig in seen_in_sent:
                    if quoted and not seen_in_sent[sent_sig]["quoted_text"]:
                        seen_in_sent[sent_sig]["quoted_text"] = quoted[:400]
                    continue
                entry = {
                    "ref_key": ref_key,
                    "raw_marker": raw_marker,
                    "marker_surnames": m_surnames,
                    "has_et_al": m_etal,
                    "page": None if is_line_mode else (cur_page or 1),
                    "line_no": start_line if is_line_mode else None,
                    "section": section,
                    "citing_text": sent[:500],
                    "quoted_text": quoted[:400],
                }
                seen_in_sent[sent_sig] = entry
                occurrences.append(entry)

    def flush() -> None:
        nonlocal buf, para_start_line
        process_para(buf, para_start_line)
        buf = []
        para_start_line = cur_line

    for line in body_md.splitlines():
        m = grounding.PAGE.match(line.strip())
        if m:
            num = int(m.group(1))
            if is_line_mode:
                if last_line_no is not None and num > last_line_no + 1:
                    flush()
                cur_line = num
                if not buf:
                    para_start_line = num
                last_line_no = num
            else:
                flush()
                cur_page = num
            continue
        if re.match(r"^#{1,6}\s+", line):
            flush()
            section = line.lstrip("#").strip()
            continue
        if not line.strip():
            if not is_line_mode:
                flush()
        else:
            if not buf:
                para_start_line = cur_line
            buf.append(line)
    flush()
    return occurrences



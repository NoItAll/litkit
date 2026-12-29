"""Deterministic manuscript citation inventory, library matching, direct-quote checks, and selective sampling."""
from __future__ import annotations

import json
import random
import re
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

from .. import grounding
from ..db import JSON_EACH_SQL, json_id_array
from ..models import Actor, now_iso, short_id
from ._common import norm_doi
from .sources import get_source
from .workspace import Workspace, dump_json, safe_child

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
_LATIN_FOLD = str.maketrans({
    "ł": "l", "Ł": "l",
    "ø": "o", "Ø": "o",
    "ı": "i", "İ": "i",
    "đ": "d", "Đ": "d",
    "ð": "d", "Ð": "d",
    "þ": "th", "Þ": "th",
    "ß": "ss", "ẞ": "ss",
    "æ": "ae", "Æ": "ae",
    "œ": "oe", "Œ": "oe",
})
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
    folded = unicodedata.normalize("NFKD", grounding.fold(s).translate(_LATIN_FOLD)).encode("ascii", "ignore").decode("ascii")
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


def _load_library_index(ws: Workspace, *, source_id: str | None = None) -> list[dict[str, Any]]:
    """Load non-manuscript sources for fast deterministic matching."""
    if source_id is not None:
        rows = ws.db.conn.execute(
            "SELECT id, slug, kind, title, authors_json, year, doi FROM sources WHERE kind != 'manuscript' AND id = ?",
            (source_id,),
        ).fetchall()
    else:
        rows = ws.db.conn.execute(
            "SELECT id, slug, kind, title, authors_json, year, doi FROM sources WHERE kind != 'manuscript'"
        ).fetchall()
    lib: list[dict[str, Any]] = []
    for r in rows:
        authors = json.loads(r["authors_json"] or "[]")
        surnames = {_clean_surname(str(a)) for a in authors if str(a).strip()}
        surnames.discard("")
        first_surname = ""
        for a in authors:
            sn = _clean_surname(str(a))
            if sn:
                first_surname = sn
                break
        title_toks = {
            w for w in re.findall(r"[a-z0-9]{4,}", grounding.fold(r["title"] or "").translate(_LATIN_FOLD))
            if w not in _STOP_TITLE
        }
        lib.append({
            "id": r["id"],
            "slug": r["slug"],
            "kind": r["kind"],
            "title": r["title"] or "",
            "year": r["year"],
            "doi": _norm_doi(r["doi"]),
            "first_surname": first_surname,
            "surnames": surnames,
            "title_toks": title_toks,
        })
    return lib


def _match_library_source(
    ref_key: str,
    bib: dict[str, Any] | None,
    lib: list[dict[str, Any]],
) -> dict[str, Any] | None:
    """Deterministically match a bibliography entry or ref_key to a library paper (DOI -> first-author/title + year)."""
    bib_doi = _norm_doi((bib or {}).get("doi"))
    if bib_doi:
        for s in lib:
            s_doi = _norm_doi(s.get("doi"))
            if s_doi and s_doi == bib_doi:
                return s

    # Extract surname and year from bib or ref_key
    year = (bib or {}).get("year")
    surnames: set[str] = set()
    bib_first_surname = ""
    for a in (bib or {}).get("authors") or []:
        sn = _clean_surname(str(a))
        if sn:
            if not bib_first_surname:
                bib_first_surname = sn
            surnames.add(sn)
    if not surnames and "-" in ref_key:
        parts = ref_key.split("-", 1)
        if parts[0].isalpha():
            bib_first_surname = parts[0].lower()
            surnames.add(bib_first_surname)
    if year is None:
        ym = _YEAR_RE.search(ref_key)
        if ym:
            year = int(ym.group(1))

    bib_title = str((bib or {}).get("title") or "")
    bib_title_toks = {
        w for w in re.findall(r"[a-z0-9]{4,}", grounding.fold(bib_title).translate(_LATIN_FOLD))
        if w not in _STOP_TITLE
    }

    best: tuple[float, dict[str, Any]] | None = None
    for s in lib:
        s_doi = _norm_doi(s.get("doi"))
        if bib_doi and s_doi and bib_doi != s_doi:
            continue

        # B1-9: never match two papers whose titles both have >=2 meaningful words and share none
        if len(bib_title_toks) >= 2 and len(s["title_toks"]) >= 2 and not (bib_title_toks & s["title_toks"]):
            continue

        first_author_match = False
        if bib_first_surname:
            if s["first_surname"]:
                first_author_match = bib_first_surname == s["first_surname"]
            else:
                slug_low = s["slug"].lower()
                first_author_match = slug_low == bib_first_surname or slug_low.startswith(f"{bib_first_surname}-")

        overlap = 0.0
        meaningful_title_overlap = False
        if bib_title_toks and s["title_toks"]:
            shared = len(bib_title_toks & s["title_toks"])
            min_len = min(len(bib_title_toks), len(s["title_toks"]))
            max_len = max(len(bib_title_toks), len(s["title_toks"]))
            denom = max(2, min_len)
            overlap = shared / denom
            if (shared >= 2 and overlap >= 0.5) or (shared == 1 and min_len == 1 and max_len == 1):
                meaningful_title_overlap = True

        if not first_author_match and not meaningful_title_overlap:
            continue

        score = 0.0
        if year and s["year"] and int(s["year"]) == int(year):
            score += 2.0
        if first_author_match:
            score += 3.0
            coauthors = surnames - {bib_first_surname}
            if coauthors and s["surnames"]:
                score += min(1.0, 0.5 * len(coauthors & s["surnames"]))
        elif surnames and (surnames & s["surnames"]):
            score += 2.0
        elif surnames and any(sn in s["slug"].lower() for sn in surnames):
            score += 1.5
        if meaningful_title_overlap:
            score += 4.0 * overlap
        if score >= 4.5 and (best is None or score > best[0]):
            best = (score, s)
    return best[1] if best else None


def match_work(
    ws: Workspace,
    *,
    title: str,
    authors: list[str],
    year: int | None,
    doi: str,
    citing_source_id: str | None = None,
    lib: list[dict[str, Any]] | None = None,
) -> str | None:
    """ID of the library source a cited work refers to: same DOI, or a similar title by a matching author or year."""
    pool = lib if lib is not None else _load_library_index(ws)
    if citing_source_id:
        pool = [s for s in pool if s["id"] != citing_source_id]
    hit = _match_library_source("", {"title": title, "authors": authors, "year": year, "doi": doi}, pool)
    if hit is None:
        return None
    norm_doi = _norm_doi(doi)
    if norm_doi and _norm_doi(hit.get("doi")) == norm_doi:
        return hit["id"]
    words = {w for w in re.findall(r"[a-z0-9]{4,}", grounding.fold(title).translate(_LATIN_FOLD)) if w not in _STOP_TITLE}
    return hit["id"] if len(words & hit["title_toks"]) * 2 >= max(1, len(words)) else None


def link_works(
    ws: Workspace,
    *,
    source_id: str | None = None,
    actor: Actor = "human",
    session_id: str | None = None,
) -> None:
    """Match cited works to papers that arrived, or got their title or DOI, after they were recorded."""
    if not (rows := ws.db.conn.execute("SELECT * FROM works WHERE matched_source_id IS NULL").fetchall()):
        return
    lib = _load_library_index(ws, source_id=source_id)
    if not lib:
        return
    citing_by_work: dict[str, set[str]] = {}
    for r in ws.db.conn.execute(
        "SELECT about_work_id, source_id FROM items WHERE about_work_id IS NOT NULL AND source_id IS NOT NULL"
    ).fetchall():
        citing_by_work.setdefault(r["about_work_id"], set()).add(r["source_id"])
    matches: list[tuple[str, str]] = []
    for w in rows:
        excluded = citing_by_work.get(w["id"])
        pool = [s for s in lib if s["id"] not in excluded] if excluded else lib
        if not pool:
            continue
        hit = match_work(
            ws,
            title=w["title"],
            authors=json.loads(w["authors_json"]),
            year=w["year"],
            doi=w["doi"],
            lib=pool,
        )
        if hit:
            matches.append((w["id"], hit))
    if not matches:
        return
    with ws.db.transaction(actor=actor, session_id=session_id, tool="work_match", summary="match cited works to the library") as tx:
        for wid, hit in matches:
            if not tx.conn.execute("SELECT 1 FROM items WHERE about_work_id = ? AND source_id = ?", (wid, hit)).fetchone():
                tx.update_row("works", {"id": wid}, {"matched_source_id": hit})


_BRACKET_WORD_EDIT_RE = re.compile(r"(?<=[^\W\d_])\[([^\W\d_]{1,3})\]|\[([^\W\d_]{1,3})\](?=[^\W\d_])")
_QUOTE_SPLIT_RE = re.compile(r"\[\s*(?:\.\.\.|…)\s*\]|\.\.\.|…|\[[^\]]{1,80}\]")


def _check_direct_quote(ws: Workspace, matched_src: dict[str, Any], quoted_text: str, cache: dict[str, str]) -> str:
    """Deterministically verify a direct quote against a matched library paper's raw.md and tables."""
    if not quoted_text or len(quoted_text.split()) < 4:
        return ""
    sid = matched_src["id"]
    if sid not in cache:
        sdir = ws.source_dir(sid, matched_src["kind"])
        parts: list[str] = []
        raw_p = safe_child(sdir, "raw.md")
        if raw_p.is_file():
            parts.append(raw_p.read_text(encoding="utf-8", errors="replace"))
        tdir = safe_child(sdir, "tables")
        if tdir.is_dir() and not tdir.is_symlink():
            for tf in sorted(tdir.glob("*.md")):
                tf_safe = safe_child(sdir, Path("tables") / tf.name)
                if tf_safe.is_file() and not tf_safe.is_symlink():
                    parts.append(tf_safe.read_text(encoding="utf-8", errors="replace"))
        cache[sid] = grounding.fold("\n\n".join(parts))
    folded_hay = cache[sid]
    if not folded_hay:
        return ""
    if "<!--" in quoted_text or "-->" in quoted_text:
        return "mismatch"
    needle = grounding.fold(quoted_text.rstrip(".,;:!?"))
    if not needle or not any(ch.isalnum() for ch in needle):
        return ""
    if grounding.find(folded_hay, needle) >= 0:
        return "exact"

    # B1-16: accept standard scholarly edits: [s]leep -> sleep, [...] / … / [insertion] split
    unbracketed = _BRACKET_WORD_EDIT_RE.sub(lambda m: m.group(1) or m.group(2), quoted_text)
    raw_parts = _QUOTE_SPLIT_RE.split(unbracketed)
    if len(raw_parts) == 1:
        cleaned = grounding.fold(unbracketed.rstrip(".,;:!?"))
        return "exact" if (cleaned and grounding.find(folded_hay, cleaned) >= 0) else "mismatch"

    check_parts = [
        p
        for p in (grounding.fold(seg.strip(" .,;:!?\"'")) for seg in raw_parts)
        if p and any(ch.isalnum() for ch in p)
    ]
    if not check_parts:
        return "mismatch"
    pos = 0
    for seg in check_parts:
        idx = grounding.find(folded_hay, seg, pos)
        if idx < 0:
            return "mismatch"
        pos = idx + len(seg)
    return "exact"


def _resolve_bib_key(
    ref_key: str,
    bib_map: dict[str, dict[str, Any]],
    bib_surnames_map: dict[str, list[str]],
    style: str,
    marker_surnames: list[str] | None = None,
    has_et_al: bool = False,
) -> tuple[str, dict[str, Any] | None, bool]:
    """Normalize author-year occurrence keys against bibliography keys (disambiguating shared surname+year via co-authors)."""
    if ref_key in bib_map:
        return ref_key, bib_map[ref_key], False
    if style == "author_year":
        if re.search(r"\d[a-z]$", ref_key):
            stripped = ref_key[:-1]
            if stripped in bib_map:
                return stripped, bib_map[stripped], False
        elif re.search(r"\d$", ref_key):
            cands = [
                k for k in bib_map
                if k.startswith(ref_key) and re.fullmatch(r"[a-z]|-\d+", k[len(ref_key) :])
            ]
            if len(cands) == 1:
                return cands[0], bib_map[cands[0]], False
            if len(cands) > 1:
                ms = marker_surnames or []
                if len(ms) >= 2:
                    ms_set = set(ms)
                    sub = [k for k in cands if ms_set.issubset(set(bib_surnames_map.get(k, [])))]
                    if not has_et_al:
                        exact_len = [k for k in sub if len(bib_surnames_map.get(k, [])) == len(ms_set)]
                        if len(exact_len) == 1:
                            return exact_len[0], bib_map[exact_len[0]], False
                    if len(sub) == 1:
                        return sub[0], bib_map[sub[0]], False
                elif len(ms) == 1 and not has_et_al:
                    solo = [k for k in cands if len(bib_surnames_map.get(k, [])) == 1]
                    if len(solo) == 1:
                        return solo[0], bib_map[solo[0]], False
                elif has_et_al:
                    multi = [k for k in cands if len(bib_surnames_map.get(k, [])) >= 3]
                    if len(multi) == 1:
                        return multi[0], bib_map[multi[0]], False
                # Ambiguous among multiple entries sharing first author + year
                return ref_key, None, True
    return ref_key, None, False


def _citation_row(
    *,
    cid: str,
    source_id: str,
    entry_type: str,
    style: str,
    ref_key: str,
    flags: list[str],
    ref_freq: int,
    created_at: str,
    bib: dict[str, Any] | None = None,
    matched: dict[str, Any] | None = None,
    page: int | None = None,
    line_no: int | None = None,
    section: str = "",
    citing_text: str = "",
    quoted_text: str = "",
    quote_match: str = "",
) -> dict[str, Any]:
    b = bib or {}
    return {
        "id": cid,
        "source_id": source_id,
        "entry_type": entry_type,
        "style": style,
        "ref_key": ref_key,
        "ref_text": b.get("ref_text", ""),
        "authors_json": dump_json(b.get("authors", [])),
        "year": b.get("year"),
        "title": b.get("title", ""),
        "doi": b.get("doi", ""),
        "matched_source_id": matched["id"] if matched else None,
        "page": page,
        "line_no": line_no,
        "section": section,
        "citing_text": citing_text,
        "quoted_text": quoted_text,
        "quote_match": quote_match,
        "flags_json": dump_json(flags),
        "ref_freq": int(ref_freq),
        "finding_id": None,
        "created_at": created_at,
    }


def scan_manuscript_citations(ws: Workspace, source_ref: str) -> dict[str, Any]:
    """Deterministically parse, match, and store a manuscript's citation inventory (zero LLM cost)."""
    src = get_source(ws, source_ref)
    if src["kind"] != "manuscript":
        raise ValueError(f"{src['slug']} is not a manuscript")
    raw_path = safe_child(ws.source_dir(src["id"], "manuscript"), "raw.md")
    if not raw_path.is_file():
        return {"source_id": src["id"], "style": "author_year", "total": 0, "occurrences": [], "summary": _empty_summary()}

    raw_md = raw_path.read_text(encoding="utf-8", errors="replace")
    is_line_mode = int(src.get("pages") or 0) == 0 and int(src.get("lines") or 0) > 0
    body_md, bib_md = _split_body_and_bib(raw_md)
    style = _detect_style(body_md)
    bib_map = _parse_bibliography(bib_md, style)
    occs = _extract_occurrences(body_md, style, is_line_mode=is_line_mode)

    # Precompute ordered author surnames for each bibliography entry for B1-8 disambiguation
    bib_surnames_map: dict[str, list[str]] = {}
    for bkey, bval in bib_map.items():
        sns: list[str] = []
        for a in bval.get("authors") or []:
            sn = _clean_surname(str(a))
            if sn and sn not in sns:
                sns.append(sn)
        bib_surnames_map[bkey] = sns

    resolved_occs = [
        (
            occ,
            _resolve_bib_key(
                occ["ref_key"],
                bib_map,
                bib_surnames_map,
                style,
                occ.get("marker_surnames"),
                bool(occ.get("has_et_al")),
            ),
        )
        for occ in occs
    ]
    freq = Counter(norm_key for _, (norm_key, _, _) in resolved_occs)
    lib = _load_library_index(ws)
    raw_cache: dict[str, str] = {}

    ts = now_iso()
    rows_to_insert: list[dict[str, Any]] = []
    cited_bib_keys: set[str] = set()
    missing_bib_keys: set[str] = set()
    match_cache: dict[str, dict[str, Any] | None] = {}
    occ_ord: Counter[tuple[str, int | None, int | None, str]] = Counter()

    for occ, (norm_key, bib, is_ambiguous) in resolved_occs:
        if bib is not None:
            cited_bib_keys.add(norm_key)
        elif bib_map and not is_ambiguous:
            missing_bib_keys.add(norm_key)

        if is_ambiguous:
            matched = None
        else:
            if norm_key not in match_cache:
                match_cache[norm_key] = _match_library_source(norm_key, bib, lib)
            matched = match_cache[norm_key]

        flags: list[str] = ["in_library" if matched else "missing_from_library"]
        if is_ambiguous:
            flags.append("ambiguous_ref")
        if _NUM_SIGNAL_RE.search(occ["citing_text"]):
            flags.append("has_numbers")
        if occ["quoted_text"]:
            flags.append("direct_quote")
        if freq[norm_key] >= 3:
            flags.append("core_ref")
        if _KEY_SECTION_RE.search(occ["section"]):
            flags.append("key_section")
        if bib is None and bib_map and not is_ambiguous:
            flags.append("missing_bib")

        qmatch = ""
        if matched and occ["quoted_text"]:
            qmatch = _check_direct_quote(ws, matched, occ["quoted_text"], raw_cache)
            if qmatch == "mismatch":
                flags.append("quote_mismatch")

        citing_norm = grounding.norm(occ["citing_text"][:160])
        ord_key = (norm_key, occ["page"], occ["line_no"], citing_norm)
        ordinal = occ_ord[ord_key]
        occ_ord[ord_key] += 1
        cid = short_id(
            "mc",
            {
                "source_id": src["id"],
                "entry_type": "occurrence",
                "ref_key": norm_key,
                "page": occ["page"],
                "line_no": occ["line_no"],
                "citing": citing_norm,
                "ord": ordinal,
            },
            length=10,
        )
        rows_to_insert.append(
            _citation_row(
                cid=cid,
                source_id=src["id"],
                entry_type="occurrence",
                style=style,
                ref_key=norm_key,
                bib=bib,
                matched=matched,
                page=occ["page"],
                line_no=occ["line_no"],
                section=occ["section"],
                citing_text=occ["citing_text"],
                quoted_text=occ["quoted_text"],
                quote_match=qmatch,
                flags=flags,
                ref_freq=freq[norm_key],
                created_at=ts,
            )
        )

    # Add deterministic anomalies: bibliography entries never cited in text
    for bkey, bib in bib_map.items():
        if bkey in cited_bib_keys:
            continue
        matched = match_cache.get(bkey) or _match_library_source(bkey, bib, lib)
        cid = short_id("mc", {"source_id": src["id"], "entry_type": "bib_only", "ref_key": bkey}, length=10)
        rows_to_insert.append(
            _citation_row(
                cid=cid,
                source_id=src["id"],
                entry_type="bib_only",
                style=style,
                ref_key=bkey,
                bib=bib,
                matched=matched,
                section="References",
                flags=["bib_only", "in_library" if matched else "missing_from_library"],
                ref_freq=0,
                created_at=ts,
            )
        )

    # Add deterministic anomalies: in-text citations missing from References
    for mkey in sorted(missing_bib_keys):
        cid = short_id("mc", {"source_id": src["id"], "entry_type": "missing_bib", "ref_key": mkey}, length=10)
        rows_to_insert.append(
            _citation_row(
                cid=cid,
                source_id=src["id"],
                entry_type="missing_bib",
                style=style,
                ref_key=mkey,
                matched=match_cache.get(mkey),
                flags=["missing_bib"],
                ref_freq=freq[mkey],
                created_at=ts,
            )
        )

    with ws.db.transaction(actor="human", record_revision=False) as tx:
        # Preserve existing finding links atomically inside the write transaction
        existing_links = {
            r["id"]: r["finding_id"]
            for r in tx.conn.execute(
                "SELECT id, finding_id FROM manuscript_citations WHERE source_id = ? AND finding_id IS NOT NULL",
                (src["id"],),
            ).fetchall()
        }
        tx.conn.execute("DELETE FROM manuscript_citations WHERE source_id = ?", (src["id"],))
        tx.touched_tables.add("manuscript_citations")
        seen_ids: set[str] = set()
        for r in rows_to_insert:
            if r["id"] in seen_ids:
                continue
            seen_ids.add(r["id"])
            r["finding_id"] = existing_links.get(r["id"])
            tx.insert_row("manuscript_citations", r, {"id": r["id"]})

    return list_manuscript_citations(ws, src["id"])


def rematch_manuscript_citations(ws: Workspace, source_ref: str) -> dict[str, Any]:
    """Re-match existing citation rows against the current Papers library (e.g. after uploading a missing PDF)."""
    src = get_source(ws, source_ref)
    if src["kind"] != "manuscript":
        raise ValueError(f"{src['slug']} is not a manuscript")
    rows = [
        dict(r)
        for r in ws.db.conn.execute(
            "SELECT * FROM manuscript_citations WHERE source_id = ?",
            (src["id"],),
        ).fetchall()
    ]
    if not rows:
        return scan_manuscript_citations(ws, src["id"])

    lib = _load_library_index(ws)
    raw_cache: dict[str, str] = {}
    with ws.db.transaction(actor="human", record_revision=False) as tx:
        for r in rows:
            existing_flags = json.loads(r["flags_json"] or "[]")
            if "ambiguous_ref" in existing_flags:
                if r["matched_source_id"] is not None or r["quote_match"]:
                    cleaned = [f for f in existing_flags if f not in ("in_library", "missing_from_library", "quote_mismatch")]
                    cleaned.insert(0, "missing_from_library")
                    tx.update_row(
                        "manuscript_citations",
                        {"id": r["id"]},
                        {"matched_source_id": None, "quote_match": "", "flags_json": dump_json(cleaned)},
                    )
                continue
            bib = {
                "ref_text": r["ref_text"],
                "authors": json.loads(r["authors_json"] or "[]"),
                "year": r["year"],
                "title": r["title"],
                "doi": r["doi"],
            }
            matched = _match_library_source(r["ref_key"], bib, lib)
            flags = [f for f in existing_flags if f not in ("in_library", "missing_from_library", "quote_mismatch")]
            flags.insert(0, "in_library" if matched else "missing_from_library")
            qmatch = ""
            if matched and r["quoted_text"]:
                qmatch = _check_direct_quote(ws, matched, r["quoted_text"], raw_cache)
                if qmatch == "mismatch":
                    flags.append("quote_mismatch")
            tx.update_row(
                "manuscript_citations",
                {"id": r["id"]},
                {
                    "matched_source_id": matched["id"] if matched else None,
                    "quote_match": qmatch,
                    "flags_json": dump_json(flags),
                },
            )
    return list_manuscript_citations(ws, src["id"])


def _empty_summary() -> dict[str, Any]:
    return {
        "style": "author_year",
        "total_occurrences": 0,
        "unique_refs": 0,
        "in_library_occurrences": 0,
        "in_library_refs": 0,
        "missing_library_refs": 0,
        "verified_occurrences": 0,
        "issue_occurrences": 0,
        "quote_mismatches": 0,
        "bib_only_count": 0,
        "missing_bib_count": 0,
        "sections": [],
    }


def batch_citation_summaries(ws: Workspace, source_ids: list[str]) -> dict[str, dict[str, Any]]:
    """Aggregate citation inventory summaries for a batch of manuscript source IDs in two SQL queries."""
    out: dict[str, dict[str, Any]] = {sid: _empty_summary() for sid in source_ids}
    if not source_ids:
        return out
    seen_secs: dict[str, set[str]] = {sid: set() for sid in source_ids}
    sids_json = json_id_array(source_ids)
    agg_rows = ws.db.conn.execute(
        f"""SELECT
                mc.source_id,
                COALESCE(MAX(NULLIF(mc.style, '')), 'author_year') AS style,
                SUM(CASE WHEN mc.entry_type = 'occurrence' THEN 1 ELSE 0 END) AS total_occurrences,
                COUNT(DISTINCT CASE WHEN mc.entry_type = 'occurrence' THEN mc.ref_key END) AS unique_refs,
                SUM(CASE WHEN mc.entry_type = 'occurrence' AND mc.matched_source_id IS NOT NULL AND mc.matched_source_id != '' THEN 1 ELSE 0 END) AS in_library_occurrences,
                COUNT(DISTINCT CASE WHEN mc.entry_type = 'occurrence' AND mc.matched_source_id IS NOT NULL AND mc.matched_source_id != '' THEN mc.ref_key END) AS in_library_refs,
                SUM(CASE WHEN mc.entry_type = 'occurrence' AND mc.finding_id IS NOT NULL AND mc.finding_id != '' THEN 1 ELSE 0 END) AS verified_occurrences,
                SUM(CASE WHEN mc.entry_type = 'occurrence' AND (
                    (ef.verdict_kind IS NOT NULL AND ef.verdict_kind != '' AND ef.verdict_kind != 'supported' AND COALESCE(ef.check_state, '') != 'rejected')
                    OR (mc.quote_match = 'mismatch' AND COALESCE(ef.check_state, '') != 'rejected' AND COALESCE(ef.verdict_kind, '') != 'supported')
                ) THEN 1 ELSE 0 END) AS issue_occurrences,
                SUM(CASE WHEN mc.entry_type = 'occurrence' AND mc.quote_match = 'mismatch' AND COALESCE(ef.check_state, '') != 'rejected' AND COALESCE(ef.verdict_kind, '') != 'supported' THEN 1 ELSE 0 END) AS quote_mismatches,
                SUM(CASE WHEN mc.entry_type = 'bib_only' THEN 1 ELSE 0 END) AS bib_only_count,
                SUM(CASE WHEN mc.entry_type = 'missing_bib' THEN 1 ELSE 0 END) AS missing_bib_count
            FROM manuscript_citations mc
            LEFT JOIN evaluation_findings ef ON ef.id = mc.finding_id
            WHERE mc.source_id IN ({JSON_EACH_SQL})
            GROUP BY mc.source_id""",
        (sids_json,),
    ).fetchall()
    for r in agg_rows:
        sid = str(r["source_id"])
        u_refs = int(r["unique_refs"] or 0)
        in_lib_refs = int(r["in_library_refs"] or 0)
        out[sid].update({
            "style": str(r["style"] or "author_year"),
            "total_occurrences": int(r["total_occurrences"] or 0),
            "unique_refs": u_refs,
            "in_library_occurrences": int(r["in_library_occurrences"] or 0),
            "in_library_refs": in_lib_refs,
            "missing_library_refs": u_refs - in_lib_refs,
            "verified_occurrences": int(r["verified_occurrences"] or 0),
            "issue_occurrences": int(r["issue_occurrences"] or 0),
            "quote_mismatches": int(r["quote_mismatches"] or 0),
            "bib_only_count": int(r["bib_only_count"] or 0),
            "missing_bib_count": int(r["missing_bib_count"] or 0),
        })
    sec_rows = ws.db.conn.execute(
        f"""SELECT mc.source_id, COALESCE(NULLIF(mc.section, ''), '(Unheaded)') AS sec
            FROM manuscript_citations mc
            WHERE mc.source_id IN ({JSON_EACH_SQL}) AND mc.entry_type = 'occurrence'
            ORDER BY COALESCE(mc.page, mc.line_no, 999999), mc.ref_key, mc.id""",
        (sids_json,),
    ).fetchall()
    for r in sec_rows:
        sid = str(r["source_id"])
        sec = str(r["sec"])
        if sec not in seen_secs[sid]:
            seen_secs[sid].add(sec)
            out[sid]["sections"].append(sec)
    return out


def list_manuscript_citations(
    ws: Workspace,
    source_ref: str,
    *,
    citation_ids: list[str] | None = None,
) -> dict[str, Any]:
    """Return full citation inventory, per-reference rollups, anomalies, and summary stats."""
    src = get_source(ws, source_ref)
    if citation_ids is not None and len(citation_ids) == 0:
        return {
            "source_id": src["id"],
            "style": "author_year",
            "occurrences": [],
            "references": [],
            "anomalies": [],
            "summary": _empty_summary(),
        }
    clauses = ["mc.source_id = ?"]
    params: list[Any] = [src["id"]]
    if citation_ids is not None:
        clauses.append(f"mc.id IN ({JSON_EACH_SQL})")
        params.append(json_id_array(citation_ids))
    rows = ws.db.conn.execute(
        f"""SELECT mc.*,
                   ms.slug AS matched_slug, ms.title AS matched_title, ms.year AS matched_year,
                   ef.verdict_kind AS finding_verdict, ef.check_state AS finding_check_state,
                   ef.owner AS finding_owner, ef.ai_comment AS finding_comment,
                   ef.payload_json AS finding_payload_json
            FROM manuscript_citations mc
            LEFT JOIN sources ms ON ms.id = mc.matched_source_id
            LEFT JOIN evaluation_findings ef ON ef.id = mc.finding_id
            WHERE {' AND '.join(clauses)}
            ORDER BY COALESCE(mc.page, mc.line_no, 999999), mc.ref_key, mc.id""",
        params,
    ).fetchall()

    occurrences: list[dict[str, Any]] = []
    anomalies: list[dict[str, Any]] = []
    refs_group: dict[str, dict[str, Any]] = {}
    sections_set: list[str] = []
    seen_sec: set[str] = set()
    style = "author_year"

    for r in rows:
        d = dict(r)
        style = d.get("style") or style
        flags = json.loads(d["flags_json"] or "[]")
        item = {
            "id": d["id"],
            "source_id": d["source_id"],
            "entry_type": d["entry_type"],
            "style": style,
            "ref_key": d["ref_key"],
            "ref_text": d["ref_text"],
            "authors": json.loads(d["authors_json"] or "[]"),
            "year": d["year"],
            "title": d["title"],
            "doi": d["doi"],
            "matched_source_id": d["matched_source_id"],
            "matched_slug": d["matched_slug"],
            "matched_title": d["matched_title"],
            "matched_year": d["matched_year"],
            "page": d["page"],
            "line_no": d["line_no"],
            "section": d["section"],
            "citing_text": d["citing_text"],
            "quoted_text": d["quoted_text"],
            "quote_match": d["quote_match"],
            "flags": flags,
            "ref_freq": d["ref_freq"],
            "finding_id": d["finding_id"],
            "finding_verdict": d["finding_verdict"],
            "finding_check_state": d["finding_check_state"],
            "finding_owner": d["finding_owner"],
            "finding_comment": d["finding_comment"],
            "finding_payload": json.loads(d["finding_payload_json"] or "{}") if d["finding_payload_json"] else None,
        }
        if d["entry_type"] == "occurrence":
            occurrences.append(item)
            sec = item["section"] or "(Unheaded)"
            if sec not in seen_sec:
                seen_sec.add(sec)
                sections_set.append(sec)
            rk = item["ref_key"]
            if rk not in refs_group:
                refs_group[rk] = {
                    "ref_key": rk,
                    "ref_text": item["ref_text"],
                    "authors": item["authors"],
                    "year": item["year"],
                    "title": item["title"],
                    "doi": item["doi"],
                    "matched_source_id": item["matched_source_id"],
                    "matched_slug": item["matched_slug"],
                    "matched_title": item["matched_title"],
                    "occurrence_ids": [],
                    "count": 0,
                    "verified_count": 0,
                    "issue_count": 0,
                    "has_numbers": False,
                    "has_quote": False,
                }
            g = refs_group[rk]
            g["occurrence_ids"].append(item["id"])
            g["count"] += 1
            if item["finding_id"]:
                g["verified_count"] += 1
                if (
                    item["finding_verdict"]
                    and item["finding_verdict"] != "supported"
                    and item["finding_check_state"] != "rejected"
                ):
                    g["issue_count"] += 1
            if "has_numbers" in flags:
                g["has_numbers"] = True
            if "direct_quote" in flags:
                g["has_quote"] = True
        else:
            anomalies.append(item)

    refs_list = sorted(refs_group.values(), key=lambda x: (-x["count"], x["ref_key"]))
    in_lib_occs = sum(1 for o in occurrences if o["matched_source_id"])
    in_lib_refs = sum(1 for r in refs_list if r["matched_source_id"])
    verified = sum(1 for o in occurrences if o["finding_id"])
    issues = sum(
        1 for o in occurrences
        if (
            o["finding_verdict"]
            and o["finding_verdict"] != "supported"
            and o["finding_check_state"] != "rejected"
        )
        or (
            o["quote_match"] == "mismatch"
            and o["finding_verdict"] != "supported"
            and o["finding_check_state"] != "rejected"
        )
    )
    quote_mismatches = sum(
        1 for o in occurrences
        if (
            o["quote_match"] == "mismatch"
            and o["finding_verdict"] != "supported"
            and o["finding_check_state"] != "rejected"
        )
    )
    bib_only = sum(1 for a in anomalies if a["entry_type"] == "bib_only")
    missing_bib = sum(1 for a in anomalies if a["entry_type"] == "missing_bib")

    return {
        "source_id": src["id"],
        "style": style,
        "occurrences": occurrences,
        "references": refs_list,
        "anomalies": anomalies,
        "summary": {
            "style": style,
            "total_occurrences": len(occurrences),
            "unique_refs": len(refs_list),
            "in_library_occurrences": in_lib_occs,
            "in_library_refs": in_lib_refs,
            "missing_library_refs": len(refs_list) - in_lib_refs,
            "verified_occurrences": verified,
            "issue_occurrences": issues,
            "quote_mismatches": quote_mismatches,
            "bib_only_count": bib_only,
            "missing_bib_count": missing_bib,
            "sections": sections_set,
        },
    }


def select_citation_preset(
    ws: Workspace,
    source_ref: str,
    preset: str,
    *,
    count: int = 10,
    section: str | None = None,
    seed: int = 42,
    only_in_library: bool = True,
    unverified_only: bool = True,
) -> dict[str, Any]:
    """Select a focused subset of citation occurrence IDs for selective LLM verification."""
    inv = list_manuscript_citations(ws, source_ref)
    occs = inv["occurrences"]
    if only_in_library:
        occs = [o for o in occs if o["matched_source_id"]]
    if unverified_only:
        occs = [o for o in occs if not o["finding_id"]]

    cap = max(1, min(int(count), 100))
    selected: list[dict[str, Any]] = []

    if preset == "all_in_library":
        selected = occs[:cap]
    elif preset == "section":
        sec_low = (section or "").strip().lower()
        selected = [o for o in occs if (o["section"] or "(unheaded)").lower() == sec_low][:cap]
    elif preset == "high_risk":
        def _risk_score(o: dict[str, Any]) -> tuple[int, int, str]:
            fl = set(o["flags"])
            score = 0
            if "quote_mismatch" in fl:
                score += 10
            if "has_numbers" in fl:
                score += 5
            if "direct_quote" in fl:
                score += 4
            if "key_section" in fl:
                score += 3
            if "core_ref" in fl:
                score += 2
            return (-score, int(o["page"] or o["line_no"] or 0), o["id"])

        ranked = sorted(occs, key=_risk_score)
        selected = [o for o in ranked if set(o["flags"]) & {"quote_mismatch", "has_numbers", "direct_quote", "key_section"}][:cap]
        if not selected:
            selected = ranked[:cap]
    elif preset == "core_refs":
        by_ref: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for o in occs:
            by_ref[o["ref_key"]].append(o)
        top_refs = sorted(by_ref.items(), key=lambda kv: (-len(kv[1]), kv[0]))
        for _, items in top_refs:
            # Take up to 2 highest-signal occurrences per core reference
            items_sorted = sorted(
                items,
                key=lambda o: (
                    0 if ("has_numbers" in o["flags"] or "direct_quote" in o["flags"]) else 1,
                    int(o["page"] or o["line_no"] or 0),
                ),
            )
            for it in items_sorted[:2]:
                if len(selected) >= cap:
                    break
                selected.append(it)
            if len(selected) >= cap:
                break
    elif preset == "spot_check":
        # Stratified random sample across sections (deterministic seed)
        rng = random.Random(seed)
        by_sec: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for o in occs:
            by_sec[o["section"] or "(Unheaded)"].append(o)
        buckets = [list(v) for _, v in sorted(by_sec.items()) if v]
        for b in buckets:
            rng.shuffle(b)
        idx = 0
        while len(selected) < cap and buckets:
            idx %= len(buckets)
            b = buckets[idx]
            selected.append(b.pop(0))
            if not b:
                buckets.pop(idx)
            else:
                idx += 1
    else:
        raise ValueError(f"unknown citation preset: {preset!r}")

    return {
        "preset": preset,
        "count": len(selected),
        "citation_ids": [o["id"] for o in selected],
        "occurrences": selected,
    }

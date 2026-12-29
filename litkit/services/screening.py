"""Shared title/abstract extraction, sentence clamping, and verbatim highlight helpers for screening."""
from __future__ import annotations

import re
from typing import Any

from .. import grounding
from ..db import JSON_EACH_SQL, json_id_array
from .workspace import Workspace, safe_child

_MARKER_RE = re.compile(r"<!--\s*(?:page|line)\s+\d+\s*-->", re.I)

_ABS_PRIMARY_PAT = r"(?:0\s*[.)]?\s+)?(?:abstract|a\s+b\s+s\s+t\s+r\s+a\s+c\s+t|executive\s+summary)"
_ABS_SUMMARY_PAT = r"(?:summary|s\s+u\s+m\s+m\s+a\s+r\s+y)"
_DATE_TOKEN_PAT = (
    r"(?:\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?"
    r"|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}"
    r"|\d{4}[-/]\d{1,2}[-/]\d{1,2})"
)
_ABS_HEAD_ONLY_RE = re.compile(
    rf"^\s*(?:#{{1,6}}\s*)?(?:\*{{1,2}}|_{{1,2}})?\s*{_ABS_PRIMARY_PAT}\s*[:.—–-]?\s*(?:\*{{1,2}}|_{{1,2}})?\s*[:.—–-]?\s*$",
    re.I,
)
_ABS_SUMMARY_ONLY_RE = re.compile(
    rf"^\s*(?:#{{1,6}}\s*)?(?:\*{{1,2}}|_{{1,2}})?\s*{_ABS_SUMMARY_PAT}\s*[:.—–-]?\s*(?:\*{{1,2}}|_{{1,2}})?\s*[:.—–-]?\s*$",
    re.I,
)
_ABS_SUMMARY_INLINE_RE = re.compile(
    rf"^\s*(?:#{{1,6}}\s*)?(?:(?:\*{{1,2}}|_{{1,2}})\s*{_ABS_SUMMARY_PAT}\s*[:.—–-]?\s*(?:\*{{1,2}}|_{{1,2}})\s*(?:[:.]\s+|[—–]\s*|-\s+|\s+)|"
    rf"{_ABS_SUMMARY_PAT}\s*(?:[:.]\s+|[—–]\s*|-\s+))(.+)$",
    re.I,
)
_ABS_HEAD_INLINE_RE = re.compile(
    rf"^\s*(?:#{{1,6}}\s*)?(?:"
    rf"(?:\*{{1,2}}|_{{1,2}})\s*{_ABS_PRIMARY_PAT}\s*[:.—–-]?\s*(?:\*{{1,2}}|_{{1,2}})\s*(?:[:.]\s+|[—–]\s*|-\s+|\s+)|"
    rf"{_ABS_PRIMARY_PAT}\s*(?:[:.]\s+|[—–]\s*|-\s+)"
    rf")(.+)$",
    re.I,
)
# Structured abstract sub-headings that belong *inside* an abstract rather than ending it.
_STRUCTURED_ABS_SUB_RE = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:\*{1,2}|_{1,2})?\s*"
    r"(?:background|context|objective|objectives|purpose|aim|aims|methods?|methodology|approach|"
    r"design|participants?|setting|results?|findings?|conclusions?|implications?|significance|limitations?)"
    r"\s*(?:\*{1,2}|_{1,2})?\s*[:.—–-]?",
    re.I,
)
# Pre-body sidebar metadata lines that may appear between an Abstract heading and its first body line.
_ABS_PREBODY_SKIP_RE = re.compile(
    rf"^\s*(?:#{{1,6}}\s*)?(?:\*{{1,2}}|_{{1,2}})?\s*(?:"
    rf"(?:article\s+info|a\s+r\s+t\s+i\s+c\s+l\s+e\s+i\s+n\s+f\s+o|article\s+history)\s*(?:\*{{1,2}}|_{{1,2}})?\s*(?:[:.—–-]|$)|"
    rf"(?:received|revised|accepted)\s*(?:\*{{1,2}}|_{{1,2}})?\s*(?::\s*\S|{_DATE_TOKEN_PAT})|"
    rf"(?:available\s+online|published\s+online)\s*(?:\*{{1,2}}|_{{1,2}})?\s*(?::|{_DATE_TOKEN_PAT}|https?://)|"
    rf"(?:doi\s*:|https?://(?:dx\.)?doi\.org/)"
    rf")",
    re.I,
)
# Headings/labels that terminate an abstract (require label punctuation/date/EOL to avoid mid-sentence truncation).
_ABS_STOP_RE = re.compile(
    rf"^\s*(?:#{{1,6}}\s*)?(?:\*{{1,2}}|_{{1,2}})?\s*(?:"
    rf"(?:keywords?|key\s+words?|index\s+terms?|ccs\s+concepts?|acm\s+reference\s+format|"
    rf"categories\s+and\s+subject\s+descriptors|general\s+terms|additional\s+key\s+words|"
    rf"article\s+info|a\s+r\s+t\s+i\s+c\s+l\s+e\s+i\s+n\s+f\s+o|article\s+history|"
    rf"corresponding\s+author|e-?mail\s+address(?:es)?|jel\s+classification|"
    rf"author\s+contributions?|conflicts?\s+of\s+interest|competing\s+interests?|"
    rf"significance\s+statement)"
    rf"\s*(?:\*{{1,2}}|_{{1,2}})?\s*(?:[:.—–-]|$)|"
    rf"(?:available\s+online|published\s+online)\s*(?:\*{{1,2}}|_{{1,2}})?\s*(?::|{_DATE_TOKEN_PAT}|https?://|$)|"
    rf"preprint\s+submitted\s+to\b|"
    rf"(?:received|revised|accepted)\s*(?:\*{{1,2}}|_{{1,2}})?\s*(?::\s*\S|{_DATE_TOKEN_PAT})|"
    rf"(?:highlights?|graphical\s+abstract|introduction|funding)\s*(?:\*{{1,2}}|_{{1,2}})?\s*(?:[:.—–-]?\s*$)|"
    rf"funding\s*(?:\*{{1,2}}|_{{1,2}})?\s*[:.—–-]|"
    rf"(?:doi\s*:|https?://(?:dx\.)?doi\.org/)|"
    rf"(?:1|i|§\s*1)\s*[.):]?\s+introduction\b"
    rf")",
    re.I,
)
# Case-sensitive numbered first section heading (e.g. "1. Introduction", "I. Background", "1 Introduction"; avoids "1) ...")
_ABS_NUM_STOP_RE = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:\*{1,2}|_{1,2})?\s*(?:"
    r"(?:1|I)\.\s+[A-Z][A-Za-z]+|"
    r"(?:1|I|§\s*1)\s+(?:Introduction|Background|Overview|Motivation|Related\s+Work|Preliminaries|Problem\s+Statement)\b"
    r")"
)
_BODY_INTRO_RE = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:\*{1,2}|_{1,2})?\s*(?:(?:1|i|§\s*1)\s*[.):]?\s+)?introduction\s*(?:\*{1,2}|_{1,2})?\s*$",
    re.I,
)
_MD_HEADING_RE = re.compile(r"^\s*#{1,6}\s+\S")

# Stray metadata-only lines that can leak from 2-column PDF sidebars into an abstract.
_EMAIL_ONLY_RE = re.compile(r"^\s*(?:e-?mail\s*[:\-]\s*)?[\w.+-]+@[\w-]+(?:\.[\w-]+)+\s*$", re.I)
_ORCID_RE = re.compile(r"(?:https?://)?orcid\.org/\d{4}-\d{4}-\d{4}-\d{3}[\dX]", re.I)
_RECEIVED_ACCEPTED_STAMP_RE = re.compile(rf"^\s*received\b.*{_DATE_TOKEN_PAT}.*\baccepted\b", re.I)
_JOURNAL_VOL_HEADER_RE = re.compile(
    r"^\s*(?:page\s+\d{1,4}|[-–—]\s*\d{1,4}\s*[-–—]|"
    r".{0,90}(?:\bvol\.?\s*\d+(?:\s*,?\s*no\.?\s*\d+)?|\bpp\.?\s*\d+\s*[-–—]\s*\d+|\(\d{4}\)\s*\d+\s*[-–—]\s*\d+))\s*$",
    re.I,
)
_SLICE_BOILERPLATE_LINE_RE = re.compile(
    rf"^\s*(?:page\s+\d{{1,4}}|[-–—]\s*\d{{1,4}}\s*[-–—]|"
    rf"(?:©|\(c\)\s*\d{{4}}|copyright\s*(?:©|\(c\)|\d{{4}}|by\b)|permission\s+to\s+make\b|all\s+rights\s+reserved\b).*|"
    rf"(?:doi\s*:|https?://(?:dx\.)?doi\.org/|arxiv\s*:|issn\s*:|preprint\s+submitted\s+to\b|"
    rf"(?:published|available)\s+online\s*(?::|{_DATE_TOKEN_PAT}|https?://)).*)\s*$",
    re.I,
)
_LIGATURE_MAP = {
    "\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"',
    "\u2010": "-", "\u2011": "-", "\u2013": "-", "\u2014": "-", "\u2212": "-",
    "\ufb00": "ff", "\ufb01": "fi", "\ufb02": "fl", "\ufb03": "ffi", "\ufb04": "ffl",
    "\ufb05": "st", "\ufb06": "st",
}
_LINE_WRAP_HYPHENS = frozenset("-\u2010\u2011")

# Common abbreviations that must not trigger a sentence boundary.
_ABBREV_RE = re.compile(
    r"(?:\b(?:et\s+al|e\.g|i\.e|fig|figs|eq|eqs|tab|sec|dr|prof|mr|mrs|ms|vs|cf|no|vol|pp|p|st|al|inc|ltd|dept|univ|approx|est|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)|"
    r"\b[A-Z])\.$",
    re.I,
)
_SENT_END_RE = re.compile(r"[.!?]+(?:[\"'”’)\]]*)?(?=\s+|$)")

_SHORT_STEM_SUFFIXES = frozenset({"s", "es", "ed", "er", "ers", "ing", "work", "mate", "mates"})
_STOP_WORDS = frozenset({
    "about", "above", "across", "after", "against", "also", "among", "and", "any", "are", "been",
    "between", "both", "but", "can", "could", "does", "during", "each", "for", "from", "had", "has",
    "have", "into", "its", "may", "more", "most", "not", "our", "out", "over", "paper", "papers",
    "research", "results", "same", "should", "show", "shows", "some", "studies", "study", "such",
    "than", "that", "the", "their", "them", "then", "there", "these", "they", "this", "those",
    "through", "under", "use", "used", "using", "very", "was", "were", "what", "when", "where",
    "which", "while", "who", "will", "with", "within", "without", "work", "would",
})


def _trim_word_boundary(text: str, cap: int) -> str:
    clean = text.strip()
    if len(clean) <= cap:
        return clean
    cut = clean[:cap]
    last_space = cut.rfind(" ")
    if last_space >= int(cap * 0.65):
        cut = cut[:last_space]
    return cut.rstrip(" ,;:-") + "…"


def _clean_text(raw: str) -> str:
    text = _MARKER_RE.sub("", raw or "")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _is_stray_metadata_line(stripped: str) -> bool:
    """Return True for standalone metadata-only lines that leak from 2-column PDF sidebars."""
    if not stripped:
        return False
    return bool(
        _ORCID_RE.search(stripped)
        or _EMAIL_ONLY_RE.match(stripped)
        or (_RECEIVED_ACCEPTED_STAMP_RE.match(stripped) and len(stripped) < 180)
        or _JOURNAL_VOL_HEADER_RE.match(stripped)
    )


def _join_wrapped_lines(lines: list[str]) -> str:
    """Join wrapped lines within paragraphs cleanly while preserving paragraph breaks and unwrapping hyphenation."""
    paras: list[str] = []
    buf: list[str] = []

    def _flush() -> None:
        if not buf:
            return
        merged = buf[0]
        for nxt in buf[1:]:
            if len(merged) >= 2 and merged[-1] in _LINE_WRAP_HYPHENS and merged[-2].isalpha() and nxt and nxt[0].islower():
                merged = merged[:-1] + nxt
            else:
                merged = f"{merged} {nxt}"
        paras.append(merged.strip())
        buf.clear()

    for ln in lines:
        clean_ln = ln.replace("\u00ad", "").strip()
        if not clean_ln:
            _flush()
        else:
            buf.append(clean_ln)
    _flush()
    return "\n\n".join(p for p in paras if p).strip()


def _anchor_norm_with_map(text: str, *, strip_intra_hyphens: bool = False) -> tuple[str, list[int]]:
    """Build a normalized string and original-char index map tolerating PDF line wraps, ligatures, and punctuation."""
    out_chars: list[str] = []
    idx_map: list[int] = []
    prev_space = True
    n = len(text)
    i = 0
    while i < n:
        ch = text[i]
        if ch == "\u00ad" or (ch in _LINE_WRAP_HYPHENS and i > 0 and text[i - 1].isalpha()):
            j = i + 1
            while j < n and text[j] in " \t":
                j += 1
            if j < n and text[j] == "\n":
                j += 1
                while j < n and text[j] in " \t":
                    j += 1
                if ch == "\u00ad" or (j < n and text[j].isalpha()):
                    i = j
                    continue
            elif ch == "\u00ad":
                i += 1
                continue
        low = _LIGATURE_MAP.get(ch, ch.lower())
        if strip_intra_hyphens and low == "-" and i > 0 and i + 1 < n and text[i - 1].isalnum() and text[i + 1].isalnum():
            i += 1
            continue
        if low.isspace():
            if not prev_space:
                out_chars.append(" ")
                idx_map.append(i)
                prev_space = True
        else:
            for c in low:
                out_chars.append(c)
                idx_map.append(i)
            prev_space = False
        i += 1
    if out_chars and out_chars[-1] == " ":
        out_chars.pop()
        idx_map.pop()
    return "".join(out_chars), idx_map


def _is_word_boundary(hay: str, start: int, end: int) -> bool:
    left_ok = start == 0 or not (hay[start].isalnum() and hay[start - 1].isalnum())
    right_ok = end >= len(hay) or not (hay[end - 1].isalnum() and hay[end].isalnum())
    return left_ok and right_ok


def slice_abstract_by_anchors(raw_text: str, start_anchor: str, end_anchor: str, *, cap: int = 2500) -> str:
    """Computationally extract a verbatim abstract slice bounded by start and end anchor phrases."""
    cleaned = _clean_text((raw_text or "")[:20_000])
    s_raw, e_raw = (start_anchor or "").strip(), (end_anchor or "").strip()
    if not cleaned or not s_raw or not e_raw:
        return ""

    max_raw_span = max(cap * 2, 5000)
    orig_start, orig_end = -1, -1
    for strip_h in (False, True):
        hay_norm, idx_map = _anchor_norm_with_map(cleaned, strip_intra_hyphens=strip_h)
        s_norm, _ = _anchor_norm_with_map(s_raw, strip_intra_hyphens=strip_h)
        e_norm, _ = _anchor_norm_with_map(e_raw, strip_intra_hyphens=strip_h)
        if not hay_norm or not s_norm or not e_norm:
            continue
        # Reject trivially short anchors (prevents matching stray words like "We" ... "results.")
        if s_norm != e_norm and (len(s_norm) < 6 or len(e_norm) < 6):
            continue
        # Pick the earliest start whose matching end produces a valid, bounded verbatim abstract span
        search_s = 0
        while True:
            s_pos = hay_norm.find(s_norm, search_s)
            if s_pos < 0:
                break
            search_s = s_pos + 1
            if not _is_word_boundary(hay_norm, s_pos, s_pos + len(s_norm)):
                continue
            cand_start = idx_map[s_pos]
            search_e = s_pos
            while True:
                e_pos = hay_norm.find(e_norm, search_e)
                if e_pos < 0:
                    break
                search_e = e_pos + 1
                if not _is_word_boundary(hay_norm, e_pos, e_pos + len(e_norm)):
                    continue
                cand_end = idx_map[e_pos + len(e_norm) - 1] + 1
                span_len = cand_end - cand_start
                if span_len < 24:
                    continue
                if span_len <= max_raw_span:
                    orig_start, orig_end = cand_start, cand_end
                break
            if orig_start >= 0:
                break
        if orig_start >= 0:
            break

    if orig_start < 0 or orig_end <= orig_start:
        return ""

    kept_lines: list[str] = []
    for ln in cleaned[orig_start:orig_end].splitlines():
        st = ln.strip()
        if not st:
            if kept_lines and kept_lines[-1] != "":
                kept_lines.append("")
        elif not _SLICE_BOILERPLATE_LINE_RE.match(st):
            kept_lines.append(st)

    sliced = _join_wrapped_lines(kept_lines)
    return _trim_word_boundary(sliced, cap) if len(sliced) >= 24 else ""


def read_source_opening_text(
    ws: Workspace,
    sid: str,
    kind: str,
    *,
    blocks: list[dict[str, Any]] | None = None,
    max_chars: int = 16_000,
) -> str:
    """Read opening text from a source's raw.md, falling back to early source_blocks."""
    raw_path = safe_child(ws.source_dir(sid, kind), "raw.md")
    if raw_path.is_file():
        with raw_path.open("r", encoding="utf-8", errors="replace") as fh:
            head = fh.read(max_chars)
        if head.strip():
            return head
    if blocks is None:
        blocks = [
            dict(r)
            for r in ws.db.conn.execute(
                """SELECT text FROM source_blocks
                   WHERE source_id = ? AND (page IS NULL OR page <= 2)
                   ORDER BY COALESCE(page, line_start, 0), rowid
                   LIMIT 60""",
                (sid,),
            ).fetchall()
        ]
    return "\n\n".join(str(b.get("text") or "").strip() for b in blocks if str(b.get("text") or "").strip())[:max_chars]


def set_source_abstract(ws: Workspace, ref: str, text: str, *, status: str = "found") -> dict[str, Any]:
    """Persist an extracted abstract cache (or explicit 'none') onto sources without recording an Undo revision."""
    if status not in ("", "found", "none"):
        raise ValueError(f"invalid abstract_status: {status!r}; expected '', 'found', or 'none'")
    row = ws.db.conn.execute(
        "SELECT id, kind FROM sources WHERE id = ? OR slug = ?",
        (ref, ref),
    ).fetchone()
    if row is None:
        raise LookupError(f"source not found: {ref}")
    if str(row["kind"]) == "manuscript":
        raise ValueError("manuscripts do not use research abstract caching")
    sid = str(row["id"])
    clean_text = _trim_word_boundary(str(text or "").strip(), 4000) if status == "found" else ""
    if status == "found" and not clean_text:
        raise ValueError("abstract text cannot be empty when status='found'")
    with ws.db.transaction(actor="human", tool="source_abstract", summary=f"cache abstract {sid}", record_revision=False) as tx:
        tx.update_row("sources", {"id": sid}, {"abstract_text": clean_text, "abstract_status": status})
    return {
        "source_id": sid,
        "abstract_text": clean_text,
        "abstract_status": status,
        "text": clean_text,
        "is_abstract": status == "found" and bool(clean_text),
    }


def extract_abstract_from_text(raw_text: str, *, cap: int = 2500) -> tuple[str, bool]:
    """Extract the abstract section from opening paper text, or fall back to an opening excerpt."""
    cleaned = _clean_text(raw_text)[:12_000]
    if not cleaned:
        return "", False

    collecting = False
    collected: list[str] = []
    char_count = 0
    scanned_chars = 0

    for line in cleaned.splitlines():
        stripped = line.strip()
        if not collecting:
            if _BODY_INTRO_RE.match(stripped) or _ABS_NUM_STOP_RE.match(stripped):
                break
            m_inline = _ABS_HEAD_INLINE_RE.match(stripped) or (
                scanned_chars <= 3000 and _ABS_SUMMARY_INLINE_RE.match(stripped)
            )
            if m_inline:
                body = m_inline.group(1).strip()
                collecting = True
                if body:
                    collected.append(body)
                    char_count += len(body)
                continue
            if _ABS_HEAD_ONLY_RE.match(stripped) or (scanned_chars <= 3000 and _ABS_SUMMARY_ONLY_RE.match(stripped)):
                collecting = True
                continue
            scanned_chars += len(line) + 1
            continue

        if not stripped:
            if collected and collected[-1] != "":
                collected.append("")
            continue
        if _is_stray_metadata_line(stripped) or (char_count == 0 and _ABS_PREBODY_SKIP_RE.match(stripped)):
            continue
        if _ABS_STOP_RE.match(stripped) or _ABS_NUM_STOP_RE.match(stripped):
            break
        if _MD_HEADING_RE.match(stripped) and not _STRUCTURED_ABS_SUB_RE.match(stripped):
            break
        if char_count >= 120 and _SLICE_BOILERPLATE_LINE_RE.match(stripped):
            break

        collected.append(stripped)
        char_count += len(stripped) + 1
        if char_count >= cap + 400:
            break

    if collecting:
        abstract = _join_wrapped_lines(collected)
        if len(abstract) >= 24:
            return _trim_word_boundary(abstract, cap), True

    return _trim_word_boundary(cleaned, min(cap, 1800)), False


def _extract_from_blocks(blocks: list[dict[str, Any]], *, cap: int = 2500) -> tuple[str, bool]:
    """Extract abstract from ordered early source_blocks, preferring blocks tagged with an Abstract section."""
    if not blocks:
        return "", False
    abs_blocks: list[str] = []
    seen_abs = False
    for b in blocks:
        sec = str(b.get("section") or "").strip()
        txt = str(b.get("text") or "").strip()
        if not txt:
            continue
        if re.fullmatch(r"abstract", sec, re.I):
            seen_abs = True
            if _ABS_HEAD_ONLY_RE.match(txt):
                continue
            m_in = _ABS_HEAD_INLINE_RE.match(txt)
            abs_blocks.append(m_in.group(1).strip() if m_in else txt)
        elif seen_abs:
            break
    if abs_blocks:
        joined = "\n\n".join(p for p in abs_blocks if p).strip()
        if len(joined) >= 24:
            return _trim_word_boundary(joined, cap), True

    combined = "\n\n".join(str(b.get("text") or "").strip() for b in blocks if str(b.get("text") or "").strip())
    return extract_abstract_from_text(combined, cap=cap)


def _resolve_source_abstract(
    ws: Workspace,
    sid: str,
    kind: str,
    blocks: list[dict[str, Any]],
    *,
    cap: int = 2500,
    allow_fallback: bool = True,
    abstract_text: str = "",
    abstract_status: str = "",
) -> dict[str, Any]:
    """Single canonical priority order shared by single and batch abstract extraction."""
    if abstract_status == "found" and abstract_text.strip():
        return {"text": _trim_word_boundary(abstract_text, cap), "is_abstract": True}

    raw_head = read_source_opening_text(ws, sid, kind, blocks=blocks, max_chars=14_000)
    if abstract_status == "none":
        if not allow_fallback:
            return {"text": "", "is_abstract": False}
        cleaned = _clean_text(raw_head)
        return {"text": _trim_word_boundary(cleaned, min(cap, 1800)) if cleaned else "", "is_abstract": False}

    r_text, r_is_abs = extract_abstract_from_text(raw_head, cap=cap) if raw_head else ("", False)
    if r_is_abs and r_text:
        return {"text": r_text, "is_abstract": True}
    b_text, b_is_abs = _extract_from_blocks(blocks, cap=cap)
    if b_is_abs and b_text:
        return {"text": b_text, "is_abstract": True}
    if not allow_fallback:
        return {"text": "", "is_abstract": False}
    return {"text": r_text or b_text, "is_abstract": False}


def get_source_abstract(
    ws: Workspace,
    ref: str,
    *,
    cap: int = 2500,
    allow_fallback: bool = True,
) -> dict[str, Any]:
    """Return ``{"text": str, "is_abstract": bool}`` for a source from persisted cache or opening pages/blocks."""
    row = ws.db.conn.execute(
        "SELECT id, kind, abstract_text, abstract_status FROM sources WHERE id = ? OR slug = ?",
        (ref, ref),
    ).fetchone()
    if row is None:
        return {"text": "", "is_abstract": False}
    sid = str(row["id"])
    kind = str(row["kind"])
    abs_text = str(row["abstract_text"] or "")
    abs_status = str(row["abstract_status"] or "")
    if abs_status == "found" and abs_text.strip():
        return {"text": _trim_word_boundary(abs_text, cap), "is_abstract": True}
    if abs_status == "none" and not allow_fallback:
        return {"text": "", "is_abstract": False}

    blk_rows = [
        dict(r)
        for r in ws.db.conn.execute(
            """SELECT section, text FROM source_blocks
               WHERE source_id = ? AND (page IS NULL OR page <= 2)
               ORDER BY COALESCE(page, line_start, 0), rowid
               LIMIT 40""",
            (sid,),
        ).fetchall()
    ]
    return _resolve_source_abstract(
        ws,
        sid,
        kind,
        blk_rows,
        cap=cap,
        allow_fallback=allow_fallback,
        abstract_text=abs_text,
        abstract_status=abs_status,
    )


def get_abstracts_by_source(
    ws: Workspace,
    source_ids: list[str] | None = None,
    *,
    cap: int = 2500,
    allow_fallback: bool = True,
) -> dict[str, dict[str, Any]]:
    """Batch-fetch extracted abstracts for non-manuscript sources (bounded SQL + shared canonical priority)."""
    if source_ids is not None:
        clean_ids = list(dict.fromkeys(str(s).strip() for s in source_ids if str(s).strip()))
        if not clean_ids:
            return {}
        src_rows = ws.db.conn.execute(
            f"SELECT id, kind, abstract_text, abstract_status FROM sources WHERE id IN ({JSON_EACH_SQL}) AND kind != 'manuscript'",
            (json_id_array(clean_ids),),
        ).fetchall()
    else:
        src_rows = ws.db.conn.execute(
            "SELECT id, kind, abstract_text, abstract_status FROM sources WHERE kind != 'manuscript'"
        ).fetchall()

    if not src_rows:
        return {}

    meta_by_id = {
        str(r["id"]): (str(r["kind"]), str(r["abstract_text"] or ""), str(r["abstract_status"] or ""))
        for r in src_rows
    }
    need_blocks_sids = [
        sid
        for sid, (_, abs_t, abs_s) in meta_by_id.items()
        if not (abs_s == "found" and abs_t.strip()) and not (abs_s == "none" and not allow_fallback)
    ]
    blocks_by_src: dict[str, list[dict[str, Any]]] = {}
    if need_blocks_sids:
        blk_rows = ws.db.conn.execute(
            f"""SELECT source_id, section, text FROM (
                    SELECT source_id, section, text,
                           ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY COALESCE(page, line_start, 0), rowid) AS rn
                    FROM source_blocks
                    WHERE source_id IN ({JSON_EACH_SQL}) AND (page IS NULL OR page <= 2)
                )
                WHERE rn <= 40
                ORDER BY source_id, rn""",
            (json_id_array(need_blocks_sids),),
        ).fetchall()
        for r in blk_rows:
            blocks_by_src.setdefault(str(r["source_id"]), []).append({"section": r["section"], "text": r["text"]})

    return {
        sid: _resolve_source_abstract(
            ws,
            sid,
            kind,
            blocks_by_src.get(sid) or [],
            cap=cap,
            allow_fallback=allow_fallback,
            abstract_text=abs_t,
            abstract_status=abs_s,
        )
        for sid, (kind, abs_t, abs_s) in meta_by_id.items()
    }


def split_sentences(text: str) -> list[str]:
    """Split prose into sentences while respecting common academic abbreviations and decimal numbers."""
    clean = " ".join(str(text or "").split())
    if not clean:
        return []
    sentences: list[str] = []
    start = 0
    for m in _SENT_END_RE.finditer(clean):
        end = m.end()
        # Avoid splitting inside decimal numbers like "3.5" or version strings "2.5.1"
        if end < len(clean) and not clean[end].isspace():
            continue
        candidate = clean[start:end].strip()
        if not candidate:
            continue
        # Skip sentence break after known abbreviations (unless ending with ? or !)
        if candidate.endswith(".") and _ABBREV_RE.search(candidate):
            continue
        sentences.append(candidate)
        start = end
        while start < len(clean) and clean[start].isspace():
            start += 1
    if start < len(clean):
        tail = clean[start:].strip()
        if tail:
            sentences.append(tail)
    return sentences


def clamp_sentences(text: str, *, max_sentences: int = 2, max_chars: int = 500) -> str:
    """Keep at most ``max_sentences`` clean sentences, bounded to ``max_chars`` characters."""
    clean = " ".join(str(text or "").split()).strip()
    if not clean:
        return ""
    sents = split_sentences(clean)
    if not sents:
        return _trim_word_boundary(clean, max_chars)
    chosen = " ".join(sents[: max(1, max_sentences)]).strip()
    if len(chosen) <= max_chars:
        return chosen
    # If 2 sentences exceed max_chars, prefer 1 intact sentence if it fits
    if len(sents) > 1 and len(sents[0]) <= max_chars:
        return sents[0]
    return _trim_word_boundary(chosen, max_chars)


def screening_tokens(text: str, *, stop_words: frozenset[str] = _STOP_WORDS) -> set[str]:
    """Extract normalized content tokens for deterministic screening heuristics."""
    return {
        w
        for w in re.findall(r"[a-z0-9]{3,}", grounding.fold(text))
        if w not in stop_words
    }


def token_stem_match(tok_a: str, tok_b: str) -> bool:
    """Lightweight morphological/prefix match (e.g. team/teamwork, collaborate/collaboration)."""
    if tok_a == tok_b:
        return True
    shorter, longer = (tok_a, tok_b) if len(tok_a) <= len(tok_b) else (tok_b, tok_a)
    if len(shorter) < 4:
        return False
    if longer.startswith(shorter):
        if len(shorter) >= 5:
            return True
        return longer[len(shorter):] in _SHORT_STEM_SUFFIXES
    if len(shorter) >= 6:
        pref = 0
        for a, b in zip(shorter, longer):
            if a != b:
                break
            pref += 1
        if pref >= 6 and pref / len(shorter) >= 0.7:
            return True
    return False


def pick_verbatim_reason_from_abstract(
    abstract: str,
    target_terms: list[str] | set[str],
    *,
    max_sentences: int = 2,
    max_chars: int = 500,
) -> str:
    """Select 1 (max 2) verbatim sentence(s) from ``abstract`` that best match ``target_terms``."""
    sents = split_sentences(abstract)
    if not sents:
        return ""
    terms = [t for t in target_terms if t]
    if not terms:
        return clamp_sentences(sents[0], max_sentences=1, max_chars=max_chars)

    scored: list[tuple[int, set[str], int, str]] = []
    for idx, sent in enumerate(sents):
        stoks = screening_tokens(sent)
        hits = {
            t
            for t in terms
            if t in stoks or any(token_stem_match(t, st) for st in stoks)
        }
        if hits:
            scored.append((len(hits), hits, idx, sent))

    if not scored:
        return ""

    # Pick highest-scoring sentence first; add a second sentence only if it adds new matched terms and fits max_chars.
    scored.sort(key=lambda x: (-x[0], x[2]))
    first = scored[0]
    picked_indices = [first[2]]
    covered = set(first[1])

    if max_sentences >= 2 and len(scored) > 1:
        best_second: tuple[int, int, str] | None = None
        for _, hits, idx, sent in scored[1:]:
            gain = len(hits - covered)
            if gain > 0 and (best_second is None or gain > best_second[0] or (gain == best_second[0] and idx < best_second[1])):
                best_second = (gain, idx, sent)
        if best_second is not None:
            cand_indices = sorted([first[2], best_second[1]])
            cand_text = " ".join(sents[i] for i in cand_indices)
            if len(cand_text) <= max_chars:
                picked_indices = cand_indices

    chosen = " ".join(sents[i] for i in sorted(picked_indices))
    return clamp_sentences(chosen, max_sentences=max_sentences, max_chars=max_chars)


def _folded_with_index_map(text: str) -> tuple[str, list[int]]:
    """Build a lowercase whitespace-collapsed string along with each character's original index in ``text``."""
    out_chars: list[str] = []
    idx_map: list[int] = []
    prev_space = True
    for i, ch in enumerate(text):
        low = ch.lower()
        # Normalize curly quotes & dashes for resilient verbatim matching
        if low in ("\u2018", "\u2019"):
            low = "'"
        elif low in ("\u201c", "\u201d"):
            low = '"'
        elif low in ("\u2013", "\u2014"):
            low = "-"
        if low.isspace():
            if not prev_space:
                out_chars.append(" ")
                idx_map.append(i)
                prev_space = True
        else:
            for c in low:
                out_chars.append(c)
                idx_map.append(i)
            prev_space = False
    if out_chars and out_chars[-1] == " ":
        out_chars.pop()
        idx_map.pop()
    return "".join(out_chars), idx_map


def find_abstract_spans(abstract: str, reason: str) -> list[dict[str, int]]:
    """Locate verbatim (or whitespace/case-normalized) spans of ``reason`` inside ``abstract``."""
    if not abstract or not reason:
        return []
    abs_fold, idx_map = _folded_with_index_map(abstract)
    if not abs_fold:
        return []

    def _locate(needle: str) -> tuple[int, int] | None:
        clean = needle.strip().strip('"\'“”‘’')
        if len(clean) < 12:
            return None
        n_fold, _ = _folded_with_index_map(clean)
        if len(n_fold) < 12:
            return None
        pos = abs_fold.find(n_fold)
        if pos < 0:
            return None
        orig_start = idx_map[pos]
        end_fold_idx = pos + len(n_fold) - 1
        orig_end = idx_map[end_fold_idx] + 1
        return orig_start, orig_end

    raw_spans: list[tuple[int, int]] = []
    whole = _locate(reason)
    if whole is not None:
        raw_spans.append(whole)
    else:
        # Try explicit quoted passages inside reason first, then individual sentences
        quoted = re.findall(r'["“]([^"”]{12,})["”]', reason)
        for q in quoted:
            hit = _locate(q)
            if hit is not None:
                raw_spans.append(hit)
        for sent in split_sentences(reason):
            hit = _locate(sent)
            if hit is not None:
                raw_spans.append(hit)
            else:
                # Try sub-clauses split on semicolons or colons
                for part in re.split(r"[;:]\s+", sent):
                    phit = _locate(part)
                    if phit is not None:
                        raw_spans.append(phit)

    if not raw_spans:
        return []
    raw_spans.sort()
    merged: list[list[int]] = [[raw_spans[0][0], raw_spans[0][1]]]
    for s, e in raw_spans[1:]:
        if s <= merged[-1][1] + 2:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    return [{"start": s, "end": e} for s, e in merged]

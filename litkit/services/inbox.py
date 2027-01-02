"""Inbox staging, page-1 bibliographic heuristic extraction & verification, and server-side inbox filing."""
from __future__ import annotations

import copy
import json
import os
import re
import shutil
import threading
import unicodedata
from pathlib import Path
from typing import Any

from .. import cleanup, grounding
from ..models import Actor, short_id
from . import venues as venues_svc
from ._common import distinct_venues
from ._pdf_extract import (
    INBOX_PAGE1_CAP,
    MAX_PDF_BYTES,
    TEXT_CAP,
    PdfUnreadableError,
    _check_pdf_header,
    _ingest_attr,
    _run_pdf_worker,
)
from .sources import delete_source, get_source, make_default_slug, set_study_profile
from .workspace import Workspace, atomic_write_bytes, dump_json, escape_prompt_tags, safe_child

INBOX_EXCERPT_CAP = 800
_INBOX_EXTS = frozenset({".pdf", ".txt", ".md"})
_INBOX_LOCK = threading.RLock()
_INBOX_ITEM_CACHE: dict[tuple[str, int, int, int, tuple[str, ...]], dict[str, Any]] = {}
_INBOX_CACHE_LOCK = threading.Lock()
_INBOX_CACHE_MAX = 128

_DOI_RE = re.compile(r"\b(10\.\d{4,9}/[^\s\"'<>\]\)]+)", re.I)
_STRICT_DOI_RE = re.compile(r"\A10\.\d{4,9}/\S+\Z")
_ARXIV_ID_RE = re.compile(r"\barxiv\s*:\s*\d{4}\.\d{4,5}(?:v\d+)?\b", re.I)
_URL_RE = re.compile(r"https?://\S+", re.I)
_IN_TEXT_CITE_RE = re.compile(
    r"\([^()]*[^\W\d_]{2,}\s*(?:et\s+al\.?)?,\s*(?:19|20)\d{2}[^()]*\)",
    re.UNICODE,
)
_RECEIVED_YEAR_RE = re.compile(r"\breceived\b.{0,35}?\b(?:19|20)\d{2}\b", re.I)
_YEAR_RE = re.compile(r"\b((?:19|20)\d{2})\b")
_PUB_YEAR_PRIORITY_RE = re.compile(
    r"(?:©|copyright|published(?:\s+online)?|accepted|available\s+online)\b.{0,40}?\b((?:19|20)\d{2})\b",
    re.I,
)
_DATE_YEAR_CTX_RE = re.compile(
    r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|"
    r"aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|"
    r"vol\.?|issue|pp\.?|preprint|arxiv|proceedings|conference)\b.{0,40}?\b((?:19|20)\d{2})\b",
    re.I,
)
_TITLE_SKIP_RE = re.compile(
    r"^(?:<!--|https?://|www\.|doi\s*:|arxiv\s*:|issn\s*:|isbn\s*:|received\b|accepted\b|published\b|"
    r"available\s+online\b|contents\s+lists\b|copyright\b|©|preprint\b|open\s+access\b|"
    r"provided\s+proper\s+attribution\b|permission\s+to\s+make\b|all\s+rights\s+reserved\b|"
    r"(?:original|research|review)\s+article\b|article\b|letter\b|brief\s+report\b|editorial\b|"
    r"vol(?:ume)?\.?\s*\d|page\s+\d|\d+\s*$|"
    r".+\b\d+\s*\(\s*(?:19|20)\d{2}\s*\)\s*\d+\s*$)",
    re.I,
)
_SUPERSCRIPT_TRANS = str.maketrans({
    "\u00b2": " ", "\u00b3": " ", "\u00b9": " ",
    "\u2070": " ", "\u2071": " ", "\u2074": " ", "\u2075": " ", "\u2076": " ",
    "\u2077": " ", "\u2078": " ", "\u2079": " ", "\u207a": " ", "\u207b": " ",
    "\u2080": " ", "\u2081": " ", "\u2082": " ", "\u2083": " ", "\u2084": " ",
    "\u2085": " ", "\u2086": " ", "\u2087": " ", "\u2088": " ", "\u2089": " ",
    "*": " ", "\u2020": " ", "\u2021": " ", "\u00a7": " ", "\u00b6": " ",
})
_GLUED_FOOTNOTE_RE = re.compile(r"([^\W\d_]{2,})\d+(?:[,;]\s*\d+)*\b", re.UNICODE)
_AUTHOR_SKIP_RE = re.compile(
    r"\b(?:university|institute|department|college|school|faculty|hospital|laboratory|lab|center|centre|"
    r"abstract|introduction|keywords|received|accepted|published|copyright|preprint|arxiv|doi|http|www|figure|table|"
    r"correspondence|email|github|proceedings|conference|journal|volume|pages|google|microsoft|meta|deepmind|"
    r"openai|anthropic|brain|research|attribution|permission)\b",
    re.I,
)
_TITLE_CONT_STOP_RE = re.compile(
    r"^(?:\d+\s+)?(?:department\s+of|school\s+of|faculty\s+of|institute\s+(?:of|for)|"
    r"university\s+of|college\s+of|center\s+for|centre\s+for|division\s+of|"
    r"correspondence|email|e-mail|keywords?|abstract|summary|introduction)\b",
    re.I,
)
_NAME_PARTICLES = frozenset({
    "van", "von", "de", "del", "der", "den", "la", "le", "da", "di", "du", "dos", "das", "ter", "ten",
    "al", "el", "bin", "ibn", "st", "st.",
})

_atomic_write_bytes = atomic_write_bytes


def _norm_page1_tokens(text: str, *, strip_footnotes: bool = False) -> list[str]:
    """De-hyphenate line breaks, optionally strip haystack footnote markers, fold diacritics, return Unicode word tokens."""
    t = cleanup.chars(str(text or ""))
    t = re.sub(r"[-\u2010\u2011\u2012\u2043]\s*\n\s*", "", t)
    if strip_footnotes:
        t = t.translate(_SUPERSCRIPT_TRANS)
        t = _GLUED_FOOTNOTE_RE.sub(r"\1", t)
    t = unicodedata.normalize("NFKD", t)
    t = "".join(ch for ch in t if not unicodedata.combining(ch))
    return re.findall(r"[^\W_]+", t.casefold(), flags=re.UNICODE)


def _tokens_match(needle: list[str], hay: list[str]) -> bool:
    """True when `needle` occurs contiguously in `hay` (allowing a single-letter middle initial gap)."""
    n, m = len(needle), len(hay)
    if not n or n > m:
        return False
    for i in range(m - n + 1):
        if hay[i : i + n] == needle:
            return True
    if n >= 2:
        for i in range(m):
            if hay[i] != needle[0]:
                continue
            pos, j = i + 1, 1
            while j < n and pos < m:
                if hay[pos] == needle[j]:
                    pos += 1
                    j += 1
                elif len(hay[pos]) == 1 and hay[pos].isalpha() and pos + 1 < m and hay[pos + 1] == needle[j]:
                    pos += 2
                    j += 1
                else:
                    break
            if j == n:
                return True
    return False


def _verify_printed_on_page1(value: str, page1_text: str) -> bool:
    """Verify a bibliographic field is genuinely printed on page 1 (forgiving line breaks, diacritics, footnotes)."""
    clean = " ".join(str(value or "").split())
    if not clean or not page1_text or "<!--" in clean or "-->" in clean:
        return False
    if any(ord(ch) in grounding.SUPERS or ord(ch) in _SUPERSCRIPT_TRANS for ch in clean):
        return False
    dehyph = re.sub(r"[-\u2010\u2011\u2012\u2043]\s*\n\s*", "", str(page1_text))
    folded_val = grounding.fold(clean)
    if not folded_val or not any(ch.isalnum() for ch in folded_val):
        return False
    if grounding.find(grounding.fold(dehyph), folded_val) >= 0:
        return True
    if _DOI_RE.search(clean):
        doi_joined = re.sub(r"([/\-\u2010\u2011\u2012\u2043])\s*\n\s*", r"\1", str(page1_text))
        return grounding.find(grounding.fold(doi_joined), folded_val) >= 0
    if any(unicodedata.category(ch) in ("Cc", "Cf", "Co", "Cs", "So") for ch in clean):
        return False
    non_space = [ch for ch in clean if not ch.isspace()]
    if non_space and sum(1 for ch in non_space if not ch.isalnum()) * 2 > len(non_space):
        return False
    val_tokens = _norm_page1_tokens(clean, strip_footnotes=False)
    page_tokens = _norm_page1_tokens(page1_text, strip_footnotes=True)
    if not val_tokens or not page_tokens:
        return False
    if _tokens_match(val_tokens, page_tokens):
        return True
    if "," in clean:
        parts = [p.strip() for p in clean.split(",", 1)]
        if parts[0] and parts[1]:
            flipped = _norm_page1_tokens(f"{parts[1]} {parts[0]}", strip_footnotes=False)
            if flipped and _tokens_match(flipped, page_tokens):
                return True
    return False


def get_source_full_text(ws: Workspace, ref: str, *, cap: int = 200_000) -> str:
    """Read full extracted text for a source from raw.md (or source_blocks) for bounded verification."""
    src = get_source(ws, ref)
    mdir = ws.source_dir(src["id"], src["kind"])
    raw_path = safe_child(mdir, "raw.md")
    if raw_path.is_file():
        return raw_path.read_text(encoding="utf-8", errors="replace")[:cap]
    rows = ws.db.conn.execute(
        "SELECT text FROM source_blocks WHERE source_id = ? ORDER BY rowid",
        (src["id"],),
    ).fetchall()
    return "\n\n".join(r["text"] for r in rows if r["text"]).strip()[:cap]


def get_source_page1(ws: Workspace, ref: str) -> str:
    """Read page 1 text for a source from raw.md (up to <!-- page 2 -->) or source_blocks."""
    src = get_source(ws, ref)
    mdir = ws.source_dir(src["id"], src["kind"])
    raw_path = safe_child(mdir, "raw.md")
    if raw_path.is_file():
        raw_md = raw_path.read_text(encoding="utf-8", errors="replace")
        head = re.split(r"<!--\s*page\s+2\s*-->", raw_md, maxsplit=1)[0]
        head = re.sub(r"<!--\s*(?:page|line)\s+\d+\s*-->", "", head).strip()
        if head:
            return head[:INBOX_PAGE1_CAP]
    rows = ws.db.conn.execute(
        "SELECT text FROM source_blocks WHERE source_id = ? AND (page = 1 OR page IS NULL) ORDER BY rowid",
        (src["id"],),
    ).fetchall()
    return "\n\n".join(r["text"] for r in rows if r["text"]).strip()[:INBOX_PAGE1_CAP]


def _clean_meta_text(val: str, max_len: int) -> str:
    clean = " ".join(str(val or "").split())
    if not clean or len(clean) > max_len or "![" in clean or "<" in clean or ">" in clean:
        return ""
    if "http://" in clean.lower() or "https://" in clean.lower() or "//" in clean:
        return ""
    return clean


def _is_name_token(tok: str, *, allow_particle: bool = False) -> bool:
    if not tok:
        return False
    low = tok.lower()
    if allow_particle and low in _NAME_PARTICLES:
        return True
    clean = tok.rstrip(".")
    if len(clean) == 1 and clean.isalpha() and clean.isupper():
        return True
    if not tok[0].isalpha() or not tok[0].isupper():
        return False
    return all(ch.isalpha() or ch in "'’-" for ch in tok)


def _looks_like_person_name(cand: str) -> bool:
    c = _clean_meta_text(cand, 80)
    if not c or "@" in c or _AUTHOR_SKIP_RE.search(c):
        return False
    c = re.sub(r"\s*\(\d{4}\)\s*$", "", c).strip()
    c = c.translate(_SUPERSCRIPT_TRANS)
    c = _GLUED_FOOTNOTE_RE.sub(r"\1", c).strip(" ,;*†‡0123456789")
    tokens = c.split()
    if not (2 <= len(tokens) <= 5):
        return False
    if not _is_name_token(tokens[0], allow_particle=False):
        return False
    if not _is_name_token(tokens[-1], allow_particle=False):
        return False
    return all(_is_name_token(tok, allow_particle=True) for tok in tokens[1:-1])


def _split_author_candidates(line: str) -> list[str]:
    stripped = re.sub(r"\s*\((?:19|20)\d{2}\)\s*", " ", str(line or ""))
    stripped = stripped.translate(_SUPERSCRIPT_TRANS)
    stripped = _GLUED_FOOTNOTE_RE.sub(r"\1", stripped)
    if ";" in stripped or "·" in stripped or "•" in stripped:
        raw_parts = re.split(r"\s*(?:;|·|•|\band\b|\bund\b|&)\s*", stripped, flags=re.I)
    else:
        raw_parts = re.split(r"\s*(?:,|\band\b|\bund\b|&)\s*", stripped, flags=re.I)
    out: list[str] = []
    for p in raw_parts:
        seg = p.strip(" ,;*†‡0123456789")
        if not seg or re.fullmatch(r"et\s+al\.?", seg, re.I):
            continue
        if "," in seg:
            last_p, first_p = [x.strip() for x in seg.split(",", 1)]
            if last_p and first_p and len(last_p.split()) == 1:
                seg = f"{first_p} {last_p}"
        c = " ".join(seg.split())
        if _looks_like_person_name(c):
            out.append(c)
        else:
            return []
    return out


def _extract_pub_year(
    dehyph: str,
    raw: str,
    *,
    title: str = "",
    pdf_meta: dict[str, Any] | None = None,
) -> int | None:
    """Extract publication year skipping arXiv IDs, DOIs, URLs, received dates, and in-text citations."""
    masked = _ARXIV_ID_RE.sub(" ", dehyph)
    masked = _DOI_RE.sub(" ", masked)
    masked = _URL_RE.sub(" ", masked)
    masked = _IN_TEXT_CITE_RE.sub(" ", masked)

    def _first_valid(cands: list[int]) -> int | None:
        for y in cands:
            if 1900 <= y <= 2099 and _verify_printed_on_page1(str(y), raw):
                return y
        return None

    prio_years = [int(m.group(1)) for m in _PUB_YEAR_PRIORITY_RE.finditer(masked)]
    if hit := _first_valid(prio_years):
        return hit

    no_received = _RECEIVED_YEAR_RE.sub(" ", masked)
    date_years = [int(m.group(1)) for m in _DATE_YEAR_CTX_RE.finditer(no_received)]
    if hit := _first_valid(date_years):
        return hit

    no_title = no_received
    if title:
        no_title = re.sub(re.escape(title), " ", no_received, flags=re.I)
    non_title_years = [int(m.group(1)) for m in _YEAR_RE.finditer(no_title)]
    if hit := _first_valid(non_title_years):
        return hit

    meta = pdf_meta if isinstance(pdf_meta, dict) else {}
    for k in ("creationDate", "modDate"):
        if m_dt := re.search(r"((?:19|20)\d{2})", str(meta.get(k) or "")):
            yv = int(m_dt.group(1))
            if 1900 <= yv <= 2099 and _verify_printed_on_page1(str(yv), raw):
                return yv

    fallback_years = [int(m.group(1)) for m in _YEAR_RE.finditer(masked)]
    return _first_valid(fallback_years)


def extract_page1_heuristic(
    page1_text: str,
    *,
    pdf_meta: dict[str, Any] | None = None,
    existing_venues: list[str] | tuple[str, ...] = (),
) -> dict[str, Any]:
    """Deterministic offline extractor for page-1-verified title, authors, year, venue, and DOI (plus PDF metadata)."""
    raw = str(page1_text or "")
    if not raw.strip():
        return {"title": "", "authors": [], "year": None, "venue": "", "venue_raw": "", "doi": ""}

    dehyph = re.sub(r"[-\u2010\u2011\u2012\u2043]\s*\n\s*", "", raw)
    meta = pdf_meta if isinstance(pdf_meta, dict) else {}

    doi = ""
    if dm := _DOI_RE.search(dehyph):
        cand_doi = dm.group(1).rstrip(".,;:)]}>")
        if _verify_printed_on_page1(cand_doi, raw):
            doi = cand_doi

    title = ""
    title_line_idx = -1
    emb_title = _clean_meta_text(str(meta.get("title") or ""), 240)
    if emb_title and len(emb_title) >= 4 and _verify_printed_on_page1(emb_title, raw):
        title = emb_title
    lines = [" ".join(ln.lstrip("#").strip().split()) for ln in raw.splitlines()]
    for idx, ln in enumerate(lines[:25]):
        if not ln:
            if title and title_line_idx >= 0:
                break
            continue
        if re.match(r"^(?:abstract|summary|introduction|keywords?)\b", ln, re.I):
            break
        if len(ln) < 4 or len(ln) > 240:
            if title and title_line_idx >= 0:
                break
            continue
        if "@" in ln or _TITLE_SKIP_RE.match(ln):
            if title and title_line_idx >= 0:
                break
            continue
        words = re.findall(r"[^\W\d_]{2,}", ln, re.UNICODE)
        if len(words) < 2 and len(ln) < 12:
            if title and title_line_idx >= 0:
                break
            continue
        if title:
            if _verify_printed_on_page1(ln, title) or _verify_printed_on_page1(title, ln):
                title_line_idx = idx
                continue
            if title_line_idx >= 0:
                break
        elif _clean_meta_text(ln, 240) and _verify_printed_on_page1(ln, raw):
            title = _clean_meta_text(ln, 240)
            title_line_idx = idx
            for cont_idx in range(idx + 1, min(idx + 3, len(lines))):
                nxt = lines[cont_idx]
                if not nxt or len(nxt) > 160 or "@" in nxt or _TITLE_SKIP_RE.match(nxt):
                    break
                if re.match(r"^(?:abstract|summary|introduction|keywords?)\b", nxt, re.I):
                    break
                if _TITLE_CONT_STOP_RE.match(nxt) or _split_author_candidates(nxt):
                    break
                if re.fullmatch(r"[\d\s\-–—().,]+", nxt):
                    break
                nxt_words = re.findall(r"[^\W\d_]{2,}", nxt, re.UNICODE)
                if not nxt_words:
                    break
                if venues_svc.extract_venue_from_text(nxt)[0]:
                    break
                joined = _clean_meta_text(f"{title} {nxt}", 240)
                if joined and _verify_printed_on_page1(joined, raw):
                    title = joined
                    title_line_idx = cont_idx
                else:
                    break
            break

    year = _extract_pub_year(dehyph, raw, title=title, pdf_meta=meta)

    authors: list[str] = []
    seen_a: set[str] = set()
    emb_author = str(meta.get("author") or "").strip()
    if emb_author:
        for cand in _split_author_candidates(emb_author):
            if cand not in seen_a and not (title and _verify_printed_on_page1(cand, title)) and _verify_printed_on_page1(cand, raw):
                seen_a.add(cand)
                authors.append(cand)
    if not authors:
        start_idx = title_line_idx + 1 if title_line_idx >= 0 else 1
        for ln in lines[start_idx : start_idx + 6]:
            if not ln:
                continue
            if re.match(r"^(?:abstract|summary|introduction|keywords?)\b", ln, re.I):
                break
            if len(ln) > 240 or _AUTHOR_SKIP_RE.search(ln):
                continue
            cands = _split_author_candidates(ln)
            if cands:
                for cand in cands:
                    if cand not in seen_a and not (title and _verify_printed_on_page1(cand, title)) and _verify_printed_on_page1(cand, raw):
                        seen_a.add(cand)
                        authors.append(cand)
                if authors:
                    break

    canon_venue, raw_venue = venues_svc.extract_venue_from_text(
        raw,
        pdf_meta=meta,
        existing_venues=existing_venues,
        title=title,
    )
    return {
        "title": title,
        "authors": authors[:50],
        "year": year,
        "venue": canon_venue,
        "venue_raw": raw_venue if raw_venue != canon_venue else "",
        "doi": doi,
    }


def _inbox_id(name: str) -> str:
    return short_id("inb", name, length=10)


def _receipt_path(ws: Workspace, item_path: Path) -> Path:
    return ws.inbox_dir / f".{item_path.name}.litkit.json"


def _read_receipt(ws: Workspace, item_path: Path) -> dict[str, Any]:
    rp = _receipt_path(ws, item_path)
    if not rp.is_file() or rp.is_symlink():
        return {}
    try:
        data = json.loads(rp.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _receipt_unreadable_for(receipt: dict[str, Any], st: os.stat_result) -> str:
    """Return persisted unreadable reason when receipt matches the current file's mtime_ns and size."""
    info = receipt.get("unreadable")
    if isinstance(info, dict):
        if info.get("mtime_ns") == st.st_mtime_ns and info.get("size") == st.st_size:
            return str(info.get("reason") or "could not be read")
    return ""


def _persist_inbox_unreadable(ws: Workspace, item_path: Path, st: os.stat_result, reason: str) -> None:
    """Persist unreadable status on the inbox item's receipt JSON keyed by file mtime_ns and size."""
    with _INBOX_LOCK:
        receipt = _read_receipt(ws, item_path)
        receipt["unreadable"] = {
            "mtime_ns": st.st_mtime_ns,
            "size": st.st_size,
            "reason": str(reason or "could not be read"),
        }
        try:
            atomic_write_bytes(_receipt_path(ws, item_path), dump_json(receipt).encode("utf-8"))
        except OSError:
            pass


def _read_inbox_page1_checked(p: Path) -> tuple[str, dict[str, Any], str, bool]:
    """Read page 1 text and metadata for an inbox item inside the isolated PDF worker; return (text, meta, error, transient)."""
    from .ingest import _decode_transcript_prefix

    if p.suffix.lower() == ".pdf":
        try:
            _check_pdf_header(p)
            worker = _ingest_attr("_run_pdf_worker", _run_pdf_worker)
            res = worker(p, mode="page1")
            return str(res.get("page1") or ""), dict(res.get("pdf_meta") or {}), "", False
        except TimeoutError as exc:
            return "", {}, str(exc) or "PDF worker pool busy", True
        except (PdfUnreadableError, ValueError) as exc:
            return "", {}, str(exc) or "could not be read", False
        except Exception:
            return "", {}, f"{p.name} could not be read", False
    try:
        return _decode_transcript_prefix(p, INBOX_PAGE1_CAP), {}, "", False
    except ValueError as exc:
        return "", {}, str(exc) or f"{p.name} could not be read", False
    except Exception:
        return "", {}, f"{p.name} could not be read", False


def _build_inbox_item(ws: Workspace, p: Path) -> dict[str, Any]:
    st = p.stat()
    rp = _receipt_path(ws, p)
    rp_mtime = rp.stat().st_mtime_ns if (rp.is_file() and not rp.is_symlink()) else 0
    existing_venues = tuple(distinct_venues(ws))
    cache_key = (str(p), st.st_mtime_ns, st.st_size, rp_mtime, existing_venues)
    with _INBOX_CACHE_LOCK:
        cached = _INBOX_ITEM_CACHE.get(cache_key)
        if cached is not None:
            return copy.deepcopy(cached)
    receipt = _read_receipt(ws, p)
    default_kind = "transcript" if p.suffix.lower() in (".txt", ".md") else "paper"
    unreadable_reason = _receipt_unreadable_for(receipt, st)
    transient_error = False
    if unreadable_reason:
        page1, pdf_meta = "", {}
    else:
        page1, pdf_meta, unreadable_reason, transient_error = _read_inbox_page1_checked(p)
        if unreadable_reason and not transient_error:
            _persist_inbox_unreadable(ws, p, st, unreadable_reason)
            rp_mtime = rp.stat().st_mtime_ns if (rp.is_file() and not rp.is_symlink()) else rp_mtime
            cache_key = (str(p), st.st_mtime_ns, st.st_size, rp_mtime, existing_venues)
    escaped_p1 = escape_prompt_tags(page1)
    raw_meta = extract_page1_heuristic(page1, pdf_meta=pdf_meta, existing_venues=existing_venues)
    suggested_meta: dict[str, Any] = {}
    for k, v in raw_meta.items():
        if isinstance(v, str):
            suggested_meta[k] = escape_prompt_tags(v)
        elif isinstance(v, list):
            suggested_meta[k] = [escape_prompt_tags(x) if isinstance(x, str) else x for x in v]
        else:
            suggested_meta[k] = v
    item = {
        "inbox_id": _inbox_id(p.name),
        "filename": escape_prompt_tags(p.name),
        "size_bytes": st.st_size,
        "kind": str(receipt.get("kind") or default_kind),
        "collections": list(receipt.get("collections") or []),
        "title": str(receipt.get("title") or ""),
        "slug": str(receipt.get("slug") or ""),
        "study": str(receipt.get("study") or ""),
        "receipt": receipt,
        "unreadable": bool(unreadable_reason),
        "unreadable_reason": escape_prompt_tags(unreadable_reason) if unreadable_reason else "",
        "page1_text": escaped_p1,
        "page1_excerpt": escape_prompt_tags(page1[:INBOX_EXCERPT_CAP]),
        "suggested_meta": suggested_meta,
        "_raw_meta": raw_meta,
    }
    if not transient_error:
        with _INBOX_CACHE_LOCK:
            if len(_INBOX_ITEM_CACHE) >= _INBOX_CACHE_MAX:
                _INBOX_ITEM_CACHE.pop(next(iter(_INBOX_ITEM_CACHE)))
            _INBOX_ITEM_CACHE[cache_key] = item
    return copy.deepcopy(item)


def stage_upload(
    ws: Workspace,
    data: bytes,
    filename: str,
    *,
    kind: str = "paper",
    collections: list[str] | None = None,
    title: str = "",
    slug: str = "",
    study: str = "",
) -> dict[str, Any]:
    """Validate and atomically stage an uploaded PDF or UTF-8 transcript into inbox/ with a receipt JSON."""
    from .ingest import _decode_transcript_bytes, _truncate_utf8

    if kind not in ("paper", "transcript", "manuscript"):
        raise ValueError("kind must be paper, transcript, or manuscript")
    if not data:
        raise ValueError("uploaded file is empty")

    max_pdf = int(_ingest_attr("MAX_PDF_BYTES", MAX_PDF_BYTES))
    text_cap = int(_ingest_attr("TEXT_CAP", TEXT_CAP))
    raw_name = Path(str(filename or "")).name
    clean_name = re.sub(r"[\x00-\x1f\x7f/\\<>]+", "_", raw_name).lstrip(".")
    if kind in ("paper", "manuscript"):
        if len(data) > max_pdf:
            raise ValueError(f"PDF exceeds {max_pdf} byte limit")
        if not data.startswith(b"%PDF-"):
            raise ValueError("file does not start with %PDF- magic header")
        if not clean_name:
            clean_name = "upload.pdf"
        elif Path(clean_name).suffix.lower() != ".pdf":
            clean_name = f"{clean_name}.pdf"
    else:
        if len(data) > text_cap:
            raise ValueError(f"text file exceeds {text_cap} byte cap")
        decoded = _decode_transcript_bytes(data)
        if not decoded.strip():
            raise ValueError("transcript upload cannot be empty")
        if not clean_name:
            clean_name = "upload.txt"
        elif Path(clean_name).suffix.lower() not in (".txt", ".md"):
            clean_name = f"{clean_name}.txt"

    stem = _truncate_utf8(Path(clean_name).stem or "upload", 180).lstrip(".") or "upload"
    ext = Path(clean_name).suffix.lower()
    receipt = {
        "kind": kind,
        "collections": [str(c).strip() for c in (collections or []) if str(c).strip()],
        "title": title.strip(),
        "slug": slug.strip(),
        "study": study.strip(),
    }
    receipt_bytes = dump_json(receipt).encode("utf-8")
    with _INBOX_LOCK:
        cand_name = f"{stem}{ext}"
        n = 2
        while True:
            raw_dest = ws.inbox_dir / cand_name
            if raw_dest.exists() or raw_dest.is_symlink():
                suffix = f"-{n}"
                trunc_stem = _truncate_utf8(stem, max(1, 180 - len(suffix)))
                cand_name = f"{trunc_stem}{suffix}{ext}"
                n += 1
                continue
            dest = safe_child(ws.inbox_dir, cand_name)
            break
        rp = _receipt_path(ws, dest)
        try:
            atomic_write_bytes(rp, receipt_bytes)
            atomic_write_bytes(dest, data)
        except BaseException:
            dest.unlink(missing_ok=True)
            rp.unlink(missing_ok=True)
            raise
    res = _build_inbox_item(ws, dest)
    res.pop("_raw_meta", None)
    return res


def _list_inbox_items(ws: Workspace, *, include_manuscripts: bool = True) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for p in sorted(ws.inbox_dir.iterdir()):
        if p.name.startswith(".") or p.is_symlink() or not p.is_file() or p.suffix.lower() not in _INBOX_EXTS:
            continue
        if not include_manuscripts and str(_read_receipt(ws, p).get("kind") or "") == "manuscript":
            continue
        items.append(_build_inbox_item(ws, p))
    return items


def list_inbox(ws: Workspace, *, include_manuscripts: bool = True) -> list[dict[str, Any]]:
    """List waiting inbox PDFs and transcripts with receipt metadata, excerpts, and heuristic suggestions."""
    out = _list_inbox_items(ws, include_manuscripts=include_manuscripts)
    for item in out:
        item.pop("_raw_meta", None)
    return out


inbox_list = list_inbox


def _find_inbox_file(ws: Workspace, inbox_id: str) -> Path:
    for p in sorted(ws.inbox_dir.iterdir()):
        if (
            not p.name.startswith(".")
            and not p.is_symlink()
            and p.is_file()
            and p.suffix.lower() in _INBOX_EXTS
            and _inbox_id(p.name) == inbox_id
        ):
            return p
    raise LookupError(f"inbox item not found: {inbox_id}")


def file_inbox_item(
    ws: Workspace,
    inbox_id: str,
    *,
    title: str = "",
    authors: list[str] | None = None,
    year: int | None = None,
    venue: str = "",
    doi: str = "",
    slug: str | None = None,
    kind: str | None = None,
    collections: list[str] | None = None,
    study: str | None = None,
    use_filename: bool = False,
    actor: Actor = "agent",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """File one waiting inbox PDF or transcript server-side, honoring receipt defaults and page-1 verification."""
    from .ingest import (
        _decode_transcript_bytes,
        _decode_transcript_prefix,
        attach_manuscript_body,
        create_manuscript_dossier,
        ingest_pdf,
        ingest_transcript,
    )

    text_cap = int(_ingest_attr("TEXT_CAP", TEXT_CAP))
    with _INBOX_LOCK:
        target = _find_inbox_file(ws, inbox_id)
        receipt = _read_receipt(ws, target)
        is_text = target.suffix.lower() in (".txt", ".md")
        receipt_kind = str(receipt.get("kind") or "")
        eff_kind = kind or (receipt_kind or ("transcript" if is_text else "paper"))
        if actor == "agent" and (eff_kind == "manuscript" or receipt_kind == "manuscript"):
            raise ValueError("agents cannot file manuscripts")
        eff_collections = collections if collections is not None else list(receipt.get("collections") or [])
        receipt_study = str(receipt.get("study") or "").strip()
        eff_study = (study if study is not None else receipt_study).strip()
        study_from_receipt = study is None and bool(receipt_study)
        eff_slug = (slug or str(receipt.get("slug") or "")).strip() or None
        receipt_title = str(receipt.get("title") or "").strip()
        eff_title_in = (title.strip() or receipt_title) if actor == "human" else (receipt_title or title.strip())

        if eff_kind == "manuscript" and is_text:
            if target.stat().st_size > text_cap:
                raise ValueError(f"text file exceeds {text_cap} byte cap")
            raw_check = target.read_bytes()
            if len(raw_check) > text_cap:
                raise ValueError(f"text file exceeds {text_cap} byte cap")
            _decode_transcript_bytes(raw_check)
            dos = create_manuscript_dossier(ws, eff_title_in or target.stem, slug=eff_slug, actor="human")
            try:
                attach_fn = _ingest_attr("attach_manuscript_body", attach_manuscript_body)
                src = attach_fn(ws, dos["source"]["id"], target, filename=target.name, actor="human")
            except BaseException:
                try:
                    delete_source(ws, dos["source"]["id"], actor="human")
                except Exception:
                    with ws.db.transaction(actor="human", record_revision=False) as tx:
                        tx.conn.execute("DELETE FROM reviews WHERE manuscript_source_id = ?", (dos["source"]["id"],))
                        tx.conn.execute("DELETE FROM sources WHERE id = ?", (dos["source"]["id"],))
                    shutil.rmtree(ws.source_dir(dos["source"]["id"], "manuscript"), ignore_errors=True)
                raise
        elif is_text or eff_kind == "transcript":
            study_id: str | None = None
            if eff_study:
                srow = ws.db.conn.execute(
                    "SELECT id FROM studies WHERE id = ? OR name = ?",
                    (eff_study, eff_study),
                ).fetchone()
                if srow is not None:
                    study_id = srow["id"]
                elif actor == "human" or study_from_receipt:
                    study_id = set_study_profile(ws, eff_study, {}, actor="human")["id"]
            if actor == "human":
                final_title = eff_title_in or target.stem
            elif use_filename:
                final_title = receipt_title or target.stem
            elif receipt_title:
                final_title = receipt_title
            else:
                p1_txt = _decode_transcript_prefix(target, INBOX_PAGE1_CAP)
                final_title = eff_title_in if _verify_printed_on_page1(eff_title_in, p1_txt) else target.stem
            src = ingest_transcript(
                ws,
                target,
                title=final_title,
                study_id=study_id,
                slug=eff_slug or make_default_slug(final_title, None, None),
                collections=eff_collections,
                actor=actor,
                model=model,
                session_id=session_id,
                _allow_agent_inbox=True,
            )
        else:
            _check_pdf_header(target)
            st = target.stat()
            unreadable_reason = _receipt_unreadable_for(receipt, st)
            if unreadable_reason:
                raise PdfUnreadableError(unreadable_reason)
            try:
                worker = _ingest_attr("_run_pdf_worker", _run_pdf_worker)
                p1_res = worker(target, mode="page1")
            except PdfUnreadableError as exc:
                _persist_inbox_unreadable(ws, target, st, str(exc))
                raise
            p1 = str(p1_res.get("page1") or "")

            if actor == "human":
                checked_title = eff_title_in or target.stem
                checked_authors = [str(a).strip() for a in (authors or []) if str(a).strip()]
                checked_year = year
                checked_venue = venue.strip()
                checked_doi = doi.strip()
            else:
                checked_title = (
                    receipt_title
                    if receipt_title
                    else (
                        target.stem
                        if use_filename
                        else (eff_title_in if _verify_printed_on_page1(eff_title_in, p1) else target.stem)
                    )
                )
                checked_authors = [str(a).strip() for a in (authors or []) if _verify_printed_on_page1(str(a), p1)]
                checked_year = year if (year is not None and 1900 <= year <= 2099 and _verify_printed_on_page1(str(year), p1)) else None
                raw_v = venue.strip()
                if raw_v and _verify_printed_on_page1(raw_v, p1):
                    checked_venue = raw_v
                elif raw_v:
                    p1_canon, _ = venues_svc.extract_venue_from_text(p1)
                    norm_v = venues_svc.normalize_venue(raw_v)
                    checked_venue = norm_v if (p1_canon and norm_v and p1_canon.lower() == norm_v.lower()) else ""
                else:
                    checked_venue = ""
                raw_doi = doi.strip()
                checked_doi = raw_doi if (_STRICT_DOI_RE.match(raw_doi) and _verify_printed_on_page1(raw_doi, p1)) else ""

            try:
                src = ingest_pdf(
                    ws,
                    target,
                    title=checked_title,
                    authors=checked_authors,
                    year=checked_year,
                    venue=checked_venue,
                    doi=checked_doi,
                    slug=eff_slug or make_default_slug(checked_title, checked_authors, checked_year),
                    kind=eff_kind if eff_kind in ("paper", "manuscript") else "paper",
                    collections=eff_collections,
                    auto_meta=False,
                    actor=actor,
                    model=model,
                    session_id=session_id,
                )
            except PdfUnreadableError as exc:
                _persist_inbox_unreadable(ws, target, st, str(exc))
                raise

        target.unlink(missing_ok=True)
        _receipt_path(ws, target).unlink(missing_ok=True)
        return src


inbox_file = file_inbox_item


def run_inbox_offline(
    ws: Workspace,
    *,
    include_manuscripts: bool = True,
    actor: Actor = "human",
) -> dict[str, Any]:
    """File all waiting inbox items offline using page-1 heuristic metadata (zero LLM calls)."""
    from .ingest import DuplicateSourceError

    filed: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []
    for item in _list_inbox_items(ws, include_manuscripts=include_manuscripts):
        sugg = item.get("_raw_meta") or item.get("suggested_meta") or {}
        try:
            src = file_inbox_item(
                ws,
                item["inbox_id"],
                title=item.get("title") or sugg.get("title") or "",
                authors=sugg.get("authors") or [],
                year=sugg.get("year"),
                venue=sugg.get("venue") or "",
                doi=sugg.get("doi") or "",
                use_filename=True,
                actor=actor,
            )
            filed.append(src)
        except (DuplicateSourceError, ValueError, LookupError) as e:
            errors.append({"inbox_id": item["inbox_id"], "filename": item["filename"], "error": str(e)})
    return {"mode": "offline", "filed": filed, "errors": errors}


def delete_inbox_item(ws: Workspace, inbox_id: str) -> dict[str, Any]:
    """Remove a staged inbox file and its receipt JSON."""
    with _INBOX_LOCK:
        target = _find_inbox_file(ws, inbox_id)
        target.unlink(missing_ok=True)
        _receipt_path(ws, target).unlink(missing_ok=True)
    return {"deleted": True, "inbox_id": inbox_id, "filename": target.name}

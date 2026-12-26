"""Ingestion service: PDFs, transcripts, manuscript dossiers & attachments, inbox staging/filing, and PDF rendering."""
from __future__ import annotations

from collections import Counter
import codecs
import csv
import functools
import hashlib
import io
import json
import math
import os
import re
import secrets
import shutil
import signal
import sqlite3
import subprocess
import sys
import threading
import unicodedata
from pathlib import Path
from typing import Any

from .. import anchor, cleanup, grounding
from ..db import AuthorityError, index_block, index_figure, index_source, require_non_manuscript
from ..models import Actor, new_provenance, now_iso, short_id
from . import citations as citations_svc
from . import venues as venues_svc
from .sources import add_to_collection, get_source, make_default_slug, normalize_pdf_page_labels, set_study_profile
from .workspace import Workspace, dump_json, escape_prompt_tags, safe_child, slugify

MAX_PDF_BYTES = 200 * 1024 * 1024
MAX_PAGES = 2000
MAX_PIXELS = 50_000_000
TEXT_CAP = 20_000_000
INBOX_PAGE1_CAP = 8000
INBOX_EXCERPT_CAP = 800
PDF_PAGE1_TIMEOUT_SEC = 30.0
PDF_FULL_TIMEOUT_SEC = 120.0
PDF_WORKER_MEM_BYTES = 1536 * 1024 * 1024
_PDF_SEM = threading.Semaphore(4)
_INGEST_LOCK = threading.RLock()

_CAPTION_RE = re.compile(r"^(Figure|Fig\.|Table)\s+(\d+)[:.\s].+", re.I)
_DOI_RE = re.compile(r"\b(10\.\d{4,9}/[^\s\"'<>\]\)]+)", re.I)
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
_INBOX_EXTS = frozenset({".pdf", ".txt", ".md"})
_INBOX_LOCK = threading.RLock()
_INBOX_ITEM_CACHE: dict[tuple[str, int, int, int, tuple[str, ...]], dict[str, Any]] = {}
_INBOX_CACHE_LOCK = threading.Lock()
_INBOX_CACHE_MAX = 128

_TIME_RE = r"\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?"
_SPEAKER_LABEL = r"[^\W\d_][\w.'’-]*(?:[ \t][\w.'’-]+){0,3}"
_SPEAKER_RE = re.compile(
    rf"^[ \t]*(?:[\[(]?{_TIME_RE}[\])]?[ \t]+)?(?:\*\*|__)?({_SPEAKER_LABEL})"
    rf"(?:\*\*|__)?(?:[ \t]+[\[(]?{_TIME_RE}[\])]?)?[ \t]*:(?:\*\*|__)?(?=\s|$)"
)
_OTTER_SPEAKER_RE = re.compile(
    rf"^[ \t]*({_SPEAKER_LABEL})[ \t]{{1,}}[\[(]?{_TIME_RE}[\])]?[ \t]*$"
)
_VTT_VOICE_RE = re.compile(r"^[ \t]*<v(?:\.[^>\s]+)*[ \t]+([^>]+)>")
_VTT_CUE_RE = re.compile(rf"^[ \t]*{_TIME_RE}[ \t]+-->[ \t]+{_TIME_RE}.*$")
_NON_SPEAKER_LABELS = frozenset({
    "note", "notes", "reason", "reasons", "example", "examples", "summary", "context", "background",
    "question", "answer", "result", "results", "conclusion", "comment", "comments", "detail", "details",
    "topic", "theme", "issue", "point", "step", "tip", "warning", "hinweis", "frage", "antwort",
    "grund", "beispiel", "zusammenfassung", "kommentar", "ergebnis", "thema", "punkt", "notiz",
    "http", "https", "url", "date", "time", "duration", "webvtt",
})
_HEADING_RE = re.compile(r"^#{1,6}\s")
_LIST_RE = re.compile(r"^[ \t]*(?:[-*+]|\d+[.)])[ \t]+")


def _truncate_utf8(text: str, max_bytes: int) -> str:
    """Truncate a string so its UTF-8 encoding never exceeds `max_bytes` bytes."""
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    return encoded[:max_bytes].decode("utf-8", "ignore")


def _decode_transcript_bytes(data: bytes) -> str:
    """Decode transcript bytes cleanly, rejecting binary/PDF payloads."""
    for bom, enc in ((codecs.BOM_UTF8, "utf-8-sig"), (codecs.BOM_UTF16_LE, "utf-16"), (codecs.BOM_UTF16_BE, "utf-16")):
        if data.startswith(bom):
            return unicodedata.normalize("NFC", data.decode(enc))
    if b"\0" in data or data.startswith(b"%PDF-"):
        raise ValueError("transcript must be a plain text (.txt/.md) file")
    for enc in ("utf-8", "cp1252"):
        try:
            return unicodedata.normalize("NFC", data.decode(enc))
        except UnicodeDecodeError:
            pass
    return unicodedata.normalize("NFC", data.decode("latin-1"))


def _match_speaker_line(line: str) -> tuple[str, bool]:
    """Return `(label, is_explicitly_marked)` if `line` opens a speaker turn (colon, timestamp, Otter, or WebVTT)."""
    vm = _VTT_VOICE_RE.match(line)
    if vm:
        lbl = vm.group(1).strip()
        if lbl and len(lbl) <= 40:
            return lbl, True
    om = _OTTER_SPEAKER_RE.match(line)
    if om:
        lbl = om.group(1).strip()
        if lbl and len(lbl) <= 40 and lbl.lower() not in _NON_SPEAKER_LABELS:
            return lbl, True
    m = _SPEAKER_RE.match(line)
    if m:
        lbl = m.group(1).strip()
        if lbl and len(lbl) <= 30:
            is_marked = bool(re.search(r"\*\*|__|\d:\d\d", m.group(0)))
            return lbl, is_marked
    return "", False


def _is_plausible_single_speaker(label: str) -> bool:
    """True for a short capitalized speaker label like 'P2', 'Patient A.', or 'Dr. Lee' (excluding prose words)."""
    low = label.lower().strip(".")
    if not low or low in _NON_SPEAKER_LABELS:
        return False
    words = label.split()
    if not (1 <= len(words) <= 2) or len(label) > 24:
        return False
    return all(w[0].isupper() or w[0].isdigit() for w in words if w)


def _detect_speakers(lines: list[str]) -> set[str]:
    """Identify recurring or formatted speaker labels in a transcript."""
    counts: Counter[str] = Counter()
    marked: set[str] = set()
    for line in lines:
        if _VTT_CUE_RE.match(line) or line.strip().upper() == "WEBVTT":
            continue
        label, is_marked = _match_speaker_line(line)
        if not label:
            continue
        if is_marked:
            marked.add(label)
            counts[label] += 1
        elif label.lower().strip(".") not in _NON_SPEAKER_LABELS:
            counts[label] += 1
    known = {k for k, n in counts.items() if n >= 2} | marked
    if known:
        known |= {k for k in counts if _is_plausible_single_speaker(k)}
    return known


def _turn_speaker(line: str, known: set[str]) -> str:
    lbl, _ = _match_speaker_line(line)
    return lbl if lbl and lbl in known else ""


def _parse_transcript_units(lines: list[str]) -> tuple[list[dict[str, Any]], list[str]]:
    """Split transcript lines into speaker-aware, line-anchored units."""
    norm_lines = [unicodedata.normalize("NFC", ln) for ln in lines]
    known = _detect_speakers(norm_lines)
    raw_units: list[tuple[int, int, str, list[str], str]] = []
    cut = True
    for n, line in enumerate(norm_lines, 1):
        if not line.strip():
            cut = True
            continue
        if line.strip().upper() == "WEBVTT" or _VTT_CUE_RE.match(line):
            cut = True
            continue
        is_head = bool(_HEADING_RE.match(line.lstrip()))
        sp = _turn_speaker(line, known) if not is_head else ""
        if cut or is_head or _LIST_RE.match(line) or sp or not raw_units:
            kind = "heading" if is_head else ("turn" if sp else "line")
            raw_units.append((n, n, sp, [line], kind))
        else:
            start_n, _, prev_sp, prev_lines, prev_kind = raw_units[-1]
            prev_lines.append(line)
            raw_units[-1] = (start_n, n, prev_sp, prev_lines, prev_kind)
        cut = is_head

    blocks: list[dict[str, Any]] = []
    seen_speakers: list[str] = []
    section = ""
    for start_n, end_n, sp, ulines, kind in raw_units:
        text = "\n".join(ulines).strip()
        if not text:
            continue
        if kind == "heading":
            section = text.lstrip("#").strip()
        if sp and sp not in seen_speakers:
            seen_speakers.append(sp)
        bid = f"l{start_n}-{hashlib.sha1(grounding.norm(text).encode()).hexdigest()[:6]}"
        blocks.append({
            "block_id": bid,
            "page": None,
            "line_start": start_n,
            "line_end": end_n,
            "section": section,
            "speaker": sp,
            "text": text,
            "kind": kind,
        })
    return blocks, seen_speakers


class DuplicateSourceError(ValueError):
    """Raised when an ingested file's content hash already exists in the workspace."""

    def __init__(self, message: str, *, existing: dict[str, Any]) -> None:
        super().__init__(message)
        self.existing = existing


class PdfUnreadableError(ValueError):
    """Raised when a PDF is damaged, encrypted, empty, times out, or exceeds memory/size limits."""


def _make_default_slug(title: str, authors: list[str] | None, year: int | None) -> str:
    """Build a clean default slug (<surname>-<year>-<4-words> or <year>-<title>, <=50 chars)."""
    return make_default_slug(title, authors, year)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(65536):
            h.update(chunk)
    return h.hexdigest()


def _parse_blocks(raw_md: str, *, is_transcript: bool = False, allow_headings: bool = True) -> list[dict[str, Any]]:
    """Parse raw.md into deterministic page- or line-anchored blocks."""
    blocks: list[dict[str, Any]] = []
    cur_page: int | None = 1 if not is_transcript else None
    cur_line: int | None = 1 if is_transcript else None
    section = ""
    buf: list[str] = []

    def flush() -> None:
        nonlocal buf
        text = "\n".join(buf).strip()
        buf = []
        if not text:
            return
        prefix = f"l{cur_line or 1}" if is_transcript else f"p{cur_page or 1}"
        bid = f"{prefix}-{hashlib.sha1(grounding.norm(text).encode()).hexdigest()[:6]}"
        blocks.append({
            "block_id": bid,
            "page": None if is_transcript else (cur_page or 1),
            "line_start": cur_line if is_transcript else None,
            "line_end": cur_line if is_transcript else None,
            "section": section,
            "speaker": "",
            "text": text,
            "kind": "paragraph",
        })

    for line in raw_md.splitlines():
        m = grounding.PAGE.match(line.strip())
        if m:
            flush()
            num = int(m.group(1))
            if is_transcript:
                cur_line = num
            else:
                cur_page = num
            continue
        if allow_headings and _HEADING_RE.match(line):
            flush()
            section = line.lstrip("#").strip()
            continue
        if not line.strip():
            flush()
        else:
            buf.append(line)
    flush()
    return blocks


def _unique_slug(ws: Workspace, base: str, *, conn: Any | None = None) -> str:
    db_conn = conn or ws.db.conn
    slug = slugify(base)
    n = 2
    while db_conn.execute("SELECT 1 FROM sources WHERE slug = ?", (slug,)).fetchone():
        slug = f"{slugify(base, 44)}-{n}"
        n += 1
    return slug


def _safe_manuscript_slug(ws: Workspace, base: str, *, conn: Any | None = None) -> str:
    s = slugify(base)
    if s == "rubrics":
        s = "rubrics-manuscript"
    return _unique_slug(ws, s, conn=conn)


def _check_pdf_header(pdf_path: Path) -> None:
    if pdf_path.stat().st_size > MAX_PDF_BYTES:
        raise ValueError(f"PDF exceeds {MAX_PDF_BYTES} byte limit")
    with pdf_path.open("rb") as fh:
        if fh.read(5) != b"%PDF-":
            raise ValueError("file does not start with %PDF- magic header")


def _extract_docling_figures(page_chunks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Collect figure/table records from Docling page chunk `regions` dicts."""
    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for page_no, ch in enumerate(page_chunks, 1):
        regions = ch.get("regions") or {}
        if not isinstance(regions, dict) or not regions:
            continue
        paras = [p.strip() for p in re.split(r"\n\s*\n", ch.get("text") or "") if p.strip()]
        norm_to_para = {grounding.norm(p): p for p in paras}

        # Group keys referencing the same region dict (Docling registers both norm(cap) and id:fig-N)
        grouped: dict[int, tuple[dict[str, Any], list[str]]] = {}
        for k, reg in regions.items():
            if not isinstance(reg, dict):
                continue
            rid = id(reg)
            if rid not in grouped:
                grouped[rid] = (reg, [str(k)])
            else:
                grouped[rid][1].append(str(k))

        for reg_idx, (reg, keys) in enumerate(grouped.values(), 1):
            id_key = next((k[3:] for k in keys if k.startswith("id:")), "")
            other_keys = [k for k in keys if not k.startswith("id:")]
            raw_kind = str(reg.get("kind") or "").lower()
            if raw_kind in ("figure", "table"):
                kind = raw_kind
            elif reg.get("table_md") or id_key.startswith("tab"):
                kind = "table"
            else:
                kind = "figure"

            caption = str(reg.get("caption") or "").strip()
            if not caption:
                for ok in other_keys:
                    if ok in norm_to_para:
                        caption = norm_to_para[ok]
                        break
            label = str(reg.get("label") or "").strip()
            if not label and caption:
                m = _CAPTION_RE.match(caption)
                if m:
                    label = f"{'Table' if kind == 'table' else 'Figure'} {m.group(2)}"
            if not label and id_key:
                parts = id_key.split("-", 1)
                suffix = parts[1].upper() if len(parts) > 1 else str(reg_idx)
                label = f"{'Table' if kind == 'table' else 'Figure'} {suffix}"
            if not label:
                label = f"{'Table' if kind == 'table' else 'Figure'} {reg_idx}"

            fig_id = id_key or (other_keys[0] if other_keys and other_keys[0].startswith(("fig-", "tab-")) else "")
            if not fig_id:
                prefix = "tab" if kind == "table" else "fig"
                fig_id = f"{prefix}-{slugify(label, 24)}-{page_no}"
            if fig_id in seen_ids:
                fig_id = f"{fig_id}-p{page_no}-{reg_idx}"
            seen_ids.add(fig_id)
            out.append({
                "fig_id": fig_id,
                "kind": kind,
                "label": label,
                "page": int(reg.get("page") or page_no),
                "caption": caption[:1000],
                "bbox": reg.get("bbox"),
                "table_md": reg.get("table_md"),
            })
    return out


def _detect_caption_figures(blocks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Detect figure/table captions from page blocks when Docling did not emit regions."""
    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for blk in blocks:
        page = blk.get("page")
        text = (blk.get("text") or "").strip()
        if not text:
            continue
        lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
        if not lines:
            continue
        m0 = _CAPTION_RE.match(lines[0])
        if m0:
            candidates = [(m0, " ".join(lines))]
        else:
            candidates = [(m, ln) for ln in lines if (m := _CAPTION_RE.match(ln))]
        for m, cap_text in candidates:
            head, num = m.group(1).lower(), m.group(2)
            kind = "table" if head.startswith("tab") else "figure"
            prefix = "tab" if kind == "table" else "fig"
            fig_id = f"{prefix}-{num}"
            if fig_id in seen_ids:
                continue
            seen_ids.add(fig_id)
            out.append({
                "fig_id": fig_id,
                "kind": kind,
                "label": f"{'Table' if kind == 'table' else 'Figure'} {num}",
                "page": page,
                "caption": cap_text[:1000],
                "bbox": None,
                "table_md": None,
            })
    return out


_PDF_WORKER_CODE = """
import json, os, sys

req = json.loads(sys.stdin.read())
mem = int(req.get("mem_bytes") or 0)
if mem > 0:
    try:
        import resource
        _, hard = resource.getrlimit(resource.RLIMIT_AS)
        if hard != resource.RLIM_INFINITY and mem > hard:
            mem = hard
        resource.setrlimit(resource.RLIMIT_AS, (mem, mem))
    except Exception:
        pass

pdf_path = req["pdf_path"]
pdf_name = req.get("pdf_name") or os.path.basename(pdf_path)
mode = req.get("mode", "full")
max_pages = int(req.get("max_pages", 2000))
max_pixels = int(req.get("max_pixels", 50000000))
text_cap = int(req.get("text_cap", 20000000))
page1_cap = int(req.get("page1_cap", 8000))

def fail(code, message):
    sys.stdout.write(json.dumps({"ok": False, "code": code, "error": message}, ensure_ascii=False))
    sys.exit(0)

try:
    import pymupdf
except MemoryError:
    fail("memory", "This PDF used too much memory to read")

try:
    doc = pymupdf.open(pdf_path)
except MemoryError:
    fail("memory", "This PDF used too much memory to read")
except Exception as exc:
    low = str(exc).lower()
    if "encrypted" in low or "password" in low:
        fail("encrypted", f"{pdf_name} is password-protected")
    fail("damaged", f"{pdf_name} is damaged and cannot be opened")

try:
    if getattr(doc, "needs_pass", False):
        fail("encrypted", f"{pdf_name} is password-protected")
    pages = len(doc)
    if pages == 0:
        fail("empty", "the PDF has no readable pages; it may be an incomplete download")
    if pages > max_pages:
        fail("limit", f"PDF has {pages} pages (max {max_pages})")
    pdf_meta = {
        str(k): v
        for k, v in (doc.metadata or {}).items()
        if isinstance(v, (str, int, float, bool)) or v is None
    }
    if mode == "page1":
        pg = doc[0]
        rect = pg.rect
        if rect.width * rect.height > max_pixels:
            fail("limit", "PDF page 1 exceeds pixel cap")
        text = pg.get_text("text")[:page1_cap]
        sys.stdout.write(json.dumps({"ok": True, "pages": pages, "page1": text, "pdf_meta": pdf_meta}, ensure_ascii=False))
    elif mode == "labels":
        page_labels = []
        for pg in doc:
            try:
                lbl = str(pg.get_label() or "").strip()[:32]
            except Exception:
                lbl = ""
            page_labels.append(lbl)
        sys.stdout.write(json.dumps({"ok": True, "pages": pages, "page_labels": page_labels}, ensure_ascii=False))
    else:
        strip_pages = mode == "full"
        raw_pages = []
        page_labels = []
        total_chars = 0
        for idx, pg in enumerate(doc, 1):
            rect = pg.rect
            if rect.width * rect.height > max_pixels:
                fail("limit", f"PDF page {idx} exceeds pixel cap")
            txt = pg.get_text("text")
            if strip_pages:
                txt = txt.strip()
            total_chars += len(txt)
            if total_chars > text_cap:
                fail("limit", f"extracted PDF text exceeds {text_cap} character cap")
            raw_pages.append(txt)
            try:
                lbl = str(pg.get_label() or "").strip()[:32]
            except Exception:
                lbl = ""
            page_labels.append(lbl)
        sys.stdout.write(json.dumps({"ok": True, "pages": pages, "raw_pages": raw_pages, "page_labels": page_labels, "pdf_meta": pdf_meta}, ensure_ascii=False))
except MemoryError:
    fail("memory", "This PDF used too much memory to read")
except Exception as exc:
    low = str(exc).lower()
    if "memory" in low or "alloc" in low or "bad_alloc" in low:
        fail("memory", "This PDF used too much memory to read")
    if "closed or encrypted" in low or "password" in low:
        fail("encrypted", f"{pdf_name} is password-protected")
    fail("damaged", f"{pdf_name} is damaged and cannot be opened")
finally:
    doc.close()
"""


def _run_pdf_worker(
    pdf_path: Path,
    *,
    mode: str = "full",
    timeout_sec: float | None = None,
    mem_bytes: int | None = None,
) -> dict[str, Any]:
    """Run PyMuPDF text extraction in a killable, memory-capped child process (prevents GIL freeze and OOM)."""
    eff_timeout = float(
        timeout_sec
        if timeout_sec is not None
        else (PDF_PAGE1_TIMEOUT_SEC if mode == "page1" else PDF_FULL_TIMEOUT_SEC)
    )
    eff_mem = int(mem_bytes if mem_bytes is not None else PDF_WORKER_MEM_BYTES)
    payload = json.dumps(
        {
            "pdf_path": str(pdf_path),
            "pdf_name": pdf_path.name,
            "mode": mode,
            "mem_bytes": eff_mem,
            "max_pages": int(MAX_PAGES),
            "max_pixels": int(MAX_PIXELS),
            "text_cap": int(TEXT_CAP),
            "page1_cap": int(INBOX_PAGE1_CAP),
        },
        ensure_ascii=False,
    )
    if not _PDF_SEM.acquire(timeout=eff_timeout):
        raise TimeoutError("PDF worker pool busy")
    proc: subprocess.Popen[str] | None = None
    try:
        proc = subprocess.Popen(
            [sys.executable, "-I", "-c", _PDF_WORKER_CODE],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        out, err = proc.communicate(payload, timeout=eff_timeout)
        if proc.returncode != 0:
            err_low = (err or "").lower()
            if proc.returncode < 0 or any(tok in err_low for tok in ("memory", "bad_alloc", "alloc")):
                raise PdfUnreadableError("This PDF used too much memory to read")
            raise PdfUnreadableError(f"{pdf_path.name} is damaged and cannot be opened")
        try:
            data = json.loads(out or "{}")
        except json.JSONDecodeError as exc:
            raise PdfUnreadableError(f"{pdf_path.name} is damaged and cannot be opened") from exc
        if not data.get("ok"):
            raise PdfUnreadableError(str(data.get("error") or f"{pdf_path.name} could not be read"))
        return data
    except subprocess.TimeoutExpired as exc:
        if proc is not None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
            proc.wait()
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    stream.close()
        raise PdfUnreadableError("This PDF could not be read in time") from exc
    finally:
        _PDF_SEM.release()


def _extract_pdf_text(pdf_path: Path) -> tuple[str, int, str, list[dict[str, Any]], dict[str, Any], list[str]]:
    """Extract markdown text, figures, metadata, and PDF /PageLabels from a PDF."""
    _check_pdf_header(pdf_path)
    res = _run_pdf_worker(pdf_path, mode="full")
    pages = int(res["pages"])
    raw_pages = [str(p) for p in (res.get("raw_pages") or [])]
    pdf_meta = dict(res.get("pdf_meta") or {})
    page_labels = normalize_pdf_page_labels(res.get("page_labels"), pages)

    from .. import docling_md

    page_chunks, meta = docling_md.pages(pdf_path, pages)
    if page_chunks is not None:
        docling_texts = [str(ch.get("text") or "") for ch in page_chunks]
        cleaned_docling = cleanup.pages(docling_texts, raw_pages)
        cleaned_chunks = [{**ch, "text": txt} for ch, txt in zip(page_chunks, cleaned_docling)]
        raw_md = "\n\n".join(
            f"<!-- page {idx} -->\n\n{txt.strip().replace('<!--', '&lt;!--')}"
            for idx, txt in enumerate(cleaned_docling, 1)
        )
        if len(raw_md) > TEXT_CAP:
            raise ValueError(f"extracted PDF text exceeds {TEXT_CAP} character cap")
        return raw_md, pages, str(meta.get("name") or "docling"), _extract_docling_figures(cleaned_chunks), pdf_meta, page_labels

    cleaned = cleanup.pages(raw_pages)
    raw_md = "\n\n".join(
        f"<!-- page {idx} -->\n\n{txt.strip().replace('<!--', '&lt;!--')}"
        for idx, txt in enumerate(cleaned, 1)
    )
    if len(raw_md) > TEXT_CAP:
        raise ValueError(f"extracted PDF text exceeds {TEXT_CAP} character cap")
    return raw_md, pages, "pymupdf", [], pdf_meta, page_labels


def ensure_source_page_labels(ws: Workspace, ref: str) -> None:
    """Lazily extract and cache embedded PDF /PageLabels via the isolated PDF worker (no revision logged)."""
    row = ws.db.conn.execute(
        "SELECT id, kind, pages, page_labels_json FROM sources WHERE id = ? OR slug = ?",
        (ref, ref),
    ).fetchone()
    if row is None or row["page_labels_json"] is not None or int(row["pages"] or 0) <= 0:
        return
    pdf_path = safe_child(ws.source_dir(row["id"], row["kind"]), "source.pdf")
    labels: list[str] = []
    if pdf_path.is_file():
        try:
            res = _run_pdf_worker(pdf_path, mode="labels", timeout_sec=PDF_PAGE1_TIMEOUT_SEC)
            labels = normalize_pdf_page_labels(res.get("page_labels"), int(row["pages"] or res.get("pages") or 0))
        except Exception:
            labels = []
    try:
        with ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.conn.execute(
                "UPDATE sources SET page_labels_json = ? WHERE id = ? AND page_labels_json IS NULL",
                (dump_json(labels), row["id"]),
            )
    except Exception:
        return


def ensure_workspace_pdf_page_labels(ws: Workspace, source_ids: list[str] | None = None) -> None:
    """Backfill embedded PDF /PageLabels for any pre-v8 PDF sources still having page_labels_json IS NULL."""
    if source_ids is not None:
        clean_ids = [sid for sid in dict.fromkeys(source_ids) if sid]
        if not clean_ids:
            return
        ph = ", ".join("?" for _ in clean_ids)
        rows = ws.db.conn.execute(
            f"SELECT id FROM sources WHERE pages > 0 AND page_labels_json IS NULL AND id IN ({ph})",
            clean_ids,
        ).fetchall()
    else:
        rows = ws.db.conn.execute(
            "SELECT id FROM sources WHERE pages > 0 AND page_labels_json IS NULL",
        ).fetchall()
    for r in rows:
        ensure_source_page_labels(ws, r["id"])


def ingest_pdf(
    ws: Workspace,
    pdf_path: str | Path,
    *,
    title: str = "",
    authors: list[str] | None = None,
    year: int | None = None,
    venue: str = "",
    doi: str = "",
    slug: str | None = None,
    kind: str = "paper",
    follows_source_id: str | None = None,
    collections: list[str] | None = None,
    auto_meta: bool = True,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """Extract and register a PDF paper or manuscript into immutable sources/ and SQLite."""
    if kind not in ("paper", "manuscript"):
        raise ValueError("kind must be paper or manuscript")
    src_file = Path(pdf_path)
    if not src_file.is_file():
        raise FileNotFoundError(f"PDF not found: {src_file}")
    pdf_hash = _sha256_file(src_file)
    sid = short_id("src", {"hash": pdf_hash, "kind": kind}, length=10)
    if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
        existing = get_source(ws, sid)
        raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing)

    raw_md, pages, extractor, docling_figs, pdf_meta, page_labels = _extract_pdf_text(src_file)
    existing_venues = [
        str(r["venue"])
        for r in ws.db.conn.execute(
            "SELECT DISTINCT venue FROM sources WHERE venue != '' AND kind != 'manuscript'"
        ).fetchall()
    ]
    extracted_meta: dict[str, Any] = {}
    if auto_meta:
        page1_head = re.sub(
            r"<!--\s*(?:page|line)\s+\d+\s*-->",
            "",
            re.split(r"<!--\s*page\s+2\s*-->", raw_md, maxsplit=1)[0],
        ).strip()[:INBOX_PAGE1_CAP]
        if page1_head:
            extracted_meta = extract_page1_heuristic(page1_head, pdf_meta=pdf_meta, existing_venues=existing_venues)

    eff_title = title.strip() or str(extracted_meta.get("title") or "").strip() or src_file.stem
    eff_authors = (
        [str(a).strip() for a in authors if str(a).strip()]
        if authors
        else list(extracted_meta.get("authors") or [])
    )
    eff_year = year if year is not None else extracted_meta.get("year")
    raw_venue_in = venue.strip() or str(extracted_meta.get("venue_raw") or extracted_meta.get("venue") or "").strip()
    eff_venue = venues_svc.normalize_venue(raw_venue_in, existing_venues=existing_venues) if raw_venue_in else ""
    eff_venue_raw = raw_venue_in if (raw_venue_in and raw_venue_in != eff_venue) else ""
    eff_doi = doi.strip() or str(extracted_meta.get("doi") or "").strip()
    base_slug = slug or _make_default_slug(eff_title, eff_authors, eff_year)
    mdir = ws.source_dir(sid, kind)
    blocks = _parse_blocks(raw_md, is_transcript=False, allow_headings=(extractor != "pymupdf"))
    figures = docling_figs if docling_figs else _detect_caption_figures(blocks)
    prov = new_provenance(actor, model)

    created_mdir = False
    with _INGEST_LOCK:
        if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
            existing = get_source(ws, sid)
            raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing)
        final_slug = _safe_manuscript_slug(ws, base_slug) if kind == "manuscript" else _unique_slug(ws, base_slug)
        try:
            mdir.parent.mkdir(parents=True, exist_ok=True)
            try:
                mdir.mkdir(exist_ok=False)
                created_mdir = True
            except FileExistsError:
                if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
                    existing = get_source(ws, sid)
                    raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing) from None
            dst_pdf = mdir / "source.pdf"
            shutil.copy2(src_file, dst_pdf)
            (mdir / "raw.md").write_text(raw_md, encoding="utf-8")
            with ws.db.transaction(actor=actor, session_id=session_id, tool="ingest_pdf", summary=f"ingest {final_slug}") as tx:
                if tx.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
                    existing = get_source(ws, sid)
                    raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing)
                final_slug = (
                    _safe_manuscript_slug(ws, base_slug, conn=tx.conn)
                    if kind == "manuscript"
                    else _unique_slug(ws, base_slug, conn=tx.conn)
                )
                tx.insert_row(
                    "sources",
                    {
                        "id": sid,
                        "slug": final_slug,
                        "kind": kind,
                        "follows_source_id": follows_source_id,
                        "title": eff_title,
                        "authors_json": dump_json(eff_authors),
                        "year": eff_year,
                        "venue": eff_venue,
                        "venue_raw": eff_venue_raw,
                        "doi": eff_doi,
                        "pages": pages,
                        "page_labels_json": dump_json(page_labels),
                        "lines": 0,
                        "extractor": extractor,
                        "media_hashes_json": dump_json({"source.pdf": pdf_hash, "raw.md": hashlib.sha256(raw_md.encode()).hexdigest()}),
                        "owner": prov.owner,
                        "origin_actor": prov.origin_actor,
                        "origin_model": prov.origin_model,
                        "created_at": prov.created_at,
                        "updated_at": prov.updated_at,
                        "approved_at": prov.approved_at,
                    },
                    {"id": sid},
                )
                seen_bids: set[str] = set()
                for b in blocks:
                    bid = b["block_id"]
                    if bid in seen_bids:
                        bid = f"{bid}-{len(seen_bids)}"
                    seen_bids.add(bid)
                    tx.insert_row(
                        "source_blocks",
                        {"source_id": sid, "block_id": bid, "page": b["page"], "line_start": None, "line_end": None, "section": b["section"], "speaker": "", "text": b["text"], "kind": b["kind"]},
                        {"source_id": sid, "block_id": bid},
                    )
                    index_block(tx, sid, eff_title, kind, b, block_id=bid)
                used_table_files: set[str] = set()
                for fig in figures:
                    table_md_path: str | None = None
                    if fig.get("table_md"):
                        tdir = safe_child(mdir, "tables")
                        tdir.mkdir(parents=True, exist_ok=True)
                        base_tname = slugify(fig["fig_id"], 40)
                        tname = f"{base_tname}.md"
                        n = 2
                        while tname in used_table_files or (tdir / tname).exists():
                            tname = f"{base_tname}-{n}.md"
                            n += 1
                        used_table_files.add(tname)
                        tfile = safe_child(mdir, Path("tables") / tname)
                        tfile.write_text(str(fig["table_md"]), encoding="utf-8")
                        table_md_path = str(tfile.relative_to(mdir))
                    tx.insert_row(
                        "source_figures",
                        {
                            "source_id": sid,
                            "fig_id": fig["fig_id"],
                            "kind": fig["kind"],
                            "label": fig["label"],
                            "page": fig["page"],
                            "caption": fig["caption"],
                            "image_path": None,
                            "table_md_path": table_md_path,
                            "ai_description": None,
                            "description_model": None,
                            "mentions_json": "[]",
                        },
                        {"source_id": sid, "fig_id": fig["fig_id"]},
                    )
                    if kind != "manuscript":
                        index_figure(tx, sid, eff_title, fig)
                if kind != "manuscript":
                    src_row = tx.fetch_one("sources", {"id": sid})
                    if src_row is not None:
                        index_source(tx, src_row)
        except sqlite3.IntegrityError:
            if created_mdir:
                shutil.rmtree(mdir, ignore_errors=True)
            if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
                existing = get_source(ws, sid)
                raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing) from None
            raise
        except BaseException:
            if created_mdir:
                shutil.rmtree(mdir, ignore_errors=True)
            raise
    if kind != "manuscript":
        for col in collections or []:
            add_to_collection(ws, sid, col, actor=actor, model=model, session_id=session_id)
    if kind == "paper":
        citations_svc.link_works(ws, source_id=sid, actor=actor, session_id=session_id)
    if kind == "paper" and ws.on_source_added:
        ws.on_source_added(sid)
    return get_source(ws, sid)


def ingest_transcript(
    ws: Workspace,
    text_path: str | Path,
    *,
    title: str = "",
    study_id: str | None = None,
    parent_source_id: str | None = None,
    resource_kind: str | None = None,
    slug: str | None = None,
    collections: list[str] | None = None,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
    _allow_agent_inbox: bool = False,
) -> dict[str, Any]:
    """Ingest a line-addressed interview transcript or text resource into sources/papers/ and SQLite."""
    if actor != "human" and not _allow_agent_inbox:
        raise AuthorityError("direct transcript ingestion is human-only")
    if parent_source_id:
        prow = ws.db.conn.execute(
            "SELECT id, parent_source_id FROM sources WHERE id = ?",
            (parent_source_id,),
        ).fetchone()
        if prow is None:
            raise LookupError(f"parent source not found: {parent_source_id}")
        require_non_manuscript(ws.db.conn, parent_source_id, what="transcript attachment")
        if prow["parent_source_id"]:
            raise ValueError("cannot attach a child to a source that already has a parent (max nesting depth is 1)")
    p = Path(text_path)
    if p.stat().st_size > TEXT_CAP:
        raise ValueError(f"text file exceeds {TEXT_CAP} byte cap")
    raw_bytes = p.read_bytes()
    if len(raw_bytes) > TEXT_CAP:
        raise ValueError(f"text file exceeds {TEXT_CAP} byte cap")
    h = hashlib.sha256(raw_bytes).hexdigest()
    sid = short_id("src", {"hash": h, "kind": "transcript"}, length=10)
    if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
        existing = get_source(ws, sid)
        raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing)

    raw_text = _decode_transcript_bytes(raw_bytes)
    lines_list = re.split(r"\r\n|\r|\n", raw_text)
    if lines_list and lines_list[-1] == "":
        lines_list = lines_list[:-1]
    blocks, _speakers = _parse_transcript_units(lines_list)
    raw_md = "\n\n".join(
        f"<!-- line {b['line_start']} -->\n{b['text'].replace('<!--', '&lt;!--')}"
        for b in blocks
    )
    if raw_md:
        raw_md += "\n"
    clean_title = title.strip() or p.stem
    base_slug = slug or _make_default_slug(clean_title, None, None)
    mdir = ws.source_dir(sid, "transcript")
    suffix = p.suffix.lower() if p.suffix.lower() in (".txt", ".md") else ".txt"
    prov = new_provenance(actor, model)

    created_mdir = False
    with _INGEST_LOCK:
        if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
            existing = get_source(ws, sid)
            raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing)
        final_slug = _unique_slug(ws, base_slug)
        try:
            mdir.parent.mkdir(parents=True, exist_ok=True)
            try:
                mdir.mkdir(exist_ok=False)
                created_mdir = True
            except FileExistsError:
                if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
                    existing = get_source(ws, sid)
                    raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing) from None
            (mdir / f"source{suffix}").write_bytes(raw_bytes)
            (mdir / "raw.orig.txt").write_text(raw_text, encoding="utf-8")
            (mdir / "raw.md").write_text(raw_md, encoding="utf-8")
            with ws.db.transaction(actor=actor, session_id=session_id, tool="transcript", summary=f"transcript {final_slug}") as tx:
                if tx.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
                    existing = get_source(ws, sid)
                    raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing)
                final_slug = _unique_slug(ws, base_slug, conn=tx.conn)
                tx.insert_row(
                    "sources",
                    {
                        "id": sid,
                        "slug": final_slug,
                        "kind": "transcript",
                        "resource_kind": resource_kind,
                        "parent_source_id": parent_source_id,
                        "study_id": study_id,
                        "title": clean_title,
                        "pages": 0,
                        "lines": len(lines_list),
                        "extractor": "transcript",
                        "media_hashes_json": dump_json({"source": h}),
                        "owner": prov.owner,
                        "origin_actor": prov.origin_actor,
                        "origin_model": prov.origin_model,
                        "created_at": prov.created_at,
                        "updated_at": prov.updated_at,
                        "approved_at": prov.approved_at,
                    },
                    {"id": sid},
                )
                seen: set[str] = set()
                for b in blocks:
                    bid = b["block_id"]
                    if bid in seen:
                        bid = f"{bid}-{len(seen)}"
                    seen.add(bid)
                    tx.insert_row(
                        "source_blocks",
                        {
                            "source_id": sid,
                            "block_id": bid,
                            "page": None,
                            "line_start": b["line_start"],
                            "line_end": b["line_end"],
                            "section": b["section"],
                            "speaker": b["speaker"],
                            "text": b["text"],
                            "kind": b["kind"],
                        },
                        {"source_id": sid, "block_id": bid},
                    )
                    index_block(tx, sid, clean_title, "transcript", b, block_id=bid)
                tr_row = tx.fetch_one("sources", {"id": sid})
                if tr_row is not None:
                    index_source(tx, tr_row)
        except sqlite3.IntegrityError:
            if created_mdir:
                shutil.rmtree(mdir, ignore_errors=True)
            if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
                existing = get_source(ws, sid)
                raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing) from None
            raise
        except BaseException:
            if created_mdir:
                shutil.rmtree(mdir, ignore_errors=True)
            raise
    for col in collections or []:
        add_to_collection(ws, sid, col, actor=actor, model=model, session_id=session_id)
    if ws.on_source_added:
        ws.on_source_added(sid)
    return get_source(ws, sid)


_VALID_RESOURCE_KINDS = frozenset({"transcript", "code", "table", "appendix", "data", "other"})
_VALID_DOC_TYPES = frozenset({"expose", "manuscript", "thesis", "artifacts", "other"})


def _csv_bytes_to_markdown(raw_bytes: bytes) -> tuple[str, int]:
    """Parse CSV (UTF-8/UTF-16/CP1252, auto-detected delimiter) into a line-addressed markdown table."""
    raw_text = _decode_transcript_bytes(raw_bytes)
    dialect: Any = "excel"
    sample = raw_text[:4096]
    if sample.strip():
        try:
            dialect = csv.Sniffer().sniff(sample, delimiters=",;\t")
        except csv.Error:
            pass
    try:
        rows = list(csv.reader(io.StringIO(raw_text, newline=""), dialect=dialect))
    except csv.Error as exc:
        raise ValueError(f"invalid CSV attachment: {exc}") from exc
    if not rows:
        return "", 0
    md_lines: list[str] = []
    width = max(len(r) for r in rows)
    def _fmt_row(vals: list[str]) -> str:
        padded = [re.sub(r"[\r\n]+", " ", str(v)).replace("|", "\\|").replace("<!--", "&lt;!--").strip() for v in vals]
        padded.extend([""] * (width - len(padded)))
        return "| " + " | ".join(padded) + " |"
    md_lines.append("<!-- line 1 -->\n" + _fmt_row(rows[0]))
    md_lines.append("<!-- line 2 -->\n| " + " | ".join("---" for _ in range(width)) + " |")
    for idx, row in enumerate(rows[1:], 3):
        md_lines.append(f"<!-- line {idx} -->\n" + _fmt_row(row))
    return "\n\n".join(md_lines), len(rows) + 1


def _unique_review_slug(ws: Workspace, base: str, *, conn: Any | None = None) -> str:
    db_conn = conn or ws.db.conn
    slug = slugify(base)
    if slug == "rubrics":
        slug = "rubrics-manuscript"
    n = 2
    while db_conn.execute(
        "SELECT 1 FROM reviews WHERE slug = ? OR id = ?",
        (slug, short_id("rev", slug)),
    ).fetchone():
        slug = f"{slugify(base, 44)}-{n}"
        n += 1
    return slug


def create_manuscript_dossier(
    ws: Workspace,
    title: str,
    *,
    slug: str | None = None,
    doc_type: str = "manuscript",
    follows_source_id: str | None = None,
    rubric_id: str | None = None,
    draft_label: str = "",
    actor: Actor = "human",
) -> dict[str, Any]:
    """Create a top-level manuscript dossier (body optional) and its auto-linked 1:1 evaluation."""
    if actor != "human":
        raise AuthorityError("creating a manuscript dossier is human-only")
    clean = title.strip()
    if not clean:
        raise ValueError("title cannot be empty")
    if doc_type not in _VALID_DOC_TYPES:
        raise ValueError(f"invalid doc_type: {doc_type!r}")
    resolved_follows: str | None = None
    if follows_source_id:
        fsrc = get_source(ws, follows_source_id)
        if fsrc["kind"] != "manuscript":
            raise ValueError("follows_source_id must reference a manuscript")
        resolved_follows = fsrc["id"]
    resolved_rubric: str | None = None
    if rubric_id:
        rrow = ws.db.conn.execute("SELECT id FROM rubrics WHERE id = ? OR slug = ?", (rubric_id, rubric_id)).fetchone()
        if rrow is None:
            raise LookupError(f"rubric not found: {rubric_id}")
        resolved_rubric = rrow["id"]

    base_slug = slug or _make_default_slug(clean, None, None)
    ts = now_iso()
    prov = new_provenance("human")
    with _INGEST_LOCK:
        with ws.db.transaction(actor="human", tool="manuscript_dossier", summary=f"dossier {slugify(base_slug)}") as tx:
            final_slug = _safe_manuscript_slug(ws, base_slug, conn=tx.conn)
            eval_slug = _unique_review_slug(ws, final_slug, conn=tx.conn)
            sid = short_id("src", {"kind": "manuscript", "slug": final_slug, "ts": ts, "nonce": secrets.token_hex(4)}, length=10)
            rid = short_id("rev", eval_slug)
            tx.insert_row(
                "sources",
                {
                    "id": sid,
                    "slug": final_slug,
                    "kind": "manuscript",
                    "follows_source_id": resolved_follows,
                    "title": clean,
                    "pages": 0,
                    "lines": 0,
                    "extractor": "",
                    "owner": prov.owner,
                    "origin_actor": prov.origin_actor,
                    "origin_model": None,
                    "created_at": prov.created_at,
                    "updated_at": prov.updated_at,
                    "approved_at": prov.approved_at,
                },
                {"id": sid},
            )
            tx.insert_row(
                "reviews",
                {
                    "id": rid,
                    "slug": eval_slug,
                    "kind": "evaluation",
                    "title": clean,
                    "scope_json": "{}",
                    "criteria_json": "{}",
                    "columns_json": "[]",
                    "questions_json": "[]",
                    "leads_json": "[]",
                    "appraisal": 0,
                    "manuscript_source_id": sid,
                    "rubric_id": resolved_rubric,
                    "draft_label": draft_label.strip(),
                    "doc_type": doc_type,
                    "overall_grade": "",
                    "overall_comment": "",
                    "created_at": ts,
                    "updated_at": ts,
                },
                {"id": rid},
            )
    return {"source": get_source(ws, sid), "evaluation_id": rid, "evaluation_slug": eval_slug}


def _write_manuscript_media(
    ws: Workspace,
    sid: str,
    file_path: Path,
    *,
    filename: str = "",
    dest_dir: Path | None = None,
    resource_kind: str = "",
) -> tuple[str, int, int, str, dict[str, str], list[dict[str, Any]], list[dict[str, Any]], list[str]]:
    """Extract PDF/TXT/MD/CSV into sources/manuscripts/<sid>/ (strictly isolated, never indexed globally)."""
    ext = Path(filename or file_path.name).suffix.lower()
    if ext not in (".pdf", ".txt", ".md", ".csv"):
        raise ValueError("manuscript files must be .pdf, .txt, .md, or .csv")
    mdir = dest_dir if dest_dir is not None else ws.source_dir(sid, "manuscript")
    mdir.mkdir(parents=True, exist_ok=True)
    if ext == ".pdf":
        pdf_hash = _sha256_file(file_path)
        raw_md, pages, extractor, docling_figs, _, page_labels = _extract_pdf_text(file_path)
        shutil.copy2(file_path, mdir / "source.pdf")
        (mdir / "raw.md").write_text(raw_md, encoding="utf-8")
        blocks = _parse_blocks(raw_md, is_transcript=False, allow_headings=(extractor != "pymupdf"))
        figures = docling_figs if docling_figs else _detect_caption_figures(blocks)
        hashes = {"source.pdf": pdf_hash, "raw.md": hashlib.sha256(raw_md.encode()).hexdigest()}
        return raw_md, pages, 0, extractor, hashes, blocks, figures, page_labels

    if file_path.stat().st_size > TEXT_CAP:
        raise ValueError(f"text file exceeds {TEXT_CAP} byte cap")
    raw_bytes = file_path.read_bytes()
    if len(raw_bytes) > TEXT_CAP:
        raise ValueError(f"text file exceeds {TEXT_CAP} byte cap")
    h = hashlib.sha256(raw_bytes).hexdigest()
    (mdir / f"source{ext}").write_bytes(raw_bytes)
    if ext == ".csv":
        raw_md, line_count = _csv_bytes_to_markdown(raw_bytes)
        extractor = "csv"
        blocks = _parse_blocks(raw_md, is_transcript=True)
    elif resource_kind == "transcript":
        raw_text = _decode_transcript_bytes(raw_bytes)
        lines_list = re.split(r"\r\n|\r|\n", raw_text)
        if lines_list and lines_list[-1] == "":
            lines_list = lines_list[:-1]
        blocks, _ = _parse_transcript_units(lines_list)
        raw_md = "\n\n".join(
            f"<!-- line {b['line_start']} -->\n{b['text'].replace('<!--', '&lt;!--')}"
            for b in blocks
        )
        if raw_md:
            raw_md += "\n"
        (mdir / "raw.orig.txt").write_text(raw_text, encoding="utf-8")
        line_count = len(lines_list)
        extractor = "transcript"
    else:
        raw_text = _decode_transcript_bytes(raw_bytes)
        lines_list = re.split(r"\r\n|\r|\n", raw_text)
        if lines_list and lines_list[-1] == "":
            lines_list = lines_list[:-1]
        raw_md = "\n\n".join(
            f"<!-- line {i} -->\n{ln.replace('<!--', '&lt;!--')}"
            for i, ln in enumerate(lines_list, 1)
            if ln.strip()
        )
        (mdir / "raw.orig.txt").write_text(raw_text, encoding="utf-8")
        line_count = len(lines_list)
        extractor = "text"
        blocks = _parse_blocks(raw_md, is_transcript=True)
    (mdir / "raw.md").write_text(raw_md, encoding="utf-8")
    hashes = {f"source{ext}": h, "raw.md": hashlib.sha256(raw_md.encode()).hexdigest()}
    return raw_md, 0, line_count, extractor, hashes, blocks, [], []


def attach_manuscript_body(
    ws: Workspace,
    dossier_ref: str,
    file_path: str | Path,
    *,
    filename: str = "",
    scan_citations: bool = True,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Attach (or replace) the main manuscript body (.pdf/.txt/.md) on a dossier and run citation scan."""
    if actor != "human":
        raise AuthorityError("uploading manuscript body is human-only")
    src = get_source(ws, dossier_ref)
    if src["kind"] != "manuscript" or src.get("parent_source_id"):
        raise ValueError(f"{src['slug']} is not a top-level manuscript dossier")
    p = Path(file_path)
    if not p.is_file():
        raise FileNotFoundError(f"file not found: {p}")
    ext = Path(filename or p.name).suffix.lower()
    if ext not in (".pdf", ".txt", ".md"):
        raise ValueError("manuscript body must be .pdf, .txt, or .md")

    sid = src["id"]
    had_prev_body = bool(src.get("has_body"))
    prev_hashes = dict(src.get("media_hashes") or {})
    mdir = ws.source_dir(sid, "manuscript")
    mdir.parent.mkdir(parents=True, exist_ok=True)
    with _INGEST_LOCK:
        stage_dir = mdir.parent / f".stage-{sid}-{secrets.token_hex(4)}"
        backup_dir: Path | None = None
        try:
            new_raw_md, pages, lines_cnt, extractor, hashes, blocks, figures, page_labels = _write_manuscript_media(
                ws, sid, p, filename=filename or p.name, dest_dir=stage_dir
            )
            used_table_files: set[str] = set()
            table_paths: list[str | None] = []
            for fig in figures:
                table_md_path: str | None = None
                if fig.get("table_md"):
                    tdir = safe_child(stage_dir, "tables")
                    tdir.mkdir(parents=True, exist_ok=True)
                    base_tname = slugify(fig["fig_id"], 40)
                    tname = f"{base_tname}.md"
                    n = 2
                    while tname in used_table_files or (tdir / tname).exists():
                        tname = f"{base_tname}-{n}.md"
                        n += 1
                    used_table_files.add(tname)
                    tfile = safe_child(stage_dir, Path("tables") / tname)
                    tfile.write_text(str(fig["table_md"]), encoding="utf-8")
                    table_md_path = str(tfile.relative_to(stage_dir))
                table_paths.append(table_md_path)
            if mdir.exists():
                backup_dir = mdir.parent / f".backup-{sid}-{secrets.token_hex(4)}"
                os.replace(mdir, backup_dir)
            os.replace(stage_dir, mdir)
        except BaseException:
            shutil.rmtree(stage_dir, ignore_errors=True)
            if backup_dir is not None and backup_dir.exists() and not mdir.exists():
                os.replace(backup_dir, mdir)
            raise

        ts = now_iso()
        try:
            with ws.db.transaction(actor="human", tool="manuscript_body", summary=f"body {src['slug']}") as tx:
                tx.conn.execute("DELETE FROM source_blocks WHERE source_id = ?", (sid,))
                tx.conn.execute("DELETE FROM source_figures WHERE source_id = ?", (sid,))
                tx.update_row(
                    "sources",
                    {"id": sid},
                    {
                        "pages": pages,
                        "page_labels_json": dump_json(page_labels),
                        "page_offset": None,
                        "lines": lines_cnt,
                        "extractor": extractor,
                        "media_hashes_json": dump_json(hashes),
                        "updated_at": ts,
                    },
                )
                seen_bids: set[str] = set()
                for b in blocks:
                    bid = b["block_id"]
                    if bid in seen_bids:
                        bid = f"{bid}-{len(seen_bids)}"
                    seen_bids.add(bid)
                    tx.insert_row(
                        "source_blocks",
                        {
                            "source_id": sid,
                            "block_id": bid,
                            "page": b["page"],
                            "line_start": b["line_start"],
                            "line_end": b["line_end"],
                            "section": b["section"],
                            "speaker": "",
                            "text": b["text"],
                            "kind": b["kind"],
                        },
                        {"source_id": sid, "block_id": bid},
                    )
                for fig, table_md_path in zip(figures, table_paths):
                    tx.insert_row(
                        "source_figures",
                        {
                            "source_id": sid,
                            "fig_id": fig["fig_id"],
                            "kind": fig["kind"],
                            "label": fig["label"],
                            "page": fig["page"],
                            "caption": fig["caption"],
                            "image_path": None,
                            "table_md_path": table_md_path,
                            "ai_description": None,
                            "description_model": None,
                            "mentions_json": "[]",
                        },
                        {"source_id": sid, "fig_id": fig["fig_id"]},
                    )
                # B1-25: expire confirmed evaluation findings whose quoted passage is no longer in the replaced body
                if had_prev_body and hashes.get("raw.md") != prev_hashes.get("raw.md"):
                    is_line_body = pages == 0 and lines_cnt > 0
                    new_folded = grounding.fold(new_raw_md, lines=is_line_body)
                    ev_rows = tx.conn.execute(
                        "SELECT ef.id, ef.payload_json FROM evaluation_findings ef "
                        "JOIN reviews r ON r.id = ef.review_id "
                        "WHERE r.kind = 'evaluation' AND r.manuscript_source_id = ? AND ef.check_state = 'checked'",
                        (sid,),
                    ).fetchall()
                    for ef in ev_rows:
                        try:
                            payload = json.loads(ef["payload_json"] or "{}")
                        except Exception:
                            payload = {}
                        q_text = str(payload.get("claim_quote") or payload.get("thesis_quote") or "").strip()
                        if q_text:
                            needle = grounding.fold(q_text, lines=is_line_body)
                            still_present = bool(needle and grounding.find(new_folded, needle) >= 0)
                        else:
                            still_present = False
                        if not still_present:
                            tx.update_row(
                                "evaluation_findings",
                                {"id": ef["id"]},
                                {"check_state": "expired", "updated_at": ts},
                            )
        except BaseException:
            if backup_dir is not None and backup_dir.exists():
                shutil.rmtree(mdir, ignore_errors=True)
                os.replace(backup_dir, mdir)
            elif backup_dir is None and mdir.exists():
                shutil.rmtree(mdir, ignore_errors=True)
            raise
        if backup_dir is not None and backup_dir.exists():
            shutil.rmtree(backup_dir, ignore_errors=True)
    ws.embeddings.evict_manuscript(sid)
    if scan_citations:
        citations_svc.scan_manuscript_citations(ws, sid)
    return get_source(ws, sid)


def ingest_manuscript_attachment(
    ws: Workspace,
    dossier_ref: str,
    file_path: str | Path,
    *,
    title: str = "",
    resource_kind: str = "transcript",
    filename: str = "",
    actor: Actor = "human",
) -> dict[str, Any]:
    """Attach an isolated material (.pdf/.txt/.md/.csv) to a manuscript dossier under sources/manuscripts/."""
    if actor != "human":
        raise AuthorityError("attaching manuscript materials is human-only")
    parent = get_source(ws, dossier_ref)
    if parent["kind"] != "manuscript" or parent.get("parent_source_id"):
        raise ValueError(f"{parent['slug']} is not a top-level manuscript dossier")
    rk = resource_kind.strip().lower() or "transcript"
    if rk not in _VALID_RESOURCE_KINDS:
        raise ValueError(f"resource_kind must be one of {sorted(_VALID_RESOURCE_KINDS)}")
    p = Path(file_path)
    if not p.is_file():
        raise FileNotFoundError(f"file not found: {p}")

    eff_name = filename or p.name
    clean_title = title.strip() or Path(eff_name).stem
    file_hash = _sha256_file(p)
    ts = now_iso()
    base_slug = f"{parent['slug']}-{slugify(clean_title, 28)}"
    prov = new_provenance("human")

    created_mdir = False
    mdir: Path | None = None
    with _INGEST_LOCK:
        final_slug = _safe_manuscript_slug(ws, base_slug)
        sid = short_id(
            "src",
            {"parent": parent["id"], "hash": file_hash, "name": eff_name, "slug": final_slug, "nonce": secrets.token_hex(4), "ts": ts},
            length=10,
        )
        mdir = ws.source_dir(sid, "manuscript")
        try:
            mdir.parent.mkdir(parents=True, exist_ok=True)
            try:
                mdir.mkdir(exist_ok=False)
                created_mdir = True
            except FileExistsError:
                pass
            _, pages, lines_cnt, extractor, hashes, blocks, figures, page_labels = _write_manuscript_media(
                ws, sid, p, filename=eff_name, dest_dir=mdir, resource_kind=rk
            )
            with ws.db.transaction(actor="human", tool="manuscript_attach", summary=f"attach {final_slug} -> {parent['slug']}") as tx:
                final_slug = _safe_manuscript_slug(ws, base_slug, conn=tx.conn)
                tx.insert_row(
                    "sources",
                    {
                        "id": sid,
                        "slug": final_slug,
                        "kind": "manuscript",
                        "resource_kind": rk,
                        "parent_source_id": parent["id"],
                        "title": clean_title,
                        "pages": pages,
                        "page_labels_json": dump_json(page_labels),
                        "lines": lines_cnt,
                        "extractor": extractor,
                        "media_hashes_json": dump_json(hashes),
                        "owner": prov.owner,
                        "origin_actor": prov.origin_actor,
                        "origin_model": None,
                        "created_at": prov.created_at,
                        "updated_at": prov.updated_at,
                        "approved_at": prov.approved_at,
                    },
                    {"id": sid},
                )
                seen_bids: set[str] = set()
                for b in blocks:
                    bid = b["block_id"]
                    if bid in seen_bids:
                        bid = f"{bid}-{len(seen_bids)}"
                    seen_bids.add(bid)
                    tx.insert_row(
                        "source_blocks",
                        {
                            "source_id": sid,
                            "block_id": bid,
                            "page": b["page"],
                            "line_start": b["line_start"],
                            "line_end": b["line_end"],
                            "section": b["section"],
                            "speaker": b.get("speaker") or "",
                            "text": b["text"],
                            "kind": b["kind"],
                        },
                        {"source_id": sid, "block_id": bid},
                    )
                used_table_files: set[str] = set()
                for fig in figures:
                    table_md_path: str | None = None
                    if fig.get("table_md"):
                        tdir = safe_child(mdir, "tables")
                        tdir.mkdir(parents=True, exist_ok=True)
                        base_tname = slugify(fig["fig_id"], 40)
                        tname = f"{base_tname}.md"
                        n = 2
                        while tname in used_table_files or (tdir / tname).exists():
                            tname = f"{base_tname}-{n}.md"
                            n += 1
                        used_table_files.add(tname)
                        tfile = safe_child(mdir, Path("tables") / tname)
                        tfile.write_text(str(fig["table_md"]), encoding="utf-8")
                        table_md_path = str(tfile.relative_to(mdir))
                    tx.insert_row(
                        "source_figures",
                        {
                            "source_id": sid,
                            "fig_id": fig["fig_id"],
                            "kind": fig["kind"],
                            "label": fig["label"],
                            "page": fig["page"],
                            "caption": fig["caption"],
                            "image_path": None,
                            "table_md_path": table_md_path,
                            "ai_description": None,
                            "description_model": None,
                            "mentions_json": "[]",
                        },
                        {"source_id": sid, "fig_id": fig["fig_id"]},
                    )
        except BaseException:
            if created_mdir and mdir is not None:
                shutil.rmtree(mdir, ignore_errors=True)
            raise
    return get_source(ws, sid)


_STRICT_DOI_RE = re.compile(r"\A10\.\d{4,9}/\S+\Z")


def _norm_page1_tokens(text: str, *, is_haystack: bool = True) -> list[str]:
    """De-hyphenate line breaks, strip haystack footnote markers, fold diacritics, return Unicode word tokens."""
    t = cleanup.chars(str(text or ""))
    t = re.sub(r"[-\u2010\u2011\u2012\u2043]\s*\n\s*", "", t)
    if is_haystack:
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
    # Exact contiguous token sequence
    for i in range(m - n + 1):
        if hay[i : i + n] == needle:
            return True
    # Allow skipping a single-letter middle initial (e.g. "Alice Smith" matches "Alice M. Smith")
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
    # Direct word-bounded folded match (covers DOIs, punctuation-heavy titles, exact printed strings; never empty fold)
    folded_val = grounding.fold(clean)
    if not folded_val or not any(ch.isalnum() for ch in folded_val):
        return False
    if grounding.find(grounding.fold(dehyph), folded_val) >= 0:
        return True
    # Reject symbol/control-character stuffing or excessive punctuation padding on fallback token matching
    if any(unicodedata.category(ch) in ("Cc", "Cf", "Co", "Cs", "So") for ch in clean):
        return False
    non_space = [ch for ch in clean if not ch.isspace()]
    if non_space and sum(1 for ch in non_space if not ch.isalnum()) * 2 > len(non_space):
        return False
    val_tokens = _norm_page1_tokens(clean, is_haystack=False)
    page_tokens = _norm_page1_tokens(page1_text, is_haystack=True)
    if not val_tokens or not page_tokens:
        return False
    if _tokens_match(val_tokens, page_tokens):
        return True
    # Also support "Last, First" author format when page 1 prints "First Last"
    if "," in clean:
        parts = [p.strip() for p in clean.split(",", 1)]
        if parts[0] and parts[1]:
            flipped = _norm_page1_tokens(f"{parts[1]} {parts[0]}", is_haystack=False)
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
    # Single-letter initial: "A", "A.", "J."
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
    # Strip trailing footnote markers/years in parens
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
            # B1-14: if any name on the line is not recognized, return empty rather than a partial author list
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

    # 1. Explicit published/accepted/copyright years
    prio_years = [int(m.group(1)) for m in _PUB_YEAR_PRIORITY_RE.finditer(masked)]
    if hit := _first_valid(prio_years):
        return hit

    # 2. Month/date/venue header years (skipping "Received ..." dates)
    no_received = _RECEIVED_YEAR_RE.sub(" ", masked)
    date_years = [int(m.group(1)) for m in _DATE_YEAR_CTX_RE.finditer(no_received)]
    if hit := _first_valid(date_years):
        return hit

    # 3. Remaining years outside the title and received dates
    no_title = no_received
    if title:
        no_title = re.sub(re.escape(title), " ", no_received, flags=re.I)
    non_title_years = [int(m.group(1)) for m in _YEAR_RE.finditer(no_title)]
    if hit := _first_valid(non_title_years):
        return hit

    # 4. Fallback to pdf metadata creation/mod date verified on page 1
    meta = pdf_meta if isinstance(pdf_meta, dict) else {}
    for k in ("creationDate", "modDate"):
        if m_dt := re.search(r"((?:19|20)\d{2})", str(meta.get(k) or "")):
            yv = int(m_dt.group(1))
            if 1900 <= yv <= 2099 and _verify_printed_on_page1(str(yv), raw):
                return yv

    # 5. Last resort: any remaining page-1 year outside arXiv/DOI/citations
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

    # 1. DOI
    doi = ""
    if dm := _DOI_RE.search(dehyph):
        cand_doi = dm.group(1).rstrip(".,;:)]}>")
        if _verify_printed_on_page1(cand_doi, raw):
            doi = cand_doi

    # 2. Candidate title (PDF embedded title verified on page 1, else top non-boilerplate line + continuation)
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
            # Join wrapped title continuation lines (skipping author/date/venue/boilerplate lines)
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

    # 3. Year (1900..2099), skipping arXiv IDs, DOIs, received dates, citations, and preferring non-title years
    year = _extract_pub_year(dehyph, raw, title=title, pdf_meta=meta)

    # 4. Authors (embedded PDF author metadata verified on page 1, else author lines right below title)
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


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    tmp = path.parent / f".tmp-{secrets.token_hex(8)}.part"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(tmp), flags, 0o600)
    try:
        try:
            fh = os.fdopen(fd, "wb")
        except BaseException:
            os.close(fd)
            raise
        with fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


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
            _atomic_write_bytes(_receipt_path(ws, item_path), dump_json(receipt).encode("utf-8"))
        except OSError:
            pass


def _read_inbox_page1_checked(p: Path) -> tuple[str, dict[str, Any], str]:
    """Read page 1 text and metadata for an inbox item inside the isolated PDF worker; return (text, meta, error)."""
    if p.suffix.lower() == ".pdf":
        try:
            _check_pdf_header(p)
            res = _run_pdf_worker(p, mode="page1")
            return str(res.get("page1") or ""), dict(res.get("pdf_meta") or {}), ""
        except (PdfUnreadableError, ValueError, TimeoutError) as exc:
            return "", {}, str(exc) or "could not be read"
        except Exception:
            return "", {}, f"{p.name} could not be read"
    try:
        with p.open("rb") as fh:
            raw = fh.read(INBOX_PAGE1_CAP * 4)
        return raw.decode("utf-8", errors="replace")[:INBOX_PAGE1_CAP], {}, ""
    except Exception:
        return "", {}, f"{p.name} could not be read"


def _read_inbox_page1(p: Path) -> tuple[str, dict[str, Any]]:
    page1, pdf_meta, _ = _read_inbox_page1_checked(p)
    return page1, pdf_meta


def _build_inbox_item(ws: Workspace, p: Path) -> dict[str, Any]:
    st = p.stat()
    rp = _receipt_path(ws, p)
    rp_mtime = rp.stat().st_mtime_ns if (rp.is_file() and not rp.is_symlink()) else 0
    existing_venues = tuple(sorted({
        str(r["venue"])
        for r in ws.db.conn.execute(
            "SELECT DISTINCT venue FROM sources WHERE venue != '' AND kind != 'manuscript'"
        ).fetchall()
    }))
    cache_key = (str(p), st.st_mtime_ns, st.st_size, rp_mtime, existing_venues)
    with _INBOX_CACHE_LOCK:
        cached = _INBOX_ITEM_CACHE.get(cache_key)
        if cached is not None:
            return dict(cached)
    receipt = _read_receipt(ws, p)
    default_kind = "transcript" if p.suffix.lower() in (".txt", ".md") else "paper"
    unreadable_reason = _receipt_unreadable_for(receipt, st)
    if unreadable_reason:
        page1, pdf_meta = "", {}
    else:
        page1, pdf_meta, unreadable_reason = _read_inbox_page1_checked(p)
        if unreadable_reason:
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
    }
    with _INBOX_CACHE_LOCK:
        if len(_INBOX_ITEM_CACHE) >= _INBOX_CACHE_MAX:
            _INBOX_ITEM_CACHE.pop(next(iter(_INBOX_ITEM_CACHE)))
        _INBOX_ITEM_CACHE[cache_key] = item
    return dict(item)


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
    if kind not in ("paper", "transcript", "manuscript"):
        raise ValueError("kind must be paper, transcript, or manuscript")
    if not data:
        raise ValueError("uploaded file is empty")

    raw_name = Path(str(filename or "")).name
    clean_name = re.sub(r"[\x00-\x1f/\\<>]+", "_", raw_name).lstrip(".")
    if kind in ("paper", "manuscript"):
        if len(data) > MAX_PDF_BYTES:
            raise ValueError(f"PDF exceeds {MAX_PDF_BYTES} byte limit")
        if not data.startswith(b"%PDF-"):
            raise ValueError("file does not start with %PDF- magic header")
        if not clean_name:
            clean_name = "upload.pdf"
        elif Path(clean_name).suffix.lower() != ".pdf":
            clean_name = f"{clean_name}.pdf"
    else:
        if len(data) > TEXT_CAP:
            raise ValueError(f"text file exceeds {TEXT_CAP} byte cap")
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
        # B1-24: write receipt FIRST and clean up both on failure so a manuscript never lands unreceipted
        try:
            _atomic_write_bytes(rp, receipt_bytes)
            _atomic_write_bytes(dest, data)
        except BaseException:
            dest.unlink(missing_ok=True)
            rp.unlink(missing_ok=True)
            raise
    return _build_inbox_item(ws, dest)


def list_inbox(ws: Workspace, *, include_manuscripts: bool = True) -> list[dict[str, Any]]:
    """List waiting inbox PDFs and transcripts with receipt metadata, excerpts, and heuristic suggestions."""
    items: list[dict[str, Any]] = []
    for p in sorted(ws.inbox_dir.iterdir()):
        if p.name.startswith(".") or p.is_symlink() or not p.is_file() or p.suffix.lower() not in _INBOX_EXTS:
            continue
        if not include_manuscripts and str(_read_receipt(ws, p).get("kind") or "") == "manuscript":
            continue
        items.append(_build_inbox_item(ws, p))
    return items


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
    with _INBOX_LOCK:
        target = _find_inbox_file(ws, inbox_id)
        receipt = _read_receipt(ws, target)
        is_text = target.suffix.lower() in (".txt", ".md")
        receipt_kind = str(receipt.get("kind") or "")
        eff_kind = kind or (receipt_kind or ("transcript" if is_text else "paper"))
        if actor == "agent" and (eff_kind == "manuscript" or receipt_kind == "manuscript"):
            raise ValueError("agents cannot file manuscripts")
        eff_collections = collections if collections is not None else list(receipt.get("collections") or [])
        eff_study = (study if study is not None else str(receipt.get("study") or "")).strip()
        eff_slug = (slug or str(receipt.get("slug") or "")).strip() or None
        receipt_title = str(receipt.get("title") or "").strip()
        # Trust explicit human receipt title over agent-supplied title
        eff_title_in = (title.strip() or receipt_title) if actor == "human" else (receipt_title or title.strip())

        if eff_kind == "manuscript" and is_text:
            dos = create_manuscript_dossier(ws, eff_title_in or target.stem, slug=eff_slug, actor="human")
            src = attach_manuscript_body(ws, dos["source"]["id"], target, filename=target.name, actor="human")
        elif is_text or eff_kind == "transcript":
            study_id: str | None = None
            if eff_study:
                srow = ws.db.conn.execute(
                    "SELECT id FROM studies WHERE id = ? OR name = ?",
                    (eff_study, eff_study),
                ).fetchone()
                if srow is not None:
                    study_id = srow["id"]
                elif actor == "human":
                    study_id = set_study_profile(ws, eff_study, {}, actor="human")["id"]
            if actor == "human":
                final_title = eff_title_in or target.stem
            elif use_filename:
                final_title = receipt_title or target.stem
            elif receipt_title:
                final_title = receipt_title
            else:
                if target.stat().st_size > TEXT_CAP:
                    raise ValueError(f"text file exceeds {TEXT_CAP} byte cap")
                with target.open("rb") as fh:
                    p1_txt = _decode_transcript_bytes(fh.read(INBOX_PAGE1_CAP * 4))[:INBOX_PAGE1_CAP]
                final_title = eff_title_in if _verify_printed_on_page1(eff_title_in, p1_txt) else target.stem
            src = ingest_transcript(
                ws,
                target,
                title=final_title,
                study_id=study_id,
                slug=eff_slug or _make_default_slug(final_title, None, None),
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
                p1_res = _run_pdf_worker(target, mode="page1")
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
                    slug=eff_slug or _make_default_slug(checked_title, checked_authors, checked_year),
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
            if eff_kind == "manuscript":
                existing_ev = ws.db.conn.execute(
                    "SELECT id FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id = ?",
                    (src["id"],),
                ).fetchone()
                if existing_ev is None:
                    eval_slug = _unique_review_slug(ws, src["slug"])
                    rid = short_id("rev", eval_slug)
                    ts = now_iso()
                    with ws.db.transaction(actor="human", tool="manuscript_dossier", summary=f"evaluation {eval_slug}") as tx:
                        tx.insert_row(
                            "reviews",
                            {
                                "id": rid,
                                "slug": eval_slug,
                                "kind": "evaluation",
                                "title": src["title"],
                                "scope_json": "{}",
                                "criteria_json": "{}",
                                "columns_json": "[]",
                                "questions_json": "[]",
                                "leads_json": "[]",
                                "appraisal": 0,
                                "manuscript_source_id": src["id"],
                                "rubric_id": None,
                                "draft_label": "",
                                "doc_type": "manuscript",
                                "overall_grade": "",
                                "overall_comment": "",
                                "created_at": ts,
                                "updated_at": ts,
                            },
                            {"id": rid},
                        )
                citations_svc.scan_manuscript_citations(ws, src["id"])

        target.unlink(missing_ok=True)
        _receipt_path(ws, target).unlink(missing_ok=True)
        return src


inbox_file = file_inbox_item


def delete_inbox_item(ws: Workspace, inbox_id: str) -> dict[str, Any]:
    """Remove a staged inbox file and its receipt JSON."""
    with _INBOX_LOCK:
        target = _find_inbox_file(ws, inbox_id)
        target.unlink(missing_ok=True)
        _receipt_path(ws, target).unlink(missing_ok=True)
    return {"deleted": True, "inbox_id": inbox_id, "filename": target.name}


@functools.lru_cache(maxsize=128)
def _get_page_words_cached(
    pdf_str: str, mtime_ns: int, size: int, page: int
) -> tuple[int, float, float, tuple[tuple[float, float, float, float, str], ...], tuple[int, ...]]:
    import pymupdf

    doc = pymupdf.open(pdf_str)
    try:
        total = len(doc)
        if page < 1 or page > total:
            raise ValueError(f"page {page} out of range 1..{total}")
        pg = doc[page - 1]
        w = float(pg.rect.width) or 1.0
        h = float(pg.rect.height) or 1.0
        mat = pg.rotation_matrix

        def _clamp(v: float) -> float:
            return round(max(0.0, min(1.0, v)), 5)

        word_list: list[tuple[float, float, float, float, str]] = []
        line_nums: list[int] = []
        cur_line = 0
        prev_key: tuple[int, int] | None = None
        prev_y_mid = -1.0
        prev_h = 0.0
        for entry in pg.get_text("words"):
            x0, y0, x1, y1, word = entry[0], entry[1], entry[2], entry[3], entry[4]
            if not str(word).strip():
                continue
            blk_no = int(entry[5]) if len(entry) > 5 else 0
            ln_no = int(entry[6]) if len(entry) > 6 else 0
            rr = pymupdf.Rect(float(x0), float(y0), float(x1), float(y1)) * mat
            nx0, ny0, nx1, ny1 = _clamp(rr.x0 / w), _clamp(rr.y0 / h), _clamp(rr.x1 / w), _clamp(rr.y1 / h)
            y_mid = (ny0 + ny1) * 0.5
            wh = max(0.004, ny1 - ny0)
            key = (blk_no, ln_no)
            if cur_line == 0:
                cur_line = 1
                prev_y_mid = y_mid
                prev_h = wh
            elif key != prev_key:
                tol = max(prev_h, wh) * 0.45
                if abs(y_mid - prev_y_mid) > tol or y_mid < prev_y_mid - tol:
                    cur_line += 1
                    prev_y_mid = y_mid
                    prev_h = wh
                else:
                    prev_y_mid = (prev_y_mid + y_mid) * 0.5
                    prev_h = max(prev_h, wh)
            prev_key = key
            word_list.append((nx0, ny0, nx1, ny1, str(word)))
            line_nums.append(cur_line)
        return total, w, h, tuple(word_list), tuple(line_nums)
    finally:
        doc.close()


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
    res = _run_pdf_worker(Path(pdf_str), mode="raw_pages")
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
        # B1-22: also search accepted refined blocks whose text differs from raw PDF text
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
        # B1-22: also search accepted refined blocks whose text differs from raw lines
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


@functools.lru_cache(maxsize=64)
def _render_page_png_cached(pdf_str: str, mtime_ns: int, size: int, page: int, quote: str, dpi: int) -> tuple[bytes, int, int]:
    import pymupdf

    doc = pymupdf.open(pdf_str)
    try:
        total = len(doc)
        if page < 1 or page > total:
            raise ValueError(f"page {page} out of range 1..{total}")
        pg = doc[page - 1]
        hits = 0
        if quote:
            rects = anchor.page_rects(Path(pdf_str), page, quote)
            derot = pg.derotation_matrix
            for rx0, ry0, rx1, ry1 in rects:
                r = pymupdf.Rect(rx0 * pg.rect.width, ry0 * pg.rect.height, rx1 * pg.rect.width, ry1 * pg.rect.height) * derot
                if not r.is_empty and r.is_valid:
                    pg.add_highlight_annot(r)
                    hits += 1
        eff_dpi = float(min(max(dpi, 72), 250))
        area_pt2 = max(float(pg.rect.width) * float(pg.rect.height), 1.0)
        if area_pt2 > MAX_PIXELS:
            raise ValueError(f"PDF page {page} exceeds pixel cap")
        if area_pt2 * ((eff_dpi / 72.0) ** 2) > MAX_PIXELS:
            eff_dpi = max(1.0, float(math.floor(72.0 * math.sqrt(MAX_PIXELS / area_pt2))))
        pix = pg.get_pixmap(dpi=int(eff_dpi))
        return pix.tobytes("png"), total, hits
    finally:
        doc.close()


_PDF_HL_COLORS: dict[str, tuple[float, float, float]] = {
    "yellow": (1.0, 0.84, 0.0),
    "green": (0.20, 0.76, 0.41),
    "red": (0.91, 0.33, 0.33),
    "blue": (0.29, 0.55, 0.94),
}


def render_page_png(ws: Workspace, ref: str, page: int, *, quote: str | None = None, dpi: int = 150) -> tuple[bytes, int, int]:
    """Render a PDF page PNG server-side with optional verbatim quote highlight (LRU cached)."""
    src = get_source(ws, ref)
    pdf_path = safe_child(ws.source_dir(src["id"], src["kind"]), "source.pdf")
    if not pdf_path.is_file():
        raise FileNotFoundError(f"source.pdf not found for {src['slug']}")
    st = pdf_path.stat()
    return _render_page_png_cached(str(pdf_path), st.st_mtime_ns, st.st_size, page, (quote or "").strip(), int(dpi))


def export_annotated_pdf(ws: Workspace, ref: str) -> tuple[bytes, str]:
    """Return `(pdf_bytes, filename)` with the source's highlights and annotation notes baked into the PDF."""
    import pymupdf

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

    doc = pymupdf.open(str(pdf_path))
    try:
        total = len(doc)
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
            pg = doc[pg_idx]
            w = float(pg.rect.width) or 1.0
            h = float(pg.rect.height) or 1.0
            derot = pg.derotation_matrix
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

            pdf_rects: list[Any] = []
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
                rect = pymupdf.Rect(x0 * w, y0 * h, x1 * w, y1 * h) * derot
                if not rect.is_empty and rect.is_valid:
                    pdf_rects.append(rect)

            if not pdf_rects and text:
                probe = " ".join(text.split())[:200]
                if probe:
                    pdf_rects = [r for r in pg.search_for(probe) if not r.is_empty and r.is_valid]

            if pdf_rects:
                hl = pg.add_highlight_annot(pdf_rects)
                if hl is not None:
                    hl.set_colors(stroke=rgb)
                    hl.set_opacity(0.45)
                    info: dict[str, str] = {"title": "litkit"}
                    if note:
                        info["content"] = note
                    hl.set_info(info)
                    hl.update()
            elif note or text:
                idx_off = sticky_offsets.get(pg_idx, 0)
                sticky_offsets[pg_idx] = idx_off + 1
                max_y = max(24.0, h - 24.0)
                x_pos = min(24.0, w * 0.5)
                pt = pymupdf.Point(x_pos, min(24.0 + idx_off * 22.0, max_y)) * derot
                st_ann = pg.add_text_annot(pt, note or text)
                if st_ann is not None:
                    st_ann.set_colors(stroke=rgb)
                    st_ann.set_info({"title": "litkit", "content": note or text})
                    st_ann.update()

        data = doc.tobytes(garbage=3, deflate=True)
        slug_base = str(src["slug"] or src["id"])[:110]
        return data, f"{slug_base}.pdf"
    finally:
        doc.close()

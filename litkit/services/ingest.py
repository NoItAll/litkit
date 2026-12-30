"""Ingestion service: PDFs, transcripts, manuscript dossiers & attachments, inbox staging/filing, and PDF rendering."""
from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Iterator
import codecs
import contextlib
import csv
import hashlib
import io
import json
import os
import re
import secrets
import shutil
import sqlite3
import threading
import unicodedata
from pathlib import Path
from typing import Any

from .. import cleanup, grounding
from ..db import AuthorityError, index_block, index_figure, index_source, require_non_manuscript
from ..models import Actor, new_provenance, now_iso, short_id
from . import citations as citations_svc
from . import venues as venues_svc
from ._common import distinct_venues
from ._pdf_extract import (
    INBOX_PAGE1_CAP,
    MAX_PAGES,
    MAX_PDF_BYTES,
    MAX_PIXELS,
    PDF_FULL_TIMEOUT_SEC,
    PDF_PAGE1_TIMEOUT_SEC,
    PDF_WORKER_MEM_BYTES,
    TEXT_CAP,
    PdfUnreadableError,
    _CAPTION_RE,
    _PDF_SEM,
    _PDF_WORKER_CODE,
    _check_pdf_header,
    _detect_caption_figures,
    _extract_docling_figures,
    _extract_pdf_text,
    _run_pdf_worker,
    ensure_source_page_labels,
    ensure_workspace_pdf_page_labels,
)
from .inbox import (
    INBOX_EXCERPT_CAP,
    _INBOX_CACHE_LOCK,
    _INBOX_CACHE_MAX,
    _INBOX_EXTS,
    _INBOX_ITEM_CACHE,
    _INBOX_LOCK,
    _STRICT_DOI_RE,
    _atomic_write_bytes,
    _build_inbox_item,
    _find_inbox_file,
    _inbox_id,
    _norm_page1_tokens,
    _persist_inbox_unreadable,
    _read_inbox_page1_checked,
    _read_receipt,
    _receipt_path,
    _receipt_unreadable_for,
    _split_author_candidates,
    _tokens_match,
    _verify_printed_on_page1,
    delete_inbox_item,
    extract_page1_heuristic,
    file_inbox_item,
    get_source_full_text,
    get_source_page1,
    inbox_file,
    inbox_list,
    list_inbox,
    run_inbox_offline,
    stage_upload,
)
from .pdf_viewer import (
    _PDF_HL_COLORS,
    _get_page_words_cached,
    _norm_doc_search,
    _pdf_page_texts_cached,
    _render_page_png_cached,
    export_annotated_pdf,
    get_page_words,
    render_page_png,
    render_region_png,
    search_source,
)
from .sources import add_to_collection, delete_source, get_source, make_default_slug, normalize_pdf_page_labels, set_study_profile
from .workspace import Workspace, dump_json, safe_child, slugify, unique_slug

MAX_CSV_COLS = 500
MAX_CSV_ROWS = 50_000
MAX_CSV_CELLS = 500_000
_INGEST_LOCK = threading.RLock()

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
_VALID_RESOURCE_KINDS = frozenset({"transcript", "code", "table", "appendix", "data", "other"})
_VALID_DOC_TYPES = frozenset({"expose", "manuscript", "thesis", "artifacts", "other"})


class DuplicateSourceError(ValueError):
    """Raised when an ingested file's content hash already exists in the workspace."""

    def __init__(self, message: str, *, existing: dict[str, Any]) -> None:
        super().__init__(message)
        self.existing = existing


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


def _decode_transcript_prefix(path: Path, max_chars: int = INBOX_PAGE1_CAP) -> str:
    """Decode up to `max_chars` of a text file without splitting multi-byte UTF-8/UTF-16 characters."""
    if path.stat().st_size > TEXT_CAP:
        raise ValueError(f"text file exceeds {TEXT_CAP} byte cap")
    read_limit = max_chars * 4 + 64
    with path.open("rb") as fh:
        raw = fh.read(read_limit + 1)
    if len(raw) <= read_limit:
        return _decode_transcript_bytes(raw)[:max_chars]
    chunk = raw[:read_limit]
    for bom, enc in ((codecs.BOM_UTF8, "utf-8-sig"), (codecs.BOM_UTF16_LE, "utf-16"), (codecs.BOM_UTF16_BE, "utf-16")):
        if chunk.startswith(bom):
            dec = codecs.getincrementaldecoder(enc)()
            return unicodedata.normalize("NFC", dec.decode(chunk, final=False))[:max_chars]
    if b"\0" in chunk or chunk.startswith(b"%PDF-"):
        raise ValueError("transcript must be a plain text (.txt/.md) file")
    try:
        dec = codecs.getincrementaldecoder("utf-8")()
        return unicodedata.normalize("NFC", dec.decode(chunk, final=False))[:max_chars]
    except UnicodeDecodeError:
        pass
    try:
        return unicodedata.normalize("NFC", chunk.decode("cp1252"))[:max_chars]
    except UnicodeDecodeError:
        return unicodedata.normalize("NFC", chunk.decode("latin-1"))[:max_chars]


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


def _parse_and_format_transcript(raw_bytes: bytes) -> tuple[str, list[str], list[dict[str, Any]], str]:
    """Decode transcript bytes into `(raw_text, lines_list, blocks, line_anchored_raw_md)`."""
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
    return raw_text, lines_list, blocks, raw_md


@contextlib.contextmanager
def _staged_ingest_dir(ws: Workspace, sid: str, mdir: Path) -> Iterator[tuple[Path, Callable[[], None]]]:
    """Stage source files into a sibling `.stage-*` dir and swap cleanly into `mdir` (must hold `_INGEST_LOCK`)."""
    mdir.parent.mkdir(parents=True, exist_ok=True)
    stage_dir = mdir.parent / f".stage-{sid}-{secrets.token_hex(4)}"
    orphan_backup: Path | None = None
    swapped = False

    def swap() -> None:
        nonlocal orphan_backup, swapped
        if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
            existing = get_source(ws, sid)
            raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing)
        if mdir.exists() or mdir.is_symlink():
            orphan_backup = mdir.parent / f".orphan-{sid}-{secrets.token_hex(4)}"
            os.replace(mdir, orphan_backup)
        os.replace(stage_dir, mdir)
        swapped = True

    def rollback() -> None:
        shutil.rmtree(stage_dir, ignore_errors=True)
        if swapped:
            shutil.rmtree(mdir, ignore_errors=True)
        if (
            orphan_backup is not None
            and (orphan_backup.exists() or orphan_backup.is_symlink())
            and not (mdir.exists() or mdir.is_symlink())
        ):
            os.replace(orphan_backup, mdir)

    try:
        stage_dir.mkdir(exist_ok=False)
        yield stage_dir, swap
    except sqlite3.IntegrityError:
        rollback()
        if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
            existing = get_source(ws, sid)
            raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing) from None
        raise
    except BaseException:
        rollback()
        raise
    else:
        if orphan_backup is not None and (orphan_backup.exists() or orphan_backup.is_symlink()):
            if orphan_backup.is_symlink() or orphan_backup.is_file():
                orphan_backup.unlink(missing_ok=True)
            else:
                shutil.rmtree(orphan_backup, ignore_errors=True)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(65536):
            h.update(chunk)
    return h.hexdigest()


def _parse_blocks(raw_md: str, *, is_transcript: bool = False, allow_headings: bool = True) -> list[dict[str, Any]]:
    """Parse raw.md into deterministic page- or line-anchored blocks (tracking float Table/Figure kinds)."""
    blocks: list[dict[str, Any]] = []
    cur_page: int | None = 1 if not is_transcript else None
    cur_line: int | None = 1 if is_transcript else None
    section = ""
    float_kind: str | None = None
    buf: list[str] = []

    def flush() -> None:
        nonlocal buf
        text = "\n".join(buf).strip()
        buf = []
        if not text:
            return
        if not re.sub(r"<!--.*?-->", "", text, flags=re.S).strip():
            return
        prefix = f"l{cur_line or 1}" if is_transcript else f"p{cur_page or 1}"
        bid = f"{prefix}-{hashlib.sha1(grounding.norm(text).encode()).hexdigest()[:6]}"
        if float_kind is not None:
            blk_kind = float_kind
        elif not is_transcript and all(ln.strip().startswith("|") for ln in text.splitlines() if ln.strip()):
            blk_kind = "table"
        else:
            blk_kind = "paragraph"
        blocks.append({
            "block_id": bid,
            "page": None if is_transcript else (cur_page or 1),
            "line_start": cur_line if is_transcript else None,
            "line_end": cur_line if is_transcript else None,
            "section": section,
            "speaker": "",
            "text": text,
            "kind": blk_kind,
        })

    for line in raw_md.splitlines():
        stripped = line.strip()
        m = grounding.PAGE.match(stripped)
        if m:
            flush()
            float_kind = None
            num = int(m.group(1))
            if is_transcript:
                cur_line = num
            else:
                cur_page = num
            continue
        if not is_transcript:
            m_start = cleanup.FLOAT_START_RE.match(stripped)
            if m_start:
                flush()
                float_kind = "table" if m_start.group(1) == "Table" else "figure"
                continue
            if cleanup.FLOAT_END_RE.match(stripped):
                flush()
                float_kind = None
                continue
        if allow_headings and float_kind is None and _HEADING_RE.match(line):
            flush()
            section = line.lstrip("#").strip()
            continue
        if not stripped:
            flush()
        else:
            buf.append(line)
    flush()
    return blocks


def _unique_slug(ws: Workspace, base: str, *, conn: Any | None = None) -> str:
    return unique_slug(conn or ws.db.conn, "sources", base)


def _safe_manuscript_slug(
    ws: Workspace,
    base: str,
    *,
    conn: Any | None = None,
    exclude_id: str | None = None,
) -> str:
    s = slugify(base)
    if s == "rubrics":
        s = "rubrics-manuscript"
    extra_where = "id != ?" if exclude_id else ""
    extra_params = (exclude_id,) if exclude_id else ()
    return unique_slug(
        conn or ws.db.conn,
        "sources",
        s,
        reserved=("rubrics",),
        extra_where=extra_where,
        extra_params=extra_params,
    )


def _extract_page1_meta_from_raw(
    ws: Workspace,
    raw_md: str,
    *,
    pdf_meta: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """Run offline page-1 bibliographic heuristic extraction against non-manuscript workspace venues."""
    existing_venues = distinct_venues(ws)
    page1_head = re.sub(
        r"<!--\s*(?:page|line)\s+\d+\s*-->",
        "",
        re.split(r"<!--\s*page\s+2\s*-->", raw_md, maxsplit=1)[0],
    ).strip()[:INBOX_PAGE1_CAP]
    if not page1_head:
        return {}, existing_venues
    return extract_page1_heuristic(page1_head, pdf_meta=pdf_meta, existing_venues=existing_venues), existing_venues


def _unique_review_slug(ws: Workspace, base: str, *, conn: Any | None = None) -> str:
    s = slugify(base)
    if s == "rubrics":
        s = "rubrics-manuscript"
    return unique_slug(conn or ws.db.conn, "reviews", s, id_prefix="rev", reserved=("rubrics",), fallback="review")


def _write_figure_tables(mdir: Path, figures: list[dict[str, Any]]) -> list[str | None]:
    """Write any Docling table markdown files under `<mdir>/tables/` and return parallel relative paths."""
    used_table_files: set[str] = set()
    table_paths: list[str | None] = []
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
        table_paths.append(table_md_path)
    return table_paths


def _write_figure_images(mdir: Path, pdf_path: Path, figures: list[dict[str, Any]]) -> list[str | None]:
    """Best-effort crop PNGs for figures with valid bbox & page under `<mdir>/figures/` and return parallel relative paths."""
    used_image_files: set[str] = set()
    image_paths: list[str | None] = []
    has_pdf = pdf_path.is_file()
    for fig in figures:
        image_rel: str | None = None
        if has_pdf and fig.get("kind") == "figure" and fig.get("bbox") and fig.get("page"):
            try:
                png_bytes = render_region_png(pdf_path, int(fig["page"]), fig["bbox"])
            except Exception:  # noqa: BLE001
                png_bytes = None
            if png_bytes:
                fdir = safe_child(mdir, "figures")
                fdir.mkdir(parents=True, exist_ok=True)
                base_fname = slugify(fig["fig_id"], 40)
                fname = f"{base_fname}.png"
                n = 2
                while fname in used_image_files or (fdir / fname).exists():
                    fname = f"{base_fname}-{n}.png"
                    n += 1
                used_image_files.add(fname)
                ffile = safe_child(mdir, Path("figures") / fname)
                ffile.write_bytes(png_bytes)
                image_rel = str(ffile.relative_to(mdir))
        image_paths.append(image_rel)
    return image_paths


def _insert_source_blocks(
    tx: Any,
    sid: str,
    blocks: list[dict[str, Any]],
    *,
    title: str,
    kind: str,
    index: bool = False,
) -> None:
    """Insert deduplicated `source_blocks` rows for `sid` and optionally index them in search_units."""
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
        if index:
            index_block(tx, sid, title, kind, b, block_id=bid)


def _insert_source_figures(
    tx: Any,
    sid: str,
    figures: list[dict[str, Any]],
    table_paths: list[str | None],
    *,
    title: str,
    kind: str,
    image_paths: list[str | None] | None = None,
) -> None:
    """Insert `source_figures` rows for `sid` and index them for non-manuscript sources."""
    eff_images = image_paths if image_paths is not None else [None] * len(figures)
    for fig, table_md_path, image_path in zip(figures, table_paths, eff_images):
        tx.insert_row(
            "source_figures",
            {
                "source_id": sid,
                "fig_id": fig["fig_id"],
                "kind": fig["kind"],
                "label": fig["label"],
                "page": fig["page"],
                "caption": fig["caption"],
                "image_path": image_path,
                "table_md_path": table_md_path,
                "ai_description": None,
                "description_model": None,
                "mentions_json": "[]",
            },
            {"source_id": sid, "fig_id": fig["fig_id"]},
        )
        if kind != "manuscript":
            index_figure(tx, sid, title, fig)


def _insert_evaluation_review(
    tx: Any,
    sid: str,
    eval_slug: str,
    *,
    title: str,
    rubric_id: str | None = None,
    draft_label: str = "",
    doc_type: str = "manuscript",
    created_at: str,
    updated_at: str,
) -> str:
    """Insert the 1:1 `evaluation` review row linked to a manuscript source and return its ID."""
    rid = short_id("rev", eval_slug)
    tx.insert_row(
        "reviews",
        {
            "id": rid,
            "slug": eval_slug,
            "kind": "evaluation",
            "title": title,
            "scope_json": "{}",
            "criteria_json": "{}",
            "columns_json": "[]",
            "questions_json": "[]",
            "leads_json": "[]",
            "appraisal": 0,
            "manuscript_source_id": sid,
            "rubric_id": rubric_id,
            "draft_label": draft_label,
            "doc_type": doc_type,
            "overall_grade": "",
            "overall_comment": "",
            "created_at": created_at,
            "updated_at": updated_at,
        },
        {"id": rid},
    )
    return rid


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
    if kind == "manuscript" and actor != "human":
        raise AuthorityError("ingesting a manuscript is human-only")
    resolved_follows: str | None = None
    if follows_source_id:
        if kind != "manuscript":
            raise ValueError("follows_source_id is only valid when kind='manuscript'")
        fsrc = get_source(ws, follows_source_id)
        if fsrc["kind"] != "manuscript" or fsrc.get("parent_source_id"):
            raise ValueError("follows_source_id must reference a top-level manuscript")
        resolved_follows = fsrc["id"]
    src_file = Path(pdf_path)
    if not src_file.is_file():
        raise FileNotFoundError(f"PDF not found: {src_file}")
    pdf_hash = _sha256_file(src_file)
    sid = short_id("src", {"hash": pdf_hash, "kind": kind}, length=10)
    if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
        existing = get_source(ws, sid)
        raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing)

    raw_md, pages, extractor, docling_figs, pdf_meta, page_labels = _extract_pdf_text(src_file)
    extracted_meta: dict[str, Any] = {}
    if auto_meta:
        extracted_meta, existing_venues = _extract_page1_meta_from_raw(ws, raw_md, pdf_meta=pdf_meta)
    else:
        existing_venues = distinct_venues(ws)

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
    base_slug = slug or make_default_slug(eff_title, eff_authors, eff_year)
    mdir = ws.source_dir(sid, kind)
    blocks = _parse_blocks(raw_md, is_transcript=False, allow_headings=(extractor == "docling"))
    figures = docling_figs if docling_figs else _detect_caption_figures(blocks)
    prov = new_provenance(actor, model)

    with _INGEST_LOCK:
        if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
            existing = get_source(ws, sid)
            raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing)
        final_slug = _safe_manuscript_slug(ws, base_slug) if kind == "manuscript" else _unique_slug(ws, base_slug)
        with _staged_ingest_dir(ws, sid, mdir) as (stage_dir, swap_dir):
            shutil.copy2(src_file, stage_dir / "source.pdf")
            (stage_dir / "raw.md").write_text(raw_md, encoding="utf-8")
            table_paths = _write_figure_tables(stage_dir, figures)
            image_paths = _write_figure_images(stage_dir, stage_dir / "source.pdf", figures)
            swap_dir()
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
                        "follows_source_id": resolved_follows,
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
                _insert_source_blocks(tx, sid, blocks, title=eff_title, kind=kind, index=True)
                _insert_source_figures(tx, sid, figures, table_paths, title=eff_title, kind=kind, image_paths=image_paths)
                if kind == "manuscript":
                    eval_slug = _unique_review_slug(ws, final_slug, conn=tx.conn)
                    _insert_evaluation_review(
                        tx, sid, eval_slug, title=eff_title, created_at=prov.created_at, updated_at=prov.updated_at
                    )
                else:
                    src_row = tx.fetch_one("sources", {"id": sid})
                    if src_row is not None:
                        index_source(tx, src_row)
                    for col in collections or []:
                        add_to_collection(ws, sid, col, actor=actor, model=model, session_id=session_id)
    if kind == "paper":
        citations_svc.link_works(ws, source_id=sid, actor=actor, session_id=session_id)
    if kind == "manuscript":
        citations_svc.scan_manuscript_citations(ws, sid)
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
    eff_resource_kind: str | None = None
    if resource_kind is not None:
        rk = str(resource_kind).strip().lower()
        if rk:
            if rk not in _VALID_RESOURCE_KINDS:
                raise ValueError(f"resource_kind must be one of {sorted(_VALID_RESOURCE_KINDS)}")
            eff_resource_kind = rk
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

    raw_text, lines_list, blocks, raw_md = _parse_and_format_transcript(raw_bytes)
    clean_title = title.strip() or p.stem
    base_slug = slug or make_default_slug(clean_title, None, None)
    mdir = ws.source_dir(sid, "transcript")
    suffix = p.suffix.lower() if p.suffix.lower() in (".txt", ".md") else ".txt"
    prov = new_provenance(actor, model)

    with _INGEST_LOCK:
        if ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (sid,)).fetchone():
            existing = get_source(ws, sid)
            raise DuplicateSourceError(f"already in workspace as {existing['slug']}", existing=existing)
        final_slug = _unique_slug(ws, base_slug)
        with _staged_ingest_dir(ws, sid, mdir) as (stage_dir, swap_dir):
            (stage_dir / f"source{suffix}").write_bytes(raw_bytes)
            (stage_dir / "raw.orig.txt").write_text(raw_text, encoding="utf-8")
            (stage_dir / "raw.md").write_text(raw_md, encoding="utf-8")
            swap_dir()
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
                        "resource_kind": eff_resource_kind,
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
                _insert_source_blocks(tx, sid, blocks, title=clean_title, kind="transcript", index=True)
                tr_row = tx.fetch_one("sources", {"id": sid})
                if tr_row is not None:
                    index_source(tx, tr_row)
                for col in collections or []:
                    add_to_collection(ws, sid, col, actor=actor, model=model, session_id=session_id)
    if ws.on_source_added:
        ws.on_source_added(sid)
    return get_source(ws, sid)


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
    rows: list[list[str]] = []
    width = 0
    try:
        for row in csv.reader(io.StringIO(raw_text, newline=""), dialect=dialect):
            if not row:
                continue
            row_len = len(row)
            if row_len > MAX_CSV_COLS:
                raise ValueError(f"CSV attachment exceeds {MAX_CSV_COLS} column limit")
            if row_len > width:
                width = row_len
            rows.append(row)
            if len(rows) > MAX_CSV_ROWS:
                raise ValueError(f"CSV attachment exceeds {MAX_CSV_ROWS} row limit")
            if width * len(rows) > MAX_CSV_CELLS:
                raise ValueError(f"CSV attachment exceeds {MAX_CSV_CELLS} cell limit")
    except csv.Error as exc:
        raise ValueError(f"invalid CSV attachment: {exc}") from exc
    if not rows or width == 0:
        return "", 0
    md_lines: list[str] = []

    def _fmt_row(vals: list[str]) -> str:
        padded = [re.sub(r"[\r\n]+", " ", str(v)).replace("|", "\\|").replace("<!--", "&lt;!--").strip() for v in vals]
        padded.extend([""] * (width - len(padded)))
        return "| " + " | ".join(padded) + " |"

    md_lines.append("<!-- line 1 -->\n" + _fmt_row(rows[0]))
    md_lines.append("<!-- line 2 -->\n| " + " | ".join("---" for _ in range(width)) + " |")
    for idx, row in enumerate(rows[1:], 3):
        md_lines.append(f"<!-- line {idx} -->\n" + _fmt_row(row))
    raw_md = "\n\n".join(md_lines)
    if len(raw_md) > TEXT_CAP:
        raise ValueError(f"rendered CSV markdown exceeds {TEXT_CAP} character cap")
    return raw_md, len(rows) + 1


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
        if fsrc["kind"] != "manuscript" or fsrc.get("parent_source_id"):
            raise ValueError("follows_source_id must reference a top-level manuscript")
        resolved_follows = fsrc["id"]
    resolved_rubric: str | None = None
    if rubric_id:
        rrow = ws.db.conn.execute("SELECT id FROM rubrics WHERE id = ? OR slug = ?", (rubric_id, rubric_id)).fetchone()
        if rrow is None:
            raise LookupError(f"rubric not found: {rubric_id}")
        resolved_rubric = rrow["id"]

    base_slug = slug or make_default_slug(clean, None, None)
    ts = now_iso()
    prov = new_provenance("human")
    with _INGEST_LOCK:
        with ws.db.transaction(actor="human", tool="manuscript_dossier", summary=f"dossier {slugify(base_slug)}") as tx:
            final_slug = _safe_manuscript_slug(ws, base_slug, conn=tx.conn)
            eval_slug = _unique_review_slug(ws, final_slug, conn=tx.conn)
            sid = short_id("src", {"kind": "manuscript", "slug": final_slug, "ts": ts, "nonce": secrets.token_hex(4)}, length=10)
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
            rid = _insert_evaluation_review(
                tx,
                sid,
                eval_slug,
                title=clean,
                rubric_id=resolved_rubric,
                draft_label=draft_label.strip(),
                doc_type=doc_type,
                created_at=ts,
                updated_at=ts,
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
) -> tuple[str, int, int, str, dict[str, str], list[dict[str, Any]], list[dict[str, Any]], list[str], dict[str, Any]]:
    """Extract PDF/TXT/MD/CSV into sources/manuscripts/<sid>/ (strictly isolated, never indexed globally)."""
    ext = Path(filename or file_path.name).suffix.lower()
    if ext not in (".pdf", ".txt", ".md", ".csv"):
        raise ValueError("manuscript files must be .pdf, .txt, .md, or .csv")
    mdir = dest_dir if dest_dir is not None else ws.source_dir(sid, "manuscript")
    mdir.mkdir(parents=True, exist_ok=True)
    if ext == ".pdf":
        pdf_hash = _sha256_file(file_path)
        raw_md, pages, extractor, docling_figs, pdf_meta, page_labels = _extract_pdf_text(file_path)
        shutil.copy2(file_path, mdir / "source.pdf")
        (mdir / "raw.md").write_text(raw_md, encoding="utf-8")
        blocks = _parse_blocks(raw_md, is_transcript=False, allow_headings=(extractor == "docling"))
        figures = docling_figs if docling_figs else _detect_caption_figures(blocks)
        hashes = {"source.pdf": pdf_hash, "raw.md": hashlib.sha256(raw_md.encode()).hexdigest()}
        return raw_md, pages, 0, extractor, hashes, blocks, figures, page_labels, pdf_meta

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
        raw_text, lines_list, blocks, raw_md = _parse_and_format_transcript(raw_bytes)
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
    return raw_md, 0, line_count, extractor, hashes, blocks, [], [], {}


def attach_manuscript_body(
    ws: Workspace,
    dossier_ref: str,
    file_path: str | Path,
    *,
    filename: str = "",
    scan_citations: bool = True,
    auto_meta: bool = True,
    auto_title: bool = False,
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
            new_raw_md, pages, lines_cnt, extractor, hashes, blocks, figures, page_labels, pdf_meta = _write_manuscript_media(
                ws, sid, p, filename=filename or p.name, dest_dir=stage_dir
            )
            table_paths = _write_figure_tables(stage_dir, figures)
            image_paths = _write_figure_images(stage_dir, stage_dir / "source.pdf", figures)
            if mdir.exists():
                backup_dir = mdir.parent / f".backup-{sid}-{secrets.token_hex(4)}"
                os.replace(mdir, backup_dir)
            os.replace(stage_dir, mdir)
        except BaseException:
            shutil.rmtree(stage_dir, ignore_errors=True)
            if backup_dir is not None and backup_dir.exists() and not mdir.exists():
                os.replace(backup_dir, mdir)
            raise

        extracted_meta: dict[str, Any] = {}
        existing_venues: list[str] = []
        if auto_meta:
            extracted_meta, existing_venues = _extract_page1_meta_from_raw(ws, new_raw_md, pdf_meta=pdf_meta)

        ts = now_iso()
        try:
            with ws.db.transaction(actor="human", tool="manuscript_body", summary=f"body {src['slug']}") as tx:
                cur = tx.fetch_one("sources", {"id": sid})
                if cur is None:
                    raise LookupError(f"manuscript dossier deleted during upload: {sid}")
                cur_authors = json.loads(cur["authors_json"] or "[]")
                cur_title = str(cur["title"] or "")
                eff_title = cur_title
                ext_title = str(extracted_meta.get("title") or "").strip()
                title_edited_concurrently = cur_title != str(src["title"] or "")
                allow_auto_title = bool(auto_title and not title_edited_concurrently)

                for r in tx.conn.execute("SELECT block_id FROM source_blocks WHERE source_id = ?", (sid,)).fetchall():
                    tx.delete_row("source_blocks", {"source_id": sid, "block_id": r["block_id"]})
                for r in tx.conn.execute("SELECT fig_id FROM source_figures WHERE source_id = ?", (sid,)).fetchall():
                    tx.delete_row("source_figures", {"source_id": sid, "fig_id": r["fig_id"]})
                src_updates: dict[str, Any] = {
                    "pages": pages,
                    "page_labels_json": dump_json(page_labels),
                    "page_offset": None,
                    "lines": lines_cnt,
                    "extractor": extractor,
                    "media_hashes_json": dump_json(hashes),
                    "updated_at": ts,
                }
                if auto_meta:
                    if allow_auto_title and ext_title and ext_title != cur_title:
                        eff_title = ext_title
                        src_updates["title"] = eff_title
                    ext_authors = list(extracted_meta.get("authors") or [])
                    eff_authors = cur_authors
                    if ext_authors and (allow_auto_title or not cur_authors):
                        eff_authors = ext_authors
                        src_updates["authors_json"] = dump_json(eff_authors)
                    ext_year = extracted_meta.get("year")
                    eff_year = cur["year"]
                    if ext_year is not None and (allow_auto_title or cur["year"] is None):
                        eff_year = ext_year
                        src_updates["year"] = eff_year
                    raw_venue_in = str(extracted_meta.get("venue_raw") or extracted_meta.get("venue") or "").strip()
                    if raw_venue_in and (allow_auto_title or not str(cur["venue"] or "").strip()):
                        eff_venue = venues_svc.normalize_venue(raw_venue_in, existing_venues=existing_venues)
                        src_updates["venue"] = eff_venue
                        src_updates["venue_raw"] = raw_venue_in if raw_venue_in != eff_venue else ""
                    ext_doi = str(extracted_meta.get("doi") or "").strip()
                    if ext_doi and (allow_auto_title or not str(cur["doi"] or "").strip()):
                        src_updates["doi"] = ext_doi
                    if allow_auto_title and (ext_title or ext_authors or ext_year is not None):
                        base_slug = make_default_slug(eff_title, eff_authors, eff_year)
                        if base_slug:
                            src_updates["slug"] = _safe_manuscript_slug(ws, base_slug, conn=tx.conn, exclude_id=sid)
                tx.update_row("sources", {"id": sid}, src_updates)
                if eff_title != cur_title:
                    ev_row = tx.conn.execute(
                        "SELECT id FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id = ? ORDER BY created_at DESC LIMIT 1",
                        (sid,),
                    ).fetchone()
                    if ev_row is not None:
                        tx.update_row("reviews", {"id": ev_row["id"]}, {"title": eff_title, "updated_at": ts})
                _insert_source_blocks(tx, sid, blocks, title=eff_title, kind="manuscript", index=False)
                _insert_source_figures(tx, sid, figures, table_paths, title=eff_title, kind="manuscript", image_paths=image_paths)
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
            _, pages, lines_cnt, extractor, hashes, blocks, figures, page_labels, _ = _write_manuscript_media(
                ws, sid, p, filename=eff_name, dest_dir=mdir, resource_kind=rk
            )
            table_paths = _write_figure_tables(mdir, figures)
            image_paths = _write_figure_images(mdir, mdir / "source.pdf", figures)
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
                _insert_source_blocks(tx, sid, blocks, title=clean_title, kind="manuscript", index=False)
                _insert_source_figures(tx, sid, figures, table_paths, title=clean_title, kind="manuscript", image_paths=image_paths)
        except BaseException:
            if created_mdir and mdir is not None:
                shutil.rmtree(mdir, ignore_errors=True)
            raise
    return get_source(ws, sid)

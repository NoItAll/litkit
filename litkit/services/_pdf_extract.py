"""Isolated PDF subprocess extraction, figure/table detection, and lazy /PageLabels backfill."""
from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

from .. import cleanup, grounding
from ..db import JSON_EACH_SQL, json_id_array
from .sources import normalize_pdf_page_labels
from .workspace import Workspace, dump_json, safe_child, slugify

MAX_PDF_BYTES = 200 * 1024 * 1024
MAX_PAGES = 2000
MAX_PIXELS = 50_000_000
TEXT_CAP = 20_000_000
INBOX_PAGE1_CAP = 8000
PDF_PAGE1_TIMEOUT_SEC = 30.0
PDF_FULL_TIMEOUT_SEC = 120.0
PDF_WORKER_MEM_BYTES = 1536 * 1024 * 1024
_PDF_SEM = threading.Semaphore(4)
_CAPTION_RE = re.compile(r"^(Figure|Fig\.|Table)\s+(\d+)[:.\s].+", re.I)


class PdfUnreadableError(ValueError):
    """Raised when a PDF is damaged, encrypted, empty, times out, or exceeds memory/size limits."""


def _ingest_attr(name: str, default: Any) -> Any:
    """Resolve live module attributes on `litkit.services.ingest` so test monkeypatches apply cleanly."""
    mod = sys.modules.get("litkit.services.ingest")
    return getattr(mod, name, default) if mod is not None else default


def _check_pdf_header(pdf_path: Path) -> None:
    max_bytes = int(_ingest_attr("MAX_PDF_BYTES", MAX_PDF_BYTES))
    if pdf_path.stat().st_size > max_bytes:
        raise ValueError(f"PDF exceeds {max_bytes} byte limit")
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
    import pypdfium2 as pdfium
    import pypdfium2.raw as pdfium_c
except MemoryError:
    fail("memory", "This PDF used too much memory to read")

try:
    doc = pdfium.PdfDocument(pdf_path)
except MemoryError:
    fail("memory", "This PDF used too much memory to read")
except Exception as exc:
    low = str(exc).lower()
    if getattr(exc, "err_code", None) == pdfium_c.FPDF_ERR_PASSWORD or "encrypted" in low or "password" in low:
        fail("encrypted", f"{pdf_name} is password-protected")
    try:
        from pypdf import PdfReader
        reader = PdfReader(pdf_path)
        if reader.is_encrypted:
            fail("encrypted", f"{pdf_name} is password-protected")
        if len(reader.pages) == 0:
            fail("empty", "the PDF has no readable pages; it may be an incomplete download")
    except MemoryError:
        fail("memory", "This PDF used too much memory to read")
    except Exception:
        pass
    fail("damaged", f"{pdf_name} is damaged and cannot be opened")

def _page_text(pg):
    tp = pg.get_textpage()
    try:
        raw = tp.get_text_range().replace("\\r\\n", "\\n").replace("\\r", "\\n")
        return raw.replace("\\ufffe\\n", "-\\n").replace("\\ufffe", "-\\n")
    finally:
        tp.close()

try:
    pages = len(doc)
    if pages == 0:
        fail("empty", "the PDF has no readable pages; it may be an incomplete download")
    if pages > max_pages:
        fail("limit", f"PDF has {pages} pages (max {max_pages})")
    pdf_meta = {
        str(k).lower(): v
        for k, v in (doc.get_metadata_dict() or {}).items()
        if isinstance(v, (str, int, float, bool)) or v is None
    }
    if mode == "page1":
        pg = doc[0]
        try:
            w, h = pg.get_size()
            if w * h > max_pixels:
                fail("limit", "PDF page 1 exceeds pixel cap")
            text = _page_text(pg)[:page1_cap]
        finally:
            pg.close()
        sys.stdout.write(json.dumps({"ok": True, "pages": pages, "page1": text, "pdf_meta": pdf_meta}, ensure_ascii=False))
    elif mode == "labels":
        page_labels = []
        for idx0 in range(pages):
            try:
                lbl = str(doc.get_page_label(idx0) or "").strip()[:32]
            except Exception:
                lbl = ""
            page_labels.append(lbl)
        sys.stdout.write(json.dumps({"ok": True, "pages": pages, "page_labels": page_labels}, ensure_ascii=False))
    else:
        strip_pages = mode == "full"
        raw_pages = []
        page_labels = []
        total_chars = 0
        for idx0 in range(pages):
            pg = doc[idx0]
            try:
                w, h = pg.get_size()
                if w * h > max_pixels:
                    fail("limit", f"PDF page {idx0 + 1} exceeds pixel cap")
                txt = _page_text(pg)
            finally:
                pg.close()
            if strip_pages:
                txt = txt.strip()
            total_chars += len(txt)
            if total_chars > text_cap:
                fail("limit", f"extracted PDF text exceeds {text_cap} character cap")
            raw_pages.append(txt)
            try:
                lbl = str(doc.get_page_label(idx0) or "").strip()[:32]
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
    if getattr(exc, "err_code", None) == pdfium_c.FPDF_ERR_PASSWORD or "closed or encrypted" in low or "password" in low:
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
    """Run pypdfium2 text extraction in a killable, memory-capped child process (prevents GIL freeze and OOM)."""
    p1_timeout = float(_ingest_attr("PDF_PAGE1_TIMEOUT_SEC", PDF_PAGE1_TIMEOUT_SEC))
    full_timeout = float(_ingest_attr("PDF_FULL_TIMEOUT_SEC", PDF_FULL_TIMEOUT_SEC))
    eff_timeout = float(timeout_sec if timeout_sec is not None else (p1_timeout if mode == "page1" else full_timeout))
    eff_mem = int(mem_bytes if mem_bytes is not None else _ingest_attr("PDF_WORKER_MEM_BYTES", PDF_WORKER_MEM_BYTES))
    payload = json.dumps(
        {
            "pdf_path": str(pdf_path),
            "pdf_name": pdf_path.name,
            "mode": mode,
            "mem_bytes": eff_mem,
            "max_pages": int(_ingest_attr("MAX_PAGES", MAX_PAGES)),
            "max_pixels": int(_ingest_attr("MAX_PIXELS", MAX_PIXELS)),
            "text_cap": int(_ingest_attr("TEXT_CAP", TEXT_CAP)),
            "page1_cap": int(_ingest_attr("INBOX_PAGE1_CAP", INBOX_PAGE1_CAP)),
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
    worker = _ingest_attr("_run_pdf_worker", _run_pdf_worker)
    res = worker(pdf_path, mode="full")
    pages = int(res["pages"])
    raw_pages = [str(p) for p in (res.get("raw_pages") or [])]
    pdf_meta = dict(res.get("pdf_meta") or {})
    page_labels = normalize_pdf_page_labels(res.get("page_labels"), pages)
    text_cap = int(_ingest_attr("TEXT_CAP", TEXT_CAP))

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
        if len(raw_md) > text_cap:
            raise ValueError(f"extracted PDF text exceeds {text_cap} character cap")
        return raw_md, pages, str(meta.get("name") or "docling"), _extract_docling_figures(cleaned_chunks), pdf_meta, page_labels

    cleaned = cleanup.pages(raw_pages)
    raw_md = "\n\n".join(
        f"<!-- page {idx} -->\n\n{txt.strip().replace('<!--', '&lt;!--')}"
        for idx, txt in enumerate(cleaned, 1)
    )
    if len(raw_md) > text_cap:
        raise ValueError(f"extracted PDF text exceeds {text_cap} character cap")
    return raw_md, pages, "pypdfium2", [], pdf_meta, page_labels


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
            worker = _ingest_attr("_run_pdf_worker", _run_pdf_worker)
            p1_timeout = float(_ingest_attr("PDF_PAGE1_TIMEOUT_SEC", PDF_PAGE1_TIMEOUT_SEC))
            res = worker(pdf_path, mode="labels", timeout_sec=p1_timeout)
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
        rows = ws.db.conn.execute(
            f"SELECT id FROM sources WHERE pages > 0 AND page_labels_json IS NULL AND id IN ({JSON_EACH_SQL})",
            (json_id_array(clean_ids),),
        ).fetchall()
    else:
        rows = ws.db.conn.execute(
            "SELECT id FROM sources WHERE pages > 0 AND page_labels_json IS NULL",
        ).fetchall()
    for r in rows:
        ensure_source_page_labels(ws, r["id"])

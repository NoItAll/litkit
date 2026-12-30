"""Optional Docling backend for PDF extraction: a PDF -> one markdown chunk per page.

LITKIT_EXTRACTOR=auto (default) | pypdfium2 | docling, read on every call. auto uses Docling when it is installed
and its models load offline, else pypdfium2, and records why in extractor metadata ({"name": "pypdfium2",
"fallback": reason}); docling refuses to fall back (Refused). Docling is never installed or downloaded by litkit:
HF_HUB_OFFLINE=1, TRANSFORMERS_OFFLINE=1, TORCH_COMPILE_DISABLE=1 and DOCLING_SECURITY_REFUSE_UNPINNED_REMOTE_CODE=1
are set before it is imported, remote services, external plugins and local VLMs are disabled, and only local PDF
files are accepted. Models come from DOCLING_ARTIFACTS_PATH, else ~/.cache/docling/models (or $DOCLING_CACHE_DIR/models)
when present. Built-in PDF text extraction is used on digital pages; Tesseract CLI runs only on scanned/bitmap
regions when `tesseract` is installed (never RapidOCR or EasyOCR). Captioned figures/tables and uncaptioned images
(>40 pt) are returned as regions; no image files are written.
A chunk is {"text": markdown, "regions": {norm(caption) | uid: {"bbox": [x0, y0, x1, y1] in PDF points from top
left, "table_md": Docling's table markdown or None[, "label": str]}}}.
Reads the PDF, writes nothing.
"""
import hashlib, os, re, shutil, sys, warnings
from pathlib import Path

from . import cleanup
from .anchor import PDFIUM_LOCK
from .grounding import norm

MODES = ("auto", "pypdfium2", "docling")
SKIP = {"page_header", "page_footer"}
TESS_LANGS = ("eng", "deu", "fra", "spa")
TESS_DIRS = ("/usr/share/tesseract-ocr/5/tessdata", "/usr/share/tesseract-ocr/4.00/tessdata",
             "/usr/share/tessdata", "/opt/homebrew/share/tessdata", "/usr/local/share/tessdata")
CAP_LABEL = re.compile(r"^[\s>*_#|]*((?:Extended\s+Data\s+)?(?:Figure|Fig|Table|Tab)\.?)"
                       r"[\s*_]*([A-Z]{0,2}\d+|[IVXL]+)\b[\s*_]*(?:[.:|–—]|-\s)", re.I)
MIN_UNCAP, MAX_UNCAP_PAGE, MAX_UNCAP_DOC, DOC_TIMEOUT = 40, 5, 40, 300.0
_CONVERTERS = {}  # (artifacts, ocr_langs) -> (DocumentConverter, extractor_meta)


class Refused(ValueError):
    """LITKIT_EXTRACTOR is not a known mode, or is docling and Docling cannot run."""


class Unavailable(Exception):
    """Docling is not installed, or its models do not load offline."""


def mode():
    m = (os.environ.get("LITKIT_EXTRACTOR") or "auto").strip().lower()
    if m not in MODES:
        raise Refused(f"LITKIT_EXTRACTOR={m!r}: use auto, pypdfium2 or docling")
    return m


def artifacts():
    """The folder with Docling's models: DOCLING_ARTIFACTS_PATH, else the download folder if it exists, else None
    (Docling then looks in the Hugging Face cache, offline)."""
    if p := os.environ.get("DOCLING_ARTIFACTS_PATH"):
        return Path(p).expanduser()
    d = Path(os.environ.get("DOCLING_CACHE_DIR") or "~/.cache/docling").expanduser() / "models"
    return d if d.is_dir() else None


def _offline_env():
    """Force offline, telemetry-free, compile-free, thread-bounded execution before importing Docling/PyTorch."""
    threads = (os.environ.get("OMP_NUM_THREADS") or "2").strip() or "2"
    os.environ.setdefault("OMP_NUM_THREADS", threads)
    os.environ.setdefault("OPENBLAS_NUM_THREADS", threads)
    os.environ.setdefault("MKL_NUM_THREADS", threads)
    os.environ.setdefault("OMP_WAIT_POLICY", "PASSIVE")
    os.environ.setdefault("GOMP_SPINCOUNT", "0")
    os.environ.update(
        HF_HUB_OFFLINE="1",
        TRANSFORMERS_OFFLINE="1",
        HF_HUB_DISABLE_TELEMETRY="1",
        HF_HUB_DISABLE_XET="1",
        USE_HUB_KERNELS="NO",
        TORCH_COMPILE_DISABLE="1",
        DOCLING_SECURITY_REFUSE_UNPINNED_REMOTE_CODE="1",
    )
    if hub := sys.modules.get("huggingface_hub.constants"):  # imported before: it read the variables already
        hub.HF_HUB_OFFLINE = True
        hub.HF_HUB_DISABLE_TELEMETRY = True
        hub.HF_HUB_DISABLE_XET = True
    try:
        import torch
        n_thr = max(1, min(int(threads), 4))
        torch.set_num_threads(n_thr)
    except Exception:  # noqa: BLE001
        pass


def _tesseract_langs():
    """Installed Tesseract language codes to offer Docling, or [] when tesseract is absent (use built-in PDF text)."""
    if not shutil.which("tesseract"):
        return []
    found = set()
    for raw in (os.environ.get("TESSDATA_PREFIX"), *TESS_DIRS):
        if raw and (d := Path(raw)).is_dir():
            found |= {f.stem for f in d.glob("*.traineddata") if f.stem not in ("osd", "equ") and re.fullmatch(r"[A-Za-z0-9_]+", f.stem)}
    if found:
        return [l for l in TESS_LANGS if l in found] or sorted(found)[:2]
    return ["eng"]


def _build_converter(art, ocr_langs):
    """Build a strictly offline, PDF-only DocumentConverter with optional Tesseract CLI OCR (no local VLM)."""
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions
    from docling.document_converter import DocumentConverter, PdfFormatOption

    kw = {
        "artifacts_path": art,
        "do_ocr": False,
        "do_table_structure": True,
        "do_picture_description": False,
        "enable_remote_services": False,
        "allow_external_plugins": False,
        "document_timeout": DOC_TIMEOUT,
    }
    if ocr_langs:
        try:
            from docling.datamodel.pipeline_options import TesseractCliOcrOptions
            kw["do_ocr"] = True
            kw["ocr_options"] = TesseractCliOcrOptions(lang=list(ocr_langs))
        except ImportError:
            ocr_langs = ()
    opts = PdfPipelineOptions(**kw)
    if getattr(opts, "enable_remote_services", False) or getattr(opts, "allow_external_plugins", False):
        raise Unavailable("refusing to run Docling with remote services or external plugins enabled")
    conv = DocumentConverter(allowed_formats=[InputFormat.PDF],
                             format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=opts)})
    with warnings.catch_warnings():
        # Upstream Docling 2.158.0 reads its own deprecated fields inside initialize_pipeline().
        warnings.filterwarnings("ignore", message=r".*force_full_page_ocr.*", category=DeprecationWarning, module=r"pydantic\.main")
        warnings.filterwarnings("ignore", message=r".*generate_page_images.*", category=DeprecationWarning, module=r"docling\.pipeline\.standard_pdf_pipeline")
        conv.initialize_pipeline(InputFormat.PDF)  # loads the models now
    meta = {"name": "docling", **({"ocr": "tesseract"} if kw["do_ocr"] else {})}
    return conv, meta


def _load():
    """(DocumentConverter, extractor_meta) with models loaded offline; Unavailable if Docling or a model is missing."""
    _offline_env()
    art = artifacts()
    ocr_langs = tuple(_tesseract_langs())
    key = (str(art), ocr_langs)
    if key not in _CONVERTERS:
        try:
            import docling.document_converter  # noqa: F401 - check availability before loading models
        except ImportError as e:
            raise Unavailable(f"Docling is not installed ({e})") from None
        try:
            _CONVERTERS[key] = _build_converter(art, ocr_langs)
        except Exception as e:  # noqa: BLE001 - Docling and its model libraries raise many types
            # If host tesseract failed to init (e.g. missing traineddata), keep built-in PDF text extraction.
            if ocr_langs and any(w in str(e).lower() for w in ("tesseract", "traineddata", "osd")):
                try:
                    _CONVERTERS[key] = _build_converter(art, ())
                    return _CONVERTERS[key]
                except Exception as e2:  # noqa: BLE001
                    e = e2
            raise Unavailable(f"Docling's models did not load offline ({type(e).__name__}: {e}); see the pinned model setup in README") from None
    return _CONVERTERS[key]


def _box(doc, prov):
    """[x0, y0, x1, y1] of a provenance box, top-left origin, or None."""
    if prov is None:
        return None
    bb = prov.bbox
    if str(getattr(bb.coord_origin, "value", bb.coord_origin)).upper() != "TOPLEFT":
        bb = bb.to_top_left_origin(doc.pages[prov.page_no].size.height)
    return [bb.l, bb.t, bb.r, bb.b]


def _label(item):
    return str(getattr(item.label, "value", item.label))


def _esc(text):
    """Neutralize literal HTML comments from PDF text so they cannot spoof <!-- page N --> or litkit markers."""
    return text.replace("<!--", "&lt;!--")


def _unwrap_inline(text):
    """Normalize internal single newlines inside a non-code item, preserving word-end hyphens (`-\\n`) for cleanup."""
    t = text.replace("\r\n", "\n").replace("\r", "\n")
    parts = re.split(r"(?<=\w)-[ \t]*\n[ \t]*(?=\w)", t)
    if len(parts) == 1:
        return re.sub(r"[ \t]*\n+[ \t]*", " ", t)
    return "-\n".join(re.sub(r"[ \t]*\n+[ \t]*", " ", p) for p in parts)


def _line(item):
    """The markdown of one text item: heading, list item, code or paragraph ("" if empty)."""
    raw = getattr(item, "text", None)
    if raw is None and (cells := getattr(getattr(item, "graph", None), "cells", None)):
        raw = " ".join(t.strip() for c in cells if isinstance(t := getattr(c, "text", None), str) and t.strip())
    if not isinstance(raw, str):
        return ""
    label = _label(item)
    text = _esc(raw.strip())
    if not text:
        return ""
    if label != "code":
        text = _unwrap_inline(text)
    if label == "title":
        return "# " + text
    if label == "section_header":
        return "#" * min(int(getattr(item, "level", 1) or 1) + 1, 6) + " " + text
    if label == "list_item":
        marker = str(getattr(item, "marker", "") or "")
        return (marker if getattr(item, "enumerated", False) and re.fullmatch(r"\d+[.)]", marker) else "-") + " " + text
    return f"```\n{text}\n```" if label == "code" else text


def _cap_id(m):
    g1 = m.group(1).lower()
    is_tab = "tab" in g1
    ed = "ed" if g1.startswith("ext") else ""
    return f"{'tab' if is_tab else 'fig'}-{ed}{m.group(2).lower()}"


def _display_label(kind, cm):
    if cm is not None:
        g1 = cm.group(1).lower()
        is_tab = "tab" in g1
        prefix = "Extended Data " if g1.startswith("ext") else ""
        noun = "Table" if is_tab else "Figure"
        return f"{prefix}{noun} {cm.group(2)}"
    return "Table" if kind == "table" else "Figure"


def chunks(doc, n):
    """Page chunks (module doc) of a DoclingDocument for a PDF of `n` pages."""
    floats = [it for it, _ in doc.iterate_items() if _label(it) in ("table", "picture")]
    caps = {c.cref for it in floats for c in getattr(it, "captions", [])}  # given with their table or picture
    ids = {id(it) for it in floats}
    out, page, uncap, page_uncap = [{"text": [], "regions": {}} for _ in range(n)], 1, 0, [0] * n
    for item, _level in doc.iterate_items():
        prov = item.prov[0] if getattr(item, "prov", None) else None
        page = min(max(prov.page_no if prov else page, 1), n)
        o = out[page - 1]
        if _label(item) in SKIP or getattr(item, "self_ref", None) in caps:
            continue
        if id(item) in ids:
            kind = _label(item)
            cap = _esc(" ".join(item.caption_text(doc).split()))
            box = _box(doc, prov)
            md = _esc(item.export_to_markdown(doc=doc)) if kind == "table" else None
            cm = CAP_LABEL.match(cap) if cap else None
            if kind == "table":
                disp = _display_label("table", cm)
                if cap and cm:
                    reg = {"bbox": box, "table_md": md}
                    o["regions"][norm(cap)] = reg
                    o["regions"].setdefault("id:" + _cap_id(cm), reg)
                parts = [p for p in (cap, md) if p]
                if parts:
                    o["text"].append(cleanup.wrap_float_block("table", disp, "\n\n".join(parts)))
            else:  # picture
                if cap and cm:
                    disp = _display_label("figure", cm)
                    o["text"].append(cleanup.wrap_float_block("figure", disp, cap))
                    reg = {"bbox": box, "table_md": None}
                    o["regions"][norm(cap)] = reg
                    o["regions"].setdefault("id:" + _cap_id(cm), reg)
                elif (box and box[2] - box[0] > MIN_UNCAP and box[3] - box[1] > MIN_UNCAP
                        and page_uncap[page - 1] < MAX_UNCAP_PAGE and uncap < MAX_UNCAP_DOC):
                    uncap += 1
                    page_uncap[page - 1] += 1
                    region = ",".join(f"{x:.2f}" for x in box)
                    uid = "fig-image" + hashlib.sha256(f"{page}:{region}".encode()).hexdigest()[:16]
                    img_label = f"Image {uncap}"
                    marker = f"<!-- litkit:{uid} -->"
                    body = f"{cap}\n{marker}" if cap else marker
                    o["text"].append(cleanup.wrap_float_block("image", img_label, body))
                    o["regions"][uid] = {"bbox": box, "table_md": None, "label": img_label}
                elif cap:
                    o["text"].append(cleanup.wrap_float_block("figure", "Figure", cap))
        elif line := _line(item):
            o["text"].append(line)
    return [{"text": "\n\n".join(o["text"]), "regions": o["regions"]} for o in out]


def pages(pdf, n):
    """(chunks, record) for a local PDF of `n` pages: Docling's page chunks and extractor record, or (None,
    {"name": "pypdfium2"[, "fallback": why]}) when pypdfium2 is to extract it. Refused if LITKIT_EXTRACTOR=docling
    and Docling cannot run, or the mode is unknown."""
    m = mode()
    if m == "pypdfium2":
        return None, {"name": "pypdfium2"}
    if isinstance(pdf, str) and re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", pdf):
        raise Refused("Docling accepts local PDF files only, not URLs")
    p = Path(pdf).resolve()
    if not p.is_file():
        raise Refused(f"no local PDF file: {pdf}")
    try:
        with PDFIUM_LOCK:
            conv, meta = _load()
            res = conv.convert(str(p))
        status = str(getattr(getattr(res, "status", None), "value", getattr(res, "status", ""))).lower()
        if status != "success" or (callable(ht := getattr(res, "has_timeout_errors", None)) and ht()):
            raise RuntimeError(f"Docling did not finish cleanly (status={status or 'unknown'})")
        return chunks(res.document, n), meta
    except Exception as e:  # noqa: BLE001 - not installed, models missing, or Docling failed on this PDF
        why = str(e) if isinstance(e, Unavailable) else f"Docling failed on this PDF ({type(e).__name__}: {e})"
        if m == "docling":
            raise Refused(f"LITKIT_EXTRACTOR=docling, but {why}") from None
        return None, {"name": "pypdfium2", "fallback": why}

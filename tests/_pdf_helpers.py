"""Pure-Python + pypdf/pypdfium2 test PDF builder and inspection helpers."""
from __future__ import annotations

import io
import struct
import textwrap
from pathlib import Path
from typing import Any

from pypdf import PdfReader, PdfWriter
from pypdf.constants import PageLabelStyle

_STYLE_MAP = {
    "D": PageLabelStyle.DECIMAL,
    "R": PageLabelStyle.UPPERCASE_ROMAN,
    "r": PageLabelStyle.LOWERCASE_ROMAN,
    "A": PageLabelStyle.UPPERCASE_LETTER,
    "a": PageLabelStyle.LOWERCASE_LETTER,
}


def _build_tounicode_cmap(non_ascii: dict[str, int]) -> bytes:
    lines = [
        "/CIDInit /ProcSet findresource begin",
        "12 dict begin",
        "begincmap",
        "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
        "/CMapName /LitkitTestUnicode def",
        "/CMapType 2 def",
        "1 begincodespacerange",
        "<00> <FF>",
        "endcodespacerange",
        "1 beginbfrange",
        "<20> <7E> <0020>",
        "endbfrange",
    ]
    if non_ascii:
        items = sorted(non_ascii.items(), key=lambda kv: kv[1])
        for start in range(0, len(items), 100):
            batch = items[start:start + 100]
            lines.append(f"{len(batch)} beginbfchar")
            for ch, code in batch:
                u16 = ch.encode("utf-16-be").hex().upper()
                lines.append(f"<{code:02X}> <{u16}>")
            lines.append("endbfchar")
    lines += [
        "endcmap",
        "CMapName currentdict /CMap defineresource pop",
        "end",
        "end",
    ]
    return ("\n".join(lines) + "\n").encode("ascii")


def _encode_pdf_hex_string(text: str, non_ascii: dict[str, int]) -> str:
    out = bytearray()
    for ch in text:
        o = ord(ch)
        if 0x20 <= o <= 0x7E:
            out.append(o)
        elif ch in ("\t", "\u00a0"):
            out.append(0x20)
        elif o >= 0x80:
            code = non_ascii.get(ch)
            if code is None:
                code = 0x80 + len(non_ascii)
                if code > 0xFE:
                    code = 0x3F  # '?'
                else:
                    non_ascii[ch] = code
            out.append(code)
    return "<" + out.hex().upper() + ">"


def _build_raw_pdf_bytes(
    page_specs: list[dict[str, Any]],
) -> bytes:
    """Build a valid PDF 1.4 byte stream supporting ASCII, arbitrary Unicode via ToUnicode CMap,
    Helvetica + Helvetica-Bold, custom page dimensions, rotation, and image-only pages."""
    non_ascii: dict[str, int] = {}
    rendered_pages: list[tuple[float, float, int, bytes, bool]] = []

    for spec in page_specs:
        w = float(spec.get("width", 612))
        h = float(spec.get("height", 792))
        rot = int(spec.get("rotate", 0)) % 360
        image_only = bool(spec.get("image_only", False))
        cmds: list[str] = []
        if image_only:
            cmds.append("q 200 0 0 200 72 520 cm /Im1 Do Q")
        else:
            for item in spec.get("items", []):
                x, y_top, txt, sz, bold = item
                y_pdf = h - float(y_top)
                font_ref = "/F2" if bold else "/F1"
                hex_str = _encode_pdf_hex_string(str(txt), non_ascii)
                cmds.append(f"BT {font_ref} {float(sz):.2f} Tf {float(x):.2f} {y_pdf:.2f} Td {hex_str} Tj ET")
        stream = "\n".join(cmds).encode("ascii")
        rendered_pages.append((w, h, rot, stream, image_only))

    objs: list[bytes] = []

    def add_obj(body: bytes) -> int:
        objs.append(body)
        return len(objs)

    catalog_id = add_obj(b"")
    pages_id = add_obj(b"")
    cmap_bytes = _build_tounicode_cmap(non_ascii)
    cmap_id = add_obj(
        b"<< /Length " + str(len(cmap_bytes)).encode("ascii") + b" >>\nstream\n" + cmap_bytes + b"\nendstream"
    )
    widths = " ".join(["550"] * 224)  # codes 32..255
    font_reg_id = add_obj(
        f"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 32 /LastChar 255 "
        f"/Widths [{widths}] /ToUnicode {cmap_id} 0 R >>".encode("ascii")
    )
    font_bold_id = add_obj(
        f"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /FirstChar 32 /LastChar 255 "
        f"/Widths [{widths}] /ToUnicode {cmap_id} 0 R >>".encode("ascii")
    )
    img_id: int | None = None
    if any(rp[4] for rp in rendered_pages):
        # 20x20 solid light-gray RGB image XObject
        pixels = bytes([200, 200, 200]) * (20 * 20)
        img_id = add_obj(
            f"<< /Type /XObject /Subtype /Image /Width 20 /Height 20 "
            f"/ColorSpace /DeviceRGB /BitsPerComponent 8 /Length {len(pixels)} >>\nstream\n".encode("ascii")
            + pixels
            + b"\nendstream"
        )

    page_ids: list[int] = []
    for w, h, rot, stream, image_only in rendered_pages:
        cid = add_obj(
            b"<< /Length " + str(len(stream)).encode("ascii") + b" >>\nstream\n" + stream + b"\nendstream"
        )
        rot_part = f" /Rotate {rot}" if rot else ""
        if image_only and img_id is not None:
            res = f"<< /XObject << /Im1 {img_id} 0 R >> >>"
        else:
            res = f"<< /Font << /F1 {font_reg_id} 0 R /F2 {font_bold_id} 0 R >> >>"
        pid = add_obj(
            f"<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 {w:g} {h:g}]{rot_part} "
            f"/Resources {res} /Contents {cid} 0 R >>".encode("ascii")
        )
        page_ids.append(pid)

    kids = " ".join(f"{pid} 0 R" for pid in page_ids)
    objs[pages_id - 1] = f"<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>".encode("ascii")
    objs[catalog_id - 1] = f"<< /Type /Catalog /Pages {pages_id} 0 R >>".encode("ascii")

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for i, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode("ascii") + body + b"\nendobj\n"
    xref_pos = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("ascii")
    for off in offsets[1:]:
        out += f"{off:010d} 00000 n \n".encode("ascii")
    out += f"trailer\n<< /Size {len(objs) + 1} /Root {catalog_id} 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii")
    return bytes(out)


def _text_to_items(
    text: str,
    *,
    margin_x: float = 72.0,
    margin_y: float = 72.0,
    fontsize: float = 11.0,
    line_height: float | None = None,
    wrap_chars: int | None = None,
) -> list[tuple[float, float, str, float, bool]]:
    lh = float(line_height) if line_height is not None else max(float(fontsize) * 1.35, 13.0)
    lines: list[str] = []
    for raw_ln in str(text).splitlines():
        if wrap_chars and len(raw_ln) > wrap_chars:
            lines.extend(textwrap.wrap(raw_ln, width=wrap_chars, break_long_words=False, break_on_hyphens=False) or [""])
        else:
            lines.append(raw_ln)
    items: list[tuple[float, float, str, float, bool]] = []
    y = float(margin_y)
    for ln in lines:
        if ln:
            items.append((float(margin_x), y, ln, float(fontsize), False))
        y += lh
    return items


def make_pdf_bytes(
    pages: str | list[str] | list[dict[str, Any]],
    *,
    width: float = 612.0,
    height: float = 792.0,
    fontsize: float = 11.0,
    rotate: int = 0,
    margin_x: float = 72.0,
    margin_y: float = 72.0,
    line_height: float | None = None,
    wrap_chars: int | None = None,
    page_labels: list[dict[str, Any]] | None = None,
    metadata: dict[str, str] | None = None,
    password: str | None = None,
    image_only: bool = False,
) -> bytes:
    """Generate a valid PDF as bytes for tests."""
    if image_only:
        specs: list[dict[str, Any]] = [{"width": width, "height": height, "rotate": rotate, "image_only": True}]
    elif isinstance(pages, str):
        specs = [{
            "width": width,
            "height": height,
            "rotate": rotate,
            "items": _text_to_items(
                pages, margin_x=margin_x, margin_y=margin_y, fontsize=fontsize,
                line_height=line_height, wrap_chars=wrap_chars,
            ),
        }]
    elif pages and isinstance(pages[0], dict):
        specs = []
        for raw_spec in pages:
            assert isinstance(raw_spec, dict)
            spec = dict(raw_spec)
            spec.setdefault("width", width)
            spec.setdefault("height", height)
            spec.setdefault("rotate", rotate)
            if "items" not in spec and "text" in spec:
                spec["items"] = _text_to_items(
                    str(spec["text"]),
                    margin_x=float(spec.get("margin_x", margin_x)),
                    margin_y=float(spec.get("margin_y", margin_y)),
                    fontsize=float(spec.get("fontsize", fontsize)),
                    line_height=spec.get("line_height", line_height),
                    wrap_chars=spec.get("wrap_chars", wrap_chars),
                )
            specs.append(spec)
    else:
        specs = [
            {
                "width": width,
                "height": height,
                "rotate": rotate,
                "items": _text_to_items(
                    str(txt), margin_x=margin_x, margin_y=margin_y, fontsize=fontsize,
                    line_height=line_height, wrap_chars=wrap_chars,
                ),
            }
            for txt in pages
        ]

    raw = _build_raw_pdf_bytes(specs)
    if not (page_labels or metadata or password):
        return raw

    reader = PdfReader(io.BytesIO(raw))
    writer = PdfWriter()
    writer.append(reader)
    if metadata:
        pdf_meta = {}
        for k, v in metadata.items():
            key = k if k.startswith("/") else "/" + k[:1].upper() + k[1:]
            pdf_meta[key] = str(v)
        writer.add_metadata(pdf_meta)
    if page_labels:
        total = len(writer.pages)
        ordered = sorted(page_labels, key=lambda r: int(r.get("startpage", 0)))
        for idx, rule in enumerate(ordered):
            start_pg = int(rule.get("startpage", 0))
            end_pg = (int(ordered[idx + 1].get("startpage", total)) - 1) if idx + 1 < len(ordered) else (total - 1)
            style_code = str(rule.get("style") or "")
            style = _STYLE_MAP.get(style_code)
            prefix = str(rule.get("prefix") or "") or None
            first_num = int(rule.get("firstpagenum", 1))
            writer.set_page_label(start_pg, end_pg, style=style, prefix=prefix, start=first_num)
    if password:
        writer.encrypt(password)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def make_pdf(path: Path | str, pages: str | list[str] | list[dict[str, Any]] = "", **kwargs: Any) -> Path:
    """Write a generated test PDF to `path` and return `Path(path)`."""
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(make_pdf_bytes(pages, **kwargs))
    return p


def png_dimensions(png_bytes: bytes) -> tuple[int, int]:
    """Validate PNG framing/IDAT stream and return `(width, height)` from its IHDR chunk."""
    import zlib

    if len(png_bytes) < 33 or png_bytes[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a valid PNG")
    pos = 8
    w = h = 0
    idat = bytearray()
    saw_iend = False
    while pos + 12 <= len(png_bytes):
        length = struct.unpack(">I", png_bytes[pos:pos + 4])[0]
        tag = png_bytes[pos + 4:pos + 8]
        end = pos + 8 + length
        if end + 4 > len(png_bytes):
            raise ValueError("truncated PNG chunk")
        data = png_bytes[pos + 8:end]
        crc = struct.unpack(">I", png_bytes[end:end + 4])[0]
        if (zlib.crc32(tag + data) & 0xFFFFFFFF) != crc:
            raise ValueError(f"corrupt PNG CRC in {tag!r}")
        if tag == b"IHDR":
            if length != 13:
                raise ValueError("invalid IHDR length")
            w, h = struct.unpack(">II", data[:8])
        elif tag == b"IDAT":
            idat.extend(data)
        elif tag == b"IEND":
            saw_iend = True
            pos = end + 4
            break
        pos = end + 4
    if not (saw_iend and w > 0 and h > 0 and idat):
        raise ValueError("incomplete or empty PNG image")
    zlib.decompress(bytes(idat))
    return int(w), int(h)


def read_pdf_annotations(source: bytes | Path | str) -> list[list[dict[str, Any]]]:
    """Read PDF annotations per page via pypdf, returning dicts with subtype/content/title/rect/color."""
    reader = PdfReader(io.BytesIO(source) if isinstance(source, (bytes, bytearray)) else str(source))
    out: list[list[dict[str, Any]]] = []
    for page in reader.pages:
        page_anns: list[dict[str, Any]] = []
        for ref in page.get("/Annots") or []:
            obj = ref.get_object()
            rect_raw = obj.get("/Rect")
            rect = tuple(float(v) for v in rect_raw) if rect_raw and len(rect_raw) == 4 else (0.0, 0.0, 0.0, 0.0)
            page_anns.append({
                "subtype": str(obj.get("/Subtype") or ""),
                "content": str(obj.get("/Contents") or ""),
                "title": str(obj.get("/T") or ""),
                "rect": rect,
                "color": [float(v) for v in (obj.get("/C") or [])],
            })
        out.append(page_anns)
    return out


def search_pdf_rects(source: bytes | Path | str, page_idx: int, query: str) -> list[tuple[float, float, float, float]]:
    """Return unrotated PDF user-space rects matching `query` on 0-based `page_idx` via pypdfium2."""
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(source if isinstance(source, (bytes, bytearray)) else str(source))
    try:
        pg = doc[page_idx]
        try:
            tp = pg.get_textpage()
            try:
                out: list[tuple[float, float, float, float]] = []
                searcher = tp.search(query, match_case=False)
                try:
                    while (hit := searcher.get_next()) is not None:
                        idx, cnt = hit
                        for j in range(tp.count_rects(idx, cnt)):
                            x0, y0, x1, y1 = tp.get_rect(j)
                            out.append((float(x0), float(y0), float(x1), float(y1)))
                finally:
                    searcher.close()
                return out
            finally:
                tp.close()
        finally:
            pg.close()
    finally:
        doc.close()


def rects_intersect(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> bool:
    """Return True if two non-empty (x0, y0, x1, y1) rectangles overlap."""
    if not (a[0] < a[2] and a[1] < a[3] and b[0] < b[2] and b[1] < b[3]):
        return False
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]

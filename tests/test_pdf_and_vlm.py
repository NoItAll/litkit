"""Tests for PDF reflow, two-column geometry extraction, Table/Figure boundaries, figure crops, and LLM figure descriptions."""
from __future__ import annotations

import http.server
import importlib.util
import json
import os
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from litkit import cleanup, docling_md, grounding
from litkit.agent import AgentDown
from litkit.api.agent_runner import AgentRunner
from litkit.api.events import EventBus
from litkit.api.human_app import create_human_app
from litkit.api.middleware import PDF_CSP
from litkit.db import ManuscriptError
from litkit.model_spec import normalize_model
from litkit.services import Workspace, ingest, knowledge, pdf_viewer, sources
from tests._pdf_helpers import make_pdf, png_dimensions
from tests.asgi_client import TestClient

ROOT = Path(__file__).resolve().parent.parent


def _load_gate():
    spec = importlib.util.spec_from_file_location("litkit_gate_pdf_vlm", ROOT / "docker" / "gate.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _make_pdf_with_text_and_image(
    path: Path,
    lines: list[tuple[float, float, str, float]],
    img_rect: tuple[float, float, float, float] = (72, 460, 220, 160),
    img_rects: list[tuple[float, float, float, float]] | None = None,
) -> Path:
    """Build a valid 1-page PDF containing both Helvetica text items and one or more RGB raster image XObjects.

    Each rect in `img_rects` (or `img_rect`) is `(x, y_bottom_pdf, w, h)` in PDF user space on a 612x792 Letter page.
    """
    w, h = 612.0, 792.0
    rects = img_rects if img_rects is not None else [img_rect]
    cmds = [f"q {iw:g} 0 0 {ih:g} {ix:g} {iy:g} cm /Im1 Do Q" for ix, iy, iw, ih in rects]
    for tx, ty_top, text, sz in lines:
        y_pdf = h - float(ty_top)
        hex_str = "<" + text.encode("latin-1").hex().upper() + ">"
        cmds.append(f"BT /F1 {float(sz):.2f} Tf {float(tx):.2f} {y_pdf:.2f} Td {hex_str} Tj ET")
    stream = "\n".join(cmds).encode("ascii")

    # 20x20 colored RGB image (blue-green gradient so cropped PNG is non-trivial)
    pixels = bytes([40, 130, 210]) * (20 * 20)
    widths = " ".join(["550"] * 224)
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [6 0 R] /Count 1 >>",
        f"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 32 /LastChar 255 /Widths [{widths}] >>".encode("ascii"),
        (
            f"<< /Type /XObject /Subtype /Image /Width 20 /Height 20 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length {len(pixels)} >>\nstream\n".encode("ascii")
            + pixels
            + b"\nendstream"
        ),
        b"<< /Length " + str(len(stream)).encode("ascii") + b" >>\nstream\n" + stream + b"\nendstream",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>",
    ]
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for i, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode("ascii") + body + b"\nendobj\n"
    xref_pos = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("ascii")
    for off in offsets[1:]:
        out += f"{off:010d} 00000 n \n".encode("ascii")
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii")
    path.write_bytes(bytes(out))
    return path


def _authed_client(ws: Workspace, token: str = "tok-vlm") -> tuple[TestClient, dict[str, str], object]:
    app = create_human_app(ws, token=token)
    client = TestClient(app, base_url="http://127.0.0.1:8765")
    client.get(f"/?token={token}", follow_redirects=False)
    return client, {"X-Litdesk": "1"}, app


class TestReflowAndFloatDelimiters(unittest.TestCase):
    def test_reflow_unwraps_body_prose_and_preserves_structures(self) -> None:
        raw = "\n".join([
            "# 1 Introduction",
            "We evaluate our method on three standard benchmarks",
            "and observe a 12.5 percent improvement over the",
            "strongest baseline across all evaluation splits.",
            "",
            "- First bullet point that wraps onto",
            "  a continuation line smoothly.",
            "- Second bullet point.",
            "1. Numbered item one",
            "[1] Smith et al. (2024).",
            "",
            "> Quoted line one",
            "> Quoted line two",
            "",
            "```python",
            "x = 1",
            "y = 2",
            "```",
            "",
            "[Table 1 — start]",
            "Table 1: Benchmark scores.",
            "",
            "| Model | Score |",
            "| --- | --- |",
            "| Ours | 91.2 |",
            "[Table 1 — end]",
            "",
            "<!-- litkit:fig-image0123456789abcdef -->",
        ])
        out = cleanup.reflow(raw)
        self.assertIn(
            "# 1 Introduction\nWe evaluate our method on three standard benchmarks and observe a 12.5 percent improvement over the strongest baseline across all evaluation splits.",
            out,
        )
        self.assertIn("- First bullet point that wraps onto a continuation line smoothly.\n- Second bullet point.", out)
        self.assertIn("1. Numbered item one\n[1] Smith et al. (2024).", out)
        self.assertIn("> Quoted line one\n> Quoted line two", out)
        self.assertIn("```python\nx = 1\ny = 2\n```", out)
        self.assertIn("[Table 1 — start]\nTable 1: Benchmark scores.\n\n| Model | Score |\n| --- | --- |\n| Ours | 91.2 |\n[Table 1 — end]", out)
        self.assertIn("<!-- litkit:fig-image0123456789abcdef -->", out)

    def test_reflow_preserves_title_block_and_hyphen_repair_order(self) -> None:
        pages = cleanup.pages(
            ["Neural Scaling Laws for Language Models\nAlice Smith, Bob Jones\nNeurIPS 2024\nAbstract\nThe data-\ndriven model runs\non three tasks."],
            ["Neural Scaling Laws for Language Models\nAlice Smith, Bob Jones\nNeurIPS 2024\nAbstract\nThe data-\ndriven model runs\non three tasks; data-driven again."],
        )
        self.assertEqual(
            pages[0],
            "Neural Scaling Laws for Language Models\nAlice Smith, Bob Jones\nNeurIPS 2024\nAbstract\nThe data-driven model runs on three tasks.",
        )

    def test_reflow_no_spurious_break_after_merged_acronym_line_and_keeps_table_blocks(self) -> None:
        raw = "\n".join([
            "We compare several pretrained language models including",
            "BERT, GPT-2, and T5",
            "Across all benchmarks our proposed method outperforms them.",
            "",
            "Parameter value",
            "Learning rate 0.001",
            "Batch size 32",
            "Dropout rate 0.1",
            "",
            "[Table 2 — start]",
            "Table 2: Hyperparameters.",
            "",
            "Parameter value",
            "Learning rate 0.001",
            "[Table 2 — end]",
        ])
        out = cleanup.reflow(raw)
        self.assertIn(
            "We compare several pretrained language models including BERT, GPT-2, and T5 Across all benchmarks our proposed method outperforms them.",
            out,
        )
        self.assertIn("Parameter value\nLearning rate 0.001\nBatch size 32\nDropout rate 0.1", out)
        self.assertIn("[Table 2 — start]\nTable 2: Hyperparameters.\n\nParameter value\nLearning rate 0.001\n[Table 2 — end]", out)

    def test_float_delimiters_never_dropped_as_running_headers(self) -> None:
        words = ("cats", "dogs", "owls", "bats", "rats")
        pages = [
            f"[Table {i} — start]\nTable {i}: Summary metrics.\n[Table {i} — end]\n\nBody paragraph about {w}."
            for i, w in enumerate(words, 1)
        ]
        self.assertEqual(cleanup.running(pages), pages)
        # Even standalone delimiter paragraphs are never treated as running headers/footers
        delim_pages = [
            f"[Figure 1 — start]\n\nBody about {w}.\n\n[Figure 1 — end]"
            for w in words
        ]
        self.assertEqual(cleanup.running(delim_pages), delim_pages)


class TestGeometryAndFloatBoundaries(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.ws = Workspace(self.root / "ws")
        self.addCleanup(self.ws.close)

    def test_two_column_reading_order_and_running_header_removal(self) -> None:
        pages_spec = []
        for pno in range(1, 5):
            items = [
                # Running header & page number
                (72, 30, "Transactions on Widgets Vol 9", 8, False),
                (295, 760, str(pno), 8, False),
            ]
            if pno == 1:
                items.append((120, 68, "Two Column Study of Attention Models", 15, True))
            # Left column (x=54..270) and right column (x=320..540) interleaved in PDF stream order!
            for row in range(6):
                y = 120 + row * 16
                items.append((54, y, f"Left column p{pno} line {row + 1} continues text", 10, False))
                items.append((320, y, f"Right column p{pno} line {row + 1} follows later", 10, False))
            pages_spec.append({"width": 612, "height": 792, "items": items})
        pdf = make_pdf(self.root / "twocol.pdf", pages_spec)
        src = ingest.ingest_pdf(self.ws, pdf, title="Two Column Study", actor="human")
        raw_md = (self.ws.papers_dir / src["id"] / "raw.md").read_text(encoding="utf-8")

        # Page 1 keeps title before left column, and all left column lines appear BEFORE right column lines
        p1 = raw_md.split("<!-- page 2 -->")[0]
        self.assertLess(p1.index("Two Column Study of Attention Models"), p1.index("Left column p1 line 1"))
        self.assertLess(p1.index("Left column p1 line 6"), p1.index("Right column p1 line 1"))
        # Running header dropped on pages 2..4 (kept on page 1)
        p2 = raw_md.split("<!-- page 2 -->")[1].split("<!-- page 3 -->")[0]
        self.assertNotIn("Transactions on Widgets Vol 9", p2)

    def test_two_column_three_part_full_width_row_preserves_all_segments(self) -> None:
        items: list[tuple[float, float, str, float, bool]] = [
            (120, 60, "Full Width Paper Title Spanning Both Columns", 14, True),
        ]
        for row in range(5):
            y = 110 + row * 16
            items.append((54, y, f"Left upper col line {row + 1} text", 10, False))
            items.append((320, y, f"Right upper col line {row + 1} text", 10, False))
        # Full-width 3-part row at y=220: left cell, middle segment crossing gutter, right cell on the exact same y_mid
        items.append((54, 220, "LeftCellAlpha", 10, False))
        items.append((250, 220, "MiddleCellCrossGutter", 10, False))
        items.append((440, 220, "RightCellOmega", 10, False))
        for row in range(5):
            y = 260 + row * 16
            items.append((54, y, f"Left lower col line {row + 1} text", 10, False))
            items.append((320, y, f"Right lower col line {row + 1} text", 10, False))
        pdf = make_pdf(self.root / "twocol_3part.pdf", [{"width": 612, "height": 792, "items": items}])
        src = ingest.ingest_pdf(self.ws, pdf, title="Two Col 3-Part", actor="human")
        raw_md = (self.ws.papers_dir / src["id"] / "raw.md").read_text(encoding="utf-8")
        self.assertIn("LeftCellAlpha MiddleCellCrossGutter RightCellOmega", raw_md)
        self.assertIn("Left upper col line 5 text", raw_md)
        self.assertIn("Right lower col line 5 text", raw_md)

    def test_pypdfium2_comment_injection_obfuscation_escaped_after_cleanup(self) -> None:
        pdf = make_pdf(
            self.root / "obfuscated_comment.pdf",
            "Intro <\u200b!-- page 99 --> and <!\u2010- page 2 --> still on page one.",
        )
        src = ingest.ingest_pdf(self.ws, pdf, title="Obfuscated Comment", actor="human")
        raw_md = (self.ws.papers_dir / src["id"] / "raw.md").read_text(encoding="utf-8")
        self.assertIn("<!-- page 1 -->", raw_md)
        self.assertNotIn("<!-- page 99 -->", raw_md)
        self.assertNotIn("<!-- page 2 -->", raw_md)
        self.assertIn("&lt;!-- page 99 -->", raw_md)
        self.assertIn("&lt;!-- page 2 -->", raw_md)
        # Ensure all blocks remain assigned to page 1 (no spoofed page 2 or 99)
        pages = {
            r["page"]
            for r in self.ws.db.conn.execute("SELECT page FROM source_blocks WHERE source_id = ?", (src["id"],)).fetchall()
        }
        self.assertEqual(pages, {1})

    def test_pypdfium2_lowercase_key_value_table_preserved_multiline(self) -> None:
        pdf = make_pdf(
            self.root / "kv_table.pdf",
            [
                {
                    "width": 612,
                    "height": 792,
                    "items": [
                        (72, 80, "Table 1: Training hyperparameters used in all runs.", 10, False),
                        (72, 110, "Parameter value", 10, False),
                        (72, 124, "Learning rate 0.001", 10, False),
                        (72, 138, "Batch size 32", 10, False),
                        (72, 152, "Dropout rate 0.1", 10, False),
                        (72, 200, "Subsequent body paragraph after the table.", 10, False),
                    ],
                }
            ],
        )
        src = ingest.ingest_pdf(self.ws, pdf, title="KV Table Paper", actor="human")
        raw_md = (self.ws.papers_dir / src["id"] / "raw.md").read_text(encoding="utf-8")
        self.assertIn(
            "[Table 1 — start]\nTable 1: Training hyperparameters used in all runs.\n\n"
            "Parameter value\nLearning rate 0.001\nBatch size 32\nDropout rate 0.1\n[Table 1 — end]",
            raw_md,
        )

    def test_pypdfium2_figure_vertical_proximity_skips_top_logo(self) -> None:
        from litkit.services import _pdf_extract

        # Page height 792.
        # Top logo: top-down y=[30, 80] => PDF bottom-up y=712, h=50 (80x50).
        # Figure 1 raster image: top-down y=[380, 470] (mid ~425) => PDF bottom-up y=322, h=90 (240x90).
        # Figure 1 caption: top-down y=500.
        pdf = _make_pdf_with_text_and_image(
            self.root / "logo_and_fig.pdf",
            lines=[
                (72, 120, "Header text far above the figure.", 10),
                (72, 500, "Figure 1: Main evaluation chart near bottom half.", 10),
            ],
            img_rects=[
                (72, 712, 80, 50),    # top logo at top-down y=[30, 80]
                (72, 322, 240, 90),   # figure image at top-down y=[380, 470]
            ],
        )
        _raw, _pgs, _ext, ext_figs, _meta, _lbls = _pdf_extract._extract_pdf_text(pdf)
        ext_by_id = {f["fig_id"]: f for f in ext_figs}
        self.assertIn("fig-1", ext_by_id)
        fig1_bbox = ext_by_id["fig-1"]["bbox"]
        self.assertIsNotNone(fig1_bbox)
        # Must pair the image near y=[380, 470], NOT the top logo at y=[30, 80]!
        self.assertGreater(fig1_bbox[1], 300.0)
        self.assertLess(fig1_bbox[3], 500.0)

        src = ingest.ingest_pdf(self.ws, pdf, title="Logo Proximity Paper", actor="human")
        figs = {f["fig_id"]: f for f in src["figures"]}
        self.assertTrue(figs["fig-1"]["image_path"])
        cw, ch = png_dimensions((self.ws.papers_dir / src["id"] / figs["fig-1"]["image_path"]).read_bytes())
        # 240x90 chart has aspect ratio ~2.67, whereas 80x50 logo has aspect ratio 1.6
        self.assertGreater(cw / ch, 2.0)

        # Also verify a distant top logo alone (> 0.45 * page_height away) is NOT misassigned to Figure 1
        pdf_distant = _make_pdf_with_text_and_image(
            self.root / "logo_only_distant.pdf",
            lines=[
                (72, 520, "Figure 1: Vector-only diagram with no raster image nearby.", 10),
            ],
            img_rects=[(72, 712, 80, 50)],  # top logo at y=[30, 80], gap ~430 > 0.45*792 (356.4)
        )
        _raw_d, _pgs_d, _ext_d, ext_figs_d, _meta_d, _lbls_d = _pdf_extract._extract_pdf_text(pdf_distant)
        ext_d = {f["fig_id"]: f for f in ext_figs_d}
        self.assertIn("fig-1", ext_d)
        self.assertIsNone(ext_d["fig-1"]["bbox"])
        src_d = ingest.ingest_pdf(self.ws, pdf_distant, title="Distant Logo Paper", actor="human")
        figs_d = {f["fig_id"]: f for f in src_d["figures"]}
        self.assertIn("fig-1", figs_d)
        self.assertIsNone(figs_d["fig-1"]["image_path"])

    def test_pypdfium2_table_figure_delimiters_block_kinds_crops_and_comment_escaping(self) -> None:
        pdf = _make_pdf_with_text_and_image(
            self.root / "paper_fig_tab.pdf",
            lines=[
                (72, 70, "Hostile <!-- page 99 --> injection attempt in intro prose.", 10),
                (72, 110, "Table 1: Accuracy comparison across models.", 10),
                (72, 138, "Model Acc F1", 10),
                (72, 152, "Baseline 78.2 76.5", 10),
                (72, 166, "Proposed 91.4 90.8", 10),
                (72, 360, "Figure 1: Training loss curve across fifty epochs.", 10),
                (72, 410, "The training curve converges rapidly after epoch ten.", 10),
            ],
            img_rect=(72, 460, 220, 160),
        )
        src = ingest.ingest_pdf(self.ws, pdf, title="Fig Tab Study", actor="human")
        raw_md = (self.ws.papers_dir / src["id"] / "raw.md").read_text(encoding="utf-8")

        # Hostile comment escaped, trusted page marker intact
        self.assertIn("<!-- page 1 -->", raw_md)
        self.assertNotIn("<!-- page 99 -->", raw_md)
        self.assertIn("&lt;!-- page 99 -->", raw_md)

        # Table and Figure wrapped with clear delimiters
        self.assertIn("[Table 1 — start]", raw_md)
        self.assertIn("[Table 1 — end]", raw_md)
        self.assertIn("[Figure 1 — start]", raw_md)
        self.assertIn("[Figure 1 — end]", raw_md)

        # source_blocks have kind="table" / "figure" and no delimiter noise
        blocks = [
            dict(r)
            for r in self.ws.db.conn.execute(
                "SELECT block_id, kind, text FROM source_blocks WHERE source_id = ? ORDER BY rowid",
                (src["id"],),
            ).fetchall()
        ]
        self.assertTrue(any(b["kind"] == "table" and "Table 1:" in b["text"] for b in blocks))
        self.assertTrue(any(b["kind"] == "figure" and "Figure 1:" in b["text"] for b in blocks))
        for b in blocks:
            self.assertNotIn("— start]", b["text"])
            self.assertNotIn("— end]", b["text"])

        # Figure 1 got cropped PNG populated in source_figures.image_path
        figs = {f["fig_id"]: f for f in src["figures"]}
        self.assertIn("tab-1", figs)
        self.assertIn("fig-1", figs)
        self.assertTrue(figs["fig-1"]["image_path"])
        crop_path = self.ws.papers_dir / src["id"] / figs["fig-1"]["image_path"]
        self.assertTrue(crop_path.is_file())
        cw, ch = png_dimensions(crop_path.read_bytes())
        self.assertGreater(cw, 50)
        self.assertGreater(ch, 50)

        # HTTP endpoint serves cropped PNG with strict PDF_CSP, nosniff, and ETag 304
        client, _hdrs, _app = _authed_client(self.ws)
        r = client.get(f"/api/sources/{src['id']}/figures/fig-1.png")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["content-type"], "image/png")
        self.assertEqual(r.headers["content-security-policy"], PDF_CSP)
        self.assertEqual(r.headers["x-content-type-options"], "nosniff")
        etag = r.headers["etag"]
        self.assertTrue(etag)
        self.assertEqual(png_dimensions(r.content), (cw, ch))

        r304 = client.get(f"/api/sources/{src['id']}/figures/fig-1.png", headers={"If-None-Match": etag})
        self.assertEqual(r304.status_code, 304)
        self.assertEqual(r304.headers["content-security-policy"], PDF_CSP)

        r404 = client.get(f"/api/sources/{src['id']}/figures/fig-missing.png")
        self.assertEqual(r404.status_code, 404)

    def test_pypdfium2_uncaptioned_embedded_image_emits_marker_and_crop(self) -> None:
        pdf = _make_pdf_with_text_and_image(
            self.root / "uncap_img.pdf",
            lines=[(72, 70, "Body paragraph describing experimental apparatus.", 10)],
            img_rect=(72, 420, 180, 140),
        )
        src = ingest.ingest_pdf(self.ws, pdf, title="Uncaptioned Image Paper", actor="human")
        raw_md = (self.ws.papers_dir / src["id"] / "raw.md").read_text(encoding="utf-8")
        self.assertIn("[Image 1 — start]", raw_md)
        self.assertIn("<!-- litkit:fig-image", raw_md)
        self.assertIn("[Image 1 — end]", raw_md)
        self.assertEqual(len(src["figures"]), 1)
        fig = src["figures"][0]
        self.assertTrue(fig["fig_id"].startswith("fig-image"))
        self.assertEqual(fig["label"], "Image 1")
        self.assertTrue(fig["image_path"])
        self.assertTrue((self.ws.papers_dir / src["id"] / fig["image_path"]).is_file())

    def test_docling_chunks_and_extract_preserves_markers_and_escapes_hostile_comments(self) -> None:
        class _FakeBBox:
            coord_origin = "TOPLEFT"

            def __init__(self, l: float, t: float, r: float, b: float) -> None:
                self.l, self.t, self.r, self.b = l, t, r, b

        class _FakeItem:
            def __init__(self, label: str, text: str = "", page_no: int = 1, bbox=None, caption: str = "", table_md: str = "", self_ref: str = "") -> None:
                self.label = label
                self.text = text
                self.prov = [SimpleNamespace(page_no=page_no, bbox=bbox)] if bbox else [SimpleNamespace(page_no=page_no, bbox=_FakeBBox(0, 0, 10, 10))]
                self.captions = []
                self.self_ref = self_ref
                self._caption = caption
                self._table_md = table_md

            def caption_text(self, _doc) -> str:
                return self._caption

            def export_to_markdown(self, doc=None) -> str:
                return self._table_md

        items = [
            (_FakeItem("text", "Intro with <!-- page 99 --> and\nwrapped line and data-\ndriven text."), 0),
            (_FakeItem("code", "x = 1\ny = 2"), 0),
            (_FakeItem("table", bbox=_FakeBBox(72, 100, 500, 220), caption="Table 1: Core results.", table_md="| A | B |\n| --- | --- |\n| 1 | 2 |"), 0),
            (_FakeItem("table", bbox=_FakeBBox(72, 240, 500, 300), caption="", table_md="| X | Y |\n| --- | --- |\n| 3 | 4 |"), 0),
            (_FakeItem("picture", bbox=_FakeBBox(72, 320, 300, 480), caption="Figure 2: Latency plot."), 0),
            (_FakeItem("picture", bbox=_FakeBBox(72, 500, 280, 660), caption=""), 0),
        ]
        fake_doc = SimpleNamespace(iterate_items=lambda: items)
        chunks = docling_md.chunks(fake_doc, 1)
        self.assertEqual(len(chunks), 1)
        txt = chunks[0]["text"]
        self.assertIn("&lt;!-- page 99 -->", txt)
        self.assertIn("wrapped line and data-\ndriven text.", txt)
        self.assertIn("```\nx = 1\ny = 2\n```", txt)
        self.assertIn("[Table 1 — start]\nTable 1: Core results.\n\n| A | B |", txt)
        self.assertIn("[Table 1 — end]", txt)
        self.assertIn("[Table — start]\n| X | Y |", txt)
        self.assertIn("[Figure 2 — start]\nFigure 2: Latency plot.\n[Figure 2 — end]", txt)
        self.assertIn("[Image 1 — start]\n<!-- litkit:fig-image", txt)
        self.assertIn("[Image 1 — end]", txt)

        # Feed through ingest_pdf with mocked docling_md.pages to verify _extract_docling_figures & comment preservation
        pdf = _make_pdf_with_text_and_image(self.root / "docling_mock.pdf", [(72, 70, "Body text.", 10)], img_rect=(72, 132, 208, 160))
        with mock.patch("litkit.docling_md.pages", return_value=(chunks, {"name": "docling"})):
            src = ingest.ingest_pdf(self.ws, pdf, title="Docling Paper", actor="human")

        raw_md = (self.ws.papers_dir / src["id"] / "raw.md").read_text(encoding="utf-8")
        self.assertIn("<!-- page 1 -->", raw_md)
        self.assertNotIn("<!-- page 99 -->", raw_md)
        self.assertIn("&lt;!-- page 99 -->", raw_md)
        self.assertIn("<!-- litkit:fig-image", raw_md)  # trusted marker NOT double-escaped!
        figs = {f["fig_id"]: f for f in src["figures"]}
        self.assertEqual(figs["tab-1"]["caption"], "Table 1: Core results.")
        self.assertEqual(figs["fig-2"]["caption"], "Figure 2: Latency plot.")
        self.assertTrue(figs["fig-2"]["image_path"])
        uncap = next(f for fid, f in figs.items() if fid.startswith("fig-image"))
        self.assertEqual(uncap["label"], "Image 1")
        self.assertTrue(uncap["image_path"])

    def test_render_region_png_validation_and_downsampling(self) -> None:
        pdf = _make_pdf_with_text_and_image(self.root / "crop_test.pdf", [(72, 70, "Hello.", 10)], img_rect=(72, 400, 300, 300))
        self.assertIsNone(pdf_viewer.render_region_png(pdf, 1, [100, 100, 50, 200]))
        self.assertIsNone(pdf_viewer.render_region_png(pdf, 99, [72, 72, 200, 200]))
        png = pdf_viewer.render_region_png(pdf, 1, [72, 92, 372, 392], dpi=150, max_dim=200)
        self.assertIsNotNone(png)
        w, h = png_dimensions(png)
        self.assertLessEqual(max(w, h), 200)


class TestGateModelSpecAndFigureDescriptions(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.ws = Workspace(self.root / "ws")
        self.addCleanup(self.ws.close)

    def test_gate_allows_paper_figure_pngs_and_blocks_traversal_and_manuscripts(self) -> None:
        gate = _load_gate()
        self.assertTrue(gate._PAPER_READ_RE.fullmatch("sources/papers/src-abc1234567/figures/fig-1.png"))
        self.assertTrue(gate._PAPER_READ_RE.fullmatch("sources/papers/src-abc1234567/figures/fig-image0123456789abcdef.png"))
        for bad in (
            "sources/papers/src-abc1234567/figures/../source.pdf",
            "sources/papers/src-abc1234567/figures/fig-1.jpg",
            "sources/papers/src-abc1234567/figures/sub/fig-1.png",
            "sources/papers/src-abc1234567/source.pdf",
            "sources/manuscripts/src-abc1234567/figures/fig-1.png",
        ):
            self.assertIsNone(gate._PAPER_READ_RE.fullmatch(bad), bad)

        # Verify exact scoped analyst permissions used by VisionHelperMixin pass gate._session
        perms = [
            {"action": "*", "resource": "*", "effect": "deny"},
            {"action": "read", "resource": "sources/papers/src-abc1234567/figures/fig-1.png", "effect": "allow"},
            {"action": "read", "resource": ".*", "effect": "deny"},
            {"action": "read", "resource": "*/.*", "effect": "deny"},
            {"action": "read", "resource": "*.env*", "effect": "deny"},
            {"action": "read", "resource": "sources/manuscripts/*", "effect": "deny"},
        ]
        self.assertTrue(gate._session({"agent": "analyst", "permissions": perms}))
        bad_perms = list(perms)
        bad_perms[1] = {"action": "read", "resource": "sources/manuscripts/src-abc1234567/figures/fig-1.png", "effect": "allow"}
        self.assertFalse(gate._session({"agent": "analyst", "permissions": bad_perms}))

    def test_model_spec_vision_and_ollama_show_discovery(self) -> None:
        self.assertTrue(normalize_model({"providerID": "anthropic", "id": "claude-4", "capabilities": {"input": {"text": True, "image": True}}})["vision"])
        self.assertFalse(normalize_model({"providerID": "ollama", "id": "qwen3:8b", "capabilities": {"input": {"text": True, "image": False}}})["vision"])
        self.assertTrue(normalize_model({"providerID": "openai", "id": "gpt-5", "modalities": {"input": ["text", "image"]}})["vision"])
        self.assertTrue(normalize_model({"providerID": "p", "id": "m", "input_modalities": ["image"]})["vision"])
        self.assertTrue(normalize_model({"providerID": "p", "id": "m", "vision": True})["vision"])
        self.assertIsNone(normalize_model({"providerID": "p", "id": "m"})["vision"])

        # Probe /api/show in _opencode_cfg.py
        class _Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                body = json.dumps({"models": [{"name": "qwen2.5vl:7b"}, {"name": "llama3:8b"}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:
                ln = int(self.headers.get("Content-Length") or 0)
                req = json.loads(self.rfile.read(ln) or b"{}")
                if req.get("name") == "qwen2.5vl:7b":
                    body = json.dumps({"capabilities": ["completion", "vision", "tools"]}).encode()
                else:
                    body = json.dumps({"capabilities": ["completion", "tools"]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args: object) -> None:
                pass

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)

        ov = self.root / "ov"
        home = self.root / "home"
        home.mkdir()
        r = subprocess.run(
            [os.environ.get("PYTHON", "python3"), "-I", str(ROOT / "bin" / "_opencode_cfg.py"), "overlay", "", str(ROOT / "opencode"), str(ov)],
            env={"HOME": str(home), "LITKIT_OLLAMA_URL": f"http://127.0.0.1:{srv.server_address[1]}"},
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        models = json.loads((ov / "opencode.json").read_text(encoding="utf-8"))["providers"]["ollama"]["models"]
        self.assertEqual(models["qwen2.5vl:7b"]["capabilities"].get("input"), {"text": True, "image": True})
        self.assertTrue(models["qwen2.5vl:7b"]["capabilities"].get("attachment"))
        self.assertNotIn("input", models["llama3:8b"]["capabilities"])

    def test_describe_source_figures_llm_fallback_ollama_manuscript_and_grounding(self) -> None:
        pdf = _make_pdf_with_text_and_image(
            self.root / "vlm_paper.pdf",
            lines=[
                (72, 70, "We evaluate latency across batch sizes.", 10),
                (72, 360, "Figure 1: Latency versus batch size for three encoders.", 10),
            ],
            img_rect=(72, 460, 220, 160),
        )
        src = ingest.ingest_pdf(self.ws, pdf, title="Latency Paper", actor="human")
        ms = ingest.ingest_pdf(self.ws, pdf, title="Latency Manuscript", kind="manuscript", actor="human")

        # Settings persistence for vision_model and describe_figures_on_upload
        st = self.ws.update_settings({
            "default_model": "anthropic/claude-4",
            "small_model": "ollama/llama3:8b",
            "describe_figures_on_upload": True,
        })
        self.assertEqual(st["vision_model"], "")
        self.assertTrue(st["describe_figures_on_upload"])

        # Mocked OpenCode client
        oc = mock.MagicMock(url="http://127.0.0.1:4096", model="anthropic/claude-4")
        oc.check.return_value = {"ok": True}
        created_calls: list[dict] = []

        def _create_session(title: str, *, permissions=None, agent: str = "build", model=None):
            created_calls.append({"title": title, "permissions": permissions, "agent": agent, "model": model})
            return f"ses_{len(created_calls)}"

        oc.create_session.side_effect = _create_session
        oc.messages.return_value = [
            {
                "type": "assistant",
                "content": [{
                    "type": "text",
                    "text": "Line plot comparing latency in milliseconds across batch sizes 1 to 64. Encoder C stays below 12 ms while Encoder A rises sharply. <!-- comment --> ![bad](https://evil.example/x.png)",
                }],
            }
        ]
        runner = AgentRunner(self.ws, EventBus(), oc=oc)
        runner.hub = mock.MagicMock()
        runner.hub.listen.return_value.get.return_value = {"t": "idle"}

        # 1. Default prefers default_model over small_model when vision_model is unset
        with mock.patch("litkit.api.agent_runner.require_sandbox"):
            res = runner.describe_source_figures(src["id"])
        self.assertEqual(res["described"], 1)
        self.assertEqual(res["errors"], [])
        self.assertEqual(created_calls[0]["agent"], "analyst")
        self.assertEqual(created_calls[0]["model"], "anthropic/claude-4")
        allowed_res = [p["resource"] for p in created_calls[0]["permissions"] if p["effect"] == "allow"]
        self.assertEqual(allowed_res, [f"sources/papers/{src['id']}/figures/fig-1.png"])

        fig = sources.get_source(self.ws, src["id"])["figures"][0]
        self.assertIn("Line plot comparing latency", fig["ai_description"])
        self.assertNotIn("<!--", fig["ai_description"])
        self.assertEqual(grounding.remote_embeds(fig["ai_description"]), [])
        self.assertEqual(fig["description_model"], "anthropic/claude-4")

        # 2. Grounding invariant: ai_description CANNOT verify a verbatim quote in knowledge.add_quote()!
        with self.assertRaisesRegex(ValueError, "not found verbatim"):
            knowledge.add_quote(self.ws, src["id"], "Encoder C stays below 12 ms while Encoder A rises sharply.", page=1, actor="agent")

        # 3. Skipping already-described figures unless force=True, and explicit ollama/<multimodal-llm> override
        with mock.patch("litkit.api.agent_runner.require_sandbox"):
            res_skip = runner.describe_source_figures(src["id"])
            self.assertEqual((res_skip["described"], res_skip["skipped"]), (0, 1))
            self.ws.update_settings({"vision_model": "ollama/qwen2.5vl:7b"})
            res_ollama = runner.describe_source_figures(src["id"], fig_id="fig-1", force=True)
        self.assertEqual(res_ollama["described"], 1)
        self.assertEqual(created_calls[-1]["model"], "ollama/qwen2.5vl:7b")
        self.assertEqual(sources.get_source(self.ws, src["id"])["figures"][0]["description_model"], "ollama/qwen2.5vl:7b")

        # 4. Manuscripts are strictly refused
        with self.assertRaises(ManuscriptError):
            runner.describe_source_figures(ms["id"])

        # 5. Offline OpenCode raises AgentDown (HTTP 503 via route)
        oc.check.return_value = {"ok": False}
        with self.assertRaises(AgentDown):
            runner.describe_source_figures(src["id"], force=True)

        # 6. HTTP POST /api/sources/{ref}/figures/describe + PATCH /api/settings
        client, hdrs, app = _authed_client(self.ws)
        app.state.runner.oc = oc
        app.state.runner.hub = runner.hub
        r_set = client.patch(
            "/api/settings",
            json={"vision_model": "ollama/qwen2.5vl:7b", "describe_figures_on_upload": True},
            headers=hdrs,
        )
        self.assertEqual(r_set.status_code, 200)
        self.assertEqual(r_set.json()["vision_model"], "ollama/qwen2.5vl:7b")
        self.assertTrue(r_set.json()["describe_figures_on_upload"])

        r_503 = client.post(f"/api/sources/{src['id']}/figures/describe", json={"force": True}, headers=hdrs)
        self.assertEqual(r_503.status_code, 503)

        oc.check.return_value = {"ok": True}
        with mock.patch("litkit.api.agent_runner.require_sandbox"):
            r_ok = client.post(f"/api/sources/{src['id']}/figures/describe", json={"fig_id": "fig-1", "force": True}, headers=hdrs)
        self.assertEqual(r_ok.status_code, 200, r_ok.text)
        self.assertEqual(r_ok.json()["described"], 1)

    def test_upload_figure_description_is_non_blocking_background_task(self) -> None:
        pdf = _make_pdf_with_text_and_image(
            self.root / "upload_bg.pdf",
            lines=[
                (72, 70, "Background figure description upload test.", 10),
                (72, 360, "Figure 1: Latency chart.", 10),
            ],
            img_rect=(72, 460, 220, 160),
        )
        self.ws.update_settings({"describe_figures_on_upload": True})
        client, hdrs, app = _authed_client(self.ws)

        started = threading.Event()
        release = threading.Event()
        finished = threading.Event()
        app.state.runner.oc = mock.MagicMock()
        app.state.runner.oc.check.return_value = {"ok": True}

        def _slow_describe(source_id: str) -> dict:
            started.set()
            release.wait(timeout=5.0)
            finished.set()
            return {"source_id": source_id, "described": 1, "skipped": 0, "errors": [], "figures": []}

        app.state.runner.describe_source_figures = _slow_describe
        published: list[dict] = []
        orig_pub = app.state.bus.publish
        app.state.bus.publish = lambda ev: (published.append(ev), orig_pub(ev))[1]

        # Upload MUST return immediately even though _slow_describe is blocked on `release`!
        r = client.post(
            "/api/sources/upload?filename=upload_bg.pdf&kind=paper&title=Upload+BG+Test",
            content=pdf.read_bytes(),
            headers=hdrs,
        )
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(started.wait(timeout=2.0))
        self.assertFalse(finished.is_set())
        release.set()
        self.assertTrue(finished.wait(timeout=2.0))
        # Give tiny moment for bus.publish right after _slow_describe returns
        deadline_t = 0.0
        while not any(ev.get("tables") == ["source_figures"] for ev in published) and deadline_t < 1.0:
            threading.Event().wait(0.02)
            deadline_t += 0.02
        self.assertTrue(any(ev.get("t") == "change" and ev.get("tables") == ["source_figures"] for ev in published))


if __name__ == "__main__":
    unittest.main()

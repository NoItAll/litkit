"""Wave 1 audit regression tests: U7-1 dossier collision, B1-1 ingest concurrency, S1-1/B1-2/S1-5/S1-6/S1-8 PDF safety."""
from __future__ import annotations

import codecs
import concurrent.futures
import contextlib
import tempfile
import threading
import time
import unittest
import zlib
from pathlib import Path
from unittest import mock

from tests._pdf_helpers import make_pdf
from tests.asgi_client import TestClient

from litkit import cleanup, grounding
from litkit.api.human_app import create_human_app
from litkit.db import ManuscriptError
from litkit.services import Workspace, citations, ingest, reviews, sources


def _make_pdf(path: Path, text: str) -> Path:
    return make_pdf(path, text, fontsize=11)


def _make_nested_xobject_bomb_pdf(path: Path, levels: int = 8) -> Path:
    """Create a tiny (~2 KB) PDF with 10^levels nested Form XObject calls (B1-2)."""
    objs: list[bytes] = []
    # 1: Catalog, 2: Pages, 3: Page, 4: Page contents, 5: Font, 6..6+levels: Form XObjects
    objs.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objs.append(b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    top_xobj = 6 + levels
    objs.append(
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R "
        f"/Resources << /Font << /F1 5 0 R >> /XObject << /X{levels} {top_xobj} 0 R >> >> >>".encode()
    )
    page_stream = f"/X{levels} Do\n" * 10
    objs.append(f"<< /Length {len(page_stream)} >>\nstream\n{page_stream}endstream".encode())
    objs.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    base_stream = b"BT /F1 10 Tf 10 10 Td (x) Tj ET\n"
    objs.append(
        f"<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Resources << /Font << /F1 5 0 R >> >> "
        f"/Length {len(base_stream)} >>\nstream\n".encode()
        + base_stream
        + b"endstream"
    )
    for lvl in range(1, levels + 1):
        prev_obj = 6 + lvl - 1
        body = (f"/X{lvl - 1} Do\n" * 10).encode()
        objs.append(
            f"<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] "
            f"/Resources << /XObject << /X{lvl - 1} {prev_obj} 0 R >> >> "
            f"/Length {len(body)} >>\nstream\n".encode()
            + body
            + b"endstream"
        )

    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for idx, obj in enumerate(objs, 1):
        offsets.append(len(out))
        out.extend(f"{idx} 0 obj\n".encode())
        out.extend(obj)
        out.extend(b"\nendobj\n")
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode())
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode())
    out.extend(
        f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode()
    )
    path.write_bytes(bytes(out))
    return path


def _make_text_inflation_bomb_pdf(path: Path, repeat_lines: int = 80_000) -> Path:
    """Create a small FlateDecode PDF whose single page inflates to millions of characters (S1-5)."""
    chunk = b"(" + b"A" * 100 + b") Tj T* "
    stream_plain = b"BT /F1 4 Tf 10 780 Td 4 TL\n" + (chunk * repeat_lines) + b"\nET\n"
    compressed = zlib.compress(stream_plain, level=9)
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        f"<< /Length {len(compressed)} /Filter /FlateDecode >>\nstream\n".encode() + compressed + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for idx, obj in enumerate(objs, 1):
        offsets.append(len(out))
        out.extend(f"{idx} 0 obj\n".encode())
        out.extend(obj)
        out.extend(b"\nendobj\n")
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode())
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode())
    out.extend(
        f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode()
    )
    path.write_bytes(bytes(out))
    return path


def _make_zero_page_pdf(path: Path) -> Path:
    """Create a valid minimal PDF with 0 pages (S1-8)."""
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [] /Count 0 >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for idx, obj in enumerate(objs, 1):
        offsets.append(len(out))
        out.extend(f"{idx} 0 obj\n".encode())
        out.extend(obj)
        out.extend(b"\nendobj\n")
    xref_pos = len(out)
    out.extend(b"xref\n0 3\n0000000000 65535 f \n")
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode())
    out.extend(f"trailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode())
    path.write_bytes(bytes(out))
    return path


class TestDossierCollisionSafety(unittest.TestCase):
    """U7-1: Dossiers sharing a title with an existing literature review must never collide on read/write/delete."""

    def test_same_titled_dossiers_with_existing_review_never_collide(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                tok = "tok-u7-1"
                app = create_human_app(ws, token=tok)
                client = TestClient(app, base_url="http://127.0.0.1:8765")
                client.get(f"/?token={tok}", follow_redirects=False)
                hdr = {"X-Litdesk": "1"}

                # Seed a literature review with slug "sleep-memory"
                rev = reviews.create_review(ws, "sleep-memory", title="Sleep Memory Review", actor="human")
                self.assertEqual(rev["slug"], "sleep-memory")

                # Create Anna's dossier -> source slug "sleep-memory", evaluation slug "sleep-memory-2"
                anna_res = client.post("/api/dossiers", json={"title": "Sleep Memory"}, headers=hdr)
                self.assertEqual(anna_res.status_code, 200)
                anna = anna_res.json()
                self.assertEqual(anna["source"]["slug"], "sleep-memory")
                self.assertEqual(anna["evaluation_slug"], "sleep-memory-2")

                # Create Ben's dossier -> source slug "sleep-memory-2", evaluation slug "sleep-memory-2-2"
                ben_res = client.post("/api/dossiers", json={"title": "Sleep Memory"}, headers=hdr)
                self.assertEqual(ben_res.status_code, 200)
                ben = ben_res.json()
                self.assertEqual(ben["source"]["slug"], "sleep-memory-2")
                self.assertEqual(ben["evaluation_slug"], "sleep-memory-2-2")

                # Resolving by source slug "sleep-memory-2" MUST return Ben, NOT Anna
                got_ben = reviews.get_evaluation(ws, "sleep-memory-2")
                self.assertEqual(got_ben["manuscript"]["id"], ben["source"]["id"])
                self.assertEqual(got_ben["evaluation"]["id"], ben["evaluation_id"])

                # Resolving by source slug "sleep-memory" MUST return Anna
                got_anna = reviews.get_evaluation(ws, "sleep-memory")
                self.assertEqual(got_anna["manuscript"]["id"], anna["source"]["id"])
                self.assertEqual(got_anna["evaluation"]["id"], anna["evaluation_id"])

                # Resolving by IDs always returns the exact dossier
                self.assertEqual(reviews.get_evaluation(ws, anna["evaluation_id"])["manuscript"]["id"], anna["source"]["id"])
                self.assertEqual(reviews.get_evaluation(ws, anna["source"]["id"])["evaluation"]["id"], anna["evaluation_id"])
                self.assertEqual(reviews.get_evaluation(ws, ben["evaluation_id"])["manuscript"]["id"], ben["source"]["id"])
                self.assertEqual(reviews.get_evaluation(ws, ben["source"]["id"])["evaluation"]["id"], ben["evaluation_id"])

                # Upload anna.pdf to Anna and ben.pdf to Ben (via source slug "sleep-memory-2")
                anna_pdf = _make_pdf(Path(tmp) / "anna.pdf", "Anna thesis unique content alpha-991.")
                ben_pdf = _make_pdf(Path(tmp) / "ben.pdf", "Ben thesis unique content beta-882.")
                up_a = client.post(
                    f"/api/dossiers/{anna['source']['slug']}/body?filename=anna.pdf",
                    content=anna_pdf.read_bytes(),
                    headers={**hdr, "Content-Type": "application/pdf"},
                )
                self.assertEqual(up_a.status_code, 200)
                up_b = client.post(
                    f"/api/dossiers/{ben['source']['slug']}/body?filename=ben.pdf",
                    content=ben_pdf.read_bytes(),
                    headers={**hdr, "Content-Type": "application/pdf"},
                )
                self.assertEqual(up_b.status_code, 200)

                # Anna's body was NOT overwritten by ben.pdf; Ben has ben.pdf
                anna_raw = (ws.source_dir(anna["source"]["id"], "manuscript") / "raw.md").read_text(encoding="utf-8")
                ben_raw = (ws.source_dir(ben["source"]["id"], "manuscript") / "raw.md").read_text(encoding="utf-8")
                self.assertIn("Anna thesis unique content alpha-991", anna_raw)
                self.assertNotIn("Ben thesis", anna_raw)
                self.assertIn("Ben thesis unique content beta-882", ben_raw)
                self.assertNotIn("Anna thesis", ben_raw)

                # Deleting Ben via "sleep-memory-2" deletes ONLY Ben; Anna remains intact
                del_b = client.delete(f"/api/dossiers/{ben['source']['slug']}", headers=hdr)
                self.assertEqual(del_b.status_code, 200)
                dossiers_left = client.get("/api/dossiers").json()
                self.assertEqual([d["source_id"] for d in dossiers_left], [anna["source"]["id"]])
                self.assertTrue((ws.source_dir(anna["source"]["id"], "manuscript") / "source.pdf").is_file())
            finally:
                ws.close()

    def test_create_review_suffixes_duplicate_slug_across_reviews_and_dossiers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                # Dossier takes reviews.slug = "sleep-memory"
                dos = ingest.create_manuscript_dossier(ws, "Sleep Memory", actor="human")
                self.assertEqual(dos["evaluation_slug"], "sleep-memory")

                # Creating a literature review with the same slug suffixes cleanly instead of IntegrityError
                r1 = reviews.create_review(ws, "sleep-memory", title="Sleep Memory", actor="human")
                self.assertEqual(r1["slug"], "sleep-memory-2")

                r2 = reviews.create_review(ws, "sleep-memory", title="Sleep Memory", actor="human")
                self.assertEqual(r2["slug"], "sleep-memory-3")
            finally:
                ws.close()


class TestIngestConcurrencySafety(unittest.TestCase):
    """B1-1: Concurrent duplicate ingests must never delete committed files or raise raw IntegrityError."""

    def test_concurrent_same_pdf_preserves_winner_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                for round_no in range(5):
                    pdf_path = _make_pdf(
                        Path(tmp) / f"race_{round_no}.pdf",
                        f"Concurrent Ingest Paper Round {round_no}\nAlice Smith\n2025",
                    )
                    barrier = threading.Barrier(4)

                    def _worker() -> tuple[str, object]:
                        barrier.wait()
                        try:
                            src = ingest.ingest_pdf(ws, pdf_path, title=f"Race Paper {round_no}", actor="human")
                            return ("ok", src)
                        except ingest.DuplicateSourceError as exc:
                            return ("dup", exc.existing["id"])

                    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                        results = list(pool.map(lambda _: _worker(), range(4)))

                    oks = [val for kind, val in results if kind == "ok"]
                    dups = [val for kind, val in results if kind == "dup"]
                    self.assertEqual(len(oks), 1, results)
                    self.assertEqual(len(dups), 3, results)
                    winner = oks[0]
                    assert isinstance(winner, dict)
                    self.assertTrue(all(d == winner["id"] for d in dups))
                    mdir = ws.source_dir(winner["id"], "paper")
                    self.assertTrue((mdir / "source.pdf").is_file(), f"round {round_no} lost source.pdf")
                    self.assertTrue((mdir / "raw.md").is_file(), f"round {round_no} lost raw.md")
            finally:
                ws.close()

    def test_concurrent_same_transcript_and_attachments(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                tr_path = Path(tmp) / "interview.txt"
                tr_path.write_text("Interviewer: How are you?\nParticipant: Doing great today.\n", encoding="utf-8")
                barrier = threading.Barrier(4)

                def _tr_worker() -> tuple[str, object]:
                    barrier.wait()
                    try:
                        return ("ok", ingest.ingest_transcript(ws, tr_path, title="Clinic Interview", actor="human"))
                    except ingest.DuplicateSourceError as exc:
                        return ("dup", exc.existing["id"])

                with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                    results = list(pool.map(lambda _: _tr_worker(), range(4)))

                oks = [v for k, v in results if k == "ok"]
                dups = [v for k, v in results if k == "dup"]
                self.assertEqual(len(oks), 1)
                self.assertEqual(len(dups), 3)
                winner = oks[0]
                assert isinstance(winner, dict)
                mdir = ws.source_dir(winner["id"], "transcript")
                self.assertTrue((mdir / "source.txt").is_file())
                self.assertTrue((mdir / "raw.orig.txt").is_file())
                self.assertTrue((mdir / "raw.md").is_file())

                # Concurrent attachments with identical title all get distinct slugs & intact dirs
                dos = ingest.create_manuscript_dossier(ws, "Attachment Race", actor="human")
                att_barrier = threading.Barrier(4)

                def _att_worker() -> dict[str, object]:
                    att_barrier.wait()
                    return ingest.ingest_manuscript_attachment(ws, dos["source"]["id"], tr_path, title="Notes", actor="human")

                with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                    atts = list(pool.map(lambda _: _att_worker(), range(4)))
                self.assertEqual(len({a["id"] for a in atts}), 4)
                self.assertEqual(len({a["slug"] for a in atts}), 4)
                for a in atts:
                    adir = ws.source_dir(str(a["id"]), "manuscript")
                    self.assertTrue((adir / "raw.md").is_file())
            finally:
                ws.close()

    def test_concurrent_different_pdfs_same_title_get_distinct_slugs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdfs = [
                    _make_pdf(Path(tmp) / f"same_title_{i}.pdf", f"Unique body number {i} for paper.")
                    for i in range(4)
                ]
                barrier = threading.Barrier(4)

                def _worker(p: Path) -> dict[str, object]:
                    barrier.wait()
                    return ingest.ingest_pdf(ws, p, title="Identical Title", actor="human")

                with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                    srcs = list(pool.map(_worker, pdfs))
                self.assertEqual(len({s["id"] for s in srcs}), 4)
                self.assertEqual(len({s["slug"] for s in srcs}), 4)
            finally:
                ws.close()

    def test_preexisting_dir_not_deleted_on_db_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf_path = _make_pdf(Path(tmp) / "keep.pdf", "Keep this existing directory.")
                sid = ingest.short_id("src", {"hash": ingest._sha256_file(pdf_path), "kind": "paper"}, length=10)
                mdir = ws.source_dir(sid, "paper")
                mdir.mkdir(parents=True, exist_ok=True)
                sentinel = mdir / "sentinel.txt"
                sentinel.write_text("keep", encoding="utf-8")

                with mock.patch.object(ws.db, "transaction", side_effect=RuntimeError("db fail")):
                    with self.assertRaises(RuntimeError):
                        ingest.ingest_pdf(ws, pdf_path, title="Keep", actor="human")
                self.assertTrue(sentinel.is_file())
            finally:
                ws.close()


class TestHostilePdfSafety(unittest.TestCase):
    """S1-1, B1-2, S1-5, S1-6, S1-8: Regex DoS, PDF bomb timeout, memory cap, inbox unreadable persistence, damaged/0-page PDFs."""

    def test_cleanup_and_sanitize_gfm_linear_time(self) -> None:
        # 1. cleanup.pages quadratic BREAK regex fix
        long_word = "x" * 100_000
        t0 = time.monotonic()
        cleaned = cleanup.pages([long_word])
        self.assertLess(time.monotonic() - t0, 1.5)
        self.assertEqual(cleaned, [long_word])

        # 2. cleanup._candidates >4300-digit integer ValueError guard
        digits = "1" * 5000
        self.assertEqual(cleanup.pages([f"Header {digits}\n\nNormal text."]), [f"Header {digits}\n\nNormal text."])

        # 3. grounding.sanitize_gfm quadratic !+\[ fix
        bangs = "!" * 100_000
        t1 = time.monotonic()
        san = grounding.sanitize_gfm(bangs)
        self.assertLess(time.monotonic() - t1, 1.5)
        self.assertEqual(san, bangs)
        # Preserve exact sanitization behavior on runs before '['
        self.assertEqual(grounding.sanitize_gfm("!!![ok](img/a.png)"), "![ok](img/a.png)")
        self.assertEqual(grounding.sanitize_gfm("!!![bad](https://evil.example/a.png)"), "[bad](https://evil.example/a.png)")

    def test_nested_xobject_bomb_times_out_without_blocking_other_threads(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                bomb_pdf = _make_nested_xobject_bomb_pdf(Path(tmp) / "bomb.pdf", levels=8)
                ticks: list[float] = []
                stop = threading.Event()

                def _heartbeat() -> None:
                    while not stop.is_set():
                        ticks.append(time.monotonic())
                        time.sleep(0.05)

                hb = threading.Thread(target=_heartbeat, daemon=True)
                hb.start()
                try:
                    t0 = time.monotonic()
                    with mock.patch.object(ingest, "PDF_FULL_TIMEOUT_SEC", 0.5):
                        with self.assertRaises(ValueError) as ctx:
                            ingest.ingest_pdf(ws, bomb_pdf, title="Bomb", actor="human")
                    elapsed = time.monotonic() - t0
                finally:
                    stop.set()
                    hb.join(timeout=2.0)

                self.assertIn("could not be read in time", str(ctx.exception))
                self.assertLess(elapsed, 4.0)
                # Heartbeat ran freely while the child worker spun (GIL was never held)
                self.assertGreaterEqual(len(ticks), 3)
            finally:
                ws.close()

    def test_memory_or_text_cap_and_inbox_unreadable_persistence(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                # 1. Text/memory inflation bomb fails cleanly inside child worker
                infl_pdf = _make_text_inflation_bomb_pdf(Path(tmp) / "inflate.pdf", repeat_lines=50_000)
                with mock.patch.object(ingest, "TEXT_CAP", 100_000):
                    with self.assertRaises(ValueError) as ctx:
                        ingest.ingest_pdf(ws, infl_pdf, title="Inflate", actor="human")
                self.assertTrue(
                    "character cap" in str(ctx.exception) or "too much memory" in str(ctx.exception),
                    str(ctx.exception),
                )

                # 2. Tight RLIMIT_AS kills child worker cleanly without crashing parent
                with mock.patch.object(ingest, "PDF_WORKER_MEM_BYTES", 32 * 1024 * 1024):
                    with self.assertRaises(ValueError) as mem_ctx:
                        ingest.ingest_pdf(ws, infl_pdf, title="OOM Test", actor="human")
                self.assertTrue(
                    "too much memory" in str(mem_ctx.exception) or "damaged" in str(mem_ctx.exception),
                    str(mem_ctx.exception),
                )

                # 3. Hostile PDF staged in inbox is marked unreadable & persisted across cache clears (restarts)
                bomb_pdf = _make_nested_xobject_bomb_pdf(Path(tmp) / "inbox_bomb.pdf", levels=8)
                with mock.patch.object(ingest, "PDF_PAGE1_TIMEOUT_SEC", 0.4):
                    staged = ingest.stage_upload(ws, bomb_pdf.read_bytes(), "inbox_bomb.pdf", kind="paper")
                self.assertTrue(staged["unreadable"])
                self.assertIn("could not be read in time", staged["unreadable_reason"])

                # Simulate server restart by clearing in-memory cache; list_inbox MUST NOT re-parse the hostile PDF
                with ingest._INBOX_CACHE_LOCK:
                    ingest._INBOX_ITEM_CACHE.clear()
                with mock.patch.object(ingest, "_run_pdf_worker", side_effect=AssertionError("must not re-parse")):
                    items = ingest.list_inbox(ws)
                    self.assertEqual(len(items), 1)
                    self.assertTrue(items[0]["unreadable"])
                    self.assertIn("could not be read in time", items[0]["unreadable_reason"])
                    with self.assertRaises(ValueError) as file_ctx:
                        ingest.file_inbox_item(ws, items[0]["inbox_id"], actor="human")
                    self.assertIn("could not be read in time", str(file_ctx.exception))
            finally:
                ws.close()

    def test_damaged_pdf_and_zero_page_pdf(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                tok = "tok-s1-6"
                app = create_human_app(ws, token=tok)
                client = TestClient(app, base_url="http://127.0.0.1:8765")
                client.get(f"/?token={tok}", follow_redirects=False)
                hdr = {"X-Litdesk": "1"}

                # S1-6: Damaged PDF raises ValueError (400), never raw FileDataError (500)
                damaged_path = Path(tmp) / "broken.pdf"
                damaged_path.write_bytes(b"%PDF-1.4\nthis is not valid pdf data\n")
                with self.assertRaises(ValueError) as dmg_ctx:
                    ingest.ingest_pdf(ws, damaged_path, title="Broken", actor="human")
                self.assertIn("is damaged and cannot be opened", str(dmg_ctx.exception))

                # S1-8: 0-page PDF raises ValueError (400)
                zero_path = _make_zero_page_pdf(Path(tmp) / "empty.pdf")
                with self.assertRaises(ValueError) as z_ctx:
                    ingest.ingest_pdf(ws, zero_path, title="Empty", actor="human")
                self.assertIn("no readable pages", str(z_ctx.exception))

                # S1-6 inbox bulk run: damaged PDF does not block healthy PDFs after it
                good_path = _make_pdf(Path(tmp) / "z_healthy.pdf", "Healthy Study\nJane Doe\n2025")
                ingest.stage_upload(ws, damaged_path.read_bytes(), "a_broken.pdf", kind="paper")
                ingest.stage_upload(ws, good_path.read_bytes(), "z_healthy.pdf", kind="paper")

                run_res = client.post("/api/inbox/run", json={"file_names": True}, headers=hdr)
                self.assertEqual(run_res.status_code, 200)
                body = run_res.json()
                self.assertEqual(len(body["filed"]), 1)
                self.assertEqual(len(body["errors"]), 1)
                self.assertEqual(body["errors"][0]["filename"], "a_broken.pdf")
                self.assertIn("damaged", body["errors"][0]["error"])
            finally:
                ws.close()


class TestPdfCsvAndCitationRegressions(unittest.TestCase):
    """Regressions for rotated PDF highlights, CSV line numbering, Text-view highlights/empty_text, and ambiguous_ref rematch."""

    def test_rotated_90_pdf_quote_highlight_modifies_pixels(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf_path = make_pdf(
                    Path(tmp) / "rotated90.pdf",
                    "Rotated passage gamma-42 verified here.",
                    fontsize=12,
                    margin_y=120,
                    rotate=90,
                )

                src = ingest.ingest_pdf(ws, pdf_path, title="Rotated Study", actor="human")
                png_plain, total_plain, hits_plain = ingest.render_page_png(ws, src["id"], 1)
                png_hl, total_hl, hits_hl = ingest.render_page_png(
                    ws, src["id"], 1, quote="Rotated passage gamma-42"
                )
                self.assertEqual(total_plain, 1)
                self.assertEqual(total_hl, 1)
                self.assertEqual(hits_plain, 0)
                self.assertGreaterEqual(hits_hl, 1)
                self.assertNotEqual(png_plain, png_hl)
            finally:
                ws.close()

    def test_csv_manuscript_attachment_has_unique_monotonic_line_numbers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                dos = ingest.create_manuscript_dossier(ws, "CSV Line Audit", actor="human")
                csv_path = Path(tmp) / "metrics.csv"
                csv_path.write_text(
                    "entry,tag\n"
                    "entry-a,data\n"
                    "entry-b,data\n"
                    "entry-c,data\n",
                    encoding="utf-8",
                )
                att = ingest.ingest_manuscript_attachment(
                    ws, dos["source"]["id"], csv_path, title="Metrics Table", actor="human"
                )

                header_lines = [h["line"] for h in ingest.search_source(ws, att["id"], "tag")["hits"]]
                sep_lines = sorted({h["line"] for h in ingest.search_source(ws, att["id"], "---")["hits"]})
                data_lines = [h["line"] for h in ingest.search_source(ws, att["id"], "entry-")["hits"]]

                self.assertEqual(header_lines, [1])
                self.assertEqual(sep_lines, [2])
                self.assertEqual(data_lines, [3, 4, 5])

                all_lines = [*header_lines, *sep_lines, *data_lines]
                self.assertEqual(len(all_lines), len(set(all_lines)))
                self.assertTrue(all(a < b for a, b in zip(all_lines, all_lines[1:])))

                # Pipe search spans every rendered markdown line in non-decreasing order with 5 distinct rows
                pipe_hits = ingest.search_source(ws, att["id"], "|")["hits"]
                pipe_lines = [h["line"] for h in pipe_hits]
                self.assertEqual(pipe_lines, sorted(pipe_lines))
                self.assertEqual(sorted(set(pipe_lines)), [1, 2, 3, 4, 5])
            finally:
                ws.close()

    def test_human_text_view_highlight_resolves_rects_and_empty_text_flag(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                # Text PDF: empty_text=False, text_chars > 0, and Text-view highlight resolves word-aligned rects
                text_pdf = _make_pdf(
                    Path(tmp) / "text_study.pdf",
                    "Sleep spindles support declarative memory consolidation overnight.",
                )
                text_src = ingest.ingest_pdf(ws, text_pdf, title="Text Study", actor="human")
                text_meta = sources.get_source(ws, text_src["id"])
                self.assertFalse(text_meta["empty_text"])
                self.assertGreater(text_meta["text_chars"], 0)

                ann = sources.add_annotation(
                    ws,
                    text_src["id"],
                    page=1,
                    rects=[],
                    text="declarative memory consolidation",
                    color="yellow",
                    note="Text-view highlight",
                    actor="human",
                )
                self.assertTrue(ann["rects"], "expected resolved PDF rects for human Text-view highlight")
                for rect in ann["rects"]:
                    self.assertEqual(len(rect), 4)
                    x0, y0, x1, y1 = rect
                    self.assertTrue(0.0 <= x0 < x1 <= 1.0, rect)
                    self.assertTrue(0.0 <= y0 < y1 <= 1.0, rect)

                # Image-only / scanned PDF: empty_text=True, text_chars == 0
                scan_pdf = make_pdf(Path(tmp) / "scanned.pdf", image_only=True)

                scan_src = ingest.ingest_pdf(ws, scan_pdf, title="Scanned Study", actor="human")
                scan_meta = sources.get_source(ws, scan_src["id"])
                self.assertTrue(scan_meta["empty_text"])
                self.assertEqual(scan_meta["text_chars"], 0)
            finally:
                ws.close()

    def test_rematch_manuscript_citations_preserves_ambiguous_ref_unmatched(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                dos = ingest.create_manuscript_dossier(ws, "Ambiguous Ref Draft", actor="human")
                ms_path = Path(tmp) / "draft.md"
                ms_path.write_text(
                    "# Introduction\n"
                    "Earlier work (Smith, 2024) reported mixed findings, whereas (Jones, 2023) was replicated.\n\n"
                    "# References\n\n"
                    "Smith, A. (2024a). First study on memory.\n\n"
                    "Smith, A. (2024b). Second study on attention.\n\n"
                    "Jones, B. (2023). Replicated retrieval study.\n",
                    encoding="utf-8",
                )
                ingest.attach_manuscript_body(ws, dos["source"]["id"], ms_path, actor="human")

                # Add matching Smith (2024) and Jones (2023) papers to the library after initial scan
                smith_pdf = _make_pdf(
                    Path(tmp) / "smith2024.pdf",
                    "First study on memory\nAlice Smith\n2024\nMemory consolidation results.",
                )
                smith_src = ingest.ingest_pdf(ws, smith_pdf, title="First study on memory", actor="human")
                sources.update_meta(ws, smith_src["id"], authors=["Alice Smith"], year=2024, actor="human")

                jones_pdf = _make_pdf(
                    Path(tmp) / "jones2023.pdf",
                    "Replicated retrieval study\nBob Jones\n2023\nRetrieval practice findings.",
                )
                jones_src = ingest.ingest_pdf(ws, jones_pdf, title="Replicated retrieval study", actor="human")
                sources.update_meta(ws, jones_src["id"], authors=["Bob Jones"], year=2023, actor="human")

                res = citations.rematch_manuscript_citations(ws, dos["source"]["id"])
                occs = res["occurrences"]
                smith_occ = next(c for c in occs if "smith" in c["ref_key"])
                jones_occ = next(c for c in occs if "jones" in c["ref_key"])

                self.assertIn("ambiguous_ref", smith_occ["flags"])
                self.assertIsNone(smith_occ["matched_source_id"])
                self.assertEqual(jones_occ["matched_source_id"], jones_src["id"])
            finally:
                ws.close()

    def test_agent_inbox_link_works_undoes_cleanly(self) -> None:
        from litkit.db import undo_session

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                work = sources.add_work(
                    ws,
                    reference_text="Smith, A. (2024). Spaced Sleep Retrieval. Journal of Sleep. doi:10.1000/sleep2024",
                    title="Spaced Sleep Retrieval",
                    authors=["Alice Smith"],
                    year=2024,
                    doi="10.1000/sleep2024",
                    actor="agent",
                )
                pdf_path = _make_pdf(
                    Path(tmp) / "sleep2024.pdf",
                    "Spaced Sleep Retrieval\nAlice Smith\n2024\ndoi:10.1000/sleep2024",
                )
                staged = ingest.stage_upload(ws, pdf_path.read_bytes(), "sleep2024.pdf", kind="paper")
                filed = ingest.file_inbox_item(
                    ws,
                    staged["inbox_id"],
                    title="Spaced Sleep Retrieval",
                    authors=["Alice Smith"],
                    year=2024,
                    doi="10.1000/sleep2024",
                    actor="agent",
                    model="m/1",
                    session_id="ses-file-link",
                )
                matched = ws.db.conn.execute(
                    "SELECT matched_source_id FROM works WHERE id = ?",
                    (work["id"],),
                ).fetchone()
                self.assertEqual(matched["matched_source_id"], filed["id"])

                # Undoing the agent session cleanly reverses both work_match and source creation
                undo_session(ws.db, ["ses-file-link"])
                after_work = ws.db.conn.execute(
                    "SELECT matched_source_id FROM works WHERE id = ?",
                    (work["id"],),
                ).fetchone()
                self.assertIsNone(after_work["matched_source_id"])
                self.assertIsNone(
                    ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (filed["id"],)).fetchone()
                )
            finally:
                ws.close()

    def test_verify_printed_on_page1_unicode_footnotes_and_doi(self) -> None:
        # Unicode scripts preserved (CJK, Cyrillic, Greek, Arabic)
        cjk_p1 = "深度学习在临床诊断中的应用\n张三1,2\n2025"
        self.assertTrue(ingest._verify_printed_on_page1("深度学习在临床诊断中的应用", cjk_p1))
        self.assertTrue(ingest._verify_printed_on_page1("张三", cjk_p1))
        self.assertFalse(ingest._verify_printed_on_page1("完全虚构的标题 2025", cjk_p1))

        cyr_p1 = "Методы машинного обучения\nИван Петров1\n2024"
        self.assertTrue(ingest._verify_printed_on_page1("Иван Петров", cyr_p1))
        self.assertFalse(ingest._verify_printed_on_page1("Другой Автор 2024", cyr_p1))

        greek_p1 = "Κλινική μελέτη ύπνου\nΝίκος Παπαδόπουλος1\n2024"
        self.assertTrue(ingest._verify_printed_on_page1("Νίκος Παπαδόπουλος", greek_p1))
        self.assertFalse(ingest._verify_printed_on_page1("Άλλος Τίτλος 2024", greek_p1))

        # Glued footnote digits stripped only from page1_text, never from untrusted candidate
        latin_p1 = "Real Study Title\nAlice Smith\n2025"
        self.assertFalse(ingest._verify_printed_on_page1("Alice Smith99", latin_p1))
        self.assertTrue(ingest._verify_printed_on_page1("Alice Smith", "Real Study Title\nAlice Smith1,2\n2025"))

        # Glued-digit stripping cannot forge a truncated/different DOI suffix
        doi_p1 = "Clinical Paper\nDOI: 10.1000/abc123\n2025"
        self.assertTrue(ingest._verify_printed_on_page1("10.1000/abc123", doi_p1))
        self.assertFalse(ingest._verify_printed_on_page1("10.1000/abc", doi_p1))
        self.assertFalse(ingest._verify_printed_on_page1("10.1000/abc999", doi_p1))
        # Wrapped DOI after '/', ASCII '-', or Unicode hyphen still verifies
        self.assertTrue(ingest._verify_printed_on_page1("10.1000/abc123", "DOI: 10.1000/\nabc123"))
        self.assertTrue(ingest._verify_printed_on_page1("10.1000/abc-123", "DOI: 10.1000/abc-\n123"))
        self.assertTrue(ingest._verify_printed_on_page1("10.1000/abc-123", "DOI: 10.1000/abc\u2010\n123"))

    def test_ingest_transcript_rejects_manuscript_parent(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                dos = ingest.create_manuscript_dossier(ws, "Thesis Draft", actor="human")
                tr = Path(tmp) / "notes.txt"
                tr.write_text("Interviewer: Hello\nParticipant: Hi\n", encoding="utf-8")
                with self.assertRaises(ManuscriptError):
                    ingest.ingest_transcript(
                        ws,
                        tr,
                        title="Should Fail",
                        parent_source_id=dos["source"]["id"],
                        actor="human",
                    )
            finally:
                ws.close()

    def test_search_source_ignores_invisible_only_queries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf_path = _make_pdf(Path(tmp) / "vis.pdf", "Normal visible paragraph text here.")
                src = ingest.ingest_pdf(ws, pdf_path, title="Visible Study", actor="human")
                for invisible in ("\u00ad", "\u200b", "\ufeff", "\u00ad\u200b"):
                    res = ingest.search_source(ws, src["id"], invisible)
                    self.assertEqual(res["total"], 0, repr(invisible))
                    self.assertEqual(res["hits"], [], repr(invisible))
            finally:
                ws.close()

    def test_ingest_pdf_manuscript_creates_evaluation_and_scans_citations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                paper_pdf = _make_pdf(
                    Path(tmp) / "smith2020.pdf",
                    "Spaced Retrieval Practice\nAlice Smith\n2020\ndoi:10.1000/smith2020\n"
                    "Spacing improves recall across cohorts.",
                )
                paper = ingest.ingest_pdf(
                    ws,
                    paper_pdf,
                    title="Spaced Retrieval Practice",
                    authors=["Alice Smith"],
                    year=2020,
                    doi="10.1000/smith2020",
                    actor="human",
                )
                ms_pdf = _make_pdf(
                    Path(tmp) / "direct_ms.pdf",
                    "Introduction\n"
                    "Prior work by Smith (2020) showed spacing improves recall.\n\n"
                    "References\n"
                    "Smith, A. (2020). Spaced Retrieval Practice. doi:10.1000/smith2020\n",
                )
                ms = ingest.ingest_pdf(ws, ms_pdf, title="Direct Thesis Draft", kind="manuscript", actor="human")

                # 1:1 evaluation record must exist immediately and resolve by manuscript slug
                ev_data = reviews.get_evaluation(ws, ms["slug"])
                self.assertEqual(ev_data["evaluation"]["kind"], "evaluation")
                self.assertEqual(ev_data["evaluation"]["manuscript_source_id"], ms["id"])
                self.assertEqual(ev_data["evaluation"]["title"], "Direct Thesis Draft")
                self.assertEqual(ev_data["evaluation"]["doc_type"], "manuscript")

                # Manuscript citations must be scanned immediately on direct ingest_pdf
                inv = citations.list_manuscript_citations(ws, ms["id"])
                self.assertGreaterEqual(len(inv["occurrences"]), 1)
                self.assertGreaterEqual(inv["summary"]["in_library_refs"], 1)
                self.assertIn(paper["id"], {o["matched_source_id"] for o in inv["occurrences"]})

                # Filing a staged manuscript PDF via inbox must produce exactly one evaluation row & scan citations
                ms_pdf2 = _make_pdf(
                    Path(tmp) / "inbox_ms.pdf",
                    "Discussion\n"
                    "Smith (2020) confirmed durable retention.\n\n"
                    "References\n"
                    "Smith, A. (2020). Spaced Retrieval Practice. doi:10.1000/smith2020\n",
                )
                staged = ingest.stage_upload(ws, ms_pdf2.read_bytes(), "inbox_ms.pdf", kind="manuscript", title="Inbox Thesis")
                ms2 = ingest.file_inbox_item(ws, staged["inbox_id"], actor="human")
                ev_rows = ws.db.conn.execute(
                    "SELECT id FROM reviews WHERE kind = 'evaluation' AND manuscript_source_id = ?",
                    (ms2["id"],),
                ).fetchall()
                self.assertEqual(len(ev_rows), 1)
                inv2 = citations.list_manuscript_citations(ws, ms2["id"])
                self.assertGreaterEqual(len(inv2["occurrences"]), 1)
            finally:
                ws.close()

    def test_inbox_transcript_mid_char_32kb_boundary_utf8_bom_utf16_and_nonascii(self) -> None:
        boundary = ingest.INBOX_PAGE1_CAP * 4  # 32,000 bytes
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                # 1. Valid UTF-8-BOM transcript with 3-byte char straddling byte 32,000
                with self.subTest("utf8-bom"):
                    hdr_bom = "Klinische Schlafstudie\n".encode("utf-8")
                    pad_bom = b"a" * (boundary - 1 - len(codecs.BOM_UTF8) - len(hdr_bom))
                    utf8_bom_bytes = codecs.BOM_UTF8 + hdr_bom + pad_bom + ("\u2014" * 40 + " end\n").encode("utf-8")
                    staged_bom = ingest.stage_upload(ws, utf8_bom_bytes, "bom_boundary.txt", kind="transcript")
                    filed_bom = ingest.file_inbox_item(
                        ws, staged_bom["inbox_id"], title="Klinische Schlafstudie", actor="agent", model="m/1"
                    )
                    self.assertEqual(filed_bom["title"], "Klinische Schlafstudie")

                # 2. Valid UTF-16-LE-BOM & UTF-16-BE-BOM transcripts with 4-byte surrogate pair straddling byte 32,000
                for label, bom, enc in (
                    ("utf16le", codecs.BOM_UTF16_LE, "utf-16-le"),
                    ("utf16be", codecs.BOM_UTF16_BE, "utf-16-be"),
                ):
                    with self.subTest(label):
                        title_str = f"Sleep Interview {label}"
                        hdr_16 = f"{title_str}\n".encode(enc)
                        pad_chars = (boundary - 2 - len(bom) - len(hdr_16)) // 2
                        body_16 = bom + hdr_16 + ("a" * pad_chars + "\U0001F600" * 30 + " end\n").encode(enc)
                        staged_16 = ingest.stage_upload(ws, body_16, f"{label}_boundary.txt", kind="transcript")
                        filed_16 = ingest.file_inbox_item(
                            ws, staged_16["inbox_id"], title=title_str, actor="agent", model="m/1"
                        )
                        self.assertEqual(filed_16["title"], title_str)

                # 3. Plain UTF-8 transcript with non-ASCII printed title & multi-byte char straddling byte 32,000
                with self.subTest("utf8-plain-nonascii"):
                    nonascii_title = "Müller Studie über Schlaf"
                    hdr_plain = f"{nonascii_title}\n".encode("utf-8")
                    pad_plain = b"a" * (boundary - 1 - len(hdr_plain))
                    utf8_plain_bytes = hdr_plain + pad_plain + ("\u2014" * 40 + " Ende\n").encode("utf-8")
                    staged_plain = ingest.stage_upload(ws, utf8_plain_bytes, "plain_nonascii.txt", kind="transcript")
                    filed_plain = ingest.file_inbox_item(
                        ws, staged_plain["inbox_id"], title=nonascii_title, actor="agent", model="m/1"
                    )
                    self.assertEqual(filed_plain["title"], nonascii_title)
            finally:
                ws.close()

    def test_inbox_text_manuscript_failure_leaves_zero_orphaned_dossiers_or_evaluations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                cases = [
                    ("nul_bytes.md", b"# Draft\nContains binary\x00byte\n", ValueError, None),
                    ("renamed_pdf.md", b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\n", ValueError, None),
                    ("oversized.md", b"# Huge\n" + b"x" * 200, ValueError, 64),
                ]
                for fname, payload, exc_cls, text_cap in cases:
                    with self.subTest(fname):
                        p = ws.inbox_dir / fname
                        p.write_bytes(payload)
                        iid = ingest._inbox_id(fname)
                        ctx = mock.patch.object(ingest, "TEXT_CAP", text_cap) if text_cap is not None else contextlib.nullcontext()
                        with ctx:
                            with self.assertRaises(exc_cls):
                                ingest.file_inbox_item(ws, iid, kind="manuscript", actor="human")
                        self.assertEqual(ws.db.conn.execute("SELECT COUNT(*) FROM sources").fetchone()[0], 0)
                        self.assertEqual(ws.db.conn.execute("SELECT COUNT(*) FROM reviews").fetchone()[0], 0)
                        ms_dir = ws.sources_dir / "manuscripts"
                        if ms_dir.exists():
                            self.assertEqual(list(ms_dir.iterdir()), [])
                        self.assertTrue(p.is_file())
                        p.unlink()

                # Also verify unexpected failure inside attach_manuscript_body cleans up the newly created dossier
                valid_p = ws.inbox_dir / "valid_fail.md"
                valid_p.write_text("# Valid Draft\nSome manuscript text.\n", encoding="utf-8")
                iid = ingest._inbox_id("valid_fail.md")
                with mock.patch.object(ingest, "attach_manuscript_body", side_effect=RuntimeError("simulated disk error")):
                    with self.assertRaisesRegex(RuntimeError, "simulated disk error"):
                        ingest.file_inbox_item(ws, iid, kind="manuscript", actor="human")
                self.assertEqual(ws.db.conn.execute("SELECT COUNT(*) FROM sources").fetchone()[0], 0)
                self.assertEqual(ws.db.conn.execute("SELECT COUNT(*) FROM reviews").fetchone()[0], 0)
                self.assertTrue(valid_p.is_file())
            finally:
                ws.close()

    def test_csv_bytes_to_markdown_blank_and_dimension_caps(self) -> None:
        # 1. Empty / newline-only CSVs return ("", 0) instead of malformed "|  |"
        for raw in (b"", b"\n", b"\r\n\r\n", b"\n\n\n"):
            with self.subTest(blank=raw):
                self.assertEqual(ingest._csv_bytes_to_markdown(raw), ("", 0))

        # 2. Excessive columns rejected before padding
        wide_csv = (",".join(f"c{i}" for i in range(501)) + "\n").encode("utf-8")
        with self.assertRaisesRegex(ValueError, "column"):
            ingest._csv_bytes_to_markdown(wide_csv)

        # 3. Excessive rows rejected cleanly
        tall_csv = ("\n".join(f"r{i},v{i}" for i in range(50_001)) + "\n").encode("utf-8")
        with self.assertRaisesRegex(ValueError, "row"):
            ingest._csv_bytes_to_markdown(tall_csv)

        # 4. Quadratic sparse CSV (1 wide row + many 1-col rows) rejected by cell cap without OOM
        sparse_header = ",".join(f"c{i}" for i in range(400)) + "\n"
        sparse_rows = "x\n" * 1300  # 400 * 1301 = 520,400 > 500,000 cells, tiny (~4.5 KB) input
        t0 = time.monotonic()
        with self.assertRaisesRegex(ValueError, "cell"):
            ingest._csv_bytes_to_markdown((sparse_header + sparse_rows).encode("utf-8"))
        self.assertLess(time.monotonic() - t0, 1.5)

        # 5. Rendered markdown exceeding TEXT_CAP rejected cleanly
        with mock.patch.object(ingest, "TEXT_CAP", 120):
            with self.assertRaisesRegex(ValueError, "cap"):
                ingest._csv_bytes_to_markdown(b"col1,col2\n" + b"abcdef,ghijkl\n" * 10)

    def test_manuscript_body_upload_extracts_title_and_metadata_without_fts_leak(self) -> None:
        from litkit.services import reviews

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf_path = Path(tmp) / "draft_submission_v1.pdf"
                make_pdf(
                    pdf_path,
                    "Scaling Neural Retrieval Systems\n"
                    "Alice Mercer, Bob Chen\n"
                    "Proceedings of ICML 2025\n"
                    "DOI: 10.1234/icml.2025.99\n\n"
                    "Abstract\nWe evaluate retrieval scaling across benchmarks.",
                )

                # 1. auto_title=True (e.g. drag-and-drop or blank title) extracts title, metadata, slug, and syncs evaluation title
                d1 = ingest.create_manuscript_dossier(ws, "draft submission v1", doc_type="manuscript", actor="human")
                src1 = ingest.attach_manuscript_body(
                    ws, d1["source"]["id"], pdf_path, filename="draft_submission_v1.pdf", auto_meta=True, auto_title=True, actor="human"
                )
                self.assertEqual(src1["title"], "Scaling Neural Retrieval Systems")
                self.assertEqual(src1["authors"], ["Alice Mercer", "Bob Chen"])
                self.assertEqual(src1["year"], 2025)
                self.assertEqual(src1["doi"], "10.1234/icml.2025.99")
                self.assertIn("mercer", src1["slug"])

                ev1 = reviews.get_evaluation(ws, src1["id"])
                self.assertEqual(ev1["evaluation"]["title"], "Scaling Neural Retrieval Systems")

                dossiers = reviews.list_dossiers(ws)
                entry1 = next(d for d in dossiers if d["source_id"] == src1["id"])
                self.assertEqual(entry1["authors"], ["Alice Mercer", "Bob Chen"])
                self.assertEqual(entry1["year"], 2025)
                self.assertEqual(entry1["doi"], "10.1234/icml.2025.99")

                # 2. auto_title=False preserves human title and slug while still filling missing metadata
                d2 = ingest.create_manuscript_dossier(ws, "Custom Human Dossier Name", doc_type="thesis", actor="human")
                orig_slug2 = d2["source"]["slug"]
                src2 = ingest.attach_manuscript_body(
                    ws, d2["source"]["id"], pdf_path, filename="draft_submission_v1.pdf", auto_meta=True, auto_title=False, actor="human"
                )
                self.assertEqual(src2["title"], "Custom Human Dossier Name")
                self.assertEqual(src2["slug"], orig_slug2)
                self.assertEqual(src2["authors"], ["Alice Mercer", "Bob Chen"])
                self.assertEqual(src2["year"], 2025)
                self.assertEqual(src2["doi"], "10.1234/icml.2025.99")

                # 3. Manuscript never leaks into global search_units / search_fts
                fts_cnt = ws.db.conn.execute(
                    "SELECT COUNT(*) FROM search_units WHERE source_id IN (?, ?)",
                    (src1["id"], src2["id"]),
                ).fetchone()[0]
                self.assertEqual(fts_cnt, 0)
            finally:
                ws.close()

    def test_attach_manuscript_body_logs_block_and_figure_deletes_for_undo(self) -> None:
        import json

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                dos = ingest.create_manuscript_dossier(ws, "Undoable Draft", actor="human")
                sid = dos["source"]["id"]
                v1_pdf = make_pdf(Path(tmp) / "v1.pdf", "Version one body.\n\nFigure 1: Baseline plot.")
                v2_pdf = make_pdf(Path(tmp) / "v2.pdf", "Version two body.\n\nFigure 2: Updated plot.")
                ingest.attach_manuscript_body(ws, sid, v1_pdf, actor="human")
                v1_blocks = {
                    r["block_id"]
                    for r in ws.db.conn.execute("SELECT block_id FROM source_blocks WHERE source_id = ?", (sid,)).fetchall()
                }
                v1_figs = {
                    r["fig_id"]
                    for r in ws.db.conn.execute("SELECT fig_id FROM source_figures WHERE source_id = ?", (sid,)).fetchall()
                }
                self.assertTrue(v1_blocks)
                self.assertTrue(v1_figs)

                before_rev = ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0]
                ingest.attach_manuscript_body(ws, sid, v2_pdf, actor="human")

                deltas = [
                    d
                    for r in ws.db.conn.execute("SELECT deltas_json FROM revisions WHERE rev_id > ?", (before_rev,)).fetchall()
                    for d in json.loads(r["deltas_json"] or "[]")
                ]
                deleted_blocks = {d["pk"]["block_id"] for d in deltas if d["table"] == "source_blocks" and d["op"] == "delete"}
                deleted_figs = {d["pk"]["fig_id"] for d in deltas if d["table"] == "source_figures" and d["op"] == "delete"}
                self.assertEqual(deleted_blocks, v1_blocks)
                self.assertEqual(deleted_figs, v1_figs)
            finally:
                ws.close()

    def test_reingest_after_undo_replaces_orphan_mdir_without_duplicate_tables(self) -> None:
        from litkit.db import undo_session

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf_path = _make_pdf(Path(tmp) / "table_paper.pdf", "Table 1 Results across cohorts.")
                fake_figs = [
                    {
                        "fig_id": "tab-1",
                        "kind": "table",
                        "label": "Table 1",
                        "page": 1,
                        "caption": "Results",
                        "table_md": "| A | B |\n|---|---|\n| 1 | 2 |\n",
                    }
                ]
                fake_extract = ("<!-- page 1 -->\nTable 1 Results across cohorts.\n", 1, "docling", fake_figs, {}, [])
                with mock.patch.object(ingest, "_extract_pdf_text", return_value=fake_extract):
                    src1 = ingest.ingest_pdf(ws, pdf_path, title="Table Paper", actor="agent", session_id="ses-ing1")
                mdir = ws.source_dir(src1["id"], "paper")
                self.assertTrue((mdir / "tables" / "tab-1.md").is_file())
                (mdir / "stale.tmp").write_text("orphan", encoding="utf-8")

                # Undo removes DB rows while leaving orphan mdir on disk
                undo_session(ws.db, ["ses-ing1"])
                self.assertIsNone(ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (src1["id"],)).fetchone())
                self.assertTrue(mdir.is_dir())

                # Re-ingesting stages and swaps cleanly without creating tables/tab-1-2.md
                with mock.patch.object(ingest, "_extract_pdf_text", return_value=fake_extract):
                    src2 = ingest.ingest_pdf(ws, pdf_path, title="Table Paper", actor="human")
                self.assertEqual(src2["id"], src1["id"])
                table_files = sorted(p.name for p in (mdir / "tables").glob("*.md"))
                self.assertEqual(table_files, ["tab-1.md"])
                self.assertFalse((mdir / "stale.tmp").exists())
                leftovers = [p.name for p in mdir.parent.iterdir() if p.name.startswith((".stage-", ".orphan-"))]
                self.assertEqual(leftovers, [])

                # Same clean swap for transcript re-ingest after Undo
                tr_path = Path(tmp) / "iv.txt"
                tr_path.write_text("P1: Night shifts are tough.\n", encoding="utf-8")
                tr1 = ingest.ingest_transcript(
                    ws, tr_path, title="IV1", actor="agent", session_id="ses-tr1", _allow_agent_inbox=True
                )
                tr_dir = ws.source_dir(tr1["id"], "transcript")
                (tr_dir / "stale.tmp").write_text("orphan", encoding="utf-8")
                undo_session(ws.db, ["ses-tr1"])
                tr2 = ingest.ingest_transcript(ws, tr_path, title="IV1", actor="human")
                self.assertEqual(tr2["id"], tr1["id"])
                self.assertFalse((tr_dir / "stale.tmp").exists())
                self.assertEqual([p.name for p in tr_dir.parent.iterdir() if p.name.startswith((".stage-", ".orphan-"))], [])

                # Fresh ingest DB failure rolls back mdir and leaves no staging dirs
                fail_pdf = _make_pdf(Path(tmp) / "fail_fresh.pdf", "Fresh fail body.")
                fail_sid = ingest.short_id("src", {"hash": ingest._sha256_file(fail_pdf), "kind": "paper"}, length=10)
                with mock.patch.object(ws.db, "transaction", side_effect=RuntimeError("db boom")):
                    with self.assertRaises(RuntimeError):
                        ingest.ingest_pdf(ws, fail_pdf, title="Fail Fresh", actor="human")
                self.assertFalse(ws.source_dir(fail_sid, "paper").exists())
                self.assertEqual([p.name for p in ws.papers_dir.iterdir() if p.name.startswith((".stage-", ".orphan-"))], [])
            finally:
                ws.close()

    def test_ingest_defense_in_depth_manuscript_authority_follows_and_resource_kind(self) -> None:
        from litkit.db import AuthorityError

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p_pdf = _make_pdf(Path(tmp) / "p.pdf", "A regular research paper.")
                m1_pdf = _make_pdf(Path(tmp) / "m1.pdf", "Manuscript draft version 1.")
                m2_pdf = _make_pdf(Path(tmp) / "m2.pdf", "Manuscript draft version 2.")
                paper = ingest.ingest_pdf(ws, p_pdf, title="Regular Paper", actor="human")

                with self.assertRaises(AuthorityError):
                    ingest.ingest_pdf(ws, m1_pdf, title="Agent MS", kind="manuscript", actor="agent")
                with self.assertRaises(LookupError):
                    ingest.ingest_pdf(ws, m1_pdf, title="Missing Follows", kind="manuscript", follows_source_id="src-missing", actor="human")
                with self.assertRaises(ValueError):
                    ingest.ingest_pdf(ws, m1_pdf, title="Paper Follows", kind="manuscript", follows_source_id=paper["id"], actor="human")

                ms1 = ingest.ingest_pdf(ws, m1_pdf, title="MS 1", kind="manuscript", actor="human")
                ms2 = ingest.ingest_pdf(ws, m2_pdf, title="MS 2", kind="manuscript", follows_source_id=ms1["id"], actor="human")
                self.assertEqual(ms2["follows_source_id"], ms1["id"])
                dos_follows = ingest.create_manuscript_dossier(ws, "MS Dossier Follows", follows_source_id=ms1["id"], actor="human")
                self.assertEqual(dos_follows["source"]["follows_source_id"], ms1["id"])

                # Paper cannot set follows_source_id, and manuscript cannot follow an attachment
                p2_pdf = _make_pdf(Path(tmp) / "p2.pdf", "Another regular research paper.")
                with self.assertRaises(ValueError):
                    ingest.ingest_pdf(ws, p2_pdf, title="Paper Follows MS", kind="paper", follows_source_id=ms1["id"], actor="human")

                att_txt = Path(tmp) / "ms_att.txt"
                att_txt.write_text("Appendix notes for MS 1.\n", encoding="utf-8")
                ms_att = ingest.ingest_manuscript_attachment(ws, ms1["id"], att_txt, title="Appendix", actor="human")
                m3_pdf = _make_pdf(Path(tmp) / "m3.pdf", "Manuscript draft version 3.")
                with self.assertRaises(ValueError):
                    ingest.ingest_pdf(ws, m3_pdf, title="MS Follows Attachment", kind="manuscript", follows_source_id=ms_att["id"], actor="human")

                tr_path = Path(tmp) / "tr.txt"
                tr_path.write_text("P1: Hello.\n", encoding="utf-8")
                with self.assertRaises(ValueError):
                    ingest.ingest_transcript(ws, tr_path, title="Bad RK", resource_kind="bogus", actor="human")

                # Staged ingest handles regular file and dangling symlink at mdir without leaving .orphan-* behind
                s_pdf = _make_pdf(Path(tmp) / "orphan_file.pdf", "Clean paper for regular file.")
                sid_f = ingest.short_id("src", {"hash": ingest._sha256_file(s_pdf), "kind": "paper"}, length=10)
                mdir_f = ws.source_dir(sid_f, "paper")
                mdir_f.parent.mkdir(parents=True, exist_ok=True)
                mdir_f.write_text("stale file", encoding="utf-8")
                ingested_f = ingest.ingest_pdf(ws, s_pdf, title="Orphan Regular File", actor="human")
                self.assertEqual(ingested_f["id"], sid_f)
                self.assertTrue(mdir_f.is_dir() and not mdir_f.is_symlink())
                self.assertEqual([p.name for p in mdir_f.parent.iterdir() if p.name.startswith((".stage-", ".orphan-"))], [])

                mdir_sym = ws.papers_dir / "src-dangling-sym"
                mdir_sym.symlink_to(Path(tmp) / "does-not-exist")
                # Rollback restores dangling symlink
                with self.assertRaises(RuntimeError):
                    with ingest._staged_ingest_dir(ws, "src-dangling-sym", mdir_sym) as (stage_dir, swap_dir):
                        (stage_dir / "raw.md").write_text("staged", encoding="utf-8")
                        swap_dir()
                        raise RuntimeError("boom")
                self.assertTrue(mdir_sym.is_symlink())
                # Successful commit replaces dangling symlink and unlinks orphan backup cleanly
                with ingest._staged_ingest_dir(ws, "src-dangling-sym", mdir_sym) as (stage_dir, swap_dir):
                    (stage_dir / "raw.md").write_text("committed", encoding="utf-8")
                    swap_dir()
                self.assertTrue(mdir_sym.is_dir() and not mdir_sym.is_symlink())
                self.assertEqual((mdir_sym / "raw.md").read_text(encoding="utf-8"), "committed")
                self.assertEqual([p.name for p in ws.papers_dir.iterdir() if p.name.startswith((".stage-", ".orphan-"))], [])

                # add_work normalizes blank/whitespace matched_source_id to None and strips padded valid IDs
                wk_blank = sources.add_work(ws, reference_text="Blank Ref (2024)", matched_source_id="   ", actor="human")
                self.assertIsNone(wk_blank["matched_source_id"])
                wk_padded = sources.add_work(ws, reference_text="Padded Ref (2024)", matched_source_id=f" {paper['id']} ", actor="human")
                self.assertEqual(wk_padded["matched_source_id"], paper["id"])
            finally:
                ws.close()

    def test_inbox_receipt_study_creation_del_char_sanitization_and_cache_deepcopy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                # 1. Agent filing a transcript whose human upload receipt names a new study creates the study
                staged_rec = ingest.stage_upload(
                    ws,
                    b"P1: Night shifts affect recovery.\n",
                    "p1.txt",
                    kind="transcript",
                    study="Receipt Study",
                    collections=["Shift Work"],
                )
                # Cache deepcopy: mutating returned dict must not corrupt cached entry
                staged_rec["collections"].append("MUTATED")
                staged_rec["suggested_meta"]["authors"].append("Ghost")
                relisted = ingest.list_inbox(ws)
                self.assertEqual(relisted[0]["collections"], ["Shift Work"])
                self.assertEqual(relisted[0]["suggested_meta"]["authors"], [])

                filed_rec = ingest.file_inbox_item(ws, staged_rec["inbox_id"], actor="agent", model="m/1")
                self.assertEqual(filed_rec["study_name"], "Receipt Study")
                self.assertTrue(filed_rec["study_id"])

                # 2. Agent-supplied study NOT in human receipt must NOT create a new study
                staged_no_study = ingest.stage_upload(
                    ws,
                    b"P2: Morning light wakes me up.\n",
                    "p2.txt",
                    kind="transcript",
                )
                filed_no_study = ingest.file_inbox_item(
                    ws, staged_no_study["inbox_id"], study="Agent Invented Study", actor="agent", model="m/1"
                )
                self.assertIsNone(filed_no_study["study_id"])
                self.assertIsNone(
                    ws.db.conn.execute("SELECT 1 FROM studies WHERE name = ?", ("Agent Invented Study",)).fetchone()
                )

                # 3. \x7f (DEL) sanitized out of uploaded filename
                staged_del = ingest.stage_upload(
                    ws,
                    b"P3: Clean text.\n",
                    "bad\x7fname.txt",
                    kind="transcript",
                )
                self.assertNotIn("\x7f", staged_del["filename"])
                self.assertEqual(staged_del["filename"], "bad_name.txt")
            finally:
                ws.close()

    def test_transient_pdf_pool_timeout_does_not_poison_inbox_or_page_labels(self) -> None:
        from litkit.services import _pdf_extract, inbox

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws = Workspace(root / "ws")
            try:
                ws.inbox_dir.mkdir(parents=True, exist_ok=True)
                pdf = ws.inbox_dir / "transient.pdf"
                make_pdf(pdf, ["Transient Test Paper\n\nBody text here."])

                with mock.patch.object(ingest, "_run_pdf_worker", side_effect=TimeoutError("PDF worker pool busy")):
                    items = inbox.list_inbox(ws, include_manuscripts=False)
                self.assertEqual(len(items), 1)
                self.assertTrue(items[0]["unreadable"])
                receipt_path = inbox._receipt_path(ws, pdf)
                if receipt_path.exists():
                    receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
                    self.assertNotIn("unreadable", receipt)

                items2 = inbox.list_inbox(ws, include_manuscripts=False)
                self.assertEqual(len(items2), 1)
                self.assertFalse(items2[0]["unreadable"])

                src_pdf = root / "lbl-paper.pdf"
                make_pdf(src_pdf, ["Label Paper\n\nPage one content."])
                src = ingest.ingest_pdf(ws, src_pdf, title="Label Paper", slug="lbl-paper", actor="human")
                with ws.db.transaction(actor="human", record_revision=False) as tx:
                    tx.conn.execute("UPDATE sources SET page_labels_json = NULL WHERE id = ?", (src["id"],))
                with mock.patch.object(ingest, "_run_pdf_worker", side_effect=TimeoutError("PDF worker pool busy")):
                    _pdf_extract.ensure_source_page_labels(ws, src["id"])
                row = ws.db.conn.execute("SELECT page_labels_json FROM sources WHERE id = ?", (src["id"],)).fetchone()
                self.assertIsNone(row["page_labels_json"])
            finally:
                ws.close()


if __name__ == "__main__":
    unittest.main()

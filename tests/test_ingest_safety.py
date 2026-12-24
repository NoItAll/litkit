"""Wave 1 audit regression tests: U7-1 dossier collision, B1-1 ingest concurrency, S1-1/B1-2/S1-5/S1-6/S1-8 PDF safety."""
from __future__ import annotations

import concurrent.futures
import tempfile
import threading
import time
import unittest
import zlib
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

from litkit import cleanup, grounding
from litkit.api.human_app import create_human_app
from litkit.services import Workspace, citations, ingest, reviews, sources


def _make_pdf(path: Path, text: str) -> Path:
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), text, fontsize=11)
    doc.save(str(path))
    doc.close()
    return path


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
    stream_plain = b"BT /F1 4 Tf 10 780 Td 0 TL\n" + (chunk * repeat_lines) + b"\nET\n"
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


class TestWave1DossierCollision(unittest.TestCase):
    """U7-1: Dossiers sharing a title with an existing literature review must never collide on read/write/delete."""

    def test_u7_1_same_titled_dossiers_with_existing_review_never_collide(self) -> None:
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


class TestWave1IngestConcurrency(unittest.TestCase):
    """B1-1: Concurrent duplicate ingests must never delete committed files or raise raw IntegrityError."""

    def test_b1_1_concurrent_same_pdf_preserves_winner_files(self) -> None:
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

    def test_b1_1_concurrent_same_transcript_and_attachments(self) -> None:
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

    def test_b1_1_concurrent_different_pdfs_same_title_get_distinct_slugs(self) -> None:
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

    def test_b1_1_preexisting_dir_not_deleted_on_db_error(self) -> None:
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


class TestWave1HostilePdfSafety(unittest.TestCase):
    """S1-1, B1-2, S1-5, S1-6, S1-8: Regex DoS, PDF bomb timeout, memory cap, inbox unreadable persistence, damaged/0-page PDFs."""

    def test_s1_1_cleanup_and_sanitize_gfm_linear_time(self) -> None:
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

    def test_b1_2_nested_xobject_bomb_times_out_without_blocking_other_threads(self) -> None:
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

    def test_s1_5_memory_or_text_cap_and_inbox_unreadable_persistence(self) -> None:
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

    def test_s1_6_damaged_pdf_and_s1_8_zero_page_pdf(self) -> None:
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
        import pymupdf

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf_path = Path(tmp) / "rotated90.pdf"
                doc = pymupdf.open()
                page = doc.new_page(width=612, height=792)
                page.insert_text((72, 120), "Rotated passage gamma-42 verified here.", fontsize=12)
                page.set_rotation(90)
                doc.save(str(pdf_path))
                doc.close()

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
        import pymupdf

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
                scan_pdf = Path(tmp) / "scanned.pdf"
                pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 20, 20), 0)
                pix.set_rect(pix.irect, (200, 200, 200))
                doc = pymupdf.open()
                pg = doc.new_page(width=612, height=792)
                pg.insert_image(pymupdf.Rect(72, 72, 272, 272), stream=pix.tobytes("png"))
                doc.save(str(scan_pdf))
                doc.close()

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


if __name__ == "__main__":
    unittest.main()

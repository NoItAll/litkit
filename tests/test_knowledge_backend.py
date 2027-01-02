"""Wave 2B audit regression tests: Ingestion, Grounding, Citations, Venues, Search & Knowledge Backend."""
from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from litkit import anchor, docling_md
from litkit.db import AuthorityError
from litkit.services import (
    Workspace,
    citations,
    coding,
    ingest,
    knowledge,
    notes_chats,
    proposals,
    reviews,
    search,
    sources,
    venues as venues_svc,
)
from tests._pdf_helpers import make_pdf


def _make_pdf(path: Path, pages: str | list[str], *, rotate: int = 0) -> Path:
    return make_pdf(path, pages, rotate=rotate)


class TestIngestAndGrounding(unittest.TestCase):
    def test_docling_branch_runs_cleanup_pages(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(
                    Path(tmp) / "docling_clean.pdf",
                    "We tested doses of 10-\n20 mg using data-\ndriven methods.\n"
                    "Our data-driven findings were robust.",
                )
                fake_chunks = [
                    {
                        "text": "We tested doses of 1020 mg using datadriven methods.\n\nOur ﬁndings were signiﬁcant.",
                        "regions": {},
                    }
                ]
                with mock.patch.object(docling_md, "pages", return_value=(fake_chunks, {"name": "docling"})):
                    src = ingest.ingest_pdf(ws, pdf, title="Docling Cleanup", actor="human")
                raw_md = (ws.papers_dir / src["id"] / "raw.md").read_text(encoding="utf-8")
                self.assertIn("10-20 mg", raw_md)
                self.assertIn("data-driven", raw_md)
                self.assertIn("findings", raw_md)
                self.assertIn("significant", raw_md)
                self.assertNotIn("ﬁ", raw_md)
                hits = search.search_workspace(ws, "findings", lexical=True)["hits"]
                self.assertTrue(any(h["source_id"] == src["id"] for h in hits))
            finally:
                ws.close()

    def test_hyphenated_line_break_quote_verification(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(
                    Path(tmp) / "hyph.pdf",
                    "The intervention produced a significant improvement of workflow using a data-driven protocol.",
                )
                src = ingest.ingest_pdf(ws, pdf, title="Hyphen Paper", actor="human")
                q1 = knowledge.add_quote(
                    ws, src["id"], "significant improve- ment of workflow", page=1, actor="human"
                )
                self.assertEqual(q1["text"], "significant improvement of workflow")
                q2 = knowledge.add_quote(
                    ws, src["id"], "using a data- driven protocol", page=1, actor="human"
                )
                self.assertEqual(q2["text"], "using a data-driven protocol")
                q3 = knowledge.add_quote(
                    ws, src["id"], "significant improve- ment of workflow using a data- driven protocol",
                    page=1, actor="human",
                )
                self.assertEqual(q3["text"], "significant improvement of workflow using a data-driven protocol")
            finally:
                ws.close()

    def test_repeated_passage_distinct_ids_by_place(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                tr_path = Path(tmp) / "interview.txt"
                tr_path.write_text(
                    "I: Do you like the schedule?\n"
                    "P1: Yes, definitely, I like it.\n"
                    "I: Any issues?\n"
                    "P1: Not really.\n"
                    "I: And you, P2?\n"
                    "P2: Yes, definitely, I like it.\n",
                    encoding="utf-8",
                )
                tr = ingest.ingest_transcript(ws, tr_path, title="Repeat Interview", actor="human")
                q_p1 = knowledge.add_quote(ws, tr["id"], "Yes, definitely, I like it.", lines=[2, 2], speaker="P1", actor="human")
                q_p2 = knowledge.add_quote(ws, tr["id"], "Yes, definitely, I like it.", lines=[6, 6], speaker="P2", actor="human")
                self.assertNotEqual(q_p1["id"], q_p2["id"])
                self.assertEqual(q_p1["speaker"], "P1")
                self.assertEqual(q_p2["speaker"], "P2")
                self.assertEqual(q_p1["locator"], "l2")
                self.assertEqual(q_p2["locator"], "l6")

                # Coding P2 lands on P2's quote, not P1's
                cb = coding.create_codebook(ws, "Interviews", actor="human")
                node = coding.add_code_node(ws, cb["id"], "Positive", actor="human")
                coding.assign_code(ws, cb["id"], q_p2["id"], node["id"], actor="human")
                det = coding.get_codebook(ws, cb["id"])
                self.assertEqual(det["assignments"][0]["quote_id"], q_p2["id"])

                # PDF repeated text on page 1 and page 3
                pdf = _make_pdf(
                    Path(tmp) / "rep.pdf",
                    [
                        "Page one states: Error rates fell significantly across cohorts.",
                        "Page two has unrelated discussion about staffing levels.",
                        "Page three repeats: Error rates fell significantly across cohorts.",
                    ],
                )
                src = ingest.ingest_pdf(ws, pdf, title="Repeat PDF", actor="human")
                qp1 = knowledge.add_quote(ws, src["id"], "Error rates fell significantly across cohorts.", page=1, actor="human")
                qp3 = knowledge.add_quote(ws, src["id"], "Error rates fell significantly across cohorts.", page=3, actor="human")
                self.assertNotEqual(qp1["id"], qp3["id"])
                self.assertEqual(qp1["page"], 1)
                self.assertEqual(qp3["page"], 3)
            finally:
                ws.close()

    def test_grounding_place_derivation_and_min_length(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(
                    Path(tmp) / "pages2.pdf",
                    [
                        "Introduction page with the common word and generic background sentences.",
                        "Second page reports that mortality dropped by forty percent in the trial.",
                    ],
                )
                src = ingest.ingest_pdf(ws, pdf, title="Two Page Study", actor="human")

                # B1-10 / B2-6: wrong page (page=1 or page=99) corrected to actual page 2
                q_wrong = knowledge.add_quote(
                    ws, src["id"], "mortality dropped by forty percent in the trial", page=99, actor="agent", model="m/1"
                )
                self.assertEqual(q_wrong["page"], 2)
                q_p1 = knowledge.add_quote(
                    ws, src["id"], "mortality dropped by forty percent in the trial", page=1, actor="agent", model="m/1"
                )
                self.assertEqual(q_p1["page"], 2)
                self.assertTrue(len(anchor.page_rects(ws.papers_dir / src["id"] / "source.pdf", 2, q_wrong["text"])) >= 1)
                # Page 1 should NOT get bogus highlight rects for page 2's quote
                self.assertEqual(anchor.page_rects(ws.papers_dir / src["id"] / "source.pdf", 1, q_wrong["text"]), [])

                # B1-11: single-word agent quote refused
                with self.assertRaises(ValueError):
                    knowledge.add_quote(ws, src["id"], "the", page=1, actor="agent", model="m/1")

                # Transcript wrong lines/speaker corrected to actual block
                tr_path = Path(tmp) / "t.txt"
                tr_path.write_text("Anna: Short.\nBen: Night shifts made recovery much harder for our ward.\nAnna: Indeed.\n", encoding="utf-8")
                tr = ingest.ingest_transcript(ws, tr_path, title="Ward Interview", actor="human")
                q_tr = knowledge.add_quote(
                    ws, tr["id"], "Night shifts made recovery much harder",
                    lines=[999], speaker="Dr. Evil", actor="agent", model="m/1",
                )
                self.assertEqual(q_tr["speaker"], "Ben")
                self.assertEqual(q_tr["locator"], "l2")

                # Whole short transcript turn is allowed as an exception
                q_short_turn = knowledge.add_quote(ws, tr["id"], "Short.", actor="agent", model="m/1")
                self.assertEqual(q_short_turn["speaker"], "Anna")
            finally:
                ws.close()

    def test_rotated_page_words_and_rects(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(
                    Path(tmp) / "rot90.pdf",
                    "Table 1 Outcomes of sleep trial across hospital departments",
                    rotate=90,
                )
                src = ingest.ingest_pdf(ws, pdf, title="Rotated Paper", actor="human")
                wdata = ingest.get_page_words(ws, src["id"], 1)
                self.assertEqual(wdata["width"], 792.0)
                self.assertEqual(wdata["height"], 612.0)
                table_word = next(w for w in wdata["words"] if w[4] == "Table")
                # Under 90-degree rotation of (72, 60..75) on 612x792 -> x near right edge (>0.85), y near top (<0.2)
                self.assertGreater(table_word[0], 0.85)
                self.assertLess(table_word[1], 0.2)
                rects = anchor.page_rects(pdf, 1, "Table 1 Outcomes of sleep trial")
                self.assertTrue(rects)
                self.assertGreater(rects[0][0], 0.85)
                self.assertLess(rects[0][1], 0.2)
            finally:
                ws.close()

    def test_ingest_encoding_long_filename_and_attachment_fixes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                # S1-14 & B1-24: long non-Latin filename stages without OSError and keeps manuscript receipt
                long_zh = ("中" * 130) + ".pdf"
                pdf_bytes = _make_pdf(Path(tmp) / "ms_src.pdf", "Confidential manuscript draft text.").read_bytes()
                staged = ingest.stage_upload(ws, pdf_bytes, long_zh, kind="manuscript")
                self.assertEqual(staged["kind"], "manuscript")
                self.assertEqual(ingest.list_inbox(ws, include_manuscripts=False), [])

                # B1-18: CP1252 txt + CP1252 semicolon CSV manuscript attachments decode cleanly
                dos = ingest.create_manuscript_dossier(ws, "German Thesis", actor="human")
                cp_txt = Path(tmp) / "draft_cp1252.txt"
                cp_txt.write_bytes("Einleitung: Größe und Müller (2020) zeigten Verbesserungen.\n".encode("cp1252"))
                ingest.attach_manuscript_body(ws, dos["source"]["id"], cp_txt, actor="human")
                raw_ms = (ws.source_dir(dos["source"]["id"], "manuscript") / "raw.md").read_text(encoding="utf-8")
                self.assertIn("Größe", raw_ms)
                self.assertIn("Müller (2020)", raw_ms)

                cp_csv = Path(tmp) / "data_de.csv"
                cp_csv.write_bytes("Teilnehmer;Größe;Wert\nP1;groß;42\n".encode("cp1252"))
                att_csv = ingest.ingest_manuscript_attachment(ws, dos["source"]["id"], cp_csv, title="Data", resource_kind="table", actor="human")
                csv_md = (ws.source_dir(att_csv["id"], "manuscript") / "raw.md").read_text(encoding="utf-8")
                self.assertIn("| Teilnehmer | Größe | Wert |", csv_md)
                self.assertIn("| P1 | groß | 42 |", csv_md)

                # B1-25: replacing manuscript body expires confirmed findings whose quote disappeared
                ef_vanish = reviews.record_eval_finding(
                    ws,
                    dos["evaluation_id"],
                    category="own_results",
                    verdict_kind="overstated",
                    payload={"claim_quote": "Größe und Müller (2020) zeigten Verbesserungen"},
                    ai_comment="Check claim",
                    actor="agent",
                )
                reviews.check_eval_finding(ws, ef_vanish["id"], "confirm", comment="Confirmed")
                new_body = Path(tmp) / "draft_v2.txt"
                new_body.write_text("Completely rewritten chapter without the previous sentence.\n", encoding="utf-8")
                ingest.attach_manuscript_body(ws, dos["source"]["id"], new_body, actor="human")
                after_ef = ws.db.conn.execute("SELECT check_state FROM evaluation_findings WHERE id = ?", (ef_vanish["id"],)).fetchone()
                self.assertEqual(after_ef["check_state"], "expired")

                # B1-21: transcript speaker formats (timestamps, Otter, WebVTT, single 2-word, NFC, non-speaker prose, manuscript attachment)
                tr_mix = Path(tmp) / "mix.txt"
                tr_mix.write_text(
                    "Interviewer (00:00:05): How did shifts go?\n"
                    "Patient A.: It was exhausting.\n"
                    "Reason: Too many consecutive nights.\n"
                    "Frage: Warum?\n"
                    "Zoe\u0308 (00:00:18): I agree completely.\n"
                    "Interviewer (00:00:25): Thank you.\n",
                    encoding="utf-8",
                )
                tr = ingest.ingest_transcript(ws, tr_mix, title="Mixed Formats", actor="human")
                sp_set = {
                    r["speaker"]
                    for r in ws.db.conn.execute("SELECT speaker FROM source_blocks WHERE source_id = ?", (tr["id"],)).fetchall()
                    if r["speaker"]
                }
                self.assertIn("Interviewer", sp_set)
                self.assertIn("Patient A.", sp_set)
                self.assertIn("Zoë", sp_set)
                self.assertNotIn("Reason", sp_set)
                self.assertNotIn("Frage", sp_set)

                otter_p = Path(tmp) / "otter.txt"
                otter_p.write_text("Alice Smith  0:05\nHello there.\nBob Jones  0:12\nHi Alice.\n", encoding="utf-8")
                tr_ot = ingest.ingest_transcript(ws, otter_p, title="Otter Export", actor="human")
                ot_sp = {r["speaker"] for r in ws.db.conn.execute("SELECT speaker FROM source_blocks WHERE source_id = ?", (tr_ot["id"],)).fetchall() if r["speaker"]}
                self.assertEqual(ot_sp, {"Alice Smith", "Bob Jones"})

                vtt_p = Path(tmp) / "vtt.txt"
                vtt_p.write_text("WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Alice>Hello there.\n\n00:00:05.000 --> 00:00:08.000\n<v Bob>Hi Alice.\n", encoding="utf-8")
                tr_vtt = ingest.ingest_transcript(ws, vtt_p, title="VTT Export", actor="human")
                vtt_sp = {r["speaker"] for r in ws.db.conn.execute("SELECT speaker FROM source_blocks WHERE source_id = ?", (tr_vtt["id"],)).fetchall() if r["speaker"]}
                self.assertEqual(vtt_sp, {"Alice", "Bob"})

                # Manuscript transcript attachment also parses speakers
                ms_att_tr = ingest.ingest_manuscript_attachment(ws, dos["source"]["id"], tr_mix, title="Interview", resource_kind="transcript", actor="human")
                ms_sp = {r["speaker"] for r in ws.db.conn.execute("SELECT speaker FROM source_blocks WHERE source_id = ?", (ms_att_tr["id"],)).fetchall() if r["speaker"]}
                self.assertIn("Interviewer", ms_sp)

                # B1-27: lines starting with '#' preserved in pypdfium2 blocks & search
                hash_pdf = _make_pdf(
                    Path(tmp) / "hashtag.pdf",
                    "#BlackLivesMatter was used by 47 million users in our dataset.\n\n# participants = 120 in cohort A.",
                )
                with mock.patch.dict(os.environ, {"LITKIT_EXTRACTOR": "pypdfium2"}):
                    h_src = ingest.ingest_pdf(ws, hash_pdf, title="Hashtag Study", actor="human")
                blks = [r["text"] for r in ws.db.conn.execute("SELECT text FROM source_blocks WHERE source_id = ?", (h_src["id"],)).fetchall()]
                self.assertTrue(any("#BlackLivesMatter" in b for b in blks), blks)
                self.assertTrue(any("# participants = 120" in b for b in blks), blks)
                shits = search.search_workspace(ws, "BlackLivesMatter", lexical=True)["hits"]
                self.assertTrue(any(h["source_id"] == h_src["id"] for h in shits))
            finally:
                ws.close()

    def test_page1_heuristic_year_title_authors_and_slug(self) -> None:
        # B1-13: arXiv IDs, received vs accepted, citations vs copyright, title year
        m1 = ingest.extract_page1_heuristic("arXiv:2010.11929v2 [cs.CV] 3 Jun 2021\nAn Image Is Worth 16x16 Words\nAlexey Dosovitskiy")
        self.assertEqual(m1["year"], 2021)

        m2 = ingest.extract_page1_heuristic("Sleep Study\nReceived 12 March 2019, Accepted 4 January 2021\nAlice Smith")
        self.assertEqual(m2["year"], 2021)

        m3 = ingest.extract_page1_heuristic("Job Strain Review\nPrior work (Karasek, 1979) examined demands.\n© 2022 Elsevier")
        self.assertEqual(m3["year"], 2022)

        m4 = ingest.extract_page1_heuristic("The 1918 Influenza Pandemic Revisited\nAlice Smith\nPublished 2020")
        self.assertEqual(m4["year"], 2020)

        # B1-14: permission note skipped, Elsevier header skipped, two-line title joined, Unicode + particles + und + ·
        m5 = ingest.extract_page1_heuristic(
            "Provided proper attribution is provided, Google hereby grants permission to reproduce this paper.\n"
            "Attention Is All You Need\n"
            "Łukasz Kaiser, Željko Kovačević, Anna van der Berg, Mary Jones\n"
            "2017"
        )
        self.assertEqual(m5["title"], "Attention Is All You Need")
        self.assertEqual(m5["authors"], ["Łukasz Kaiser", "Željko Kovačević", "Anna van der Berg", "Mary Jones"])

        m6 = ingest.extract_page1_heuristic(
            "Journal of Sleep Research 41 (2021) 101234\n"
            "Long-term circadian disruption in night-shift\n"
            "hospital nurses across European clinics\n"
            "Jürgen Müller und Käthe Groß\n"
            "Abstract\nWe studied nurses."
        )
        self.assertEqual(m6["title"], "Long-term circadian disruption in night-shift hospital nurses across European clinics")
        self.assertEqual(m6["authors"], ["Jürgen Müller", "Käthe Groß"])

        m7 = ingest.extract_page1_heuristic("Clinic Trial\nAlice Smith · Bob Jones\n2023")
        self.assertEqual(m7["authors"], ["Alice Smith", "Bob Jones"])

        # Slug skips trailing single initial "Smith J"
        self.assertTrue(sources.make_default_slug("Clinical Trial", ["Smith J"], 2020).startswith("smith-2020-"))


class TestVenuesCitationsSearchAndKnowledge(unittest.TestCase):
    def test_venues_normalization_and_title_filtering(self) -> None:
        # B1-7: word boundaries on "In" and "p"
        self.assertEqual(venues_svc.normalize_venue("International Journal of Nursing Studies"), "International Journal of Nursing Studies")
        self.assertEqual(venues_svc.normalize_venue("Information Systems Research"), "Information Systems Research")
        self.assertEqual(venues_svc.normalize_venue("Intelligence"), "Intelligence")
        self.assertEqual(venues_svc.normalize_venue("Injury"), "Injury")
        self.assertEqual(venues_svc.normalize_venue("Sleep 41"), "Sleep 41")
        self.assertEqual(venues_svc.normalize_venue("In: Journal of Sleep Research, pp. 10-20"), "Journal of Sleep Research")

        # B1-12: sister journals & workshops are NOT collapsed; unrelated conference titles don't match AAAI/SIGMOD
        self.assertEqual(venues_svc.normalize_venue("The Lancet Psychiatry"), "The Lancet Psychiatry")
        self.assertEqual(venues_svc.normalize_venue("JAMA Network Open"), "JAMA Network Open")
        self.assertEqual(venues_svc.normalize_venue("BMJ Open"), "BMJ Open")
        self.assertEqual(venues_svc.normalize_venue("NeurIPS Workshop on Safe AI"), "NeurIPS Workshop on Safe AI")
        self.assertEqual(
            venues_svc.normalize_venue("International Conference on Artificial Intelligence in Education"),
            "International Conference on Artificial Intelligence in Education",
        )
        self.assertEqual(
            venues_svc.normalize_venue("Strategic Management of Data Assets"),
            "Strategic Management of Data Assets",
        )

        # B1-12: words in paper titles are NOT taken as venues
        self.assertEqual(venues_svc.extract_venue_from_text("Deep learning for CHI, a therapy\nAlice Smith\nAbstract")[0], "")
        self.assertEqual(
            venues_svc.extract_venue_from_text("Uncertainty in Artificial Intelligence: a survey for clinicians\nBob Jones\nAbstract")[0],
            "",
        )
        self.assertEqual(venues_svc.extract_venue_from_text("Why NIPS changed its name\nCarol Lee\nAbstract")[0], "")

        # B1-7: standardize_workspace_venues restores damaged rows from venue_raw
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                src = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "v.pdf", "Nursing Study\n2023"), title="Nursing Study", actor="human")
                with ws.db.transaction(actor="human", record_revision=False) as tx:
                    tx.update_row(
                        "sources",
                        {"id": src["id"]},
                        {"venue": "ternational Journal of Nursing Studies", "venue_raw": "International Journal of Nursing Studies"},
                    )
                res = sources.standardize_workspace_venues(ws, actor="human")
                self.assertEqual(res["updated_count"], 1)
                self.assertEqual(sources.get_source(ws, src["id"])["venue"], "International Journal of Nursing Studies")
            finally:
                ws.close()

    def test_citation_extraction_and_matching(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p_sj = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "sj.pdf", "Sleep Consolidation in Nurses\nAlice Smith, Bob Jones\n2020\nSleep improves long term memory retention across clinical wards in Ohio."),
                    title="Sleep Consolidation in Nurses",
                    authors=["Alice Smith", "Bob Jones"],
                    year=2020,
                    actor="human",
                )
                p_sl = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "sl.pdf", "Fatigue Metrics in Pilots\nAlice Smith, Carol Lee\n2020\nFatigue degrades reaction times."),
                    title="Fatigue Metrics in Pilots",
                    authors=["Alice Smith", "Carol Lee"],
                    year=2020,
                    actor="human",
                )
                p_kov = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "kov.pdf", "Balkan Sleep Cohort\nŽeljko Kovačević\n2019\nCohort data."),
                    title="Balkan Sleep Cohort",
                    authors=["Željko Kovačević"],
                    year=2019,
                    actor="human",
                )
                p_sah = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "sah.pdf", "Turkish Shift Work\nElif Şahin, Can Yılmaz\n2020\nShift data."),
                    title="Turkish Shift Work",
                    authors=["Elif Şahin", "Can Yılmaz"],
                    year=2020,
                    actor="human",
                )
                p_luk = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "luk.pdf", "Polish Recall Trial\nPiotr Łukaszewski\n2018\nRecall data."),
                    title="Polish Recall Trial",
                    authors=["Piotr Łukaszewski"],
                    year=2018,
                    actor="human",
                )
                # B1-9: same first author + year, completely different title must NOT match
                ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "wang_sleep.pdf", "Sleep loss and attention\nWei Wang\n2020\nAttention study."),
                    title="Sleep loss and attention",
                    authors=["Wei Wang"],
                    year=2020,
                    actor="human",
                )
                lib = citations._load_library_index(ws)
                self.assertIsNone(
                    citations._match_library_source(
                        "wang-2020",
                        {"authors": ["Wei Wang"], "year": 2020, "title": "Protein folding with transformers", "doi": ""},
                        lib,
                    )
                )

                # B1-8, B1-15, B1-16, B1-17 combined in hard-wrapped .txt manuscript
                ms_txt = Path(tmp) / "wrapped.txt"
                ms_txt.write_text(
                    "Introduction\n\n"
                    "Prior work (Smith\n"
                    "and Lee, 2020) measured pilot fatigue, while (Smith & Jones, 2020) stated\n"
                    '"[s]leep improves long term memory [...] across clinical wards [in Ohio]".\n'
                    "Also Kovačević (2019), Şahin and Yılmaz (2020), and Łukaszewski (2018) agreed.\n"
                    "Furthermore, Smith et al. (2020) and Wang (2020) reported a decline of 12%.\n\n"
                    "References\n\n"
                    "Smith, A., & Jones, B. (2020). Sleep Consolidation in Nurses. Journal of\n"
                    "Education, 3, 1-9.\n\n"
                    "Smith, A., & Lee, C. (2020). Fatigue Metrics in Pilots. Aviation Review, 5, 10-20.\n\n"
                    "Kovačević, Ž. (2019). Balkan Sleep Cohort. Regional Medicine, 2, 1-8.\n\n"
                    "Şahin, E., & Yılmaz, C. (2020). Turkish Shift Work. Occupational Health, 4, 12-19.\n\n"
                    "Łukaszewski, P. (2018). Polish Recall Trial. Memory Studies, 9, 44-50.\n\n"
                    "Wang, W. (2020). Protein folding with transformers. arXiv:2010.11929.\n",
                    encoding="utf-8",
                )
                dos = ingest.create_manuscript_dossier(ws, "Wrapped Essay", actor="human")
                ingest.attach_manuscript_body(ws, dos["source"]["id"], ms_txt, actor="human")
                inv = citations.list_manuscript_citations(ws, dos["source"]["id"])

                # B1-8: Both Smith & Jones and Smith & Lee resolved distinctly; no uncited bib_only
                self.assertEqual(inv["summary"]["bib_only_count"], 0, inv["anomalies"])
                matched_ids = {o["matched_source_id"] for o in inv["occurrences"] if o["matched_source_id"]}
                self.assertEqual(matched_ids, {p_sj["id"], p_sl["id"], p_kov["id"], p_sah["id"], p_luk["id"]})

                # B1-16: scholarly quotation edits recognized as exact (not mismatch)
                sj_occ = next(o for o in inv["occurrences"] if o["matched_source_id"] == p_sj["id"])
                self.assertEqual(sj_occ["quote_match"], "exact")

                # B1-17: sentence NOT truncated after "et al."
                wang_occ = next(o for o in inv["occurrences"] if o["ref_key"] == "wang-2020")
                self.assertIn("Smith et al. (2020) and Wang (2020)", wang_occ["citing_text"])
                # B1-9: Wang's protein folding ref NOT matched to Wang's sleep loss paper
                self.assertIsNone(wang_occ["matched_source_id"])
            finally:
                ws.close()

    def test_search_and_refinements(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = make_pdf(
                    Path(tmp) / "search_doc.pdf",
                    [
                        {
                            "items": [
                                (72, 72, "The knight shift caused a signi\ufb01cant improve-", 11, False),
                                (72, 88, "ment in work\ufb02ow across of\ufb01ces.", 11, False),
                            ]
                        }
                    ],
                )
                src = ingest.ingest_pdf(ws, pdf, title="Old title about penguins", actor="human")

                # B1-19: search_source finds ligatures and hyphen-broken words
                self.assertGreaterEqual(ingest.search_source(ws, src["id"], "improvement")["total"], 1)
                self.assertGreaterEqual(ingest.search_source(ws, src["id"], "significant")["total"], 1)
                self.assertGreaterEqual(ingest.search_source(ws, src["id"], "offices")["total"], 1)

                # B1-22: accepted refinement text can be quoted verbatim AND found in search_source
                blk = ws.db.conn.execute("SELECT block_id, text FROM source_blocks WHERE source_id = ? LIMIT 1", (src["id"],)).fetchone()
                prop = proposals.create_proposal(
                    ws,
                    kind="refinement",
                    target_type="source_block",
                    target_id=f"{src['id']}:{blk['block_id']}",
                    after={"new_text": blk["text"].replace("knight shift", "night shift")},
                    actor="agent",
                    model="m/1",
                )
                proposals.accept_proposal(ws, prop["id"], actor="human")
                q_ref = knowledge.add_quote(ws, src["id"], "The night shift caused a significant", page=1, actor="human")
                self.assertIn("night shift", q_ref["text"])
                self.assertGreaterEqual(ingest.search_source(ws, src["id"], "night shift")["total"], 1)

                # B1-29: updating title re-indexes embed_text and makes new title searchable
                sources.update_meta(ws, src["id"], title="Brand new wording walrus", actor="human")
                hits_new = search.search_workspace(ws, "walrus", lexical=True)["hits"]
                self.assertTrue(any(h["source_id"] == src["id"] for h in hits_new))
                su = ws.db.conn.execute("SELECT embed_text FROM search_units WHERE source_id = ? LIMIT 1", (src["id"],)).fetchone()
                self.assertTrue(su["embed_text"].startswith("Brand new wording walrus | "))

                # B1-28: decomposed Unicode, soft hyphens, and CJK substring search
                tr_p = Path(tmp) / "uni.txt"
                tr_p.write_text(
                    "P1: Die Prüfung zeigte signi\u00adfikante Ergebnisse.\n"
                    "P2: 研究发现夜间睡眠不足导致失误增加。\n",
                    encoding="utf-8",
                )
                tr = ingest.ingest_transcript(ws, tr_p, title="Unicode Transcript", actor="human")
                self.assertGreaterEqual(len(search.search_workspace(ws, "Pru\u0308fung", lexical=True)["hits"]), 1)
                self.assertGreaterEqual(len(search.search_workspace(ws, "signifikante", lexical=True)["hits"]), 1)
                self.assertGreaterEqual(len(search.search_workspace(ws, "睡眠不足", lexical=True)["hits"]), 1)
                self.assertGreaterEqual(ingest.search_source(ws, tr["id"], "Pru\u0308fung")["total"], 1)
            finally:
                ws.close()

    def test_delete_source_plan_and_basis_flagging(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Alpha study showed 35% gain across nurses."), title="Alpha", actor="human")
                p2 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p2.pdf", "Beta study confirmed 20% gain across wards."), title="Beta", actor="human")
                q1 = knowledge.add_quote(ws, p1["id"], "Alpha study showed 35% gain across nurses.", page=1, actor="human")
                q2 = knowledge.add_quote(ws, p2["id"], "Beta study confirmed 20% gain across wards.", page=1, actor="human")
                fn1 = knowledge.create_item(ws, kind="finding", statement="Alpha gain.", source_id=p1["id"], quote_ids=[q1["id"]], actor="human")
                sf_quote = knowledge.create_item(ws, kind="synthesized", statement="Synth by quote.", quote_ids=[q1["id"], q2["id"]], actor="human")
                sf_rel = knowledge.create_item(ws, kind="synthesized", statement="Synth by link.", supports=[fn1["id"]], actor="human")

                plan = sources.delete_source_plan(ws, p1["id"])
                aff_ids = {c["id"] for c in plan["affected_claims"]}
                self.assertEqual(aff_ids, {sf_quote["id"], sf_rel["id"]})
                self.assertEqual(plan["affected_claims_count"], 2)

                sources.delete_source(ws, p1["id"], delete_item_ids=[fn1["id"]], actor="human")
                sf_q_after = knowledge.get_item(ws, sf_quote["id"])
                sf_r_after = knowledge.get_item(ws, sf_rel["id"])
                self.assertEqual(sf_q_after["effective_check_state"], "objection")
                self.assertEqual(sf_r_after["effective_check_state"], "objection")
                self.assertTrue(any(o["who"] == "basis" and "deleted" in o["why"] for o in sf_q_after["objections"]))
                self.assertTrue(any(o["who"] == "basis" and "deleted" in o["why"] for o in sf_r_after["objections"]))
            finally:
                ws.close()

    def test_list_items_batched_sql_no_n_plus_1(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                lines = [f"Finding number {i} showed {10 + i} percent improvement in ward {i}." for i in range(50)]
                pdf = _make_pdf(Path(tmp) / "many.pdf", ["\n".join(lines[:25]), "\n".join(lines[25:])])
                src = ingest.ingest_pdf(ws, pdf, title="Many Findings", actor="human")
                for i, ln in enumerate(lines):
                    q = knowledge.add_quote(ws, src["id"], ln, page=(1 if i < 25 else 2), actor="human")
                    knowledge.create_item(ws, kind="finding", statement=f"Claim {i}: {ln}", source_id=src["id"], quote_ids=[q["id"]], actor="human")

                sql_count = 0

                def _tracer(_sql: str) -> None:
                    nonlocal sql_count
                    sql_count += 1

                ws.db.conn.set_trace_callback(_tracer)
                try:
                    items = knowledge.list_items(ws)
                finally:
                    ws.db.conn.set_trace_callback(None)
                self.assertEqual(len(items), 50)
                # Batched hydration uses O(1) queries (<= 10), never O(N) (~250+)
                self.assertLessEqual(sql_count, 10, f"Expected batched SQL <= 10, got {sql_count}")
            finally:
                ws.close()

    def test_knowledge_rejected_quote_and_stale_check_guards(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(
                    Path(tmp) / "k.pdf",
                    "Sleep improves recall in adult learners significantly.\n"
                    "Naps reduce fatigue across shift nurses reliably.\n"
                    "Caffeine disrupts recovery after night shifts.",
                )
                src = ingest.ingest_pdf(ws, pdf, title="Knowledge Paper", actor="human")
                q1 = knowledge.add_quote(ws, src["id"], "Sleep improves recall in adult learners significantly.", page=1, actor="agent", model="m/1")
                q2 = knowledge.add_quote(ws, src["id"], "Naps reduce fatigue across shift nurses reliably.", page=1, actor="agent", model="m/1")
                q3 = knowledge.add_quote(ws, src["id"], "Caffeine disrupts recovery after night shifts.", page=1, actor="agent", model="m/1")

                # S2-3 / B2-22: agent cannot attach a rejected passage to a claim
                knowledge.check_quote(ws, q3["id"], "reject", note="not relevant")
                with self.assertRaises(AuthorityError):
                    knowledge.create_item(ws, kind="finding", statement="Caffeine bad.", source_id=src["id"], quote_ids=[q3["id"]], actor="agent", model="m/1")

                # S2-4 / B2-9: check_item expected_sig rejects stale check after concurrent agent edit
                fn1 = knowledge.create_item(ws, kind="finding", statement="Sleep improves recall.", source_id=src["id"], quote_ids=[q1["id"]], actor="agent", model="m/1")
                stale_sig = fn1["current_sig"]
                knowledge.update_item(ws, fn1["id"], {"statement": "Sleep triples recall."}, actor="agent", model="m/1")
                with self.assertRaises(knowledge.StaleCheckError):
                    knowledge.check_item(ws, fn1["id"], "accept", expected_sig=stale_sig, actor="human")
                fresh = knowledge.get_item(ws, fn1["id"])
                checked = knowledge.check_item(ws, fn1["id"], "accept", expected_sig=fresh["current_sig"], actor="human")
                self.assertEqual(checked["effective_check_state"], "checked")

                # S2-5: agent drop_item creates proposal when a user note cites [[item_id]]
                fn_note = knowledge.create_item(ws, kind="finding", statement="Naps reduce fatigue.", source_id=src["id"], quote_ids=[q2["id"]], actor="agent", model="m/1")
                notes_chats.upsert_note(ws, "my-note", title="My Note", body_md=f"See [[{fn_note['id']}]] for evidence.", actor="human")
                drop_res = knowledge.drop_item(ws, fn_note["id"], reason="cleanup", actor="agent", model="m/1")
                self.assertTrue(drop_res["proposed"])
                self.assertIsNotNone(knowledge.get_item(ws, fn_note["id"]))

                # B2-20: editing a claim statement allows creating original wording again
                fn_orig = knowledge.create_item(ws, kind="finding", statement="Original claim wording.", source_id=src["id"], quote_ids=[q1["id"]], actor="human")
                knowledge.update_item(ws, fn_orig["id"], {"statement": "Edited claim wording."}, actor="human")
                fn_recreated = knowledge.create_item(ws, kind="finding", statement="Original claim wording.", source_id=src["id"], quote_ids=[q1["id"]], actor="human")
                self.assertNotEqual(fn_recreated["id"], fn_orig["id"])

                # B2-21: human linking/unlinking a supporting claim on a checked synthesis keeps it checked (✓)
                synth = knowledge.create_item(ws, kind="synthesized", statement="Sleep helps overall.", supports=[fn1["id"]], actor="human")
                self.assertEqual(synth["effective_check_state"], "checked")
                knowledge.link_items(ws, synth["id"], "supports", fn_note["id"], actor="human")
                self.assertEqual(knowledge.get_item(ws, synth["id"])["effective_check_state"], "checked")
                knowledge.unlink_items(ws, synth["id"], "supports", fn_note["id"], actor="human")
                self.assertEqual(knowledge.get_item(ws, synth["id"])["effective_check_state"], "checked")

                # B2-25: retract_item(retracted=False) un-retracts claim & settles retraction basis objection
                knowledge.retract_item(ws, fn1["id"], "mistake", actor="human")
                self.assertTrue(knowledge.get_item(ws, fn1["id"])["retracted"])
                self.assertEqual(knowledge.get_item(ws, synth["id"])["effective_check_state"], "objection")
                unret = knowledge.retract_item(ws, fn1["id"], retracted=False, actor="human")
                self.assertFalse(unret["retracted"])
                self.assertEqual(knowledge.get_item(ws, synth["id"])["effective_check_state"], "checked")
            finally:
                ws.close()

    def test_add_quote_agent_fills_empty_fields_without_mutating_human_quote(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(
                    Path(tmp) / "qfill.pdf",
                    "Sleep restriction doubled reaction errors across night nurses.\n"
                    "Recovery naps restored baseline alertness within two shifts.",
                )
                src = ingest.ingest_pdf(ws, pdf, title="Quote Fill Paper", actor="human")
                t1 = "Sleep restriction doubled reaction errors across night nurses."
                t2 = "Recovery naps restored baseline alertness within two shifts."

                q_ag = knowledge.add_quote(ws, src["id"], t1, page=1, actor="agent", model="m/1")
                self.assertEqual((q_ag["owner"], q_ag["label"], q_ag["note"]), ("agent", "", ""))
                q_ag_filled = knowledge.add_quote(
                    ws, src["id"], t1, page=1, label="limitation", note="Small ward sample.", actor="agent", model="m/1"
                )
                self.assertEqual(q_ag_filled["id"], q_ag["id"])
                self.assertEqual((q_ag_filled["label"], q_ag_filled["note"]), ("limitation", "Small ward sample."))
                # Existing non-empty fields are not overwritten by later agent calls
                q_ag_again = knowledge.add_quote(
                    ws, src["id"], t1, page=1, label="definition", note="Different note.", actor="agent", model="m/1"
                )
                self.assertEqual((q_ag_again["label"], q_ag_again["note"]), ("limitation", "Small ward sample."))

                # Human-owned quote is never mutated by agent calls
                q_hum = knowledge.add_quote(ws, src["id"], t2, page=1, actor="human")
                self.assertEqual((q_hum["owner"], q_hum["label"], q_hum["note"]), ("human", "", ""))
                q_hum_after = knowledge.add_quote(
                    ws, src["id"], t2, page=1, label="limitation", note="Agent note.", actor="agent", model="m/1"
                )
                self.assertEqual(q_hum_after["id"], q_hum["id"])
                self.assertEqual((q_hum_after["owner"], q_hum_after["label"], q_hum_after["note"]), ("human", "", ""))
            finally:
                ws.close()

    def test_cross_page_hyphenated_pdf_quote_resolves_start_page(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(
                    Path(tmp) / "crosspage.pdf",
                    [
                        "The clinical intervention produced a substantial improve-",
                        "ment in medication safety across all participating wards.",
                    ],
                )
                src = ingest.ingest_pdf(ws, pdf, title="Cross Page Hyphen", actor="human")
                raw_md = (ws.papers_dir / src["id"] / "raw.md").read_text(encoding="utf-8")
                self.assertIn("<!-- page 1 -->", raw_md)
                self.assertIn("<!-- page 2 -->", raw_md)
                self.assertIn("improve-", raw_md)
                self.assertIn("ment in medication safety", raw_md)
                q = knowledge.add_quote(
                    ws,
                    src["id"],
                    "produced a substantial improvement in medication safety",
                    actor="human",
                )
                self.assertEqual(q["page"], 1)
            finally:
                ws.close()

    def test_rejected_contests_link_and_human_update_revival_settles_basis_objection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(
                    Path(tmp) / "rejlink.pdf",
                    "Sleep loss degraded sustained attention across junior nurses.\n"
                    "Scheduled micro-breaks preserved sustained attention overnight.\n"
                    "Short naps showed no measurable benefit in the control ward.",
                )
                src = ingest.ingest_pdf(ws, pdf, title="Reject Link Study", actor="human")
                q1 = knowledge.add_quote(ws, src["id"], "Sleep loss degraded sustained attention across junior nurses.", page=1, actor="human")
                q2 = knowledge.add_quote(ws, src["id"], "Scheduled micro-breaks preserved sustained attention overnight.", page=1, actor="human")
                q3 = knowledge.add_quote(ws, src["id"], "Short naps showed no measurable benefit in the control ward.", page=1, actor="human")
                fn1 = knowledge.create_item(ws, kind="finding", statement="Sleep loss degraded attention.", source_id=src["id"], quote_ids=[q1["id"]], actor="human")
                fn2 = knowledge.create_item(ws, kind="finding", statement="Micro-breaks preserved attention.", source_id=src["id"], quote_ids=[q2["id"]], actor="human")
                fn3 = knowledge.create_item(ws, kind="finding", statement="Short naps showed no benefit.", source_id=src["id"], quote_ids=[q3["id"]], actor="human")
                synth = knowledge.create_item(ws, kind="synthesized", statement="Fatigue harms clinical attention.", supports=[fn1["id"]], actor="human")

                # Linking a rejected item with contests neither flags the target nor flips the rejected item to expired
                knowledge.check_item(ws, fn3["id"], "reject", note="Underpowered arm", actor="human")
                self.assertEqual(knowledge.get_item(ws, fn3["id"])["effective_check_state"], "rejected")
                knowledge.link_items(ws, fn3["id"], "contests", fn2["id"], actor="human")
                fn2_after = knowledge.get_item(ws, fn2["id"])
                self.assertEqual([o for o in fn2_after["objections"] if not o["settled"]], [])
                self.assertEqual(fn2_after["effective_check_state"], "checked")
                self.assertEqual(knowledge.get_item(ws, fn3["id"])["effective_check_state"], "rejected")

                # Rejecting fn1 opens a basis objection on synth; human update_item reviving fn1 settles it
                knowledge.check_item(ws, fn1["id"], "reject", note="Flawed control group", actor="human")
                self.assertEqual(knowledge.get_item(ws, fn1["id"])["effective_check_state"], "rejected")
                self.assertTrue(
                    any(
                        o["who"] == "basis" and o["why"] == f"evidence {fn1['id']} was rejected" and not o["settled"]
                        for o in knowledge.get_item(ws, synth["id"])["objections"]
                    )
                )
                revived = knowledge.update_item(ws, fn1["id"], {"free_text": "Re-verified after audit."}, actor="human")
                self.assertEqual(revived["effective_check_state"], "checked")
                synth_after = knowledge.get_item(ws, synth["id"])
                rej_objs = [o for o in synth_after["objections"] if o["who"] == "basis" and o["why"] == f"evidence {fn1['id']} was rejected"]
                self.assertTrue(rej_objs)
                self.assertTrue(all(o["settled"] for o in rej_objs))
                self.assertEqual(synth_after["effective_check_state"], "checked")
            finally:
                ws.close()

    def test_transcript_short_turn_exemption_checks_chosen_block(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                tr_path = Path(tmp) / "short_turns.txt"
                tr_path.write_text(
                    "I: Did the intervention work for you?\n"
                    "P1: Yes, it worked very well for our entire night shift team.\n"
                    "I: And for you, P2?\n"
                    "P2: Yes\n",
                    encoding="utf-8",
                )
                tr = ingest.ingest_transcript(ws, tr_path, title="Short Turn Check", actor="human")
                # Targeting P2's whole short turn ("Yes") must succeed for agent even though matched_blocks[0] is P1's long turn
                q_p2 = knowledge.add_quote(
                    ws, tr["id"], "Yes", lines=[4, 4], speaker="P2", actor="agent", model="m/1"
                )
                self.assertEqual(q_p2["speaker"], "P2")
                self.assertEqual(q_p2["locator"], "l4")

                # Conversely, if short turn is first and long turn is second, quoting "Yes" from the long turn must fail
                tr_path2 = Path(tmp) / "short_first.txt"
                tr_path2.write_text(
                    "I: Ready?\n"
                    "P1: Yes\n"
                    "I: Explain please.\n"
                    "P2: Yes, it helped reduce handoff errors across both wards.\n",
                    encoding="utf-8",
                )
                tr2 = ingest.ingest_transcript(ws, tr_path2, title="Short First Check", actor="human")
                with self.assertRaisesRegex(ValueError, "too short"):
                    knowledge.add_quote(
                        ws, tr2["id"], "Yes", lines=[4, 4], speaker="P2", actor="agent", model="m/1"
                    )
            finally:
                ws.close()

    def test_case_insensitive_critique_label_canonicalization_and_guards(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(
                    Path(tmp) / "crit.pdf",
                    "The intervention reduced error rates by 30 percent across wards.",
                )
                src = ingest.ingest_pdf(ws, pdf, title="Critique Case Study", actor="human")
                # Mixed-case "Critique" requires note and canonicalizes to "critique"
                with self.assertRaisesRegex(ValueError, "criticism"):
                    knowledge.add_quote(
                        ws, src["id"], "The intervention reduced error rates by 30 percent across wards.",
                        page=1, label="Critique", note="", actor="agent", model="m/1",
                    )
                q_crit = knowledge.add_quote(
                    ws, src["id"], "The intervention reduced error rates by 30 percent across wards.",
                    page=1, label=" Critique ", note="No control arm", actor="agent", model="m/1",
                )
                self.assertEqual(q_crit["label"], "critique")

                # Even if a legacy DB row has uppercase "CRITIQUE", _validate_item_quotes rejects it and _critiques_of finds it
                q_ev = knowledge.add_quote(
                    ws, src["id"], "The intervention reduced error rates by 30 percent across wards.",
                    page=1, actor="human",
                )
                with ws.db.transaction(actor="human", record_revision=False) as tx:
                    tx.update_row("quotes", {"id": q_crit["id"]}, {"label": "CRITIQUE"})
                with self.assertRaises(ValueError):
                    knowledge.create_item(
                        ws, kind="finding", statement="Errors dropped.", source_id=src["id"], quote_ids=[q_crit["id"]], actor="human"
                    )
                fn = knowledge.create_item(
                    ws, kind="finding", statement="Errors dropped.", source_id=src["id"], quote_ids=[q_ev["id"]], actor="human"
                )
                self.assertEqual([c["id"] for c in fn["critiques"]], [q_crit["id"]])
                self.assertEqual([c["id"] for c in knowledge._critiques_of(ws, [q_ev])], [q_crit["id"]])
            finally:
                ws.close()

    def test_add_quote_agent_respects_require_quote_writable(self) -> None:
        from litkit.services import methods

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                txt1 = "Spaced repetition improved long-term recall by 28 percent."
                txt2 = "Interleaved practice reduced classification errors across sessions."
                pdf = _make_pdf(Path(tmp) / "kn2.pdf", f"{txt1}\n{txt2}")
                src = ingest.ingest_pdf(ws, pdf, title="KN2 Study", actor="human")

                # 1. Agent quote backing a rejected agent finding cannot have label/note mutated by add_quote
                q1 = knowledge.add_quote(ws, src["id"], txt1, page=1, actor="agent", model="m/1")
                fn1 = knowledge.create_item(
                    ws, kind="finding", statement="Recall rose 28%.", source_id=src["id"], quote_ids=[q1["id"]], actor="agent", model="m/1"
                )
                knowledge.check_item(ws, fn1["id"], "reject", note="Overstated")
                q1_after = knowledge.add_quote(
                    ws, src["id"], txt1, page=1, label="limitation", note="Agent sneaks note", actor="agent", model="m/1"
                )
                self.assertEqual((q1_after["label"], q1_after["note"]), ("", ""))

                # 2. Agent quote with human-removed method_quotes row cannot be mutated by add_quote
                q2 = knowledge.add_quote(ws, src["id"], txt2, page=1, actor="agent", model="m/1")
                m = methods.add_method(ws, src["id"], q2["id"], "Interleaving", actor="agent", model="m/1")
                methods.remove_passage(ws, m["id"], q2["id"])
                q2_after = knowledge.add_quote(
                    ws, src["id"], txt2, page=1, label="definition", note="Agent sneaks note", actor="agent", model="m/1"
                )
                self.assertEqual((q2_after["label"], q2_after["note"]), ("", ""))
            finally:
                ws.close()

    def test_knowledge_fk_and_enum_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(Path(tmp) / "db1.pdf", "Dual-process retrieval explained delayed recall effects.")
                src = ingest.ingest_pdf(ws, pdf, title="DB1 Study", actor="human")
                q = knowledge.add_quote(ws, src["id"], "Dual-process retrieval explained delayed recall effects.", page=1, actor="human")

                for kw in (
                    {"source_id": "src-missing"},
                    {"about_source_id": "src-missing"},
                    {"about_work_id": "wk-missing"},
                    {"study_id": "st-missing"},
                    {"project_id": "prj-missing"},
                    {"from_note_id": "note-missing"},
                ):
                    with self.subTest(create_fk=kw):
                        with self.assertRaises(LookupError):
                            knowledge.create_item(ws, kind="question", statement="Test?", actor="human", **kw)

                with self.assertRaises(ValueError):
                    knowledge.create_item(ws, kind="question", statement="Bad stance?", stance="neutral", actor="human")
                with self.assertRaises(ValueError):
                    knowledge.create_item(ws, kind="model", statement="Bad model type", quote_ids=[q["id"]], model_type="theory", actor="human")

                mo = knowledge.create_item(ws, kind="model", statement="Dual-process model", quote_ids=[q["id"]], model_type="explanation", actor="human")
                with self.assertRaises(LookupError):
                    knowledge.update_item(ws, mo["id"], {"about_work_id": "wk-missing"}, actor="human")
                with self.assertRaises(LookupError):
                    knowledge.update_item(ws, mo["id"], {"about_source_id": "src-missing"}, actor="human")
                with self.assertRaises(ValueError):
                    knowledge.update_item(ws, mo["id"], {"stance": "invalid"}, actor="human")
                with self.assertRaises(ValueError):
                    knowledge.update_item(ws, mo["id"], {"model_type": "invalid"}, actor="human")
                with self.assertRaises(ValueError):
                    knowledge.set_model_type(ws, mo["id"], "invalid")
            finally:
                ws.close()

    def test_unlink_items_enforces_grounding_for_agent_derived_items(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(
                    Path(tmp) / "kn3.pdf",
                    "Finding one showed 15 percent improvement across cohorts.\n"
                    "Finding two showed 20 percent improvement across cohorts.\n"
                    "Finding three showed 25 percent improvement across cohorts.",
                )
                src = ingest.ingest_pdf(ws, pdf, title="KN3 Study", actor="human")
                q1 = knowledge.add_quote(ws, src["id"], "Finding one showed 15 percent improvement across cohorts.", page=1, actor="human")
                q2 = knowledge.add_quote(ws, src["id"], "Finding two showed 20 percent improvement across cohorts.", page=1, actor="human")
                q3 = knowledge.add_quote(ws, src["id"], "Finding three showed 25 percent improvement across cohorts.", page=1, actor="human")
                f1 = knowledge.create_item(ws, kind="finding", statement="F1", source_id=src["id"], quote_ids=[q1["id"]], actor="human")
                f2 = knowledge.create_item(ws, kind="finding", statement="F2", source_id=src["id"], quote_ids=[q2["id"]], actor="human")
                f3 = knowledge.create_item(ws, kind="finding", statement="F3", source_id=src["id"], quote_ids=[q3["id"]], actor="human")

                sf = knowledge.create_item(
                    ws, kind="synthesized", statement="Combined effect", supports=[f1["id"], f2["id"]], actor="agent", model="m/1"
                )
                with self.assertRaisesRegex(ValueError, "synthesized items require"):
                    knowledge.unlink_items(ws, sf["id"], "supports", f1["id"], actor="agent")

                mo = knowledge.create_item(
                    ws, kind="model", statement="Mechanism", supports=[f1["id"]], actor="agent", model="m/1"
                )
                with self.assertRaisesRegex(ValueError, "model items require"):
                    knowledge.unlink_items(ws, mo["id"], "supports", f1["id"], actor="agent")

                # Adding a third support allows unlinking one
                knowledge.link_items(ws, sf["id"], "supports", f3["id"], actor="agent", model="m/1")
                knowledge.unlink_items(ws, sf["id"], "supports", f1["id"], actor="agent")
                rels = {r["dst_item_id"] for r in knowledge.get_item(ws, sf["id"])["relations"]}
                self.assertEqual(rels, {f2["id"], f3["id"]})
            finally:
                ws.close()

    def test_figure_embed_wikilinks_protect_drop_item_and_resolve_linked_sources(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(
                    Path(tmp) / "fig.pdf",
                    "Spaced retrieval improved delayed recall by 32 percent.\n"
                    "Interleaved practice reduced transfer errors by 18 percent.\n"
                    "Rest breaks prevented vigilance decline overnight.",
                )
                src = ingest.ingest_pdf(ws, pdf, title="Figure Study", slug="figure-study", actor="human")
                q1 = knowledge.add_quote(ws, src["id"], "Spaced retrieval improved delayed recall by 32 percent.", page=1, actor="agent", model="m/1")
                q2 = knowledge.add_quote(ws, src["id"], "Interleaved practice reduced transfer errors by 18 percent.", page=1, actor="agent", model="m/1")
                q3 = knowledge.add_quote(ws, src["id"], "Rest breaks prevented vigilance decline overnight.", page=1, actor="agent", model="m/1")

                fn1 = knowledge.create_item(ws, kind="finding", statement="Spaced retrieval helped.", source_id=src["id"], quote_ids=[q1["id"]], actor="agent", model="m/1")
                fn2 = knowledge.create_item(ws, kind="finding", statement="Interleaving helped.", source_id=src["id"], quote_ids=[q2["id"]], actor="agent", model="m/1")
                fn_head = knowledge.create_item(ws, kind="finding", statement="Rest breaks helped.", source_id=src["id"], quote_ids=[q3["id"]], actor="agent", model="m/1")
                sf = knowledge.create_item(ws, kind="synthesized", statement="Practice schedules boost learning.", supports=[fn1["id"], fn2["id"]], actor="agent", model="m/1")
                rq1 = knowledge.create_item(ws, kind="question", statement="Which schedule works best?", actor="agent", model="m/1")
                rq2 = knowledge.create_item(ws, kind="question", statement="Does schedule generalize?", source_id=src["id"], actor="agent", model="m/1")

                n_map = notes_chats.upsert_note(ws, "n-map", title="Map Note", body_md=f"[[map:{sf['id']}]]", actor="human")
                n_alias = notes_chats.upsert_note(ws, "n-alias", title="Alias Note", body_md=f"See [[MAP: {fn_head['id']}|Rest Map]] and [[map:{fn1['id']}#sec]].", actor="human")
                n_cmp = notes_chats.upsert_note(ws, "n-cmp", title="Compare Note", body_md=f"[[compare:{rq1['id']}]]\n[[Compare: {rq2['id']}#tbl|Table]]", actor="human")
                n_src = notes_chats.upsert_note(ws, "n-src", title="Source Map Note", body_md=f"[[MAP: {src['slug']}|Paper Map]]", actor="human")

                # note_links strips map:/compare: prefixes (case-insensitive, optional whitespace) and aliases/headings
                self.assertEqual(notes_chats.note_links(n_map["body_md"]), [sf["id"]])
                self.assertEqual(notes_chats.note_links(n_alias["body_md"]), [fn_head["id"], fn1["id"]])
                self.assertEqual(notes_chats.note_links(n_cmp["body_md"]), [rq1["id"], rq2["id"]])

                # Agent drop_item must queue a drop proposal (not delete) for items cited via map:/compare: embeds
                for target in (sf["id"], fn_head["id"], rq1["id"], rq2["id"]):
                    res = knowledge.drop_item(ws, target, reason="cleanup", actor="agent", model="m/1")
                    self.assertTrue(res.get("proposed"), f"expected drop proposal for {target}, got {res}")
                    self.assertIsNotNone(knowledge.get_item(ws, target))

                # get_note_linked_sources resolves sources through map:/compare: embeds
                self.assertEqual([s["id"] for s in notes_chats.get_note_linked_sources(ws, n_map["id"])], [src["id"]])
                self.assertEqual([s["id"] for s in notes_chats.get_note_linked_sources(ws, n_alias["id"])], [src["id"]])
                self.assertEqual([s["id"] for s in notes_chats.get_note_linked_sources(ws, n_cmp["id"])], [src["id"]])
                self.assertEqual([s["id"] for s in notes_chats.get_note_linked_sources(ws, n_src["id"])], [src["id"]])
            finally:
                ws.close()

    def test_delete_quote_expires_checked_dependents(self) -> None:
        from litkit.services import comparisons

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(
                    Path(tmp) / "dq.pdf",
                    "Randomized controlled trial enrolled 120 nurses across two wards.\n"
                    "Follow-up testing confirmed sustained reduction in dosing errors.",
                )
                src = ingest.ingest_pdf(ws, pdf, title="Delete Quote Study", actor="human")
                q1 = knowledge.add_quote(ws, src["id"], "Randomized controlled trial enrolled 120 nurses across two wards.", page=1, actor="human")
                q2 = knowledge.add_quote(ws, src["id"], "Follow-up testing confirmed sustained reduction in dosing errors.", page=1, actor="human")

                rq = knowledge.create_item(ws, kind="question", statement="How do we reduce dosing errors?", actor="human")
                mo = knowledge.create_item(ws, kind="model", model_type="explanation", statement="Checklist model", quote_ids=[q2["id"]], actor="human")
                fn = knowledge.create_item(ws, kind="finding", statement="Dosing errors fell.", source_id=src["id"], quote_ids=[q1["id"], q2["id"]], actor="human")

                sources.set_profile_field(ws, src["id"], "design", "RCT", quote_id=q1["id"], actor="human")
                sources.set_source_type(ws, src["id"], "empirical/rct", quote_id=q1["id"], actor="human")
                prq = sources.add_paper_rq(ws, src["id"], "Do checklists cut errors?", quote_id=q1["id"], actor="human")
                sources.set_rq_coverage(ws, src["id"], rq["id"], "addressed", note="direct", quote_ids=[q1["id"]], actor="human")

                comparisons.add_candidate(ws, rq["id"], mo["id"])
                comparisons.add_capability(ws, rq["id"], "explanation", "RCT Evidence")
                cmp_data = comparisons.add_capability(ws, rq["id"], "explanation", "Finding Evidence")
                exp_tbl = next(t for t in cmp_data["tables"] if t["type"] == "explanation")
                row_id = exp_tbl["candidates"][0]["id"]
                col_by_name = {c["name"]: c["id"] for c in exp_tbl["capabilities"]}
                col_q_id, col_fn_id = col_by_name["RCT Evidence"], col_by_name["Finding Evidence"]
                comparisons.set_cell(ws, row_id, col_q_id, "yes", note="direct quote", evidence=[{"id": q1["id"]}])
                comparisons.set_cell(ws, row_id, col_fn_id, "yes", note="finding ev", evidence=[{"id": fn["id"]}])

                # Sanity check: all dependents start as checked
                self.assertEqual(
                    ws.db.conn.execute("SELECT check_state FROM source_profile_fields WHERE source_id = ? AND field = 'design'", (src["id"],)).fetchone()["check_state"],
                    "checked",
                )

                knowledge.delete_quote(ws, q1["id"], actor="human")

                pf = ws.db.conn.execute("SELECT quote_id, check_state FROM source_profile_fields WHERE source_id = ? AND field = 'design'", (src["id"],)).fetchone()
                self.assertIsNone(pf["quote_id"])
                self.assertEqual(pf["check_state"], "expired")

                st = ws.db.conn.execute("SELECT quote_id, check_state FROM source_types WHERE source_id = ? AND label = 'empirical/rct'", (src["id"],)).fetchone()
                self.assertIsNone(st["quote_id"])
                self.assertEqual(st["check_state"], "expired")

                pr = ws.db.conn.execute("SELECT quote_id, check_state FROM source_paper_rqs WHERE id = ?", (prq["id"],)).fetchone()
                self.assertIsNone(pr["quote_id"])
                self.assertEqual(pr["check_state"], "expired")

                cov = ws.db.conn.execute("SELECT quote_ids_json, check_state FROM source_rq_coverage WHERE source_id = ? AND rq_id = ?", (src["id"], rq["id"])).fetchone()
                self.assertEqual(cov["quote_ids_json"], "[]")
                self.assertEqual(cov["check_state"], "expired")

                cc_q = ws.db.conn.execute("SELECT check_state FROM compare_cells WHERE row_id = ? AND column_id = ?", (row_id, col_q_id)).fetchone()
                self.assertEqual(cc_q["check_state"], "expired")
                cc_fn = ws.db.conn.execute("SELECT check_state FROM compare_cells WHERE row_id = ? AND column_id = ?", (row_id, col_fn_id)).fetchone()
                self.assertEqual(cc_fn["check_state"], "expired")

                fn_after = knowledge.get_item(ws, fn["id"])
                self.assertEqual(fn_after["effective_check_state"], "objection")
                self.assertEqual(fn_after["quote_ids"], [q2["id"]])
            finally:
                ws.close()

    def test_create_item_validates_grade_service_and_http(self) -> None:
        from litkit.api.human_app import create_human_app
        from litkit.models import GradeAssessment
        from tests.asgi_client import TestClient

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(Path(tmp) / "g.pdf", "Randomized study showed consistent positive gains.")
                src = ingest.ingest_pdf(ws, pdf, title="Grade Study", actor="human")
                q = knowledge.add_quote(ws, src["id"], "Randomized study showed consistent positive gains.", page=1, actor="human")
                fn = knowledge.create_item(ws, kind="finding", statement="Positive gains.", source_id=src["id"], quote_ids=[q["id"]], actor="human")

                # Service layer rejects malformed grade dicts
                for bad_grade in (
                    {"domains": "not-a-dict"},
                    {"notes": ["not-a-dict"]},
                    {"overall": "bogus"},
                    {"domains": {"unknown_domain": "serious"}},
                    {"extra_key": "nope"},
                ):
                    with self.subTest(service_bad_grade=bad_grade):
                        with self.assertRaises(ValueError):
                            knowledge.create_item(
                                ws, kind="synthesized", statement=f"Bad synth {bad_grade}",
                                supports=[fn["id"]], grade=bad_grade, actor="human",
                            )

                # Service layer accepts empty dict (normalized to None) and GradeAssessment instances
                sf_empty = knowledge.create_item(
                    ws, kind="synthesized", statement="Empty grade synth.", supports=[fn["id"]], grade={}, actor="human"
                )
                self.assertIsNone(sf_empty["grade"])
                fn_empty = knowledge.create_item(
                    ws, kind="finding", statement="Empty grade finding.", source_id=src["id"], quote_ids=[q["id"]], grade={}, actor="human"
                )
                self.assertIsNone(fn_empty["grade"])
                sf_model = knowledge.create_item(
                    ws, kind="synthesized", statement="Model grade synth.", supports=[fn["id"]],
                    grade=GradeAssessment(overall="moderate", basis="randomized", domains={"imprecision": "serious"}),
                    actor="human",
                )
                self.assertEqual(sf_model["grade"]["overall"], "moderate")
                self.assertEqual(sf_model["grade"]["domains"], {"imprecision": "serious"})

                # HTTP POST /api/knowledge/items rejects malformed grade with 422 and accepts valid/empty grade
                app = create_human_app(ws, token="tok-grade")
                client = TestClient(app, base_url="http://127.0.0.1:8765")
                client.get("/?token=tok-grade", follow_redirects=False)
                headers = {"X-Litdesk": "1"}

                for bad_grade in (
                    {"domains": "not-a-dict"},
                    {"notes": ["bad"]},
                    {"overall": "super-high"},
                    {"domains": {"made_up": "serious"}},
                    {"extra": 123},
                ):
                    with self.subTest(http_bad_grade=bad_grade):
                        r = client.post(
                            "/api/knowledge/items",
                            json={"kind": "synthesized", "statement": f"HTTP bad {bad_grade}", "supports": [fn["id"]], "grade": bad_grade},
                            headers=headers,
                        )
                        self.assertEqual(r.status_code, 422, r.text)

                r_empty = client.post(
                    "/api/knowledge/items",
                    json={"kind": "synthesized", "statement": "HTTP empty grade.", "supports": [fn["id"]], "grade": {}},
                    headers=headers,
                )
                self.assertEqual(r_empty.status_code, 200, r_empty.text)
                self.assertIsNone(r_empty.json()["grade"])

                r_ok = client.post(
                    "/api/knowledge/items",
                    json={
                        "kind": "synthesized",
                        "statement": "HTTP valid grade.",
                        "supports": [fn["id"]],
                        "grade": {"overall": "high", "basis": "randomized", "domains": {"risk_of_bias": "not serious"}, "notes": {"risk_of_bias": "low"}},
                    },
                    headers=headers,
                )
                self.assertEqual(r_ok.status_code, 200, r_ok.text)
                self.assertEqual(r_ok.json()["grade"]["overall"], "high")
            finally:
                ws.close()

    def test_rejected_quote_blocked_from_cascade_and_human_items_and_add_quote_clears_note(self) -> None:
        from litkit.db import promote_record_to_human

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                txt_ok = "Active evidence passage supporting primary outcome."
                txt_rej = "Dismissed passage with extraction artifacts."
                pdf = _make_pdf(Path(tmp) / "rej_q.pdf", f"{txt_ok}\n{txt_rej}")
                src = ingest.ingest_pdf(ws, pdf, title="Rej Quote Study", actor="human")
                q_ok = knowledge.add_quote(ws, src["id"], txt_ok, page=1, actor="human")
                q_rej = knowledge.add_quote(ws, src["id"], txt_rej, page=1, actor="agent", model="m/1")
                knowledge.check_quote(ws, q_rej["id"], "reject", note="Misread table", actor="human")
                fn = knowledge.create_item(ws, kind="finding", statement="Valid finding.", source_id=src["id"], quote_ids=[q_ok["id"]], actor="human")

                # Central guard: promote_record_to_human refuses cascading to a rejected quote
                with self.assertRaisesRegex(ValueError, "rejected quote"):
                    with ws.db.transaction(actor="human", tool="test_cascade") as tx:
                        promote_record_to_human(tx, "items", {"id": fn["id"]}, cascade_quote_ids=[q_rej["id"]])
                row_after = ws.db.conn.execute("SELECT check_state, check_note FROM quotes WHERE id = ?", (q_rej["id"],)).fetchone()
                self.assertEqual((row_after["check_state"], row_after["check_note"]), ("rejected", "Misread table"))

                # Human create_item and update_item refuse rejected quotes
                with self.assertRaisesRegex(ValueError, "rejected"):
                    knowledge.create_item(ws, kind="finding", statement="Uses rejected quote.", source_id=src["id"], quote_ids=[q_rej["id"]], actor="human")
                with self.assertRaisesRegex(ValueError, "rejected"):
                    knowledge.update_item(ws, fn["id"], {}, quote_ids=[q_ok["id"], q_rej["id"]], actor="human")

                # Explicit human re-add of a rejected quote promotes it cleanly and clears stale check_note
                readded = knowledge.add_quote(ws, src["id"], txt_rej, page=1, actor="human")
                self.assertEqual(readded["id"], q_rej["id"])
                self.assertEqual(readded["owner"], "human")
                self.assertEqual(readded["check_state"], "checked")
                self.assertEqual(readded["check_note"], "")
            finally:
                ws.close()

    def test_synthesized_label_attachable_across_types_migration_api_and_exports(self) -> None:
        from litkit.api.human_app import create_human_app
        from litkit.export.renderers import export_item
        from litkit.services import synthesis
        from tests.asgi_client import TestClient

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                ws.update_settings({"custom_claim_types": [{"slug": "benchmark", "label": "Benchmark", "description": "Benchmark"}]})
                pdf = _make_pdf(Path(tmp) / "syn.pdf", "Results show 12% gain across trials.\nFuture work should test long horizons.")
                src = ingest.ingest_pdf(ws, pdf, title="Synth Source", actor="human")
                q1 = knowledge.add_quote(ws, src["id"], "Results show 12% gain across trials.", page=1, actor="human")
                fn = knowledge.create_item(ws, kind="finding", statement="Trials gained 12%.", source_id=src["id"], quote_ids=[q1["id"]], actor="human")
                self.assertFalse(fn["synthesized"])

                # Synthesized finding, future work, limitation, custom type, and open question
                sf_find = knowledge.create_item(ws, kind="synthesized", statement="Consistent 12% gains across studies.", supports=[fn["id"]], actor="human")
                sf_fw = knowledge.create_item(ws, kind="synthesized", claim_type="future-work", statement="Longitudinal trials are needed next.", supports=[fn["id"]], actor="human")
                sf_lim = knowledge.create_item(ws, kind="synthesized", claim_type="limitation", statement="Most cohorts remain underpowered.", supports=[fn["id"]], actor="human")
                sf_bm = knowledge.create_item(ws, kind="synthesized", claim_type="benchmark", statement="Cross-benchmark accuracy plateaus at 88%.", supports=[fn["id"]], actor="human")
                rq_plain = knowledge.create_item(ws, kind="question", statement="Does duration matter?", actor="human")
                rq_synth = knowledge.create_item(ws, kind="question", synthesized=True, statement="What mechanisms explain cross-cohort variance?", actor="human")

                self.assertTrue(sf_find["synthesized"])
                self.assertTrue(sf_fw["synthesized"])
                self.assertEqual(sf_fw["claim_type"], "future-work")
                self.assertEqual(sf_lim["claim_type"], "limitation")
                self.assertEqual(sf_bm["claim_type"], "benchmark")
                self.assertFalse(rq_plain["synthesized"])
                self.assertTrue(rq_synth["synthesized"])

                # Reject clearing synthesized on kind='synthesized'
                with self.assertRaisesRegex(ValueError, "synthesized"):
                    knowledge.create_item(ws, kind="synthesized", synthesized=False, statement="Invalid", actor="human")
                with self.assertRaisesRegex(ValueError, "synthesized"):
                    knowledge.update_item(ws, sf_fw["id"], {"synthesized": False}, actor="human")

                # Existing checked sf- items stay checked (not expired) across synthesized backfill
                self.assertEqual(knowledge.get_item(ws, sf_find["id"])["effective_check_state"], "checked")

                # Attach and detach synthesized label on question & finding (editing fn opens basis objection on dependents)
                rq_toggled = knowledge.update_item(ws, rq_plain["id"], {"synthesized": True}, actor="human")
                self.assertTrue(rq_toggled["synthesized"])
                rq_back = knowledge.update_item(ws, rq_plain["id"], {"synthesized": False}, actor="human")
                self.assertFalse(rq_back["synthesized"])
                fn_toggled = knowledge.update_item(ws, fn["id"], {"synthesized": True}, actor="human")
                self.assertTrue(fn_toggled["synthesized"])
                fn_back = knowledge.update_item(ws, fn["id"], {"synthesized": False}, actor="human")
                self.assertFalse(fn_back["synthesized"])

                # Filter list_items by synthesized flag
                synth_ids = {it["id"] for it in knowledge.list_items(ws, synthesized=True)}
                self.assertEqual(synth_ids, {sf_find["id"], sf_fw["id"], sf_lim["id"], sf_bm["id"], rq_synth["id"]})
                non_synth_ids = {it["id"] for it in knowledge.list_items(ws, synthesized=False)}
                self.assertEqual(non_synth_ids, {fn["id"], rq_plain["id"]})

                # open_questions includes synthesized open questions AND synthesized future-work items
                oqs = {o["id"]: o for o in synthesis.open_questions(ws)}
                self.assertTrue(oqs[rq_synth["id"]]["synthesized"])
                self.assertFalse(oqs[rq_plain["id"]]["synthesized"])
                self.assertIn(sf_fw["id"], oqs)
                self.assertEqual(oqs[sf_fw["id"]]["type"], "future_work")
                self.assertTrue(oqs[sf_fw["id"]]["synthesized"])
                self.assertEqual(oqs[sf_fw["id"]]["item_id"], sf_fw["id"])
                # Relation-backed synthesized future work inherits source_ids from supporting findings
                self.assertEqual(oqs[sf_fw["id"]]["source_ids"], [src["id"]])

                # Evidence map propagates synthesized flag
                emap = synthesis.evidence_map(ws, sf_fw["id"])
                emap_nodes = {n["id"]: n for n in emap["nodes"]}
                self.assertTrue(emap_nodes[sf_fw["id"]]["synthesized"])
                self.assertFalse(emap_nodes[fn["id"]]["synthesized"])

                # Proposals reject invalid claim_type on question and accept valid synthesized/claim_type edits
                with self.assertRaisesRegex(ValueError, "claim_type"):
                    proposals.create_proposal(
                        ws,
                        kind="edit",
                        target_type="item",
                        target_id=rq_plain["id"],
                        after={"claim_type": "limitation"},
                        actor="agent",
                        model="m/1",
                    )
                prop_ok = proposals.create_proposal(
                    ws,
                    kind="edit",
                    target_type="item",
                    target_id=rq_plain["id"],
                    after={"synthesized": True},
                    actor="agent",
                    model="m/1",
                )
                self.assertEqual(prop_ok["status"], "open")

                # Checking summary includes agent synthesized questions and deduplicates them from recent_readings
                from litkit.services import checking

                with self.assertRaisesRegex(ValueError, "synthesized question"):
                    knowledge.create_item(
                        ws,
                        kind="question",
                        synthesized=True,
                        statement="Ungrounded agent synthesized question?",
                        supports=[fn["id"]],
                        actor="agent",
                        model="m/1",
                        session_id="ses-synth-q",
                    )
                rq_agent_synth = knowledge.create_item(
                    ws,
                    kind="question",
                    synthesized=True,
                    statement="Agent-synthesized cross-study question?",
                    supports=[fn["id"], sf_find["id"]],
                    actor="agent",
                    model="m/1",
                    session_id="ses-synth-q",
                )
                chk = checking.check_queue(ws)
                synth_summary_ids = {s["id"] for s in chk["recent_syntheses"]}
                self.assertIn(rq_agent_synth["id"], synth_summary_ids)
                for reading in chk["recent"]:
                    self.assertNotIn(rq_agent_synth["id"], set(reading["item_ids"]))
                synth_ids.add(rq_agent_synth["id"])

                # Exports reflect synthesized subtypes cleanly
                fw_md = export_item(ws, sf_fw["id"]).files[f"{sf_fw['id']}.md"].decode("utf-8")
                self.assertIn("synthesized (Future Work)", fw_md)
                rq_md = export_item(ws, rq_synth["id"]).files[f"{rq_synth['id']}.md"].decode("utf-8")
                self.assertIn("synthesized question", rq_md)
                self.assertIn("| Synthesized | Yes |", rq_md)

                # HTTP API supports creating, filtering, and toggling synthesized across types
                app = create_human_app(ws, token="tok-syn")
                client = TestClient(app, base_url="http://127.0.0.1:8765")
                client.get("/?token=tok-syn", follow_redirects=False)
                hdr = {"X-Litdesk": "1"}
                r_list = client.get("/api/knowledge/items?synthesized=true")
                self.assertEqual(r_list.status_code, 200)
                self.assertEqual({x["id"] for x in r_list.json()}, synth_ids)
                r_patch = client.patch(f"/api/knowledge/items/{rq_plain['id']}", json={"synthesized": True}, headers=hdr)
                self.assertEqual(r_patch.status_code, 200, r_patch.text)
                self.assertTrue(r_patch.json()["synthesized"])
            finally:
                ws.close()

    def test_synthesized_model_grounding_enforced_across_update_unlink_and_quote_guard(self) -> None:
        from litkit.db import AuthorityError, require_quote_writable

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws = Workspace(root / "ws")
            try:
                pdf = root / "synth-paper.pdf"
                make_pdf(pdf, ["Synth Paper\n\nFirst measured effect is strong. Second measured effect is consistent."])
                src = ingest.ingest_pdf(ws, pdf, title="Synth Paper", slug="synth-paper", actor="human")
                q1 = knowledge.add_quote(ws, src["id"], "First measured effect is strong.", page=1, actor="agent")
                q2 = knowledge.add_quote(ws, src["id"], "Second measured effect is consistent.", page=1, actor="agent")
                c1 = knowledge.create_item(ws, kind="finding", statement="Effect one is strong.", source_id=src["id"], quote_ids=[q1["id"]], actor="agent")
                c2 = knowledge.create_item(ws, kind="finding", statement="Effect two is consistent.", source_id=src["id"], quote_ids=[q2["id"]], actor="agent")

                mo = knowledge.create_item(
                    ws,
                    kind="model",
                    model_type="explanation",
                    synthesized=True,
                    statement="Combined mechanism explains both effects.",
                    supports=[c1["id"], c2["id"]],
                    actor="agent",
                )
                with self.assertRaises(ValueError):
                    knowledge.unlink_items(ws, mo["id"], "supports", c2["id"], actor="agent")

                mo_single = knowledge.create_item(
                    ws,
                    kind="model",
                    model_type="explanation",
                    statement="Single-claim mechanism.",
                    supports=[c1["id"]],
                    actor="agent",
                )
                with self.assertRaises(ValueError):
                    knowledge.update_item(ws, mo_single["id"], {"synthesized": True}, actor="agent")

                mo_q = knowledge.create_item(
                    ws,
                    kind="model",
                    model_type="explanation",
                    synthesized=True,
                    statement="Quote-grounded synthesized model.",
                    quote_ids=[q1["id"]],
                    supports=[c1["id"]],
                    actor="agent",
                )
                with self.assertRaises(AuthorityError):
                    require_quote_writable(ws.db.conn, q1["id"], "agent", for_delete=True)
                with self.assertRaises(ValueError):
                    knowledge.update_item(ws, mo_q["id"], {}, quote_ids=[], actor="agent")
            finally:
                ws.close()


if __name__ == "__main__":
    unittest.main()

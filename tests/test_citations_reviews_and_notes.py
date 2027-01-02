"""Regression tests for citations, notes/chats, proposals, and reviews/evaluations domain services."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from litkit.db import AuthorityError, ManuscriptError
from litkit.services import Workspace, citations, comparisons, ingest, knowledge, notes_chats, proposals, reviews, sources, synthesis
from tests._pdf_helpers import make_pdf


def _make_pdf(path: Path, text: str) -> Path:
    return make_pdf(path, text)


class TestCitationsReviewsAndNotes(unittest.TestCase):
    def test_citation_matching_doi_conflict_and_coauthor_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "p1.pdf", "Deep Learning for Protein Folding\nBob Jones, Carol Lee\n2020"),
                    title="Deep Learning for Protein Folding",
                    authors=["Bob Jones", "Carol Lee"],
                    year=2020,
                    doi="10.1000/protein-2020",
                    actor="human",
                )
                p2 = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "p2.pdf", "Spaced Retrieval Practice\nAlice Smith\n2020"),
                    title="Spaced Retrieval Practice",
                    authors=["Alice Smith"],
                    year=2020,
                    doi="10.1000/smith-2020",
                    actor="human",
                )
                lib = citations._load_library_index(ws)

                # Unequal non-empty DOIs reject immediately even when author, year, and title match
                no_match_doi = citations._match_library_source(
                    "smith-2020",
                    {"authors": ["Alice Smith"], "year": 2020, "title": "Spaced Retrieval Practice", "doi": "10.1000/other-doi"},
                    lib,
                )
                self.assertIsNone(no_match_doi)

                # Year + co-author surname alone with 0% title overlap must never match
                no_match_coauthor = citations._match_library_source(
                    "brown-2020",
                    {"authors": ["Dan Brown", "Bob Jones"], "year": 2020, "title": "Quantum Cryptography in Networks", "doi": ""},
                    lib,
                )
                self.assertIsNone(no_match_coauthor)

                # 1-token title overlap against multi-token library title with co-author only must not match
                no_match_single_tok = citations._match_library_source(
                    "brown-2020",
                    {"authors": ["Dan Brown", "Bob Jones"], "year": 2020, "title": "Learning", "doi": ""},
                    lib,
                )
                self.assertIsNone(no_match_single_tok)

                # Exact first-author + year + matching title matches cleanly
                matched = citations._match_library_source(
                    "smith-2020",
                    {"authors": ["Smith, A."], "year": 2020, "title": "Spaced Retrieval Practice", "doi": ""},
                    lib,
                )
                self.assertIsNotNone(matched)
                self.assertEqual(matched["id"], p2["id"])
                self.assertNotEqual(matched["id"], p1["id"])
            finally:
                ws.close()

    def test_citation_parsing_quotes_bib_split_dismissed_issues_and_empty_filter(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p_smith_a = ingest.ingest_pdf(
                    ws,
                    _make_pdf(
                        Path(tmp) / "smith_a.pdf",
                        "Spaced Retrieval Practice\nAlice Smith\n2020\n"
                        "Spacing outperforms massed practice across cohorts.",
                    ),
                    title="Spaced Retrieval Practice",
                    authors=["Alice Smith", "Bob Jones", "Carol Brown"],
                    year=2020,
                    actor="human",
                )
                p_smith_b = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "smith_b.pdf", "Interleaved Practice Effects\nAlice Smith\n2020\nInterleaving aids transfer."),
                    title="Interleaved Practice Effects",
                    authors=["Alice Smith"],
                    year=2020,
                    actor="human",
                )
                p_jones = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "jones.pdf", "Massed Study Limits\nBob Jones\n2019\nMassed sessions decay quickly."),
                    title="Massed Study Limits",
                    authors=["Bob Jones"],
                    year=2019,
                    actor="human",
                )
                p_muller = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "muller.pdf", "Qualitative Methoden\nJonas Müller\n2021\nDies ist ein echtes direktes Zitat aus der Quelle."),
                    title="Qualitative Methoden",
                    authors=["Jonas Müller"],
                    year=2021,
                    actor="human",
                )

                # Short exposé body with long references + trailing # Appendix + math intervals [0, 1] / [2020]
                ms_md = Path(tmp) / "expose.md"
                ms_md.write_text(
                    "# Intro\n"
                    "Scores stay in [0, 1] and datasets from [2020] were reviewed in (March 2020), (In 2020), (Since 2019), and (Table 2020).\n"
                    'Prior work (Smith, Jones, & Brown, 2020a) noted "Spacing outperforms massed practice across cohorts", whereas Jones (2019) disagreed.\n'
                    "Follow-up studies by Smith (2019, 2020b) and Smith (2020a; see also Jones, 2019) confirm this.\n"
                    "Wie Müller (2021) schreibt: „Dies ist ein echtes direktes Zitat aus der Quelle“.\n\n"
                    "# References\n\n"
                    "Smith, A., Jones, B., & Brown, C. (2020). Spaced Retrieval Practice. Journal of Memory Studies, 12(3), 100-120.\n\n"
                    "Smith, A. (2020). Interleaved Practice Effects. Cognitive Review, 8(1), 10-25.\n\n"
                    "Smith, A. (2019). Earlier Memory Study. Cognitive Review, 7(2), 1-15.\n\n"
                    "Jones, B. (2019). Massed Study Limits. Learning Science Quarterly, 4(2), 40-55.\n\n"
                    "Müller, J. (2021). Qualitative Methoden. Methoden Verlag, Berlin.\n\n"
                    "# Appendix\n\n"
                    "Alpha, Z. (2018). Not a bibliography entry because it is inside the Appendix section.\n",
                    encoding="utf-8",
                )
                dos = ingest.create_manuscript_dossier(ws, "Short Expose", doc_type="expose", actor="human")
                ms_id = dos["source"]["id"]
                ingest.attach_manuscript_body(ws, ms_id, ms_md, actor="human")

                inv = citations.list_manuscript_citations(ws, ms_id)
                self.assertEqual(inv["style"], "author_year")
                ref_keys = {o["ref_key"] for o in inv["occurrences"]}
                # 3+ APA authors -> smith-2020a (not brown-2020); multi-year -> smith-2019 + smith-2020b; narrative+paren -> jones-2019
                self.assertIn("smith-2020a", ref_keys)
                self.assertIn("smith-2020b", ref_keys)
                self.assertIn("smith-2019", ref_keys)
                self.assertIn("jones-2019", ref_keys)
                self.assertIn("muller-2021", ref_keys)
                self.assertNotIn("brown-2020", ref_keys)
                for bogus in ("march-2020", "in-2020", "since-2019", "table-2020"):
                    self.assertNotIn(bogus, ref_keys)

                # Duplicate unsuffixed Smith (2020) entries resolved to distinct library papers
                matched_by_key = {o["ref_key"]: o["matched_source_id"] for o in inv["occurrences"]}
                self.assertEqual(matched_by_key["smith-2020a"], p_smith_a["id"])
                self.assertEqual(matched_by_key["smith-2020b"], p_smith_b["id"])
                self.assertEqual(matched_by_key["jones-2019"], p_jones["id"])
                self.assertEqual(matched_by_key["muller-2021"], p_muller["id"])

                # Appendix entry not treated as bib_only anomaly
                self.assertEqual(inv["summary"]["bib_only_count"], 0)

                # Multi-citation sentence quote proximity: Smith gets Smith's quote, Jones does NOT get Smith's quote
                jones_occs = [o for o in inv["occurrences"] if o["ref_key"] == "jones-2019"]
                self.assertTrue(all(o["quoted_text"] == "" for o in jones_occs))
                self.assertTrue(all(o["quote_match"] == "" for o in jones_occs))
                muller_occ = next(o for o in inv["occurrences"] if o["ref_key"] == "muller-2021")
                self.assertEqual(muller_occ["quote_match"], "exact")

                # Empty citation_ids=[] returns empty inventory cleanly
                empty_inv = citations.list_manuscript_citations(ws, ms_id, citation_ids=[])
                self.assertEqual(empty_inv["occurrences"], [])
                self.assertEqual(empty_inv["references"], [])
                self.assertEqual(empty_inv["summary"]["total_occurrences"], 0)

                # Dismissed evaluation finding excluded from issue_count and summary.issue_occurrences
                smith_occ = next(o for o in inv["occurrences"] if o["ref_key"] == "smith-2020a")
                ef = reviews.record_eval_finding(
                    ws,
                    dos["evaluation_id"],
                    category="cited_claims",
                    verdict_kind="overstated",
                    payload={"citation_id": smith_occ["id"], "page": 1},
                    ai_comment="Possible overstatement",
                    actor="agent",
                    model="m1",
                )
                inv_open = citations.list_manuscript_citations(ws, ms_id)
                self.assertEqual(inv_open["summary"]["issue_occurrences"], 1)
                reviews.check_eval_finding(ws, ef["id"], "dismiss", comment="False alarm", actor="human")
                inv_dismissed = citations.list_manuscript_citations(ws, ms_id)
                self.assertEqual(inv_dismissed["summary"]["issue_occurrences"], 0)
                smith_ref = next(r for r in inv_dismissed["references"] if r["ref_key"] == "smith-2020a")
                self.assertEqual(smith_ref["issue_count"], 0)

                # rematch_manuscript_citations rejects non-manuscript source
                with self.assertRaises(ValueError):
                    citations.rematch_manuscript_citations(ws, p_smith_a["id"])
            finally:
                ws.close()

    def test_notes_and_chats_isolation_links_versions_and_backlinks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Alpha study showed 30% improvement."), title="Alpha Study", actor="human")
                p2 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p2.pdf", "Beta study showed 15% improvement."), title="Beta Study", actor="human")
                ms = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "ms.pdf", "Draft manuscript."), title="Draft MS", kind="manuscript", actor="human")
                prj = notes_chats.create_synth_project(ws, title="Main Project", actor="human")

                # create_chat & update_chat forbid project_id on manuscript and reader chats
                with self.assertRaises(ValueError):
                    notes_chats.create_chat(ws, kind="manuscript", source_id=ms["id"], project_id=prj["id"])
                with self.assertRaises(ValueError):
                    notes_chats.create_chat(ws, kind="reader", source_id=p1["id"], project_id=prj["id"])
                ms_chat = notes_chats.create_chat(ws, kind="manuscript", source_id=ms["id"])
                rd_chat = notes_chats.create_chat(ws, kind="reader", source_id=p1["id"])
                with self.assertRaises(ValueError):
                    notes_chats.update_chat(ws, ms_chat["id"], project_id=prj["id"], actor="human")
                with self.assertRaises(ValueError):
                    notes_chats.update_chat(ws, rd_chat["id"], project_id=prj["id"], actor="human")

                # create_chat(kind="reader") validates source_id existence and non-manuscript
                with self.assertRaises(ValueError):
                    notes_chats.create_chat(ws, kind="reader")
                with self.assertRaises(LookupError):
                    notes_chats.create_chat(ws, kind="reader", source_id="nonexistent-src")
                with self.assertRaises(ManuscriptError):
                    notes_chats.create_chat(ws, kind="reader", source_id=ms["id"])

                # get_note_linked_sources resolves [[col:...]] and follows supports/contests on synthesized items
                col_parent = sources.upsert_collection(ws, "Methods", actor="human")
                col_child = sources.upsert_collection(ws, "RCTs", parent_id=col_parent["id"], actor="human")
                sources.add_to_collection(ws, p1["id"], col_child["name"], actor="human")
                q2 = knowledge.add_quote(ws, p2["id"], "Beta study showed 15% improvement.", page=1, actor="human")
                fn2 = knowledge.create_item(ws, kind="finding", statement="Beta improved 15%.", source_id=p2["id"], quote_ids=[q2["id"]], actor="human")
                sf = knowledge.create_item(ws, kind="synthesized", statement="Combined positive effect.", supports=[fn2["id"]], actor="human")

                n_links = notes_chats.upsert_note(ws, "synthesis-note", title="Synthesis Note", body_md=f"See [[col:{col_parent['id']}]] and [[{sf['id']}]].")
                linked_ids = {s["id"] for s in notes_chats.get_note_linked_sources(ws, n_links["id"])}
                self.assertEqual(linked_ids, {p1["id"], p2["id"]})

                # restore_note_version clears stale marks when body changes
                v1 = notes_chats.create_note_version(ws, n_links["id"], name="v1", actor="human")
                notes_chats.upsert_note(ws, "synthesis-note", title="Synthesis Note", body_md="Completely changed body text.")
                notes_chats.set_note_marks(ws, n_links["id"], [{"text": "Completely changed body text.", "mark": "supported"}])
                restored = notes_chats.restore_note_version(ws, n_links["id"], v1["id"], actor="human")
                self.assertEqual(restored["marks"], [])

                # Backlinks include bare [[note_id]] and avoid false backlink when a source owns the same slug
                n_same = notes_chats.upsert_note(ws, p1["slug"], title="Note With Source Slug", body_md="Body")
                n_ref_id = notes_chats.upsert_note(ws, "linker-id", title="Linker By ID", body_md=f"Refers to [[{n_same['id']}]].")
                n_ref_src = notes_chats.upsert_note(ws, "linker-src", title="Linker To Source", body_md=f"Refers to paper [[{p1['slug']}]].")
                bl_ids = {b["id"] for b in notes_chats.get_note_links(ws, n_same["id"])["backlinks"]}
                self.assertIn(n_ref_id["id"], bl_ids)
                self.assertNotIn(n_ref_src["id"], bl_ids)

                # resolve_reference rev: counts only human-owned inclusions
                rev = reviews.create_review(ws, "inc-rev", title="Inc Rev")
                reviews.set_inclusion(ws, rev["id"], p1["id"], "include", actor="agent", model="m1")
                reviews.set_inclusion(ws, rev["id"], p2["id"], "include", actor="human")
                resolved_rev = notes_chats.resolve_reference(ws, f"rev:{rev['slug']}")
                self.assertEqual(resolved_rev["data"]["inclusion_counts"]["include"], 1)
            finally:
                ws.close()

    def test_proposals_link_inclusion_dismiss_collections_and_refinement(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Randomized trial showed 40% reduction in errors."), title="Trial One", actor="human")
                ms = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "ms.pdf", "Draft text."), title="Draft", kind="manuscript", actor="human")
                q1 = knowledge.add_quote(ws, p1["id"], "40% reduction in errors", page=1, actor="human")
                fn1 = knowledge.create_item(ws, kind="finding", statement="Errors dropped 40%.", source_id=p1["id"], quote_ids=[q1["id"]], actor="human")
                rq1 = knowledge.create_item(ws, kind="question", statement="Do trials reduce errors?", actor="human")

                # kind="link" falls back to target_id when src_item_id is omitted
                prop_link = proposals.create_proposal(
                    ws,
                    kind="link",
                    target_type="item",
                    target_id=fn1["id"],
                    after={"rel": "answers", "dst_item_id": rq1["id"]},
                    actor="agent",
                    model="m1",
                )
                proposals.accept_proposal(ws, prop_link["id"], actor="human")
                rels = knowledge.get_item(ws, fn1["id"])["relations"]
                self.assertTrue(any(r["rel"] == "answers" and r["dst_item_id"] == rq1["id"] for r in rels))

                # dismiss_proposal rejects already-accepted or already-dismissed proposals
                with self.assertRaises(ValueError):
                    proposals.dismiss_proposal(ws, prop_link["id"], actor="human")

                # kind="inclusion" supports target_type="inclusion" and slug resolution, rejects evaluation target
                rev = reviews.create_review(ws, "screen-rev", title="Screen Rev")
                ev = reviews.create_review(ws, "ms-ev", title="MS Eval", kind="evaluation", manuscript_source_id=ms["id"])
                prop_inc = proposals.create_proposal(
                    ws,
                    kind="inclusion",
                    target_type="inclusion",
                    target_id=f"{rev['slug']}:{p1['slug']}",
                    after={"decision": "include", "reason": "fits"},
                    actor="agent",
                    model="m1",
                )
                proposals.accept_proposal(ws, prop_inc["id"], actor="human")
                inc_row = ws.db.conn.execute(
                    "SELECT decision, owner FROM review_inclusions WHERE review_id = ? AND source_id = ?",
                    (rev["id"], p1["id"]),
                ).fetchone()
                self.assertEqual((inc_row["decision"], inc_row["owner"]), ("include", "human"))

                bad_ev_inc = proposals.create_proposal(
                    ws,
                    kind="inclusion",
                    target_type="review_inclusion",
                    target_id=f"{ev['slug']}:{p1['slug']}",
                    after={"decision": "include"},
                    actor="human",
                )
                with self.assertRaises(ValueError):
                    proposals.accept_proposal(ws, bad_ev_inc["id"], actor="human")

                # collections proposal with string "add" wraps cleanly instead of iterating chars
                prop_col = proposals.create_proposal(
                    ws,
                    kind="edit",
                    target_type="collections",
                    target_id=p1["id"],
                    after={"add": "Methods"},
                    actor="agent",
                    model="m1",
                )
                proposals.accept_proposal(ws, prop_col["id"], actor="human")
                self.assertEqual(sources.get_source(ws, p1["id"])["collections"], ["Methods"])

                # WS-11: refinement rejects blank title at create_proposal AND at accept_proposal for legacy/corrupt rows
                with self.assertRaises(ValueError):
                    proposals.create_proposal(
                        ws,
                        kind="refinement",
                        target_type="source",
                        target_id=p1["id"],
                        after={"title": "   "},
                        actor="agent",
                        model="m1",
                    )
                with ws.db.transaction(actor="agent", record_revision=False) as tx:
                    tx.conn.execute(
                        "INSERT INTO proposals(id, kind, target_type, target_id, before_json, after_json, reason, score, "
                        "status, origin_actor, origin_model, created_at, resolved_at) "
                        "VALUES ('prop-blank-title', 'refinement', 'source', ?, NULL, ?, 'legacy', NULL, 'open', 'agent', 'm1', '2026-01-01T00:00:00Z', NULL)",
                        (p1["id"], json.dumps({"title": "   "})),
                    )
                with self.assertRaises(ValueError):
                    proposals.accept_proposal(ws, "prop-blank-title", actor="human")
            finally:
                ws.close()

    def test_reviews_and_evaluations_authority_notes_blind_and_rubric_counts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Intervention yielded 25% gain."), title="Paper 1", actor="human")
                ms_md = Path(tmp) / "draft.md"
                ms_md.write_text("# Intro\nPaper (Smith, 2020) showed gains.\n\n# References\n\nSmith, A. (2020). Study.\n", encoding="utf-8")
                dos = ingest.create_manuscript_dossier(ws, "Thesis Draft", doc_type="thesis", actor="human")
                ms_id = dos["source"]["id"]
                ingest.attach_manuscript_body(ws, ms_id, ms_md, actor="human")

                # create_review enforces actor="human" and manuscript constraints
                with self.assertRaises(AuthorityError):
                    reviews.create_review(ws, "ag-rev", title="Agent Rev", actor="agent")
                with self.assertRaises(ValueError):
                    reviews.create_review(ws, "bad-ev", title="Bad Eval", kind="evaluation", manuscript_source_id=p1["id"])
                with self.assertRaises(LookupError):
                    reviews.create_review(ws, "missing-ev", title="Missing", kind="evaluation", manuscript_source_id="no-such-ms")
                with self.assertRaises(ValueError):
                    reviews.create_review(ws, "bad-rev", title="Bad Rev", kind="review", manuscript_source_id=ms_id)

                # set_inclusion and compare_blind refuse evaluation reviews
                with self.assertRaises(ValueError):
                    reviews.set_inclusion(ws, dos["evaluation_id"], p1["id"], "include", actor="human")
                with self.assertRaises(ValueError):
                    reviews.compare_blind(ws, dos["evaluation_id"])

                # record_eval_finding human update promotes owner/check_state and preserves ai_comment when empty
                cit_id = citations.list_manuscript_citations(ws, ms_id)["occurrences"][0]["id"]
                ai_ef = reviews.record_eval_finding(
                    ws,
                    dos["evaluation_id"],
                    category="cited_claims",
                    verdict_kind="overstated",
                    payload={"citation_id": cit_id, "page": 1},
                    ai_comment="Original AI rationale",
                    actor="agent",
                    model="openai/gpt-5",
                )
                human_upd = reviews.record_eval_finding(
                    ws,
                    dos["evaluation_id"],
                    category="cited_claims",
                    verdict_kind="supported",
                    payload={"citation_id": cit_id, "page": 1},
                    ai_comment="",
                    check_note="Verified directly",
                    actor="human",
                )
                self.assertEqual(human_upd["id"], ai_ef["id"])
                self.assertEqual(human_upd["owner"], "human")
                self.assertEqual(human_upd["check_state"], "checked")
                self.assertIsNotNone(human_upd["approved_at"])
                self.assertEqual(human_upd["ai_comment"], "Original AI rationale")
                self.assertEqual(human_upd["origin_actor"], "agent")
                self.assertEqual(human_upd["origin_model"], "openai/gpt-5")

                # check_eval_finding(dismiss, comment="") preserves existing check_note; update_eval_finding_note preserves rejected state
                dismissed = reviews.check_eval_finding(ws, ai_ef["id"], "dismiss", comment="", actor="human")
                self.assertEqual(dismissed["check_state"], "rejected")
                self.assertEqual(dismissed["check_note"], "Verified directly")

                noted_dismissed = reviews.update_eval_finding_note(ws, ai_ef["id"], "Updated dismissal note", actor="human")
                self.assertEqual(noted_dismissed["check_state"], "rejected")
                self.assertEqual(noted_dismissed["owner"], "human")
                self.assertEqual(noted_dismissed["check_note"], "Updated dismissal note")

                # compare_blind reads top-level stance, skips rejected items, and deduplicates unsettled objections
                rev = reviews.create_review(ws, "blind-rev", title="Blind Rev", columns=[{"key": "effect", "kind": "effect"}])
                reviews.set_inclusion(ws, rev["id"], p1["id"], "include", actor="human")
                q1 = knowledge.add_quote(ws, p1["id"], "Intervention yielded 25% gain.", page=1, actor="human")
                fn_active = knowledge.create_item(
                    ws, kind="finding", statement="Gain 25%.", source_id=p1["id"], quote_ids=[q1["id"]],
                    stance="supports", review_id=rev["id"], review_col="effect", actor="human",
                )
                fn_rej = knowledge.create_item(
                    ws, kind="finding", statement="Rejected gain.", source_id=p1["id"], quote_ids=[q1["id"]],
                    stance="supports", review_id=rev["id"], review_col="effect", actor="agent", model="m1",
                )
                knowledge.check_item(ws, fn_rej["id"], "reject", note="off-topic", actor="human")

                reviews.blind_write(ws, rev["id"], p1["id"], stance="contests", cells={})
                d1 = reviews.compare_blind(ws, rev["id"])
                d2 = reviews.compare_blind(ws, rev["id"])
                self.assertEqual([d["item_id"] for d in d1], [fn_active["id"]])
                self.assertEqual([d["item_id"] for d in d2], [fn_active["id"]])
                objs = [o for o in knowledge.get_item(ws, fn_active["id"])["objections"] if o["who"] == "blind_reader"]
                self.assertEqual(len(objs), 1)
                self.assertEqual(knowledge.get_item(ws, fn_rej["id"])["objections"], [])

                # list_dossiers intersects rubric_marked with active rubric criteria keys and non-empty marks
                r1 = reviews.upsert_rubric(ws, "rub-1", title="Rubric 1", scale=["A", "B"], criteria=[{"key": "c1", "label": "C1"}, {"key": "c2", "label": "C2"}])
                r2 = reviews.upsert_rubric(ws, "rub-2", title="Rubric 2", scale=["A", "B"], criteria=[{"key": "c2", "label": "C2"}, {"key": "c3", "label": "C3"}])
                reviews.update_review(ws, dos["evaluation_id"], rubric_id=r1["id"], actor="human")
                reviews.set_rubric_mark(ws, dos["evaluation_id"], "c1", "A", actor="human")
                reviews.set_rubric_mark(ws, dos["evaluation_id"], "c2", "B", actor="human")
                reviews.update_review(ws, dos["evaluation_id"], rubric_id=r2["id"], actor="human")
                reviews.set_rubric_mark(ws, dos["evaluation_id"], "c3", "", actor="human")
                dossier_row = next(d for d in reviews.list_dossiers(ws) if d["source_id"] == ms_id)
                self.assertEqual(dossier_row["rubric_total"], 2)
                self.assertEqual(dossier_row["rubric_marked"], 1)  # only c2 (c1 is stale from r1, c3 is empty)
            finally:
                ws.close()

    def test_knowledge_hydrate_sig_toctou_note_delete_undo_dossiers_agg_and_proposals(self) -> None:
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "p1.pdf", "Spaced practice increased retention by 35 percent across 80 students."),
                    title="Spaced Practice Study",
                    authors=["Alice Smith"],
                    year=2024,
                    actor="human",
                )
                q1 = knowledge.add_quote(ws, p1["id"], "increased retention by 35 percent", page=1, actor="human")
                fn1 = knowledge.create_item(
                    ws,
                    kind="finding",
                    statement="Retention rose 35%.",
                    source_id=p1["id"],
                    quote_ids=[q1["id"]],
                    actor="agent",
                    model="m1",
                    session_id="s-k1",
                )
                rq1 = knowledge.create_item(ws, kind="question", statement="Does spacing help?", actor="human")
                knowledge.link_items(ws, fn1["id"], "answers", rq1["id"], actor="agent", model="m1", session_id="s-k1")

                # 1. _hydrate_item uses pre-fetched parts matching DB compute_item_sig with zero extra queries
                sig_db = knowledge.compute_item_sig(ws, fn1["id"])
                hydrated = knowledge.get_item(ws, fn1["id"])
                sig_fast = knowledge.compute_item_sig(
                    ws,
                    fn1["id"],
                    row=hydrated,
                    quote_ids=hydrated["quote_ids"],
                    relations=hydrated["relations"],
                )
                self.assertEqual(sig_fast, sig_db)

                # Verify compute_item_sig does not hit DB when called via _hydrate_item
                orig_compute = knowledge.compute_item_sig
                seen_kwargs: list[dict] = []

                def _spy_compute(*args, **kwargs):
                    seen_kwargs.append(dict(kwargs))
                    return orig_compute(*args, **kwargs)

                with mock.patch("litkit.services.knowledge.compute_item_sig", side_effect=_spy_compute):
                    items = knowledge.list_items(ws, source_id=p1["id"])
                self.assertEqual(len(items), 1)
                self.assertTrue(all(kw.get("row") is not None and kw.get("quote_ids") is not None and kw.get("relations") is not None for kw in seen_kwargs))

                # 2. In-transaction authority guards on delete_quote, update_item, unlink_items, drop_item
                knowledge.check_item(ws, fn1["id"], "accept", actor="human")
                with self.assertRaises(AuthorityError):
                    knowledge.delete_quote(ws, q1["id"], actor="agent")
                with self.assertRaises(AuthorityError):
                    knowledge.update_item(ws, fn1["id"], {"statement": "Tampered"}, actor="agent")
                with self.assertRaises(AuthorityError):
                    knowledge.unlink_items(ws, fn1["id"], "answers", rq1["id"], actor="agent")
                drop_res = knowledge.drop_item(ws, fn1["id"], reason="try drop", actor="agent", model="m1")
                self.assertTrue(drop_res["proposed"])

                # 3. proposals.upsert_collection_proposal refuses remote embeds in reason / reasons
                with self.assertRaises(ValueError):
                    proposals.upsert_collection_proposal(
                        ws,
                        p1["id"],
                        add=["Core"],
                        reasons={"Core": "See ![x](https://evil.example/leak.png)"},
                        reason="safe",
                        actor="agent",
                    )
                with self.assertRaises(ValueError):
                    proposals.upsert_collection_proposal(
                        ws,
                        p1["id"],
                        add=["Core"],
                        reason="Bad ![img](https://evil.example/x.png)",
                        actor="agent",
                    )

                # 4. proposals.create_proposal and accept_proposal validate malformed profile `after` cleanly (ValueError, not KeyError)
                with self.assertRaises(ValueError):
                    proposals.create_proposal(
                        ws,
                        kind="edit",
                        target_type="profile",
                        target_id=f"{p1['id']}:population",
                        after={"wrong_key": "80 students"},
                        actor="agent",
                        model="m1",
                    )
                with ws.db.transaction() as tx:
                    tx.conn.execute(
                        "INSERT INTO proposals(id, kind, target_type, target_id, after_json, status, origin_actor, origin_model, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (
                            "pr-legacy-bad-prof",
                            "edit",
                            "profile",
                            f"{p1['id']}:population",
                            '{"wrong_key": "80 students"}',
                            "open",
                            "agent",
                            "m1",
                            "2026-01-01T00:00:00Z",
                        ),
                    )
                with self.assertRaises(ValueError):
                    proposals.accept_proposal(ws, "pr-legacy-bad-prof", actor="human")
                with self.assertRaises(ValueError):
                    proposals.create_proposal(
                        ws,
                        kind="edit",
                        target_type="profile",
                        target_id=p1["id"],
                        after={"value": "80 students"},
                        actor="agent",
                        model="m1",
                    )
                with ws.db.transaction() as tx:
                    tx.conn.execute(
                        "INSERT INTO proposals(id, kind, target_type, target_id, after_json, status, origin_actor, origin_model, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (
                            "pr-legacy-bad-prof-tid",
                            "edit",
                            "profile",
                            p1["id"],
                            '{"value": "80 students"}',
                            "open",
                            "agent",
                            "m1",
                            "2026-01-01T00:00:00Z",
                        ),
                    )
                with self.assertRaises(ValueError):
                    proposals.accept_proposal(ws, "pr-legacy-bad-prof-tid", actor="human")

                # 5. delete_note logs full undo deltas for note_versions and chats.note_id
                note = notes_chats.upsert_note(ws, "undo-note", title="Undo Note", body_md="Version 1 text")
                nv = notes_chats.create_note_version(ws, note["id"], name="Snapshot 1", actor="human")
                ch = notes_chats.create_chat(ws, kind="synth", title="Note Chat", note_id=note["id"])
                notes_chats.delete_note(ws, note["id"], actor="human")

                self.assertIsNone(ws.db.conn.execute("SELECT 1 FROM notes WHERE id = ?", (note["id"],)).fetchone())
                self.assertIsNone(ws.db.conn.execute("SELECT 1 FROM note_versions WHERE id = ?", (nv["id"],)).fetchone())
                self.assertIsNone(ws.db.conn.execute("SELECT note_id FROM chats WHERE id = ?", (ch["id"],)).fetchone()["note_id"])

                rev = ws.db.conn.execute(
                    "SELECT deltas_json FROM revisions WHERE tool = 'note_delete' ORDER BY rev_id DESC LIMIT 1"
                ).fetchone()
                self.assertIsNotNone(rev)
                deltas = rev["deltas_json"]
                self.assertIn("note_versions", deltas)
                self.assertIn('"table": "chats"', deltas)
                self.assertIn('"table": "notes"', deltas)

                # 6. reviews.list_dossiers SQL citation aggregation matches list_manuscript_citations summary
                ms_md = Path(tmp) / "ms_agg.md"
                ms_md.write_text(
                    "# Intro\n"
                    'Prior work (Smith, 2024) showed "increased retention by 35 percent".\n\n'
                    "# Discussion\n"
                    'Smith (2024) also wrote "completely wrong misquoted text here" and Unknown (2019) agreed.\n\n'
                    "# References\n\n"
                    "Smith, A. (2024). Spaced Practice Study. Journal of Memory, 1(1), 1-10.\n\n"
                    "Uncited, B. (2020). Unused Paper. Journal of Unused, 2(2), 20-30.\n",
                    encoding="utf-8",
                )
                dos = ingest.create_manuscript_dossier(ws, "Agg Dossier", doc_type="thesis", actor="human")
                ms_id = dos["source"]["id"]
                ingest.attach_manuscript_body(ws, ms_id, ms_md, actor="human")

                inv = citations.list_manuscript_citations(ws, ms_id)
                occ0 = inv["occurrences"][0]
                ef = reviews.record_eval_finding(
                    ws,
                    dos["evaluation_id"],
                    category="cited_claims",
                    verdict_kind="overstated",
                    payload={"citation_id": occ0["id"], "page": 1},
                    ai_comment="Overstated",
                    actor="agent",
                    model="m1",
                )
                inv_open = citations.list_manuscript_citations(ws, ms_id)
                d_open = next(d for d in reviews.list_dossiers(ws) if d["source_id"] == ms_id)
                self.assertEqual(d_open["citation_summary"], inv_open["summary"])

                reviews.check_eval_finding(ws, ef["id"], "dismiss", comment="Fine", actor="human")
                inv_dis = citations.list_manuscript_citations(ws, ms_id)
                d_dis = next(d for d in reviews.list_dossiers(ws) if d["source_id"] == ms_id)
                self.assertEqual(d_dis["citation_summary"], inv_dis["summary"])
            finally:
                ws.close()

    def test_review_profile_columns_blind_grid_and_compare_blind_fields(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Intervention yielded 25% gain."), title="Paper 1", actor="human")
                with self.assertRaisesRegex(ValueError, "unknown profile column key"):
                    reviews.create_review(ws, "bad-prof-col", title="Bad Col", columns=[{"key": "not_a_profile_field", "kind": "profile"}])

                rev = reviews.create_review(
                    ws,
                    "valid-prof-col",
                    title="Valid Col",
                    columns=[{"key": "design", "kind": "profile"}, {"key": "effect", "kind": "effect"}],
                )
                with self.assertRaisesRegex(ValueError, "unknown profile column key"):
                    reviews.update_review(ws, rev["id"], columns=[{"key": "bogus_profile_key", "kind": "profile"}], actor="human")

                reviews.set_inclusion(ws, rev["id"], p1["id"], "include", actor="human")
                q1 = knowledge.add_quote(ws, p1["id"], "Intervention yielded 25% gain.", page=1, actor="human")
                fn1 = knowledge.create_item(
                    ws,
                    kind="finding",
                    statement="Gain of 25%.",
                    source_id=p1["id"],
                    quote_ids=[q1["id"]],
                    stance="supports",
                    review_id=rev["id"],
                    review_col="effect",
                    actor="human",
                )

                # Agreeing blind extraction (0 disagreements) is still surfaced in review_grid
                reviews.blind_write(
                    ws,
                    rev["id"],
                    p1["id"],
                    stance="supports",
                    cells={"effect": {"value": "25% gain", "quote": "Intervention yielded 25% gain."}},
                )
                self.assertEqual(reviews.compare_blind(ws, rev["id"]), [])
                grid = reviews.review_grid(ws, rev["id"])
                self.assertEqual(grid["blind_count"], 1)
                self.assertEqual(len(grid["blind_extractions"]), 1)
                self.assertEqual(grid["blind_extractions"][0]["source_id"], p1["id"])
                self.assertEqual(grid["blind_extractions"][0]["stance"], "supports")

                # Disagreeing blind extraction surfaces blind_value and blind_quote in compare_blind
                reviews.blind_write(
                    ws,
                    rev["id"],
                    p1["id"],
                    stance="contests",
                    cells={"effect": {"value": "No net gain", "quote": "Intervention yielded 25% gain."}},
                )
                diffs = reviews.compare_blind(ws, rev["id"])
                self.assertEqual(len(diffs), 1)
                self.assertEqual(diffs[0]["item_id"], fn1["id"])
                self.assertEqual(diffs[0]["blind_value"], "No net gain")
                self.assertEqual(diffs[0]["blind_quote"], "Intervention yielded 25% gain.")
            finally:
                ws.close()

    def test_dismissing_quote_mismatch_clears_citation_and_dossier_summaries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "p1.pdf", "Spaced practice increased retention by 35 percent across cohorts."),
                    title="Spaced Practice Study",
                    authors=["Alice Smith"],
                    year=2024,
                    actor="human",
                )
                ms_md = Path(tmp) / "ms_qm.md"
                ms_md.write_text(
                    "# Results\n"
                    'First, Smith (2024) claimed "entirely fabricated first alpha mismatch quote".\n\n'
                    'Second, Smith (2024) wrote "entirely fabricated second beta mismatch quote".\n\n'
                    "# References\n\n"
                    "Smith, A. (2024). Spaced Practice Study. Journal of Memory, 1(1), 1-10.\n",
                    encoding="utf-8",
                )
                dos = ingest.create_manuscript_dossier(ws, "Quote Mismatch Dossier", doc_type="thesis", actor="human")
                ms_id = dos["source"]["id"]
                ingest.attach_manuscript_body(ws, ms_id, ms_md, actor="human")

                inv0 = citations.list_manuscript_citations(ws, ms_id)
                dos0 = next(d for d in reviews.list_dossiers(ws) if d["source_id"] == ms_id)["citation_summary"]
                self.assertEqual((inv0["summary"]["issue_occurrences"], inv0["summary"]["quote_mismatches"]), (2, 2))
                self.assertEqual((dos0["issue_occurrences"], dos0["quote_mismatches"]), (2, 2))
                occ0, occ1 = inv0["occurrences"][0], inv0["occurrences"][1]

                # Path 1: recording a supported verdict clears mismatch from both summaries
                reviews.record_eval_finding(
                    ws,
                    dos["evaluation_id"],
                    category="cited_claims",
                    verdict_kind="supported",
                    payload={"citation_id": occ0["id"], "page": 1},
                    check_note="Verified paraphrase",
                    actor="human",
                )
                inv1 = citations.list_manuscript_citations(ws, ms_id)
                dos1 = next(d for d in reviews.list_dossiers(ws) if d["source_id"] == ms_id)["citation_summary"]
                self.assertEqual((inv1["summary"]["issue_occurrences"], inv1["summary"]["quote_mismatches"]), (1, 1))
                self.assertEqual((dos1["issue_occurrences"], dos1["quote_mismatches"]), (1, 1))

                # Path 2: rejecting a misquoted finding clears remaining mismatch from both summaries
                ef_mis = reviews.record_eval_finding(
                    ws,
                    dos["evaluation_id"],
                    category="cited_claims",
                    verdict_kind="misquoted",
                    payload={"citation_id": occ1["id"], "page": 1},
                    ai_comment="Wording differs",
                    actor="agent",
                    model="m1",
                )
                reviews.check_eval_finding(ws, ef_mis["id"], "dismiss", comment="Acceptable OCR diff", actor="human")
                inv2 = citations.list_manuscript_citations(ws, ms_id)
                dos2 = next(d for d in reviews.list_dossiers(ws) if d["source_id"] == ms_id)["citation_summary"]
                self.assertEqual((inv2["summary"]["issue_occurrences"], inv2["summary"]["quote_mismatches"]), (0, 0))
                self.assertEqual((dos2["issue_occurrences"], dos2["quote_mismatches"]), (0, 0))
            finally:
                ws.close()

    def test_delete_source_compare_deltas_proposals_and_manuscript_citation_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "p1.pdf", "Dual-trace theory explains delayed recall gains across trials."),
                    title="Dual-Trace Memory Theory",
                    authors=["Alice Smith"],
                    year=2024,
                    actor="human",
                )
                q1 = knowledge.add_quote(ws, p1["id"], "Dual-trace theory explains delayed recall gains", page=1, actor="human")
                mo1 = knowledge.create_item(
                    ws,
                    kind="model",
                    model_type="explanation",
                    statement="Dual-trace memory consolidation",
                    source_id=p1["id"],
                    quote_ids=[q1["id"]],
                    actor="human",
                )
                rq1 = knowledge.create_item(ws, kind="question", statement="How does delayed recall improve?", actor="human")

                # Build comparison row + capability + human cell + open agent compare_cell proposal
                comp = comparisons.add_candidate(ws, rq1["id"], mo1["id"])
                comp = comparisons.add_capability(ws, rq1["id"], "explanation", "Coherence")
                exp_tbl = next(t for t in comp["tables"] if t["type"] == "explanation")
                row_id = exp_tbl["candidates"][0]["id"]
                col_id = exp_tbl["capabilities"][0]["id"]
                comparisons.set_cell(ws, row_id, col_id, "yes", note="Backed by q1", evidence=[{"id": q1["id"]}])
                prop_res = comparisons.agent_set(
                    ws,
                    rq1["id"],
                    mo1["id"],
                    capability="Coherence",
                    value="partly",
                    note="Alternative reading",
                    evidence=[{"id": q1["id"]}],
                    model="m1",
                )
                self.assertTrue(prop_res["proposed"])
                prop_id = prop_res["proposal_id"]

                # Manuscript citing p1 with a direct-quote mismatch
                ms_md = Path(tmp) / "ms_del.md"
                ms_md.write_text(
                    "# Intro\n"
                    'Smith (2024) asserted "totally mismatched quote wording in manuscript".\n\n'
                    "# References\n\n"
                    "Smith, A. (2024). Dual-Trace Memory Theory. Memory Review, 5(1), 1-12.\n",
                    encoding="utf-8",
                )
                dos = ingest.create_manuscript_dossier(ws, "Del Source MS", doc_type="manuscript", actor="human")
                ms_id = dos["source"]["id"]
                ingest.attach_manuscript_body(ws, ms_id, ms_md, actor="human")
                cit_before = citations.list_manuscript_citations(ws, ms_id)["occurrences"][0]
                self.assertEqual(cit_before["matched_source_id"], p1["id"])
                self.assertEqual(cit_before["quote_match"], "mismatch")
                self.assertIn("in_library", cit_before["flags"])
                self.assertIn("quote_mismatch", cit_before["flags"])

                # Delete source and its model item
                sources.delete_source(ws, p1["id"], delete_item_ids=[mo1["id"]], actor="human")

                # 1. paper_delete revision logs compare_* deltas
                rev = ws.db.conn.execute(
                    "SELECT deltas_json FROM revisions WHERE tool = 'paper_delete' ORDER BY rev_id DESC LIMIT 1"
                ).fetchone()
                self.assertIsNotNone(rev)
                del_tables = {d["table"] for d in json.loads(rev["deltas_json"]) if d["op"] == "delete"}
                self.assertTrue({"compare_rows", "compare_cells", "compare_evidence"} <= del_tables)

                # 2. Orphaned compare_cell proposal deleted
                self.assertIsNone(ws.db.conn.execute("SELECT 1 FROM proposals WHERE id = ?", (prop_id,)).fetchone())

                # 3. Stale in_library / quote_mismatch flags and quote_match cleared on manuscript_citations
                cit_after = citations.list_manuscript_citations(ws, ms_id)["occurrences"][0]
                self.assertIsNone(cit_after["matched_source_id"])
                self.assertEqual(cit_after["quote_match"], "")
                self.assertNotIn("in_library", cit_after["flags"])
                self.assertNotIn("quote_mismatch", cit_after["flags"])
                self.assertIn("missing_from_library", cit_after["flags"])
            finally:
                ws.close()

    def test_live_marks_stale_on_source_delete_and_delete_note_scrubs_chat_scope(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Alpha intervention worked reliably."), title="Alpha Paper", actor="human")
                p2 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p2.pdf", "Beta intervention worked reliably."), title="Beta Paper", actor="human")
                q1 = knowledge.add_quote(ws, p1["id"], "Alpha intervention worked reliably.", page=1, actor="human")

                note = notes_chats.upsert_note(
                    ws,
                    "marks-note",
                    title="Marks Note",
                    body_md="Alpha works well. Beta also helps.",
                )
                notes_chats.set_note_marks(
                    ws,
                    note["id"],
                    [
                        {"text": "Alpha works well.", "mark": "supported", "quotes": [q1["id"]]},
                        {"text": "Beta also helps.", "mark": "supported", "quotes": [{"slug": p2["slug"], "text": "Beta intervention worked reliably."}]},
                    ],
                )
                fresh = notes_chats.get_note(ws, note["id"])["marks"]
                self.assertTrue(all(not m.get("stale") for m in fresh))

                sources.delete_source(ws, p1["id"], actor="human")
                sources.delete_source(ws, p2["id"], actor="human")
                stale_marks = notes_chats.get_note(ws, note["id"])["marks"]
                self.assertEqual(len(stale_marks), 2)
                self.assertTrue(all(m.get("stale") is True for m in stale_marks))

                # delete_note scrubs deleted note ID from chats.scope_json.note_ids
                n_del = notes_chats.upsert_note(ws, "del-note", title="Delete Me", body_md="Temp")
                n_keep = notes_chats.upsert_note(ws, "keep-note", title="Keep Me", body_md="Keep")
                ch_both = notes_chats.create_chat(ws, kind="synth", title="Both", scope={"note_ids": [n_del["id"], n_keep["id"]]})
                ch_only = notes_chats.create_chat(ws, kind="synth", title="Only", scope={"note_ids": [n_del["id"]]})
                notes_chats.delete_note(ws, n_del["id"], actor="human")

                scope_both = json.loads(ws.db.conn.execute("SELECT scope_json FROM chats WHERE id = ?", (ch_both["id"],)).fetchone()["scope_json"])
                scope_only = json.loads(ws.db.conn.execute("SELECT scope_json FROM chats WHERE id = ?", (ch_only["id"],)).fetchone()["scope_json"])
                self.assertEqual(scope_both.get("note_ids"), [n_keep["id"]])
                self.assertNotIn("note_ids", scope_only)
            finally:
                ws.close()

    def test_workflow_rubric_citation_and_review_regressions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Alpha intervention raised scores by 15%."), title="Alpha", actor="human")
                p2 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p2.pdf", "Beta control remained stable."), title="Beta", actor="human")
                q1 = knowledge.add_quote(ws, p1["id"], "Alpha intervention raised scores by 15%.", page=1, actor="human")
                q1_dict = knowledge.add_quote(ws, p1["id"], "raised scores by 15%", page=1, actor="human")

                ms_md = Path(tmp) / "draft.md"
                ms_md.write_text("# Intro\nAlpha (Smith, 2020) raised scores.\n\n# References\n\nSmith, A. (2020). Alpha.\n", encoding="utf-8")
                dos = ingest.create_manuscript_dossier(ws, "Thesis Draft", doc_type="thesis", actor="human")
                ms_id = dos["source"]["id"]
                ingest.attach_manuscript_body(ws, ms_id, ms_md, actor="human")
                ev_id = dos["evaluation_id"]

                # WS-12: create_review resolves rubric_id by slug, normalizes blank to None, raises LookupError if missing
                rub = reviews.upsert_rubric(ws, "rub-slug", title="Rubric", scale=["A", "B"], criteria=[{"key": "c1", "title": "C1"}])
                r_by_slug = reviews.create_review(ws, "rev-rub", title="Rev Rub", rubric_id="rub-slug", actor="human")
                self.assertEqual(r_by_slug["rubric_id"], rub["id"])
                r_blank = reviews.create_review(ws, "rev-blank", title="Rev Blank", rubric_id="   ", actor="human")
                self.assertIsNone(r_blank["rubric_id"])
                with self.assertRaises(LookupError):
                    reviews.create_review(ws, "rev-bad-rub", title="Bad", rubric_id="no-such-rubric", actor="human")

                # WS-3: record_eval_finding enforces permission on both linked_existing & by_id, updates category, preserves approved_at
                cit_id = citations.list_manuscript_citations(ws, ms_id)["occurrences"][0]["id"]
                agent_ef = reviews.record_eval_finding(
                    ws, ev_id, category="cited_claims", verdict_kind="issue",
                    payload={"citation_id": cit_id, "page": 1, "note": "alt"}, ai_comment="Agent initial", actor="agent", model="m/1",
                )
                # Re-link citation to a separate human-owned finding so both by_id (agent) and linked_existing (human) exist
                with ws.db.transaction(actor="human") as tx:
                    tx.update_row("manuscript_citations", {"id": cit_id}, {"finding_id": None})
                human_ef = reviews.record_eval_finding(
                    ws, ev_id, category="cited_claims", verdict_kind="supported",
                    payload={"citation_id": cit_id, "page": 1}, ai_comment="Human check", actor="human",
                )
                orig_ef_approved = human_ef["approved_at"]
                self.assertTrue(orig_ef_approved)
                self.assertNotEqual(agent_ef["id"], human_ef["id"])
                # Agent hitting by_id (agent-owned) while citation links to human_ef (human-owned) MUST fail with AuthorityError
                with self.assertRaises(AuthorityError):
                    reviews.record_eval_finding(
                        ws, ev_id, category="cited_claims", verdict_kind="issue",
                        payload={"citation_id": cit_id, "page": 1, "note": "alt"}, actor="agent", model="m/1",
                    )
                # Human updating linked finding updates category and preserves approved_at
                with mock.patch("litkit.models.common.now_iso", return_value="2099-03-03T00:00:00Z"):
                    re_ef = reviews.record_eval_finding(
                        ws, ev_id, category="quality", verdict_kind="overstated",
                        payload={"citation_id": cit_id, "page": 1}, actor="human",
                    )
                self.assertEqual(re_ef["id"], human_ef["id"])
                self.assertEqual(re_ef["approved_at"], orig_ef_approved)
                self.assertEqual(re_ef["category"], "quality")

                # WS-13: set_inclusion, save_viz, patch_viz preserve immutable approved_at on human re-edits
                inc1 = reviews.set_inclusion(ws, r_by_slug["id"], p1["id"], "include", reason="r1", actor="human")
                orig_inc_approved = inc1["approved_at"]
                with mock.patch("litkit.models.common.now_iso", return_value="2099-04-04T00:00:00Z"):
                    inc2 = reviews.set_inclusion(ws, r_by_slug["id"], p1["id"], "maybe", reason="r2", actor="human")
                self.assertEqual(inc2["approved_at"], orig_inc_approved)

                spec0 = {"kind": "graph", "nodes": [{"id": "a", "label": "A"}], "edges": []}
                vz1 = synthesis.save_viz(ws, "viz-ap", title="V1", spec=spec0, actor="human")
                orig_vz_approved = vz1["approved_at"]
                with mock.patch("litkit.models.common.now_iso", return_value="2099-04-05T00:00:00Z"):
                    vz2 = synthesis.save_viz(ws, "viz-ap", title="V2", spec=spec0, actor="human")
                    vz3 = synthesis.patch_viz(ws, "viz-ap", patch={"title": "V3"}, actor="human")
                self.assertEqual(vz2["approved_at"], orig_vz_approved)
                self.assertEqual(vz3["approved_at"], orig_vz_approved)

                # WS-7: _verify_mark_quotes validates quote_id, source_id, manuscript, and mismatch even without quote text
                note = notes_chats.upsert_note(ws, "mark-guard", title="Mark Guard", body_md="Alpha raised scores. Second claim.")
                with self.assertRaises(ValueError):
                    notes_chats.set_note_marks(ws, note["id"], [{"text": "Alpha raised scores.", "mark": "supported", "quotes": [{"quote_id": "q-missing"}]}])
                with self.assertRaises(ManuscriptError):
                    notes_chats.set_note_marks(ws, note["id"], [{"text": "Alpha raised scores.", "mark": "supported", "quotes": [{"source_id": dos["source"]["slug"]}]}])
                with self.assertRaises(ValueError):
                    notes_chats.set_note_marks(ws, note["id"], [{"text": "Alpha raised scores.", "mark": "supported", "quotes": [{"quote_id": q1["id"], "source_id": p2["slug"]}]}])

                # WS-14: live_marks marks both string and dict quote refs stale when quote is rejected
                notes_chats.set_note_marks(
                    ws,
                    note["id"],
                    [
                        {"text": "Alpha raised scores.", "mark": "supported", "quotes": [q1["id"]]},
                        {"text": "Second claim.", "mark": "supported", "quotes": [{"quote_id": q1_dict["id"]}]},
                    ],
                )
                self.assertTrue(all(not m.get("stale") for m in notes_chats.get_note(ws, note["id"])["marks"]))
                knowledge.check_quote(ws, q1["id"], "reject", note="bad", actor="human")
                knowledge.check_quote(ws, q1_dict["id"], "reject", note="bad", actor="human")
                marks_after = notes_chats.get_note(ws, note["id"])["marks"]
                self.assertEqual(len(marks_after), 2)
                self.assertTrue(all(m.get("stale") is True for m in marks_after))
            finally:
                ws.close()

    def test_note_marks_grounding_live_marks_and_nested_figure_refs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Alpha intervention worked reliably."), title="Alpha Paper", actor="human")
                ms = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "ms.pdf", "Confidential manuscript claim."), title="Draft MS", kind="manuscript", actor="human")
                q1 = knowledge.add_quote(ws, p1["id"], "Alpha intervention worked reliably.", page=1, actor="human")
                note = notes_chats.upsert_note(ws, "nc-note", title="NC Note", body_md="Alpha works well. Beta also helps.")

                # NC-1: reject non-list quotes value (do not silently skip)
                with self.assertRaisesRegex(ValueError, "must be a list"):
                    notes_chats.set_note_marks(ws, note["id"], [{"text": "Alpha works well.", "mark": "supported", "quotes": "not-a-list"}])
                # NC-1: reject arbitrary unverified string quote entries not starting with 'q-'
                with self.assertRaises(ValueError):
                    notes_chats.set_note_marks(ws, note["id"], [{"text": "Alpha works well.", "mark": "supported", "quotes": ["invented quote text"]}])
                # NC-1: reject dict with nonexistent quote_id even when source_id is also provided
                with self.assertRaises(ValueError):
                    notes_chats.set_note_marks(
                        ws, note["id"],
                        [{"text": "Alpha works well.", "mark": "supported", "quotes": [{"quote_id": "q-nonexistent", "source_id": p1["id"]}]}],
                    )
                # NC-1: reject dict referencing manuscript via source_id even when text/quote is omitted
                with self.assertRaises(ManuscriptError):
                    notes_chats.set_note_marks(
                        ws, note["id"],
                        [{"text": "Alpha works well.", "mark": "supported", "quotes": [{"source_id": ms["id"]}]}],
                    )
                # NC-1: reject dict with neither quote_id nor verbatim quote/text
                with self.assertRaises(ValueError):
                    notes_chats.set_note_marks(
                        ws, note["id"],
                        [{"text": "Alpha works well.", "mark": "supported", "quotes": [{"source_id": p1["id"]}]}],
                    )
                with self.assertRaises(ValueError):
                    notes_chats.set_note_marks(
                        ws, note["id"],
                        [{"text": "Alpha works well.", "mark": "supported", "quotes": [{}]}],
                    )

                # Valid dict with quote_id only and valid string q-id still succeed
                notes_chats.set_note_marks(
                    ws,
                    note["id"],
                    [
                        {"text": "Alpha works well.", "mark": "supported", "quotes": [{"quote_id": q1["id"]}]},
                        {"text": "Beta also helps.", "mark": "supported", "quotes": [q1["id"]]},
                    ],
                )
                self.assertTrue(all(not m.get("stale") for m in notes_chats.get_note(ws, note["id"])["marks"]))

                # NC-1 live_marks: rejecting a cited quote marks both referencing marks stale
                knowledge.check_quote(ws, q1["id"], "reject", note="bad quote", actor="human")
                self.assertTrue(all(m.get("stale") is True for m in notes_chats.get_note(ws, note["id"])["marks"]))

                # NC-1 live_marks: converting a source to manuscript marks dict source_id and quote refs stale
                p2 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p2.pdf", "Beta intervention worked reliably."), title="Beta Paper", actor="human")
                q2 = knowledge.add_quote(ws, p2["id"], "Beta intervention worked reliably.", page=1, actor="human")
                # NC-1: reject dict when quote_id does not belong to provided source_id
                with self.assertRaisesRegex(ValueError, "does not belong to source"):
                    notes_chats.set_note_marks(
                        ws,
                        note["id"],
                        [{"text": "Alpha works well.", "mark": "supported", "quotes": [{"quote_id": q2["id"], "source_id": p1["id"]}]}],
                    )
                notes_chats.set_note_marks(
                    ws,
                    note["id"],
                    [
                        {"text": "Alpha works well.", "mark": "supported", "quotes": [q2["id"]]},
                        {"text": "Beta also helps.", "mark": "supported", "quotes": [{"source_id": p2["id"], "text": "Beta intervention worked reliably."}]},
                    ],
                )
                self.assertTrue(all(not m.get("stale") for m in notes_chats.get_note(ws, note["id"])["marks"]))
                ws.db.conn.execute("UPDATE sources SET kind = 'manuscript' WHERE id = ?", (p2["id"],))
                ws.db.conn.commit()
                self.assertTrue(all(m.get("stale") is True for m in notes_chats.get_note(ws, note["id"])["marks"]))

                # NC-2: nested map:/compare: links raise LookupError instead of RecursionError
                for nested in (
                    f"map:map:{p1['slug']}",
                    f"compare:map:{p1['slug']}",
                    "map:" * 1500 + p1["slug"],
                ):
                    with self.assertRaises(LookupError):
                        notes_chats.resolve_reference(ws, nested)
            finally:
                ws.close()

    def test_reviews_blind_write_and_authority_invariants(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Treatment gained 20 percent."), title="Paper One", actor="human")
                p2 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p2.pdf", "Control stayed flat."), title="Paper Two", actor="human")
                q1 = knowledge.add_quote(ws, p1["id"], "Treatment gained 20 percent.", page=1, actor="human")
                q2 = knowledge.add_quote(ws, p2["id"], "Control stayed flat.", page=1, actor="human")
                rev = reviews.create_review(ws, "rev-inv", title="Inv Rev", columns=[{"key": "effect", "kind": "effect"}])

                # REV-1: invalid stance (top-level or per-cell) raises ValueError (not IntegrityError)
                reviews.set_inclusion(ws, rev["id"], p1["id"], "include", actor="human")
                with self.assertRaises(ValueError):
                    reviews.blind_write(ws, rev["id"], p1["id"], stance="bogus", cells={})
                with self.assertRaisesRegex(ValueError, "invalid blind stance"):
                    reviews.blind_write(ws, rev["id"], p1["id"], stance="supports", cells={"effect": {"stance": "bogus", "value": "x"}})

                # REV-1: blind_write rejects unscreened, excluded, or agent-only included papers
                with self.assertRaises(ValueError):
                    reviews.blind_write(ws, rev["id"], p2["id"], stance="supports", cells={})
                reviews.set_inclusion(ws, rev["id"], p2["id"], "include", actor="agent", model="m1")
                with self.assertRaises(ValueError):
                    reviews.blind_write(ws, rev["id"], p2["id"], stance="supports", cells={})
                reviews.set_inclusion(ws, rev["id"], p2["id"], "exclude", actor="human")
                with self.assertRaises(ValueError):
                    reviews.blind_write(ws, rev["id"], p2["id"], stance="supports", cells={})

                # REV-1: compare_blind ignores blind_extractions whose paper is no longer human-included
                reviews.set_inclusion(ws, rev["id"], p2["id"], "include", actor="human")
                fn1 = knowledge.create_item(ws, kind="finding", statement="Gained 20%.", source_id=p1["id"], quote_ids=[q1["id"]], stance="supports", review_id=rev["id"], review_col="effect", actor="human")
                fn2 = knowledge.create_item(ws, kind="finding", statement="Stayed flat.", source_id=p2["id"], quote_ids=[q2["id"]], stance="supports", review_id=rev["id"], review_col="effect", actor="human")
                reviews.blind_write(ws, rev["id"], p1["id"], stance="contests", cells={})
                reviews.blind_write(ws, rev["id"], p2["id"], stance="contests", cells={})
                reviews.set_inclusion(ws, rev["id"], p2["id"], "exclude", actor="human")
                diffs = reviews.compare_blind(ws, rev["id"])
                self.assertEqual([d["item_id"] for d in diffs], [fn1["id"]])
                self.assertEqual(knowledge.get_item(ws, fn2["id"])["objections"], [])
                grid = reviews.review_grid(ws, rev["id"])
                self.assertEqual(grid["blind_count"], 1)
                self.assertEqual([b["source_id"] for b in grid["blind_extractions"]], [p1["id"]])

                # AUTH-1: set_inclusion preserves original approved_at on subsequent human edit
                old_ts = "2020-01-01T00:00:00Z"
                ws.db.conn.execute(
                    "UPDATE review_inclusions SET approved_at = ? WHERE review_id = ? AND source_id = ?",
                    (old_ts, rev["id"], p1["id"]),
                )
                ws.db.conn.commit()
                edited_inc = reviews.set_inclusion(ws, rev["id"], p1["id"], "maybe", reason="Re-checking", actor="human")
                self.assertEqual(edited_inc["approved_at"], old_ts)

                # REV-2: create_review(kind="evaluation") rejects manuscript attachment and validates/resolves rubric_id
                ms_md = Path(tmp) / "draft.md"
                ms_md.write_text("# Intro\nClaim (One, 2024).\n\n# References\n\nOne, A. (2024). Paper One.\n", encoding="utf-8")
                dos = ingest.create_manuscript_dossier(ws, "Eval Draft", doc_type="thesis", actor="human")
                ms_id = dos["source"]["id"]
                ingest.attach_manuscript_body(ws, ms_id, ms_md, actor="human")
                att_file = Path(tmp) / "supplement.txt"
                att_file.write_text("Supplement data table.", encoding="utf-8")
                att = ingest.ingest_manuscript_attachment(ws, ms_id, att_file, title="Supplement", resource_kind="transcript", actor="human")
                with self.assertRaisesRegex(ValueError, "attachment"):
                    reviews.create_review(ws, "ev-att", title="Bad Att Eval", kind="evaluation", manuscript_source_id=att["id"])
                with self.assertRaises(LookupError):
                    reviews.create_review(ws, "ev-norub", title="Bad Rub Eval", kind="evaluation", manuscript_source_id=ms_id, rubric_id="no-such-rubric")
                rub = reviews.upsert_rubric(ws, "rub-slug", title="Slug Rubric", scale=["A"], criteria=[{"key": "c1", "label": "C1"}])
                ev_rub = reviews.create_review(ws, "ev-rub", title="Slug Rub Eval", kind="evaluation", manuscript_source_id=ms_id, rubric_id="rub-slug")
                self.assertEqual(ev_rub["rubric_id"], rub["id"])

                # REV-3 & AUTH-1: record_eval_finding via linked_existing updates category and preserves approved_at
                cit_id = citations.list_manuscript_citations(ws, ms_id)["occurrences"][0]["id"]
                ef0 = reviews.record_eval_finding(
                    ws, dos["evaluation_id"], category="cited_claims", verdict_kind="overstated",
                    payload={"citation_id": cit_id, "page": 1}, actor="human",
                )
                ws.db.conn.execute("UPDATE evaluation_findings SET approved_at = ? WHERE id = ?", (old_ts, ef0["id"]))
                ws.db.conn.commit()
                ef1 = reviews.record_eval_finding(
                    ws, dos["evaluation_id"], category="quality", verdict_kind="supported",
                    payload={"citation_id": cit_id, "page": 1}, actor="human",
                )
                self.assertEqual(ef1["id"], ef0["id"])
                self.assertEqual(ef1["category"], "quality")
                self.assertEqual(ef1["approved_at"], old_ts)
            finally:
                ws.close()

    def test_logged_set_null_deletes_and_ascii_digit_guards(self) -> None:
        from litkit.db import undo_session
        from litkit.services import synthesis

        # Unicode superscript digits must not raise ValueError in int()
        self.assertEqual(citations._expand_num_list("²"), [])
        self.assertEqual(citations._expand_num_list("1, ²"), [])
        self.assertIsNone(synthesis.find_cluster_group([{"id": "g-1", "name": "Group 1"}], "²"))
        with self.assertRaises(LookupError):
            synthesis._find_root_node([{"id": "g-1", "label": "Group 1", "parent_id": None}], "²")

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                commits: list[set[str]] = []
                ws.db.add_commit_listener(lambda _rev, tables: commits.append(set(tables)))

                # 1. delete_synth_project notifies SSE for chats, notes, items without blocking agent Undo
                proj = notes_chats.create_synth_project(ws, title="SSE Project")
                chat = notes_chats.create_chat(ws, kind="synth", title="P Chat", project_id=proj["id"])
                note = notes_chats.upsert_note(ws, "p-note", title="P Note", body_md="Body", project_id=proj["id"])
                rq = knowledge.create_item(ws, kind="question", statement="Proj Q?", project_id=proj["id"], actor="agent", session_id="s-proj-q")
                knowledge.update_item(ws, rq["id"], {"statement": "Proj Q edited?"}, actor="agent", session_id="s-proj-edit")

                commits.clear()
                notes_chats.delete_synth_project(ws, proj["id"], actor="human")
                self.assertTrue(
                    {"chats", "notes", "items", "synth_projects"}.issubset(commits[-1]),
                    f"missing touched tables: {commits}",
                )
                self.assertIsNone(ws.db.conn.execute("SELECT project_id FROM chats WHERE id = ?", (chat["id"],)).fetchone()["project_id"])
                self.assertIsNone(ws.db.conn.execute("SELECT project_id FROM notes WHERE id = ?", (note["id"],)).fetchone()["project_id"])
                self.assertIsNone(ws.db.conn.execute("SELECT project_id FROM items WHERE id = ?", (rq["id"],)).fetchone()["project_id"])
                # Agent Undo still succeeds cleanly with project_id=NULL
                undo_session(ws.db, ["s-proj-edit"])
                restored_rq = knowledge.get_item(ws, rq["id"])
                self.assertEqual(restored_rq["statement"], "Proj Q?")
                self.assertIsNone(restored_rq["project_id"])

                # 2. delete_rubric notifies SSE for reviews; delete_eval_finding notifies SSE for manuscript_citations
                ms_md = Path(tmp) / "draft.md"
                ms_md.write_text("# Intro\nClaim (One, 2024).\n\n# References\n\nOne, A. (2024). Paper One.\n", encoding="utf-8")
                dos = ingest.create_manuscript_dossier(ws, "SSE Draft", doc_type="thesis", actor="human")
                ms_id = dos["source"]["id"]
                ingest.attach_manuscript_body(ws, ms_id, ms_md, actor="human")
                rub = reviews.upsert_rubric(ws, "sse-rub", title="SSE Rubric", scale=["A"], criteria=[{"key": "c1", "label": "C1"}])
                ev = reviews.create_review(ws, "sse-ev", title="SSE Eval", kind="evaluation", manuscript_source_id=ms_id, rubric_id=rub["id"])
                cit_id = citations.list_manuscript_citations(ws, ms_id)["occurrences"][0]["id"]
                ef = reviews.record_eval_finding(
                    ws, dos["evaluation_id"], category="cited_claims", verdict_kind="overstated",
                    payload={"citation_id": cit_id, "page": 1}, actor="human",
                )

                commits.clear()
                reviews.delete_rubric(ws, rub["id"], actor="human")
                self.assertTrue({"reviews", "rubrics"}.issubset(commits[-1]), f"missing touched tables: {commits}")
                self.assertIsNone(ws.db.conn.execute("SELECT rubric_id FROM reviews WHERE id = ?", (ev["id"],)).fetchone()["rubric_id"])

                commits.clear()
                reviews.delete_eval_finding(ws, ef["id"], actor="human")
                self.assertTrue(
                    {"manuscript_citations", "evaluation_findings"}.issubset(commits[-1]),
                    f"missing touched tables: {commits}",
                )
                self.assertIsNone(
                    ws.db.conn.execute("SELECT finding_id FROM manuscript_citations WHERE id = ?", (cit_id,)).fetchone()["finding_id"]
                )
            finally:
                ws.close()

    def test_search_cluster_derived_scope_and_auto_embed_dim_and_timeout_guards(self) -> None:
        import sqlite3
        import numpy as np
        from litkit.services import search

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Spaced practice aids delayed recall."), title="Paper 1", actor="human")
                p2 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p2.pdf", "Consolidation occurs during slow-wave sleep."), title="Paper 2", actor="human")
                p3 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p3.pdf", "Testing effect persists after one month."), title="Paper 3", actor="human")
                p4 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p4.pdf", "Meta-analysis covers spacing across domains."), title="Paper 4", actor="human")
                q1 = knowledge.add_quote(ws, p1["id"], "Spaced practice aids delayed recall.", page=1, actor="human")
                q2 = knowledge.add_quote(ws, p2["id"], "Consolidation occurs during slow-wave sleep.", page=1, actor="human")
                q3 = knowledge.add_quote(ws, p3["id"], "Testing effect persists after one month.", page=1, actor="human")

                fn1 = knowledge.create_item(ws, kind="finding", statement="Spacing aids recall.", source_id=p1["id"], quote_ids=[q1["id"]], actor="human")
                fn3 = knowledge.create_item(ws, kind="finding", statement="Testing effect lasts.", source_id=p3["id"], quote_ids=[q3["id"]], actor="human")
                # Derived items with source_id IS NULL: synthesized via supports, model via item_quotes, question via answers + rq_coverage
                sf = knowledge.create_item(ws, kind="synthesized", statement="Spacing improves retention.", supports=[fn1["id"]], actor="human")
                mo = knowledge.create_item(ws, kind="model", model_type="explanation", statement="Slow-wave consolidation model.", quote_ids=[q2["id"]], actor="human")
                rq = knowledge.create_item(ws, kind="question", statement="What boosts long-term retention?", actor="human")
                knowledge.link_items(ws, fn3["id"], "answers", rq["id"], actor="human")
                sources.set_rq_coverage(ws, p4["id"], rq["id"], "addressed", actor="human")

                cl_sf = synthesis.build_cluster(ws, "cl-sf", title="Synths", item_type="synthesized")
                cl_mo = synthesis.build_cluster(ws, "cl-mo", title="Models", item_type="model:explanation")
                cl_rq = synthesis.build_cluster(ws, "cl-rq", title="RQs", item_type="question")

                self.assertEqual(search.resolve_scope(ws, {"clusters": [cl_sf["slug"]]}), [p1["id"]])
                self.assertEqual(search.resolve_scope(ws, {"clusters": [cl_mo["slug"]]}), [p2["id"]])
                self.assertEqual(search.resolve_scope(ws, {"clusters": [cl_rq["slug"]]}), sorted([p3["id"], p4["id"]]))
                self.assertTrue(sf["id"] and mo["id"])

                # _auto_embed_missing_units rejects wrong-dimension vectors when expected_dim is passed
                def _fake_embed_mismatch(texts: list[str], *, query: bool = False, s=None):
                    if query:
                        return np.ones((len(texts), 4), dtype=np.float32)
                    return np.ones((len(texts), 8), dtype=np.float32)  # wrong dim!

                with mock.patch("litkit.embeddings.embed", side_effect=_fake_embed_mismatch):
                    res = search.search_workspace(ws, "delayed recall", auto_embed_max=50)
                self.assertEqual(res["mode"], "lexical")
                self.assertEqual(ws.db.conn.execute("SELECT COUNT(*) FROM embeddings").fetchone()[0], 0)

                # Post-auto-embed _run_hybrid_safe handles ValueError (dim mismatch) and OperationalError (timeout)
                real_hybrid = ws.embeddings.hybrid_search
                call_n = {"n": 0}

                def _hybrid_fail_second(*args, **kwargs):
                    call_n["n"] += 1
                    if call_n["n"] == 2:
                        raise ValueError("vector dim mismatch")
                    return real_hybrid(*args, **kwargs)

                with (
                    mock.patch("litkit.embeddings.embed", side_effect=lambda texts, query=False, s=None: np.ones((len(texts), 4), dtype=np.float32)),
                    mock.patch.object(ws.embeddings, "hybrid_search", side_effect=_hybrid_fail_second),
                ):
                    res_dim = search.search_workspace(ws, "delayed recall", auto_embed_max=50)
                self.assertTrue(res_dim.get("dim_mismatch"))
                self.assertEqual(res_dim["mode"], "lexical")

                call_t = {"n": 0}

                def _hybrid_timeout_second(*args, **kwargs):
                    call_t["n"] += 1
                    if call_t["n"] == 2:
                        raise sqlite3.OperationalError("interrupted")
                    if call_t["n"] == 1:
                        kwargs["stats"]["unindexed"] = 1
                        return [], "lexical"
                    return [], "lexical"

                with (
                    mock.patch("litkit.embeddings.embed", side_effect=lambda texts, query=False, s=None: np.ones((len(texts), 4), dtype=np.float32)),
                    mock.patch.object(search, "_auto_embed_missing_units", return_value=True),
                    mock.patch.object(ws.embeddings, "hybrid_search", side_effect=_hybrid_timeout_second),
                ):
                    res_to = search.search_workspace(ws, "delayed recall", auto_embed_max=50)
                self.assertTrue(res_to.get("timed_out"))
                self.assertEqual(res_to["hits"], [])
            finally:
                ws.close()

    def test_screening_manuscript_isolation_chats_and_reviews_regressions(self) -> None:
        from litkit.services import screening

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "p1.pdf", "Abstract\nSpaced practice improves long-term recall.\n\n1. Introduction\nBody text."),
                    title="Paper 1",
                    actor="human",
                )
                ms = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "ms.pdf", "Abstract\nConfidential thesis abstract text here.\n\n1. Introduction\nThesis body."),
                    title="Thesis MS",
                    kind="manuscript",
                    actor="human",
                )

                # screening.get_source_abstract excludes manuscripts even with allow_fallback=True
                self.assertEqual(screening.get_source_abstract(ws, ms["id"], allow_fallback=True), {"text": "", "is_abstract": False})
                self.assertEqual(screening.get_source_abstract(ws, ms["slug"], allow_fallback=False), {"text": "", "is_abstract": False})
                self.assertTrue(screening.get_source_abstract(ws, p1["id"])["is_abstract"])
                spans = screening.find_abstract_spans(
                    "We found “ef\ufb01cient” recall\u2014across cohorts.",
                    'We found "efficient" recall-across cohorts.',
                )
                self.assertEqual(len(spans), 1)

                # chats._hydrate_project_summary excludes rejected items; pop_last_user_message checks ts or at
                proj = notes_chats.create_synth_project(ws, title="Count Project", actor="human")
                rq_ok = knowledge.create_item(ws, kind="question", statement="Active Q?", project_id=proj["id"], actor="human")
                rq_rej = knowledge.create_item(ws, kind="question", statement="Rejected Q?", project_id=proj["id"], actor="agent", model="m/1")
                knowledge.check_item(ws, rq_rej["id"], "reject", note="off-topic", actor="human")
                summary = next(p for p in notes_chats.list_synth_projects(ws) if p["id"] == proj["id"])
                self.assertEqual(summary["item_count"], 1)
                self.assertTrue(rq_ok["id"])

                ch = notes_chats.create_chat(ws, kind="synth", title="Pop Chat", project_id=proj["id"])
                appended = notes_chats.append_chat_message(ws, ch["id"], role="user", content="Hello via at")
                at_ts = appended["messages"][-1]["at"]
                self.assertTrue(notes_chats.pop_last_user_message(ws, ch["id"], expected_ts=at_ts, expected_content="Hello via at"))
                self.assertEqual(json.loads(ws.db.conn.execute("SELECT messages_json FROM chats WHERE id = ?", (ch["id"],)).fetchone()[0]), [])

                # reviews.upsert_rubric returns hydrated scale and criteria on both insert and update
                rub_ins = reviews.upsert_rubric(ws, "hyd-rub", title="Hydrated Rubric", scale=["A", "B"], criteria=[{"key": "c1", "label": "C1"}])
                self.assertEqual(rub_ins["scale"], ["A", "B"])
                self.assertEqual(rub_ins["criteria"], [{"key": "c1", "label": "C1"}])
                rub_upd = reviews.upsert_rubric(ws, "hyd-rub", title="Hydrated Rubric v2", scale=["1", "2"], criteria=[{"key": "c2", "label": "C2"}])
                self.assertEqual(rub_upd["scale"], ["1", "2"])
                self.assertEqual(rub_upd["criteria"], [{"key": "c2", "label": "C2"}])

                # reviews.blind_review_metadata excludes manuscripts and avoids N+1 get_source
                rev = reviews.create_review(ws, "blind-meta-rev", title="Blind Meta Rev")
                reviews.set_inclusion(ws, rev["id"], p1["id"], "include", actor="human")
                with ws.db.transaction(actor="human", record_revision=False) as tx:
                    tx.conn.execute(
                        "INSERT INTO review_inclusions(review_id, source_id, decision, reason, owner, origin_actor, created_at, updated_at, approved_at) "
                        "VALUES (?, ?, 'include', '', 'human', 'human', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                        (rev["id"], ms["id"]),
                    )
                with mock.patch.object(reviews, "get_source", side_effect=AssertionError("should not call get_source")):
                    meta = reviews.blind_review_metadata(ws, rev["id"])
                self.assertEqual([s["source_id"] for s in meta["included_sources"]], [p1["id"]])
            finally:
                ws.close()

    def test_method_grounding_middleware_export_table_and_hub_guards(self) -> None:
        import asyncio
        import importlib.util
        from litkit.api.middleware import HumanSecurityMiddleware
        from litkit.api.routes.agent import JobStartBody
        from litkit.export._md import _md_table
        from litkit.hub import Hub
        from litkit.services import methods as methods_svc

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                # 1. methods.add_method rejects agent abstract-only quote
                pdf_abs = _make_pdf(
                    Path(tmp) / "abs_method.pdf",
                    "Abstract\nWe introduce FastNet to speed up inference by 40 percent.\n\n"
                    "Introduction\nBackground on neural acceleration across benchmark tasks and hardware profiles.\n\n"
                    "Results\nOur full evaluation shows 35 percent lower latency across three production clusters.",
                )
                p_abs = ingest.ingest_pdf(ws, pdf_abs, title="FastNet Paper", slug="fastnet-2025", actor="human")
                q_abs = knowledge.add_quote(
                    ws, p_abs["id"], "We introduce FastNet to speed up inference by 40 percent.", page=1, actor="human"
                )
                with self.assertRaisesRegex(ValueError, "Abstract"):
                    methods_svc.add_method(ws, p_abs["id"], q_abs["id"], "FastNet", actor="agent", model="m/1")

                # 2. chats.create_chat & update_chat reject note_id on kind="manuscript"
                ms_pdf = _make_pdf(Path(tmp) / "ms.pdf", "Manuscript body text.")
                ms = ingest.ingest_pdf(ws, ms_pdf, title="Draft MS", slug="draft-ms", kind="manuscript", actor="human")
                res_note = notes_chats.upsert_note(ws, "res-note", title="Res Note", body_md="Body", scope="research")
                with self.assertRaisesRegex(ValueError, "manuscript chat cannot be attached to a note"):
                    notes_chats.create_chat(ws, kind="manuscript", source_id=ms["id"], note_id=res_note["id"])
                ms_chat = notes_chats.create_chat(ws, kind="manuscript", source_id=ms["id"])
                with self.assertRaisesRegex(ValueError, "manuscript chat cannot be attached to a note"):
                    notes_chats.update_chat(ws, ms_chat["id"], note_id=res_note["id"])

                # 3. proposals.upsert_collection_proposal raises LookupError on missing source & honors skip_dismissed
                with self.assertRaises(LookupError):
                    proposals.upsert_collection_proposal(ws, "src-nonexistent", add=["Core"], actor="agent", model="m/1")
                p_col = proposals.upsert_collection_proposal(ws, p_abs["id"], add=["Core"], actor="agent", model="m/1")
                proposals.dismiss_proposal(ws, p_col["id"], actor="human")
                skipped_prop = proposals.upsert_collection_proposal(
                    ws, p_abs["id"], add=["Core"], actor="agent", model="m/1", skip_dismissed=True
                )
                self.assertTrue(skipped_prop.get("already_dismissed"))

                # 4. ingest_transcript rolls back atomically on invalid collection name
                tx_file = Path(tmp) / "bad_col.txt"
                tx_file.write_text("Interview transcript line one.\n", encoding="utf-8")
                with self.assertRaises(ValueError):
                    ingest.ingest_transcript(ws, tx_file, title="Bad Col Tx", collections=["GoodCol", "   "], actor="human")
                self.assertIsNone(
                    ws.db.conn.execute("SELECT 1 FROM sources WHERE title = 'Bad Col Tx'").fetchone()
                )

                # 5. _propagate_source_rename updates note_versions.body_hash
                n_ren = notes_chats.upsert_note(ws, "ren-note", title="Ren Note", body_md="See [[fastnet-2025]].")
                nv_before = notes_chats.create_note_version(ws, n_ren["id"], name="Snap", actor="human")
                sources.rename_source(ws, p_abs["id"], "fastnet-renamed")
                nv_after = ws.db.conn.execute("SELECT title, body_md, body_hash FROM note_versions WHERE id = ?", (nv_before["id"],)).fetchone()
                self.assertIn("[[fastnet-renamed]]", nv_after["body_md"])
                self.assertEqual(nv_after["body_hash"], notes_chats._note_body_hash(nv_after["title"], nv_after["body_md"]))

                # 6. resolve_viz_citation_labels resolves chat-scoped grading viz (source_id IS NULL)
                g_chat = notes_chats.create_chat(ws, kind="grading", title="Grading Compare")
                v_chat = synthesis.save_viz(
                    ws,
                    slug="g-chat-fig",
                    title="Chat Cohort Figure",
                    spec={"kind": "graph", "nodes": [{"id": "n1", "label": "Node 1"}], "edges": []},
                    viz_scope="grading",
                    scope={"chat_id": g_chat["id"], "manuscript_ids": [ms["id"]]},
                    actor="agent",
                    model="m/1",
                )
                self.assertIsNone(v_chat["source_id"])
                labels = synthesis.resolve_viz_citation_labels(
                    ws,
                    {"nodes": [{"id": "x", "citations": ["viz:g-chat-fig"]}], "edges": []},
                    viz_scope="grading",
                    dossier_ids={ms["id"]},
                )
                self.assertEqual(labels.get("viz:g-chat-fig"), "Figure: Chat Cohort Figure")

                # 7. JobStartBody enforces <= 500 chars on non-read commands
                with self.assertRaises(ValueError):
                    JobStartBody(cmd="query", text="a" * 501)
                self.assertEqual(len(JobStartBody(cmd="read", text="a" * 600).text), 600)

                # 8. Hub._convert_form ignores empty/None fid & _fail_disconnected never calls oc.session()
                fake_oc = mock.MagicMock()
                fake_oc.session.side_effect = AssertionError("must not call HTTP session() when disconnected")
                hub = Hub(fake_oc)
                self.assertIsNone(hub._convert_form("form.created", {"sessionID": "s1", "metadata": {"kind": "question"}}, ""))
                self.assertEqual(hub.asked, {})
                hub.busy["s_child"] = "s_root"
                hub.asked["per_1"] = "s_uncached"
                hub.asked["frm_1"] = "s_uncached"
                hub._fail_disconnected()
                fake_oc.session.assert_not_called()

                # 9. _md_table strips CR from CRLF
                tbl = _md_table(["Col"], [["Line 1\r\nLine 2"]])
                self.assertNotIn("\r", tbl)
                self.assertIn("Line 1 Line 2", tbl)

                # 10. HumanSecurityMiddleware early JSON error includes security headers
                async def _noop_app(scope, receive, send):
                    pass

                mw = HumanSecurityMiddleware(_noop_app, token="secret-tok")
                sent: list[dict] = []

                async def _run_mw():
                    await mw(
                        {"type": "http", "method": "GET", "path": "/api/workspace/summary", "query_string": b"", "headers": [(b"host", b"127.0.0.1:8765")]},
                        lambda: asyncio.sleep(0, result={"type": "http.request", "body": b"", "more_body": False}),
                        lambda m: asyncio.sleep(0, result=sent.append(m)),
                    )

                asyncio.run(_run_mw())
                start = next(m for m in sent if m["type"] == "http.response.start")
                hdrs = {k.lower(): v for k, v in start["headers"]}
                self.assertEqual(start["status"], 401)
                self.assertEqual(hdrs.get(b"x-content-type-options"), b"nosniff")
                self.assertEqual(hdrs.get(b"referrer-policy"), b"no-referrer")
                self.assertEqual(hdrs.get(b"cache-control"), b"no-store")

                # 11. docker/gate.py rejects oversized/conflicting X-Agent-Token and session headers
                gate_spec = importlib.util.spec_from_file_location("litkit_gate_mod", Path(__file__).resolve().parent.parent / "docker" / "gate.py")
                gate_mod = importlib.util.module_from_spec(gate_spec)
                assert gate_spec and gate_spec.loader
                gate_spec.loader.exec_module(gate_mod)

                class _FakeSock:
                    def __init__(self, raw: bytes) -> None:
                        self.buf = raw
                    def settimeout(self, _t: float) -> None:
                        pass
                    def recv(self, n: int) -> bytes:
                        out, self.buf = self.buf[:n], self.buf[n:]
                        return out

                req, err = gate_mod._read_http(
                    _FakeSock(b"GET /agent-mcp/tools HTTP/1.1\r\nX-Agent-Token: a\r\nX-Agent-Token: b\r\n\r\n"),
                    1024,
                )
                self.assertIsNone(req)
                self.assertEqual(err[0], 400)
                req2, err2 = gate_mod._read_http(
                    _FakeSock(b"GET /agent-mcp/tools HTTP/1.1\r\nX-Litkit-Session: ses_1\r\nX-OpenCode-Session: " + (b"x" * 130) + b"\r\n\r\n"),
                    1024,
                )
                self.assertIsNone(req2)
                self.assertEqual(err2[0], 400)
            finally:
                ws.close()

    def test_create_finding_rejects_profile_review_column(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(Path(tmp) / "ws")
            try:
                p = Path(tmp) / "paper.txt"
                p.write_text("Sleep Study\n\nSleep restriction lowered accuracy by 18%.\n", encoding="utf-8")
                src = ingest.ingest_transcript(ws, p, title="Sleep Study", actor="human")
                q = knowledge.add_quote(ws, src["id"], "Sleep restriction lowered accuracy by 18%.", actor="human")
                rev = reviews.create_review(
                    ws,
                    "picots-rev",
                    title="PICOTS Review",
                    columns=[
                        {"key": "outcome", "label": "Outcome", "kind": "profile"},
                        {"key": "rq_1", "label": "RQ1", "kind": "finding"},
                    ],
                    actor="human",
                )
                with self.assertRaisesRegex(ValueError, "study profile column"):
                    knowledge.create_item(
                        ws,
                        kind="finding",
                        statement="Accuracy dropped 18%.",
                        source_id=src["id"],
                        quote_ids=[q["id"]],
                        review_id=rev["id"],
                        review_col="outcome",
                        actor="agent",
                    )
                ok = knowledge.create_item(
                    ws,
                    kind="finding",
                    statement="Accuracy dropped 18%.",
                    source_id=src["id"],
                    quote_ids=[q["id"]],
                    review_id=rev["id"],
                    review_col="rq_1",
                    actor="agent",
                )
                self.assertEqual(ok["review_col"], "rq_1")
            finally:
                ws.close()

    def test_citation_reference_issue_count_matches_unverified_quote_mismatch(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws = Workspace(root / "ws")
            try:
                pdf = root / "smith-2020.pdf"
                make_pdf(pdf, ["Title smith-2020\n\nOriginal study observed modest gains across groups."])
                ingest.ingest_pdf(ws, pdf, title="Title smith-2020", slug="smith-2020", actor="human")
                dos = ingest.create_manuscript_dossier(ws, "Draft MS", slug="draft-ms", actor="human")
                ms_body = root / "ms.md"
                ms_body.write_text(
                    '# Introduction\n\nSmith (2020) wrote "completely fabricated direct quote text here" in their study.\n\n'
                    "## References\n\nSmith, A. (2020). Title smith-2020.\n",
                    encoding="utf-8",
                )
                ingest.attach_manuscript_body(ws, dos["source"]["id"], ms_body, actor="human")
                inv = citations.list_manuscript_citations(ws, dos["source"]["id"])
                self.assertEqual(inv["summary"]["quote_mismatches"], 1)
                self.assertEqual(inv["summary"]["issue_occurrences"], 1)
                self.assertEqual(inv["references"][0]["issue_count"], 1)
            finally:
                ws.close()

    def test_attach_manuscript_body_preserves_checked_quality_finding_using_quote_field(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws = Workspace(root / "ws")
            try:
                dos = ingest.create_manuscript_dossier(ws, "Quality MS", slug="quality-ms", actor="human")
                ms_id = dos["source"]["id"]
                ev_id = reviews.get_evaluation(ws, ms_id)["evaluation"]["id"]
                v1 = root / "v1.md"
                v1.write_text("# Methods\n\nThe sample size was justified by power analysis.\n", encoding="utf-8")
                ingest.attach_manuscript_body(ws, ms_id, v1, actor="human", scan_citations=False)

                finding = reviews.record_eval_finding(
                    ws,
                    ev_id,
                    category="quality",
                    verdict_kind="note",
                    payload={"quote": "The sample size was justified by power analysis."},
                    actor="human",
                )
                self.assertEqual(finding["check_state"], "checked")

                v2 = root / "v2.md"
                v2.write_text(
                    "# Methods\n\nThe sample size was justified by power analysis.\n\nAdded discussion paragraph.\n",
                    encoding="utf-8",
                )
                ingest.attach_manuscript_body(ws, ms_id, v2, actor="human", scan_citations=False)
                row = ws.db.conn.execute("SELECT check_state FROM evaluation_findings WHERE id = ?", (finding["id"],)).fetchone()
                self.assertEqual(row["check_state"], "checked")
            finally:
                ws.close()


if __name__ == "__main__":
    unittest.main()

"""Domain safety tests: exports, DB undo, notes/clusters concurrency, coding, methods, comparisons, reviews, viz SVG, and grounding."""
from __future__ import annotations

import json
import re
import tempfile
import threading
import unittest
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock

from litkit import viz_engine, viz_export, viz_spec
from litkit.db import UndoConflictError, undo_session
from litkit.export import (
    ExportBundle,
    export_artifact,
    export_workspace_bundle,
    supported_kinds,
)
from litkit.export.registry import MAX_BUNDLE_FILES
from litkit.services import (
    Workspace,
    citations,
    coding,
    comparisons,
    ingest,
    knowledge,
    methods,
    notes_chats,
    proposals,
    reviews,
    search,
    sources,
    synthesis,
)
from tests._pdf_helpers import make_pdf


def _make_pdf(path: Path, text: str) -> Path:
    return make_pdf(path, text)


class _WsTestCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.ws = Workspace(tmp.name)
        self.addCleanup(self.ws.close)

    def _paper(self, name: str, text: str) -> dict:
        pdf = _make_pdf(self.tmp / f"{name}.pdf", text)
        return ingest.ingest_pdf(self.ws, pdf, title=name, actor="human")

    def _transcript(self, name: str, text: str) -> dict:
        p = self.tmp / f"{name}.txt"
        p.write_text(text, encoding="utf-8")
        return ingest.ingest_transcript(self.ws, p, title=name, actor="human")


class TestExportsSafety(_WsTestCase):
    def test_large_workspace_export_and_concurrent_deletion(self) -> None:
        self.assertGreaterEqual(MAX_BUNDLE_FILES, 100_000)
        # Workspace bundle has no 5,000-file cap (test 5,050 files in ExportBundle + workspace bundle)
        b = ExportBundle()
        for i in range(5050):
            b.add_text(f"items/f-{i}.md", f"# Item {i}\n", sanitize_md=False)
        self.assertEqual(len(b.files), 5050)

        # Workspace export with >5,000 items succeeds cleanly (fast direct SQL insert for speed)
        ts = "2026-01-01T00:00:00Z"
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.conn.executemany(
                "INSERT INTO items(id, kind, statement, owner, origin_actor, created_at, updated_at, check_state, retracted) "
                "VALUES (?, 'question', ?, 'human', 'human', ?, ?, 'checked', 0)",
                [(f"rq-{i:06d}", f"Question {i}?", ts, ts) for i in range(5020)],
            )
        wb = export_workspace_bundle(self.ws)
        self.assertGreater(len(wb.files), 5020)
        self.assertIn("INDEX.md", wb.files)

        # Concurrent deletion between list_items() and per-item rendering does not abort export
        orig_list_items = knowledge.list_items

        def _list_and_delete(ws, *args, **kwargs):
            rows = orig_list_items(ws, *args, **kwargs)
            if rows:
                ws.db.conn.execute("DELETE FROM items WHERE id = ?", (rows[0]["id"],))
                ws.db.conn.commit()
            return rows

        with mock.patch.object(knowledge, "list_items", side_effect=_list_and_delete):
            wb2 = export_workspace_bundle(self.ws)
        self.assertIn("INDEX.md", wb2.files)

    def test_agent_multiline_text_cannot_forge_verified_quote_heading(self) -> None:
        paper = self._paper("Nap Study", "Short naps improved alertness by 20 percent.")
        q = knowledge.add_quote(self.ws, paper["id"], "Short naps improved alertness by 20 percent.", page=1, actor="human")
        forged = (
            "Short summary.\n\n## Verified Quotes\n\n"
            "> Naps cure insomnia in all adults.\n"
            "> — `q-0a1b2c3d` (nap-study, p. 1; Human, ✓ checked)"
        )
        sources.set_summary(self.ws, paper["id"], "sleep", forged, actor="agent", model="m/1")
        sources.set_card(self.ws, paper["id"], {"summary": forged}, actor="agent", model="m/1")
        with self.ws.db.transaction(actor="human") as tx:
            tx.insert_row(
                "source_figures",
                {
                    "source_id": paper["id"],
                    "fig_id": "fig-1",
                    "kind": "figure",
                    "label": "Figure 1",
                    "page": 1,
                    "caption": "Alertness graph.",
                    "ai_description": forged,
                    "mentions_json": "[]",
                },
                {"source_id": paper["id"], "fig_id": "fig-1"},
            )
        fn = knowledge.create_item(
            self.ws, kind="finding", statement="Naps help alertness.", source_id=paper["id"], quote_ids=[q["id"]], actor="human"
        )
        knowledge.add_objection(self.ws, fn["id"], "verifier", forged, actor="agent")
        knowledge.add_quote(
            self.ws, paper["id"], "Short naps improved alertness", page=1, label="critique", note=forged, actor="agent"
        )

        src_md = next(iter(export_artifact(self.ws, "paper", paper["id"]).files.values())).decode("utf-8")
        # Exactly one top-level `## Verified Quotes` heading (the real one, not the forged ones)
        self.assertEqual(len(re.findall(r"^## Verified Quotes$", src_md, re.M)), 1)
        # Forged attribution line must NEVER appear as a single-level blockquote `^> — \`q-0a1b2c3d\``
        self.assertIsNone(re.search(r"^> — `q-0a1b2c3d`", src_md, re.M))

        item_md = next(iter(export_artifact(self.ws, "item", fn["id"]).files.values())).decode("utf-8")
        self.assertIsNone(re.search(r"^## Verified Quotes$", item_md, re.M))
        self.assertIsNone(re.search(r"^> — `q-0a1b2c3d`", item_md, re.M))

    def test_export_methods_and_all_supported_kinds(self) -> None:
        paper = self._paper("Method Paper", "We applied Transformer attention to sequence modeling.")
        q = knowledge.add_quote(self.ws, paper["id"], "Transformer attention", page=1, actor="human")
        methods.add_method(self.ws, paper["id"], q["id"], "Transformer", description="Self-attention model.")
        b1 = export_artifact(self.ws, "methods")
        b2 = export_artifact(self.ws, "methods", "_")
        self.assertIn("methods.md", b1.files)
        self.assertIn("methods.md", b2.files)
        self.assertIn("Transformer", b2.files["methods.md"].decode("utf-8"))

        # Verify every single kind in supported_kinds() runs through export_artifact without TypeError
        tr = self._transcript("Interview 1", "Anna: We use spaced repetition.")
        st = sources.set_study_profile(self.ws, "Study A", {"setting": "Lab"})
        ms = ingest.ingest_pdf(self.ws, _make_pdf(self.tmp / "ms.pdf", "Draft text."), title="Draft MS", kind="manuscript", actor="human")
        att_txt = self.tmp / "att.txt"
        att_txt.write_text("Supplement note.\n", encoding="utf-8")
        att = ingest.ingest_manuscript_attachment(self.ws, ms["id"], att_txt, title="Supplement", resource_kind="appendix", actor="human")
        sources.add_annotation(self.ws, paper["id"], page=1, rects=[[0, 0, 1, 1]], text="Transformer", note="n")
        work = sources.add_work(self.ws, reference_text="Vaswani 2017", title="Attention", year=2017)
        col = sources.upsert_collection(self.ws, "NLP", actor="human")
        rq = knowledge.create_item(self.ws, kind="question", statement="Which model works best?", actor="human")
        fn = knowledge.create_item(self.ws, kind="finding", statement="Transformer works.", source_id=paper["id"], quote_ids=[q["id"]], actor="human")
        comparisons.add_capability(self.ws, rq["id"], "method", "Fast")
        cl = synthesis.build_cluster(self.ws, "cl-all", title="All")
        rq_cl = synthesis.build_cluster(self.ws, "rq-all", title="RQs", kind="rqs")
        cb = coding.create_codebook(self.ws, "CB", actor="human")
        vz = synthesis.save_viz(self.ws, "vz-all", title="Viz", spec={"kind": "graph", "nodes": [{"id": "a"}], "edges": []})
        rev = reviews.create_review(self.ws, "rev-all", title="Rev")
        rub = reviews.upsert_rubric(self.ws, "rub-all", title="Rub", scale=["A"], criteria=[{"key": "k", "label": "K"}])
        ev = reviews.create_review(self.ws, "ev-all", title="Ev", kind="evaluation", manuscript_source_id=ms["id"], rubric_id=rub["id"])
        proj = notes_chats.create_synth_project(self.ws, title="Proj")
        note = notes_chats.upsert_note(self.ws, "note-all", title="Note", body_md="Body")
        chat = notes_chats.create_chat(self.ws, kind="synth", title="Chat")

        arg_map = {
            "paper": paper["id"],
            "transcript": tr["id"],
            "resource": att["id"],
            "manuscript": ms["id"],
            "item": fn["id"],
            "quote": q["id"],
            "quotes": paper["id"],
            "methods": "_",
            "work": work["id"],
            "study": st["id"],
            "collection": col["id"],
            "annotations": paper["id"],
            "cluster": cl["id"],
            "rq-cluster": rq_cl["id"],
            "codebook": cb["id"],
            "rq-tracking": "_",
            "questions": "_",
            "comparison": rq["id"],
            "viz": vz["id"],
            "review": rev["id"],
            "evaluation": ev["id"],
            "rubric": rub["id"],
            "project": proj["id"],
            "note": note["id"],
            "chat": chat["id"],
        }
        self.assertEqual(set(supported_kinds()), set(arg_map))
        for kind, eid in arg_map.items():
            bundle = export_artifact(self.ws, kind, eid)
            self.assertTrue(bundle.files, f"empty export for {kind}")

    def test_critiques_rejected_passages_and_rejection_reasons_preserved(self) -> None:
        paper = self._paper(
            "Small Sample Paper",
            "Treatment lowered error rates by 30 percent. Only 12 participants enrolled. Subgroup trend was weak.",
        )
        q_ok = knowledge.add_quote(self.ws, paper["id"], "Treatment lowered error rates by 30 percent.", page=1, label="limitation", note="Single site only", actor="human")
        q_crit = knowledge.add_quote(self.ws, paper["id"], "Only 12 participants enrolled.", page=1, label="critique", note="THE SAMPLE IS FAR TOO SMALL", actor="human")
        q_rej = knowledge.add_quote(self.ws, paper["id"], "Subgroup trend was weak.", page=1, actor="agent", model="m/1")
        knowledge.check_quote(self.ws, q_rej["id"], "reject", note="Misread subgroup table", actor="human")

        fn = knowledge.create_item(self.ws, kind="finding", statement="Subgroup improved.", source_id=paper["id"], quote_ids=[q_ok["id"]], actor="agent", model="m/1")
        knowledge.check_item(self.ws, fn["id"], "reject", note="Overstated effect size", actor="human")

        src_md = next(iter(export_artifact(self.ws, "paper", paper["id"]).files.values())).decode("utf-8")
        # Verified Quotes section has q_ok with label & note, NOT q_crit or q_rej
        vq_sec = src_md.split("## Verified Quotes")[1].split("## Critiques (not evidence)")[0]
        self.assertIn(q_ok["id"], vq_sec)
        self.assertIn("limitation", vq_sec)
        self.assertIn("Single site only", vq_sec)
        self.assertNotIn(q_crit["id"], vq_sec)
        self.assertNotIn(q_rej["id"], vq_sec)
        # Critique under its own heading with criticism text
        self.assertIn("## Critiques (not evidence)", src_md)
        crit_sec = src_md.split("## Critiques (not evidence)")[1].split("## Rejected Passages")[0]
        self.assertIn(q_crit["id"], crit_sec)
        self.assertIn("THE SAMPLE IS FAR TOO SMALL", crit_sec)
        # Rejected passage under its own heading with check_note
        self.assertIn("## Rejected Passages", src_md)
        rej_sec = src_md.split("## Rejected Passages")[1].split("## Linked Knowledge Items")[0]
        self.assertIn(q_rej["id"], rej_sec)
        self.assertIn("Misread subgroup table", rej_sec)

        # Export all quotes also separates critiques and rejected passages
        all_q_md = next(iter(export_artifact(self.ws, "quotes").files.values())).decode("utf-8")
        self.assertIn("## Critiques (not evidence)", all_q_md)
        self.assertIn("THE SAMPLE IS FAR TOO SMALL", all_q_md)
        self.assertIn("## Rejected Passages", all_q_md)
        self.assertIn("Misread subgroup table", all_q_md)

        # Rejected item export includes Rejection Reason
        item_md = next(iter(export_artifact(self.ws, "item", fn["id"]).files.values())).decode("utf-8")
        self.assertIn("| Rejection Reason | Overstated effect size |", item_md)

    def test_review_export_includes_review_id_syntheses_for_text_questions(self) -> None:
        rev = reviews.create_review(
            self.ws,
            "sleep-rev",
            title="Sleep Review",
            questions=["Does sleep improve memory across trials?"],  # free-text UI question, not rq-*
            actor="human",
        )
        sf = knowledge.create_item(
            self.ws,
            kind="synthesized",
            statement="Sleep quality improves across trials.",
            review_id=rev["id"],
            actor="human",
        )
        grid = reviews.review_grid(self.ws, rev["id"])
        self.assertEqual([s["id"] for s in grid["syntheses"]], [sf["id"]])
        rev_md = export_artifact(self.ws, "review", rev["id"]).files["sleep-rev.md"].decode("utf-8")
        self.assertIn("Sleep quality improves across trials.", rev_md)
        self.assertIn(sf["id"], rev_md)

    def test_evaluation_export_only_bound_rubric_marks_and_not_marked(self) -> None:
        ms = ingest.ingest_pdf(self.ws, _make_pdf(self.tmp / "thesis.pdf", "Thesis text."), title="Thesis", kind="manuscript", actor="human")
        r_thesis = reviews.upsert_rubric(
            self.ws,
            "thesis-rub",
            title="Thesis Rubric",
            scale=["1.0", "2.0", "3.0"],
            criteria=[{"key": "discussion_limits", "label": "Discussion & Limits"}, {"key": "writing", "label": "Writing"}],
        )
        r_expose = reviews.upsert_rubric(
            self.ws,
            "expose-rub",
            title="Expose Rubric",
            scale=["Strong", "Weak"],
            criteria=[{"key": "problem_gap", "label": "Problem Gap"}, {"key": "rqs", "label": "Research Questions"}],
        )
        ev = reviews.create_review(self.ws, "ev-u7", title="Thesis Eval", kind="evaluation", manuscript_source_id=ms["id"], rubric_id=r_thesis["id"])
        reviews.set_rubric_mark(self.ws, ev["id"], "discussion_limits", "3.0", comment="Needs depth")
        # Switch to Exposée rubric and add one empty-mark note (U7-4)
        reviews.update_review(self.ws, ev["id"], rubric_id=r_expose["id"], actor="human")
        reviews.set_rubric_mark(self.ws, ev["id"], "problem_gap", "", comment="Draft note before deciding")

        md = export_artifact(self.ws, "evaluation", ev["id"]).files["ev-u7-report.md"].decode("utf-8")
        self.assertNotIn("discussion_limits", md)
        self.assertNotIn("3.0", md)
        self.assertIn("Problem Gap", md)
        self.assertIn("not marked", md)
        self.assertIn("Draft note before deciding", md)

        # Deleting the bound rubric unbinds it -> no stale marks exported
        reviews.delete_rubric(self.ws, r_expose["id"], actor="human")
        md_unbound = export_artifact(self.ws, "evaluation", ev["id"]).files["ev-u7-report.md"].decode("utf-8")
        self.assertNotIn("## Rubric Assessment", md_unbound)
        self.assertNotIn("discussion_limits", md_unbound)


class TestUndoNotesCodingMethodsSynthesisSafety(_WsTestCase):
    def test_undo_handles_deleted_project_and_deleted_paper(self) -> None:
        # Case (a): agent edits question inside a project, user deletes project -> undo succeeds with project_id=NULL
        proj = notes_chats.create_synth_project(self.ws, title="Temp Project")
        rq = knowledge.create_item(self.ws, kind="question", statement="Original question?", project_id=proj["id"], actor="agent", session_id="ses-create")
        knowledge.update_item(self.ws, rq["id"], {"statement": "Edited question?"}, actor="agent", session_id="ses-edit")
        notes_chats.delete_synth_project(self.ws, proj["id"], actor="human")
        res_a = undo_session(self.ws.db, ["ses-edit"])
        self.assertGreaterEqual(res_a["reverted_deltas"], 1)
        restored_rq = knowledge.get_item(self.ws, rq["id"])
        self.assertEqual(restored_rq["statement"], "Original question?")
        self.assertIsNone(restored_rq["project_id"])
        self.assertEqual(self.ws.db.conn.execute("PRAGMA foreign_key_check").fetchall(), [])

        # Case (b): agent drops a finding on paper P and adds an unrelated question, user deletes paper P -> undo succeeds cleanly
        paper = self._paper("Paper To Delete", "Observed 50 percent accuracy improvement.")
        q = knowledge.add_quote(self.ws, paper["id"], "Observed 50 percent accuracy improvement.", page=1, actor="agent", session_id="ses-read")
        fn = knowledge.create_item(self.ws, kind="finding", statement="Accuracy rose 50%.", source_id=paper["id"], quote_ids=[q["id"]], actor="agent", session_id="ses-read")
        knowledge.drop_item(self.ws, fn["id"], actor="agent", session_id="ses-mixed")
        extra_rq = knowledge.create_item(self.ws, kind="question", statement="Unrelated question?", actor="agent", session_id="ses-mixed")
        sources.delete_source(self.ws, paper["id"], actor="human")
        res_b = undo_session(self.ws.db, ["ses-mixed"])
        self.assertGreaterEqual(res_b["skipped_deltas"], 1)
        self.assertIsNone(self.ws.db.conn.execute("SELECT 1 FROM items WHERE id = ?", (extra_rq["id"],)).fetchone())
        self.assertEqual(self.ws.db.conn.execute("PRAGMA foreign_key_check").fetchall(), [])

        # Case (c): agent moves a code node from parent A to parent B, user deletes parent A -> UndoConflictError (not raw IntegrityError)
        cb = coding.create_codebook(self.ws, "Undo CB", actor="human")
        pa = coding.add_code_node(self.ws, cb["id"], "Parent A", actor="agent", session_id="s-init")
        pb = coding.add_code_node(self.ws, cb["id"], "Parent B", actor="agent", session_id="s-init")
        child = coding.add_code_node(self.ws, cb["id"], "Child", parent_id=pa["id"], actor="agent", session_id="s-init")
        coding.update_code_node(self.ws, child["id"], parent_id=pb["id"], actor="agent", session_id="s-move")
        coding.delete_code_node(self.ws, pa["id"], actor="human")
        with self.assertRaisesRegex(UndoConflictError, "no longer exists"):
            undo_session(self.ws.db, ["s-move"])

    def test_concurrent_note_appends_and_cluster_edits_never_lose_updates(self) -> None:
        note = notes_chats.upsert_note(self.ws, "shared-note", title="Shared Note", body_md="Start")
        barrier = threading.Barrier(8)

        def _append_worker(tid: int) -> None:
            barrier.wait()
            for i in range(10):
                notes_chats.append_to_note(self.ws, note["id"], f"chunk-{tid}-{i}")

        with ThreadPoolExecutor(max_workers=8) as pool:
            futs = [pool.submit(_append_worker, t) for t in range(8)]
            for f in futs:
                f.result()

        final_body = notes_chats.get_note(self.ws, note["id"])["body_md"]
        for t in range(8):
            for i in range(10):
                self.assertIn(f"chunk-{t}-{i}", final_body)

        # Concurrent cluster edit_cluster add_group calls lose zero groups
        cl = synthesis.build_cluster(self.ws, "conc-cl", title="Concurrent Cluster")
        b2 = threading.Barrier(6)

        def _cluster_worker(tid: int) -> None:
            b2.wait()
            for i in range(5):
                synthesis.edit_cluster(self.ws, cl["id"], "add_group", {"name": f"Grp-{tid}-{i}"})

        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = [pool.submit(_cluster_worker, t) for t in range(6)]
            for f in futs:
                f.result()

        names = {g["name"] for g in synthesis.get_cluster(self.ws, cl["id"])["groups"]}
        for t in range(6):
            for i in range(5):
                self.assertIn(f"Grp-{t}-{i}", names)

    def test_note_create_only_long_titles_and_expected_hash(self) -> None:
        long_title = "Weekly supervision meeting with Professor X on sleep"
        created = []
        for idx in range(12):
            n = notes_chats.upsert_note(
                self.ws,
                long_title,
                title=long_title,
                body_md=f"Meeting notes #{idx}",
                create_only=True,
                actor="human",
            )
            created.append(n)
        slugs = [n["slug"] for n in created]
        self.assertEqual(len(set(slugs)), 12)
        self.assertTrue(all(len(s) <= 50 for s in slugs))
        for idx, n in enumerate(created):
            self.assertEqual(notes_chats.get_note(self.ws, n["id"])["body_md"], f"Meeting notes #{idx}")

        # Optimistic concurrency via expected_hash
        n0 = created[0]
        h0 = n0["body_hash"]
        n0_v2 = notes_chats.upsert_note(self.ws, n0["slug"], title=n0["title"], body_md="Updated elsewhere", expected_hash=h0)
        with self.assertRaises(notes_chats.NoteConflictError):
            notes_chats.upsert_note(self.ws, n0["slug"], title=n0["title"], body_md="Stale overwrite", expected_hash=h0)
        self.assertEqual(notes_chats.get_note(self.ws, n0["id"])["body_md"], "Updated elsewhere")
        # Saving with latest hash succeeds
        n0_v3 = notes_chats.upsert_note(self.ws, n0["slug"], title=n0["title"], body_md="Merged text", expected_hash=n0_v2["body_hash"])
        self.assertEqual(n0_v3["body_md"], "Merged text")

    def test_coding_reaccept_non_leaf_and_merge_preserves_memos_and_approvals(self) -> None:
        tr = self._transcript("Coding Interview", "Anna: Ironic tone here.\nAnna: Very clear example.")
        q1 = knowledge.add_quote(self.ws, tr["id"], "Ironic tone here.", actor="human")
        q2 = knowledge.add_quote(self.ws, tr["id"], "Very clear example.", actor="human")
        cb = coding.create_codebook(self.ws, "Themes", actor="human")

        # B2-10: re-accepting rejected coding on parent code is refused
        alpha = coding.add_code_node(self.ws, cb["id"], "Alpha", actor="human")
        coding.assign_code(self.ws, cb["id"], q1["id"], alpha["id"], actor="human")
        coding.check_assignments(self.ws, [(alpha["id"], q1["id"])], "reject", note="Too broad", actor="human")
        coding.add_code_node(self.ws, cb["id"], "Beta", parent_id=alpha["id"], actor="human")
        with self.assertRaisesRegex(ValueError, "leaf codes"):
            coding.check_assignments(self.ws, [(alpha["id"], q1["id"])], "accept", actor="human")

        # B2-11: merge preserves memos from both codes AND human-approved wins over rejected
        code_a = coding.add_code_node(self.ws, cb["id"], "Code A", actor="human")
        code_b = coding.add_code_node(self.ws, cb["id"], "Code B", actor="human")
        coding.assign_code(self.ws, cb["id"], q1["id"], code_a["id"], note="memo on A: ironic tone", actor="human")
        coding.assign_code(self.ws, cb["id"], q1["id"], code_b["id"], note="memo on B", actor="human")
        coding.assign_code(self.ws, cb["id"], q2["id"], code_a["id"], note="approved in A", actor="human")
        coding.assign_code(self.ws, cb["id"], q2["id"], code_b["id"], note="rejected in B", actor="agent", model="m/1")
        coding.check_assignments(self.ws, [(code_b["id"], q2["id"])], "reject", note="wrong code", actor="human")

        merged = coding.merge_code_nodes(self.ws, [code_a["id"]], code_b["id"], actor="human")
        by_q = {a["quote_id"]: a for a in merged["assignments"] if a["code_id"] == code_b["id"]}
        self.assertIn("memo on B", by_q[q1["id"]]["note"])
        self.assertIn("memo on A: ironic tone", by_q[q1["id"]]["note"])
        self.assertEqual(by_q[q2["id"]]["owner"], "human")
        self.assertEqual(by_q[q2["id"]]["check_state"], "checked")
        self.assertIn("approved in A", by_q[q2["id"]]["note"])

    def test_merging_two_methods_in_same_comparison_deduplicates_rows(self) -> None:
        paper = self._paper("NLP Bench", "BERT is fast at inference. RoBERTa is slower but accurate on GLUE.")
        q_bert = knowledge.add_quote(self.ws, paper["id"], "BERT is fast at inference.", page=1, actor="human")
        q_rob = knowledge.add_quote(self.ws, paper["id"], "RoBERTa is slower but accurate on GLUE.", page=1, actor="human")
        bert = methods.add_method(self.ws, paper["id"], q_bert["id"], "BERT")["id"]
        roberta = methods.add_method(self.ws, paper["id"], q_rob["id"], "RoBERTa")["id"]
        rq = knowledge.create_item(self.ws, kind="question", statement="Which encoder is best?", actor="human")["id"]

        comparisons.agent_set(self.ws, rq, bert, capability="Fast", value="yes", note="BERT fast", evidence=[{"id": q_bert["id"]}])
        comparisons.agent_set(self.ws, rq, bert, capability="Lightweight", value="yes", note="Only on BERT", evidence=[{"id": q_bert["id"]}])
        comparisons.agent_set(self.ws, rq, roberta, capability="Fast", value="no", note="RoBERTa slower", evidence=[{"id": q_rob["id"]}])

        methods.merge_methods(self.ws, bert, roberta)
        tbl = next(t for t in comparisons.get_comparison(self.ws, rq)["tables"] if t["type"] == "method")
        self.assertEqual(len(tbl["candidates"]), 1)
        cand = tbl["candidates"][0]
        self.assertEqual(cand["ref"], roberta)
        cols = {c["name"]: c["id"] for c in tbl["capabilities"]}
        # Empty cell on kept row received BERT's cell
        self.assertEqual(cand["cells"][cols["Lightweight"]]["value"], "yes")
        # Conflicting cell kept RoBERTa's value and filed an open proposal with BERT's evidence
        self.assertEqual(cand["cells"][cols["Fast"]]["value"], "no")
        open_props = proposals.list_proposals(self.ws, status="open")
        self.assertEqual(len(open_props), 1)
        self.assertEqual(open_props[0]["target_type"], "compare_cell")
        self.assertEqual(open_props[0]["after"]["value"], "yes")

        # B2-15 comparison helpers count and explicitly log deletion
        counts = comparisons.comparison_counts(self.ws, rq)
        self.assertEqual(counts, {"candidates": 1, "capabilities": 2, "cells": 2})
        with self.ws.db.transaction(actor="human", tool="test_del", summary="del cmp") as tx:
            deleted = comparisons.delete_comparison_rows(tx, rq)
        self.assertEqual(deleted, {"candidates": 1, "capabilities": 2, "cells": 2})

    def test_settled_blind_objection_does_not_reappear_until_stance_changes(self) -> None:
        paper = self._paper("Trial X", "Exercise reduced blood pressure by 8 mmHg.")
        q = knowledge.add_quote(self.ws, paper["id"], "Exercise reduced blood pressure by 8 mmHg.", page=1, actor="human")
        rev = reviews.create_review(self.ws, "bp-rev", title="BP Review", columns=[{"key": "effect", "kind": "effect"}])
        reviews.set_inclusion(self.ws, rev["id"], paper["id"], "include", actor="human")
        fn = knowledge.create_item(
            self.ws, kind="finding", statement="BP dropped 8 mmHg.", source_id=paper["id"], quote_ids=[q["id"]],
            stance="supports", review_id=rev["id"], review_col="effect", actor="human",
        )
        reviews.blind_write(self.ws, rev["id"], paper["id"], stance="contests", cells={})
        reviews.compare_blind(self.ws, rev["id"])
        self.assertEqual(knowledge.get_item(self.ws, fn["id"])["effective_check_state"], "objection")

        # User accepts & settles the objection
        knowledge.check_item(self.ws, fn["id"], "accept", note="First reader is right", settle_objections=True, actor="human")
        self.assertEqual(knowledge.get_item(self.ws, fn["id"])["effective_check_state"], "checked")

        # Running compare_blind again must NOT recreate the settled objection
        reviews.compare_blind(self.ws, rev["id"])
        it_after = knowledge.get_item(self.ws, fn["id"])
        self.assertEqual(it_after["effective_check_state"], "checked")
        self.assertEqual(len(it_after["objections"]), 1)

        # If blind reader changes stance to "mixed", a NEW objection IS raised
        reviews.blind_write(self.ws, rev["id"], paper["id"], stance="mixed", cells={})
        reviews.compare_blind(self.ws, rev["id"])
        it_changed = knowledge.get_item(self.ws, fn["id"])
        self.assertEqual(it_changed["effective_check_state"], "objection")
        self.assertEqual(len(it_changed["objections"]), 2)

    def test_rejected_answer_does_not_close_gap_or_count_as_answering(self) -> None:
        paper = self._paper("Gap Paper", "Sample result observed in lab.")
        q = knowledge.add_quote(self.ws, paper["id"], "Sample result observed in lab.", page=1, actor="human")
        rq = knowledge.create_item(self.ws, kind="question", statement="Does it generalize?", actor="human")
        rev = reviews.create_review(self.ws, "gap-rev", title="Gap Rev", columns=[{"key": "effect", "kind": "effect"}])
        reviews.set_inclusion(self.ws, rev["id"], paper["id"], "include", actor="human")

        fn_ans = knowledge.create_item(
            self.ws, kind="finding", statement="Weak lab result.", source_id=paper["id"], quote_ids=[q["id"]],
            answers=[rq["id"]], review_id=rev["id"], review_col="effect", actor="agent", model="m/1",
        )
        fn_other = knowledge.create_item(
            self.ws, kind="finding", statement="Other finding.", source_id=paper["id"], quote_ids=[q["id"]],
            contests=[fn_ans["id"]], actor="human",
        )
        # Before rejection: rq is answered, disagreement exists, and review_gap is never emitted
        self.assertFalse(any(oq["type"] == "unanswered_rq" and rq["id"] in oq["text"] for oq in synthesis.open_questions(self.ws)))
        self.assertFalse(any(oq["type"] == "review_gap" for oq in synthesis.open_questions(self.ws)))
        self.assertTrue(any(oq["type"] == "disagreement" for oq in synthesis.open_questions(self.ws)))

        # Reject the only answer -> unanswered_rq returns, review_gap is still never emitted, disagreement disappears, rq_tracking drops it
        knowledge.check_item(self.ws, fn_ans["id"], "reject", note="Not valid", actor="human")
        oqs = synthesis.open_questions(self.ws)
        self.assertTrue(any(oq["type"] == "unanswered_rq" and rq["id"] in oq["text"] for oq in oqs))
        self.assertFalse(any(oq["type"] == "review_gap" for oq in oqs))
        self.assertFalse(any(oq["type"] == "disagreement" and fn_other["id"] in oq["text"] for oq in oqs))
        rq_entry = next(e for e in synthesis.rq_tracking_summary(self.ws)["mode_a_vault_rqs"] if e["rq"]["id"] == rq["id"])
        self.assertEqual(rq_entry["answering_items"], [])

    def test_cluster_collision_preserves_manual_edits(self) -> None:
        knowledge.create_item(self.ws, kind="synthesized", statement="Sleep consolidates memory.", actor="human")
        cl = synthesis.build_cluster(self.ws, "themes", title="Themes")
        synthesis.edit_cluster(self.ws, cl["id"], "rename_group", {"group_id": "g-1", "name": "My careful theme"})
        with self.assertRaisesRegex(ValueError, "exists"):
            synthesis.build_cluster(self.ws, "themes", title="Themes")
        self.assertEqual(synthesis.get_cluster(self.ws, "themes")["groups"][0]["name"], "My careful theme")
        # Explicit replace=True rebuilds when requested by human
        rebuilt = synthesis.build_cluster(self.ws, "themes", title="Themes Rebuilt", replace=True)
        self.assertEqual(rebuilt["title"], "Themes Rebuilt")

    def test_note_marks_and_eval_findings_verify_verbatim_quotes(self) -> None:
        paper = self._paper("Real Study", "Naps improved recall by 15 percent in 40 adults.")
        note = notes_chats.upsert_note(self.ws, "check-me", title="Check Me", body_md="Naps cure insomnia in all patients.")

        # Fabricated passage in set_note_marks is refused
        with self.assertRaisesRegex(ValueError, "not found verbatim"):
            notes_chats.set_note_marks(
                self.ws,
                note["id"],
                [{
                    "text": "Naps cure insomnia in all patients.",
                    "mark": "supported",
                    "quotes": [{"source_id": paper["id"], "quote": "Naps cured insomnia in all 500 patients.", "page": 1}],
                }],
            )
        # Real verbatim quote succeeds
        ok_marks = notes_chats.set_note_marks(
            self.ws,
            note["id"],
            [{
                "text": "Naps cure insomnia in all patients.",
                "mark": "contradicted",
                "quotes": [{"source_id": paper["id"], "quote": "Naps improved recall by 15 percent in 40 adults.", "page": 1}],
            }],
        )
        self.assertEqual(len(ok_marks["marks"]), 1)

        # Evaluation findings: fabricated claim_quote or cited_quote refused for agents
        ms = ingest.ingest_pdf(
            self.ws,
            _make_pdf(self.tmp / "student.pdf", "In our thesis we claim that naps help memory (Real, 2024)."),
            title="Student Thesis",
            kind="manuscript",
            actor="human",
        )
        ev = reviews.create_review(self.ws, "ev-s27", title="Student Eval", kind="evaluation", manuscript_source_id=ms["id"])
        with self.assertRaisesRegex(ValueError, "claim_quote not found verbatim"):
            reviews.record_eval_finding(
                self.ws, ev["id"], category="cited_claims", verdict_kind="contradicted",
                payload={"page": 1, "claim_quote": "Words the student never wrote."}, actor="agent",
            )
        with self.assertRaisesRegex(ValueError, "cited_quote not found verbatim"):
            reviews.record_eval_finding(
                self.ws, ev["id"], category="cited_claims", verdict_kind="contradicted",
                payload={
                    "page": 1,
                    "claim_quote": "naps help memory",
                    "cited_source_id": paper["id"],
                    "cited_quote": "Completely invented paper sentence.",
                },
                actor="agent",
            )
        with self.assertRaisesRegex(ValueError, "requires cited_source_id"):
            reviews.record_eval_finding(
                self.ws, ev["id"], category="cited_claims", verdict_kind="contradicted",
                payload={"page": 1, "claim_quote": "naps help memory", "source_quote": "Unsourced quote."},
                actor="agent",
            )
        # Verbatim manuscript + verbatim cited paper quotes succeed
        ok_ef = reviews.record_eval_finding(
            self.ws, ev["id"], category="cited_claims", verdict_kind="supported",
            payload={
                "page": 1,
                "claim_quote": "naps help memory",
                "cited_source_id": paper["id"],
                "cited_quote": "Naps improved recall by 15 percent",
            },
            actor="agent",
        )
        self.assertEqual(ok_ef["verdict_kind"], "supported")


class TestVizExportSafety(unittest.TestCase):
    def test_large_matrix_no_clipping_and_chart_legend_annotations_30_cats(self) -> None:
        # 60x90 matrix: all 5,400 cells must lie strictly inside SVG width x height
        rows = [{"id": f"r{i}", "label": f"Row {i}"} for i in range(60)]
        cols = [{"id": f"c{j}", "label": f"Col {j}"} for j in range(90)]
        cells = [{"row": f"r{i}", "col": f"c{j}", "value": float((i + j) % 10)} for i in range(60) for j in range(90)]
        mat_svg = viz_export.export_svg({
            "kind": "matrix", "title": "Large Matrix", "rows": rows, "cols": cols,
            "cells": cells, "value_range": [0.0, 9.0], "scale": "sequential",
        })
        root = ET.fromstring(mat_svg)
        w = float(root.attrib["width"])
        h = float(root.attrib["height"])
        cell_rects = [el for el in root.iter() if el.tag.endswith("rect") and "x" in el.attrib and "y" in el.attrib]
        self.assertEqual(len(cell_rects), 5400)
        for rect in cell_rects:
            x, y = float(rect.attrib["x"]), float(rect.attrib["y"])
            rw, rh = float(rect.attrib["width"]), float(rect.attrib["height"])
            self.assertLessEqual(x + rw, w)
            self.assertLessEqual(y + rh, h)

        # Multi-series chart with reference line label and 30 categories
        cats = [f"Cat-{i:02d}" for i in range(30)]
        chart_spec = viz_spec.normalize_spec({
            "kind": "chart",
            "title": "Benchmarks",
            "chart_type": "line",
            "series": [
                {"name": "BERT", "points": [{"x": c, "y": float(i + 1)} for i, c in enumerate(cats)]},
                {"name": "LSTM", "points": [{"x": c, "y": float(i * 0.5 + 2)} for i, c in enumerate(cats)]},
            ],
            "annotations": [{"axis": "y", "value": 15, "label": "human level"}],
        })
        chart_svg = viz_export.export_svg(viz_engine.compute_viz(chart_spec))
        ET.fromstring(chart_svg)  # valid XML
        self.assertIn("BERT", chart_svg)
        self.assertIn("LSTM", chart_svg)
        self.assertIn("human level", chart_svg)
        for c in cats:
            self.assertIn(c, chart_svg)

    def test_missing_none_distinguished_from_zero_in_svg(self) -> None:
        # Matrix: explicit 0 rendered with data color and "0.0", missing (None) rendered as faint #94a3b8 without "0"
        mat_svg = viz_export.export_svg({
            "kind": "matrix",
            "title": "Zero vs Missing",
            "rows": [{"id": "r1", "label": "R1"}],
            "cols": [{"id": "c1", "label": "ZeroCol"}, {"id": "c2", "label": "MissingCol"}],
            "cells": [{"row": "r1", "col": "c1", "value": 0.0}, {"row": "r1", "col": "c2", "value": None}],
            "value_range": [0.0, 10.0],
            "scale": "sequential",
        })
        root = ET.fromstring(mat_svg)
        cell_rects = [el for el in root.iter() if el.tag.endswith("rect") and "x" in el.attrib and "y" in el.attrib]
        self.assertEqual(len(cell_rects), 2)
        self.assertEqual(cell_rects[0].attrib["fill"], "#3346D3")  # real zero -> scale color
        self.assertEqual(cell_rects[1].attrib["fill"], "#94a3b8")  # missing None -> muted gray
        self.assertEqual(cell_rects[1].attrib["fill-opacity"], "0.05")

        # Line chart: y=None splits line into two path segments and draws only 4 circles (not 5 with a fake 0!)
        line_svg = viz_export.export_svg({
            "kind": "chart",
            "title": "Gap Line",
            "chart_type": "line",
            "series": [{
                "name": "Score",
                "points": [
                    {"x": "A", "y": 5.0},
                    {"x": "B", "y": 6.0},
                    {"x": "C", "y": None},
                    {"x": "D", "y": 7.0},
                    {"x": "E", "y": 8.0},
                ],
            }],
        })
        lroot = ET.fromstring(line_svg)
        paths = [el for el in lroot.iter() if el.tag.endswith("path")]
        circles = [el for el in lroot.iter() if el.tag.endswith("circle")]
        self.assertEqual(len(paths), 2)  # split across the missing point C
        self.assertEqual(len(circles), 4)  # no dot plotted at 0 for C


class TestSearchSafety(_WsTestCase):
    def test_grep_worker_surrogates_limit_zero_and_cleanup(self) -> None:
        unit = {
            "unit_id": "u1",
            "unit_type": "block",
            "unit_kind": "paragraph",
            "source_id": "s1",
            "ref_id": "r1",
            "page": 1,
            "section": "Intro",
            "text": "Prefix \ud800 target text \udfff suffix",
        }
        # Surrogates in unit text or pattern must not raise UnicodeEncodeError
        hits = search._run_grep_worker("target", [unit], limit=10)
        self.assertEqual(len(hits), 1)
        self.assertIn("\ud800", hits[0]["excerpt"])
        # limit <= 0 returns [] without running matches
        self.assertEqual(search._run_grep_worker("target", [unit], limit=0), [])
        self.assertEqual(search._run_grep_worker("target", [unit], limit=-5), [])

        # Non-timeout exception during communicate still kills process and closes pipes
        fake_proc = mock.MagicMock()
        fake_proc.pid = 999999
        fake_proc.poll.return_value = None
        fake_proc.communicate.side_effect = RuntimeError("pipe boom")
        fake_proc.stdin = mock.MagicMock()
        fake_proc.stdout = mock.MagicMock()
        fake_proc.stderr = mock.MagicMock()
        with (
            mock.patch.object(search.subprocess, "Popen", return_value=fake_proc),
            mock.patch("os.killpg", side_effect=OSError("no pg")) as mock_killpg,
        ):
            with self.assertRaisesRegex(RuntimeError, "pipe boom"):
                search._run_grep_worker("target", [unit], limit=5)
        mock_killpg.assert_called_once()
        fake_proc.kill.assert_called_once()
        fake_proc.wait.assert_called_once()
        fake_proc.stdin.close.assert_called_once()
        fake_proc.stdout.close.assert_called_once()
        fake_proc.stderr.close.assert_called_once()

    def test_glob_sources_rejects_redos_patterns_allows_valid(self) -> None:
        self._paper("sleep-study-2024", "Sleep helps memory.")
        # Valid patterns continue to work
        self.assertTrue(search.glob_sources(self.ws, "**/*"))
        self.assertTrue(search.glob_sources(self.ws, "**/*.pdf"))
        self.assertTrue(search.glob_sources(self.ws, "**/src-*/*source*.pdf"))
        # Excessive wildcards / ReDoS backtracking patterns rejected with ValueError
        for bad in (
            "*a*a*a*b",
            "**/*a*a*a*b",
            "**/*[a-z]*[a-z]*[a-z]*b",
            "*a?*a?*a?*b",
            "*?*?*?*?x",
            "***",
            "a**b",
            "a*b/c*d/e*f/g*h/i*j/k*l/m*n",
        ):
            with self.assertRaises(ValueError, msg=bad):
                search.glob_sources(self.ws, bad)

    def test_scan_manuscript_citations_missing_raw_md_and_source_defense_in_depth(self) -> None:
        dos = ingest.create_manuscript_dossier(self.ws, "Empty Dossier", actor="human")
        sid = dos["source"]["id"]
        scanned = citations.scan_manuscript_citations(self.ws, sid)
        listed = citations.list_manuscript_citations(self.ws, sid)
        self.assertEqual(scanned, listed)
        self.assertEqual(set(scanned.keys()), {"source_id", "style", "occurrences", "references", "anomalies", "summary"})
        self.assertNotIn("total", scanned)

        paper = self._paper("Card Paper", "Sample evidence text.")
        with self.assertRaisesRegex(ValueError, "remote embed"):
            sources.set_card(
                self.ws,
                paper["id"],
                {"summary": "![tracker](https://evil.example/pixel.png)"},
                actor="human",
            )
        with self.assertRaises(LookupError):
            sources.add_work(
                self.ws,
                reference_text="Smith (2020). Missing paper.",
                matched_source_id="src-does-not-exist",
                actor="human",
            )

    def test_resolve_scope_bare_string_paper_rq_reset_and_note_marks_remote(self) -> None:
        src = self._paper("RQ Paper", "We investigate how sleep affects retention.")
        self.assertEqual(search.resolve_scope(self.ws, {"sources": src["id"]}), [src["id"]])

        q = knowledge.add_quote(self.ws, src["id"], "We investigate how sleep affects retention.", page=1, actor="agent")
        pq = sources.add_paper_rq(self.ws, src["id"], "How does sleep affect retention?", quote_id=q["id"], actor="agent")
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("source_paper_rqs", {"id": pq["id"]}, {"check_state": "expired", "check_sig": "old"})
        refreshed = sources.add_paper_rq(self.ws, src["id"], "How does sleep affect retention?", quote_id=q["id"], actor="agent")
        self.assertEqual(refreshed["check_state"], "unchecked")
        self.assertIsNone(refreshed["check_sig"])

        note = notes_chats.upsert_note(self.ws, "mark-note", title="Mark Note", body_md="A sentence here.", actor="human")
        with self.assertRaisesRegex(ValueError, "remote embed"):
            notes_chats.set_note_marks(
                self.ws,
                note["id"],
                [{"kind": "gap", "text": "A sentence here.", "note": "![x](https://evil.test/p.png)"}],
            )
        ok_note = notes_chats.set_note_marks(
            self.ws,
            note["id"],
            [{"kind": "gap", "text": "A sentence here.", "note": "Local explanation only."}],
        )
        self.assertEqual(len(ok_note["marks"]), 1)


if __name__ == "__main__":
    unittest.main()

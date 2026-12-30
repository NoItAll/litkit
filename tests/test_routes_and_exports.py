"""Wave 5B-3 backend tests: Wave 5 routes, export polish, proposal dedup, attribution, and verify_claims safety."""
from __future__ import annotations

import csv
import io
import tempfile
import unittest
from pathlib import Path

from tests._pdf_helpers import make_pdf, read_pdf_annotations, rects_intersect, search_pdf_rects
from tests.asgi_client import TestClient

from litkit.api.human_app import create_human_app
from litkit.db import AuthorityError
from litkit.export import export_artifact, export_workspace_bundle
from litkit.services import Workspace, ingest, knowledge, notes_chats, proposals, reviews, sources, synthesis
from tests import verify_claims


def _make_pdf(path: Path, text: str) -> Path:
    return make_pdf(path, text)


class TestWave5B3Backend(unittest.TestCase):
    def _client(self, ws: Workspace) -> tuple[TestClient, dict[str, str]]:
        tok = "test-wave5b3-token"
        app = create_human_app(ws, token=tok)
        client = TestClient(app, base_url="http://127.0.0.1:8765")
        client.get(f"/?token={tok}", follow_redirects=False)
        headers = {"X-Litdesk": "1", "Origin": "http://127.0.0.1:8765"}
        return client, headers

    def test_u5_24_cluster_rename_and_delete(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Checklists cut errors by 30 percent."), title="Checklist RCT", actor="human")
                q = knowledge.add_quote(ws, p["id"], "Checklists cut errors by 30 percent.", page=1, actor="human")
                knowledge.create_item(ws, kind="finding", statement="Checklists cut errors by 30%.", source_id=p["id"], quote_ids=[q["id"]], actor="human")

                cl = synthesis.build_cluster(ws, "error-themes", title="Old Cluster")

                # Authority enforcement
                with self.assertRaises(AuthorityError):
                    synthesis.rename_cluster(ws, cl["id"], "Nope", actor="agent")
                with self.assertRaises(AuthorityError):
                    synthesis.delete_cluster(ws, cl["id"], actor="agent")

                client, headers = self._client(ws)
                # PATCH /api/clusters/{ref}
                r = client.patch(f"/api/clusters/{cl['slug']}", json={"title": "Renamed Cluster"}, headers=headers)
                self.assertEqual(r.status_code, 200, r.text)
                self.assertEqual(r.json()["title"], "Renamed Cluster")
                self.assertEqual(r.json()["slug"], cl["slug"])

                # DELETE /api/clusters/{ref}
                r = client.delete(f"/api/clusters/{cl['id']}", headers=headers)
                self.assertEqual(r.status_code, 200, r.text)
                self.assertTrue(r.json()["deleted"])
                self.assertEqual(client.get(f"/api/clusters/{cl['id']}", headers=headers).status_code, 404)
            finally:
                ws.close()

    def test_u6_13_delete_review_preserves_findings_and_refuses_evaluations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Spaced retrieval improves recall."), title="Recall Study", actor="human")
                q = knowledge.add_quote(ws, p["id"], "Spaced retrieval improves recall.", page=1, actor="human")
                rev = reviews.create_review(ws, "lit-rev", title="Lit Review", columns=[{"key": "effect", "label": "Effect", "kind": "finding"}])
                reviews.set_inclusion(ws, rev["id"], p["id"], "include", reason="matches", actor="human")
                fn = knowledge.create_item(
                    ws, kind="finding", statement="Spaced retrieval helps.", source_id=p["id"],
                    quote_ids=[q["id"]], review_id=rev["id"], review_col="effect", actor="human",
                )
                dos = ingest.create_manuscript_dossier(ws, "Student Thesis", doc_type="thesis", actor="human")

                client, headers = self._client(ws)
                # U8-27: workspace summary counts ONLY literature reviews, NOT evaluations
                summary = client.get("/api/workspace/summary", headers=headers).json()
                self.assertEqual(summary["reviews"], 1)
                self.assertEqual(summary["evaluations"], 1)

                # Refuses deleting a grading evaluation via /api/reviews/{ref}
                bad = client.delete(f"/api/reviews/{dos['evaluation_id']}", headers=headers)
                self.assertEqual(bad.status_code, 400)

                # Deletes literature review, clears review_id on finding, keeps finding alive
                ok = client.delete(f"/api/reviews/{rev['slug']}", headers=headers)
                self.assertEqual(ok.status_code, 200, ok.text)
                self.assertTrue(ok.json()["deleted"])
                self.assertEqual(ok.json()["cleared_items"], 1)
                self.assertEqual(ok.json()["deleted_inclusions"], 1)

                kept = knowledge.get_item(ws, fn["id"])
                self.assertIsNone(kept["review_id"])
                self.assertEqual(kept["review_col"], "")
                self.assertEqual(client.get("/api/workspace/summary", headers=headers).json()["reviews"], 0)
            finally:
                ws.close()

    def test_u7_25_u7_7_u7_4_evaluation_meta_notes_and_empty_rubric_mark(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                d1 = ingest.create_manuscript_dossier(ws, "Draft One", doc_type="expose", actor="human")
                d2 = ingest.create_manuscript_dossier(ws, "Draft Two", doc_type="thesis", actor="human")
                rub = reviews.upsert_rubric(
                    ws, "r-main", title="Thesis Rubric", scale=["1.0", "2.0", "3.0"],
                    criteria=[{"key": "rigor", "label": "Methodological Rigor"}, {"key": "style", "label": "Writing"}],
                )
                reviews.update_review(ws, d2["evaluation_id"], rubric_id=rub["id"], actor="human")

                client, headers = self._client(ws)
                # U7-25: PATCH /api/evaluations/{ref} updates title and follows_source_id
                r = client.patch(
                    f"/api/evaluations/{d2['evaluation_id']}",
                    json={"title": "Final Thesis Draft", "follows_source_id": d1["source"]["id"]},
                    headers=headers,
                )
                self.assertEqual(r.status_code, 200, r.text)
                body = r.json()
                self.assertEqual(body["evaluation"]["title"], "Final Thesis Draft")
                self.assertEqual(body["manuscript"]["title"], "Final Thesis Draft")
                self.assertEqual(body["follows"]["source_id"], d1["source"]["id"])

                # Self-follow & cycle rejected
                self.assertEqual(
                    client.patch(f"/api/evaluations/{d2['evaluation_id']}", json={"follows_source_id": d2["source"]["id"]}, headers=headers).status_code,
                    400,
                )
                self.assertEqual(
                    client.patch(f"/api/evaluations/{d1['evaluation_id']}", json={"follows_source_id": d2["source"]["id"]}, headers=headers).status_code,
                    400,
                )

                # Clear follows
                r_clr = client.patch(f"/api/evaluations/{d2['evaluation_id']}", json={"clear_follows": True}, headers=headers)
                self.assertEqual(r_clr.status_code, 200, r_clr.text)
                self.assertIsNone(r_clr.json()["follows"])

                # U7-7: editing note on unchecked AI finding does NOT confirm/promote it!
                ai_ef = reviews.record_eval_finding(
                    ws, d2["evaluation_id"], category="quality", verdict_kind="issue",
                    payload={"page": 2}, ai_comment="Check sample size", actor="agent", model="m/1",
                )
                self.assertEqual(ai_ef["check_state"], "unchecked")
                r_note = client.patch(
                    f"/api/evaluations/findings/{ai_ef['id']}/note",
                    json={"comment": "Private note: double-check table 2 later"},
                    headers=headers,
                )
                self.assertEqual(r_note.status_code, 200, r_note.text)
                updated_ef = r_note.json()
                self.assertEqual(updated_ef["check_note"], "Private note: double-check table 2 later")
                self.assertEqual(updated_ef["check_state"], "unchecked")
                self.assertEqual(updated_ef["owner"], "agent")

                # Exported report MUST NOT include unchecked finding even after editing note
                rep_md = next(iter(export_artifact(ws, "evaluation", d2["evaluation_id"]).files.values())).decode("utf-8")
                self.assertNotIn("Private note: double-check table 2 later", rep_md)

                # U7-4: rubric mark can be cleared to "" while keeping note, or saved with empty mark
                r_m1 = client.post(
                    f"/api/evaluations/{d2['evaluation_id']}/rubric-mark",
                    json={"criterion_key": "rigor", "mark": "1.0", "comment": "Strong design"},
                    headers=headers,
                )
                self.assertEqual(r_m1.status_code, 200, r_m1.text)
                r_m2 = client.post(
                    f"/api/evaluations/{d2['evaluation_id']}/rubric-mark",
                    json={"criterion_key": "rigor", "mark": "", "comment": "Need to re-check appendix"},
                    headers=headers,
                )
                self.assertEqual(r_m2.status_code, 200, r_m2.text)
                self.assertEqual(r_m2.json()["mark"], "")
                self.assertEqual(r_m2.json()["comment"], "Need to re-check appendix")
                # Omitting mark defaults to ""
                r_m3 = client.post(
                    f"/api/evaluations/{d2['evaluation_id']}/rubric-mark",
                    json={"criterion_key": "style", "comment": "Notes while reading"},
                    headers=headers,
                )
                self.assertEqual(r_m3.status_code, 200, r_m3.text)
                self.assertEqual(r_m3.json()["mark"], "")
            finally:
                ws.close()

    def test_u5_8_u5_9_grade_clear_and_rejected_item_not_promoted(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Randomized study found 20% gain."), title="Gain Study", actor="human")
                q = knowledge.add_quote(ws, p["id"], "Randomized study found 20% gain.", page=1, actor="human")
                sf = knowledge.create_item(
                    ws, kind="synthesized", statement="Intervention yields 20% gain.",
                    quote_ids=[q["id"]], grade={"overall": "moderate", "basis": "randomized"},
                    actor="agent", model="m/grade",
                )
                client, headers = self._client(ws)

                # U5-9: reject the AI synthesis, then update ONLY grade -> MUST stay rejected!
                knowledge.check_item(ws, sf["id"], "reject", note="Too narrow", actor="human")
                r_grade = client.patch(
                    f"/api/knowledge/items/{sf['id']}",
                    json={"grade": {"overall": "low", "basis": "observational"}},
                    headers=headers,
                )
                self.assertEqual(r_grade.status_code, 200, r_grade.text)
                body = r_grade.json()
                self.assertEqual(body["grade"]["overall"], "low")
                self.assertEqual(body["check_state"], "rejected")
                self.assertEqual(body["effective_check_state"], "rejected")
                self.assertEqual(body["owner"], "agent")

                # U5-8: clear GRADE via grade=None, grade={}, and clear_grade=True
                r_null = client.patch(f"/api/knowledge/items/{sf['id']}", json={"grade": None}, headers=headers)
                self.assertEqual(r_null.status_code, 200, r_null.text)
                self.assertIsNone(r_null.json()["grade"])
                self.assertEqual(r_null.json()["effective_check_state"], "rejected")

                # Set grade again, clear via grade={}
                client.patch(f"/api/knowledge/items/{sf['id']}", json={"grade": {"overall": "high"}}, headers=headers)
                r_empty = client.patch(f"/api/knowledge/items/{sf['id']}", json={"grade": {}}, headers=headers)
                self.assertEqual(r_empty.status_code, 200, r_empty.text)
                self.assertIsNone(r_empty.json()["grade"])

                # Set grade again, clear via clear_grade=True
                client.patch(f"/api/knowledge/items/{sf['id']}", json={"grade": {"overall": "moderate"}}, headers=headers)
                r_flag = client.patch(f"/api/knowledge/items/{sf['id']}", json={"clear_grade": True}, headers=headers)
                self.assertEqual(r_flag.status_code, 200, r_flag.text)
                self.assertIsNone(r_flag.json()["grade"])
            finally:
                ws.close()

    def test_u1_9_jobs_open_revisions_and_humanized_undo_conflict(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Checklists lowered error rate from 8 to 5."), title="Ward Trial", actor="human")
                q = knowledge.add_quote(ws, p["id"], "Checklists lowered error rate from 8 to 5.", page=1, actor="agent", model="m/1", session_id="ses-job-1")
                fn = knowledge.create_item(
                    ws, kind="finding", statement="Checklists lowered error rate.",
                    source_id=p["id"], quote_ids=[q["id"]], actor="agent", model="m/1", session_id="ses-job-1",
                )
                with ws.db.transaction(actor="human", record_revision=False) as tx:
                    tx.conn.execute(
                        "INSERT INTO jobs(id, cmd, args_text, status, session_id, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                        ("job-1", "read", p["slug"], "done", "ses-job-1", "2026-01-01T00:00:00Z", "2026-01-01T00:01:00Z"),
                    )
                client, headers = self._client(ws)
                jobs = client.get("/api/jobs", headers=headers).json()
                self.assertEqual(len(jobs), 1)
                self.assertGreater(jobs[0]["open_revisions"], 0)
                self.assertFalse(jobs[0]["undone"])

                # Human approves claim -> Undo returns 409 with clean human-readable message (no raw dict!)
                knowledge.check_item(ws, fn["id"], "accept", note="looks good", actor="human")
                res = client.post("/api/undo", json={"session_ids": ["ses-job-1"]}, headers=headers)
                self.assertEqual(res.status_code, 409)
                err = res.json()["error"]
                self.assertIn("Checklists lowered error rate.", err)
                self.assertNotIn("{'id':", err)
                self.assertNotIn("human revision #", err)
            finally:
                ws.close()

    def test_chat_message_undo_route(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "p1.pdf", "Checklists lowered error rate by 30 percent in ICU wards."),
                    title="Checklist Study",
                    year=2025,
                    actor="human",
                )
                ch = notes_chats.create_chat(ws, kind="reader", source_id=p["id"], title="Chat")
                rev0 = int(ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0])
                q1 = knowledge.add_quote(ws, p["id"], "Checklists lowered error rate by 30 percent", page=1, actor="agent", session_id="ses-chat-1")
                fn1 = knowledge.create_item(ws, kind="finding", statement="Checklists cut ICU errors.", source_id=p["id"], quote_ids=[q1["id"]], actor="agent", session_id="ses-chat-1")
                rev1 = int(ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0])
                fn2 = knowledge.create_item(ws, kind="finding", statement="Second claim.", source_id=p["id"], quote_ids=[q1["id"]], actor="agent", session_id="ses-chat-2")
                rev2 = int(ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0])

                notes_chats.append_chat_message(ws, ch["id"], role="user", content="Q1")
                notes_chats.append_chat_message(
                    ws, ch["id"], role="assistant", content="A1 (conflict)",
                    extra={"session_id": "ses-chat-1", "rev_after": rev0, "rev_max": rev1, "ts": "2026-01-01T00:00:01Z"},
                )
                notes_chats.append_chat_message(ws, ch["id"], role="user", content="Q2")
                notes_chats.append_chat_message(
                    ws, ch["id"], role="assistant", content="A2 (undoable)",
                    extra={"session_id": "ses-chat-2", "rev_after": rev1, "rev_max": rev2, "ts": "2026-01-01T00:00:02Z"},
                )
                notes_chats.append_chat_message(ws, ch["id"], role="user", content="Q3")
                notes_chats.append_chat_message(
                    ws, ch["id"], role="assistant", content="A3 (no changes)",
                    extra={"session_id": "ses-chat-2", "rev_after": rev2, "rev_max": rev2, "ts": "2026-01-01T00:00:03Z"},
                )
                # Approve fn1 so undoing A1 conflicts with a human revision
                knowledge.check_item(ws, fn1["id"], "accept", actor="human")

                client, headers = self._client(ws)

                # 1. Nothing to undo -> always succeeds (200) and deletes Q3 + A3
                r_noop = client.post(
                    f"/api/chats/{ch['id']}/messages/5/undo",
                    json={"expected_ts": "2026-01-01T00:00:03Z", "expected_session_id": "ses-chat-2"},
                    headers=headers,
                )
                self.assertEqual(r_noop.status_code, 200)
                body_noop = r_noop.json()
                self.assertEqual(body_noop["undone_revisions"], [])
                self.assertTrue(body_noop["deleted_message"])
                self.assertTrue(body_noop["deleted_user_message"])
                self.assertEqual([m["content"] for m in body_noop["chat"]["messages"]], ["Q1", "A1 (conflict)", "Q2", "A2 (undoable)"])

                # 2. Undoable turn -> 200, reverts fn2, deletes Q2 + A2
                r_ok = client.post(
                    f"/api/chats/{ch['id']}/messages/3/undo",
                    json={"expected_ts": "2026-01-01T00:00:02Z", "expected_session_id": "ses-chat-2"},
                    headers=headers,
                )
                self.assertEqual(r_ok.status_code, 200)
                body_ok = r_ok.json()
                self.assertGreaterEqual(len(body_ok["undone_revisions"]), 1)
                self.assertTrue(body_ok["deleted_user_message"])
                self.assertEqual([m["content"] for m in body_ok["chat"]["messages"]], ["Q1", "A1 (conflict)"])
                with self.assertRaises(LookupError):
                    knowledge.get_item(ws, fn2["id"])

                # 3. Conflicting turn -> 409 and Q1 + A1 stay in the chat
                r_conf = client.post(
                    f"/api/chats/{ch['id']}/messages/1/undo",
                    json={"expected_ts": "2026-01-01T00:00:01Z", "expected_session_id": "ses-chat-1"},
                    headers=headers,
                )
                self.assertEqual(r_conf.status_code, 409)
                chats = client.get("/api/chats", headers=headers).json()
                self.assertEqual([m["content"] for m in chats[0]["messages"]], ["Q1", "A1 (conflict)"])
            finally:
                ws.close()

    def test_b2_24_u6_19_u7_24_export_polish(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Spaced retrieval boosted retention by 40 percent."), title="Retrieval Study", year=2025, collections=["memory"], actor="human")
                q = knowledge.add_quote(ws, p["id"], "Spaced retrieval boosted retention by 40 percent.", page=1, actor="human")
                rq = knowledge.create_item(ws, kind="question", statement="Does spaced retrieval improve retention?", actor="human")
                fn = knowledge.create_item(
                    ws, kind="finding", statement="Retention improved by 40%.", source_id=p["id"],
                    quote_ids=[q["id"]], stance="supports", answers=[rq["id"]], actor="agent", model="m/1",
                )
                other_note = notes_chats.upsert_note(ws, "bg-note", title="Background Note", body_md="Context.")
                note = notes_chats.upsert_note(
                    ws, "synth-note", title="Synthesis Note",
                    body_md=f"See [[{fn['id']}]], [[{p['slug']}#p1]], [[notes/{other_note['slug']}]], [[map:{p['slug']}]], and [[missing-ref]].",
                )
                notes_chats.create_note_version(ws, note["id"], name="v1")

                # B2-24: exported note resolves every [[...]] wikilink cleanly
                nb = export_artifact(ws, "note", note["id"])
                nmd = nb.files["synth-note.md"].decode("utf-8")
                self.assertNotIn("[[", nmd)
                self.assertIn(f"({fn['id']})](../knowledge/{fn['id']}.md)", nmd)
                self.assertIn(f"Retrieval Study, p. 1 ({p['slug']})](../sources/{p['slug']}.md)", nmd)
                self.assertIn(f"[Background Note](../notes/{other_note['slug']}.md)", nmd)
                self.assertIn("missing-ref", nmd)
                vmd = nb.files["versions/synth-note/v1.md"].decode("utf-8")
                self.assertNotIn("[[", vmd)
                self.assertIn(f"../../../knowledge/{fn['id']}.md", vmd)

                # U6-19: review export has clean RQ text, criteria, paper titles/slugs, column labels, finding check badge, blind table, clean CSV
                rev = reviews.create_review(
                    ws, "mem-rev", title="Memory Review",
                    questions=[rq["id"]],
                    criteria={"include": ["Empirical RCTs"], "exclude": ["Animal studies"]},
                    columns=[{"key": "rq_1", "label": "Retention Effect", "kind": "finding"}],
                )
                reviews.set_inclusion(ws, rev["id"], p["id"], "include", reason="Empirical RCT", actor="human")
                knowledge.create_item(
                    ws, kind="finding", statement="40% boost in delayed test.", source_id=p["id"],
                    quote_ids=[q["id"]], review_id=rev["id"], review_col="rq_1", stance="supports", actor="agent", model="m/1",
                )
                reviews.blind_write(ws, rev["id"], p["id"], stance="mixed", cells={"rq_1": {"value": "moderate", "stance": "mixed"}})

                rb = export_artifact(ws, "review", rev["id"])
                rmd = rb.files["mem-rev.md"].decode("utf-8")
                self.assertIn("Does spaced retrieval improve retention?", rmd)
                self.assertIn("## Eligibility Criteria", rmd)
                self.assertIn("Empirical RCTs", rmd)
                self.assertIn("Animal studies", rmd)
                self.assertIn("| Paper | Slug | Decision | Owner | Reason |", rmd)
                self.assertIn("Retrieval Study", rmd)
                self.assertIn("Retention Effect", rmd)
                self.assertIn("○ unchecked", rmd)
                self.assertIn("| Paper | Slug | Stance | Extracted Cells |", rmd)
                self.assertNotIn('{"rq_1":', rmd)

                rcsv = list(csv.reader(io.StringIO(rb.files["mem-rev.csv"].decode("utf-8"))))
                self.assertEqual(rcsv[0][:3], ["Slug", "Title", "Year"])
                self.assertIn("Retention Effect", rcsv[0])
                self.assertIn("Retention Effect (Owner)", rcsv[0])
                self.assertIn("Retention Effect (Check)", rcsv[0])

                # U7-24: grading report omits internal IDs/raw slugs, shows rubric in order with "not marked", draft title, confirmed only
                d1 = ingest.create_manuscript_dossier(ws, "Exposé First Draft", doc_type="expose", actor="human")
                d2 = ingest.create_manuscript_dossier(ws, "Final Thesis", doc_type="thesis", follows_source_id=d1["source"]["id"], actor="human")
                rub = reviews.upsert_rubric(
                    ws, "rub-order", title="Thesis Scale", scale=["1.0", "2.0", "3.0"],
                    criteria=[
                        {"key": "z_first", "label": "Problem Framing"},
                        {"key": "a_second", "label": "Empirical Rigor"},
                    ],
                )
                reviews.update_review(ws, d2["evaluation_id"], rubric_id=rub["id"], overall_grade="1.7", overall_comment="Well executed.", actor="human")
                reviews.set_rubric_mark(ws, d2["evaluation_id"], "a_second", "1.7", comment="Good data")
                f_conf = reviews.record_eval_finding(ws, d2["evaluation_id"], category="own_results", verdict_kind="overstated", payload={"page": 4}, ai_comment="Overstated", actor="agent", model="m/1")
                reviews.check_eval_finding(ws, f_conf["id"], "confirm", comment="Tone down causal claim.")
                reviews.record_eval_finding(ws, d2["evaluation_id"], category="quality", verdict_kind="issue", payload={"page": 5}, ai_comment="Unchecked private AI issue", actor="agent", model="m/1")

                eb = export_artifact(ws, "evaluation", d2["evaluation_id"])
                emd = next(iter(eb.files.values())).decode("utf-8")
                self.assertIn("Follows previous draft: Exposé First Draft", emd)
                self.assertNotIn(d1["source"]["id"], emd)
                self.assertIn("**Rubric:** Thesis Scale · Scale: 1.0, 2.0, 3.0", emd)
                self.assertLess(emd.index("Problem Framing"), emd.index("Empirical Rigor"))
                self.assertIn("| Problem Framing | not marked |", emd)
                self.assertIn("**Own results** (Overstated): Tone down causal claim.", emd)
                self.assertNotIn(f_conf["id"], emd)
                self.assertNotIn("own_results", emd)
                self.assertNotIn("Unchecked private AI issue", emd)

                # B2-24: workspace INDEX.md lists all exported sections
                full = export_workspace_bundle(ws)
                idx = full.files["INDEX.md"].decode("utf-8")
                for heading in ("## Sources", "## Knowledge Items", "## Notes", "## Reviews", "## Collections", "## Rubrics", "## Manuscripts (Segregated)", "## Grading Evaluations (Segregated)"):
                    self.assertIn(heading, idx)
            finally:
                ws.close()

    def test_m3_verify_claims_clean_refuses_non_seeded_paper(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                # Real user paper that happens to share SLUG
                ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "real.pdf", "Real unrelated clinical paper."),
                    title="My Real Paper",
                    slug=verify_claims.SLUG,
                    actor="human",
                )
                with self.assertRaises(SystemExit) as cm:
                    verify_claims.clean(ws)
                self.assertIn("Refusing", str(cm.exception))
                # Source MUST still exist!
                self.assertIsNotNone(
                    ws.db.conn.execute("SELECT id FROM sources WHERE slug = ?", (verify_claims.SLUG,)).fetchone()
                )
            finally:
                ws.close()

        # Now verify that a properly seeded paper CAN be cleaned cleanly
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                verify_claims.seed(ws)
                self.assertIsNotNone(
                    ws.db.conn.execute("SELECT id FROM sources WHERE slug = ?", (verify_claims.SLUG,)).fetchone()
                )
                verify_claims.clean(ws)
                self.assertIsNone(
                    ws.db.conn.execute("SELECT id FROM sources WHERE slug = ?", (verify_claims.SLUG,)).fetchone()
                )
            finally:
                ws.close()

    def test_b2_23_s2_16_proposal_dedup_and_dismissed_skip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Trial improved outcome by 15%."), title="Outcome Trial", actor="human")
                q = knowledge.add_quote(ws, p["id"], "Trial improved outcome by 15%.", page=1, actor="human")
                fn = knowledge.create_item(ws, kind="finding", statement="Outcome improved 15%.", source_id=p["id"], quote_ids=[q["id"]], actor="human")

                # Duplicate open proposals return the existing open proposal (no piling up!)
                p1 = proposals.create_proposal(
                    ws, kind="edit", target_type="item", target_id=fn["id"],
                    after={"statement": "Outcome improved by 15%.", "design": "RCT"}, reason="polish", actor="agent", model="m/1",
                )
                p2 = proposals.create_proposal(
                    ws, kind="edit", target_type="item", target_id=fn["id"],
                    after={"design": "RCT ", "statement": " Outcome improved by 15%."}, reason="repeat", actor="agent", model="m/1",
                )
                self.assertEqual(p1["id"], p2["id"])
                self.assertEqual(len(proposals.list_proposals(ws, status="open")), 1)

                # Dismissing prevents re-creating an identical proposal
                proposals.dismiss_proposal(ws, p1["id"], actor="human")
                p3 = proposals.create_proposal(
                    ws, kind="edit", target_type="item", target_id=fn["id"],
                    after={"statement": "Outcome improved by 15%.", "design": "RCT"}, reason="try again", actor="agent", model="m/1",
                )
                self.assertEqual(p3["id"], p1["id"])
                self.assertEqual(p3["status"], "dismissed")
                self.assertTrue(p3.get("already_dismissed"))
                self.assertEqual(len(proposals.list_proposals(ws, status="open")), 0)

                # A genuinely DIFFERENT proposal IS allowed
                p4 = proposals.create_proposal(
                    ws, kind="edit", target_type="item", target_id=fn["id"],
                    after={"statement": "Outcome improved by 15% across 3 wards."}, reason="new info", actor="agent", model="m/1",
                )
                self.assertEqual(p4["status"], "open")
                self.assertNotEqual(p4["id"], p1["id"])
                self.assertEqual(len(proposals.list_proposals(ws, status="open")), 1)
            finally:
                ws.close()

    def test_s2_17_model_attribution_updated_on_agent_statement_rewrite_and_frozen_on_approval(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Checklists reduced errors by 25 percent."), title="Checklist Study", actor="human")
                q = knowledge.add_quote(ws, p["id"], "Checklists reduced errors by 25 percent.", page=1, actor="agent", model="model-a")
                fn = knowledge.create_item(
                    ws, kind="finding", statement="Checklists cut errors by 25%.",
                    source_id=p["id"], quote_ids=[q["id"]], actor="agent", model="model-a",
                )
                self.assertEqual(fn["origin_model"], "model-a")

                # Model B rewrites the statement of an agent-owned, unchecked item -> origin_model updates to model-b
                rewritten = knowledge.update_item(
                    ws, fn["id"], {"statement": "Checklists eliminated 90% of errors."},
                    actor="agent", model="model-b",
                )
                self.assertEqual(rewritten["origin_model"], "model-b")

                # User rejects -> rejected item still attributes origin_model to model-b, NOT model-a!
                rejected = knowledge.check_item(ws, fn["id"], "reject", note="Overstated number", actor="human")
                self.assertEqual(rejected["origin_model"], "model-b")
                self.assertEqual(rejected["effective_check_state"], "rejected")

                # Once approved, origin_model stays frozen even after human edits
                fn2 = knowledge.create_item(
                    ws, kind="finding", statement="Checklists helped.",
                    source_id=p["id"], quote_ids=[q["id"]], actor="agent", model="model-a",
                )
                knowledge.check_item(ws, fn2["id"], "accept", note="ok", actor="human")
                edited_by_human = knowledge.update_item(ws, fn2["id"], {"statement": "Checklists significantly helped."}, actor="human")
                self.assertEqual(edited_by_human["origin_model"], "model-a")
                self.assertEqual(edited_by_human["owner"], "human")
            finally:
                ws.close()

    def test_annotated_pdf_export_and_citation_heading_parsing(self) -> None:
        from litkit.services import citations

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                # Create a 2-page PDF (page 2 rotated 90 degrees) to verify rotation-aware annotation coords.
                pdf_path = make_pdf(
                    Path(tmp) / "annot-test.pdf",
                    [
                        {"width": 400, "height": 600, "items": [(72, 100, "Spaced practice improves long-term retention.", 12, False)]},
                        {"width": 400, "height": 600, "rotate": 90, "items": [(72, 100, "Rotated page passage for export.", 12, False)]},
                    ],
                )

                paper = ingest.ingest_pdf(ws, pdf_path, title="Annotated Export Paper", actor="human")
                # Fetch normalized word boxes on page 1 and rotated page 2
                w1 = ingest.get_page_words(ws, paper["id"], 1)["words"]
                w2 = ingest.get_page_words(ws, paper["id"], 2)["words"]
                r1 = [w1[0][0], w1[0][1], w1[0][2], w1[0][3]]
                r2 = [w2[0][0], w2[0][1], w2[0][2], w2[0][3]]

                sources.add_annotation(
                    ws, paper["id"], page=1, rects=[r1], text="Spaced", color="green",
                    note="Key mechanism note", actor="human",
                )
                sources.add_annotation(
                    ws, paper["id"], page=2, rects=[r2], text="Rotated", color="blue",
                    note="Rotated page note", actor="human",
                )
                # Text-only annotation with matching text -> search_for highlight fallback
                sources.add_annotation(
                    ws, paper["id"], page=1, rects=[], text="long-term retention", color="yellow",
                    note="Text search fallback note", actor="human",
                )
                # Text-only annotation with non-matching text -> sticky text note fallback
                sources.add_annotation(
                    ws, paper["id"], page=1, rects=[], text="nonexistent-snippet-xyz", color="red",
                    note="Fallback sticky note", actor="human",
                )
                # Corrupted NaN rect in DB should be skipped safely rather than expanding to page edge
                corrupt_ann = sources.add_annotation(
                    ws, paper["id"], page=2, rects=[], text="nonexistent-p2",
                    color="red", note="Rotated sticky fallback", actor="human",
                )
                ws.db.conn.execute(
                    "UPDATE annotations SET rects_json = ? WHERE id = ?",
                    ("[[0.1, 0.1, NaN, 0.2]]", corrupt_ann["id"]),
                )
                ws.db.conn.commit()

                tr_path = Path(tmp) / "interview.txt"
                tr_path.write_text("P1: Hello world\n", encoding="utf-8")
                tr = ingest.ingest_transcript(ws, tr_path, title="Interview 1", actor="human")
                dos = ingest.create_manuscript_dossier(ws, "Thesis Draft", doc_type="thesis", actor="human")
                ms = ingest.attach_manuscript_body(ws, dos["source"]["id"], pdf_path, filename="thesis.pdf", actor="human")

                client, _ = self._client(ws)

                for url in (f"/api/sources/{paper['id']}/pdf", f"/api/export/paper/{paper['id']}?fmt=pdf"):
                    resp = client.get(url)
                    self.assertEqual(resp.status_code, 200)
                    self.assertEqual(resp.headers["content-type"], "application/pdf")
                    self.assertIn("attachment; filename=", resp.headers["content-disposition"])
                    self.assertEqual(resp.headers.get("cache-control"), "no-store")
                    self.assertIn("sandbox", resp.headers.get("content-security-policy", ""))
                    self.assertTrue(resp.content.startswith(b"%PDF-"))

                    annots = read_pdf_annotations(resp.content)
                    p1_annots = annots[0]
                    p2_annots = annots[1]
                    self.assertEqual(len(p1_annots), 3)
                    self.assertEqual(len(p2_annots), 2)
                    p1_contents = {a["content"] for a in p1_annots}
                    self.assertEqual(
                        p1_contents,
                        {"Key mechanism note", "Text search fallback note", "Fallback sticky note"},
                    )
                    p2_by_content = {a["content"]: a for a in p2_annots}
                    self.assertIn("Rotated page note", p2_by_content)
                    self.assertIn("Rotated sticky fallback", p2_by_content)
                    # Rotated page 2 highlight must overlap the word "Rotated" in unrotated page space
                    expected_r2 = search_pdf_rects(resp.content, 1, "Rotated")[0]
                    self.assertTrue(rects_intersect(p2_by_content["Rotated page note"]["rect"], expected_r2))
                    # Text search fallback highlight overlaps "long-term retention" on page 1
                    p1_by_content = {a["content"]: a for a in p1_annots}
                    expected_lt = search_pdf_rects(resp.content, 0, "long-term retention")[0]
                    self.assertTrue(rects_intersect(p1_by_content["Text search fallback note"]["rect"], expected_lt))

                # Manuscript PDF export works under manuscript kind, rejected under paper kind
                self.assertEqual(client.get(f"/api/export/manuscript/{ms['id']}?fmt=pdf").status_code, 200)
                self.assertEqual(client.get(f"/api/export/paper/{ms['id']}?fmt=pdf").status_code, 404)
                # API-4: Manuscript resource PDF export works under resource kind, rejected for papers and root manuscripts
                res_pdf = ingest.ingest_manuscript_attachment(
                    ws, ms["id"], pdf_path, title="Appendix PDF", resource_kind="appendix", filename="appendix.pdf", actor="human"
                )
                r_res = client.get(f"/api/export/resource/{res_pdf['id']}?fmt=pdf")
                self.assertEqual(r_res.status_code, 200, r_res.text)
                self.assertTrue(r_res.content.startswith(b"%PDF-"))
                self.assertEqual(client.get(f"/api/export/resource/{paper['id']}?fmt=pdf").status_code, 404)
                self.assertEqual(client.get(f"/api/export/resource/{ms['id']}?fmt=pdf").status_code, 404)
                # Transcript has no source.pdf -> 404; unsupported export kind or wildcard -> 400
                self.assertEqual(client.get(f"/api/sources/{tr['id']}/pdf").status_code, 404)
                self.assertEqual(client.get(f"/api/export/note/{tr['id']}?fmt=pdf").status_code, 400)
                self.assertEqual(client.get("/api/export/paper/_?fmt=pdf").status_code, 400)

                # Citation section parser ignores hashtags without whitespace (#Unsicherheiten)
                # and recognizes real Markdown headings (## Methods).
                raw_md = (
                    "<!-- page 1 -->\n\n"
                    "#Unsicherheiten\n"
                    "Earlier work showed gains (Smith, 2020).\n\n"
                    "## Methods\n"
                    "We follow prior design (Jones, 2021).\n"
                )
                occs = citations._extract_occurrences(raw_md, "author_year", is_line_mode=False)
                by_key = {o["ref_key"]: o["section"] for o in occs}
                self.assertEqual(by_key.get("smith-2020"), "")
                self.assertEqual(by_key.get("jones-2021"), "Methods")
            finally:
                ws.close()

    def test_api8_viz_removed_from_jobs_and_api9_assets_static_serving(self) -> None:
        import json

        with tempfile.TemporaryDirectory() as tmp:
            dist = Path(tmp) / "dist"
            (dist / "assets").mkdir(parents=True)
            (dist / "index.html").write_text("<html><app-root></app-root></html>", encoding="utf-8")
            (dist / "assets" / "logo.svg").write_text("<svg id='litkit-logo'/>", encoding="utf-8")
            ws = Workspace(Path(tmp) / "ws")
            try:
                app = create_human_app(ws, token="tok-static", ui_dist=dist)
                client = TestClient(app, base_url="http://127.0.0.1:8765")
                client.get("/?token=tok-static", follow_redirects=False)

                # API-8: /api/jobs rejects "viz" at schema layer & OpenAPI schema omits "viz"
                r_viz = client.post("/api/jobs", json={"cmd": "viz", "text": ""}, headers={"X-Litdesk": "1"})
                self.assertEqual(r_viz.status_code, 422)
                cmd_enum = app.openapi()["components"]["schemas"]["JobStartBody"]["properties"]["cmd"]["enum"]
                self.assertNotIn("viz", cmd_enum)
                disk_openapi = json.loads((Path(__file__).resolve().parent.parent / "ui" / "openapi.json").read_text(encoding="utf-8"))
                self.assertEqual(disk_openapi["components"]["schemas"]["JobStartBody"]["properties"]["cmd"]["enum"], cmd_enum)

                # API-9: /assets/<path> preserves the assets/ prefix and serves the file instead of index.html
                r_svg = client.get("/assets/logo.svg")
                self.assertEqual(r_svg.status_code, 200)
                self.assertEqual(r_svg.headers["content-type"], "image/svg+xml")
                self.assertIn("litkit-logo", r_svg.text)
            finally:
                ws.close()

    def test_audit_api4_api5_api7_resource_pdf_filename_and_quote_check(self) -> None:
        """Regressions for API-4 (export/resource pdf 404), API-5 (safe_download_filename >120 chars strips ext), API-7 (quote check hydration)."""
        from litkit.export.registry import safe_download_filename

        # --- API-5: safe_download_filename preserves sanitized extension when >120 chars ---
        for ext in (".pdf", ".md", ".txt", ".csv", ".zip", ".svg", ".graphml"):
            long_name = "a" * 135 + ext
            res = safe_download_filename(long_name)
            self.assertLessEqual(len(res), 120)
            self.assertTrue(res.endswith(ext), f"expected {ext} preserved in {res!r}")
        # Bogus >20-char trailing segment is not treated as an extension
        bogus = "x" * 125 + "." + "y" * 25
        res_bogus = safe_download_filename(bogus)
        self.assertLessEqual(len(res_bogus), 120)
        self.assertEqual(safe_download_filename("....", "fallback.md"), "fallback.md")
        self.assertEqual(safe_download_filename("short-report.pdf"), "short-report.pdf")

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf_path = make_pdf(
                    Path(tmp) / "p.pdf",
                    "Retrieval practice enhances delayed recall performance significantly.",
                    fontsize=12,
                    margin_y=100,
                )

                paper = ingest.ingest_pdf(ws, pdf_path, title="Retrieval Practice Paper", actor="human")
                # Set manual page_offset=100 so PDF page 1 displays as p. 101
                ws.db.conn.execute("UPDATE sources SET page_offset = 100 WHERE id = ?", (paper["id"],))
                ws.db.conn.commit()

                tr_path = Path(tmp) / "tr.txt"
                tr_path.write_text("P1: Hello transcript\n", encoding="utf-8")
                tr = ingest.ingest_transcript(ws, tr_path, title="No PDF Transcript", actor="human")

                dos = ingest.create_manuscript_dossier(ws, "Draft Dossier", doc_type="thesis", actor="human")
                ms = ingest.attach_manuscript_body(ws, dos["source"]["id"], pdf_path, filename="draft.pdf", actor="human")
                att = ingest.ingest_manuscript_attachment(
                    ws, dos["source"]["id"], pdf_path, title="Appendix PDF", resource_kind="appendix", filename="app.pdf", actor="human",
                )

                q = knowledge.add_quote(
                    ws, paper["id"], "Retrieval practice enhances delayed recall performance significantly.",
                    page=1, label="finding", actor="agent", model="m/1",
                )

                client, hdr = self._client(ws)

                # --- API-4: GET /api/export/resource/{entity_id}?fmt=pdf works for manuscript attachments and 404s for papers/non-PDFs ---
                self.assertEqual(client.get(f"/api/export/resource/{paper['id']}?fmt=pdf").status_code, 404)

                r_att_res = client.get(f"/api/export/resource/{att['id']}?fmt=pdf")
                self.assertEqual(r_att_res.status_code, 200, r_att_res.text)
                self.assertEqual(r_att_res.headers["content-type"], "application/pdf")
                self.assertTrue(r_att_res.content.startswith(b"%PDF-"))

                # Non-PDF resource (transcript) returns 404; mismatched kind=paper on manuscript still 404
                self.assertEqual(client.get(f"/api/export/resource/{tr['id']}?fmt=pdf").status_code, 404)
                self.assertEqual(client.get(f"/api/export/paper/{ms['id']}?fmt=pdf").status_code, 404)
                self.assertEqual(client.get(f"/api/export/manuscript/{paper['id']}?fmt=pdf").status_code, 404)

                # --- API-7: POST /api/quotes/{quote_id}/check returns hydrated page_ref, source_slug, source_title ---
                r_chk = client.post(
                    f"/api/quotes/{q['id']}/check",
                    json={"verdict": "accept", "note": "verified"},
                    headers=hdr,
                )
                self.assertEqual(r_chk.status_code, 200, r_chk.text)
                checked = r_chk.json()
                self.assertEqual(checked["page_ref"], "p. 101")
                self.assertEqual(checked["source_slug"], paper["slug"])
                self.assertEqual(checked["source_title"], paper["title"])
                self.assertEqual(checked["check_state"], "checked")
            finally:
                ws.close()

    def test_jobs_list_pages_past_500_for_grading_dossier_and_research(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                dos = ingest.create_manuscript_dossier(ws, "Old Grading Dossier", doc_type="thesis", actor="human")
                ms_slug = dos["source"]["slug"]
                with ws.db.transaction(actor="human", record_revision=False) as tx:
                    # Insert 2 older grading jobs before 520 newer research jobs
                    tx.conn.execute(
                        "INSERT INTO jobs(id, cmd, args_text, status, session_id, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                        ("job-grade-old-1", "verify", f"--manuscript {ms_slug}", "done", "", "2025-01-01T00:00:01Z", "2025-01-01T00:00:02Z"),
                    )
                    tx.conn.execute(
                        "INSERT INTO jobs(id, cmd, args_text, status, session_id, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                        ("job-grade-old-2", "verify", "--manuscript other-draft", "done", "", "2025-01-01T00:00:03Z", "2025-01-01T00:00:04Z"),
                    )
                    for i in range(520):
                        ts = f"2026-01-01T{i // 3600:02d}:{(i % 3600) // 60:02d}:{i % 60:02d}Z"
                        tx.conn.execute(
                            "INSERT INTO jobs(id, cmd, args_text, status, session_id, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                            (f"job-res-{i:04d}", "read", f"paper-{i}", "done", "", ts, ts),
                        )

                client, headers = self._client(ws)

                r_grade = client.get("/api/jobs?scope=grading&limit=10", headers=headers)
                self.assertEqual(r_grade.status_code, 200, r_grade.text)
                grade_ids = [j["id"] for j in r_grade.json()]
                self.assertEqual(grade_ids, ["job-grade-old-2", "job-grade-old-1"])

                r_dos = client.get(f"/api/jobs?dossier_ref={ms_slug}&limit=10", headers=headers)
                self.assertEqual(r_dos.status_code, 200, r_dos.text)
                self.assertEqual([j["id"] for j in r_dos.json()], ["job-grade-old-1"])

                r_res_tail = client.get("/api/jobs?scope=research&offset=500&limit=50", headers=headers)
                self.assertEqual(r_res_tail.status_code, 200, r_res_tail.text)
                self.assertEqual(len(r_res_tail.json()), 20)
            finally:
                ws.close()

    def test_spa_overlong_path_falls_back_to_index_and_dossier_upload_uses_safe_name_limit(self) -> None:
        from unittest import mock
        from litkit.api.middleware import MAX_PDF_UPLOAD_BYTES

        with tempfile.TemporaryDirectory() as tmp:
            dist = Path(tmp) / "dist"
            dist.mkdir()
            (dist / "index.html").write_text("<html><app-root></app-root></html>", encoding="utf-8")
            ws = Workspace(Path(tmp) / "ws")
            try:
                tok = "tok-low-fixes"
                app = create_human_app(ws, token=tok, ui_dist=dist)
                client = TestClient(app, base_url="http://127.0.0.1:8765")
                client.get(f"/?token={tok}", follow_redirects=False)
                hdr = {"X-Litdesk": "1", "Origin": "http://127.0.0.1:8765"}

                # Overlong filename segment (ENAMETOOLONG on resolve/stat) falls back to index.html (200, not 500)
                r_long = client.get("/" + "a" * 500)
                self.assertEqual(r_long.status_code, 200)
                self.assertIn("<app-root", r_long.text)

                # Dossier body upload derives byte limit from sanitized filename (blank -> default manuscript.pdf -> PDF limit)
                dos = ingest.create_manuscript_dossier(ws, "Limit Check Dossier", doc_type="manuscript", actor="human")
                dos_slug = dos["source"]["slug"]
                pdf_bytes = make_pdf(Path(tmp) / "body.pdf", "Dossier body text.").read_bytes()
                seen_limits: list[int] = []
                orig_read = __import__("litkit.api.routes.reviews", fromlist=["read_limited_body"]).read_limited_body

                async def _spy_read(request, max_bytes: int) -> bytes:
                    seen_limits.append(max_bytes)
                    return await orig_read(request, max_bytes)

                with mock.patch("litkit.api.routes.reviews.read_limited_body", side_effect=_spy_read):
                    r_up = client.post(
                        f"/api/dossiers/{dos_slug}/body?filename=%20%20%20",
                        content=pdf_bytes,
                        headers={**hdr, "Content-Type": "application/pdf"},
                    )
                self.assertEqual(r_up.status_code, 200, r_up.text)
                self.assertEqual(seen_limits, [MAX_PDF_UPLOAD_BYTES])
            finally:
                ws.close()


if __name__ == "__main__":
    unittest.main()

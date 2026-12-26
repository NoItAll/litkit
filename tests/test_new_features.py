"""Unit tests for note folders, Grading review-note isolation, auto visual line numbers, and jobs scoping."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import pymupdf
from fastapi.testclient import TestClient

from litkit.api import EventBus, SessionInfo, create_agent_app, create_human_app
from litkit.api.agent_runner import AgentRunner
from litkit.export import export_workspace_bundle
from litkit.services import Workspace, ingest, notes_chats, proposals, reviews, sources


def _make_multiline_pdf(path: Path, lines: list[str]) -> bytes:
    doc = pymupdf.open()
    page = doc.new_page()
    y = 72
    for ln in lines:
        page.insert_text((72, y), ln)
        y += 22
    doc.save(str(path))
    doc.close()
    return path.read_bytes()


class TestNoteFolders(unittest.TestCase):
    def test_folder_crud_cycle_reparent_and_export(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                tok = "folder-tok-123"
                app = create_human_app(ws, token=tok)
                client = TestClient(app, base_url="http://127.0.0.1:8765")
                client.get(f"/?token={tok}", follow_redirects=False)
                hdrs = {"X-Litdesk": "1"}

                # Create parent & child folders
                r1 = client.post("/api/note-folders", json={"name": "Drafts"}, headers=hdrs)
                self.assertEqual(r1.status_code, 200, r1.text)
                f_root = r1.json()
                r2 = client.post(
                    "/api/note-folders",
                    json={"name": "Chapter 1", "parent_id": f_root["id"]},
                    headers=hdrs,
                )
                self.assertEqual(r2.status_code, 200, r2.text)
                f_child = r2.json()
                self.assertEqual(f_child["path"], "Drafts / Chapter 1")
                self.assertEqual(f_child["depth"], 2)

                # Duplicate sibling name (case-insensitive) rejected
                r_dup = client.post(
                    "/api/note-folders",
                    json={"name": "chapter 1", "parent_id": f_root["id"]},
                    headers=hdrs,
                )
                self.assertEqual(r_dup.status_code, 400)

                # Cycle rejected (moving parent into its own descendant)
                r_cyc = client.patch(
                    f"/api/note-folders/{f_root['id']}",
                    json={"parent_id": f_child["id"]},
                    headers=hdrs,
                )
                self.assertEqual(r_cyc.status_code, 400)

                # Create notes inside nested folder and at root
                r_n1 = client.put(
                    "/api/notes/ch1-intro",
                    json={
                        "title": "Intro",
                        "body_md": "See [[notes/root-memo]] for context.",
                        "folder_id": f_child["id"],
                    },
                    headers=hdrs,
                )
                self.assertEqual(r_n1.status_code, 200, r_n1.text)
                self.assertEqual(r_n1.json()["folder_id"], f_child["id"])
                self.assertEqual(r_n1.json()["folder_path"], "Drafts / Chapter 1")

                r_n2 = client.put(
                    "/api/notes/root-memo",
                    json={"title": "Root Memo", "body_md": "Links to [[notes/ch1-intro]]."},
                    headers=hdrs,
                )
                self.assertEqual(r_n2.status_code, 200, r_n2.text)
                self.assertIsNone(r_n2.json()["folder_id"])

                # Folder filter on GET /api/notes
                filtered = client.get(f"/api/notes?folder_id={f_child['id']}").json()
                self.assertEqual([n["slug"] for n in filtered], ["ch1-intro"])

                # Export reflects nested folder paths and cross-folder relative links
                bundle = export_workspace_bundle(ws).files
                self.assertIn("notes/drafts/chapter-1/ch1-intro.md", bundle)
                self.assertIn("notes/root-memo.md", bundle)
                raw_ch1 = bundle["notes/drafts/chapter-1/ch1-intro.md"]
                ch1_md = raw_ch1.decode("utf-8") if isinstance(raw_ch1, bytes) else raw_ch1
                self.assertIn('folder: "Drafts / Chapter 1"', ch1_md)
                self.assertIn("(../../../notes/root-memo.md)", ch1_md)
                raw_root = bundle["notes/root-memo.md"]
                root_md = raw_root.decode("utf-8") if isinstance(raw_root, bytes) else raw_root
                self.assertIn("(../notes/drafts/chapter-1/ch1-intro.md)", root_md)

                # PATCH /api/notes/{ref} moves note to root via clear_folder
                r_move = client.patch(
                    "/api/notes/ch1-intro",
                    json={"clear_folder": True},
                    headers=hdrs,
                )
                self.assertEqual(r_move.status_code, 200, r_move.text)
                self.assertIsNone(r_move.json()["folder_id"])

                # Move note back into f_child, then delete f_child -> reparents note to f_root
                client.patch("/api/notes/ch1-intro", json={"folder_id": f_child["id"]}, headers=hdrs)
                f_grand = client.post(
                    "/api/note-folders",
                    json={"name": "Sub", "parent_id": f_child["id"]},
                    headers=hdrs,
                ).json()
                r_del = client.delete(f"/api/note-folders/{f_child['id']}", headers=hdrs)
                self.assertEqual(r_del.status_code, 200, r_del.text)
                self.assertTrue(r_del.json()["deleted"])
                self.assertEqual(r_del.json()["reparented_to"], f_root["id"])

                note_after = client.get("/api/notes/ch1-intro").json()
                self.assertEqual(note_after["folder_id"], f_root["id"])
                folders_after = {f["id"]: f for f in client.get("/api/note-folders").json()}
                self.assertEqual(folders_after[f_grand["id"]]["parent_id"], f_root["id"])

                # Folder named "versions" disambiguates safely and appears in INDEX.md
                f_ver = client.post("/api/note-folders", json={"name": "versions"}, headers=hdrs).json()
                client.put(
                    "/api/notes/ver-note",
                    json={"title": "Version Note", "body_md": "Hello", "folder_id": f_ver["id"]},
                    headers=hdrs,
                )
                bundle2 = export_workspace_bundle(ws).files
                self.assertIn("notes/versions-folder/ver-note.md", bundle2)
                idx_raw = bundle2["INDEX.md"]
                idx_md = idx_raw.decode("utf-8") if isinstance(idx_raw, bytes) else idx_raw
                self.assertIn("notes/versions-folder/ver-note.md", idx_md)
            finally:
                ws.close()

    def test_agent_note_write_supports_folder_id(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                folder = notes_chats.create_note_folder(ws, name="Reading Notes")
                chat = notes_chats.create_chat(
                    ws,
                    kind="synth",
                    title="Synth Chat",
                    session_id="ses_research",
                )
                ws.db.conn.execute(
                    "UPDATE chats SET propose_enabled = 1 WHERE id = ?",
                    (chat["id"],),
                )
                ws.db.conn.commit()
                sessions = {
                    "ses_research": SessionInfo(session_id="ses_research", agent="analyst-propose"),
                }
                agent_app = create_agent_app(ws, session_lookup=lambda sid: sessions.get(sid))
                ac = TestClient(agent_app, base_url="http://127.0.0.1:8766")

                res = ac.post(
                    "/agent-mcp/call",
                    headers={"X-OpenCode-Session": "ses_research"},
                    json={
                        "name": "note_write",
                        "arguments": {
                            "slug": "agent-draft",
                            "title": "Agent Draft",
                            "body_md": "Summary notes.",
                            "folder_id": folder["id"],
                        },
                    },
                )
                self.assertEqual(res.status_code, 200, res.text)
                note = notes_chats.get_note(ws, "agent-draft")
                self.assertEqual(note["folder_id"], folder["id"])
                self.assertEqual(note["owner"], "agent")
            finally:
                ws.close()


class TestGradingReviewNotesAndIsolation(unittest.TestCase):
    def test_manuscript_chat_eval_record_requires_propose_and_active_dossier(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                d1 = ingest.create_manuscript_dossier(ws, title="Thesis A", doc_type="thesis")
                d2 = ingest.create_manuscript_dossier(ws, title="Thesis B", doc_type="thesis")
                ms1_id = d1["source"]["id"]
                ev1_id = d1["evaluation_id"]
                ev2_id = d2["evaluation_id"]

                # Create a manuscript chat bound to Thesis A
                chat = notes_chats.create_chat(
                    ws,
                    kind="manuscript",
                    title="Thesis A chat",
                    source_id=ms1_id,
                    session_id="ses_ms_chat",
                )
                ws.db.conn.execute(
                    "UPDATE chats SET propose_enabled = 0 WHERE id = ?",
                    (chat["id"],),
                )
                ws.db.conn.commit()

                sessions = {
                    "ses_ms_chat": SessionInfo(session_id="ses_ms_chat", agent="manuscript-chat"),
                }
                agent_app = create_agent_app(ws, session_lookup=lambda sid: sessions.get(sid))
                ac = TestClient(agent_app, base_url="http://127.0.0.1:8766")

                # 1. With propose_enabled=0, eval_record is refused (403)
                r_off = ac.post(
                    "/agent-mcp/call",
                    headers={"X-OpenCode-Session": "ses_ms_chat"},
                    json={
                        "name": "eval_record",
                        "arguments": {
                            "review_id": ev1_id,
                            "category": "quality",
                            "verdict_kind": "gap",
                            "ai_comment": "Sample size is not justified.",
                            "payload": {"page": 2, "line": 5},
                        },
                    },
                )
                self.assertEqual(r_off.status_code, 403, r_off.text)

                # 2. Enable propose_enabled=1 -> allowed for active dossier ev1_id
                ws.db.conn.execute("UPDATE chats SET propose_enabled = 1 WHERE id = ?", (chat["id"],))
                ws.db.conn.commit()
                r_ok = ac.post(
                    "/agent-mcp/call",
                    headers={"X-OpenCode-Session": "ses_ms_chat"},
                    json={
                        "name": "eval_record",
                        "arguments": {
                            "review_id": ev1_id,
                            "category": "quality",
                            "verdict_kind": "gap",
                            "ai_comment": "Sample size is not justified.",
                            "payload": {"page": 2, "line": 5},
                        },
                    },
                )
                self.assertEqual(r_ok.status_code, 200, r_ok.text)
                ev1 = reviews.get_evaluation(ws, ev1_id)
                self.assertEqual(len(ev1["findings"]), 1)
                self.assertEqual(ev1["findings"][0]["owner"], "agent")
                self.assertEqual(ev1["findings"][0]["check_state"], "unchecked")

                # 3. Even with propose_enabled=1, targeting ANOTHER dossier ev2_id is refused (403)
                r_other = ac.post(
                    "/agent-mcp/call",
                    headers={"X-OpenCode-Session": "ses_ms_chat"},
                    json={
                        "name": "eval_record",
                        "arguments": {
                            "review_id": ev2_id,
                            "category": "quality",
                            "verdict_kind": "gap",
                            "ai_comment": "Cross-dossier write attempt",
                            "payload": {},
                        },
                    },
                )
                self.assertEqual(r_other.status_code, 403, r_other.text)
                self.assertEqual(len(reviews.get_evaluation(ws, ev2_id)["findings"]), 0)

                # 3b. With search_library=False, citing a Research library paper via eval_record is refused (403)
                r_lib_probe = ac.post(
                    "/agent-mcp/call",
                    headers={"X-OpenCode-Session": "ses_ms_chat"},
                    json={
                        "name": "eval_record",
                        "arguments": {
                            "review_id": ev1_id,
                            "category": "cited_claims",
                            "verdict_kind": "misquoted",
                            "ai_comment": "Probe library",
                            "payload": {"cited_source_id": "src-does-not-matter", "cited_quote": "secret"},
                        },
                    },
                )
                self.assertEqual(r_lib_probe.status_code, 403, r_lib_probe.text)

                # 4. General Desk proposals stay completely isolated from grading findings
                self.assertEqual(proposals.count_open(ws), 0)
                self.assertEqual(proposals.list_proposals(ws), [])
            finally:
                ws.close()

    def test_proposals_default_excludes_manuscripts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                d = ingest.create_manuscript_dossier(ws, title="Student Paper", doc_type="thesis")
                ms_id = d["source"]["id"]
                paper_pdf = Path(tmp) / "research.pdf"
                _make_multiline_pdf(paper_pdf, ["Research paper content"])
                paper = ingest.ingest_pdf(ws, paper_pdf, title="Research Paper", slug="research-paper")
                # Insert a legacy/direct manuscript proposal row to verify defense-in-depth exclusion
                ws.db.conn.execute(
                    "INSERT INTO proposals(id, kind, target_type, target_id, status, reason, after_json, "
                    "created_at, origin_actor) VALUES (?,?,?,?,?,?,?,?,?)",
                    (
                        "prop_ms_legacy",
                        "edit",
                        "source",
                        ms_id,
                        "open",
                        "test",
                        json.dumps({"title": "Edited Thesis"}),
                        "2026-05-01T10:00:00Z",
                        "agent",
                    ),
                )
                ws.db.conn.commit()
                proposals.create_proposal(
                    ws,
                    kind="edit",
                    target_type="card",
                    target_id=paper["id"],
                    after={"summary": "Updated summary"},
                    reason="test",
                    actor="agent",
                )
                # Default (Desk) excludes manuscript proposals
                self.assertEqual(proposals.count_open(ws), 1)
                self.assertEqual([p["target_id"] for p in proposals.list_proposals(ws)], [paper["id"]])
                # Opt-in include_manuscripts=True sees both
                self.assertEqual(proposals.count_open(ws, include_manuscripts=True), 2)
                self.assertEqual(len(proposals.list_proposals(ws, include_manuscripts=True)), 2)
            finally:
                ws.close()

    def test_jobs_scope_filtering_and_status_is_grading_tagging(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                d1 = ingest.create_manuscript_dossier(ws, title="Alpha Thesis", doc_type="thesis")
                d2 = ingest.create_manuscript_dossier(ws, title="Beta Thesis", doc_type="thesis")
                slug1 = d1["source"]["slug"]
                slug2 = d2["source"]["slug"]

                ws.db.conn.execute(
                    "INSERT INTO jobs(id, cmd, args_text, status, session_id, started_at) VALUES (?,?,?,?,?,?)",
                    ("job_res", "read", "smith2024", "done", "ses_res_job", "2026-05-01T10:00:00Z"),
                )
                ws.db.conn.execute(
                    "INSERT INTO jobs(id, cmd, args_text, status, session_id, started_at) VALUES (?,?,?,?,?,?)",
                    ("job_gr1", "verify", f"--manuscript {slug1} --only quality", "done", "ses_gr1", "2026-05-01T11:00:00Z"),
                )
                ws.db.conn.execute(
                    "INSERT INTO jobs(id, cmd, args_text, status, session_id, started_at) VALUES (?,?,?,?,?,?)",
                    ("job_gr2", "verify", f"--manuscript {slug2}", "done", "ses_gr2", "2026-05-01T12:00:00Z"),
                )
                ws.db.conn.commit()
                # Subagent child of grading job
                ws.db.conn.execute(
                    "INSERT INTO session_parents(session_id, parent_id) VALUES (?, ?)",
                    ("ses_gr1_sub", "ses_gr1"),
                )
                ws.db.conn.commit()

                tok = "jobs-tok-123"
                app = create_human_app(ws, token=tok)
                client = TestClient(app, base_url="http://127.0.0.1:8765")
                client.get(f"/?token={tok}", follow_redirects=False)

                res_jobs = client.get("/api/jobs?scope=research").json()
                self.assertEqual([j["id"] for j in res_jobs], ["job_res"])
                self.assertFalse(res_jobs[0]["is_grading"])

                gr_jobs = client.get("/api/jobs?scope=grading").json()
                self.assertEqual({j["id"] for j in gr_jobs}, {"job_gr1", "job_gr2"})
                self.assertTrue(all(j["is_grading"] for j in gr_jobs))

                d1_jobs = client.get(f"/api/jobs?scope=grading&dossier_ref={slug1}").json()
                self.assertEqual([j["id"] for j in d1_jobs], ["job_gr1"])

                # AgentRunner.status() tags permissions & questions with is_grading
                runner = AgentRunner(ws, EventBus())
                fake_oc = mock.MagicMock()
                fake_oc.check.return_value = {"ok": True, "version": "2.5.1"}
                fake_oc.models.return_value = []
                fake_oc.default_model.return_value = None
                fake_oc.call.return_value = {
                    "data": [
                        {"id": "p1", "sessionID": "ses_gr1_sub", "permission": "read"},
                        {"id": "p2", "sessionID": "ses_res_job", "permission": "read"},
                    ]
                }
                fake_oc.forms.return_value = [
                    {"id": "q1", "sessionID": "ses_gr1", "title": "Grading Q"},
                    {"id": "q2", "sessionID": "ses_res_job", "title": "Research Q"},
                ]
                runner.oc = fake_oc
                st = runner.status()
                perms_by_id = {p["id"]: p for p in st["permissions"]}
                qs_by_id = {q["id"]: q for q in st["questions"]}
                self.assertTrue(perms_by_id["p1"]["is_grading"])
                self.assertFalse(perms_by_id["p2"]["is_grading"])
                self.assertTrue(qs_by_id["q1"]["is_grading"])
                self.assertFalse(qs_by_id["q2"]["is_grading"])
            finally:
                ws.close()

    def test_pdf_page_words_returns_visual_line_numbers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf_path = Path(tmp) / "sample.pdf"
                _make_multiline_pdf(
                    pdf_path,
                    [
                        "First line of text here",
                        "Second line with more words",
                        "Third line conclusion",
                    ],
                )
                src = ingest.ingest_pdf(ws, pdf_path, title="Multiline Sample")
                wdata = ingest.get_page_words(ws, src["id"], 1)
                words = wdata["words"]
                word_lines = wdata["word_lines"]
                self.assertEqual(len(words), len(word_lines))
                self.assertGreater(len(words), 6)
                # Preserve 5-element tuple contract on words
                self.assertTrue(all(len(w) == 5 for w in words))
                # Map words to visual line numbers 1, 2, 3
                by_word = {w[4]: ln for w, ln in zip(words, word_lines)}
                self.assertEqual(by_word["First"], 1)
                self.assertEqual(by_word["Second"], 2)
                self.assertEqual(by_word["Third"], 3)
            finally:
                ws.close()


if __name__ == "__main__":
    unittest.main()

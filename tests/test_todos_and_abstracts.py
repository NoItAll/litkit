"""Tests for note TODO parsing/filtering/toggling, todo_upcoming_days setting, and closest-abstract LLM extraction."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests._pdf_helpers import make_pdf
from tests.asgi_client import TestClient

from litkit.api.human_app import create_human_app
from litkit.services import ingest, notes_chats, reviews, screening, todos
from litkit.services.workspace import Workspace


def _make_pdf(path: Path, text: str) -> None:
    make_pdf(path, text)


class TestTodosAndAbstractExtraction(unittest.TestCase):
    def test_parse_list_filter_and_toggle_note_todos_and_setting(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(Path(tmp) / "ws")
            try:
                f_root = notes_chats.create_note_folder(ws, "Drafts", actor="human")
                f_sub = notes_chats.create_note_folder(ws, "Chapter 1", parent_id=f_root["id"], actor="human")
                f_other = notes_chats.create_note_folder(ws, "Admin", actor="human")

                notes_chats.upsert_note(
                    ws,
                    "ch1-plan",
                    title="Chapter 1 Plan",
                    folder_id=f_sub["id"],
                    body_md=(
                        "# Plan\n"
                        "- [ ] Finish methods section @due(2026-12-26)\n"
                        "- [ ] Check tables due:2026-12-30\n"
                        "- [x] Submit ethics form @due(2026-12-27)\n"
                        "- [ ] Polish appendix @due(2027-01-15)\n"
                        "- [ ] Brainstorm future work\n"
                        "```todo\n"
                        "- [ ] Fake task inside code fence @due(2026-12-28)\n"
                        "```\n"
                    ),
                    actor="human",
                )
                notes_chats.upsert_note(
                    ws,
                    "admin-tasks",
                    title="Admin Tasks",
                    folder_id=f_other["id"],
                    body_md=(
                        "- [ ] Book conference flight @due(2026-12-31)\n"
                        "- [ ] Invalid date task @due(2026-02-31)\n"
                    ),
                    actor="human",
                )

                tok = "tok-todos"
                app = create_human_app(ws, token=tok)
                client = TestClient(app, base_url="http://127.0.0.1:8765")
                client.get(f"/?token={tok}", follow_redirects=False)
                hdr = {"X-Litdesk": "1"}

                # Default setting is 4 days
                r_set = client.get("/api/settings")
                self.assertEqual(r_set.status_code, 200)
                self.assertEqual(r_set.json()["todo_upcoming_days"], 4)

                # Upcoming open TODOs on 2026-12-28 with default 4 days (<= 2027-01-01):
                # overdue (12-26), 12-30, 12-31; excludes done (12-27), far future (01-15), no-deadline, invalid date, fenced block
                r_up = client.get(
                    "/api/note-todos",
                    params={"deadline": "upcoming", "include_done": "false", "today": "2026-12-28"},
                )
                self.assertEqual(r_up.status_code, 200, r_up.text)
                up = r_up.json()
                self.assertEqual(up["upcoming_days"], 4)
                texts = [i["text"] for i in up["items"]]
                self.assertEqual(
                    texts,
                    ["Finish methods section", "Check tables", "Book conference flight"],
                )
                self.assertTrue(up["items"][0]["overdue"])
                self.assertEqual(up["items"][0]["due_in_days"], -2)
                self.assertEqual(up["items"][1]["due_in_days"], 2)
                self.assertEqual(up["items"][2]["due_in_days"], 3)

                # Configure todo_upcoming_days = 2 via Settings -> excludes 12-31 (3 days away)
                r_patch_set = client.patch("/api/settings", json={"todo_upcoming_days": 2}, headers=hdr)
                self.assertEqual(r_patch_set.status_code, 200, r_patch_set.text)
                self.assertEqual(r_patch_set.json()["todo_upcoming_days"], 2)
                r_up2 = client.get(
                    "/api/note-todos",
                    params={"deadline": "upcoming", "include_done": "false", "today": "2026-12-28"},
                )
                self.assertEqual([i["text"] for i in r_up2.json()["items"]], ["Finish methods section", "Check tables"])

                # Folder filter includes nested subfolders (Drafts -> Drafts / Chapter 1)
                r_fld = client.get(
                    "/api/note-todos",
                    params={"folders": ["Drafts"], "include_done": "true", "today": "2026-12-28"},
                )
                self.assertEqual(r_fld.status_code, 200)
                self.assertTrue(all(i["note_slug"] == "ch1-plan" for i in r_fld.json()["items"]))
                self.assertEqual(len(r_fld.json()["items"]), 5)

                # File filter + deadline range filter
                r_rng = client.get(
                    "/api/note-todos",
                    params={
                        "notes": ["ch1-plan"],
                        "deadline": "range",
                        "date_from": "2026-12-29",
                        "date_to": "2027-01-20",
                        "include_done": "false",
                        "today": "2026-12-28",
                    },
                )
                self.assertEqual(r_rng.status_code, 200)
                self.assertEqual([i["text"] for i in r_rng.json()["items"]], ["Check tables", "Polish appendix"])

                # Toggle TODO checkbox back to source note
                target_item = up["items"][0]
                r_tog = client.post(
                    f"/api/notes/{target_item['note_slug']}/todos/toggle",
                    json={"line_no": target_item["line_no"], "done": True, "expected_text": target_item["raw_text"]},
                    headers=hdr,
                )
                self.assertEqual(r_tog.status_code, 200, r_tog.text)
                updated_note = notes_chats.get_note(ws, "ch1-plan")
                self.assertIn("- [x] Finish methods section @due(2026-12-26)", updated_note["body_md"])
                # Verify untouched fenced code block stays intact
                self.assertIn("- [ ] Fake task inside code fence @due(2026-12-28)", updated_note["body_md"])

                # Invalid todo_upcoming_days rejected
                r_bad = client.patch("/api/settings", json={"todo_upcoming_days": 999}, headers=hdr)
                self.assertEqual(r_bad.status_code, 400)
            finally:
                ws.close()

    def test_abstract_extraction_does_not_require_abstract_word_and_uses_closest_text(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(Path(tmp) / "ws")
            try:
                p_path = Path(tmp) / "no_abstract_word.pdf"
                _make_pdf(
                    p_path,
                    "Field Observations on Distributed Code Reviews\n"
                    "Dana Sterling, Institute of Computing\n"
                    "In this paper we analyze 140 engineering teams adopting asynchronous review checklists.\n"
                    "Teams with structured checklists caught 42 percent more defects before release.\n\n"
                    "Background and Context\n"
                    "LONG_BODY_SECTION_NOT_PART_OF_SUMMARY.",
                )
                src = ingest.ingest_pdf(ws, p_path, title="Field Observations on Distributed Code Reviews", actor="human")
                rev = reviews.create_review(
                    ws,
                    "code-review-rev",
                    title="Code Review Practices",
                    questions=["Do checklists improve defect detection?"],
                    actor="human",
                )

                prompts_seen: list[str] = []
                replies_queue: list[str] = [
                    # Secondary LLM returns closest-to-abstract anchors without requiring has_abstract or "Abstract" heading
                    json.dumps({
                        "start": "In this paper we analyze 140 engineering teams",
                        "end": "caught 42 percent more defects before release.",
                    }),
                    json.dumps({
                        "decision": "include",
                        "reason": "Teams with structured checklists caught 42 percent more defects before release.",
                    }),
                ]

                fake_oc = mock.MagicMock()
                fake_oc.url = "http://127.0.0.1:4096"
                fake_oc.check.return_value = {"ok": True}
                fake_oc.create_session.side_effect = lambda title, **kw: f"ses-noabs-{len(prompts_seen) + 1}"
                fake_oc.prompt.side_effect = lambda sid, txt, **kw: prompts_seen.append(txt)
                fake_oc.messages.side_effect = lambda sid, **kw: [
                    {"type": "assistant", "content": [{"type": "text", "text": replies_queue.pop(0)}]}
                ]

                tok = "tok-noabs"
                app = create_human_app(ws, token=tok)
                runner = app.state.runner
                runner.oc = fake_oc
                idle_q = mock.MagicMock()
                idle_q.get.return_value = {"t": "idle"}
                runner.hub = mock.MagicMock()
                runner.hub.listen.return_value = idle_q

                # Mark previously cached as 'none' and verify force=True retries with the new closest-text prompt
                screening.set_source_abstract(ws, src["id"], "", status="none")

                client = TestClient(app, base_url="http://127.0.0.1:8765")
                client.get(f"/?token={tok}", follow_redirects=False)
                hdr = {"X-Litdesk": "1"}

                with mock.patch("litkit.api.agent_runner.require_sandbox"):
                    r = client.post(
                        f"/api/reviews/{rev['id']}/screen-sources",
                        json={"source_ids": [src["id"]], "force": True},
                        headers=hdr,
                    )
                self.assertEqual(r.status_code, 200, r.text)
                data = r.json()
                self.assertEqual(data["included"], 1)
                self.assertIn("closest to an abstract", prompts_seen[0].lower())
                self.assertIn('does not have to be present', prompts_seen[0].lower())
                # Screening prompt used the extracted closest-to-abstract text, not the body section
                self.assertIn("caught 42 percent more defects before release.", prompts_seen[1])
                self.assertNotIn("LONG_BODY_SECTION_NOT_PART_OF_SUMMARY", prompts_seen[1])

                abs_info = screening.get_source_abstract(ws, src["id"], allow_fallback=False)
                self.assertTrue(abs_info["is_abstract"])
                self.assertIn("42 percent more defects before release.", abs_info["text"])
            finally:
                ws.close()


if __name__ == "__main__":
    unittest.main()

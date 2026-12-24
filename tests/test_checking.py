"""The check queue: claims are due when the user's own work rests on them, not because they were extracted."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import fitz

from litkit.services import Workspace, checking, ingest, knowledge, notes_chats, reviews

LINES = ("Spacing improved retention by 25 percent.", "Older learners dropped out more often.")
AGENT = {"actor": "agent", "model": "m/1"}


class TestCheckQueue(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ws = Workspace(tmp.name)
        self.addCleanup(self.ws.close)
        path = Path(tmp.name) / "p.pdf"
        doc = fitz.open()
        doc.new_page().insert_text((72, 72), "\n".join(LINES))
        doc.save(str(path))
        doc.close()
        self.sid = ingest.ingest_pdf(self.ws, path, title="Spacing", slug="spacing", actor="human")["id"]
        self.main, self.side = (self._finding(t) for t in LINES)

    def _finding(self, text: str, statement: str = "", **kw: object) -> str:
        q = knowledge.add_quote(self.ws, self.sid, text, page=1, **AGENT)
        return knowledge.create_item(self.ws, kind="finding", statement=statement or text, source_id=self.sid, quote_ids=[q["id"]], **AGENT, **kw)["id"]

    def _groups(self) -> list[tuple[str, list[str]]]:
        return [(g["kind"], g["item_ids"]) for g in checking.check_queue(self.ws)["groups"]]

    def test_only_what_the_users_work_rests_on_is_due(self) -> None:
        agent_syn = knowledge.create_item(self.ws, kind="synthesized", statement="Agent view.", supports=[self.main, self.side], **AGENT)
        self.assertEqual(self._groups(), [])
        knowledge.create_item(self.ws, kind="synthesized", statement="My view.", supports=[self.main], actor="human")
        self.assertEqual(self._groups(), [("synthesized", [self.main])])
        # through an agent's synthesis, everything below it is due as well
        notes_chats.upsert_note(self.ws, "draft", title="Draft", body_md=f"As [[{agent_syn['id']}]] says", actor="human")
        self.assertCountEqual(dict(self._groups())["note"], [agent_syn["id"], self.main, self.side])
        self.assertEqual(checking.check_queue(self.ws)["to_check"], 3)
        self.assertCountEqual(checking.check_sample(self.ws), [agent_syn["id"], self.main, self.side])

    def test_objections_and_later_changes(self) -> None:
        syn = knowledge.create_item(self.ws, kind="synthesized", statement="My view.", supports=[self.main], actor="human")
        knowledge.add_objection(self.ws, self.main, "verifier", "No numbers", actor="agent")
        self.assertEqual(checking.check_queue(self.ws)["groups"][0]["objections"], 1)
        knowledge.check_item(self.ws, self.main, "accept", settle_objections=True, actor="human")
        self.assertEqual(self._groups(), [])
        knowledge.add_objection(self.ws, syn["id"], "critic", "Too broad", actor="agent")
        self.assertEqual(self._groups(), [("changed", [syn["id"]])])
        knowledge.check_item(self.ws, self.side, "reject", note="wrong", actor="human")
        self.assertEqual(checking.check_sample(self.ws), [])

    def test_review_cells_count_once_the_source_is_included(self) -> None:
        rq = knowledge.create_item(self.ws, kind="question", statement="Does spacing help?", actor="human")
        rev = reviews.create_review(self.ws, "rev", title="Rev", questions=[rq["id"]], columns=[{"key": "effect", "kind": "effect"}])
        cell = self._finding(LINES[0], "Retention rose by a quarter.", review_id=rev["id"], review_col="effect")
        self.assertEqual(self._groups(), [])
        reviews.set_inclusion(self.ws, rev["id"], self.sid, "include", reason="fits", actor="human")
        self.assertEqual(self._groups(), [("review", [cell])])


if __name__ == "__main__":
    unittest.main()

"""A claim is flagged when evidence it rests on is edited, rejected or retracted."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import fitz

from litkit.db import undo_session
from litkit.services import Workspace, ingest, knowledge

LINES = ("Error rate fell by 35 percent across 240 participants", "Fatigue predicted medication errors among junior staff")


class TestBasisChange(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ws = Workspace(Path(tmp.name) / "ws")
        self.addCleanup(self.ws.close)
        pdf = Path(tmp.name) / "p.pdf"
        doc = fitz.open()
        doc.new_page().insert_text((72, 72), ".\n".join(LINES))
        doc.save(str(pdf))
        doc.close()
        self.src = ingest.ingest_pdf(self.ws, pdf, title="Sleep", actor="human")["id"]
        self.a, self.b = (self._finding(t) for t in LINES)
        self.synth = knowledge.create_item(self.ws, kind="synthesized", statement="Sleep matters", supports=[self.a], contests=[self.b], actor="human")["id"]

    def _finding(self, text: str) -> str:
        q = knowledge.add_quote(self.ws, self.src, text, actor="agent", session_id="read")
        return knowledge.create_item(self.ws, kind="finding", statement=text, source_id=self.src, quote_ids=[q["id"]], actor="agent", session_id="read")["id"]

    def _open(self, item_id: str | None = None) -> list[str]:
        return [o["why"] for o in knowledge.get_item(self.ws, item_id or self.synth)["objections"] if not o["settled"]]

    def _state(self) -> str:
        return knowledge.get_item(self.ws, self.synth)["effective_check_state"]

    def test_each_change_flags_the_claim_and_keeps_its_check(self) -> None:
        self.assertEqual(self._state(), "checked")
        knowledge.update_item(self.ws, self.a, {"statement": "Errors fell"}, actor="agent", session_id="edit")
        knowledge.check_item(self.ws, self.b, "reject", note="weak design")
        knowledge.retract_item(self.ws, self.a, "wrong table")
        self.assertEqual(sorted(self._open()), sorted([f"evidence {self.a} was edited", f"evidence {self.b} was rejected", f"evidence {self.a} was retracted"]))
        self.assertEqual(self._state(), "objection")
        self.assertEqual(knowledge.get_item(self.ws, self.synth)["check_state"], "checked")
        knowledge.check_item(self.ws, self.synth, "accept", settle_objections=True)
        self.assertEqual((self._state(), self._open()), ("checked", []))

    def test_an_agent_cannot_pose_as_the_automatic_flag(self) -> None:
        with self.assertRaisesRegex(ValueError, "raised by litkit only"):
            knowledge.add_objection(self.ws, self.synth, " basis ", "made up")

    def test_only_a_change_of_content_counts_and_is_flagged_once(self) -> None:
        text = knowledge.get_item(self.ws, self.a)["statement"]
        knowledge.update_item(self.ws, self.a, {"statement": text, "free_text": "a remark"}, actor="agent")
        knowledge.check_item(self.ws, self.b, "accept", settle_objections=True)
        self.assertEqual(self._open(), [])
        for n in range(2):
            knowledge.update_item(self.ws, self.a, {"scope_text": f"ward {n}"}, actor="agent")
        self.assertEqual(self._open(), [f"evidence {self.a} was edited"])
        knowledge.check_item(self.ws, self.synth, "accept", settle_objections=True)
        knowledge.update_item(self.ws, self.a, {"scope_text": "all wards"}, actor="agent")
        self.assertEqual(self._open(), [f"evidence {self.a} was edited"], "a change after settling is news again")

    def test_only_claims_resting_directly_on_it_are_flagged(self) -> None:
        upper = knowledge.create_item(self.ws, kind="model", statement="Sleep model", supports=[self.synth], actor="human")["id"]
        knowledge.retract_item(self.ws, self.a, "wrong table")
        self.assertEqual(self._open(upper), [])
        self.assertNotIn(f"evidence {self.a} was retracted", self._open(self.b))

    def test_accepting_rejected_evidence_after_all_settles_the_flag(self) -> None:
        knowledge.check_item(self.ws, self.a, "reject", note="misclick")
        self.assertEqual(self._state(), "objection")
        knowledge.check_item(self.ws, self.a, "accept")
        self.assertEqual(self._state(), "checked")

    def test_undo_of_the_edit_removes_the_flag(self) -> None:
        knowledge.update_item(self.ws, self.a, {"statement": "Errors fell"}, actor="agent", session_id="edit")
        self.assertEqual(self._state(), "objection")
        undo_session(self.ws.db, ["edit"])
        self.assertEqual((self._state(), self._open()), ("checked", []))

    def test_a_flag_does_not_block_undoing_the_flagged_claim(self) -> None:
        mine = knowledge.create_item(self.ws, kind="model", statement="Agent model", supports=[self.a], actor="agent", session_id="model")["id"]
        knowledge.retract_item(self.ws, self.a, "wrong table")
        self.assertEqual(len(self._open(mine)), 1)
        undo_session(self.ws.db, ["model"])
        with self.assertRaises(LookupError):
            knowledge.get_item(self.ws, mine)


if __name__ == "__main__":
    unittest.main()

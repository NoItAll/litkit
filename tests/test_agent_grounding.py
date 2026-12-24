"""An agent's synthesis or model must rest on quotes or claims; the user's own items need not."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import fitz

from litkit.services import Workspace, ingest, knowledge

LINES = ("Error rate fell by 35 percent across 240 participants", "Fatigue predicted medication errors among junior staff")


class TestAgentGrounding(unittest.TestCase):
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
        src = ingest.ingest_pdf(self.ws, pdf, title="Sleep", actor="human")
        self.quotes = [knowledge.add_quote(self.ws, src["id"], t, actor="agent")["id"] for t in LINES]
        self.claims = [
            knowledge.create_item(self.ws, kind="finding", statement=t, source_id=src["id"], quote_ids=[q], actor="agent")["id"]
            for t, q in zip(LINES, self.quotes)
        ]
        self.question = knowledge.create_item(self.ws, kind="question", statement="Does sleep matter?", actor="agent")["id"]

    def _add(self, kind: str, actor: str = "agent", **kw) -> dict:
        self.n = getattr(self, "n", 0) + 1
        return knowledge.create_item(self.ws, kind=kind, statement=f"Statement {self.n}", actor=actor, **kw)

    def _refused(self, kind: str, **kw) -> None:
        with self.assertRaisesRegex(ValueError, f"{kind} items require"):
            self._add(kind, **kw)

    def test_refused_without_a_basis(self) -> None:
        for kind in ("synthesized", "model"):
            self._refused(kind)
            self._refused(kind, supports=[self.question])
            self._refused(kind, answers=[self.question])
        self._refused("synthesized", supports=self.claims[:1])
        self._refused("synthesized", supports=self.claims[:1], contests=self.claims[:1])

    def test_quotes_or_enough_claims_suffice(self) -> None:
        self._add("synthesized", quote_ids=self.quotes[:1])
        self._add("synthesized", supports=self.claims[:1], contests=self.claims[1:])
        self._add("model", quote_ids=self.quotes[:1])
        self._add("model", supports=self.claims[:1])

    def test_retracted_and_rejected_claims_do_not_count(self) -> None:
        knowledge.check_item(self.ws, self.claims[0], "reject", note="wrong")
        self._refused("model", supports=self.claims[:1])
        self._refused("synthesized", supports=self.claims)

    def test_an_agent_cannot_remove_the_last_basis(self) -> None:
        m = self._add("model", quote_ids=self.quotes[:1])
        with self.assertRaisesRegex(ValueError, "model items require"):
            knowledge.update_item(self.ws, m["id"], {}, quote_ids=[], actor="agent")
        backed = self._add("model", quote_ids=self.quotes[:1], supports=self.claims[:1])
        knowledge.update_item(self.ws, backed["id"], {}, quote_ids=[], actor="agent")

    def test_the_user_is_not_restricted(self) -> None:
        self.assertEqual(self._add("synthesized", actor="human")["owner"], "human")
        self.assertEqual(self._add("model", actor="human")["owner"], "human")


if __name__ == "__main__":
    unittest.main()

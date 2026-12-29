"""An agent's synthesis or model must rest on quotes or claims; the user's own items need not."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from litkit.services import Workspace, ingest, knowledge
from tests._pdf_helpers import make_pdf

LINES = ("Error rate fell by 35 percent across 240 participants", "Fatigue predicted medication errors among junior staff")


class TestAgentGrounding(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ws = Workspace(Path(tmp.name) / "ws")
        self.addCleanup(self.ws.close)
        pdf = make_pdf(Path(tmp.name) / "p.pdf", ".\n".join(LINES))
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

    def _ingest_structured_paper(self) -> dict:
        page_text = (
            "Sleep Deprivation in Clinical Wards\n"
            "Abstract\n"
            "Abstract-only headline claiming errors halved across all shifts.\n"
            "Fatigue significantly slowed triage decisions across shifts.\n"
            "1. Results\n"
            "In the randomized cohort of 240 nurses, medication errors fell by 32 percent (p = 0.004).\n"
            "Fatigue significantly slowed triage decisions across shifts.\n"
            "2. Discussion\n"
            "These results suggest shift caps reduce avoidable medication errors without lowering throughput.\n"
        )
        pdf = make_pdf(self.ws.root / "structured.pdf", page_text)
        return ingest.ingest_pdf(self.ws, pdf, title="Structured Sleep Trial", actor="human")

    def test_agent_quote_rejects_abstract_only_passage(self) -> None:
        src = self._ingest_structured_paper()
        with self.assertRaisesRegex(ValueError, "Abstract"):
            knowledge.add_quote(
                self.ws,
                src["id"],
                "Abstract-only headline claiming errors halved across all shifts.",
                actor="agent",
            )

    def test_agent_quote_accepts_body_and_repeated_sentences(self) -> None:
        src = self._ingest_structured_paper()
        q_res = knowledge.add_quote(
            self.ws,
            src["id"],
            "In the randomized cohort of 240 nurses, medication errors fell by 32 percent (p = 0.004).",
            actor="agent",
        )
        self.assertEqual(q_res["owner"], "agent")
        q_disc = knowledge.add_quote(
            self.ws,
            src["id"],
            "These results suggest shift caps reduce avoidable medication errors without lowering throughput.",
            actor="agent",
        )
        self.assertEqual(q_disc["owner"], "agent")
        q_both = knowledge.add_quote(
            self.ws,
            src["id"],
            "Fatigue significantly slowed triage decisions across shifts.",
            actor="agent",
        )
        self.assertEqual(q_both["owner"], "agent")

    def test_human_quote_allows_abstract_passage(self) -> None:
        src = self._ingest_structured_paper()
        q = knowledge.add_quote(
            self.ws,
            src["id"],
            "Abstract-only headline claiming errors halved across all shifts.",
            actor="human",
        )
        self.assertEqual(q["owner"], "human")

    def test_agent_quote_rejects_boundary_spanning_abstract_quote(self) -> None:
        src = self._ingest_structured_paper()
        with self.assertRaisesRegex(ValueError, "Abstract"):
            knowledge.add_quote(
                self.ws,
                src["id"],
                "Abstract Abstract-only headline claiming errors halved across all shifts.",
                actor="agent",
            )

    def test_block_only_paper_accepts_repeated_sentence_in_results_and_rejects_abstract_only(self) -> None:
        src = self._ingest_structured_paper()
        # Remove raw.md and populate explicit source_blocks to exercise the block-only fallback path
        raw_p = self.ws.source_dir(src["id"], "paper") / "raw.md"
        if raw_p.exists():
            raw_p.unlink()
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.conn.execute("DELETE FROM source_blocks WHERE source_id = ?", (src["id"],))
            tx.conn.execute(
                "INSERT INTO source_blocks (block_id, source_id, page, section, text, line_start, line_end, speaker) "
                "VALUES (?, ?, 1, ?, ?, NULL, NULL, '')",
                (
                    "blk-abs",
                    src["id"],
                    "Abstract",
                    "Abstract-only headline claiming errors halved across all shifts. "
                    "Fatigue significantly slowed triage decisions across shifts.",
                ),
            )
            tx.conn.execute(
                "INSERT INTO source_blocks (block_id, source_id, page, section, text, line_start, line_end, speaker) "
                "VALUES (?, ?, 1, ?, ?, NULL, NULL, '')",
                (
                    "blk-res",
                    src["id"],
                    "Results",
                    "Fatigue significantly slowed triage decisions across shifts.",
                ),
            )
            tx.conn.execute(
                "INSERT INTO source_blocks (block_id, source_id, page, section, text, line_start, line_end, speaker) "
                "VALUES (?, ?, 1, ?, ?, NULL, NULL, '')",
                (
                    "blk-disc",
                    src["id"],
                    "Discussion",
                    "These results suggest shift caps reduce avoidable medication errors without lowering throughput.",
                ),
            )
            tx.update_row(
                "sources",
                {"id": src["id"]},
                {
                    "abstract_text": (
                        "Abstract-only headline claiming errors halved across all shifts. "
                        "Fatigue significantly slowed triage decisions across shifts."
                    ),
                    "abstract_status": "found",
                },
            )
        # Sentence repeated verbatim in a Results block must be accepted even when raw.md is absent
        q_ok = knowledge.add_quote(
            self.ws,
            src["id"],
            "Fatigue significantly slowed triage decisions across shifts.",
            actor="agent",
        )
        self.assertEqual(q_ok["owner"], "agent")
        # Abstract-only sentence must still be rejected
        with self.assertRaisesRegex(ValueError, "Abstract"):
            knowledge.add_quote(
                self.ws,
                src["id"],
                "Abstract-only headline claiming errors halved across all shifts.",
                actor="agent",
            )

    def test_abstract_tail_fallback_uses_last_match_when_phrase_repeats(self) -> None:
        src = self._ingest_structured_paper()
        # Craft raw.md where the 5-word tail phrase repeats inside the abstract, and stored abstract_text
        # has a minor punctuation/ellipsis difference so _is_abstract_only_quote uses the head/tail fallback.
        raw_p = self.ws.source_dir(src["id"], "paper") / "raw.md"
        raw_p.write_text(
            "Title\n\nAbstract\n"
            "First summary sentence across all clinical wards today. "
            "Unique late abstract claim about halved errors across all clinical wards today.\n\n"
            "1. Results\n"
            "In the randomized cohort of 240 nurses, medication errors fell by 32 percent (p = 0.004).\n",
            encoding="utf-8",
        )
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row(
                "sources",
                {"id": src["id"]},
                {
                    "abstract_text": (
                        "First summary sentence across all clinical wards today; "
                        "Unique late abstract claim about halved errors across all clinical wards today."
                    ),
                    "abstract_status": "found",
                },
            )
        with self.assertRaisesRegex(ValueError, "Abstract"):
            knowledge.add_quote(
                self.ws,
                src["id"],
                "Unique late abstract claim about halved errors across all clinical wards today.",
                actor="agent",
            )

    def test_blind_write_rejects_abstract_only_cell_quotes(self) -> None:
        from litkit.services import reviews

        src = self._ingest_structured_paper()
        rev = reviews.create_review(self.ws, "sleep-rev", title="Sleep Review", actor="human")
        reviews.set_inclusion(self.ws, rev["id"], src["id"], "include", actor="human")
        with self.assertRaisesRegex(ValueError, "Abstract"):
            reviews.blind_write(
                self.ws,
                rev["id"],
                src["id"],
                stance="supports",
                cells={
                    "effect": {
                        "value": "Halved errors",
                        "quote": "Abstract-only headline claiming errors halved across all shifts.",
                    }
                },
            )
        # Body quote succeeds
        rec = reviews.blind_write(
            self.ws,
            rev["id"],
            src["id"],
            stance="supports",
            cells={
                "effect": {
                    "value": "Reduced 32%",
                    "quote": "In the randomized cohort of 240 nurses, medication errors fell by 32 percent (p = 0.004).",
                }
            },
        )
        self.assertEqual(rec["source_id"], src["id"])

    def test_small_reader_prompt_instructs_skipping_abstract(self) -> None:
        from collections import OrderedDict
        import queue
        import threading

        from litkit.api.runner.briefs import BriefsMixin

        captured: list[str] = []

        class _FakeOC:
            def create_session(self, title, **kw):
                return "sub-1"

            def prompt(self, sid, text):
                captured.append(text)

            def messages(self, sid, limit=10):
                return [{"type": "assistant", "content": [{"type": "text", "text": "Grounded body brief."}]}]

        class _FakeHub:
            def listen(self, sid):
                q: queue.Queue[dict] = queue.Queue()
                q.put({"t": "idle"})
                return q

            def unlisten(self, sid, q):
                pass

            def forget(self, sid):
                pass

        class _FakeBus:
            def publish(self, ev):
                pass

        class _Runner(BriefsMixin):
            def __init__(self, ws):
                self.ws = ws
                self.oc = _FakeOC()
                self.hub = _FakeHub()
                self.bus = _FakeBus()
                self._state_lock = threading.Lock()
                self._brief_cache: OrderedDict = OrderedDict()
                self._active_chat_sids: dict[str, str] = {}
                self._cancelled_chats: set[str] = set()

        runner = _Runner(self.ws)
        brief, rec = runner._extract_full_source_with_small_llm(
            chat_id="c1",
            src={"id": "src-1", "slug": "sleep-2025"},
            raw_txt="## Abstract\nHeadline.\n## Results\nErrors fell 32%.",
            question="What were the results?",
            model="test/model",
        )
        self.assertEqual(brief, "Grounded body brief.")
        self.assertEqual(rec["status"], "completed")
        self.assertEqual(len(captured), 1)
        prompt = captured[0]
        self.assertIn("Skip the Abstract", prompt)
        self.assertIn("Results, Discussion, Methods, and tables", prompt)
        self.assertIn("never quote or base claims on the Abstract", prompt)

    def test_agent_items_reject_reusing_human_abstract_quote(self) -> None:
        src = self._ingest_structured_paper()
        q_abs = knowledge.add_quote(
            self.ws,
            src["id"],
            "Abstract-only headline claiming errors halved across all shifts.",
            actor="human",
        )
        q_body = knowledge.add_quote(
            self.ws,
            src["id"],
            "In the randomized cohort of 240 nurses, medication errors fell by 32 percent (p = 0.004).",
            actor="agent",
        )
        for kind in ("finding", "synthesized", "model"):
            kw = {"source_id": src["id"]} if kind == "finding" else {}
            with self.assertRaisesRegex(ValueError, "Abstract"):
                knowledge.create_item(
                    self.ws, kind=kind, statement=f"Agent {kind}", quote_ids=[q_abs["id"]], actor="agent", **kw
                )
        fn = knowledge.create_item(
            self.ws, kind="finding", statement="Body finding", source_id=src["id"], quote_ids=[q_body["id"]], actor="agent"
        )
        with self.assertRaisesRegex(ValueError, "Abstract"):
            knowledge.update_item(self.ws, fn["id"], {}, quote_ids=[q_abs["id"]], actor="agent")
        # Human claims remain unrestricted
        h_fn = knowledge.create_item(
            self.ws, kind="finding", statement="Human finding", source_id=src["id"], quote_ids=[q_abs["id"]], actor="human"
        )
        self.assertEqual(h_fn["owner"], "human")

    def test_note_marks_reject_abstract_quotes(self) -> None:
        from litkit.services import notes_chats

        src = self._ingest_structured_paper()
        note = notes_chats.upsert_note(self.ws, "sleep-note", title="Sleep", body_md="Medication errors dropped on wards.", actor="human")
        q_abs = knowledge.add_quote(
            self.ws,
            src["id"],
            "Abstract-only headline claiming errors halved across all shifts.",
            actor="human",
        )
        with self.assertRaisesRegex(ValueError, "Abstract"):
            notes_chats.set_note_marks(
                self.ws,
                note["id"],
                [{"text": "Medication errors dropped on wards.", "mark": "supported", "quotes": [{"source_id": src["id"], "quote": "Abstract-only headline claiming errors halved across all shifts."}]}],
            )
        with self.assertRaisesRegex(ValueError, "Abstract"):
            notes_chats.set_note_marks(
                self.ws,
                note["id"],
                [{"text": "Medication errors dropped on wards.", "mark": "supported", "quotes": [q_abs["id"]]}],
            )
        # Body quote succeeds
        updated = notes_chats.set_note_marks(
            self.ws,
            note["id"],
            [{"text": "Medication errors dropped on wards.", "mark": "supported", "quotes": [{"source_id": src["id"], "quote": "In the randomized cohort of 240 nurses, medication errors fell by 32 percent (p = 0.004)."}]}],
        )
        self.assertEqual(len(updated["marks"]), 1)


if __name__ == "__main__":
    unittest.main()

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
        q = checking.check_queue(self.ws)
        self.assertEqual([(g["kind"], g["item_ids"]) for g in q["groups"]], [("review", [cell])])
        self.assertEqual(q["groups"][0]["source_count"], 1)

    def test_review_syntheses_recent_syntheses_ordering_and_recent_dedup(self) -> None:
        # Add a second two-page paper to test paper-grouped & page-sorted ordering plus recent deduplication
        tmp_dir = Path(self.ws.root)
        p2 = tmp_dir / "p2.pdf"
        doc = fitz.open()
        doc.new_page().insert_text((72, 72), "Page one claim about distributed practice.")
        doc.new_page().insert_text((72, 72), "Page two claim about testing effect.")
        doc.save(str(p2))
        doc.close()
        sid2 = ingest.ingest_pdf(self.ws, p2, title="Practice", slug="practice", actor="human")["id"]

        # Unlinked AI synthesis & model appear in recent_syntheses (not groups/to_check)
        sf_unlinked = knowledge.create_item(
            self.ws, kind="synthesized", statement="Unlinked synthesis.", supports=[self.main, self.side], **AGENT
        )
        mo_unlinked = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Unlinked model.", supports=[self.main], **AGENT
        )
        q0 = checking.check_queue(self.ws)
        self.assertEqual(q0["groups"], [])
        self.assertEqual(q0["to_check"], 0)
        syn_by_id = {s["id"]: s for s in q0["recent_syntheses"]}
        self.assertEqual(set(syn_by_id), {sf_unlinked["id"], mo_unlinked["id"]})
        self.assertEqual(syn_by_id[sf_unlinked["id"]]["support_count"], 2)
        self.assertEqual(syn_by_id[mo_unlinked["id"]]["support_count"], 1)
        self.assertEqual(
            set(syn_by_id[sf_unlinked["id"]].keys()),
            {"id", "kind", "model_type", "statement", "effective_check_state", "created_at", "review_id", "project_id", "support_count"},
        )

        # Create a review with findings on p2 (page 2 created before page 1) and a review-linked synthesis
        rev = reviews.create_review(self.ws, "rev-syn", title="Synth Review", columns=[{"key": "effect", "kind": "effect"}])
        reviews.set_inclusion(self.ws, rev["id"], self.sid, "include", reason="ok", actor="human")
        reviews.set_inclusion(self.ws, rev["id"], sid2, "include", reason="ok", actor="human")

        qp2_2 = knowledge.add_quote(self.ws, sid2, "Page two claim about testing effect.", page=2, **AGENT)
        qp2_1 = knowledge.add_quote(self.ws, sid2, "Page one claim about distributed practice.", page=1, **AGENT)
        f_p2_pg2 = knowledge.create_item(
            self.ws, kind="finding", statement="Testing effect.", source_id=sid2, quote_ids=[qp2_2["id"]],
            review_id=rev["id"], review_col="effect", **AGENT,
        )["id"]
        f_p2_pg1 = knowledge.create_item(
            self.ws, kind="finding", statement="Distributed practice.", source_id=sid2, quote_ids=[qp2_1["id"]],
            review_id=rev["id"], review_col="effect", **AGENT,
        )["id"]
        # Add aim and labelled passage on sid2 to verify recent deduplication when all its items are queued
        from litkit.services import sources as sources_svc
        sources_svc.add_paper_rq(self.ws, sid2, "Does practice help?", quote_id=qp2_1["id"], **AGENT)
        knowledge.add_quote(self.ws, sid2, "Page one claim about distributed practice.", page=1, label="limitation", note="short", **AGENT)

        f_p1 = self._finding(LINES[0], "P1 review cell.", review_id=rev["id"], review_col="effect")
        sf_rev = knowledge.create_item(
            self.ws, kind="synthesized", statement="Review synthesis.", review_id=rev["id"], supports=[f_p1, f_p2_pg1], **AGENT
        )["id"]

        q1 = checking.check_queue(self.ws)
        rev_group = next(g for g in q1["groups"] if g["kind"] == "review")
        self.assertEqual(rev_group["source_count"], 2)
        self.assertIn(sf_rev, rev_group["item_ids"])
        # Review-linked synthesis moved out of recent_syntheses into the review group
        self.assertNotIn(sf_rev, {s["id"] for s in q1["recent_syntheses"]})
        # Paper-grouped ordering: items for each paper are contiguous, p2 page 1 precedes p2 page 2, synthesis (source_id=None) last
        ids = rev_group["item_ids"]
        self.assertEqual(ids[-1], sf_rev)
        self.assertLess(ids.index(f_p2_pg1), ids.index(f_p2_pg2))
        self.assertEqual(abs(ids.index(f_p2_pg1) - ids.index(f_p2_pg2)), 1)

        # Recent deduplication:
        # - sid2 has all findings queued (0 remaining findings/claims) -> omitted from recent despite aim & passage
        # - self.sid still has unqueued findings (self.main, self.side) -> stays in recent with findings == 2 (not 3)
        recent_by_slug = {r["slug"]: r for r in q1["recent"]}
        self.assertNotIn("practice", recent_by_slug)
        self.assertIn("spacing", recent_by_slug)
        self.assertEqual(recent_by_slug["spacing"]["findings"], 2)

        # Changed group also includes source_count
        knowledge.check_item(self.ws, self.main, "accept", actor="human")
        knowledge.add_objection(self.ws, self.main, "verifier", "Needs CI", actor="agent")
        q2 = checking.check_queue(self.ws)
        changed_group = next(g for g in q2["groups"] if g["kind"] == "changed")
        self.assertEqual(changed_group["source_count"], 1)


if __name__ == "__main__":
    unittest.main()

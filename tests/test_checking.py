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

    def test_recent_readings_no_mid_or_post_check_bounceback_and_exclusions(self) -> None:
        from litkit.services import sources as sources_svc

        tmp_dir = Path(self.ws.root)
        p_bounce = tmp_dir / "bounce.pdf"
        doc = fitz.open()
        doc.new_page().insert_text(
            (72, 72),
            "Claim one about retention.\nClaim two about transfer.\nClaim three about transfer.\n"
            "Rejected claim text.\nRetracted claim text.\nCited claim text.\n",
        )
        doc.save(str(p_bounce))
        doc.close()
        sid_b = ingest.ingest_pdf(self.ws, p_bounce, title="Bounce Study", slug="bounce-study", actor="human")["id"]

        rev = reviews.create_review(self.ws, "rev-bounce", title="Bounce Review", columns=[{"key": "effect", "kind": "effect"}])
        reviews.set_inclusion(self.ws, rev["id"], sid_b, "include", reason="ok", actor="human")

        q1 = knowledge.add_quote(self.ws, sid_b, "Claim one about retention.", page=1, label="limitation", note="n1", **AGENT)
        q2 = knowledge.add_quote(self.ws, sid_b, "Claim two about transfer.", page=1, **AGENT)
        q3 = knowledge.add_quote(self.ws, sid_b, "Claim three about transfer.", page=1, **AGENT)
        c1 = knowledge.create_item(self.ws, kind="finding", statement="C1", source_id=sid_b, quote_ids=[q1["id"]], review_id=rev["id"], review_col="effect", **AGENT)["id"]
        c2 = knowledge.create_item(self.ws, kind="finding", statement="C2", source_id=sid_b, quote_ids=[q2["id"]], review_id=rev["id"], review_col="effect", **AGENT)["id"]
        c3 = knowledge.create_item(self.ws, kind="finding", statement="C3", source_id=sid_b, quote_ids=[q3["id"]], review_id=rev["id"], review_col="effect", **AGENT)["id"]
        # Add rejected finding, retracted finding, and agent question with source_id -> all must be excluded from _recent_readings
        q_rej = knowledge.add_quote(self.ws, sid_b, "Rejected claim text.", page=1, **AGENT)
        c_rej = knowledge.create_item(self.ws, kind="finding", statement="Rejected C", source_id=sid_b, quote_ids=[q_rej["id"]], **AGENT)["id"]
        knowledge.check_item(self.ws, c_rej, "reject", note="bad", actor="human")
        q_ret = knowledge.add_quote(self.ws, sid_b, "Retracted claim text.", page=1, **AGENT)
        c_ret = knowledge.create_item(self.ws, kind="finding", statement="Retracted C", source_id=sid_b, quote_ids=[q_ret["id"]], **AGENT)["id"]
        knowledge.retract_item(self.ws, c_ret, reason="superseded", actor="human")
        knowledge.create_item(self.ws, kind="question", statement="Open paper Q?", source_id=sid_b, **AGENT)
        # Add agent paper RQ + labelled passage
        prq = sources_svc.add_paper_rq(self.ws, sid_b, "Does transfer hold?", quote_id=q2["id"], **AGENT)

        # Mid-check: approve 1 of 3 queued claims -> paper must NOT bounce back into recent
        knowledge.check_item(self.ws, c1, "accept", actor="human")
        q_mid = checking.check_queue(self.ws)
        self.assertNotIn("bounce-study", {r["slug"] for r in q_mid["recent"]})

        # Approve remaining 2 claims; q1/q2 promoted to human via cascade; check_paper_rq promotes/rejects paper_rq
        knowledge.check_item(self.ws, c2, "accept", actor="human")
        knowledge.check_item(self.ws, c3, "accept", actor="human")
        # While agent paper_rq is still unchecked/agent-owned, it shows as an unchecked aim (0 findings/claims)
        q_aim_only = checking.check_queue(self.ws)
        rec_b = next(r for r in q_aim_only["recent"] if r["slug"] == "bounce-study")
        self.assertEqual(rec_b["findings"], 0)
        self.assertEqual(rec_b["claims"], 0)
        self.assertEqual(rec_b["aims"], 1)
        self.assertEqual(rec_b["passages"], 0)  # q1 was promoted to owner='human' by c1 accept!

        # Once the paper_rq is approved (or rejected), paper cleanly exits recent (zero post-check bounce-back)
        sources_svc.check_paper_rq(self.ws, sid_b, prq["id"], "accept", actor="human")
        q_done = checking.check_queue(self.ws)
        self.assertNotIn("bounce-study", {r["slug"] for r in q_done["recent"]})

        # Standalone paper with ONLY a 'cited' claim appears in recent with claims == 1, findings == 0
        p_cited = tmp_dir / "cited_only.pdf"
        doc2 = fitz.open()
        doc2.new_page().insert_text((72, 72), "Prior work by Jones reported 10 percent gain.")
        doc2.save(str(p_cited))
        doc2.close()
        sid_c = ingest.ingest_pdf(self.ws, p_cited, title="Cited Only", slug="cited-only", actor="human")["id"]
        qc = knowledge.add_quote(self.ws, sid_c, "Prior work by Jones reported 10 percent gain.", page=1, **AGENT)
        knowledge.create_item(self.ws, kind="cited", statement="Jones reported 10% gain.", source_id=sid_c, quote_ids=[qc["id"]], **AGENT)
        rec_c = next(r for r in checking.check_queue(self.ws)["recent"] if r["slug"] == "cited-only")
        self.assertEqual(rec_c["claims"], 1)
        self.assertEqual(rec_c["findings"], 0)

    def test_check_queue_review_roots_include_recent_cap_and_transcript_sorting(self) -> None:
        tmp_dir = Path(self.ws.root)
        p_excl = tmp_dir / "excl.pdf"
        doc = fitz.open()
        doc.new_page().insert_text((72, 72), "Excluded paper mechanism claim.")
        doc.save(str(p_excl))
        doc.close()
        sid_excl = ingest.ingest_pdf(self.ws, p_excl, title="Excluded Paper", slug="excl-paper", actor="human")["id"]

        rq = knowledge.create_item(self.ws, kind="question", statement="What explains retention?", actor="human")
        rev = reviews.create_review(self.ws, "rev-edge", title="Edge Review", questions=[rq["id"]], columns=[{"key": "effect", "kind": "effect"}])
        reviews.set_inclusion(self.ws, rev["id"], self.sid, "include", reason="in", actor="human")
        reviews.set_inclusion(self.ws, rev["id"], sid_excl, "exclude", reason="out", actor="human")

        # Derived model with source_id on an EXCLUDED paper must NOT be over-included in review group
        q_ex = knowledge.add_quote(self.ws, sid_excl, "Excluded paper mechanism claim.", page=1, **AGENT)
        mo_excl = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Excluded single-paper model.",
            source_id=sid_excl, quote_ids=[q_ex["id"]], review_id=rev["id"], **AGENT,
        )["id"]
        # Cross-paper model (source_id=None) with review_id IS included
        mo_cross = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Cross-paper review model.",
            review_id=rev["id"], supports=[self.main], **AGENT,
        )["id"]
        # Synthesized finding linked via `answers` to rev["questions"] (without review_id) IS included
        sf_ans = knowledge.create_item(
            self.ws, kind="synthesized", statement="Answers review RQ.",
            supports=[self.main, self.side], answers=[rq["id"]], **AGENT,
        )["id"]

        q_full = checking.check_queue(self.ws)
        rev_grp = next(g for g in q_full["groups"] if g["kind"] == "review" and g["ref"] == "rev-edge")
        self.assertNotIn(mo_excl, rev_grp["item_ids"])
        self.assertIn(mo_cross, rev_grp["item_ids"])
        self.assertIn(sf_ans, rev_grp["item_ids"])

        # include_recent=False skips recent & recent_syntheses while keeping groups and to_check identical
        q_fast = checking.check_queue(self.ws, include_recent=False)
        self.assertEqual(q_fast["to_check"], q_full["to_check"])
        self.assertEqual(q_fast["groups"], q_full["groups"])
        self.assertEqual(q_fast["recent"], [])
        self.assertEqual(q_fast["recent_syntheses"], [])
        self.assertEqual(q_fast["recent_syntheses_total"], 0)

        # Human, checked, rejected, retracted, and note-linked syntheses excluded from recent_syntheses; 20-item cap & created_at DESC ordering
        sf_human = knowledge.create_item(self.ws, kind="synthesized", statement="Human syn.", supports=[self.main, self.side], actor="human")["id"]
        sf_chk = knowledge.create_item(self.ws, kind="synthesized", statement="Checked syn.", supports=[self.main, self.side], **AGENT)["id"]
        knowledge.check_item(self.ws, sf_chk, "accept", actor="human")
        sf_rej = knowledge.create_item(self.ws, kind="synthesized", statement="Rejected syn.", supports=[self.main, self.side], **AGENT)["id"]
        knowledge.check_item(self.ws, sf_rej, "reject", note="nope", actor="human")
        sf_ret = knowledge.create_item(self.ws, kind="synthesized", statement="Retracted syn.", supports=[self.main, self.side], **AGENT)["id"]
        knowledge.retract_item(self.ws, sf_ret, reason="withdrawn", actor="human")
        sf_note = knowledge.create_item(self.ws, kind="synthesized", statement="Note-linked syn.", supports=[self.main, self.side], **AGENT)["id"]
        notes_chats.upsert_note(self.ws, "syn-note", title="Syn Note", body_md=f"Citing [[{sf_note}]]", actor="human")

        # Create 22 unlinked AI syntheses with deterministic ascending created_at timestamps
        extra_sfs: list[str] = []
        for idx in range(22):
            iid = knowledge.create_item(
                self.ws, kind="synthesized", statement=f"Bulk synthesis #{idx:02d}.", supports=[self.main, self.side], **AGENT
            )["id"]
            with self.ws.db.transaction(actor="human", record_revision=False) as tx:
                tx.update_row("items", {"id": iid}, {"created_at": f"2026-01-01T00:{idx:02d}:00Z"})
            extra_sfs.append(iid)

        q_cap = checking.check_queue(self.ws)
        syn_ids = [s["id"] for s in q_cap["recent_syntheses"]]
        for excluded_id in (sf_human, sf_chk, sf_rej, sf_ret, sf_note, mo_cross, sf_ans):
            self.assertNotIn(excluded_id, syn_ids)
        self.assertEqual(len(syn_ids), 20)
        self.assertGreaterEqual(q_cap["recent_syntheses_total"], 22)
        # Newest bulk synthesis (21) precedes older bulk synthesis (03) in created_at DESC order, and oldest (00) is capped out
        self.assertIn(extra_sfs[21], syn_ids)
        self.assertIn(extra_sfs[3], syn_ids)
        self.assertNotIn(extra_sfs[0], syn_ids)
        self.assertLess(syn_ids.index(extra_sfs[21]), syn_ids.index(extra_sfs[3]))

        # Transcript lines_json sorting + check_sample() sorted by _hit_sort_key
        tpath = tmp_dir / "interview.txt"
        tblocks = [f"P{(i % 2) + 1}: Turn {i} transcript text about spacing." for i in range(1, 25)]
        tpath.write_text("\n\n".join(tblocks) + "\n", encoding="utf-8")
        sid_t = ingest.ingest_transcript(self.ws, tpath, title="Interview", slug="interview", actor="human")["id"]
        qt_late = knowledge.add_quote(self.ws, sid_t, "Turn 20 transcript text about spacing.", locator_type="line", **AGENT)
        qt_early = knowledge.add_quote(self.ws, sid_t, "Turn 5 transcript text about spacing.", locator_type="line", **AGENT)
        ft_late = knowledge.create_item(self.ws, kind="finding", statement="Later line claim.", source_id=sid_t, quote_ids=[qt_late["id"]], **AGENT)["id"]
        ft_early = knowledge.create_item(self.ws, kind="finding", statement="Earlier line claim.", source_id=sid_t, quote_ids=[qt_early["id"]], **AGENT)["id"]
        notes_chats.upsert_note(self.ws, "t-note", title="T Note", body_md=f"See [[{ft_late}]] and [[{ft_early}]]", actor="human")
        q_tr = checking.check_queue(self.ws)
        t_grp = next(g for g in q_tr["groups"] if g["kind"] == "note" and g["ref"] == "t-note")
        self.assertEqual(t_grp["item_ids"], [ft_early, ft_late])

        # check_sample() returns IDs sorted by _hit_sort_key (transcript earlier line before later line, papers grouped contiguously)
        sample_all = checking.check_sample(self.ws, count=100)
        self.assertIn(ft_early, sample_all)
        self.assertIn(ft_late, sample_all)
        self.assertLess(sample_all.index(ft_early), sample_all.index(ft_late))
        self.assertEqual(abs(sample_all.index(ft_early) - sample_all.index(ft_late)), 1)


if __name__ == "__main__":
    unittest.main()

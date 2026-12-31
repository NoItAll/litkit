"""The check queue: claims are due when the user's own work rests on them, not because they were extracted."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from unittest import mock

from litkit.services import Workspace, checking, coding, collections, comparisons, ingest, knowledge, notes_chats, reviews, sources as sources_svc
from tests._pdf_helpers import make_pdf

LINES = ("Spacing improved retention by 25 percent.", "Older learners dropped out more often.")
AGENT = {"actor": "agent", "model": "m/1"}


class TestCheckQueue(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ws = Workspace(tmp.name)
        self.addCleanup(self.ws.close)
        path = make_pdf(Path(tmp.name) / "p.pdf", "\n".join(LINES))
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
        p2 = make_pdf(
            tmp_dir / "p2.pdf",
            [
                "Page one claim about distributed practice.",
                "Page two claim about testing effect.",
            ],
        )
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
            {
                "id", "kind", "model_type", "claim_type", "synthesized", "statement",
                "effective_check_state", "created_at", "review_id", "project_id",
                "support_count", "collection_ids",
            },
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
        p_bounce = make_pdf(
            tmp_dir / "bounce.pdf",
            "Claim one about retention.\nClaim two about transfer.\nClaim three about transfer.\n"
            "Rejected claim text.\nRetracted claim text.\nCited claim text.\n",
        )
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
        p_cited = make_pdf(tmp_dir / "cited_only.pdf", "Prior work by Jones reported 10 percent gain.")
        sid_c = ingest.ingest_pdf(self.ws, p_cited, title="Cited Only", slug="cited-only", actor="human")["id"]
        qc = knowledge.add_quote(self.ws, sid_c, "Prior work by Jones reported 10 percent gain.", page=1, **AGENT)
        knowledge.create_item(self.ws, kind="cited", statement="Jones reported 10% gain.", source_id=sid_c, quote_ids=[qc["id"]], **AGENT)
        rec_c = next(r for r in checking.check_queue(self.ws)["recent"] if r["slug"] == "cited-only")
        self.assertEqual(rec_c["claims"], 1)
        self.assertEqual(rec_c["findings"], 0)

    def test_check_queue_review_roots_include_recent_cap_and_transcript_sorting(self) -> None:
        tmp_dir = Path(self.ws.root)
        p_excl = make_pdf(tmp_dir / "excl.pdf", "Excluded paper mechanism claim.")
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

    def test_agent_owned_notes_are_not_treated_as_human_work(self) -> None:
        notes_chats.upsert_note(
            self.ws,
            "agent-memo",
            title="Agent Memo",
            body_md=f"Agent noted [[{self.main}]] and [[{self.side}]].",
            actor="agent",
            model="m/1",
        )
        q = checking.check_queue(self.ws)
        self.assertEqual(q["groups"], [])
        self.assertEqual(q["to_check"], 0)

        # Human-owned note still queues its referenced items
        notes_chats.upsert_note(
            self.ws,
            "human-memo",
            title="Human Memo",
            body_md=f"My draft cites [[{self.main}]].",
            actor="human",
        )
        q2 = checking.check_queue(self.ws)
        self.assertEqual([(g["kind"], g["ref"], g["item_ids"]) for g in q2["groups"]], [("note", "human-memo", [self.main])])

    def test_figure_embed_wikilinks_queue_claims_for_checking(self) -> None:
        agent_syn = knowledge.create_item(
            self.ws, kind="synthesized", statement="Agent synthesis for map.", supports=[self.main, self.side], **AGENT
        )
        notes_chats.upsert_note(
            self.ws,
            "map-note",
            title="Map Note",
            body_md=f"Overview figure:\n\n[[map:{agent_syn['id']}]]",
            actor="human",
        )
        notes_chats.upsert_note(
            self.ws,
            "variant-map-note",
            title="Variant Map Note",
            body_md=f"See [[MAP: {self.main}|Main]] and [[map:{self.side}#section]].",
            actor="human",
        )
        q = checking.check_queue(self.ws)
        by_ref = {g["ref"]: g["item_ids"] for g in q["groups"] if g["kind"] == "note"}
        self.assertIn("map-note", by_ref)
        self.assertCountEqual(by_ref["map-note"], [agent_syn["id"], self.main, self.side])
        self.assertIn("variant-map-note", by_ref)
        self.assertCountEqual(by_ref["variant-map-note"], [self.main, self.side])

    def test_review_check_queue_strict_isolation(self) -> None:
        tmp_dir = Path(self.ws.root)
        p_b = make_pdf(
            tmp_dir / "paper_b.pdf",
            "Paper B finding one for review B only.\nPaper B finding two for review B only.",
        )
        sid_b = ingest.ingest_pdf(self.ws, p_b, title="Paper B", slug="paper-b", actor="human")["id"]

        p_ex = make_pdf(tmp_dir / "paper_ex.pdf", "Excluded paper finding should never appear.")
        sid_ex = ingest.ingest_pdf(self.ws, p_ex, title="Paper Ex", slug="paper-ex", actor="human")["id"]

        rq_shared = knowledge.create_item(self.ws, kind="question", statement="Does spacing improve outcomes?", actor="human")
        rev_a = reviews.create_review(
            self.ws,
            "rev-alpha",
            title="Review Alpha",
            questions=[rq_shared["id"]],
            columns=[{"key": "effect", "kind": "effect"}],
        )
        rev_b = reviews.create_review(
            self.ws,
            "rev-beta",
            title="Review Beta",
            questions=[rq_shared["id"]],
            columns=[{"key": "effect", "kind": "effect"}],
        )
        reviews.set_inclusion(self.ws, rev_a["id"], self.sid, "include", reason="in A", actor="human")
        reviews.set_inclusion(self.ws, rev_a["id"], sid_ex, "exclude", reason="excluded from A", actor="human")
        reviews.set_inclusion(self.ws, rev_b["id"], sid_b, "include", reason="in B", actor="human")

        # 1. Valid active-column finding in rev_a on included paper
        f_a_ok = self._finding(LINES[0], "Alpha active finding.", review_id=rev_a["id"], review_col="effect")
        # Link f_a_ok -> self.side (unrelated general-reading finding on same paper) to ensure finding->finding traversal does NOT leak
        knowledge.link_items(self.ws, f_a_ok, "contests", self.side, actor="agent", model="m/1")

        # 2. Hidden/removed column finding in rev_a (review_col not in active rev_a.columns)
        f_a_hidden_col = self._finding(LINES[1], "Alpha hidden col finding.", review_id=rev_a["id"], review_col="removed_col")

        # 3. Findings in rev_b and on excluded paper
        q_b1 = knowledge.add_quote(self.ws, sid_b, "Paper B finding one for review B only.", page=1, **AGENT)
        q_b2 = knowledge.add_quote(self.ws, sid_b, "Paper B finding two for review B only.", page=1, **AGENT)
        f_b = knowledge.create_item(
            self.ws, kind="finding", statement="Beta finding 1.", source_id=sid_b, quote_ids=[q_b1["id"]],
            review_id=rev_b["id"], review_col="effect", **AGENT,
        )["id"]
        f_b2 = knowledge.create_item(
            self.ws, kind="finding", statement="Beta finding 2.", source_id=sid_b, quote_ids=[q_b2["id"]],
            review_id=rev_b["id"], review_col="effect", **AGENT,
        )["id"]
        q_ex = knowledge.add_quote(self.ws, sid_ex, "Excluded paper finding should never appear.", page=1, **AGENT)
        f_ex = knowledge.create_item(
            self.ws, kind="finding", statement="Excluded finding.", source_id=sid_ex, quote_ids=[q_ex["id"]],
            review_id=rev_a["id"], review_col="effect", **AGENT,
        )["id"]

        # 4. rev_a cross-paper synthesis pointing to f_a_ok, f_b (other review), and f_ex (excluded paper)
        sf_a = knowledge.create_item(
            self.ws, kind="synthesized", statement="Alpha synthesis.", review_id=rev_a["id"],
            supports=[f_a_ok, f_b, f_ex], answers=[rq_shared["id"]], **AGENT,
        )["id"]
        # 5. rev_b synthesis answering the SAME shared RQ must NEVER enter rev_a
        sf_b = knowledge.create_item(
            self.ws, kind="synthesized", statement="Beta synthesis.", review_id=rev_b["id"],
            supports=[f_b, f_b2], answers=[rq_shared["id"]], **AGENT,
        )["id"]
        # 6. Unowned synthesis answering shared RQ backed ONLY by rev_a included paper -> allowed in rev_a
        sf_shared_ok = knowledge.create_item(
            self.ws, kind="synthesized", statement="Shared OK synthesis.",
            supports=[self.main, f_a_ok], answers=[rq_shared["id"]], **AGENT,
        )["id"]
        # 7. Unowned synthesis answering shared RQ backed by paper_b (not in rev_a) -> must NOT bleed into rev_a
        sf_shared_leak = knowledge.create_item(
            self.ws, kind="synthesized", statement="Shared leaky synthesis.",
            supports=[f_b, f_b2], answers=[rq_shared["id"]], **AGENT,
        )["id"]

        # 8. Multi-hop unowned derived chain (sf_outer -> sf_inner -> f_b) and empty-support unowned synthesis must NOT bleed
        sf_inner_b = knowledge.create_item(
            self.ws, kind="synthesized", statement="Inner B synthesis 1.",
            supports=[f_b, f_b2], **AGENT,
        )["id"]
        sf_inner_b2 = knowledge.create_item(
            self.ws, kind="synthesized", statement="Inner B synthesis 2.",
            supports=[f_b, f_b2], **AGENT,
        )["id"]
        sf_outer_leak = knowledge.create_item(
            self.ws, kind="synthesized", statement="Outer multi-hop leaky synthesis.",
            supports=[sf_inner_b, sf_inner_b2], answers=[rq_shared["id"]], **AGENT,
        )["id"]
        # Unowned synthesis whose supports were retracted (0 active supports) must NOT vacuous-match rev_a
        f_retracted_1 = self._finding(LINES[0], "Retracted support 1.")
        f_retracted_2 = self._finding(LINES[1], "Retracted support 2.")
        sf_empty_leak = knowledge.create_item(
            self.ws, kind="synthesized", statement="Unsupported shared synthesis.",
            supports=[f_retracted_1, f_retracted_2], answers=[rq_shared["id"]], **AGENT,
        )["id"]
        knowledge.retract_item(self.ws, f_retracted_1, reason="withdrawn", actor="human")
        knowledge.retract_item(self.ws, f_retracted_2, reason="withdrawn", actor="human")

        q = checking.check_queue(self.ws)
        by_rev = {g["ref"]: set(g["item_ids"]) for g in q["groups"] if g["kind"] == "review"}
        self.assertEqual(by_rev["rev-alpha"], {f_a_ok, sf_a, sf_shared_ok, self.main})
        for forbidden in (
            f_a_hidden_col, self.side, f_b, f_b2, f_ex, sf_b, sf_shared_leak,
            sf_inner_b, sf_inner_b2, sf_outer_leak, sf_empty_leak,
        ):
            self.assertNotIn(forbidden, by_rev["rev-alpha"])
        self.assertEqual(by_rev["rev-beta"], {f_b, f_b2, sf_b, sf_shared_leak, sf_inner_b, sf_inner_b2, sf_outer_leak})
        for forbidden in (f_a_ok, sf_a, sf_shared_ok, self.main, f_ex, sf_empty_leak):
            self.assertNotIn(forbidden, by_rev["rev-beta"])

        # 9. Clearing all review columns hides all review findings rather than disabling column filtering
        reviews.update_review(self.ws, rev_a["id"], columns=[], actor="human")
        q_empty_cols = checking.check_queue(self.ws)
        by_rev_empty = {g["ref"]: set(g["item_ids"]) for g in q_empty_cols["groups"] if g["kind"] == "review"}
        self.assertNotIn(f_a_ok, by_rev_empty.get("rev-alpha", set()))
        self.assertNotIn(f_a_hidden_col, by_rev_empty.get("rev-alpha", set()))

    def test_unlinked_objected_claims_model_type_and_include_recent_false(self) -> None:
        # Human models with model_type propagate model_type onto their check groups
        mo_exp = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Spacing explanation.",
            supports=[self.main], actor="human",
        )
        mo_proc = knowledge.create_item(
            self.ws, kind="model", model_type="process", statement="Spacing process.",
            supports=[self.main], actor="human",
        )
        q_mod = checking.check_queue(self.ws)
        by_ref = {g["ref"]: g for g in q_mod["groups"]}
        self.assertEqual(by_ref[mo_exp["id"]]["model_type"], "explanation")
        self.assertEqual(by_ref[mo_exp["id"]]["claim_type"], "")
        self.assertEqual(by_ref[mo_proc["id"]]["model_type"], "process")

        # Unlinked objected AI claims (finding, cited, synthesized, model) surface in the unified 'objections' group,
        # while already-grouped objected claims stay in their own group (no duplication).
        q_cited = knowledge.add_quote(self.ws, self.sid, LINES[1], page=1, **AGENT)
        cited_id = knowledge.create_item(
            self.ws, kind="cited", statement="Prior study noted dropout.", source_id=self.sid,
            quote_ids=[q_cited["id"]], **AGENT,
        )["id"]
        ai_syn = knowledge.create_item(
            self.ws, kind="synthesized", statement="Unlinked AI synthesis.", supports=[self.main, self.side], **AGENT
        )["id"]
        knowledge.add_objection(self.ws, self.main, "verifier", "Already grouped", actor="agent")
        knowledge.add_objection(self.ws, self.side, "verifier", "Check dropout rate", actor="agent")
        knowledge.add_objection(self.ws, cited_id, "verifier", "Wrong citation year", actor="agent")
        knowledge.add_objection(self.ws, ai_syn, "verifier", "Overstates synthesis", actor="agent")

        q_obj = checking.check_queue(self.ws)
        # No 'changed' group yet -> 'objections' is at index 0
        self.assertEqual(q_obj["groups"][0]["kind"], "objections")
        self.assertCountEqual(q_obj["groups"][0]["item_ids"], [self.side, cited_id, ai_syn])
        self.assertEqual(q_obj["groups"][0]["objections"], 3)
        self.assertEqual(q_obj["groups"][0]["source_count"], 1)
        self.assertEqual(q_obj["groups"][0]["kind_counts"], {"cited": 1, "finding": 1, "synthesized": 1})
        # self.main stays in model groups only; ai_syn promoted out of recent_syntheses into objections
        self.assertNotIn(self.main, q_obj["groups"][0]["item_ids"])
        self.assertNotIn(ai_syn, {s["id"] for s in q_obj["recent_syntheses"]})
        # to_check counts all queued items (self.main + self.side + cited_id + ai_syn)
        self.assertEqual(q_obj["to_check"], 4)
        # All findings/claims on self.sid are now queued -> deduplicated out of recent
        self.assertNotIn("spacing", {r["slug"] for r in q_obj["recent"]})

        # Add an objection to human-owned mo_exp -> 'changed' appears at index 0, 'objections' shifts to index 1
        knowledge.add_objection(self.ws, mo_exp["id"], "verifier", "Needs mechanism", actor="agent")
        q_both = checking.check_queue(self.ws)
        self.assertEqual(q_both["groups"][0]["kind"], "changed")
        self.assertEqual(q_both["groups"][0]["item_ids"], [mo_exp["id"]])
        self.assertEqual(q_both["groups"][1]["kind"], "objections")
        self.assertCountEqual(q_both["groups"][1]["item_ids"], [self.side, cited_id, ai_syn])

        # include_recent=False keeps groups & to_check identical while returning empty recent/coding/comparison/collections
        q_fast = checking.check_queue(self.ws, include_recent=False)
        self.assertEqual(q_fast["groups"], q_both["groups"])
        self.assertEqual(q_fast["to_check"], q_both["to_check"])
        self.assertEqual(q_fast["recent"], [])
        self.assertEqual(q_fast["recent_total"], 0)
        self.assertEqual(q_fast["recent_syntheses"], [])
        self.assertEqual(q_fast["recent_syntheses_total"], 0)
        self.assertEqual(q_fast["coding_checks"], [])
        self.assertEqual(q_fast["comparison_checks"], [])
        self.assertEqual(q_fast["collections"], [])

    def test_coding_checks_and_list_codebooks_pending_counts(self) -> None:
        tmp_dir = Path(self.ws.root)
        p2 = make_pdf(tmp_dir / "code_p2.pdf", "Distributed retrieval boosts long-term recall.")
        sid2 = ingest.ingest_pdf(self.ws, p2, title="Recall", slug="recall", actor="human")["id"]

        # Human-only codebook -> never appears in coding_checks
        cb_human = coding.create_codebook(self.ws, "Human Only", slug="human-only", actor="human")
        n_h = coding.add_code_node(self.ws, cb_human["id"], "Theme H", actor="human")
        q_h = knowledge.add_quote(self.ws, self.sid, LINES[0], page=1, actor="human")
        coding.assign_code(self.ws, cb_human["id"], q_h["id"], n_h["id"], actor="human")

        # Codebook with pending AI code node only (0 assignments)
        cb_nodes = coding.create_codebook(self.ws, "Pending Codes", slug="pending-codes", actor="human")
        n_ai_only = coding.add_code_node(self.ws, cb_nodes["id"], "AI Theme", **AGENT)
        n_ai_rej = coding.add_code_node(self.ws, cb_nodes["id"], "Rejected AI Theme", **AGENT)
        coding.check_code_node(self.ws, n_ai_rej["id"], "reject", note="duplicate", actor="human")

        # Codebook with pending AI assignments across 2 sources + 1 human-approved code + 1 AI code
        cb_mix = coding.create_codebook(self.ws, "Mixed Coding", slug="mixed-coding", actor="human")
        n_root = coding.add_code_node(self.ws, cb_mix["id"], "Retention", actor="human")
        n_leaf_ai = coding.add_code_node(self.ws, cb_mix["id"], "Spacing Gain", parent_id=n_root["id"], **AGENT)
        q1 = knowledge.add_quote(self.ws, self.sid, LINES[0], page=1, **AGENT)
        q2 = knowledge.add_quote(self.ws, self.sid, LINES[1], page=1, **AGENT)
        q3 = knowledge.add_quote(self.ws, sid2, "Distributed retrieval boosts long-term recall.", page=1, **AGENT)
        coding.assign_code(self.ws, cb_mix["id"], q1["id"], n_leaf_ai["id"], **AGENT)
        coding.assign_code(self.ws, cb_mix["id"], q2["id"], n_leaf_ai["id"], **AGENT)
        coding.assign_code(self.ws, cb_mix["id"], q3["id"], n_leaf_ai["id"], **AGENT)
        # Reject q2's assignment -> excluded from pending counts
        coding.check_assignments(self.ws, [(n_leaf_ai["id"], q2["id"])], "reject", note="off-topic", actor="human")

        cbs = {c["slug"]: c for c in coding.list_codebooks(self.ws)}
        self.assertEqual(cbs["human-only"]["pending_ai_nodes"], 0)
        self.assertEqual(cbs["human-only"]["pending_source_count"], 0)
        self.assertEqual(cbs["pending-codes"]["pending_ai_nodes"], 1)
        self.assertEqual(cbs["pending-codes"]["pending_source_count"], 0)
        self.assertEqual(cbs["mixed-coding"]["pending_ai_nodes"], 1)
        self.assertEqual(cbs["mixed-coding"]["pending_ai_count"], 2)
        self.assertEqual(cbs["mixed-coding"]["pending_source_count"], 2)

        q = checking.check_queue(self.ws)
        by_slug = {c["slug"]: c for c in q["coding_checks"]}
        self.assertEqual(set(by_slug), {"pending-codes", "mixed-coding"})
        self.assertEqual(by_slug["pending-codes"], {
            "id": cb_nodes["id"],
            "slug": "pending-codes",
            "title": "Pending Codes",
            "pending_assignments": 0,
            "pending_codes": 1,
            "source_count": 0,
            "collection_ids": [],
        })
        self.assertEqual(by_slug["mixed-coding"], {
            "id": cb_mix["id"],
            "slug": "mixed-coding",
            "title": "Mixed Coding",
            "pending_assignments": 2,
            "pending_codes": 1,
            "source_count": 2,
            "collection_ids": [],
        })

        # Approving the AI code node removes pending-codes from coding_checks
        coding.check_code_node(self.ws, n_ai_only["id"], "accept", actor="human")
        self.assertEqual([c["slug"] for c in checking.check_queue(self.ws)["coding_checks"]], ["mixed-coding"])

    def test_comparison_checks_unchecked_expired_exclusions_and_sorting(self) -> None:
        rq_a = knowledge.create_item(self.ws, kind="question", statement="Question A?", actor="human")
        rq_b = knowledge.create_item(self.ws, kind="question", statement="Question B?", actor="human")
        rq_ret = knowledge.create_item(self.ws, kind="question", statement="Retracted Q?", actor="human")

        mo_1 = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Explanation One",
            source_id=self.sid, supports=[self.main], actor="human",
        )
        mo_2 = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Explanation Two",
            source_id=self.sid, supports=[self.side], actor="human",
        )
        mo_drift = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Drifting Model",
            source_id=self.sid, supports=[self.main], actor="human",
        )

        # RQ A: 1 unchecked AI cell, 1 checked cell that becomes expired, 1 rejected cell, 1 removed-col cell, 1 mismatched-type cell
        c_un = comparisons.agent_set(
            self.ws, rq_a["id"], mo_1["id"], capability="Scalability", value="yes",
            note="Supported", evidence=[{"id": self.main}], model="m/1",
        )
        c_exp = comparisons.agent_set(
            self.ws, rq_a["id"], mo_1["id"], capability="Coherence", value="yes",
            note="Coherent", evidence=[{"id": self.side}], model="m/1",
        )
        comparisons.check_cell(self.ws, c_exp["row_id"], c_exp["column_id"], "accept")
        # Withdraw backing finding self.side -> c_exp becomes expired
        knowledge.retract_item(self.ws, self.side, reason="outdated", actor="human")

        c_rej = comparisons.agent_set(
            self.ws, rq_a["id"], mo_2["id"], capability="Scalability", value="no",
            note="No support", evidence=[{"id": self.main}], model="m/1",
        )
        comparisons.check_cell(self.ws, c_rej["row_id"], c_rej["column_id"], "reject", note="wrong")

        c_rem_col = comparisons.agent_set(
            self.ws, rq_a["id"], mo_1["id"], capability="Removed Cap", value="yes",
            note="To be removed", evidence=[{"id": self.main}], model="m/1",
        )
        comparisons.remove(self.ws, c_rem_col["column_id"])

        c_drift = comparisons.agent_set(
            self.ws, rq_a["id"], mo_drift["id"], capability="Scalability", value="partly",
            note="Will change type", evidence=[{"id": self.main}], model="m/1",
        )
        # Change mo_drift from explanation -> process so _candidate_type != col.type
        knowledge.update_item(self.ws, mo_drift["id"], {"model_type": "process"}, actor="human")

        # RQ B: 1 unchecked AI cell with a newer updated_at than RQ A
        c_b = comparisons.agent_set(
            self.ws, rq_b["id"], mo_1["id"], capability="Generality", value="yes",
            note="General", evidence=[{"id": self.main}], model="m/1",
        )
        # Rejected/retracted RQ: unchecked cell must be excluded
        comparisons.agent_set(
            self.ws, rq_ret["id"], mo_1["id"], capability="Scope", value="yes",
            note="Retracted", evidence=[{"id": self.main}], model="m/1",
        )
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("items", {"id": rq_ret["id"]}, {"retracted": 1})

        # Pin updated_at deterministically so RQ B is newer than RQ A
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("compare_cells", {"row_id": c_un["row_id"], "column_id": c_un["column_id"]}, {"updated_at": "2026-01-01T10:00:00Z"})
            tx.update_row("compare_cells", {"row_id": c_exp["row_id"], "column_id": c_exp["column_id"]}, {"updated_at": "2026-01-01T11:00:00Z"})
            tx.update_row("compare_cells", {"row_id": c_b["row_id"], "column_id": c_b["column_id"]}, {"updated_at": "2026-01-02T10:00:00Z"})
            tx.update_row("compare_cells", {"row_id": c_drift["row_id"], "column_id": c_drift["column_id"]}, {"updated_at": "2026-01-03T10:00:00Z"})

        q = checking.check_queue(self.ws)
        self.assertEqual(q["comparison_checks"], [
            {"rq_id": rq_b["id"], "question": "Question B?", "unchecked": 1, "expired": 0, "total": 1, "collection_ids": []},
            {"rq_id": rq_a["id"], "question": "Question A?", "unchecked": 1, "expired": 1, "total": 2, "collection_ids": []},
        ])

        # Tie-break by rq_id ASC when updated_at matches
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("compare_cells", {"row_id": c_b["row_id"], "column_id": c_b["column_id"]}, {"updated_at": "2026-01-01T11:00:00Z"})
        tied = comparisons.pending_comparison_checks(self.ws)
        self.assertEqual([c["rq_id"] for c in tied], sorted([rq_a["id"], rq_b["id"]]))

        # Removing RQ B's row excludes RQ B completely
        comparisons.remove(self.ws, c_b["row_id"])
        self.assertEqual([c["rq_id"] for c in comparisons.pending_comparison_checks(self.ws)], [rq_a["id"]])

    def test_recent_readings_profiles_and_rq_coverage(self) -> None:
        tmp_dir = Path(self.ws.root)
        p_meta = make_pdf(tmp_dir / "meta_only.pdf", "Randomized controlled trial with N=120 university students.")
        sid_m = ingest.ingest_pdf(self.ws, p_meta, title="Meta Study", slug="meta-study", actor="human")["id"]
        q_m = knowledge.add_quote(self.ws, sid_m, "Randomized controlled trial with N=120 university students.", page=1, **AGENT)

        rq_live = knowledge.create_item(self.ws, kind="question", statement="Does spacing scale?", actor="human")
        rq_dead = knowledge.create_item(self.ws, kind="question", statement="Rejected question?", **AGENT)
        knowledge.check_item(self.ws, rq_dead["id"], "reject", note="not needed", actor="human")

        sources_svc.set_profile_field(self.ws, sid_m, "design", "RCT", quote_id=q_m["id"], **AGENT)
        sources_svc.set_profile_field(self.ws, sid_m, "population", "120 university students", quote_id=q_m["id"], **AGENT)
        sources_svc.check_profile_field(self.ws, sid_m, "population", "accept", actor="human")
        sources_svc.set_rq_coverage(self.ws, sid_m, rq_live["id"], "addressed", note="Directly tested", **AGENT)
        sources_svc.set_rq_coverage(self.ws, sid_m, rq_dead["id"], "not_addressed", note="Ignored", **AGENT)

        q1 = checking.check_queue(self.ws)
        rec = next(r for r in q1["recent"] if r["slug"] == "meta-study")
        self.assertEqual(rec["profiles"], 1)
        self.assertEqual(rec["rq_coverage"], 1)
        self.assertEqual(rec["findings"], 0)
        self.assertEqual(rec["claims"], 0)

        # Approving profile and rejecting rq_coverage removes meta-study from recent
        sources_svc.check_profile_field(self.ws, sid_m, "design", "accept", actor="human")
        sources_svc.check_rq_coverage(self.ws, sid_m, rq_live["id"], "reject", note="wrong", actor="human")
        q2 = checking.check_queue(self.ws)
        self.assertNotIn("meta-study", {r["slug"] for r in q2["recent"]})

        # Verify BE-H1 HAVING clause: when a source's findings are all queued, unchecked profile/rq_coverage
        # do NOT cause the source to bounce back into recent.
        f_m = knowledge.create_item(
            self.ws, kind="finding", statement="RCT finding.", source_id=sid_m, quote_ids=[q_m["id"]], **AGENT
        )["id"]
        knowledge.create_item(self.ws, kind="synthesized", statement="My synthesis.", supports=[f_m], actor="human")
        rq_live2 = knowledge.create_item(self.ws, kind="question", statement="Does spacing transfer?", actor="human")
        sources_svc.set_profile_field(self.ws, sid_m, "setting", "University lab", **AGENT)
        sources_svc.set_rq_coverage(self.ws, sid_m, rq_live2["id"], "addressed", note="Directly tested", **AGENT)
        q3 = checking.check_queue(self.ws)
        self.assertNotIn("meta-study", {r["slug"] for r in q3["recent"]})

    def test_filter_codebook_list_scope_scopes_pending_source_count(self) -> None:
        from litkit.api._agent_policy import filter_codebook_list_scope

        tmp_dir = Path(self.ws.root)
        p_out = make_pdf(tmp_dir / "out_of_scope.pdf", "Out of scope coded text.")
        sid_out = ingest.ingest_pdf(self.ws, p_out, title="Out Scope", slug="out-scope", actor="human")["id"]
        cb = coding.create_codebook(self.ws, "Scoped CB", slug="scoped-cb", actor="human")
        node = coding.add_code_node(self.ws, cb["id"], "Theme", actor="human")
        q_out = knowledge.add_quote(self.ws, sid_out, "Out of scope coded text.", page=1, **AGENT)
        coding.assign_code(self.ws, cb["id"], q_out["id"], node["id"], **AGENT)

        unscoped = coding.list_codebooks(self.ws)
        self.assertEqual(unscoped[0]["pending_source_count"], 1)

        # Empty allowed_set must zero pending_source_count
        empty_scoped = filter_codebook_list_scope(self.ws, unscoped, set())
        self.assertEqual(empty_scoped[0]["pending_source_count"], 0)
        self.assertEqual(empty_scoped[0]["pending_ai_count"], 0)

        # Scoped to self.sid (no assignments) must not leak sid_out's pending_source_count
        other_scoped = filter_codebook_list_scope(self.ws, unscoped, {self.sid})
        self.assertEqual(other_scoped[0]["pending_source_count"], 0)
        self.assertEqual(other_scoped[0]["source_count"], 0)

        # Scoped to sid_out retains pending_source_count == 1
        in_scoped = filter_codebook_list_scope(self.ws, unscoped, {sid_out})
        self.assertEqual(in_scoped[0]["pending_source_count"], 1)
        self.assertEqual(in_scoped[0]["pending_ai_count"], 1)

    def test_single_source_ai_models_objections_and_no_recent_double_count(self) -> None:
        tmp_dir = Path(self.ws.root)
        p_m1 = make_pdf(tmp_dir / "model_only.pdf", "Consolidation occurs during sleep spindles.")
        sid_m1 = ingest.ingest_pdf(self.ws, p_m1, title="Sleep Model", slug="sleep-model", actor="human")["id"]
        q_m1 = knowledge.add_quote(self.ws, sid_m1, "Consolidation occurs during sleep spindles.", page=1, **AGENT)
        mo_un = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Sleep spindle consolidation.",
            source_id=sid_m1, quote_ids=[q_m1["id"]], **AGENT,
        )["id"]

        p_m2 = make_pdf(tmp_dir / "model_obj.pdf", "Stage one leads to stage two retrieval.")
        sid_m2 = ingest.ingest_pdf(self.ws, p_m2, title="Stage Process", slug="stage-process", actor="human")["id"]
        q_m2 = knowledge.add_quote(self.ws, sid_m2, "Stage one leads to stage two retrieval.", page=1, **AGENT)
        mo_obj = knowledge.create_item(
            self.ws, kind="model", model_type="process", statement="Two-stage retrieval process.",
            source_id=sid_m2, quote_ids=[q_m2["id"]], **AGENT,
        )["id"]
        knowledge.add_objection(self.ws, mo_obj, "verifier", "Stage order unclear", actor="agent")

        q = checking.check_queue(self.ws)
        # Single-source objected AI model goes into 'objections', never 'recent' or 'recent_syntheses'
        obj_grp = next(g for g in q["groups"] if g["kind"] == "objections")
        self.assertEqual(obj_grp["item_ids"], [mo_obj])
        self.assertEqual(obj_grp["kind_counts"], {"model:process": 1})
        self.assertNotIn(mo_obj, {s["id"] for s in q["recent_syntheses"]})
        self.assertNotIn("stage-process", {r["slug"] for r in q["recent"]})

        # Single-source unchecked AI model appears in 'recent_syntheses' and never double-counts in 'recent'
        self.assertIn(mo_un, {s["id"] for s in q["recent_syntheses"]})
        self.assertNotIn("sleep-model", {r["slug"] for r in q["recent"]})

    def test_kind_counts_and_recent_item_ids(self) -> None:
        self.ws.update_settings({
            "custom_claim_types": [
                {"slug": "design-pattern", "label": "Design Pattern", "description": "Reusable design"},
            ]
        })
        tmp_dir = Path(self.ws.root)
        p_k = make_pdf(
            tmp_dir / "kinds.pdf",
            [
                "Page one finding and cited claim.",
                "Page two custom design pattern claim.",
            ],
        )
        sid_k = ingest.ingest_pdf(self.ws, p_k, title="Kinds Paper", slug="kinds-paper", actor="human")["id"]
        qk_p2 = knowledge.add_quote(self.ws, sid_k, "Page two custom design pattern claim.", page=2, **AGENT)
        qk_p1 = knowledge.add_quote(self.ws, sid_k, "Page one finding and cited claim.", page=1, **AGENT)
        # Create page-2 custom claim before page-1 finding/cited to verify _hit_sort_key ordering on recent.item_ids
        c_custom = knowledge.create_item(
            self.ws, kind="finding", claim_type="design-pattern", statement="Use spaced cues.",
            source_id=sid_k, quote_ids=[qk_p2["id"]], **AGENT,
        )["id"]
        c_find = knowledge.create_item(
            self.ws, kind="finding", statement="Page one empirical finding.",
            source_id=sid_k, quote_ids=[qk_p1["id"]], **AGENT,
        )["id"]
        c_cited = knowledge.create_item(
            self.ws, kind="cited", statement="Page one cited claim.",
            source_id=sid_k, quote_ids=[qk_p1["id"]], **AGENT,
        )["id"]

        q_rec = checking.check_queue(self.ws)
        rec_k = next(r for r in q_rec["recent"] if r["slug"] == "kinds-paper")
        self.assertEqual(rec_k["findings"], 2)
        self.assertEqual(rec_k["claims"], 1)
        self.assertEqual(rec_k["kind_counts"], {"cited": 1, "custom:design-pattern": 1, "finding": 1})
        self.assertEqual(len(rec_k["item_ids"]), 3)
        # Page 1 items precede page 2 custom claim
        self.assertEqual(rec_k["item_ids"][-1], c_custom)
        self.assertEqual(set(rec_k["item_ids"][:2]), {c_find, c_cited})

        # Group kind_counts across finding, cited, custom, model:explanation, model:process, synthesized
        mo_e = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Exp model.", supports=[c_find], **AGENT
        )["id"]
        mo_p = knowledge.create_item(
            self.ws, kind="model", model_type="process", statement="Proc model.", supports=[c_custom], **AGENT
        )["id"]
        sf = knowledge.create_item(
            self.ws, kind="synthesized", statement="Combined syn.", supports=[c_find, c_cited], **AGENT
        )["id"]
        notes_chats.upsert_note(
            self.ws,
            "kinds-note",
            title="Kinds Note",
            body_md=f"Refs [[{mo_e}]], [[{mo_p}]], [[{sf}]].",
            actor="human",
        )
        q_grp = checking.check_queue(self.ws)
        n_grp = next(g for g in q_grp["groups"] if g["kind"] == "note" and g["ref"] == "kinds-note")
        self.assertEqual(
            n_grp["kind_counts"],
            {
                "cited": 1,
                "custom:design-pattern": 1,
                "finding": 1,
                "model:explanation": 1,
                "model:process": 1,
                "synthesized": 1,
            },
        )

    def test_collection_ids_and_collections_lookup_across_all_sections(self) -> None:
        tmp_dir = Path(self.ws.root)
        p2 = make_pdf(tmp_dir / "col_p2.pdf", "Clinical cohort achieved higher adherence.")
        sid2 = ingest.ingest_pdf(self.ws, p2, title="Clinical Cohort", slug="clinical-cohort", actor="human")["id"]
        p3 = make_pdf(tmp_dir / "col_p3.pdf", "Coding passage from qualitative interview.")
        sid3 = ingest.ingest_pdf(self.ws, p3, title="Coding Source", slug="coding-source", actor="human")["id"]

        col_parent = collections.upsert_collection(self.ws, "Learning", actor="human")
        col_child = collections.upsert_collection(self.ws, "Spacing Effects", parent_id=col_parent["id"], actor="human")
        col_clin = collections.upsert_collection(self.ws, "Clinical", actor="human")
        col_qual = collections.upsert_collection(self.ws, "Qualitative", actor="human")
        col_unused = collections.upsert_collection(self.ws, "Unused Bucket", actor="human")

        collections.add_to_collection(self.ws, self.sid, col_child["id"], actor="human")
        collections.add_to_collection(self.ws, sid2, col_clin["id"], actor="human")
        collections.add_to_collection(self.ws, sid3, col_qual["id"], actor="human")

        q2 = knowledge.add_quote(self.ws, sid2, "Clinical cohort achieved higher adherence.", page=1, **AGENT)
        f2 = knowledge.create_item(
            self.ws, kind="finding", statement="Clinical adherence rose.", source_id=sid2, quote_ids=[q2["id"]], **AGENT
        )["id"]

        # 1. group (human synthesis resting on self.main -> col_child)
        h_syn = knowledge.create_item(
            self.ws, kind="synthesized", statement="Human syn.", supports=[self.main], actor="human"
        )["id"]
        # 2. recent_syntheses (unlinked AI synthesis resting on self.side + f2 -> col_child + col_clin)
        ai_syn = knowledge.create_item(
            self.ws, kind="synthesized", statement="Cross-collection syn.", supports=[self.side, f2], **AGENT
        )["id"]
        # 3. coding_checks (pending AI assignment on sid3 -> col_qual)
        cb = coding.create_codebook(self.ws, "Qual CB", slug="qual-cb", actor="human")
        node = coding.add_code_node(self.ws, cb["id"], "Adherence", actor="human")
        q3 = knowledge.add_quote(self.ws, sid3, "Coding passage from qualitative interview.", page=1, **AGENT)
        coding.assign_code(self.ws, cb["id"], q3["id"], node["id"], **AGENT)
        # 4. comparison_checks (candidate on self.sid with evidence on sid2 -> col_child + col_clin)
        rq = knowledge.create_item(self.ws, kind="question", statement="Which explanation works?", actor="human")
        mo = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Spacing mechanism.",
            source_id=self.sid, supports=[self.main], actor="human",
        )
        comparisons.agent_set(
            self.ws, rq["id"], mo["id"], capability="Transfer", value="yes",
            note="Clinical evidence", evidence=[{"id": f2}], model="m/1",
        )

        q = checking.check_queue(self.ws)
        grp = next(g for g in q["groups"] if g["ref"] == h_syn)
        self.assertEqual(grp["collection_ids"], [col_child["id"]])

        syn_entry = next(s for s in q["recent_syntheses"] if s["id"] == ai_syn)
        self.assertEqual(syn_entry["collection_ids"], sorted([col_child["id"], col_clin["id"]]))

        rec_clin = next(r for r in q["recent"] if r["slug"] == "clinical-cohort")
        self.assertEqual(rec_clin["collection_ids"], [col_clin["id"]])

        cb_entry = next(c for c in q["coding_checks"] if c["slug"] == "qual-cb")
        self.assertEqual(cb_entry["collection_ids"], [col_qual["id"]])

        cmp_entry = next(c for c in q["comparison_checks"] if c["rq_id"] == rq["id"])
        self.assertEqual(cmp_entry["collection_ids"], sorted([col_child["id"], col_clin["id"]]))

        # Method without source_id (introduced=False) with not_addressed (empty evidence) still maps via method_quotes
        from litkit.services import methods as methods_svc
        m_no_src = methods_svc.add_method(self.ws, sid3, q3["id"], "Interview Thematic Analysis", actor="human")
        rq_m = knowledge.create_item(self.ws, kind="question", statement="Which method fits?", actor="human")
        comparisons.agent_set(
            self.ws, rq_m["id"], m_no_src["id"], capability="Scale", value="not_addressed",
            note="Not stated", evidence=[], model="m/1",
        )
        q_m = checking.check_queue(self.ws)
        cmp_m = next(c for c in q_m["comparison_checks"] if c["rq_id"] == rq_m["id"])
        self.assertEqual(cmp_m["collection_ids"], [col_qual["id"]])

        # item_ids_by_kind matches kind_counts on both groups and recent
        grp_m = next(g for g in q_m["groups"] if g["ref"] == h_syn)
        self.assertEqual(grp_m["item_ids_by_kind"], {"finding": [self.main]})
        rec_clin_m = next(r for r in q_m["recent"] if r["slug"] == "clinical-cohort")
        self.assertEqual(rec_clin_m["item_ids_by_kind"], {"finding": [f2]})

        # Top-level collections lookup includes ONLY involved collections with full hierarchy paths, in list_collections order
        col_by_id = {c["id"]: c for c in q["collections"]}
        self.assertEqual(set(col_by_id), {col_child["id"], col_clin["id"], col_qual["id"]})
        self.assertNotIn(col_unused["id"], col_by_id)
        self.assertNotIn(col_parent["id"], col_by_id)
        self.assertEqual(col_by_id[col_child["id"]], {
            "id": col_child["id"],
            "name": "Spacing Effects",
            "path": "Learning / Spacing Effects",
        })
        expected_order = [
            c["id"] for c in collections.list_collections(self.ws) if c["id"] in col_by_id
        ]
        self.assertEqual([c["id"] for c in q["collections"]], expected_order)

    def test_recent_total_counts_sources_beyond_limit(self) -> None:
        tmp_dir = Path(self.ws.root)
        for idx in range(3):
            p = make_pdf(tmp_dir / f"extra_{idx}.pdf", f"Extra finding number {idx} for spacing.")
            sid = ingest.ingest_pdf(self.ws, p, title=f"Extra {idx}", slug=f"extra-{idx}", actor="human")["id"]
            qt = knowledge.add_quote(self.ws, sid, f"Extra finding number {idx} for spacing.", page=1, **AGENT)
            knowledge.create_item(
                self.ws, kind="finding", statement=f"Extra finding {idx}.", source_id=sid, quote_ids=[qt["id"]], **AGENT
            )
        self.assertEqual(checking._RECENT_LIMIT, 50)
        q_all = checking.check_queue(self.ws)
        self.assertEqual(len(q_all["recent"]), 4)
        self.assertEqual(q_all["recent_total"], 4)

        with mock.patch.object(checking, "_RECENT_LIMIT", 2):
            q_lim = checking.check_queue(self.ws)
        self.assertEqual(len(q_lim["recent"]), 2)
        self.assertEqual(q_lim["recent_total"], 4)

    def test_pending_comparison_checks_excludes_removed_method_quotes_and_tracks_derived_models(self) -> None:
        from litkit.services import methods as methods_svc

        tmp_dir = Path(self.ws.root)
        p1 = make_pdf(tmp_dir / "cmp_m1.pdf", "Method Alpha applied in cohort one.")
        p2 = make_pdf(tmp_dir / "cmp_m2.pdf", "Method Alpha applied in cohort two.")
        s1 = ingest.ingest_pdf(self.ws, p1, title="Cohort One", slug="cohort-one", actor="human")["id"]
        s2 = ingest.ingest_pdf(self.ws, p2, title="Cohort Two", slug="cohort-two", actor="human")["id"]
        c1 = collections.upsert_collection(self.ws, "Col One", actor="human")
        c2 = collections.upsert_collection(self.ws, "Col Two", actor="human")
        collections.add_to_collection(self.ws, s1, c1["id"], actor="human")
        collections.add_to_collection(self.ws, s2, c2["id"], actor="human")

        q1 = knowledge.add_quote(self.ws, s1, "Method Alpha applied in cohort one.", page=1, actor="human")
        q2 = knowledge.add_quote(self.ws, s2, "Method Alpha applied in cohort two.", page=1, actor="human")
        m = methods_svc.add_method(self.ws, s1, q1["id"], "Method Alpha", actor="human")
        methods_svc.add_method(self.ws, s2, q2["id"], method_id=m["id"], actor="human")
        methods_svc.remove_passage(self.ws, m["id"], q1["id"])

        rq = knowledge.create_item(self.ws, kind="question", statement="Which method scales?", actor="human")
        comparisons.agent_set(
            self.ws, rq["id"], m["id"], capability="Scale", value="not_addressed",
            note="Not stated", evidence=[], model="m/1",
        )
        # Cross-paper model candidate (source_id=None, grounded via supports) with not_addressed cell
        f1 = knowledge.create_item(
            self.ws, kind="finding", statement="Cohort one finding.", source_id=s1, quote_ids=[q1["id"]], actor="human"
        )["id"]
        mo = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Cross-paper model.",
            supports=[f1], actor="human",
        )["id"]
        rq_mod = knowledge.create_item(self.ws, kind="question", statement="Which model explains?", actor="human")
        comparisons.agent_set(
            self.ws, rq_mod["id"], mo, capability="Coherence", value="not_addressed",
            note="Not stated", evidence=[], model="m/1",
        )

        pending = comparisons.pending_comparison_checks(self.ws)
        by_rq = {e["rq_id"]: e for e in pending}
        # Removed method passage from Col One must NOT leak into method candidate's collection_ids
        self.assertEqual(by_rq[rq["id"]]["collection_ids"], [c2["id"]])
        # Derived cross-paper model candidate must inherit Col One via supports relation
        self.assertEqual(by_rq[rq_mod["id"]]["collection_ids"], [c1["id"]])

    def test_review_group_collections_and_excluded_review_objections_isolation(self) -> None:
        tmp_dir = Path(self.ws.root)
        p_in = make_pdf(tmp_dir / "rev_in.pdf", "Included paper finding.")
        p_ex = make_pdf(tmp_dir / "rev_ex.pdf", "Excluded paper finding.")
        s_in = ingest.ingest_pdf(self.ws, p_in, title="Included Paper", slug="rev-in", actor="human")["id"]
        s_ex = ingest.ingest_pdf(self.ws, p_ex, title="Excluded Paper", slug="rev-ex", actor="human")["id"]
        c_in = collections.upsert_collection(self.ws, "Included Col", actor="human")
        c_ex = collections.upsert_collection(self.ws, "Excluded Col", actor="human")
        collections.add_to_collection(self.ws, s_in, c_in["id"], actor="human")
        collections.add_to_collection(self.ws, s_ex, c_ex["id"], actor="human")

        rev = reviews.create_review(self.ws, "iso-rev", title="Isolation Review", columns=[{"key": "effect", "label": "Effect"}])
        reviews.set_inclusion(self.ws, rev["id"], s_in, "include", actor="human")
        reviews.set_inclusion(self.ws, rev["id"], s_ex, "include", actor="human")

        q_in = knowledge.add_quote(self.ws, s_in, "Included paper finding.", page=1, **AGENT)
        q_ex = knowledge.add_quote(self.ws, s_ex, "Excluded paper finding.", page=1, **AGENT)
        f_in = knowledge.create_item(
            self.ws, kind="finding", statement="In finding.", source_id=s_in, quote_ids=[q_in["id"]],
            review_id=rev["id"], review_col="effect", **AGENT,
        )["id"]
        f_ex = knowledge.create_item(
            self.ws, kind="finding", statement="Ex finding.", source_id=s_ex, quote_ids=[q_ex["id"]],
            review_id=rev["id"], review_col="effect", **AGENT,
        )["id"]
        knowledge.add_objection(self.ws, f_ex, "verifier", "Disputed excluded review finding", actor="agent")
        # Review-owned synthesis resting on both included and excluded findings
        knowledge.create_item(
            self.ws, kind="synthesized", statement="Review synthesis.", review_id=rev["id"],
            supports=[f_in, f_ex], **AGENT,
        )
        # Now exclude s_ex from the review
        reviews.set_inclusion(self.ws, rev["id"], s_ex, "exclude", actor="human")

        q = checking.check_queue(self.ws)
        rev_grp = next(g for g in q["groups"] if g["kind"] == "review" and g["ref"] == "iso-rev")
        self.assertEqual(rev_grp["collection_ids"], [c_in["id"]])
        obj_grps = [g for g in q["groups"] if g["kind"] == "objections"]
        self.assertEqual(obj_grps, [])

    def test_expired_code_assignments_folded_into_coding_checks_and_codebooks(self) -> None:
        from litkit.services import proposals as proposals_svc

        cb = coding.create_codebook(self.ws, "Expired CB", slug="expired-cb", actor="human")
        node = coding.add_code_node(self.ws, cb["id"], "Theme", actor="human")
        q_code = knowledge.add_quote(self.ws, self.sid, LINES[0], page=1, actor="human")
        ca = coding.assign_code(self.ws, cb["id"], q_code["id"], node["id"], actor="human")
        self.assertEqual(ca["owner"], "human")
        self.assertEqual(ca["check_state"], "checked")

        # Initially 0 pending assignments
        q0 = checking.check_queue(self.ws)
        self.assertEqual(q0["coding_checks"], [])

        # Accepting a block refinement expires the quote and its human code assignment
        blk = self.ws.db.conn.execute(
            "SELECT block_id FROM source_blocks WHERE source_id = ? LIMIT 1", (self.sid,)
        ).fetchone()["block_id"]
        prop = proposals_svc.create_proposal(
            self.ws, kind="refinement", target_type="source_block", target_id=f"{self.sid}:{blk}",
            after={"text": "Spaced retrieval improved delayed recall by 18 percent (refined)."},
            reason="OCR fix", actor="agent", model="m/1",
        )
        proposals_svc.accept_proposal(self.ws, prop["id"], actor="human")

        cbs = coding.list_codebooks(self.ws)
        cb_row = next(c for c in cbs if c["id"] == cb["id"])
        self.assertEqual(cb_row["pending_ai_count"], 1)
        self.assertEqual(cb_row["pending_source_count"], 1)

        detail = coding.get_codebook(self.ws, cb["id"])
        self.assertEqual(detail["stats"]["pending_ai_count"], 1)

        q1 = checking.check_queue(self.ws)
        self.assertEqual(len(q1["coding_checks"]), 1)
        self.assertEqual(q1["coding_checks"][0]["pending_assignments"], 1)
        self.assertEqual(q1["coding_checks"][0]["source_count"], 1)


if __name__ == "__main__":
    unittest.main()

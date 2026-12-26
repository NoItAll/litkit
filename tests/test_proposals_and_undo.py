"""Wave 1 audit regression tests for Proposals & Undo (M-1/B2-1, M-2/S2-2/U1-1, S2-1/U1-2/U1-3/U8-4)."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from litkit.db import UndoConflictError, undo_session
from litkit.services import Workspace, coding, comparisons, ingest, knowledge, proposals, reviews, search, sources, synthesis


class TestAuditWave1ProposalsAndUndo(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.ws = Workspace(self.tmp / "ws")
        self.addCleanup(self.ws.close)

    def _transcript(self, name: str, *lines: str) -> tuple[dict, list[dict]]:
        path = self.tmp / f"{name}.txt"
        path.write_text(f"{name}\n\n" + "\n".join(lines) + "\n", encoding="utf-8")
        src = ingest.ingest_transcript(self.ws, path, title=f"{name} Study", actor="human")
        qs = [knowledge.add_quote(self.ws, src["id"], line, actor="human") for line in lines]
        return src, qs

    def _insert_raw_proposal(
        self,
        *,
        pid: str,
        kind: str,
        target_type: str,
        target_id: str,
        after_json: str,
        before_json: str | None = None,
        reason: str = "raw",
    ) -> None:
        with self.ws.db.transaction(actor="agent", record_revision=False) as tx:
            tx.conn.execute(
                "INSERT INTO proposals(id, kind, target_type, target_id, before_json, after_json, reason, score, "
                "status, origin_actor, origin_model, created_at, resolved_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'open', 'agent', 'm/1', '2026-01-01T00:00:00Z', NULL)",
                (pid, kind, target_type, target_id, before_json, after_json, reason),
            )

    # --- M-1 / B2-1: Composite FK matching in Undo ---

    def test_undo_composite_fk_allows_unrelated_cells_same_row_and_same_column(self) -> None:
        src, (q1, q2) = self._transcript(
            "sleep",
            "Replay consolidates declarative memory overnight.",
            "Interference reduction stabilizes recent traces.",
        )
        rq = knowledge.create_item(self.ws, kind="question", statement="Why does sleep aid memory?", actor="human")
        m1 = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Replay model.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        m2 = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Interference model.", source_id=src["id"], quote_ids=[q2["id"]], actor="human"
        )
        # Human creates both rows and both capabilities upfront
        comparisons.add_candidate(self.ws, rq["id"], m1["id"])
        comparisons.add_candidate(self.ws, rq["id"], m2["id"])
        comparisons.add_capability(self.ws, rq["id"], "explanation", "Predicts recall")
        comp = comparisons.add_capability(self.ws, rq["id"], "explanation", "Explains forgetting")
        table = next(t for t in comp["tables"] if t["type"] == "explanation")
        row1, row2 = table["candidates"][0]["id"], table["candidates"][1]["id"]
        col_a, col_b = table["capabilities"][0]["id"], table["capabilities"][1]["id"]

        # Human fills (row1, col_a) [same row, different column] and (row2, col_b) [same column, different row]
        comparisons.set_cell(self.ws, row1, col_a, "yes", evidence=[{"id": q1["id"]}])
        comparisons.set_cell(self.ws, row2, col_b, "partly", evidence=[{"id": q2["id"]}])

        # Agent session fills (row1, col_b)
        comparisons.agent_set(
            self.ws,
            rq["id"],
            m1["id"],
            capability="Explains forgetting",
            value="no",
            evidence=[{"id": q1["id"]}],
            model="m/1",
            session_id="ses-cell-b",
        )

        # Undoing agent session must NOT be blocked by human evidence on (row1, col_a) or (row2, col_b)
        res = undo_session(self.ws.db, ["ses-cell-b"])
        self.assertGreaterEqual(res["reverted_deltas"], 1)

        after = next(t for t in comparisons.get_comparison(self.ws, rq["id"])["tables"] if t["type"] == "explanation")
        by_row = {c["id"]: c["cells"] for c in after["candidates"]}
        self.assertNotIn(col_b, by_row[row1])
        self.assertEqual(by_row[row1][col_a]["value"], "yes")
        self.assertEqual(by_row[row2][col_b]["value"], "partly")

    def test_undo_composite_fk_still_blocks_true_dependent_on_same_cell(self) -> None:
        src, (q1, q2) = self._transcript(
            "mem",
            "Naps boost recall by twenty percent.",
            "Deep sleep predicts retention.",
        )
        rq = knowledge.create_item(self.ws, kind="question", statement="How do naps help?", actor="human")
        m1 = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Consolidation.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        comparisons.add_candidate(self.ws, rq["id"], m1["id"])
        comp = comparisons.add_capability(self.ws, rq["id"], "explanation", "Predicts retention")
        table = next(t for t in comp["tables"] if t["type"] == "explanation")
        row1 = table["candidates"][0]["id"]
        col1 = table["capabilities"][0]["id"]

        # Agent session inserts cell (row1, col1)
        comparisons.agent_set(
            self.ws,
            rq["id"],
            m1["id"],
            capability="Predicts retention",
            value="yes",
            evidence=[{"id": q1["id"]}],
            model="m/1",
            session_id="ses-cell-true-dep",
        )
        # Human directly adds another compare_evidence row referencing the exact same (row1, col1) cell
        with self.ws.db.transaction(actor="human", tool="manual_ev", summary="add evidence") as tx:
            tx.insert_row(
                "compare_evidence",
                {
                    "id": "ce-human-dep",
                    "row_id": row1,
                    "column_id": col1,
                    "position": 9,
                    "quote_id": q2["id"],
                    "item_id": None,
                    "result": "",
                    "metric": "",
                    "dataset": "",
                    "setting": "",
                },
                {"id": "ce-human-dep"},
            )

        with self.assertRaisesRegex(UndoConflictError, "compare evidence"):
            undo_session(self.ws.db, ["ses-cell-true-dep"])
        # Cell and human evidence remain intact
        self.assertIsNotNone(
            self.ws.db.conn.execute("SELECT 1 FROM compare_cells WHERE row_id = ? AND column_id = ?", (row1, col1)).fetchone()
        )
        self.assertIsNotNone(
            self.ws.db.conn.execute("SELECT 1 FROM compare_evidence WHERE id = 'ce-human-dep'").fetchone()
        )

    # --- M-2 / S2-2 / U1-1: Grade proposal, superscript index, compare_cell validation, resilient list ---

    def test_grade_proposal_on_ungraded_item_lists_and_accepts(self) -> None:
        src, (q1,) = self._transcript("grade", "Spaced practice doubled retention.")
        fn = knowledge.create_item(
            self.ws, kind="finding", statement="Spaced practice doubled retention.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        sf = knowledge.create_item(
            self.ws, kind="synthesized", statement="Spacing improves retention across studies.", supports=[fn["id"]], actor="human"
        )
        prop = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="item",
            target_id=sf["id"],
            after={"grade": {"overall": "low", "notes": {"imprecision": "Single study so far"}}},
            reason="Initial GRADE",
            actor="agent",
            model="m/1",
        )
        listed = proposals.list_proposals(self.ws, status="open")
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]["id"], prop["id"])
        self.assertIsNone(listed[0]["before"]["grade"])
        self.assertFalse(listed[0].get("malformed"))

        proposals.accept_proposal(self.ws, prop["id"], actor="human")
        updated = knowledge.get_item(self.ws, sf["id"])
        self.assertEqual(updated["grade"]["overall"], "low")

    def test_cluster_superscript_index_does_not_crash(self) -> None:
        src, (q1,) = self._transcript("clust", "Working memory decays quickly.")
        knowledge.create_item(
            self.ws, kind="finding", statement="Working memory decays.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        cl = synthesis.build_cluster(self.ws, "themes", title="Themes")
        prop = proposals.create_proposal(
            self.ws,
            kind="cluster_label",
            target_type="cluster",
            target_id=f"{cl['id']}:²",
            after={"label": "Memory Decay"},
            actor="agent",
            model="m/1",
        )
        # Must not raise ValueError: invalid literal for int() with base 10: '²'
        self.assertEqual(proposals.count_open(self.ws), 0)
        self.assertEqual(proposals.list_proposals(self.ws, status="open"), [])
        proposals.dismiss_proposal(self.ws, prop["id"], actor="human")
        dismissed = proposals.list_proposals(self.ws, status="dismissed")
        self.assertEqual(len(dismissed), 1)
        self.assertEqual(dismissed[0]["id"], prop["id"])

    def test_compare_cell_validation_and_resilient_list_for_stored_bad_rows(self) -> None:
        src, (q1,) = self._transcript("comp", "Active recall beats re-reading.")
        rq = knowledge.create_item(self.ws, kind="question", statement="What improves recall?", actor="human")
        m1 = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Testing effect.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        ids = comparisons.agent_set(
            self.ws, rq["id"], m1["id"], capability="Improves recall", value="yes", evidence=[{"id": q1["id"]}], model="m/1"
        )
        cell_tid = f"{ids['row_id']}:{ids['column_id']}"

        # create_proposal rejects every malformed compare_cell payload
        for bad_after in (
            {"value": "yes", "evidence": [{"text": "no id"}]},
            {"value": "yes", "evidence": ["a string"]},
            {"value": "yes", "evidence": "abc"},
            {"value": "yes", "evidence": [{"id": ["x"]}]},
            {"value": "invalid_val", "evidence": [{"id": q1["id"]}]},
            {"value": "yes", "note": 123, "evidence": [{"id": q1["id"]}]},
        ):
            with self.subTest(bad_after=bad_after):
                with self.assertRaises(ValueError):
                    proposals.create_proposal(
                        self.ws, kind="edit", target_type="compare_cell", target_id=cell_tid, after=bad_after, actor="agent", model="m/1"
                    )
                # describe_cell itself is also hardened if invoked directly on malformed dicts
                desc = comparisons.describe_cell(self.ws, cell_tid, bad_after)
                self.assertIsNotNone(desc)

        # Also create one healthy proposal
        fn = knowledge.create_item(
            self.ws, kind="finding", statement="Active recall works.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        good = proposals.create_proposal(
            self.ws, kind="edit", target_type="item", target_id=fn["id"], after={"statement": "Active recall works reliably."}, actor="agent", model="m/1"
        )

        # Inject stored malformed rows directly into SQLite (legacy/corrupt DB state)
        self._insert_raw_proposal(
            pid="prop-bad-ev",
            kind="edit",
            target_type="compare_cell",
            target_id=cell_tid,
            after_json=json.dumps({"value": "yes", "evidence": [{"text": "no id"}]}),
        )
        self._insert_raw_proposal(
            pid="prop-bad-json",
            kind="edit",
            target_type="item",
            target_id=fn["id"],
            after_json="{not-valid-json",
        )

        # list_proposals survives both bad rows AND still returns the healthy proposal
        listed = proposals.list_proposals(self.ws, status="open")
        by_id = {p["id"]: p for p in listed}
        self.assertIn(good["id"], by_id)
        self.assertFalse(by_id[good["id"]].get("malformed"))
        for bad_id in ("prop-bad-ev", "prop-bad-json"):
            self.assertIn(bad_id, by_id)
            self.assertTrue(by_id[bad_id]["malformed"])
            self.assertTrue(by_id[bad_id]["malformed_reason"])
            with self.assertRaises(ValueError):
                proposals.accept_proposal(self.ws, bad_id, actor="human")
            # User can always dismiss the malformed row
            dismissed = proposals.dismiss_proposal(self.ws, bad_id, actor="human")
            self.assertEqual(dismissed["status"], "dismissed")

        self.assertEqual([p["id"] for p in proposals.list_proposals(self.ws, status="open")], [good["id"]])

    # --- S2-1 / U1-2 / U1-3 / U8-4: Allowlist, consistent branching, rich display ---

    def test_disallowed_kind_target_and_after_keys_rejected_on_create_and_accept(self) -> None:
        src, (q1, q2) = self._transcript(
            "sec",
            "Intervention A reduced stress.",
            "Intervention B increased adherence.",
        )
        fn1 = knowledge.create_item(
            self.ws, kind="finding", statement="A reduced stress.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        fn2 = knowledge.create_item(
            self.ws, kind="finding", statement="B increased adherence.", source_id=src["id"], quote_ids=[q2["id"]], actor="human"
        )
        knowledge.link_items(self.ws, fn1["id"], "supports", fn2["id"], actor="human")
        blk = self.ws.db.conn.execute("SELECT block_id FROM source_blocks WHERE source_id = ? LIMIT 1", (src["id"],)).fetchone()

        disallowed_cases = [
            # Disguised unlink via collections
            ("link", "collections", src["id"], {"add": ["Sleep"], "src_item_id": fn1["id"], "rel": "supports", "dst_item_id": fn2["id"], "action": "unlink"}),
            # Disguised block refinement via collections
            ("refinement", "collections", src["id"], {"add": ["Sleep"], "block_id": blk["block_id"], "new_text": "Rewritten"}),
            # Disguised drop carrying statement edit
            ("drop", "item", fn1["id"], {"statement": "Better wording"}),
            # Mismatched src_item_id vs target_id on link
            ("link", "item", fn1["id"], {"src_item_id": fn2["id"], "rel": "supports", "dst_item_id": fn1["id"]}),
            # Mixed block + metadata refinement
            ("refinement", "source", f"{src['id']}:{blk['block_id']}", {"new_text": "Edited", "title": "Renamed"}),
        ]
        for idx, (kind, ttype, tid, after) in enumerate(disallowed_cases):
            with self.subTest(case=idx, kind=kind, ttype=ttype):
                with self.assertRaises(ValueError):
                    proposals.create_proposal(self.ws, kind=kind, target_type=ttype, target_id=tid, after=after, actor="agent", model="m/1")
                # Even if already stored in DB, accept_proposal must refuse it
                pid = f"prop-legacy-{idx}"
                self._insert_raw_proposal(pid=pid, kind=kind, target_type=ttype, target_id=tid, after_json=json.dumps(after))
                with self.assertRaises(ValueError):
                    proposals.accept_proposal(self.ws, pid, actor="human")
                proposals.dismiss_proposal(self.ws, pid, actor="human")

        # Human's link and finding were never touched
        self.assertTrue(any(r["dst_item_id"] == fn2["id"] for r in knowledge.get_item(self.ws, fn1["id"])["relations"]))

    def test_enrichment_display_metadata_for_all_proposal_kinds(self) -> None:
        src, (q1, q2) = self._transcript(
            "rich",
            "Sleep loss impaired reaction time significantly.",
            "Caffeine partially mitigated reaction time decline.",
        )
        fn1 = knowledge.create_item(
            self.ws, kind="finding", statement="Sleep loss impaired reaction time.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        fn2 = knowledge.create_item(
            self.ws, kind="finding", statement="Caffeine mitigated decline.", source_id=src["id"], quote_ids=[q2["id"]], actor="human"
        )
        sf = knowledge.create_item(
            self.ws, kind="synthesized", statement="Stimulants offset acute sleep loss.", supports=[fn1["id"], fn2["id"]], actor="human"
        )
        sources.upsert_collection(self.ws, "Sleep", actor="human")
        sources.upsert_collection(self.ws, "Pharmacology", actor="human")
        sources.add_to_collection(self.ws, src["id"], "Sleep", actor="human")
        rev = reviews.create_review(self.ws, "sleep-rev", title="Sleep & Memory Review")
        cb = coding.create_codebook(self.ws, "Sleep Codes", slug="sleep-codes")
        c1 = coding.add_code_node(self.ws, cb["id"], "Sleep Disruption")
        c2 = coding.add_code_node(self.ws, cb["id"], "Stimulants")
        coding.assign_code(self.ws, cb["id"], q1["id"], c1["id"], actor="human")
        cl = synthesis.build_cluster(self.ws, "themes", title="Sleep Themes")
        gid = synthesis.get_cluster(self.ws, cl["id"])["groups"][0]["id"]

        # 1. Link & Unlink: runs link branch (NOT edit/item), returns subject/object text and verb, no statement in before
        p_link = proposals.create_proposal(
            self.ws, kind="link", target_type="item", target_id=fn1["id"], after={"rel": "contests", "dst_item_id": fn2["id"]}, actor="agent", model="m/1"
        )
        p_unlink = proposals.create_proposal(
            self.ws, kind="link", target_type="item", target_id=fn1["id"], after={"rel": "contests", "dst_item_id": fn2["id"], "action": "unlink"}, actor="agent", model="m/1"
        )
        # 2. Drop item: includes dependent counts (sf rests on fn1)
        p_drop = proposals.create_proposal(
            self.ws, kind="drop", target_type="item", target_id=fn1["id"], after={"action": "delete"}, reason="duplicate", actor="agent", model="m/1"
        )
        # 3. Collections with BOTH add and remove
        p_col = proposals.create_proposal(
            self.ws, kind="edit", target_type="collections", target_id=src["id"], after={"add": ["Pharmacology"], "remove": ["Sleep"]}, actor="agent", model="m/1"
        )
        # 4. Inclusion with review & paper titles
        p_inc = proposals.create_proposal(
            self.ws, kind="inclusion", target_type="review_inclusion", target_id=f"{rev['id']}:{src['id']}", after={"decision": "include", "reason": "Fits PICO"}, actor="agent", model="m/1"
        )
        # 5. Code assignment move with passage & code names
        p_ca = proposals.create_proposal(
            self.ws, kind="edit", target_type="code_assignment", target_id=f"{c1['id']}:{q1['id']}", after={"code_id": c2["id"]}, actor="agent", model="m/1"
        )
        # 6. Cluster label
        p_cl = proposals.create_proposal(
            self.ws, kind="cluster_label", target_type="cluster", target_id=f"{cl['id']}:{gid}", after={"label": "Circadian Effects"}, actor="agent", model="m/1"
        )
        # 7. Profile with passage text
        p_prof = proposals.create_proposal(
            self.ws, kind="edit", target_type="profile", target_id=f"{src['id']}:outcome", after={"value": "Reaction time", "quote_id": q1["id"]}, actor="agent", model="m/1"
        )
        # 8. Title-only metadata refinement does not populate unrelated fields in before
        p_meta = proposals.create_proposal(
            self.ws, kind="refinement", target_type="source", target_id=src["id"], after={"title": "Corrected Title"}, actor="agent", model="m/1"
        )

        by_id = {p["id"]: p for p in proposals.list_proposals(self.ws, status="open")}

        d_link = by_id[p_link["id"]]
        self.assertEqual(d_link["display"]["mode"], "link")
        self.assertEqual(d_link["display"]["action"], "link")
        self.assertEqual(d_link["display"]["verb"], "disagrees with")
        self.assertEqual(d_link["display"]["subject_text"], "Sleep loss impaired reaction time.")
        self.assertEqual(d_link["display"]["object_text"], "Caffeine mitigated decline.")
        self.assertNotIn("statement", d_link["before"])

        d_unlink = by_id[p_unlink["id"]]
        self.assertEqual(d_unlink["display"]["action"], "unlink")

        d_drop = by_id[p_drop["id"]]
        self.assertEqual(d_drop["display"]["mode"], "drop")
        self.assertEqual(d_drop["display"]["owner"], "human")
        self.assertEqual(d_drop["display"]["dependents"]["syntheses"], 1)
        self.assertGreaterEqual(d_drop["display"]["dependents"]["links"], 1)

        d_col = by_id[p_col["id"]]
        self.assertEqual([s["name"] for s in d_col["suggestions"]], ["Pharmacology"])
        self.assertEqual([r["name"] for r in d_col["removals"]], ["Sleep"])

        d_inc = by_id[p_inc["id"]]
        self.assertEqual(d_inc["display"]["mode"], "inclusion")
        self.assertEqual(d_inc["display"]["review_title"], "Sleep & Memory Review")
        self.assertEqual(d_inc["display"]["source_title"], "rich Study")

        d_ca = by_id[p_ca["id"]]
        self.assertEqual(d_ca["display"]["mode"], "code_assignment")
        self.assertEqual(d_ca["display"]["from_code_name"], "Sleep Disruption")
        self.assertEqual(d_ca["display"]["to_code_name"], "Stimulants")
        self.assertIn("reaction time", d_ca["display"]["quote_text"])

        d_cl = by_id[p_cl["id"]]
        self.assertEqual(d_cl["display"]["mode"], "cluster_label")
        self.assertEqual(d_cl["display"]["to_label"], "Circadian Effects")
        self.assertTrue(d_cl["display"]["is_group"])

        d_prof = by_id[p_prof["id"]]
        self.assertEqual(d_prof["display"]["mode"], "profile")
        self.assertIn("reaction time", d_prof["display"]["quote_text"])

        d_meta = by_id[p_meta["id"]]
        self.assertEqual(d_meta["display"]["mode"], "refinement_meta")
        self.assertEqual(list(d_meta["before"].keys()), ["title"])
        # Keep sf referenced so linter sees no unused variable
        self.assertTrue(sf["id"])

    def test_accept_source_metadata_refinement_reindexes_search(self) -> None:
        src, _ = self._transcript("meta", "Sleep consolidation stabilizes declarative memory.")
        prop = proposals.create_proposal(
            self.ws,
            kind="refinement",
            target_type="source",
            target_id=src["id"],
            after={"title": "Circadian Rhythms in Albatrosses", "venue": "Journal of Avian Chronobiology"},
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, prop["id"], actor="human")
        su_src = self.ws.db.conn.execute(
            "SELECT text, embed_text FROM search_units WHERE unit_id = ?",
            (f"source:{src['id']}",),
        ).fetchone()
        self.assertIsNotNone(su_src)
        self.assertIn("Circadian Rhythms in Albatrosses", su_src["embed_text"])
        self.assertIn("Journal of Avian Chronobiology", su_src["embed_text"])
        su_chunk = self.ws.db.conn.execute(
            "SELECT embed_text FROM search_units WHERE source_id = ? AND unit_type = 'chunk' LIMIT 1",
            (src["id"],),
        ).fetchone()
        self.assertIsNotNone(su_chunk)
        self.assertTrue(su_chunk["embed_text"].startswith("Circadian Rhythms in Albatrosses"))

        title_hits = search.search_workspace(self.ws, "Albatrosses", lexical=True)["hits"]
        venue_hits = search.search_workspace(self.ws, "Chronobiology", lexical=True)["hits"]
        self.assertTrue(any(h["source_id"] == src["id"] for h in title_hits))
        self.assertTrue(any(h["source_id"] == src["id"] for h in venue_hits))

    def test_accept_source_block_refinement_expires_compare_cells_and_rq_coverage(self) -> None:
        src, (q1,) = self._transcript("blkexp", "Sleep spindles correlate strongly with overnight retention.")
        rq = knowledge.create_item(self.ws, kind="question", statement="Do sleep spindles predict retention?", actor="human")
        m1 = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Spindle model.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        comparisons.add_candidate(self.ws, rq["id"], m1["id"])
        comp = comparisons.add_capability(self.ws, rq["id"], "explanation", "Backed by spindles")
        table = next(t for t in comp["tables"] if t["type"] == "explanation")
        row_id, col_id = table["candidates"][0]["id"], table["capabilities"][0]["id"]
        comparisons.set_cell(self.ws, row_id, col_id, "yes", evidence=[{"id": q1["id"]}])
        sources.set_rq_coverage(self.ws, src["id"], rq["id"], "addressed", quote_ids=[q1["id"]], actor="human")

        blk = self.ws.db.conn.execute(
            "SELECT block_id FROM source_blocks WHERE source_id = ? AND text LIKE ?",
            (src["id"], "%spindles%"),
        ).fetchone()
        self.assertIsNotNone(blk)
        prop = proposals.create_proposal(
            self.ws,
            kind="refinement",
            target_type="source_block",
            target_id=f"{src['id']}:{blk['block_id']}",
            after={"new_text": "No measurable relationship was observed in this cohort."},
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, prop["id"], actor="human")

        cell_row = self.ws.db.conn.execute(
            "SELECT check_state FROM compare_cells WHERE row_id = ? AND column_id = ?",
            (row_id, col_id),
        ).fetchone()
        cov_row = self.ws.db.conn.execute(
            "SELECT check_state FROM source_rq_coverage WHERE source_id = ? AND rq_id = ?",
            (src["id"], rq["id"]),
        ).fetchone()
        self.assertEqual(cell_row["check_state"], "expired")
        self.assertEqual(cov_row["check_state"], "expired")

    def test_card_merge_profile_quote_transcript_refinement_inclusion_reason_cluster_and_drop_item(self) -> None:
        src, (q1,) = self._transcript("wf", "Spaced retrieval boosted memory in all cohorts.")

        # WS-4: accept ("edit", "card") merges into existing card_json
        sources.set_card(self.ws, src["id"], {"summary": "Original summary", "main_result": "30% gain"}, actor="human")
        p_card = proposals.create_proposal(
            self.ws, kind="edit", target_type="card", target_id=src["id"],
            after={"main_result": "35% gain"}, actor="agent", model="m/1",
        )
        proposals.accept_proposal(self.ws, p_card["id"], actor="human")
        card = sources.get_source(self.ws, src["id"])["card"]
        self.assertEqual(card["summary"], "Original summary")
        self.assertEqual(card["main_result"], "35% gain")

        # WS-5: accept ("edit", "profile") preserves existing quote_id when omitted, clears when explicit None
        sources.set_profile_field(self.ws, src["id"], "design", "RCT", quote_id=q1["id"], actor="human")
        p_prof = proposals.create_proposal(
            self.ws, kind="edit", target_type="profile", target_id=f"{src['id']}:design",
            after={"value": "Cluster RCT"}, actor="agent", model="m/1",
        )
        proposals.accept_proposal(self.ws, p_prof["id"], actor="human")
        pf_row = self.ws.db.conn.execute(
            "SELECT value, quote_id FROM source_profile_fields WHERE source_id = ? AND field = 'design'",
            (src["id"],),
        ).fetchone()
        self.assertEqual((pf_row["value"], pf_row["quote_id"]), ("Cluster RCT", q1["id"]))
        p_prof_clear = proposals.create_proposal(
            self.ws, kind="edit", target_type="profile", target_id=f"{src['id']}:design",
            after={"value": "Quasi-RCT", "quote_id": None}, actor="agent", model="m/1",
        )
        proposals.accept_proposal(self.ws, p_prof_clear["id"], actor="human")
        pf_cleared = self.ws.db.conn.execute(
            "SELECT quote_id FROM source_profile_fields WHERE source_id = ? AND field = 'design'",
            (src["id"],),
        ).fetchone()
        self.assertIsNone(pf_cleared["quote_id"])

        # WS-6: transcript block refinement indexes as unit_kind='line' with line_start, and skips heading blocks
        tr_path = self.tmp / "tr_ref.txt"
        tr_path.write_text("# Session Heading\n\nP1: Cafe\u0301 breaks improved alertness.\n", encoding="utf-8")
        tr = ingest.ingest_transcript(self.ws, tr_path, title="Alertness Interview", actor="human")
        hd_blk = self.ws.db.conn.execute(
            "SELECT block_id FROM source_blocks WHERE source_id = ? AND kind = 'heading'", (tr["id"],)
        ).fetchone()
        ln_blk = self.ws.db.conn.execute(
            "SELECT block_id, line_start FROM source_blocks WHERE source_id = ? AND kind != 'heading'", (tr["id"],)
        ).fetchone()
        self.assertIsNotNone(hd_blk)
        self.assertIsNotNone(ln_blk)
        p_hd = proposals.create_proposal(
            self.ws, kind="refinement", target_type="source_block", target_id=f"{tr['id']}:{hd_blk['block_id']}",
            after={"new_text": "Renamed Session Heading"}, actor="agent", model="m/1",
        )
        proposals.accept_proposal(self.ws, p_hd["id"], actor="human")
        self.assertIsNone(
            self.ws.db.conn.execute(
                "SELECT 1 FROM search_units WHERE unit_id = ?", (f"chunk:{tr['id']}:{hd_blk['block_id']}",)
            ).fetchone()
        )
        p_ln = proposals.create_proposal(
            self.ws, kind="refinement", target_type="source_block", target_id=f"{tr['id']}:{ln_blk['block_id']}",
            after={"new_text": "P1: Cafe\u0301 naps improved recall."}, actor="agent", model="m/1",
        )
        proposals.accept_proposal(self.ws, p_ln["id"], actor="human")
        su_ln = self.ws.db.conn.execute(
            "SELECT unit_kind, page, text, embed_text FROM search_units WHERE unit_id = ?",
            (f"chunk:{tr['id']}:{ln_blk['block_id']}",),
        ).fetchone()
        self.assertIsNotNone(su_ln)
        self.assertEqual(su_ln["unit_kind"], "line")
        self.assertEqual(su_ln["page"], ln_blk["line_start"])
        self.assertIn("Café naps improved recall.", su_ln["text"])
        self.assertEqual(su_ln["embed_text"], f"Alertness Interview\n{su_ln['text']}")

        # WS-10: inclusion proposal falls back to proposal.reason on both insert and update
        rev = reviews.create_review(self.ws, "inc-rev", title="Inclusion Review", actor="human")
        p_inc1 = proposals.create_proposal(
            self.ws, kind="inclusion", target_type="review_inclusion", target_id=f"{rev['id']}:{src['id']}",
            after={"decision": "include"}, reason="Meets PICO criteria", actor="agent", model="m/1",
        )
        proposals.accept_proposal(self.ws, p_inc1["id"], actor="human")
        r_inc1 = self.ws.db.conn.execute(
            "SELECT decision, reason FROM review_inclusions WHERE review_id = ? AND source_id = ?",
            (rev["id"], src["id"]),
        ).fetchone()
        self.assertEqual((r_inc1["decision"], r_inc1["reason"]), ("include", "Meets PICO criteria"))
        p_inc2 = proposals.create_proposal(
            self.ws, kind="inclusion", target_type="review_inclusion", target_id=f"{rev['id']}:{src['id']}",
            after={"decision": "exclude"}, reason="Wrong population", actor="agent", model="m/1",
        )
        proposals.accept_proposal(self.ws, p_inc2["id"], actor="human")
        r_inc2 = self.ws.db.conn.execute(
            "SELECT decision, reason FROM review_inclusions WHERE review_id = ? AND source_id = ?",
            (rev["id"], src["id"]),
        ).fetchone()
        self.assertEqual((r_inc2["decision"], r_inc2["reason"]), ("exclude", "Wrong population"))

        # WS-11: _target_exists checks group_id in after_json for cluster_label, and _validate_proposal rejects bad meta types
        fn = knowledge.create_item(
            self.ws, kind="finding", statement="Memory boosted.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        cl = synthesis.build_cluster(self.ws, "cl-grp", title="Groups")
        groups = json.loads(self.ws.db.conn.execute("SELECT groups_json FROM clusters WHERE id = ?", (cl["id"],)).fetchone()["groups_json"])
        gid = groups[0]["id"]
        p_cl = proposals.create_proposal(
            self.ws, kind="cluster_label", target_type="cluster", target_id=cl["id"],
            after={"label": "Memory Group", "group_id": gid}, actor="agent", model="m/1",
        )
        self.assertTrue(any(p["id"] == p_cl["id"] for p in proposals.list_proposals(self.ws, status="open")))
        with self.ws.db.transaction(actor="human") as tx:
            tx.update_row("clusters", {"id": cl["id"]}, {"groups_json": "[]"})
        self.assertFalse(any(p["id"] == p_cl["id"] for p in proposals.list_proposals(self.ws, status="open")))

        for bad_after in (
            {"authors": "Not A List"},
            {"authors": [123]},
            {"year": True},
            {"year": "2024"},
            {"venue": 42},
            {"doi": ["10.1/x"]},
        ):
            with self.assertRaises(ValueError):
                proposals.create_proposal(
                    self.ws, kind="refinement", target_type="source", target_id=src["id"],
                    after=bad_after, actor="agent", model="m/1",
                )

        # CS-8 wiring: accepting ("drop", "item") marks the accepted proposal accepted rather than deleting it
        p_drop = proposals.create_proposal(
            self.ws, kind="drop", target_type="item", target_id=fn["id"],
            after={"action": "delete"}, reason="duplicate", actor="agent", model="m/1",
        )
        accepted = proposals.accept_proposal(self.ws, p_drop["id"], actor="human")
        self.assertEqual(accepted["status"], "accepted")
        self.assertIsNone(self.ws.db.conn.execute("SELECT 1 FROM items WHERE id = ?", (fn["id"],)).fetchone())
        prow = self.ws.db.conn.execute("SELECT status FROM proposals WHERE id = ?", (p_drop["id"],)).fetchone()
        self.assertIsNotNone(prow)
        self.assertEqual(prow["status"], "accepted")


if __name__ == "__main__":
    unittest.main()

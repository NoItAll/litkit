"""Wave 1 audit regression tests for Proposals & Undo (M-1/B2-1, M-2/S2-2/U1-1, S2-1/U1-2/U1-3/U8-4)."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from litkit.db import ManuscriptError, UndoConflictError, undo_session
from litkit.services import Workspace, coding, comparisons, ingest, knowledge, proposals, reviews, search, sources, synthesis


class TestProposalsAndUndo(unittest.TestCase):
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

    # --- PROP-1: Partial edit/card proposal acceptance merges with existing card ---

    def test_partial_card_edit_preserves_untouched_fields(self) -> None:
        src, _ = self._transcript("cardsrc", "Sleep boosts consolidation of procedural skills.")
        sources.set_card(
            self.ws,
            src["id"],
            {
                "summary": "Original summary",
                "main_result": "20% improvement",
                "read_mode": "full",
                "touches_collections": ["Sleep"],
                "touches_questions": ["rq-1"],
            },
            actor="human",
        )
        prop = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="card",
            target_id=src["id"],
            after={"summary": "Updated summary"},
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, prop["id"], actor="human")
        updated = sources.get_source(self.ws, src["id"])
        self.assertEqual(updated["card"]["summary"], "Updated summary")
        self.assertEqual(updated["card"]["main_result"], "20% improvement")
        self.assertEqual(updated["card"]["read_mode"], "full")
        self.assertEqual(updated["card"]["touches_collections"], ["Sleep"])
        self.assertEqual(updated["card"]["touches_questions"], ["rq-1"])

    # --- PROP-2: Manuscript isolation in create_proposal, _proposal_targets_manuscript, upsert_collection_proposal ---

    def test_manuscript_evaluation_and_slug_isolation(self) -> None:
        src, _ = self._transcript("normal", "Regular study finding.")
        dossier = ingest.create_manuscript_dossier(self.ws, "Draft Paper", actor="human")
        ms = dossier["source"]
        ev_id, ev_slug = dossier["evaluation_id"], dossier["evaluation_slug"]

        # Agent cannot propose review_inclusion / inclusion targeting a manuscript evaluation (by id or slug)
        for ttype in ("review_inclusion", "inclusion"):
            for ref in (ev_id, ev_slug):
                with self.subTest(ttype=ttype, ref=ref):
                    with self.assertRaises(ManuscriptError):
                        proposals.create_proposal(
                            self.ws,
                            kind="inclusion",
                            target_type=ttype,
                            target_id=f"{ref}:{src['id']}",
                            after={"decision": "include"},
                            actor="agent",
                            model="m/1",
                        )

        # list_proposals(include_manuscripts=False) hides proposals targeting an evaluation review
        human_ev_prop = proposals.create_proposal(
            self.ws,
            kind="inclusion",
            target_type="review_inclusion",
            target_id=f"{ev_slug}:{src['id']}",
            after={"decision": "include"},
            actor="human",
        )
        visible_no_ms = [p["id"] for p in proposals.list_proposals(self.ws, status="open", include_manuscripts=False)]
        self.assertNotIn(human_ev_prop["id"], visible_no_ms)

        # upsert_collection_proposal resolves slug -> canonical id and blocks manuscripts by slug
        with self.assertRaises(ManuscriptError):
            proposals.upsert_collection_proposal(self.ws, ms["slug"], add=["Sleep"], actor="agent", model="m/1")

        # For a normal source referenced by slug, upsert_collection_proposal stores canonical id as target_id
        sources.upsert_collection(self.ws, "Sleep", actor="human")
        p_col = proposals.upsert_collection_proposal(self.ws, src["slug"], add=["Sleep"], actor="agent", model="m/1")
        self.assertEqual(p_col["target_id"], src["id"])

    # --- PROP-3: Payload type validation & about_source_id manuscript check ---

    def test_item_and_code_node_payload_type_and_manuscript_validation(self) -> None:
        src, (q1,) = self._transcript("typesrc", "Controlled trial reduced errors.")
        fn = knowledge.create_item(
            self.ws, kind="finding", statement="Trial reduced errors.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        dossier = ingest.create_manuscript_dossier(self.ws, "Secret Manuscript", actor="human")
        ms = dossier["source"]
        cb = coding.create_codebook(self.ws, "Types CB", actor="human")
        node = coding.add_code_node(self.ws, cb["id"], "Initial Code", actor="human")

        # Bad edit/item payloads rejected by create_proposal & accept_proposal
        bad_item_afters = [
            {"statement": 123},
            {"statement": "   "},
            {"design": ["rct"]},
            {"sample_n": 240},
            {"stance": "invalid_stance"},
            {"stance": 1},
            {"model_type": "invalid_model"},
            {"model_type": None},
            {"grade": "high"},
            {"about_source_id": 42},
            {"about_work_id": ["w-1"]},
            {"free_text": {"nested": True}},
        ]
        for idx, bad_after in enumerate(bad_item_afters):
            with self.subTest(item_bad=bad_after):
                with self.assertRaises(ValueError):
                    proposals.create_proposal(
                        self.ws, kind="edit", target_type="item", target_id=fn["id"], after=bad_after, actor="agent", model="m/1"
                    )
                pid = f"prop-bad-item-{idx}"
                self._insert_raw_proposal(
                    pid=pid, kind="edit", target_type="item", target_id=fn["id"], after_json=json.dumps(bad_after)
                )
                with self.assertRaises(ValueError):
                    proposals.accept_proposal(self.ws, pid, actor="human")
                proposals.dismiss_proposal(self.ws, pid, actor="human")

        # edit/item about_source_id targeting a manuscript (by id or slug) raises ManuscriptError
        for ms_ref in (ms["id"], ms["slug"]):
            with self.subTest(ms_ref=ms_ref):
                with self.assertRaises(ManuscriptError):
                    proposals.create_proposal(
                        self.ws,
                        kind="edit",
                        target_type="item",
                        target_id=fn["id"],
                        after={"about_source_id": ms_ref},
                        actor="agent",
                        model="m/1",
                    )

        # Bad edit/code_node payloads rejected instead of coerced via str(...)
        bad_node_afters = [
            {"name": {"bad": 1}},
            {"label": ["list"]},
            {"definition": 123},
            {"color": ["blue"]},
            {"parent_id": {"id": "cn-1"}},
            {"name": "   "},
        ]
        for idx, bad_after in enumerate(bad_node_afters):
            with self.subTest(node_bad=bad_after):
                with self.assertRaises(ValueError):
                    proposals.create_proposal(
                        self.ws, kind="edit", target_type="code_node", target_id=node["id"], after=bad_after, actor="agent", model="m/1"
                    )
                pid = f"prop-bad-node-{idx}"
                self._insert_raw_proposal(
                    pid=pid, kind="edit", target_type="code_node", target_id=node["id"], after_json=json.dumps(bad_after)
                )
                with self.assertRaises(ValueError):
                    proposals.accept_proposal(self.ws, pid, actor="human")
                proposals.dismiss_proposal(self.ws, pid, actor="human")

    # --- PROP-4: refinement/source_block expires item-backed compare_cells & opens basis objection downstream ---

    def test_block_refinement_expires_item_compare_cell_and_flags_downstream_synthesis(self) -> None:
        src, (q1,) = self._transcript("prop4", "Spindles strongly predict declarative memory retention.")
        rq = knowledge.create_item(self.ws, kind="question", statement="Do spindles predict retention?", actor="human")
        fn = knowledge.create_item(
            self.ws, kind="finding", statement="Spindles predict retention.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        m1 = knowledge.create_item(
            self.ws, kind="model", model_type="explanation", statement="Spindle theory.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        synth = knowledge.create_item(
            self.ws, kind="synthesized", statement="Sleep oscillations support retention.", supports=[fn["id"]], actor="human"
        )
        comparisons.add_candidate(self.ws, rq["id"], m1["id"])
        comp = comparisons.add_capability(self.ws, rq["id"], "explanation", "Empirical backing")
        table = next(t for t in comp["tables"] if t["type"] == "explanation")
        row_id, col_id = table["candidates"][0]["id"], table["capabilities"][0]["id"]
        # Cell cites fn (item_id), NOT q1 directly
        comparisons.set_cell(self.ws, row_id, col_id, "yes", evidence=[{"id": fn["id"]}])

        blk = self.ws.db.conn.execute(
            "SELECT block_id FROM source_blocks WHERE source_id = ? AND text LIKE ?",
            (src["id"], "%Spindles%"),
        ).fetchone()
        prop = proposals.create_proposal(
            self.ws,
            kind="refinement",
            target_type="source_block",
            target_id=f"{src['id']}:{blk['block_id']}",
            after={"new_text": "Spindles showed no association with retention."},
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, prop["id"], actor="human")

        # Item-backed compare_cell expired
        cell_row = self.ws.db.conn.execute(
            "SELECT check_state FROM compare_cells WHERE row_id = ? AND column_id = ?",
            (row_id, col_id),
        ).fetchone()
        self.assertEqual(cell_row["check_state"], "expired")

        # Downstream synthesis resting on fn got an open basis objection
        synth_after = knowledge.get_item(self.ws, synth["id"])
        self.assertEqual(synth_after["effective_check_state"], "objection")
        self.assertTrue(
            any(o["who"] == "basis" and o["ref"] == fn["id"] and not o["settled"] for o in synth_after["objections"])
        )

    # --- PROP-5: inclusion preserves row["reason"]; _target_exists hides deleted targets ---

    def test_inclusion_reason_fallback_and_target_exists_deleted_targets(self) -> None:
        src, (q1,) = self._transcript("prop5", "Randomized crossover trial of shift scheduling.")
        rev = reviews.create_review(self.ws, "shift-rev", title="Shift Review")
        # 1. Inclusion proposal carries reason only in top-level row["reason"]
        p_inc = proposals.create_proposal(
            self.ws,
            kind="inclusion",
            target_type="review_inclusion",
            target_id=f"{rev['id']}:{src['id']}",
            after={"decision": "include"},
            reason="Meets RCT criteria",
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, p_inc["id"], actor="human")
        inc = self.ws.db.conn.execute(
            "SELECT decision, reason FROM review_inclusions WHERE review_id = ? AND source_id = ?",
            (rev["id"], src["id"]),
        ).fetchone()
        self.assertEqual((inc["decision"], inc["reason"]), ("include", "Meets RCT criteria"))

        # 2. cluster_label without ":" in target_id (group_id in after) hides when group deleted
        knowledge.create_item(
            self.ws, kind="finding", statement="Shift scheduling improved sleep.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        cl = synthesis.build_cluster(self.ws, "p5-cl", title="P5 Cluster")
        gid = synthesis.get_cluster(self.ws, cl["id"])["groups"][0]["id"]
        p_cl = proposals.create_proposal(
            self.ws,
            kind="cluster_label",
            target_type="cluster",
            target_id=cl["id"],
            after={"group_id": gid, "label": "Renamed Group"},
            actor="agent",
            model="m/1",
        )
        self.assertIn(p_cl["id"], [p["id"] for p in proposals.list_proposals(self.ws, status="open")])
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("clusters", {"id": cl["id"]}, {"groups_json": "[]"})
        self.assertNotIn(p_cl["id"], [p["id"] for p in proposals.list_proposals(self.ws, status="open")])

        # 3. edit/code_assignment hides when destination code_id is deleted
        cb = coding.create_codebook(self.ws, "P5 CB", actor="human")
        c1 = coding.add_code_node(self.ws, cb["id"], "Source Code", actor="human")
        c2 = coding.add_code_node(self.ws, cb["id"], "Target Code", actor="human")
        coding.assign_code(self.ws, cb["id"], q1["id"], c1["id"], actor="human")
        p_move = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="code_assignment",
            target_id=f"{c1['id']}:{q1['id']}",
            after={"code_id": c2["id"]},
            actor="agent",
            model="m/1",
        )
        self.assertIn(p_move["id"], [p["id"] for p in proposals.list_proposals(self.ws, status="open")])
        coding.delete_code_node(self.ws, c2["id"], actor="human")
        self.assertNotIn(p_move["id"], [p["id"] for p in proposals.list_proposals(self.ws, status="open")])

        # 4. refinement/source_block hides when source_block is deleted
        blk = self.ws.db.conn.execute("SELECT block_id FROM source_blocks WHERE source_id = ? LIMIT 1", (src["id"],)).fetchone()
        p_blk = proposals.create_proposal(
            self.ws,
            kind="refinement",
            target_type="source_block",
            target_id=f"{src['id']}:{blk['block_id']}",
            after={"new_text": "Edited text"},
            actor="agent",
            model="m/1",
        )
        self.assertIn(p_blk["id"], [p["id"] for p in proposals.list_proposals(self.ws, status="open")])
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.delete_row("source_blocks", {"source_id": src["id"], "block_id": blk["block_id"]})
        self.assertNotIn(p_blk["id"], [p["id"] for p in proposals.list_proposals(self.ws, status="open")])

    def test_refinement_meta_and_card_validation_plus_venue_normalization(self) -> None:
        src, _ = self._transcript("meta_prop", "Sleep loss increased reaction errors.")
        other, _ = self._transcript("other_venue", "Control group stayed stable.")
        sources.update_meta(self.ws, other["id"], venue="Nature Medicine", actor="human")

        # Invalid refinement/source metadata payloads rejected at create time
        bad_meta_cases = [
            {"title": "   "},
            {"title": None},
            {"title": 123},
            {"venue": 42},
            {"venue": None},
            {"doi": None},
            {"doi": ["10.1/x"]},
            {"authors": None},
            {"authors": "Alice Smith"},
            {"authors": ["Alice", ""]},
            {"authors": [123]},
            {"year": True},
            {"year": "2024"},
            {"year": 0},
            {"year": 10000},
            {"year": 10**25},
            {"year": -10**25},
        ]
        for after in bad_meta_cases:
            with self.subTest(bad_meta=after):
                with self.assertRaises(ValueError):
                    proposals.create_proposal(
                        self.ws, kind="refinement", target_type="source", target_id=src["id"], after=after, actor="agent", model="m/1"
                    )

        # Invalid edit/card payloads rejected at create time
        bad_card_cases = [
            {"summary": 123},
            {"main_result": 456},
            {"read_mode": "brief"},
            {"read_mode": 1},
            {"touches_collections": "Sleep"},
            {"touches_collections": [1]},
            {"touches_questions": "rq-1"},
            {"touches_questions": [None]},
        ]
        for after in bad_card_cases:
            with self.subTest(bad_card=after):
                with self.assertRaises(ValueError):
                    proposals.create_proposal(
                        self.ws, kind="edit", target_type="card", target_id=src["id"], after=after, actor="agent", model="m/1"
                    )

        # Valid edit/card with main_result=None succeeds
        p_card = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="card",
            target_id=src["id"],
            after={"summary": "Concise summary", "main_result": None, "read_mode": "full", "touches_collections": ["Sleep"], "touches_questions": []},
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, p_card["id"], actor="human")
        self.assertEqual(sources.get_source(self.ws, src["id"])["card"]["read_mode"], "full")

        # Venue refinement normalizes via _normalize_source_venue and preserves venue_raw; authors strip whitespace
        p_ven = proposals.create_proposal(
            self.ws,
            kind="refinement",
            target_type="source",
            target_id=src["id"],
            after={"venue": "nature medicine", "authors": ["  Alice  "]},
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, p_ven["id"], actor="human")
        updated = sources.get_source(self.ws, src["id"])
        self.assertEqual(updated["venue"], "Nature Medicine")
        self.assertEqual(updated["venue_raw"], "nature medicine")
        self.assertEqual(updated["authors"], ["Alice"])

        # Whitespace-only venue clears both venue and venue_raw
        p_ws_ven = proposals.create_proposal(
            self.ws,
            kind="refinement",
            target_type="source",
            target_id=src["id"],
            after={"venue": "   "},
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, p_ws_ven["id"], actor="human")
        ws_cleared = sources.get_source(self.ws, src["id"])
        self.assertEqual((ws_cleared["venue"], ws_cleared["venue_raw"]), ("", ""))

        # Clearing a single nullable field alone (after={"year": None}) works end-to-end without touching other metadata
        sources.update_meta(self.ws, src["id"], year=2020, doi="10.1/x", authors=["Alice"], venue="Nature Medicine", actor="human")
        p_clear_yr = proposals.create_proposal(
            self.ws,
            kind="refinement",
            target_type="source",
            target_id=src["id"],
            after={"year": None},
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, p_clear_yr["id"], actor="human")
        after_yr_clear = sources.get_source(self.ws, src["id"])
        self.assertIsNone(after_yr_clear["year"])
        self.assertEqual(after_yr_clear["venue"], "Nature Medicine")
        self.assertEqual(after_yr_clear["doi"], "10.1/x")
        self.assertEqual(after_yr_clear["authors"], ["Alice"])

        # Clearing refinements (empty venue/doi, [] authors, null year) are creatable and applied on accept
        sources.update_meta(self.ws, src["id"], year=2020, doi="10.1/x", authors=["Alice"], actor="human")
        p_clear = proposals.create_proposal(
            self.ws,
            kind="refinement",
            target_type="source",
            target_id=src["id"],
            after={"venue": "", "doi": "  ", "authors": [], "year": None},
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, p_clear["id"], actor="human")
        cleared = sources.get_source(self.ws, src["id"])
        self.assertEqual((cleared["venue"], cleared["venue_raw"], cleared["doi"]), ("", "", ""))
        self.assertIsNone(cleared["year"])
        self.assertEqual(cleared["authors"], [])

        # Whitespace-only author is rejected; boundary valid years 1 and 9999 succeed
        with self.assertRaises(ValueError):
            proposals.create_proposal(
                self.ws,
                kind="refinement",
                target_type="source",
                target_id=src["id"],
                after={"authors": ["   "]},
                actor="agent",
                model="m/1",
            )
        for boundary_year in (1, 9999):
            p_yr = proposals.create_proposal(
                self.ws,
                kind="refinement",
                target_type="source",
                target_id=src["id"],
                after={"year": boundary_year},
                actor="agent",
                model="m/1",
            )
            proposals.accept_proposal(self.ws, p_yr["id"], actor="human")
            self.assertEqual(sources.get_source(self.ws, src["id"])["year"], boundary_year)

    def test_refinement_block_validation_empty_meta_guard_and_ascii_cluster_index(self) -> None:
        from unittest import mock

        src, blocks = self._transcript("ref_blk_guard", "Original transcript sentence.")
        blk_id = blocks[0]["block_id"]

        # Reject missing block_id, trailing colon, whitespace-only block_id, or empty src_id on BOTH target_types
        bad_block_cases = [
            ("source_block", src["id"], {"new_text": "Edited"}),
            ("source", src["id"], {"new_text": "Edited"}),
            ("source_block", f"{src['id']}:", {"new_text": "Edited"}),
            ("source", f"{src['id']}:", {"new_text": "Edited"}),
            ("source_block", f"{src['id']}:   ", {"new_text": "Edited"}),
            ("source", f"{src['id']}:   ", {"new_text": "Edited"}),
            ("source_block", f":{blk_id}", {"new_text": "Edited"}),
            ("source_block", f"   :{blk_id}", {"new_text": "Edited"}),
            ("source_block", src["id"], {"block_id": "   ", "new_text": "Edited"}),
            ("source_block", f"{src['id']}:", {"block_id": blk_id, "new_text": "Edited"}),
        ]
        for ttype, tid, after in bad_block_cases:
            with self.subTest(target_type=ttype, target_id=tid, after=after):
                with self.assertRaises(ValueError):
                    proposals.create_proposal(
                        self.ws, kind="refinement", target_type=ttype, target_id=tid, after=after, actor="agent", model="m/1"
                    )

        # Whitespace-padded target_id and block_id parse cleanly and apply the block edit on accept
        p_pad1 = proposals.create_proposal(
            self.ws,
            kind="refinement",
            target_type="source_block",
            target_id=f" {src['id']}: {blk_id} ",
            after={"new_text": "Updated via padded target."},
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, p_pad1["id"], actor="human")
        blk_row = self.ws.db.conn.execute(
            "SELECT text FROM source_blocks WHERE source_id = ? AND block_id = ?", (src["id"], blk_id)
        ).fetchone()
        self.assertEqual(blk_row["text"], "Updated via padded target.")

        p_pad2 = proposals.create_proposal(
            self.ws,
            kind="refinement",
            target_type="source",
            target_id=src["id"],
            after={"block_id": f"  {blk_id}  ", "new_text": "Updated via padded after.block_id."},
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, p_pad2["id"], actor="human")
        blk_row2 = self.ws.db.conn.execute(
            "SELECT text FROM source_blocks WHERE source_id = ? AND block_id = ?", (src["id"], blk_id)
        ).fetchone()
        self.assertEqual(blk_row2["text"], "Updated via padded after.block_id.")

        # accept_proposal refuses a malformed refinement proposal with empty metadata updates
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.insert_row(
                "proposals",
                {
                    "id": "prop-empty-meta",
                    "kind": "refinement",
                    "target_type": "source",
                    "target_id": src["id"],
                    "before_json": None,
                    "after_json": "{}",
                    "reason": "corrupt",
                    "score": None,
                    "status": "open",
                    "origin_actor": "agent",
                    "origin_model": "m/1",
                    "created_at": "2026-01-01T00:00:00Z",
                    "resolved_at": None,
                },
                {"id": "prop-empty-meta"},
            )
        with self.assertRaises(ValueError):
            proposals.accept_proposal(self.ws, "prop-empty-meta", actor="human")
        # Even if _validate_proposal were bypassed, the defensive meta_updates guard still refuses silent no-op
        with mock.patch.object(proposals, "_validate_proposal", return_value=None):
            with self.assertRaisesRegex(ValueError, "no valid metadata updates"):
                proposals.accept_proposal(self.ws, "prop-empty-meta", actor="human")
        self.assertEqual(
            self.ws.db.conn.execute("SELECT status FROM proposals WHERE id = 'prop-empty-meta'").fetchone()["status"],
            "open",
        )

        # _find_cluster_group rejects non-ASCII decimal digits (e.g. Arabic-Indic zero '٠')
        groups = [{"id": "g0", "name": "Theme Zero"}, {"id": "g1", "name": "Theme One"}]
        self.assertEqual(proposals._find_cluster_group(groups, "0"), groups[0])
        self.assertIsNone(proposals._find_cluster_group(groups, "\u0660"))
        q_cl = knowledge.add_quote(self.ws, src["id"], "Updated via padded after.block_id.", actor="human")
        knowledge.create_item(
            self.ws, kind="finding", statement="Cluster finding.", source_id=src["id"], quote_ids=[q_cl["id"]], actor="human"
        )
        cl = synthesis.build_cluster(self.ws, "themes-ascii", title="Themes ASCII")
        for gkey in ("group_index", "group_id"):
            p_cl = proposals.create_proposal(
                self.ws,
                kind="cluster_label",
                target_type="cluster",
                target_id=cl["id"],
                after={gkey: "\u0660", "label": "Wrongly Indexed"},
                actor="agent",
                model="m/1",
            )
            with self.assertRaises(LookupError):
                proposals.accept_proposal(self.ws, p_cl["id"], actor="human")

    def test_upsert_collection_proposal_handles_pid_collision(self) -> None:
        from unittest import mock

        src, _ = self._transcript("col_pid", "Baseline memory performance.")
        with mock.patch.object(proposals, "now_iso", return_value="2026-06-01T12:00:00Z"):
            p1 = proposals.upsert_collection_proposal(self.ws, src["id"], add=["Sleep"], actor="agent", model="m/1")
            proposals.dismiss_proposal(self.ws, p1["id"], actor="human")
            p2 = proposals.upsert_collection_proposal(self.ws, src["id"], add=["Sleep"], actor="agent", model="m/1")
        self.assertNotEqual(p1["id"], p2["id"])
        self.assertEqual(p2["status"], "open")

    def test_accept_agent_inclusion_proposal_preserves_origin_model(self) -> None:
        src, _ = self._transcript("inc_prov", "Randomized trial on sleep latency.")
        rev = reviews.create_review(self.ws, "inc-prov-rev", title="Inclusion Provenance Review")
        prop = proposals.create_proposal(
            self.ws,
            kind="inclusion",
            target_type="review_inclusion",
            target_id=f"{rev['id']}:{src['id']}",
            after={"decision": "include", "reason": "Matches RCT criteria"},
            actor="agent",
            model="openai/gpt-5",
        )
        proposals.accept_proposal(self.ws, prop["id"], actor="human")
        row = self.ws.db.conn.execute(
            "SELECT owner, origin_actor, origin_model, approved_at, decision FROM review_inclusions WHERE review_id = ? AND source_id = ?",
            (rev["id"], src["id"]),
        ).fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row["owner"], "human")
        self.assertEqual(row["origin_actor"], "agent")
        self.assertEqual(row["origin_model"], "openai/gpt-5")
        self.assertEqual(row["decision"], "include")
        self.assertIsNotNone(row["approved_at"])

    def test_accept_cluster_label_syncs_tree_groups_and_labels(self) -> None:
        src, (q1, q2) = self._transcript("cl_sync", "Spaced practice boosts recall.", "Retrieval strengthens traces.")
        knowledge.create_item(
            self.ws, kind="finding", statement="Spaced practice boosts recall.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        knowledge.create_item(
            self.ws, kind="finding", statement="Retrieval strengthens traces.", source_id=src["id"], quote_ids=[q2["id"]], actor="human"
        )
        cl = synthesis.build_cluster(self.ws, "sync-cl", title="Original Cluster", groups_count=2)
        gid = synthesis.get_cluster(self.ws, cl["id"])["groups"][0]["id"]

        # 1. Group rename proposal syncs tree_json, groups_json, and groups[*].labels[0]
        p_grp = proposals.create_proposal(
            self.ws,
            kind="cluster_label",
            target_type="cluster",
            target_id=f"{cl['slug']}:{gid}",
            after={"label": "Spaced Retrieval"},
            actor="agent",
            model="m/1",
        )
        self.assertEqual(p_grp["target_id"], f"{cl['id']}:{gid}")
        proposals.accept_proposal(self.ws, p_grp["id"], actor="human")

        got = synthesis.get_cluster(self.ws, cl["id"])
        tree_node = next(n for n in got["tree"]["nodes"] if n["id"] == gid)
        grp_entry = next(g for g in got["groups"] if g["id"] == gid)
        self.assertEqual(tree_node["label"], "Spaced Retrieval")
        self.assertEqual(tree_node["owner"], "human")
        self.assertEqual(grp_entry["name"], "Spaced Retrieval")
        self.assertEqual(grp_entry["owner"], "human")
        self.assertEqual(grp_entry["labels"][0]["name"], "Spaced Retrieval")
        self.assertEqual(grp_entry["labels"][0]["owner"], "human")

        # 2. Cluster title rename proposal (no group) delegates to rename_cluster
        p_title = proposals.create_proposal(
            self.ws,
            kind="cluster_label",
            target_type="cluster",
            target_id=cl["slug"],
            after={"label": "Renamed Cluster Title"},
            actor="agent",
            model="m/1",
        )
        self.assertEqual(p_title["target_id"], cl["id"])
        proposals.accept_proposal(self.ws, p_title["id"], actor="human")
        self.assertEqual(synthesis.get_cluster(self.ws, cl["id"])["title"], "Renamed Cluster Title")

    def test_edit_item_about_source_id_slug_resolution_and_clear(self) -> None:
        src1, (q1,) = self._transcript("about_a", "Study A evaluated method X.")
        src2, _ = self._transcript("about_b", "Study B proposed method X.")
        fn = knowledge.create_item(
            self.ws, kind="finding", statement="Study A evaluated method X.", source_id=src1["id"], quote_ids=[q1["id"]], actor="human"
        )

        # Slug resolves to canonical source_id at create and applies on accept
        p_set = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="item",
            target_id=fn["id"],
            after={"about_source_id": src2["slug"]},
            actor="agent",
            model="m/1",
        )
        self.assertEqual(json.loads(p_set["after_json"])["about_source_id"], src2["id"])
        proposals.accept_proposal(self.ws, p_set["id"], actor="human")
        self.assertEqual(knowledge.get_item(self.ws, fn["id"])["about_source_id"], src2["id"])

        # Empty/whitespace string normalizes to None and clears about_source_id
        p_clr = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="item",
            target_id=fn["id"],
            after={"about_source_id": "   "},
            actor="agent",
            model="m/1",
        )
        self.assertIsNone(json.loads(p_clr["after_json"])["about_source_id"])
        proposals.accept_proposal(self.ws, p_clr["id"], actor="human")
        self.assertIsNone(knowledge.get_item(self.ws, fn["id"])["about_source_id"])

        # Legacy raw proposal with slug also resolves in _accept_edit_item
        self._insert_raw_proposal(
            pid="prop-legacy-about-slug",
            kind="edit",
            target_type="item",
            target_id=fn["id"],
            after_json=json.dumps({"about_source_id": src2["slug"]}),
        )
        proposals.accept_proposal(self.ws, "prop-legacy-about-slug", actor="human")
        self.assertEqual(knowledge.get_item(self.ws, fn["id"])["about_source_id"], src2["id"])

    def test_compound_target_id_and_profile_field_validation(self) -> None:
        src, (q1,) = self._transcript("cmp_tid", "Randomized controlled trial in adults.")
        bad_cases = [
            ("edit", "profile", src["id"], {"value": "RCT"}),
            ("edit", "profile", f"{src['id']}:", {"value": "RCT"}),
            ("edit", "profile", ":design", {"value": "RCT"}),
            ("edit", "profile", f"{src['id']}:unknown_field", {"value": "RCT"}),
            ("inclusion", "review_inclusion", "rev-1", {"decision": "include"}),
            ("inclusion", "review_inclusion", "rev-1:", {"decision": "include"}),
            ("inclusion", "review_inclusion", f":{src['id']}", {"decision": "include"}),
            ("edit", "code_assignment", "cn-1", {"note": "x"}),
            ("edit", "code_assignment", "cn-1:", {"note": "x"}),
            ("drop", "code_assignment", "cn-1", {"action": "unassign"}),
            ("drop", "code_assignment", f":{q1['id']}", {"action": "unassign"}),
            ("edit", "compare_cell", "cr-1", {"value": "yes"}),
            ("edit", "compare_cell", "cr-1:   ", {"value": "yes"}),
        ]
        for idx, (kind, ttype, tid, after) in enumerate(bad_cases):
            with self.subTest(idx=idx, kind=kind, ttype=ttype, tid=tid):
                with self.assertRaises(ValueError):
                    proposals.create_proposal(
                        self.ws, kind=kind, target_type=ttype, target_id=tid, after=after, actor="agent", model="m/1"
                    )
                pid = f"prop-bad-tid-{idx}"
                self._insert_raw_proposal(
                    pid=pid, kind=kind, target_type=ttype, target_id=tid, after_json=json.dumps(after)
                )
                with self.assertRaises(ValueError):
                    proposals.accept_proposal(self.ws, pid, actor="human")
                proposals.dismiss_proposal(self.ws, pid, actor="human")

    def test_dedup_and_dismissal_canonicalizes_inclusion_viz_and_cluster_heads(self) -> None:
        src, (q1,) = self._transcript("dedup_src", "Sleep spindles predict consolidation.")
        knowledge.create_item(
            self.ws, kind="finding", statement="Spindles predict consolidation.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        rev = reviews.create_review(self.ws, "dedup-rev", title="Dedup Review")
        cl = synthesis.build_cluster(self.ws, "dedup-cl", title="Dedup Cluster")
        vz = synthesis.save_viz(
            self.ws,
            "dedup-viz",
            title="Dedup Viz",
            spec={"kind": "graph", "nodes": [{"id": "a", "label": "A"}], "edges": []},
            actor="human",
        )

        # 1. inclusion: target_type="inclusion" with slugs normalizes to review_inclusion + canonical IDs
        p_inc1 = proposals.create_proposal(
            self.ws,
            kind="inclusion",
            target_type="inclusion",
            target_id=f"{rev['slug']}:{src['slug']}",
            after={"decision": "include", "reason": "Matches"},
            actor="agent",
            model="m/1",
        )
        self.assertEqual(p_inc1["target_type"], "review_inclusion")
        self.assertEqual(p_inc1["target_id"], f"{rev['id']}:{src['id']}")
        p_inc2 = proposals.create_proposal(
            self.ws,
            kind="inclusion",
            target_type="review_inclusion",
            target_id=f"{rev['id']}:{src['id']}",
            after={"decision": "include", "reason": "Matches"},
            actor="agent",
            model="m/1",
        )
        self.assertEqual(p_inc2["id"], p_inc1["id"])
        proposals.dismiss_proposal(self.ws, p_inc1["id"], actor="human")
        p_inc3 = proposals.create_proposal(
            self.ws,
            kind="inclusion",
            target_type="inclusion",
            target_id=f"{rev['slug']}:{src['slug']}",
            after={"decision": "include", "reason": "Matches"},
            actor="agent",
            model="m/1",
        )
        self.assertTrue(p_inc3.get("already_dismissed"))

        # 2. viz: slug vs id deduplicates & suppresses after dismissal
        p_v1 = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id=vz["slug"],
            after={"title": "Updated Viz"},
            actor="agent",
            model="m/1",
        )
        self.assertEqual(p_v1["target_id"], vz["id"])
        p_v2 = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id=vz["id"],
            after={"title": "Updated Viz"},
            actor="agent",
            model="m/1",
        )
        self.assertEqual(p_v2["id"], p_v1["id"])
        proposals.dismiss_proposal(self.ws, p_v1["id"], actor="human")
        p_v3 = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id=vz["slug"],
            after={"title": "Updated Viz"},
            actor="agent",
            model="m/1",
        )
        self.assertTrue(p_v3.get("already_dismissed"))

        # 3. cluster: slug vs id deduplicates & suppresses after dismissal
        p_c1 = proposals.create_proposal(
            self.ws,
            kind="cluster_label",
            target_type="cluster",
            target_id=cl["slug"],
            after={"label": "Memory Themes"},
            actor="agent",
            model="m/1",
        )
        self.assertEqual(p_c1["target_id"], cl["id"])
        p_c2 = proposals.create_proposal(
            self.ws,
            kind="cluster_label",
            target_type="cluster",
            target_id=cl["id"],
            after={"label": "Memory Themes"},
            actor="agent",
            model="m/1",
        )
        self.assertEqual(p_c2["id"], p_c1["id"])
        proposals.dismiss_proposal(self.ws, p_c1["id"], actor="human")
        p_c3 = proposals.create_proposal(
            self.ws,
            kind="cluster_label",
            target_type="cluster",
            target_id=cl["slug"],
            after={"label": "Memory Themes"},
            actor="agent",
            model="m/1",
        )
        self.assertTrue(p_c3.get("already_dismissed"))

    def test_viz_patch_proposal_preserves_intervening_human_edits_and_copy_provenance(self) -> None:
        base_spec = {"kind": "graph", "nodes": [{"id": "a", "label": "A"}], "edges": []}
        synthesis.save_viz(self.ws, "live-viz", title="Live Viz", spec=base_spec, actor="human")

        # Agent proposes a patch alongside a precomputed snapshot spec (as _agent_policy.propose_viz_update does)
        stale_snapshot = {
            "kind": "graph",
            "title": "Live Viz",
            "nodes": [{"id": "a", "label": "A"}, {"id": "b", "label": "B"}],
            "edges": [],
        }
        p_patch = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id="live-viz",
            after={"patch": {"add_nodes": [{"id": "b", "label": "B"}]}, "spec": stale_snapshot},
            actor="agent",
            model="openai/gpt-5",
        )

        # Intervening human edit adds node "h"
        synthesis.patch_viz(self.ws, "live-viz", patch={"add_nodes": [{"id": "h", "label": "Human Node"}]}, actor="human")

        # Preview & accept must apply patch to current spec, preserving human node "h"
        prev = proposals.preview_viz_proposal(self.ws, p_patch["id"])
        self.assertEqual({n["id"] for n in prev["spec"]["nodes"]}, {"a", "h", "b"})
        proposals.accept_proposal(self.ws, p_patch["id"], actor="human")
        final_nodes = {n["id"] for n in synthesis.render_viz(self.ws, "live-viz")["spec"]["nodes"]}
        self.assertEqual(final_nodes, {"a", "h", "b"})

        # apply_viz_proposal_as_copy preserves origin_actor & origin_model while promoting owner='human'
        p_copy = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id="live-viz",
            after={"title": "Copied Viz", "patch": {"add_nodes": [{"id": "c", "label": "C"}]}},
            actor="agent",
            model="anthropic/claude-sonnet-4",
        )
        res = proposals.apply_viz_proposal_as_copy(self.ws, p_copy["id"], actor="human")
        copied_viz = res["viz"]
        self.assertEqual(copied_viz["owner"], "human")
        self.assertIsNotNone(copied_viz["approved_at"])
        self.assertEqual(copied_viz["origin_actor"], "agent")
        self.assertEqual(copied_viz["origin_model"], "anthropic/claude-sonnet-4")
        self.assertEqual({n["id"] for n in json.loads(copied_viz["spec_json"])["nodes"]}, {"a", "h", "b", "c"})

    def test_whitespace_padded_targets_canonicalized_before_manuscript_and_grading_viz_checks(self) -> None:
        src, (q1,) = self._transcript("padsrc", "Sleep stabilizes declarative traces.")
        knowledge.create_item(
            self.ws, kind="finding", statement="Sleep stabilizes traces.", source_id=src["id"], quote_ids=[q1["id"]], actor="human"
        )
        rev = reviews.create_review(self.ws, "pad-rev", title="Pad Review", actor="human")
        dossier = ingest.create_manuscript_dossier(self.ws, "Padded Manuscript", actor="human")
        ms = dossier["source"]
        ev_slug = dossier["evaluation_slug"]

        # Whitespace-padded manuscript target_id blocked for source proposals and review_inclusion/inclusion
        for kind, ttype, tid, after in (
            ("edit", "card", f" {ms['slug']} ", {"summary": "Leaked"}),
            ("edit", "card", f" {ms['id']} ", {"summary": "Leaked"}),
            ("inclusion", "review_inclusion", f"{rev['slug']}: {ms['slug']} ", {"decision": "include"}),
            ("inclusion", "inclusion", f" {rev['slug']} : {ms['slug']} ", {"decision": "include"}),
            ("inclusion", "inclusion", f" {ev_slug} : {src['slug']} ", {"decision": "include"}),
        ):
            with self.subTest(kind=kind, ttype=ttype, tid=tid):
                with self.assertRaises(ManuscriptError):
                    proposals.create_proposal(
                        self.ws, kind=kind, target_type=ttype, target_id=tid, after=after, actor="agent", model="m/1"
                    )

        # Whitespace-padded grading viz target_id blocked for Research agent proposals
        base_spec = {"kind": "graph", "nodes": [{"id": "a", "label": "A"}], "edges": []}
        gviz = synthesis.save_viz(
            self.ws, "grading-viz-slug", title="Grading Viz", spec=base_spec, viz_scope="grading", source_id=ms["id"], actor="human"
        )
        for tid in (f" {gviz['slug']} ", f" {gviz['id']} "):
            with self.subTest(gviz_tid=tid):
                with self.assertRaises(ManuscriptError):
                    proposals.create_proposal(
                        self.ws, kind="edit", target_type="viz", target_id=tid, after={"title": "Hijacked"}, actor="agent", model="m/1"
                    )

        # Whitespace-padded normal viz patch proposal resolves cleanly to canonical viz ID
        rviz = synthesis.save_viz(self.ws, "research-viz-slug", title="Research Viz", spec=base_spec, actor="human")
        p_viz = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id=f" {rviz['slug']} ",
            after={"patch": {"add_nodes": [{"id": "b", "label": "B"}]}},
            actor="agent",
            model="m/1",
        )
        self.assertEqual(p_viz["target_id"], rviz["id"])

        # Whitespace-padded cluster_label group target_id strips both cluster slug and group id
        cl = synthesis.build_cluster(self.ws, "pad-cluster", title="Pad Cluster")
        gid = synthesis.get_cluster(self.ws, cl["id"])["groups"][0]["id"]
        p_cl = proposals.create_proposal(
            self.ws,
            kind="cluster_label",
            target_type="cluster",
            target_id=f" {cl['slug']} : {gid} ",
            after={"label": "Stripped Group"},
            actor="agent",
            model="m/1",
        )
        self.assertEqual(p_cl["target_id"], f"{cl['id']}:{gid}")

    def test_collection_proposed_additions_detail_counts_and_resolve(self) -> None:
        from litkit.api.human_app import create_human_app
        from litkit.db import AuthorityError
        from tests.asgi_client import TestClient

        col_sleep = sources.upsert_collection(self.ws, "Sleep", "Sleep consolidation studies", actor="human")
        col_rem = sources.upsert_collection(self.ws, "REM", "REM dream studies", parent_id=col_sleep["id"], actor="human")
        col_mem = sources.upsert_collection(self.ws, "Memory", "Memory retrieval studies", actor="human")
        col_old = sources.upsert_collection(self.ws, "Legacy", "Legacy tag", actor="human")

        p_direct, _ = self._transcript("p_direct", "Slow-wave sleep enhances declarative recall.")
        p_multi, _ = self._transcript("p_multi", "Sleep spindles link sleep stages with memory traces.")
        p_sub, _ = self._transcript("p_sub", "REM theta oscillations support emotional processing.")
        p_member, _ = self._transcript("p_member", "Already assigned sleep paper.")
        p_ex, _ = self._transcript("p_ex", "Ambiguous paper proposed for Sleep and Memory.")
        p_rem_keep, _ = self._transcript("p_rem_keep", "Paper proposed to add to Sleep and remove from Legacy.")
        sources.add_to_collection(self.ws, p_member["id"], col_sleep["name"], actor="human")
        sources.add_to_collection(self.ws, p_rem_keep["id"], col_old["name"], actor="human")

        prop_direct = proposals.upsert_collection_proposal(
            self.ws,
            p_direct["id"],
            add=[col_sleep["name"]],
            reasons={col_sleep["name"]: "Slow-wave sleep enhances declarative recall."},
            actor="agent",
            model="openai/gpt-5",
        )
        # Also create a duplicate open proposal for p_direct -> Sleep to test dedupe + cleanup
        proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="collections",
            target_id=p_direct["id"],
            after={"add": [col_sleep["name"]]},
            reason=col_sleep["name"],
            actor="agent",
            model="m/dup",
        )
        prop_multi = proposals.upsert_collection_proposal(
            self.ws,
            p_multi["id"],
            add=[col_sleep["name"], col_mem["name"]],
            reasons={col_sleep["name"]: "Sleep spindle fit", col_mem["name"]: "Memory trace fit"},
            actor="agent",
            model="openai/gpt-5",
        )
        prop_sub = proposals.upsert_collection_proposal(
            self.ws,
            p_sub["id"],
            add=[col_rem["name"]],
            reason=f"{col_rem['name']}: REM theta fit",
            actor="agent",
            model="heuristic",
        )
        # Already a direct member of Sleep -> must not appear in Sleep's proposed_sources
        proposals.upsert_collection_proposal(
            self.ws, p_member["id"], add=[col_sleep["name"]], actor="agent", model="m/1"
        )
        prop_ex = proposals.upsert_collection_proposal(
            self.ws,
            p_ex["id"],
            add=[col_sleep["name"], col_mem["name"]],
            reasons={col_sleep["name"]: "Weak sleep match", col_mem["name"]: "Strong memory match"},
            actor="agent",
            model="openai/gpt-5",
        )
        prop_rem_keep = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="collections",
            target_id=p_rem_keep["id"],
            after={"add": [col_sleep["name"]], "remove": [col_old["name"]]},
            reason="Move to Sleep",
            actor="agent",
            model="m/1",
        )

        # 1. list_collections counts: Sleep has 4 direct (p_direct, p_multi, p_ex, p_rem_keep) + 1 in REM (p_sub) = 5 total
        by_name = {c["name"]: c for c in sources.list_collections(self.ws)}
        self.assertEqual(by_name["Sleep"]["direct_proposed_count"], 4)
        self.assertEqual(by_name["Sleep"]["proposed_count"], 5)
        self.assertEqual(by_name["REM"]["direct_proposed_count"], 1)
        self.assertEqual(by_name["REM"]["proposed_count"], 1)
        self.assertEqual(by_name["Memory"]["direct_proposed_count"], 2)

        # 2. get_collection_detail respects include_subcollections and excludes already-assigned members
        det_inc = sources.get_collection_detail(self.ws, col_sleep["id"], include_subcollections=True)
        self.assertEqual(len(det_inc["proposed_sources"]), 5)
        prop_ids_inc = {s["id"] for s in det_inc["proposed_sources"]}
        self.assertNotIn(p_member["id"], prop_ids_inc)
        sub_entry = next(s for s in det_inc["proposed_sources"] if s["id"] == p_sub["id"])
        self.assertFalse(sub_entry["direct_target"])
        self.assertEqual(sub_entry["target_collection_id"], col_rem["id"])
        self.assertEqual(sub_entry["target_collection_name"], col_rem["name"])
        self.assertEqual(sub_entry["proposed_reason"], "REM theta fit")

        det_direct = sources.get_collection_detail(self.ws, col_sleep["id"], include_subcollections=False)
        self.assertEqual(len(det_direct["proposed_sources"]), 4)
        self.assertTrue(all(s["direct_target"] for s in det_direct["proposed_sources"]))

        # 3. Agent cannot resolve collection proposals
        with self.assertRaises(AuthorityError):
            proposals.resolve_collection_proposal(self.ws, col_sleep["id"], prop_multi["id"], decision="approve", actor="agent")

        # 4. Approve on multi-collection proposal adds to Sleep with reason and leaves Memory open
        res_app = proposals.resolve_collection_proposal(
            self.ws, col_sleep["id"], prop_multi["id"], decision="approve", actor="human"
        )
        self.assertTrue(res_app["proposal_still_open"])
        sleep_after = sources.get_collection_detail(self.ws, col_sleep["id"], include_subcollections=False)
        added_multi = next(s for s in sleep_after["sources"] if s["id"] == p_multi["id"])
        self.assertEqual(added_multi["collection_reason"], "Sleep spindle fit")
        mem_after = sources.get_collection_detail(self.ws, col_mem["id"])
        mem_multi = next(s for s in mem_after["proposed_sources"] if s["id"] == p_multi["id"])
        self.assertEqual(mem_multi["proposed_reason"], "Memory trace fit")

        # 5. Approve on proposal with `remove: ["Legacy"]` does NOT remove Legacy and keeps proposal open for removal
        res_keep = proposals.resolve_collection_proposal(
            self.ws, col_sleep["id"], prop_rem_keep["id"], decision="approve", actor="human"
        )
        self.assertTrue(res_keep["proposal_still_open"])
        self.assertIn(col_old["name"], sources.get_source(self.ws, p_rem_keep["id"])["collections"])
        self.assertIn(col_sleep["name"], sources.get_source(self.ws, p_rem_keep["id"])["collections"])

        # 6. Exclude on multi-collection proposal keeps Memory open AND prevents re-suggesting Sleep when skip_dismissed=True
        res_ex = proposals.resolve_collection_proposal(
            self.ws, col_sleep["id"], prop_ex["id"], decision="exclude", actor="human"
        )
        self.assertTrue(res_ex["proposal_still_open"])
        self.assertNotIn(col_sleep["name"], sources.get_source(self.ws, p_ex["id"])["collections"])
        mem_after2 = sources.get_collection_detail(self.ws, col_mem["id"])
        self.assertTrue(any(s["id"] == p_ex["id"] for s in mem_after2["proposed_sources"]))
        resuggest = proposals.upsert_collection_proposal(
            self.ws, p_ex["id"], add=[col_sleep["name"]], actor="agent", model="m/1", skip_dismissed=True
        )
        self.assertTrue(resuggest.get("already_dismissed"))

        # 7. HTTP API endpoint works end-to-end and clears duplicate open proposals on exclude
        app = create_human_app(self.ws, token="tok-col-prop")
        client = TestClient(app, base_url="http://127.0.0.1:8765")
        client.get("/?token=tok-col-prop", follow_redirects=False)
        headers = {"X-Litdesk": "1"}

        r_get = client.get(f"/api/collections/{col_sleep['id']}")
        self.assertEqual(r_get.status_code, 200)
        p_direct_entry = next(s for s in r_get.json()["proposed_sources"] if s["id"] == p_direct["id"])

        r_ex = client.post(
            f"/api/collections/{col_sleep['id']}/proposals/{p_direct_entry['proposal_id']}",
            json={"decision": "exclude"},
            headers=headers,
        )
        self.assertEqual(r_ex.status_code, 200)
        self.assertFalse(r_ex.json()["proposal_still_open"])
        # Duplicate proposal for p_direct -> Sleep was also cleaned up
        r_get2 = client.get(f"/api/collections/{col_sleep['id']}")
        self.assertFalse(any(s["id"] == p_direct["id"] for s in r_get2.json()["proposed_sources"]))

        # Approving sub-collection proposal via its target collection id works
        r_sub = client.post(
            f"/api/collections/{col_rem['id']}/proposals/{prop_sub['id']}",
            json={"decision": "approve"},
            headers=headers,
        )
        self.assertEqual(r_sub.status_code, 200)
        self.assertIn(col_rem["name"], sources.get_source(self.ws, p_sub["id"])["collections"])

        # Re-submitting already resolved proposal returns 400
        r_again = client.post(
            f"/api/collections/{col_rem['id']}/proposals/{prop_sub['id']}",
            json={"decision": "approve"},
            headers=headers,
        )
        self.assertEqual(r_again.status_code, 400)

        # 8. Bug 2 regression: upsert_collection_proposal(merge=False) preserves pending `remove` entries
        up_keep = proposals.upsert_collection_proposal(
            self.ws, p_rem_keep["id"], add=[col_mem["name"]], actor="agent", model="m/1", merge=False
        )
        self.assertEqual(up_keep["after"].get("add"), [col_mem["name"]])
        self.assertEqual(up_keep["after"].get("remove"), [col_old["name"]])

        # 9. Bug 3 regression: mixed collection ID/name keys preserve sibling reasons and honor skip_dismissed across ID/name
        p_mixed, _ = self._transcript("p_mixed", "Mixed ID/name collection proposal.")
        prop_mixed = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="collections",
            target_id=p_mixed["id"],
            after={"add": [col_sleep["id"], col_mem["id"]], "reasons": {col_sleep["name"]: "Sleep reason", col_mem["name"]: "Memory reason"}},
            actor="agent",
            model="m/1",
        )
        proposals.resolve_collection_proposal(self.ws, col_sleep["id"], prop_mixed["id"], decision="exclude", actor="human")
        mem_mixed = next(s for s in sources.get_collection_detail(self.ws, col_mem["id"])["proposed_sources"] if s["id"] == p_mixed["id"])
        self.assertEqual(mem_mixed["proposed_reason"], "Memory reason")
        # ID-based dismissed proposal also blocks name-based re-suggestion under skip_dismissed=True
        p_id_dis, _ = self._transcript("p_id_dis", "ID-dismissed paper.")
        prop_id_dis = proposals.create_proposal(
            self.ws, kind="edit", target_type="collections", target_id=p_id_dis["id"], after={"add": [col_sleep["id"]]}, actor="agent", model="m/1"
        )
        proposals.dismiss_proposal(self.ws, prop_id_dis["id"], actor="human")
        self.assertTrue(
            proposals.upsert_collection_proposal(self.ws, p_id_dis["id"], add=[col_sleep["name"]], actor="agent", model="m/1", skip_dismissed=True).get("already_dismissed")
        )

        # 10. Bug 1 regression: renaming updates dismissed tombstones; deleting clears them so name reuse is unblocked
        sources.update_collection(self.ws, col_sleep["id"], name="Sleep Studies", actor="human")
        self.assertTrue(
            proposals.upsert_collection_proposal(self.ws, p_ex["id"], add=["Sleep Studies"], actor="agent", model="m/1", skip_dismissed=True).get("already_dismissed")
        )
        sources.delete_collection(self.ws, col_sleep["id"], actor="human")
        col_reborn = sources.upsert_collection(self.ws, "Sleep Studies", "Fresh collection reusing deleted name", actor="human")
        reborn_prop = proposals.upsert_collection_proposal(
            self.ws, p_ex["id"], add=[col_reborn["name"]], actor="agent", model="m/1", skip_dismissed=True
        )
        self.assertFalse(reborn_prop.get("already_dismissed"))
        self.assertEqual(reborn_prop["status"], "open")


if __name__ == "__main__":
    unittest.main()

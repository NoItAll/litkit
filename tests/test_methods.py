"""Methods: one record per method across papers, names that can be merged, and what agents may not change."""
from __future__ import annotations

import json
import tempfile
import unittest
from unittest import mock

from tests.asgi_client import TestClient

from litkit.api import create_agent_app
from litkit.db import AuthorityError, ManuscriptError, undo_session
from litkit.export.bundles import export_workspace_bundle
from litkit.services import Workspace, comparisons, ingest, knowledge, methods, proposals, sources

from .test_extraction import RESULT, SESSION, SIDE, _paper

AGENT = {"actor": "agent", "model": "m/1", "session_id": "ses-m"}


class TestMethods(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Workspace(self._tmp.name)
        self.addCleanup(self.ws.close)
        self.p1 = _paper(self.ws, self._tmp.name, "Alpha")
        self.p2 = _paper(self.ws, self._tmp.name, "Beta")

    def _add(self, src: dict, name: str = "", text: str = RESULT, **kw) -> dict:
        qid = knowledge.add_quote(self.ws, src["id"], text, page=1, actor="agent")["id"]
        return methods.add_method(self.ws, src["id"], qid, name, **{**AGENT, **kw})

    def _slugs(self, m: dict) -> list[str]:
        return [p["source_slug"] for p in m["passages"]]

    def test_papers_share_one_record(self) -> None:
        bert = self._add(self.p1, "BERT", aliases=["Bidirectional Encoder Representations"], description="A language model.", introduced=True)
        again = self._add(self.p2, "bidirectional encoder-representations", description="Another text")
        self.assertEqual((again["id"], self._slugs(again)), (bert["id"], [self.p1["slug"], self.p2["slug"]]))
        self.assertEqual((again["description"], again["source_id"], again["aliases"]), ("A language model.", self.p1["id"], ["Bidirectional Encoder Representations"]))
        self.assertEqual([m["passages"][0]["source_id"] for m in methods.list_methods(self.ws, source_id=self.p2["id"])], [self.p2["id"]])
        self.assertEqual(len(methods.list_methods(self.ws)), 1)
        self._add(self.p1, "C")
        self.assertNotEqual(self._add(self.p1, "C++", new=True)["name"], "C")
        self.assertIn("## BERT", export_workspace_bundle(self.ws).files["methods.md"].decode())

    def test_similar_names_are_reported_to_agents(self) -> None:
        bert = self._add(self.p1, "BERT")
        for name in ("BERT-large", "BERTs"):
            with self.assertRaisesRegex(ValueError, f"similar methods exist: {bert['id']} BERT"):
                self._add(self.p2, name)
        self.assertEqual(self._add(self.p2, "BERTs", method_id=bert["id"])["aliases"], ["BERTs"])
        self.assertNotEqual(self._add(self.p2, "BERT-large", new=True)["id"], bert["id"])
        self.assertNotEqual(self._add(self.p2, "Thematic analysis")["id"], bert["id"])
        self.assertNotEqual(self._add(self.p2, "BERT base", actor="human")["id"], bert["id"])

    def test_merge_keeps_the_old_id_and_names(self) -> None:
        a = self._add(self.p1, "Peer feedback", description="Students comment on drafts.")
        b = self._add(self.p2, "Peer review", new=True)
        c = self._add(self.p2, "Peer assessment", SIDE, new=True)
        methods.merge_methods(self.ws, a["id"], b["id"])
        done = methods.merge_methods(self.ws, b["id"], c["id"])
        self.assertEqual((done["id"], done["owner"], done["description"]), (c["id"], "human", "Students comment on drafts."))
        self.assertEqual(set(done["aliases"]), {"Peer feedback", "Peer review"})
        self.assertEqual(len(done["passages"]), 3)
        self.assertEqual(methods.get_method(self.ws, a["id"])["id"], c["id"])
        self.assertEqual(self._add(self.p1, "peer feedback", SIDE)["id"], c["id"])
        with self.assertRaises(ValueError):
            methods.merge_methods(self.ws, a["id"], c["id"])
        methods.delete_method(self.ws, a["id"])
        self.assertEqual(self.ws.db.conn.execute("SELECT COUNT(*) FROM methods").fetchone()[0], 0)

    def test_your_edits_and_removals_stay(self) -> None:
        m = self._add(self.p1, "Spaced practice")
        other = self._add(self.p1, "Testing effect")
        edited = methods.update_method(self.ws, m["id"], {"name": "Spacing", "aliases": ["Distributed practice"], "description": "Mine", "source_id": None})
        self.assertEqual((edited["owner"], edited["aliases"]), ("human", ["Distributed practice"]))
        with self.assertRaisesRegex(ValueError, "merge"):
            methods.update_method(self.ws, m["id"], {"name": "testing effect"})
        after = self._add(self.p2, "Spacing", aliases=["Lag effect"], description="Theirs", introduced=True)
        self.assertEqual((after["aliases"], after["description"], after["source_id"], len(after["passages"])), (["Distributed practice"], "Mine", None, 2))
        qid = other["passages"][0]["id"]
        self.assertEqual(methods.remove_passage(self.ws, other["id"], qid)["passages"], [])
        with self.assertRaises(AuthorityError):
            self._add(self.p1, "Testing effect")
        self.assertEqual(len(self._add(self.p1, "Testing effect", actor="human")["passages"]), 1)

    def test_passages_must_show_the_method(self) -> None:
        crit = knowledge.add_quote(self.ws, self.p1["id"], RESULT, page=1, label="critique", note="Weak", actor="agent")["id"]
        other = knowledge.add_quote(self.ws, self.p2["id"], RESULT, page=1, actor="agent")["id"]
        for qid in (crit, other, "q-none"):
            with self.assertRaises(ValueError):
                methods.add_method(self.ws, self.p1["id"], qid, "Spacing", **AGENT)
        with self.assertRaises(ValueError):
            self._add(self.p1, " - ")
        m = self._add(self.p1, "Spacing")
        self.assertEqual([c["note"] for c in m["critiques"]], ["Weak"])
        knowledge.check_quote(self.ws, m["passages"][0]["id"], "reject")
        self.assertEqual(methods.get_method(self.ws, m["id"])["passages"], [])

    def test_undo_and_source_deletion(self) -> None:
        self._add(self.p1, "Spacing", introduced=True)
        self._add(self.p2, "Spacing")
        undo_session(self.ws.db, ["ses-m"])
        self.assertEqual(methods.list_methods(self.ws), [])
        self._add(self.p1, "Spacing", introduced=True)
        self._add(self.p2, "Spacing")
        sources.delete_source(self.ws, self.p1["id"])
        left = methods.list_methods(self.ws)[0]
        self.assertEqual((left["source_id"], self._slugs(left)), (None, [self.p2["slug"]]))

    def test_agent_tools(self) -> None:
        qid = knowledge.add_quote(self.ws, self.p1["id"], RESULT, page=1, actor="agent")["id"]
        client = TestClient(create_agent_app(self.ws, session_lookup=lambda sid: SESSION))

        def call(tool: str, **args):
            r = client.post("/agent-mcp/call", headers={"X-OpenCode-Session": "ses-x"}, json={"name": tool, "arguments": args})
            return r.status_code, r.json().get("result", r.json())

        code, m = call("method_add", source_id=self.p1["id"], quote_id=qid, name="Spacing", introduced=True)
        self.assertEqual((code, m["owner"]), (200, "agent"))
        self.assertEqual(call("method_add", source_id=self.p1["id"], quote_id=qid, name="Spacing effect")[0], 400)
        listed = call("workspace_list", kind="methods")[1]
        self.assertEqual((listed[0]["name"], listed[0]["introduced_by"], listed[0]["sources"]), ("Spacing", self.p1["id"], [self.p1["slug"]]))
        self.assertEqual(call("source_get", ref=self.p1["id"])[1]["methods"], [{"id": m["id"], "name": "Spacing"}])

    def test_update_method_rejects_manuscript_source_id(self) -> None:
        m = self._add(self.p1, "Spaced practice")
        dossier = ingest.create_manuscript_dossier(self.ws, "Draft Manuscript", actor="human")
        with self.assertRaises(ManuscriptError):
            methods.update_method(self.ws, m["id"], {"source_id": dossier["source"]["id"]})
        self.assertIsNone(methods.get_method(self.ws, m["id"])["source_id"])

    def test_update_and_merge_preserve_approved_at(self) -> None:
        keep = self._add(self.p1, "Spaced practice", actor="human")
        orig_approved = keep["approved_at"]
        self.assertTrue(orig_approved)
        with mock.patch.object(methods, "now_iso", return_value="2099-01-01T00:00:00Z"):
            edited = methods.update_method(self.ws, keep["id"], {"description": "Human description"})
        self.assertEqual(edited["approved_at"], orig_approved)
        self.assertEqual(edited["updated_at"], "2099-01-01T00:00:00Z")

        other = self._add(self.p2, "Distributed practice", new=True)
        with mock.patch.object(methods, "now_iso", return_value="2099-01-02T00:00:00Z"):
            merged = methods.merge_methods(self.ws, other["id"], keep["id"])
        self.assertEqual(merged["approved_at"], orig_approved)
        self.assertEqual(merged["updated_at"], "2099-01-02T00:00:00Z")

    def test_human_add_method_promotes_and_update_normalizes_source_id(self) -> None:
        # WS-9: human add_method updating an existing agent-owned method promotes owner + approved_at
        m = self._add(self.p1, "Retrieval practice")
        self.assertEqual(m["owner"], "agent")
        self.assertIsNone(m["approved_at"])
        promoted = self._add(self.p2, "Retrieval practice", description="Human-supplied summary", actor="human")
        self.assertEqual(promoted["owner"], "human")
        self.assertTrue(promoted["approved_at"])
        self.assertEqual(promoted["description"], "Human-supplied summary")

        # WS-9: update_method resolves source slug, clears blank to None, and rejects manuscript slug
        by_slug = methods.update_method(self.ws, m["id"], {"source_id": self.p1["slug"]})
        self.assertEqual(by_slug["source_id"], self.p1["id"])
        cleared = methods.update_method(self.ws, m["id"], {"source_id": "   "})
        self.assertIsNone(cleared["source_id"])

        dossier = ingest.create_manuscript_dossier(self.ws, "Draft MS Slug", actor="human")
        with self.assertRaises(ManuscriptError):
            methods.update_method(self.ws, m["id"], {"source_id": dossier["source"]["slug"]})
        with self.assertRaises(LookupError):
            methods.update_method(self.ws, m["id"], {"source_id": "no-such-source"})

    def test_human_add_method_on_existing_agent_method_promotes_owner_and_quote(self) -> None:
        m = self._add(self.p1, "Spaced practice")
        self.assertEqual(m["owner"], "agent")
        q2 = knowledge.add_quote(self.ws, self.p2["id"], RESULT, page=1, actor="agent", model="m/1")
        self.assertEqual((q2["owner"], q2["check_state"]), ("agent", "unchecked"))

        promoted = methods.add_method(self.ws, self.p2["id"], q2["id"], "Spaced practice", actor="human")
        self.assertEqual(promoted["id"], m["id"])
        self.assertEqual(promoted["owner"], "human")
        self.assertTrue(promoted["approved_at"])
        self.assertEqual(promoted["origin_actor"], "agent")
        q2_row = self.ws.db.conn.execute("SELECT owner, check_state FROM quotes WHERE id = ?", (q2["id"],)).fetchone()
        self.assertEqual((q2_row["owner"], q2_row["check_state"]), ("human", "checked"))

    def test_delete_method_logs_comparison_deletions_and_cleans_proposals(self) -> None:
        m = self._add(self.p1, "BERT")
        q1_id = m["passages"][0]["id"]
        rq = knowledge.create_item(self.ws, kind="question", statement="Which model is accurate?", actor="human")
        ids = comparisons.agent_set(
            self.ws, rq["id"], m["id"], capability="F1 score", value="yes",
            evidence=[{"id": q1_id, "result": "88", "metric": "F1"}], model="m/1", session_id="ses-c",
        )
        comparisons.check_cell(self.ws, ids["row_id"], ids["column_id"], "accept")
        prop = comparisons.agent_set(
            self.ws, rq["id"], m["id"], capability="F1 score", value="partly",
            evidence=[{"id": q1_id, "result": "80", "metric": "F1"}], note="Revised score", model="m/1", session_id="ses-c2",
        )
        self.assertTrue(prop["proposed"])

        before_rev = self.ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0]
        methods.delete_method(self.ws, m["id"])

        touched = {
            d["table"]
            for r in self.ws.db.conn.execute("SELECT deltas_json FROM revisions WHERE rev_id > ?", (before_rev,)).fetchall()
            for d in json.loads(r["deltas_json"] or "[]")
            if d.get("op") == "delete"
        }
        self.assertTrue({"methods", "compare_rows", "compare_cells", "compare_evidence", "proposals"}.issubset(touched))
        self.assertEqual(
            self.ws.db.conn.execute("SELECT COUNT(*) FROM proposals WHERE id = ?", (prop["proposal_id"],)).fetchone()[0],
            0,
        )

    def test_add_method_refuses_mixed_case_critique_quote(self) -> None:
        q = knowledge.add_quote(self.ws, self.p1["id"], RESULT, page=1, actor="agent")
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("quotes", {"id": q["id"]}, {"label": "Critique", "note": "Weak method"})
        with self.assertRaises(ValueError):
            methods.add_method(self.ws, self.p1["id"], q["id"], "Spacing", **AGENT)

    def test_update_and_merge_methods_cascade_quote_promotion_for_active_only(self) -> None:
        q_active = knowledge.add_quote(self.ws, self.p1["id"], RESULT, page=1, actor="agent", model="m/1")
        q_removed = knowledge.add_quote(self.ws, self.p1["id"], SIDE, page=1, actor="agent", model="m/1")
        m1 = methods.add_method(self.ws, self.p1["id"], q_active["id"], "Spaced practice", **AGENT)
        methods.add_method(self.ws, self.p1["id"], q_removed["id"], method_id=m1["id"], **AGENT)
        methods.remove_passage(self.ws, m1["id"], q_removed["id"])

        methods.update_method(self.ws, m1["id"], {"description": "Edited by human"})
        qa_row = self.ws.db.conn.execute("SELECT owner, check_state FROM quotes WHERE id = ?", (q_active["id"],)).fetchone()
        qr_row = self.ws.db.conn.execute("SELECT owner, check_state FROM quotes WHERE id = ?", (q_removed["id"],)).fetchone()
        self.assertEqual((qa_row["owner"], qa_row["check_state"]), ("human", "checked"))
        self.assertEqual((qr_row["owner"], qr_row["check_state"]), ("agent", "unchecked"))

        q_old = knowledge.add_quote(self.ws, self.p2["id"], RESULT, page=1, actor="agent", model="m/1")
        q_old_rem = knowledge.add_quote(self.ws, self.p2["id"], SIDE, page=1, actor="agent", model="m/1")
        m2 = methods.add_method(self.ws, self.p2["id"], q_old["id"], "Distributed review", new=True, **AGENT)
        methods.add_method(self.ws, self.p2["id"], q_old_rem["id"], method_id=m2["id"], **AGENT)
        methods.remove_passage(self.ws, m2["id"], q_old_rem["id"])

        methods.merge_methods(self.ws, m2["id"], m1["id"])
        qo_row = self.ws.db.conn.execute("SELECT owner, check_state FROM quotes WHERE id = ?", (q_old["id"],)).fetchone()
        qor_row = self.ws.db.conn.execute("SELECT owner, check_state FROM quotes WHERE id = ?", (q_old_rem["id"],)).fetchone()
        self.assertEqual((qo_row["owner"], qo_row["check_state"]), ("human", "checked"))
        self.assertEqual((qor_row["owner"], qor_row["check_state"]), ("agent", "unchecked"))

    def test_update_method_missing_source_id_raises_lookup_error(self) -> None:
        m = self._add(self.p1, "Spaced practice")
        with self.assertRaises(LookupError):
            methods.update_method(self.ws, m["id"], {"source_id": "src-does-not-exist"})

    def test_promote_method_does_not_resurrect_rejected_quotes(self) -> None:
        # 1. Human update_method must not flip a human-rejected quote back to checked
        q_rej1 = knowledge.add_quote(self.ws, self.p1["id"], RESULT, page=1, actor="agent", model="m/1")
        q_ok1 = knowledge.add_quote(self.ws, self.p1["id"], SIDE, page=1, actor="agent", model="m/1")
        m1 = methods.add_method(self.ws, self.p1["id"], q_rej1["id"], "Spaced practice", **AGENT)
        methods.add_method(self.ws, self.p1["id"], q_ok1["id"], method_id=m1["id"], **AGENT)
        knowledge.check_quote(self.ws, q_rej1["id"], "reject", note="Not a real method passage")

        methods.update_method(self.ws, m1["id"], {"description": "Human refined description"})
        r_rej1 = self.ws.db.conn.execute("SELECT owner, check_state FROM quotes WHERE id = ?", (q_rej1["id"],)).fetchone()
        r_ok1 = self.ws.db.conn.execute("SELECT owner, check_state FROM quotes WHERE id = ?", (q_ok1["id"],)).fetchone()
        self.assertEqual(r_rej1["check_state"], "rejected")
        self.assertEqual((r_ok1["owner"], r_ok1["check_state"]), ("human", "checked"))

        # 2. Human merge_methods must not resurrect rejected quotes on either merged method
        q_rej2 = knowledge.add_quote(self.ws, self.p2["id"], RESULT, page=1, actor="agent", model="m/1")
        q_ok2 = knowledge.add_quote(self.ws, self.p2["id"], SIDE, page=1, actor="agent", model="m/1")
        m2 = methods.add_method(self.ws, self.p2["id"], q_rej2["id"], "Distributed review", new=True, **AGENT)
        methods.add_method(self.ws, self.p2["id"], q_ok2["id"], method_id=m2["id"], **AGENT)
        knowledge.check_quote(self.ws, q_rej2["id"], "reject", note="Wrong passage")

        methods.merge_methods(self.ws, m2["id"], m1["id"])
        r_rej1_after = self.ws.db.conn.execute("SELECT check_state FROM quotes WHERE id = ?", (q_rej1["id"],)).fetchone()
        r_rej2_after = self.ws.db.conn.execute("SELECT check_state FROM quotes WHERE id = ?", (q_rej2["id"],)).fetchone()
        r_ok2_after = self.ws.db.conn.execute("SELECT owner, check_state FROM quotes WHERE id = ?", (q_ok2["id"],)).fetchone()
        self.assertEqual(r_rej1_after["check_state"], "rejected")
        self.assertEqual(r_rej2_after["check_state"], "rejected")
        self.assertEqual((r_ok2_after["owner"], r_ok2_after["check_state"]), ("human", "checked"))

        # 3. Human add_method on an existing method must not resurrect a rejected quote attached to it
        p3 = _paper(self.ws, self._tmp.name, "Gamma")
        q_rej3 = knowledge.add_quote(self.ws, p3["id"], RESULT, page=1, actor="agent", model="m/1")
        q_ok3 = knowledge.add_quote(self.ws, p3["id"], SIDE, page=1, actor="agent", model="m/1")
        m3 = methods.add_method(self.ws, p3["id"], q_rej3["id"], "Interleaving", new=True, **AGENT)
        knowledge.check_quote(self.ws, q_rej3["id"], "reject", note="Rejected passage")

        methods.add_method(self.ws, p3["id"], q_ok3["id"], method_id=m3["id"], actor="human")
        r_rej3_after = self.ws.db.conn.execute("SELECT check_state FROM quotes WHERE id = ?", (q_rej3["id"],)).fetchone()
        r_ok3_after = self.ws.db.conn.execute("SELECT owner, check_state FROM quotes WHERE id = ?", (q_ok3["id"],)).fetchone()
        self.assertEqual(r_rej3_after["check_state"], "rejected")
        self.assertEqual((r_ok3_after["owner"], r_ok3_after["check_state"]), ("human", "checked"))

    def test_merge_methods_deletes_removed_comparison_row_instead_of_migrating(self) -> None:
        rq1 = knowledge.create_item(self.ws, kind="question", statement="Which model works on task 1?", actor="human")["id"]
        rq2 = knowledge.create_item(self.ws, kind="question", statement="Which model works on task 2?", actor="human")["id"]
        old = self._add(self.p1, "OldNet")
        keep = self._add(self.p2, "KeepNet", new=True)
        q_old = old["passages"][0]["id"]
        q_keep = keep["passages"][0]["id"]

        # Case 1: old has a removed row in rq1 where keep is absent (with cell + open proposal)
        ids1 = comparisons.agent_set(
            self.ws, rq1, old["id"], capability="Fast", value="yes",
            evidence=[{"id": q_old, "result": "90", "metric": "F1"}], model="m/1", session_id="s-m1",
        )
        comparisons.check_cell(self.ws, ids1["row_id"], ids1["column_id"], "accept")
        prop1 = comparisons.agent_set(
            self.ws, rq1, old["id"], capability="Fast", value="no",
            evidence=[{"id": q_old, "result": "50", "metric": "F1"}], note="Revised", model="m/1", session_id="s-m2",
        )
        self.assertTrue(prop1["proposed"])
        comparisons.remove(self.ws, ids1["row_id"])

        # Case 2: old has a removed row in rq2 where keep also has an active row
        ids2_old = comparisons.agent_set(
            self.ws, rq2, old["id"], capability="Robust", value="no",
            evidence=[{"id": q_old}], model="m/1", session_id="s-m3",
        )
        comparisons.remove(self.ws, ids2_old["row_id"])
        comparisons.agent_set(
            self.ws, rq2, keep["id"], capability="Accurate", value="yes",
            evidence=[{"id": q_keep}], model="m/1", session_id="s-m4",
        )

        methods.merge_methods(self.ws, old["id"], keep["id"])

        # Old removed rows, cells, evidence, and proposals are deleted rather than migrated onto keep
        self.assertEqual(
            self.ws.db.conn.execute("SELECT COUNT(*) FROM compare_rows WHERE rq_id = ?", (rq1,)).fetchone()[0],
            0,
        )
        self.assertEqual(
            self.ws.db.conn.execute("SELECT COUNT(*) FROM proposals WHERE id = ?", (prop1["proposal_id"],)).fetchone()[0],
            0,
        )
        # Agent can cleanly add keep to rq1 without hitting a migrated removed row
        added = comparisons.agent_set(
            self.ws, rq1, keep["id"], capability="Fast", value="yes",
            evidence=[{"id": q_keep}], model="m/1", session_id="s-m5",
        )
        self.assertFalse(added["proposed"])

        # In rq2, keep did NOT inherit old's removed "Robust" cell and no merge proposal was filed
        tbl2 = next(t for t in comparisons.get_comparison(self.ws, rq2)["tables"] if t["type"] == "method")
        cand2 = tbl2["candidates"][0]
        self.assertEqual(len(cand2["cells"]), 1)
        self.assertEqual(proposals.list_proposals(self.ws, status="open"), [])

    def test_add_method_same_second_recreate_and_batched_list_critiques(self) -> None:
        with mock.patch("litkit.models.common.now_iso", return_value="2026-06-01T12:00:00Z"), mock.patch.object(
            methods, "now_iso", return_value="2026-06-01T12:00:00Z"
        ):
            m1 = self._add(self.p1, "FlashAttn")
            methods.delete_method(self.ws, m1["id"])
            m2 = self._add(self.p1, "FlashAttn")
        self.assertNotEqual(m1["id"], m2["id"])

        # Multiple methods across sources pick up their overlapping critiques via batched query
        knowledge.add_quote(self.ws, self.p1["id"], RESULT, page=1, label="critique", note="Alpha critique", actor="human")
        knowledge.add_quote(self.ws, self.p2["id"], SIDE, page=1, label="critique", note="Beta critique", actor="human")
        self._add(self.p2, "SparseAttn", SIDE, new=True)
        listed = {m["name"]: [c["note"] for c in m["critiques"]] for m in methods.list_methods(self.ws)}
        self.assertEqual(listed["FlashAttn"], ["Alpha critique"])
        self.assertEqual(listed["SparseAttn"], ["Beta critique"])

    def test_update_method_guards_none_name_and_aliases(self) -> None:
        m = self._add(self.p1, "Method Alpha")
        with self.assertRaises(ValueError):
            methods.update_method(self.ws, m["id"], {"name": None})
        updated = methods.update_method(self.ws, m["id"], {"aliases": None})
        self.assertEqual(updated["aliases"], [])


if __name__ == "__main__":
    unittest.main()

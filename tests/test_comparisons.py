"""Comparisons: evidence behind every cell, one type per table, stated versus tested, ownership, and Undo."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests.asgi_client import TestClient

from litkit.api import create_agent_app, create_human_app
from litkit.api.agent_app import SessionInfo
from litkit.db import AuthorityError, UndoConflictError, undo_session
from litkit.export import export_artifact, export_workspace_bundle
from litkit.services import Workspace, comparisons, ingest, knowledge, methods, proposals, sources


class ComparisonTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        env = mock.patch.dict("os.environ", {"LITKIT_WORKSPACE": tmp.name})
        env.start()
        self.addCleanup(env.stop)
        self.ws = Workspace(tmp.name)
        self.addCleanup(self.ws.close)
        self.smith, self.q_theory, self.q_result = self._paper("Smith", "Sleep protects memory by replaying it.", "Recall fell by 18 percent.")
        self.doe, self.q_doe, self.q_bert = self._paper("Doe", "Replay predicted recall in a second sample.", "We use BERT and reach 88 F1.")
        self.rq = self._item("question", "Why does sleep help memory?")
        self.replay = self._item("model", "Replay explains the benefit.", model_type="explanation", source_id=self.smith, quote_ids=[self.q_theory])
        self.other = self._item("model", "Less interference explains the benefit.", model_type="explanation")
        self.fn_smith = self._item("finding", "Recall fell.", source_id=self.smith, quote_ids=[self.q_result])
        self.fn_doe = self._item("finding", "Replay predicts recall.", source_id=self.doe, quote_ids=[self.q_doe])

    def _paper(self, name: str, *lines: str) -> tuple[str, ...]:
        path = Path(self.ws.root) / f"{name}.txt"
        path.write_text(f"{name}\n\n" + "\n".join(lines) + "\n", encoding="utf-8")
        src = ingest.ingest_transcript(self.ws, path, title=name, actor="human")["id"]
        return src, *(knowledge.add_quote(self.ws, src, line, actor="agent", model="m/1")["id"] for line in lines)

    def _item(self, kind: str, statement: str, **kw) -> str:
        return knowledge.create_item(self.ws, kind=kind, statement=statement, actor="human", **kw)["id"]

    def _table(self, kind: str = "explanation") -> dict:
        return next(t for t in comparisons.get_comparison(self.ws, self.rq)["tables"] if t["type"] == kind)

    def _agent(self, candidate: str, capability: str = "Predicts recall", value: str = "yes", evidence: list | None = None, **kw) -> dict:
        ev = [{"id": self.q_theory}] if evidence is None else evidence
        return comparisons.agent_set(self.ws, self.rq, candidate, capability=capability, value=value, evidence=ev, model="m/1", session_id="ses-a", **kw)

    def _cell(self, kind: str = "explanation") -> dict:
        table = self._table(kind)
        return table["candidates"][0]["cells"][table["capabilities"][0]["id"]]

    def test_stated_and_tested_follow_from_the_evidence(self) -> None:
        ids = self._agent(self.replay)
        for evidence, basis, by in (
            ([self.q_theory], "stated", "authors"),
            ([self.q_theory, self.fn_smith], "tested", "authors"),
            ([self.fn_doe], "tested", "others"),
            ([self.fn_smith, self.fn_doe], "tested", "both"),
        ):
            comparisons.set_cell(self.ws, ids["row_id"], ids["column_id"], "yes", evidence=[{"id": e} for e in evidence])
            self.assertEqual((self._cell()["basis"], self._cell()["by"]), (basis, by), evidence)
        # A synthesis counts as tested only if it rests on a finding
        loose = self._item("synthesized", "Loose idea.")
        comparisons.set_cell(self.ws, ids["row_id"], ids["column_id"], "yes", evidence=[{"id": loose}])
        self.assertEqual(self._cell()["basis"], "stated")
        knowledge.link_items(self.ws, loose, "supports", self.fn_doe, actor="human")
        self.assertEqual((self._cell()["basis"], self._cell()["by"]), ("tested", "others"))
        knowledge.link_items(self.ws, loose, "supports", self.fn_smith, actor="human")
        self.assertEqual(self._cell()["by"], "both")

    def test_every_value_needs_evidence_that_may_count(self) -> None:
        critique = knowledge.add_quote(self.ws, self.doe, "a second sample", label="critique", note="small", actor="human")["id"]
        for evidence, message in (([], "needs evidence"), ([{"id": critique}], "critique"), ([{"id": self.other}], "no evidence"), ([{"id": "q-nope"}], "no such"),
                                  ([{"id": self.q_theory, "result": "88"}], "methods only")):
            with self.assertRaisesRegex(ValueError, message):
                self._agent(self.replay, evidence=evidence)
        with self.assertRaisesRegex(ValueError, "what you read"):
            self._agent(self.replay, value="not_addressed", evidence=[])
        self.assertEqual(self._table()["candidates"], [], "a refused call leaves nothing behind")
        self._agent(self.replay, value="not_addressed", evidence=[], note="Read all of Smith.")
        self.assertEqual((self._cell()["value"], self._cell()["basis"]), ("not_addressed", ""))

    def test_one_type_per_table(self) -> None:
        bert = methods.add_method(self.ws, self.doe, self.q_bert, "BERT")["id"]
        self._agent(self.replay)
        self._agent(bert, capability="Accurate", evidence=[{"id": self.q_bert, "result": "88", "metric": "F1"}])
        tables = {t["type"]: [c["ref"] for c in t["candidates"]] for t in comparisons.get_comparison(self.ws, self.rq)["tables"]}
        self.assertEqual(tables, {"explanation": [self.replay], "process": [], "method": [bert]})
        row, col = self._table()["candidates"][0]["id"], self._table("method")["capabilities"][0]["id"]
        with self.assertRaisesRegex(ValueError, "different tables"):
            comparisons.set_cell(self.ws, row, col, "yes", evidence=[{"id": self.q_theory}])
        untyped = self._item("model", "Unclear.")
        for ref, message in ((untyped, "choose first"), (self.fn_doe, "only explanations")):
            with self.assertRaisesRegex(ValueError, message):
                comparisons.add_candidate(self.ws, self.rq, ref)
        with self.assertRaisesRegex(ValueError, "belongs to a question"):
            comparisons.add_candidate(self.ws, self.replay, self.other)

    def test_results_under_different_conditions_are_marked_and_merged_methods_keep_their_row(self) -> None:
        bert = methods.add_method(self.ws, self.doe, self.q_bert, "BERT")["id"]
        lstm = methods.add_method(self.ws, self.smith, self.q_result, "LSTM")["id"]
        self._agent(bert, evidence=[{"id": self.q_bert, "result": "88", "metric": "F1", "dataset": "SQuAD"}])
        self._agent(lstm, evidence=[{"id": self.q_result, "result": "70", "metric": "f1", "dataset": "SQuAD"}])
        self.assertFalse(self._table("method")["capabilities"][0]["mixed_conditions"])
        self._agent(lstm, evidence=[{"id": self.q_result, "result": "70", "metric": "F1", "dataset": "Own data"}])
        self.assertTrue(self._table("method")["capabilities"][0]["mixed_conditions"])
        roberta = methods.add_method(self.ws, self.doe, self.q_bert, "RoBERTa")["id"]
        methods.merge_methods(self.ws, bert, roberta)
        row = self._agent(roberta)["row_id"]
        kept = [c for c in self._table("method")["candidates"] if c["ref"] == roberta]
        self.assertEqual([c["id"] for c in kept], [row])

    def test_agents_propose_changes_to_cells_that_are_yours_or_rejected(self) -> None:
        ids = self._agent(self.replay)
        pair = ids["row_id"], ids["column_id"]
        self.assertEqual((self._cell()["check_state"], self._cell()["owner"]), ("unchecked", "agent"))
        comparisons.check_cell(self.ws, *pair, "accept")
        self.assertEqual((self._cell()["check_state"], self._cell()["owner"], self._cell()["origin_actor"]), ("checked", "human", "agent"))
        self.assertEqual(self.ws.db.conn.execute("SELECT owner FROM quotes WHERE id = ?", (self.q_theory,)).fetchone()[0], "human")
        out = self._agent(self.replay, value="partly", evidence=[{"id": self.fn_doe}], note="Only in one sample.")
        self.assertTrue(out["proposed"])
        self.assertEqual(self._cell()["value"], "yes")
        shown = proposals.list_proposals(self.ws, status="open")[0]
        self.assertIn("Predicts recall", shown["target_label"])
        self.assertEqual((shown["before"]["value"], shown["after"]["value"], shown["after"]["evidence"]), ("yes", "partly", [f"Replay predicts recall. (doe, {self.fn_doe})"]))
        proposals.accept_proposal(self.ws, shown["id"])
        self.assertEqual((self._cell()["value"], self._cell()["check_state"], self._cell()["note"]), ("partly", "checked", "Only in one sample."))
        with self.assertRaisesRegex(ValueError, "reason"):
            comparisons.check_cell(self.ws, *pair, "reject")
        comparisons.check_cell(self.ws, *pair, "reject", note="Wrong paper")
        self.assertEqual(self._cell()["check_state"], "rejected")

    def test_a_checked_cell_expires_when_its_evidence_changes(self) -> None:
        ids = self._agent(self.replay, evidence=[{"id": self.fn_doe}])
        pair = ids["row_id"], ids["column_id"]
        comparisons.check_cell(self.ws, *pair, "accept")
        knowledge.retract_item(self.ws, self.fn_doe, reason="error", actor="human")
        cell = self._cell()
        self.assertEqual((cell["check_state"], cell["basis"], cell["evidence"][0]["withdrawn"]), ("expired", "", True))
        with self.assertRaisesRegex(ValueError, "stands any more"):
            comparisons.check_cell(self.ws, *pair, "accept")

    def test_removed_entries_stay_out_for_agents_and_come_back_with_their_cells(self) -> None:
        ids = self._agent(self.replay)
        for ref in (ids["row_id"], ids["column_id"]):
            comparisons.remove(self.ws, ref)
            with self.assertRaisesRegex(AuthorityError, "removed"):
                self._agent(self.replay)
            comparisons.add_candidate(self.ws, self.rq, self.replay)
            comparisons.add_capability(self.ws, self.rq, "explanation", " predicts  RECALL ")
            self.assertEqual(self._cell()["value"], "yes")

    def test_coherence_is_suggested_until_it_exists(self) -> None:
        self.assertEqual([s["name"] for s in self._table()["suggested"]], ["Coherence"])
        self.assertEqual(self._table("process")["suggested"], [])
        comparisons.add_capability(self.ws, self.rq, "explanation", "coherence")
        self.assertEqual(self._table()["suggested"], [])

    def test_capabilities_can_be_edited_and_names_stay_unique(self) -> None:
        a = self._agent(self.replay)["column_id"]
        self._agent(self.replay, capability="Simple")
        with self.assertRaisesRegex(ValueError, "already a capability"):
            comparisons.update_capability(self.ws, a, {"name": "simple"})
        comparisons.update_capability(self.ws, a, {"essential": True})
        self.assertEqual([c["name"] for c in self._table()["capabilities"]], ["Predicts recall", "Simple"], "in the order they were added")
        cap = self._table()["capabilities"][0]
        self.assertEqual((cap["essential"], cap["owner"]), (True, "human"))

    def test_undo_removes_agent_work_but_never_yours(self) -> None:
        self._agent(self.replay)
        undo_session(self.ws.db, ["ses-a"])
        for table in ("compare_rows", "compare_columns", "compare_cells", "compare_evidence"):
            self.assertEqual(self.ws.db.conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], 0, table)
        ids = self._agent(self.replay)
        comparisons.set_cell(self.ws, ids["row_id"], ids["column_id"], "no", evidence=[{"id": self.fn_doe}])
        with self.assertRaises(UndoConflictError):
            undo_session(self.ws.db, ["ses-a"])
        self.assertEqual(self._cell()["value"], "no")

    def test_agents_cannot_delete_what_a_comparison_uses(self) -> None:
        claim = knowledge.create_item(self.ws, kind="finding", statement="Agent finding.", source_id=self.doe, quote_ids=[self.q_doe], actor="agent", model="m/1")["id"]
        ids = self._agent(self.replay, evidence=[{"id": claim}, {"id": self.q_theory}])
        self.assertTrue(knowledge.drop_item(self.ws, claim, actor="agent")["proposed"])
        comparisons.check_cell(self.ws, ids["row_id"], ids["column_id"], "accept")
        with self.assertRaises(AuthorityError):
            knowledge.delete_quote(self.ws, self.q_theory, actor="agent")

    def test_candidates_show_what_their_paper_set_out_to_do(self) -> None:
        sources.add_paper_rq(self.ws, self.smith, "Does replay protect memory?", quote_id=self.q_theory, actor="human")
        self._agent(self.replay)
        self.assertEqual([a["question"] for a in self._table()["candidates"][0]["aims"]], ["Does replay protect memory?"])
        view = comparisons.agent_view(self.ws, self.rq)["tables"][0]["candidates"][0]
        self.assertEqual(view["cells"]["Predicts recall"]["evidence"], [self.q_theory])

    def test_export_keeps_basis_state_and_evidence(self) -> None:
        self._agent(self.replay, evidence=[{"id": self.fn_doe}], note="=SUM(1)")
        files = export_artifact(self.ws, "comparison", self.rq).files
        md, table = (files[f"comparison-{self.rq}.{ext}"].decode() for ext in ("md", "csv"))
        for part in ("Predicts recall", "yes, tested by others (AI, ○)", f"`{self.fn_doe}`", "Replay predicts recall."):
            self.assertIn(part, md)
        self.assertIn("'=SUM(1)", table)
        self.assertIn(f"comparisons/comparison-{self.rq}.md", export_workspace_bundle(self.ws).files)

    def test_agent_tools(self) -> None:
        from litkit.services import notes_chats

        notes_chats.create_chat(self.ws, kind="synth", title="Synth Comp", session_id="ses-analyst-propose")
        def call(agent: str, tool: str, **args):
            session = lambda sid: SessionInfo(session_id=sid, agent=agent, model="m/1")
            client = TestClient(create_agent_app(self.ws, session_lookup=session))
            r = client.post("/agent-mcp/call", headers={"X-OpenCode-Session": f"ses-{agent}"}, json={"name": tool, "arguments": args})
            return r.status_code, r.json().get("result", r.json())

        cell = {"rq_id": self.rq, "candidate": self.replay, "capability": "Predicts recall", "value": "yes", "evidence": [{"id": self.fn_doe}]}
        for agent in ("analyst", "extractor", "litdesk-chat"):
            self.assertEqual(call(agent, "compare_set", **cell)[0], 403, agent)
        self.assertEqual(call("build", "compare_set", **cell, owner="human")[0], 400, "no authority fields")
        code, out = call("build", "compare_set", **cell)
        self.assertEqual((code, out["proposed"]), (200, False))
        code, view = call("analyst-propose", "compare_show", rq_id=self.rq)
        shown = view["tables"][0]["candidates"][0]["cells"]["Predicts recall"]
        self.assertEqual((code, shown["value"], shown["owner"], shown["check_state"], shown["evidence"]), (200, "yes", "agent", "unchecked", [self.fn_doe]))
        self.assertEqual(view["tables"][0]["suggested"][0]["name"], "Coherence")

    def test_routes(self) -> None:
        app = create_human_app(self.ws, token="t" * 32)
        with TestClient(app, base_url="http://127.0.0.1:8765") as client:
            client.get("/?token=" + "t" * 32)
            client.headers.update({"X-Litdesk": "1", "Origin": "http://127.0.0.1:8765"})
            base = f"/api/comparisons/{self.rq}"
            row = client.post(f"{base}/candidates", json={"ref": self.replay}).json()["tables"][0]["candidates"][0]["id"]
            col = client.post(f"{base}/capabilities", json={"type": "explanation", "name": "Simple"}).json()["tables"][0]["capabilities"][0]["id"]
            cell = f"/api/comparisons/cells/{row}/{col}"
            self.assertEqual(client.put(cell, json={"value": "yes"}).status_code, 400)
            self.assertEqual(client.put(cell, json={"value": "yes", "evidence": [{"id": self.fn_doe}]}).status_code, 200)
            self.assertEqual(client.post(f"{cell}/check", json={"verdict": "accept"}).status_code, 200)
            self.assertEqual(client.patch(f"/api/comparisons/capabilities/{col}", json={"essential": True}).status_code, 200)
            self.assertTrue(client.get(base).json()["tables"][0]["capabilities"][0]["essential"])
            self.assertEqual(client.delete(cell).status_code, 200)
            self.assertEqual(client.delete(f"/api/comparisons/entries/{row}").json()["tables"][0]["candidates"], [])
            self.assertEqual(client.get("/api/comparisons/rq-nope").status_code, 404)

    def test_accept_cell_with_active_and_rejected_quote_promotes_and_stays_checked(self) -> None:
        ids = self._agent(self.replay, evidence=[{"id": self.q_theory}, {"id": self.q_bert}])
        knowledge.check_quote(self.ws, self.q_bert, "reject", note="Initially dismissed")
        comparisons.check_cell(self.ws, ids["row_id"], ids["column_id"], "accept")
        cell = self._cell()
        self.assertEqual(cell["check_state"], "checked")
        ev_by_id = {e["id"]: e for e in cell["evidence"]}
        self.assertFalse(ev_by_id[self.q_theory]["withdrawn"])
        self.assertTrue(ev_by_id[self.q_bert]["withdrawn"])
        q_ok = self.ws.db.conn.execute("SELECT owner, check_state FROM quotes WHERE id = ?", (self.q_theory,)).fetchone()
        self.assertEqual((q_ok["owner"], q_ok["check_state"]), ("human", "checked"))
        q_rej = self.ws.db.conn.execute("SELECT check_state, check_note FROM quotes WHERE id = ?", (self.q_bert,)).fetchone()
        self.assertEqual((q_rej["check_state"], q_rej["check_note"]), ("rejected", "Initially dismissed"))

    def test_proposal_dedup_dismissal_and_soft_remove_hiding(self) -> None:
        ids = self._agent(self.replay)
        pair = ids["row_id"], ids["column_id"]
        comparisons.check_cell(self.ws, *pair, "accept")

        with mock.patch.object(proposals, "now_iso", return_value="2026-05-01T12:00:00Z"):
            p1 = self._agent(self.replay, value="partly", evidence=[{"id": self.fn_doe}], note="Only in Doe.")
            p2 = self._agent(self.replay, value="partly", evidence=[{"id": self.fn_doe}], note="Only in Doe.")
        self.assertTrue(p1["proposed"])
        self.assertTrue(p2["proposed"])
        self.assertEqual(p1["proposal_id"], p2["proposal_id"])
        self.assertEqual(len(proposals.list_proposals(self.ws, status="open")), 1)

        proposals.dismiss_proposal(self.ws, p1["proposal_id"])
        p3 = self._agent(self.replay, value="partly", evidence=[{"id": self.fn_doe}], note="Only in Doe.")
        self.assertFalse(p3["proposed"])
        self.assertTrue(p3["already_dismissed"])
        self.assertEqual(proposals.list_proposals(self.ws, status="open"), [])

        p4 = self._agent(self.replay, value="no", evidence=[{"id": self.fn_doe}], note="Contradicted.")
        self.assertTrue(p4["proposed"])
        self.assertEqual(len(proposals.list_proposals(self.ws, status="open")), 1)
        self.assertEqual(comparisons.comparison_counts(self.ws, self.rq), {"candidates": 1, "capabilities": 1, "cells": 1})

        comparisons.remove(self.ws, ids["column_id"])
        self.assertEqual(proposals.list_proposals(self.ws, status="open"), [])
        self.assertEqual(proposals.count_open(self.ws), 0)
        self.assertEqual(comparisons.comparison_counts(self.ws, self.rq), {"candidates": 1, "capabilities": 0, "cells": 0})

        comparisons.add_capability(self.ws, self.rq, "explanation", "Predicts recall")
        self.assertEqual(len(proposals.list_proposals(self.ws, status="open")), 1)
        self.assertEqual(comparisons.comparison_counts(self.ws, self.rq), {"candidates": 1, "capabilities": 1, "cells": 1})

        comparisons.remove(self.ws, ids["row_id"])
        self.assertEqual(proposals.list_proposals(self.ws, status="open"), [])
        self.assertEqual(proposals.count_open(self.ws), 0)
        self.assertEqual(comparisons.comparison_counts(self.ws, self.rq), {"candidates": 0, "capabilities": 1, "cells": 0})

    def test_comp1_signature_tracks_synthesis_backing_and_check_cell_preserves_accept_note(self) -> None:
        synth = self._item("synthesized", "Sleep replay aids recall.", supports=[self.fn_doe])
        ids = self._agent(self.replay, value="yes", evidence=[{"id": synth}])
        pair = ids["row_id"], ids["column_id"]

        # Accepting with a note must persist check_note
        comparisons.check_cell(self.ws, *pair, "accept", note="Verified against Doe study.")
        cell = self._cell()
        self.assertEqual(cell["check_state"], "checked")
        self.assertEqual(cell["check_note"], "Verified against Doe study.")
        self.assertEqual((cell["basis"], cell["by"]), ("tested", "others"))

        # Retracting the sole finding backing the synthesis changes tested/source_ids -> cell expires
        knowledge.retract_item(self.ws, self.fn_doe, "Data error", actor="human")
        cell_after = self._cell()
        self.assertEqual((cell_after["basis"], cell_after["by"]), ("stated", ""))
        self.assertEqual(cell_after["check_state"], "expired")

    def test_know2_comparison_refuses_mixed_case_critique_quote(self) -> None:
        q = knowledge.add_quote(self.ws, self.doe, "a second sample", actor="human")
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("quotes", {"id": q["id"]}, {"label": "Critique", "note": "Small N"})
        with self.assertRaisesRegex(ValueError, "critique"):
            self._agent(self.replay, evidence=[{"id": q["id"]}])

    def test_custom_claim_type_comparison_end_to_end_and_routes(self) -> None:
        self.ws.update_settings({
            "custom_claim_types": [
                {"slug": "design-pattern", "label": "Design Pattern", "description": "Reusable solution"},
            ]
        })
        dp = self._item(
            "finding",
            "Spaced replay cueing strengthens recall.",
            claim_type="design-pattern",
            source_id=self.smith,
            quote_ids=[self.q_theory],
        )
        # Agent can add custom claim type candidate, capability, and cell
        res = self._agent(dp, capability="Works across cohorts", value="yes", evidence=[{"id": self.fn_doe}])
        self.assertFalse(res["proposed"])
        cmp_data = comparisons.get_comparison(self.ws, self.rq)
        self.assertEqual([t["type"] for t in cmp_data["tables"]], ["explanation", "process", "method", "custom:design-pattern"])
        self.assertEqual(cmp_data["untyped"], [])
        ct_tbl = self._table("custom:design-pattern")
        self.assertEqual([c["ref"] for c in ct_tbl["candidates"]], [dp])
        self.assertEqual(ct_tbl["candidates"][0]["cells"][res["column_id"]]["evidence"][0]["claim_type"], "")

        # Cross-table cell write between explanation and custom:design-pattern is refused
        exp_col = comparisons.add_capability(self.ws, self.rq, "explanation", "Exp Cap")
        exp_cid = next(t for t in exp_col["tables"] if t["type"] == "explanation")["capabilities"][0]["id"]
        with self.assertRaisesRegex(ValueError, "different tables"):
            comparisons.set_cell(self.ws, res["row_id"], exp_cid, "yes", evidence=[{"id": self.q_theory}])

        # HTTP POST /api/comparisons/{rq_id}/capabilities accepts custom:<slug> and rejects invalid type
        app = create_human_app(self.ws, token="t" * 32)
        with TestClient(app, base_url="http://127.0.0.1:8765") as client:
            client.get("/?token=" + "t" * 32)
            client.headers.update({"X-Litdesk": "1", "Origin": "http://127.0.0.1:8765"})
            r_ok = client.post(
                f"/api/comparisons/{self.rq}/capabilities",
                json={"type": "custom:design-pattern", "name": "Low overhead"},
            )
            self.assertEqual(r_ok.status_code, 200, r_ok.text)
            r_bad = client.post(
                f"/api/comparisons/{self.rq}/capabilities",
                json={"type": "custom:BAD SLUG!", "name": "Invalid"},
            )
            self.assertEqual(r_bad.status_code, 400)

            # POST /api/comparisons/cells/{r}/{c}/check rejects unexpected expected_sig (422)
            r_extra = client.post(
                f"/api/comparisons/cells/{res['row_id']}/{exp_cid}/check",
                json={"verdict": "accept", "note": "", "expected_sig": "deadbeef"},
            )
            self.assertEqual(r_extra.status_code, 422, r_extra.text)

        # Export uses human label for custom table heading
        md = export_artifact(self.ws, "comparison", self.rq).files[f"comparison-{self.rq}.md"].decode("utf-8")
        self.assertIn("## Design Pattern", md)
        self.assertIn("Works across cohorts", md)

    def test_compare_columns_migration_rebuilds_old_check_constraint(self) -> None:
        import sqlite3

        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            db_path = ws.db_path
            rq = knowledge.create_item(ws, kind="question", statement="Old DB RQ?", actor="human")["id"]
            col = comparisons.add_capability(ws, rq, "explanation", "Existing Cap")
            existing_cid = next(t for t in col["tables"] if t["type"] == "explanation")["capabilities"][0]["id"]
            ws.close()

            # Rewrite compare_columns with the legacy CHECK constraint lacking custom:%
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("PRAGMA foreign_keys = OFF")
                conn.execute(
                    """CREATE TABLE compare_columns__old (
                      id           TEXT PRIMARY KEY,
                      rq_id        TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
                      type         TEXT NOT NULL CHECK (type IN ('explanation', 'process', 'method')),
                      name         TEXT NOT NULL,
                      description  TEXT NOT NULL DEFAULT '',
                      essential    INTEGER NOT NULL DEFAULT 0 CHECK (essential IN (0, 1)),
                      removed      INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
                      owner        TEXT NOT NULL CHECK (owner IN ('human', 'agent')),
                      origin_actor TEXT NOT NULL CHECK (origin_actor IN ('human', 'agent')),
                      origin_model TEXT,
                      created_at   TEXT NOT NULL,
                      updated_at   TEXT NOT NULL,
                      approved_at  TEXT
                    )"""
                )
                conn.execute("INSERT INTO compare_columns__old SELECT * FROM compare_columns")
                conn.execute("DROP TABLE compare_columns")
                conn.execute("ALTER TABLE compare_columns__old RENAME TO compare_columns")
                conn.commit()
            finally:
                conn.close()

            # Re-opening Workspace rebuilds compare_columns with custom:% constraint + preserves rows & index
            ws2 = Workspace(tmp)
            try:
                ddl = ws2.db.conn.execute(
                    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'compare_columns'"
                ).fetchone()[0]
                self.assertIn("custom:%", ddl)
                idx = ws2.db.conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_compare_columns_rq'"
                ).fetchone()
                self.assertIsNotNone(idx)
                kept = ws2.db.conn.execute("SELECT id FROM compare_columns WHERE id = ?", (existing_cid,)).fetchone()
                self.assertIsNotNone(kept)
                # Can now insert a custom:<slug> capability
                updated = comparisons.add_capability(ws2, rq, "custom:design-rule", "Actionable")
                self.assertTrue(any(t["type"] == "custom:design-rule" for t in updated["tables"]))
            finally:
                ws2.close()

    def test_agent_blocked_from_human_abstract_only_quote_and_column_id_and_delete_cleanup(self) -> None:
        from tests._pdf_helpers import make_pdf

        pdf_path = Path(self.ws.root) / "abs_study.pdf"
        make_pdf(
            pdf_path,
            "Abstract\n"
            "Sleep spindles uniquely predicted overnight consolidation gains of thirty percent.\n\n"
            "1 Introduction\n"
            "Memory consolidation has been studied extensively across behavioral paradigms and EEG trials.\n\n"
            "2 Results\n"
            "Participants in the sleep group recalled significantly more word pairs than awake controls.",
        )
        paper = ingest.ingest_pdf(self.ws, pdf_path, title="Abstract Study", actor="human")
        abs_quote = knowledge.add_quote(
            self.ws,
            paper["id"],
            "Sleep spindles uniquely predicted overnight consolidation gains of thirty percent.",
            page=1,
            actor="human",
        )

        # Agent cannot cite a human-created abstract-only quote in comparisons
        with self.assertRaisesRegex(ValueError, "Abstract"):
            self._agent(self.replay, capability="Spindles", value="yes", evidence=[{"id": abs_quote["id"]}])

        # Human CAN cite it directly
        comparisons.add_candidate(self.ws, self.rq, self.replay)
        comparisons.add_capability(self.ws, self.rq, "explanation", "Spindles")
        tbl = self._table()
        row_id = tbl["candidates"][0]["id"]
        col_id = tbl["capabilities"][0]["id"]
        comparisons.set_cell(self.ws, row_id, col_id, "yes", evidence=[{"id": abs_quote["id"]}])
        self.assertEqual(self._cell()["value"], "yes")

        # Same-second rename + recreate capability avoids short_id collision
        with mock.patch("litkit.models.common.now_iso", return_value="2026-06-01T12:00:00Z"), mock.patch.object(
            comparisons, "now_iso", return_value="2026-06-01T12:00:00Z"
        ):
            c1 = self._agent(self.replay, capability="Speed", value="yes", evidence=[{"id": self.fn_doe}])["column_id"]
            comparisons.update_capability(self.ws, c1, {"name": "Latency"})
            c2 = self._agent(self.replay, capability="Speed", value="yes", evidence=[{"id": self.fn_doe}])["column_id"]
        self.assertNotEqual(c1, c2)

        # delete_comparison_rows cleans orphaned compare_cell proposals as well
        prop = self._agent(self.replay, capability="Spindles", value="partly", evidence=[{"id": self.fn_doe}], note="Update")
        self.assertTrue(prop["proposed"])
        with self.ws.db.transaction(actor="human", tool="test_del_cmp") as tx:
            deleted = comparisons.delete_comparison_rows(tx, self.rq)
        self.assertEqual(deleted["candidates"], 1)
        self.assertEqual(
            self.ws.db.conn.execute("SELECT COUNT(*) FROM proposals WHERE id = ?", (prop["proposal_id"],)).fetchone()[0],
            0,
        )


if __name__ == "__main__":
    unittest.main()

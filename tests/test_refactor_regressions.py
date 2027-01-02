"""Targeted regression tests for refactoring fixes, invariants, and modularized seams."""
from __future__ import annotations

import asyncio
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from litkit import hub as hub_mod, mcp_proxy
from litkit.api import _agent_policy, _mcp_handlers, agent_app
from litkit.db import AuthorityError, require_quote_writable
from litkit.services import (
    Workspace,
    _citation_parser,
    _pdf_extract,
    _proposal_handlers,
    citations,
    coding,
    inbox,
    ingest,
    knowledge,
    methods,
    notes_chats,
    proposals,
    reviews,
    search,
    sources,
    synthesis,
)
from tests._pdf_helpers import make_pdf


class TestBackendRefactorRegressions(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.ws = Workspace(self.root)

    def tearDown(self) -> None:
        self.ws.close()
        self._tmp.cleanup()

    def _add_paper(self, slug: str = "alpha-2024", body: str = "Naps improved recall by 15 percent in trials.") -> dict:
        pdf = self.root / f"{slug}.pdf"
        make_pdf(pdf, [f"Title {slug}\n\n{body}"])
        return ingest.ingest_pdf(self.ws, pdf, title=f"Title {slug}", slug=slug, actor="human")

    def test_db_commit_listeners_run_without_holding_db_lock(self) -> None:
        lock_free = []

        def _listener(_rev: int, _tables: set[str]) -> None:
            acquired = self.ws.db._lock.acquire(blocking=False)
            try:
                lock_free.append(acquired)
            finally:
                if acquired:
                    self.ws.db._lock.release()

        self.ws.db.add_commit_listener(_listener)
        sources.upsert_collection(self.ws, "LockCheck")
        self.assertEqual(lock_free, [True])

    def test_synthesized_model_grounding_enforced_across_update_unlink_and_quote_guard(self) -> None:
        src = self._add_paper("synth-paper", "First measured effect is strong. Second measured effect is consistent.")
        q1 = knowledge.add_quote(self.ws, src["id"], "First measured effect is strong.", page=1, actor="agent")
        q2 = knowledge.add_quote(self.ws, src["id"], "Second measured effect is consistent.", page=1, actor="agent")
        c1 = knowledge.create_item(self.ws, kind="finding", statement="Effect one is strong.", source_id=src["id"], quote_ids=[q1["id"]], actor="agent")
        c2 = knowledge.create_item(self.ws, kind="finding", statement="Effect two is consistent.", source_id=src["id"], quote_ids=[q2["id"]], actor="agent")

        # Synthesized model backed by 2 claims: unlinking 1 must fail for agent.
        mo = knowledge.create_item(
            self.ws,
            kind="model",
            model_type="explanation",
            synthesized=True,
            statement="Combined mechanism explains both effects.",
            supports=[c1["id"], c2["id"]],
            actor="agent",
        )
        with self.assertRaises(ValueError):
            knowledge.unlink_items(self.ws, mo["id"], "supports", c2["id"], actor="agent")

        # Model with 1 supporting claim cannot be promoted to synthesized=True by agent without a quote or >=2 claims.
        mo_single = knowledge.create_item(
            self.ws,
            kind="model",
            model_type="explanation",
            statement="Single-claim mechanism.",
            supports=[c1["id"]],
            actor="agent",
        )
        with self.assertRaises(ValueError):
            knowledge.update_item(self.ws, mo_single["id"], {"synthesized": True}, actor="agent")

        # Synthesized model grounded by 1 quote + 1 claim: deleting the sole quote must be refused for agents.
        mo_q = knowledge.create_item(
            self.ws,
            kind="model",
            model_type="explanation",
            synthesized=True,
            statement="Quote-grounded synthesized model.",
            quote_ids=[q1["id"]],
            supports=[c1["id"]],
            actor="agent",
        )
        with self.assertRaises(AuthorityError):
            require_quote_writable(self.ws.db.conn, q1["id"], "agent", for_delete=True)
        # Clearing quote_ids via update_item must also fail for agent when <2 supporting claims exist.
        with self.assertRaises(ValueError):
            knowledge.update_item(self.ws, mo_q["id"], {}, quote_ids=[], actor="agent")

    def test_transient_pdf_pool_timeout_does_not_poison_inbox_or_page_labels(self) -> None:
        pdf = self.ws.inbox_dir / "transient.pdf"
        self.ws.inbox_dir.mkdir(parents=True, exist_ok=True)
        make_pdf(pdf, ["Transient Test Paper\n\nBody text here."])

        with mock.patch.object(ingest, "_run_pdf_worker", side_effect=TimeoutError("PDF worker pool busy")):
            items = inbox.list_inbox(self.ws, include_manuscripts=False)
        self.assertEqual(len(items), 1)
        self.assertTrue(items[0]["unreadable"])
        receipt_path = inbox._receipt_path(self.ws, pdf)
        if receipt_path.exists():
            receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
            self.assertNotIn("unreadable", receipt)

        # Next call without TimeoutError must succeed cleanly (not stuck in cache or receipt).
        items2 = inbox.list_inbox(self.ws, include_manuscripts=False)
        self.assertEqual(len(items2), 1)
        self.assertFalse(items2[0]["unreadable"])

        # Same for ensure_source_page_labels: TimeoutError leaves page_labels_json NULL for retry.
        src = self._add_paper("lbl-paper", "Page one content.")
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.conn.execute("UPDATE sources SET page_labels_json = NULL WHERE id = ?", (src["id"],))
        with mock.patch.object(ingest, "_run_pdf_worker", side_effect=TimeoutError("PDF worker pool busy")):
            _pdf_extract.ensure_source_page_labels(self.ws, src["id"])
        row = self.ws.db.conn.execute("SELECT page_labels_json FROM sources WHERE id = ?", (src["id"],)).fetchone()
        self.assertIsNone(row["page_labels_json"])

    def test_citation_reference_issue_count_matches_unverified_quote_mismatch(self) -> None:
        self._add_paper("smith-2020", "Original study observed modest gains across groups.")
        dos = ingest.create_manuscript_dossier(self.ws, "Draft MS", slug="draft-ms", actor="human")
        ms_body = self.root / "ms.md"
        ms_body.write_text(
            '# Introduction\n\nSmith (2020) wrote "completely fabricated direct quote text here" in their study.\n\n'
            "## References\n\nSmith, A. (2020). Title smith-2020.\n",
            encoding="utf-8",
        )
        ingest.attach_manuscript_body(self.ws, dos["source"]["id"], ms_body, actor="human")
        inv = citations.list_manuscript_citations(self.ws, dos["source"]["id"])
        self.assertEqual(inv["summary"]["quote_mismatches"], 1)
        self.assertEqual(inv["summary"]["issue_occurrences"], 1)
        self.assertEqual(inv["references"][0]["issue_count"], 1)

    def test_attach_manuscript_body_preserves_checked_quality_finding_using_quote_field(self) -> None:
        dos = ingest.create_manuscript_dossier(self.ws, "Quality MS", slug="quality-ms", actor="human")
        ms_id = dos["source"]["id"]
        ev_id = reviews.get_evaluation(self.ws, ms_id)["evaluation"]["id"]
        v1 = self.root / "v1.md"
        v1.write_text("# Methods\n\nThe sample size was justified by power analysis.\n", encoding="utf-8")
        ingest.attach_manuscript_body(self.ws, ms_id, v1, actor="human", scan_citations=False)

        finding = reviews.record_eval_finding(
            self.ws,
            ev_id,
            category="quality",
            verdict_kind="note",
            payload={"quote": "The sample size was justified by power analysis."},
            actor="human",
        )
        self.assertEqual(finding["check_state"], "checked")

        v2 = self.root / "v2.md"
        v2.write_text("# Methods\n\nThe sample size was justified by power analysis.\n\nAdded discussion paragraph.\n", encoding="utf-8")
        ingest.attach_manuscript_body(self.ws, ms_id, v2, actor="human", scan_citations=False)

        row = self.ws.db.conn.execute("SELECT check_state FROM evaluation_findings WHERE id = ?", (finding["id"],)).fetchone()
        self.assertEqual(row["check_state"], "checked")

    def test_patch_viz_validates_scope_manuscript_ids(self) -> None:
        src = self._add_paper("viz-paper", "Some study text.")
        spec = {"kind": "graph", "title": "Base", "nodes": [{"id": "n1", "label": "A"}], "edges": []}
        synthesis.save_viz(self.ws, "res-viz", title="Base", spec=spec, actor="human")
        with self.assertRaises(ValueError):
            synthesis.patch_viz(
                self.ws,
                "res-viz",
                patch={"title": "Updated"},
                scope={"manuscript_ids": [src["id"]]},
                actor="human",
            )

        dos = ingest.create_manuscript_dossier(self.ws, "Grading MS", slug="grading-ms", actor="human")
        synthesis.save_viz(
            self.ws,
            "grad-viz",
            title="Grad",
            spec=spec,
            viz_scope="grading",
            source_id=dos["source"]["id"],
            actor="human",
        )
        with self.assertRaises(ValueError):
            synthesis.patch_viz(
                self.ws,
                "grad-viz",
                patch={"title": "Grad 2"},
                scope={"manuscript_ids": [src["id"]]},
                actor="human",
            )

    def test_resolve_scope_handles_bare_string_and_method_update_guards_none(self) -> None:
        src = self._add_paper("scope-paper", "Method Alpha was evaluated carefully.")
        self.assertEqual(search.resolve_scope(self.ws, {"sources": src["id"]}), [src["id"]])

        q = knowledge.add_quote(self.ws, src["id"], "Method Alpha was evaluated carefully.", page=1, actor="human")
        m = methods.add_method(self.ws, src["id"], q["id"], name="Method Alpha", actor="human")
        with self.assertRaises(ValueError):
            methods.update_method(self.ws, m["id"], {"name": None})
        updated = methods.update_method(self.ws, m["id"], {"aliases": None})
        self.assertEqual(updated["aliases"], [])

    def test_agent_paper_rq_reupdate_resets_expired_and_note_marks_reject_remote(self) -> None:
        src = self._add_paper("rq-paper", "We investigate how sleep affects retention.")
        q = knowledge.add_quote(self.ws, src["id"], "We investigate how sleep affects retention.", page=1, actor="agent")
        pq = sources.add_paper_rq(self.ws, src["id"], "How does sleep affect retention?", quote_id=q["id"], actor="agent")
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("source_paper_rqs", {"id": pq["id"]}, {"check_state": "expired", "check_sig": "old"})
        refreshed = sources.add_paper_rq(self.ws, src["id"], "How does sleep affect retention?", quote_id=q["id"], actor="agent")
        self.assertEqual(refreshed["check_state"], "unchecked")
        self.assertIsNone(refreshed["check_sig"])

        note = notes_chats.upsert_note(self.ws, "mark-note", title="Mark Note", body_md="A sentence here.", actor="human")
        with self.assertRaises(ValueError):
            notes_chats.set_note_marks(self.ws, note["id"], [{"kind": "gap", "sentence": "A sentence here.", "note": "![x](https://evil.test/p.png)"}])

    def test_hub_forget_cancels_settle_timer_and_settle_permission_emits_done(self) -> None:
        oc = mock.MagicMock()
        h = hub_mod.Hub(oc)
        h.SETTLE = 0.05
        q = h.listen("root-1")
        h._dispatch({"type": "session.created", "data": {"id": "child-1", "parentID": "root-1", "agent": "extractor"}})
        h._dispatch({"type": "session.execution.ended", "data": {"sessionID": "child-1", "outcome": "completed"}})
        h.forget("root-1")
        time.sleep(0.12)
        self.assertNotIn("root-1", h.backlog)
        h.unlisten("root-1", q)

        q2 = h.listen("root-2")
        h._dispatch({"type": "permission.asked", "data": {"id": "per_1", "sessionID": "root-2", "action": "bash", "resources": ["*"]}})
        h.settle_permission("per_1")
        events = []
        while not q2.empty():
            events.append(q2.get_nowait())
        self.assertTrue(any(ev.get("t") == "permission-done" and ev.get("id") == "per_1" for ev in events))
        h.close()

    def test_mcp_proxy_rejects_non_object_arguments(self) -> None:
        res, err = mcp_proxy.handle_message(
            {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "search", "arguments": ["bad"]}},
            base_url="http://127.0.0.1:8766",
            token="tok",
        )
        self.assertIsNone(res)
        self.assertEqual(err["code"], -32602)

    def test_filter_code_style_scope_excludes_rejected_subtrees_and_split_exports(self) -> None:
        src = self._add_paper("code-paper", "Participants reported clear improvements.")
        q = knowledge.add_quote(self.ws, src["id"], "Participants reported clear improvements.", page=1, actor="human")
        cb = coding.create_codebook(self.ws, "Themes", slug="themes", actor="human")
        parent = coding.add_code_node(self.ws, cb["id"], "Parent", actor="agent")
        child = coding.add_code_node(self.ws, cb["id"], "Child", parent_id=parent["id"], actor="agent")
        coding.assign_code(self.ws, cb["id"], q["id"], child["id"], actor="agent")
        coding.check_code_node(self.ws, parent["id"], "reject", note="not relevant", actor="human")

        sg = coding.style_guide(self.ws, cb["id"])
        filtered = _agent_policy.filter_code_style_scope(self.ws, sg, {src["id"]})
        counts = {c["id"]: c["count"] for c in filtered["codes"]}
        self.assertEqual(counts.get(child["id"], 0), 0)

        # Verify modularized seams preserve public/private exports cleanly.
        self.assertIs(citations._parse_bibliography, _citation_parser._parse_bibliography)
        self.assertIs(proposals._PROPOSAL_HANDLERS, _proposal_handlers._PROPOSAL_HANDLERS)
        self.assertTrue(callable(_mcp_handlers._build_tool_handlers))
        self.assertTrue(callable(agent_app.create_agent_app))


if __name__ == "__main__":
    unittest.main()

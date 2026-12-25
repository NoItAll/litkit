"""Tests for PDF reference page labels, manual page offsets, and multi-LLM job model overrides."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

import pymupdf
from fastapi.testclient import TestClient

from litkit.api.agent_runner import AgentRunner
from litkit.api.events import EventBus
from litkit.api.human_app import create_human_app
from litkit.export import renderers
from litkit.services import coding, ingest, knowledge, reviews, sources
from litkit.services.workspace import Workspace


def _make_pdf(path: Path, page_texts: list[str], page_labels: list[dict] | None = None) -> Path:
    doc = pymupdf.open()
    for txt in page_texts:
        pg = doc.new_page()
        pg.insert_text((72, 72), txt)
    if page_labels:
        doc.set_page_labels(page_labels)
    doc.save(str(path))
    doc.close()
    return path


class PageLabelsTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.ws = Workspace(self.root)

    def tearDown(self) -> None:
        self.ws.close()
        self._tmp.cleanup()

    def test_ingest_extracts_embedded_pdf_page_labels(self) -> None:
        pdf = _make_pdf(
            self.root / "thesis.pdf",
            ["Title Page", "Table of Contents", "List of Figures", "Chapter 1 Introduction body text", "Chapter 2 Methods body text"],
            page_labels=[
                {"startpage": 0, "prefix": "", "style": "r", "firstpagenum": 1},
                {"startpage": 3, "prefix": "", "style": "D", "firstpagenum": 1},
            ],
        )
        src = ingest.ingest_pdf(self.ws, pdf, title="Sample Thesis", actor="human")
        self.assertEqual(src["pages"], 5)
        self.assertEqual(src["page_labels"], ["i", "ii", "iii", "1", "2"])
        self.assertEqual(src["pdf_page_labels"], ["i", "ii", "iii", "1", "2"])
        self.assertIsNone(src["page_offset"])
        self.assertEqual(sources.format_page_ref(4, src["page_labels"]), "p. 1")
        self.assertEqual(sources.format_page_ref(2, src["page_labels"]), "p. ii")

    def test_identity_labels_normalize_to_empty(self) -> None:
        pdf = _make_pdf(
            self.root / "plain.pdf",
            ["Page one", "Page two", "Page three"],
            page_labels=[{"startpage": 0, "prefix": "", "style": "D", "firstpagenum": 1}],
        )
        src = ingest.ingest_pdf(self.ws, pdf, title="Plain Paper", actor="human")
        self.assertEqual(src["page_labels"], [])
        self.assertEqual(src["pdf_page_labels"], [])

    def test_manual_page_offset_overrides_and_clears_cleanly(self) -> None:
        pdf = _make_pdf(
            self.root / "journal.pdf",
            ["Cover", "TOC", "Article starts here with empirical finding 42 percent.", "Second body page"],
        )
        src = ingest.ingest_pdf(self.ws, pdf, title="No Labels PDF", actor="human")
        self.assertEqual(src["page_labels"], [])

        # PDF page 3 = reference page 1 -> page_offset = -2
        updated = sources.update_meta(self.ws, src["id"], page_offset=-2, actor="human")
        self.assertEqual(updated["page_offset"], -2)
        self.assertEqual(updated["page_labels"], ["", "", "1", "2"])
        self.assertEqual(sources.format_page_ref(1, updated["page_labels"]), "PDF p. 1")
        self.assertEqual(sources.format_page_ref(3, updated["page_labels"]), "p. 1")

        # Export uses reference page label (including codebook export when quote has a stored technical locator)
        q = knowledge.add_quote(
            self.ws,
            src["id"],
            "Article starts here with empirical finding 42 percent.",
            locator="p. 3",
            page=3,
            actor="human",
        )
        bundle = renderers.export_single_quote(self.ws, q["id"])
        md = next(iter(bundle.files.values())).decode("utf-8")
        self.assertIn("p. 1;", md)
        self.assertNotIn("p. 3;", md)

        cb = coding.create_codebook(self.ws, "Ref Pages CB", actor="human")
        node = coding.add_code_node(self.ws, cb["id"], "Theme", actor="human")
        coding.assign_code(self.ws, cb["id"], q["id"], node["id"], actor="human")
        cb_md = next(iter(renderers.export_codebook(self.ws, cb["id"]).files.values())).decode("utf-8")
        self.assertIn("p. 1;", cb_md)
        self.assertNotIn("p. 3;", cb_md)

        # Positive offset (journal starting at p. 114 -> offset +113)
        journal = sources.update_meta(self.ws, src["id"], page_offset=113, actor="human")
        self.assertEqual(journal["page_labels"], ["114", "115", "116", "117"])

        # Clear manual offset restores empty/embedded labels
        cleared = sources.update_meta(self.ws, src["id"], clear_page_offset=True, actor="human")
        self.assertIsNone(cleared["page_offset"])
        self.assertEqual(cleared["page_labels"], [])

    def test_lazy_backfill_populates_existing_pdf_labels(self) -> None:
        pdf = _make_pdf(
            self.root / "legacy.pdf",
            ["TOC", "Body page one"],
            page_labels=[
                {"startpage": 0, "prefix": "", "style": "r", "firstpagenum": 1},
                {"startpage": 1, "prefix": "", "style": "D", "firstpagenum": 1},
            ],
        )
        src = ingest.ingest_pdf(self.ws, pdf, title="Legacy Paper", actor="human")
        # Simulate pre-v8 row with NULL page_labels_json
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.conn.execute("UPDATE sources SET page_labels_json = NULL WHERE id = ?", (src["id"],))
        self.assertEqual(sources.get_source(self.ws, src["id"])["page_labels"], [])

        ingest.ensure_source_page_labels(self.ws, src["id"])
        backfilled = sources.get_source(self.ws, src["id"])
        self.assertEqual(backfilled["page_labels"], ["i", "1"])

    def test_manuscript_body_page_labels_and_evaluation_export(self) -> None:
        pdf = _make_pdf(
            self.root / "ms.pdf",
            ["Cover", "Contents", "Body claim on reference page one."],
            page_labels=[
                {"startpage": 0, "prefix": "", "style": "r", "firstpagenum": 1},
                {"startpage": 2, "prefix": "", "style": "D", "firstpagenum": 1},
            ],
        )
        dos = ingest.create_manuscript_dossier(self.ws, "Student Thesis", doc_type="thesis", actor="human")
        ms = ingest.attach_manuscript_body(self.ws, dos["source"]["id"], pdf, actor="human")
        self.assertEqual(ms["page_labels"], ["i", "ii", "1"])

        ev_id = dos["evaluation_id"]
        f = reviews.record_eval_finding(
            self.ws,
            ev_id,
            category="quality",
            verdict_kind="comment",
            payload={"page": 3, "quote": "Body claim on reference page one."},
            ai_comment="Clear framing",
            actor="human",
        )
        self.assertEqual(f["check_state"], "checked")
        rep = renderers.export_evaluation(self.ws, ev_id)
        md = next(iter(rep.files.values())).decode("utf-8")
        self.assertIn("- p. 1 ·", md)

    def test_api_meta_patch_sets_and_clears_page_offset(self) -> None:
        pdf = _make_pdf(self.root / "api.pdf", ["Front", "Body"])
        src = ingest.ingest_pdf(self.ws, pdf, title="API Paper", actor="human")
        app = create_human_app(self.ws, token="tok-test")
        client = TestClient(app, base_url="http://127.0.0.1:8765")
        client.get("/?token=tok-test", follow_redirects=False)
        hdrs = {"X-Litdesk": "1"}

        r1 = client.patch(f"/api/sources/{src['id']}/meta", json={"page_offset": -1}, headers=hdrs)
        self.assertEqual(r1.status_code, 200, r1.text)
        self.assertEqual(r1.json()["page_labels"], ["", "1"])

        r2 = client.patch(f"/api/sources/{src['id']}/meta", json={"clear_page_offset": True}, headers=hdrs)
        self.assertEqual(r2.status_code, 200, r2.text)
        self.assertIsNone(r2.json()["page_offset"])
        self.assertEqual(r2.json()["page_labels"], [])


class MultiModelJobTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.ws = Workspace(self.root)

    def tearDown(self) -> None:
        self.ws.close()
        self._tmp.cleanup()

    def _make_runner(self) -> tuple[AgentRunner, mock.MagicMock]:
        oc = mock.MagicMock()
        oc.url = "http://127.0.0.1:4096"
        oc.model = "anthropic/default"
        sid_counter = {"n": 0}

        def _create_session(*_args, **_kwargs) -> str:
            sid_counter["n"] += 1
            return f"ses_{sid_counter['n']}"

        oc.create_session.side_effect = _create_session
        runner = AgentRunner(self.ws, EventBus(), oc=oc)
        runner.hub.set_model_policy = mock.MagicMock()
        runner.hub.listen = mock.MagicMock(return_value=mock.MagicMock())
        return runner, oc

    def test_explicit_model_overrides_small_model_on_read_and_allows_distinct_models(self) -> None:
        runner, oc = self._make_runner()
        runner.update_settings({"default_model": "anthropic/main", "small_model": "anthropic/small"})

        # Prevent background worker from finishing immediately so running-job dedup can be tested
        with mock.patch("litkit.api.agent_runner.require_sandbox"), mock.patch("threading.Thread") as th_cls:
            th_cls.return_value.start = mock.MagicMock()

            # 1. Default /read uses small_model for extractor and records small_model
            j_default = runner.start_job(cmd="read", text="paper-a --only findings")
            self.assertFalse(j_default.get("already_running", False))
            self.assertEqual(j_default["model"], "anthropic/small")
            runner.hub.set_model_policy.assert_called_with(j_default["session_id"], agents={"extractor": "anthropic/small"})

            # 1b. Explicitly picking default_model while default /read (on small_model) is running is NOT deduplicated
            runner.hub.set_model_policy.reset_mock()
            j_main = runner.start_job(cmd="read", text="paper-a --only findings", model="anthropic/main")
            self.assertFalse(j_main.get("already_running", False))
            self.assertNotEqual(j_main["id"], j_default["id"])
            self.assertEqual(j_main["model"], "anthropic/main")
            runner.hub.set_model_policy.assert_called_with(j_main["session_id"], agents={"extractor": "anthropic/main"})

            # 1c. Explicitly picking small_model while default /read (on small_model) is running IS deduplicated
            j_small_dup = runner.start_job(cmd="read", text="paper-a --only findings", model="anthropic/small")
            self.assertTrue(j_small_dup.get("already_running", False))
            self.assertEqual(j_small_dup["id"], j_default["id"])

            # 2. Same /read with explicit second LLM overrides extractor to that model AND is not deduplicated
            runner.hub.set_model_policy.reset_mock()
            j_alt = runner.start_job(cmd="read", text="paper-a --only findings", model="openai/gpt-5")
            self.assertFalse(j_alt.get("already_running", False))
            self.assertNotEqual(j_alt["id"], j_default["id"])
            self.assertEqual(j_alt["model"], "openai/gpt-5")
            runner.hub.set_model_policy.assert_called_with(j_alt["session_id"], agents={"extractor": "openai/gpt-5"})

            # 3. Same /read with the SAME explicit model IS deduplicated while still running
            j_dup = runner.start_job(cmd="read", text="paper-a --only findings", model="openai/gpt-5")
            self.assertTrue(j_dup.get("already_running", False))
            self.assertEqual(j_dup["id"], j_alt["id"])

            # 4. /code with two distinct models creates two separate jobs
            j_code1 = runner.start_job(cmd="code", text="cb-1 --mode deductive --source p1", model="anthropic/main")
            j_code2 = runner.start_job(cmd="code", text="cb-1 --mode deductive --source p1", model="openai/gpt-5")
            self.assertNotEqual(j_code1["id"], j_code2["id"])
            self.assertEqual(j_code1["model"], "anthropic/main")
            self.assertEqual(j_code2["model"], "openai/gpt-5")

            # 5. /read --full stays on small_model (secondary LLM) while /verify uses primary model
            runner.hub.set_model_policy.reset_mock()
            j_full = runner.start_job(cmd="read", text="paper-b --only findings --full")
            self.assertEqual(j_full["model"], "anthropic/small")
            runner.hub.set_model_policy.assert_called_with(j_full["session_id"], agents={"extractor": "anthropic/small"})

            j_verify = runner.start_job(cmd="verify", text="paper-b")
            self.assertEqual(j_verify["model"], "anthropic/main")

    def test_per_chat_secondary_llm_persists_and_overrides_full_source_brief_model(self) -> None:
        pdf = _make_pdf(self.root / "brief.pdf", ["Study text about neural scaling laws and dataset efficiency."])
        src = ingest.ingest_pdf(self.ws, pdf, title="Scaling Study", actor="human")
        app = create_human_app(self.ws, token="tok-chat-sm")
        client = TestClient(app, base_url="http://127.0.0.1:8765")
        client.get("/?token=tok-chat-sm", follow_redirects=False)
        hdrs = {"X-Litdesk": "1"}

        # Create reader chat and configure scope.small_model via PATCH
        cr = client.post("/api/chats", json={"kind": "reader", "source_id": src["id"], "title": "Reader"}, headers=hdrs)
        self.assertEqual(cr.status_code, 200, cr.text)
        chat_id = cr.json()["id"]

        p1 = client.patch(f"/api/chats/{chat_id}", json={"scope": {"small_model": "openai/gpt-4o-mini"}}, headers=hdrs)
        self.assertEqual(p1.status_code, 200, p1.text)
        self.assertEqual(p1.json()["scope"].get("small_model"), "openai/gpt-4o-mini")

        # Invalid model spec and non-string values are rejected (preserving remote-Ollama guard)
        p_bad = client.patch(f"/api/chats/{chat_id}", json={"scope": {"small_model": "bad model spec!"}}, headers=hdrs)
        self.assertEqual(p_bad.status_code, 400)
        p_list = client.patch(f"/api/chats/{chat_id}", json={"scope": {"small_model": ["ollama/llama3:cloud"]}}, headers=hdrs)
        self.assertEqual(p_list.status_code, 400)

        # Invalid small_model on a synth chat turn is also rejected
        cr_syn = client.post("/api/chats", json={"kind": "synth", "title": "Synth"}, headers=hdrs)
        self.assertEqual(cr_syn.status_code, 200, cr_syn.text)
        with mock.patch("litkit.api.agent_runner.require_sandbox"):
            t_bad = client.post(
                f"/api/chats/{cr_syn.json()['id']}/turn",
                json={"content": "hello", "small_model": "bad model spec!"},
                headers=hdrs,
            )
        self.assertEqual(t_bad.status_code, 400)

        # Empty string clears per-chat small_model override
        p_clr = client.patch(f"/api/chats/{chat_id}", json={"scope": {"small_model": ""}}, headers=hdrs)
        self.assertEqual(p_clr.status_code, 200, p_clr.text)
        self.assertNotIn("small_model", p_clr.json()["scope"])

        # _build_full_source_extract_block prefers per-chat override over workspace small_model
        runner, _ = self._make_runner()
        runner.update_settings({"default_model": "anthropic/main", "small_model": "anthropic/small"})
        captured: list[str | None] = []

        def _fake_extract(**kwargs):
            captured.append(kwargs.get("model"))
            return "Brief summary.", {"tool": "small-reader", "status": "completed", "title": "ok"}

        with mock.patch.object(runner, "_extract_full_source_with_small_llm", side_effect=_fake_extract):
            runner._build_full_source_extract_block(
                chat_id=chat_id,
                src=src,
                question="What did they find?",
                settings=runner.get_settings(),
                effective_model="anthropic/main",
                small_model_override="openai/gpt-4o-mini",
                pre_tools=[],
            )
            runner._build_full_source_extract_block(
                chat_id=chat_id,
                src=src,
                question="What did they find?",
                settings=runner.get_settings(),
                effective_model="anthropic/main",
                small_model_override=None,
                pre_tools=[],
            )
        self.assertEqual(captured, ["openai/gpt-4o-mini", "anthropic/small"])


if __name__ == "__main__":
    unittest.main()

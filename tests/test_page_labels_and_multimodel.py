"""Tests for PDF reference page labels, manual page offsets, and multi-LLM job model overrides."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests._pdf_helpers import make_pdf
from tests.asgi_client import TestClient

from litkit.api.agent_runner import AgentRunner
from litkit.api.events import EventBus
from litkit.api.human_app import create_human_app
from litkit.export import renderers
from litkit.services import coding, ingest, knowledge, reviews, sources
from litkit.services.workspace import Workspace


def _make_pdf(path: Path, page_texts: list[str], page_labels: list[dict] | None = None) -> Path:
    return make_pdf(path, page_texts, page_labels=page_labels)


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

            # 6. ALL /read variants (--for, --only critique, slug containing "-critique") default to small_model,
            #    while explicit primary model overrides still work
            runner.hub.set_model_policy.reset_mock()
            j_for = runner.start_job(cmd="read", text="paper-c --for rq-12345678")
            self.assertEqual(j_for["model"], "anthropic/small")
            runner.hub.set_model_policy.assert_called_with(j_for["session_id"], agents={"extractor": "anthropic/small"})

            runner.hub.set_model_policy.reset_mock()
            j_crit = runner.start_job(cmd="read", text="paper-c --only critique")
            self.assertEqual(j_crit["model"], "anthropic/small")
            runner.hub.set_model_policy.assert_called_with(j_crit["session_id"], agents={"extractor": "anthropic/small"})

            runner.hub.set_model_policy.reset_mock()
            j_crit_primary = runner.start_job(cmd="read", text="paper-c --only critique", model="anthropic/main")
            self.assertEqual(j_crit_primary["model"], "anthropic/main")
            runner.hub.set_model_policy.assert_called_with(j_crit_primary["session_id"], agents={"extractor": "anthropic/main"})

            runner.hub.set_model_policy.reset_mock()
            j_for_primary = runner.start_job(cmd="read", text="paper-c --for rq-12345678", model="anthropic/main")
            self.assertEqual(j_for_primary["model"], "anthropic/main")
            runner.hub.set_model_policy.assert_called_with(j_for_primary["session_id"], agents={"extractor": "anthropic/main"})

            runner.hub.set_model_policy.reset_mock()
            j_slug = runner.start_job(cmd="read", text="smith-2024-critique")
            self.assertEqual(j_slug["model"], "anthropic/small")
            runner.hub.set_model_policy.assert_called_with(j_slug["session_id"], agents={"extractor": "anthropic/small"})

            # 7. BE-H2: /verify --manuscript uses verifier_model when no explicit model is given,
            #    explicit model still overrides it, and /verify forwards verifier_model & second_reader_model alongside small_model
            runner.update_settings({
                "default_model": "anthropic/main",
                "small_model": "anthropic/small",
                "verifier_model": "openai/verifier-1",
                "second_reader_model": "openai/second-1",
            })
            runner.hub.set_model_policy.reset_mock()
            oc.create_session.reset_mock()
            j_ms_ver = runner.start_job(cmd="verify", text="--manuscript ms-1 --only citations")
            self.assertEqual(j_ms_ver["model"], "openai/verifier-1")
            self.assertEqual(oc.create_session.call_args.kwargs.get("model"), "openai/verifier-1")
            runner.hub.set_model_policy.assert_called_with(
                j_ms_ver["session_id"],
                agents={
                    "verifier": "openai/verifier-1",
                    "point-checker": "openai/verifier-1",
                    "second-reader": "openai/second-1",
                    "blind-auditor": "openai/second-1",
                },
            )

            oc.create_session.reset_mock()
            j_ms_exp = runner.start_job(cmd="verify", text="--manuscript ms-1 --only citations", model="anthropic/custom")
            self.assertEqual(j_ms_exp["model"], "anthropic/custom")
            self.assertEqual(oc.create_session.call_args.kwargs.get("model"), "anthropic/custom")

            # When verifier_model is unset, /verify --manuscript defaults to Secondary LLM (small_model) like /read
            runner.update_settings({"verifier_model": ""})
            oc.create_session.reset_mock()
            j_ms_sec = runner.start_job(cmd="verify", text="--manuscript ms-1 --only quality,results --full")
            self.assertEqual(j_ms_sec["model"], "anthropic/small")
            self.assertEqual(oc.create_session.call_args.kwargs.get("model"), "anthropic/small")
            runner.update_settings({"verifier_model": "openai/verifier-1"})

            runner.hub.set_model_policy.reset_mock()
            oc.create_session.reset_mock()
            j_ver_std = runner.start_job(cmd="verify", text="paper-d")
            self.assertEqual(j_ver_std["model"], "anthropic/main")
            self.assertEqual(oc.create_session.call_args.kwargs.get("model"), "anthropic/main")
            runner.hub.set_model_policy.assert_called_with(
                j_ver_std["session_id"],
                agents={
                    "verifier": "openai/verifier-1",
                    "point-checker": "openai/verifier-1",
                    "second-reader": "openai/second-1",
                    "blind-auditor": "openai/second-1",
                },
            )

    def test_per_chat_secondary_llm_persists_and_overrides_full_source_brief_model(self) -> None:
        import json
        import queue as _q

        pdf = _make_pdf(self.root / "brief.pdf", ["Study text about neural scaling laws and dataset efficiency."])
        src = ingest.ingest_pdf(self.ws, pdf, title="Scaling Study", actor="human")
        ms_pdf = _make_pdf(self.root / "ms_brief.pdf", ["Manuscript draft evaluating neural scaling laws in section 2."])
        dos = ingest.create_manuscript_dossier(self.ws, "Scaling Draft", doc_type="manuscript", actor="human")
        ms = ingest.attach_manuscript_body(self.ws, dos["source"]["id"], ms_pdf, actor="human")

        app = create_human_app(self.ws, token="tok-chat-sm")
        client = TestClient(app, base_url="http://127.0.0.1:8765")
        client.get("/?token=tok-chat-sm", follow_redirects=False)
        hdrs = {"X-Litdesk": "1"}

        # Malformed specs rejected on POST /api/chats (_clean_chat_scope); remote-cloud Ollama specs accepted
        for bad_spec in ("no-slash-model", "ollama/bad model", "bad model spec!"):
            r_cr_bad = client.post(
                "/api/chats",
                json={"kind": "reader", "source_id": src["id"], "title": "Bad", "scope": {"small_model": bad_spec}},
                headers=hdrs,
            )
            self.assertEqual(r_cr_bad.status_code, 400, f"POST /api/chats should reject {bad_spec!r}")
        for ok_cloud in ("ollama/llama3:cloud", "ollama/hf.co/org/model"):
            r_cr_ok = client.post(
                "/api/chats",
                json={"kind": "reader", "source_id": src["id"], "title": f"Cloud {ok_cloud}", "scope": {"small_model": ok_cloud}},
                headers=hdrs,
            )
            self.assertEqual(r_cr_ok.status_code, 200, f"POST /api/chats should accept {ok_cloud!r}: {r_cr_ok.text}")
            self.assertEqual(r_cr_ok.json()["scope"].get("small_model"), ok_cloud)

        # Create reader chat and configure scope.small_model via PATCH
        cr = client.post("/api/chats", json={"kind": "reader", "source_id": src["id"], "title": "Reader"}, headers=hdrs)
        self.assertEqual(cr.status_code, 200, cr.text)
        chat_id = cr.json()["id"]

        p1 = client.patch(f"/api/chats/{chat_id}", json={"scope": {"small_model": "openai/gpt-4o-mini"}}, headers=hdrs)
        self.assertEqual(p1.status_code, 200, p1.text)
        self.assertEqual(p1.json()["scope"].get("small_model"), "openai/gpt-4o-mini")

        # Malformed specs and non-string values rejected on PATCH /api/chats/{id}; remote-cloud Ollama specs accepted
        for bad_val in ("no-slash-model", "ollama/bad model", "bad model spec!", ["ollama/llama3:cloud"]):
            p_bad = client.patch(f"/api/chats/{chat_id}", json={"scope": {"small_model": bad_val}}, headers=hdrs)
            self.assertEqual(p_bad.status_code, 400, f"PATCH /api/chats should reject {bad_val!r}")
        for ok_cloud in ("ollama/llama3:cloud", "ollama/hf.co/org/model"):
            p_ok = client.patch(f"/api/chats/{chat_id}", json={"scope": {"small_model": ok_cloud}}, headers=hdrs)
            self.assertEqual(p_ok.status_code, 200, f"PATCH /api/chats should accept {ok_cloud!r}: {p_ok.text}")
            self.assertEqual(p_ok.json()["scope"].get("small_model"), ok_cloud)

        # Malformed specs rejected on POST /api/chats/{id}/turn
        cr_syn = client.post("/api/chats", json={"kind": "synth", "title": "Synth"}, headers=hdrs)
        self.assertEqual(cr_syn.status_code, 200, cr_syn.text)
        with mock.patch("litkit.api.agent_runner.require_sandbox"):
            for target_cid in (chat_id, cr_syn.json()["id"]):
                for bad_spec in ("no-slash-model", "ollama/bad model", "bad model spec!"):
                    t_bad = client.post(
                        f"/api/chats/{target_cid}/turn",
                        json={"content": "hello", "small_model": bad_spec},
                        headers=hdrs,
                    )
                    self.assertEqual(t_bad.status_code, 400, f"turn on {target_cid} should reject {bad_spec!r}")

        # Empty string clears per-chat small_model override via PATCH
        p_clr = client.patch(f"/api/chats/{chat_id}", json={"scope": {"small_model": ""}}, headers=hdrs)
        self.assertEqual(p_clr.status_code, 200, p_clr.text)
        self.assertNotIn("small_model", p_clr.json()["scope"])

        # End-to-end chat_turn(..., full_source=True) for both reader & manuscript chats:
        # persisted scope.small_model -> per-turn override -> "" clearing back to workspace small_model -> corrupt legacy scope_json fallback
        runner, oc = self._make_runner()
        runner.update_settings({"default_model": "anthropic/main", "small_model": "anthropic/small"})
        helper_models: list[str | None] = []
        sid_n = [0]

        def _mk_session(title: str, **kw: object) -> str:
            sid_n[0] += 1
            if kw.get("agent") == "helper" and title.startswith("read-extract"):
                helper_models.append(kw.get("model") if isinstance(kw.get("model"), str) else None)
            return f"ses-turn-{sid_n[0]}"

        def _fresh_queue(_sid: str) -> _q.Queue[dict[str, object]]:
            ev_q: _q.Queue[dict[str, object]] = _q.Queue()
            ev_q.put({"t": "idle"})
            return ev_q

        oc.create_session.side_effect = _mk_session
        oc.prompt.return_value = None
        oc.messages.return_value = [{"type": "assistant", "content": [{"type": "text", "text": "Brief or answer."}]}]
        runner.hub.listen.side_effect = _fresh_queue

        cr_ms = client.post(
            "/api/chats",
            json={"kind": "manuscript", "source_id": ms["id"], "title": "Grading", "scope": {"small_model": "openai/ms-persisted"}},
            headers=hdrs,
        )
        self.assertEqual(cr_ms.status_code, 200, cr_ms.text)
        ms_chat_id = cr_ms.json()["id"]

        # Persist scope.small_model on reader chat
        p_set = client.patch(f"/api/chats/{chat_id}", json={"scope": {"small_model": "openai/reader-persisted"}}, headers=hdrs)
        self.assertEqual(p_set.status_code, 200, p_set.text)

        with mock.patch("litkit.api.agent_runner.require_sandbox"):
            for cid, persisted_m, override_m in (
                (chat_id, "openai/reader-persisted", "openai/reader-override"),
                (ms_chat_id, "openai/ms-persisted", "openai/ms-override"),
            ):
                helper_models.clear()
                # 1. Uses persisted scope.small_model when small_model is omitted
                runner.chat_turn(cid, content="Q1: summarize methods?", full_source=True)
                self.assertEqual(helper_models[-1], persisted_m)

                # 2. Per-turn override takes effect and persists to scope_json
                runner.chat_turn(cid, content="Q2: summarize results?", full_source=True, small_model=override_m)
                self.assertEqual(helper_models[-1], override_m)
                row_after_ov = self.ws.db.conn.execute("SELECT scope_json FROM chats WHERE id = ?", (cid,)).fetchone()
                self.assertEqual(json.loads(row_after_ov["scope_json"]).get("small_model"), override_m)

                # 3. small_model="" clears persisted override and falls back to workspace small_model
                runner.chat_turn(cid, content="Q3: summarize limits?", full_source=True, small_model="")
                self.assertEqual(helper_models[-1], "anthropic/small")
                row_after_clr = self.ws.db.conn.execute("SELECT scope_json FROM chats WHERE id = ?", (cid,)).fetchone()
                self.assertNotIn("small_model", json.loads(row_after_clr["scope_json"]))

                # 4. Corrupt legacy scope_json falls back gracefully to workspace small_model without failing turn
                with self.ws.db.transaction(actor="human", record_revision=False) as tx:
                    tx.update_row(
                        "chats",
                        {"id": cid},
                        {"scope_json": json.dumps({"small_model": "ollama/bad model"})},
                    )
                with self.assertLogs("litkit.api.agent_runner", "WARNING"):
                    runner.chat_turn(cid, content="Q4: corrupt legacy scope?", full_source=True)
                self.assertEqual(helper_models[-1], "anthropic/small")


if __name__ == "__main__":
    unittest.main()

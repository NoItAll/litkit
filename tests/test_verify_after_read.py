"""A finished `/read` job is followed by `/verify` on the claims it wrote."""
from __future__ import annotations

import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from litkit.api.agent_runner import AgentRunner
from litkit.api.events import EventBus
from litkit.db import record_session_parent, undo_session
from litkit.services import Workspace, ingest, knowledge, sources
from tests._pdf_helpers import make_pdf

LINES = ("Spacing improved retention by 25 percent.", "Older learners dropped out more often.")


class TestVerifyAfterRead(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.ws = Workspace(self.tmp / "ws")
        self.addCleanup(self.ws.close)
        self.commands: list[tuple[str, str]] = []
        self.session_models: list[tuple[str, str | None]] = []
        self.wrote: list[str] = []
        self.running: list[int] = []
        self.fail_verify = False
        oc = mock.MagicMock(url="http://127.0.0.1:4096", model="m/1")
        oc.create_session.side_effect = self._session
        oc.command.side_effect = self._command
        oc.messages.return_value = []
        self.runner = AgentRunner(self.ws, EventBus(), oc=oc)
        self.runner.hub = mock.MagicMock()
        self.runner.hub.listen.return_value.get.return_value = {"t": "idle"}
        patcher = mock.patch("litkit.api.agent_runner.require_sandbox")
        patcher.start()
        self.addCleanup(patcher.stop)

    def _session(self, title: str, **kw: object) -> str:
        if self.fail_verify and title.startswith("/verify"):
            raise RuntimeError("agent down")
        self.session_models.append((title, kw.get("model") if isinstance(kw.get("model"), str) else None))
        return f"s{len(self.ws.db.conn.execute('SELECT id FROM jobs').fetchall()) + 1}"

    def _command(self, sid: str, cmd: str, text: str) -> None:
        self.commands.append((cmd, text))
        if cmd == "verify":
            self.running.append(self.ws.db.conn.execute("SELECT COUNT(*) FROM jobs WHERE status = 'running' AND cmd = 'read'").fetchone()[0])
            time.sleep(0.1)
            if text.split()[0] in self.wrote:
                knowledge.add_objection(self.ws, text.split()[0], "verifier", "unsupported: wrong", session_id=f"{sid}-sub")
                record_session_parent(self.ws.db, f"{sid}-sub", sid)
        elif "nothing" not in text:
            record_session_parent(self.ws.db, f"{sid}-sub", sid)
            src = sources.get_source(self.ws, text.split()[0])["id"]
            for line in LINES:
                q = knowledge.add_quote(self.ws, src, line, page=1, actor="agent", session_id=f"{sid}-sub")
                item = knowledge.create_item(self.ws, kind="finding", statement=line, source_id=src, quote_ids=[q["id"]], actor="agent", session_id=f"{sid}-sub")
                self.wrote.append(item["id"])
            knowledge.create_item(self.ws, kind="question", statement=f"Open {sid}?", actor="agent", session_id=f"{sid}-sub")

    def _paper(self, name: str) -> str:
        path = make_pdf(self.tmp / f"{name}.pdf", "\n".join((name, *LINES)))
        return ingest.ingest_pdf(self.ws, path, title=name, actor="human")["id"]

    def _read(self, text: str) -> dict:
        job = self.runner.start_job(cmd="read", text=text)
        self._settle()
        return next(j for j in self.runner.list_jobs() if j["id"] == job["id"])

    def _settle(self) -> None:
        deadline = time.time() + 10
        while time.time() < deadline and (self.runner._extracting or self.ws.db.conn.execute("SELECT 1 FROM jobs WHERE status = 'running'").fetchone()):
            time.sleep(0.02)

    def test_only_the_claims_just_written_are_checked_and_undo_covers_the_warnings(self) -> None:
        src = self._paper("Alpha")
        self._command("old", "read", src)
        old, self.wrote[:], self.commands[:] = list(self.wrote), [], []
        with mock.patch(f"{__name__}.LINES", tuple(f"{t[:-1]}" for t in LINES)):
            job = self._read(src)
        self.assertEqual(self.commands, [("read", src), ("verify", " ".join(self.wrote))])
        self.assertFalse(set(old) & set(self.wrote))
        self.assertEqual([knowledge.get_item(self.ws, i)["effective_check_state"] for i in self.wrote], ["objection", "unchecked"])
        undo_session(self.ws.db, [job["session_id"]])
        with self.assertRaises(LookupError):
            knowledge.get_item(self.ws, self.wrote[0])

    def test_nothing_to_check_or_turned_off_starts_no_verify(self) -> None:
        src = self._paper("Alpha")
        self._read(f"{src} nothing")
        self.ws.update_settings({"verify_after_read": False})
        self._read(src)
        self.assertEqual([c for c, _ in self.commands], ["read", "read"])

    def test_a_failed_start_is_reported_on_the_read(self) -> None:
        self.fail_verify = True
        with self.assertLogs("litkit.api.agent_runner", "WARNING"):
            job = self._read(self._paper("Alpha"))
        self.assertEqual(job["status"], "done")
        self.assertIn("/verify could not start: agent down", job["output_md"])

    def test_extract_on_add_waits_for_the_check(self) -> None:
        self.ws.update_settings({"extract_on_add": True})
        self.ws.on_source_added = self.runner.extract_on_add
        self._paper("Alpha")
        self._paper("Beta")
        self._settle()
        self.assertEqual([c for c, _ in self.commands], ["read", "verify", "read", "verify"])

    def test_verify_after_read_uses_default_model_not_small_or_read_override(self) -> None:
        self.ws.update_settings({
            "default_model": "anthropic/main",
            "small_model": "anthropic/small",
        })
        src = self._paper("Alpha")

        # 1. Default /read runs on small_model, but post-read /verify uses default_model (NOT small_model)
        self.session_models.clear()
        self._read(src)
        verify_sessions = [(t, m) for t, m in self.session_models if t.startswith("/verify")]
        self.assertEqual(len(verify_sessions), 1)
        self.assertEqual(verify_sessions[0][1], "anthropic/main")
        verify_job = next(j for j in self.runner.list_jobs() if j["cmd"] == "verify")
        self.assertEqual(verify_job["model"], "anthropic/main")

        # 2. Explicit /read model override is NOT forwarded into post-read /verify (no self-verification)
        self.session_models.clear()
        with mock.patch(f"{__name__}.LINES", tuple(f"{t[:-1]}" for t in LINES)):
            job = self.runner.start_job(cmd="read", text=src, model="openai/fast-reader")
            self._settle()
        jobs_by_id = {j["id"]: j for j in self.runner.list_jobs()}
        self.assertEqual(jobs_by_id[job["id"]]["model"], "openai/fast-reader")
        verify_sessions2 = [(t, m) for t, m in self.session_models if t.startswith("/verify")]
        self.assertEqual(len(verify_sessions2), 1)
        self.assertEqual(verify_sessions2[0][1], "anthropic/main")
        verify_jobs = [j for j in self.runner.list_jobs() if j["cmd"] == "verify"]
        self.assertTrue(all(j["model"] == "anthropic/main" for j in verify_jobs))

    def test_verify_after_read_skips_deleted_and_retracted_items(self) -> None:
        src = self._paper("Alpha")
        # Write 3 items in a synthetic read session: delete 1, retract 1, leave 1 active unchecked
        q0 = knowledge.add_quote(self.ws, src, text=LINES[0], actor="agent", session_id="ses-read-edge")
        q1 = knowledge.add_quote(self.ws, src, text=LINES[1], actor="agent", session_id="ses-read-edge")
        i_del = knowledge.create_item(self.ws, kind="finding", statement="Will be deleted", quote_ids=[q0["id"]], source_id=src, actor="agent", session_id="ses-read-edge")
        i_ret = knowledge.create_item(self.ws, kind="finding", statement="Will be retracted", quote_ids=[q0["id"]], source_id=src, actor="agent", session_id="ses-read-edge")
        i_ok = knowledge.create_item(self.ws, kind="finding", statement="Active unchecked claim", quote_ids=[q1["id"]], source_id=src, actor="agent", session_id="ses-read-edge")
        knowledge.drop_item(self.ws, i_del["id"], actor="human")
        knowledge.retract_item(self.ws, i_ret["id"], reason="superseded", actor="human")

        self.commands.clear()
        self.runner._verify_after_read("ses-read-edge")
        self._settle()
        self.assertEqual(self.commands, [("verify", i_ok["id"])])

    def test_verify_after_read_skips_dropped_items_and_verifies_remaining(self) -> None:
        src = self._paper("DroppedPaper")
        self._command("r1", "read", src)
        id1, id2 = self.wrote[0], self.wrote[1]
        self.commands.clear()

        # Simulate the race where id1 is dropped between items_written() and knowledge.get_item()
        knowledge.drop_item(self.ws, id1, reason="duplicate", actor="human")
        with mock.patch("litkit.api.runner.jobs.items_written", return_value=[id1, id2]):
            self.runner._verify_after_read("r1")
            self._settle()
        self.assertEqual(self.commands, [("verify", id2)])

        # Also verify no crash and no /verify when every item in the snapshot was dropped
        self.commands.clear()
        knowledge.drop_item(self.ws, id2, reason="duplicate", actor="human")
        with mock.patch("litkit.api.runner.jobs.items_written", return_value=[id1, id2]):
            self.runner._verify_after_read("r1")
            self._settle()
        self.assertEqual(self.commands, [])

    def test_verify_explicit_model_overrides_worker_subagents_while_default_uses_settings(self) -> None:
        self.ws.update_settings({
            "default_model": "anthropic/main",
            "verifier_model": "openai/verifier-1",
            "second_reader_model": "openai/second-1",
        })

        # 1. Default /verify (no explicit model) applies verifier_model & second_reader_model from settings
        sess_m, overrides, recorded = self.runner._resolve_job_models("verify", "paper-a", None)
        self.assertEqual(sess_m, "anthropic/main")
        self.assertEqual(recorded, "anthropic/main")
        self.assertEqual(
            overrides,
            {
                "verifier": "openai/verifier-1",
                "point-checker": "openai/verifier-1",
                "second-reader": "openai/second-1",
                "blind-auditor": "openai/second-1",
            },
        )

        # 2. Default /verify --manuscript uses verifier_model for session + settings overrides
        ms_sess, ms_overrides, ms_rec = self.runner._resolve_job_models("verify", "--manuscript ms-1", None)
        self.assertEqual(ms_sess, "openai/verifier-1")
        self.assertEqual(ms_rec, "openai/verifier-1")
        self.assertEqual(ms_overrides, overrides)

        # 3. Explicit per-job model routes ALL /verify worker subagents to the explicit model
        exp_overrides_expected = {
            "verifier": "anthropic/custom-verify",
            "point-checker": "anthropic/custom-verify",
            "second-reader": "anthropic/custom-verify",
            "blind-auditor": "anthropic/custom-verify",
        }
        for args in ("paper-a", "--manuscript ms-1"):
            e_sess, e_over, e_rec = self.runner._resolve_job_models("verify", args, "anthropic/custom-verify")
            self.assertEqual(e_sess, "anthropic/custom-verify")
            self.assertEqual(e_rec, "anthropic/custom-verify")
            self.assertEqual(e_over, exp_overrides_expected)

        # 4. Also applies via start_job -> hub.set_model_policy even when settings have no verifier_model/second_reader_model
        self.runner.hub.set_model_policy.reset_mock()
        job = self.runner.start_job(cmd="verify", text="paper-a", model="anthropic/custom-verify")
        self._settle()
        self.runner.hub.set_model_policy.assert_called_with(job["session_id"], agents=exp_overrides_expected)

        self.ws.update_settings({"verifier_model": "", "second_reader_model": ""})
        _, e_over_empty, _ = self.runner._resolve_job_models("verify", "paper-a", "anthropic/custom-verify")
        self.assertEqual(e_over_empty, exp_overrides_expected)
        _, def_over_empty, _ = self.runner._resolve_job_models("verify", "paper-a", None)
        self.assertEqual(def_over_empty, {})

    def test_stop_job_during_verify_after_read_stops_verify_preserves_stopped_and_clears_state(self) -> None:
        import threading

        src = self._paper("MultiBatchPaper")
        verify_started = threading.Event()
        release_verify = threading.Event()
        verify_cmds: list[str] = []

        orig_command = self._command

        def _multi_claim_command(sid: str, cmd: str, text: str) -> None:
            if cmd == "read":
                record_session_parent(self.ws.db, f"{sid}-sub", sid)
                q = knowledge.add_quote(self.ws, src, LINES[0], page=1, actor="agent", session_id=f"{sid}-sub")
                # Create 55 claims so space-joined claim IDs exceed 480 chars -> >= 2 verify batches
                for i in range(55):
                    item = knowledge.create_item(
                        self.ws,
                        kind="finding",
                        statement=f"Finding {i}: {LINES[0]}",
                        source_id=src,
                        quote_ids=[q["id"]],
                        actor="agent",
                        session_id=f"{sid}-sub",
                    )
                    self.wrote.append(item["id"])
                self.commands.append((cmd, text))
            elif cmd == "verify":
                verify_cmds.append(text)
                self.commands.append((cmd, text))
                verify_started.set()
            else:
                orig_command(sid, cmd, text)

        self.runner.oc.command.side_effect = _multi_claim_command

        def _hub_listen(sid: str) -> mock.MagicMock:
            q = mock.MagicMock()
            # Read session finishes immediately; verify batch 1 waits until released or stopped
            if sid == "s1":
                q.get.return_value = {"t": "idle"}
            else:
                q.get.side_effect = lambda timeout=900: (release_verify.wait(timeout=5), {"t": "idle"})[1]
            return q

        self.runner.hub.listen.side_effect = _hub_listen
        self.runner.hub.stop.side_effect = lambda sid: release_verify.set() if sid != "s1" else None

        read_job = self.runner.start_job(cmd="read", text=src)
        self.assertTrue(verify_started.wait(timeout=5), "expected first post-read /verify batch to start")

        stopped_resp = self.runner.stop_job(read_job["id"])
        self.assertEqual(stopped_resp["status"], "stopped")
        self._settle()
        # Allow any final worker cleanup to finish
        time.sleep(0.1)

        jobs_by_id = {j["id"]: j for j in self.runner.list_jobs()}
        # 1. Read job remains 'stopped' (NOT overwritten back to 'done')
        self.assertEqual(jobs_by_id[read_job["id"]]["status"], "stopped")
        # 2. Only batch 1 started (batch 2 was never launched) and batch 1 was stopped
        self.assertEqual(len(verify_cmds), 1)
        verify_jobs = [j for j in jobs_by_id.values() if j["cmd"] == "verify"]
        self.assertEqual(len(verify_jobs), 1)
        self.assertEqual(verify_jobs[0]["status"], "stopped")
        # 3. _stopped_jobs does not leak the read job ID
        self.assertNotIn(read_job["id"], self.runner._stopped_jobs)


if __name__ == "__main__":
    unittest.main()

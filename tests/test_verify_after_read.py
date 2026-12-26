"""A finished `/read` job is followed by `/verify` on the claims it wrote."""
from __future__ import annotations

import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import fitz

from litkit.api.agent_runner import AgentRunner
from litkit.api.events import EventBus
from litkit.db import record_session_parent, undo_session
from litkit.services import Workspace, ingest, knowledge, sources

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
        path = self.tmp / f"{name}.pdf"
        doc = fitz.open()
        doc.new_page().insert_text((72, 72), "\n".join((name, *LINES)))
        doc.save(str(path))
        doc.close()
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


if __name__ == "__main__":
    unittest.main()

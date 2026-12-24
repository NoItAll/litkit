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

    def _session(self, title: str, **_: object) -> str:
        if self.fail_verify and title.startswith("/verify"):
            raise RuntimeError("agent down")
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


if __name__ == "__main__":
    unittest.main()

"""Extraction: what a paper sets out to do, findings linked to it, and the lean Extract defaults."""
from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from tests._pdf_helpers import make_pdf
from tests.asgi_client import TestClient
from pydantic import ValidationError

from litkit.api import SessionInfo, create_agent_app, create_human_app
from litkit.api.agent_runner import AgentRunner
from litkit.api.events import EventBus
from litkit.db import AuthorityError, undo_session
from litkit.export.renderers import export_item, export_rq_tracking
from litkit.models import AgentItemCreateInput, AgentPaperRQInput
from litkit.services import Workspace, ingest, knowledge, sources, synthesis

AIM = "We ask whether spacing improves retention."
RESULT = "Spacing improved retention by 25 percent."
SIDE = "Older learners dropped out more often."
SESSION = SessionInfo(session_id="ses-x", agent="extractor", model="m/1")


def _paper(ws: Workspace, tmp: str, name: str) -> dict:
    path = make_pdf(Path(tmp) / f"{name}.pdf", f"{name} study\n{AIM}\n{RESULT}\n{SIDE}")
    return ingest.ingest_pdf(ws, path, title=name, actor="human")


class TestPaperAims(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Workspace(self._tmp.name)
        self.addCleanup(self.ws.close)
        self.p1 = _paper(self.ws, self._tmp.name, "Alpha")
        self.p2 = _paper(self.ws, self._tmp.name, "Beta")
        self.aim = self._aim(self.p1, "Does spacing improve retention?")
        self.other_aim = self._aim(self.p2, "Does spacing improve retention?")

    def _quote(self, src: dict, text: str) -> str:
        return knowledge.add_quote(self.ws, src["id"], text, page=1, actor="agent", model="m/1")["id"]

    def _aim(self, src: dict, question: str) -> str:
        return sources.add_paper_rq(self.ws, src["id"], question, quote_id=self._quote(src, AIM), actor="agent", model="m/1")["id"]

    def _finding(self, text: str = RESULT, *, aims: list[str] | None = None, session: str = "ses-1", actor: str = "agent") -> dict:
        return knowledge.create_item(
            self.ws, kind="finding", statement=text, source_id=self.p1["id"], quote_ids=[self._quote(self.p1, text)],
            paper_rq_ids=aims, actor=actor, model="m/1", session_id=session,
        )

    def _links(self, item_id: str) -> list[tuple[str, str]]:
        return [(q["id"], q["owner"]) for q in knowledge.get_item(self.ws, item_id)["paper_questions"]]

    def test_agent_links_finding_and_reads_it_back(self) -> None:
        fn = self._finding(aims=[self.aim])
        self.assertEqual(self._links(fn["id"]), [(self.aim, "agent")])
        self.assertEqual(knowledge.list_items(self.ws, source_id=self.p1["id"])[0]["paper_questions"][0]["question"], "Does spacing improve retention?")
        self.assertEqual(self._finding(SIDE)["paper_questions"], [])
        self.assertIn(self.aim, export_item(self.ws, fn["id"]).files[f"{fn['id']}.md"].decode())
        shown = sources.get_source(self.ws, self.p1["id"])["paper_questions"][0]
        self.assertEqual((shown["quote_text"], shown["quote_page"]), (AIM, 1))

    def test_aim_shows_its_passage_everywhere_and_an_old_one_gets_it(self) -> None:
        old = sources.add_paper_rq(self.ws, self.p1["id"], "Who drops out?", actor="agent")["id"]
        again = sources.add_paper_rq(self.ws, self.p1["id"], "Who drops out?", quote_id=self._quote(self.p1, SIDE), actor="agent")["id"]
        self.assertEqual(old, again)
        self.assertEqual({p["id"]: p["quote_text"] for p in synthesis.rq_tracking_summary(self.ws)["mode_b_paper_rqs"] if p["source_id"] == self.p1["id"]}, {self.aim: AIM, old: SIDE})
        self.assertIn(SIDE, export_rq_tracking(self.ws).files["rq-tracking.md"].decode())
        (aim,) = self._finding(aims=[self.aim])["paper_questions"]
        self.assertEqual((aim["quote_text"], aim["quote_page"]), (AIM, 1))

    def test_links_stay_within_the_paper_and_on_findings(self) -> None:
        with self.assertRaises(ValueError):
            self._finding(aims=[self.other_aim])
        self.assertEqual(knowledge.list_items(self.ws, source_id=self.p1["id"]), [])
        with self.assertRaises(LookupError):
            self._finding(aims=["pq-none"])
        with self.assertRaises(ValueError):
            knowledge.create_item(self.ws, kind="question", statement="Why?", paper_rq_ids=[self.aim], actor="human")

    def test_human_links_do_not_approve_and_survive_the_agent(self) -> None:
        second = self._aim(self.p1, "Who drops out?")
        fn = self._finding(aims=[self.aim])
        linked = knowledge.set_paper_links(self.ws, fn["id"], [self.aim, second])
        self.assertEqual((linked["owner"], linked["check_state"]), ("agent", "unchecked"))
        knowledge.update_item(self.ws, fn["id"], {}, paper_rq_ids=[], actor="agent", model="m/1")
        self.assertEqual(self._links(fn["id"]), [(second, "human")])
        self.assertTrue(knowledge.drop_item(self.ws, fn["id"], actor="agent")["proposed"])
        with self.assertRaises(AuthorityError):
            knowledge.set_paper_links(self.ws, fn["id"], [], actor="agent")
        knowledge.check_item(self.ws, fn["id"], "accept")
        with self.assertRaises(AuthorityError):
            knowledge.update_item(self.ws, fn["id"], {}, paper_rq_ids=[self.aim], actor="agent")

    def test_links_do_not_expire_an_approval(self) -> None:
        fn = self._finding()
        knowledge.check_item(self.ws, fn["id"], "accept")
        self.assertEqual(knowledge.set_paper_links(self.ws, fn["id"], [self.aim])["effective_check_state"], "checked")

    def test_checking_an_aim(self) -> None:
        with self.assertRaises(ValueError):
            sources.check_paper_rq(self.ws, self.p1["id"], self.aim, "reject")
        with self.assertRaises(LookupError):
            sources.check_paper_rq(self.ws, self.p1["id"], self.other_aim, "accept")
        with self.assertRaises(AuthorityError):
            sources.check_paper_rq(self.ws, self.p1["id"], self.aim, "accept", actor="agent")
        self.assertEqual(sources.check_paper_rq(self.ws, self.p1["id"], self.aim, "accept")["owner"], "human")
        fn = self._finding(SIDE, aims=[self.aim])
        sources.check_paper_rq(self.ws, self.p1["id"], self.aim, "reject", note="Not an aim")
        with self.assertRaises(AuthorityError):
            self._finding(aims=[self.aim])
        knowledge.update_item(self.ws, fn["id"], {}, paper_rq_ids=[self.aim], actor="agent")

    def test_undo_drop_and_source_deletion(self) -> None:
        fn = self._finding(aims=[self.aim], session="ses-undo")
        undo_session(self.ws.db, ["ses-undo"])
        count = "SELECT COUNT(*) FROM item_paper_rqs"
        self.assertEqual(self.ws.db.conn.execute(count).fetchone()[0], 0)

        fn = self._finding(aims=[self.aim], session="ses-2")
        knowledge.drop_item(self.ws, fn["id"], actor="agent", session_id="ses-drop")
        self.assertEqual(self.ws.db.conn.execute(count).fetchone()[0], 0)
        undo_session(self.ws.db, ["ses-drop"])
        self.assertEqual(self._links(fn["id"]), [(self.aim, "agent")])

        sources.delete_source(self.ws, self.p1["id"], delete_item_ids=[], actor="human")
        self.assertEqual(self._links(fn["id"]), [])
        self.assertEqual(self.ws.db.conn.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_agent_must_quote_the_aim(self) -> None:
        for args in ({}, {"quote_id": None}, {"quote_id": ""}):
            with self.assertRaises(ValidationError):
                AgentPaperRQInput(source_id="s", question="Does it work?", **args)

    def test_agent_tools_set_links(self) -> None:
        client = TestClient(create_agent_app(self.ws, session_lookup=lambda sid: SESSION))

        def call(name: str, **args: object) -> tuple[int, dict]:
            r = client.post("/agent-mcp/call", headers={"X-OpenCode-Session": "ses-x"}, json={"name": name, "arguments": args})
            return r.status_code, r.json().get("result") or {}

        self.assertEqual(call("paper_rq_add", source_id=self.p1["id"], question="Why?")[0], 400)
        r_missing = client.post("/agent-mcp/call", headers={"X-OpenCode-Session": "ses-x"}, json={"name": "review_grid", "arguments": {}})
        self.assertEqual(r_missing.status_code, 400)
        self.assertIn("review_ref", r_missing.json()["error"])
        qid = self._quote(self.p1, RESULT)
        finding = {"kind": "finding", "statement": RESULT, "source_id": self.p1["id"], "quote_ids": [qid]}
        self.assertEqual(call("k_add", **finding, paper_rq_ids=[self.other_aim])[0], 400)
        knowledge.add_quote(self.ws, self.p1["id"], SIDE, page=1, label="limitation", actor="agent")
        self.assertEqual([p["label"] for p in call("source_get", ref=self.p1["id"])[1]["passages"]], ["limitation"])
        code, fn = call("k_add", **finding, paper_rq_ids=[self.aim])
        self.assertEqual((code, self._links(fn["id"])), (200, [(self.aim, "agent")]))
        self.assertEqual(call("k_set", item_id=fn["id"], fields={"paper_rq_ids": []})[0], 200)
        self.assertEqual(self._links(fn["id"]), [])

    def test_human_api_adds_paper_aim_and_links_on_create(self) -> None:
        client = TestClient(create_human_app(self.ws, token="tok-aim"), base_url="http://127.0.0.1:8765")
        client.get("/?token=tok-aim", follow_redirects=False)
        hdrs = {"X-Litdesk": "1", "Origin": "http://127.0.0.1:8765"}
        r_empty = client.post(f"/api/sources/{self.p1['id']}/paper-questions", json={"question": "   "}, headers=hdrs)
        self.assertEqual(r_empty.status_code, 400)
        q = self._quote(self.p1, AIM)
        r_aim = client.post(
            f"/api/sources/{self.p1['id']}/paper-questions",
            json={"question": "Does spacing improve retention?", "quote_id": q},
            headers=hdrs,
        )
        self.assertEqual(r_aim.status_code, 200)
        pq = r_aim.json()
        self.assertEqual((pq["owner"], pq["check_state"], pq["quote_id"]), ("human", "checked", q))
        r_no_q = client.post(
            f"/api/sources/{self.p1['id']}/paper-questions",
            json={"question": "How long does the benefit last?"},
            headers=hdrs,
        )
        self.assertEqual(r_no_q.status_code, 200)
        pq2 = r_no_q.json()
        self.assertEqual((pq2["owner"], pq2["check_state"], pq2["quote_id"]), ("human", "checked", None))
        q_res = self._quote(self.p1, RESULT)
        r_item = client.post(
            "/api/knowledge/items",
            json={
                "kind": "finding",
                "statement": "Spacing improves 1-week retention by 25%.",
                "source_id": self.p1["id"],
                "quote_ids": [q_res],
                "paper_rq_ids": [pq["id"], pq2["id"]],
            },
            headers=hdrs,
        )
        self.assertEqual(r_item.status_code, 200)
        fn = r_item.json()
        self.assertEqual(self._links(fn["id"]), sorted([(pq["id"], "human"), (pq2["id"], "human")]))

        # Re-adding an existing aim without quote_id preserves its backing quote and clears prior rejection note
        sources.check_paper_rq(self.ws, self.p1["id"], pq["id"], "reject", note="Old rejection")
        r_readd = client.post(
            f"/api/sources/{self.p1['id']}/paper-questions",
            json={"question": "Does spacing improve retention?"},
            headers=hdrs,
        )
        self.assertEqual(r_readd.status_code, 200)
        readded = r_readd.json()
        self.assertEqual((readded["quote_id"], readded["check_state"], readded["check_note"]), (q, "checked", ""))

        # Critique quotes cannot back a paper aim; manuscripts cannot have paper aims
        q_crit = knowledge.add_quote(self.ws, self.p1["id"], SIDE, page=1, label="critique", note="Weak", actor="human")["id"]
        r_crit = client.post(
            f"/api/sources/{self.p1['id']}/paper-questions",
            json={"question": "Bad aim?", "quote_id": q_crit},
            headers=hdrs,
        )
        self.assertEqual(r_crit.status_code, 400)
        ms = ingest.ingest_pdf(self.ws, Path(self._tmp.name) / "Alpha.pdf", title="Draft", kind="manuscript", actor="human")
        r_ms = client.post(
            f"/api/sources/{ms['id']}/paper-questions",
            json={"question": "Manuscript aim?"},
            headers=hdrs,
        )
        self.assertEqual(r_ms.status_code, 400)

    def test_critique_shows_beside_the_claim_and_is_never_evidence(self) -> None:
        fn = self._finding()
        with self.assertRaises(ValueError):
            knowledge.add_quote(self.ws, self.p1["id"], RESULT, page=1, label="critique", actor="agent")
        first, second = (
            knowledge.add_quote(self.ws, self.p1["id"], text, page=1, label="critique", note=note, actor="agent")["id"]
            for text, note in ((RESULT, "No control group"), ("improved retention by 25", "Retention is self-reported"))
        )
        knowledge.add_quote(self.ws, self.p1["id"], SIDE, page=1, label="critique", note="Unrelated", actor="agent")
        self.assertNotIn(first, (second, fn["quote_ids"][0]))
        self.assertEqual({c["note"] for c in knowledge.get_item(self.ws, fn["id"])["critiques"]}, {"No control group", "Retention is self-reported"})
        self.assertIn("No control group", export_item(self.ws, fn["id"]).files[f"{fn['id']}.md"].decode())
        for ids in ([first], [fn["quote_ids"][0], first]):
            with self.assertRaisesRegex(ValueError, "never evidence"):
                knowledge.update_item(self.ws, fn["id"], {}, quote_ids=ids, actor="human")
        self.assertEqual(knowledge.check_quote(self.ws, first, "accept")["owner"], "human")
        knowledge.check_quote(self.ws, second, "reject")
        self.assertEqual([c["id"] for c in knowledge.get_item(self.ws, fn["id"])["critiques"]], [first])
        with self.assertRaisesRegex(ValueError, "backs a claim"):
            knowledge.check_quote(self.ws, fn["quote_ids"][0], "reject")
        with self.assertRaises(AuthorityError):
            knowledge.check_quote(self.ws, first, "accept", actor="agent")

    def test_appraisals_become_critiques(self) -> None:
        fn = self._finding()
        alone = knowledge.add_quote(self.ws, self.p1["id"], SIDE, page=1, label="appraisal/selection", actor="agent")["id"]
        conn = self.ws.db.conn
        conn.execute("UPDATE quotes SET label = 'appraisal/overclaim', note = 'Too strong' WHERE id = ?", (fn["quote_ids"][0],))
        for _ in range(2):  # reopening runs the startup migration again
            self.ws.db._apply_migrations()
        rows = {r["id"]: (r["label"], r["note"]) for r in conn.execute("SELECT * FROM quotes WHERE source_id = ? AND text IN (?, ?)", (self.p1["id"], SIDE, RESULT))}
        self.assertEqual(rows.pop(alone), ("critique", "selection"))
        self.assertEqual(rows.pop(fn["quote_ids"][0]), ("", ""))
        self.assertEqual(list(rows.values()), [("critique", "Too strong")])
        self.assertEqual([c["note"] for c in knowledge.get_item(self.ws, fn["id"])["critiques"]], ["Too strong"])

    def test_explanation_or_process(self) -> None:
        with self.assertRaises(ValidationError):
            AgentItemCreateInput(kind="model", statement="Spacing works because recall is effortful.")
        fn = self._finding()
        mo = knowledge.create_item(self.ws, kind="model", statement="Spacing works because recall is effortful.", supports=[fn["id"]], actor="agent")
        self.assertEqual(mo["model_type"], "")
        knowledge.update_item(self.ws, mo["id"], {"model_type": "process"}, actor="agent")
        chosen = knowledge.set_model_type(self.ws, mo["id"], "explanation")
        self.assertEqual((chosen["model_type"], chosen["owner"], chosen["check_state"]), ("explanation", "agent", "unchecked"))
        with self.assertRaises(AuthorityError):
            knowledge.update_item(self.ws, mo["id"], {"model_type": "process"}, actor="agent")
        with self.assertRaises(ValueError):
            knowledge.set_model_type(self.ws, fn["id"], "process")

    def test_answers_to_a_question(self) -> None:
        rq = knowledge.create_item(self.ws, kind="question", statement="Does spacing help?", actor="human")["id"]
        qid = self._quote(self.p1, RESULT)
        with self.assertRaises(ValueError):
            sources.set_rq_coverage(self.ws, self.p2["id"], rq, "addressed", quote_ids=[qid], actor="agent")
        with self.assertRaises(ValueError):
            sources.set_rq_coverage(self.ws, self.p1["id"], rq, "not_addressed", quote_ids=[qid], actor="agent")
        sources.set_rq_coverage(self.ws, self.p1["id"], rq, "addressed", quote_ids=[qid], actor="agent")
        (entry,) = synthesis.rq_tracking_summary(self.ws)["mode_a_vault_rqs"]
        self.assertEqual([q["text"] for q in entry["paper_coverage"][0]["passages"]], [RESULT])
        self.assertIn(RESULT, export_rq_tracking(self.ws).files["rq-tracking.md"].decode())
        with self.assertRaises(ValueError):
            sources.check_rq_coverage(self.ws, self.p1["id"], rq, "reject")
        sources.check_rq_coverage(self.ws, self.p1["id"], rq, "reject", note="off topic")
        (entry,) = synthesis.rq_tracking_summary(self.ws)["mode_a_vault_rqs"]
        self.assertEqual(entry["paper_coverage"], [])  # counts as not read
        with self.assertRaises(PermissionError):
            sources.set_rq_coverage(self.ws, self.p1["id"], rq, "addressed", actor="agent")
        cov = sources.check_rq_coverage(self.ws, self.p1["id"], rq, "accept")
        self.assertEqual((cov["owner"], cov["origin_actor"], cov["check_state"]), ("human", "agent", "checked"))
        self.assertEqual(self.ws.db.conn.execute("SELECT owner FROM quotes WHERE id = ?", (qid,)).fetchone()[0], "human")
        knowledge.delete_quote(self.ws, qid, actor="human")
        (entry,) = synthesis.rq_tracking_summary(self.ws)["mode_a_vault_rqs"]
        self.assertEqual(entry["paper_coverage"][0]["passages"], [])

    def test_cited_work_is_matched_by_litkit_and_never_to_the_citing_source(self) -> None:
        sources.update_meta(self.ws, self.p2["id"], title="Trust in peer comments", authors=["Ana Osei"], year=2017, actor="human")
        client = TestClient(create_agent_app(self.ws, session_lookup=lambda sid: SESSION))

        def matched(title: str, authors: list[str], year: int, ref: str) -> str | None:
            r = client.post("/agent-mcp/call", headers={"X-OpenCode-Session": "ses-x"}, json={"name": "work_add", "arguments": {"title": title, "authors": authors, "year": year, "reference_text": ref, "source_id": self.p1["id"]}})
            return r.json()["result"]["matched_source_id"]

        self.assertEqual(matched("Trust in peer comments", ["Osei, A."], 2017, "Osei 2017a"), self.p2["id"])
        self.assertIsNone(matched("Grading at scale", ["Osei, A."], 2017, "Osei 2017b"))
        self.assertIsNone(matched("one study", [], 2020, "One 2020"))

    def test_link_works_excludes_citing_source_before_matching(self) -> None:
        from litkit.services import citations

        sources.update_meta(self.ws, self.p1["id"], title="Trust in peer comments", authors=["Ana Osei"], year=2017, actor="human")
        sources.update_meta(self.ws, self.p2["id"], title="Trust in peer comments", authors=["Ana Osei"], year=2017, actor="human")
        work = sources.add_work(self.ws, reference_text="Osei 2017", title="Trust in peer comments", authors=["Ana Osei"], year=2017, actor="agent")
        with self.ws.db.transaction(actor="human", tool="test", summary="unlink") as tx:
            tx.update_row("works", {"id": work["id"]}, {"matched_source_id": None})
        qid = self._quote(self.p1, RESULT)
        knowledge.create_item(self.ws, kind="cited", statement="Peer comments build trust.", source_id=self.p1["id"], quote_ids=[qid], about_work_id=work["id"], actor="agent")
        citations.link_works(self.ws)
        self.assertEqual(self.ws.db.conn.execute("SELECT matched_source_id FROM works WHERE id = ?", (work["id"],)).fetchone()[0], self.p2["id"])


LEAN = ["paper_rqs", "findings", "limitations", "critique"]


class TestExtractDefaults(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Workspace(self._tmp.name)
        self.addCleanup(self.ws.close)

    def _save(self, **raw: object) -> None:
        self.ws.settings_path().write_text(json.dumps(raw), encoding="utf-8")

    def test_old_default_is_switched_once_and_choices_are_kept(self) -> None:
        old = ["profile", "findings", "cited", "paper_rqs", "approaches", "limitations"]
        self.assertEqual(self.ws.get_settings()["extract_defaults"], LEAN)
        self._save(extract_defaults=["findings", "appraisal", "approaches"], version=2)
        self.assertEqual(self.ws.get_settings()["extract_defaults"], ["findings", "critique", "methods"])
        self._save(extract_defaults=old, auto_card=True, extract_mode="full")  # retired key is ignored
        got = self.ws.get_settings()
        self.assertEqual((got["extract_defaults"], got["extract_on_add"], "extract_mode" in got), (LEAN, False, False))
        self._save(extract_defaults=["profile"])
        self.assertEqual(self.ws.update_settings({"verify_after_read": False})["extract_defaults"], ["profile"])
        self.ws.update_settings({"extract_defaults": old})
        self.ws.update_settings({"verify_after_read": True})
        self.assertEqual(self.ws.get_settings()["extract_defaults"], [k.replace("approaches", "methods") for k in old])

    def test_extract_on_add_reads_one_source_at_a_time(self) -> None:
        running, most, commands = [0], [0], []
        lock = threading.Lock()

        def command(sid: str, cmd: str, text: str) -> None:
            with lock:
                running[0] += 1
                most[0] = max(most[0], running[0])
                commands.append((cmd, text))
            time.sleep(0.05)
            with lock:
                running[0] -= 1

        oc = mock.MagicMock(url="http://127.0.0.1:4096", model="m/1")
        oc.create_session.side_effect = ["s1", RuntimeError("agent down"), "s3"]
        oc.command.side_effect = command
        oc.messages.return_value = []
        runner = AgentRunner(self.ws, EventBus(), oc=oc)
        runner.hub = mock.MagicMock()
        runner.hub.listen.return_value.get.return_value = {"t": "idle"}
        self.ws.on_source_added = runner.extract_on_add

        off = _paper(self.ws, self._tmp.name, "Off")
        self.assertFalse(runner._extracting)
        self.ws.update_settings({"extract_on_add": True})
        transcript = Path(self._tmp.name) / "talk.txt"
        transcript.write_text("Ada: Spacing helped me remember the words.\n", encoding="utf-8")
        with mock.patch("litkit.api.agent_runner.require_sandbox"), self.assertLogs("litkit.api.agent_runner", "WARNING"):
            first = _paper(self.ws, self._tmp.name, "First")
            _paper(self.ws, self._tmp.name, "Failing")
            talk = ingest.ingest_transcript(self.ws, transcript, title="Talk", actor="human")
            ingest.ingest_pdf(self.ws, Path(self._tmp.name) / "Off.pdf", title="Draft", kind="manuscript", actor="human")
            deadline = time.time() + 10
            while runner._extracting and time.time() < deadline:
                time.sleep(0.05)
        self.assertEqual(commands, [
            ("read", f"{first['id']} --only paper_rqs,findings,limitations,critique"),
            ("read", f"{talk['id']} --only findings,critique"),
        ])
        self.assertEqual(most[0], 1)
        self.assertNotIn(off["slug"], str(commands))

    def test_extract_on_add_expands_claims_for_transcripts_and_deduplicates(self) -> None:
        commands: list[tuple[str, str]] = []
        lock = threading.Lock()

        def command(sid: str, cmd: str, text: str) -> None:
            with lock:
                commands.append((cmd, text))

        oc = mock.MagicMock(url="http://127.0.0.1:4096", model="m/1")
        oc.create_session.side_effect = ["s1", "s2", "s3", "s4"]
        oc.command.side_effect = command
        oc.messages.return_value = []
        runner = AgentRunner(self.ws, EventBus(), oc=oc)
        runner.hub = mock.MagicMock()
        runner.hub.listen.return_value.get.return_value = {"t": "idle"}
        self.ws.on_source_added = runner.extract_on_add

        self.ws.update_settings({"extract_on_add": True, "extract_defaults": ["claims"]})
        t1_path = Path(self._tmp.name) / "talk1.txt"
        t1_path.write_text("Ada: Retrieval practice made recall easier.\n", encoding="utf-8")
        with mock.patch("litkit.api.agent_runner.require_sandbox"):
            p1 = _paper(self.ws, self._tmp.name, "ClaimsPaper")
            t1 = ingest.ingest_transcript(self.ws, t1_path, title="ClaimsTalk", actor="human")
            deadline = time.time() + 10
            while runner._extracting and time.time() < deadline:
                time.sleep(0.05)

            self.ws.update_settings({"extract_defaults": ["findings", "claims", "critique"]})
            t2_path = Path(self._tmp.name) / "talk2.txt"
            t2_path.write_text("Ben: Spaced review reduced cramming.\n", encoding="utf-8")
            p2 = _paper(self.ws, self._tmp.name, "DedupPaper")
            t2 = ingest.ingest_transcript(self.ws, t2_path, title="DedupTalk", actor="human")
            deadline = time.time() + 10
            while runner._extracting and time.time() < deadline:
                time.sleep(0.05)

        self.assertEqual(commands, [
            ("read", f"{p1['id']} --only findings,cited"),
            ("read", f"{t1['id']} --only findings"),
            ("read", f"{p2['id']} --only findings,cited,critique"),
            ("read", f"{t2['id']} --only findings,critique"),
        ])


class TestDoclingHelpers(unittest.TestCase):
    def test_cap_id_distinguishes_extended_data_tables_and_figures(self) -> None:
        from litkit import docling_md

        cases = [
            ("Extended Data Table 1. Summary", "tab-ed1"),
            ("Extended Data Tab. S2: Metrics", "tab-eds2"),
            ("Extended Data Figure 3. Overview", "fig-ed3"),
            ("Extended Data Fig. 4: Details", "fig-ed4"),
            ("Table 2. Baseline", "tab-2"),
            ("Figure 1: Architecture", "fig-1"),
        ]
        for caption, expected in cases:
            with self.subTest(caption=caption):
                m = docling_md.CAP_LABEL.match(caption)
                self.assertIsNotNone(m)
                self.assertEqual(docling_md._cap_id(m), expected)

    def test_pages_guards_load_and_convert_with_pdfium_lock(self) -> None:
        from litkit import anchor, docling_md

        events: list[str] = []

        class _SpyLock:
            def __enter__(self) -> None:
                events.append("enter")

            def __exit__(self, *args: object) -> None:
                events.append("exit")

        fake_doc = mock.MagicMock()
        fake_doc.iterate_items.return_value = []
        fake_res = mock.MagicMock(status="success", document=fake_doc)
        fake_res.has_timeout_errors.return_value = False
        fake_conv = mock.MagicMock()

        def _fake_convert(path: str) -> object:
            events.append("convert")
            return fake_res

        def _fake_load() -> tuple[object, dict[str, str]]:
            events.append("load")
            return fake_conv, {"name": "docling"}

        fake_conv.convert.side_effect = _fake_convert
        with tempfile.TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "sample.pdf"
            pdf.write_bytes(b"%PDF-1.4\n")
            with (
                mock.patch.dict("os.environ", {"LITKIT_EXTRACTOR": "docling"}),
                mock.patch.object(docling_md, "PDFIUM_LOCK", _SpyLock()),
                mock.patch.object(docling_md, "_load", side_effect=_fake_load),
            ):
                got_chunks, meta = docling_md.pages(pdf, 1)
        self.assertEqual(meta, {"name": "docling"})
        self.assertEqual(len(got_chunks), 1)
        self.assertEqual(events, ["enter", "load", "convert", "exit"])
        self.assertIs(docling_md.PDFIUM_LOCK, anchor.PDFIUM_LOCK)


if __name__ == "__main__":
    unittest.main()

"""Undo refuses when work made outside the undone sessions still depends on rows it would delete."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import fitz

from litkit.db import UndoConflictError, record_session_parent, undo_session
from litkit.services import Workspace, ingest, knowledge, notes_chats, search, sources

ERRORS = "Error rate fell by 35 percent across 240 participants"
FATIGUE = "Fatigue predicted medication errors among junior staff"


class TestUndoDependents(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ws = Workspace(tmp.name)
        self.addCleanup(self.ws.close)
        doc = fitz.open()
        doc.new_page().insert_text((72, 72), f"Sleep in Nurses\nAlice Smith\n2025\n{ERRORS}.\n{FATIGUE}.")
        doc.save(str(self.ws.inbox_dir / "p.pdf"))
        doc.close()
        inbox_id = ingest.inbox_list(self.ws)[0]["inbox_id"]
        self.src = ingest.inbox_file(self.ws, inbox_id, title="Sleep in Nurses", authors=["Alice Smith"], year=2025, actor="agent", session_id="file")

    def _dump(self) -> dict[str, list[tuple]]:
        conn = self.ws.db.conn
        tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'search_fts%'").fetchall()]
        return {t: sorted((tuple(r) for r in conn.execute(f'SELECT * FROM "{t}"').fetchall()), key=repr) for t in tables}

    def _refused(self, *sessions: str) -> str:
        before = self._dump()
        with self.assertRaises(UndoConflictError) as cm:
            undo_session(self.ws.db, list(sessions))
        self.assertEqual(self._dump(), before, "a refused Undo must change nothing")
        return str(cm.exception)

    def _finding(self, session: str, text: str = ERRORS) -> dict:
        q = knowledge.add_quote(self.ws, self.src["id"], text, actor="agent", session_id=session)
        return knowledge.create_item(self.ws, kind="finding", statement=text, source_id=self.src["id"], quote_ids=[q["id"]], actor="agent", session_id=session)

    def test_own_rows_alone_are_undone(self) -> None:
        self._finding("read")
        undo_session(self.ws.db, ["read"])
        undo_session(self.ws.db, ["file"])
        for table in ("sources", "source_blocks", "quotes", "items", "item_quotes"):
            self.assertEqual(self.ws.db.conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], 0, table)

    def test_human_work_on_an_agent_filed_paper(self) -> None:
        sources.add_annotation(self.ws, self.src["id"], page=1, rects=[[0, 0, 1, 1]], text=ERRORS)
        knowledge.add_quote(self.ws, self.src["id"], FATIGUE, actor="human")
        msg = self._refused("file")
        self.assertIn("your own work: annotations (1), quotes (1)", msg)
        self.assertNotIn("agent session", msg)

    def test_finding_the_human_approved_from_another_session(self) -> None:
        f = self._finding("read")
        knowledge.check_item(self.ws, f["id"], "accept")
        self.assertRegex(self._refused("file"), r"your own work: .*\bitems \(1\)")

    def test_human_links_and_coverage_on_agent_items(self) -> None:
        f = self._finding("read")
        synth = knowledge.create_item(self.ws, kind="synthesized", statement="Sleep loss raises errors", actor="human")
        knowledge.link_items(self.ws, synth["id"], "supports", f["id"])
        self.assertIn("your own work: item relations (1)", self._refused("read"))
        rq = knowledge.create_item(self.ws, kind="question", statement="Does sleep matter?", actor="agent", session_id="ask")
        sources.set_rq_coverage(self.ws, self.src["id"], rq["id"], "addressed")
        self.assertIn("your own work: source rq coverage (1)", self._refused("ask"))

    def test_chat_has_no_revision_and_counts_as_the_users(self) -> None:
        notes_chats.create_chat(self.ws, kind="reader", source_id=self.src["id"], title="Q")
        self.assertIn("your own work: chats (1)", self._refused("file"))

    def test_other_agent_session_is_named_and_can_be_undone_first_or_together(self) -> None:
        self._finding("read")
        msg = self._refused("file")
        self.assertIn("agent session read: item quotes (1), items (1), quotes (1)", msg)
        self.assertNotIn("your own work", msg)
        undo_session(self.ws.db, ["read"])
        self._finding("read2", FATIGUE)
        undo_session(self.ws.db, ["file", "read2"])
        self.assertEqual(self.ws.db.conn.execute("SELECT COUNT(*) FROM sources").fetchone()[0], 0)

    def test_undo_covers_subagent_sessions(self) -> None:
        for sid, parent in (("child", "job"), ("grandchild", "child"), ("other", "job2")):
            record_session_parent(self.ws.db, sid, parent)
        self._finding("grandchild")
        mine = self._finding("other", FATIGUE)
        undo_session(self.ws.db, ["job"])
        self.assertEqual([r["id"] for r in self.ws.db.conn.execute("SELECT id FROM items")], [mine["id"]])

    def test_dependents_name_the_job_of_a_subagent(self) -> None:
        record_session_parent(self.ws.db, "child", "root")
        with self.ws.db.transaction(record_revision=False) as tx:
            tx.insert_row("jobs", {"id": "j1", "cmd": "read", "args_text": "sleep", "status": "done", "session_id": "root", "started_at": ""}, {"id": "j1"})
        self._finding("child")
        self.assertIn("agent job /read sleep (root): item quotes (1), items (1), quotes (1)", self._refused("file"))
        undo_session(self.ws.db, ["root"])
        undo_session(self.ws.db, ["file"])

    def test_a_later_agent_edit_of_the_same_row_is_not_overwritten(self) -> None:
        f = self._finding("read")
        knowledge.update_item(self.ws, f["id"], {"scope_text": "nurses"}, actor="agent", session_id="a")
        knowledge.update_item(self.ws, f["id"], {"scope_text": "night nurses"}, actor="agent", session_id="b")
        self.assertIn("agent session b: items (1)", self._refused("a"))
        undo_session(self.ws.db, ["b"])
        undo_session(self.ws.db, ["a"])
        self.assertEqual(knowledge.get_item(self.ws, f["id"])["scope_text"], "")

    def test_an_edit_made_before_the_session_touched_the_row_does_not_block(self) -> None:
        f = self._finding("read")
        self._finding("a", FATIGUE)
        knowledge.update_item(self.ws, f["id"], {"scope_text": "nurses"}, actor="agent", session_id="b")
        knowledge.update_item(self.ws, f["id"], {"scope_text": "night nurses"}, actor="agent", session_id="a")
        undo_session(self.ws.db, ["a"])
        self.assertEqual(knowledge.get_item(self.ws, f["id"])["scope_text"], "nurses")

    def test_an_earlier_undo_is_not_a_human_edit(self) -> None:
        f = self._finding("read")
        knowledge.update_item(self.ws, f["id"], {"statement": "Errors fell by 35 percent"}, actor="agent", session_id="edit")
        undo_session(self.ws.db, ["edit"])
        undo_session(self.ws.db, ["read"])
        self.assertEqual(self.ws.db.conn.execute("SELECT COUNT(*) FROM items").fetchone()[0], 0)

    def test_undo_ingest_cleans_search_fts_and_reingest_has_no_duplicates(self) -> None:
        sid = self.src["id"]
        pdf_bytes = (self.ws.papers_dir / sid / "source.pdf").read_bytes()
        conn = self.ws.db.conn
        self.assertEqual(
            conn.execute("SELECT COUNT(*) FROM search_fts WHERE unit_id = ?", (f"source:{sid}",)).fetchone()[0],
            1,
        )
        self.assertGreaterEqual(
            conn.execute("SELECT COUNT(*) FROM search_fts WHERE unit_id LIKE ?", (f"chunk:{sid}:%",)).fetchone()[0],
            1,
        )
        hits_before = search.search_workspace(self.ws, "Error rate", lexical=True)["hits"]
        self.assertGreaterEqual(len(hits_before), 1)

        undo_session(self.ws.db, ["file"])
        self.assertEqual(
            conn.execute(
                "SELECT COUNT(*) FROM search_fts WHERE unit_id = ? OR unit_id LIKE ?",
                (f"source:{sid}", f"chunk:{sid}:%"),
            ).fetchone()[0],
            0,
        )
        self.assertEqual(search.search_workspace(self.ws, "Error rate", lexical=True)["hits"], [])

        (self.ws.inbox_dir / "p.pdf").write_bytes(pdf_bytes)
        inbox_id = ingest.inbox_list(self.ws)[0]["inbox_id"]
        reingested = ingest.inbox_file(
            self.ws,
            inbox_id,
            title="Sleep in Nurses",
            authors=["Alice Smith"],
            year=2025,
            actor="agent",
            session_id="file2",
        )
        self.assertEqual(reingested["id"], sid)
        fts_ids = [
            r[0]
            for r in conn.execute(
                "SELECT unit_id FROM search_fts WHERE unit_id = ? OR unit_id LIKE ?",
                (f"source:{sid}", f"chunk:{sid}:%"),
            ).fetchall()
        ]
        self.assertEqual(len(fts_ids), len(set(fts_ids)), f"duplicate search_fts unit_ids: {fts_ids}")
        hits_after = search.search_workspace(self.ws, "Error rate", lexical=True)["hits"]
        self.assertEqual(len(hits_after), len(hits_before))
        self.assertEqual(len(hits_after), len({h["unit_id"] for h in hits_after}))


if __name__ == "__main__":
    unittest.main()

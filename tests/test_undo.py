"""Undo refuses when work made outside the undone sessions still depends on rows it would delete."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from litkit.db import UndoConflictError, items_written, record_session_parent, undo_session
from litkit.services import Workspace, ingest, knowledge, notes_chats, reviews, search, sources
from tests._pdf_helpers import make_pdf

ERRORS = "Error rate fell by 35 percent across 240 participants"
FATIGUE = "Fatigue predicted medication errors among junior staff"


class TestUndoDependents(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ws = Workspace(tmp.name)
        self.addCleanup(self.ws.close)
        make_pdf(self.ws.inbox_dir / "p.pdf", f"Sleep in Nurses\nAlice Smith\n2025\n{ERRORS}.\n{FATIGUE}.")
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

    def test_undo_update_only_reverts_changed_columns(self) -> None:
        # Simulate an unlogged column backfill (like page_labels_json) after an agent updated card_json
        sources.set_card(self.ws, self.src["id"], {"summary": "AI summary"}, actor="agent", session_id="card-ses")
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("sources", {"id": self.src["id"]}, {"page_labels_json": '["i"]'})
        undo_session(self.ws.db, ["card-ses"])
        row = self.ws.db.conn.execute("SELECT card_json, page_labels_json FROM sources WHERE id = ?", (self.src["id"],)).fetchone()
        self.assertIsNone(row["card_json"])
        self.assertEqual(row["page_labels_json"], '["i"]')

    def test_undo_scoped_to_turn_revision_range_leaves_earlier_turns_intact(self) -> None:
        f1 = self._finding("chat-ses", ERRORS)
        rev_after_t1 = int(self.ws.db.conn.execute("SELECT MAX(rev_id) FROM revisions").fetchone()[0])
        f2 = self._finding("chat-ses", FATIGUE)
        rev_after_t2 = int(self.ws.db.conn.execute("SELECT MAX(rev_id) FROM revisions").fetchone()[0])

        # Undoing Turn 2 alone must remove ONLY f2, leaving f1 untouched
        res = undo_session(self.ws.db, ["chat-ses"], after_rev_id=rev_after_t1, max_rev_id=rev_after_t2)
        self.assertGreaterEqual(res["reverted_deltas"], 1)
        self.assertIsNotNone(knowledge.get_item(self.ws, f1["id"]))
        with self.assertRaises(LookupError):
            knowledge.get_item(self.ws, f2["id"])

        # Turn 2 depending on Turn 1 blocks undoing Turn 1 alone
        rev_before_t3 = int(self.ws.db.conn.execute("SELECT MAX(rev_id) FROM revisions").fetchone()[0])
        knowledge.update_item(self.ws, f1["id"], {"scope_text": "edited in turn 3"}, actor="agent", session_id="chat-ses")
        with self.assertRaises(UndoConflictError):
            undo_session(self.ws.db, ["chat-ses"], after_rev_id=0, max_rev_id=rev_after_t1)
        self.assertEqual(knowledge.get_item(self.ws, f1["id"])["scope_text"], "edited in turn 3")

    def test_undo_older_eval_finding_does_not_clobber_newer_manuscript_citation_link(self) -> None:
        from litkit.services import reviews

        dossier = ingest.create_manuscript_dossier(self.ws, "Draft Thesis", actor="human")
        ms_id = dossier["source"]["id"]
        ev_id = dossier["evaluation_id"]
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.insert_row(
                "manuscript_citations",
                {
                    "id": "cit-1",
                    "source_id": ms_id,
                    "entry_type": "occurrence",
                    "style": "author_year",
                    "ref_key": "Smith 2025",
                    "ref_text": "Smith (2025)",
                    "authors_json": '["Alice Smith"]',
                    "year": 2025,
                    "title": "Sleep in Nurses",
                    "doi": "",
                    "matched_source_id": self.src["id"],
                    "page": 1,
                    "line_no": 1,
                    "section": "",
                    "citing_text": "Smith (2025) showed errors fell.",
                    "quoted_text": "",
                    "quote_match": "",
                    "flags_json": "[]",
                    "ref_freq": 1,
                    "finding_id": None,
                    "created_at": "2026-01-01T00:00:00Z",
                },
                {"id": "cit-1"},
            )
        f1 = reviews.record_eval_finding(
            self.ws, ev_id, category="cited_claims", verdict_kind="supported",
            payload={"citation_id": "cit-1"}, ai_comment="v1", actor="agent", session_id="eval-1",
        )
        f2 = reviews.record_eval_finding(
            self.ws, ev_id, category="cited_claims", verdict_kind="overstated",
            payload={"citation_id": "cit-1"}, ai_comment="v2", actor="agent", session_id="eval-2",
        )
        self.assertEqual(f1["id"], f2["id"])  # updates the linked finding
        # Undoing eval-1 must refuse because eval-2 modified both the finding and manuscript_citations
        with self.assertRaises(UndoConflictError):
            undo_session(self.ws.db, ["eval-1"])
        cit_row = self.ws.db.conn.execute("SELECT finding_id FROM manuscript_citations WHERE id = 'cit-1'").fetchone()
        self.assertEqual(cit_row["finding_id"], f2["id"])

    def test_undo_inbox_file_reverts_auto_linked_work(self) -> None:
        # Pre-existing cited work matching a second paper that arrives later via agent inbox_file
        work = sources.add_work(self.ws, reference_text="Bob Jones (2024). Night Shift Recovery.", title="Night Shift Recovery", authors=["Bob Jones"], year=2024, actor="human")
        self.assertIsNone(work["matched_source_id"])

        make_pdf(self.ws.inbox_dir / "night.pdf", "Night Shift Recovery\nBob Jones\n2024\nRecovery reduced errors.")
        inbox_id = ingest.inbox_list(self.ws)[0]["inbox_id"]
        src2 = ingest.inbox_file(
            self.ws, inbox_id, title="Night Shift Recovery", authors=["Bob Jones"], year=2024, actor="agent", session_id="file-night",
        )
        linked = self.ws.db.conn.execute("SELECT matched_source_id FROM works WHERE id = ?", (work["id"],)).fetchone()
        self.assertEqual(linked["matched_source_id"], src2["id"])

        # Undoing file-night must succeed cleanly and restore works.matched_source_id to NULL
        undo_session(self.ws.db, ["file-night"])
        unlinked = self.ws.db.conn.execute("SELECT matched_source_id FROM works WHERE id = ?", (work["id"],)).fetchone()
        self.assertIsNone(unlinked["matched_source_id"])
        self.assertIsNone(self.ws.db.conn.execute("SELECT 1 FROM sources WHERE id = ?", (src2["id"],)).fetchone())

    def test_undo_transcript_block_restores_normalized_search_unit(self) -> None:
        tr_path = self.ws.root / "tr_norm.txt"
        tr_path.write_text("P1: Cafe\u0301 \ufb01ndings\u00ad improved shift alertness significantly.\n", encoding="utf-8")
        tr = ingest.ingest_transcript(self.ws, tr_path, title="Norm Interview", actor="human")
        blk = self.ws.db.conn.execute(
            "SELECT block_id, text FROM source_blocks WHERE source_id = ?", (tr["id"],)
        ).fetchone()
        self.assertIsNotNone(blk)
        uid = f"chunk:{tr['id']}:{blk['block_id']}"
        before_su = self.ws.db.conn.execute(
            "SELECT unit_kind, text, embed_text FROM search_units WHERE unit_id = ?", (uid,)
        ).fetchone()
        self.assertIn("Café findings improved", before_su["text"])
        with self.ws.db.transaction(actor="agent", session_id="tr-edit", tool="edit_blk") as tx:
            tx.update_row(
                "source_blocks",
                {"source_id": tr["id"], "block_id": blk["block_id"]},
                {"text": "P1: Temporarily edited transcript line."},
            )
        undo_session(self.ws.db, ["tr-edit"])
        after_su = self.ws.db.conn.execute(
            "SELECT unit_kind, text, embed_text FROM search_units WHERE unit_id = ?", (uid,)
        ).fetchone()
        self.assertEqual(dict(after_su), dict(before_su))

    def test_rev1_items_written_excludes_dropped_items_and_is_read_only(self) -> None:
        f1 = self._finding("read-drop", ERRORS)
        f2 = self._finding("read-drop", FATIGUE)
        # Drop f1 within the same session
        knowledge.drop_item(self.ws, f1["id"], actor="agent", session_id="read-drop")

        traced_sql: list[str] = []
        self.ws.db._conn.set_trace_callback(traced_sql.append)
        try:
            written = items_written(self.ws.db, "read-drop")
        finally:
            self.ws.db._conn.set_trace_callback(None)

        self.assertEqual(written, [f2["id"]])
        self.assertFalse(
            any("BEGIN IMMEDIATE" in sql.upper() for sql in traced_sql),
            f"items_written must be read-only, saw SQL: {traced_sql}",
        )

    def test_rev2_undo_session_blocks_on_json_references(self) -> None:
        # (a) Another session's source_rq_coverage referencing an agent quote via quote_ids_json blocks Undo
        rq_h = knowledge.create_item(self.ws, kind="question", statement="Human RQ?", actor="human")
        q = knowledge.add_quote(self.ws, self.src["id"], ERRORS, actor="agent", session_id="s-quote")
        sources.set_rq_coverage(
            self.ws,
            self.src["id"],
            rq_h["id"],
            "addressed",
            quote_ids=[q["id"]],
            actor="agent",
            session_id="s-cov",
        )
        msg = self._refused("s-quote")
        self.assertIn("source rq coverage (1)", msg)
        self.assertIn("s-cov", msg)

        # (b) Human review referencing an agent RQ via reviews.questions_json blocks Undo
        rq_a = knowledge.create_item(self.ws, kind="question", statement="Agent RQ?", actor="agent", session_id="s-rq")
        reviews.create_review(self.ws, "rev-1", title="Rev 1", questions=[rq_a["id"]])
        self.assertIn("reviews (1)", self._refused("s-rq"))

        # (c) Same session creating quote + source_rq_coverage can be undone cleanly
        q2 = knowledge.add_quote(self.ws, self.src["id"], FATIGUE, actor="agent", session_id="s-same")
        rq_same = knowledge.create_item(self.ws, kind="question", statement="Same RQ?", actor="agent", session_id="s-same")
        sources.set_rq_coverage(self.ws, self.src["id"], rq_same["id"], "addressed", quote_ids=[q2["id"]], actor="agent", session_id="s-same")
        undo_session(self.ws.db, ["s-same"])
        self.assertIsNone(self.ws.db.conn.execute("SELECT id FROM quotes WHERE id = ?", (q2["id"],)).fetchone())

    def test_undo_chat_message_reverts_and_deletes_message(self) -> None:
        ch = notes_chats.create_chat(self.ws, kind="reader", source_id=self.src["id"], title="Reader")
        rev0 = int(self.ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0])
        f1 = self._finding("chat-s1", ERRORS)
        rev1 = int(self.ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0])
        f2 = self._finding("chat-s1", FATIGUE)
        rev2 = int(self.ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0])

        notes_chats.append_chat_message(self.ws, ch["id"], role="user", content="Turn 1")
        notes_chats.append_chat_message(
            self.ws, ch["id"], role="assistant", content="Reply 1",
            extra={"session_id": "chat-s1", "rev_after": rev0, "rev_max": rev1, "ts": "2026-01-01T00:00:01Z"},
        )
        notes_chats.append_chat_message(self.ws, ch["id"], role="user", content="Turn 2")
        notes_chats.append_chat_message(
            self.ws, ch["id"], role="assistant", content="Reply 2",
            extra={"session_id": "chat-s1", "rev_after": rev1, "rev_max": rev2, "ts": "2026-01-01T00:00:02Z"},
        )

        res = notes_chats.undo_chat_message(
            self.ws, ch["id"], 3,
            expected_ts="2026-01-01T00:00:02Z",
            expected_session_id="chat-s1",
        )
        self.assertTrue(res["deleted_message"])
        self.assertTrue(res["deleted_user_message"])
        self.assertGreaterEqual(len(res["undone_revisions"]), 1)
        self.assertEqual([m["content"] for m in res["chat"]["messages"]], ["Turn 1", "Reply 1"])
        self.assertIsNotNone(knowledge.get_item(self.ws, f1["id"]))
        with self.assertRaises(LookupError):
            knowledge.get_item(self.ws, f2["id"])

    def test_undo_chat_message_earlier_turn_and_non_user_predecessor(self) -> None:
        ch = notes_chats.create_chat(self.ws, kind="reader", source_id=self.src["id"], title="Reader")
        rev0 = int(self.ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0])
        notes_chats.append_chat_message(self.ws, ch["id"], role="user", content="Turn 1")
        notes_chats.append_chat_message(
            self.ws, ch["id"], role="assistant", content="Reply 1",
            extra={"session_id": "chat-e1", "rev_after": rev0, "rev_max": rev0, "ts": "2026-01-01T00:00:01Z"},
        )
        notes_chats.append_chat_message(self.ws, ch["id"], role="user", content="Turn 2")
        notes_chats.append_chat_message(
            self.ws, ch["id"], role="assistant", content="Reply 2",
            extra={"session_id": "chat-e1", "rev_after": rev0, "rev_max": rev0, "ts": "2026-01-01T00:00:02Z"},
        )
        notes_chats.append_chat_message(self.ws, ch["id"], role="notice", content="Compacted")
        notes_chats.append_chat_message(
            self.ws, ch["id"], role="assistant", content="Orphan reply",
            extra={"session_id": "chat-e1", "rev_after": rev0, "rev_max": rev0, "ts": "2026-01-01T00:00:03Z"},
        )

        # Undoing an earlier turn deletes only that turn's user+assistant pair
        r1 = notes_chats.undo_chat_message(self.ws, ch["id"], 1, expected_ts="2026-01-01T00:00:01Z")
        self.assertTrue(r1["deleted_user_message"])
        self.assertEqual([m["content"] for m in r1["chat"]["messages"]], ["Turn 2", "Reply 2", "Compacted", "Orphan reply"])

        # Undoing an assistant reply preceded by a notice deletes only the reply, keeping the notice
        r2 = notes_chats.undo_chat_message(self.ws, ch["id"], 3, expected_ts="2026-01-01T00:00:03Z")
        self.assertFalse(r2["deleted_user_message"])
        self.assertEqual([m["content"] for m in r2["chat"]["messages"]], ["Turn 2", "Reply 2", "Compacted"])

        # Seed session_id + context_state_json and verify emptying all turns clears stale session & context usage
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row(
                "chats",
                {"id": ch["id"]},
                {
                    "session_id": "chat-e1",
                    "context_state_json": '{"sid":"chat-e1","usage":{"tokens":1200,"limit":8000}}',
                    "session_policy_sig": "sig-1",
                },
            )
        r3 = notes_chats.undo_chat_message(self.ws, ch["id"], 1, expected_ts="2026-01-01T00:00:02Z")
        self.assertTrue(r3["deleted_user_message"])
        self.assertEqual([m["content"] for m in r3["chat"]["messages"]], ["Compacted"])
        self.assertIsNone(r3["chat"]["session_id"])
        self.assertIsNone(r3["chat"]["context_usage"])

    def test_undo_chat_message_nothing_to_undo_always_succeeds(self) -> None:
        ch = notes_chats.create_chat(self.ws, kind="reader", source_id=self.src["id"], title="Reader")
        rev0 = int(self.ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0])
        # (a) Read-only turn (rev_after == rev_max) succeeds even if guard_active would raise
        notes_chats.append_chat_message(self.ws, ch["id"], role="user", content="Read-only Q")
        notes_chats.append_chat_message(
            self.ws, ch["id"], role="assistant", content="Read-only A",
            extra={"session_id": "chat-ro", "rev_after": rev0, "rev_max": rev0, "ts": "2026-01-01T00:00:01Z"},
        )
        # (b) Already-undone turn also has nothing left to undo
        f = self._finding("chat-done", ERRORS)
        rev1 = int(self.ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0])
        undo_session(self.ws.db, ["chat-done"])
        notes_chats.append_chat_message(
            self.ws, ch["id"], role="assistant", content="Already undone A",
            extra={"session_id": "chat-done", "rev_after": rev0, "rev_max": rev1, "ts": "2026-01-01T00:00:02Z"},
        )
        # (c) Assistant message with no session_id
        notes_chats.append_chat_message(
            self.ws, ch["id"], role="assistant", content="(stopped)",
            extra={"stopped": True, "ts": "2026-01-01T00:00:03Z"},
        )
        # Human edit elsewhere in the workspace must not affect no-op message undos
        knowledge.create_item(self.ws, kind="question", statement="Human Q?", actor="human")

        def _always_busy(_sids: list[str]) -> None:
            raise UndoConflictError("busy")

        r_stopped = notes_chats.undo_chat_message(self.ws, ch["id"], 3, guard_active=_always_busy)
        self.assertEqual(r_stopped["undone_revisions"], [])
        self.assertTrue(r_stopped["deleted_message"])
        self.assertFalse(r_stopped["deleted_user_message"])

        r_done = notes_chats.undo_chat_message(self.ws, ch["id"], 2, guard_active=_always_busy)
        self.assertEqual(r_done["undone_revisions"], [])
        self.assertTrue(r_done["deleted_message"])
        self.assertFalse(r_done["deleted_user_message"])

        r_ro = notes_chats.undo_chat_message(self.ws, ch["id"], 1, guard_active=_always_busy)
        self.assertEqual(r_ro["undone_revisions"], [])
        self.assertTrue(r_ro["deleted_message"])
        self.assertTrue(r_ro["deleted_user_message"])
        self.assertEqual([m["content"] for m in r_ro["chat"]["messages"]], [])
        self.assertIsNotNone(f)

    def test_undo_chat_message_conflict_keeps_message(self) -> None:
        ch = notes_chats.create_chat(self.ws, kind="reader", source_id=self.src["id"], title="Reader")
        rev0 = int(self.ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0])
        f1 = self._finding("chat-conf", ERRORS)
        rev1 = int(self.ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0])
        notes_chats.append_chat_message(self.ws, ch["id"], role="user", content="Extract")
        notes_chats.append_chat_message(
            self.ws, ch["id"], role="assistant", content="Extracted f1",
            extra={"session_id": "chat-conf", "rev_after": rev0, "rev_max": rev1, "ts": "2026-01-01T00:00:05Z"},
        )
        knowledge.check_item(self.ws, f1["id"], "accept", actor="human")

        with self.assertRaises(UndoConflictError):
            notes_chats.undo_chat_message(self.ws, ch["id"], 1)

        # Message and approved finding must both remain intact
        row = self.ws.db.conn.execute("SELECT messages_json FROM chats WHERE id = ?", (ch["id"],)).fetchone()
        import json as _json
        self.assertEqual(len(_json.loads(row["messages_json"])), 2)
        self.assertIsNotNone(knowledge.get_item(self.ws, f1["id"]))

        # Guard: non-assistant or mismatched expected_ts refused
        with self.assertRaises(ValueError):
            notes_chats.undo_chat_message(self.ws, ch["id"], 0)
        with self.assertRaises(ValueError):
            notes_chats.undo_chat_message(self.ws, ch["id"], 1, expected_ts="wrong-ts")


if __name__ == "__main__":
    unittest.main()

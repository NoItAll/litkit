"""What points at a record keeps working, or says so, once that record is renamed, edited, or deleted."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
import pymupdf

from litkit import cluster_tree
from litkit.db import embed_key, undo_session
from litkit.services import Workspace, ingest, knowledge, notes_chats, proposals, reviews, search, sources, synthesis

TEXT = "The trial improved recall by 40 percent in adults after one month."


class TestReferences(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.ws = Workspace(self.tmp / "ws")
        self.addCleanup(self.ws.close)
        self.p1, self.p2 = self.paper("alpha-2020"), self.paper("beta-2021")

    def paper(self, slug: str) -> dict:
        doc = pymupdf.open()
        doc.new_page().insert_text((72, 72), f"{slug}\n{TEXT}")
        path = self.tmp / f"{slug}.pdf"
        doc.save(str(path))
        doc.close()
        src = ingest.ingest_pdf(self.ws, path, title=slug, authors=["A B"], year=2020, actor="human")
        return sources.rename_source(self.ws, src["id"], slug) if src["slug"] != slug else src

    def item(self, statement: str, *, kind: str = "finding", actor: str = "human", src: dict | None = None) -> dict:
        src = src or self.p1
        if kind == "question":
            return knowledge.create_item(self.ws, kind=kind, statement=statement, actor=actor)
        q = knowledge.add_quote(self.ws, src["id"], TEXT, page=1, actor=actor)
        return knowledge.create_item(self.ws, kind=kind, statement=statement, source_id=src["id"], quote_ids=[q["id"]], actor=actor)

    def contested(self, iid: str) -> bool:
        return any(o["who"] == "contests" and not o["settled"] for o in knowledge.get_item(self.ws, iid)["objections"])

    def test_objections_end_with_the_contesting_claim(self) -> None:
        for how in ("drop", "source", "reject", "retract"):
            with self.subTest(how):
                target = self.item(f"Recall improved ({how}).")
                other = self.item(f"Recall did not improve ({how}).", src=self.p2)
                knowledge.link_items(self.ws, other["id"], "contests", target["id"])
                self.assertTrue(self.contested(target["id"]))
                if how == "drop":
                    knowledge.drop_item(self.ws, other["id"])
                elif how == "source":
                    sources.delete_source(self.ws, self.p2["id"], delete_item_ids=[other["id"]])
                elif how == "reject":
                    knowledge.check_item(self.ws, other["id"], "reject", note="wrong")
                else:
                    knowledge.retract_item(self.ws, other["id"], "wrong")
                self.assertFalse(self.contested(target["id"]))
                if how == "source":
                    self.p2 = self.paper("beta-2021")

    def test_dropped_question_leaves_its_reviews(self) -> None:
        rq, keep = self.item("Does it help?", kind="question"), self.item("For whom?", kind="question")
        rev = reviews.create_review(self.ws, "r1", title="R", questions=[rq["id"], keep["id"]])
        knowledge.drop_item(self.ws, rq["id"])
        self.assertEqual([q if isinstance(q, str) else q["id"] for q in reviews.get_review(self.ws, rev["id"])["questions"]], [keep["id"]])

    def test_deleted_collection_never_widens_a_scope(self) -> None:
        col = sources.upsert_collection(self.ws, "Trials", actor="human")
        sources.add_to_collection(self.ws, self.p1["id"], "Trials", actor="human")
        rev = reviews.create_review(self.ws, "r1", title="R", scope={"collections": ["Trials"]})
        sources.delete_collection(self.ws, col["id"], actor="human")
        self.assertEqual(search.resolve_scope(self.ws, reviews.get_review(self.ws, rev["id"])["scope"]), [])

    def test_blind_quotes_must_be_in_the_source(self) -> None:
        rev = reviews.create_review(self.ws, "r1", title="R", columns=[{"key": "n", "label": "N"}])
        with self.assertRaisesRegex(ValueError, "cell 'n'"):
            reviews.blind_write(self.ws, rev["id"], self.p1["id"], cells={"n": {"value": "9", "quote": "The trial enrolled 900 invented adults."}})
        reviews.blind_write(self.ws, rev["id"], self.p1["id"], cells={"n": {"value": "9", "quote": TEXT}})

    def test_rename_reaches_every_written_slug(self) -> None:
        ws, sid = self.ws, self.p1["id"]
        note = notes_chats.upsert_note(ws, "n", title="N", body_md="[[alpha-2020]], [[alpha-2020#p1|a]], [[map:alpha-2020]], [[alpha-2020-b]] alpha-2020")
        notes_chats.create_note_version(ws, note["id"], name="v1", actor="human")
        rev = reviews.create_review(ws, "r1", title="R", scope={"sources": ["alpha-2020"]})
        chat = notes_chats.create_chat(ws, kind="synth", title="C", scope={"linked_refs": ["alpha-2020", "beta-2021"]})
        prop = proposals.create_proposal(ws, kind="edit", target_type="profile", target_id="alpha-2020:n", after={"value": "40"}, actor="agent", model="m/1")
        viz_spec = {
            "title": "alpha-2020 overview",
            "citations": ["alpha-2020", "alpha-2020#p1", "alpha-2020, p. 2", "alpha-2020-b"],
            "nodes": [{"label": "alpha-2020", "citations": ["alpha-2020#p3"]}],
        }
        with ws.db.transaction(actor="human", tool="viz", summary="seed viz") as tx:
            tx.insert_row(
                "visualizations",
                {"id": "viz-1", "slug": "viz-1", "title": "V", "spec_json": json.dumps(viz_spec), "scope_json": "{}", "owner": "human", "origin_actor": "human", "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"},
                {"id": "viz-1"},
            )
        sources.rename_source(ws, sid, "gamma-2020")
        want = "[[gamma-2020]], [[gamma-2020#p1|a]], [[map:gamma-2020]], [[alpha-2020-b]] alpha-2020"
        self.assertEqual(notes_chats.get_note(ws, note["id"])["body_md"], want)
        self.assertEqual(ws.db.conn.execute("SELECT body_md FROM note_versions").fetchone()[0], want)
        self.assertEqual(search.resolve_scope(ws, reviews.get_review(ws, rev["id"])["scope"]), [sid])
        self.assertEqual(json.loads(ws.db.conn.execute("SELECT scope_json FROM chats WHERE id = ?", (chat["id"],)).fetchone()[0])["linked_refs"], ["gamma-2020", "beta-2021"])
        got_viz = json.loads(ws.db.conn.execute("SELECT spec_json FROM visualizations WHERE id = 'viz-1'").fetchone()[0])
        self.assertEqual(got_viz["title"], "alpha-2020 overview")
        self.assertEqual(got_viz["citations"], ["gamma-2020", "gamma-2020#p1", "gamma-2020, p. 2", "alpha-2020-b"])
        self.assertEqual(got_viz["nodes"], [{"label": "alpha-2020", "citations": ["gamma-2020#p3"]}])
        self.assertEqual(prop["target_id"], f"{sid}:n")
        self.assertEqual([p["id"] for p in proposals.list_proposals(ws)], [prop["id"]])

    def test_marks_go_stale_with_their_sentence_or_evidence(self) -> None:
        ws, fn = self.ws, self.item("Recall improved.")
        note = notes_chats.upsert_note(ws, "n", title="N", body_md=f"- Recall improved [[{fn['id']}]]. Sleep matters.\n- Age is irrelevant.")
        with self.assertRaisesRegex(ValueError, "not found verbatim"):
            notes_chats.set_note_marks(ws, note["id"], [{"text": "Never written.", "mark": "supported"}])
        marks = [{"text": "Recall improved.", "mark": "supported", "items": [fn["id"]]}, {"text": "Age is irrelevant.", "mark": "not_found"}]
        notes_chats.set_note_marks(ws, note["id"], marks)
        stale = lambda: [bool(m.get("stale")) for m in notes_chats.get_note(ws, note["id"])["marks"]]
        self.assertEqual(stale(), [False, False])
        notes_chats.upsert_note(ws, "n", title="N", body_md=f"1. Recall improved [[{fn['id']}]]. Sleep hardly matters.\n\nAge is irrelevant for adults.")
        self.assertEqual(stale(), [False, True])
        notes_chats.set_note_marks(ws, note["id"], notes_chats.get_note(ws, note["id"])["marks"])  # handed back: still stale
        self.assertEqual(stale(), [False, True])
        with self.assertRaisesRegex(ValueError, "not found verbatim"):
            notes_chats.set_note_marks(ws, note["id"], [{"text": "Fabricated.", "mark": "supported", "sentence": "fake"}])
        with self.assertRaisesRegex(ValueError, "not found verbatim"):
            notes_chats.set_note_marks(ws, note["id"], [{"text": "Fabricated.", "mark": "supported", "stale": True}])
        knowledge.check_item(ws, fn["id"], "reject", note="wrong")
        self.assertEqual(stale(), [True, True])
        self.assertEqual([m["mark"] for m in notes_chats.get_note(ws, note["id"])["marks"]], ["supported", "not_found"])

    def test_proposals_about_deleted_records_are_hidden_until_undo(self) -> None:
        ws, ai = self.ws, self.item("Agent claim.", actor="agent")
        proposals.create_proposal(ws, kind="edit", target_type="item", target_id=ai["id"], after={"statement": "Better."}, actor="agent", model="m/1")
        self.assertEqual((proposals.count_open(ws), len(proposals.list_proposals(ws))), (1, 1))
        knowledge.drop_item(ws, ai["id"], actor="agent", session_id="ses-drop")
        self.assertEqual((proposals.count_open(ws), len(proposals.list_proposals(ws))), (0, 0))
        undo_session(ws.db, ["ses-drop"])
        self.assertEqual((proposals.count_open(ws), len(proposals.list_proposals(ws))), (1, 1))

    def test_clusters_group_by_similarity(self) -> None:
        ws = self.ws
        ids = {s: self.item(s)["id"] for s in ("Spaced practice improved recall scores.", "Sleep loss slowed reaction times.",
                                               "Spaced practice raised recall later.", "Sleep loss slowed attention times.")}
        spaced = {i for s, i in ids.items() if s.startswith("Spaced")}
        members = lambda c: [{i for lab in g["labels"] for i in lab["items"]} for g in json.loads(c["groups_json"])]
        cl = synthesis.build_cluster(ws, "c1", groups_count=2)
        self.assertEqual(cl["method"], "tfidf")
        self.assertIn(spaced, members(cl))
        with self.assertRaisesRegex(ValueError, "exists"):
            synthesis.build_cluster(ws, "c1", groups_count=3)
        # With a vector for every entry, meaning decides: here the vectors pair the claims the other way round.
        s, vecs = search.embedding_settings(ws), {}
        for n, iid in enumerate(ids.values()):
            h = ws.db.conn.execute("SELECT embed_hash FROM search_units WHERE ref_id = ?", (iid,)).fetchone()[0]
            vecs[embed_key(s.provider, s.model, s.doc, h)] = np.eye(2, dtype=np.float32)[n // 2]
        with ws.db.transaction(actor="human", tool="t", summary="t") as tx:
            ws.embeddings.put(tx, s.provider, s.model, list(vecs.items()))
        cl = synthesis.build_cluster(ws, "c2", groups_count=2)
        self.assertEqual(cl["method"], f"embedding:{s.model}")
        self.assertIn(set(list(ids.values())[:2]), members(cl))

    def test_group_similar_is_total_and_deterministic(self) -> None:
        X = np.random.default_rng(1).random((300, 20), dtype=np.float32)
        a = cluster_tree.group_similar(X, 6)
        self.assertEqual(a, cluster_tree.group_similar(X, 6))
        self.assertEqual((len(a), sorted(i for g in a for i in g)), (6, list(range(300))))
        self.assertEqual(cluster_tree.group_similar(X[:3], 9), [[0], [1], [2]])


if __name__ == "__main__":
    unittest.main()

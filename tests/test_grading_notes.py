"""Tests for Grading-scoped notes: CRUD, folder isolation, reference isolation, search/agent/export isolation."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from litkit.api.agent_app import SessionInfo, create_agent_app
from litkit.api.human_app import create_human_app
from litkit.db import AuthorityError
from litkit.export import export_workspace_bundle
from litkit.export.workspace import export_note
from litkit.services import (
    Workspace,
    checking,
    ingest,
    knowledge,
    notes_chats,
    search,
    sources,
    todos,
)
from tests._pdf_helpers import make_pdf
from tests.asgi_client import TestClient


class TestGradingNotes(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.ws = Workspace(self.tmp / "ws")
        self.addCleanup(self.ws.close)
        pdf = make_pdf(self.tmp / "alpha.pdf", "Alpha Study\nThe trial improved recall by 40 percent in adults.")
        src = ingest.ingest_pdf(self.ws, pdf, title="Alpha Study", authors=["A. Author"], year=2024, actor="human")
        self.paper = sources.rename_source(self.ws, src["id"], "alpha-2024")

    def test_folders_and_notes_isolated_by_scope(self) -> None:
        rf = notes_chats.create_note_folder(self.ws, "Shared Name", scope="research", actor="human")
        gf = notes_chats.create_note_folder(self.ws, "Shared Name", scope="grading", actor="human")
        gsub = notes_chats.create_note_folder(self.ws, "Cohort A", parent_id=gf["id"], scope="grading", actor="human")

        self.assertEqual([f["id"] for f in notes_chats.list_note_folders(self.ws, scope="research")], [rf["id"]])
        self.assertEqual(
            {f["id"] for f in notes_chats.list_note_folders(self.ws, scope="grading")},
            {gf["id"], gsub["id"]},
        )

        # Cross-scope parent/folder assignment must be rejected
        with self.assertRaises(ValueError):
            notes_chats.create_note_folder(self.ws, "Bad", parent_id=rf["id"], scope="grading", actor="human")
        with self.assertRaises(ValueError):
            notes_chats.update_note_folder(self.ws, gsub["id"], parent_id=rf["id"], actor="human")

        rn = notes_chats.upsert_note(self.ws, "r-note", title="Research Note", body_md="Research body", folder_id=rf["id"], scope="research")
        gn = notes_chats.upsert_note(self.ws, "g-note", title="Grading Note", body_md="Grading body", folder_id=gsub["id"], scope="grading")

        self.assertEqual([n["id"] for n in notes_chats.list_notes(self.ws, scope="research")], [rn["id"]])
        self.assertEqual([n["id"] for n in notes_chats.list_notes(self.ws, scope="grading")], [gn["id"]])
        self.assertEqual(gn["scope"], "grading")
        self.assertEqual(gn["folder_path"], "Shared Name / Cohort A")

        # Cross-scope folder move on note must fail
        with self.assertRaises(ValueError):
            notes_chats.update_note_meta(self.ws, gn["slug"], folder_id=rf["id"], actor="human")
        with self.assertRaises(ValueError):
            notes_chats.update_note_meta(self.ws, rn["slug"], folder_id=gf["id"], actor="human")

        # Cross-scope get_note raises LookupError; explicit cross-scope upsert_note raises ValueError (slug collision)
        with self.assertRaises(LookupError):
            notes_chats.get_note(self.ws, gn["slug"], scope="research")
        with self.assertRaises(LookupError):
            notes_chats.get_note(self.ws, rn["slug"], scope="grading")
        with self.assertRaises(ValueError):
            notes_chats.upsert_note(self.ws, gn["slug"], title="Hijack", body_md="x", scope="research")
        with self.assertRaises(ValueError):
            notes_chats.upsert_note(self.ws, rn["slug"], title="Hijack", body_md="x", scope="grading")

        # Cross-scope append_to_note: explicit update raises ValueError; create_title disambiguates slug
        with self.assertRaises(ValueError):
            notes_chats.append_to_note(self.ws, gn["slug"], "Attempt append", scope="research")
        with self.assertRaises(LookupError):
            notes_chats.append_to_note(self.ws, "missing-slug", "Attempt append", scope="research")
        created_disambig = notes_chats.append_to_note(
            self.ws, gn["slug"], "Research note with same base slug", create_title="Research Copy", scope="research"
        )
        self.assertEqual(created_disambig["scope"], "research")
        self.assertNotEqual(created_disambig["slug"], gn["slug"])
        self.assertTrue(created_disambig["slug"].startswith(f"{gn['slug']}-"))
        # Original grading note untouched
        self.assertEqual(notes_chats.get_note(self.ws, gn["slug"], scope="grading")["body_md"], "Grading body")

        # Grading notes cannot be evidence, assigned to projects, agent-written, or marked
        proj = notes_chats.create_synth_project(self.ws, title="P1", actor="human")
        with self.assertRaises(ValueError):
            notes_chats.upsert_note(self.ws, gn["slug"], title="G", body_md="x", scope="grading", include_in_evidence=True)
        with self.assertRaises(ValueError):
            notes_chats.update_note_meta(self.ws, gn["slug"], include_in_evidence=True, actor="human")
        with self.assertRaises(ValueError):
            notes_chats.update_note_meta(self.ws, gn["slug"], project_id=proj["id"], actor="human")
        with self.assertRaises(AuthorityError):
            notes_chats.upsert_note(self.ws, "ai-g", title="AI", body_md="x", scope="grading", actor="agent")
        with self.assertRaises(LookupError):
            notes_chats.set_note_marks(self.ws, gn["slug"], [{"text": "Grading body", "mark": "supported"}])

    def test_references_strictly_scoped_to_grading_vs_research(self) -> None:
        rn = notes_chats.upsert_note(self.ws, "res-note", title="Research Alpha", body_md="Links [[notes/grade-a]] and [[alpha-2024]]", scope="research")
        ga = notes_chats.upsert_note(self.ws, "grade-a", title="Rubric Calibration", body_md="See [[notes/grade-b]] and [[alpha-2024]] and [[notes/res-note]]", scope="grading")
        gb = notes_chats.upsert_note(self.ws, "grade-b", title="Cohort Summary", body_md="Back to [[notes/grade-a]]", scope="grading")

        # Suggest in research excludes grading notes
        res_sug = notes_chats.suggest_references(self.ws, "", scope="research")
        res_targets = {it["target"] for it in res_sug["items"]}
        self.assertIn("notes/res-note", res_targets)
        self.assertIn("alpha-2024", res_targets)
        self.assertNotIn("notes/grade-a", res_targets)
        self.assertNotIn("notes/grade-b", res_targets)

        # Suggest in grading includes ONLY grading notes
        grd_sug = notes_chats.suggest_references(self.ws, "", scope="grading")
        self.assertEqual({it["target"] for it in grd_sug["items"]}, {"notes/grade-a", "notes/grade-b"})
        self.assertTrue(all(it["kind"] == "note" for it in grd_sug["items"]))
        self.assertEqual(notes_chats.suggest_references(self.ws, "Calib", scope="grading")["items"][0]["target"], "notes/grade-a")
        self.assertEqual(notes_chats.suggest_references(self.ws, "", kind="paper", scope="grading")["items"], [])

        # Resolve in research refuses grading notes (prefixed or bare)
        with self.assertRaises(LookupError):
            notes_chats.resolve_reference(self.ws, "notes/grade-a", scope="research")
        with self.assertRaises(LookupError):
            notes_chats.resolve_reference(self.ws, "grade-a", scope="research")
        self.assertEqual(notes_chats.resolve_reference(self.ws, "notes/res-note", scope="research")["id"], rn["id"])

        # Resolve in grading resolves ONLY grading notes and refuses research entities
        self.assertEqual(notes_chats.resolve_reference(self.ws, "notes/grade-a", scope="grading")["id"], ga["id"])
        self.assertEqual(notes_chats.resolve_reference(self.ws, "grade-b", scope="grading")["id"], gb["id"])
        for forbidden in ("notes/res-note", "res-note", "alpha-2024", "map:alpha-2024"):
            with self.assertRaises(LookupError, msg=f"grading resolve should reject {forbidden}"):
                notes_chats.resolve_reference(self.ws, forbidden, scope="grading")

        # Outgoing links & backlinks stay strictly within scope
        ga_links = notes_chats.get_note_links(self.ws, ga["slug"])
        self.assertEqual([o["ref"] for o in ga_links["outgoing"]], ["grade-b"])
        self.assertEqual([b["slug"] for b in ga_links["backlinks"]], ["grade-b"])

        rn_links = notes_chats.get_note_links(self.ws, rn["slug"])
        self.assertEqual([o["ref"] for o in rn_links["outgoing"]], ["alpha-2024"])
        self.assertEqual(rn_links["backlinks"], [])

        self.assertEqual(notes_chats.get_note_linked_sources(self.ws, ga["slug"]), [])

    def test_search_todos_rename_checking_export_and_claims_isolation(self) -> None:
        rn = notes_chats.upsert_note(
            self.ws,
            "res-todo",
            title="Research Plan",
            body_md="- [ ] Research task @due(2026-12-30)\nUniqueResearchToken",
            scope="research",
        )
        gn = notes_chats.upsert_note(
            self.ws,
            "grade-todo",
            title="Grading Checklist",
            body_md="- [ ] Grade thesis @due(2026-12-30)\nUniqueGradingSecret [[alpha-2024]]",
            scope="grading",
        )
        notes_chats.create_note_version(self.ws, gn["slug"], name="v1", actor="human")

        # Grading notes never enter Research search
        hits = search.search_workspace(self.ws, "UniqueGradingSecret", lexical=True)["hits"]
        self.assertEqual(hits, [])
        res_hits = search.search_workspace(self.ws, "UniqueResearchToken", lexical=True)["hits"]
        self.assertEqual(len(res_hits), 1)
        self.assertEqual(res_hits[0]["ref_id"], rn["id"])

        # TODOs strictly separated by scope; toggle preserves grading scope
        res_todos = todos.list_note_todos(self.ws, scope="research", today="2026-12-30")["items"]
        grd_todos = todos.list_note_todos(self.ws, scope="grading", today="2026-12-30")["items"]
        self.assertEqual([t["note_slug"] for t in res_todos], ["res-todo"])
        self.assertEqual([t["note_slug"] for t in grd_todos], ["grade-todo"])
        todos.toggle_note_todo(self.ws, "grade-todo", line_no=1, done=True, actor="human")
        self.assertEqual(notes_chats.get_note(self.ws, "grade-todo")["scope"], "grading")
        self.assertIn("- [x] Grade thesis", notes_chats.get_note(self.ws, "grade-todo")["body_md"])

        # Renaming a Research paper slug must NOT modify grading notes or their versions
        sources.rename_source(self.ws, self.paper["id"], "beta-2024")
        self.assertIn("[[alpha-2024]]", notes_chats.get_note(self.ws, "grade-todo")["body_md"])
        v1 = notes_chats.list_note_versions(self.ws, "grade-todo")[0]
        self.assertIn("[[alpha-2024]]", v1["body_md"])

        # Grading notes cannot be attached to claims, chats, or check queue
        with self.assertRaises(LookupError):
            knowledge.create_item(self.ws, kind="question", statement="RQ?", from_note_id=gn["id"], actor="human")
        with self.assertRaises(LookupError):
            notes_chats.create_chat(self.ws, kind="synth", title="C", note_id=gn["id"])
        q = knowledge.add_quote(self.ws, self.paper["id"], "The trial improved recall by 40 percent in adults.", page=1, actor="human")
        ai_item = knowledge.create_item(self.ws, kind="finding", statement="Recall improved.", source_id=self.paper["id"], quote_ids=[q["id"]], actor="agent", model="m/1")
        notes_chats.upsert_note(self.ws, "grade-cites-item", title="G", body_md=f"Mentions [[{ai_item['id']}]]", scope="grading")
        queue = checking.check_queue(self.ws, include_recent=False)
        self.assertFalse(any(g["kind"] == "note" and g["ref"] == "grade-cites-item" for g in queue["groups"]))

        # Exports segregate grading notes under manuscripts/notes/
        g2 = notes_chats.upsert_note(self.ws, "grade-link", title="Link Target", body_md="Target", scope="grading")
        notes_chats.upsert_note(self.ws, "grade-src", title="Source Grading", body_md=f"See [[notes/{g2['slug']}]] and [[notes/{rn['slug']}]]", scope="grading")
        single = export_note(self.ws, "grade-src")
        single_md = single.files["grade-src.md"].decode("utf-8")
        self.assertIn("*Grading note.*", single_md)
        self.assertIn("[Link Target](grade-link.md)", single_md)
        self.assertNotIn("res-todo.md", single_md)

        bundle = export_workspace_bundle(self.ws)
        self.assertIn("notes/res-todo.md", bundle.files)
        self.assertNotIn("notes/grade-todo.md", bundle.files)
        self.assertIn("manuscripts/notes/grade-todo.md", bundle.files)
        index_md = bundle.files["INDEX.md"].decode("utf-8")
        self.assertIn("## Grading Notes (Segregated)", index_md)
        self.assertIn("manuscripts/notes/grade-todo.md", index_md)

    def test_http_routes_and_agent_mcp_isolation(self) -> None:
        tok = "tok-grading-notes"
        app = create_human_app(self.ws, token=tok)
        client = TestClient(app, base_url="http://127.0.0.1:8765")
        client.get(f"/?token={tok}", follow_redirects=False)
        hdr = {"X-Litdesk": "1"}

        # Create grading folder and note via HTTP API
        rf = client.post("/api/note-folders", headers=hdr, json={"name": "Sem 1", "scope": "grading"})
        self.assertEqual(rf.status_code, 200)
        folder_id = rf.json()["id"]

        rn = client.put(
            "/api/notes/cohort-1",
            headers=hdr,
            json={"title": "Cohort 1", "body_md": "Check [[notes/cohort-2]]", "scope": "grading", "folder_id": folder_id, "create_only": True},
        )
        self.assertEqual(rn.status_code, 200)
        self.assertEqual(rn.json()["scope"], "grading")

        rn2 = client.put(
            "/api/notes/cohort-2",
            headers=hdr,
            json={"title": "Cohort 2", "body_md": "- [ ] Send feedback @due(2026-12-30)", "scope": "grading", "create_only": True},
        )
        self.assertEqual(rn2.status_code, 200)

        # Research listing must not see grading notes/folders
        self.assertEqual(client.get("/api/notes").json(), [])
        self.assertEqual(client.get("/api/note-folders").json(), [])
        self.assertEqual(len(client.get("/api/notes", params={"scope": "grading"}).json()), 2)
        self.assertEqual(len(client.get("/api/note-folders", params={"scope": "grading"}).json()), 1)

        # Reference endpoints enforce scope
        self.assertEqual(
            [it["target"] for it in client.get("/api/references/suggest", params={"scope": "grading"}).json()["items"]],
            ["notes/cohort-1", "notes/cohort-2"],
        )
        res_items = client.get("/api/references/suggest", params={"scope": "research"}).json()["items"]
        self.assertFalse(any(it["target"].startswith("notes/cohort-") for it in res_items))

        self.assertEqual(client.get("/api/references/resolve", params={"target": "notes/cohort-1", "scope": "research"}).status_code, 404)
        self.assertEqual(client.get("/api/references/resolve", params={"target": "notes/cohort-1", "scope": "grading"}).status_code, 200)
        self.assertEqual(client.get("/api/references/resolve", params={"target": "alpha-2024", "scope": "grading"}).status_code, 404)

        # Point-check rejected on grading note
        self.assertEqual(client.post("/api/notes/cohort-1/point-check", headers=hdr, json={}).status_code, 400)

        # TODO endpoint isolates grading vs research
        self.assertEqual(client.get("/api/note-todos", params={"today": "2026-12-30"}).json()["items"], [])
        self.assertEqual(len(client.get("/api/note-todos", params={"scope": "grading", "today": "2026-12-30"}).json()["items"]), 1)

        # Agent MCP cannot read or write grading notes
        ch = notes_chats.create_chat(self.ws, kind="synth", title="Agent Synth")
        with self.ws.db.transaction(actor="human", tool="test") as tx:
            tx.conn.execute("UPDATE chats SET session_id = 's1', propose_enabled = 1 WHERE id = ?", (ch["id"],))
        sessions = {"s1": SessionInfo(session_id="s1", agent="analyst-propose", model="m/1")}
        agent_app = create_agent_app(self.ws, session_lookup=lambda sid: sessions.get(sid))
        aclient = TestClient(agent_app)
        hdrs = {"X-OpenCode-Session": "s1"}

        list_r = aclient.post("/agent-mcp/call", headers=hdrs, json={"name": "note_read", "arguments": {}})
        self.assertEqual(list_r.status_code, 200)
        res_payload = list_r.json()["result"]
        self.assertEqual(res_payload["items"] if isinstance(res_payload, dict) else res_payload, [])

        get_r = aclient.post("/agent-mcp/call", headers=hdrs, json={"name": "note_read", "arguments": {"note_ref": "cohort-1"}})
        self.assertEqual(get_r.status_code, 404)

        write_r = aclient.post(
            "/agent-mcp/call",
            headers=hdrs,
            json={"name": "note_write", "arguments": {"mode": "append", "slug": "cohort-1", "body_md": "hijack"}},
        )
        self.assertEqual(write_r.status_code, 404)

    def test_v16_to_v17_migration_defaults_existing_notes_and_folders_to_research(self) -> None:
        import sqlite3
        from litkit.db import SCHEMA_VERSION

        self.assertGreaterEqual(SCHEMA_VERSION, 17)
        with tempfile.TemporaryDirectory() as tmp:
            ws_dir = Path(tmp) / "legacy_ws"
            ws1 = Workspace(ws_dir)
            ws1.close()
            db_path = ws_dir / ".litkit" / "litkit.db"
            conn = sqlite3.connect(db_path)
            try:
                conn.execute("PRAGMA foreign_keys = OFF")
                conn.execute("DROP TABLE notes")
                conn.execute("DROP TABLE note_folders")
                conn.execute(
                    """CREATE TABLE note_folders (
                        id TEXT PRIMARY KEY,
                        parent_id TEXT REFERENCES note_folders(id) ON DELETE SET NULL,
                        name TEXT NOT NULL,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    )"""
                )
                conn.execute(
                    """CREATE TABLE notes (
                        id TEXT PRIMARY KEY,
                        slug TEXT NOT NULL UNIQUE,
                        title TEXT NOT NULL,
                        body_md TEXT NOT NULL DEFAULT '',
                        marks_json TEXT NOT NULL DEFAULT '[]',
                        project_id TEXT,
                        folder_id TEXT REFERENCES note_folders(id) ON DELETE SET NULL,
                        include_in_evidence INTEGER NOT NULL DEFAULT 0,
                        owner TEXT NOT NULL DEFAULT 'human',
                        origin_actor TEXT NOT NULL DEFAULT 'human',
                        origin_model TEXT,
                        approved_at TEXT,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    )"""
                )
                conn.execute(
                    "INSERT INTO note_folders (id, parent_id, name, created_at, updated_at) VALUES ('nf-legacy', NULL, 'Legacy', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
                )
                conn.execute(
                    "INSERT INTO notes (id, slug, title, body_md, folder_id, created_at, updated_at) VALUES ('note-legacy', 'legacy', 'Legacy Note', 'hi', 'nf-legacy', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
                )
                conn.execute("DELETE FROM meta_schema WHERE version >= 17")
                conn.commit()
            finally:
                conn.close()

            ws2 = Workspace(ws_dir)
            try:
                self.assertEqual([f["id"] for f in notes_chats.list_note_folders(ws2, scope="research")], ["nf-legacy"])
                self.assertEqual(notes_chats.list_note_folders(ws2, scope="grading"), [])
                self.assertEqual([n["slug"] for n in notes_chats.list_notes(ws2, scope="research")], ["legacy"])
                self.assertEqual(notes_chats.list_notes(ws2, scope="grading"), [])
                gn = notes_chats.upsert_note(ws2, "new-grade", title="New Grade", body_md="ok", scope="grading")
                self.assertEqual(gn["scope"], "grading")
            finally:
                ws2.close()


if __name__ == "__main__":
    unittest.main()

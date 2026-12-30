"""Tests for Grading-scoped notes: CRUD, folder isolation, reference isolation, search/agent/export isolation."""
from __future__ import annotations

import json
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

    def test_v18_to_v19_migration_rebuilds_chats_for_grading_kind(self) -> None:
        import sqlite3
        from litkit.db import SCHEMA_VERSION

        self.assertGreaterEqual(SCHEMA_VERSION, 19)
        with tempfile.TemporaryDirectory() as tmp:
            ws_dir = Path(tmp) / "legacy_v18"
            ws1 = Workspace(ws_dir)
            existing = notes_chats.create_chat(ws1, kind="synth", title="Existing Synth")
            ws1.close()

            db_path = ws_dir / ".litkit" / "litkit.db"
            conn = sqlite3.connect(db_path)
            try:
                conn.execute("PRAGMA foreign_keys = OFF")
                conn.execute(
                    """CREATE TABLE chats_v18 (
                        id TEXT PRIMARY KEY,
                        kind TEXT NOT NULL CHECK (kind IN ('reader', 'synth', 'manuscript')),
                        source_id TEXT REFERENCES sources(id) ON DELETE CASCADE,
                        project_id TEXT REFERENCES synth_projects(id) ON DELETE SET NULL,
                        title TEXT NOT NULL DEFAULT '',
                        scope_json TEXT NOT NULL DEFAULT '{}',
                        note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
                        session_id TEXT,
                        model TEXT NOT NULL DEFAULT '',
                        thinking TEXT NOT NULL DEFAULT '',
                        session_policy_sig TEXT NOT NULL DEFAULT '',
                        propose_enabled INTEGER NOT NULL DEFAULT 0 CHECK (propose_enabled IN (0, 1)),
                        context_state_json TEXT NOT NULL DEFAULT '{}',
                        saved_items_json TEXT NOT NULL DEFAULT '[]',
                        messages_json TEXT NOT NULL DEFAULT '[]',
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    )"""
                )
                conn.execute("INSERT INTO chats_v18 SELECT * FROM chats")
                conn.execute("DROP TABLE chats")
                conn.execute("ALTER TABLE chats_v18 RENAME TO chats")
                conn.execute("DELETE FROM meta_schema WHERE version >= 19")
                conn.commit()
            finally:
                conn.close()

            ws2 = Workspace(ws_dir)
            try:
                ver = int(ws2.db.conn.execute("SELECT MAX(version) FROM meta_schema").fetchone()[0])
                self.assertEqual(ver, SCHEMA_VERSION)
                kept = ws2.db.conn.execute("SELECT id, title FROM chats WHERE id = ?", (existing["id"],)).fetchone()
                self.assertIsNotNone(kept)
                self.assertEqual(kept["title"], "Existing Synth")
                gchat = notes_chats.create_chat(ws2, kind="grading", title="Cohort Compare")
                self.assertEqual(gchat["kind"], "grading")
            finally:
                ws2.close()

    def test_grading_chat_crud_validation_and_export_segregation(self) -> None:
        tok = "tok-grading-chat"
        app = create_human_app(self.ws, token=tok)
        client = TestClient(app, base_url="http://127.0.0.1:8765")
        client.get(f"/?token={tok}", follow_redirects=False)
        hdr = {"X-Litdesk": "1"}

        proj = notes_chats.create_synth_project(self.ws, title="P1", actor="human")
        rn = notes_chats.upsert_note(self.ws, "res-n", title="Res Note", body_md="R", scope="research")
        gn1 = notes_chats.upsert_note(self.ws, "grd-n1", title="Grading Note 1", body_md="G1", scope="grading")
        gn2 = notes_chats.upsert_note(self.ws, "grd-n2", title="Grading Note 2", body_md="G2", scope="grading")
        dos = ingest.create_manuscript_dossier(self.ws, "Student Thesis A", doc_type="thesis", actor="human")
        ms_id = dos["source"]["id"]

        # Service & HTTP rejections: source_id, project_id, research note_id
        with self.assertRaises(ValueError):
            notes_chats.create_chat(self.ws, kind="grading", title="Bad Src", source_id=ms_id)
        with self.assertRaises(ValueError):
            notes_chats.create_chat(self.ws, kind="grading", title="Bad Proj", project_id=proj["id"])
        with self.assertRaises(LookupError):
            notes_chats.create_chat(self.ws, kind="grading", title="Bad Note", note_id=rn["id"])

        self.assertEqual(
            client.post("/api/chats", headers=hdr, json={"kind": "grading", "source_id": ms_id}).status_code,
            400,
        )
        self.assertEqual(
            client.post("/api/chats", headers=hdr, json={"kind": "grading", "project_id": proj["id"]}).status_code,
            400,
        )
        self.assertEqual(
            client.post("/api/chats", headers=hdr, json={"kind": "grading", "note_id": rn["id"]}).status_code,
            404,
        )

        # Valid create via HTTP with grading note & normalized scope.manuscripts + research filters
        r_create = client.post(
            "/api/chats",
            headers=hdr,
            json={
                "kind": "grading",
                "title": "Compare Cohort",
                "note_id": gn1["slug"],
                "scope": {"manuscripts": [f"  {ms_id} ", "", ms_id], "sources": [self.paper["id"]]},
            },
        )
        self.assertEqual(r_create.status_code, 200, r_create.text)
        gchat = r_create.json()
        self.assertEqual(gchat["kind"], "grading")
        self.assertIsNone(gchat["source_id"])
        self.assertIsNone(gchat["project_id"])
        self.assertEqual(gchat["note_id"], gn1["id"])
        self.assertEqual(gchat["scope"]["manuscripts"], [ms_id])
        self.assertEqual(gchat["scope"]["sources"], [self.paper["id"]])

        # Update rejects project_id & research note_id, accepts grading note_id & scope update
        self.assertEqual(
            client.patch(f"/api/chats/{gchat['id']}", headers=hdr, json={"project_id": proj["id"]}).status_code,
            400,
        )
        self.assertEqual(
            client.patch(f"/api/chats/{gchat['id']}", headers=hdr, json={"note_id": rn["id"]}).status_code,
            404,
        )
        r_upd = client.patch(
            f"/api/chats/{gchat['id']}",
            headers=hdr,
            json={"title": "Compare Cohort Updated", "note_id": gn2["id"], "scope": {"manuscripts": [ms_id]}},
        )
        self.assertEqual(r_upd.status_code, 200)
        self.assertEqual(r_upd.json()["note_id"], gn2["id"])
        self.assertEqual(r_upd.json()["title"], "Compare Cohort Updated")

        # Listing filters cleanly by kind=grading
        synth_chat = notes_chats.create_chat(self.ws, kind="synth", title="Normal Synth")
        listed = client.get("/api/chats", params={"kind": "grading"}).json()
        self.assertEqual([c["id"] for c in listed], [gchat["id"]])

        # Export segregates grading chat under manuscripts/chats/
        bundle = export_workspace_bundle(self.ws)
        self.assertIn(f"manuscripts/chats/{gchat['id']}.md", bundle.files)
        self.assertNotIn(f"chats/{gchat['id']}.md", bundle.files)
        self.assertIn(f"chats/{synth_chat['id']}.md", bundle.files)
        index_md = bundle.files["INDEX.md"].decode("utf-8")
        self.assertIn("## Manuscript Chats (Segregated)", index_md)
        self.assertIn(f"manuscripts/chats/{gchat['id']}.md", index_md)

        # Delete works via HTTP
        r_del = client.delete(f"/api/chats/{gchat['id']}", headers=hdr)
        self.assertEqual(r_del.status_code, 200)
        self.assertEqual(client.get("/api/chats", params={"kind": "grading"}).json(), [])

    def test_grading_chat_mcp_policy_enforcement_and_isolation(self) -> None:
        from litkit.services import reviews

        # Set up 2 research papers, 1 collection, 2 reviews, and 3 manuscripts (2 selected + attachment, 1 unselected)
        pdf2 = make_pdf(self.tmp / "gamma.pdf", "Gamma Study\nGamma measured 75 percent accuracy in teenagers.")
        p2_raw = ingest.ingest_pdf(self.ws, pdf2, title="Gamma Study", authors=["G. Author"], year=2025, actor="human")
        paper2 = sources.rename_source(self.ws, p2_raw["id"], "gamma-2025")

        sources.add_to_collection(self.ws, self.paper["id"], "Selected Col", actor="human")
        col1 = sources.list_collections(self.ws)[0]

        q1 = knowledge.add_quote(self.ws, self.paper["id"], "The trial improved recall by 40 percent in adults.", page=1, actor="human")
        it1 = knowledge.create_item(
            self.ws, kind="finding", statement="Alpha improved recall by 40%.", source_id=self.paper["id"], quote_ids=[q1["id"]], actor="human"
        )
        q2 = knowledge.add_quote(self.ws, paper2["id"], "Gamma measured 75 percent accuracy in teenagers.", page=1, actor="human")
        it2 = knowledge.create_item(
            self.ws, kind="finding", statement="Gamma achieved 75% accuracy.", source_id=paper2["id"], quote_ids=[q2["id"]], actor="human"
        )

        rev1 = reviews.create_review(self.ws, "rev-selected", title="Selected Review", actor="human")
        reviews.set_inclusion(self.ws, rev1["id"], self.paper["id"], "include", actor="human")
        rev2 = reviews.create_review(self.ws, "rev-hidden", title="Hidden Review", actor="human")
        reviews.set_inclusion(self.ws, rev2["id"], paper2["id"], "include", actor="human")

        dos1 = ingest.create_manuscript_dossier(self.ws, "Thesis One", doc_type="thesis", actor="human")
        ms1_p = self.tmp / "ms1.md"
        ms1_p.write_text("# Thesis One\nStudentOne reports 42 percent retention in cohort A.\n", encoding="utf-8")
        ingest.attach_manuscript_body(self.ws, dos1["source"]["id"], ms1_p, actor="human")
        att1_p = self.tmp / "att1.txt"
        att1_p.write_text("Participant P1: Retention felt noticeably higher in week 2.\n", encoding="utf-8")
        att1 = ingest.ingest_manuscript_attachment(
            self.ws, dos1["source"]["id"], att1_p, title="Interview P1", resource_kind="transcript", actor="human"
        )

        dos2 = ingest.create_manuscript_dossier(self.ws, "Thesis Two", doc_type="thesis", actor="human")
        ms2_p = self.tmp / "ms2.md"
        ms2_p.write_text("# Thesis Two\nStudentTwo reports 18 percent retention in cohort B.\n", encoding="utf-8")
        ingest.attach_manuscript_body(self.ws, dos2["source"]["id"], ms2_p, actor="human")

        dos3 = ingest.create_manuscript_dossier(self.ws, "Secret Thesis Three", doc_type="thesis", actor="human")
        ms3_p = self.tmp / "ms3.md"
        ms3_p.write_text("# Secret Thesis Three\nSecretThree reports 99 percent retention.\n", encoding="utf-8")
        ingest.attach_manuscript_body(self.ws, dos3["source"]["id"], ms3_p, actor="human")
        att3_p = self.tmp / "att3.txt"
        att3_p.write_text("Secret participant interview.\n", encoding="utf-8")
        att3 = ingest.ingest_manuscript_attachment(
            self.ws, dos3["source"]["id"], att3_p, title="Secret Interview", resource_kind="transcript", actor="human"
        )

        # Chat 1: 2 manuscripts selected, NO research scope; deliberately set propose_enabled=1 in DB to verify read-only override
        gchat = notes_chats.create_chat(
            self.ws,
            kind="grading",
            title="Compare MS Only",
            scope={"manuscripts": [dos1["source"]["id"], dos2["source"]["slug"], att3["id"], self.paper["id"]]},
        )
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.conn.execute("UPDATE chats SET session_id = 'ses-g1', propose_enabled = 1 WHERE id = ?", (gchat["id"],))

        sessions = {
            "ses-g1": SessionInfo(session_id="ses-g1", agent="manuscript-chat", model="m/1"),
            "ses-viz-g1": SessionInfo(session_id="ses-viz-g1", agent="visualizer", model="m/1", parent_id="ses-g1"),
        }
        aclient = TestClient(create_agent_app(self.ws, session_lookup=sessions.get))

        def call(tool: str, args: dict, sid: str = "ses-g1"):
            return aclient.post("/agent-mcp/call", headers={"X-OpenCode-Session": sid}, json={"name": tool, "arguments": args})

        # Selected manuscripts + attachment succeed
        for ms_ref in (dos1["source"]["id"], dos2["source"]["id"]):
            self.assertEqual(call("eval_read", {"eval_ref": ms_ref}).status_code, 200)
            self.assertEqual(call("source_get", {"ref": ms_ref}).status_code, 200)
            self.assertEqual(call("source_read", {"ref": ms_ref, "file": "raw.md", "start_line": 1, "end_line": 20}).status_code, 200)
            self.assertEqual(call("manuscript_grep", {"manuscript_ref": ms_ref, "pattern": "retention"}).status_code, 200)
        self.assertEqual(call("source_get", {"ref": att1["id"]}).status_code, 200)
        self.assertEqual(call("source_read", {"ref": att1["id"], "file": "raw.md", "start_line": 1, "end_line": 10}).status_code, 200)
        self.assertEqual(call("manuscript_grep", {"manuscript_ref": att1["id"], "pattern": "Retention"}).status_code, 200)

        # Unselected manuscript & its attachment (even though att3 was passed in scope.manuscripts!) denied with 403
        for bad_ref in (dos3["source"]["id"], att3["id"]):
            self.assertEqual(call("source_get", {"ref": bad_ref}).status_code, 403)
            self.assertEqual(call("source_read", {"ref": bad_ref, "file": "raw.md", "start_line": 1, "end_line": 10}).status_code, 403)
            self.assertEqual(call("manuscript_grep", {"manuscript_ref": bad_ref, "pattern": "Secret"}).status_code, 403)
        self.assertEqual(call("eval_read", {"eval_ref": dos3["source"]["id"]}).status_code, 403)

        # No research scope -> all research tools denied with 403
        for tool, args in (
            ("search", {"query": "recall"}),
            ("grep", {"pattern": "recall"}),
            ("glob", {"pattern": "*"}),
            ("k_read", {}),
            ("source_get", {}),
            ("source_get", {"ref": self.paper["id"]}),
            ("source_read", {"ref": self.paper["id"], "file": "raw.md", "start_line": 1, "end_line": 10}),
            ("review_grid", {"review_ref": rev1["slug"]}),
            ("workspace_list", {"kind": "collections"}),
        ):
            self.assertEqual(call(tool, args).status_code, 403, f"expected 403 for {tool} with no research scope")

        # Mutating tools ALWAYS denied with 403 (even with propose_enabled=1 in DB!)
        self.assertEqual(
            call("annotate", {"source_id": dos1["source"]["id"], "text": "StudentOne reports 42 percent retention", "color": "yellow", "note": "n"}).status_code,
            403,
        )
        self.assertEqual(
            call(
                "eval_record",
                {
                    "review_id": dos1["evaluation_id"],
                    "category": "quality",
                    "verdict_kind": "clarity",
                    "payload": {"quote": "StudentOne reports 42 percent retention", "page": 1},
                    "ai_comment": "blocked",
                },
            ).status_code,
            403,
        )

        # Visualizer subagent & viz_read in Grading Notes chat: segregated grading scope with strict boundaries
        from litkit.api.runner.prompt_context import format_linked_context
        from litkit.services import proposals, synthesis

        res_fig = synthesis.save_viz(
            self.ws, "res-only-fig", title="Research Fig",
            spec={"kind": "graph", "nodes": [{"id": "r1", "label": "R"}], "edges": []},
            viz_scope="research", source_id=self.paper["id"], actor="agent",
        )
        dos1_fig = synthesis.save_viz(
            self.ws, "dos1-only-fig", title="Dossier 1 Fig",
            spec={"kind": "graph", "nodes": [{"id": "d1", "label": "D1"}], "edges": []},
            viz_scope="grading", source_id=dos1["source"]["id"], actor="agent",
        )
        dos3_fig = synthesis.save_viz(
            self.ws, "dos3-secret-fig", title="Secret Dossier 3 Fig",
            spec={"kind": "graph", "nodes": [{"id": "d3", "label": "D3"}], "edges": []},
            viz_scope="grading", source_id=dos3["source"]["id"], actor="agent",
        )
        other_gchat = notes_chats.create_chat(
            self.ws, kind="grading", title="Other Grading Chat",
            scope={"manuscripts": [dos1["source"]["id"]]},
        )
        other_gfig = synthesis.save_viz(
            self.ws, "other-gchat-fig", title="Other Grading Chat Fig",
            spec={"kind": "graph", "nodes": [{"id": "o1", "label": "O1"}], "edges": []},
            viz_scope="grading", scope={"chat_id": other_gchat["id"], "manuscript_ids": [dos1["source"]["id"]]}, actor="agent",
        )

        # Save a new comparison figure from ses-viz-g1 (segregated in grading scope, source_id=None)
        cmp_spec = {
            "kind": "graph",
            "nodes": [
                {"id": "a", "label": "Thesis One", "citations": [f"{dos1['source']['slug']}, p. 1", f"{att1['slug']}, p. 1"]},
                {"id": "b", "label": "Thesis Two", "citations": [f"{dos2['source']['slug']}, p. 1", f"{dos3['source']['slug']}, p. 1"]},
            ],
            "edges": [{"source": "a", "target": "b", "label": "vs"}],
        }
        r_vsave = call(
            "viz_save",
            {"slug": "cohort-cmp", "title": "Cohort Comparison", "spec": cmp_spec},
            sid="ses-viz-g1",
        )
        self.assertEqual(r_vsave.status_code, 200, r_vsave.text)
        self.assertEqual(r_vsave.json()["result"]["scope"], "grading")
        saved_row = self.ws.db.conn.execute("SELECT scope, source_id, scope_json FROM visualizations WHERE slug = 'cohort-cmp'").fetchone()
        self.assertEqual(saved_row["scope"], "grading")
        self.assertIsNone(saved_row["source_id"])
        self.assertEqual(
            set(json.loads(saved_row["scope_json"])["manuscript_ids"]),
            {dos1["source"]["id"], dos2["source"]["id"]},
        )
        self.assertEqual(json.loads(saved_row["scope_json"])["chat_id"], gchat["id"])

        # Rejects collection_id, unselected source_id, and modifying Research / single-dossier / other-chat figures
        self.assertEqual(
            call("viz_save", {"slug": "bad-col", "title": "Bad", "spec": cmp_spec, "collection_id": col1["id"]}, sid="ses-viz-g1").status_code,
            403,
        )
        self.assertEqual(
            call("viz_save", {"slug": "bad-src", "title": "Bad", "spec": cmp_spec, "source_id": dos3["source"]["id"]}, sid="ses-viz-g1").status_code,
            403,
        )
        for forbidden_slug in (res_fig["slug"], dos1_fig["slug"], dos3_fig["slug"], other_gfig["slug"]):
            self.assertEqual(
                call("viz_save", {"slug": forbidden_slug, "title": "Overwrite", "spec": cmp_spec}, sid="ses-viz-g1").status_code,
                403,
                f"expected 403 overwriting {forbidden_slug} from grading notes chat",
            )

        # viz_read lists ONLY own grading chat figure + selected dossiers' figures (never Research, dos3, or other_gchat)
        r_vlist = call("viz_read", {})
        self.assertEqual(r_vlist.status_code, 200, r_vlist.text)
        listed_slugs = {v["slug"] for v in (r_vlist.json()["result"]["items"] if isinstance(r_vlist.json()["result"], dict) else r_vlist.json()["result"])}
        self.assertEqual(listed_slugs, {"cohort-cmp", "dos1-only-fig"})
        self.assertEqual(call("viz_read", {"slug": "cohort-cmp"}, sid="ses-viz-g1").status_code, 200)
        for hidden_slug in ("res-only-fig", "dos3-secret-fig", "other-gchat-fig"):
            self.assertEqual(call("viz_read", {"slug": hidden_slug}).status_code, 403)
            self.assertEqual(call("viz_read", {"slug": hidden_slug}, sid="ses-viz-g1").status_code, 403)

        # Single-dossier manuscript chat for dos1 CANNOT read or modify gchat's cross-manuscript figure
        ms1_chat = notes_chats.create_chat(self.ws, kind="manuscript", source_id=dos1["source"]["id"], title="MS1 Chat")
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.conn.execute("UPDATE chats SET session_id = 'ses-ms1' WHERE id = ?", (ms1_chat["id"],))
        sessions["ses-ms1"] = SessionInfo(session_id="ses-ms1", agent="manuscript-chat", model="m/1")
        self.assertEqual(call("viz_read", {"slug": "cohort-cmp"}, sid="ses-ms1").status_code, 403)
        self.assertEqual(call("viz_read", {"slug": "dos1-only-fig"}, sid="ses-ms1").status_code, 200)

        # Citation labels resolve selected dossiers + attachment only (never unselected dos3)
        labels = synthesis.render_viz(self.ws, "cohort-cmp", fmt="layout")["layout"]["citation_labels"]
        self.assertIn("Thesis One", labels.get(f"{dos1['source']['slug']}, p. 1", ""))
        self.assertIn("Interview P1", labels.get(f"{att1['slug']}, p. 1", ""))
        self.assertIn("Thesis Two", labels.get(f"{dos2['source']['slug']}, p. 1", ""))
        self.assertNotIn(f"{dos3['source']['slug']}, p. 1", labels)

        # Human-owned grading chat figure auto-proposes; preview & apply-copy preserve grading scope
        synthesis.approve_viz(self.ws, "cohort-cmp")
        r_vprop = call(
            "viz_save",
            {"slug": "cohort-cmp", "patch": {"update_nodes": [{"id": "a", "subtitle": "42% retention"}]}, "reason": "add metric"},
            sid="ses-viz-g1",
        )
        self.assertEqual(r_vprop.status_code, 200, r_vprop.text)
        self.assertEqual(r_vprop.json()["result"]["status"], "proposed")
        pid = r_vprop.json()["result"]["proposal_id"]
        prev = proposals.preview_viz_proposal(self.ws, pid)
        self.assertEqual(prev["scope"], "grading")
        self.assertIn("Thesis One", prev["layout"]["citation_labels"].get(f"{dos1['source']['slug']}, p. 1", ""))
        copied = proposals.apply_viz_proposal_as_copy(self.ws, pid, actor="human")
        self.assertEqual(copied["viz"]["scope"], "grading")
        self.assertIsNone(copied["viz"]["source_id"])

        # viz_export writes under exports/manuscripts/visualizations/
        r_vexp = call("viz_export", {"slug": "cohort-cmp"}, sid="ses-viz-g1")
        self.assertEqual(r_vexp.status_code, 200, r_vexp.text)
        self.assertTrue(all(f.startswith("exports/manuscripts/visualizations/") for f in r_vexp.json()["result"]["files"]))

        # format_linked_context resolves own grading chat viz & selected dossier viz only
        linked_ctx = format_linked_context(
            self.ws,
            ["viz:cohort-cmp", "viz:dos1-only-fig", "viz:res-only-fig", "viz:dos3-secret-fig", "viz:other-gchat-fig"],
            skip_note_ids=set(),
            chat_kind="grading",
            chat_id=gchat["id"],
            allowed_paper_ids=set(),
            dossier_ids={dos1["source"]["id"], att1["id"], dos2["source"]["id"]},
        )
        self.assertIn("viz:cohort-cmp", linked_ctx)
        self.assertIn("viz:dos1-only-fig", linked_ctx)
        self.assertNotIn("viz:res-only-fig", linked_ctx)
        self.assertNotIn("viz:dos3-secret-fig", linked_ctx)
        self.assertNotIn("viz:other-gchat-fig", linked_ctx)

        # Deleting other_gchat cascades to its unattached grading viz & proposals without touching dos1_fig or cohort-cmp
        from litkit.api._scope import grading_viz_allowed

        self.assertFalse(
            grading_viz_allowed(
                {"scope": "grading", "source_id": None, "scope_json": json.dumps({"chat_id": gchat["id"], "manuscript_ids": "bad"})},
                chat_kind="grading",
                chat_id=gchat["id"],
                dossier_ids={dos1["source"]["id"]},
            )
        )
        synthesis.approve_viz(self.ws, other_gfig["slug"])
        other_prop = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id=other_gfig["slug"],
            after={"title": "Other Updated"},
            actor="agent",
            allow_grading_viz=True,
        )
        notes_chats.delete_chat(self.ws, other_gchat["id"], actor="human")
        self.assertIsNone(self.ws.db.conn.execute("SELECT 1 FROM visualizations WHERE slug = ?", (other_gfig["slug"],)).fetchone())
        self.assertIsNone(self.ws.db.conn.execute("SELECT 1 FROM proposals WHERE id = ?", (other_prop["id"],)).fetchone())
        self.assertIsNotNone(self.ws.db.conn.execute("SELECT 1 FROM visualizations WHERE slug = 'cohort-cmp'").fetchone())
        self.assertIsNotNone(self.ws.db.conn.execute("SELECT 1 FROM visualizations WHERE slug = 'dos1-only-fig'").fetchone())

        # Update chat scope to restrict Research to col1 + rev1 (and deselect dos2 -> hides cohort-cmp!)
        notes_chats.update_chat(
            self.ws,
            gchat["id"],
            scope={"manuscripts": [dos1["source"]["id"]], "collections": [col1["id"]], "reviews": [rev1["slug"]]},
        )
        self.assertEqual(call("viz_read", {"slug": "cohort-cmp"}).status_code, 403)
        self.assertEqual(call("viz_read", {"slug": "dos1-only-fig"}).status_code, 200)
        # Selected paper & review succeed
        sr = call("search", {"query": "recall", "lexical": True})
        self.assertEqual(sr.status_code, 200)
        self.assertTrue(all(h["source_id"] == self.paper["id"] for h in sr.json()["result"]["hits"]))
        self.assertEqual(call("source_get", {"ref": self.paper["id"]}).status_code, 200)
        self.assertEqual(call("source_read", {"ref": self.paper["id"], "file": "raw.md", "start_line": 1, "end_line": 10}).status_code, 200)
        src_list = call("source_get", {})
        self.assertEqual(src_list.status_code, 200)
        list_res = src_list.json()["result"]
        list_items = list_res["items"] if isinstance(list_res, dict) else list_res
        self.assertEqual([s["id"] for s in list_items], [self.paper["id"]])
        self.assertEqual(call("k_read", {"item_id": it1["id"]}).status_code, 200)
        self.assertEqual(call("k_read", {"review_id": rev1["slug"]}).status_code, 200)
        self.assertEqual(call("review_grid", {"review_ref": rev1["slug"], "view": "summary"}).status_code, 200)

        # Unselected paper, unselected review, evaluation via review_grid, and workspace_list denied with 403
        self.assertEqual(call("source_get", {"ref": paper2["id"]}).status_code, 403)
        self.assertEqual(call("source_read", {"ref": paper2["id"], "file": "raw.md", "start_line": 1, "end_line": 10}).status_code, 403)
        self.assertEqual(call("k_read", {"item_id": it2["id"]}).status_code, 403)
        self.assertEqual(call("k_read", {"review_id": rev2["slug"]}).status_code, 403)
        self.assertEqual(call("review_grid", {"review_ref": rev2["slug"], "view": "summary"}).status_code, 403)
        self.assertEqual(call("review_grid", {"review_ref": dos1["evaluation_slug"], "view": "summary"}).status_code, 403)
        self.assertEqual(call("workspace_list", {"kind": "collections"}).status_code, 403)

        # Update chat scope to all research sources (search_library=True)
        notes_chats.update_chat(
            self.ws,
            gchat["id"],
            scope={"manuscripts": [dos1["source"]["id"]], "search_library": True},
        )
        self.assertEqual(call("source_get", {"ref": paper2["id"]}).status_code, 200)
        self.assertEqual(call("k_read", {"item_id": it2["id"]}).status_code, 200)
        self.assertEqual(call("review_grid", {"review_ref": rev2["slug"], "view": "summary"}).status_code, 200)
        self.assertEqual(call("workspace_list", {"kind": "collections"}).status_code, 200)
        # Evaluations still rejected on review_grid, and unselected manuscripts still denied!
        self.assertEqual(call("review_grid", {"review_ref": dos1["evaluation_slug"], "view": "summary"}).status_code, 400)
        self.assertEqual(call("eval_read", {"eval_ref": dos3["source"]["id"]}).status_code, 403)

    def test_grading_chat_runner_prompt_framing_notes_and_readonly_propose(self) -> None:
        from unittest import mock
        from litkit.api.agent_runner import AgentRunner
        from litkit.api.events import EventBus
        from litkit.services import reviews

        dos1 = ingest.create_manuscript_dossier(self.ws, "Thesis Alpha", doc_type="thesis", draft_label="v2", actor="human")
        ms1_p = self.tmp / "runner_ms1.md"
        ms1_p.write_text("# Thesis Alpha\nBody text.\n", encoding="utf-8")
        ingest.attach_manuscript_body(self.ws, dos1["source"]["id"], ms1_p, actor="human")
        reviews.update_evaluation_meta(self.ws, dos1["evaluation_id"], overall_grade="1.7", actor="human")
        att1_p = self.tmp / "runner_att1.txt"
        att1_p.write_text("Interview notes.\n", encoding="utf-8")
        att1 = ingest.ingest_manuscript_attachment(
            self.ws, dos1["source"]["id"], att1_p, title="Interview A", resource_kind="transcript", actor="human"
        )

        rev = reviews.create_review(self.ws, "lit-rev-1", title="Baseline Review", actor="human")
        reviews.set_inclusion(self.ws, rev["id"], self.paper["id"], "include", actor="human")

        gn1 = notes_chats.upsert_note(self.ws, "rubric-notes", title="Rubric Notes", body_md="Check methodology rigor.", scope="grading")
        gn2 = notes_chats.upsert_note(self.ws, "cohort-notes", title="Cohort Notes", body_md="Compare sample sizes.", scope="grading")
        rn = notes_chats.upsert_note(self.ws, "secret-res-note", title="Research Secret", body_md="Must not leak into grading chat.", scope="research")

        gchat = notes_chats.create_chat(
            self.ws,
            kind="grading",
            title="Grading Comparison",
            note_id=gn1["id"],
            scope={
                "manuscripts": [dos1["source"]["id"]],
                "reviews": [rev["slug"]],
                "note_ids": [gn2["id"], rn["id"]],
            },
        )

        prompts: list[str] = []
        created_agents: list[str] = []
        observed_propose: list[int] = []

        fake_oc = mock.MagicMock(url="http://127.0.0.1:4096", model=None)
        fake_oc.default_model.return_value = {"id": "litellm/mock", "variants": [], "context_limit": 128000}
        fake_oc.models.return_value = [{"id": "litellm/mock", "variants": [], "context_limit": 128000}]

        def _mk(title, **kw):
            created_agents.append(str(kw.get("agent") or ""))
            return f"ses-grd-{len(created_agents)}"

        def _prompt(sid, txt, **kw):
            prompts.append(txt)
            row_p = self.ws.db.conn.execute("SELECT propose_enabled FROM chats WHERE id = ?", (gchat["id"],)).fetchone()
            observed_propose.append(int(row_p["propose_enabled"]))

        fake_oc.create_session.side_effect = _mk
        fake_oc.prompt.side_effect = _prompt
        fake_oc.messages.return_value = [{"type": "assistant", "content": [{"type": "text", "text": "Grounded comparison."}]}]

        runner = AgentRunner(self.ws, EventBus(), oc=fake_oc)
        # Immediately complete turn by patching hub.listen to return a queue with an idle event
        def _fake_listen(sid):
            import queue
            q = queue.Queue()
            q.put({"t": "idle"})
            return q

        runner.hub.listen = _fake_listen
        runner.hub.unlisten = lambda sid, q: None
        runner.hub.reset = lambda sid: None

        # Pass propose=True and research note_slug -> propose must still be forced 0, research note ignored
        runner.chat_turn(
            gchat["id"],
            content="/viz compare Thesis Alpha with Alpha Study",
            propose=True,
            note_slugs=[rn["slug"]],
        )

        self.assertEqual(created_agents, ["manuscript-chat"])
        self.assertEqual(observed_propose, [0])
        self.assertEqual(len(prompts), 1)
        framed = prompts[0]
        self.assertIn("<grading-comparison-context>", framed)
        self.assertIn(dos1["source"]["id"], framed)
        self.assertIn("doc_type=thesis", framed)
        self.assertIn("draft_label=v2", framed)
        self.assertIn(f"evaluation_id={dos1['evaluation_id']}", framed)
        self.assertIn("overall_grade=1.7", framed)
        self.assertIn(att1["id"], framed)
        self.assertIn(self.paper["id"], framed)
        self.assertIn('litkit_review_grid(review_ref="lit-rev-1")', framed)
        self.assertNotIn("when recording synthesized findings", framed)
        self.assertIn('<current-note slug="rubric-notes" scope="grading" owner="human" evidence="false">', framed)
        self.assertIn("Check methodology rigor.", framed)
        self.assertIn('<note slug="cohort-notes" title="Cohort Notes" scope="grading" owner="human" evidence="false">', framed)
        self.assertIn("Compare sample sizes.", framed)
        self.assertNotIn("Must not leak into grading chat.", framed)
        self.assertIn('<propose-mode enabled="off">Read-only comparison mode:', framed)
        self.assertIn("visualizer", framed)
        self.assertIn("<viz-request>", framed)
        self.assertIn("segregated in grading scope", framed)

    def test_grading_chat_status_marks_is_grading_and_scalar_plural_scope_keys(self) -> None:
        from litkit.api._scope import resolve_grading_research_scope
        from litkit.api.agent_runner import AgentRunner
        from litkit.services import reviews as reviews_svc

        rev = reviews_svc.create_review(self.ws, title="Scalar Scope Rev", questions=["Q1?"], slug="scalar-rev", actor="human")
        reviews_svc.set_inclusion(self.ws, rev["id"], self.paper["id"], "include", actor="human")

        # Scalar string on plural Research scope keys ("reviews", "sources") must resolve cleanly instead of splitting chars
        lib_rev = resolve_grading_research_scope(self.ws, {"reviews": "scalar-rev"})
        self.assertTrue(lib_rev.search_library)
        self.assertEqual(lib_rev.allowed_paper_ids, [self.paper["id"]])
        lib_src = resolve_grading_research_scope(self.ws, {"sources": self.paper["slug"]})
        self.assertTrue(lib_src.search_library)
        self.assertEqual(lib_src.allowed_paper_ids, [self.paper["id"]])

        # AgentRunner._grading_session_ids() includes kind="grading" chats so permission/question prompts stay in Grading Mode
        gchat = notes_chats.create_chat(self.ws, kind="grading", title="Grading Compare")
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("chats", {"id": gchat["id"]}, {"session_id": "ses-grd-compare-1"})

        class _FakeOC:
            def check(self) -> dict:
                return {"ok": True}

            def models(self) -> list:
                return []

            def default_model(self) -> None:
                return None

            def call(self, method: str, path: str, **_: object) -> dict:
                if path == "/api/permission/request":
                    return {"data": [{"id": "perm-1", "sessionID": "ses-grd-compare-1"}]}
                return {}

            def forms(self) -> list[dict]:
                return [{"id": "frm_1", "sessionID": "ses-grd-compare-1"}]

        class _FakeHub:
            connected = True

            def root(self, sid: str) -> str:
                return sid

        from litkit.api.events import EventBus

        runner = AgentRunner(self.ws, EventBus(), oc=_FakeOC())  # type: ignore[arg-type]
        runner.hub = _FakeHub()  # type: ignore[assignment]
        st = runner.status()
        self.assertTrue(st["permissions"][0]["is_grading"])
        self.assertTrue(st["questions"][0]["is_grading"])


if __name__ == "__main__":
    unittest.main()

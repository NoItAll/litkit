"""Comprehensive tests for hierarchical qualitative coding (up to 3 tiers, leaf-only), transcripts, MCP, REST, Undo, and export."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests._pdf_helpers import make_pdf
from tests.asgi_client import TestClient

from litkit.api import SessionInfo, create_agent_app, create_human_app
from litkit.db import AuthorityError, ManuscriptError
from litkit.export import export_artifact, export_workspace_bundle
from litkit.services import Workspace, coding, ingest, knowledge, notes_chats, proposals, search, sources


def _make_pdf(path: Path, text: str) -> Path:
    return make_pdf(path, text)


SAMPLE_TRANSCRIPT = """# Shift Work Interview P1

I: How do night shifts affect your recovery?
P1: After three consecutive night shifts I cannot sleep past ten in the morning.
Even with blackout curtains the daylight wakes me up.

I: What helps you cope?
P1: Swapping shifts with colleagues and avoiding caffeine after midnight really helps.
"""


class TestHierarchicalCoding(unittest.TestCase):
    def test_transcript_speaker_parsing_and_auto_quote_anchoring(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = Path(tmp) / "p1.txt"
                p.write_text(SAMPLE_TRANSCRIPT, encoding="utf-8")
                st = sources.set_study_profile(ws, "Shift Study", {"setting": "Hospital"})
                tr = ingest.ingest_transcript(ws, p, title="Interview P1", study_id=st["id"], actor="human")
                self.assertEqual(tr["kind"], "transcript")
                self.assertEqual(tr["study_name"], "Shift Study")

                blocks = [
                    dict(r)
                    for r in ws.db.conn.execute(
                        "SELECT * FROM source_blocks WHERE source_id = ? ORDER BY line_start",
                        (tr["id"],),
                    ).fetchall()
                ]
                speakers = [b["speaker"] for b in blocks if b["speaker"]]
                self.assertIn("I", speakers)
                self.assertIn("P1", speakers)
                p1_turn = next(b for b in blocks if b["speaker"] == "P1" and "blackout curtains" in b["text"])
                self.assertEqual(p1_turn["line_start"], 4)
                self.assertEqual(p1_turn["line_end"], 5)

                # Auto-anchor quote to line range & speaker
                q = knowledge.add_quote(
                    ws,
                    tr["id"],
                    "After three consecutive night shifts I cannot sleep past ten in the morning.",
                    actor="human",
                )
                self.assertEqual(q["locator_type"], "line")
                self.assertEqual(q["speaker"], "P1")
                self.assertEqual(q["locator"], "l4-5")
                self.assertEqual(q["block_id"], p1_turn["block_id"])

                # Studies list & scope resolution
                sts = sources.list_studies(ws)
                self.assertEqual(len(sts), 1)
                self.assertEqual(sts[0]["source_count"], 1)
                sources.set_study_profile(ws, sts[0]["id"], {"population": " 12 nurses ", "time": " "}, actor="human")  # by id: a name may hold "/"
                (st,) = sources.list_studies(ws)
                self.assertEqual((st["name"], st["profile"]), ("Shift Study", {"population": "12 nurses"}))
                self.assertEqual(search.resolve_scope(ws, {"studies": ["Shift Study"]}), [tr["id"]])
            finally:
                ws.close()

    def test_three_tier_hierarchy_leaf_only_invariants_and_migration(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = Path(tmp) / "p1.txt"
                p.write_text(SAMPLE_TRANSCRIPT, encoding="utf-8")
                tr = ingest.ingest_transcript(ws, p, title="Interview P1", actor="human")
                q1 = knowledge.add_quote(ws, tr["id"], "I cannot sleep past ten in the morning.", actor="human")
                q2 = knowledge.add_quote(ws, tr["id"], "Swapping shifts with colleagues", actor="human")

                cb = coding.create_codebook(ws, "Shift Interviews", description="Main codebook")
                t1 = coding.add_code_node(ws, cb["id"], "Recovery", definition="Post-shift recovery")
                t2 = coding.add_code_node(ws, cb["id"], "Sleep disruption", parent_id=t1["id"])
                t3 = coding.add_code_node(ws, cb["id"], "Daylight waking", parent_id=t2["id"])

                # Depth > 3 is strictly refused
                with self.assertRaises(ValueError):
                    coding.add_code_node(ws, cb["id"], "Too deep", parent_id=t3["id"])

                # Leaf-only: non-leaf Tier 1 and Tier 2 cannot receive quote assignments
                with self.assertRaises(ValueError):
                    coding.assign_code(ws, cb["id"], q1["id"], t1["id"])
                with self.assertRaises(ValueError):
                    coding.assign_code(ws, cb["id"], q1["id"], t2["id"])

                # Assigning to Tier 3 leaf works
                coding.assign_code(ws, cb["id"], q1["id"], t3["id"], note="Morning wake-up")

                # 2-tier branch (optional 3rd tier omitted) works in same codebook
                t2_coping = coding.add_code_node(ws, cb["id"], "Peer shift swaps", parent_id=t1["id"])
                coding.assign_code(ws, cb["id"], q2["id"], t2_coping["id"])

                # Adding child under coded leaf refuses unless migrate_parent_quotes=True
                with self.assertRaises(ValueError):
                    coding.add_code_node(ws, cb["id"], "Informal swaps", parent_id=t2_coping["id"])
                t3_swap = coding.add_code_node(
                    ws,
                    cb["id"],
                    "Informal swaps",
                    parent_id=t2_coping["id"],
                    migrate_parent_quotes=True,
                )
                det = coding.get_codebook(ws, cb["id"])
                by_id = {n["id"]: n for n in det["nodes"]}
                self.assertFalse(by_id[t2_coping["id"]]["is_leaf"])
                self.assertEqual(by_id[t2_coping["id"]]["direct_count"], 0)
                self.assertEqual(by_id[t2_coping["id"]]["total_count"], 1)
                self.assertTrue(by_id[t3_swap["id"]]["is_leaf"])
                self.assertEqual(by_id[t3_swap["id"]]["direct_count"], 1)
                self.assertEqual(by_id[t1["id"]]["total_count"], 2)

                # Scope resolution via codebooks
                self.assertEqual(search.resolve_scope(ws, {"codebooks": [cb["slug"]]}), [tr["id"]])

                # Leaf merge works and cleans up source code
                merged = coding.merge_code_nodes(ws, [t3_swap["id"]], t3["id"])
                m_by_id = {n["id"]: n for n in merged["nodes"]}
                self.assertNotIn(t3_swap["id"], m_by_id)
                self.assertEqual(m_by_id[t3["id"]]["direct_count"], 2)
            finally:
                ws.close()

    def test_ai_coding_authority_promotion_cascade_proposals_undo_and_export(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = Path(tmp) / "p1.txt"
                p.write_text(SAMPLE_TRANSCRIPT, encoding="utf-8")
                tr = ingest.ingest_transcript(ws, p, title="Interview P1", actor="human")
                ms = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "ms.pdf", "Draft manuscript text."), title="Draft", kind="manuscript", actor="human")

                cb = coding.create_codebook(ws, "Interview Study")
                cat = coding.add_code_node(ws, cb["id"], "Recovery", actor="human")
                # Agent proposes a Tier 2 code + verbatim quote + assignment in session s-ai1
                ai_code = coding.add_code_node(
                    ws, cb["id"], "Sleep loss", parent_id=cat["id"], definition="Cannot sleep after shift",
                    actor="agent", model="ollama/qwen", session_id="s-ai1",
                )
                ai_q = knowledge.add_quote(
                    ws, tr["id"], "Even with blackout curtains the daylight wakes me up.",
                    actor="agent", model="ollama/qwen", session_id="s-ai1",
                )
                ai_assign = coding.assign_code(
                    ws, cb["id"], ai_q["id"], ai_code["id"], note="Daylight disrupts sleep",
                    actor="agent", model="ollama/qwen", session_id="s-ai1",
                )
                self.assertEqual(ai_assign["owner"], "agent")
                self.assertEqual(ai_assign["check_state"], "unchecked")

                # Agent cannot mutate human-owned parent category
                with self.assertRaises(AuthorityError):
                    coding.update_code_node(ws, cat["id"], name="Hacked", actor="agent")
                with self.assertRaises(AuthorityError):
                    coding.delete_code_node(ws, cat["id"], actor="agent")

                # Agent cannot code a manuscript quote
                ms_q = ws.db.conn.execute("SELECT id FROM quotes WHERE source_id = ?", (ms["id"],)).fetchone()
                self.assertIsNone(ms_q)
                with self.assertRaises(ManuscriptError):
                    knowledge.add_quote(ws, ms["id"], "Draft manuscript text.", actor="agent")

                # Human approves AI assignment -> cascades owner='human' to assignment, quote, AND agent-owned code_node!
                coding.check_assignments(ws, [(ai_code["id"], ai_q["id"])], "accept", actor="human")
                a_row = ws.db.conn.execute("SELECT * FROM code_assignments WHERE code_id = ? AND quote_id = ?", (ai_code["id"], ai_q["id"])).fetchone()
                q_row = ws.db.conn.execute("SELECT * FROM quotes WHERE id = ?", (ai_q["id"],)).fetchone()
                n_row = ws.db.conn.execute("SELECT * FROM code_nodes WHERE id = ?", (ai_code["id"],)).fetchone()
                self.assertEqual(a_row["owner"], "human")
                self.assertEqual(a_row["origin_actor"], "agent")
                self.assertEqual(a_row["origin_model"], "ollama/qwen")
                self.assertEqual(q_row["owner"], "human")
                self.assertEqual(n_row["owner"], "human")
                self.assertEqual(n_row["check_state"], "checked")

                # Agent cannot delete quote backing a human-owned code assignment
                with self.assertRaises(AuthorityError):
                    knowledge.delete_quote(ws, ai_q["id"], actor="agent")

                # Agent proposes rename of now-human code via unified proposals queue
                prop = proposals.create_proposal(
                    ws,
                    kind="edit",
                    target_type="code_node",
                    target_id=ai_code["id"],
                    after={"name": "Daylight sleep loss"},
                    reason="More specific label",
                    actor="agent",
                    model="ollama/qwen",
                )
                proposals.accept_proposal(ws, prop["id"], actor="human")
                n_after = ws.db.conn.execute("SELECT name FROM code_nodes WHERE id = ?", (ai_code["id"],)).fetchone()
                self.assertEqual(n_after["name"], "Daylight sleep loss")

                # Separate AI session can be undone cleanly via SQLite revisions Undo
                ai_code2 = coding.add_code_node(ws, cb["id"], "Caffeine", parent_id=cat["id"], actor="agent", model="ollama/qwen", session_id="s-ai2")
                ai_q2 = knowledge.add_quote(ws, tr["id"], "avoiding caffeine after midnight", actor="agent", model="ollama/qwen", session_id="s-ai2")
                coding.assign_code(ws, cb["id"], ai_q2["id"], ai_code2["id"], actor="agent", model="ollama/qwen", session_id="s-ai2")
                notes_chats.undo_sessions(ws, ["s-ai2"], actor="human")
                self.assertIsNone(ws.db.conn.execute("SELECT id FROM code_nodes WHERE id = ?", (ai_code2["id"],)).fetchone())

                # Style guide & export (GFM Markdown + formula-safe CSV matrix)
                sg = coding.style_guide(ws, cb["id"])
                self.assertEqual(sg["max_depth_used"], 2)
                self.assertTrue(sg["leaf_only"])
                self.assertEqual(len(sg["human_examples"]), 1)

                bundle = export_artifact(ws, "codebook", cb["id"])
                self.assertIn(f"{cb['slug']}-codebook.md", bundle.files)
                self.assertIn(f"{cb['slug']}-matrix.csv", bundle.files)
                md = bundle.files[f"{cb['slug']}-codebook.md"].decode("utf-8")
                self.assertIn("Daylight sleep loss", md)
                self.assertIn("Originally extracted by `ollama/qwen`", md)

                full = export_workspace_bundle(ws)
                self.assertTrue(any(k.startswith("codebooks/") for k in full.files))

                # Rejected ancestor blocks agent add_code_node & assign_code; check_sig stored on reject
                rej_parent = coding.add_code_node(ws, cb["id"], "Rejected Parent", actor="agent", model="ollama/qwen")
                rej_checked = coding.check_code_node(ws, rej_parent["id"], "reject", note="off-topic", codebook_id=cb["id"], actor="human")
                self.assertEqual(rej_checked["check_state"], "rejected")
                self.assertTrue(rej_checked["check_sig"])
                with self.assertRaises(ValueError):
                    coding.add_code_node(ws, cb["id"], "Sub of rejected", parent_id=rej_parent["id"], actor="agent", model="ollama/qwen")
                with self.assertRaises(ValueError):
                    coding.assign_code(ws, cb["id"], ai_q["id"], rej_parent["id"], actor="agent", model="ollama/qwen")

                # codebook_id scoping rejects cross-codebook node operations
                cb_other = coding.create_codebook(ws, "Other Book", actor="human")
                with self.assertRaises(LookupError):
                    coding.update_code_node(ws, rej_parent["id"], name="X", codebook_id=cb_other["id"], actor="human")

                # delete_code_node records descendant nodes + assignments so Undo restores full subtree
                sub_root = coding.add_code_node(ws, cb["id"], "Temp Root", actor="agent", model="ollama/qwen", session_id="s-del-sub")
                sub_leaf = coding.add_code_node(ws, cb["id"], "Temp Leaf", parent_id=sub_root["id"], actor="agent", model="ollama/qwen", session_id="s-del-sub")
                coding.assign_code(ws, cb["id"], ai_q["id"], sub_leaf["id"], actor="agent", model="ollama/qwen", session_id="s-del-sub")
                coding.delete_code_node(ws, sub_root["id"], codebook_id=cb["id"], actor="agent", session_id="s-del-only")
                self.assertIsNone(ws.db.conn.execute("SELECT id FROM code_nodes WHERE id = ?", (sub_leaf["id"],)).fetchone())
                notes_chats.undo_sessions(ws, ["s-del-only"], actor="human")
                self.assertIsNotNone(ws.db.conn.execute("SELECT id FROM code_nodes WHERE id = ?", (sub_leaf["id"],)).fetchone())
                self.assertIsNotNone(
                    ws.db.conn.execute(
                        "SELECT 1 FROM code_assignments WHERE code_id = ? AND quote_id = ?",
                        (sub_leaf["id"], ai_q["id"]),
                    ).fetchone()
                )
            finally:
                ws.close()

    def test_rest_and_agent_mcp_coding_endpoints_and_dto_guards(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = Path(tmp) / "p1.txt"
                p.write_text(SAMPLE_TRANSCRIPT, encoding="utf-8")
                tr = ingest.ingest_transcript(ws, p, title="Interview P1", actor="human")

                token = "test-secret-token"
                happ = create_human_app(ws, token=token)
                hclient = TestClient(happ, base_url="http://127.0.0.1:8765")
                hclient.get(f"/?token={token}", follow_redirects=False)
                hdrs = {"X-Litdesk": "1"}

                # Create codebook & code passage atomically via REST
                r = hclient.post("/api/codebooks", json={"title": "Health Study"}, headers=hdrs)
                self.assertEqual(r.status_code, 200, r.text)
                cb = r.json()

                r = hclient.post(
                    f"/api/codebooks/{cb['slug']}/assignments",
                    json={
                        "source_id": tr["id"],
                        "text": "Swapping shifts with colleagues",
                        "new_path": ["Coping", "Peer support", "Shift swaps"],
                        "definition": "Trading shifts with teammates",
                        "note": "Explicit coping strategy",
                    },
                    headers=hdrs,
                )
                self.assertEqual(r.status_code, 200, r.text)
                assigned = r.json()
                self.assertEqual(assigned["quote"]["speaker"], "P1")

                # Reader margin pills & text endpoint return clean raw_orig + blocks + source codes
                txt = hclient.get(f"/api/sources/{tr['id']}/text").json()
                self.assertIn("P1: After three consecutive", txt["raw_orig"])
                self.assertTrue(any(b["speaker"] == "P1" for b in txt["blocks"]))
                sc = hclient.get(f"/api/sources/{tr['id']}/codes").json()
                self.assertEqual(len(sc["assignments"]), 1)
                self.assertEqual(sc["assignments"][0]["path"], "Coping › Peer support › Shift swaps")

                # Agent MCP: coder can read code_style, record quote, add leaf code, and assign; forged keys rejected!
                sessions = {
                    "s-coder": SessionInfo(session_id="s-coder", agent="coder", model="ollama/qwen"),
                    "s-analyst": SessionInfo(session_id="s-analyst", agent="analyst", model="ollama/qwen"),
                }
                aapp = create_agent_app(ws, session_lookup=lambda sid: sessions.get(sid))
                aclient = TestClient(aapp)

                # analyst can read code_read (style), cannot call code_assign
                r_ok = aclient.post("/agent-mcp/call", json={"name": "code_read", "arguments": {"codebook_ref": cb["slug"], "view": "style"}}, headers={"X-OpenCode-Session": "s-analyst"})
                self.assertEqual(r_ok.status_code, 200)
                r_deny = aclient.post("/agent-mcp/call", json={"name": "code_assign", "arguments": {"codebook_ref": cb["slug"], "quote_id": "q-1", "code_id": "cd-1"}}, headers={"X-OpenCode-Session": "s-analyst"})
                self.assertEqual(r_deny.status_code, 403)

                # coder cannot pass forged owner key in AgentCodeNodeInput
                r_forge = aclient.post(
                    "/agent-mcp/call",
                    json={"name": "code_node_add", "arguments": {"codebook_ref": cb["slug"], "name": "New", "owner": "human"}},
                    headers={"X-OpenCode-Session": "s-coder"},
                )
                self.assertEqual(r_forge.status_code, 400)

                # coder grounds a quote and assigns it to an existing leaf code
                r_q = aclient.post(
                    "/agent-mcp/call",
                    json={"name": "quote", "arguments": {"source_id": tr["id"], "text": "avoiding caffeine after midnight", "locator_type": "line"}},
                    headers={"X-OpenCode-Session": "s-coder"},
                )
                self.assertEqual(r_q.status_code, 200, r_q.text)
                qid = r_q.json()["result"]["id"]

                r_as = aclient.post(
                    "/agent-mcp/call",
                    json={"name": "code_assign", "arguments": {"codebook_ref": cb["slug"], "quote_id": qid, "code_id": assigned["code_id"], "note": "AI test"}},
                    headers={"X-OpenCode-Session": "s-coder"},
                )
                self.assertEqual(r_as.status_code, 200, r_as.text)
                self.assertEqual(r_as.json()["result"]["owner"], "agent")
                self.assertEqual(r_as.json()["result"]["check_state"], "unchecked")
            finally:
                ws.close()

    def test_coding_undo_no_false_conflict_move_provenance_and_rejected_subtrees(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = Path(tmp) / "p1.txt"
                p.write_text(SAMPLE_TRANSCRIPT, encoding="utf-8")
                tr = ingest.ingest_transcript(ws, p, title="Interview P1", actor="human")
                q1 = knowledge.add_quote(ws, tr["id"], "I cannot sleep past ten in the morning.", actor="human")
                q2 = knowledge.add_quote(ws, tr["id"], "Swapping shifts with colleagues", actor="human")

                cb = coding.create_codebook(ws, "Regression Book", actor="human")
                human_root = coding.add_code_node(ws, cb["id"], "Human Theme", actor="human")
                human_leaf = coding.add_code_node(ws, cb["id"], "Human Leaf", parent_id=human_root["id"], actor="human")

                # 1. Agent session codes a separate branch; later human edits unrelated human_leaf -> Undo still succeeds!
                ai_node = coding.add_code_node(ws, cb["id"], "AI Theme", actor="agent", model="ollama/qwen", session_id="s-ai-undo")
                coding.assign_code(ws, cb["id"], q1["id"], ai_node["id"], note="AI note", actor="agent", model="ollama/qwen", session_id="s-ai-undo")
                coding.update_code_node(ws, human_leaf["id"], definition="Updated by human later", actor="human")
                coding.assign_code(ws, cb["id"], q2["id"], human_leaf["id"], note="Human coding", actor="human")

                undo_res = notes_chats.undo_sessions(ws, ["s-ai-undo"], actor="human")
                self.assertGreaterEqual(undo_res["reverted_deltas"], 1)
                self.assertIsNone(ws.db.conn.execute("SELECT 1 FROM code_nodes WHERE id = ?", (ai_node["id"],)).fetchone())
                self.assertIsNotNone(ws.db.conn.execute("SELECT 1 FROM code_nodes WHERE id = ?", (human_leaf["id"],)).fetchone())

                # 2. move_assignment preserves immutable origin_actor, origin_model, created_at, and allows clearing note=""
                leaf_a = coding.add_code_node(ws, cb["id"], "Leaf A", parent_id=human_root["id"], actor="human")
                leaf_b = coding.add_code_node(ws, cb["id"], "Leaf B", parent_id=human_root["id"], actor="human")
                orig_assign = coding.assign_code(
                    ws, cb["id"], q1["id"], leaf_a["id"], note="Initial AI note",
                    actor="agent", model="anthropic/claude-haiku", session_id="s-move",
                )
                moved = coding.move_assignment(ws, leaf_a["id"], q1["id"], leaf_b["id"], note="", actor="human")
                self.assertEqual(moved["code_id"], leaf_b["id"])
                self.assertEqual(moved["owner"], "human")
                self.assertEqual(moved["origin_actor"], "agent")
                self.assertEqual(moved["origin_model"], "anthropic/claude-haiku")
                self.assertEqual(moved["created_at"], orig_assign["created_at"])
                self.assertEqual(moved["note"], "")

                # Same-code move with note="" clears an existing note
                coding.move_assignment(ws, leaf_b["id"], q1["id"], leaf_b["id"], note="Temporary note", actor="human")
                cleared = coding.move_assignment(ws, leaf_b["id"], q1["id"], leaf_b["id"], note="", actor="human")
                self.assertEqual(cleared["note"], "")
                self.assertEqual(cleared["origin_actor"], "agent")
                self.assertEqual(cleared["origin_model"], "anthropic/claude-haiku")

                # 3. Rejected ancestor excludes descendants from style_guide, list_codebooks, and get_codebook active counts
                rej_root = coding.add_code_node(ws, cb["id"], "Bad Root", actor="agent", model="ollama/qwen")
                rej_child = coding.add_code_node(ws, cb["id"], "Bad Child", parent_id=rej_root["id"], actor="agent", model="ollama/qwen")
                coding.assign_code(ws, cb["id"], q1["id"], rej_child["id"], actor="agent", model="ollama/qwen")
                coding.check_code_node(ws, rej_root["id"], "reject", note="out of scope", codebook_id=cb["id"], actor="human")

                sg = coding.style_guide(ws, cb["id"])
                sg_ids = {c["id"] for c in sg["codes"]}
                self.assertNotIn(rej_root["id"], sg_ids)
                self.assertNotIn(rej_child["id"], sg_ids)

                det = coding.get_codebook(ws, cb["id"], source_id=tr["slug"])
                self.assertEqual(det["stats"]["assignment_count"], 2)  # q2 on human_leaf + q1 on leaf_b (excludes rej_child)
                self.assertEqual(det["stats"]["leaf_count"], 3)  # human_leaf, leaf_a, leaf_b (excludes rej_child)
                listed = coding.list_codebooks(ws)
                self.assertEqual(listed[0]["leaf_count"], 3)
                self.assertEqual(listed[0]["assignment_count"], 2)

                # 4. Rejected assignments do not block reparenting / adding a child under a leaf
                leaf_rej_only = coding.add_code_node(ws, cb["id"], "Only Rejected", parent_id=human_root["id"], actor="human")
                coding.assign_code(ws, cb["id"], q2["id"], leaf_rej_only["id"], actor="agent", model="ollama/qwen")
                coding.check_assignments(ws, [(leaf_rej_only["id"], q2["id"])], "reject", codebook_id=cb["id"], actor="human")
                sub = coding.add_code_node(ws, cb["id"], "Sub Code", parent_id=leaf_rej_only["id"], actor="human")
                self.assertEqual(sub["parent_id"], leaf_rej_only["id"])

                # 5. delete_codebook logs child assignment and node deletions in revisions
                coding.delete_codebook(ws, cb["id"], actor="human")
                rev_row = ws.db.conn.execute("SELECT deltas_json FROM revisions WHERE tool = 'codebook_delete' ORDER BY rev_id DESC LIMIT 1").fetchone()
                self.assertIsNotNone(rev_row)
                self.assertIn("code_assignments", rev_row["deltas_json"])
                self.assertIn("code_nodes", rev_row["deltas_json"])
                self.assertIn("codebooks", rev_row["deltas_json"])
            finally:
                ws.close()

    def test_rejected_ai_child_dead_end_source_quote_codes_and_summary_pending_count(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = Path(tmp) / "p1.txt"
                p.write_text(SAMPLE_TRANSCRIPT, encoding="utf-8")
                tr = ingest.ingest_transcript(ws, p, title="Interview P1", actor="human")
                q1 = knowledge.add_quote(ws, tr["id"], "I cannot sleep past ten in the morning.", actor="human")
                q2 = knowledge.add_quote(ws, tr["id"], "Swapping shifts with colleagues", actor="human")

                cb = coding.create_codebook(ws, "Rejected Node Book", actor="human")
                parent_leaf = coding.add_code_node(ws, cb["id"], "Recovery", actor="human")
                # AI proposes child under parent_leaf, then human rejects that child
                ai_child = coding.add_code_node(
                    ws, cb["id"], "Rejected AI Child", parent_id=parent_leaf["id"],
                    actor="agent", model="ollama/qwen",
                )
                coding.check_code_node(ws, ai_child["id"], "reject", note="bad split", codebook_id=cb["id"], actor="human")

                # parent_leaf is once again a usable leaf: _has_children=False, is_leaf=True, list_codebooks leaf_count=1
                self.assertFalse(coding._has_children(ws.db.conn, parent_leaf["id"]))
                det = coding.get_codebook(ws, cb["id"])
                by_id = {n["id"]: n for n in det["nodes"]}
                self.assertTrue(by_id[parent_leaf["id"]]["is_leaf"])
                self.assertEqual(coding.list_codebooks(ws)[0]["leaf_count"], 1)

                # Assigning directly to parent_leaf succeeds (dead-end fixed)
                assigned = coding.assign_code(ws, cb["id"], q1["id"], parent_leaf["id"], actor="human")
                self.assertEqual(assigned["code_id"], parent_leaf["id"])

                # Merging another leaf into parent_leaf also succeeds
                other_leaf = coding.add_code_node(ws, cb["id"], "Other Leaf", actor="human")
                coding.assign_code(ws, cb["id"], q2["id"], other_leaf["id"], actor="human")
                merged = coding.merge_code_nodes(ws, [other_leaf["id"]], parent_leaf["id"], codebook_id=cb["id"], actor="human")
                m_by_id = {n["id"]: n for n in merged["nodes"]}
                self.assertEqual(m_by_id[parent_leaf["id"]]["direct_count"], 2)

                # Rejected 3-tier ancestor excludes descendant assignments from source_quote_codes & workspace summary
                t1 = coding.add_code_node(ws, cb["id"], "AI Tier 1", actor="agent", model="ollama/qwen")
                t2 = coding.add_code_node(ws, cb["id"], "AI Tier 2", parent_id=t1["id"], actor="agent", model="ollama/qwen")
                t3 = coding.add_code_node(ws, cb["id"], "AI Tier 3", parent_id=t2["id"], actor="agent", model="ollama/qwen")
                coding.assign_code(ws, cb["id"], q1["id"], t3["id"], actor="agent", model="ollama/qwen")

                token = "tok-coding-summary"
                app = create_human_app(ws, token=token)
                client = TestClient(app, base_url="http://127.0.0.1:8765")
                client.get(f"/?token={token}", follow_redirects=False)

                self.assertEqual(coding.count_pending_ai_codings(ws), 1)
                self.assertEqual(client.get("/api/workspace/summary").json()["pending_ai_codings"], 1)
                sc_before = coding.source_quote_codes(ws, tr["id"])
                self.assertTrue(any(a["code_id"] == t3["id"] for a in sc_before["by_quote"][q1["id"]]))

                # Reject Tier 1 ancestor -> Tier 3 assignment disappears from Reader pills, assignments, and pending_ai_codings
                coding.check_code_node(ws, t1["id"], "reject", note="off-topic tree", codebook_id=cb["id"], actor="human")
                self.assertEqual(coding.count_pending_ai_codings(ws), 0)
                self.assertEqual(client.get("/api/workspace/summary").json()["pending_ai_codings"], 0)
                sc_after = coding.source_quote_codes(ws, tr["id"])
                self.assertFalse(any(a["code_id"] == t3["id"] for a in sc_after["by_quote"].get(q1["id"], [])))
                self.assertFalse(any(a["code_id"] == t3["id"] for a in sc_after["assignments"]))

                # Agent update_code_node blocked on node under rejected ancestor AND moving under rejected ancestor
                with self.assertRaises(ValueError):
                    coding.update_code_node(ws, t3["id"], name="Renamed under rejected", actor="agent")
                fresh_ai = coding.add_code_node(ws, cb["id"], "Fresh AI", actor="agent", model="ollama/qwen")
                with self.assertRaises(ValueError):
                    coding.update_code_node(ws, fresh_ai["id"], parent_id=t1["id"], actor="agent")

                # Un-rejecting a child whose parent (or ancestor) gained assignments is rejected (preserves leaf-only invariant)
                with self.assertRaisesRegex(ValueError, "parent already has quote assignments"):
                    coding.check_code_node(ws, ai_child["id"], "accept", codebook_id=cb["id"], actor="human")
                # Also blocked when accepting a grandchild under a rejected parent whose grandparent gained assignments
                gp = coding.add_code_node(ws, cb["id"], "Grandparent", actor="human")
                mid = coding.add_code_node(ws, cb["id"], "Mid", parent_id=gp["id"], actor="agent", model="ollama/qwen")
                gc = coding.add_code_node(ws, cb["id"], "Grandchild", parent_id=mid["id"], actor="agent", model="ollama/qwen")
                coding.check_code_node(ws, mid["id"], "reject", codebook_id=cb["id"], actor="human")
                coding.assign_code(ws, cb["id"], q2["id"], gp["id"], actor="human")
                with self.assertRaisesRegex(ValueError, "parent already has quote assignments"):
                    coding.check_code_node(ws, gc["id"], "accept", codebook_id=cb["id"], actor="human")

                # merge_code_nodes explicitly records Undo deltas (deepest-first) for rejected descendants and their assignments
                src_leaf = coding.add_code_node(ws, cb["id"], "Merge Source", actor="human")
                rej_child = coding.add_code_node(ws, cb["id"], "Rej Child", parent_id=src_leaf["id"], actor="agent", model="ollama/qwen")
                rej_gc = coding.add_code_node(ws, cb["id"], "Rej Grandchild", parent_id=rej_child["id"], actor="agent", model="ollama/qwen")
                coding.assign_code(ws, cb["id"], q1["id"], rej_gc["id"], actor="agent", model="ollama/qwen")
                coding.check_code_node(ws, rej_child["id"], "reject", codebook_id=cb["id"], actor="human")
                coding.assign_code(ws, cb["id"], q2["id"], src_leaf["id"], actor="human")
                dst_leaf = coding.add_code_node(ws, cb["id"], "Merge Target", actor="human")
                coding.merge_code_nodes(ws, [src_leaf["id"]], dst_leaf["id"], codebook_id=cb["id"], actor="human")
                merge_rev = ws.db.conn.execute(
                    "SELECT deltas_json FROM revisions WHERE tool = 'code_merge' ORDER BY rev_id DESC LIMIT 1"
                ).fetchone()
                self.assertIsNotNone(merge_rev)
                import json

                merge_deltas = json.loads(merge_rev["deltas_json"])
                del_assign_gc = next(
                    (i for i, d in enumerate(merge_deltas) if d["op"] == "delete" and d["table"] == "code_assignments" and d["pk"]["code_id"] == rej_gc["id"]),
                    None,
                )
                del_node_gc = next(
                    (i for i, d in enumerate(merge_deltas) if d["op"] == "delete" and d["table"] == "code_nodes" and d["pk"]["id"] == rej_gc["id"]),
                    None,
                )
                del_node_child = next(
                    (i for i, d in enumerate(merge_deltas) if d["op"] == "delete" and d["table"] == "code_nodes" and d["pk"]["id"] == rej_child["id"]),
                    None,
                )
                del_node_src = next(
                    (i for i, d in enumerate(merge_deltas) if d["op"] == "delete" and d["table"] == "code_nodes" and d["pk"]["id"] == src_leaf["id"]),
                    None,
                )
                self.assertIsNotNone(del_assign_gc)
                self.assertIsNotNone(del_node_gc)
                self.assertIsNotNone(del_node_child)
                self.assertIsNotNone(del_node_src)
                # Assignments deleted before deepest node, then shallower descendants, then source leaf (so Undo restores parents first)
                self.assertLess(del_assign_gc, del_node_gc)
                self.assertLess(del_node_gc, del_node_child)
                self.assertLess(del_node_child, del_node_src)
            finally:
                ws.close()

    def test_reviving_rejected_child_under_coded_parent_blocked_and_export_excludes_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = Path(tmp) / "p1.txt"
                p.write_text(SAMPLE_TRANSCRIPT, encoding="utf-8")
                tr = ingest.ingest_transcript(ws, p, title="Interview P1", actor="human")
                q1 = knowledge.add_quote(ws, tr["id"], "I cannot sleep past ten in the morning.", actor="human")
                q2 = knowledge.add_quote(ws, tr["id"], "Swapping shifts with colleagues", actor="human")

                cb = coding.create_codebook(ws, "Leaf Invariant Book", actor="human")
                parent = coding.add_code_node(ws, cb["id"], "Recovery", actor="human")
                rej_child = coding.add_code_node(
                    ws, cb["id"], "Rejected Child Split", parent_id=parent["id"], actor="agent", model="ollama/qwen"
                )
                coding.assign_code(ws, cb["id"], q1["id"], rej_child["id"], actor="agent", model="ollama/qwen")
                coding.check_code_node(ws, rej_child["id"], "reject", note="unneeded split", codebook_id=cb["id"], actor="human")

                # Parent is now a usable leaf again; assign q2 directly to parent
                coding.assign_code(ws, cb["id"], q2["id"], parent["id"], actor="human")

                other_leaf = coding.add_code_node(ws, cb["id"], "Coping", actor="human")
                coding.assign_code(ws, cb["id"], q1["id"], other_leaf["id"], actor="human")

                # Every mutation path that would revive/activate rej_child under coded parent is blocked
                with self.assertRaisesRegex(ValueError, "parent already has quote assignments"):
                    coding.update_code_node(ws, rej_child["id"], name="Revived Child", codebook_id=cb["id"], actor="human")
                with self.assertRaisesRegex(ValueError, "parent already has quote assignments"):
                    coding.check_assignments(ws, [(rej_child["id"], q1["id"])], "accept", codebook_id=cb["id"], actor="human")
                with self.assertRaisesRegex(ValueError, "parent already has quote assignments"):
                    coding.assign_code(ws, cb["id"], q1["id"], rej_child["id"], actor="human")
                with self.assertRaisesRegex(ValueError, "parent already has quote assignments"):
                    coding.move_assignment(ws, other_leaf["id"], q1["id"], rej_child["id"], codebook_id=cb["id"], actor="human")
                with self.assertRaisesRegex(ValueError, "parent already has quote assignments"):
                    coding.merge_code_nodes(ws, [other_leaf["id"]], rej_child["id"], codebook_id=cb["id"], actor="human")

                # Leaf-only invariant intact: rej_child stays rejected and parent keeps its direct quote
                det = coding.get_codebook(ws, cb["id"], include_rejected=False)
                node_ids = {n["id"] for n in det["nodes"]}
                self.assertIn(parent["id"], node_ids)
                self.assertNotIn(rej_child["id"], node_ids)
                parent_node = next(n for n in det["nodes"] if n["id"] == parent["id"])
                self.assertTrue(parent_node["is_leaf"])
                self.assertEqual(parent_node["direct_count"], 1)
                self.assertTrue(any(a["code_id"] == parent["id"] and a["quote_id"] == q2["id"] for a in det["assignments"]))
                self.assertFalse(any(a["code_id"] == rej_child["id"] for a in det["assignments"]))

                # Export (.md and .csv) excludes rejected child while preserving parent leaf quotes
                bundle = export_artifact(ws, "codebook", cb["id"])
                md = bundle.files[f"{cb['slug']}-codebook.md"].decode("utf-8")
                csv_txt = bundle.files[f"{cb['slug']}-matrix.csv"].decode("utf-8")
                self.assertNotIn("Rejected Child Split", md)
                self.assertIn("Recovery", md)
                self.assertIn(q2["id"], md)
                self.assertIn("Swapping shifts with colleagues", md)
                self.assertNotIn(rej_child["id"], csv_txt)
                self.assertNotIn("Rejected Child Split", csv_txt)
                self.assertIn(f"{parent['id']},Recovery,1,yes,1,1", csv_txt)
            finally:
                ws.close()

    def test_rejected_quote_guards_and_move_preserves_approved_at(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = Path(tmp) / "p1.txt"
                p.write_text(SAMPLE_TRANSCRIPT, encoding="utf-8")
                tr = ingest.ingest_transcript(ws, p, title="Interview P1", actor="human")
                q1 = knowledge.add_quote(ws, tr["id"], "I cannot sleep past ten in the morning.", actor="agent", model="m/1")
                q2 = knowledge.add_quote(ws, tr["id"], "Swapping shifts with colleagues", actor="human")

                cb = coding.create_codebook(ws, "Guard Book", actor="human")
                c1 = coding.add_code_node(ws, cb["id"], "Code A", actor="human")
                c2 = coding.add_code_node(ws, cb["id"], "Code B", actor="human")
                c3 = coding.add_code_node(ws, cb["id"], "Code C", actor="human")

                # Assign q1 before rejecting it, then reject q1
                coding.assign_code(ws, cb["id"], q1["id"], c1["id"], actor="agent", model="m/1")
                knowledge.check_quote(ws, q1["id"], "reject", note="bad quote", actor="human")

                # WS-2: assign_code rejects rejected quote (AuthorityError for agent, ValueError for human)
                with self.assertRaises(AuthorityError):
                    coding.assign_code(ws, cb["id"], q1["id"], c2["id"], actor="agent", model="m/1")
                with self.assertRaises(ValueError):
                    coding.assign_code(ws, cb["id"], q1["id"], c2["id"], actor="human")

                # WS-2: check_assignments(accept) rejects assignment whose backing quote is rejected
                with self.assertRaises(ValueError):
                    coding.check_assignments(ws, [(c1["id"], q1["id"])], "accept", codebook_id=cb["id"], actor="human")
                self.assertEqual(
                    ws.db.conn.execute("SELECT check_state FROM quotes WHERE id = ?", (q1["id"],)).fetchone()["check_state"],
                    "rejected",
                )

                # WS-2: move_assignment refuses rejected quotes and merge_code_nodes does not promote rejected quotes
                with self.assertRaisesRegex(ValueError, "rejected"):
                    coding.move_assignment(ws, c1["id"], q1["id"], c2["id"], codebook_id=cb["id"], actor="human")
                self.assertEqual(
                    ws.db.conn.execute("SELECT check_state FROM quotes WHERE id = ?", (q1["id"],)).fetchone()["check_state"],
                    "rejected",
                )
                coding.merge_code_nodes(ws, [c1["id"]], c3["id"], codebook_id=cb["id"], actor="human")
                self.assertEqual(
                    ws.db.conn.execute("SELECT check_state FROM quotes WHERE id = ?", (q1["id"],)).fetchone()["check_state"],
                    "rejected",
                )
                c1 = coding.add_code_node(ws, cb["id"], "Code A2", actor="human")

                # WS-13: move_assignment preserves immutable approved_at on human re-move and clears stale rejection note
                a_orig = coding.assign_code(ws, cb["id"], q2["id"], c1["id"], actor="human")
                orig_approved = a_orig["approved_at"]
                self.assertTrue(orig_approved)
                coding.check_assignments(ws, [(c1["id"], q2["id"])], "reject", note="wrong tier", codebook_id=cb["id"], actor="human")
                with mock.patch.object(coding, "now_iso", return_value="2099-05-05T00:00:00Z"):
                    moved = coding.move_assignment(ws, c1["id"], q2["id"], c3["id"], codebook_id=cb["id"], actor="human")
                self.assertEqual(moved["approved_at"], orig_approved)
                self.assertEqual(moved["updated_at"], "2099-05-05T00:00:00Z")
                self.assertEqual(moved["check_state"], "checked")
                self.assertEqual(moved["check_note"], "")
            finally:
                ws.close()

    def test_assign_code_refuses_critique_and_agent_rejected_quotes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = Path(tmp) / "p1.txt"
                p.write_text(SAMPLE_TRANSCRIPT, encoding="utf-8")
                tr = ingest.ingest_transcript(ws, p, title="Interview P1", actor="human")
                q_crit = knowledge.add_quote(
                    ws,
                    tr["id"],
                    "I cannot sleep past ten in the morning.",
                    label="critique",
                    note="Self-report bias",
                    actor="agent",
                    model="m/1",
                )
                q_rej = knowledge.add_quote(
                    ws,
                    tr["id"],
                    "Swapping shifts with colleagues",
                    actor="agent",
                    model="m/1",
                )
                knowledge.check_quote(ws, q_rej["id"], "reject", note="Not relevant", actor="human")

                cb = coding.create_codebook(ws, "Guard Book", actor="human")
                leaf = coding.add_code_node(ws, cb["id"], "Sleep", actor="human")

                # Critique quotes refused for both agent and human
                with self.assertRaises(ValueError):
                    coding.assign_code(ws, cb["id"], q_crit["id"], leaf["id"], actor="agent", model="m/1")
                with self.assertRaises(ValueError):
                    coding.assign_code(ws, cb["id"], q_crit["id"], leaf["id"], actor="human")

                # Rejected quotes refused for agents (AuthorityError)
                with self.assertRaises(AuthorityError):
                    coding.assign_code(ws, cb["id"], q_rej["id"], leaf["id"], actor="agent", model="m/1")
            finally:
                ws.close()

    def test_rejected_quote_coding_views_merge_and_unicode_new_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = Path(tmp) / "p1.txt"
                p1.write_text(SAMPLE_TRANSCRIPT, encoding="utf-8")
                p2 = Path(tmp) / "p2.txt"
                p2.write_text(
                    "I: Any other stressors?\n"
                    "P2: Double weekends leave me exhausted for three days.\n",
                    encoding="utf-8",
                )
                tr1 = ingest.ingest_transcript(ws, p1, title="Interview P1", actor="human")
                tr2 = ingest.ingest_transcript(ws, p2, title="Interview P2", actor="human")

                q_ok = knowledge.add_quote(ws, tr1["id"], "I cannot sleep past ten in the morning.", actor="agent", model="m/1")
                q_rej_ai = knowledge.add_quote(ws, tr1["id"], "Even with blackout curtains the daylight wakes me up.", actor="agent", model="m/1")
                q_rej_hu = knowledge.add_quote(ws, tr1["id"], "Swapping shifts with colleagues", actor="human")
                q_p2 = knowledge.add_quote(ws, tr2["id"], "Double weekends leave me exhausted for three days.", actor="agent", model="m/1")

                cb = coding.create_codebook(ws, "R2 Coding Book", actor="human")
                leaf = coding.add_code_node(ws, cb["id"], "Fatigue", actor="human")
                src_merge = coding.add_code_node(ws, cb["id"], "Merge Source", actor="human")
                dst_merge = coding.add_code_node(ws, cb["id"], "Merge Target", actor="human")

                # Assign quotes before rejecting q_rej_ai, q_rej_hu, and q_p2
                coding.assign_code(ws, cb["id"], q_ok["id"], leaf["id"], actor="agent", model="m/1")
                coding.assign_code(ws, cb["id"], q_rej_ai["id"], leaf["id"], actor="agent", model="m/1")
                coding.assign_code(ws, cb["id"], q_rej_hu["id"], leaf["id"], actor="human")
                # Overlap for merge_code_nodes: human-checked on src_merge, agent-unchecked on dst_merge
                coding.assign_code(ws, cb["id"], q_p2["id"], src_merge["id"], note="human memo", actor="human")
                coding.assign_code(ws, cb["id"], q_p2["id"], dst_merge["id"], note="agent memo", actor="agent", model="m/1")

                knowledge.check_quote(ws, q_rej_ai["id"], "reject", note="bad ai quote", actor="human")
                knowledge.check_quote(ws, q_rej_hu["id"], "reject", note="bad human quote", actor="human")
                knowledge.check_quote(ws, q_p2["id"], "reject", note="bad merge quote", actor="human")

                # Bug 1: merge_code_nodes must NOT promote dst_merge:q_p2 to checked when src assignment is expired / quote is rejected
                coding.merge_code_nodes(ws, [src_merge["id"]], dst_merge["id"], codebook_id=cb["id"], actor="human")
                merged_a = ws.db.conn.execute(
                    "SELECT owner, check_state FROM code_assignments WHERE code_id = ? AND quote_id = ?",
                    (dst_merge["id"], q_p2["id"]),
                ).fetchone()
                self.assertNotEqual(merged_a["check_state"], "checked")
                self.assertEqual(
                    ws.db.conn.execute("SELECT check_state FROM quotes WHERE id = ?", (q_p2["id"],)).fetchone()["check_state"],
                    "rejected",
                )

                # Bug 3: count_pending_ai_codings, list_codebooks, get_codebook, style_guide, source_quote_codes exclude rejected quotes
                self.assertEqual(coding.count_pending_ai_codings(ws), 1)
                listed = coding.list_codebooks(ws)
                self.assertEqual(listed[0]["assignment_count"], 1)
                self.assertEqual(listed[0]["pending_ai_count"], 1)
                self.assertEqual(listed[0]["source_count"], 1)

                det_active = coding.get_codebook(ws, cb["id"], include_rejected=False)
                self.assertEqual([a["quote_id"] for a in det_active["assignments"]], [q_ok["id"]])
                self.assertEqual(det_active["stats"]["assignment_count"], 1)
                self.assertEqual(det_active["stats"]["pending_ai_count"], 1)
                self.assertEqual(det_active["stats"]["source_count"], 1)
                self.assertEqual([s["id"] for s in det_active["matrix"]["sources"]], [tr1["id"]])

                det_all = coding.get_codebook(ws, cb["id"], include_rejected=True)
                self.assertEqual(det_all["stats"]["assignment_count"], 1)
                self.assertEqual(det_all["stats"]["pending_ai_count"], 1)
                self.assertEqual(det_all["stats"]["source_count"], 1)
                leaf_node = next(n for n in det_all["nodes"] if n["id"] == leaf["id"])
                self.assertEqual(leaf_node["direct_count"], 1)
                self.assertEqual(leaf_node["total_count"], 1)
                self.assertEqual(leaf_node["pending_count"], 1)
                a_by_qid = {(a["code_id"], a["quote_id"]): a for a in det_all["assignments"]}
                self.assertEqual(a_by_qid[(leaf["id"], q_rej_ai["id"])]["quote_check_state"], "rejected")
                self.assertEqual(a_by_qid[(leaf["id"], q_rej_hu["id"])]["quote_check_state"], "rejected")

                sg = coding.style_guide(ws, cb["id"])
                leaf_sg = next(c for c in sg["codes"] if c["id"] == leaf["id"])
                self.assertEqual(leaf_sg["count"], 1)
                self.assertEqual([e["quote_id"] for e in leaf_sg["examples"]], [q_ok["id"]])
                self.assertEqual(sg["human_examples"], [])

                sqc = coding.source_quote_codes(ws, tr1["id"])
                self.assertEqual(list(sqc["by_quote"].keys()), [q_ok["id"]])

                # Bug 3 (agent_app): scoped code_read (list, multi-source tree, style) excludes rejected quotes
                notes_chats.create_chat(
                    ws,
                    kind="reader",
                    title="Scoped Reader",
                    source_id=tr1["id"],
                    scope={"search_library": True, "sources": [tr1["id"], tr2["id"]]},
                    session_id="s-r2-coding",
                )
                sessions = {"s-r2-coding": SessionInfo(session_id="s-r2-coding", agent="litdesk-chat", model="m/1")}
                app = create_agent_app(ws, session_lookup=lambda sid: sessions.get(sid))
                client = TestClient(app)
                hdr = {"X-OpenCode-Session": "s-r2-coding"}

                r_list = client.post("/agent-mcp/call", headers=hdr, json={"name": "code_read", "arguments": {}})
                self.assertEqual(r_list.status_code, 200, r_list.text)
                scoped_cb = r_list.json()["result"][0]
                self.assertEqual((scoped_cb["assignment_count"], scoped_cb["pending_ai_count"], scoped_cb["source_count"]), (1, 1, 1))

                r_tree = client.post("/agent-mcp/call", headers=hdr, json={"name": "code_read", "arguments": {"codebook_ref": cb["id"], "view": "tree"}})
                self.assertEqual(r_tree.status_code, 200, r_tree.text)
                scoped_tree = r_tree.json()["result"]
                self.assertEqual(scoped_tree["stats"]["assignment_count"], 1)
                self.assertEqual(scoped_tree["stats"]["pending_ai_count"], 1)
                scoped_leaf = next(n for n in scoped_tree["nodes"] if n["id"] == leaf["id"])
                self.assertEqual(scoped_leaf["direct_count"], 1)

                r_style = client.post("/agent-mcp/call", headers=hdr, json={"name": "code_read", "arguments": {"codebook_ref": cb["id"], "view": "style"}})
                self.assertEqual(r_style.status_code, 200, r_style.text)
                scoped_sg = r_style.json()["result"]
                scoped_sg_leaf = next(c for c in scoped_sg["codes"] if c["id"] == leaf["id"])
                self.assertEqual(scoped_sg_leaf["count"], 1)
                self.assertEqual([e["quote_id"] for e in scoped_sg_leaf["examples"]], [q_ok["id"]])

                # Bug 4: assign_passage(..., new_path=...) matches non-ASCII case variants cleanly
                res1 = coding.assign_passage(
                    ws,
                    cb["id"],
                    tr1["id"],
                    "I cannot sleep past ten in the morning.",
                    new_path=["Überlastung", "Spätschicht"],
                    actor="human",
                )
                res2 = coding.assign_passage(
                    ws,
                    cb["id"],
                    tr1["id"],
                    "avoiding caffeine after midnight really helps.",
                    new_path=["überlastung", "spätschicht"],
                    actor="human",
                )
                self.assertEqual(res1["code_id"], res2["code_id"])
            finally:
                ws.close()

    def test_missing_codebook_ref_on_node_patch_returns_404(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                tok = "coding-404-token"
                app = create_human_app(ws, token=tok)
                client = TestClient(app, base_url="http://127.0.0.1:8765")
                client.get(f"/?token={tok}", follow_redirects=False)
                hdr = {"X-Litdesk": "1", "Origin": "http://127.0.0.1:8765"}
                resp = client.patch("/api/codebooks/nonexistent/nodes/c1", json={"name": "Renamed"}, headers=hdr)
                self.assertEqual(resp.status_code, 404, resp.text)
            finally:
                ws.close()

    def test_stale_rejection_notes_cleared_and_same_second_recreate_no_collision(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p = Path(tmp) / "p1.txt"
                p.write_text(SAMPLE_TRANSCRIPT, encoding="utf-8")
                tr = ingest.ingest_transcript(ws, p, title="Interview P1", actor="human")
                q1 = knowledge.add_quote(ws, tr["id"], "I cannot sleep past ten in the morning.", actor="human")
                cb = coding.create_codebook(ws, "Note Cleanup CB", actor="human")

                # 1. check_code_node accept clears stale rejection check_note
                n1 = coding.add_code_node(ws, cb["id"], "Fatigue", actor="agent", model="m/1")
                coding.check_code_node(ws, n1["id"], "reject", note="Too vague", actor="human")
                accepted_n1 = coding.check_code_node(ws, n1["id"], "accept", note="", actor="human")
                self.assertEqual((accepted_n1["check_state"], accepted_n1["check_note"]), ("checked", ""))

                # 2. update_code_node by human clears stale rejection check_note
                coding.check_code_node(ws, n1["id"], "reject", note="Needs rewrite", actor="human")
                updated_n1 = coding.update_code_node(ws, n1["id"], name="Post-shift fatigue", actor="human")
                self.assertEqual((updated_n1["check_state"], updated_n1["check_note"]), ("checked", ""))

                # 3. _promote_ancestors clears stale rejection check_note on promoted parent
                parent = coding.add_code_node(ws, cb["id"], "Parent Theme", actor="agent", model="m/1")
                coding.check_code_node(ws, parent["id"], "reject", note="Old parent reject", actor="human")
                child = coding.add_code_node(ws, cb["id"], "Sub Theme", parent_id=parent["id"], actor="human")
                parent_after = ws.db.conn.execute("SELECT check_state, check_note FROM code_nodes WHERE id = ?", (parent["id"],)).fetchone()
                self.assertEqual((parent_after["check_state"], parent_after["check_note"]), ("checked", ""))

                # 4. check_assignments accept and assign_code human update clear stale rejection check_note
                coding.assign_code(ws, cb["id"], q1["id"], child["id"], actor="agent", model="m/1")
                coding.check_assignments(ws, [(child["id"], q1["id"])], "reject", note="Wrong leaf", actor="human")
                acc_a = coding.check_assignments(ws, [(child["id"], q1["id"])], "accept", note="", actor="human")[0]
                self.assertEqual((acc_a["check_state"], acc_a["check_note"]), ("checked", ""))

                coding.check_assignments(ws, [(child["id"], q1["id"])], "reject", note="Reject again", actor="human")
                reassigned = coding.assign_code(ws, cb["id"], q1["id"], child["id"], note="Confirmed", actor="human")
                self.assertEqual((reassigned["check_state"], reassigned["check_note"]), ("checked", ""))

                # Verify tree_path reuse in source_quote_codes
                sqc = coding.source_quote_codes(ws, tr["id"])
                self.assertEqual(sqc["by_quote"][q1["id"]][0]["path"], "Parent Theme › Sub Theme")

                # 5. Same-second delete + recreate of identical code name produces distinct ID without collision
                with mock.patch("litkit.models.common.now_iso", return_value="2026-06-01T12:00:00Z"), mock.patch.object(
                    coding, "now_iso", return_value="2026-06-01T12:00:00Z"
                ):
                    tmp_node = coding.add_code_node(ws, cb["id"], "Transient", actor="human")
                    coding.delete_code_node(ws, tmp_node["id"], actor="human")
                    recreated = coding.add_code_node(ws, cb["id"], "Transient", actor="human")
                self.assertNotEqual(tmp_node["id"], recreated["id"])
            finally:
                ws.close()

    def test_filter_code_style_scope_excludes_rejected_subtrees(self) -> None:
        from litkit.api import _agent_policy

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws = Workspace(root / "ws")
            try:
                pdf = _make_pdf(root / "code-paper.pdf", "Code Paper\n\nParticipants reported clear improvements.")
                src = ingest.ingest_pdf(ws, pdf, title="Code Paper", slug="code-paper", actor="human")
                q = knowledge.add_quote(ws, src["id"], "Participants reported clear improvements.", page=1, actor="human")
                cb = coding.create_codebook(ws, "Themes", slug="themes", actor="human")
                parent = coding.add_code_node(ws, cb["id"], "Parent", actor="agent")
                child = coding.add_code_node(ws, cb["id"], "Child", parent_id=parent["id"], actor="agent")
                coding.assign_code(ws, cb["id"], q["id"], child["id"], actor="agent")
                coding.check_code_node(ws, parent["id"], "reject", note="not relevant", actor="human")

                sg = coding.style_guide(ws, cb["id"])
                filtered = _agent_policy.filter_code_style_scope(ws, sg, {src["id"]})
                counts = {c["id"]: c["count"] for c in filtered["codes"]}
                self.assertEqual(counts.get(child["id"], 0), 0)
            finally:
                ws.close()

    def test_assign_passage_validates_new_path_and_leaf_before_quote_verification(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws = Workspace(root / "ws")
            try:
                pdf = _make_pdf(root / "val-paper.pdf", "Val Paper\n\nExact sentence in paper.")
                src = ingest.ingest_pdf(ws, pdf, title="Val Paper", slug="val-paper", actor="human")
                cb = coding.create_codebook(ws, "ValBook", slug="valbook", actor="human")
                parent = coding.add_code_node(ws, cb["id"], "Parent", actor="human")
                coding.add_code_node(ws, cb["id"], "Child", parent_id=parent["id"], actor="human")

                # Invalid non-leaf code_id and invalid new_path must fail before quote grounding runs
                with self.assertRaisesRegex(ValueError, "leaf"):
                    coding.assign_passage(
                        ws, cb["id"], src["id"], "This quote does not exist anywhere", code_id=parent["id"], actor="human"
                    )
                with self.assertRaisesRegex(ValueError, "new_path"):
                    coding.assign_passage(
                        ws, cb["id"], src["id"], "This quote does not exist anywhere", new_path=["  "], actor="human"
                    )
                with self.assertRaisesRegex(ValueError, "maximum coding hierarchy depth"):
                    coding.assign_passage(
                        ws, cb["id"], src["id"], "This quote does not exist anywhere", new_path=["A", "B", "C", "D"], actor="human"
                    )
            finally:
                ws.close()


if __name__ == "__main__":
    unittest.main()

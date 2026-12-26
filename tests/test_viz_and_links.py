"""Visualization saving, the examples taught to the visualizer agent, and the direction of evidence links."""
from __future__ import annotations

import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import networkx as nx
from fastapi.testclient import TestClient

from litkit import cluster_tree, viz_engine, viz_export, viz_spec
from litkit.api import create_human_app
from litkit.db import AuthorityError, ManuscriptError
from litkit.models import AgentVizSaveInput
from litkit.services import Workspace, ingest, knowledge, notes_chats, sources, synthesis

SKILL = Path(__file__).resolve().parent.parent / "opencode" / "skills" / "lit-viz" / "SKILL.md"


class WorkspaceCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        env = mock.patch.dict("os.environ", {"LITKIT_WORKSPACE": tmp.name})
        env.start()
        self.addCleanup(env.stop)
        self.ws = Workspace(tmp.name)
        self.addCleanup(self.ws.close)
        txt = Path(tmp.name) / "smith.txt"
        txt.write_text("Smith 2024\n\nSleep restriction reduced delayed recall by 18 percent.\n", encoding="utf-8")
        self.src = ingest.ingest_transcript(self.ws, txt, title="Smith 2024", actor="human")
        quote = knowledge.add_quote(self.ws, self.src["id"], "Sleep restriction reduced delayed recall by 18 percent", actor="human")
        self.fn = knowledge.create_item(
            self.ws, kind="finding", statement="Sleep loss reduces recall.", source_id=self.src["id"], quote_ids=[quote["id"]], actor="human"
        )
        self.sf = knowledge.create_item(self.ws, kind="synthesized", statement="Sleep protects memory.", actor="human")


class SkillExampleTests(unittest.TestCase):
    def test_every_example_in_the_skill_validates_computes_and_exports(self) -> None:
        blocks = [json.loads(b) for b in re.findall(r"```json\n(.*?)```", SKILL.read_text(encoding="utf-8"), re.S)]
        kinds = {b["kind"] for b in blocks} | {p["kind"] for b in blocks for p in b.get("panels", ())}
        self.assertEqual(kinds, set(viz_spec.KINDS))
        for spec in blocks:
            with self.subTest(title=spec["title"]):
                dto = AgentVizSaveInput(slug="example", title=spec["title"], spec=spec)
                self.assertIn("<svg", viz_export.export_svg(viz_engine.compute_viz(dto.spec)))

    def test_dashboard_preserves_panel_id_and_span_and_bar_anchors_to_base_y(self) -> None:
        # DB-2: compute_viz preserves panel id and span on dashboard panels
        dash_spec = {
            "kind": "dashboard",
            "title": "Dash",
            "columns": 2,
            "panels": [
                {"id": "wide", "span": 2, "kind": "chart", "chart_type": "bar", "title": "Wide", "series": [{"name": "S", "points": [{"x": "A", "y": 10}]}]},
                {"id": "narrow", "span": 1, "kind": "chart", "chart_type": "bar", "title": "Narrow", "series": [{"name": "S", "points": [{"x": "A", "y": 5}]}]},
            ],
        }
        computed = viz_engine.compute_viz(dash_spec)
        self.assertEqual([(p["id"], p["span"]) for p in computed["panels"]], [("wide", 2), ("narrow", 1)])
        dash_svg = viz_export.export_svg(computed, width=800, height=500)
        panel_widths = [float(w) for w in re.findall(r'<rect x="[^"]+" y="[^"]+" width="([^"]+)" height="[^"]+" rx="6" fill="#f8fafc"', dash_svg)]
        self.assertEqual(len(panel_widths), 2)
        self.assertGreater(panel_widths[0], panel_widths[1] * 1.8)

        # DB-5: non-stacked bar with non-zero y_domain anchors to base_y (within plot bounds)
        for ctype in ("bar", "grouped_bar"):
            bar_spec = {
                "kind": "chart",
                "chart_type": ctype,
                "title": "High Domain",
                "y_domain": [50, 100],
                "series": [{"name": "S1", "color": "#3346D3", "points": [{"x": "A", "y": 75}]}],
            }
            svg = viz_export.export_svg(viz_engine.compute_viz(bar_spec), width=600, height=400)
            m = re.search(r'<rect x="[^"]+" y="([^"]+)" width="[^"]+" height="([^"]+)" rx="2" fill="#3346D3"/>', svg)
            self.assertIsNotNone(m, ctype)
            y, h = float(m.group(1)), float(m.group(2))
            self.assertLessEqual(y + h, 400.0)
            # Plot area bottom is head_h(34) + 26 + (400 - 34 - 72) = 354; y=75 is halfway up (height ~147)
            self.assertAlmostEqual(y + h, 354.0, delta=2.0)
            self.assertAlmostEqual(h, 147.0, delta=2.0)


class LayeredLayoutTests(unittest.TestCase):
    @staticmethod
    def _positions(ids: list[str], edges: list[dict]) -> dict[str, tuple[float, float]]:
        spec = {"kind": "graph", "layout": "layered", "nodes": [{"id": i} for i in ids], "edges": edges}
        return {n["id"]: (n["x"], n["y"]) for n in viz_engine.compute_viz(viz_spec.normalize_spec(spec))["nodes"]}

    def test_long_layers_wrap_and_edges_still_point_forward(self) -> None:
        many = [f"c{i}" for i in range(40)]
        edges = [{"source": "root", "target": c} for c in many] + [{"source": "c7", "target": "end"}]
        at = self._positions([*many, "root", "end"], edges)
        self.assertEqual(len(set(at.values())), len(at))
        self.assertTrue(all(at[e["source"]][0] < at[e["target"]][0] for e in edges))
        columns = [x for x, _ in at.values()]
        self.assertLessEqual(max(columns.count(x) for x in columns), 10)

    def test_neighbours_line_up_so_edges_do_not_cross(self) -> None:
        edges = [{"source": "a1", "target": "z3"}, {"source": "a2", "target": "z2"}, {"source": "a3", "target": "z1"}]
        at = self._positions(["a1", "a2", "a3", "z1", "z2", "z3"], edges)
        self.assertTrue(all(at[e["source"]][1] == at[e["target"]][1] for e in edges))


class VizSaveTests(WorkspaceCase):
    SPEC = {"kind": "graph", "nodes": [{"id": "a"}], "edges": []}

    def test_source_slug_and_collection_name_resolve_to_ids(self) -> None:
        col = sources.upsert_collection(self.ws, "Sleep", actor="human")
        row = synthesis.save_viz(self.ws, "v1", title="V", spec=self.SPEC, source_id=self.src["slug"], collection_id="sleep", actor="agent")
        self.assertEqual((row["source_id"], row["collection_id"]), (self.src["id"], col["id"]))
        with self.assertRaisesRegex(LookupError, "collection not found"):
            synthesis.save_viz(self.ws, "v2", title="V", spec=self.SPEC, collection_id="nope", actor="agent")

    def test_agent_cannot_overwrite_a_human_visualization(self) -> None:
        synthesis.save_viz(self.ws, "mine", title="Mine", spec=self.SPEC, actor="human")
        with self.assertRaises(AuthorityError):
            synthesis.save_viz(self.ws, "mine", title="Theirs", spec=self.SPEC, actor="agent")


    def test_agents_get_the_spec_and_a_summary_without_coordinates(self) -> None:
        spec = {**self.SPEC, "nodes": [{"id": "a", "label": "A"}, {"id": "b", "label": "B"}], "edges": [{"source": "a", "target": "b"}]}
        saved = synthesis.save_viz(self.ws, "map", title="Map", spec=spec, actor="agent", model="m/1")
        summary = synthesis.viz_summary(saved)
        self.assertEqual((summary["slug"], summary["kind"], summary["nodes"], summary["edges"]), ("map", "graph", 2, 1))
        self.assertNotIn("spec_json", summary)
        shown = synthesis.viz_for_agent(self.ws, "map")
        self.assertEqual([n["id"] for n in shown["spec"]["nodes"]], ["a", "b"])
        self.assertTrue(shown["layout"]["effective_layout"])
        self.assertNotIn('"x":', json.dumps(shown))

    def test_rename_makes_it_yours_and_delete_removes_it(self) -> None:
        synthesis.save_viz(self.ws, "map", title="Map", spec=self.SPEC, actor="agent", model="m/1")
        with self.assertRaisesRegex(ValueError, "title"):
            synthesis.rename_viz(self.ws, "map", " ")
        row = synthesis.rename_viz(self.ws, "map", "Better map")
        self.assertEqual((row["title"], row["slug"], row["owner"], row["origin_actor"]), ("Better map", "map", "human", "agent"))
        with self.assertRaises(AuthorityError):
            synthesis.save_viz(self.ws, "map", title="Mine", spec=self.SPEC, actor="agent", model="m/1")
        synthesis.delete_viz(self.ws, "map")
        with self.assertRaises(LookupError):
            synthesis.render_viz(self.ws, "map")

    def test_render_viz_graphml_preserves_computed_coordinates_and_group_colors(self) -> None:
        spec = {
            "kind": "graph",
            "layout": "layered",
            "nodes": [
                {"id": "a", "label": "Alpha", "group": "methods"},
                {"id": "b", "label": "Beta", "group": "outcomes"},
            ],
            "edges": [{"source": "a", "target": "b"}],
        }
        synthesis.save_viz(self.ws, "gml-map", title="GraphML Map", spec=spec, actor="human")
        rendered = synthesis.render_viz(self.ws, "gml-map", fmt="layout")["layout"]
        xml = synthesis.render_viz(self.ws, "gml-map", fmt="graphml")
        G = nx.parse_graphml(xml)
        coords = {nid: (float(G.nodes[nid]["x"]), float(G.nodes[nid]["y"])) for nid in ("a", "b")}
        self.assertTrue(any(xy != (0.0, 0.0) for xy in coords.values()))
        self.assertNotEqual(coords["a"], coords["b"])
        layout_by_id = {n["id"]: n for n in rendered["nodes"]}
        for nid in ("a", "b"):
            self.assertAlmostEqual(coords[nid][0], float(layout_by_id[nid]["x"]), places=5)
            self.assertAlmostEqual(coords[nid][1], float(layout_by_id[nid]["y"]), places=5)
            self.assertRegex(G.nodes[nid]["color"], r"^#[0-9A-Fa-f]{6}$")
            self.assertEqual(G.nodes[nid]["color"], rendered["group_colors"][layout_by_id[nid]["group"]])
        self.assertNotEqual(G.nodes["a"]["color"], G.nodes["b"]["color"])


class SynthesisRegressionTests(WorkspaceCase):
    def test_rq_tracking_summary_excludes_rejected_paper_rqs(self) -> None:
        pq_keep = sources.add_paper_rq(self.ws, self.src["id"], "Does sleep loss impair delayed recall?", actor="agent", model="m/1")
        pq_rej = sources.add_paper_rq(self.ws, self.src["id"], "Off-topic administrative note", actor="agent", model="m/1")
        sources.check_paper_rq(self.ws, self.src["id"], pq_rej["id"], "reject", note="Not a research question", actor="human")
        mode_b_ids = {r["id"] for r in synthesis.rq_tracking_summary(self.ws)["mode_b_paper_rqs"]}
        self.assertIn(pq_keep["id"], mode_b_ids)
        self.assertNotIn(pq_rej["id"], mode_b_ids)

    def test_project_paper_map_uses_targeted_summaries_and_cjk_tokenization(self) -> None:
        txt2 = Path(self.ws.root) / "lee.txt"
        txt2.write_text("Lee 2024\n\nParticipants discussed bedtime routines.\n", encoding="utf-8")
        src2 = ingest.ingest_transcript(self.ws, txt2, title="Lee 2024", actor="human")
        sources.set_summary(self.ws, self.src["id"], "methods", "Randomized controlled trial with quantitative placebo arm.", actor="human")
        sources.set_summary(self.ws, src2["id"], "methods", "Qualitative ethnographic interviews with thematic coding.", actor="human")

        synthesis.save_paper_map(
            self.ws,
            "targeted-map",
            title="Targeted Map",
            x_neg="qualitative ethnographic interviews",
            x_pos="randomized controlled quantitative",
            y_neg="short",
            y_pos="long",
            summary_mode="targeted",
            focus="methods",
            actor="human",
        )
        synthesis.save_paper_map(
            self.ws,
            "default-map",
            title="Default Map",
            x_neg="qualitative ethnographic interviews",
            x_pos="randomized controlled quantitative",
            y_neg="short",
            y_pos="long",
            summary_mode="default",
            actor="human",
        )
        targeted_pts = {p["source_id"]: p for p in synthesis.project_paper_map(self.ws, "targeted-map")["points"]}
        default_pts = {p["source_id"]: p for p in synthesis.project_paper_map(self.ws, "default-map")["points"]}
        self.assertGreater(targeted_pts[self.src["id"]]["x"], 0.0)
        self.assertLess(targeted_pts[src2["id"]]["x"], 0.0)
        self.assertEqual(default_pts[self.src["id"]]["x"], 0.0)
        self.assertEqual(default_pts[src2["id"]]["x"], 0.0)

        self.assertEqual(cluster_tree.words("机器学习"), ["机器", "器学", "学习"])
        self.assertEqual(cluster_tree.words("猫"), ["猫"])
        self.assertEqual(cluster_tree.words("BERT模型研究"), ["bert", "模型", "型研", "研究"])


class FigureReferenceTests(WorkspaceCase):
    def test_maps_and_comparisons_resolve_from_live_records(self) -> None:
        rq = knowledge.create_item(self.ws, kind="question", statement="Why sleep?", actor="human")["id"]
        resolve = lambda t: notes_chats.resolve_reference(self.ws, t)
        self.assertEqual(resolve(f"map:{self.sf['id']}")["label"], "Map: Sleep protects memory.")
        self.assertEqual(resolve(f"map:{self.src['slug']}")["data"], {"target": f"map:{self.src['slug']}"})
        self.assertEqual(resolve(f"compare:{rq}")["kind"], "compare")
        for bad in ("map:fn-none", f"compare:{self.sf['id']}", "compare:nothing"):
            with self.assertRaises(LookupError):
                resolve(bad)

    def test_suggestions_offer_them_only_by_prefix(self) -> None:
        targets = lambda q: {i["target"] for i in notes_chats.suggest_references(self.ws, q)["items"]}
        self.assertEqual(targets("map:sleep protects"), {f"map:{self.sf['id']}"})
        self.assertEqual(targets("compare:sleep"), set())
        self.assertNotIn(f"map:{self.sf['id']}", targets("sleep"))

    def test_a_manuscript_cannot_be_mapped(self) -> None:
        path = Path(self.ws.root) / "ms.txt"
        path.write_text("Draft\n\nMy text.\n", encoding="utf-8")
        ms = ingest.ingest_transcript(self.ws, path, title="Draft", actor="human")
        with self.ws.db.transaction(actor="human") as tx:
            tx.update_row("sources", {"id": ms["id"]}, {"kind": "manuscript"})
        with self.assertRaises(LookupError):
            notes_chats.resolve_reference(self.ws, f"map:{ms['slug']}")


class EvidenceLinkTests(WorkspaceCase):
    def _supports(self) -> set[tuple[str, str]]:
        rows = self.ws.db.conn.execute("SELECT src_item_id, dst_item_id FROM item_relations WHERE rel = 'supports'").fetchall()
        return {(r["src_item_id"], r["dst_item_id"]) for r in rows}

    def test_reversed_support_is_listed_and_turned_around_only_on_request(self) -> None:
        fn, sf = self.fn["id"], self.sf["id"]
        knowledge.link_items(self.ws, fn, "supports", sf, actor="human")
        self.assertEqual([(r["src_item_id"], r["dst_item_id"]) for r in knowledge.reversed_links(self.ws)], [(fn, sf)])
        self.assertEqual(knowledge.impact_graph(self.ws, fn)["affected"], [])

        with self.assertRaises(AuthorityError):
            knowledge.reverse_link(self.ws, fn, sf, actor="agent")
        self.assertEqual(self._supports(), {(fn, sf)})

        knowledge.reverse_link(self.ws, fn, sf)
        self.assertEqual(self._supports(), {(sf, fn)})
        self.assertEqual(knowledge.reversed_links(self.ws), [])
        self.assertEqual([n["id"] for n in knowledge.impact_graph(self.ws, fn)["affected"]], [sf])

    def test_turning_around_keeps_an_existing_correct_link(self) -> None:
        fn, sf = self.fn["id"], self.sf["id"]
        knowledge.link_items(self.ws, sf, "supports", fn, actor="human")
        knowledge.link_items(self.ws, fn, "supports", sf, actor="human")
        knowledge.reverse_link(self.ws, fn, sf)
        self.assertEqual(self._supports(), {(sf, fn)})

    def test_removing_a_contests_link_removes_its_objection(self) -> None:
        fn, sf = self.fn["id"], self.sf["id"]
        knowledge.link_items(self.ws, sf, "contests", fn, actor="human")
        self.assertEqual(len(knowledge.get_item(self.ws, fn)["objections"]), 1)
        knowledge.unlink_items(self.ws, sf, "contests", fn, actor="human")
        self.assertEqual(knowledge.get_item(self.ws, fn)["objections"], [])

    def test_an_item_cannot_support_itself(self) -> None:
        with self.assertRaisesRegex(ValueError, "itself"):
            knowledge.link_items(self.ws, self.sf["id"], "supports", self.sf["id"], actor="human")

    def test_link_routes(self) -> None:
        fn, sf = self.fn["id"], self.sf["id"]
        app = create_human_app(self.ws, token="t" * 32)
        with TestClient(app, base_url="http://127.0.0.1:8765") as client:
            client.get("/?token=" + "t" * 32)
            client.headers.update({"X-Litdesk": "1", "Origin": "http://127.0.0.1:8765"})
            self.assertEqual(client.post("/api/knowledge/links", json={"src_item_id": fn, "rel": "supports", "dst_item_id": sf}).status_code, 200)
            self.assertEqual(len(client.get("/api/knowledge/links/reversed").json()), 1)
            self.assertEqual(client.post("/api/knowledge/links/reverse", json={"src_item_id": fn, "dst_item_id": sf}).status_code, 200)
            self.assertEqual(client.post("/api/knowledge/links/reverse", json={"src_item_id": fn, "dst_item_id": sf}).status_code, 404)
            res = client.delete("/api/knowledge/links", params={"src_item_id": sf, "rel": "supports", "dst_item_id": fn})
            self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(self._supports(), set())


class EvidenceMapTests(WorkspaceCase):
    def setUp(self) -> None:
        super().setUp()
        txt = Path(self.ws.root) / "doe.txt"
        txt.write_text("Doe 2023\n\nNaps restored recall in older adults.\n", encoding="utf-8")
        self.doe = ingest.ingest_transcript(self.ws, txt, title="Doe 2023", actor="human")
        q = knowledge.add_quote(self.ws, self.doe["id"], "Naps restored recall in older adults", actor="human")
        self.fn2 = self._item("finding", "Naps restore recall.", source_id=self.doe["id"], quote_ids=[q["id"]])
        self.both = self._item("synthesized", "Sleep in any form helps.", supports=[self.fn["id"], self.fn2["id"]])
        self.only = self._item("synthesized", "Restriction is harmful.", supports=[self.fn["id"]])
        self.top = self._item("model", "Consolidation needs sleep.", supports=[self.only["id"]])
        self.rq = self._item("question", "Does sleep matter?")
        knowledge.link_items(self.ws, self.both["id"], "answers", self.rq["id"], actor="human")

    def _item(self, kind: str, statement: str, **kw) -> dict:
        return knowledge.create_item(self.ws, kind=kind, statement=statement, actor="human", **kw)

    def _map(self, root: str, **kw) -> tuple[dict, dict]:
        data = synthesis.evidence_map(self.ws, root, **kw)
        return data, {n["id"]: n for n in data["nodes"]}

    @staticmethod
    def _support(data: dict) -> dict:
        return {k: {c["id"] for c in v} for k, v in data["support"].items()}

    def test_arrows_and_positions_run_from_evidence_to_conclusions(self) -> None:
        data, nodes = self._map(self.both["id"])
        self.assertEqual(set(nodes), {self.both["id"], self.fn["id"], self.fn2["id"], self.src["id"], self.doe["id"], self.rq["id"]})
        pairs = {(e["source"], e["target"], e["rel"]) for e in data["edges"]}
        self.assertIn((self.fn["id"], self.both["id"], "supports"), pairs)
        self.assertIn((self.src["id"], self.fn["id"], "source"), pairs)
        self.assertIn((self.both["id"], self.rq["id"], "answers"), pairs)
        self.assertTrue(all(nodes[e["source"]]["x"] < nodes[e["target"]]["x"] for e in data["edges"]))
        # `only` also rests on fn: counted there, shown once fn is expanded
        self.assertEqual(nodes[self.fn["id"]]["more"], 1)
        self.assertIn(self.only["id"], self._map(self.both["id"], expand=[self.fn["id"], "unknown"])[1])

    def test_what_is_lost_without_a_paper_or_a_claim(self) -> None:
        want = {"loses": {self.only["id"], self.top["id"]}, "keeps": {self.both["id"]}}
        self.assertEqual(self._support(self._map(self.src["slug"])[0]), want)
        self.assertEqual(self._support(self._map(self.fn["id"])[0]), want)
        # Withdrawn evidence no longer holds anything up, and the claims still resting on it are marked
        knowledge.retract_item(self.ws, self.fn2["id"], reason="error", actor="human")
        self.assertEqual(self._support(self._map(self.src["id"])[0])["keeps"], set())
        self.assertEqual(self._map(self.both["id"])[1][self.both["id"]]["weak"], [self.fn2["id"]])

    def test_edited_evidence_is_named_on_the_claims_resting_on_it(self) -> None:
        knowledge.update_item(self.ws, self.fn["id"], {"statement": "Sleep loss reduces delayed recall."}, actor="human")
        node = self._map(self.only["id"])[1][self.only["id"]]
        self.assertEqual((node["check_state"], node["weak"]), ("objection", []))
        self.assertEqual(node["objections"], [f"evidence {self.fn['id']} was edited"])

    def test_claims_supporting_only_each_other_do_not_hold_themselves_up(self) -> None:
        knowledge.link_items(self.ws, self.only["id"], "supports", self.top["id"], actor="human")
        data, nodes = self._map(self.fn["id"])
        self.assertLessEqual({self.only["id"], self.top["id"]}, self._support(data)["loses"])
        self.assertIn(self.top["id"], nodes)

    def test_contests_never_counts_as_support(self) -> None:
        knowledge.link_items(self.ws, self.sf["id"], "contests", self.fn["id"], actor="human")
        data, nodes = self._map(self.fn["id"])
        self.assertIn(self.sf["id"], nodes)
        self.assertNotIn(self.sf["id"], set().union(*self._support(data).values()))

    def test_limit_keeps_the_nearest_and_counts_the_rest(self) -> None:
        data, nodes = self._map(self.src["id"], limit=3)
        self.assertEqual((len(nodes), data["hidden"]), (3, 3))
        self.assertIn(self.src["id"], nodes)
        self.assertIn(self.fn["id"], nodes)
        self.assertEqual(self._support(data)["loses"], {self.only["id"], self.top["id"]})

    def test_manuscripts_are_refused(self) -> None:
        self.ws.db.conn.execute("UPDATE sources SET kind = 'manuscript' WHERE id = ?", (self.doe["id"],))
        with self.assertRaises(ManuscriptError):
            self._map(self.doe["slug"])
        self.assertNotIn(self.doe["id"], self._map(self.both["id"])[1])
        with self.assertRaises(LookupError):
            self._map("nope")


class ChatVisualizerSubagentAndProposalTests(WorkspaceCase):
    """End-to-end verification of visualizer subagent scoping, viz_save (full + patch), proposals on human-owned figures, and gate rules."""

    def setUp(self) -> None:
        super().setUp()
        other_txt = Path(self.ws.root) / "other.txt"
        other_txt.write_text("Jones 2023\n\nAge moderates memory recall.\n", encoding="utf-8")
        self.other = ingest.ingest_transcript(self.ws, other_txt, title="Jones 2023", actor="human")
        ms_txt = Path(self.ws.root) / "student.txt"
        ms_txt.write_text("Student Draft\n\nManuscript claim.\n", encoding="utf-8")
        self.ms = ingest.ingest_transcript(self.ws, ms_txt, title="Student Draft", actor="human")
        self.ws.db.conn.execute("UPDATE sources SET kind = 'manuscript' WHERE id = ?", (self.ms["id"],))
        self.ws.db.conn.commit()

    def test_subagent_save_patch_human_proposal_preview_apply_copy_and_isolation(self) -> None:
        import importlib.util

        from litkit.api.agent_app import SessionInfo, create_agent_app
        from litkit.api.agent_runner import _chat_permissions
        from litkit.api.human_app import create_human_app
        from litkit.db import record_session_parent
        from litkit.services import proposals

        # Create Synth, Reader (local-only), and Manuscript chats — all with propose_enabled = 0
        synth_ch = notes_chats.create_chat(self.ws, kind="synth", title="Synth Viz")
        reader_ch = notes_chats.create_chat(self.ws, kind="reader", source_id=self.src["id"], title="Reader Viz")
        ms_ch = notes_chats.create_chat(self.ws, kind="manuscript", source_id=self.ms["id"], title="Grading Chat")
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("chats", {"id": synth_ch["id"]}, {"session_id": "ses-synth", "propose_enabled": 0})
            tx.update_row("chats", {"id": reader_ch["id"]}, {"session_id": "ses-reader", "propose_enabled": 0})
            tx.update_row("chats", {"id": ms_ch["id"]}, {"session_id": "ses-ms", "propose_enabled": 0})

        sessions = {
            "ses-synth-viz": SessionInfo(session_id="ses-synth-viz", agent="visualizer", model="m/v", parent_id="ses-synth"),
            "ses-reader-viz": SessionInfo(session_id="ses-reader-viz", agent="visualizer", model="m/v", parent_id="ses-reader"),
            "ses-ms-viz": SessionInfo(session_id="ses-ms-viz", agent="visualizer", model="m/v", parent_id="ses-ms"),
        }
        tok = "viz-subagent-tok"
        hclient = TestClient(create_human_app(self.ws, token=tok), base_url="http://127.0.0.1:8765")
        hclient.get(f"/?token={tok}", follow_redirects=False)
        hclient.headers.update({"X-Litdesk": "1", "Origin": "http://127.0.0.1:8765"})
        aclient = TestClient(create_agent_app(self.ws, session_lookup=sessions.get))

        base_spec = {
            "kind": "graph",
            "title": "Sleep Mechanism",
            "nodes": [{"id": "sleep", "label": "Sleep loss", "citations": [self.fn["id"]]}],
            "edges": [],
        }

        # 1. Manuscript-parent visualizer subagent is strictly refused (403)
        r_ms = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "bad-ms", "title": "Bad", "spec": base_spec}},
            headers={"X-OpenCode-Session": "ses-ms-viz"},
        )
        self.assertEqual(r_ms.status_code, 403)

        # 2. Synth chat visualizer works WITHOUT Allow proposals (propose_enabled=0)
        r_save = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "sleep-mech", "title": "Sleep Mechanism", "spec": base_spec}},
            headers={"X-OpenCode-Session": "ses-synth-viz"},
        )
        self.assertEqual(r_save.status_code, 200, r_save.text)
        self.assertEqual(r_save.json()["result"]["status"], "saved")

        # 3. Incremental viz_save(patch=...) updates AI-owned figure directly
        r_patch = aclient.post(
            "/agent-mcp/call",
            json={
                "name": "viz_save",
                "arguments": {
                    "slug": "sleep-mech",
                    "patch": {
                        "add_nodes": [{"id": "recall", "label": "Recall", "citations": ["note:my-note"]}],
                        "add_edges": [{"source": "sleep", "target": "recall", "label": "reduces", "inferred": True}],
                    },
                },
            },
            headers={"X-OpenCode-Session": "ses-synth-viz"},
        )
        self.assertEqual(r_patch.status_code, 200, r_patch.text)
        self.assertEqual(r_patch.json()["result"]["nodes"], 2)
        self.assertEqual(r_patch.json()["result"]["edges"], 1)

        # 4. Human approves figure (locks owner = human) -> next viz_save(patch=...) automatically creates an edit/viz proposal!
        r_appr = hclient.post("/api/synthesis/viz/sleep-mech/approve")
        self.assertEqual(r_appr.status_code, 200)
        self.assertEqual(r_appr.json()["owner"], "human")

        r_prop = aclient.post(
            "/agent-mcp/call",
            json={
                "name": "viz_save",
                "arguments": {
                    "slug": "sleep-mech",
                    "title": "Sleep Mechanism v2",
                    "patch": {
                        "add_nodes": [{"id": "age", "label": "Age", "citations": [f"{self.other['slug']}, p. 1"]}],
                        "add_edges": [{"source": "age", "target": "recall", "label": "moderates"}],
                    },
                    "reason": "Add age moderator",
                },
            },
            headers={"X-OpenCode-Session": "ses-synth-viz"},
        )
        self.assertEqual(r_prop.status_code, 200, r_prop.text)
        pres = r_prop.json()["result"]
        self.assertEqual(pres["status"], "proposed")
        pid = pres["proposal_id"]
        self.assertIn("+1 node", pres["summary"])

        # Original human-owned figure is untouched until Apply
        orig = synthesis.render_viz(self.ws, "sleep-mech")
        self.assertEqual(len(orig["spec"]["nodes"]), 2)

        # Preview endpoint computes live layout for proposed update
        r_prev = hclient.get(f"/api/proposals/{pid}/preview")
        self.assertEqual(r_prev.status_code, 200, r_prev.text)
        self.assertEqual(r_prev.json()["proposed_title"], "Sleep Mechanism v2")
        self.assertEqual(len(r_prev.json()["layout"]["nodes"]), 3)

        # Apply as copy refuses existing slug collision, then creates sleep-mech-2 and resolves proposal
        r_copy_collide = hclient.post(f"/api/proposals/{pid}/apply-copy", json={"slug": "sleep-mech"})
        self.assertEqual(r_copy_collide.status_code, 400)
        r_copy = hclient.post(f"/api/proposals/{pid}/apply-copy", json={})
        self.assertEqual(r_copy.status_code, 200, r_copy.text)
        self.assertEqual(r_copy.json()["viz"]["slug"], "sleep-mech-2")
        self.assertEqual(len(synthesis.render_viz(self.ws, "sleep-mech")["spec"]["nodes"]), 2)
        self.assertEqual(len(synthesis.render_viz(self.ws, "sleep-mech-2")["spec"]["nodes"]), 3)

        # Dismissing a proposal causes identical re-proposals to report status == "already_dismissed"
        r_prop_dis = aclient.post(
            "/agent-mcp/call",
            json={
                "name": "viz_save",
                "arguments": {
                    "slug": "sleep-mech",
                    "patch": {"add_nodes": [{"id": "dis-node", "label": "Dismissed"}]},
                },
            },
            headers={"X-OpenCode-Session": "ses-synth-viz"},
        )
        pid_dis = r_prop_dis.json()["result"]["proposal_id"]
        self.assertEqual(hclient.post(f"/api/proposals/{pid_dis}/dismiss").status_code, 200)
        r_prop_again = aclient.post(
            "/agent-mcp/call",
            json={
                "name": "viz_save",
                "arguments": {
                    "slug": "sleep-mech",
                    "patch": {"add_nodes": [{"id": "dis-node", "label": "Dismissed"}]},
                },
            },
            headers={"X-OpenCode-Session": "ses-synth-viz"},
        )
        self.assertEqual(r_prop_again.json()["result"]["status"], "already_dismissed")

        # Propose again & 1-click Apply updates sleep-mech in place while keeping owner = human
        r_prop2 = aclient.post(
            "/agent-mcp/call",
            json={
                "name": "viz_save",
                "arguments": {
                    "slug": "sleep-mech",
                    "patch": {"add_nodes": [{"id": "mod2", "label": "Delay"}]},
                },
            },
            headers={"X-OpenCode-Session": "ses-synth-viz"},
        )
        pid2 = r_prop2.json()["result"]["proposal_id"]
        r_acc = hclient.post(f"/api/proposals/{pid2}/accept")
        self.assertEqual(r_acc.status_code, 200, r_acc.text)
        after_acc = synthesis.render_viz(self.ws, "sleep-mech")
        self.assertEqual(after_acc["meta"]["owner"], "human")
        self.assertEqual(len(after_acc["spec"]["nodes"]), 3)
        self.assertEqual(proposals.count_open(self.ws), 0)

        # 5. Reader chat (search_library=False) pins source_id and blocks cross-source save & export
        r_rd_bad = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "other-viz", "title": "Other", "source_id": self.other["id"], "spec": base_spec}},
            headers={"X-OpenCode-Session": "ses-reader-viz"},
        )
        self.assertEqual(r_rd_bad.status_code, 403)
        r_rd_exp_bad = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_export", "arguments": {"slug": "sleep-mech"}},
            headers={"X-OpenCode-Session": "ses-reader-viz"},
        )
        self.assertEqual(r_rd_exp_bad.status_code, 403)
        r_rd_ok = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "smith-fig", "title": "Smith Fig", "spec": base_spec}},
            headers={"X-OpenCode-Session": "ses-reader-viz"},
        )
        self.assertEqual(r_rd_ok.status_code, 200, r_rd_ok.text)
        self.assertEqual(r_rd_ok.json()["result"]["source_id"], self.src["id"])

        # 6. gate.py allows subagent: visualizer on analyst-propose & litdesk-chat, denies on manuscript-chat & analyst
        gate_spec = importlib.util.spec_from_file_location("litkit_gate_test", Path(__file__).resolve().parent.parent / "docker" / "gate.py")
        assert gate_spec and gate_spec.loader
        gate = importlib.util.module_from_spec(gate_spec)
        gate_spec.loader.exec_module(gate)
        self.assertTrue(gate._session({"agent": "analyst-propose", "permissions": _chat_permissions(kind="synth", propose=True)}))
        self.assertTrue(gate._session({"agent": "litdesk-chat", "permissions": _chat_permissions(kind="reader", propose=True)}))
        self.assertTrue(gate._session({"agent": "manuscript-chat", "permissions": _chat_permissions(kind="manuscript", propose=True)}))
        ms_with_viz = [*_chat_permissions(kind="manuscript", propose=True), {"action": "subagent", "resource": "visualizer", "effect": "allow"}]
        self.assertFalse(gate._session({"agent": "manuscript-chat", "permissions": ms_with_viz}))
        an_with_viz = [*_chat_permissions(kind="synth", propose=False), {"action": "subagent", "resource": "visualizer", "effect": "allow"}]
        self.assertFalse(gate._session({"agent": "analyst", "permissions": an_with_viz}))

        # 7. Subagent parent linkage already recorded for Undo
        record_session_parent(self.ws.db, "ses-synth-viz", "ses-synth")
        undone = notes_chats.undo_sessions(self.ws, ["ses-reader-viz"], actor="human")
        self.assertTrue(undone["undone_revisions"])
        with self.assertRaises(LookupError):
            synthesis.render_viz(self.ws, "smith-fig")

    def test_reader_scoped_viz_save_preserves_existing_parent(self) -> None:
        from litkit.api.agent_app import SessionInfo, create_agent_app

        col = sources.upsert_collection(self.ws, "ScopeCol", "Test collection", actor="human")
        sources.set_source_collections(self.ws, self.other["id"], [col["id"]], actor="human")
        base_spec = {
            "kind": "graph",
            "title": "Overview",
            "nodes": [{"id": "a", "label": "A", "citations": [self.fn["id"]]}],
            "edges": [],
        }
        col_viz = synthesis.save_viz(
            self.ws,
            "col-overview",
            title="Collection Overview",
            spec=base_spec,
            collection_id=col["id"],
            actor="agent",
        )
        sib_viz = synthesis.save_viz(
            self.ws,
            "sibling-fig",
            title="Sibling Fig",
            spec=base_spec,
            source_id=self.other["id"],
            actor="agent",
        )
        self.assertIsNone(col_viz["source_id"])
        self.assertEqual(col_viz["collection_id"], col["id"])
        self.assertEqual(sib_viz["source_id"], self.other["id"])

        notes_chats.create_chat(
            self.ws,
            kind="reader",
            title="Scoped Reader",
            source_id=self.src["id"],
            scope={"search_library": True, "collections": [col["id"]]},
            session_id="ses-rd-scoped",
        )
        sessions = {
            "ses-rd-scoped-viz": SessionInfo(
                session_id="ses-rd-scoped-viz",
                agent="visualizer",
                model="test/m",
                parent_id="ses-rd-scoped",
            ),
        }
        aclient = TestClient(create_agent_app(self.ws, session_lookup=sessions.get))
        updated_spec = {
            "kind": "graph",
            "title": "Updated",
            "nodes": [{"id": "a", "label": "A2", "citations": [self.fn["id"]]}],
            "edges": [],
        }

        # Updating an existing in-scope collection viz without source_id/collection_id preserves collection_id and leaves source_id None
        r_col = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "col-overview", "title": "Collection Overview v2", "spec": updated_spec}},
            headers={"X-OpenCode-Session": "ses-rd-scoped-viz"},
        )
        self.assertEqual(r_col.status_code, 200, r_col.text)
        self.assertIsNone(r_col.json()["result"].get("source_id"))
        self.assertEqual(r_col.json()["result"].get("collection_id"), col["id"])
        col_meta = synthesis.render_viz(self.ws, "col-overview")["meta"]
        self.assertIsNone(col_meta["source_id"])
        self.assertEqual(col_meta["collection_id"], col["id"])

        # Updating an existing in-scope sibling-paper viz without source_id preserves sibling source_id (never re-parents to own_sid)
        r_sib = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "sibling-fig", "title": "Sibling Fig v2", "spec": updated_spec}},
            headers={"X-OpenCode-Session": "ses-rd-scoped-viz"},
        )
        self.assertEqual(r_sib.status_code, 200, r_sib.text)
        self.assertEqual(r_sib.json()["result"].get("source_id"), self.other["id"])
        self.assertIsNone(r_sib.json()["result"].get("collection_id"))
        sib_meta = synthesis.render_viz(self.ws, "sibling-fig")["meta"]
        self.assertEqual(sib_meta["source_id"], self.other["id"])
        self.assertIsNone(sib_meta["collection_id"])

        # Brand-new viz without source_id/collection_id still defaults to own_sid
        r_new = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "brand-new-fig", "title": "Brand New", "spec": updated_spec}},
            headers={"X-OpenCode-Session": "ses-rd-scoped-viz"},
        )
        self.assertEqual(r_new.status_code, 200, r_new.text)
        self.assertEqual(r_new.json()["result"].get("source_id"), self.src["id"])


if __name__ == "__main__":
    unittest.main()

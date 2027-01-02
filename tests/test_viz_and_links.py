"""Visualization saving, the examples taught to the visualizer agent, and the direction of evidence links."""
from __future__ import annotations

import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import networkx as nx
from tests._pdf_helpers import make_pdf
from tests.asgi_client import TestClient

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

    def test_safe_str_rejects_xml_nonchars_and_surrogates(self) -> None:
        for bad in ("bad\ufffe", "bad\uffff", "bad\ud800", "bad\udfff"):
            with self.assertRaises(ValueError, msg=repr(bad)):
                viz_spec.safe_str(bad, "title")
        # Valid non-ASCII and non-BMP Unicode still allowed
        self.assertEqual(viz_spec.safe_str("αβγ 日本語 🎉", "title"), "αβγ 日本語 🎉")

    def test_viz_spec_rejects_all_forged_user_keys_case_insensitively(self) -> None:
        from litkit.models.common import FORGED_USER_KEYS, forbid_user_keys

        self.assertTrue(FORGED_USER_KEYS <= viz_spec.FORGED_KEYS)
        for key in (
            "Owner",
            "CHECK_STATE",
            "Origin_Actor",
            "Retracted",
            "Card_Owner",
            "Verdict_Human",
            "Approved_At",
            "MARK",
            "Status",
            " owner ",
            " checked ",
            "\tOwner\n",
        ):
            with self.subTest(key=key):
                with self.assertRaisesRegex(ValueError, "forged check/status field"):
                    viz_spec.normalize_spec({**self.SPEC, key: "human"})
                with self.assertRaisesRegex(ValueError, "forged check/status field"):
                    viz_spec.normalize_spec({"kind": "graph", "nodes": [{"id": "a", "attrs": {key: "1"}}], "edges": []})
                with self.assertRaisesRegex(ValueError, "forged check/status field"):
                    viz_spec.patch_spec(self.SPEC, {key: "human"})
                if key.strip().lower() in FORGED_USER_KEYS:
                    with self.assertRaisesRegex(ValueError, "forbidden authority key"):
                        forbid_user_keys({key: "human"})
                    with self.assertRaisesRegex(ValueError, "forbidden authority key"):
                        forbid_user_keys({"nested": [{key: True}]})

    def test_viz_approved_at_immutable_and_copy_slug_max_80(self) -> None:
        old_ts = "2020-01-01T00:00:00Z"
        saved = synthesis.save_viz(self.ws, "auth-viz", title="Auth Viz", spec=self.SPEC, actor="human")
        self.ws.db.conn.execute("UPDATE visualizations SET approved_at = ? WHERE id = ?", (old_ts, saved["id"]))
        self.ws.db.conn.commit()
        resaved = synthesis.save_viz(self.ws, "auth-viz", title="Auth Viz v2", spec=self.SPEC, actor="human")
        self.assertEqual(resaved["approved_at"], old_ts)
        patched = synthesis.patch_viz(
            self.ws, "auth-viz", patch={"add_nodes": [{"id": "b", "label": "B"}]}, actor="human"
        )
        self.assertEqual(patched["approved_at"], old_ts)

        # SYN-1: copy_viz_slug keeps slugs <= 80 chars and valid even on 80-char base slugs
        from litkit.services.workspace import valid_slug
        long_slug = "a" * 77 + "-bc"  # len == 80; [:78] ends with '-'
        self.assertEqual(len(long_slug), 80)
        synthesis.save_viz(self.ws, long_slug, title="Long Viz", spec=self.SPEC, actor="human")
        c2 = synthesis.copy_viz_slug(self.ws, long_slug)
        self.assertLessEqual(len(c2), 80)
        self.assertEqual(valid_slug(c2), c2)
        self.assertNotIn("--", c2)
        synthesis.save_viz(self.ws, c2, title="Long Viz 2", spec=self.SPEC, actor="human")
        c3 = synthesis.copy_viz_slug(self.ws, long_slug)
        self.assertLessEqual(len(c3), 80)
        self.assertEqual(valid_slug(c3), c3)
        self.assertNotEqual(c2, c3)

    def test_viz_title_stays_synced_across_save_rename_patch(self) -> None:
        # 1. save_viz syncs explicit title into spec_json["title"] and SVG export
        saved = synthesis.save_viz(self.ws, "sync-viz", title="Sleep Overview", spec=self.SPEC, actor="human")
        self.assertEqual(saved["title"], "Sleep Overview")
        self.assertEqual(json.loads(saved["spec_json"])["title"], "Sleep Overview")
        svg = synthesis.render_viz(self.ws, "sync-viz", fmt="svg")
        self.assertIn("Sleep Overview", svg)
        self.assertNotIn("Untitled visualization", svg)

        # save_viz with empty title falls back to spec["title"] (or "Untitled visualization" if spec title is blank)
        from_spec = synthesis.save_viz(
            self.ws, "spec-title", title="   ", spec={**self.SPEC, "title": "Spec Only Title"}, actor="human"
        )
        self.assertEqual(from_spec["title"], "Spec Only Title")
        self.assertEqual(json.loads(from_spec["spec_json"])["title"], "Spec Only Title")
        ws_fallback = synthesis.save_viz(
            self.ws, "ws-title", title="   ", spec={**self.SPEC, "title": "   "}, actor="human"
        )
        self.assertEqual(ws_fallback["title"], "Untitled visualization")
        self.assertEqual(json.loads(ws_fallback["spec_json"])["title"], "Untitled visualization")

        # save_viz and rename_viz reject leading/trailing control chars (e.g. \x0b stripped by str.strip())
        with self.assertRaisesRegex(ValueError, "control characters"):
            synthesis.save_viz(self.ws, "bad-ctrl", title="\x0bBad Title", spec=self.SPEC, actor="human")
        with self.assertRaisesRegex(ValueError, "control characters"):
            synthesis.rename_viz(self.ws, "sync-viz", "\x0bBad Title")

        # 2. rename_viz updates both title column and spec_json["title"]
        renamed = synthesis.rename_viz(self.ws, "sync-viz", "Renamed Sleep Map")
        self.assertEqual(renamed["title"], "Renamed Sleep Map")
        self.assertEqual(json.loads(renamed["spec_json"])["title"], "Renamed Sleep Map")
        svg_renamed = synthesis.render_viz(self.ws, "sync-viz", fmt="svg")
        self.assertIn("Renamed Sleep Map", svg_renamed)
        self.assertNotIn("Sleep Overview", svg_renamed)

        # 3. patch_viz with explicit title updates both column and spec_json
        patched_explicit = synthesis.patch_viz(
            self.ws,
            "sync-viz",
            patch={"add_nodes": [{"id": "b", "label": "B"}]},
            title="Explicit Patch Title",
            actor="human",
        )
        self.assertEqual(patched_explicit["title"], "Explicit Patch Title")
        self.assertEqual(json.loads(patched_explicit["spec_json"])["title"], "Explicit Patch Title")
        self.assertIn("Explicit Patch Title", synthesis.render_viz(self.ws, "sync-viz", fmt="svg"))

        # 4. patch_viz with title inside patch updates both column and spec_json
        patched_inner = synthesis.patch_viz(
            self.ws, "sync-viz", patch={"title": "Inner Patch Title"}, actor="human"
        )
        self.assertEqual(patched_inner["title"], "Inner Patch Title")
        self.assertEqual(json.loads(patched_inner["spec_json"])["title"], "Inner Patch Title")

        # 5. patch_viz without title on a legacy diverged row preserves existing["title"] and repairs spec_json
        stale_spec = {**json.loads(patched_inner["spec_json"]), "title": "Untitled visualization"}
        self.ws.db.conn.execute(
            "UPDATE visualizations SET title = ?, spec_json = ? WHERE id = ?",
            ("Legacy Preserved Title", json.dumps(stale_spec), patched_inner["id"]),
        )
        self.ws.db.conn.commit()
        patched_layout = synthesis.patch_viz(
            self.ws, "sync-viz", patch={"layout": "radial"}, actor="human"
        )
        self.assertEqual(patched_layout["title"], "Legacy Preserved Title")
        self.assertEqual(json.loads(patched_layout["spec_json"])["title"], "Legacy Preserved Title")
        self.assertIn("Legacy Preserved Title", synthesis.render_viz(self.ws, "sync-viz", fmt="svg"))

        # 6. patch_viz with None or whitespace-only patch["title"] also preserves existing["title"]
        for blank_title in (None, "   "):
            patched_blank = synthesis.patch_viz(
                self.ws, "sync-viz", patch={"title": blank_title, "layout": "circular"}, actor="human"
            )
            self.assertEqual(patched_blank["title"], "Legacy Preserved Title")
            self.assertEqual(json.loads(patched_blank["spec_json"])["title"], "Legacy Preserved Title")

    def test_viz_proposal_resolve_syncs_title_across_preview_accept_and_copy(self) -> None:
        from litkit.services import proposals

        synthesis.save_viz(self.ws, "prop-viz", title="Original Title", spec=self.SPEC, actor="human")

        # 1. Patch proposal with explicit after["title"] (not inside patch): preview + apply_as_copy
        p_copy = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id="prop-viz",
            after={"title": "Copied v2 Title", "patch": {"add_nodes": [{"id": "b", "label": "B"}]}},
            actor="agent",
        )
        prev = proposals.preview_viz_proposal(self.ws, p_copy["id"])
        self.assertEqual(prev["proposed_title"], "Copied v2 Title")
        self.assertEqual(prev["spec"]["title"], "Copied v2 Title")
        self.assertEqual(prev["layout"]["title"], "Copied v2 Title")

        copied = proposals.apply_viz_proposal_as_copy(self.ws, p_copy["id"], actor="human")
        self.assertEqual(copied["viz"]["title"], "Copied v2 Title")
        self.assertEqual(json.loads(copied["viz"]["spec_json"])["title"], "Copied v2 Title")
        self.assertIn("Copied v2 Title", synthesis.render_viz(self.ws, copied["viz"]["slug"], fmt="svg"))

        # 2. Title-only proposal (no spec, no patch): preview + accept
        p_title_only = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id="prop-viz",
            after={"title": "Title Only Update"},
            actor="agent",
        )
        prev_to = proposals.preview_viz_proposal(self.ws, p_title_only["id"])
        self.assertEqual(prev_to["proposed_title"], "Title Only Update")
        self.assertEqual(prev_to["spec"]["title"], "Title Only Update")
        self.assertEqual(prev_to["layout"]["title"], "Title Only Update")
        proposals.accept_proposal(self.ws, p_title_only["id"], actor="human")
        rendered_to = synthesis.render_viz(self.ws, "prop-viz")
        self.assertEqual(rendered_to["meta"]["title"], "Title Only Update")
        self.assertEqual(rendered_to["spec"]["title"], "Title Only Update")
        self.assertIn("Title Only Update", synthesis.render_viz(self.ws, "prop-viz", fmt="svg"))

        # 3. Full-spec proposal with explicit after["title"] and untitled spec: accept
        p_spec = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id="prop-viz",
            after={"title": "Full Spec Title", "spec": self.SPEC},
            actor="agent",
        )
        proposals.accept_proposal(self.ws, p_spec["id"], actor="human")
        rendered_spec = synthesis.render_viz(self.ws, "prop-viz")
        self.assertEqual(rendered_spec["meta"]["title"], "Full Spec Title")
        self.assertEqual(rendered_spec["spec"]["title"], "Full Spec Title")

        # 4. Patch proposal without title on a legacy diverged row preserves vrow["title"]
        vrow = synthesis.render_viz(self.ws, "prop-viz")["meta"]
        stale_spec = {**json.loads(vrow["spec_json"]), "title": "Stale Legacy Spec Title"}
        self.ws.db.conn.execute(
            "UPDATE visualizations SET title = ?, spec_json = ? WHERE id = ?",
            ("Kept Column Title", json.dumps(stale_spec), vrow["id"]),
        )
        self.ws.db.conn.commit()
        p_legacy = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id="prop-viz",
            after={"patch": {"layout": "circular"}},
            actor="agent",
        )
        proposals.accept_proposal(self.ws, p_legacy["id"], actor="human")
        rendered_leg = synthesis.render_viz(self.ws, "prop-viz")
        self.assertEqual(rendered_leg["meta"]["title"], "Kept Column Title")
        self.assertEqual(rendered_leg["spec"]["title"], "Kept Column Title")
        self.assertIn("Kept Column Title", synthesis.render_viz(self.ws, "prop-viz", fmt="svg"))

        # 5. Patch proposal with None or whitespace-only patch["title"] preserves vrow["title"]
        for blank_title, lay in ((None, "radial"), ("   ", "spring")):
            p_blank = proposals.create_proposal(
                self.ws,
                kind="edit",
                target_type="viz",
                target_id="prop-viz",
                after={"patch": {"title": blank_title, "layout": lay}},
                actor="agent",
            )
            prev_blank = proposals.preview_viz_proposal(self.ws, p_blank["id"])
            self.assertEqual(prev_blank["proposed_title"], "Kept Column Title")
            self.assertEqual(prev_blank["spec"]["title"], "Kept Column Title")
            proposals.accept_proposal(self.ws, p_blank["id"], actor="human")
            rendered_blank = synthesis.render_viz(self.ws, "prop-viz")
            self.assertEqual(rendered_blank["meta"]["title"], "Kept Column Title")
            self.assertEqual(rendered_blank["spec"]["title"], "Kept Column Title")

        # 6. create_proposal rejects forged check glyphs and control chars in after["title"]
        with self.assertRaisesRegex(ValueError, "forged"):
            proposals.create_proposal(
                self.ws,
                kind="edit",
                target_type="viz",
                target_id="prop-viz",
                after={"title": "Verified ✓"},
                actor="agent",
            )
        with self.assertRaisesRegex(ValueError, "control characters"):
            proposals.create_proposal(
                self.ws,
                kind="edit",
                target_type="viz",
                target_id="prop-viz",
                after={"title": "\x0bBad Title"},
                actor="agent",
            )


class SynthesisRegressionTests(WorkspaceCase):
    def test_rq_tracking_summary_excludes_rejected_paper_rqs(self) -> None:
        pq_keep = sources.add_paper_rq(self.ws, self.src["id"], "Does sleep loss impair delayed recall?", actor="agent", model="m/1")
        pq_rej = sources.add_paper_rq(self.ws, self.src["id"], "Off-topic administrative note", actor="agent", model="m/1")
        sources.check_paper_rq(self.ws, self.src["id"], pq_rej["id"], "reject", note="Not a research question", actor="human")
        mode_b_ids = {r["id"] for r in synthesis.rq_tracking_summary(self.ws)["mode_b_paper_rqs"]}
        self.assertIn(pq_keep["id"], mode_b_ids)
        self.assertNotIn(pq_rej["id"], mode_b_ids)

    def test_cjk_tokenization(self) -> None:
        self.assertEqual(cluster_tree.words("机器学习"), ["机器", "器学", "学习"])
        self.assertEqual(cluster_tree.words("猫"), ["猫"])
        self.assertEqual(cluster_tree.words("BERT模型研究"), ["bert", "模型", "型研", "研究"])
        lbl = cluster_tree.cluster_label_from_texts(["机器学习模型", "机器学习方法"], fallback="Theme")
        self.assertNotEqual(lbl, "Theme")
        self.assertIn("学习", lbl)
        self.assertEqual(cluster_tree.cluster_label_from_texts(["猫"], fallback="Theme"), "猫")
        self.assertEqual(cluster_tree.cluster_label_from_texts(["to in 42"], fallback="Theme"), "Theme")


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

        # 1. Manuscript-parent visualizer subagent creates a dossier-scoped grading figure (propose_enabled=0)
        #    and cannot target Research sources, collections, or Research figures.
        ms_spec = {
            "kind": "graph",
            "title": "Student Method Flow",
            "nodes": [{"id": "s1", "label": "Draft claim", "citations": [f"{self.ms['slug']}, p. 1"]}],
            "edges": [],
        }
        r_ms_bad_src = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "bad-ms-src", "title": "Bad", "source_id": self.src["id"], "spec": ms_spec}},
            headers={"X-OpenCode-Session": "ses-ms-viz"},
        )
        self.assertEqual(r_ms_bad_src.status_code, 403)
        r_ms_bad_col = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "bad-ms-col", "title": "Bad", "collection_id": "any", "spec": ms_spec}},
            headers={"X-OpenCode-Session": "ses-ms-viz"},
        )
        self.assertEqual(r_ms_bad_col.status_code, 403)
        r_ms = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "ms-flow", "title": "Student Method Flow", "spec": ms_spec}},
            headers={"X-OpenCode-Session": "ses-ms-viz"},
        )
        self.assertEqual(r_ms.status_code, 200, r_ms.text)
        self.assertEqual(r_ms.json()["result"]["status"], "saved")
        self.assertEqual(r_ms.json()["result"]["scope"], "grading")
        self.assertEqual(r_ms.json()["result"]["source_id"], self.ms["id"])

        # Grading figure stays strictly hidden from Research API, Research visualizer, and Research references
        self.assertEqual([v["slug"] for v in hclient.get("/api/synthesis/viz").json()], [])
        self.assertEqual([v["slug"] for v in hclient.get("/api/synthesis/viz", params={"scope": "grading", "source_id": self.ms["id"]}).json()], ["ms-flow"])
        r_synth_list = aclient.post("/agent-mcp/call", json={"name": "viz_read", "arguments": {}}, headers={"X-OpenCode-Session": "ses-synth-viz"})
        self.assertEqual(r_synth_list.status_code, 200)
        synth_list_res = r_synth_list.json()["result"]
        self.assertEqual(synth_list_res["items"] if isinstance(synth_list_res, dict) else synth_list_res, [])
        r_synth_read_ms = aclient.post("/agent-mcp/call", json={"name": "viz_read", "arguments": {"slug": "ms-flow"}}, headers={"X-OpenCode-Session": "ses-synth-viz"})
        self.assertEqual(r_synth_read_ms.status_code, 403)
        r_synth_overwrite_ms = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "ms-flow", "title": "Hijack", "spec": base_spec}},
            headers={"X-OpenCode-Session": "ses-synth-viz"},
        )
        self.assertEqual(r_synth_overwrite_ms.status_code, 403)
        self.assertNotIn("viz:ms-flow", {i["target"] for i in notes_chats.suggest_references(self.ws, "viz:")["items"]})
        with self.assertRaises(LookupError):
            notes_chats.resolve_reference(self.ws, "viz:ms-flow")

        # Grading figure citation labels resolve its active dossier without leaking other manuscripts
        ms_rendered = synthesis.render_viz(self.ws, "ms-flow", fmt="layout")
        self.assertEqual(ms_rendered["meta"]["scope"], "grading")
        self.assertEqual(ms_rendered["layout"]["citation_labels"].get(f"{self.ms['slug']}, p. 1"), "Student Draft, p. 1")

        # Human-approved grading figure proposals stay off Research Desk and apply-copy preserves grading scope
        self.assertEqual(hclient.post("/api/synthesis/viz/ms-flow/approve").status_code, 200)
        r_ms_prop = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "ms-flow", "patch": {"add_nodes": [{"id": "s2", "label": "Follow-up"}]}}},
            headers={"X-OpenCode-Session": "ses-ms-viz"},
        )
        self.assertEqual(r_ms_prop.status_code, 200, r_ms_prop.text)
        ms_pid = r_ms_prop.json()["result"]["proposal_id"]
        self.assertEqual(r_ms_prop.json()["result"]["status"], "proposed")
        self.assertEqual(proposals.count_open(self.ws), 0)
        self.assertEqual(proposals.list_proposals(self.ws), [])
        r_ms_prev = hclient.get(f"/api/proposals/{ms_pid}/preview")
        self.assertEqual(r_ms_prev.status_code, 200, r_ms_prev.text)
        self.assertEqual(r_ms_prev.json()["scope"], "grading")
        r_ms_copy = hclient.post(f"/api/proposals/{ms_pid}/apply-copy", json={})
        self.assertEqual(r_ms_copy.status_code, 200, r_ms_copy.text)
        self.assertEqual(r_ms_copy.json()["viz"]["scope"], "grading")
        self.assertEqual(r_ms_copy.json()["viz"]["source_id"], self.ms["id"])

        # Research agents cannot submit litkit_propose against a grading visualization
        with self.assertRaises(ManuscriptError):
            proposals.create_proposal(
                self.ws,
                kind="edit",
                target_type="viz",
                target_id="ms-flow",
                after={"title": "Hijacked"},
                actor="agent",
            )

        # manuscript-chat can call litkit_viz_read directly even when search_library=False (dossier-only)
        sessions["ses-ms"] = SessionInfo(session_id="ses-ms", agent="manuscript-chat", model="m/v")
        r_mc_viz = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_read", "arguments": {}},
            headers={"X-OpenCode-Session": "ses-ms"},
        )
        self.assertEqual(r_mc_viz.status_code, 200, r_mc_viz.text)
        mc_res = r_mc_viz.json()["result"]
        mc_items = mc_res["items"] if isinstance(mc_res, dict) else mc_res
        self.assertEqual({i["slug"] for i in mc_items}, {"ms-flow", "ms-flow-2"})

        # viz_export for grading figures segregates files under exports/manuscripts/visualizations/
        r_ms_exp_ok = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_export", "arguments": {"slug": "ms-flow"}},
            headers={"X-OpenCode-Session": "ses-ms-viz"},
        )
        self.assertEqual(r_ms_exp_ok.status_code, 200, r_ms_exp_ok.text)
        exported_files = r_ms_exp_ok.json()["result"]["files"]
        self.assertTrue(exported_files)
        self.assertTrue(all(f.startswith("exports/manuscripts/visualizations/") for f in exported_files), exported_files)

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

        # 5b. Manuscript visualizer cannot read, modify, or export Research figures (or other dossiers' figures)
        r_ms_read_res = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_read", "arguments": {"slug": "sleep-mech"}},
            headers={"X-OpenCode-Session": "ses-ms-viz"},
        )
        self.assertEqual(r_ms_read_res.status_code, 403)
        r_ms_patch_res = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_save", "arguments": {"slug": "sleep-mech", "patch": {"add_nodes": [{"id": "x", "label": "X"}]}}},
            headers={"X-OpenCode-Session": "ses-ms-viz"},
        )
        self.assertEqual(r_ms_patch_res.status_code, 403)
        r_ms_exp_res = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_export", "arguments": {"slug": "sleep-mech"}},
            headers={"X-OpenCode-Session": "ses-ms-viz"},
        )
        self.assertEqual(r_ms_exp_res.status_code, 403)
        r_ms_list = aclient.post(
            "/agent-mcp/call",
            json={"name": "viz_read", "arguments": {}},
            headers={"X-OpenCode-Session": "ses-ms-viz"},
        )
        self.assertEqual(r_ms_list.status_code, 200)
        ms_list_res = r_ms_list.json()["result"]
        ms_items = ms_list_res["items"] if isinstance(ms_list_res, dict) else ms_list_res
        self.assertEqual({i["slug"] for i in ms_items}, {"ms-flow", "ms-flow-2"})

        # 6. gate.py allows subagent: visualizer on analyst-propose, litdesk-chat & manuscript-chat; denies on analyst
        gate_spec = importlib.util.spec_from_file_location("litkit_gate_test", Path(__file__).resolve().parent.parent / "docker" / "gate.py")
        assert gate_spec and gate_spec.loader
        gate = importlib.util.module_from_spec(gate_spec)
        gate_spec.loader.exec_module(gate)
        self.assertTrue(gate._session({"agent": "analyst-propose", "permissions": _chat_permissions(kind="synth", propose=True)}))
        self.assertTrue(gate._session({"agent": "litdesk-chat", "permissions": _chat_permissions(kind="reader", propose=True)}))
        self.assertTrue(gate._session({"agent": "manuscript-chat", "permissions": _chat_permissions(kind="manuscript", propose=True)}))
        ms_with_other_sub = [*_chat_permissions(kind="manuscript", propose=True), {"action": "subagent", "resource": "extractor", "effect": "allow"}]
        self.assertFalse(gate._session({"agent": "manuscript-chat", "permissions": ms_with_other_sub}))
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

    def test_agent_viz_save_human_legacy_title_sync_and_invalid_title_rejection(self) -> None:
        from litkit.api.agent_app import SessionInfo, create_agent_app
        from litkit.services import proposals

        synth_ch = notes_chats.create_chat(self.ws, kind="synth", title="Synth Viz 2")
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("chats", {"id": synth_ch["id"]}, {"session_id": "ses-synth-2", "propose_enabled": 0})
        sessions = {
            "ses-synth-viz-2": SessionInfo(session_id="ses-synth-viz-2", agent="visualizer", model="m/v", parent_id="ses-synth-2"),
        }
        aclient = TestClient(create_agent_app(self.ws, session_lookup=sessions.get))
        headers = {"X-OpenCode-Session": "ses-synth-viz-2"}

        # Human-owned legacy diverged visualization (column title differs from spec_json["title"])
        saved = synthesis.save_viz(
            self.ws,
            "legacy-human",
            title="Kept Human Title",
            spec={"kind": "graph", "nodes": [{"id": "a", "label": "A"}], "edges": []},
            actor="human",
        )
        stale_spec = {**json.loads(saved["spec_json"]), "title": "Untitled visualization"}
        self.ws.db.conn.execute(
            "UPDATE visualizations SET spec_json = ? WHERE id = ?",
            (json.dumps(stale_spec), saved["id"]),
        )
        self.ws.db.conn.commit()

        # Title-less and blank-title patches preserve existing["title"] in proposal title, spec, and summary
        for patch in ({"layout": "radial"}, {"title": "   ", "layout": "circular"}):
            res = aclient.post(
                "/agent-mcp/call",
                json={"name": "viz_save", "arguments": {"slug": "legacy-human", "patch": patch}},
                headers=headers,
            )
            self.assertEqual(res.status_code, 200, res.text)
            body = res.json()["result"]
            self.assertEqual(body["status"], "proposed")
            self.assertEqual(body["title"], "Kept Human Title")
            self.assertNotIn("title updated", body["summary"])
            prev = proposals.preview_viz_proposal(self.ws, body["proposal_id"])
            self.assertEqual(prev["proposed_title"], "Kept Human Title")
            self.assertEqual(prev["spec"]["title"], "Kept Human Title")

        # Full-spec save on human-owned viz syncs dto.title into proposed spec even when spec omits title
        res_full = aclient.post(
            "/agent-mcp/call",
            json={
                "name": "viz_save",
                "arguments": {
                    "slug": "legacy-human",
                    "title": "Proposed Full Title",
                    "spec": {"kind": "graph", "nodes": [{"id": "a", "label": "A"}], "edges": []},
                },
            },
            headers=headers,
        )
        self.assertEqual(res_full.status_code, 200, res_full.text)
        body_full = res_full.json()["result"]
        self.assertEqual(body_full["title"], "Proposed Full Title")
        prev_full = proposals.preview_viz_proposal(self.ws, body_full["proposal_id"])
        self.assertEqual(prev_full["spec"]["title"], "Proposed Full Title")

        # Invalid titles (\x0b control char or forged check glyph) rejected on patch and full-spec saves
        for bad_title in ("\x0bBad Title", "Verified ✓"):
            r_bad_p = aclient.post(
                "/agent-mcp/call",
                json={"name": "viz_save", "arguments": {"slug": "legacy-human", "title": bad_title, "patch": {"layout": "spring"}}},
                headers=headers,
            )
            self.assertEqual(r_bad_p.status_code, 400, (bad_title, r_bad_p.text))
            r_bad_s = aclient.post(
                "/agent-mcp/call",
                json={
                    "name": "viz_save",
                    "arguments": {
                        "slug": "legacy-human",
                        "title": bad_title,
                        "spec": {"kind": "graph", "nodes": [{"id": "a"}], "edges": []},
                    },
                },
                headers=headers,
            )
            self.assertEqual(r_bad_s.status_code, 400, (bad_title, r_bad_s.text))

    def test_visualizer_child_session_permission_inheritance_and_denial_logging(self) -> None:
        import importlib.util
        import io
        from litkit import cli, mcp_proxy
        from litkit.api.agent_app import create_agent_app
        from litkit.api.runner.policy import _chat_permissions, _chat_session_policy
        from tests.opencode_mock import MockOpenCode

        # Active Option A policy omits session-level permissions for all chat kinds
        for kind in ("synth", "reader", "manuscript"):
            pol = _chat_session_policy(kind, propose=False)
            self.assertTrue(pol.use_agent_permissions)
            self.assertTrue(pol.session_propose)

        synth_ch = notes_chats.create_chat(self.ws, kind="synth", title="Synth Viz Inherit")
        reader_ch = notes_chats.create_chat(self.ws, kind="reader", source_id=self.src["id"], title="Reader Viz Inherit")
        base_spec = {
            "kind": "graph",
            "title": "Sleep Graph",
            "nodes": [{"id": "sleep", "label": "Sleep loss", "citations": [self.fn["id"]]}],
            "edges": [],
        }

        with MockOpenCode() as oc:
            oc.subscribed.set()
            lookup = cli._opencode_session_lookup(oc.url)
            aclient = TestClient(create_agent_app(self.ws, session_lookup=lookup))

            # 1. Parent Synth & Reader sessions WITHOUT session-level permissions:
            #    spawning a `visualizer` child leaves child permissions unset -> allowed_tools=None -> viz_read/viz_save/viz_export succeed
            for ch, agent_name, slug in (
                (synth_ch, "analyst-propose", "synth-agent-perm-fig"),
                (reader_ch, "litdesk-chat", "reader-agent-perm-fig"),
            ):
                parent = oc.create(f"{agent_name} parent", agent=agent_name)
                with self.ws.db.transaction(actor="human", record_revision=False) as tx:
                    tx.update_row("chats", {"id": ch["id"]}, {"session_id": parent["id"], "propose_enabled": 0})
                oc.subagent(parent["id"], "msg_1", "visualizer")
                child = next(s for s in oc.sessions.values() if s.get("parentID") == parent["id"])
                self.assertNotIn("permissions", child)

                info = lookup(child["id"])
                self.assertIsNotNone(info)
                assert info is not None
                self.assertEqual(info.agent, "visualizer")
                self.assertIsNone(info.allowed_tools)
                self.assertEqual(info.parent_id, parent["id"])

                hdrs = {"X-OpenCode-Session": child["id"]}
                r_read = aclient.post("/agent-mcp/call", json={"name": "viz_read", "arguments": {}}, headers=hdrs)
                self.assertEqual(r_read.status_code, 200, r_read.text)
                r_save = aclient.post(
                    "/agent-mcp/call",
                    json={"name": "viz_save", "arguments": {"slug": slug, "title": "Sleep Graph", "spec": base_spec}},
                    headers=hdrs,
                )
                self.assertEqual(r_save.status_code, 200, r_save.text)
                r_exp = aclient.post("/agent-mcp/call", json={"name": "viz_export", "arguments": {"slug": slug}}, headers=hdrs)
                self.assertEqual(r_exp.status_code, 200, r_exp.text)

            # 2. Conversely, if a parent session DID pass _chat_permissions(...), MockOpenCode copies it onto `visualizer`
            #    (matching OpenCode v2.5.1) -> _opencode_session_lookup + agent_app deny viz_save with 403!
            for ch, kind, agent_name in (
                (synth_ch, "synth", "analyst-propose"),
                (reader_ch, "reader", "litdesk-chat"),
            ):
                parent_legacy = oc.create(
                    f"{agent_name} legacy perms",
                    agent=agent_name,
                    permissions=_chat_permissions(kind=kind, propose=True),
                )
                with self.ws.db.transaction(actor="human", record_revision=False) as tx:
                    tx.update_row("chats", {"id": ch["id"]}, {"session_id": parent_legacy["id"], "propose_enabled": 0})
                oc.subagent(parent_legacy["id"], "msg_2", "visualizer")
                child_legacy = next(s for s in oc.sessions.values() if s.get("parentID") == parent_legacy["id"])
                self.assertIsInstance(child_legacy.get("permissions"), list)

                legacy_info = lookup(child_legacy["id"])
                self.assertIsNotNone(legacy_info)
                assert legacy_info is not None
                self.assertIsNotNone(legacy_info.allowed_tools)
                self.assertNotIn("viz_save", legacy_info.allowed_tools or [])

                r_denied = aclient.post(
                    "/agent-mcp/call",
                    json={"name": "viz_save", "arguments": {"slug": "blocked-fig", "title": "Blocked", "spec": base_spec}},
                    headers={"X-OpenCode-Session": child_legacy["id"]},
                )
                self.assertEqual(r_denied.status_code, 403, r_denied.text)

        # 3. gate.py allows permissionless chat sessions for agent-defined chat agents, fails closed on unexpected perms, and logs denials
        gate_spec = importlib.util.spec_from_file_location("litkit_gate_viz_perm", Path(__file__).resolve().parent.parent / "docker" / "gate.py")
        assert gate_spec and gate_spec.loader
        gate = importlib.util.module_from_spec(gate_spec)
        gate_spec.loader.exec_module(gate)

        for ag in ("litdesk-chat", "analyst-propose", "manuscript-chat"):
            self.assertTrue(gate._session({"agent": ag}), ag)
            body_bytes, mode = gate._opencode_body("POST", "/api/session", json.dumps({"agent": ag}).encode())
            self.assertEqual(mode, (True, ag, False, False))
            self.assertTrue(body_bytes)
            ok_resp = (
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                + json.dumps({"data": {"id": f"ses_ok_{ag}", "agent": ag}}).encode()
            )
            gate._inspect_session_resp(ok_resp, mode)
            self.assertIn(f"ses_ok_{ag}", gate._PROMPT_SIDS)
            # Upstream injecting unexpected session permissions fails closed
            bad_resp = (
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                + json.dumps({
                    "data": {"id": f"ses_bad_{ag}", "agent": ag, "permissions": [{"action": "*", "resource": "*", "effect": "allow"}]}
                }).encode()
            )
            gate._inspect_session_resp(bad_resp, mode)
            self.assertNotIn(f"ses_bad_{ag}", gate._PROMPT_SIDS)
            # GET /api/session/{sid} re-registers permissionless chat session
            get_resp = (
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                + json.dumps({"data": {"id": f"ses_get_{ag}", "agent": ag}}).encode()
            )
            gate._inspect_session_resp(get_resp, "get")
            self.assertIn(f"ses_get_{ag}", gate._PROMPT_SIDS)

        self.assertFalse(gate._session({"agent": "helper"}))
        self.assertFalse(gate._session({"agent": "analyst"}))

        gate_err = io.StringIO()
        with mock.patch.object(gate.sys, "stderr", gate_err):
            gate._log_deny("agent-mcp", 401, "POST", "/agent-mcp/call?q=ignored\r\nX", "invalid X-Agent-Token\nsecret")
        logged = gate_err.getvalue()
        self.assertIn("litkit-gate: deny agent-mcp HTTP 401 POST /agent-mcp/call:", logged)
        self.assertEqual(len(logged.splitlines()), 1)

        # 4. mcp_proxy logs 401/403 and permission_denied=True to stderr (without token) and prefixes Permission denied:
        proxy_err = io.StringIO()
        secret_tok = "top-secret-proxy-token"
        with (
            mock.patch.object(mcp_proxy.sys, "stderr", proxy_err),
            mock.patch.object(mcp_proxy, "_http_json", return_value=(403, {"ok": False, "error": "agent 'visualizer' is not permitted"})),
        ):
            res_403, err_403 = mcp_proxy.handle_message(
                {"method": "tools/call", "params": {"name": "viz_save", "arguments": {}, "_meta": {"ai.opencode/sessionID": "ses_v1"}}},
                base_url="http://127.0.0.1:8766",
                token=secret_tok,
            )
        self.assertIsNone(err_403)
        self.assertTrue(res_403["isError"])
        self.assertTrue(res_403["content"][0]["text"].startswith("Permission denied: "))
        self.assertIn("permission denied (HTTP 403)", proxy_err.getvalue())
        self.assertIn("tool=viz_save", proxy_err.getvalue())
        self.assertIn("session=ses_v1", proxy_err.getvalue())
        self.assertNotIn(secret_tok, proxy_err.getvalue())

        proxy_err_pd = io.StringIO()
        with (
            mock.patch.object(mcp_proxy.sys, "stderr", proxy_err_pd),
            mock.patch.object(mcp_proxy, "_http_json", return_value=(400, {"ok": False, "error": "manuscripts restricted", "permission_denied": True})),
        ):
            res_pd, _ = mcp_proxy.handle_message(
                {"method": "tools/call", "params": {"name": "eval_read", "arguments": {}, "_meta": {"ai.opencode/sessionID": "ses_v2"}}},
                base_url="http://127.0.0.1:8766",
                token=secret_tok,
            )
        self.assertTrue(res_pd["content"][0]["text"].startswith("Permission denied: "))
        self.assertIn("permission denied (HTTP 400)", proxy_err_pd.getvalue())
        self.assertNotIn(secret_tok, proxy_err_pd.getvalue())

        proxy_err_404 = io.StringIO()
        with (
            mock.patch.object(mcp_proxy.sys, "stderr", proxy_err_404),
            mock.patch.object(mcp_proxy, "_http_json", return_value=(404, {"ok": False, "error": "visualization not found"})),
        ):
            res_404, _ = mcp_proxy.handle_message(
                {"method": "tools/call", "params": {"name": "viz_read", "arguments": {}, "_meta": {"ai.opencode/sessionID": "ses_v3"}}},
                base_url="http://127.0.0.1:8766",
                token=secret_tok,
            )
        self.assertEqual(res_404["content"][0]["text"], "visualization not found")
        self.assertEqual(proxy_err_404.getvalue(), "")


class VizCitationLabelsTests(WorkspaceCase):
    def test_render_viz_and_proposal_preview_resolve_human_readable_citation_labels(self) -> None:
        from litkit.services import proposals, reviews

        # Add a paper-like source with custom page_offset so PDF p. 2 -> reference p. 12
        paper_txt = Path(self.ws.root) / "asai.txt"
        paper_txt.write_text("Asai et al. (2024)\n\nSelf-RAG improves factual accuracy by 15 percent.\n", encoding="utf-8")
        asai = ingest.ingest_transcript(self.ws, paper_txt, title="Asai et al. (2024)", actor="human")
        self.ws.db.conn.execute(
            "UPDATE sources SET kind = 'paper', pages = 20, page_offset = 10 WHERE id = ?",
            (asai["id"],),
        )
        self.ws.db.conn.commit()
        q_asai = knowledge.add_quote(
            self.ws, asai["id"], "Self-RAG improves factual accuracy by 15 percent", page=2, actor="human"
        )
        fn_asai = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Self-RAG improves factual accuracy.",
            source_id=asai["id"],
            quote_ids=[q_asai["id"]],
            actor="human",
        )
        q_noloc = knowledge.add_quote(self.ws, asai["id"], "Self-RAG improves factual accuracy", actor="human")
        self.ws.db.conn.execute("UPDATE quotes SET page = NULL, locator = '' WHERE id = ?", (q_noloc["id"],))
        self.ws.db.conn.commit()
        fn_noq = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="No locator finding.",
            source_id=asai["id"],
            quote_ids=[q_noloc["id"]],
            actor="human",
        )
        rq_long = knowledge.create_item(
            self.ws,
            kind="question",
            statement="How does retrieval-augmented generation affect citation faithfulness across scientific domains?",
            actor="human",
        )

        # Note, collection, review, visualization
        note = notes_chats.upsert_note(self.ws, "retrieval-notes", title="Retrieval Notes", body_md="Notes here.")
        col = sources.upsert_collection(self.ws, "RAG Papers", actor="human")
        rev = reviews.create_review(self.ws, "rag-review", title="RAG Literature Review")
        other_viz = synthesis.save_viz(
            self.ws, "baseline-fig", title="Baseline Comparison", spec={"kind": "graph", "nodes": [{"id": "x"}], "edges": []}, actor="human"
        )

        # Manuscript source, quote, item, and evaluation — MUST NEVER LEAK
        ms_txt = Path(self.ws.root) / "draft.txt"
        ms_txt.write_text("Secret Draft\n\nPrivate student draft text.\n", encoding="utf-8")
        ms = ingest.ingest_transcript(self.ws, ms_txt, title="Secret Draft", actor="human")
        q_ms = knowledge.add_quote(self.ws, ms["id"], "Private student draft text", actor="human")
        fn_ms = knowledge.create_item(
            self.ws, kind="finding", statement="Private manuscript claim.", source_id=ms["id"], quote_ids=[q_ms["id"]], actor="human"
        )
        self.ws.db.conn.execute("UPDATE sources SET kind = 'manuscript' WHERE id = ?", (ms["id"],))
        self.ws.db.conn.execute(
            "INSERT INTO reviews (id, slug, kind, title, created_at, updated_at) VALUES (?, ?, 'evaluation', ?, ?, ?)",
            ("eval-ms-1", "ms-eval", "Secret Evaluation", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"),
        )
        self.ws.db.conn.commit()

        c_src_id_res = f"{asai['id']}, p. 3, Results comparison"
        c_src_id_range = f"{asai['id']}, p. 9-12"
        c_src_slug_tab = f"{asai['slug']}, tab-2"
        c_src_page = f"{asai['id']}#p2"
        c_src_block = f"{asai['slug']}#^b1"
        c_src_bare = asai["id"]
        c_ms_src = f"{ms['id']}, p. 1"
        c_unknown = "src-doesnotexist, p. 4"

        dash_spec = {
            "kind": "dashboard",
            "title": "Evidence Dashboard",
            "panels": [
                {
                    "id": "p-graph",
                    "kind": "graph",
                    "title": "Graph",
                    "containers": [{"id": "grp-1", "label": "Group", "citations": [f"col:{col['id']}"]}],
                    "nodes": [
                        {
                            "id": "n1",
                            "label": "Node 1",
                            "citations": [
                                c_src_id_res,
                                c_src_id_range,
                                c_src_slug_tab,
                                c_src_page,
                                c_src_block,
                                c_src_bare,
                                fn_asai["id"],
                                fn_noq["id"],
                                self.sf["id"],
                                rq_long["id"],
                                q_asai["id"],
                                q_noloc["id"],
                            ],
                        },
                        {
                            "id": "n2",
                            "label": "Node 2",
                            "citations": [
                                f"note:{note['slug']}",
                                f"notes/{note['id']}",
                                f"collection:{col['name']}",
                                f"rev:{rev['slug']}",
                                f"viz:{other_viz['slug']}",
                                c_ms_src,
                                ms["slug"],
                                q_ms["id"],
                                fn_ms["id"],
                                "rev:ms-eval",
                                c_unknown,
                            ],
                        },
                    ],
                    "edges": [{"source": "n1", "target": "n2", "citations": [self.fn["id"]]}],
                },
                {
                    "id": "p-chart",
                    "kind": "chart",
                    "chart_type": "bar",
                    "title": "Chart",
                    "series": [{"name": "S", "points": [{"x": "A", "y": 1, "citations": [f"{self.src['slug']}, Fig. 3"]}]}],
                },
            ],
        }

        synthesis.save_viz(self.ws, "ev-dash", title="Evidence Dashboard", spec=dash_spec, actor="human")
        rendered = synthesis.render_viz(self.ws, "ev-dash", fmt="layout")
        labels = rendered["layout"]["citation_labels"]

        # Source + locator forms preserve locators verbatim and format #pN via page_labels
        self.assertEqual(labels[c_src_id_res], "Asai et al. (2024), p. 3, Results comparison")
        self.assertEqual(labels[c_src_id_range], "Asai et al. (2024), p. 9-12")
        self.assertEqual(labels[c_src_slug_tab], "Asai et al. (2024), tab-2")
        self.assertEqual(labels[c_src_page], "Asai et al. (2024), p. 12")
        self.assertEqual(labels[c_src_block], "Asai et al. (2024)")
        self.assertEqual(labels[c_src_bare], "Asai et al. (2024)")
        self.assertEqual(labels[f"{self.src['slug']}, Fig. 3"], "Smith 2024, Fig. 3")

        # Knowledge items (single-source with quote page/locator, single-source without quote, synthesis, RQ)
        self.assertEqual(labels[fn_asai["id"]], "Asai et al. (2024), p. 11 (finding)")
        self.assertEqual(labels[fn_noq["id"]], "Asai et al. (2024) (finding)")
        self.assertTrue(labels[self.fn["id"]].startswith("Smith 2024"))
        self.assertTrue(labels[self.fn["id"]].endswith("(finding)"))
        self.assertEqual(labels[self.sf["id"]], "Synthesis: Sleep protects memory.")
        self.assertTrue(labels[rq_long["id"]].startswith("RQ: "))
        self.assertTrue(labels[rq_long["id"]].endswith("…"))
        self.assertLessEqual(len(labels[rq_long["id"]]), 66)

        # Quotes
        self.assertEqual(labels[q_asai["id"]], "Asai et al. (2024), p. 11")
        self.assertEqual(labels[q_noloc["id"]], "Asai et al. (2024) (quote)")

        # Notes, collections, reviews, visualizations
        self.assertEqual(labels[f"note:{note['slug']}"], "Note: Retrieval Notes")
        self.assertEqual(labels[f"notes/{note['id']}"], "Note: Retrieval Notes")
        self.assertEqual(labels[f"col:{col['id']}"], "Collection: RAG Papers")
        self.assertEqual(labels[f"collection:{col['name']}"], "Collection: RAG Papers")
        self.assertEqual(labels[f"rev:{rev['slug']}"], "Review: RAG Literature Review")
        self.assertEqual(labels[f"viz:{other_viz['slug']}"], "Figure: Baseline Comparison")

        # Manuscripts & unknown references are strictly omitted
        for omitted in (c_ms_src, ms["slug"], q_ms["id"], fn_ms["id"], "rev:ms-eval", c_unknown):
            self.assertNotIn(omitted, labels)
        self.assertNotIn("Secret Draft", json.dumps(labels))
        self.assertNotIn("Secret Evaluation", json.dumps(labels))

        # SVG and GraphML exports remain unaffected
        svg = synthesis.render_viz(self.ws, "ev-dash", fmt="svg")
        self.assertIn("<svg", svg)
        self.assertNotIn("citation_labels", svg)
        synthesis.save_viz(
            self.ws,
            "ev-graph",
            title="Evidence Graph",
            spec={"kind": "graph", "nodes": [{"id": "a", "citations": [c_src_id_res]}], "edges": []},
            actor="human",
        )
        gml = synthesis.render_viz(self.ws, "ev-graph", fmt="graphml")
        self.assertIn("<graphml", gml)
        self.assertNotIn("citation_labels", gml)

        # preview_viz_proposal also populates layout["citation_labels"]
        prop = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id="ev-graph",
            after={"patch": {"add_nodes": [{"id": "b", "label": "B", "citations": [fn_asai["id"], c_src_id_range]}]}},
            actor="agent",
        )
        preview = proposals.preview_viz_proposal(self.ws, prop["id"])
        p_labels = preview["layout"]["citation_labels"]
        self.assertEqual(p_labels[c_src_id_res], "Asai et al. (2024), p. 3, Results comparison")
        self.assertEqual(p_labels[c_src_id_range], "Asai et al. (2024), p. 9-12")
        self.assertEqual(p_labels[fn_asai["id"]], "Asai et al. (2024), p. 11 (finding)")

    def test_citation_labels_edge_cases_truncation_locators_syntheses_and_manuscript_guards(self) -> None:
        # Long source title (>55 chars) must be truncated BEFORE appending locators
        long_title = "A Very Long Empirical Study of Retrieval-Augmented Generation Faithfulness Across Scientific Domains (2025)"
        long_txt = Path(self.ws.root) / "long.txt"
        long_txt.write_text(f"{long_title}\n\nGrounded synthesis improves precision.\n", encoding="utf-8")
        long_src = ingest.ingest_transcript(self.ws, long_txt, title=long_title, actor="human")
        self.ws.db.conn.execute("UPDATE sources SET kind = 'paper', pages = 20 WHERE id = ?", (long_src["id"],))
        self.ws.db.conn.commit()
        q_long = knowledge.add_quote(self.ws, long_src["id"], "Grounded synthesis improves precision", actor="human")
        self.ws.db.conn.execute("UPDATE quotes SET page = 2, locator = '' WHERE id = ?", (q_long["id"],))
        self.ws.db.conn.commit()
        fn_long = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Grounded synthesis improves precision.",
            source_id=long_src["id"],
            quote_ids=[q_long["id"]],
            actor="human",
        )

        # Cross-paper synthesis and model WITHOUT source_id but WITH 1 backing quote + supports relation
        sf_with_quote = knowledge.create_item(
            self.ws,
            kind="synthesized",
            statement="Cross-paper sleep consolidation improves long-term memory.",
            quote_ids=[q_long["id"]],
            supports=[self.fn["id"], fn_long["id"]],
            actor="human",
        )
        mo_with_quote = knowledge.create_item(
            self.ws,
            kind="model",
            model_type="explanation",
            statement="Dual-process consolidation explains delayed recall.",
            quote_ids=[q_long["id"]],
            supports=[self.fn["id"]],
            actor="human",
        )

        note = notes_chats.upsert_note(self.ws, "methods-note", title="Methods Note", body_md="# Heading\nText.")

        # Manuscript with a REJECTED quote linked to an otherwise-sourceless item, plus a manuscript-linked viz
        ms_txt = Path(self.ws.root) / "ms2.txt"
        ms_txt.write_text("Private Manuscript\n\nConfidential draft sentence.\n", encoding="utf-8")
        ms = ingest.ingest_transcript(self.ws, ms_txt, title="Private Manuscript", actor="human")
        q_ms_rej = knowledge.add_quote(self.ws, ms["id"], "Confidential draft sentence", actor="human")
        fn_ms_rej = knowledge.create_item(
            self.ws, kind="synthesized", statement="Linked via rejected ms quote.", quote_ids=[q_ms_rej["id"]], actor="human"
        )
        ms_viz = synthesis.save_viz(
            self.ws,
            "ms-linked-fig",
            title="Private Manuscript Figure",
            spec={"kind": "graph", "nodes": [{"id": "m"}], "edges": []},
            source_id=ms["id"],
            actor="human",
        )
        self.ws.db.conn.execute("UPDATE quotes SET check_state = 'rejected' WHERE id = ?", (q_ms_rej["id"],))
        self.ws.db.conn.execute("UPDATE sources SET kind = 'manuscript' WHERE id = ?", (ms["id"],))
        self.ws.db.conn.commit()

        c_long_range = f"{long_src['id']}, p. 9-12"
        c_hash_range = f"{self.src['slug']}#p9-12"
        c_hash_p0 = f"{self.src['slug']}#p0"
        c_hash_block = f"{self.src['slug']}#block42"
        c_note_frag = f"note:{note['slug']}#Heading"
        c_notes_frag = f"notes/{note['slug']}#section-2"
        c_fn_loc = f"{fn_long['id']}, p. 3"
        c_fn_same = f"{fn_long['id']}, p. 2"
        c_fn_tab = f"{fn_long['id']}, Table 2"
        c_fn_upper = fn_long["id"].upper()
        c_q_loc = f"{q_long['id']}, p. 5"
        c_q_upper = q_long["id"].upper()

        spec = {
            "kind": "graph",
            "title": "Edge Cases",
            "nodes": [
                {
                    "id": "a",
                    "citations": [
                        c_long_range,
                        c_hash_range,
                        c_hash_p0,
                        c_hash_block,
                        c_note_frag,
                        c_notes_frag,
                        c_fn_loc,
                        c_fn_same,
                        c_fn_tab,
                        c_fn_upper,
                        c_q_loc,
                        c_q_upper,
                        sf_with_quote["id"],
                        mo_with_quote["id"],
                        fn_ms_rej["id"],
                        f"viz:{ms_viz['slug']}",
                    ],
                }
            ],
            "edges": [],
        }
        synthesis.save_viz(self.ws, "edge-cases", title="Edge Cases", spec=spec, actor="human")
        labels = synthesis.render_viz(self.ws, "edge-cases", fmt="layout")["layout"]["citation_labels"]

        # Long source title truncated to <=55 chars before appending ', p. 9-12'
        trunc_prefix = labels[c_long_range].removesuffix(", p. 9-12")
        self.assertTrue(labels[c_long_range].endswith("…, p. 9-12"), labels[c_long_range])
        self.assertLessEqual(len(trunc_prefix), 55)

        # #p9-12, #p0 guard, #block without ^, note fragments
        self.assertEqual(labels[c_hash_range], "Smith 2024, p. 9-12")
        self.assertEqual(labels[c_hash_p0], "Smith 2024")
        self.assertNotIn("p. 0", labels[c_hash_p0])
        self.assertEqual(labels[c_hash_block], "Smith 2024")
        self.assertEqual(labels[c_note_frag], "Note: Methods Note")
        self.assertEqual(labels[c_notes_frag], "Note: Methods Note")

        # Item/quote comma locators and case-insensitive IDs
        self.assertEqual(labels[c_fn_loc], f"{trunc_prefix}, p. 3 (finding)")
        self.assertEqual(labels[c_fn_same], f"{trunc_prefix}, p. 2 (finding)")
        self.assertEqual(labels[c_fn_tab], f"{trunc_prefix}, p. 2, Table 2 (finding)")
        self.assertEqual(labels[c_fn_upper], f"{trunc_prefix}, p. 2 (finding)")
        self.assertEqual(labels[c_q_loc], f"{trunc_prefix}, p. 5")
        self.assertEqual(labels[c_q_upper], f"{trunc_prefix}, p. 2")

        # Synthesized/model without source_id never attributed to single source even with 1 backing quote
        self.assertEqual(labels[sf_with_quote["id"]], "Synthesis: Cross-paper sleep consolidation improves long-term memory.")
        self.assertEqual(labels[mo_with_quote["id"]], "Model: Dual-process consolidation explains delayed recall.")

        # Manuscript guards: rejected manuscript quote item & manuscript-linked viz never leak
        self.assertNotIn(fn_ms_rej["id"], labels)
        self.assertNotIn(f"viz:{ms_viz['slug']}", labels)
        self.assertNotIn("Private Manuscript", json.dumps(labels))

    def test_grading_viz_export_cascade_linked_context_and_v18_migration(self) -> None:
        import sqlite3
        from litkit.api.runner.prompt_context import format_linked_context
        from litkit.db import SCHEMA_VERSION
        from litkit.export import export_workspace_bundle

        self.assertGreaterEqual(SCHEMA_VERSION, 18)

        # Create two separate manuscript dossiers (dossier A with an attachment, dossier B)
        ms_a_txt = Path(self.ws.root) / "ms-a.txt"
        ms_a_txt.write_text("Dossier A\n\nPrimary manuscript paragraph.\n", encoding="utf-8")
        ms_a = ingest.ingest_transcript(self.ws, ms_a_txt, title="Dossier A", actor="human")
        att_a_txt = Path(self.ws.root) / "att-a.txt"
        att_a_txt.write_text("Interview A\n\nParticipant answer.\n", encoding="utf-8")
        att_a = ingest.ingest_transcript(self.ws, att_a_txt, title="Interview A", actor="human")
        ms_b_txt = Path(self.ws.root) / "ms-b.txt"
        ms_b_txt.write_text("Dossier B\n\nOther student manuscript.\n", encoding="utf-8")
        ms_b = ingest.ingest_transcript(self.ws, ms_b_txt, title="Dossier B", actor="human")
        self.ws.db.conn.execute("UPDATE sources SET kind = 'manuscript' WHERE id IN (?, ?, ?)", (ms_a["id"], att_a["id"], ms_b["id"]))
        self.ws.db.conn.execute("UPDATE sources SET parent_source_id = ? WHERE id = ?", (ms_a["id"], att_a["id"]))
        self.ws.db.conn.commit()

        spec_a = {"kind": "graph", "title": "Dossier A Map", "nodes": [{"id": "n1", "label": "Interview", "citations": [f"{att_a['slug']}, p. 1", f"{ms_b['slug']}, p. 1"]}], "edges": []}
        spec_b = {"kind": "graph", "title": "Dossier B Map", "nodes": [{"id": "n1", "label": "B"}], "edges": []}
        spec_r = {"kind": "graph", "title": "Research Map", "nodes": [{"id": "n1", "label": "R"}], "edges": []}
        synthesis.save_viz(self.ws, "dos-a-fig", title="Dossier A Map", spec=spec_a, viz_scope="grading", source_id=att_a["id"], actor="agent")
        synthesis.save_viz(self.ws, "dos-b-fig", title="Dossier B Map", spec=spec_b, viz_scope="grading", source_id=ms_b["id"], actor="agent")
        synthesis.save_viz(self.ws, "res-fig", title="Research Map", spec=spec_r, viz_scope="research", source_id=self.src["id"], actor="agent")

        # Unattached grading visualizations are refused at the service layer
        with self.assertRaises(ValueError):
            synthesis.save_viz(self.ws, "orphan-ms", title="Orphan", spec=spec_b, viz_scope="grading", actor="human")

        # GET /api/synthesis/viz?scope=grading&source_id=<dossier_root> includes attachment-linked dossier figures
        from litkit.api.human_app import create_human_app
        from tests.asgi_client import TestClient

        hclient = TestClient(create_human_app(self.ws, token="t"), base_url="http://127.0.0.1:8765")
        hclient.get("/?token=t", follow_redirects=False)
        self.assertEqual(
            [v["slug"] for v in hclient.get("/api/synthesis/viz", params={"scope": "grading", "source_id": ms_a["id"]}).json()],
            ["dos-a-fig"],
        )

        # delete_viz also cleans up proposals so resolved grading proposals never leak into /api/proposals
        from litkit.services import proposals

        synthesis.approve_viz(self.ws, "dos-b-fig")
        prop_b = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="viz",
            target_id="dos-b-fig",
            after={"title": "Dossier B Map v2"},
            actor="agent",
            allow_grading_viz=True,
        )
        proposals.dismiss_proposal(self.ws, prop_b["id"], actor="human")
        synthesis.delete_viz(self.ws, "dos-b-fig")
        self.assertEqual(proposals.list_proposals(self.ws, status=None, include_manuscripts=False), [])
        # Re-create dos-b-fig for remaining isolation checks
        synthesis.save_viz(self.ws, "dos-b-fig", title="Dossier B Map", spec=spec_b, viz_scope="grading", source_id=ms_b["id"], actor="agent")

        # Citation labels for grading viz resolve active dossier + attachment only, never other dossiers
        labels_a = synthesis.render_viz(self.ws, "dos-a-fig", fmt="layout")["layout"]["citation_labels"]
        self.assertEqual(labels_a.get(f"{att_a['slug']}, p. 1"), "Interview A, p. 1")
        self.assertNotIn(f"{ms_b['slug']}, p. 1", labels_a)
        self.assertNotIn("Dossier B", json.dumps(labels_a))

        # Linked context in manuscript chat resolves active dossier grading viz only (blocks Research & other dossier)
        ctx_a = format_linked_context(
            self.ws,
            ["viz:dos-a-fig", "viz:dos-b-fig", "viz:res-fig"],
            skip_note_ids=set(),
            chat_kind="manuscript",
            allowed_paper_ids=set(),
            dossier_ids={ms_a["id"], att_a["id"]},
        )
        self.assertIn("viz:dos-a-fig", ctx_a)
        self.assertNotIn("viz:dos-b-fig", ctx_a)
        self.assertNotIn("viz:res-fig", ctx_a)

        # Workspace export segregates grading visualizations under manuscripts/visualizations/
        bundle = export_workspace_bundle(self.ws)
        self.assertIn("visualizations/res-fig.md", bundle.files)
        self.assertIn("manuscripts/visualizations/dos-a-fig.md", bundle.files)
        self.assertNotIn("visualizations/dos-a-fig.md", bundle.files)
        idx_md = bundle.files["INDEX.md"].decode("utf-8")
        self.assertIn("## Manuscript Visualizations (Segregated)", idx_md)
        self.assertIn("manuscripts/visualizations/dos-a-fig.md", idx_md)

        # Deleting attachment reparents grading viz to dossier root; deleting dossier root deletes grading viz
        sources.delete_source(self.ws, att_a["id"], actor="human")
        reparented = self.ws.db.conn.execute("SELECT scope, source_id FROM visualizations WHERE slug = 'dos-a-fig'").fetchone()
        self.assertIsNotNone(reparented)
        self.assertEqual(reparented["scope"], "grading")
        self.assertEqual(reparented["source_id"], ms_a["id"])

        sources.delete_source(self.ws, ms_a["id"], actor="human")
        gone = self.ws.db.conn.execute("SELECT 1 FROM visualizations WHERE slug = 'dos-a-fig'").fetchone()
        self.assertIsNone(gone)

        # Migration from v17 (visualizations table without scope column) defaults existing rows to 'research'
        with tempfile.TemporaryDirectory() as tmp:
            ws_dir = Path(tmp) / "legacy_v17"
            ws1 = Workspace(ws_dir)
            ws1.close()
            db_path = ws_dir / ".litkit" / "litkit.db"
            conn = sqlite3.connect(db_path)
            try:
                conn.execute("PRAGMA foreign_keys = OFF")
                conn.execute("DROP TABLE visualizations")
                conn.execute(
                    """CREATE TABLE visualizations (
                        id TEXT PRIMARY KEY,
                        slug TEXT NOT NULL UNIQUE,
                        title TEXT NOT NULL,
                        scope_json TEXT NOT NULL DEFAULT '{}',
                        source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
                        collection_id TEXT REFERENCES collections(id) ON DELETE SET NULL,
                        prompt TEXT NOT NULL DEFAULT '',
                        spec_json TEXT NOT NULL DEFAULT '{}',
                        owner TEXT NOT NULL CHECK (owner IN ('human', 'agent')),
                        origin_actor TEXT NOT NULL CHECK (origin_actor IN ('human', 'agent')),
                        origin_model TEXT,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL,
                        approved_at TEXT
                    )"""
                )
                conn.execute(
                    "INSERT INTO visualizations (id, slug, title, spec_json, owner, origin_actor, created_at, updated_at) "
                    "VALUES ('viz-leg', 'legacy-fig', 'Legacy', '{\"kind\":\"graph\",\"nodes\":[],\"edges\":[]}', 'human', 'human', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
                )
                conn.execute("UPDATE meta_schema SET version = 17")
                conn.commit()
            finally:
                conn.close()
            ws2 = Workspace(ws_dir)
            try:
                row = ws2.db.conn.execute("SELECT scope FROM visualizations WHERE slug = 'legacy-fig'").fetchone()
                self.assertEqual(row["scope"], "research")
            finally:
                ws2.close()

    def test_patch_viz_validates_scope_manuscript_ids(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws = Workspace(root / "ws")
            try:
                pdf = root / "viz-paper.pdf"
                make_pdf(pdf, ["Viz Paper\n\nSome study text."])
                src = ingest.ingest_pdf(ws, pdf, title="Viz Paper", slug="viz-paper", actor="human")
                spec = {"kind": "graph", "title": "Base", "nodes": [{"id": "n1", "label": "A"}], "edges": []}
                synthesis.save_viz(ws, "res-viz", title="Base", spec=spec, actor="human")
                with self.assertRaises(ValueError):
                    synthesis.patch_viz(
                        ws,
                        "res-viz",
                        patch={"title": "Updated"},
                        scope={"manuscript_ids": [src["id"]]},
                        actor="human",
                    )

                dos = ingest.create_manuscript_dossier(ws, "Grading MS", slug="grading-ms", actor="human")
                synthesis.save_viz(
                    ws,
                    "grad-viz",
                    title="Grad",
                    spec=spec,
                    viz_scope="grading",
                    source_id=dos["source"]["id"],
                    actor="human",
                )
                with self.assertRaises(ValueError):
                    synthesis.patch_viz(
                        ws,
                        "grad-viz",
                        patch={"title": "Grad 2"},
                        scope={"manuscript_ids": [src["id"]]},
                        actor="human",
                    )
            finally:
                ws.close()


if __name__ == "__main__":
    unittest.main()

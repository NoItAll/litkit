"""Tests for schema v16 migration, custom claim types, review LLM defaults, blind semantic compare, and dendrogram clusters."""
from __future__ import annotations

import asyncio
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from fastapi import FastAPI
from pydantic import ValidationError

from litkit.api import SessionInfo, create_agent_app, create_human_app
from litkit.api.agent_runner import AgentRunner
from litkit.api.events import EventBus
from litkit.api.routes._shared import HumanAppContext
from litkit.api.routes.agent import JobStartBody
from litkit.api.routes.synthesis import build_router as build_synthesis_router
from litkit.db import SCHEMA_VERSION
from litkit.export import export_artifact
from litkit.services import (
    Workspace,
    comparisons,
    ingest,
    knowledge,
    notes_chats,
    proposals,
    reviews,
    search,
    sources,
    synthesis,
)
from litkit.services.workspace import escape_prompt_tags
from tests._pdf_helpers import make_pdf
from tests.asgi_client import TestClient


def _make_pdf(path: Path, text: str) -> Path:
    return make_pdf(path, text, margin_x=50, margin_y=50, fontsize=11, wrap_chars=75)


def _human_client(
    ws: Workspace, *, oc_ok: bool = True, oc_model: str = "openai/gpt-4o"
) -> tuple[TestClient, dict[str, str], AgentRunner]:
    tok = "test-user-fixes-token"
    app = create_human_app(ws, token=tok)
    oc = mock.MagicMock(url="http://127.0.0.1:4096", model=oc_model)
    oc.check.return_value = {"ok": oc_ok}
    app.state.runner.oc = oc
    client = TestClient(app, base_url="http://127.0.0.1:8765")
    client.get(f"/?token={tok}", follow_redirects=False)
    headers = {"X-Litdesk": "1", "Origin": "http://127.0.0.1:8765"}
    return client, headers, app.state.runner


def _mock_runner(ws: Workspace, *, oc_ok: bool = True, oc_model: str = "openai/gpt-4o") -> AgentRunner:
    oc = mock.MagicMock(url="http://127.0.0.1:4096", model=oc_model)
    oc.check.return_value = {"ok": oc_ok}
    return AgentRunner(ws, EventBus(), oc=oc)


class TestSchemaV16Migration(unittest.TestCase):
    def test_v15_to_v16_drops_paper_maps_and_review_gap_dismissals_and_adds_columns(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            db_path = ws.db_path
            ws.close()

            # Simulate a v15 database containing paper_maps, oq-rg-* dismissals, and lacking v16 columns
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("PRAGMA foreign_keys = OFF")
                conn.execute(
                    "CREATE TABLE paper_maps (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL)"
                )
                conn.execute("INSERT INTO paper_maps(id, slug, title) VALUES ('pm-1', 'old-map', 'Old Map')")
                conn.execute(
                    "INSERT INTO dismissals(kind, target_id, created_at) VALUES ('question', 'oq-rg-deadbeef', '2026-01-01T00:00:00Z')"
                )
                conn.execute(
                    "INSERT INTO dismissals(kind, target_id, created_at) VALUES ('question', 'oq-gap-keep1234', '2026-01-01T00:00:00Z')"
                )
                conn.execute("ALTER TABLE items DROP COLUMN claim_type")
                conn.execute("ALTER TABLE clusters DROP COLUMN item_type")
                conn.execute("DELETE FROM meta_schema")
                conn.execute("INSERT INTO meta_schema(version, applied_at) VALUES (15, '2026-01-01T00:00:00Z')")
                conn.commit()
            finally:
                conn.close()

            # Re-opening Workspace runs migrations up to current SCHEMA_VERSION (>= 16)
            ws2 = Workspace(tmp)
            try:
                self.assertGreaterEqual(SCHEMA_VERSION, 16)
                ver = ws2.db.conn.execute("SELECT MAX(version) FROM meta_schema").fetchone()[0]
                self.assertEqual(ver, SCHEMA_VERSION)
                pm_tbl = ws2.db.conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'paper_maps'"
                ).fetchone()
                self.assertIsNone(pm_tbl)

                dism = {
                    r["target_id"]
                    for r in ws2.db.conn.execute("SELECT target_id FROM dismissals WHERE kind = 'question'").fetchall()
                }
                self.assertNotIn("oq-rg-deadbeef", dism)
                self.assertIn("oq-gap-keep1234", dism)

                item_cols = {r["name"] for r in ws2.db.conn.execute("PRAGMA table_info(items)").fetchall()}
                cluster_cols = {r["name"] for r in ws2.db.conn.execute("PRAGMA table_info(clusters)").fetchall()}
                self.assertIn("claim_type", item_cols)
                self.assertIn("item_type", cluster_cols)
            finally:
                ws2.close()


class TestSettingsAndCustomClaimTypes(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Workspace(self._tmp.name)
        self.addCleanup(self.ws.close)

    def test_settings_extract_defaults_and_custom_claim_types_validation(self) -> None:
        self.assertEqual(
            self.ws.get_settings()["extract_defaults"],
            ["paper_rqs", "findings", "limitations", "critique"],
        )

        # Valid custom claim types normalize slug/whitespace
        updated = self.ws.update_settings({
            "custom_claim_types": [
                {"slug": " Design-Principle ", "label": " Design Principle ", "description": " Actionable guideline "},
                {"slug": "risk-factor", "label": "Risk Factor", "description": ""},
            ]
        })
        self.assertEqual(
            updated["custom_claim_types"],
            [
                {"slug": "design-principle", "label": "Design Principle", "description": "Actionable guideline"},
                {"slug": "risk-factor", "label": "Risk Factor", "description": ""},
            ],
        )

        # extract_defaults accepts unified keys (assumptions, future_work, future-work alias, questions, custom:<slug>)
        ed = self.ws.update_settings({
            "extract_defaults": ["findings", "questions", "assumptions", "future-work", "critique", "custom:design-principle"]
        })
        self.assertEqual(
            ed["extract_defaults"],
            ["findings", "questions", "assumptions", "future_work", "critique", "custom:design-principle"],
        )
        # Rejects malformed custom tokens and retired built-in 'models'
        for bad_tok in ("custom:bad slug!", "models"):
            with self.assertRaisesRegex(ValueError, "extract_defaults"):
                self.ws.update_settings({"extract_defaults": [bad_tok]})

        # Legacy settings.json containing 'models' strips it on load while preserving other saved entries
        self.ws.settings_path().write_text(
            json.dumps({"version": 3, "extract_defaults": ["findings", "models", "assumptions", "critique"]}),
            encoding="utf-8",
        )
        self.assertEqual(
            self.ws.get_settings()["extract_defaults"],
            ["findings", "assumptions", "critique"],
        )

        # Duplicate slug rejected
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.ws.update_settings({
                "custom_claim_types": [
                    {"slug": "design-principle", "label": "A", "description": ""},
                    {"slug": "design-principle", "label": "B", "description": ""},
                ]
            })

        # 'explanation' and 'process' are allowed as custom claim types (no longer reserved)
        ex_proc = self.ws.update_settings({
            "custom_claim_types": [
                {"slug": "explanation", "label": "Explanation", "description": "Causal explanation"},
                {"slug": "process", "label": "Process", "description": "Stepwise process"},
            ]
        })
        self.assertEqual([c["slug"] for c in ex_proc["custom_claim_types"]], ["explanation", "process"])

        # Reserved built-in slugs rejected (including assumptions, future-work, future_work, questions)
        from litkit.services.workspace import RESERVED_CLAIM_TYPE_SLUGS
        self.assertIn("future_work", RESERVED_CLAIM_TYPE_SLUGS)
        for reserved in ("finding", "critique", "model", "models", "question", "questions", "limitations", "assumptions", "future-work"):
            with self.assertRaisesRegex(ValueError, "collides"):
                self.ws.update_settings({
                    "custom_claim_types": [{"slug": reserved, "label": "Reserved", "description": ""}]
                })

        # HTTP PATCH /api/settings accepts valid and rejects invalid custom_claim_types
        client, hdr, _ = _human_client(self.ws)
        r_ok = client.patch(
            "/api/settings",
            json={"custom_claim_types": [{"slug": "design-principle", "label": "Design Principle", "description": "Guideline"}]},
            headers=hdr,
        )
        self.assertEqual(r_ok.status_code, 200, r_ok.text)
        r_bad = client.patch(
            "/api/settings",
            json={"custom_claim_types": [{"slug": "finding", "label": "Bad", "description": ""}]},
            headers=hdr,
        )
        self.assertEqual(r_bad.status_code, 400)

    def test_custom_claim_types_crud_proposals_search_map_export_mcp_and_manual_model(self) -> None:
        self.ws.update_settings({
            "custom_claim_types": [
                {"slug": "design-principle", "label": "Design Principle", "description": "Actionable design guideline"},
                {"slug": "metric-pitfall", "label": "Metric Pitfall", "description": "Measurement caveat"},
            ]
        })
        pdf = _make_pdf(
            Path(self._tmp.name) / "p1.pdf",
            "Explicit checklists cut onboarding defects by 42 percent. Step one validates inputs before dispatch.",
        )
        paper = ingest.ingest_pdf(self.ws, pdf, title="Checklist Onboarding", year=2025, actor="human")
        q1 = knowledge.add_quote(
            self.ws, paper["id"], "Explicit checklists cut onboarding defects by 42 percent.", page=1, actor="human"
        )
        q2 = knowledge.add_quote(
            self.ws, paper["id"], "Step one validates inputs before dispatch.", page=1, actor="human"
        )

        # Rejects unconfigured custom claim type and non-finding kind
        with self.assertRaisesRegex(ValueError, "unknown claim_type"):
            knowledge.create_item(
                self.ws,
                kind="finding",
                claim_type="unconfigured-type",
                statement="Bad type.",
                source_id=paper["id"],
                quote_ids=[q1["id"]],
                actor="human",
            )
        with self.assertRaisesRegex(ValueError, "only valid on finding"):
            knowledge.create_item(
                self.ws,
                kind="question",
                claim_type="design-principle",
                statement="Not allowed on question.",
                actor="human",
            )

        # Create, filter, update custom-typed finding
        it = knowledge.create_item(
            self.ws,
            kind="finding",
            claim_type="design-principle",
            statement="Embed explicit pre-flight checklists in onboarding flows.",
            source_id=paper["id"],
            quote_ids=[q1["id"]],
            actor="human",
        )
        self.assertEqual(it["claim_type"], "design-principle")
        filtered = knowledge.list_items(self.ws, claim_type="design-principle")
        self.assertEqual([x["id"] for x in filtered], [it["id"]])

        # Agent proposal updating claim_type -> accepted by human
        prop = proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="item",
            target_id=it["id"],
            after={"claim_type": "metric-pitfall"},
            reason="Reclassify as metric pitfall",
            actor="agent",
            model="m/1",
        )
        proposals.accept_proposal(self.ws, prop["id"], actor="human")
        self.assertEqual(knowledge.get_item(self.ws, it["id"])["claim_type"], "metric-pitfall")

        # Restore to design-principle via update_item
        updated_it = knowledge.update_item(self.ws, it["id"], {"claim_type": "design-principle"}, actor="human")
        self.assertEqual(updated_it["claim_type"], "design-principle")

        # Search indexes custom claim_type
        sres = search.search_workspace(self.ws, "design-principle")
        self.assertTrue(any(h.get("ref_id") == it["id"] for h in sres["hits"]))

        # Evidence map propagates claim_type
        emap = synthesis.evidence_map(self.ws, it["id"])
        it_node = next(n for n in emap["nodes"] if n["id"] == it["id"])
        self.assertEqual(it_node["claim_type"], "design-principle")

        # Export renders custom claim_type with human label in item and source exports
        exp_md = next(iter(export_artifact(self.ws, "item", it["id"]).files.values())).decode("utf-8")
        self.assertIn("finding (Design Principle)", exp_md)
        self.assertIn("| Claim Type | Design Principle |", exp_md)
        src_md = next(iter(export_artifact(self.ws, "paper", paper["id"]).files.values())).decode("utf-8")
        self.assertIn("**finding (Design Principle)**", src_md)

        # Custom claim type integrates into Comparisons (candidate, capability, cell, get_comparison, export_comparison)
        rq_cmp = knowledge.create_item(self.ws, kind="question", statement="Which principles cut onboarding defects?", actor="human")
        cmp_data = comparisons.add_candidate(self.ws, rq_cmp["id"], it["id"])
        cmp_data = comparisons.add_capability(self.ws, rq_cmp["id"], "custom:design-principle", "Cuts defects", "Reduces defect rate")
        ct_table = next(t for t in cmp_data["tables"] if t["type"] == "custom:design-principle")
        row_id = ct_table["candidates"][0]["id"]
        col_id = ct_table["capabilities"][0]["id"]
        cmp_data = comparisons.set_cell(self.ws, row_id, col_id, "yes", note="42% drop", evidence=[{"id": it["id"]}])
        ct_table = next(t for t in cmp_data["tables"] if t["type"] == "custom:design-principle")
        cell_ev = ct_table["candidates"][0]["cells"][col_id]["evidence"][0]
        self.assertEqual(cell_ev["claim_type"], "design-principle")
        self.assertEqual(cmp_data["untyped"], [])
        cmp_md = export_artifact(self.ws, "comparison", rq_cmp["id"]).files[f"comparison-{rq_cmp['id']}.md"].decode("utf-8")
        self.assertIn("## Design Principle", cmp_md)
        self.assertIn("Cuts defects", cmp_md)

        # Human manual model with model_type='process', source_id, and quote_ids
        proc = knowledge.create_item(
            self.ws,
            kind="model",
            model_type="process",
            statement="Validate inputs prior to dispatch.",
            source_id=paper["id"],
            quote_ids=[q2["id"]],
            actor="human",
        )
        self.assertEqual((proc["kind"], proc["model_type"], proc["source_id"]), ("model", "process", paper["id"]))
        self.assertEqual(proc["quote_ids"], [q2["id"]])

        # MCP tools: workspace_list(kind='claim_types'), k_add, k_read(claim_type=...), k_set
        sessions = {
            "ses-ext": SessionInfo(session_id="ses-ext", agent="extractor", model="openai/gpt-4o-mini"),
        }
        agent_app = create_agent_app(self.ws, session_lookup=lambda sid: sessions.get(sid))
        ac = TestClient(agent_app, base_url="http://127.0.0.1:8766")
        ahdr = {"X-OpenCode-Session": "ses-ext"}

        r_ct = ac.post("/agent-mcp/call", json={"name": "workspace_list", "arguments": {"kind": "claim_types"}}, headers=ahdr)
        self.assertEqual(r_ct.status_code, 200, r_ct.text)
        self.assertEqual([c["slug"] for c in r_ct.json()["result"]], ["design-principle", "metric-pitfall"])

        r_add = ac.post(
            "/agent-mcp/call",
            json={
                "name": "k_add",
                "arguments": {
                    "kind": "finding",
                    "claim_type": "design-principle",
                    "statement": "Gate dispatch with an explicit validation step.",
                    "source_id": paper["id"],
                    "quote_ids": [q2["id"]],
                },
            },
            headers=ahdr,
        )
        self.assertEqual(r_add.status_code, 200, r_add.text)
        ai_item = r_add.json()["result"]
        self.assertEqual(ai_item["claim_type"], "design-principle")
        self.assertEqual(ai_item["owner"], "agent")

        r_read = ac.post(
            "/agent-mcp/call",
            json={"name": "k_read", "arguments": {"claim_type": "design-principle"}},
            headers=ahdr,
        )
        self.assertEqual(r_read.status_code, 200, r_read.text)
        read_ids = {row["id"] for row in r_read.json()["result"]}
        self.assertEqual(read_ids, {it["id"], ai_item["id"]})

        r_set = ac.post(
            "/agent-mcp/call",
            json={"name": "k_set", "arguments": {"item_id": ai_item["id"], "fields": {"claim_type": "metric-pitfall"}}},
            headers=ahdr,
        )
        self.assertEqual(r_set.status_code, 200, r_set.text)
        self.assertEqual(r_set.json()["result"]["claim_type"], "metric-pitfall")

    def test_export_synth_project_formats_custom_claim_type_labels(self) -> None:
        self.ws.update_settings({
            "custom_claim_types": [
                {"slug": "design-principle", "label": "Design Principle", "description": "Actionable guideline"},
            ]
        })
        pdf = _make_pdf(
            Path(self._tmp.name) / "proj.pdf",
            "Pre-flight checklists reduce onboarding defects. Validation runs prior to dispatch.",
        )
        paper = ingest.ingest_pdf(self.ws, pdf, title="Project Paper", year=2025, actor="human")
        q1 = knowledge.add_quote(self.ws, paper["id"], "Pre-flight checklists reduce onboarding defects.", page=1, actor="human")
        q2 = knowledge.add_quote(self.ws, paper["id"], "Validation runs prior to dispatch.", page=1, actor="human")
        proj = notes_chats.create_synth_project(self.ws, title="Onboarding Synthesis")
        ct_item = knowledge.create_item(
            self.ws,
            kind="finding",
            claim_type="design-principle",
            statement="Always run pre-flight checklists before onboarding.",
            source_id=paper["id"],
            quote_ids=[q1["id"]],
            project_id=proj["id"],
            actor="human",
        )
        plain_item = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Validation runs prior to dispatch.",
            source_id=paper["id"],
            quote_ids=[q2["id"]],
            project_id=proj["id"],
            actor="human",
        )
        proj_md = next(iter(export_artifact(self.ws, "project", proj["id"]).files.values())).decode("utf-8")
        self.assertIn(f"[`{ct_item['id']}`](../knowledge/{ct_item['id']}.md) (finding (Design Principle), Human):", proj_md)
        self.assertIn(f"[`{plain_item['id']}`](../knowledge/{plain_item['id']}.md) (finding, Human):", proj_md)


class TestReviewLLMDefaultsAndCompareBlind(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Workspace(self._tmp.name)
        self.addCleanup(self.ws.close)

    def test_resolve_job_models_for_propose_cells_and_verify_blind(self) -> None:
        runner = _mock_runner(self.ws)
        self.ws.update_settings({
            "default_model": "anthropic/claude-sonnet-4",
            "small_model": "openai/gpt-4o-mini",
            "verifier_model": "anthropic/claude-opus-4",
            "second_reader_model": "",
        })

        # propose cells defaults to small_model; explicit model overrides
        sess_m, overrides, rec = runner._resolve_job_models("propose", "cells --review rev-1", None)
        self.assertEqual(sess_m, "openai/gpt-4o-mini")
        self.assertEqual(rec, "openai/gpt-4o-mini")
        self.assertEqual(overrides, {})

        sess_m2, _, rec2 = runner._resolve_job_models("propose", "cells --review rev-1", "google/gemini-2.5-pro")
        self.assertEqual((sess_m2, rec2), ("google/gemini-2.5-pro", "google/gemini-2.5-pro"))

        # verify --blind defaults to small_model when second_reader_model is unset
        bsess, bov, brec = runner._resolve_job_models("verify", "--blind rev-1", None)
        self.assertEqual((bsess, brec), ("openai/gpt-4o-mini", "openai/gpt-4o-mini"))
        self.assertEqual(bov["second-reader"], "openai/gpt-4o-mini")
        self.assertEqual(bov["blind-auditor"], "openai/gpt-4o-mini")

        # verify --blind respects second_reader_model when configured
        self.ws.update_settings({"second_reader_model": "google/gemini-2.5-flash"})
        bsess2, bov2, brec2 = runner._resolve_job_models("verify", "--blind rev-1", None)
        self.assertEqual((bsess2, brec2), ("google/gemini-2.5-flash", "google/gemini-2.5-flash"))
        self.assertEqual(bov2["second-reader"], "google/gemini-2.5-flash")
        self.assertEqual(bov2["blind-auditor"], "google/gemini-2.5-flash")

        # Explicit model overrides session model AND all 4 verify subagents
        bsess3, bov3, brec3 = runner._resolve_job_models("verify", "--blind rev-1", "openai/o3-mini")
        self.assertEqual((bsess3, brec3), ("openai/o3-mini", "openai/o3-mini"))
        for sub in ("verifier", "point-checker", "second-reader", "blind-auditor"):
            self.assertEqual(bov3[sub], "openai/o3-mini")

    def test_compare_blind_with_llm_semantic_diff_offline_fallback_and_route(self) -> None:
        pdf = _make_pdf(
            Path(self._tmp.name) / "trial.pdf",
            "Treatment lowered error rate by 30 percent across 120 nurses. Follow-up lasted 6 weeks.",
        )
        paper = ingest.ingest_pdf(self.ws, pdf, title="Nurse Trial", year=2024, actor="human")
        q1 = knowledge.add_quote(
            self.ws, paper["id"], "Treatment lowered error rate by 30 percent across 120 nurses.", page=1, actor="human"
        )
        q2 = knowledge.add_quote(self.ws, paper["id"], "Follow-up lasted 6 weeks.", page=1, actor="human")

        rev = reviews.create_review(
            self.ws,
            "clinical-rev",
            title="Clinical Review",
            columns=[{"key": "effect", "label": "Effect"}, {"key": "sample", "label": "Sample"}],
        )
        reviews.set_inclusion(self.ws, rev["id"], paper["id"], "include", actor="human")

        # Cell 1: stance mismatch -> deterministic diff
        fn_eff = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="30% reduction in error rate.",
            source_id=paper["id"],
            quote_ids=[q1["id"]],
            stance="supports",
            review_id=rev["id"],
            review_col="effect",
            actor="agent",
            model="m/1",
        )
        # Cell 2: same stance, different factual number -> LLM semantic diff
        fn_smp = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Sample size was 60 nurses over 3 weeks.",
            source_id=paper["id"],
            quote_ids=[q2["id"]],
            stance="supports",
            review_id=rev["id"],
            review_col="sample",
            actor="agent",
            model="m/1",
        )
        reviews.blind_write(
            self.ws,
            rev["id"],
            paper["id"],
            stance="contests",
            cells={
                "effect": {"value": "No clear benefit", "stance": "contests", "quote": "Treatment lowered error rate by 30 percent across 120 nurses."},
                "sample": {"value": "120 nurses over 6 weeks", "stance": "supports", "quote": "Follow-up lasted 6 weeks."},
            },
        )

        # 1. Offline fallback: deterministic stance diff still returned, llm_used=False
        runner_off = _mock_runner(self.ws, oc_ok=False)
        res_off = runner_off.compare_blind_with_llm(rev["slug"])
        self.assertFalse(res_off["llm_used"])
        self.assertIsNone(res_off["model"])
        self.assertEqual((res_off["compared_sources"], res_off["total_included"]), (1, 1))
        self.assertEqual([d["item_id"] for d in res_off["diffs"]], [fn_eff["id"]])

        # 2. Online LLM semantic comparison raises blind_reader objection on fn_smp
        runner_on = _mock_runner(self.ws, oc_ok=True, oc_model="openai/gpt-4o-mini")
        with mock.patch.object(
            runner_on,
            "_run_oneshot_json",
            return_value={"disagreements": [{"pair_id": "p1", "reason": "First reader reported 60 nurses / 3 weeks vs 120 nurses / 6 weeks."}]},
        ) as m_one:
            res_on = runner_on.compare_blind_with_llm(rev["slug"], model="openai/gpt-4o-mini")
        self.assertTrue(res_on["llm_used"])
        self.assertEqual(res_on["model"], "openai/gpt-4o-mini")
        self.assertEqual({d["item_id"] for d in res_on["diffs"]}, {fn_eff["id"], fn_smp["id"]})
        self.assertEqual(m_one.call_count, 1)
        smp_objs = knowledge.get_item(self.ws, fn_smp["id"])["objections"]
        self.assertTrue(any(o["who"] == "blind_reader" and "120 nurses" in o["why"] for o in smp_objs))

        # 3. HTTP POST /api/reviews/{ref}/compare-blind forwards {model}
        client, hdr, route_runner = _human_client(self.ws, oc_ok=True, oc_model="openai/gpt-4o-mini")
        with mock.patch.object(route_runner, "_run_oneshot_json", return_value={"disagreements": []}) as m_route:
            r = client.post(
                f"/api/reviews/{rev['slug']}/compare-blind",
                json={"model": "anthropic/claude-haiku-4"},
                headers=hdr,
            )
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertTrue(body["llm_used"])
        self.assertEqual(body["model"], "anthropic/claude-haiku-4")
        self.assertEqual(m_route.call_args.kwargs["model"], "anthropic/claude-haiku-4")


class TestOpenQuestionsAndDendrogramClusters(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Workspace(self._tmp.name)
        self.addCleanup(self.ws.close)

    def test_open_questions_never_emits_review_gap_and_includes_future_work_source_id(self) -> None:
        pdf = _make_pdf(
            Path(self._tmp.name) / "fw.pdf",
            "Future work should evaluate long-term retention across multi-site cohorts.",
        )
        paper = ingest.ingest_pdf(self.ws, pdf, title="Retention Pilot", year=2025, actor="human")
        fw_q = knowledge.add_quote(
            self.ws,
            paper["id"],
            "Future work should evaluate long-term retention across multi-site cohorts.",
            page=1,
            label="future-work",
            actor="human",
        )
        rev = reviews.create_review(self.ws, "empty-rev", title="Empty Rev", columns=[{"key": "effect", "label": "Effect"}])
        reviews.set_inclusion(self.ws, rev["id"], paper["id"], "include", actor="human")

        oqs = synthesis.open_questions(self.ws)
        self.assertFalse(any(oq["type"] == "review_gap" for oq in oqs))
        fw_entries = [oq for oq in oqs if oq["type"] == "future_work"]
        self.assertEqual(len(fw_entries), 1)
        self.assertEqual(fw_entries[0]["quote_id"], fw_q["id"])
        self.assertEqual(fw_entries[0]["source_id"], paper["id"])

    def test_open_questions_includes_source_id_and_quote_id_on_grounded_rqs_and_omits_when_absent(self) -> None:
        pdf = _make_pdf(
            Path(self._tmp.name) / "rq-src.pdf",
            "How do retention gains persist beyond one year? Does cohort size alter dropout?",
        )
        paper = ingest.ingest_pdf(self.ws, pdf, title="Longitudinal Study", year=2025, actor="human")
        q1 = knowledge.add_quote(
            self.ws, paper["id"], "How do retention gains persist beyond one year?", page=1, actor="human"
        )
        q2 = knowledge.add_quote(
            self.ws, paper["id"], "Does cohort size alter dropout?", page=1, actor="agent", model="m/1"
        )

        rq_human_grounded = knowledge.create_item(
            self.ws,
            kind="question",
            statement="How do retention gains persist beyond one year?",
            source_id=paper["id"],
            quote_ids=[q1["id"]],
            actor="human",
        )
        rq_agent_grounded = knowledge.create_item(
            self.ws,
            kind="question",
            statement="Does cohort size alter dropout?",
            source_id=paper["id"],
            quote_ids=[q2["id"]],
            actor="agent",
            model="m/1",
        )
        rq_human_standalone = knowledge.create_item(
            self.ws,
            kind="question",
            statement="Which synthesis frameworks fit this domain?",
            actor="human",
        )

        oqs = {oq["id"]: oq for oq in synthesis.open_questions(self.ws) if oq["type"] in ("yours", "proposed")}

        self.assertEqual(oqs[rq_human_grounded["id"]]["type"], "yours")
        self.assertEqual(oqs[rq_human_grounded["id"]]["source_id"], paper["id"])
        self.assertEqual(oqs[rq_human_grounded["id"]]["quote_id"], q1["id"])

        self.assertEqual(oqs[rq_agent_grounded["id"]]["type"], "proposed")
        self.assertEqual(oqs[rq_agent_grounded["id"]]["source_id"], paper["id"])
        self.assertEqual(oqs[rq_agent_grounded["id"]]["quote_id"], q2["id"])

        self.assertEqual(oqs[rq_human_standalone["id"]]["type"], "yours")
        self.assertNotIn("source_id", oqs[rq_human_standalone["id"]])
        self.assertNotIn("quote_id", oqs[rq_human_standalone["id"]])

    def test_dendrogram_clusters_end_to_end_routes_ops_llm_and_export(self) -> None:
        self.ws.update_settings({
            "custom_claim_types": [
                {"slug": "design-rule", "label": "Design Rule", "description": "Actionable design heuristic"}
            ]
        })
        p1 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(
                Path(self._tmp.name) / "p1.pdf",
                "Spaced practice improved recall by 25 percent. Always interleave quizzes. Future work should test older adults.",
            ),
            title="Spaced Recall",
            year=2024,
            actor="human",
        )
        p2 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(
                Path(self._tmp.name) / "p2.pdf",
                "Active retrieval improved clinical diagnosis by 18 percent. Visual cues cut handoff errors by 22 percent.",
            ),
            title="Clinical Retrieval",
            year=2025,
            actor="human",
        )
        col = sources.upsert_collection(self.ws, "Memory", actor="human")
        sources.add_to_collection(self.ws, p1["id"], col["name"], actor="human")
        rev = reviews.create_review(self.ws, "clin-rev", title="Clinical Review")
        reviews.set_inclusion(self.ws, rev["id"], p2["id"], "include", actor="human")

        q1a = knowledge.add_quote(self.ws, p1["id"], "Spaced practice improved recall by 25 percent.", page=1, actor="human")
        q1b = knowledge.add_quote(self.ws, p1["id"], "Always interleave quizzes.", page=1, actor="human")
        q1fw = knowledge.add_quote(
            self.ws, p1["id"], "Future work should test older adults.", page=1, label="future-work", actor="human"
        )
        q2a = knowledge.add_quote(self.ws, p2["id"], "Active retrieval improved clinical diagnosis by 18 percent.", page=1, actor="human")
        q2b = knowledge.add_quote(self.ws, p2["id"], "Visual cues cut handoff errors by 22 percent.", page=1, actor="human")

        f1 = knowledge.create_item(
            self.ws, kind="finding", statement="Spaced practice raises recall by 25%.", source_id=p1["id"], quote_ids=[q1a["id"]], actor="human"
        )
        f2 = knowledge.create_item(
            self.ws, kind="finding", statement="Active retrieval improves clinical diagnosis by 18%.", source_id=p2["id"], quote_ids=[q2a["id"]], actor="human"
        )
        f3 = knowledge.create_item(
            self.ws, kind="finding", statement="Visual cues cut handoff errors by 22%.", source_id=p2["id"], quote_ids=[q2b["id"]], actor="human"
        )
        c1 = knowledge.create_item(
            self.ws,
            kind="finding",
            claim_type="design-rule",
            statement="Interleave retrieval quizzes during study.",
            source_id=p1["id"],
            quote_ids=[q1b["id"]],
            actor="human",
        )
        rq1 = knowledge.create_item(
            self.ws, kind="question", statement="How does retrieval practice transfer to clinical tasks?", actor="human"
        )
        knowledge.link_items(self.ws, f2["id"], "answers", rq1["id"], actor="human")

        client, hdr, runner = _human_client(self.ws, oc_ok=True, oc_model="openai/gpt-4o-mini")

        # 1. preview-seeds across papers, collections, and reviews for finding, custom:<slug>, question, future_work_questions
        r_all_f = client.post("/api/synthesis/clusters/preview-seeds", json={"item_type": "finding"}, headers=hdr)
        self.assertEqual(r_all_f.status_code, 200, r_all_f.text)
        self.assertEqual({x["id"] for x in r_all_f.json()["items"]}, {f1["id"], f2["id"], f3["id"]})

        r_col_f = client.post(
            "/api/synthesis/clusters/preview-seeds",
            json={"item_type": "finding", "scope": {"collections": ["Memory"]}},
            headers=hdr,
        )
        self.assertEqual({x["id"] for x in r_col_f.json()["items"]}, {f1["id"]})

        r_rev_f = client.post(
            "/api/synthesis/clusters/preview-seeds",
            json={"item_type": "finding", "scope": {"reviews": [rev["slug"]]}},
            headers=hdr,
        )
        self.assertEqual({x["id"] for x in r_rev_f.json()["items"]}, {f2["id"], f3["id"]})

        r_src_c = client.post(
            "/api/synthesis/clusters/preview-seeds",
            json={"item_type": "custom:design-rule", "scope": {"sources": [p1["id"]]}},
            headers=hdr,
        )
        self.assertEqual({x["id"] for x in r_src_c.json()["items"]}, {c1["id"]})

        r_q = client.post("/api/synthesis/clusters/preview-seeds", json={"item_type": "question"}, headers=hdr)
        self.assertEqual({x["id"] for x in r_q.json()["items"]}, {rq1["id"]})

        r_fwq = client.post(
            "/api/synthesis/clusters/preview-seeds",
            json={"item_type": "future_work_questions", "scope": {"sources": [p1["id"]]}},
            headers=hdr,
        )
        self.assertEqual({x["id"] for x in r_fwq.json()["items"]}, {q1fw["id"]})

        # 2. Create clusters in auto mode and blank mode
        r_auto = client.post(
            "/api/synthesis/clusters",
            json={"slug": "auto-findings", "title": "Auto Findings", "item_type": "finding", "mode": "auto"},
            headers=hdr,
        )
        self.assertEqual(r_auto.status_code, 200, r_auto.text)
        auto_cl = client.get("/api/clusters/auto-findings", headers=hdr).json()
        self.assertGreaterEqual(len(auto_cl["tree"]["nodes"]), 1)
        self.assertEqual(auto_cl["ungrouped_ids"], [])

        r_blank = client.post(
            "/api/synthesis/clusters",
            json={"slug": "blank-findings", "title": "Manual Dendrogram", "item_type": "finding", "mode": "blank"},
            headers=hdr,
        )
        self.assertEqual(r_blank.status_code, 200, r_blank.text)
        cl = client.get("/api/clusters/blank-findings", headers=hdr).json()
        self.assertEqual(cl["method"], "manual")
        self.assertEqual(cl["tree"]["nodes"], [])
        self.assertEqual(set(cl["ungrouped_ids"]), {f1["id"], f2["id"], f3["id"]})

        # 3. Exercise every dendrogram edit_cluster op
        def _edit(op: str, payload: dict[str, Any]) -> dict[str, Any]:
            resp = client.post("/api/clusters/blank-findings/edit", json={"op": op, "payload": payload}, headers=hdr)
            self.assertEqual(resp.status_code, 200, f"{op} failed: {resp.text}")
            return resp.json()

        # create_node (two Level 1 nodes)
        cl = _edit("create_node", {"label": "Recall Gains", "description": "Memory effects", "item_ids": [f1["id"]]})
        n1_id = cl["tree"]["nodes"][0]["id"]
        cl = _edit("create_node", {"label": "Clinical Gains", "item_ids": [f2["id"]]})
        n2_id = next(n["id"] for n in cl["tree"]["nodes"] if n["id"] != n1_id)

        # rename_node
        cl = _edit("rename_node", {"node_id": n1_id, "label": "Spaced Recall Gains", "description": "Updated desc"})
        self.assertEqual(next(n["label"] for n in cl["tree"]["nodes"] if n["id"] == n1_id), "Spaced Recall Gains")

        # merge_nodes -> Level 2 parent
        cl = _edit("merge_nodes", {"node_ids": [n1_id, n2_id], "label": "Retrieval Benefits", "description": "Higher-order theme"})
        top_node = next(n for n in cl["tree"]["nodes"] if n["label"] == "Retrieval Benefits")
        self.assertEqual(top_node["level"], 2)
        self.assertEqual(next(n["parent_id"] for n in cl["tree"]["nodes"] if n["id"] == n1_id), top_node["id"])

        # reparent_node cycle rejection -> ValueError (service) and HTTP 400 (route)
        with self.assertRaisesRegex(ValueError, "subtree"):
            synthesis.edit_cluster(self.ws, "blank-findings", "reparent_node", {"node_id": top_node["id"], "parent_id": n1_id})
        r_cyc = client.post(
            "/api/clusters/blank-findings/edit",
            json={"op": "reparent_node", "payload": {"node_id": top_node["id"], "parent_id": n1_id}},
            headers=hdr,
        )
        self.assertEqual(r_cyc.status_code, 400)

        # Valid reparent_node (detach n2 to root, then re-attach)
        cl = _edit("reparent_node", {"node_id": n2_id, "parent_id": None})
        self.assertIsNone(next(n["parent_id"] for n in cl["tree"]["nodes"] if n["id"] == n2_id))
        cl = _edit("reparent_node", {"node_id": n2_id, "parent_id": top_node["id"]})
        self.assertEqual(next(n["parent_id"] for n in cl["tree"]["nodes"] if n["id"] == n2_id), top_node["id"])

        # move_item (into n2, then back to ungrouped)
        cl = _edit("move_item", {"item_id": f3["id"], "to_node_id": n2_id})
        self.assertIn(f3["id"], next(n["item_ids"] for n in cl["tree"]["nodes"] if n["id"] == n2_id))
        cl = _edit("move_item", {"item_id": f3["id"], "to_node_id": None})
        self.assertIn(f3["id"], cl["ungrouped_ids"])

        # drop_item & restore_item
        cl = _edit("drop_item", {"item_id": f3["id"]})
        self.assertIn(f3["id"], cl["tree"]["dropped_ids"])
        self.assertNotIn(f3["id"], cl["ungrouped_ids"])
        cl = _edit("restore_item", {"item_id": f3["id"]})
        self.assertNotIn(f3["id"], cl["tree"]["dropped_ids"])
        self.assertIn(f3["id"], cl["ungrouped_ids"])

        # sync_seeds pulls in newly created finding
        f4 = knowledge.create_item(
            self.ws, kind="finding", statement="Structured retrieval reinforces diagnostic accuracy.", source_id=p2["id"], quote_ids=[q2a["id"]], actor="human"
        )
        cl = _edit("sync_seeds", {})
        self.assertIn(f4["id"], cl["tree"]["seed_ids"])
        self.assertIn(f4["id"], cl["ungrouped_ids"])

        # apply_suggestions (as agent -> then approve_node promotes to human)
        cl = _edit(
            "apply_suggestions",
            {
                "accept_as_human": False,
                "origin_model": "openai/gpt-4o-mini",
                "groups": [{"label": "Error Reduction", "description": "Visual & structured cues", "item_ids": [f3["id"], f4["id"]]}],
            },
        )
        ai_node = next(n for n in cl["tree"]["nodes"] if n["label"] == "Error Reduction")
        self.assertEqual((ai_node["owner"], ai_node["origin_actor"]), ("agent", "agent"))
        cl = _edit("approve_node", {"node_id": ai_node["id"]})
        self.assertEqual(next(n["owner"] for n in cl["tree"]["nodes"] if n["id"] == ai_node["id"]), "human")

        # 4. Hierarchical Markdown export via export_cluster
        md = next(iter(export_artifact(self.ws, "cluster", "blank-findings").files.values())).decode("utf-8")
        self.assertIn("# Manual Dendrogram (finding dendrogram)", md)
        self.assertIn("## Retrieval Benefits (L2 · Human)", md)
        self.assertIn("### Spaced Recall Gains (L1 · Human)", md)
        self.assertIn(f"- `{f1['id']}`:", md)

        # dissolve_node removes ai_node and returns its items to ungrouped
        cl = _edit("dissolve_node", {"node_id": ai_node["id"]})
        self.assertFalse(any(n["id"] == ai_node["id"] for n in cl["tree"]["nodes"]))
        self.assertEqual(set(cl["ungrouped_ids"]), {f3["id"], f4["id"]})

        # 5. Mocked LLM suggest-group (custom prompt + previous_groups) & suggest-merge + offline fallback
        captured_prompts: list[str] = []

        def _fake_group(title: str, prompt: str, **kw: Any) -> dict[str, Any]:
            captured_prompts.append(prompt)
            return {
                "suggestions": [
                    {
                        "label": "Workflow Safeguards",
                        "description": "Cues and structured retrieval",
                        "rationale": "Both address clinical error prevention",
                        "item_ids": [f3["id"], f4["id"]],
                    }
                ]
            }

        with mock.patch.object(runner, "_run_oneshot_json", side_effect=_fake_group):
            r_sg = client.post(
                "/api/clusters/blank-findings/suggest-group",
                json={
                    "prompt": "Group by clinical workflow mechanism",
                    "previous_groups": [{"label": "Old Group", "item_ids": [f3["id"], f4["id"]]}],
                    "model": "openai/gpt-4o-mini",
                },
                headers=hdr,
            )
        self.assertEqual(r_sg.status_code, 200, r_sg.text)
        sg_body = r_sg.json()
        self.assertTrue(sg_body["llm_used"])
        self.assertEqual(sg_body["suggestions"][0]["label"], "Workflow Safeguards")
        self.assertEqual(sg_body["suggestions"][0]["item_ids"], [f3["id"], f4["id"]])
        self.assertIn("Group by clinical workflow mechanism", captured_prompts[-1])
        self.assertIn("Old Group", captured_prompts[-1])

        # suggest-merge over explicit node_ids [n1_id, n2_id]
        with mock.patch.object(
            runner,
            "_run_oneshot_json",
            return_value={
                "suggestions": [
                    {
                        "label": "Unified Retrieval Theme",
                        "description": "Combines recall and diagnosis",
                        "rationale": "Shared retrieval mechanism",
                        "child_node_ids": [n1_id, n2_id],
                        "item_ids": [],
                    }
                ]
            },
        ):
            r_sm = client.post(
                "/api/clusters/blank-findings/suggest-merge",
                json={"node_ids": [n1_id, n2_id], "prompt": "Focus on cognitive mechanisms"},
                headers=hdr,
            )
        self.assertEqual(r_sm.status_code, 200, r_sm.text)
        sm_body = r_sm.json()
        self.assertTrue(sm_body["llm_used"])
        self.assertEqual(sm_body["suggestions"][0]["child_node_ids"], [n1_id, n2_id])

        # Offline fallback for suggest-group and suggest-merge when OpenCode is unavailable
        runner.oc.check.return_value = {"ok": False}
        r_sg_off = client.post("/api/clusters/blank-findings/suggest-group", json={}, headers=hdr)
        self.assertEqual(r_sg_off.status_code, 200, r_sg_off.text)
        self.assertFalse(r_sg_off.json()["llm_used"])
        self.assertIsNone(r_sg_off.json()["model"])

        r_sm_off = client.post(
            "/api/clusters/blank-findings/suggest-merge",
            json={"node_ids": [n1_id, n2_id]},
            headers=hdr,
        )
        self.assertEqual(r_sm_off.status_code, 200, r_sm_off.text)
        self.assertFalse(r_sm_off.json()["llm_used"])
        self.assertIsNone(r_sm_off.json()["model"])


class TestClaimTypesAndClustersEdgeCases(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Workspace(self._tmp.name)
        self.addCleanup(self.ws.close)

    def test_prompt_tag_escaping_for_new_tags(self) -> None:
        for tag in ("cell-pairs", "frontier", "items", "existing-groups", "previous-groups", "user-guidance"):
            raw = f"before <{tag}>evil</{tag.upper()}> after"
            esc = escape_prompt_tags(raw)
            self.assertNotIn(f"<{tag}>", esc)
            self.assertNotIn(f"</{tag.upper()}>", esc)
            self.assertIn(f"&lt;{tag}&gt;", esc)
            self.assertIn(f"&lt;/{tag.upper()}&gt;", esc)

    def test_v2_to_v3_critique_migration_and_explicit_v3_choice_preserved(self) -> None:
        v2_default = ["paper_rqs", "findings", "limitations"]
        # v2 workspace with old v2 default upgrades to include critique
        self.ws.settings_path().write_text(
            json.dumps({"version": 2, "extract_defaults": v2_default}),
            encoding="utf-8",
        )
        self.assertEqual(
            self.ws.get_settings()["extract_defaults"],
            ["paper_rqs", "findings", "limitations", "critique"],
        )

        # v2 workspace with explicit user customization stays untouched
        self.ws.settings_path().write_text(
            json.dumps({"version": 2, "extract_defaults": ["findings"]}),
            encoding="utf-8",
        )
        self.assertEqual(self.ws.get_settings()["extract_defaults"], ["findings"])

        # Explicit save after v3 writes version 3 and preserves opting out of critique
        saved = self.ws.update_settings({"extract_defaults": v2_default})
        self.assertEqual(saved["extract_defaults"], v2_default)
        on_disk = json.loads(self.ws.settings_path().read_text(encoding="utf-8"))
        self.assertEqual(on_disk["version"], 3)
        self.assertEqual(self.ws.get_settings()["extract_defaults"], v2_default)
        self.ws.update_settings({"verify_after_read": False})
        self.assertEqual(self.ws.get_settings()["extract_defaults"], v2_default)

    def test_deleting_custom_claim_type_prunes_extract_defaults_and_caps_raised(self) -> None:
        self.ws.update_settings({
            "custom_claim_types": [
                {"slug": "design-rule", "label": "Design Rule", "description": ""},
                {"slug": "risk-note", "label": "Risk Note", "description": ""},
            ],
            "extract_defaults": ["findings", "custom:design-rule", "custom:risk-note"],
        })
        # Removing design-rule prunes custom:design-rule while keeping custom:risk-note
        after = self.ws.update_settings({
            "custom_claim_types": [{"slug": "risk-note", "label": "Risk Note", "description": ""}]
        })
        self.assertEqual(after["extract_defaults"], ["findings", "custom:risk-note"])

        # Pruning all entries falls back to DEFAULT_SETTINGS['extract_defaults']
        self.ws.update_settings({"extract_defaults": ["custom:risk-note"]})
        after_empty = self.ws.update_settings({"custom_claim_types": []})
        self.assertEqual(
            after_empty["extract_defaults"],
            ["paper_rqs", "findings", "limitations", "critique"],
        )

        # extract_defaults allows > 16 entries (up to 40)
        many_customs = [{"slug": f"ct-{i}", "label": f"CT {i}", "description": ""} for i in range(20)]
        self.ws.update_settings({"custom_claim_types": many_customs})
        many_defaults = ["findings", "limitations"] + [f"custom:ct-{i}" for i in range(20)]
        self.assertEqual(len(self.ws.update_settings({"extract_defaults": many_defaults})["extract_defaults"]), 22)

        # JobStartBody.text allows up to 2000 chars and rejects 2001
        ok_body = JobStartBody(cmd="read", text="a" * 1200)
        self.assertEqual(len(ok_body.text), 1200)
        with self.assertRaises(ValidationError):
            JobStartBody(cmd="read", text="a" * 2001)

    def test_read_command_args_only_with_full_respects_only_custom_types(self) -> None:
        self.ws.update_settings({
            "custom_claim_types": [
                {"slug": "design-rule", "label": "Design Rule", "description": "Actionable rule"},
                {"slug": "risk-note", "label": "Risk Note", "description": "Caveat"},
            ]
        })
        runner = _mock_runner(self.ws)

        # --only without custom types + --full must NOT inject custom claim types
        res_none = runner._read_command_args("src-1 --only findings,limitations --full")
        self.assertNotIn("<custom-claim-types>", res_none)

        # --only with one custom type + --full injects ONLY that custom type
        res_one = runner._read_command_args("src-1 --only findings,custom:design-rule --full")
        self.assertIn("<custom-claim-types>", res_one)
        self.assertIn("custom:design-rule", res_one)
        self.assertNotIn("custom:risk-note", res_one)

        # --full without --only injects all configured custom types
        res_all = runner._read_command_args("src-1 --full")
        self.assertIn("custom:design-rule", res_all)
        self.assertIn("custom:risk-note", res_all)

    def test_open_questions_excludes_manuscript_future_work_case_insensitive_and_disagreement_source_ids(self) -> None:
        p1 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(Path(self._tmp.name) / "p1.pdf", "Future work should test across hospitals. Effect A was positive."),
            title="Paper One",
            year=2025,
            actor="human",
        )
        p2 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(Path(self._tmp.name) / "p2.pdf", "Effect A was null in replication."),
            title="Paper Two",
            year=2025,
            actor="human",
        )
        ms = ingest.ingest_pdf(
            self.ws,
            _make_pdf(Path(self._tmp.name) / "ms.pdf", "Manuscript future work draft sentence."),
            title="Draft Manuscript",
            kind="manuscript",
            actor="human",
        )

        q_fw = knowledge.add_quote(
            self.ws, p1["id"], "Future work should test across hospitals.", page=1, label=" Future-Work ", actor="human"
        )
        # Insert a manuscript future-work quote directly to confirm open_questions isolates manuscripts
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.insert_row(
                "quotes",
                {
                    "id": "q-msfw0001",
                    "source_id": ms["id"],
                    "text": "Manuscript future work draft sentence.",
                    "page": 1,
                    "lines_json": "[]",
                    "locator": "",
                    "speaker": "",
                    "label": "future-work",
                    "note": "",
                    "owner": "human",
                    "origin_actor": "human",
                    "origin_model": None,
                    "check_state": "checked",
                    "check_note": "",
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-01T00:00:00Z",
                    "approved_at": "2026-01-01T00:00:00Z",
                },
                {"id": "q-msfw0001"},
            )

        q1 = knowledge.add_quote(self.ws, p1["id"], "Effect A was positive.", page=1, actor="human")
        q2 = knowledge.add_quote(self.ws, p2["id"], "Effect A was null in replication.", page=1, actor="human")
        f1 = knowledge.create_item(self.ws, kind="finding", statement="Effect A is positive.", source_id=p1["id"], quote_ids=[q1["id"]], actor="human")
        f2 = knowledge.create_item(self.ws, kind="finding", statement="Effect A is null.", source_id=p2["id"], quote_ids=[q2["id"]], actor="human")
        knowledge.link_items(self.ws, f2["id"], "contests", f1["id"], actor="human")

        oqs = synthesis.open_questions(self.ws)
        fw_entries = [oq for oq in oqs if oq["type"] == "future_work"]
        self.assertEqual([e["quote_id"] for e in fw_entries], [q_fw["id"]])
        self.assertFalse(any(e.get("source_id") == ms["id"] for e in fw_entries))

        dis_entries = [oq for oq in oqs if oq["type"] == "disagreement"]
        self.assertEqual(len(dis_entries), 1)
        self.assertEqual(dis_entries[0]["source_ids"], [p2["id"], p1["id"]])

    def test_compare_blind_with_llm_handles_falsy_zero_and_false_cell_values(self) -> None:
        p1 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(Path(self._tmp.name) / "zero.pdf", "Zero dropouts occurred in the control arm. Blinding was not performed."),
            title="Zero Study",
            year=2025,
            actor="human",
        )
        q1 = knowledge.add_quote(self.ws, p1["id"], "Zero dropouts occurred in the control arm.", page=1, actor="human")
        q2 = knowledge.add_quote(self.ws, p1["id"], "Blinding was not performed.", page=1, actor="human")
        rev = reviews.create_review(
            self.ws,
            "zero-rev",
            title="Zero Review",
            columns=[{"key": "dropouts", "label": "Dropouts"}, {"key": "blinded", "label": "Blinded"}],
        )
        reviews.set_inclusion(self.ws, rev["id"], p1["id"], "include", actor="human")
        it_zero = knowledge.create_item(
            self.ws, kind="finding", statement="5 dropouts", source_id=p1["id"], quote_ids=[q1["id"]],
            stance="supports", review_id=rev["id"], review_col="dropouts", actor="agent", model="m/1",
        )
        it_bool = knowledge.create_item(
            self.ws, kind="finding", statement="True", source_id=p1["id"], quote_ids=[q2["id"]],
            stance="supports", review_id=rev["id"], review_col="blinded", actor="agent", model="m/1",
        )
        reviews.blind_write(
            self.ws,
            rev["id"],
            p1["id"],
            stance="supports",
            cells={
                "dropouts": {"value": 0, "stance": "supports", "quote": "Zero dropouts occurred in the control arm."},
                "blinded": {"value": False, "stance": "supports", "quote": "Blinding was not performed."},
            },
        )
        runner = _mock_runner(self.ws, oc_ok=True, oc_model="openai/gpt-4o-mini")
        seen_prompts: list[str] = []

        def _capture(title: str, prompt: str, **kw: Any) -> dict[str, Any]:
            seen_prompts.append(prompt)
            return {
                "disagreements": [
                    {"pair_id": "p1", "reason": "5 vs 0 dropouts"},
                    {"pair_id": "p2", "reason": "True vs False blinding"},
                ]
            }

        with mock.patch.object(runner, "_run_oneshot_json", side_effect=_capture):
            res = runner.compare_blind_with_llm(rev["slug"])
        self.assertTrue(res["llm_used"])
        self.assertEqual({d["item_id"] for d in res["diffs"]}, {it_zero["id"], it_bool["id"]})
        self.assertIn("blind_reader='0'", seen_prompts[0])
        self.assertIn("blind_reader='False'", seen_prompts[0])

    def test_suggest_cluster_merge_previous_groups_mixed_frontier_and_runner_none(self) -> None:
        p1 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(Path(self._tmp.name) / "m1.pdf", "Alpha spacing helps memory. Beta feedback helps memory. Gamma sleep helps memory."),
            title="Memory Trio",
            year=2025,
            actor="human",
        )
        q1 = knowledge.add_quote(self.ws, p1["id"], "Alpha spacing helps memory.", page=1, actor="human")
        q2 = knowledge.add_quote(self.ws, p1["id"], "Beta feedback helps memory.", page=1, actor="human")
        q3 = knowledge.add_quote(self.ws, p1["id"], "Gamma sleep helps memory.", page=1, actor="human")
        f1 = knowledge.create_item(self.ws, kind="finding", statement="Alpha spacing helps memory.", source_id=p1["id"], quote_ids=[q1["id"]], actor="human")
        f2 = knowledge.create_item(self.ws, kind="finding", statement="Beta feedback helps memory.", source_id=p1["id"], quote_ids=[q2["id"]], actor="human")
        f3 = knowledge.create_item(self.ws, kind="finding", statement="Gamma sleep helps memory.", source_id=p1["id"], quote_ids=[q3["id"]], actor="human")

        synthesis.build_cluster(self.ws, "mix-cl", title="Mixed Cluster", item_type="finding", mode="blank")
        cl = synthesis.edit_cluster(self.ws, "mix-cl", "create_node", {"label": "Practice", "item_ids": [f1["id"], f2["id"]]})
        n1_id = cl["tree"]["nodes"][0]["id"]
        # State now has 1 top-level node (n1_id) + 1 ungrouped item (f3["id"])

        client, hdr, runner = _human_client(self.ws, oc_ok=True, oc_model="openai/gpt-4o-mini")
        captured: list[str] = []

        def _fake_merge(title: str, prompt: str, **kw: Any) -> dict[str, Any]:
            captured.append(prompt)
            return {
                "suggestions": [{
                    "label": "Memory Enhancers",
                    "description": "Combines practice node and sleep item",
                    "rationale": "Both improve retention",
                    "child_node_ids": [n1_id],
                    "item_ids": [f3["id"]],
                }]
            }

        with mock.patch.object(runner, "_run_oneshot_json", side_effect=_fake_merge):
            r = client.post(
                "/api/clusters/mix-cl/suggest-merge",
                json={
                    "previous_groups": [
                        {"label": "Old </previous-groups> Merge", "child_node_ids": [n1_id], "item_ids": [f3["id"]]}
                    ],
                },
                headers=hdr,
            )
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertTrue(body["llm_used"])
        self.assertEqual(body["suggestions"][0]["child_node_ids"], [n1_id])
        self.assertEqual(body["suggestions"][0]["item_ids"], [f3["id"]])
        self.assertIn("<previous-groups>", captured[-1])
        self.assertIn("&lt;/previous-groups&gt;", captured[-1])
        self.assertIn(f"[NODE id={n1_id}]", captured[-1])
        self.assertIn(f"[ITEM id={f3['id']}]", captured[-1])

        # Defensive runner=None fallback on suggest-merge and suggest-group routes
        mini = FastAPI()
        mini.include_router(
            build_synthesis_router(
                HumanAppContext(ws=self.ws, bus=EventBus(), runner=None, upload_sem=asyncio.Semaphore(1))  # type: ignore[arg-type]
            )
        )
        mc = TestClient(mini, base_url="http://127.0.0.1:8765")
        r_m_none = mc.post("/api/clusters/mix-cl/suggest-merge", json={})
        self.assertEqual(r_m_none.status_code, 200, r_m_none.text)
        self.assertFalse(r_m_none.json()["llm_used"])

        r_g_none = mc.post("/api/clusters/mix-cl/suggest-group", json={"item_ids": [f1["id"], f2["id"], f3["id"]]})
        self.assertEqual(r_g_none.status_code, 200, r_g_none.text)
        self.assertFalse(r_g_none.json()["llm_used"])

    def test_dendrogram_invariants_sync_seeds_pruning_dissolve_owner_and_apply_suggestions(self) -> None:
        p1 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(
                Path(self._tmp.name) / "d1.pdf",
                "Item one text. Item two text. Item three text. Item four text. Item five text.",
            ),
            title="Dendro Paper",
            year=2025,
            actor="human",
        )
        qs = [
            knowledge.add_quote(self.ws, p1["id"], txt, page=1, actor="human")
            for txt in ("Item one text.", "Item two text.", "Item three text.", "Item four text.", "Item five text.")
        ]
        items = [
            knowledge.create_item(self.ws, kind="finding", statement=f"Finding {i}", source_id=p1["id"], quote_ids=[q["id"]], actor="human")
            for i, q in enumerate(qs, 1)
        ]
        f1, f2, f3, f4, f5 = items

        synthesis.build_cluster(self.ws, "inv-cl", title="Invariant Cluster", item_type="finding", mode="blank")
        # Create two human nodes and one agent parent via apply_suggestions
        cl = synthesis.edit_cluster(self.ws, "inv-cl", "create_node", {"label": "Leaf A", "item_ids": [f1["id"]]})
        leaf_a = cl["tree"]["nodes"][0]["id"]
        cl = synthesis.edit_cluster(self.ws, "inv-cl", "create_node", {"label": "Leaf B", "item_ids": [f2["id"]]})
        leaf_b = next(n["id"] for n in cl["tree"]["nodes"] if n["label"] == "Leaf B")
        cl = synthesis.edit_cluster(self.ws, "inv-cl", "create_node", {"label": "Leaf C", "item_ids": [f3["id"]]})
        leaf_c = next(n["id"] for n in cl["tree"]["nodes"] if n["label"] == "Leaf C")
        cl = synthesis.edit_cluster(self.ws, "inv-cl", "create_node", {"label": "Leaf D", "item_ids": [f4["id"]]})
        leaf_d = next(n["id"] for n in cl["tree"]["nodes"] if n["label"] == "Leaf D")

        # Wrap all 4 leaves under an agent parent node `top_agent`
        cl = synthesis.edit_cluster(
            self.ws,
            "inv-cl",
            "apply_suggestions",
            {
                "accept_as_human": False,
                "groups": [{"label": "Top Agent", "child_node_ids": [leaf_a, leaf_b, leaf_c, leaf_d]}],
            },
        )
        top_agent = next(n for n in cl["tree"]["nodes"] if n["label"] == "Top Agent")
        self.assertEqual(top_agent["owner"], "agent")

        # 1. apply_suggestions rejects ancestor + descendant split across DIFFERENT groups
        with self.assertRaisesRegex(ValueError, "ancestor and descendant"):
            synthesis.edit_cluster(
                self.ws,
                "inv-cl",
                "apply_suggestions",
                {
                    "groups": [
                        {"label": "G1", "child_node_ids": [top_agent["id"]]},
                        {"label": "G2", "child_node_ids": [leaf_a]},
                    ]
                },
            )

        # 2. apply_suggestions preserves common non-null parent_id (top_agent)
        cl = synthesis.edit_cluster(
            self.ws,
            "inv-cl",
            "apply_suggestions",
            {
                "groups": [
                    {"label": "Mid Left", "child_node_ids": [leaf_a, leaf_b]},
                ]
            },
        )
        mid_left = next(n for n in cl["tree"]["nodes"] if n["label"] == "Mid Left")
        self.assertEqual(mid_left["parent_id"], top_agent["id"])

        # 3. dissolve_node transferring direct item_ids promotes parent_node['owner'] = 'human'
        cl = synthesis.edit_cluster(self.ws, "inv-cl", "dissolve_node", {"node_id": leaf_c})
        top_after_dissolve = next(n for n in cl["tree"]["nodes"] if n["id"] == top_agent["id"])
        self.assertIn(f3["id"], top_after_dissolve["item_ids"])
        self.assertEqual(top_after_dissolve["owner"], "human")

        # 4. sync_seeds prunes deleted, retracted, and rejected items from seed_ids, dropped_ids, and node['item_ids']
        # Put f5 into dropped_ids
        synthesis.edit_cluster(self.ws, "inv-cl", "drop_item", {"item_id": f5["id"]})
        # Delete f2, retract f4, reject f5
        knowledge.drop_item(self.ws, f2["id"], actor="human")
        knowledge.retract_item(self.ws, f4["id"], reason="superseded", actor="human")
        knowledge.check_item(self.ws, f5["id"], "reject", note="bad", actor="human")

        cl = synthesis.edit_cluster(self.ws, "inv-cl", "sync_seeds", {})
        self.assertEqual(set(cl["tree"]["seed_ids"]), {f1["id"], f3["id"]})
        self.assertEqual(cl["tree"]["dropped_ids"], [])
        node_by_id = {n["id"]: n for n in cl["tree"]["nodes"]}
        self.assertEqual(node_by_id[leaf_a]["item_ids"], [f1["id"]])
        self.assertEqual(node_by_id[leaf_b]["item_ids"], [])
        self.assertEqual(node_by_id[leaf_d]["item_ids"], [])
        self.assertEqual(node_by_id[top_agent["id"]]["item_ids"], [f3["id"]])
        # Non-empty human nodes preserved
        self.assertEqual(node_by_id[leaf_a]["owner"], "human")
        self.assertEqual(node_by_id[top_agent["id"]]["owner"], "human")

    def test_resolve_scope_supports_blank_dendrograms_and_future_work_questions_rqs(self) -> None:
        from litkit.services import search

        p1 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(Path(self._tmp.name) / "p1.pdf", "Alpha finding text. Future work on latency."),
            title="Paper Alpha",
            year=2025,
            actor="human",
        )
        p2 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(Path(self._tmp.name) / "p2.pdf", "Beta open question text about deployment."),
            title="Paper Beta",
            year=2025,
            actor="human",
        )
        q1 = knowledge.add_quote(self.ws, p1["id"], "Alpha finding text.", actor="human")
        f1 = knowledge.create_item(
            self.ws, kind="finding", statement="Alpha finding", source_id=p1["id"], quote_ids=[q1["id"]], actor="human"
        )
        q_fw = knowledge.add_quote(self.ws, p1["id"], "Future work on latency.", label="future-work", actor="human")
        q_rq = knowledge.add_quote(self.ws, p2["id"], "Beta open question text about deployment.", actor="human")
        rq = knowledge.create_item(
            self.ws, kind="question", statement="How does deployment scale?", source_id=p2["id"], quote_ids=[q_rq["id"]], actor="human"
        )

        # 1. Blank dendrogram (groups_json == []) must still resolve source scope via tree_json.seed_ids
        synthesis.build_cluster(
            self.ws, "blank-scope", title="Blank", item_type="finding", mode="blank", actor="human"
        )
        scoped_blank = search.resolve_scope(self.ws, {"clusters": ["blank-scope"]})
        self.assertEqual(set(scoped_blank or []), {p1["id"]})

        # 2. future_work_questions dendrogram contains both q- (future-work) and rq- (question) items
        synthesis.build_cluster(
            self.ws, "fwq-scope", title="FWQ", item_type="future_work_questions", mode="blank", actor="human"
        )
        scoped_fwq = search.resolve_scope(self.ws, {"clusters": ["fwq-scope"]})
        self.assertEqual(set(scoped_fwq or []), {p1["id"], p2["id"]})

        # Dropping the finding removes p1 from blank-scope
        synthesis.edit_cluster(self.ws, "blank-scope", "drop_item", {"item_id": f1["id"]})
        self.assertEqual(set(search.resolve_scope(self.ws, {"clusters": ["blank-scope"]}) or []), set())
        self.assertTrue(q_fw["id"].startswith("q-") and rq["id"].startswith("rq-"))

    def test_offline_suggest_merge_drops_selected_descendants_preventing_400(self) -> None:
        from litkit.api.runner.helpers import offline_suggest_cluster_merge

        p = ingest.ingest_pdf(
            self.ws,
            _make_pdf(Path(self._tmp.name) / "p.pdf", "Alpha latency. Beta latency. Gamma latency."),
            title="Latency Study",
            year=2025,
            actor="human",
        )
        items = []
        for txt in ("Alpha latency.", "Beta latency.", "Gamma latency."):
            q = knowledge.add_quote(self.ws, p["id"], txt, actor="human")
            items.append(
                knowledge.create_item(
                    self.ws, kind="finding", statement=txt, source_id=p["id"], quote_ids=[q["id"]], actor="human"
                )
            )
        synthesis.build_cluster(self.ws, "anc-cl", title="Anc", item_type="finding", mode="blank", actor="human")
        cl = synthesis.edit_cluster(self.ws, "anc-cl", "create_node", {"label": "Child", "item_ids": [items[0]["id"]]})
        child_id = cl["tree"]["nodes"][0]["id"]
        cl = synthesis.edit_cluster(self.ws, "anc-cl", "create_node", {"label": "Other", "item_ids": [items[1]["id"]]})
        other_id = next(n["id"] for n in cl["tree"]["nodes"] if n["label"] == "Other")
        cl = synthesis.edit_cluster(
            self.ws, "anc-cl", "merge_nodes", {"node_ids": [child_id, other_id], "label": "Parent"}
        )
        parent_id = next(n["id"] for n in cl["tree"]["nodes"] if n["label"] == "Parent")

        # Passing both Parent and its own Child must never propose a suggestion containing both
        res = offline_suggest_cluster_merge(self.ws, "anc-cl", node_ids=[parent_id, child_id])
        self.assertEqual(res["suggestions"], [])
        self.assertEqual(res["ungrouped_ids"], [parent_id])

    def test_dendrogram_suggestions_default_to_primary_llm_and_respect_explicit_override(self) -> None:
        self.ws.update_settings({
            "default_model": "anthropic/claude-sonnet-4",
            "small_model": "openai/gpt-4o-mini",
        })
        p = ingest.ingest_pdf(
            self.ws,
            _make_pdf(
                Path(self._tmp.name) / "prim.pdf",
                "Spaced practice boosts recall. Retrieval cues boost recall. Visual anchors boost recall.",
            ),
            title="Primary Model Study",
            year=2025,
            actor="human",
        )
        items = []
        for txt in ("Spaced practice boosts recall.", "Retrieval cues boost recall.", "Visual anchors boost recall."):
            q = knowledge.add_quote(self.ws, p["id"], txt, actor="human")
            items.append(
                knowledge.create_item(
                    self.ws, kind="finding", statement=txt, source_id=p["id"], quote_ids=[q["id"]], actor="human"
                )
            )
        synthesis.build_cluster(self.ws, "prim-cl", title="Primary Test", item_type="finding", mode="blank")

        runner = _mock_runner(self.ws, oc_ok=True, oc_model="anthropic/claude-sonnet-4")

        # Default helpers (prefer_primary=False) still prefer small_model
        non_primary_model, _ = runner._helper_model_and_status(None, check_opencode=False)
        self.assertEqual(non_primary_model, "openai/gpt-4o-mini")

        # 1. suggest_cluster_grouping defaults to default_model (Primary LLM) even when small_model is set
        seen_models: list[str | None] = []

        def _fake_group(title: str, prompt: str, **kw: Any) -> dict[str, Any]:
            seen_models.append(kw.get("model"))
            return {
                "suggestions": [{
                    "label": "Recall Aids",
                    "description": "Shared recall mechanisms",
                    "rationale": "All improve recall",
                    "item_ids": [items[0]["id"], items[1]["id"]],
                }]
            }

        with mock.patch.object(runner, "_run_oneshot_json", side_effect=_fake_group):
            res_default_g = runner.suggest_cluster_grouping("prim-cl")
            res_override_g = runner.suggest_cluster_grouping("prim-cl", model="google/gemini-2.5-pro")

        self.assertTrue(res_default_g["llm_used"])
        self.assertEqual(res_default_g["model"], "anthropic/claude-sonnet-4")
        self.assertEqual(res_override_g["model"], "google/gemini-2.5-pro")
        self.assertEqual(seen_models, ["anthropic/claude-sonnet-4", "google/gemini-2.5-pro"])

        # 2. suggest_cluster_merge also defaults to default_model (Primary LLM) and respects explicit override
        cl = synthesis.edit_cluster(self.ws, "prim-cl", "create_node", {"label": "Group A", "item_ids": [items[0]["id"]]})
        n1_id = cl["tree"]["nodes"][0]["id"]
        cl = synthesis.edit_cluster(self.ws, "prim-cl", "create_node", {"label": "Group B", "item_ids": [items[1]["id"]]})
        n2_id = next(n["id"] for n in cl["tree"]["nodes"] if n["id"] != n1_id)

        merge_models: list[str | None] = []

        def _fake_merge(title: str, prompt: str, **kw: Any) -> dict[str, Any]:
            merge_models.append(kw.get("model"))
            return {
                "suggestions": [{
                    "label": "Merged Recall Theme",
                    "description": "Combines A and B",
                    "rationale": "Related",
                    "child_node_ids": [n1_id, n2_id],
                    "item_ids": [],
                }]
            }

        with mock.patch.object(runner, "_run_oneshot_json", side_effect=_fake_merge):
            res_default_m = runner.suggest_cluster_merge("prim-cl")
            res_override_m = runner.suggest_cluster_merge("prim-cl", model="openai/o3-mini")

        self.assertTrue(res_default_m["llm_used"])
        self.assertEqual(res_default_m["model"], "anthropic/claude-sonnet-4")
        self.assertEqual(res_override_m["model"], "openai/o3-mini")
        self.assertEqual(merge_models, ["anthropic/claude-sonnet-4", "openai/o3-mini"])


if __name__ == "__main__":
    unittest.main()

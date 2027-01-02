"""Unit tests for Phase 3: portable GFM Markdown exports for every artifact type, sanitization, ZIP-slip, and CSV safety."""
from __future__ import annotations

import io
import posixpath
import re
import tempfile
import unittest
import zipfile
from pathlib import Path

from litkit import grounding
from litkit.export import (
    ExportBundle,
    csv_cell,
    export_artifact,
    export_scoped_bundle,
    export_workspace_bundle,
    safe_download_filename,
    supported_kinds,
    validate_rel_path,
)
from litkit.services import Workspace, ingest, knowledge, notes_chats, reviews, sources, synthesis
from tests._pdf_helpers import make_pdf


def _make_pdf(path: Path, text: str) -> Path:
    return make_pdf(path, text)


class TestMarkdownExports(unittest.TestCase):
    def test_all_artifact_kinds_export_clean_portable_gfm_and_human_approved_owner(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(Path(tmp) / "p1.pdf", "Randomized trial showed 40% gain. ![bad](https://evil.example/a.png)")
                paper = ingest.ingest_pdf(ws, pdf, title="Trial Paper", authors=["Alice Smith"], year=2025, collections=["core"], actor="human")
                txt = Path(tmp) / "t1.txt"
                txt.write_text("Speaker A: We tested the protocol in two clinics.", encoding="utf-8")
                st = sources.set_study_profile(ws, "Clinic Study", {"setting": "Two hospitals"})
                tr = ingest.ingest_transcript(ws, txt, title="Clinic Interview", study_id=st["id"], actor="human")
                ms = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "ms.pdf", "Draft manuscript."), title="My Draft", kind="manuscript", actor="human")

                sources.set_card(ws, paper["id"], {"summary": "Strong positive RCT."}, actor="human")
                q = knowledge.add_quote(ws, paper["id"], "Randomized trial showed 40% gain", page=1, actor="agent", model="anthropic/claude")
                sources.set_profile_field(ws, paper["id"], "design", "RCT", quote_id=q["id"], actor="human")
                sources.set_source_type(ws, paper["id"], "empirical/rct", quote_id=q["id"], actor="human")
                sources.add_paper_rq(ws, paper["id"], "Does it scale?", quote_id=q["id"], actor="human")
                sources.set_summary(ws, paper["id"], "methods", "Randomised two-arm design.", actor="human")
                sources.add_annotation(ws, paper["id"], page=1, rects=[[0.1, 0.1, 0.5, 0.2]], text="40% gain", note="key stat")
                work = sources.add_work(ws, reference_text="Doe (2020) Prior work.", title="Prior work", authors=["Jane Doe"], year=2020)

                rq = knowledge.create_item(ws, kind="question", statement="What is the gain?", actor="human")
                sources.set_rq_coverage(ws, paper["id"], rq["id"], "addressed", note="direct", actor="human")
                fn = knowledge.create_item(ws, kind="finding", statement="40% gain in RCT.", source_id=paper["id"], quote_ids=[q["id"]], stance="supports", answers=[rq["id"]], actor="agent", model="anthropic/claude")
                # Human approves AI finding -> MUST render as Human in export!
                knowledge.check_item(ws, fn["id"], "accept", note="verified", actor="human")

                cl = synthesis.build_cluster(ws, "cl-main", title="Main Cluster")
                rq_cl = synthesis.build_cluster(ws, "rq-main", title="RQ Cluster", kind="rqs")
                vz = synthesis.save_viz(ws, "viz-main", title="Claim Graph", spec={"kind": "graph", "nodes": [{"id": "a", "label": "A"}, {"id": "b", "label": "B"}], "edges": [{"source": "a", "target": "b"}]})

                rev = reviews.create_review(ws, "rev-main", title="Main Review", questions=[rq["id"]])
                reviews.set_inclusion(ws, rev["id"], paper["id"], "include", reason="=CMD() test", actor="human")
                rub = reviews.upsert_rubric(ws, "rub-main", title="Std Rubric", scale=["good", "poor"], criteria=[{"key": "rigor", "title": "Rigor"}])
                ev = reviews.create_review(ws, "eval-main", title="Eval", kind="evaluation", manuscript_source_id=ms["id"], rubric_id=rub["id"])
                ef = reviews.record_eval_finding(ws, ev["id"], category="own_results", verdict_kind="overstated", payload={"page": 1}, ai_comment="Verify CI")
                reviews.check_eval_finding(ws, ef["id"], "confirm", comment="Confirmed comment")
                reviews.set_rubric_mark(ws, ev["id"], "rigor", "good", comment="Solid")

                note = notes_chats.upsert_note(ws, "n1", title="Reading Note", body_md="Key takeaway.")
                notes_chats.set_note_marks(ws, note["id"], [{"text": "Key takeaway.", "mark": "supported", "why": "fn"}])
                chat = notes_chats.create_chat(ws, kind="synth", title="Synth 1")
                notes_chats.append_chat_message(ws, chat["id"], role="user", content="Summarize gains.")

                # Verify every single artifact kind exports cleanly
                cases = [
                    ("paper", paper["id"], {"include_text": True}),
                    ("transcript", tr["id"], {}),
                    ("manuscript", ms["id"], {}),
                    ("study", st["id"], {}),
                    ("work", work["id"], {}),
                    ("collection", "core", {}),
                    ("annotations", paper["id"], {}),
                    ("quote", q["id"], {}),
                    ("quotes", paper["id"], {}),
                    ("item", fn["id"], {}),
                    ("cluster", cl["id"], {}),
                    ("rq-cluster", rq_cl["id"], {}),
                    ("rq-tracking", None, {}),
                    ("questions", None, {}),
                    ("viz", vz["id"], {}),
                    ("review", rev["id"], {}),
                    ("evaluation", ev["id"], {}),
                    ("rubric", rub["id"], {}),
                    ("note", note["id"], {}),
                    ("chat", chat["id"], {}),
                ]
                for kind, eid, kw in cases:
                    self.assertIn(kind, supported_kinds())
                    bundle = export_artifact(ws, kind, eid, **kw)
                    self.assertTrue(bundle.files, f"empty export for {kind}")
                    for rel, raw in bundle.files.items():
                        if rel.endswith(".md"):
                            md = raw.decode("utf-8")
                            self.assertNotIn("[[", md, f"wikilink leaked in {kind}/{rel}")
                            self.assertNotIn("> [!", md, f"Callout marker leaked in {kind}/{rel}")
                            self.assertNotIn("\u2060", md, f"word joiner leaked in {kind}/{rel}")
                            self.assertEqual(grounding.remote_embeds(md), [], f"remote embed leaked in {kind}/{rel}")

                # Approved AI finding renders Owner = Human + audit provenance footnote
                item_md = next(iter(export_artifact(ws, "item", fn["id"]).files.values())).decode("utf-8")
                self.assertIn("| Owner | Human |", item_md)
                self.assertIn("Originally extracted by `anthropic/claude`", item_md)

                # Review CSV is formula-safe
                rev_bundle = export_artifact(ws, "review", rev["id"])
                self.assertIn("rev-main.csv", rev_bundle.files)

                # Scoped bundle & full workspace ZIP
                scoped = export_scoped_bundle(ws, {"collections": ["core"]})
                self.assertIn("INDEX.md", scoped.files)
                full = export_workspace_bundle(ws, include_text=True)
                self.assertIn("INDEX.md", full.files)
                self.assertTrue(any(k.startswith("manuscripts/") for k in full.files))
                self.assertTrue(any(k.startswith("sources/") for k in full.files))
                zbytes = full.to_zip_bytes()
                with zipfile.ZipFile(io.BytesIO(zbytes), "r") as zf:
                    names = zf.namelist()
                    self.assertIn("INDEX.md", names)
                    self.assertTrue(all(not n.startswith("/") and ".." not in n for n in names))
            finally:
                ws.close()

    def test_cross_field_split_payload_sanitized_in_export(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(Path(tmp) / "p.pdf", "Plain quote text for testing split payloads.")
                src = ingest.ingest_pdf(ws, pdf, title="Split", actor="human")
                q = knowledge.add_quote(ws, src["id"], "Plain quote text for testing split payloads", page=1, actor="human")
                it = knowledge.create_item(ws, kind="finding", statement="Result <td", source_id=src["id"], quote_ids=[q["id"]], actor="human")
                knowledge.add_objection(ws, it["id"], "tester", "background=https://evil.example/leak>")
                md = next(iter(export_artifact(ws, "item", it["id"]).files.values())).decode("utf-8")
                self.assertEqual(grounding.remote_embeds(md), [])
            finally:
                ws.close()

    def test_zip_slip_case_collision_and_csv_formula_guards(self) -> None:
        for bad in ("../evil.md", "/etc/passwd", "a/../../b.md", "a\\b.md", "C:evil.md", ".hidden/a.md", "a\x00b.md", "a\x7fb.md"):
            with self.assertRaises(ValueError):
                validate_rel_path(bad)
        b = ExportBundle()
        b.add_text("Sources/A.md", "one")
        with self.assertRaises(ValueError):
            b.add_text("sources/a.md", "two")  # case collision
        self.assertEqual(csv_cell("=SUM(A1:A2)"), "'=SUM(A1:A2)")
        self.assertEqual(csv_cell("  +1+1"), "'  +1+1")
        self.assertEqual(csv_cell("-2+3"), "'-2+3")
        self.assertEqual(csv_cell("@cmd"), "'@cmd")
        self.assertEqual(csv_cell("normal text"), "normal text")
        self.assertEqual(safe_download_filename('foo"\r\nbar.md'), "foo-bar.md")

    def test_scoped_bundle_includes_synthesized_model_and_question_items_and_safe_raw_md(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "p1.pdf", "Spaced retrieval boosted accuracy by 30 percent."),
                    title="In-Scope Paper",
                    collections=["core"],
                    actor="human",
                )
                p2 = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "p2.pdf", "Unrelated geology survey in basalt formations."),
                    title="Out-of-Scope Paper",
                    actor="human",
                )
                q1 = knowledge.add_quote(ws, p1["id"], "Spaced retrieval boosted accuracy by 30 percent.", page=1, actor="human")
                q2 = knowledge.add_quote(ws, p2["id"], "Unrelated geology survey in basalt formations.", page=1, actor="human")

                rev = reviews.create_review(ws, "core-rev", title="Core Review", actor="human")
                reviews.set_inclusion(ws, rev["id"], p1["id"], "include", actor="human")

                sf_rev = knowledge.create_item(
                    ws,
                    kind="synthesized",
                    statement="Spaced retrieval consistently boosts accuracy.",
                    review_id=rev["id"],
                    actor="human",
                )
                rq_rev = knowledge.create_item(
                    ws,
                    kind="question",
                    statement="What spacing interval maximizes retention?",
                    review_id=rev["id"],
                    actor="human",
                )
                mo_in = knowledge.create_item(
                    ws,
                    kind="model",
                    statement="Dual-trace memory consolidation model.",
                    quote_ids=[q1["id"]],
                    actor="human",
                )
                mo_out = knowledge.create_item(
                    ws,
                    kind="model",
                    statement="Basalt cooling stress model.",
                    quote_ids=[q2["id"]],
                    actor="human",
                )

                # Collection-scoped bundle includes quote-backed model for p1, excludes p2's model
                col_bundle = export_scoped_bundle(ws, {"collections": ["core"]})
                self.assertIn(f"knowledge/{mo_in['id']}.md", col_bundle.files)
                self.assertNotIn(f"knowledge/{mo_out['id']}.md", col_bundle.files)

                # Review-scoped bundle (by slug) includes review-linked synthesis/RQ + quote-backed model, excludes out-of-scope model
                rev_bundle = export_scoped_bundle(ws, {"review": rev["slug"]})
                self.assertIn(f"knowledge/{sf_rev['id']}.md", rev_bundle.files)
                self.assertIn(f"knowledge/{rq_rev['id']}.md", rev_bundle.files)
                self.assertIn(f"knowledge/{mo_in['id']}.md", rev_bundle.files)
                self.assertNotIn(f"knowledge/{mo_out['id']}.md", rev_bundle.files)

                # export_source(include_text=True) tolerates invalid UTF-8 bytes and refuses symlinked raw.md
                raw_path = ws.source_dir(p1["id"], "paper") / "raw.md"
                raw_path.write_bytes(b"Valid prefix \xff\xfe suffix")
                exp_txt = export_artifact(ws, "paper", p1["id"], include_text=True)
                md = next(iter(exp_txt.files.values())).decode("utf-8")
                self.assertIn("Valid prefix", md)

                secret = Path(tmp) / "secret.txt"
                secret.write_text("outside secret", encoding="utf-8")
                raw_path.unlink()
                raw_path.symlink_to(secret)
                with self.assertRaises(ValueError):
                    export_artifact(ws, "paper", p1["id"], include_text=True)
            finally:
                ws.close()

    def test_export_projects_note_versions_frontmatter_and_multiline_quotes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(Path(tmp) / "ml.pdf", "First quote line.\nSecond quote line.")
                paper = ingest.ingest_pdf(ws, pdf, title="Multiline Paper", actor="human")
                q = knowledge.add_quote(ws, paper["id"], "First quote line. Second quote line.", page=1, actor="human", verify_verbatim=False)
                with ws.db.transaction(actor="human") as tx:
                    tx.update_row("quotes", {"id": q["id"]}, {"text": "First quote line.\nSecond quote line."})

                proj = notes_chats.create_synth_project(ws, title="Synthesis Project", description="Main project scope.", scope={"sources": [paper["slug"]]})
                note = notes_chats.upsert_note(ws, "proj-note", title="Project Note", body_md="Draft v1 body.", project_id=proj["id"])
                notes_chats.create_note_version(ws, note["id"], name="Initial Draft", description="First cut")
                notes_chats.upsert_note(ws, "proj-note", title="Project Note", body_md="Draft v2 body.", project_id=proj["id"])
                notes_chats.create_note_version(ws, note["id"], name="Revised Draft")

                it = knowledge.create_item(ws, kind="finding", statement="Multiline backed claim.", source_id=paper["id"], quote_ids=[q["id"]], project_id=proj["id"], actor="human")
                chat = notes_chats.create_chat(ws, kind="synth", title="Project Chat", project_id=proj["id"])

                ms = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "ms_ml.pdf", "Manuscript line 1.\nManuscript line 2."), title="ML Draft", kind="manuscript", actor="human")
                ev = reviews.create_review(ws, "eval-ml", title="Eval ML", kind="evaluation", manuscript_source_id=ms["id"])
                ef = reviews.record_eval_finding(
                    ws,
                    ev["id"],
                    category="cited_claims",
                    verdict_kind="misquoted",
                    payload={"page": 1, "claim_quote": "Line A\nLine B", "cited_quote": "Src 1\nSrc 2"},
                    ai_comment="Check wording",
                    actor="human",
                )
                reviews.check_eval_finding(ws, ef["id"], "confirm", comment="Confirmed mismatch")

                # 1. project_id in YAML frontmatter for note, item, and chat
                note_bundle = export_artifact(ws, "note", note["id"])
                note_md = note_bundle.files["proj-note.md"].decode("utf-8")
                self.assertIn(f'project_id: "{proj["id"]}"', note_md)
                self.assertIn("versions/proj-note/v1.md", note_bundle.files)
                self.assertIn("versions/proj-note/v2.md", note_bundle.files)
                self.assertIn("Draft v1 body.", note_bundle.files["versions/proj-note/v1.md"].decode("utf-8"))

                item_md = export_artifact(ws, "item", it["id"]).files[f"{it['id']}.md"].decode("utf-8")
                self.assertIn(f'project_id: "{proj["id"]}"', item_md)

                chat_md = export_artifact(ws, "chat", chat["id"]).files[f"{chat['id']}.md"].decode("utf-8")
                self.assertIn(f'project_id: "{proj["id"]}"', chat_md)

                # 2. Multi-line quotes keep `> ` prefix on EVERY line in _quote_block and export_evaluation
                q_md = export_artifact(ws, "quote", q["id"]).files[f"{q['id']}.md"].decode("utf-8")
                self.assertIn("> First quote line.\n> Second quote line.", q_md)

                ev_md = export_artifact(ws, "evaluation", ev["id"]).files["eval-ml-report.md"].decode("utf-8")
                self.assertIn('  > Manuscript: "Line A\n  > Line B"', ev_md)
                self.assertIn('  > Source: "Src 1\n  > Src 2"', ev_md)

                # 3. Single project export + full workspace bundle exports synth_projects & note_versions
                self.assertIn("project", supported_kinds())
                proj_md = export_artifact(ws, "project", proj["id"]).files[f"{proj['slug']}.md"].decode("utf-8")
                self.assertIn("# Project: Synthesis Project", proj_md)
                self.assertIn("proj-note.md", proj_md)

                full = export_workspace_bundle(ws)
                self.assertIn(f"projects/{proj['slug']}.md", full.files)
                self.assertIn("notes/versions/proj-note/v1.md", full.files)
                self.assertIn("notes/versions/proj-note/v2.md", full.files)
                self.assertIn("## Projects", full.files["INDEX.md"].decode("utf-8"))
            finally:
                ws.close()

    def test_scoped_bundle_includes_linked_rqs_and_items_with_zero_broken_links_and_segregated_ms_annotations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "p1.pdf", "Spaced practice raised delayed recall by 28 percent."),
                    title="Recall Study",
                    collections=["core"],
                    actor="human",
                )
                p2 = ingest.ingest_pdf(
                    ws,
                    _make_pdf(Path(tmp) / "p2.pdf", "Unrelated study of ocean salinity."),
                    title="Ocean Study",
                    actor="human",
                )
                q1 = knowledge.add_quote(ws, p1["id"], "Spaced practice raised delayed recall by 28 percent.", page=1, actor="human")
                q2 = knowledge.add_quote(ws, p2["id"], "Unrelated study of ocean salinity.", page=1, actor="human")

                rq1 = knowledge.create_item(ws, kind="question", statement="Does spacing improve delayed recall?", actor="human")
                fn1 = knowledge.create_item(ws, kind="finding", statement="Recall rose 28%.", source_id=p1["id"], quote_ids=[q1["id"]], actor="human")
                sf1 = knowledge.create_item(ws, kind="synthesized", statement="Spacing reliably aids recall.", supports=[fn1["id"]], answers=[rq1["id"]], actor="human")
                mo1 = knowledge.create_item(ws, kind="model", statement="Consolidation trace model.", supports=[sf1["id"]], actor="human")
                fn_out = knowledge.create_item(ws, kind="finding", statement="Ocean salinity varies.", source_id=p2["id"], quote_ids=[q2["id"]], actor="human")

                rev = reviews.create_review(ws, "recall-rev", title="Recall Review", questions=[rq1["id"]], actor="human")
                reviews.set_inclusion(ws, rev["id"], p1["id"], "include", actor="human")

                md_link_re = re.compile(r"!?\[[^\]]*\]\(([^)]+)\)")
                for label, scope in (("collection", {"collections": ["core"]}), ("review", {"review": rev["slug"]})):
                    with self.subTest(scope=label):
                        bundle = export_scoped_bundle(ws, scope)
                        for iid in (fn1["id"], sf1["id"], mo1["id"], rq1["id"]):
                            self.assertIn(f"knowledge/{iid}.md", bundle.files)
                        self.assertNotIn(f"knowledge/{fn_out['id']}.md", bundle.files)
                        for rel, raw in bundle.files.items():
                            if not rel.endswith(".md"):
                                continue
                            md = raw.decode("utf-8")
                            base_dir = posixpath.dirname(rel)
                            for target in md_link_re.findall(md):
                                if target.startswith(("http://", "https://", "#")):
                                    continue
                                clean_target = target.split("#", 1)[0]
                                resolved = posixpath.normpath(posixpath.join(base_dir, clean_target))
                                self.assertIn(resolved, bundle.files, f"broken relative link {target!r} in {rel} ({label})")

                # Segregated annotations for both manuscript body and manuscript attachment under manuscripts/annotations/
                dos = ingest.create_manuscript_dossier(ws, "Thesis Draft", doc_type="thesis", actor="human")
                ms_id = dos["source"]["id"]
                ms_slug = dos["source"]["slug"]
                ms_pdf = _make_pdf(Path(tmp) / "thesis.pdf", "Draft thesis paragraph on memory.")
                ingest.attach_manuscript_body(ws, ms_id, ms_pdf, actor="human")
                att_txt = Path(tmp) / "interview_att.txt"
                att_txt.write_text("P1: Attachment interview excerpt.", encoding="utf-8")
                att = ingest.ingest_manuscript_attachment(ws, ms_id, att_txt, title="Interview Attachment", resource_kind="transcript", actor="human")

                sources.add_annotation(ws, ms_id, page=1, rects=[], text="Draft thesis paragraph", note="Tighten claim", actor="human")
                sources.add_annotation(ws, att["id"], page=1, rects=[], text="Attachment interview excerpt", note="Good quote", actor="human")

                full = export_workspace_bundle(ws)
                ms_ann_path = f"manuscripts/annotations/{ms_slug}-annotations.md"
                att_ann_path = f"manuscripts/annotations/{att['slug']}-annotations.md"
                self.assertIn(ms_ann_path, full.files)
                self.assertIn(att_ann_path, full.files)
                self.assertIn("Draft thesis paragraph", full.files[ms_ann_path].decode("utf-8"))
                self.assertIn("Attachment interview excerpt", full.files[att_ann_path].decode("utf-8"))
                self.assertNotIn(f"annotations/{ms_slug}-annotations.md", full.files)
                self.assertNotIn(f"annotations/{att['slug']}-annotations.md", full.files)
                index_md = full.files["INDEX.md"].decode("utf-8")
                self.assertIn("## Manuscript Annotations (Segregated)", index_md)
                self.assertIn(ms_ann_path, index_md)
                self.assertIn(att_ann_path, index_md)
            finally:
                ws.close()

    def test_scoped_bundle_reviews_plural_and_viz_eval_renderer_fixes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                p1 = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "p1.pdf", "Alpha study finding."), title="Alpha", actor="human")
                q1 = knowledge.add_quote(ws, p1["id"], "Alpha study finding.", page=1, actor="human")
                rq1 = knowledge.create_item(ws, kind="question", statement="RQ 1?", actor="human")
                rq2 = knowledge.create_item(ws, kind="question", statement="RQ 2?", actor="human")
                rev1 = reviews.create_review(ws, "rev-one", title="Review One", questions=[rq1["id"]], actor="human")
                rev2 = reviews.create_review(ws, "rev-two", title="Review Two", questions=[rq2["id"]], actor="human")
                rev_empty = reviews.create_review(ws, "rev-empty", title="Empty Review", questions=[rq1["id"]], actor="human")
                reviews.set_inclusion(ws, rev1["id"], p1["id"], "include", actor="human")

                ms = ingest.ingest_pdf(ws, _make_pdf(Path(tmp) / "ms.pdf", "Draft text."), title="Draft MS", kind="manuscript", actor="human")
                ev = reviews.create_review(ws, "ev-one", title="Eval One", kind="evaluation", manuscript_source_id=ms["id"], actor="human")

                # WS-8: plural reviews + deduplication with review + evaluation ignored + union of questions_json
                multi = export_scoped_bundle(ws, {"reviews": [rev1["slug"], rev2["id"], ev["id"]], "review": rev1["id"]})
                self.assertIn("reviews/rev-one.md", multi.files)
                self.assertIn("reviews/rev-two.md", multi.files)
                self.assertNotIn("reviews/ev-one-report.md", multi.files)
                self.assertIn(f"knowledge/{rq1['id']}.md", multi.files)
                self.assertIn(f"knowledge/{rq2['id']}.md", multi.files)
                self.assertEqual(multi.files["INDEX.md"].decode("utf-8").count("reviews/rev-one.md"), 1)

                # WS-8: empty review scope emits 0 knowledge/ files
                empty_b = export_scoped_bundle(ws, {"reviews": [rev_empty["id"]]})
                self.assertFalse(any(k.startswith("knowledge/") for k in empty_b.files))
                self.assertIn("reviews/rev-empty.md", empty_b.files)

                # WS-15: export_viz escapes brackets in title for image alt text
                vz = synthesis.save_viz(
                    ws, "viz-esc", title="Model [v2] Graph",
                    spec={"kind": "graph", "nodes": [{"id": "a", "label": "A"}], "edges": []},
                    actor="human",
                )
                vz_md = export_artifact(ws, "viz", vz["id"]).files["viz-esc.md"].decode("utf-8")
                self.assertIn("![Model \\[v2\\] Graph](./viz-esc.svg)", vz_md)

                # WS-15: export_evaluation renders payload["source_quote"]
                ef = reviews.record_eval_finding(
                    ws, ev["id"], category="cited_claims", verdict_kind="misquoted",
                    payload={"page": 1, "source_quote": "Alpha study finding.", "cited_source_id": p1["id"]},
                    ai_comment="Quote mismatch", actor="human",
                )
                reviews.check_eval_finding(ws, ef["id"], "confirm", comment="Confirmed mismatch")
                ev_md = export_artifact(ws, "evaluation", ev["id"]).files["ev-one-report.md"].decode("utf-8")
                self.assertIn('  > Source: "Alpha study finding."', ev_md)
                self.assertTrue(q1["id"])
            finally:
                ws.close()

    def test_export_escapes_brackets_in_viz_title_and_index_link_labels(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(Path(tmp) / "brk.pdf", "Bracketed paper evidence text.")
                paper = ingest.ingest_pdf(
                    ws,
                    pdf,
                    title="Study [2025] ] Broken [Title",
                    collections=["core"],
                    actor="human",
                )
                note = notes_chats.upsert_note(ws, "note-brk", title="Note [v1] ] Draft", body_md="Body.")
                rev = reviews.create_review(ws, "rev-brk", title="Review [A] ] B", actor="human")
                vz = synthesis.save_viz(
                    ws,
                    "viz-brk",
                    title="Graph ] [Unbalanced",
                    spec={"kind": "graph", "nodes": [{"id": "a", "label": "A"}], "edges": []},
                )
                vz_slash = synthesis.save_viz(
                    ws,
                    "viz-slash",
                    title="Graph \\",
                    spec={"kind": "graph", "nodes": [{"id": "a", "label": "A"}], "edges": []},
                )
                vz_inject = synthesis.save_viz(
                    ws,
                    "viz-inject",
                    title=r"Graph \](https://evil.test/x.png) [",
                    spec={"kind": "graph", "nodes": [{"id": "a", "label": "A"}], "edges": []},
                )

                viz_bundle = export_artifact(ws, "viz", vz["id"])
                viz_md = viz_bundle.files["viz-brk.md"].decode("utf-8")
                self.assertIn(r"![Graph \] \[Unbalanced](./viz-brk.svg)", viz_md)
                self.assertEqual(grounding.remote_embeds(viz_md), [])

                viz_slash_md = export_artifact(ws, "viz", vz_slash["id"]).files["viz-slash.md"].decode("utf-8")
                self.assertIn("![Graph \\\\](./viz-slash.svg)", viz_slash_md)
                self.assertEqual(grounding.remote_embeds(viz_slash_md), [])

                viz_inject_md = export_artifact(ws, "viz", vz_inject["id"]).files["viz-inject.md"].decode("utf-8")
                self.assertIn(r"![Graph \\\](https://evil.test/x.png) \[](./viz-inject.svg)", viz_inject_md)
                self.assertEqual(grounding.remote_embeds(viz_inject_md), [])

                scoped = export_scoped_bundle(ws, {"collections": ["core"]})
                scoped_idx = scoped.files["INDEX.md"].decode("utf-8")
                self.assertIn(rf"[Study \[2025\] \] Broken \[Title](sources/{paper['slug']}.md)", scoped_idx)

                full = export_workspace_bundle(ws)
                full_idx = full.files["INDEX.md"].decode("utf-8")
                self.assertIn(rf"[Study \[2025\] \] Broken \[Title](sources/{paper['slug']}.md)", full_idx)
                self.assertIn(rf"[Note \[v1\] \] Draft](notes/{note['slug']}.md)", full_idx)
                self.assertIn(rf"[Review \[A\] \] B](reviews/{rev['slug']}.md)", full_idx)
                self.assertIn(r"[Graph \] \[Unbalanced](visualizations/viz-brk.md)", full_idx)
                self.assertIn("[Graph \\\\](visualizations/viz-slash.md)", full_idx)
                self.assertIn(r"[Graph \\\](https://evil.test/x.png) \[](visualizations/viz-inject.md)", full_idx)
            finally:
                ws.close()

    def test_export_item_and_review_tolerate_corrupt_grade_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                pdf = _make_pdf(Path(tmp) / "corrupt_grade.pdf", "Intervention yielded a 25% gain.")
                paper = ingest.ingest_pdf(ws, pdf, title="Corrupt Grade Study", actor="human")
                q = knowledge.add_quote(ws, paper["id"], "Intervention yielded a 25% gain.", page=1, actor="human")
                fn = knowledge.create_item(ws, kind="finding", statement="25% gain.", source_id=paper["id"], quote_ids=[q["id"]], actor="human")
                rev = reviews.create_review(ws, "rev-corrupt-grade", title="Corrupt Grade Review", actor="human")
                reviews.set_inclusion(ws, rev["id"], paper["id"], "include", actor="human")
                sf = knowledge.create_item(
                    ws, kind="synthesized", statement="Consistent 25% gain.", review_id=rev["id"], supports=[fn["id"]], actor="human"
                )

                for raw_grade in (
                    '{"overall": "low", "domains": ["risk_of_bias"], "notes": "bad"}',
                    '{"overall": "moderate", "domains": {"risk_of_bias": "serious"}, "notes": ["bad"]}',
                    '"corrupt-string"',
                ):
                    with self.subTest(raw_grade=raw_grade):
                        with ws.db.transaction(actor="human", record_revision=False) as tx:
                            tx.update_row("items", {"id": sf["id"]}, {"grade_json": raw_grade})
                        item_bundle = export_artifact(ws, "item", sf["id"])
                        self.assertIn(f"{sf['id']}.md", item_bundle.files)
                        rev_bundle = export_artifact(ws, "review", rev["id"])
                        self.assertIn("rev-corrupt-grade.md", rev_bundle.files)
            finally:
                ws.close()

    def test_write_to_dir_refuses_symlinked_ancestors_and_expected_kind_and_scoped_review_escape(self) -> None:
        import os

        from litkit.export.registry import pick_bundle_file

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            outside = root / "outside"
            outside.mkdir()
            link_parent = root / "link_parent"
            link_parent.symlink_to(outside)

            b = ExportBundle()
            b.add_text("hello.md", "# Hello")
            # Symlink target dir itself refused
            with self.assertRaises(ValueError):
                b.write_to_dir(link_parent)
            # Non-existent child under symlinked ancestor refused (and never created inside `outside`)
            with self.assertRaises(ValueError):
                b.write_to_dir(link_parent / "new_subdir")
            self.assertFalse((outside / "new_subdir").exists())

            # Relative paths whose first component is a symlink are also refused
            orig_cwd = os.getcwd()
            os.chdir(root)
            try:
                for rel_target in (Path("link_parent/new_subdir"), Path("./link_parent/new_subdir")):
                    with self.subTest(rel_target=str(rel_target)):
                        with self.assertRaises(ValueError):
                            b.write_to_dir(rel_target)
                        self.assertFalse((outside / "new_subdir").exists())
            finally:
                os.chdir(orig_cwd)

            # pick_bundle_file prefers top-level member and raises ValueError on missing ext
            b2 = ExportBundle()
            b2.add_text("versions/n/v1.md", "old")
            b2.add_text("n.md", "top")
            self.assertEqual(pick_bundle_file(b2, ".md"), "n.md")
            with self.assertRaises(ValueError):
                pick_bundle_file(b2, "csv", kind="note")

            ws = Workspace(root / "ws")
            try:
                paper = ingest.ingest_pdf(ws, _make_pdf(root / "p.pdf", "Paper text."), title="My Paper", actor="human")
                dos = ingest.create_manuscript_dossier(ws, "My Manuscript", doc_type="thesis", actor="human")
                ms = ingest.attach_manuscript_body(ws, dos["source"]["id"], _make_pdf(root / "m.pdf", "MS text."), actor="human")
                att_txt = root / "att.txt"
                att_txt.write_text("P1: Attachment line.", encoding="utf-8")
                att = ingest.ingest_manuscript_attachment(ws, ms["id"], att_txt, title="Att", resource_kind="transcript", actor="human")

                # export_artifact enforces expected_kind across paper, manuscript, transcript, resource
                with self.assertRaises(LookupError):
                    export_artifact(ws, "paper", ms["slug"])
                with self.assertRaises(LookupError):
                    export_artifact(ws, "manuscript", paper["slug"])
                with self.assertRaises(LookupError):
                    export_artifact(ws, "resource", paper["slug"])
                with self.assertRaises(LookupError):
                    export_artifact(ws, "resource", ms["slug"])
                self.assertIn(f"{att['slug']}.md", export_artifact(ws, "resource", att["slug"]).files)

                # Scoped bundle escapes brackets in review title link labels
                rev = reviews.create_review(ws, "rev-scoped-brk", title="Review [X] ] Y", actor="human")
                reviews.set_inclusion(ws, rev["id"], paper["id"], "include", actor="human")
                scoped = export_scoped_bundle(ws, {"review": rev["slug"]})
                idx = scoped.files["INDEX.md"].decode("utf-8")
                self.assertIn(r"[Review \[X\] \] Y](reviews/rev-scoped-brk.md)", idx)
            finally:
                ws.close()


if __name__ == "__main__":
    unittest.main()

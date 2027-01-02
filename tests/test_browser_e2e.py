"""Browser E2E tests (Playwright + built Angular SPA + live human_app + MockOpenCode).

Runs automatically when Playwright and a built Angular dist (ui/dist/browser, litkit/ui/dist/browser,
or $LITKIT_UI_DIST) are present, or strictly enforced when LITKIT_BROWSER_E2E=1 is set.
Set LITKIT_E2E_SCREENSHOTS=1 (or a directory path) to capture on-demand PNGs + manifest.json at core moments
for agent-augmented visual evaluation (no-op when unset).
Exercises zero-CSP-violation strict-nonce rendering, cookie auth, PDF upload + duplicate 409,
PDF reader SVG word-drag highlighting + quote promotion, live SSE updates, human check/ownership
promotion, Desk proposal approval, live MockOpenCode chat streaming + model switching + XSS/remote-embed
safety, Markdown/CSV export downloads, Reviews & Manuscript Evaluations, Notes/Wikilinks/CiteModal/Sparring,
Knowledge CRUD/Clusters/Paper Maps/Viz Presets, and interactive Desk permissions/questions + Settings/Undo.
"""
from __future__ import annotations

import importlib.util
import os
import re
import socket
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from unittest import mock

import uvicorn

from litkit.api import create_human_app
from litkit.services import Workspace, comparisons, ingest, knowledge, methods, notes_chats, proposals, reviews, sources, synthesis
from tests._pdf_helpers import make_pdf, read_pdf_annotations
from tests._visual_eval import capture_moment
from tests.opencode_mock import MockOpenCode

ROOT = Path(__file__).resolve().parent.parent
FORCE_E2E = os.environ.get("LITKIT_BROWSER_E2E") == "1"


def _find_ui_dist() -> Path | None:
    env_dir = (os.environ.get("LITKIT_UI_DIST") or "").strip()
    candidates = [
        Path(env_dir) if env_dir else None,
        ROOT / "ui" / "dist" / "browser",
        ROOT / "litkit" / "ui" / "dist" / "browser",
        Path("/app/litkit/ui/dist/browser"),
    ]
    for cand in candidates:
        if cand and (cand / "index.html").is_file():
            return cand
    return None


HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None
UI_DIST = _find_ui_dist()


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _make_pdf(path: Path, lines: list[str]) -> Path:
    return make_pdf(path, "\n".join(lines), fontsize=12, line_height=22)


def _wait_health(base_url: str, timeout: float = 15.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"{base_url}/api/health", timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:  # noqa: BLE001
            time.sleep(0.05)
    raise RuntimeError(f"human_app at {base_url} did not become healthy within {timeout}s")


@unittest.skipUnless(
    FORCE_E2E or (HAS_PLAYWRIGHT and UI_DIST is not None),
    "requires playwright + built Angular dist (set LITKIT_BROWSER_E2E=1 to enforce)",
)
class TestBrowserE2E(unittest.TestCase):
    """Full-stack browser E2E against live FastAPI human_app, built Angular SPA, and MockOpenCode."""

    @classmethod
    def setUpClass(cls) -> None:
        if not HAS_PLAYWRIGHT:
            raise RuntimeError("LITKIT_BROWSER_E2E=1 set, but playwright is not installed")
        if UI_DIST is None:
            raise RuntimeError("LITKIT_BROWSER_E2E=1 set, but built ui/dist/browser/index.html was not found")

        from playwright.sync_api import sync_playwright

        cls._sandbox_patch = None
        if not Path("/.dockerenv").exists():
            cls._sandbox_patch = mock.patch("litkit.api.agent_runner.require_sandbox")
            cls._sandbox_patch.start()

        cls._pw = sync_playwright().start()
        cls.browser = cls._pw.chromium.launch(headless=True)

    @classmethod
    def tearDownClass(cls) -> None:
        if hasattr(cls, "browser"):
            cls.browser.close()
        if hasattr(cls, "_pw"):
            cls._pw.stop()
        if getattr(cls, "_sandbox_patch", None) is not None:
            cls._sandbox_patch.stop()

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp.name)
        self.ws = Workspace(self.tmp_path / "workspace")
        self.oc = MockOpenCode()
        self.oc.__enter__()
        self.oc.directory = str(self.ws.root.resolve())

        self.port = _free_port()
        self.token = f"e2e-browser-secret-token-{self.port}"
        self.base_url = f"http://127.0.0.1:{self.port}"

        self.app = create_human_app(
            self.ws,
            token=self.token,
            public_port=self.port,
            ui_dist=UI_DIST,
        )
        self.app.state.runner.oc.configure(url=self.oc.url)
        self.app.state.runner.hub.start()

        self._uvicorn_cfg = uvicorn.Config(
            self.app,
            host="127.0.0.1",
            port=self.port,
            access_log=False,
            log_level="warning",
        )
        self._server = uvicorn.Server(self._uvicorn_cfg)
        self._thread = threading.Thread(target=self._server.run, daemon=True)
        self._thread.start()
        _wait_health(self.base_url)

    def tearDown(self) -> None:
        self.app.state.runner.hub.close()
        self._server.should_exit = True
        self._thread.join(timeout=10)
        self.oc.__exit__(None, None, None)
        self.ws.close()
        self._tmp.cleanup()

    def _open_authenticated_page(self):
        from playwright.sync_api import expect

        context = self.browser.new_context(accept_downloads=True)
        context.add_init_script(
            """
            window.__cspViolations = [];
            document.addEventListener('securitypolicyviolation', (e) => {
              window.__cspViolations.push({
                violatedDirective: e.violatedDirective,
                blockedURI: e.blockedURI,
                sourceFile: e.sourceFile,
              });
            });
            """
        )
        page = context.new_page()
        page_errors: list[str] = []
        console_errors: list[str] = []
        external_requests: list[str] = []

        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on(
            "console",
            lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
        )

        def _check_req(req) -> None:
            parsed = urllib.parse.urlsplit(req.url)
            if parsed.scheme in ("http", "https") and parsed.hostname not in ("127.0.0.1", "localhost"):
                external_requests.append(req.url)

        page.on("request", _check_req)
        self.addCleanup(context.close)

        page.goto(f"{self.base_url}/?token={self.token}", wait_until="domcontentloaded")
        expect(page).to_have_url(f"{self.base_url}/desk", timeout=15000)
        expect(page.locator(".rail-status")).to_contain_text("Agent online", timeout=15000)
        return context, page, page_errors, console_errors, external_requests

    def _assert_only_status(self, console_errors, status) -> None:
        """Assert the expected failed-request console errors occurred (and only those), then clear them."""
        self.assertTrue(console_errors, f"expected a console error for HTTP {status}")
        for m in console_errors:
            self.assertIn(f"status of {status}", m)
        console_errors.clear()

    def _assert_clean_browser(self, page, page_errors, console_errors, external_requests) -> None:
        csp_violations = page.evaluate("() => window.__cspViolations || []")
        xss_flag = page.evaluate("() => Boolean(window.__xss)")
        self.assertEqual(csp_violations, [], f"CSP violations detected: {csp_violations}")
        self.assertFalse(xss_flag, "Raw HTML <script> executed in SPA!")
        self.assertEqual(page_errors, [], f"Uncaught page errors: {page_errors}")
        self.assertEqual(console_errors, [], f"Console errors: {console_errors}")
        self.assertEqual(external_requests, [], f"Non-loopback requests made: {external_requests}")

    def _capture_moment(
        self,
        page,
        name: str,
        moment: str,
        expected_state: list[str],
        *,
        full_page: bool = False,
        ignore_dynamic: list[str] | None = None,
    ) -> None:
        """Capture an on-demand screenshot when LITKIT_E2E_SCREENSHOTS is enabled (no-op otherwise)."""
        capture_moment(
            page,
            name,
            test_name=self._testMethodName,
            moment=moment,
            expected_state=expected_state,
            full_page=full_page,
            ignore_dynamic=ignore_dynamic,
        )

    def test_full_user_journey_auth_csp_upload_highlight_approve_proposal_chat_and_export(self) -> None:
        from playwright.sync_api import expect

        self.oc.answer = (
            "Grounded synthesis reply referencing the trial.\n\n"
            "Blocked image test: ![leak](https://evil.example/pixel.png)\n\n"
            "Raw HTML test: <script>window.__xss=1</script>"
        )

        # 1. Unauthenticated API request is refused fail-closed (401)
        with self.assertRaises(urllib.error.HTTPError) as unauth:
            urllib.request.urlopen(f"{self.base_url}/api/workspace/summary", timeout=3)
        self.assertEqual(unauth.exception.code, 401)
        unauth.exception.close()

        # 2. Cookie bootstrap via /?token=... strips token, injects CSP nonce, connects MockOpenCode
        context, page, page_errors, console_errors, external_requests = self._open_authenticated_page()

        nonce = page.locator("app-root").get_attribute("ngCspNonce")
        self.assertTrue(nonce and len(nonce) >= 16, f"missing ngCspNonce attribute: {nonce!r}")
        cookies = context.cookies()
        auth_cookie = next((c for c in cookies if c["value"] == self.token), None)
        self.assertIsNotNone(auth_cookie, f"expected auth cookie in {cookies}")
        self.assertTrue(auth_cookie["httpOnly"])
        self.assertEqual(auth_cookie["sameSite"], "Strict")

        # Smoke-check primary routes render cleanly with zero console/CSP errors
        for route, heading in (
            ("/sources", "Sources"),
            ("/collections", "Collections"),
            ("/synth", "Synth Sparring"),
            ("/reviews", "Literature Reviews"),
            ("/knowledge", "Knowledge"),
            ("/desk", "Desk"),
        ):
            page.locator(f'nav.rail-nav a[href="{route}"]').click()
            expect(page).to_have_url(f"{self.base_url}{route}", timeout=10000)
            expect(page.locator("h1").first).to_have_text(heading, timeout=10000)

        # 3. Upload a PDF paper directly, verify duplicate upload alert (HTTP 409), open Reader
        pdf_path = _make_pdf(
            self.tmp_path / "trial-2025.pdf",
            [
                "Grounded Clinical Trial Outcomes",
                "Alice Mercer and Bob Chen (2025)",
                "Randomized intervention improved patient retention by 35% across N = 240 participants.",
            ],
        )
        page.locator('nav.rail-nav a[href="/sources"]').click()
        expect(page).to_have_url(f"{self.base_url}/sources", timeout=10000)

        stage_chk = page.get_by_label("Auto-name via Inbox")
        if stage_chk.is_checked():
            stage_chk.uncheck()

        page.locator('input[type="file"]').set_input_files(str(pdf_path))
        paper_btn = page.locator("button.title-link").first
        expect(paper_btn).to_be_visible(timeout=15000)
        expect(paper_btn).to_have_text("Grounded Clinical Trial Outcomes", timeout=10000)
        expect(page.locator("tr").filter(has=paper_btn)).to_contain_text("Alice Mercer, Bob Chen", timeout=10000)
        expect(page.locator("tr").filter(has=paper_btn)).to_contain_text("2025", timeout=10000)
        self._capture_moment(
            page,
            "sources_library",
            "Sources library table after uploading a PDF paper",
            [
                "Sources heading and left navigation rail with Agent online indicator",
                "Upload strip visible above the sources table",
                "Paper row showing 'Grounded Clinical Trial Outcomes', 'Alice Mercer, Bob Chen', and year '2025'",
            ],
        )

        # Re-uploading the exact same PDF surfaces the HTTP 409 duplicate notice cleanly
        page.locator('input[type="file"]').set_input_files(str(pdf_path))
        expect(page.locator(".alert.warn")).to_contain_text("Already in library", timeout=10000)
        console_errors[:] = [m for m in console_errors if "status of 409 (Conflict)" not in m]

        # Open paper in Reader view
        paper_btn.click()
        expect(page.locator("img.page-img")).to_be_visible(timeout=15000)
        page.wait_for_function(
            "() => { const img = document.querySelector('img.page-img'); return img && img.complete && img.naturalWidth > 0; }",
            timeout=15000,
        )

        # 4. Verify reserved selection bar prevents page jump, 4-tab reader (no standalone Note tab),
        #    and SVG word-drag highlight -> Highlights tab -> + Create Claim (with verbatim backing quote)
        src_row = self.ws.db.conn.execute("SELECT id, slug FROM sources WHERE kind = 'paper' LIMIT 1").fetchone()
        self.assertIsNotNone(src_row)
        source_id, source_slug = src_row["id"], src_row["slug"]

        expect(page.locator('aside.reader-right button[role="tab"]')).to_have_count(5, timeout=10000)
        expect(page.locator('aside.reader-right button[role="tab"]', has_text="Note")).to_have_count(0)

        svg = page.locator("svg.word-overlay")
        expect(svg).to_be_visible(timeout=10000)
        sel_bar = page.locator(".selection-bar")
        expect(sel_bar).to_be_visible(timeout=10000)
        box = svg.bounding_box()
        self.assertIsNotNone(box)
        y_line = box["y"] + box["height"] * 0.145
        page.mouse.move(box["x"] + box["width"] * 0.12, y_line)
        page.mouse.down()
        page.mouse.move(box["x"] + box["width"] * 0.58, y_line, steps=8)
        page.mouse.up()

        expect(sel_bar.locator("button.primary", has_text="Discuss")).to_be_visible(timeout=10000)
        box_after = svg.bounding_box()
        self.assertIsNotNone(box_after)
        self.assertAlmostEqual(box["y"], box_after["y"], delta=1.0)
        sel_bar.locator("button.hl-dot.dot-green").click()

        # Auto-note is ON by default -> single annotation note window opens automatically!
        ann_pop = page.locator('section.ann-note-popover[aria-label="Annotation note"]')
        expect(ann_pop).to_be_visible(timeout=10000)
        ann_pop.locator("textarea").fill("Key retention outcome to double-check.")
        ann_pop.locator("button.primary", has_text="Save").click()
        expect(ann_pop).to_have_count(0, timeout=10000)

        # Whole-paper Search bar lists matches and allows clicking a result
        page.locator("lk-source-viewer button", has_text="Search").click()
        page.locator('input[aria-label="Search this document"]').fill("retention")
        expect(page.locator("div.search-results-list button.search-hit-row")).to_have_count(1, timeout=10000)
        page.locator("div.search-results-list button.search-hit-row").first.click()
        page.locator('button[aria-label="Close search"]').click()

        page.locator('aside.reader-right button[role="tab"]', has_text="Annotations").click()
        expect(page.locator("article.ann-card")).to_have_count(1, timeout=10000)
        expect(page.locator("article.ann-card")).to_contain_text("Key retention outcome to double-check.")
        self._capture_moment(
            page,
            "reader_pdf_annotations",
            "PDF source reader with highlighted passage and Annotations companion tab",
            [
                "Rendered PDF page image on the left pane with green highlight overlay",
                "Selection toolbar visible above PDF without clipping",
                "Annotations tab active on the right showing annotation card with comment and '+ Create Claim' action",
            ],
        )
        page.locator("article.ann-card button", has_text="+ Create Claim").click()
        claim_pop = page.locator('section.claim-draft-popover[aria-label="Create claim from passage"]')
        expect(claim_pop).to_be_visible(timeout=10000)
        claim_pop.locator("button.primary", has_text="Create Claim").click()
        expect(claim_pop).to_have_count(0, timeout=10000)
        expect(page.locator('aside.reader-right button[role="tab"]', has_text="Claims (1)")).to_be_visible(timeout=10000)

        promoted_q = self.ws.db.conn.execute("SELECT owner, check_state FROM quotes WHERE source_id = ?", (source_id,)).fetchone()
        self.assertIsNotNone(promoted_q)
        self.assertEqual(promoted_q["owner"], "human")
        self.assertEqual(promoted_q["check_state"], "checked")
        created_item = self.ws.db.conn.execute("SELECT owner, kind, statement FROM items WHERE source_id = ?", (source_id,)).fetchone()
        self.assertIsNotNone(created_item)
        self.assertEqual(created_item["owner"], "human")
        self.assertEqual(created_item["kind"], "finding")

        # 5. Seed an agent-owned quote + finding + edit proposal -> verify live SSE & human approval promotion
        agent_q = knowledge.add_quote(
            self.ws,
            source_id,
            "improved patient retention by 35% across N = 240 participants",
            page=1,
            actor="agent",
            model="litellm/mock-fast",
            session_id="ses_seed_agent",
        )
        agent_fn = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Patient retention improved by 35% (N = 240).",
            source_id=source_id,
            quote_ids=[agent_q["id"]],
            stance="supports",
            actor="agent",
            model="litellm/mock-fast",
            session_id="ses_seed_agent",
        )
        proposals.create_proposal(
            self.ws,
            kind="edit",
            target_type="item",
            target_id=agent_fn["id"],
            after={"statement": "Randomized intervention improved patient retention by 35% (N = 240)."},
            reason="Clarify randomized trial design",
            actor="agent",
            model="litellm/mock-fast",
        )

        # Only the proposal is waiting: an extracted claim nothing rests on is no task
        expect(page.locator('nav.rail-nav a[href="/desk"] .nav-badge')).to_have_text("1", timeout=10000)

        # Approve agent finding in Knowledge -> promotes owner='human' & cascades to backing quote
        page.locator('nav.rail-nav a[href="/knowledge"]').click()
        expect(page).to_have_url(f"{self.base_url}/knowledge", timeout=10000)
        page.locator("button.stmt-preview", has_text="Patient retention improved by 35%").click()
        inspector = page.locator('aside.inspector-drawer[aria-label="Claim Inspector"]')
        expect(inspector).to_be_visible(timeout=10000)
        inspector.locator("button", has_text="✓ Approve").click()
        expect(inspector.locator("button", has_text="✓ Approve")).to_have_count(0, timeout=10000)
        inspector.locator('button[aria-label="Close inspector"]').click()

        promoted_item = knowledge.get_item(self.ws, agent_fn["id"])
        self.assertEqual(promoted_item["owner"], "human")
        self.assertEqual(promoted_item["origin_actor"], "agent")
        self.assertEqual(promoted_item["origin_model"], "litellm/mock-fast")
        self.assertEqual(promoted_item["quotes"][0]["owner"], "human")

        # Approve the queued proposal on Desk -> updates statement & preserves human ownership
        page.locator('nav.rail-nav a[href="/desk"]').click()
        expect(page).to_have_url(f"{self.base_url}/desk", timeout=10000)
        expect(page.locator("article.proposal-item")).to_have_count(1, timeout=10000)
        self._capture_moment(
            page,
            "desk_proposal_queue",
            "Desk home view with a queued agent edit proposal awaiting approval",
            [
                "Desk heading and navigation rail with badge count '1'",
                "Proposal card showing proposed edit, reason 'Clarify randomized trial design', and Approve action",
            ],
        )
        page.locator("article.proposal-item button", has_text="✓ Approve").click()
        expect(page.locator("article.proposal-item")).to_have_count(0, timeout=10000)

        updated_item = knowledge.get_item(self.ws, agent_fn["id"])
        self.assertEqual(
            updated_item["statement"],
            "Randomized intervention improved patient retention by 35% (N = 240).",
        )
        self.assertEqual(updated_item["owner"], "human")

        # 6. Deep-link reload to /sources/<slug> + Reader Chat turn + model switch + sparring stance + SafeMarkdown
        page.goto(f"{self.base_url}/sources/{source_slug}", wait_until="domcontentloaded")
        page.locator('aside.reader-right button[role="tab"]', has_text="Chat").click()
        page.locator("lk-chat-panel button.model-trigger").click()
        model_pop = page.locator('lk-chat-panel div.model-popover[aria-label="Model & thinking"]')
        expect(model_pop).to_be_visible(timeout=10000)
        expect(model_pop.locator("label", has_text="Full source brief")).to_have_count(0)
        model_select = model_pop.locator('select.model-select[aria-label="Primary LLM"]')
        expect(model_select.locator('option[value="anthropic/claude-sonnet"]')).to_have_count(1, timeout=15000)
        model_pop.locator('button[aria-label="Close"]').click()

        page.locator("lk-chat-panel button.options-trigger").click()
        opts_pop = page.locator('lk-chat-panel div.options-popover[aria-label="Chat options"]')
        expect(opts_pop).to_be_visible(timeout=10000)
        opts_pop.locator("label", has_text="Full source brief").locator('input[type="checkbox"]').check()
        opts_pop.locator('button[aria-label="Close"]').click()
        active_bar = page.locator('lk-chat-panel div.active-options-bar[aria-label="Active chat options"]')
        expect(active_bar).to_contain_text("Full source (slow)", timeout=5000)
        active_bar.locator('button[aria-label="Disable full source brief"]').click()
        expect(active_bar).to_have_count(0, timeout=5000)

        composer = page.locator("lk-chat-panel textarea")
        composer.fill("What was the main retention outcome?")
        page.locator("lk-chat-panel button", has_text="Send").click()

        asst_msgs = page.locator("lk-chat-panel article.msg.assistant:not(.streaming)")
        expect(asst_msgs).to_have_count(1, timeout=15000)
        expect(asst_msgs.first).to_contain_text("Grounded synthesis reply referencing the trial.")
        expect(asst_msgs.first).to_contain_text("image blocked")
        self.assertEqual(asst_msgs.first.locator("img").count(), 0)

        self.oc.answer = "Counter-argument under devil stance with Claude Sonnet."
        page.locator("lk-chat-panel button.model-trigger").click()
        expect(model_pop).to_be_visible(timeout=10000)
        model_pop.locator('select.model-select[aria-label="Primary LLM"]').select_option("anthropic/claude-sonnet")
        model_pop.locator('button[aria-label="Close"]').click()
        composer.fill("/devil Challenge the generalizability of this sample.")
        page.locator("lk-chat-panel button", has_text="Send").click()

        expect(asst_msgs).to_have_count(2, timeout=15000)
        expect(asst_msgs.nth(1)).to_contain_text("Counter-argument under devil stance with Claude Sonnet.")
        expect(asst_msgs.nth(1).locator(".model-tag")).to_contain_text("claude-sonnet")
        self._capture_moment(
            page,
            "reader_chat_reply",
            "Source reader Chat tab after two turns with blocked remote image notice and switched model tag",
            [
                "PDF page on left and Chat panel on right with two assistant replies",
                "First reply renders blocked-image notice (no broken <img>) and no raw script execution",
                "Second reply displays 'claude-sonnet' model tag and composer at bottom",
            ],
        )
        self.assertTrue(
            any(ref.get("id") == "claude-sonnet" for _, ref in self.oc.model_switches),
            f"expected live model switch in MockOpenCode, got {self.oc.model_switches}",
        )

        # 7. Real browser Markdown export download
        page.locator('button[aria-label="More source options"]').click()
        page.locator("div.menu-export button.export-trigger").click()
        with page.expect_download(timeout=15000) as dl_info:
            page.locator("div.menu-export a.menu-item", has_text="Download .md").click()
        download = dl_info.value
        self.assertTrue(download.suggested_filename.endswith(".md"), download.suggested_filename)
        dl_path = self.tmp_path / download.suggested_filename
        download.save_as(str(dl_path))
        md_content = dl_path.read_text(encoding="utf-8")
        self.assertIn("Randomized intervention improved patient retention by 35%", md_content)

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_reviews_screening_grid_blind_diff_csv_and_manuscript_evaluation(self) -> None:
        from playwright.sync_api import expect

        # Seed a paper (with profile field + finding) and a confidential manuscript
        p_pdf = _make_pdf(
            self.tmp_path / "sleep.pdf",
            ["Sleep Restriction Study", "Sleep restriction lowered working memory accuracy by 18% (N = 64)."],
        )
        m_pdf = _make_pdf(
            self.tmp_path / "draft-ms.pdf",
            ["Unpublished Draft v2", "Our confidential draft claims universal 99% gains."],
        )
        paper = ingest.ingest_pdf(self.ws, p_pdf, title="Sleep Restriction Study", year=2024, actor="human")
        ms = ingest.ingest_pdf(self.ws, m_pdf, title="Unpublished Draft v2", kind="manuscript", actor="human")
        q = knowledge.add_quote(
            self.ws, paper["id"], "lowered working memory accuracy by 18% (N = 64)", page=1, actor="human"
        )
        sources.set_profile_field(self.ws, paper["id"], "population", "N = 64 healthy adults", quote_id=q["id"], actor="human")

        _, page, page_errors, console_errors, external_requests = self._open_authenticated_page()

        # 1. Create Literature Review in UI
        page.locator('nav.rail-nav a[href="/reviews"]').click()
        expect(page).to_have_url(f"{self.base_url}/reviews", timeout=10000)
        page.locator("button.primary", has_text="+ New").click()
        preset_explain = page.locator("div.preset-explain")
        # Defaults to Design + P/O checkboxes pre-selected
        expect(preset_explain).to_contain_text("Design", timeout=5000)
        expect(preset_explain).to_contain_text("Population")
        expect(preset_explain).to_contain_text("Outcome")
        expect(preset_explain).to_contain_text("+ Key Finding")
        page.locator('div.preset-quick-btns button', has_text="None").click()
        expect(preset_explain.locator(".preset-col-finding")).to_have_text("Key Finding")
        page.locator('div.preset-quick-btns button', has_text="PICOTS").click()
        expect(preset_explain).to_contain_text("Intervention")
        expect(preset_explain).to_contain_text("Setting")
        page.locator('input[name="ntitle"]').fill("Sleep & Memory Review")
        page.locator('textarea[name="nrqs"]').fill("How does sleep restriction affect working memory?")
        expect(preset_explain).to_contain_text("+ 1 RQ finding")
        page.locator('button[type="submit"]', has_text="Create Review").click()

        # Review detail opens automatically (or appears in table -> open it)
        expect(page.locator("h1.detail-title")).to_have_text("Sleep & Memory Review", timeout=10000)

        # Manuscript MUST NEVER appear in screening candidates!
        expect(page.locator("tbody tr")).to_have_count(1, timeout=10000)
        expect(page.locator("tbody")).to_contain_text("Sleep Restriction Study")
        expect(page.locator("tbody")).not_to_contain_text("Unpublished Draft v2")

        # Include paper and inspect Extraction Grid
        page.locator("tbody tr button", has_text="Include").click()
        expect(page.locator("tbody .status-icon.included")).to_be_visible(timeout=10000)
        expect(page.locator("tbody .status-icon.included")).to_have_attribute("aria-label", "Included")

        # Seed a review-linked finding + conflicting blind second-reader entry for Compare blind
        rev_row = self.ws.db.conn.execute("SELECT id FROM reviews WHERE kind = 'review' LIMIT 1").fetchone()
        self.assertIsNotNone(rev_row)
        knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Sleep restriction impaired working memory.",
            source_id=paper["id"],
            quote_ids=[q["id"]],
            stance="supports",
            review_id=rev_row["id"],
            review_col="rq_1",
            actor="human",
        )
        reviews.blind_write(
            self.ws,
            rev_row["id"],
            paper["id"],
            stance="contests",
            cells={"rq_1": {"stance": "contests", "value": "No impairment observed"}},
        )

        page.locator("nav.stepper button.step-btn", has_text="Extraction Grid").click()
        expect(page.locator("table.grid-table tbody tr")).to_have_count(1, timeout=10000)
        expect(page.locator("table.grid-table")).to_contain_text("N = 64 healthy adults")

        # Trigger Compare blind -> surfaces disagreement alert
        page.locator("button", has_text="Compare blind").click()
        expect(page.locator(".alert.warn")).to_contain_text("blind second-reader disagreement", timeout=10000)
        self._capture_moment(
            page,
            "review_extraction_grid_blind_diff",
            "Literature Review Step 2 Extraction Grid showing blind second-reader disagreement alert",
            [
                "Review header 'Sleep & Memory Review' and stepper with Extraction Grid active",
                "Warning banner reporting blind second-reader disagreement",
                "Extraction table row for 'Sleep Restriction Study' with 'N = 64 healthy adults'",
            ],
        )

        # Export CSV via header export menu
        page.locator("header.detail-head button.export-trigger").click()
        with page.expect_download(timeout=15000) as csv_dl:
            page.locator("header.detail-head a.menu-item", has_text="Download .csv").click()
        csv_path = self.tmp_path / csv_dl.value.suggested_filename
        csv_dl.value.save_as(str(csv_path))
        csv_text = csv_path.read_text(encoding="utf-8")
        self.assertIn("Sleep Restriction Study", csv_text)
        self.assertIn("N = 64 healthy adults", csv_text)

        # 2. Switch to Grading Mode -> Rubrics -> create Rubric -> open Dossier -> score -> confirm finding
        page.locator('.mode-switch button[role="tab"]', has_text="Grading").click()
        page.locator('aside.rail a', has_text="Rubrics").click()
        page.locator("button.primary", has_text="+ Custom Rubric").click()
        page.locator('input[name="rbTitle"]').fill("Peer Review Rubric")
        page.locator('input[name="rbScale"]').fill("Strong, Acceptable, Weak")
        page.locator('textarea[name="rbCrit"]').fill("rigor: Methodological rigor")
        page.locator('button[type="submit"]', has_text="Save Rubric").click()
        expect(page.locator("h2", has_text="Peer Review Rubric")).to_be_visible(timeout=10000)

        page.locator('aside.rail a', has_text="Dossiers").click()
        page.locator("table tbody tr button.title-link", has_text=ms["title"]).click()
        expect(page.locator(".tb-title", has_text=ms["title"])).to_be_visible(timeout=10000)

        # Select rubric & save mark on Grade tab
        page.locator('.panel-tabs button[role="tab"]', has_text="Grade").click()
        page.locator('select[name="selRub"]').select_option(label="Peer Review Rubric")
        rigor_row = page.locator(".rubric-row", has_text="Methodological rigor")
        expect(rigor_row).to_be_visible(timeout=10000)
        rigor_row.locator("select").select_option("Weak")
        rigor_row.locator('input[type="text"]').fill("Overstated claim on page 1")
        rigor_row.locator("button", has_text="Save").click()

        # Seed an agent evaluation finding -> verify SSE shows it on Review notes tab -> confirm -> promotes owner='human'
        ev_row = self.ws.db.conn.execute("SELECT id FROM reviews WHERE kind = 'evaluation' LIMIT 1").fetchone()
        ef = reviews.record_eval_finding(
            self.ws,
            ev_row["id"],
            category="own_results",
            verdict_kind="overstated",
            payload={"page": 1, "claim_quote": "universal 99% gains"},
            ai_comment="Claim lacks empirical support",
            actor="agent",
            model="litellm/mock-fast",
        )
        page.locator('.panel-tabs button[role="tab"]', has_text="Review notes").click()
        expect(page.locator(".finding-card", has_text="Claim lacks empirical support")).to_be_visible(timeout=10000)
        self._capture_moment(
            page,
            "grading_dossier_review_notes",
            "Grading mode Dossier view with manuscript reader and AI evaluation finding on Review notes tab",
            [
                "Grading mode active in left rail and manuscript title 'Unpublished Draft v2' in toolbar",
                "Manuscript PDF page on left and Review notes tab on right",
                "Evaluation finding card showing 'Claim lacks empirical support' with Confirm button",
            ],
        )
        page.locator(".finding-card button", has_text="Confirm").first.click()
        expect(page.locator(".finding-card button", has_text="Confirm")).to_have_count(0, timeout=10000)
        ef_db = self.ws.db.conn.execute("SELECT owner, check_state FROM evaluation_findings WHERE id = ?", (ef["id"],)).fetchone()
        self.assertEqual(ef_db["owner"], "human")
        self.assertEqual(ef_db["check_state"], "checked")

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_notes_wikilinks_cite_modal_marks_and_synth_sparring(self) -> None:
        from playwright.sync_api import expect

        self.oc.answer = "Synthesized counter-perspective citing the clinical cohort."
        pdf = _make_pdf(
            self.tmp_path / "cohort.pdf",
            ["Cohort Analysis 2025", "Observed 22% faster recovery in the treatment arm (N = 150)."],
        )
        paper = ingest.ingest_pdf(self.ws, pdf, title="Cohort Analysis 2025", year=2025, actor="human")
        q = knowledge.add_quote(
            self.ws, paper["id"], "22% faster recovery in the treatment arm (N = 150)", page=1, actor="human"
        )
        fn = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Treatment arm recovered 22% faster (N = 150).",
            source_id=paper["id"],
            quote_ids=[q["id"]],
            actor="human",
        )

        _, page, page_errors, console_errors, external_requests = self._open_authenticated_page()

        # 1. Create Note with wikilinks to paper & finding, save, and verify Split preview + CiteModal
        page.locator('nav.rail-nav a[href="/synth"]').click()
        expect(page).to_have_url(f"{self.base_url}/synth", timeout=10000)
        page.locator('div[aria-label="Workspace view"] button', has_text="Note").click()
        page.locator("button.primary", has_text="+ Create your first note").click()
        page.locator('input[name="firstNoteTitle"]').fill("Recovery Hypotheses")
        page.locator("form.empty-create-form button[type='submit']").click()

        editor = page.locator("lk-note-editor .cm-content")
        expect(editor).to_be_visible(timeout=10000)
        editor.click()
        page.keyboard.insert_text(f"Reviewing [[{paper['slug']}]] and [[{fn['id']}]] for recovery speed.")
        expect(page.locator(".autosave-pill")).to_contain_text("Saved", timeout=10000)
        expect(page.locator(".linked-strip")).to_contain_text("Cohort Analysis 2025", timeout=10000)

        # Open Split view and click the finding wikilink -> CiteModal opens with backing quote
        page.locator('div[aria-label="Editor view mode"] button', has_text="Split").click()
        page.locator("article.preview-reading button.cite-chip", has_text=fn["id"]).click()
        modal = page.locator('lk-cite-modal section.modal[role="dialog"]')
        expect(modal).to_be_visible(timeout=10000)
        expect(modal).to_contain_text("Treatment arm recovered 22% faster")
        expect(modal).to_contain_text("22% faster recovery in the treatment arm")
        self._capture_moment(
            page,
            "note_split_cite_modal",
            "Note Split preview with CiteModal dialog open showing claim and verbatim backing quote",
            [
                "Split editor/preview layout behind modal backdrop",
                "CiteModal dialog centered and readable with claim statement, verbatim quote, and 'Open in Knowledge' action",
            ],
        )

        # Click "Open in Knowledge ->" and confirm Knowledge actually lands on the Claims tab (not an invalid tab!)
        modal.locator("button", has_text="Open in Knowledge").click()
        expect(page).to_have_url(f"{self.base_url}/knowledge/claims?item={fn['id']}", timeout=10000)
        inspector = page.locator('aside[aria-label="Claim Inspector"]')
        expect(inspector).to_contain_text("Treatment arm recovered 22% faster", timeout=10000)
        inspector.locator('button[aria-label="Close inspector"]').click()
        expect(page).to_have_url(f"{self.base_url}/knowledge/claims", timeout=10000)

        # 2. Seed point-check marks on the note -> verify Marks panel + Extract human-owned claim
        note_row = self.ws.db.conn.execute("SELECT id, slug, title, body_md FROM notes LIMIT 1").fetchone()
        body = f"{note_row['body_md']}\n\nTreatment accelerates recovery by over 20%. Effect persists after 5 years."
        notes_chats.upsert_note(self.ws, note_row["slug"], title=note_row["title"], body_md=body)
        notes_chats.set_note_marks(
            self.ws,
            note_row["id"],
            [
                {
                    "text": "Treatment accelerates recovery by over 20%.",
                    "mark": "supported",
                    "why": "Matches cohort finding.",
                    "receipts": [{"target": fn["id"], "label": fn["id"]}],
                },
                {
                    "text": "Effect persists after 5 years.",
                    "mark": "not_found",
                    "why": "No long-term follow-up in library.",
                },
            ],
        )
        page.goto(f"{self.base_url}/notes/{note_row['slug']}", wait_until="domcontentloaded")
        expect(page.locator("section.marks-panel")).to_be_visible(timeout=10000)
        expect(page.locator("article.mark-card")).to_have_count(2, timeout=10000)
        self._capture_moment(
            page,
            "note_marks_panel",
            "Note editor with point-check Marks panel displaying supported and not_found evidence cards",
            [
                "Note editor with 'Recovery Hypotheses' visible alongside Marks panel",
                "Two mark cards visible with clear status styling and 'Extract claim' button on supported mark",
            ],
        )

        # Extract human-owned claim directly from the supported mark
        page.locator("article.mark-card").first.locator("button", has_text="Extract claim").click()
        page.locator("form.mark-mini-form button[type='submit']", has_text="Create claim").click()
        expect(page.locator("button.created-pill")).to_be_visible(timeout=10000)

        # Verify Spar, Tune, and Extract claims are removed from Synth & Notes
        expect(page.locator("header.note-topbar button", has_text="Spar")).to_have_count(0)
        page.locator("header.note-topbar button.overflow-btn").click()
        expect(page.locator("div.overflow-menu button", has_text="Extract claims")).to_have_count(0)
        page.keyboard.press("Escape")

        # 3. Switch to Split Synth + Note view -> start Synth chat -> send turn -> Save finding
        page.locator('div.stage-seg button[role="tab"]', has_text="Split").click()
        page.locator("section.chat-column button.primary", has_text="+ Start a Synth chat").click()
        expect(page).to_have_url(re.compile(rf"^{re.escape(self.base_url)}/synth/chat-"), timeout=15000)
        expect(page.locator("lk-synth")).to_contain_text("Recovery Hypotheses", timeout=10000)
        expect(page.locator("lk-note-editor .cm-content")).to_be_visible(timeout=10000)
        expect(page.locator("header.ws-topbar button", has_text="Search")).to_have_count(0)

        # Synth Propose is unified under Chat options with a clear active indicator chip
        expect(page.locator("lk-chat-panel div.toolbar-left button", has_text="Propose")).to_have_count(0)
        page.locator("lk-chat-panel button.options-trigger").click()
        synth_opts = page.locator('lk-chat-panel div.options-popover[aria-label="Chat options"]')
        expect(synth_opts).to_be_visible(timeout=10000)
        synth_opts.locator("label", has_text="Allow proposals").locator('input[type="checkbox"]').check()
        synth_opts.locator('button[aria-label="Close"]').click()
        synth_bar = page.locator('lk-chat-panel div.active-options-bar[aria-label="Active chat options"]')
        expect(synth_bar).to_contain_text("Propose on", timeout=5000)
        synth_bar.locator('button[aria-label="Disable proposals"]').click()
        expect(synth_bar).to_have_count(0, timeout=5000)

        composer = page.locator("lk-chat-panel textarea")
        composer.fill("Stress-test my recovery hypothesis.")
        page.locator("lk-chat-panel button", has_text="Send").click()
        asst = page.locator("lk-chat-panel article.msg.assistant:not(.streaming)")
        expect(asst).to_have_count(1, timeout=15000)
        expect(asst.first).to_contain_text("Synthesized counter-perspective citing the clinical cohort.")
        self._capture_moment(
            page,
            "synth_split_chat_note",
            "Synth & Notes Split view with active Synth sparring chat and side-by-side Note editor",
            [
                "Split stage showing Synth chat column and Note editor simultaneously without overlap",
                "Assistant reply visible with '→ Note' and '+ New Note' actions",
            ],
        )

        # Synth & Notes chat does not expose "Save finding" (findings belong to Sources/Manuscript chats)
        expect(asst.first.locator("button", has_text="Save finding")).to_have_count(0)
        expect(asst.first.locator("button", has_text="→ Note")).to_be_visible(timeout=5000)
        expect(asst.first.locator("button", has_text="+ New Note")).to_be_visible(timeout=5000)

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_knowledge_crud_links_retract_clusters_and_viz_presets(self) -> None:
        from playwright.sync_api import expect

        pdf = _make_pdf(
            self.tmp_path / "gnn.pdf",
            ["Protein Graph Networks", "Graph message passing reached 0.89 F1 on contact prediction."],
        )
        paper = ingest.ingest_pdf(self.ws, pdf, title="Protein Graph Networks", year=2024, actor="human")
        q = knowledge.add_quote(
            self.ws, paper["id"], "Graph message passing reached 0.89 F1 on contact prediction", page=1, actor="human"
        )
        knowledge.create_item(
            self.ws,
            kind="finding",
            statement="GNN contact prediction achieved 0.89 F1.",
            source_id=paper["id"],
            quote_ids=[q["id"]],
            actor="human",
        )

        _, page, page_errors, console_errors, external_requests = self._open_authenticated_page()

        # 1. Knowledge Claims: create synthesized claim via UI (tests POST /api/knowledge/items)
        page.locator('nav.rail-nav a[href="/knowledge"]').click()
        expect(page).to_have_url(f"{self.base_url}/knowledge", timeout=10000)
        page.locator("button.primary", has_text="+ New Claim").click()
        page.locator('input[name="istmt"]').fill("Graph inductive biases improve contact prediction.")
        page.locator('form button[type="submit"]', has_text="Create").click()
        expect(page.locator("tbody")).to_contain_text("Graph inductive biases improve contact prediction.", timeout=10000)

        # 2. Open Questions tab: create question via UI
        page.locator("nav.subnav button.subnav-tab", has_text="Open Questions").click()
        page.locator("button.primary", has_text="+ New Question").click()
        page.locator('input[name="oqtext"]').fill("Do GNNs outperform sequence models on contact prediction?")
        page.locator('button[type="submit"]', has_text="Add Question").click()
        expect(page.locator("section.card.oq-card").first).to_contain_text("Do GNNs outperform sequence models", timeout=10000)

        # 3. Claim Inspector: inline Edit, Link item (answers RQ), and Retract with reason
        page.locator("nav.subnav button.subnav-tab", has_text="Claims").click()
        page.locator("button.stmt-preview", has_text="Graph inductive biases improve").click()
        inspector = page.locator('aside.inspector-drawer[aria-label="Claim Inspector"]')
        expect(inspector).to_be_visible(timeout=10000)

        inspector.locator("button", has_text="Edit").click()
        inspector.locator('textarea[name="estmt"]').fill("Graph inductive biases reliably improve contact prediction.")
        inspector.locator('button[type="submit"]', has_text="Save").first.click()
        expect(inspector).to_contain_text("Graph inductive biases reliably improve contact prediction.", timeout=10000)

        inspector.locator("button", has_text="+ Link item").click()
        inspector.locator('select[name="lrel"]').select_option("answers")
        rq_item = knowledge.list_items(self.ws, kind="question")[0]
        inspector.locator('select[name="ltgt"]').select_option(rq_item["id"])
        inspector.locator('button[type="submit"]', has_text="Link").click()
        expect(inspector.locator("div.link-row")).to_contain_text("answers", timeout=10000)
        inspector.locator("div.link-row button[aria-label='Remove link']").click()
        expect(inspector.locator("div.link-row")).to_have_count(0, timeout=10000)

        inspector.locator("button.danger", has_text="Retract").click()
        inspector.locator('input[name="retnote"]').fill("Superseded by newer meta-analysis")
        inspector.locator('button[type="submit"]', has_text="Confirm Retract").click()
        expect(inspector.locator(".alert.warn")).to_contain_text("Superseded by newer meta-analysis", timeout=10000)
        self._capture_moment(
            page,
            "knowledge_claims_inspector",
            "Knowledge Claims table with Claim Inspector slide-over drawer showing retracted claim notice",
            [
                "Knowledge subnav tabs and Claims table visible behind/beside Claim Inspector drawer",
                "Claim Inspector drawer cleanly aligned on the right with retraction warning 'Superseded by newer meta-analysis'",
            ],
        )
        inspector.locator('button[aria-label="Close inspector"]').click()

        # 4. Clusters tab: create blank dendrogram, select ungrouped finding, create Level 1 group
        expect(page.locator("nav.subnav button.subnav-tab")).to_have_count(5, timeout=10000)
        expect(page.locator("nav.subnav button.subnav-tab", has_text="Paper Maps")).to_have_count(0)
        page.locator("nav.subnav button.subnav-tab", has_text="Clusters").click()
        page.locator('lk-cluster-dendrogram input[name="dTitle"]').fill("Protein Themes")
        page.locator("lk-cluster-dendrogram button", has_text="Create blank (manual)").click()
        expect(page.locator("lk-cluster-dendrogram section.header-card h2")).to_have_text("Protein Themes", timeout=10000)

        page.locator("lk-cluster-dendrogram section.ungrouped-card input[type='checkbox']").first.check()
        page.locator("lk-cluster-dendrogram section.ungrouped-card button", has_text="Group selected").click()
        page.locator('lk-cluster-dendrogram input[name="dManualLabel"]').fill("Structural Methods")
        page.locator("lk-cluster-dendrogram button[type='submit']", has_text="Create group").click()
        expect(page.locator("lk-cluster-dendrogram article.node-card", has_text="Structural Methods")).to_be_visible(timeout=10000)
        self._capture_moment(
            page,
            "knowledge_clusters_dendrogram",
            "Knowledge Clusters dendrogram view with grouped 'Structural Methods' theme card",
            [
                "Clusters tab active under Knowledge",
                "Dendrogram header 'Protein Themes' and group node card 'Structural Methods' rendered cleanly",
            ],
        )

        # 5. Evidence Map tab: Timeline overview, then an evidence map with zero errors
        page.locator("nav.subnav button.subnav-tab", has_text="Evidence Map").click()
        expect(page.locator("div.preset-grid button", has_text="Matrix")).to_have_count(0)
        page.locator("div.preset-grid button", has_text="Timeline").click()
        expect(page.locator("lk-viz-view svg").first).to_be_visible(timeout=10000)
        page.locator('select[aria-label="Start the evidence map from"]').select_option(rq_item["id"])
        expect(page.locator("lk-evidence-map g.node")).not_to_have_count(0, timeout=10000)
        page.locator("lk-evidence-map button", has_text="What would I lose?").click()
        expect(page.locator("lk-evidence-map .loss")).to_contain_text("No other claim rests on this.")
        self._capture_moment(
            page,
            "knowledge_evidence_map",
            "Knowledge Evidence Map tab showing rendered SVG graph and impact panel",
            [
                "Evidence Map tab active with non-empty SVG graph nodes",
                "Impact readout showing 'No other claim rests on this.' without overlapping SVG",
            ],
        )

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_collection_jobs_on_desk_synthesized_labels_and_knowledge_cleanup(self) -> None:
        import threading
        from unittest import mock
        from playwright.sync_api import expect

        # 1. Seed a collection + two unassigned sources for background collection assignment job on Desk
        col = sources.upsert_collection(self.ws, "Sleep", "Sleep consolidation studies", actor="human")
        p1_path = self.tmp_path / "SleepA.txt"
        p1_path.write_text("Sleep A\n\nSleep consolidation improves recall across cohorts.\n", encoding="utf-8")
        p2_path = self.tmp_path / "SleepB.txt"
        p2_path.write_text("Sleep B\n\nSleep replay protects long-term memory.\n", encoding="utf-8")
        ingest.ingest_transcript(self.ws, p1_path, title="Sleep A", actor="human")
        ingest.ingest_transcript(self.ws, p2_path, title="Sleep B", actor="human")

        started_ev = threading.Event()
        release_ev = threading.Event()

        def _slow_suggest(ws_arg, src_ref, *, limit=10):
            started_ev.set()
            release_ev.wait(timeout=15.0)
            return [{
                "id": col["id"],
                "name": col["name"],
                "path": col["name"],
                "description": col["description"],
                "score": 0.9,
                "matched_terms": ["sleep"],
                "reason": "Matched sleep consolidation scope.",
            }]

        _, page, *errs = self._open_authenticated_page()

        with mock.patch.object(self.app.state.runner, "_helper_model_and_status", return_value=(None, False)):
            with mock.patch.object(sources, "suggest_collections", side_effect=_slow_suggest):
                page.goto(f"{self.base_url}/collections/{col['id']}", wait_until="domcontentloaded")
                page.get_by_role("button", name="Scan library (2)").click()
                self.assertTrue(started_ev.wait(timeout=10.0), "Background scan job should start")

                # Navigate to Desk and verify the running collection assignment job appears live
                page.goto(f"{self.base_url}/desk", wait_until="domcontentloaded")
                jobs_card = page.locator("lk-collapsible-card").filter(has_text="Active & Recent Jobs")
                expect(jobs_card).to_contain_text("/assign-collections", timeout=10000)
                expect(jobs_card).to_contain_text("running", timeout=10000)
                expect(jobs_card.get_by_role("button", name="Stop")).to_be_visible(timeout=10000)

                release_ev.set()
                expect(jobs_card).to_contain_text("done", timeout=15000)
                expect(page.locator("lk-desk-proposals-card")).to_contain_text("Sleep", timeout=15000)

            # Also test Match existing from Unassigned Sources -> running job on Desk -> Stop from Desk
            stop_started = threading.Event()
            stop_release = threading.Event()

            def _blocking_suggest(ws_arg, src_ref, *, limit=10):
                stop_started.set()
                stop_release.wait(timeout=15.0)
                return []

            with mock.patch.object(sources, "suggest_collections", side_effect=_blocking_suggest):
                page.goto(f"{self.base_url}/collections?view=unassigned", wait_until="domcontentloaded")
                page.get_by_role("button", name="Match existing for all").click()
                self.assertTrue(stop_started.wait(timeout=10.0), "Background batch match job should start")

                page.goto(f"{self.base_url}/desk", wait_until="domcontentloaded")
                jobs_card = page.locator("lk-collapsible-card").filter(has_text="Active & Recent Jobs")
                expect(jobs_card).to_contain_text("Match 2 sources to collections", timeout=10000)
                with page.expect_response(lambda r: "/api/jobs/" in r.url and r.url.endswith("/stop")):
                    jobs_card.get_by_role("button", name="Stop").click()
                stop_release.set()
                expect(jobs_card).to_contain_text("stopped", timeout=10000)

        # 2. Verify Knowledge removes RQ tracking & Comparisons and supports attachable Synthesized labels across types
        page.goto(f"{self.base_url}/knowledge/claims", wait_until="domcontentloaded")
        expect(page.locator("lk-rq-tracking-panel")).to_have_count(0)
        expect(page.locator("lk-comparison")).to_have_count(0)

        # Create a Synthesized Future Work item via + New Claim
        page.get_by_role("button", name="+ New Claim").click()
        page.get_by_label("New claim type").select_option("future-work")
        page.locator('input[name="istmt"]').fill("Test multi-year sleep retention longitudinally.")
        page.get_by_role("button", name="Create", exact=True).click()
        expect(page.locator("table tbody")).to_contain_text("Test multi-year sleep retention longitudinally.", timeout=10000)
        fw_row = page.locator("table tbody tr", has_text="Test multi-year sleep retention longitudinally.")
        expect(fw_row).to_contain_text("Synthesized")
        expect(fw_row).to_contain_text("Future work")

        # Create a Synthesized Open Question via + New Claim
        page.get_by_role("button", name="+ New Claim").click()
        page.get_by_label("New claim type").select_option("question")
        page.locator('input[name="isynth"]').check()
        page.locator('input[name="istmt"]').fill("Why does replay vary across age groups?")
        page.get_by_role("button", name="Create", exact=True).click()
        rq_row = page.locator("table tbody tr", has_text="Why does replay vary across age groups?")
        expect(rq_row).to_contain_text("Synthesized", timeout=10000)
        expect(rq_row).to_contain_text("Open question")

        # Create a non-synthesized Open Question and attach the Synthesized label in the Claim Inspector
        page.get_by_role("button", name="+ New Claim").click()
        page.get_by_label("New claim type").select_option("question")
        page.locator('input[name="isynth"]').uncheck()
        page.locator('input[name="istmt"]').fill("Does nap length affect recall?")
        page.get_by_role("button", name="Create", exact=True).click()
        plain_row = page.locator("table tbody tr", has_text="Does nap length affect recall?")
        expect(plain_row).to_be_visible(timeout=10000)
        expect(plain_row).not_to_contain_text("Synthesized")

        # Open Claim Inspector: verify NO Compare candidates button, and attach Synthesized label
        plain_row.get_by_role("button", name="Does nap length affect recall?").click()
        drawer = page.locator('aside[aria-label="Claim Inspector"]')
        expect(drawer).to_be_visible(timeout=10000)
        expect(drawer.get_by_role("button", name="Compare candidates")).to_have_count(0)
        drawer.locator("label.synth-toggle input[type='checkbox']").check()
        expect(drawer.locator("header")).to_contain_text("Synthesized", timeout=10000)
        page.keyboard.press("Escape")
        expect(plain_row).to_contain_text("Synthesized", timeout=10000)

        # Combine Synthesized pill + type filter in Knowledge Claims
        page.get_by_role("button", name="Synthesized", exact=True).click()
        page.get_by_label("Kind filter").select_option("future-work")
        expect(page.locator("table tbody tr")).to_have_count(1, timeout=10000)
        expect(page.locator("table tbody")).to_contain_text("Test multi-year sleep retention longitudinally.")

        # Future Work & Open Questions tab shows Synthesized badges on both synthesized future work & synthesized open questions
        page.get_by_role("button", name="Future Work & Open Questions").click()
        expect(page.locator("lk-open-questions-tab")).to_contain_text("Test multi-year sleep retention longitudinally.", timeout=10000)
        expect(page.locator("lk-open-questions-tab")).to_contain_text("Why does replay vary across age groups?", timeout=10000)
        expect(page.locator("lk-open-questions-tab .synth-chip").first).to_be_visible(timeout=10000)

        # Legacy /knowledge/rqs redirects cleanly to /knowledge/claims?kind=question with no RQ tracking panel
        page.goto(f"{self.base_url}/knowledge/rqs", wait_until="domcontentloaded")
        expect(page).to_have_url(f"{self.base_url}/knowledge/claims?kind=question", timeout=10000)
        expect(page.locator("lk-rq-tracking-panel")).to_have_count(0)
        expect(page.locator("lk-comparison")).to_have_count(0)
        self._assert_clean_browser(page, *errs)

    def test_figures_in_notes_and_chat_and_saved_visualizations(self) -> None:
        from playwright.sync_api import expect

        make = lambda kind, statement, **kw: knowledge.create_item(self.ws, kind=kind, statement=statement, actor="human", **kw)["id"]
        rq = make("question", "Why does sleep help memory?")
        replay = make("model", "Replay explains the benefit.", model_type="explanation")
        claim = make("synthesized", "Sleep protects memory.")
        knowledge.link_items(self.ws, replay, "supports", claim, actor="human")
        ids = comparisons.agent_set(self.ws, rq, replay, capability="Simple", value="yes", evidence=[{"id": claim}])
        synthesis.save_viz(self.ws, "flow", title="My graph", spec={"kind": "graph", "nodes": [{"id": "a", "label": "Alpha"}], "edges": []}, actor="human")
        body = f"See [[map:{claim}]] inline.\n\n[[map:{claim}]]\n\n[[compare:{rq}]]\n\n[[viz:flow]]\n\n[[compare:rq-gone]]"
        note = notes_chats.upsert_note(self.ws, "figures", title="Figures", body_md=body, actor="human")
        chat = notes_chats.create_chat(self.ws, kind="synth", title="Talk")
        notes_chats.append_chat_message(self.ws, chat["id"], role="assistant", content=f"[[{claim}]] carries [[{replay}]].")
        _, page, *errs = self._open_authenticated_page()

        page.goto(f"{self.base_url}/notes/{note['slug']}", wait_until="domcontentloaded")
        page.get_by_role("button", name="Preview", exact=True).click()
        figures = page.locator("lk-record-figure")
        expect(figures).to_have_count(4, timeout=10000)
        expect(figures.nth(0).locator("g.node")).to_have_count(2, timeout=10000)
        expect(figures.nth(1)).to_contain_text("Replay explains the benefit.")
        expect(figures.nth(1)).to_contain_text("unchecked")
        expect(figures.nth(2)).to_contain_text("My graph")
        expect(figures.nth(3)).to_contain_text("not found")
        comparisons.check_cell(self.ws, ids["row_id"], ids["column_id"], "accept")
        expect(figures.nth(1)).to_contain_text("✓ checked", timeout=10000)
        page.locator("button.cite-chip", has_text=f"Map: {claim}").click()
        dialog = page.locator('lk-cite-modal section.modal[role="dialog"]')
        expect(dialog.locator("g.node")).to_have_count(2, timeout=10000)
        page.keyboard.press("Escape")

        page.goto(f"{self.base_url}/synth/{chat['id']}", wait_until="domcontentloaded")
        page.get_by_role("button", name="Show as map").click(timeout=10000)
        expect(page.locator("lk-chat-panel lk-evidence-map g.node")).to_have_count(2, timeout=10000)
        page.get_by_role("button", name="Hide map").click()
        expect(page.locator("lk-chat-panel lk-evidence-map")).to_have_count(0)

        page.goto(f"{self.base_url}/knowledge/viz?viz=flow", wait_until="domcontentloaded")
        expect(page).to_have_url(f"{self.base_url}/synth?viz=flow", timeout=10000)
        page.get_by_role("button", name="Rename", exact=True).click(timeout=10000)
        page.get_by_label("New figure title").fill("Renamed graph")
        page.get_by_role("button", name="Save", exact=True).click()
        expect(page.get_by_role("heading", name="Renamed graph")).to_be_visible(timeout=10000)
        page.get_by_role("button", name="Delete…").click()
        page.get_by_role("button", name="Delete", exact=True).click()
        expect(page.get_by_text("to generate a figure")).to_be_visible(timeout=10000)
        self.assertIsNone(self.ws.db.conn.execute("SELECT 1 FROM visualizations").fetchone())
        page.goto(f"{self.base_url}/knowledge/claims?item={rq}", wait_until="domcontentloaded")
        expect(page.locator('aside[aria-label="Claim Inspector"]')).to_contain_text("Why does sleep help memory?", timeout=10000)
        expect(page.locator("lk-comparison")).to_have_count(0)
        errs[1][:] = [e for e in errs[1] if "404" not in e]  # the figure of a question that is gone
        self._assert_clean_browser(page, *errs)

    def test_desk_interactive_question_permission_and_settings_drawer(self) -> None:
        from playwright.sync_api import expect

        _, page, page_errors, console_errors, external_requests = self._open_authenticated_page()

        # 1. Interactive Question form (job started via the runner; Desk has no launcher)
        self.oc.ask = "question"
        self.oc.answer = "Scoped verification finished."
        self.app.state.runner.start_job(cmd="lint")

        expect(page.locator("div.waiting-strip")).to_contain_text("Agent waiting for input", timeout=15000)
        expect(page.locator('section.input-card')).to_contain_text("Which <b>scope</b>?", timeout=10000)
        # Ensure raw HTML in question prompt was NOT interpreted as bold tag!
        self.assertEqual(page.locator("section.input-card b").count(), 0)
        self._capture_moment(
            page,
            "desk_agent_waiting_question",
            "Desk interactive agent question prompt with waiting strip and option pills",
            [
                "Top waiting strip announcing 'Agent waiting for input'",
                "Input card displaying escaped literal text 'Which <b>scope</b>?', option pills, and 'Send answer' button",
            ],
        )

        page.locator("section.input-card button.pill", has_text="Narrow").click()
        page.locator("section.input-card button.primary", has_text="Send answer").click()
        expect(page.locator("div.waiting-strip")).to_have_count(0, timeout=15000)

        # 2. Interactive Permission prompt
        self.oc.ask = True
        self.oc.answer = "Permission-approved job finished."
        self.app.state.runner.start_job(cmd="lint")
        expect(page.locator("div.waiting-strip")).to_contain_text("Agent waiting for input", timeout=15000)
        expect(page.locator("section.input-card")).to_contain_text("Permission", timeout=10000)
        page.locator("section.input-card button.primary", has_text="Allow once").click()
        expect(page.locator("div.waiting-strip")).to_have_count(0, timeout=15000)

        # 3. Settings drawer: update workspace settings (no Jobs tab, no Extract mode)
        page.locator("aside.rail button.rail-btn", has_text="Settings").click()
        drawer = page.locator('aside.drawer[aria-label="Settings"]')
        expect(drawer).to_be_visible(timeout=10000)
        expect(drawer.locator("div.drawer-tabs")).to_have_count(0)
        expect(drawer.locator("div.job-card")).to_have_count(0)
        expect(drawer.locator("label.field-row", has_text="Extract mode")).to_have_count(0)
        primary_sel = drawer.locator("label.field-row", has_text="Primary LLM").first.locator("select")
        primary_sel.select_option("litellm/mock-strong")
        page.wait_for_timeout(300)
        self.assertEqual(self.app.state.runner.get_settings()["default_model"], "litellm/mock-strong")
        drawer.locator('button[aria-label="Close drawer"]').click()

        # Reopen Settings -> Primary LLM must remain selected (not reset to default)
        page.locator("aside.rail button.rail-btn", has_text="Settings").click()
        expect(drawer).to_be_visible(timeout=10000)
        expect(drawer.locator("label.field-row", has_text="Primary LLM").first.locator("select")).to_have_value(
            "litellm/mock-strong", timeout=10000
        )
        self._capture_moment(
            page,
            "settings_drawer",
            "Workspace Settings slide-over drawer open with Primary LLM selected",
            [
                "Settings drawer docked cleanly on the right with model selectors and close button",
                "Form controls aligned with readable labels and no clipping",
            ],
        )
        drawer.locator('button[aria-label="Close drawer"]').click()

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_hierarchical_coding_transcript_reader_and_matrix(self) -> None:
        from playwright.sync_api import expect
        from litkit.services import coding, ingest, knowledge, sources

        # Seed a speaker-annotated transcript and an AI-coded passage
        tr_file = self.tmp_path / "interview-p1.txt"
        tr_file.write_text(
            "I: How do night shifts affect sleep?\n"
            "P1: After three consecutive night shifts I cannot sleep past ten in the morning.\n\n"
            "I: What helps?\n"
            "P1: Swapping shifts with colleagues helps a lot.\n",
            encoding="utf-8",
        )
        st = sources.set_study_profile(self.ws, "Shift Study", {"setting": "Ward A"})
        tr = ingest.ingest_transcript(self.ws, tr_file, title="Interview P1", study_id=st["id"], actor="human")

        context, page, page_errors, console_errors, external_requests = self._open_authenticated_page()

        # 1. Navigate to top-level Coding view and create a codebook + 3-tier hierarchy
        page.locator('nav.rail-nav a[href="/coding"]').click()
        expect(page).to_have_url(f"{self.base_url}/coding", timeout=10000)
        expect(page.locator("h1").first).to_have_text("Coding", timeout=10000)

        page.locator("button", has_text="+ Codebook").click()
        page.locator('input[name="cbTitle"]').fill("Shift Interviews")
        page.locator('button[type="submit"]', has_text="Create Codebook").click()
        expect(page.locator("h2.cb-title")).to_have_text("Shift Interviews", timeout=10000)

        # Add Tier 1 -> Tier 2 -> Tier 3 leaf code
        page.locator("button", has_text="+ Tier 1 Category").click()
        page.locator('input[name="rootName"]').fill("Recovery")
        page.locator('button[type="submit"]', has_text="Add").click()
        expect(page.locator(".tree-row", has_text="Recovery")).to_be_visible(timeout=10000)

        page.locator("button", has_text="+ Tier 2 child").click()
        page.locator('input[name="childName"]').fill("Sleep Disruption")
        page.locator('button[type="submit"]', has_text="Add child").click()
        expect(page.locator(".tree-row", has_text="Sleep Disruption")).to_be_visible(timeout=10000)

        page.locator("button", has_text="+ Tier 3 child").click()
        page.locator('input[name="childName"]').fill("Morning waking")
        page.locator('button[type="submit"]', has_text="Add child").click()
        expect(page.locator(".tree-row", has_text="Morning waking")).to_be_visible(timeout=10000)

        # Simulate AI coding an unchecked passage on the Tier 3 leaf
        cb_data = coding.get_codebook(self.ws, "shift-interviews")
        leaf = next(n for n in cb_data["nodes"] if n["name"] == "Morning waking")
        ai_q = knowledge.add_quote(
            self.ws,
            tr["id"],
            "After three consecutive night shifts I cannot sleep past ten in the morning.",
            actor="agent",
            model="ollama/qwen",
        )
        coding.assign_code(self.ws, cb_data["id"], ai_q["id"], leaf["id"], note="AI coded", actor="agent", model="ollama/qwen")

        # Reload codebook view -> approve AI coding -> check Matrix view
        page.reload()
        expect(page.locator(".tree-row", has_text="Morning waking")).to_be_visible(timeout=10000)
        page.locator(".tree-row", has_text="Morning waking").click()
        expect(page.locator(".pass-card")).to_contain_text("cannot sleep past ten", timeout=10000)
        page.locator(".pass-card button.primary", has_text="Approve").click()
        expect(page.locator(".pass-card")).to_contain_text("Yours", timeout=10000)
        self._capture_moment(
            page,
            "coding_codebook_tree",
            "Coding workspace showing 3-tier codebook hierarchy and human-approved passage card",
            [
                "Codebook title 'Shift Interviews' with nested hierarchy Recovery > Sleep Disruption > Morning waking",
                "Approved passage card on the right showing 'Yours' ownership badge and verbatim transcript quote",
            ],
        )

        # Toggle Matrix view
        page.locator(".seg button", has_text="Matrix").click()
        expect(page.locator("table.matrix-table")).to_contain_text("Morning waking", timeout=10000)
        expect(page.locator("table.matrix-table button.cell-btn").first).to_have_text("1", timeout=10000)
        self._capture_moment(
            page,
            "coding_matrix",
            "Coding Matrix view showing code rows by source columns with passage count cell",
            [
                "Matrix segmented control active",
                "Matrix table showing 'Morning waking' row and clickable count cell '1' cleanly aligned",
            ],
        )

        # 2. Open Transcript in Sources Reader -> verify speaker badges & margin code pill + Codes tab
        page.locator('nav.rail-nav a[href="/sources"]').click()
        expect(page.locator("td", has_text="Shift Study")).to_be_visible(timeout=10000)
        page.locator("button.title-link", has_text="Interview P1").click()
        expect(page.locator(".speaker-pill", has_text="P1").first).to_be_visible(timeout=10000)
        expect(page.locator(".code-pill", has_text="Morning waking").first).to_be_visible(timeout=10000)

        # The study profile is shown and edited in the Profile tab, once for all its interviews
        page.locator('nav.panel-tabs button[role="tab"]', has_text="Profile").click()
        study = page.locator("section.study-profile")
        expect(study).to_contain_text("Ward A", timeout=10000)
        study.locator("button", has_text="Edit study").click()
        study.get_by_label("Population").fill("12 nurses on night shift")
        study.locator('button[type="submit"]').click()
        expect(study).to_contain_text("12 nurses on night shift", timeout=10000)
        self.assertEqual(sources.list_studies(self.ws)[0]["profile"], {"setting": "Ward A", "population": "12 nurses on night shift"})

        # Click margin code pill -> opens Codes companion tab
        page.locator(".code-pill", has_text="Morning waking").first.click()
        expect(page.locator(".panel-tabs button.active")).to_contain_text("Codes", timeout=10000)
        expect(page.locator(".code-path-lbl")).to_contain_text("Recovery › Sleep Disruption › Morning waking", timeout=10000)
        self._capture_moment(
            page,
            "transcript_reader_codes",
            "Transcript source reader with speaker pills, margin code pills, and Codes companion tab",
            [
                "Transcript lines on left with 'P1' speaker pill and 'Morning waking' margin code pill",
                "Codes tab active on right showing full hierarchical code path 'Recovery › Sleep Disruption › Morning waking'",
            ],
        )

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_notes_live_math_mermaid_refs_and_versions(self) -> None:
        from playwright.sync_api import expect

        pdf = _make_pdf(
            self.tmp_path / "scaling.pdf",
            ["Scaling Laws 2025", "Loss scales smoothly as a power law with parameters."],
        )
        paper = ingest.ingest_pdf(self.ws, pdf, title="Scaling Laws 2025", year=2025, actor="human")
        col = sources.upsert_collection(self.ws, "Core Scaling", "Foundational scaling papers", actor="human")
        sources.set_source_collections(self.ws, paper["id"], [col["name"]], actor="human")
        notes_chats.upsert_note(self.ws, "methods-note", title="Methods Sketch", body_md="Baseline formula: $\\alpha + \\beta = 1$.", actor="human")
        notes_chats.upsert_note(
            self.ws,
            "lab-notebook",
            title="Lab Notebook",
            body_md=(
                "# Overview\n\n"
                "See [[notes/methods-note|Methods Sketch]] and [[col:" + col["id"] + "|Core Scaling]].\n\n"
                "Inline math: $\\frac{1}{2} + \\alpha$.\n\n"
                "$$\n\\sum_{i=1}^{n} x_i\n$$\n\n"
                "```mermaid\nflowchart TD\n  A[Hypothesis] --> B[Experiment]\n```\n\n"
                "- [ ] Verify power law\n"
            ),
            actor="human",
        )

        _, page, page_errors, console_errors, external_requests = self._open_authenticated_page()
        page.goto(f"{self.base_url}/notes/lab-notebook", wait_until="domcontentloaded")

        # 1. Verify Live Preview renders MathML <math>, Mermaid <svg>, clickable wikilink pills (clean label without prefix), and task checkbox with ZERO CSP errors
        editor = page.locator("lk-note-editor .cm-content")
        expect(editor).to_be_visible(timeout=10000)
        expect(page.locator("lk-note-editor math").first).to_be_visible(timeout=10000)
        expect(page.locator("lk-note-editor .cm-lk-mermaid svg").first).to_be_visible(timeout=15000)
        col_chip = page.locator("lk-note-editor button.cm-lk-cite", has_text="Core Scaling").first
        expect(col_chip).to_be_visible(timeout=10000)
        self.assertEqual(col_chip.text_content().strip(), "Core Scaling")
        self._capture_moment(
            page,
            "note_live_math_mermaid",
            "Note Live Preview rendering MathML equations, Mermaid flowchart SVG, wikilink chips, and task checkbox",
            [
                "Live Preview note editor showing rendered MathML inline and display formulas (not raw broken LaTeX)",
                "Mermaid flowchart SVG ('Hypothesis' -> 'Experiment') visible and non-clipped",
                "Clickable 'Core Scaling' and 'Methods Sketch' wikilink pills rendered inline",
            ],
        )

        # Click collection chip -> Collection popup opens -> click paper -> Back returns to Collection
        col_chip.click()
        modal = page.locator('lk-cite-modal section.modal[role="dialog"]')
        expect(modal).to_be_visible(timeout=10000)
        expect(modal).to_contain_text("Core Scaling")
        modal.locator("button.entity-row", has_text="Scaling Laws 2025").click()
        expect(modal).to_contain_text("Scaling Laws 2025")
        modal.locator("button", has_text="← Back").click()
        expect(modal).to_contain_text("Foundational scaling papers")
        modal.locator('button[aria-label="Close modal"]').click()

        # Click note chip -> Note popup opens (with MathML rendered inside!)
        page.locator("lk-note-editor button.cm-lk-cite", has_text="Methods Sketch").first.click()
        expect(modal).to_be_visible(timeout=10000)
        expect(modal).to_contain_text("Methods Sketch")
        expect(modal.locator("math").first).to_be_visible(timeout=10000)
        modal.locator('button[aria-label="Close modal"]').click()

        # 2. Math Symbol Picker: search "approx" and insert
        page.locator("lk-note-editor button", has_text="∑ Symbols").click()
        picker = page.locator('lk-math-symbol-picker section[role="dialog"]')
        expect(picker).to_be_visible(timeout=10000)
        picker.locator('input[name="mathSearch"]').fill("approx")
        picker.locator("button.sym-tile", has_text="approximately equal").first.click()
        expect(picker).to_have_count(0, timeout=10000)

        # 3. Immediate auto-save persists edit without creating any unnamed version
        expect(page.locator(".autosave-pill")).to_contain_text("Saved", timeout=10000)
        expect(page.locator("button", has_text="Versions (0)")).to_be_visible(timeout=10000)

        # 4. Explicit named versioning + Unified/Split diff
        page.locator("button", has_text="Save version").click()
        ver_pop = page.locator("form.ver-popover")
        expect(ver_pop).to_be_visible(timeout=10000)
        ver_pop.locator('input[name="newVerName"]').fill("Draft 1")
        ver_pop.locator('textarea[name="newVerDesc"]').fill("Baseline equations and diagram")
        ver_pop.locator('button[type="submit"]').click()
        expect(page.locator("button", has_text="Versions (1)")).to_be_visible(timeout=10000)

        # Edit note after saving v1 -> auto-saves -> open Versions & verify diff
        editor.click()
        page.keyboard.press("End")
        page.keyboard.press("Enter")
        page.keyboard.insert_text("Added conclusion paragraph.")
        expect(page.locator(".autosave-pill")).to_contain_text("Saved", timeout=10000)

        page.locator("button", has_text="Versions (1)").click()
        ver_modal = page.locator('lk-note-versions-panel section[role="dialog"]')
        expect(ver_modal).to_be_visible(timeout=10000)
        expect(ver_modal).to_contain_text("Draft 1")
        expect(ver_modal).to_contain_text("Added conclusion paragraph.")
        ver_modal.locator('div[aria-label="Diff display mode"] button', has_text="Split").click()
        expect(ver_modal.locator(".split-table")).to_contain_text("Added conclusion paragraph.", timeout=10000)
        self._capture_moment(
            page,
            "note_versions_split_diff",
            "Note Versions modal in Split diff mode comparing 'Draft 1' against live draft",
            [
                "Versions modal centered with left version list ('Draft 1') and right Split diff table",
                "Added line 'Added conclusion paragraph.' clearly highlighted without horizontal clipping",
            ],
        )
        ver_modal.locator('button[aria-label="Close versions"]').click()

        # 5. Type [[collection: -> verify prefix filter popup appears without removed hint and inserts clean label
        editor.click()
        page.keyboard.press("End")
        page.keyboard.press("Enter")
        page.keyboard.type("[[collection:")
        ref_popup = page.locator(".ref-popup")
        expect(ref_popup).to_be_visible(timeout=10000)
        expect(ref_popup).not_to_contain_text("Prefix filters only")
        expect(ref_popup.locator("button.ref-row", has_text="Core Scaling")).to_be_visible(timeout=10000)
        page.keyboard.press("Enter")
        expect(ref_popup).to_have_count(0, timeout=10000)

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_papers_delete_single_and_bulk_and_no_hide_upload_button(self) -> None:
        from playwright.sync_api import expect

        p1 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(self.tmp_path / "del-1.pdf", ["Paper One Title", "Alpha finding text for deletion test."]),
            title="Paper One Title",
            actor="human",
        )
        p2 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(self.tmp_path / "del-2.pdf", ["Paper Two Title", "Beta finding text for bulk delete."]),
            title="Paper Two Title",
            actor="human",
        )
        p3 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(self.tmp_path / "del-3.pdf", ["Paper Three Title", "Gamma finding text for bulk delete."]),
            title="Paper Three Title",
            actor="human",
        )
        q1 = knowledge.add_quote(self.ws, p1["id"], "Alpha finding text for deletion test.", page=1, actor="human")
        human_item = knowledge.create_item(self.ws, kind="finding", statement="Human finding kept by default", source_id=p1["id"], quote_ids=[q1["id"]], actor="human")
        ai_item = knowledge.create_item(self.ws, kind="finding", statement="AI finding deleted by default", source_id=p1["id"], quote_ids=[q1["id"]], actor="agent", model="litellm/mock-fast")

        _, page, page_errors, console_errors, external_requests = self._open_authenticated_page()
        page.locator('nav.rail-nav a[href="/sources"]').click()
        expect(page).to_have_url(f"{self.base_url}/sources", timeout=10000)

        # No "Hide Upload" button; upload dropzone is directly visible
        expect(page.locator("button", has_text="Hide Upload")).to_have_count(0)
        expect(page.locator("section.upload-strip")).to_be_visible(timeout=10000)

        # 1. Single-paper delete directly from Library row opens modal (no reader navigation)
        row1 = page.locator("tbody tr", has_text="Paper One Title")
        expect(row1).to_be_visible(timeout=10000)
        row1.locator("button", has_text="Delete").click()

        dialog = page.locator('section.modal-card[role="dialog"]')
        expect(dialog).to_be_visible(timeout=10000)
        expect(dialog).to_contain_text("Paper One Title")
        expect(dialog).to_contain_text("Human-owned items preserved by default: 1")
        dialog.locator("button.danger", has_text="Delete Source").click()
        expect(dialog).to_have_count(0, timeout=10000)
        expect(page.locator("tbody tr", has_text="Paper One Title")).to_have_count(0, timeout=10000)
        expect(page).to_have_url(f"{self.base_url}/sources", timeout=10000)

        # Human item survived; AI item and source were deleted
        self.assertIsNotNone(self.ws.db.conn.execute("SELECT id FROM items WHERE id = ?", (human_item["id"],)).fetchone())
        self.assertIsNone(self.ws.db.conn.execute("SELECT id FROM items WHERE id = ?", (ai_item["id"],)).fetchone())
        self.assertIsNone(self.ws.db.conn.execute("SELECT id FROM sources WHERE id = ?", (p1["id"],)).fetchone())

        # 2. Bulk delete remaining 2 papers via checkboxes + bulk bar Delete (2)
        page.locator('input[aria-label="Select all visible sources"]').check()
        bulk_del = page.locator(".bulk-bar button.danger", has_text="Delete (2)")
        expect(bulk_del).to_be_visible(timeout=10000)
        bulk_del.click()

        expect(dialog).to_be_visible(timeout=10000)
        expect(dialog).to_contain_text("Delete 2 Sources")
        expect(dialog).to_contain_text("Paper Two Title")
        expect(dialog).to_contain_text("Paper Three Title")
        dialog.locator("button.danger", has_text="Delete 2 Sources").click()
        expect(dialog).to_have_count(0, timeout=10000)
        expect(page.locator(".empty")).to_contain_text("Your library is empty", timeout=10000)
        self.assertEqual(sources.list_sources(self.ws, include_manuscripts=False), [])

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_notes_editor_modes_switch_isolation_versions_restore_highlights_and_projects(self) -> None:
        from playwright.sync_api import expect

        self.oc.answer = "Concise synthesis summary for note creation."
        pdf = _make_pdf(
            self.tmp_path / "notes-paper.pdf",
            ["Memory Consolidation 2025", "Deep sleep spindles correlated strongly with recall retention."],
        )
        paper = ingest.ingest_pdf(self.ws, pdf, title="Memory Consolidation 2025", year=2025, actor="human")
        col = sources.upsert_collection(self.ws, "Sleep Theory", "Core sleep papers", actor="human")
        sources.set_source_collections(self.ws, paper["id"], [col["name"]], actor="human")
        sources.add_annotation(
            self.ws,
            paper["id"],
            color="yellow",
            text="Deep sleep spindles correlated strongly with recall retention.",
            note="Check spindle frequency band",
            page=1,
            rects=[],
        )
        notes_chats.upsert_note(
            self.ws,
            "note-alpha",
            title="Alpha Note",
            body_md="# Alpha\n\n- [ ] Check spindle band\n\nOriginal alpha paragraph.\n",
            actor="human",
        )
        notes_chats.upsert_note(
            self.ws,
            "note-beta",
            title="Beta Note",
            body_md="# Beta\n\nSeparate beta paragraph.\n",
            actor="human",
        )

        _, page, page_errors, console_errors, external_requests = self._open_authenticated_page()
        page.goto(f"{self.base_url}/notes/note-alpha", wait_until="domcontentloaded")

        editor = page.locator("lk-note-editor .cm-content")
        expect(editor).to_be_visible(timeout=10000)

        # 1. Switch editor modes: Source -> Preview -> Live, and click interactive task checkbox
        mode_seg = page.locator('div[aria-label="Editor view mode"]')
        mode_seg.locator("button", has_text="Source").click()
        expect(editor).to_contain_text("- [ ] Check spindle band", timeout=10000)
        mode_seg.locator("button", has_text="Preview").click()
        expect(page.locator("article.preview-reading")).to_contain_text("Original alpha paragraph.", timeout=10000)
        mode_seg.locator("button", has_text="Live").click()

        # Edit Alpha Note and IMMEDIATELY switch to Beta Note -> unsaved edit must flush AND Cmd/Ctrl+Z must not bleed Alpha into Beta
        editor.click()
        page.keyboard.press("End")
        page.keyboard.press("Enter")
        page.keyboard.insert_text("Unsaved alpha edit before switch.")
        page.locator("aside.synth-rail button", has_text="Beta Note").click()
        expect(editor).to_contain_text("Separate beta paragraph.", timeout=10000)

        # Undo in Beta Note must NOT restore Alpha Note content!
        editor.click()
        page.keyboard.press("Control+z")
        page.wait_for_timeout(200)
        expect(editor).to_contain_text("Separate beta paragraph.", timeout=10000)
        expect(editor).not_to_contain_text("Original alpha paragraph.")

        # Verify Alpha's edit flushed cleanly to SQLite on switch
        alpha_saved = notes_chats.get_note(self.ws, "note-alpha")
        self.assertIn("Unsaved alpha edit before switch.", alpha_saved["body_md"])

        # 2. Switch back to Alpha -> save v1 -> edit -> Versions: Rename, Preview (To hidden), Restore (with pre-restore snapshot), Delete version
        page.locator("aside.synth-rail button", has_text="Alpha Note").click()
        expect(editor).to_contain_text("Unsaved alpha edit before switch.", timeout=10000)

        page.locator("button", has_text="Save version").click()
        ver_pop = page.locator("form.ver-popover")
        ver_pop.locator('input[name="newVerName"]').fill("Initial Snapshot")
        ver_pop.locator('button[type="submit"]').click()
        expect(page.locator("button", has_text="Versions (1)")).to_be_visible(timeout=10000)

        editor.click()
        page.keyboard.press("End")
        page.keyboard.press("Enter")
        page.keyboard.insert_text("Post-v1 temporary edit.")
        expect(page.locator(".autosave-pill")).to_contain_text("Saved", timeout=10000)

        page.locator("button", has_text="Versions (1)").click()
        ver_modal = page.locator('lk-note-versions-panel section[role="dialog"]')
        expect(ver_modal).to_be_visible(timeout=10000)

        # Rename v1
        ver_modal.locator(".ver-item button", has_text="Rename").first.click()
        ver_modal.locator('input[name="editVerName"]').fill("Baseline v1")
        ver_modal.locator('form.edit-ver-form button[type="submit"]').click()
        expect(ver_modal.locator(".ver-name", has_text="Baseline v1")).to_be_visible(timeout=10000)

        # Preview mode hides the "To" dropdown
        ver_modal.locator('div[aria-label="Diff display mode"] button', has_text="Preview").click()
        expect(ver_modal.locator('select[name="toSel"]')).to_have_count(0, timeout=10000)
        expect(ver_modal.locator("article.ver-preview")).to_contain_text("Original alpha paragraph.")

        # Restore v1 while saving current live draft as a named snapshot
        ver_modal.locator("button", has_text="Restore v1").click()
        expect(ver_modal.locator("form.restore-banner")).to_be_visible(timeout=10000)
        ver_modal.locator('input[name="saveBefore"]').check()
        ver_modal.locator('input[name="restoreSaveName"]').fill("Before Restore")
        ver_modal.locator('form.restore-banner button[type="submit"]').click()
        expect(ver_modal).to_have_count(0, timeout=10000)
        expect(page.locator("button", has_text="Versions (2)")).to_be_visible(timeout=10000)
        self.assertNotIn("Post-v1 temporary edit.", notes_chats.get_note(self.ws, "note-alpha")["body_md"])

        # Re-open Versions and delete the "Before Restore" snapshot
        page.locator("button", has_text="Versions (2)").click()
        expect(ver_modal).to_be_visible(timeout=10000)
        before_item = ver_modal.locator(".ver-item", has_text="Before Restore")
        before_item.locator("button", has_text="Delete").click()
        before_item.locator("button", has_text="Confirm").click()
        expect(ver_modal.locator(".ver-item")).to_have_count(1, timeout=10000)
        ver_modal.locator('button[aria-label="Close versions"]').click()

        # 3. Annotations sidebar pane shows our seeded annotation
        page.locator('div[aria-label="Workspace or Annotations"] button[role="tab"]', has_text="Annotations").click()
        expect(page.locator("lk-highlights-pane")).to_contain_text("Check spindle frequency band", timeout=10000)
        page.locator('div[aria-label="Workspace or Annotations"] button[role="tab"]', has_text="Workspace").click()

        # 4. Synth Projects CRUD + "+ New Note" from chat reply twice (verifies slug deduplication, no overwrite!)
        page.locator("aside.synth-rail button", has_text="+ Project").click()
        page.locator('input[name="npTitle"]').fill("Sleep Synthesis")
        page.locator("form.proj-create button.tiny-proj-pill", has_text="Sleep Theory").click()
        page.locator('form.proj-create button[type="submit"]').click()
        expect(page.locator(".proj-list button", has_text="Sleep Synthesis")).to_be_visible(timeout=10000)

        page.locator("aside.synth-rail button", has_text="+ Chat").click()
        composer = page.locator("lk-chat-panel textarea")
        expect(composer).to_be_visible(timeout=10000)
        composer.fill("Synthesize sleep spindle evidence.")
        page.locator("lk-chat-panel button", has_text="Send").click()
        asst = page.locator("lk-chat-panel article.msg.assistant:not(.streaming)")
        expect(asst).to_have_count(1, timeout=15000)

        for _ in range(2):
            asst.first.locator("button", has_text="+ New Note").click()
            form = page.locator('section[aria-label="Save reply as new note"]')
            expect(form).to_be_visible(timeout=10000)
            form.locator('button[type="submit"]', has_text="Create Note").click()
            expect(form).to_have_count(0, timeout=10000)
            page.locator('div[aria-label="Workspace view"] button', has_text="Chat").click()

        all_note_slugs = [n["slug"] for n in notes_chats.list_notes(self.ws)]
        self.assertGreaterEqual(len(all_note_slugs), 4, f"expected deduplicated notes, got {all_note_slugs}")

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_grading_mode_artifact_first_dossier_attachments_citations_rubrics_chat_and_export(self) -> None:
        from playwright.sync_api import expect

        self.oc.answer = "Dossier methodology aligns with the attached interview protocol."
        # Seed a library paper so citation scanning matches an in-library work AND flags an unmatched one
        lib_pdf = _make_pdf(
            self.tmp_path / "smith-2024.pdf",
            [
                "Adaptive Sleep Interventions",
                "Alice Smith and John Doe (2024)",
                "Adaptive schedules improved sleep latency by 28%.",
            ],
        )
        ingest.ingest_pdf(
            self.ws,
            lib_pdf,
            title="Adaptive Sleep Interventions",
            authors=["Alice Smith", "John Doe"],
            year=2024,
            actor="human",
        )

        # Prepare an interview artifact (.txt) and a manuscript body (.pdf) with citations + bibliography
        att_file = self.tmp_path / "interview-batch-1.txt"
        att_file.write_text(
            "I: Describe your thesis design.\n"
            "S1: We interviewed twelve clinicians across two wards.\n",
            encoding="utf-8",
        )
        ms_body_pdf = _make_pdf(
            self.tmp_path / "thesis-draft.pdf",
            [
                "Clinical Shift Scheduling Thesis",
                "1. Introduction",
                "Prior trials reported large latency gains (Smith & Doe, 2024).",
                "Unverified secondary claims also appear (Ghost & Nobody, 2023).",
                "2. Methods",
                "We analyzed twelve qualitative interviews.",
                "References",
                "Smith, A., & Doe, J. (2024). Adaptive Sleep Interventions. Sleep Journal.",
                "Ghost, X., & Nobody, Y. (2023). Missing Paper Example. Unknown Press.",
            ],
        )

        _, page, page_errors, console_errors, external_requests = self._open_authenticated_page()

        # 1. Switch to Grading Mode -> Rubrics -> seed Exposée preset + delete a custom rubric with inline confirmation
        page.locator('.mode-switch button[role="tab"]', has_text="Grading").click()
        page.locator("aside.rail a", has_text="Rubrics").click()
        page.locator("button", has_text="+ Exposée preset").click()
        expect(page.locator("h2", has_text="Exposée")).to_be_visible(timeout=10000)

        page.locator("button.primary", has_text="+ Custom Rubric").click()
        page.locator('input[name="rbTitle"]').fill("Disposable Rubric")
        page.locator('input[name="rbScale"]').fill("Pass, Fail")
        page.locator('textarea[name="rbCrit"]').fill("scope: Clear scope")
        page.locator('button[type="submit"]', has_text="Save Rubric").click()
        disposable_card = page.locator("section.card", has_text="Disposable Rubric")
        expect(disposable_card).to_be_visible(timeout=10000)
        disposable_card.locator("button", has_text="Delete").click()
        disposable_card.locator("button", has_text="Confirm delete").click()
        expect(page.locator("section.card", has_text="Disposable Rubric")).to_have_count(0, timeout=10000)

        # 2. Create an artifact-first dossier (NO manuscript body yet!)
        page.locator("aside.rail a", has_text="Dossiers").click()
        page.locator("button.primary", has_text="+ New Dossier").click()
        page.locator('input[name="dTitle"]').fill("Jane Doe — Artifacts & Draft")
        page.locator('select[name="dType"]').select_option("artifacts")
        page.locator('input[name="dDraft"]').fill("v1")
        page.locator('button[type="submit"]', has_text="Create Dossier").click()

        expect(page.locator(".tb-title", has_text="Jane Doe — Artifacts & Draft")).to_be_visible(timeout=10000)
        expect(page.locator(".doc-strip")).to_contain_text("No manuscript yet", timeout=10000)

        # 3. Attach interview transcript and inspect it in the shared SourceViewer
        page.locator("button", has_text="+ Attach Material").click()
        page.locator('select[name="attKind"]').select_option("transcript")
        page.locator('input[name="attTitle"]').fill("Ward Interviews")
        page.locator("section.attach-drawer input[type='file']").set_input_files(str(att_file))
        expect(page.locator(".doc-strip button.pill", has_text="Ward Interviews")).to_be_visible(timeout=15000)
        expect(page.locator("lk-source-viewer")).to_contain_text("twelve clinicians across two wards", timeout=10000)

        # 4. Upload manuscript body PDF -> Main Document appears -> Citations tab scans matched & unmatched refs
        page.locator("header.reader-toolbar input[type='file']").set_input_files(str(ms_body_pdf))
        expect(page.locator(".doc-strip button.pill", has_text="Main Document")).to_be_visible(timeout=15000)

        page.locator('.panel-tabs button[role="tab"]', has_text="Citations").click()
        page.locator("button", has_text="Rescan").click()
        expect(page.locator("article.cit-card")).to_have_count(2, timeout=10000)
        expect(page.locator("aside.reader-right")).to_contain_text("Smith", timeout=10000)
        expect(page.locator("aside.reader-right")).to_contain_text("Ghost", timeout=10000)

        # Selective sampling preset: All in library selects only matched Smith & Doe occurrence
        page.locator(".preset-row button", has_text="All in library").click()
        expect(page.locator("aside.reader-right")).to_contain_text("1 selected", timeout=10000)
        self._capture_moment(
            page,
            "grading_dossier_citations",
            "Grading Dossier with document strip, Main Document PDF, and Citations tab showing matched/unmatched refs",
            [
                "Document strip displaying 'Main Document' and 'Ward Interviews' pills",
                "Citations tab showing two citation cards (Smith and Ghost) with '1 selected' sampling counter",
            ],
        )

        # 5. Grade tab: bind Exposée rubric, save 1 mark, save Overall Grade & comment
        page.locator('.panel-tabs button[role="tab"]', has_text="Grade").click()
        page.locator('select[name="selRub"]').select_option(index=1)
        first_row = page.locator(".rubric-row").first
        expect(first_row).to_be_visible(timeout=10000)
        first_row.locator("select").select_option(index=1)
        first_row.locator('input[type="text"]').fill("Well-scoped research question")
        first_row.locator("button", has_text="Save").click()

        page.locator('input[name="oGrade"]').fill("1.7")
        page.locator('textarea[name="oComment"]').fill("Strong empirical grounding; verify Ghost 2023 citation.")
        page.locator("button", has_text="Save Grade").click()
        expect(page.locator(".ok-chip", has_text="Grade: 1.7")).to_be_visible(timeout=10000)
        self._capture_moment(
            page,
            "grading_dossier_rubric_grade",
            "Grading Dossier Grade tab with rubric scoring rows and saved overall grade chip",
            [
                "Grade tab active with rubric criteria selector and comment field",
                "Saved overall grade chip 'Grade: 1.7' clearly visible without overlap",
            ],
        )

        # 6. Grading Chat (manuscript-chat) + unified Chat options, active indicators & Model separation + turn
        page.locator('.panel-tabs button[role="tab"]', has_text="Chat").click()
        expect(page.locator("lk-chat-panel textarea")).to_be_visible(timeout=15000)
        page.locator("lk-chat-panel button.model-trigger").click()
        ms_model_pop = page.locator('lk-chat-panel div.model-popover[aria-label="Model & thinking"]')
        expect(ms_model_pop).to_be_visible(timeout=10000)
        expect(ms_model_pop.locator("label", has_text="Search library")).to_have_count(0)
        ms_model_pop.locator('button[aria-label="Close"]').click()

        page.locator("lk-chat-panel button.options-trigger").click()
        opts_pop = page.locator('lk-chat-panel div.options-popover[aria-label="Chat options"]')
        expect(opts_pop).to_be_visible(timeout=10000)
        opts_pop.locator("label", has_text="Search library").locator('input[type="checkbox"]').check()
        opts_pop.locator("label", has_text="Allow annotations").locator('input[type="checkbox"]').check()
        opts_pop.locator('button[aria-label="Close"]').click()
        ms_active_bar = page.locator('lk-chat-panel div.active-options-bar[aria-label="Active chat options"]')
        expect(ms_active_bar).to_contain_text("Library: All", timeout=5000)
        expect(ms_active_bar).to_contain_text("Annotations & Review Notes on", timeout=5000)
        ms_active_bar.locator('button[aria-label="Disable AI annotations & review notes"]').click()
        expect(ms_active_bar).not_to_contain_text("Annotations & Review Notes on", timeout=5000)

        page.locator("lk-chat-panel textarea").fill("Check alignment between the methods and attached interviews.")
        page.locator("lk-chat-panel button", has_text="Send").click()
        expect(page.locator("lk-chat-panel article.msg.assistant:not(.streaming)").first).to_contain_text(
            "Dossier methodology aligns with the attached interview protocol.",
            timeout=15000,
        )

        # 7. Download Markdown grading report via browser download
        page.locator("header.reader-toolbar lk-export-menu button.export-trigger").click()
        with page.expect_download(timeout=15000) as rep_dl:
            page.locator("header.reader-toolbar lk-export-menu a.menu-item", has_text="Download .md").click()
        rep_path = self.tmp_path / rep_dl.value.suggested_filename
        rep_dl.value.save_as(str(rep_path))
        rep_md = rep_path.read_text(encoding="utf-8")
        self.assertIn("1.7", rep_md)
        self.assertIn("Strong empirical grounding", rep_md)

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_hierarchical_coding_interactive_reader_migration_merge_edit_and_export(self) -> None:
        from playwright.sync_api import expect
        from litkit.services import coding

        tr_file = self.tmp_path / "ward-coding.txt"
        tr_file.write_text(
            "I: How do handovers work?\n"
            "P2: Digital checklists reduce missed medication details during evening handovers.\n"
            "P2: Verbal overlap still helps clarify urgent patient risks.\n",
            encoding="utf-8",
        )
        tr = ingest.ingest_transcript(self.ws, tr_file, title="Ward Handover Transcript", actor="human")

        _, page, page_errors, console_errors, external_requests = self._open_authenticated_page()

        # 1. Create codebook, test inline Edit Codebook (PATCH), and build Tier 1 -> Tier 2 leaf
        page.locator('nav.rail-nav a[href="/coding"]').click()
        expect(page).to_have_url(f"{self.base_url}/coding", timeout=10000)

        page.locator("button", has_text="+ Codebook").click()
        page.locator('input[name="cbTitle"]').fill("Handover Study")
        page.locator('button[type="submit"]', has_text="Create Codebook").click()
        expect(page.locator("h2.cb-title")).to_have_text("Handover Study", timeout=10000)

        page.locator("header.cb-header button", has_text="Edit").click()
        page.locator('input[name="editCbTitle"]').fill("Handover Practices")
        page.locator('textarea[name="editCbDesc"]').fill("Qualitative coding of ward handovers")
        page.locator('header.cb-header form button[type="submit"]').click()
        expect(page.locator("h2.cb-title")).to_have_text("Handover Practices", timeout=10000)

        page.locator("button", has_text="+ Tier 1 Category").click()
        page.locator('input[name="rootName"]').fill("Communication")
        page.locator('button[type="submit"]', has_text="Add").click()
        expect(page.locator(".tree-row", has_text="Communication")).to_be_visible(timeout=10000)

        page.locator("button", has_text="+ Tier 2 child").click()
        page.locator('input[name="childName"]').fill("Handover Tools")
        page.locator('button[type="submit"]', has_text="Add child").click()
        expect(page.locator(".tree-row", has_text="Handover Tools")).to_be_visible(timeout=10000)

        # 2. Interactive coding in Sources Reader: verify disjoint Auto-code vs Auto-note + code a transcript passage via + Code
        page.locator('nav.rail-nav a[href="/sources"]').click()
        page.locator("button.title-link", has_text="Ward Handover Transcript").click()
        expect(page.locator("lk-source-viewer")).to_contain_text("Digital checklists reduce missed medication details", timeout=10000)

        auto_note_btn = page.locator("lk-source-viewer .selection-bar button", has_text="Auto-note")
        auto_code_btn = page.locator("lk-source-viewer .selection-bar button", has_text="Auto-code")
        auto_off_btn = page.locator("lk-source-viewer .selection-bar button", has_text="Off")
        expect(auto_note_btn).to_have_attribute("aria-checked", "true")
        auto_code_btn.click()
        expect(auto_code_btn).to_have_attribute("aria-checked", "true")
        expect(auto_note_btn).to_have_attribute("aria-checked", "false")

        # Select line 2 in the transcript viewer with Auto-code active -> opens Assign passage popover directly!
        page.evaluate(
            """() => {
              const rows = Array.from(document.querySelectorAll('.text-line'));
              const target = rows.find(r => (r.textContent || '').includes('Digital checklists reduce missed medication details'));
              const txtEl = target?.querySelector('.line-body') || target;
              if (!txtEl) throw new Error('transcript line not found');
              const range = document.createRange();
              range.selectNodeContents(txtEl);
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
              txtEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            }"""
        )
        code_pop = page.locator('section.code-draft-popover[aria-label="Assign passage to codebook"]')
        expect(code_pop).to_be_visible(timeout=10000)
        code_pop.locator('input[name="cdNote"]').fill("Coded interactively via Auto-code")
        code_pop.locator("button.primary", has_text="Assign Code").click()
        expect(code_pop).to_have_count(0, timeout=10000)
        expect(page.locator(".code-pill", has_text="Handover Tools").first).to_be_visible(timeout=10000)
        auto_off_btn.click()
        expect(auto_code_btn).to_have_attribute("aria-checked", "false")

        # 3. Return to /coding -> add Tier 3 child under coded Tier 2 leaf with migrate_parent_quotes -> quotes migrate to Tier 3!
        page.locator('nav.rail-nav a[href="/coding"]').click()
        page.locator(".tree-row", has_text="Handover Tools").click()
        expect(page.locator(".pass-card")).to_contain_text("Digital checklists reduce missed medication", timeout=10000)

        page.locator("button", has_text="+ Tier 3 child").click()
        page.locator('input[name="childName"]').fill("Digital Checklists")
        mig_chk = page.locator('input[name="migQuotes"]')
        expect(mig_chk).to_be_visible(timeout=10000)
        mig_chk.check()
        page.locator('button[type="submit"]', has_text="Add child").click()
        expect(page.locator(".tree-row", has_text="Digital Checklists")).to_be_visible(timeout=10000)
        expect(page.locator(".pass-card")).to_contain_text("Digital checklists reduce missed medication", timeout=10000)

        # Add sibling Tier 3 leaf "Verbal Briefings" and merge "Digital Checklists" -> "Verbal Briefings"
        page.locator(".tree-row", has_text="Handover Tools").click()
        page.locator("button", has_text="+ Tier 3 child").click()
        page.locator('input[name="childName"]').fill("Verbal Briefings")
        page.locator('button[type="submit"]', has_text="Add child").click()
        expect(page.locator(".tree-row", has_text="Verbal Briefings")).to_be_visible(timeout=10000)

        page.locator(".tree-row", has_text="Digital Checklists").click()
        page.locator("button", has_text="Merge…").click()
        cb_now = coding.get_codebook(self.ws, "handover-study")
        verbal_node = next(n for n in cb_now["nodes"] if n["name"] == "Verbal Briefings")
        page.locator('select[name="mergeTgt"]').select_option(verbal_node["id"])
        page.locator('form button[type="submit"]', has_text="Merge").click()
        expect(page.locator(".tree-row", has_text="Digital Checklists")).to_have_count(0, timeout=10000)
        expect(page.locator(".pass-card")).to_contain_text("Digital checklists reduce missed medication", timeout=10000)

        # 4. Export codebook Markdown via browser download
        page.locator("header.cb-header lk-export-menu button.export-trigger").click()
        with page.expect_download(timeout=15000) as cb_dl:
            page.locator("header.cb-header lk-export-menu a.menu-item", has_text="Download .md").click()
        cb_path = self.tmp_path / cb_dl.value.suggested_filename
        cb_dl.value.save_as(str(cb_path))
        cb_md = cb_path.read_text(encoding="utf-8")
        self.assertIn("Handover Practices", cb_md)
        self.assertIn("Verbal Briefings", cb_md)
        self.assertIn("Digital checklists reduce missed medication", cb_md)

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_collections_tree_desk_extractions_knowledge_filters_and_settings_search_tuning(self) -> None:
        from playwright.sync_api import expect

        p1 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(self.tmp_path / "col-p1.pdf", ["Alpha Retrieval Paper", "Alpha achieved 91% recall on benchmark A."]),
            title="Alpha Retrieval Paper",
            year=2025,
            actor="human",
        )
        p2 = ingest.ingest_pdf(
            self.ws,
            _make_pdf(self.tmp_path / "col-p2.pdf", ["Beta Vision Paper", "Beta achieved 84% accuracy on benchmark B."]),
            title="Beta Vision Paper",
            year=2024,
            actor="human",
        )
        # Seed an RQ answered by BOTH p1 and p2 to verify unidirectional Knowledge scope filtering (no cross-source leak!)
        rq = knowledge.create_item(self.ws, kind="question", statement="How well do models generalize?", actor="human")
        q1 = knowledge.add_quote(self.ws, p1["id"], "Alpha achieved 91% recall on benchmark A.", page=1, actor="agent", model="litellm/mock-fast")
        f1 = knowledge.create_item(
            self.ws, kind="finding", statement="Alpha reached 91% recall.", source_id=p1["id"], quote_ids=[q1["id"]], actor="agent", model="litellm/mock-fast"
        )
        sources.set_profile_field(self.ws, p1["id"], "design", "Benchmark evaluation", quote_id=q1["id"], actor="agent", model="litellm/mock-fast")
        q2 = knowledge.add_quote(self.ws, p2["id"], "Beta achieved 84% accuracy on benchmark B.", page=1, actor="human")
        f2 = knowledge.create_item(
            self.ws, kind="finding", statement="Beta reached 84% accuracy.", source_id=p2["id"], quote_ids=[q2["id"]], actor="human"
        )
        knowledge.link_items(self.ws, f1["id"], "answers", rq["id"], actor="human")
        knowledge.link_items(self.ws, f2["id"], "answers", rq["id"], actor="human")

        _, page, page_errors, console_errors, external_requests = self._open_authenticated_page()

        # 1. Hierarchical Collections: create parent & child sub-collection, assign Alpha to child, test Unassigned sources & delete child
        page.locator('nav.rail-nav a[href="/collections"]').click()
        expect(page).to_have_url(f"{self.base_url}/collections", timeout=10000)

        page.locator("aside.col-sidebar button", has_text="+ New").click()
        page.locator('input[name="cNewName"]').fill("Retrieval")
        page.locator('aside.col-sidebar form button[type="submit"]').click()
        expect(page.locator('div[role="tree"]', has_text="Retrieval")).to_be_visible(timeout=10000)

        page.locator("aside.col-sidebar button", has_text="+ New").click()
        page.locator('input[name="cNewName"]').fill("Dense Search")
        page.locator('select[name="cNewParent"]').select_option(label="Retrieval")
        page.locator('aside.col-sidebar form button[type="submit"]').click()
        expect(page.locator('div[role="tree"]', has_text="Dense Search")).to_be_visible(timeout=10000)

        # Assign Alpha Retrieval Paper to Retrieval via backend or UI, then click Unassigned sources -> must stay on Unassigned (not bounce back!)
        sources.set_source_collections(self.ws, p1["id"], ["Retrieval"], actor="human")
        page.locator('div[role="tree"] button', has_text="Retrieval").first.click()
        expect(page).to_have_url(re.compile(rf"^{re.escape(self.base_url)}/collections/"), timeout=10000)
        expect(page.locator("main.col-main")).to_contain_text("Alpha Retrieval Paper", timeout=10000)
        self._capture_moment(
            page,
            "collections_tree",
            "Hierarchical Collections tree sidebar with selected 'Retrieval' collection detail",
            [
                "Left collection tree showing 'Retrieval' parent and nested 'Dense Search' child",
                "Main pane displaying 'Retrieval' collection details and assigned 'Alpha Retrieval Paper'",
            ],
        )

        page.locator("aside.col-sidebar button", has_text="Unassigned").click()
        expect(page).to_have_url(re.compile(rf"^{re.escape(self.base_url)}/collections(?:\?view=unassigned)?$"), timeout=10000)
        expect(page.locator("main.col-main")).to_contain_text("Beta Vision Paper", timeout=10000)

        # Delete child sub-collection "Dense Search" -> navigates cleanly without 404
        page.locator('div[role="tree"] button', has_text="Dense Search").first.click()
        page.locator("main.col-main button", has_text="Delete").click()
        page.locator("main.col-main button.danger", has_text="Confirm").click()
        expect(page.locator('div[role="tree"]', has_text="Dense Search")).to_have_count(0, timeout=10000)

        # 2. Desk: a finding behind the user's own synthesis is due; the check view approves it by key
        knowledge.create_item(self.ws, kind="synthesized", statement="Dense retrieval wins.", supports=[f1["id"]], actor="human")
        page.locator('nav.rail-nav a[href="/desk"]').click()
        due = page.get_by_role("region", name="Your work rests on this")
        expect(due).to_contain_text("Dense retrieval wins.", timeout=10000)
        due.get_by_role("button", name="Check 1", exact=True).click()
        expect(page.locator(".check-right .statement")).to_have_text("Alpha reached 91% recall.", timeout=10000)
        page.keyboard.press("a")
        expect(page.locator(".done")).to_contain_text("1 approved", timeout=10000)
        page.locator(".done button").click()
        expect(page).to_have_url(f"{self.base_url}/desk", timeout=10000)
        expect(due).to_have_count(0, timeout=10000)
        self.assertEqual(knowledge.get_item(self.ws, f1["id"])["owner"], "human")

        # 3. Knowledge shared collection filter: filtering to Retrieval shows Alpha's claim and NOT Beta's (even though both answer the same RQ!)
        page.locator('nav.rail-nav a[href="/knowledge"]').click()
        scope_bar = page.locator('section.scope-bar[aria-label="Collection and metadata filters"]')
        scope_bar.locator("button.pill", has_text="Scope & Filters").click()
        scope_bar.locator("button.pill", has_text="Retrieval").click()
        expect(page.locator("table tbody")).to_contain_text("Alpha reached 91% recall.", timeout=10000)
        expect(page.locator("table tbody")).not_to_contain_text("Beta reached 84% accuracy.")

        # 4. Settings drawer: search balance presets & Reset defaults persist cleanly
        page.locator("aside.rail button.rail-btn", has_text="Settings").click()
        drawer = page.locator('aside.drawer[aria-label="Settings"]')
        expect(drawer).to_be_visible(timeout=10000)
        drawer.locator('div[aria-label="Search balance presets"] button', has_text="Lexical").click()
        page.wait_for_timeout(300)
        self.assertAlmostEqual(float(self.app.state.runner.get_settings()["search_semantic_weight"]), 0.0, places=2)
        drawer.locator("button", has_text="Reset defaults").click()
        page.wait_for_timeout(300)
        self.assertGreater(float(self.app.state.runner.get_settings()["search_semantic_weight"]), 0.0)
        drawer.locator('button[aria-label="Close drawer"]').click()

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_paper_chat_history_clickable_tables_no_note_on_select_and_full_width_editor(self) -> None:
        from playwright.sync_api import expect

        # 2-page PDF with Table 1 on page 2
        pdf_path = make_pdf(
            self.tmp_path / "multipage.pdf",
            [
                {
                    "items": [
                        (72, 72, "Multi-Page Study on Clinical Outcomes", 14, False),
                        (72, 108, "First page introductory paragraph for selection test.", 12, False),
                    ]
                },
                {"items": [(72, 72, "Table 1: Outcome summary across cohorts.", 12, False)]},
            ],
        )

        paper = ingest.ingest_pdf(self.ws, pdf_path, title="Multi-Page Study", actor="human")
        # Ensure a table figure row exists on page 2
        with self.ws.db.transaction(actor="human") as tx:
            if not tx.fetch_one("source_figures", {"source_id": paper["id"], "fig_id": "tab-1"}):
                tx.insert_row(
                    "source_figures",
                    {
                        "source_id": paper["id"],
                        "fig_id": "tab-1",
                        "kind": "table",
                        "label": "Table 1",
                        "page": 2,
                        "caption": "Outcome summary across cohorts.",
                        "image_path": None,
                        "table_md_path": None,
                        "ai_description": None,
                        "description_model": None,
                        "mentions_json": "[]",
                    },
                    {"source_id": paper["id"], "fig_id": "tab-1"},
                )

        # Seed two past paper chats
        ch1 = notes_chats.create_chat(self.ws, kind="reader", title="Reader: Multi-Page Study", source_id=paper["id"])
        notes_chats.append_chat_message(self.ws, ch1["id"], role="user", content="First question about cohorts")
        notes_chats.append_chat_message(self.ws, ch1["id"], role="assistant", content="First answer on page 2.")
        ch2 = notes_chats.create_chat(self.ws, kind="reader", title="Reader: Multi-Page Study", source_id=paper["id"])
        notes_chats.append_chat_message(self.ws, ch2["id"], role="user", content="Second thread question")
        notes_chats.append_chat_message(self.ws, ch2["id"], role="assistant", content="Second thread answer.")
        self.oc.answer = "Follow-up reply added to first thread."

        context, page, page_errors, console_errors, external_requests = self._open_authenticated_page()
        page.goto(f"{self.base_url}/sources/{paper['slug']}", wait_until="domcontentloaded")
        expect(page.locator("lk-source-viewer")).to_be_visible(timeout=10000)

        # 1. Switch to past paper chat in history dropdown and append a follow-up turn
        hist_btn = page.locator("button.reader-hist-btn")
        expect(hist_btn).to_contain_text("(2)", timeout=10000)
        hist_btn.click()
        hist_pop = page.locator("div.reader-hist-pop")
        expect(hist_pop).to_be_visible(timeout=10000)
        hist_pop.locator("button.reader-hist-select", has_text="First question about cohorts").click()
        expect(page.locator("lk-chat-panel")).to_contain_text("First answer on page 2.", timeout=10000)

        page.locator("lk-chat-panel textarea").fill("Adding to the first thread")
        page.locator("lk-chat-panel button", has_text="Send").click()
        expect(page.locator("lk-chat-panel")).to_contain_text("Follow-up reply added to first thread.", timeout=15000)

        # 2. Clicking the table card itself in Claims -> Figures & Tables jumps directly to page 2
        page.locator('nav.panel-tabs button[role="tab"]', has_text="Claims").click()
        tab_card = page.locator("button.fig-card-btn", has_text="Table 1")
        expect(tab_card).to_be_visible(timeout=10000)
        tab_card.click()
        expect(page.locator('input[aria-label="Current page"]')).to_have_value("2", timeout=10000)

        # 3. Selecting text in Text view must NOT offer "→ Note"
        page.locator('div[aria-label="View mode"] button', has_text="Text").click()
        expect(page.locator(".text-doc")).to_be_visible(timeout=10000)
        page.evaluate(
            """() => {
              const el = Array.from(document.querySelectorAll('.text-line .line-body'))
                .find((n) => (n.textContent || '').trim().length > 5);
              if (!el) return;
              const range = document.createRange();
              range.selectNodeContents(el);
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
              el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            }"""
        )
        expect(page.locator(".sel-actions")).to_be_visible(timeout=5000)
        expect(page.locator(".sel-actions button", has_text="Note")).to_have_count(0)

        # 4. Notes editor spans full available width (no 72ch max-width)
        notes_chats.upsert_note(self.ws, "wide-note", title="Wide Note", body_md="Full width test line.", actor="human")
        page.goto(f"{self.base_url}/notes/wide-note", wait_until="domcontentloaded")
        cm_content = page.locator("lk-note-editor .cm-content")
        expect(cm_content).to_be_visible(timeout=10000)
        max_w = cm_content.evaluate("el => getComputedStyle(el).maxWidth")
        self.assertEqual(max_w, "none")

        self._assert_clean_browser(page, page_errors, console_errors, external_requests)

    def test_extraction_aims_passages_and_objections(self) -> None:
        from playwright.sync_api import expect

        aim_text = "We ask whether spacing improves retention."
        result, side = "Spacing improved retention by 25 percent.", "Older learners dropped out more often."
        limit = "All participants came from one school."
        pdf = make_pdf(
            self.tmp_path / "spacing.pdf",
            [f"Spacing Study\n{aim_text}\n{result}\n{side}", limit],
        )
        src = ingest.ingest_pdf(self.ws, pdf, title="Spacing Study", slug="spacing", actor="human")
        sid = src["id"]
        agent = {"actor": "agent", "model": "m/1"}
        aim_q = knowledge.add_quote(self.ws, sid, aim_text, page=1, **agent)
        aim = sources.add_paper_rq(self.ws, sid, "Does spacing improve retention?", quote_id=aim_q["id"], **agent)

        def finding(text: str, aims: list[str]) -> str:
            q = knowledge.add_quote(self.ws, sid, text, page=1, **agent)
            return knowledge.create_item(self.ws, kind="finding", statement=text, source_id=sid, quote_ids=[q["id"]], paper_rq_ids=aims, **agent)["id"]

        main, extra = finding(result, [aim["id"]]), finding(side, [])
        knowledge.add_objection(self.ws, extra, "verifier", "The passage gives no numbers")

        _, page, *errors = self._open_authenticated_page()
        page.goto(f"{self.base_url}/sources/spacing", wait_until="domcontentloaded")
        panel = page.locator("aside.reader-right")
        panel.get_by_role("tab", name="Claims").click()
        aims = panel.locator("section.aims")
        expect(aims).to_contain_text("Does spacing improve retention?")
        expect(aims).to_contain_text(aim_text)
        card = panel.locator("article.claim-card", has_text=side)
        expect(card).to_contain_text("No paper aim linked")
        card.locator("select").select_option(aim["id"])
        expect(card).to_contain_text("Paper aim: Does spacing improve retention?")
        card.get_by_role("button", name="Remove link to this paper aim").click()
        expect(card).to_contain_text("No paper aim linked")
        self.assertEqual(knowledge.get_item(self.ws, extra)["owner"], "agent")
        expect(card.locator(".claim-objection")).to_contain_text("The passage gives no numbers")
        expect(card.get_by_role("button", name="Approve anyway")).to_be_visible()

        # Newly extracted passages appear without a reload; a click highlights the passage on its page
        knowledge.add_quote(self.ws, sid, limit, page=2, label="limitation", note="One school", **agent)
        passages = panel.locator(".passages")
        expect(passages).to_contain_text("Limitations (1)", timeout=10000)
        passages.locator("button.claim-quote").click()
        expect(page.locator('img[src*="/page/2.png?q="]')).to_be_in_viewport(ratio=0.3, timeout=10000)

        # A critique of the finding's passage shows beside the finding; a single passage can be approved
        knowledge.add_quote(self.ws, sid, side, page=1, label="critique", note="Drop-out is not defined", **agent)
        expect(card.locator(".critique")).to_contain_text("Critique (AI): Drop-out is not defined", timeout=10000)
        expect(passages).to_contain_text("Critique (1)")
        passages.get_by_role("button", name="✓ Approve").first.click()
        expect(passages.get_by_role("button", name="✓ Approve")).to_have_count(1, timeout=10000)

        # A method shows beside the paper and is one entry in Knowledge, where it can be renamed and merged
        made = [methods.add_method(self.ws, sid, knowledge.add_quote(self.ws, sid, side, page=1, **agent)["id"], name, new=True, **agent) for name in ("Spacing", "Spaced practice")]
        expect(panel.locator(".methods")).to_contain_text("Methods (2)", timeout=10000)
        other = self._open_authenticated_page()[1]
        other.goto(f"{self.base_url}/knowledge/methods", wait_until="domcontentloaded")
        row = other.locator("article.method", has=other.get_by_role("heading", name="Spaced practice", exact=True))
        row.get_by_role("button", name="Edit").click()
        row.get_by_label("Other names, separated by commas").fill("Distributed practice")
        row.get_by_role("button", name="Save").click()
        expect(row).to_contain_text("also Distributed practice", timeout=10000)
        row.get_by_role("button", name="Merge…").click()
        row.locator('select[name="minto"]').select_option(made[0]["id"])
        row.get_by_role("button", name="Merge", exact=True).click()
        expect(other.locator("article.method")).to_have_count(1, timeout=10000)
        expect(other.locator("article.method")).to_contain_text("also Spaced practice, Distributed practice")
        expect(other.locator("article.method")).to_contain_text("1 paper")
        other.close()

        # What to read next: from the reference list of the paper, reached from Sources
        raw = self.ws.source_dir(sid, "paper") / "raw.md"
        raw.write_text(raw.read_text() + "\n\n# References\n\nKim, S. (2023). Kernel attention for parsing. Proc. UIST, 1-12.")
        other = self._open_authenticated_page()[1]
        other.goto(f"{self.base_url}/sources", wait_until="domcontentloaded")
        other.get_by_role("link", name="What to read next").click()
        expect(other.locator("li.work")).to_contain_text("Kernel attention for parsing", timeout=10000)
        expect(other.locator("li.work")).to_contain_text("Cited by 1 paper: ")
        other.close()

        # Extract starts lean (paper_rqs, findings, limitations, critique), always names what it extracts
        panel.get_by_role("button", name="Extract…").click()
        pop = page.locator(".extract-pop")
        expect(pop.locator('.extract-checks input:checked')).to_have_count(4)

        # Changed ticks can be kept as the default, and are there again after a reload
        other = self._open_authenticated_page()[1]
        extract, keep = other.locator(".extract-pop"), other.get_by_role("button", name="Make this my default")
        for ticked in (4, 5):
            other.goto(f"{self.base_url}/sources/spacing", wait_until="domcontentloaded")
            other.get_by_role("button", name="Extract…").click()
            expect(extract.locator(".extract-checks input:checked")).to_have_count(ticked, timeout=10000)
            expect(keep).to_have_count(0)
            if ticked == 4:
                extract.get_by_label("Methods").check()
                keep.click()
                expect(keep).to_have_count(0, timeout=10000)
        self.assertEqual(self.ws.get_settings()["extract_defaults"], ["paper_rqs", "findings", "limitations", "methods", "critique"])
        other.close()

        # For a question: a new one is saved and named in the job
        pop.get_by_label("For a question").check()
        expect(pop.get_by_role("button", name="Run")).to_be_disabled()
        pop.get_by_label("New question").fill("Who drops out?")
        pop.get_by_role("button", name="Run").click()
        expect(pop).to_have_count(0, timeout=10000)
        rq = knowledge.list_items(self.ws, kind="question")[0]
        self.assertEqual((rq["statement"], rq["owner"]), ("Who drops out?", "human"))
        job = self.ws.db.conn.execute("SELECT cmd, args_text FROM jobs").fetchone()
        self.assertEqual(tuple(job), ("read", f"spacing --for {rq['id']}"))
        for fid in (extra, main):
            knowledge.link_items(self.ws, fid, "answers", rq["id"], **agent)
        sources.set_rq_coverage(self.ws, sid, rq["id"], "addressed", quote_ids=[aim_q["id"]], **agent)
        page.goto(f"{self.base_url}/knowledge/rqs", wait_until="domcontentloaded")
        expect(page).to_have_url(re.compile(r"/knowledge/claims\?kind=question"), timeout=10000)
        expect(page.locator("table tbody")).to_contain_text("Who drops out?", timeout=10000)

        # Before checking, Desk promotes the objected AI finding to "Claims to check" and summarizes remaining AI extractions
        page.goto(f"{self.base_url}/desk", wait_until="domcontentloaded")
        expect(page.get_by_role("region", name="Your work rests on this")).to_contain_text(
            "AI claims with open verification objections", timeout=10000
        )
        recent_sec = page.get_by_role("region", name="Recently extracted by AI")
        expect(recent_sec).to_contain_text("1 aim, 1 finding", timeout=10000)
        expect(recent_sec).to_contain_text("1 RQ assessment", timeout=10000)
        page.goto(f"{self.base_url}/sources/spacing", wait_until="domcontentloaded")

        # "Check 2" walks both claims: passage on its page, objection shown, approving over it is explicit
        panel.get_by_role("tab", name="Claims").click()
        panel.get_by_role("button", name="Check 2").click()
        view = page.locator(".check-right")
        for _ in range(2):
            statement = view.locator(".statement").inner_text(timeout=10000)
            expect(page.locator('img[src*="/page/1.png?q="]')).to_be_in_viewport(ratio=0.3, timeout=10000)
            if statement == side:
                expect(view.locator(".objection")).to_contain_text("The passage gives no numbers")
                view.get_by_role("button", name="Approve anyway").click()
            else:
                expect(view).to_contain_text("Does spacing improve retention?")
                page.keyboard.press("r")
                view.get_by_label("Reason for rejecting").fill("Wrong number")
                page.keyboard.press("Enter")
            expect(view.locator(".statement", has_text=statement)).to_have_count(0, timeout=10000)
        expect(page.locator(".done")).to_contain_text("1 approved · 1 rejected", timeout=10000)
        self.assertEqual(knowledge.get_item(self.ws, extra)["effective_check_state"], "checked")
        self.assertEqual(knowledge.get_item(self.ws, main)["check_note"], "Wrong number")
        page.locator(".done button").click()
        expect(page).to_have_url(f"{self.base_url}/sources/spacing", timeout=10000)

        # Approving an objected claim from a list opens the check view instead of settling it;
        # after checking/objecting, the paper is in "Your work rests on this" and no longer duplicated in "Recently extracted by AI" (BE-H1).
        knowledge.add_objection(self.ws, extra, "critic", "Not in the abstract", actor="agent")
        knowledge.update_item(self.ws, extra, {"scope_text": "adults"}, actor="human")
        page.goto(f"{self.base_url}/desk", wait_until="domcontentloaded")
        expect(page.get_by_role("region", name="Recently extracted by AI")).to_have_count(0, timeout=10000)
        page.get_by_role("region", name="Your work rests on this").get_by_role("button", name="Check 1", exact=True).click()
        expect(view.locator(".objection").first).to_contain_text("Not in the abstract", timeout=10000)
        self._assert_clean_browser(page, *errors)

    def test_reader_ctrl_f_esc_jumpback_scroll_bounds_split_drag_and_pdf_export(self) -> None:
        from playwright.sync_api import expect

        pdf_path = make_pdf(
            self.tmp_path / "multipage-reader.pdf",
            [
                {
                    "items": [
                        (
                            72,
                            100,
                            f"Page {pg_no} header: {'UNIQUE_TARGET_TOKEN' if pg_no == 4 else f'Filler content on page {pg_no}'}",
                            14,
                            False,
                        )
                    ]
                }
                for pg_no in range(1, 6)
            ],
        )

        src = ingest.ingest_pdf(self.ws, pdf_path, title="Reader UX Paper", slug="reader-ux", actor="human")
        words = ingest.get_page_words(self.ws, src["id"], 1)["words"]
        rect0 = [words[0][0], words[0][1], words[0][2], words[0][3]]
        # Seed 25 highlights so the Highlights tab overflows 100vh (regression test for .sr-only scroll leak)
        for idx in range(25):
            sources.add_annotation(
                self.ws,
                src["id"],
                page=1,
                rects=[rect0],
                text=f"Page highlight passage {idx}",
                color="yellow",
                note=f"Highlight note {idx}",
                actor="human",
            )

        ctx, page, *errors = self._open_authenticated_page()
        try:
            page.goto(f"{self.base_url}/sources/reader-ux", wait_until="domcontentloaded")
            page.wait_for_selector(".pdf-scroll", timeout=10000)
            page.wait_for_timeout(300)

            # 1. No empty scroll area below the reader even with 25 annotations in the Annotations tab
            page.get_by_role("tab", name=re.compile(r"^Annotations")).click()
            expect(page.locator(".ann-card")).to_have_count(25, timeout=10000)
            dims = page.evaluate(
                "() => ({ docH: document.documentElement.scrollHeight, winH: window.innerHeight })"
            )
            self.assertEqual(dims["docH"], dims["winH"])

            # 2. Ctrl+F opens search and immediately focuses the search input so typing works directly
            page.keyboard.press("Control+f")
            search_in = page.get_by_label("Search this document")
            expect(search_in).to_be_visible(timeout=5000)
            expect(search_in).to_be_focused(timeout=5000)
            page.keyboard.type("UNIQUE_TARGET_TOKEN")
            expect(search_in).to_have_value("UNIQUE_TARGET_TOKEN", timeout=5000)

            # 3. Stepping via Enter jumps to page 4; Esc without selecting a hit jumps back to page 1
            page.keyboard.press("Enter")
            page_in = page.get_by_label("Current page")
            expect(page_in).to_have_value("4", timeout=10000)
            page.keyboard.press("Escape")
            expect(search_in).to_have_count(0, timeout=5000)
            expect(page_in).to_have_value("1", timeout=5000)

            # 4. Clicking a hit in Results commits the selection so Esc stays on page 4
            page.keyboard.press("Control+f")
            expect(search_in).to_be_focused(timeout=5000)
            page.keyboard.type("UNIQUE_TARGET_TOKEN")
            hit_row = page.locator(".search-hit-row").first
            expect(hit_row).to_be_visible(timeout=10000)
            hit_row.click()
            expect(page_in).to_have_value("4", timeout=10000)
            page.keyboard.press("Escape")
            expect(search_in).to_have_count(0, timeout=5000)
            expect(page_in).to_have_value("4", timeout=5000)

            # 5. Dragging the split handle widens the PDF pane, and double-click resets it
            left_pane = page.locator(".reader-left")
            handle = page.locator(".split-handle")
            before_w = left_pane.bounding_box()["width"]
            hbox = handle.bounding_box()
            cx = hbox["x"] + hbox["width"] / 2
            cy = hbox["y"] + hbox["height"] / 2
            page.mouse.move(cx, cy)
            page.mouse.down()
            page.mouse.move(cx + 160, cy, steps=6)
            page.mouse.up()
            after_w = left_pane.bounding_box()["width"]
            self.assertGreater(after_w, before_w + 100)
            handle.dblclick()
            expect(handle).to_have_attribute("aria-valuenow", "60", timeout=5000)
            reset_w = left_pane.bounding_box()["width"]
            self.assertAlmostEqual(reset_w, before_w, delta=15)

            # 6. Export PDF button downloads a valid PDF with highlights & notes baked in
            with page.expect_download() as dl_info:
                page.get_by_role("link", name="Export PDF").click()
            dl = dl_info.value
            self.assertTrue(dl.suggested_filename.endswith(".pdf"))
            dl_file = self.tmp_path / "exported.pdf"
            dl.save_as(str(dl_file))
            p1_annots = read_pdf_annotations(dl_file)[0]
            self.assertEqual(len(p1_annots), 25)
            self.assertIn("Highlight note 0", {a["content"] for a in p1_annots})

            self._assert_clean_browser(page, *errors)
        finally:
            ctx.close()

    def test_global_search_modal_ctrl_shift_f_categories_context_active_only_and_navigation(self) -> None:
        from playwright.sync_api import expect

        # Multi-paragraph PDF so surrounding paragraphs (prev/next) are populated
        pdf_path = make_pdf(
            self.tmp_path / "hyperbolic-paper.pdf",
            [
                {
                    "items": [
                        (72, 72, "Opening context paragraph before the target discovery.", 11, False),
                        (72, 140, "Our hyperbolic curvature metric improves graph alignment by 19%.", 11, False),
                        (72, 210, "Closing follow-up paragraph discussing ablation stability.", 11, False),
                    ]
                }
            ],
        )

        paper = ingest.ingest_pdf(self.ws, pdf_path, kind="paper", title="Hyperbolic Graph Alignment", year=2025, actor="human")
        q = knowledge.add_quote(
            self.ws,
            paper["id"],
            "Our hyperbolic curvature metric improves graph alignment by 19%.",
            actor="human",
        )
        knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Hyperbolic curvature improves graph alignment by 19%.",
            source_id=paper["id"],
            quote_ids=[q["id"]],
            actor="human",
        )
        retracted_it = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Retracted hyperbolic claim that should hide under Active only.",
            source_id=paper["id"],
            quote_ids=[q["id"]],
            actor="human",
        )
        knowledge.retract_item(self.ws, retracted_it["id"], "superseded", actor="human")
        notes_chats.upsert_note(
            self.ws,
            "hyperbolic-synthesis",
            title="Hyperbolic Synthesis Note",
            body_md="Key takeaway about hyperbolic curvature across benchmarks.",
            actor="human",
        )
        # Isolated manuscript containing the same keyword — must NEVER appear in global search
        ms_pdf = _make_pdf(self.tmp_path / "secret-ms.pdf", ["Confidential hyperbolic manuscript secret text."])
        ingest.ingest_pdf(self.ws, ms_pdf, kind="manuscript", title="Secret Hyperbolic Manuscript", actor="human")

        ctx, page, *errors = self._open_authenticated_page()
        try:
            # Open Global Search Modal via Control+Shift+KeyF
            page.locator("main").click(position={"x": 10, "y": 10})
            page.keyboard.press("Control+Shift+KeyF")
            dlg = page.get_by_role("dialog", name="Global workspace search")
            expect(dlg).to_be_visible(timeout=5000)
            q_in = dlg.get_by_label("Search workspace")
            expect(q_in).to_be_focused(timeout=5000)
            q_in.fill("hyperbolic")
            page.keyboard.press("Enter")

            # Results populate across categories and never leak the confidential manuscript
            hits = dlg.locator(".gs-hit")
            expect(hits.first).to_be_visible(timeout=10000)
            expect(dlg).to_contain_text("Hyperbolic Graph Alignment", timeout=5000)
            expect(dlg).to_contain_text("Hyperbolic Synthesis Note", timeout=5000)
            expect(dlg).not_to_contain_text("Secret Hyperbolic Manuscript")
            self._capture_moment(
                page,
                "global_search_modal",
                "Global Workspace Search modal displaying categorized search hits for 'hyperbolic'",
                [
                    "Centered Global Search dialog with query 'hyperbolic', category tabs, and toggles",
                    "Search results listing 'Hyperbolic Graph Alignment' and 'Hyperbolic Synthesis Note' without leaking manuscript",
                ],
            )

            # Surrounding paragraphs toggle hides/shows Before/After context snippets
            ctx_box = dlg.get_by_label("Surrounding paragraphs")
            expect(ctx_box).to_be_checked()
            if dlg.locator(".gs-ctx").count() > 0:
                ctx_box.uncheck()
                expect(dlg.locator(".gs-ctx")).to_have_count(0, timeout=5000)
                ctx_box.check()

            # Active only toggle hides retracted claims
            active_box = dlg.get_by_label("Active only")
            expect(dlg).to_contain_text("Retracted hyperbolic claim", timeout=5000)
            active_box.check()
            expect(dlg).not_to_contain_text("Retracted hyperbolic claim", timeout=5000)
            active_box.uncheck()
            expect(dlg).to_contain_text("Retracted hyperbolic claim", timeout=5000)

            # Filter to Notes category and navigate directly to /notes/hyperbolic-synthesis
            dlg.get_by_role("tab", name=re.compile(r"^Notes\b")).click()
            expect(hits).to_have_count(1, timeout=5000)
            hits.first.click()
            expect(dlg).to_have_count(0, timeout=5000)
            expect(page).to_have_url(re.compile(r"/notes/hyperbolic-synthesis"), timeout=10000)

            # Re-open modal via Control+Shift+KeyF, filter to Passages, and jump directly via Reader ->
            page.keyboard.press("Control+Shift+KeyF")
            expect(dlg).to_be_visible(timeout=5000)
            dlg.get_by_role("tab", name=re.compile(r"^Passages\b")).click()
            expect(hits.first).to_be_visible(timeout=5000)
            hits.first.get_by_role("button", name="Reader →").click()
            expect(dlg).to_have_count(0, timeout=5000)
            expect(page).to_have_url(re.compile(rf"/sources/{re.escape(paper['slug'])}"), timeout=10000)

            self._assert_clean_browser(page, *errors)
        finally:
            ctx.close()

    def test_reading_list_ranking_collection_filter_and_auto_clear_on_ingest(self) -> None:
        from playwright.sync_api import expect

        c_parent = sources.upsert_collection(self.ws, "Foundations", actor="human")
        c_child = sources.upsert_collection(self.ws, "Neural", parent_id=c_parent["id"], actor="human")
        c_other = sources.upsert_collection(self.ws, "Unrelated", actor="human")

        def _seed_citing_paper(filename: str, title: str, body_line: str, ref_entry: str) -> dict:
            p = _make_pdf(self.tmp_path / filename, [title, body_line])
            src = ingest.ingest_pdf(self.ws, p, kind="paper", title=title, year=2024, actor="human")
            raw_md = self.ws.source_dir(src["id"], "paper") / "raw.md"
            raw_md.write_text(raw_md.read_text(encoding="utf-8") + f"\n\n# References\n\n{ref_entry}\n", encoding="utf-8")
            return src

        ref_landmark = "Doe, J. (2021). Landmark Missing Study on Graphs. Journal of AI, 1, 1-10. https://doi.org/10.1234/landmark-2021"
        ref_side = "Roe, A. (2022). Side Missing Study on Biology. BioJournal, 2, 11-20. https://doi.org/10.1234/side-2022"
        s1 = _seed_citing_paper("rl-p1.pdf", "Paper One", "Introduction discussing prior work.", ref_landmark)
        s2 = _seed_citing_paper("rl-p2.pdf", "Paper Two", "We build on Doe (2021).", ref_landmark)
        s3 = _seed_citing_paper("rl-p3.pdf", "Paper Three", "Background notes.", ref_side)
        sources.set_source_collections(self.ws, s1["id"], [c_parent["id"]], actor="human")
        sources.set_source_collections(self.ws, s2["id"], [c_child["id"]], actor="human")
        sources.set_source_collections(self.ws, s3["id"], [c_other["id"]], actor="human")

        ctx, page, *errors = self._open_authenticated_page()
        try:
            page.goto(f"{self.base_url}/reading-list", wait_until="domcontentloaded")
            expect(page.get_by_role("heading", name="What to read next")).to_be_visible(timeout=10000)

            cards = page.locator("li.work")
            expect(cards).to_have_count(2, timeout=10000)
            # Ranked by citation count: Landmark Missing Study (2 papers) first
            expect(cards.nth(0)).to_contain_text("Landmark Missing Study on Graphs")
            expect(cards.nth(0)).to_contain_text("Cited by 2 papers")
            expect(cards.nth(1)).to_contain_text("Side Missing Study on Biology")
            expect(cards.nth(1)).to_contain_text("Cited by 1 paper")
            self._capture_moment(
                page,
                "reading_list",
                "What to read next reading list ranked by citation count across library papers",
                [
                    "Heading 'What to read next' and collection filter dropdown",
                    "Two ranked work cards with 'Landmark Missing Study on Graphs' (Cited by 2 papers) first",
                ],
            )

            # Filter by parent collection -> includes child sub-collection paper, hides Unrelated
            col_select = page.locator("select")
            col_select.select_option(c_parent["id"])
            expect(cards).to_have_count(1, timeout=10000)
            expect(cards.first).to_contain_text("Landmark Missing Study on Graphs")
            expect(cards.first).to_contain_text("Cited by 2 papers")

            # Ingest the cited paper with matching DOI -> automatically leaves the reading list
            landmark_pdf = _make_pdf(
                self.tmp_path / "landmark-2021.pdf",
                ["Landmark Missing Study on Graphs", "DOI: 10.1234/landmark-2021"],
            )
            added = ingest.ingest_pdf(
                self.ws, landmark_pdf, kind="paper", title="Landmark Missing Study on Graphs", year=2021, actor="human"
            )
            sources.update_meta(self.ws, added["id"], doi="10.1234/landmark-2021", actor="human")

            col_select.select_option("")
            expect(cards).to_have_count(1, timeout=10000)
            expect(cards.first).to_contain_text("Side Missing Study on Biology")
            expect(page.locator("ol")).not_to_contain_text("Landmark Missing Study on Graphs")

            self._assert_clean_browser(page, *errors)
        finally:
            ctx.close()

    def test_check_triage_queue_keyboard_shortcuts_objections_edit_and_stale_409_recovery(self) -> None:
        from playwright.sync_api import expect

        pdf = _make_pdf(
            self.tmp_path / "triage-paper.pdf",
            [
                "Clinical Triage Trial",
                "Protocol A reduced readmission by 15 percent in older adults.",
                "Protocol B showed no statistically significant change in length of stay.",
            ],
        )
        paper = ingest.ingest_pdf(self.ws, pdf, kind="paper", title="Clinical Triage Trial", year=2025, actor="human")
        q1 = knowledge.add_quote(self.ws, paper["id"], "Protocol A reduced readmission by 15 percent in older adults.", actor="agent")
        q2 = knowledge.add_quote(self.ws, paper["id"], "Protocol B showed no statistically significant change in length of stay.", actor="agent")

        f1 = knowledge.create_item(
            self.ws, kind="finding", statement="Protocol A cuts readmission by 15%.", source_id=paper["id"], quote_ids=[q1["id"]], actor="agent"
        )
        f2 = knowledge.create_item(
            self.ws, kind="finding", statement="Protocol B cut hospital stay by 3 days.", source_id=paper["id"], quote_ids=[q2["id"]], actor="agent"
        )
        knowledge.add_objection(self.ws, f2["id"], who="verifier", why="Source says no statistically significant change", actor="agent")
        f3 = knowledge.create_item(
            self.ws, kind="finding", statement="Protocol A helps older adults.", source_id=paper["id"], quote_ids=[q1["id"]], actor="agent"
        )
        f4 = knowledge.create_item(
            self.ws, kind="finding", statement="Protocol B stay metric unchanged.", source_id=paper["id"], quote_ids=[q2["id"]], actor="agent"
        )
        # Note depending on all 4 claims so Desk surfaces them in "Claims to check"
        notes_chats.upsert_note(
            self.ws,
            "triage-note",
            title="Triage Summary Note",
            body_md=f"Rests on [[{f1['id']}]], [[{f2['id']}]], [[{f3['id']}]], [[{f4['id']}]].",
            actor="human",
        )

        ctx, page, *errors = self._open_authenticated_page()
        try:
            # Open Desk -> launch Check queue from "Claims to check"
            check_sec = page.locator("section[aria-label='Your work rests on this']")
            expect(check_sec).to_be_visible(timeout=10000)
            check_sec.get_by_role("button", name="Check 4").click()
            expect(page).to_have_url(re.compile(r"/check"), timeout=10000)
            aside = page.locator("aside[aria-label='Claim to check']")

            # Walk the 4 claims in whatever queue order the backend returns
            for step in range(4):
                expect(page.locator(".check-head")).to_contain_text(f"{step + 1} of 4", timeout=10000)
                expect(aside.locator(".statement")).to_be_visible(timeout=10000)
                stmt = aside.locator(".statement").inner_text().strip()
                if stmt == f1["statement"]:
                    # Keyboard shortcut 'a' approves clean claim
                    page.keyboard.press("a")
                elif stmt == f2["statement"]:
                    # Objection banner visible and button says "Approve anyway"
                    expect(aside.locator(".objection")).to_contain_text("no statistically significant change", timeout=5000)
                    aside.get_by_role("button", name="✓ Approve anyway").click()
                elif stmt == f3["statement"]:
                    # Keyboard shortcut 'e' enters edit mode, edits statement, saves & approves
                    page.keyboard.press("e")
                    ta = aside.get_by_label("Claim")
                    expect(ta).to_be_visible(timeout=5000)
                    ta.fill("Protocol A reduces readmission by 15% in older adults (edited).")
                    aside.get_by_role("button", name="Save and approve").click()
                elif stmt == f4["statement"]:
                    # Simulate concurrent edit in another tab so sig goes stale -> 409 reload recovery
                    knowledge.update_item(
                        self.ws,
                        f4["id"],
                        {"statement": "Protocol B stay metric unchanged (updated elsewhere)."},
                        actor="agent",
                    )
                    aside.get_by_role("button", name="✓ Approve").click()
                    expect(aside.locator(".statement")).to_contain_text("(updated elsewhere)", timeout=10000)
                    aside.get_by_role("button", name="✓ Approve").click()
                else:
                    self.fail(f"Unexpected claim in check queue: {stmt!r}")

            expect(page.locator(".done")).to_be_visible(timeout=10000)
            expect(page.locator(".done")).to_contain_text("Done")

            # Verify DB state: all 4 promoted to human-owned checked, f3 has edited statement
            for fid in (f1["id"], f2["id"], f3["id"], f4["id"]):
                it = knowledge.get_item(self.ws, fid)
                self.assertEqual(it["owner"], "human", it)
                self.assertEqual(it["effective_check_state"], "checked", it)
            self.assertIn("(edited)", knowledge.get_item(self.ws, f3["id"])["statement"])

            # Expected 409 console error from stale-sig check is excluded from strict console check
            non_409_console = [m for m in errors[1] if "409" not in m]
            self._assert_clean_browser(page, errors[0], non_409_console, errors[2])
        finally:
            ctx.close()

    def test_inbox_staging_preview_draft_filing_and_duplicate_rejection_in_browser(self) -> None:
        from playwright.sync_api import expect

        pdf_path = _make_pdf(
            self.tmp_path / "inbox-alpha.pdf",
            ["Quantum Memory Retention Study", "Unique page-1 preview snippet from inbox alpha PDF."],
        )
        txt_path = self.tmp_path / "inbox-talk.txt"
        txt_path.write_text("Interviewer: How fast was onboarding?\nParticipant: Under ten minutes.\n", encoding="utf-8")

        ctx, page, *errors = self._open_authenticated_page()
        try:
            page.goto(f"{self.base_url}/sources", wait_until="domcontentloaded")
            expect(page.get_by_text("Auto-name via Inbox")).to_be_visible(timeout=10000)

            # Enable Auto-name via Inbox mode and upload PDF + transcript
            page.get_by_label("Auto-name via Inbox").check()
            file_in = page.locator("input[type='file']").first
            file_in.set_input_files([str(pdf_path), str(txt_path)])

            inbox_card = page.locator("section.inbox-card")
            expect(inbox_card).to_be_visible(timeout=10000)
            expect(inbox_card).to_contain_text("Inbox (2 waiting)", timeout=10000)

            # Expand Page 1 preview on the PDF row
            pdf_row = inbox_card.locator(".inbox-row", has_text="inbox-alpha.pdf")
            expect(pdf_row).to_be_visible(timeout=5000)
            pdf_row.get_by_role("button", name="Page 1 preview").click()
            expect(pdf_row.locator(".inbox-preview")).to_contain_text("Unique page-1 preview snippet", timeout=5000)
            self._capture_moment(
                page,
                "sources_inbox_staged",
                "Sources page with Inbox staging card showing 2 waiting files and expanded Page 1 preview",
                [
                    "Inbox card heading 'Inbox (2 waiting)' with PDF and transcript rows",
                    "Expanded Page 1 preview snippet legible inside 'inbox-alpha.pdf' row alongside title/slug inputs and File button",
                ],
            )

            # Edit draft Title and Slug and file this item individually
            pdf_row.locator("input.grow.inbox-in").fill("Edited Inbox Paper")
            pdf_row.get_by_label("Inbox slug").fill("edited-inbox-paper")
            pdf_row.get_by_role("button", name="File", exact=True).click()

            expect(inbox_card).to_contain_text("Inbox (1 waiting)", timeout=10000)
            expect(page.locator("table")).to_contain_text("Edited Inbox Paper", timeout=10000)

            # Attempting to stage and file the same PDF again reports a duplicate error without creating a 2nd paper
            file_in.set_input_files([str(pdf_path)])
            expect(inbox_card).to_contain_text("Inbox (2 waiting)", timeout=10000)
            dup_row = inbox_card.locator(".inbox-row", has_text="inbox-alpha.pdf")
            dup_row.get_by_role("button", name="File", exact=True).click()
            # Duplicate stays in Inbox and total library count stays 1
            expect(dup_row).to_be_visible(timeout=5000)
            self.assertEqual(len(sources.list_sources(self.ws)), 1)

            # Remove the duplicate item and click "File all by filename" for the remaining transcript
            dup_row.get_by_role("button", name=re.compile(r"Remove|Delete|✕")).click()
            expect(inbox_card).to_contain_text("Inbox (1 waiting)", timeout=5000)
            inbox_card.get_by_role("button", name="File all by filename").click()
            expect(inbox_card).to_have_count(0, timeout=10000)
            self.assertEqual(len(sources.list_sources(self.ws)), 2)

            non_409_console = [m for m in errors[1] if "409" not in m]
            self._assert_clean_browser(page, errors[0], non_409_console, errors[2])
        finally:
            ctx.close()

    def test_desk_job_undo_clean_and_409_conflict_chat_queue_and_signed_out_recovery(self) -> None:
        from playwright.sync_api import expect

        pdf = _make_pdf(
            self.tmp_path / "undo-paper.pdf",
            ["Undo & Queue Study", "Automated checks caught 88% of transcription drift."],
        )
        paper = ingest.ingest_pdf(self.ws, pdf, kind="paper", title="Undo Queue Study", year=2025, actor="human")
        q = knowledge.add_quote(
            self.ws, paper["id"], "Automated checks caught 88% of transcription drift.", actor="human"
        )

        # Seed two completed agent jobs with revisions:
        # 1) clean undoable job; 2) job whose item was promoted to human-owned (must trigger 409 conflict on Undo)
        f_clean = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Clean undoable agent finding.",
            source_id=paper["id"],
            quote_ids=[q["id"]],
            actor="agent",
            session_id="ses-clean-undo",
        )
        f_locked = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Human-approved agent finding.",
            source_id=paper["id"],
            quote_ids=[q["id"]],
            actor="agent",
            session_id="ses-conflict-undo",
        )
        knowledge.check_item(self.ws, f_locked["id"], "accept", actor="human")

        with self.ws.db.transaction(actor="human", tool="seed_jobs", summary="seed jobs") as tx:
            tx.insert_row(
                "jobs",
                {
                    "id": "job-clean-1",
                    "cmd": "read",
                    "args_text": "clean-run",
                    "status": "done",
                    "session_id": "ses-clean-undo",
                    "model": "litellm/mock-fast",
                    "started_at": "2026-12-22T20:00:00Z",
                    "ended_at": "2026-12-22T20:00:05Z",
                    "output_md": "ok",
                    "tools_json": "[]",
                },
                {"id": "job-clean-1"},
            )
            tx.insert_row(
                "jobs",
                {
                    "id": "job-conflict-2",
                    "cmd": "read",
                    "args_text": "conflict-run",
                    "status": "done",
                    "session_id": "ses-conflict-undo",
                    "model": "litellm/mock-fast",
                    "started_at": "2026-12-22T20:01:00Z",
                    "ended_at": "2026-12-22T20:01:05Z",
                    "output_md": "ok",
                    "tools_json": "[]",
                },
                {"id": "job-conflict-2"},
            )

        ctx, page, *errors = self._open_authenticated_page()
        try:
            # 1. Clean Undo on job-clean-1 removes f_clean and shows 'undone'
            clean_row = page.locator(".job-row", has_text="clean-run")
            expect(clean_row).to_be_visible(timeout=10000)
            clean_row.get_by_role("button", name="Undo").click()
            clean_row.get_by_role("button", name="Confirm undo").click()
            expect(clean_row).to_contain_text("undone", timeout=10000)
            with self.assertRaises(LookupError):
                knowledge.get_item(self.ws, f_clean["id"])

            # 2. Conflict Undo on job-conflict-2 shows alert and preserves human-approved f_locked
            self.assertEqual(errors[1], [])  # no console errors expected before the conflict
            conflict_row = page.locator(".job-row", has_text="conflict-run")
            expect(conflict_row).to_be_visible(timeout=5000)
            conflict_row.get_by_role("button", name="Undo").click()
            conflict_row.get_by_role("button", name="Confirm undo").click()
            expect(page.locator(".jobs-preview [role='alert']")).to_be_visible(timeout=10000)
            self.assertEqual(knowledge.get_item(self.ws, f_locked["id"])["owner"], "human")
            self._assert_only_status(errors[1], 409)

            # 3. Chat queueing while a slow reply is streaming in Synth
            self.oc.delay = 1.0
            self.oc.answer = "Queued test reply completed."
            page.goto(f"{self.base_url}/notes", wait_until="domcontentloaded")
            page.get_by_role("tab", name="Chat").click()
            page.get_by_role("button", name="+ Start a Synth chat").click()
            composer = page.locator("lk-chat-panel textarea").first
            expect(composer).to_be_visible(timeout=10000)
            composer.fill("First slow turn")
            page.locator("lk-chat-panel").get_by_role("button", name="Send", exact=True).click()

            # While turn 1 is still thinking, type turn 2 and click Queue
            queue_btn = page.locator("lk-chat-panel button", has_text="Queue")
            expect(queue_btn).to_be_visible(timeout=5000)
            composer.fill("Second queued turn")
            queue_btn.click()
            expect(page.locator(".queue-tray")).to_contain_text("Queued (1)", timeout=5000)
            expect(page.locator(".queue-tray")).to_contain_text("Second queued turn")

            # Both turns finish and queue tray clears automatically
            expect(page.locator(".queue-tray")).to_have_count(0, timeout=15000)
            expect(page.locator("lk-chat-panel")).to_contain_text("Second queued turn", timeout=15000)
            self.oc.delay = 0

            self.assertEqual(errors[1], [])  # chat queue phase is error-free

            # 4. Invalid token returns 401 HTML; clearing session cookies triggers signed-out recovery UI
            bad_req = urllib.request.Request(f"{self.base_url}/?token=wrong-token-value")
            with self.assertRaises(urllib.error.HTTPError) as cm:
                urllib.request.urlopen(bad_req, timeout=5)
            self.assertEqual(cm.exception.code, 401)
            cm.exception.close()

            ctx.clear_cookies()
            page.goto(f"{self.base_url}/desk", wait_until="domcontentloaded")
            expect(page.get_by_role("heading", name="This tab is signed out")).to_be_visible(timeout=10000)

            self._assert_only_status(errors[1], 401)
            self._assert_clean_browser(page, errors[0], errors[1], errors[2])
        finally:
            self.oc.delay = 0
            ctx.close()

    def test_metadata_clear_year_grading_clear_follows_and_reviews_blind_agreement(self) -> None:
        from playwright.sync_api import expect

        # 1. Paper with year=2024 and a review + agreeing blind second-reader extraction
        pdf = _make_pdf(
            self.tmp_path / "meta-blind.pdf",
            ["Memory Compression Study", "Compression reduced peak memory usage by 20 percent across trials."],
        )
        paper = ingest.ingest_pdf(
            self.ws, pdf, kind="paper", title="Memory Compression Study", authors=["Smith, J."], year=2024, actor="human"
        )
        q = knowledge.add_quote(
            self.ws, paper["id"], "Compression reduced peak memory usage by 20 percent across trials.", actor="human"
        )
        rq = knowledge.create_item(self.ws, kind="question", statement="Does compression reduce memory?", actor="human")
        fn = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Peak memory drops by 20%.",
            source_id=paper["id"],
            quote_ids=[q["id"]],
            actor="human",
        )
        knowledge.link_items(self.ws, fn["id"], "answers", rq["id"], actor="human")

        rev = reviews.create_review(
            self.ws,
            "blind-agree-rev",
            title="Blind Agreement Review",
            questions=[rq["id"]],
            columns=[{"key": "rq_1", "label": "RQ1", "kind": "rq"}],
            actor="human",
        )
        reviews.set_inclusion(self.ws, rev["id"], paper["id"], decision="include", actor="human")
        reviews.blind_write(
            self.ws,
            rev["id"],
            paper["id"],
            stance="supports",
            cells={"rq_1": {"value": "Blind reader agrees: -20% RAM", "stance": "supports", "quote": q["text"]}},
        )

        # 2. Two grading dossiers where Draft 2 follows Draft 1
        d1 = ingest.create_manuscript_dossier(self.ws, title="Draft One", doc_type="thesis", actor="human")
        d2 = ingest.create_manuscript_dossier(
            self.ws, title="Draft Two", doc_type="thesis", follows_source_id=d1["source"]["id"], actor="human"
        )

        ctx, page, *errors = self._open_authenticated_page()
        try:
            # A. Clear Year in Source Metadata Drawer and confirm persistence across reload
            page.goto(f"{self.base_url}/sources/{paper['slug']}", wait_until="domcontentloaded")
            page.get_by_role("button", name=re.compile(r"More|⋯")).first.click()
            page.get_by_role("menuitem", name="Edit metadata & slug").click()
            year_in = page.locator("input[name='mYear']")
            expect(year_in).to_have_value("2024", timeout=5000)
            year_in.fill("")
            page.get_by_role("button", name=re.compile(r"Save metadata|Save", re.I)).click()
            expect(page.locator("input[name='mYear']")).to_have_count(0, timeout=10000)
            self.assertIsNone(sources.get_source(self.ws, paper["id"])["year"])

            # B. Clear "Follows previous draft" in Grading Dossier Settings and confirm persistence
            page.goto(f"{self.base_url}/grading/{d2['evaluation_slug']}", wait_until="domcontentloaded")
            expect(page.get_by_role("heading", name="Dossier Settings")).to_be_visible(timeout=10000)
            follows_sel = page.locator("main select").filter(has=page.locator("option", has_text="None (first draft)")).first
            expect(follows_sel).to_be_visible(timeout=5000)
            expect(follows_sel).to_have_value(d1["source"]["id"], timeout=5000)
            follows_sel.select_option("")
            page.locator("main").get_by_role("button", name="Save Settings").click()
            expect(page.locator("main")).not_to_contain_text("Unsaved", timeout=5000)
            page.reload(wait_until="domcontentloaded")
            self.assertIsNone(reviews.get_evaluation(self.ws, d2["evaluation_id"]).get("follows"))

            # C. Reviews Compare blind with 0 disagreements reports full agreement + shows blind value/quote in inspector
            page.goto(f"{self.base_url}/reviews/{rev['slug']}?step=2", wait_until="domcontentloaded")
            page.get_by_role("button", name="Compare blind").click()
            expect(page.locator("main")).to_contain_text("0 stance disagreements found", timeout=10000)
            expect(page.locator("main")).not_to_contain_text("No second-reader extraction yet")

            # Click the RQ1 grid cell to inspect blind reader's extracted value and quote side-by-side
            page.locator("table tbody tr td").nth(2).click()
            expect(page.locator("main")).to_contain_text("Second Reader (Blind)", timeout=5000)
            expect(page.locator("main")).to_contain_text("Blind reader agrees: -20% RAM", timeout=5000)

            self._assert_clean_browser(page, *errors)
        finally:
            ctx.close()

    def test_review_screening_ux_source_card_collection_scope_and_cell_delete_in_browser(self) -> None:
        from playwright.sync_api import expect

        p1_pdf = _make_pdf(
            self.tmp_path / "card-p1.pdf",
            [
                "Sleep Focus Study",
                "Abstract",
                "Controlled sleep restriction impaired sustained attention by 21 percent in adults.",
            ],
        )
        p2_pdf = _make_pdf(
            self.tmp_path / "card-p2.pdf",
            [
                "Unrelated Optics Note",
                "Abstract",
                "Diffraction gratings improve spectrometer resolution in infrared bands.",
            ],
        )
        p1 = ingest.ingest_pdf(self.ws, p1_pdf, title="Sleep Focus Study", authors=["Ada Lovelace"], year=2025, venue="SleepJ", actor="human")
        p2 = ingest.ingest_pdf(self.ws, p2_pdf, title="Unrelated Optics Note", year=2024, actor="human")
        sources.upsert_collection(self.ws, "sleep-scope", description="Sleep papers only")
        sources.set_source_collections(self.ws, p1["id"], ["sleep-scope"])
        sources.set_card(
            self.ws,
            p1["id"],
            {"summary": "Sleep restriction sharply lowers sustained attention.", "main_result": "-21% attention accuracy", "read_mode": "full"},
            actor="agent",
            model="m/1",
        )
        q1 = knowledge.add_quote(
            self.ws, p1["id"], "Controlled sleep restriction impaired sustained attention by 21 percent in adults.", page=1, actor="agent"
        )
        sources.set_profile_field(self.ws, p1["id"], "population", "Healthy adults (N=40)", quote_id=q1["id"], actor="agent")
        rev = reviews.create_review(
            self.ws,
            "ux-sleep-rev",
            title="UX Sleep Review",
            questions=["How does sleep loss affect attention?"],
            columns=[
                {"key": "population", "label": "Population", "kind": "profile"},
                {"key": "rq_1", "label": "RQ1", "kind": "finding"},
            ],
            actor="human",
        )
        f1 = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Sustained attention fell 21%.",
            source_id=p1["id"],
            quote_ids=[q1["id"]],
            review_id=rev["id"],
            review_col="rq_1",
            actor="agent",
        )
        f2 = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Reaction time slowed by 18%.",
            source_id=p1["id"],
            quote_ids=[q1["id"]],
            review_id=rev["id"],
            review_col="rq_1",
            actor="agent",
        )

        _ctx, page, *errors = self._open_authenticated_page()
        page.goto(f"{self.base_url}/reviews/{rev['slug']}?step=1", wait_until="domcontentloaded")
        # Column order: Source | Reason | Status | Decision
        expect(page.locator("table thead th").first).to_be_visible(timeout=10000)
        headers = [t.strip().upper() for t in page.locator("table thead th").all_inner_texts()]
        self.assertEqual(headers, ["SOURCE", "REASON", "STATUS", "DECISION"])

        # Abstracts shown by default & Reason cell is a multi-line textarea
        expect(page.locator("tbody")).to_contain_text("impaired sustained attention by 21 percent", timeout=10000)
        expect(page.locator("tbody textarea.inline-reason").first).to_be_visible()
        expect(page.locator("tbody .status-icon.undecided").first).to_have_attribute("aria-label", "Undecided")

        # Restrict screening to collection "sleep-scope" -> only Sleep Focus Study shown
        page.locator(".scope-bar button.pill", has_text="sleep-scope").click()
        expect(page.locator("tbody tr")).to_have_count(1, timeout=10000)
        expect(page.locator("tbody")).to_contain_text("Sleep Focus Study")
        expect(page.locator("tbody")).not_to_contain_text("Unrelated Optics Note")

        # Open Source Card drawer, verify Preview source label, and close with top-right ✕
        page.locator("tbody tr button.card-open-btn").click()
        drawer = page.locator("aside.source-card-drawer")
        expect(drawer).to_be_visible(timeout=5000)
        expect(drawer).to_contain_text("Sleep restriction sharply lowers sustained attention.")
        expect(drawer).to_contain_text("Ada Lovelace")
        expect(drawer.get_by_role("button", name="Preview source →")).to_be_visible()
        self._capture_moment(
            page,
            "review_screening_source_card",
            "Literature Review Step 1 Screening table filtered by collection with Source Card drawer open",
            [
                "Screening table showing Source/Reason/Status/Decision columns and visible abstract snippet",
                "Source Card drawer open on right showing summary, author 'Ada Lovelace', and 'Preview source →' button",
            ],
        )
        drawer.locator('button[aria-label="Close source card"]').click()
        expect(drawer).to_have_count(0, timeout=5000)

        # Include paper -> green tick icon
        page.locator("tbody tr button", has_text="Include").click()
        expect(page.locator("tbody .status-icon.included")).to_have_attribute("aria-label", "Included", timeout=10000)

        # Step 2: Cell Inspector close button is ✕; ✗ Reject records rejection without deleting, Delete removes row
        page.locator("nav.stepper button.step-btn", has_text="Extraction Grid").click()
        expect(page.locator("table.grid-table tbody tr")).to_have_count(1, timeout=10000)
        page.locator("table.grid-table tbody tr td.grid-cell").nth(0).click()
        insp = page.locator("aside.inspector-drawer")
        expect(insp).to_be_visible(timeout=5000)
        insp.locator('button[aria-label="Close cell inspector"]').click()
        expect(insp).to_have_count(0, timeout=5000)

        # Profile cell: ✗ Reject records check_state='rejected' + check_note WITHOUT deleting (no delete checkbox)
        page.locator("table.grid-table tbody tr td.grid-cell").nth(0).click()
        expect(insp).to_contain_text("Healthy adults (N=40)", timeout=5000)
        insp.get_by_role("button", name="✗ Reject").click()
        expect(insp.locator('input[type="checkbox"]')).to_have_count(0)
        insp.locator('input[name="pnote"]').fill("Wrong cohort age range")
        with page.expect_response(lambda r: "/profile/population/check" in r.url and r.request.method == "POST" and r.status == 200):
            insp.get_by_role("button", name="Confirm Reject").click()
        expect(insp).to_contain_text("rejected", timeout=10000)
        prof_after_reject = sources.get_source(self.ws, p1["id"])["profile"]["population"]
        self.assertEqual(prof_after_reject["check_state"], "rejected")
        self.assertEqual(prof_after_reject["check_note"], "Wrong cohort age range")

        # Profile cell: standalone Delete -> Confirm delete actually deletes row from SQLite
        insp.get_by_role("button", name="Delete", exact=True).click()
        expect(insp).to_contain_text("Delete profile field from this paper (affects all reviews)?", timeout=5000)
        with page.expect_response(lambda r: "/profile/population" in r.url and r.request.method == "DELETE" and r.status == 200):
            insp.get_by_role("button", name="Confirm delete").click()
        expect(insp).to_contain_text("No value extracted", timeout=10000)
        self.assertNotIn("population", sources.get_source(self.ws, p1["id"])["profile"])
        prof_row = self.ws.db.conn.execute(
            "SELECT field FROM source_profile_fields WHERE source_id = ? AND field = 'population'",
            (p1["id"],),
        ).fetchone()
        self.assertIsNone(prof_row)

        # Finding cell: ✗ Reject on f1 records check_state='rejected' + check_note WITHOUT deleting
        page.locator("table.grid-table tbody tr td.grid-cell").nth(1).click()
        expect(insp).to_contain_text("Sustained attention fell 21%.", timeout=5000)
        expect(insp).to_contain_text("Reaction time slowed by 18%.", timeout=5000)
        f1_box = insp.locator(".finding-box", has_text="Sustained attention fell 21%.")
        f1_box.get_by_role("button", name="✗ Reject").click()
        expect(insp.locator('input[type="checkbox"]')).to_have_count(0)
        f1_box.locator('input[type="text"]').fill("Effect size misquoted")
        with page.expect_response(lambda r: f"/api/knowledge/items/{f1['id']}/check" in r.url and r.request.method == "POST" and r.status == 200):
            f1_box.get_by_role("button", name="Confirm Reject").click()
        expect(insp).not_to_contain_text("Sustained attention fell 21%.", timeout=10000)
        f1_row = self.ws.db.conn.execute(
            "SELECT check_state, check_note FROM items WHERE id = ?",
            (f1["id"],),
        ).fetchone()
        self.assertIsNotNone(f1_row)
        self.assertEqual(f1_row["check_state"], "rejected")
        self.assertEqual(f1_row["check_note"], "Effect size misquoted")

        # Finding cell: standalone Delete -> Confirm delete on f2 removes the item from SQLite
        f2_box = insp.locator(".finding-box", has_text="Reaction time slowed by 18%.")
        f2_box.get_by_role("button", name="Delete", exact=True).click()
        expect(f2_box).to_contain_text("Delete finding everywhere?", timeout=5000)
        with page.expect_response(lambda r: f"/api/knowledge/items/{f2['id']}" in r.url and r.request.method == "DELETE" and r.status == 200):
            f2_box.get_by_role("button", name="Confirm delete").click()
        expect(insp).to_contain_text("No findings extracted", timeout=10000)
        f2_row = self.ws.db.conn.execute("SELECT id FROM items WHERE id = ?", (f2["id"],)).fetchone()
        self.assertIsNone(f2_row)

        self._assert_clean_browser(page, *errors)

    def test_desk_syntheses_dedup_and_multpaper_check_walkthrough_in_browser(self) -> None:
        from playwright.sync_api import expect

        p1_pdf = _make_pdf(self.tmp_path / "mp1.pdf", ["Alpha Trial", "Alpha therapy improved recovery by 10 percent."])
        p2_pdf = _make_pdf(self.tmp_path / "mp2.pdf", ["Beta Trial", "Beta therapy improved recovery by 14 percent."])
        p1 = ingest.ingest_pdf(self.ws, p1_pdf, title="Alpha Trial", year=2024, actor="human")
        p2 = ingest.ingest_pdf(self.ws, p2_pdf, title="Beta Trial", year=2025, actor="human")
        q1 = knowledge.add_quote(self.ws, p1["id"], "Alpha therapy improved recovery by 10 percent.", page=1, actor="agent")
        q2 = knowledge.add_quote(self.ws, p2["id"], "Beta therapy improved recovery by 14 percent.", page=1, actor="agent")

        rev = reviews.create_review(
            self.ws,
            "mp-review",
            title="Recovery Review",
            questions=["Do therapies improve recovery?"],
            columns=[{"key": "rq_1", "label": "RQ1", "kind": "finding"}],
            actor="human",
        )
        reviews.set_inclusion(self.ws, rev["id"], p1["id"], "include", actor="human")
        reviews.set_inclusion(self.ws, rev["id"], p2["id"], "include", actor="human")
        f1 = knowledge.create_item(
            self.ws, kind="finding", statement="Alpha improved recovery 10%.", source_id=p1["id"], quote_ids=[q1["id"]],
            review_id=rev["id"], review_col="rq_1", actor="agent",
        )
        f2 = knowledge.create_item(
            self.ws, kind="finding", statement="Beta improved recovery 14%.", source_id=p2["id"], quote_ids=[q2["id"]],
            review_id=rev["id"], review_col="rq_1", actor="agent",
        )
        knowledge.create_item(
            self.ws, kind="synthesized", statement="Combined therapies consistently boost recovery.",
            supports=[f1["id"], f2["id"]], actor="agent", model="m/1",
        )

        _ctx, page, *errors = self._open_authenticated_page()
        page.goto(f"{self.base_url}/desk", wait_until="domcontentloaded")
        # Desk shows review group with paper count and does NOT duplicate Alpha/Beta in Recently extracted by AI
        check_sec = page.locator("section[aria-label='Your work rests on this']")
        expect(check_sec).to_contain_text("Recovery Review", timeout=10000)
        expect(check_sec).to_contain_text("2 papers")
        expect(page.locator("section[aria-label='Recently extracted by AI']")).to_have_count(0)

        # Desk surfaces unlinked AI synthesis under "New from synthesis" and clicking Check navigates to it
        synth_sec = page.locator("section[aria-label='New from synthesis']")
        expect(synth_sec).to_be_visible(timeout=10000)
        expect(synth_sec).to_contain_text("Combined therapies consistently boost recovery.")
        self._capture_moment(
            page,
            "desk_checks_and_syntheses",
            "Desk home showing grouped review checks ('Your work rests on this') and 'New from synthesis'",
            [
                "Section 'Your work rests on this' displaying 'Recovery Review' with '2 papers' and 'Check 2' button",
                "Section 'New from synthesis' displaying synthesized claim card with Check action",
            ],
        )
        synth_sec.get_by_role("button", name=re.compile(r"^Check")).first.click()
        expect(page).to_have_url(re.compile(r"/check"), timeout=10000)
        expect(page.locator(".check-right")).to_contain_text("Combined therapies consistently boost recovery.", timeout=10000)

        # Return to Desk and launch Check 2 -> shows title, Paper 1 of 2, Queue popover navigation, and advances to Paper 2 of 2
        page.goto(f"{self.base_url}/desk", wait_until="domcontentloaded")
        expect(check_sec).to_contain_text("Recovery Review", timeout=10000)
        check_sec.get_by_role("button", name="Check 2", exact=True).click()
        expect(page).to_have_url(re.compile(r"/check"), timeout=10000)
        head = page.locator(".check-head")
        right = page.locator(".check-right")
        ordered_claims = sorted(
            [(p1["id"], "Alpha improved recovery 10%."), (p2["id"], "Beta improved recovery 14%.")],
            key=lambda pair: pair[0],
        )
        first_stmt, second_stmt = ordered_claims[0][1], ordered_claims[1][1]

        expect(head).to_contain_text("Recovery Review", timeout=10000)
        expect(head).to_contain_text("Claim 1 of 2")
        expect(head).to_contain_text("Paper 1 of 2")
        expect(right).to_contain_text(first_stmt, timeout=10000)
        self._capture_moment(
            page,
            "check_triage_view",
            "Multi-paper Check triage view showing highlighted paper page on left and claim decision controls on right",
            [
                "Header bar displaying 'Recovery Review', 'Claim 1 of 2', 'Paper 1 of 2', and Queue (2) control",
                "Left pane showing rendered source page and right pane showing claim statement and Approve/Reject actions",
            ],
        )

        page.get_by_role("button", name=re.compile(r"Queue \(2\)")).click()
        expect(page.locator(".queue-popover")).to_contain_text("Alpha Trial", timeout=5000)
        expect(page.locator(".queue-popover")).to_contain_text("Beta Trial")
        page.keyboard.press("Escape")
        expect(page.locator(".queue-popover")).to_have_count(0, timeout=5000)

        # Re-open Queue popover and click the second paper's entry to verify end-to-end jump navigation
        page.get_by_role("button", name=re.compile(r"Queue \(2\)")).click()
        page.locator(".queue-popover button", has_text=second_stmt).click()
        expect(page.locator(".queue-popover")).to_have_count(0, timeout=5000)
        expect(head).to_contain_text("Claim 2 of 2", timeout=10000)
        expect(head).to_contain_text("Paper 2 of 2")
        expect(right).to_contain_text(second_stmt, timeout=10000)

        # Jump back to first claim via Queue popover, wait for claim text before every 'a' shortcut
        page.get_by_role("button", name=re.compile(r"Queue \(2\)")).click()
        page.locator(".queue-popover button", has_text=first_stmt).click()
        expect(page.locator(".queue-popover")).to_have_count(0, timeout=5000)
        expect(head).to_contain_text("Claim 1 of 2", timeout=10000)
        expect(right).to_contain_text(first_stmt, timeout=10000)

        page.keyboard.press("a")
        expect(head).to_contain_text("Claim 2 of 2", timeout=10000)
        expect(head).to_contain_text("Paper 2 of 2")
        expect(right).to_contain_text(second_stmt, timeout=10000)
        page.keyboard.press("a")
        expect(page.locator(".done")).to_be_visible(timeout=10000)

        self._assert_clean_browser(page, *errors)

    def test_review_critique_copy_batch_confirm_and_step3_rqs_in_browser(self) -> None:
        from playwright.sync_api import expect

        p1_pdf = _make_pdf(
            self.tmp_path / "ai-p1.pdf",
            ["AI Hypothesis Study", "Abstract", "Automated hypothesis generation doubled screening throughput across 4 labs."],
        )
        p2_pdf = _make_pdf(
            self.tmp_path / "ai-p2.pdf",
            ["Bench Evaluation Study", "Abstract", "Benchmark contamination inflates reported reasoning gains by 15 percent."],
        )
        p1 = ingest.ingest_pdf(self.ws, p1_pdf, title="AI Hypothesis Study", year=2025, actor="human")
        ingest.ingest_pdf(self.ws, p2_pdf, title="Bench Evaluation Study", year=2025, actor="human")

        self.app.state.runner.update_settings({"default_model": "litellm/mock-strong", "small_model": "litellm/mock-fast"})
        rev = reviews.create_review(
            self.ws,
            "ai-science-ux",
            title="AI and Science UX",
            questions=["How does AI accelerate discovery?", "What are the main failure modes?"],
            columns=[
                {"key": "population", "label": "Population", "kind": "profile"},
                {"key": "rq_1", "label": "RQ1: How does AI accelerate discovery?", "kind": "finding"},
            ],
            appraisal=True,
            actor="human",
        )
        reviews.set_inclusion(self.ws, rev["id"], p1["id"], "include", actor="human")

        _ctx, page, *errors = self._open_authenticated_page()
        # 1. Create Review form shows clear always-visible Critique explanation
        page.goto(f"{self.base_url}/reviews", wait_until="domcontentloaded")
        page.get_by_role("button", name="+ New Review").click()
        expect(page.locator(".critique-explain")).to_contain_text("critiques each included paper", timeout=5000)

        # 2. Step 1: Config shows Critique explanation; Screen abstracts opens cost confirmation dialog
        page.goto(f"{self.base_url}/reviews/{rev['slug']}?step=1", wait_until="domcontentloaded")
        page.get_by_role("button", name="Config").click()
        expect(page.locator(".config-card .critique-explain")).to_contain_text("critiques each included paper", timeout=5000)
        page.locator(".config-card").get_by_role("button", name="Close").click()

        page.get_by_role("button", name="Screen abstracts (1)").click()
        dlg = page.locator('[role="dialog"].confirm-modal')
        expect(dlg).to_be_visible(timeout=5000)
        expect(dlg).to_contain_text("1 undecided candidate paper")
        expect(dlg).to_contain_text("litellm/mock-fast")
        dlg.get_by_role("button", name="Cancel").click()
        expect(dlg).to_have_count(0, timeout=5000)

        # Confirming Screen abstracts dispatches screening for the undecided paper
        page.get_by_role("button", name="Screen abstracts (1)").click()
        with page.expect_response(lambda r: "/screen-sources" in r.url and r.request.method == "POST" and r.status == 200):
            dlg.get_by_role("button", name="Start screening").click()
        expect(dlg).to_have_count(0, timeout=5000)

        # 3. Step 2: Fill cells & Blind second-reader require confirmation; Cancel launches no job, Confirm launches job
        page.locator("nav.stepper button.step-btn", has_text="Extraction Grid").click()
        self.assertEqual(len(self.app.state.runner.list_jobs()), 0)

        page.get_by_role("button", name="Fill cells (/propose)").click()
        expect(dlg).to_be_visible(timeout=5000)
        expect(dlg).to_contain_text("1 included paper × 2 columns")
        expect(dlg).to_contain_text("litellm/mock-strong")
        expect(dlg).to_contain_text("Include critique is enabled")
        dlg.get_by_role("button", name="Cancel").click()
        expect(dlg).to_have_count(0, timeout=5000)
        self.assertEqual(len(self.app.state.runner.list_jobs()), 0)

        page.get_by_role("button", name="Fill cells (/propose)").click()
        with page.expect_response(lambda r: r.url.endswith("/api/jobs") and r.request.method == "POST" and r.status == 200):
            dlg.get_by_role("button", name="Start Fill cells").click()
        expect(dlg).to_have_count(0, timeout=5000)
        jobs_after_fill = self.app.state.runner.list_jobs()
        self.assertTrue(any(j["cmd"] == "propose" and "cells --review ai-science-ux" in j["args_text"] for j in jobs_after_fill))

        page.get_by_role("button", name="Blind second-reader (/verify)").click()
        expect(dlg).to_be_visible(timeout=5000)
        expect(dlg).to_contain_text("litellm/mock-strong")
        with page.expect_response(lambda r: r.url.endswith("/api/jobs") and r.request.method == "POST" and r.status == 200):
            dlg.get_by_role("button", name="Start Blind second-reader").click()
        expect(dlg).to_have_count(0, timeout=5000)
        jobs_after_blind = self.app.state.runner.list_jobs()
        self.assertTrue(any(j["cmd"] == "verify" and "--blind ai-science-ux" in j["args_text"] for j in jobs_after_blind))

        # 4. Step 3: Answers Research Question lists review's own RQs, GRADE uses domain-neutral guidance, saving links rq-
        page.locator("nav.stepper button.step-btn", has_text="Synthesize & Export").click()
        rq_select = page.locator('select[name="sfrq"]')
        expect(rq_select).to_be_visible(timeout=5000)
        opt_texts = rq_select.locator("option").all_inner_texts()
        self.assertTrue(any("How does AI accelerate discovery?" in t for t in opt_texts), opt_texts)
        self.assertTrue(any("What are the main failure modes?" in t for t in opt_texts), opt_texts)

        basis_input = page.locator('input[name="sfbasis"]')
        expect(basis_input).to_have_attribute("placeholder", re.compile(r"empirical studies", re.I))
        expect(page.locator("section.card", has_text="Save Synthesized Finding")).to_contain_text("GRADE rates your overall certainty")

        page.locator('textarea[name="sfstmt"]').fill("AI tools speed up hypothesis screening across labs.")
        rq_select.select_option("review-q:0")
        page.locator('select[name="sfgrade"]').select_option("moderate")
        basis_input.fill("2 empirical studies, consistent direction")
        page.get_by_role("button", name="Save Synthesized Finding").click()

        linked_card = page.locator("section.card", has_text="Linked Synthesized Findings")
        expect(linked_card).to_contain_text("AI tools speed up hypothesis screening across labs.", timeout=10000)
        expect(linked_card).to_contain_text("Answers: How does AI accelerate discovery?", timeout=10000)
        expect(linked_card).to_contain_text("GRADE: moderate")

        # Verify persisted workspace rq- item + answers relation in SQLite
        rqs = knowledge.list_items(self.ws, kind="question", active_only=True)
        self.assertTrue(any(q["statement"] == "How does AI accelerate discovery?" for q in rqs))
        sfs = knowledge.list_items(self.ws, kind="synthesized", active_only=True)
        sf_hit = next(s for s in sfs if s["statement"] == "AI tools speed up hypothesis screening across labs.")
        self.assertTrue(any(r["rel"] == "answers" for r in sf_hit["relations"]))

        # Wait for background propose/verify jobs to settle before tearDown closes self.ws (TEST-M1)
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            cur_jobs = self.app.state.runner.list_jobs()
            if cur_jobs and all(j.get("status") != "running" for j in cur_jobs):
                break
            time.sleep(0.05)
        self.assertTrue(
            all(j.get("status") != "running" for j in self.app.state.runner.list_jobs()),
            f"Background jobs still running at teardown: {self.app.state.runner.list_jobs()}",
        )

        self._assert_clean_browser(page, *errors)

    def test_chat_secondary_llm_configurable_in_browser(self) -> None:
        from playwright.sync_api import expect

        p_pdf = _make_pdf(
            self.tmp_path / "chat-sm.pdf",
            ["Neural Scaling Paper", "Training compute scales smoothly with validation loss."],
        )
        src = ingest.ingest_pdf(self.ws, p_pdf, title="Neural Scaling Paper", year=2025, actor="human")
        self.app.state.runner.update_settings({"default_model": "litellm/mock-strong", "small_model": "litellm/mock-fast"})

        _ctx, page, *errors = self._open_authenticated_page()
        page.goto(f"{self.base_url}/sources/{src['slug']}", wait_until="domcontentloaded")
        page.get_by_role("tab", name="Chat").click()
        expect(page.locator("lk-chat-panel")).to_be_visible(timeout=10000)

        # Open Model & thinking popover and select a per-chat Secondary LLM
        page.locator("lk-chat-panel button.model-trigger").click()
        popover = page.locator("lk-chat-panel .model-popover")
        expect(popover).to_be_visible(timeout=5000)
        expect(popover).to_contain_text("Secondary LLM (full-source brief)")

        secondary_select = popover.locator("lk-model-picker").nth(1).locator("select")
        expect(secondary_select).to_have_attribute("aria-label", "Secondary LLM (full-source brief)")
        with page.expect_response(lambda r: "/api/chats/" in r.url and r.request.method == "PATCH" and r.status == 200):
            secondary_select.select_option("anthropic/claude-sonnet")

        # Verify persisted on chat.scope.small_model
        import json as _json
        row = self.ws.db.conn.execute(
            "SELECT scope_json FROM chats WHERE kind = 'reader' AND source_id = ? ORDER BY updated_at DESC LIMIT 1",
            (src["id"],),
        ).fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(_json.loads(row["scope_json"] or "{}").get("small_model"), "anthropic/claude-sonnet")

        # Close model popover and open Chat options -> Full source brief hint shows the configured secondary LLM
        page.locator("lk-chat-panel button.model-trigger").click()
        page.locator("lk-chat-panel button.options-trigger").click()
        opts_pop = page.locator("lk-chat-panel .options-popover")
        expect(opts_pop).to_be_visible(timeout=5000)
        expect(opts_pop).to_contain_text("claude-sonnet")

        # Reload page and verify Secondary LLM picker rehydrates persisted selection
        page.reload(wait_until="domcontentloaded")
        page.get_by_role("tab", name="Chat").click()
        expect(page.locator("lk-chat-panel")).to_be_visible(timeout=10000)
        page.locator("lk-chat-panel button.model-trigger").click()
        expect(page.locator("lk-chat-panel .model-popover lk-model-picker").nth(1).locator("select")).to_have_value(
            "anthropic/claude-sonnet", timeout=5000
        )

        self._assert_clean_browser(page, *errors)

    def test_claims_subtabs_custom_types_annotations_quote_cards_and_pdf_figure_descriptions(self) -> None:
        """Browser E2E: Claims subtabs (+ custom types), Annotations quote-on-card / text-above layout, PDF table/figure frames & LLM image descriptions."""
        from playwright.sync_api import expect
        from tests.test_pdf_and_vlm import _make_pdf_with_text_and_image

        self.app.state.runner.update_settings({
            "default_model": "litellm/mock-strong",
            "small_model": "litellm/mock-fast",
            "custom_claim_types": [
                {"slug": "dataset", "label": "Dataset", "description": "Datasets and benchmarks introduced or evaluated"},
            ],
        })

        pdf_path = _make_pdf_with_text_and_image(
            self.tmp_path / "e2e-subtabs-pdf.pdf",
            lines=[
                (72, 60, "Structured Retrieval Benchmarks", 15),
                (72, 95, "Hybrid indexing reduced tail latency by 42 percent across", 10),
                (72, 109, "all evaluated scholarly corpora without recall loss.", 10),
                (72, 136, "Prior work reported 18 percent gains on dense retrieval.", 10),
                (72, 160, "Evaluation used the OpenScholar-2025 benchmark corpus.", 10),
                (72, 184, "Only English abstracts were tested in this release.", 10),
                (72, 214, "Table 1: Benchmark hyperparameters.", 10),
                (72, 244, "Parameter value", 10),
                (72, 258, "Learning rate 0.001", 10),
                (72, 272, "Batch size 32", 10),
                (72, 390, "Figure 1: Latency versus recall curve.", 10),
            ],
            img_rect=(72, 420, 220, 120),
        )
        src = ingest.ingest_pdf(self.ws, pdf_path, title="Structured Retrieval Benchmarks", year=2025, actor="human")

        q_find = knowledge.add_quote(
            self.ws, src["id"],
            "Hybrid indexing reduced tail latency by 42 percent across all evaluated scholarly corpora without recall loss.",
            page=1, actor="human",
        )
        q_cited = knowledge.add_quote(
            self.ws, src["id"],
            "Prior work reported 18 percent gains on dense retrieval.",
            page=1, actor="human",
        )
        q_ds = knowledge.add_quote(
            self.ws, src["id"],
            "Evaluation used the OpenScholar-2025 benchmark corpus.",
            page=1, actor="human",
        )
        knowledge.add_quote(
            self.ws, src["id"],
            "Only English abstracts were tested in this release.",
            page=1, label="limitation", note="Language coverage limitation", actor="human",
        )
        knowledge.create_item(
            self.ws, kind="finding", statement="Hybrid indexing cuts tail latency by 42%.",
            source_id=src["id"], quote_ids=[q_find["id"]], actor="human",
        )
        knowledge.create_item(
            self.ws, kind="cited", statement="Earlier dense retrieval gained 18%.",
            source_id=src["id"], quote_ids=[q_cited["id"]], actor="human",
        )
        knowledge.create_item(
            self.ws, kind="finding", claim_type="dataset",
            statement="Uses the OpenScholar-2025 corpus.",
            source_id=src["id"], quote_ids=[q_ds["id"]], actor="human",
        )
        sources.add_paper_rq(
            self.ws, src["id"], "Does hybrid indexing cut tail latency?",
            quote_id=q_find["id"], actor="human",
        )
        methods.add_method(self.ws, src["id"], q_find["id"], "Hybrid Indexing", description="Combines BM25 and vector search.", actor="human")
        sources.add_annotation(
            self.ws, src["id"], page=1, rects=[],
            text="Prior work reported 18 percent gains on dense retrieval.",
            color="yellow", note="Check whether this baseline tuned efSearch.", actor="human",
        )

        self.oc.answer = "Line chart showing latency decreasing steeply as recall stays above 0.95."
        _ctx, page, *errors = self._open_authenticated_page()

        # 1. Navigate to Research > Source > Claims tab and test subtabs including custom type "Dataset"
        page.goto(f"{self.base_url}/sources/{src['slug']}", wait_until="domcontentloaded")
        page.get_by_role("tab", name=re.compile(r"^Claims")).click()
        subtabs = page.locator('lk-paper-claims-tab [role="tablist"][aria-label="Claim types"]')
        expect(subtabs).to_be_visible(timeout=10000)

        for lbl in ("All", "Findings", "Cited", "Dataset", "Aims", "Methods", "Limitations", "Figures & Tables"):
            expect(subtabs.get_by_role("tab", name=re.compile(rf"^{re.escape(lbl)}"))).to_be_visible()

        # Switch to custom type "Dataset" subtab -> ONLY Dataset claim visible
        subtabs.get_by_role("tab", name=re.compile(r"^Dataset")).click()
        claims_panel = page.locator("lk-paper-claims-tab")
        expect(claims_panel).to_contain_text("Uses the OpenScholar-2025 corpus.")
        expect(claims_panel).not_to_contain_text("Hybrid indexing cuts tail latency by 42%.")
        expect(claims_panel).not_to_contain_text("Earlier dense retrieval gained 18%.")

        # Switch to "Findings" -> ONLY built-in finding visible (excludes custom type)
        subtabs.get_by_role("tab", name=re.compile(r"^Findings")).click()
        expect(claims_panel).to_contain_text("Hybrid indexing cuts tail latency by 42%.")
        expect(claims_panel).not_to_contain_text("Uses the OpenScholar-2025 corpus.")

        # Switch to "Limitations" -> verify note sits ABOVE verbatim quote on recessed card bg
        subtabs.get_by_role("tab", name=re.compile(r"^Limitations")).click()
        expect(claims_panel).to_contain_text("Language coverage limitation")
        expect(claims_panel).to_contain_text("Only English abstracts were tested in this release.")

        # Switch to "Aims", click + Add aim -> input focuses under zoneless CD and saves a new aim
        subtabs.get_by_role("tab", name=re.compile(r"^Aims")).click()
        claims_panel.get_by_role("button", name="+ Add aim").click()
        aim_input = claims_panel.get_by_label("Paper aim or research question")
        expect(aim_input).to_be_visible(timeout=5000)
        expect(aim_input).to_be_focused(timeout=5000)
        aim_input.fill("Does recall stay flat under hybrid indexing?")
        with page.expect_response(lambda r: "/paper-questions" in r.url and r.request.method == "POST" and r.status == 200):
            claims_panel.get_by_role("button", name="Add", exact=True).click()
        expect(claims_panel).to_contain_text("Does recall stay flat under hybrid indexing?", timeout=5000)

        # 2. Figures & Tables subtab: cropped thumbnail loads + Describe images invokes LLM & displays lead-only description
        subtabs.get_by_role("tab", name=re.compile(r"^Figures & Tables")).click()
        thumb = claims_panel.locator("img.fig-thumb").first
        expect(thumb).to_be_visible(timeout=10000)
        self.assertGreater(thumb.evaluate("el => el.naturalWidth"), 0, "cropped figure thumbnail failed to load")

        with page.expect_response(lambda r: r.url.endswith("/figures/describe") and r.request.method == "POST" and r.status == 200):
            claims_panel.get_by_role("button", name="Describe images").click()
        expect(claims_panel).to_contain_text("AI image description (lead only)", timeout=10000)
        expect(claims_panel).to_contain_text("Line chart showing latency decreasing steeply", timeout=10000)
        self._capture_moment(
            page,
            "reader_claims_figures_vlm",
            "Source reader Claims > Figures & Tables subtab with cropped figure thumbnail and AI image description",
            [
                "Claims subtabs bar displaying All, Findings, Cited, Dataset, Aims, Methods, Limitations, Figures & Tables",
                "Loaded figure thumbnail image (non-broken) and 'AI image description (lead only)' text block",
            ],
        )

        # 3. Text View: verify reflowed prose, Table/Figure start/end markers, and non-quotable inline AI description
        page.locator("lk-source-viewer").get_by_role("button", name="Text", exact=True).click()
        text_doc = page.locator("lk-source-text-view .text-doc")
        expect(text_doc).to_be_visible(timeout=10000)
        expect(text_doc).to_contain_text("Hybrid indexing reduced tail latency by 42 percent across all evaluated scholarly corpora without recall loss.")
        expect(text_doc.locator(".block-edge-start", has_text="Table 1")).to_be_visible()
        expect(text_doc.locator(".block-edge-end", has_text="Table 1")).to_be_visible()
        expect(text_doc.locator(".block-edge-start", has_text="Figure 1")).to_be_visible()
        expect(text_doc.locator(".block-edge-end", has_text="Figure 1")).to_be_visible()
        vlm_box = text_doc.locator(".fig-vlm-block")
        expect(vlm_box).to_be_visible(timeout=5000)
        expect(vlm_box).to_contain_text("Line chart showing latency decreasing steeply")
        self._capture_moment(
            page,
            "reader_text_view_markers",
            "Source reader Text view showing reflowed prose, Table/Figure start-end markers, and inline AI figure description",
            [
                "Text view mode active with cleanly reflowed document prose",
                "Visible Table 1 and Figure 1 start/end markers plus non-overlapping inline AI description card",
            ],
        )
        self.assertEqual(vlm_box.evaluate("el => getComputedStyle(el).userSelect"), "none")

        # 4. Annotations tab (Source Reader): verify comment is strictly ABOVE quote, quote on card bg, comment on normal bg
        page.get_by_role("tab", name=re.compile(r"^Annotations")).click()
        ann_card = page.locator("lk-annotations-overview .ann-card").first
        expect(ann_card).to_be_visible(timeout=10000)
        reader_layout = ann_card.evaluate(
            """card => {
              const comment = card.querySelector('.ann-comment-box');
              const quote = card.querySelector('.ann-quote-btn');
              const cr = comment.getBoundingClientRect();
              const qr = quote.getBoundingClientRect();
              return {
                commentAbove: cr.bottom <= qr.top + 2,
                cardBg: getComputedStyle(card).backgroundColor,
                commentBg: getComputedStyle(comment).backgroundColor,
                quoteBg: getComputedStyle(quote).backgroundColor,
                hasQuoteClass: quote.classList.contains('lk-quote-box'),
              };
            }"""
        )
        self.assertTrue(reader_layout["commentAbove"], reader_layout)
        self.assertTrue(reader_layout["hasQuoteClass"], reader_layout)
        self.assertEqual(reader_layout["commentBg"], "rgba(0, 0, 0, 0)", reader_layout)
        self.assertNotEqual(reader_layout["quoteBg"], reader_layout["cardBg"], reader_layout)
        self.assertNotEqual(reader_layout["quoteBg"], "rgba(0, 0, 0, 0)", reader_layout)

        # 5. Synth & Notes > Annotations (HighlightsPaneComponent): same comment-above-quote & quote-on-card check
        page.goto(f"{self.base_url}/notes", wait_until="domcontentloaded")
        page.locator("lk-synth-rail").get_by_role("tab", name="Annotations").click()
        hl_card = page.locator("lk-highlights-pane .hl-card").first
        expect(hl_card).to_be_visible(timeout=10000)
        hl_layout = hl_card.evaluate(
            """card => {
              const comment = card.querySelector('.hl-note-trigger');
              const quote = card.querySelector('.hl-quote');
              const cr = comment.getBoundingClientRect();
              const qr = quote.getBoundingClientRect();
              return {
                commentAbove: cr.bottom <= qr.top + 2,
                cardBg: getComputedStyle(card).backgroundColor,
                commentBg: getComputedStyle(comment).backgroundColor,
                quoteBg: getComputedStyle(quote).backgroundColor,
                hasQuoteClass: quote.classList.contains('lk-quote-box'),
              };
            }"""
        )
        self.assertTrue(hl_layout["commentAbove"], hl_layout)
        self.assertTrue(hl_layout["hasQuoteClass"], hl_layout)
        self.assertEqual(hl_layout["commentBg"], "rgba(0, 0, 0, 0)", hl_layout)
        self.assertNotEqual(hl_layout["quoteBg"], hl_layout["cardBg"], hl_layout)
        self.assertNotEqual(hl_layout["quoteBg"], "rgba(0, 0, 0, 0)", hl_layout)

        # 6. Settings Drawer: verify Image description LLM override & Describe on upload toggle persist
        page.locator("aside.rail").get_by_role("button", name="Settings", exact=True).click()
        drawer = page.locator('aside.drawer[aria-label="Settings"]')
        expect(drawer).to_be_visible(timeout=5000)
        drawer.locator("details.adv-models summary").first.click()
        vision_sel = drawer.locator('select[aria-label="Image description LLM"]')
        expect(vision_sel).to_be_visible(timeout=5000)
        self.assertIn("Use Primary LLM", vision_sel.locator("option").first.inner_text())
        with page.expect_response(lambda r: r.url.endswith("/api/settings") and r.request.method == "PATCH" and r.status == 200):
            vision_sel.select_option("anthropic/claude-sonnet")

        upload_cb = drawer.get_by_label("Describe PDF figure images automatically on upload")
        with page.expect_response(lambda r: r.url.endswith("/api/settings") and r.request.method == "PATCH" and r.status == 200):
            upload_cb.check()

        saved_cfg = self.ws.get_settings()
        self.assertEqual(saved_cfg.get("vision_model"), "anthropic/claude-sonnet")
        self.assertTrue(saved_cfg.get("describe_figures_on_upload"))

        self._assert_clean_browser(page, *errors)

    def test_grading_notes_comparison_chat_and_mermaid_fullscreen(self) -> None:
        """Grading Notes comparison chat (manuscripts + research scope, -> Note) and full-screen Mermaid viewer."""
        from playwright.sync_api import expect

        # Seed a grading note, a manuscript dossier, and a research source
        gn = notes_chats.upsert_note(
            self.ws,
            "cohort-compare-e2e",
            title="Cohort Comparison E2E",
            body_md="Initial rubric comparison draft.",
            scope="grading",
            actor="human",
        )
        tmp_dir = Path(self._tmp.name)
        paper_pdf = _make_pdf(
            tmp_dir / "ref-paper-e2e.pdf",
            ["Reference Method Paper", "Section 1: The benchmark achieved 91% accuracy on the cohort."],
        )
        ref_src = ingest.ingest_pdf(
            self.ws, paper_pdf, title="Reference Method Paper", authors=["R. Bench"], year=2025, actor="human"
        )
        ms_pdf = _make_pdf(
            tmp_dir / "student-ms-e2e.pdf",
            ["Student Thesis Draft E2E", "Results: Our pipeline achieved 88% accuracy on the same cohort."],
        )
        ms_src = ingest.ingest_pdf(
            self.ws, ms_pdf, title="Student Thesis Draft E2E", kind="manuscript", actor="human"
        )

        self.oc.answer = (
            "Comparison summary between Student Thesis Draft E2E and Reference Method Paper.\n\n"
            "```mermaid\n"
            "graph LR\n"
            "  MS[Student Draft 88%] --> CMP[Comparison]\n"
            "  REF[Reference Paper 91%] --> CMP\n"
            "```\n"
        )

        _ctx, page, *errors = self._open_authenticated_page()
        page.goto(f"{self.base_url}/grading/notes/{gn['slug']}", wait_until="domcontentloaded")
        expect(page.locator("lk-grading-notes")).to_be_visible(timeout=10000)

        # Start a new comparison chat from the Grading Notes sidebar -> opens Split view with active note attached
        page.locator("lk-workspace-chat-list").get_by_role("button", name="+ Chat").click()
        expect(page.locator("lk-chat-scope-bar")).to_be_visible(timeout=5000)
        expect(page.locator("lk-chat-scope-bar")).to_contain_text("Cohort Comparison E2E")

        # Open + Scope and select BOTH a Manuscript dossier AND a Research source
        page.locator("lk-chat-scope-bar").get_by_role("button", name="+ Scope").click()
        scope_pop = page.locator("lk-chat-scope-bar .popover-panel")
        expect(scope_pop).to_be_visible(timeout=5000)
        scope_pop.get_by_role("button", name=re.compile("Student Thesis Draft E2E")).click()
        scope_pop.get_by_role("button", name=re.compile("Reference Method Paper")).click()
        page.keyboard.press("Escape")
        expect(page.locator("lk-chat-scope-bar")).to_contain_text("Student Thesis Draft E2E")
        expect(page.locator("lk-chat-scope-bar")).to_contain_text("Reference Method Paper")

        # Grading comparison chat is read-only: Options and + Link buttons must not appear
        chat_panel = page.locator("lk-chat-panel")
        expect(chat_panel.get_by_role("button", name=re.compile("^Options"))).to_have_count(0)
        expect(chat_panel.get_by_role("button", name=re.compile(r"^\+ Link"))).to_have_count(0)

        # Send prompt and verify kind='grading' chat creation + Mermaid rendering in reply
        composer = chat_panel.locator('textarea[name="chatDraft"]')
        composer.fill("Compare accuracy across the thesis draft and reference paper")
        with page.expect_response(lambda r: r.url.endswith("/api/chats") and r.request.method == "POST" and r.status == 200) as create_ev:
            with page.expect_response(lambda r: r.url.endswith("/turn") and r.request.method == "POST" and r.status == 200):
                chat_panel.get_by_role("button", name="Send", exact=True).click()
        created_chat = create_ev.value.json()
        self.assertEqual(created_chat["kind"], "grading")
        self.assertIn(ms_src["id"], created_chat["scope"].get("manuscripts", []))
        self.assertIn(ref_src["id"], created_chat["scope"].get("sources", []))

        # Inline Mermaid diagram renders inside the chat reply
        mmd_card = chat_panel.locator("lk-safe-mermaid").first
        expect(mmd_card.locator(".mmd-canvas svg")).to_be_visible(timeout=15000)
        self._capture_moment(
            page,
            "grading_notes_comparison_chat",
            "Grading Notes Split view with manuscript + research scope bar and comparison chat Mermaid diagram",
            [
                "Scope bar displaying active note, 'Student Thesis Draft E2E', and 'Reference Method Paper' chips",
                "Rendered inline Mermaid SVG diagram inside assistant reply alongside note editor",
            ],
        )

        # Extend Mermaid figure to full screen
        mmd_card.get_by_role("button", name="Open Mermaid diagram in full screen").click()
        fs_backdrop = mmd_card.locator(".mmd-backdrop.mmd-fullscreen")
        expect(fs_backdrop).to_be_visible(timeout=5000)
        fs_modal = fs_backdrop.locator(".mmd-modal")
        fs_svg = fs_backdrop.locator(".mmd-modal-canvas svg")
        expect(fs_svg).to_be_visible(timeout=5000)
        self._capture_moment(
            page,
            "mermaid_fullscreen_modal",
            "Full-screen Mermaid diagram viewer modal with zoom controls and rendered SVG",
            [
                "Full-screen overlay covering viewport cleanly with readable zoom toolbar (Zoom in, 100%, Fit)",
                "Mermaid SVG diagram centered and legible without clipping or distortion",
            ],
        )

        fs_geom = page.evaluate(
            """() => {
              const modal = document.querySelector('.mmd-fullscreen .mmd-modal');
              const svg = document.querySelector('.mmd-fullscreen .mmd-modal-canvas svg');
              const mr = modal.getBoundingClientRect();
              const sr = svg.getBoundingClientRect();
              return {
                vw: window.innerWidth,
                vh: window.innerHeight,
                mw: mr.width,
                mh: mr.height,
                sw: sr.width,
                sh: sr.height,
                maxW: svg.style.maxWidth,
              };
            }"""
        )
        self.assertGreaterEqual(fs_geom["mw"], fs_geom["vw"] - 2, fs_geom)
        self.assertGreaterEqual(fs_geom["mh"], fs_geom["vh"] - 2, fs_geom)
        self.assertGreater(fs_geom["sw"], 100, fs_geom)
        self.assertGreater(fs_geom["sh"], 40, fs_geom)
        self.assertEqual(fs_geom["maxW"], "", fs_geom)

        # Full-screen zoom controls work and scale the diagram cleanly
        zoom_lbl = fs_modal.locator(".zoom-lbl")
        zoom_before = zoom_lbl.inner_text()
        fs_modal.get_by_role("button", name="Zoom in").click()
        expect(zoom_lbl).not_to_have_text(zoom_before, timeout=3000)
        fs_modal.get_by_role("button", name="100%", exact=True).click()
        expect(zoom_lbl).to_have_text("100%", timeout=3000)
        fs_modal.get_by_role("button", name="Fit", exact=True).click()
        expect(zoom_lbl).not_to_have_text("100%", timeout=3000)

        # Close full screen via Escape
        page.keyboard.press("Escape")
        expect(fs_backdrop).to_have_count(0)

        # Append reply to active grading note via -> Note (stays in scope='grading')
        with page.expect_response(lambda r: "/append" in r.url and r.request.method == "POST" and r.status == 200):
            chat_panel.get_by_role("button", name="→ Note").first.click()
        updated_note = notes_chats.get_note(self.ws, gn["slug"], scope="grading")
        self.assertIn("Comparison summary between Student Thesis Draft E2E", updated_note["body_md"])

        self._assert_clean_browser(page, *errors)

    def test_check_long_extraction_layout_and_split_resize(self) -> None:
        from playwright.sync_api import expect

        aim_quote = (
            "In this work, we investigate the effect of actively used context files on the resolution "
            "of real-world coding tasks. We evaluate agents both in popular and less-known repositories, "
            "and, importantly, with context files committed by repository developers. For this purpose, "
            "we construct a novel benchmark (Figure 1, left), CTXBEnch, comprising Python software "
            "engineering tasks created specifically from real GitHub issues across 12 recent and niche "
            "repositories, all featuring developer-committed context files alongside SWE-bench in three "
            "settings: without any context file, with automatically generated files, and with developer files."
        )
        finding_quote = (
            "To assess the usefulness of these overviews, we measure how quickly agents discover files "
            "relevant to the described issue I. In particular, we measure the average number of steps "
            "before the coding agent interacts with any file modified in the original PR patch X*. "
            "We exclude the 3% of instances in which the agent never interacts with any file modified "
            "in X*. Both on SWE-BENCH and CTXBEnch, and for all agents, the context files do not "
            "meaningfully reduce the number of required steps, as shown in Figure 4."
        )
        pdf = make_pdf(
            self.tmp_path / "context-files.pdf",
            [
                f"Evaluating AGENTS.md: Are Repository-Level Context Files Helpful for Coding Agents?\n{aim_quote}",
                f"Section 4.3 Relevant File Discovery\n{finding_quote}",
            ],
        )
        paper = ingest.ingest_pdf(
            self.ws,
            pdf,
            kind="paper",
            title="Evaluating AGENTS.md: Are Repository-Level Context Files Helpful for Coding Agents?",
            authors=["Thibaud Gloaguen", "Mark Mueller", "Martin Vechev"],
            year=2026,
            slug="agents-md-eval",
            actor="human",
        )
        sid = paper["id"]
        agent = {"actor": "agent", "model": "litellm/mock-strong"}
        q_aim = knowledge.add_quote(self.ws, sid, aim_quote, page=1, **agent)
        aim = sources.add_paper_rq(
            self.ws,
            sid,
            "How do actively used context files—developer-committed and automatically generated—affect coding agents' resolution of real-world tasks, behavior, and cost across popular and less-known repositories?",
            quote_id=q_aim["id"],
            **agent,
        )
        q_first = knowledge.add_quote(self.ws, sid, aim_quote[:120], page=1, **agent)
        f_first = knowledge.create_item(
            self.ws,
            kind="finding",
            statement="Benchmark spans 12 repositories with developer-committed context files.",
            source_id=sid,
            quote_ids=[q_first["id"]],
            paper_rq_ids=[aim["id"]],
            **agent,
        )
        q_long = knowledge.add_quote(self.ws, sid, finding_quote, page=2, **agent)
        f_long = knowledge.create_item(
            self.ws,
            kind="finding",
            statement=(
                "Context files did not meaningfully reduce the number of steps agents needed to first "
                "interact with files changed by the task, so the repository-overview content did not "
                "improve relevant-file discovery in the tested tasks."
            ),
            source_id=sid,
            quote_ids=[q_long["id"]],
            paper_rq_ids=[aim["id"]],
            **agent,
        )
        knowledge.add_objection(
            self.ws,
            f_long["id"],
            who="verifier",
            why=(
                "partly: The result is about steps to first interaction with a file in the original PR "
                "patch, not relevant-file discovery in general. Section 4.3 says, \"We exclude the 3% "
                "of instances in which the agent never interacts with any file modified in X*.\" The "
                "Figure 4 comparison varies whole context files, not the overview content alone, so it "
                "does not isolate the effect of that content. Limit the finding to the measured proxy "
                "and analyzed runs."
            ),
            actor="agent",
        )

        ctx, page, *errors = self._open_authenticated_page()
        try:
            page.goto(
                f"{self.base_url}/check?items={f_first['id']},{f_long['id']}&at=1&title=Check+extractions",
                wait_until="domcontentloaded",
            )
            aside = page.locator("aside[aria-label='Claim to check']")
            expect(aside.locator(".statement")).to_contain_text(
                "Context files did not meaningfully reduce the number of steps",
                timeout=10000,
            )
            expect(aside.locator(".objection")).to_contain_text("Limit the finding to the measured proxy", timeout=10000)
            expect(aside.locator("button.passage")).to_contain_text("To assess the usefulness of these overviews", timeout=10000)
            expect(aside.get_by_role("button", name="✓ Approve anyway")).to_be_visible(timeout=5000)
            expect(aside.get_by_role("button", name="Previous")).to_be_visible(timeout=5000)

            self._capture_moment(
                page,
                "check_long_extraction_top",
                "Check view on a long extraction with aim, verifier objection, verbatim passage, and docked action bar (top scroll)",
                [
                    "Left PDF viewer and right claim panel separated by a vertical split handle",
                    "Right panel displays badges, source link, bold claim, long aim, verifier objection, and docked Approve anyway / Reject / Edit / Skip / Previous buttons with zero overlap",
                ],
            )

            # Scroll the claim pane to the bottom so verifier objection + full passage sit directly above the docked action bar
            page.evaluate(
                """() => {
                  const sc = document.querySelector('.check-right-scroll');
                  if (sc) sc.scrollTop = sc.scrollHeight;
                }"""
            )
            page.wait_for_timeout(150)

            geom = page.evaluate(
                """() => {
                  const scroll = document.querySelector('.check-right-scroll');
                  const obj = document.querySelector('.check-right .objection');
                  const passage = document.querySelector('.check-right button.passage');
                  const pText = document.querySelector('.check-right .passage-text');
                  const bar = document.querySelector('.check-actions-bar');
                  const sr = scroll.getBoundingClientRect();
                  const or_ = obj.getBoundingClientRect();
                  const pr = passage.getBoundingClientRect();
                  const tr = pText.getBoundingClientRect();
                  const br = bar.getBoundingClientRect();
                  return {
                    scrollOverflowY: scroll.scrollHeight - scroll.clientHeight,
                    scrollOverflowX: scroll.scrollWidth - scroll.clientWidth,
                    scrollBottom: sr.bottom,
                    barTop: br.top,
                    objBottom: or_.bottom,
                    passageTop: pr.top,
                    passageBottom: pr.bottom,
                    passageHeight: pr.height,
                    textTop: tr.top,
                    textBottom: tr.bottom,
                    textHeight: tr.height,
                  };
                }"""
            )
            # Scroll container actually overflows vertically (does not crush children) and has no horizontal overflow
            self.assertGreater(geom["scrollOverflowY"], 20, geom)
            self.assertLessEqual(geom["scrollOverflowX"], 2, geom)
            # Passage button expands to wrap all of its text (regression: previously shrunk to 32px)
            self.assertGreaterEqual(geom["passageHeight"], geom["textHeight"], geom)
            self.assertLessEqual(geom["passageTop"], geom["textTop"] + 1, geom)
            self.assertGreaterEqual(geom["passageBottom"], geom["textBottom"] - 1, geom)
            # Zero overlap between verifier objection, passage, and docked action bar
            self.assertLessEqual(geom["objBottom"], geom["passageTop"] + 1, geom)
            self.assertLessEqual(geom["scrollBottom"], geom["barTop"] + 1, geom)
            self.assertLessEqual(geom["passageBottom"], geom["barTop"] + 1, geom)

            self._capture_moment(
                page,
                "check_long_extraction_scrolled",
                "Check view scrolled to bottom showing verifier objection and full verbatim passage cleanly above docked action buttons",
                [
                    "Amber verifier objection box cleanly separated above the full multi-line passage box with left border",
                    "Docked action bar (Approve anyway, Reject, Edit, Skip, Previous) cleanly separated below the scrollable content with zero text overlap",
                ],
            )

            # Dragging the vertical split handle resizes the PDF reader and claim panel, and double-click resets it
            left_pane = page.locator(".check-left")
            handle = page.locator(".split-handle")
            before_w = left_pane.bounding_box()["width"]
            hbox = handle.bounding_box()
            cx = hbox["x"] + hbox["width"] / 2
            cy = hbox["y"] + hbox["height"] / 2
            page.mouse.move(cx, cy)
            page.mouse.down()
            page.mouse.move(cx - 140, cy, steps=6)
            page.mouse.up()
            after_w = left_pane.bounding_box()["width"]
            self.assertLess(after_w, before_w - 80)
            handle.dblclick()
            expect(handle).to_have_attribute("aria-valuenow", "60", timeout=5000)
            reset_w = left_pane.bounding_box()["width"]
            self.assertAlmostEqual(reset_w, before_w, delta=15)

            self._assert_clean_browser(page, *errors)
        finally:
            ctx.close()

    def test_collections_proposed_additions_reader_approve_and_exclude(self) -> None:
        """Collections view shows AI-proposed additions per collection with reader overlay, approve, and exclude."""
        from playwright.sync_api import expect

        col_sleep = sources.upsert_collection(
            self.ws, "Sleep", "Slow-wave and REM sleep consolidation studies", actor="human"
        )
        col_rem = sources.upsert_collection(
            self.ws, "REM Sleep", "REM oscillations and dreaming", parent_id=col_sleep["id"], actor="human"
        )
        col_mem = sources.upsert_collection(
            self.ws, "Memory", "Long-term memory consolidation", actor="human"
        )

        p_assigned = ingest.ingest_pdf(
            self.ws,
            _make_pdf(
                self.tmp_path / "col-prop-assigned.pdf",
                ["Baseline Sleep Architecture", "Slow-wave activity predicts overnight consolidation."],
            ),
            title="Baseline Sleep Architecture",
            year=2023,
            actor="human",
        )
        p_spindles = ingest.ingest_pdf(
            self.ws,
            _make_pdf(
                self.tmp_path / "col-prop-spindles.pdf",
                [
                    "Spindle-Coupled Hippocampal Replay",
                    "Abstract: Sleep spindles synchronized with slow oscillations coordinate hippocampal-neocortical replay during NREM sleep.",
                ],
            ),
            title="Spindle-Coupled Hippocampal Replay",
            year=2025,
            actor="human",
        )
        p_offtopic = ingest.ingest_pdf(
            self.ws,
            _make_pdf(
                self.tmp_path / "col-prop-offtopic.pdf",
                [
                    "Circadian Meal Timing and Metabolism",
                    "Abstract: Time-restricted feeding alters metabolic rhythms independently of sleep duration.",
                ],
            ),
            title="Circadian Meal Timing and Metabolism",
            year=2024,
            actor="human",
        )
        p_rem = ingest.ingest_pdf(
            self.ws,
            _make_pdf(
                self.tmp_path / "col-prop-rem.pdf",
                [
                    "REM Theta Synchronization in Emotional Memory",
                    "Abstract: Phasic REM theta coherence predicts selective retention of emotional memories.",
                ],
            ),
            title="REM Theta Synchronization in Emotional Memory",
            year=2025,
            actor="human",
        )

        sources.add_to_collection(
            self.ws,
            p_assigned["id"],
            col_sleep["name"],
            reason="Foundational baseline for slow-wave consolidation.",
            actor="human",
        )
        proposals.upsert_collection_proposal(
            self.ws,
            p_spindles["id"],
            add=[col_sleep["name"], col_mem["name"]],
            reasons={
                col_sleep["name"]: "Sleep spindles synchronized with slow oscillations coordinate hippocampal-neocortical replay during NREM sleep.",
                col_mem["name"]: "Hippocampal-neocortical replay drives long-term memory consolidation.",
            },
            actor="agent",
            model="openai/gpt-5",
        )
        proposals.upsert_collection_proposal(
            self.ws,
            p_offtopic["id"],
            add=[col_sleep["name"]],
            reasons={col_sleep["name"]: "Mentions sleep duration as a control variable in circadian feeding trials."},
            actor="agent",
            model="openai/gpt-5",
        )
        proposals.upsert_collection_proposal(
            self.ws,
            p_rem["id"],
            add=[col_rem["name"]],
            reasons={col_rem["name"]: "Phasic REM theta coherence predicts selective retention of emotional memories."},
            actor="agent",
            model="heuristic",
        )

        ctx, page, *errors = self._open_authenticated_page()
        try:
            page.goto(f"{self.base_url}/collections/{col_sleep['id']}", wait_until="domcontentloaded")
            proposed_card = page.locator('section[aria-label="AI-proposed additions"]')
            expect(proposed_card).to_be_visible(timeout=10000)
            expect(proposed_card).to_contain_text("Spindle-Coupled Hippocampal Replay", timeout=10000)
            expect(proposed_card).to_contain_text("Circadian Meal Timing and Metabolism")
            expect(proposed_card).to_contain_text("REM Theta Synchronization in Emotional Memory")
            expect(proposed_card).to_contain_text("→ REM Sleep")

            # Sidebar shows +N pending badges per collection
            sidebar = page.locator("aside.col-sidebar")
            expect(sidebar).to_contain_text("+3")
            expect(sidebar).to_contain_text("+1")

            # Verify 'Include sub-collections' toggle in header scopes both proposed additions and assigned sources
            sub_toggle = page.locator("header.detail-head label.sub-scope-toggle input[type='checkbox']")
            expect(sub_toggle).to_be_checked()
            sub_toggle.uncheck()
            expect(proposed_card).not_to_contain_text("REM Theta Synchronization in Emotional Memory", timeout=10000)
            sub_toggle.check()
            expect(proposed_card).to_contain_text("REM Theta Synchronization in Emotional Memory", timeout=10000)

            self._capture_moment(
                page,
                "collections_proposed_additions",
                "Collections view for 'Sleep' showing sidebar +N pending badges, header Include sub-collections toggle, AI-Proposed Additions card (direct and sub-collection targets with Reader/Approve/Exclude actions), and Assigned Sources below",
                [
                    "Sidebar collection tree showing 'Sleep' (+3), nested 'REM Sleep' (+1), and 'Memory' (+1)",
                    "AI-Proposed Additions card listing 3 suggested papers with relevance reasons, sub-collection chip '→ REM Sleep', and Reader / ✓ Approve / red Exclude buttons",
                    "Assigned Sources section below showing 'Assigned Sources (1)'",
                ],
            )

            # 1. Jump to reader overlay from a proposed addition
            spindle_row = proposed_card.locator("article.proposed-row", has_text="Spindle-Coupled Hippocampal Replay")
            spindle_row.locator("button", has_text="Reader").click()
            dialog = page.locator('section.modal[role="dialog"]')
            expect(dialog).to_be_visible(timeout=10000)
            expect(dialog).to_contain_text("Spindle-Coupled Hippocampal Replay")
            page_img = dialog.locator("img.page-img")
            expect(page_img).to_be_visible(timeout=10000)
            page.wait_for_function(
                """() => {
                  const img = document.querySelector('section.modal img.page-img');
                  return Boolean(img && img.complete && img.naturalWidth > 0);
                }""",
                timeout=10000,
            )

            self._capture_moment(
                page,
                "collections_proposed_reader_overlay",
                "Reader overlay modal opened from an AI-proposed collection addition showing the PDF page preview and Open in Reader action",
                [
                    "Modal dialog displaying 'Spindle-Coupled Hippocampal Replay' with rendered PDF page image",
                    "Top-right 'Open in Reader →' and close (✕) buttons visible and unclipped",
                ],
            )

            dialog.get_by_role("button", name="Close modal").click()
            expect(dialog).to_have_count(0, timeout=5000)

            # 2. Approve Spindle-Coupled Hippocampal Replay -> moves into Assigned Sources with reason, while staying open for Memory
            spindle_row.locator("button.primary", has_text="Approve").click()
            expect(proposed_card).not_to_contain_text("Spindle-Coupled Hippocampal Replay", timeout=10000)
            expect(page.locator("section.papers-section")).to_contain_text("Spindle-Coupled Hippocampal Replay", timeout=10000)
            expect(page.locator("section.papers-section")).to_contain_text("hippocampal-neocortical replay")

            # Verify sibling collection 'Memory' still has its proposed addition intact
            sidebar.locator("button.tree-select-btn", has_text="Memory").click()
            expect(page.locator('section[aria-label="AI-proposed additions"]')).to_contain_text(
                "Spindle-Coupled Hippocampal Replay", timeout=10000
            )

            # 3. Return to Sleep and exclude Circadian Meal Timing -> disappears without being added
            sidebar.locator("button.tree-select-btn", has_text="Sleep").first.click()
            expect(proposed_card).to_contain_text("Circadian Meal Timing and Metabolism", timeout=10000)
            offtopic_row = proposed_card.locator("article.proposed-row", has_text="Circadian Meal Timing and Metabolism")
            offtopic_row.locator("button", has_text="Exclude").click()
            expect(proposed_card).not_to_contain_text("Circadian Meal Timing and Metabolism", timeout=10000)
            expect(page.locator("section.papers-section")).not_to_contain_text("Circadian Meal Timing and Metabolism")
            expect(proposed_card).to_contain_text("REM Theta Synchronization in Emotional Memory")

            self._capture_moment(
                page,
                "collections_proposed_after_actions",
                "Collections view for 'Sleep' after approving 'Spindle-Coupled Hippocampal Replay' and excluding 'Circadian Meal Timing and Metabolism'",
                [
                    "AI-Proposed Additions card now has 1 remaining item ('REM Theta Synchronization in Emotional Memory' with '→ REM Sleep' chip)",
                    "Assigned Sources table includes both 'Baseline Sleep Architecture' and newly approved 'Spindle-Coupled Hippocampal Replay' with its relevance note",
                    "Excluded paper 'Circadian Meal Timing and Metabolism' does not appear in either section",
                ],
            )

            self._assert_clean_browser(page, *errors)
        finally:
            ctx.close()


if __name__ == "__main__":
    unittest.main()

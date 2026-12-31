"""Unit tests for on-demand E2E visual screenshot capture and manifest safety."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from tests import _visual_eval as ve


class _FakePage:
    def __init__(self, route: str = "/desk", *, broken_eval: bool = False) -> None:
        self.route = route
        self.broken_eval = broken_eval
        self.screenshots: list[dict] = []

    def evaluate(self, script: str):
        if self.broken_eval:
            raise RuntimeError("page navigated")
        if "brokenImages" in script:
            return {
                "route": self.route,
                "viewport": {"width": 1280, "height": 720},
                "scroll": {
                    "scroll_width": 1280,
                    "scroll_height": 720,
                    "horizontal_overflow": False,
                    "vertical_overflow": False,
                },
                "broken_images": [],
                "empty_svgs": 0,
                "active_dialogs": 0,
            }
        return None

    def screenshot(self, *, path: str, full_page: bool = False, animations: str = "disabled") -> None:
        p = Path(path)
        p.write_bytes(b"\x89PNG\r\n\x1a\nfake")
        self.screenshots.append({"path": p, "full_page": full_page, "animations": animations})


class TestVisualEvalHelper(unittest.TestCase):
    def setUp(self) -> None:
        ve.reset_recorders()

    def tearDown(self) -> None:
        ve.reset_recorders()

    def test_disabled_by_default_is_noop(self) -> None:
        for val in ("", "0", "false", "NO", "off"):
            env = {"LITKIT_E2E_SCREENSHOTS": val}
            self.assertIsNone(ve.resolve_screenshot_dir(env))
            self.assertFalse(ve.is_enabled(env))
            page = _FakePage()
            res = ve.capture_moment(
                page,
                "desk_home",
                test_name="test_example",
                moment="Desk view",
                expected_state=["Desk heading"],
                env=env,
            )
            self.assertIsNone(res)
            self.assertEqual(page.screenshots, [])

    def test_resolve_dir_truthy_override_tilde_and_direct_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            custom = Path(tmp) / "shots"
            self.assertEqual(
                ve.resolve_screenshot_dir({"LITKIT_E2E_SCREENSHOTS": "1"}),
                ve.DEFAULT_SCREENSHOT_DIR.resolve(),
            )
            self.assertEqual(
                ve.resolve_screenshot_dir({"LITKIT_E2E_SCREENSHOTS": "true", "LITKIT_E2E_SCREENSHOT_DIR": str(custom)}),
                custom.resolve(),
            )
            self.assertEqual(
                ve.resolve_screenshot_dir({"LITKIT_E2E_SCREENSHOTS": str(custom)}),
                custom.resolve(),
            )
            tilde_dir = ve.resolve_screenshot_dir({"LITKIT_E2E_SCREENSHOTS": "~/litkit-shots"})
            self.assertEqual(tilde_dir, (Path.home() / "litkit-shots").resolve())

    def test_capture_preserves_unrelated_pngs_and_cleans_only_prior_manifest_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "shots"
            out_dir.mkdir()
            unrelated = out_dir / "keep_me.png"
            unrelated.write_bytes(b"user-png")
            prior_litkit = out_dir / "01_old_shot.png"
            prior_litkit.write_bytes(b"old-litkit-png")
            (out_dir / "manifest.json").write_text(
                json.dumps({
                    "tool": ve.MANIFEST_TOOL,
                    "schema_version": 1,
                    "captures": [
                        {"file": "01_old_shot.png"},
                        {"file": "../escape.png"},
                    ],
                }),
                encoding="utf-8",
            )
            env = {"LITKIT_E2E_SCREENSHOTS": str(out_dir)}

            page = _FakePage("/sources")
            e1 = ve.capture_moment(
                page,
                "Sources Library!",
                test_name="test_journey",
                moment="Sources table populated",
                expected_state=["Uploaded paper visible", "Upload strip visible"],
                env=env,
            )
            self.assertIsNotNone(e1)
            self.assertTrue(unrelated.exists(), "unrelated PNG in custom dir must never be deleted")
            self.assertFalse(prior_litkit.exists(), "prior litkit-manifest PNG should be cleaned on fresh run")
            self.assertEqual(e1["file"], "01_sources_library.png")
            self.assertTrue((out_dir / e1["file"]).is_file())
            self.assertEqual(e1["route"], "/sources")
            self.assertEqual(page.screenshots[0]["animations"], "disabled")

            # Duplicate moment name gets deterministic suffix
            e2 = ve.capture_moment(
                _FakePage("/desk", broken_eval=True),
                "Sources Library!",
                test_name="test_journey",
                moment="Second capture",
                expected_state=["Desk visible"],
                full_page=True,
                ignore_dynamic=["job timestamps"],
                env=env,
            )
            self.assertEqual(e2["id"], "sources_library_2")
            self.assertEqual(e2["file"], "02_sources_library_2.png")
            self.assertTrue(e2["full_page"])
            self.assertEqual(e2["dom_hints"], {})

            manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["tool"], ve.MANIFEST_TOOL)
            self.assertEqual(manifest["schema_version"], ve.MANIFEST_SCHEMA_VERSION)
            self.assertEqual(len(manifest["captures"]), 2)
            self.assertEqual(manifest["captures"][1]["ignore_dynamic"], ["job timestamps"])

            # Append mode in a fresh process keeps prior captures
            ve.reset_recorders()
            e3 = ve.capture_moment(
                _FakePage("/knowledge"),
                "knowledge_tab",
                test_name="test_knowledge",
                moment="Knowledge table",
                expected_state=["Claims table"],
                env={"LITKIT_E2E_SCREENSHOTS": str(out_dir), "LITKIT_E2E_SCREENSHOT_APPEND": "1"},
            )
            self.assertEqual(e3["index"], 3)
            manifest2 = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(len(manifest2["captures"]), 3)

    def test_refuses_to_overwrite_foreign_manifest_in_custom_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "foreign"
            out_dir.mkdir()
            foreign = out_dir / "manifest.json"
            foreign_text = '{"name": "some-other-app"}'
            foreign.write_text(foreign_text, encoding="utf-8")

            page = _FakePage("/desk")
            with self.assertRaisesRegex(ValueError, "non-litkit manifest.json"):
                ve.capture_moment(
                    page,
                    "desk_home",
                    test_name="test_example",
                    moment="Desk view",
                    expected_state=["Desk heading"],
                    env={"LITKIT_E2E_SCREENSHOTS": str(out_dir)},
                )
            self.assertEqual(foreign.read_text(encoding="utf-8"), foreign_text)
            self.assertEqual(page.screenshots, [])


if __name__ == "__main__":
    unittest.main()

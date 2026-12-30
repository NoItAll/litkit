---
name: e2e-visual-eval
description: >-
  Run litkit's Playwright browser E2E tests with on-demand screenshots
  (LITKIT_E2E_SCREENSHOTS=1) and visually evaluate each captured screenshot
  for layout breaks, overlap/clipping, broken UI, or state mismatches while
  ignoring normal dynamic data, returning a structured pass/fail report.
  Use whenever the user asks to run E2E visual evaluation, capture and
  inspect E2E screenshots, or check the UI for visual/UX defects via E2E tests.
---

# E2E Visual Evaluation

Run browser E2E tests with on-demand screenshot capture, inspect every captured PNG visually alongside its `manifest.json` metadata, and return a structured pass/fail evaluation report.

## 1. Run E2E Tests with Screenshots

Screenshots are **off by default** and created only when `LITKIT_E2E_SCREENSHOTS` is set:
- `LITKIT_E2E_SCREENSHOTS=1` writes PNGs + `manifest.json` to `.e2e-screenshots/` (or `$LITKIT_E2E_SCREENSHOT_DIR`).
- `LITKIT_E2E_SCREENSHOTS=/custom/path` writes directly to that directory.
- Each fresh test invocation clears previous PNGs and `manifest.json` in the target directory unless `LITKIT_E2E_SCREENSHOT_APPEND=1` is set.

Run either the full browser E2E suite or a targeted subset (`-k <pattern>`):

```sh
# Standard runner (when Playwright + built ui/dist/browser exist on host):
LITKIT_BROWSER_E2E=1 LITKIT_E2E_SCREENSHOTS=1 tests/run tests.test_browser_e2e

# Targeted subset:
LITKIT_BROWSER_E2E=1 LITKIT_E2E_SCREENSHOTS=1 tests/run tests.test_browser_e2e -k test_full_user_journey
```

If running in an environment without host Python/Playwright (Docker-only sandbox), ensure the E2E container has both Playwright Chromium and current `requirements.txt` packages (`pypdf`, `pypdfium2`, etc.), mount the repo at `/work`, and pass `-e LITKIT_BROWSER_E2E=1 -e LITKIT_E2E_SCREENSHOTS=1`. Ensure `ui/dist/browser/index.html` reflects current `ui/src/` before evaluating UI changes.

If the E2E test run itself fails before finishing, report the test failure alongside any screenshots that were captured.

## 2. Read the Capture Manifest

Read `<screenshot_dir>/manifest.json` (default: `.e2e-screenshots/manifest.json`). Each entry in `captures` includes:
- `id`, `file`, `test`, `route`, `moment`
- `expected_state`: UI elements and state that MUST be visible/coherent
- `ignore_dynamic`: capture-specific dynamic data to ignore (in addition to `default_ignore_dynamic`)
- `dom_hints`: automated layout telemetry (`viewport`, `scroll.horizontal_overflow`, `broken_images`, `empty_svgs`, `active_dialogs`)

## 3. Visually Inspect Every Screenshot

Read each PNG file listed in `manifest.json` using `read_file` with `ImageOptions: {"MediaResolution": "high"}` (batch multiple reads in parallel to minimize turns).

Evaluate every screenshot against **all four defect categories**:

| Category | What to Flag |
|---|---|
| `layout_break` | Broken grid/flexbox alignment, unintended horizontal overflow (`scroll.horizontal_overflow`), crushed/zero-width panes, misaligned headers/toolbars, unstyled/raw HTML fallback, dead empty voids |
| `overlap_clipping` | Overlapping text/buttons/badges, clipped labels/headings/controls, popovers/modals/drawers cut off by viewport or `overflow: hidden`, z-index stacking glitches |
| `broken_ui` | Broken images (`broken_images` non-empty or blank PDF page/thumbnail), empty/unrendered SVG diagrams (`empty_svgs` or blank Mermaid/Evidence Map), unreadable text contrast, missing icons/controls, raw template tokens (`{{...}}`) or unescaped HTML artifacts |
| `state_mismatch` | Visible UI does not match `expected_state` or `moment` (wrong active route/tab, missing expected data/alert/modal/drawer, stuck loading state, wrong badge/status) |

### Severity Levels
- `critical`: Unusable UI, blocked interaction, major missing/broken content, severe overlap hiding primary controls, or clear state mismatch.
- `major`: Clear visual/layout break, clipped/overlapping text or controls, broken secondary visual element, or noticeable misalignment degrading UX.
- `minor`: Subtle spacing/alignment defect or minor truncation that does not block usage.

### Ignore Normal Dynamic Data
Do **NOT** flag differences caused by normal test runtime data unless they trigger a real visual defect (such as text overflow or clipping):
- Ephemeral localhost ports (`127.0.0.1:<port>`)
- Generated entity IDs and random slugs (`src-`, `it-`, `qt-`, `chat-`, `rev-`, `job-`)
- Timestamps and relative dates
- Mock LLM model identifiers and canned replies (`MockOpenCode`, `litellm/mock-*`, `anthropic/claude-sonnet`)
- Minor headless Chromium / OS font rasterization differences
- Any capture-specific items listed in `manifest.json`'s `ignore_dynamic`

## 4. Return Brief Structured Pass/Fail Overview

Return a concise pass/fail report — do **not** dump a full JSON blob at the end (only include JSON if the user explicitly asks for it):

1. **Verdict line**: overall **PASS** or **FAIL**, screenshot counts (`X passed, Y failed of N`), and severity totals (`critical / major / minor`). If any E2E tests failed before reaching moments, note those test names briefly.
2. **Failed items overview** (omit if all passed): group or list only the failing screenshots/defects concisely, with:
   - Clickable `file://` links to the failing PNG(s)
   - Defect category (`layout_break`, `overlap_clipping`, `broken_ui`, `state_mismatch`) and severity (`critical`, `major`, `minor`)
   - Exact location and a brief expected vs. observed summary
3. **Passed summary**: one short line noting passed screenshots (no per-screenshot boilerplate for passing views).

Rules:
- A screenshot fails iff at least one real visual/UX defect is present; overall status is **FAIL** if any screenshot fails, **PASS** only when all screenshots have zero defects.
- Report only defects observed in the screenshots or corroborated by `dom_hints`; ignore normal dynamic data and do not invent speculative issues.
- The structured schema in `tests._visual_eval.validate_eval_report(...)` remains available if programmatic JSON output is explicitly requested.

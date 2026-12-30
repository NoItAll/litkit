"""On-demand Playwright E2E screenshot capture, manifest recording, and visual-eval report validation.

Enabled ONLY when ``LITKIT_E2E_SCREENSHOTS`` is set to a truthy value (``1``, ``true``, ``yes`` ->
``$LITKIT_E2E_SCREENSHOT_DIR`` or ``<repo>/.e2e-screenshots``) or directly to an output directory
path. When unset or falsy, every capture call is a zero-cost no-op.
"""
from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SCREENSHOT_DIR = ROOT / ".e2e-screenshots"
MANIFEST_SCHEMA_VERSION = 1

EVAL_CATEGORIES = ("layout_break", "overlap_clipping", "broken_ui", "state_mismatch")
EVAL_SEVERITIES = ("critical", "major", "minor")
EVAL_STATUSES = ("PASS", "FAIL")

DEFAULT_IGNORE_DYNAMIC = [
    "ephemeral localhost host/port (127.0.0.1:<port>)",
    "generated entity IDs and random slugs (src-, it-, qt-, chat-, rev-, job-)",
    "timestamps and relative dates",
    "mock LLM model names and canned replies (MockOpenCode / litellm/mock-*)",
    "minor OS or headless Chromium font anti-aliasing and sub-pixel metric differences",
]

_FALSY = {"", "0", "false", "no", "off"}
_TRUTHY_FLAG = {"1", "true", "yes", "on"}
_SLUG_RE = re.compile(r"[^a-z0-9]+")

_DOM_HINTS_JS = """() => {
  const docEl = document.documentElement;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const sw = docEl ? docEl.scrollWidth : vw;
  const sh = docEl ? docEl.scrollHeight : vh;
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0 && (r.width > 0 || r.height > 0);
  };
  const brokenImages = [];
  for (const img of document.querySelectorAll('img')) {
    const rawSrc = (img.getAttribute('src') || '').trim();
    if (!rawSrc && (img.getAttribute('aria-hidden') === 'true' || img.classList.contains('cm-widgetBuffer'))) continue;
    const cs = getComputedStyle(img);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    if (img.complete && img.naturalWidth === 0) {
      let srcPath = rawSrc;
      try { srcPath = rawSrc ? new URL(img.src).pathname : ''; } catch {}
      brokenImages.push({ src: srcPath, alt: img.alt || '' });
    }
  }
  let emptySvgs = 0;
  for (const svg of document.querySelectorAll('svg')) {
    const cs = getComputedStyle(svg);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = svg.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) emptySvgs += 1;
  }
  let activeDialogs = 0;
  for (const dlg of document.querySelectorAll('[role="dialog"]')) {
    if (isVisible(dlg)) activeDialogs += 1;
  }
  return {
    route: window.location.pathname + window.location.search,
    viewport: { width: vw, height: vh },
    scroll: {
      scroll_width: sw,
      scroll_height: sh,
      horizontal_overflow: sw > vw + 1,
      vertical_overflow: sh > vh + 1,
    },
    broken_images: brokenImages,
    empty_svgs: emptySvgs,
    active_dialogs: activeDialogs,
  };
}"""

_SETTLE_JS = """() => new Promise((resolve) => {
  const done = () => requestAnimationFrame(() => requestAnimationFrame(resolve));
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(done, done);
  } else {
    done();
  }
})"""


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def sanitize_slug(name: str) -> str:
    slug = _SLUG_RE.sub("_", name.strip().lower()).strip("_")
    return slug or "moment"


def resolve_screenshot_dir(env: dict[str, str] | None = None) -> Path | None:
    """Return the target directory if on-demand E2E screenshots are enabled, else None."""
    src = os.environ if env is None else env
    raw = (src.get("LITKIT_E2E_SCREENSHOTS") or "").strip()
    low = raw.lower()
    if low in _FALSY:
        return None
    if low in _TRUTHY_FLAG:
        override = (src.get("LITKIT_E2E_SCREENSHOT_DIR") or "").strip()
        target = Path(override) if override else DEFAULT_SCREENSHOT_DIR
    else:
        target = Path(raw)
    if not target.is_absolute():
        target = ROOT / target
    return target.resolve()


def is_enabled(env: dict[str, str] | None = None) -> bool:
    return resolve_screenshot_dir(env) is not None


class ScreenshotRecorder:
    """Manages on-demand PNG captures and atomic ``manifest.json`` updates for one output directory."""

    def __init__(self, out_dir: Path, *, append: bool = False) -> None:
        self.out_dir = out_dir
        self.manifest_path = out_dir / "manifest.json"
        self._captures: list[dict[str, Any]] = []
        self._used_ids: set[str] = set()
        self.out_dir.mkdir(parents=True, exist_ok=True)

        if append and self.manifest_path.is_file():
            try:
                existing = json.loads(self.manifest_path.read_text(encoding="utf-8"))
                for item in existing.get("captures") or []:
                    if isinstance(item, dict):
                        self._captures.append(item)
                        if isinstance(item.get("id"), str):
                            self._used_ids.add(item["id"])
            except Exception:  # noqa: BLE001
                self._captures = []
                self._used_ids = set()
        else:
            for png in self.out_dir.glob("*.png"):
                png.unlink(missing_ok=True)
            self.manifest_path.unlink(missing_ok=True)

    def _next_id(self, raw_name: str) -> str:
        base = sanitize_slug(raw_name)
        cid = base
        suffix = 2
        while cid in self._used_ids:
            cid = f"{base}_{suffix}"
            suffix += 1
        self._used_ids.add(cid)
        return cid

    def capture(
        self,
        page: Any,
        name: str,
        *,
        test_name: str,
        moment: str,
        expected_state: list[str],
        full_page: bool = False,
        ignore_dynamic: list[str] | None = None,
    ) -> dict[str, Any]:
        """Settle paint, collect lightweight DOM hints, take PNG screenshot, and update manifest.json."""
        try:
            page.evaluate(_SETTLE_JS)
        except Exception:  # noqa: BLE001
            pass

        dom_hints: dict[str, Any] = {}
        try:
            raw_hints = page.evaluate(_DOM_HINTS_JS)
            if isinstance(raw_hints, dict):
                dom_hints = raw_hints
        except Exception:  # noqa: BLE001
            dom_hints = {}

        idx = len(self._captures) + 1
        cid = self._next_id(name)
        filename = f"{idx:02d}_{cid}.png"
        out_path = self.out_dir / filename

        page.screenshot(path=str(out_path), full_page=full_page, animations="disabled")

        entry: dict[str, Any] = {
            "index": idx,
            "id": cid,
            "file": filename,
            "test": test_name,
            "route": dom_hints.get("route", ""),
            "moment": moment,
            "expected_state": list(expected_state),
            "ignore_dynamic": list(ignore_dynamic or []),
            "full_page": bool(full_page),
            "captured_at": _utc_now(),
            "dom_hints": dom_hints,
        }
        self._captures.append(entry)
        self._write_manifest()
        return entry

    def _write_manifest(self) -> None:
        payload = {
            "schema_version": MANIFEST_SCHEMA_VERSION,
            "generated_at": _utc_now(),
            "screenshot_dir": str(self.out_dir),
            "default_ignore_dynamic": list(DEFAULT_IGNORE_DYNAMIC),
            "captures": self._captures,
        }
        tmp = self.out_dir / ".manifest.json.tmp"
        tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, self.manifest_path)


_RECORDERS: dict[Path, ScreenshotRecorder] = {}


def reset_recorders() -> None:
    """Clear in-process recorder cache (used by unit tests)."""
    _RECORDERS.clear()


def capture_moment(
    page: Any,
    name: str,
    *,
    test_name: str,
    moment: str,
    expected_state: list[str],
    full_page: bool = False,
    ignore_dynamic: list[str] | None = None,
    env: dict[str, str] | None = None,
) -> dict[str, Any] | None:
    """Capture a core E2E moment screenshot if ``LITKIT_E2E_SCREENSHOTS`` is enabled; otherwise no-op."""
    out_dir = resolve_screenshot_dir(env)
    if out_dir is None:
        return None
    rec = _RECORDERS.get(out_dir)
    if rec is None:
        src = os.environ if env is None else env
        append = (src.get("LITKIT_E2E_SCREENSHOT_APPEND") or "").strip().lower() in _TRUTHY_FLAG
        rec = ScreenshotRecorder(out_dir, append=append)
        _RECORDERS[out_dir] = rec
    return rec.capture(
        page,
        name,
        test_name=test_name,
        moment=moment,
        expected_state=expected_state,
        full_page=full_page,
        ignore_dynamic=ignore_dynamic,
    )


def validate_eval_report(report: dict[str, Any]) -> list[str]:
    """Validate a structured agent visual evaluation report; returns a list of schema error messages (empty = valid)."""
    errors: list[str] = []
    if not isinstance(report, dict):
        return ["report must be a JSON object"]

    status = report.get("status")
    if status not in EVAL_STATUSES:
        errors.append(f"report.status must be one of {EVAL_STATUSES}, got {status!r}")

    results = report.get("results")
    if not isinstance(results, list):
        errors.append("report.results must be a list")
        return errors

    passed_count = 0
    failed_count = 0
    sev_counts = {s: 0 for s in EVAL_SEVERITIES}

    for i, item in enumerate(results):
        prefix = f"results[{i}]"
        if not isinstance(item, dict):
            errors.append(f"{prefix} must be an object")
            continue
        for req in ("id", "file", "status", "defects"):
            if req not in item:
                errors.append(f"{prefix} missing required key {req!r}")
        item_status = item.get("status")
        if item_status not in EVAL_STATUSES:
            errors.append(f"{prefix}.status must be one of {EVAL_STATUSES}, got {item_status!r}")
        defects = item.get("defects")
        if not isinstance(defects, list):
            errors.append(f"{prefix}.defects must be a list")
            continue

        if item_status == "PASS":
            passed_count += 1
            if defects:
                errors.append(f"{prefix} has status PASS but non-empty defects")
        elif item_status == "FAIL":
            failed_count += 1
            if not defects:
                errors.append(f"{prefix} has status FAIL but empty defects")

        for j, d in enumerate(defects):
            dp = f"{prefix}.defects[{j}]"
            if not isinstance(d, dict):
                errors.append(f"{dp} must be an object")
                continue
            for req in ("category", "severity", "location", "description"):
                if not isinstance(d.get(req), str) or not d[req].strip():
                    errors.append(f"{dp}.{req} must be a non-empty string")
            if d.get("category") not in EVAL_CATEGORIES:
                errors.append(f"{dp}.category must be one of {EVAL_CATEGORIES}, got {d.get('category')!r}")
            sev = d.get("severity")
            if sev not in EVAL_SEVERITIES:
                errors.append(f"{dp}.severity must be one of {EVAL_SEVERITIES}, got {sev!r}")
            else:
                sev_counts[sev] += 1

    expected_overall = "FAIL" if failed_count > 0 else "PASS"
    if status in EVAL_STATUSES and status != expected_overall:
        errors.append(f"report.status is {status!r} but results imply {expected_overall!r}")

    summary = report.get("summary")
    if not isinstance(summary, dict):
        errors.append("report.summary must be an object")
    else:
        if summary.get("total_screenshots") != len(results):
            errors.append(f"summary.total_screenshots ({summary.get('total_screenshots')}) != {len(results)}")
        if summary.get("passed") != passed_count:
            errors.append(f"summary.passed ({summary.get('passed')}) != {passed_count}")
        if summary.get("failed") != failed_count:
            errors.append(f"summary.failed ({summary.get('failed')}) != {failed_count}")
        if summary.get("defects_by_severity") != sev_counts:
            errors.append(f"summary.defects_by_severity ({summary.get('defects_by_severity')}) != {sev_counts}")

    return errors

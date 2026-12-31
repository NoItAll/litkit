"""On-demand Playwright E2E screenshot capture and manifest recording for agent visual evaluation.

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
MANIFEST_TOOL = "litkit-e2e-visual-eval"
MANIFEST_SCHEMA_VERSION = 1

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
  const cw = docEl ? docEl.clientWidth : vw;
  const ch = docEl ? docEl.clientHeight : vh;
  const sw = docEl ? docEl.scrollWidth : cw;
  const sh = docEl ? docEl.scrollHeight : ch;
  const isHiddenInDom = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden') return true;
      cur = cur.parentElement;
    }
    return false;
  };
  const isVisible = (el) => {
    if (isHiddenInDom(el)) return false;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return parseFloat(cs.opacity || '1') > 0 && (r.width > 0 || r.height > 0);
  };
  const brokenImages = [];
  for (const img of document.querySelectorAll('img')) {
    const rawSrc = (img.getAttribute('src') || '').trim();
    if (!rawSrc && (img.getAttribute('aria-hidden') === 'true' || img.classList.contains('cm-widgetBuffer'))) continue;
    if (isHiddenInDom(img)) continue;
    if (img.complete && img.naturalWidth === 0) {
      let srcPath = rawSrc;
      if (rawSrc.startsWith('data:')) {
        srcPath = rawSrc.slice(0, 48) + '…';
      } else if (rawSrc) {
        try { srcPath = new URL(img.src).pathname; } catch {}
      }
      brokenImages.push({ src: srcPath, alt: img.alt || '' });
    }
  }
  let emptySvgs = 0;
  for (const svg of document.querySelectorAll('svg')) {
    if (isHiddenInDom(svg)) continue;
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
      horizontal_overflow: sw > cw + 1,
      vertical_overflow: sh > ch + 1,
    },
    broken_images: brokenImages,
    empty_svgs: emptySvgs,
    active_dialogs: activeDialogs,
  };
}"""

_SETTLE_JS = """() => new Promise((resolve) => {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  };
  const timer = setTimeout(finish, 1500);
  const done = () => { clearTimeout(timer); finish(); };
  const waits = [];
  if (document.fonts && document.fonts.ready) {
    waits.push(document.fonts.ready.catch(() => {}));
  }
  for (const img of document.querySelectorAll('img')) {
    const rawSrc = (img.getAttribute('src') || '').trim();
    if (!rawSrc || img.complete) continue;
    waits.push(new Promise((r) => {
      img.addEventListener('load', r, { once: true });
      img.addEventListener('error', r, { once: true });
    }));
  }
  Promise.all(waits).then(done, done);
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
        target = Path(override).expanduser() if override else DEFAULT_SCREENSHOT_DIR
    else:
        target = Path(raw).expanduser()
    if not target.is_absolute():
        target = ROOT / target
    return target.resolve()


def is_enabled(env: dict[str, str] | None = None) -> bool:
    return resolve_screenshot_dir(env) is not None


def _read_litkit_manifest(manifest_path: Path) -> dict[str, Any] | None:
    if not manifest_path.is_file():
        return None
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(data, dict):
        return None
    if data.get("tool") != MANIFEST_TOOL:
        return None
    if not isinstance(data.get("captures"), list):
        return None
    return data


def _safe_png_basename(name: Any) -> str | None:
    if not isinstance(name, str) or not name.endswith(".png"):
        return None
    p = Path(name)
    if p.name != name or name in ("", ".", ".."):
        return None
    return name


class ScreenshotRecorder:
    """Manages on-demand PNG captures and atomic ``manifest.json`` updates for one output directory."""

    def __init__(self, out_dir: Path, *, append: bool = False) -> None:
        self.out_dir = out_dir
        self.manifest_path = out_dir / "manifest.json"
        self._captures: list[dict[str, Any]] = []
        self._used_ids: set[str] = set()
        self.out_dir.mkdir(parents=True, exist_ok=True)

        existing = _read_litkit_manifest(self.manifest_path)
        is_default_dir = self.out_dir.resolve() == DEFAULT_SCREENSHOT_DIR.resolve()
        if not is_default_dir and (self.manifest_path.exists() or self.manifest_path.is_symlink()) and existing is None:
            raise ValueError(
                f"refusing to overwrite non-litkit manifest.json in {self.out_dir}; choose a dedicated screenshot directory"
            )
        if append and existing is not None:
            for item in existing["captures"]:
                if isinstance(item, dict):
                    self._captures.append(item)
                    if isinstance(item.get("id"), str):
                        self._used_ids.add(item["id"])
        else:
            # Only remove PNGs previously recorded in our own litkit manifest (never touch unrelated files).
            if existing is not None:
                for item in existing["captures"]:
                    if isinstance(item, dict):
                        safe_name = _safe_png_basename(item.get("file"))
                        if safe_name:
                            (self.out_dir / safe_name).unlink(missing_ok=True)
                self.manifest_path.unlink(missing_ok=True)
            elif is_default_dir:
                for png in self.out_dir.glob("*.png"):
                    png.unlink(missing_ok=True)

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
        """Settle paint/images, collect lightweight DOM hints, take PNG screenshot, and update manifest.json."""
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
            "tool": MANIFEST_TOOL,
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

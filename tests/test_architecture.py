"""Architecture and security-invariant checks over litkit/ and ui/ (checked statically with ast & regex)."""
from __future__ import annotations

import ast
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PKG = ROOT / "litkit"
UI_DIR = ROOT / "ui"

TIERS = {
    1: {"grounding", "anchor", "cleanup", "model_spec", "models"},
    2: {"docling_md", "embeddings", "cluster_tree", "viz_spec", "viz_engine", "viz_export", "db"},
    3: {"services"},
    4: {"export", "agent", "hub", "api"},
    5: {"cli", "mcp_proxy", "__main__"},
}
SAME_TIER = {
    "viz_spec": {"cluster_tree"},
    "viz_engine": {"viz_spec"},
    "viz_export": {"viz_engine"},
    "hub": {"agent"},
    "api": {"export", "agent", "hub"},
    "cli": {"mcp_proxy"},
    "__main__": {"cli"},
}
NETWORK_OK = {"embeddings", "agent", "mcp_proxy", "cli", "api"}
NETWORK_RE = re.compile(r"(urllib\.request|http\.client|socket|ssl|requests|httpx|aiohttp|urllib3|ftplib|smtplib)(\.|$)")
SUBPROCESS_OK = {"services"}
SUBPROCESS_RE = re.compile(r"(subprocess|webbrowser)(\.|$)")

TIER = {m: t for t, ms in TIERS.items() for m in ms} | {"": 0}


def _top_group(mod: str) -> str:
    return mod.split(".", 1)[0] if mod else ""


class _Module:
    def __init__(self, path: Path) -> None:
        self.path = str(path.relative_to(ROOT))
        self.text = path.read_text(encoding="utf-8")
        self.tree = ast.parse(self.text)
        rel = Path(self.path).relative_to("litkit").with_suffix("")
        parts = [p for p in rel.parts if p != "__init__"]
        self.name = ".".join(parts)
        self.group = _top_group(self.name)
        self.pkg = parts if path.name == "__init__.py" else parts[:-1]


def _modules() -> list[_Module]:
    return [_Module(p) for p in sorted(PKG.rglob("*.py")) if "__pycache__" not in p.parts]


def _internal_imports(m: _Module) -> list[tuple[str, int]]:
    out: list[tuple[str, int]] = []
    for node in ast.walk(m.tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                if a.name.startswith("litkit."):
                    out.append((_top_group(a.name[7:]), node.lineno))
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if node.level:
                base = m.pkg[: len(m.pkg) - node.level + 1] + (mod.split(".") if mod else [])
                target = base[0] if base else (node.names[0].name if node.names else "")
                if target:
                    out.append((target, node.lineno))
            elif mod.startswith("litkit."):
                out.append((_top_group(mod[7:]), node.lineno))
            elif mod == "litkit":
                for a in node.names:
                    out.append((_top_group(a.name), node.lineno))
    return out


class TestArchitecture(unittest.TestCase):
    def test_all_modules_assigned_to_tiers_and_respect_dag(self) -> None:
        mods = _modules()
        self.assertTrue(mods)
        for m in mods:
            if not m.group:
                continue
            self.assertIn(m.group, TIER, f"{m.path} ({m.group}) is missing from TIERS")
            self.assertTrue(ast.get_docstring(m.tree), f"{m.path} is missing a module docstring")
            src_tier = TIER[m.group]
            for dst, line in _internal_imports(m):
                if not dst or dst == m.group:
                    continue
                self.assertIn(dst, TIER, f"{m.path}:{line} imports unknown group {dst!r}")
                dst_tier = TIER[dst]
                if dst_tier > src_tier:
                    self.fail(f"{m.path}:{line} (tier {src_tier}) imports higher-tier {dst} (tier {dst_tier})")
                if dst_tier == src_tier and dst not in SAME_TIER.get(m.group, set()):
                    self.fail(f"{m.path}:{line} disallowed same-tier import {m.group} -> {dst}")

    def test_network_and_subprocess_boundaries(self) -> None:
        for m in _modules():
            for node in ast.walk(m.tree):
                names: list[str] = []
                if isinstance(node, ast.Import):
                    names = [a.name for a in node.names]
                elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                    names = [node.module]
                for name in names:
                    if NETWORK_RE.match(name) and m.group not in NETWORK_OK:
                        self.fail(f"{m.path}:{node.lineno} disallowed network import {name!r}")
                    if SUBPROCESS_RE.match(name) and m.group not in SUBPROCESS_OK:
                        self.fail(f"{m.path}:{node.lineno} disallowed subprocess import {name!r}")

    def test_sqlite_extension_loading_is_never_enabled(self) -> None:
        for m in _modules():
            self.assertNotIn("enable_load_extension", m.text, f"{m.path} must never enable SQLite loadable extensions")

    def test_angular_ui_xss_and_csp_invariants(self) -> None:
        src_dir = UI_DIR / "src"
        self.assertTrue(src_dir.is_dir(), "ui/src/ must exist")
        ts_files = list(src_dir.rglob("*.ts"))
        self.assertTrue(ts_files)
        for p in ts_files:
            txt = p.read_text(encoding="utf-8")
            self.assertNotIn("bypassSecurityTrust", txt, f"{p}: bypassSecurityTrust* is forbidden")
            self.assertNotIn("[innerHTML]", txt, f"{p}: [innerHTML] is forbidden")
            self.assertNotIn("innerHTML", txt, f"{p}: innerHTML is forbidden")
            self.assertNotRegex(txt, r'\bstyle\s*=\s*"', f"{p}: inline style= violates strict CSP")
            self.assertNotIn("[attr.style]", txt, f"{p}: [attr.style] violates strict CSP")

    def test_npm_lockfile_integrity_and_no_unpinned_urls(self) -> None:
        lock_path = UI_DIR / "package-lock.json"
        self.assertTrue(lock_path.is_file(), "ui/package-lock.json must exist")
        lock = json.loads(lock_path.read_text(encoding="utf-8"))
        self.assertGreaterEqual(lock.get("lockfileVersion", 0), 3)
        pkgs = lock.get("packages") or {}
        for k, meta in pkgs.items():
            if not k:
                continue
            resolved = str(meta.get("resolved") or "")
            if resolved:
                self.assertTrue(resolved.startswith("https://"), f"{k} has non-HTTPS resolved URL: {resolved}")
                self.assertNotIn("git+", resolved, f"{k} uses git+ dependency")
                integ = str(meta.get("integrity") or "")
                self.assertTrue(integ.startswith("sha512-"), f"{k} missing sha512 integrity hash")

    def test_no_obsidian_artifacts_in_litkit_package(self) -> None:
        for m in _modules():
            self.assertNotIn("obsidian://", m.text, f"{m.path} still references obsidian://")


if __name__ == "__main__":
    unittest.main()

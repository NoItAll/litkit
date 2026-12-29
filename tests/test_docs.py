"""Documentation consistency checks: size budgets, line length, relative links, no retired terms, and valid CLI refs."""
from __future__ import annotations

import re
import unittest
from pathlib import Path

from litkit.cli import build_parser

ROOT = Path(__file__).resolve().parent.parent

BUDGETS = {
    "AGENTS.md": 3500,
    "README.md": 12000,
    "docs/VISION.md": 5000,
    "docs/ARCHITECTURE.md": 14000,
    "docs/DATA_ACCESS.md": 9000,
    "docs/AGENT_ACCESS.md": 10000,
    "docs/SAFETY.md": 8000,
    "docs/UNDO.md": 5000,
    "docs/FEATURES.md": 6000,
    "docs/features/sources.md": 3000,
    "docs/features/knowledge.md": 3000,
    "docs/features/synthesis.md": 3000,
    "docs/features/reviews-grading.md": 2500,
    "docs/REFERENCE.md": 11000,
    "docs/SETUP.md": 7000,
    "docs/NOTES.md": 5000,
    "docs/GROUNDING.md": 3000,
}

RETIRED = ("OpenAlex", "review fetch", "lit-clean", "lit-graph", "lit-recommend", "PyMuPDF", "pymupdf", "pymupdf4llm", "pymupdf-layout")
LINK_RE = re.compile(r"\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)")


class TestDocs(unittest.TestCase):
    def test_size_budgets_and_line_lengths(self) -> None:
        for rel, cap in BUDGETS.items():
            p = ROOT / rel
            self.assertTrue(p.is_file(), f"missing doc: {rel}")
            raw = p.read_bytes()
            self.assertLessEqual(len(raw), cap, f"{rel} ({len(raw)} B) exceeds budget ({cap} B)")
            in_code = False
            for ln_no, line in enumerate(raw.decode("utf-8").splitlines(), 1):
                if line.strip().startswith("```"):
                    in_code = not in_code
                    continue
                if not in_code:
                    self.assertLessEqual(len(line), 300, f"{rel}:{ln_no} exceeds 300 chars")

    def test_relative_links_resolve_and_no_retired_terms(self) -> None:
        files = [ROOT / rel for rel in BUDGETS]
        for p in files:
            text = p.read_text(encoding="utf-8")
            for term in RETIRED:
                self.assertNotIn(term, text, f"{p.relative_to(ROOT)} mentions retired term {term!r}")
            for target in LINK_RE.findall(text):
                if target.startswith(("http://", "https://", "mailto:")):
                    continue
                resolved = (p.parent / target).resolve()
                self.assertTrue(resolved.exists(), f"{p.relative_to(ROOT)} has broken link {target!r}")

    def test_cli_parser_has_documented_commands(self) -> None:
        p = build_parser()
        sp = next(a for a in p._actions if hasattr(a, "choices") and isinstance(a.choices, dict))
        for cmd in ("serve", "mcp", "openapi", "ingest", "delete", "export", "search", "grep", "index", "undo", "k", "code"):
            self.assertIn(cmd, sp.choices)


if __name__ == "__main__":
    unittest.main()

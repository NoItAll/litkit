"""OpenCode 2.5.1 permission & policy verification against our SQLite + :ro sources/ architecture."""
from __future__ import annotations

import fnmatch
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OC = ROOT / "opencode"

SYNTH_PROPOSE_SKILLS = frozenset({
    "lit-propose-synthesis",
    "lit-propose-compare",
    "lit-propose-clusters",
    "lit-propose-summary",
})
SYNTH_SKILLS = frozenset({"lit-ask"}) | SYNTH_PROPOSE_SKILLS
READER_PROPOSE_SKILLS = frozenset({
    "lit-read",
    "lit-read-rq",
    "lit-critique",
    "lit-code",
    "lit-propose-summary",
})
READER_SKILLS = frozenset({"lit-ask"}) | READER_PROPOSE_SKILLS
MANUSCRIPT_SKILLS = frozenset({"lit-manuscript-chat"})


def _parse_agent_permissions(path: Path) -> list[dict[str, str]]:
    text = path.read_text(encoding="utf-8")
    m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    assert m, f"missing YAML frontmatter in {path}"
    rules: list[dict[str, str]] = []
    for line in m.group(1).splitlines():
        rm = re.search(
            r'action:\s*(?:"([^"]+)"|([^",}\s]+)).*resource:\s*(?:"([^"]+)"|([^",}\s]+)).*effect:\s*"?(allow|deny)"?',
            line,
        )
        if rm:
            rules.append({"action": rm.group(1) or rm.group(2), "resource": rm.group(3) or rm.group(4), "effect": rm.group(5)})
    return rules


def _eval_rules(rules: list[dict[str, str]], action: str, resource: str) -> str:
    """OpenCode 2.5.1 last-matching-rule-wins evaluator."""
    eff = "deny"
    for r in rules:
        if fnmatch.fnmatchcase(action, r["action"]) and fnmatch.fnmatchcase(resource, r["resource"]):
            eff = r["effect"]
    return eff


def _eval_policies(policies: list[dict[str, str]], tool_name: str, resource: str) -> str | None:
    eff: str | None = None
    target = f"{tool_name}:{resource}"
    for p in policies:
        if p.get("action") == "tool.use" and fnmatch.fnmatchcase(target, p["resource"]):
            eff = p["effect"]
    return eff


class TestOpenCodeConfig(unittest.TestCase):
    def setUp(self) -> None:
        self.cfg = json.loads((OC / "opencode.json").read_text(encoding="utf-8"))
        self.policies = self.cfg["policies"]
        self.base_perms = self.cfg["permissions"]

    def _effective(self, agent_rules: list[dict[str, str]], action: str, resource: str) -> str:
        res = _eval_rules(agent_rules, action, resource)
        pol = _eval_policies(self.policies, action, resource)
        return pol if pol is not None else res

    def test_global_policies_deny_shell_web_edit_glob_grep_and_dotfiles(self) -> None:
        self.assertNotIn("providers", self.cfg)
        self.assertFalse(any(r.get("action") == "litkit_review_export" for r in self.base_perms))
        for bad_tool in ("shell", "execute", "glob", "grep", "webfetch", "websearch", "browser", "opencode_foo"):
            self.assertEqual(self._effective(self.base_perms, bad_tool, "*"), "deny", bad_tool)
        for hidden in (".env", ".litkit/litkit.db", "sources/.env", "sources/papers/.hidden"):
            self.assertEqual(self._effective(self.base_perms, "read", hidden), "deny", hidden)
        self.assertEqual(self._effective(self.base_perms, "edit", "sources/papers/a/raw.md"), "deny")

    def test_manuscript_isolation_in_read_permissions(self) -> None:
        # Base permissions allow sources/papers/* and deny sources/manuscripts/*
        self.assertEqual(self._effective(self.base_perms, "read", "sources/papers/src-1/raw.md"), "allow")
        self.assertEqual(self._effective(self.base_perms, "read", "sources/manuscripts/ms-1/raw.md"), "deny")
        self.assertEqual(self._effective(self.base_perms, "read", ".litkit/litkit.db"), "deny")

        non_verify = (
            "analyst",
            "analyst-propose",
            "extractor",
            "lint",
            "litdesk-chat",
            "point-checker",
            "second-reader",
            "blind-auditor",
            "verifier",
        )
        for ag in non_verify:
            rules = _parse_agent_permissions(OC / "agents" / f"{ag}.md")
            self.assertEqual(self._effective(rules, "read", "sources/manuscripts/ms-1/raw.md"), "deny", ag)
            self.assertEqual(self._effective(rules, "read", "sources/papers/src-1/raw.md"), "allow", ag)

        # verifier cannot grep manuscripts either
        verifier_rules = _parse_agent_permissions(OC / "agents" / "verifier.md")
        self.assertEqual(self._effective(verifier_rules, "litkit_manuscript_grep", "*"), "deny")

        # Neither verify nor manuscript-chat may read raw manuscript files; both use litkit_source_read
        for ag, paper_effect in (("verify", "allow"), ("manuscript-chat", "deny")):
            rules = _parse_agent_permissions(OC / "agents" / f"{ag}.md")
            self.assertEqual(self._effective(rules, "read", "sources/manuscripts/ms-1/raw.md"), "deny", ag)
            self.assertEqual(self._effective(rules, "read", "sources/papers/src-1/raw.md"), paper_effect, ag)
        # manuscript-chat is strictly read-only and hidden from top-level agent pickers
        mc_path = OC / "agents" / "manuscript-chat.md"
        mc_text = mc_path.read_text(encoding="utf-8")
        mc_fm = re.match(r"^---\n(.*?)\n---\n", mc_text, re.S)
        self.assertIsNotNone(mc_fm)
        self.assertRegex(mc_fm.group(1), r"(?m)^hidden:\s*true\s*$")
        mc_rules = _parse_agent_permissions(mc_path)
        self.assertEqual(self._effective(mc_rules, "litkit_eval_record", "*"), "allow")
        for mut in ("litkit_k_add", "litkit_propose", "litkit_quote", "litkit_note_write"):
            self.assertEqual(self._effective(mc_rules, mut, "*"), "deny", mut)
        self.assertEqual(self._effective(mc_rules, "subagent", "visualizer"), "deny")

        # AGENTS.md does not grant verifier manuscript access
        oc_agents_md = (OC / "AGENTS.md").read_text(encoding="utf-8")
        self.assertNotIn("verify`/`verifier`", oc_agents_md)
        self.assertIn("`verify`/`manuscript-chat`", oc_agents_md)

    def test_analyst_read_only_and_analyst_propose_split(self) -> None:
        an_rules = _parse_agent_permissions(OC / "agents" / "analyst.md")
        self.assertEqual(self._effective(an_rules, "skill", "lit-ask"), "allow")
        for sk in SYNTH_PROPOSE_SKILLS:
            self.assertEqual(self._effective(an_rules, "skill", sk), "deny", f"analyst must deny skill {sk}")
        synth_mut = (
            "litkit_k_add",
            "litkit_k_link",
            "litkit_k_set",
            "litkit_paper_rq_coverage",
            "litkit_paper_summary_set",
            "litkit_propose",
        )
        for tool in synth_mut:
            self.assertEqual(self._effective(an_rules, tool, "*"), "deny", f"analyst must deny {tool}")
        for ro_tool in ("litkit_search", "litkit_code_read", "litkit_note_read"):
            self.assertEqual(self._effective(an_rules, ro_tool, "*"), "allow", ro_tool)
        self.assertEqual(self._effective(an_rules, "subagent", "visualizer"), "deny")

        ap_path = OC / "agents" / "analyst-propose.md"
        ap_text = ap_path.read_text(encoding="utf-8")
        ap_fm = re.match(r"^---\n(.*?)\n---\n", ap_text, re.S)
        self.assertIsNotNone(ap_fm)
        self.assertRegex(ap_fm.group(1), r"(?m)^mode:\s*primary\s*$")
        self.assertRegex(ap_fm.group(1), r"(?m)^hidden:\s*true\s*$")
        ap_rules = _parse_agent_permissions(ap_path)
        for sk in SYNTH_SKILLS:
            self.assertEqual(self._effective(ap_rules, "skill", sk), "allow", f"analyst-propose must allow skill {sk}")
        for denied_sk in ("lit-review-screen", "lit-review-cells", "lit-propose-note-claims", "lit-read", "lit-read-rq"):
            self.assertEqual(self._effective(ap_rules, "skill", denied_sk), "deny", f"analyst-propose must deny skill {denied_sk}")
        for tool in synth_mut:
            self.assertEqual(self._effective(ap_rules, tool, "*"), "allow", f"analyst-propose must allow {tool}")
        for forbidden in ("litkit_quote", "litkit_k_drop", "litkit_eval_record", "litkit_code_assign"):
            self.assertEqual(self._effective(ap_rules, forbidden, "*"), "deny", forbidden)

        # extractor and verification subagents explicitly allow external_directory for skills in their own rules
        for ag in ("extractor", "verifier", "point-checker", "second-reader", "blind-auditor"):
            ag_rules = _parse_agent_permissions(OC / "agents" / f"{ag}.md")
            self.assertEqual(
                _eval_rules(ag_rules, "external_directory", "{env:LITKIT_CONFIG}/skills/lit-read/SKILL.md"),
                "allow",
                ag,
            )

    def test_visualizer_and_inbox_strict_isolation(self) -> None:
        viz_path = OC / "agents" / "visualizer.md"
        viz_fm = re.match(r"^---\n(.*?)\n---\n", viz_path.read_text(encoding="utf-8"), re.S)
        self.assertIsNotNone(viz_fm)
        self.assertRegex(viz_fm.group(1), r"(?m)^mode:\s*subagent\s*$")
        viz = _parse_agent_permissions(viz_path)
        self.assertEqual(self._effective(viz, "read", "sources/papers/src-1/raw.md"), "deny")
        self.assertEqual(self._effective(viz, "read", "knowledge/visualizations/net.json"), "deny")
        self.assertEqual(self._effective(viz, "subagent", "researcher"), "deny")
        self.assertEqual(self._effective(viz, "litkit_viz_read", "*"), "allow")
        self.assertEqual(self._effective(viz, "litkit_viz_save", "*"), "allow")
        self.assertEqual(self._effective(viz, "litkit_viz_export", "*"), "allow")
        self.assertEqual(self._effective(viz, "litkit_k_add", "*"), "deny")
        for chat_ag in ("analyst-propose", "litdesk-chat"):
            crules = _parse_agent_permissions(OC / "agents" / f"{chat_ag}.md")
            self.assertEqual(self._effective(crules, "subagent", "visualizer"), "allow", chat_ag)
            self.assertEqual(self._effective(crules, "subagent", "extractor"), "deny", chat_ag)

        inb = _parse_agent_permissions(OC / "agents" / "inbox.md")
        self.assertEqual(self._effective(inb, "read", "sources/papers/src-1/raw.md"), "deny")
        self.assertEqual(self._effective(inb, "litkit_inbox_list", "*"), "allow")
        self.assertEqual(self._effective(inb, "litkit_inbox_file", "*"), "allow")
        self.assertEqual(self._effective(inb, "litkit_k_add", "*"), "deny")

    def test_blind_readers_never_see_knowledge_or_manuscripts(self) -> None:
        for ag in ("second-reader", "blind-auditor"):
            rules = _parse_agent_permissions(OC / "agents" / f"{ag}.md")
            self.assertEqual(self._effective(rules, "read", "sources/papers/p1/raw.md"), "allow", ag)
            self.assertEqual(self._effective(rules, "read", "sources/papers/p1/tables/t1.md"), "allow", ag)
            self.assertEqual(self._effective(rules, "read", "sources/manuscripts/m1/raw.md"), "deny", ag)
            self.assertEqual(self._effective(rules, "read", "reviews/r1/evidence-b/p1.json"), "deny", ag)
            self.assertEqual(self._effective(rules, "litkit_k_read", "*"), "deny", ag)
            self.assertEqual(self._effective(rules, "litkit_blind_search", "*"), "allow", ag)

    def test_server_agent_allowlists_match_opencode_config_exactly(self) -> None:
        from litkit.api.agent_app import AGENT_TOOL_ALLOWLIST, _tool_catalog

        catalog = {t["name"] for t in _tool_catalog()}
        # build & general match base opencode.json permissions
        build_expected = {t for t in catalog if self._effective(self.base_perms, f"litkit_{t}", "*") == "allow"}
        self.assertEqual(AGENT_TOOL_ALLOWLIST["build"], build_expected)
        self.assertEqual(AGENT_TOOL_ALLOWLIST["general"], build_expected)
        for denied in ("eval_record", "eval_read", "review_compare", "review_export", "viz_read", "viz_save", "viz_export"):
            self.assertNotIn(denied, AGENT_TOOL_ALLOWLIST["build"])

        # plan matches opencode.json agents.plan.permissions overlaid on base permissions
        plan_rules = self.base_perms + self.cfg["agents"]["plan"]["permissions"]
        plan_expected = {t for t in catalog if self._effective(plan_rules, f"litkit_{t}", "*") == "allow"}
        self.assertEqual(AGENT_TOOL_ALLOWLIST["plan"], plan_expected)

        # Every opencode/agents/<name>.md matches AGENT_TOOL_ALLOWLIST[<name>]
        for p in sorted((OC / "agents").glob("*.md")):
            ag = p.stem
            rules = _parse_agent_permissions(p)
            expected = {t for t in catalog if self._effective(rules, f"litkit_{t}", "*") == "allow"}
            self.assertEqual(AGENT_TOOL_ALLOWLIST[ag], expected, ag)

        # Documented per-agent counts in docs/AGENT_ACCESS.md match AGENT_TOOL_ALLOWLIST
        doc_text = (ROOT / "docs" / "AGENT_ACCESS.md").read_text(encoding="utf-8")
        doc_counts: dict[str, int] = {}
        for m in re.finditer(r"^([a-z0-9_,-]+(?:,\s*[a-z0-9_-]+)*)\s+\((\d+)\):", doc_text, re.M):
            for ag in (a.strip() for a in m.group(1).split(",")):
                doc_counts[ag] = int(m.group(2))
        self.assertEqual(set(doc_counts), set(AGENT_TOOL_ALLOWLIST))
        for ag, cnt in doc_counts.items():
            self.assertEqual(cnt, len(AGENT_TOOL_ALLOWLIST[ag]), f"docs/AGENT_ACCESS.md count mismatch for {ag}")

    def test_code_command_routes_to_coder_and_skills_document_source_read(self) -> None:
        code_cmd = (OC / "commands" / "code.md").read_text(encoding="utf-8")
        m = re.match(r"^---\n(.*?)\n---\n", code_cmd, re.S)
        self.assertIsNotNone(m)
        self.assertRegex(m.group(1), r"(?m)^agent:\s*coder\s*$")
        for skill in ("lit-ask", "lit-read", "lit-read-rq", "lit-verify-manuscript", "lit-manuscript-chat"):
            txt = (OC / "skills" / skill / "SKILL.md").read_text(encoding="utf-8")
            self.assertIn("litkit_source_read", txt, skill)
        lit_code = (OC / "skills" / "lit-code" / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("<code_id>:<quote_id>", lit_code)

    def test_progressive_flat_skills_and_zero_forbidden_tool_bleed(self) -> None:
        from litkit.api.agent_app import AGENT_TOOL_ALLOWLIST

        expected_skills = {
            "lit-ask",
            "lit-code",
            "lit-read",
            "lit-read-rq",
            "lit-critique",
            "lit-propose-synthesis",
            "lit-propose-compare",
            "lit-propose-clusters",
            "lit-propose-summary",
            "lit-propose-note-claims",
            "lit-review-screen",
            "lit-review-cells",
            "lit-verify-claims",
            "lit-verify-blind-grid",
            "lit-verify-blind-audit",
            "lit-verify-note",
            "lit-verify-manuscript",
            "lit-manuscript-chat",
            "lit-viz",
        }
        actual_skills = {p.parent.name for p in (OC / "skills").glob("*/SKILL.md")}
        self.assertEqual(actual_skills, expected_skills)
        for retired in ("lit-verify", "lit-propose", "lit-propose-review"):
            self.assertFalse((OC / "skills" / retired).exists(), f"retired skill {retired} must not exist")

        # Built-in agents (build, general, plan) inherit `skill: *` in opencode.json by user decision
        # and are intentionally excluded from this custom-agent skill matrix and tool-bleed check.
        agent_skill_map = {
            "extractor": {"lit-read", "lit-read-rq", "lit-critique"},
            "coder": {"lit-code"},
            "verifier": {"lit-verify-claims"},
            "second-reader": {"lit-verify-blind-grid"},
            "blind-auditor": {"lit-verify-blind-audit"},
            "point-checker": {"lit-verify-note"},
            "verify": {"lit-verify-manuscript"},
            "manuscript-chat": set(MANUSCRIPT_SKILLS),
            "analyst": {"lit-ask"},
            "analyst-propose": set(SYNTH_SKILLS),
            "litdesk-chat": set(READER_SKILLS),
            "visualizer": {"lit-viz"},
            "helper": set(),
            "inbox": set(),
            "lint": set(),
        }
        for ag, allowed_sk in agent_skill_map.items():
            rules = _parse_agent_permissions(OC / "agents" / f"{ag}.md")
            for sk in expected_skills:
                want = "allow" if sk in allowed_sk else "deny"
                self.assertEqual(self._effective(rules, "skill", sk), want, f"{ag} skill {sk}")

        # verify must deny litkit_objection
        verify_rules = _parse_agent_permissions(OC / "agents" / "verify.md")
        self.assertEqual(self._effective(verify_rules, "litkit_objection", "*"), "deny")
        self.assertNotIn("objection", AGENT_TOOL_ALLOWLIST["verify"])

        # Universal zero-tool-bleed: every concrete litkit_* tool mentioned in any skill allowed to a
        # custom agent must be present in AGENT_TOOL_ALLOWLIST[agent] (globs like litkit_viz_* skipped).
        for ag, allowed_sk in agent_skill_map.items():
            allowed_tools = AGENT_TOOL_ALLOWLIST[ag]
            for sk in sorted(allowed_sk):
                txt = (OC / "skills" / sk / "SKILL.md").read_text(encoding="utf-8")
                mentioned = set(re.findall(r"\blitkit_([a-z][a-z0-9_]*)\b(?!\*)", txt))
                bleed = sorted(mentioned - allowed_tools)
                self.assertEqual(bleed, [], f"skill {sk} mentions tool(s) denied to {ag}: {bleed}")

        # Build-only proposal/review skills must only mention tools in AGENT_TOOL_ALLOWLIST["build"]
        build_tools = AGENT_TOOL_ALLOWLIST["build"]
        for sk in ("lit-review-screen", "lit-review-cells", "lit-propose-note-claims"):
            txt = (OC / "skills" / sk / "SKILL.md").read_text(encoding="utf-8")
            mentioned = set(re.findall(r"\blitkit_([a-z][a-z0-9_]*)\b(?!\*)", txt))
            bleed = sorted(mentioned - build_tools)
            self.assertEqual(bleed, [], f"build skill {sk} mentions tool(s) denied to build: {bleed}")

        # Blind skills must never mention forbidden non-blind tools
        forbidden_blind = (
            "litkit_k_read",
            "litkit_review_grid",
            "litkit_eval_read",
            "litkit_note_marks",
            "litkit_source_get",
            "litkit_source_read",
        )
        for sk in ("lit-verify-blind-grid", "lit-verify-blind-audit"):
            txt = (OC / "skills" / sk / "SKILL.md").read_text(encoding="utf-8")
            for bad in forbidden_blind:
                self.assertNotIn(bad, txt, f"{sk} mentions forbidden tool {bad}")
        self.assertNotIn("litkit_blind_claims", (OC / "skills" / "lit-verify-blind-grid" / "SKILL.md").read_text(encoding="utf-8"))
        self.assertNotIn("litkit_blind_write", (OC / "skills" / "lit-verify-blind-audit" / "SKILL.md").read_text(encoding="utf-8"))

        # lit-propose-synthesis must not reference tools denied to analyst-propose or invoke verifier directly
        lps = (OC / "skills" / "lit-propose-synthesis" / "SKILL.md").read_text(encoding="utf-8")
        self.assertNotIn("litkit_review_include", lps)
        self.assertNotRegex(lps, r"or invoke `?verifier`?")
        self.assertRegex(lps, r"Suggest `/verify` on the new `?mo-`? ID")

        # opencode/AGENTS.md must not list Skills: globally
        self.assertNotIn("Skills:", (OC / "AGENTS.md").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()

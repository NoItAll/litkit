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

        # None of verify, manuscript-chat, or litdesk-chat may read raw manuscript files;
        # manuscript-chat and litdesk-chat deny raw filesystem read and use server-scoped litkit_source_read.
        for ag, paper_effect in (("verify", "allow"), ("manuscript-chat", "deny"), ("litdesk-chat", "deny")):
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
        self.assertEqual(self._effective(mc_rules, "subagent", "visualizer"), "allow")
        self.assertEqual(self._effective(mc_rules, "subagent", "extractor"), "deny")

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

    def test_all_opencode_frontmatter_parses_as_valid_yaml(self) -> None:
        try:
            import yaml
            parse_yaml = yaml.safe_load
        except ImportError:
            _KEY_RE = re.compile(r"^([A-Za-z0-9_.-]+):(?:\s+(.*)|\s*)$")
            _BAD_STARTERS = frozenset("[{*&@`!%|>,?")

            def parse_yaml(raw: str) -> dict:
                # Strict recursive stdlib YAML frontmatter validator/parser.
                def _strip_comment(val: str) -> str:
                    quote, esc = "", False
                    for i, ch in enumerate(val):
                        if esc:
                            esc = False
                        elif quote == '"' and ch == "\\":
                            esc = True
                        elif quote:
                            if ch == quote:
                                quote = ""
                        elif ch in ('"', "'"):
                            quote = ch
                        elif ch == "#" and (i == 0 or val[i - 1] in (" ", "\t")):
                            return val[:i].strip()
                    return val.strip()

                def _parse_scalar(val: str, *, in_flow: bool = False):
                    v = _strip_comment(val)
                    if not v:
                        return None
                    if v[0] == '"':
                        if len(v) < 2 or not v.endswith('"'):
                            raise ValueError(f"unclosed/malformed double-quoted scalar: {v!r}")
                        return json.loads(v)
                    if v[0] == "'":
                        if len(v) < 2 or not v.endswith("'"):
                            raise ValueError(f"unclosed/malformed single-quoted scalar: {v!r}")
                        inner = v[1:-1]
                        if "'" in inner.replace("''", ""):
                            raise ValueError(f"unescaped single quote in scalar: {v!r}")
                        return inner.replace("''", "'")
                    if v[0] in _BAD_STARTERS or v == "-" or v.startswith(("- ", "-\t")):
                        raise ValueError(f"disallowed unquoted YAML indicator starter: {v!r}")
                    if in_flow and any(ch in v for ch in "{}[]"):
                        raise ValueError(f"unquoted flow indicator inside flow scalar: {v!r}")
                    if ": " in v or ":\t" in v or v.endswith(":"):
                        raise ValueError(f"unquoted colon in YAML scalar: {v!r}")
                    if v in ("true", "True"):
                        return True
                    if v in ("false", "False"):
                        return False
                    if v in ("null", "Null", "NULL", "~"):
                        return None
                    if re.fullmatch(r"-?\d+", v):
                        return int(v)
                    if re.fullmatch(r"-?\d+\.\d+", v):
                        return float(v)
                    return v

                def _parse_flow_map(val: str) -> dict:
                    inner = _strip_comment(val)
                    if not (inner.startswith("{") and inner.endswith("}")):
                        raise ValueError(f"invalid flow mapping: {val!r}")
                    body = inner[1:-1].strip()
                    out: dict = {}
                    if not body:
                        return out
                    parts, cur, quote, esc = [], [], "", False
                    for ch in body:
                        if esc:
                            cur.append(ch)
                            esc = False
                        elif quote == '"' and ch == "\\":
                            cur.append(ch)
                            esc = True
                        elif quote:
                            cur.append(ch)
                            if ch == quote:
                                quote = ""
                        elif ch in ('"', "'"):
                            quote = ch
                            cur.append(ch)
                        elif ch == ",":
                            parts.append("".join(cur))
                            cur = []
                        elif ch in ("{", "}", "[", "]"):
                            raise ValueError(f"unexpected unquoted flow delimiter {ch!r} in flow mapping: {val!r}")
                        else:
                            cur.append(ch)
                    if quote or esc:
                        raise ValueError(f"unclosed quote/escape in flow mapping: {val!r}")
                    parts.append("".join(cur))
                    for part in parts:
                        km = _KEY_RE.match(part.strip())
                        if not km:
                            raise ValueError(f"invalid flow mapping entry: {part!r}")
                        out[km.group(1)] = _parse_scalar(km.group(2) or "", in_flow=True)
                    return out

                # Pre-filter non-empty, non-comment lines with validated space-only indentation.
                entries: list[tuple[int, str]] = []
                for ln in raw.splitlines():
                    if not ln.strip() or ln.lstrip(" ").startswith("#"):
                        continue
                    leading = ln[: len(ln) - len(ln.lstrip())]
                    if "\t" in leading:
                        raise ValueError(f"tab indentation forbidden in YAML: {ln!r}")
                    entries.append((len(leading), ln.lstrip(" ")))

                def _parse_block(idx: int, expected_indent: int, *, allow_sibling_key: bool = False) -> tuple[object, int]:
                    if idx >= len(entries):
                        return {}, idx
                    ind0, txt0 = entries[idx]
                    if ind0 != expected_indent:
                        raise ValueError(f"unexpected indent {ind0} (expected {expected_indent}): {txt0!r}")
                    if txt0 == "-" or txt0.startswith("- "):
                        seq = []
                        while idx < len(entries):
                            ind, txt = entries[idx]
                            if ind < expected_indent:
                                break
                            if ind != expected_indent:
                                raise ValueError(f"inconsistent sequence indent {ind} != {expected_indent}: {txt!r}")
                            if not (txt == "-" or txt.startswith("- ")):
                                if allow_sibling_key and _KEY_RE.match(txt):
                                    break
                                raise ValueError(f"expected sequence item '- ...', got: {txt!r}")
                            body = _strip_comment(txt[1:])
                            idx += 1
                            if not body:
                                if idx < len(entries) and entries[idx][0] > expected_indent:
                                    sub, idx = _parse_block(idx, entries[idx][0])
                                    seq.append(sub)
                                else:
                                    seq.append(None)
                            elif body.startswith("{"):
                                seq.append(_parse_flow_map(body))
                            else:
                                seq.append(_parse_scalar(body))
                        return seq, idx

                    mapping: dict = {}
                    while idx < len(entries):
                        ind, txt = entries[idx]
                        if ind < expected_indent:
                            break
                        if ind != expected_indent:
                            raise ValueError(f"inconsistent mapping indent {ind} != {expected_indent}: {txt!r}")
                        km = _KEY_RE.match(txt)
                        if not km:
                            raise ValueError(f"expected 'key: value', got: {txt!r}")
                        key = km.group(1)
                        rest = _strip_comment(km.group(2) or "")
                        idx += 1
                        if rest:
                            mapping[key] = _parse_flow_map(rest) if rest.startswith("{") else _parse_scalar(rest)
                        elif idx < len(entries) and (
                            entries[idx][0] > expected_indent
                            or (entries[idx][0] == expected_indent and (entries[idx][1] == "-" or entries[idx][1].startswith("- ")))
                        ):
                            same_indent_seq = entries[idx][0] == expected_indent
                            sub, idx = _parse_block(idx, entries[idx][0], allow_sibling_key=same_indent_seq)
                            mapping[key] = sub
                        else:
                            mapping[key] = None
                    return mapping, idx

                if not entries:
                    return {}
                parsed_obj, end_idx = _parse_block(0, 0)
                if end_idx != len(entries) or not isinstance(parsed_obj, dict):
                    raise ValueError("top-level YAML frontmatter must be a single mapping")
                return parsed_obj

        checked = 0
        for sub in ("agents", "commands", "skills"):
            for path in sorted((OC / sub).rglob("*.md")):
                text = path.read_text(encoding="utf-8")
                m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
                self.assertIsNotNone(m, f"missing YAML frontmatter in {path}")
                parsed = parse_yaml(m.group(1))
                self.assertIsInstance(parsed, dict, f"frontmatter must be a mapping in {path}")
                self.assertIsInstance(parsed.get("description"), str, f"missing description in {path}")
                self.assertTrue(parsed["description"].strip(), f"empty description in {path}")
                checked += 1
        self.assertGreaterEqual(checked, 30)


if __name__ == "__main__":
    unittest.main()

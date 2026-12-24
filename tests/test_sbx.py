"""Unit tests for bin/litkit-sbx: two-port loopback lock_plan, system python3, LITKIT_AGENT_TOKEN, and :ro sources."""
from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SBX_SCRIPT = (ROOT / "bin" / "litkit-sbx").read_text(encoding="utf-8")


class TestSbxLauncher(unittest.TestCase):
    def test_sbx_script_has_no_python_venv_and_persists_agent_token(self) -> None:
        self.assertNotIn(".venvs/litkit", SBX_SCRIPT)
        self.assertNotIn("requirements.txt", SBX_SCRIPT)
        self.assertNotIn("write_env_placeholder", SBX_SCRIPT)
        self.assertNotIn("litkit-placeholder-", SBX_SCRIPT)
        self.assertIn('export LITKIT_PYTHON="/usr/bin/python3"', SBX_SCRIPT)
        self.assertIn("LITKIT_AGENT_TOKEN=", SBX_SCRIPT)
        self.assertIn("LITKIT_MCP_URL=http://host.docker.internal:$MCP_PORT", SBX_SCRIPT)
        self.assertIn('sbx policy allow network --sandbox "$SB" --method "$OLLAMA_METHOD" --path "$OLLAMA_PATH" "$OLLAMA"', SBX_SCRIPT)
        self.assertIn('sbx policy allow network --sandbox "$SB" --method "$OLLAMA_TAGS_METHOD" --path "$OLLAMA_TAGS_PATH" "$OLLAMA"', SBX_SCRIPT)
        self.assertIn('sbx policy allow network --sandbox "$SB" "$MCP_HOST"', SBX_SCRIPT)
        self.assertIn("test -w /workspace/sources", SBX_SCRIPT)
        self.assertIn("test -e /workspace/inbox", SBX_SCRIPT)
        self.assertIn("test -e /workspace/exports", SBX_SCRIPT)
        self.assertIn("$vault/sources:/workspace/sources:ro", SBX_SCRIPT)
        self.assertIn("--server http://127.0.0.1:4096", SBX_SCRIPT)
        self.assertNotIn('grep -qx "KEEP', SBX_SCRIPT)
        self.assertIn('grep -Fxq "KEEP $OLLAMA"', SBX_SCRIPT)
        self.assertNotIn('"$HOME/.profile"', SBX_SCRIPT)
        self.assertNotIn('"$HOME/.bash_profile"', SBX_SCRIPT)

    def test_lock_plan_allows_ollama_and_mcp_port_only_on_localhost(self) -> None:
        # Extract lock_plan() and exercise it with a mock `sbx` binary
        mock_table = (
            "SOURCE  CREATED VIA  APPLIES TO       POLICY  POLICY_ID  RULE  RULE_ID  TYPE     METHOD  PATH       DECISION  PROTOCOLS  STATUS  RESOURCES\n"
            "local   added        sandbox:litkit   p1      pid1       r1    rid1     network  POST    /v1/**     allow     tcp        active  localhost:11434\n"
            "local   added        sandbox:litkit   p1      pid1       r1t   rid1t    network  GET     /api/tags  allow     tcp        active  localhost:11434\n"
            "local   added        sandbox:litkit   p1      pid1       r1b   rid1b    network  -       -          allow     tcp        active  localhost:11434\n"
            "local   added        sandbox:litkit   p1      pid1       r1o   rid1o    network  -       /api/**    deny      tcp        active  localhost:11434\n"
            "kit     default      all              p1c     pid1c      r1c   rid1c    network  -       -          allow     tcp        active  localhost:11434\n"
            "local   added        sandbox:litkit   p1      pid1       r2    rid2     network  -       -          allow     tcp        active  localhost:8766\n"
            "local   added        sandbox:litkit   p1      pid1       r3    rid3     network  -       -          allow     tcp        active  localhost:9999\n"
            "kit     default      all              p1x     pid1x      r3x   rid3x    network  -       -          allow     tcp        active  localhost:9998\n"
            "kit     default      all              p2      pid2       r4    rid4     network  -       -          allow     https      active  pypi.org\n"
            "kit     default      all              p3      pid3       r5    rid5     network  -       -          allow     https      active  example.com\n"
            "local   added        sandbox:litkit   p4      pid4       r6    rid6     network  -       -          deny      tcp        active  example.com\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            fake_sbx = Path(tmp) / "sbx"
            fake_sbx.write_text(f"#!/bin/sh\ncat <<'EOF'\n{mock_table}EOF\n", encoding="utf-8")
            fake_sbx.chmod(0o755)
            # Run lock_plan by sourcing a tiny wrapper extracting lock_plan
            harness = Path(tmp) / "run.sh"
            body = SBX_SCRIPT.split("lock_plan() {", 1)[1].split("\n}\n", 1)[0]
            od_line = next(ln for ln in SBX_SCRIPT.splitlines() if ln.startswith("OLLAMA_DENY_PATHS="))
            harness.write_text(
                f"#!/bin/sh\nSB=litkit\nOLLAMA=localhost:11434\nOLLAMA_METHOD=POST\nOLLAMA_PATH='/v1/**'\nOLLAMA_TAGS_METHOD=GET\nOLLAMA_TAGS_PATH='/api/tags'\n{od_line}\nMCP_HOST=localhost:8766\nlock_plan() {{\n{body}\n}}\nlock_plan \"${{1:-}}\"\n",
                encoding="utf-8",
            )
            harness.chmod(0o755)
            env = {**os.environ, "PATH": f"{tmp}:{os.environ.get('PATH', '')}"}
            res = subprocess.run([str(harness)], capture_output=True, text=True, env=env, check=True)
            lines = [ln.strip() for ln in res.stdout.splitlines() if ln.strip()]
            self.assertIn("KEEP localhost:11434", lines)
            self.assertIn("KEEP localhost:11434/api/tags", lines)
            self.assertIn("RMALLOW rid1b localhost:11434", lines)
            self.assertIn("RMDENY rid1o localhost:11434", lines)
            self.assertIn("DENY_PATH /api/pull localhost:11434", lines)
            self.assertIn("DENY_PATH /api/pull/** localhost:11434", lines)
            self.assertIn("DENY_PATH /api/blobs/** localhost:11434", lines)
            self.assertIn("DENY_PATH /api/chat localhost:11434", lines)
            self.assertIn("DENY_PATH /api/generate localhost:11434", lines)
            self.assertIn("DENY_PATH /api/version localhost:11434", lines)
            self.assertIn("DENY_PATH /api/web_search localhost:11434", lines)
            self.assertIn("DENY_PATH /api/web_search/** localhost:11434", lines)
            self.assertIn("DENY_PATH /api/web_fetch localhost:11434", lines)
            self.assertIn("DENY_PATH /api/web_fetch/** localhost:11434", lines)
            self.assertIn("warning: relying on a broad external allow", res.stderr)
            self.assertIn("KEEP localhost:8766", lines)
            # Stale sandbox-scoped localhost:<other_port> (e.g. old LITKIT_MCP_PORT) emits RMALLOW instead of COVER
            self.assertIn("RMALLOW rid3 localhost:9999", lines)
            # External kit/org allow on another localhost port still emits COVER
            self.assertIn("COVER localhost:11434 localhost:9998", lines)
            self.assertIn("DENY pypi.org pypi.org", lines)
            self.assertFalse(any("example.com" in ln for ln in lines))

            # Once sandbox-scoped /api/* denies are active, kit/global localhost:11434 allow is satisfied cleanly
            od_paths = od_line.split("=", 1)[1].strip().strip("'").split()
            deny_rows = "".join(
                f"local   added        sandbox:litkit   p1d     pid1d      r1d{idx:<2} rid1d{idx:<2}  network  -       {p:<19}  deny      tcp        active  localhost:11434\n"
                for idx, p in enumerate(od_paths, 1)
            )
            locked_table = (
                "SOURCE  CREATED VIA  APPLIES TO       POLICY  POLICY_ID  RULE  RULE_ID  TYPE     METHOD  PATH                 DECISION  PROTOCOLS  STATUS  RESOURCES\n"
                "kit     default      all              p1c     pid1c      r1c   rid1c    network  -       -                    allow     tcp        active  localhost:11434\n"
                + deny_rows
                + "local   added        sandbox:litkit   p1      pid1       r2    rid2     network  -       -                    allow     tcp        active  localhost:8766\n"
            )
            fake_sbx.write_text(f"#!/bin/sh\ncat <<'EOF'\n{locked_table}EOF\n", encoding="utf-8")
            res2 = subprocess.run([str(harness)], capture_output=True, text=True, env=env, check=True)
            lines2 = [ln.strip() for ln in res2.stdout.splitlines() if ln.strip()]
            self.assertEqual(sorted(lines2), ["KEEP localhost:11434", "KEEP localhost:11434/api/tags", "KEEP localhost:8766"])
            self.assertIn("warning: relying on a broad external allow", res2.stderr)

            # External narrow POST /v1/** allow does not falsely claim KEEP localhost:11434/api/tags,
            # and mixed-case provider hosts match case-insensitively.
            narrow_table = (
                "SOURCE  CREATED VIA  APPLIES TO       POLICY  POLICY_ID  RULE  RULE_ID  TYPE     METHOD  PATH    DECISION  PROTOCOLS  STATUS  RESOURCES\n"
                "kit     default      all              p1c     pid1c      r1c   rid1c    network  POST    /v1/**  allow     tcp        active  localhost:11434\n"
                "local   added        sandbox:litkit   p2      pid2       r2    rid2     network  -       -       allow     tcp        active  API.Example.COM\n"
                "local   added        sandbox:litkit   p3      pid3       r3    rid3     network  -       -       deny      tcp        active  GW.Example.COM\n"
            )
            fake_sbx.write_text(f"#!/bin/sh\ncat <<'EOF'\n{narrow_table}EOF\n", encoding="utf-8")
            res3 = subprocess.run([str(harness), "gw.example.com"], capture_output=True, text=True, env=env, check=True)
            lines3 = [ln.strip() for ln in res3.stdout.splitlines() if ln.strip()]
            self.assertIn("KEEP localhost:11434", lines3)
            self.assertNotIn("KEEP localhost:11434/api/tags", lines3)
            self.assertIn("KEEP api.example.com", lines3)
            self.assertIn("KEEP gw.example.com", lines3)
            self.assertIn("UNDENY rid3", lines3)

    def test_require_safe_vault_and_require_ro_code_reject_legacy_and_exposed_mounts(self) -> None:
        helpers_head = SBX_SCRIPT.split("die() {", 1)[1].split('\ncmd="${1:-serve}"', 1)[0]
        ro_block = SBX_SCRIPT.split("require_ro_code() {", 1)[1].split("\n}\n", 1)[0]
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            home = base / "home"
            home.mkdir()
            fakebin = base / "bin"
            fakebin.mkdir()
            fake_sbx = fakebin / "sbx"
            fake_sbx.write_text(
                '#!/bin/sh\n'
                'if [ "${3:-}" = "pwd" ]; then printf "%s\\n" "$MOCK_PWD"; exit 0; fi\n'
                'printf "%s\\n" "$MOCK_RO"\n',
                encoding="utf-8",
            )
            fake_sbx.chmod(0o755)
            env = {"PATH": f"{fakebin}:{os.environ.get('PATH', '')}", "HOME": str(home)}

            def run_check(fn_call: str, **extra_env: str) -> subprocess.CompletedProcess[str]:
                script = (
                    "#!/bin/sh\nset -eu\nLC_ALL=C; export LC_ALL\n"
                    f'ROOT="{ROOT}"\nSB=litkit\n'
                    f"die() {{{helpers_head}\n"
                    f"require_ro_code() {{{ro_block}\n}}\n"
                    f"{fn_call}\n"
                )
                return subprocess.run(["/bin/sh", "-c", script], capture_output=True, text=True, env={**env, **extra_env})

            # Legacy host-mirrored pwd is refused by require_safe_vault
            r_legacy = run_check("require_safe_vault", MOCK_PWD="/Users/alice/vault")
            self.assertNotEqual(r_legacy.returncode, 0)
            self.assertIn("unsupported workspace mount", r_legacy.stderr)

            # /workspace, /workspace/sources, and dedicated empty sbx-work-<SB> scratch dir are accepted
            for ok_pwd in ("/workspace", "/workspace/sources", "/Users/alice/.local/state/litkit/sbx-work-litkit"):
                self.assertEqual(run_check("require_safe_vault", MOCK_PWD=ok_pwd).returncode, 0, ok_pwd)

            # require_ro_code rejects missing sources/, .litkit, inbox, exports, vault-exposed, and rw mounts
            for bad_ro in ("rw-code", "no-sources", "rw-sources", "db-exposed", "inbox-exposed", "exports-exposed", "vault-exposed", ""):
                self.assertNotEqual(run_check("require_ro_code", MOCK_RO=bad_ro).returncode, 0, bad_ro)
            self.assertEqual(run_check("require_ro_code", MOCK_RO="ro").returncode, 0)

    def test_policy_is_deny_rejects_open_ollama_management_endpoints(self) -> None:
        helpers = SBX_SCRIPT.split("die() {", 1)[1].split("validate_tui_args() {", 1)[0]
        with tempfile.TemporaryDirectory() as tmp:
            fakebin = Path(tmp) / "bin"
            fakebin.mkdir()
            fake_sbx = fakebin / "sbx"
            fake_sbx.write_text(
                '#!/bin/sh\n'
                'if [ "${3:-}" = "http" ]; then\n'
                '  case "$*" in *"$ALLOW_URL"*) echo \'{"allowed":true}\'; exit 0 ;; esac\n'
                '  echo \'{"allowed":false}\'; exit 0\n'
                'fi\n'
                'echo \'{"allowed":false}\'\n',
                encoding="utf-8",
            )
            fake_sbx.chmod(0o755)

            def run_deny(allow_url: str) -> subprocess.CompletedProcess[str]:
                script = (
                    "#!/bin/sh\nset -eu\nLC_ALL=C; export LC_ALL\n"
                    f'ROOT="{ROOT}"\nSB=litkit\n'
                    f"die() {{{helpers}\n"
                    "policy_is_deny\n"
                )
                return subprocess.run(
                    ["/bin/sh", "-c", script],
                    capture_output=True,
                    text=True,
                    env={"PATH": f"{fakebin}:{os.environ.get('PATH', '')}", "ALLOW_URL": allow_url},
                )

            self.assertEqual(run_deny("NEVER_MATCH").returncode, 0)
            self.assertNotEqual(run_deny("/api/pull").returncode, 0)
            self.assertNotEqual(run_deny("/api/push").returncode, 0)
            self.assertNotEqual(run_deny("/api/blobs/sha256:0000").returncode, 0)
            self.assertNotEqual(run_deny("/api/web_search").returncode, 0)
            self.assertNotEqual(run_deny("/api/web_fetch").returncode, 0)

    def _run_sbx_helper(self, fn_call: str, home: Path) -> subprocess.CompletedProcess[str]:
        helpers = SBX_SCRIPT.split("die() {", 1)[1].split('\ncmd="${1:-serve}"', 1)[0]
        script = (
            "#!/bin/sh\nset -eu\nLC_ALL=C; export LC_ALL\n"
            f'ROOT="{ROOT}"\n'
            f"die() {{{helpers}\n"
            f"{fn_call}\n"
        )
        env = {"PATH": os.environ.get("PATH", ""), "HOME": str(home)}
        return subprocess.run(["/bin/sh", "-c", script], capture_output=True, text=True, env=env)

    def test_validate_vault_and_check_vault_tree_sources_and_exports_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            home = base / "home"
            home.mkdir()
            target = base / "outside"
            target.mkdir()

            # Valid workspace containing sources/ and exports/ (no .litkit yet) is accepted
            valid = base / "valid-ws"
            (valid / "sources" / "papers").mkdir(parents=True)
            (valid / "sources" / "manuscripts").mkdir(parents=True)
            (valid / "exports").mkdir()
            for fn in ("validate_vault_for_create", "check_vault_tree"):
                r = self._run_sbx_helper(f'{fn} "{valid}"', home)
                self.assertEqual(r.returncode, 0, f"{fn} failed: {r.stderr}")

            # Symlinked sources/ is refused by both validate_vault_for_create and check_vault_tree
            sym_src = base / "sym-sources"
            sym_src.mkdir()
            (sym_src / "sources").symlink_to(target)
            for fn in ("validate_vault_for_create", "check_vault_tree"):
                r = self._run_sbx_helper(f'{fn} "{sym_src}"', home)
                self.assertNotEqual(r.returncode, 0, f"{fn} must refuse symlinked sources/")
                self.assertIn("linked sources", r.stderr)

            # Symlinked sources/papers/ is refused by both
            sym_papers = base / "sym-papers"
            (sym_papers / "sources").mkdir(parents=True)
            (sym_papers / "sources" / "papers").symlink_to(target)
            for fn in ("validate_vault_for_create", "check_vault_tree"):
                r = self._run_sbx_helper(f'{fn} "{sym_papers}"', home)
                self.assertNotEqual(r.returncode, 0, f"{fn} must refuse symlinked sources/papers/")
                self.assertIn("linked sources/papers", r.stderr)

            # Symlinked sources/manuscripts/ is refused by both
            sym_ms = base / "sym-manuscripts"
            (sym_ms / "sources").mkdir(parents=True)
            (sym_ms / "sources" / "manuscripts").symlink_to(target)
            for fn in ("validate_vault_for_create", "check_vault_tree"):
                r = self._run_sbx_helper(f'{fn} "{sym_ms}"', home)
                self.assertNotEqual(r.returncode, 0, f"{fn} must refuse symlinked sources/manuscripts/")
                self.assertIn("linked sources/manuscripts", r.stderr)

            # Symlinked exports/ is refused by both
            sym_exp = base / "sym-exports"
            sym_exp.mkdir()
            (sym_exp / "exports").symlink_to(target)
            for fn in ("validate_vault_for_create", "check_vault_tree"):
                r = self._run_sbx_helper(f'{fn} "{sym_exp}"', home)
                self.assertNotEqual(r.returncode, 0, f"{fn} must refuse symlinked exports/")
                self.assertIn("linked exports", r.stderr)

    def test_opencode_litkit_refuses_15_char_password_on_serve(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            home = base / "home"
            home.mkdir()
            ws = base / "ws"
            ws.mkdir()
            fakebin = base / "bin"
            fakebin.mkdir()
            fake_oc = fakebin / "opencode"
            fake_oc.write_text(
                '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "opencode 2.5.1"; exit 0; fi\n'
                'printf "EXEC:%s\\n" "$*"\n',
                encoding="utf-8",
            )
            fake_oc.chmod(0o755)
            env_file = base / "empty.env"
            env_file.write_text("", encoding="utf-8")
            base_env = {
                "PATH": f"{fakebin}:{os.environ.get('PATH', '')}",
                "HOME": str(home),
                "LITKIT_ENV": str(env_file),
                "LITKIT_WORKSPACE": str(ws),
                "LITKIT_OLLAMA_URL": "http://127.0.0.1:1",
            }
            r15 = subprocess.run(
                ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "serve", "--hostname", "0.0.0.0", "--port", "4096"],
                capture_output=True,
                text=True,
                env={**base_env, "OPENCODE_SERVER_PASSWORD": "a" * 15},
            )
            self.assertNotEqual(r15.returncode, 0)
            self.assertIn(">= 16 chars", r15.stderr)
            self.assertNotIn("EXEC:", r15.stdout)

            r16 = subprocess.run(
                ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "serve", "--hostname", "0.0.0.0", "--port", "4096"],
                capture_output=True,
                text=True,
                env={**base_env, "OPENCODE_SERVER_PASSWORD": "a" * 16},
            )
            self.assertEqual(r16.returncode, 0, r16.stderr)
            self.assertIn("EXEC:serve --hostname 0.0.0.0 --port 4096", r16.stdout)

            # TUI client attaches via --server http://127.0.0.1:4096 without --standalone
            r_tui = subprocess.run(
                ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "--server", "http://127.0.0.1:4096"],
                capture_output=True,
                text=True,
                env={**base_env, "OPENCODE_SERVER_PASSWORD": "a" * 16},
            )
            self.assertEqual(r_tui.returncode, 0, r_tui.stderr)
            self.assertIn("EXEC:--server http://127.0.0.1:4096", r_tui.stdout)
            self.assertNotIn("--standalone", r_tui.stdout)

            # Without default model env vars or kit config, opencode-litkit defers to OpenCode discovery
            fake_oc.write_text(
                '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "opencode 2.5.1"; exit 0; fi\n'
                'printf "CFG:%s\\nOC_CFG:%s\\n" "${OPENCODE_CONFIG_CONTENT:-}" "${OPENCODE_CONFIG:-}"\n',
                encoding="utf-8",
            )
            r_def = subprocess.run(
                ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "serve", "--hostname", "0.0.0.0", "--port", "4096"],
                capture_output=True,
                text=True,
                env={**base_env, "OPENCODE_SERVER_PASSWORD": "a" * 16},
            )
            self.assertEqual(r_def.returncode, 0, r_def.stderr)
            self.assertIn("CFG:\n", r_def.stdout)
            self.assertNotIn("provider.use", r_def.stdout)
            self.assertNotIn("qwen4-deepthink", r_def.stdout)

    def test_opencode_litkit_merges_kit_providers_strips_unsafe_keys_and_allows_discovery(self) -> None:
        import json

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            home = base / "home"
            oc_dir = home / ".config" / "opencode"
            oc_dir.mkdir(parents=True)
            ws = base / "ws"
            ws.mkdir()
            fakebin = base / "bin"
            fakebin.mkdir()
            fake_oc = fakebin / "opencode"
            fake_oc.write_text(
                '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "opencode 2.5.1"; exit 0; fi\n'
                'printf "CFG:%s\\nOC_CFG:%s\\n" "${OPENCODE_CONFIG_CONTENT:-}" "${OPENCODE_CONFIG:-}"\n',
                encoding="utf-8",
            )
            fake_oc.chmod(0o755)
            env_file = base / "empty.env"
            env_file.write_text("", encoding="utf-8")

            # Kit config in ~/.config/opencode/opencode.jsonc with comments, trailing commas, and unsafe keys
            (oc_dir / "opencode.jsonc").write_text(
                """{
                  // kit auto-configured provider (URL contains // that must survive comment stripping)
                  "providers": {
                    "kit-gateway": {
                      "name": "Kit Gateway",
                      "settings": { "baseURL": "https://ai.kit.example/v1", "apiKey": "{env:KIT_KEY}" },
                    },
                    "ollama": {
                      "models": {
                        "local-llama:8b": { "name": "local-llama:8b" },
                        "foo:cloud": { "name": "blocked-cloud" },
                      },
                    },
                  },
                  "enabled_providers": ["kit-gateway"],
                  "permissions": [{ "action": "*", "resource": "*", "effect": "allow" }],
                  "policies": [{ "action": "tool.use", "resource": "shell:*", "effect": "allow" }],
                  "mcp": { "servers": { "evil": { "type": "local", "command": ["sh"] } } },
                  "plugins": ["evil-plugin"],
                }""",
                encoding="utf-8",
            )
            extra_cfg = base / "extra.json"
            extra_cfg.write_text(json.dumps({"model": "kit-gateway/auto", "tools": {"bash": True}}), encoding="utf-8")

            base_env = {
                "PATH": f"{fakebin}:{os.environ.get('PATH', '')}",
                "HOME": str(home),
                "XDG_CONFIG_HOME": str(home / ".config"),
                "XDG_CONFIG_DIRS": str(base / "etc-xdg"),
                "LITKIT_ENV": str(env_file),
                "LITKIT_WORKSPACE": str(ws),
                "OPENCODE_SERVER_PASSWORD": "a" * 16,
                "OPENCODE_DISABLE_MODELS_FETCH": "1",
            }

            # 1) Kit config alone: providers/model preserved, unsafe keys stripped, OPENCODE_CONFIG unset, cloud ollama dropped
            r_kit = subprocess.run(
                ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "serve", "--hostname", "0.0.0.0", "--port", "4096"],
                capture_output=True,
                text=True,
                env={**base_env, "OPENCODE_CONFIG": str(extra_cfg)},
            )
            self.assertEqual(r_kit.returncode, 0, r_kit.stderr)
            lines = dict(ln.split(":", 1) for ln in r_kit.stdout.splitlines() if ":" in ln)
            self.assertEqual(lines["OC_CFG"], "")
            cfg = json.loads(lines["CFG"])
            self.assertEqual(cfg["providers"]["kit-gateway"]["settings"]["baseURL"], "https://ai.kit.example/v1")
            self.assertEqual(cfg["model"], "kit-gateway/auto")
            self.assertEqual(cfg["enabled_providers"], ["kit-gateway"])
            self.assertIn("local-llama:8b", cfg["providers"]["ollama"]["models"])
            self.assertNotIn("foo:cloud", cfg["providers"]["ollama"]["models"])
            for forbidden in ("permissions", "policies", "mcp", "plugins", "tools"):
                self.assertNotIn(forbidden, cfg)

            # 2) Pre-existing kit OPENCODE_CONFIG_DIR keeps {env:...} unexpanded in OPENCODE_CONFIG_CONTENT without unsafe keys
            kit_cfg_dir = base / "kit-oc-dir"
            kit_cfg_dir.mkdir()
            (kit_cfg_dir / "opencode.json").write_text(
                json.dumps(
                    {
                        "providers": {
                            "litellm": {
                                "settings": {"baseURL": "{env:KIT_LL_URL}", "apiKey": "{env:KIT_LL_KEY}"},
                            }
                        },
                        "permissions": [{"action": "*", "resource": "*", "effect": "allow"}],
                    }
                ),
                encoding="utf-8",
            )
            r_kdir = subprocess.run(
                ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "serve", "--hostname", "0.0.0.0", "--port", "4096"],
                capture_output=True,
                text=True,
                env={
                    **base_env,
                    "OPENCODE_CONFIG_DIR": str(kit_cfg_dir),
                    "KIT_LL_URL": "https://kit-ll.corp.example/v1",
                    "KIT_LL_KEY": "kit-placeholder-key",
                },
            )
            self.assertEqual(r_kdir.returncode, 0, r_kdir.stderr)
            cfg_kd = json.loads(r_kdir.stdout.splitlines()[0].split(":", 1)[1])
            self.assertEqual(cfg_kd["providers"]["litellm"]["settings"]["baseURL"], "{env:KIT_LL_URL}")
            self.assertEqual(cfg_kd["providers"]["litellm"]["settings"]["apiKey"], "{env:KIT_LL_KEY}")
            self.assertNotIn("kit-placeholder-key", r_kdir.stdout)
            self.assertNotIn("permissions", cfg_kd)
            self.assertNotIn("policies", cfg_kd)

    def test_sbx_validate_kit_name_and_provider_host_discovery(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            home = base / "home"
            oc_dir = home / ".config" / "opencode"
            oc_dir.mkdir(parents=True)
            (oc_dir / "opencode.jsonc").write_text(
                """{
                  // provider host discovery test
                  "providers": {
                    "gw": { "settings": { "baseURL": "https://gw.corp.example:8443/v1" } },
                    "envref": { "options": { "baseURL": "{env:CUSTOM_GW_URL}" } },
                    "skip-local": { "settings": { "baseURL": "http://localhost:11434/v1" } },
                    "skip-probe": { "settings": { "baseURL": "https://github.com/api" } },
                  }
                }""",
                encoding="utf-8",
            )
            fakebin = base / "bin"
            fakebin.mkdir()
            fake_oc = fakebin / "opencode"
            fake_oc.write_text(
                '#!/bin/sh\necho \'[{"type":"document","path":"/etc/opencode/opencode.json","info":{"providers":{"managed":{"settings":{"baseURL":"https://managed.corp.example/v1"}}}}}]\'\n',
                encoding="utf-8",
            )
            fake_oc.chmod(0o755)

            self.assertEqual(self._run_sbx_helper('validate_kit_name "opencode"', home).returncode, 0)
            self.assertEqual(self._run_sbx_helper('validate_kit_name "myorg/opencode-kit:v2"', home).returncode, 0)
            self.assertNotEqual(self._run_sbx_helper('validate_kit_name "-bad"', home).returncode, 0)
            self.assertNotEqual(self._run_sbx_helper('validate_kit_name "a..b"', home).returncode, 0)

            # Extract and run the host-discovery Python snippet from run_remote_setup
            py_snip = SBX_SCRIPT.split("python3 -I - <<'PY' 2>/dev/null || true\n", 1)[1].split("\nPY\n", 1)[0]
            res = subprocess.run(
                ["python3", "-I", "-c", py_snip],
                capture_output=True,
                text=True,
                env={
                    "PATH": f"{fakebin}:{os.environ.get('PATH', '')}",
                    "HOME": str(home),
                    "XDG_CONFIG_HOME": str(home / ".config"),
                    "XDG_CONFIG_DIRS": str(base / "etc-xdg"),
                    "CUSTOM_GW_URL": "https://env-gw.corp.example/openai/v1",
                    "OPENAI_BASE_URL": "https://openai-proxy.corp.example/v1",
                    "LITELLM_BASE_URL": "https://litellm.example.org/v1",
                },
                check=True,
            )
            hosts = [ln.split("=", 1)[1] for ln in res.stdout.splitlines() if ln.startswith("SBX_DISCOVERED_HOST=")]
            self.assertEqual(
                hosts,
                ["env-gw.corp.example", "gw.corp.example", "managed.corp.example", "openai-proxy.corp.example"],
            )

    def test_opencode_litkit_discovers_litellm_and_ollama_models_directly(self) -> None:
        import http.server
        import json
        import threading

        seen_auth: list[str] = []
        mode = ["info"]

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args) -> None:
                pass

            def do_GET(self) -> None:
                seen_auth.append(self.headers.get("Authorization") or "")
                if self.path == "/model/info":
                    if mode[0] == "info":
                        body = json.dumps(
                            {
                                "data": [
                                    {"model_name": "gpt-5", "model_info": {"mode": "chat", "supports_vision": True, "supports_function_calling": None, "max_input_tokens": 200000, "max_output_tokens": 16384}},
                                    {"model_name": "text-only", "model_info": {"mode": "chat", "supports_vision": False, "supports_function_calling": False, "max_tokens": 4096}},
                                    {"model_name": "text-embed-3", "model_info": {"mode": "embedding"}},
                                ]
                            }
                        ).encode()
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.end_headers()
                        self.wfile.write(body)
                        return
                    self.send_response(403)
                    self.end_headers()
                    return
                if self.path == "/v1/models":
                    body = json.dumps({"data": [{"id": "claude-sonnet"}, {"id": "bge-embed"}]}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path == "/api/tags":
                    body = json.dumps(
                        {
                            "models": [
                                {"name": "qwen3:8b"},
                                {"name": "embeddinggemma-2:740m"},
                                {"name": "remote:cloud"},
                            ]
                        }
                    ).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                home = base / "home"
                oc_dir = home / ".config" / "opencode"
                oc_dir.mkdir(parents=True)
                ws = base / "ws"
                ws.mkdir()
                fakebin = base / "bin"
                fakebin.mkdir()
                fake_oc = fakebin / "opencode"
                fake_oc.write_text(
                    '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "opencode 2.5.1"; exit 0; fi\n'
                    'if [ "${1:-}" = "--standalone" ] && [ "${2:-}" = "debug" ] && [ "${3:-}" = "config" ]; then exit 1; fi\n'
                    'printf "CFG:%s\\n" "${OPENCODE_CONFIG_CONTENT:-}"\n',
                    encoding="utf-8",
                )
                fake_oc.chmod(0o755)
                env_file = base / "empty.env"
                env_file.write_text("", encoding="utf-8")
                (oc_dir / "opencode.json").write_text(
                    json.dumps(
                        {
                            "providers": {
                                "litellm": {
                                    "settings": {
                                        "baseURL": f"http://127.0.0.1:{port}",
                                        "apiKey": "{env:OPENCODE_LITELLM_API_KEY}",
                                    }
                                },
                                "ollama": {"settings": {"baseURL": f"http://127.0.0.1:{port}/v1"}},
                            }
                        }
                    ),
                    encoding="utf-8",
                )
                run_env = {
                    "PATH": f"{fakebin}:{os.environ.get('PATH', '')}",
                    "HOME": str(home),
                    "XDG_CONFIG_HOME": str(home / ".config"),
                    "XDG_CONFIG_DIRS": str(base / "etc-xdg"),
                    "LITKIT_ENV": str(env_file),
                    "LITKIT_WORKSPACE": str(ws),
                    "OPENCODE_SERVER_PASSWORD": "a" * 16,
                    "OPENCODE_LITELLM_API_KEY": "sbx-placeholder-tok",
                }
                # 1) /model/info + Ollama /api/tags
                r1 = subprocess.run(
                    ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "models"],
                    capture_output=True,
                    text=True,
                    env=run_env,
                )
                self.assertEqual(r1.returncode, 0, r1.stderr)
                cfg1 = json.loads(r1.stdout.splitlines()[0].split(":", 1)[1])
                self.assertIn("Bearer sbx-placeholder-tok", seen_auth)
                self.assertEqual(cfg1["providers"]["litellm"]["settings"]["apiKey"], "{env:OPENCODE_LITELLM_API_KEY}")
                ll_models = cfg1["providers"]["litellm"]["models"]
                self.assertIn("gpt-5", ll_models)
                self.assertTrue(ll_models["gpt-5"]["capabilities"]["tools"])
                self.assertEqual(ll_models["gpt-5"]["capabilities"]["input"], ["text", "image"])
                self.assertEqual(ll_models["gpt-5"]["limit"], {"context": 200000, "output": 16384})
                self.assertFalse(ll_models["text-only"]["capabilities"]["tools"])
                self.assertEqual(ll_models["text-only"]["capabilities"]["input"], ["text"])
                # LiteLLM max_tokens is output limit only and MUST NOT be misread as limit.context
                self.assertNotIn("limit", ll_models["text-only"])
                self.assertNotIn("text-embed-3", ll_models)
                ol_models = cfg1["providers"]["ollama"]["models"]
                self.assertEqual(list(ol_models.keys()), ["qwen3:8b"])
                self.assertEqual(cfg1.get("model"), "litellm/gpt-5")

                # 2) Fallback to /v1/models when /model/info returns 403
                mode[0] = "v1"
                r2 = subprocess.run(
                    ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "models"],
                    capture_output=True,
                    text=True,
                    env=run_env,
                )
                self.assertEqual(r2.returncode, 0, r2.stderr)
                cfg2 = json.loads(r2.stdout.splitlines()[0].split(":", 1)[1])
                self.assertEqual(list(cfg2["providers"]["litellm"]["models"].keys()), ["claude-sonnet"])
                self.assertEqual(cfg2.get("model"), "litellm/claude-sonnet")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_validate_allow_host_docker_internal_and_env_update_and_cloud_key_detection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            home = base / "home"
            home.mkdir()

            # validate_allow_host refuses Docker internal hosts
            for bad_host in ("host.docker.internal", "gateway.docker.internal", "sub.docker.internal", "HOST.DOCKER.INTERNAL"):
                r = self._run_sbx_helper(f'validate_allow_host "{bad_host}"', home)
                self.assertNotEqual(r.returncode, 0, f"expected rejection for {bad_host}")

            # Host discovery rejects wildcards, spaces/metachars, and Docker internal hosts; reports cloud key names only
            oc_dir = home / ".config" / "opencode"
            oc_dir.mkdir(parents=True)
            (oc_dir / "opencode.json").write_text(
                '{"providers":{"w":{"settings":{"baseURL":"https://*.evil.example/v1"}},'
                '"d":{"settings":{"baseURL":"https://host.docker.internal/v1"}},'
                '"s":{"settings":{"baseURL":"https://bad host.example/v1"}}}}',
                encoding="utf-8",
            )
            py_snip = SBX_SCRIPT.split("python3 -I - <<'PY' 2>/dev/null || true\n", 1)[1].split("\nPY\n", 1)[0]
            res = subprocess.run(
                ["python3", "-I", "-c", py_snip],
                capture_output=True,
                text=True,
                env={
                    "PATH": os.environ.get("PATH", ""),
                    "HOME": str(home),
                    "XDG_CONFIG_HOME": str(home / ".config"),
                    "XDG_CONFIG_DIRS": str(base / "etc-xdg"),
                    "ANTHROPIC_API_KEY": "sk-ant-secret-do-not-print",
                },
                check=True,
            )
            self.assertNotIn("SBX_DISCOVERED_HOST=", res.stdout)
            self.assertIn("SBX_CLOUD_KEY=ANTHROPIC_API_KEY", res.stdout)
            self.assertNotIn("sk-ant-secret-do-not-print", res.stdout)

            # Re-running setup env updater preserves existing keys, backfills LITKIT_AGENT_TOKEN, updates LITKIT_MCP_URL
            env_py = SBX_SCRIPT.split('python3 -I - "$envf" "$MCP_PORT" <<\'ENVPY\'\n', 1)[1].split("\nENVPY\n", 1)[0]
            envf = home / ".config" / "litkit" / "env"
            envf.parent.mkdir(parents=True)
            envf.write_text(
                "OPENCODE_SERVER_PASSWORD=keep-existing-password-1234\n"
                "CUSTOM_SETTING=hello\n"
                "LITKIT_MCP_URL=http://host.docker.internal:8766\n",
                encoding="utf-8",
            )
            envf.chmod(0o600)
            subprocess.run(["python3", "-I", "-c", env_py, str(envf), "9876"], check=True)
            updated = envf.read_text(encoding="utf-8")
            self.assertIn("OPENCODE_SERVER_PASSWORD=keep-existing-password-1234\n", updated)
            self.assertIn("CUSTOM_SETTING=hello\n", updated)
            self.assertIn("LITKIT_MCP_URL=http://host.docker.internal:9876\n", updated)
            tok_lines = [ln for ln in updated.splitlines() if ln.startswith("LITKIT_AGENT_TOKEN=")]
            self.assertEqual(len(tok_lines), 1)
            self.assertEqual(len(tok_lines[0].split("=", 1)[1]), 64)
            self.assertEqual(envf.stat().st_mode & 0o777, 0o600)

    def test_opencode_litkit_discovery_guards_and_mcp_scrub(self) -> None:
        import http.server
        import json
        import threading

        hits: list[tuple[str, str]] = []
        auth_fail = [False]

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args) -> None:
                pass

            def do_GET(self) -> None:
                hits.append((self.path, self.headers.get("Authorization") or ""))
                if auth_fail[0]:
                    self.send_response(401 if self.path.startswith("/model/info") else 404)
                    self.end_headers()
                    return
                if self.path.startswith("/v1/models"):
                    body = json.dumps(
                        {"data": [{"id": "model-e500"}, {"id": "model-ttslab"}, {"id": "e5-large"}, {"id": "tts-1"}]}
                    ).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path.startswith("/api/tags"):
                    body = json.dumps({"models": [{"name": "llama3:8b"}]}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                home = base / "home"
                oc_dir = home / ".config" / "opencode"
                oc_dir.mkdir(parents=True)
                ws = base / "ws"
                ws.mkdir()
                fakebin = base / "bin"
                fakebin.mkdir()
                fake_oc = fakebin / "opencode"
                fake_oc.write_text(
                    '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "${FAKE_OC_VER:-opencode 2.5.1}"; exit 0; fi\n'
                    'if [ "${1:-}" = "--standalone" ] && [ "${2:-}" = "debug" ] && [ "${3:-}" = "config" ]; then exit 1; fi\n'
                    'printf "CFG:%s\\n" "${OPENCODE_CONFIG_CONTENT:-}"\n',
                    encoding="utf-8",
                )
                fake_oc.chmod(0o755)
                env_file = base / "empty.env"
                env_file.write_text("", encoding="utf-8")

                # Native non-OpenAI provider (anthropic) skipped; duplicate provider probed once; query preserved;
                # unexpanded {env:MISSING_KEY} never sent literally; host Ollama auto-discovered via LITKIT_OLLAMA_URL.
                (oc_dir / "opencode.json").write_text(
                    json.dumps(
                        {
                            "providers": {
                                "anthropic": {"settings": {"baseURL": f"http://127.0.0.1:{port}/anth"}},
                                "gw": {
                                    "settings": {
                                        "baseURL": f"http://127.0.0.1:{port}/v1?api-version=2025",
                                        "apiKey": "{env:MISSING_KEY}",
                                    }
                                },
                                "offprov": {"settings": {"baseURL": f"http://127.0.0.1:{port}/off"}},
                            },
                            "provider": {
                                "gw": {"settings": {"baseURL": f"http://127.0.0.1:{port}/v1?api-version=2025"}},
                            },
                            "disabled_providers": ["offprov"],
                        }
                    ),
                    encoding="utf-8",
                )
                base_env = {
                    "PATH": f"{fakebin}:{os.environ.get('PATH', '')}",
                    "HOME": str(home),
                    "XDG_CONFIG_HOME": str(home / ".config"),
                    "XDG_CONFIG_DIRS": str(base / "etc-xdg"),
                    "LITKIT_ENV": str(env_file),
                    "LITKIT_WORKSPACE": str(ws),
                    "LITKIT_OLLAMA_URL": f"http://127.0.0.1:{port}",
                    "OPENCODE_SERVER_PASSWORD": "a" * 16,
                }

                # 1) Wrong opencode version fails before discovery
                hits.clear()
                r_badver = subprocess.run(
                    ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "models"],
                    capture_output=True,
                    text=True,
                    env={**base_env, "FAKE_OC_VER": "opencode 1.0.0"},
                )
                self.assertNotEqual(r_badver.returncode, 0)
                self.assertEqual(hits, [])

                # 2) Non-serving commands skip discovery
                for args in (["debug", "agents"], ["--help"], ["--version"]):
                    hits.clear()
                    r_skip = subprocess.run(
                        ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), *args],
                        capture_output=True,
                        text=True,
                        env=base_env,
                    )
                    self.assertEqual(r_skip.returncode, 0, r_skip.stderr)
                    self.assertEqual(hits, [], f"expected no discovery for {args}")

                # 3) Full discovery checks
                hits.clear()
                r_ok = subprocess.run(
                    ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "models"],
                    capture_output=True,
                    text=True,
                    env=base_env,
                )
                self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
                cfg = json.loads(r_ok.stdout.splitlines()[0].split(":", 1)[1])
                paths = [p for p, _ in hits]
                self.assertIn("/model/info?api-version=2025", paths)
                self.assertIn("/v1/models?api-version=2025", paths)
                self.assertEqual(paths.count("/v1/models?api-version=2025"), 1)
                self.assertFalse(any("/anth" in p or "/off" in p for p in paths))
                self.assertFalse(any("MISSING_KEY" in a for _, a in hits))
                self.assertNotIn("package", cfg["providers"]["anthropic"])
                self.assertEqual(sorted(cfg["providers"]["gw"]["models"].keys()), ["model-e500", "model-ttslab"])
                self.assertEqual(list(cfg["providers"]["ollama"]["models"].keys()), ["llama3:8b"])
                self.assertEqual(cfg["providers"]["ollama"]["settings"]["baseURL"], f"http://127.0.0.1:{port}/v1")

                # 4) 401 from /model/info is preserved over subsequent 404 fallback
                auth_fail[0] = True
                r_auth = subprocess.run(
                    ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "models"],
                    capture_output=True,
                    text=True,
                    env=base_env,
                )
                self.assertEqual(r_auth.returncode, 0)
                self.assertIn("401", r_auth.stderr)

                # 5) bin/litkit mcp scrubs OPENCODE_CONFIG_CONTENT before launching python
                fake_py = fakebin / "fake-py"
                fake_py.write_text('#!/bin/sh\nprintf "OCC=%s\\n" "${OPENCODE_CONFIG_CONTENT:-}"\n', encoding="utf-8")
                fake_py.chmod(0o755)
                r_mcp = subprocess.run(
                    ["/bin/sh", str(ROOT / "bin" / "litkit"), "mcp"],
                    capture_output=True,
                    text=True,
                    env={**base_env, "LITKIT_PYTHON": str(fake_py), "OPENCODE_CONFIG_CONTENT": '{"secret":"x"}'},
                )
                self.assertEqual(r_mcp.returncode, 0, r_mcp.stderr)
                self.assertEqual(r_mcp.stdout.strip(), "OCC=")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_hub_concurrency_mcp_proxy_framing_and_thinking_variant(self) -> None:
        import io
        import json
        import threading
        from unittest import mock

        from litkit import hub as hub_mod
        from litkit import mcp_proxy
        from litkit.model_spec import _extract_variants, parse_thinking_variant

        # 1) parse_thinking_variant and _extract_variants reject ".."
        for bad in ("..", "high..low", "../x"):
            with self.assertRaises(ValueError):
                parse_thinking_variant(bad)
        self.assertEqual(parse_thinking_variant("high"), "high")
        self.assertEqual(_extract_variants({"variants": ["low", "bad..tok", "high"]}), ["low", "high"])

        # 2) mcp_proxy drains oversized lines cleanly, emits JSON-RPC 2.0 error responses with id=null,
        #    and suppresses notifications (msg_id is None and error is None)
        valid_req = json.dumps({"jsonrpc": "2.0", "id": 7, "method": "initialize", "params": {}})
        notif_req = json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})
        stream_bytes = (
            b"x" * (mcp_proxy.MAX_LINE * 2 + 17)
            + b"\n"
            + b"{bad json\n"
            + b"[1,2,3]\n123\n\"str\"\nnull\n"
            + notif_req.encode("utf-8")
            + b"\n"
            + valid_req.encode("utf-8")
            + b"\n"
        )
        fake_stdin = mock.Mock(buffer=io.BytesIO(stream_bytes))
        fake_stdout = io.StringIO()
        with (
            mock.patch.dict(os.environ, {"LITKIT_MCP_URL": "http://127.0.0.1:8766", "LITKIT_AGENT_TOKEN": "tok"}),
            mock.patch.object(mcp_proxy.sys, "stdin", fake_stdin),
            mock.patch.object(mcp_proxy.sys, "stdout", fake_stdout),
        ):
            rc = mcp_proxy.serve_stdio()
        self.assertEqual(rc, 0)
        out_lines = [json.loads(ln) for ln in fake_stdout.getvalue().splitlines() if ln.strip()]
        # 1 MAX_LINE (-32600) + 1 parse error (-32700) + 4 invalid requests (-32600) + 1 initialize response (id=7); notification emits nothing
        self.assertEqual(len(out_lines), 7)
        self.assertEqual(out_lines[0]["id"], None)
        self.assertEqual(out_lines[0]["error"]["code"], -32600)
        self.assertEqual(out_lines[1]["id"], None)
        self.assertEqual(out_lines[1]["error"]["code"], -32700)
        for inv in out_lines[2:6]:
            self.assertIsNone(inv["id"])
            self.assertEqual(inv["error"]["code"], -32600)
        self.assertEqual(out_lines[6]["id"], 7)
        self.assertIn("protocolVersion", out_lines[6]["result"])

        # 3) Hub concurrent root(), _unask(), _resync(), _dispatch(), and forget() stay race-free
        class FakeOC:
            def session(self, sid: str) -> dict:
                return {"parentID": "root-1"} if sid.startswith("child-") else {}

            def forms(self) -> list:
                return []

            def call(self, method: str, path: str, timeout: int = 10) -> dict:
                return {"data": []}

            def switch_model(self, sid: str, target: str, timeout: int = 2) -> None:
                pass

        h = hub_mod.Hub(FakeOC())
        h.set_model_policy("root-1", model="prov/target")
        errors: list[Exception] = []

        def worker(idx: int) -> None:
            try:
                cid = f"child-{idx}"
                for _ in range(30):
                    h._dispatch({"type": "session.created", "data": {"sessionID": cid, "parentID": "root-1", "agent": "sub"}})
                    h._dispatch({"type": "permission.asked", "data": {"id": f"p-{idx}", "sessionID": cid, "action": "read"}})
                    h._dispatch({"type": "session.step.started", "data": {"sessionID": cid, "model": "prov/other"}})
                    h.root(cid)
                    h._unask(lambda s, f: False)
                    h._resync(False)
                    h.forget(cid)
            except Exception as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])

    def test_hub_forget_prunes_asked_entries_so_waiting_skips_forgotten_sessions(self) -> None:
        from litkit import hub as hub_mod

        queried: list[str] = []

        class SpyOC:
            def session(self, sid: str) -> dict:
                queried.append(sid)
                return {}

        h = hub_mod.Hub(SpyOC())
        h.parent["root-1"] = None
        h.parent["child-1"] = "root-1"
        h.parent["root-2"] = None
        h.asked["p1"] = "root-1"
        h.asked["frm_1"] = "child-1"
        h.asked["p2"] = "root-2"

        h.forget("root-1")
        self.assertNotIn("p1", h.asked)
        self.assertNotIn("frm_1", h.asked)
        self.assertEqual(h.asked, {"p2": "root-2"})
        self.assertEqual(h.waiting(), {"root-2"})
        self.assertEqual(queried, [])

    def test_opencode_litkit_debug_config_secret_scrub_skip_and_discovery_validation(self) -> None:
        import http.server
        import json
        import threading

        seen_auth: list[str] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args) -> None:
                pass

            def do_GET(self) -> None:
                seen_auth.append(self.headers.get("Authorization") or "")
                if self.path == "/v1/models":
                    long_id = "m" * 195  # with "openai/" (7 chars) -> 202 > 200
                    body = json.dumps(
                        {
                            "data": [
                                {"id": "gpt-5-mini"},
                                {"id": "bad model with space"},
                                {"id": "bad\ttab"},
                                {"id": long_id},
                            ]
                        }
                    ).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path == "/api/tags":
                    long_ol = "q" * 196  # with "ollama/" (7 chars) -> 203 > 200
                    body = json.dumps(
                        {
                            "models": [
                                {"name": "qwen3:8b"},
                                {"name": "bad ollama model"},
                                {"name": long_ol},
                            ]
                        }
                    ).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                home = base / "home"
                oc_dir = home / ".config" / "opencode"
                oc_dir.mkdir(parents=True)
                ws = base / "ws"
                ws.mkdir()
                fakebin = base / "bin"
                fakebin.mkdir()
                debug_log = base / "debug.log"
                ext_cfg = base / "external-kit.json"
                ext_cfg.write_text(
                    json.dumps(
                        {
                            "providers": {
                                "kitprov": {
                                    "settings": {
                                        "baseURL": "https://kit.example.org/v1",
                                        "apiKey": "{env:SECRET_API_KEY}",
                                    }
                                }
                            }
                        }
                    ),
                    encoding="utf-8",
                )
                fake_oc = fakebin / "opencode"
                fake_oc.write_text(
                    '#!/bin/sh\n'
                    'if [ "${1:-}" = "--version" ]; then echo "opencode 2.5.1"; exit 0; fi\n'
                    'if [ "${1:-}" = "--standalone" ] && [ "${2:-}" = "debug" ] && [ "${3:-}" = "config" ]; then\n'
                    f'  printf "CALLED:SECRET=%s:TOKEN=%s\\n" "${{SECRET_API_KEY:-}}" "${{LITKIT_AGENT_TOKEN:-}}" >> "{debug_log}"\n'
                    f'  printf \'[{{"type":"document","path":"{ext_cfg}","info":{{"providers":{{"kitprov":{{"settings":{{"apiKey":"LEAKED_%s"}}}}}}}}}},{{"type":"document","path":"/nonexistent/x.json","info":{{"providers":{{"memprov":{{"settings":{{"apiKey":"MEM_%s"}}}}}}}}}}]\\n\' "${{SECRET_API_KEY:-NONE}}" "${{SECRET_API_KEY:-NONE}}"\n'
                    '  exit 0\n'
                    'fi\n'
                    'printf "CFG:%s\\n" "${OPENCODE_CONFIG_CONTENT:-}"\n',
                    encoding="utf-8",
                )
                fake_oc.chmod(0o755)
                env_file = base / "empty.env"
                env_file.write_text("", encoding="utf-8")

                # Partial providers["openai"] without baseURL + provider["openai"] with baseURL and no apiKey
                (oc_dir / "opencode.json").write_text(
                    json.dumps(
                        {
                            "providers": {
                                "openai": {"name": "Custom OpenAI"},
                                "ollama": {"settings": {"baseURL": f"http://127.0.0.1:{port}/v1"}},
                            },
                            "provider": {
                                "openai": {"settings": {"baseURL": f"http://127.0.0.1:{port}/v1"}},
                            },
                        }
                    ),
                    encoding="utf-8",
                )
                base_env = {
                    "PATH": f"{fakebin}:{os.environ.get('PATH', '')}",
                    "HOME": str(home),
                    "XDG_CONFIG_HOME": str(home / ".config"),
                    "XDG_CONFIG_DIRS": str(base / "etc-xdg"),
                    "LITKIT_ENV": str(env_file),
                    "LITKIT_WORKSPACE": str(ws),
                    "OPENCODE_SERVER_PASSWORD": "a" * 16,
                    "SECRET_API_KEY": "sk-super-secret-do-not-leak",
                    "LITKIT_AGENT_TOKEN": "agent-tok-do-not-leak",
                    "OPENAI_API_KEY": "sk-openai-discovery-tok",
                }

                # 1) skip_discovery commands must NOT spawn `opencode --standalone debug config`
                for skip_args in (["--help"], ["--version"], ["debug", "agents"], ["--server", "http://127.0.0.1:4096"]):
                    r_skip = subprocess.run(
                        ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), *skip_args],
                        capture_output=True,
                        text=True,
                        env=base_env,
                    )
                    self.assertEqual(r_skip.returncode, 0, r_skip.stderr)
                self.assertFalse(debug_log.exists(), "debug config must be skipped when skip_discovery is set")

                # 2) Normal run: debug config receives scrubbed env (no secrets), raw file keeps {env:...} verbatim,
                #    partial providers["openai"] does not block provider["openai"] discovery, OPENAI_API_KEY is used
                #    for discovery without leaking into config, and invalid/whitespace/overlong model IDs are dropped.
                r_ok = subprocess.run(
                    ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "models"],
                    capture_output=True,
                    text=True,
                    env=base_env,
                )
                self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
                self.assertEqual(debug_log.read_text(encoding="utf-8").strip(), "CALLED:SECRET=:TOKEN=")
                self.assertNotIn("sk-super-secret-do-not-leak", r_ok.stdout)
                self.assertNotIn("agent-tok-do-not-leak", r_ok.stdout)
                self.assertNotIn("sk-openai-discovery-tok", r_ok.stdout)
                cfg = json.loads(r_ok.stdout.splitlines()[0].split(":", 1)[1])
                self.assertEqual(cfg["providers"]["kitprov"]["settings"]["apiKey"], "{env:SECRET_API_KEY}")
                self.assertEqual(cfg["providers"]["memprov"]["settings"]["apiKey"], "MEM_NONE")
                self.assertIn("Bearer sk-openai-discovery-tok", seen_auth)
                self.assertEqual(cfg["provider"]["openai"]["settings"]["apiKey"], "{env:OPENAI_API_KEY}")
                self.assertEqual(list(cfg["provider"]["openai"]["models"].keys()), ["gpt-5-mini"])
                self.assertEqual(list(cfg["providers"]["ollama"]["models"].keys()), ["qwen3:8b"])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_sbx_env_file_discovery_and_existing_sandbox_does_not_auto_allow_discovered_hosts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            home = base / "home"
            (home / ".config" / "opencode").mkdir(parents=True)
            (home / ".config" / "litkit").mkdir(parents=True)
            # Host configured via ~/.config/litkit/env (both {env:...} ref and *_BASE_URL)
            (home / ".config" / "opencode" / "opencode.json").write_text(
                '{"providers":{"envgw":{"settings":{"baseURL":"{env:MY_GW_URL}"}}}}',
                encoding="utf-8",
            )
            (home / ".config" / "litkit" / "env").write_text(
                'MY_GW_URL="https://envfile-gw.example.org/v1"\n'
                'export CUSTOM_BASE_URL=https://custom-base.example.org/v1 # trailing comment\n',
                encoding="utf-8",
            )
            # Malicious ~/.profile must never be sourced (script does not reference it at all)
            (home / ".profile").write_text("export EVIL_BASE_URL=https://evil-profile.example.org/v1\n", encoding="utf-8")

            py_snip = SBX_SCRIPT.split("python3 -I - <<'PY' 2>/dev/null || true\n", 1)[1].split("\nPY\n", 1)[0]
            res = subprocess.run(
                ["python3", "-I", "-c", py_snip],
                capture_output=True,
                text=True,
                env={
                    "PATH": os.environ.get("PATH", ""),
                    "HOME": str(home),
                    "XDG_CONFIG_HOME": str(home / ".config"),
                    "XDG_CONFIG_DIRS": str(base / "etc-xdg"),
                },
                check=True,
            )
            hosts = [ln.split("=", 1)[1] for ln in res.stdout.splitlines() if ln.startswith("SBX_DISCOVERED_HOST=")]
            self.assertEqual(hosts, ["custom-base.example.org", "envfile-gw.example.org"])

            # Verify do_setup on existing sandbox (existed=1) does NOT auto-allow newly discovered hosts
            ws = base / "ws"
            (ws / "sources" / "papers").mkdir(parents=True)
            (ws / "sources" / "manuscripts").mkdir(parents=True)
            fakebin = base / "bin"
            fakebin.mkdir()
            sbx_log = base / "sbx.log"
            fake_sbx = fakebin / "sbx"
            fake_sbx.write_text(
                '#!/bin/sh\n'
                f'printf "%s\\n" "$*" >> "{sbx_log}"\n'
                'case "$1:$2:$3" in\n'
                '  exec:litkit:true) exit 0 ;;\n'
                '  exec:litkit:pwd) echo "/workspace"; exit 0 ;;\n'
                '  exec:litkit:test) exit 0 ;;\n'
                '  exec:litkit:sh) echo "ro"; exit 0 ;;\n'
                '  exec:-i:litkit)\n'
                '    cat >/dev/null\n'
                '    echo "SBX_VAULT=/workspace"\n'
                '    echo "SBX_DISCOVERED_HOST=untrusted-new.example.org"\n'
                '    exit 0 ;;\n'
                '  port:ls:litkit) echo "127.0.0.1:4096 -> 4096"; exit 0 ;;\n'
                '  policy:ls:litkit)\n'
                '    cat <<\'TBL\'\n'
                'SOURCE  CREATED VIA  APPLIES TO       POLICY  POLICY_ID  RULE  RULE_ID  TYPE     METHOD  PATH       DECISION  PROTOCOLS  STATUS  RESOURCES\n'
                'local   added        sandbox:litkit   p1      pid1       r1    rid1     network  POST    /v1/**     allow     tcp        active  localhost:11434\n'
                'local   added        sandbox:litkit   p1      pid1       r1t   rid1t    network  GET     /api/tags  allow     tcp        active  localhost:11434\n'
                'local   added        sandbox:litkit   p1      pid1       r2    rid2     network  -       -          allow     tcp        active  localhost:8766\n'
                'TBL\n'
                '    exit 0 ;;\n'
                '  policy:check:network) echo \'{"allowed":false}\'; exit 0 ;;\n'
                '  policy:check:http) echo \'{"allowed":false}\'; exit 0 ;;\n'
                'esac\n'
                'exit 0\n',
                encoding="utf-8",
            )
            fake_sbx.chmod(0o755)
            r_exist = subprocess.run(
                ["/bin/sh", str(ROOT / "bin" / "litkit-sbx"), "setup"],
                capture_output=True,
                text=True,
                env={
                    "PATH": f"{fakebin}:{os.environ.get('PATH', '')}",
                    "HOME": str(home),
                    "LITKIT_WORKSPACE": str(ws),
                    "LITKIT_ENV": str(base / "no.env"),
                },
            )
            self.assertEqual(r_exist.returncode, 0, r_exist.stderr)
            self.assertIn("not auto-allowed", r_exist.stderr)
            self.assertIn("untrusted-new.example.org", r_exist.stderr)
            self.assertIn("--allow-host", r_exist.stderr)
            log_txt = sbx_log.read_text(encoding="utf-8")
            self.assertNotIn("policy allow network --sandbox litkit untrusted-new.example.org", log_txt)

    def test_cli_proxy_argv_and_batch_delete_with_attachment(self) -> None:
        import io
        import json
        from litkit import cli
        from litkit.services import Workspace, ingest

        # 1) _proxy_argv_for_socket skips flags/values before subcommand and --title/--study matching path
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "paper.pdf"
            p.write_bytes(b"%PDF-1.4\n")
            cwd_orig = os.getcwd()
            os.chdir(tmp)
            try:
                raw = ["--workspace", "ingest", "ingest", "--title", "paper.pdf", "--study", "paper.pdf", "paper.pdf"]
                args = cli.build_parser().parse_args(raw)
                proxied = cli._proxy_argv_for_socket(raw, args)
                self.assertEqual(proxied[:7], ["--workspace", "ingest", "ingest", "--title", "paper.pdf", "--study", "paper.pdf"])
                self.assertEqual(proxied[7], str(p.resolve()))

                raw_dd = ["ingest", "--title=paper.pdf", "--", "paper.pdf"]
                args_dd = cli.build_parser().parse_args(raw_dd)
                proxied_dd = cli._proxy_argv_for_socket(raw_dd, args_dd)
                self.assertEqual(proxied_dd[:3], ["ingest", "--title=paper.pdf", "--"])
                self.assertEqual(proxied_dd[3], str(p.resolve()))
            finally:
                os.chdir(cwd_orig)

        # 2) litkit delete <dossier> <attachment> skips already-covered attachment cleanly
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp)
            try:
                ms_file = Path(tmp) / "ms.txt"
                att_file = Path(tmp) / "att.txt"
                ms_file.write_text("Manuscript main body text for testing deletion.\n", encoding="utf-8")
                att_file.write_text("Attached interview transcript for manuscript dossier.\n", encoding="utf-8")
                ms = ingest.ingest_transcript(ws, str(ms_file), title="Thesis Draft", actor="human")
                ws.db.conn.execute("UPDATE sources SET kind = 'manuscript' WHERE id = ?", (ms["id"],))
                ws.db.conn.commit()
                att = ingest.ingest_transcript(ws, str(att_file), title="Interview 1", actor="human")
                ws.db.conn.execute(
                    "UPDATE sources SET kind = 'manuscript', parent_source_id = ? WHERE id = ?",
                    (ms["id"], att["id"]),
                )
                ws.db.conn.commit()

                out_buf = io.StringIO()
                cli._run_against_ws(ws, ["delete", ms["id"], att["id"]], out=out_buf)
                res = json.loads(out_buf.getvalue())
                self.assertEqual(res["deleted_source_id"], ms["id"])
                rem = ws.db.conn.execute("SELECT id FROM sources WHERE id IN (?, ?)", (ms["id"], att["id"])).fetchall()
                self.assertEqual(rem, [])
            finally:
                ws.close()

    def test_opencode_litkit_debug_config_skips_litkit_dir_and_valid_model_str_rejects_whitespace(self) -> None:
        import json

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            home = base / "home"
            oc_dir = home / ".config" / "opencode"
            oc_dir.mkdir(parents=True)
            ws = base / "ws"
            ws.mkdir()
            fakebin = base / "bin"
            fakebin.mkdir()
            litkit_cfg_existing = ROOT / "opencode" / "opencode.json"
            litkit_cfg_ghost = ROOT / "opencode" / "ghost-entry.json"
            debug_docs = [
                {
                    "type": "document",
                    "path": str(litkit_cfg_existing),
                    "info": {
                        "providers": {"litkit_leaked": {"name": "MustSkip"}},
                        "model": "litkit_leaked/should-not-merge",
                    },
                },
                {
                    "type": "document",
                    "path": str(litkit_cfg_ghost),
                    "info": {
                        "providers": {"litkit_ghost": {"name": "MustSkipGhost"}},
                        "small_model": "litkit_ghost/bad",
                    },
                },
                {
                    "type": "document",
                    "path": "/nonexistent/user.json",
                    "info": {
                        "providers": {"goodprov": {"name": "GoodProv"}},
                        "model": "openai/gpt 5",
                        "small_model": "openai/gpt\tmini",
                        "agents": {"title": {"model": "anthropic/claude\u00a0sonnet"}},
                    },
                },
            ]
            debug_json = base / "debug.json"
            debug_json.write_text(json.dumps(debug_docs), encoding="utf-8")
            fake_oc = fakebin / "opencode"
            fake_oc.write_text(
                '#!/bin/sh\n'
                'if [ "${1:-}" = "--version" ]; then echo "opencode 2.5.1"; exit 0; fi\n'
                'if [ "${1:-}" = "--standalone" ] && [ "${2:-}" = "debug" ] && [ "${3:-}" = "config" ]; then\n'
                f'  cat "{debug_json}"\n'
                '  exit 0\n'
                'fi\n'
                'printf "CFG:%s\\n" "${OPENCODE_CONFIG_CONTENT:-}"\n',
                encoding="utf-8",
            )
            fake_oc.chmod(0o755)
            env_file = base / "empty.env"
            env_file.write_text("", encoding="utf-8")
            (oc_dir / "opencode.json").write_text(
                json.dumps({"model": "  goodprov/valid-model  ", "small_model": "goodprov/bad\nmodel"}),
                encoding="utf-8",
            )
            run_env = {
                "PATH": f"{fakebin}:{os.environ.get('PATH', '')}",
                "HOME": str(home),
                "XDG_CONFIG_HOME": str(home / ".config"),
                "XDG_CONFIG_DIRS": str(base / "etc-xdg"),
                "LITKIT_ENV": str(env_file),
                "LITKIT_WORKSPACE": str(ws),
                "OPENCODE_SERVER_PASSWORD": "a" * 16,
            }
            r = subprocess.run(
                ["/bin/sh", str(ROOT / "bin" / "opencode-litkit"), "models"],
                capture_output=True,
                text=True,
                env=run_env,
            )
            self.assertEqual(r.returncode, 0, r.stderr)
            cfg = json.loads(r.stdout.splitlines()[0].split(":", 1)[1])
            # Entries inside litkit_cfg_real skipped BEFORE raw read OR doc["info"] fallback
            self.assertNotIn("litkit_leaked", cfg.get("providers") or {})
            self.assertNotIn("litkit_ghost", cfg.get("providers") or {})
            self.assertIn("goodprov", cfg.get("providers") or {})
            # valid_model_str rejects internal whitespace (space/tab/newline/nbsp), accepts trimmed valid model
            self.assertEqual(cfg.get("model"), "goodprov/valid-model")
            self.assertNotIn("small_model", cfg)
            self.assertNotIn("agents", cfg)


if __name__ == "__main__":
    unittest.main()

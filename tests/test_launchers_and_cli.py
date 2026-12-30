"""Wave 2A audit regression tests: launchers (S3-2..S3-16), CLI file ops (S3-4), CLI UDS timeout (S1-13), index 503 (S1-15)."""
from __future__ import annotations

import http.server
import io
import json
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from tests._pdf_helpers import make_pdf
from tests.asgi_client import TestClient

from litkit import cli
from litkit.api import CLISocketServer, call_cli_socket, create_human_app
from litkit.services import Workspace, reviews

ROOT = Path(__file__).resolve().parent.parent

FAKE_DOCKER_W2 = """#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a"; done >> "$DOCKER_LOG"; echo --- >> "$DOCKER_LOG"
case "$1" in
  context) echo "${DOCKER_CONTEXT_HOST:-unix:///var/run/docker.sock}" ;;
  info) exit "${DOCKER_INFO:-0}" ;;
  image) exit 1 ;;
  build) exit "${DOCKER_BUILD_RC:-0}" ;;
  stop)
    if [ "${DOCKER_STOP_RC:-0}" != 0 ]; then
      printf '%s\\n' "${DOCKER_STOP_ERR:-permission denied}" >&2
      exit "$DOCKER_STOP_RC"
    fi ;;
  network)
    if [ "$2" = inspect ]; then
      case "$5" in
        litkit-internal) echo "bridge true false 0 isolated" ;;
        litkit-gate-net) echo "bridge false false 0 " ;;
        *) exit 1 ;;
      esac
    fi ;;
  volume)
    case "$2" in
      inspect) echo "local 0 1"; exit 1 ;;
      ls) ;;
      create) echo "$3" ;;
    esac ;;
  run) case " $* " in *" --rm "*) echo "" ;; *) echo 0123abcd ;; esac ;;
  inspect) case "$3" in *IPAddress*) echo 172.19.0.2 ;; *) echo "${DOCKER_RUNNING:-false}" ;; esac ;;
  logs) printf 'litdesk serving /vault\\n  http://127.0.0.1:8765/?token=tok_W2\\n' ;;
esac
"""


def _write_stateful_sbx_stub(path: Path, state_dir: Path) -> None:
    """Create a stateful mock `sbx` CLI tracking create, port publish, policy, and exec."""
    path.write_text(
        f"""#!/bin/sh
STATE="{state_dir}"
mkdir -p "$STATE"
printf '%s\\n' "$*" >> "$STATE/sbx.log"
case "$1" in
  create)
    # sbx create --name SB KIT WORKDIR MOUNT...
    sb="$3"
    shift 4
    printf '%s\\n' "$@" > "$STATE/$sb.mounts"
    : > "$STATE/$sb.exists"
    exit 0 ;;
  rm)
    rm -f "$STATE/$2.exists" "$STATE/$2.mounts" "$STATE/$2.ports"
    exit 0 ;;
  port)
    sub="$2"; sb="$3"
    case "$sub" in
      ls)
        if [ -n "${{MOCK_PORT_LS+x}}" ]; then
          printf '%s\\n' "$MOCK_PORT_LS"
        elif [ -f "$STATE/$sb.ports" ]; then
          cat "$STATE/$sb.ports"
        fi
        exit 0 ;;
      publish)
        spec="$4"
        if [ "${{MOCK_PUBLISH_FAIL:-0}}" = 1 ]; then
          echo "port already in use" >&2
          exit 1
        fi
        hp="${{spec%:4096}}"
        printf '%s -> 4096\\n' "$hp" >> "$STATE/$sb.ports"
        exit 0 ;;
    esac ;;
  policy)
    sub="$2"
    case "$sub" in
      ls)
        sb="$3"
        if [ -n "${{MOCK_POLICY_TABLE:-}}" ]; then
          printf '%s\\n' "$MOCK_POLICY_TABLE"
        else
          cat <<EOF
SOURCE  CREATED VIA  APPLIES TO       POLICY  POLICY_ID  RULE  RULE_ID  TYPE     METHOD  PATH       DECISION  PROTOCOLS  STATUS  RESOURCES
local   added        sandbox:$sb   p1      pid1       r1    rid1     network  POST    /v1/**     allow     tcp        active  localhost:${{MOCK_OLLAMA_PORT:-11434}}
local   added        sandbox:$sb   p1      pid1       r1t   rid1t    network  GET     /api/tags  allow     tcp        active  localhost:${{MOCK_OLLAMA_PORT:-11434}}
local   added        sandbox:$sb   p1      pid1       r2    rid2     network  -       -          allow     tcp        active  localhost:${{MOCK_MCP_PORT:-8766}}
EOF
          if [ -f "$STATE/$sb.allow" ]; then
            idx=10
            while IFS= read -r h; do
              [ -n "$h" ] || continue
              printf 'local   added        %-16s p2      pid2       r%-4s rid%-5s network  -       -          allow     tcp        active  %s\\n' "sandbox:$sb" "$idx" "$idx" "$h"
              idx=$((idx + 1))
            done < "$STATE/$sb.allow"
          fi
        fi
        exit 0 ;;
      allow)
        # sbx policy allow network --sandbox SB [--method M --path P] RES
        sb=""
        last=""
        while [ $# -gt 0 ]; do
          if [ "$1" = "--sandbox" ]; then sb="$2"; shift 2; continue; fi
          last="$1"; shift
        done
        case "$last" in
          localhost:*) ;;
          *) printf '%s\\n' "$last" >> "$STATE/$sb.allow" ;;
        esac
        exit 0 ;;
      check)
        if [ "$3" = "network" ]; then
          # check if probe host is in allow list
          sb="$5"; host="$6"
          if [ -f "$STATE/$sb.allow" ] && grep -Fxq "$host" "$STATE/$sb.allow"; then
            echo '{{"allowed":true}}'
          else
            echo '{{"allowed":false}}'
          fi
        else
          echo '{{"allowed":false}}'
        fi
        exit 0 ;;
      deny|rm) exit 0 ;;
    esac ;;
  exec)
    shift
    if [ "$1" = "-i" ] || [ "$1" = "-it" ]; then shift; fi
    sb="$1"; shift
    if [ -n "${{MOCK_SBX_EXEC_ERR:-}}" ]; then
      printf '%s\\n' "$MOCK_SBX_EXEC_ERR" >&2
      exit 1
    fi
    if [ ! -f "$STATE/$sb.exists" ]; then
      echo "sandbox '$sb' not found" >&2
      exit 1
    fi
    case "$1" in
      true) exit 0 ;;
      pwd) echo "/workspace"; exit 0 ;;
      test) exit 0 ;;
      sh)
        case "${{3:-}}" in
          *bridge.XXXXXX*)
            f="$STATE/bridge-delivered.env"
            cat > "$f"
            chmod 600 "$f"
            printf '%s\\n' "$f"
            exit 0 ;;
          *) echo "ro"; exit 0 ;;
        esac ;;
      bash)
        if [ "${{2:-}}" = "-lc" ]; then
          case "${{3:-}}" in
            *is_opencode_v2*) exit "${{MOCK_REMOTE_RC:-0}}" ;;
            *--prepare-config*)
              printf '%s\\n' "$3" > "$STATE/prepare-config.argv"
              printf '%s\\n' "$STATE/litkit/serve-config-00000001"
              exit 0 ;;
            *) printf 'REMOTE_EXEC:%s\\n' "$3"; exit 0 ;;
          esac
        fi
        exit 0 ;;
    esac ;;
esac
exit 0
""",
        encoding="utf-8",
    )
    path.chmod(0o755)


class TestWave2LaunchersAndCLI(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.fakebin = self.tmp / "fakebin"
        self.fakebin.mkdir()
        (self.fakebin / "docker").write_text(FAKE_DOCKER_W2, encoding="utf-8")
        (self.fakebin / "docker").chmod(0o755)
        for opener in ("open", "xdg-open"):
            (self.fakebin / opener).write_text('#!/bin/sh\necho "$@" >> "$OPENED"\n', encoding="utf-8")
            (self.fakebin / opener).chmod(0o755)
        self.sbx_state = self.tmp / "sbx-state"
        _write_stateful_sbx_stub(self.fakebin / "sbx", self.sbx_state)
        self.empty_env = self.tmp / "empty.env"
        self.empty_env.write_text("", encoding="utf-8")
        self.base_env = {
            "PATH": f"{self.fakebin}:{os.environ.get('PATH', '')}",
            "HOME": str(self.home),
            "XDG_STATE_HOME": str(self.home / ".local" / "state"),
            "LITKIT_ENV": str(self.empty_env),
            "DOCKER_LOG": str(self.tmp / "docker.log"),
            "OPENED": str(self.tmp / "opened.log"),
        }

    def run_docker(self, *args: str, **extra: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["/bin/sh", str(ROOT / "bin" / "litkit-docker"), *args],
            env={**self.base_env, **extra},
            capture_output=True,
            text=True,
            timeout=60,
        )

    def run_sbx(self, *args: str, **extra: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["/bin/sh", str(ROOT / "bin" / "litkit-sbx"), *args],
            env={**self.base_env, **extra},
            capture_output=True,
            text=True,
            timeout=60,
        )

    def docker_calls(self) -> list[list[str]]:
        p = self.tmp / "docker.log"
        if not p.exists():
            return []
        return [c.strip("\n").split("\n") for c in p.read_text().split("---\n") if c.strip()]

    # --- S3-2: Workspace mismatch detection in bin/litkit-sbx ---
    def test_sbx_detects_workspace_change_across_setup_serve_tui_check(self) -> None:
        ws_a = self.tmp / "ws-a"
        ws_b = self.tmp / "ws-b"
        ws_a.mkdir()
        ws_b.mkdir()
        r_init = self.run_sbx("setup", LITKIT_WORKSPACE=str(ws_a))
        self.assertEqual(r_init.returncode, 0, r_init.stderr)
        self.assertIn(str(ws_a.resolve()), r_init.stdout)

        mounts = (self.sbx_state / "litkit.mounts").read_text(encoding="utf-8").splitlines()
        self.assertIn(f"{ws_a.resolve()}/sources/papers:/workspace/sources/papers:ro", mounts)
        self.assertNotIn(f"{ws_a.resolve()}/sources:/workspace/sources:ro", mounts)

        marker = self.home / ".local" / "state" / "litkit" / "sbx-work-litkit.workspace"
        self.assertTrue(marker.is_file())
        self.assertEqual(marker.read_text(encoding="utf-8").strip(), str(ws_a.resolve()))

        # Changing LITKIT_WORKSPACE to ws-b must fail setup, serve, tui, and check clearly
        for sub in ("setup", "serve", "tui", "check"):
            r_mis = self.run_sbx(sub, LITKIT_WORKSPACE=str(ws_b))
            self.assertNotEqual(r_mis.returncode, 0, f"{sub} should fail on workspace mismatch")
            self.assertIn(str(ws_a.resolve()), r_mis.stderr)
            self.assertIn(str(ws_b.resolve()), r_mis.stderr)
            self.assertIn("sbx rm litkit", r_mis.stderr)

        # Matching workspace still succeeds
        r_same = self.run_sbx("setup", LITKIT_WORKSPACE=str(ws_a))
        self.assertEqual(r_same.returncode, 0, r_same.stderr)

        # Older sandbox without marker file emits a note instead of crashing
        marker.unlink()
        r_old = self.run_sbx("setup", LITKIT_WORKSPACE=str(ws_a))
        self.assertEqual(r_old.returncode, 0, r_old.stderr)
        self.assertIn("no recorded workspace path", r_old.stderr)

    # --- S3-3: Consistent LITKIT_WORKSPACE vs LITKIT_VAULT handling ---
    def test_both_launchers_prefer_workspace_and_reject_conflict(self) -> None:
        ws_a = self.tmp / "ws-a"
        ws_b = self.tmp / "ws-b"
        ws_a.mkdir()
        ws_b.mkdir()

        # Conflict rejected by both launchers
        r_doc = self.run_docker("up", LITKIT_WORKSPACE=str(ws_a), LITKIT_VAULT=str(ws_b))
        self.assertEqual(r_doc.returncode, 1)
        self.assertIn("different folders", r_doc.stderr)

        r_sbx = self.run_sbx("setup", LITKIT_WORKSPACE=str(ws_a), LITKIT_VAULT=str(ws_b))
        self.assertEqual(r_sbx.returncode, 1)
        self.assertIn("different folders", r_sbx.stderr)

        # Both set to the same folder succeeds in both
        r_doc_ok = self.run_docker("up", LITKIT_WORKSPACE=str(ws_a), LITKIT_VAULT=str(ws_a))
        self.assertEqual(r_doc_ok.returncode, 0, r_doc_ok.stderr)
        r_sbx_ok = self.run_sbx("setup", LITKIT_WORKSPACE=str(ws_a), LITKIT_VAULT=str(ws_a))
        self.assertEqual(r_sbx_ok.returncode, 0, r_sbx_ok.stderr)

    # --- S3-4: CLI export/ingest/openapi path handling ---
    def test_cli_export_and_ingest_from_exports_and_readonly_cwd(self) -> None:
        ws_dir = self.tmp / "cli-ws"
        (ws_dir / "exports").mkdir(parents=True)
        (ws_dir / "inbox").mkdir(parents=True)
        tx = ws_dir / "inbox" / "interview.txt"
        tx.write_text("Participant stated that spacing improved recall over 14 days.\n", encoding="utf-8")

        ws = Workspace(ws_dir)
        self.addCleanup(ws.close)
        orig_cwd = os.getcwd()
        self.addCleanup(os.chdir, orig_cwd)

        # 1) Running inside $LITKIT_WORKSPACE/exports: `ingest inbox/interview.txt` resolves against workspace root
        os.chdir(ws_dir / "exports")
        out_ing = io.StringIO()
        cli._run_against_ws(ws, ["ingest", "inbox/interview.txt", "--kind", "transcript", "--title", "Study 1"], out=out_ing)
        ing_data = json.loads(out_ing.getvalue())
        self.assertEqual(ing_data["title"], "Study 1")

        # 2) `-o backup.zip` writes to exports/backup.zip; `-o exports/backup2.zip` avoids exports/exports/
        out_exp1 = io.StringIO()
        cli._run_against_ws(ws, ["export", "workspace", "-o", "backup.zip"], out=out_exp1)
        self.assertTrue((ws_dir / "exports" / "backup.zip").is_file())
        self.assertIn(str((ws_dir / "exports" / "backup.zip").resolve()), out_exp1.getvalue())

        out_exp2 = io.StringIO()
        cli._run_against_ws(ws, ["export", "workspace", "-o", "exports/backup2.zip"], out=out_exp2)
        self.assertTrue((ws_dir / "exports" / "backup2.zip").is_file())
        self.assertFalse((ws_dir / "exports" / "exports").exists())

        # 3) Nested subdir created automatically
        out_exp3 = io.StringIO()
        cli._run_against_ws(ws, ["export", "workspace", "-o", "nested/backup3.zip"], out=out_exp3)
        self.assertTrue((ws_dir / "exports" / "nested" / "backup3.zip").is_file())

        # 4) Fallback when cwd is read-only (e.g. /app in container) redirects relative -o to $LITKIT_WORKSPACE/exports
        with mock.patch.dict(os.environ, {"LITKIT_WORKSPACE": str(ws_dir)}), mock.patch("os.access", return_value=False):
            resolved = cli._resolve_cli_output_path("ro-backup.zip", ws.root)
            self.assertEqual(resolved, (ws_dir / "exports" / "ro-backup.zip").resolve())
            resolved_prefixed = cli._resolve_cli_output_path("exports/ro-backup2.zip", ws.root)
            self.assertEqual(resolved_prefixed, (ws_dir / "exports" / "ro-backup2.zip").resolve())

        # 5) bin/litkit-docker litkit creates exports/ if absent and cds into it
        r_cmd = self.run_docker("litkit", "export", "workspace", "-o", "backup.zip", DOCKER_RUNNING="true")
        self.assertEqual(r_cmd.returncode, 0, r_cmd.stderr)
        sh_script = self.docker_calls()[-1][5]
        fresh_ws = self.tmp / "fresh-no-exports"
        fresh_ws.mkdir()
        pwd_out = subprocess.run(
            ["sh", "-c", sh_script, "sh", "", "pwd"],
            env={**os.environ, "LITKIT_WORKSPACE": str(fresh_ws)},
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(pwd_out.stdout.strip(), str((fresh_ws / "exports").resolve()))

    # --- S3-6: Host-side bridge secrets go to litkit-gate only (never litkit-docker) ---
    def test_docker_loads_host_bridge_secrets_to_gate_only(self) -> None:
        ws = self.tmp / "ws-s36"
        ws.mkdir()
        self.assertEqual(self.run_sbx("setup", LITKIT_WORKSPACE=str(ws)).returncode, 0)
        bridge = self.home / ".local" / "state" / "litkit" / "bridge-litkit.env"
        self.assertTrue(bridge.is_file())
        bridge_text = bridge.read_text(encoding="utf-8")
        pw = next(ln.split("=", 1)[1] for ln in bridge_text.splitlines() if ln.startswith("OPENCODE_SERVER_PASSWORD="))
        tok = next(ln.split("=", 1)[1] for ln in bridge_text.splitlines() if ln.startswith("LITKIT_AGENT_TOKEN="))

        r = self.run_docker("up", LITKIT_WORKSPACE=str(ws))
        self.assertEqual(r.returncode, 0, r.stderr)
        app_run = [c for c in self.docker_calls() if c[0] == "run" and ("--name", "litkit-docker") in zip(c, c[1:])][-1]
        gate_run = [c for c in self.docker_calls() if c[0] == "run" and ("--name", "litkit-gate") in zip(c, c[1:])][-1]
        self.assertNotIn("OPENCODE_SERVER_PASSWORD", app_run)
        self.assertNotIn("LITKIT_AGENT_TOKEN", app_run)
        self.assertIn("OPENCODE_SERVER_PASSWORD", gate_run)
        self.assertIn("LITKIT_AGENT_TOKEN", gate_run)
        # Secret values must never appear in argv/logs/output
        everything = "\n".join(app_run + gate_run) + r.stdout + r.stderr
        self.assertNotIn(pw, everything)
        self.assertNotIn(tok, everything)

    # --- S3-8: .env quotes+comments and refusal of relative/$HOME paths ---
    def test_env_quotes_with_comments_and_non_absolute_workspace_refused(self) -> None:
        my_papers = self.home / "My #1 Papers"
        my_papers.mkdir()
        env_file = self.tmp / "quoted.env"
        env_file.write_text(
            '  export LITKIT_WORKSPACE = "~/My #1 Papers" # my papers\n'
            "LITKIT_EXTRACTOR='docling'  # comment after single quotes\n",
            encoding="utf-8",
        )
        r_doc = self.run_docker("up", LITKIT_ENV=str(env_file))
        self.assertEqual(r_doc.returncode, 0, r_doc.stderr)
        self.assertIn(str(my_papers.resolve()), r_doc.stdout)

        r_sbx = self.run_sbx("setup", LITKIT_ENV=str(env_file))
        self.assertEqual(r_sbx.returncode, 0, r_sbx.stderr)
        self.assertIn(str(my_papers.resolve()), r_sbx.stdout)

        # Relative path and literal $HOME path refused with clear message naming the user's variable
        for bad_path in ("workspace", "$HOME/litkit-workspace"):
            rd = self.run_docker("up", LITKIT_WORKSPACE=bad_path)
            self.assertEqual(rd.returncode, 1, bad_path)
            self.assertIn("LITKIT_WORKSPACE must be a full path or start with ~/", rd.stderr)
            self.assertIn("$HOME is not expanded", rd.stderr)

            rs = self.run_sbx("setup", LITKIT_WORKSPACE=bad_path)
            self.assertEqual(rs.returncode, 1, bad_path)
            self.assertIn("LITKIT_WORKSPACE must be a full path or start with ~/", rs.stderr)

            rd_v = self.run_docker("up", LITKIT_VAULT=bad_path)
            self.assertEqual(rd_v.returncode, 1, bad_path)
            self.assertIn("LITKIT_VAULT must be a full path or start with ~/", rd_v.stderr)

    # --- S3-11 & S3-15: Surface real sbx/docker errors, dual-stack ports, /Volumes ---
    def test_real_error_messages_and_dual_stack_ports(self) -> None:
        ws = self.tmp / "ws-s311"
        ws.mkdir()
        # S3-11: real sbx error is surfaced on serve/check/shell/setup
        for sub in ("serve", "check", "shell"):
            r = self.run_sbx(sub, MOCK_SBX_EXEC_ERR="not logged in: run 'sbx login'")
            self.assertEqual(r.returncode, 1, sub)
            self.assertIn("not logged in: run 'sbx login'", r.stderr)
            self.assertNotIn("does not exist", r.stderr)

        r_su = self.run_sbx("setup", LITKIT_WORKSPACE=str(ws), MOCK_SBX_EXEC_ERR="not logged in: run 'sbx login'")
        self.assertEqual(r_su.returncode, 1)
        self.assertIn("not logged in: run 'sbx login'", r_su.stderr)

        # S3-15(a): docker stop permission denied fails instead of printing "stopped"
        r_stop_fail = self.run_docker("stop", DOCKER_STOP_RC="1", DOCKER_STOP_ERR="permission denied", DOCKER_RUNNING="true")
        self.assertEqual(r_stop_fail.returncode, 1)
        self.assertIn("failed to stop containers", r_stop_fail.stderr)
        self.assertNotIn("stopped", r_stop_fail.stdout)

        # S3-15(b): empty sbx port ls gives clear message; dual-stack 127.0.0.1 + [::1] same port accepted
        r_noport = self.run_docker("up", LITKIT_WORKSPACE=str(ws), LITDESK_SANDBOX="litkit", MOCK_PORT_LS="")
        self.assertEqual(r_noport.returncode, 1)
        self.assertIn("does not publish port 4096", r_noport.stderr)

        r_dual = self.run_docker(
            "up",
            LITKIT_WORKSPACE=str(ws),
            LITDESK_SANDBOX="litkit",
            MOCK_PORT_LS="127.0.0.1:4098 -> 4096\n[::1]:4098 -> 4096",
        )
        self.assertEqual(r_dual.returncode, 0, r_dual.stderr)
        gate_run = [c for c in self.docker_calls() if c[0] == "run" and ("--name", "litkit-gate") in zip(c, c[1:])][-1]
        self.assertIn("opencode:4098:host.docker.internal:4098", gate_run)

        # S3-15(c): /Volumes rejected as external volume, not "system directory"
        r_vol = self.run_docker("up", LITKIT_WORKSPACE="/Volumes/ResearchSSD/lit")
        self.assertEqual(r_vol.returncode, 1)
        self.assertIn("external volume (/Volumes)", r_vol.stderr)
        self.assertNotIn("system directory", r_vol.stderr)

    # --- S3-12: Cloud sync warnings & ~/Library refusal ---
    def test_cloud_sync_warning_on_dropbox_and_icloud_darwin(self) -> None:
        darwin_bin = self.tmp / "darwinbin"
        darwin_bin.mkdir()
        for f in self.fakebin.iterdir():
            (darwin_bin / f.name).symlink_to(f)
        (darwin_bin / "uname").write_text("#!/bin/sh\necho Darwin\n", encoding="utf-8")
        (darwin_bin / "uname").chmod(0o755)
        darwin_path = f"{darwin_bin}:{os.environ.get('PATH', '')}"

        icloud_ws = self.home / "Library" / "Mobile Documents" / "com~apple~CloudDocs" / "lit"
        dropbox_ws = self.home / "Dropbox" / "lit"
        other_lib = self.home / "Library" / "Application Support" / "lit"

        for cloud_ws in (icloud_ws, dropbox_ws):
            rd = self.run_docker("up", PATH=darwin_path, LITKIT_WORKSPACE=str(cloud_ws))
            self.assertEqual(rd.returncode, 0, rd.stderr)
            self.assertIn("sync can damage the database", rd.stderr)

        rs = self.run_sbx("setup", PATH=darwin_path, LITKIT_WORKSPACE=str(dropbox_ws))
        self.assertEqual(rs.returncode, 0, rs.stderr)
        self.assertIn("sync can damage the database", rs.stderr)

        # Other ~/Library paths refused without recommending iCloud/CloudStorage
        r_lib = self.run_docker("up", PATH=darwin_path, LITKIT_WORKSPACE=str(other_lib))
        self.assertEqual(r_lib.returncode, 1)
        self.assertIn("cannot be inside ~/Library", r_lib.stderr)
        self.assertNotIn("iCloud Drive is allowed", r_lib.stderr)

    # --- S3-13 & S3-16: Configurable OpenCode port & LITKIT_OLLAMA_URL in sbx ---
    def test_custom_opencode_and_ollama_ports(self) -> None:
        ws = self.tmp / "ws-ports"
        ws.mkdir()
        # Publish failure gives actionable workaround
        r_fail = self.run_sbx("setup", LITKIT_WORKSPACE=str(ws), MOCK_PUBLISH_FAIL="1")
        self.assertEqual(r_fail.returncode, 1)
        self.assertIn("LITKIT_OPENCODE_PORT=4097", r_fail.stderr)

        # Custom OpenCode port 4097 + custom Ollama port 11435
        r_custom = self.run_sbx(
            "setup",
            LITKIT_WORKSPACE=str(ws),
            LITKIT_OPENCODE_PORT="4097",
            LITKIT_OLLAMA_URL="http://127.0.0.1:11435",
            MOCK_OLLAMA_PORT="11435",
        )
        self.assertEqual(r_custom.returncode, 0, r_custom.stderr)
        self.assertIn("port: 127.0.0.1:4097", r_custom.stdout)
        self.assertIn("LITDESK_AGENT_URL=http://127.0.0.1:4097", r_custom.stdout)

        r_serve = self.run_sbx(
            "serve",
            LITKIT_WORKSPACE=str(ws),
            LITKIT_OPENCODE_PORT="4097",
            LITKIT_OLLAMA_URL="http://127.0.0.1:11435",
            MOCK_OLLAMA_PORT="11435",
        )
        self.assertEqual(r_serve.returncode, 0, r_serve.stderr)
        prepare = (self.sbx_state / "prepare-config.argv").read_text(encoding="utf-8")
        self.assertIn("LITKIT_OLLAMA_URL='http://host.docker.internal:11435'", prepare)

        # bin/litkit-docker respects LITKIT_OPENCODE_PORT too
        r_doc = self.run_docker("up", LITKIT_WORKSPACE=str(ws), LITKIT_OPENCODE_PORT="4097", LITKIT_OLLAMA_URL="http://127.0.0.1:11435")
        self.assertEqual(r_doc.returncode, 0, r_doc.stderr)
        gate_run = [c for c in self.docker_calls() if c[0] == "run" and ("--name", "litkit-gate") in zip(c, c[1:])][-1]
        self.assertIn("opencode:4097:host.docker.internal:4097", gate_run)
        self.assertIn("ollama:11435:host.docker.internal:11435", gate_run)

    # --- S1-13: CLI socket does not time out during long-running commands ---
    def test_cli_socket_clears_timeout_after_connect(self) -> None:
        sock_path = self.tmp / "cli.sock"

        def slow_dispatch(argv: list[str], stdin: str) -> dict:
            time.sleep(0.25)
            return {"exit": 0, "stdout": f"ok:{argv}", "stderr": ""}

        srv = CLISocketServer(slow_dispatch, sock_path=sock_path)
        srv.start()
        self.addCleanup(srv.stop)

        # connect_timeout is much shorter than handler runtime (0.05s < 0.25s) -> must still succeed!
        resp = call_cli_socket(["index"], sock_path=sock_path, connect_timeout=0.05)
        self.assertIsNotNone(resp)
        assert resp is not None
        self.assertEqual(resp["exit"], 0)
        self.assertEqual(resp["stdout"], "ok:['index']")

    # --- S1-15: POST /api/search/index returns 503 with clear message when Ollama is unreachable ---
    def test_search_index_returns_503_when_ollama_unreachable(self) -> None:
        ws = Workspace(self.tmp / "idx-ws")
        self.addCleanup(ws.close)
        app = create_human_app(ws, token="tok-s1-15")
        client = TestClient(app, base_url="http://127.0.0.1:8765")
        with (
            mock.patch.dict(os.environ, {"LITKIT_OLLAMA_URL": "http://127.0.0.1:11499"}),
            mock.patch("litkit.services.search.index_embeddings", side_effect=OSError("Connection refused")),
        ):
            r = client.post(
                "/api/search/index",
                headers={
                    "X-Litdesk": "1",
                    "X-Litdesk-Token": "tok-s1-15",
                    "Origin": "http://127.0.0.1:8765",
                },
            )
        self.assertEqual(r.status_code, 503)
        data = r.json()
        self.assertIn("http://127.0.0.1:11499", data["error"])
        self.assertIn("Is Ollama running?", data["error"])

    # --- POSIX sh syntax check on both launchers ---
    def test_both_launchers_valid_posix_sh(self) -> None:
        shells = [s for s in ("sh", "dash") if shutil.which(s)]
        self.assertTrue(shells)
        for rel in ("bin/_common.sh", "bin/litkit-docker", "bin/litkit-sbx"):
            for sh in shells:
                r = subprocess.run([sh, "-n", str(ROOT / rel)], capture_output=True, text=True)
                self.assertEqual(r.returncode, 0, f"{sh} -n {rel}: {r.stderr}")
        self.assertNotRegex(
            (ROOT / "bin/_common.sh").read_text(encoding="utf-8"),
            r"(?:^|[;&|\s])\[\[\s|\bfunction\b|\$'|<<<|\bsource\b",
        )

    def test_env_sh_strips_inline_comments_after_quotes_and_handles_export_whitespace(self) -> None:
        env_file = self.tmp / "inline_comments.env"
        env_file.write_text(
            'FOO="secret-token #not-a-comment" # trailing comment\n'
            "SINGLE='single-val #keep'   # trailing single comment\n"
            "export   BAR=hello\n"
            "export\tBAZ=\"tab-val\"\t# tab comment\n",
            encoding="utf-8",
        )
        script = (
            f'BIN="{ROOT / "bin"}"\n'
            f'LITKIT_ENV="{env_file}"\n'
            '. "$BIN/_env.sh"\n'
            'printf "%s\\n%s\\n%s\\n%s\\n" "$FOO" "$SINGLE" "$BAR" "$BAZ"\n'
        )
        res = subprocess.run(
            ["/bin/sh", "-c", script],
            env={"PATH": os.environ.get("PATH", ""), "HOME": str(self.home)},
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(
            res.stdout.splitlines(),
            ["secret-token #not-a-comment", "single-val #keep", "hello", "tab-val"],
        )

    def test_cli_export_review_markdown_writes_regular_file_not_directory(self) -> None:
        ws_dir = self.tmp / "review-export-ws"
        exports_dir = ws_dir / "exports"
        exports_dir.mkdir(parents=True)
        ws = Workspace(ws_dir)
        self.addCleanup(ws.close)

        rev = reviews.create_review(ws, "sleep-memory-review", title="Sleep Memory Review", actor="human")
        target = exports_dir / "report.md"
        out = io.StringIO()
        cli._run_against_ws(ws, ["export", "review", rev["slug"], "-o", str(target)], out=out)

        self.assertTrue(target.is_file(), f"expected regular file at {target}")
        self.assertFalse(target.is_dir(), f"must not create directory at {target}")
        self.assertIn("Sleep Memory Review", target.read_text(encoding="utf-8"))
        self.assertIn("exported 1 file(s)", out.getvalue())

    def test_serve_dual_shared_signal_and_hub_close(self) -> None:
        import asyncio
        import signal
        import sys
        from typing import Any

        ws = Workspace(self.tmp / "serve-ws")
        created_srvs: list[Any] = []
        order: list[str] = []

        class _FakeBaseServer:
            def __init__(self, config: Any) -> None:
                self.config = config
                self.should_exit = False
                self.force_exit = False
                self._started = asyncio.Event()
                created_srvs.append(self)

            async def serve(self) -> None:
                self._started.set()
                while not self.should_exit and not self.force_exit:
                    await asyncio.sleep(0.005)

        fake_uvicorn = mock.MagicMock()
        fake_uvicorn.Server = _FakeBaseServer
        fake_uvicorn.Config = lambda app, **kw: {"app": app, **kw}

        fake_sock = mock.MagicMock()
        fake_sock.stop.side_effect = lambda: order.append("sock.stop")
        orig_ws_close = ws.close
        ws_close_mock = mock.MagicMock(side_effect=lambda: (order.append("ws.close"), orig_ws_close()))

        installed_handlers: dict[int, Any] = {}

        async def _run_case() -> None:
            loop = asyncio.get_running_loop()
            orig_add = loop.add_signal_handler
            orig_rem = loop.remove_signal_handler

            def _fake_add(sig: int, cb: Any, *args: Any) -> None:
                installed_handlers[sig] = cb

            def _fake_rem(sig: int) -> bool:
                return installed_handlers.pop(sig, None) is not None

            human_app_holder: list[Any] = []
            orig_create_human = cli.create_human_app

            def _wrap_create_human(*a: Any, **kw: Any) -> Any:
                app = orig_create_human(*a, **kw)
                orig_hub_close = app.state.runner.hub.close
                app.state.runner.hub.close = lambda: (order.append("hub.close"), orig_hub_close())
                human_app_holder.append(app)
                return app

            with (
                mock.patch.dict(sys.modules, {"uvicorn": fake_uvicorn}),
                mock.patch.object(cli, "CLISocketServer", return_value=fake_sock),
                mock.patch.object(cli, "create_human_app", side_effect=_wrap_create_human),
                mock.patch.object(ws, "close", side_effect=ws_close_mock),
                mock.patch.object(loop, "add_signal_handler", side_effect=_fake_add),
                mock.patch.object(loop, "remove_signal_handler", side_effect=_fake_rem),
            ):
                task = asyncio.create_task(
                    cli._serve_dual(ws, host="127.0.0.1", human_port=18765, agent_port=18766, public_port=18765, opencode_url="http://127.0.0.1:4096")
                )
                while len(created_srvs) < 2:
                    await asyncio.sleep(0.005)
                await created_srvs[0]._started.wait()
                await created_srvs[1]._started.wait()
                # capture_signals is a no-op context manager on both servers
                with created_srvs[0].capture_signals(), created_srvs[1].capture_signals():
                    pass
                self.assertIn(signal.SIGINT, installed_handlers)
                self.assertIn(signal.SIGTERM, installed_handlers)
                # First signal sets should_exit on both; second sets force_exit on both
                installed_handlers[signal.SIGTERM]()
                self.assertTrue(created_srvs[0].should_exit and created_srvs[1].should_exit)
                self.assertFalse(created_srvs[0].force_exit or created_srvs[1].force_exit)
                installed_handlers[signal.SIGTERM]()
                self.assertTrue(created_srvs[0].force_exit and created_srvs[1].force_exit)
                await task

        asyncio.run(_run_case())
        self.assertEqual(order, ["hub.close", "sock.stop", "ws.close"])

    def test_cli_socket_threading_timeout_and_delete_undo_coherence(self) -> None:
        import socket as _socket
        from litkit.db import UndoConflictError
        from litkit.services import ingest, knowledge, notes_chats

        # 1. Hung client does not block a concurrent CLI request and times out cleanly
        sock_path = self.tmp / "threaded-cli.sock"
        srv = CLISocketServer(lambda argv, stdin: {"exit": 0, "stdout": f"ok:{argv}", "stderr": ""}, sock_path=sock_path, read_timeout=0.15)
        srv.start()
        self.addCleanup(srv.stop)

        hung = _socket.socket(_socket.AF_UNIX, _socket.SOCK_STREAM)
        self.addCleanup(hung.close)
        hung.connect(str(sock_path))  # deliberately send nothing

        resp = call_cli_socket(["k", "list"], sock_path=sock_path, connect_timeout=1.0)
        self.assertEqual(resp, {"exit": 0, "stdout": "ok:['k', 'list']", "stderr": ""})
        hung.settimeout(1.0)
        self.assertEqual(hung.recv(1024), b"")  # server closed hung peer after read_timeout

        # 2. CLI delete calls runner.forget_chat for tied chats, and CLI undo enforces running-job & active-chat guards
        ws = Workspace(self.tmp / "cli-coherence-ws")
        self.addCleanup(ws.close)
        pdf = make_pdf(self.tmp / "p.pdf", "CLI coherence paper body text.")
        src = ingest.ingest_pdf(ws, pdf, title="Coherence Paper", actor="human")
        ch = notes_chats.create_chat(ws, kind="reader", title="Reader", source_id=src["id"], session_id="ses-rd-1")

        # Seed a session revision + running job to verify CLI undo blocks without runner and with active chat runner
        q = knowledge.add_quote(ws, src["id"], text="CLI coherence paper body text.", actor="agent", session_id="ses-job-1")
        ws.db.conn.execute(
            "INSERT INTO jobs (id, cmd, args_text, status, session_id, started_at, output_md, tools_json) "
            "VALUES ('job-run-1', 'read', '', 'running', 'ses-job-1', '2026-01-01T00:00:00Z', '', '[]')"
        )
        ws.db.conn.commit()
        with self.assertRaises(UndoConflictError):
            cli._run_against_ws(ws, ["undo", "ses-job-1"], out=io.StringIO(), err=io.StringIO())

        ws.db.conn.execute("UPDATE jobs SET status = 'done' WHERE id = 'job-run-1'")
        ws.db.conn.commit()
        fake_runner = mock.MagicMock()
        fake_runner.has_active_chat_session.return_value = True
        with self.assertRaises(UndoConflictError):
            cli._run_against_ws(ws, ["undo", "ses-job-1"], out=io.StringIO(), err=io.StringIO(), runner=fake_runner)

        fake_runner.has_active_chat_session.return_value = False
        cli._run_against_ws(ws, ["undo", "ses-job-1"], out=io.StringIO(), err=io.StringIO(), runner=fake_runner)
        self.assertIsNone(ws.db.conn.execute("SELECT 1 FROM quotes WHERE id = ?", (q["id"],)).fetchone())

        cli._run_against_ws(ws, ["delete", src["id"]], out=io.StringIO(), err=io.StringIO(), runner=fake_runner)
        fake_runner.forget_chat.assert_called_once_with(ch["id"], session_id="ses-rd-1", stop_session=True)

    def test_cli_export_rejects_misrouted_single_file_targets(self) -> None:
        ws_dir = self.tmp / "misroute-export-ws"
        exports_dir = ws_dir / "exports"
        exports_dir.mkdir(parents=True)
        ws = Workspace(ws_dir)
        self.addCleanup(ws.close)

        tx = ws_dir / "paper.txt"
        tx.write_text("Participant reported strong recall gains.\n", encoding="utf-8")
        from litkit.services import ingest as _ingest

        tr = _ingest.ingest_transcript(ws, tx, title="Recall Interview", collections=["core"], actor="human")

        # 1. workspace / bundle reject single-file non-.zip outputs like -o out.md
        ws_md = exports_dir / "workspace.md"
        with self.assertRaises(ValueError) as cm_ws:
            cli._run_against_ws(ws, ["export", "workspace", "-o", str(ws_md)], out=io.StringIO())
        self.assertIn(".zip", str(cm_ws.exception))
        self.assertFalse(ws_md.exists())

        bun_md = exports_dir / "bundle.md"
        with self.assertRaises(ValueError) as cm_bun:
            cli._run_against_ws(ws, ["export", "bundle", "--collection", "core", "-o", str(bun_md)], out=io.StringIO())
        self.assertIn(".zip", str(cm_bun.exception))
        self.assertFalse(bun_md.exists())

        # Existing directory with a dot in its name still exports into the directory
        dotted_dir = exports_dir / "ws.v1"
        dotted_dir.mkdir()
        cli._run_against_ws(ws, ["export", "workspace", "-o", str(dotted_dir)], out=io.StringIO())
        self.assertTrue((dotted_dir / "INDEX.md").is_file())

        # 2. Single-file artifact with mismatched extension raises ValueError
        bad_csv = exports_dir / "interview.csv"
        with self.assertRaises(ValueError) as cm_ext:
            cli._run_against_ws(ws, ["export", "transcript", tr["id"], "-o", str(bad_csv)], out=io.StringIO())
        self.assertIn("unsupported export format 'csv' for transcript", str(cm_ext.exception))
        self.assertFalse(bad_csv.exists())

        # Matching extension still writes cleanly
        good_md = exports_dir / "interview.md"
        out_ok = io.StringIO()
        cli._run_against_ws(ws, ["export", "transcript", tr["id"], "-o", str(good_md)], out=out_ok)
        self.assertTrue(good_md.is_file())
        self.assertIn("Recall Interview", good_md.read_text(encoding="utf-8"))

    def test_serve_dual_sigterm_runs_cleanup_finally(self) -> None:
        import signal
        import sys

        ws_dir = self.tmp / "serve-dual-ws"
        ws_dir.mkdir()
        sock_path = self.tmp / "serve-cli.sock"
        marker = self.tmp / "closed.marker"

        def _free_port() -> int:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.bind(("127.0.0.1", 0))
                return int(s.getsockname()[1])

        h_port = _free_port()
        a_port = _free_port()
        script = (
            "import asyncio\n"
            "from pathlib import Path\n"
            "from litkit import cli\n"
            "from litkit.api import CLISocketServer\n"
            "from litkit.services import Workspace\n"
            f"sock_path = Path({str(sock_path)!r})\n"
            f"marker = Path({str(marker)!r})\n"
            "orig_cls = cli.CLISocketServer\n"
            "cli.CLISocketServer = lambda dispatch: orig_cls(dispatch, sock_path=sock_path)\n"
            f"ws = Workspace({str(ws_dir)!r})\n"
            "orig_close = ws.close\n"
            "def _close():\n"
            "    orig_close()\n"
            "    marker.write_text('closed', encoding='utf-8')\n"
            "ws.close = _close\n"
            f"asyncio.run(cli._serve_dual(ws, host='127.0.0.1', human_port={h_port}, agent_port={a_port}, public_port={h_port}, opencode_url='http://127.0.0.1:4096'))\n"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", script],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            assert proc.stdout is not None
            ready_line = proc.stdout.readline()
            self.assertIn("?token=", ready_line)
            deadline = time.time() + 10
            while time.time() < deadline:
                if sock_path.exists():
                    try:
                        with socket.create_connection(("127.0.0.1", h_port), timeout=0.2):
                            pass
                        with socket.create_connection(("127.0.0.1", a_port), timeout=0.2):
                            break
                    except OSError:
                        pass
                time.sleep(0.05)
            self.assertTrue(sock_path.exists(), "CLI UDS socket did not start")
            proc.send_signal(signal.SIGTERM)
            rc = proc.wait(timeout=15)
            stderr = proc.stderr.read() if proc.stderr else ""
            self.assertEqual(rc, 0, f"expected clean exit 0 on SIGTERM, got {rc}; stderr={stderr}")
            self.assertTrue(marker.is_file(), "ws.close() in finally block did not execute on SIGTERM")
            self.assertFalse(sock_path.exists(), "sock.stop() did not remove UDS socket on SIGTERM")
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()

    def test_cli_socket_frame_guard_error_handling_and_argv_validation(self) -> None:
        from litkit.api.cli_sock import MAX_FRAME

        sock_path = self.tmp / "guard.sock"
        srv = CLISocketServer(lambda argv, stdin: {"exit": 0, "stdout": f"ok:{argv}", "stderr": ""}, sock_path=sock_path)
        srv.start()
        self.addCleanup(srv.stop)

        # Client-side MAX_FRAME guard returns structured error dict without triggering BrokenPipeError
        big = call_cli_socket(["k", "list"], stdin="x" * (MAX_FRAME + 100), sock_path=sock_path)
        self.assertEqual(big, {"exit": 1, "stdout": "", "stderr": "frame too large"})

        # Server rejects non-string argv entries cleanly
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.connect(str(sock_path))
            s.sendall(b'{"argv":[123],"stdin":""}\n')
            s.shutdown(socket.SHUT_WR)
            resp = json.loads(s.recv(4096).decode("utf-8"))
        self.assertEqual(resp["exit"], 1)
        self.assertIn("invalid argv or stdin", resp["stderr"])

        # Client catches invalid JSON / closed connection cleanly and returns structured error dict
        bad_sock = self.tmp / "badjson.sock"
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(bad_sock))
        listener.listen(1)
        self.addCleanup(listener.close)

        def _send_garbage() -> None:
            conn, _ = listener.accept()
            with conn:
                conn.recv(4096)
                conn.sendall(b"not-valid-json\n")

        t = threading.Thread(target=_send_garbage, daemon=True)
        t.start()
        res_bad = call_cli_socket(["k", "list"], sock_path=bad_sock)
        t.join(timeout=2.0)
        self.assertIsNotNone(res_bad)
        assert res_bad is not None
        self.assertEqual(res_bad["exit"], 1)
        self.assertIn("CLI socket error:", res_bad["stderr"])

    def test_cli_export_enforces_expected_kind_and_serve_dual_closes_bus(self) -> None:
        import asyncio
        import signal
        import sys
        from typing import Any
        from litkit.services import ingest as _ingest

        ws_dir = self.tmp / "kind-guard-ws"
        ws = Workspace(ws_dir)
        self.addCleanup(ws.close)
        dos = _ingest.create_manuscript_dossier(ws, "Draft MS", doc_type="thesis", actor="human")
        ms_slug = dos["source"]["slug"]
        with self.assertRaises(LookupError):
            cli._run_against_ws(ws, ["export", "paper", ms_slug], out=io.StringIO())

        # Verify _serve_dual sets timeout_graceful_shutdown=5 and closes bus on signal
        ws2 = Workspace(self.tmp / "serve-bus-ws")
        created_srvs: list[Any] = []
        bus_closed: list[bool] = []

        class _FakeServer:
            def __init__(self, config: Any) -> None:
                self.config = config
                self.should_exit = False
                self.force_exit = False
                self._started = asyncio.Event()
                created_srvs.append(self)

            async def serve(self) -> None:
                self._started.set()
                while not self.should_exit and not self.force_exit:
                    await asyncio.sleep(0.005)

        fake_uvicorn = mock.MagicMock()
        fake_uvicorn.Server = _FakeServer
        fake_uvicorn.Config = lambda app, **kw: {"app": app, **kw}
        fake_sock = mock.MagicMock()
        installed: dict[int, Any] = {}
        orig_create_human = cli.create_human_app

        def _wrap_human(*a: Any, **kw: Any) -> Any:
            app = orig_create_human(*a, **kw)
            orig_close = app.state.bus.close
            app.state.bus.close = lambda: (bus_closed.append(True), orig_close())
            return app

        async def _run() -> None:
            loop = asyncio.get_running_loop()
            with (
                mock.patch.dict(sys.modules, {"uvicorn": fake_uvicorn}),
                mock.patch.object(cli, "CLISocketServer", return_value=fake_sock),
                mock.patch.object(cli, "create_human_app", side_effect=_wrap_human),
                mock.patch.object(loop, "add_signal_handler", side_effect=lambda sig, cb, *a: installed.__setitem__(sig, cb)),
                mock.patch.object(loop, "remove_signal_handler", side_effect=lambda sig: installed.pop(sig, None) is not None),
            ):
                task = asyncio.create_task(
                    cli._serve_dual(ws2, host="127.0.0.1", human_port=18775, agent_port=18776, public_port=18775, opencode_url="http://127.0.0.1:4096")
                )
                while len(created_srvs) < 2:
                    await asyncio.sleep(0.005)
                await created_srvs[0]._started.wait()
                await created_srvs[1]._started.wait()
                self.assertEqual(created_srvs[0].config["timeout_graceful_shutdown"], 5)
                self.assertEqual(created_srvs[1].config["timeout_graceful_shutdown"], 5)
                installed[signal.SIGTERM]()
                self.assertGreaterEqual(len(bus_closed), 1)
                await task

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()

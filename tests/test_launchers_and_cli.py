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

from fastapi.testclient import TestClient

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
      sh) echo "ro"; exit 0 ;;
      bash)
        if [ "${{2:-}}" = "-s" ]; then
          cat >/dev/null
          if [ "${{MOCK_REMOTE_RC:-0}}" != 0 ]; then
            exit "$MOCK_REMOTE_RC"
          fi
          if [ "${{4:-}}" = "OPENCODE_SERVER_PASSWORD" ]; then
            printf '%s\\n' "${{MOCK_SBX_PW:-super-secret-password-0123456789}}"
            exit 0
          fi
          if [ "${{4:-}}" = "LITKIT_AGENT_TOKEN" ]; then
            printf '%s\\n' "${{MOCK_SBX_TOK:-agent-token-0123456789abcdef0123}}"
            exit 0
          fi
          echo "SBX_VAULT=/workspace"
          exit 0
        elif [ "${{2:-}}" = "-lc" ]; then
          printf 'REMOTE_EXEC:%s\\n' "$3"
          exit 0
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
    def test_s3_2_sbx_detects_workspace_change_across_setup_serve_tui_check(self) -> None:
        ws_a = self.tmp / "ws-a"
        ws_b = self.tmp / "ws-b"
        ws_a.mkdir()
        ws_b.mkdir()
        r_init = self.run_sbx("setup", LITKIT_WORKSPACE=str(ws_a))
        self.assertEqual(r_init.returncode, 0, r_init.stderr)
        self.assertIn(str(ws_a.resolve()), r_init.stdout)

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
    def test_s3_3_both_launchers_prefer_workspace_and_reject_conflict(self) -> None:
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
    def test_s3_4_cli_export_and_ingest_from_exports_and_readonly_cwd(self) -> None:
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

    # --- S3-5: Warn when no chat model is found ---
    def test_s3_5_sbx_warns_when_only_embedding_model_exists_and_silent_with_chat_or_remote(self) -> None:
        models_payload = [{"name": "embeddinggemma-2:740m"}]

        class MockOllama(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a) -> None:
                pass

            def do_GET(self) -> None:
                body = json.dumps({"models": models_payload}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)

        srv = http.server.HTTPServer(("127.0.0.1", 0), MockOllama)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)

        ws = self.tmp / "ws-s35"
        ws.mkdir()
        env_extra = {
            "LITKIT_WORKSPACE": str(ws),
            "LITKIT_OLLAMA_URL": f"http://127.0.0.1:{port}",
            "MOCK_OLLAMA_PORT": str(port),
        }
        # Only embedding model -> setup & serve warn "no chat model found"
        r1 = self.run_sbx("setup", **env_extra)
        self.assertEqual(r1.returncode, 0, r1.stderr)
        self.assertIn("no chat model found", r1.stderr)

        r_serve1 = self.run_sbx("serve", **env_extra)
        self.assertEqual(r_serve1.returncode, 0, r_serve1.stderr)
        self.assertIn("no chat model found", r_serve1.stderr)

        # Add a local chat model -> warning disappears
        models_payload.append({"name": "qwen3:8b"})
        r_serve2 = self.run_sbx("serve", **env_extra)
        self.assertEqual(r_serve2.returncode, 0, r_serve2.stderr)
        self.assertNotIn("no chat model found", r_serve2.stderr)

        # Only embedding model, but remote provider host allowed -> warning disappears
        models_payload[:] = [{"name": "embeddinggemma-2:740m"}]
        r_remote = self.run_sbx("setup", "--allow-host", "api.example.org", **env_extra)
        self.assertEqual(r_remote.returncode, 0, r_remote.stderr)
        self.assertNotIn("no chat model found", r_remote.stderr)

    # --- S3-6: Auto-fetch sandbox secrets into litkit-gate only ---
    def test_s3_6_docker_autofetches_sbx_secrets_to_gate_only_and_warns_when_unavailable(self) -> None:
        ws = self.tmp / "ws-s36"
        ws.mkdir()
        # Create sandbox first so `bin/litkit-sbx password` and `token` succeed
        self.assertEqual(self.run_sbx("setup", LITKIT_WORKSPACE=str(ws)).returncode, 0)
        r = self.run_docker("up", LITKIT_WORKSPACE=str(ws))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("warning: OPENCODE_SERVER_PASSWORD", r.stderr)
        self.assertNotIn("warning: LITKIT_AGENT_TOKEN", r.stderr)

        app_run = [c for c in self.docker_calls() if c[0] == "run" and ("--name", "litkit-docker") in zip(c, c[1:])][-1]
        gate_run = [c for c in self.docker_calls() if c[0] == "run" and ("--name", "litkit-gate") in zip(c, c[1:])][-1]
        self.assertNotIn("OPENCODE_SERVER_PASSWORD", app_run)
        self.assertNotIn("LITKIT_AGENT_TOKEN", app_run)
        self.assertIn("OPENCODE_SERVER_PASSWORD", gate_run)
        self.assertIn("LITKIT_AGENT_TOKEN", gate_run)
        # Secret values must never appear in argv/logs/output
        everything = "\n".join(app_run + gate_run) + r.stdout + r.stderr
        self.assertNotIn("super-secret-password", everything)
        self.assertNotIn("agent-token-0123456789", everything)

        # When sbx cannot provide secrets, clear warnings are printed
        r_warn = self.run_docker("up", LITKIT_WORKSPACE=str(ws), MOCK_SBX_EXEC_ERR="not logged in")
        self.assertEqual(r_warn.returncode, 0, r_warn.stderr)
        self.assertIn("warning: OPENCODE_SERVER_PASSWORD", r_warn.stderr)
        self.assertIn("warning: LITKIT_AGENT_TOKEN", r_warn.stderr)

    # --- S3-8: .env quotes+comments and refusal of relative/$HOME paths ---
    def test_s3_8_env_quotes_with_comments_and_non_absolute_workspace_refused(self) -> None:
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

    # --- S3-9 & S3-10: Open global policy message & locked sandbox update failure ---
    def test_s3_9_and_s3_10_policy_and_locked_update_messages(self) -> None:
        ws = self.tmp / "ws-s39"
        ws.mkdir()
        open_table = (
            "SOURCE  CREATED VIA  APPLIES TO       POLICY  POLICY_ID  RULE  RULE_ID  TYPE     METHOD  PATH       DECISION  PROTOCOLS  STATUS  RESOURCES\n"
            "local   default      all              p0      pid0       r0    rid0     network  -       -          allow     tcp        active  **\n"
            "local   added        sandbox:litkit   p1      pid1       r1    rid1     network  POST    /v1/**     allow     tcp        active  localhost:11434\n"
            "local   added        sandbox:litkit   p1      pid1       r1t   rid1t    network  GET     /api/tags  allow     tcp        active  localhost:11434\n"
            "local   added        sandbox:litkit   p1      pid1       r2    rid2     network  -       -          allow     tcp        active  localhost:8766\n"
        )
        r_open = self.run_sbx("setup", LITKIT_WORKSPACE=str(ws), MOCK_POLICY_TABLE=open_table)
        self.assertEqual(r_open.returncode, 0, r_open.stderr)
        self.assertIn("will not change sbx's global policy", r_open.stderr)
        self.assertIn("your decision", r_open.stderr)

        r_serve_open = self.run_sbx("serve", LITKIT_WORKSPACE=str(ws), MOCK_POLICY_TABLE=open_table)
        self.assertEqual(r_serve_open.returncode, 1)
        self.assertIn("will not change sbx's global policy", r_serve_open.stderr)

        # S3-10: exit 42 on existing sandbox tells user how to recreate
        r_upd = self.run_sbx("setup", LITKIT_WORKSPACE=str(ws), MOCK_REMOTE_RC="42")
        self.assertEqual(r_upd.returncode, 1)
        self.assertIn("this sandbox (litkit) is locked", r_upd.stderr)
        self.assertIn("sbx rm litkit && bin/litkit-sbx setup", r_upd.stderr)

    # --- S3-11 & S3-15: Surface real sbx/docker errors, dual-stack ports, /Volumes ---
    def test_s3_11_and_s3_15_real_error_messages_and_dual_stack_ports(self) -> None:
        ws = self.tmp / "ws-s311"
        ws.mkdir()
        # S3-11: real sbx error is surfaced on serve/password/token/setup
        for sub in ("serve", "password", "token", "check", "shell"):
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
    def test_s3_12_cloud_sync_warning_on_dropbox_and_icloud_darwin(self) -> None:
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
    def test_s3_13_and_s3_16_custom_opencode_and_ollama_ports(self) -> None:
        ws = self.tmp / "ws-ports"
        ws.mkdir()
        # Publish failure gives actionable workaround
        r_fail = self.run_sbx("setup", LITKIT_WORKSPACE=str(ws), MOCK_PUBLISH_FAIL="1")
        self.assertEqual(r_fail.returncode, 1)
        self.assertIn("LITKIT_OPENCODE_PORT=4097", r_fail.stderr)
        self.assertIn("LITDESK_AGENT_URL=http://127.0.0.1:4097", r_fail.stderr)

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
        self.assertIn("LITKIT_OLLAMA_URL='http://host.docker.internal:11435'", r_serve.stdout)

        # bin/litkit-docker respects LITKIT_OPENCODE_PORT too
        r_doc = self.run_docker("up", LITKIT_WORKSPACE=str(ws), LITKIT_OPENCODE_PORT="4097", LITKIT_OLLAMA_URL="http://127.0.0.1:11435")
        self.assertEqual(r_doc.returncode, 0, r_doc.stderr)
        gate_run = [c for c in self.docker_calls() if c[0] == "run" and ("--name", "litkit-gate") in zip(c, c[1:])][-1]
        self.assertIn("opencode:4097:host.docker.internal:4097", gate_run)
        self.assertIn("ollama:11435:host.docker.internal:11435", gate_run)

    # --- S1-13: CLI socket does not time out during long-running commands ---
    def test_s1_13_cli_socket_clears_timeout_after_connect(self) -> None:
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
    def test_s1_15_search_index_returns_503_when_ollama_unreachable(self) -> None:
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
        for rel in ("bin/litkit-docker", "bin/litkit-sbx"):
            for sh in shells:
                r = subprocess.run([sh, "-n", str(ROOT / rel)], capture_output=True, text=True)
                self.assertEqual(r.returncode, 0, f"{sh} -n {rel}: {r.stderr}")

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

    def test_api1_serve_dual_shared_signal_and_hub_close(self) -> None:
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

    def test_api7_cli_socket_threading_timeout_and_delete_undo_coherence(self) -> None:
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
        pdf = self.tmp / "p.pdf"
        import pymupdf
        doc = pymupdf.open()
        doc.new_page().insert_text((72, 72), "CLI coherence paper body text.")
        doc.save(str(pdf))
        doc.close()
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


if __name__ == "__main__":
    unittest.main()

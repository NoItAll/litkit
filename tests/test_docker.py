"""The Docker setup (Dockerfile, .dockerignore, docker/, bin/litkit-docker), checked without Docker:
- build context leaves out vault, env files, git, venvs, tests, docs (allow-list .dockerignore);
- Dockerfile pins base digest, hash-pinned runtime wheels, telemetry off, non-root litkit user;
- entrypoint checks state writability, rewrites localhost URLs, starts litdesk;
- bin/litkit-docker enforces hardened mounts, port/user/resource limits, labeled state volumes,
  gate-held OpenCode password & agent-MCP token, and HTTP-filtered gate (opencode + ollama + agent-mcp);
- docker/gate.py tested with real loopback sockets for raw TCP, Ollama embed filter, and OpenCode API allowlist.
"""
import http.server, json, os, re, runpy, shutil, socket, subprocess, tempfile, threading, unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
DOCKERFILE = (ROOT / "Dockerfile").read_text()


def ignored(path, patterns):
    """Whether Docker leaves `path` (relative, "/"-separated) out of the build context."""
    out = False
    for pat in patterns:
        neg = pat.startswith("!")
        rx = re.escape(pat.lstrip("!").strip("/")).replace(r"\*\*/", "(.*/)?").replace(r"\*\*", ".*")
        rx = rx.replace(r"\*", "[^/]*").replace(r"\?", "[^/]")
        parts = path.split("/")
        if any(re.fullmatch(rx, "/".join(parts[:i])) for i in range(1, len(parts) + 1)):
            out = not neg
    return out


class Image(unittest.TestCase):
    def test_build_context_holds_only_the_code(self):
        pats = [ln.strip() for ln in (ROOT / ".dockerignore").read_text().splitlines()
                if ln.strip() and not ln.startswith("#")]
        for p in ("vault", "vault/papers/x/source.pdf", ".env", ".env.local", "docs/.env", "docs/ARCHITECTURE.md",
                  "README.md", ".git/config", ".venv/bin/python", "tests/test_docker.py",
                  "ui/node_modules/x/index.js", "ui/dist/browser/index.html", "ui/.angular/cache",
                  ".claude/settings.local.json", "litkit/__pycache__/cli.cpython-313.pyc", "secrets.txt", "Dockerfile"):
            self.assertTrue(ignored(p, pats), f"{p} would go into the image")
        for p in ("litkit/cli.py", "ui/package.json", "ui/package-lock.json", "ui/src/main.ts", "bin/litkit", "bin/_env.sh", "bin/_common.sh",
                  "requirements.txt", "requirements-docling.txt", "pyproject.toml", "docker/entrypoint.sh", "docker/gate.py"):
            self.assertFalse(ignored(p, pats), f"{p} is missing from the image")
        self.assertTrue(ignored("a/b", ["*"]) and not ignored("a/b", ["*", "!a"]) and ignored("a/x/__pycache__/y", ["**/__pycache__"]))

    def test_dockerfile(self):
        d = "\n".join(ln for ln in DOCKERFILE.splitlines() if not ln.lstrip().startswith("#"))
        self.assertRegex(d, r"ARG BASE=ubuntu:26\.04@sha256:[0-9a-f]{64}")
        self.assertRegex(d, r"ARG NODE_BASE=node:22-alpine@sha256:[0-9a-f]{64}")
        self.assertIn("FROM ${NODE_BASE} AS ui-builder", d)
        self.assertIn("npm ci --ignore-scripts", d)
        self.assertIn("./node_modules/.bin/ng build --configuration=production --source-map=false", d)
        self.assertNotIn("npx ", d)
        self.assertIn("NG_CLI_ANALYTICS=false", d)
        self.assertIn("FROM base AS builder", d)
        self.assertIn("ARG WITH_DOCLING=1", d)
        self.assertIn("chmod 755 /app /app/docker && chmod 644 /app/docker/gate.py", d)
        self.assertIn('ENTRYPOINT ["/usr/bin/python3", "-I", "-S", "/app/docker/gate.py"]', d)
        self.assertIn("tesseract-ocr", d)
        self.assertRegex(d, r"COPY requirements\.txt (\S+)\n(.*\n)*?RUN .*pip install --no-cache-dir --only-binary=:all: --require-hashes -r \1")
        # Docling's wheels too: every pip install takes a hash-locked file, none names a package or an index
        self.assertRegex(d, r"COPY requirements-docling\.txt (\S+)\n(.*\n)*?.*pip install --no-cache-dir --only-binary=:all: --require-hashes -r \1;")
        installs = re.findall(r"pip install[^;\n]*", d)
        self.assertEqual(len(installs), 2, installs)
        for cmd in installs:
            self.assertRegex(cmd, r"^pip install --no-cache-dir --only-binary=:all: --require-hashes -r /tmp/requirements(-docling)?\.txt$")
        self.assertIn('assert not any(u.find_spec(x) for x in ("rapidocr", "easyocr", "pymupdf", "fitz"))', d)
        self.assertIn("from docling_ibm_models.tableformer.data_management.tf_predictor import TFPredictor", d)
        self.assertRegex(d, r'snapshot_download\("docling-project/docling-layout-heron",\s*revision="[0-9a-f]{40}"')
        self.assertRegex(d, r'snapshot_download\("docling-project/docling-models",\s*revision="[0-9a-f]{40}"')
        self.assertIn("model_artifacts/tableformer/accurate/*.json", d)
        self.assertIn("model_artifacts/tableformer/accurate/*.safetensors", d)
        self.assertIn('p.suffix.lower() not in (".json", ".safetensors")', d)
        self.assertNotIn("git config --system --add safe.directory", d)
        runtime_stage = d.split("\nFROM base\n", 1)[1]
        self.assertNotIn("python3-venv", runtime_stage)
        self.assertNotIn("ca-certificates", runtime_stage)
        self.assertNotIn("SmolVLM", d)
        # Final runtime stage must have zero Node/npm/npx/git/curl/wget/opencode
        self.assertNotRegex(runtime_stage, r"(?i)opencode|ripgrep|\brg\b|\bnpm\b|\bnpx\b|\bnode\b|\bcurl\b|\bwget\b")
        self.assertNotRegex(d, r"LITELLM_|PASSWORD|API_KEY|TOKEN|SECRET|LITKIT_OLLAMA_URL|LITKIT_VAULT|/vault")
        for v in ("PIP_DISABLE_PIP_VERSION_CHECK=1", "HF_HUB_DISABLE_TELEMETRY=1", "HF_HUB_DISABLE_XET=1",
                  "USE_HUB_KERNELS=NO", "DO_NOT_TRACK=1",
                  "TORCH_COMPILE_DISABLE=1", "DOCLING_SECURITY_REFUSE_UNPINNED_REMOTE_CODE=1",
                  "HF_HUB_OFFLINE=1", "TRANSFORMERS_OFFLINE=1", "DOCLING_ARTIFACTS_PATH=/opt/docling-models",
                  "LITDESK_AGENT_URL=http://host.docker.internal:4096",
                  "XDG_DATA_HOME=/home/litkit/.local/share", "XDG_STATE_HOME=/home/litkit/.local/state",
                  "XDG_CACHE_HOME=/home/litkit/.local/cache", "XDG_CONFIG_HOME=/home/litkit/.local/config",
                  "PYTHON_HISTORY=/home/litkit/.local/state/python_history",
                  "HF_HOME=/home/litkit/.local/cache/huggingface", "TMPDIR=/tmp"):
            self.assertIn(v, d)
        self.assertEqual([c for c in re.findall(r"^(?:COPY|ADD) .*", d, re.M) if ".env" in c or c.startswith("ADD")], [])
        self.assertNotRegex(d, r"chown[^\n]*\s/app(\s|$)|--chown")
        self.assertEqual(re.findall(r"^USER (\S+)", d, re.M), ["65534:65534", "litkit"])
        self.assertEqual(re.findall(r"^EXPOSE (.+)", d, re.M), ["8765 8766"])
        self.assertIn('ENTRYPOINT ["/app/docker/entrypoint.sh"]', d)

    def _locked(self, name, options):
        """{package: (version, hashes)} of a requirements file: every entry pinned with hashes, no option but `options`."""
        raw = (ROOT / name).read_text(encoding="utf-8")
        joined = re.sub(r"\\\n\s*", " ", raw)
        lines = [ln.strip() for ln in joined.splitlines() if ln.strip() and not ln.strip().startswith("#")]
        self.assertEqual([ln for ln in lines if ln.startswith("-")], options, name)
        pins = {}
        for entry in (ln for ln in lines if not ln.startswith("-")):
            self.assertRegex(entry, r"^[A-Za-z0-9_.-]+==[0-9A-Za-z.+-]+(\s+--hash=sha256:[0-9a-f]{64})+$", entry)
            pkg, ver = entry.split()[0].split("==", 1)
            pins[re.sub(r"[-_.]+", "-", pkg.lower())] = (ver, set(re.findall(r"sha256:[0-9a-f]{64}", entry)))
        return pins

    def test_dependencies_are_pinned_with_hashes(self):
        import tomllib
        locked = self._locked("requirements.txt", ["--only-binary :all:"])
        self.assertGreaterEqual(len(locked), 10)
        req_pins = {pkg: ver for pkg, (ver, _) in locked.items()}
        proj = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
        self.assertEqual(proj["project"].get("license"), "MIT")
        self.assertTrue((ROOT / "LICENSE").read_text().startswith("MIT License"))
        for dep in [*proj["project"]["dependencies"],
                    *(d for g in proj["project"].get("optional-dependencies", {}).values() for d in g)]:
            self.assertRegex(dep, r"^[A-Za-z0-9_.-]+(?:\[[A-Za-z0-9_,.-]+\])?==[0-9A-Za-z.+-]+$", dep)
        # Cross-file pin agreement: pyproject direct deps match requirements.txt; docling pins match Dockerfile
        for dep in proj["project"]["dependencies"]:
            pkg, ver = dep.split("==", 1)
            self.assertEqual(req_pins.get(pkg.lower()), ver, dep)
        # Docling (requirements-docling.txt): a hash-locked superset of requirements.txt holding the docling extra's pins;
        # torch and torchvision are PyTorch's CPU builds (the only wheels not from PyPI), nothing of CUDA or another OCR
        docling = self._locked("requirements-docling.txt", ["--only-binary :all:", "--extra-index-url https://download.pytorch.org/whl/cpu"])
        for pkg, (ver, hashes) in locked.items():
            self.assertEqual(docling.get(pkg, ("", set()))[0], ver, pkg)
            self.assertLessEqual(hashes, docling[pkg][1], pkg)
        for docling_pin in proj["project"]["optional-dependencies"]["docling"]:
            pkg, ver = re.sub(r"\[.*\]", "", docling_pin).split("==", 1)
            self.assertEqual(docling[pkg][0], ver + "+cpu" if pkg in ("torch", "torchvision") else ver, docling_pin)
        self.assertEqual(sorted(p for p, (v, _) in docling.items() if "+" in v), ["torch", "torchvision"])
        self.assertEqual([p for p in docling if re.match(r"nvidia|cuda|rapidocr|easyocr|pymupdf|fitz$", p)], [])
        uv = proj["tool"]["uv"]
        self.assertEqual(uv["sources"], {"torch": {"index": "pytorch-cpu"}, "torchvision": {"index": "pytorch-cpu"}})
        self.assertEqual(uv["index"], [{"name": "pytorch-cpu", "url": "https://download.pytorch.org/whl/cpu", "explicit": True}])

    def test_entrypoint_points_localhost_at_the_host_and_checks_state_writable(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        app = tmp / "app"
        (app / "bin").mkdir(parents=True)
        (app / "bin/litkit").write_text('#!/bin/sh\nprintf "%s\\n" "$LITKIT_OLLAMA_URL" "$LITDESK_AGENT_URL" "$LITKIT_SMALL_MODEL" "$@"\n')
        (app / "bin/litkit").chmod(0o755)
        script = (ROOT / "docker/entrypoint.sh").read_text().replace("cd /app", f"cd {app}")
        (tmp / "entry.sh").write_text(script)

        def start(**env):
            r = subprocess.run(["/bin/sh", str(tmp / "entry.sh")], env={"PATH": os.environ["PATH"], **env}, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            r.out = [ln for ln in r.stdout.split("\n") if not ln.startswith("litkit-docker:")]
            return r

        r = start(LITKIT_OLLAMA_URL="http://localhost:11434", LITDESK_AGENT_URL="http://user:pw@[::1]:4096/x")
        ollama, agent, small, *argv = r.out[:-1]
        self.assertEqual((ollama, agent), ("http://host.docker.internal:11434", "http://user:pw@host.docker.internal:4096/x"))
        self.assertEqual(argv, ["serve", "--host", "0.0.0.0", "--port", "8765", "--agent-port", "8766"])
        self.assertNotIn("pw", r.stdout.split("\n")[0])
        r = start(LITKIT_OLLAMA_URL="http://192.168.1.5:11434", LITDESK_AGENT_URL="http://host.docker.internal:4096")
        self.assertEqual(r.out[:2], ["http://192.168.1.5:11434", "http://host.docker.internal:4096"])
        self.assertEqual(start().out[0], "http://host.docker.internal:11434")
        state_tmp = tmp / "home/.local/tmp"
        state_tmp.mkdir(parents=True)
        keep = state_tmp / "keep.txt"
        keep.write_text("existing host state")
        start(HOME=str(tmp / "home"))
        self.assertEqual(keep.read_text(), "existing host state")
        # Non-writable ~/.local fails with a clear UID mismatch diagnostic
        if os.geteuid() != 0:
            ro_home = tmp / "rohome"
            (ro_home / ".local").mkdir(parents=True)
            (ro_home / ".local").chmod(0o555)
            self.addCleanup(lambda: (ro_home / ".local").chmod(0o755))
            r_ro = subprocess.run(["/bin/sh", str(tmp / "entry.sh")], env={"PATH": os.environ["PATH"], "HOME": str(ro_home)},
                                  capture_output=True, text=True)
            self.assertEqual(r_ro.returncode, 1)
            self.assertIn("not writable", r_ro.stderr)


FAKE_DOCKER = """#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a"; done >> "$DOCKER_LOG"; echo --- >> "$DOCKER_LOG"
case "$1" in
  context) echo "${DOCKER_CONTEXT_HOST:-unix:///var/run/docker.sock}" ;;
  info) exit "${DOCKER_INFO:-0}" ;;
  image) exit "${DOCKER_IMAGE_RC:-1}" ;;
  build) [ -z "${DOCKER_ON_BUILD:-}" ] || sh -c "$DOCKER_ON_BUILD"; exit "${DOCKER_BUILD_RC:-0}" ;;
  network)
    if [ "$2" = inspect ]; then
      case "$5" in
        litkit-internal|litkit-internal-*) echo "${DOCKER_APP_NETWORK:-bridge true false 0 isolated}" ;;
        litkit-gate-net|litkit-gate-net-*) echo "${DOCKER_GATE_NETWORK:-bridge false false 0} " ;;
        *) exit 1 ;;
      esac
    fi ;;
  volume)
    case "$2" in
      inspect) echo "${DOCKER_VOL_CONFIG:-local 0 1}"; exit "${DOCKER_VOL_EXISTS:-1}" ;;
      ls) printf '%s' "${DOCKER_PREV_VOLS:-}" ;;
      create) echo "$3" ;;
    esac ;;
  run) case " $* " in *" --rm "*) echo "${DOCKER_HOST_ADDR:-}" ;; *) echo 0123abcd ;; esac ;;
  inspect) case "$3" in *IPAddress*) echo 172.19.0.2 ;; *) echo "${DOCKER_RUNNING:-true}" ;; esac ;;
  port) [ -z "${DOCKER_GATE_PORT:-}" ] || echo "$DOCKER_GATE_PORT" ;;
  logs)
    if [ "${DOCKER_LOGS_EMPTY:-0}" = 1 ]; then
      printf 'litdesk starting...\n'
    else
      printf 'litdesk serving /vault\\n  http://127.0.0.1:8765/?token=tok_EN-123\\n'
    fi ;;
esac
"""


class Launcher(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.bin = self.tmp / "fakebin"
        self.bin.mkdir()
        for name, body in (("docker", FAKE_DOCKER), ("open", '#!/bin/sh\necho "$@" >> "$OPENED"\n'),
                           ("xdg-open", '#!/bin/sh\necho "$@" >> "$OPENED"\n'),
                           ("curl", '#!/bin/sh\necho "$@" >> "$CURL_LOG"\nexit "${CURL_RC:-0}"\n')):
            (self.bin / name).write_text(body)
            (self.bin / name).chmod(0o755)
        (self.tmp / "gitconfig").write_text("[user]\n\tname = Ada Lovelace\n\temail = ada@example.org\n")
        (self.tmp / "env").write_text("LITELLM_API_KEY=sk-test-SECRET-42\nLITELLM_BASE_URL=http://localhost:4000\n")
        self.env = {"PATH": f"{self.bin}:{os.environ['PATH']}", "HOME": str(self.tmp), "LITKIT_ENV": str(self.tmp / "env"),
                    "LITKIT_VAULT": str(self.tmp / "my vault"), "LITKIT_PORT": "9876", "DOCKER_LOG": str(self.tmp / "log"),
                    "OPENED": str(self.tmp / "opened"), "CURL_LOG": str(self.tmp / "curl"), "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": str(self.tmp / "gitconfig")}

    def run_it(self, *args, **env):
        return subprocess.run(["/bin/sh", str(ROOT / "bin/litkit-docker"), *args], env={**self.env, **env},
                              capture_output=True, text=True, timeout=60)

    def calls(self):
        return [c.strip("\n").split("\n") for c in (self.tmp / "log").read_text().split("---\n") if c.strip()]

    def run_of(self, name="litkit-docker"):
        return [c for c in self.calls() if c[0] == "run" and ("--name", name) in zip(c, c[1:])][-1]

    def test_up(self):
        r = self.run_it(DOCKER_PREV_VOLS="litkit-state-old123\n")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("creating new state volume", r.stderr)
        self.assertIn("litkit-state-old123", r.stderr)
        url = "http://127.0.0.1:9876/?token=tok_EN-123"
        self.assertIn(f"litdesk: {url}", r.stdout)
        self.assertEqual((self.tmp / "opened").read_text().strip(), url)
        vault = (self.tmp / "my vault").resolve()
        self.assertTrue(vault.is_dir())
        builds = [c for c in self.calls() if c[0] == "build"]
        self.assertEqual(builds, [
            ["build", "-t", "litkit", "--build-arg", f"HOST_UID={os.getuid()}", "--build-arg",
             f"HOST_GID={os.getgid()}", "--build-arg", "WITH_DOCLING=1", str(ROOT)],
            ["build", "--target", "gate", "-t", "litkit-gate", str(ROOT)]])
        run = self.run_of()
        pairs = list(zip(run, run[1:]))
        uid, gid = (1000 if os.getuid() == 0 else os.getuid()), (1000 if os.getgid() == 0 else os.getgid())
        for pair in (("--cap-drop", "ALL"), ("--security-opt", "no-new-privileges"), ("--network", "litkit-internal"),
                     ("--tmpfs", "/tmp:noexec,nosuid,nodev,size=1g"), ("--pids-limit", "256"),
                     ("--memory", "4g"), ("--memory-swap", "4g"), ("--cpus", "2"), ("--user", f"{uid}:{gid}"),
                     ("-e", "LITKIT_DOCKER_GATE=1"), ("-e", "LITKIT_SBX_WORKDIR=/workspace"),
                     ("-e", "LITKIT_PUBLIC_PORT=9876"),
                     ("-v", f"{vault}:{vault}"), ("-e", f"LITKIT_VAULT={vault}"), ("-e", f"LITKIT_WORKSPACE={vault}")):
            self.assertIn(pair, pairs)
        self.assertIn("--init", run)
        self.assertIn("--read-only", run)
        self.assertEqual(len([a for a in run if re.fullmatch(r"litkit-state-[0-9a-f]+:/home/litkit/\.local", a)]), 1)
        self.assertTrue((vault / ".litkit" / "vault-id").is_file())
        self.assertTrue(any(c[:4] == ["volume", "create", "--label", "litkit.keep=1"] for c in self.calls()))
        self.assertFalse({"-p", "--publish", "--privileged", "--net", "-P", "--cap-add", "--add-host"} & set(run))
        self.assertEqual(run.count("--network"), 1)
        self.assertEqual(run[-1], "litkit")
        self.assertEqual([c[-1] for c in self.calls() if c[:2] == ["network", "inspect"]],
                         ["litkit-internal", "litkit-gate-net"])
        # the gate: loopback-only publish, memory/cpu/nobody-user limits, HTTP allowlists for opencode + ollama
        gate = self.run_of("litkit-gate")
        gp = list(zip(gate, gate[1:]))
        for pair in (("--cap-drop", "ALL"), ("--security-opt", "no-new-privileges"), ("--pids-limit", "256"),
                     ("--memory", "256m"), ("--memory-swap", "256m"), ("--cpus", "1"), ("--user", "65534:65534"),
                     ("--network", "litkit-gate-net"), ("-p", "127.0.0.1:9876:8765"),
                     ("-e", "LITKIT_GATE_CLIENT=172.19.0.2"), ("--add-host", "host.docker.internal:host-gateway")):
            self.assertIn(pair, gp)
        self.assertIn("--read-only", gate)
        self.assertFalse({"-v", "--privileged", "--cap-add", "-P"} & set(gate))
        self.assertEqual(gate[-5:], ["litkit-gate", "8765:172.19.0.2:8765", "agent-mcp:8766:172.19.0.2:8766",
                                    "opencode:4096:host.docker.internal:4096",
                                    "ollama:11434:host.docker.internal:11434"])
        self.assertIn(["network", "connect", "--alias", "host.docker.internal", "litkit-internal", "litkit-gate"], self.calls())
        # the engine's own host address wins over host-gateway (Rancher Desktop/Colima: host-gateway is their VM, not the host)
        probe = [c for c in self.calls() if c[:2] == ["run", "--rm"]][-1]
        self.assertEqual((probe[probe.index("--network") + 1], probe[probe.index("--user") + 1]), ("litkit-gate-net", "65534:65534"))
        for addr, want in (("192.168.5.2", "192.168.5.2"), ("not an address", "host-gateway"), ("1.2.3.4\n--privileged", "host-gateway")):
            self.assertEqual(self.run_it(DOCKER_HOST_ADDR=addr).returncode, 0)
            self.assertIn(("--add-host", f"host.docker.internal:{want}"), list(zip(self.run_of("litkit-gate"), self.run_of("litkit-gate")[1:])))
        self.assertCountEqual([a for p, a in pairs if p == "-v" and not a.startswith("litkit-state-")],
                         [f"{vault}/.litkit/vault-id:{vault}/.litkit/vault-id:ro", f"{vault}:{vault}"])
        self.assertFalse([a for a in run if re.search(r"/vault(?:/|:|$)", a.replace(str(vault), "")) or ".env" in a or "host.env" in a])
        self.assertIn("survives docker rm", r.stdout)
        everything = (self.tmp / "log").read_text() + r.stdout + r.stderr
        self.assertNotIn("SECRET", everything)
        self.assertNotIn("localhost:4000", everything)

    def test_only_the_allow_list_reaches_the_container_and_password_stays_in_gate(self):
        env = {"OPENCODE_SERVER_USERNAME": "alice-USER", "OPENCODE_SERVER_PASSWORD": "pw-SECRET-0123456789",
               "LITKIT_AGENT_TOKEN": "agent-tok-SECRET",
               "LITDESK_SANDBOX": "my-sbx", "LITDESK_MODEL": "m/x", "LITKIT_OLLAMA_URL": "http://localhost:11434",
               "LITKIT_EMBED_MODEL": "e", "LITKIT_EXTRACTOR": "docling", "LITKIT_QUERY_PREFIX": "q: ",
               "LITKIT_DOC_PREFIX": "d: ", "LITDESK_AGENT_URL": "http://127.0.0.1:4096",
               "LITELLM_API_KEY": "sk-LL", "LITELLM_BASE_URL": "http://localhost:4000", "LITKIT_SMALL_MODEL": "s",
               "LITKIT_EMBED_PROVIDER": "litellm"}
        (self.tmp / "env").write_text("LITKIT_EMBED_MODEL=from-file\nLITKIT_DOC_PREFIX=ignored\nLITELLM_MASTER=sk-file\n")
        r = self.run_it(**env)
        self.assertEqual(r.returncode, 0, r.stderr)
        run = self.run_of()
        passed = sorted(a for p, a in zip(run, run[1:]) if p == "-e" and re.fullmatch(r"[A-Z_]+", a))
        # OPENCODE_SERVER_PASSWORD and LITKIT_AGENT_TOKEN go to litkit-gate only, never the app container;
        # LITDESK_MODEL is no longer forwarded (OpenCode's own default is used unless chosen in Settings).
        self.assertEqual(passed, ["LITDESK_SANDBOX", "LITKIT_DOC_PREFIX", "LITKIT_EMBED_MODEL",
                                  "LITKIT_EXTRACTOR", "LITKIT_QUERY_PREFIX", "OPENCODE_SERVER_USERNAME"])
        gate = self.run_of("litkit-gate")
        gate_passed = sorted(a for p, a in zip(gate, gate[1:]) if p == "-e" and re.fullmatch(r"[A-Z_]+", a))
        self.assertEqual(gate_passed, ["LITKIT_AGENT_TOKEN", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME"])
        everything = "\n".join(run + gate) + r.stdout + r.stderr
        for secret in ("alice-USER", "pw-SECRET-0123456789", "agent-tok-SECRET", "sk-LL", "sk-file", "localhost:4000", "LITELLM", "LITKIT_SMALL_MODEL", "LITKIT_EMBED_PROVIDER"):
            self.assertNotIn(secret, everything)
        self.setUp()
        (self.tmp / "env").write_text("LITELLM_API_KEY=sk-x\n")
        self.run_it()
        run = self.run_of()
        self.assertEqual([a for p, a in zip(run, run[1:]) if p == "-e" and re.fullmatch(r"[A-Z_]+", a)], [])

    def test_env_file_values_are_passed_on_by_name(self):
        (self.tmp / "env").write_text("LITKIT_EXTRACTOR=docling\nLITELLM_API_KEY=sk-x\n")
        self.run_it()
        run = self.run_of()
        self.assertIn(("-e", "LITKIT_EXTRACTOR"), list(zip(run, run[1:])))
        self.assertNotIn("docling", "\n".join(run))
        self.assertNotIn("LITELLM_API_KEY", "\n".join(run))

    def test_instance_no_build_no_ollama_and_no_open(self):
        r = self.run_it(
            "up", "--no-build",
            DOCKER_IMAGE_RC="0",
            LITKIT_INSTANCE="alice",
            LITKIT_PORT="8775",
            LITKIT_MCP_PORT="8776",
            LITKIT_OPENCODE_PORT="4097",
            LITKIT_NO_OLLAMA="1",
            LITKIT_NO_OPEN="1",
            OPENCODE_SERVER_PASSWORD="server-password-0123456789",
            LITKIT_AGENT_TOKEN="server-agent-tok-0123456789",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        calls = self.calls()
        self.assertFalse(any(c[0] == "build" for c in calls), "no-build must skip docker build")
        app = self.run_of("litkit-docker-alice")
        gate = self.run_of("litkit-gate-alice")
        self.assertIn(("--network", "litkit-internal-alice"), list(zip(app, app[1:])))
        self.assertFalse(any(a.startswith("LITKIT_OLLAMA_URL=") for a in app))
        self.assertIn("litkit-gate", gate)
        self.assertIn("opencode:4097:host.docker.internal:4097", gate)
        self.assertFalse(any(a.startswith("ollama:") for a in gate))
        self.assertFalse((self.tmp / "opened").exists(), "LITKIT_NO_OPEN=1 must skip browser open")

    def test_old_containers_are_removed_before_any_check_or_build(self):
        # Bad options, bad ports, or a failed build must NOT kill running containers (S3-7).
        r_bad_opt = self.run_it("up", "--no-doclin")
        self.assertEqual(r_bad_opt.returncode, 1)
        self.assertFalse(any(c[0] == "rm" for c in self.calls()), "typo must not remove running containers")
        (self.tmp / "log").unlink()
        r_bad_port = self.run_it(LITKIT_PORT="80")
        self.assertEqual(r_bad_port.returncode, 1)
        self.assertFalse(any(c[0] == "rm" for c in self.calls()), "bad port must not remove running containers")
        (self.tmp / "log").unlink()
        r_bad_build = self.run_it(DOCKER_BUILD_RC="1")
        self.assertEqual(r_bad_build.returncode, 1)
        self.assertFalse(any(c[0] == "rm" for c in self.calls()), "failed build must not remove running containers")
        (self.tmp / "log").unlink()

        # Once build succeeds, old containers are removed BEFORE workspace/volume/network checks or docker run.
        v = self.tmp / "my vault"
        v.mkdir(parents=True)
        (v / "sources").symlink_to(self.tmp)  # fails the symlink check after rm
        self.assertEqual(self.run_it().returncode, 1)
        self.assertEqual([c[0] for c in self.calls()], ["context", "info", "image", "build", "build", "inspect", "rm"])
        self.assertEqual(self.calls()[-1], ["rm", "-f", "litkit-gate", "litkit-docker"])
        shutil.rmtree(self.tmp / "my vault")
        (self.tmp / "log").unlink()
        self.assertEqual(self.run_it().returncode, 0)
        rm_calls = [i for i, c in enumerate(self.calls()) if c == ["rm", "-f", "litkit-gate", "litkit-docker"]]
        self.assertEqual(len(rm_calls), 1)
        first_vol_or_run = min(i for i, c in enumerate(self.calls()) if c[0] in ("volume", "network", "run"))
        self.assertLess(rm_calls[0], first_vol_or_run)

    def test_rechecks_workspace_after_build_before_docker_run(self):
        """Mutations planted in the workspace during `docker build` (symlinked sources/) abort before `docker run`."""
        v = self.tmp / "toctou-ws"
        v.mkdir()
        r = self.run_it(
            LITKIT_VAULT=str(v),
            DOCKER_ON_BUILD=f'rm -rf "{v}/sources" && ln -s /tmp "{v}/sources"',
        )
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertFalse(any(c[0] == "run" for c in self.calls()), "docker run must not execute")

    def test_vault_and_state_dir_confinement_and_persistence(self):
        sdir = self.tmp / "state-host"
        r = self.run_it(LITKIT_STATE_DIR=str(sdir))
        self.assertEqual(r.returncode, 0, r.stderr)
        run = self.run_of()
        self.assertIn(("-v", f"{sdir.resolve()}:/home/litkit/.local"), list(zip(run, run[1:])))
        self.assertIn(("-v", f"{sdir.resolve()}/.litkit-state:/home/litkit/.local/.litkit-state:ro"), list(zip(run, run[1:])))
        self.assertIn(str(sdir.resolve()), r.stdout)
        # Symlinked or directory-typed .litkit-state in LITKIT_STATE_DIR is refused without truncating target
        victim = self.tmp / "do-not-truncate.txt"
        victim.write_text("keep-me")
        sym_state = self.tmp / "sym-state"
        sym_state.mkdir()
        (sym_state / ".litkit-state").symlink_to(victim)
        r_sym_st = self.run_it(LITKIT_STATE_DIR=str(sym_state))
        self.assertEqual(r_sym_st.returncode, 1)
        self.assertEqual(victim.read_text(), "keep-me")
        dir_state = self.tmp / "dir-state"
        (dir_state / ".litkit-state").mkdir(parents=True)
        self.assertEqual(self.run_it(LITKIT_STATE_DIR=str(dir_state)).returncode, 1)
        # Named volume mode (no LITKIT_STATE_DIR) does not add a host .litkit-state overlay mount
        self.setUp()
        r_vol = self.run_it()
        self.assertEqual(r_vol.returncode, 0, r_vol.stderr)
        self.assertFalse(any(".litkit-state" in a for a in self.run_of()))
        # Refuse /, system dirs, $HOME, sensitive dotdirs, $ROOT & code subdirs, ':' (without creating them)
        for var in ("LITKIT_VAULT", "LITKIT_STATE_DIR"):
            for bad in ("/", "/etc", "/var/run", "/private/tmp", "/private/var/log", "/private/var/lib",
                        str(self.tmp), str(self.tmp / ".ssh"), str(ROOT),
                        str(ROOT.parent), str(ROOT / "bin"), str(self.tmp / "bad:colon")):
                rb = self.run_it(**{var: bad})
                self.assertEqual(rb.returncode, 1, (var, bad))
        # State dir inside vault or $ROOT or sensitive dot-subfolders is refused; dedicated ~/.local/share/lk is allowed
        self.assertEqual(self.run_it(LITKIT_STATE_DIR=str(self.tmp / "my vault" / "st")).returncode, 1)
        self.assertEqual(self.run_it(LITKIT_STATE_DIR=str(ROOT / "state")).returncode, 1)
        for bad_state in (self.tmp / ".local" / "share" / "keyrings", self.tmp / ".local" / "share" / "opencode",
                          self.tmp / ".local" / "bin", self.tmp / ".cache" / "pip",
                          self.tmp / ".local" / "state" / "litkit",
                          self.tmp / ".local" / "state" / "litkit" / "sbx-work-litkit"):
            self.assertEqual(self.run_it(LITKIT_STATE_DIR=str(bad_state)).returncode, 1, bad_state)
        self.assertEqual(self.run_it(LITKIT_STATE_DIR=str(self.tmp / ".local" / "share" / "lk")).returncode, 0)
        self.assertEqual(self.run_it(LITKIT_STATE_DIR=str(self.tmp / ".local" / "state" / "litkit-state")).returncode, 0)
        # Custom non-hidden XDG_STATE_HOME/litkit cannot overlap workspace or state dir (and rejects before writing bridge secrets)
        xdg_state = self.tmp / "custom-xdg-state"
        r_xdg_ws = self.run_it(XDG_STATE_HOME=str(xdg_state), LITKIT_VAULT=str(xdg_state / "litkit"))
        self.assertEqual(r_xdg_ws.returncode, 1, r_xdg_ws.stderr)
        self.assertFalse((xdg_state / "litkit" / "bridge-litkit.env").exists())
        r_xdg_st = self.run_it(XDG_STATE_HOME=str(xdg_state), LITKIT_STATE_DIR=str(xdg_state / "litkit" / "sbx-work-litkit"))
        self.assertEqual(r_xdg_st.returncode, 1, r_xdg_st.stderr)
        # Even when XDG_STATE_HOME points elsewhere, default ~/.local/state/litkit is still refused as LITKIT_STATE_DIR
        r_xdg_home = self.run_it(XDG_STATE_HOME=str(xdg_state), LITKIT_STATE_DIR=str(self.tmp / ".local" / "state" / "litkit"))
        self.assertEqual(r_xdg_home.returncode, 1, r_xdg_home.stderr)
        # Symlinked sources/papers or sources/manuscripts inside workspace are refused
        for sub in ("papers", "manuscripts"):
            sym_sub_v = self.tmp / f"sym-{sub}-ws"
            (sym_sub_v / "sources").mkdir(parents=True)
            (sym_sub_v / "sources" / sub).symlink_to(self.tmp)
            self.assertEqual(self.run_it(LITKIT_VAULT=str(sym_sub_v)).returncode, 1, sub)
        # Non-empty unrelated folder is refused as LITKIT_STATE_DIR
        nonempty_state = self.tmp / "personal-dir"
        nonempty_state.mkdir()
        (nonempty_state / "notes.txt").write_text("private")
        self.assertEqual(self.run_it(LITKIT_STATE_DIR=str(nonempty_state)).returncode, 1)
        # Non-empty unrelated folder is refused as LITKIT_VAULT
        docs_dir = self.tmp / "Documents"
        docs_dir.mkdir()
        (docs_dir / "taxes.pdf").write_bytes(b"%PDF-1.4")
        r_unrel = self.run_it(LITKIT_VAULT=str(docs_dir))
        self.assertEqual(r_unrel.returncode, 1)
        self.assertIn("does not look like a litkit workspace", r_unrel.stderr)
        # Traversal through non-existent parent (../Documents) cannot bypass non-empty check or create dirs
        r_trav = self.run_it(LITKIT_VAULT=str(self.tmp / "nonexistent" / ".." / "Documents"))
        self.assertEqual(r_trav.returncode, 1)
        self.assertFalse((self.tmp / "nonexistent").exists())
        (docs_dir / "papers").mkdir()
        self.assertEqual(self.run_it(LITKIT_VAULT=str(docs_dir)).returncode, 1)
        (docs_dir / "papers" / "p1").mkdir()
        (docs_dir / "papers" / "p1" / "manifest.json").write_text("{}")
        self.assertEqual(self.run_it(LITKIT_VAULT=str(docs_dir)).returncode, 0)
        # Top-level --no-docling works without repeating 'up'
        r_nodoc = self.run_it("--no-docling")
        self.assertEqual(r_nodoc.returncode, 0, r_nodoc.stderr)
        self.assertIn("WITH_DOCLING=0", [c for c in self.calls() if c[0] == "build"][-2])
        # Symlinked .litkit/vault-id is refused (must never clobber host target)
        sym_v = self.tmp / "sym-vid-vault"
        (sym_v / ".litkit").mkdir(parents=True)
        victim = self.tmp / "victim.txt"
        victim.write_text("KEEP_ME")
        (sym_v / ".litkit" / "vault-id").symlink_to(victim)
        r_sym = self.run_it(LITKIT_VAULT=str(sym_v))
        self.assertEqual(r_sym.returncode, 1)
        self.assertEqual(victim.read_text(), "KEEP_ME")
        # vault-id without trailing newline is still read cleanly
        (sym_v / ".litkit" / "vault-id").unlink()
        (sym_v / ".litkit" / "vault-id").write_text("abcdef0123456789")
        self.assertEqual(self.run_it(LITKIT_VAULT=str(sym_v)).returncode, 0)
        self.assertIn("litkit-state-abcdef0123456789:/home/litkit/.local", self.run_of())
        # Bad LITKIT_PORT rejected
        for bad_port in ("abc", "0", "70000"):
            self.assertEqual(self.run_it(LITKIT_PORT=bad_port).returncode, 1, bad_port)
        # Bad LITDESK_SANDBOX rejected (option injection)
        for bad_sb in ("-bad", "bad name", "a;id"):
            rb = self.run_it(LITDESK_SANDBOX=bad_sb)
            self.assertEqual(rb.returncode, 1, bad_sb)
            self.assertIn("bad LITDESK_SANDBOX", rb.stderr)
        rl = self.run_it(LITDESK_SANDBOX="LitDesk")   # D3b: the container's host name, one private git index
        self.assertEqual((rl.returncode, "cannot be named litdesk" in rl.stderr), (1, True), rl.stderr)
        r2 = self.run_it(LITDESK_AGENT_URL="http://alice:TOPSECRET@127.0.0.1:5000")
        self.assertEqual(r2.returncode, 1, r2.stderr)
        self.assertNotIn("TOPSECRET", r2.stdout + r2.stderr)
        # Reusing LITKIT_STATE_DIR across two vaults still writes .litkit/vault-id for the second vault;
        # pre-existing legacy SHA-1[:10] state in LITKIT_STATE_DIR is preserved (does NOT create a new vault-id);
        # corrupt/empty/multi-line/dangling-symlink .litkit/vault-id is refused in both modes
        import hashlib
        v_leg = self.tmp / "legacy-vault"
        v_leg.mkdir()
        leg_key = hashlib.sha1(str(v_leg.resolve()).encode()).hexdigest()[:10]
        (sdir / "share" / "litdesk" / leg_key).mkdir(parents=True, exist_ok=True)
        self.assertEqual(self.run_it(LITKIT_VAULT=str(v_leg), LITKIT_STATE_DIR=str(sdir)).returncode, 0)
        self.assertFalse((v_leg / ".litkit" / "vault-id").exists())
        v2 = self.tmp / "second-vault"
        self.assertEqual(self.run_it(LITKIT_VAULT=str(v2), LITKIT_STATE_DIR=str(sdir)).returncode, 0)
        self.assertTrue((v2 / ".litkit" / "vault-id").is_file())
        for bad_vid in ("", "not-hex!\n", "abcdef0123456789\nextra\n"):
            (v2 / ".litkit" / "vault-id").write_text(bad_vid)
            self.assertEqual(self.run_it(LITKIT_VAULT=str(v2)).returncode, 1, repr(bad_vid))
            self.assertEqual(self.run_it(LITKIT_VAULT=str(v2), LITKIT_STATE_DIR=str(sdir)).returncode, 1, repr(bad_vid))
        (v2 / ".litkit" / "vault-id").unlink()
        (v2 / ".litkit" / "vault-id").symlink_to(self.tmp / "nonexistent-target")
        self.assertEqual(self.run_it(LITKIT_VAULT=str(v2)).returncode, 1)
        self.assertEqual(self.run_it(LITKIT_VAULT=str(v2), LITKIT_STATE_DIR=str(sdir)).returncode, 1)
        (v2 / ".litkit" / "vault-id").unlink()
        # Leading-dash vault (-n) is refused (not misparsed by echo), and leading-zero LITKIT_PORT normalizes
        self.assertEqual(self.run_it(LITKIT_VAULT="-n").returncode, 1)
        r_zp = self.run_it(LITKIT_PORT="09876")
        self.assertEqual(r_zp.returncode, 0, r_zp.stderr)
        gate = self.run_of("litkit-gate")
        self.assertIn(("-p", "127.0.0.1:9876:8765"), list(zip(gate, gate[1:])))

    def test_unexpected_networks_and_remote_contexts_are_refused_before_launch(self):
        for env, msg in (({"DOCKER_CONTEXT_HOST": "ssh://elsewhere"}, "local Unix-socket"),
                         ({"DOCKER_HOST": "ssh://elsewhere", "DOCKER_CONTEXT": "default"}, "local Unix-socket"),
                         ({"DOCKER_APP_NETWORK": "bridge false false 0"}, "litkit-internal"),
                         ({"DOCKER_GATE_NETWORK": "bridge false false 1"}, "litkit-gate-net")):
            r = self.run_it(**env)
            self.assertEqual(r.returncode, 1)
            self.assertIn(msg, r.stderr)
            self.assertFalse(any(c[0] == "run" for c in self.calls()))
        self.assertFalse((self.tmp / "curl").exists())

    def test_gate_forwards_only_the_host_ports_litdesk_needs(self):
        def fwd(**env):
            r = self.run_it(**env)
            self.assertEqual(r.returncode, 0, r.stderr)
            gate = self.run_of("litkit-gate")
            return gate[-2:]
        self.assertEqual(fwd(LITDESK_AGENT_URL="http://localhost:5000", LITKIT_OLLAMA_URL="http://[::1]"),
                         ["opencode:5000:host.docker.internal:5000", "ollama:11434:host.docker.internal:11434"])
        self.assertEqual(self.run_it(LITKIT_OLLAMA_URL="http://192.168.1.5:11434").returncode, 1)
        # Equal OpenCode and Ollama ports or privileged ports (<1024) are refused
        r_eq = self.run_it(LITDESK_AGENT_URL="http://host.docker.internal:11434")
        self.assertEqual(r_eq.returncode, 1)
        self.assertIn("cannot be the same", r_eq.stderr)
        r_priv = self.run_it(LITDESK_AGENT_URL="http://127.0.0.1:22")
        self.assertEqual(r_priv.returncode, 1)
        self.assertIn("privileged port", r_priv.stderr)
        # LITDESK_SANDBOX resolves published host port (including leading column and [::1], refusing 0.0.0.0)
        for line in ("localhost 5496 4096 tcp4", "tcp 127.0.0.1:5496 -> 4096", "[::1]:5496 -> 4096"):
            (self.bin / "sbx").write_text(f'#!/bin/sh\necho "{line}"\n')
            (self.bin / "sbx").chmod(0o755)
            self.assertEqual(fwd(LITDESK_SANDBOX="litkit"),
                             ["opencode:5496:host.docker.internal:5496", "ollama:11434:host.docker.internal:11434"], line)
        for bad_line in (
            "0.0.0.0 5496 4096 tcp4",
            "tcp 0.0.0.0:5496 -> 4096",
            "0.0.0.0:4096->4096, 127.0.0.1:4096->4096",
            "127.0.0.1:4096->4096, 0.0.0.0:4096->4096",
            "4096->4096",
            "127.0.0.1:4096->4096, 4096->4096",
            "0.0.0.0:9999->9999\n127.0.0.1:4096->4096",
            "127.0.0.1:5496 -> 4096\n127.0.0.1:5497 -> 4096",
        ):
            (self.bin / "sbx").write_text(f"#!/bin/sh\ncat <<'EOF'\n{bad_line}\nEOF\n")
            (self.bin / "sbx").chmod(0o755)
            self.assertEqual(self.run_it(LITDESK_SANDBOX="litkit").returncode, 1, bad_line)
        for ok_line in (
            "127.0.0.1:5496/tcp -> 4096/tcp",
            "[::1]:5496/tcp -> 4096/tcp",
            "127.0.0.1:5496 -> 4096\n[::1]:5496 -> 4096",
            "127.0.0.1 5496 4096\r",
        ):
            (self.bin / "sbx").write_text(f"#!/bin/sh\ncat <<'EOF'\n{ok_line}\nEOF\n")
            (self.bin / "sbx").chmod(0o755)
            self.assertEqual(fwd(LITDESK_SANDBOX="litkit"),
                             ["opencode:5496:host.docker.internal:5496", "ollama:11434:host.docker.internal:11434"], repr(ok_line))
        (self.bin / "sbx").unlink()
        for bad_url, msg in (("http://127.0.0.1:8765", "8765 is litdesk's own"), ("http://127.0.0.1:x1", "numeric port")):
            rb = self.run_it(LITDESK_AGENT_URL=bad_url)
            self.assertEqual(rb.returncode, 1)
            self.assertIn(msg, rb.stderr)

    def test_stop_stops_both(self):
        self.run_it("stop")
        self.assertEqual(self.calls()[-1], ["stop", "litkit-gate", "litkit-docker"])

    def test_open_and_url_subcommands(self):
        # `open` prints the tokenized URL (using LITKIT_PORT fallback) and invokes browser opener
        r_open = self.run_it("open")
        self.assertEqual(r_open.returncode, 0, r_open.stderr)
        want = "http://127.0.0.1:9876/?token=tok_EN-123"
        self.assertEqual(r_open.stdout.strip(), want)
        self.assertEqual((self.tmp / "opened").read_text().strip(), want)

        # `url` prints the tokenized URL cleanly without launching a browser
        (self.tmp / "opened").unlink()
        r_url = self.run_it("url")
        self.assertEqual(r_url.returncode, 0, r_url.stderr)
        self.assertEqual(r_url.stdout.strip(), want)
        self.assertFalse((self.tmp / "opened").exists())

        # Uses actual published gate port from `docker port` when available
        r_port = self.run_it("url", DOCKER_GATE_PORT="127.0.0.1:9444")
        self.assertEqual(r_port.returncode, 0, r_port.stderr)
        self.assertEqual(r_port.stdout.strip(), "http://127.0.0.1:9444/?token=tok_EN-123")

        # Fails cleanly when container is stopped or logs have no URL
        r_stopped = self.run_it("open", DOCKER_RUNNING="false")
        self.assertEqual(r_stopped.returncode, 1)
        self.assertIn("not running", r_stopped.stderr)

        r_nolog = self.run_it("url", DOCKER_LOGS_EMPTY="1")
        self.assertEqual(r_nolog.returncode, 1)
        self.assertIn("cannot find the litdesk URL", r_nolog.stderr)

    def test_commands_inside_get_a_sane_umask(self):
        r = self.run_it("litkit", "lint", "--json")
        self.assertEqual(r.returncode, 0, r.stderr)
        call = self.calls()[-1]
        self.assertEqual((call[:5], call[-3:]), (["exec", "-i", "litkit-docker", "sh", "-c"], ["/app/bin/litkit", "lint", "--json"]))
        (self.tmp / "ws/exports").mkdir(parents=True)  # relative paths such as `-o paper.md` land in the workspace's exports/
        out = subprocess.run(["sh", "-c", call[5], "sh", "", "pwd"], env={**os.environ, "LITKIT_WORKSPACE": str(self.tmp / "ws")}, capture_output=True, text=True, check=True)
        self.assertEqual(out.stdout.strip(), os.path.realpath(self.tmp / "ws/exports"))

    def test_docling_choice_and_unknown_options(self):
        self.assertEqual(self.run_it("build", "--docling").returncode, 0)
        self.assertIn("WITH_DOCLING=1", self.calls()[-2])
        self.assertNotIn("--no-cache", self.calls()[-2])
        self.assertEqual(self.calls()[-1][:4], ["build", "--target", "gate", "-t"])
        self.assertEqual(self.run_it("build", "--no-docling").returncode, 0)
        self.assertIn("WITH_DOCLING=0", self.calls()[-2])
        self.assertEqual(self.calls()[-1][:4], ["build", "--target", "gate", "-t"])
        self.assertEqual(self.run_it("build", "--fresh").returncode, 0)
        self.assertEqual(self.calls()[-2][:2], ["build", "--no-cache"])
        self.assertIn("WITH_DOCLING=1", self.calls()[-2])
        self.assertEqual(self.calls()[-1][:5], ["build", "--no-cache", "--target", "gate", "-t"])
        self.assertEqual(self.run_it("build", "--no-docling", "--fresh").returncode, 0)
        self.assertEqual(self.calls()[-2][:2], ["build", "--no-cache"])
        self.assertIn("WITH_DOCLING=0", self.calls()[-2])
        self.assertEqual(self.calls()[-1][:5], ["build", "--no-cache", "--target", "gate", "-t"])
        r = self.run_it("build", "--gpu")
        self.assertEqual(r.returncode, 1)
        self.assertIn("unknown option --gpu", r.stderr)

    def test_docker_missing_or_not_running(self):
        only = self.tmp / "only"
        only.mkdir()
        os.symlink(shutil.which("dirname"), only / "dirname")
        r = self.run_it("up", PATH=str(only))
        self.assertEqual(r.returncode, 1)
        self.assertIn("docker not found: install Docker Desktop", r.stderr)
        r = self.run_it("up", DOCKER_INFO="1")
        self.assertEqual(r.returncode, 1)
        self.assertIn("Docker does not answer", r.stderr)
        self.assertEqual([c[0] for c in self.calls()], ["context", "info"])

    def test_posix_sh(self):
        shells = [s for s in ("sh", "dash") if shutil.which(s)]
        for script in ("bin/litkit-docker", "bin/_common.sh", "docker/entrypoint.sh"):
            if script != "bin/_common.sh":
                self.assertTrue(os.access(ROOT / script, os.X_OK), script)
            for sh in shells:
                r = subprocess.run([sh, "-n", str(ROOT / script)], capture_output=True, text=True)
                self.assertEqual(r.returncode, 0, f"{sh} -n {script}: {r.stderr}")
            self.assertNotRegex((ROOT / script).read_text(), r"(?:^|[;&|\s])\[\[\s|\bfunction\b|\$'|<<<|\bsource\b")


def _raw_http(port, req_bytes):
    for _ in range(50):
        try:
            with socket.create_connection(("127.0.0.1", port), 2) as c:
                c.sendall(req_bytes)
                out = b""
                while chunk := c.recv(4096):
                    out += chunk
                return out
        except OSError:
            threading.Event().wait(0.05)
    raise AssertionError(f"gate did not listen on {port}")


class Gate(unittest.TestCase):
    def test_parse_spec_and_tcp_relay(self):
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        self.assertEqual(gate["parse_spec"]("8765:app:8765"), ("tcp", 8765, "app", 8765))
        self.assertEqual(gate["parse_spec"]("ollama:11434:h:11434"), ("ollama", 11434, "h", 11434))
        self.assertEqual(gate["parse_spec"]("opencode:4096:h:4096"), ("opencode", 4096, "h", 4096))
        for bad in ("bad", "http:1:h:2", "0:h:1", "1:h:70000", "1::2"):
            with self.assertRaises(ValueError, msg=bad):
                gate["parse_spec"](bad)
        up = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(up.close)
        def echo():
            while True:
                c, _ = up.accept()
                with c: c.sendall(b"echo:" + c.recv(100))
        threading.Thread(target=echo, daemon=True).start()
        srv1, srv2 = socket.create_server(("127.0.0.1", 0)), socket.create_server(("127.0.0.1", 0))
        p1, p2 = srv1.getsockname()[1], srv2.getsockname()[1]
        self.addCleanup(srv1.close); self.addCleanup(srv2.close)
        dead = socket.create_server(("127.0.0.1", 0)); dead_port = dead.getsockname()[1]; dead.close()
        threading.Thread(target=gate["serve"], args=(p1, "127.0.0.1", up.getsockname()[1], "tcp", srv1), daemon=True).start()
        threading.Thread(target=gate["serve"], args=(p2, "127.0.0.1", dead_port, "tcp", srv2), daemon=True).start()
        with socket.create_connection(("127.0.0.1", p2), 2) as c:
            self.assertEqual(c.recv(10), b"")
        for _ in range(2):
            with socket.create_connection(("127.0.0.1", p1), 2) as c:
                c.sendall(b"hi")
                self.assertEqual(c.recv(100), b"echo:hi")

    def test_ollama_gate_strict_filter_and_body_validation(self):
        seen = []
        class MockOllama(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def _reply(self):
                n = int(self.headers.get("Content-Length") or 0)
                seen.append((self.command, self.path, self.rfile.read(n) if n else b""))
                out = b'{"embeddings":[[1.0,0.0]]}'
                self.send_response(200); self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out))); self.end_headers(); self.wfile.write(out)
            do_GET = do_POST = do_DELETE = _reply

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockOllama)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown); self.addCleanup(srv.server_close)
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        gsrv = socket.create_server(("127.0.0.1", 0))
        gport = gsrv.getsockname()[1]
        self.addCleanup(gsrv.close)
        threading.Thread(target=gate["serve"], args=(gport, "127.0.0.1", srv.server_port, "ollama", gsrv), daemon=True).start()

        with mock.patch.dict(os.environ, {"LITKIT_EMBED_MODEL": "m"}):
            # GET /api/tags (read-only local model listing) is allowed without body or query
            ok_tags = _raw_http(gport, b"GET /api/tags HTTP/1.1\r\nHost: host.docker.internal\r\n\r\n")
            self.assertIn(b"200 OK", ok_tags)
            self.assertEqual(seen[0][:2], ("GET", "/api/tags"))

            # POST /api/embed accepts any valid local (non-cloud/non-remote) model
            payload = b'{"model":"evil:cloud","model":"m","input":["hi"]}'
            ok = _raw_http(gport, f"POST /api/embed HTTP/1.1\r\nHost: host.docker.internal\r\nContent-Type: application/json\r\n"
                           f"Content-Length: {len(payload)}\r\n\r\n".encode() + payload)
            self.assertIn(b"200 OK", ok)
            self.assertEqual(seen[1][:2], ("POST", "/api/embed"))
            self.assertEqual(json.loads(seen[1][2]), {"model": "m", "input": ["hi"]})
            self.assertNotIn(b"evil:cloud", seen[1][2])  # re-serialized JSON only

            payload2 = b'{"model":"nomic-embed-text:latest","input":["hi"]}'
            ok2 = _raw_http(gport, f"POST /api/embed HTTP/1.1\r\nHost: host.docker.internal\r\nContent-Type: application/json\r\n"
                            f"Content-Length: {len(payload2)}\r\n\r\n".encode() + payload2)
            self.assertIn(b"200 OK", ok2)
            self.assertEqual(json.loads(seen[2][2]), {"model": "nomic-embed-text:latest", "input": ["hi"]})

            bad_cloud = b'{"model":"m:cloud","input":["hi"]}'
            bad_hf = b'{"model":"hf.co/org/model","input":["hi"]}'
            bad_traversal = b'{"model":"../bad","input":["hi"]}'
            bad_keys = b'{"model":"m","input":["hi"],"options":{"num_ctx":999999}}'
            too_many = json.dumps({"model": "m", "input": ["a"] * 257}).encode()
            too_big = f"POST /api/embed HTTP/1.1\r\nHost: x\r\nContent-Length: {4 * 1024 * 1024 + 1}\r\n\r\n".encode()
            blocked = [
                b"POST /api/pull HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}",
                b"POST /api/push HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}",
                b"POST /api/create HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}",
                b"DELETE /api/delete HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}",
                b"POST /api/generate HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}",
                b"GET /api/tags?x=1 HTTP/1.1\r\nHost: x\r\n\r\n",
                b"GET /api/tags HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}",
                b"POST /api/tags HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}",
                b"POST /api/embed?x=1 HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}",
                b"POST /api/embed HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
                b"POST /api/embed HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}GET /api/tags HTTP/1.1\r\n\r\n",
                b"POST /api/embed HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{}",
                b"POST /api/embed HTTP/1.1\r\nHost: x\r\nBadHeaderNoColon\r\nContent-Length: 2\r\n\r\n{}",
                f"POST /api/embed HTTP/1.1\r\nHost: x\r\nX-Big: {'a' * 17000}\r\nContent-Length: 2\r\n\r\n{{}}".encode(),
                f"POST /api/embed HTTP/1.1\r\nHost: x\r\nContent-Length: {len(bad_cloud)}\r\n\r\n".encode() + bad_cloud,
                f"POST /api/embed HTTP/1.1\r\nHost: x\r\nContent-Length: {len(bad_hf)}\r\n\r\n".encode() + bad_hf,
                f"POST /api/embed HTTP/1.1\r\nHost: x\r\nContent-Length: {len(bad_traversal)}\r\n\r\n".encode() + bad_traversal,
                f"POST /api/embed HTTP/1.1\r\nHost: x\r\nContent-Length: {len(bad_keys)}\r\n\r\n".encode() + bad_keys,
                f"POST /api/embed HTTP/1.1\r\nHost: x\r\nContent-Length: {len(too_many)}\r\n\r\n".encode() + too_many,
                too_big,
            ]
            for req in blocked:
                resp = _raw_http(gport, req)
                self.assertRegex(resp, rb"^HTTP/1\.1 4(?:00|03|11|13|31) ", req[:120])
        self.assertEqual(len(seen), 3, "blocked Ollama requests must never reach upstream")

    def test_opencode_gate_allowlist_auth_injection_and_session_guard(self):
        seen = []
        class MockOC(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def _reply(self):
                n = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(n) if n else b""
                seen.append((self.command, self.path, self.headers.get("Authorization"), body))
                if self.command == "POST" and self.path == "/api/session":
                    req_j = json.loads(body or b"{}")
                    if "permissions" in req_j:
                        out = b'{"data":{"id":"ses_chat1"}}'
                        # Reply with chunked Transfer-Encoding to verify gate dechunks before allowing /prompt
                        chunk = f"{len(out):x}\r\n".encode() + out + b"\r\n0\r\n\r\n"
                        self.send_response(200); self.send_header("Content-Type", "application/json")
                        self.send_header("Transfer-Encoding", "chunked"); self.end_headers(); self.wfile.write(chunk)
                        return
                    out = b'{"data":{"id":"ses_job1"}}'
                elif self.command == "GET" and self.path == "/api/session/ses_reused":
                    out = (b'{"data":{"id":"ses_reused","agent":"litdesk-chat","permissions":[{"action":"*","resource":"*","effect":"deny"},'
                           b'{"action":"read","resource":"sources/papers/*","effect":"allow"},{"action":"read","resource":".*","effect":"deny"},'
                           b'{"action":"read","resource":"*/.*","effect":"deny"},{"action":"read","resource":"*.env*","effect":"deny"},'
                           b'{"action":"read","resource":"sources/manuscripts/*","effect":"deny"}]}}')
                elif self.command == "GET" and self.path == "/api/session/ses_old_job":
                    out = b'{"data":{"id":"ses_old_job"}}'
                else:
                    out = b'{"version":"2.5.1"}'
                self.send_response(200); self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out))); self.end_headers(); self.wfile.write(out)
            do_GET = do_POST = do_DELETE = _reply

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockOC)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown); self.addCleanup(srv.server_close)
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        gsrv = socket.create_server(("127.0.0.1", 0))
        gport = gsrv.getsockname()[1]
        self.addCleanup(gsrv.close)
        threading.Thread(target=gate["serve"], args=(gport, "127.0.0.1", srv.server_port, "opencode", gsrv), daemon=True).start()

        with mock.patch.dict(os.environ, {"OPENCODE_SERVER_USERNAME": "alice", "OPENCODE_SERVER_PASSWORD": "gate-secret-pw"}):
            ok_info = _raw_http(gport, b"GET /api/info HTTP/1.1\r\nHost: host.docker.internal\r\n\r\n")
            self.assertIn(b"200 OK", ok_info)
            self.assertEqual(seen[-1][0:2], ("GET", "/api/info"))
            self.assertTrue((seen[-1][2] or "").startswith("Basic "))
            # Safe chat session allowed
            def post(path, payload):
                return f"POST {path} HTTP/1.1\r\nHost: x\r\nContent-Length: {len(payload)}\r\n\r\n".encode() + payload

            broad = b'{"agent":"litdesk-chat","permissions":[{"action":"*","resource":"*","effect":"deny"},{"action":"read","resource":"*","effect":"allow"}'
            papers_only = b'{"agent":"litdesk-chat","permissions":[{"action":"*","resource":"*","effect":"deny"},{"action":"read","resource":"sources/papers/*","effect":"allow"}'
            safe_sess = (papers_only + b',{"action":"read","resource":".*","effect":"deny"},'
                         b'{"action":"read","resource":"*/.*","effect":"deny"},{"action":"read","resource":"*.env*","effect":"deny"},'
                         b'{"action":"read","resource":"sources/manuscripts/*","effect":"deny"}]}')
            no_ms_deny = (papers_only + b',{"action":"read","resource":".*","effect":"deny"},'
                          b'{"action":"read","resource":"*/.*","effect":"deny"},{"action":"read","resource":"*.env*","effect":"deny"}]}')
            ok_sess = _raw_http(gport, post("/api/session", safe_sess))
            self.assertIn(b"200 OK", ok_sess)
            self.assertRegex(_raw_http(gport, post("/api/session", no_ms_deny)), rb"^HTTP/1\.1 403 ")
            # /prompt succeeds on validated permission-bounded chat session (even chunked response) & verified reused session
            self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_chat1/prompt", b'{"text":"hello"}')))
            self.assertIn(b"200 OK", _raw_http(gport, b"GET /api/session/ses_reused HTTP/1.1\r\nHost: x\r\n\r\n"))
            self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_reused/prompt", b'{"text":"again"}')))
            self.assertIn(b"200 OK", _raw_http(gport, b"GET /api/session/ses_old_job HTTP/1.1\r\nHost: x\r\n\r\n"))
            # No session lists, not even the children of one session
            self.assertRegex(_raw_http(gport, b"GET /api/session?parentID=ses_job1&limit=100 HTTP/1.1\r\nHost: x\r\n\r\n"), rb"^HTTP/1\.1 403 ")
            # Permissionless job session allowed for /command, but /prompt on it (or unverified/old job) is blocked fail-closed
            self.assertIn(b"200 OK", _raw_http(gport, post("/api/session", b'{"agent":"build"}')))
            command = "/api/session/ses_job1/command"
            self.assertIn(b"200 OK", _raw_http(gport, post(command, b'{"name":"read","text":"a-paper --full"}')))
            # Blocked: /api/config, /api/agent, /api/provider, session permission widening, non-build agent, @file, /prompt on job/unknown
            evil_ext = b'{"agent":"litdesk-chat","permissions":[{"action":"external_directory","resource":"*","effect":"allow"}]}'
            evil_sh = b'{"agent":"litdesk-chat","permissions":[{"action":"shell","resource":"*","effect":"allow"}]}'
            evil_dot = b'{"agent":"litdesk-chat","permissions":[{"action":"read","resource":".env","effect":"allow"}]}'
            evil_glob = safe_sess[:-2] + b',{"action":"glob","resource":"*","effect":"allow"}]}'
            evil_no_ag = safe_sess.replace(b'"agent":"litdesk-chat",', b"")
            evil_bld_p = safe_sess.replace(b'"litdesk-chat"', b'"build"')
            self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_chat1/permission/per_1/reply", b'{"decision":"once","message":"ok"}')))
            evil_title = json.dumps({"agent": "build", "title": "x" * 201}).encode()
            evil_reply = json.dumps({"decision": "once", "message": "x" * 1001}).encode()
            evil_ag = b'{"agent":"explore"}'
            evil_gen = b'{"agent":"general"}'
            blocked = [
                b"GET /api/config HTTP/1.1\r\nHost: x\r\n\r\n",
                b"POST /api/config HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}",
                b"GET /api/agent HTTP/1.1\r\nHost: x\r\n\r\n",
                b"POST /api/provider HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}",
                b"GET /api/file/etc/passwd HTTP/1.1\r\nHost: x\r\n\r\n",
                b"GET /api/session/ses..evil HTTP/1.1\r\nHost: x\r\n\r\n",
                b"GET /api/session HTTP/1.1\r\nHost: x\r\n\r\n",
                b"GET /api/session?parentID=ses_job1 HTTP/1.1\r\nHost: x\r\n\r\n",
                b"GET /api/session?parentID=ses..x&limit=100 HTTP/1.1\r\nHost: x\r\n\r\n",
                b"GET /api/session?parentID=ses_job1&limit=100&directory=/ HTTP/1.1\r\nHost: x\r\n\r\n",
                post("/api/session", broad + b"]}"),
                post("/api/session", evil_glob),
                post("/api/session", evil_no_ag),
                post("/api/session", evil_bld_p),
                post("/api/session", evil_title),
                post("/api/session/ses_chat1/permission/per_1/reply", evil_reply),
                post(command, b'{"name":"read","text":"contains ` punctuation"}'),
                post(command, b'{"name":"read","text":"@.litkit/checks/items.json"}'),
                post(command, b'{"name":"other","text":""}'),
                post("/api/session/ses_job1/prompt", b'{"text":"free-form prompt on job session"}'),
                post("/api/session/ses_old_job/prompt", b'{"text":"free-form prompt on pre-existing job"}'),
                post("/api/session/ses_never_seen/prompt", b'{"text":"prompt on unverified session"}'),
                post("/api/session/ses_chat1/prompt", b'{"text":"question","agent":"other"}'),
                f"POST /api/session HTTP/1.1\r\nHost: x\r\nContent-Length: {len(evil_ext)}\r\n\r\n".encode() + evil_ext,
                f"POST /api/session HTTP/1.1\r\nHost: x\r\nContent-Length: {len(evil_sh)}\r\n\r\n".encode() + evil_sh,
                f"POST /api/session HTTP/1.1\r\nHost: x\r\nContent-Length: {len(evil_dot)}\r\n\r\n".encode() + evil_dot,
                f"POST /api/session HTTP/1.1\r\nHost: x\r\nContent-Length: {len(evil_ag)}\r\n\r\n".encode() + evil_ag,
                f"POST /api/session HTTP/1.1\r\nHost: x\r\nContent-Length: {len(evil_gen)}\r\n\r\n".encode() + evil_gen,
            ]
            before = len(seen)
            for req in blocked:
                resp = _raw_http(gport, req)
                self.assertRegex(resp, rb"^HTTP/1\.1 403 ", req[:120])
            big_oc = f"POST /api/session HTTP/1.1\r\nHost: x\r\nContent-Length: {512 * 1024 + 1}\r\n\r\n".encode()
            self.assertRegex(_raw_http(gport, big_oc), rb"^HTTP/1\.1 413 ")
            self.assertEqual(len(seen), before, "blocked OpenCode API requests must never reach upstream")
            # /prompt accepts full-source payloads > 512 KB up to MAX_BODY_PROMPT (4 MB)
            big_prompt = json.dumps({"text": "x" * (600 * 1024)}).encode()
            resp_big = _raw_http(gport, post("/api/session/ses_chat1/prompt", big_prompt))
            self.assertRegex(resp_big, rb"^HTTP/1\.[01] 200 ")

    def test_gate_deadlines_and_max_conn_cap(self):
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        g = gate["serve"].__globals__
        g["HEAD_DEADLINE"], g["BODY_DEADLINE"], g["MAX_CONN"] = 0.15, 0.15, 2
        # Slow upstream that never responds -> 504 Gateway Timeout
        slow = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(slow.close)
        held = []
        def hold():
            while True:
                try:
                    c, _ = slow.accept()
                    held.append(c)
                except OSError:
                    break
        threading.Thread(target=hold, daemon=True).start()
        self.addCleanup(lambda: [c.close() for c in held])
        gsrv = socket.create_server(("127.0.0.1", 0))
        gport = gsrv.getsockname()[1]
        self.addCleanup(gsrv.close)
        threading.Thread(target=gate["serve"], args=(gport, "127.0.0.1", slow.getsockname()[1], "opencode", gsrv), daemon=True).start()
        # 1) Slowloris header timeout -> 408 Request Timeout
        with socket.create_connection(("127.0.0.1", gport), 2) as c:
            c.sendall(b"GET /api/info HTTP/1.1\r\n")
            resp = c.recv(4096)
        self.assertRegex(resp, rb"^HTTP/1\.1 408 ")
        # 2) Upstream timeout -> 504 Gateway Timeout
        resp504 = _raw_http(gport, b"GET /api/info HTTP/1.1\r\nHost: x\r\n\r\n")
        self.assertRegex(resp504, rb"^HTTP/1\.1 504 ")
        # 3) MAX_CONN=2: 3rd concurrent connection is immediately closed (a deadline long enough to hold both slots on a busy machine)
        g["HEAD_DEADLINE"] = 2
        cs = [socket.create_connection(("127.0.0.1", gport), 2) for _ in range(2)]
        self.addCleanup(lambda: [c.close() for c in cs])
        for c in cs:
            c.sendall(b"GET /api/info")  # occupy both slots briefly
        threading.Event().wait(0.03)
        with socket.create_connection(("127.0.0.1", gport), 2) as c3:
            c3.settimeout(1.0)
            self.assertEqual(c3.recv(16), b"")

    def test_gate_dechunk_rejects_negative_and_sse_semaphore_isolated(self):
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        for bad in (b"-5\r\nhello\r\n0\r\n\r\n", b"-1\r\n0\r\n\r\n", b"+5\r\nhello\r\n0\r\n\r\n", b"0x5\r\nhello\r\n0\r\n\r\n"):
            with self.assertRaises(ValueError, msg=repr(bad)):
                gate["_dechunk"](bad)
        self.assertEqual(gate["_dechunk"](b"5\r\nhello\r\n0\r\n\r\n"), b"hello")
        # Held SSE connections use MAX_SSE_CONN and never starve short-lived API calls on MAX_MODEL_CONN=1
        g = gate["serve"].__globals__
        g["MAX_MODEL_CONN"], g["MAX_SSE_CONN"] = 1, 2
        release_sse = threading.Event()
        sse_opened = threading.Semaphore(0)

        class MockSSE(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def do_GET(self):
                if self.path == "/api/event":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    self.wfile.write(b": ok\n\n")
                    self.wfile.flush()
                    sse_opened.release()
                    release_sse.wait(5)
                    return
                out = b'{"version":"2.5.1"}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockSSE)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown); self.addCleanup(srv.server_close); self.addCleanup(release_sse.set)
        gsrv = socket.create_server(("127.0.0.1", 0))
        gport = gsrv.getsockname()[1]
        self.addCleanup(gsrv.close)
        threading.Thread(target=gate["serve"], args=(gport, "127.0.0.1", srv.server_port, "opencode", gsrv), daemon=True).start()
        sse_conns = []
        self.addCleanup(lambda: [c.close() for c in sse_conns])
        for _ in range(2):
            c = socket.create_connection(("127.0.0.1", gport), 2)
            sse_conns.append(c)
            c.sendall(b"GET /api/event HTTP/1.1\r\nHost: x\r\n\r\n")
            self.assertTrue(sse_opened.acquire(timeout=3))
        # Both SSE slots held (> MAX_MODEL_CONN=1), yet short-lived /api/info still succeeds!
        self.assertIn(b"200 OK", _raw_http(gport, b"GET /api/info HTTP/1.1\r\nHost: x\r\n\r\n"))
        # 3rd concurrent SSE exceeds MAX_SSE_CONN=2 -> 503 Service Unavailable
        self.assertRegex(_raw_http(gport, b"GET /api/event HTTP/1.1\r\nHost: x\r\n\r\n"), rb"^HTTP/1\.1 503 ")
        release_sse.set()

    def test_filtered_listener_rejects_other_peers(self):
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        with socket.create_server(("127.0.0.1", 0)) as srv:
            port = srv.getsockname()[1]
            thread = threading.Thread(target=gate["serve"], args=(port, "127.0.0.1", 1, "opencode", srv, "127.0.0.2"),
                                      daemon=True)
            thread.start()
            with socket.create_connection(("127.0.0.1", port), timeout=2) as peer:
                self.assertEqual(peer.recv(1), b"")

    def test_ollama_models_accepted_and_malformed_refs_rejected_in_model_spec_and_gate(self):
        from litkit.model_spec import parse_model_spec

        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        for spec in (
            "ollama/llama3:cloud",
            "ollama/qwen-cloud",
            "ollama/hf.co/org/m",
            "ollama/ollama.com/org/m",
            "ollama/llama3:8b",
            f"{'p' * 200}/{'m' * 200}",
        ):
            self.assertEqual(parse_model_spec(spec), spec, msg=spec)
            pid, _, mid = spec.partition("/")
            self.assertTrue(gate["_model_ref"]({"providerID": pid, "id": mid}), msg=spec)
        for bad_spec in ("llama3", "ollama/bad model", f"p/{'m' * 201}", f"{'p' * 201}/m", f"p/{'m' * 401}", "ollama/bad\nmodel"):
            with self.assertRaises(ValueError, msg=bad_spec):
                parse_model_spec(bad_spec)
        for bad_ref in (
            {"providerID": "ollama", "modelID": "llama3:8b"},
            {"providerID": "ollama", "id": "llama3 8b"},
            {"providerID": "oll ama", "id": "llama3:8b"},
            {"providerID": "ollama", "id": "m\x00x"},
            {"providerID": "ollama", "id": "m\x7fx"},
            {"providerID": "p\x00x", "id": "m"},
            {"providerID": "p\x7fx", "id": "m"},
            {"providerID": "ollama", "id": "m" * 201},
            {"providerID": "p" * 201, "id": "m"},
            {"providerID": "ollama", "id": ""},
            {"providerID": "a/b", "id": "m"},
            {"providerID": "ollama"},
        ):
            self.assertFalse(gate["_model_ref"](bad_ref), msg=repr(bad_ref))

    def test_gate_helper_prompt_variants_coder_jobs_and_auto_name_full_perms(self):
        class MockOC(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def _reply(self):
                n = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(n) if n else b""
                if self.command == "POST" and self.path == "/api/session":
                    req_j = json.loads(body or b"{}")
                    ag = req_j.get("agent", "build")
                    sid_map = {"helper": "ses_helper1", "coder": "ses_coder1", "litdesk-chat": "ses_var1", "analyst": "ses_an_full"}
                    out = json.dumps({"data": {"id": sid_map.get(ag, "ses_other")}}).encode()
                elif self.command == "GET" and self.path == "/api/session/ses_coder_reused":
                    out = b'{"data":{"id":"ses_coder_reused","agent":"coder"}}'
                else:
                    out = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            do_GET = do_POST = _reply

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockOC)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown); self.addCleanup(srv.server_close)
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        gsrv = socket.create_server(("127.0.0.1", 0))
        gport = gsrv.getsockname()[1]
        self.addCleanup(gsrv.close)
        threading.Thread(target=gate["serve"], args=(gport, "127.0.0.1", srv.server_port, "opencode", gsrv), daemon=True).start()

        def post(path, obj):
            payload = json.dumps(obj).encode()
            return f"POST {path} HTTP/1.1\r\nHost: x\r\nContent-Length: {len(payload)}\r\n\r\n".encode() + payload

        # 1. helper deny-all session allows /prompt (small-reader, auto-name, suggest-collections)
        deny_all = [{"action": "*", "resource": "*", "effect": "deny"}]
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session", {"agent": "helper", "permissions": deny_all})))
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_helper1/prompt", {"text": "extract brief"})))
        # helper with any allow rule is rejected
        self.assertRegex(_raw_http(gport, post("/api/session", {"agent": "helper", "permissions": [*deny_all, {"action": "litkit_search", "resource": "*", "effect": "allow"}]})), rb"^HTTP/1\.1 403 ")

        # 2. thinking variant allowed on /api/session, /prompt, /model; invalid variants rejected
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session", {"agent": "litdesk-chat", "permissions": deny_all, "variant": "high"})))
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_var1/prompt", {"text": "hi", "variant": "xhigh"})))
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_var1/model", {"model": {"providerID": "anthropic", "id": "claude-sonnet"}, "variant": "low"})))
        for bad_var in ("", "high low", "../etc", "a" * 41, 123, {"v": "high"}):
            self.assertRegex(_raw_http(gport, post("/api/session/ses_var1/prompt", {"text": "hi", "variant": bad_var})), rb"^HTTP/1\.1 403 ", repr(bad_var))
            self.assertRegex(_raw_http(gport, post("/api/session/ses_var1/model", {"model": {"providerID": "anthropic", "id": "claude-sonnet"}, "variant": bad_var})), rb"^HTTP/1\.1 403 ", repr(bad_var))
            self.assertRegex(_raw_http(gport, post("/api/session", {"agent": "litdesk-chat", "permissions": deny_all, "variant": bad_var})), rb"^HTTP/1\.1 403 ", repr(bad_var))

        # 3. coder permissionless job session allows /command name=code, blocks /prompt and other commands; GET re-registers coder
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session", {"agent": "coder"})))
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_coder1/command", {"name": "code", "text": "cb-1 --mode hybrid"})))
        self.assertRegex(_raw_http(gport, post("/api/session/ses_coder1/command", {"name": "read", "text": "p1"})), rb"^HTTP/1\.1 403 ")
        self.assertRegex(_raw_http(gport, post("/api/session/ses_coder1/prompt", {"text": "free prompt"})), rb"^HTTP/1\.1 403 ")
        self.assertRegex(_raw_http(gport, post("/api/session", {"agent": "coder", "permissions": deny_all})), rb"^HTTP/1\.1 403 ")
        self.assertIn(b"200 OK", _raw_http(gport, b"GET /api/session/ses_coder_reused HTTP/1.1\r\nHost: x\r\n\r\n"))
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_coder_reused/command", {"name": "code", "text": "cb-1"})))

        # 4. auto-name-full analyst perms (single paper raw.md + 4 trailing read denies) accepted; missing trailing denies rejected
        auto_full_perms = [
            {"action": "*", "resource": "*", "effect": "deny"},
            {"action": "read", "resource": "sources/papers/src-abc123/raw.md", "effect": "allow"},
            {"action": "read", "resource": ".*", "effect": "deny"},
            {"action": "read", "resource": "*/.*", "effect": "deny"},
            {"action": "read", "resource": "*.env*", "effect": "deny"},
            {"action": "read", "resource": "sources/manuscripts/*", "effect": "deny"},
        ]
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session", {"agent": "analyst", "permissions": auto_full_perms})))
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_an_full/prompt", {"text": "check metadata"})))
        self.assertRegex(_raw_http(gport, post("/api/session", {"agent": "analyst", "permissions": auto_full_perms[:2]})), rb"^HTTP/1\.1 403 ")

    def test_gate_analyst_readonly_analyst_propose_and_manuscript_chat_tools(self):
        class MockOC(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def _reply(self):
                n = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(n) if n else b""
                if self.command == "POST" and self.path == "/api/session":
                    req_j = json.loads(body or b"{}")
                    ag = req_j.get("agent", "build")
                    sid_map = {"analyst": "ses_an_ro", "analyst-propose": "ses_an_prop", "manuscript-chat": "ses_ms_chat"}
                    out = json.dumps({"data": {"id": sid_map.get(ag, "ses_other")}}).encode()
                elif self.command == "GET" and self.path == "/api/session/ses_ap_reused":
                    out = json.dumps({
                        "data": {
                            "id": "ses_ap_reused",
                            "agent": "analyst-propose",
                            "permissions": [
                                {"action": "*", "resource": "*", "effect": "deny"},
                                {"action": "skill", "resource": "lit-ask", "effect": "allow"},
                                {"action": "skill", "resource": "lit-propose-synthesis", "effect": "allow"},
                                {"action": "skill", "resource": "lit-propose-compare", "effect": "allow"},
                                {"action": "skill", "resource": "lit-propose-clusters", "effect": "allow"},
                                {"action": "skill", "resource": "lit-propose-summary", "effect": "allow"},
                                {"action": "litkit_k_add", "resource": "*", "effect": "allow"},
                            ],
                        }
                    }).encode()
                else:
                    out = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            do_GET = do_POST = _reply

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockOC)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown); self.addCleanup(srv.server_close)
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        gsrv = socket.create_server(("127.0.0.1", 0))
        gport = gsrv.getsockname()[1]
        self.addCleanup(gsrv.close)
        threading.Thread(target=gate["serve"], args=(gport, "127.0.0.1", srv.server_port, "opencode", gsrv), daemon=True).start()

        def post(path, obj):
            payload = json.dumps(obj).encode()
            return f"POST {path} HTTP/1.1\r\nHost: x\r\nContent-Length: {len(payload)}\r\n\r\n".encode() + payload

        deny_all = [{"action": "*", "resource": "*", "effect": "deny"}]
        # 1. analyst is strictly read-only: rejects Synth propose skills, lit-* wildcard, and any SYNTH_PROPOSAL_TOOLS
        an_ro_perms = [
            *deny_all,
            {"action": "skill", "resource": "lit-ask", "effect": "allow"},
            {"action": "litkit_search", "resource": "*", "effect": "allow"},
            {"action": "litkit_note_read", "resource": "*", "effect": "allow"},
            {"action": "litkit_code_read", "resource": "*", "effect": "allow"},
        ]
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session", {"agent": "analyst", "permissions": an_ro_perms})))
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_an_ro/prompt", {"text": "question"})))
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_an_ro/command", {"name": "query", "text": "test"})))
        self.assertRegex(_raw_http(gport, post("/api/session", {"agent": "analyst", "permissions": [*an_ro_perms, {"action": "skill", "resource": "lit-propose-synthesis", "effect": "allow"}]})), rb"^HTTP/1\.1 403 ")
        self.assertRegex(_raw_http(gport, post("/api/session", {"agent": "analyst", "permissions": [*an_ro_perms, {"action": "skill", "resource": "lit-*", "effect": "allow"}]})), rb"^HTTP/1\.1 403 ")
        self.assertRegex(_raw_http(gport, post("/api/session", {"agent": "analyst", "permissions": [*an_ro_perms, {"action": "litkit_propose", "resource": "*", "effect": "allow"}]})), rb"^HTTP/1\.1 403 ")
        self.assertRegex(_raw_http(gport, post("/api/session", {"agent": "analyst", "permissions": [*an_ro_perms, {"action": "litkit_k_add", "resource": "*", "effect": "allow"}]})), rb"^HTTP/1\.1 403 ")

        # 2. analyst-propose allows SYNTH_SKILLS + SYNTH_PROPOSAL_TOOLS for /prompt, rejects /command & non-Synth tools
        synth_skill_rules = [
            {"action": "skill", "resource": sk, "effect": "allow"}
            for sk in ("lit-ask", "lit-propose-synthesis", "lit-propose-compare", "lit-propose-clusters", "lit-propose-summary")
        ]
        ap_perms = [
            *deny_all,
            *synth_skill_rules,
            {"action": "litkit_search", "resource": "*", "effect": "allow"},
            {"action": "litkit_k_add", "resource": "*", "effect": "allow"},
            {"action": "litkit_propose", "resource": "*", "effect": "allow"},
        ]
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session", {"agent": "analyst-propose", "permissions": ap_perms})))
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_an_prop/prompt", {"text": "propose synth"})))
        self.assertRegex(_raw_http(gport, post("/api/session/ses_an_prop/command", {"name": "query", "text": "no"})), rb"^HTTP/1\.1 403 ")
        # Interactive chat agents (analyst-propose, litdesk-chat, manuscript-chat) may omit session permissions so
        # immutable agent .md files govern permissions without clobbering visualizer child sessions; read-only analyst still requires them.
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session", {"agent": "analyst-propose"})))
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_an_prop/prompt", {"text": "agent-defined perms"})))
        self.assertRegex(_raw_http(gport, post("/api/session/ses_an_prop/command", {"name": "query", "text": "no"})), rb"^HTTP/1\.1 403 ")
        self.assertRegex(_raw_http(gport, post("/api/session", {"agent": "analyst"})), rb"^HTTP/1\.1 403 ")
        # Proposal tools without full SYNTH_PROPOSE_SKILLS (none or partial subset) rejected
        self.assertRegex(_raw_http(gport, post("/api/session", {"agent": "analyst-propose", "permissions": [*deny_all, {"action": "litkit_k_add", "resource": "*", "effect": "allow"}]})), rb"^HTTP/1\.1 403 ")
        self.assertRegex(
            _raw_http(gport, post("/api/session", {"agent": "analyst-propose", "permissions": [
                *deny_all,
                {"action": "skill", "resource": "lit-ask", "effect": "allow"},
                {"action": "skill", "resource": "lit-propose-summary", "effect": "allow"},
                {"action": "litkit_k_add", "resource": "*", "effect": "allow"},
            ]})),
            rb"^HTTP/1\.1 403 ",
        )
        # Non-Synth proposal tool (litkit_quote) rejected on analyst-propose
        self.assertRegex(_raw_http(gport, post("/api/session", {"agent": "analyst-propose", "permissions": [*ap_perms, {"action": "litkit_quote", "resource": "*", "effect": "allow"}]})), rb"^HTTP/1\.1 403 ")
        # GET /api/session/ses_ap_reused re-registers analyst-propose for /prompt
        self.assertIn(b"200 OK", _raw_http(gport, b"GET /api/session/ses_ap_reused HTTP/1.1\r\nHost: x\r\n\r\n"))
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session/ses_ap_reused/prompt", {"text": "resume"})))

        # 3. manuscript-chat allows only lit-manuscript-chat and rejects batch/retired skills, CODE_READ_TOOLS, and note tools
        ms_ok = [
            *deny_all,
            {"action": "skill", "resource": "lit-manuscript-chat", "effect": "allow"},
            {"action": "litkit_source_read", "resource": "*", "effect": "allow"},
            {"action": "litkit_eval_read", "resource": "*", "effect": "allow"},
            {"action": "litkit_manuscript_grep", "resource": "*", "effect": "allow"},
        ]
        self.assertIn(b"200 OK", _raw_http(gport, post("/api/session", {"agent": "manuscript-chat", "permissions": ms_ok})))
        for bad_skill in ("lit-verify-manuscript", "lit-verify"):
            self.assertRegex(
                _raw_http(gport, post("/api/session", {"agent": "manuscript-chat", "permissions": [*deny_all, {"action": "skill", "resource": bad_skill, "effect": "allow"}, {"action": "litkit_source_read", "resource": "*", "effect": "allow"}]})),
                rb"^HTTP/1\.1 403 ",
                bad_skill,
            )
        ms_read = [{"action": "read", "resource": r, "effect": e} for r, e in (("sources/manuscripts/*", "allow"), (".*", "deny"), ("*/.*", "deny"), ("*.env*", "deny"))]
        self.assertRegex(_raw_http(gport, post("/api/session", {"agent": "manuscript-chat", "permissions": [*ms_ok, *ms_read]})), rb"^HTTP/1\.1 403 ")
        for bad_tool in ("litkit_code_read", "litkit_note_read"):
            self.assertRegex(
                _raw_http(gport, post("/api/session", {"agent": "manuscript-chat", "permissions": [*ms_ok, {"action": bad_tool, "resource": "*", "effect": "allow"}]})),
                rb"^HTTP/1\.1 403 ",
                bad_tool,
            )


@unittest.skipUnless(os.environ.get("LITKIT_REAL_DOCKER") == "1", "opt-in: set LITKIT_REAL_DOCKER=1 on a Docker host")
class RealDocker(unittest.TestCase):
    """End-to-end checks against real litkit-docker + litkit-gate containers (no external hosts)."""

    @classmethod
    def setUpClass(cls) -> None:
        import http.cookiejar
        import urllib.request

        cls._tmp = tempfile.TemporaryDirectory()
        cls.tmp_path = Path(cls._tmp.name)
        cls.vault = cls.tmp_path / "vault"
        cls.state_dir = cls.tmp_path / "state"
        cls.vault.mkdir()
        cls.state_dir.mkdir()
        cls.port = 18765
        cls.mcp_port = 18766
        cls.agent_token = "real-docker-e2e-agent-token-0123456789"
        cls.oc_password = "real-docker-e2e-opencode-pw-0123456789"
        cls.env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": os.environ.get("HOME", str(cls.tmp_path)),
            "LITKIT_WORKSPACE": str(cls.vault),
            "LITKIT_VAULT": str(cls.vault),
            "LITKIT_STATE_DIR": str(cls.state_dir),
            "LITKIT_PORT": str(cls.port),
            "LITKIT_MCP_PORT": str(cls.mcp_port),
            "LITKIT_AGENT_TOKEN": cls.agent_token,
            "OPENCODE_SERVER_PASSWORD": cls.oc_password,
            "OPENCODE_SERVER_USERNAME": "opencode",
            "LITKIT_ENV": str(cls.tmp_path / "empty.env"),
        }
        (cls.tmp_path / "empty.env").write_text("", encoding="utf-8")

        up = subprocess.run(
            ["/bin/sh", str(ROOT / "bin/litkit-docker"), "up", "--no-docling"],
            env=cls.env,
            capture_output=True,
            text=True,
            timeout=300,
        )
        if up.returncode != 0:
            raise RuntimeError(f"bin/litkit-docker up failed ({up.returncode}):\n{up.stdout}\n{up.stderr}")
        m = re.search(r"http://127\.0\.0\.1:(\d+)/\?token=([A-Za-z0-9_-]+)", up.stdout)
        if not m:
            raise RuntimeError(f"startup URL not found in litkit-docker output:\n{up.stdout}\n{up.stderr}")
        cls.base_url = f"http://127.0.0.1:{m.group(1)}"
        cls.human_token = m.group(2)

        cls.jar = http.cookiejar.CookieJar()
        cls.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cls.jar))
        with cls.opener.open(f"{cls.base_url}/?token={cls.human_token}", timeout=10) as r:
            cls._boot_html = r.read().decode("utf-8", errors="replace")
            cls._boot_headers = dict(r.headers.items())

    @classmethod
    def tearDownClass(cls) -> None:
        subprocess.run(
            ["/bin/sh", str(ROOT / "bin/litkit-docker"), "stop"],
            env=getattr(cls, "env", os.environ),
            capture_output=True,
            text=True,
            timeout=60,
        )
        subprocess.run(["docker", "rm", "-f", "litkit-gate", "litkit-docker"], capture_output=True, text=True, timeout=30)
        if hasattr(cls, "_tmp"):
            cls._tmp.cleanup()

    def test_internal_network_has_no_default_route(self):
        probe = """from pathlib import Path
routes = Path('/proc/net/route').read_text().splitlines()[1:]
assert all(row.split()[1] != '00000000' for row in routes), routes
ipv6 = Path('/proc/net/ipv6_route')
if ipv6.exists():
    for row in ipv6.read_text().splitlines():
        dest, prefix, *_, iface = row.split()
        assert iface == 'lo' or int(dest, 16) or prefix != '00', row
"""
        res = subprocess.run(["docker", "exec", "litkit-docker", "/usr/bin/python3", "-I", "-S", "-c", probe],
                             capture_output=True, text=True, timeout=30)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)

    def test_internal_network_blocks_external_egress(self):
        probe = """import errno, socket
s = socket.socket()
s.settimeout(1.0)
try:
    s.connect(("192.0.2.1", 80))
    raise AssertionError("connected to external IP")
except OSError as e:
    assert e.errno in (errno.ENETUNREACH, errno.EHOSTUNREACH, errno.EACCES), e
finally:
    s.close()
"""
        res = subprocess.run(["docker", "exec", "litkit-docker", "/usr/bin/python3", "-I", "-S", "-c", probe],
                             capture_output=True, text=True, timeout=30)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)

    def test_human_port_health_auth_spa_and_csp_nonce(self):
        import urllib.error
        import urllib.request

        with urllib.request.urlopen(f"{self.base_url}/api/health", timeout=10) as r:
            self.assertEqual(r.status, 200)
            self.assertTrue(json.loads(r.read())["ok"])

        with self.assertRaises(urllib.error.HTTPError) as unauth:
            urllib.request.urlopen(f"{self.base_url}/api/workspace/summary", timeout=10)
        self.assertEqual(unauth.exception.code, 401)
        unauth.exception.close()

        with self.opener.open(f"{self.base_url}/", timeout=10) as r:
            html = r.read().decode("utf-8")
            csp = r.headers.get("Content-Security-Policy", "")
        m = re.search(r'ngCspNonce="([^"]+)"', html)
        self.assertIsNotNone(m, "built SPA index.html missing ngCspNonce")
        self.assertIn(f"'nonce-{m.group(1)}'", csp)
        self.assertNotIn("litkit UI not built yet", html)
        script_m = re.search(r'src="([^"]+\.js)"', html)
        self.assertIsNotNone(script_m, "built Angular JS bundle not referenced in index.html")
        with self.opener.open(f"{self.base_url}/{script_m.group(1).lstrip('/')}", timeout=10) as js_r:
            self.assertEqual(js_r.status, 200)
            self.assertGreater(len(js_r.read()), 1000)

    def test_agent_mcp_port_enforces_token_and_proxies_tools(self):
        import http.client
        from litkit import mcp_proxy

        conn = http.client.HTTPConnection("127.0.0.1", self.mcp_port, timeout=10)
        conn.request("GET", "/agent-mcp/tools")
        self.assertEqual(conn.getresponse().status, 401)
        conn.close()

        conn = http.client.HTTPConnection("127.0.0.1", self.mcp_port, timeout=10)
        conn.request("GET", "/agent-mcp/tools", headers={"X-Agent-Token": "wrong-token"})
        self.assertEqual(conn.getresponse().status, 401)
        conn.close()

        conn = http.client.HTTPConnection("127.0.0.1", self.mcp_port, timeout=10)
        conn.request("GET", "/api/health", headers={"X-Agent-Token": self.agent_token})
        self.assertEqual(conn.getresponse().status, 403)
        conn.close()

        res, err = mcp_proxy.handle_message(
            {"method": "tools/list", "params": {}},
            base_url=f"http://127.0.0.1:{self.mcp_port}",
            token=self.agent_token,
        )
        self.assertIsNone(err)
        tool_names = {t["name"] for t in res["tools"]}
        self.assertIn("k_read", tool_names)
        self.assertIn("quote", tool_names)

    def test_cli_inside_container_via_uds_coherence(self):
        import urllib.request

        # Create a knowledge item through human HTTP API (:8765 via gate)
        req = urllib.request.Request(
            f"{self.base_url}/api/knowledge/items",
            data=json.dumps({"kind": "question", "statement": "Does Docker UDS stay coherent?"}).encode(),
            headers={"Content-Type": "application/json", "X-Litdesk": "1"},
            method="POST",
        )
        with self.opener.open(req, timeout=10) as r:
            created = json.loads(r.read())
        item_id = created["id"]

        # Verify CLI inside litkit-docker reads it through /tmp/litdesk-cli/sock
        cli_list = subprocess.run(
            ["/bin/sh", str(ROOT / "bin/litkit-docker"), "litkit", "k", "list"],
            env=self.env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(cli_list.returncode, 0, cli_list.stderr)
        items = json.loads(cli_list.stdout)
        self.assertTrue(any(it["id"] == item_id for it in items), items)

        # Ingest a transcript inside the mounted workspace via CLI UDS and confirm visible over HTTP
        tx_path = self.vault / "inbox" / "docker-interview.txt"
        tx_path.write_text("Participant confirmed container UDS coherence works end to end.\n", encoding="utf-8")
        cli_ing = subprocess.run(
            ["/bin/sh", str(ROOT / "bin/litkit-docker"), "litkit", "ingest", str(tx_path), "--kind", "transcript", "--title", "Docker Interview"],
            env=self.env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(cli_ing.returncode, 0, cli_ing.stderr)
        with self.opener.open(f"{self.base_url}/api/sources", timeout=10) as r:
            srcs = json.loads(r.read())
        self.assertTrue(any(s["title"] == "Docker Interview" for s in srcs), srcs)

    def test_container_runtime_hardening_invariants(self):
        probe = """import os, shutil
assert os.geteuid() != 0, "litkit-docker must not run as root"
for secret in ("OPENCODE_SERVER_PASSWORD", "LITKIT_AGENT_TOKEN"):
    assert secret not in os.environ, f"{secret} leaked into litkit-docker env"
for forbidden in ("node", "npm", "npx", "git", "curl", "wget"):
    assert shutil.which(forbidden) is None, f"forbidden binary present: {forbidden}"
try:
    with open("/app/.ro-probe", "w") as f:
        f.write("bad")
    raise AssertionError("/app was writable!")
except OSError:
    pass
"""
        res = subprocess.run(
            ["docker", "exec", "litkit-docker", "/usr/bin/python3", "-I", "-S", "-c", probe],
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)


if __name__ == "__main__":
    unittest.main()

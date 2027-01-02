"""Tiny container-internal Unix domain socket bridge (/tmp/litdesk-cli/sock, 0700 dir) for CLI coherence."""
from __future__ import annotations

import json
import os
import socket
import socketserver
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

CLI_SOCK_DIR = Path("/tmp/litdesk-cli")
CLI_SOCK_PATH = CLI_SOCK_DIR / "sock"
MAX_FRAME = 2 * 1024 * 1024
MAX_RESPONSE = 64 * 1024 * 1024
READ_TIMEOUT = 10.0
WRITE_TIMEOUT = 30.0


class _ThreadingUnixServer(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    allow_reuse_address = True


class _Handler(socketserver.StreamRequestHandler):
    def _send(self, payload: bytes) -> None:
        try:
            self.connection.settimeout(WRITE_TIMEOUT)
            self.wfile.write(payload)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
            return

    def handle(self) -> None:
        self.connection.settimeout(getattr(self.server, "read_timeout", READ_TIMEOUT))
        try:
            raw = self.rfile.readline(MAX_FRAME + 1)
        except (TimeoutError, ConnectionResetError, BrokenPipeError, OSError):
            return
        self.connection.settimeout(None)
        if not raw:
            return
        if len(raw) > MAX_FRAME:
            self._send(b'{"exit":1,"stdout":"","stderr":"frame too large"}\n')
            return
        try:
            req = json.loads(raw.decode("utf-8"))
            if not isinstance(req, dict):
                raise ValueError("request must be a JSON object")
            argv = req.get("argv")
            if argv is None:
                argv = []
            stdin = req.get("stdin")
            if stdin is None:
                stdin = ""
            if not isinstance(argv, list) or not all(isinstance(a, str) for a in argv) or not isinstance(stdin, str):
                raise ValueError("invalid argv or stdin")
            resp = self.server.dispatch_fn(argv, stdin)  # type: ignore[attr-defined]
        except Exception as e:  # noqa: BLE001
            resp = {"exit": 1, "stdout": "", "stderr": str(e)}
        self._send((json.dumps(resp, ensure_ascii=False) + "\n").encode("utf-8"))


class CLISocketServer:
    """Runs a 0700-confined ThreadingUnixStreamServer dispatching CLI commands against the live Workspace."""

    def __init__(
        self,
        dispatch_fn: Callable[[list[str], str], dict[str, Any]],
        sock_path: Path = CLI_SOCK_PATH,
        *,
        read_timeout: float = READ_TIMEOUT,
    ) -> None:
        self.sock_path = sock_path
        self._dispatch = dispatch_fn
        self._read_timeout = read_timeout
        self._server: _ThreadingUnixServer | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self.sock_path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(self.sock_path.parent, 0o700)
        self.sock_path.unlink(missing_ok=True)
        srv = _ThreadingUnixServer(str(self.sock_path), _Handler)
        srv.dispatch_fn = self._dispatch  # type: ignore[attr-defined]
        srv.read_timeout = self._read_timeout  # type: ignore[attr-defined]
        os.chmod(self.sock_path, 0o600)
        self._server = srv
        self._thread = threading.Thread(target=srv.serve_forever, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        self.sock_path.unlink(missing_ok=True)


def call_cli_socket(
    argv: list[str],
    stdin: str = "",
    sock_path: Path = CLI_SOCK_PATH,
    *,
    connect_timeout: float = 10.0,
) -> dict[str, Any] | None:
    """Proxy a CLI invocation to a running litdesk instance; returns None if no server is listening."""
    if not sock_path.exists():
        return None
    payload = (json.dumps({"argv": argv, "stdin": stdin}, ensure_ascii=False) + "\n").encode("utf-8")
    if len(payload) > MAX_FRAME:
        return {"exit": 1, "stdout": "", "stderr": "frame too large"}
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(connect_timeout)
            s.connect(str(sock_path))
            s.settimeout(None)
            s.sendall(payload)
            s.shutdown(socket.SHUT_WR)
            chunks: list[bytes] = []
            total = 0
            while data := s.recv(65536):
                total += len(data)
                if total > MAX_RESPONSE:
                    return {"exit": 1, "stdout": "", "stderr": "CLI socket response exceeds maximum size"}
                chunks.append(data)
            return json.loads(b"".join(chunks).decode("utf-8"))
    except (FileNotFoundError, ConnectionRefusedError):
        return None
    except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError, json.JSONDecodeError) as e:
        return {"exit": 1, "stdout": "", "stderr": f"CLI socket error: {e}"}

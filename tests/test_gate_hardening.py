"""Regression tests for docker/gate.py hardening: SSE disconnect cleanup, form DELETE ellipsis, TCP half-close & accept resilience."""
from __future__ import annotations

import errno
import http.server
import runpy
import socket
import struct
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _raw_http(port: int, req_bytes: bytes) -> bytes:
    with socket.create_connection(("127.0.0.1", port), 2) as c:
        c.settimeout(3.0)
        c.sendall(req_bytes)
        out = b""
        while chunk := c.recv(4096):
            out += chunk
        return out


class TestGateHardening(unittest.TestCase):
    def test_sse_idle_client_disconnect_releases_slot_and_closes_upstream(self) -> None:
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        g = gate["serve"].__globals__
        g["MAX_SSE_CONN"] = 1
        release_upstream = threading.Event()
        upstream_opened = threading.Semaphore(0)
        upstream_closed = threading.Event()
        conn_count = [0]

        srv = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(srv.close)
        self.addCleanup(release_upstream.set)

        def mock_sse_upstream() -> None:
            while not release_upstream.is_set():
                try:
                    srv.settimeout(0.2)
                    conn, _ = srv.accept()
                except TimeoutError:
                    continue
                except OSError:
                    break
                idx = conn_count[0]
                conn_count[0] += 1

                def handle_one(c: socket.socket, n: int) -> None:
                    try:
                        c.settimeout(2.0)
                        c.recv(4096)
                        c.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n: ok\n\n")
                        upstream_opened.release()
                        # Upstream stays completely silent until client/gate closes it or test ends
                        c.settimeout(0.1)
                        while not release_upstream.is_set():
                            try:
                                if c.recv(64) == b"":
                                    break
                            except TimeoutError:
                                continue
                            except OSError:
                                break
                    finally:
                        c.close()
                        if n == 0:
                            upstream_closed.set()

                threading.Thread(target=handle_one, args=(conn, idx), daemon=True).start()

        threading.Thread(target=mock_sse_upstream, daemon=True).start()
        gsrv = socket.create_server(("127.0.0.1", 0))
        gport = gsrv.getsockname()[1]
        self.addCleanup(gsrv.close)
        threading.Thread(target=gate["serve"], args=(gport, "127.0.0.1", srv.getsockname()[1], "opencode", gsrv), daemon=True).start()

        # Connect first SSE client, read initial keepalive, then disconnect while upstream is idle
        c1 = socket.create_connection(("127.0.0.1", gport), 2)
        c1.settimeout(2.0)
        c1.sendall(b"GET /api/event HTTP/1.1\r\nHost: x\r\n\r\n")
        self.assertTrue(upstream_opened.acquire(timeout=2.0))
        initial = c1.recv(4096)
        self.assertIn(b"200 OK", initial)
        c1.close()

        # Gate must promptly notice client disconnect, close upstream, and release sse_sem
        self.assertTrue(upstream_closed.wait(timeout=1.5), "gate leaked upstream SSE socket on idle client disconnect")

        # Second SSE client must immediately acquire the sole sse_sem slot (200 OK, not 503)
        c2 = socket.create_connection(("127.0.0.1", gport), 2)
        self.addCleanup(c2.close)
        c2.settimeout(2.0)
        c2.sendall(b"GET /api/event HTTP/1.1\r\nHost: x\r\n\r\n")
        resp2 = c2.recv(4096)
        self.assertIn(b"200 OK", resp2, f"expected 200 OK after idle client disconnect, got {resp2!r}")

    def test_delete_form_allows_ellipsis_in_message_while_blocking_sid_traversal(self) -> None:
        seen: list[tuple[str, str]] = []

        class MockOC(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a) -> None:
                pass

            def do_DELETE(self) -> None:
                seen.append((self.command, self.path))
                out = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def do_POST(self) -> None:
                n = int(self.headers.get("Content-Length") or 0)
                if n:
                    self.rfile.read(n)
                self.do_DELETE()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockOC)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)

        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        gsrv = socket.create_server(("127.0.0.1", 0))
        gport = gsrv.getsockname()[1]
        self.addCleanup(gsrv.close)
        threading.Thread(target=gate["serve"], args=(gport, "127.0.0.1", srv.server_port, "opencode", gsrv), daemon=True).start()

        # Ellipsis / double-dot in query message must be allowed (200 OK)
        for msg in ("Thinking...", "Wait..more", "Dismissed%20..."):
            resp = _raw_http(gport, f"DELETE /api/session/ses_123/form/frm_abc1?message={msg} HTTP/1.1\r\nHost: x\r\n\r\n".encode())
            self.assertIn(b"200 OK", resp, msg)
        self.assertEqual(len(seen), 3)

        # Path traversal (.. in sid) must still be blocked (403 Forbidden)
        for bad_path in (
            "/api/session/ses..evil/form/frm_abc1?message=ok",
            "/api/session/..evil/form/frm_abc1",
        ):
            resp = _raw_http(gport, f"DELETE {bad_path} HTTP/1.1\r\nHost: x\r\n\r\n".encode())
            self.assertRegex(resp, rb"^HTTP/1\.1 403 ", bad_path)

        # Second {SID} lookahead on POST /api/session/{SID}/permission/{SID}/reply: valid passes, `..` is 403
        reply_body = b'{"decision":"once"}'
        ok_perm = _raw_http(
            gport,
            f"POST /api/session/ses_1/permission/per_2/reply HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: {len(reply_body)}\r\n\r\n".encode()
            + reply_body,
        )
        self.assertIn(b"200 OK", ok_perm)
        bad_perm = _raw_http(
            gport,
            f"POST /api/session/ses_1/permission/per..2/reply HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: {len(reply_body)}\r\n\r\n".encode()
            + reply_body,
        )
        self.assertRegex(bad_perm, rb"^HTTP/1\.1 403 ")
        self.assertEqual(len(seen), 4)

    def test_raw_tcp_half_close_preserves_inflight_response_and_timeout_has_no_race(self) -> None:
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))

        # 1) Half-close: client sends request + SHUT_WR; upstream reads until EOF, delays, then writes full response.
        up = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(up.close)

        def half_close_server() -> None:
            try:
                c, _ = up.accept()
            except OSError:
                return
            with c:
                req = bytearray()
                while chunk := c.recv(4096):
                    req += chunk
                time.sleep(0.08)
                c.sendall(b"REPLY:" + bytes(req))

        threading.Thread(target=half_close_server, daemon=True).start()
        gsrv = socket.create_server(("127.0.0.1", 0))
        gport = gsrv.getsockname()[1]
        self.addCleanup(gsrv.close)
        threading.Thread(target=gate["serve"], args=(gport, "127.0.0.1", up.getsockname()[1], "tcp", gsrv), daemon=True).start()

        with socket.create_connection(("127.0.0.1", gport), 2) as c:
            c.settimeout(2.0)
            c.sendall(b"half-close-payload")
            c.shutdown(socket.SHUT_WR)
            reply = bytearray()
            while chunk := c.recv(4096):
                reply += chunk
        self.assertEqual(bytes(reply), b"REPLY:half-close-payload")

        # 2) Timeout setup: relay() sets step timeout (min(30, idle)) on both sockets without racing dst.settimeout(idle).
        a, b = socket.socketpair()
        c_sock, d_sock = socket.socketpair()
        self.addCleanup(a.close)
        self.addCleanup(b.close)
        self.addCleanup(c_sock.close)
        self.addCleanup(d_sock.close)
        seen_timeouts: dict[str, list[float | None]] = {"client": [], "upstream": []}

        class SpySock:
            def __init__(self, inner: socket.socket, label: str) -> None:
                self._inner = inner
                self._label = label

            def settimeout(self, val: float | None) -> None:
                seen_timeouts[self._label].append(val)
                self._inner.settimeout(val)

            def __getattr__(self, name: str):
                return getattr(self._inner, name)

        t = threading.Thread(target=gate["relay"], args=(SpySock(a, "client"), SpySock(c_sock, "upstream"), 120.0), daemon=True)
        t.start()
        b.sendall(b"ping")
        self.assertEqual(d_sock.recv(16), b"ping")
        b.close()
        d_sock.close()
        t.join(timeout=2.0)
        self.assertFalse(t.is_alive())
        # Neither socket should ever be set to idle (120.0) by the opposite pipe thread
        self.assertNotIn(120.0, seen_timeouts["client"])
        self.assertNotIn(120.0, seen_timeouts["upstream"])
        self.assertIn(30.0, seen_timeouts["client"])
        self.assertIn(30.0, seen_timeouts["upstream"])

    def test_serve_survives_transient_accept_oserror(self) -> None:
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        up = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(up.close)

        def echo_one() -> None:
            try:
                c, _ = up.accept()
                with c:
                    c.sendall(b"ok:" + c.recv(64))
            except OSError:
                pass

        threading.Thread(target=echo_one, daemon=True).start()

        real_srv = socket.create_server(("127.0.0.1", 0))
        gport = real_srv.getsockname()[1]
        self.addCleanup(real_srv.close)
        fault_injected = [False]

        class FlakyServer:
            def accept(self):
                if not fault_injected[0]:
                    fault_injected[0] = True
                    raise OSError(errno.ECONNABORTED, "Software caused connection abort")
                return real_srv.accept()

            def fileno(self) -> int:
                return real_srv.fileno()

        th = threading.Thread(target=gate["serve"], args=(gport, "127.0.0.1", up.getsockname()[1], "tcp", FlakyServer()), daemon=True)
        th.start()
        time.sleep(0.12)
        self.assertTrue(th.is_alive(), "serve() thread died on transient ECONNABORTED from accept()")
        with socket.create_connection(("127.0.0.1", gport), 2) as c:
            c.settimeout(2.0)
            c.sendall(b"hi")
            self.assertEqual(c.recv(64), b"ok:hi")

    def test_read_http_connection_reset_closes_client_without_thread_exception(self) -> None:
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        thread_errors: list[threading.ExceptHookArgs] = []
        orig_hook = threading.excepthook
        threading.excepthook = thread_errors.append
        self.addCleanup(setattr, threading, "excepthook", orig_hook)

        # 1) Real TCP RST (SO_LINGER 1,0) mid-header and mid-body against live opencode gate
        gsrv = socket.create_server(("127.0.0.1", 0))
        gport = gsrv.getsockname()[1]
        self.addCleanup(gsrv.close)
        threading.Thread(target=gate["serve"], args=(gport, "127.0.0.1", 1, "opencode", gsrv), daemon=True).start()

        for partial in (
            b"GET /api/session HTTP/1.1\r\nHo",
            b"POST /api/session HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{\"a\":",
        ):
            c = socket.create_connection(("127.0.0.1", gport), 2)
            c.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
            c.sendall(partial)
            time.sleep(0.05)
            c.close()

        time.sleep(0.1)
        # Gate stays responsive and recorded zero unhandled thread exceptions
        resp = _raw_http(gport, b"GET /api/disallowed HTTP/1.1\r\nHost: x\r\n\r\n")
        self.assertRegex(resp, rb"^HTTP/1\.1 403 ")
        self.assertEqual(thread_errors, [], f"unexpected worker thread exceptions: {thread_errors!r}")

        # 2) Deterministic spy socket raising ConnectionResetError mid-header and mid-body
        class ResetSpySock:
            def __init__(self, chunks: list[bytes]) -> None:
                self._chunks = list(chunks)
                self.closed = False

            def settimeout(self, _t: float | None) -> None:
                pass

            def recv(self, _n: int) -> bytes:
                if self._chunks:
                    return self._chunks.pop(0)
                raise ConnectionResetError(errno.ECONNRESET, "Connection reset by peer")

            def sendall(self, _data: bytes) -> None:
                raise BrokenPipeError(errno.EPIPE, "Broken pipe")

            def close(self) -> None:
                self.closed = True

        for chunks in (
            [],
            [b"POST /api/session HTTP/1.1\r\nHost: x\r\nContent-Length: 50\r\n\r\n{\"a\":"],
        ):
            spy = ResetSpySock(chunks)
            sem = threading.Semaphore(1)
            self.assertTrue(sem.acquire(blocking=False))
            t = threading.Thread(target=gate["_handle"], args=(spy, "127.0.0.1", 1, "opencode", sem), daemon=True)
            t.start()
            t.join(timeout=2.0)
            self.assertFalse(t.is_alive())
            self.assertTrue(spy.closed, "client.close() was skipped after ConnectionResetError")
            self.assertTrue(sem.acquire(blocking=False), "semaphore was not released")
        self.assertEqual(thread_errors, [], f"unexpected worker thread exceptions: {thread_errors!r}")

    def test_read_command_allows_newlines_up_to_8192_while_blocking_metachars_and_other_cmds(self) -> None:
        import json

        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        gate["_allow_prompt_sid"]("ses_read_cmd", False, "build", False)

        # /read accepts newlines and lengths up to 8192
        multiline_ok = "src-1 --full\n\n<custom-claim-types>\n- custom:design-rule (Design Rule): Actionable rule\n</custom-claim-types>"
        out, _ = gate["_opencode_body"](
            "POST",
            "/api/session/ses_read_cmd/command",
            json.dumps({"name": "read", "text": multiline_ok}).encode(),
        )
        self.assertEqual(json.loads(out)["text"], multiline_ok)

        exact_max = "a" * 8192
        gate["_opencode_body"](
            "POST",
            "/api/session/ses_read_cmd/command",
            json.dumps({"name": "read", "text": exact_max}).encode(),
        )

        # /read rejects > 8192 and still blocks command metachars & non-newline control chars
        for bad_text in (
            "a" * 8193,
            "src-1 `id`",
            "src-1 !bang",
            "src-1 $HOME",
            "src-1 @file",
            "src-1\r\nline2",
            "src-1\x00null",
            "src-1\ttab",
            "src-1\x7fdel",
        ):
            with self.assertRaises(ValueError, msg=f"/read should reject {bad_text!r}"):
                gate["_opencode_body"](
                    "POST",
                    "/api/session/ses_read_cmd/command",
                    json.dumps({"name": "read", "text": bad_text}).encode(),
                )

        # Non-read commands keep strict 500-char cap and block newlines
        gate["_opencode_body"](
            "POST",
            "/api/session/ses_read_cmd/command",
            json.dumps({"name": "propose", "text": "x" * 500}).encode(),
        )
        for bad_other in ("line1\nline2", "x" * 501):
            with self.assertRaises(ValueError, msg=f"/propose should reject {bad_other!r}"):
                gate["_opencode_body"](
                    "POST",
                    "/api/session/ses_read_cmd/command",
                    json.dumps({"name": "propose", "text": bad_other}).encode(),
                )

    def test_compare_set_removed_from_reader_proposal_tools_but_enforced_for_synth(self) -> None:
        gate = runpy.run_path(str(ROOT / "docker/gate.py"))
        self.assertNotIn("compare_set", gate["PROPOSAL_TOOLS"])
        self.assertIn("compare_set", gate["SYNTH_PROPOSAL_TOOLS"])
        self.assertIn("compare_set", gate["_ALL_PROPOSE_TOOLS"])
        self.assertNotIn("compare_show", gate["_ALL_PROPOSE_TOOLS"])

        # litdesk-chat cannot be granted compare_set even with all reader skills
        reader_rules = [
            {"action": "*", "resource": "*", "effect": "deny"},
            *({"action": "skill", "resource": sk, "effect": "allow"} for sk in sorted(gate["READER_SKILLS"])),
            {"action": "litkit_compare_set", "resource": "*", "effect": "allow"},
        ]
        self.assertFalse(gate["_session"]({"agent": "litdesk-chat", "permissions": reader_rules}))

        # analyst-propose still requires full SYNTH_PROPOSE_SKILLS when granting compare_set
        synth_base = [
            {"action": "*", "resource": "*", "effect": "deny"},
            {"action": "skill", "resource": "lit-ask", "effect": "allow"},
            {"action": "litkit_compare_set", "resource": "*", "effect": "allow"},
        ]
        self.assertFalse(gate["_session"]({"agent": "analyst-propose", "permissions": synth_base}))
        synth_full = [
            *synth_base,
            *({"action": "skill", "resource": sk, "effect": "allow"} for sk in sorted(gate["SYNTH_PROPOSE_SKILLS"])),
        ]
        self.assertTrue(gate["_session"]({"agent": "analyst-propose", "permissions": synth_full}))


if __name__ == "__main__":
    unittest.main()

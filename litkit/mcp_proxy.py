"""Stdlib-only stdio JSON-RPC 2.0 MCP proxy running inside sbx (system python3, zero venv).

Forwards tools/list and tools/call to litkit-gate's agent-mcp listener using LITKIT_AGENT_TOKEN
and injects OpenCode's `_meta["ai.opencode/sessionID"]` into `X-OpenCode-Session`.
"""
from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

PROTOCOL_VERSION = "2024-11-05"
MAX_LINE = 4 * 1024 * 1024
RESULT_CAP = 40_000
TIMEOUT = 600
_LOCAL_MCP_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "host.docker.internal"})
_SID_RE = re.compile(r"\A(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}\Z")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]+")


def _format_permission_denied(err_text: str) -> str:
    clean = err_text.strip() or "access blocked"
    if clean.lower().startswith("permission denied"):
        return clean
    return f"Permission denied: {clean}"


def _log_permission_denied(*, code: int, tool: str, session_id: str | None, err_text: str) -> None:
    clean_tool = _CTRL_RE.sub(" ", tool).strip()[:120] or "-"
    clean_sid = _CTRL_RE.sub(" ", session_id or "-").strip()[:128] or "-"
    clean_err = _CTRL_RE.sub(" ", err_text).strip()[:400]
    try:
        sys.stderr.write(
            f"litkit mcp: permission denied (HTTP {code}) tool={clean_tool} session={clean_sid}: {clean_err}\n"
        )
        sys.stderr.flush()
    except OSError:
        pass


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        raise urllib.error.HTTPError(req.full_url, code, "redirects disabled", headers, fp)


def _validate_mcp_url(base_url: str) -> str:
    parsed = urllib.parse.urlsplit(base_url)
    host = (parsed.hostname or "").lower()
    if (
        parsed.scheme != "http"
        or host not in _LOCAL_MCP_HOSTS
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
        or "?" in base_url
        or "#" in base_url
    ):
        raise ValueError(f"LITKIT_MCP_URL must target local http:// host ({sorted(_LOCAL_MCP_HOSTS)}), got {base_url!r}")
    return base_url.rstrip("/")


def _parse_json_dict(raw: bytes) -> dict[str, Any]:
    if len(raw) > MAX_LINE:
        return {"ok": False, "error": "upstream response exceeds maximum size"}
    try:
        parsed = json.loads(raw.decode("utf-8", errors="replace"))
    except ValueError:
        return {"ok": False, "error": raw.decode("utf-8", errors="replace")[:400]}
    return parsed if isinstance(parsed, dict) else {"ok": False, "error": "unexpected non-object upstream JSON"}


_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def _http_json(method: str, url: str, token: str, payload: dict[str, Any] | None = None, session_id: str | None = None) -> tuple[int, dict[str, Any]]:
    headers = {"X-Agent-Token": token}
    data: bytes | None = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
    if session_id:
        headers["X-Litkit-Session"] = session_id
        headers["X-OpenCode-Session"] = session_id
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with _OPENER.open(req, timeout=TIMEOUT) as resp:
            raw = resp.read(MAX_LINE + 1)
            if len(raw) > MAX_LINE:
                return 502, {"ok": False, "error": "upstream response exceeds maximum size"}
            return resp.status, _parse_json_dict(raw)
    except urllib.error.HTTPError as e:
        with e:
            return e.code, _parse_json_dict(e.read(MAX_LINE + 1))


def _reply(msg_id: Any, *, result: Any = None, error: dict[str, Any] | None = None) -> None:
    frame: dict[str, Any] = {"jsonrpc": "2.0", "id": msg_id}
    if error is not None:
        frame["error"] = error
    else:
        frame["result"] = result
    sys.stdout.write(json.dumps(frame, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def handle_message(msg: dict[str, Any], *, base_url: str, token: str) -> tuple[Any, dict[str, Any] | None]:
    method = msg.get("method")
    if not isinstance(method, str) or not method:
        return None, {"code": -32600, "message": "invalid request"}
    raw_params = msg.get("params")
    params = raw_params if isinstance(raw_params, dict) else {}
    if method == "initialize":
        return (
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "litkit", "version": "1.0.0"},
            },
            None,
        )
    if method.startswith("notifications/") or method == "ping":
        return {}, None
    if method == "tools/list":
        code, body = _http_json("GET", f"{base_url}/agent-mcp/tools", token)
        if code != 200:
            err_text = str(body.get("error") or f"HTTP {code}")
            if code in (401, 403) or body.get("permission_denied"):
                err_text = _format_permission_denied(err_text)
                _log_permission_denied(code=code, tool="tools/list", session_id=None, err_text=err_text)
            return None, {"code": -32000, "message": err_text}
        return {"tools": body.get("tools", [])}, None
    if method == "tools/call":
        name = str(params.get("name") or "")
        raw_arguments = params.get("arguments")
        if raw_arguments is None:
            arguments: dict[str, Any] = {}
        elif isinstance(raw_arguments, dict):
            arguments = raw_arguments
        else:
            return None, {"code": -32602, "message": "tool arguments must be a JSON object"}
        meta = params.get("_meta") if isinstance(params.get("_meta"), dict) else {}
        raw_sid = (
            meta.get("ai.opencode/sessionID")
            if meta.get("ai.opencode/sessionID") is not None
            else (
                meta.get("litkit/sessionID")
                if meta.get("litkit/sessionID") is not None
                else (os.environ.get("LITKIT_SESSION_ID") or None)
            )
        )
        session_id: str | None = None
        if raw_sid is not None:
            if not isinstance(raw_sid, str) or (raw_sid.strip() and not _SID_RE.match(raw_sid.strip())):
                return None, {"code": -32602, "message": "invalid session ID"}
            session_id = raw_sid.strip() or None
        code, body = _http_json("POST", f"{base_url}/agent-mcp/call", token, {"name": name, "arguments": arguments}, session_id=session_id)
        if code == 200 and body.get("ok"):
            text = json.dumps(body.get("result"), ensure_ascii=False, separators=(",", ":"))
            if len(text) > RESULT_CAP:
                text = text[:RESULT_CAP] + "\n... [truncated]"
            return {"content": [{"type": "text", "text": text}], "isError": False}, None
        err_text = str(body.get("error") or f"HTTP {code}")
        if code in (401, 403) or body.get("permission_denied"):
            err_text = _format_permission_denied(err_text)
            _log_permission_denied(code=code, tool=name, session_id=session_id, err_text=err_text)
        return {"content": [{"type": "text", "text": err_text}], "isError": True}, None
    return None, {"code": -32601, "message": f"method not found: {method}"}


def serve_stdio() -> int:
    try:
        base_url = _validate_mcp_url(os.environ.get("LITKIT_MCP_URL") or "http://host.docker.internal:8766")
    except ValueError as e:
        sys.stderr.write(f"litkit mcp: {e}\n")
        return 2
    token = (os.environ.get("LITKIT_AGENT_TOKEN") or "").strip()
    if not token:
        sys.stderr.write("litkit mcp: LITKIT_AGENT_TOKEN is not set\n")
        return 2
    while True:
        line = sys.stdin.buffer.readline(MAX_LINE + 1)
        if not line:
            return 0
        if len(line) > MAX_LINE:
            while not line.endswith(b"\n"):
                chunk = sys.stdin.buffer.readline(MAX_LINE + 1)
                if not chunk:
                    break
                line = chunk
            _reply(None, error={"code": -32600, "message": "line exceeds MAX_LINE"})
            continue
        raw = line.strip()
        if not raw:
            continue
        try:
            msg = json.loads(raw.decode("utf-8"))
        except ValueError:
            _reply(None, error={"code": -32700, "message": "parse error"})
            continue
        if not isinstance(msg, dict):
            _reply(None, error={"code": -32600, "message": "invalid request"})
            continue
        is_notification = "id" not in msg
        msg_id = msg.get("id")
        try:
            res, err = handle_message(msg, base_url=base_url, token=token)
            if not is_notification:
                _reply(msg_id, result=res, error=err)
        except Exception as e:  # noqa: BLE001
            if not is_notification:
                _reply(msg_id, error={"code": -32603, "message": str(e)})


if __name__ == "__main__":
    raise SystemExit(serve_stdio())

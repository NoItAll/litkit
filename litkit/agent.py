"""OpenCode v2 bridge for litdesk: HTTP client (Docker-to-sandbox routing, `OpenCode.here`); the event Hub is hub.py."""
from __future__ import annotations

import base64
import contextlib
import ipaddress
import json
import math
import os
import re
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from .model_spec import MODEL_RE, model_ref, normalize_model, parse_model_spec, parse_thinking_variant

DEFAULT_URL = os.environ.get("LITDESK_AGENT_URL", "http://127.0.0.1:4096").rstrip("/")
DEFAULT_USERNAME = "opencode"
CGROUP = "/proc/1/cgroup"
DOCKERENV = "/.dockerenv"
HOST = "host.docker.internal"
_KEEP = object()
SID_RE = re.compile(r"\A(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}\Z")
_CTRL_LOG_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]+")
MAX_DISMISS_MSG_CHARS = 400
MAX_DISMISS_MSG_ENCODED = 1200


def _clean_log(val: Any, limit: int = 300) -> str:
    """Strip ASCII/C1 control characters and cap length for structured log fields."""
    txt = _CTRL_LOG_RE.sub(" ", str(val or "")).strip()
    return txt[:limit] if len(txt) > limit else txt


def validate_dismiss_message(msg: str) -> str:
    """Validate a question-dismissal message against character and URL-encoded query caps."""
    if not isinstance(msg, str):
        raise ValueError("dismissal message must be a string")
    if len(msg) > MAX_DISMISS_MSG_CHARS:
        raise ValueError(f"dismissal message cannot exceed {MAX_DISMISS_MSG_CHARS} characters")
    if len(urllib.parse.quote(msg, safe="")) > MAX_DISMISS_MSG_ENCODED:
        raise ValueError(f"dismissal message URL-encoded length cannot exceed {MAX_DISMISS_MSG_ENCODED} bytes")
    return msg


def _sid(v, what="session id"):
    if not isinstance(v, str) or not SID_RE.fullmatch(v) or ".." in v:
        raise ValueError(f"bad {what}: {v!r}")
    return v


class NotSandboxed(Exception):
    """Agent work refused: litdesk is not in its Docker container, or OpenCode not behind it (HTTP 403)."""


class AgentDown(Exception):
    """OpenCode is not reachable; the message says how to start it."""


class AgentHTTPError(RuntimeError):
    """Non-2xx HTTP response from OpenCode, carrying status code and path."""

    def __init__(self, method, path, code, detail):
        super().__init__(f"OpenCode {method} {path}: HTTP {code} {detail}")
        self.method = method
        self.path = path
        self.code = code
        self.detail = detail

    def friendly_message(self):
        return format_agent_error(self)


def format_agent_error(exc):
    """Turn an OpenCode/gate HTTP error into a clean, human-readable sentence (raw details stay in logs)."""
    if not isinstance(exc, AgentHTTPError):
        return str(exc)
    msg, tag = "", ""
    raw = str(exc.detail or "").strip()
    if raw.startswith("{"):
        with contextlib.suppress(ValueError):
            obj = json.loads(raw)
            if isinstance(obj, dict):
                msg = str(obj.get("message") or obj.get("error") or "").strip()
                tag = str(obj.get("_tag") or "").strip()
    if not msg and raw and not raw.startswith("{"):
        msg = " ".join(raw.split())[:200]
    path = str(exc.path or "")
    code = int(exc.code)
    if code == 409 and ("AlreadySettled" in tag or "settled" in msg.lower() or "/form/" in path or "/permission/" in path):
        return "Already answered."
    if code == 404 and ("/form/" in path or "/permission/" in path):
        return "Already answered."
    if code == 404 and ("SessionNotFound" in tag or "/session/" in path):
        return "The agent server no longer knows this session."
    if code in (401, 403):
        return f"The agent server refused the request: {msg}" if msg else "The agent server refused the request."
    if code == 400:
        return f"The agent server rejected the request: {msg}" if msg else "The agent server rejected the request."
    if code == 429:
        return f"The model provider rate-limited the request: {msg}" if msg else "The model provider rate-limited the request."
    if 500 <= code < 600:
        return f"The agent server had an internal error: {msg}" if msg else f"The agent server had an internal error (status {code})."
    return f"The agent server returned an error (status {code}): {msg}" if msg else f"The agent server returned an error (status {code})."


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **kw):
        raise RuntimeError("OpenCode redirect refused")


def _hide_url(url):
    return re.sub(r"(?<=//)[^/\s'\"]+@(?=\S)", "***@", str(url))


def _http_opener():
    op = urllib.request.OpenerDirector()
    for h in (
        urllib.request.ProxyHandler({}),
        urllib.request.UnknownHandler(),
        urllib.request.HTTPHandler(),
        urllib.request.HTTPSHandler(),
        urllib.request.HTTPErrorProcessor(),
        urllib.request.HTTPDefaultErrorHandler(),
        _NoRedirect(),
    ):
        op.add_handler(h)
    return op


def _check_url(url):
    p = urllib.parse.urlsplit(url)
    if (
        p.scheme not in ("http", "https")
        or not p.hostname
        or p.username is not None
        or p.password is not None
        or p.path
        or p.query
        or p.fragment
        or "?" in url
        or "#" in url
        or p.port == 0
    ):
        raise ValueError(f"bad OpenCode URL {_hide_url(url)!r}: expected http(s)://host[:port]")
    return p


def loopback(url):
    """Is the URL's host this machine (127.0.0.0/8, ::1, localhost)?"""
    p = urllib.parse.urlsplit(url)
    host = p.hostname or "" if p.scheme in ("http", "https") else ""
    try:
        return host == "localhost" or ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def sandbox(url):
    """Whether agents may run: litdesk in its Docker container, OpenCode at loopback or host.docker.internal (the sbx
    sandbox behind litkit-gate). {sandbox, loopback, ok, why}."""
    boxed = Path(DOCKERENV).exists()
    p = urllib.parse.urlsplit(url)
    with contextlib.suppress(OSError):
        boxed = boxed or "docker" in Path(CGROUP).read_text(errors="replace")
    local = loopback(url)
    ok = boxed and (local or (p.scheme in ("http", "https") and p.hostname == HOST))
    if ok:
        why = ""
    elif not boxed:
        why = "litdesk is not running in its Docker container (bin/litkit-docker)"
    else:
        why = (
            f"LITDESK_AGENT_URL {_hide_url(url)} is neither loopback nor {HOST}, "
            "so it is not the OpenCode in your sbx sandbox"
        )
    return {"sandbox": boxed, "loopback": local, "ok": ok, "why": why}


def require_sandbox(url):
    """Raise NotSandboxed unless agents may run (see `sandbox`)."""
    st = sandbox(url)
    if not st["ok"]:
        raise NotSandboxed(
            f"Agents run only from litdesk's Docker container: {st['why']}. Start litdesk with "
            "`bin/litkit-docker` (LITDESK_AGENT_URL or LITDESK_SANDBOX picks OpenCode) and OpenCode with "
            "`bin/litkit-sbx serve` (see docs/SETUP.md)."
        )
    return st


def _set(**fields):
    return {k: v for k, v in fields.items() if v}


class OpenCode:
    """Minimal client for OpenCode v2's server API (/api/session, /api/model, /api/event, /api/permission, /api/form)."""

    def __init__(self, url=None, password=None, model=None, vault=None, username=None):
        self.vault = vault and Path(vault).resolve()
        m = (model or "").strip()
        self.model = m if MODEL_RE.fullmatch(m) else None
        self.opener = _http_opener()
        self._connection_lock = threading.Lock()
        self._stream = None
        self.url = ""
        self.username = DEFAULT_USERNAME
        self.password_set = False
        self.auth = None
        self.on_session = lambda sid, info: None   # hook: called with each session create_session made
        self.configure(
            url=url if url is not None else os.environ.get("LITDESK_AGENT_URL") or DEFAULT_URL,
            username=username if username is not None else os.environ.get("OPENCODE_SERVER_USERNAME") or DEFAULT_USERNAME,
            password=(password if password is not None else os.environ.get("OPENCODE_SERVER_PASSWORD")) or "",
        )

    def _basic(self, pw):
        return "Basic " + base64.b64encode(f"{self.username}:{pw}".encode()).decode()

    def configure(self, url=None, username=None, password=_KEEP):
        with self._connection_lock:
            if url is not None:
                url = str(url).strip().rstrip("/")
                _check_url(url)
                if password is _KEEP and url != self.url:
                    password = ""
                self.url = url
            if username is not None:
                self.username = str(username).strip() or DEFAULT_USERNAME
            if password is not _KEEP:
                pw = "" if password is None else str(password)
                self.password_set = bool(pw)
                self.auth = self._basic(pw) if pw else None
            elif self.auth:
                decoded = base64.b64decode(self.auth.split(" ", 1)[1]).decode("utf-8", "replace")
                self.auth = self._basic(decoded.partition(":")[2])

    def connection(self):
        with self._connection_lock:
            return self.url, self.auth

    def _req(self, method, path, body=None, timeout=30):
        url, auth = self.connection()
        p = _check_url(url)
        if not (loopback(url) or p.hostname == HOST):
            raise AgentDown(f"OpenCode URL {_hide_url(url)} is neither loopback nor {HOST}")
        req = urllib.request.Request(
            url + path,
            method=method,
            data=None if body is None else json.dumps(body).encode(),
        )
        req.add_header("Content-Type", "application/json")
        req.add_header("Accept", "application/json, text/event-stream")
        if auth:
            req.add_header("Authorization", auth)
        try:
            return self.opener.open(req, timeout=timeout)
        except urllib.error.HTTPError as e:
            with e:
                detail = e.read().decode(errors="replace")[:400]
            raise AgentHTTPError(method, path.split("?")[0], e.code, detail) from None
        except (urllib.error.URLError, OSError) as e:
            raise AgentDown(
                f"OpenCode is not reachable at {_hide_url(url)} ({getattr(e, 'reason', e)}). Start it on "
                "your machine with `bin/litkit-sbx serve` (see docs/SETUP.md)."
            ) from None

    def call(self, method, path, body=None, timeout=30):
        with self._req(method, path, body, timeout) as r:
            raw = r.read()
        return json.loads(raw) if raw.strip() else None

    def health(self):
        return self.call("GET", "/api/info", timeout=4)

    def check(self, timeout=4):
        """Lightweight connection & auth check via GET /api/info only (never creates a session or calls a model)."""
        with self._connection_lock:
            url, username, password_set = self.url, self.username, self.password_set
        base = {
            "url": _hide_url(url),
            "username": username,
            "password_set": password_set,
            "sandbox": sandbox(url),
            "endpoint": "GET /api/info",
        }

        def _res(ok, code, auth, ver, err):
            return {**base, "ok": ok, "http_status": code, "auth_ok": auth, "version": ver, "error": err}

        try:
            info = self.call("GET", "/api/info", timeout=timeout)
        except json.JSONDecodeError:
            return _res(False, 200, True, None, "Server at /api/info did not return valid JSON")
        except (AgentDown, ValueError) as e:
            return _res(False, None, None, None, str(e))
        except RuntimeError as e:
            if isinstance(e, AgentHTTPError):
                code = e.code
            else:
                m = re.search(r"HTTP (\d{3})", str(e))
                code = int(m.group(1)) if m else None
            if code in (401, 403):
                msg = f"Authentication failed (HTTP {code}): check username and password"
            elif code:
                msg = f"OpenCode GET /api/info failed (HTTP {code})"
            else:
                msg = str(e)
            return _res(False, code, False if code in (401, 403) else None, None, msg)
        if not isinstance(info, dict) or not info.get("version"):
            return _res(False, 200, True, None, "Server responded at /api/info without an OpenCode version")
        return _res(True, 200, True, str(info["version"]), "")

    def models(self):
        out, seen = [], set()
        resp = self.call("GET", "/api/model", timeout=15)
        items: list[Any] = []

        def _extract_pid(obj: dict[str, Any], fallback: str = "") -> str:
            if isinstance(obj.get("providerID"), str) and obj["providerID"].strip():
                return obj["providerID"].strip()
            raw_p = obj.get("provider")
            if isinstance(raw_p, dict):
                p = raw_p.get("id") or raw_p.get("providerID") or raw_p.get("name")
                if isinstance(p, str) and p.strip():
                    return p.strip()
            if isinstance(obj.get("id"), str) and obj["id"].strip():
                return obj["id"].strip()
            if fallback:
                return fallback.strip()
            if isinstance(raw_p, str) and raw_p.strip():
                return raw_p.strip()
            return ""

        def _entry_has_provider(entry: dict[str, Any]) -> bool:
            if isinstance(entry.get("providerID"), str) and entry["providerID"].strip():
                return True
            raw_p = entry.get("provider")
            if isinstance(raw_p, str) and raw_p.strip():
                return True
            if isinstance(raw_p, dict):
                p = raw_p.get("id") or raw_p.get("providerID") or raw_p.get("name")
                return isinstance(p, str) and bool(p.strip())
            return False

        def _collect_provider(pid: str, pmodels: Any, *, owned: bool = True) -> None:
            if isinstance(pmodels, dict):
                for mid, minfo in pmodels.items():
                    if isinstance(minfo, dict):
                        entry = {**minfo, "id": minfo.get("id") or mid}
                        if pid:
                            if owned:
                                if not (isinstance(entry.get("providerID"), str) and entry["providerID"].strip()):
                                    entry["providerID"] = pid
                            elif not _entry_has_provider(entry) and "/" not in str(entry.get("id") or ""):
                                entry["providerID"] = pid
                        items.append(entry)
                    elif isinstance(mid, str) and mid.strip():
                        if pid and (owned or "/" not in mid):
                            items.append({"providerID": pid, "id": mid})
                        else:
                            items.append(mid)
            elif isinstance(pmodels, list):
                for minfo in pmodels:
                    if isinstance(minfo, dict):
                        entry = {**minfo}
                        if pid:
                            if owned:
                                if not (isinstance(entry.get("providerID"), str) and entry["providerID"].strip()):
                                    entry["providerID"] = pid
                            elif not _entry_has_provider(entry) and "/" not in str(entry.get("id") or ""):
                                entry["providerID"] = pid
                        items.append(entry)
                    elif isinstance(minfo, str) and minfo.strip():
                        items.append(f"{pid}/{minfo}" if pid and (owned or "/" not in minfo) else minfo)

        def _collect_list(entries: list[Any]) -> None:
            for entry in entries:
                if isinstance(entry, dict) and isinstance(entry.get("models"), (list, dict)):
                    _collect_provider(_extract_pid(entry), entry["models"], owned=True)
                else:
                    items.append(entry)

        def _collect_mapping(obj: dict[str, Any]) -> None:
            if isinstance(obj.get("models"), (list, dict)):
                _collect_provider(_extract_pid(obj), obj["models"], owned=False)
            if isinstance(obj.get("all"), list):
                _collect_list(obj["all"])
            for prov_key in ("providers", "provider"):
                provs = obj.get(prov_key)
                if isinstance(provs, dict):
                    if isinstance(provs.get("models"), (list, dict)) and _extract_pid(provs):
                        _collect_provider(_extract_pid(provs), provs["models"], owned=True)
                    else:
                        for pid, pinfo in provs.items():
                            if isinstance(pinfo, dict) and isinstance(pinfo.get("models"), (list, dict)):
                                _collect_provider(_extract_pid(pinfo, str(pid)), pinfo["models"], owned=True)
                elif isinstance(provs, list):
                    _collect_list(provs)
            if not items:
                for key, val in obj.items():
                    if isinstance(val, dict) and isinstance(val.get("models"), (list, dict)):
                        _collect_provider(_extract_pid(val, str(key)), val["models"], owned=True)

        if isinstance(resp, list):
            _collect_list(resp)
        elif isinstance(resp, dict):
            data = resp.get("data")
            if isinstance(data, list):
                _collect_list(data)
            elif isinstance(data, dict):
                _collect_mapping(data)
                if not items:
                    _collect_mapping(resp)
            else:
                _collect_mapping(resp)
        for raw in items:
            if (m := normalize_model(raw)) and m["id"] not in seen:
                seen.add(m["id"])
                out.append(m)
        return out

    def default_model(self):
        resp = self.call("GET", "/api/model/default", timeout=10)
        val = resp.get("data") if isinstance(resp, dict) and "data" in resp else resp
        if isinstance(val, dict) and isinstance(val.get("model"), dict):
            inner = dict(val["model"])
            if not inner.get("providerID") and not inner.get("provider"):
                if val.get("providerID"):
                    inner["providerID"] = val["providerID"]
                elif val.get("provider"):
                    inner["provider"] = val["provider"]
            val = inner
        return normalize_model(val)

    def switch_model(self, sid, model, variant=None, timeout=10):
        ref = model_ref(model)
        if not ref:
            raise ValueError("model is required")
        body: dict[str, Any] = {"model": ref}
        if clean_v := parse_thinking_variant(variant):
            body["variant"] = clean_v
        self.call("POST", f"/api/session/{_sid(sid)}/model", body, timeout=timeout)

    def create_session(self, title, permissions=None, agent=None, model=None, variant=None):
        clean_v = parse_thinking_variant(variant)
        body = _set(
            title=title[:80],
            agent=agent,
            permissions=permissions,
            model=model_ref(parse_model_spec(model) or self.model),
            variant=clean_v,
        )
        info = self.here(self.call("POST", "/api/session", body)["data"])
        self.on_session(info["id"], info)   # agent_runner records it as litdesk's; if that fails, it raises: no work runs
        return info["id"]

    def here(self, session):
        """The session if it runs in the expected sandbox workspace (/workspace or configured vault)."""
        where = (session.get("location") or {}).get("directory")
        w = Path(where).resolve() if where else None
        expected = Path(os.environ.get("LITKIT_SBX_WORKDIR") or self.vault or "/workspace").resolve()
        if self.vault and (
            not w
            or (
                w != expected
                and not (
                    str(w).lower() == str(expected).lower()
                    and (not w.exists() or os.path.samefile(w, expected))
                )
            )
        ):
            raise RuntimeError(f"OpenCode works in {where or 'an unknown folder'}, expected {expected}")
        return session

    def prompt(self, sid, text, variant=None):
        body: dict[str, Any] = {"text": text}
        if clean_v := parse_thinking_variant(variant):
            body["variant"] = clean_v
        self.call("POST", f"/api/session/{_sid(sid)}/prompt", body)

    def command(self, sid, name, text=""):
        """Start a litkit slash command (opencode/commands/<name>.md); returns 204; retries startup races."""
        sid = _sid(sid)
        for wait in (1, 1, 2, 2, 0):
            try:
                return self.call("POST", f"/api/session/{sid}/command", {"name": name, "text": text})
            except RuntimeError as e:
                if "CommandNotFound" not in str(e) or not wait:
                    raise
                time.sleep(wait)

    def interrupt(self, sid):
        return self.call("POST", f"/api/session/{_sid(sid)}/interrupt")

    def compact(self, sid, timeout=60):
        """Trigger OpenCode v2 session compaction (POST /api/session/{sid}/compact with empty JSON body)."""
        return self.call("POST", f"/api/session/{_sid(sid)}/compact", {}, timeout=timeout)

    def permit(self, pid, decision, message=None, sid=None):
        pid = _sid(pid, "permission id")
        if not sid:
            reqs = self.call("GET", "/api/permission/request")["data"]
            sid = next((r.get("sessionID") for r in reqs if r.get("id") == pid), None)
        if not sid:
            raise LookupError(f"no pending permission request {pid}")
        self.call("POST", f"/api/session/{_sid(sid)}/permission/{pid}/reply", _set(decision=decision, message=message))
        return True

    def forms(self):
        return self.call("GET", "/api/form", timeout=10)["data"]

    def answer(self, fid, sid, answer=None, message=""):
        """Reply to question `fid` (a form) of session `sid`: {q<i>: text | [text]}; or dismiss it (None; `message` tells the agent)."""
        path = f"/api/session/{_sid(sid)}/form/{_sid(fid, 'question id')}"
        if answer is not None:
            self.call("POST", f"{path}/reply", {"answer": answer})
        else:
            msg = validate_dismiss_message(message or "")
            self.call("DELETE", f"{path}?message={urllib.parse.quote(msg, safe='')}" if msg else path)

    def messages(self, sid, limit=50):
        return self.call("GET", f"/api/session/{_sid(sid)}/message?order=desc&limit={limit}")["data"]

    def session(self, sid):
        return self.call("GET", f"/api/session/{_sid(sid)}", timeout=10)["data"]

    def active_sessions(self, timeout=6):
        resp = self.call("GET", "/api/session/active", timeout=timeout)
        data = resp.get("data") if isinstance(resp, dict) else None
        return data if isinstance(data, dict) else {}

    def close_stream(self):
        with self._connection_lock:
            s, self._stream = self._stream, None
        if not s:
            return
        # Calling HTTPResponse.close() deadlocks if events() is blocked in readinto(); shut down the socket to wake it.
        sock = getattr(getattr(getattr(s, "fp", None), "raw", None), "_sock", None)
        if sock is not None:
            with contextlib.suppress(Exception):
                sock.shutdown(socket.SHUT_RDWR)
            return
        with contextlib.suppress(Exception):
            s.close()

    def events(self):
        with self._req("GET", "/api/event", timeout=15) as r:
            with self._connection_lock:
                self._stream = r
            sock = getattr(getattr(getattr(r, "fp", None), "raw", None), "_sock", None)
            if sock is not None:
                with contextlib.suppress(Exception):
                    sock.settimeout(None)
            data: list[str] = []
            try:
                for raw in r:
                    line = raw.decode("utf-8", "replace").rstrip("\r\n")
                    if line.startswith("data:"):
                        data.append(line[5:].lstrip())
                    elif not line and data:
                        with contextlib.suppress(ValueError):
                            ev = json.loads("\n".join(data))
                            if isinstance(ev, dict):
                                yield ev
                        data = []
            finally:
                with self._connection_lock:
                    if self._stream is r:
                        self._stream = None


def last_answer(messages):
    """The newest assistant text of the last turn (v2 message list, newest first; stops at the user's message)."""
    for m in messages or []:
        if m.get("type") == "user":
            break
        text = "".join(c.get("text", "") for c in m.get("content") or [] if c.get("type") == "text")
        if m.get("type") == "assistant" and text.strip():
            return text
    return ""
_PERM_TYPE_TOKENS = ("permission", "forbidden", "unauthorized", "authority")
_PERM_MSG_TOKENS = (
    "permission denied",
    "permission rejected",
    "permission.rejected",
    "not allowed to",
    "is not permitted",
    "not permitted",
    "permissions do not allow",
    "do not allow tool",
    "forbidden",
    "proposals are disabled",
    "ai annotations and review notes are disabled",
    "library search is disabled",
    "is disabled when library",
    "read-only",
    "human-owned",
    "outside allowed",
    "outside the allowed",
    "outside the active",
    "unverified opencode session",
    "manuscripts are restricted",
    "manuscript access requires",
    "manuscript chat can only",
    "manuscript chat cannot",
    "manuscripts can only",
    "manuscripts cannot",
    "is a manuscript and cannot",
    "manuscript boundary",
    "verify --manuscript",
    "reader chat can only",
    "chat session is no longer registered",
    "research library access is off",
)


def _error(err):
    if isinstance(err, dict):
        return str(err.get("message") or err.get("error") or err.get("type") or "error")
    if isinstance(err, str):
        return err.strip() or "error"
    return str(err) if err else "error"


def _tool_error_suffix(title) -> str:
    """Return the error suffix after ' - ' if present (avoids matching tool input args)."""
    txt = str(title or "")
    return txt.split(" - ", 1)[1] if " - " in txt else txt


def is_permission_error(err_or_text) -> bool:
    """True when an OpenCode/MCP error payload or message indicates a permission or authority denial."""
    if not err_or_text:
        return False
    if isinstance(err_or_text, dict):
        if err_or_text.get("permission_denied") is True:
            return True
        etype = " ".join(str(err_or_text.get(k) or "") for k in ("type", "_tag")).lower()
        if any(tok in etype for tok in _PERM_TYPE_TOKENS):
            return True
        text = " ".join(str(err_or_text.get(k) or "") for k in ("message", "error")).lower()
    else:
        text = str(err_or_text).lower()
    return any(tok in text for tok in _PERM_MSG_TOKENS)


def _title(inp):
    inp = inp if isinstance(inp, dict) else {}
    return str(next((inp[k] for k in ("filePath", "path", "pattern", "name", "agent") if inp.get(k)),
                    " ".join(map(str, inp.values()))))[:160]


def extract_tools(backlog=None, messages=None, limit=200):
    """Compact tool-call trace [{tool, status, title, ...}] for a finished turn (no reasoning)."""
    folded, perm_asked, perm_rejected = {}, {}, []
    for i, ev in enumerate(backlog if isinstance(backlog, (list, tuple)) else ()):
        if not isinstance(ev, dict):
            continue
        et = ev.get("t")
        if et == "tool":
            status = str(ev.get("status") or "completed")[:24]
            title = str(ev.get("title") or "")[:300]
            entry = {"tool": str(ev.get("tool") or "tool")[:80], "status": status, "title": title}
            if "permission_denied" in ev:
                if bool(ev["permission_denied"]):
                    entry["permission_denied"] = True
            elif status == "error" and is_permission_error(_tool_error_suffix(title)):
                entry["permission_denied"] = True
            folded[ev.get("part") or f"ev:{i}"] = entry
        elif et == "permission" and ev.get("id"):
            perm_asked[str(ev["id"])] = ev
        elif et == "permission-done":
            dec = str(ev.get("decision") or "").strip().lower()
            if dec in ("reject", "rejected", "deny", "denied") or ev.get("permission_denied"):
                perm_rejected.append((i, ev))
    out = list(folded.values())
    if not out:
        turn = []
        for m in (messages if isinstance(messages, (list, tuple)) else ()):
            if not isinstance(m, dict):
                continue
            if m.get("type") == "user":
                break
            if m.get("type") == "assistant":
                turn.append(m)
        for m in reversed(turn):
            for part in (p for p in m.get("content") or () if isinstance(p, dict) and p.get("type") == "tool"):
                st = part.get("state") if isinstance(part.get("state"), dict) else {}
                status, title = str(st.get("status") or "completed")[:24], _title(st.get("input"))
                err_obj = st.get("error")
                perm_denied = bool(st.get("permission_denied") or part.get("permission_denied"))
                if status == "error":
                    err_text = _error(err_obj)
                    if is_permission_error(err_obj) or is_permission_error(err_text):
                        perm_denied = True
                    if err_text:
                        title = f"{title} - {err_text}".strip(" -")[:300]
                entry = {"tool": str(part.get("name") or part.get("tool") or "tool")[:80], "status": status, "title": title}
                if perm_denied:
                    entry["permission_denied"] = True
                out.append(entry)
    orig_count = len(out)
    for _i, ev in perm_rejected:
        pid = str(ev.get("id") or "")
        meta = perm_asked.get(pid) or {}
        action = str(ev.get("permission") or meta.get("permission") or "permission")
        sub_title = str(ev.get("title") or meta.get("title") or "").strip()
        tool_name = (f"{sub_title}: {action}" if sub_title else action)[:80]
        pats = ev.get("patterns") if isinstance(ev.get("patterns"), list) else (meta.get("patterns") if isinstance(meta.get("patterns"), list) else [])
        pat_strs = [str(x) for x in pats if x]
        already = False
        for idx, e in enumerate(out):
            if not e.get("permission_denied") or e.get("tool") != tool_name:
                continue
            if not pat_strs:
                already = True
                break
            e_title = str(e.get("title") or "")
            if any(p in e_title for p in pat_strs) or (idx < orig_count and " - " not in e_title):
                already = True
                break
        if already:
            continue
        pat_txt = ", ".join(pat_strs[:4])
        title = (f"{pat_txt} - Permission denied (rejected)" if pat_txt else "Permission denied (rejected)")[:300]
        out.append({"tool": tool_name, "status": "error", "title": title, "permission_denied": True})
    return out[-limit:]


def _nonneg_int(val):
    if isinstance(val, bool) or val is None:
        return 0
    if isinstance(val, int) and val >= 0:
        return val
    if isinstance(val, float) and math.isfinite(val) and val >= 0:
        return int(val)
    return 0


def parse_usage(obj):
    """Extract normalized latest-step token usage dict from an OpenCode v2 step/message payload, or None."""
    if not isinstance(obj, dict):
        return None
    raw = obj.get("tokens") if isinstance(obj.get("tokens"), dict) else (obj.get("usage") if isinstance(obj.get("usage"), dict) else None)
    if raw is None:
        for nested_k in ("step", "message", "info", "compaction"):
            sub = obj.get(nested_k)
            if isinstance(sub, dict):
                if isinstance(sub.get("tokens"), dict):
                    raw = sub["tokens"]
                    break
                if isinstance(sub.get("usage"), dict):
                    raw = sub["usage"]
                    break
    if raw is None and any(k in obj for k in ("input", "inputTokens", "prompt_tokens", "output", "outputTokens", "completion_tokens", "total", "totalTokens", "total_tokens")):
        raw = obj
    if not isinstance(raw, dict):
        return None
    inp = _nonneg_int(raw.get("input") if "input" in raw else (raw.get("inputTokens") if "inputTokens" in raw else raw.get("prompt_tokens")))
    out = _nonneg_int(raw.get("output") if "output" in raw else (raw.get("outputTokens") if "outputTokens" in raw else raw.get("completion_tokens")))
    reas = _nonneg_int(raw.get("reasoning") if "reasoning" in raw else raw.get("reasoningTokens"))
    cache = raw.get("cache") if isinstance(raw.get("cache"), dict) else {}
    c_read = _nonneg_int(cache.get("read") if "read" in cache else (raw.get("cacheRead") if "cacheRead" in raw else raw.get("cache_read_input_tokens")))
    c_write = _nonneg_int(cache.get("write") if "write" in cache else (raw.get("cacheWrite") if "cacheWrite" in raw else raw.get("cache_creation_input_tokens")))
    explicit_total = _nonneg_int(raw.get("total") if "total" in raw else (raw.get("totalTokens") if "totalTokens" in raw else raw.get("total_tokens")))
    # OpenAI raw usage often includes cached tokens in `input` and reasoning tokens in `output` (total == input + output);
    # OpenCode/Anthropic normalized usage separates `cache.read`/`cache.write` from `input` and `reasoning` from `output`.
    if explicit_total > 0 and explicit_total == inp + out:
        total = explicit_total
        prompt_tokens = inp
        out_tokens = out
    elif explicit_total > 0 and explicit_total == inp + out + reas:
        total = explicit_total
        prompt_tokens = inp
        out_tokens = out + reas
    else:
        prompt_tokens = inp + c_read + c_write
        out_tokens = out + reas
        total = prompt_tokens + out_tokens
        if total == 0 and explicit_total > 0:
            total = explicit_total
    if total <= 0:
        return None
    return {
        "tokens": total,
        "input": prompt_tokens,
        "output": out_tokens,
        "cache_read": c_read,
        "cache_write": c_write,
        "estimated": False,
    }


def extract_usage(messages):
    """Latest assistant step's token occupancy from OpenCode v2 messages (newest first; never summed across steps)."""
    for m in (messages if isinstance(messages, (list, tuple)) else ()):
        if not isinstance(m, dict):
            continue
        if m.get("type") == "user":
            break
        if m.get("type") == "assistant":
            if (u := parse_usage(m)) is not None:
                return u
            for part in reversed(m.get("content") or ()):
                if isinstance(part, dict) and (u := parse_usage(part)) is not None:
                    return u
    return None


def _is_compaction_message(m):
    if not isinstance(m, dict):
        return False
    if m.get("type") == "compaction" or bool(m.get("compaction")) or m.get("summary") is True:
        return True
    for part in m.get("content") or ():
        if isinstance(part, dict) and part.get("type") == "compaction":
            return True
    return False


def latest_session_usage(messages):
    """Token usage attached to a compaction summary message (never falls back to stale pre-compaction turns)."""
    for m in (messages if isinstance(messages, (list, tuple)) else ()):
        if not isinstance(m, dict) or m.get("type") == "idle":
            continue
        if _is_compaction_message(m):
            if (u := parse_usage(m)) is not None:
                return u
            for part in reversed(m.get("content") or ()):
                if isinstance(part, dict) and (u := parse_usage(part)) is not None:
                    return u
            return None
    return None


def estimate_messages_chars(messages):
    """Rough character length of active OpenCode v2 messages (newest-first, stopping at a compaction summary boundary)."""
    total = 0
    for m in (messages if isinstance(messages, (list, tuple)) else ()):
        if not isinstance(m, dict) or m.get("type") == "idle":
            continue
        for k in ("text", "summary"):
            if isinstance(m.get(k), str):
                total += len(m[k])
        payload = m.get("payload")
        if isinstance(payload, dict) and isinstance(payload.get("text"), str):
            total += len(payload["text"])
        for part in m.get("content") or ():
            if not isinstance(part, dict):
                continue
            if isinstance(part.get("text"), str):
                total += len(part["text"])
            elif isinstance(part.get("summary"), str):
                total += len(part["summary"])
        if _is_compaction_message(m):
            break
    return total

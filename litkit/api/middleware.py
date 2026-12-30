"""Security middleware for human_app (:8765): Host, cookie auth, CSRF, CSP nonce, body caps, sanitized errors."""
from __future__ import annotations

import hmac
import json
import re
import secrets
from typing import Any
from urllib.parse import urlsplit

from fastapi import Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

MAX_JSON_BYTES = 1 * 1024 * 1024
MAX_JSON_DEPTH = 64
MAX_PDF_UPLOAD_BYTES = 200 * 1024 * 1024
MAX_TEXT_UPLOAD_BYTES = 20 * 1024 * 1024
MUTATING = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_LOCAL_HOST_RE = re.compile(r"^(localhost|127\.0\.0\.1|\[::1\])(?::([1-9][0-9]{0,4}))?\Z")
_UPLOAD_PATH_RE = re.compile(r"^/api/(?:sources/upload|dossiers/[^/]+/(?:body|attachments))\Z")

FILE_CSP = "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
PDF_CSP = "default-src 'none'; object-src 'self'; frame-ancestors 'self'"


def page_csp(nonce: str) -> str:
    return (
        "default-src 'self'; "
        f"script-src 'self'; "
        f"style-src 'self' 'nonce-{nonce}'; "
        "img-src 'self' blob: data:; "
        "object-src 'none'; "
        "base-uri 'self'; "
        "frame-ancestors 'none'; "
        "form-action 'self'"
    )


def _accepts_html(request: Request) -> bool:
    accept = (request.headers.get("accept") or "").lower()
    return "text/html" in accept


def _invalid_token_html(nonce: str) -> str:
    return (
        '<!doctype html><html lang="en"><head>'
        '<meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        "<title>litkit — Signed out</title>"
        f'<style nonce="{nonce}">'
        "body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;"
        "padding:2rem;box-sizing:border-box;font-family:system-ui,-apple-system,sans-serif;"
        "background:#f8f7f4;color:#1c1b18}"
        ".card{max-width:500px;width:100%;padding:2rem 2.15rem;background:#fff;"
        "border:1px solid #e2dfd7;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.06)}"
        ".brand{font-weight:700;color:#6e6a61;margin-bottom:.75rem}"
        "h1{margin:0 0 .85rem;font-size:1.45rem;line-height:1.25}"
        "p{margin:0 0 .8rem;font-size:.95rem;line-height:1.55}"
        "p:last-child{margin-bottom:0}"
        "code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.88em;"
        "background:#f1efe9;padding:.1rem .35rem;border-radius:4px}"
        "@media(prefers-color-scheme:dark){body{background:#161618;color:#eeede8}"
        ".card{background:#1f1f23;border-color:#34343b}.brand{color:#a19f98}"
        "code{background:#2b2b31}}"
        '</style></head><body><main class="card" role="alert">'
        '<div class="brand">litkit</div>'
        "<h1>This tab is signed out</h1>"
        "<p>This link belongs to an earlier start of litkit. "
        "<strong>Your library is safe and unchanged.</strong></p>"
        "<p>Open the link printed by <code>bin/litkit-docker</code>, "
        "or run <code>bin/litkit-docker open</code> in your terminal.</p>"
        "</main></body></html>"
    )


def _is_local_host(host_header: str) -> bool:
    host = (host_header or "").strip().lower()
    m = _LOCAL_HOST_RE.match(host)
    if not m:
        return False
    port_str = m.group(2)
    return port_str is None or int(port_str) <= 65535


def _same_origin_ok(request: Request) -> bool:
    sfs = (request.headers.get("sec-fetch-site") or "").strip().lower()
    if sfs and sfs not in ("same-origin", "none"):
        return False
    origin = (request.headers.get("origin") or "").strip()
    if origin:
        try:
            parsed = urlsplit(origin)
            host = (request.headers.get("host") or "").strip().lower()
            if (
                parsed.scheme not in ("http", "https")
                or parsed.username is not None
                or parsed.password is not None
                or parsed.path
                or parsed.query
                or parsed.fragment
                or "?" in origin
                or "#" in origin
                or not _is_local_host(parsed.netloc)
                or parsed.netloc.lower() != host
            ):
                return False
        except ValueError:
            return False
    return True


class PayloadTooLargeError(ValueError):
    """Raised when a streamed request body exceeds its configured byte limit."""


def _check_json_depth(obj: Any, max_depth: int = MAX_JSON_DEPTH) -> None:
    stack: list[tuple[Any, int]] = [(obj, 1)]
    while stack:
        cur, depth = stack.pop()
        if depth > max_depth:
            raise ValueError(f"JSON nesting exceeds max depth ({max_depth})")
        if isinstance(cur, dict):
            for v in cur.values():
                if isinstance(v, (dict, list)):
                    stack.append((v, depth + 1))
        elif isinstance(cur, list):
            for v in cur:
                if isinstance(v, (dict, list)):
                    stack.append((v, depth + 1))


def reject_nan_json(raw: bytes) -> Any:
    """Parse strict JSON rejecting NaN/Infinity/-Infinity and excessive nesting depth."""
    def _bad(tok: str) -> Any:
        raise ValueError(f"invalid JSON constant: {tok}")
    parsed = json.loads(raw.decode("utf-8"), parse_constant=_bad)
    _check_json_depth(parsed)
    return parsed


async def read_limited_body(request: Request, max_bytes: int) -> bytes:
    """Stream request body up to max_bytes without buffering unbounded data."""
    cl = request.headers.get("content-length")
    if cl is not None:
        try:
            cl_int = int(cl)
        except ValueError as e:
            raise ValueError("invalid Content-Length") from e
        if cl_int < 0:
            raise ValueError("invalid Content-Length")
        if cl_int > max_bytes:
            raise PayloadTooLargeError(f"request body exceeds {max_bytes} byte limit")
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > max_bytes:
            raise PayloadTooLargeError(f"request body exceeds {max_bytes} byte limit")
        chunks.append(chunk)
    return b"".join(chunks)


class HumanSecurityMiddleware:
    """Pure ASGI middleware enforcing Host, HttpOnly SameSite=Strict cookie auth, CSRF, CSP nonce, and JSON caps."""

    def __init__(self, app: ASGIApp, *, token: str, public_port: int = 8765) -> None:
        self.app = app
        self.token = token
        self._token_bytes = token.encode("utf-8")
        self.cookie_name = f"litdesk_tok_{public_port}"

    def _token_matches(self, candidate: str) -> bool:
        return hmac.compare_digest(candidate.encode("utf-8"), self._token_bytes)

    @staticmethod
    def _json_error(msg: str, status_code: int) -> JSONResponse:
        return JSONResponse(
            {"error": msg},
            status_code=status_code,
            headers={
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
                "Cache-Control": "no-store",
            },
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        request = Request(scope, receive)
        host = request.headers.get("host", "")
        if not _is_local_host(host):
            resp = self._json_error("non-local Host header refused", 403)
            await resp(scope, receive, send)
            return

        # Bootstrap cookie from /?token=<secret>
        if request.method == "GET" and request.url.path == "/" and "token" in request.query_params:
            supplied = request.query_params.get("token", "")
            if self._token_matches(supplied):
                resp = RedirectResponse(url="/", status_code=302)
                resp.headers["Cache-Control"] = "no-store"
                resp.headers["Referrer-Policy"] = "no-referrer"
                resp.headers["X-Content-Type-Options"] = "nosniff"
                resp.set_cookie(
                    self.cookie_name,
                    self.token,
                    httponly=True,
                    samesite="strict",
                    path="/",
                )
                await resp(scope, receive, send)
                return
            if _accepts_html(request):
                nonce = secrets.token_urlsafe(16)
                resp = HTMLResponse(_invalid_token_html(nonce), status_code=401)
                resp.headers["Cache-Control"] = "no-store"
                resp.headers["Referrer-Policy"] = "no-referrer"
                resp.headers["X-Content-Type-Options"] = "nosniff"
                resp.headers["Content-Security-Policy"] = page_csp(nonce)
                await resp(scope, receive, send)
                return
            resp = self._json_error("invalid session token", 401)
            await resp(scope, receive, send)
            return

        # Auth check for all /api/* and /files/* routes (skip health check)
        if request.url.path.startswith(("/api/", "/files/")) and request.url.path != "/api/health":
            cookie_val = request.cookies.get(self.cookie_name, "")
            header_val = request.headers.get("x-litdesk-token", "")
            if not (self._token_matches(cookie_val) or self._token_matches(header_val)):
                resp = self._json_error("authentication required", 401)
                await resp(scope, receive, send)
                return

        # CSRF check on all mutating methods + streamed JSON cap & strict NaN/Infinity rejection
        downstream_receive = receive
        if request.method in MUTATING:
            if request.headers.get("x-litdesk") != "1":
                resp = self._json_error("missing X-Litdesk: 1 header", 403)
                await resp(scope, receive, send)
                return
            if not _same_origin_ok(request):
                resp = self._json_error("cross-origin request refused", 403)
                await resp(scope, receive, send)
                return
            ctype = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
            if not _UPLOAD_PATH_RE.match(request.url.path):
                try:
                    raw = await read_limited_body(request, MAX_JSON_BYTES)
                except PayloadTooLargeError:
                    resp = self._json_error("JSON payload too large", 413)
                    await resp(scope, receive, send)
                    return
                except ValueError as e:
                    resp = self._json_error(str(e), 400)
                    await resp(scope, receive, send)
                    return
                if raw.strip():
                    if ctype != "application/json" and not ctype.endswith("+json"):
                        resp = self._json_error("JSON Content-Type required", 415)
                        await resp(scope, receive, send)
                        return
                    try:
                        reject_nan_json(raw)
                    except (ValueError, RecursionError) as e:
                        msg = "invalid or deeply nested JSON" if isinstance(e, RecursionError) else str(e)
                        resp = self._json_error(msg, 400)
                        await resp(scope, receive, send)
                        return
                body_sent = False

                async def _replay_receive() -> Message:
                    nonlocal body_sent
                    if not body_sent:
                        body_sent = True
                        return {"type": "http.request", "body": raw, "more_body": False}
                    return await receive()

                downstream_receive = _replay_receive

        nonce = secrets.token_urlsafe(16)
        scope.setdefault("state", {})["csp_nonce"] = nonce
        csp_val = page_csp(nonce).encode("latin-1")

        async def _send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers") or [])
                keys = {k.lower() for k, _ in headers}
                if b"x-content-type-options" not in keys:
                    headers.append((b"x-content-type-options", b"nosniff"))
                if b"referrer-policy" not in keys:
                    headers.append((b"referrer-policy", b"no-referrer"))
                if b"content-security-policy" not in keys:
                    headers.append((b"content-security-policy", csp_val))
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, downstream_receive, _send_with_headers)

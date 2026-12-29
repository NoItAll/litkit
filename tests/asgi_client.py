"""Minimal in-process ASGI test client (stdlib + anyio): the subset of Starlette's `TestClient` the tests use.

Replaces `fastapi.testclient` so tests need no `httpx`/`httpx2`. Mirrors its defaults: base URL `http://testserver`,
client `("testclient", 50000)`, redirects followed, cookies kept per client, server exceptions re-raised, and one
event loop per request (like `TestClient` outside `with`). No lifespan, streaming reads, multipart, or websockets.
"""
from __future__ import annotations

import ipaddress
import json as _json
from collections.abc import Iterator, Mapping, Sequence
from datetime import datetime, timezone
from email.message import Message
from email.utils import parsedate_to_datetime
from http.cookies import SimpleCookie
from typing import Any
from urllib.parse import SplitResult, parse_qsl, quote, unquote, urlencode, urljoin, urlsplit, urlunsplit

import anyio

REDIRECTS = {301, 302, 303, 307, 308}
MAX_REDIRECTS = 20
_SENSITIVE_CROSS_ORIGIN_HEADERS = ("authorization", "cookie", "x-litdesk-token", "host")
_MISSING: Any = object()


class Headers(Mapping[str, str]):
    """Case-insensitive, multi-valued header map (`h[k]` joins duplicates with ', ')."""

    def __init__(self, items: Mapping[str, str] | list[tuple[str, str]] | Headers | None = None) -> None:
        self._items: list[tuple[str, str]] = []
        if items:
            self.update(items)

    def update(self, items: Mapping[str, str] | list[tuple[str, str]] | Headers) -> None:
        pairs = list(
            items.multi_items() if isinstance(items, Headers) else items.items() if isinstance(items, Mapping) else items
        )
        for k, _ in pairs:
            self.pop(k, None)
        for k, v in pairs:
            self.add(k, v)

    def __setitem__(self, key: str, value: str) -> None:
        self.pop(key, None)
        self._items.append((key, str(value)))

    def __delitem__(self, key: str) -> None:
        if key not in self:
            raise KeyError(key)
        self._items = [(k, v) for k, v in self._items if k.lower() != key.lower()]

    def add(self, key: str, value: str) -> None:
        self._items.append((key, str(value)))

    def pop(self, key: str, default: Any = _MISSING) -> Any:
        vals = self.get_list(key)
        if not vals:
            if default is _MISSING:
                raise KeyError(key)
            return default
        self._items = [(k, v) for k, v in self._items if k.lower() != key.lower()]
        return ", ".join(vals)

    def setdefault(self, key: str, default: str = "") -> str:
        if key not in self:
            self[key] = default
        return self[key]

    def copy(self) -> Headers:
        return Headers(self._items)

    def get_list(self, key: str) -> list[str]:
        return [v for k, v in self._items if k.lower() == key.lower()]

    def get(self, key: str, default: Any = None) -> Any:
        vals = self.get_list(key)
        return ", ".join(vals) if vals else default

    def __getitem__(self, key: str) -> str:
        val = self.get(key)
        if val is None:
            raise KeyError(key)
        return val

    def __contains__(self, key: object) -> bool:
        return isinstance(key, str) and bool(self.get_list(key))

    def __iter__(self) -> Iterator[str]:
        return iter(dict.fromkeys(k.lower() for k, _ in self._items))

    def __len__(self) -> int:
        return len(list(iter(self)))

    def keys(self) -> list[str]:  # type: ignore[override]
        return list(iter(self))

    def values(self) -> list[str]:  # type: ignore[override]
        return [self[k] for k in self]

    def items(self) -> list[tuple[str, str]]:  # type: ignore[override]
        return [(k, self[k]) for k in self]

    def multi_items(self) -> list[tuple[str, str]]:
        return list(self._items)

    def __eq__(self, other: object) -> bool:
        if isinstance(other, Headers):
            return sorted((k.lower(), v) for k, v in self._items) == sorted(
                (k.lower(), v) for k, v in other._items
            )
        if isinstance(other, Mapping):
            return (
                len(other) == len(self)
                and len({k.lower() for k in other if isinstance(k, str)}) == len(self)
                and all(isinstance(k, str) and k in self and self[k] == v for k, v in other.items())
            )
        return NotImplemented

    def __repr__(self) -> str:
        return f"Headers({self._items!r})"


class Response:
    def __init__(self, status_code: int, headers: Headers, content: bytes) -> None:
        self.status_code, self.headers, self.content = status_code, headers, content

    @property
    def text(self) -> str:
        ctype = self.headers.get("content-type") or ""
        msg = Message()
        msg["content-type"] = ctype
        charset = msg.get_content_charset() or ""
        try:
            return self.content.decode(charset or "utf-8", errors="replace")
        except (LookupError, ValueError):
            return self.content.decode("utf-8", errors="replace")

    def json(self) -> Any:
        if self.content.startswith(b"\xef\xbb\xbf"):
            return _json.loads(self.content.decode("utf-8-sig"))
        return _json.loads(self.content)

    @property
    def is_success(self) -> bool:
        return 200 <= self.status_code < 300

    def __repr__(self) -> str:
        return f"<Response [{self.status_code}]>"


def _is_ip_host(host: str) -> bool:
    try:
        ipaddress.ip_address(host.strip("[]"))
        return True
    except ValueError:
        return False


def _domain_matches(req_host: str, domain: str, *, host_only: bool = False) -> bool:
    if host_only or _is_ip_host(req_host) or _is_ip_host(domain):
        return req_host == domain
    return req_host == domain or req_host.endswith("." + domain)


def _default_cookie_path(req_path: str) -> str:
    if not req_path.startswith("/"):
        return "/"
    idx = req_path.rfind("/")
    return req_path[:idx] if idx > 0 else "/"


def _path_matches(req_path: str, cookie_path: str) -> bool:
    if req_path == cookie_path:
        return True
    if cookie_path.endswith("/"):
        return req_path.startswith(cookie_path)
    return req_path.startswith(cookie_path + "/")


def _normalize_cookie_domain(raw_domain: str) -> tuple[str, bool] | None:
    """Return `(domain, has_leading_dot)` or `None` if invalid (e.g. '.' or '..example.com')."""
    s = raw_domain.strip().lower()
    if not s:
        return ("", False)
    has_dot = s.startswith(".")
    dom = s[1:] if has_dot else s
    if not dom or dom.startswith("."):
        return None
    return (dom, has_dot)


class Cookies(dict[str, str]):
    """RFC 6265 cookie jar keyed by `(domain, path, name)` with a `dict[str, str]` compatibility view."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__()
        self._store: dict[tuple[str, str, str], tuple[str, bool, bool]] = {}  # (domain, path, name) -> (value, host_only, secure)
        if args or kwargs:
            self.update(*args, **kwargs)

    def _sync_name(self, name: str) -> None:
        latest: str | None = None
        for (_, _, n), (val, _, _) in self._store.items():
            if n == name:
                latest = val
        if latest is None:
            super().pop(name, None)
        else:
            super().__setitem__(name, latest)

    def _drop_name_entries(self, name: str) -> None:
        for key in [k for k in self._store if k[2] == name]:
            del self._store[key]

    def _put_entry(self, key: tuple[str, str, str], entry: tuple[str, bool, bool]) -> None:
        self._store.pop(key, None)
        self._store[key] = entry
        self._sync_name(key[2])

    def set(self, name: str, value: str, domain: str = "", path: str = "/", *, secure: bool = False) -> None:
        parsed = _normalize_cookie_domain(domain)
        if parsed is None:
            raise ValueError(f"invalid cookie domain: {domain!r}")
        norm_domain, has_leading_dot = parsed
        host_only = bool(norm_domain) and (not has_leading_dot or _is_ip_host(norm_domain))
        norm_path = path if path and path.startswith("/") else "/"
        self._put_entry((norm_domain, norm_path, name), (value, host_only, secure))

    def _set_from_server(
        self,
        name: str,
        value: str,
        *,
        domain: str,
        path: str,
        host_only: bool,
        secure: bool,
        clear_unscoped: bool = True,
    ) -> None:
        if clear_unscoped:
            self._store.pop(("", path, name), None)
        self._put_entry((domain, path, name), (value, host_only, secure))

    def _delete_from_server(self, name: str, *, domain: str, path: str, clear_unscoped: bool = True) -> None:
        self._store.pop((domain, path, name), None)
        if clear_unscoped:
            self._store.pop(("", path, name), None)
        self._sync_name(name)

    def delete(self, name: str, domain: str | None = None, path: str | None = None) -> None:
        if domain is None and path is None:
            self._drop_name_entries(name)
            super().pop(name, None)
            return
        norm_domain: str | None = None
        if domain is not None:
            parsed = _normalize_cookie_domain(domain)
            if parsed is None:
                return
            norm_domain = parsed[0]
        for key in [
            k
            for k in self._store
            if k[2] == name and (norm_domain is None or k[0] == norm_domain) and (path is None or k[1] == path)
        ]:
            del self._store[key]
        self._sync_name(name)

    def __setitem__(self, key: str, value: str) -> None:
        self._drop_name_entries(key)
        self._store[("", "/", key)] = (value, False, False)
        super().__setitem__(key, value)

    def __delitem__(self, key: str) -> None:
        super().__delitem__(key)
        self._drop_name_entries(key)

    def pop(self, key: str, *args: Any) -> Any:
        val = super().pop(key, *args)
        self._drop_name_entries(key)
        return val

    def popitem(self) -> tuple[str, str]:
        k, v = super().popitem()
        self._drop_name_entries(k)
        return k, v

    def clear(self) -> None:
        self._store.clear()
        super().clear()

    def copy(self) -> Cookies:
        out = Cookies()
        out.update(self)
        return out

    def update(self, *args: Any, **kwargs: Any) -> None:
        if len(args) == 1 and isinstance(args[0], Cookies):
            for key, entry in args[0]._store.items():
                self._put_entry(key, entry)
            for k, v in kwargs.items():
                self[k] = v
            return
        for k, v in dict(*args, **kwargs).items():
            self[k] = v

    def __ior__(self, other: Any) -> Cookies:  # type: ignore[override]
        self.update(other)
        return self

    def setdefault(self, key: str, default: str = "") -> str:
        if key not in self:
            self[key] = default
        return self[key]

    def for_request(
        self, scheme: str, host: str, path: str = "/", *, include_unscoped: bool = True
    ) -> list[tuple[str, str]]:
        req_host = host.lower()
        req_scheme = scheme.lower()
        req_path = path or "/"
        matched: list[tuple[int, str, str]] = []
        for (domain, cookie_path, name), (value, host_only, secure) in self._store.items():
            if secure and req_scheme != "https":
                continue
            if not _path_matches(req_path, cookie_path):
                continue
            if not domain:
                if not include_unscoped:
                    continue
            elif not _domain_matches(req_host, domain, host_only=host_only):
                continue
            matched.append((len(cookie_path), name, value))
        matched.sort(key=lambda item: item[0], reverse=True)
        return [(name, value) for _, name, value in matched]


def _origin(url_or_parts: str | SplitResult) -> tuple[str, str, int]:
    parts = urlsplit(url_or_parts) if isinstance(url_or_parts, str) else url_or_parts
    scheme = (parts.scheme or "http").lower()
    host = (parts.hostname or "testserver").lower()
    port = parts.port if parts.port is not None else (443 if scheme == "https" else 80)
    return (scheme, host, port)


def _parse_max_age(raw: str) -> int | None:
    s = raw.strip()
    if s and s.isascii() and (s.isdigit() or (s.startswith("-") and s[1:].isdigit())):
        return int(s)
    return None


def _format_cookie_header(jar: Mapping[str, str] | Sequence[tuple[str, str]]) -> str:
    pairs = jar.items() if isinstance(jar, Mapping) else jar
    parts: list[str] = []
    for k, v in pairs:
        sc: SimpleCookie = SimpleCookie()
        sc["v"] = v
        parts.append(f"{k}={sc['v'].coded_value}")
    return "; ".join(parts)


def _query_pairs(params: Any) -> list[tuple[str, str]]:
    if isinstance(params, str):
        return parse_qsl(params.lstrip("?"), keep_blank_values=True)
    pairs = params.items() if isinstance(params, Mapping) else (params or [])
    out: list[tuple[str, str]] = []
    for k, v in pairs:
        for item in (v if isinstance(v, (list, tuple)) else [v]):
            out.append((str(k), "true" if item is True else "false" if item is False else "" if item is None else str(item)))
    return out


class TestClient:
    __test__ = False  # not a test case for unittest/pytest collectors

    def __init__(self, app: Any, base_url: str = "http://testserver", headers: Mapping[str, str] | None = None,
                 raise_server_exceptions: bool = True, follow_redirects: bool = True) -> None:
        self.app, self.base_url = app, base_url.rstrip("/")
        self.raise_server_exceptions, self.follow_redirects = raise_server_exceptions, follow_redirects
        self.headers = Headers({"user-agent": "testclient", "accept": "*/*"})
        if headers:
            self.headers.update(headers)
        self.cookies: Cookies = Cookies()

    def __enter__(self) -> TestClient:
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def close(self) -> None:
        return None

    def get(self, url: str, **kw: Any) -> Response:
        return self.request("GET", url, **kw)

    def head(self, url: str, **kw: Any) -> Response:
        return self.request("HEAD", url, **kw)

    def options(self, url: str, **kw: Any) -> Response:
        return self.request("OPTIONS", url, **kw)

    def delete(self, url: str, **kw: Any) -> Response:
        return self.request("DELETE", url, **kw)

    def post(self, url: str, **kw: Any) -> Response:
        return self.request("POST", url, **kw)

    def put(self, url: str, **kw: Any) -> Response:
        return self.request("PUT", url, **kw)

    def patch(self, url: str, **kw: Any) -> Response:
        return self.request("PATCH", url, **kw)

    def request(self, method: str, url: str, *, params: Any = None, headers: Mapping[str, str] | None = None,
                json: Any = None, content: bytes | bytearray | memoryview | str | None = None, data: Any = None,
                cookies: Mapping[str, str] | None = None, follow_redirects: bool | None = None,
                timeout: Any = None) -> Response:
        del timeout  # in-process: no network timeouts
        method = method.upper()
        req_headers = self.headers.copy()
        body = b""
        if json is not None:
            body = _json.dumps(json, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
            req_headers["content-type"] = "application/json"
        elif content is not None:
            body = content.encode("utf-8") if isinstance(content, str) else bytes(content)
        elif isinstance(data, str):
            body = data.encode("utf-8")
        elif isinstance(data, (bytes, bytearray, memoryview)):
            body = bytes(data)
        elif data is not None:
            body = urlencode(_query_pairs(data)).encode("ascii")
            req_headers["content-type"] = "application/x-www-form-urlencoded"
        if headers:
            req_headers.update(headers)
        target = urljoin(self.base_url + "/", url)
        if params:
            parts = urlsplit(target)
            extra = urlencode(_query_pairs(params))
            if extra:
                existing = parts.query.rstrip("&")
                query = f"{existing}&{extra}" if existing else extra
                target = urlunsplit((parts.scheme, parts.netloc, parts.path, query, parts.fragment))
        follow = self.follow_redirects if follow_redirects is None else follow_redirects
        extra_cookies = dict(cookies or {})
        include_unscoped = True
        for _ in range(MAX_REDIRECTS + 1):
            resp, touched_cookies = self._send(
                method, target, req_headers, body, extra_cookies, include_unscoped=include_unscoped
            )
            for name in touched_cookies:
                extra_cookies.pop(name, None)
            locs = resp.headers.get_list("location")
            location = locs[0].strip() if locs else ""
            if not (follow and resp.status_code in REDIRECTS and location):
                return resp
            prev_origin = _origin(target)
            target = urljoin(target, location)
            parts = urlsplit(target)
            scheme = (parts.scheme or "").lower()
            if scheme not in ("http", "https"):
                raise ValueError(f"unsupported redirect scheme: {scheme!r}")
            if _origin(parts) != prev_origin:
                for h in _SENSITIVE_CROSS_ORIGIN_HEADERS:
                    req_headers.pop(h, None)
                extra_cookies.clear()
                include_unscoped = False
            if resp.status_code == 303 and method != "HEAD" or resp.status_code in (301, 302) and method == "POST":
                method, body = "GET", b""
                for h in ("content-type", "content-length", "content-encoding", "transfer-encoding"):
                    req_headers.pop(h, None)
        raise RuntimeError(f"exceeded {MAX_REDIRECTS} redirects")

    def _send(
        self,
        method: str,
        url: str,
        headers: Headers,
        body: bytes,
        extra_cookies: dict[str, str],
        *,
        include_unscoped: bool = True,
    ) -> tuple[Response, list[str]]:
        parts = urlsplit(url)
        scheme, host, port = _origin(parts)
        default_port = (scheme, port) in (("http", 80), ("https", 443))
        hdrs = headers.copy()
        if "host" not in hdrs:
            host_hdr = f"[{host}]" if ":" in host else host
            hdrs["host"] = host_hdr if default_port else f"{host_hdr}:{port}"
        req_path = parts.path or "/"
        jar_pairs = [
            (k, v)
            for k, v in self.cookies.for_request(scheme, host, req_path, include_unscoped=include_unscoped)
            if k not in extra_cookies
        ]
        jar_pairs.extend(extra_cookies.items())
        if jar_pairs and "cookie" not in hdrs:
            hdrs["cookie"] = _format_cookie_header(jar_pairs)
        if "content-length" not in hdrs and "transfer-encoding" not in hdrs and (body or method in ("POST", "PUT", "PATCH")):
            hdrs["content-length"] = str(len(body))
        raw_path = quote(req_path, safe="/%:@!$&'()*+,;=-._~")
        scope = {
            "type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"}, "http_version": "1.1",
            "method": method, "scheme": scheme, "path": unquote(raw_path), "raw_path": raw_path.encode("ascii"),
            "root_path": "", "query_string": quote(parts.query, safe="=&;%+/:,?@!$'()*~-._").encode("ascii"),
            "headers": [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in hdrs.multi_items()],
            "client": ("testclient", 50000), "server": (host, port), "extensions": {"http.response.debug": {}},
        }
        result: dict[str, Any] = {"status": None, "headers": [], "body": bytearray(), "finished": False}

        async def run() -> None:
            done = anyio.Event()
            sent_request = False
            started = False

            async def receive() -> dict[str, Any]:
                nonlocal sent_request
                if not sent_request:
                    sent_request = True
                    return {"type": "http.request", "body": body, "more_body": False}
                await done.wait()
                return {"type": "http.disconnect"}

            async def send(message: dict[str, Any]) -> None:
                nonlocal started
                msg_type = message["type"]
                if msg_type == "http.response.start":
                    if started:
                        raise RuntimeError("ASGI app sent duplicate 'http.response.start'")
                    started = True
                    result["status"] = message["status"]
                    result["headers"] = message.get("headers", [])
                elif msg_type == "http.response.body":
                    if not started:
                        raise RuntimeError("ASGI app sent 'http.response.body' before 'http.response.start'")
                    if result["finished"]:
                        raise RuntimeError("ASGI app sent 'http.response.body' after response completed")
                    if method != "HEAD":
                        result["body"] += message.get("body", b"")
                    if not message.get("more_body", False):
                        result["finished"] = True
                        done.set()

            try:
                await self.app(scope, receive, send)
            finally:
                done.set()

        try:
            anyio.run(run)
        except Exception:
            if self.raise_server_exceptions or result["status"] is None:
                raise
        else:
            if result["status"] is None:
                raise RuntimeError("ASGI app returned without sending a response")
            if not result["finished"]:
                raise RuntimeError("ASGI app returned without completing response body")
        resp_headers = Headers([(k.decode("latin-1"), v.decode("latin-1")) for k, v in result["headers"]])
        touched: list[str] = []
        for raw in resp_headers.get_list("set-cookie"):
            touched.extend(self._store_cookie(raw, host, req_path, include_unscoped=include_unscoped))
        return Response(result["status"], resp_headers, bytes(result["body"])), touched

    def _store_cookie(self, raw: str, host: str, req_path: str = "/", *, include_unscoped: bool = True) -> list[str]:
        parts = raw.split(";")
        if "=" not in parts[0]:
            return []
        raw_name, raw_value = parts[0].split("=", 1)
        name = raw_name.strip()
        if not name:
            return []
        value = raw_value.strip()
        if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
            value = value[1:-1]

        attrs: dict[str, str] = {}
        max_age: int | None = None
        secure = False
        for seg in parts[1:]:
            seg = seg.strip()
            if not seg:
                continue
            k, sep, v = seg.partition("=")
            key = k.strip().lower()
            if key == "secure":
                secure = True
            elif sep and key == "max-age":
                parsed_ma = _parse_max_age(v.strip())
                if parsed_ma is not None:
                    max_age = parsed_ma
            elif sep and key in ("expires", "domain", "path"):
                val = v.strip()
                if key == "domain" and not val:
                    continue
                attrs[key] = val

        req_host = host.lower()
        raw_domain = attrs.get("domain", "")
        parsed_domain = _normalize_cookie_domain(raw_domain)
        if parsed_domain is None:
            return []
        domain = parsed_domain[0]
        if domain and not _domain_matches(req_host, domain):
            return []

        attr_path = attrs.get("path", "")
        cookie_path = attr_path if attr_path.startswith("/") else _default_cookie_path(req_path)

        now = datetime.now(timezone.utc)
        if max_age is not None:
            expired = max_age <= 0
        elif attrs.get("expires"):
            try:
                exp_dt = parsedate_to_datetime(attrs["expires"])
            except (TypeError, ValueError):
                exp_dt = None
            if exp_dt is not None and exp_dt.tzinfo is None:
                exp_dt = exp_dt.replace(tzinfo=timezone.utc)
            expired = exp_dt is not None and exp_dt <= now
        else:
            expired = False

        stored_domain = domain or req_host
        if expired:
            self.cookies._delete_from_server(
                name, domain=stored_domain, path=cookie_path, clear_unscoped=include_unscoped
            )
        else:
            self.cookies._set_from_server(
                name,
                value,
                domain=stored_domain,
                path=cookie_path,
                host_only=not domain or _is_ip_host(req_host),
                secure=secure,
                clear_unscoped=include_unscoped,
            )
        return [name]

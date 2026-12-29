"""Unit tests for the minimal in-process ASGI test client (`tests/asgi_client.py`)."""
from __future__ import annotations

from collections.abc import Mapping
import json
import unittest
from http.cookies import SimpleCookie
from typing import Any

from tests.asgi_client import Cookies, Headers, MAX_REDIRECTS, Response, TestClient


def _make_echo_app(routes: dict[tuple[str, str], Any] | None = None):
    """Build a minimal ASGI app that echoes request details or runs custom per-(host, path) handlers."""
    custom = routes or {}

    async def app(scope: dict[str, Any], receive: Any, send: Any) -> None:
        assert scope["type"] == "http"
        body = b""
        while True:
            msg = await receive()
            body += msg.get("body", b"")
            if not msg.get("more_body", False):
                break
        hdrs: dict[str, str] = {}
        for k, v in scope.get("headers", []):
            key = k.decode("latin-1")
            val = v.decode("latin-1")
            hdrs[key] = f"{hdrs[key]}, {val}" if key in hdrs else val
        host = (scope.get("server") or ("", 0))[0]
        path = scope["path"]
        handler = custom.get((host, path)) or custom.get(("*", path))
        if handler is not None:
            status, resp_headers, resp_body = handler(scope, hdrs, body) if callable(handler) else handler
        else:
            payload = {
                "method": scope["method"],
                "scheme": scope["scheme"],
                "server": list(scope["server"]),
                "path": path,
                "query_string": scope["query_string"].decode("latin-1"),
                "headers": hdrs,
                "body": body.decode("utf-8", errors="replace"),
            }
            status = 200
            resp_headers = [(b"content-type", b"application/json")]
            resp_body = json.dumps(payload).encode("utf-8")
        await send({"type": "http.response.start", "status": status, "headers": resp_headers})
        await send({"type": "http.response.body", "body": resp_body, "more_body": False})

    return app


class TestAsgiClientParams(unittest.TestCase):
    def setUp(self) -> None:
        self.client = TestClient(_make_echo_app())

    def test_params_with_fragment_keeps_query_before_fragment(self) -> None:
        resp = self.client.get("/items#section", params={"a": "1", "b": "two"})
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["path"], "/items")
        self.assertEqual(data["query_string"], "a=1&b=two")

    def test_params_with_existing_query_and_fragment(self) -> None:
        resp = self.client.get("/items?x=0#sec", params={"a": "1"})
        self.assertEqual(resp.json()["query_string"], "x=0&a=1")

    def test_params_with_trailing_question_mark_avoids_double_question_mark(self) -> None:
        resp = self.client.get("/items?", params={"a": "1"})
        self.assertEqual(resp.json()["query_string"], "a=1")

    def test_params_with_trailing_question_mark_and_fragment(self) -> None:
        resp = self.client.get("/items?#sec", params={"a": "1"})
        self.assertEqual(resp.json()["query_string"], "a=1")

    def test_params_with_trailing_ampersand_and_blank_value(self) -> None:
        resp = self.client.get("/items?blank=&", params={"a": "1"})
        self.assertEqual(resp.json()["query_string"], "blank=&a=1")


class TestAsgiClientCookies(unittest.TestCase):
    def test_cookies_dict_and_set_api(self) -> None:
        client = TestClient(_make_echo_app())
        self.assertIsInstance(client.cookies, Cookies)
        self.assertIsInstance(client.cookies, dict)

        client.cookies["a"] = "1"
        client.cookies.set("b", "2", domain="testserver", path="/")
        self.assertEqual(client.cookies["a"], "1")
        self.assertEqual(client.cookies["b"], "2")
        self.assertEqual(dict(client.cookies), {"a": "1", "b": "2"})

        resp = client.get("/echo")
        cookie_hdr = resp.json()["headers"]["cookie"]
        self.assertIn("a=1", cookie_hdr)
        self.assertIn("b=2", cookie_hdr)

        client.cookies.delete("b")
        self.assertNotIn("b", client.cookies)
        client.cookies.clear()
        self.assertEqual(len(client.cookies), 0)

    def test_max_age_expiration_rules(self) -> None:
        client = TestClient(_make_echo_app({
            ("*", "/set"): (200, [
                (b"set-cookie", b"a=1; Max-Age=60"),
                (b"set-cookie", b"b=2; Max-Age=60"),
                (b"set-cookie", b"c=3; Max-Age=60"),
            ], b"ok"),
            ("*", "/expire"): (200, [
                (b"set-cookie", b"a=still; Max-Age=-42"),
                (b"set-cookie", b"b=still; Max-Age=0"),
                # Max-Age > 0 overrides past Expires per RFC 6265
                (b"set-cookie", b"c=kept; Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT"),
                # Max-Age <= 0 overrides future Expires per RFC 6265
                (b"set-cookie", b"d=gone; Max-Age=-5; Expires=Wed, 01 Jan 2099 00:00:00 GMT"),
            ], b"ok"),
        }))
        client.get("/set")
        self.assertEqual(dict(client.cookies), {"a": "1", "b": "2", "c": "3"})
        client.cookies["d"] = "4"

        client.get("/expire")
        self.assertNotIn("a", client.cookies)
        self.assertNotIn("b", client.cookies)
        self.assertEqual(client.cookies["c"], "kept")
        self.assertNotIn("d", client.cookies)

    def test_expires_past_nonempty_and_future_empty(self) -> None:
        client = TestClient(_make_echo_app({
            ("*", "/step"): (200, [
                # Non-empty value with past Expires MUST expire
                (b"set-cookie", b"past_nonempty=val; Expires=Thu, 01 Jan 1970 00:00:00 GMT"),
                # Empty value with future Expires MUST NOT expire
                (b"set-cookie", b"future_empty=; Expires=Wed, 01 Jan 2099 00:00:00 GMT"),
                # Invalid Max-Age falls through to past Expires
                (b"set-cookie", b"bad_ma=val; Max-Age=notanint; Expires=Thu, 01 Jan 1970 00:00:00 GMT"),
            ], b"ok"),
        }))
        client.cookies["past_nonempty"] = "old"
        client.cookies["bad_ma"] = "old"
        client.get("/step")
        self.assertNotIn("past_nonempty", client.cookies)
        self.assertNotIn("bad_ma", client.cookies)
        self.assertIn("future_empty", client.cookies)
        self.assertEqual(client.cookies["future_empty"], "")

    def test_secure_cookie_not_sent_over_http_but_sent_over_https(self) -> None:
        client = TestClient(_make_echo_app({
            ("*", "/set"): (200, [(b"set-cookie", b"sec=secret; Secure"), (b"set-cookie", b"plain=open")], b"ok"),
        }))
        client.get("/set")
        self.assertEqual(client.cookies["sec"], "secret")
        self.assertEqual(client.cookies["plain"], "open")

        http_resp = client.get("http://testserver/echo")
        self.assertEqual(http_resp.json()["headers"].get("cookie"), "plain=open")

        https_resp = client.get("https://testserver/echo")
        https_cookie = https_resp.json()["headers"].get("cookie", "")
        self.assertIn("sec=secret", https_cookie)
        self.assertIn("plain=open", https_cookie)

    def test_cookie_quoting_preserves_special_characters(self) -> None:
        client = TestClient(_make_echo_app())
        client.cookies["special"] = 'a;b "c"'
        client.cookies["other"] = "ok"

        resp = client.get("/echo")
        raw_cookie = resp.json()["headers"]["cookie"]
        parsed: SimpleCookie = SimpleCookie()
        parsed.load(raw_cookie)
        self.assertEqual(parsed["special"].value, 'a;b "c"')
        self.assertEqual(parsed["other"].value, "ok")

    def test_redirect_set_cookie_takes_precedence_over_extra_cookies(self) -> None:
        client = TestClient(_make_echo_app({
            ("*", "/hop0"): (302, [
                (b"location", b"/hop1"),
                (b"set-cookie", b"session=new"),
                (b"set-cookie", b"dropme=; Max-Age=0"),
            ], b""),
        }))
        resp = client.get("/hop0", cookies={"session": "old", "dropme": "stale", "keep": "yes"})
        self.assertEqual(resp.status_code, 200)
        parsed: SimpleCookie = SimpleCookie()
        parsed.load(resp.json()["headers"].get("cookie", ""))
        self.assertEqual(parsed["session"].value, "new")
        self.assertEqual(parsed["keep"].value, "yes")
        self.assertNotIn("dropme", parsed)

    def test_foreign_domain_set_cookie_is_rejected_for_set_and_delete(self) -> None:
        client = TestClient(_make_echo_app({
            ("testserver", "/login"): (200, [(b"set-cookie", b"auth=legit")], b"ok"),
            ("other.example", "/attack"): (200, [
                (b"set-cookie", b"auth=; Domain=testserver; Max-Age=0"),
                (b"set-cookie", b"injected=evil; Domain=testserver"),
            ], b"ok"),
        }))
        client.get("http://testserver/login")
        self.assertEqual(client.cookies["auth"], "legit")

        client.get("http://other.example/attack")
        self.assertEqual(client.cookies["auth"], "legit")
        self.assertNotIn("injected", client.cookies)

    def test_domain_and_host_only_cookie_matching_boundaries(self) -> None:
        client = TestClient(_make_echo_app({
            ("sub.example.com", "/set-dom"): (200, [(b"set-cookie", b"dom=1; Domain=.example.com")], b"ok"),
            ("testserver", "/set-ho"): (200, [(b"set-cookie", b"hostonly=2")], b"ok"),
        }))
        client.get("http://sub.example.com/set-dom")
        client.get("http://testserver/set-ho")

        self.assertEqual(client.get("http://example.com/echo").json()["headers"].get("cookie"), "dom=1")
        self.assertEqual(client.get("http://sub.example.com/echo").json()["headers"].get("cookie"), "dom=1")
        self.assertNotIn("cookie", client.get("http://evilexample.com/echo").json()["headers"])

        self.assertEqual(client.get("http://testserver/echo").json()["headers"].get("cookie"), "hostonly=2")
        self.assertNotIn("cookie", client.get("http://sub.testserver/echo").json()["headers"])

    def test_non_ascii_latin1_max_age_is_ignored_without_crashing(self) -> None:
        client = TestClient(_make_echo_app({
            ("*", "/ma"): (200, [
                (b"set-cookie", b'kept=ok; Max-Age="\xb2"'),
                (b"set-cookie", b"unquoted=ok; Max-Age=\xb2"),
                (b"set-cookie", b'expired=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age="\xb2"'),
            ], b"ok"),
        }))
        client.cookies["expired"] = "before"
        resp = client.get("/ma")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(client.cookies["kept"], "ok")
        self.assertEqual(client.cookies["unquoted"], "ok")
        self.assertNotIn("expired", client.cookies)

    def test_cookies_metadata_cleanup_on_dict_mutations(self) -> None:
        client = TestClient(_make_echo_app({
            ("*", "/set"): (200, [
                (b"set-cookie", b"a=1; Secure"),
                (b"set-cookie", b"b=2; Secure"),
                (b"set-cookie", b"c=3; Secure"),
                (b"set-cookie", b"d=4; Secure"),
                (b"set-cookie", b"e=5; Secure"),
            ], b"ok"),
        }))
        client.get("/set")
        # All 5 are Secure, so none sent over HTTP initially
        self.assertNotIn("cookie", client.get("http://testserver/echo").json()["headers"])

        # Overwriting via __setitem__, update, and |= clears Secure metadata
        client.cookies["a"] = "1b"
        client.cookies.update({"b": "2b"})
        client.cookies |= {"c": "3b"}
        del client.cookies["d"]
        self.assertEqual(client.cookies.pop("e"), "5")

        self.assertFalse(any(name == "d" for _, _, name in client.cookies._store))
        self.assertFalse(any(name == "e" for _, _, name in client.cookies._store))
        http_cookie = client.get("http://testserver/echo").json()["headers"].get("cookie", "")
        self.assertIn("a=1b", http_cookie)
        self.assertIn("b=2b", http_cookie)
        self.assertIn("c=3b", http_cookie)
        self.assertNotIn("d=", http_cookie)
        self.assertNotIn("e=", http_cookie)


class TestAsgiClientRedirects(unittest.TestCase):
    def test_cross_origin_redirect_strips_sensitive_headers_and_recomputes_host(self) -> None:
        client = TestClient(_make_echo_app({
            ("testserver", "/start"): (302, [
                (b"location", b"http://other.example:8080/hop1"),
                (b"set-cookie", b"origin_a=from_a"),
            ], b""),
            ("other.example", "/hop1"): (302, [(b"location", b"http://third.example/final")], b""),
        }))
        client.cookies["unscoped"] = "secret"
        caller_headers = {
            "Authorization": "Bearer topsecret",
            "Cookie": "explicit=1",
            "X-Litdesk-Token": "tok-123",
            "Host": "testserver",
            "X-Custom": "keep-me",
        }
        caller_snapshot = dict(caller_headers)

        resp = client.get("/start", headers=caller_headers, cookies={"extra": "2"})
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        hdrs = data["headers"]
        self.assertNotIn("authorization", hdrs)
        self.assertNotIn("cookie", hdrs)
        self.assertNotIn("x-litdesk-token", hdrs)
        self.assertEqual(hdrs["host"], "third.example")
        self.assertEqual(hdrs["x-custom"], "keep-me")
        # Caller dict must never be mutated
        self.assertEqual(caller_headers, caller_snapshot)

    def test_cross_origin_scheme_or_port_change_strips_sensitive_headers(self) -> None:
        client = TestClient(_make_echo_app({
            ("*", "/https"): (307, [(b"location", b"https://testserver/dest")], b""),
            ("*", "/port"): (301, [(b"location", b"http://testserver:9000/dest")], b""),
        }))
        sensitive = {
            "Authorization": "Bearer secret",
            "Cookie": "raw=1",
            "X-Litdesk-Token": "tok",
            "Host": "testserver",
            "X-Trace": "ok",
        }

        for path, expected_host in (("/https", "testserver"), ("/port", "testserver:9000")):
            resp = client.get(path, headers=sensitive)
            hdrs = resp.json()["headers"]
            self.assertNotIn("authorization", hdrs)
            self.assertNotIn("cookie", hdrs)
            self.assertNotIn("x-litdesk-token", hdrs)
            self.assertEqual(hdrs["host"], expected_host)
            self.assertEqual(hdrs["x-trace"], "ok")

    def test_same_origin_redirect_preserves_headers_and_cookies(self) -> None:
        client = TestClient(_make_echo_app({
            ("*", "/start"): (302, [(b"location", b"http://testserver:80/dest")], b""),
        }))
        resp = client.get(
            "/start",
            headers={
                "Authorization": "Bearer same-origin",
                "X-Litdesk-Token": "tok-same",
                "X-Custom": "yes",
            },
            cookies={"sid": "abc"},
        )
        hdrs = resp.json()["headers"]
        self.assertEqual(hdrs["authorization"], "Bearer same-origin")
        self.assertEqual(hdrs["x-litdesk-token"], "tok-same")
        self.assertEqual(hdrs["x-custom"], "yes")
        self.assertEqual(hdrs["cookie"], "sid=abc")

    def test_redirect_chain_a_to_b_to_a_and_protocol_relative_redirect(self) -> None:
        client = TestClient(_make_echo_app({
            ("testserver", "/a"): (302, [(b"location", b"http://other.example/bounce")], b""),
            ("other.example", "/bounce"): (302, [(b"location", b"http://testserver/echo")], b""),
            ("testserver", "/proto"): (302, [(b"location", b"//other.example/dest")], b""),
        }))
        sensitive = {
            "Authorization": "Bearer secret",
            "Cookie": "raw=1",
            "X-Litdesk-Token": "tok",
            "Host": "testserver",
            "X-Keep": "ok",
        }

        # A -> B -> A: headers stripped on A -> B remain stripped on B -> A; Host recomputed for A
        resp_aba = client.get("/a", headers=sensitive)
        hdrs_aba = resp_aba.json()["headers"]
        self.assertNotIn("authorization", hdrs_aba)
        self.assertNotIn("cookie", hdrs_aba)
        self.assertNotIn("x-litdesk-token", hdrs_aba)
        self.assertEqual(hdrs_aba["host"], "testserver")
        self.assertEqual(hdrs_aba["x-keep"], "ok")

        # Protocol-relative //other.example/dest is cross-origin
        resp_rel = client.get("/proto", headers=sensitive)
        hdrs_rel = resp_rel.json()["headers"]
        self.assertNotIn("authorization", hdrs_rel)
        self.assertNotIn("cookie", hdrs_rel)
        self.assertNotIn("x-litdesk-token", hdrs_rel)
        self.assertEqual(hdrs_rel["host"], "other.example")
        self.assertEqual(hdrs_rel["x-keep"], "ok")


class TestAsgiClientResponseText(unittest.TestCase):
    def test_valid_charset_decodes_properly(self) -> None:
        resp = Response(200, Headers({"content-type": "text/plain; charset=latin-1"}), b"caf\xe9")
        self.assertEqual(resp.text, "café")

    def test_empty_and_unknown_charset_fall_back_to_utf8_replace(self) -> None:
        for ctype in (
            "text/plain; charset=",
            'text/plain; charset=""',
            "text/plain; charset=no-such-encoding-xyz",
            "text/plain; charset=base64",
            "text/plain; charset=utf-8\x00",
        ):
            resp = Response(200, Headers({"content-type": ctype}), b"hello \xff world")
            self.assertEqual(resp.text, "hello \ufffd world", f"failed for {ctype!r}")

    def test_quoted_param_with_charset_substring_does_not_fool_text_decoder(self) -> None:
        utf8_bytes = "café".encode("utf-8")
        resp_quoted = Response(
            200, Headers({"content-type": 'text/plain; filename="a;charset=latin-1"'}), utf8_bytes
        )
        self.assertEqual(resp_quoted.text, "café")

        resp_real = Response(
            200,
            Headers({"content-type": 'text/plain; filename="a;charset=utf-8"; charset=latin-1'}),
            b"caf\xe9",
        )
        self.assertEqual(resp_real.text, "café")

    def test_response_json_decodes_utf8_bom(self) -> None:
        resp = Response(
            200,
            Headers({"content-type": "application/json"}),
            b'\xef\xbb\xbf{"ok":true,"label":"caf\xc3\xa9"}',
        )
        self.assertEqual(resp.json(), {"ok": True, "label": "café"})


class TestAsgiClientCookieScopingAndParser(unittest.TestCase):
    def test_unattributed_cross_origin_cookie_collision_and_deletion_are_isolated(self) -> None:
        client = TestClient(_make_echo_app({
            ("testserver", "/login"): (200, [(b"set-cookie", b"auth=legit")], b"ok"),
            ("other.example", "/expire"): (200, [(b"set-cookie", b"auth=; Max-Age=0")], b"ok"),
            ("other.example", "/set"): (200, [(b"set-cookie", b"auth=other")], b"ok"),
        }))
        client.get("http://testserver/login")
        self.assertEqual(client.get("http://testserver/echo").json()["headers"].get("cookie"), "auth=legit")

        # Unattributed expiration from other.example must not delete testserver's cookie
        client.get("http://other.example/expire")
        self.assertEqual(client.get("http://testserver/echo").json()["headers"].get("cookie"), "auth=legit")
        self.assertEqual(client.cookies["auth"], "legit")

        # Unattributed set from other.example must not overwrite testserver's cookie
        client.get("http://other.example/set")
        self.assertEqual(client.get("http://testserver/echo").json()["headers"].get("cookie"), "auth=legit")
        self.assertEqual(client.get("http://other.example/echo").json()["headers"].get("cookie"), "auth=other")

        # Expiring on other.example deletes only other.example's cookie and keeps testserver's
        client.get("http://other.example/expire")
        self.assertNotIn("cookie", client.get("http://other.example/echo").json()["headers"])
        self.assertEqual(client.get("http://testserver/echo").json()["headers"].get("cookie"), "auth=legit")
        self.assertEqual(client.cookies["auth"], "legit")

    def test_path_scoping_default_path_specificity_and_path_scoped_deletion(self) -> None:
        client = TestClient(_make_echo_app({
            ("*", "/set-root"): (200, [(b"set-cookie", b"tok=root; Path=/")], b"ok"),
            # No Path attribute on /admin/login -> RFC 6265 §5.1.4 default path "/admin"
            # Relative Path=noslash also falls back to default path "/admin"
            ("*", "/admin/login"): (200, [(b"set-cookie", b"tok=admin"), (b"set-cookie", b"rel=ok; Path=noslash")], b"ok"),
            ("*", "/admin/sub/login"): (200, [(b"set-cookie", b"tok=sub; Path=/admin/sub")], b"ok"),
            ("*", "/admin/logout"): (200, [(b"set-cookie", b"tok=; Path=/admin; Max-Age=0")], b"ok"),
        }))
        client.get("/set-root")
        client.get("/admin/login")
        client.get("/admin/sub/login")

        # Root and non-prefix-boundary sibling "/administrator" only get Path=/ cookie
        self.assertEqual(client.get("/").json()["headers"].get("cookie"), "tok=root")
        self.assertEqual(client.get("/administrator").json()["headers"].get("cookie"), "tok=root")

        # /admin/panel gets /admin cookies before / cookies (RFC 6265 §5.4)
        admin_cookie = client.get("/admin/panel").json()["headers"]["cookie"]
        self.assertEqual(admin_cookie, "tok=admin; rel=ok; tok=root")

        # /admin/sub/page orders /admin/sub > /admin > /
        sub_cookie = client.get("/admin/sub/page").json()["headers"]["cookie"]
        self.assertEqual(sub_cookie, "tok=sub; tok=admin; rel=ok; tok=root")

        # Path-scoped deletion removes only Path=/admin entry
        client.get("/admin/logout")
        self.assertEqual(client.get("/admin/sub/page").json()["headers"]["cookie"], "tok=sub; rel=ok; tok=root")
        self.assertEqual(client.get("/").json()["headers"]["cookie"], "tok=root")

    def test_unknown_set_cookie_attributes_and_quoted_values_are_parsed_safely(self) -> None:
        client = TestClient(_make_echo_app({
            ("*", "/modern"): (200, [
                (b"set-cookie", b"sid=abc123; Priority=High; Partitioned; HttpOnly; SameSite=Lax; Path=/"),
                (b"set-cookie", b'quoted="hello world"; Priority=Medium'),
                (b"set-cookie", b"=missing_name"),
                (b"set-cookie", b"no_equals_sign"),
            ], b"ok"),
        }))
        client.get("/modern")
        self.assertEqual(dict(client.cookies), {"sid": "abc123", "quoted": "hello world"})
        self.assertNotIn("Priority", client.cookies)
        self.assertNotIn("Partitioned", client.cookies)
        self.assertNotIn("SameSite", client.cookies)

    def test_domain_validation_rejects_dot_only_double_dot_and_ip_suffix(self) -> None:
        client = TestClient(_make_echo_app({
            ("sub.example.com", "/bad"): (200, [
                (b"set-cookie", b"dot=1; Domain=."),
                (b"set-cookie", b"ddot=1; Domain=.."),
                (b"set-cookie", b"dbl=1; Domain=..example.com"),
                (b"set-cookie", b"good=ok; Domain=.example.com"),
            ], b"ok"),
            ("127.0.0.1", "/ip"): (200, [
                (b"set-cookie", b"bad_ip=1; Domain=0.0.1"),
                (b"set-cookie", b"bad_ip_dot=1; Domain=.0.0.1"),
                (b"set-cookie", b"exact_ip=ok; Domain=127.0.0.1"),
            ], b"ok"),
            ("::1", "/v6"): (200, [
                (b"set-cookie", b"bad_v6=1; Domain=1"),
                (b"set-cookie", b"exact_v6=ok; Domain=::1"),
            ], b"ok"),
        }))
        client.get("http://sub.example.com/bad")
        self.assertNotIn("dot", client.cookies)
        self.assertNotIn("ddot", client.cookies)
        self.assertNotIn("dbl", client.cookies)
        self.assertEqual(client.cookies["good"], "ok")

        client.get("http://127.0.0.1/ip")
        self.assertNotIn("bad_ip", client.cookies)
        self.assertNotIn("bad_ip_dot", client.cookies)
        self.assertEqual(client.get("http://127.0.0.1/echo").json()["headers"].get("cookie"), "exact_ip=ok")
        self.assertNotIn("cookie", client.get("http://127.0.0.2/echo").json()["headers"])

        client.get("http://[::1]/v6")
        self.assertNotIn("bad_v6", client.cookies)
        self.assertEqual(client.get("http://[::1]/echo").json()["headers"].get("cookie"), "exact_v6=ok")

    def test_subdomain_of_ip_cannot_plant_cookie_for_ip_host(self) -> None:
        client = TestClient(
            _make_echo_app({("evil.127.0.0.1", "/plant"): (200, [(b"set-cookie", b"x=1; Domain=127.0.0.1")], b"ok")})
        )
        client.get("http://evil.127.0.0.1/plant")
        self.assertNotIn("x", client.cookies)
        self.assertNotIn("cookie", client.get("http://127.0.0.1/echo").json()["headers"])

    def test_cookies_set_host_only_vs_subdomain_delete_copy_and_update(self) -> None:
        jar = Cookies()
        jar.set("ho", "1", domain="testserver", path="/app", secure=True)
        jar.set("sub", "2", domain=".testserver", path="/")
        jar.set("ho", "root", domain="testserver", path="/")

        with self.assertRaises(ValueError):
            jar.set("bad1", "x", domain=".")
        with self.assertRaises(ValueError):
            jar.set("bad2", "x", domain="..")
        with self.assertRaises(ValueError):
            jar.set("bad3", "x", domain="..testserver")

        # host-only matches testserver only; leading-dot matches subdomains too
        self.assertEqual(jar.for_request("https", "testserver", "/app/x"), [("ho", "1"), ("sub", "2"), ("ho", "root")])
        self.assertEqual(jar.for_request("http", "testserver", "/app/x"), [("sub", "2"), ("ho", "root")])
        self.assertEqual(jar.for_request("https", "a.testserver", "/app/x"), [("sub", "2")])
        self.assertEqual(jar.for_request("https", "eviltestserver", "/app/x"), [])

        # copy() returns a Cookies preserving scoped metadata independently
        copied = jar.copy()
        self.assertIsInstance(copied, Cookies)
        self.assertEqual(copied.for_request("https", "testserver", "/app/x"), [("ho", "1"), ("sub", "2"), ("ho", "root")])
        copied.delete("ho", domain="testserver", path="/app")
        self.assertEqual(copied.for_request("https", "testserver", "/app/x"), [("sub", "2"), ("ho", "root")])
        self.assertEqual(jar.for_request("https", "testserver", "/app/x"), [("ho", "1"), ("sub", "2"), ("ho", "root")])

        # update(other_cookies) and |= preserve scoped metadata
        merged = Cookies()
        merged.update(jar)
        self.assertEqual(merged.for_request("https", "testserver", "/app/x"), [("ho", "1"), ("sub", "2"), ("ho", "root")])
        self.assertEqual(merged.for_request("http", "testserver", "/app/x"), [("sub", "2"), ("ho", "root")])

        merged_or = Cookies()
        merged_or |= jar
        self.assertEqual(merged_or.for_request("https", "a.testserver", "/"), [("sub", "2")])

        # delete(name, domain=..., path=...) scoping
        jar.delete("ho", domain="other.example", path="/app")
        self.assertEqual(jar.for_request("https", "testserver", "/app/x"), [("ho", "1"), ("sub", "2"), ("ho", "root")])
        jar.delete("ho", path="/app")
        self.assertEqual(jar.for_request("https", "testserver", "/app/x"), [("sub", "2"), ("ho", "root")])
        jar.delete("ho")
        self.assertNotIn("ho", jar)

    def test_reserved_cookie_name_with_special_characters_round_trips_cleanly(self) -> None:
        client = TestClient(_make_echo_app())
        client.cookies["path"] = 'a; b "c"'
        client.cookies["other"] = "ok"

        resp = client.get("/echo")
        cookie_hdr = resp.json()["headers"]["cookie"]
        self.assertTrue(cookie_hdr.startswith('path="'))
        self.assertTrue(cookie_hdr.endswith('"; other=ok'))
        # Decode the quoted path cookie value via SimpleCookie (under a non-reserved key) to verify lossless round-trip
        parsed: SimpleCookie = SimpleCookie()
        parsed.load("x" + cookie_hdr[len("path") :])
        self.assertEqual(parsed["x"].value, 'a; b "c"')
        self.assertEqual(parsed["other"].value, "ok")


class TestAsgiClientHeaders(unittest.TestCase):
    def test_headers_mapping_protocol_and_mutations(self) -> None:
        h = Headers([("X-Test", "one"), ("x-test", "two"), ("Accept", "*/*")])
        self.assertIsInstance(h, Mapping)
        self.assertEqual(h["x-test"], "one, two")
        self.assertEqual(h.keys(), ["x-test", "accept"])
        self.assertEqual(h.values(), ["one, two", "*/*"])
        self.assertEqual(h.items(), [("x-test", "one, two"), ("accept", "*/*")])
        self.assertEqual(h, Headers([("x-test", "two"), ("X-Test", "one"), ("accept", "*/*")]))
        self.assertEqual(h, {"X-Test": "one, two", "accept": "*/*"})
        self.assertNotEqual(h, Headers([("x-test", "one, two"), ("accept", "*/*")]))

        # copy() is independent
        h2 = h.copy()
        self.assertIsInstance(h2, Headers)
        self.assertEqual(h2, h)
        h2["X-Extra"] = "3"
        self.assertNotIn("x-extra", h)

        # setdefault() is case-insensitive
        self.assertEqual(h.setdefault("ACCEPT", "text/plain"), "*/*")
        self.assertEqual(h.setdefault("X-New", "val"), "val")
        self.assertEqual(h["x-new"], "val")

        # pop() raises KeyError when missing without default, returns default when provided
        self.assertEqual(h.pop("X-TEST"), "one, two")
        self.assertNotIn("x-test", h)
        self.assertIsNone(h.pop("x-test", None))
        with self.assertRaises(KeyError):
            h.pop("x-test")

        # __delitem__ is case-insensitive and raises KeyError on missing
        del h["X-NEW"]
        self.assertNotIn("x-new", h)
        with self.assertRaises(KeyError):
            del h["x-new"]


class TestAsgiClientRequestRedirectAndProtocol(unittest.TestCase):
    def test_raw_query_string_params_and_buffer_data_types(self) -> None:
        client = TestClient(_make_echo_app())

        resp_q = client.get("/items?x=0#frag", params="a=1&b=2&blank=")
        self.assertEqual(resp_q.json()["query_string"], "x=0&a=1&b=2&blank=")

        resp_ba = client.post("/upload", data=bytearray(b"hello bytearray"))
        self.assertEqual(resp_ba.json()["body"], "hello bytearray")
        self.assertNotIn("content-type", resp_ba.json()["headers"])

        resp_mv = client.post("/upload", data=memoryview(b"hello memoryview"))
        self.assertEqual(resp_mv.json()["body"], "hello memoryview")
        self.assertNotIn("content-type", resp_mv.json()["headers"])

    def test_redirect_post_to_get_strips_encoding_headers_and_307_308_preserve_body(self) -> None:
        client = TestClient(_make_echo_app({
            ("*", "/r302"): (302, [(b"location", b" /dest "), (b"location", b"/ignored")], b""),
            ("*", "/r307"): (307, [(b"location", b"/dest")], b""),
            ("*", "/r308"): (308, [(b"location", b"/dest")], b""),
        }))
        req_hdrs = {"Content-Type": "text/plain", "Content-Encoding": "gzip", "Transfer-Encoding": "chunked"}

        resp_302 = client.post("/r302", content=b"payload", headers=req_hdrs)
        data_302 = resp_302.json()
        self.assertEqual(data_302["path"], "/dest")
        self.assertEqual(data_302["method"], "GET")
        self.assertEqual(data_302["body"], "")
        for stripped in ("content-type", "content-length", "content-encoding", "transfer-encoding"):
            self.assertNotIn(stripped, data_302["headers"])

        for path in ("/r307", "/r308"):
            resp_keep = client.post(path, content=b"payload", headers={"Content-Type": "text/plain", "Content-Encoding": "gzip"})
            data_keep = resp_keep.json()
            self.assertEqual(data_keep["method"], "POST")
            self.assertEqual(data_keep["body"], "payload")
            self.assertEqual(data_keep["headers"]["content-type"], "text/plain")
            self.assertEqual(data_keep["headers"]["content-encoding"], "gzip")

    def test_non_http_redirect_schemes_are_rejected(self) -> None:
        for bad_loc in (
            b"javascript:alert(1)",
            b"file:///etc/passwd",
            b"ftp://example.com/resource",
            b"ftp://example.com:badport/resource",
        ):
            client = TestClient(_make_echo_app({("*", "/go"): (302, [(b"location", bad_loc)], b"")}))
            with self.assertRaisesRegex(ValueError, "unsupported redirect scheme"):
                client.get("/go")

    def test_head_strips_body_follow_redirects_false_and_max_redirects(self) -> None:
        client = TestClient(_make_echo_app({
            ("*", "/loop"): (302, [(b"location", b"/loop")], b""),
            ("*", "/body"): (200, [(b"content-length", b"5")], b"hello"),
        }))

        head_resp = client.head("/body")
        self.assertEqual(head_resp.status_code, 200)
        self.assertEqual(head_resp.content, b"")
        self.assertEqual(head_resp.headers["content-length"], "5")

        no_follow = client.get("/loop", follow_redirects=False)
        self.assertEqual(no_follow.status_code, 302)
        self.assertEqual(no_follow.headers["location"], "/loop")

        with self.assertRaisesRegex(RuntimeError, f"exceeded {MAX_REDIRECTS} redirects"):
            client.get("/loop")

    def test_raise_server_exceptions_true_vs_false(self) -> None:
        async def app_500_then_raise(_scope: dict[str, Any], _receive: Any, send: Any) -> None:
            await send({"type": "http.response.start", "status": 500, "headers": [(b"content-type", b"text/plain")]})
            await send({"type": "http.response.body", "body": b"boom", "more_body": False})
            raise ZeroDivisionError("server crash")

        async def app_raise_before_start(_scope: dict[str, Any], _receive: Any, _send: Any) -> None:
            raise ValueError("early crash")

        with self.assertRaises(ZeroDivisionError):
            TestClient(app_500_then_raise, raise_server_exceptions=True).get("/")

        resp = TestClient(app_500_then_raise, raise_server_exceptions=False).get("/")
        self.assertEqual(resp.status_code, 500)
        self.assertEqual(resp.text, "boom")

        with self.assertRaises(ValueError):
            TestClient(app_raise_before_start, raise_server_exceptions=False).get("/")

    def test_asgi_scope_spec_version_and_send_state_machine(self) -> None:
        seen_asgi: dict[str, Any] = {}

        async def ok_app(scope: dict[str, Any], _receive: Any, send: Any) -> None:
            seen_asgi.update(scope["asgi"])
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"a", "more_body": True})
            await send({"type": "http.response.body", "body": b"b", "more_body": False})

        resp = TestClient(ok_app).get("/")
        self.assertEqual(resp.content, b"ab")
        self.assertEqual(seen_asgi, {"version": "3.0", "spec_version": "2.3"})

        async def body_before_start(_scope: dict[str, Any], _receive: Any, send: Any) -> None:
            await send({"type": "http.response.body", "body": b"early", "more_body": False})

        async def duplicate_start(_scope: dict[str, Any], _receive: Any, send: Any) -> None:
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.start", "status": 200, "headers": []})

        async def body_after_finish(_scope: dict[str, Any], _receive: Any, send: Any) -> None:
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"done", "more_body": False})
            await send({"type": "http.response.body", "body": b"extra", "more_body": False})

        for bad_app in (body_before_start, duplicate_start, body_after_finish):
            with self.assertRaises(RuntimeError):
                TestClient(bad_app).get("/")

    def test_headers_eq_rejects_case_colliding_dict_and_ip_cookie_no_suffix_leak(self) -> None:
        h = Headers([("X-A", "1"), ("X-B", "2")])
        self.assertNotEqual(h, {"x-a": "1", "X-A": "1"})
        self.assertEqual(h, {"x-a": "1", "x-b": "2"})

        app = _make_echo_app({
            ("127.0.0.1", "/set-ip"): (
                200,
                [(b"set-cookie", b"exact_ip=ok; Domain=127.0.0.1; Path=/")],
                b"ok",
            ),
            ("127.0.0.1", "/expire-malformed-dup"): (
                200,
                [(b"set-cookie", b"exact_ip=ok; Domain=127.0.0.1; Path=/; Max-Age=0; Max-Age=bogus")],
                b"ok",
            ),
        })

        client = TestClient(app, base_url="http://127.0.0.1")
        client.get("/set-ip")
        client.cookies.set("manual_ip", "v", domain=".127.0.0.1", path="/")
        self.assertIn("exact_ip=ok", client.get("http://127.0.0.1/echo").json()["headers"].get("cookie", ""))
        self.assertIn("manual_ip=v", client.get("http://127.0.0.1/echo").json()["headers"].get("cookie", ""))
        self.assertEqual(client.get("http://evil.127.0.0.1/echo").json()["headers"].get("cookie", ""), "")

        client.get("/expire-malformed-dup")
        self.assertNotIn("exact_ip=", client.get("http://127.0.0.1/echo").json()["headers"].get("cookie", ""))

    def test_transfer_encoding_does_not_inject_content_length(self) -> None:
        client = TestClient(_make_echo_app())

        resp = client.post("/echo", content=b"payload", headers={"Transfer-Encoding": "chunked"})
        hdrs = resp.json()["headers"]
        self.assertEqual(hdrs["transfer-encoding"], "chunked")
        self.assertNotIn("content-length", hdrs)

        resp_empty = client.post("/echo", headers={"transfer-encoding": "chunked"})
        hdrs_empty = resp_empty.json()["headers"]
        self.assertEqual(hdrs_empty["transfer-encoding"], "chunked")
        self.assertNotIn("content-length", hdrs_empty)

        resp_plain = client.post("/echo", content=b"payload")
        self.assertEqual(resp_plain.json()["headers"]["content-length"], "7")

    def test_incomplete_response_body_raises_runtime_error(self) -> None:
        async def start_only_app(_scope: dict[str, Any], _receive: Any, send: Any) -> None:
            await send({"type": "http.response.start", "status": 200, "headers": []})

        async def unclosed_stream_app(_scope: dict[str, Any], _receive: Any, send: Any) -> None:
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"partial", "more_body": True})

        async def empty_204_app(_scope: dict[str, Any], _receive: Any, send: Any) -> None:
            await send({"type": "http.response.start", "status": 204, "headers": []})
            await send({"type": "http.response.body", "body": b""})

        for bad_app in (start_only_app, unclosed_stream_app):
            with self.assertRaisesRegex(RuntimeError, "without completing response body"):
                TestClient(bad_app).get("/")

        resp = TestClient(empty_204_app).get("/")
        self.assertEqual(resp.status_code, 204)
        self.assertEqual(resp.content, b"")


if __name__ == "__main__":
    unittest.main()

"""A mock OpenCode v2 server: the /api endpoints and the /api/event stream (server-sent events) litkit.agent uses,
with bodies, events and their order as recorded from OpenCode 2.5.1 (a tool call asking permission, reject,
always with saved approvals, retries, interrupts, a background subagent in a child session, a question with its answer
or dismissal). Agents have no shell: a turn calls a litkit tool, an edit that asks, or the question tool.

    with MockOpenCode() as oc:        # oc.url: http://127.0.0.1:<port>
        oc.answer = "text"            # the assistant's final answer of each turn
        oc.ask = True                 # each turn's edit asks permission and waits for the reply (or an interrupt)
        oc.ask = "question"           # each turn asks you `oc.questions` (a form) and waits: answer, dismiss, interrupt
        oc.work = fn                  # called during each turn, e.g. a job writing into the vault (oc.working: its session)
        oc.error = "overloaded"       # the execution fails with this error
        oc.retries = 3                # the model call fails and is retried this often first (an interrupt ends it)
        oc.delay = 1.0                # each execution thinks this long first (an interrupt ends it)
        oc.child = "verifier"         # the turn launches this subagent in a child session (in the background, as
                                      # v2 does): the parent ends, the child works (and asks), the parent resumes
        oc.fail["command"] = 500      # this endpoint (last path segment) answers with that HTTP status
        oc.directory = "/vault"       # sessions report this location (unset: none, as litdesk then checks nothing)
    GET /api/session lists sessions, newest first (?parentID=: its children; ?limit=). oc.requests: [(method, path,
    query, body)]; oc.replies: {permission or form id: reply body, or {"message"} when dismissed}; oc.saved: saved
    approvals; oc.forms: pending questions
"""
import base64, itertools, json, queue, threading, time, urllib.parse
from collections import defaultdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class MockOpenCode:
    def __init__(self, password=None, username="opencode"):
        self.password, self.username, self.answer, self.ask, self.work, self.error = password, username, "Mock answer.", False, None, None
        self.retries, self.child, self.delay, self.fail, self.requests, self.replies = 0, None, 0, {}, [], {}
        self.messages, self.sessions, self.pending, self.saved = defaultdict(list), {}, {}, []
        self.subs, self.waits, self.running, self.aborted, self.ids = [], {}, set(), set(), itertools.count(1)
        self.subscribed, self.directory, self.forms = threading.Event(), None, {}
        self.questions = [{"question": "Which <b>scope</b>?", "header": "Scope", "options": [
            {"label": "Narrow", "description": "this paper"}, {"label": "Wide", "description": "all papers"}]}]
        self.models = [
            {"providerID": "litellm", "id": "mock-fast", "name": "Mock Fast", "limit": {"context": 128000, "output": 8192}},
            {"providerID": "litellm", "id": "mock-strong", "name": "Mock Strong", "limit": {"context": 200000, "output": 16384}, "variants": {"low": {}, "medium": {}, "high": {}}},
            {"providerID": "anthropic", "id": "claude-sonnet", "name": "Claude Sonnet", "limit": {"context": 200000, "output": 16384}, "variants": {"low": {}, "high": {}}},
        ]
        self.default_model = {"providerID": "litellm", "id": "mock-fast", "name": "Mock Fast", "limit": {"context": 128000, "output": 8192}}
        self.model_switches = []   # [(sid, Model.Ref)]
        self.prompt_variants = []  # [(sid, variant)]
        self.compactions = []      # [sid]

    # ------------------------------------------------------------ events
    def emit(self, typ, **data):
        for q in list(self.subs):
            q.put({"id": f"evt_{next(self.ids)}", "created": int(time.time() * 1000), "type": typ,
                   "location": {"directory": "/proj"}, "data": data})

    def drop(self):
        """End every /api/event stream (the Hub reconnects)."""
        for q in list(self.subs):
            q.put(None)

    def create(self, title, parent=None, agent="build", **kw):
        sid = f"ses_{next(self.ids)}"
        self.sessions[sid] = {"id": sid, "projectID": "prj_mock", "title": title, "agent": agent,
                              **({"parentID": parent} if parent else {}), **kw,
                              **({"location": {"directory": self.directory}} if self.directory else {})}
        self.emit("session.created", sessionID=sid, title=title, agent=agent, **({"parentID": parent} if parent else {}))
        return self.sessions[sid]

    def run(self, sid, text, ask=None, child=None):
        """One execution: a step with a tool call (an edit asking permission if `ask`), a step with the answer."""
        self.subscribed.wait(10)
        self.running.add(sid)
        self.aborted.discard(sid)
        n = next(self.ids)
        self.messages[sid].insert(0, {"id": f"msg_u{n}", "type": "user", "text": text})
        self.emit("session.execution.started", sessionID=sid)
        outcome, out = self.steps(sid, n, self.ask if ask is None else ask, child)
        self.running.discard(sid)
        self.messages[sid][:0] = [{"id": f"msg_i{n}", "type": "idle", "outcome": outcome}] + out
        extra = {"error": {"type": "provider.internal", "message": self.error}} if outcome == "failed" else \
            {"reason": "user"} if outcome == "interrupted" else {}
        self.emit(f"session.execution.{outcome}", sessionID=sid, **extra)
        parent = self.sessions.get(sid, {}).get("parentID")
        if parent:   # the parent gets the child's result and resumes, whatever the outcome
            threading.Thread(target=self.run, args=(parent, f'<background-result kind="subagent" sessionID="{sid}">'),
                             kwargs={"ask": False}, daemon=True).start()

    def steps(self, sid, n, ask, child):
        """-> (outcome, assistant messages newest first)."""
        a1, a2 = f"msg_a{n}", f"msg_b{n}"
        smod = self.sessions.get(sid, {}).get("model") or {"id": "mock", "providerID": "litellm"}
        self.emit("session.step.started", sessionID=sid, assistantMessageID=a1,
                  agent=self.sessions.get(sid, {}).get("agent") or "build", model=smod)
        end = time.time() + self.delay   # thinking: an interrupt ends it
        while time.time() < end and sid not in self.aborted:
            time.sleep(0.02)
        for attempt in range(2, 2 + self.retries):
            if sid in self.aborted:
                break
            self.emit("session.retry.scheduled", sessionID=sid, assistantMessageID=a1, attempt=attempt, at=0,
                      error={"type": "provider.internal", "message": "mock failure", "status": 500})
            time.sleep(0.02)
            self.emit("session.step.started", sessionID=sid, assistantMessageID=a1, agent="build", model={})
        if sid in self.aborted:
            return self.interrupted(sid, a1), []
        self.emit("session.reasoning.started", sessionID=sid, assistantMessageID=a1, ordinal=0)
        self.emit("session.reasoning.delta", sessionID=sid, assistantMessageID=a1, ordinal=0, delta="secret reasoning")
        tool = self.subagent(sid, a1, child) if child else self.tool(sid, a1, ask)
        if tool is None:
            return self.interrupted(sid, a1), []
        self.emit("session.step.ended", sessionID=sid, assistantMessageID=a1, finish="tool-calls")
        if self.work and not child:
            self.working = sid
            self.work()
        self.emit("session.step.started", sessionID=sid, assistantMessageID=a2, agent="build", model={})
        self.emit("session.text.started", sessionID=sid, assistantMessageID=a2, ordinal=0)
        self.emit("session.text.delta", sessionID=sid, assistantMessageID=a2, ordinal=0, delta="Mock ")
        self.emit("session.text.delta", sessionID=sid, assistantMessageID=a2, ordinal=0, delta="answer")
        self.emit("session.text.ended", sessionID=sid, assistantMessageID=a2, ordinal=0, text=self.answer)
        if self.error:
            self.emit("session.step.failed", sessionID=sid, assistantMessageID=a2,
                      error={"type": "provider.internal", "message": self.error})
            return "failed", [{"id": a1, "type": "assistant", "content": [tool]}]
        step2_tokens = {"input": 1200, "output": 150, "reasoning": 0, "cache": {"read": 800, "write": 0}}
        self.emit("session.step.ended", sessionID=sid, assistantMessageID=a2, finish="stop", tokens=step2_tokens)
        return "succeeded", [{"id": a2, "type": "assistant", "tokens": step2_tokens, "content": [{"type": "text", "text": self.answer}]},
                             {"id": a1, "type": "assistant", "content": [tool]}]

    def interrupted(self, sid, msg):
        self.emit("session.step.failed", sessionID=sid, assistantMessageID=msg, error={"type": "aborted",
                                                                                         "message": "Step interrupted"})
        return "interrupted"

    def tool(self, sid, msg, ask):
        """A litkit tool call, or an edit that asks and waits for the reply -> the tool part (None: interrupted
        while asking)."""
        if ask == "question":
            return self.question(sid, msg)
        name, inp = ("edit", {"filePath": "notes/x.md"}) if ask else ("litkit_show", {"slug": "sparse-widgets", "id": "p1"})
        call = f"call_{next(self.ids)}"
        self.emit("session.tool.input.started", sessionID=sid, assistantMessageID=msg, id=call, name=name)
        self.emit("session.tool.called", sessionID=sid, assistantMessageID=msg, id=call, input=inp)
        state = {"status": "completed", "input": inp, "content": [{"type": "text", "text": "ok"}]}
        if ask:
            pid = f"per_{next(self.ids)}"
            req = self.pending[pid] = {"id": pid, "sessionID": sid, "action": name, "resources": [inp["filePath"]],
                                       "save": ["notes/*"], "source": {"type": "tool", "messageID": msg, "id": call}}
            self.waits[pid] = threading.Event()
            self.emit("permission.asked", **req)
            self.waits[pid].wait(30)
            self.pending.pop(pid, None)
            if sid in self.aborted:
                return None
            reply = self.replies.get(pid) or {}
            self.emit("permission.replied", sessionID=sid, requestID=pid, reply=reply.get("decision"))
            if reply.get("decision") == "always":
                self.saved += [{"id": f"psv_{next(self.ids)}", "projectID": "prj_mock", "action": name,
                                "resource": r, "time": {"created": time.time() * 1000, "updated": 0}} for r in req["save"]]
            if reply.get("decision") == "reject":
                err = {"type": "permission.rejected", "message": reply.get("message") or f"Permission denied: {name}"}
                self.emit("session.tool.failed", sessionID=sid, assistantMessageID=msg, id=call, error=err)
                return {"type": "tool", "id": call, "name": name, "state": {"status": "error", "error": err}}
        self.emit("session.tool.success", sessionID=sid, assistantMessageID=msg, id=call, content=state["content"])
        return {"type": "tool", "id": call, "name": name, "state": state}

    def question(self, sid, msg):
        """The question tool: a form; answered, dismissed with a message (the run goes on), or dismissed without one
        or interrupted (the run ends interrupted) -> the tool part (None: ended)."""
        call, fid = f"call_{next(self.ids)}", f"frm_{next(self.ids)}"
        self.emit("session.tool.input.started", sessionID=sid, assistantMessageID=msg, id=call, name="question")
        self.emit("session.tool.called", sessionID=sid, assistantMessageID=msg, id=call, input={"questions": self.questions})
        fields = [{"key": f"q{i}", "title": q.get("header", ""), "description": q["question"],
                   "type": "multiselect" if q.get("multiple") else "string", "custom": True,
                   "options": [{"value": o["label"], **o} for o in q.get("options") or []]} for i, q in enumerate(self.questions)]
        self.waits[fid] = threading.Event()
        self.forms[fid] = {"id": fid, "sessionID": sid, "title": "Questions", "fields": fields,
                           "metadata": {"kind": "question", "tool": {"messageID": msg, "id": call}}}
        self.emit("form.created", form=self.forms[fid])
        self.waits[fid].wait(30)
        self.forms.pop(fid, None)
        reply = self.replies.get(fid) or {}
        if "answer" in reply:
            self.emit("form.replied", id=fid, sessionID=sid, answer=reply["answer"])
            said = ", ".join(f'"{q["question"]}"="{reply["answer"].get(f"q{i}", "Unanswered")}"' for i, q in enumerate(self.questions))
            content = [{"type": "text", "text": f"User has answered your questions: {said}. You can now continue with the user's answers in mind."}]
            self.emit("session.tool.success", sessionID=sid, assistantMessageID=msg, id=call, content=content)
            return {"type": "tool", "id": call, "name": "question", "state": {"status": "completed", "content": content}}
        self.emit("form.cancelled", id=fid, sessionID=sid)
        err = ({"type": "tool.execution", "message": reply["message"]} if reply.get("message")
               else {"type": "aborted", "message": "The user dismissed this question"})
        self.emit("session.tool.failed", sessionID=sid, assistantMessageID=msg, id=call, error=err)
        return {"type": "tool", "id": call, "name": "question", "state": {"status": "error", "error": err}} if reply.get("message") else None

    def subagent(self, sid, msg, agent):
        """The subagent tool: a child session that works in the background; the call returns at once."""
        call = f"call_{next(self.ids)}"
        self.emit("session.tool.input.started", sessionID=sid, assistantMessageID=msg, id=call, name="subagent")
        self.emit("session.tool.called", sessionID=sid, assistantMessageID=msg, id=call,
                  input={"agent": agent, "description": "check claims", "prompt": "check"})
        parent_perms = self.sessions.get(sid, {}).get("permissions")
        extra = (
            {"permissions": [dict(r) if isinstance(r, dict) else r for r in parent_perms]}
            if isinstance(parent_perms, list) and parent_perms
            else {}
        )
        kid = self.create("check claims", parent=sid, agent=agent, **extra)["id"]
        self.running.add(kid)   # active from the start (GET /api/session/active)
        self.emit("session.tool.success", sessionID=sid, assistantMessageID=msg, id=call,
                  content=[{"type": "text", "text": f"The subagent is working in the background (sessionID: {kid})."}])
        threading.Timer(0.05, self.run, (kid, "You are a subagent spawned by another session.\ncheck")).start()
        return {"type": "tool", "id": call, "name": "subagent", "state": {"status": "completed"}}

    def interrupt(self, sid):
        if sid not in self.running:
            return False
        self.aborted.add(sid)
        for pid, req in [*self.pending.items(), *self.forms.items()]:
            if req["sessionID"] == sid:
                self.waits[pid].set()
        return True

    # ------------------------------------------------------------ HTTP
    def route(self, method, parts, body, query=None):
        """(status, JSON reply) for one request; parts: the path after /api/, split at '/'."""
        if parts[-1] in self.fail:
            return self.fail[parts[-1]], {"_tag": "UnknownError", "message": "mock failure"}
        if method == "GET" and parts == ["info"]:
            return 200, {"version": "2.5.1-mock", "pid": 1, "urls": [self.url], "paths": {"tmp": "/tmp"}}
        if method == "GET" and parts == ["session"]:   # session.list: the newest first, filtered by parentID
            up, n = (query or {}).get("parentID", [None])[0], int((query or {}).get("limit", ["50"])[0])
            kids = [s for s in reversed(self.sessions.values()) if up is None or s.get("parentID") == up]
            return 200, {"data": kids[:n], "cursor": {"previous": None, "next": None}}
        if parts == ["session"]:
            return 200, {"data": self.create(body.get("title"), agent=body.get("agent") or "build",
                                             **{k: body[k] for k in ("model", "permissions", "variant") if k in body})}
        if parts[:1] != ["session"] or parts[1] not in self.sessions:
            return self.other(method, parts, body)
        sid, last = parts[1], parts[-1]
        if method == "GET" and len(parts) == 2:
            return 200, {"data": self.sessions[sid]}
        if method == "GET" and last == "message":
            return 200, {"data": self.messages[sid][:50], "cursor": {}}
        if last == "prompt":
            if "variant" in body:
                self.prompt_variants.append((sid, body["variant"]))
            threading.Thread(target=self.run, args=(sid, body["text"]), kwargs={"child": self.child}, daemon=True).start()
            return 200, {"data": {"id": f"msg_{next(self.ids)}", "sessionID": sid, "type": "user",
                                  "payload": {"text": body["text"]}, "delivery": "steer"}}
        if last == "command":
            threading.Thread(target=self.run, args=(sid, f"/{body['name']} {body['text']}"),
                             kwargs={"child": self.child}, daemon=True).start()
            return 204, None
        if last == "interrupt":
            return 200, {"interrupted": self.interrupt(sid)}
        if method == "POST" and last == "compact":
            if body:
                return 400, {"_tag": "InvalidRequestError", "message": "compact expects empty object"}
            self.compactions.append(sid)
            def _do_compact():
                self.subscribed.wait(10)
                self.emit("session.compaction.started", sessionID=sid, reason="manual")
                time.sleep(0.02)
                n = next(self.ids)
                compact_tokens = {"input": 420, "output": 80, "reasoning": 0, "cache": {"read": 0, "write": 0}}
                self.messages[sid] = [
                    {"id": f"msg_c{n}", "type": "assistant", "tokens": compact_tokens,
                     "content": [{"type": "text", "text": "Compacted conversation summary."}]}
                ]
                self.emit("session.compaction.ended", sessionID=sid, reason="manual", tokens=compact_tokens)
            threading.Thread(target=_do_compact, daemon=True).start()
            return 204, None
        if method == "POST" and last == "model":
            ref = body.get("model") if isinstance(body, dict) else None
            if (not isinstance(ref, dict) or not (set(body) <= {"model", "variant"}) or "model" not in body
                    or not ref.get("providerID") or not ref.get("id")):
                return 400, {"_tag": "InvalidRequestError", "message": "expected {model: {providerID, id}}"}
            self.sessions[sid]["model"] = ref
            if "variant" in body:
                self.sessions[sid]["variant"] = body["variant"]
            self.model_switches.append((sid, ref))
            return 204, None
        if parts[2:3] == ["permission"] and last == "reply":
            if parts[3] not in self.pending or self.pending[parts[3]]["sessionID"] != sid:
                return 404, {"_tag": "PermissionNotFoundError", "message": "not found"}
            self.replies[parts[3]] = body
            self.waits[parts[3]].set()
            return 204, None
        if parts[2:3] == ["form"] and (method, parts[4:]) in (("POST", ["reply"]), ("DELETE", [])):
            return self.settle(sid, parts[3], body if method == "POST" else {"message": (query or {}).get("message", [""])[0]})
        return 404, {"_tag": "NotFound", "message": "no such route"}

    def settle(self, sid, fid, reply):
        if fid in self.replies:
            return 409, {"_tag": "FormAlreadySettledError", "message": "settled"}
        if fid not in self.forms or self.forms[fid]["sessionID"] != sid:
            return 404, {"_tag": "FormNotFoundError", "message": "not found"}
        if "message" not in reply and (set(reply) != {"answer"} or not isinstance(reply["answer"], dict)):
            return 400, {"_tag": "FormInvalidAnswerError", "message": "invalid answer"}
        self.replies[fid] = reply
        self.forms.pop(fid)   # settled: GET /api/form no longer lists it
        self.waits[fid].set()
        return 204, None

    def other(self, method, parts, body):
        if method == "GET" and parts == ["session", "active"]:   # sessions missing are idle
            return 200, {"data": {s: {"type": "running"} for s in list(self.running)}}
        if method == "GET" and parts == ["model"]:
            return 200, {"location": {"directory": self.directory or "/proj"}, "data": list(self.models)}
        if method == "GET" and parts == ["model", "default"]:
            return 200, {"location": {"directory": self.directory or "/proj"}, "data": self.default_model}
        if method == "GET" and len(parts) == 2 and parts[0] == "agent":
            return 200, {"location": {"directory": self.directory or "/proj"}, "data": {"id": parts[1], "name": parts[1]}}
        if method == "GET" and parts == ["form"]:
            return 200, {"location": {"directory": "/proj"}, "data": list(self.forms.values())}
        if parts == ["permission", "request"]:
            return 200, {"location": {"directory": "/proj"}, "data": list(self.pending.values())}
        if parts == ["permission", "saved"]:
            return 200, {"data": self.saved}
        if parts[:2] == ["permission", "saved"] and method == "DELETE":
            self.saved = [s for s in self.saved if s["id"] != parts[2]]
            return 204, None
        return 404, {"_tag": "SessionNotFoundError", "message": "not found"}

    def events(self, h):
        q = queue.Queue()
        self.subs.append(q)
        self.subscribed.set()
        h.wfile.write(b'data: {"id":"evt_0","type":"server.connected","data":{"stream":"s"}}\n\n: heartbeat\n\n')
        h.wfile.write(b"data: {broken\n\n")   # a bad event is skipped
        try:
            while (ev := q.get()) is not None:
                h.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())
                h.wfile.flush()
        except OSError:
            pass
        finally:
            self.subs.remove(q)

    def __enter__(self):
        mock = self

        class H(BaseHTTPRequestHandler):
            def log_message(h, *a):
                pass

            def handle_one(h, method):
                url = urllib.parse.urlsplit(h.path)
                n = int(h.headers.get("Content-Length") or 0)
                body = json.loads(h.rfile.read(n)) if n else {}
                mock.requests.append((method, url.path, urllib.parse.parse_qs(url.query), body))
                auth = "Basic " + base64.b64encode(f"{mock.username}:{mock.password}".encode()).decode()
                if mock.password and h.headers.get("Authorization") != auth:
                    code, out = 401, {"_tag": "UnauthorizedError", "message": "Unauthorized"}
                elif url.path == "/api/event":
                    h.send_response(200)
                    h.send_header("Content-Type", "text/event-stream")
                    h.end_headers()
                    return mock.events(h)
                elif url.path.startswith("/api/"):
                    code, out = mock.route(method, url.path[5:].strip("/").split("/"), body, urllib.parse.parse_qs(url.query))
                else:
                    code, out = 404, {"_tag": "NotFound", "message": "v1 path"}
                data = b"" if out is None else json.dumps(out).encode()
                h.send_response(code)
                h.send_header("Content-Type", "application/json")
                h.send_header("Content-Length", str(len(data)))
                h.end_headers()
                h.wfile.write(data)

            def do_GET(h):
                h.handle_one("GET")

            def do_POST(h):
                h.handle_one("POST")

            def do_DELETE(h):
                h.handle_one("DELETE")
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.srv.daemon_threads = True
        threading.Thread(target=self.srv.serve_forever, args=(0.05,), daemon=True).start()
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}"
        return self

    def __exit__(self, *exc):
        self.drop()
        for w in self.waits.values():
            w.set()
        self.srv.shutdown()
        self.srv.server_close()

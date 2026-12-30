"""litdesk's only network path (bin/litkit-docker): litdesk sits on an internal Docker network with no route
out; this gate, on that network (as host.docker.internal) and its own bridge network, forwards fixed ports:
    python3 -I -S gate.py [ollama:|opencode:]LISTEN:HOST:PORT ...
  - LISTEN:HOST:PORT           raw TCP relay (litdesk 8765) with idle timeout
  - ollama:LISTEN:HOST:PORT    HTTP/1.x filter allowing ONLY `GET /api/tags` and `POST /api/embed` (blocks
                               /api/pull, /api/push, /api/create, /api/delete, /api/generate, cloud models,
                               unknown keys, chunked, pipelining)
  - opencode:LISTEN:HOST:PORT  HTTP/1.x allowlist for litdesk's OpenCode endpoints only (blocks /api/config,
                               /api/agent*, /api/provider*, pty/shell; blocks session permission widening;
                               answers or dismisses an agent's question, never creates one;
                               injects OPENCODE_SERVER_PASSWORD Basic Auth when set in the gate's env)
Stdlib only; binds all listeners before serving (fail-fast); bounded concurrency (MAX_CONN) and deadlines.
"""
import base64, fnmatch, hmac, ipaddress, json, os, re, select, socket, sys, threading, time

MAX_CONN = 48
MAX_MODEL_CONN = 16
MAX_MCP_CONN = 8
MAX_SSE_CONN = 8
MAX_HEAD = 16 * 1024
MAX_BODY = 4 * 1024 * 1024
MAX_BODY_OC = 512 * 1024
MAX_BODY_PROMPT = 4 * 1024 * 1024
MAX_BODY_OLLAMA = 4 * 1024 * 1024
MAX_BODY_MCP = 4 * 1024 * 1024
MAX_OLLAMA_INPUTS = 256
MAX_PROMPT_TEXT = 4 * 1024 * 1024
MAX_TITLE_LEN = 200
MAX_REPLY_MSG = 1000
MAX_ANSWER = 2000   # characters per answer to an agent's question (litdesk caps the same)
MAX_INSPECT_RESP = 1024 * 1024
MAX_TRACKED_SIDS = 4096
HEAD_DEADLINE = 30.0
BODY_DEADLINE = 120.0
MCP_RESP_DEADLINE = 600.0
RAW_IDLE_TIMEOUT = 3600.0
_PROMPT_SIDS, _SESSION_AGENTS, _RO_ASK_SIDS, _SID_LOCK = {}, {}, {}, threading.Lock()
REMOTE_MODEL_PARTS = (":cloud", "-cloud", "cloud/", "hf.co/", "huggingface.co/", "ollama.com/", "registry.ollama.ai/", "://")
HTTP_REQ = re.compile(rb"^(GET|POST|DELETE) (/[A-Za-z0-9._~:/?=&%-]{1,1536}) HTTP/1\.[01]\Z")
JSON_CTYPE = re.compile(rb"^application/json(?:[ \t]*;[ \t]*charset=utf-8)?\Z", re.I)
BASIC_AUTH = re.compile(rb"^Basic [A-Za-z0-9+/=]{1,2048}\Z")
OLLAMA_KEYS = frozenset({"model", "input", "truncate"})
OLLAMA_MODEL_RE = re.compile(r"^[A-Za-z0-9._][A-Za-z0-9._:@/-]{0,199}\Z")
SID = r"(?![A-Za-z0-9_.-]*\.\.)[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}"
FORM = rf"/api/session/{SID}/form/frm_[A-Za-z0-9]{{1,64}}"   # an agent's question: answer or dismiss, never create
OPENCODE_ALLOW = (
    ("GET", re.compile(r"^/api/info\Z")),
    ("GET", re.compile(r"^/api/model(?:/default)?\Z")),
    ("POST", re.compile(r"^/api/session\Z")),
    ("GET", re.compile(rf"^/api/session/{SID}\Z")),
    ("POST", re.compile(rf"^/api/session/{SID}/(?:prompt|command|interrupt|model|compact)\Z")),
    ("GET", re.compile(rf"^/api/session/{SID}/message(?:\?(?:order=(?:asc|desc)|limit=[0-9]{{1,4}})(?:&(?:order=(?:asc|desc)|limit=[0-9]{{1,4}}))*)?\Z")),
    ("GET", re.compile(r"^/api/permission/request\Z")),
    ("POST", re.compile(rf"^/api/session/{SID}/permission/{SID}/reply\Z")),
    ("GET", re.compile(r"^/api/form\Z")),
    ("POST", re.compile(rf"^{FORM}/reply\Z")),
    ("DELETE", re.compile(rf"^{FORM}(?:\?message=[A-Za-z0-9._~%-]{{1,1200}})?\Z")),
    ("GET", re.compile(r"^/api/event\Z")),
)
READ_ACTIONS = ("read",)
ALLOWED_AGENTS = frozenset({"build", "coder", "helper", "litdesk-chat", "analyst", "analyst-propose", "manuscript-chat", "verify"})
_AGENT_PERM_CHAT_AGENTS = frozenset({"litdesk-chat", "analyst-propose", "manuscript-chat"})
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]+")
CMD_AGENTS = {
    "build": frozenset({"read", "propose", "inbox", "lint"}),
    "coder": frozenset({"code"}),
    "verify": frozenset({"verify"}),
    "analyst": frozenset({"query", "discuss", "brainstorm", "criticize", "counterfactual", "devil"}),
}
_PAPER_READ_RE = re.compile(r"^sources/papers/(?:\*|[A-Za-z0-9_-]{1,80}/(?:\*|raw\.md|figures/[A-Za-z0-9_-]{1,80}\.png))\Z")
READ_TOOLS = frozenset(
    "search grep glob k_read source_get source_read "
    "review_grid workspace_list code_read viz_read note_read".split()
)
CODE_READ_TOOLS = frozenset("code_read".split())
MANUSCRIPT_READ_TOOLS = frozenset("eval_read manuscript_grep".split())
MANUSCRIPT_PROPOSE_TOOLS = frozenset("annotate eval_record".split())
PROPOSAL_TOOLS = frozenset(
    "annotate note_write quote k_add k_link k_set work_add method_add paper_profile paper_card "
    "paper_rq_add paper_rq_coverage paper_summary_set describe propose code_node_add code_assign".split()
)
SYNTH_PROPOSAL_TOOLS = frozenset(
    "annotate note_write k_add k_link k_set paper_rq_coverage paper_summary_set propose compare_show compare_set".split()
)
SYNTH_PROPOSE_SKILLS = frozenset({"lit-propose-synthesis", "lit-propose-compare", "lit-propose-clusters", "lit-propose-summary"})
SYNTH_SKILLS = frozenset({"lit-ask"}) | SYNTH_PROPOSE_SKILLS
READER_PROPOSE_SKILLS = frozenset({"lit-read", "lit-read-rq", "lit-critique", "lit-code", "lit-propose-summary"})
READER_SKILLS = frozenset({"lit-ask"}) | READER_PROPOSE_SKILLS
MANUSCRIPT_SKILLS = frozenset({"lit-manuscript-chat"})
_ALL_PROPOSE_TOOLS = PROPOSAL_TOOLS | (SYNTH_PROPOSAL_TOOLS - {"compare_show"}) | MANUSCRIPT_PROPOSE_TOOLS
_AGENT_RULES = {
    "helper": {"allow_any": False},
    "manuscript-chat": {
        "max_prop_tools": MANUSCRIPT_PROPOSE_TOOLS,
        "max_skills": MANUSCRIPT_SKILLS,
        "ro_max_skills": MANUSCRIPT_SKILLS,
        "req_propose_skills": MANUSCRIPT_SKILLS,
    },
    "analyst": {
        "max_prop_tools": frozenset(),
        "max_skills": frozenset({"lit-ask"}),
        "ro_max_skills": frozenset({"lit-ask"}),
        "req_propose_skills": frozenset(),
    },
    "analyst-propose": {
        "max_prop_tools": SYNTH_PROPOSAL_TOOLS,
        "max_skills": SYNTH_SKILLS,
        "ro_max_skills": SYNTH_SKILLS,
        "req_propose_skills": SYNTH_PROPOSE_SKILLS,
    },
    "litdesk-chat": {
        "max_prop_tools": PROPOSAL_TOOLS,
        "max_skills": READER_SKILLS,
        "ro_max_skills": frozenset({"lit-ask"}),
        "req_propose_skills": READER_PROPOSE_SKILLS,
    },
}


def pipe(src, dst, idle=RAW_IDLE_TIMEOUT, last_active=None):
    eof = False
    try:
        step = min(30.0, idle) if last_active is not None else idle
        src.settimeout(step)
        while True:
            try:
                data = src.recv(65536)
            except TimeoutError:
                if last_active is not None and (time.monotonic() - last_active[0]) < idle:
                    continue
                break
            if not data:
                eof = True
                break
            if last_active is not None:
                last_active[0] = time.monotonic()
            dst.sendall(data)
    except OSError:
        pass
    finally:
        if eof:
            try:
                dst.shutdown(socket.SHUT_WR)
            except OSError:
                pass
        else:
            for s in (src, dst):
                try:
                    s.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass


def relay(client, upstream, idle=RAW_IDLE_TIMEOUT):
    """Both directions until either side ends or both stay idle for `idle` seconds, then close both."""
    last_active = [time.monotonic()]
    step = min(30.0, idle)
    try:
        client.settimeout(step)
        upstream.settimeout(step)
        back = threading.Thread(target=pipe, args=(upstream, client, idle, last_active), daemon=True)
        back.start()
        pipe(client, upstream, idle, last_active)
        back.join()
    except (OSError, RuntimeError):
        pass
    finally:
        client.close()
        upstream.close()


def _clean_log(value, limit=240):
    text = _CTRL_RE.sub(" ", str(value or "")).strip()
    return text[:limit] if len(text) > limit else text


def _log_deny(relay, code, method, path, reason):
    """Log one sanitized stderr line for every 401/403 block (never logs tokens, auth, or bodies)."""
    clean_path = _clean_log(str(path or "-").split("?", 1)[0], 200) or "-"
    clean_method = _clean_log(method or "-", 16) or "-"
    clean_reason = _clean_log(reason or "denied", 240)
    try:
        sys.stderr.write(f"litkit-gate: deny {relay} HTTP {code} {clean_method} {clean_path}: {clean_reason}\n")
        sys.stderr.flush()
    except OSError:
        pass


def _http_err(client, code, reason, msg):
    body = f'{{"error":{json.dumps(msg)}}}\n'.encode()
    resp = (f"HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\n"
            f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n").encode() + body
    try:
        client.sendall(resp)
    except OSError:
        pass


def _reject(client, relay, code, reason, msg, method="-", path="-", *, log_reason=None):
    if code in (401, 403):
        _log_deny(relay, code, method, path, log_reason or msg)
    _http_err(client, code, reason, msg)
    client.close()


def _read_http(client, max_body=MAX_BODY):
    """Read one HTTP/1.x request with monotonic deadlines -> ((method, path, ctype, auth, body), None) or (None, err)."""
    deadline = time.monotonic() + HEAD_DEADLINE
    buf = bytearray()
    while b"\r\n\r\n" not in buf:
        rem = deadline - time.monotonic()
        if rem <= 0:
            return None, (408, "Request Timeout", "header timeout")
        try:
            client.settimeout(rem)
            chunk = client.recv(4096)
        except TimeoutError:
            return None, (408, "Request Timeout", "header timeout")
        except OSError:
            return None, (400, "Bad Request", "connection reset")
        if not chunk:
            return None, (400, "Bad Request", "empty request")
        buf += chunk
        if b"\r\n\r\n" not in buf and len(buf) > MAX_HEAD:
            return None, (431, "Request Header Fields Too Large", "headers too large")
    head_bytes, rest = bytes(buf).split(b"\r\n\r\n", 1)
    if len(head_bytes) > MAX_HEAD:
        return None, (431, "Request Header Fields Too Large", "headers too large")
    lines = head_bytes.split(b"\r\n")
    m = HTTP_REQ.match(lines[0]) if lines else None
    if not m:
        return None, (403, "Forbidden", "request line not allowed by litkit-gate")
    method, path = m.group(1).decode("ascii"), m.group(2).decode("ascii")
    clens, ctype, auth, agent_tok, oc_sid = [], "application/json", None, None, None
    for line in lines[1:]:
        if b"\r" in line or b"\n" in line or b":" not in line or line[:1] in (b" ", b"\t"):
            return None, (400, "Bad Request", "malformed header")
        k, v = line.split(b":", 1)
        kl, vs = k.strip().lower(), v.strip()
        if kl in (b"transfer-encoding", b"upgrade"):
            return None, (403, "Forbidden", f"{kl.decode('ascii')} is not allowed on litkit-gate")
        if kl == b"content-length":
            clens.append(vs)
        elif kl == b"content-type" and JSON_CTYPE.match(vs):
            ctype = vs.decode("ascii")
        elif kl == b"authorization" and BASIC_AUTH.match(vs):
            auth = vs.decode("ascii")
        elif kl == b"x-agent-token":
            if len(vs) > 256:
                return None, (400, "Bad Request", "oversized X-Agent-Token header")
            try:
                _tok_val = vs.decode("ascii")
            except UnicodeDecodeError:
                return None, (400, "Bad Request", "non-ASCII X-Agent-Token header")
            if agent_tok is not None and agent_tok != _tok_val:
                return None, (400, "Bad Request", "conflicting X-Agent-Token headers")
            agent_tok = _tok_val
        elif kl in (b"x-litkit-session", b"x-opencode-session"):
            if len(vs) > 128:
                return None, (400, "Bad Request", "oversized session header")
            try:
                _sid_val = vs.decode("ascii")
            except UnicodeDecodeError:
                return None, (400, "Bad Request", "non-ASCII session header")
            if oc_sid is not None and oc_sid != _sid_val:
                return None, (400, "Bad Request", "conflicting session headers")
            oc_sid = _sid_val
    if len(clens) > 1 or (clens and not re.fullmatch(rb"[0-9]{1,10}", clens[0])):
        return None, (411, "Length Required", "valid Content-Length required")
    length = int(clens[0]) if clens else 0
    limit = max_body(method, path) if callable(max_body) else max_body
    if length > limit:
        return None, (413, "Payload Too Large", "payload too large")
    body = bytearray(rest)
    bdeadline = time.monotonic() + BODY_DEADLINE
    while len(body) < length:
        rem = bdeadline - time.monotonic()
        if rem <= 0:
            return None, (408, "Request Timeout", "body timeout")
        try:
            client.settimeout(rem)
            chunk = client.recv(min(65536, length - len(body)))
        except TimeoutError:
            return None, (408, "Request Timeout", "body timeout")
        except OSError:
            return None, (400, "Bad Request", "connection reset")
        if not chunk:
            return None, (400, "Bad Request", "truncated body")
        body += chunk
    if len(body) > length:
        return None, (400, "Bad Request", "pipelined requests are not allowed on litkit-gate")
    return (method, path, ctype, auth, bytes(body), agent_tok, oc_sid), None


def _is_remote_ollama_model(model):
    low = model.strip().lower()
    return (any(tok in low for tok in REMOTE_MODEL_PARTS) or low.endswith("-cloud") or low.startswith("cloud/")
            or ("/" in low and any(c in low.split("/", 1)[0] for c in (".", ":"))))


def _check_ollama_body(payload):
    """Validate Ollama /api/embed JSON body -> (normalized_bytes, None) or (None, err)."""
    try:
        data = json.loads(payload)
    except (ValueError, RecursionError):
        return None, (400, "Bad Request", "embed body must be valid JSON")
    if not isinstance(data, dict):
        return None, (400, "Bad Request", "embed body must be a JSON object")
    if extra := set(data) - OLLAMA_KEYS:
        return None, (403, "Forbidden", f"disallowed embed key(s): {', '.join(sorted(extra))}")
    texts = data.get("input")
    if not (isinstance(texts, str) or (isinstance(texts, list) and len(texts) <= MAX_OLLAMA_INPUTS and all(isinstance(t, str) for t in texts))):
        return None, (400, "Bad Request", f"embed input must be text or up to {MAX_OLLAMA_INPUTS} texts")
    if "truncate" in data and not isinstance(data["truncate"], bool):
        return None, (400, "Bad Request", "truncate must be boolean")
    model = data.get("model")
    if not isinstance(model, str) or not model.strip() or len(model) > 200 or ".." in model or not OLLAMA_MODEL_RE.fullmatch(model):
        return None, (400, "Bad Request", "embed model is required")
    if _is_remote_ollama_model(model):
        return None, (403, "Forbidden", "cloud or remote-registry Ollama models are blocked by litkit-gate")
    try:
        return json.dumps(data, ensure_ascii=True, allow_nan=False).encode(), None
    except ValueError:
        return None, (400, "Bad Request", "embed body must be valid JSON")


def _allowed_rule(rule, agent=None):
    if not isinstance(rule, dict) or set(rule) != {"action", "resource", "effect"}:
        return False
    act, res, effect = (rule[k] for k in ("action", "resource", "effect"))
    if not all(isinstance(v, str) for v in (act, res, effect)) or len(act) > 100 or len(res) > 200:
        return False
    if effect == "deny":
        return True
    if effect != "allow":
        return False
    if agent == "helper":
        return False
    if act == "skill":
        return bool(re.fullmatch(r"lit-[a-z-]+", res))
    if act == "subagent":
        return agent in ("analyst-propose", "litdesk-chat", "manuscript-chat") and res == "visualizer"
    if act in READ_ACTIONS:
        return agent != "manuscript-chat" and bool(_PAPER_READ_RE.fullmatch(res))
    if agent == "manuscript-chat":
        return res == "*" and act.startswith("litkit_") and act[7:] in (READ_TOOLS - {"note_read"} - CODE_READ_TOOLS) | MANUSCRIPT_READ_TOOLS | MANUSCRIPT_PROPOSE_TOOLS
    if agent == "analyst":
        return res == "*" and act.startswith("litkit_") and act[7:] in READ_TOOLS
    if agent == "analyst-propose":
        return res == "*" and act.startswith("litkit_") and act[7:] in READ_TOOLS | SYNTH_PROPOSAL_TOOLS
    return res == "*" and act.startswith("litkit_") and act[7:] in READ_TOOLS | PROPOSAL_TOOLS


def _model_ref(model):
    return (isinstance(model, dict) and set(model) == {"id", "providerID"}
            and "/" not in model["providerID"]
            and all(isinstance(v, str) and 0 < len(v) <= 200
                    and not any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in v) for v in model.values()))


def _variant_ok(v):
    return isinstance(v, str) and ".." not in v and bool(re.fullmatch(r"[A-Za-z0-9_.-]{1,40}", v))


def _effective_skills(rules):
    skills = set()
    for r in rules:
        if not isinstance(r, dict): continue
        act, res, eff = r.get("action"), r.get("resource"), r.get("effect")
        if act == "skill" and eff == "allow":
            skills.add(res)
        elif isinstance(act, str) and fnmatch.fnmatchcase("skill", act) and eff == "deny" and isinstance(res, str):
            skills = {s for s in skills if not fnmatch.fnmatchcase(s, res)}
    return skills


def _is_ro_session(agent, rules):
    """True iff `rules` bound a strictly read-only `analyst` session (eligible for `/command`)."""
    if agent != "analyst" or not isinstance(rules, list):
        return False
    allowed = [r for r in rules if isinstance(r, dict) and r.get("effect") == "allow"]
    skills = {r.get("resource") for r in allowed if r.get("action") == "skill"}
    has_prop = any(isinstance(r.get("action"), str) and r["action"].startswith("litkit_")
                   and r["action"][7:] in _ALL_PROPOSE_TOOLS for r in allowed)
    return skills <= {"lit-ask"} and not has_prop


def _session(data):
    agent = data.get("agent", "build")
    if set(data) - {"title", "agent", "model", "permissions", "variant"} or agent not in ALLOWED_AGENTS:
        return False
    title = data.get("title", "")
    if (not isinstance(title, str) or len(title) > MAX_TITLE_LEN
            or ("model" in data and not _model_ref(data["model"]))
            or ("variant" in data and not _variant_ok(data["variant"]))):
        return False
    if "permissions" not in data:
        return agent in ("build", "coder", "verify") or agent in _AGENT_PERM_CHAT_AGENTS
    if agent in ("build", "coder", "verify"):
        return False
    rules = data["permissions"]
    if (not isinstance(rules, list) or not 1 <= len(rules) <= 120
            or rules[0] != {"action": "*", "resource": "*", "effect": "deny"}
            or not all(_allowed_rule(r, agent=agent) for r in rules)):
        return False
    allowed = [r for r in rules if r["effect"] == "allow"]
    allowed_skills = {r["resource"] for r in allowed if r["action"] == "skill"}
    eff_skills = _effective_skills(rules)
    prop_tools = {r["action"][7:] for r in allowed
                  if r["action"].startswith("litkit_") and r["action"][7:] in _ALL_PROPOSE_TOOLS}
    cfg = _AGENT_RULES.get(agent)
    if cfg is None:
        return False
    if not cfg.get("allow_any", True):
        if allowed:
            return False
    else:
        if not (prop_tools <= cfg["max_prop_tools"] and allowed_skills <= cfg["max_skills"]):
            return False
        if prop_tools:
            if not (cfg["req_propose_skills"] <= eff_skills):
                return False
        elif not (allowed_skills <= cfg["ro_max_skills"]):
            return False
    hidden = {a: set() for a in READ_ACTIONS}
    for r in rules:
        if r["action"] in hidden:
            if r["effect"] == "allow":
                hidden[r["action"]].clear()
            else:
                hidden[r["action"]].add(r["resource"])
    req_hidden = {".*", "*/.*", "*.env*", "sources/manuscripts/*"}
    return all(req_hidden <= hidden[a] for a in READ_ACTIONS
               if any(r["action"] == a and r["effect"] == "allow" for r in allowed))


def _dechunk(body):
    out, pos = bytearray(), 0
    while pos < len(body):
        end = body.find(b"\r\n", pos)
        if end < 0:
            raise ValueError("bad chunk")
        tok = body[pos:end].split(b";", 1)[0].strip()
        n = int(tok, 16)
        if n < 0:
            raise ValueError("negative chunk size")
        if not re.fullmatch(rb"[0-9A-Fa-f]+", tok):
            raise ValueError("bad chunk size")
        pos = end + 2
        if n == 0:
            return bytes(out)
        if pos + n + 2 > len(body) or body[pos + n:pos + n + 2] != b"\r\n":
            raise ValueError("truncated chunk")
        out += body[pos:pos + n]
        pos += n + 2
    raise ValueError("missing final chunk")


def _parse_resp_json(raw):
    while True:
        head, sep, body = raw.partition(b"\r\n\r\n")
        if not sep or not head.startswith(b"HTTP/1."):
            return None
        lines = head.split(b"\r\n")
        parts = lines[0].split(b" ", 2)
        if len(parts) < 2 or not parts[1].isdigit():
            return None
        code = int(parts[1])
        if 100 <= code < 200:
            raw = body
            continue
        if not 200 <= code < 300:
            return None
        chunked = any(ln.lower().startswith(b"transfer-encoding:") and b"chunked" in ln.lower() for ln in lines[1:])
        try:
            return json.loads(_dechunk(body) if chunked else body)
        except (ValueError, RecursionError):
            return None


def _set_bounded(store, sid, val):
    store.pop(sid, None)
    if len(store) >= MAX_TRACKED_SIDS:
        store.pop(next(iter(store)))
    store[sid] = val


def _allow_prompt_sid(sid, ok, agent=None, ro_ask=False):
    if not isinstance(sid, str) or not re.fullmatch(SID, sid):
        return
    with _SID_LOCK:
        if ok:
            _set_bounded(_PROMPT_SIDS, sid, True)
        else:
            _PROMPT_SIDS.pop(sid, None)
        if isinstance(agent, str) and agent in ALLOWED_AGENTS:
            _set_bounded(_SESSION_AGENTS, sid, agent)
        else:
            _SESSION_AGENTS.pop(sid, None)
        if ok and ro_ask and agent == "analyst":
            _set_bounded(_RO_ASK_SIDS, sid, True)
        else:
            _RO_ASK_SIDS.pop(sid, None)


def _inspect_session_resp(raw, expect_rules):
    """Update fail-closed _PROMPT_SIDS, _SESSION_AGENTS and _RO_ASK_SIDS BEFORE forwarding response bytes."""
    obj = _parse_resp_json(raw)
    data = obj.get("data") if isinstance(obj, dict) and isinstance(obj.get("data"), dict) else None
    if not data:
        return
    sid = data.get("id")
    if isinstance(expect_rules, tuple):
        want_prompt, req_ag = expect_rules[0], expect_rules[1]
        want_ro = bool(expect_rules[2]) if len(expect_rules) > 2 else False
        expect_perms = bool(expect_rules[3]) if len(expect_rules) > 3 else bool(want_prompt)
        resp_ag, resp_perms = data.get("agent"), data.get("permissions")
        if resp_ag is not None and resp_ag != req_ag:
            _allow_prompt_sid(sid, False, None, False)
        elif expect_perms:
            if resp_perms is not None and (
                not isinstance(resp_perms, list)
                or not _session({"agent": req_ag, "permissions": resp_perms})
                or (want_ro and not _is_ro_session(req_ag, resp_perms))
            ):
                _allow_prompt_sid(sid, False, None, False)
            else:
                _allow_prompt_sid(sid, want_prompt, req_ag, want_ro)
        elif resp_perms not in (None, []):
            _allow_prompt_sid(sid, False, None, False)
        else:
            _allow_prompt_sid(sid, want_prompt, req_ag, want_ro)
    else:  # GET /api/session/{sid}: allow /prompt or /command only when upstream session matches allowed agent & rules
        perms, ag = data.get("permissions"), data.get("agent")
        if ag in _AGENT_PERM_CHAT_AGENTS:
            ok_p = (perms in (None, [])) or (isinstance(perms, list) and _session({"agent": ag, "permissions": perms}))
            _allow_prompt_sid(sid, ok_p, ag if ok_p else None, False)
        elif ag in ("helper", "analyst"):
            ok_p = isinstance(perms, list) and _session({"agent": ag, "permissions": perms})
            _allow_prompt_sid(sid, ok_p, ag if ok_p else None, ok_p and _is_ro_session(ag, perms))
        elif ag in ("build", "coder", "verify"):
            _allow_prompt_sid(sid, False, ag if perms in (None, []) else None, False)
        else:
            _allow_prompt_sid(sid, False, None, False)


def _answer(value):
    texts = value if isinstance(value, list) else [value]
    return len(texts) <= 50 and all(isinstance(t, str) and len(t) <= MAX_ANSWER for t in texts)


def _opencode_body(method, path, payload):
    """Validate the litdesk request shape; return (checked_bytes, inspect_mode)."""
    if method != "POST" or path.endswith("/interrupt"):
        if payload:
            raise ValueError("this endpoint takes no body")
        mode = "get" if method == "GET" and path != "/api/session/active" and re.fullmatch(rf"/api/session/{SID}", path) else None
        return b"", mode
    data = json.loads(payload)
    if not isinstance(data, dict):
        raise ValueError("expected a JSON object")
    text, mode = data.get("text"), None
    if path == "/api/session":
        ok = _session(data)
        ag = data.get("agent", "build")
        expect_perms = "permissions" in data
        want_prompt = expect_perms or (ag in _AGENT_PERM_CHAT_AGENTS)
        ro_ask = _is_ro_session(ag, data.get("permissions")) if ok and expect_perms else False
        mode = (want_prompt, ag, ro_ask, expect_perms) if ok else None
    elif path.endswith("/command"):
        sid, cmd = path.split("/")[3], data.get("name")
        with _SID_LOCK:
            is_prompt, ag, is_ro_ask = sid in _PROMPT_SIDS, _SESSION_AGENTS.get(sid), sid in _RO_ASK_SIDS
        allowed_cmds = (CMD_AGENTS[ag] if ag == "analyst" and is_prompt and is_ro_ask
                        else CMD_AGENTS.get(ag, frozenset()) if not is_prompt and ag != "analyst" else frozenset())
        max_len = 8192 if cmd == "read" else 500
        bad_re = r"[`!$@\x00-\x09\x0b-\x1f\x7f]" if cmd == "read" else r"[`!$@\x00-\x1f\x7f]"
        ok = (set(data) == {"name", "text"} and isinstance(cmd, str) and cmd in allowed_cmds
              and isinstance(text, str) and len(text) <= max_len and not re.search(bad_re, text))
    elif path.endswith("/prompt"):
        sid = path.split("/")[3]
        with _SID_LOCK:
            allowed = sid in _PROMPT_SIDS and _SESSION_AGENTS.get(sid) in ("helper", "litdesk-chat", "analyst", "analyst-propose", "manuscript-chat")
        ok = (allowed and not (set(data) - {"text", "variant"}) and "text" in data
              and isinstance(text, str) and len(text) <= MAX_PROMPT_TEXT
              and ("variant" not in data or _variant_ok(data["variant"])))
    elif path.endswith("/model"):
        ok = (not (set(data) - {"model", "variant"}) and "model" in data and _model_ref(data["model"])
              and ("variant" not in data or _variant_ok(data["variant"])))
    elif path.endswith("/compact"):
        sid = path.split("/")[3]
        with _SID_LOCK:
            allowed = sid in _PROMPT_SIDS and _SESSION_AGENTS.get(sid) in ("litdesk-chat", "analyst", "analyst-propose", "manuscript-chat")
        ok = allowed and not data
    elif re.fullmatch(rf"{FORM}/reply", path):   # {answer: {q<i>: text | [text, …]}}
        ans = data.get("answer")
        ok = set(data) == {"answer"} and isinstance(ans, dict) and len(ans) <= 20 and all(
            re.fullmatch(r"q[0-9]{1,2}", k) and _answer(v) for k, v in ans.items())
    else:  # permission reply
        msg = data.get("message", "")
        ok = (not set(data) - {"decision", "message"} and data.get("decision") in ("once", "reject")
              and isinstance(msg, str) and len(msg) <= MAX_REPLY_MSG)
    if not ok:
        raise ValueError("request is outside the litdesk API contract")
    return json.dumps(data, ensure_ascii=True, allow_nan=False).encode(), mode


def _gate_opencode_auth(client_auth):
    """Prefer gate-held OPENCODE_SERVER_PASSWORD / LITKIT_AGENT_PASSWORD (app container never needs it); else forward Basic Auth."""
    pw = os.environ.get("OPENCODE_SERVER_PASSWORD") or os.environ.get("LITKIT_AGENT_PASSWORD") or ""
    if pw:
        user = (os.environ.get("OPENCODE_SERVER_USERNAME") or "opencode").strip() or "opencode"
        return "Basic " + base64.b64encode(f"{user}:{pw}".encode()).decode()
    return client_auth


def _forward_http(client, host, port, method, path, ctype, payload, auth=None, stream=False, on_response=None, extra_headers=None, resp_deadline=None):
    dl = BODY_DEADLINE if resp_deadline is None else resp_deadline
    upstream = None
    try:
        try:
            upstream = socket.create_connection((host, port), 10)
        except OSError:
            _http_err(client, 502, "Bad Gateway", "upstream unreachable")
            return
        upstream.settimeout(dl)
        hdrs = [f"{method} {path} HTTP/1.1", f"Host: {host}:{port}", "Accept: application/json, text/event-stream"]
        if auth:
            hdrs.append(f"Authorization: {auth}")
        for hk, hv in (extra_headers or ()):
            hdrs.append(f"{hk}: {hv}")
        if method == "POST" or payload:
            hdrs += [f"Content-Type: {ctype}", f"Content-Length: {len(payload)}"]
        hdrs.append("Connection: close")
        upstream.sendall(("\r\n".join(hdrs) + "\r\n\r\n").encode() + payload)
        client.settimeout(dl)
        if on_response is not None:
            buf = bytearray()
            while True:
                try:
                    data = upstream.recv(65536)
                except TimeoutError:
                    _http_err(client, 504, "Gateway Timeout", "upstream timed out")
                    return
                if not data:
                    break
                if len(buf) + len(data) > MAX_INSPECT_RESP:
                    _http_err(client, 502, "Bad Gateway", "upstream response too large")
                    return
                buf += data
            raw = bytes(buf)
            on_response(raw)
            client.sendall(raw)
            return
        if stream:
            upstream.settimeout(None)
            while True:
                rlist, _, _ = select.select([upstream, client], [], [])
                if client in rlist:
                    client.recv(1024)
                    return
                if upstream in rlist:
                    data = upstream.recv(65536)
                    if not data:
                        return
                    client.sendall(data)
        sent_any = False
        while True:
            try:
                data = upstream.recv(65536)
            except TimeoutError:
                if not sent_any:
                    _http_err(client, 504, "Gateway Timeout", "upstream timed out")
                return
            if not data:
                return
            sent_any = True
            client.sendall(data)
    except (OSError, ValueError):
        pass
    finally:
        client.close()
        if upstream is not None:
            upstream.close()


def ollama_relay(client, host, port):
    """Allow strictly one HTTP/1.x `GET /api/tags` or `POST /api/embed` per connection, then close both sockets."""
    req, err = _read_http(client, max_body=MAX_BODY_OLLAMA)
    if err is not None:
        return _reject(client, "ollama", *err)
    method, path, ctype, _auth, payload, _tok, _sid = req
    if method == "GET" and path == "/api/tags":
        if payload:
            return _reject(client, "ollama", 400, "Bad Request", "GET /api/tags takes no body", method, path)
        _forward_http(client, host, port, "GET", "/api/tags", ctype, b"")
        return
    if method != "POST" or path != "/api/embed":
        return _reject(client, "ollama", 403, "Forbidden", "litkit-gate allows only GET /api/tags and POST /api/embed on Ollama", method, path)
    if not payload:
        return _reject(client, "ollama", 411, "Length Required", "valid Content-Length required", method, path)
    payload, berr = _check_ollama_body(payload)
    if berr:
        return _reject(client, "ollama", *berr, method, path)
    _forward_http(client, host, port, "POST", "/api/embed", ctype, payload)


def _oc_max_body(method, path):
    return MAX_BODY_PROMPT if method == "POST" and re.fullmatch(rf"/api/session/{SID}/prompt", path) else MAX_BODY_OC


def opencode_relay(client, host, port, release_sem=None, sse_sem=None):
    """Allow strictly litdesk's OpenCode API endpoints, inject gate-held Basic Auth, block permission widening."""
    req, err = _read_http(client, max_body=_oc_max_body)
    if err is not None:
        return _reject(client, "opencode", *err)
    method, path, ctype, client_auth, payload, _tok, _sid = req
    if not any(m == method and rx.match(path) for m, rx in OPENCODE_ALLOW):
        return _reject(client, "opencode", 403, "Forbidden", f"litkit-gate blocks OpenCode {method} {path.split('?')[0]}", method, path)
    try:
        payload, mode = _opencode_body(method, path, payload)
    except json.JSONDecodeError:
        return _reject(client, "opencode", 403, "Forbidden", "invalid or disallowed OpenCode request body", method, path, log_reason="invalid OpenCode JSON body")
    except (ValueError, RecursionError) as exc:
        reason = str(exc) if isinstance(exc, ValueError) else "OpenCode JSON body recursion limit"
        return _reject(client, "opencode", 403, "Forbidden", "invalid or disallowed OpenCode request body", method, path, log_reason=reason)
    is_sse = method == "GET" and path == "/api/event"
    auth = _gate_opencode_auth(client_auth)
    if is_sse and sse_sem is not None:
        if not sse_sem.acquire(blocking=False):
            return _reject(client, "opencode", 503, "Service Unavailable", "too many event streams", method, path)
        if release_sem is not None:
            release_sem()
        try:
            _forward_http(client, host, port, method, path, ctype, payload, auth=auth, stream=True)
        finally:
            sse_sem.release()
        return
    _forward_http(client, host, port, method, path, ctype, payload, auth=auth, stream=is_sse,
                  on_response=(lambda raw: _inspect_session_resp(raw, mode)) if mode is not None else None)


def agent_mcp_relay(client, host, port):
    """Allow strictly GET /agent-mcp/tools and POST /agent-mcp/call with constant-time X-Agent-Token."""
    req, err = _read_http(client, max_body=MAX_BODY_MCP)
    if err is not None:
        return _reject(client, "agent-mcp", *err)
    method, path, ctype, _auth, payload, agent_tok, oc_sid = req
    want_tok = (os.environ.get("LITKIT_AGENT_TOKEN") or "").strip()
    if not want_tok or not agent_tok or not hmac.compare_digest(agent_tok, want_tok):
        return _reject(client, "agent-mcp", 401, "Unauthorized", "invalid X-Agent-Token", method, path)
    if (method, path) not in (("GET", "/agent-mcp/tools"), ("POST", "/agent-mcp/call")):
        return _reject(client, "agent-mcp", 403, "Forbidden", "litkit-gate allows only /agent-mcp/tools and /agent-mcp/call", method, path)
    extra = []
    if method == "POST":
        if not oc_sid or not re.fullmatch(SID, oc_sid):
            return _reject(client, "agent-mcp", 403, "Forbidden", "valid X-OpenCode-Session header required", method, path)
        extra.append(("X-Litkit-Session", oc_sid))
        extra.append(("X-OpenCode-Session", oc_sid))
        try:
            parsed = json.loads(payload)
            if not isinstance(parsed, dict):
                raise ValueError("expected JSON object")
            payload = json.dumps(parsed, ensure_ascii=True, allow_nan=False).encode("ascii")
        except (ValueError, RecursionError):
            return _reject(client, "agent-mcp", 400, "Bad Request", "invalid agent-mcp JSON body", method, path)
    elif payload:
        return _reject(client, "agent-mcp", 400, "Bad Request", "GET /agent-mcp/tools takes no body", method, path)
    _forward_http(client, host, port, method, path, ctype, payload, extra_headers=extra, resp_deadline=MCP_RESP_DEADLINE)


def _handle(client, host, port, mode, sem, sse_sem=None):
    held = [True]

    def release():
        if held[0]:
            held[0] = False
            sem.release()

    try:
        if mode == "ollama":
            ollama_relay(client, host, port)
            return
        if mode == "opencode":
            opencode_relay(client, host, port, release_sem=release, sse_sem=sse_sem)
            return
        if mode == "agent-mcp":
            agent_mcp_relay(client, host, port)
            return
        try:
            upstream = socket.create_connection((host, port), 10)
        except OSError:
            client.close()
            return
        relay(client, upstream)
    finally:
        try:
            client.close()
        except OSError:
            pass
        release()


def serve(listen, host, port, mode="tcp", srv=None, peer=None):
    cap = MAX_CONN if mode == "tcp" else (MAX_MCP_CONN if mode == "agent-mcp" else min(MAX_CONN, MAX_MODEL_CONN))
    sem = threading.Semaphore(cap)
    sse_sem = threading.Semaphore(MAX_SSE_CONN) if mode == "opencode" else None
    srv = srv or socket.create_server(("0.0.0.0", listen))
    while True:
        try:
            client, (addr, _) = srv.accept()
        except OSError:
            if getattr(srv, "fileno", lambda: 0)() < 0:
                return
            time.sleep(0.05)
            continue
        if peer is not None and addr != peer:
            client.close()
            continue
        if not sem.acquire(blocking=False):
            client.close()
            continue
        try:
            threading.Thread(target=_handle, args=(client, host, port, mode, sem, sse_sem), daemon=True).start()
        except RuntimeError:
            client.close()
            sem.release()


def parse_spec(spec):
    parts = spec.split(":")
    if len(parts) == 4 and parts[0] in ("ollama", "opencode", "agent-mcp"):
        mode, listen, host, port = parts[0], int(parts[1]), parts[2], int(parts[3])
    elif len(parts) == 3:
        mode, listen, host, port = "tcp", int(parts[0]), parts[1], int(parts[2])
    else:
        raise ValueError(f"bad gate spec: {spec!r}")
    if not host or not (1 <= listen <= 65535) or not (1 <= port <= 65535):
        raise ValueError(f"bad gate spec: {spec!r}")
    return mode, listen, host, port


if __name__ == "__main__":
    bound = []
    for spec in sys.argv[1:]:
        mode, listen, host, port = parse_spec(spec)
        peer = str(ipaddress.IPv4Address(os.environ["LITKIT_GATE_CLIENT"])) if mode in ("ollama", "opencode") else None
        bound.append((socket.create_server(("0.0.0.0", listen)), listen, host, port, mode, peer))
    for srv, listen, host, port, mode, peer in bound:
        threading.Thread(target=serve, args=(listen, host, port, mode, srv, peer), daemon=True).start()
    threading.Event().wait()

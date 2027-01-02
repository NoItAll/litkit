"""Shared SSE Hub for litdesk: one subscription to OpenCode's event stream (agent.py), fanned out per session."""
from __future__ import annotations

import contextlib
import logging
import queue
import sys
import threading
import time
from collections import defaultdict, deque

from .agent import AgentHTTPError, _clean_log, _error, _title, is_permission_error, parse_usage
from .model_spec import normalize_model, parse_model_spec

HUB_LOGGER = logging.getLogger("litkit.hub")


class Hub:
    """One subscription to OpenCode's event stream, fanned out per session.

    Subagents run in child sessions (session.created with parentID): their model switches per
    `model_policy`, their tools/permissions/questions/retries/errors route to the root session,
    and `idle` waits for the whole tree.
    """

    SETTLE = 1.5   # safety window after a subagent ends (2.5.1 emits session.inbox.enqueued before waking parent)
    THINKING_INTERVAL = 5.0   # throttle interval for reasoning / tool-input heartbeat status events
    STOP_GRACE = 15.0         # keep stopped mark briefly across forget() so late start events still interrupt
    DISCONNECT_FAIL_AFTER = 20.0   # fail waiting sessions promptly if OpenCode stream stays disconnected
    MAX_TRACKED = 4096

    def __init__(self, oc):
        self.oc = oc
        self.listeners = defaultdict(list)
        self.backlog = defaultdict(list)
        self.on_idle = {}
        self.parent = {}
        self.agents = {}
        self.busy = {}
        self.gen = defaultdict(int)
        self.on_child = lambda sid, parent: None   # agent_runner: record each child session below its parent (never raises)
        self.on_connect = lambda: None   # agent_runner: after each (re)connect, place sessions made while litdesk was away
        self.on_disconnect = lambda: None   # agent_runner: called when event stream drops/disconnects
        self.on_settled = lambda kind, item_id, root: None   # agent_runner: called when question/permission settles
        self.stopped = set()
        self.tools = {}
        self.asked = {}
        self.asked_info = {}
        self.model_policy = {}
        self.child_target = {}
        self.warned_race = set()
        self._last_thinking = {}
        self._recently_stopped = {}
        self._sending = {}
        self._prior_top = {}
        self._settle_timers = {}
        self.compacting = set()
        self.lock = threading.Lock()
        self.wake = threading.Event()
        self.thread = None
        self.connected = False
        self.settled = deque(maxlen=500)
        self.closed = False

    def reconnect(self):
        if self.oc and hasattr(self.oc, "close_stream"):
            self.oc.close_stream()
        self.wake.set()

    @staticmethod
    def _top_key(msg):
        if not isinstance(msg, dict):
            return None
        if msg.get("id") is not None:
            return ("id", msg.get("id"))
        if msg.get("type") == "idle":
            return ("idle", msg.get("outcome"), msg.get("reason"), msg.get("created"), msg.get("timestamp"))
        return None

    def _top_msg_key(self, sid):
        if not self.oc or not hasattr(self.oc, "messages"):
            return None
        try:
            msgs = self.oc.messages(sid, limit=1)
        except Exception:  # noqa: BLE001
            return None
        return self._top_key(msgs[0]) if isinstance(msgs, list) and msgs else None

    @contextlib.contextmanager
    def sending(self, sid):
        with self.lock:
            self._sending[sid] = self._sending.get(sid, 0) + 1
            self.gen[sid] += 1
            self._cap(self.gen)
        try:
            prior_top = self._top_msg_key(sid)
            with self.lock:
                if prior_top is not None:
                    self._prior_top[sid] = prior_top
                    self._cap(self._prior_top)
                else:
                    self._prior_top.pop(sid, None)
            yield
        finally:
            with self.lock:
                rem = self._sending.get(sid, 0) - 1
                if rem > 0:
                    self._sending[sid] = rem
                else:
                    self._sending.pop(sid, None)

    def set_model_policy(self, sid, model=None, agents=None):
        clean_agents = {k: m for k, v in (agents or {}).items() if (m := parse_model_spec(v))}
        clean_model = parse_model_spec(model)
        with self.lock:
            if clean_model or clean_agents:
                self.model_policy[sid] = {"model": clean_model, "agents": clean_agents}
            else:
                self.model_policy.pop(sid, None)

    def close(self):
        """End the event thread (tests, shutdown)."""
        self.closed = True
        with self.lock:
            timers = list(self._settle_timers.values())
            self._settle_timers.clear()
        for t in timers:
            t.cancel()
        self.reconnect()

    def start(self):
        self.wake.set()
        with self.lock:
            if not (self.thread and self.thread.is_alive()):
                self.thread = threading.Thread(target=self._run, name="opencode-events", daemon=True)
                self.thread.start()

    def _cap(self, d):
        while len(d) > self.MAX_TRACKED:
            d.pop(next(iter(d)), None)

    def reset(self, sid):
        with self.lock:
            self.backlog.pop(sid, None)
            self.stopped.discard(sid)
            self._recently_stopped.pop(sid, None)
            self._last_thinking.pop(sid, None)
            self._prior_top.pop(sid, None)
            self.compacting.discard(sid)
            timer = self._settle_timers.pop(sid, None)
            self.busy = {s: r for s, r in self.busy.items() if r != sid}
        if timer is not None:
            timer.cancel()

    def forget(self, sid):
        if not sid:
            return
        wake_qs = []
        timers = []
        with self.lock:
            gone = {sid}
            changed = True
            while changed:
                changed = False
                for c, p in list(self.parent.items()):
                    if p in gone and c not in gone:
                        gone.add(c)
                        changed = True
            for s in gone:
                self.backlog.pop(s, None)
                wake_qs.extend(self.listeners.pop(s, ()))
                self.on_idle.pop(s, None)
                self.parent.pop(s, None)
                self.agents.pop(s, None)
                self.gen.pop(s, None)
                self.stopped.discard(s)
                self.model_policy.pop(s, None)
                self.child_target.pop(s, None)
                self.warned_race.discard(s)
                self._last_thinking.pop(s, None)
                self._sending.pop(s, None)
                self._prior_top.pop(s, None)
                self.compacting.discard(s)
                if (timer := self._settle_timers.pop(s, None)) is not None:
                    timers.append(timer)
            self.busy = {s: r for s, r in self.busy.items() if s not in gone and r not in gone}
            self.asked = {f: s for f, s in self.asked.items() if s not in gone}
            self.asked_info = {f: v for f, v in self.asked_info.items() if f in self.asked}
        for timer in timers:
            timer.cancel()
        for q in wake_qs:
            q.put({"t": "idle"})

    def listen(self, sid):
        self.start()
        q: queue.Queue = queue.Queue()
        with self.lock:
            for ev in self.backlog.get(sid, []):
                q.put(ev)
            self.listeners[sid].append(q)
        return q

    def unlisten(self, sid, q):
        with self.lock:
            with contextlib.suppress(ValueError):
                self.listeners[sid].remove(q)
            if not self.listeners.get(sid):
                self.listeners.pop(sid, None)

    def emit(self, sid, ev):
        cb = None
        with self.lock:
            log = self.backlog[sid]
            if len(log) < 20000:
                log.append(ev)
            self._cap(self.backlog)
            qs = list(self.listeners.get(sid, []))
            if ev["t"] == "idle":
                self.model_policy.pop(sid, None)
                self._last_thinking.pop(sid, None)
                self._prior_top.pop(sid, None)
                cb = self.on_idle.pop(sid, None)
        for q in qs:
            q.put(ev)
        if cb is not None:
            threading.Thread(target=cb, daemon=True).start()

    def root(self, sid):
        seen = set()
        while sid not in seen:
            seen.add(sid)
            with self.lock:
                known = sid in self.parent
                par = self.parent.get(sid)
            if not known:
                cache = False
                info = None
                try:
                    info = self.oc.session(sid)
                    par = info.get("parentID") if isinstance(info, dict) else None
                    cache = isinstance(info, dict)
                except AgentHTTPError as e:
                    par = None
                    cache = e.code == 404
                except Exception:  # noqa: BLE001
                    par = None
                if cache:
                    with self.lock:
                        self.parent[sid] = par
                        self._cap(self.parent)
                        if isinstance(info, dict) and info.get("agent"):
                            self.agents.setdefault(sid, info["agent"])
                            self._cap(self.agents)
            if not par:
                break
            sid = par
        return sid

    def stop(self, sid):
        root = self.root(sid)
        now = time.monotonic()
        with self.lock:
            self.stopped.add(root)
            self._recently_stopped[root] = now
            self._cap(self._recently_stopped)
            kids = [s for s, r in self.busy.items() if r == root and s != root]
            self.busy = {s: r for s, r in self.busy.items() if s not in kids}
            top = root in self.busy
        for s in kids:
            self._interrupt(s)
        res, ok = None, False
        try:
            res = self.oc.interrupt(root)
            ok = isinstance(res, dict) and bool(res.get("interrupted"))
        finally:
            if not top:
                self.emit(root, {"t": "idle"})
            elif not ok:
                with self.lock:
                    self.busy.pop(root, None)
                self.emit(root, {"t": "idle"})
        return res

    def _interrupt(self, sid):
        with contextlib.suppress(Exception):
            self.oc.interrupt(sid)

    def _active_sids(self):
        try:
            if hasattr(self.oc, "active_sessions"):
                data = self.oc.active_sessions(timeout=6)
                if isinstance(data, dict):
                    return set(data.keys())
            resp = self.oc.call("GET", "/api/session/active", timeout=6)
            data = resp.get("data") if isinstance(resp, dict) else None
            if isinstance(data, dict):
                return set(data.keys())
        except Exception:  # noqa: BLE001
            pass
        return None

    def _inspect_outcome(self, sid):
        """Return (is_idle, error_msg_or_None, not_found, has_messages, top_key)."""
        try:
            msgs = self.oc.messages(sid, limit=5)
        except AgentHTTPError as e:
            return (
                e.code == 404,
                "The agent server stopped during this run." if e.code == 404 else None,
                e.code == 404,
                False,
                None,
            )
        except Exception:  # noqa: BLE001
            return (False, None, False, False, None)
        if not isinstance(msgs, list) or not msgs:
            return (False, None, False, False, None)
        top = msgs[0] if isinstance(msgs[0], dict) else {}
        tkey = self._top_key(top)
        if top.get("type") == "idle":
            outcome = top.get("outcome")
            if outcome == "failed":
                err = _error(top.get("error")) if top.get("error") else "The run failed while litdesk was disconnected."
                return (True, err, False, True, tkey)
            if outcome == "interrupted" and top.get("reason") not in (None, "user"):
                return (True, f"interrupted ({top['reason']})", False, True, tkey)
            return (True, None, False, True, tkey)
        return (False, None, False, True, tkey)

    def _is_idle(self, sid):
        idle, _, _, _, _ = self._inspect_outcome(sid)
        return idle

    def _reconcile_drop(self):
        with self.lock:
            tracked = (
                set(self.busy.values()) | set(self.compacting) | set(self.on_idle) | set(self.listeners)
            ) - set(self._sending)
            roots = {
                r: (
                    self.gen[r],
                    [s for s, x in self.busy.items() if x == r],
                    r in self.busy.values() or r in self.compacting or r in self.on_idle,
                    self._prior_top.get(r),
                )
                for r in tracked
            }
        if not roots:
            return
        active_ids = self._active_sids()
        for root, (gen, sids, was_busy, prior_top) in roots.items():
            tree = list(dict.fromkeys((*sids, root)))
            if active_ids is not None and any(s in active_ids for s in tree):
                continue
            idle, err_msg, not_found, has_msgs, top_key = self._inspect_outcome(root)
            if not was_busy and prior_top is not None and top_key == prior_top:
                continue
            if active_ids is None:
                if not all(self._is_idle(s) for s in tree):
                    continue
            else:
                # Server confirmed tree is not active; reconcile if it ended (idle), vanished (404), was busy, or had messages
                if not idle and not not_found and not was_busy and not has_msgs:
                    continue
                if not idle and not err_msg:
                    err_msg = "The agent server stopped during this run."
            with self.lock:
                if self.gen[root] != gen or root in self._sending:
                    continue
                if not was_busy and top_key is not None and self._prior_top.get(root) == top_key:
                    continue
                had = (
                    root in self.on_idle
                    or root in self.listeners
                    or root in self.compacting
                    or any(r == root for r in self.busy.values())
                )
                self.busy = {s: r for s, r in self.busy.items() if r != root}
                self.compacting.discard(root)
                self._prior_top.pop(root, None)
            if had:
                self._unask(lambda s, f, r=root: self.root(s) != r)
                self._unask_questions(lambda s, r=root: self.root(s) == r)
                if err_msg:
                    self.emit(root, {"t": "error", "message": err_msg})
                self.emit(root, {"t": "idle"})

    def _cached_root(self, sid):
        """Walk cached parent pointers under self.lock without issuing any HTTP calls."""
        cur = sid
        seen: set[str] = set()
        with self.lock:
            while cur and cur not in seen:
                seen.add(cur)
                nxt = self.parent.get(cur)
                if not nxt:
                    return cur
                cur = nxt
        return cur

    def _fail_disconnected(self):
        with self.lock:
            roots = list(
                (set(self.busy.values()) | set(self.compacting) | set(self.on_idle) | set(self.listeners))
                - set(self._sending)
            )
            if not roots:
                return
            root_set = set(roots)
            self.busy = {s: r for s, r in self.busy.items() if r not in root_set}
            self.compacting.difference_update(root_set)
        for root in roots:
            self._unask(lambda s, f, r=root: self._cached_root(s) != r, cached_only=True)
            self._unask_questions(lambda s, r=root: self._cached_root(s) == r, cached_only=True)
            self.emit(root, {"t": "error", "message": "Connection to the agent server was lost."})
            self.emit(root, {"t": "idle"})

    def _unask(self, keep, *, cached_only=False):
        """Close permission requests OpenCode no longer holds (where keep(sid, id) is false)."""
        with self.lock:
            items = list(self.asked.items())
        gone = [(f, s) for f, s in items if not str(f).startswith("frm_") and not keep(s, f)]
        with self.lock:
            gone = [(f, s) for f, s in gone if self.asked.pop(f, None)]
            for f, _ in gone:
                self.asked_info.pop(f, None)
            self.settled.extend(f for f, _ in gone)
        for f, s in gone:
            r = self._cached_root(s) if cached_only else self.root(s)
            self.emit(r, {"t": "permission-done", "id": f})
            with contextlib.suppress(Exception):
                self.on_settled("permission", f, r)

    def _unask_questions(self, match_sid, *, cached_only=False):
        with self.lock:
            items = [(f, s) for f, s in self.asked.items() if str(f).startswith("frm_")]
        for fid, s in items:
            if match_sid(s):
                self.settle(fid, cached_only=cached_only)

    def waiting(self):
        """Return root sessions whose tree has a question or permission request waiting for the user."""
        with self.lock:
            sids = list(self.asked.values())
        return {self.root(s) for s in sids if s}

    def settle(self, fid, *, cached_only=False):
        """Mark a question answered or dismissed so its box closes and re-sync never shows it again."""
        if not isinstance(fid, str) or not fid:
            return
        with self.lock:
            self.settled.append(fid)
            sid = self.asked.pop(fid, None)
        if sid:
            r = self._cached_root(sid) if cached_only else self.root(sid)
            self.emit(r, {"t": "question-done", "id": fid})
            with contextlib.suppress(Exception):
                self.on_settled("question", fid, r)

    def settle_permission(self, pid, *, cached_only=False):
        """Mark a permission request settled so re-syncs never re-surface it."""
        if not isinstance(pid, str) or not pid:
            return
        with self.lock:
            self.settled.append(pid)
            sid = self.asked.pop(pid, None)
            self.asked_info.pop(pid, None)
        if sid:
            r = self._cached_root(sid) if cached_only else self.root(sid)
            self.emit(r, {"t": "permission-done", "id": pid})
            with contextlib.suppress(Exception):
                self.on_settled("permission", pid, r)

    def _resync(self, dropped):
        """On (re)connecting, GET /api/form and /api/permission/request are the truth (missed questions and permission
        requests appear, settled ones close; `settled` keeps one ended meanwhile away); after a drop, ended trees idle."""
        with self.lock:
            known = set(self.asked)   # before the GETs: one asked meanwhile stays open
        with contextlib.suppress(Exception):  # noqa: BLE001 - unreachable: the stream reconnects
            pending = [f for f in self.oc.forms() if isinstance(f, dict)]
            for form in pending:
                self._dispatch({"type": "form.created", "data": {"form": form}})
            pending_ids = {f.get("id") for f in pending}
            for fid in {f for f in known if str(f).startswith("frm_")} - pending_ids:
                self.settle(fid)
            asks = [r for r in self.oc.call("GET", "/api/permission/request", timeout=10)["data"] if isinstance(r, dict)]
            with self.lock:
                cur_asked = set(self.asked)
            for r in asks:
                if r.get("id") not in cur_asked:
                    self._dispatch({"type": "permission.asked", "data": r})
            ask_ids = {r.get("id") for r in asks}
            self._unask(lambda s, f, ids=ask_ids: f not in known or f in ids)
        with self.lock:
            has_waiting = bool(self.listeners or self.busy or self.on_idle)
        if dropped or has_waiting:
            self._reconcile_drop()
        with contextlib.suppress(Exception):  # noqa: BLE001 - a hook failure must not stop the stream
            self.on_connect()

    def _run(self):
        delay, was_up, last_log, down_since = 1, False, 0.0, None
        while not self.closed:
            try:
                for ev in self.oc.events():
                    if not self.connected:
                        self.connected = True
                        delay = 1
                        down_since = None
                        threading.Thread(target=self._resync, args=(was_up,), daemon=True).start()
                        was_up = True
                    self._dispatch(ev)
            except Exception as exc:  # noqa: BLE001 - reconnect on any stream failure
                now = time.monotonic()
                if now - last_log >= 30.0 and not self.closed:
                    last_log = now
                    print(
                        f"litkit-hub: OpenCode event stream error ({type(exc).__name__}): retrying in {delay}s",
                        file=sys.stderr,
                        flush=True,
                    )
            prev_connected = self.connected
            self.connected = False
            if prev_connected:
                with contextlib.suppress(Exception):
                    self.on_disconnect()
            now = time.monotonic()
            if down_since is None:
                down_since = now
            elif now - down_since >= self.DISCONNECT_FAIL_AFTER:
                self._fail_disconnected()
                down_since = now
            self.wake.wait(delay)
            self.wake.clear()
            delay = min(delay * 2, 15)

    def _switch_child(self, sid, root, sub, target):
        try:
            self.oc.switch_model(sid, target, timeout=2)
            return True
        except Exception as e:  # noqa: BLE001
            self.emit(root, {"t": "warn", "message": f"{sub}: model switch to {target} failed ({str(e)[:160]})"})
            return False

    def _maybe_thinking(self, root):
        now = time.monotonic()
        with self.lock:
            last = self._last_thinking.get(root)
            if last is not None and (now - last) < self.THINKING_INTERVAL:
                return None
            self._last_thinking[root] = now
            self._cap(self._last_thinking)
        return {"t": "status", "status": "thinking"}

    def _dispatch(self, ev):
        if not isinstance(ev, dict):
            return
        typ, p = ev.get("type", ""), ev.get("data")
        if not isinstance(typ, str):
            return
        if typ == "experimental.job.updated" and isinstance(p, dict) and isinstance(info := p.get("info"), dict):
            if (
                info.get("kind") == "subagent"
                and info.get("status") == "running"
                and (cid := info.get("childSessionID"))
                and (pid := info.get("sessionID"))
            ):
                root = self.root(pid)
                with self.lock:
                    self.parent[cid] = pid
                    self.agents.setdefault(cid, info.get("agent") or "subagent")
                    self._cap(self.parent)
                    self._cap(self.agents)
                    self.busy[cid] = root
                    self.gen[root] += 1
                    self._cap(self.gen)
                self.on_child(cid, pid)
            return None
        if typ == "form.created" and isinstance(p, dict) and isinstance(p.get("form"), dict):
            p = p["form"]   # an agent's question
        sid = p.get("sessionID") if isinstance(p, dict) else None
        if not sid:
            return
        if typ == "session.created":
            up = p.get("parentID")
            with self.lock:
                sub = p.get("agent") or self.agents.get(sid) or "subagent"
                self.parent[sid] = up
                self.agents[sid] = sub
                self._cap(self.parent)
                self._cap(self.agents)
            if not up:
                return None
            root = self.root(up)
            self.on_child(sid, up)
            with self.lock:
                pol = self.model_policy.get(root)
            target = (((pol.get("agents") or {}).get(sub) or pol.get("model")) if pol else None)
            if target:
                with self.lock:
                    self.child_target[sid] = target
                self._switch_child(sid, root, sub, target)
            return self._execution("started", p, sid, root, quiet=True)
        root = self.root(sid)
        if typ == "session.inbox.enqueued" and sid == root:
            with self.lock:
                self.gen[root] += 1
            return None
        if typ == "session.step.started" and sid != root:
            actual = (normalize_model(p.get("model")) or {}).get("id")
            warn_info = None
            with self.lock:
                target = self.child_target.get(sid)
                if target and actual and actual != target and sid not in self.warned_race:
                    self.warned_race.add(sid)
                    warn_info = (self.agents.get(sid) or "subagent", target)
            if warn_info:
                sub, target = warn_info
                self.emit(root, {"t": "warn", "message": f"{sub}: its first step ran on {actual}; the next ones use {target}"})
                threading.Thread(target=self._switch_child, args=(sid, root, sub, target), daemon=True).start()
            return None
        if typ.startswith("session.compaction."):
            return self._compaction(typ.rsplit(".", 1)[1], p, sid, root)
        if typ.startswith("session.execution."):
            return self._execution(typ.rsplit(".", 1)[1], p, sid, root)
        sub_agent = None
        if sid != root:
            with self.lock:
                sub_agent = self.agents.get(sid) or "subagent"
        out = self._convert(typ, p, sub_agent, root=root)
        if out and (sid == root or out["t"] not in ("delta", "text", "usage")):
            self.emit(root, out)

    def _convert_tool(self, typ, p, msg, pre, root):
        call = f"{msg}:{p.get('id')}"
        if typ == "session.tool.input.started":
            with self.lock:
                self.tools[call] = (pre + (p.get("name") or "tool"), "")
                while len(self.tools) > 20000:
                    self.tools.pop(next(iter(self.tools)), None)
            return self._maybe_thinking(root) if root else None
        if typ.startswith("session.tool.input."):
            return self._maybe_thinking(root) if root else None
        with self.lock:
            name, title = self.tools.get(call, (pre + (p.get("name") or "tool"), ""))
            if typ == "session.tool.called":
                title = _title(p.get("input"))
                self.tools[call] = (name, title)
                while len(self.tools) > 20000:
                    self.tools.pop(next(iter(self.tools)), None)
            elif typ in ("session.tool.success", "session.tool.failed"):
                self.tools.pop(call, None)
        status = {
            "session.tool.called": "running",
            "session.tool.success": "completed",
            "session.tool.failed": "error",
        }.get(typ)
        perm_denied = False
        if typ == "session.tool.failed":
            err_obj = p.get("error")
            err_text = _error(err_obj)
            perm_denied = is_permission_error(err_obj) or is_permission_error(err_text)
            if perm_denied and "permission" not in err_text.lower():
                err_text = f"Permission denied: {err_text}"
            title = f"{title} - {err_text}".strip(" -")[:300]
            if perm_denied:
                HUB_LOGGER.warning(
                    "Permission denied in tool call: session=%s root=%s tool=%s detail=%s",
                    _clean_log(p.get("sessionID") or "-"),
                    _clean_log(root or "-"),
                    _clean_log(name),
                    _clean_log(title),
                )
        if not status:
            return None
        ev_out = {"t": "tool", "msg": msg, "part": call, "tool": name, "status": status, "title": title}
        if typ == "session.tool.failed":
            ev_out["permission_denied"] = perm_denied
        return ev_out

    def _convert_permission(self, typ, p, pre, root):
        if typ == "permission.asked":
            pid = p.get("id")
            with self.lock:
                if not pid or pid in self.asked or pid in self.settled:
                    return None   # shown or ended already (a late re-sync)
                self.asked[pid] = p.get("sessionID")
                self._cap(self.asked)
                self.asked_info[pid] = {
                    "permission": p.get("action") or "permission",
                    "title": pre.strip(": "),
                    "patterns": p.get("resources") or [],
                }
                self._cap(self.asked_info)
            HUB_LOGGER.warning(
                "Permission requested: session=%s root=%s id=%s action=%s resources=%s",
                _clean_log(p.get("sessionID") or "-"),
                _clean_log(root or "-"),
                _clean_log(pid),
                _clean_log(p.get("action")),
                _clean_log(p.get("resources") or []),
            )
            return {
                "t": "permission",
                "id": pid,
                "permission": p.get("action"),
                "title": pre.strip(": "),
                "patterns": p.get("resources") or [],
                "save": p.get("save") or [],
            }
        if typ == "permission.replied":
            rid = p.get("requestID")
            if not rid:
                return None
            decision = str(p.get("decision") or p.get("reply") or "")
            with self.lock:
                self.settled.append(rid)
                self.asked.pop(rid, None)
                info_meta = self.asked_info.pop(rid, None)
            if root:
                with contextlib.suppress(Exception):
                    self.on_settled("permission", rid, root)
            if str(decision).strip().lower() in ("reject", "rejected", "deny", "denied"):
                HUB_LOGGER.warning(
                    "Permission rejected: session=%s root=%s id=%s action=%s resources=%s",
                    _clean_log(p.get("sessionID") or "-"),
                    _clean_log(root or "-"),
                    _clean_log(rid),
                    _clean_log((info_meta or {}).get("permission") or "-"),
                    _clean_log((info_meta or {}).get("patterns") or []),
                )
            else:
                HUB_LOGGER.info(
                    "Permission replied: session=%s root=%s id=%s decision=%s",
                    _clean_log(p.get("sessionID") or "-"),
                    _clean_log(root or "-"),
                    _clean_log(rid),
                    _clean_log(decision or "-"),
                )
            done_ev = {"t": "permission-done", "id": rid}
            if decision:
                done_ev["decision"] = decision
            if info_meta:
                for k in ("permission", "patterns", "title"):
                    if info_meta.get(k):
                        done_ev[k] = info_meta[k]
            return done_ev
        return None

    def _convert_form(self, typ, p, pre):
        if typ == "form.created" and isinstance(md := p.get("metadata"), dict) and md.get("kind") == "question":
            fid = p.get("id")
            if not isinstance(fid, str) or not fid:
                return None
            with self.lock:
                if fid in self.asked or fid in self.settled:
                    return None   # shown already, or settled (a late re-sync)
                self.asked[fid] = p.get("sessionID")
                self._cap(self.asked)
            return {
                "t": "question",
                "id": fid,
                "title": pre.strip(": "),
                "fields": p["fields"] if isinstance(p.get("fields"), list) else [],
            }
        if typ in ("form.replied", "form.cancelled"):
            fid = p.get("id")
            if not isinstance(fid, str) or not fid:
                return None
            return self.settle(fid)
        return None

    def _convert(self, typ, p, sub, root=None):
        msg = p.get("assistantMessageID")
        pre = f"{sub}: " if sub else ""
        if typ.startswith("session.reasoning."):
            return self._maybe_thinking(root) if root else {"t": "status", "status": "thinking"}
        if typ in ("session.text.delta", "session.text.ended"):
            key = "delta" if typ.endswith("delta") else "text"
            return {"t": key, "msg": msg, "part": f"{msg}:{p.get('ordinal', 0)}", "text": p.get(key) or ""}
        if typ.startswith("session.tool."):
            return self._convert_tool(typ, p, msg, pre, root)
        if typ.startswith("permission."):
            return self._convert_permission(typ, p, pre, root)
        if typ.startswith("form."):
            return self._convert_form(typ, p, pre)
        # OpenCode v2.5.1 `session.usage.updated` carries cumulative session-lifetime totals summed across all steps
        # and turns (not current context occupancy); only `session.step.ended` reflects per-step context window size.
        if typ == "session.step.ended" and not sub:
            if (u := parse_usage(p)) is not None:
                return {"t": "usage", **u}
            return None
        if typ == "session.retry.scheduled":
            return {"t": "retry", "attempt": p.get("attempt"), "message": pre + _error(p.get("error"))}
        return None

    def _compaction(self, phase, p, sid, root):
        if sid != root:
            return None
        if phase == "started":
            with self.lock:
                self.compacting.add(sid)
                self._prior_top.pop(root, None)
                self.gen[root] += 1
            self.emit(root, {"t": "status", "status": "compacting"})
            self.emit(root, {"t": "compaction", "phase": "started", "reason": str(p.get("reason") or "")})
            return None
        if phase in ("ended", "completed", "succeeded"):
            with self.lock:
                self.compacting.discard(sid)
                in_exec = root in self.busy.values()
            ev = {"t": "compaction", "phase": "ended", "reason": str(p.get("reason") or "")}
            if (u := parse_usage(p)) is not None:
                ev["usage"] = u
                self.emit(root, {"t": "usage", **u})
            self.emit(root, ev)
            if not in_exec:
                self.emit(root, {"t": "idle"})
            return None
        if phase == "failed":
            with self.lock:
                self.compacting.discard(sid)
                in_exec = root in self.busy.values()
            msg = _error(p.get("error")) if p.get("error") else "Compaction failed"
            self.emit(root, {"t": "compaction", "phase": "failed", "message": msg})
            self.emit(root, {"t": "error", "message": msg})
            if not in_exec:
                self.emit(root, {"t": "idle"})
            return None
        return None

    def _execution(self, end, p, sid, root, quiet=False):
        is_sub = sid != root
        now = time.monotonic()
        with self.lock:
            pre = f"{self.agents.get(sid) or 'subagent'}: " if is_sub else ""
            if end == "started":
                self.busy[sid] = root
                self.gen[root] += 1
                if sid == root:
                    self._prior_top.pop(root, None)
            else:
                self.busy.pop(sid, None)
                self.child_target.pop(sid, None)
                self.warned_race.discard(sid)
            recent_ts = self._recently_stopped.get(root)
            if recent_ts is not None and (now - recent_ts) >= self.STOP_GRACE:
                self._recently_stopped.pop(root, None)
                recent_ts = None
            stop = root in self.stopped or recent_ts is not None
            left = root in self.busy.values()
            gen = self.gen[root]
        if end != "started":
            self._unask(lambda s, f: s != sid)   # its permission requests ended with it (opencode-v2.md)
            self._unask_questions(lambda s: s == sid)
        if end == "started":
            if stop and not quiet:
                threading.Thread(target=self._interrupt, args=(sid,), daemon=True).start()
            return quiet or self.emit(root, {"t": "status", "status": "busy"})
        if end == "failed":
            err_obj = p.get("error")
            err_text = _error(err_obj)
            ev = {"t": "error", "message": pre + err_text}
            if is_sub:
                ev["sub"] = True
            if is_permission_error(err_obj) or is_permission_error(err_text):
                HUB_LOGGER.warning(
                    "Permission denied in execution: session=%s root=%s sub=%s detail=%s",
                    _clean_log(sid),
                    _clean_log(root),
                    is_sub,
                    _clean_log(ev["message"]),
                )
            else:
                HUB_LOGGER.warning(
                    "Execution failed: session=%s root=%s sub=%s detail=%s",
                    _clean_log(sid),
                    _clean_log(root),
                    is_sub,
                    _clean_log(ev["message"]),
                )
            self.emit(root, ev)
        elif end == "interrupted" and p.get("reason") not in (None, "user"):
            ev = {"t": "error", "message": f"{pre}interrupted ({p['reason']})"}
            if is_sub:
                ev["sub"] = True
            self.emit(root, ev)
        if left:
            return
        if sid == root or stop:
            return self.emit(root, {"t": "idle"})
        timer = threading.Timer(self.SETTLE, self._settled, (root, gen))
        timer.daemon = True
        with self.lock:
            prev = self._settle_timers.pop(root, None)
            self._settle_timers[root] = timer
        if prev is not None:
            prev.cancel()
        timer.start()

    def _settled(self, root, gen):
        with self.lock:
            self._settle_timers.pop(root, None)
            quiet = (not self.closed) and (root in self.gen) and self.gen[root] == gen and root not in self.busy.values()
        if quiet:
            self.emit(root, {"t": "idle"})

"""OpenCode v2 live job & chat orchestrator for human_app (:8765), composing litkit.api.runner components."""
from __future__ import annotations

import contextlib
import json
import logging
import threading
import time
from collections import OrderedDict, deque
from typing import Any

from ..agent import AgentDown, AgentHTTPError, OpenCode, require_sandbox
from ..db.revisions import record_session_parent, session_tree
from ..hub import Hub
from ..models import now_iso
from ..services.workspace import Workspace
from .agent_app import invalidate_session_cache
from .events import EventBus
from .runner import (
    ALLOWED_COMMANDS,
    CMD_AGENT,
    BriefsMixin,
    ChatMixin,
    HelpersMixin,
    JobsMixin,
    _build_carried_briefs_blocks,
    _chat_permissions,
    _chat_session_policy,
    _resolve_chat_library_scope,
)

from .runner.policy import RUNNER_LOGGER, is_grading_verify_job

logger = logging.getLogger(__name__)

__all__ = [
    "ALLOWED_COMMANDS",
    "AgentRunner",
    "CMD_AGENT",
    "_build_carried_briefs_blocks",
    "_chat_permissions",
    "_chat_session_policy",
    "_resolve_chat_library_scope",
    "require_sandbox",
]


class AgentRunner(JobsMixin, ChatMixin, BriefsMixin, HelpersMixin):
    """Manages workspace settings, OpenCode status, permissions, questions, background jobs, and live chat turns."""

    def __init__(self, ws: Workspace, bus: EventBus, *, oc: OpenCode | None = None) -> None:
        self.ws = ws
        self.bus = bus
        self.oc = oc or OpenCode(vault=ws.root)
        self.hub = Hub(self.oc)
        self._chat_policy: dict[str, str] = {}
        self._chat_model: dict[str, str | None] = {}
        self._chat_thinking: dict[str, str] = {}
        self._brief_cache: OrderedDict[tuple[str, str, str, str, str], str] = OrderedDict()
        self._active_chat_sids: dict[str, str] = {}
        self._chat_locks: dict[str, threading.Lock] = {}
        self._stopped_jobs: set[str] = set()
        self._local_job_sessions: dict[str, str] = {}
        self._cancelled_chats: set[str] = set()
        self._deleted_chats: set[str] = set()
        self._zombie_sids_to_interrupt: set[str] = set()
        self._launching_jobs: dict[tuple[str, str, str], threading.Event] = {}
        self._online_cache: tuple[float, bool] | None = None
        self._state_lock = threading.Lock()
        self._inbox_lock = threading.Lock()
        self._inbox_cond = threading.Condition(self._inbox_lock)
        self._inbox_launching = False
        self._inbox_pending_rerun = False
        self._inbox_pending_model: str | None = None
        self._extract_queue: deque[str] = deque()
        self._deferred_extract_queue: deque[str] = deque()
        self._read_verify_jobs: dict[str, set[str]] = {}
        self._extracting = False
        self.hub.on_connect = self._on_hub_connect
        self.hub.on_disconnect = self._on_hub_disconnect
        self.hub.on_settled = self._on_hub_settled
        self.hub.on_child = self._on_hub_child
        self._reconcile_zombie_jobs()

    def _require_sandbox(self) -> None:
        """Indirection seam so tests patching `litkit.api.agent_runner.require_sandbox` cover all runner mixins."""
        require_sandbox(self.oc.url)

    def _on_hub_connect(self) -> None:
        with self._state_lock:
            self._online_cache = (time.monotonic(), True)
        self.bus.publish({"t": "agent", "online": True})
        self._abort_zombie_sessions()
        self._resume_extract_queue_on_connect()

    def _on_hub_disconnect(self) -> None:
        with self._state_lock:
            self._online_cache = (time.monotonic(), False)
        self.bus.publish({"t": "agent", "online": False})

    def _on_hub_child(self, child_sid: str, parent_sid: str) -> None:
        if child_sid and parent_sid and child_sid != parent_sid:
            with contextlib.suppress(Exception):
                record_session_parent(self.ws.db, child_sid, parent_sid)

    def _on_hub_settled(self, kind: str, item_id: str, root_sid: str) -> None:
        self.bus.publish({"t": f"{kind}-done", "id": item_id, "session_id": root_sid})

    def _abort_zombie_sessions(self) -> None:
        with self._state_lock:
            sids = list(self._zombie_sids_to_interrupt)
        for sid in sids:
            try:
                self.oc.interrupt(sid)
            except AgentDown:
                continue  # retry when hub connects
            except Exception:  # noqa: BLE001
                pass
            with self._state_lock:
                self._zombie_sids_to_interrupt.discard(sid)

    def _reconcile_zombie_jobs(self) -> None:
        """Reset any stale turn-scoped chat write flags and mark crashed 'running' jobs as stopped."""
        with contextlib.suppress(Exception):
            self._set_chat_turn_grants(None)
        stale = self.ws.db.conn.execute("SELECT id, session_id, output_md FROM jobs WHERE status = 'running'").fetchall()
        if not stale:
            return
        zombie_sids = [
            str(r["session_id"])
            for r in stale
            if r["session_id"] and not str(r["session_id"]).startswith("coljob-")
        ]
        ts = now_iso()
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            for r in stale:
                out_md = (r["output_md"] or "").strip()
                msg = f"{out_md}\n\ninterrupted by server restart" if out_md else "interrupted by server restart"
                tx.update_row(
                    "jobs",
                    {"id": r["id"]},
                    {"status": "stopped", "ended_at": ts, "output_md": msg},
                )
        if zombie_sids:
            with self._state_lock:
                self._zombie_sids_to_interrupt.update(zombie_sids)
            threading.Thread(target=self._abort_zombie_sessions, name="litkit-zombie-abort", daemon=True).start()

    def has_active_chat_session(self, session_ids: set[str]) -> bool:
        if not session_ids:
            return False
        with self._state_lock:
            return any(sid in session_ids for sid in self._active_chat_sids.values())

    def active_chat_ids(self) -> list[str]:
        with self._state_lock:
            return list(self._active_chat_sids.keys())

    def forget_chat(self, chat_id: str, *, session_id: str | None = None, stop_session: bool = False) -> None:
        """Release in-memory runner and hub state for a deleted chat, waking any in-flight turn immediately."""
        with self._state_lock:
            active_sid = self._active_chat_sids.pop(chat_id, None)
            self._chat_policy.pop(chat_id, None)
            self._chat_model.pop(chat_id, None)
            self._chat_thinking.pop(chat_id, None)
            lock = self._chat_locks.pop(chat_id, None)
            if bool(active_sid) or (lock is not None and lock.locked()):
                self._deleted_chats.add(chat_id)
                self._cancelled_chats.add(chat_id)
            else:
                self._deleted_chats.discard(chat_id)
                self._cancelled_chats.discard(chat_id)
        for s in {active_sid, session_id}:
            if s:
                invalidate_session_cache(s)
                if stop_session:
                    with contextlib.suppress(Exception):
                        self.hub.stop(s)
                self.hub.forget(s)

    def reset_chat_session(self, chat_id: str, session_id: str | None = None) -> None:
        """Clear cached OpenCode session state when Undo empties a chat's conversation turns."""
        with self._state_lock:
            if chat_id in self._active_chat_sids:
                return
            self._chat_policy.pop(chat_id, None)
            self._chat_model.pop(chat_id, None)
            self._chat_thinking.pop(chat_id, None)
        if session_id:
            invalidate_session_cache(session_id)
            self.hub.forget(session_id)

    def _get_chat_lock(self, chat_id: str) -> threading.Lock:
        with self._state_lock:
            lock = self._chat_locks.get(chat_id)
            if lock is None:
                lock = threading.Lock()
                self._chat_locks[chat_id] = lock
            return lock

    def get_settings(self) -> dict[str, Any]:
        """Load persisted workspace settings from .litkit/settings.json merged with defaults."""
        return self.ws.get_settings()

    def update_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        """Validate and atomically persist workspace settings into .litkit/settings.json (mode 0600)."""
        path = self.ws.settings_path()
        if path.is_file() and not path.is_symlink():
            try:
                parsed = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(parsed, dict):
                    raise ValueError("settings.json must contain a JSON object")
            except (json.JSONDecodeError, ValueError) as exc:
                logger.warning("Refusing to overwrite corrupt %s: %s", path, exc)
                raise ValueError(
                    f"settings.json has a JSON syntax error ({exc}); fix or remove .litkit/settings.json before saving settings"
                ) from None
        return self.ws.update_settings(patch)

    def is_agent_online(self, *, ttl: float = 2.0) -> bool:
        """Dynamically check whether OpenCode is reachable with a short cache invalidated by Hub events."""
        now = time.monotonic()
        with self._state_lock:
            cached = self._online_cache
        if cached is not None and (now - cached[0]) < ttl:
            return cached[1]
        try:
            ok = bool((self.oc.check() or {}).get("ok"))
        except Exception:  # noqa: BLE001
            ok = False
        with self._state_lock:
            self._online_cache = (time.monotonic(), ok)
        return ok

    def status(self) -> dict[str, Any]:
        chk = self.oc.check()
        ok = bool(chk.get("ok"))
        with self._state_lock:
            self._online_cache = (time.monotonic(), ok)
        models: list[dict[str, Any]] = []
        default_model: dict[str, Any] | None = None
        permissions: list[dict[str, Any]] = []
        questions: list[dict[str, Any]] = []
        if ok:
            if isinstance(self.hub, Hub) and not (self.hub.thread and self.hub.thread.is_alive()):
                with contextlib.suppress(Exception):
                    self.hub.start()
            try:
                models = self.oc.models()
            except Exception as e:
                logger.warning("Failed to list runtime models: %s", e)
                models = []
            try:
                default_model = self.oc.default_model()
            except Exception as e:
                logger.warning("Failed to fetch runtime default model: %s", e)
                default_model = None
            try:
                permissions = (self.oc.call("GET", "/api/permission/request", timeout=6) or {}).get("data") or []
            except Exception:
                permissions = []
            try:
                questions = self.oc.forms() or []
            except Exception:
                questions = []
            if permissions or questions:
                grading_sids = self._grading_session_ids()
                permissions = [
                    {**p, "is_grading": self._is_grading_session(p, grading_sids)}
                    if isinstance(p, dict)
                    else p
                    for p in permissions
                ]
                questions = [
                    {**q, "is_grading": self._is_grading_session(q, grading_sids)}
                    if isinstance(q, dict)
                    else q
                    for q in questions
                ]
        return {
            "check": chk,
            "hub_connected": bool(getattr(self.hub, "connected", False)),
            "models": models,
            "default_model": default_model,
            "permissions": permissions,
            "questions": questions,
            "active_chat_ids": self.active_chat_ids(),
        }

    def _grading_session_ids(self) -> set[str]:
        """Return all root and subagent session IDs belonging to Grading Mode chats or `/verify --manuscript` jobs."""
        conn = self.ws.db.conn
        roots: set[str] = set()
        for r in conn.execute("SELECT session_id FROM chats WHERE kind IN ('manuscript', 'grading') AND session_id IS NOT NULL").fetchall():
            if r["session_id"]:
                roots.add(str(r["session_id"]))
        for r in conn.execute("SELECT session_id, args_text FROM jobs WHERE cmd = 'verify' AND session_id IS NOT NULL").fetchall():
            if r["session_id"] and is_grading_verify_job("verify", r["args_text"]):
                roots.add(str(r["session_id"]))
        return set(session_tree(conn, roots))

    def _is_grading_session(self, item: dict[str, Any], grading_sids: set[str]) -> bool:
        sid = str(item.get("sessionID") or item.get("session_id") or "").strip()
        if not sid or not grading_sids:
            return False
        if sid in grading_sids:
            return True
        if hasattr(self.hub, "root"):
            with contextlib.suppress(Exception):
                root_sid = self.hub.root(sid)
                if root_sid and root_sid in grading_sids:
                    return True
        return False

    def reply_permission(self, sid: str, pid: str, decision: str, message: str | None = None) -> dict[str, Any]:
        if decision not in ("once", "reject"):
            raise ValueError("decision must be once or reject")
        if decision == "reject":
            RUNNER_LOGGER.warning("Permission reply: session=%s id=%s decision=%s", sid, pid, decision)
        else:
            RUNNER_LOGGER.info("Permission reply: session=%s id=%s decision=%s", sid, pid, decision)
        try:
            self.oc.permit(pid, decision, message=message, sid=sid)
        except AgentHTTPError as e:
            if e.code in (404, 409):
                if isinstance(self.hub, Hub):
                    self.hub.settle_permission(pid)
                self.bus.publish({"t": "permission-done", "id": pid, "session_id": sid})
            raise
        self.bus.publish({"t": "permission-done", "id": pid, "session_id": sid})
        return {"ok": True, "id": pid, "decision": decision}

    def reply_question(self, sid: str, fid: str, answer: dict[str, Any] | None = None, message: str = "") -> dict[str, Any]:
        try:
            self.oc.answer(fid, sid, answer=answer, message=message)
        except AgentHTTPError as e:
            if e.code in (404, 409):
                self.hub.settle(fid)
                self.bus.publish({"t": "question-done", "id": fid, "session_id": sid})
            raise
        self.hub.settle(fid)
        self.bus.publish({"t": "question-done", "id": fid, "session_id": sid})
        return {"ok": True, "id": fid}

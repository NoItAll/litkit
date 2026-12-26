"""Background job execution, /inbox coalescing, post-/read /verify, and extract-on-add queue."""
from __future__ import annotations

import contextlib
import json
import queue
import threading
import time
from typing import Any

from ...agent import AgentDown, AgentHTTPError, extract_tools, format_agent_error, last_answer
from ...db import items_written, record_session_parent
from ...models import now_iso, short_id
from ...services import ingest, knowledge, sources
from ...services.workspace import dump_json
from .policy import (
    ALLOWED_COMMANDS,
    CMD_AGENT,
    RUNNER_LOGGER,
    _LIVE_EVENTS,
    _TRANSCRIPT_EXTRACT,
    _VERIFY_MANUSCRIPT_RE,
    _chat_permissions,
    _read_needs_primary,
)


_INBOX_LAUNCH_WAIT_S = 15.0


class JobsMixin:
    """Mixin implementing background OpenCode jobs and queued auto-extraction for AgentRunner."""

    @staticmethod
    def _hydrate_job_row(row: Any, *, keep_tools_json: bool = False) -> dict[str, Any]:
        d = dict(row)
        raw = d.get("tools_json") if keep_tools_json else d.pop("tools_json", "[]")
        d["tools"] = json.loads(raw or "[]")
        return d

    def list_jobs(self, limit: int = 100, offset: int = 0) -> list[dict[str, Any]]:
        rows = self.ws.db.conn.execute(
            "SELECT * FROM jobs ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?",
            (limit, max(0, int(offset))),
        ).fetchall()
        return [self._hydrate_job_row(r) for r in rows]

    def _running_inbox_job(self) -> dict[str, Any] | None:
        row = self.ws.db.conn.execute(
            "SELECT * FROM jobs WHERE cmd = 'inbox' AND status = 'running' ORDER BY started_at DESC LIMIT 1"
        ).fetchone()
        return self._hydrate_job_row(row) if row is not None else None

    def _resolve_job_models(
        self, cmd: str, text: str, model: str | None
    ) -> tuple[str | None, dict[str, str], str]:
        settings = self.get_settings()
        explicit = (model or "").strip()
        default_model = (settings.get("default_model") or "").strip()
        small_model = (settings.get("small_model") or "").strip()
        verifier_model = (settings.get("verifier_model") or "").strip()
        is_ms_verify = cmd == "verify" and bool(_VERIFY_MANUSCRIPT_RE.search(text or ""))
        session_model: str | None = (
            verifier_model if (is_ms_verify and not explicit and verifier_model) else (explicit or default_model or None)
        )
        agent_overrides: dict[str, str] = {}
        override_agent = {"read": "extractor", "inbox": "inbox", "lint": "lint"}.get(cmd)
        if override_agent:
            if explicit:
                agent_overrides[override_agent] = explicit
            elif small_model and (cmd != "read" or not _read_needs_primary(text)):  # judging needs the main model
                agent_overrides[override_agent] = small_model
        elif cmd == "verify":
            if verifier_model:
                agent_overrides["verifier"] = verifier_model
                agent_overrides["point-checker"] = verifier_model
            if settings.get("second_reader_model"):
                agent_overrides["second-reader"] = settings["second_reader_model"]
                agent_overrides["blind-auditor"] = settings["second_reader_model"]
        if explicit:
            recorded = explicit
        elif override_agent and override_agent in agent_overrides:
            recorded = agent_overrides[override_agent]
        elif is_ms_verify and verifier_model:
            recorded = verifier_model
        else:
            recorded = default_model or str(self.oc.model or "")
        return session_model, agent_overrides, recorded

    def _effective_job_model(self, cmd: str, text: str, model: str | None) -> str:
        return self._resolve_job_models(cmd, text, model)[2]

    def _canonical_job_key(self, cmd: str, text: str, model: str | None = None) -> tuple[str, str, str]:
        norm = text.strip()
        if cmd == "read" and norm:
            parts = norm.split(None, 1)
            ref = parts[0]
            rest = parts[1] if len(parts) > 1 else ""
            row = self.ws.db.conn.execute("SELECT id FROM sources WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
            if row is not None:
                norm = f"{row['id']} {rest}".strip()
        return (cmd, norm, (model or "").strip())

    def _find_running_duplicate_job(self, cmd: str, text: str, model: str | None = None) -> dict[str, Any] | None:
        eff_model = self._effective_job_model(cmd, text, model)
        target_key = self._canonical_job_key(cmd, text, eff_model)
        rows = self.ws.db.conn.execute(
            "SELECT * FROM jobs WHERE cmd = ? AND status = 'running' ORDER BY started_at DESC",
            (cmd,),
        ).fetchall()
        for r in rows:
            row_args = str(r["args_text"] or "")
            row_model = str(r["model"] or "").strip() or self._effective_job_model(cmd, row_args, None)
            if self._canonical_job_key(cmd, row_args, row_model) == target_key:
                return self._hydrate_job_row(r)
        return None

    def _start_inbox_job(self, *, text: str = "", model: str | None = None, queue_rerun: bool = False) -> dict[str, Any]:
        clean_model = (model or "").strip()
        with self._inbox_lock:
            deadline = time.monotonic() + _INBOX_LAUNCH_WAIT_S
            while self._inbox_launching:
                if queue_rerun:
                    self._inbox_pending_rerun = True
                    if clean_model:
                        self._inbox_pending_model = clean_model
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("Timed out waiting for in-progress /inbox launch")
                self._inbox_cond.wait(timeout=remaining)
            existing = self._running_inbox_job()
            if existing is not None:
                if queue_rerun:
                    self._inbox_pending_rerun = True
                    if clean_model:
                        self._inbox_pending_model = clean_model
                    return existing
                return {**existing, "already_running": True}
            self._inbox_launching = True
            self._inbox_pending_rerun = False
            self._inbox_pending_model = None
        try:
            return self._launch_job(cmd="inbox", text=text, model=model, _inbox_chain=0)
        finally:
            with self._inbox_lock:
                if self._inbox_launching:
                    self._inbox_launching = False
                    self._inbox_cond.notify_all()

    def ensure_inbox_auto_naming(self, *, model: str | None = None) -> dict[str, Any] | None:
        """Start one /inbox job for auto-naming uploads without scheduling redundant reruns for concurrent uploads."""
        self._require_sandbox()
        return self._start_inbox_job(model=model, queue_rerun=False)

    def start_job(self, *, cmd: str, text: str = "", model: str | None = None) -> dict[str, Any]:
        if cmd not in ALLOWED_COMMANDS:
            raise ValueError(f"disallowed command: {cmd!r}")
        self._require_sandbox()
        if cmd == "inbox":
            return self._start_inbox_job(text=text, model=model, queue_rerun=True)
        eff_job_model = self._effective_job_model(cmd, text, model)
        job_key = self._canonical_job_key(cmd, text, eff_job_model)
        wait_ev: threading.Event | None = None
        with self._state_lock:
            wait_ev = self._launching_jobs.get(job_key)
            if wait_ev is None:
                existing = self._find_running_duplicate_job(cmd, text, model)
                if existing is not None:
                    return {**existing, "already_running": True, "message": "Already running"}
                launch_ev = threading.Event()
                self._launching_jobs[job_key] = launch_ev
        if wait_ev is not None:
            if not wait_ev.wait(timeout=_INBOX_LAUNCH_WAIT_S):
                raise TimeoutError(f"Timed out waiting for in-progress /{cmd} launch")
            existing = self._find_running_duplicate_job(cmd, text, model)
            if existing is not None:
                return {**existing, "already_running": True, "message": "Already running"}
            return self.start_job(cmd=cmd, text=text, model=model)
        try:
            return self._launch_job(cmd=cmd, text=text, model=model)
        finally:
            with self._state_lock:
                ev = self._launching_jobs.pop(job_key, None)
            if ev is not None:
                ev.set()

    def _launch_job(self, *, cmd: str, text: str = "", model: str | None = None, _inbox_chain: int = 0) -> dict[str, Any]:
        inbox_before_ids: set[str] = set()
        if cmd == "inbox":
            try:
                inbox_before_ids = {
                    str(it["inbox_id"])
                    for it in ingest.list_inbox(self.ws, include_manuscripts=False)
                    if it.get("inbox_id")
                }
            except Exception:  # noqa: BLE001
                inbox_before_ids = set()
        eff_model, agent_overrides, recorded_model = self._resolve_job_models(cmd, text, model)
        agent_name = CMD_AGENT.get(cmd, "build")
        perms = _chat_permissions(kind="synth", propose=False) if agent_name == "analyst" else None
        sid = self.oc.create_session(f"/{cmd} {text}".strip()[:80], permissions=perms, agent=agent_name, model=eff_model)
        if agent_overrides:
            self.hub.set_model_policy(sid, agents=agent_overrides)
        jid = short_id("job", {"cmd": cmd, "text": text, "sid": sid, "ts": now_iso()})
        ts = now_iso()
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            row = tx.insert_row(
                "jobs",
                {
                    "id": jid,
                    "cmd": cmd,
                    "args_text": text.strip(),
                    "status": "running",
                    "session_id": sid,
                    "model": recorded_model or eff_model or self.oc.model,
                    "started_at": ts,
                    "ended_at": None,
                    "output_md": "",
                    "tools_json": "[]",
                },
                {"id": jid},
            )
        if cmd == "inbox":
            with self._inbox_lock:
                self._inbox_launching = False
                self._inbox_cond.notify_all()
        self.bus.publish({"t": "job", "id": jid, "status": "running", "cmd": cmd})

        def _worker() -> None:
            q = self.hub.listen(sid)
            status = "done"
            output = ""
            tools: list[dict[str, Any]] = []
            warnings: list[str] = []  # the live line shows them only briefly
            sub_errors: list[str] = []
            try:
                with self._state_lock:
                    already_stopped = jid in self._stopped_jobs
                if already_stopped:
                    status = "stopped"
                else:
                    send_ctx = self.hub.sending(sid) if hasattr(self.hub, "sending") else contextlib.nullcontext()
                    with send_ctx:
                        self.oc.command(sid, cmd, text.strip())
                    with self._state_lock:
                        stopped_during_launch = jid in self._stopped_jobs
                    if stopped_during_launch:
                        status = "stopped"
                        with contextlib.suppress(Exception):
                            self.hub.stop(sid)
                        with contextlib.suppress(Exception):
                            self.oc.interrupt(sid)
                    else:
                        while True:
                            try:
                                ev = q.get(timeout=900)
                            except queue.Empty:
                                waiting = self.hub.waiting() if hasattr(self.hub, "waiting") else ()
                                if isinstance(waiting, (set, frozenset, list, tuple)) and sid in waiting:
                                    continue
                                with contextlib.suppress(Exception):
                                    self.hub.stop(sid)
                                raise TimeoutError(f"job /{cmd} timed out waiting for OpenCode response") from None
                            ev_t = ev.get("t")
                            if ev_t == "idle":
                                break
                            if ev_t in _LIVE_EVENTS:
                                self.bus.publish({"t": "job_event", "job_id": jid, "event": ev})
                            if ev_t == "warn":
                                warnings.append(str(ev.get("message") or ""))
                            if ev_t == "error":
                                if ev.get("sub"):
                                    sub_errors.append(str(ev.get("message") or "subagent error"))
                                else:
                                    status = "error"
                                    output = str(ev.get("message") or "agent error")
                    msgs = self.oc.messages(sid, limit=40)
                    if not output:
                        output = last_answer(msgs)
                    tools = extract_tools(messages=msgs)
            except AgentHTTPError as e:
                RUNNER_LOGGER.warning("job /%s (%s) OpenCode HTTP error: %s", cmd, jid, e)
                status = "error"
                output = format_agent_error(e)
            except Exception as e:  # noqa: BLE001
                status = "error"
                output = str(e)
            finally:
                self.hub.unlisten(sid, q)
                self.hub.forget(sid)
                with self._state_lock:
                    was_stopped = jid in self._stopped_jobs
                    self._stopped_jobs.discard(jid)
                if was_stopped:
                    status = "stopped"
                else:
                    cur_job = self.ws.db.conn.execute("SELECT status FROM jobs WHERE id = ?", (jid,)).fetchone()
                    if cur_job is not None and cur_job["status"] == "stopped":
                        status = "stopped"
                if status == "done" and not output.strip():
                    output = "The agent ended without a report."
                if cmd == "read" and status == "done":  # before the job ends, so extract on add waits for the check too
                    try:
                        self._verify_after_read(sid, model)
                    except Exception as e:  # noqa: BLE001
                        RUNNER_LOGGER.warning("verify after read: %s", e)
                        err_txt = format_agent_error(e) if isinstance(e, AgentHTTPError) else str(e)
                        output = f"{output}\n\nThe automatic /verify could not start: {err_txt}".strip()
                output = "\n\n".join(filter(None, (
                    output,
                    *(f"Problem in a subagent: {se}" for se in dict.fromkeys(sub_errors)),
                    *(f"⚠ {w}" for w in dict.fromkeys(warnings)),
                )))
                with self.ws.db.transaction(actor="human", record_revision=False) as tx:
                    tx.update_row(
                        "jobs",
                        {"id": jid},
                        {"status": status, "ended_at": now_iso(), "output_md": output, "tools_json": dump_json(tools)},
                    )
                pub_ev: dict[str, Any] = {"t": "job", "id": jid, "status": status, "cmd": cmd}
                if status == "error" and output:
                    pub_ev["error"] = output.splitlines()[0][:200]
                self.bus.publish(pub_ev)
                if cmd == "inbox":
                    self.bus.publish({"t": "inbox"})
                    should_relaunch = False
                    relaunch_model: str | None = None
                    with self._inbox_lock:
                        pending_rerun = self._inbox_pending_rerun
                        pending_model = self._inbox_pending_model
                        self._inbox_pending_rerun = False
                        self._inbox_pending_model = None
                        if status != "stopped" and not self._inbox_launching and self._running_inbox_job() is None:
                            try:
                                after_ids = {
                                    str(it["inbox_id"])
                                    for it in ingest.list_inbox(self.ws, include_manuscripts=False)
                                    if it.get("inbox_id")
                                }
                            except Exception:  # noqa: BLE001
                                after_ids = set()
                            has_new = bool(after_ids - inbox_before_ids)
                            made_progress = bool(after_ids) and len(after_ids) < len(inbox_before_ids)
                            if after_ids and (
                                (pending_rerun and _inbox_chain < 20)
                                or (status in ("done", "error") and has_new and _inbox_chain < 20)
                                or (status == "done" and made_progress and _inbox_chain < 5)
                            ):
                                should_relaunch = True
                                relaunch_model = pending_model or model
                                self._inbox_launching = True
                    if should_relaunch:
                        try:
                            self._require_sandbox()
                            self._launch_job(
                                cmd="inbox",
                                text="",
                                model=relaunch_model,
                                _inbox_chain=_inbox_chain + 1,
                            )
                        except Exception:  # noqa: BLE001
                            pass
                        finally:
                            with self._inbox_lock:
                                if self._inbox_launching:
                                    self._inbox_launching = False
                                    self._inbox_cond.notify_all()

        threading.Thread(target=_worker, name=f"litkit-job-{jid}", daemon=True).start()
        return {**row, "tools": []}

    def _verify_after_read(self, read_sid: str, model: str | None = None) -> None:
        """Start `/verify` on the unchecked claims a `/read` wrote, batched to <= 480 chars per command."""
        _ = model  # Never self-verify with a `/read` model override; use Primary LLM / verifier_model.
        if not self.get_settings()["verify_after_read"]:
            return
        items: list[dict[str, Any]] = []
        for iid in items_written(self.ws.db, read_sid):
            try:
                items.append(knowledge.get_item(self.ws, iid))
            except LookupError:
                continue
        claims = [
            i["id"]
            for i in items
            if i["kind"] != "question"
            and i["owner"] == "agent"
            and i["effective_check_state"] == "unchecked"
            and not i.get("retracted")
        ]
        if not claims:
            return
        batches: list[str] = []
        cur: list[str] = []
        cur_len = 0
        for cid in claims:
            add_len = len(cid) + (1 if cur else 0)
            if cur and cur_len + add_len > 480:
                batches.append(" ".join(cur))
                cur = [cid]
                cur_len = len(cid)
            else:
                cur.append(cid)
                cur_len += add_len
        if cur:
            batches.append(" ".join(cur))
        for idx, batch_text in enumerate(batches):
            job = self.start_job(cmd="verify", text=batch_text, model=None)
            if not job.get("already_running"):
                record_session_parent(self.ws.db, job["session_id"], read_sid)  # Undo of the read includes the warnings
            if idx + 1 < len(batches):
                while True:
                    jrow = self.ws.db.conn.execute("SELECT status FROM jobs WHERE id = ?", (job["id"],)).fetchone()
                    if jrow is None or jrow["status"] != "running":
                        if jrow is not None and jrow["status"] == "stopped":
                            return
                        break
                    time.sleep(0.05)

    def extract_on_add(self, source_id: str) -> None:
        """Queue the default extraction for a newly added source if the user turned "Extract on add" on."""
        if not self.get_settings().get("extract_on_add"):
            return
        with self._state_lock:
            if source_id not in self._extract_queue:
                self._extract_queue.append(source_id)
            if self._extracting:
                return
            self._extracting = True
        threading.Thread(target=self._drain_extract_queue, name="litkit-extract-on-add", daemon=True).start()

    def _resume_extract_queue_on_connect(self) -> None:
        if not self.get_settings().get("extract_on_add"):
            with self._state_lock:
                self._deferred_extract_queue.clear()
            return
        with self._state_lock:
            if not self._deferred_extract_queue:
                return
            while self._deferred_extract_queue:
                sid = self._deferred_extract_queue.popleft()
                if sid not in self._extract_queue:
                    self._extract_queue.append(sid)
            if self._extracting:
                return
            self._extracting = True
        threading.Thread(target=self._drain_extract_queue, name="litkit-extract-on-add", daemon=True).start()

    def _drain_extract_queue(self) -> None:
        """Run one `/read` (and its check) at a time, so adding many papers does not start many model sessions at once."""
        while True:
            with self._state_lock:
                if not self._extract_queue:
                    self._extracting = False
                    return
                source_id = self._extract_queue.popleft()
            cmd_text = source_id
            try:
                settings = self.get_settings()
                src = sources.get_source(self.ws, source_id)
                keys = [k for k in settings["extract_defaults"] if src["kind"] != "transcript" or k in _TRANSCRIPT_EXTRACT]
                if not keys or not settings["extract_on_add"]:
                    continue
                cmd_text = f"{src['id']} --only {','.join(keys)}"
                job = self.start_job(cmd="read", text=cmd_text)
                while self.ws.db.conn.execute("SELECT 1 FROM jobs WHERE status = 'running' AND (id = ? OR cmd = 'verify')", (job["id"],)).fetchone():
                    time.sleep(0.5)
            except LookupError:
                continue
            except Exception as e:  # noqa: BLE001
                RUNNER_LOGGER.warning("extract on add: could not read %s: %s", source_id, e)
                err_msg = format_agent_error(e) if isinstance(e, AgentHTTPError) else str(e)
                ts = now_iso()
                jid = short_id("job", {"cmd": "read", "source_id": source_id, "err": err_msg, "ts": ts})
                with contextlib.suppress(Exception):
                    with self.ws.db.transaction(actor="human", record_revision=False) as tx:
                        tx.insert_row(
                            "jobs",
                            {
                                "id": jid,
                                "cmd": "read",
                                "args_text": cmd_text,
                                "status": "error",
                                "session_id": None,
                                "model": None,
                                "started_at": ts,
                                "ended_at": ts,
                                "output_md": f"Extract on add failed: {err_msg}",
                                "tools_json": "[]",
                            },
                            {"id": jid},
                        )
                    self.bus.publish({"t": "job", "id": jid, "status": "error", "cmd": "read", "error": err_msg})
                if isinstance(e, AgentDown):
                    with self._state_lock:
                        if source_id not in self._deferred_extract_queue:
                            self._deferred_extract_queue.append(source_id)

    def stop_job(self, job_id: str) -> dict[str, Any]:
        row = self.ws.db.conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
        if row is None:
            raise LookupError(f"job not found: {job_id}")
        if row["status"] != "running":
            return self._hydrate_job_row(row)
        with self._state_lock:
            self._stopped_jobs.add(job_id)
        if row["cmd"] == "inbox":
            with self._inbox_lock:
                self._inbox_pending_rerun = False
                self._inbox_pending_model = None
        if row["session_id"]:
            try:
                self.hub.stop(row["session_id"])
            except (AgentDown, AgentHTTPError):
                pass
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            cur = tx.fetch_one("jobs", {"id": job_id})
            if cur is None:
                raise LookupError(f"job not found: {job_id}")
            if cur["status"] != "running":
                return self._hydrate_job_row(cur)
            updated = tx.update_row("jobs", {"id": job_id}, {"status": "stopped", "ended_at": now_iso()})
        self.bus.publish({"t": "job", "id": job_id, "status": "stopped"})
        return self._hydrate_job_row(updated, keep_tools_json=True)

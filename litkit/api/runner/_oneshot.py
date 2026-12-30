"""Shared one-shot OpenCode session execution helper for runner briefs and helper tasks."""
from __future__ import annotations

import contextlib
import queue
from collections.abc import Callable
from typing import Any

from ...agent import last_answer


def _run_oneshot_session(
    runner: Any,
    title: str,
    prompt: str,
    *,
    model: str | None,
    agent: str = "helper",
    permissions: list[dict[str, str]] | None = None,
    timeout: float = 120,
    require_sandbox: bool = True,
    on_session_created: Callable[[str], None] | None = None,
    on_session_finished: Callable[[str], None] | None = None,
    is_cancelled: Callable[[], bool] | None = None,
    capture_error: bool = False,
) -> tuple[str, str]:
    """Run an isolated one-shot OpenCode prompt session and return `(reply_text, error_msg)`."""
    if require_sandbox:
        runner._require_sandbox()
    if is_cancelled is not None and is_cancelled():
        return "", ""
    perms = permissions if permissions is not None else [{"action": "*", "resource": "*", "effect": "deny"}]
    sid = runner.oc.create_session(title[:80], permissions=perms, agent=agent, model=model)
    if on_session_created is not None:
        on_session_created(sid)
    q: queue.Queue[dict[str, Any]] | None = None
    error_msg = ""
    reply = ""
    try:
        if is_cancelled is not None and is_cancelled():
            return "", ""
        send_ctx = runner.hub.sending(sid) if hasattr(runner.hub, "sending") else contextlib.nullcontext()
        with send_ctx:
            q = runner.hub.listen(sid)
            if is_cancelled is not None and is_cancelled():
                return "", ""
            runner.oc.prompt(sid, prompt)
        if is_cancelled is not None and is_cancelled():
            with contextlib.suppress(Exception):
                runner.hub.stop(sid)
            return "", ""
        while True:
            try:
                ev = q.get(timeout=timeout)
            except queue.Empty:
                with contextlib.suppress(Exception):
                    runner.hub.stop(sid)
                raise
            if ev.get("t") == "idle":
                break
            if capture_error and ev.get("t") == "error":
                error_msg = str(ev.get("message") or "agent error")
        if not error_msg:
            reply = last_answer(runner.oc.messages(sid, limit=10)) or ""
    finally:
        if on_session_finished is not None:
            on_session_finished(sid)
        if q is not None:
            runner.hub.unlisten(sid, q)
        runner.hub.forget(sid)
    return reply, error_msg

"""Bounded async SSE EventBus pushing SQLite commit invalidations and agent updates."""
from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncIterator
from typing import Any

MAX_SSE_SUBSCRIBERS = 32
MAX_QUEUE_SIZE = 256
MAX_STREAM_SECONDS = 6 * 3600
COALESCE_SECONDS = 0.05


class EventBus:
    """Bounded fan-out SSE event bus with trailing-flush change coalescing and overflow resync fallback."""

    def __init__(self, *, coalesce_seconds: float = COALESCE_SECONDS) -> None:
        self._subs: set[asyncio.Queue[dict[str, Any]]] = set()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._coalesce_seconds = max(0.0, float(coalesce_seconds))
        self._pending_change: dict[str, Any] | None = None
        self._flush_handle: asyncio.TimerHandle | None = None

    def publish(self, event: dict[str, Any]) -> None:
        """Thread-safe publish (callable from SQLite commit listeners on worker threads)."""
        loop = self._loop
        if loop is None or loop.is_closed() or not loop.is_running():
            return
        try:
            loop.call_soon_threadsafe(self._enqueue_on_loop, event)
        except RuntimeError:
            return

    def _enqueue_on_loop(self, event: dict[str, Any]) -> None:
        if self._coalesce_seconds > 0 and event.get("t") == "change":
            tables = list(event.get("tables") or [])
            rev_id = event.get("rev_id")
            if self._pending_change is None:
                self._pending_change = {"t": "change", "rev_id": rev_id, "tables": sorted(set(tables)) if tables else []}
            else:
                prev_tables = self._pending_change.get("tables") or []
                if not prev_tables or not tables:
                    merged_tables: list[str] = []
                else:
                    merged_tables = sorted(set(prev_tables) | set(tables))
                prev_rev = self._pending_change.get("rev_id")
                if prev_rev and rev_id:
                    merged_rev = max(prev_rev, rev_id) if isinstance(prev_rev, int) and isinstance(rev_id, int) else rev_id
                elif rev_id:
                    merged_rev = rev_id
                elif prev_rev:
                    merged_rev = prev_rev
                else:
                    merged_rev = rev_id if rev_id is not None else prev_rev
                self._pending_change = {"t": "change", "rev_id": merged_rev, "tables": merged_tables}
            if self._flush_handle is None and self._loop is not None:
                self._flush_handle = self._loop.call_later(self._coalesce_seconds, self._flush_pending_change)
            return
        self._flush_pending_change()
        self._fan_out(event)

    def _flush_pending_change(self) -> None:
        handle = self._flush_handle
        self._flush_handle = None
        if handle is not None:
            handle.cancel()
        pending = self._pending_change
        self._pending_change = None
        if pending is not None:
            self._fan_out(pending)

    def _fan_out(self, event: dict[str, Any]) -> None:
        for q in list(self._subs):
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                while not q.empty():
                    try:
                        q.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                try:
                    q.put_nowait({"t": "resync"})
                except asyncio.QueueFull:
                    pass

    async def subscribe(self) -> AsyncIterator[str]:
        if len(self._subs) >= MAX_SSE_SUBSCRIBERS:
            raise RuntimeError("too many SSE subscribers")
        self._loop = asyncio.get_running_loop()
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=MAX_QUEUE_SIZE)
        self._subs.add(q)
        started = time.monotonic()
        try:
            yield f"data: {json.dumps({'t': 'connected'})}\n\n"
            while time.monotonic() - started < MAX_STREAM_SECONDS:
                try:
                    ev = await asyncio.wait_for(q.get(), timeout=25.0)
                    yield f"data: {json.dumps(ev, ensure_ascii=False)}\n\n"
                except TimeoutError:
                    yield ": ping\n\n"
        finally:
            self._subs.discard(q)

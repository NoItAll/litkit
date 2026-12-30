"""Shared request schemas, context, and HTTP response helpers for human API routers."""
from __future__ import annotations

import asyncio
import hashlib
import json
import threading
from dataclasses import dataclass
from typing import Any, Literal

from fastapi import Request
from fastapi.responses import Response

from ...db import UndoConflictError
from ...db.revisions import session_tree
from ...export import safe_download_filename
from ...models import StrictModel
from ...services import Workspace, safe_child, sources
from ..agent_runner import AgentRunner
from ..events import EventBus
from ..middleware import FILE_CSP, PDF_CSP


@dataclass
class HumanAppContext:
    """Shared dependencies passed into every human API router builder."""

    ws: Workspace
    bus: EventBus
    runner: AgentRunner
    upload_sem: asyncio.Semaphore


class CheckVerdictBody(StrictModel):
    verdict: Literal["accept", "reject"]
    note: str = ""
    expected_sig: str | None = None


# Keep class name `ScopeSpec` (all-optional `| None = None` HTTP body semantics vs models.common.ScopeSpec) for exact OpenAPI parity.
class ScopeSpec(StrictModel):
    collections: list[str] | None = None
    sources: list[str] | None = None
    clusters: list[str] | None = None
    codebooks: list[str] | None = None
    studies: list[str] | None = None
    review: str | None = None
    reviews: list[str] | None = None


def dump_scope(scope: ScopeSpec | None) -> dict[str, Any] | None:
    return scope.model_dump(exclude_none=True) if scope is not None else None


def pdf_cache_etag(
    src: dict[str, Any],
    *,
    kind: str,
    page: int,
    dpi: int | None = None,
    quote: str | None = None,
) -> str:
    hashes = src.get("media_hashes") or {}
    ver = str(hashes.get("source.pdf") or src.get("updated_at") or "")
    raw = f"{kind}:{src['id']}:{ver}:{page}:{dpi if dpi is not None else ''}:{(quote or '').strip()}"
    return f'"{hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]}"'


def etag_matches(request: Request, etag: str) -> bool:
    inm = (request.headers.get("if-none-match") or "").strip()
    if not inm:
        return False
    if inm == "*":
        return True
    for part in inm.split(","):
        tok = part.strip()
        if tok.startswith("W/"):
            tok = tok[2:].strip()
        if tok == etag:
            return True
    return False


def pdf_not_modified(
    ws: Workspace,
    src: dict[str, Any],
    page: int,
    request: Request,
    etag: str,
    *,
    include_csp: bool = False,
) -> Response | None:
    total_pages = int(src.get("pages") or 0)
    if (
        etag_matches(request, etag)
        and total_pages > 0
        and 1 <= page <= total_pages
        and safe_child(ws.source_dir(src["id"], src["kind"]), "source.pdf").is_file()
    ):
        headers = {"ETag": etag, "Cache-Control": "private, no-cache"}
        if include_csp:
            headers["Content-Security-Policy"] = PDF_CSP
        return Response(status_code=304, headers=headers)
    return None


def export_response(filename: str, data: bytes, media_type: str) -> Response:
    safe_name = safe_download_filename(filename)
    return Response(
        content=data,
        media_type=media_type,
        headers={
            "Content-Disposition": f'attachment; filename="{safe_name}"',
            "Content-Security-Policy": FILE_CSP,
            "X-Content-Type-Options": "nosniff",
        },
    )


def guard_undo_active_sessions(ws: Workspace, session_ids: list[str], runner: Any = None) -> None:
    if not session_ids:
        return
    expanded = set(session_tree(ws.db.conn, session_ids, include_ancestors=True))
    if not expanded:
        return
    ph = ", ".join("?" for _ in expanded)
    running_job = ws.db.conn.execute(
        f"SELECT id, cmd FROM jobs WHERE status = 'running' AND session_id IN ({ph}) LIMIT 1",
        sorted(expanded),
    ).fetchone()
    if running_job is not None:
        raise UndoConflictError(f"Stop the running /{running_job['cmd']} job first before undoing this session.")
    if runner is not None and runner.has_active_chat_session(expanded):
        raise UndoConflictError("Stop the running chat turn first before undoing this session.")


def chats_for_source_tree(ws: Workspace, source_id: str) -> list[tuple[str, str | None]]:
    owned_ids = [source_id]
    frontier = [source_id]
    seen = {source_id}
    while frontier:
        cur = frontier.pop()
        for r in ws.db.conn.execute("SELECT id FROM sources WHERE parent_source_id = ?", (cur,)).fetchall():
            cid = str(r["id"])
            if cid not in seen:
                seen.add(cid)
                owned_ids.append(cid)
                frontier.append(cid)
    ph = ", ".join("?" for _ in owned_ids)
    rows = ws.db.conn.execute(
        f"SELECT id, session_id FROM chats WHERE source_id IN ({ph})",
        owned_ids,
    ).fetchall()
    return [(str(r["id"]), r["session_id"]) for r in rows]


def delete_source_and_forget_chats(
    ws: Workspace,
    source_id: str,
    *,
    runner: Any = None,
    delete_item_ids: list[str] | None = None,
) -> dict[str, Any]:
    tied_chats = chats_for_source_tree(ws, source_id) if runner is not None else []
    res = sources.delete_source(ws, source_id, delete_item_ids=delete_item_ids, actor="human")
    if runner is not None:
        for cid, sid in tied_chats:
            runner.forget_chat(cid, session_id=sid, stop_session=True)
    return res


async def maybe_auto_name_source(
    runner: AgentRunner,
    src: dict[str, Any],
    *,
    keep_title: bool = False,
    force: bool = False,
) -> dict[str, Any]:
    """Enrich missing bibliographic fields via OpenCode after upload (best-effort, strictly page-1 verified)."""
    if not runner.get_settings().get("auto_name_on_upload"):
        return src
    if not force and src.get("authors") and src.get("venue") and src.get("year"):
        return src

    def _auto_name() -> dict[str, Any]:
        try:
            if (runner.oc.check() or {}).get("ok"):
                res = runner.auto_name_source(src["id"], apply=True, keep_title=keep_title)
                if res.get("applied") and isinstance(res.get("source"), dict):
                    return res["source"]
        except Exception:  # noqa: BLE001
            pass
        return src

    return await asyncio.to_thread(_auto_name)


def schedule_describe_source_figures(
    runner: AgentRunner,
    src: dict[str, Any],
    *,
    bus: EventBus | None = None,
) -> threading.Thread | None:
    """Kick off best-effort background figure descriptions after upload without blocking the HTTP response."""
    if not runner.get_settings().get("describe_figures_on_upload"):
        return None
    if src.get("kind") != "paper":
        return None
    pending = [
        f
        for f in (src.get("figures") or [])
        if f.get("kind") == "figure" and f.get("image_path") and not str(f.get("ai_description") or "").strip()
    ]
    if not pending:
        return None
    source_id = str(src["id"])

    def _describe() -> None:
        try:
            ws = getattr(runner, "ws", None)
            if ws is None or getattr(getattr(ws, "db", None), "conn", None) is None or not ws.root.exists():
                return
            if not (runner.oc.check() or {}).get("ok"):
                return
            res = runner.describe_source_figures(source_id)
            if res.get("described") and bus is not None:
                bus.publish({"t": "change", "tables": ["source_figures"]})
        except Exception:  # noqa: BLE001
            pass

    t = threading.Thread(target=_describe, name=f"litkit-describe-figs-{source_id}", daemon=True)
    t.start()
    return t


QUOTE_SELECT_SQL = (
    "SELECT q.*, s.slug AS source_slug, s.title AS source_title, "
    "s.pages AS source_pages, s.page_labels_json AS source_page_labels_json, s.page_offset AS source_page_offset "
    "FROM quotes q JOIN sources s ON s.id = q.source_id"
)


def hydrate_quote(r: Any) -> dict[str, Any]:
    d = dict(r)
    d["rects"] = json.loads(d.get("rects_json") or "[]")
    d["lines"] = json.loads(d["lines_json"]) if d.get("lines_json") else None
    raw_lbls = json.loads(d.pop("source_page_labels_json", None) or "[]")
    src_pages = int(d.pop("source_pages", 0) or 0)
    src_offset = d.pop("source_page_offset", None)
    eff_labels = sources.resolve_page_labels(src_pages, raw_lbls, src_offset)
    d["page_ref"] = sources.format_page_ref(d.get("page"), eff_labels) if d.get("page") else ""
    return d

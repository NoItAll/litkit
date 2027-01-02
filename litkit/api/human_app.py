"""Human-facing FastAPI application (:8765): Angular SPA, typed REST routers, exports, and SSE.

Runtime instantiates FastAPI(docs_url=None, redoc_url=None, openapi_url=None) so no Swagger CDN
requests or schema endpoints are exposed over HTTP. OpenAPI 3.1 is exported offline via `litkit openapi`.
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import secrets
import sqlite3
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response

from ..agent import AgentDown, AgentHTTPError, NotSandboxed, format_agent_error, sandbox
from ..db import AuthorityError, ManuscriptError, UndoConflictError
from ..services import Workspace, ingest, knowledge, notes_chats
from .agent_runner import AgentRunner
from .events import EventBus
from .middleware import HumanSecurityMiddleware, PayloadTooLargeError
from .routes import register_routes
from .routes._shared import HumanAppContext
from .routes.agent import ChatTurnBody  # re-exported for direct callers/tests

logger = logging.getLogger(__name__)

__all__ = ["ChatTurnBody", "create_human_app"]


def _humanize_undo_error(ws: Workspace, raw: str) -> str:
    m = re.match(r"^Cannot undo:\s*human revision #\d+ modified ([a-z_]+)\s+(\{.*\})$", raw.strip())
    if not m:
        return raw
    table, pk_text = m.group(1), m.group(2)
    id_match = re.search(r"'id':\s*'([^']+)'", pk_text)
    ent_id = id_match.group(1) if id_match else ""
    label = ""
    if table == "items" and ent_id:
        row = ws.db.conn.execute("SELECT statement FROM items WHERE id = ?", (ent_id,)).fetchone()
        if row and row["statement"]:
            stmt = " ".join(str(row["statement"]).split())
            label = f'claim “{stmt[:72]}{"…" if len(stmt) > 72 else ""}”'
    elif table == "quotes" and ent_id:
        row = ws.db.conn.execute("SELECT text FROM quotes WHERE id = ?", (ent_id,)).fetchone()
        if row and row["text"]:
            qtxt = " ".join(str(row["text"]).split())
            label = f'passage “{qtxt[:72]}{"…" if len(qtxt) > 72 else ""}”'
    elif table == "sources" and ent_id:
        row = ws.db.conn.execute("SELECT title, slug FROM sources WHERE id = ?", (ent_id,)).fetchone()
        if row:
            label = f'source “{row["title"] or row["slug"]}”'
    elif table == "notes" and ent_id:
        row = ws.db.conn.execute("SELECT title, slug FROM notes WHERE id = ?", (ent_id,)).fetchone()
        if row:
            label = f'note “{row["title"] or row["slug"]}”'
    if not label:
        nice_table = table.replace("_", " ").rstrip("s") or "record"
        label = f"a {nice_table}"
    return f"You changed {label} after this job, so the job can no longer be undone as a whole."


def _register_exception_handlers(app: FastAPI, ws: Workspace) -> None:
    def _register_simple_error_handler(exc_type: type[Exception], status_code: int) -> None:
        @app.exception_handler(exc_type)
        async def _handler(_: Request, exc: Exception) -> JSONResponse:
            return JSONResponse({"error": str(exc)}, status_code=status_code)

    for exc_type, status in (
        (NotSandboxed, 403),
        (AgentDown, 503),
        (LookupError, 404),
        (FileNotFoundError, 404),
        (PayloadTooLargeError, 413),
        (ValueError, 400),
        (OverflowError, 400),
        (sqlite3.IntegrityError, 400),
        (AuthorityError, 403),
        (PermissionError, 403),
        (ManuscriptError, 400),
        (knowledge.OpenObjectionError, 409),
        (TimeoutError, 504),
    ):
        _register_simple_error_handler(exc_type, status)

    @app.exception_handler(AgentHTTPError)
    async def _agent_http(_: Request, exc: AgentHTTPError) -> JSONResponse:
        logger.warning("OpenCode HTTP error: %s", exc)
        status = 409 if exc.code in (404, 409) and ("/form/" in str(exc.path) or "/permission/" in str(exc.path)) else 502
        return JSONResponse({"error": format_agent_error(exc)}, status_code=status)

    @app.exception_handler(KeyError)
    async def _bad_key(_: Request, exc: KeyError) -> JSONResponse:
        return JSONResponse({"error": f"missing key: {exc}"}, status_code=400)

    @app.exception_handler(ingest.DuplicateSourceError)
    async def _duplicate_source(_: Request, exc: ingest.DuplicateSourceError) -> JSONResponse:
        return JSONResponse({"error": str(exc), "duplicate": True, "existing": exc.existing}, status_code=409)

    @app.exception_handler(UndoConflictError)
    async def _undo_conflict(_: Request, exc: UndoConflictError) -> JSONResponse:
        return JSONResponse({"error": _humanize_undo_error(ws, str(exc))}, status_code=409)

    @app.exception_handler(knowledge.StaleCheckError)
    async def _stale_check(_: Request, exc: knowledge.StaleCheckError) -> JSONResponse:
        return JSONResponse({"error": str(exc), "stale": True}, status_code=409)

    @app.exception_handler(notes_chats.NoteConflictError)
    async def _note_conflict(_: Request, exc: notes_chats.NoteConflictError) -> JSONResponse:
        return JSONResponse({"error": str(exc), "conflict": True}, status_code=409)


def _register_spa_routes(app: FastAPI, dist_dir: Path) -> None:
    @app.get("/", include_in_schema=False)
    def serve_index(request: Request) -> HTMLResponse:
        nonce = getattr(request.state, "csp_nonce", "")
        idx = dist_dir / "index.html"
        if idx.is_file():
            html = idx.read_text(encoding="utf-8").replace("<app-root", f'<app-root ngCspNonce="{nonce}"', 1)
        else:
            html = f'<!doctype html><html><head><title>litkit</title></head><body><app-root ngCspNonce="{nonce}">litkit UI not built yet</app-root></body></html>'
        return HTMLResponse(html, headers={"Cache-Control": "no-store"})

    @app.get("/{file_path:path}", include_in_schema=False)
    def serve_static(file_path: str, request: Request) -> Response:
        if file_path.startswith(("api/", "files/", "agent-mcp/")):
            raise HTTPException(status_code=404, detail="not found")
        if file_path.strip("/") == "index.html":
            return serve_index(request)
        if dist_dir.is_dir():
            try:
                cand = (dist_dir / file_path).resolve()
                cand.relative_to(dist_dir.resolve())
                if cand.is_file():
                    if cand == (dist_dir / "index.html").resolve():
                        return serve_index(request)
                    ext = cand.suffix.lower()
                    mt = {
                        ".js": "application/javascript",
                        ".css": "text/css",
                        ".svg": "image/svg+xml",
                        ".ico": "image/x-icon",
                        ".json": "application/json",
                        ".woff2": "font/woff2",
                    }.get(ext, "application/octet-stream")
                    return Response(content=cand.read_bytes(), media_type=mt)
            except (ValueError, OSError):
                pass
        return serve_index(request)


def create_human_app(
    ws: Workspace,
    *,
    token: str | None = None,
    public_port: int = 8765,
    ui_dist: Path | None = None,
    event_bus: EventBus | None = None,
) -> FastAPI:
    """Create the human-facing FastAPI app (:8765) with zero /agent-mcp/* routes."""
    app = FastAPI(title="litkit", version="1.0.0", docs_url=None, redoc_url=None, openapi_url=None)
    tok = token or secrets.token_urlsafe(32)
    bus = event_bus or EventBus()
    dist_dir = ui_dist or (Path(__file__).resolve().parent.parent / "ui" / "dist" / "browser")

    ws.db.add_commit_listener(lambda rev_id, tables: bus.publish({"t": "change", "rev_id": rev_id, "tables": sorted(tables)}))
    runner = AgentRunner(ws, bus)
    ws.on_source_added = runner.extract_on_add
    if os.environ.get("LITDESK_AGENT_URL") and sandbox(runner.oc.url)["ok"]:
        runner.hub.start()
    upload_sem = asyncio.Semaphore(2)
    app.add_middleware(HumanSecurityMiddleware, token=tok, public_port=public_port)
    app.state.token = tok
    app.state.ws = ws
    app.state.bus = bus
    app.state.runner = runner

    _register_exception_handlers(app, ws)
    register_routes(app, HumanAppContext(ws=ws, bus=bus, runner=runner, upload_sem=upload_sem))
    _register_spa_routes(app, dist_dir)
    return app

"""litkit CLI: serve (dual-port FastAPI + UDS bridge), mcp proxy, openapi dump, ingest, k, search, export, undo."""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import fnmatch
import io
import json
import os
import re
import secrets
import signal
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from .api import CLISocketServer, SessionInfo, call_cli_socket, create_agent_app, create_human_app
from .api.agent_app import AGENT_TOOL_ALLOWLIST
from .api.routes._shared import delete_source_and_forget_chats, guard_undo_active_sessions
from .export import export_artifact, export_scoped_bundle, export_workspace_bundle, supported_kinds
from .services import Workspace, coding, ingest, knowledge, notes_chats, search, sources

SID_RE = re.compile(r"\A(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}\Z")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        raise urllib.error.HTTPError(req.full_url, code, "redirects disabled", headers, fp)


class _StreamArgumentParser(argparse.ArgumentParser):
    """ArgumentParser variant routing messages to explicit streams without mutating process-global stdio."""

    def __init__(self, *args: Any, out: Any = None, err: Any = None, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._out = out
        self._err = err

    def _print_message(self, message: str, file: Any = None) -> None:
        if not message:
            return
        if file is sys.stdout and self._out is not None:
            file = self._out
        elif (file is None or file is sys.stderr) and self._err is not None:
            file = self._err
        super()._print_message(message, file)


def _configured_ws_dir(ws_root: Path | None = None) -> Path | None:
    if ws_root is not None:
        return ws_root.resolve()
    raw = os.environ.get("LITKIT_WORKSPACE") or os.environ.get("LITKIT_VAULT")
    return Path(raw).resolve() if raw else None


def _resolve_cli_ingest_path(raw: str, ws_root: Path | None = None) -> Path:
    """Resolve an ingest path relative to cwd first, then falling back to the workspace root."""
    p = Path(raw)
    if p.is_absolute() or p.exists():
        return p.resolve()
    ws_dir = _configured_ws_dir(ws_root)
    if ws_dir is not None:
        cand = ws_dir / p
        if cand.exists():
            return cand.resolve()
    return p.resolve()


def _resolve_cli_output_path(raw: str, ws_root: Path | None = None) -> Path:
    """Resolve a CLI output path cleanly inside writable workspace exports when cwd is exports/ or read-only."""
    p = Path(raw)
    if p.is_absolute():
        return p.resolve()
    ws_dir = _configured_ws_dir(ws_root)
    if ws_dir is not None:
        cwd = Path.cwd().resolve()
        exports_dir = (ws_dir / "exports").resolve()
        if cwd == exports_dir and p.parts and p.parts[0] == "exports":
            return (ws_dir / p).resolve()
        if not os.access(cwd, os.W_OK):
            return (ws_dir / p).resolve() if (p.parts and p.parts[0] == "exports") else (exports_dir / p).resolve()
    return p.resolve()


def _proxy_argv_for_socket(raw_argv: list[str], args: argparse.Namespace) -> list[str]:
    """Resolve relative file paths in CLI argv to absolute paths before proxying to the UDS daemon."""
    out = list(raw_argv)
    cmd_idx = -1
    i = 0
    while i < len(out):
        tok = out[i]
        if tok in ("--workspace", "--vault"):
            i += 2
            continue
        if tok.startswith(("--workspace=", "--vault=")) or tok.startswith("-"):
            i += 1
            continue
        if tok == args.cmd:
            cmd_idx = i
        break
    if cmd_idx < 0:
        return out
    if args.cmd == "ingest" and getattr(args, "path", None):
        abs_path = str(_resolve_cli_ingest_path(args.path))
        after_dd = False
        j = cmd_idx + 1
        while j < len(out):
            tok = out[j]
            if not after_dd:
                if tok == "--":
                    after_dd = True
                    j += 1
                    continue
                if tok in ("--kind", "--title", "--study"):
                    j += 2
                    continue
                if tok.startswith(("--kind=", "--title=", "--study=")) or tok.startswith("-"):
                    j += 1
                    continue
            if tok == args.path:
                out[j] = abs_path
                break
            j += 1
    elif args.cmd == "export" and getattr(args, "output", None):
        abs_out = str(_resolve_cli_output_path(args.output))
        j = cmd_idx + 1
        while j < len(out):
            tok = out[j]
            if tok == "--":
                break
            if tok in ("--collection", "--review"):
                j += 2
                continue
            if tok in ("-o", "--output") and j + 1 < len(out) and out[j + 1] == args.output:
                out[j + 1] = abs_out
                break
            if tok == f"--output={args.output}":
                out[j] = f"--output={abs_out}"
                break
            if tok == f"-o{args.output}":
                out[j] = f"-o{abs_out}"
                break
            j += 1
    return out


def _should_proxy_socket(args: argparse.Namespace) -> bool:
    """Return True only when --workspace is unset or resolves to the live daemon's configured workspace."""
    if not getattr(args, "workspace", None):
        return True
    daemon_ws = os.environ.get("LITKIT_WORKSPACE") or os.environ.get("LITKIT_VAULT")
    if not daemon_ws:
        return False
    return Path(args.workspace).resolve() == Path(daemon_ws).resolve()


def _workspace_dir(args: argparse.Namespace) -> Path:
    raw = getattr(args, "workspace", None) or os.environ.get("LITKIT_WORKSPACE") or os.environ.get("LITKIT_VAULT")
    if not raw:
        raise ValueError("no workspace set: pass --workspace <dir> or set LITKIT_WORKSPACE")
    return Path(raw).resolve()


def _opencode_session_lookup(opencode_url: str) -> Any:
    base = opencode_url.rstrip("/")

    def lookup(sid: str) -> SessionInfo | None:
        if not isinstance(sid, str) or not SID_RE.match(sid):
            return None
        try:
            req = urllib.request.Request(f"{base}/api/session/{sid}", method="GET")
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
            with opener.open(req, timeout=5) as r:
                raw = json.loads(r.read(1024 * 1024).decode("utf-8"))
            if not isinstance(raw, dict):
                return None
            # OpenCode v2 wraps session objects in {"data": {...}}; fail closed if envelope is malformed.
            if "data" in raw:
                data = raw["data"]
                if not isinstance(data, dict):
                    return None
            else:
                data = raw
            agent = data.get("agent")
            if not isinstance(agent, str) or agent not in AGENT_TOOL_ALLOWLIST:
                return None
            model_raw = data.get("model")
            model_str: str | None = None
            if isinstance(model_raw, dict):
                pid = str(model_raw.get("providerID") or "").strip()
                mid = str(model_raw.get("id") or "").strip()
                model_str = f"{pid}/{mid}" if pid and mid else (mid or None)
            elif isinstance(model_raw, str) and model_raw.strip():
                model_str = model_raw.strip()
            perms = data.get("permissions")
            allowed: list[str] | None = None
            if isinstance(perms, list):
                # Evaluate last-match-wins over the agent's server-side tool allowlist (fail-closed: [] != None).
                allowed = []
                for tool in sorted(AGENT_TOOL_ALLOWLIST[agent]):
                    action_name = f"litkit_{tool}"
                    effect: str | None = None
                    for rule in perms:
                        if not isinstance(rule, dict):
                            continue
                        act = str(rule.get("action") or "")
                        res = str(rule.get("resource") or "")
                        eff = str(rule.get("effect") or "")
                        if eff in ("allow", "deny") and fnmatch.fnmatchcase(action_name, act) and fnmatch.fnmatchcase("*", res):
                            effect = eff
                    if effect == "allow":
                        allowed.append(tool)
            parent = data.get("parentID")
            parent_id = parent if isinstance(parent, str) and SID_RE.match(parent) and parent != sid else None
            return SessionInfo(session_id=sid, agent=agent, model=model_str, allowed_tools=allowed, parent_id=parent_id)
        except Exception:
            return None

    return lookup


async def _serve_dual(ws: Workspace, *, host: str, human_port: int, agent_port: int, public_port: int, opencode_url: str) -> None:
    import uvicorn

    token = secrets.token_urlsafe(32)
    human_app = create_human_app(ws, token=token, public_port=public_port)
    agent_app = create_agent_app(
        ws,
        session_lookup=_opencode_session_lookup(opencode_url),
        on_inbox_change=lambda: human_app.state.bus.publish({"t": "inbox"}),
    )

    def _cli_dispatch(argv: list[str], stdin_txt: str) -> dict[str, Any]:
        out_buf, err_buf = io.StringIO(), io.StringIO()
        code = 0
        try:
            _run_against_ws(ws, argv, out=out_buf, err=err_buf, runner=human_app.state.runner)
        except SystemExit as e:
            code = int(e.code) if isinstance(e.code, int) else 1
        except Exception as e:  # noqa: BLE001
            err_buf.write(f"{e}\n")
            code = 1
        return {"exit": code, "stdout": out_buf.getvalue(), "stderr": err_buf.getvalue()}

    sock = CLISocketServer(_cli_dispatch)
    sock.start()
    loop: asyncio.AbstractEventLoop | None = None
    installed_sigs: list[signal.Signals] = []
    try:
        # Print startup token URL once to stdout so bin/litkit-docker up detects readiness cleanly
        print(f"http://127.0.0.1:{public_port}/?token={token}", flush=True)

        class _DualServer(uvicorn.Server):
            @contextlib.contextmanager
            def capture_signals(self):
                yield

        cfg_common = dict(
            access_log=False,
            server_header=False,
            date_header=False,
            limit_concurrency=64,
            timeout_keep_alive=15,
            h11_max_incomplete_event_size=16384,
        )
        h_srv = _DualServer(uvicorn.Config(human_app, host=host, port=human_port, **cfg_common))
        a_srv = _DualServer(uvicorn.Config(agent_app, host=host, port=agent_port, **cfg_common))
        loop = asyncio.get_running_loop()
        signalled = False

        def _on_signal() -> None:
            nonlocal signalled
            if not signalled:
                signalled = True
                h_srv.should_exit = True
                a_srv.should_exit = True
            else:
                h_srv.force_exit = True
                a_srv.force_exit = True

        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, _on_signal)
                installed_sigs.append(sig)
            except (NotImplementedError, RuntimeError):
                pass

        async def _run_srv(srv: uvicorn.Server, other: uvicorn.Server) -> None:
            try:
                await srv.serve()
            finally:
                other.should_exit = True

        await asyncio.gather(_run_srv(h_srv, a_srv), _run_srv(a_srv, h_srv))
    finally:
        if loop is not None:
            for sig in installed_sigs:
                loop.remove_signal_handler(sig)
        with contextlib.suppress(Exception):
            human_app.state.runner.hub.close()
        sock.stop()
        ws.close()


def build_parser(*, out: Any = None, err: Any = None) -> argparse.ArgumentParser:
    def _mk_parser(*a: Any, **kw: Any) -> _StreamArgumentParser:
        return _StreamArgumentParser(*a, out=out, err=err, **kw)

    p = _mk_parser(prog="litkit", description="Grounded literature analysis CLI & server")
    p.add_argument("--workspace", "--vault", dest="workspace", help="Workspace directory ($LITKIT_WORKSPACE)")
    sp = p.add_subparsers(dest="cmd", required=True, parser_class=_mk_parser)

    sv = sp.add_parser("serve", help="Run dual-port litdesk FastAPI server (:8765 human, :8766 agent-mcp)")
    sv.add_argument("--host", default="0.0.0.0")
    sv.add_argument("--port", type=int, default=8765)
    sv.add_argument("--agent-port", type=int, default=8766)
    sv.add_argument("--public-port", type=int, default=int(os.environ.get("LITKIT_PUBLIC_PORT") or 8765))
    sv.add_argument("--opencode-url", default=os.environ.get("LITKIT_OPENCODE_URL") or "http://host.docker.internal:4096")

    sp.add_parser("mcp", help="Run stdlib stdio MCP proxy inside sbx")

    oa = sp.add_parser("openapi", help="Export human_app OpenAPI 3.1 schema JSON offline for Angular codegen")
    oa.add_argument("-o", "--output", help="Output path (default stdout)")

    ig = sp.add_parser("ingest", help="Ingest a PDF paper, transcript, or manuscript")
    ig.add_argument("path")
    ig.add_argument("--kind", choices=("paper", "transcript", "manuscript"), default="paper")
    ig.add_argument("--title", default="")
    ig.add_argument("--study", default="")

    dl = sp.add_parser("delete", help="Delete one or more sources (human-owned items preserved by default)")
    dl.add_argument("refs", nargs="+", help="Source ID(s) or slug(s)")
    dl.add_argument("--dry-run", action="store_true", help="Preview delete impact without modifying the workspace")
    dl_grp = dl.add_mutually_exclusive_group()
    dl_grp.add_argument("--delete-ai-items", action="store_true", help="Also delete agent-owned direct items (preserve human-owned)")
    dl_grp.add_argument("--delete-all-items", action="store_true", help="Also delete all direct items including human-owned")

    ex = sp.add_parser("export", help="Export any artifact, scoped bundle, or full workspace to portable GFM Markdown")
    ex.add_argument("kind", choices=[*supported_kinds(), "bundle", "workspace"])
    ex.add_argument("entity_id", nargs="?")
    ex.add_argument("-o", "--output", help="Output .md/.zip file or directory (default stdout for single .md)")
    ex.add_argument("--collection", help="Collection scope for `export bundle`")
    ex.add_argument("--review", help="Review scope for `export bundle`")
    ex.add_argument("--include-text", action="store_true")

    sr = sp.add_parser("search", help="Hybrid BM25 + SQLite vector search")
    sr.add_argument("query")
    sr.add_argument("-k", type=int, default=None)
    sr.add_argument("--lexical", action="store_true")
    sr.add_argument("--context", action=argparse.BooleanOptionalAction, default=None, help="Include surrounding paragraphs (default: workspace setting)")

    gp = sp.add_parser("grep", help="Subprocess-isolated regex search")
    gp.add_argument("pattern")

    ix = sp.add_parser("index", help="Index vector embeddings into SQLite")

    un = sp.add_parser("undo", help="Undo agent sessions atomically")
    un.add_argument("session_ids", nargs="+")

    k = sp.add_parser("k", help="Knowledge item operations")
    ksp = k.add_subparsers(dest="kcmd", required=True, parser_class=_mk_parser)
    kl = ksp.add_parser("list")
    kl.add_argument("--kind")
    kc = ksp.add_parser("check")
    kc.add_argument("item_id")
    kc.add_argument("verdict", choices=("accept", "reject"))
    kc.add_argument("--note", default="")
    kc.add_argument("--settle-objections", action="store_true", help="accept despite open objections")

    cd = sp.add_parser("code", help="Hierarchical qualitative coding & codebooks (up to 3 tiers, leaf-only)")
    csp = cd.add_subparsers(dest="ccmd", required=True, parser_class=_mk_parser)
    csp.add_parser("list")
    cc = csp.add_parser("create")
    cc.add_argument("title")
    cc.add_argument("--slug", default="")
    cc.add_argument("--description", default="")
    cs = csp.add_parser("show")
    cs.add_argument("ref")
    cst = csp.add_parser("style")
    cst.add_argument("ref")
    cn = csp.add_parser("add-node")
    cn.add_argument("codebook")
    cn.add_argument("name")
    cn.add_argument("--parent", default="")
    cn.add_argument("--definition", default="")
    cn.add_argument("--migrate-parent-quotes", action="store_true")
    ca = csp.add_parser("assign")
    ca.add_argument("codebook")
    ca.add_argument("quote_id")
    ca.add_argument("code_id")
    ca.add_argument("--note", default="")
    ck = csp.add_parser("check")
    ck.add_argument("code_id")
    ck.add_argument("quote_id")
    ck.add_argument("verdict", choices=("accept", "reject"))
    ck.add_argument("--note", default="")
    return p


def _run_against_ws(ws: Workspace, argv: list[str], *, out: Any = None, err: Any = None, runner: Any = None) -> None:
    out_stream = sys.stdout if out is None else out
    err_stream = sys.stderr if err is None else err
    args = build_parser(out=out_stream, err=err_stream).parse_args(argv)
    if args.cmd == "ingest":
        ingest_path = str(_resolve_cli_ingest_path(args.path, ws.root))
        if args.kind == "transcript":
            study_id = None
            if args.study.strip():
                srow = ws.db.conn.execute("SELECT id FROM studies WHERE id = ? OR name = ?", (args.study.strip(), args.study.strip())).fetchone()
                study_id = srow["id"] if srow is not None else sources.set_study_profile(ws, args.study.strip(), {}, actor="human")["id"]
            res = ingest.ingest_transcript(ws, ingest_path, title=args.title, study_id=study_id, actor="human")
        else:
            res = ingest.ingest_pdf(ws, ingest_path, title=args.title, kind=args.kind, actor="human")
        print(json.dumps(res, ensure_ascii=False, indent=2), file=out_stream)
    elif args.cmd == "delete":
        plans: list[dict[str, Any]] = []
        covered_sids: set[str] = set()
        for ref in dict.fromkeys(args.refs):
            plan = sources.delete_source_plan(ws, ref)
            sid = plan["source_id"]
            if sid in covered_sids:
                continue
            covered_sids.add(sid)
            covered_sids.update(a["id"] for a in plan.get("attachments") or ())
            plans.append(plan)
        results: list[dict[str, Any]] = []
        for plan in plans:
            if args.dry_run:
                results.append(plan)
                continue
            item_ids: list[str] = []
            if args.delete_all_items:
                item_ids = [it["id"] for it in plan["direct_items"]]
            elif args.delete_ai_items:
                item_ids = [it["id"] for it in plan["direct_items"] if it.get("pre_ticked")]
            results.append(delete_source_and_forget_chats(ws, plan["source_id"], runner=runner, delete_item_ids=item_ids))
        print(json.dumps(results[0] if len(results) == 1 else results, ensure_ascii=False, indent=2), file=out_stream)
    elif args.cmd == "export":
        if args.kind == "workspace":
            bundle = export_workspace_bundle(ws, include_text=args.include_text)
        elif args.kind == "bundle":
            scope = {k: v for k, v in (("collections", [args.collection] if args.collection else []), ("review", args.review)) if v}
            bundle = export_scoped_bundle(ws, scope, include_text=args.include_text)
        else:
            opts = {"include_text": args.include_text} if args.kind in ("paper", "transcript", "resource", "manuscript") else {}
            bundle = export_artifact(ws, args.kind, args.entity_id, **opts)
        if args.output:
            out_path = _resolve_cli_output_path(args.output, ws.root)
            written = len(bundle.files)
            try:
                if out_path.is_dir():
                    bundle.write_to_dir(out_path)
                elif out_path.suffix.lower() == ".zip":
                    out_path.parent.mkdir(parents=True, exist_ok=True)
                    out_path.write_bytes(bundle.to_zip_bytes())
                elif out_path.suffix:
                    ext = out_path.suffix.lower()
                    if len(bundle.files) == 1:
                        pick = next(iter(bundle.files))
                    else:
                        pick = next(
                            (k for k in bundle.files if "/" not in k and k.lower().endswith(ext)),
                            None,
                        ) or next(
                            (k for k in bundle.files if k.lower().endswith(ext)),
                            None,
                        )
                        if pick is None:
                            raise ValueError(f"unsupported export format {ext.lstrip('.')!r} for {args.kind}")
                    out_path.parent.mkdir(parents=True, exist_ok=True)
                    out_path.write_bytes(bundle.files[pick])
                    written = 1
                else:
                    bundle.write_to_dir(out_path)
            except PermissionError as exc:
                raise PermissionError(
                    f"cannot write export to {out_path}: directory is not writable "
                    f"(write inside {ws.root / 'exports'} or pass a writable path)"
                ) from exc
            print(f"exported {written} file(s) -> {out_path}", file=out_stream)
        else:
            text_files = [
                (name, raw)
                for name, raw in sorted(bundle.files.items())
                if name.endswith((".md", ".csv", ".json", ".svg", ".graphml"))
            ]
            for idx, (name, raw) in enumerate(text_files):
                if len(text_files) > 1:
                    if idx > 0:
                        print(file=out_stream)
                    print(f"=== {name} ===", file=out_stream)
                print(raw.decode("utf-8"), file=out_stream)
    elif args.cmd == "search":
        print(json.dumps(search.search_workspace(ws, args.query, limit=args.k, lexical=args.lexical, context=args.context), ensure_ascii=False, indent=2), file=out_stream)
    elif args.cmd == "grep":
        print(json.dumps(search.grep_workspace(ws, args.pattern), ensure_ascii=False, indent=2), file=out_stream)
    elif args.cmd == "index":
        print(json.dumps(search.index_embeddings(ws), ensure_ascii=False, indent=2), file=out_stream)
    elif args.cmd == "undo":
        guard_undo_active_sessions(ws, args.session_ids, runner)
        print(json.dumps(notes_chats.undo_sessions(ws, args.session_ids, actor="human"), ensure_ascii=False, indent=2), file=out_stream)
    elif args.cmd == "k":
        if args.kcmd == "list":
            print(json.dumps(knowledge.list_items(ws, kind=args.kind), ensure_ascii=False, indent=2), file=out_stream)
        elif args.kcmd == "check":
            print(json.dumps(knowledge.check_item(ws, args.item_id, args.verdict, note=args.note, settle_objections=args.settle_objections, actor="human"), ensure_ascii=False, indent=2), file=out_stream)
    elif args.cmd == "code":
        if args.ccmd == "list":
            print(json.dumps(coding.list_codebooks(ws), ensure_ascii=False, indent=2), file=out_stream)
        elif args.ccmd == "create":
            print(json.dumps(coding.create_codebook(ws, args.title, slug=args.slug or None, description=args.description, actor="human"), ensure_ascii=False, indent=2), file=out_stream)
        elif args.ccmd == "show":
            print(json.dumps(coding.get_codebook(ws, args.ref), ensure_ascii=False, indent=2), file=out_stream)
        elif args.ccmd == "style":
            print(json.dumps(coding.style_guide(ws, args.ref), ensure_ascii=False, indent=2), file=out_stream)
        elif args.ccmd == "add-node":
            print(json.dumps(coding.add_code_node(ws, args.codebook, args.name, parent_id=args.parent or None, definition=args.definition, migrate_parent_quotes=args.migrate_parent_quotes, actor="human"), ensure_ascii=False, indent=2), file=out_stream)
        elif args.ccmd == "assign":
            print(json.dumps(coding.assign_code(ws, args.codebook, args.quote_id, args.code_id, note=args.note, actor="human"), ensure_ascii=False, indent=2), file=out_stream)
        elif args.ccmd == "check":
            print(json.dumps(coding.check_assignments(ws, [(args.code_id, args.quote_id)], args.verdict, note=args.note, actor="human"), ensure_ascii=False, indent=2), file=out_stream)


def main(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    args = build_parser().parse_args(raw_argv)
    if args.cmd == "mcp":
        from . import mcp_proxy
        return mcp_proxy.serve_stdio()
    if args.cmd == "openapi":
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            ws = Workspace(tmp, memory=True)
            try:
                app = create_human_app(ws)
                schema = json.dumps(app.openapi(), ensure_ascii=False, indent=2) + "\n"
            finally:
                ws.close()
        if args.output:
            out_path = _resolve_cli_output_path(args.output)
            try:
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_text(schema, encoding="utf-8")
            except PermissionError as exc:
                raise PermissionError(
                    f"cannot write OpenAPI schema to {out_path}: directory is not writable "
                    "(redirect stdout instead: bin/litkit-docker litkit openapi > ui/openapi.json)"
                ) from exc
        else:
            sys.stdout.write(schema)
        return 0
    if args.cmd == "serve":
        ws = Workspace(_workspace_dir(args))
        asyncio.run(_serve_dual(ws, host=args.host, human_port=args.port, agent_port=args.agent_port, public_port=args.public_port, opencode_url=args.opencode_url))
        return 0

    # Proxy through live litdesk UDS only when targeting the daemon's workspace
    if _should_proxy_socket(args):
        proxied = call_cli_socket(_proxy_argv_for_socket(raw_argv, args))
        if proxied is not None:
            if proxied.get("stdout"):
                sys.stdout.write(proxied["stdout"])
            if proxied.get("stderr"):
                sys.stderr.write(proxied["stderr"])
            return int(proxied.get("exit", 0))

    ws = Workspace(_workspace_dir(args))
    try:
        _run_against_ws(ws, raw_argv)
        return 0
    finally:
        ws.close()

"""Chat model resolution, turn scope/session lifecycle management, and OpenCode session compaction."""
from __future__ import annotations

import contextlib
import json
import queue
import time
from typing import Any

from ...agent import (
    AgentHTTPError,
    estimate_messages_chars,
    latest_session_usage,
    parse_usage,
)
from ...db import require_non_manuscript
from ...model_spec import normalize_model, parse_model_spec, parse_thinking_variant
from ...models import now_iso
from ...services import notes_chats
from ...services.workspace import dump_json
from .._scope import (
    manuscript_dossier_ids,
    resolve_grading_manuscripts,
    resolve_grading_research_scope,
    resolve_library_scope,
    resolve_synth_project_scope,
)
from ..agent_app import invalidate_session_cache
from .chat_turn_prompt import TurnContext, build_usage_record, parse_context_state
from .policy import (
    RUNNER_LOGGER,
    _CHAT_PROPOSE_MCP,
    _MANUSCRIPT_PROPOSE_MCP,
    _SYNTH_PROPOSE_MCP,
    _chat_permissions,
    _chat_session_policy,
)
from .prompt_context import _format_tok_short

_PROPOSE_ACTIONS = frozenset(
    f"litkit_{t}" for t in (*_CHAT_PROPOSE_MCP, *_SYNTH_PROPOSE_MCP, *_MANUSCRIPT_PROPOSE_MCP)
)


def resolve_model_entry(
    oc: Any,
    model_id: str | None = None,
    *,
    need: str | None = None,
    cache: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Resolve an OpenCode model catalog/default entry, reusing per-turn `cache` when provided."""
    target = (model_id or "").strip()
    dm: dict[str, Any] | None = None
    if not target:
        if cache is not None and "default" in cache:
            dm = cache["default"]
        else:
            try:
                raw_dm = oc.default_model()
                dm = raw_dm if isinstance(raw_dm, dict) else None
            except Exception:  # noqa: BLE001
                dm = None
            if cache is not None:
                cache["default"] = dm
        target = str(dm.get("id") or "").strip() if dm is not None else ""
        if not target:
            return None
        if need == "id":
            return dm
        if need == "context_limit":
            lim = dm.get("context_limit")
            if isinstance(lim, int) and not isinstance(lim, bool) and lim > 0:
                return dm
        if need == "variants" and isinstance(dm.get("variants"), list) and dm["variants"]:
            return dm
    if cache is not None and "catalog" in cache:
        catalog = cache["catalog"]
    else:
        try:
            catalog = oc.models()
        except Exception:  # noqa: BLE001
            catalog = None
        if cache is not None:
            cache["catalog"] = catalog
    for m in catalog or ():
        if isinstance(m, dict) and m.get("id") == target:
            return m
    return None


def resolve_default_model_id(oc: Any, *, cache: dict[str, Any] | None = None) -> str | None:
    """Resolve the default model ID advertised by OpenCode."""
    entry = resolve_model_entry(oc, None, need="id", cache=cache)
    return str(entry["id"]) if entry and entry.get("id") else None


def resolve_model_context_limit(
    oc: Any, model_id: str | None, *, cache: dict[str, Any] | None = None
) -> int | None:
    """Resolve the token context limit for `model_id` (or OpenCode's default model)."""
    entry = resolve_model_entry(oc, model_id, need="context_limit", cache=cache)
    lim = entry.get("context_limit") if entry else None
    return int(lim) if isinstance(lim, int) and not isinstance(lim, bool) and lim > 0 else None


def resolve_model_thinking(
    oc: Any, effective_model: str | None, requested: str, *, cache: dict[str, Any] | None = None
) -> str:
    """Validate requested thinking variant against the effective model's advertised variants when available."""
    clean = parse_thinking_variant(requested)
    if not clean:
        return ""
    entry = resolve_model_entry(oc, effective_model, need="variants", cache=cache)
    if entry is None:
        return clean
    variants = entry.get("variants") or []
    return clean if clean in variants else ""


def prepare_turn_scope_and_model(
    runner: Any,
    chat_id: str,
    row: Any,
    *,
    propose: bool,
    model: str | None,
    small_model: str | None,
    thinking: str | None,
    search_library: bool | None,
    library_collections: list[str] | None,
    library_sources: list[str] | None,
) -> TurnContext:
    """Resolve effective model, thinking variant, persisted scope updates, and library/dossier policy."""
    kind = row["kind"]
    if kind == "reader" and row["source_id"]:
        require_non_manuscript(runner.ws.db.conn, row["source_id"], what="reader chat")

    settings = runner.get_settings()
    row_model = (row["model"] or "").strip()
    row_thinking = (row["thinking"] or "").strip() if "thinking" in row.keys() else ""
    default_model = (settings.get("default_model") or "").strip() or None
    if model is None:
        effective_model = row_model or default_model
    else:
        clean_model = model.strip()
        effective_model = (parse_model_spec(clean_model) if clean_model else None) or default_model

    model_cache: dict[str, Any] = {}
    requested_thinking = row_thinking if thinking is None else parse_thinking_variant(thinking)
    effective_thinking = runner._resolve_model_thinking(effective_model, requested_thinking, cache=model_cache)
    requested_small_model = parse_model_spec(small_model) if small_model is not None else None

    scope = json.loads(row["scope_json"] or "{}")
    scope_dirty = False
    chat_small_model: str | None = None
    if kind in ("reader", "manuscript"):
        if search_library is not None and bool(scope.get("search_library", False)) != bool(search_library):
            scope["search_library"] = bool(search_library)
            scope_dirty = True
        if library_collections is not None:
            clean_cols = [str(c).strip() for c in library_collections if str(c).strip()]
            if scope.get("collections") != clean_cols:
                scope["collections"] = clean_cols
                scope_dirty = True
        if library_sources is not None:
            clean_srcs = [str(s).strip() for s in library_sources if str(s).strip()]
            if scope.get("sources") != clean_srcs:
                scope["sources"] = clean_srcs
                scope_dirty = True
        if small_model is not None:
            if requested_small_model:
                if scope.get("small_model") != requested_small_model:
                    scope["small_model"] = requested_small_model
                    scope_dirty = True
            elif "small_model" in scope:
                scope.pop("small_model", None)
                scope_dirty = True
        try:
            chat_small_model = parse_model_spec(scope.get("small_model"))
        except ValueError as exc:
            RUNNER_LOGGER.warning("chat_turn: ignoring invalid persisted scope.small_model on %s: %s", chat_id, exc)
            chat_small_model = None
        if scope_dirty:
            with runner.ws.db.transaction(actor="human", record_revision=False) as tx:
                tx.update_row("chats", {"id": chat_id}, {"scope_json": dump_json(scope), "updated_at": now_iso()})
    elif kind == "synth":
        scope = resolve_synth_project_scope(runner.ws, scope, row["project_id"])

    eff_propose = False if kind == "grading" else bool(propose)
    policy = _chat_session_policy(kind, propose=eff_propose)
    selected_manuscripts: list[dict[str, Any]] = []
    if kind == "grading":
        selected_manuscripts, dossier_ids = resolve_grading_manuscripts(runner.ws, scope)
        root_ms_ids = {str(m["id"]) for m in selected_manuscripts}
        attachment_ids = sorted(dossier_ids - root_ms_ids)
        lib = resolve_grading_research_scope(runner.ws, scope)
        eff_search_lib = lib.search_library
        allowed_paper_ids = lib.allowed_paper_ids
        extra_lib_ids = lib.extra_paper_ids
        allowed_col_ids = lib.allowed_collection_ids
    else:
        dossier_ids = manuscript_dossier_ids(runner.ws, row["source_id"]) if kind == "manuscript" else set()
        attachment_ids = sorted(dossier_ids - {str(row["source_id"])}) if row["source_id"] else sorted(dossier_ids)
        if kind == "synth":
            eff_search_lib, allowed_paper_ids, extra_lib_ids, allowed_col_ids = True, None, None, None
        else:
            lib = resolve_library_scope(runner.ws, row["source_id"], scope, include_own=(kind == "reader"))
            eff_search_lib = lib.search_library
            allowed_paper_ids = lib.allowed_paper_ids
            extra_lib_ids = lib.extra_paper_ids
            allowed_col_ids = lib.allowed_collection_ids

    raw_ctx_state = (row["context_state_json"] or "{}") if "context_state_json" in row.keys() else "{}"
    saved_ctx_root = parse_context_state(raw_ctx_state)
    carried_briefs_source = [b for b in (saved_ctx_root.get("briefs") or []) if isinstance(b, dict)]
    return TurnContext(
        kind=kind,
        settings=settings,
        row_model=row_model,
        row_thinking=row_thinking,
        effective_model=effective_model,
        effective_thinking=effective_thinking,
        chat_small_model=chat_small_model,
        scope=scope,
        eff_propose=eff_propose,
        policy=policy,
        dossier_ids=dossier_ids,
        attachment_ids=attachment_ids,
        selected_manuscripts=selected_manuscripts,
        model_cache=model_cache,
        eff_search_lib=eff_search_lib,
        allowed_paper_ids=allowed_paper_ids,
        extra_lib_ids=extra_lib_ids,
        allowed_col_ids=allowed_col_ids,
        row_policy_sig=(row["session_policy_sig"] or "").strip() if "session_policy_sig" in row.keys() else "",
        raw_ctx_state=raw_ctx_state,
        carried_briefs_source=carried_briefs_source,
    )


def _session_matches_policy(sess: dict[str, Any], policy: Any) -> bool:
    """Return True if an existing OpenCode session matches the expected agent and permission mode."""
    sess_ag = sess.get("agent")
    perms = sess.get("permissions")
    if bool(getattr(policy, "use_agent_permissions", False)):
        return (sess_ag == policy.agent) and (perms in (None, []))
    if sess_ag != policy.agent or not isinstance(perms, list):
        return False
    has_prop = any(
        isinstance(r, dict) and r.get("effect") == "allow" and r.get("action") in _PROPOSE_ACTIONS
        for r in perms
    )
    return has_prop == policy.session_propose


def ensure_chat_session(
    runner: Any,
    chat_id: str,
    row: Any,
    ctx: TurnContext,
    *,
    sid: str | None,
    old_sid: str | None,
) -> tuple[str, bool, str | None]:
    """Validate, model-switch, or recreate the OpenCode session for this chat turn."""
    policy = ctx.policy
    agent_name = policy.agent
    policy_sig = policy.policy_sig
    effective_model = ctx.effective_model
    effective_thinking = ctx.effective_thinking
    row_model = ctx.row_model
    row_thinking = ctx.row_thinking
    row_policy_sig = ctx.row_policy_sig
    kind = ctx.kind
    carried_briefs_source = ctx.carried_briefs_source

    if sid:
        with runner._state_lock:
            in_mem_policy = runner._chat_policy.get(chat_id)
        if in_mem_policy is not None:
            if in_mem_policy != policy_sig:
                sid = None
        elif row_policy_sig:
            if row_policy_sig != policy_sig:
                sid = None
            else:
                try:
                    sess = runner.oc.session(sid)
                except Exception:  # noqa: BLE001
                    sid = None
                else:
                    if sess is None:
                        sid = None
                    elif isinstance(sess, dict):
                        if not _session_matches_policy(sess, policy):
                            sid = None
                        else:
                            with runner._state_lock:
                                if chat_id not in runner._chat_model and "model" in sess:
                                    norm_m = normalize_model(sess.get("model"))
                                    runner._chat_model[chat_id] = norm_m["id"] if norm_m else None
                                if chat_id not in runner._chat_thinking and "variant" in sess:
                                    raw_var = sess.get("variant")
                                    try:
                                        runner._chat_thinking[chat_id] = (
                                            parse_thinking_variant(raw_var) if isinstance(raw_var, str) else ""
                                        )
                                    except ValueError:
                                        runner._chat_thinking[chat_id] = ""
        else:
            sid = None

    resolved_target = effective_model
    if sid:
        with runner._state_lock:
            last_session_model = runner._chat_model.get(chat_id, row_model or None)
            last_session_thinking = runner._chat_thinking.get(chat_id, row_thinking)
        if effective_model is None and last_session_model is not None:
            resolved_target = runner._resolve_default_model_id(cache=ctx.model_cache)
        model_changed = (
            (resolved_target != last_session_model)
            if not (effective_model is None and last_session_model is None)
            else False
        )
        thinking_changed = effective_thinking != last_session_thinking
        if model_changed or thinking_changed:
            if last_session_thinking and not effective_thinking:
                sid = None
            elif resolved_target:
                try:
                    if effective_thinking:
                        runner.oc.switch_model(sid, resolved_target, variant=effective_thinking)
                    else:
                        runner.oc.switch_model(sid, resolved_target)
                except AgentHTTPError as e:
                    if e.code in (403, 404):
                        with runner._state_lock:
                            runner._chat_policy.pop(chat_id, None)
                            runner._chat_model.pop(chat_id, None)
                            runner._chat_thinking.pop(chat_id, None)
                        sid = None
                    else:
                        raise
                else:
                    invalidate_session_cache(sid)
                    if runner._is_chat_stopped(chat_id):
                        return "", False, resolved_target
                    with runner._state_lock:
                        runner._chat_model[chat_id] = resolved_target
                        runner._chat_thinking[chat_id] = effective_thinking
                    with runner.ws.db.transaction(actor="human", record_revision=False) as tx:
                        tx.update_row(
                            "chats",
                            {"id": chat_id},
                            {"model": effective_model or "", "thinking": effective_thinking, "updated_at": now_iso()},
                        )
            elif not model_changed and effective_thinking:
                invalidate_session_cache(sid)
                with runner._state_lock:
                    runner._chat_thinking[chat_id] = effective_thinking
                with runner.ws.db.transaction(actor="human", record_revision=False) as tx:
                    tx.update_row("chats", {"id": chat_id}, {"thinking": effective_thinking, "updated_at": now_iso()})
            else:
                sid = None
        elif effective_model != (row_model or None) or effective_thinking != row_thinking:
            with runner.ws.db.transaction(actor="human", record_revision=False) as tx:
                tx.update_row(
                    "chats",
                    {"id": chat_id},
                    {"model": effective_model or "", "thinking": effective_thinking, "updated_at": now_iso()},
                )

    created_new_session = False
    if not sid:
        created_new_session = True
        if old_sid:
            invalidate_session_cache(old_sid)
            with contextlib.suppress(Exception):
                runner.hub.stop(old_sid)
            runner.hub.forget(old_sid)
        if bool(getattr(policy, "use_agent_permissions", False)):
            create_kw: dict[str, Any] = {"agent": agent_name, "model": effective_model}
        else:
            perms = _chat_permissions(
                kind=kind,
                propose=policy.session_propose,
                source_id=row["source_id"],
                attachment_ids=ctx.attachment_ids,
                search_library=ctx.eff_search_lib,
                allowed_paper_ids=ctx.allowed_paper_ids,
            )
            create_kw = {"permissions": perms, "agent": agent_name, "model": effective_model}
        if effective_thinking:
            create_kw["variant"] = effective_thinking
        sid = runner.oc.create_session(row["title"] or f"{kind} chat", **create_kw)
        if runner._is_chat_stopped(chat_id):
            invalidate_session_cache(sid)
            with contextlib.suppress(Exception):
                runner.hub.stop(sid)
            runner.hub.forget(sid)
            return "", created_new_session, resolved_target
        with runner._state_lock:
            runner._chat_policy[chat_id] = policy_sig
            runner._chat_model[chat_id] = effective_model
            runner._chat_thinking[chat_id] = effective_thinking
        updates: dict[str, Any] = {
            "session_id": sid,
            "model": effective_model or "",
            "thinking": effective_thinking,
            "session_policy_sig": policy_sig,
            "context_state_json": dump_json({"briefs": carried_briefs_source}) if carried_briefs_source else "{}",
            "updated_at": now_iso(),
        }
        with runner.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row("chats", {"id": chat_id}, updates)
    else:
        with runner._state_lock:
            runner._chat_policy[chat_id] = policy_sig
            if chat_id not in runner._chat_model:
                runner._chat_model[chat_id] = resolved_target
            runner._chat_thinking[chat_id] = effective_thinking

    return sid, created_new_session, resolved_target


def compact_chat_session(runner: Any, chat_id: str) -> dict[str, Any]:
    """Compact the active OpenCode session history for a chat using OpenCode's native /compact endpoint."""
    runner._require_sandbox()
    with runner._hold_chat_lock(chat_id):
        with runner._state_lock:
            runner._cancelled_chats.discard(chat_id)
        row = runner.ws.db.conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
        if row is None:
            raise LookupError(f"chat not found: {chat_id}")
        sid = (row["session_id"] or "").strip()
        prior_msgs = json.loads(row["messages_json"] or "[]")
        if not sid:
            raise ValueError("This chat has no active OpenCode session to compact yet.")
        has_turns = any(isinstance(m, dict) and m.get("role") in ("user", "assistant") for m in prior_msgs)
        if not has_turns:
            raise ValueError("This chat has no conversation history to compact yet.")
        # Verify the session still exists on OpenCode (also re-registers sid in litkit-gate after restarts)
        try:
            sess = runner.oc.session(sid)
        except AgentHTTPError as e:
            if e.code == 404:
                raise ValueError(
                    "The OpenCode session for this chat is no longer active; send a message to start a fresh session."
                ) from None
            raise
        if not isinstance(sess, dict):
            raise ValueError(
                "The OpenCode session for this chat is no longer active; send a message to start a fresh session."
            )

        prev_ctx = parse_context_state(row["context_state_json"] if "context_state_json" in row.keys() else None)
        prev_usage = prev_ctx.get("usage") if isinstance(prev_ctx.get("usage"), dict) else {}
        before_tokens = int(prev_usage.get("tokens") or 0)
        before_est = bool(prev_usage.get("estimated", False))

        was_deleted, was_cancelled = runner._claim_active_chat_sid(chat_id, sid)
        if was_deleted:
            runner.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": {"t": "done"}})
            raise LookupError(f"chat not found: {chat_id}")
        if was_cancelled:
            runner.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": {"t": "done"}})
            raise ValueError("Compaction was stopped.")

        compaction_usage: dict[str, Any] | None = None
        summarizer_output_tokens = 0
        compaction_error = ""
        was_cancelled = False
        was_deleted = False
        q: queue.Queue[dict[str, Any]] | None = None
        try:
            runner.hub.reset(sid)
            q, proceed, resp = runner._run_hub_send(
                chat_id,
                sid,
                lambda: runner.oc.compact(sid),
                before_send=lambda: runner.bus.publish(
                    {"t": "chat_event", "chat_id": chat_id, "event": {"t": "status", "status": "compacting"}}
                ),
            )
            if proceed and q is not None:
                if isinstance(resp, dict):
                    if (u := parse_usage(resp)) is not None:
                        compaction_usage = u
                    elif isinstance(resp.get("data"), dict) and (u := parse_usage(resp["data"])) is not None:
                        compaction_usage = u

                saw_started = False
                deadline = time.monotonic() + 180.0
                initial_wait_until = time.monotonic() + 1.0
                while True:
                    now = time.monotonic()
                    if now >= deadline:
                        with contextlib.suppress(Exception):
                            runner.hub.stop(sid)
                        raise TimeoutError("chat compaction timed out waiting for OpenCode")
                    wait_sec = min(1.0, max(0.05, (deadline if saw_started else initial_wait_until) - now))
                    try:
                        ev = q.get(timeout=wait_sec)
                    except queue.Empty:
                        if saw_started:
                            continue
                        if time.monotonic() < initial_wait_until:
                            continue
                        active = runner.hub._active_sids() if hasattr(runner.hub, "_active_sids") else None
                        if active is not None and sid in active:
                            saw_started = True
                            continue
                        break
                    ev_t = ev.get("t")
                    if ev_t == "compaction":
                        phase = ev.get("phase")
                        if phase == "started":
                            saw_started = True
                            runner.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": ev})
                        elif phase == "ended":
                            if isinstance(ev.get("usage"), dict):
                                compaction_usage = ev["usage"]
                            runner.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": ev})
                            break
                        elif phase == "failed":
                            compaction_error = str(ev.get("message") or "Compaction failed")
                            runner.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": ev})
                            break
                    elif ev_t == "status":
                        if ev.get("status") in ("busy", "compacting", "thinking"):
                            saw_started = True
                        runner.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": ev})
                    elif ev_t == "usage":
                        out_toks = int(ev.get("output") or 0)
                        if out_toks > 0:
                            summarizer_output_tokens = out_toks
                    elif ev_t == "error" and not ev.get("sub"):
                        compaction_error = str(ev.get("message") or "Compaction failed")
                        runner.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": ev})
                    elif ev_t == "idle":
                        break
        finally:
            was_deleted, was_cancelled = runner._release_active_chat_sid(chat_id, sid)
            if q is not None:
                runner.hub.unlisten(sid, q)
            runner.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": {"t": "done"}})

        if was_deleted or runner.ws.db.conn.execute("SELECT 1 FROM chats WHERE id = ?", (chat_id,)).fetchone() is None:
            raise LookupError(f"chat not found: {chat_id}")
        if was_cancelled:
            raise ValueError("Compaction was stopped.")
        if compaction_error:
            raise AgentHTTPError("POST", f"/api/session/{sid}/compact", 502, json.dumps({"message": compaction_error}))

        oc_msgs: list[dict[str, Any]] = []
        with contextlib.suppress(Exception):
            oc_msgs = runner.oc.messages(sid, limit=40) or []
        if compaction_usage is None:
            compaction_usage = latest_session_usage(oc_msgs)

        est_chars = estimate_messages_chars(oc_msgs)
        eff_model = (row["model"] or "").strip() or (runner.get_settings().get("default_model") or "").strip() or None
        model_limit = runner._resolve_model_context_limit(eff_model) or (
            int(prev_usage["limit"]) if isinstance(prev_usage.get("limit"), int) and prev_usage["limit"] > 0 else None
        )
        ts = now_iso()
        after_est_toks = max(1, round(est_chars / 4)) if est_chars > 0 else summarizer_output_tokens
        usage_rec = build_usage_record(
            compaction_usage,
            est_tokens=after_est_toks,
            est_input=after_est_toks,
            model_limit=model_limit,
            model=eff_model or str(prev_usage.get("model") or ""),
            rotated=False,
            has_brief=bool(prev_ctx.get("briefs")),
            extra={"compacted": True, "compacted_at": ts},
        )

        next_ctx_state: dict[str, Any] = {
            "sid": sid,
            "hashes": {},
            "note_slugs": {},
            "page_keys": {},
            "viewport": {},
            "stance": "discuss",
            "propose": None,
            "briefs": list(prev_ctx.get("briefs") or []),
            "est_chars": est_chars,
            "usage": usage_rec,
        }
        with runner.ws.db.transaction(actor="human", record_revision=False) as tx:
            tx.update_row(
                "chats",
                {"id": chat_id},
                {"context_state_json": dump_json(next_ctx_state), "updated_at": ts},
            )

        after_tokens = int(usage_rec.get("tokens") or 0)
        after_est = bool(usage_rec.get("estimated", False))
        if before_tokens > 0 and after_tokens > 0:
            b_pre = "~" if before_est else ""
            a_pre = "~" if after_est else ""
            notice = f"Chat history compacted via OpenCode ({b_pre}{_format_tok_short(before_tokens)} → {a_pre}{_format_tok_short(after_tokens)} tokens)"
        elif after_tokens > 0:
            a_pre = "~" if after_est else ""
            notice = f"Chat history compacted via OpenCode ({a_pre}{_format_tok_short(after_tokens)} tokens)"
        else:
            notice = "Chat history compacted via OpenCode"
        return notes_chats.append_chat_message(
            runner.ws,
            chat_id,
            role="notice",
            content=notice,
            extra={"compacted": True, "ts": ts},
        )

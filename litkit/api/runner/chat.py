"""Interactive chat turn orchestration, per-chat locking, streaming, and persistence for AgentRunner."""
from __future__ import annotations

import contextlib
import json
import queue
from collections.abc import Callable
from typing import Any

from ...agent import (
    AgentDown,
    AgentHTTPError,
    extract_tools,
    extract_usage,
    is_permission_error,
    last_answer,
)
from ...models import now_iso
from ...services import notes_chats
from ...services.workspace import dump_json
from ..agent_app import invalidate_session_cache
from .chat_session import (
    compact_chat_session,
    ensure_chat_session,
    prepare_turn_scope_and_model,
    resolve_default_model_id,
    resolve_model_context_limit,
    resolve_model_entry,
    resolve_model_thinking,
)
from .chat_turn_prompt import (
    TurnContext,
    TurnPromptInput,
    TurnPromptPackage,
    build_turn_prompt,
    build_usage_record,
    parse_context_state,
)
from .policy import (
    RUNNER_LOGGER,
    _LIVE_EVENTS,
    merge_subagent_permission_errors,
)
from .prompt_context import (
    _normalize_annotation_ids,
    _normalize_reader_pages,
    collect_turn_viz_events,
    format_linked_context,
)

# Backwards-compatible aliases for internal symbols
_parse_context_state = parse_context_state
_build_usage_record = build_usage_record
_TurnContext = TurnContext
_TurnPromptInput = TurnPromptInput
_TurnPromptPackage = TurnPromptPackage


class ChatMixin:
    """Mixin implementing interactive chat turns, compaction, and cancellation for AgentRunner."""

    def _set_chat_turn_grants(
        self,
        chat_id: str | None,
        *,
        propose: bool = False,
        note_ids: list[str] | None = None,
    ) -> None:
        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
            if chat_id is None:
                tx.conn.execute("UPDATE chats SET propose_enabled = 0 WHERE propose_enabled != 0")
                tx.conn.execute(
                    "UPDATE chats SET context_state_json = json_remove(context_state_json, '$.turn_note_ids') "
                    "WHERE json_valid(context_state_json) AND json_type(context_state_json) = 'object' "
                    "AND json_extract(context_state_json, '$.turn_note_ids') IS NOT NULL"
                )
                return
            if note_ids:
                tx.conn.execute(
                    "UPDATE chats SET propose_enabled = ?, context_state_json = json_set("
                    "CASE WHEN json_valid(context_state_json) AND json_type(context_state_json) = 'object' "
                    "THEN context_state_json ELSE '{}' END, "
                    "'$.turn_note_ids', json(?)) WHERE id = ?",
                    (1 if propose else 0, dump_json(note_ids), chat_id),
                )
            else:
                tx.conn.execute(
                    "UPDATE chats SET propose_enabled = ?, context_state_json = "
                    "CASE WHEN json_valid(context_state_json) AND json_type(context_state_json) = 'object' "
                    "THEN json_remove(context_state_json, '$.turn_note_ids') ELSE context_state_json END "
                    "WHERE id = ?",
                    (1 if propose else 0, chat_id),
                )

    def _resolve_model_entry(
        self,
        model_id: str | None = None,
        *,
        need: str | None = None,
        cache: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        return resolve_model_entry(self.oc, model_id, need=need, cache=cache)

    def _resolve_default_model_id(self, *, cache: dict[str, Any] | None = None) -> str | None:
        return resolve_default_model_id(self.oc, cache=cache)

    def _resolve_model_context_limit(
        self, model_id: str | None, *, cache: dict[str, Any] | None = None
    ) -> int | None:
        return resolve_model_context_limit(self.oc, model_id, cache=cache)

    def _resolve_model_thinking(
        self, effective_model: str | None, requested: str, *, cache: dict[str, Any] | None = None
    ) -> str:
        return resolve_model_thinking(self.oc, effective_model, requested, cache=cache)

    def stop_chat(self, chat_id: str) -> dict[str, Any]:
        row = self.ws.db.conn.execute("SELECT id, session_id FROM chats WHERE id = ?", (chat_id,)).fetchone()
        if row is None:
            raise LookupError(f"chat not found: {chat_id}")
        with contextlib.suppress(Exception):
            self._set_chat_turn_grants(chat_id)
        with self._state_lock:
            self._cancelled_chats.add(chat_id)
            sid = self._active_chat_sids.get(chat_id) or row["session_id"]
        if sid:
            try:
                self.hub.stop(sid)
            except (AgentDown, AgentHTTPError):
                pass
        self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": {"t": "stopped"}})
        return {"stopped": True, "chat_id": chat_id, "session_id": sid}

    @contextlib.contextmanager
    def _hold_chat_lock(self, chat_id: str):
        """Acquire per-chat lock and always clear transient cancel/delete markers on exit."""
        with self._get_chat_lock(chat_id):
            try:
                yield
            finally:
                with self._state_lock:
                    self._deleted_chats.discard(chat_id)
                    self._cancelled_chats.discard(chat_id)

    def _claim_active_chat_sid(self, chat_id: str, sid: str) -> tuple[bool, bool]:
        with self._state_lock:
            was_deleted = chat_id in self._deleted_chats
            was_cancelled = chat_id in self._cancelled_chats
            self._deleted_chats.discard(chat_id)
            self._cancelled_chats.discard(chat_id)
            if not was_deleted and not was_cancelled:
                self._active_chat_sids[chat_id] = sid
        return was_deleted, was_cancelled

    def _is_chat_stopped(self, chat_id: str) -> bool:
        with self._state_lock:
            return chat_id in self._cancelled_chats or chat_id in self._deleted_chats

    def _release_active_chat_sid(
        self, chat_id: str, sid: str, *, clear_flags: bool = True
    ) -> tuple[bool, bool]:
        with self._state_lock:
            was_deleted = chat_id in self._deleted_chats
            was_cancelled = chat_id in self._cancelled_chats
            if self._active_chat_sids.get(chat_id) == sid:
                self._active_chat_sids.pop(chat_id, None)
            if clear_flags:
                self._deleted_chats.discard(chat_id)
                self._cancelled_chats.discard(chat_id)
        return was_deleted, was_cancelled

    def _run_hub_send(
        self,
        chat_id: str,
        sid: str,
        send_fn: Callable[[], Any],
        *,
        before_send: Callable[[], None] | None = None,
        on_stopped: Callable[[], None] | None = None,
    ) -> tuple[queue.Queue[dict[str, Any]] | None, bool, Any]:
        if self._is_chat_stopped(chat_id):
            return None, False, None
        q: queue.Queue[dict[str, Any]] | None = None
        send_ctx = self.hub.sending(sid) if hasattr(self.hub, "sending") else contextlib.nullcontext()
        try:
            with send_ctx:
                q = self.hub.listen(sid)
                if self._is_chat_stopped(chat_id):
                    self.hub.unlisten(sid, q)
                    return None, False, None
                if before_send is not None:
                    before_send()
                result = send_fn()
        except Exception:
            if q is not None:
                self.hub.unlisten(sid, q)
            raise
        if self._is_chat_stopped(chat_id):
            if on_stopped is not None:
                with contextlib.suppress(Exception):
                    on_stopped()
            with contextlib.suppress(Exception):
                self.hub.stop(sid)
            self.hub.unlisten(sid, q)
            return None, False, result
        return q, True, result

    def compact_chat(self, chat_id: str) -> dict[str, Any]:
        """Compact the active OpenCode session history for a chat using OpenCode's native /compact endpoint."""
        return compact_chat_session(self, chat_id)

    def _format_linked_context(
        self,
        refs: list[str],
        *,
        skip_note_ids: set[str],
        chat_kind: str = "synth",
        chat_id: str | None = None,
        allowed_paper_ids: set[str] | None = None,
        allowed_note_ids: set[str] | None = None,
        allowed_collection_ids: set[str] | None = None,
        dossier_ids: set[str] | None = None,
    ) -> str:
        return format_linked_context(
            self.ws,
            refs,
            skip_note_ids=skip_note_ids,
            chat_kind=chat_kind,
            chat_id=chat_id,
            allowed_paper_ids=allowed_paper_ids,
            allowed_note_ids=allowed_note_ids,
            allowed_collection_ids=allowed_collection_ids,
            dossier_ids=dossier_ids,
        )

    @contextlib.contextmanager
    def _chat_turn_guard(self, chat_id: str, content: str):
        """Hold the per-chat lock and roll back an orphaned user message if the turn raises."""
        user_ts_out: list[str] = []
        with self._hold_chat_lock(chat_id):
            try:
                yield user_ts_out
            except Exception:
                if user_ts_out:
                    with contextlib.suppress(Exception):
                        notes_chats.pop_last_user_message(
                            self.ws,
                            chat_id,
                            expected_ts=user_ts_out[0],
                            expected_content=content,
                        )
                raise

    def _stream_and_persist_turn(
        self,
        chat_id: str,
        ctx: TurnContext,
        prompt_pkg: TurnPromptPackage,
        *,
        sid: str,
        created_new_session: bool,
        resolved_target: str | None,
        attempt: int,
        content: str,
        pre_tools: list[dict[str, Any]],
        user_ts_out: list[str],
    ) -> tuple[bool, dict[str, Any] | None]:
        """Send the framed prompt, stream live events, and persist the assistant message and usage state."""
        kind = ctx.kind
        effective_model = ctx.effective_model
        effective_thinking = ctx.effective_thinking
        eff_propose = ctx.eff_propose
        policy_sig = ctx.policy.policy_sig
        framed = prompt_pkg.framed
        next_ctx_state = prompt_pkg.next_ctx_state
        next_briefs = prompt_pkg.next_briefs
        prev_est_chars = prompt_pkg.prev_est_chars
        rotation_info = prompt_pkg.rotation_info
        resolved_notes = prompt_pkg.resolved_notes

        was_deleted, cancelled = self._claim_active_chat_sid(chat_id, sid)
        if was_deleted:
            self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": {"t": "done"}})
            return False, {"id": chat_id, "deleted": True, "messages": [], "note": "chat was deleted"}
        if cancelled:
            self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": {"t": "done"}})
            return False, notes_chats.append_chat_message(
                self.ws,
                chat_id,
                role="assistant",
                content="(stopped)",
                model=effective_model or "",
                extra={"tools": pre_tools, "thinking": effective_thinking, "stopped": True, "ts": now_iso()},
            )

        turn_events: list[dict[str, Any]] = []
        sub_perm_errors: list[str] = []
        tools: list[dict[str, Any]] = list(pre_tools)
        turn_start_rev = 0
        was_cancelled = False
        was_deleted = False
        had_error = False
        error_msg = ""
        answer_text = ""
        turn_usage: dict[str, Any] | None = None
        retry_stale_session = False
        turn_failed = False
        turn_note_ids = [str(n["id"]) for n in resolved_notes] if kind == "reader" else []
        q: queue.Queue[dict[str, Any]] | None = None

        def _send_prompt() -> Any:
            if effective_thinking:
                return self.oc.prompt(sid, framed, variant=effective_thinking)
            return self.oc.prompt(sid, framed)

        try:
            self.hub.reset(sid)
            turn_start_rev = int(
                self.ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0]
            )
            proceed = False
            try:
                q, proceed, _ = self._run_hub_send(
                    chat_id,
                    sid,
                    _send_prompt,
                    before_send=lambda: self._set_chat_turn_grants(
                        chat_id, propose=eff_propose, note_ids=turn_note_ids or None
                    ),
                    on_stopped=lambda: self._set_chat_turn_grants(chat_id),
                )
            except AgentHTTPError as e:
                if e.code in (403, 404) and attempt == 0 and not created_new_session:
                    RUNNER_LOGGER.warning(
                        "Stale chat session rejected (HTTP %s); recreating session for chat=%s sid=%s",
                        e.code,
                        chat_id,
                        sid,
                    )
                    retry_stale_session = True
                else:
                    raise
            if proceed and q is not None and not retry_stale_session:
                while True:
                    try:
                        ev = q.get(timeout=300)
                    except queue.Empty:
                        waiting = self.hub.waiting() if hasattr(self.hub, "waiting") else ()
                        if isinstance(waiting, (set, frozenset, list, tuple)) and sid in waiting:
                            continue
                        with contextlib.suppress(Exception):
                            self.hub.stop(sid)
                        raise TimeoutError("chat turn timed out waiting for OpenCode response") from None
                    ev_t = ev.get("t")
                    if ev_t == "idle":
                        break
                    turn_events.append(ev)
                    if ev_t == "usage" and isinstance(ev.get("tokens"), int) and ev["tokens"] > 0:
                        turn_usage = {
                            "tokens": int(ev["tokens"]),
                            "input": int(ev.get("input") or 0),
                            "output": int(ev.get("output") or 0),
                            "cache_read": int(ev.get("cache_read") or 0),
                            "cache_write": int(ev.get("cache_write") or 0),
                            "estimated": False,
                        }
                    if ev_t in _LIVE_EVENTS:
                        self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": ev})
                    if ev_t == "error":
                        if ev.get("sub"):
                            sub_msg = str(ev.get("message") or "subagent error")
                            RUNNER_LOGGER.warning("Subagent error in chat=%s sid=%s: %s", chat_id, sid, sub_msg)
                            if is_permission_error(sub_msg):
                                sub_perm_errors.append(sub_msg)
                        else:
                            had_error = True
                            if ev.get("message"):
                                error_msg = str(ev["message"])
                with self._state_lock:
                    still_deleted = chat_id in self._deleted_chats
                if not still_deleted:
                    msgs = self.oc.messages(sid, limit=20)
                    answer_text = last_answer(msgs)
                    tools = [*pre_tools, *extract_tools(backlog=turn_events, messages=msgs)]
                    merge_subagent_permission_errors(
                        tools, sub_perm_errors, context_label="Chat turn", sid=sid, extra_fields=f"chat={chat_id} "
                    )
                    if (msg_usage := extract_usage(msgs)) is not None:
                        turn_usage = msg_usage
                else:
                    tools = list(pre_tools)
        except Exception as exc:
            turn_failed = True
            RUNNER_LOGGER.warning("Chat turn failed: chat=%s sid=%s error=%s", chat_id, sid, exc)
            raise
        finally:
            with contextlib.suppress(Exception):
                self._set_chat_turn_grants(chat_id)
            was_deleted, was_cancelled = self._release_active_chat_sid(
                chat_id, sid, clear_flags=not retry_stale_session
            )
            if q is not None:
                self.hub.unlisten(sid, q)
            if turn_failed and user_ts_out:
                with contextlib.suppress(Exception):
                    notes_chats.pop_last_user_message(
                        self.ws,
                        chat_id,
                        expected_ts=user_ts_out[0],
                        expected_content=content,
                    )
                user_ts_out.clear()
            if retry_stale_session:
                invalidate_session_cache(sid)
                self.hub.forget(sid)
                with self._state_lock:
                    self._chat_policy.pop(chat_id, None)
                    self._chat_model.pop(chat_id, None)
                    self._chat_thinking.pop(chat_id, None)
            else:
                self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": {"t": "done"}})

        if retry_stale_session:
            return True, None
        if was_deleted or self.ws.db.conn.execute("SELECT 1 FROM chats WHERE id = ?", (chat_id,)).fetchone() is None:
            return False, {"id": chat_id, "deleted": True, "messages": [], "note": "chat was deleted"}
        if error_msg and not was_cancelled:
            reply = f"{answer_text}\n\nError: {error_msg}" if answer_text else f"Error: {error_msg}"
        else:
            fallback = "(stopped)" if was_cancelled else "(no response)"
            reply = answer_text or fallback
        if not was_cancelled and not had_error and not error_msg:
            est_chars = prev_est_chars + len(framed) + len(reply)
            model_limit = self._resolve_model_context_limit(
                resolved_target or effective_model, cache=ctx.model_cache
            )
            usage_extra: dict[str, Any] | None = None
            if rotation_info is not None:
                usage_extra = {
                    "carried_messages": rotation_info["carried"],
                    "total_messages": rotation_info["total"],
                }
            usage_rec = build_usage_record(
                turn_usage,
                est_tokens=max(1, round(est_chars / 4)),
                est_input=max(1, round((prev_est_chars + len(framed)) / 4)),
                est_output=max(0, round(len(reply) / 4)),
                model_limit=model_limit,
                model=resolved_target or effective_model or "",
                rotated=bool(rotation_info),
                has_brief=bool(next_briefs),
                extra=usage_extra,
            )
            next_ctx_state["est_chars"] = est_chars
            next_ctx_state["usage"] = usage_rec
            with self.ws.db.transaction(actor="human", record_revision=False) as tx:
                tx.update_row(
                    "chats",
                    {"id": chat_id},
                    {"context_state_json": dump_json(next_ctx_state), "session_policy_sig": policy_sig},
                )
        turn_end_rev = int(
            self.ws.db.conn.execute("SELECT COALESCE(MAX(rev_id), 0) FROM revisions").fetchone()[0]
        )
        msg_extra: dict[str, Any] = {
            "tools": tools,
            "thinking": effective_thinking,
            "session_id": sid,
            "rev_after": turn_start_rev,
            "rev_max": turn_end_rev,
            "ts": now_iso(),
        }
        if kind in ("synth", "reader", "manuscript", "grading"):
            viz_events = collect_turn_viz_events(self.ws, sid, turn_start_rev)
            if viz_events:
                msg_extra["viz_events"] = viz_events
        if rotation_info is not None:
            msg_extra["session_rotated"] = rotation_info
        if was_cancelled:
            msg_extra["stopped"] = True
        elif had_error or error_msg:
            msg_extra["error"] = True
        return False, notes_chats.append_chat_message(
            self.ws,
            chat_id,
            role="assistant",
            content=reply,
            model=effective_model or "",
            extra=msg_extra,
        )

    def chat_turn(
        self,
        chat_id: str,
        *,
        content: str,
        propose: bool = False,
        model: str | None = None,
        small_model: str | None = None,
        thinking: str | None = None,
        note_slug: str | None = None,
        note_slugs: list[str] | None = None,
        linked_refs: list[str] | None = None,
        stance: str = "discuss",
        reader_context: dict[str, Any] | None = None,
        full_source: bool = False,
        search_library: bool | None = None,
        library_collections: list[str] | None = None,
        library_sources: list[str] | None = None,
    ) -> dict[str, Any]:
        stance = notes_chats.normalize_stance(stance)
        rc_include_current_page = False
        rc_pages: list[int] = []
        rc_include_annotations = True
        rc_annotation_ids: list[str] | None = None
        if isinstance(reader_context, dict):
            raw_page = reader_context.get("page")
            if raw_page is not None and (isinstance(raw_page, bool) or not isinstance(raw_page, int)):
                raise ValueError("reader_context.page must be an integer")
            rc_include_current_page = bool(reader_context.get("include_current_page", False))
            rc_pages = _normalize_reader_pages(reader_context.get("pages"))
            if "include_annotations" in reader_context and reader_context.get("include_annotations") is not None:
                rc_include_annotations = bool(reader_context.get("include_annotations"))
            rc_annotation_ids = _normalize_annotation_ids(reader_context.get("annotation_ids"))
        self._require_sandbox()

        with self._chat_turn_guard(chat_id, content) as user_ts_out:
            with self._state_lock:
                self._cancelled_chats.discard(chat_id)
            row = self.ws.db.conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
            if row is None:
                raise LookupError(f"chat not found: {chat_id}")

            ctx = prepare_turn_scope_and_model(
                self,
                chat_id,
                row,
                propose=propose,
                model=model,
                small_model=small_model,
                thinking=thinking,
                search_library=search_library,
                library_collections=library_collections,
                library_sources=library_sources,
            )
            prior_msgs = json.loads(row["messages_json"] or "[]")
            user_ts = now_iso()
            notes_chats.append_chat_message(
                self.ws,
                chat_id,
                role="user",
                content=content,
                extra={"stance": stance, "thinking": ctx.effective_thinking, "ts": user_ts},
            )
            user_ts_out.append(user_ts)

            old_sid = row["session_id"]
            sid = old_sid
            raw_ctx_state = ctx.raw_ctx_state
            pre_tools: list[dict[str, Any]] = []
            brief_state: dict[str, Any] = {"done": False, "block": "", "rec": None}
            prompt_req = TurnPromptInput(
                content=content,
                stance=stance,
                prior_msgs=prior_msgs,
                note_slug=note_slug,
                note_slugs=note_slugs,
                linked_refs=linked_refs,
                reader_context=reader_context,
                rc_include_current_page=rc_include_current_page,
                rc_pages=rc_pages,
                rc_include_annotations=rc_include_annotations,
                rc_annotation_ids=rc_annotation_ids,
                full_source=full_source,
                pre_tools=pre_tools,
                brief_state=brief_state,
            )

            for attempt in range(2):
                if attempt == 1:
                    sid = None
                    old_sid = None
                    raw_ctx_state = "{}"
                sid, created_new_session, resolved_target = ensure_chat_session(
                    self, chat_id, row, ctx, sid=sid, old_sid=old_sid
                )
                if not sid:
                    with self._state_lock:
                        was_deleted = chat_id in self._deleted_chats
                    self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": {"t": "done"}})
                    if was_deleted or self.ws.db.conn.execute("SELECT 1 FROM chats WHERE id = ?", (chat_id,)).fetchone() is None:
                        return {"id": chat_id, "deleted": True, "messages": [], "note": "chat was deleted"}
                    return notes_chats.append_chat_message(
                        self.ws,
                        chat_id,
                        role="assistant",
                        content="(stopped)",
                        model=ctx.effective_model or "",
                        extra={"tools": pre_tools, "thinking": ctx.effective_thinking, "stopped": True, "ts": now_iso()},
                    )
                prompt_pkg = build_turn_prompt(
                    self.ws,
                    chat_id=chat_id,
                    row=row,
                    ctx=ctx,
                    req=prompt_req,
                    sid=sid,
                    created_new_session=created_new_session,
                    raw_ctx_state=raw_ctx_state,
                    apply_full_source_brief=self._apply_full_source_brief,
                    format_linked=self._format_linked_context,
                )
                retry, result = self._stream_and_persist_turn(
                    chat_id,
                    ctx,
                    prompt_pkg,
                    sid=sid,
                    created_new_session=created_new_session,
                    resolved_target=resolved_target,
                    attempt=attempt,
                    content=content,
                    pre_tools=pre_tools,
                    user_ts_out=user_ts_out,
                )
                if retry:
                    continue
                assert result is not None
                return result
            raise RuntimeError("chat_turn failed after session recovery retry")

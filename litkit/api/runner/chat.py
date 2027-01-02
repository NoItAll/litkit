"""Interactive chat turn orchestration, session lifecycle, compaction, and model/thinking switching."""
from __future__ import annotations

import contextlib
import json
import queue
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from ...agent import (
    AgentDown,
    AgentHTTPError,
    estimate_messages_chars,
    extract_tools,
    extract_usage,
    is_permission_error,
    last_answer,
    latest_session_usage,
    parse_usage,
)
from ...db import require_non_manuscript
from ...model_spec import normalize_model, parse_model_spec, parse_thinking_variant
from ...models import canonical_digest, now_iso
from ...services import notes_chats, reviews, search, sources
from ...services.workspace import dump_json, safe_child
from .._scope import (
    manuscript_dossier_ids,
    resolve_grading_manuscripts,
    resolve_grading_research_scope,
    resolve_library_scope,
    resolve_scoped_review_rows,
    resolve_synth_project_scope,
)
from ..agent_app import invalidate_session_cache
from .policy import (
    RUNNER_LOGGER,
    _CHAT_PROPOSE_MCP,
    _LIVE_EVENTS,
    _MANUSCRIPT_PROPOSE_MCP,
    _SYNTH_PROPOSE_MCP,
    _chat_permissions,
    _chat_session_policy,
    merge_subagent_permission_errors,
)
from .prompt_context import (
    _build_carried_briefs_blocks,
    _build_chat_history_payload,
    _escape_chat_tags,
    _format_review_grid_hint,
    _format_tok_short,
    _normalize_annotation_ids,
    _normalize_reader_pages,
    _numbered_note,
    _xml_attr,
    append_library_scope_block,
    append_reader_annotations,
    append_source_pages,
    append_viewport_context,
    collect_turn_viz_events,
    format_linked_context,
    format_source_id_list,
)


def _parse_context_state(raw: Any, *, expected_sid: str | None = None) -> dict[str, Any]:
    if isinstance(raw, dict):
        parsed: Any = raw
    else:
        try:
            parsed = json.loads(raw or "{}")
        except (TypeError, ValueError):
            return {}
    if not isinstance(parsed, dict):
        return {}
    if expected_sid is not None and parsed.get("sid") != expected_sid:
        return {}
    return parsed


def _build_usage_record(
    raw_usage: dict[str, Any] | None,
    *,
    est_tokens: int,
    est_input: int,
    est_output: int = 0,
    model_limit: int | None,
    model: str,
    rotated: bool,
    has_brief: bool,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Assemble a normalized context-usage record (real provider usage or char-based estimate)."""
    if raw_usage is not None:
        rec: dict[str, Any] = {**raw_usage}
    else:
        rec = {
            "tokens": est_tokens,
            "input": est_input,
            "output": est_output,
            "cache_read": 0,
            "cache_write": 0,
            "estimated": True,
        }
    rec["limit"] = model_limit
    rec["model"] = model
    rec["rotated"] = rotated
    rec["has_brief"] = has_brief
    if extra:
        rec.update(extra)
    return rec


@dataclass
class _TurnContext:
    """Resolved model, scope, policy, and context-state snapshot for a single chat turn."""

    kind: str
    settings: dict[str, Any]
    row_model: str
    row_thinking: str
    effective_model: str | None
    effective_thinking: str
    chat_small_model: str | None
    scope: dict[str, Any]
    eff_propose: bool
    policy: Any
    dossier_ids: set[str]
    attachment_ids: list[str]
    selected_manuscripts: list[dict[str, Any]]
    model_cache: dict[str, Any]
    eff_search_lib: bool
    allowed_paper_ids: list[str] | None
    extra_lib_ids: list[str] | None
    allowed_col_ids: set[str] | None
    row_policy_sig: str
    raw_ctx_state: str
    carried_briefs_source: list[dict[str, Any]]


@dataclass(frozen=True)
class _TurnPromptInput:
    """Per-turn user content, reader viewport, and attached-context parameters for prompt construction."""

    content: str
    stance: str
    prior_msgs: list[dict[str, Any]]
    note_slug: str | None
    note_slugs: list[str] | None
    linked_refs: list[str] | None
    reader_context: dict[str, Any] | None
    rc_include_current_page: bool
    rc_pages: list[int]
    rc_include_annotations: bool
    rc_annotation_ids: list[str] | None
    full_source: bool
    pre_tools: list[dict[str, Any]]
    brief_state: dict[str, Any]


@dataclass(frozen=True)
class _TurnPromptPackage:
    """Framed prompt text plus updated context-delta state produced for a turn attempt."""

    framed: str
    next_ctx_state: dict[str, Any]
    next_briefs: list[dict[str, Any]]
    prev_est_chars: int
    rotation_info: dict[str, Any] | None
    resolved_notes: list[dict[str, Any]]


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
        """Resolve an OpenCode model catalog/default entry, reusing per-turn `cache` when provided."""
        target = (model_id or "").strip()
        dm: dict[str, Any] | None = None
        if not target:
            if cache is not None and "default" in cache:
                dm = cache["default"]
            else:
                try:
                    raw_dm = self.oc.default_model()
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
                catalog = self.oc.models()
            except Exception:  # noqa: BLE001
                catalog = None
            if cache is not None:
                cache["catalog"] = catalog
        for m in catalog or ():
            if isinstance(m, dict) and m.get("id") == target:
                return m
        return None

    def _resolve_default_model_id(self, *, cache: dict[str, Any] | None = None) -> str | None:
        entry = self._resolve_model_entry(None, need="id", cache=cache)
        return str(entry["id"]) if entry and entry.get("id") else None

    def _resolve_model_context_limit(
        self, model_id: str | None, *, cache: dict[str, Any] | None = None
    ) -> int | None:
        entry = self._resolve_model_entry(model_id, need="context_limit", cache=cache)
        lim = entry.get("context_limit") if entry else None
        return int(lim) if isinstance(lim, int) and not isinstance(lim, bool) and lim > 0 else None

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
        self._require_sandbox()
        with self._hold_chat_lock(chat_id):
            with self._state_lock:
                self._cancelled_chats.discard(chat_id)
            row = self.ws.db.conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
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
                sess = self.oc.session(sid)
            except AgentHTTPError as e:
                if e.code == 404:
                    raise ValueError("The OpenCode session for this chat is no longer active; send a message to start a fresh session.") from None
                raise
            if not isinstance(sess, dict):
                raise ValueError("The OpenCode session for this chat is no longer active; send a message to start a fresh session.")

            prev_ctx = _parse_context_state(row["context_state_json"] if "context_state_json" in row.keys() else None)
            prev_usage = prev_ctx.get("usage") if isinstance(prev_ctx.get("usage"), dict) else {}
            before_tokens = int(prev_usage.get("tokens") or 0)
            before_est = bool(prev_usage.get("estimated", False))

            was_deleted, was_cancelled = self._claim_active_chat_sid(chat_id, sid)
            if was_deleted:
                self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": {"t": "done"}})
                raise LookupError(f"chat not found: {chat_id}")
            if was_cancelled:
                self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": {"t": "done"}})
                raise ValueError("Compaction was stopped.")

            compaction_usage: dict[str, Any] | None = None
            summarizer_output_tokens = 0
            compaction_error = ""
            was_cancelled = False
            was_deleted = False
            q: queue.Queue[dict[str, Any]] | None = None
            try:
                self.hub.reset(sid)
                q, proceed, resp = self._run_hub_send(
                    chat_id,
                    sid,
                    lambda: self.oc.compact(sid),
                    before_send=lambda: self.bus.publish(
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
                                self.hub.stop(sid)
                            raise TimeoutError("chat compaction timed out waiting for OpenCode")
                        wait_sec = min(1.0, max(0.05, (deadline if saw_started else initial_wait_until) - now))
                        try:
                            ev = q.get(timeout=wait_sec)
                        except queue.Empty:
                            if saw_started:
                                continue
                            if time.monotonic() < initial_wait_until:
                                continue
                            active = self.hub._active_sids() if hasattr(self.hub, "_active_sids") else None
                            if active is not None and sid in active:
                                saw_started = True
                                continue
                            break
                        ev_t = ev.get("t")
                        if ev_t == "compaction":
                            phase = ev.get("phase")
                            if phase == "started":
                                saw_started = True
                                self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": ev})
                            elif phase == "ended":
                                if isinstance(ev.get("usage"), dict):
                                    compaction_usage = ev["usage"]
                                self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": ev})
                                break
                            elif phase == "failed":
                                compaction_error = str(ev.get("message") or "Compaction failed")
                                self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": ev})
                                break
                        elif ev_t == "status":
                            if ev.get("status") in ("busy", "compacting", "thinking"):
                                saw_started = True
                            self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": ev})
                        elif ev_t == "usage":
                            out_toks = int(ev.get("output") or 0)
                            if out_toks > 0:
                                summarizer_output_tokens = out_toks
                        elif ev_t == "error" and not ev.get("sub"):
                            compaction_error = str(ev.get("message") or "Compaction failed")
                            self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": ev})
                        elif ev_t == "idle":
                            break
            finally:
                was_deleted, was_cancelled = self._release_active_chat_sid(chat_id, sid)
                if q is not None:
                    self.hub.unlisten(sid, q)
                self.bus.publish({"t": "chat_event", "chat_id": chat_id, "event": {"t": "done"}})

            if was_deleted or self.ws.db.conn.execute("SELECT 1 FROM chats WHERE id = ?", (chat_id,)).fetchone() is None:
                raise LookupError(f"chat not found: {chat_id}")
            if was_cancelled:
                raise ValueError("Compaction was stopped.")
            if compaction_error:
                raise AgentHTTPError("POST", f"/api/session/{sid}/compact", 502, json.dumps({"message": compaction_error}))

            oc_msgs: list[dict[str, Any]] = []
            with contextlib.suppress(Exception):
                oc_msgs = self.oc.messages(sid, limit=40) or []
            if compaction_usage is None:
                compaction_usage = latest_session_usage(oc_msgs)

            est_chars = estimate_messages_chars(oc_msgs)
            eff_model = (row["model"] or "").strip() or (self.get_settings().get("default_model") or "").strip() or None
            model_limit = self._resolve_model_context_limit(eff_model) or (
                int(prev_usage["limit"]) if isinstance(prev_usage.get("limit"), int) and prev_usage["limit"] > 0 else None
            )
            ts = now_iso()
            after_est_toks = max(1, round(est_chars / 4)) if est_chars > 0 else summarizer_output_tokens
            usage_rec = _build_usage_record(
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
            with self.ws.db.transaction(actor="human", record_revision=False) as tx:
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
                self.ws,
                chat_id,
                role="notice",
                content=notice,
                extra={"compacted": True, "ts": ts},
            )

    def _resolve_model_thinking(
        self, effective_model: str | None, requested: str, *, cache: dict[str, Any] | None = None
    ) -> str:
        """Validate requested thinking variant against the effective model's advertised variants when available."""
        clean = parse_thinking_variant(requested)
        if not clean:
            return ""
        entry = self._resolve_model_entry(effective_model, need="variants", cache=cache)
        if entry is None:
            return clean
        variants = entry.get("variants") or []
        return clean if clean in variants else ""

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

    def _prepare_turn_scope_and_model(
        self,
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
    ) -> _TurnContext:
        """Resolve effective model, thinking variant, persisted scope updates, and library/dossier policy."""
        kind = row["kind"]
        if kind == "reader" and row["source_id"]:
            require_non_manuscript(self.ws.db.conn, row["source_id"], what="reader chat")

        settings = self.get_settings()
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
        effective_thinking = self._resolve_model_thinking(effective_model, requested_thinking, cache=model_cache)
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
                with self.ws.db.transaction(actor="human", record_revision=False) as tx:
                    tx.update_row("chats", {"id": chat_id}, {"scope_json": dump_json(scope), "updated_at": now_iso()})
        elif kind == "synth":
            scope = resolve_synth_project_scope(self.ws, scope, row["project_id"])

        eff_propose = False if kind == "grading" else bool(propose)
        policy = _chat_session_policy(kind, propose=eff_propose)
        selected_manuscripts: list[dict[str, Any]] = []
        if kind == "grading":
            selected_manuscripts, dossier_ids = resolve_grading_manuscripts(self.ws, scope)
            root_ms_ids = {str(m["id"]) for m in selected_manuscripts}
            attachment_ids = sorted(dossier_ids - root_ms_ids)
            lib = resolve_grading_research_scope(self.ws, scope)
            eff_search_lib = lib.search_library
            allowed_paper_ids = lib.allowed_paper_ids
            extra_lib_ids = lib.extra_paper_ids
            allowed_col_ids = lib.allowed_collection_ids
        else:
            dossier_ids = manuscript_dossier_ids(self.ws, row["source_id"]) if kind == "manuscript" else set()
            attachment_ids = sorted(dossier_ids - {str(row["source_id"])}) if row["source_id"] else sorted(dossier_ids)
            if kind == "synth":
                eff_search_lib, allowed_paper_ids, extra_lib_ids, allowed_col_ids = True, None, None, None
            else:
                lib = resolve_library_scope(self.ws, row["source_id"], scope, include_own=(kind == "reader"))
                eff_search_lib = lib.search_library
                allowed_paper_ids = lib.allowed_paper_ids
                extra_lib_ids = lib.extra_paper_ids
                allowed_col_ids = lib.allowed_collection_ids

        raw_ctx_state = (row["context_state_json"] or "{}") if "context_state_json" in row.keys() else "{}"
        saved_ctx_root = _parse_context_state(raw_ctx_state)
        carried_briefs_source = [b for b in (saved_ctx_root.get("briefs") or []) if isinstance(b, dict)]
        return _TurnContext(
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

    def _ensure_chat_session(
        self,
        chat_id: str,
        row: Any,
        ctx: _TurnContext,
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
            with self._state_lock:
                in_mem_policy = self._chat_policy.get(chat_id)
            if in_mem_policy is not None:
                if in_mem_policy != policy_sig:
                    sid = None
            elif row_policy_sig:
                if row_policy_sig != policy_sig:
                    sid = None
                else:
                    try:
                        sess = self.oc.session(sid)
                    except Exception:  # noqa: BLE001
                        sid = None
                    else:
                        if sess is None:
                            sid = None
                        elif isinstance(sess, dict):
                            sess_ag = sess.get("agent")
                            perms = sess.get("permissions")
                            use_agent_perms = bool(getattr(policy, "use_agent_permissions", False))
                            if use_agent_perms:
                                perms_ok = (sess_ag == agent_name) and (perms in (None, []))
                            elif sess_ag != agent_name or not isinstance(perms, list):
                                perms_ok = False
                            else:
                                prop_actions = {f"litkit_{t}" for t in (*_CHAT_PROPOSE_MCP, *_SYNTH_PROPOSE_MCP, *_MANUSCRIPT_PROPOSE_MCP)}
                                has_prop = any(
                                    isinstance(r, dict) and r.get("effect") == "allow" and r.get("action") in prop_actions
                                    for r in perms
                                )
                                perms_ok = has_prop == policy.session_propose
                            if not perms_ok:
                                sid = None
                            else:
                                with self._state_lock:
                                    if chat_id not in self._chat_model and "model" in sess:
                                        norm_m = normalize_model(sess.get("model"))
                                        self._chat_model[chat_id] = norm_m["id"] if norm_m else None
                                    if chat_id not in self._chat_thinking and "variant" in sess:
                                        raw_var = sess.get("variant")
                                        try:
                                            self._chat_thinking[chat_id] = parse_thinking_variant(raw_var) if isinstance(raw_var, str) else ""
                                        except ValueError:
                                            self._chat_thinking[chat_id] = ""
            else:
                sid = None

        resolved_target = effective_model
        if sid:
            with self._state_lock:
                last_session_model = self._chat_model.get(chat_id, row_model or None)
                last_session_thinking = self._chat_thinking.get(chat_id, row_thinking)
            if effective_model is None and last_session_model is not None:
                resolved_target = self._resolve_default_model_id(cache=ctx.model_cache)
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
                            self.oc.switch_model(sid, resolved_target, variant=effective_thinking)
                        else:
                            self.oc.switch_model(sid, resolved_target)
                    except AgentHTTPError as e:
                        if e.code in (403, 404):
                            with self._state_lock:
                                self._chat_policy.pop(chat_id, None)
                                self._chat_model.pop(chat_id, None)
                                self._chat_thinking.pop(chat_id, None)
                            sid = None
                        else:
                            raise
                    else:
                        invalidate_session_cache(sid)
                        if self._is_chat_stopped(chat_id):
                            return "", False, resolved_target
                        with self._state_lock:
                            self._chat_model[chat_id] = resolved_target
                            self._chat_thinking[chat_id] = effective_thinking
                        with self.ws.db.transaction(actor="human", record_revision=False) as tx:
                            tx.update_row("chats", {"id": chat_id}, {"model": effective_model or "", "thinking": effective_thinking, "updated_at": now_iso()})
                elif not model_changed and effective_thinking:
                    invalidate_session_cache(sid)
                    with self._state_lock:
                        self._chat_thinking[chat_id] = effective_thinking
                    with self.ws.db.transaction(actor="human", record_revision=False) as tx:
                        tx.update_row("chats", {"id": chat_id}, {"thinking": effective_thinking, "updated_at": now_iso()})
                else:
                    sid = None
            elif effective_model != (row_model or None) or effective_thinking != row_thinking:
                with self.ws.db.transaction(actor="human", record_revision=False) as tx:
                    tx.update_row("chats", {"id": chat_id}, {"model": effective_model or "", "thinking": effective_thinking, "updated_at": now_iso()})

        created_new_session = False
        if not sid:
            created_new_session = True
            if old_sid:
                invalidate_session_cache(old_sid)
                with contextlib.suppress(Exception):
                    self.hub.stop(old_sid)
                self.hub.forget(old_sid)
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
            sid = self.oc.create_session(row["title"] or f"{kind} chat", **create_kw)
            if self._is_chat_stopped(chat_id):
                invalidate_session_cache(sid)
                with contextlib.suppress(Exception):
                    self.hub.stop(sid)
                self.hub.forget(sid)
                return "", created_new_session, resolved_target
            with self._state_lock:
                self._chat_policy[chat_id] = policy_sig
                self._chat_model[chat_id] = effective_model
                self._chat_thinking[chat_id] = effective_thinking
            updates: dict[str, Any] = {
                "session_id": sid,
                "model": effective_model or "",
                "thinking": effective_thinking,
                "session_policy_sig": policy_sig,
                "context_state_json": dump_json({"briefs": carried_briefs_source}) if carried_briefs_source else "{}",
                "updated_at": now_iso(),
            }
            with self.ws.db.transaction(actor="human", record_revision=False) as tx:
                tx.update_row("chats", {"id": chat_id}, updates)
        else:
            with self._state_lock:
                self._chat_policy[chat_id] = policy_sig
                if chat_id not in self._chat_model:
                    self._chat_model[chat_id] = resolved_target
                self._chat_thinking[chat_id] = effective_thinking

        return sid, created_new_session, resolved_target

    def _build_turn_prompt(
        self,
        chat_id: str,
        row: Any,
        ctx: _TurnContext,
        req: _TurnPromptInput,
        *,
        sid: str,
        created_new_session: bool,
        raw_ctx_state: str,
    ) -> _TurnPromptPackage:
        """Construct hash-deduplicated delta context blocks and the framed prompt for a chat turn."""
        kind = ctx.kind
        scope = ctx.scope
        eff_search_lib = ctx.eff_search_lib
        allowed_paper_ids = ctx.allowed_paper_ids
        extra_lib_ids = ctx.extra_lib_ids
        allowed_col_ids = ctx.allowed_col_ids
        eff_propose = ctx.eff_propose
        carried_briefs_source = ctx.carried_briefs_source
        content = req.content
        stance = req.stance
        prior_msgs = req.prior_msgs
        note_slug = req.note_slug
        note_slugs = req.note_slugs
        linked_refs = req.linked_refs
        reader_context = req.reader_context
        rc_include_current_page = req.rc_include_current_page
        rc_pages = req.rc_pages
        rc_include_annotations = req.rc_include_annotations
        rc_annotation_ids = req.rc_annotation_ids
        full_source = req.full_source
        pre_tools = req.pre_tools
        brief_state = req.brief_state

        prev_ctx = _parse_context_state(raw_ctx_state, expected_sid=sid)
        prev_hashes: dict[str, str] = dict(prev_ctx.get("hashes") or {})
        prev_note_slugs: dict[str, str] = dict(prev_ctx.get("note_slugs") or {})
        prev_page_keys: dict[str, dict[str, Any]] = dict(prev_ctx.get("page_keys") or {})
        prev_viewport: dict[str, Any] = dict(prev_ctx.get("viewport") or {})
        prev_stance: str = str(prev_ctx.get("stance") or "discuss")
        prev_propose: bool | None = prev_ctx.get("propose") if isinstance(prev_ctx.get("propose"), bool) else None
        prev_est_chars: int = 0 if created_new_session else int(prev_ctx.get("est_chars") or 0)
        next_hashes: dict[str, str] = dict(prev_hashes)
        next_page_keys: dict[str, dict[str, Any]] = {}
        next_viewport: dict[str, Any] = dict(prev_viewport)
        next_briefs: list[dict[str, Any]] = list(
            prev_ctx.get("briefs") if isinstance(prev_ctx.get("briefs"), list) else carried_briefs_source
        )
        fresh_brief_source_ids: set[str] = set()

        blocks: list[str] = []
        if kind in ("reader", "manuscript") and row["source_id"]:
            src = sources.get_source(self.ws, row["source_id"])
            if kind == "reader":
                dossier_docs = [src]
                static_lines = [
                    f"source_id={_xml_attr(src['id'])} slug={_xml_attr(src['slug'])} title={_xml_attr(src['title'])}",
                    f"library_search={'on' if eff_search_lib else 'off (this paper only)'}",
                ]
                ctx_tag, ctx_hash_key = "reader-context", "reader_ctx"
                empty_lbl = "(0 matching library papers — active paper only)"
                disabled_lbl = "disabled (active paper only)"
            else:
                att_rows = sorted(
                    sources.list_sources(self.ws, kind="manuscript", parent_source_id=src["id"]),
                    key=lambda a: str(a["id"]),
                )
                dossier_docs = [src, *att_rows]
                static_lines = [
                    f"dossier_source_id={_xml_attr(src['id'])} slug={_xml_attr(src['slug'])} title={_xml_attr(src['title'])} has_body={src['has_body']}",
                ]
                with contextlib.suppress(LookupError):
                    ev = reviews.get_evaluation(self.ws, src["id"])["evaluation"]
                    static_lines.append(f"evaluation_id={_xml_attr(ev['id'])} doc_type={_xml_attr(ev.get('doc_type', 'manuscript'))}")
                if att_rows:
                    static_lines.append("attachments:")
                    static_lines.extend(
                        f"- source_id={_xml_attr(att['id'])} slug={_xml_attr(att['slug'])} kind={_xml_attr(att.get('resource_kind') or 'transcript')} title={_xml_attr(att['title'])}"
                        for att in att_rows
                    )
                static_lines.append(f"library_search={'on' if eff_search_lib else 'off (this dossier and attachments only)'}")
                ctx_tag, ctx_hash_key = "manuscript-context", "manuscript_ctx"
                empty_lbl = "(0 matching library papers)"
                disabled_lbl = "disabled (dossier and attachments only)"
            doc_ids = [str(d["id"]) for d in dossier_docs]
            slug_by_id = {str(d["id"]): str(d["slug"]) for d in dossier_docs}
            vp_page, vp_sid, next_viewport = append_viewport_context(
                tag=ctx_tag,
                hash_key=ctx_hash_key,
                static_lines=static_lines,
                reader_context=reader_context,
                prev_hashes=prev_hashes,
                next_hashes=next_hashes,
                prev_viewport=prev_viewport,
                blocks=blocks,
                include_source_id=(kind == "manuscript"),
            )
            append_reader_annotations(
                self.ws,
                source_ids=doc_ids,
                primary_source_id=src["id"],
                slug_by_id=slug_by_id,
                include_annotations=rc_include_annotations,
                annotation_ids=rc_annotation_ids,
                prev_hashes=prev_hashes,
                next_hashes=next_hashes,
                blocks=blocks,
            )
            active_doc = next((d for d in dossier_docs if str(d["id"]) == vp_sid), src) if kind == "manuscript" else src
            append_source_pages(
                self.ws,
                doc_src=active_doc,
                include_current_page=rc_include_current_page,
                current_page=vp_page,
                requested_pages=rc_pages,
                prev_hashes=prev_hashes,
                next_hashes=next_hashes,
                prev_page_keys=prev_page_keys,
                next_page_keys=next_page_keys,
                blocks=blocks,
            )
            append_library_scope_block(
                self.ws,
                eff_search_lib=eff_search_lib,
                extra_lib_ids=extra_lib_ids,
                empty_label=empty_lbl,
                disabled_label=disabled_lbl,
                prev_hashes=prev_hashes,
                next_hashes=next_hashes,
                blocks=blocks,
            )
            if full_source:
                if kind == "manuscript":
                    def _has_raw(doc_row: dict[str, Any]) -> bool:
                        rp = safe_child(self.ws.source_dir(doc_row["id"], doc_row["kind"]), "raw.md")
                        return rp.is_file() and rp.stat().st_size > 0

                    brief_src = next((d for d in dossier_docs if str(d["id"]) == vp_sid and _has_raw(d)), None) or next(
                        (d for d in dossier_docs if _has_raw(d)), src
                    )
                else:
                    brief_src = src
                next_briefs = self._apply_full_source_brief(
                    brief_state=brief_state,
                    chat_id=chat_id,
                    brief_src=brief_src,
                    question=content,
                    prior_msgs=prior_msgs,
                    settings=ctx.settings,
                    effective_model=ctx.effective_model,
                    small_model_override=ctx.chat_small_model,
                    pre_tools=pre_tools,
                    blocks=blocks,
                    fresh_brief_source_ids=fresh_brief_source_ids,
                    next_briefs=next_briefs,
                )
        elif kind == "synth":
            sids = search.resolve_scope(self.ws, scope)
            if sids is None:
                scope_txt = "all non-manuscript sources"
            elif not sids:
                scope_txt = "(empty scope — 0 matching sources)"
            else:
                scope_txt = format_source_id_list(self.ws, sids)
            scope_lines = [f"scope_in={scope_txt}"]
            if row["project_id"]:
                scope_lines.append(f"project_id={_xml_attr(row['project_id'])}")
            raw_rev_refs: list[str] = []
            if isinstance(scope, dict):
                rv_single = scope.get("review")
                if isinstance(rv_single, str) and rv_single.strip():
                    raw_rev_refs.append(rv_single.strip())
                rv_many = scope.get("reviews")
                if isinstance(rv_many, list):
                    for rv in rv_many:
                        if isinstance(rv, str) and rv.strip():
                            raw_rev_refs.append(rv.strip())
            seen_rev_ids: set[str] = set()
            for rv_ref in raw_rev_refs:
                rrow = self.ws.db.conn.execute(
                    "SELECT id, slug, title FROM reviews WHERE kind = 'review' AND (id = ? OR slug = ?)",
                    (rv_ref, rv_ref),
                ).fetchone()
                if rrow is not None and rrow["id"] not in seen_rev_ids:
                    seen_rev_ids.add(rrow["id"])
                    scope_lines.append(
                        _format_review_grid_hint(
                            str(rrow["slug"] or ""),
                            review_id=str(rrow["id"] or ""),
                            title=str(rrow["title"] or ""),
                            include_write_hint=True,
                        )
                    )
            scope_block = "\n".join(scope_lines)
            scope_hash = canonical_digest(scope_block)
            if scope_hash != prev_hashes.get("ask_scope"):
                blocks.append(f"<ask-scope>\n{scope_block}\n</ask-scope>")
                next_hashes["ask_scope"] = scope_hash
        elif kind == "grading":
            selected_manuscripts = ctx.selected_manuscripts
            cmp_lines = ["mode=read-only cross-manuscript & research comparison chat"]
            if selected_manuscripts:
                cmp_lines.append("manuscripts:")
                for ms in selected_manuscripts:
                    ms_id = str(ms["id"])
                    ms_src = sources.get_source(self.ws, ms_id)
                    ev: dict[str, Any] = {}
                    with contextlib.suppress(LookupError):
                        ev = reviews.get_evaluation(self.ws, ms_id).get("evaluation") or {}
                    bits = [
                        f"source_id={_xml_attr(ms_src['id'])}",
                        f"slug={_xml_attr(ms_src['slug'])}",
                        f"title={_xml_attr(ms_src['title'])}",
                        f"doc_type={_xml_attr(str(ev.get('doc_type') or 'manuscript'))}",
                    ]
                    if ev.get("draft_label"):
                        bits.append(f"draft_label={_xml_attr(str(ev['draft_label']))}")
                    if ev.get("id"):
                        bits.append(f"evaluation_id={_xml_attr(str(ev['id']))}")
                    bits.append(f"has_body={ms_src['has_body']}")
                    if ev.get("overall_grade"):
                        bits.append(f"overall_grade={_xml_attr(str(ev['overall_grade']))}")
                    cmp_lines.append("- " + " ".join(bits))
                    att_rows = sorted(
                        sources.list_sources(self.ws, kind="manuscript", parent_source_id=ms_id),
                        key=lambda a: str(a["id"]),
                    )
                    for att in att_rows:
                        cmp_lines.append(
                            f"  - attachment source_id={_xml_attr(att['id'])} slug={_xml_attr(att['slug'])} "
                            f"kind={_xml_attr(att.get('resource_kind') or 'transcript')} title={_xml_attr(att['title'])}"
                        )
            else:
                cmp_lines.append("manuscripts=(none selected — ask the user to select manuscripts in + Scope)")
            if not eff_search_lib:
                cmp_lines.append("research_sources=(none selected — ask the user to select research sources in + Scope)")
            elif allowed_paper_ids is None:
                cmp_lines.append("research_sources=all non-manuscript research sources")
            elif not allowed_paper_ids:
                cmp_lines.append("research_sources=(empty research scope — 0 matching sources)")
            else:
                cmp_lines.append(f"research_sources={format_source_id_list(self.ws, allowed_paper_ids)}")
            for rrow in resolve_scoped_review_rows(self.ws, scope if isinstance(scope, dict) else {}):
                rslug = str(rrow["slug"] or "")
                cmp_lines.append(
                    f'review={_xml_attr(rslug)} (id={_xml_attr(str(rrow["id"] or ""))}, title="{_xml_attr(str(rrow["title"] or ""))}")'
                )
                cmp_lines.append(_format_review_grid_hint(rslug, include_write_hint=False))
            cmp_block = "\n".join(cmp_lines)
            cmp_hash = canonical_digest(cmp_block)
            if cmp_hash != prev_hashes.get("grading_cmp_ctx"):
                blocks.append(f"<grading-comparison-context>\n{cmp_block}\n</grading-comparison-context>")
                next_hashes["grading_cmp_ctx"] = cmp_hash

        note_refs: list[str] = []
        if kind != "manuscript":
            if note_slug:
                note_refs.append(note_slug)
            for ns in note_slugs or []:
                if ns:
                    note_refs.append(ns)
            if row["note_id"]:
                note_refs.append(row["note_id"])
            if isinstance(scope, dict):
                for nid in scope.get("note_ids") or []:
                    if nid:
                        note_refs.append(str(nid))
        note_scope = "grading" if kind == "grading" else "research"
        can_read_note = kind != "grading"
        resolved_notes: list[dict[str, Any]] = []
        seen_nids: set[str] = set()
        for nref in note_refs:
            try:
                note = notes_chats.get_note(self.ws, nref, scope=note_scope)
            except LookupError:
                continue
            if note["id"] not in seen_nids:
                seen_nids.add(note["id"])
                resolved_notes.append(note)
        next_note_slugs: dict[str, str] = {}
        scope_attr = ' scope="grading"' if kind == "grading" else ""
        if resolved_notes:
            primary = resolved_notes[0]
            extras = sorted(resolved_notes[1:], key=lambda n: str(n["id"]))
            p_key = f"note:{primary['id']}"
            p_owner = str(primary.get("owner") or "human")
            p_ev = bool(primary.get("include_in_evidence")) if kind != "grading" else False
            p_hash = canonical_digest({
                "role": "primary", "slug": primary["slug"], "title": primary["title"],
                "body_md": primary["body_md"], "owner": p_owner, "include_in_evidence": p_ev, "scope": note_scope,
            })
            next_note_slugs[primary["id"]] = primary["slug"]
            if p_hash != prev_hashes.get(p_key):
                blocks.append(
                    f'<current-note slug="{_xml_attr(primary["slug"])}"{scope_attr} owner="{_xml_attr(p_owner)}" evidence="{"true" if p_ev else "false"}">\n'
                    f'{_escape_chat_tags(_numbered_note(primary["body_md"], 8000, can_read_note=can_read_note))}\n'
                    "</current-note>"
                )
                next_hashes[p_key] = p_hash
            if extras:
                extra_parts: list[str] = []
                omitted_extras = 0
                remaining_budget = 12000
                for n in extras:
                    n_key = f"note:{n['id']}"
                    n_owner = str(n.get("owner") or "human")
                    n_ev = bool(n.get("include_in_evidence")) if kind != "grading" else False
                    n_hash = canonical_digest({
                        "role": "extra", "slug": n["slug"], "title": n["title"],
                        "body_md": n["body_md"], "owner": n_owner, "include_in_evidence": n_ev, "scope": note_scope,
                    })
                    next_note_slugs[n["id"]] = n["slug"]
                    if n_hash != prev_hashes.get(n_key):
                        if remaining_budget > 0:
                            cap = min(4000, remaining_budget)
                            numbered = _numbered_note(n["body_md"], cap, can_read_note=can_read_note)
                            remaining_budget -= len(numbered)
                            extra_parts.append(
                                f'<note slug="{_xml_attr(n["slug"])}" title="{_xml_attr(n["title"])}"{scope_attr} owner="{_xml_attr(n_owner)}" evidence="{"true" if n_ev else "false"}">\n'
                                f"{_escape_chat_tags(numbered)}\n"
                                "</note>"
                            )
                            next_hashes[n_key] = n_hash
                        else:
                            omitted_extras += 1
                if omitted_extras:
                    omit_tail = "; read them with note_read" if can_read_note else ""
                    extra_parts.append(
                        f"[cut: {omitted_extras} additional attached note(s) omitted due to size budget{omit_tail}]"
                    )
                if extra_parts:
                    blocks.append("<attached-notes>\n" + "\n\n".join(extra_parts) + "\n</attached-notes>")
        for old_nid in sorted(set(prev_note_slugs) - set(next_note_slugs)):
            blocks.append(f'<detached-note slug="{_xml_attr(prev_note_slugs[old_nid])}"/>')
            next_hashes.pop(f"note:{old_nid}", None)

        raw_linked: list[str] = []
        if isinstance(scope, dict):
            for lr in scope.get("linked_refs") or []:
                if lr:
                    raw_linked.append(str(lr))
        for lr in linked_refs or []:
            if lr:
                raw_linked.append(str(lr))
        allowed_paper_set = set(allowed_paper_ids) if allowed_paper_ids is not None else None
        dossier_id_set = ctx.dossier_ids if kind in ("manuscript", "grading") else None
        if raw_linked:
            ctx_text = self._format_linked_context(
                raw_linked,
                skip_note_ids=seen_nids,
                chat_kind=kind,
                chat_id=chat_id,
                allowed_paper_ids=allowed_paper_set,
                allowed_note_ids=set() if kind in ("manuscript", "grading") else seen_nids,
                allowed_collection_ids=allowed_col_ids if allowed_paper_set is not None else None,
                dossier_ids=dossier_id_set,
            )
            if ctx_text:
                linked_hash = canonical_digest(ctx_text)
                if linked_hash != prev_hashes.get("linked_ctx"):
                    blocks.append(f"<attached-context>\n{ctx_text}\n</attached-context>")
                    next_hashes["linked_ctx"] = linked_hash
            elif "linked_ctx" in prev_hashes:
                blocks.append("<detached-context/>")
                next_hashes.pop("linked_ctx", None)
        elif "linked_ctx" in prev_hashes:
            blocks.append("<detached-context/>")
            next_hashes.pop("linked_ctx", None)

        if prev_propose is None or eff_propose != prev_propose:
            if kind == "grading":
                blocks.append(
                    '<propose-mode enabled="off">Read-only comparison mode: do not call note/annotation/evaluation write tools; present grounded comparisons with verbatim quotes and exact locators so the user can save insights to their grading notes. (Invoking the `visualizer` subagent to create or refine segregated grading figures is allowed.)</propose-mode>'
                )
            else:
                opt_name = "Allow annotations & review notes" if kind == "manuscript" else "Allow proposals"
                if eff_propose:
                    blocks.append(
                        f'<propose-mode enabled="on">{opt_name} is ON: you may record grounded writes when explicitly requested by the user.</propose-mode>'
                    )
                else:
                    viz_note = " (Invoking the `visualizer` subagent to create or refine figures is still allowed.)"
                    blocks.append(
                        f'<propose-mode enabled="off">Read-only mode ({opt_name} is OFF): do not call knowledge/note/annotation write tools; if the user asks to save/annotate/propose, tell them to enable {opt_name} in chat options.{viz_note}</propose-mode>'
                    )

        prompt_content = content
        viz_cmd_match = re.match(r"^/viz(?:\s+(.*))?$", content.strip(), re.I | re.S) if kind in ("synth", "reader", "manuscript", "grading") else None
        if viz_cmd_match is not None:
            viz_goal = (viz_cmd_match.group(1) or "").strip()
            if kind == "manuscript":
                blocks.append(
                    "<viz-request>The user explicitly invoked /viz. Gather all relevant grounded evidence from the active dossier, "
                    "its attachments (and <library-scope> only if enabled), exact locators/numbers, and any linked viz:<slug> to refine, "
                    "then invoke the `visualizer` subagent to create or patch the figure (passing the dossier source_id). "
                    "This does not require Allow annotations & review notes.</viz-request>"
                )
            elif kind == "grading":
                blocks.append(
                    "<viz-request>The user explicitly invoked /viz. Gather all relevant grounded evidence from the selected manuscript dossiers "
                    "(and any selected Research sources, reviews, or attached grading notes), exact locators/numbers, and any linked viz:<slug> to refine, "
                    "then invoke the `visualizer` subagent to create or patch the figure (segregated in grading scope; omit collection_id).</viz-request>"
                )
            else:
                blocks.append(
                    "<viz-request>The user explicitly invoked /viz. Gather all relevant grounded evidence "
                    "(papers, notes, collections, knowledge items, exact citation IDs, verbatim numbers, and any linked viz:<slug> to refine) "
                    "and invoke the `visualizer` subagent to create or patch the figure. This does not require Allow proposals.</viz-request>"
                )
            prompt_content = viz_goal or "Create an interactive visualization for the current context."

        if stance != prev_stance:
            if stance != "discuss":
                instr = notes_chats.SPARRING_STANCES[stance]["instruction"]
                blocks.append(f'<spar-stance mode="{_xml_attr(stance)}">\n{instr}\n</spar-stance>')
            else:
                blocks.append('<spar-stance mode="discuss">Return to normal balanced discussion mode.</spar-stance>')

        rotation_info: dict[str, Any] | None = None
        if created_new_session and prior_msgs:
            hist_block, kept_msgs, total_msgs = _build_chat_history_payload(prior_msgs)
            carried_brief_blocks = _build_carried_briefs_blocks(
                carried_briefs_source,
                skip_source_ids=fresh_brief_source_ids,
            )
            if carried_brief_blocks:
                blocks.extend(carried_brief_blocks)
            if hist_block:
                blocks.append(hist_block)
            if kept_msgs > 0 or carried_brief_blocks:
                rotation_info = {
                    "carried": kept_msgs,
                    "total": total_msgs,
                    "has_brief": bool(carried_brief_blocks),
                }

        next_ctx_state: dict[str, Any] = {
            "sid": sid,
            "hashes": next_hashes,
            "note_slugs": next_note_slugs,
            "page_keys": next_page_keys,
            "viewport": next_viewport,
            "stance": stance,
            "propose": eff_propose,
            "briefs": next_briefs,
        }
        blocks.append(prompt_content)
        return _TurnPromptPackage(
            framed="\n\n".join(blocks),
            next_ctx_state=next_ctx_state,
            next_briefs=next_briefs,
            prev_est_chars=prev_est_chars,
            rotation_info=rotation_info,
            resolved_notes=resolved_notes,
        )

    def _stream_and_persist_turn(
        self,
        chat_id: str,
        ctx: _TurnContext,
        prompt_pkg: _TurnPromptPackage,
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
                        e.code, chat_id, sid,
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
            usage_rec = _build_usage_record(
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

            ctx = self._prepare_turn_scope_and_model(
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
            prompt_req = _TurnPromptInput(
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
                sid, created_new_session, resolved_target = self._ensure_chat_session(
                    chat_id, row, ctx, sid=sid, old_sid=old_sid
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
                prompt_pkg = self._build_turn_prompt(
                    chat_id,
                    row,
                    ctx,
                    prompt_req,
                    sid=sid,
                    created_new_session=created_new_session,
                    raw_ctx_state=raw_ctx_state,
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

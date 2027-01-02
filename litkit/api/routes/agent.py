"""Interactive chat threads, live agent status, permissions/questions, and background job routes."""
from __future__ import annotations

import asyncio
import json
import re
from typing import Any, Literal

from fastapi import APIRouter, Query
from pydantic import Field, field_validator, model_validator

from ...agent import validate_dismiss_message
from ...db.revisions import session_tree
from ...model_spec import parse_model_spec
from ...models import StrictModel
from ...services import notes_chats, reviews
from .._scope import parse_verify_manuscript_ref
from ..runner.policy import is_grading_verify_job
from ._shared import HumanAppContext, guard_undo_active_sessions

_JOB_TEXT_BAD_RE = re.compile(r"[`!$@\x00-\x1f\x7f]")
_MAX_QUESTION_ANSWER_CHARS = 2000
_MAX_REPLY_MSG_CHARS = 1000
_QUESTION_KEY_RE = re.compile(r"^q[0-9]{1,2}\Z")


class ChatCreateBody(StrictModel):
    kind: Literal["reader", "synth", "manuscript", "grading"]
    title: str = ""
    source_id: str | None = None
    project_id: str | None = None
    scope: dict[str, Any] | None = None
    note_id: str | None = None
    model: str = ""
    thinking: str = ""


class ChatUpdateBody(StrictModel):
    title: str | None = None
    model: str | None = None
    thinking: str | None = None
    project_id: str | None = None
    clear_project: bool = False
    scope: dict[str, Any] | None = None
    note_id: str | None = None
    clear_note: bool = False


class JobStartBody(StrictModel):
    cmd: Literal["read", "code", "propose", "verify", "query", "discuss", "brainstorm", "criticize", "counterfactual", "devil", "inbox", "lint"]
    text: str = ""
    model: str | None = None

    @field_validator("text")
    @classmethod
    def _valid_text(cls, v: str) -> str:
        if len(v) > 2000:
            raise ValueError("job text cannot exceed 2000 characters")
        if _JOB_TEXT_BAD_RE.search(v):
            raise ValueError("job text contains disallowed characters")
        return v

    @model_validator(mode="after")
    def _valid_cmd_text_limit(self) -> JobStartBody:
        if self.cmd != "read" and len(self.text) > 500:
            raise ValueError("job text cannot exceed 500 characters for non-read commands")
        return self


class PermissionReplyBody(StrictModel):
    decision: Literal["once", "reject"]
    message: str | None = None

    @field_validator("message")
    @classmethod
    def _valid_message(cls, v: str | None) -> str | None:
        if v is not None and len(v) > _MAX_REPLY_MSG_CHARS:
            raise ValueError(f"permission reply message cannot exceed {_MAX_REPLY_MSG_CHARS} characters")
        return v


class QuestionReplyBody(StrictModel):
    answer: dict[str, Any] | None = None
    message: str = ""

    @field_validator("answer")
    @classmethod
    def _valid_answer(cls, v: dict[str, Any] | None) -> dict[str, Any] | None:
        if v is None:
            return None
        if len(v) > 20:
            raise ValueError("at most 20 question answers may be submitted at once")
        for k, val in v.items():
            if not isinstance(k, str) or not _QUESTION_KEY_RE.fullmatch(k):
                raise ValueError(f"invalid question key: {k!r}")
            texts = val if isinstance(val, list) else [val]
            if len(texts) > 50:
                raise ValueError("at most 50 values per question answer")
            for t in texts:
                if not isinstance(t, str):
                    raise ValueError("question answers must be strings")
                if len(t) > _MAX_QUESTION_ANSWER_CHARS:
                    raise ValueError(f"Each answer can be at most {_MAX_QUESTION_ANSWER_CHARS:,} characters.")
        return v

    @field_validator("message")
    @classmethod
    def _valid_message(cls, v: str) -> str:
        return validate_dismiss_message(v)


class ReaderContextBody(StrictModel):
    source_id: str | None = None
    page: int | None = None
    section: str = ""
    selection: str = ""
    include_current_page: bool = False
    pages: list[int] = Field(default_factory=list)
    include_annotations: bool = True
    annotation_ids: list[str] | None = None


class ChatUndoMessageBody(StrictModel):
    expected_ts: str | None = None
    expected_session_id: str | None = None


class ChatTurnBody(StrictModel):
    content: str
    propose: bool = False
    model: str | None = None
    small_model: str | None = None
    thinking: str | None = None
    note_slug: str | None = None
    note_slugs: list[str] | None = None
    linked_refs: list[str] | None = None
    stance: str = "discuss"
    reader_context: ReaderContextBody | None = None
    full_source: bool = False
    search_library: bool | None = None
    library_collections: list[str] | None = None
    library_sources: list[str] | None = None


def build_router(ctx: HumanAppContext) -> APIRouter:
    router = APIRouter()
    ws, runner = ctx.ws, ctx.runner

    @router.get("/api/chats")
    def api_list_chats(
        kind: str | None = None,
        project_id: str | None = None,
        source_id: str | None = None,
        has_session: bool = Query(False),
        limit: int | None = Query(None, ge=1, le=500),
        offset: int = Query(0, ge=0),
    ) -> list[dict[str, Any]]:
        clauses, params = [], []
        if kind:
            clauses.append("kind = ?")
            params.append(kind)
        if project_id:
            clauses.append("project_id = ?")
            params.append(project_id)
        if source_id:
            srow = ws.db.conn.execute("SELECT id FROM sources WHERE id = ? OR slug = ?", (source_id, source_id)).fetchone()
            resolved_sid = srow["id"] if srow is not None else source_id
            clauses.append("source_id = ?")
            params.append(resolved_sid)
        if has_session:
            clauses.append(
                "((session_id IS NOT NULL AND TRIM(session_id) != '') "
                "OR (json_valid(messages_json) AND EXISTS ("
                "SELECT 1 FROM json_each(messages_json) m "
                "WHERE TRIM(COALESCE(json_extract(m.value, '$.session_id'), '')) != ''"
                ")))"
            )
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = f"SELECT * FROM chats{where} ORDER BY updated_at DESC, id DESC"
        if limit is not None:
            sql += " LIMIT ? OFFSET ?"
            params.extend([limit, offset])
        elif offset > 0:
            sql += " LIMIT -1 OFFSET ?"
            params.append(offset)
        rows = ws.db.conn.execute(sql, params).fetchall()
        if hasattr(runner, "active_chat_ids"):
            active_ids: set[str] = set(runner.active_chat_ids())
        elif hasattr(runner, "_active_chat_sids"):
            lock = getattr(runner, "_state_lock", None)
            if lock is not None:
                with lock:
                    active_ids = set(runner._active_chat_sids.keys())
            else:
                active_ids = set(runner._active_chat_sids.keys())
        else:
            active_ids = set()
        out = []
        for r in rows:
            d = notes_chats._hydrate_chat(dict(r))
            d["running"] = d["id"] in active_ids
            out.append(d)
        return out

    @router.post("/api/chats")
    def api_create_chat(body: ChatCreateBody) -> dict[str, Any]:
        clean_model = (parse_model_spec(body.model) or "") if body.model.strip() else ""
        return notes_chats.create_chat(
            ws,
            kind=body.kind,
            title=body.title,
            source_id=body.source_id,
            project_id=body.project_id,
            scope=body.scope,
            note_id=body.note_id,
            model=clean_model,
            thinking=body.thinking,
        )

    @router.patch("/api/chats/{chat_id}")
    def api_update_chat(chat_id: str, body: ChatUpdateBody) -> dict[str, Any]:
        clean_model: str | None = None
        if body.model is not None:
            clean_model = (parse_model_spec(body.model) or "") if body.model.strip() else ""
        return notes_chats.update_chat(
            ws,
            chat_id,
            title=body.title,
            model=clean_model,
            thinking=body.thinking,
            project_id=body.project_id,
            clear_project=body.clear_project,
            scope=body.scope,
            note_id=body.note_id,
            clear_note=body.clear_note,
            actor="human",
        )

    @router.delete("/api/chats/{chat_id}")
    def api_delete_chat(chat_id: str) -> dict[str, Any]:
        row = ws.db.conn.execute("SELECT session_id FROM chats WHERE id = ?", (chat_id,)).fetchone()
        old_sid = row["session_id"] if row is not None else None
        res = notes_chats.delete_chat(ws, chat_id, actor="human")
        runner.forget_chat(chat_id, session_id=old_sid, stop_session=True)
        return res

    @router.post("/api/chats/{chat_id}/turn")
    async def api_chat_turn(chat_id: str, body: ChatTurnBody) -> dict[str, Any]:
        return await asyncio.to_thread(
            runner.chat_turn,
            chat_id,
            content=body.content,
            propose=body.propose,
            model=body.model,
            small_model=body.small_model,
            thinking=body.thinking,
            note_slug=body.note_slug,
            note_slugs=body.note_slugs,
            linked_refs=body.linked_refs,
            stance=body.stance,
            reader_context=body.reader_context.model_dump() if body.reader_context is not None else None,
            full_source=body.full_source,
            search_library=body.search_library,
            library_collections=body.library_collections,
            library_sources=body.library_sources,
        )

    @router.post("/api/chats/{chat_id}/stop")
    def api_chat_stop(chat_id: str) -> dict[str, Any]:
        return runner.stop_chat(chat_id)

    @router.post("/api/chats/{chat_id}/compact")
    async def api_chat_compact(chat_id: str) -> dict[str, Any]:
        return await asyncio.to_thread(runner.compact_chat, chat_id)

    @router.post("/api/chats/{chat_id}/messages/{message_index}/undo")
    def api_chat_undo_message(
        chat_id: str,
        message_index: int,
        body: ChatUndoMessageBody | None = None,
    ) -> dict[str, Any]:
        b = body or ChatUndoMessageBody()
        prev_row = ws.db.conn.execute("SELECT session_id FROM chats WHERE id = ?", (chat_id,)).fetchone()
        prev_sid = str(prev_row["session_id"] or "").strip() if prev_row is not None else ""
        res = notes_chats.undo_chat_message(
            ws,
            chat_id,
            message_index,
            expected_ts=b.expected_ts,
            expected_session_id=b.expected_session_id,
            actor="human",
            guard_active=lambda sids: guard_undo_active_sessions(ws, sids, runner),
        )
        if prev_sid and not (res.get("chat") or {}).get("session_id"):
            runner.reset_chat_session(chat_id, prev_sid)
        return res

    @router.get("/api/agent/status")
    def api_agent_status() -> dict[str, Any]:
        return runner.status()

    @router.post("/api/agent/permissions/{sid}/{pid}/reply")
    def api_reply_permission(sid: str, pid: str, body: PermissionReplyBody) -> dict[str, Any]:
        return runner.reply_permission(sid, pid, body.decision, message=body.message)

    @router.post("/api/agent/questions/{sid}/{fid}/reply")
    def api_reply_question(sid: str, fid: str, body: QuestionReplyBody) -> dict[str, Any]:
        return runner.reply_question(sid, fid, answer=body.answer, message=body.message)

    @router.delete("/api/agent/questions/{sid}/{fid}")
    def api_dismiss_question(sid: str, fid: str, message: str = "") -> dict[str, Any]:
        validate_dismiss_message(message)
        return runner.reply_question(sid, fid, answer=None, message=message)

    @router.get("/api/jobs")
    def api_list_jobs(
        limit: int = Query(100, ge=1, le=500),
        offset: int = Query(0, ge=0),
        scope: Literal["all", "research", "grading"] = Query("all"),
        dossier_ref: str | None = Query(None),
    ) -> list[dict[str, Any]]:
        dossier_tokens: set[str] | None = None
        if dossier_ref and dossier_ref.strip():
            scope = "grading"
            try:
                ev = reviews.get_evaluation(ws, dossier_ref.strip())
                ev_obj = ev.get("evaluation") or {}
                ms_obj = ev.get("manuscript") or {}
                dossier_tokens = {
                    str(v)
                    for v in (ev_obj.get("id"), ev_obj.get("slug"), ms_obj.get("id"), ms_obj.get("slug"))
                    if v
                }
            except LookupError:
                return []

        def _is_grading_job(j: dict[str, Any]) -> bool:
            return is_grading_verify_job(j.get("cmd"), j.get("args_text"))

        def _matches_dossier(j: dict[str, Any]) -> bool:
            if dossier_tokens is None:
                return True
            ref = parse_verify_manuscript_ref(str(j.get("args_text") or ""))
            return bool(ref) and ref in dossier_tokens

        if scope == "all":
            jobs_list = runner.list_jobs(limit=limit, offset=offset)
        else:
            needed = offset + limit
            batch = max(200, min(500, limit * 2))
            cursor = 0
            matched: list[dict[str, Any]] = []
            while len(matched) < needed:
                chunk = runner.list_jobs(limit=batch, offset=cursor)
                if not chunk:
                    break
                for j in chunk:
                    if (_is_grading_job(j) and _matches_dossier(j)) if scope == "grading" else (not _is_grading_job(j)):
                        matched.append(j)
                        if len(matched) >= needed:
                            break
                if len(chunk) < batch:
                    break
                cursor += len(chunk)
            jobs_list = matched[offset:needed]

        conn = ws.db.conn
        root_sids = [str(j.get("session_id") or "").strip() for j in jobs_list if str(j.get("session_id") or "").strip()]
        tree_by_root: dict[str, list[str]] = {}
        all_tree_sids: set[str] = set()
        for sid in dict.fromkeys(root_sids):
            tree = session_tree(conn, [sid])
            tree_by_root[sid] = tree
            all_tree_sids.update(tree)
        rev_counts_by_sid: dict[str, tuple[int, int]] = {}
        if all_tree_sids:
            for cr in conn.execute(
                "SELECT session_id, COUNT(*) AS total, "
                "SUM(CASE WHEN reverted_by_rev_id IS NULL THEN 1 ELSE 0 END) AS open_cnt "
                "FROM revisions WHERE actor = 'agent' "
                "AND session_id IN (SELECT value FROM json_each(?)) "
                "GROUP BY session_id",
                (json.dumps(sorted(all_tree_sids)),),
            ).fetchall():
                rev_counts_by_sid[str(cr["session_id"])] = (int(cr["total"] or 0), int(cr["open_cnt"] or 0))
        for j in jobs_list:
            j["is_grading"] = _is_grading_job(j)
            sid = str(j.get("session_id") or "").strip()
            if not sid:
                j["open_revisions"] = 0
                j["undone"] = False
                continue
            total = 0
            open_cnt = 0
            for tsid in tree_by_root.get(sid, ()):
                t_tot, t_open = rev_counts_by_sid.get(tsid, (0, 0))
                total += t_tot
                open_cnt += t_open
            j["open_revisions"] = open_cnt
            j["undone"] = total > 0 and open_cnt == 0
        return jobs_list

    @router.post("/api/jobs")
    def api_start_job(body: JobStartBody) -> dict[str, Any]:
        return runner.start_job(cmd=body.cmd, text=body.text, model=body.model)

    @router.post("/api/jobs/{job_id}/stop")
    def api_stop_job(job_id: str) -> dict[str, Any]:
        return runner.stop_job(job_id)

    return router

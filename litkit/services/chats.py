"""Reader/Synth/Manuscript chats, sparring stances, synthesis projects, and chat/session Undo."""
from __future__ import annotations

import json
import secrets
from collections.abc import Callable
from typing import Any

from ..db import AuthorityError, has_open_agent_revisions, require_non_manuscript, undo_session
from ..model_spec import parse_model_spec, parse_thinking_variant
from ..models import Actor, now_iso, short_id
from . import knowledge as knowledge_svc
from .workspace import Workspace, dump_json, unique_slug

_SPAR_ALL = 'Your citation rules stay; notes are working thoughts unless marked evidence="true" by the user.'

SPARRING_STANCES: dict[str, dict[str, str]] = {
    "discuss": {
        "label": "Discuss",
        "command": "/discuss",
        "hint": "Talk through the paper or notes together, grounded in citations.",
        "instruction": "",
    },
    "brainstorm": {
        "label": "Brainstorm",
        "command": "/brainstorm",
        "hint": "Offer ideas, angles, and future work grounded in the note and sources.",
        "instruction": (
            "Brainstorm: offer ideas, angles and future work on the note and the sources. "
            "Label each one an idea, not a finding. For an open point, offer to record it as a "
            "research question (Propose question…). " + _SPAR_ALL
        ),
    },
    "criticize": {
        "label": "Criticize",
        "command": "/criticize",
        "hint": "Name weak reasoning or weak support in the note or paper and how to fix each.",
        "instruction": (
            "Criticize constructively: name weak reasoning or weak support in the note, and how "
            "to fix each. A factual objection cites its passage; an objection to the logic is "
            "labelled argument. " + _SPAR_ALL
        ),
    },
    "counterfactual": {
        "label": "Counterfactual",
        "command": "/counterfactual",
        "hint": "Test what the papers would show if the claim were false.",
        "instruction": (
            "Counterfactual: for the line the user names (else each main statement of the note), "
            "say what the papers would show if it were false, search for exactly that, and report "
            "found, not found or contradicted, each with its quotes. " + _SPAR_ALL
        ),
    },
    "devil": {
        "label": "Devil's advocate",
        "command": "/devil",
        "hint": "Argue the opposite position as strongly as the sources allow.",
        "instruction": (
            "Devil's advocate: argue the opposite of the note as strongly as the sources allow. "
            "Each counter-argument cites a passage or says \"argument, no passage in scope\". "
            "If nothing in scope contradicts the note, say so. " + _SPAR_ALL
        ),
    },
}


def normalize_stance(raw: str | None) -> str:
    """Normalize a chat discussion mode (mapping legacy 'ask' to 'discuss')."""
    key = (raw or "discuss").strip().lower()
    if key in ("", "ask"):
        return "discuss"
    if key not in SPARRING_STANCES:
        raise ValueError(f"unknown discussion mode: {raw!r}")
    return key


def _resolve_project_id(ws: Workspace, ref: str) -> str:
    row = ws.db.conn.execute("SELECT id FROM synth_projects WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"synth project not found: {ref}")
    return str(row["id"])


def _unique_project_slug(ws: Workspace, base: str) -> str:
    return unique_slug(ws.db.conn, "synth_projects", base, max_len=60, max_prefix=50, fallback="project")


def _hydrate_project_summary(ws: Workspace, row: dict[str, Any]) -> dict[str, Any]:
    pid = row["id"]
    chat_cnt = int(ws.db.conn.execute("SELECT COUNT(*) FROM chats WHERE project_id = ?", (pid,)).fetchone()[0])
    note_cnt = int(ws.db.conn.execute("SELECT COUNT(*) FROM notes WHERE project_id = ?", (pid,)).fetchone()[0])
    item_cnt = int(
        ws.db.conn.execute(
            "SELECT COUNT(*) FROM items WHERE project_id = ? AND retracted = 0 AND check_state != 'rejected'",
            (pid,),
        ).fetchone()[0]
    )
    return {
        **row,
        "scope": json.loads(row.get("scope_json") or "{}"),
        "chat_count": chat_cnt,
        "note_count": note_cnt,
        "item_count": item_cnt,
    }


def list_synth_projects(ws: Workspace) -> list[dict[str, Any]]:
    """List all synthesis projects ordered by most recently updated."""
    rows = ws.db.conn.execute("SELECT * FROM synth_projects ORDER BY updated_at DESC, title ASC").fetchall()
    return [_hydrate_project_summary(ws, dict(r)) for r in rows]


def get_synth_project(ws: Workspace, ref: str) -> dict[str, Any]:
    """Fetch one synthesis project along with its chats, project notes, and linked synthesis outputs."""
    from .notes_chats import list_notes

    row = ws.db.conn.execute("SELECT * FROM synth_projects WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"synth project not found: {ref}")
    summary = _hydrate_project_summary(ws, dict(row))
    pid = summary["id"]
    chats = [
        _hydrate_chat(dict(r))
        for r in ws.db.conn.execute("SELECT * FROM chats WHERE project_id = ? ORDER BY updated_at DESC", (pid,)).fetchall()
    ]
    notes = list_notes(ws, project_id=pid)
    items = knowledge_svc.list_items(ws, project_id=pid, active_only=True)
    return {**summary, "chats": chats, "notes": notes, "items": items}


def create_synth_project(
    ws: Workspace,
    *,
    title: str,
    description: str = "",
    scope: dict[str, Any] | None = None,
    slug: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("creating synthesis projects is human-only")
    clean_title = title.strip()
    if not clean_title:
        raise ValueError("project title cannot be empty")
    final_slug = _unique_project_slug(ws, slug.strip() if slug and slug.strip() else clean_title)
    cleaned_scope = _clean_chat_scope(scope) or {}
    ts = now_iso()
    pid = short_id("prj", {"slug": final_slug, "ts": ts})
    with ws.db.transaction(actor="human", tool="synth_project_create", summary=f"project {final_slug}") as tx:
        tx.insert_row(
            "synth_projects",
            {
                "id": pid,
                "slug": final_slug,
                "title": clean_title,
                "description": description.strip(),
                "scope_json": dump_json(cleaned_scope),
                "created_at": ts,
                "updated_at": ts,
            },
            {"id": pid},
        )
    return get_synth_project(ws, pid)


def update_synth_project(
    ws: Workspace,
    ref: str,
    *,
    title: str | None = None,
    description: str | None = None,
    scope: dict[str, Any] | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    if actor != "human":
        raise AuthorityError("updating synthesis projects is human-only")
    pid = _resolve_project_id(ws, ref)
    updates: dict[str, Any] = {"updated_at": now_iso()}
    if title is not None:
        clean_title = title.strip()
        if not clean_title:
            raise ValueError("project title cannot be empty")
        updates["title"] = clean_title
    if description is not None:
        updates["description"] = description.strip()
    if scope is not None:
        updates["scope_json"] = dump_json(_clean_chat_scope(scope))
    with ws.db.transaction(actor="human", tool="synth_project_update", summary=f"update project {pid}") as tx:
        tx.update_row("synth_projects", {"id": pid}, updates)
    return get_synth_project(ws, pid)


def delete_synth_project(ws: Workspace, ref: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete a synthesis project (detaches its chats, notes, and items safely via ON DELETE SET NULL)."""
    if actor != "human":
        raise AuthorityError("deleting synthesis projects is human-only")
    row = ws.db.conn.execute("SELECT id, slug FROM synth_projects WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"synth project not found: {ref}")
    with ws.db.transaction(actor="human", tool="synth_project_delete", summary=f"delete project {row['slug']}") as tx:
        tx.delete_row("synth_projects", {"id": row["id"]})
    return {"deleted": True, "id": row["id"], "slug": row["slug"]}


def _clean_chat_scope(raw_scope: dict[str, Any] | None) -> dict[str, Any] | None:
    """Validate and normalize chat scope fields (such as per-chat small_model and manuscripts)."""
    if raw_scope is None:
        return None
    cleaned = dict(raw_scope)
    if "small_model" in cleaned:
        parsed_sm = parse_model_spec(cleaned.get("small_model"))
        if parsed_sm:
            cleaned["small_model"] = parsed_sm
        else:
            cleaned.pop("small_model", None)
    if "manuscripts" in cleaned:
        raw_ms = cleaned.get("manuscripts")
        if raw_ms is None:
            cleaned.pop("manuscripts", None)
        elif isinstance(raw_ms, list):
            cleaned["manuscripts"] = list(dict.fromkeys(str(m).strip() for m in raw_ms if str(m or "").strip()))
        else:
            raise ValueError("scope.manuscripts must be a list of strings")
    return cleaned


def _resolve_chat_source(ws: Workspace, kind: str, source_id: str | None) -> str | None:
    if kind == "grading":
        if source_id is not None and str(source_id).strip():
            raise ValueError("grading chat cannot have a single source_id; select manuscripts in scope")
        return None
    if not source_id or not str(source_id).strip():
        if kind in ("reader", "manuscript"):
            raise ValueError(f"{kind} chat requires source_id")
        return None
    srow = ws.db.conn.execute("SELECT id, kind FROM sources WHERE id = ? OR slug = ?", (source_id, source_id)).fetchone()
    if srow is None:
        raise LookupError(f"{'manuscript' if kind == 'manuscript' else 'source'} not found: {source_id}")
    if kind == "manuscript":
        if srow["kind"] != "manuscript":
            raise ValueError("manuscript chat requires a manuscript source")
    else:
        require_non_manuscript(ws.db.conn, srow["id"], what=f"{kind} chat")
    return str(srow["id"])


def create_chat(
    ws: Workspace,
    *,
    kind: str,
    title: str = "",
    source_id: str | None = None,
    project_id: str | None = None,
    scope: dict[str, Any] | None = None,
    note_id: str | None = None,
    session_id: str | None = None,
    model: str = "",
    thinking: str = "",
) -> dict[str, Any]:
    from .notes_chats import get_note

    if kind not in ("reader", "synth", "manuscript", "grading"):
        raise ValueError("chat kind must be reader, synth, manuscript, or grading")
    resolved_source_id = _resolve_chat_source(ws, kind, source_id)
    resolved_project_id: str | None = None
    eff_scope = dict(_clean_chat_scope(scope) or {})
    if project_id is not None and str(project_id).strip():
        if kind in ("manuscript", "reader", "grading"):
            raise ValueError(f"{kind} chat cannot be attached to a synthesis project")
        resolved_project_id = _resolve_project_id(ws, str(project_id).strip())
        if not eff_scope:
            prow = ws.db.conn.execute("SELECT scope_json FROM synth_projects WHERE id = ?", (resolved_project_id,)).fetchone()
            if prow is not None:
                eff_scope = json.loads(prow["scope_json"] or "{}")
    resolved_note_id: str | None = None
    if note_id is not None and str(note_id).strip():
        if kind == "manuscript":
            raise ValueError("manuscript chat cannot be attached to a note")
        note_scope = "grading" if kind == "grading" else "research"
        resolved_note_id = get_note(ws, str(note_id).strip(), scope=note_scope)["id"]
    clean_thinking = parse_thinking_variant(thinking)
    ts = now_iso()
    cid = short_id(
        "chat",
        {"kind": kind, "source_id": resolved_source_id, "project_id": resolved_project_id, "ts": ts, "nonce": secrets.token_hex(4)},
    )
    with ws.db.transaction(actor="human", record_revision=False) as tx:
        row = tx.insert_row(
            "chats",
            {
                "id": cid,
                "kind": kind,
                "source_id": resolved_source_id,
                "project_id": resolved_project_id,
                "title": title.strip() or f"{kind} chat",
                "scope_json": dump_json(eff_scope),
                "note_id": resolved_note_id,
                "session_id": session_id,
                "model": model,
                "thinking": clean_thinking,
                "saved_items_json": "[]",
                "messages_json": "[]",
                "created_at": ts,
                "updated_at": ts,
            },
            {"id": cid},
        )
    return _hydrate_chat(row)


def _extract_context_usage(raw_ctx: Any) -> dict[str, Any] | None:
    if not raw_ctx:
        return None
    try:
        ctx = json.loads(raw_ctx) if isinstance(raw_ctx, str) else raw_ctx
    except ValueError:
        return None
    if not isinstance(ctx, dict):
        return None
    usage = ctx.get("usage")
    return dict(usage) if isinstance(usage, dict) else None


def _hydrate_chat(row: dict[str, Any]) -> dict[str, Any]:
    out = dict(row)
    raw_ctx = out.pop("context_state_json", None)
    out.pop("session_policy_sig", None)
    out.pop("propose_enabled", None)
    return {
        **out,
        "thinking": out.get("thinking") or "",
        "project_id": out.get("project_id"),
        "scope": json.loads(out["scope_json"] or "{}"),
        "messages": json.loads(out["messages_json"] or "[]"),
        "context_usage": _extract_context_usage(raw_ctx),
    }


def update_chat(
    ws: Workspace,
    chat_id: str,
    *,
    title: str | None = None,
    model: str | None = None,
    thinking: str | None = None,
    project_id: str | None = None,
    clear_project: bool = False,
    scope: dict[str, Any] | None = None,
    note_id: str | None = None,
    clear_note: bool = False,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Update a chat's title, model, thinking level, project, scope, or attached working note (human-only)."""
    from .notes_chats import get_note

    if actor != "human":
        raise AuthorityError("updating chats is human-only")
    row = ws.db.conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
    if row is None:
        raise LookupError(f"chat not found: {chat_id}")
    updates: dict[str, Any] = {"updated_at": now_iso()}
    if title is not None:
        updates["title"] = title.strip() or row["title"]
    if model is not None:
        updates["model"] = model.strip()
    if thinking is not None:
        updates["thinking"] = parse_thinking_variant(thinking)
    if clear_project:
        updates["project_id"] = None
    elif project_id is not None:
        if project_id.strip():
            if row["kind"] in ("manuscript", "reader", "grading"):
                raise ValueError(f"{row['kind']} chat cannot be attached to a synthesis project")
            updates["project_id"] = _resolve_project_id(ws, project_id.strip())
        else:
            updates["project_id"] = None
    if scope is not None:
        updates["scope_json"] = dump_json(_clean_chat_scope(scope))
    if clear_note:
        updates["note_id"] = None
    elif note_id is not None:
        if not note_id.strip():
            updates["note_id"] = None
        else:
            if row["kind"] == "manuscript":
                raise ValueError("manuscript chat cannot be attached to a note")
            note_scope = "grading" if row["kind"] == "grading" else "research"
            note = get_note(ws, note_id.strip(), scope=note_scope)
            updates["note_id"] = note["id"]
    with ws.db.transaction(actor="human", record_revision=False) as tx:
        updated = tx.update_row("chats", {"id": chat_id}, updates)
    return _hydrate_chat(updated)


def delete_chat(ws: Workspace, chat_id: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete a chat thread (human-only)."""
    if actor != "human":
        raise AuthorityError("deleting chats is human-only")
    row = ws.db.conn.execute("SELECT id, kind FROM chats WHERE id = ?", (chat_id,)).fetchone()
    if row is None:
        raise LookupError(f"chat not found: {chat_id}")
    with ws.db.transaction(actor="human", record_revision=False) as tx:
        if row["kind"] == "grading":
            for vr in tx.conn.execute(
                "SELECT id, slug, scope_json FROM visualizations WHERE scope = 'grading' AND source_id IS NULL",
            ).fetchall():
                try:
                    vsc = json.loads(vr["scope_json"] or "{}")
                except ValueError:
                    continue
                if isinstance(vsc, dict) and str(vsc.get("chat_id") or "") == chat_id:
                    for pr in tx.conn.execute(
                        "SELECT id FROM proposals WHERE target_type = 'viz' AND target_id IN (?, ?)",
                        (vr["id"], vr["slug"]),
                    ).fetchall():
                        tx.delete_row("proposals", {"id": pr["id"]})
                    tx.delete_row("visualizations", {"id": vr["id"]})
        tx.delete_row("chats", {"id": chat_id})
    return {"deleted": True, "id": chat_id}


def append_chat_message(ws: Workspace, chat_id: str, *, role: str, content: str, model: str = "", extra: dict[str, Any] | None = None) -> dict[str, Any]:
    ts = now_iso()
    with ws.db.transaction(actor="human", record_revision=False) as tx:
        row = tx.fetch_one("chats", {"id": chat_id})
        if row is None:
            raise LookupError(f"chat not found: {chat_id}")
        msgs = json.loads(row["messages_json"] or "[]")
        msgs.append({"role": role, "content": content, "model": model, "at": ts, **(extra or {})})
        updated = tx.update_row("chats", {"id": chat_id}, {"messages_json": dump_json(msgs), "updated_at": ts})
    return _hydrate_chat(updated)


def pop_last_user_message(
    ws: Workspace,
    chat_id: str,
    *,
    expected_ts: str | None = None,
    expected_content: str | None = None,
) -> bool:
    """Remove the trailing user message from a chat if it matches (used to roll back failed turns)."""
    with ws.db.transaction(actor="human", record_revision=False) as tx:
        row = tx.fetch_one("chats", {"id": chat_id})
        if row is None:
            return False
        msgs = json.loads(row["messages_json"] or "[]")
        if not msgs:
            return False
        last = msgs[-1]
        if not isinstance(last, dict) or last.get("role") != "user":
            return False
        if expected_ts is not None and (last.get("ts") or last.get("at")) != expected_ts:
            return False
        if expected_content is not None and last.get("content") != expected_content:
            return False
        msgs.pop()
        tx.update_row("chats", {"id": chat_id}, {"messages_json": dump_json(msgs), "updated_at": now_iso()})
        return True


def undo_sessions(
    ws: Workspace,
    session_ids: list[str],
    *,
    actor: Actor = "human",
    after_rev_id: int | None = None,
    max_rev_id: int | None = None,
) -> dict[str, Any]:
    return undo_session(
        ws.db,
        session_ids,
        actor=actor,
        after_rev_id=after_rev_id,
        max_rev_id=max_rev_id,
    )


def undo_chat_message(
    ws: Workspace,
    chat_id: str,
    message_index: int,
    *,
    expected_ts: str | None = None,
    expected_session_id: str | None = None,
    actor: Actor = "human",
    guard_active: Callable[[list[str]], None] | None = None,
) -> dict[str, Any]:
    """Undo a chat assistant message's agent revisions and delete the turn (assistant reply and preceding user prompt).

    If the message has no non-reverted agent revisions to undo, this always succeeds and deletes the turn.
    """
    if actor != "human":
        raise AuthorityError("undoing chat messages is human-only")
    if isinstance(message_index, bool) or not isinstance(message_index, int) or message_index < 0:
        raise ValueError("message_index must be a non-negative integer")
    row = ws.db.conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
    if row is None:
        raise LookupError(f"chat not found: {chat_id}")
    msgs = json.loads(row["messages_json"] or "[]")
    if message_index >= len(msgs) or not isinstance(msgs[message_index], dict):
        raise LookupError(f"chat message not found at index {message_index}")
    msg = msgs[message_index]
    if msg.get("role") != "assistant":
        raise ValueError("only assistant messages can be undone")
    msg_ts = str(msg.get("ts") or msg.get("at") or "")
    if expected_ts is not None and msg_ts != expected_ts:
        raise ValueError("chat message changed; reload and try again")
    sid = str(msg.get("session_id") or "").strip()
    if expected_session_id is not None and sid != expected_session_id.strip():
        raise ValueError("chat message changed; reload and try again")
    preceding_user = (
        msgs[message_index - 1]
        if message_index > 0
        and isinstance(msgs[message_index - 1], dict)
        and msgs[message_index - 1].get("role") == "user"
        else None
    )

    raw_after = msg.get("rev_after")
    raw_max = msg.get("rev_max")
    has_bounds = (
        isinstance(raw_after, int) and not isinstance(raw_after, bool) and raw_after >= 0
        and isinstance(raw_max, int) and not isinstance(raw_max, bool) and raw_max >= 0
    )
    after_rev_id = raw_after if has_bounds else None
    max_rev_id = raw_max if has_bounds else None

    if sid and has_open_agent_revisions(ws.db, [sid], after_rev_id=after_rev_id, max_rev_id=max_rev_id):
        if guard_active is not None:
            guard_active([sid])

    ts = now_iso()
    deleted_user_message = False
    with ws.db.transaction(actor="human", record_revision=False) as tx:
        if sid and has_open_agent_revisions(ws.db, [sid], after_rev_id=after_rev_id, max_rev_id=max_rev_id):
            undo_res = undo_session(
                ws.db,
                [sid],
                actor="human",
                after_rev_id=after_rev_id,
                max_rev_id=max_rev_id,
            )
        else:
            undo_res = {"undone_revisions": [], "reverted_deltas": 0}
        cur = tx.fetch_one("chats", {"id": chat_id})
        if cur is None:
            raise LookupError(f"chat not found: {chat_id}")
        cur_msgs = json.loads(cur["messages_json"] or "[]")
        target_idx: int | None = None
        if message_index < len(cur_msgs) and cur_msgs[message_index] == msg:
            target_idx = message_index
        else:
            target_idx = next(
                (
                    i for i, m in enumerate(cur_msgs)
                    if m == msg and (preceding_user is None or (i > 0 and cur_msgs[i - 1] == preceding_user))
                ),
                None,
            )
            if target_idx is None:
                target_idx = next((i for i, m in enumerate(cur_msgs) if m == msg), None)
        if target_idx is not None:
            del cur_msgs[target_idx]
            if preceding_user is not None and target_idx > 0 and cur_msgs[target_idx - 1] == preceding_user:
                del cur_msgs[target_idx - 1]
                deleted_user_message = True
        updates: dict[str, Any] = {"messages_json": dump_json(cur_msgs), "updated_at": ts}
        has_turns = any(isinstance(m, dict) and m.get("role") in ("user", "assistant") for m in cur_msgs)
        if not has_turns:
            updates["session_id"] = None
            updates["context_state_json"] = "{}"
            updates["session_policy_sig"] = ""
        updated = tx.update_row("chats", {"id": chat_id}, updates)
    return {
        **undo_res,
        "deleted_message": True,
        "deleted_user_message": deleted_user_message,
        "chat": _hydrate_chat(updated),
    }

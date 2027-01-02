"""Policy, scope, dossier boundary, and filtering helpers for the agent MCP app (:8766)."""
from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from ..db import AuthorityError, ManuscriptError
from ..models import AgentProposalInput
from ..services import Workspace, coding, knowledge, notes_chats, proposals, reviews, search, synthesis
from ._scope import (
    item_in_allowed_papers,
    manuscript_dossier_ids,
    parse_verify_manuscript_ref,
    resolve_grading_manuscripts,
    resolve_grading_research_scope,
    resolve_library_scope,
    resolve_scoped_review_rows,
    resolve_synth_project_scope,
    viz_in_reader_scope,
)

_CHAT_AGENT_KIND: dict[str, frozenset[str]] = {
    "litdesk-chat": frozenset({"reader"}),
    "manuscript-chat": frozenset({"manuscript", "grading"}),
    "analyst-propose": frozenset({"synth"}),
}


def resolve_source_id(ws: Workspace, ref: str) -> str:
    row = ws.db.conn.execute("SELECT id FROM sources WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    return str(row["id"]) if row is not None else ref


def require_manuscript_session(ws: Workspace, info: Any) -> set[str] | None:
    if info.agent == "manuscript-chat":
        return None
    if info.agent != "verify":
        raise ManuscriptError("manuscripts are restricted to verify --manuscript / manuscript-chat")
    jrow = ws.db.conn.execute(
        "SELECT args_text FROM jobs WHERE session_id = ? AND cmd = 'verify' LIMIT 1",
        (info.session_id,),
    ).fetchone()
    if jrow is None:
        raise ManuscriptError("manuscript access requires /verify --manuscript")
    ref = parse_verify_manuscript_ref(str(jrow["args_text"] or ""))
    if not ref:
        raise ManuscriptError("manuscript access requires /verify --manuscript <dossier>")
    ms_id: str | None = None
    try:
        ev_row = reviews._resolve_evaluation_row(ws, ref)
        ms_id = str(ev_row["manuscript_source_id"]) if ev_row.get("manuscript_source_id") else None
    except LookupError:
        pass
    if not ms_id:
        srow = ws.db.conn.execute(
            "SELECT id, kind, parent_source_id FROM sources WHERE id = ? OR slug = ?",
            (ref, ref),
        ).fetchone()
        if srow is not None and srow["kind"] == "manuscript":
            ms_id = str(srow["parent_source_id"] or srow["id"])
    if not ms_id:
        raise ManuscriptError(f"verify --manuscript target dossier not found: {ref}")
    return manuscript_dossier_ids(ws, ms_id)


_UNSET: Any = object()


def check_manuscript_dossier_access(
    ws: Workspace,
    info: Any,
    policy: dict[str, Any] | None,
    resolve_target: Callable[[], str | None],
    *,
    verify_msg: str,
    chat_msg: str,
    allow_attachments: bool = True,
    verify_ids: Any = _UNSET,
) -> str | None:
    """Verify manuscript session FIRST (fail-closed before DB lookup), then enforce dossier boundaries."""
    eff_verify_ids: set[str] | None = require_manuscript_session(ws, info) if verify_ids is _UNSET else verify_ids
    target_source_id = resolve_target()
    if eff_verify_ids is not None and (not target_source_id or target_source_id not in eff_verify_ids):
        raise ManuscriptError(verify_msg)
    if policy is not None and policy["kind"] in ("manuscript", "grading"):
        allowed = (
            policy["dossier_ids"]
            if allow_attachments
            else ({policy["own_source_id"]} if policy["own_source_id"] else set())
        )
        if not target_source_id or target_source_id not in allowed:
            raise AuthorityError(chat_msg)
    return target_source_id


@dataclass(frozen=True)
class ChatPolicy:
    """Typed chat/subagent scope and authority policy (dict-subscriptable for compatibility)."""

    kind: str
    own_source_id: str | None = None
    search_library: bool = False
    allowed_paper_ids: list[str] | set[str] | None = None
    allowed_collection_ids: set[str] | None = None
    dossier_ids: set[str] = field(default_factory=set)
    propose_enabled: bool = False
    allowed_note_ids: set[str] = field(default_factory=set)
    chat_id: str | None = None
    project_id: str | None = None
    scoped_review_ids: set[str] = field(default_factory=set)
    root_manuscript_ids: list[str] = field(default_factory=list)
    synth_allowed_paper_ids: list[str] | None = None

    def __getitem__(self, key: str) -> Any:
        try:
            return getattr(self, key)
        except AttributeError as exc:
            raise KeyError(key) from exc

    def get(self, key: str, default: Any = None) -> Any:
        return getattr(self, key, default)

    def check_tool_allowed(self, tool_name: str, *, mutating: bool, workspace_wide: bool) -> None:
        if self.kind == "grading":
            if mutating:
                raise AuthorityError("Grading Notes comparison chat is read-only")
            if not self.search_library and tool_name in ("search", "grep", "glob", "k_read", "review_grid", "workspace_list"):
                raise AuthorityError("research library scope is not selected for this Grading Notes chat")
        if mutating and not self.propose_enabled:
            if self.kind == "manuscript":
                raise AuthorityError(
                    "AI annotations and review notes are disabled for this chat — ask the user to enable Allow annotations & review notes in chat options"
                )
            raise AuthorityError("Proposals are disabled for this chat — ask the user to enable Allow proposals in chat options")
        if self.kind == "manuscript" and not self.search_library:
            if tool_name in ("search", "grep", "glob", "k_read") or (workspace_wide and tool_name != "viz_read"):
                raise AuthorityError("library search is disabled for this manuscript chat")
        if self.kind == "reader" and not self.search_library and workspace_wide:
            raise AuthorityError("library search is disabled for this Reader chat")
        if self.allowed_paper_ids is not None and workspace_wide and not (
            (self.kind in ("manuscript", "grading") and tool_name == "viz_read")
            or (self.kind == "grading" and tool_name == "review_grid" and bool(self.scoped_review_ids))
        ):
            raise AuthorityError(f"tool {tool_name!r} is disabled when library scope is restricted")


def _base_chat_policy_fields(
    ws: Workspace,
    kind: str,
    own_sid: str | None,
    scope: dict[str, Any],
    *,
    paper_ids_as_set: bool = False,
) -> dict[str, Any]:
    """Build shared base policy fields for `reader` and `manuscript` chat sessions."""
    lib = resolve_library_scope(ws, own_sid, scope, include_own=(kind == "reader"))
    allowed_papers: Any = (
        (set(lib.allowed_paper_ids) if lib.allowed_paper_ids is not None else None)
        if paper_ids_as_set
        else lib.allowed_paper_ids
    )
    return {
        "kind": kind,
        "own_source_id": own_sid,
        "search_library": lib.search_library,
        "allowed_paper_ids": allowed_papers,
        "allowed_collection_ids": lib.allowed_collection_ids,
        "dossier_ids": manuscript_dossier_ids(ws, own_sid) if kind == "manuscript" else set(),
    }


def chat_scope_policy(ws: Workspace, info: Any) -> ChatPolicy | None:
    expected_kinds = _CHAT_AGENT_KIND.get(info.agent)
    if expected_kinds is None:
        return None
    row = ws.db.conn.execute(
        "SELECT id, kind, source_id, note_id, project_id, scope_json, context_state_json, propose_enabled FROM chats WHERE session_id = ? LIMIT 1",
        (info.session_id,),
    ).fetchone()
    if row is None or row["kind"] not in expected_kinds:
        raise AuthorityError("chat session is no longer registered")
    kind = row["kind"]
    own_sid = row["source_id"]
    scope = json.loads(row["scope_json"] or "{}")
    propose_enabled = bool(row["propose_enabled"])
    if kind == "reader":
        raw_note_refs: list[str] = []
        if row["note_id"]:
            raw_note_refs.append(str(row["note_id"]).strip())
        for nkey in ("note_ids", "notes"):
            nvals = scope.get(nkey)
            if isinstance(nvals, list):
                for nv in nvals:
                    s = str(nv or "").strip()
                    if s:
                        raw_note_refs.append(s)
        try:
            ctx_state = json.loads(row["context_state_json"] or "{}")
        except ValueError:
            ctx_state = {}
        if isinstance(ctx_state, dict) and isinstance(ctx_state.get("turn_note_ids"), list):
            for nv in ctx_state["turn_note_ids"]:
                s = str(nv or "").strip()
                if s:
                    raw_note_refs.append(s)
        allowed_note_ids: set[str] = set()
        for nref in raw_note_refs:
            nrow = ws.db.conn.execute("SELECT id FROM notes WHERE scope = 'research' AND (id = ? OR slug = ?)", (nref, nref)).fetchone()
            if nrow is not None:
                allowed_note_ids.add(str(nrow["id"]))
        return ChatPolicy(
            **_base_chat_policy_fields(ws, "reader", own_sid, scope),
            propose_enabled=propose_enabled,
            allowed_note_ids=allowed_note_ids,
        )
    if kind == "manuscript":
        return ChatPolicy(
            **_base_chat_policy_fields(ws, "manuscript", own_sid, scope),
            propose_enabled=propose_enabled,
        )
    if kind == "grading":
        selected_ms, dossier_ids = resolve_grading_manuscripts(ws, scope)
        lib = resolve_grading_research_scope(ws, scope)
        scoped_review_ids = {str(r["id"]) for r in resolve_scoped_review_rows(ws, scope)}
        return ChatPolicy(
            kind="grading",
            chat_id=str(row["id"]),
            own_source_id=None,
            search_library=lib.search_library,
            allowed_paper_ids=lib.allowed_paper_ids,
            allowed_collection_ids=lib.allowed_collection_ids,
            scoped_review_ids=scoped_review_ids,
            dossier_ids=dossier_ids,
            root_manuscript_ids=sorted(str(m["id"]) for m in selected_ms),
            propose_enabled=False,
        )
    if kind == "synth":
        eff_scope = resolve_synth_project_scope(ws, scope, row["project_id"])
        synth_sids = search.resolve_scope(ws, eff_scope)
        if synth_sids is not None:
            linked_sids: set[str] = set()
            for raw_lr in scope.get("linked_refs") or []:
                lr = str(raw_lr or "").strip()
                if not lr:
                    continue
                try:
                    resolved = notes_chats.resolve_reference(ws, lr)
                except (LookupError, ValueError):
                    continue
                rk = resolved.get("kind")
                data = resolved.get("data") or {}
                if rk == "source":
                    if data.get("id") and data.get("kind") != "manuscript":
                        linked_sids.add(str(data["id"]))
                elif rk == "collection":
                    for s_entry in data.get("sources") or []:
                        if isinstance(s_entry, dict) and s_entry.get("id") and s_entry.get("kind") != "manuscript":
                            linked_sids.add(str(s_entry["id"]))
                elif rk == "review":
                    if data.get("id"):
                        linked_sids.update(search.resolve_scope(ws, {"review": str(data["id"])}) or [])
                elif rk == "item":
                    if data.get("source_id"):
                        linked_sids.add(str(data["source_id"]))
                    for q_entry in data.get("quotes") or []:
                        if isinstance(q_entry, dict) and q_entry.get("source_id"):
                            linked_sids.add(str(q_entry["source_id"]))
                elif rk == "quote":
                    if data.get("source_id"):
                        linked_sids.add(str(data["source_id"]))
            if linked_sids:
                synth_sids = sorted(set(synth_sids) | linked_sids)
        return ChatPolicy(
            kind="synth",
            own_source_id=own_sid,
            project_id=str(row["project_id"]) if row["project_id"] else None,
            search_library=True,
            propose_enabled=propose_enabled,
            allowed_paper_ids=None,
            synth_allowed_paper_ids=synth_sids,
        )
    raise AuthorityError("chat session is no longer registered")


def visualizer_parent_policy(ws: Workspace, info: Any) -> ChatPolicy | None:
    """Resolve parent chat scope when `visualizer` is invoked as a chat subagent (fail-closed)."""
    if info.agent != "visualizer":
        return None
    if not info.parent_id:
        raise AuthorityError("visualizer subagent must be bound to an active chat")
    cur_sid: str | None = info.parent_id
    seen: set[str] = set()
    row = None
    while cur_sid and cur_sid not in seen:
        seen.add(cur_sid)
        row = ws.db.conn.execute(
            "SELECT id, kind, source_id, project_id, scope_json FROM chats WHERE session_id = ? LIMIT 1",
            (cur_sid,),
        ).fetchone()
        if row is not None:
            break
        prow = ws.db.conn.execute(
            "SELECT parent_id FROM session_parents WHERE session_id = ?",
            (cur_sid,),
        ).fetchone()
        cur_sid = str(prow["parent_id"]) if prow is not None and prow["parent_id"] else None
    if row is None:
        raise AuthorityError("visualizer subagent is not bound to an active chat")
    scope = json.loads(row["scope_json"] or "{}")
    own_sid = str(row["source_id"]) if row["source_id"] else None
    if row["kind"] == "grading":
        selected_ms, dossier_ids = resolve_grading_manuscripts(ws, scope)
        lib = resolve_grading_research_scope(ws, scope)
        return ChatPolicy(
            kind="grading",
            chat_id=str(row["id"]),
            own_source_id=None,
            project_id=None,
            search_library=lib.search_library,
            allowed_paper_ids=set(lib.allowed_paper_ids) if lib.allowed_paper_ids is not None else None,
            allowed_collection_ids=lib.allowed_collection_ids,
            dossier_ids=dossier_ids,
            root_manuscript_ids=sorted(str(m["id"]) for m in selected_ms),
        )
    if row["kind"] in ("manuscript", "reader"):
        return ChatPolicy(
            **_base_chat_policy_fields(ws, str(row["kind"]), own_sid, scope, paper_ids_as_set=True),
            project_id=None if row["kind"] == "manuscript" else (str(row["project_id"]) if row["project_id"] else None),
        )
    return ChatPolicy(
        kind=str(row["kind"]),
        own_source_id=own_sid,
        project_id=str(row["project_id"]) if row["project_id"] else None,
        search_library=True,
        allowed_paper_ids=None,
        allowed_collection_ids=None,
    )


def active_grading_viz_context(
    policy: dict[str, Any] | None,
    viz_parent: dict[str, Any] | None,
) -> dict[str, Any] | None:
    """Return active grading viz boundary (`kind`, `chat_id`, `dossier_ids`) for manuscript/grading chats or their visualizer."""
    for src in (viz_parent, policy):
        if src is not None and src["kind"] in ("manuscript", "grading"):
            return {
                "kind": str(src["kind"]),
                "chat_id": str(src["chat_id"]) if src.get("chat_id") else None,
                "dossier_ids": set(src.get("dossier_ids") or ()),
            }
    return None


def is_viz_reader_restricted(viz_parent: dict[str, Any] | None) -> bool:
    return (
        viz_parent is not None
        and viz_parent["kind"] == "reader"
        and (viz_parent["allowed_paper_ids"] is not None or viz_parent["allowed_collection_ids"] is not None)
    )


def viz_allowed_in_reader_scope(viz_parent: dict[str, Any] | None, source_id: Any, collection_id: Any) -> bool:
    if not is_viz_reader_restricted(viz_parent):
        return True
    assert viz_parent is not None
    return viz_in_reader_scope(
        source_id,
        collection_id,
        allowed_papers=viz_parent["allowed_paper_ids"],
        allowed_collections=viz_parent["allowed_collection_ids"],
    )


def check_viz_reader_scope(
    viz_parent: dict[str, Any] | None,
    source_id: Any,
    collection_id: Any,
    verb_msg: str,
) -> None:
    if not viz_allowed_in_reader_scope(viz_parent, source_id, collection_id):
        raise AuthorityError(verb_msg)


def filter_item_quotes_scope(item: dict[str, Any], allowed_set: set[str]) -> dict[str, Any]:
    kept_quotes = [
        q for q in (item.get("quotes") or [])
        if isinstance(q, dict) and q.get("source_id") in allowed_set
    ]
    out: dict[str, Any] = {
        **item,
        "quotes": kept_quotes,
        "quote_ids": [q["id"] for q in kept_quotes if q.get("id")],
    }
    if "critiques" in item:
        out["critiques"] = [
            c for c in (item.get("critiques") or [])
            if isinstance(c, dict) and c.get("source_id") in allowed_set
        ]
    return out


def item_in_synth_scope(ws: Workspace, item: dict[str, Any], synth_set: set[str]) -> bool:
    if item.get("kind") in ("question", "synthesized"):
        return True
    if item.get("kind") == "model" and not item.get("source_id"):
        return True
    return item_in_allowed_papers(ws, item, synth_set)


def require_reader_own(ws: Workspace, policy: dict[str, Any] | None, target_source_id: str | None, what: str) -> None:
    if policy is None or policy["kind"] != "reader" or not policy["own_source_id"]:
        return
    resolved = resolve_source_id(ws, target_source_id) if target_source_id else None
    if resolved != policy["own_source_id"]:
        raise AuthorityError(f"Reader chat can only write {what} for the active paper ({policy['own_source_id']})")


def require_reader_own_quote(ws: Workspace, policy: dict[str, Any] | None, quote_id: str | None, what: str) -> None:
    if not quote_id or policy is None or policy["kind"] != "reader" or not policy["own_source_id"]:
        return
    qrow = ws.db.conn.execute("SELECT source_id FROM quotes WHERE id = ?", (quote_id,)).fetchone()
    require_reader_own(ws, policy, qrow["source_id"] if qrow else None, what)


def check_reader_propose_target(
    ws: Workspace,
    policy: dict[str, Any],
    dto: AgentProposalInput,
    allowed_set: set[str] | None,
) -> None:
    ttype, tid, kind = dto.target_type, dto.target_id, dto.kind
    if kind == "link" or ttype == "link":
        src_iid = str(dto.after.get("src_item_id") or tid)
        src_it = knowledge.get_item(ws, src_iid)
        require_reader_own(ws, policy, src_it.get("source_id"), "proposals")
        dst_iid = str(dto.after.get("dst_item_id") or "")
        if dst_iid and allowed_set is not None:
            dst_it = knowledge.get_item(ws, dst_iid)
            if not item_in_allowed_papers(ws, dst_it, allowed_set):
                raise AuthorityError("target item is outside the allowed scope for this Reader chat")
        return
    if ttype == "item":
        it = knowledge.get_item(ws, tid)
        require_reader_own(ws, policy, it.get("source_id"), "proposals")
        raw_qids = dto.after.get("quote_ids")
        if raw_qids is not None:
            if not isinstance(raw_qids, list):
                raise ValueError("after.quote_ids must be a list")
            for qid in raw_qids:
                if not isinstance(qid, str) or not qid.strip():
                    raise ValueError("after.quote_ids must contain non-empty quote IDs")
                require_reader_own_quote(ws, policy, qid.strip(), "proposal quotes")
        raw_about = dto.after.get("about_source_id")
        if raw_about and allowed_set is not None:
            if resolve_source_id(ws, str(raw_about)) not in allowed_set:
                raise AuthorityError("about_source_id is outside the allowed scope for this Reader chat")
        return
    if ttype in ("source", "card", "collections", "profile", "refinement") or kind == "refinement":
        src_ref = tid.split(":", 1)[0] if ":" in tid else tid
        require_reader_own(ws, policy, resolve_source_id(ws, src_ref), "proposals")
        if ttype == "profile" and dto.after.get("quote_id"):
            require_reader_own_quote(ws, policy, str(dto.after["quote_id"]), "proposal quotes")
        return
    if kind == "inclusion" or ttype in ("inclusion", "review_inclusion"):
        src_ref = tid.split(":", 1)[1] if ":" in tid else tid
        require_reader_own(ws, policy, resolve_source_id(ws, src_ref), "proposals")
        return
    if ttype == "code_assignment":
        qid = tid.split(":", 1)[1] if ":" in tid else str(dto.after.get("quote_id") or "")
        qrow = ws.db.conn.execute("SELECT source_id FROM quotes WHERE id = ?", (qid,)).fetchone()
        require_reader_own(ws, policy, qrow["source_id"] if qrow else None, "proposals")
        return
    require_reader_own(ws, policy, None, "proposals")


def filter_codebook_scope(cb: dict[str, Any], allowed_set: set[str]) -> dict[str, Any]:
    rej_ids = coding._rejected_subtree_ids(cb.get("nodes") or [])
    filtered_assigns = [a for a in (cb.get("assignments") or []) if a.get("source_id") in allowed_set]
    active_assigns = [
        a for a in filtered_assigns
        if a.get("check_state") != "rejected"
        and a.get("quote_check_state") != "rejected"
        and a.get("code_id") not in rej_ids
    ]
    per_code: dict[str, list[dict[str, Any]]] = {}
    for a in active_assigns:
        per_code.setdefault(a["code_id"], []).append(a)
    mat = cb.get("matrix") or {}
    mat_sources = [s for s in (mat.get("sources") or []) if s.get("id") in allowed_set]

    def _prune_node(n: dict[str, Any]) -> dict[str, Any]:
        psc = {k: v for k, v in (n.get("per_source_counts") or {}).items() if k in allowed_set}
        out = {
            **n,
            "per_source_counts": psc,
            "source_count": len(psc),
            "total_count": sum(psc.values()),
            "direct_count": len(per_code.get(n["id"], ())),
        }
        if "children" in n:
            out["children"] = [_prune_node(c) for c in n["children"]]
        return out

    nodes = [_prune_node(n) for n in (cb.get("nodes") or [])]
    tree = [_prune_node(n) for n in (cb.get("tree") or [])]
    mat_rows = []
    for r in mat.get("rows") or []:
        rc = {k: v for k, v in (r.get("counts") or {}).items() if k in allowed_set}
        mat_rows.append({**r, "counts": rc, "total_count": sum(rc.values())})
    stats = {
        **(cb.get("stats") or {}),
        "assignment_count": len(active_assigns),
        "pending_ai_count": sum(1 for a in active_assigns if coding.is_pending_assignment(a)),
        "rejected_count": sum(1 for a in filtered_assigns if a.get("check_state") == "rejected"),
        "source_count": len(mat_sources),
    }
    return {
        **cb,
        "nodes": nodes,
        "tree": tree,
        "assignments": filtered_assigns,
        "matrix": {"sources": mat_sources, "rows": mat_rows},
        "stats": stats,
    }


def filter_codebook_list_scope(ws: Workspace, cbs: list[dict[str, Any]], allowed_set: set[str]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for cb in cbs:
        if not allowed_set:
            out.append({
                **cb,
                "assignment_count": 0,
                "pending_ai_count": 0,
                "source_count": 0,
                "pending_source_count": 0,
            })
            continue
        nodes = ws.db.conn.execute(
            "SELECT id, parent_id, check_state FROM code_nodes WHERE codebook_id = ?",
            (cb["id"],),
        ).fetchall()
        rej_ids = coding._rejected_subtree_ids(nodes)
        counts = coding._codebook_assignment_stats(ws.db.conn, cb["id"], rej_ids=rej_ids, allowed_source_ids=allowed_set)
        out.append({**cb, **counts})
    return out


def filter_code_style_scope(ws: Workspace, sg: dict[str, Any], allowed_set: set[str]) -> dict[str, Any]:
    allowed_slugs: set[str] = set()
    scoped_direct: dict[str, int] = {}
    if allowed_set:
        allowed_json = json.dumps(sorted(allowed_set))
        allowed_slugs = {
            str(r["slug"])
            for r in ws.db.conn.execute(
                "SELECT slug FROM sources WHERE id IN (SELECT value FROM json_each(?))",
                (allowed_json,),
            ).fetchall()
        }
        if sg.get("id"):
            nodes = ws.db.conn.execute(
                "SELECT id, parent_id, check_state FROM code_nodes WHERE codebook_id = ?",
                (sg["id"],),
            ).fetchall()
            rej_ids = coding._rejected_subtree_ids(nodes)
            for r in ws.db.conn.execute(
                """SELECT ca.code_id, COUNT(*) AS cnt
                   FROM code_assignments ca
                   JOIN code_nodes cn ON cn.id = ca.code_id
                   JOIN quotes q ON q.id = ca.quote_id
                   WHERE cn.codebook_id = ? AND q.source_id IN (SELECT value FROM json_each(?))
                     AND ca.check_state != 'rejected' AND q.check_state != 'rejected'
                     AND cn.check_state != 'rejected'
                   GROUP BY ca.code_id""",
                (sg["id"], allowed_json),
            ).fetchall():
                cid = str(r["code_id"])
                if cid not in rej_ids:
                    scoped_direct[cid] = int(r["cnt"] or 0)
    children_by_pid: dict[str | None, list[str]] = {}
    for c in sg.get("codes") or []:
        children_by_pid.setdefault(c.get("parent_id"), []).append(str(c["id"]))

    def _scoped_total(cid: str) -> int:
        return scoped_direct.get(cid, 0) + sum(_scoped_total(ch) for ch in children_by_pid.get(cid, ()))

    codes_out: list[dict[str, Any]] = []
    human_examples: list[dict[str, Any]] = []
    for c in sg.get("codes") or []:
        exs = [e for e in (c.get("examples") or []) if isinstance(e, dict) and e.get("source_slug") in allowed_slugs]
        c_out = {**c, "count": _scoped_total(str(c["id"])), "examples": exs}
        codes_out.append(c_out)
        if c_out.get("is_leaf"):
            h_ex = next((e for e in exs if e.get("owner") == "human"), None)
            if h_ex and len(human_examples) < 15:
                human_examples.append({
                    "code_id": c_out["id"],
                    "path": c_out["path"],
                    "definition": c_out["definition"],
                    "example": h_ex,
                })
    rejected_out = [
        r for r in (sg.get("rejected_examples") or [])
        if isinstance(r, dict) and r.get("source_slug") in allowed_slugs
    ]
    return {
        **sg,
        "codes": codes_out,
        "human_examples": human_examples,
        "rejected_examples": rejected_out,
    }


def reject_critique_quotes(ws: Workspace, quote_ids: list[str] | tuple[str, ...]) -> None:
    ids = [str(q) for q in quote_ids if q]
    if not ids:
        return
    rows = ws.db.conn.execute(
        "SELECT id, label FROM quotes WHERE id IN (SELECT value FROM json_each(?))",
        (json.dumps(ids),),
    ).fetchall()
    for r in rows:
        if (r["label"] or "").strip().lower() == "critique":
            raise ValueError(f"critique passage {r['id']} cannot be used as supporting evidence")


def _non_note_unit_types(ws: Workspace) -> list[str]:
    return [
        str(r[0])
        for r in ws.db.conn.execute(
            "SELECT DISTINCT unit_type FROM search_units WHERE unit_type != 'note'"
        ).fetchall()
    ]


def resolve_unit_types(ws: Workspace, raw_utypes: Any, *, can_read_notes: bool) -> list[str] | None:
    if raw_utypes is None:
        return None if can_read_notes else _non_note_unit_types(ws)
    if not isinstance(raw_utypes, list) or not all(isinstance(u, str) and u.strip() for u in raw_utypes):
        raise ValueError("unit_types must be a list of non-empty strings")
    cleaned = list(dict.fromkeys(u.strip() for u in raw_utypes))
    if not can_read_notes:
        cleaned = [u for u in cleaned if u != "note"]
    return cleaned


def resolve_optional_source_filter(ws: Workspace, raw_sid: Any) -> str | None:
    if raw_sid is None:
        return None
    if not isinstance(raw_sid, str) or not raw_sid.strip():
        raise ValueError("source_id must be a non-empty string")
    return resolve_source_id(ws, raw_sid.strip())


def resolve_scoped_search(
    ws: Workspace,
    *,
    source_id: str | None,
    unit_types: list[str] | None,
    can_read_notes: bool,
    allowed_papers: list[str] | None,
    allowed_set: set[str] | None,
    synth_papers: list[str] | None,
) -> tuple[list[str] | None, bool, list[str] | None, str | None]:
    req_sid = resolve_optional_source_filter(ws, source_id)
    utypes = resolve_unit_types(ws, unit_types, can_read_notes=can_read_notes)
    if utypes is not None and not utypes:
        return None, False, utypes, "empty"
    include_unlinked = False
    if allowed_papers is not None:
        if req_sid is not None:
            if req_sid not in (allowed_set or set()):
                raise AuthorityError("source is outside the allowed scope for this chat")
            eff_sources: list[str] | None = [req_sid]
        else:
            eff_sources = allowed_papers
    elif req_sid is not None:
        eff_sources = [req_sid]
    elif synth_papers is not None:
        eff_sources = synth_papers
        include_unlinked = True
    else:
        eff_sources = None
    if eff_sources is not None and not eff_sources and not include_unlinked:
        return eff_sources, include_unlinked, utypes, "scoped_empty"
    return eff_sources, include_unlinked, utypes, None


def check_source_read_policy(
    ws: Workspace,
    src: dict[str, Any],
    info: Any,
    policy: dict[str, Any] | None,
    allowed_set: set[str] | None,
    *,
    verb: str,
) -> None:
    if src["kind"] == "manuscript":
        verify_ids = require_manuscript_session(ws, info)
        if verify_ids is not None and src["id"] not in verify_ids:
            raise ManuscriptError(f"verify --manuscript can only {verb} its target dossier and attachments")
    if policy is None:
        return
    if policy["kind"] in ("manuscript", "grading"):
        if src["kind"] == "manuscript":
            if src["id"] not in policy["dossier_ids"]:
                if policy["kind"] == "grading":
                    raise AuthorityError(f"Grading Notes chat can only {verb} selected manuscript dossiers and attachments")
                raise AuthorityError(f"manuscript chat can only {verb} its active dossier and attachments")
        elif not policy["search_library"] or (allowed_set is not None and src["id"] not in allowed_set):
            raise AuthorityError("source is outside the allowed library scope for this chat")
    elif policy["kind"] == "reader" and allowed_set is not None and src["id"] not in allowed_set:
        raise AuthorityError("source is outside the allowed scope for this Reader chat")


def is_reader_note_restricted(policy: dict[str, Any] | None, allowed_set: set[str] | None) -> bool:
    return policy is not None and policy["kind"] == "reader" and (not policy["search_library"] or allowed_set is not None)


def session_created_note_ids(ws: Workspace, sid: str) -> set[str]:
    return {
        str(r[0])
        for r in ws.db.conn.execute(
            "SELECT DISTINCT json_extract(d.value, '$.pk.id') "
            "FROM revisions r, json_each(r.deltas_json) d "
            "WHERE r.session_id = ? AND r.reverted_by_rev_id IS NULL "
            "AND json_extract(d.value, '$.table') = 'notes' "
            "AND json_extract(d.value, '$.op') = 'insert'",
            (sid,),
        ).fetchall()
        if r[0]
    }


def require_reader_note_access(ws: Workspace, policy: dict[str, Any], sid: str, nid: str | None) -> str:
    if nid is None or (nid not in policy["allowed_note_ids"] and nid not in session_created_note_ids(ws, sid)):
        raise AuthorityError("note is outside the allowed scope for this Reader chat")
    return nid


def viz_propose_if_human(
    ws: Workspace,
    existing: dict[str, Any],
    *,
    new_title: str,
    new_spec: dict[str, Any],
    patch: dict[str, Any] | None = None,
    manuscript_ids: list[str] | None = None,
    prompt: str = "",
    reason: str = "",
    model: str | None,
    sid: str,
) -> dict[str, Any]:
    old_spec = json.loads(existing["spec_json"] or "{}")
    diff_summary = synthesis.viz_diff_summary(
        old_spec,
        new_spec,
        old_title=str(existing["title"] or ""),
        new_title=new_title,
    )
    after_payload: dict[str, Any] = {
        "title": new_title,
        "spec": new_spec,
        "summary": diff_summary,
    }
    if patch is not None:
        after_payload["patch"] = patch
    if manuscript_ids:
        after_payload["manuscript_ids"] = list(manuscript_ids)
    if prompt:
        after_payload["prompt"] = prompt
    prop = proposals.create_proposal(
        ws,
        kind="edit",
        target_type="viz",
        target_id=str(existing["slug"]),
        after=after_payload,
        before={"title": existing["title"], "kind": old_spec.get("kind")},
        reason=reason.strip() or prompt.strip() or diff_summary,
        actor="agent",
        model=model,
        session_id=sid,
        allow_grading_viz=((existing.get("scope") or "research") == "grading"),
    )
    if prop.get("already_dismissed"):
        return {
            "status": "already_dismissed",
            "proposal_id": prop["id"],
            "slug": str(existing["slug"]),
            "title": new_title,
            "summary": diff_summary,
            "note": str(prop.get("note") or "An identical update for this visualization was already dismissed by the user."),
        }
    return {
        "status": "proposed",
        "proposal_id": prop["id"],
        "slug": str(existing["slug"]),
        "title": new_title,
        "summary": diff_summary,
        "note": "This visualization is human-owned; an update proposal was submitted for one-click Apply in chat.",
    }

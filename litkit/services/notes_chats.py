"""User notes (with point-check marks), sparring stances, Reader/Synth chats, and Undo service wrapper."""
from __future__ import annotations

import difflib
import hashlib
import json
import re
import secrets
from collections.abc import Callable
from typing import Any

from .. import grounding
from ..db import AuthorityError, JSON_EACH_SQL, delete_search_unit, has_open_agent_revisions, index_note, json_id_array, promote_record_to_human, require_non_manuscript, require_write_permission, undo_session
from ..model_spec import parse_model_spec, parse_thinking_variant
from ..models import Actor, forbid_user_keys, new_provenance, now_iso, short_id
from . import knowledge as knowledge_svc
from . import reviews as reviews_svc
from . import synthesis as synthesis_svc
from ._common import tree_descendants, tree_path, truncate_label
from .chats import (
    SPARRING_STANCES,
    _SPAR_ALL,
    _clean_chat_scope,
    _extract_context_usage,
    _hydrate_chat,
    _hydrate_project_summary,
    _resolve_chat_source,
    _resolve_project_id,
    _unique_project_slug,
    append_chat_message,
    create_chat,
    create_synth_project,
    delete_chat,
    delete_synth_project,
    get_synth_project,
    list_synth_projects,
    normalize_stance,
    pop_last_user_message,
    undo_chat_message,
    undo_sessions,
    update_chat,
    update_synth_project,
)
from .references import (
    REF_PREFIX_MAP,
    _FIGURE_PREFIX_RE,
    _FIGURES,
    _WIKILINK_RE,
    _score_match,
    get_note_links,
    parse_wikilink_prefix,
    resolve_reference,
    suggest_references,
)
from .sources import _hydrate_sources_batch, descendant_collection_ids, get_source, list_collections
from .workspace import Workspace, dump_json, refuse_remote, slugify, unique_slug


def _truncate_label(text: str, limit: int = 72) -> str:
    return truncate_label(text, limit)


class NoteConflictError(ValueError):
    """Raised when saving a note whose content changed since the caller loaded it."""

    def __init__(self, message: str, *, current: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.current = current


def _note_body_hash(title: str, body_md: str) -> str:
    from ._common import note_body_hash

    return note_body_hash(title, body_md)


def _unique_note_slug(conn: Any, base: str) -> str:
    """Return a unique note slug <= 50 chars, shortening the base before adding -N so suffixes are never truncated."""
    return unique_slug(conn, "notes", base, id_prefix="note", max_len=50, dynamic_suffix_fit=True, fallback="note")


_LINK_TOKENS = re.compile(r"\[\[[^\]]*\]\]|\[@[^\]]*\]")
_LINE_MARKERS = re.compile(r"^\s*(?:#{1,6}\s|>|[-*+]\s(?:\[[ xX]\]\s)?|\d+[.)]\s)+")
_SENTENCE_END = re.compile(r"(?<=[.!?])\s+")

VALID_NOTE_SCOPES = frozenset({"research", "grading"})


def _norm_note_scope(scope: str | None) -> str:
    clean = (scope or "research").strip().lower()
    if clean not in VALID_NOTE_SCOPES:
        raise ValueError(f"invalid note scope: {scope!r}; expected 'research' or 'grading'")
    return clean


def _statement_context(body_md: str, text: str) -> str | None:
    """The whole sentence(s) of a note holding `text`, normalised without links and list marks; None if it is gone."""
    def clean(line: str) -> str:
        return re.sub(r"\s+(?=[.,;:!?])", "", grounding.fold(_LINK_TOKENS.sub(" ", _LINE_MARKERS.sub("", line))))

    needle = " ".join(filter(None, map(clean, (text or "").splitlines())))
    if not needle:
        return None
    for line in map(clean, body_md.splitlines()):
        at = grounding.find(line, needle)
        if at < 0:
            continue
        cuts = [0, *(m.end() for m in _SENTENCE_END.finditer(line)), len(line)]
        start = max(c for c in cuts if c <= at)
        return line[start:min(c for c in cuts if c >= at + len(needle))].strip()
    return None


_MARK_SOURCE_KEYS = ("source_id", "slug", "source_slug", "source")


def _extract_mark_quote(q: Any, *, strict: bool = False) -> tuple[str, str, str] | None:
    """Extract `(quote_id, source_ref, quote_text)` from a note-mark quote entry."""
    if isinstance(q, str):
        ref = q.strip()
        if not ref.startswith("q-"):
            if strict:
                raise ValueError(f"mark quote string must be a quote id (q-...): {ref[:80]!r}")
            return None
        return ref, "", ""
    if isinstance(q, dict):
        qid = str(q.get("quote_id") or q.get("id") or "").strip()
        src_ref = next((str(v).strip() for k in _MARK_SOURCE_KEYS if (v := q.get(k))), "")
        qtxt = str(q.get("quote") or q.get("text") or "").strip()
        return qid, src_ref, qtxt
    if strict:
        raise ValueError("mark quote entry must be a quote id string or object")
    return None


def _verify_mark_quote_id(ws: Workspace, qid: str) -> str:
    qrow = ws.db.conn.execute("SELECT source_id, check_state, label, text, locator_type FROM quotes WHERE id = ?", (qid,)).fetchone()
    if qrow is None:
        raise ValueError(f"mark quote not found: {qid}")
    require_non_manuscript(ws.db.conn, qrow["source_id"], what="note marks")
    if qrow["check_state"] == "rejected":
        raise ValueError(f"mark quote is rejected: {qid}")
    if (qrow["label"] or "").strip().lower() == "critique":
        raise ValueError(f"mark quote is a critique and cannot be cited as evidence: {qid}")
    src = get_source(ws, qrow["source_id"])
    if knowledge_svc._is_abstract_only_quote(ws, src, qrow["text"], in_table=(qrow["locator_type"] == "table")):
        raise ValueError(
            "quotes from the Abstract cannot be used as evidence; cite the paper's body (Results, Discussion, Methods, or tables)"
        )
    return str(qrow["source_id"])


def live_marks(ws: Workspace, note: Any) -> list[dict[str, Any]]:
    """Point-check marks of a note; `stale` once their sentence was edited or something they cite is gone or refused."""
    raw_marks = json.loads(note["marks_json"] or "[]")
    if not isinstance(raw_marks, list):
        return []
    marks = [m for m in raw_marks if isinstance(m, dict)]
    for m in marks:
        context = _statement_context(note["body_md"] or "", str(m.get("text") or ""))
        stale = context is None or context != m.get("sentence", context)
        raw_items = m.get("items")
        if isinstance(raw_items, list):
            for iid in raw_items:
                it = ws.db.conn.execute("SELECT retracted, check_state FROM items WHERE id = ?", (str(iid),)).fetchone()
                stale = stale or it is None or bool(it["retracted"]) or it["check_state"] == "rejected"
        raw_quotes = m.get("quotes")
        if isinstance(raw_quotes, list):
            for q in raw_quotes:
                parsed = _extract_mark_quote(q)
                if parsed is None:
                    continue
                qid, src_ref, _ = parsed
                if qid:
                    qrow = ws.db.conn.execute(
                        "SELECT 1 FROM quotes qu JOIN sources s ON s.id = qu.source_id WHERE qu.id = ? AND qu.check_state != 'rejected' AND s.kind != 'manuscript'",
                        (qid,),
                    ).fetchone()
                    if qrow is None:
                        stale = True
                if src_ref:
                    srow = ws.db.conn.execute(
                        "SELECT 1 FROM sources WHERE ? IN (id, slug) AND kind != 'manuscript'",
                        (src_ref,),
                    ).fetchone()
                    if srow is None:
                        stale = True
        if stale:
            m["stale"] = True
    return marks


def _note_folder_tree_meta(
    ws: Workspace,
    *,
    scope: str = "research",
) -> tuple[dict[str, dict[str, Any]], dict[str | None, list[str]], dict[str, int]]:
    """Load note folders, children-by-parent map, and direct note counts per folder for one scope."""
    eff_scope = _norm_note_scope(scope)
    by_id: dict[str, dict[str, Any]] = {}
    children: dict[str | None, list[str]] = {}
    for r in ws.db.conn.execute("SELECT * FROM note_folders WHERE scope = ? ORDER BY name", (eff_scope,)).fetchall():
        d = dict(r)
        by_id[d["id"]] = d
    for fid, row in by_id.items():
        pid = row.get("parent_id")
        eff_pid = pid if pid in by_id and pid != fid else None
        children.setdefault(eff_pid, []).append(fid)
    direct_counts = {
        str(r["folder_id"]): int(r["cnt"])
        for r in ws.db.conn.execute(
            "SELECT folder_id, COUNT(*) AS cnt FROM notes WHERE scope = ? AND folder_id IS NOT NULL GROUP BY folder_id",
            (eff_scope,),
        ).fetchall()
    }
    return by_id, children, direct_counts


def _note_folder_path(fid: str, by_id: dict[str, dict[str, Any]]) -> tuple[str, int, list[dict[str, str]]]:
    return tree_path(fid, by_id, sep=" / ", include_self=True)


def _descendant_folder_ids(fid: str, children: dict[str | None, list[str]]) -> list[str]:
    return tree_descendants(fid, children)


def _resolve_folder_id(ws: Workspace, ref: str, *, scope: str | None = None) -> str:
    clean = str(ref or "").strip()
    if not clean:
        raise ValueError("folder_id cannot be empty")
    row = ws.db.conn.execute("SELECT id, scope FROM note_folders WHERE id = ?", (clean,)).fetchone()
    if row is None:
        raise LookupError(f"note folder not found: {ref}")
    if scope is not None and (row["scope"] or "research") != _norm_note_scope(scope):
        raise ValueError(f"note folder {ref} belongs to a different workspace mode")
    return str(row["id"])


def _clean_folder_name(raw: str) -> str:
    name = " ".join(str(raw or "").split()).strip()
    if not name:
        raise ValueError("folder name cannot be empty")
    if len(name) > 120:
        raise ValueError("folder name cannot exceed 120 characters")
    if "/" in name or "\\" in name:
        raise ValueError("folder name cannot contain '/' or '\\'")
    return name


def _check_sibling_folder_unique(
    conn: Any,
    name: str,
    parent_id: str | None,
    *,
    scope: str = "research",
    exclude_id: str | None = None,
    exclude_ids: set[str] | None = None,
) -> None:
    eff_scope = _norm_note_scope(scope)
    if parent_id is None:
        rows = conn.execute(
            "SELECT id FROM note_folders WHERE scope = ? AND parent_id IS NULL AND lower(name) = lower(?)",
            (eff_scope, name),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT id FROM note_folders WHERE scope = ? AND parent_id = ? AND lower(name) = lower(?)",
            (eff_scope, parent_id, name),
        ).fetchall()
    ignored = set(exclude_ids or ())
    if exclude_id is not None:
        ignored.add(exclude_id)
    for r in rows:
        if str(r["id"]) not in ignored:
            raise ValueError(f"a folder named {name!r} already exists here")


def list_note_folders(ws: Workspace, *, scope: str = "research") -> list[dict[str, Any]]:
    """List all note folders in a scope with path, depth, direct_count, and recursive total_count."""
    eff_scope = _norm_note_scope(scope)
    by_id, children, direct_counts = _note_folder_tree_meta(ws, scope=eff_scope)
    out: list[dict[str, Any]] = []
    for fid, row in by_id.items():
        path, depth, _ = _note_folder_path(fid, by_id)
        desc = _descendant_folder_ids(fid, children)
        direct_cnt = direct_counts.get(fid, 0)
        total_cnt = sum(direct_counts.get(d, 0) for d in desc)
        out.append({
            **row,
            "scope": row.get("scope") or eff_scope,
            "parent_id": row.get("parent_id"),
            "path": path,
            "depth": depth,
            "child_count": len(children.get(fid, [])),
            "direct_count": direct_cnt,
            "total_count": total_cnt,
        })
    out.sort(key=lambda f: (f["path"].lower(), f["name"].lower()))
    return out


def create_note_folder(
    ws: Workspace,
    name: str,
    *,
    parent_id: str | None = None,
    scope: str = "research",
    actor: Actor = "human",
) -> dict[str, Any]:
    """Create a note folder (human-only)."""
    if actor != "human":
        raise AuthorityError("managing note folders is human-only")
    eff_scope = _norm_note_scope(scope)
    clean = _clean_folder_name(name)
    resolved_pid = _resolve_folder_id(ws, parent_id, scope=eff_scope) if (parent_id and str(parent_id).strip()) else None
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="note_folder_create", summary=f"folder {clean}") as tx:
        _check_sibling_folder_unique(tx.conn, clean, resolved_pid, scope=eff_scope)
        fid = short_id("nf", {"name": clean, "parent_id": resolved_pid, "scope": eff_scope, "ts": ts, "nonce": secrets.token_hex(3)})
        while tx.fetch_one("note_folders", {"id": fid}) is not None:
            fid = short_id("nf", {"name": clean, "parent_id": resolved_pid, "scope": eff_scope, "ts": ts, "nonce": secrets.token_hex(4)})
        tx.insert_row(
            "note_folders",
            {"id": fid, "parent_id": resolved_pid, "name": clean, "scope": eff_scope, "created_at": ts, "updated_at": ts},
            {"id": fid},
        )
    return next(f for f in list_note_folders(ws, scope=eff_scope) if f["id"] == fid)


def update_note_folder(
    ws: Workspace,
    ref: str,
    *,
    name: str | None = None,
    parent_id: str | None = None,
    clear_parent: bool = False,
    scope: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Rename and/or move a note folder with cycle prevention (human-only)."""
    if actor != "human":
        raise AuthorityError("managing note folders is human-only")
    fid = _resolve_folder_id(ws, ref, scope=scope)
    row = ws.db.conn.execute("SELECT scope FROM note_folders WHERE id = ?", (fid,)).fetchone()
    if row is None:
        raise LookupError(f"note folder not found: {ref}")
    eff_scope = row["scope"] or "research"
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="note_folder_update", summary=f"update folder {fid}") as tx:
        by_id, children, _ = _note_folder_tree_meta(ws, scope=eff_scope)
        if fid not in by_id:
            raise LookupError(f"note folder not found: {ref}")
        existing = by_id[fid]
        next_name = _clean_folder_name(name) if name is not None else str(existing["name"])
        next_pid = existing.get("parent_id")
        if clear_parent:
            next_pid = None
        elif parent_id is not None:
            if str(parent_id).strip():
                cand_pid = _resolve_folder_id(ws, parent_id, scope=eff_scope)
                if cand_pid in _descendant_folder_ids(fid, children):
                    raise ValueError("cannot move a folder into itself or one of its subfolders")
                next_pid = cand_pid
            else:
                next_pid = None
        _check_sibling_folder_unique(tx.conn, next_name, next_pid, scope=eff_scope, exclude_id=fid)
        tx.update_row("note_folders", {"id": fid}, {"name": next_name, "parent_id": next_pid, "updated_at": ts})
    return next(f for f in list_note_folders(ws, scope=eff_scope) if f["id"] == fid)


def delete_note_folder(ws: Workspace, ref: str, *, scope: str | None = None, actor: Actor = "human") -> dict[str, Any]:
    """Delete a note folder, reparenting its direct subfolders and notes up to its parent (human-only)."""
    if actor != "human":
        raise AuthorityError("managing note folders is human-only")
    fid = _resolve_folder_id(ws, ref, scope=scope)
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="note_folder_delete", summary=f"delete folder {fid}") as tx:
        row = tx.fetch_one("note_folders", {"id": fid})
        if row is None:
            raise LookupError(f"note folder not found: {ref}")
        eff_scope = row.get("scope") or "research"
        parent_id = row.get("parent_id")
        child_folders = tx.conn.execute("SELECT id, name FROM note_folders WHERE parent_id = ? AND scope = ?", (fid, eff_scope)).fetchall()
        for cf in child_folders:
            # Ensure no sibling name collision in target parent by disambiguating if needed
            cand_name = str(cf["name"])
            base_name = cand_name
            suffix = 2
            while True:
                try:
                    _check_sibling_folder_unique(
                        tx.conn,
                        cand_name,
                        parent_id,
                        scope=eff_scope,
                        exclude_ids={str(cf["id"]), fid},
                    )
                    break
                except ValueError:
                    tag = f" ({suffix})"
                    cand_name = f"{base_name[: max(1, 120 - len(tag))]}{tag}"
                    suffix += 1
            tx.update_row(
                "note_folders",
                {"id": cf["id"]},
                {"parent_id": parent_id, "name": cand_name, "updated_at": ts},
            )
        for nr in tx.conn.execute("SELECT id FROM notes WHERE folder_id = ?", (fid,)).fetchall():
            tx.update_row("notes", {"id": nr["id"]}, {"folder_id": parent_id, "updated_at": ts})
        tx.delete_row("note_folders", {"id": fid})
    return {"deleted": True, "id": fid, "reparented_to": parent_id}


def _hydrate_note(
    ws: Workspace,
    row: Any,
    *,
    folder_paths: dict[str, str] | None = None,
    version_counts: dict[str, int] | None = None,
    proj_map: dict[str, tuple[str, str]] | None = None,
) -> dict[str, Any]:
    d = dict(row)
    eff_scope = d.get("scope") or "research"
    d["scope"] = eff_scope
    d["marks"] = [] if eff_scope == "grading" else live_marks(ws, d)
    d["body_hash"] = _note_body_hash(d["title"], d["body_md"] or "")
    d["include_in_evidence"] = False if eff_scope == "grading" else bool(d.get("include_in_evidence"))
    if version_counts is not None:
        d["version_count"] = version_counts.get(d["id"], 0)
    else:
        cnt_row = ws.db.conn.execute(
            "SELECT COUNT(*) FROM note_versions WHERE note_id = ?",
            (d["id"],),
        ).fetchone()
        d["version_count"] = int(cnt_row[0]) if cnt_row else 0
    pid = d.get("project_id")
    if pid and eff_scope == "research":
        if proj_map is not None:
            pt, ps = proj_map.get(pid, ("", ""))
            d["project_title"] = pt
            d["project_slug"] = ps
        else:
            prow = ws.db.conn.execute("SELECT title, slug FROM synth_projects WHERE id = ?", (pid,)).fetchone()
            d["project_title"] = prow["title"] if prow else ""
            d["project_slug"] = prow["slug"] if prow else ""
    else:
        d["project_title"] = ""
        d["project_slug"] = ""
    fid = d.get("folder_id")
    if fid:
        if folder_paths is not None:
            d["folder_path"] = folder_paths.get(str(fid), "")
        else:
            by_id, _, _ = _note_folder_tree_meta(ws, scope=eff_scope)
            d["folder_path"] = _note_folder_path(str(fid), by_id)[0] if str(fid) in by_id else ""
    else:
        d["folder_id"] = None
        d["folder_path"] = ""
    return d


def list_notes(
    ws: Workspace,
    *,
    project_id: str | None = None,
    folder_id: str | None = None,
    include_subfolders: bool = True,
    scope: str = "research",
) -> list[dict[str, Any]]:
    """List notes for one scope ('research' or 'grading')."""
    eff_scope = _norm_note_scope(scope)
    by_id, children, _ = _note_folder_tree_meta(ws, scope=eff_scope)
    folder_paths = {fid: _note_folder_path(fid, by_id)[0] for fid in by_id}
    clauses: list[str] = ["scope = ?"]
    params: list[Any] = [eff_scope]
    if project_id and eff_scope == "research":
        clauses.append("project_id = ?")
        params.append(project_id)
    if folder_id is not None:
        if folder_id == "":
            clauses.append("folder_id IS NULL")
        else:
            fids = _descendant_folder_ids(folder_id, children) if include_subfolders else [folder_id]
            clauses.append(f"folder_id IN ({JSON_EACH_SQL})")
            params.append(json_id_array(fids))
    where = f" WHERE {' AND '.join(clauses)}"
    rows = ws.db.conn.execute(f"SELECT * FROM notes{where} ORDER BY updated_at DESC", params).fetchall()
    counts = {
        r["note_id"]: int(r["cnt"])
        for r in ws.db.conn.execute("SELECT note_id, COUNT(*) AS cnt FROM note_versions GROUP BY note_id").fetchall()
    }
    proj_map = {
        r["id"]: (r["title"], r["slug"])
        for r in ws.db.conn.execute("SELECT id, title, slug FROM synth_projects").fetchall()
    } if eff_scope == "research" else {}
    return [
        _hydrate_note(ws, r, folder_paths=folder_paths, version_counts=counts, proj_map=proj_map)
        for r in rows
    ]


def get_note(ws: Workspace, ref: str, *, scope: str | None = None) -> dict[str, Any]:
    """Fetch one note by id or slug, optionally enforcing its scope."""
    row = ws.db.conn.execute("SELECT * FROM notes WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"note not found: {ref}")
    if scope is not None and (row["scope"] or "research") != _norm_note_scope(scope):
        raise LookupError(f"note not found: {ref}")
    return _hydrate_note(ws, row)


def _insert_note_row(
    tx: Any, *, slug: str, title: str, fallback_title: str, body_md: str,
    project_id: str | None, folder_id: str | None, scope: str = "research",
    include_in_evidence: bool, prov: Any, ts: str,
) -> dict[str, Any]:
    nid = short_id("note", slug)
    return tx.insert_row(
        "notes",
        {
            "id": nid, "slug": slug, "title": title.strip() or fallback_title, "body_md": body_md,
            "marks_json": "[]", "project_id": project_id, "folder_id": folder_id,
            "scope": scope,
            "include_in_evidence": 1 if include_in_evidence else 0,
            "owner": prov.owner, "origin_actor": prov.origin_actor, "origin_model": prov.origin_model,
            "approved_at": prov.approved_at, "created_at": ts, "updated_at": ts,
        },
        {"id": nid},
    )


def upsert_note(
    ws: Workspace,
    slug: str,
    *,
    title: str = "",
    body_md: str = "",
    project_id: str | None = None,
    clear_project: bool = False,
    folder_id: str | None = None,
    clear_folder: bool = False,
    scope: str = "research",
    include_in_evidence: bool | None = None,
    create_only: bool = False,
    expected_hash: str | None = None,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    eff_scope = _norm_note_scope(scope)
    if eff_scope == "grading":
        if actor != "human":
            raise AuthorityError("grading notes are human-only")
        if include_in_evidence:
            raise ValueError("grading notes cannot be included in research evidence")
        if project_id is not None and str(project_id).strip():
            raise ValueError("grading notes cannot be assigned to a synthesis project")
    if actor == "agent":
        if include_in_evidence is not None:
            raise AuthorityError("including notes in evidence is human-only")
        refuse_remote(title, where="note_write.title")
        refuse_remote(body_md, where="note_write.body_md")
    clean_slug = slugify(slug)
    ts = now_iso()
    prov = new_provenance(actor, model=model, ts=ts)
    resolved_pid: str | None = None
    if project_id is not None and str(project_id).strip():
        resolved_pid = _resolve_project_id(ws, str(project_id).strip())
    resolved_fid: str | None = None
    if folder_id is not None and str(folder_id).strip():
        resolved_fid = _resolve_folder_id(ws, str(folder_id).strip(), scope=eff_scope)
    ev_flag = bool(eff_scope == "research" and actor == "human" and include_in_evidence)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="note_save", summary=f"note {clean_slug}") as tx:
        if create_only:
            final_slug = _unique_note_slug(tx.conn, slug)
            row = _insert_note_row(
                tx, slug=final_slug, title=title, fallback_title=final_slug, body_md=body_md,
                project_id=resolved_pid, folder_id=resolved_fid, scope=eff_scope, include_in_evidence=ev_flag, prov=prov, ts=ts,
            )
        else:
            existing = tx.conn.execute("SELECT * FROM notes WHERE slug = ? OR id = ?", (clean_slug, slug)).fetchone()
            if existing is not None and (existing["scope"] or "research") != eff_scope:
                raise ValueError(f"note slug {existing['slug']!r} belongs to another workspace mode")
            if expected_hash is not None:
                if existing is not None:
                    cur_hash = _note_body_hash(existing["title"], existing["body_md"] or "")
                    if expected_hash != cur_hash:
                        raise NoteConflictError(
                            "note was modified since you loaded it",
                            current={**dict(existing), "body_hash": cur_hash},
                        )
                elif expected_hash != "":
                    raise NoteConflictError("note no longer exists")
            if existing:
                require_write_permission(dict(existing), actor, entity=f"note {existing['slug']}")
                upd: dict[str, Any] = {"title": title.strip() or existing["title"], "body_md": body_md, "updated_at": ts}
                if actor == "human":
                    upd["owner"] = "human"
                    upd["approved_at"] = existing["approved_at"] or ts
                if clear_project:
                    upd["project_id"] = None
                elif project_id is not None:
                    upd["project_id"] = resolved_pid
                if clear_folder:
                    upd["folder_id"] = None
                elif folder_id is not None:
                    upd["folder_id"] = resolved_fid
                if include_in_evidence is not None and eff_scope == "research":
                    upd["include_in_evidence"] = 1 if include_in_evidence else 0
                row = tx.update_row("notes", {"id": existing["id"]}, upd)
            else:
                row = _insert_note_row(
                    tx, slug=clean_slug, title=title, fallback_title=clean_slug, body_md=body_md,
                    project_id=resolved_pid, folder_id=resolved_fid, scope=eff_scope, include_in_evidence=ev_flag, prov=prov, ts=ts,
                )
        index_note(tx, row)
    return _hydrate_note(ws, row)


def update_note_meta(
    ws: Workspace,
    ref: str,
    *,
    title: str | None = None,
    folder_id: str | None = None,
    clear_folder: bool = False,
    project_id: str | None = None,
    clear_project: bool = False,
    include_in_evidence: bool | None = None,
    scope: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Update a note's title, folder, project, or evidence flag without touching body_md (human-only)."""
    if actor != "human":
        raise AuthorityError("updating note metadata is human-only")
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="note_meta", summary=f"note meta {ref}") as tx:
        existing = tx.conn.execute("SELECT * FROM notes WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
        if existing is None:
            raise LookupError(f"note not found: {ref}")
        existing_scope = existing["scope"] or "research"
        if scope is not None and existing_scope != _norm_note_scope(scope):
            raise LookupError(f"note not found: {ref}")
        if existing_scope == "grading":
            if include_in_evidence:
                raise ValueError("grading notes cannot be included in research evidence")
            if project_id is not None and str(project_id).strip():
                raise ValueError("grading notes cannot be assigned to a synthesis project")
        resolved_pid: str | None = None
        if project_id is not None and str(project_id).strip():
            resolved_pid = _resolve_project_id(ws, str(project_id).strip())
        resolved_fid: str | None = None
        if folder_id is not None and str(folder_id).strip():
            resolved_fid = _resolve_folder_id(ws, str(folder_id).strip(), scope=existing_scope)
        upd: dict[str, Any] = {"updated_at": ts}
        if title is not None:
            clean_title = title.strip()
            if not clean_title:
                raise ValueError("note title cannot be empty")
            upd["title"] = clean_title
            upd["owner"] = "human"
            upd["approved_at"] = existing["approved_at"] or ts
        if clear_folder:
            upd["folder_id"] = None
        elif folder_id is not None:
            upd["folder_id"] = resolved_fid
        if clear_project:
            upd["project_id"] = None
        elif project_id is not None:
            upd["project_id"] = resolved_pid
        if include_in_evidence is not None and existing_scope == "research":
            upd["include_in_evidence"] = 1 if include_in_evidence else 0
            if include_in_evidence:
                upd["owner"] = "human"
                upd["approved_at"] = existing["approved_at"] or ts
        row = tx.update_row("notes", {"id": existing["id"]}, upd)
        if title is not None or include_in_evidence is not None:
            index_note(tx, row)
    return _hydrate_note(ws, row)


def append_to_note(
    ws: Workspace,
    ref: str,
    text: str,
    *,
    create_title: str | None = None,
    project_id: str | None = None,
    folder_id: str | None = None,
    scope: str = "research",
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """Append markdown prose or a cited excerpt to an existing note (agents may only append to AI-owned research notes)."""
    eff_scope = _norm_note_scope(scope)
    if eff_scope == "grading":
        if actor != "human":
            raise AuthorityError("grading notes are human-only")
        if project_id and str(project_id).strip():
            raise ValueError("grading notes cannot be assigned to a synthesis project")
    chunk = str(text or "").strip()
    if not chunk:
        raise ValueError("text to append cannot be empty")
    if actor == "agent":
        refuse_remote(chunk, where="note_write.body_md")
        if create_title is not None:
            refuse_remote(create_title, where="note_write.title")
    clean_slug = slugify(ref)
    resolved_pid: str | None = None
    if project_id and str(project_id).strip():
        resolved_pid = _resolve_project_id(ws, str(project_id).strip())
    resolved_fid: str | None = None
    if folder_id and str(folder_id).strip():
        resolved_fid = _resolve_folder_id(ws, str(folder_id).strip(), scope=eff_scope)
    ts = now_iso()
    prov = new_provenance(actor, model=model, ts=ts)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="note_append", summary=f"append {clean_slug}") as tx:
        row = tx.conn.execute(
            "SELECT * FROM notes WHERE scope = ? AND (id = ? OR slug = ? OR slug = ?)",
            (eff_scope, ref, ref, clean_slug),
        ).fetchone()
        if row is None:
            other = tx.conn.execute(
                "SELECT slug FROM notes WHERE id = ? OR slug = ? OR slug = ?",
                (ref, ref, clean_slug),
            ).fetchone()
            if create_title is None:
                if other is not None:
                    raise ValueError(f"note {ref!r} belongs to another workspace mode")
                raise LookupError(f"note not found: {ref}")
            final_slug = _unique_note_slug(tx.conn, clean_slug) if other is not None else clean_slug
            updated = _insert_note_row(
                tx, slug=final_slug, title=create_title, fallback_title=ref, body_md=chunk,
                project_id=resolved_pid, folder_id=resolved_fid, scope=eff_scope, include_in_evidence=False, prov=prov, ts=ts,
            )
        else:
            require_write_permission(dict(row), actor, entity=f"note {row['slug']}")
            cur = row["body_md"] or ""
            new_body = f"{cur.rstrip()}\n\n{chunk}" if cur.strip() else chunk
            upd: dict[str, Any] = {"body_md": new_body, "updated_at": ts}
            if actor == "human":
                upd["owner"] = "human"
                upd["approved_at"] = row["approved_at"] or ts
            if resolved_pid and not row["project_id"]:
                upd["project_id"] = resolved_pid
            if resolved_fid and not row["folder_id"]:
                upd["folder_id"] = resolved_fid
            updated = tx.update_row("notes", {"id": row["id"]}, upd)
        index_note(tx, updated)
    return _hydrate_note(ws, updated)


def approve_note(ws: Workspace, ref: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Promote an AI-created note to human ownership while preserving origin provenance."""
    if actor != "human":
        raise AuthorityError("approving notes is human-only")
    row = ws.db.conn.execute("SELECT id FROM notes WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"note not found: {ref}")
    with ws.db.transaction(actor="human", tool="note_approve", summary=f"approve note {ref}") as tx:
        updated = promote_record_to_human(tx, "notes", {"id": row["id"]})
    return _hydrate_note(ws, updated)


def note_links(body_md: str) -> list[str]:
    """Targets of all [[wikilinks]] in a note body, in order (stripping live-figure map:/compare: prefixes)."""
    return [_FIGURE_PREFIX_RE.sub("", m.strip()) for m in _WIKILINK_RE.findall(body_md or "")]


def get_note_linked_sources(ws: Workspace, ref: str) -> list[dict[str, Any]]:
    """Parse [[slug...]], [[col:...]], [[item_id]], and [[quote_id]] wikilinks from a note body and resolve matching non-manuscript sources."""
    note = get_note(ws, ref)
    if note.get("scope") == "grading":
        return []
    body = note.get("body_md") or ""
    source_ids: list[str] = []
    seen: set[str] = set()

    def _add_if_evidence(sid: str | None) -> None:
        if not sid or sid in seen:
            return
        srow = ws.db.conn.execute("SELECT id, kind FROM sources WHERE id = ?", (sid,)).fetchone()
        if srow is not None and srow["kind"] != "manuscript":
            seen.add(srow["id"])
            source_ids.append(srow["id"])

    def _collect_item_sources(item_id: str, visited: set[str]) -> None:
        if item_id in visited:
            return
        visited.add(item_id)
        irow = ws.db.conn.execute(
            "SELECT id, kind, source_id, about_source_id FROM items WHERE id = ?",
            (item_id,),
        ).fetchone()
        if irow is None:
            return
        _add_if_evidence(irow["source_id"])
        _add_if_evidence(irow["about_source_id"])
        for qr in ws.db.conn.execute(
            "SELECT DISTINCT q.source_id FROM item_quotes iq JOIN quotes q ON q.id = iq.quote_id WHERE iq.item_id = ?",
            (irow["id"],),
        ).fetchall():
            _add_if_evidence(qr["source_id"])
        if irow["kind"] in ("synthesized", "model"):
            for rrow in ws.db.conn.execute(
                "SELECT dst_item_id AS rel_id FROM item_relations WHERE src_item_id = ? AND rel IN ('supports', 'contests') "
                "UNION "
                "SELECT src_item_id AS rel_id FROM item_relations WHERE dst_item_id = ? AND rel IN ('supports', 'contests')",
                (irow["id"], irow["id"]),
            ).fetchall():
                _collect_item_sources(rrow["rel_id"], visited)

    for tok in note_links(body):
        if not tok:
            continue
        prefixed = parse_wikilink_prefix(tok)
        if prefixed is not None:
            pkind, pref = prefixed
            if pkind == "collection" and pref:
                crow = ws.db.conn.execute(
                    "SELECT id FROM collections WHERE id = ? OR lower(name) = lower(?)",
                    (pref, pref),
                ).fetchone()
                if crow is not None:
                    all_cids = descendant_collection_ids(ws, [crow["id"]]) or [crow["id"]]
                    for sr in ws.db.conn.execute(
                        f"SELECT DISTINCT sc.source_id FROM source_collections sc "
                        f"JOIN sources s ON s.id = sc.source_id "
                        f"WHERE sc.collection_id IN ({JSON_EACH_SQL}) AND s.kind != 'manuscript' "
                        f"ORDER BY s.year DESC, s.title ASC",
                        (json_id_array(all_cids),),
                    ).fetchall():
                        _add_if_evidence(sr["source_id"])
            continue
        srow = ws.db.conn.execute(
            "SELECT id, kind FROM sources WHERE slug = ? OR id = ?",
            (tok, tok),
        ).fetchone()
        if srow is not None:
            if srow["kind"] != "manuscript" and srow["id"] not in seen:
                seen.add(srow["id"])
                source_ids.append(srow["id"])
            continue
        irow = ws.db.conn.execute(
            "SELECT id FROM items WHERE id = ?",
            (tok,),
        ).fetchone()
        if irow is not None:
            _collect_item_sources(irow["id"], set())
            continue
        qrow = ws.db.conn.execute("SELECT source_id FROM quotes WHERE id = ?", (tok,)).fetchone()
        if qrow is not None:
            _add_if_evidence(qrow["source_id"])

    if not source_ids:
        return []
    rows_by_id = {
        str(r["id"]): dict(r)
        for r in ws.db.conn.execute(
            f"SELECT * FROM sources WHERE id IN ({JSON_EACH_SQL})",
            (json_id_array(source_ids),),
        ).fetchall()
    }
    ordered_rows = [rows_by_id[sid] for sid in source_ids if sid in rows_by_id]
    return _hydrate_sources_batch(ws, ordered_rows)


def delete_note(ws: Workspace, ref: str, *, actor: Actor = "human") -> None:
    if actor != "human":
        raise AuthorityError("deleting notes is human-only")
    row = ws.db.conn.execute("SELECT id, slug FROM notes WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"note not found: {ref}")
    deleted_refs = {str(row["id"]), str(row["slug"])}
    with ws.db.transaction(actor="human", tool="note_delete", summary=f"delete note {ref}") as tx:
        for vrow in tx.conn.execute(
            "SELECT id FROM note_versions WHERE note_id = ? ORDER BY version_no DESC",
            (row["id"],),
        ).fetchall():
            tx.delete_row("note_versions", {"id": vrow["id"]})
        for crow in tx.conn.execute("SELECT id, note_id, scope_json FROM chats").fetchall():
            updates: dict[str, Any] = {}
            if crow["note_id"] == row["id"]:
                updates["note_id"] = None
            raw_scope = crow["scope_json"] or "{}"
            try:
                scope = json.loads(raw_scope)
            except ValueError:
                scope = None
            if isinstance(scope, dict) and isinstance(scope.get("note_ids"), list):
                orig_ids = scope["note_ids"]
                filtered_ids = [x for x in orig_ids if str(x) not in deleted_refs]
                if len(filtered_ids) != len(orig_ids):
                    next_scope = dict(scope)
                    if filtered_ids:
                        next_scope["note_ids"] = filtered_ids
                    else:
                        next_scope.pop("note_ids", None)
                    updates["scope_json"] = dump_json(next_scope)
            if updates:
                tx.update_row("chats", {"id": crow["id"]}, updates)
        tx.delete_row("notes", {"id": row["id"]})
        delete_search_unit(tx, f"note:{row['id']}")


def _verify_mark_quotes(ws: Workspace, mark: dict[str, Any]) -> None:
    """Verify every verbatim quote attached to a point-check mark against its non-manuscript source."""
    raw_quotes = mark.get("quotes")
    if raw_quotes is None:
        return
    if not isinstance(raw_quotes, list):
        raise ValueError("mark quotes must be a list")
    for q in raw_quotes:
        parsed = _extract_mark_quote(q, strict=True)
        assert parsed is not None
        qid, src_ref, qtxt = parsed
        q_src_id = _verify_mark_quote_id(ws, qid) if qid else None
        src: dict[str, Any] | None = None
        if src_ref:
            src = get_source(ws, src_ref)
            require_non_manuscript(ws.db.conn, src["id"], what="note marks")
            if q_src_id and src["id"] != q_src_id:
                raise ValueError(f"mark quote {qid} does not belong to source {src['slug']}")
        if not qid and not qtxt:
            raise ValueError("mark quote requires quote_id or verbatim quote text")
        if not qtxt:
            continue
        if src is None and q_src_id:
            src = get_source(ws, q_src_id)
        if src is None:
            raise ValueError(f"mark quote requires source_id or slug: {qtxt[:80]!r}")
        raw_page = q.get("page") if isinstance(q, dict) else None
        page = raw_page if isinstance(raw_page, int) and not isinstance(raw_page, bool) else None
        try:
            knowledge_svc.verify_quote_in_source(ws, src, qtxt, page, actor="agent")
        except ValueError as exc:
            if "Abstract" in str(exc):
                raise
            raise ValueError(f"mark quote not found verbatim in {src['slug']}: {qtxt[:80]!r}") from exc


def set_note_marks(ws: Workspace, note_ref: str, marks: list[dict[str, Any]], *, session_id: str | None = None) -> dict[str, Any]:
    """Attach point-check marks to a user note without altering the user's prose.

    Each new mark remembers the sentence it judged and verifies any attached verbatim quotes;
    marks handed back (`sentence`, `stale`) keep theirs.
    """
    forbid_user_keys(marks, "marks")
    row = ws.db.conn.execute("SELECT * FROM notes WHERE (id = ? OR slug = ?) AND scope = 'research'", (note_ref, note_ref)).fetchone()
    if row is None:
        raise LookupError(f"note not found: {note_ref}")
    raw_existing = json.loads(row["marks_json"] or "[]")
    existing = {
        dump_json({k: v for k, v in m.items() if k != "stale"})
        for m in (raw_existing if isinstance(raw_existing, list) else [])
        if isinstance(m, dict)
    }
    if not isinstance(marks, list) or not all(isinstance(m, dict) for m in marks):
        raise ValueError("marks must be a list of objects")
    kept = [{k: v for k, v in m.items() if k != "stale"} for m in marks]
    for m in kept:
        raw_items = m.get("items")
        if raw_items is not None:
            if not isinstance(raw_items, list) or not all(isinstance(x, str) and x.strip() for x in raw_items):
                raise ValueError("mark 'items' must be a list of non-empty strings")
        raw_quotes = m.get("quotes")
        if raw_quotes is not None and not isinstance(raw_quotes, list):
            raise ValueError("mark quotes must be a list")
        if dump_json(m) in existing:
            continue
        text = str(m.get("text") or "")
        if (sentence := _statement_context(row["body_md"] or "", text)) is None:
            raise ValueError(f"statement not found verbatim in the note: {text[:80]!r}")
        _verify_mark_quotes(ws, m)
        m["sentence"] = sentence
    with ws.db.transaction(actor="agent", session_id=session_id, tool="note_marks", summary=f"marks on {row['slug']}") as tx:
        updated = tx.update_row("notes", {"id": row["id"]}, {"marks_json": dump_json(kept), "updated_at": now_iso()})
    return _hydrate_note(ws, updated)


# --- Explicit Named Note Versions & Diff ---

def _line_diff_counts(old_text: str, new_text: str) -> tuple[int, int]:
    old_lines = old_text.splitlines()
    new_lines = new_text.splitlines()
    sm = difflib.SequenceMatcher(None, old_lines, new_lines)
    added = 0
    removed = 0
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag in ("insert", "replace"):
            added += j2 - j1
        if tag in ("delete", "replace"):
            removed += i2 - i1
    return added, removed


def list_note_versions(ws: Workspace, ref: str) -> list[dict[str, Any]]:
    """Return explicitly saved versions of a note, newest first, with line change counts."""
    note = get_note(ws, ref)
    rows = ws.db.conn.execute(
        "SELECT * FROM note_versions WHERE note_id = ? ORDER BY version_no ASC",
        (note["id"],),
    ).fetchall()
    out: list[dict[str, Any]] = []
    prev_body = ""
    for r in rows:
        d = dict(r)
        body = d["body_md"] or ""
        added, removed = _line_diff_counts(prev_body, body) if out else (len(body.splitlines()), 0)
        d["line_count"] = len(body.splitlines())
        d["added_lines"] = added
        d["removed_lines"] = removed
        prev_body = body
        out.append(d)
    out.reverse()
    return out


def get_note_version(ws: Workspace, ref: str, version_id: str) -> dict[str, Any]:
    """Fetch one saved version belonging to a note."""
    note = get_note(ws, ref)
    row = ws.db.conn.execute(
        "SELECT * FROM note_versions WHERE id = ? AND note_id = ?",
        (version_id, note["id"]),
    ).fetchone()
    if row is None:
        raise LookupError(f"note version not found: {version_id}")
    d = dict(row)
    d["line_count"] = len((d["body_md"] or "").splitlines())
    return d


def create_note_version(
    ws: Workspace,
    ref: str,
    *,
    name: str = "",
    description: str = "",
    actor: Actor = "human",
) -> dict[str, Any]:
    """Explicitly save a named version snapshot of a note (human-only)."""
    if actor != "human":
        raise AuthorityError("note versions are human-only")
    clean_name = (name or "").strip()
    clean_desc = (description or "").strip()
    if not clean_name and clean_desc:
        clean_name = clean_desc[:80]
    if not clean_name:
        raise ValueError("version name or description is required")
    if len(clean_name) > 160:
        raise ValueError("version name cannot exceed 160 characters")
    if len(clean_desc) > 2000:
        raise ValueError("version description cannot exceed 2000 characters")
    note = get_note(ws, ref)
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="note_version_create", summary=f"version {note['slug']}: {clean_name}") as tx:
        cur_note = tx.fetch_one("notes", {"id": note["id"]})
        if cur_note is None:
            raise LookupError(f"note not found: {ref}")
        next_row = tx.conn.execute(
            "SELECT COALESCE(MAX(version_no), 0) + 1 AS next_no FROM note_versions WHERE note_id = ?",
            (note["id"],),
        ).fetchone()
        version_no = int(next_row["next_no"])
        vid = short_id("nv", {"note_id": note["id"], "version_no": version_no, "ts": ts})
        title = cur_note["title"]
        body_md = cur_note["body_md"] or ""
        bhash = _note_body_hash(title, body_md)
        row = tx.insert_row(
            "note_versions",
            {
                "id": vid,
                "note_id": note["id"],
                "version_no": version_no,
                "name": clean_name,
                "description": clean_desc,
                "title": title,
                "body_md": body_md,
                "body_hash": bhash,
                "created_at": ts,
            },
            {"id": vid},
        )
    return {**row, "line_count": len((row["body_md"] or "").splitlines())}


def update_note_version(
    ws: Workspace,
    ref: str,
    version_id: str,
    *,
    name: str | None = None,
    description: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Update a saved note version's name or description (human-only)."""
    if actor != "human":
        raise AuthorityError("note versions are human-only")
    existing = get_note_version(ws, ref, version_id)
    new_name = existing["name"] if name is None else name.strip()
    new_desc = existing["description"] if description is None else description.strip()
    if not new_name:
        raise ValueError("version name cannot be empty")
    if len(new_name) > 160:
        raise ValueError("version name cannot exceed 160 characters")
    if len(new_desc) > 2000:
        raise ValueError("version description cannot exceed 2000 characters")
    with ws.db.transaction(actor="human", tool="note_version_update", summary=f"rename version {version_id}") as tx:
        updated = tx.update_row(
            "note_versions",
            {"id": version_id},
            {"name": new_name, "description": new_desc},
        )
    return {**updated, "line_count": len((updated["body_md"] or "").splitlines())}


def delete_note_version(ws: Workspace, ref: str, version_id: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete one saved version of a note (human-only)."""
    if actor != "human":
        raise AuthorityError("note versions are human-only")
    _ = get_note_version(ws, ref, version_id)
    with ws.db.transaction(actor="human", tool="note_version_delete", summary=f"delete version {version_id}") as tx:
        tx.delete_row("note_versions", {"id": version_id})
    return {"deleted": True, "id": version_id}


def restore_note_version(
    ws: Workspace,
    ref: str,
    version_id: str,
    *,
    save_current_name: str | None = None,
    save_current_description: str = "",
    actor: Actor = "human",
) -> dict[str, Any]:
    """Restore a saved note version to the live note (human-only; never creates unnamed auto-versions)."""
    if actor != "human":
        raise AuthorityError("note versions are human-only")
    note = get_note(ws, ref)
    target = get_note_version(ws, ref, version_id)
    saved_before_id: str | None = None
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="note_version_restore", summary=f"restore {note['slug']} to v{target['version_no']}") as tx:
        if save_current_name is not None and save_current_name.strip():
            snap = create_note_version(
                ws,
                note["id"],
                name=save_current_name.strip(),
                description=save_current_description.strip(),
                actor="human",
            )
            saved_before_id = snap["id"]
        cur_note = tx.fetch_one("notes", {"id": note["id"]})
        note_updates: dict[str, Any] = {
            "title": target["title"],
            "body_md": target["body_md"],
            "owner": "human",
            "approved_at": (cur_note["approved_at"] if cur_note is not None else None) or ts,
            "updated_at": ts,
        }
        if cur_note is not None and (cur_note["body_md"] or "") != (target["body_md"] or ""):
            note_updates["marks_json"] = "[]"
        updated = tx.update_row("notes", {"id": note["id"]}, note_updates)
        index_note(tx, updated)
    hydrated = _hydrate_note(ws, updated)
    hydrated["restored_version_id"] = target["id"]
    hydrated["saved_before_version_id"] = saved_before_id
    return hydrated


# --- Unified Entity Referencing ([[...]] autocomplete, resolution, backlinks) ---

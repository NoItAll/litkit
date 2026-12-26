"""User notes (with point-check marks), sparring stances, Reader/Synth chats, and Undo service wrapper."""
from __future__ import annotations

import difflib
import hashlib
import json
import re
import secrets
from typing import Any

from .. import grounding
from ..db import AuthorityError, delete_search_unit, index_note, promote_record_to_human, require_non_manuscript, require_write_permission, undo_session
from ..model_spec import parse_model_spec, parse_thinking_variant
from ..models import Actor, forbid_user_keys, new_provenance, now_iso, short_id
from . import knowledge as knowledge_svc
from . import reviews as reviews_svc
from . import synthesis as synthesis_svc
from .sources import descendant_collection_ids, get_source, list_collections
from .workspace import Workspace, dump_json, refuse_remote, slugify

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

_WIKILINK_RE = re.compile(r"\[\[([^\]|#]+)")

REF_PREFIX_MAP: dict[str, tuple[str, ...]] = {
    "paper": ("paper",),
    "papers": ("paper",),
    "source": ("paper",),
    "sources": ("paper",),
    "note": ("note",),
    "notes": ("note",),
    "rq": ("rq",),
    "rqs": ("rq",),
    "question": ("rq",),
    "finding": ("finding",),
    "findings": ("finding",),
    "claim": ("cited", "synthesized"),
    "claims": ("cited", "synthesized"),
    "cited": ("cited",),
    "synth": ("synthesized",),
    "synthesized": ("synthesized",),
    "model": ("model",),
    "models": ("model",),
    "quote": ("quote",),
    "quotes": ("quote",),
    "collection": ("collection",),
    "collections": ("collection",),
    "col": ("collection",),
    "review": ("review",),
    "reviews": ("review",),
    "rev": ("review",),
    "viz": ("viz",),
    "visualization": ("viz",),
    "visualizations": ("viz",),
    "map": ("paper", "finding", "cited", "synthesized", "model", "rq"),
    "compare": ("rq",),
}
# Figures drawn from live records: `[[map:<item or source>]]` and `[[compare:<rq>]]`.
_FIGURES = {"map": "Map", "compare": "Comparison"}


def _truncate_label(text: str, limit: int = 72) -> str:
    clean = " ".join((text or "").split()).strip()
    if len(clean) <= limit:
        return clean
    return clean[: limit - 1].rstrip() + "…"


class NoteConflictError(ValueError):
    """Raised when saving a note whose content changed since the caller loaded it."""

    def __init__(self, message: str, *, current: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.current = current


def _note_body_hash(title: str, body_md: str) -> str:
    return hashlib.sha256(f"{title}\0{body_md}".encode("utf-8")).hexdigest()


def _unique_note_slug(conn: Any, base: str) -> str:
    """Return a unique note slug <= 50 chars, shortening the base before adding -N so suffixes are never truncated."""
    slug = slugify(base, 50)
    n = 2
    while conn.execute(
        "SELECT 1 FROM notes WHERE slug = ? OR id = ?",
        (slug, short_id("note", slug)),
    ).fetchone():
        suffix = f"-{n}"
        prefix = slugify(base, max(1, 50 - len(suffix)))
        slug = f"{prefix}{suffix}"
        n += 1
    return slug


_LINK_TOKENS = re.compile(r"\[\[[^\]]*\]\]|\[@[^\]]*\]")
_LINE_MARKERS = re.compile(r"^\s*(?:#{1,6}\s|>|[-*+]\s(?:\[[ xX]\]\s)?|\d+[.)]\s)+")
_SENTENCE_END = re.compile(r"(?<=[.!?])\s+")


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


def _parse_mark_quote_entry(q: Any) -> tuple[str, str, str] | None:
    """Extract `(quote_id, source_ref, quote_text)` from a mark's quote entry (str or dict)."""
    if isinstance(q, str):
        ref = q.strip()
        return (ref, "", "") if ref.startswith("q-") else ("", "", "")
    if isinstance(q, dict):
        qid = str(q.get("quote_id") or q.get("id") or "").strip()
        src_ref = str(q.get("source_id") or q.get("slug") or q.get("source_slug") or q.get("source") or "").strip()
        qtxt = str(q.get("quote") or q.get("text") or "").strip()
        return qid, src_ref, qtxt
    return None


def _lookup_mark_quote(ws: Workspace, qid: str) -> Any:
    """Fetch `(source_id, check_state)` for a quote whose backing source still exists."""
    return ws.db.conn.execute(
        "SELECT qu.source_id, qu.check_state FROM quotes qu JOIN sources s ON s.id = qu.source_id WHERE qu.id = ?",
        (qid,),
    ).fetchone()


def live_marks(ws: Workspace, note: Any) -> list[dict[str, Any]]:
    """Point-check marks of a note; `stale` once their sentence was edited or something they cite is gone or refused."""
    marks = json.loads(note["marks_json"] or "[]")
    for m in marks:
        context = _statement_context(note["body_md"] or "", str(m.get("text") or ""))
        stale = context is None or context != m.get("sentence", context)
        for iid in m.get("items") or []:
            it = ws.db.conn.execute("SELECT retracted, check_state FROM items WHERE id = ?", (str(iid),)).fetchone()
            stale = stale or it is None or bool(it["retracted"]) or it["check_state"] == "rejected"
        for q in m.get("quotes") or []:
            parsed = _parse_mark_quote_entry(q)
            if parsed is None:
                continue
            qid, src_ref, _ = parsed
            if qid:
                qrow = _lookup_mark_quote(ws, qid)
                if qrow is None or qrow["check_state"] == "rejected":
                    stale = True
            if src_ref:
                srow = ws.db.conn.execute(
                    "SELECT 1 FROM sources WHERE ? IN (id, slug)",
                    (src_ref,),
                ).fetchone()
                if srow is None:
                    stale = True
        if stale:
            m["stale"] = True
    return marks


def _note_folder_tree_meta(ws: Workspace) -> tuple[dict[str, dict[str, Any]], dict[str | None, list[str]], dict[str, int]]:
    """Load note folders, children-by-parent map, and direct note counts per folder."""
    by_id: dict[str, dict[str, Any]] = {}
    children: dict[str | None, list[str]] = {}
    for r in ws.db.conn.execute("SELECT * FROM note_folders ORDER BY name").fetchall():
        d = dict(r)
        by_id[d["id"]] = d
    for fid, row in by_id.items():
        pid = row.get("parent_id")
        eff_pid = pid if pid in by_id and pid != fid else None
        children.setdefault(eff_pid, []).append(fid)
    direct_counts = {
        str(r["folder_id"]): int(r["cnt"])
        for r in ws.db.conn.execute(
            "SELECT folder_id, COUNT(*) AS cnt FROM notes WHERE folder_id IS NOT NULL GROUP BY folder_id"
        ).fetchall()
    }
    return by_id, children, direct_counts


def _note_folder_path(fid: str, by_id: dict[str, dict[str, Any]]) -> tuple[str, int, list[dict[str, str]]]:
    parts: list[str] = []
    ancestors: list[dict[str, str]] = []
    cur: str | None = fid
    seen: set[str] = set()
    while cur and cur in by_id and cur not in seen:
        seen.add(cur)
        row = by_id[cur]
        parts.append(str(row["name"]))
        ancestors.append({"id": str(row["id"]), "name": str(row["name"])})
        cur = row.get("parent_id")
    parts.reverse()
    ancestors.reverse()
    return " / ".join(parts), len(parts), ancestors


def _descendant_folder_ids(fid: str, children: dict[str | None, list[str]]) -> list[str]:
    out: list[str] = []
    stack = [fid]
    seen: set[str] = set()
    while stack:
        cur = stack.pop()
        if cur in seen:
            continue
        seen.add(cur)
        out.append(cur)
        stack.extend(children.get(cur, ()))
    return out


def _resolve_folder_id(ws: Workspace, ref: str) -> str:
    clean = str(ref or "").strip()
    if not clean:
        raise ValueError("folder_id cannot be empty")
    row = ws.db.conn.execute("SELECT id FROM note_folders WHERE id = ?", (clean,)).fetchone()
    if row is None:
        raise LookupError(f"note folder not found: {ref}")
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
    exclude_id: str | None = None,
    exclude_ids: set[str] | None = None,
) -> None:
    if parent_id is None:
        rows = conn.execute(
            "SELECT id FROM note_folders WHERE parent_id IS NULL AND lower(name) = lower(?)",
            (name,),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT id FROM note_folders WHERE parent_id = ? AND lower(name) = lower(?)",
            (parent_id, name),
        ).fetchall()
    ignored = set(exclude_ids or ())
    if exclude_id is not None:
        ignored.add(exclude_id)
    for r in rows:
        if str(r["id"]) not in ignored:
            raise ValueError(f"a folder named {name!r} already exists here")


def list_note_folders(ws: Workspace) -> list[dict[str, Any]]:
    """List all note folders with path, depth, direct_count, and recursive total_count."""
    by_id, children, direct_counts = _note_folder_tree_meta(ws)
    out: list[dict[str, Any]] = []
    for fid, row in by_id.items():
        path, depth, _ = _note_folder_path(fid, by_id)
        desc = _descendant_folder_ids(fid, children)
        direct_cnt = direct_counts.get(fid, 0)
        total_cnt = sum(direct_counts.get(d, 0) for d in desc)
        out.append({
            **row,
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
    actor: Actor = "human",
) -> dict[str, Any]:
    """Create a note folder (human-only)."""
    if actor != "human":
        raise AuthorityError("managing note folders is human-only")
    clean = _clean_folder_name(name)
    resolved_pid = _resolve_folder_id(ws, parent_id) if (parent_id and str(parent_id).strip()) else None
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="note_folder_create", summary=f"folder {clean}") as tx:
        _check_sibling_folder_unique(tx.conn, clean, resolved_pid)
        fid = short_id("nf", {"name": clean, "parent_id": resolved_pid, "ts": ts, "nonce": secrets.token_hex(3)})
        while tx.fetch_one("note_folders", {"id": fid}) is not None:
            fid = short_id("nf", {"name": clean, "parent_id": resolved_pid, "ts": ts, "nonce": secrets.token_hex(4)})
        tx.insert_row(
            "note_folders",
            {"id": fid, "parent_id": resolved_pid, "name": clean, "created_at": ts, "updated_at": ts},
            {"id": fid},
        )
    return next(f for f in list_note_folders(ws) if f["id"] == fid)


def update_note_folder(
    ws: Workspace,
    ref: str,
    *,
    name: str | None = None,
    parent_id: str | None = None,
    clear_parent: bool = False,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Rename and/or move a note folder with cycle prevention (human-only)."""
    if actor != "human":
        raise AuthorityError("managing note folders is human-only")
    fid = _resolve_folder_id(ws, ref)
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="note_folder_update", summary=f"update folder {fid}") as tx:
        by_id, children, _ = _note_folder_tree_meta(ws)
        if fid not in by_id:
            raise LookupError(f"note folder not found: {ref}")
        existing = by_id[fid]
        next_name = _clean_folder_name(name) if name is not None else str(existing["name"])
        next_pid = existing.get("parent_id")
        if clear_parent:
            next_pid = None
        elif parent_id is not None:
            if str(parent_id).strip():
                cand_pid = _resolve_folder_id(ws, parent_id)
                if cand_pid in _descendant_folder_ids(fid, children):
                    raise ValueError("cannot move a folder into itself or one of its subfolders")
                next_pid = cand_pid
            else:
                next_pid = None
        _check_sibling_folder_unique(tx.conn, next_name, next_pid, exclude_id=fid)
        tx.update_row("note_folders", {"id": fid}, {"name": next_name, "parent_id": next_pid, "updated_at": ts})
    return next(f for f in list_note_folders(ws) if f["id"] == fid)


def delete_note_folder(ws: Workspace, ref: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete a note folder, reparenting its direct subfolders and notes up to its parent (human-only)."""
    if actor != "human":
        raise AuthorityError("managing note folders is human-only")
    fid = _resolve_folder_id(ws, ref)
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="note_folder_delete", summary=f"delete folder {fid}") as tx:
        row = tx.fetch_one("note_folders", {"id": fid})
        if row is None:
            raise LookupError(f"note folder not found: {ref}")
        parent_id = row.get("parent_id")
        child_folders = tx.conn.execute("SELECT id, name FROM note_folders WHERE parent_id = ?", (fid,)).fetchall()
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


def _hydrate_note(ws: Workspace, row: Any, *, folder_paths: dict[str, str] | None = None) -> dict[str, Any]:
    d = dict(row)
    cnt_row = ws.db.conn.execute(
        "SELECT COUNT(*) FROM note_versions WHERE note_id = ?",
        (d["id"],),
    ).fetchone()
    d["marks"] = live_marks(ws, d)
    d["body_hash"] = _note_body_hash(d["title"], d["body_md"] or "")
    d["include_in_evidence"] = bool(d.get("include_in_evidence"))
    d["version_count"] = int(cnt_row[0]) if cnt_row else 0
    pid = d.get("project_id")
    if pid:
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
            by_id, _, _ = _note_folder_tree_meta(ws)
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
) -> list[dict[str, Any]]:
    """List user research notes (read-only view for UI and allowed agents)."""
    by_id, children, _ = _note_folder_tree_meta(ws)
    folder_paths = {fid: _note_folder_path(fid, by_id)[0] for fid in by_id}
    clauses: list[str] = []
    params: list[Any] = []
    if project_id:
        clauses.append("project_id = ?")
        params.append(project_id)
    if folder_id is not None:
        if folder_id == "":
            clauses.append("folder_id IS NULL")
        else:
            fids = _descendant_folder_ids(folder_id, children) if include_subfolders else [folder_id]
            ph = ", ".join("?" for _ in fids)
            clauses.append(f"folder_id IN ({ph})")
            params.extend(fids)
    where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = ws.db.conn.execute(f"SELECT * FROM notes{where} ORDER BY updated_at DESC", params).fetchall()
    counts = {
        r["note_id"]: int(r["cnt"])
        for r in ws.db.conn.execute("SELECT note_id, COUNT(*) AS cnt FROM note_versions GROUP BY note_id").fetchall()
    }
    proj_map = {
        r["id"]: (r["title"], r["slug"])
        for r in ws.db.conn.execute("SELECT id, title, slug FROM synth_projects").fetchall()
    }
    out: list[dict[str, Any]] = []
    for r in rows:
        d = dict(r)
        pt, ps = proj_map.get(d.get("project_id") or "", ("", ""))
        fid = d.get("folder_id")
        out.append({
            **d,
            "marks": live_marks(ws, d),
            "body_hash": _note_body_hash(d["title"], d["body_md"] or ""),
            "include_in_evidence": bool(d.get("include_in_evidence")),
            "version_count": counts.get(d["id"], 0),
            "project_title": pt,
            "project_slug": ps,
            "folder_id": fid,
            "folder_path": folder_paths.get(str(fid), "") if fid else "",
        })
    return out


def get_note(ws: Workspace, ref: str) -> dict[str, Any]:
    """Fetch one user research note by id or slug."""
    row = ws.db.conn.execute("SELECT * FROM notes WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"note not found: {ref}")
    return _hydrate_note(ws, row)


def _insert_note_row(
    tx: Any, *, slug: str, title: str, fallback_title: str, body_md: str,
    project_id: str | None, folder_id: str | None, include_in_evidence: bool, prov: Any, ts: str,
) -> dict[str, Any]:
    nid = short_id("note", slug)
    return tx.insert_row(
        "notes",
        {
            "id": nid, "slug": slug, "title": title.strip() or fallback_title, "body_md": body_md,
            "marks_json": "[]", "project_id": project_id, "folder_id": folder_id,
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
    include_in_evidence: bool | None = None,
    create_only: bool = False,
    expected_hash: str | None = None,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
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
        resolved_fid = _resolve_folder_id(ws, str(folder_id).strip())
    ev_flag = bool(actor == "human" and include_in_evidence)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="note_save", summary=f"note {clean_slug}") as tx:
        if create_only:
            final_slug = _unique_note_slug(tx.conn, slug)
            row = _insert_note_row(
                tx, slug=final_slug, title=title, fallback_title=final_slug, body_md=body_md,
                project_id=resolved_pid, folder_id=resolved_fid, include_in_evidence=ev_flag, prov=prov, ts=ts,
            )
        else:
            existing = tx.conn.execute("SELECT * FROM notes WHERE slug = ? OR id = ?", (clean_slug, slug)).fetchone()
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
                if include_in_evidence is not None:
                    upd["include_in_evidence"] = 1 if include_in_evidence else 0
                row = tx.update_row("notes", {"id": existing["id"]}, upd)
            else:
                row = _insert_note_row(
                    tx, slug=clean_slug, title=title, fallback_title=clean_slug, body_md=body_md,
                    project_id=resolved_pid, folder_id=resolved_fid, include_in_evidence=ev_flag, prov=prov, ts=ts,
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
    actor: Actor = "human",
) -> dict[str, Any]:
    """Update a note's title, folder, project, or evidence flag without touching body_md (human-only)."""
    if actor != "human":
        raise AuthorityError("updating note metadata is human-only")
    resolved_pid: str | None = None
    if project_id is not None and str(project_id).strip():
        resolved_pid = _resolve_project_id(ws, str(project_id).strip())
    resolved_fid: str | None = None
    if folder_id is not None and str(folder_id).strip():
        resolved_fid = _resolve_folder_id(ws, str(folder_id).strip())
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="note_meta", summary=f"note meta {ref}") as tx:
        existing = tx.conn.execute("SELECT * FROM notes WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
        if existing is None:
            raise LookupError(f"note not found: {ref}")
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
        if include_in_evidence is not None:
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
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """Append markdown prose or a cited excerpt to an existing note (agents may only append to AI-owned notes)."""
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
        resolved_fid = _resolve_folder_id(ws, str(folder_id).strip())
    ts = now_iso()
    prov = new_provenance(actor, model=model, ts=ts)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="note_append", summary=f"append {clean_slug}") as tx:
        row = tx.conn.execute(
            "SELECT * FROM notes WHERE id = ? OR slug = ? OR slug = ?",
            (ref, ref, clean_slug),
        ).fetchone()
        if row is None:
            if create_title is None:
                raise LookupError(f"note not found: {ref}")
            updated = _insert_note_row(
                tx, slug=clean_slug, title=create_title, fallback_title=ref, body_md=chunk,
                project_id=resolved_pid, folder_id=resolved_fid, include_in_evidence=False, prov=prov, ts=ts,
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
    """Targets of all [[wikilinks]] in a note body, in order."""
    return [m.strip() for m in _WIKILINK_RE.findall(body_md or "")]


def get_note_linked_sources(ws: Workspace, ref: str) -> list[dict[str, Any]]:
    """Parse [[slug...]], [[col:...]], [[item_id]], and [[quote_id]] wikilinks from a note body and resolve matching non-manuscript sources."""
    note = get_note(ws, ref)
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

    for raw in _WIKILINK_RE.findall(body):
        tok = raw.strip()
        if not tok or tok.startswith("notes/"):
            continue
        m_col = re.match(r"^(?:col|collection):(.+)$", tok, re.I)
        if m_col:
            cref = m_col.group(1).strip()
            crow = ws.db.conn.execute(
                "SELECT id FROM collections WHERE id = ? OR lower(name) = lower(?)",
                (cref, cref),
            ).fetchone()
            if crow is not None:
                all_cids = descendant_collection_ids(ws, [crow["id"]]) or [crow["id"]]
                ph = ", ".join("?" for _ in all_cids)
                for sr in ws.db.conn.execute(
                    f"SELECT DISTINCT sc.source_id FROM source_collections sc "
                    f"JOIN sources s ON s.id = sc.source_id "
                    f"WHERE sc.collection_id IN ({ph}) AND s.kind != 'manuscript' "
                    f"ORDER BY s.year DESC, s.title ASC",
                    all_cids,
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

    return [get_source(ws, sid) for sid in source_ids]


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
    if not isinstance(raw_quotes, list):
        return
    for q in raw_quotes:
        if isinstance(q, str):
            ref = q.strip()
            if not ref:
                continue
            if not ref.startswith("q-"):
                raise ValueError(f"mark quote string must be a verified quote ID (q-...): {ref[:80]!r}")
        parsed = _parse_mark_quote_entry(q)
        if parsed is None:
            continue
        qid, src_ref, qtxt = parsed
        qrow = None
        if qid:
            qrow = _lookup_mark_quote(ws, qid)
            if qrow is None:
                raise ValueError(f"mark quote not found: {qid}")
            require_non_manuscript(ws.db.conn, qrow["source_id"], what="note marks")
            if not src_ref:
                src_ref = qrow["source_id"]
        if not isinstance(q, dict):
            continue
        src = None
        if src_ref:
            src = get_source(ws, src_ref)
            require_non_manuscript(ws.db.conn, src["id"], what="note marks")
            if qrow is not None and qrow["source_id"] != src["id"]:
                raise ValueError(f"mark quote {qid} does not belong to source {src['slug']}")
        if not qtxt:
            continue
        if src is None:
            raise ValueError(f"mark quote requires source_id or slug: {qtxt[:80]!r}")
        raw_page = q.get("page")
        page = raw_page if isinstance(raw_page, int) and not isinstance(raw_page, bool) else None
        try:
            knowledge_svc.verify_quote_in_source(ws, src, qtxt, page)
        except ValueError as exc:
            raise ValueError(f"mark quote not found verbatim in {src['slug']}: {qtxt[:80]!r}") from exc


def set_note_marks(ws: Workspace, note_ref: str, marks: list[dict[str, Any]], *, session_id: str | None = None) -> dict[str, Any]:
    """Attach point-check marks to a user note without altering the user's prose.

    Each new mark remembers the sentence it judged and verifies any attached verbatim quotes;
    marks handed back (`sentence`, `stale`) keep theirs.
    """
    forbid_user_keys(marks, "marks")
    row = ws.db.conn.execute("SELECT * FROM notes WHERE id = ? OR slug = ?", (note_ref, note_ref)).fetchone()
    if row is None:
        raise LookupError(f"note not found: {note_ref}")
    existing = {
        dump_json({k: v for k, v in m.items() if k != "stale"})
        for m in json.loads(row["marks_json"] or "[]")
        if isinstance(m, dict)
    }
    kept = [{k: v for k, v in m.items() if k != "stale"} for m in marks]
    for m in kept:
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

def _score_match(query: str, label: str, target: str, extra: str = "") -> int:
    if not query:
        return 10
    q = query.lower()
    lbl = label.lower()
    tgt = target.lower()
    ext = extra.lower()
    if lbl == q or tgt == q:
        return 100
    if lbl.startswith(q) or tgt.startswith(q):
        return 80
    if q in lbl:
        return 60
    if q in tgt:
        return 50
    if q in ext:
        return 30
    # All whitespace-separated tokens match somewhere
    parts = [p for p in q.split() if p]
    if len(parts) > 1:
        hay = f"{lbl} {tgt} {ext}"
        if all(p in hay for p in parts):
            return 25
    return 0


def suggest_references(
    ws: Workspace,
    q: str = "",
    *,
    kind: str | None = None,
    limit: int = 30,
) -> dict[str, Any]:
    """Suggest linkable workspace entities across papers, notes, RQs, findings, claims, quotes, collections, reviews, and viz.

    Supports leading `prefix:` filtering in `q` (e.g. `collection:core`, `rq:model`, `review:`).
    Returned `label` values NEVER include the filter prefix. Strictly excludes manuscripts and grading evaluations.
    """
    raw_q = (q or "").strip()
    active_filter: str | None = None
    allowed_kinds: set[str] | None = None
    search_q = raw_q

    if kind and kind.strip():
        kkey = kind.strip().lower()
        if kkey in REF_PREFIX_MAP:
            allowed_kinds = set(REF_PREFIX_MAP[kkey])
            active_filter = kkey

    if ":" in raw_q:
        pfx, rest = raw_q.split(":", 1)
        pkey = pfx.strip().lower()
        if pkey in REF_PREFIX_MAP:
            allowed_kinds = set(REF_PREFIX_MAP[pkey])
            active_filter = pkey
            search_q = rest.strip()

    def _want(k: str) -> bool:
        return allowed_kinds is None or k in allowed_kinds

    scored: list[tuple[int, dict[str, Any]]] = []

    if _want("paper"):
        for r in ws.db.conn.execute(
            "SELECT id, slug, title, authors_json, year, venue, kind FROM sources WHERE kind != 'manuscript' ORDER BY updated_at DESC"
        ).fetchall():
            authors = json.loads(r["authors_json"] or "[]")
            first_auth = str(authors[0]) if authors else ""
            year_s = str(r["year"]) if r["year"] else ""
            sub_bits = [b for b in (first_auth, year_s, r["slug"]) if b]
            label = r["title"] or r["slug"]
            extra = f"{' '.join(str(a) for a in authors)} {year_s} {r['venue'] or ''} {r['id']}"
            sc = _score_match(search_q, label, r["slug"], extra)
            if sc > 0:
                scored.append((sc, {
                    "kind": "paper",
                    "id": r["id"],
                    "target": r["slug"],
                    "label": label,
                    "subtitle": " · ".join(sub_bits),
                    "badge": "Paper" if r["kind"] == "paper" else "Transcript",
                }))

    if _want("note"):
        for r in ws.db.conn.execute("SELECT id, slug, title, body_md, updated_at FROM notes ORDER BY updated_at DESC").fetchall():
            label = r["title"] or r["slug"]
            snippet = _truncate_label(r["body_md"] or "", 90)
            sc = _score_match(search_q, label, r["slug"], snippet)
            if sc > 0:
                scored.append((sc, {
                    "kind": "note",
                    "id": r["id"],
                    "target": f"notes/{r['slug']}",
                    "label": label,
                    "subtitle": snippet or r["slug"],
                    "badge": "Note",
                }))

    item_kinds_wanted = [
        (db_k, ref_k, badge)
        for db_k, ref_k, badge in (
            ("question", "rq", "RQ"),
            ("finding", "finding", "Finding"),
            ("cited", "cited", "Claim"),
            ("synthesized", "synthesized", "Synthesis"),
            ("model", "model", "Explanation"),
        )
        if _want(ref_k)
    ]
    if item_kinds_wanted:
        kind_map = {db_k: (ref_k, badge) for db_k, ref_k, badge in item_kinds_wanted}
        ph = ", ".join("?" for _ in kind_map)
        for r in ws.db.conn.execute(
            f"SELECT i.id, i.kind, i.statement, i.scope_text, s.slug AS source_slug "
            f"FROM items i LEFT JOIN sources s ON s.id = i.source_id "
            f"WHERE i.kind IN ({ph}) AND i.retracted = 0 AND (s.kind IS NULL OR s.kind != 'manuscript') "
            f"ORDER BY i.updated_at DESC",
            list(kind_map.keys()),
        ).fetchall():
            ref_k, badge = kind_map[r["kind"]]
            label = _truncate_label(r["statement"], 72)
            sub_bits = [r["id"], r["source_slug"] or ""]
            extra = f"{r['statement']} {r['scope_text'] or ''} {r['source_slug'] or ''}"
            sc = _score_match(search_q, label, r["id"], extra)
            if sc > 0:
                scored.append((sc, {
                    "kind": ref_k,
                    "id": r["id"],
                    "target": r["id"],
                    "label": label,
                    "subtitle": " · ".join(b for b in sub_bits if b),
                    "badge": badge,
                }))

    if _want("quote"):
        for r in ws.db.conn.execute(
            "SELECT q.id, q.text, q.page, q.locator, q.label AS qlabel, s.slug AS source_slug, s.title AS source_title "
            "FROM quotes q JOIN sources s ON s.id = q.source_id "
            "WHERE s.kind != 'manuscript' ORDER BY q.updated_at DESC"
        ).fetchall():
            label = _truncate_label(r["text"], 72)
            loc = f"p. {r['page']}" if r["page"] else (r["locator"] or "")
            sub = " · ".join(b for b in (r["id"], r["source_slug"], loc) if b)
            extra = f"{r['text']} {r['source_slug']} {r['source_title'] or ''} {r['qlabel'] or ''}"
            sc = _score_match(search_q, label, r["id"], extra)
            if sc > 0:
                scored.append((sc, {
                    "kind": "quote",
                    "id": r["id"],
                    "target": r["id"],
                    "label": label,
                    "subtitle": sub,
                    "badge": "Quote",
                }))

    if _want("collection"):
        for col in list_collections(ws):
            label = col["path"] or col["name"]
            cnt = int(col.get("total_count", col.get("source_count", 0)))
            sub = f"{cnt} {'paper' if cnt == 1 else 'papers'}" + (f" · {_truncate_label(col['description'], 50)}" if col.get("description") else "")
            sc = _score_match(search_q, label, col["id"], f"{col['name']} {col.get('description') or ''}")
            if sc > 0:
                scored.append((sc, {
                    "kind": "collection",
                    "id": col["id"],
                    "target": f"col:{col['id']}",
                    "label": label,
                    "subtitle": sub,
                    "badge": "Collection",
                }))

    if _want("review"):
        for r in reviews_svc.list_reviews(ws, kind="review"):
            label = r["title"] or r["slug"]
            qs = r["questions"]
            sub = f"{r['slug']} · {len(qs)} RQ{'s' if len(qs) != 1 else ''}"
            sc = _score_match(search_q, label, r["slug"], " ".join(str(x) for x in qs))
            if sc > 0:
                scored.append((sc, {
                    "kind": "review",
                    "id": r["id"],
                    "target": f"rev:{r['slug']}",
                    "label": label,
                    "subtitle": sub,
                    "badge": "Review",
                }))

    if _want("viz"):
        for r in ws.db.conn.execute(
            "SELECT id, slug, title, prompt, spec_json FROM visualizations ORDER BY updated_at DESC"
        ).fetchall():
            label = r["title"] or r["slug"]
            spec = json.loads(r["spec_json"] or "{}")
            vkind = str(spec.get("kind") or "graph")
            sub = f"{r['slug']} · {vkind}"
            sc = _score_match(search_q, label, r["slug"], f"{r['prompt'] or ''} {vkind}")
            if sc > 0:
                scored.append((sc, {
                    "kind": "viz",
                    "id": r["id"],
                    "target": f"viz:{r['slug']}",
                    "label": label,
                    "subtitle": sub,
                    "badge": "Viz",
                }))

    if active_filter in _FIGURES:
        for _, hit in scored:
            hit.update(kind=active_filter, target=f"{active_filter}:{hit['target']}", badge=_FIGURES[active_filter])
    scored.sort(key=lambda pair: (-pair[0], pair[1]["label"].lower()))
    cap = max(1, min(limit, 100))
    return {
        "query": search_q,
        "active_filter": active_filter,
        "items": [item for _, item in scored[:cap]],
    }


def resolve_reference(ws: Workspace, target: str, *, _allow_figure: bool = True) -> dict[str, Any]:
    """Resolve any wikilink target into its entity kind, clean label, and hydrated pop-up payload."""
    clean = (target or "").strip()
    if not clean:
        raise ValueError("target cannot be empty")

    # 1. Explicit note prefix: notes/<slug|id>
    m_note = re.match(r"^notes/(.+)$", clean, re.I)
    if m_note:
        slug = m_note.group(1).split("#", 1)[0].strip()
        note = get_note(ws, slug)
        return {"kind": "note", "id": note["id"], "ref": note["slug"], "label": note["title"], "data": note}

    # 2. Collection: col:<id|name> or collection:<id|name> (includes sub-collections)
    m_col = re.match(r"^(?:col|collection):(.+)$", clean, re.I)
    if m_col:
        cref = m_col.group(1).strip()
        row = ws.db.conn.execute(
            "SELECT * FROM collections WHERE id = ? OR lower(name) = lower(?)",
            (cref, cref),
        ).fetchone()
        if row is None:
            raise LookupError(f"collection not found: {cref}")
        col = dict(row)
        all_cids = descendant_collection_ids(ws, [col["id"]]) or [col["id"]]
        ph = ", ".join("?" for _ in all_cids)
        srows = ws.db.conn.execute(
            f"SELECT DISTINCT s.id, s.slug, s.title, s.year, s.authors_json, s.kind "
            f"FROM source_collections sc JOIN sources s ON s.id = sc.source_id "
            f"WHERE sc.collection_id IN ({ph}) AND s.kind != 'manuscript' ORDER BY s.year DESC, s.title ASC",
            all_cids,
        ).fetchall()
        members = [
            {
                "id": sr["id"],
                "slug": sr["slug"],
                "title": sr["title"],
                "year": sr["year"],
                "authors": json.loads(sr["authors_json"] or "[]"),
                "kind": sr["kind"],
            }
            for sr in srows
        ]
        col_meta = next((c for c in list_collections(ws) if c["id"] == col["id"]), None)
        col["path"] = col_meta["path"] if col_meta else col["name"]
        col["sources"] = members
        col["source_count"] = len(members)
        return {"kind": "collection", "id": col["id"], "ref": col["id"], "label": col["path"], "data": col}

    # 3. Review: rev:<slug|id> or review:<slug|id>
    m_rev = re.match(r"^(?:rev|review):(.+)$", clean, re.I)
    if m_rev:
        rref = m_rev.group(1).strip()
        rev = reviews_svc.get_review(ws, rref)
        if rev.get("kind") != "review":
            raise LookupError(f"review not found: {rref}")
        inc_rows = ws.db.conn.execute(
            "SELECT decision, COUNT(*) AS cnt FROM review_inclusions WHERE review_id = ? AND owner = 'human' GROUP BY decision",
            (rev["id"],),
        ).fetchall()
        inc_counts = {ir["decision"]: int(ir["cnt"]) for ir in inc_rows}
        rev["inclusion_counts"] = {
            "include": inc_counts.get("include", 0),
            "exclude": inc_counts.get("exclude", 0),
            "maybe": inc_counts.get("maybe", 0),
        }
        return {"kind": "review", "id": rev["id"], "ref": rev["slug"], "label": rev["title"], "data": rev}

    # 4. Visualization: viz:<slug|id>
    m_viz = re.match(r"^(?:viz|visualization):(.+)$", clean, re.I)
    if m_viz:
        vref = m_viz.group(1).strip()
        row = ws.db.conn.execute("SELECT slug FROM visualizations WHERE id = ? OR slug = ?", (vref, vref)).fetchone()
        if row is None:
            raise LookupError(f"visualization not found: {vref}")
        layout = synthesis_svc.render_viz(ws, row["slug"], fmt="layout")
        meta = layout["meta"]
        return {"kind": "viz", "id": meta["id"], "ref": meta["slug"], "label": meta["title"], "data": layout}

    m_fig = re.match(r"^(map|compare):(.+)$", clean, re.I)
    if m_fig:
        if not _allow_figure:
            raise LookupError(f"nested figure reference is not allowed: {clean}")
        kind, of = m_fig.group(1).lower(), resolve_reference(ws, m_fig.group(2), _allow_figure=False)
        if of["kind"] not in ("item", "source") or (kind == "compare" and of["data"].get("kind") != "question"):
            raise LookupError(f"nothing to draw for {clean}: a map starts from a claim, question or source, a comparison from a question")
        ref = f"{kind}:{of['ref']}"
        return {"kind": kind, "id": ref, "ref": ref, "label": f"{_FIGURES[kind]}: {of['label']}", "data": {"target": ref}}

    # 5. Verbatim quote: q-...
    if re.match(r"^q-[a-z0-9_-]+$", clean, re.I):
        qrow = ws.db.conn.execute(
            "SELECT q.*, s.slug AS source_slug, s.title AS source_title, s.kind AS source_kind "
            "FROM quotes q JOIN sources s ON s.id = q.source_id WHERE q.id = ?",
            (clean,),
        ).fetchone()
        if qrow is None or qrow["source_kind"] == "manuscript":
            raise LookupError(f"quote not found: {clean}")
        qd = dict(qrow)
        qd["rects"] = json.loads(qd.get("rects_json") or "[]")
        qd["lines"] = json.loads(qd["lines_json"]) if qd.get("lines_json") else None
        return {"kind": "quote", "id": qd["id"], "ref": qd["id"], "label": _truncate_label(qd["text"], 72), "data": qd}

    # 6. Knowledge item: fn-/fa-/sf-/mo-/rq-...
    if re.match(r"^(fn|fa|sf|mo|rq)-[a-z0-9_-]+$", clean, re.I):
        item = knowledge_svc.get_item(ws, clean)
        if item.get("kind") == "question":
            cov_rows = ws.db.conn.execute(
                "SELECT c.source_id, c.coverage, c.note, s.slug AS source_slug, s.title AS source_title "
                "FROM source_rq_coverage c JOIN sources s ON s.id = c.source_id "
                "WHERE c.rq_id = ? AND c.check_state != 'rejected' AND s.kind != 'manuscript' ORDER BY s.title ASC",
                (item["id"],),
            ).fetchall()
            ans_rows = ws.db.conn.execute(
                "SELECT i.id, i.kind, i.statement, i.owner, i.check_state "
                "FROM item_relations r JOIN items i ON i.id = r.src_item_id "
                "WHERE r.dst_item_id = ? AND r.rel = 'answers' AND i.retracted = 0",
                (item["id"],),
            ).fetchall()
            item["paper_coverage"] = [dict(r) for r in cov_rows]
            item["answering_items"] = [dict(r) for r in ans_rows]
        return {"kind": "item", "id": item["id"], "ref": item["id"], "label": _truncate_label(item["statement"], 72), "data": item}

    # 7. Source (with optional #pN or #^block) or fallback bare note slug
    ref_part, _, anchor_part = clean.partition("#")
    ref_part = ref_part.strip()
    page: int | None = None
    block_id: str | None = None
    if anchor_part:
        pm = re.match(r"^p(\d+)$", anchor_part.strip(), re.I)
        if pm:
            page = int(pm.group(1))
        else:
            block_id = anchor_part.strip().lstrip("^")

    srow = ws.db.conn.execute("SELECT id, kind FROM sources WHERE slug = ? OR id = ?", (ref_part, ref_part)).fetchone()
    if srow is not None and srow["kind"] != "manuscript":
        src = get_source(ws, srow["id"])
        return {
            "kind": "source",
            "id": src["id"],
            "ref": src["slug"],
            "label": src["title"] or src["slug"],
            "page": page,
            "block_id": block_id,
            "data": src,
        }

    nrow = ws.db.conn.execute("SELECT * FROM notes WHERE slug = ? OR id = ?", (ref_part, ref_part)).fetchone()
    if nrow is not None:
        note = _hydrate_note(ws, nrow)
        return {"kind": "note", "id": note["id"], "ref": note["slug"], "label": note["title"], "data": note}

    raise LookupError(f"reference not found: {clean}")


def get_note_links(ws: Workspace, ref: str) -> dict[str, Any]:
    """Return categorized outgoing wikilink references from a note plus incoming note backlinks."""
    note = get_note(ws, ref)
    body = note.get("body_md") or ""
    outgoing: list[dict[str, Any]] = []
    seen_targets: set[str] = set()
    for raw in _WIKILINK_RE.findall(body):
        tok = raw.strip()
        if not tok or tok in seen_targets:
            continue
        seen_targets.add(tok)
        try:
            resolved = resolve_reference(ws, tok)
            outgoing.append({
                "target": tok,
                "kind": resolved["kind"],
                "id": resolved["id"],
                "ref": resolved["ref"],
                "label": resolved["label"],
            })
        except (LookupError, ValueError):
            continue

    # Backlinks: other notes that reference this note via [[notes/<slug>]], [[notes/<id>]], [[<id>]], or [[<slug>]]
    backlinks: list[dict[str, Any]] = []
    source_owns_slug = ws.db.conn.execute(
        "SELECT 1 FROM sources WHERE (slug = ? OR id = ?) AND kind != 'manuscript' LIMIT 1",
        (note["slug"], note["slug"]),
    ).fetchone() is not None
    my_tokens = {note["id"].lower(), f"notes/{note['slug']}".lower(), f"notes/{note['id']}".lower()}
    if not source_owns_slug:
        my_tokens.add(note["slug"].lower())
    for other in ws.db.conn.execute("SELECT id, slug, title, body_md, updated_at FROM notes WHERE id != ? ORDER BY updated_at DESC", (note["id"],)).fetchall():
        refs_in_other = {m.strip().lower() for m in _WIKILINK_RE.findall(other["body_md"] or "")}
        if refs_in_other & my_tokens:
            backlinks.append({
                "id": other["id"],
                "slug": other["slug"],
                "title": other["title"],
                "updated_at": other["updated_at"],
            })

    return {
        "note_id": note["id"],
        "outgoing": outgoing,
        "backlinks": backlinks,
    }


# --- Synthesis Projects (ad-hoc multi-chat / note / output workspaces) ---

def _resolve_project_id(ws: Workspace, ref: str) -> str:
    row = ws.db.conn.execute("SELECT id FROM synth_projects WHERE id = ? OR slug = ?", (ref, ref)).fetchone()
    if row is None:
        raise LookupError(f"synth project not found: {ref}")
    return str(row["id"])


def _unique_project_slug(ws: Workspace, base: str) -> str:
    clean = slugify(base, max_len=60) or "project"
    cand, n = clean, 2
    while ws.db.conn.execute("SELECT 1 FROM synth_projects WHERE slug = ?", (cand,)).fetchone():
        cand = f"{clean[:50]}-{n}"
        n += 1
    return cand


def _hydrate_project_summary(ws: Workspace, row: dict[str, Any]) -> dict[str, Any]:
    pid = row["id"]
    chat_cnt = int(ws.db.conn.execute("SELECT COUNT(*) FROM chats WHERE project_id = ?", (pid,)).fetchone()[0])
    note_cnt = int(ws.db.conn.execute("SELECT COUNT(*) FROM notes WHERE project_id = ?", (pid,)).fetchone()[0])
    item_cnt = int(ws.db.conn.execute("SELECT COUNT(*) FROM items WHERE project_id = ? AND retracted = 0", (pid,)).fetchone()[0])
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
                "scope_json": dump_json(scope or {}),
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
    """Validate and normalize chat scope fields (such as per-chat small_model)."""
    if raw_scope is None:
        return None
    cleaned = dict(raw_scope)
    if "small_model" in cleaned:
        parsed_sm = parse_model_spec(cleaned.get("small_model"))
        if parsed_sm:
            cleaned["small_model"] = parsed_sm
        else:
            cleaned.pop("small_model", None)
    return cleaned


def _resolve_chat_source(ws: Workspace, kind: str, source_id: str | None) -> str | None:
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
    if kind not in ("reader", "synth", "manuscript"):
        raise ValueError("chat kind must be reader, synth, or manuscript")
    resolved_source_id = _resolve_chat_source(ws, kind, source_id)
    resolved_project_id: str | None = None
    eff_scope = dict(_clean_chat_scope(scope) or {})
    if project_id is not None and str(project_id).strip():
        if kind in ("manuscript", "reader"):
            raise ValueError(f"{kind} chat cannot be attached to a synthesis project")
        resolved_project_id = _resolve_project_id(ws, str(project_id).strip())
        if not eff_scope:
            prow = ws.db.conn.execute("SELECT scope_json FROM synth_projects WHERE id = ?", (resolved_project_id,)).fetchone()
            if prow is not None:
                eff_scope = json.loads(prow["scope_json"] or "{}")
    resolved_note_id: str | None = None
    if note_id is not None and str(note_id).strip():
        resolved_note_id = get_note(ws, str(note_id).strip())["id"]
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
            if row["kind"] in ("manuscript", "reader"):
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
            note = get_note(ws, note_id.strip())
            updates["note_id"] = note["id"]
    with ws.db.transaction(actor="human", record_revision=False) as tx:
        updated = tx.update_row("chats", {"id": chat_id}, updates)
    return _hydrate_chat(updated)


def delete_chat(ws: Workspace, chat_id: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Delete a chat thread (human-only)."""
    if actor != "human":
        raise AuthorityError("deleting chats is human-only")
    row = ws.db.conn.execute("SELECT id FROM chats WHERE id = ?", (chat_id,)).fetchone()
    if row is None:
        raise LookupError(f"chat not found: {chat_id}")
    with ws.db.transaction(actor="human", record_revision=False) as tx:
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
        if expected_ts is not None and last.get("ts") != expected_ts:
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

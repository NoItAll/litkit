"""Shared security-critical scope and dossier predicates for agent_app, runner, and routes."""
from __future__ import annotations

import json
import shlex
from dataclasses import dataclass
from typing import Any

from ..services import Workspace, search, sources

_SYNTH_SCOPE_KEYS = ("collections", "sources", "clusters", "codebooks", "studies", "review", "reviews")


@dataclass(frozen=True)
class LibraryScope:
    """Resolved cross-library read scope for Reader or Manuscript chats."""

    search_library: bool
    allowed_paper_ids: list[str] | None
    extra_paper_ids: list[str] | None
    allowed_collection_ids: set[str] | None


def resolve_library_scope(
    ws: Workspace,
    own_sid: str | None,
    scope: dict[str, Any],
    *,
    include_own: bool,
) -> LibraryScope:
    """Resolve opt-in library cross-read scope for Reader/Manuscript chats."""
    search_lib = bool(scope.get("search_library", False))
    lib_cols = [str(c).strip() for c in (scope.get("collections") or []) if str(c).strip()]
    lib_srcs = [str(s).strip() for s in (scope.get("sources") or []) if str(s).strip()]
    own_list = [own_sid] if (include_own and own_sid) else []
    if not search_lib:
        return LibraryScope(False, own_list, [], set())
    if lib_cols or lib_srcs:
        extra = search.resolve_scope(ws, {"collections": lib_cols, "sources": lib_srcs}) or []
        allowed_papers = list(dict.fromkeys(own_list + extra))
        allowed_cols = set(sources.descendant_collection_ids(ws, lib_cols)) if lib_cols else set()
        return LibraryScope(True, allowed_papers, extra, allowed_cols)
    return LibraryScope(True, None, None, None)


def item_in_allowed_papers(ws: Workspace, item: dict[str, Any], allowed_papers: set[str]) -> bool:
    """Return True iff `item` belongs to or is backed by a quote from `allowed_papers`."""
    sid_val = item.get("source_id")
    if sid_val:
        return str(sid_val) in allowed_papers
    quotes = item.get("quotes") or []
    if quotes:
        return any(str(q.get("source_id") or "") in allowed_papers for q in quotes if isinstance(q, dict))
    iid = item.get("id")
    if not iid:
        return False
    qrows = ws.db.conn.execute(
        "SELECT q.source_id FROM item_quotes iq JOIN quotes q ON q.id = iq.quote_id WHERE iq.item_id = ?",
        (iid,),
    ).fetchall()
    return any(str(r["source_id"]) in allowed_papers for r in qrows)


def viz_in_reader_scope(
    source_id: Any,
    collection_id: Any,
    *,
    allowed_papers: set[str] | None,
    allowed_collections: set[str] | None,
) -> bool:
    """Return True iff a visualization's source/collection metadata fits within a restricted Reader scope."""
    if allowed_papers is None and allowed_collections is None:
        return True
    v_sid = str(source_id or "").strip() or None
    v_cid = str(collection_id or "").strip() or None
    if not v_sid and not v_cid:
        return False
    if v_sid and allowed_papers is not None and v_sid not in allowed_papers:
        return False
    eff_cols = allowed_collections if allowed_collections is not None else set()
    if v_cid and v_cid not in eff_cols:
        return False
    return True


def resolve_synth_project_scope(ws: Workspace, scope: dict[str, Any], project_id: str | None) -> dict[str, Any]:
    """Merge a synthesis project's default scope when a synth chat has no explicit scope filters."""
    eff = dict(scope)
    if project_id and not any(eff.get(k) for k in _SYNTH_SCOPE_KEYS):
        prow = ws.db.conn.execute("SELECT scope_json FROM synth_projects WHERE id = ?", (project_id,)).fetchone()
        if prow is not None:
            proj_scope = json.loads(prow["scope_json"] or "{}")
            eff = {**proj_scope, **{k: v for k, v in eff.items() if v}}
    return eff


def manuscript_dossier_ids(ws: Workspace, ms_id: str | None) -> set[str]:
    """Return the set of manuscript source IDs in a dossier (root manuscript + attachments)."""
    clean = str(ms_id or "").strip()
    if not clean:
        return set()
    return {
        str(r["id"])
        for r in ws.db.conn.execute(
            "SELECT id FROM sources WHERE kind = 'manuscript' AND (id = ? OR parent_source_id = ?)",
            (clean, clean),
        ).fetchall()
    }


def parse_verify_manuscript_ref(args_text: str) -> str:
    """Extract the `--manuscript <ref>` or `--manuscript=<ref>` target from `/verify` job arguments."""
    try:
        tokens = shlex.split(args_text or "")
    except ValueError:
        tokens = (args_text or "").split()
    for idx, tok in enumerate(tokens):
        if tok == "--manuscript":
            return tokens[idx + 1].strip() if idx + 1 < len(tokens) and not tokens[idx + 1].startswith("-") else ""
        if tok.startswith("--manuscript="):
            return tok.split("=", 1)[1].strip()
    return ""

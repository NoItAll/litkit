"""Interactive chat turn prompt assembly, delta context hashing, and usage record helpers."""
from __future__ import annotations

import contextlib
import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from ...models import canonical_digest
from ...services import notes_chats, reviews, search, sources
from ...services.workspace import Workspace, safe_child
from .._scope import resolve_scoped_review_rows
from .prompt_context import (
    _build_carried_briefs_blocks,
    _build_chat_history_payload,
    _escape_chat_tags,
    _format_review_grid_hint,
    _numbered_note,
    _xml_attr,
    append_library_scope_block,
    append_reader_annotations,
    append_source_pages,
    append_viewport_context,
    format_linked_context,
    format_source_id_list,
)

_VIZ_CMD_RE = re.compile(r"^/viz(?:\s+(.*))?$", re.I | re.S)


def parse_context_state(raw: Any, *, expected_sid: str | None = None) -> dict[str, Any]:
    """Safely parse persisted chat context_state_json, optionally filtering by session ID."""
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


def build_usage_record(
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
class TurnContext:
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
class TurnPromptInput:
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
class TurnPromptPackage:
    """Framed prompt text plus updated context-delta state produced for a turn attempt."""

    framed: str
    next_ctx_state: dict[str, Any]
    next_briefs: list[dict[str, Any]]
    prev_est_chars: int
    rotation_info: dict[str, Any] | None
    resolved_notes: list[dict[str, Any]]


def _append_doc_context(
    ws: Workspace,
    *,
    chat_id: str,
    source_id: str,
    ctx: TurnContext,
    req: TurnPromptInput,
    prev_hashes: dict[str, str],
    next_hashes: dict[str, str],
    prev_page_keys: dict[str, dict[str, Any]],
    next_page_keys: dict[str, dict[str, Any]],
    prev_viewport: dict[str, Any],
    blocks: list[str],
    fresh_brief_source_ids: set[str],
    next_briefs: list[dict[str, Any]],
    apply_full_source_brief: Callable[..., list[dict[str, Any]]],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Append viewport, annotation, page, library-scope, and full-source brief blocks for reader/manuscript chats."""
    kind = ctx.kind
    src = sources.get_source(ws, source_id)
    if kind == "reader":
        dossier_docs = [src]
        static_lines = [
            f"source_id={_xml_attr(src['id'])} slug={_xml_attr(src['slug'])} title={_xml_attr(src['title'])}",
            f"library_search={'on' if ctx.eff_search_lib else 'off (this paper only)'}",
        ]
        ctx_tag, ctx_hash_key = "reader-context", "reader_ctx"
        empty_lbl = "(0 matching library papers — active paper only)"
        disabled_lbl = "disabled (active paper only)"
    else:
        att_rows = sorted(
            sources.list_sources(ws, kind="manuscript", parent_source_id=src["id"]),
            key=lambda a: str(a["id"]),
        )
        dossier_docs = [src, *att_rows]
        static_lines = [
            f"dossier_source_id={_xml_attr(src['id'])} slug={_xml_attr(src['slug'])} title={_xml_attr(src['title'])} has_body={src['has_body']}",
        ]
        with contextlib.suppress(LookupError):
            ev = reviews.get_evaluation(ws, src["id"])["evaluation"]
            static_lines.append(
                f"evaluation_id={_xml_attr(ev['id'])} doc_type={_xml_attr(ev.get('doc_type', 'manuscript'))}"
            )
        if att_rows:
            static_lines.append("attachments:")
            static_lines.extend(
                f"- source_id={_xml_attr(att['id'])} slug={_xml_attr(att['slug'])} "
                f"kind={_xml_attr(att.get('resource_kind') or 'transcript')} title={_xml_attr(att['title'])}"
                for att in att_rows
            )
        static_lines.append(
            f"library_search={'on' if ctx.eff_search_lib else 'off (this dossier and attachments only)'}"
        )
        ctx_tag, ctx_hash_key = "manuscript-context", "manuscript_ctx"
        empty_lbl = "(0 matching library papers)"
        disabled_lbl = "disabled (dossier and attachments only)"

    doc_ids = [str(d["id"]) for d in dossier_docs]
    slug_by_id = {str(d["id"]): str(d["slug"]) for d in dossier_docs}
    vp_page, vp_sid, next_viewport = append_viewport_context(
        tag=ctx_tag,
        hash_key=ctx_hash_key,
        static_lines=static_lines,
        reader_context=req.reader_context,
        prev_hashes=prev_hashes,
        next_hashes=next_hashes,
        prev_viewport=prev_viewport,
        blocks=blocks,
        include_source_id=(kind == "manuscript"),
    )
    append_reader_annotations(
        ws,
        source_ids=doc_ids,
        primary_source_id=src["id"],
        slug_by_id=slug_by_id,
        include_annotations=req.rc_include_annotations,
        annotation_ids=req.rc_annotation_ids,
        prev_hashes=prev_hashes,
        next_hashes=next_hashes,
        blocks=blocks,
    )
    active_doc = next((d for d in dossier_docs if str(d["id"]) == vp_sid), src) if kind == "manuscript" else src
    append_source_pages(
        ws,
        doc_src=active_doc,
        include_current_page=req.rc_include_current_page,
        current_page=vp_page,
        requested_pages=req.rc_pages,
        prev_hashes=prev_hashes,
        next_hashes=next_hashes,
        prev_page_keys=prev_page_keys,
        next_page_keys=next_page_keys,
        blocks=blocks,
    )
    append_library_scope_block(
        ws,
        eff_search_lib=ctx.eff_search_lib,
        extra_lib_ids=ctx.extra_lib_ids,
        empty_label=empty_lbl,
        disabled_label=disabled_lbl,
        prev_hashes=prev_hashes,
        next_hashes=next_hashes,
        blocks=blocks,
    )
    if req.full_source:
        if kind == "manuscript":
            def _has_raw(doc_row: dict[str, Any]) -> bool:
                rp = safe_child(ws.source_dir(doc_row["id"], doc_row["kind"]), "raw.md")
                return rp.is_file() and rp.stat().st_size > 0

            brief_src = next((d for d in dossier_docs if str(d["id"]) == vp_sid and _has_raw(d)), None) or next(
                (d for d in dossier_docs if _has_raw(d)), src
            )
        else:
            brief_src = src
        next_briefs = apply_full_source_brief(
            brief_state=req.brief_state,
            chat_id=chat_id,
            brief_src=brief_src,
            question=req.content,
            prior_msgs=req.prior_msgs,
            settings=ctx.settings,
            effective_model=ctx.effective_model,
            small_model_override=ctx.chat_small_model,
            pre_tools=req.pre_tools,
            blocks=blocks,
            fresh_brief_source_ids=fresh_brief_source_ids,
            next_briefs=next_briefs,
        )
    return next_viewport, next_briefs


def _append_synth_scope(
    ws: Workspace,
    *,
    scope: dict[str, Any],
    project_id: str | None,
    prev_hashes: dict[str, str],
    next_hashes: dict[str, str],
    blocks: list[str],
) -> None:
    """Append hash-deduplicated <ask-scope> block for synthesis chats."""
    sids = search.resolve_scope(ws, scope)
    if sids is None:
        scope_txt = "all non-manuscript sources"
    elif not sids:
        scope_txt = "(empty scope — 0 matching sources)"
    else:
        scope_txt = format_source_id_list(ws, sids)
    scope_lines = [f"scope_in={scope_txt}"]
    if project_id:
        scope_lines.append(f"project_id={_xml_attr(project_id)}")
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
        rrow = ws.db.conn.execute(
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


def _append_grading_context(
    ws: Workspace,
    *,
    ctx: TurnContext,
    prev_hashes: dict[str, str],
    next_hashes: dict[str, str],
    blocks: list[str],
) -> None:
    """Append hash-deduplicated <grading-comparison-context> block for cross-manuscript grading chats."""
    cmp_lines = ["mode=read-only cross-manuscript & research comparison chat"]
    if ctx.selected_manuscripts:
        cmp_lines.append("manuscripts:")
        for ms in ctx.selected_manuscripts:
            ms_id = str(ms["id"])
            ms_src = sources.get_source(ws, ms_id)
            ev: dict[str, Any] = {}
            with contextlib.suppress(LookupError):
                ev = reviews.get_evaluation(ws, ms_id).get("evaluation") or {}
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
                sources.list_sources(ws, kind="manuscript", parent_source_id=ms_id),
                key=lambda a: str(a["id"]),
            )
            for att in att_rows:
                cmp_lines.append(
                    f"  - attachment source_id={_xml_attr(att['id'])} slug={_xml_attr(att['slug'])} "
                    f"kind={_xml_attr(att.get('resource_kind') or 'transcript')} title={_xml_attr(att['title'])}"
                )
    else:
        cmp_lines.append("manuscripts=(none selected — ask the user to select manuscripts in + Scope)")
    if not ctx.eff_search_lib:
        cmp_lines.append("research_sources=(none selected — ask the user to select research sources in + Scope)")
    elif ctx.allowed_paper_ids is None:
        cmp_lines.append("research_sources=all non-manuscript research sources")
    elif not ctx.allowed_paper_ids:
        cmp_lines.append("research_sources=(empty research scope — 0 matching sources)")
    else:
        cmp_lines.append(f"research_sources={format_source_id_list(ws, ctx.allowed_paper_ids)}")
    for rrow in resolve_scoped_review_rows(ws, ctx.scope if isinstance(ctx.scope, dict) else {}):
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


def _append_attached_notes(
    ws: Workspace,
    *,
    kind: str,
    scope: dict[str, Any],
    row_note_id: str | None,
    note_slug: str | None,
    note_slugs: list[str] | None,
    prev_hashes: dict[str, str],
    next_hashes: dict[str, str],
    prev_note_slugs: dict[str, str],
    blocks: list[str],
) -> tuple[list[dict[str, Any]], set[str], dict[str, str]]:
    """Resolve and append hash-deduplicated <current-note> / <attached-notes> / <detached-note> blocks."""
    note_refs: list[str] = []
    if kind != "manuscript":
        if note_slug:
            note_refs.append(note_slug)
        for ns in note_slugs or []:
            if ns:
                note_refs.append(ns)
        if row_note_id:
            note_refs.append(row_note_id)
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
            note = notes_chats.get_note(ws, nref, scope=note_scope)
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
    return resolved_notes, seen_nids, next_note_slugs


def _append_linked_context(
    ws: Workspace,
    *,
    chat_id: str,
    ctx: TurnContext,
    linked_refs: list[str] | None,
    seen_note_ids: set[str],
    prev_hashes: dict[str, str],
    next_hashes: dict[str, str],
    blocks: list[str],
    format_linked: Callable[..., str] | None = None,
) -> None:
    """Append hash-deduplicated <attached-context> or <detached-context/> for linked references."""
    raw_linked: list[str] = []
    if isinstance(ctx.scope, dict):
        for lr in ctx.scope.get("linked_refs") or []:
            if lr:
                raw_linked.append(str(lr))
    for lr in linked_refs or []:
        if lr:
            raw_linked.append(str(lr))
    allowed_paper_set = set(ctx.allowed_paper_ids) if ctx.allowed_paper_ids is not None else None
    dossier_id_set = ctx.dossier_ids if ctx.kind in ("manuscript", "grading") else None
    if raw_linked:
        if format_linked is not None:
            ctx_text = format_linked(
                raw_linked,
                skip_note_ids=seen_note_ids,
                chat_kind=ctx.kind,
                chat_id=chat_id,
                allowed_paper_ids=allowed_paper_set,
                allowed_note_ids=set() if ctx.kind in ("manuscript", "grading") else seen_note_ids,
                allowed_collection_ids=ctx.allowed_col_ids if allowed_paper_set is not None else None,
                dossier_ids=dossier_id_set,
            )
        else:
            ctx_text = format_linked_context(
                ws,
                raw_linked,
                skip_note_ids=seen_note_ids,
                chat_kind=ctx.kind,
                chat_id=chat_id,
                allowed_paper_ids=allowed_paper_set,
                allowed_note_ids=set() if ctx.kind in ("manuscript", "grading") else seen_note_ids,
                allowed_collection_ids=ctx.allowed_col_ids if allowed_paper_set is not None else None,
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


def _append_mode_viz_and_stance(
    *,
    kind: str,
    eff_propose: bool,
    prev_propose: bool | None,
    stance: str,
    prev_stance: str,
    content: str,
    blocks: list[str],
) -> str:
    """Append <propose-mode>, /viz <viz-request>, and <spar-stance> blocks and return the normalized prompt body."""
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
    viz_cmd_match = _VIZ_CMD_RE.match(content.strip()) if kind in ("synth", "reader", "manuscript", "grading") else None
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
    return prompt_content


def build_turn_prompt(
    ws: Workspace,
    *,
    chat_id: str,
    row: Any,
    ctx: TurnContext,
    req: TurnPromptInput,
    sid: str,
    created_new_session: bool,
    raw_ctx_state: str,
    apply_full_source_brief: Callable[..., list[dict[str, Any]]],
    format_linked: Callable[..., str] | None = None,
) -> TurnPromptPackage:
    """Construct hash-deduplicated delta context blocks and the framed prompt for a chat turn."""
    prev_ctx = parse_context_state(raw_ctx_state, expected_sid=sid)
    prev_hashes: dict[str, str] = dict(prev_ctx.get("hashes") or {})
    prev_note_slugs: dict[str, str] = dict(prev_ctx.get("note_slugs") or {})
    prev_page_keys: dict[str, dict[str, Any]] = dict(prev_ctx.get("page_keys") or {})
    prev_viewport: dict[str, Any] = dict(prev_ctx.get("viewport") or {})
    prev_stance = str(prev_ctx.get("stance") or "discuss")
    prev_propose: bool | None = prev_ctx.get("propose") if isinstance(prev_ctx.get("propose"), bool) else None
    prev_est_chars = 0 if created_new_session else int(prev_ctx.get("est_chars") or 0)

    next_hashes: dict[str, str] = dict(prev_hashes)
    next_page_keys: dict[str, dict[str, Any]] = {}
    next_viewport: dict[str, Any] = dict(prev_viewport)
    next_briefs: list[dict[str, Any]] = list(
        prev_ctx.get("briefs") if isinstance(prev_ctx.get("briefs"), list) else ctx.carried_briefs_source
    )
    fresh_brief_source_ids: set[str] = set()
    blocks: list[str] = []

    if ctx.kind in ("reader", "manuscript") and row["source_id"]:
        next_viewport, next_briefs = _append_doc_context(
            ws,
            chat_id=chat_id,
            source_id=str(row["source_id"]),
            ctx=ctx,
            req=req,
            prev_hashes=prev_hashes,
            next_hashes=next_hashes,
            prev_page_keys=prev_page_keys,
            next_page_keys=next_page_keys,
            prev_viewport=prev_viewport,
            blocks=blocks,
            fresh_brief_source_ids=fresh_brief_source_ids,
            next_briefs=next_briefs,
            apply_full_source_brief=apply_full_source_brief,
        )
    elif ctx.kind == "synth":
        _append_synth_scope(
            ws,
            scope=ctx.scope,
            project_id=row["project_id"],
            prev_hashes=prev_hashes,
            next_hashes=next_hashes,
            blocks=blocks,
        )
    elif ctx.kind == "grading":
        _append_grading_context(
            ws,
            ctx=ctx,
            prev_hashes=prev_hashes,
            next_hashes=next_hashes,
            blocks=blocks,
        )

    resolved_notes, seen_nids, next_note_slugs = _append_attached_notes(
        ws,
        kind=ctx.kind,
        scope=ctx.scope,
        row_note_id=row["note_id"],
        note_slug=req.note_slug,
        note_slugs=req.note_slugs,
        prev_hashes=prev_hashes,
        next_hashes=next_hashes,
        prev_note_slugs=prev_note_slugs,
        blocks=blocks,
    )
    _append_linked_context(
        ws,
        chat_id=chat_id,
        ctx=ctx,
        linked_refs=req.linked_refs,
        seen_note_ids=seen_nids,
        prev_hashes=prev_hashes,
        next_hashes=next_hashes,
        blocks=blocks,
        format_linked=format_linked,
    )
    prompt_content = _append_mode_viz_and_stance(
        kind=ctx.kind,
        eff_propose=ctx.eff_propose,
        prev_propose=prev_propose,
        stance=req.stance,
        prev_stance=prev_stance,
        content=req.content,
        blocks=blocks,
    )

    rotation_info: dict[str, Any] | None = None
    if created_new_session and req.prior_msgs:
        hist_block, kept_msgs, total_msgs = _build_chat_history_payload(req.prior_msgs)
        carried_brief_blocks = _build_carried_briefs_blocks(
            ctx.carried_briefs_source,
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
        "stance": req.stance,
        "propose": ctx.eff_propose,
        "briefs": next_briefs,
    }
    blocks.append(prompt_content)
    return TurnPromptPackage(
        framed="\n\n".join(blocks),
        next_ctx_state=next_ctx_state,
        next_briefs=next_briefs,
        prev_est_chars=prev_est_chars,
        rotation_info=rotation_info,
        resolved_notes=resolved_notes,
    )

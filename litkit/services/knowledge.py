"""Knowledge service: verified quotes, 5 item kinds, relations, checks with human promotion, impact graph."""
from __future__ import annotations

import json
import re
from collections import deque
from collections.abc import Iterable
from typing import Any

from .. import grounding
from ..db import (
    AuthorityError,
    JSON_EACH_SQL,
    ManuscriptError,
    delete_search_unit,
    index_item,
    json_id_array,
    promote_record_to_human,
    require_non_manuscript,
    require_quote_writable,
    require_write_permission,
)
from ..models import (
    Actor,
    GradeAssessment,
    canonical_digest,
    compute_check_state,
    new_provenance,
    now_iso,
    short_id,
)
from ..models.common import quote_check_sig
from . import _passage, screening
from .sources import (
    _delete_orphaned_proposals,
    delete_item_rows,
    format_page_ref,
    get_source,
    open_basis_objection,
    resolve_source_page_labels,
    unlink_quote_references,
)
from .workspace import CUSTOM_CLAIM_TYPE_SLUG_RE, Workspace, dump_json

ITEM_PREFIX = {
    "cited": "fa",
    "finding": "fn",
    "synthesized": "sf",
    "model": "mo",
    "question": "rq",
}
CLAIMS = frozenset({"cited", "finding", "synthesized", "model"})
DERIVED = frozenset({"synthesized", "model"})
STANCES = frozenset({"supports", "contests", "mixed"})
MODEL_TYPES = frozenset({"", "explanation", "process"})
BUILTIN_CLAIM_TYPES = frozenset({"future-work", "limitation", "assumption", "definition"})
CRITIQUE = "critique"  # quote label; the criticism is in the note, the passage is what it is about
_NOTE_WIKILINK_RE = re.compile(r"\[\[([^\]|#]+)")
_NOTE_FIGURE_PREFIX_RE = re.compile(r"^(?:map|compare):\s*", re.I)
_MIN_AGENT_QUOTE_CHARS = 10
_MIN_AGENT_QUOTE_WORDS = 2


class OpenObjectionError(ValueError):
    """Accepting a claim whose open objections the caller has not explicitly settled."""


class StaleCheckError(ValueError):
    """Checking an item or quote whose content changed since it was loaded (409 conflict)."""


def _count_occurrences(folded_hay: str, needle: str) -> int:
    count = 0
    pos = 0
    while (idx := grounding.find(folded_hay, needle, pos)) >= 0:
        count += 1
        pos = idx + max(1, len(needle))
        if count >= 2:
            return count
    return count


def _is_abstract_only_quote(
    ws: Workspace,
    src: dict[str, Any],
    text: str,
    *,
    loaded: dict[str, Any] | None = None,
    needle: str | None = None,
    in_table: bool = False,
) -> bool:
    """True when `text` occurs in or overlaps a paper's detected Abstract and nowhere in its body, tables, or captions."""
    if in_table or src.get("kind") != "paper":
        return False
    info = screening.get_source_abstract(ws, src["id"], cap=8000, allow_fallback=False)
    if not info.get("is_abstract") or not info.get("text"):
        return False
    abs_text = str(info["text"]).rstrip("…").strip()
    folded_abs = grounding.fold(abs_text, lines=False)
    if not folded_abs:
        return False
    q_needle = needle if needle is not None else grounding.fold(text, lines=False)
    if not q_needle:
        return False

    src_loaded = loaded if loaded is not None else _passage.load_source_haystacks(ws, src)
    table_hays = [grounding.fold(ttxt, lines=False) for _, ttxt in src_loaded["table_texts"] if ttxt]
    cap_hays = [grounding.fold(str(f["caption"]), lines=False) for f in src_loaded["fig_rows"] if f.get("caption")]
    if any(grounding.find(h, q_needle) >= 0 for h in (*table_hays, *cap_hays)):
        return False

    raw_md = str(src_loaded["raw_md"] or "")
    body_hays: list[str] = []
    folded_raw = ""
    abs_span: tuple[int, int] | None = None
    if raw_md:
        folded_raw = grounding.fold(raw_md, lines=False)
        idx = grounding.find(folded_raw, folded_abs)
        if idx >= 0:
            abs_span = (idx, idx + len(folded_abs))
        else:
            abs_words = folded_abs.split()
            if len(abs_words) >= 8:
                head = " ".join(abs_words[:5])
                tail = " ".join(abs_words[-5:])
                s_idx = grounding.find(folded_raw, head)
                if 0 <= s_idx < 20_000:
                    search_start = s_idx + len(head)
                    search_end = min(len(folded_raw), s_idx + len(folded_abs) + 200)
                    e_idx = -1
                    pos = search_start
                    while (nxt := grounding.find(folded_raw, tail, pos)) >= 0:
                        if nxt + len(tail) > search_end:
                            break
                        e_idx = nxt
                        pos = nxt + 1
                    if e_idx >= 0:
                        abs_span = (s_idx, e_idx + len(tail))
        if abs_span is not None:
            after = folded_raw[abs_span[1] :].strip()
            if after:
                body_hays.append(after)
    else:
        for b in src_loaded["block_rows"]:
            sec = str(b.get("section") or "").strip()
            txt = str(b.get("text") or "").strip()
            if not txt or re.fullmatch(r"abstract", sec, re.I):
                continue
            fb = grounding.fold(txt, lines=False)
            if not fb:
                continue
            if sec or grounding.find(folded_abs, fb) < 0:
                body_hays.append(fb)

    non_abs_hays = [*body_hays, *table_hays, *cap_hays]
    if any(grounding.find(h, q_needle) >= 0 for h in non_abs_hays):
        return False
    if sum(len(h) for h in non_abs_hays) < 40:
        return False
    if grounding.find(folded_abs, q_needle) >= 0:
        return True
    if abs_span is not None and folded_raw:
        s_idx, e_idx = abs_span
        pos = 0
        while (m_idx := grounding.find(folded_raw, q_needle, pos)) >= 0:
            if m_idx < e_idx and m_idx + len(q_needle) > s_idx:
                return True
            if m_idx >= e_idx:
                break
            pos = m_idx + 1
    return False


def _verify_quote_full(
    ws: Workspace,
    src: dict[str, Any],
    text: str,
    page: int | None,
    *,
    lines: list[int] | None = None,
    speaker: str = "",
    block_id: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Verify verbatim quote against raw.md / tables/*.md / captions / refined blocks; resolve actual place & rects."""
    is_transcript = src.get("kind") == "transcript"
    loaded, matched_text, needle, in_table, matched_blocks = _passage.match_verbatim_haystacks(
        ws,
        src,
        text,
        line_mode=is_transcript,
        kind_label="quote",
        not_found_label="quote",
        no_text_noun="quotes",
    )
    raw_md = loaded["raw_md"]
    resolved_lines = lines
    resolved_speaker = speaker
    resolved_block_id = block_id
    occ_count = 1
    is_first_occurrence = True

    if is_transcript:
        occ_count = len(matched_blocks) if matched_blocks else (
            _count_occurrences(grounding.fold(raw_md, lines=True), needle) if raw_md else 1
        )
        chosen = None
        if matched_blocks:
            if block_id:
                chosen = next((b for b in matched_blocks if b["block_id"] == block_id), None)
            if chosen is None and lines:
                target_l = int(lines[0])
                chosen = next(
                    (
                        b for b in matched_blocks
                        if b["line_start"] is not None
                        and int(b["line_start"]) <= target_l <= int(b["line_end"] if b["line_end"] is not None else b["line_start"])
                    ),
                    None,
                )
            if chosen is None and speaker:
                chosen = next((b for b in matched_blocks if (b["speaker"] or "") == speaker), None)
            if chosen is None:
                chosen = matched_blocks[0]
            is_first_occurrence = chosen["block_id"] == matched_blocks[0]["block_id"]
            resolved_block_id = chosen["block_id"]
            if chosen["line_start"] is not None:
                ls = int(chosen["line_start"])
                le = int(chosen["line_end"] if chosen["line_end"] is not None else ls)
                resolved_lines = [ls, le]
            resolved_speaker = chosen["speaker"] or ""
        elif actor == "agent":
            resolved_lines = None
            resolved_speaker = ""
        # B1-11: enforce minimum meaningful length for agent quotes (except whole short transcript turns or tables)
        if actor == "agent":
            words = re.findall(r"[^\W_]+", matched_text)
            if len(matched_text) < _MIN_AGENT_QUOTE_CHARS or len(words) < _MIN_AGENT_QUOTE_WORDS:
                whole_turn = False
                if chosen is not None:
                    blk_txt = (chosen["text"] or "").strip()
                    body = re.sub(r"^[^:\n]{1,40}:\s*", "", blk_txt, count=1).strip()
                    if grounding.fold(body, lines=True) == needle or grounding.fold(blk_txt, lines=True) == needle:
                        whole_turn = True
                if not in_table and not whole_turn:
                    raise ValueError(
                        f"quote is too short to serve as agent evidence (minimum {_MIN_AGENT_QUOTE_WORDS} words and {_MIN_AGENT_QUOTE_CHARS} characters)"
                    )
        return {
            "text": matched_text,
            "page": None,
            "rects": [],
            "lines": resolved_lines,
            "speaker": resolved_speaker,
            "block_id": resolved_block_id,
            "occ_count": occ_count,
            "is_first_occurrence": is_first_occurrence,
        }

    # PDF / page-based source: derive actual matching page(s)
    if actor == "agent":
        words = re.findall(r"[^\W_]+", matched_text)
        if (len(matched_text) < _MIN_AGENT_QUOTE_CHARS or len(words) < _MIN_AGENT_QUOTE_WORDS) and not in_table:
            raise ValueError(
                f"quote is too short to serve as agent evidence (minimum {_MIN_AGENT_QUOTE_WORDS} words and {_MIN_AGENT_QUOTE_CHARS} characters)"
            )
        if _is_abstract_only_quote(ws, src, matched_text, loaded=loaded, needle=needle, in_table=in_table):
            raise ValueError(
                "quotes from the Abstract cannot be used as evidence; cite the paper's body (Results, Discussion, Methods, or tables)"
            )

    resolved_page, rects, matched_pages = _passage.resolve_pdf_page_and_rects(
        loaded, src, matched_text, needle, page, matched_blocks, cross_page_refold=True
    )
    if raw_md:
        occ_count = max(len(matched_pages), _count_occurrences(grounding.fold(raw_md, lines=False), needle))
    elif matched_pages:
        occ_count = max(occ_count, len(matched_pages))
    is_first_occurrence = (resolved_page == matched_pages[0]) if matched_pages else True

    return {
        "text": matched_text,
        "page": resolved_page,
        "rects": rects,
        "lines": None,
        "speaker": "",
        "block_id": resolved_block_id,
        "occ_count": occ_count,
        "is_first_occurrence": is_first_occurrence,
    }


def verify_quote_in_source(
    ws: Workspace,
    src: dict[str, Any],
    text: str,
    page: int | None,
    *,
    actor: Actor = "human",
) -> tuple[int | None, list[list[float]]]:
    """Verify verbatim quote against immutable raw.md / tables/*.md / figure captions / blocks; compute PDF rects."""
    res = _verify_quote_full(ws, src, text, page, actor=actor)
    return res["page"], res["rects"]


def _same_quote_place(existing: dict[str, Any], *, is_transcript: bool, page: int | None, lines: list[int] | None, speaker: str) -> bool:
    """True when an existing quote record points to the same place (line/speaker or page) as the new request."""
    if is_transcript:
        try:
            ex_lines = json.loads(existing["lines_json"]) if existing.get("lines_json") else None
        except Exception:
            ex_lines = None
        if lines and ex_lines and int(lines[0]) != int(ex_lines[0]):
            return False
        if speaker and existing.get("speaker") and speaker != existing["speaker"]:
            return False
        return True
    if page is not None and existing.get("page") is not None and int(page) != int(existing["page"]):
        return False
    return True


def _resolve_unverified_transcript_loc(
    ws: Workspace,
    source_id: str,
    clean_text: str,
    lines: list[int] | None,
    speaker: str,
    block_id: str | None,
) -> tuple[list[int] | None, str, str | None]:
    if lines and speaker and block_id:
        return lines, speaker, block_id
    needle = grounding.fold(clean_text, lines=True)
    brows = ws.db.conn.execute(
        "SELECT block_id, line_start, line_end, speaker, text FROM source_blocks WHERE source_id = ? ORDER BY line_start, rowid",
        (source_id,),
    ).fetchall()
    matched_block = next(
        (br for br in brows if grounding.find(grounding.fold(br["text"] or "", lines=True), needle) >= 0),
        None,
    )
    if matched_block is not None:
        if not block_id:
            block_id = matched_block["block_id"]
        if not lines and matched_block["line_start"] is not None:
            ls = int(matched_block["line_start"])
            le = int(matched_block["line_end"] or ls)
            lines = [ls, le]
        if not speaker and matched_block["speaker"]:
            speaker = matched_block["speaker"]
    elif lines and not speaker:
        target_l = int(lines[0])
        for br in brows:
            ls = br["line_start"]
            le = br["line_end"] if br["line_end"] is not None else ls
            if ls is not None and le is not None and ls <= target_l <= le:
                if br["speaker"]:
                    speaker = br["speaker"]
                if not block_id:
                    block_id = br["block_id"]
                break
    return lines, speaker, block_id


def _update_existing_quote(
    tx: Any,
    existing: dict[str, Any],
    *,
    qid: str,
    source_id: str,
    clean_label: str,
    clean_note: str,
    actor: Actor,
    updated_at: str,
) -> dict[str, Any]:
    if actor == "human":
        final_label = clean_label if clean_label else existing["label"]
        final_note = clean_note if clean_note else existing["note"]
        upd: dict[str, Any] = {}
        if final_label != existing["label"]:
            upd["label"] = final_label
        if final_note != existing["note"]:
            upd["note"] = final_note
        if upd:
            upd["updated_at"] = updated_at
            tx.update_row("quotes", {"id": qid}, upd)
        final_sig = quote_check_sig(source_id, existing["text"], final_label)
        clear_note = "" if existing["check_state"] == "rejected" else None
        return promote_record_to_human(
            tx, "quotes", {"id": qid}, check_sig=final_sig, check_note=clear_note, ts=updated_at
        )
    if existing["owner"] == "agent" and existing["check_state"] != "rejected":
        upd = {}
        if clean_label and not existing["label"]:
            upd["label"] = clean_label
        if clean_note and not existing["note"]:
            upd["note"] = clean_note
        if upd:
            try:
                require_quote_writable(tx.conn, qid, actor)
            except AuthorityError:
                return existing
            upd["updated_at"] = updated_at
            return tx.update_row("quotes", {"id": qid}, upd)
    return existing


def add_quote(
    ws: Workspace,
    source_ref: str,
    text: str,
    *,
    locator_type: str = "page",
    locator: str = "",
    page: int | None = None,
    lines: list[int] | None = None,
    speaker: str = "",
    block_id: str | None = None,
    label: str = "",
    note: str = "",
    verify_verbatim: bool = True,
    _verified: dict[str, Any] | None = None,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    src = get_source(ws, source_ref)
    require_non_manuscript(ws.db.conn, src["id"], what="quotes")
    clean = " ".join(text.split())
    if not clean:
        raise ValueError("quote text cannot be empty")
    is_transcript = src.get("kind") == "transcript"
    rects: list[list[float]] = []
    occ_count = 1
    is_first_occurrence = True
    if verify_verbatim:
        v = _verified if _verified is not None else _verify_quote_full(
            ws, src, clean, page, lines=lines, speaker=speaker, block_id=block_id, actor=actor
        )
        clean, page, rects = v["text"], v["page"], v["rects"]
        occ_count, is_first_occurrence = v["occ_count"], v["is_first_occurrence"]
        if is_transcript:
            locator_type = "line"
            lines, speaker, block_id = v["lines"], v["speaker"], v["block_id"]
    elif is_transcript:
        locator_type = "line"
        lines, speaker, block_id = _resolve_unverified_transcript_loc(
            ws, src["id"], clean, lines, speaker, block_id
        )
    if is_transcript and lines:
        derived_loc = f"l{lines[0]}" if len(lines) == 1 or lines[0] == lines[-1] else f"l{lines[0]}-{lines[-1]}"
        if not locator or actor == "agent":
            locator = derived_loc
    prov = new_provenance(actor, model)
    clean_label = CRITIQUE if label.strip().lower() == CRITIQUE else label.strip()
    clean_note = note.strip()
    if clean_label == CRITIQUE and not clean_note:
        raise ValueError("a critique needs its criticism in `note`")
    critique = {"critique": clean_note} if clean_label == CRITIQUE else {}
    place_tag = f"line:{lines[0]}" if (is_transcript and lines) else (f"page:{page}" if (not is_transcript and page is not None) else "")
    base_payload = {"source_id": src["id"], "norm": grounding.norm(clean), **critique}
    base_qid = short_id("q", base_payload, length=8)
    use_place_id = bool(place_tag and occ_count > 1 and not is_first_occurrence)
    qid = short_id("q", {**base_payload, "place": place_tag}, length=8) if use_place_id else base_qid
    sig = quote_check_sig(src["id"], clean, clean_label)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="quote", summary=f"quote {qid}") as tx:
        existing = tx.fetch_one("quotes", {"id": qid})
        if existing and not use_place_id and place_tag and not _same_quote_place(
            existing, is_transcript=is_transcript, page=page, lines=lines, speaker=speaker
        ):
            qid = short_id("q", {**base_payload, "place": place_tag}, length=8)
            existing = tx.fetch_one("quotes", {"id": qid})
        if existing:
            return _update_existing_quote(
                tx,
                existing,
                qid=qid,
                source_id=src["id"],
                clean_label=clean_label,
                clean_note=clean_note,
                actor=actor,
                updated_at=prov.updated_at,
            )
        return tx.insert_row(
            "quotes",
            {
                "id": qid,
                "source_id": src["id"],
                "text": clean,
                "locator_type": locator_type,
                "locator": locator,
                "page": page,
                "lines_json": dump_json(lines) if lines is not None else None,
                "speaker": speaker,
                "rects_json": dump_json(rects),
                "block_id": block_id,
                "label": clean_label,
                "note": clean_note,
                "owner": prov.owner,
                "origin_actor": prov.origin_actor,
                "origin_model": prov.origin_model,
                "created_at": prov.created_at,
                "updated_at": prov.updated_at,
                "approved_at": prov.approved_at,
                "check_state": "checked" if actor == "human" else "unchecked",
                "check_sig": sig if actor == "human" else None,
            },
            {"id": qid},
        )


def expire_quote_dependents(
    tx: Any,
    quote_ids: Iterable[str],
    ts: str,
    *,
    item_ids: Iterable[str] = (),
) -> None:
    """Expire checked rows across all dependent tables referencing affected quotes (and optional items)."""
    qids = list(dict.fromkeys(quote_ids))
    iids = list(dict.fromkeys(item_ids))
    if qids:
        q_json = json_id_array(qids)
        for tbl, pk_cols in (
            ("source_profile_fields", ("source_id", "field")),
            ("source_types", ("source_id", "label")),
            ("source_paper_rqs", ("id",)),
            ("code_assignments", ("code_id", "quote_id")),
        ):
            cols_sql = ", ".join(pk_cols)
            for row in tx.conn.execute(
                f"SELECT {cols_sql} FROM {tbl} WHERE quote_id IN ({JSON_EACH_SQL}) AND check_state = 'checked'",
                (q_json,),
            ).fetchall():
                tx.update_row(tbl, {c: row[c] for c in pk_cols}, {"check_state": "expired", "updated_at": ts})
        for row in tx.conn.execute(
            f"SELECT DISTINCT c.source_id, c.rq_id FROM source_rq_coverage c, json_each(c.quote_ids_json) j "
            f"WHERE j.value IN ({JSON_EACH_SQL}) AND c.check_state = 'checked'",
            (q_json,),
        ).fetchall():
            tx.update_row(
                "source_rq_coverage",
                {"source_id": row["source_id"], "rq_id": row["rq_id"]},
                {"check_state": "expired", "updated_at": ts},
            )
        for cc in tx.conn.execute(
            f"SELECT DISTINCT cc.row_id, cc.column_id FROM compare_evidence ce "
            f"JOIN compare_cells cc ON cc.row_id = ce.row_id AND cc.column_id = ce.column_id "
            f"WHERE ce.quote_id IN ({JSON_EACH_SQL}) AND cc.check_state = 'checked'",
            (q_json,),
        ).fetchall():
            tx.update_row(
                "compare_cells",
                {"row_id": cc["row_id"], "column_id": cc["column_id"]},
                {"check_state": "expired", "updated_at": ts},
            )
    if iids:
        i_json = json_id_array(iids)
        for cc in tx.conn.execute(
            f"SELECT DISTINCT cc.row_id, cc.column_id FROM compare_evidence ce "
            f"JOIN compare_cells cc ON cc.row_id = ce.row_id AND cc.column_id = ce.column_id "
            f"WHERE ce.item_id IN ({JSON_EACH_SQL}) AND cc.check_state = 'checked'",
            (i_json,),
        ).fetchall():
            tx.update_row(
                "compare_cells",
                {"row_id": cc["row_id"], "column_id": cc["column_id"]},
                {"check_state": "expired", "updated_at": ts},
            )


def check_quote(
    ws: Workspace,
    quote_id: str,
    verdict: str,
    *,
    note: str = "",
    expected_sig: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Human verdict on a passage that stands for itself (a limitation, definition, critique, ...)."""
    if actor != "human":
        raise AuthorityError("checking passages is human-only")
    if verdict not in ("accept", "reject"):
        raise ValueError("verdict must be accept or reject")
    with ws.db.transaction(actor="human", tool="quote_check", summary=f"{verdict} {quote_id}") as tx:
        q = tx.fetch_one("quotes", {"id": quote_id})
        if q is None:
            raise LookupError(f"quote not found: {quote_id}")
        sig = quote_check_sig(q["source_id"], q["text"], q["label"])
        if expected_sig is not None and sig != expected_sig:
            raise StaleCheckError(f"quote {quote_id} changed since it was loaded; reload and review again")
        if verdict == "accept":
            return promote_record_to_human(tx, "quotes", {"id": quote_id}, check_sig=sig, check_note=note.strip())
        if tx.conn.execute("SELECT 1 FROM item_quotes WHERE quote_id = ?", (quote_id,)).fetchone():
            raise ValueError("this passage backs a claim; reject the claim instead")
        ts = now_iso()
        res = tx.update_row("quotes", {"id": quote_id}, {"check_state": "rejected", "check_sig": sig, "check_note": note.strip(), "updated_at": ts})
        expire_quote_dependents(tx, (quote_id,), ts)
        return res


def delete_quote(ws: Workspace, quote_id: str, *, actor: Actor = "human", session_id: str | None = None) -> dict[str, Any]:
    with ws.db.transaction(actor=actor, session_id=session_id, tool="quote_delete", summary=f"delete {quote_id}") as tx:
        if tx.fetch_one("quotes", {"id": quote_id}) is None:
            raise LookupError(f"quote not found: {quote_id}")
        require_quote_writable(tx.conn, quote_id, actor, for_delete=True)
        citing_rows = tx.conn.execute(
            "SELECT i.id, i.kind, i.source_id FROM item_quotes iq JOIN items i ON i.id = iq.item_id WHERE iq.quote_id = ?",
            (quote_id,),
        ).fetchall()
        for r in citing_rows:
            iid, kind, item_sid = r["id"], r["kind"], r["source_id"]
            other_rows = tx.conn.execute(
                "SELECT iq.quote_id, q.source_id FROM item_quotes iq JOIN quotes q ON q.id = iq.quote_id "
                "WHERE iq.item_id = ? AND iq.quote_id != ?",
                (iid, quote_id),
            ).fetchall()
            other_qids = [oq["quote_id"] for oq in other_rows]
            if kind in ("finding", "cited"):
                if not other_qids:
                    raise ValueError(f"cannot delete quote {quote_id}: {kind} item {iid} would have no backing quotes")
                if item_sid and not any(oq["source_id"] == item_sid for oq in other_rows):
                    raise ValueError(f"cannot delete quote {quote_id}: {kind} item {iid} would have no quote from its own source")
        ts = now_iso()
        for r in citing_rows:
            iid = r["id"]
            tx.delete_row("item_quotes", {"item_id": iid, "quote_id": quote_id})
            open_basis_objection(tx, iid, f"backing quote {quote_id} was deleted", quote_id, ts)
            _flag_basis_change(tx, iid, "edited")
        expire_quote_dependents(tx, (quote_id,), ts, item_ids=[r["id"] for r in citing_rows])
        unlink_quote_references(tx, [quote_id])
        _delete_orphaned_proposals(tx, set(), set(), {quote_id}, open_only=True)
        return tx.delete_row("quotes", {"id": quote_id})


def _item_sig_from_parts(
    row: Any,
    qids: list[str],
    rel_rows: list[Any],
) -> str:
    inputs: list[tuple[str, str]] = []
    for r in rel_rows:
        if isinstance(r, tuple):
            rel, dst = r
        else:
            rel, dst = r["rel"], r["dst_item_id"]
        if rel in ("supports", "contests"):
            inputs.append((rel, dst))
    inputs.sort()
    payload: dict[str, Any] = {
        "kind": row["kind"],
        "statement": row["statement"],
        "source_id": row["source_id"],
        "about_work_id": row["about_work_id"],
        "about_source_id": row["about_source_id"],
        "stance": row["stance"],
        "design": row["design"],
        "sample_n": row["sample_n"],
        "scope_text": row["scope_text"],
        "method": row["method"],
        "predicts": row["predicts"],
        "grade_json": row["grade_json"],
        "quotes": qids,
        "inputs": inputs,
    }
    claim_type = str(
        (row.get("claim_type") if isinstance(row, dict) else (row["claim_type"] if "claim_type" in row.keys() else "")) or ""
    )
    if claim_type:
        payload["claim_type"] = claim_type
    synthesized = bool(
        (row.get("synthesized") if isinstance(row, dict) else (row["synthesized"] if "synthesized" in row.keys() else 0))
    )
    if synthesized and row["kind"] != "synthesized":
        payload["synthesized"] = True
    return canonical_digest(payload)


def compute_item_sig(
    ws: Workspace,
    item_id: str,
    *,
    row: dict[str, Any] | None = None,
    quote_ids: list[str] | None = None,
    relations: list[dict[str, Any]] | None = None,
) -> str:
    if row is not None and quote_ids is not None and relations is not None:
        return _item_sig_from_parts(row, quote_ids, relations)
    db_row = row if row is not None else ws.db.conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
    if db_row is None:
        raise LookupError(f"item not found: {item_id}")
    qids = (
        quote_ids
        if quote_ids is not None
        else [r["quote_id"] for r in ws.db.conn.execute("SELECT quote_id FROM item_quotes WHERE item_id = ? ORDER BY position, quote_id", (item_id,)).fetchall()]
    )
    rels: list[Any] = (
        relations
        if relations is not None
        else [
            (r["rel"], r["dst_item_id"])
            for r in ws.db.conn.execute(
                "SELECT rel, dst_item_id FROM item_relations WHERE src_item_id = ? AND rel IN ('supports', 'contests') ORDER BY rel, dst_item_id",
                (item_id,),
            ).fetchall()
        ]
    )
    return _item_sig_from_parts(db_row, qids, rels)


def _sync_item_search(tx: Any, item_id: str) -> None:
    row = tx.fetch_one("items", {"id": item_id})
    if row is None:
        delete_search_unit(tx, f"item:{item_id}")
    else:
        index_item(tx, row)


def _load_critiques_by_source(conn: Any, source_ids: Iterable[str]) -> dict[str, list[tuple[int, dict[str, Any], str]]]:
    """Batch-load non-rejected critique quotes for `source_ids`, preserving SQL creation order."""
    sids = sorted({str(s) for s in source_ids if s})
    if not sids:
        return {}
    by_src: dict[str, list[tuple[int, dict[str, Any], str]]] = {}
    for idx, r in enumerate(
        conn.execute(
            f"SELECT id, source_id, text, note, page, owner, check_state FROM quotes "
            f"WHERE LOWER(TRIM(label)) = ? AND check_state != 'rejected' AND source_id IN ({JSON_EACH_SQL}) ORDER BY created_at, id",
            (CRITIQUE, json_id_array(sids)),
        ).fetchall()
    ):
        cd = dict(r)
        by_src.setdefault(cd["source_id"], []).append((idx, cd, grounding.norm(cd["text"])))
    return by_src


def _match_critiques(
    quotes: list[dict[str, Any]],
    critiques_by_src: dict[str, list[tuple[int, dict[str, Any], str]]],
) -> list[dict[str, Any]]:
    """Return critiques from `critiques_by_src` whose passage overlaps any quote in `quotes`."""
    if not quotes or not critiques_by_src:
        return []
    texts_by_src: dict[str, list[str]] = {}
    for q in quotes:
        texts_by_src.setdefault(q["source_id"], []).append(grounding.norm(q["text"]))
    matched: list[tuple[int, dict[str, Any]]] = []
    seen_cids: set[str] = set()
    for sid, qnorms in texts_by_src.items():
        for idx, cd, cnorm in critiques_by_src.get(sid, ()):
            if cd["id"] not in seen_cids and any(cnorm in t or t in cnorm for t in qnorms):
                seen_cids.add(cd["id"])
                matched.append((idx, cd))
    matched.sort(key=lambda pair: pair[0])
    return [cd for _, cd in matched]


def _critiques_of(ws: Workspace, quotes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Critiques whose passage overlaps one of these passages."""
    if not quotes:
        return []
    return _match_critiques(quotes, _load_critiques_by_source(ws.db.conn, (q["source_id"] for q in quotes)))


def _hydrate_items(ws: Workspace, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Batch-hydrate items (quotes, relations, objections, paper questions, critiques) in O(1) SQL queries."""
    if not rows:
        return []
    iids = [r["id"] for r in rows]
    finding_ids = [r["id"] for r in rows if r["kind"] == "finding"]

    quotes_by_item: dict[str, list[dict[str, Any]]] = {iid: [] for iid in iids}
    rels_by_item: dict[str, list[dict[str, Any]]] = {iid: [] for iid in iids}
    objs_by_item: dict[str, list[dict[str, Any]]] = {iid: [] for iid in iids}
    pqs_by_item: dict[str, list[dict[str, Any]]] = {iid: [] for iid in iids}
    quote_source_ids: set[str] = set()

    iids_json = json_id_array(iids)
    for r in ws.db.conn.execute(
        f"SELECT iq.item_id AS _hyd_item_id, q.* FROM item_quotes iq JOIN quotes q ON q.id = iq.quote_id "
        f"WHERE iq.item_id IN ({JSON_EACH_SQL}) ORDER BY iq.position, iq.quote_id",
        (iids_json,),
    ).fetchall():
        d = dict(r)
        iid = d.pop("_hyd_item_id")
        quotes_by_item[iid].append(d)
        if d.get("source_id"):
            quote_source_ids.add(d["source_id"])
    for r in ws.db.conn.execute(
        f"SELECT * FROM item_relations WHERE src_item_id IN ({JSON_EACH_SQL}) ORDER BY rel, dst_item_id",
        (iids_json,),
    ).fetchall():
        d = dict(r)
        rels_by_item[d["src_item_id"]].append(d)
    for r in ws.db.conn.execute(
        f"SELECT * FROM item_objections WHERE item_id IN ({JSON_EACH_SQL}) ORDER BY created_at, id",
        (iids_json,),
    ).fetchall():
        d = dict(r)
        objs_by_item[d["item_id"]].append(d)

    if finding_ids:
        for r in ws.db.conn.execute(
            f"SELECT l.item_id AS _hyd_item_id, pq.id, pq.question, pq.check_state, l.owner, "
            f"q.text AS quote_text, q.page AS quote_page FROM item_paper_rqs l "
            f"JOIN source_paper_rqs pq ON pq.id = l.paper_rq_id "
            f"LEFT JOIN quotes q ON q.id = pq.quote_id "
            f"WHERE l.item_id IN ({JSON_EACH_SQL}) ORDER BY pq.created_at, pq.id",
            (json_id_array(finding_ids),),
        ).fetchall():
            d = dict(r)
            iid = d.pop("_hyd_item_id")
            pqs_by_item[iid].append(d)

    critiques_by_src: dict[str, list[tuple[int, dict[str, Any], str]]] = {}
    labels_by_src: dict[str, list[str]] = {}
    if quote_source_ids:
        src_json = json_id_array(sorted(quote_source_ids))
        for sr in ws.db.conn.execute(
            f"SELECT id, pages, page_labels_json, page_offset FROM sources WHERE id IN ({JSON_EACH_SQL})",
            (src_json,),
        ).fetchall():
            labels_by_src[sr["id"]] = resolve_source_page_labels(sr)
        critiques_by_src = _load_critiques_by_source(ws.db.conn, quote_source_ids)

    for qlist in quotes_by_item.values():
        for qd in qlist:
            if qd.get("page"):
                qd["page_ref"] = format_page_ref(qd.get("page"), labels_by_src.get(qd.get("source_id") or ""))
            else:
                qd["page_ref"] = ""

    out: list[dict[str, Any]] = []
    for row in rows:
        iid = row["id"]
        qrows = quotes_by_item[iid]
        rels = rels_by_item[iid]
        objs = objs_by_item[iid]
        paper_questions = pqs_by_item[iid]
        qids = [q["id"] for q in qrows]
        critiques = _match_critiques(qrows, critiques_by_src)

        cur_sig = _item_sig_from_parts(row, qids, rels)
        open_objs = any(not o["settled"] for o in objs)
        eff_state = compute_check_state(
            stored_state=row["check_state"],
            stored_sig=row["check_sig"],
            current_sig=cur_sig,
            has_open_objections=open_objs,
        )
        out.append({
            **row,
            "synthesized": bool(row.get("synthesized") or row["kind"] == "synthesized"),
            "retracted": bool(row["retracted"]),
            "grade": json.loads(row["grade_json"]) if row.get("grade_json") else None,
            "quote_ids": qids,
            "quotes": qrows,
            "relations": rels,
            "paper_questions": paper_questions,
            "objections": objs,
            "critiques": critiques,
            "current_sig": cur_sig,
            "effective_check_state": eff_state,
        })
    return out


def _hydrate_item(ws: Workspace, row: dict[str, Any]) -> dict[str, Any]:
    return _hydrate_items(ws, [row])[0]


def get_item(ws: Workspace, item_id: str) -> dict[str, Any]:
    r = ws.db.conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
    if r is None:
        raise LookupError(f"item not found: {item_id}")
    return _hydrate_item(ws, dict(r))


def list_items(
    ws: Workspace,
    *,
    kind: str | None = None,
    claim_type: str | None = None,
    synthesized: bool | None = None,
    source_id: str | None = None,
    review_id: str | None = None,
    project_id: str | None = None,
    owner: Actor | None = None,
    active_only: bool = False,
) -> list[dict[str, Any]]:
    clauses, params = [], []
    if kind:
        clauses.append("kind = ?")
        params.append(kind)
    if claim_type is not None:
        clauses.append("claim_type = ?")
        params.append(claim_type.strip().lower())
    if synthesized is not None:
        if synthesized:
            clauses.append("(synthesized = 1 OR kind = 'synthesized')")
        else:
            clauses.append("synthesized = 0 AND kind != 'synthesized'")
    if source_id:
        clauses.append("source_id = ?")
        params.append(source_id)
    if review_id:
        clauses.append("review_id = ?")
        params.append(review_id)
    if project_id:
        clauses.append("project_id = ?")
        params.append(project_id)
    if owner:
        clauses.append("owner = ?")
        params.append(owner)
    if active_only:
        clauses.append("retracted = 0 AND check_state != 'rejected'")
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = ws.db.conn.execute(f"SELECT * FROM items {where} ORDER BY created_at DESC, id", params).fetchall()
    return _hydrate_items(ws, [dict(r) for r in rows])


def _validate_item_quotes(
    ws: Workspace,
    qids: list[str],
    *,
    kind: str,
    source_id: str | None,
    actor: Actor,
) -> None:
    """Verify all quote_ids exist, are not rejected, and match `source_id` for finding/cited items."""
    if not qids:
        return
    qrows = {
        r["id"]: dict(r)
        for r in ws.db.conn.execute(
            f"SELECT id, source_id, check_state, text, locator_type FROM quotes WHERE id IN ({JSON_EACH_SQL}) AND LOWER(TRIM(label)) != ?",
            (json_id_array(qids), CRITIQUE),
        ).fetchall()
    }
    missing = [qid for qid in qids if qid not in qrows]
    if missing:
        raise ValueError(f"no such passage, or a critique, which is never evidence: {missing[0]}")
    for qid in qids:
        if qrows[qid]["check_state"] == "rejected":
            if actor == "agent":
                raise AuthorityError(f"quote {qid} was rejected by you and cannot be used as evidence")
            raise ValueError(f"quote {qid} is rejected and cannot be used as evidence")
    if actor == "agent" and kind in CLAIMS:
        src_cache: dict[str, dict[str, Any]] = {}
        for qid in qids:
            qr = qrows[qid]
            sid = qr["source_id"]
            if sid not in src_cache:
                src_cache[sid] = get_source(ws, sid)
            if _is_abstract_only_quote(ws, src_cache[sid], qr["text"], in_table=(qr["locator_type"] == "table")):
                raise ValueError(
                    "quotes from the Abstract cannot be used as evidence; cite the paper's body (Results, Discussion, Methods, or tables)"
                )
    if kind in ("cited", "finding") and source_id:
        if actor == "agent":
            wrong = [qid for qid in qids if qrows[qid]["source_id"] != source_id]
            if wrong:
                raise ValueError(f"quote {wrong[0]} does not belong to source {source_id}")
        elif not any(qrows[qid]["source_id"] == source_id for qid in qids):
            raise ValueError(f"{kind} item must include at least one quote from source {source_id}")


def _require_grounded(tx: Any, kind: str, quote_ids: list[str], claim_ids: list[str], *, synthesized: bool = False) -> None:
    """An agent's synthesis rests on a quote or >= 2 live claims, its model on a quote or >= 1; a plain question is no claim."""
    need = 2 if (kind == "synthesized" or synthesized) else (1 if kind == "model" else 0)
    if quote_ids or not need:
        return
    ids = list(dict.fromkeys(claim_ids))
    live = tx.conn.execute(
        f"SELECT COUNT(*) FROM items WHERE id IN ({JSON_EACH_SQL}) "
        "AND kind != 'question' AND retracted = 0 AND check_state != 'rejected'",
        (json_id_array(ids),),
    ).fetchone()[0]
    if live < need:
        label = f"synthesized {kind}" if (synthesized and kind != "synthesized") else kind
        raise ValueError(f"{label} items require a verified quote_id or at least {need} active claim(s) in supports/contests")


def _write_paper_links(tx: Any, item: dict[str, Any], paper_rq_ids: list[str], *, actor: Actor, model: str | None = None) -> None:
    """Set which of its own paper's questions/aims (`pq-`) a finding answers; agents never remove a link you made."""
    if item["kind"] != "finding":
        raise ValueError("only findings can answer their paper's own questions")
    wanted = list(dict.fromkeys(paper_rq_ids))
    current = {
        r["paper_rq_id"]: r["owner"]
        for r in tx.conn.execute("SELECT paper_rq_id, owner FROM item_paper_rqs WHERE item_id = ?", (item["id"],)).fetchall()
    }
    for pq_id in wanted:
        pq = tx.fetch_one("source_paper_rqs", {"id": pq_id})
        if pq is None:
            raise LookupError(f"paper question not found: {pq_id}")
        if pq["source_id"] != item["source_id"]:
            raise ValueError(f"paper question {pq_id} belongs to another source than finding {item['id']}")
        if actor == "agent" and pq["check_state"] == "rejected" and pq_id not in current:
            raise AuthorityError(f"paper question {pq_id} was rejected by you")
    for pq_id, owner in current.items():
        if pq_id not in wanted and (actor == "human" or owner == "agent"):
            tx.delete_row("item_paper_rqs", {"item_id": item["id"], "paper_rq_id": pq_id})
    prov = new_provenance(actor, model)
    for pq_id in wanted:
        if pq_id not in current:
            tx.insert_row(
                "item_paper_rqs",
                {"item_id": item["id"], "paper_rq_id": pq_id, "owner": prov.owner, "origin_actor": prov.origin_actor, "origin_model": prov.origin_model, "created_at": prov.created_at, "updated_at": prov.updated_at, "approved_at": prov.approved_at},
                {"item_id": item["id"], "paper_rq_id": pq_id},
            )


def set_paper_links(ws: Workspace, item_id: str, paper_rq_ids: list[str], *, actor: Actor = "human") -> dict[str, Any]:
    """Human correction of a finding's links to its paper's own questions; does not approve the finding itself."""
    if actor != "human":
        raise AuthorityError("agents set paper question links through item updates")
    with ws.db.transaction(actor="human", tool="k_paper_links", summary=f"paper questions of {item_id}") as tx:
        item = tx.fetch_one("items", {"id": item_id})
        if item is None:
            raise LookupError(f"item not found: {item_id}")
        _write_paper_links(tx, item, paper_rq_ids, actor="human")
    return get_item(ws, item_id)


_UNSET: Any = object()


def _validate_item_refs_and_enums(
    conn: Any,
    *,
    source_id: str | None = None,
    about_work_id: str | None = None,
    about_source_id: str | None = None,
    study_id: str | None = None,
    project_id: str | None = None,
    from_note_id: str | None = None,
    stance: str | None = None,
    model_type: Any = _UNSET,
) -> None:
    if stance is not None and (not isinstance(stance, str) or stance not in STANCES):
        raise ValueError(f"invalid stance {stance!r}; expected one of {', '.join(sorted(STANCES))}")
    if model_type is not _UNSET and (not isinstance(model_type, str) or model_type not in MODEL_TYPES):
        raise ValueError(f"invalid model_type {model_type!r}; expected 'explanation', 'process', or ''")
    for val, tbl, label in (
        (source_id, "sources", "source"),
        (about_source_id, "sources", "about_source"),
        (about_work_id, "works", "work"),
        (study_id, "studies", "study"),
        (project_id, "synth_projects", "project"),
    ):
        if val is not None and conn.execute(f'SELECT 1 FROM "{tbl}" WHERE id = ?', (val,)).fetchone() is None:
            raise LookupError(f"{label} not found: {val}")
    if from_note_id is not None and conn.execute(
        "SELECT 1 FROM notes WHERE id = ? AND scope = 'research'", (from_note_id,)
    ).fetchone() is None:
        raise LookupError(f"note not found: {from_note_id}")


def _normalize_grade(grade: Any, *, kind: str) -> dict[str, Any] | None:
    if grade is None or (isinstance(grade, dict) and not grade):
        return None
    if (
        isinstance(grade, GradeAssessment)
        and not grade.model_fields_set
        and grade.overall is None
        and grade.basis is None
        and not grade.domains
        and not grade.notes
    ):
        return None
    if kind not in DERIVED:
        raise ValueError("GRADE assessment is only valid on synthesized findings and models")
    return GradeAssessment.model_validate(grade).model_dump()


def _normalize_claim_type(ws: Workspace, claim_type: str | None, *, kind: str) -> str:
    if claim_type is None:
        return ""
    if not isinstance(claim_type, str):
        raise ValueError("claim_type must be a string")
    clean = claim_type.strip().lower()
    if not clean:
        return ""
    if kind not in ("finding", "synthesized"):
        raise ValueError("claim_type is only valid on finding and synthesized items")
    if not CUSTOM_CLAIM_TYPE_SLUG_RE.fullmatch(clean):
        raise ValueError(f"invalid claim_type {claim_type!r}: use lowercase letters, digits, and hyphens")
    if clean in BUILTIN_CLAIM_TYPES:
        return clean
    configured = {
        str(ct.get("slug") or "")
        for ct in (ws.get_settings().get("custom_claim_types") or [])
        if isinstance(ct, dict)
    }
    if clean not in configured:
        raise ValueError(f"unknown claim_type {clean!r}; configure it in workspace custom_claim_types first")
    return clean


def _resolve_review_ref(
    ws: Workspace,
    review_id: str | None,
    *,
    review_col: str = "",
    kind: str = "",
) -> str | None:
    if review_id is None or not str(review_id).strip():
        return None
    clean_rev_ref = str(review_id).strip()
    rrow = ws.db.conn.execute(
        "SELECT id, kind, columns_json FROM reviews WHERE id = ? OR slug = ?",
        (clean_rev_ref, clean_rev_ref),
    ).fetchone()
    if rrow is None:
        raise LookupError(f"review not found: {clean_rev_ref}")
    if rrow["kind"] != "review":
        raise ManuscriptError(f"{clean_rev_ref} is a manuscript evaluation, not a literature review")
    clean_col = str(review_col or "").strip()
    if kind == "finding" and clean_col:
        cols = json.loads(rrow["columns_json"] or "[]")
        if any(str(c.get("key") or "") == clean_col and c.get("kind") == "profile" for c in cols if isinstance(c, dict)):
            raise ValueError(
                f"review column {clean_col!r} is a study profile column; record it via paper_profile instead of a finding"
            )
    return str(rrow["id"])


def _allocate_item_id(tx: Any, kind: str, id_payload: dict[str, Any], norm_clean: str, clean_claim_type: str) -> str:
    iid = short_id(ITEM_PREFIX[kind], id_payload, length=8)
    existing = tx.fetch_one("items", {"id": iid})
    if existing is None:
        return iid
    if (
        grounding.norm(existing["statement"]) == norm_clean
        and (existing.get("claim_type") or "") == clean_claim_type
        and not bool(existing["retracted"])
    ):
        raise ValueError(f"item already exists: {iid}")
    counter = 2
    while True:
        cand = short_id(ITEM_PREFIX[kind], {**id_payload, "n": counter}, length=8)
        ex2 = tx.fetch_one("items", {"id": cand})
        if ex2 is None:
            return cand
        if (
            grounding.norm(ex2["statement"]) == norm_clean
            and (ex2.get("claim_type") or "") == clean_claim_type
            and not bool(ex2["retracted"])
        ):
            raise ValueError(f"item already exists: {cand}")
        counter += 1


def _validate_item_relations(
    tx: Any,
    supports: list[str] | None,
    contests: list[str] | None,
    answers: list[str] | None,
) -> list[tuple[str, str]]:
    rel_pairs: list[tuple[str, str]] = []
    for rel, targets in (("supports", supports or []), ("contests", contests or []), ("answers", answers or [])):
        for dst in dict.fromkeys(targets):
            dst_row = tx.fetch_one("items", {"id": dst})
            if dst_row is None:
                raise LookupError(f"target item not found: {dst}")
            if rel == "answers" and dst_row["kind"] != "question":
                raise ValueError("answers relation must target a question (rq-)")
            rel_pairs.append((rel, dst))
    return rel_pairs


def create_item(
    ws: Workspace,
    *,
    kind: str,
    statement: str,
    source_id: str | None = None,
    quote_ids: list[str] | None = None,
    about_work_id: str | None = None,
    about_source_id: str | None = None,
    stance: str | None = None,
    design: str = "",
    sample_n: str = "",
    scope_text: str = "",
    method: str = "",
    predicts: str = "",
    model_type: str = "",
    claim_type: str = "",
    synthesized: bool | None = None,
    expected_answer: str = "",
    study_id: str | None = None,
    review_id: str | None = None,
    review_col: str = "",
    project_id: str | None = None,
    from_note_id: str | None = None,
    from_text: str = "",
    grade: dict[str, Any] | GradeAssessment | None = None,
    supports: list[str] | None = None,
    contests: list[str] | None = None,
    answers: list[str] | None = None,
    paper_rq_ids: list[str] | None = None,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    if kind not in ITEM_PREFIX:
        raise ValueError(f"unknown item kind: {kind!r}")
    if synthesized is not None and not isinstance(synthesized, bool):
        raise ValueError("synthesized must be a boolean")
    if kind == "synthesized" and synthesized is False:
        raise ValueError("synthesized cannot be false for kind='synthesized'")
    is_synthesized = True if kind == "synthesized" else bool(synthesized)
    clean_claim_type = _normalize_claim_type(ws, claim_type, kind=kind)
    if source_id:
        require_non_manuscript(ws.db.conn, source_id, what="knowledge items")
    if about_source_id:
        require_non_manuscript(ws.db.conn, about_source_id, what="knowledge items")
    resolved_review_id = _resolve_review_ref(ws, review_id, review_col=review_col, kind=kind)
    normalized_grade = _normalize_grade(grade, kind=kind)
    qids = list(dict.fromkeys(quote_ids or []))
    if kind in ("cited", "finding") and (not source_id or not qids):
        raise ValueError(f"{kind} items require source_id and at least one verified quote_id")
    if qids:
        _validate_item_quotes(ws, qids, kind=kind, source_id=source_id, actor=actor)
    clean = " ".join(statement.split())
    if not clean:
        raise ValueError("statement cannot be empty")
    norm_clean = grounding.norm(clean)
    id_payload: dict[str, Any] = {"kind": kind, "source_id": source_id, "norm": norm_clean}
    if clean_claim_type:
        id_payload["claim_type"] = clean_claim_type
    base_iid = short_id(ITEM_PREFIX[kind], id_payload, length=8)
    prov = new_provenance(actor, model)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="k_add", summary=f"add {base_iid}") as tx:
        _validate_item_refs_and_enums(
            tx.conn,
            source_id=source_id,
            about_work_id=about_work_id,
            about_source_id=about_source_id,
            study_id=study_id,
            project_id=project_id,
            from_note_id=from_note_id,
            stance=stance,
            model_type=model_type,
        )
        iid = _allocate_item_id(tx, kind, id_payload, norm_clean, clean_claim_type)
        rel_pairs = _validate_item_relations(tx, supports, contests, answers)
        if actor == "agent":
            _require_grounded(tx, kind, qids, [dst for rel, dst in rel_pairs if rel != "answers"], synthesized=is_synthesized)
        tx.insert_row(
            "items",
            {
                "id": iid,
                "kind": kind,
                "statement": clean,
                "source_id": source_id,
                "about_work_id": about_work_id,
                "about_source_id": about_source_id,
                "stance": stance,
                "design": design,
                "sample_n": sample_n,
                "scope_text": scope_text,
                "method": method,
                "predicts": predicts,
                "model_type": model_type if kind == "model" else "",
                "claim_type": clean_claim_type,
                "synthesized": 1 if is_synthesized else 0,
                "expected_answer": expected_answer,
                "study_id": study_id,
                "review_id": resolved_review_id,
                "review_col": review_col,
                "project_id": project_id,
                "from_note_id": from_note_id,
                "from_text": from_text or "",
                "grade_json": dump_json(normalized_grade) if normalized_grade is not None else None,
                "free_text": "",
                "owner": prov.owner,
                "origin_actor": prov.origin_actor,
                "origin_model": prov.origin_model,
                "created_at": prov.created_at,
                "updated_at": prov.updated_at,
                "approved_at": prov.approved_at,
                "check_state": "checked" if actor == "human" else "unchecked",
                "check_sig": None,
                "retracted": 0,
            },
            {"id": iid},
        )
        for pos, qid in enumerate(qids):
            tx.insert_row("item_quotes", {"item_id": iid, "quote_id": qid, "position": pos}, {"item_id": iid, "quote_id": qid})
        for rel, dst in rel_pairs:
            tx.insert_row(
                "item_relations",
                {"src_item_id": iid, "rel": rel, "dst_item_id": dst, "owner": prov.owner, "origin_actor": prov.origin_actor, "origin_model": prov.origin_model, "created_at": prov.created_at, "updated_at": prov.updated_at, "approved_at": prov.approved_at},
                {"src_item_id": iid, "rel": rel, "dst_item_id": dst},
            )
            if rel == "contests":
                _ensure_contest_objection(tx, iid, dst, prov.created_at)
        if paper_rq_ids:
            _write_paper_links(tx, {"id": iid, "kind": kind, "source_id": source_id}, paper_rq_ids, actor=actor, model=model)
        if actor == "human":
            sig = compute_item_sig(ws, iid)
            promote_record_to_human(tx, "items", {"id": iid}, check_sig=sig, cascade_quote_ids=qids, ts=prov.updated_at)
        _sync_item_search(tx, iid)
    return get_item(ws, iid)


def _settle_basis_objections(tx: Any, item_id: str, why: str) -> None:
    for r in tx.conn.execute(
        "SELECT id FROM item_objections WHERE who = 'basis' AND ref = ? AND why = ? AND settled = 0",
        (item_id, why),
    ).fetchall():
        tx.update_row("item_objections", {"id": r["id"]}, {"settled": 1})


def _ensure_contest_objection(tx: Any, src_id: str, dst_id: str, ts: str, *, reopen: bool = False) -> None:
    oid = short_id("obj", {"item": dst_id, "by": src_id, "rel": "contests"})
    existing = tx.fetch_one("item_objections", {"id": oid})
    if existing is None:
        tx.insert_row(
            "item_objections",
            {"id": oid, "item_id": dst_id, "who": "contests", "why": f"newly contested by {src_id}", "ref": src_id, "sig": "", "settled": 0, "created_at": ts},
            {"id": oid},
        )
    elif reopen and existing["settled"]:
        tx.update_row("item_objections", {"id": oid}, {"settled": 0})


def _flag_basis_change(tx: Any, item_id: str, change: str) -> None:
    """Open a `basis` objection on each live claim resting directly on `item_id`, which was edited, rejected or retracted.

    The claim shows ⚠ with the reason; its stored check stays and holds again once you settle the objection.
    """
    ts, why = now_iso(), f"evidence {item_id} was {change}"
    rows = tx.conn.execute(
        "SELECT DISTINCT r.src_item_id FROM item_relations r JOIN items i ON i.id = r.src_item_id "
        "WHERE r.dst_item_id = ? AND r.src_item_id != r.dst_item_id AND r.rel IN ('supports', 'contests') "
        "AND i.retracted = 0 AND i.check_state != 'rejected'",
        (item_id,),
    ).fetchall()
    for r in rows:
        open_basis_objection(tx, r["src_item_id"], why, item_id, ts)


def update_item(
    ws: Workspace,
    item_id: str,
    fields: dict[str, Any],
    *,
    claim_type: str | None = None,
    quote_ids: list[str] | None = None,
    paper_rq_ids: list[str] | None = None,
    clear_grade: bool = False,
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    allowed = {"statement", "about_work_id", "about_source_id", "stance", "design", "sample_n", "scope_text", "method", "predicts", "model_type", "claim_type", "synthesized", "expected_answer", "free_text", "grade"}
    eff_fields = dict(fields)
    if claim_type is not None and "claim_type" not in eff_fields:
        eff_fields["claim_type"] = claim_type
    has_grade_change = ("grade" in eff_fields) or clear_grade
    is_grade_only = has_grade_change and not (set(eff_fields.keys()) - {"grade"}) and quote_ids is None and paper_rq_ids is None
    with ws.db.transaction(actor=actor, session_id=session_id, tool="k_set", summary=f"update {item_id}") as tx:
        existing = tx.fetch_one("items", {"id": item_id})
        if existing is None:
            raise LookupError(f"item not found: {item_id}")
        require_write_permission(existing, actor, entity=f"item {item_id}")
        if eff_fields.get("model_type") and existing["kind"] != "model":
            raise ValueError("only an explanation or process has a type")
        if actor == "agent" and existing["model_type"] and eff_fields.get("model_type", existing["model_type"]) != existing["model_type"]:
            raise AuthorityError("the type is already set; the user changes it")
        if eff_fields.get("about_source_id"):
            require_non_manuscript(tx.conn, str(eff_fields["about_source_id"]), what="item about_source_id")
        _validate_item_refs_and_enums(
            tx.conn,
            about_work_id=eff_fields.get("about_work_id"),
            about_source_id=eff_fields.get("about_source_id"),
            stance=eff_fields.get("stance"),
            model_type=eff_fields["model_type"] if "model_type" in eff_fields else _UNSET,
        )
        eff_synthesized = (
            bool(eff_fields["synthesized"])
            if "synthesized" in eff_fields and isinstance(eff_fields["synthesized"], bool)
            else bool(existing.get("synthesized"))
        )
        if quote_ids is not None:
            clean_qids: list[str] | None = list(dict.fromkeys(quote_ids))
            if existing["kind"] in ("cited", "finding") and not clean_qids:
                raise ValueError(f"{existing['kind']} items require at least one verified quote_id")
            if clean_qids:
                _validate_item_quotes(ws, clean_qids, kind=existing["kind"], source_id=existing["source_id"], actor=actor)
            elif actor == "agent":
                claims = tx.conn.execute("SELECT dst_item_id FROM item_relations WHERE src_item_id = ? AND rel IN ('supports', 'contests')", (item_id,))
                _require_grounded(tx, existing["kind"], [], [r["dst_item_id"] for r in claims.fetchall()], synthesized=eff_synthesized)
        else:
            clean_qids = None
            if actor == "agent" and eff_synthesized and not bool(existing.get("synthesized")):
                cur_q = [r["quote_id"] for r in tx.conn.execute("SELECT quote_id FROM item_quotes WHERE item_id = ?", (item_id,)).fetchall()]
                claims = tx.conn.execute("SELECT dst_item_id FROM item_relations WHERE src_item_id = ? AND rel IN ('supports', 'contests')", (item_id,))
                _require_grounded(tx, existing["kind"], cur_q, [r["dst_item_id"] for r in claims.fetchall()], synthesized=True)
        old_sig = compute_item_sig(ws, item_id)
        updates: dict[str, Any] = {"updated_at": now_iso()}
        for k, v in eff_fields.items():
            if k not in allowed:
                raise ValueError(f"field {k!r} cannot be updated")
            if k == "statement":
                clean_stmt = " ".join(str(v or "").split())
                if not clean_stmt:
                    raise ValueError("statement cannot be empty")
                updates["statement"] = clean_stmt
            elif k == "claim_type":
                updates["claim_type"] = _normalize_claim_type(ws, v, kind=existing["kind"])
            elif k == "synthesized":
                if not isinstance(v, bool):
                    raise ValueError("synthesized must be a boolean")
                if existing["kind"] == "synthesized" and not v:
                    raise ValueError("cannot clear synthesized label on a synthesized (sf-) item")
                updates["synthesized"] = 1 if v else 0
            elif k == "grade":
                grade_val = _normalize_grade(v, kind=existing["kind"])
                updates["grade_json"] = dump_json(grade_val) if grade_val is not None else None
            else:
                updates[k] = v
        if clear_grade:
            updates["grade_json"] = None
        if (
            actor == "agent"
            and existing["owner"] == "agent"
            and existing["check_state"] == "unchecked"
            and existing["approved_at"] is None
            and "statement" in updates
            and updates["statement"] != existing["statement"]
            and model
        ):
            updates["origin_model"] = model
        tx.update_row("items", {"id": item_id}, updates)
        if clean_qids is not None:
            old_q = [r["quote_id"] for r in tx.conn.execute("SELECT quote_id FROM item_quotes WHERE item_id = ?", (item_id,)).fetchall()]
            for oq in old_q:
                tx.delete_row("item_quotes", {"item_id": item_id, "quote_id": oq})
            for pos, qid in enumerate(clean_qids):
                tx.insert_row("item_quotes", {"item_id": item_id, "quote_id": qid, "position": pos}, {"item_id": item_id, "quote_id": qid})
        if paper_rq_ids is not None:
            _write_paper_links(tx, existing, paper_rq_ids, actor=actor, model=model)
        if compute_item_sig(ws, item_id) != old_sig:
            _flag_basis_change(tx, item_id, "edited")
        if actor == "human":
            sig = compute_item_sig(ws, item_id)
            if is_grade_only and existing["check_state"] == "rejected":
                tx.update_row("items", {"id": item_id}, {"check_sig": sig, "updated_at": updates["updated_at"]})
            else:
                cur_q = [r["quote_id"] for r in tx.conn.execute("SELECT quote_id FROM item_quotes WHERE item_id = ?", (item_id,)).fetchall()]
                clear_rej_note = "" if existing["check_state"] == "rejected" else None
                promote_record_to_human(tx, "items", {"id": item_id}, check_sig=sig, check_note=clear_rej_note, cascade_quote_ids=cur_q, ts=updates["updated_at"])
                _settle_basis_objections(tx, item_id, f"evidence {item_id} was rejected")
                if existing["check_state"] == "rejected" and not bool(existing["retracted"]):
                    _reopen_contests_by(tx, item_id, updates["updated_at"])
        _sync_item_search(tx, item_id)
    return get_item(ws, item_id)


def _reopen_contests_by(tx: Any, item_id: str, ts: str) -> None:
    """Restore/open `contests` objections raised by a claim that is live again."""
    for r in tx.conn.execute(
        "SELECT dst_item_id FROM item_relations WHERE src_item_id = ? AND rel = 'contests'",
        (item_id,),
    ).fetchall():
        _ensure_contest_objection(tx, item_id, r["dst_item_id"], ts, reopen=True)


def check_item(
    ws: Workspace,
    item_id: str,
    verdict: str,
    *,
    note: str = "",
    settle_objections: bool = False,
    expected_sig: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Human accept/reject verdict on an item; accept promotes owner='human' & cascades to backing quotes.

    Open objections are never cleared silently: accepting then needs `settle_objections=True`.
    When `expected_sig` is supplied, raises `StaleCheckError` if the item changed since it was loaded.
    """
    if actor != "human":
        raise AuthorityError("checking items is human-only")
    if verdict not in ("accept", "reject"):
        raise ValueError("verdict must be accept or reject")
    if verdict == "reject" and not note.strip():
        raise ValueError("rejecting an item requires a non-empty note")
    with ws.db.transaction(actor="human", tool="k_check", summary=f"{verdict} {item_id}") as tx:
        it = get_item(ws, item_id)
        sig = it["current_sig"]
        if expected_sig is not None and sig != expected_sig:
            raise StaleCheckError(f"item {item_id} changed since it was loaded; reload and review again")
        open_objections = [o for o in it["objections"] if not o["settled"]]
        if verdict == "accept" and open_objections and not settle_objections:
            raise OpenObjectionError(f"{item_id} has an open objection: " + "; ".join(f"{o['who']}: {o['why']}" for o in open_objections))
        if verdict == "accept":
            for obj in open_objections:
                tx.update_row("item_objections", {"id": obj["id"]}, {"settled": 1})
            promote_record_to_human(tx, "items", {"id": item_id}, check_sig=sig, check_note=note.strip(), cascade_quote_ids=it["quote_ids"])
            _settle_basis_objections(tx, item_id, f"evidence {item_id} was rejected")
            if it["check_state"] == "rejected" and not bool(it["retracted"]):
                _reopen_contests_by(tx, item_id, now_iso())
        else:
            tx.update_row("items", {"id": item_id}, {"check_state": "rejected", "check_sig": sig, "check_note": note.strip(), "updated_at": now_iso()})
            _flag_basis_change(tx, item_id, "rejected")
            settle_contests_by(tx, item_id)
        _sync_item_search(tx, item_id)
    return get_item(ws, item_id)


def settle_contests_by(tx: Any, item_id: str) -> None:
    """A rejected or retracted claim contests nothing any more."""
    for r in tx.conn.execute("SELECT id FROM item_objections WHERE who = 'contests' AND ref = ? AND settled = 0", (item_id,)).fetchall():
        tx.update_row("item_objections", {"id": r["id"]}, {"settled": 1})


def set_model_type(ws: Workspace, item_id: str, model_type: str) -> dict[str, Any]:
    """Human choice between explanation and process; does not approve the item."""
    _validate_item_refs_and_enums(ws.db.conn, model_type=model_type)
    with ws.db.transaction(actor="human", tool="k_type", summary=f"type {item_id} {model_type}") as tx:
        it = tx.fetch_one("items", {"id": item_id})
        if it is None:
            raise LookupError(f"item not found: {item_id}")
        if it["kind"] != "model":
            raise ValueError("only an explanation or process has a type")
        tx.update_row("items", {"id": item_id}, {"model_type": model_type, "updated_at": now_iso()})
    return get_item(ws, item_id)


def retract_item(
    ws: Workspace,
    item_id: str,
    reason: str = "",
    *,
    retracted: bool = True,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Retract or un-retract (`retracted=False`) a claim (human-only)."""
    if actor != "human":
        raise AuthorityError("retracting items is human-only")
    if retracted and not reason.strip():
        raise ValueError("retraction requires a reason")
    it = get_item(ws, item_id)
    if it["kind"] == "question":
        raise ValueError("questions cannot be retracted")
    ts = now_iso()
    with ws.db.transaction(actor="human", tool="k_retract", summary=f"{'retract' if retracted else 'unretract'} {item_id}") as tx:
        if retracted:
            tx.update_row("items", {"id": item_id}, {"retracted": 1, "retracted_at": ts, "retracted_reason": reason.strip(), "updated_at": ts})
            _flag_basis_change(tx, item_id, "retracted")
            settle_contests_by(tx, item_id)
        else:
            tx.update_row("items", {"id": item_id}, {"retracted": 0, "retracted_at": None, "retracted_reason": "", "updated_at": ts})
            _settle_basis_objections(tx, item_id, f"evidence {item_id} was retracted")
            if it["check_state"] != "rejected":
                _reopen_contests_by(tx, item_id, ts)
        _sync_item_search(tx, item_id)
    return get_item(ws, item_id)


def _keep_sig(ws: Workspace, row: dict[str, Any] | None) -> bool:
    """True when a human-checked or human-rejected item's signature still holds before a relation change."""
    if row is None or row["check_state"] not in ("checked", "rejected") or not row.get("check_sig"):
        return False
    return compute_item_sig(ws, row["id"]) == row["check_sig"]


def link_items(ws: Workspace, src_id: str, rel: str, dst_id: str, *, actor: Actor = "human", model: str | None = None, session_id: str | None = None) -> dict[str, Any]:
    if rel not in ("supports", "contests", "answers", "about"):
        raise ValueError(f"unknown relation: {rel!r}")
    if src_id == dst_id:
        raise ValueError("an item cannot be linked to itself")
    get_item(ws, src_id)
    dst = get_item(ws, dst_id)
    if rel == "answers" and dst["kind"] != "question":
        raise ValueError("answers relation must target a question (rq-)")
    prov = new_provenance(actor, model)
    with ws.db.transaction(actor=actor, session_id=session_id, tool="k_link", summary=f"link {src_id} {rel} {dst_id}") as tx:
        src_row = tx.fetch_one("items", {"id": src_id})
        if actor == "agent":
            require_write_permission(src_row, actor, entity=f"item {src_id}")
        existing = tx.fetch_one("item_relations", {"src_item_id": src_id, "rel": rel, "dst_item_id": dst_id})
        if existing:
            return existing
        keep_sig = actor == "human" and _keep_sig(ws, src_row)
        row = tx.insert_row(
            "item_relations",
            {"src_item_id": src_id, "rel": rel, "dst_item_id": dst_id, "owner": prov.owner, "origin_actor": prov.origin_actor, "origin_model": prov.origin_model, "created_at": prov.created_at, "updated_at": prov.updated_at, "approved_at": prov.approved_at},
            {"src_item_id": src_id, "rel": rel, "dst_item_id": dst_id},
        )
        if rel == "contests" and src_row is not None and src_row["check_state"] != "rejected" and not bool(src_row["retracted"]):
            _ensure_contest_objection(tx, src_id, dst_id, prov.created_at)
        if rel in ("supports", "contests"):
            _flag_basis_change(tx, src_id, "edited")
        if keep_sig:
            tx.update_row("items", {"id": src_id}, {"check_sig": compute_item_sig(ws, src_id), "updated_at": prov.updated_at})
        return row


def unlink_items(ws: Workspace, src_id: str, rel: str, dst_id: str, *, actor: Actor = "human", session_id: str | None = None) -> None:
    with ws.db.transaction(actor=actor, session_id=session_id, tool="k_unlink") as tx:
        existing = tx.fetch_one("item_relations", {"src_item_id": src_id, "rel": rel, "dst_item_id": dst_id})
        if existing is None:
            return
        require_write_permission(existing, actor, entity=f"link {src_id}:{rel}:{dst_id}")
        src = tx.fetch_one("items", {"id": src_id})
        if src is not None:
            require_write_permission(src, actor, entity=f"item {src_id}")
            if actor == "agent" and rel in ("supports", "contests") and (src["kind"] in DERIVED or bool(src.get("synthesized"))):
                cur_q = [r["quote_id"] for r in tx.conn.execute("SELECT quote_id FROM item_quotes WHERE item_id = ?", (src_id,)).fetchall()]
                rem_claims = [
                    r["dst_item_id"]
                    for r in tx.conn.execute(
                        "SELECT dst_item_id FROM item_relations WHERE src_item_id = ? AND rel IN ('supports', 'contests') "
                        "AND NOT (rel = ? AND dst_item_id = ?)",
                        (src_id, rel, dst_id),
                    ).fetchall()
                ]
                _require_grounded(tx, src["kind"], cur_q, rem_claims, synthesized=bool(src.get("synthesized")))
        keep_sig = actor == "human" and _keep_sig(ws, src)
        tx.delete_row("item_relations", {"src_item_id": src_id, "rel": rel, "dst_item_id": dst_id})
        if rel == "contests":
            obj = {"id": short_id("obj", {"item": dst_id, "by": src_id, "rel": "contests"})}
            if tx.fetch_one("item_objections", obj) is not None:
                tx.delete_row("item_objections", obj)
        if rel in ("supports", "contests"):
            _flag_basis_change(tx, src_id, "edited")
        if keep_sig:
            tx.update_row("items", {"id": src_id}, {"check_sig": compute_item_sig(ws, src_id), "updated_at": now_iso()})


# `supports` runs from a claim to what it rests on (see `impact_graph`). A single-source result cannot rest on a synthesis.
_REVERSED_SQL = (
    "SELECT r.src_item_id, r.rel, r.dst_item_id, s.statement AS src_statement, d.statement AS dst_statement "
    "FROM item_relations r JOIN items s ON s.id = r.src_item_id JOIN items d ON d.id = r.dst_item_id "
    "WHERE r.rel = 'supports' AND s.kind IN ('finding', 'cited') AND d.kind IN ('synthesized', 'model') "
    "ORDER BY r.created_at, r.src_item_id, r.dst_item_id"
)


def reversed_links(ws: Workspace) -> list[dict[str, Any]]:
    """List `supports` links that look stored back to front; only the user decides what happens to them."""
    return [dict(r) for r in ws.db.conn.execute(_REVERSED_SQL).fetchall()]


def reverse_link(ws: Workspace, src_id: str, dst_id: str, *, actor: Actor = "human") -> dict[str, Any]:
    """Turn a `supports` link around; an already existing correct link is kept as it is."""
    if actor != "human":
        raise AuthorityError("turning links around is human-only")
    old = {"src_item_id": src_id, "rel": "supports", "dst_item_id": dst_id}
    new = {"src_item_id": dst_id, "rel": "supports", "dst_item_id": src_id}
    prov = new_provenance(actor, None)
    with ws.db.transaction(actor=actor, tool="k_link", summary=f"turn around {src_id} supports {dst_id}") as tx:
        if tx.fetch_one("item_relations", old) is None:
            raise LookupError(f"link not found: {src_id} supports {dst_id}")
        keep_src = _keep_sig(ws, tx.fetch_one("items", {"id": src_id}))
        keep_dst = _keep_sig(ws, tx.fetch_one("items", {"id": dst_id}))
        tx.delete_row("item_relations", old)
        existing = tx.fetch_one("item_relations", new)
        _flag_basis_change(tx, src_id, "edited")
        if existing is None:
            _flag_basis_change(tx, dst_id, "edited")
        result = existing if existing is not None else tx.insert_row(
            "item_relations",
            {**new, "owner": prov.owner, "origin_actor": prov.origin_actor, "origin_model": prov.origin_model, "created_at": prov.created_at, "updated_at": prov.updated_at, "approved_at": prov.approved_at},
            new,
        )
        if keep_src:
            tx.update_row("items", {"id": src_id}, {"check_sig": compute_item_sig(ws, src_id), "updated_at": prov.updated_at})
        if keep_dst:
            tx.update_row("items", {"id": dst_id}, {"check_sig": compute_item_sig(ws, dst_id), "updated_at": prov.updated_at})
        return result


def add_objection(ws: Workspace, item_id: str, who: str, why: str, *, ref: str = "", actor: Actor = "agent", session_id: str | None = None) -> dict[str, Any]:
    get_item(ws, item_id)
    if who.strip() == "basis":
        raise ValueError("'basis' objections are raised by litkit only")
    ts = now_iso()
    with ws.db.transaction(actor=actor, session_id=session_id, tool="objection", summary=f"objection on {item_id}") as tx:
        oid = short_id("obj", {"item_id": item_id, "who": who, "why": why, "ref": ref, "ts": ts})
        nonce = 2
        while tx.fetch_one("item_objections", {"id": oid}) is not None:
            oid = short_id("obj", {"item_id": item_id, "who": who, "why": why, "ref": ref, "ts": ts, "n": nonce})
            nonce += 1
        return tx.insert_row("item_objections", {"id": oid, "item_id": item_id, "who": who.strip(), "why": why.strip(), "ref": ref.strip(), "sig": compute_item_sig(ws, item_id), "settled": 0, "created_at": ts}, {"id": oid})


def drop_item(
    ws: Workspace,
    item_id: str,
    *,
    reason: str = "",
    actor: Actor = "human",
    model: str | None = None,
    session_id: str | None = None,
    _exclude_proposal_id: str | None = None,
) -> dict[str, Any]:
    """Delete an item; if an agent tries to drop a human-owned or linked item, queue a drop proposal instead."""
    ts = now_iso()
    with ws.db.transaction(actor=actor, session_id=session_id, tool="k_drop", summary=f"drop {item_id}") as tx:
        it = tx.fetch_one("items", {"id": item_id})
        if it is None:
            raise LookupError(f"item not found: {item_id}")
        if actor == "agent":
            has_incoming = tx.conn.execute("SELECT 1 FROM item_relations WHERE dst_item_id = ? LIMIT 1", (item_id,)).fetchone() is not None
            has_human_outgoing = tx.conn.execute("SELECT 1 FROM item_relations WHERE src_item_id = ? AND owner = 'human' LIMIT 1", (item_id,)).fetchone() is not None
            has_human_aim = tx.conn.execute("SELECT 1 FROM item_paper_rqs WHERE item_id = ? AND owner = 'human' LIMIT 1", (item_id,)).fetchone() is not None
            has_human_rq_cov = tx.conn.execute(
                "SELECT 1 FROM source_rq_coverage WHERE rq_id = ? AND (owner = 'human' OR check_state = 'rejected') LIMIT 1",
                (item_id,),
            ).fetchone() is not None
            in_review = tx.conn.execute("SELECT 1 FROM reviews, json_each(reviews.questions_json) q WHERE q.value = ? LIMIT 1", (item_id,)).fetchone() is not None
            compared = tx.conn.execute(
                "SELECT 1 FROM compare_rows WHERE ? IN (rq_id, item_id) UNION SELECT 1 FROM compare_columns WHERE rq_id = ? UNION SELECT 1 FROM compare_evidence WHERE item_id = ?",
                (item_id, item_id, item_id),
            ).fetchone() is not None
            cited_in_note = any(
                item_id in {_NOTE_FIGURE_PREFIX_RE.sub("", m.strip()) for m in _NOTE_WIKILINK_RE.findall(r["body_md"] or "")}
                for r in tx.conn.execute("SELECT body_md FROM notes WHERE scope = 'research' AND body_md LIKE ?", (f"%{item_id}%",)).fetchall()
            )
            if (
                it["owner"] == "human"
                or compared
                or in_review
                or cited_in_note
                or bool(it["retracted"])
                or it["check_state"] == "rejected"
                or has_incoming
                or has_human_outgoing
                or has_human_aim
                or has_human_rq_cov
            ):
                existing_drop = tx.conn.execute(
                    "SELECT id, status FROM proposals WHERE kind = 'drop' AND target_type = 'item' AND target_id = ? "
                    "AND status IN ('open', 'dismissed') ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC LIMIT 1",
                    (item_id,),
                ).fetchone()
                if existing_drop is not None:
                    if existing_drop["status"] == "dismissed":
                        return {
                            "proposed": False,
                            "already_dismissed": True,
                            "proposal_id": existing_drop["id"],
                            "item_id": item_id,
                            "note": "drop proposal was previously dismissed by the user",
                        }
                    return {"proposed": True, "deduplicated": True, "proposal_id": existing_drop["id"], "item_id": item_id}
                pid = short_id("pe", {"kind": "drop", "target": item_id, "ts": ts})
                nonce = 2
                while tx.fetch_one("proposals", {"id": pid}) is not None:
                    pid = short_id("pe", {"kind": "drop", "target": item_id, "ts": ts, "n": nonce})
                    nonce += 1
                tx.insert_row(
                    "proposals",
                    {"id": pid, "kind": "drop", "target_type": "item", "target_id": item_id, "before_json": dump_json({"statement": it["statement"]}), "after_json": dump_json({"action": "delete"}), "reason": reason.strip() or "agent requested drop", "score": None, "status": "open", "origin_actor": "agent", "origin_model": model, "created_at": ts, "resolved_at": None},
                    {"id": pid},
                )
                return {"proposed": True, "proposal_id": pid, "item_id": item_id}
        _flag_basis_change(tx, item_id, "deleted")
        delete_item_rows(tx, item_id, open_only=True)
        _delete_orphaned_proposals(
            tx,
            set(),
            {item_id},
            set(),
            open_only=True,
            exclude_proposal_id=_exclude_proposal_id,
        )
    return {"proposed": False, "deleted": True, "item_id": item_id}


def impact_graph(ws: Workspace, item_id: str) -> dict[str, Any]:
    """BFS downstream items that rest on `item_id` via supports/contests/answers."""
    get_item(ws, item_id)
    seen, q, nodes = {item_id}, deque([item_id]), []
    while q:
        cur = q.popleft()
        rows = ws.db.conn.execute(
            "SELECT src_item_id, rel FROM item_relations WHERE dst_item_id = ? ORDER BY src_item_id",
            (cur,),
        ).fetchall()
        for r in rows:
            nxt = r["src_item_id"]
            if nxt not in seen:
                seen.add(nxt)
                q.append(nxt)
                nodes.append({"id": nxt, "via": r["rel"], "from": cur})
    return {"root": item_id, "affected": nodes}


def list_blind_claims(
    ws: Workspace,
    *,
    source_id: str | None = None,
    source_ref: str | None = None,
    item_id: str | None = None,
) -> list[dict[str, Any]]:
    """Return bare claim statements stripped of quotes, objections, and attribution for blind-auditor."""
    clauses = ["retracted = 0", "check_state != 'rejected'", "kind IN ('cited', 'finding', 'synthesized', 'model')"]
    params: list[Any] = []
    raw_src = source_ref if source_ref is not None else source_id
    if raw_src is not None and str(raw_src).strip():
        clean_src = str(raw_src).strip()
        srow = ws.db.conn.execute(
            "SELECT id, kind FROM sources WHERE id = ? OR slug = ?",
            (clean_src, clean_src),
        ).fetchone()
        if srow is None or srow["kind"] == "manuscript":
            return []
        clauses.append("source_id = ?")
        params.append(srow["id"])
    if item_id is not None and str(item_id).strip():
        clauses.append("id = ?")
        params.append(str(item_id).strip())
    rows = ws.db.conn.execute(
        f"SELECT id, kind, statement, source_id FROM items WHERE {' AND '.join(clauses)} ORDER BY id",
        params,
    ).fetchall()
    return [dict(r) for r in rows]

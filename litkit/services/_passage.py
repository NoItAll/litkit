"""Shared verbatim passage verification and PDF page/rect resolution for quotes and annotations."""
from __future__ import annotations

import itertools
import re
from pathlib import Path
from typing import Any

from .. import anchor, grounding
from ..db import AuthorityError, require_non_manuscript
from ..models import Actor
from .workspace import Workspace, safe_child

_HYPHEN_SPACE_RE = re.compile(rf"(?<=[^\W\d_])[{grounding.HYPHEN}][ \t]+(?=[^\W\d_])", re.UNICODE)


def match_dehyphenated(text: str, folded_haystacks: list[str]) -> str | None:
    """Retry matching `text` with spaced line-end hyphens closed ('improve- ment' -> 'improvement' or 'improve-ment')."""
    matches = list(_HYPHEN_SPACE_RE.finditer(text))
    if not matches:
        return None
    cand_join = _HYPHEN_SPACE_RE.sub("", text)
    n_join = grounding.fold(cand_join, lines=False)
    if n_join and any(grounding.find(h, n_join) >= 0 for h in folded_haystacks):
        return cand_join
    cand_hyph = _HYPHEN_SPACE_RE.sub("-", text)
    n_hyph = grounding.fold(cand_hyph, lines=False)
    if n_hyph and any(grounding.find(h, n_hyph) >= 0 for h in folded_haystacks):
        return cand_hyph
    # Handle mixed selections containing both split words and hyphenated compounds (up to 6 breaks)
    if 2 <= len(matches) <= 6:
        parts: list[str] = []
        last = 0
        for m in matches:
            parts.append(text[last : m.start()])
            last = m.end()
        parts.append(text[last:])
        for seps in itertools.product(("", "-"), repeat=len(matches)):
            if all(s == "" for s in seps) or all(s == "-" for s in seps):
                continue
            cand = "".join(p + s for p, s in zip(parts, seps)) + parts[-1]
            nf = grounding.fold(cand, lines=False)
            if nf and any(grounding.find(h, nf) >= 0 for h in folded_haystacks):
                return cand
    return None


def split_raw_pages(raw_md: str) -> list[tuple[int, str]]:
    """Split raw.md into [(page_no, text)] using <!-- page N --> markers."""
    pages: list[tuple[int, str]] = []
    cur_pg, buf, saw_marker = 1, [], False
    for line in raw_md.splitlines():
        m = grounding.PAGE.match(line.strip())
        if m and "<!-- page " in line:
            if saw_marker or any(x.strip() for x in buf):
                pages.append((cur_pg, "\n".join(buf)))
            cur_pg, buf, saw_marker = int(m.group(1)), [], True
        else:
            buf.append(line)
    if saw_marker or any(x.strip() for x in buf):
        pages.append((cur_pg, "\n".join(buf)))
    return pages


def load_source_haystacks(ws: Workspace, src: dict[str, Any]) -> dict[str, Any]:
    """Load raw.md, tables/*.md, figure captions, and source_blocks for verbatim verification."""
    mdir = ws.source_dir(src["id"], src["kind"])
    raw_path = safe_child(mdir, "raw.md")
    raw_md = raw_path.read_text(encoding="utf-8") if raw_path.is_file() else ""
    table_texts: list[tuple[str, str]] = []
    tables_dir = safe_child(mdir, "tables")
    if tables_dir.is_dir() and not tables_dir.is_symlink():
        for tf in sorted(tables_dir.glob("*.md")):
            tf_safe = safe_child(mdir, Path("tables") / tf.name)
            if tf_safe.is_file():
                table_texts.append((str(Path("tables") / tf.name), tf_safe.read_text(encoding="utf-8")))
    fig_rows = [
        dict(r)
        for r in ws.db.conn.execute("SELECT page, caption, table_md_path FROM source_figures WHERE source_id = ?", (src["id"],)).fetchall()
    ]
    block_rows = [
        dict(r)
        for r in ws.db.conn.execute(
            "SELECT block_id, page, line_start, line_end, speaker, section, text FROM source_blocks "
            "WHERE source_id = ? ORDER BY COALESCE(line_start, page, 0), rowid",
            (src["id"],),
        ).fetchall()
    ]
    haystacks: list[str] = [raw_md] if raw_md else []
    haystacks.extend(ttxt for _, ttxt in table_texts)
    haystacks.extend(str(f["caption"]) for f in fig_rows if f.get("caption"))
    haystacks.extend(str(b["text"]) for b in block_rows if b.get("text"))
    return {"mdir": mdir, "raw_md": raw_md, "table_texts": table_texts, "fig_rows": fig_rows, "block_rows": block_rows, "haystacks": haystacks}


def match_verbatim_haystacks(
    ws: Workspace, src: dict[str, Any], text: str, *,
    line_mode: bool, kind_label: str, not_found_label: str, no_text_noun: str,
) -> tuple[dict[str, Any], str, str, bool, list[dict[str, Any]]]:
    """Validate and match `text` verbatim against loaded source haystacks."""
    if "<!--" in text or "-->" in text:
        raise ValueError(f"{kind_label} text cannot contain HTML comment markers")
    needle = grounding.fold(text, lines=line_mode)
    if not needle or not any(ch.isalnum() for ch in needle):
        raise ValueError(f"{kind_label} text has no verifiable content")
    loaded = load_source_haystacks(ws, src)
    if not loaded["haystacks"]:
        raise ValueError(f"source {src['slug']} has no extracted text to verify verbatim {no_text_noun} against")
    folded_hays = [grounding.fold(h, lines=line_mode) for h in loaded["haystacks"]]
    matched_text = text
    if not any(grounding.find(fh, needle) >= 0 for fh in folded_hays):
        dehyph = None if line_mode else match_dehyphenated(text, folded_hays)
        if dehyph is None:
            raise ValueError(f"{not_found_label} not found verbatim in source {src['slug']}")
        matched_text = dehyph
        needle = grounding.fold(matched_text, lines=False)
    in_table = any(grounding.find(grounding.fold(ttxt, lines=line_mode), needle) >= 0 for _, ttxt in loaded["table_texts"])
    matched_blocks = [b for b in loaded["block_rows"] if grounding.find(grounding.fold(b["text"] or "", lines=line_mode), needle) >= 0]
    return loaded, matched_text, needle, in_table, matched_blocks


def _try_page_rects(pdf_path: Path, page_no: int, text: str) -> list[list[float]]:
    try:
        return [list(r) for r in anchor.page_rects(pdf_path, page_no, text)]
    except Exception:
        return []


def resolve_pdf_page_and_rects(
    loaded: dict[str, Any], src: dict[str, Any], matched_text: str, needle: str,
    page: int | None, matched_blocks: list[dict[str, Any]], *, cross_page_refold: bool = False,
) -> tuple[int | None, list[list[float]], list[int]]:
    """Derive matching PDF page(s) and highlight rects from raw.md, blocks, figures, and source.pdf."""
    raw_md: str = loaded["raw_md"]
    table_texts: list[tuple[str, str]] = loaded["table_texts"]
    matched_pages: list[int] = []
    if raw_md:
        raw_pages = split_raw_pages(raw_md)
        folded_pages = [(pg_no, grounding.fold(ptxt, lines=False)) for pg_no, ptxt in raw_pages]
        matched_pages = [pg_no for pg_no, fpg in folded_pages if grounding.find(fpg, needle) >= 0]
        if not matched_pages and len(raw_pages) >= 2:
            for (p1, t1), (_, t2), (_, f1), (_, f2) in zip(raw_pages, raw_pages[1:], folded_pages, folded_pages[1:]):
                if grounding.find(f"{f1} {f2}", needle) >= 0 or (
                    cross_page_refold and grounding.find(grounding.fold(f"{t1}\n{t2}", lines=False), needle) >= 0
                ):
                    matched_pages.append(p1)
    if not matched_pages and matched_blocks:
        matched_pages = list(dict.fromkeys(int(b["page"]) for b in matched_blocks if b["page"] is not None))
    if not matched_pages:
        for f in loaded["fig_rows"]:
            fpg = f.get("page")
            if not fpg:
                continue
            hit_cap = f.get("caption") and grounding.find(grounding.fold(f["caption"]), needle) >= 0
            hit_tab = not hit_cap and f.get("table_md_path") and any(
                rel_t == f["table_md_path"] and grounding.find(grounding.fold(ttxt), needle) >= 0 for rel_t, ttxt in table_texts
            )
            if (hit_cap or hit_tab) and int(fpg) not in matched_pages:
                matched_pages.append(int(fpg))

    total_pages = int(src.get("pages") or 0)
    if matched_pages:
        resolved_page = page if (page is not None and page in matched_pages) else matched_pages[0]
    else:
        resolved_page = page if (page is not None and (total_pages <= 0 or 1 <= page <= total_pages)) else None

    rects: list[list[float]] = []
    pdf_path = safe_child(loaded["mdir"], "source.pdf")
    if pdf_path.is_file() and resolved_page:
        rects = _try_page_rects(pdf_path, resolved_page, matched_text)
        if not rects and len(matched_pages) > 1 and page is None:
            for alt_pg in matched_pages[1:]:
                if alt_rects := _try_page_rects(pdf_path, alt_pg, matched_text):
                    resolved_page, rects = alt_pg, alt_rects
                    break
    return resolved_page, rects, matched_pages


def require_usable_quote(
    ws: Workspace | None,
    conn: Any,
    quote_id: str,
    *,
    actor: Actor = "human",
    what: str = "evidence",
    expected_source_id: str | None = None,
    allow_critique: bool = False,
    forbid_abstract_for_agent: bool = True,
    rejected_agent_authority: bool = True,
    not_found_exc: type[Exception] = ValueError,
    not_found_msg: str | None = None,
    critique_msg: str | None = None,
    rejected_msg: str | None = None,
    abstract_msg: str | None = None,
    src_cache: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Validate that `quote_id` exists, matches optional source, is non-manuscript, non-rejected, and non-abstract for agents."""
    row = conn.execute("SELECT * FROM quotes WHERE id = ?", (quote_id,)).fetchone()
    if row is None or (expected_source_id is not None and row["source_id"] != expected_source_id):
        raise not_found_exc(not_found_msg or f"no such passage in this source: {quote_id}")
    q = dict(row)
    require_non_manuscript(conn, q["source_id"], what=what)
    if not allow_critique and (q.get("label") or "").strip().lower() == "critique":
        raise ValueError(critique_msg or rejected_msg or f"a critique passage cannot be used as {what}")
    if q.get("check_state") == "rejected":
        if actor == "agent" and rejected_agent_authority:
            raise AuthorityError(rejected_msg or f"quote {quote_id} was rejected by you and cannot be used as {what}")
        raise ValueError(rejected_msg or f"quote {quote_id} is rejected and cannot be used as {what}")
    if forbid_abstract_for_agent and actor == "agent":
        if ws is None:
            raise ValueError("Workspace is required for abstract-only quote verification")
        from .knowledge import _is_abstract_only_quote
        from .sources import get_source

        sid = q["source_id"]
        if src_cache is not None:
            if sid not in src_cache:
                src_cache[sid] = get_source(ws, sid)
            src = src_cache[sid]
        else:
            src = get_source(ws, sid)
        if _is_abstract_only_quote(ws, src, q["text"], in_table=(q.get("locator_type") == "table")):
            raise ValueError(
                abstract_msg
                or "quotes from the Abstract cannot be used as evidence; cite the paper's body (Results, Discussion, Methods, or tables)"
            )
    return q

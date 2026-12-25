"""Shared title/abstract extraction, sentence clamping, and verbatim highlight helpers for screening."""
from __future__ import annotations

import re
from typing import Any

from .. import grounding
from .workspace import Workspace, safe_child

_MARKER_RE = re.compile(r"<!--\s*(?:page|line)\s+\d+\s*-->", re.I)

# Standalone Abstract heading: "Abstract", "## Abstract", "**ABSTRACT:**", "**Abstract.**"
_ABS_HEAD_ONLY_RE = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:\*{1,2}|_{1,2})?\s*abstract\s*[:.—–-]?\s*(?:\*{1,2}|_{1,2})?\s*[:.—–-]?\s*$",
    re.I,
)
# Inline Abstract heading with body on the same line: "Abstract: This study...", "**Abstract.** We..."
_ABS_HEAD_INLINE_RE = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:(?:\*{1,2}|_{1,2})\s*abstract\s*[:.—–-]?\s*(?:\*{1,2}|_{1,2})\s*[:.—–-]?\s+|abstract\s*[:.—–-]\s+)(.+)$",
    re.I,
)
# Structured abstract sub-headings that belong *inside* an abstract rather than ending it.
_STRUCTURED_ABS_SUB_RE = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:\*{1,2}|_{1,2})?\s*"
    r"(?:background|context|objective|objectives|purpose|aim|aims|methods?|methodology|approach|"
    r"design|participants?|setting|results?|findings?|conclusions?|implications?|significance|limitations?)"
    r"\s*(?:\*{1,2}|_{1,2})?\s*[:.—–-]?",
    re.I,
)
# Headings/labels that terminate an abstract (require label punctuation/heading/EOL to avoid mid-sentence truncation).
_ABS_STOP_RE = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:\*{1,2}|_{1,2})?\s*(?:"
    r"(?:keywords?|key\s+words?|index\s+terms?|ccs\s+concepts?|acm\s+reference\s+format|"
    r"categories\s+and\s+subject\s+descriptors|general\s+terms|additional\s+key\s+words)"
    r"\s*(?:\*{1,2}|_{1,2})?\s*(?:[:.—–-]|$)|"
    r"(?:highlights?|graphical\s+abstract|introduction)\s*(?:\*{1,2}|_{1,2})?\s*(?:[:.—–-]?\s*$)|"
    r"(?:1|i|§\s*1)\s*[.):]?\s+introduction\b"
    r")",
    re.I,
)
# Case-sensitive numbered first section heading (e.g. "1. Introduction", "I. Background"; avoids inline "1) ..." / "i) ...")
_ABS_NUM_STOP_RE = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:\*{1,2}|_{1,2})?\s*(?:1|I)\.\s+[A-Z][A-Za-z]+"
)
_MD_HEADING_RE = re.compile(r"^\s*#{1,6}\s+\S")

# Common abbreviations that must not trigger a sentence boundary.
_ABBREV_RE = re.compile(
    r"(?:\b(?:et\s+al|e\.g|i\.e|fig|figs|eq|eqs|tab|sec|dr|prof|mr|mrs|ms|vs|cf|no|vol|pp|p|st|al|inc|ltd|dept|univ|approx|est|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)|"
    r"\b[A-Z])\.$",
    re.I,
)
_SENT_END_RE = re.compile(r"[.!?]+(?:[\"'”’)\]]*)?(?=\s+|$)")

_SHORT_STEM_SUFFIXES = frozenset({"s", "es", "ed", "er", "ers", "ing", "work", "mate", "mates"})
_STOP_WORDS = frozenset({
    "about", "above", "across", "after", "against", "also", "among", "and", "any", "are", "been",
    "between", "both", "but", "can", "could", "does", "during", "each", "for", "from", "had", "has",
    "have", "into", "its", "may", "more", "most", "not", "our", "out", "over", "paper", "papers",
    "research", "results", "same", "should", "show", "shows", "some", "studies", "study", "such",
    "than", "that", "the", "their", "them", "then", "there", "these", "they", "this", "those",
    "through", "under", "use", "used", "using", "very", "was", "were", "what", "when", "where",
    "which", "while", "who", "will", "with", "within", "without", "work", "would",
})


def _trim_word_boundary(text: str, cap: int) -> str:
    clean = text.strip()
    if len(clean) <= cap:
        return clean
    cut = clean[:cap]
    last_space = cut.rfind(" ")
    if last_space >= int(cap * 0.65):
        cut = cut[:last_space]
    return cut.rstrip(" ,;:-") + "…"


def _clean_text(raw: str) -> str:
    text = _MARKER_RE.sub("", raw or "")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def extract_abstract_from_text(raw_text: str, *, cap: int = 2500) -> tuple[str, bool]:
    """Extract the abstract section from opening paper text, or fall back to an opening excerpt.

    Returns ``(text, is_abstract)`` where ``is_abstract`` is True when an explicit Abstract
    section was detected and False when falling back to the opening body excerpt.
    """
    cleaned = _clean_text(raw_text)[:12_000]
    if not cleaned:
        return "", False

    lines = cleaned.splitlines()
    collecting = False
    collected: list[str] = []
    char_count = 0

    for line in lines:
        stripped = line.strip()
        if not collecting:
            m_inline = _ABS_HEAD_INLINE_RE.match(stripped)
            if m_inline:
                body = m_inline.group(1).strip()
                collecting = True
                if body:
                    collected.append(body)
                    char_count += len(body)
                continue
            if _ABS_HEAD_ONLY_RE.match(stripped):
                collecting = True
                continue
            continue

        # Already collecting abstract lines
        if not stripped:
            if collected and collected[-1] != "":
                collected.append("")
            continue

        if _ABS_STOP_RE.match(stripped) or _ABS_NUM_STOP_RE.match(stripped):
            break
        if _MD_HEADING_RE.match(stripped) and not _STRUCTURED_ABS_SUB_RE.match(stripped):
            break

        # Stop if we hit a standalone copyright / boilerplate footer after collecting substantial text
        if char_count >= 120 and re.match(r"^(?:©|copyright\b|permission\s+to\s+make\b|arxiv\s*:|doi\s*:)", stripped, re.I):
            break

        collected.append(stripped)
        char_count += len(stripped) + 1
        if char_count >= cap + 400:
            break

    if collecting:
        # Join lines within paragraphs cleanly while preserving paragraph breaks
        paras: list[str] = []
        buf: list[str] = []
        for ln in collected:
            if not ln:
                if buf:
                    paras.append(" ".join(buf))
                    buf = []
            else:
                buf.append(ln)
        if buf:
            paras.append(" ".join(buf))
        abstract = "\n\n".join(p.strip() for p in paras if p.strip()).strip()
        if len(abstract) >= 24:
            return _trim_word_boundary(abstract, cap), True

    # Fallback: opening excerpt (no explicit Abstract heading found)
    fallback_cap = min(cap, 1800)
    fallback = _trim_word_boundary(cleaned, fallback_cap)
    return fallback, False


def _extract_from_blocks(blocks: list[dict[str, Any]], *, cap: int = 2500) -> tuple[str, bool]:
    """Extract abstract from ordered early source_blocks, preferring blocks tagged with an Abstract section."""
    if not blocks:
        return "", False
    # 1. If extractor tagged explicit "Abstract" section blocks, use them directly
    abs_blocks: list[str] = []
    seen_abs = False
    for b in blocks:
        sec = str(b.get("section") or "").strip()
        txt = str(b.get("text") or "").strip()
        if not txt:
            continue
        if re.fullmatch(r"abstract", sec, re.I):
            seen_abs = True
            if _ABS_HEAD_ONLY_RE.match(txt):
                continue
            m_in = _ABS_HEAD_INLINE_RE.match(txt)
            abs_blocks.append(m_in.group(1).strip() if m_in else txt)
        elif seen_abs:
            break
    if abs_blocks:
        joined = "\n\n".join(p for p in abs_blocks if p).strip()
        if len(joined) >= 24:
            return _trim_word_boundary(joined, cap), True

    # 2. Otherwise run text-based abstract extraction over the concatenated early blocks
    combined = "\n\n".join(str(b.get("text") or "").strip() for b in blocks if str(b.get("text") or "").strip())
    return extract_abstract_from_text(combined, cap=cap)


def _resolve_source_abstract(
    ws: Workspace,
    sid: str,
    kind: str,
    blocks: list[dict[str, Any]],
    *,
    cap: int = 2500,
) -> dict[str, Any]:
    """Single canonical priority order shared by single and batch abstract extraction."""
    mdir = ws.source_dir(sid, kind)
    raw_path = safe_child(mdir, "raw.md")
    raw_head = ""
    if raw_path.is_file():
        with raw_path.open("r", encoding="utf-8", errors="replace") as fh:
            raw_head = fh.read(14_000)
    r_text, r_is_abs = extract_abstract_from_text(raw_head, cap=cap) if raw_head else ("", False)
    if r_is_abs and r_text:
        return {"text": r_text, "is_abstract": True}

    b_text, b_is_abs = _extract_from_blocks(blocks, cap=cap)
    if b_is_abs and b_text:
        return {"text": b_text, "is_abstract": True}
    if r_text:
        return {"text": r_text, "is_abstract": False}
    return {"text": b_text, "is_abstract": False}


def get_source_abstract(ws: Workspace, ref: str, *, cap: int = 2500) -> dict[str, Any]:
    """Return ``{"text": str, "is_abstract": bool}`` for a source from its opening pages/blocks."""
    row = ws.db.conn.execute(
        "SELECT id, kind FROM sources WHERE id = ? OR slug = ?",
        (ref, ref),
    ).fetchone()
    if row is None:
        return {"text": "", "is_abstract": False}
    sid, kind = str(row["id"]), str(row["kind"])

    blk_rows = [
        dict(r)
        for r in ws.db.conn.execute(
            """SELECT section, text FROM source_blocks
               WHERE source_id = ? AND (page IS NULL OR page <= 2)
               ORDER BY COALESCE(page, line_start, 0), rowid
               LIMIT 40""",
            (sid,),
        ).fetchall()
    ]
    return _resolve_source_abstract(ws, sid, kind, blk_rows, cap=cap)


def get_abstracts_by_source(
    ws: Workspace,
    source_ids: list[str] | None = None,
    *,
    cap: int = 2500,
) -> dict[str, dict[str, Any]]:
    """Batch-fetch extracted abstracts for non-manuscript sources (bounded SQL + shared canonical priority)."""
    if source_ids is not None:
        clean_ids = list(dict.fromkeys(str(s).strip() for s in source_ids if str(s).strip()))
        if not clean_ids:
            return {}
        ph = ", ".join("?" for _ in clean_ids)
        src_rows = ws.db.conn.execute(
            f"SELECT id, kind FROM sources WHERE id IN ({ph}) AND kind != 'manuscript'",
            clean_ids,
        ).fetchall()
    else:
        src_rows = ws.db.conn.execute(
            "SELECT id, kind FROM sources WHERE kind != 'manuscript'"
        ).fetchall()

    if not src_rows:
        return {}

    id_kind = {str(r["id"]): str(r["kind"]) for r in src_rows}
    sids = list(id_kind)
    ph = ", ".join("?" for _ in sids)
    blk_rows = ws.db.conn.execute(
        f"""SELECT source_id, section, text FROM (
                SELECT source_id, section, text,
                       ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY COALESCE(page, line_start, 0), rowid) AS rn
                FROM source_blocks
                WHERE source_id IN ({ph}) AND (page IS NULL OR page <= 2)
            )
            WHERE rn <= 40
            ORDER BY source_id, rn""",
        sids,
    ).fetchall()
    blocks_by_src: dict[str, list[dict[str, Any]]] = {}
    for r in blk_rows:
        blocks_by_src.setdefault(str(r["source_id"]), []).append({"section": r["section"], "text": r["text"]})

    return {
        sid: _resolve_source_abstract(ws, sid, kind, blocks_by_src.get(sid) or [], cap=cap)
        for sid, kind in id_kind.items()
    }


def split_sentences(text: str) -> list[str]:
    """Split prose into sentences while respecting common academic abbreviations and decimal numbers."""
    clean = " ".join(str(text or "").split())
    if not clean:
        return []
    sentences: list[str] = []
    start = 0
    for m in _SENT_END_RE.finditer(clean):
        end = m.end()
        # Avoid splitting inside decimal numbers like "3.5" or version strings "2.5.1"
        if end < len(clean) and not clean[end].isspace():
            continue
        candidate = clean[start:end].strip()
        if not candidate:
            continue
        # Skip sentence break after known abbreviations (unless ending with ? or !)
        if candidate.endswith(".") and _ABBREV_RE.search(candidate):
            continue
        sentences.append(candidate)
        start = end
        while start < len(clean) and clean[start].isspace():
            start += 1
    if start < len(clean):
        tail = clean[start:].strip()
        if tail:
            sentences.append(tail)
    return sentences


def clamp_sentences(text: str, *, max_sentences: int = 2, max_chars: int = 500) -> str:
    """Keep at most ``max_sentences`` clean sentences, bounded to ``max_chars`` characters."""
    clean = " ".join(str(text or "").split()).strip()
    if not clean:
        return ""
    sents = split_sentences(clean)
    if not sents:
        return _trim_word_boundary(clean, max_chars)
    chosen = " ".join(sents[: max(1, max_sentences)]).strip()
    if len(chosen) <= max_chars:
        return chosen
    # If 2 sentences exceed max_chars, prefer 1 intact sentence if it fits
    if len(sents) > 1 and len(sents[0]) <= max_chars:
        return sents[0]
    return _trim_word_boundary(chosen, max_chars)


def screening_tokens(text: str, *, stop_words: frozenset[str] = _STOP_WORDS) -> set[str]:
    """Extract normalized content tokens for deterministic screening heuristics."""
    return {
        w
        for w in re.findall(r"[a-z0-9]{3,}", grounding.fold(text))
        if w not in stop_words
    }


def token_stem_match(tok_a: str, tok_b: str) -> bool:
    """Lightweight morphological/prefix match (e.g. team/teamwork, collaborate/collaboration)."""
    if tok_a == tok_b:
        return True
    shorter, longer = (tok_a, tok_b) if len(tok_a) <= len(tok_b) else (tok_b, tok_a)
    if len(shorter) < 4:
        return False
    if longer.startswith(shorter):
        if len(shorter) >= 5:
            return True
        return longer[len(shorter):] in _SHORT_STEM_SUFFIXES
    if len(shorter) >= 6:
        pref = 0
        for a, b in zip(shorter, longer):
            if a != b:
                break
            pref += 1
        if pref >= 6 and pref / len(shorter) >= 0.7:
            return True
    return False


def pick_verbatim_reason_from_abstract(
    abstract: str,
    target_terms: list[str] | set[str],
    *,
    max_sentences: int = 2,
    max_chars: int = 500,
) -> str:
    """Select 1 (max 2) verbatim sentence(s) from ``abstract`` that best match ``target_terms``."""
    sents = split_sentences(abstract)
    if not sents:
        return ""
    terms = [t for t in target_terms if t]
    if not terms:
        return clamp_sentences(sents[0], max_sentences=1, max_chars=max_chars)

    scored: list[tuple[int, set[str], int, str]] = []
    for idx, sent in enumerate(sents):
        stoks = screening_tokens(sent)
        hits = {
            t
            for t in terms
            if t in stoks or any(token_stem_match(t, st) for st in stoks)
        }
        if hits:
            scored.append((len(hits), hits, idx, sent))

    if not scored:
        return ""

    # Pick highest-scoring sentence first; add a second sentence only if it adds new matched terms and fits max_chars.
    scored.sort(key=lambda x: (-x[0], x[2]))
    first = scored[0]
    picked_indices = [first[2]]
    covered = set(first[1])

    if max_sentences >= 2 and len(scored) > 1:
        best_second: tuple[int, int, str] | None = None
        for _, hits, idx, sent in scored[1:]:
            gain = len(hits - covered)
            if gain > 0 and (best_second is None or gain > best_second[0] or (gain == best_second[0] and idx < best_second[1])):
                best_second = (gain, idx, sent)
        if best_second is not None:
            cand_indices = sorted([first[2], best_second[1]])
            cand_text = " ".join(sents[i] for i in cand_indices)
            if len(cand_text) <= max_chars:
                picked_indices = cand_indices

    chosen = " ".join(sents[i] for i in sorted(picked_indices))
    return clamp_sentences(chosen, max_sentences=max_sentences, max_chars=max_chars)


def _folded_with_index_map(text: str) -> tuple[str, list[int]]:
    """Build a lowercase whitespace-collapsed string along with each character's original index in ``text``."""
    out_chars: list[str] = []
    idx_map: list[int] = []
    prev_space = True
    for i, ch in enumerate(text):
        low = ch.lower()
        # Normalize curly quotes & dashes for resilient verbatim matching
        if low in ("\u2018", "\u2019"):
            low = "'"
        elif low in ("\u201c", "\u201d"):
            low = '"'
        elif low in ("\u2013", "\u2014"):
            low = "-"
        if low.isspace():
            if not prev_space:
                out_chars.append(" ")
                idx_map.append(i)
                prev_space = True
        else:
            for c in low:
                out_chars.append(c)
                idx_map.append(i)
            prev_space = False
    if out_chars and out_chars[-1] == " ":
        out_chars.pop()
        idx_map.pop()
    return "".join(out_chars), idx_map


def find_abstract_spans(abstract: str, reason: str) -> list[dict[str, int]]:
    """Locate verbatim (or whitespace/case-normalized) spans of ``reason`` inside ``abstract``."""
    if not abstract or not reason:
        return []
    abs_fold, idx_map = _folded_with_index_map(abstract)
    if not abs_fold:
        return []

    def _locate(needle: str) -> tuple[int, int] | None:
        clean = needle.strip().strip('"\'“”‘’')
        if len(clean) < 12:
            return None
        n_fold, _ = _folded_with_index_map(clean)
        if len(n_fold) < 12:
            return None
        pos = abs_fold.find(n_fold)
        if pos < 0:
            return None
        orig_start = idx_map[pos]
        end_fold_idx = pos + len(n_fold) - 1
        orig_end = idx_map[end_fold_idx] + 1
        return orig_start, orig_end

    raw_spans: list[tuple[int, int]] = []
    whole = _locate(reason)
    if whole is not None:
        raw_spans.append(whole)
    else:
        # Try explicit quoted passages inside reason first, then individual sentences
        quoted = re.findall(r'["“]([^"”]{12,})["”]', reason)
        for q in quoted:
            hit = _locate(q)
            if hit is not None:
                raw_spans.append(hit)
        for sent in split_sentences(reason):
            hit = _locate(sent)
            if hit is not None:
                raw_spans.append(hit)
            else:
                # Try sub-clauses split on semicolons or colons
                for part in re.split(r"[;:]\s+", sent):
                    phit = _locate(part)
                    if phit is not None:
                        raw_spans.append(phit)

    if not raw_spans:
        return []
    raw_spans.sort()
    merged: list[list[int]] = [[raw_spans[0][0], raw_spans[0][1]]]
    for s, e in raw_spans[1:]:
        if s <= merged[-1][1] + 2:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    return [{"start": s, "end": e} for s, e in merged]

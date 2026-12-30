"""Shared helper functions for domain services (trees, labels, Latin folding, DOI normalization, venues)."""
from __future__ import annotations

import hashlib
import re
from collections.abc import Mapping, Sequence
from typing import Any

_DOI_PREFIX_RE = re.compile(r"^(?:https?://(?:dx\.)?doi\.org/|doi:\s*)", re.I)

LATIN_FOLD = str.maketrans({
    "ł": "l", "Ł": "l",
    "ø": "o", "Ø": "o",
    "ı": "i", "İ": "i",
    "đ": "d", "Đ": "d",
    "ð": "d", "Ð": "d",
    "þ": "th", "Þ": "th",
    "ß": "ss", "ẞ": "ss",
    "æ": "ae", "Æ": "ae",
    "œ": "oe", "Œ": "oe",
})


def tree_path(
    node_id: str,
    by_id: Mapping[str, Mapping[str, Any]],
    *,
    sep: str = " / ",
    include_self: bool = False,
) -> tuple[str, int, list[dict[str, str]]]:
    """Build (formatted_path, depth, ancestor_chain) for a node in a parent_id map."""
    chain: list[dict[str, str]] = []
    seen: set[str] = set()
    cur: str | None = node_id
    while cur and cur in by_id and cur not in seen:
        seen.add(cur)
        row = by_id[cur]
        chain.append({"id": str(row["id"]), "name": str(row["name"])})
        pid = row.get("parent_id")
        cur = str(pid) if pid else None
    chain.reverse()
    ancestors = chain if include_self else chain[:-1]
    return sep.join(c["name"] for c in chain), len(chain), ancestors


def tree_descendants(
    root_id: str,
    children_map: Mapping[Any, Sequence[str]],
) -> list[str]:
    """Return DFS pre-order node IDs rooted at `root_id` (including `root_id`, cycle-safe)."""
    out: list[str] = []
    stack = [root_id]
    seen: set[str] = set()
    while stack:
        cur = stack.pop()
        if cur in seen:
            continue
        seen.add(cur)
        out.append(cur)
        stack.extend(reversed(children_map.get(cur, ())))
    return out


def truncate_label(text: str, max_len: int = 72) -> str:
    """Collapse whitespace and truncate `text` to at most `max_len` chars with an ellipsis."""
    clean = " ".join((text or "").split()).strip()
    if len(clean) <= max_len:
        return clean
    return clean[: max_len - 1].rstrip() + "…"


def norm_doi(s: str | None) -> str:
    """Normalize a DOI for deterministic comparison (strip URL/doi: prefixes and trailing punctuation)."""
    val = str(s or "").strip()
    while True:
        nxt = _DOI_PREFIX_RE.sub("", val).strip()
        if nxt == val:
            break
        val = nxt
    return val.rstrip(".,;:)]}>").lower()


def note_body_hash(title: str, body_md: str) -> str:
    """Deterministic content hash for a note or note_version snapshot."""
    return hashlib.sha256(f"{title}\0{body_md}".encode("utf-8")).hexdigest()


def distinct_venues(ws_or_conn: Any, *, exclude_id: str | None = None) -> list[str]:
    """Return sorted distinct non-empty venue names across non-manuscript sources."""
    conn = ws_or_conn.db.conn if hasattr(ws_or_conn, "db") else ws_or_conn
    if exclude_id is not None:
        rows = conn.execute(
            "SELECT DISTINCT venue FROM sources WHERE venue != '' AND kind != 'manuscript' AND id != ? ORDER BY venue",
            (exclude_id,),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT DISTINCT venue FROM sources WHERE venue != '' AND kind != 'manuscript' ORDER BY venue"
        ).fetchall()
    return [str(r["venue"]) for r in rows]

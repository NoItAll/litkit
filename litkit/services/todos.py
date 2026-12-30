"""Parse, filter, and toggle Markdown TODO task items with optional deadlines across notes."""
from __future__ import annotations

import re
from datetime import date, datetime, timezone
from typing import Any

from ..db import AuthorityError
from ..models import Actor
from . import notes_chats
from .workspace import Workspace

_FENCE_OPEN_RE = re.compile(r"^[ ]{0,3}(`{3,}|~{3,})(.*)$")
_TASK_LINE_RE = re.compile(r"^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.*)$")
_DUE_AT_RE = re.compile(r"@due\(\s*(\d{4}-\d{2}-\d{2})\s*\)", re.I)
_DUE_COLON_RE = re.compile(r"(?:(?<=^)|(?<=\s))due:(\d{4}-\d{2}-\d{2})(?=$|\s|[,.;:!?)\]])", re.I)

VALID_DEADLINE_FILTERS = frozenset({"all", "upcoming", "overdue", "today", "has_deadline", "no_deadline", "range"})


def _parse_iso_date(raw: str | None, *, field: str = "date") -> date | None:
    if raw is None:
        return None
    clean = str(raw).strip()
    if not clean:
        return None
    try:
        return date.fromisoformat(clean)
    except ValueError as exc:
        raise ValueError(f"invalid {field} {raw!r}; expected YYYY-MM-DD") from exc


def _extract_deadline(raw_text: str) -> tuple[str | None, str]:
    """Return `(iso_deadline_or_none, clean_display_text)` from a task item's text."""
    found_iso: str | None = None
    spans: list[tuple[int, int]] = []

    for pat in (_DUE_AT_RE, _DUE_COLON_RE):
        for m in pat.finditer(raw_text):
            cand = m.group(1)
            try:
                parsed = date.fromisoformat(cand)
            except ValueError:
                continue
            if found_iso is None:
                found_iso = parsed.isoformat()
            spans.append(m.span())

    if not spans:
        return None, raw_text.strip()

    spans.sort()
    parts: list[str] = []
    cur = 0
    for s, e in spans:
        if s > cur:
            parts.append(raw_text[cur:s])
        cur = max(cur, e)
    if cur < len(raw_text):
        parts.append(raw_text[cur:])
    cleaned = re.sub(r"\s{2,}", " ", "".join(parts)).strip()
    return found_iso, cleaned or raw_text.strip()


def parse_note_todos(body_md: str) -> list[dict[str, Any]]:
    """Extract GFM task list items (`- [ ] ...` / `- [x] ...`) outside fenced code blocks."""
    items: list[dict[str, Any]] = []
    in_fence_char = ""
    in_fence_len = 0

    for idx, line in enumerate((body_md or "").splitlines(), start=1):
        if in_fence_char:
            stripped = line.lstrip(" ")
            if len(line) - len(stripped) <= 3:
                run = 0
                while run < len(stripped) and stripped[run] == in_fence_char:
                    run += 1
                if run >= in_fence_len and not stripped[run:].strip():
                    in_fence_char = ""
                    in_fence_len = 0
            continue

        fm = _FENCE_OPEN_RE.match(line)
        if fm:
            marker = fm.group(1)
            # Backtick info strings cannot contain backticks per CommonMark
            if not (marker[0] == "`" and "`" in fm.group(2)):
                in_fence_char = marker[0]
                in_fence_len = len(marker)
                continue

        tm = _TASK_LINE_RE.match(line)
        if not tm:
            continue
        raw_text = tm.group(4).strip()
        if not raw_text:
            continue
        done = tm.group(2).lower() == "x"
        deadline, display_text = _extract_deadline(raw_text)
        items.append({
            "line_no": idx,
            "done": done,
            "text": display_text,
            "raw_text": raw_text,
            "deadline": deadline,
        })
    return items


def _split_filter_tokens(values: list[str] | None) -> list[str]:
    out: list[str] = []
    for v in values or []:
        for part in str(v or "").split(","):
            tok = part.strip()
            if tok and tok not in out:
                out.append(tok)
    return out


def list_note_todos(
    ws: Workspace,
    *,
    notes: list[str] | None = None,
    folders: list[str] | None = None,
    deadline: str = "all",
    days: int | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    include_done: bool = True,
    today: str | None = None,
    scope: str = "research",
) -> dict[str, Any]:
    """Collect and filter Markdown TODO items across notes in one scope with optional file, folder, and deadline filters."""
    eff_scope = notes_chats._norm_note_scope(scope)
    dl_filter = (deadline or "all").strip().lower()
    if dl_filter not in VALID_DEADLINE_FILTERS:
        raise ValueError(f"invalid deadline filter: {deadline!r}")

    cfg = ws.get_settings()
    default_days = int(cfg.get("todo_upcoming_days", 4))
    eff_days = default_days if days is None else int(days)
    if eff_days < 0 or eff_days > 365:
        raise ValueError("days must be between 0 and 365")

    ref_today = _parse_iso_date(today, field="today") or datetime.now(timezone.utc).date()
    d_from = _parse_iso_date(date_from, field="date_from")
    d_to = _parse_iso_date(date_to, field="date_to")
    if d_from is not None and d_to is not None and d_from > d_to:
        raise ValueError("date_from cannot be after date_to")

    note_tokens = _split_filter_tokens(notes)
    folder_tokens = _split_filter_tokens(folders)

    by_id, children, _ = notes_chats._note_folder_tree_meta(ws, scope=eff_scope)
    folder_paths: dict[str, str] = {}
    for fid in by_id:
        fp, _, _ = notes_chats._note_folder_path(fid, by_id)
        folder_paths[fid] = fp

    allowed_folder_ids: set[str] = set()
    if folder_tokens:
        norm_tokens = {t.lower() for t in folder_tokens}
        for fid, row in by_id.items():
            fp = folder_paths.get(fid, "")
            if (
                fid in folder_tokens
                or fid.lower() in norm_tokens
                or fp.lower() in norm_tokens
                or str(row.get("name") or "").strip().lower() in norm_tokens
            ):
                allowed_folder_ids.update(notes_chats._descendant_folder_ids(fid, children))

    note_token_low = {t.lower() for t in note_tokens}
    has_scope_filter = bool(note_tokens or folder_tokens)

    note_rows = ws.db.conn.execute(
        "SELECT id, slug, title, body_md, folder_id FROM notes WHERE scope = ? ORDER BY title COLLATE NOCASE ASC, slug ASC",
        (eff_scope,),
    ).fetchall()

    results: list[dict[str, Any]] = []
    for nr in note_rows:
        nid = str(nr["id"])
        nslug = str(nr["slug"])
        ntitle = str(nr["title"] or nslug)
        nfid = str(nr["folder_id"]) if nr["folder_id"] else None
        nfp = folder_paths.get(nfid, "") if nfid else ""

        if has_scope_filter:
            in_notes = bool(note_tokens) and (
                nid in note_tokens or nslug in note_tokens or nslug.lower() in note_token_low
            )
            in_folders = bool(folder_tokens) and (nfid is not None and nfid in allowed_folder_ids)
            if not (in_notes or in_folders):
                continue

        for item in parse_note_todos(str(nr["body_md"] or "")):
            done = bool(item["done"])
            if not include_done and done:
                continue

            dl_str: str | None = item["deadline"]
            dl_date = date.fromisoformat(dl_str) if dl_str else None
            due_in_days = (dl_date - ref_today).days if dl_date is not None else None
            overdue = (not done) and (due_in_days is not None) and (due_in_days < 0)

            if dl_filter == "upcoming":
                if due_in_days is None or due_in_days > eff_days:
                    continue
            elif dl_filter == "overdue":
                if not overdue:
                    continue
            elif dl_filter == "today":
                if due_in_days != 0:
                    continue
            elif dl_filter == "has_deadline":
                if dl_date is None:
                    continue
            elif dl_filter == "no_deadline":
                if dl_date is not None:
                    continue
            elif dl_filter == "range":
                if dl_date is None:
                    continue
                if d_from is not None and dl_date < d_from:
                    continue
                if d_to is not None and dl_date > d_to:
                    continue

            if dl_filter != "range" and (d_from is not None or d_to is not None):
                if dl_date is None:
                    continue
                if d_from is not None and dl_date < d_from:
                    continue
                if d_to is not None and dl_date > d_to:
                    continue

            results.append({
                "note_id": nid,
                "note_slug": nslug,
                "note_title": ntitle,
                "folder_id": nfid,
                "folder_path": nfp,
                "line_no": item["line_no"],
                "text": item["text"],
                "raw_text": item["raw_text"],
                "done": done,
                "deadline": dl_str,
                "overdue": overdue,
                "due_in_days": due_in_days,
            })

    results.sort(
        key=lambda x: (
            1 if x["done"] else 0,
            0 if x["deadline"] is not None else 1,
            x["deadline"] or "9999-99-99",
            x["note_title"].lower(),
            x["line_no"],
        )
    )
    return {
        "items": results,
        "upcoming_days": default_days,
        "effective_days": eff_days,
        "today": ref_today.isoformat(),
    }


def toggle_note_todo(
    ws: Workspace,
    ref: str,
    *,
    line_no: int,
    done: bool,
    expected_text: str | None = None,
    actor: Actor = "human",
) -> dict[str, Any]:
    """Toggle a single Markdown task checkbox in a note file (human-only)."""
    if actor != "human":
        raise AuthorityError("toggling note TODO items is human-only")
    if isinstance(line_no, bool) or not isinstance(line_no, int) or line_no < 1:
        raise ValueError("line_no must be a positive integer")

    note = notes_chats.get_note(ws, ref)
    body = str(note.get("body_md") or "")
    parsed = parse_note_todos(body)
    by_line = {t["line_no"]: t for t in parsed}

    target = by_line.get(line_no)
    exp = expected_text.strip() if expected_text is not None else None
    if target is not None and exp and target["raw_text"] != exp and target["text"] != exp:
        target = None

    if target is None and exp:
        matches = [t for t in parsed if t["raw_text"] == exp or t["text"] == exp]
        if len(matches) == 1:
            target = matches[0]

    if target is None:
        raise ValueError("TODO item not found at that line; refresh and try again")

    lines = body.splitlines(keepends=True)
    idx = target["line_no"] - 1
    if idx < 0 or idx >= len(lines):
        raise ValueError("TODO line out of range")

    line = lines[idx]
    m = _TASK_LINE_RE.match(line.rstrip("\r\n"))
    if not m:
        raise ValueError("line is not a Markdown task item")
    eol = line[len(line.rstrip("\r\n")) :]
    new_mark = "x" if done else " "
    lines[idx] = f"{m.group(1)}{new_mark}{m.group(3)}{m.group(4)}{eol}"
    new_body = "".join(lines)

    updated = notes_chats.upsert_note(
        ws,
        note["slug"],
        title=note["title"],
        body_md=new_body,
        scope=note.get("scope") or "research",
        expected_hash=note["body_hash"],
        actor="human",
    )
    return {
        "note_id": updated["id"],
        "note_slug": updated["slug"],
        "line_no": target["line_no"],
        "done": bool(done),
        "body_hash": updated["body_hash"],
    }

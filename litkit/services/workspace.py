"""Workspace directory layout, path confinement, settings persistence, prompt escaping, and remote-embed gate."""
from __future__ import annotations

import json
import math
import os
import re
import secrets
import threading
import unicodedata
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

from .. import embeddings as emb_client
from .. import grounding
from ..db import Database, EmbeddingStore
from ..model_spec import parse_model_spec
from ..models.common import short_id

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,79}$")
CUSTOM_CLAIM_TYPE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}\Z")
RESERVED_CLAIM_TYPE_SLUGS = frozenset({
    "finding", "cited", "synthesized", "model", "models", "question", "questions",
    "critique", "method", "methods", "paper_rq", "paper_rqs", "profile", "findings",
    "claims", "limitations", "limitation", "assumptions", "assumption", "future_work",
    "future-work", "definitions", "definition", "future_work_questions", "quotes", "rqs", "all",
})
JSON_ESC = re.compile(r'\\(u[0-9a-fA-F]{4}|["\\/bfnrt])')
_UNJSON = {"b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}
PROMPT_TAG_RE = re.compile(
    r"<(/?(?:system|user-question|user|assistant|tool|reader-context|manuscript-context|grading-comparison-context|source-extract|source-page|source-page-note|detached-page|reader-annotations|detached-annotations|paper-text|papers|paper|inbox-text|full-source|current-note|attached-notes|attached-context|detached-note|detached-context|note|spar-stance|ask-scope|library-scope|propose-mode|viz-request|recent-chat|chat-history|collections|collection|sources|existing-collections|review|custom-claim-types|cell-pairs|frontier|items|existing-groups|previous-groups|user-guidance|caption-context)[^>]*)>",
    re.I,
)
_EXTRACT_DEFAULTS_ALLOWLIST = frozenset({
    "profile", "findings", "cited", "claims", "questions", "paper_rqs",
    "methods", "limitations", "assumptions", "future_work", "definitions", "critique",
})
_MODEL_SETTING_KEYS = frozenset({"default_model", "small_model", "verifier_model", "second_reader_model", "vision_model"})
_BOOL_SETTING_KEYS = frozenset({"auto_name_on_upload", "auto_name_inspect_more", "describe_figures_on_upload", "extract_on_add", "verify_after_read", "search_score_floor", "search_context_paragraphs"})
_INT_SETTING_BOUNDS: dict[str, tuple[int, int]] = {
    "search_rrf_k": (1, 1000),
    "search_candidate_pool": (20, 2000),
    "search_default_limit": (1, 200),
    "search_auto_embed_max": (0, 256),
    "todo_upcoming_days": (0, 365),
}
_FLOAT_SETTING_BOUNDS: dict[str, tuple[float, float]] = {
    "search_semantic_weight": (0.0, 1.0),
    "search_min_cosine": (0.0, 1.0),
    "search_near_margin": (0.0, 1.0),
}
_EMBED_MODEL_RE = re.compile(r"^[A-Za-z0-9._][A-Za-z0-9._:@/-]{0,199}\Z")

# Earlier defaults. Any save wrote them to settings.json, so in an older version they are migrated once without overriding later user choices.
_OLD_EXTRACT_DEFAULTS = ["profile", "findings", "cited", "paper_rqs", "approaches", "limitations"]
_V2_EXTRACT_DEFAULTS = ["paper_rqs", "findings", "limitations"]

DEFAULT_SETTINGS: dict[str, Any] = {
    "default_model": "",
    "small_model": "",
    "verifier_model": "",
    "second_reader_model": "",
    "vision_model": "",
    "embed_model": "",
    "embed_query_prefix": "",
    "embed_doc_prefix": "",
    "search_semantic_weight": 0.5,
    "search_rrf_k": 60,
    "search_candidate_pool": 100,
    "search_default_limit": 10,
    "search_context_paragraphs": True,
    "search_score_floor": False,
    "search_min_cosine": 0.2,
    "search_near_margin": 0.15,
    "search_auto_embed_max": 32,
    "auto_name_on_upload": True,
    "auto_name_inspect_more": False,
    "describe_figures_on_upload": False,
    "extract_on_add": False,
    "verify_after_read": True,
    "todo_upcoming_days": 4,
    "extract_defaults": ["paper_rqs", "findings", "limitations", "critique"],
    "custom_claim_types": [],
}


def _env_bool(name: str, default: bool) -> bool:
    raw = (os.environ.get(name) or "").strip().lower()
    if raw in ("1", "true", "yes", "on"):
        return True
    if raw in ("0", "false", "no", "off"):
        return False
    return default


def _default_settings_copy() -> dict[str, Any]:
    return {
        **DEFAULT_SETTINGS,
        "auto_name_on_upload": _env_bool("LITKIT_AUTO_NAME_ON_UPLOAD", bool(DEFAULT_SETTINGS["auto_name_on_upload"])),
        "extract_on_add": _env_bool("LITKIT_EXTRACT_ON_ADD", bool(DEFAULT_SETTINGS["extract_on_add"])),
        "extract_defaults": list(DEFAULT_SETTINGS["extract_defaults"]),
        "custom_claim_types": [dict(c) for c in DEFAULT_SETTINGS["custom_claim_types"]],
    }


def validate_custom_claim_types(value: Any) -> list[dict[str, str]]:
    """Validate and normalize workspace custom claim type definitions."""
    if not isinstance(value, list):
        raise ValueError("custom_claim_types must be a list of objects")
    if len(value) > 25:
        raise ValueError("custom_claim_types cannot exceed 25 items")
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for idx, entry in enumerate(value):
        if not isinstance(entry, dict):
            raise ValueError(f"custom_claim_types[{idx}] must be an object")
        extra = sorted(set(entry) - {"slug", "label", "description"})
        if extra:
            raise ValueError(f"custom_claim_types[{idx}] has unexpected key(s): {', '.join(extra)}")
        raw_slug = entry.get("slug")
        if not isinstance(raw_slug, str):
            raise ValueError(f"custom_claim_types[{idx}].slug must be a string")
        slug = raw_slug.strip().lower()
        if not CUSTOM_CLAIM_TYPE_SLUG_RE.fullmatch(slug):
            raise ValueError(
                f"invalid custom claim type slug {raw_slug!r}: use 1-40 lowercase ASCII letters, digits, and hyphens"
            )
        if slug in RESERVED_CLAIM_TYPE_SLUGS:
            raise ValueError(f"custom claim type slug {slug!r} collides with a built-in key")
        if slug in seen:
            raise ValueError(f"duplicate custom claim type slug: {slug!r}")
        raw_label = entry.get("label")
        if not isinstance(raw_label, str):
            raise ValueError(f"custom_claim_types[{idx}].label must be a string")
        label = raw_label.strip()
        if not label or len(label) > 48:
            raise ValueError(f"custom claim type {slug!r} label must be 1-48 characters")
        raw_desc = entry.get("description", "")
        if raw_desc is None:
            raw_desc = ""
        if not isinstance(raw_desc, str):
            raise ValueError(f"custom_claim_types[{idx}].description must be a string")
        desc = raw_desc.strip()
        if len(desc) > 240:
            raise ValueError(f"custom claim type {slug!r} description must be at most 240 characters")
        seen.add(slug)
        out.append({"slug": slug, "label": label, "description": desc})
    return out


def _validate_setting_value(key: str, value: Any) -> Any:
    if key in _MODEL_SETTING_KEYS:
        if value is None:
            return ""
        if not isinstance(value, str):
            raise ValueError(f"{key} must be a string")
        clean = value.strip()
        if not clean:
            return ""
        return parse_model_spec(clean) or ""
    if key == "embed_model":
        if value is None:
            return ""
        if not isinstance(value, str):
            raise ValueError("embed_model must be a string")
        clean = value.strip()
        if not clean:
            return ""
        if ".." in clean or not _EMBED_MODEL_RE.fullmatch(clean):
            raise ValueError(f"bad embed_model {clean!r}")
        if emb_client.settings().provider == "ollama" and emb_client._is_remote_ollama_model(clean):
            raise ValueError(f"cloud or remote-registry Ollama embedding model not allowed: {clean!r}")
        return clean
    if key in ("embed_query_prefix", "embed_doc_prefix"):
        if value is None:
            return ""
        if not isinstance(value, str):
            raise ValueError(f"{key} must be a string")
        clean = value.replace("\r", "")
        if len(clean) > 500 or any(ord(c) < 32 and c not in ("\n", "\t") for c in clean) or "\x7f" in clean:
            raise ValueError(f"{key} must be at most 500 printable characters")
        return clean
    if key in _BOOL_SETTING_KEYS:
        if not isinstance(value, bool):
            raise ValueError(f"{key} must be a boolean")
        return value
    if key in _INT_SETTING_BOUNDS:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError(f"{key} must be an integer")
        lo, hi = _INT_SETTING_BOUNDS[key]
        if not (lo <= value <= hi):
            raise ValueError(f"{key} must be between {lo} and {hi}")
        return value
    if key in _FLOAT_SETTING_BOUNDS:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(f"{key} must be a number")
        fval = float(value)
        lo, hi = _FLOAT_SETTING_BOUNDS[key]
        if not math.isfinite(fval) or not (lo <= fval <= hi):
            raise ValueError(f"{key} must be between {lo} and {hi}")
        return round(fval, 4)
    if key == "extract_defaults":
        if not isinstance(value, list):
            raise ValueError("extract_defaults must be a list of strings")
        if len(value) > 40:
            raise ValueError("extract_defaults cannot exceed 40 items")
        out: list[str] = []
        seen: set[str] = set()
        for item in value:
            if not isinstance(item, str):
                raise ValueError("extract_defaults entries must be strings")
            tok = item.strip().lower()
            tok = {"appraisal": "critique", "approaches": "methods", "future-work": "future_work"}.get(tok, tok)
            if tok.startswith("custom:"):
                cslug = tok[7:]
                if not CUSTOM_CLAIM_TYPE_SLUG_RE.fullmatch(cslug):
                    raise ValueError(f"invalid extract_defaults entry: {item!r}")
            elif not tok or tok not in _EXTRACT_DEFAULTS_ALLOWLIST:
                raise ValueError(f"invalid extract_defaults entry: {item!r}")
            if tok not in seen:
                seen.add(tok)
                out.append(tok)
        return out
    if key == "custom_claim_types":
        return validate_custom_claim_types(value)
    raise ValueError(f"unknown setting: {key!r}")


def slugify(text: str, max_len: int = 50) -> str:
    """ASCII lowercase hyphenated slug."""
    asc = unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode("ascii")
    s = re.sub(r"[^a-z0-9]+", "-", asc.lower()).strip("-")
    return (s[:max_len].strip("-") or "untitled")


def valid_slug(slug: str, what: str = "slug") -> str:
    s = str(slug or "").strip()
    if not SLUG_RE.match(s):
        raise ValueError(f"invalid {what} {slug!r}: use lowercase letters, digits, and hyphens")
    return s


def safe_child(base: Path, rel: str | Path) -> Path:
    """Resolve `rel` strictly inside `base`, refusing symlinks and path traversal."""
    base_real = base.resolve()
    p = Path(rel)
    if p.is_absolute() or not p.parts or ".." in p.parts:
        raise ValueError(f"unsafe relative path: {rel!r}")
    cur = base_real
    for part in p.parts:
        if not part or part in (".", "..") or part.startswith(".") or any(ord(c) < 32 or ord(c) == 127 for c in part):
            raise ValueError(f"unsafe path segment {part!r} in {rel!r}")
        cur = cur / part
        if cur.is_symlink():
            raise ValueError(f"refusing symlink in path: {cur}")
    resolved = cur.resolve()
    if resolved == base_real:
        raise ValueError(f"unsafe relative path: {rel!r}")
    try:
        resolved.relative_to(base_real)
    except ValueError as e:
        raise ValueError(f"path escapes base directory: {rel!r}") from e
    return resolved


def escape_prompt_tags(text: str) -> str:
    """Neutralize prompt-framing XML-like tags in untrusted PDF/source text before LLM injection."""
    return PROMPT_TAG_RE.sub(r"&lt;\1&gt;", str(text or ""))


def _unescape_json_strings(text: str) -> str:
    def repl(m: re.Match[str]) -> str:
        tok = m.group(1)
        if tok.startswith("u"):
            return chr(int(tok[1:], 16))
        return _UNJSON.get(tok, tok)
    return JSON_ESC.sub(repl, text)


def refuse_remote(payload: Any, where: str = "argument") -> None:
    """Reject agent inputs containing auto-loading GFM/HTML/MathJax/Mermaid remote embeds (incl. nested JSON escapes)."""
    if isinstance(payload, str):
        cur = payload
        for _ in range(4):
            hits = grounding.remote_embeds(cur)
            if hits:
                line, excerpt = hits[0]
                raise ValueError(f"remote embed refused in {where} (line {line}: {excerpt!r})")
            nxt = _unescape_json_strings(cur)
            if nxt == cur:
                break
            cur = nxt
    elif isinstance(payload, dict):
        for k, v in payload.items():
            refuse_remote(k, f"{where}.<key>")
            refuse_remote(v, f"{where}.{k}")
    elif isinstance(payload, (list, tuple)):
        for i, item in enumerate(payload):
            refuse_remote(item, f"{where}[{i}]")


_SLUG_TABLES = frozenset({
    "sources",
    "reviews",
    "codebooks",
    "notes",
    "synth_projects",
    "clusters",
    "visualizations",
    "rubrics",
})


def unique_slug(
    conn: Any,
    table: str,
    base: str,
    *,
    id_prefix: str | None = None,
    reserved: Iterable[str] = (),
    max_len: int | None = None,
    max_prefix: int = 44,
    preserve_initial: bool = False,
    dynamic_suffix_fit: bool = False,
    fallback: str = "item",
    extra_where: str = "",
    extra_params: tuple[Any, ...] = (),
) -> str:
    """Return a unique slug in `table`, suffixing -2, -3, ... on collision or reserved names."""
    if table not in _SLUG_TABLES:
        raise ValueError(f"unsupported slug table: {table!r}")
    reserved_set = {str(r).strip().lower() for r in reserved if str(r).strip()}
    slug_max = max_len if max_len is not None else max(50, max_prefix + 6)
    raw = str(base or "").strip()
    if preserve_initial:
        slug = raw or fallback
    else:
        slug = slugify(raw, max_len=slug_max) if raw else fallback
        if not slug:
            slug = fallback
    ew = extra_where.strip()
    if ew.upper().startswith("AND "):
        ew = ew[4:].strip()
    extra_sql = f" AND ({ew})" if ew else ""
    if id_prefix is not None:
        query = f'SELECT 1 FROM "{table}" WHERE (slug = ? OR id = ?){extra_sql}'
    else:
        query = f'SELECT 1 FROM "{table}" WHERE slug = ?{extra_sql}'
    n = 2
    while True:
        if slug.lower() not in reserved_set:
            params: tuple[Any, ...] = (
                (slug, short_id(id_prefix, slug), *extra_params)
                if id_prefix is not None
                else (slug, *extra_params)
            )
            if conn.execute(query, params).fetchone() is None:
                return slug
        suffix = f"-{n}"
        if dynamic_suffix_fit:
            prefix_len = max(1, slug_max - len(suffix))
        else:
            prefix_len = max(1, min(max_prefix, slug_max - len(suffix)))
        prefix = slugify(raw, max_len=prefix_len) if raw else fallback
        if not prefix:
            prefix = fallback
        slug = f"{prefix}{suffix}"
        n += 1


def atomic_write_bytes(path: Path, data: bytes, *, mode: int = 0o600) -> None:
    """Atomically write `data` to `path` via a symlink-safe sibling temp file, fsync, and os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{secrets.token_hex(8)}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(tmp), flags, mode)
    try:
        fh = os.fdopen(fd, "wb")
    except BaseException:
        os.close(fd)
        tmp.unlink(missing_ok=True)
        raise
    try:
        with fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def dump_json(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, allow_nan=False)


class Workspace:
    """Single entry point owning .litkit/litkit.db, immutable sources/, inbox/, and exports/."""

    def __init__(self, root: str | Path, *, memory: bool = False) -> None:
        self.root = Path(root).resolve()
        self.litkit_dir = self.root / ".litkit"
        self.sources_dir = self.root / "sources"
        self.papers_dir = self.sources_dir / "papers"
        self.manuscripts_dir = self.sources_dir / "manuscripts"
        self.inbox_dir = self.root / "inbox"
        self.exports_dir = self.root / "exports"
        for d in (self.litkit_dir, self.sources_dir, self.papers_dir, self.manuscripts_dir, self.inbox_dir, self.exports_dir):
            if d.is_symlink():
                raise ValueError(f"workspace directory cannot be a symlink: {d}")
            d.mkdir(parents=True, exist_ok=True)
            resolved = d.resolve()
            if not resolved.is_relative_to(self.root):
                raise ValueError(f"workspace directory escapes root: {d}")
        self.db_path = Path(":memory:") if memory else self.litkit_dir / "litkit.db"
        self.db = Database(self.db_path)
        self.embeddings = EmbeddingStore(self.db)
        self._settings_lock = threading.Lock()
        self.on_source_added: Callable[[str], None] | None = None

    def settings_path(self) -> Path:
        return self.litkit_dir / "settings.json"

    def get_settings(self) -> dict[str, Any]:
        """Load persisted workspace settings from .litkit/settings.json merged with defaults."""
        with self._settings_lock:
            return self._load_settings()

    def _load_settings(self) -> dict[str, Any]:
        merged = _default_settings_copy()
        path = self.settings_path()
        if path.is_file() and not path.is_symlink():
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                raw = {}
            if isinstance(raw, dict):
                raw_ver = raw.get("version")
                ver = raw_ver if isinstance(raw_ver, int) and not isinstance(raw_ver, bool) else 0
                if "version" not in raw and raw.get("extract_defaults") == _OLD_EXTRACT_DEFAULTS:
                    del raw["extract_defaults"]
                elif ver < 3 and raw.get("extract_defaults") == _V2_EXTRACT_DEFAULTS:
                    raw["extract_defaults"] = list(DEFAULT_SETTINGS["extract_defaults"])
                raw_ed = raw.get("extract_defaults")
                if isinstance(raw_ed, list) and any(isinstance(x, str) and x.strip().lower() == "models" for x in raw_ed):
                    stripped = [x for x in raw_ed if not (isinstance(x, str) and x.strip().lower() == "models")]
                    raw["extract_defaults"] = stripped or list(DEFAULT_SETTINGS["extract_defaults"])
                for k, v in raw.items():
                    if k in DEFAULT_SETTINGS:
                        try:
                            merged[k] = _validate_setting_value(k, v)
                        except ValueError:
                            pass
        return merged

    def update_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        """Validate and atomically persist workspace settings into .litkit/settings.json (mode 0600)."""
        if not isinstance(patch, dict):
            raise ValueError("settings patch must be a JSON object")
        unknown = sorted(set(patch) - set(DEFAULT_SETTINGS))
        if unknown:
            raise ValueError(f"unknown setting(s): {', '.join(unknown)}")
        validated = {k: _validate_setting_value(k, v) for k, v in patch.items()}

        path = self.settings_path()
        with self._settings_lock:
            cur = self._load_settings()
            cur.update(validated)
            if "custom_claim_types" in validated:
                active_slugs = {t["slug"] for t in cur["custom_claim_types"]}
                pruned = [
                    tok for tok in cur["extract_defaults"]
                    if not tok.startswith("custom:") or tok[7:] in active_slugs
                ]
                cur["extract_defaults"] = pruned or list(DEFAULT_SETTINGS["extract_defaults"])
            payload = (json.dumps({**cur, "version": 3}, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")
            atomic_write_bytes(path, payload, mode=0o600)
        return cur

    def source_dir(self, source_id: str, kind: str) -> Path:
        base = self.manuscripts_dir if kind == "manuscript" else self.papers_dir
        return safe_child(base, source_id)

    def close(self) -> None:
        self.db.close()

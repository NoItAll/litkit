"""Extensible export registry, ZIP-slip path validation, final-document GFM sanitization, and CSV safety."""
from __future__ import annotations

import io
import re
import unicodedata
import zipfile
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

from .. import grounding
from ..services.workspace import Workspace

MAX_BUNDLE_FILES = 100_000
MAX_BUNDLE_BYTES = 200 * 1024 * 1024
_CSV_DANGER = ("=", "+", "-", "@", "|", "\t", "\r", "\n")
_FILENAME_SAFE = re.compile(r"[^a-zA-Z0-9._-]+")


def csv_cell(val: Any) -> str:
    """Formula-safe CSV cell value (prefixes ' when raw or stripped text starts with formula characters)."""
    s = "" if val is None else str(val)
    if not s:
        return s
    if s[0] in _CSV_DANGER:
        return "'" + s
    idx = 0
    while idx < len(s) and (s[idx].isspace() or unicodedata.category(s[idx]) in ("Cc", "Cf")):
        idx += 1
    if idx < len(s) and s[idx] in _CSV_DANGER:
        return "'" + s
    return s


def safe_download_filename(name: str, fallback: str = "export.md") -> str:
    """Sanitize Content-Disposition attachment filename to [a-zA-Z0-9._-]+."""
    clean = _FILENAME_SAFE.sub("-", str(name or "").strip()).strip(".-")
    return clean[:120] or fallback


def validate_rel_path(rel: str) -> str:
    """Validate an export member path against ZIP-slip, absolute paths, dot-segments, and control chars."""
    raw = str(rel or "")
    if not raw or raw.startswith("/") or "\\" in raw or ":" in raw or any(ord(c) < 32 for c in raw):
        raise ValueError(f"unsafe export path: {rel!r}")
    p = PurePosixPath(raw)
    if p.is_absolute() or not p.parts:
        raise ValueError(f"unsafe export path: {rel!r}")
    for part in p.parts:
        if not part or part in (".", "..") or part.startswith("."):
            raise ValueError(f"unsafe export path segment {part!r} in {rel!r}")
    return str(p)


@dataclass
class ExportBundle:
    """Validated collection of relative-path -> bytes files ready for single download, ZIP, or disk write."""

    files: dict[str, bytes] = field(default_factory=dict)
    max_files: int | None = MAX_BUNDLE_FILES
    _seen_lower: set[str] = field(default_factory=set, repr=False)
    _total_bytes: int = field(default=0, repr=False)

    def add_text(self, rel_path: str, text: str, *, sanitize_md: bool | None = None) -> None:
        norm_path = validate_rel_path(rel_path)
        do_san = norm_path.lower().endswith(".md") if sanitize_md is None else sanitize_md
        content = grounding.sanitize_gfm(text) if do_san else text
        if do_san and grounding.remote_embeds(content):
            raise ValueError(f"sanitized markdown still contains remote embeds: {norm_path!r}")
        self.add_bytes(norm_path, content.encode("utf-8"))

    def add_bytes(self, rel_path: str, data: bytes) -> None:
        norm_path = validate_rel_path(rel_path)
        low = norm_path.lower()
        if low in self._seen_lower and norm_path not in self.files:
            raise ValueError(f"case-colliding export path: {norm_path!r}")
        if self.max_files is not None and len(self.files) >= self.max_files and norm_path not in self.files:
            raise ValueError(f"export exceeds max file count ({self.max_files})")
        new_total = self._total_bytes - len(self.files.get(norm_path, b"")) + len(data)
        if new_total > MAX_BUNDLE_BYTES:
            raise ValueError(f"export exceeds max byte size ({MAX_BUNDLE_BYTES})")
        self.files[norm_path] = data
        self._seen_lower.add(low)
        self._total_bytes = new_total

    def to_zip_bytes(self) -> bytes:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for rel in sorted(self.files):
                validate_rel_path(rel)
                zf.writestr(rel, self.files[rel])
        return buf.getvalue()

    def write_to_dir(self, dest_dir: str | Path) -> list[Path]:
        base = Path(dest_dir).resolve()
        base.mkdir(parents=True, exist_ok=True)
        written: list[Path] = []
        for rel, data in sorted(self.files.items()):
            norm = validate_rel_path(rel)
            cur = base
            for part in PurePosixPath(norm).parts[:-1]:
                cur = cur / part
                if cur.is_symlink():
                    raise ValueError(f"refusing symlink directory in export target: {cur}")
                cur.mkdir(exist_ok=True)
            out = cur / PurePosixPath(norm).name
            if out.is_symlink():
                raise ValueError(f"refusing symlink file in export target: {out}")
            out.write_bytes(data)
            written.append(out)
        return written


ExporterFn = Callable[..., ExportBundle]
_REGISTRY: dict[str, ExporterFn] = {}


def register_exporter(kind: str, fn: ExporterFn) -> None:
    _REGISTRY[kind] = fn


def supported_kinds() -> list[str]:
    return sorted(_REGISTRY)


def export_artifact(ws: Workspace, kind: str, entity_id: str | None = None, **opts: Any) -> ExportBundle:
    if kind not in _REGISTRY:
        raise ValueError(f"unsupported export kind {kind!r}; supported: {', '.join(supported_kinds())}")
    return _REGISTRY[kind](ws, entity_id, **opts)

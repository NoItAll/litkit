"""Extensible export registry, ZIP-slip path validation, final-document GFM sanitization, and CSV safety."""
from __future__ import annotations

import csv
import errno
import io
import os
import re
import unicodedata
import zipfile
from collections.abc import Callable, Iterable, Sequence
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
    """Sanitize Content-Disposition attachment filename to [a-zA-Z0-9._-]+, preserving extension on truncation."""
    clean = _FILENAME_SAFE.sub("-", str(name or "").strip()).strip(".-")
    if not clean:
        return fallback
    if len(clean) <= 120:
        return clean
    stem, dot, ext = clean.rpartition(".")
    if dot and stem and 1 <= len(ext) <= 19 and ext.isalnum():
        suffix = f".{ext}"
        kept_stem = stem[: 120 - len(suffix)].rstrip(".-")
        if kept_stem:
            return f"{kept_stem}{suffix}"
    return clean[:120].rstrip(".-") or fallback


def _is_os_root_symlink(p: Path, target: Path) -> bool:
    """Allow top-level macOS root aliases (/var, /tmp -> /private/*) only when traversed as ancestors."""
    return (
        p != target
        and len(p.parts) == 2
        and p.parts[0] == "/"
        and p.parts[1] in ("var", "tmp")
        and p.resolve() == Path("/private") / p.parts[1]
    )


def _reject_symlink_path(path: Path) -> None:
    """Refuse symlink target or symlinked parent components across raw and lexically normalized paths."""
    for candidate in (path, Path(os.path.normpath(str(path)))):
        if candidate.is_symlink():
            raise ValueError(f"refusing symlink path: {candidate}")
        parts = candidate.parts
        if not parts:
            continue
        cur = Path(parts[0])
        if cur.is_symlink() and not _is_os_root_symlink(cur, candidate):
            raise ValueError(f"refusing symlink component in path: {cur}")
        for part in parts[1:]:
            cur = cur / part
            if cur.is_symlink() and not _is_os_root_symlink(cur, candidate):
                raise ValueError(f"refusing symlink component in path: {cur}")


def _mkdir_nofollow(directory: Path) -> None:
    """Create missing directories component-by-component without crossing symlinks."""
    _reject_symlink_path(directory)
    missing: list[Path] = []
    cur = directory
    while not cur.exists():
        if cur.is_symlink():
            raise ValueError(f"refusing symlink directory: {cur}")
        missing.append(cur)
        if cur.parent == cur:
            break
        cur = cur.parent
    for d in reversed(missing):
        if d.is_symlink():
            raise ValueError(f"refusing symlink directory: {d}")
        d.mkdir(exist_ok=True)
        if d.is_symlink():
            raise ValueError(f"refusing symlink directory: {d}")


def validate_rel_path(rel: str) -> str:
    """Validate an export member path against ZIP-slip, absolute paths, dot-segments, and control chars."""
    raw = str(rel or "")
    if not raw or raw.startswith("/") or "\\" in raw or ":" in raw or any(ord(c) < 32 or ord(c) == 127 for c in raw):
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

    def add_csv(self, rel_path: str, headers: Sequence[Any], rows: Iterable[Sequence[Any]]) -> None:
        """Write a formula-safe CSV member applying `csv_cell` consistently to headers and every row."""
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow([csv_cell(h) for h in headers])
        for row in rows:
            writer.writerow([csv_cell(c) for c in row])
        self.add_text(rel_path, buf.getvalue(), sanitize_md=False)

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
        dest = Path(dest_dir)
        _mkdir_nofollow(dest)
        base = dest.resolve()
        written: list[Path] = []
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
        for rel, data in sorted(self.files.items()):
            norm = validate_rel_path(rel)
            cur = base
            for part in PurePosixPath(norm).parts[:-1]:
                cur = cur / part
                if cur.is_symlink():
                    raise ValueError(f"refusing symlink directory in export target: {cur}")
                cur.mkdir(exist_ok=True)
                if cur.is_symlink() or not cur.resolve().is_relative_to(base):
                    raise ValueError(f"refusing symlink directory in export target: {cur}")
            out = cur / PurePosixPath(norm).name
            if out.is_symlink() or not out.resolve().is_relative_to(base):
                raise ValueError(f"refusing symlink file in export target: {out}")
            try:
                fd = os.open(out, flags, 0o644)
            except OSError as exc:
                if exc.errno == errno.ELOOP:
                    raise ValueError(f"refusing symlink file in export target: {out}") from exc
                raise
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            written.append(out)
        return written


ExporterFn = Callable[..., ExportBundle]
_REGISTRY: dict[str, ExporterFn] = {}


def register_exporter(kind: str, fn: ExporterFn) -> None:
    _REGISTRY[kind] = fn


def supported_kinds() -> list[str]:
    return sorted(_REGISTRY)


def pick_bundle_file(bundle: ExportBundle, ext: str, *, kind: str = "") -> str:
    """Pick the primary member of `bundle` matching `ext` (with or without leading '.'), preferring top-level files."""
    clean = str(ext or "").strip().lower().lstrip(".")
    suffix = f".{clean}" if clean else ""
    if not suffix:
        raise ValueError(f"unsupported export format {clean!r}" + (f" for {kind}" if kind else ""))
    pick = next(
        (k for k in bundle.files if "/" not in k and k.lower().endswith(suffix)),
        None,
    ) or next(
        (k for k in bundle.files if k.lower().endswith(suffix)),
        None,
    )
    if pick is None:
        raise ValueError(f"unsupported export format {clean!r}" + (f" for {kind}" if kind else ""))
    return pick


def export_artifact(ws: Workspace, kind: str, entity_id: str | None = None, **opts: Any) -> ExportBundle:
    if kind not in _REGISTRY:
        raise ValueError(f"unsupported export kind {kind!r}; supported: {', '.join(supported_kinds())}")
    return _REGISTRY[kind](ws, entity_id, **opts)

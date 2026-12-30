#!/usr/bin/env python3
"""Stdlib-only OpenCode v2 overlay config builder for bin/opencode-litkit.

Builds an ephemeral 0700 OPENCODE_CONFIG_DIR that:
  - symlinks all non-litkit files/dirs from the kit/user's OpenCode config dir
    (plugins/, plugin/, package.json, node_modules/, themes/, tui.json, etc.)
  - symlinks litkit's :ro AGENTS.md, agents/, commands/, skills/
  - writes a single merged opencode.json (0600) with the kit/user config as base
    and litkit's policies, permissions, mcp, update, share, and agents authoritative on top,
    stripping only bridge-secret {env:...} references.

Subcommand:
  overlay <pre_cfg_dir> <litkit_cfg_dir> [overlay_dir]   Build overlay dir and print its path
  prepare <pre_cfg_dir> <litkit_cfg_dir>                Build an overlay for a server launched by sbx
"""
from __future__ import annotations

import copy
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path

TOKEN_RE = re.compile(r'"(?:\\.|[^"\\])*"|//[^\n]*|/\*[\s\S]*?\*/')
COMMA_RE = re.compile(r'("(?:\\.|[^"\\])*")|,\s*(?=[}\]])')
ENV_REF_RE = re.compile(r"\{env:([A-Za-z_][A-Za-z0-9_]*)\}")
_BLOCKED_ENV_REFS = frozenset({"OPENCODE_SERVER_PASSWORD", "LITKIT_AGENT_TOKEN", "LITKIT_AGENT_PASSWORD"})
_CONFIG_FILENAMES = ("config.json", "config.jsonc", "opencode.json", "opencode.jsonc")
_LITKIT_ASSETS = ("AGENTS.md", "agents", "commands", "skills")
_RESERVED_NAMES = frozenset({
    *_CONFIG_FILENAMES,
    *_LITKIT_ASSETS,
    "agent", "command", "skill", "tools", "tool",
})
_LITKIT_OWNED_KEYS = frozenset({
    "policies", "permissions", "permission", "mcp",
    "agents", "agent", "command", "commands", "instructions", "skills", "tools",
    "update", "autoupdate", "share",
})
LOCAL_OLLAMA_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "host.docker.internal"})
_MAX_CFG_BYTES = 2 * 1024 * 1024
_OVERLAY_DIR_RE = re.compile(r"opencode-cfg-([0-9]+)")


def _warn(msg: str) -> None:
    clean = " ".join(msg.splitlines()).strip()
    sys.stderr.write(f"opencode-litkit: warning: {clean}\n")


def _expand_path(raw: str, env_map: dict[str, str]) -> Path:
    home = env_map.get("HOME") or ""
    if home and (raw == "~" or raw.startswith("~/")):
        return Path(home + raw[1:])
    return Path(os.path.expanduser(raw))


def _is_excluded(resolved: str, exclude_reals: set[str]) -> bool:
    return any(resolved == ex or resolved.startswith(ex + os.sep) for ex in exclude_reals)


def load_jsonc(raw: str):
    cleaned = TOKEN_RE.sub(lambda m: m.group(0) if m.group(0).startswith('"') else "", raw)
    cleaned = COMMA_RE.sub(lambda m: m.group(1) if m.group(1) is not None else "", cleaned)
    data = json.loads(cleaned)
    return data if isinstance(data, dict) else None


def deep_merge(dst: dict, src: dict) -> dict:
    for k, v in src.items():
        if isinstance(v, dict) and isinstance(dst.get(k), dict):
            deep_merge(dst[k], v)
        else:
            dst[k] = v
    return dst


def _has_blocked_env_ref(val: object) -> bool:
    return isinstance(val, str) and any(m.group(1) in _BLOCKED_ENV_REFS for m in ENV_REF_RE.finditer(val))


def _strip_blocked_env_refs(obj: object) -> object:
    if isinstance(obj, dict):
        return {
            k: _strip_blocked_env_refs(v)
            for k, v in obj.items()
            if not _has_blocked_env_ref(k) and not _has_blocked_env_ref(v)
        }
    if isinstance(obj, list):
        return [_strip_blocked_env_refs(v) for v in obj if not _has_blocked_env_ref(v)]
    return obj


def _xdg_config_dirs(env_map: dict[str, str]) -> list[str]:
    raw = env_map.get("XDG_CONFIG_DIRS") or "/etc/xdg"
    return [d for d in raw.split(":") if d and os.path.isabs(d)]


def _xdg_config_home(env_map: dict[str, str]) -> str:
    raw = env_map.get("XDG_CONFIG_HOME") or ""
    if raw and os.path.isabs(raw):
        return raw
    home = env_map.get("HOME") or ""
    return str(Path(home) / ".config") if home else ""


def _config_paths(env_map: dict[str, str], pre_cfg_dir: str, exclude_reals: set[str]) -> list[Path]:
    paths: list[Path] = []
    for base in (*reversed(_xdg_config_dirs(env_map)), "/etc", "/usr/local/etc"):
        for fn in _CONFIG_FILENAMES:
            paths.append(Path(base) / "opencode" / fn)
    cfg_home = _xdg_config_home(env_map)
    if cfg_home:
        for fn in _CONFIG_FILENAMES:
            paths.append(Path(cfg_home) / "opencode" / fn)
    home = env_map.get("HOME") or ""
    if home:
        for fn in _CONFIG_FILENAMES:
            paths.append(Path(home) / ".opencode" / fn)
    if pre_cfg_dir:
        pre_path = _expand_path(pre_cfg_dir, env_map)
        try:
            if not _is_excluded(str(pre_path.resolve()), exclude_reals):
                for fn in _CONFIG_FILENAMES:
                    paths.append(pre_path / fn)
        except OSError:
            pass
    if oc_cfg := (env_map.get("OPENCODE_CONFIG") or "").strip():
        paths.append(_expand_path(oc_cfg, env_map))
    return paths


def _kit_cfg_dirs(env_map: dict[str, str], pre_cfg_dir: str, exclude_reals: set[str]) -> list[Path]:
    cands: list[Path] = []
    for base in (*reversed(_xdg_config_dirs(env_map)), "/etc", "/usr/local/etc"):
        cands.append(Path(base) / "opencode")
    cfg_home = _xdg_config_home(env_map)
    if cfg_home:
        cands.append(Path(cfg_home) / "opencode")
    home = env_map.get("HOME") or ""
    if home:
        cands.append(Path(home) / ".opencode")
    if pre_cfg_dir:
        cands.append(_expand_path(pre_cfg_dir, env_map))
    resolved_cands: list[tuple[str, Path]] = []
    for p in cands:
        try:
            if p.is_dir():
                rp = str(p.resolve())
                if not _is_excluded(rp, exclude_reals):
                    resolved_cands.append((rp, p))
        except OSError:
            continue
    seen: set[str] = set()
    dirs: list[Path] = []
    for rp, p in reversed(resolved_cands):
        if rp not in seen:
            seen.add(rp)
            dirs.append(p)
    dirs.reverse()
    return dirs


def _in_sandbox() -> bool:
    return bool(
        os.environ.get("SANDBOX_NAME")
        or os.environ.get("IS_SANDBOX")
        or os.environ.get("SANDBOX_ID")
        or "host.docker.internal" in (os.environ.get("LITKIT_MCP_URL") or "").lower()
        or os.path.isdir("/opt/litkit")
    )


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RuntimeError("redirect refused")


def _discover_local_ollama(merged: dict) -> None:
    if (os.environ.get("LITKIT_NO_OLLAMA") or "").strip() == "1":
        return
    raw_disabled = merged.get("disabled_providers")
    disabled = (
        {p.strip().lower() for p in raw_disabled if isinstance(p, str)}
        if isinstance(raw_disabled, list)
        else set()
    )
    if "ollama" in disabled:
        return
    enabled = merged.get("enabled_providers")
    if isinstance(enabled, list) and "ollama" not in {p.strip().lower() for p in enabled if isinstance(p, str)}:
        return
    for pkey in ("providers", "provider"):
        provs = merged.get(pkey)
        if isinstance(provs, dict) and any(isinstance(k, str) and k.strip().lower() == "ollama" for k in provs):
            return
    raw_url = (os.environ.get("LITKIT_OLLAMA_URL") or "").strip()
    cands: list[str] = []
    if raw_url:
        try:
            sp = urllib.parse.urlsplit(raw_url)
            if (
                sp.scheme in ("http", "https")
                and (sp.hostname or "").lower() in LOCAL_OLLAMA_HOSTS
                and sp.username is None
                and sp.password is None
                and sp.path in ("", "/")
                and not sp.query
                and not sp.fragment
                and "?" not in raw_url
                and "#" not in raw_url
            ):
                cands.append(raw_url.rstrip("/"))
        except ValueError:
            return
    elif _in_sandbox():
        cands = ["http://host.docker.internal:11434", "http://127.0.0.1:11434"]
    else:
        cands = ["http://127.0.0.1:11434"]
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    for base in cands:
        try:
            req = urllib.request.Request(f"{base}/api/tags", headers={"Accept": "application/json"}, method="GET")
            with opener.open(req, timeout=2) as resp:
                raw = resp.read(_MAX_CFG_BYTES + 1)
            if len(raw) > _MAX_CFG_BYTES:
                _warn(f"ignoring Ollama {base}/api/tags: response exceeds 2 MiB size limit")
                continue
            data = json.loads(raw.decode("utf-8", "replace"))
            items = data.get("models") if isinstance(data, dict) else None
            if not isinstance(items, list):
                continue
            models = {}
            show_deadline = time.monotonic() + 3.0
            show_cap = 512 * 1024
            for item in items:
                if not isinstance(item, dict):
                    continue
                mid = str(item.get("name") or item.get("model") or "").strip()
                if mid and len(mid) <= 200 and not any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in mid):
                    caps: dict = {"tools": True}
                    remaining = show_deadline - time.monotonic()
                    if remaining > 0.05:
                        try:
                            show_body = json.dumps({"name": mid}, ensure_ascii=True).encode("utf-8")
                            show_req = urllib.request.Request(
                                f"{base}/api/show",
                                data=show_body,
                                headers={"Content-Type": "application/json", "Accept": "application/json"},
                                method="POST",
                            )
                            with opener.open(show_req, timeout=min(1.0, remaining)) as sresp:
                                sraw = sresp.read(show_cap + 1)
                            if len(sraw) <= show_cap:
                                sdata = json.loads(sraw.decode("utf-8", "replace"))
                                scaps = sdata.get("capabilities") if isinstance(sdata, dict) else None
                                if isinstance(scaps, list) and any(
                                    isinstance(c, str) and c.strip().lower() == "vision" for c in scaps
                                ):
                                    caps["input"] = {"text": True, "image": True}
                                    caps["attachment"] = True
                        except Exception:
                            pass
                    models[mid] = {"name": mid, "capabilities": caps}
            if models:
                has_plural = isinstance(merged.get("providers"), dict) and bool(merged["providers"])
                pkey = "provider" if isinstance(merged.get("provider"), dict) and not has_plural else "providers"
                target = merged.get(pkey)
                if not isinstance(target, dict):
                    target = {}
                    merged[pkey] = target
                target["ollama"] = {
                    "package": "aisdk:@ai-sdk/openai-compatible",
                    "settings": {"baseURL": f"{base}/v1"},
                    "models": models,
                }
                return
        except Exception:
            continue


def _atomic_symlink(target: Path, dst: Path) -> None:
    if not dst.is_symlink() and dst.is_dir():
        raise RuntimeError(f"cannot replace existing directory with symlink: {dst}")
    resolved = target.resolve()
    tmp = dst.parent / f".{dst.name}.{os.getpid()}.tmp"
    try:
        tmp.unlink()
    except FileNotFoundError:
        pass
    os.symlink(str(resolved), str(tmp))
    try:
        os.replace(str(tmp), str(dst))
    except IsADirectoryError as exc:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise RuntimeError(f"cannot replace existing directory with symlink: {dst}") from exc
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def _remove_merged_dir(path: Path) -> bool:
    """Recursively remove a merged overlay directory containing only symlinks and nested merged dirs."""
    if path.is_symlink() or not path.is_dir():
        return False
    try:
        children = list(path.iterdir())
    except OSError:
        return False
    for c in children:
        if c.is_symlink():
            continue
        if not c.is_dir() or not _remove_merged_dir(c):
            return False
    for c in children:
        if c.is_symlink():
            try:
                c.unlink()
            except OSError:
                return False
    try:
        path.rmdir()
        return True
    except OSError:
        return False


def _prune_stale_overlays(parent: Path, current_name: str) -> None:
    if parent.is_symlink() or not parent.is_dir():
        return
    try:
        entries = list(parent.iterdir())
    except OSError:
        return
    for entry in entries:
        if entry.name == current_name:
            continue
        m = _OVERLAY_DIR_RE.fullmatch(entry.name)
        if not m:
            continue
        try:
            st = entry.lstat()
        except OSError:
            continue
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
            continue
        try:
            pid = int(m.group(1))
            if pid <= 0:
                continue
            os.kill(pid, 0)
            continue
        except ProcessLookupError:
            pass
        except (OSError, ValueError, OverflowError):
            continue
        try:
            shutil.rmtree(entry)
        except OSError:
            pass


def _atomic_write_json(path: Path, data: dict) -> None:
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        os.chmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=True, separators=(",", ":"))
            fh.write("\n")
        os.replace(tmp_name, str(path))
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _unique_dirs(cands: list[Path]) -> list[Path]:
    resolved_dirs: list[tuple[str, Path]] = []
    for c in cands:
        try:
            if c.is_dir():
                resolved_dirs.append((str(c.resolve()), c))
        except OSError:
            continue
    seen_d: set[str] = set()
    unique: list[Path] = []
    for rp, d in reversed(resolved_dirs):
        if rp not in seen_d:
            seen_d.add(rp)
            unique.append(d)
    unique.reverse()
    return unique


def _sync_merged_dir(dst: Path, dirs: list[Path], exclude_reals: set[str], max_depth: int = 8) -> None:
    """Populate `dst` by merging entries from `dirs` low-to-high, recursing on shared subdirs and keeping dotfiles."""
    child_cands: dict[str, list[Path]] = {}
    for d in dirs:
        try:
            for child in sorted(d.iterdir(), key=lambda e: e.name):
                try:
                    if _is_excluded(str(child.resolve()), exclude_reals):
                        continue
                except OSError:
                    pass
                child_cands.setdefault(child.name, []).append(child)
        except OSError:
            pass
    desired_links: dict[str, Path] = {}
    desired_dirs: dict[str, list[Path]] = {}
    for cname, cands in child_cands.items():
        top = cands[-1]
        if max_depth > 0 and top.is_dir():
            udirs = _unique_dirs(cands)
            if len(udirs) > 1:
                desired_dirs[cname] = udirs
                continue
        desired_links[cname] = top
    if dst.is_symlink():
        dst.unlink()
    dst.mkdir(mode=0o700, exist_ok=True)
    os.chmod(dst, 0o700)
    for existing in list(dst.iterdir()):
        if existing.is_symlink():
            if existing.name not in desired_links:
                try:
                    existing.unlink()
                except OSError:
                    pass
        elif existing.is_dir() and existing.name not in desired_dirs:
            _remove_merged_dir(existing)
    for cname, subdirs in desired_dirs.items():
        _sync_merged_dir(dst / cname, subdirs, exclude_reals, max_depth - 1)
    for cname, ctarget in desired_links.items():
        _atomic_symlink(ctarget, dst / cname)


def _is_macos_tmp_link(p: Path) -> bool:
    if sys.platform != "darwin" or str(p) != "/tmp" or not p.is_symlink():
        return False
    try:
        return str(p.resolve()) == "/private/tmp"
    except OSError:
        return False


def _default_overlay_base() -> Path:
    rt = (os.environ.get("XDG_RUNTIME_DIR") or "").strip()
    if rt and os.path.isabs(rt):
        rt_p = Path(rt)
        if rt_p.is_symlink() and not _is_macos_tmp_link(rt_p):
            raise RuntimeError(f"overlay runtime dir cannot be a symlink: {rt_p}")
        return rt_p.resolve() if _is_macos_tmp_link(rt_p) else rt_p
    home = (os.environ.get("HOME") or "").strip()
    if home and os.path.isabs(home):
        home_p = Path(home)
        if home_p.is_symlink():
            raise RuntimeError(f"HOME cannot be a symlink: {home_p}")
        cache_p = home_p / ".cache"
        if cache_p.is_symlink():
            raise RuntimeError(f"overlay cache path cannot be a symlink: {cache_p}")
        return cache_p
    tmp_root = Path("/private/tmp") if _is_macos_tmp_link(Path("/tmp")) else Path("/tmp")
    tmp_base = tmp_root / f".litkit-cache-{os.getuid()}"
    if tmp_base.is_symlink():
        raise RuntimeError(f"overlay cache path cannot be a symlink: {tmp_base}")
    tmp_base.mkdir(mode=0o700, exist_ok=True)
    tst = tmp_base.lstat()
    if not stat.S_ISDIR(tst.st_mode) or tst.st_uid != os.getuid():
        raise RuntimeError(f"overlay cache path is not owned by current user: {tmp_base}")
    os.chmod(tmp_base, 0o700)
    return tmp_base


def build_overlay(pre_cfg_dir: str, litkit_cfg_dir: str, overlay_dir: str = "", *, managed_server: bool = False) -> Path:
    litkit_dir = Path(litkit_cfg_dir).resolve()
    forbid_reals = {str(litkit_dir)}
    vault_env = (os.environ.get("LITKIT_VAULT") or "").strip()
    if vault_env:
        try:
            forbid_reals.add(str(Path(vault_env).resolve()))
        except OSError:
            pass
    if not overlay_dir:
        base = _default_overlay_base()
        overlay = base / "litkit" / f"opencode-cfg-{os.getppid()}"
    else:
        overlay = Path(overlay_dir)
    if (overlay.parent.is_symlink() and not _is_macos_tmp_link(overlay.parent)) or overlay.is_symlink():
        raise RuntimeError(f"overlay path cannot be a symlink: {overlay}")
    if _is_excluded(str(overlay.resolve()), forbid_reals):
        raise RuntimeError(f"overlay path cannot be inside litkit config or vault: {overlay}")
    if not overlay_dir:
        overlay.parent.mkdir(parents=True, exist_ok=True)
        pst = overlay.parent.lstat()
        if not stat.S_ISDIR(pst.st_mode) or pst.st_uid != os.getuid():
            raise RuntimeError(f"overlay parent is not owned by current user: {overlay.parent}")
        os.chmod(overlay.parent, 0o700)
        if managed_server:
            # The preparer exits before sbx runs the server; a PID-based overlay would be pruned by tui/check.
            overlay = Path(tempfile.mkdtemp(prefix="serve-config-", dir=overlay.parent))
        else:
            _prune_stale_overlays(overlay.parent, overlay.name)
    else:
        overlay.parent.mkdir(parents=True, exist_ok=True)
    overlay.mkdir(parents=True, exist_ok=True)
    ost = overlay.lstat()
    if not stat.S_ISDIR(ost.st_mode) or ost.st_uid != os.getuid():
        raise RuntimeError(f"overlay path is not owned by current user: {overlay}")
    os.chmod(overlay, 0o700)
    overlay_real = str(overlay.resolve())
    if _is_excluded(overlay_real, forbid_reals):
        raise RuntimeError(f"overlay path cannot be inside litkit config or vault: {overlay}")
    exclude_reals = forbid_reals | {overlay_real}

    # 1. Load and merge all kit/user OpenCode configs (trusted, stripping only bridge-secret refs)
    merged: dict = {}
    env_map = dict(os.environ)
    resolved_cfg_paths: list[tuple[str, Path, os.stat_result]] = []
    for p in _config_paths(env_map, pre_cfg_dir, exclude_reals):
        try:
            st = p.stat()
        except (FileNotFoundError, NotADirectoryError):
            continue
        except OSError as exc:
            _warn(f"cannot read {p}: {exc.strerror or type(exc).__name__}")
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        try:
            rp = str(p.resolve())
        except OSError as exc:
            _warn(f"cannot resolve {p}: {exc.strerror or type(exc).__name__}")
            continue
        if _is_excluded(rp, exclude_reals):
            continue
        resolved_cfg_paths.append((rp, p, st))
    seen: set[str] = set()
    deduped_cfg_paths: list[tuple[Path, os.stat_result]] = []
    for rp, p, st in reversed(resolved_cfg_paths):
        if rp not in seen:
            seen.add(rp)
            deduped_cfg_paths.append((p, st))
    deduped_cfg_paths.reverse()
    for p, st in deduped_cfg_paths:
        if st.st_size > _MAX_CFG_BYTES:
            _warn(f"ignoring {p}: exceeds 2 MiB size limit ({st.st_size} bytes)")
            continue
        try:
            with p.open("rb") as fh:
                raw_bytes = fh.read(_MAX_CFG_BYTES + 1)
            if len(raw_bytes) > _MAX_CFG_BYTES:
                _warn(f"ignoring {p}: exceeds 2 MiB size limit")
                continue
            obj = load_jsonc(raw_bytes.decode("utf-8-sig"))
        except json.JSONDecodeError as exc:
            _warn(f"ignoring {p}: invalid JSON/JSONC ({exc.msg}, line {exc.lineno} col {exc.colno})")
            continue
        except (OSError, UnicodeDecodeError) as exc:
            reason = getattr(exc, "strerror", None) or getattr(exc, "reason", None) or type(exc).__name__
            _warn(f"ignoring {p}: {reason}")
            continue
        except Exception as exc:
            _warn(f"ignoring {p}: {type(exc).__name__}")
            continue
        if obj is None:
            _warn(f"ignoring {p}: expected a JSON object")
            continue
        deep_merge(merged, _strip_blocked_env_refs(obj))
    if pre_content := (env_map.get("OPENCODE_CONFIG_CONTENT") or "").strip().lstrip("\ufeff").strip():
        if len(pre_content.encode("utf-8")) > _MAX_CFG_BYTES:
            _warn("ignoring OPENCODE_CONFIG_CONTENT: exceeds 2 MiB size limit")
        else:
            try:
                obj = load_jsonc(pre_content)
            except json.JSONDecodeError as exc:
                _warn(f"ignoring OPENCODE_CONFIG_CONTENT: invalid JSON/JSONC ({exc.msg}, line {exc.lineno} col {exc.colno})")
            except Exception as exc:
                _warn(f"ignoring OPENCODE_CONFIG_CONTENT: {type(exc).__name__}")
            else:
                if obj is None:
                    _warn("ignoring OPENCODE_CONFIG_CONTENT: expected a JSON object")
                else:
                    deep_merge(merged, _strip_blocked_env_refs(obj))

    # Preserve kit's agents.title.model / agent.title.model if present, then strip litkit-owned confinement keys
    title_model = None
    for akey in ("agents", "agent"):
        kit_agents = merged.get(akey)
        if isinstance(kit_agents, dict) and isinstance(kit_agents.get("title"), dict):
            tm = kit_agents["title"].get("model")
            if isinstance(tm, str) and tm.strip() and not _has_blocked_env_ref(tm):
                title_model = tm.strip()
                break
    for k in _LITKIT_OWNED_KEYS:
        merged.pop(k, None)

    # 2. Optionally expose host Ollama if not already configured in kit and LITKIT_NO_OLLAMA != 1
    _discover_local_ollama(merged)

    # 3. Overlay litkit's authoritative opencode.json on top
    litkit_cfg = json.loads((litkit_dir / "opencode.json").read_text(encoding="utf-8-sig"))
    for k, v in litkit_cfg.items():
        merged[k] = copy.deepcopy(v)
    if title_model:
        merged.setdefault("agents", {}).setdefault("title", {})["model"] = title_model
    # Allow both resolved ({env:LITKIT_CONFIG}/skills/*) and overlay ({overlay}/skills/*) skill paths
    ov_skill_res = f"{overlay_real}/skills/*"
    if isinstance(merged.get("policies"), list):
        merged["policies"].append({"action": "tool.use", "resource": f"external_directory:{ov_skill_res}", "effect": "allow"})
    if isinstance(merged.get("permissions"), list):
        merged["permissions"].append({"action": "external_directory", "resource": ov_skill_res, "effect": "allow"})

    # 4. Symlink all non-litkit kit dir entries (plugins/, package.json, node_modules/, themes/, etc.),
    # merging subdirectories that appear in multiple kit config dirs so higher-precedence dirs don't hide siblings.
    entry_cands: dict[str, list[Path]] = {}
    for kit_dir in _kit_cfg_dirs(env_map, pre_cfg_dir, exclude_reals):
        try:
            for entry in sorted(kit_dir.iterdir(), key=lambda e: e.name):
                if entry.name.startswith(".") or entry.name in _RESERVED_NAMES:
                    continue
                try:
                    if _is_excluded(str(entry.resolve()), exclude_reals):
                        continue
                except OSError:
                    pass
                entry_cands.setdefault(entry.name, []).append(entry)
        except OSError:
            pass

    desired_links: dict[str, Path] = {}
    desired_merged: dict[str, list[Path]] = {}
    for name, cands in entry_cands.items():
        top = cands[-1]
        if top.is_dir():
            unique_dirs = _unique_dirs(cands)
            if len(unique_dirs) > 1:
                desired_merged[name] = unique_dirs
                continue
        desired_links[name] = top

    for asset in _LITKIT_ASSETS:
        src = litkit_dir / asset
        if src.exists():
            desired_links[asset] = src

    for existing in list(overlay.iterdir()):
        if existing.name == "opencode.json" or existing.name.startswith("."):
            continue
        if existing.is_symlink():
            if existing.name not in desired_links:
                try:
                    existing.unlink()
                except OSError:
                    pass
        elif existing.is_dir() and existing.name not in desired_merged:
            _remove_merged_dir(existing)

    for name, subdirs in desired_merged.items():
        _sync_merged_dir(overlay / name, subdirs, exclude_reals)

    for name, target in desired_links.items():
        _atomic_symlink(target, overlay / name)

    _atomic_write_json(overlay / "opencode.json", merged)
    return overlay


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) == 3 and args[0] == "prepare":
        print(build_overlay(args[1].strip(), args[2].strip(), managed_server=True))
        return 0
    if len(args) >= 3 and args[0] == "overlay":
        out = build_overlay(args[1].strip(), args[2].strip(), args[3].strip() if len(args) > 3 else "")
        sys.stdout.write(str(out) + "\n")
        return 0
    return 2


if __name__ == "__main__":
    raise SystemExit(main())

"""Embedding provider client (Ollama) with strict URL guards."""
from __future__ import annotations

import ipaddress
import json
import math
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from types import SimpleNamespace

from .model_spec import REMOTE_OLLAMA_PARTS, is_remote_ollama_model

REMOTE_MODEL_PARTS = REMOTE_OLLAMA_PARTS
_is_remote_ollama_model = is_remote_ollama_model
QWEN = (
    "Instruct: Given a query or statement about scientific literature, retrieve passages from papers "
    "that address it\nQuery:"
)
FAIL = (OSError, ValueError, KeyError)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **kw):
        raise OSError("model endpoint redirect refused")


def _open(req, handlers, timeout):
    return urllib.request.build_opener(*handlers).open(req, timeout=timeout)


def _is_local_host(url: str) -> bool:
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    if host in ("localhost", "host.docker.internal"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or "").strip() or default


def prefix(name: str, default: str) -> str:
    return os.environ.get(name, default).replace("\r", "").replace("\\n", "\n")


def hide(msg: object) -> str:
    return re.sub(r"(?<=//)[^/\s'\"]+@(?=\S)", "***@", str(msg))


def settings(*, model: str = "", query_prefix: str = "", doc_prefix: str = "") -> SimpleNamespace:
    default_model = env("LITKIT_EMBED_MODEL", "embeddinggemma-2:740m")
    eff_model = (model or "").strip() or default_model
    url = env("LITKIT_OLLAMA_URL", "http://localhost:11434").rstrip("/")
    eff_query = (
        query_prefix.replace("\r", "")
        if query_prefix
        else prefix("LITKIT_QUERY_PREFIX", QWEN if "qwen3-embedding" in eff_model.lower() else "")
    )
    eff_doc = doc_prefix.replace("\r", "") if doc_prefix else prefix("LITKIT_DOC_PREFIX", "")
    return SimpleNamespace(
        provider="ollama",
        model=eff_model,
        default_model=default_model,
        url=url,
        where=f"ollama at {hide(url)}",
        query=eff_query,
        doc=eff_doc,
    )


def normed(V):
    import numpy as np
    arr = np.asarray(V, dtype=np.float64)
    out = arr / np.maximum(np.linalg.norm(arr, axis=1, keepdims=True), 1e-12)
    return out.astype(np.float32, copy=False)


def parse(body: bytes, n: int):
    try:
        out = json.loads(body)
        vs = out["embeddings"]
        ok = len(vs) == n and all(
            isinstance(v, list)
            and v
            and len(v) == len(vs[0])
            and all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) for x in v)
            for v in vs
        )
    except (ValueError, TypeError, KeyError, AttributeError):
        ok = False
    if not ok:
        raise ValueError(f"unexpected embedding response (wanted {n} vectors): {body.decode(errors='replace')[:200]!r}")
    return vs


_EMBED_MODEL_HINTS = (
    "embed",
    "bge",
    "e5-",
    "e5_",
    "minilm",
    "gte-",
    "gte_",
    "snowflake-arctic",
    "jina-",
    "mxbai",
    "nomic",
    "paraphrase",
    "all-mpnet",
)
_EMBED_FAMILIES = frozenset({"bert", "nomic-bert", "nomic-bert-moe"})


def _is_likely_embedding(name: str, details: dict | None = None) -> bool:
    low = str(name or "").strip().lower()
    if any(tok in low for tok in _EMBED_MODEL_HINTS):
        return True
    fam = str((details or {}).get("family") or "").strip().lower()
    return fam in _EMBED_FAMILIES


def send(s: SimpleNamespace, path: str, payload: dict | None, read=bytes, timeout: int = 120, method: str = "POST"):
    parsed = urllib.parse.urlsplit(s.url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError(f"bad model endpoint URL {hide(s.url)!r}")
    if parsed.scheme != "https" and not _is_local_host(s.url):
        raise ValueError(f"LITKIT_OLLAMA_URL {hide(s.url)!r} must use HTTPS for non-local hosts")
    if parsed.username is not None or parsed.password is not None or parsed.query or parsed.fragment or "?" in s.url or "#" in s.url:
        raise ValueError("LITKIT_OLLAMA_URL must not contain credentials, query, or fragment")
    if parsed.path not in ("", "/"):
        raise ValueError(f"LITKIT_OLLAMA_URL {hide(s.url)!r} must not include a path")
    if _is_remote_ollama_model((payload or {}).get("model") if isinstance(payload, dict) else ""):
        raise ValueError(f"cloud or remote-registry Ollama model is not allowed: {(payload or {}).get('model')!r}")
    head = {"Content-Type": "application/json"} if payload is not None else {}
    handlers = [_NoRedirect()] + ([urllib.request.ProxyHandler({})] if _is_local_host(s.url) else [])
    data = json.dumps(payload).encode() if payload is not None else None
    try:
        req = urllib.request.Request(s.url.rstrip("/") + path, data=data, headers=head, method=method)
        with _open(req, handlers, timeout) as r:
            try:
                raw = r.read(64 * 1024 * 1024 + 1)
            except TypeError:
                raw = r.read()
            if len(raw) > 64 * 1024 * 1024:
                raise ValueError("embedding server response exceeds 64 MiB limit")
            return read(raw)
    except urllib.error.HTTPError as e:
        with e:
            msg = f"HTTP {e.code}: {e.read(4096).decode(errors='replace')[:200]}"
        raise OSError(hide(msg)) from None
    except ValueError as e:
        raise ValueError(hide(e)) from None
    except Exception as e:
        raise OSError(hide(e if isinstance(e, OSError) and str(e) else f"{type(e).__name__}: {e}")) from None


def list_models(s: SimpleNamespace | None = None, *, timeout: int = 5) -> list[dict]:
    """List locally available models from Ollama (/api/tags)."""
    s = s or settings()
    raw = send(s, "/api/tags", None, read=lambda b: json.loads(b.decode("utf-8", errors="replace")), timeout=timeout, method="GET")
    if not isinstance(raw, dict):
        raise ValueError("unexpected model list response")
    out: list[dict] = []
    seen: set[str] = set()
    entries = raw.get("models") if isinstance(raw.get("models"), list) else []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        mid = str(entry.get("name") or entry.get("model") or "").strip()
        if not mid or mid in seen or _is_remote_ollama_model(mid):
            continue
        seen.add(mid)
        details = entry.get("details") if isinstance(entry.get("details"), dict) else {}
        out.append({
            "id": mid,
            "name": mid,
            "likely_embedding": _is_likely_embedding(mid, details),
            "parameter_size": str(details.get("parameter_size") or ""),
            "family": str(details.get("family") or ""),
        })
    out.sort(key=lambda m: (not m["likely_embedding"], m["id"].lower()))
    return out


def post(s: SimpleNamespace, texts: list[str]):
    return send(s, "/api/embed", {"model": s.model, "input": texts}, lambda body: parse(body, len(texts)))


def embed(texts: list[str], query: bool = False, s: SimpleNamespace | None = None):
    """L2-normalized float32 embeddings (one row per text), batched in 32s."""
    import numpy as np
    if not texts:
        return np.empty((0, 0), dtype=np.float32)
    s, out = s or settings(), []
    pre = s.query if query else s.doc
    for i in range(0, len(texts), 32):
        out += post(s, [pre + t for t in texts[i:i + 32]])
    if len({len(v) for v in out}) > 1:
        raise ValueError("vectors of different lengths from one embedding model")
    arr = np.array(out, dtype=np.float32)
    if not np.all(np.isfinite(arr)):
        raise ValueError("embedding vector overflowed float32")
    return normed(arr)

"""Model names as litkit writes them ('provider/model') and as OpenCode v2 sends them (Model.Ref, Model.Info)."""
import re

MODEL_RE = re.compile(r"[^/\s]+/\S+")
VARIANT_RE = re.compile(r"^[A-Za-z0-9_.-]{1,40}$")
REMOTE_OLLAMA_PARTS = (
    ":cloud",
    "-cloud",
    "cloud/",
    "hf.co/",
    "huggingface.co/",
    "ollama.com/",
    "registry.ollama.ai/",
    "://",
)


def is_remote_ollama_model(model_id: str | None) -> bool:
    """Return True if an Ollama model identifier points to a cloud or remote registry."""
    low = str(model_id or "").strip().lower()
    return (
        any(tok in low for tok in REMOTE_OLLAMA_PARTS)
        or ("/" in low and any(c in low.split("/", 1)[0] for c in (".", ":")))
    )


_is_remote_ollama_model = is_remote_ollama_model


def parse_model_spec(raw):
    """Validate and normalize 'provider/model' (None when empty; ValueError when malformed)."""
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ValueError("model must be a 'provider/model' string")
    if not (m := raw.strip()):
        return None
    if len(m) > 401 or any(ord(c) < 32 or ord(c) == 127 for c in m) or not MODEL_RE.fullmatch(m):
        raise ValueError(f"bad model {m!r}: expected 'provider/model'")
    provider, _, mid = m.partition("/")
    if len(provider) > 200 or len(mid) > 200:
        raise ValueError(f"bad model {m!r}: provider and model parts cannot exceed 200 characters")
    return m


def parse_thinking_variant(raw) -> str:
    """Validate and normalize a model thinking/reasoning variant token (empty string = auto/default)."""
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise ValueError("thinking variant must be a string")
    tok = raw.strip()
    if not tok:
        return ""
    if ".." in tok or not VARIANT_RE.fullmatch(tok):
        raise ValueError(f"invalid thinking variant: {raw!r}")
    return tok


def _extract_variants(info: dict) -> list[str]:
    """Extract ordered reasoning/thinking variant names from OpenCode v2 Model.Info."""
    raw = info.get("variants")
    if raw is None and isinstance(info.get("capabilities"), dict):
        raw = info["capabilities"].get("variants")
    if raw is None and isinstance(info.get("reasoning"), dict):
        raw = info["reasoning"].get("variants") or info["reasoning"].get("efforts")
    out: list[str] = []
    seen: set[str] = set()
    items = list(raw.keys()) if isinstance(raw, dict) else (list(raw) if isinstance(raw, (list, tuple)) else [])
    for entry in items:
        key = entry.get("id") or entry.get("name") if isinstance(entry, dict) else entry
        if not isinstance(key, str):
            continue
        clean = key.strip()
        if clean and ".." not in clean and VARIANT_RE.fullmatch(clean) and clean not in seen:
            seen.add(clean)
            out.append(clean)
    return out


def _pos_int(raw):
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int) and raw > 0:
        return raw
    if isinstance(raw, float) and raw.is_integer() and raw > 0:
        return int(raw)
    if isinstance(raw, str):
        s = raw.strip()
        if s.isascii() and s.isdigit() and len(s) <= 12:
            val = int(s)
            return val if val > 0 else None
    return None


def _extract_context_limit(info: dict) -> int | None:
    """Extract positive integer context window size from OpenCode v2 Model.Info when advertised."""
    for container_key in ("limit", "limits", "capabilities"):
        sub = info.get(container_key)
        if isinstance(sub, dict):
            for k in ("context", "contextWindow", "context_window", "maxInputTokens", "max_input_tokens", "max_model_len", "maxModelLen"):
                if (val := _pos_int(sub.get(k))) is not None:
                    return val
    for k in ("context_limit", "contextLimit", "contextWindow", "context_window", "maxInputTokens", "max_input_tokens", "context_length", "contextLength", "max_model_len", "maxModelLen"):
        if (val := _pos_int(info.get(k))) is not None:
            return val
    return None


def _extract_vision(info: dict) -> bool | None:
    """Extract boolean image/vision input capability from OpenCode v2 Model.Info when advertised."""
    caps = info.get("capabilities")
    if isinstance(caps, dict):
        inp = caps.get("input")
        if isinstance(inp, dict) and isinstance(inp.get("image"), bool):
            return inp["image"]
        if isinstance(caps.get("vision"), bool):
            return caps["vision"]
        if isinstance(caps.get("attachment"), bool):
            return caps["attachment"]
    mods = info.get("modalities")
    if isinstance(mods, dict):
        minp = mods.get("input")
        if isinstance(minp, (list, tuple)):
            return any(isinstance(x, str) and x.strip().lower() == "image" for x in minp)
    in_mods = info.get("input_modalities")
    if isinstance(in_mods, (list, tuple)):
        return any(isinstance(x, str) and x.strip().lower() == "image" for x in in_mods)
    if isinstance(info.get("vision"), bool):
        return info["vision"]
    return None


def model_ref(spec):
    """Convert 'provider/model' into OpenCode v2's Model.Ref {'providerID', 'id'}, or None."""
    if not (m := parse_model_spec(spec)):
        return None
    p, _, mid = m.partition("/")
    return {"providerID": p, "id": mid}


def normalize_model(info):
    """Normalize an OpenCode Model.Info object (or 'provider/model' string) -> {id, provider, model, name, variants, context_limit, vision}."""
    variants: list[str] = []
    context_limit: int | None = None
    vision: bool | None = None
    if isinstance(info, str):
        p, _, mid = info.strip().partition("/")
        name = mid
    elif isinstance(info, dict):
        raw_p = info.get("providerID") or info.get("provider")
        if isinstance(raw_p, dict):
            raw_p = raw_p.get("id") or raw_p.get("providerID") or raw_p.get("name")
        p = str(raw_p or "").strip()
        mid = str(info.get("id") or info.get("modelID") or info.get("model") or "").strip()
        if not p and "/" in mid:
            p, _, mid = mid.partition("/")
        name = str(info.get("name") or mid).strip()
        variants = _extract_variants(info)
        context_limit = _extract_context_limit(info)
        vision = _extract_vision(info)
    else:
        return None
    if not p or not mid or "/" in p:
        return None
    try:
        spec = parse_model_spec(f"{p}/{mid}")
    except ValueError:
        return None
    return spec and {"id": spec, "provider": p, "model": mid, "name": name, "variants": variants, "context_limit": context_limit, "vision": vision}

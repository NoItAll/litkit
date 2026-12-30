"""Grouping by similarity, TF-IDF vectors, and ad-hoc labels."""
from __future__ import annotations

import math
import re
import unicodedata
from collections import Counter

STOP = frozenset(
    "a an the and or of in on at to for by with from as is are was were be been being that this these those it its "
    "into over under between through after before during without within than more most less such via".split()
)


_CJK_CLASS = r"\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff"
_CJK_START_RE = re.compile(rf"[{_CJK_CLASS}]")
_TOKEN_RE = re.compile(rf"[{_CJK_CLASS}]+|[^\W_{_CJK_CLASS}](?:[^\W_{_CJK_CLASS}]|['-](?=[^\W_{_CJK_CLASS}]))+")


def words(text: str) -> list[str]:
    norm = unicodedata.normalize("NFKC", str(text or "")).lower()
    out: list[str] = []
    for m in _TOKEN_RE.finditer(norm):
        tok = m.group(0)
        if _CJK_START_RE.match(tok):
            if len(tok) == 1:
                out.append(tok)
            else:
                out.extend(tok[i : i + 2] for i in range(len(tok) - 1))
        else:
            out.append(tok)
    return out


def tfidf(docs: list[str]):
    import numpy as np
    if not docs:
        return np.zeros((0, 1), dtype=np.float32)
    raw = [Counter(words(d)) for d in docs]
    no_stop = [Counter({t: f for t, f in c.items() if t not in STOP}) for c in raw]
    toks = no_stop if any(no_stop) else raw
    df = Counter(t for c in toks for t in c)
    if not df:
        return np.zeros((len(docs), 1), dtype=np.float32)
    vocab = {t: j for j, (t, _) in enumerate(sorted(df.items(), key=lambda x: (-x[1], x[0]))[:2000])}
    X = np.zeros((len(docs), len(vocab)), dtype=np.float32)
    for i, c in enumerate(toks):
        for t, f in c.items():
            if (j := vocab.get(t)) is not None:
                X[i, j] = 1.0 + math.log(f)
    X *= np.log((1.0 + len(docs)) / (1.0 + np.array([df[t] for t in vocab], dtype=np.float32))) + 1.0
    norms = np.linalg.norm(X, axis=1, keepdims=True)
    return np.where(norms > 1e-12, X / np.maximum(norms, 1e-12), 0.0).astype(np.float32)


def adhoc_labels(items: list[dict]) -> dict[str, str]:
    toks = [[w for w in words(it["text"]) if w not in STOP] for it in items]
    df = Counter(w for ts in toks for w in set(ts))
    out: dict[str, str] = {}
    for it, ts in zip(items, toks):
        if it.get("kind") == "quote" and it.get("type") != "quote":
            out[it["id"]] = it["type"]
            continue
        top = {
            w for w, _ in sorted(
                Counter(ts).items(),
                key=lambda x: (-(x[1] * math.log(1 + len(items) / (1 + df[x[0]]))), x[0]),
            )[:3]
        }
        picked = list(dict.fromkeys(w for w in ts if w in top))[:3]
        out[it["id"]] = " ".join(picked) if picked else " ".join((it["text"].split() or [it["id"]])[:3]).lower()
    return out


def cluster_label_from_texts(texts: list[str], *, fallback: str = "Theme") -> str:
    """Derive a concise title-cased label from the top non-stop words across a group of texts."""
    if not texts:
        return fallback
    counts: Counter[str] = Counter()
    df: Counter[str] = Counter()
    for t in texts:
        toks = [w for w in words(t) if w not in STOP and (len(w) > 2 or _CJK_START_RE.match(w)) and not w.isdigit()]
        counts.update(toks)
        df.update(set(toks))
    if not counts:
        return fallback
    ranked = sorted(
        counts.items(),
        key=lambda kv: (-(df[kv[0]] * 2 + kv[1]), kv[0]),
    )
    picked = [w.capitalize() for w, _ in ranked[:3]]
    return " ".join(picked) if picked else fallback


def group_similar(X, k: int) -> list[list[int]]:
    """Row numbers of `X` in `k` groups, largest first: average-linkage clustering by cosine distance, deterministic."""
    import numpy as np
    n = len(X)
    norms = np.linalg.norm(X, axis=1, keepdims=True)
    U = X / np.where(norms > 1e-12, norms, 1.0)
    D = np.clip(1.0 - U @ U.T, 0.0, 2.0).astype(np.float32)
    np.fill_diagonal(D, np.inf)
    size, members = np.ones(n, dtype=np.float32), {i: [i] for i in range(n)}
    while len(members) > max(1, k):
        i, j = sorted(divmod(int(D.argmin()), n))
        merged = (size[i] * D[i] + size[j] * D[j]) / (size[i] + size[j])
        merged[i] = np.inf
        D[i], D[:, i] = merged, merged
        D[j], D[:, j] = np.inf, np.inf
        size[i] += size[j]
        members[i] += members.pop(j)
    return sorted((sorted(m) for m in members.values()), key=lambda m: (-len(m), m[0]))

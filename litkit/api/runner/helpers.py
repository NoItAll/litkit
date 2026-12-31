"""One-shot helper LLM tasks (auto-name, screening, blind compare, dendrogram clustering) & offline heuristics."""
from __future__ import annotations

import json
import re
from collections.abc import Callable
from typing import Any

from ._oneshot import _run_oneshot_session
from .helper_blind import BlindHelperMixin
from .helper_clustering import (
    ClusteringHelperMixin,
    offline_suggest_cluster_grouping,
    offline_suggest_cluster_merge,
)
from .helper_naming import NamingHelperMixin, _has_any_meta, _meta_str_ok, _verify_page1_meta
from .helper_screening import (
    ScreeningHelperMixin,
    _safe_heuristic_collection_reason,
    _suggest_new_collections_heuristic,
)
from .helper_vision import VisionHelperMixin

__all__ = [
    "HelpersMixin",
    "_has_any_meta",
    "_meta_str_ok",
    "_parse_json_object",
    "_safe_heuristic_collection_reason",
    "_suggest_new_collections_heuristic",
    "_verify_page1_meta",
    "offline_suggest_cluster_grouping",
    "offline_suggest_cluster_merge",
]


def _parse_json_object(text: str) -> dict[str, Any] | None:
    raw = str(text or "").strip()
    if not raw:
        return None
    fenced = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", raw, re.S | re.I)
    candidates = [fenced.group(1)] if fenced else []
    start, end = raw.find("{"), raw.rfind("}")
    if start != -1 and end > start:
        candidates.append(raw[start : end + 1])
    candidates.append(raw)
    for cand in candidates:
        try:
            obj = json.loads(cand)
            if isinstance(obj, dict):
                return obj
        except ValueError:
            continue
    return None


class HelpersMixin(NamingHelperMixin, ScreeningHelperMixin, BlindHelperMixin, ClusteringHelperMixin, VisionHelperMixin):
    """Mixin composing one-shot helper LLM tasks and offline fallbacks for AgentRunner."""

    def _helper_model_and_status(
        self,
        model: str | None = None,
        *,
        check_opencode: bool = True,
        prefer_primary: bool = False,
    ) -> tuple[str | None, bool]:
        settings = self.get_settings()
        if prefer_primary:
            eff_model = (
                (model or "").strip()
                or (settings.get("default_model") or "").strip()
                or None
            )
        else:
            eff_model = (
                (model or "").strip()
                or (settings.get("small_model") or "").strip()
                or (settings.get("default_model") or "").strip()
                or None
            )
        oc_ok = False
        if check_opencode:
            try:
                oc_ok = bool((self.oc.check() or {}).get("ok"))
            except Exception:  # noqa: BLE001
                oc_ok = False
        return eff_model, oc_ok

    def _run_oneshot_json(
        self,
        title: str,
        prompt: str,
        *,
        model: str | None,
        agent: str = "helper",
        permissions: list[dict[str, str]] | None = None,
        timeout: float = 120,
        on_session_created: Callable[[str], None] | None = None,
        on_session_finished: Callable[[str], None] | None = None,
        is_cancelled: Callable[[], bool] | None = None,
    ) -> dict[str, Any] | None:
        reply, _ = _run_oneshot_session(
            self,
            title,
            prompt,
            model=model,
            agent=agent,
            permissions=permissions,
            timeout=timeout,
            require_sandbox=True,
            on_session_created=on_session_created,
            on_session_finished=on_session_finished,
            is_cancelled=is_cancelled,
        )
        return _parse_json_object(reply)

"""Shared Pydantic v2 primitives: provenance, check state, citations, GRADE, and digests."""
from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Mapping
from datetime import datetime, timezone
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

Actor = Literal["human", "agent"]
AnnotationColor = Literal["yellow", "green", "red", "blue"]
CheckState = Literal["unchecked", "objection", "checked", "rejected", "expired"]
GradeLevel = Literal["very low", "low", "moderate", "high"]
GradeDomain = Literal["risk_of_bias", "inconsistency", "indirectness", "imprecision", "publication_bias"]
InclusionDecision = Literal["include", "exclude", "maybe"]
LocatorType = Literal["page", "line", "figure", "table"]

GLYPH: dict[CheckState, str] = {
    "unchecked": "○",
    "objection": "⚠",
    "checked": "✓",
    "rejected": "✗",
    "expired": "↻",
}
GRADE_OVERALL: tuple[GradeLevel, ...] = ("very low", "low", "moderate", "high")
GRADE_DOMAINS: tuple[GradeDomain, ...] = (
    "risk_of_bias",
    "inconsistency",
    "indirectness",
    "imprecision",
    "publication_bias",
)
GRADE_BASE = {
    "randomised": 3,
    "randomized": 3,
    "high": 3,
    "observational": 1,
    "low": 1,
    "very low": 0,
    "moderate": 2,
}
PROFILE_FIELDS = ("population", "intervention", "comparison", "outcome", "time", "setting", "design")
FORGED_USER_KEYS = frozenset({
    "owner",
    "origin_actor",
    "origin_model",
    "approved_at",
    "card_owner",
    "card_origin_actor",
    "card_origin_model",
    "card_approved_at",
    "check_state",
    "check_sig",
    "check_note",
    "checked",
    "retracted",
    "retracted_at",
    "retracted_reason",
    "verdict_human",
})


class StrictModel(BaseModel):
    """Base Pydantic model forbidding unknown fields and NaN/Infinity floats."""

    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class Provenance(StrictModel):
    """Unified ownership and immutable origin audit trail."""

    owner: Actor
    origin_actor: Actor
    origin_model: str | None = None
    created_at: str
    updated_at: str
    approved_at: str | None = None


class CheckInfo(StrictModel):
    """Unified check state (○ ⚠ ✓ ✗ ↻) plus orthogonal user-only retraction."""

    check_state: CheckState = "unchecked"
    check_sig: str | None = None
    check_note: str | None = None
    retracted: bool = False
    retracted_at: str | None = None
    retracted_reason: str | None = None


class Citation(StrictModel):
    """Structured citation pointing to a verbatim passage, line range, figure, or table."""

    source_id: str
    source_slug: str = ""
    locator_type: LocatorType = "page"
    locator: str = ""
    page: int | None = None
    lines: list[int] | None = None
    quote_id: str | None = None
    rects: list[list[float]] | None = None


class ScopeSpec(StrictModel):
    """Normalized scope specification (collections ∪ sources ∪ clusters ∪ codebooks ∪ studies ∪ reviews; no manuscripts)."""

    collections: list[str] = Field(default_factory=list)
    sources: list[str] = Field(default_factory=list)
    clusters: list[str] = Field(default_factory=list)
    codebooks: list[str] = Field(default_factory=list)
    studies: list[str] = Field(default_factory=list)
    review: str | None = None
    reviews: list[str] = Field(default_factory=list)


class GradeAssessment(StrictModel):
    """GRADE certainty rating for synthesized findings and models."""

    overall: GradeLevel | None = None
    basis: str | None = None
    domains: dict[str, str] = Field(default_factory=dict)
    notes: dict[str, str] = Field(default_factory=dict)

    @field_validator("domains", "notes")
    @classmethod
    def _validate_domain_keys(cls, v: dict[str, str]) -> dict[str, str]:
        unknown = [k for k in v if k not in GRADE_DOMAINS]
        if unknown:
            raise ValueError(f"unknown GRADE domain key(s): {', '.join(sorted(unknown))}")
        return v


def now_iso() -> str:
    """Current UTC timestamp in canonical ISO-8601 format."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def canonical_digest(payload: Any) -> str:
    """Single canonical SHA-256 hex digest over sorted JSON."""
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def quote_check_sig(source_id: str, text: str, label: str = "") -> str:
    """Canonical verification signature for a quote row."""
    return canonical_digest({"source_id": source_id, "text": text, "label": label})


def short_id(prefix: str, payload: Any, length: int = 8) -> str:
    """Deterministic prefixed hex ID derived from canonical SHA-256."""
    return f"{prefix}-{canonical_digest(payload)[:length]}"


def new_provenance(actor: Actor, model: str | None = None, ts: str | None = None) -> Provenance:
    """Create initial provenance. Human-created facts are immediately human-owned and approved."""
    stamp = ts or now_iso()
    if actor == "human":
        return Provenance(
            owner="human",
            origin_actor="human",
            origin_model=None,
            created_at=stamp,
            updated_at=stamp,
            approved_at=stamp,
        )
    clean_model = (model or "").strip() or None
    return Provenance(
        owner="agent",
        origin_actor="agent",
        origin_model=clean_model,
        created_at=stamp,
        updated_at=stamp,
        approved_at=None,
    )


def promote_to_human(prov: Provenance, ts: str | None = None) -> Provenance:
    """Promote an AI-created record to human ownership while preserving immutable origin audit fields."""
    stamp = ts or now_iso()
    return prov.model_copy(update={"owner": "human", "approved_at": prov.approved_at or stamp, "updated_at": stamp})


def compute_check_state(
    *,
    stored_state: CheckState,
    stored_sig: str | None,
    current_sig: str | None,
    has_open_objections: bool = False,
) -> CheckState:
    """Resolve effective check state (○ ⚠ ✓ ✗ ↻). Retraction is orthogonal."""
    sig_holds = bool(stored_sig and current_sig and stored_sig == current_sig)
    if stored_state == "rejected":
        return "rejected" if sig_holds else "expired"
    if has_open_objections:
        return "objection"
    if stored_state == "checked":
        return "checked" if sig_holds else "expired"
    if stored_state == "expired":
        return "expired"
    return "unchecked"


def grade_overall(base: str, domains: dict[str, str] | None = None) -> GradeLevel:
    """Compute GRADE certainty from base level minus domain downgrades."""
    idx = GRADE_BASE.get(str(base or "").strip().lower())
    if idx is None:
        raise ValueError(f"GRADE base must be randomised, observational, or {' | '.join(GRADE_OVERALL)}")
    dmap = domains or {}
    for domain in GRADE_DOMAINS:
        val = str(dmap.get(domain) or "").strip().lower()
        if val == "very serious":
            idx -= 2
        elif val in ("serious", "strongly suspected"):
            idx -= 1
    return GRADE_OVERALL[max(0, min(3, idx))]


def forbid_user_keys(obj: Any, where: str = "payload") -> None:
    """Recursively reject forged authority/check keys and non-finite floats inside untrusted agent payloads."""
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            if str(k).strip().lower() in FORGED_USER_KEYS:
                raise ValueError(f"forbidden authority key {k!r} in {where}")
            forbid_user_keys(v, f"{where}.{k}")
    elif isinstance(obj, (list, tuple)):
        for i, item in enumerate(obj):
            forbid_user_keys(item, f"{where}[{i}]")
    elif isinstance(obj, float) and (math.isnan(obj) or math.isinf(obj)):
        raise ValueError(f"non-finite float {obj!r} in {where}")

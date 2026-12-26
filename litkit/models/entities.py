"""Domain read/response models for all litkit entities (single source of truth for DB & OpenAPI)."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import Field

from .common import Actor, CheckInfo, Citation, GradeAssessment, Provenance, ScopeSpec, StrictModel

SourceKind = Literal["paper", "transcript", "manuscript"]
ResourceKind = Literal["transcript", "code", "table", "appendix", "data", "other"]
DocType = Literal["expose", "manuscript", "thesis", "artifacts", "other"]
EvalCategory = Literal["cited_claims", "own_results", "materials", "quality", "draft_followup"]
ItemKind = Literal["cited", "finding", "synthesized", "model", "question"]
ModelType = Literal["explanation", "process"]
RelationKind = Literal["supports", "contests", "answers", "about"]
Stance = Literal["supports", "contests", "mixed"]
RQCoverageStatus = Literal["addressed", "not_addressed"]
ProposalKind = Literal["edit", "link", "drop", "inclusion", "refinement", "cluster_label"]
ProposalStatus = Literal["open", "accepted", "dismissed"]
ReviewKind = Literal["review", "evaluation"]
ClusterKind = Literal["claims", "quotes", "rqs"]
CodingMode = Literal["deductive", "style-guided", "hybrid"]
ChatKind = Literal["reader", "synth", "manuscript"]


class SourceCard(StrictModel):
    summary: str = ""
    main_result: str | None = None
    read_mode: Literal["card", "full"] = "card"
    touches_collections: list[str] = Field(default_factory=list)
    touches_questions: list[str] = Field(default_factory=list)
    provenance: Provenance | None = None


class Source(StrictModel):
    id: str
    slug: str
    kind: SourceKind
    resource_kind: ResourceKind | None = None
    parent_source_id: str | None = None
    follows_source_id: str | None = None
    study_id: str | None = None
    title: str
    authors: list[str] = Field(default_factory=list)
    year: int | None = None
    venue: str = ""
    venue_raw: str = ""
    doi: str = ""
    pages: int = 0
    page_labels: list[str] = Field(default_factory=list)
    pdf_page_labels: list[str] = Field(default_factory=list)
    page_offset: int | None = None
    lines: int = 0
    extractor: str = ""
    media_hashes: dict[str, str] = Field(default_factory=dict)
    meta_provenance: Provenance
    card: SourceCard | None = None


class SourceBlock(StrictModel):
    source_id: str
    block_id: str
    page: int | None = None
    line_start: int | None = None
    line_end: int | None = None
    section: str = ""
    speaker: str = ""
    text: str
    kind: str = "paragraph"


class SourceFigure(StrictModel):
    source_id: str
    fig_id: str
    kind: Literal["figure", "table"]
    label: str = ""
    page: int | None = None
    caption: str = ""
    image_path: str | None = None
    table_md_path: str | None = None
    ai_description: str | None = None
    description_model: str | None = None
    mentions: list[str] = Field(default_factory=list)


class Study(StrictModel):
    id: str
    name: str
    profile: dict[str, str] = Field(default_factory=dict)
    updated_at: str


class Collection(StrictModel):
    id: str
    parent_id: str | None = None
    name: str
    path: str = ""
    description: str = ""
    updated_at: str


class SynthProject(StrictModel):
    id: str
    slug: str
    title: str
    description: str = ""
    scope: ScopeSpec = Field(default_factory=ScopeSpec)
    created_at: str
    updated_at: str


class ProfileField(StrictModel):
    source_id: str
    field: str
    value: str
    quote_id: str | None = None
    provenance: Provenance
    check: CheckInfo


class SourceTypeLabel(StrictModel):
    source_id: str
    label: str
    quote_id: str | None = None
    provenance: Provenance
    check: CheckInfo


class PaperRQ(StrictModel):
    id: str
    source_id: str
    question: str
    quote_id: str | None = None
    provenance: Provenance
    check: CheckInfo


class RQCoverage(StrictModel):
    source_id: str
    rq_id: str
    coverage: RQCoverageStatus
    note: str = ""
    quote_ids: list[str] = Field(default_factory=list)
    provenance: Provenance
    check: CheckInfo


class TargetedSummary(StrictModel):
    source_id: str
    focus_slug: str
    focus: str
    summary: str
    lead_only: bool = True
    provenance: Provenance


class Annotation(StrictModel):
    id: str
    source_id: str
    page: int | None = None
    rects: list[list[float]] = Field(default_factory=list)
    text: str = ""
    color: Literal["yellow", "green", "red", "blue"] = "yellow"
    note: str = ""
    block_id: str | None = None
    section: str = ""
    owner: Actor = "human"
    origin_actor: Actor = "human"
    origin_model: str | None = None
    approved_at: str | None = None
    created_at: str
    updated_at: str


class CitedWork(StrictModel):
    id: str
    slug: str
    title: str = ""
    authors: list[str] = Field(default_factory=list)
    year: int | None = None
    doi: str = ""
    reference_text: str = ""
    matched_source_id: str | None = None
    cited_in: list[Citation] = Field(default_factory=list)
    notes_md: str = ""


class Quote(StrictModel):
    id: str
    source_id: str
    text: str
    locator_type: Literal["page", "line", "figure", "table"] = "page"
    locator: str = ""
    page: int | None = None
    lines: list[int] | None = None
    speaker: str = ""
    rects: list[list[float]] = Field(default_factory=list)
    block_id: str | None = None
    label: str = ""
    note: str = ""
    provenance: Provenance
    check: CheckInfo


class ItemObjection(StrictModel):
    id: str
    item_id: str
    who: str
    why: str
    ref: str = ""
    sig: str = ""
    settled: bool = False
    created_at: str


class ItemRelation(StrictModel):
    src_item_id: str
    rel: RelationKind
    dst_item_id: str
    provenance: Provenance


class KnowledgeItem(StrictModel):
    id: str
    kind: ItemKind
    statement: str
    source_id: str | None = None
    about_work_id: str | None = None
    about_source_id: str | None = None
    stance: Stance | None = None
    design: str = ""
    sample_n: str = ""
    scope_text: str = ""
    method: str = ""
    predicts: str = ""
    model_type: ModelType | Literal[""] = ""
    expected_answer: str = ""
    study_id: str | None = None
    review_id: str | None = None
    review_col: str = ""
    project_id: str | None = None
    from_note_id: str | None = None
    from_text: str = ""
    grade: GradeAssessment | None = None
    free_text: str = ""
    inputs_sig: str | None = None
    quote_ids: list[str] = Field(default_factory=list)
    relations: list[ItemRelation] = Field(default_factory=list)
    objections: list[ItemObjection] = Field(default_factory=list)
    provenance: Provenance
    check: CheckInfo


class ClusterAnalysis(StrictModel):
    id: str
    slug: str
    kind: ClusterKind
    title: str
    scope: ScopeSpec = Field(default_factory=ScopeSpec)
    method: str = "tfidf"
    tree: dict[str, Any] = Field(default_factory=dict)
    groups: list[dict[str, Any]] = Field(default_factory=list)
    dropped: list[str] = Field(default_factory=list)
    created_at: str
    updated_at: str


class PaperMap(StrictModel):
    id: str
    slug: str
    title: str
    axes: dict[str, Any] = Field(default_factory=dict)
    summary_mode: Literal["default", "targeted"] = "default"
    focus: str = ""
    scope: ScopeSpec = Field(default_factory=ScopeSpec)
    created_at: str
    updated_at: str


class Visualization(StrictModel):
    id: str
    slug: str
    title: str
    scope: ScopeSpec = Field(default_factory=ScopeSpec)
    source_id: str | None = None
    collection_id: str | None = None
    prompt: str = ""
    spec: dict[str, Any] = Field(default_factory=dict)
    lead_only: bool = True
    provenance: Provenance


class Review(StrictModel):
    id: str
    slug: str
    kind: ReviewKind
    title: str
    scope: ScopeSpec = Field(default_factory=ScopeSpec)
    criteria: dict[str, list[str]] = Field(default_factory=dict)
    columns: list[dict[str, Any]] = Field(default_factory=list)
    questions: list[str] = Field(default_factory=list)
    appraisal: bool = False
    manuscript_source_id: str | None = None
    rubric_id: str | None = None
    draft_label: str = ""
    doc_type: DocType = "manuscript"
    overall_grade: str = ""
    overall_comment: str = ""
    created_at: str
    updated_at: str


class ReviewInclusion(StrictModel):
    review_id: str
    source_id: str
    decision: Literal["include", "exclude", "maybe"]
    reason: str = ""
    provenance: Provenance


class BlindExtraction(StrictModel):
    review_id: str
    source_id: str
    stance: Stance | None = None
    cells: dict[str, Any] = Field(default_factory=dict)
    updated_at: str


class Rubric(StrictModel):
    id: str
    slug: str
    title: str
    scale: list[str] = Field(default_factory=list)
    criteria: list[dict[str, str]] = Field(default_factory=list)
    updated_at: str


class EvaluationFinding(StrictModel):
    id: str
    review_id: str
    category: EvalCategory
    verdict_kind: str
    payload: dict[str, Any] = Field(default_factory=dict)
    ai_comment: str = ""
    base_sig: str
    provenance: Provenance
    check: CheckInfo


class ManuscriptCitation(StrictModel):
    id: str
    source_id: str
    entry_type: Literal["occurrence", "bib_only", "missing_bib"]
    style: str = "author_year"
    ref_key: str
    ref_text: str = ""
    authors: list[str] = Field(default_factory=list)
    year: int | None = None
    title: str = ""
    doi: str = ""
    matched_source_id: str | None = None
    page: int | None = None
    line_no: int | None = None
    section: str = ""
    citing_text: str = ""
    quoted_text: str = ""
    quote_match: Literal["", "exact", "mismatch"] = ""
    flags: list[str] = Field(default_factory=list)
    ref_freq: int = 1
    finding_id: str | None = None
    created_at: str


class EvaluationRubricMark(StrictModel):
    review_id: str
    criterion_key: str
    mark: str
    comment: str = ""
    updated_at: str


class UserNote(StrictModel):
    id: str
    slug: str
    title: str
    body_md: str = ""
    marks: list[dict[str, Any]] = Field(default_factory=list)
    project_id: str | None = None
    folder_id: str | None = None
    folder_path: str = ""
    include_in_evidence: bool = False
    version_count: int = 0
    owner: Actor = "human"
    origin_actor: Actor = "human"
    origin_model: str | None = None
    approved_at: str | None = None
    created_at: str
    updated_at: str


class NoteVersion(StrictModel):
    id: str
    note_id: str
    version_no: int
    name: str
    description: str = ""
    title: str
    body_md: str = ""
    body_hash: str
    created_at: str


class ChatThread(StrictModel):
    id: str
    kind: ChatKind
    source_id: str | None = None
    project_id: str | None = None
    title: str = ""
    scope: ScopeSpec = Field(default_factory=ScopeSpec)
    note_id: str | None = None
    session_id: str | None = None
    model: str = ""
    thinking: str = ""
    messages: list[dict[str, Any]] = Field(default_factory=list)
    created_at: str
    updated_at: str


class Proposal(StrictModel):
    id: str
    kind: ProposalKind
    target_type: str
    target_id: str
    before: dict[str, Any] | None = None
    after: dict[str, Any] = Field(default_factory=dict)
    reason: str = ""
    score: float | None = None
    status: ProposalStatus = "open"
    origin_actor: Actor
    origin_model: str | None = None
    created_at: str
    resolved_at: str | None = None


class Revision(StrictModel):
    rev_id: int
    at: str
    actor: Actor
    session_id: str | None = None
    job_id: str | None = None
    tool: str | None = None
    summary: str = ""
    deltas: list[dict[str, Any]] = Field(default_factory=list)
    reverted_by_rev_id: int | None = None


class Codebook(StrictModel):
    id: str
    slug: str
    title: str
    description: str = ""
    scope: ScopeSpec = Field(default_factory=ScopeSpec)
    created_at: str
    updated_at: str


class CodeNode(StrictModel):
    id: str
    codebook_id: str
    parent_id: str | None = None
    depth: int = 1
    is_leaf: bool = True
    name: str
    path: str = ""
    definition: str = ""
    color: str = ""
    sort_order: int = 0
    provenance: Provenance
    check: CheckInfo


class CodeAssignment(StrictModel):
    code_id: str
    quote_id: str
    note: str = ""
    provenance: Provenance
    check: CheckInfo

"""Strictly authority-free Pydantic v2 input DTOs for /agent-mcp/* endpoints.

Every schema inherits StrictModel (extra='forbid', allow_inf_nan=False) and physically omits
owner, origin_actor, origin_model, approved_at, check_state, check_sig, check_note, and retracted*.
"""
from __future__ import annotations

from typing import Any, Literal

from pydantic import Field, StrictBool, StrictInt, field_validator, model_validator

from .common import GradeAssessment, LocatorType, StrictModel, forbid_user_keys
from .entities import EvalCategory, ItemKind, ModelType, ProposalKind, RelationKind, RQCoverageStatus, Stance


class AgentQuoteInput(StrictModel):
    source_id: str
    text: str = Field(min_length=1, description="Exact verbatim passage from raw.md or tables/*.md")
    locator_type: LocatorType = "page"
    locator: str = ""
    page: int | None = None
    lines: list[int] | None = None
    speaker: str = ""
    label: str = Field(
        default="",
        description="Optional tag: limitation | assumption | future-work | definition | critique (the criticism goes in `note`; `text` is the passage it is about)",
    )
    note: str = Field(default="", description="Short name for the excerpt; for a critique, the criticism itself")


class AgentItemCreateInput(StrictModel):
    kind: ItemKind = Field(
        description=(
            "finding (this paper's own result) | cited (claim attributed to another work via about_work_id) | "
            "synthesized (cross-paper synthesis over >=2 items) | model (an explanation or a process, see model_type — "
            "NEVER an AI/ML model or architecture like GPT-4, BERT, or a Transformer) | "
            "question (workspace-level open RQ, not a single paper's own RQ)"
        )
    )
    statement: str = Field(min_length=1)
    source_id: str | None = None
    about_work_id: str | None = None
    about_source_id: str | None = None
    stance: Stance | None = None
    design: str = ""
    sample_n: str = ""
    scope_text: str = ""
    method: str = ""
    predicts: str = ""
    model_type: ModelType | None = Field(
        default=None, description="Required for kind=model: explanation (how things relate, and why) | process (what to do, in which order)"
    )
    expected_answer: str = ""
    study_id: str | None = None
    review_id: str | None = None
    review_col: str = ""
    project_id: str | None = Field(default=None, description="Optional synthesis project id or slug to attach the item to")
    from_note_id: str | None = None
    from_text: str = ""
    quote_ids: list[str] = Field(default_factory=list)
    supports: list[str] = Field(default_factory=list)
    contests: list[str] = Field(default_factory=list)
    answers: list[str] = Field(default_factory=list)
    paper_rq_ids: list[str] = Field(
        default_factory=list, description="finding only: the paper's own questions/aims (pq-) this finding answers"
    )
    grade: GradeAssessment | None = None

    @model_validator(mode="after")
    def _model_needs_type(self) -> "AgentItemCreateInput":
        if self.kind == "model" and self.model_type is None:
            raise ValueError("kind=model needs model_type: explanation or process")
        return self


class AgentItemUpdateInput(StrictModel):
    statement: str | None = None
    about_work_id: str | None = None
    about_source_id: str | None = None
    stance: Stance | None = None
    design: str | None = None
    sample_n: str | None = None
    scope_text: str | None = None
    method: str | None = None
    predicts: str | None = None
    model_type: ModelType | None = None
    expected_answer: str | None = None
    quote_ids: list[str] | None = None
    paper_rq_ids: list[str] | None = Field(default=None, description="finding only: replaces the agent-made pq- links")
    grade: GradeAssessment | None = None


class AgentRelationInput(StrictModel):
    src_item_id: str
    rel: RelationKind
    dst_item_id: str


class AgentObjectionInput(StrictModel):
    item_id: str
    who: str = Field(min_length=1)
    why: str = Field(min_length=1)
    ref: str = ""


class AgentProfileFieldInput(StrictModel):
    source_id: str
    field: str = Field(
        min_length=1,
        description="PICOTS field (population|intervention|comparison|outcome|time|setting|design) or 'type' for a paper type label",
    )
    value: str = Field(min_length=1)
    quote_id: str | None = None

    @field_validator("field", "value")
    @classmethod
    def _non_blank(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("must not be blank")
        return v


class AgentSourceCardInput(StrictModel):
    source_id: str
    summary: str = ""
    main_result: str | None = None
    read_mode: Literal["card", "full"] = "card"
    touches_collections: list[str] = Field(default_factory=list)
    touches_questions: list[str] = Field(default_factory=list)


class AgentPaperRQInput(StrictModel):
    source_id: str
    question: str = Field(
        min_length=1,
        description="A question the paper states or, if it states none, its own aim sentence. Never an implied question.",
    )
    quote_id: str = Field(min_length=1, description="Verbatim passage (q-) that states the question or aim")


class AgentCompareEvidence(StrictModel):
    id: str = Field(min_length=1, description="A passage (q-), finding (fn-), cited claim (fa-) or synthesis (sf-); a finding makes the cell tested, a passage only stated")
    result: str = Field(default="", description="Methods only: the value this evidence reports, e.g. 88.4")
    metric: str = Field(default="", description="What was measured, e.g. F1")
    dataset: str = Field(default="", description="On what data or sample")
    setting: str = Field(default="", description="Under which conditions, e.g. zero-shot")


class AgentCompareInput(StrictModel):
    rq_id: str = Field(min_length=1, description="The question (rq-) the candidates address")
    candidate: str = Field(min_length=1, description="An explanation or process (mo-) or a method (mt-)")
    capability: str = Field(default="", description="What the question asks a candidate to be able to do; reuse an existing name exactly. Leave empty to add only the candidate")
    capability_description: str = Field(default="", description="For a new capability: when it is met")
    value: Literal["", "yes", "partly", "no", "not_addressed"] = Field(default="", description="not_addressed = you read for it and found nothing; say in `note` what you read")
    note: str = Field(default="", max_length=600, description="One sentence: why this value")
    evidence: list[AgentCompareEvidence] = Field(default_factory=list, max_length=12, description="Required for yes, partly and no")


class AgentCompareShowInput(StrictModel):
    rq_id: str = Field(min_length=1, description="The question (rq-)")


class AgentMethodInput(StrictModel):
    source_id: str = Field(description="A source that uses, compares or introduces the method")
    quote_id: str = Field(min_length=1, description="Verbatim passage (q-) of this source that shows it")
    name: str = Field(default="", description="The usual name, without version or authors, e.g. BERT, thematic analysis")
    method_id: str = Field(default="", description="An existing method (mt-) instead of a name")
    aliases: list[str] = Field(default_factory=list, max_length=8, description="Other names and abbreviations of the same method, as the source writes them")
    description: str = Field(default="", description="One sentence: what it is, not how well it did here")
    introduced: bool = Field(default=False, description="True only if this source is where the method was first proposed")
    new: bool = Field(default=False, description="True to add it although similar names exist")


class AgentRQCoverageInput(StrictModel):
    source_id: str
    rq_id: str
    coverage: RQCoverageStatus
    note: str = ""
    quote_ids: list[str] = Field(default_factory=list, description="Passages that address the question; for transcripts, where no finding is recorded")


class AgentSummaryInput(StrictModel):
    source_id: str
    focus: str = Field(min_length=1)
    summary: str = Field(min_length=1)


class AgentWorkInput(StrictModel):
    title: str = ""
    authors: list[str] = Field(default_factory=list)
    year: int | None = None
    doi: str = ""
    reference_text: str = Field(min_length=1)
    source_id: str | None = Field(default=None, description="The source that cites this work; a library copy of the work is matched automatically")


class AgentFigureDescriptionInput(StrictModel):
    source_id: str
    fig_id: str
    description: str = Field(min_length=1)


class AgentProposalInput(StrictModel):
    kind: ProposalKind
    target_type: str = Field(description=(
        "edit: item | profile | card | collections | code_node | code_assignment; drop: item | code_node | code_assignment; "
        "link: item; inclusion: review_inclusion; refinement: source_block (text) or source (metadata); cluster_label: cluster"
    ))
    target_id: str = Field(description=(
        "ID of the target; profile: <source_id>:<field>; code_assignment: <code_id>:<quote_id>; review_inclusion: "
        "<review_id>:<source_id>; source_block: <source_id>:<block_id>; cluster: <cluster_id>:<group_id>"
    ))
    after: dict[str, Any]
    reason: str = ""
    score: float | None = None

    @field_validator("after")
    @classmethod
    def _no_forged_keys(cls, v: dict[str, Any]) -> dict[str, Any]:
        forbid_user_keys(v, "after")
        return v


class AgentBlindWriteInput(StrictModel):
    review_id: str
    source_id: str
    stance: Stance | None = None
    cells: dict[str, Any]

    @field_validator("cells")
    @classmethod
    def _no_forged_keys(cls, v: dict[str, Any]) -> dict[str, Any]:
        forbid_user_keys(v, "cells")
        return v


class AgentEvalFindingInput(StrictModel):
    review_id: str
    category: EvalCategory
    verdict_kind: str
    payload: dict[str, Any]
    ai_comment: str = ""

    @field_validator("payload")
    @classmethod
    def _no_forged_keys(cls, v: dict[str, Any]) -> dict[str, Any]:
        forbid_user_keys(v, "payload")
        return v


class AgentInboxFileInput(StrictModel):
    inbox_id: str = Field(min_length=1)
    title: str = ""
    authors: list[str] = Field(default_factory=list)
    year: int | None = None
    venue: str = ""
    doi: str = ""


class AgentVizSaveInput(StrictModel):
    slug: str = Field(min_length=1)
    title: str | None = None
    spec: dict[str, Any] | None = None
    patch: dict[str, Any] | None = None
    source_id: str | None = None
    collection_id: str | None = None
    prompt: str = ""
    reason: str = ""

    @field_validator("spec", "patch")
    @classmethod
    def _no_forged_keys(cls, v: dict[str, Any] | None) -> dict[str, Any] | None:
        if v is not None:
            forbid_user_keys(v, "spec/patch")
        return v

    @model_validator(mode="after")
    def _exactly_one_mode(self) -> "AgentVizSaveInput":
        if (self.spec is None) == (self.patch is None):
            raise ValueError("provide exactly one of 'spec' (full save) or 'patch' (incremental patch)")
        if self.spec is not None and (not self.title or not self.title.strip()):
            raise ValueError("title is required when saving a full 'spec'")
        if self.patch is not None and (self.source_id is not None or self.collection_id is not None):
            raise ValueError("source_id and collection_id are only valid with 'spec', not 'patch'")
        return self


class AgentNoteMarksInput(StrictModel):
    note_id: str
    marks: list[dict[str, Any]]

    @field_validator("marks")
    @classmethod
    def _no_forged_keys(cls, v: list[dict[str, Any]]) -> list[dict[str, Any]]:
        forbid_user_keys(v, "marks")
        return v


class AgentItemDropInput(StrictModel):
    item_id: str = Field(min_length=1)
    reason: str = ""


class AgentReviewIncludeInput(StrictModel):
    review_ref: str = Field(min_length=1)
    source_ref: str = Field(min_length=1)
    decision: Literal["include", "exclude", "maybe"]
    reason: str = ""


class AgentReviewRefInput(StrictModel):
    review_ref: str = Field(min_length=1)


class AgentVizExportInput(StrictModel):
    slug: str = Field(min_length=1)


class AgentCodeNodeInput(StrictModel):
    codebook_ref: str = Field(min_length=1)
    name: str = Field(min_length=1)
    parent_id: str | None = None
    definition: str = ""


class AgentCodeAssignInput(StrictModel):
    codebook_ref: str = Field(min_length=1)
    quote_id: str = Field(min_length=1)
    code_id: str = Field(min_length=1)
    note: str = ""


class AgentSourceReadInput(StrictModel):
    ref: str = Field(min_length=1, description="Source id or slug")
    file: str = Field(default="raw.md", description="Extracted Markdown file: 'raw.md' or 'tables/<name>.md'")
    start_line: int = Field(default=1, ge=1, description="1-indexed first line to read")
    end_line: int = Field(default=250, ge=1, description="1-indexed last line to read (max 400 lines per call)")


class AgentAnnotationInput(StrictModel):
    source_id: str = Field(min_length=1, description="Source id or slug (paper, transcript, manuscript, or attached material)")
    text: str = Field(min_length=1, description="Exact verbatim passage from raw.md or tables/*.md to highlight")
    page: int | None = Field(default=None, ge=1, description="Optional 1-based PDF page hint")
    color: Literal["yellow", "green", "red", "blue"] = Field(
        default="yellow",
        description="Highlight color: yellow (important), green (useful/support), red (doubt/issue), blue (question/unclear)",
    )
    note: str = Field(default="", max_length=4000, description="Annotation margin note explaining why this passage is highlighted")


class AgentNoteWriteInput(StrictModel):
    slug: str = Field(min_length=1, max_length=120, description="Target note slug or id (uniquified automatically when mode='create')")
    title: str = Field(default="", max_length=200, description="Note title (required or defaults to slug on create)")
    body_md: str = Field(min_length=1, max_length=50000, description="Markdown body to write or append (no remote embeds)")
    mode: Literal["create", "append", "replace"] = Field(
        default="create",
        description="create = new AI-owned note; append/replace = update an existing AI-owned note only (never overwrites human notes)",
    )
    project_id: str | None = Field(default=None, description="Optional synthesis project id or slug to attach the note to")


def _require_non_blank_opt(v: str | None) -> str | None:
    if v is not None and not v.strip():
        raise ValueError("must not be blank when provided")
    return v


class AgentSourceGetInput(StrictModel):
    ref: str | None = Field(default=None, description="Source id or slug to show; omit to list non-manuscript sources")
    offset: StrictInt | None = Field(default=None, ge=0, description="Pagination offset when listing sources")
    limit: StrictInt | None = Field(default=None, ge=1, description="Pagination limit when listing sources")

    @field_validator("ref")
    @classmethod
    def _ref_non_blank(cls, v: str | None) -> str | None:
        return _require_non_blank_opt(v)

    @model_validator(mode="after")
    def _check_mode(self) -> "AgentSourceGetInput":
        if self.ref is not None and (self.offset is not None or self.limit is not None):
            raise ValueError("offset/limit are only valid when listing sources (omit ref)")
        return self


class AgentKReadInput(StrictModel):
    item_id: str | None = Field(default=None, description="Knowledge item id to show; omit to list items")
    impact: StrictBool = Field(default=False, description="When true (requires item_id), return downstream items resting on it")
    kind: str | None = Field(default=None, description="Filter by item kind when listing")
    source_id: str | None = Field(default=None, description="Filter by source id or slug when listing")
    review_id: str | None = Field(default=None, description="Filter by review id or slug when listing")
    active_only: StrictBool | None = Field(default=None, description="When true, exclude retracted and rejected items when listing")
    compact: StrictBool = Field(default=False, description="When true in list mode, omit verbose current_sig and quote body text")
    offset: StrictInt | None = Field(default=None, ge=0, description="Pagination offset when listing")
    limit: StrictInt | None = Field(default=None, ge=1, description="Pagination limit when listing")

    @field_validator("item_id", "kind", "source_id", "review_id")
    @classmethod
    def _str_non_blank(cls, v: str | None) -> str | None:
        return _require_non_blank_opt(v)

    @model_validator(mode="after")
    def _check_mode(self) -> "AgentKReadInput":
        if self.item_id is not None:
            if any(v is not None for v in (self.kind, self.source_id, self.review_id, self.active_only, self.offset, self.limit)) or self.compact:
                raise ValueError("kind/source_id/review_id/active_only/compact/offset/limit are only valid when listing items (omit item_id)")
        elif self.impact:
            raise ValueError("impact=true requires item_id")
        return self


class AgentWorkspaceListInput(StrictModel):
    kind: Literal["clusters", "collections", "methods", "proposals", "questions", "rq_tracking", "reviews"]
    offset: StrictInt | None = Field(default=None, ge=0, description="Pagination offset (list kinds only)")
    limit: StrictInt | None = Field(default=None, ge=1, description="Pagination limit (list kinds only)")

    @model_validator(mode="after")
    def _check_mode(self) -> "AgentWorkspaceListInput":
        if self.kind == "rq_tracking" and (self.offset is not None or self.limit is not None):
            raise ValueError("offset/limit are not valid for kind='rq_tracking'")
        return self


class AgentReviewGridInput(StrictModel):
    review_ref: str = Field(min_length=1, description="Literature review id or slug")
    view: Literal["summary", "rows", "full"] = Field(
        default="rows",
        description="summary = review metadata, question_labels, counts & syntheses; rows = compact paginated rows (default); full = full unstripped rows",
    )
    offset: StrictInt | None = Field(default=None, ge=0, description="Pagination offset for rows")
    limit: StrictInt | None = Field(default=None, ge=1, description="Pagination limit for rows")
    include_critiques: StrictBool | None = Field(
        default=None,
        description="Include paper-level critiques (defaults to true when review.appraisal is enabled and view != 'summary')",
    )

    @field_validator("review_ref")
    @classmethod
    def _ref_non_blank(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("must not be blank")
        return v

    @model_validator(mode="after")
    def _check_mode(self) -> "AgentReviewGridInput":
        if self.view == "summary" and (self.offset is not None or self.limit is not None):
            raise ValueError("offset/limit are not valid for view='summary'")
        return self


class AgentBlindClaimsInput(StrictModel):
    source_ref: str | None = Field(default=None, description="Optional source id or slug filter")
    source_id: str | None = Field(default=None, description="Alias for source_ref (backward compatibility)")
    item_id: str | None = Field(default=None, description="Optional single knowledge item id filter")
    offset: StrictInt | None = Field(default=None, ge=0, description="Pagination offset")
    limit: StrictInt | None = Field(default=None, ge=1, description="Pagination limit")

    @field_validator("source_ref", "source_id", "item_id")
    @classmethod
    def _str_non_blank(cls, v: str | None) -> str | None:
        return _require_non_blank_opt(v)


class AgentEvalReadInput(StrictModel):
    view: Literal["evaluation", "citations", "rubrics"] | None = Field(
        default=None, description="rubrics (default if eval_ref omitted) | evaluation (default with eval_ref) | citations"
    )
    eval_ref: str | None = Field(default=None, description="Evaluation id or slug (required for evaluation/citations)")
    citation_ids: list[str] | None = Field(default=None, description="Optional citation_id filter for view='citations'")

    @field_validator("eval_ref")
    @classmethod
    def _ref_non_blank(cls, v: str | None) -> str | None:
        return _require_non_blank_opt(v)

    @model_validator(mode="after")
    def _check_mode(self) -> "AgentEvalReadInput":
        eff = self.view if self.view is not None else ("evaluation" if self.eval_ref is not None else "rubrics")
        if eff == "rubrics":
            if self.eval_ref is not None or self.citation_ids is not None:
                raise ValueError("view='rubrics' takes no eval_ref or citation_ids")
        else:
            if self.eval_ref is None:
                raise ValueError(f"eval_ref is required for view={eff!r}")
            if eff == "evaluation" and self.citation_ids is not None:
                raise ValueError("citation_ids is only valid with view='citations'")
        return self


class AgentCodeReadInput(StrictModel):
    codebook_ref: str | None = Field(default=None, description="Codebook id or slug; omit to list codebooks")
    view: Literal["tree", "style"] | None = Field(default=None, description="tree (default) | style")
    source_id: str | None = Field(default=None, description="Optional source id or slug filter for view='tree'")
    max_examples: StrictInt | None = Field(default=None, ge=1, description="Optional max examples (clamped to 1..10) for view='style'")

    @field_validator("codebook_ref", "source_id")
    @classmethod
    def _str_non_blank(cls, v: str | None) -> str | None:
        return _require_non_blank_opt(v)

    @model_validator(mode="after")
    def _check_mode(self) -> "AgentCodeReadInput":
        if self.codebook_ref is None:
            if any(v is not None for v in (self.view, self.source_id, self.max_examples)):
                raise ValueError("codebook_ref is required when view, source_id, or max_examples is set")
            return self
        eff = self.view or "tree"
        if eff == "style" and self.source_id is not None:
            raise ValueError("source_id is only valid with view='tree'")
        if eff == "tree" and self.max_examples is not None:
            raise ValueError("max_examples is only valid with view='style'")
        return self


class AgentVizReadInput(StrictModel):
    slug: str | None = Field(default=None, description="Visualization slug to inspect; omit to list visualizations")
    offset: StrictInt | None = Field(default=None, ge=0, description="Pagination offset when listing visualizations")
    limit: StrictInt | None = Field(default=None, ge=1, description="Pagination limit when listing visualizations")

    @field_validator("slug")
    @classmethod
    def _slug_non_blank(cls, v: str | None) -> str | None:
        return _require_non_blank_opt(v)

    @model_validator(mode="after")
    def _check_mode(self) -> "AgentVizReadInput":
        if self.slug is not None and (self.offset is not None or self.limit is not None):
            raise ValueError("offset/limit are only valid when listing visualizations (omit slug)")
        return self


class AgentNoteReadInput(StrictModel):
    note_ref: str | None = Field(default=None, description="Note id or slug to read; omit to list research notes")
    offset: StrictInt | None = Field(default=None, ge=0, description="Pagination offset when listing notes")
    limit: StrictInt | None = Field(default=None, ge=1, description="Pagination limit when listing notes")

    @field_validator("note_ref")
    @classmethod
    def _ref_non_blank(cls, v: str | None) -> str | None:
        return _require_non_blank_opt(v)

    @model_validator(mode="after")
    def _check_mode(self) -> "AgentNoteReadInput":
        if self.note_ref is not None and (self.offset is not None or self.limit is not None):
            raise ValueError("offset/limit are only valid when listing notes (omit note_ref)")
        return self

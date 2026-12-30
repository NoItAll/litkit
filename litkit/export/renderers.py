"""Facade re-exporting all 21 artifact exporters and registering them in the export registry."""
from __future__ import annotations

from ._md import (
    _check_badge,
    _claim_type_label,
    _claim_type_labels_map,
    _esc_md_label,
    _frontmatter,
    _grade_rows,
    _inline,
    _item_kind_label,
    _md_table,
    _note_export_relpath,
    _origin_note,
    _owner_label,
    _prefixed_blockquote,
    _quote_block,
    _render_quote_sections,
    _resolve_wikilinks,
    _safe_loc_int,
    _source_labels_map,
)
from .knowledge import (
    export_annotations,
    export_collection,
    export_item,
    export_methods,
    export_quotes,
    export_single_quote,
    export_source,
    export_study,
    export_work,
)
from .registry import register_exporter
from .reviews import (
    _DOC_TYPE_LABELS,
    _EVAL_CATEGORY_LABELS,
    _EVAL_VERDICT_LABELS,
    export_comparison,
    export_evaluation,
    export_open_questions,
    export_review,
    export_rq_tracking,
    export_rubric,
)
from .workspace import (
    export_chat,
    export_cluster,
    export_codebook,
    export_note,
    export_synth_project,
    export_viz,
)

__all__ = [
    "_DOC_TYPE_LABELS",
    "_EVAL_CATEGORY_LABELS",
    "_EVAL_VERDICT_LABELS",
    "_check_badge",
    "_claim_type_label",
    "_claim_type_labels_map",
    "_esc_md_label",
    "_frontmatter",
    "_grade_rows",
    "_inline",
    "_item_kind_label",
    "_md_table",
    "_note_export_relpath",
    "_origin_note",
    "_owner_label",
    "_prefixed_blockquote",
    "_quote_block",
    "_render_quote_sections",
    "_resolve_wikilinks",
    "_safe_loc_int",
    "_source_labels_map",
    "export_annotations",
    "export_chat",
    "export_cluster",
    "export_codebook",
    "export_collection",
    "export_comparison",
    "export_evaluation",
    "export_item",
    "export_methods",
    "export_note",
    "export_open_questions",
    "export_quotes",
    "export_review",
    "export_rq_tracking",
    "export_rubric",
    "export_single_quote",
    "export_source",
    "export_study",
    "export_synth_project",
    "export_viz",
    "export_work",
    "register_all",
]


def _source_exporter(expected_kind: str):
    def _export(ws, entity_id, **opts):
        return export_source(ws, entity_id, expected_kind=expected_kind, **opts)

    return _export


def register_all() -> None:
    for kind in ("paper", "transcript", "resource", "manuscript"):
        register_exporter(kind, _source_exporter(kind))
    register_exporter("item", export_item)
    register_exporter("quote", export_single_quote)
    register_exporter("quotes", export_quotes)
    register_exporter("methods", export_methods)
    register_exporter("work", export_work)
    register_exporter("study", export_study)
    register_exporter("collection", export_collection)
    register_exporter("annotations", export_annotations)
    register_exporter("cluster", export_cluster)
    register_exporter("rq-cluster", export_cluster)
    register_exporter("codebook", export_codebook)
    register_exporter("rq-tracking", export_rq_tracking)
    register_exporter("questions", export_open_questions)
    register_exporter("comparison", export_comparison)
    register_exporter("viz", export_viz)
    register_exporter("review", export_review)
    register_exporter("evaluation", export_evaluation)
    register_exporter("rubric", export_rubric)
    register_exporter("project", export_synth_project)
    register_exporter("note", export_note)
    register_exporter("chat", export_chat)

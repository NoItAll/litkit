"""Versioned SQLite DDL for litkit (.litkit/litkit.db)."""
from __future__ import annotations

SCHEMA_VERSION = 14

_ACTOR_CHK = "IN ('human', 'agent')"
_STATE_CHK = "IN ('unchecked', 'objection', 'checked', 'rejected', 'expired')"

DDL = f"""
CREATE TABLE IF NOT EXISTS meta_schema (
  version     INTEGER PRIMARY KEY,
  applied_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studies (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  profile_json TEXT NOT NULL DEFAULT '{{}}',
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  id                TEXT PRIMARY KEY,
  slug              TEXT NOT NULL UNIQUE,
  kind              TEXT NOT NULL CHECK (kind IN ('paper', 'transcript', 'manuscript')),
  resource_kind     TEXT CHECK (resource_kind IS NULL OR resource_kind IN ('transcript', 'code', 'table', 'appendix', 'data', 'other')),
  parent_source_id  TEXT REFERENCES sources(id) ON DELETE CASCADE,
  follows_source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  study_id          TEXT REFERENCES studies(id) ON DELETE SET NULL,
  title             TEXT NOT NULL,
  authors_json      TEXT NOT NULL DEFAULT '[]',
  year              INTEGER,
  venue             TEXT NOT NULL DEFAULT '',
  venue_raw         TEXT NOT NULL DEFAULT '',
  doi               TEXT NOT NULL DEFAULT '',
  pages             INTEGER NOT NULL DEFAULT 0,
  page_labels_json  TEXT,
  page_offset       INTEGER,
  lines             INTEGER NOT NULL DEFAULT 0,
  extractor         TEXT NOT NULL DEFAULT '',
  media_hashes_json TEXT NOT NULL DEFAULT '{{}}',
  owner             TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor      TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model      TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  approved_at       TEXT,
  card_json         TEXT,
  card_owner        TEXT CHECK (card_owner IS NULL OR card_owner {_ACTOR_CHK}),
  card_origin_actor TEXT CHECK (card_origin_actor IS NULL OR card_origin_actor {_ACTOR_CHK}),
  card_origin_model TEXT,
  card_approved_at  TEXT
);

CREATE TABLE IF NOT EXISTS source_blocks (
  source_id   TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  block_id    TEXT NOT NULL,
  page        INTEGER,
  line_start  INTEGER,
  line_end    INTEGER,
  section     TEXT NOT NULL DEFAULT '',
  speaker     TEXT NOT NULL DEFAULT '',
  text        TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'paragraph',
  PRIMARY KEY (source_id, block_id)
);

CREATE TABLE IF NOT EXISTS source_figures (
  source_id         TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  fig_id            TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('figure', 'table')),
  label             TEXT NOT NULL DEFAULT '',
  page              INTEGER,
  caption           TEXT NOT NULL DEFAULT '',
  image_path        TEXT,
  table_md_path     TEXT,
  ai_description    TEXT,
  description_model TEXT,
  mentions_json     TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (source_id, fig_id)
);

CREATE TABLE IF NOT EXISTS collections (
  id          TEXT PRIMARY KEY,
  parent_id   TEXT REFERENCES collections(id) ON DELETE SET NULL,
  name        TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS synth_projects (
  id          TEXT PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scope_json  TEXT NOT NULL DEFAULT '{{}}',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_collections (
  source_id     TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  reason        TEXT NOT NULL DEFAULT '',
  owner         TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor  TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model  TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  approved_at   TEXT,
  PRIMARY KEY (source_id, collection_id)
);

CREATE TABLE IF NOT EXISTS quotes (
  id           TEXT PRIMARY KEY,
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  text         TEXT NOT NULL,
  locator_type TEXT NOT NULL DEFAULT 'page' CHECK (locator_type IN ('page', 'line', 'figure', 'table')),
  locator      TEXT NOT NULL DEFAULT '',
  page         INTEGER,
  lines_json   TEXT,
  speaker      TEXT NOT NULL DEFAULT '',
  rects_json   TEXT NOT NULL DEFAULT '[]',
  block_id     TEXT,
  label        TEXT NOT NULL DEFAULT '',
  note         TEXT NOT NULL DEFAULT '',
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  check_state  TEXT NOT NULL DEFAULT 'unchecked' CHECK (check_state {_STATE_CHK}),
  check_sig    TEXT,
  check_note   TEXT
);

CREATE TABLE IF NOT EXISTS source_profile_fields (
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  field        TEXT NOT NULL,
  value        TEXT NOT NULL,
  quote_id     TEXT REFERENCES quotes(id) ON DELETE SET NULL,
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  check_state  TEXT NOT NULL DEFAULT 'unchecked' CHECK (check_state {_STATE_CHK}),
  check_sig    TEXT,
  check_note   TEXT,
  PRIMARY KEY (source_id, field)
);

CREATE TABLE IF NOT EXISTS source_types (
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  label        TEXT NOT NULL,
  quote_id     TEXT REFERENCES quotes(id) ON DELETE SET NULL,
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  check_state  TEXT NOT NULL DEFAULT 'unchecked' CHECK (check_state {_STATE_CHK}),
  check_sig    TEXT,
  check_note   TEXT,
  PRIMARY KEY (source_id, label)
);

CREATE TABLE IF NOT EXISTS source_paper_rqs (
  id           TEXT PRIMARY KEY,
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  question     TEXT NOT NULL,
  quote_id     TEXT REFERENCES quotes(id) ON DELETE SET NULL,
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  check_state  TEXT NOT NULL DEFAULT 'unchecked' CHECK (check_state {_STATE_CHK}),
  check_sig    TEXT,
  check_note   TEXT
);

CREATE TABLE IF NOT EXISTS source_summaries (
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  focus_slug   TEXT NOT NULL,
  focus        TEXT NOT NULL,
  summary      TEXT NOT NULL,
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  PRIMARY KEY (source_id, focus_slug)
);

CREATE TABLE IF NOT EXISTS annotations (
  id           TEXT PRIMARY KEY,
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  page         INTEGER,
  rects_json   TEXT NOT NULL DEFAULT '[]',
  text         TEXT NOT NULL DEFAULT '',
  color        TEXT NOT NULL DEFAULT 'yellow' CHECK (color IN ('yellow', 'green', 'red', 'blue')),
  note         TEXT NOT NULL DEFAULT '',
  block_id     TEXT,
  section      TEXT NOT NULL DEFAULT '',
  owner        TEXT NOT NULL DEFAULT 'human' CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL DEFAULT 'human' CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  approved_at  TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS works (
  id                TEXT PRIMARY KEY,
  slug              TEXT NOT NULL UNIQUE,
  title             TEXT NOT NULL DEFAULT '',
  authors_json      TEXT NOT NULL DEFAULT '[]',
  year              INTEGER,
  doi               TEXT NOT NULL DEFAULT '',
  reference_text    TEXT NOT NULL DEFAULT '',
  matched_source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  cited_in_json     TEXT NOT NULL DEFAULT '[]',
  notes_md          TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS rubrics (
  id            TEXT PRIMARY KEY,
  slug          TEXT NOT NULL UNIQUE,
  title         TEXT NOT NULL,
  scale_json    TEXT NOT NULL DEFAULT '[]',
  criteria_json TEXT NOT NULL DEFAULT '[]',
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reviews (
  id                   TEXT PRIMARY KEY,
  slug                 TEXT NOT NULL UNIQUE,
  kind                 TEXT NOT NULL CHECK (kind IN ('review', 'evaluation')),
  title                TEXT NOT NULL,
  scope_json           TEXT NOT NULL DEFAULT '{{}}',
  criteria_json        TEXT NOT NULL DEFAULT '{{}}',
  columns_json         TEXT NOT NULL DEFAULT '[]',
  questions_json       TEXT NOT NULL DEFAULT '[]',
  leads_json           TEXT NOT NULL DEFAULT '[]',
  appraisal            INTEGER NOT NULL DEFAULT 0 CHECK (appraisal IN (0, 1)),
  manuscript_source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  rubric_id            TEXT REFERENCES rubrics(id) ON DELETE SET NULL,
  draft_label          TEXT NOT NULL DEFAULT '',
  doc_type             TEXT NOT NULL DEFAULT 'manuscript' CHECK (doc_type IN ('expose', 'manuscript', 'thesis', 'artifacts', 'other')),
  overall_grade        TEXT NOT NULL DEFAULT '',
  overall_comment      TEXT NOT NULL DEFAULT '',
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS note_folders (
  id         TEXT PRIMARY KEY,
  parent_id  TEXT REFERENCES note_folders(id) ON DELETE SET NULL,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notes (
  id                  TEXT PRIMARY KEY,
  slug                TEXT NOT NULL UNIQUE,
  title               TEXT NOT NULL,
  body_md             TEXT NOT NULL DEFAULT '',
  marks_json          TEXT NOT NULL DEFAULT '[]',
  project_id          TEXT REFERENCES synth_projects(id) ON DELETE SET NULL,
  folder_id           TEXT REFERENCES note_folders(id) ON DELETE SET NULL,
  include_in_evidence INTEGER NOT NULL DEFAULT 0 CHECK (include_in_evidence IN (0, 1)),
  owner               TEXT NOT NULL DEFAULT 'human' CHECK (owner {_ACTOR_CHK}),
  origin_actor        TEXT NOT NULL DEFAULT 'human' CHECK (origin_actor {_ACTOR_CHK}),
  origin_model        TEXT,
  approved_at         TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS note_versions (
  id          TEXT PRIMARY KEY,
  note_id     TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  version_no  INTEGER NOT NULL,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  title       TEXT NOT NULL,
  body_md     TEXT NOT NULL,
  body_hash   TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  UNIQUE(note_id, version_no)
);

CREATE TABLE IF NOT EXISTS items (
  id               TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('cited', 'finding', 'synthesized', 'model', 'question')),
  statement        TEXT NOT NULL,
  source_id        TEXT REFERENCES sources(id) ON DELETE SET NULL,
  about_work_id    TEXT REFERENCES works(id) ON DELETE SET NULL,
  about_source_id  TEXT REFERENCES sources(id) ON DELETE SET NULL,
  stance           TEXT CHECK (stance IS NULL OR stance IN ('supports', 'contests', 'mixed')),
  design           TEXT NOT NULL DEFAULT '',
  sample_n         TEXT NOT NULL DEFAULT '',
  scope_text       TEXT NOT NULL DEFAULT '',
  method           TEXT NOT NULL DEFAULT '',
  predicts         TEXT NOT NULL DEFAULT '',
  model_type       TEXT NOT NULL DEFAULT '' CHECK (model_type IN ('', 'explanation', 'process')),
  expected_answer  TEXT NOT NULL DEFAULT '',
  study_id         TEXT REFERENCES studies(id) ON DELETE SET NULL,
  review_id        TEXT REFERENCES reviews(id) ON DELETE SET NULL,
  review_col       TEXT NOT NULL DEFAULT '',
  project_id       TEXT REFERENCES synth_projects(id) ON DELETE SET NULL,
  from_note_id     TEXT REFERENCES notes(id) ON DELETE SET NULL,
  from_text        TEXT NOT NULL DEFAULT '',
  grade_json       TEXT,
  free_text        TEXT NOT NULL DEFAULT '',
  inputs_sig       TEXT,
  verifier_json    TEXT,
  owner            TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor     TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model     TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  approved_at      TEXT,
  check_state      TEXT NOT NULL DEFAULT 'unchecked' CHECK (check_state {_STATE_CHK}),
  check_sig        TEXT,
  check_note       TEXT,
  retracted        INTEGER NOT NULL DEFAULT 0 CHECK (retracted IN (0, 1)),
  retracted_at     TEXT,
  retracted_reason TEXT
);

CREATE TABLE IF NOT EXISTS source_rq_coverage (
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  rq_id        TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  coverage     TEXT NOT NULL CHECK (coverage IN ('addressed', 'not_addressed')),
  note         TEXT NOT NULL DEFAULT '',
  quote_ids_json TEXT NOT NULL DEFAULT '[]',
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  check_state  TEXT NOT NULL DEFAULT 'unchecked' CHECK (check_state {_STATE_CHK}),
  check_sig    TEXT,
  check_note   TEXT,
  PRIMARY KEY (source_id, rq_id)
);

CREATE TABLE IF NOT EXISTS item_quotes (
  item_id  TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, quote_id)
);

CREATE TABLE IF NOT EXISTS methods (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  description  TEXT NOT NULL DEFAULT '',
  source_id    TEXT REFERENCES sources(id) ON DELETE SET NULL, -- the source that introduced it
  merged_into  TEXT REFERENCES methods(id) ON DELETE CASCADE,
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT
);

CREATE TABLE IF NOT EXISTS method_quotes (
  method_id TEXT NOT NULL REFERENCES methods(id) ON DELETE CASCADE,
  quote_id  TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  removed   INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
  PRIMARY KEY (method_id, quote_id)
);

CREATE TABLE IF NOT EXISTS compare_rows ( -- candidates of a question
  id           TEXT PRIMARY KEY,
  rq_id        TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  item_id      TEXT REFERENCES items(id) ON DELETE CASCADE,
  method_id    TEXT REFERENCES methods(id) ON DELETE CASCADE,
  removed      INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  CHECK ((item_id IS NULL) != (method_id IS NULL))
);

CREATE TABLE IF NOT EXISTS compare_columns ( -- capabilities a question asks for
  id           TEXT PRIMARY KEY,
  rq_id        TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  type         TEXT NOT NULL CHECK (type IN ('explanation', 'process', 'method')),
  name         TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  essential    INTEGER NOT NULL DEFAULT 0 CHECK (essential IN (0, 1)),
  removed      INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT
);

CREATE TABLE IF NOT EXISTS compare_cells (
  row_id       TEXT NOT NULL REFERENCES compare_rows(id) ON DELETE CASCADE,
  column_id    TEXT NOT NULL REFERENCES compare_columns(id) ON DELETE CASCADE,
  value        TEXT NOT NULL CHECK (value IN ('yes', 'partly', 'no', 'not_addressed')),
  note         TEXT NOT NULL DEFAULT '',
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  check_state  TEXT NOT NULL DEFAULT 'unchecked' CHECK (check_state {_STATE_CHK}),
  check_sig    TEXT,
  check_note   TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (row_id, column_id)
);

CREATE TABLE IF NOT EXISTS compare_evidence (
  id        TEXT PRIMARY KEY,
  row_id    TEXT NOT NULL,
  column_id TEXT NOT NULL,
  quote_id  TEXT REFERENCES quotes(id) ON DELETE CASCADE,
  item_id   TEXT REFERENCES items(id) ON DELETE CASCADE,
  position  INTEGER NOT NULL DEFAULT 0,
  result    TEXT NOT NULL DEFAULT '', -- reported value of a method, and the conditions it was measured under
  metric    TEXT NOT NULL DEFAULT '',
  dataset   TEXT NOT NULL DEFAULT '',
  setting   TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (row_id, column_id) REFERENCES compare_cells(row_id, column_id) ON DELETE CASCADE,
  CHECK ((quote_id IS NULL) != (item_id IS NULL))
);

CREATE TABLE IF NOT EXISTS item_relations (
  src_item_id  TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  rel          TEXT NOT NULL CHECK (rel IN ('supports', 'contests', 'answers', 'about')),
  dst_item_id  TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  PRIMARY KEY (src_item_id, rel, dst_item_id)
);

CREATE TABLE IF NOT EXISTS item_paper_rqs (
  item_id      TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  paper_rq_id  TEXT NOT NULL REFERENCES source_paper_rqs(id) ON DELETE CASCADE,
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  PRIMARY KEY (item_id, paper_rq_id)
);

CREATE TABLE IF NOT EXISTS item_objections (
  id         TEXT PRIMARY KEY,
  item_id    TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  who        TEXT NOT NULL,
  why        TEXT NOT NULL,
  ref        TEXT NOT NULL DEFAULT '',
  sig        TEXT NOT NULL DEFAULT '',
  settled    INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clusters (
  id           TEXT PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE,
  kind         TEXT NOT NULL CHECK (kind IN ('claims', 'quotes', 'rqs')),
  title        TEXT NOT NULL,
  scope_json   TEXT NOT NULL DEFAULT '{{}}',
  method       TEXT NOT NULL DEFAULT 'tfidf',
  tree_json    TEXT NOT NULL DEFAULT '{{}}',
  groups_json  TEXT NOT NULL DEFAULT '[]',
  also_in_json TEXT NOT NULL DEFAULT '{{}}',
  dropped_json TEXT NOT NULL DEFAULT '[]',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS codebooks (
  id           TEXT PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE,
  title        TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  scope_json   TEXT NOT NULL DEFAULT '{{}}',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS code_nodes (
  id           TEXT PRIMARY KEY,
  codebook_id  TEXT NOT NULL REFERENCES codebooks(id) ON DELETE CASCADE,
  parent_id    TEXT REFERENCES code_nodes(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  definition   TEXT NOT NULL DEFAULT '',
  color        TEXT NOT NULL DEFAULT '',
  sort_order   INTEGER NOT NULL DEFAULT 0,
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  check_state  TEXT NOT NULL DEFAULT 'unchecked' CHECK (check_state {_STATE_CHK}),
  check_sig    TEXT,
  check_note   TEXT
);

CREATE TABLE IF NOT EXISTS code_assignments (
  code_id      TEXT NOT NULL REFERENCES code_nodes(id) ON DELETE CASCADE,
  quote_id     TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  note         TEXT NOT NULL DEFAULT '',
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  check_state  TEXT NOT NULL DEFAULT 'unchecked' CHECK (check_state {_STATE_CHK}),
  check_sig    TEXT,
  check_note   TEXT,
  PRIMARY KEY (code_id, quote_id)
);

CREATE TABLE IF NOT EXISTS paper_maps (
  id           TEXT PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE,
  title        TEXT NOT NULL,
  axes_json    TEXT NOT NULL DEFAULT '{{}}',
  summary_mode TEXT NOT NULL DEFAULT 'default' CHECK (summary_mode IN ('default', 'targeted')),
  focus        TEXT NOT NULL DEFAULT '',
  scope_json   TEXT NOT NULL DEFAULT '{{}}',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS visualizations (
  id            TEXT PRIMARY KEY,
  slug          TEXT NOT NULL UNIQUE,
  title         TEXT NOT NULL,
  scope_json    TEXT NOT NULL DEFAULT '{{}}',
  source_id     TEXT REFERENCES sources(id) ON DELETE SET NULL,
  collection_id TEXT REFERENCES collections(id) ON DELETE SET NULL,
  prompt        TEXT NOT NULL DEFAULT '',
  spec_json     TEXT NOT NULL DEFAULT '{{}}',
  owner         TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor  TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model  TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  approved_at   TEXT
);

CREATE TABLE IF NOT EXISTS review_inclusions (
  review_id    TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  decision     TEXT NOT NULL CHECK (decision IN ('include', 'exclude', 'maybe')),
  reason       TEXT NOT NULL DEFAULT '',
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  PRIMARY KEY (review_id, source_id)
);

CREATE TABLE IF NOT EXISTS blind_extractions (
  review_id  TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  source_id  TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  stance     TEXT CHECK (stance IS NULL OR stance IN ('supports', 'contests', 'mixed')),
  cells_json TEXT NOT NULL DEFAULT '{{}}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (review_id, source_id)
);

CREATE TABLE IF NOT EXISTS evaluation_findings (
  id           TEXT PRIMARY KEY,
  review_id    TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  category     TEXT NOT NULL CHECK (category IN ('cited_claims', 'own_results', 'materials', 'quality', 'draft_followup')),
  verdict_kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{{}}',
  ai_comment   TEXT NOT NULL DEFAULT '',
  base_sig     TEXT NOT NULL,
  owner        TEXT NOT NULL CHECK (owner {_ACTOR_CHK}),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  approved_at  TEXT,
  check_state  TEXT NOT NULL DEFAULT 'unchecked' CHECK (check_state {_STATE_CHK}),
  check_sig    TEXT,
  check_note   TEXT
);

CREATE TABLE IF NOT EXISTS evaluation_rubric_marks (
  review_id     TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  criterion_key TEXT NOT NULL,
  mark          TEXT NOT NULL,
  comment       TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (review_id, criterion_key)
);

CREATE TABLE IF NOT EXISTS manuscript_citations (
  id                TEXT PRIMARY KEY,
  source_id         TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  entry_type        TEXT NOT NULL CHECK (entry_type IN ('occurrence', 'bib_only', 'missing_bib')),
  style             TEXT NOT NULL DEFAULT 'author_year',
  ref_key           TEXT NOT NULL,
  ref_text          TEXT NOT NULL DEFAULT '',
  authors_json      TEXT NOT NULL DEFAULT '[]',
  year              INTEGER,
  title             TEXT NOT NULL DEFAULT '',
  doi               TEXT NOT NULL DEFAULT '',
  matched_source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  page              INTEGER,
  line_no           INTEGER,
  section           TEXT NOT NULL DEFAULT '',
  citing_text       TEXT NOT NULL DEFAULT '',
  quoted_text       TEXT NOT NULL DEFAULT '',
  quote_match       TEXT NOT NULL DEFAULT '' CHECK (quote_match IN ('', 'exact', 'mismatch')),
  flags_json        TEXT NOT NULL DEFAULT '[]',
  ref_freq          INTEGER NOT NULL DEFAULT 1,
  finding_id        TEXT REFERENCES evaluation_findings(id) ON DELETE SET NULL,
  created_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chats (
  id                 TEXT PRIMARY KEY,
  kind               TEXT NOT NULL CHECK (kind IN ('reader', 'synth', 'manuscript')),
  source_id          TEXT REFERENCES sources(id) ON DELETE CASCADE,
  project_id         TEXT REFERENCES synth_projects(id) ON DELETE SET NULL,
  title              TEXT NOT NULL DEFAULT '',
  scope_json         TEXT NOT NULL DEFAULT '{{}}',
  note_id            TEXT REFERENCES notes(id) ON DELETE SET NULL,
  session_id         TEXT,
  model              TEXT NOT NULL DEFAULT '',
  thinking           TEXT NOT NULL DEFAULT '',
  session_policy_sig TEXT NOT NULL DEFAULT '',
  propose_enabled    INTEGER NOT NULL DEFAULT 0 CHECK (propose_enabled IN (0, 1)),
  context_state_json TEXT NOT NULL DEFAULT '{{}}',
  saved_items_json   TEXT NOT NULL DEFAULT '[]',
  messages_json      TEXT NOT NULL DEFAULT '[]',
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proposals (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('edit', 'link', 'drop', 'inclusion', 'refinement', 'cluster_label')),
  target_type  TEXT NOT NULL,
  target_id    TEXT NOT NULL,
  before_json  TEXT,
  after_json   TEXT NOT NULL DEFAULT '{{}}',
  reason       TEXT NOT NULL DEFAULT '',
  score        REAL,
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'dismissed')),
  origin_actor TEXT NOT NULL CHECK (origin_actor {_ACTOR_CHK}),
  origin_model TEXT,
  created_at   TEXT NOT NULL,
  resolved_at  TEXT
);

CREATE TABLE IF NOT EXISTS dismissals (
  kind       TEXT NOT NULL,
  target_id  TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, target_id)
);

CREATE TABLE IF NOT EXISTS search_units (
  unit_id    TEXT PRIMARY KEY,
  unit_type  TEXT NOT NULL CHECK (unit_type IN ('source', 'chunk', 'figure', 'item', 'note')),
  unit_kind  TEXT NOT NULL,
  source_id  TEXT REFERENCES sources(id) ON DELETE CASCADE,
  ref_id     TEXT NOT NULL,
  page       INTEGER,
  section    TEXT NOT NULL DEFAULT '',
  text       TEXT NOT NULL,
  embed_text TEXT NOT NULL,
  embed_hash TEXT NOT NULL,
  is_blind   INTEGER NOT NULL DEFAULT 0 CHECK (is_blind IN (0, 1)),
  is_active  INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
);

CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  unit_id UNINDEXED,
  text,
  tokenize='porter unicode61'
);

CREATE TABLE IF NOT EXISTS embeddings (
  key        TEXT PRIMARY KEY,
  provider   TEXT NOT NULL,
  model      TEXT NOT NULL,
  dim        INTEGER NOT NULL CHECK (dim > 0),
  vec        BLOB NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id         TEXT PRIMARY KEY,
  cmd        TEXT NOT NULL,
  args_text  TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL CHECK (status IN ('running', 'done', 'error', 'stopped')),
  session_id TEXT,
  model      TEXT,
  started_at TEXT NOT NULL,
  ended_at   TEXT,
  output_md  TEXT NOT NULL DEFAULT '',
  tools_json TEXT NOT NULL DEFAULT '[]'
);

-- A subagent writes under its own session: Undo of a job or chat finds it through its parent.
CREATE TABLE IF NOT EXISTS session_parents (
  session_id TEXT PRIMARY KEY,
  parent_id  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS revisions (
  rev_id            INTEGER PRIMARY KEY AUTOINCREMENT,
  at                TEXT NOT NULL,
  actor             TEXT NOT NULL CHECK (actor {_ACTOR_CHK}),
  session_id        TEXT,
  job_id            TEXT,
  tool              TEXT,
  summary           TEXT NOT NULL DEFAULT '',
  deltas_json       TEXT NOT NULL DEFAULT '[]',
  reverted_by_rev_id INTEGER REFERENCES revisions(rev_id)
);

CREATE INDEX IF NOT EXISTS idx_sources_kind ON sources(kind);
CREATE INDEX IF NOT EXISTS idx_sources_parent ON sources(parent_source_id);
CREATE INDEX IF NOT EXISTS idx_ms_cit_source ON manuscript_citations(source_id, entry_type);
CREATE INDEX IF NOT EXISTS idx_quotes_source ON quotes(source_id);
CREATE INDEX IF NOT EXISTS idx_items_kind_owner ON items(kind, owner);
CREATE INDEX IF NOT EXISTS idx_items_source ON items(source_id);
CREATE INDEX IF NOT EXISTS idx_item_quotes_quote ON item_quotes(quote_id);
CREATE INDEX IF NOT EXISTS idx_method_quotes_quote ON method_quotes(quote_id);
CREATE INDEX IF NOT EXISTS idx_compare_rows_rq ON compare_rows(rq_id);
CREATE INDEX IF NOT EXISTS idx_compare_columns_rq ON compare_columns(rq_id);
CREATE INDEX IF NOT EXISTS idx_compare_evidence_cell ON compare_evidence(row_id, column_id);
CREATE INDEX IF NOT EXISTS idx_compare_evidence_quote ON compare_evidence(quote_id);
CREATE INDEX IF NOT EXISTS idx_compare_evidence_item ON compare_evidence(item_id);
CREATE INDEX IF NOT EXISTS idx_item_rel_dst ON item_relations(dst_item_id);
CREATE INDEX IF NOT EXISTS idx_item_paper_rqs_rq ON item_paper_rqs(paper_rq_id);
CREATE INDEX IF NOT EXISTS idx_proposals_status_kind ON proposals(status, kind);
CREATE INDEX IF NOT EXISTS idx_revisions_session ON revisions(session_id);
CREATE INDEX IF NOT EXISTS idx_revisions_job ON revisions(job_id);
CREATE INDEX IF NOT EXISTS idx_search_units_filter ON search_units(unit_type, source_id, is_blind, is_active);
CREATE INDEX IF NOT EXISTS idx_embeddings_pm ON embeddings(provider, model);
CREATE INDEX IF NOT EXISTS idx_code_nodes_cb_parent ON code_nodes(codebook_id, parent_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_code_assign_quote ON code_assignments(quote_id);
CREATE INDEX IF NOT EXISTS idx_code_assign_code_state ON code_assignments(code_id, check_state);
CREATE INDEX IF NOT EXISTS idx_note_folders_parent ON note_folders(parent_id);
CREATE INDEX IF NOT EXISTS idx_note_versions_note ON note_versions(note_id, version_no DESC);
"""

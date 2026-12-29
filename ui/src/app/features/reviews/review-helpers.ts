import {
  PROFILE_FIELD_LABELS,
  asRecord,
  checkStateGlyph,
  expandCollectionDescendants,
  formatAuthorsShort,
  parseAuthors,
  shortModelName,
} from '../../core/ui-utils';
import { resolveSettingModel } from '../../core/workspace-state.service';
export { buildReviewRqOptions, normalizeQuestionText, type ReviewRqOption } from '../../core/synthesis';

export type ReviewStep = 'scope' | 'grid' | 'synthesize';
export type PicotsPreset = 'picots' | 'picot' | 'design' | 'none';
export type GridSortMode = 'title' | 'year_asc' | 'year_desc' | 'author';
export type ScreenStatusFilter = 'all' | 'undecided' | 'proposed' | 'included' | 'excluded';
export type BatchConfirmKind = 'fill_cells' | 'blind_second_reader' | 'screen_abstracts';

export interface BatchConfirmDetails {
  kind: BatchConfirmKind;
  title: string;
  confirmLabel: string;
  summary: string;
  modelLabel: string;
  selectedModel: string;
  modelPlaceholder: string;
  notes: string[];
}

export interface PendingBatchConfirm extends BatchConfirmDetails {
  reviewId: string;
  reviewSlug: string;
  candidateIds?: string[];
}

export interface ReviewColumn {
  key: string;
  label: string;
  kind: string;
  criteria?: string;
}

export interface StudyProfileFieldDef {
  key: string;
  label: string;
  defaultSelected: boolean;
  description: string;
  defaultCriteria: string;
}

export interface ScreeningStatus {
  decision: string;
  owner: string;
  reason: string;
  label: string;
  cssClass: string;
  proposalId: string;
}

export type StatusIconKind =
  | 'undecided'
  | 'included'
  | 'excluded'
  | 'proposed-include'
  | 'proposed-exclude'
  | 'proposed-maybe';

export interface StatusIconMeta {
  glyph: string;
  label: string;
  kind: StatusIconKind;
}

export interface SelectedCell {
  sourceId: string;
  sourceSlug: string;
  sourceTitle: string;
  colKey: string;
  colLabel: string;
  colKind: string;
}

export interface BlindDiff {
  item_id: string;
  source_id: string;
  column: string;
  first: string;
  blind: string;
  first_value?: string;
  blind_value?: string;
  blind_quote?: string;
  first_statement?: string;
  reason?: string;
}

export interface BlindCellInfo {
  value: string;
  stance: string;
  quote: string;
}

export interface BlindSourceEntry {
  sourceId: string;
  stance: string;
  cells: Record<string, BlindCellInfo>;
}

export interface ColumnPresetMeta {
  key: PicotsPreset;
  label: string;
  optionLabel: string;
  summary: string;
  columns: ReviewColumn[];
}

export interface SyncColumnsOptions {
  previousQuestions?: readonly string[];
  removedKeys?: ReadonlySet<string>;
  rqLabelById?: ReadonlyMap<string, string>;
}

export const OFFLINE_AGENT_TOOLTIP = 'Agent server is offline — start it via bin/litkit-sbx serve';

export const REVIEWS_SSE_TABLES = new Set([
  'reviews',
  'review_inclusions',
  'sources',
  'collections',
  'source_collections',
  'source_profile_fields',
  'items',
  'item_quotes',
  'item_objections',
  'item_relations',
  'quotes',
  'proposals',
  'blind_extractions',
]);

export const STUDY_PROFILE_FIELDS: readonly StudyProfileFieldDef[] = [
  {
    key: 'design',
    label: PROFILE_FIELD_LABELS['design'] ?? 'Design',
    defaultSelected: true,
    description:
      'Study methodology and design (e.g., RCT, cohort, quasi-experimental, lab experiment, qualitative interviews, survey).',
    defaultCriteria: 'Record study design, methodological approach, and control/comparison structure if applicable.',
  },
  {
    key: 'population',
    label: PROFILE_FIELD_LABELS['population'] ?? 'Population',
    defaultSelected: true,
    description: 'Who or what was studied — sample size, participants, demographics, or target systems.',
    defaultCriteria: 'Record sample size (N), participant/subject characteristics, and eligibility context.',
  },
  {
    key: 'intervention',
    label: PROFILE_FIELD_LABELS['intervention'] ?? 'Intervention',
    defaultSelected: false,
    description: 'Treatment, exposure, tool, or condition being evaluated.',
    defaultCriteria: 'Record the intervention, exposure, or experimental condition and key parameters.',
  },
  {
    key: 'comparison',
    label: PROFILE_FIELD_LABELS['comparison'] ?? 'Comparison',
    defaultSelected: false,
    description: 'Control group, baseline, or alternative condition compared against.',
    defaultCriteria: 'Record control condition, baseline, or comparator group.',
  },
  {
    key: 'outcome',
    label: PROFILE_FIELD_LABELS['outcome'] ?? 'Outcome',
    defaultSelected: true,
    description: 'Primary and secondary outcomes, metrics, or effects measured.',
    defaultCriteria: 'Record main outcomes, dependent measures, and how they were operationalized.',
  },
  {
    key: 'time',
    label: PROFILE_FIELD_LABELS['time'] ?? 'Time',
    defaultSelected: false,
    description: 'Duration, follow-up period, or time horizon of the study.',
    defaultCriteria: 'Record study duration, follow-up intervals, and measurement timing.',
  },
  {
    key: 'setting',
    label: PROFILE_FIELD_LABELS['setting'] ?? 'Setting',
    defaultSelected: false,
    description: 'Context or environment where the study took place (clinical, field, lab, workplace).',
    defaultCriteria: 'Record study setting, geographic or institutional context, and environment.',
  },
];

export function getStudyProfileFieldDef(key: string): StudyProfileFieldDef | undefined {
  return STUDY_PROFILE_FIELDS.find((f) => f.key === key);
}

function profileColsFor(keys: readonly string[]): ReviewColumn[] {
  return keys.map((key) => {
    const def = getStudyProfileFieldDef(key);
    return { key, label: def?.label ?? key, kind: 'profile' };
  });
}

export const COLUMN_PRESETS: readonly ColumnPresetMeta[] = [
  {
    key: 'picots',
    label: 'PICOTS',
    optionLabel: 'PICOTS — Population, Intervention, Comparison, Outcome, Time, Setting',
    summary:
      'Full clinical or intervention profile (6 profile columns): extracts Population, Intervention, Comparison, Outcome, Time, and Setting for each included paper.',
    columns: profileColsFor(['population', 'intervention', 'comparison', 'outcome', 'time', 'setting']),
  },
  {
    key: 'picot',
    label: 'PICOT',
    optionLabel: 'PICOT — Population, Intervention, Comparison, Outcome, Time',
    summary:
      'Standard intervention profile without setting (5 profile columns): extracts Population, Intervention, Comparison, Outcome, and Time for each included paper.',
    columns: profileColsFor(['population', 'intervention', 'comparison', 'outcome', 'time']),
  },
  {
    key: 'design',
    label: 'Design + P/O',
    optionLabel: 'Design + P/O — Design, Population, Outcome',
    summary:
      'Lightweight empirical profile (3 profile columns): extracts Study Design, Population, and Outcome for each included paper.',
    columns: profileColsFor(['design', 'population', 'outcome']),
  },
  {
    key: 'none',
    label: 'Findings only',
    optionLabel: 'Findings only — No study-profile columns',
    summary:
      'No study-profile columns: creates only finding columns from your research questions (or a single Key Finding column if none are entered).',
    columns: [],
  },
];

export const PRESET_COLUMNS: Record<PicotsPreset, ReviewColumn[]> = Object.fromEntries(
  COLUMN_PRESETS.map((p) => [p.key, p.columns]),
) as Record<PicotsPreset, ReviewColumn[]>;

const CELL_STATE_URGENCY: Record<string, number> = {
  objection: 0,
  expired: 1,
  unchecked: 2,
  checked: 3,
  rejected: 4,
};

export function getColumnPresetMeta(preset: PicotsPreset): ColumnPresetMeta {
  return COLUMN_PRESETS.find((p) => p.key === preset) ?? COLUMN_PRESETS[0];
}

/** Build deduplicated collection pill options, retaining any selected names absent from the workspace list. */
export function buildScopeCollectionOptions(
  collections: readonly Record<string, unknown>[],
  selected: readonly string[],
): { name: string; path: string }[] {
  const seen = new Set<string>();
  const out: { name: string; path: string }[] = [];
  for (const col of collections) {
    const name = String(col['name'] ?? '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, path: String(col['path'] || name) });
  }
  for (const name of selected) {
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push({ name, path: name });
    }
  }
  return out;
}

/** Resolve a workspace `rq-...` ID against known research question statements, falling back to the input string. */
export function resolveQuestionLabel(
  question: string,
  rqLabelById?: ReadonlyMap<string, string>,
): string {
  const clean = String(question ?? '').trim();
  if (!clean) return '';
  const resolved = rqLabelById?.get(clean)?.trim();
  return resolved || clean;
}

interface BatchModelContext {
  chosenModel: string;
  secondaryLabel: string;
  secondaryPlaceholder: string;
  secondReaderModel: string;
  blindPlaceholder: string;
  customPlaceholder: string;
}

function resolveBatchModelContext(opts: {
  settings?: Record<string, unknown> | null;
  selectedModel?: string;
  modelPlaceholder?: string;
}): BatchModelContext {
  const defaultModel = resolveSettingModel(opts.settings, 'default_model');
  const smallModel = resolveSettingModel(opts.settings, 'small_model');
  const secondReaderModel = resolveSettingModel(opts.settings, 'second_reader_model');
  const primaryLabel = defaultModel || 'OpenCode default';
  const secondaryPlaceholder = smallModel
    ? `Secondary (${shortModelName(smallModel)})`
    : defaultModel
      ? `Secondary → Primary (${shortModelName(defaultModel)})`
      : 'OpenCode default';
  return {
    chosenModel: (opts.selectedModel ?? '').trim(),
    secondaryLabel: smallModel
      ? `Secondary LLM (${smallModel})`
      : `Secondary → Primary LLM (${primaryLabel})`,
    secondaryPlaceholder,
    secondReaderModel,
    blindPlaceholder: secondReaderModel
      ? `Second-reader (${shortModelName(secondReaderModel)})`
      : secondaryPlaceholder,
    customPlaceholder: (opts.modelPlaceholder ?? '').trim(),
  };
}

function buildFillCellsConfirmDetails(
  n: number,
  paperWord: string,
  ctx: BatchModelContext,
  opts: { columnCount?: number; emptyCellCount?: number; totalCellCount?: number; appraisal?: boolean },
): BatchConfirmDetails {
  const cols = Math.max(0, opts.columnCount ?? 0);
  const total = Math.max(0, opts.totalCellCount ?? n * cols);
  const empty = Math.max(0, opts.emptyCellCount ?? total);
  const colWord = cols === 1 ? 'column' : 'columns';
  const notes: string[] = [];
  if (opts.appraisal) {
    notes.push('Include critique is enabled — adds an extra critical-appraisal pass per included paper.');
  }
  notes.push(
    'Human-owned cells are never overwritten; AI writes start unchecked.',
    'This batch job makes multiple LLM calls and may incur significant API cost.',
  );
  return {
    kind: 'fill_cells',
    title: 'Confirm Fill cells (/propose)',
    confirmLabel: 'Start Fill cells',
    summary: `Extract grid cells across ${n} included ${paperWord} × ${cols} ${colWord}${total > 0 ? ` (${empty} of ${total} currently empty)` : ''}.`,
    modelLabel: ctx.chosenModel ? `Selected LLM (${ctx.chosenModel})` : ctx.secondaryLabel,
    selectedModel: ctx.chosenModel,
    modelPlaceholder: ctx.customPlaceholder || ctx.secondaryPlaceholder,
    notes,
  };
}

function buildBlindConfirmDetails(
  n: number,
  paperWord: string,
  ctx: BatchModelContext,
): BatchConfirmDetails {
  return {
    kind: 'blind_second_reader',
    title: 'Confirm Blind second-reader (/verify)',
    confirmLabel: 'Start Blind second-reader',
    summary: `Run an independent blind extraction across ${n} included ${paperWord} without seeing existing grid cells.`,
    modelLabel: ctx.chosenModel
      ? `Selected LLM (${ctx.chosenModel})`
      : ctx.secondReaderModel
        ? `Second-reader override (${ctx.secondReaderModel})`
        : ctx.secondaryLabel,
    selectedModel: ctx.chosenModel,
    modelPlaceholder: ctx.customPlaceholder || ctx.blindPlaceholder,
    notes: [
      'Defaults to your second-reader override, or Secondary LLM (falling back to Primary LLM).',
      'This batch job makes multiple LLM calls across all included papers and may incur significant API cost.',
    ],
  };
}

function buildScreenAbstractsConfirmDetails(
  n: number,
  paperWord: string,
  ctx: BatchModelContext,
  online?: boolean,
): BatchConfirmDetails {
  if (online === false) {
    return {
      kind: 'screen_abstracts',
      title: 'Confirm Screen abstracts (offline heuristic)',
      confirmLabel: 'Start heuristic screening',
      summary: `Screen ${n} undecided candidate ${paperWord} from title and abstract using the offline keyword heuristic.`,
      modelLabel: 'Offline keyword heuristic (OpenCode offline — no LLM cost)',
      selectedModel: '',
      modelPlaceholder: 'Offline keyword heuristic',
      notes: [
        'OpenCode is currently offline, so screening will use local keyword matching instead of an LLM.',
        'Runs one paper at a time and proposes include/exclude decisions (you can click Stop at any time).',
      ],
    };
  }
  return {
    kind: 'screen_abstracts',
    title: 'Confirm Screen abstracts',
    confirmLabel: 'Start screening',
    summary: `Screen ${n} undecided candidate ${paperWord} from title and abstract.`,
    modelLabel: ctx.chosenModel ? `Selected LLM (${ctx.chosenModel})` : ctx.secondaryLabel,
    selectedModel: ctx.chosenModel,
    modelPlaceholder: ctx.customPlaceholder || ctx.secondaryPlaceholder,
    notes: [
      'Runs one paper at a time and proposes include/exclude decisions (you can click Stop at any time).',
      'Makes one LLM call per undecided paper and may incur API cost.',
    ],
  };
}

/** Build cost/scope confirmation details before starting a batch AI operation in a literature review. */
export function buildBatchConfirmDetails(opts: {
  kind: BatchConfirmKind;
  paperCount: number;
  columnCount?: number;
  emptyCellCount?: number;
  totalCellCount?: number;
  appraisal?: boolean;
  online?: boolean;
  settings?: Record<string, unknown> | null;
  selectedModel?: string;
  modelPlaceholder?: string;
}): BatchConfirmDetails {
  const ctx = resolveBatchModelContext(opts);
  const n = Math.max(0, opts.paperCount);
  const paperWord = n === 1 ? 'paper' : 'papers';
  if (opts.kind === 'fill_cells') return buildFillCellsConfirmDetails(n, paperWord, ctx, opts);
  if (opts.kind === 'blind_second_reader') return buildBlindConfirmDetails(n, paperWord, ctx);
  return buildScreenAbstractsConfirmDetails(n, paperWord, ctx, opts.online);
}

/** Map a candidate screening status to a compact icon glyph, tooltip/aria label, and visual kind. */
export function statusIconMeta(
  st: Pick<ScreeningStatus, 'decision' | 'owner' | 'cssClass' | 'label'>,
): StatusIconMeta {
  if (st.cssClass === 'included') return { glyph: '✓', label: 'Included', kind: 'included' };
  if (st.cssClass === 'excluded') return { glyph: '✗', label: 'Excluded', kind: 'excluded' };
  if (st.cssClass === 'proposed') {
    if (st.decision === 'include') return { glyph: '✓', label: 'Proposed: include (AI)', kind: 'proposed-include' };
    if (st.decision === 'exclude') return { glyph: '✗', label: 'Proposed: exclude (AI)', kind: 'proposed-exclude' };
    return { glyph: '?', label: 'Proposed: maybe (AI)', kind: 'proposed-maybe' };
  }
  return { glyph: '○', label: 'Undecided', kind: 'undecided' };
}

/** Filter candidate sources to those belonging to any selected collection (or its sub-collections). */
export function filterCandidatesByCollections(
  papers: Record<string, unknown>[],
  selectedCollections: readonly string[],
  allCollections: Record<string, unknown>[],
): Record<string, unknown>[] {
  const wanted = selectedCollections.map((s) => s.trim()).filter(Boolean);
  if (wanted.length === 0) return papers;
  const descendantsMap = expandCollectionDescendants(allCollections);
  const allowed = new Set<string>();
  for (const name of wanted) {
    allowed.add(name);
    for (const d of descendantsMap.get(name) ?? []) allowed.add(d);
  }
  return papers.filter((p) => {
    const pCols = Array.isArray(p['collections']) ? (p['collections'] as unknown[]).map(String) : [];
    return pCols.some((c) => allowed.has(c));
  });
}

/** Extract collection names from a review or review-grid object's `scope.collections`. */
export function extractReviewScopeCollections(reviewOrGrid: Record<string, unknown> | null | undefined): string[] {
  if (!reviewOrGrid) return [];
  const rev = asRecord(reviewOrGrid['review']) ?? reviewOrGrid;
  const cols = asRecord(rev['scope'])?.['collections'];
  return Array.isArray(cols) ? cols.map((c) => String(c ?? '').trim()).filter(Boolean) : [];
}

/** Return a new scope object with updated `collections` while preserving all other scope keys. */
export function mergeScopeCollections(
  existingScope: Record<string, unknown> | null | undefined,
  collections: readonly string[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(existingScope ?? {}) };
  const cleaned = Array.from(new Set(collections.map((c) => c.trim()).filter(Boolean)));
  if (cleaned.length > 0) next['collections'] = cleaned;
  else delete next['collections'];
  return next;
}

/** Parse research questions one per line without splitting commas inside a question (U6-12). */
export function parseReviewQuestions(raw: string): string[] {
  return Array.from(new Set(raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)));
}

export function formatRqColumnLabel(
  question: string,
  index: number,
  rqLabelById?: ReadonlyMap<string, string>,
): string {
  const clean = resolveQuestionLabel(question, rqLabelById);
  if (/^rq\d+\s*:/i.test(clean)) return clean.length > 42 ? `${clean.slice(0, 39)}…` : clean;
  return clean.length > 36 ? `RQ${index + 1}: ${clean.slice(0, 33)}…` : `RQ${index + 1}: ${clean}`;
}

/**
 * Sync rq_N column labels/entries with edited research questions while preserving non-RQ columns,
 * custom user-edited labels, and explicitly removed rq_N columns (U6-11 / FE-H1).
 */
export function syncColumnsWithQuestions(
  existingColumns: ReviewColumn[],
  newQuestions: string[],
  columnFindingCounts: Record<string, number> = {},
  options: SyncColumnsOptions = {},
): ReviewColumn[] {
  const nonRqCols: ReviewColumn[] = [];
  const existingRqByKey = new Map<string, ReviewColumn>();
  for (const col of existingColumns) {
    if (/^rq_\d+$/.test(col.key)) existingRqByKey.set(col.key, { ...col });
    else nonRqCols.push({ ...col });
  }

  if (newQuestions.length === 0) {
    return existingColumns.length > 0
      ? existingColumns.map((c) => ({ ...c }))
      : [{ key: 'finding', label: 'Key Finding', kind: 'finding' }];
  }

  // Drop empty default 'finding' placeholder once explicit RQ columns exist.
  const keptNonRq = nonRqCols.filter(
    (c) => !(c.key === 'finding' && c.kind !== 'profile' && (columnFindingCounts['finding'] ?? 0) === 0),
  );

  const { previousQuestions: prevQs, removedKeys, rqLabelById } = options;
  const rqCols: ReviewColumn[] = [];
  newQuestions.forEach((q, idx) => {
    const key = `rq_${idx + 1}`;
    const existing = existingRqByKey.get(key);
    if (!existing && removedKeys?.has(key)) return;
    const autoLabel = formatRqColumnLabel(q, idx, rqLabelById);
    let label = autoLabel;
    const curLabel = existing?.label.trim() ?? '';
    if (existing && curLabel) {
      if (prevQs) {
        const oldQ = prevQs[idx];
        const matchesPrevAuto =
          oldQ !== undefined &&
          (curLabel === formatRqColumnLabel(oldQ, idx, rqLabelById) || curLabel === formatRqColumnLabel(oldQ, idx));
        const matchesNewAuto = curLabel === autoLabel || curLabel === formatRqColumnLabel(q, idx);
        if (!matchesPrevAuto && !matchesNewAuto && curLabel.toLowerCase() !== `rq${idx + 1}`) {
          label = existing.label;
        }
      } else if (!/^rq\d+(?:\s*:|$)/i.test(curLabel)) {
        label = existing.label;
      }
    }
    rqCols.push({
      key,
      label,
      kind: existing?.kind || 'finding',
      ...(existing?.criteria ? { criteria: existing.criteria } : {}),
    });
  });

  // Preserve any extra rq_N columns beyond newQuestions.length only if they already contain findings.
  for (const [key, col] of existingRqByKey.entries()) {
    if (Number(key.slice(3)) > newQuestions.length && (columnFindingCounts[key] ?? 0) > 0) rqCols.push(col);
  }
  return [...keptNonRq, ...rqCols];
}

export function parseStepParam(raw: string | null | undefined): ReviewStep {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '2' || v === 'grid') return 'grid';
  if (v === '3' || v === 'synthesize') return 'synthesize';
  return 'scope';
}

export function stepToParam(step: ReviewStep): '1' | '2' | '3' {
  return step === 'grid' ? '2' : step === 'synthesize' ? '3' : '1';
}

/**
 * Only reuse stored/proposed reason when decision matches status.decision (U6-2).
 * Never save an AI inclusion reason as a human exclusion reason.
 */
export function resolveScreeningReason(
  drafts: Record<string, string>,
  sourceId: string,
  decision: 'include' | 'exclude' | 'maybe',
  status: Pick<ScreeningStatus, 'decision' | 'reason'>,
): string {
  if (Object.prototype.hasOwnProperty.call(drafts, sourceId)) return (drafts[sourceId] ?? '').trim();
  return decision === status.decision ? (status.reason ?? '').trim() : '';
}

/**
 * Decide whether to accept an open AI inclusion proposal directly (preserving origin/telemetry)
 * or write a new human inclusion decision and dismiss any conflicting proposal (U6-24).
 */
export function planScreeningAction(
  decision: 'include' | 'exclude' | 'maybe',
  status: Pick<ScreeningStatus, 'decision' | 'owner' | 'reason' | 'proposalId'>,
  resolvedReason: string,
): { mode: 'accept_proposal' | 'set_inclusion'; updateReasonAfterAccept: boolean; dismissProposal: boolean } {
  const hasProposal = Boolean(status.proposalId);
  if (hasProposal && status.owner === 'agent' && decision === status.decision) {
    return {
      mode: 'accept_proposal',
      updateReasonAfterAccept: resolvedReason.trim() !== (status.reason ?? '').trim(),
      dismissProposal: false,
    };
  }
  return { mode: 'set_inclusion', updateReasonAfterAccept: false, dismissProposal: hasProposal };
}

/** Aggregate worst check state across all findings in a cell; owner is 'human' only if all are human (U6-18). */
export function summarizeCellBadge(
  val: unknown,
): { state: string; glyph: string; owner: 'human' | 'agent'; count: number } | null {
  if (!val) return null;
  if (Array.isArray(val)) {
    const items = (val as Record<string, unknown>[]).filter((f) => f && !f['retracted']);
    if (items.length === 0) return null;
    const states = items.map((f) => String(f['effective_check_state'] || f['check_state'] || 'unchecked'));
    // Among active findings, pick worst urgency; only show 'rejected' if every finding in the cell is rejected.
    const nonRejected = states.filter((s) => s !== 'rejected');
    const pool = nonRejected.length > 0 ? nonRejected : states;
    pool.sort((a, b) => (CELL_STATE_URGENCY[a] ?? 2) - (CELL_STATE_URGENCY[b] ?? 2));
    const worstState = pool[0] ?? 'unchecked';
    const allHuman = items.every((f) => String(f['owner'] || 'agent') === 'human');
    return { state: worstState, glyph: checkStateGlyph(worstState), owner: allHuman ? 'human' : 'agent', count: items.length };
  }
  const obj = asRecord(val);
  if (obj) {
    const state = String(obj['check_state'] || 'unchecked');
    const owner = String(obj['owner'] || 'agent') === 'human' ? 'human' : 'agent';
    return { state, glyph: checkStateGlyph(state), owner, count: 1 };
  }
  return null;
}

/** Format a compact author line ("A, B" or "A et al."), supporting arrays or semicolon/newline-delimited strings. */
export function formatSourceAuthorsShort(src: Record<string, unknown>): string {
  return formatAuthorsShort(src['authors']);
}

function firstAuthorKey(row: Record<string, unknown>): string {
  return parseAuthors(row['authors'])[0] || String(row['title'] ?? row['slug'] ?? '').trim();
}

/** Deterministic natural sort for extraction grid rows (U6-20). */
export function sortGridRows(rows: Record<string, unknown>[], mode: GridSortMode = 'title'): Record<string, unknown>[] {
  const cmpStr = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  const yearNum = (r: Record<string, unknown>) => {
    const n = Number(r['year']);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  return [...rows].sort((a, b) => {
    if (mode === 'year_asc' || mode === 'year_desc') {
      const ya = yearNum(a);
      const yb = yearNum(b);
      if (ya !== yb) {
        if (ya === null) return 1;
        if (yb === null) return -1;
        return mode === 'year_asc' ? ya - yb : yb - ya;
      }
    } else if (mode === 'author') {
      const ca = cmpStr(firstAuthorKey(a), firstAuthorKey(b));
      if (ca !== 0) return ca;
    }
    const ct = cmpStr(String(a['title'] ?? a['slug'] ?? ''), String(b['title'] ?? b['slug'] ?? ''));
    if (ct !== 0) return ct;
    const ya = yearNum(a) ?? Number.MAX_SAFE_INTEGER;
    const yb = yearNum(b) ?? Number.MAX_SAFE_INTEGER;
    if (ya !== yb) return ya - yb;
    return cmpStr(String(a['slug'] ?? a['source_id'] ?? ''), String(b['slug'] ?? b['source_id'] ?? ''));
  });
}

function normalizeBlindCell(raw: unknown): BlindCellInfo {
  const obj = asRecord(raw);
  if (obj) {
    const val = obj['value'] ?? obj['statement'] ?? obj['text'] ?? '';
    return { value: val ? String(val) : '', stance: obj['stance'] ? String(obj['stance']) : '', quote: obj['quote'] ? String(obj['quote']) : '' };
  }
  return { value: raw == null ? '' : String(raw), stance: '', quote: '' };
}

function parseBlindRecord(rec: Record<string, unknown>): BlindSourceEntry | null {
  const sourceId = String(rec['source_id'] ?? rec['sourceId'] ?? '').trim();
  if (!sourceId) return null;
  let rawCells: unknown = rec['cells'];
  if (!rawCells && typeof rec['cells_json'] === 'string') {
    try {
      rawCells = JSON.parse(rec['cells_json']);
    } catch {
      rawCells = {};
    }
  }
  const cells: Record<string, BlindCellInfo> = {};
  const cellObj = asRecord(rawCells);
  if (cellObj) {
    for (const [k, v] of Object.entries(cellObj)) cells[k] = normalizeBlindCell(v);
  }
  return { sourceId, stance: rec['stance'] ? String(rec['stance']) : '', cells };
}

/** Extract any blind second-reader records attached to grid or compare-blind payloads (U6-9). */
export function extractBlindData(
  grid: Record<string, unknown> | null,
  extraData?: unknown,
): { count: number; bySource: Map<string, BlindSourceEntry> } {
  const bySource = new Map<string, BlindSourceEntry>();
  const addRec = (rec: Record<string, unknown>) => {
    const parsed = parseBlindRecord(rec);
    if (parsed) bySource.set(parsed.sourceId, parsed);
  };
  const ingestCollection = (collection: unknown) => {
    if (Array.isArray(collection)) {
      for (const item of collection) {
        const obj = asRecord(item);
        if (obj) addRec(obj);
      }
      return;
    }
    const mapObj = asRecord(collection);
    if (!mapObj) return;
    for (const [sid, item] of Object.entries(mapObj)) {
      const obj = asRecord(item);
      if (obj) addRec({ source_id: sid, ...obj });
    }
  };

  let explicitCount = 0;
  const ingestContainer = (container: Record<string, unknown> | null) => {
    if (!container) return;
    ingestCollection(container['blind_extractions']);
    ingestCollection(container['blinds']);
    if (typeof container['blind_count'] === 'number') {
      explicitCount = Math.max(explicitCount, container['blind_count']);
    }
    if (typeof container['compared_sources'] === 'number') {
      explicitCount = Math.max(explicitCount, container['compared_sources']);
    }
  };

  ingestContainer(grid);
  for (const row of ((grid?.['rows'] as Record<string, unknown>[] | undefined) ?? [])) {
    const sid = String(row['source_id'] ?? '');
    if (!sid) continue;
    const b = asRecord(row['blind']);
    if (b) addRec({ source_id: sid, ...b });
    else if (asRecord(row['blind_cells'])) {
      addRec({ source_id: sid, stance: row['blind_stance'] ?? '', cells: row['blind_cells'] });
    }
  }
  ingestContainer(asRecord(extraData));

  return { count: Math.max(bySource.size, explicitCount), bySource };
}

/** Parse POST /api/reviews/{ref}/compare-blind response (supports array or wrapped object) (U6-9). */
export function parseCompareBlindResponse(
  data: unknown,
  grid: Record<string, unknown> | null,
): { diffs: BlindDiff[]; blindCount: number; hasBlindData: boolean } {
  const obj = asRecord(data);
  const diffs: BlindDiff[] = Array.isArray(data)
    ? (data as BlindDiff[])
    : Array.isArray(obj?.['diffs'])
      ? (obj['diffs'] as BlindDiff[])
      : [];
  const blindInfo = extractBlindData(grid, data);
  const diffSourceCount = new Set(diffs.map((d) => d.source_id).filter(Boolean)).size;
  const blindCount = Math.max(blindInfo.count, diffSourceCount);
  return { diffs, blindCount, hasBlindData: blindCount > 0 || diffs.length > 0 };
}

import { expandCollectionDescendants } from '../../core/ui-utils';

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
  notes: string[];
}

export interface PendingBatchConfirm extends BatchConfirmDetails {
  reviewId: string;
  reviewSlug: string;
  candidateIds?: string[];
}

export interface ReviewRqOption {
  value: string;
  label: string;
  statement: string;
  existingId: string | null;
  fromReview: boolean;
  reviewIndex?: number;
}

export interface ReviewColumn {
  key: string;
  label: string;
  kind: string;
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

export const COLUMN_PRESETS: readonly ColumnPresetMeta[] = [
  {
    key: 'picots',
    label: 'PICOTS',
    optionLabel: 'PICOTS — Population, Intervention, Comparison, Outcome, Time, Setting',
    summary:
      'Full clinical or intervention profile (6 profile columns): extracts Population, Intervention, Comparison, Outcome, Time, and Setting for each included paper.',
    columns: [
      { key: 'population', label: 'Population', kind: 'profile' },
      { key: 'intervention', label: 'Intervention', kind: 'profile' },
      { key: 'comparison', label: 'Comparison', kind: 'profile' },
      { key: 'outcome', label: 'Outcome', kind: 'profile' },
      { key: 'time', label: 'Time', kind: 'profile' },
      { key: 'setting', label: 'Setting', kind: 'profile' },
    ],
  },
  {
    key: 'picot',
    label: 'PICOT',
    optionLabel: 'PICOT — Population, Intervention, Comparison, Outcome, Time',
    summary:
      'Standard intervention profile without setting (5 profile columns): extracts Population, Intervention, Comparison, Outcome, and Time for each included paper.',
    columns: [
      { key: 'population', label: 'Population', kind: 'profile' },
      { key: 'intervention', label: 'Intervention', kind: 'profile' },
      { key: 'comparison', label: 'Comparison', kind: 'profile' },
      { key: 'outcome', label: 'Outcome', kind: 'profile' },
      { key: 'time', label: 'Time', kind: 'profile' },
    ],
  },
  {
    key: 'design',
    label: 'Design + P/O',
    optionLabel: 'Design + P/O — Design, Population, Outcome',
    summary:
      'Lightweight empirical profile (3 profile columns): extracts Study Design, Population, and Outcome for each included paper.',
    columns: [
      { key: 'design', label: 'Design', kind: 'profile' },
      { key: 'population', label: 'Population', kind: 'profile' },
      { key: 'outcome', label: 'Outcome', kind: 'profile' },
    ],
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

const CELL_STATE_GLYPHS: Record<string, string> = {
  unchecked: '○',
  objection: '⚠',
  checked: '✓',
  rejected: '✗',
  expired: '↻',
};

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

export function normalizeQuestionText(text: string): string {
  const clean = text.trim().toLowerCase();
  return clean.replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || clean;
}

/** Resolve a workspace `rq-...` ID against known research question statements, falling back to the input string. */
export function resolveQuestionLabel(
  question: string,
  rqLabelById?: ReadonlyMap<string, string>,
): string {
  const clean = String(question ?? '').trim();
  if (!clean) return '';
  if (rqLabelById && rqLabelById.has(clean)) {
    const resolved = String(rqLabelById.get(clean) ?? '').trim();
    if (resolved) return resolved;
  }
  return clean;
}

/** Build grouped dropdown options for "Answers Research Question" (review RQs first, then other workspace RQs). */
export function buildReviewRqOptions(
  reviewQuestions: readonly string[],
  vaultQuestions: readonly Record<string, unknown>[],
): { reviewOptions: ReviewRqOption[]; otherOptions: ReviewRqOption[] } {
  const activeVault = vaultQuestions.filter(
    (it) =>
      String(it['kind'] ?? '') === 'question' &&
      !Boolean(it['retracted']) &&
      String(it['check_state'] ?? '') !== 'rejected',
  );
  const byId = new Map<string, Record<string, unknown>>();
  const byNorm = new Map<string, Record<string, unknown>>();
  for (const it of activeVault) {
    const id = String(it['id'] ?? '').trim();
    if (!id) continue;
    byId.set(id, it);
    const norm = normalizeQuestionText(String(it['statement'] ?? ''));
    if (norm && !byNorm.has(norm)) byNorm.set(norm, it);
  }

  const usedVaultIds = new Set<string>();
  const seenReviewNorms = new Set<string>();
  const reviewOptions: ReviewRqOption[] = [];
  reviewQuestions.forEach((rawQ, idx) => {
    const clean = String(rawQ ?? '').trim();
    if (!clean) return;
    const hit = byId.get(clean) ?? byNorm.get(normalizeQuestionText(clean));
    if (hit) {
      const id = String(hit['id'] ?? '').trim();
      if (!id || usedVaultIds.has(id)) return;
      usedVaultIds.add(id);
      const stmt = String(hit['statement'] || clean).trim();
      const norm = normalizeQuestionText(stmt);
      if (norm) seenReviewNorms.add(norm);
      reviewOptions.push({
        value: id,
        label: `RQ${idx + 1}: ${stmt} (${id})`,
        statement: stmt,
        existingId: id,
        fromReview: true,
        reviewIndex: idx,
      });
      return;
    }
    const norm = normalizeQuestionText(clean);
    if (norm && seenReviewNorms.has(norm)) return;
    if (norm) seenReviewNorms.add(norm);
    reviewOptions.push({
      value: `review-q:${idx}`,
      label: `RQ${idx + 1}: ${clean}`,
      statement: clean,
      existingId: null,
      fromReview: true,
      reviewIndex: idx,
    });
  });

  const otherOptions: ReviewRqOption[] = [];
  for (const it of activeVault) {
    const id = String(it['id'] ?? '').trim();
    if (!id || usedVaultIds.has(id)) continue;
    const stmt = String(it['statement'] || id).trim();
    otherOptions.push({
      value: id,
      label: `${id} — ${stmt}`,
      statement: stmt,
      existingId: id,
      fromReview: false,
    });
  }

  return { reviewOptions, otherOptions };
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
}): BatchConfirmDetails {
  const defaultModel = String(opts.settings?.['default_model'] ?? '').trim();
  const smallModel = String(opts.settings?.['small_model'] ?? '').trim();
  const secondReaderModel = String(opts.settings?.['second_reader_model'] ?? '').trim();
  const primaryLabel = defaultModel || 'OpenCode default';
  const n = Math.max(0, opts.paperCount);
  const paperWord = n === 1 ? 'paper' : 'papers';

  if (opts.kind === 'fill_cells') {
    const cols = Math.max(0, opts.columnCount ?? 0);
    const total = Math.max(0, opts.totalCellCount ?? n * cols);
    const empty = Math.max(0, opts.emptyCellCount ?? total);
    const colWord = cols === 1 ? 'column' : 'columns';
    const notes: string[] = [];
    if (opts.appraisal) {
      notes.push('Include critique is enabled — adds an extra Primary LLM critical-appraisal pass per included paper.');
    }
    notes.push('Human-owned cells are never overwritten; AI writes start unchecked.');
    notes.push('This batch job makes multiple LLM calls and may incur significant API cost.');
    return {
      kind: 'fill_cells',
      title: 'Confirm Fill cells (/propose)',
      confirmLabel: 'Start Fill cells',
      summary: `Extract grid cells across ${n} included ${paperWord} × ${cols} ${colWord}${total > 0 ? ` (${empty} of ${total} currently empty)` : ''}.`,
      modelLabel: `Primary LLM (${primaryLabel})`,
      notes,
    };
  }

  if (opts.kind === 'blind_second_reader') {
    return {
      kind: 'blind_second_reader',
      title: 'Confirm Blind second-reader (/verify)',
      confirmLabel: 'Start Blind second-reader',
      summary: `Run an independent blind extraction across ${n} included ${paperWord} without seeing existing grid cells.`,
      modelLabel: secondReaderModel
        ? `Second-reader override (${secondReaderModel})`
        : `Primary LLM (${primaryLabel})`,
      notes: [
        'Spot-checks and blind verification use the Primary LLM (or your second-reader override).',
        'This batch job makes multiple LLM calls across all included papers and may incur significant API cost.',
      ],
    };
  }

  const isOnline = opts.online !== false;
  if (!isOnline) {
    return {
      kind: 'screen_abstracts',
      title: 'Confirm Screen abstracts (offline heuristic)',
      confirmLabel: 'Start heuristic screening',
      summary: `Screen ${n} undecided candidate ${paperWord} from title and abstract using the offline keyword heuristic.`,
      modelLabel: 'Offline keyword heuristic (OpenCode offline — no LLM cost)',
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
    modelLabel: smallModel
      ? `Small / Secondary LLM (${smallModel})`
      : `Primary LLM (${primaryLabel})`,
    notes: [
      'Runs one paper at a time and proposes include/exclude decisions (you can click Stop at any time).',
      'Makes one LLM call per undecided paper and may incur API cost.',
    ],
  };
}

/** Map a candidate screening status to a compact icon glyph, tooltip/aria label, and visual kind. */
export function statusIconMeta(
  st: Pick<ScreeningStatus, 'decision' | 'owner' | 'cssClass' | 'label'>,
): StatusIconMeta {
  if (st.cssClass === 'included') {
    return { glyph: '✓', label: 'Included', kind: 'included' };
  }
  if (st.cssClass === 'excluded') {
    return { glyph: '✗', label: 'Excluded', kind: 'excluded' };
  }
  if (st.cssClass === 'proposed') {
    if (st.decision === 'include') {
      return { glyph: '✓', label: 'Proposed: include (AI)', kind: 'proposed-include' };
    }
    if (st.decision === 'exclude') {
      return { glyph: '✗', label: 'Proposed: exclude (AI)', kind: 'proposed-exclude' };
    }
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
    const desc = descendantsMap.get(name);
    if (desc) {
      for (const d of desc) allowed.add(d);
    }
  }
  return papers.filter((p) => {
    const pCols = Array.isArray(p['collections']) ? (p['collections'] as unknown[]).map(String) : [];
    return pCols.some((c) => allowed.has(c));
  });
}

/** Extract collection names from a review or review-grid object's `scope.collections`. */
export function extractReviewScopeCollections(reviewOrGrid: Record<string, unknown> | null | undefined): string[] {
  if (!reviewOrGrid) return [];
  const rev =
    reviewOrGrid['review'] && typeof reviewOrGrid['review'] === 'object'
      ? (reviewOrGrid['review'] as Record<string, unknown>)
      : reviewOrGrid;
  const scope = (rev['scope'] as Record<string, unknown> | undefined) ?? {};
  const cols = scope['collections'];
  return Array.isArray(cols) ? cols.map((c) => String(c ?? '').trim()).filter(Boolean) : [];
}

/** Return a new scope object with updated `collections` while preserving all other scope keys. */
export function mergeScopeCollections(
  existingScope: Record<string, unknown> | null | undefined,
  collections: readonly string[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(existingScope ?? {}) };
  const cleaned = Array.from(new Set(collections.map((c) => c.trim()).filter(Boolean)));
  if (cleaned.length > 0) {
    next['collections'] = cleaned;
  } else {
    delete next['collections'];
  }
  return next;
}

/** Parse research questions one per line without splitting commas inside a question (U6-12). */
export function parseReviewQuestions(raw: string): string[] {
  const lines = raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set(lines));
}

export function formatRqColumnLabel(
  question: string,
  index: number,
  rqLabelById?: ReadonlyMap<string, string>,
): string {
  const clean = resolveQuestionLabel(question, rqLabelById);
  if (/^rq\d+\s*:/i.test(clean)) {
    return clean.length > 42 ? `${clean.slice(0, 39)}…` : clean;
  }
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
    if (/^rq_\d+$/.test(col.key)) {
      existingRqByKey.set(col.key, { ...col });
    } else {
      nonRqCols.push({ ...col });
    }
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

  const prevQs = options.previousQuestions;
  const removedKeys = options.removedKeys;
  const rqLabelById = options.rqLabelById;

  const rqCols: ReviewColumn[] = [];
  newQuestions.forEach((q, idx) => {
    const key = `rq_${idx + 1}`;
    const existing = existingRqByKey.get(key);
    if (!existing && removedKeys?.has(key)) {
      return;
    }
    const autoLabel = formatRqColumnLabel(q, idx, rqLabelById);
    let label = autoLabel;
    if (existing) {
      const curLabel = existing.label.trim();
      if (curLabel) {
        if (prevQs) {
          const oldQ = prevQs[idx];
          const matchesPrevAuto =
            oldQ !== undefined &&
            (curLabel === formatRqColumnLabel(oldQ, idx, rqLabelById) ||
              curLabel === formatRqColumnLabel(oldQ, idx));
          const matchesNewAuto = curLabel === autoLabel || curLabel === formatRqColumnLabel(q, idx);
          const matchesBareDefault = curLabel.toLowerCase() === `rq${idx + 1}`;
          if (!matchesPrevAuto && !matchesNewAuto && !matchesBareDefault) {
            label = existing.label;
          }
        } else if (!/^rq\d+(?:\s*:|$)/i.test(curLabel)) {
          label = existing.label;
        }
      }
    }
    rqCols.push({
      key,
      label,
      kind: existing?.kind || 'finding',
    });
  });

  // Preserve any extra rq_N columns beyond newQuestions.length only if they already contain findings.
  for (const [key, col] of existingRqByKey.entries()) {
    const idx = Number(key.slice(3));
    if (idx > newQuestions.length && (columnFindingCounts[key] ?? 0) > 0) {
      rqCols.push(col);
    }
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
  if (step === 'grid') return '2';
  if (step === 'synthesize') return '3';
  return '1';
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
  if (Object.prototype.hasOwnProperty.call(drafts, sourceId)) {
    return (drafts[sourceId] ?? '').trim();
  }
  if (decision === status.decision) {
    return (status.reason ?? '').trim();
  }
  return '';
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
  return {
    mode: 'set_inclusion',
    updateReasonAfterAccept: false,
    dismissProposal: hasProposal,
  };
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
    return {
      state: worstState,
      glyph: CELL_STATE_GLYPHS[worstState] ?? '○',
      owner: allHuman ? 'human' : 'agent',
      count: items.length,
    };
  }
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    const state = String(obj['check_state'] || 'unchecked');
    const owner = String(obj['owner'] || 'agent') === 'human' ? 'human' : 'agent';
    return { state, glyph: CELL_STATE_GLYPHS[state] ?? '○', owner, count: 1 };
  }
  return null;
}

/** Format a compact author line ("A, B" or "A et al."), supporting arrays or semicolon/newline-delimited strings. */
export function formatSourceAuthorsShort(src: Record<string, unknown>): string {
  const raw = src['authors'];
  const list = Array.isArray(raw)
    ? raw.map((a) => String(a ?? '').trim()).filter(Boolean)
    : typeof raw === 'string' && raw.trim()
      ? raw.split(/;\s*|\n+/).map((a) => a.trim()).filter(Boolean)
      : [];
  if (list.length === 0) return '';
  if (list.length <= 2) return list.join(', ');
  return `${list[0]} et al.`;
}

function firstAuthorKey(row: Record<string, unknown>): string {
  const a = row['authors'];
  if (Array.isArray(a) && a.length > 0) return String(a[0] ?? '').trim();
  if (typeof a === 'string') {
    const first = a.split(/;\s*|\n+/).map((s) => s.trim()).find(Boolean);
    if (first) return first;
  }
  return String(row['title'] ?? row['slug'] ?? '').trim();
}

/** Deterministic natural sort for extraction grid rows (U6-20). */
export function sortGridRows(rows: Record<string, unknown>[], mode: GridSortMode = 'title'): Record<string, unknown>[] {
  const copy = [...rows];
  const cmpStr = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  const yearNum = (r: Record<string, unknown>) => {
    const n = Number(r['year']);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  copy.sort((a, b) => {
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
  return copy;
}

function normalizeBlindCell(raw: unknown): BlindCellInfo {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const val = obj['value'] ?? obj['statement'] ?? obj['text'] ?? '';
    return {
      value: val ? String(val) : '',
      stance: obj['stance'] ? String(obj['stance']) : '',
      quote: obj['quote'] ? String(obj['quote']) : '',
    };
  }
  return { value: raw == null ? '' : String(raw), stance: '', quote: '' };
}

function parseBlindRecord(rec: Record<string, unknown>): BlindSourceEntry | null {
  const sourceId = String(rec['source_id'] ?? rec['sourceId'] ?? '').trim();
  if (!sourceId) return null;
  const stance = rec['stance'] ? String(rec['stance']) : '';
  let rawCells: unknown = rec['cells'];
  if (!rawCells && typeof rec['cells_json'] === 'string') {
    try {
      rawCells = JSON.parse(rec['cells_json']);
    } catch {
      rawCells = {};
    }
  }
  const cells: Record<string, BlindCellInfo> = {};
  if (rawCells && typeof rawCells === 'object' && !Array.isArray(rawCells)) {
    for (const [k, v] of Object.entries(rawCells as Record<string, unknown>)) {
      cells[k] = normalizeBlindCell(v);
    }
  }
  return { sourceId, stance, cells };
}

/** Extract any blind second-reader records attached to grid or compare-blind payloads (U6-9). */
export function extractBlindData(
  grid: Record<string, unknown> | null,
  extraData?: unknown,
): { count: number; bySource: Map<string, BlindSourceEntry> } {
  const bySource = new Map<string, BlindSourceEntry>();
  const ingestCollection = (collection: unknown) => {
    if (Array.isArray(collection)) {
      for (const item of collection) {
        if (item && typeof item === 'object') {
          const parsed = parseBlindRecord(item as Record<string, unknown>);
          if (parsed) bySource.set(parsed.sourceId, parsed);
        }
      }
    } else if (collection && typeof collection === 'object') {
      for (const [sid, item] of Object.entries(collection as Record<string, unknown>)) {
        if (item && typeof item === 'object') {
          const parsed = parseBlindRecord({ source_id: sid, ...(item as Record<string, unknown>) });
          if (parsed) bySource.set(parsed.sourceId, parsed);
        }
      }
    }
  };

  if (grid) {
    ingestCollection(grid['blind_extractions']);
    ingestCollection(grid['blinds']);
    const rows = (grid['rows'] as Record<string, unknown>[] | undefined) ?? [];
    for (const row of rows) {
      const sid = String(row['source_id'] ?? '');
      if (!sid) continue;
      if (row['blind'] && typeof row['blind'] === 'object') {
        const b = row['blind'] as Record<string, unknown>;
        const parsed = parseBlindRecord({ source_id: sid, ...b });
        if (parsed) bySource.set(sid, parsed);
      } else if (row['blind_cells'] && typeof row['blind_cells'] === 'object') {
        const parsed = parseBlindRecord({
          source_id: sid,
          stance: row['blind_stance'] ?? '',
          cells: row['blind_cells'],
        });
        if (parsed) bySource.set(sid, parsed);
      }
    }
  }

  let explicitCount = 0;
  if (grid && typeof grid['blind_count'] === 'number') {
    explicitCount = Math.max(explicitCount, grid['blind_count']);
  }
  if (extraData && typeof extraData === 'object' && !Array.isArray(extraData)) {
    const obj = extraData as Record<string, unknown>;
    ingestCollection(obj['blinds']);
    ingestCollection(obj['blind_extractions']);
    if (typeof obj['blind_count'] === 'number') {
      explicitCount = Math.max(explicitCount, obj['blind_count']);
    }
  }

  return { count: Math.max(bySource.size, explicitCount), bySource };
}

/** Parse POST /api/reviews/{ref}/compare-blind response (supports array or wrapped object) (U6-9). */
export function parseCompareBlindResponse(
  data: unknown,
  grid: Record<string, unknown> | null,
): { diffs: BlindDiff[]; blindCount: number; hasBlindData: boolean } {
  let diffs: BlindDiff[] = [];
  if (Array.isArray(data)) {
    diffs = data as BlindDiff[];
  } else if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj['diffs'])) diffs = obj['diffs'] as BlindDiff[];
  }
  const blindInfo = extractBlindData(grid, data);
  const diffSourceCount = new Set(diffs.map((d) => d.source_id).filter(Boolean)).size;
  const blindCount = Math.max(blindInfo.count, diffSourceCount);
  const hasBlindData = blindCount > 0 || diffs.length > 0;
  return { diffs, blindCount, hasBlindData };
}

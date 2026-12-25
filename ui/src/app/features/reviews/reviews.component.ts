import { Component, DestroyRef, ElementRef, HostListener, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';
import { AbstractPreview, buildAbstractPreview } from '../../core/abstract-preview';
import { ApiService } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { EventsService } from '../../core/events.service';
import { FocusTrapDirective } from '../../core/focus-trap';
import { ToastService } from '../../core/toast.service';
import { expandCollectionDescendants, extractError, slugify } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { SourceCardComponent } from '../../shared/source-card.component';

export type ReviewStep = 'scope' | 'grid' | 'synthesize';
type PicotsPreset = 'picots' | 'picot' | 'design' | 'none';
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

export interface ReviewRqOption {
  value: string;
  label: string;
  statement: string;
  existingId: string | null;
  fromReview: boolean;
  reviewIndex?: number;
}

export function normalizeQuestionText(text: string): string {
  const clean = text.trim().toLowerCase();
  return clean.replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || clean;
}

/** Build grouped dropdown options for Step 3 "Answers Research Question" (review RQs first, then other workspace RQs). */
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

interface SelectedCell {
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

export const OFFLINE_AGENT_TOOLTIP = 'Agent server is offline — start it via bin/litkit-sbx serve';

export const PROFILE_FIELD_OPTIONS: readonly { key: string; label: string }[] = [
  { key: 'population', label: 'Population' },
  { key: 'intervention', label: 'Intervention' },
  { key: 'comparison', label: 'Comparison' },
  { key: 'outcome', label: 'Outcome' },
  { key: 'time', label: 'Time' },
  { key: 'setting', label: 'Setting' },
  { key: 'design', label: 'Design' },
];

const REVIEWS_SSE_TABLES = new Set([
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

export interface ColumnPresetMeta {
  key: PicotsPreset;
  label: string;
  optionLabel: string;
  summary: string;
  columns: ReviewColumn[];
}

export const COLUMN_PRESETS: readonly ColumnPresetMeta[] = [
  {
    key: 'picots',
    label: 'PICOTS',
    optionLabel: 'PICOTS — Population, Intervention, Comparison, Outcome, Time, Setting',
    summary: 'Full clinical or intervention profile (6 profile columns): extracts Population, Intervention, Comparison, Outcome, Time, and Setting for each included paper.',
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
    summary: 'Standard intervention profile without setting (5 profile columns): extracts Population, Intervention, Comparison, Outcome, and Time for each included paper.',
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
    summary: 'Lightweight empirical profile (3 profile columns): extracts Study Design, Population, and Outcome for each included paper.',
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
    summary: 'No study-profile columns: creates only finding columns from your research questions (or a single Key Finding column if none are entered).',
    columns: [],
  },
];

const PRESET_COLUMNS: Record<PicotsPreset, ReviewColumn[]> = Object.fromEntries(
  COLUMN_PRESETS.map((p) => [p.key, p.columns]),
) as Record<PicotsPreset, ReviewColumn[]>;

export function getColumnPresetMeta(preset: PicotsPreset): ColumnPresetMeta {
  return COLUMN_PRESETS.find((p) => p.key === preset) ?? COLUMN_PRESETS[0];
}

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

/** Parse research questions one per line without splitting commas inside a question (U6-12). */
export function parseReviewQuestions(raw: string): string[] {
  const lines = raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set(lines));
}

export function formatRqColumnLabel(question: string, index: number): string {
  const clean = question.trim();
  if (/^rq\d+\s*:/i.test(clean)) {
    return clean.length > 42 ? `${clean.slice(0, 39)}…` : clean;
  }
  return clean.length > 36 ? `RQ${index + 1}: ${clean.slice(0, 33)}…` : `RQ${index + 1}: ${clean}`;
}

/** Sync rq_N column labels/entries with edited research questions while preserving non-RQ columns (U6-11). */
export function syncColumnsWithQuestions(
  existingColumns: ReviewColumn[],
  newQuestions: string[],
  columnFindingCounts: Record<string, number> = {},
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
    // Keep existing columns if user cleared questions but still has findings or custom columns.
    return existingColumns.length > 0
      ? existingColumns.map((c) => ({ ...c }))
      : [{ key: 'finding', label: 'Key Finding', kind: 'finding' }];
  }

  // Drop empty default 'finding' placeholder once explicit RQ columns exist.
  const keptNonRq = nonRqCols.filter(
    (c) => !(c.key === 'finding' && c.kind !== 'profile' && (columnFindingCounts['finding'] ?? 0) === 0),
  );

  const rqCols: ReviewColumn[] = newQuestions.map((q, idx) => {
    const key = `rq_${idx + 1}`;
    const existing = existingRqByKey.get(key);
    return {
      key,
      label: formatRqColumnLabel(q, idx),
      kind: existing?.kind || 'finding',
    };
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

function firstAuthorKey(row: Record<string, unknown>): string {
  const a = row['authors'];
  if (Array.isArray(a) && a.length > 0) return String(a[0] ?? '').trim();
  if (typeof a === 'string') return a.trim();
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

@Component({
  selector: 'lk-reviews',
  standalone: true,
  imports: [FormsModule, FocusTrapDirective, ExportMenuComponent, OwnerBadgeComponent, CheckBadgeComponent, SourceCardComponent],
  template: `
    <div class="page-wrap" [class.wide-wrap]="Boolean(activeSlug()) && (step() === 'grid' || (step() === 'scope' && Boolean(selectedSourceCard())))">
      @if (error()) {
        <div class="alert row between">
          <span>{{ error() }}</span>
          <button type="button" class="ghost sm" (click)="error.set('')">Dismiss</button>
        </div>
      }

      @if (refreshError()) {
        <div class="alert warn row between" role="alert">
          <span>Refresh failed: {{ refreshError() }}</span>
          <div class="row nowrap">
            <button type="button" class="sm" (click)="retryLoadDetail()">Retry</button>
            <button type="button" class="ghost sm" (click)="refreshError.set('')">Dismiss</button>
          </div>
        </div>
      }

      @if (!activeSlug()) {
        <!-- List View -->
        <header class="page-head row between">
          <div>
            <h1>Literature Reviews</h1>
            <p class="muted mb-0">{{ reviewList().length }} {{ reviewList().length === 1 ? 'review' : 'reviews' }}</p>
          </div>
          <button type="button" class="primary" (click)="toggleCreate()">
            {{ createOpen() ? 'Close' : '+ New Review' }}
          </button>
        </header>

        @if (createOpen()) {
          <section class="card create-card">
            <div class="row between mb-sm">
              <h2>New Literature Review</h2>
              <button type="button" class="ghost sm" (click)="createOpen.set(false)">Cancel</button>
            </div>

            <form class="stack" (ngSubmit)="createReview()">
              <div class="form-grid">
                <label class="field grow">
                  <span class="label">Title</span>
                  <input
                    type="text"
                    [(ngModel)]="newTitle"
                    name="ntitle"
                    placeholder="e.g. Sleep duration and executive function"
                    required
                  />
                </label>
                <label class="field slug-field">
                  <span class="label">Slug (optional)</span>
                  <input
                    type="text"
                    [(ngModel)]="newSlug"
                    name="nslug"
                    [placeholder]="slugify(newTitle) || 'sleep-review'"
                  />
                </label>
              </div>

              <label class="field">
                <span class="label">Research Questions (one question per line)</span>
                <textarea
                  [(ngModel)]="newRqsText"
                  name="nrqs"
                  rows="3"
                  placeholder="How does sleep restriction affect working memory?&#10;Effects of sleep, diet, and exercise on mood in shift workers"
                ></textarea>
              </label>

              <div class="field">
                <label class="label" for="new-review-preset">Columns preset</label>
                <select
                  id="new-review-preset"
                  [(ngModel)]="newPreset"
                  name="npreset"
                  aria-describedby="new-review-preset-explain"
                >
                  @for (p of columnPresets; track p.key) {
                    <option [value]="p.key">{{ p.optionLabel }}</option>
                  }
                </select>
                @let presetMeta = activePresetMeta();
                <div id="new-review-preset-explain" class="preset-explain">
                  <div class="preset-summary">{{ presetMeta.summary }}</div>
                  <div class="preset-cols-preview">
                    <span class="muted">Starting columns:</span>
                    @for (col of presetMeta.columns; track col.key) {
                      <span class="chip preset-col-chip">{{ col.label }}</span>
                    }
                    <span class="chip preset-col-chip preset-col-finding">{{ previewFindingColsLabel() }}</span>
                  </div>
                  <div class="muted sub-meta">
                    Presets set the initial Extraction Grid columns (profile fields + one finding column per RQ, or Key Finding if blank). You can add, rename, or remove columns anytime in Config.
                  </div>
                </div>
              </div>

              @if (collections().length > 0) {
                <div class="field">
                  <span class="label">Collection scope (optional — leave unselected for all sources)</span>
                  <div class="row scope-pills" role="group" aria-label="Restrict new review to collections">
                    <button
                      type="button"
                      class="pill"
                      [class.active]="newScopeCollections().length === 0"
                      [attr.aria-pressed]="newScopeCollections().length === 0"
                      (click)="newScopeCollections.set([])"
                    >
                      All sources
                    </button>
                    @for (col of collections(); track col['id'] || col['name']) {
                      @let cname = String(col['name'] ?? '');
                      <button
                        type="button"
                        class="pill"
                        [class.active]="newScopeCollections().includes(cname)"
                        [attr.aria-pressed]="newScopeCollections().includes(cname)"
                        [title]="String(col['path'] || cname)"
                        (click)="toggleNewScopeCollection(cname)"
                      >
                        {{ col['path'] || cname }}
                      </button>
                    }
                  </div>
                </div>
              }

              <div class="critique-field">
                <label class="row check-opt">
                  <input type="checkbox" [(ngModel)]="newAppraisal" name="napp" />
                  <span>Include critical appraisal (critique)</span>
                </label>
                <p class="muted sub-meta critique-explain">
                  When running <strong>Fill cells</strong>, the AI also critiques each included paper for overclaiming, confounders, methodological flaws, or gaps (distinct from author-stated limitations) and shows critiques beside findings in the Extraction Grid. Uses extra Primary LLM calls; toggle anytime in Config.
                </p>
              </div>

              <div class="row end">
                <button type="submit" class="primary" [disabled]="saving() || !newTitle.trim()">
                  {{ saving() ? 'Creating…' : 'Create Review' }}
                </button>
              </div>
            </form>
          </section>
        }

        @if (reviewList().length === 0) {
          <div class="empty">
            No literature reviews yet. Create one to screen sources, extract a structured grid, and synthesize findings.
          </div>
        } @else {
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Title</th>
                  <th title="Whether Fill cells also runs critical appraisal (critique) on included papers">Critique</th>
                  <th>Scope &amp; Columns</th>
                  <th class="col-actions">Export</th>
                </tr>
              </thead>
              <tbody>
                @for (r of reviewList(); track r['id']) {
                  <tr>
                    <td>
                      <button type="button" class="link-btn" (click)="openReview(String(r['slug']))">
                        {{ r['title'] }}
                      </button>
                      <div class="muted mono sub-meta">{{ r['slug'] }}</div>
                    </td>
                    <td>
                      @if (r['appraisal']) {
                        <span class="chip" title="Fill cells also runs critical appraisal and shows critiques beside findings">Critique</span>
                      } @else {
                        <span class="muted" title="Standard extraction without critical appraisal">Standard</span>
                      }
                    </td>
                    <td class="muted">
                      {{ reviewQuestionsCount(r) }} RQs · {{ reviewColumnsCount(r) }} columns
                      @let rScopeCols = reviewScopeCollections(r);
                      @if (rScopeCols.length > 0) {
                        · {{ rScopeCols.join(', ') }}
                      }
                    </td>
                    <td class="col-actions">
                      <lk-export-menu kind="review" [entityId]="String(r['id'])" [includeCsv]="true" [compact]="true" />
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      } @else if (grid(); as g) {
        <!-- Literature Review Detail: 3-Step Stepper -->
        <header class="detail-head">
          <div class="row between">
            <div class="row">
              <button type="button" class="ghost sm" (click)="backToList()">← Reviews</button>
              <span class="muted mono">{{ reviewSlug(g) }}</span>
            </div>
            <div class="row">
              <button type="button" class="sm" [class.active-toggle]="configOpen()" (click)="toggleConfig(g)">
                {{ configOpen() ? 'Close Config' : 'Config' }}
              </button>
              <lk-export-menu
                kind="review"
                [entityId]="reviewId(g)"
                [includeCsv]="true"
                [compact]="true"
              />
              @if (!confirmDeleteReview()) {
                <button type="button" class="ghost sm danger-text" (click)="confirmDeleteReview.set(true)">
                  Delete review
                </button>
              }
            </div>
          </div>
          <h1 class="detail-title">{{ reviewTitle(g) }}</h1>

          @if (confirmDeleteReview()) {
            <div class="delete-confirm-bar row between mt-xs" role="alert">
              <span>
                Delete review <strong>“{{ reviewTitle(g) }}”</strong>? This permanently removes
                <strong>{{ inclusionsCount(g) }}</strong> screening decision(s) (extracted findings are kept).
                This cannot be undone.
              </span>
              <div class="row nowrap">
                <button type="button" class="danger sm" [disabled]="mutating()" (click)="deleteReview(reviewId(g))">
                  {{ mutating() ? 'Deleting…' : 'Confirm delete' }}
                </button>
                <button type="button" class="ghost sm" [disabled]="mutating()" (click)="confirmDeleteReview.set(false)">
                  Cancel
                </button>
              </div>
            </div>
          }
        </header>

        @if (configOpen()) {
          <section class="card config-card">
            <div class="row between mb-sm">
              <h2>Review Configuration</h2>
              <button type="button" class="ghost sm" (click)="configOpen.set(false)">Close</button>
            </div>
            <form class="stack" (ngSubmit)="saveConfig(reviewId(g))">
              <label class="field">
                <span class="label">Title</span>
                <input type="text" [(ngModel)]="cfgTitle" name="ctitle" required />
              </label>
              <label class="field">
                <span class="label">Research Questions (one question per line — updates grid RQ headers)</span>
                <textarea
                  [(ngModel)]="cfgQuestionsText"
                  (ngModelChange)="onCfgQuestionsChanged($event, g)"
                  name="cqs"
                  rows="3"
                ></textarea>
              </label>
              <div class="form-grid">
                <label class="field grow">
                  <span class="label">Inclusion Criteria (one per line)</span>
                  <textarea [(ngModel)]="cfgIncludeText" name="cinc" rows="3" placeholder="Peer-reviewed empirical studies…"></textarea>
                </label>
                <label class="field grow">
                  <span class="label">Exclusion Criteria (one per line)</span>
                  <textarea [(ngModel)]="cfgExcludeText" name="cexc" rows="3" placeholder="Case reports, non-English…"></textarea>
                </label>
              </div>

              @if (collections().length > 0 || cfgScopeCollections().length > 0) {
                <div class="field">
                  <span class="label">Collection scope (leave unselected for all sources)</span>
                  <div class="row scope-pills" role="group" aria-label="Restrict review to collections">
                    <button
                      type="button"
                      class="pill"
                      [class.active]="cfgScopeCollections().length === 0"
                      [attr.aria-pressed]="cfgScopeCollections().length === 0"
                      (click)="cfgScopeCollections.set([])"
                    >
                      All sources
                    </button>
                    @for (col of cfgScopeCollectionOptions(); track col.name) {
                      <button
                        type="button"
                        class="pill"
                        [class.active]="cfgScopeCollections().includes(col.name)"
                        [attr.aria-pressed]="cfgScopeCollections().includes(col.name)"
                        [title]="col.path"
                        (click)="toggleCfgScopeCollection(col.name)"
                      >
                        {{ col.path }}
                      </button>
                    }
                  </div>
                </div>
              }

              <!-- Configurable Extraction Grid Columns (U6-11) -->
              <div class="cfg-cols-box">
                <div class="row between mb-xs">
                  <span class="label">Extraction Grid Columns ({{ cfgColumns().length }})</span>
                  <span class="muted sub-meta">Keys stay stable; editing questions above updates RQ column labels.</span>
                </div>
                <div class="stack col-edit-list">
                  @for (col of cfgColumns(); track col.key; let i = $index) {
                    @let fcnt = columnDataCount(g, col.key);
                    <div class="row col-edit-row">
                      <span class="mono muted col-key-tag">{{ col.key }}</span>
                      <span class="chip">{{ col.kind }}</span>
                      <input
                        type="text"
                        class="grow"
                        [ngModel]="col.label"
                        (ngModelChange)="updateCfgColLabel(i, $event)"
                        [name]="'ccol_' + col.key"
                        aria-label="Column label"
                      />
                      @if (fcnt > 0) {
                        <span class="muted sub-meta" [title]="fcnt + ' populated cell(s) in this column'">{{ fcnt }} filled</span>
                      }
                      @if (pendingRemoveColKey() === col.key) {
                        <span class="danger-text sub-meta">Hides {{ fcnt }} filled cell(s)?</span>
                        <button type="button" class="danger sm" (click)="confirmRemoveCfgCol(col.key)">Remove</button>
                        <button type="button" class="ghost sm" (click)="pendingRemoveColKey.set('')">Cancel</button>
                      } @else {
                        <button type="button" class="ghost sm danger-text" (click)="requestRemoveCfgCol(col.key, fcnt)">
                          Remove
                        </button>
                      }
                    </div>
                  }
                </div>
                <div class="row mt-xs">
                  @if (newColKind === 'profile') {
                    <select
                      [(ngModel)]="newColProfileKey"
                      name="newColProfileKey"
                      aria-label="Profile field"
                      class="grow"
                      [disabled]="availableProfileFields().length === 0"
                    >
                      @if (availableProfileFields().length === 0) {
                        <option value="">All profile fields already added</option>
                      } @else {
                        <option value="">Select profile field…</option>
                        @for (pf of availableProfileFields(); track pf.key) {
                          <option [value]="pf.key">{{ pf.label }} ({{ pf.key }})</option>
                        }
                      }
                    </select>
                  } @else {
                    <input
                      type="text"
                      [(ngModel)]="newColLabel"
                      name="newColLabel"
                      placeholder="New column label…"
                      class="grow"
                    />
                  }
                  <select
                    [ngModel]="newColKind"
                    (ngModelChange)="onNewColKindChange($event)"
                    name="newColKind"
                    aria-label="New column kind"
                  >
                    <option value="finding">Finding</option>
                    <option value="profile">Profile</option>
                  </select>
                  <button
                    type="button"
                    class="sm"
                    [disabled]="newColKind === 'profile' ? !newColProfileKey : !newColLabel.trim()"
                    (click)="addCfgCol()"
                  >
                    + Add column
                  </button>
                </div>
              </div>

              <div class="critique-field">
                <label class="row check-opt">
                  <input type="checkbox" [(ngModel)]="cfgAppraisal" name="capp" />
                  <span>Include critical appraisal (critique)</span>
                </label>
                <p class="muted sub-meta critique-explain">
                  When running <strong>Fill cells</strong>, the AI also critiques each included paper for overclaiming, confounders, methodological flaws, or gaps (distinct from author-stated limitations) and shows critiques beside findings in the Extraction Grid. Uses extra Primary LLM calls.
                </p>
              </div>

              <div class="row end">
                <button type="button" class="ghost" (click)="configOpen.set(false)">Cancel</button>
                <button type="submit" class="primary" [disabled]="saving()">
                  {{ saving() ? 'Saving…' : 'Save Config' }}
                </button>
              </div>
            </form>
          </section>
        }

        <!-- 3-Step Stepper -->
        <nav class="stepper" aria-label="Review workflow steps">
          <button type="button" class="step-btn" [class.active]="step() === 'scope'" (click)="setStep('scope')">
            <span class="step-num">1</span>
            <span>Scope &amp; Screening</span>
            <span class="step-meta">{{ gridRows(g).length }} included</span>
          </button>
          <span class="step-sep" aria-hidden="true">·</span>
          <button type="button" class="step-btn" [class.active]="step() === 'grid'" (click)="setStep('grid')">
            <span class="step-num">2</span>
            <span>Extraction Grid</span>
            <span class="step-meta">{{ gridRows(g).length }} × {{ gridColumns(g).length }}</span>
          </button>
          <span class="step-sep" aria-hidden="true">·</span>
          <button type="button" class="step-btn" [class.active]="step() === 'synthesize'" (click)="setStep('synthesize')">
            <span class="step-num">3</span>
            <span>Synthesize &amp; Export</span>
            <span class="step-meta">{{ linkedSyntheses().length }} findings</span>
          </button>
        </nav>

        <!-- STEP 1: Scope & Screening -->
        @if (step() === 'scope') {
          <section class="card quiet-card">
            <div class="row between mb-sm">
              <div>
                <h3>Scope &amp; Criteria</h3>
                @if (reviewQuestions(g).length > 0) {
                  <ul class="clean-list">
                    @for (q of reviewQuestionLabels(g); track $index) {
                      <li class="prose-sm">{{ q }}</li>
                    }
                  </ul>
                } @else {
                  <p class="muted mb-0">No research questions defined yet. Click <strong>Config</strong> to add RQs and criteria.</p>
                }
              </div>
              <div class="row nowrap">
                @if (screeningReview() && screeningReviewId() === reviewId(g)) {
                  <span class="muted tiny-txt">
                    @if (screenProgress(); as sp) {
                      Screening {{ sp.current }} of {{ sp.total }} ({{ sp.included }} incl. / {{ sp.excluded }} excl.)…
                    } @else {
                      Screening…
                    }
                  </span>
                  <button type="button" class="ghost sm danger-text" (click)="stopReviewScreen()">Stop</button>
                } @else if (screeningReview()) {
                  <span class="muted tiny-txt">
                    Screening another review@if (screenProgress(); as sp) { ({{ sp.current }}/{{ sp.total }})}…
                  </span>
                  <button type="button" class="ghost sm danger-text" (click)="stopReviewScreen()">Stop</button>
                } @else {
                  <button
                    type="button"
                    (click)="requestBatchConfirm('screen_abstracts', g)"
                    [disabled]="screenableCandidates().length === 0"
                    [title]="screenableCandidates().length === 0
                      ? 'All sources have been screened or decided'
                      : 'Screen ' + screenableCandidates().length + ' undecided source(s) from title and abstract (when in doubt, includes)'"
                  >
                    Screen abstracts ({{ screenableCandidates().length }})
                  </button>
                }
              </div>
            </div>

            @if (criteriaList(g, 'include').length > 0 || criteriaList(g, 'exclude').length > 0) {
              <div class="criteria-grid">
                <div>
                  <div class="crit-label ok-text">Include if</div>
                  <ul class="clean-list muted">
                    @for (c of criteriaList(g, 'include'); track $index) {
                      <li>{{ c }}</li>
                    }
                  </ul>
                </div>
                <div>
                  <div class="crit-label danger-text">Exclude if</div>
                  <ul class="clean-list muted">
                    @for (c of criteriaList(g, 'exclude'); track $index) {
                      <li>{{ c }}</li>
                    }
                  </ul>
                </div>
              </div>
            }

            @if (collections().length > 0 || activeScopeCollections().length > 0) {
              <div class="scope-bar row" role="group" aria-label="Restrict screening to collections">
                <span class="label">Collection scope:</span>
                <button
                  type="button"
                  class="pill"
                  [class.active]="activeScopeCollections().length === 0"
                  [attr.aria-pressed]="activeScopeCollections().length === 0"
                  [disabled]="mutating()"
                  (click)="setReviewScopeCollections(g, [])"
                >
                  All sources
                </button>
                @for (col of scopeCollectionOptions(); track col.name) {
                  <button
                    type="button"
                    class="pill"
                    [class.active]="activeScopeCollections().includes(col.name)"
                    [attr.aria-pressed]="activeScopeCollections().includes(col.name)"
                    [disabled]="mutating()"
                    [title]="col.path"
                    (click)="toggleReviewScopeCollection(g, col.name)"
                  >
                    {{ col.path }}
                  </button>
                }
                @if (outOfScopeDecidedCount() > 0) {
                  <span
                    class="muted sub-meta out-of-scope-note"
                    title="Human include/exclude decisions outside the selected collection(s) are preserved."
                  >
                    +{{ outOfScopeDecidedCount() }} decided outside scope
                  </span>
                }
              </div>
            }
          </section>

          <div class="row between mb-sm screen-toolbar">
            <div class="row">
              <input
                type="search"
                [ngModel]="screenFilter()"
                (ngModelChange)="screenFilter.set($event)"
                name="sfilter"
                placeholder="Filter by title, author, slug, year…"
                class="filter-input"
              />
              <button
                type="button"
                class="pill"
                [class.active]="undecidedOnly()"
                [attr.aria-pressed]="undecidedOnly()"
                (click)="toggleUndecidedOnly()"
              >
                Undecided only
              </button>
              <button
                type="button"
                class="pill"
                [class.active]="showAbstracts()"
                [attr.aria-pressed]="showAbstracts()"
                (click)="toggleShowAbstracts()"
              >
                {{ showAbstracts() ? 'Abstracts: On' : 'Abstracts: Off' }}
              </button>
              <div class="row stat-pills" role="group" aria-label="Filter by screening status">
                <button
                  type="button"
                  class="pill"
                  [class.active]="screenStatusFilter() === 'included'"
                  (click)="toggleStatusFilter('included')"
                >
                  {{ screeningStats().included }} included
                </button>
                <button
                  type="button"
                  class="pill"
                  [class.active]="screenStatusFilter() === 'excluded'"
                  (click)="toggleStatusFilter('excluded')"
                >
                  {{ screeningStats().excluded }} excluded
                </button>
                <button
                  type="button"
                  class="pill"
                  [class.active]="screenStatusFilter() === 'proposed'"
                  (click)="toggleStatusFilter('proposed')"
                >
                  {{ screeningStats().proposed }} proposed
                </button>
                <button
                  type="button"
                  class="pill"
                  [class.active]="screenStatusFilter() === 'undecided'"
                  (click)="toggleStatusFilter('undecided')"
                >
                  {{ screeningStats().undecided }} undecided
                </button>
              </div>
            </div>
            <span class="muted kbd-hint" title="Keyboard shortcuts when not typing in an input">
              Keys: <kbd>j</kbd>/<kbd>k</kbd> move · <kbd>i</kbd> include · <kbd>e</kbd> exclude · <kbd>m</kbd> maybe
            </span>
          </div>

          @if (filteredCandidates().length === 0) {
            @if (papers().length === 0) {
              <div class="empty">No candidate sources in the workspace yet.</div>
            } @else if (scopedPapers().length === 0 && activeScopeCollections().length > 0) {
              <div class="empty">
                No sources in the selected collection scope.
                <button type="button" class="sm ml-xs" (click)="setReviewScopeCollections(g, [])">Show all sources</button>
              </div>
            } @else {
              <div class="empty">
                No matching sources.
                <button type="button" class="sm ml-xs" (click)="clearScreeningFilters()">Clear filter</button>
              </div>
            }
          } @else {
            <div class="screen-workspace" [class.with-card]="Boolean(selectedSourceCard())">
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Source</th>
                      <th class="reason-col">Reason</th>
                      <th class="status-col">Status</th>
                      <th class="col-screen">Decision</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (src of filteredCandidates(); track src['id']) {
                      @let sid = String(src['id']);
                      @let sslug = String(src['slug']);
                      @let st = candidateStatus(sid, sslug);
                      @let rowBusy = isSourceBusy(sid);
                      @let rowErr = rowErrors()[sid];
                      <tr
                        [class.focused-row]="focusedSourceId() === sid"
                        [attr.data-screen-row]="sid"
                        (click)="focusedSourceId.set(sid)"
                      >
                        <td>
                          <div class="src-head-line">
                            <button type="button" class="link-btn src-title-btn" (click)="cite.openSource(sslug)">
                              {{ src['title'] }}
                            </button>
                            <button
                              type="button"
                              class="ghost sm card-open-btn"
                              [class.active-toggle]="selectedSourceCardId() === sid"
                              [attr.aria-expanded]="selectedSourceCardId() === sid"
                              [attr.aria-label]="'Source card for ' + String(src['title'] || sslug)"
                              (click)="toggleSourceCard(sid); $event.stopPropagation()"
                            >
                              Card
                            </button>
                          </div>
                          <div class="muted sub-meta src-bib-line">
                            @let authLine = sourceAuthorsShort(src);
                            @if (authLine) {
                              <span>{{ authLine }}</span>
                            }
                            @if (src['venue']) {
                              @if (authLine) { <span> · </span> }
                              <span>{{ src['venue'] }}</span>
                            }
                            @if (src['year']) {
                              @if (authLine || src['venue']) { <span> · </span> }
                              <span>{{ src['year'] }}</span>
                            }
                            @if (authLine || src['venue'] || src['year']) { <span> · </span> }
                            <span class="mono">{{ sslug }}</span>
                          </div>
                          @let srcCols = sourceCollections(src);
                          @if (srcCols.length > 0) {
                            <div class="src-col-chips">
                              @for (cname of srcCols; track cname) {
                                <span class="chip tiny-chip">{{ cname }}</span>
                              }
                            </div>
                          }
                          @let cardSnip = sourceCardSnippet(src);
                          @if (cardSnip) {
                            <div class="src-card-snippet">{{ cardSnip }}</div>
                          }
                          @let absPrev = candidateAbstractPreview(sid, reasonDraft(sid, st.reason));
                          @if (absPrev.hasAbstract) {
                            @let absShown = isAbstractVisible(sid);
                            @if (absShown) {
                              <div class="abs-preview" (click)="$event.stopPropagation()">
                                <p class="abs-preview-text">
                                  @for (seg of absPrev.fullSegments; track $index) {
                                    @if (seg.highlight) {
                                      <mark class="abs-hl">{{ seg.text }}</mark>
                                    } @else {
                                      <span>{{ seg.text }}</span>
                                    }
                                  }
                                </p>
                                <button
                                  type="button"
                                  class="link-btn abs-toggle muted"
                                  (click)="toggleAbstractVisible(sid)"
                                >
                                  Hide abstract
                                </button>
                              </div>
                            } @else {
                              <button
                                type="button"
                                class="link-btn abs-toggle muted"
                                (click)="toggleAbstractVisible(sid); $event.stopPropagation()"
                              >
                                Show abstract
                              </button>
                            }
                          }
                          @if (rowErr) {
                            <div class="row-error" role="alert">
                              <span>{{ rowErr }}</span>
                              <button type="button" class="ghost sm" (click)="clearRowError(sid); $event.stopPropagation()">×</button>
                            </div>
                          }
                        </td>
                        <td class="reason-col">
                          <textarea
                            rows="3"
                            class="inline-reason"
                            [attr.data-reason-src]="sid"
                            [attr.aria-label]="'Screening reason for ' + String(src['title'] || sslug)"
                            [ngModel]="reasonDraft(sid, st.reason)"
                            (ngModelChange)="setReasonDraft(sid, $event)"
                            (keydown.enter)="onReasonEnter($event, reviewId(g), sid, sslug, st)"
                            (blur)="saveReasonIfChanged(reviewId(g), sid, sslug, st)"
                            [name]="'r_' + sid"
                            placeholder="Add reason… (Enter saves, Shift+Enter newline)"
                          ></textarea>
                          @if (reasonStatus(sid) === 'saved') {
                            <div class="reason-hint ok-text">Saved</div>
                          } @else if (reasonStatus(sid) === 'saving') {
                            <div class="reason-hint muted">Saving…</div>
                          } @else if (hasUndecidedDraft(sid, st)) {
                            <div class="reason-hint muted">Saved with your decision</div>
                          }
                        </td>
                        <td class="status-col">
                          @let icon = statusIcon(st);
                          <span
                            class="status-icon"
                            [class]="icon.kind"
                            [title]="icon.label"
                            [attr.aria-label]="icon.label"
                            role="img"
                          >
                            <span aria-hidden="true">{{ icon.glyph }}</span>
                          </span>
                        </td>
                        <td class="col-screen">
                          <div class="row nowrap">
                            <button
                              type="button"
                              class="sm"
                              [class.primary]="st.decision === 'include' && st.owner === 'human'"
                              [disabled]="rowBusy"
                              (click)="decideSource(reviewId(g), sid, sslug, 'include', st.proposalId)"
                            >
                              Include
                            </button>
                            <button
                              type="button"
                              class="sm"
                              [class.danger]="st.decision === 'exclude' && st.owner === 'human'"
                              [disabled]="rowBusy"
                              (click)="decideSource(reviewId(g), sid, sslug, 'exclude', st.proposalId)"
                            >
                              Exclude
                            </button>
                            <button
                              type="button"
                              class="sm ghost"
                              [disabled]="rowBusy"
                              (click)="decideSource(reviewId(g), sid, sslug, 'maybe', st.proposalId)"
                            >
                              Clear
                            </button>
                          </div>
                        </td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>

              @if (selectedSourceCard(); as cardSrc) {
                @let csid = String(cardSrc['id']);
                @let cslug = String(cardSrc['slug']);
                @let cst = candidateStatus(csid, cslug);
                @let cabs = candidateAbstractPreview(csid, reasonDraft(csid, cst.reason));
                <aside class="source-card-drawer" aria-label="Source card drawer">
                  <lk-source-card
                    [source]="cardSrc"
                    [abstractSegments]="cabs.hasAbstract ? cabs.fullSegments : null"
                    [abstractText]="candidateAbstractText(csid)"
                    (closeCard)="closeSourceCard()"
                    (openReader)="cite.openSource($event)"
                  />
                </aside>
              }
            </div>
          }
        }

        <!-- STEP 2: Extraction Grid -->
        @if (step() === 'grid') {
          <div class="row between mb-sm">
            <div class="row">
              <span class="muted">
                Click or press Enter on any cell to inspect, edit, approve, or reject.
              </span>
              <label class="row sort-picker">
                <span class="muted sub-meta">Sort</span>
                <select
                  [ngModel]="gridSort()"
                  (ngModelChange)="gridSort.set($event)"
                  name="gsort"
                  aria-label="Sort extraction grid rows"
                >
                  <option value="title">Title (A–Z)</option>
                  <option value="year_asc">Year (oldest first)</option>
                  <option value="year_desc">Year (newest first)</option>
                  <option value="author">Author (A–Z)</option>
                </select>
              </label>
            </div>
            <div class="row">
              <button
                type="button"
                class="sm"
                (click)="requestBatchConfirm('fill_cells', g)"
                [disabled]="!wsState.online() || gridRows(g).length === 0"
                [title]="!wsState.online()
                  ? offlineAgentTooltip
                  : gridRows(g).length === 0
                    ? 'Include at least one paper in Step 1 first'
                    : 'Ask Primary LLM to extract grid cell values across included papers'"
              >
                Fill cells (/propose)
              </button>
              <button
                type="button"
                class="sm"
                (click)="requestBatchConfirm('blind_second_reader', g)"
                [disabled]="!wsState.online() || gridRows(g).length === 0"
                [title]="!wsState.online()
                  ? offlineAgentTooltip
                  : gridRows(g).length === 0
                    ? 'Include at least one paper in Step 1 first'
                    : 'Run an independent blind second-reader extraction (Primary LLM or second-reader override)'"
              >
                Blind second-reader (/verify)
              </button>
              <button type="button" class="sm" (click)="compareBlind(reviewId(g))">
                Compare blind
              </button>
            </div>
          </div>

          @if (blindChecked()) {
            @if (!blindHasData()) {
              <div class="alert warn row between" role="status">
                <span>No second-reader extraction yet — run blind second reader first.</span>
                <button type="button" class="ghost sm" (click)="blindChecked.set(false)">Dismiss</button>
              </div>
            } @else if (blindDiffs().length === 0) {
              <div class="alert ok row between" role="status">
                <span>
                  Blind comparison complete — compared {{ blindComparedCount() }} of {{ gridRows(g).length }} paper(s) (stance only), 0 stance disagreements found.
                </span>
                <button type="button" class="ghost sm" (click)="blindChecked.set(false)">Dismiss</button>
              </div>
            } @else {
              <div class="alert warn" role="status">
                <div class="row between mb-xs">
                  <strong>
                    {{ blindDiffs().length }} blind second-reader disagreement(s) flagged
                    @if (blindComparedCount() > 0) {
                      (compared {{ blindComparedCount() }} of {{ gridRows(g).length }} paper(s))
                    }
                  </strong>
                  <button type="button" class="ghost sm" (click)="blindChecked.set(false)">Dismiss</button>
                </div>
                <ul class="clean-list">
                  @for (d of blindDiffs(); track d.item_id + d.column) {
                    @let bval = blindDiffSummaryText(g, d);
                    <li>
                      <button
                        type="button"
                        class="link-btn"
                        (click)="openCellByIds(g, d.source_id, d.column)"
                      >
                        {{ sourceTitleById(g, d.source_id) }} · {{ colLabelByKey(g, d.column) }}
                      </button>
                      — first <strong>{{ d.first }}</strong> vs blind <strong>{{ d.blind }}</strong>
                      @if (bval) {
                        <span class="muted"> · Second reader wrote: “{{ bval }}”</span>
                      }
                      <span class="mono muted"> ({{ d.item_id }})</span>
                    </li>
                  }
                </ul>
              </div>
            }
          }

          @if (gridRows(g).length === 0) {
            <div class="empty">
              No human-included sources yet. Return to <strong>1 · Scope &amp; Screening</strong> to include sources.
            </div>
          } @else {
            <div class="grid-workspace" [class.with-inspector]="Boolean(selectedCell())">
              <div class="table-wrap grid-scroll">
                <table class="grid-table" role="grid">
                  <thead>
                    <tr>
                      <th class="sticky-col">Source</th>
                      <th class="year-col">Year</th>
                      @for (col of gridColumns(g); track col['key']) {
                        <th>{{ col['label'] || col['key'] }}</th>
                      }
                    </tr>
                  </thead>
                  <tbody>
                    @for (row of gridRows(g); track row['source_id']; let rIdx = $index) {
                      <tr>
                        <td class="sticky-col">
                          <button type="button" class="link-btn" (click)="cite.openSource(String(row['slug']))">
                            {{ row['title'] }}
                          </button>
                          <div class="muted mono sub-meta">{{ row['slug'] }}</div>
                        </td>
                        <td class="muted mono year-col">{{ row['year'] || '—' }}</td>
                        @for (col of gridColumns(g); track col['key']; let cIdx = $index) {
                          <td
                            class="grid-cell"
                            role="gridcell"
                            tabindex="0"
                            [attr.data-cell-pos]="rIdx + ':' + cIdx"
                            [attr.aria-selected]="isCellSelected(String(row['source_id']), String(col['key']))"
                            [class.selected-cell]="isCellSelected(String(row['source_id']), String(col['key']))"
                            (click)="selectCell(row, col)"
                            (keydown)="onGridCellKeydown($event, g, rIdx, cIdx, row, col)"
                          >
                            <div class="cell-preview">{{ formatCell(row, String(col['key'])) }}</div>
                            @let meta = cellBadgeSummary(row, String(col['key']));
                            @if (meta) {
                              <div class="cell-meta">
                                <span class="tiny-state" [attr.data-state]="meta.state">{{ meta.glyph }}</span>
                                <span class="muted">{{ meta.owner === 'human' ? 'Yours' : 'AI' }}</span>
                                @if (meta.count > 1) {
                                  <span class="cell-count mono" [title]="meta.count + ' findings in this cell'">({{ meta.count }})</span>
                                }
                              </div>
                            }
                          </td>
                        }
                      </tr>
                    }
                  </tbody>
                </table>
              </div>

              <!-- Sticky Side / Docked Cell Inspector Drawer (U6-5, U6-8, U6-9) -->
              @if (selectedCell(); as sc) {
                <aside class="card inspector-drawer" aria-label="Cell Inspector">
                  <div class="row between mb-sm inspector-head">
                    <div class="grow">
                      <h3 class="inspector-title">Cell Inspector</h3>
                      <div class="row">
                        <button type="button" class="link-btn" (click)="cite.openSource(sc.sourceSlug)">
                          {{ sc.sourceTitle }}
                        </button>
                        <span class="muted">·</span>
                        <span class="chip">{{ sc.colLabel }}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      class="ghost sm icon-close-btn"
                      aria-label="Close cell inspector"
                      title="Close (Esc)"
                      (click)="closeCellInspector()"
                    >✕</button>
                  </div>

                  @if (sc.colKind === 'profile') {
                    @let pcell = activeProfileCell(g, sc);
                    @let pKey = 'profile:' + sc.sourceId + ':' + sc.colKey;
                    @if (editingProfileCell()) {
                      <form class="stack edit-box" (ngSubmit)="saveProfileCellEdit(sc, pcell)">
                        <label class="field">
                          <span class="label">{{ sc.colLabel }}</span>
                          <textarea
                            [(ngModel)]="profileEditValue"
                            name="profEditVal"
                            rows="3"
                            placeholder="Enter value for {{ sc.colLabel }}…"
                            required
                          ></textarea>
                        </label>
                        <div class="row">
                          <button type="submit" class="primary sm" [disabled]="!profileEditValue.trim() || mutating()">
                            {{ mutating() ? 'Saving…' : 'Save value' }}
                          </button>
                          <button type="button" class="ghost sm" [disabled]="mutating()" (click)="editingProfileCell.set(false)">
                            Cancel
                          </button>
                        </div>
                      </form>
                    } @else if (pcell) {
                      <div class="stack">
                        <div class="prose">{{ pcell['value'] }}</div>
                        <div class="row">
                          <lk-owner-badge [owner]="String(pcell['owner'] || 'agent')" />
                          <lk-check-badge [state]="String(pcell['check_state'] || 'unchecked')" />
                          @if (pcell['quote_id']) {
                            <button
                              type="button"
                              class="link-btn quote-link"
                              (click)="openQuoteRef(sc.sourceSlug, String(pcell['quote_id']))"
                            >
                              View verbatim quote →
                            </button>
                          }
                        </div>
                        <div class="row">
                          @if (pcell['owner'] !== 'human' || pcell['check_state'] !== 'checked') {
                            <button type="button" class="primary sm" [disabled]="mutating()" (click)="approveProfileCell(sc.sourceId, sc.colKey)">
                              ✓ Approve
                            </button>
                          }
                          <button type="button" class="sm" [disabled]="mutating()" (click)="startEditProfileCell(pcell)">
                            Edit
                          </button>
                          @if (pcell['check_state'] !== 'rejected') {
                            <button type="button" class="danger sm" [disabled]="mutating()" (click)="openRejectTarget(pKey)">
                              ✗ Reject
                            </button>
                          }
                          @if (confirmDeleteCellKey() === pKey) {
                            <button type="button" class="danger sm" [disabled]="mutating()" (click)="deleteProfileCell(sc.sourceId, sc.colKey)">
                              Confirm delete
                            </button>
                            <button type="button" class="ghost sm" [disabled]="mutating()" (click)="confirmDeleteCellKey.set('')">
                              Cancel
                            </button>
                          } @else {
                            <button type="button" class="ghost sm danger-text" [disabled]="mutating()" (click)="requestDeleteCell(pKey)">
                              Delete
                            </button>
                          }
                        </div>
                        @if (rejectTarget() === pKey) {
                          <form class="stack inline-reject" (ngSubmit)="rejectProfileCell(sc.sourceId, sc.colKey)">
                            <label class="row check-opt">
                              <input type="checkbox" [(ngModel)]="rejectDeleteDefault" name="pdel" />
                              <span>Delete entry from grid</span>
                            </label>
                            @if (!rejectDeleteDefault) {
                              <input
                                type="text"
                                [(ngModel)]="rejectNote"
                                name="pnote"
                                placeholder="Rejection reason (required)…"
                                required
                              />
                            }
                            <div class="row">
                              <button
                                type="submit"
                                class="danger sm"
                                [disabled]="(!rejectDeleteDefault && !rejectNote.trim()) || mutating()"
                              >
                                {{ rejectDeleteDefault ? 'Reject & Delete' : 'Confirm Reject' }}
                              </button>
                              <button type="button" class="ghost sm" (click)="cancelReject()">Cancel</button>
                            </div>
                          </form>
                        }
                      </div>
                    } @else {
                      <div class="stack">
                        <p class="muted mb-0">No value extracted for <strong>{{ sc.colLabel }}</strong> yet.</p>
                        <div class="row">
                          <button type="button" class="primary sm" (click)="startEditProfileCell(null)">
                            + Add value
                          </button>
                        </div>
                      </div>
                    }
                  } @else {
                    @let fcells = activeFindingCells(g, sc);
                    @if (fcells.length === 0) {
                      <p class="muted mb-sm">No findings extracted for <strong>{{ sc.colLabel }}</strong> yet.</p>
                    } @else {
                      <div class="stack mb-sm">
                        @for (f of fcells; track f['id']) {
                          @let fid = String(f['id']);
                          <div class="finding-box">
                            @if (editingFindingId() === fid) {
                              <form class="stack" (ngSubmit)="saveFindingEdit(fid)">
                                <label class="field">
                                  <span class="label">Statement</span>
                                  <textarea
                                    [(ngModel)]="editFindingStatement"
                                    name="efStmt"
                                    rows="3"
                                    required
                                  ></textarea>
                                </label>
                                <label class="field">
                                  <span class="label">Stance</span>
                                  <select [(ngModel)]="editFindingStance" name="efStance">
                                    <option value="">Unspecified</option>
                                    <option value="supports">supports</option>
                                    <option value="contests">contests</option>
                                    <option value="mixed">mixed</option>
                                  </select>
                                </label>
                                <div class="row">
                                  <button type="submit" class="primary sm" [disabled]="!editFindingStatement.trim() || mutating()">
                                    {{ mutating() ? 'Saving…' : 'Save changes' }}
                                  </button>
                                  <button type="button" class="ghost sm" [disabled]="mutating()" (click)="editingFindingId.set('')">
                                    Cancel
                                  </button>
                                </div>
                              </form>
                            } @else {
                              <div class="prose mb-xs">{{ f['statement'] }}</div>
                              <div class="row mb-xs">
                                <span class="mono muted">{{ fid }}</span>
                                @if (f['stance']) {
                                  <span class="chip">{{ f['stance'] }}</span>
                                }
                                <lk-owner-badge
                                  [owner]="String(f['owner'] || 'agent')"
                                  [originActor]="f['origin_actor'] ? String(f['origin_actor']) : null"
                                  [originModel]="f['origin_model'] ? String(f['origin_model']) : null"
                                  [approvedAt]="f['approved_at'] ? String(f['approved_at']) : null"
                                />
                                <lk-check-badge
                                  [state]="String(f['effective_check_state'] || f['check_state'] || 'unchecked')"
                                  [retracted]="Boolean(f['retracted'])"
                                />
                              </div>

                              @for (q of itemQuotes(f); track q['id']) {
                                <div class="quote-snippet">
                                  <span class="prose-sm">“{{ q['text'] }}”</span>
                                  <button
                                    type="button"
                                    class="link-btn quote-link"
                                    (click)="openQuoteObj(sc.sourceSlug, q)"
                                  >
                                    View on PDF@if (q['page']) { (p. {{ q['page'] }})} →
                                  </button>
                                </div>
                              }

                              @if (reviewOption(g, 'appraisal')) {
                                @for (c of itemCritiques(f); track c['id']) {
                                  <p class="prose-sm critique">Critique ({{ c['owner'] === 'human' ? 'yours' : 'AI' }}): {{ c['note'] }}</p>
                                }
                              }

                              <div class="row mt-xs">
                                @if (f['owner'] !== 'human' || (f['effective_check_state'] || f['check_state']) !== 'checked') {
                                  <button type="button" class="primary sm" [disabled]="mutating()" (click)="approveFinding(fid)">
                                    ✓ Approve
                                  </button>
                                }
                                <button type="button" class="sm" [disabled]="mutating()" (click)="startEditFinding(f)">
                                  Edit
                                </button>
                                <button type="button" class="ghost sm" (click)="openFindingInCheck(fid)">
                                  Check view
                                </button>
                                @if (f['check_state'] !== 'rejected' && !f['retracted']) {
                                  <button type="button" class="danger sm" [disabled]="mutating()" (click)="openRejectTarget('item:' + fid)">
                                    ✗ Reject
                                  </button>
                                }
                                @if (confirmDeleteCellKey() === 'item:' + fid) {
                                  <button type="button" class="danger sm" [disabled]="mutating()" (click)="deleteFindingCell(fid)">
                                    Confirm delete
                                  </button>
                                  <button type="button" class="ghost sm" [disabled]="mutating()" (click)="confirmDeleteCellKey.set('')">
                                    Cancel
                                  </button>
                                } @else {
                                  <button type="button" class="ghost sm danger-text" [disabled]="mutating()" (click)="requestDeleteCell('item:' + fid)">
                                    Delete
                                  </button>
                                }
                              </div>

                              @if (rejectTarget() === 'item:' + fid) {
                                <form class="stack inline-reject mt-xs" (ngSubmit)="rejectFinding(fid)">
                                  <label class="row check-opt">
                                    <input type="checkbox" [(ngModel)]="rejectDeleteDefault" [name]="'fdel_' + fid" />
                                    <span>Delete finding everywhere (default)</span>
                                  </label>
                                  @if (!rejectDeleteDefault) {
                                    <input
                                      type="text"
                                      [(ngModel)]="rejectNote"
                                      [name]="'fnote_' + fid"
                                      placeholder="Rejection reason (required)…"
                                      required
                                    />
                                  }
                                  <div class="row">
                                    <button
                                      type="submit"
                                      class="danger sm"
                                      [disabled]="(!rejectDeleteDefault && !rejectNote.trim()) || mutating()"
                                    >
                                      {{ rejectDeleteDefault ? 'Reject & Delete' : 'Confirm Reject' }}
                                    </button>
                                    <button type="button" class="ghost sm" (click)="cancelReject()">Cancel</button>
                                  </div>
                                </form>
                              }
                            }
                          </div>
                        }
                      </div>
                    }

                    <!-- Add Finding Manually in Cell (U6-8) -->
                    @if (addingFindingOpen()) {
                      <form class="stack edit-box" (ngSubmit)="submitAddFinding(reviewId(g), sc)">
                        <strong class="small-h">Add finding for {{ sc.colLabel }}</strong>
                        <label class="field">
                          <span class="label">Finding statement</span>
                          <textarea
                            [(ngModel)]="addFindingStatement"
                            name="afStmt"
                            rows="2"
                            placeholder="State the finding from this paper…"
                            required
                          ></textarea>
                        </label>
                        <label class="field">
                          <span class="label">Stance (optional)</span>
                          <select [(ngModel)]="addFindingStance" name="afStance">
                            <option value="">Unspecified</option>
                            <option value="supports">supports</option>
                            <option value="contests">contests</option>
                            <option value="mixed">mixed</option>
                          </select>
                        </label>
                        @if (cellSourceQuotes().length > 0) {
                          <label class="field">
                            <span class="label">Existing quote from this source</span>
                            <select [(ngModel)]="addFindingQuoteId" name="afQuoteId">
                              <option value="">— Or paste a new verbatim passage below —</option>
                              @for (q of cellSourceQuotes(); track q['id']) {
                                <option [value]="String(q['id'])">
                                  {{ q['page'] ? 'p.' + q['page'] + ' · ' : '' }}{{ String(q['text'] || '').slice(0, 90) }}
                                </option>
                              }
                            </select>
                          </label>
                        }
                        @if (!addFindingQuoteId) {
                          <label class="field">
                            <span class="label">Verbatim backing passage (required if no quote selected)</span>
                            <textarea
                              [(ngModel)]="addFindingQuoteText"
                              name="afQuoteText"
                              rows="2"
                              placeholder="Paste exact verbatim text from the source…"
                            ></textarea>
                          </label>
                        }
                        <div class="row">
                          <button
                            type="submit"
                            class="primary sm"
                            [disabled]="!addFindingStatement.trim() || (!addFindingQuoteId && !addFindingQuoteText.trim()) || mutating()"
                          >
                            {{ mutating() ? 'Saving…' : 'Save finding' }}
                          </button>
                          <button type="button" class="ghost sm" [disabled]="mutating()" (click)="addingFindingOpen.set(false)">
                            Cancel
                          </button>
                        </div>
                      </form>
                    } @else {
                      <div class="row">
                        <button type="button" class="sm" (click)="openAddFindingForm(sc)">
                          + Add finding
                        </button>
                      </div>
                    }
                  }

                  <!-- Second Reader (Blind) Side-by-Side Comparison (U6-9) -->
                  @if (activeBlindCell(g, sc); as blind) {
                    <div class="blind-box mt-sm">
                      <div class="row between mb-xs">
                        <strong class="small-h">Second Reader (Blind)</strong>
                        @if (blind.stance) {
                          <span class="chip">{{ blind.stance }}</span>
                        }
                      </div>
                      @if (blind.value) {
                        <div class="prose-sm mb-xs">{{ blind.value }}</div>
                      } @else if (blind.stance) {
                        <div class="muted sub-meta">Recorded stance: <strong>{{ blind.stance }}</strong></div>
                      }
                      @if (blind.quote) {
                        <div class="quote-snippet">
                          <span class="prose-sm">“{{ blind.quote }}”</span>
                          <button
                            type="button"
                            class="link-btn quote-link"
                            (click)="cite.openSource(sc.sourceSlug, { quote: blind.quote })"
                          >
                            View in source →
                          </button>
                        </div>
                      }
                    </div>
                  }
                </aside>
              }
            </div>
          }
        }

        <!-- STEP 3: Synthesize & Export -->
        @if (step() === 'synthesize') {
          <section class="card">
            <div class="row between">
              <div>
                <h2>Synthesize across {{ gridRows(g).length }} included source(s)</h2>
                <p class="muted mb-0">
                  Open Synth scoped to this review's human-included corpus, or record a synthesized finding directly below.
                </p>
              </div>
              <div class="row">
                <button type="button" class="primary" (click)="openInSynth(reviewSlug(g))">
                  Open in Synth (scoped to {{ gridRows(g).length }} included)
                </button>
                <a
                  class="btn"
                  [href]="'/api/export/review/' + encodeURIComponent(reviewId(g)) + '?fmt=csv'"
                  [attr.download]="'review-' + reviewSlug(g) + '.csv'"
                >
                  Export CSV
                </a>
              </div>
            </div>
          </section>

          <section class="card">
            <h2 class="mb-sm">Save Synthesized Finding (sf-)</h2>
            <form class="stack" (ngSubmit)="saveSynthFinding(reviewId(g))">
              <textarea
                [(ngModel)]="sfStatement"
                name="sfstmt"
                rows="3"
                placeholder="State the cross-source synthesized finding clearly…"
                required
              ></textarea>
              <div class="form-grid">
                <label class="field grow">
                  <span class="label">Answers Research Question (optional)</span>
                  @let rqOpts = synthRqOptions();
                  <select [(ngModel)]="sfAnswerRqId" name="sfrq">
                    <option value="">None</option>
                    @if (rqOpts.reviewOptions.length > 0) {
                      <optgroup label="This review's research questions">
                        @for (opt of rqOpts.reviewOptions; track opt.value) {
                          <option [value]="opt.value">{{ opt.label }}</option>
                        }
                      </optgroup>
                    }
                    @if (rqOpts.otherOptions.length > 0) {
                      <optgroup label="Other workspace questions">
                        @for (opt of rqOpts.otherOptions; track opt.value) {
                          <option [value]="opt.value">{{ opt.label }}</option>
                        }
                      </optgroup>
                    }
                  </select>
                  @if (rqOpts.reviewOptions.length === 0 && rqOpts.otherOptions.length === 0) {
                    <span class="muted sub-meta">Add research questions in <strong>Config</strong> or <strong>Knowledge → Questions</strong>.</span>
                  }
                </label>
                <label class="field">
                  <span class="label" title="GRADE (Grading of Recommendations, Assessment, Development, and Evaluation) rates certainty in the combined body of evidence from High to Very low">GRADE Confidence (optional)</span>
                  <select [(ngModel)]="sfGradeLevel" name="sfgrade">
                    <option value="">Not rated</option>
                    <option value="high">High</option>
                    <option value="moderate">Moderate</option>
                    <option value="low">Low</option>
                    <option value="very low">Very low</option>
                  </select>
                </label>
                <label class="field grow">
                  <span class="label">GRADE Basis (optional)</span>
                  <input type="text" [(ngModel)]="sfGradeBasis" name="sfbasis" placeholder="e.g. 5 empirical studies, consistent results, small samples" />
                </label>
              </div>
              <p class="muted sub-meta mb-0">
                <strong>GRADE</strong> rates your overall certainty in the combined evidence (High → Very low) based on study design, consistency, directness, and limitations. <em>Basis</em> is an optional short note explaining your rating.
              </p>
              <div class="row end">
                <button type="submit" class="primary" [disabled]="saving() || !sfStatement.trim()">
                  {{ saving() ? 'Saving…' : 'Save Synthesized Finding' }}
                </button>
              </div>
            </form>
          </section>

          <section class="card">
            <h2>Linked Synthesized Findings ({{ linkedSyntheses().length }})</h2>
            @if (linkedSyntheses().length === 0) {
              <p class="muted mb-0">No synthesized findings linked to this review yet.</p>
            } @else {
              <div class="stack">
                @for (sf of linkedSyntheses(); track sf['id']) {
                  <div class="synth-row">
                    <div class="row between">
                      <button type="button" class="link-btn prose" (click)="cite.openItem(String(sf['id']))">
                        {{ sf['statement'] }}
                      </button>
                      <div class="row nowrap">
                        @if (gradeLevel(sf)) {
                          <span class="chip">GRADE: {{ gradeLevel(sf) }}</span>
                        }
                        <lk-owner-badge [owner]="String(sf['owner'] || 'human')" />
                        <lk-check-badge [state]="String(sf['effective_check_state'] || sf['check_state'] || 'checked')" />
                      </div>
                    </div>
                    <div class="muted mono sub-meta">{{ sf['id'] }}</div>
                    @let ansList = answeredQuestions(sf);
                    @if (ansList.length > 0) {
                      <div class="muted sub-meta">Answers: {{ ansList.join(' · ') }}</div>
                    }
                  </div>
                }
              </div>
            }
          </section>
        }
      } @else {
        <div class="empty">
          @if (loading()) {
            Loading review…
          } @else {
            Review not found. <button type="button" class="link-btn" (click)="backToList()">Return to Reviews</button>
          }
        </div>
      }
      @if (pendingBatchConfirm(); as dlg) {
        <div class="confirm-backdrop" (click)="cancelBatchConfirm()">
          <section
            class="card confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="batch-confirm-title"
            lkFocusTrap
            [trapEscape]="true"
            (escapeClose)="cancelBatchConfirm()"
            tabindex="-1"
            (click)="$event.stopPropagation()"
          >
            <div class="row between mb-xs">
              <h2 id="batch-confirm-title" class="confirm-title">{{ dlg.title }}</h2>
              <button type="button" class="ghost sm icon-close-btn" aria-label="Close confirmation dialog" (click)="cancelBatchConfirm()">✕</button>
            </div>
            <p class="prose-sm mb-sm">{{ dlg.summary }}</p>
            <div class="confirm-meta mb-sm">
              <span class="label">Model</span>
              <span class="mono">{{ dlg.modelLabel }}</span>
            </div>
            <ul class="clean-list muted sub-meta mb-sm">
              @for (note of dlg.notes; track $index) {
                <li>{{ note }}</li>
              }
            </ul>
            <div class="row end">
              <button type="button" class="ghost" (click)="cancelBatchConfirm()">Cancel</button>
              <button type="button" class="primary" (click)="confirmBatchAction()">{{ dlg.confirmLabel }}</button>
            </div>
          </section>
        </div>
      }
    </div>
  `,
  styles: [`
    .wide-wrap { max-width: none; }
    .critique { margin: 0; padding-left: 0.65rem; border-left: 2px solid var(--warn-fg); }
    .page-head { margin-bottom: 1.1rem; }
    .page-head h1 { margin: 0; }
    .detail-head { margin-bottom: 1rem; }
    .detail-title { margin: 0.4rem 0 0; }
    .create-card, .config-card { margin-bottom: 1rem; }
    .quiet-card { background: var(--surface); }
    .mb-0 { margin-bottom: 0; }
    .mb-xs { margin-bottom: 0.35rem; }
    .mb-sm { margin-bottom: 0.65rem; }
    .mt-xs { margin-top: 0.45rem; }
    .mt-sm { margin-top: 0.75rem; }
    .ml-xs { margin-left: 0.45rem; }
    .end { justify-content: flex-end; }
    .nowrap { flex-wrap: nowrap; }
    .form-grid { display: flex; gap: 0.75rem; flex-wrap: wrap; }
    .field { display: flex; flex-direction: column; gap: 0.25rem; }
    .slug-field { width: 210px; }
    .label { font-size: 0.78rem; font-weight: 600; color: var(--muted); }
    .small-h { font-size: 0.84rem; }
    .check-opt { font-size: 0.86rem; cursor: pointer; }
    .sub-meta { font-size: 0.78rem; margin-top: 0.15rem; }
    .preset-explain {
      margin-top: 0.25rem;
      padding: 0.5rem 0.65rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }
    .preset-summary { font-size: 0.82rem; color: var(--text); line-height: 1.4; }
    .preset-cols-preview {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.3rem;
      font-size: 0.78rem;
    }
    .preset-col-chip { font-size: 0.74rem; padding: 0.08rem 0.42rem; }
    .preset-col-finding { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
    .col-actions { width: 1%; white-space: nowrap; text-align: right; }
    .col-screen { width: 1%; white-space: nowrap; }
    .active-toggle { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }

    .delete-confirm-bar {
      padding: 0.6rem 0.8rem;
      border: 1px solid var(--danger-fg);
      border-radius: var(--radius-sm);
      background: var(--danger-bg);
      color: var(--danger-fg);
      font-size: 0.86rem;
    }

    .cfg-cols-box {
      padding: 0.65rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .col-edit-list { gap: 0.4rem; }
    .col-edit-row { flex-wrap: wrap; }
    .col-key-tag { min-width: 96px; font-size: 0.76rem; }

    .stepper {
      display: flex;
      align-items: center;
      gap: 0.45rem;
      flex-wrap: wrap;
      padding: 0.5rem 0.2rem;
      margin-bottom: 1rem;
      border-bottom: 1px solid var(--border);
    }
    .step-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
      padding: 0.35rem 0.75rem;
      border-radius: 999px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted);
      font-weight: 550;
    }
    .step-btn:hover { background: var(--hover); color: var(--text); border-color: transparent; }
    .step-btn.active {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: var(--accent);
    }
    .step-num {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 20px;
      height: 20px;
      border-radius: 999px;
      font-size: 0.74rem;
      font-weight: 700;
      background: var(--surface-2);
      color: var(--text);
    }
    .step-btn.active .step-num { background: var(--accent); color: var(--accent-ink); }
    .step-meta { font-size: 0.76rem; color: var(--muted); font-weight: 450; }
    .step-sep { color: var(--border-strong); }

    .clean-list { margin: 0.25rem 0 0; padding-left: 1.15rem; }
    .clean-list li { margin-bottom: 0.2rem; }
    .prose-sm { font-family: var(--font-read); font-size: 0.93rem; line-height: 1.55; }
    .criteria-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 1rem;
      padding-top: 0.65rem;
      border-top: 1px solid var(--border);
    }
    .crit-label { font-size: 0.76rem; font-weight: 650; text-transform: uppercase; letter-spacing: 0.04em; }
    .ok-text { color: var(--ok-fg); }
    .danger-text { color: var(--danger-fg); }

    .screen-toolbar { gap: 0.5rem; }
    .scope-pills { gap: 0.3rem; }
    .scope-bar {
      margin-top: 0.65rem;
      padding-top: 0.65rem;
      border-top: 1px solid var(--border);
      gap: 0.35rem;
    }
    .out-of-scope-note { margin-top: 0; margin-left: 0.25rem; }
    .filter-input { width: 220px; min-height: 30px; }
    .stat-pills { gap: 0.3rem; }
    .kbd-hint { font-size: 0.76rem; }
    .kbd-hint kbd {
      display: inline-block;
      padding: 0.04rem 0.3rem;
      border: 1px solid var(--border-strong);
      border-radius: 4px;
      background: var(--surface-2);
      font-family: var(--font-mono);
      font-size: 0.72rem;
    }
    .focused-row td { background: var(--accent-soft); }
    .row-error {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      margin-top: 0.25rem;
      padding: 0.2rem 0.45rem;
      border-radius: var(--radius-sm);
      background: var(--danger-bg);
      color: var(--danger-fg);
      font-size: 0.78rem;
    }

    .screen-workspace { display: block; }
    .screen-workspace.with-card {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 400px;
      gap: 1rem;
      align-items: start;
    }
    .source-card-drawer {
      position: sticky;
      top: 0.75rem;
      max-height: calc(100vh - 110px);
      overflow-y: auto;
    }
    @media (max-width: 1200px) {
      .screen-workspace.with-card {
        grid-template-columns: minmax(0, 1fr);
      }
      .source-card-drawer {
        position: static;
        max-height: none;
      }
    }

    .src-head-line {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.45rem;
    }
    .src-title-btn { flex: 1 1 auto; }
    .card-open-btn {
      flex: 0 0 auto;
      font-size: 0.74rem;
      min-height: 22px;
      padding: 0.08rem 0.45rem;
    }
    .src-bib-line { line-height: 1.38; }
    .src-col-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 0.25rem;
      margin-top: 0.25rem;
    }
    .tiny-chip {
      font-size: 0.7rem;
      padding: 0.05rem 0.4rem;
    }
    .src-card-snippet {
      margin-top: 0.3rem;
      font-size: 0.81rem;
      line-height: 1.42;
      color: var(--text);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }

    .status-col {
      width: 1%;
      white-space: nowrap;
      text-align: center;
    }
    .status-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      border-radius: 999px;
      font-size: 0.88rem;
      font-weight: 700;
      line-height: 1;
      user-select: none;
    }
    .status-icon.undecided {
      color: var(--muted);
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .status-icon.included {
      color: var(--ok-fg);
      background: var(--ok-bg);
      border: 1px solid transparent;
    }
    .status-icon.excluded {
      color: var(--danger-fg);
      background: var(--danger-bg);
      border: 1px solid transparent;
    }
    .status-icon.proposed-include,
    .status-icon.proposed-exclude,
    .status-icon.proposed-maybe {
      color: var(--warn-fg);
      background: var(--warn-bg);
      border: 1.5px dashed var(--warn-fg);
    }

    .reason-col { min-width: 260px; }
    textarea.inline-reason {
      width: 100%;
      min-height: 4.2rem;
      padding: 0.35rem 0.5rem;
      background: transparent;
      border-color: transparent;
      font-size: 0.84rem;
      line-height: 1.45;
      resize: vertical;
      field-sizing: content;
    }
    textarea.inline-reason:hover { border-color: var(--border); background: var(--surface); }
    textarea.inline-reason:focus { border-color: var(--accent); background: var(--surface); }
    .reason-hint { font-size: 0.72rem; margin-top: 0.1rem; padding-left: 0.45rem; }
    .abs-preview {
      margin-top: 0.35rem;
      padding: 0.38rem 0.55rem;
      border-left: 2px solid var(--border-strong);
      background: var(--surface-2);
      border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
      max-width: 560px;
    }
    .abs-preview-text {
      margin: 0;
      font-size: 0.8rem;
      line-height: 1.48;
      color: var(--muted);
      overflow-wrap: break-word;
    }
    .abs-hl {
      background: var(--warn-bg);
      color: var(--text);
      padding: 0.04rem 0.16rem;
      border-radius: 3px;
      font-weight: 500;
    }
    .abs-toggle {
      font-size: 0.74rem;
      padding: 0;
      min-height: 0;
      margin-top: 0.2rem;
    }
    .tiny-txt { font-size: 0.78rem; }

    .sort-picker select { min-height: 28px; font-size: 0.82rem; }
    .grid-workspace { display: block; }
    .grid-workspace.with-inspector {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 380px;
      gap: 1rem;
      align-items: start;
    }
    @media (max-width: 960px) {
      .grid-workspace.with-inspector {
        grid-template-columns: minmax(0, 1fr);
      }
      .inspector-drawer {
        position: static;
        max-height: none;
      }
    }

    .grid-scroll {
      max-height: calc(100vh - 260px);
      min-height: 300px;
      overflow: auto;
    }
    .grid-table {
      border-collapse: separate;
      border-spacing: 0;
    }
    .grid-table th, .grid-table td {
      min-width: 150px;
      border-bottom: 1px solid var(--border);
      border-right: 1px solid var(--border);
    }
    .grid-table thead th {
      position: sticky;
      top: 0;
      z-index: 3;
      background: var(--surface-2);
    }
    .grid-table .year-col { min-width: 68px; width: 68px; }
    .grid-table .sticky-col {
      position: sticky;
      left: 0;
      z-index: 2;
      background: var(--surface);
      min-width: 210px;
      max-width: 280px;
      border-right: 1px solid var(--border-strong);
    }
    .grid-table thead th.sticky-col {
      top: 0;
      left: 0;
      z-index: 4;
      background: var(--surface-2);
    }
    .grid-cell { cursor: pointer; transition: background-color 100ms ease; }
    .grid-cell:hover { background: var(--hover); }
    .grid-cell:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: -2px;
    }
    .grid-cell.selected-cell {
      background: var(--accent-soft);
      box-shadow: inset 0 0 0 1.5px var(--accent);
    }
    .cell-preview {
      display: -webkit-box;
      -webkit-line-clamp: 3;
      -webkit-box-orient: vertical;
      overflow: hidden;
      font-size: 0.86rem;
    }
    .cell-meta { display: flex; align-items: center; gap: 0.35rem; margin-top: 0.25rem; font-size: 0.72rem; }
    .cell-count { font-size: 0.7rem; color: var(--muted); }
    .tiny-state { font-weight: 700; color: var(--muted); }
    .tiny-state[data-state='checked'] { color: var(--ok-fg); }
    .tiny-state[data-state='objection'] { color: var(--warn-fg); }
    .tiny-state[data-state='rejected'] { color: var(--danger-fg); }
    .tiny-state[data-state='expired'] { color: var(--stale-fg); }

    .inspector-drawer {
      position: sticky;
      top: 0.75rem;
      max-height: calc(100vh - 110px);
      overflow-y: auto;
      border-color: var(--accent);
      margin-bottom: 0;
    }
    .inspector-head { align-items: flex-start; }
    .icon-close-btn {
      flex: 0 0 auto;
      min-width: 26px;
      min-height: 26px;
      padding: 0.1rem 0.35rem;
      font-size: 0.92rem;
      line-height: 1;
    }
    .inspector-title { margin: 0 0 0.2rem; font-size: 1rem; }
    .edit-box {
      padding: 0.65rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .blind-box {
      padding: 0.65rem 0.8rem;
      border: 1px solid var(--warn-fg);
      border-radius: var(--radius-sm);
      background: var(--warn-bg);
    }
    .finding-box {
      padding: 0.75rem 0.9rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
    }
    .quote-snippet {
      margin-top: 0.4rem;
      padding: 0.4rem 0.65rem;
      border-left: 2px solid var(--border-strong);
      background: var(--surface);
      font-size: 0.86rem;
      display: flex;
      flex-direction: column;
      gap: 0.2rem;
    }
    .quote-link { font-size: 0.8rem; color: var(--accent); align-self: flex-start; }
    .inline-reject { padding: 0.5rem; background: var(--surface-2); border-radius: var(--radius-sm); }
    .synth-row { padding: 0.6rem 0; border-top: 1px solid var(--border); }
    .synth-row:first-child { border-top: 0; padding-top: 0; }
    .critique-field {
      padding: 0.5rem 0.65rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .critique-explain { margin: 0.25rem 0 0 1.4rem; line-height: 1.45; }
    .confirm-backdrop {
      position: fixed;
      inset: 0;
      z-index: 90;
      background: rgba(16, 16, 20, 0.45);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1rem;
    }
    .confirm-modal {
      width: min(480px, 100%);
      margin: 0;
      box-shadow: var(--shadow-md);
    }
    .confirm-title { margin: 0; font-size: 1.05rem; }
    .confirm-meta {
      display: flex;
      align-items: baseline;
      gap: 0.5rem;
      padding: 0.45rem 0.65rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      font-size: 0.82rem;
    }
  `],
})
export class ReviewsComponent {
  private readonly api = inject(ApiService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly events = inject(EventsService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly check = inject(CheckService);
  private readonly el: ElementRef<HTMLElement> = inject(ElementRef);
  readonly wsState = inject(WorkspaceStateService);
  readonly cite = inject(CiteModalService);
  readonly String = String;
  readonly Boolean = Boolean;
  readonly encodeURIComponent = encodeURIComponent;
  readonly slugify = (text: string) => slugify(text, 48);
  readonly offlineAgentTooltip = OFFLINE_AGENT_TOOLTIP;

  readonly activeSlug = toSignal(
    this.route.paramMap.pipe(map((pm) => pm.get('slug') ?? '')),
    { initialValue: '' },
  );
  private readonly queryParamMap = toSignal(this.route.queryParamMap);

  readonly createOpen = signal(false);
  readonly configOpen = signal(false);
  readonly confirmDeleteReview = signal(false);
  readonly pendingBatchConfirm = signal<BatchConfirmDetails | null>(null);
  readonly step = signal<ReviewStep>('scope');
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly mutating = signal(false);
  readonly error = signal('');
  readonly refreshError = signal('');

  readonly reviews = signal<Record<string, unknown>[]>([]);
  readonly papers = signal<Record<string, unknown>[]>([]);
  readonly collections = signal<Record<string, unknown>[]>([]);
  readonly inclusionProposals = signal<Record<string, unknown>[]>([]);
  readonly vaultItems = signal<Record<string, unknown>[]>([]);

  readonly grid = signal<Record<string, unknown> | null>(null);
  readonly selectedCell = signal<SelectedCell | null>(null);
  readonly rejectTarget = signal('');
  readonly confirmDeleteCellKey = signal('');
  readonly blindDiffs = signal<BlindDiff[]>([]);
  readonly blindChecked = signal(false);
  readonly blindHasData = signal(false);
  readonly blindComparedCount = signal(0);
  private readonly extraBlindPayload = signal<unknown>(null);

  // Create form fields
  readonly columnPresets = COLUMN_PRESETS;
  newTitle = '';
  newSlug = '';
  newRqsText = '';
  newPreset: PicotsPreset = 'picots';
  newAppraisal = false;
  readonly newScopeCollections = signal<string[]>([]);

  activePresetMeta(): ColumnPresetMeta {
    return getColumnPresetMeta(this.newPreset);
  }

  previewFindingColsLabel(): string {
    const count = parseReviewQuestions(this.newRqsText).length;
    const prefix = this.activePresetMeta().columns.length > 0 ? '+ ' : '';
    if (count === 0) return `${prefix}Key Finding`;
    return count === 1 ? `${prefix}1 RQ finding` : `${prefix}${count} RQ findings`;
  }

  // Config editor fields
  cfgTitle = '';
  cfgQuestionsText = '';
  cfgIncludeText = '';
  cfgExcludeText = '';
  cfgAppraisal = false;
  readonly cfgScopeCollections = signal<string[]>([]);
  readonly cfgColumns = signal<ReviewColumn[]>([]);
  readonly pendingRemoveColKey = signal('');
  newColLabel = '';
  newColKind: 'finding' | 'profile' = 'finding';
  newColProfileKey = '';

  readonly availableProfileFields = computed(() => {
    const used = new Set(this.cfgColumns().map((c) => c.key));
    return PROFILE_FIELD_OPTIONS.filter((f) => !used.has(f.key));
  });

  // Screening filter, status toggles, keyboard focus, per-row drafts & errors
  readonly screenFilter = signal('');
  readonly undecidedOnly = signal(false);
  readonly screenStatusFilter = signal<ScreenStatusFilter>('all');
  readonly focusedSourceId = signal('');
  readonly selectedSourceCardId = signal('');
  readonly showAbstracts = signal(true);
  readonly collapsedAbstracts = signal<Set<string>>(new Set());
  private readonly expandedWhenHidden = signal<Set<string>>(new Set());
  private readonly reasonDrafts = signal<Record<string, string>>({});
  private readonly reasonStatuses = signal<Record<string, 'saving' | 'saved'>>({});
  private readonly busySources = signal<Record<string, boolean>>({});
  readonly rowErrors = signal<Record<string, string>>({});
  readonly screeningReview = signal(false);
  readonly screeningReviewId = signal('');
  readonly screenProgress = signal<{ current: number; total: number; included: number; excluded: number } | null>(null);
  private cancelReviewScreen = false;

  // Grid sorting
  readonly gridSort = signal<GridSortMode>('title');

  // Cell inspector inline edit / add state (U6-8)
  readonly editingProfileCell = signal(false);
  profileEditValue = '';
  readonly editingFindingId = signal('');
  editFindingStatement = '';
  editFindingStance = '';
  readonly addingFindingOpen = signal(false);
  addFindingStatement = '';
  addFindingStance = '';
  addFindingQuoteId = '';
  addFindingQuoteText = '';
  readonly cellSourceQuotes = signal<Record<string, unknown>[]>([]);

  // Reject form state (defaults to deleting cell entry from grid)
  rejectNote = '';
  rejectDeleteDefault = true;

  // Step 3 Synthesized Finding form
  sfStatement = '';
  sfAnswerRqId = '';
  sfGradeLevel = '';
  sfGradeBasis = '';

  private baseLoadSeq = 0;
  private detailLoadSeq = 0;
  private reasonStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private previewCache = new Map<string, { abs: string; reason: string; preview: AbstractPreview }>();

  readonly reviewList = computed(() => this.reviews().filter((r) => r['kind'] !== 'evaluation'));

  readonly vaultRqs = computed(() =>
    this.vaultItems().filter(
      (it) =>
        it['kind'] === 'question' &&
        !it['retracted'] &&
        String(it['check_state'] ?? '') !== 'rejected',
    ),
  );

  readonly synthRqOptions = computed(() => {
    const g = this.grid();
    return buildReviewRqOptions(g ? this.reviewQuestions(g) : [], this.vaultRqs());
  });

  readonly linkedSyntheses = computed(() => {
    const g = this.grid();
    if (!g) return [];
    const revId = this.reviewId(g);
    const fromGrid = (g['syntheses'] as Record<string, unknown>[] | undefined) ?? [];
    const fromItems = this.vaultItems().filter(
      (it) => it['kind'] === 'synthesized' && !it['retracted'] && String(it['review_id'] ?? '') === revId,
    );
    const seen = new Set<string>();
    const merged: Record<string, unknown>[] = [];
    for (const it of [...fromGrid, ...fromItems]) {
      const id = String(it['id'] ?? '');
      if (id && !seen.has(id)) {
        seen.add(id);
        merged.push(it);
      }
    }
    return merged;
  });

  readonly activeScopeCollections = computed(() => extractReviewScopeCollections(this.grid()));

  readonly scopedPapers = computed(() =>
    filterCandidatesByCollections(this.papers(), this.activeScopeCollections(), this.collections()),
  );

  readonly scopeCollectionOptions = computed(() =>
    this.buildCollectionOptions(this.activeScopeCollections()),
  );

  readonly cfgScopeCollectionOptions = computed(() =>
    this.buildCollectionOptions(this.cfgScopeCollections()),
  );

  readonly outOfScopeDecidedCount = computed(() => {
    if (this.activeScopeCollections().length === 0) return 0;
    const inScope = new Set(this.scopedPapers().map((p) => String(p['id'])));
    let count = 0;
    for (const src of this.papers()) {
      const sid = String(src['id']);
      if (inScope.has(sid)) continue;
      const st = this.candidateStatus(sid, String(src['slug']));
      if (st.owner === 'human' && (st.decision === 'include' || st.decision === 'exclude')) {
        count++;
      }
    }
    return count;
  });

  readonly selectedSourceCard = computed(() => {
    const id = this.selectedSourceCardId();
    if (!id) return null;
    return this.scopedPapers().find((p) => String(p['id']) === id) ?? null;
  });

  readonly filteredCandidates = computed(() => {
    const q = this.screenFilter().trim().toLowerCase();
    const undOnly = this.undecidedOnly();
    const stFilter = this.screenStatusFilter();
    const list = [...this.scopedPapers()].sort((a, b) =>
      String(a['title'] ?? a['slug'] ?? '').localeCompare(String(b['title'] ?? b['slug'] ?? ''), undefined, {
        numeric: true,
        sensitivity: 'base',
      }),
    );
    return list.filter((p) => {
      const sid = String(p['id']);
      const sslug = String(p['slug']);
      const st = this.candidateStatus(sid, sslug);
      if (undOnly && (st.cssClass === 'included' || st.cssClass === 'excluded')) return false;
      if (stFilter !== 'all' && st.cssClass !== stFilter) return false;
      if (!q) return true;
      const authors = Array.isArray(p['authors']) ? (p['authors'] as unknown[]).join(' ') : String(p['authors'] ?? '');
      const hay = `${p['title'] ?? ''} ${sslug} ${p['year'] ?? ''} ${authors}`.toLowerCase();
      return hay.includes(q);
    });
  });

  readonly screeningStats = computed(() => {
    let included = 0;
    let excluded = 0;
    let proposed = 0;
    let undecided = 0;
    for (const src of this.scopedPapers()) {
      const st = this.candidateStatus(String(src['id']), String(src['slug']));
      if (st.cssClass === 'included') included++;
      else if (st.cssClass === 'excluded') excluded++;
      else if (st.cssClass === 'proposed') proposed++;
      else undecided++;
    }
    return { included, excluded, proposed, undecided };
  });

  readonly screenableCandidates = computed(() =>
    this.scopedPapers().filter((src) => {
      const st = this.candidateStatus(String(src['id']), String(src['slug']));
      return st.cssClass === 'undecided';
    }),
  );

  private buildCollectionOptions(selected: readonly string[]): { name: string; path: string }[] {
    const seen = new Set<string>();
    const out: { name: string; path: string }[] = [];
    for (const col of this.collections()) {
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

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.cancelReviewScreen = true;
    });
    // Changes made before this page opened never skip its first load.
    const openedAt = this.events.revision();
    effect(() => {
      const rev = this.events.revision();
      const tables = untracked(() => this.events.lastTables());
      if (rev > openedAt && tables.length > 0 && !tables.some((t) => REVIEWS_SSE_TABLES.has(t))) return;
      untracked(() => {
        void this.loadBase();
        if (rev > 0) {
          const slug = this.activeSlug();
          if (slug) void this.loadDetail(slug);
        }
      });
    });

    // Reset state when switching review slugs
    effect(() => {
      const slug = this.activeSlug();
      ++this.detailLoadSeq;
      this.reasonDrafts.set({});
      this.reasonStatuses.set({});
      this.rowErrors.set({});
      this.collapsedAbstracts.set(new Set());
      this.expandedWhenHidden.set(new Set());
      this.selectedSourceCardId.set('');
      this.confirmDeleteCellKey.set('');
      this.previewCache.clear();
      this.refreshError.set('');
      this.confirmDeleteReview.set(false);
      this.pendingBatchConfirm.set(null);
      this.sfStatement = '';
      this.sfAnswerRqId = '';
      this.sfGradeLevel = '';
      this.sfGradeBasis = '';
      this.grid.set(null);
      this.selectedCell.set(null);
      this.configOpen.set(false);
      this.blindChecked.set(false);
      this.blindDiffs.set([]);
      this.blindHasData.set(false);
      this.blindComparedCount.set(0);
      this.extraBlindPayload.set(null);
      if (!slug) {
        this.loading.set(false);
        return;
      }
      untracked(() => void this.loadDetail(slug));
    });

    // Sync active step and selected cell from URL query params (U6-14)
    effect(() => {
      const slug = this.activeSlug();
      const qpm = this.queryParamMap();
      if (!slug || !qpm) return;
      const desiredStep = parseStepParam(qpm.get('step'));
      if (untracked(() => this.step()) !== desiredStep) {
        this.step.set(desiredStep);
      }
      const cellParam = (qpm.get('cell') ?? '').trim();
      const g = this.grid();
      if (desiredStep === 'grid' && cellParam && g) {
        const sepIdx = cellParam.indexOf(':');
        if (sepIdx > 0) {
          const sid = cellParam.slice(0, sepIdx);
          const colKey = cellParam.slice(sepIdx + 1);
          const cur = untracked(() => this.selectedCell());
          if (!cur || cur.sourceId !== sid || cur.colKey !== colKey) {
            const row = this.gridRows(g).find((r) => String(r['source_id']) === sid);
            const col = this.gridColumns(g).find((c) => String(c['key']) === colKey);
            if (row && col) {
              this.setSelectedCellInternal(row, col);
            }
          }
        }
      } else if (!cellParam && untracked(() => this.selectedCell())) {
        this.selectedCell.set(null);
      }
    });
  }

  async loadBase(): Promise<void> {
    const seq = ++this.baseLoadSeq;
    try {
      const [r, p, prop, items, cols] = await Promise.all([
        this.api.client.GET('/api/reviews', { params: { query: { kind: 'review' } } }),
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
        this.api.client.GET('/api/proposals', { params: { query: { status: 'open', kind: 'inclusion' } } }),
        this.api.client.GET('/api/knowledge/items'),
        this.api.client.GET('/api/collections'),
      ]);
      if (seq !== this.baseLoadSeq) return;
      if (r.data) this.reviews.set(r.data as Record<string, unknown>[]);
      if (p.data) this.papers.set(p.data as Record<string, unknown>[]);
      if (prop.data) this.inclusionProposals.set(prop.data as Record<string, unknown>[]);
      if (items.data) this.vaultItems.set(items.data as Record<string, unknown>[]);
      if (cols.data) this.collections.set(cols.data as Record<string, unknown>[]);
    } catch {
      // Transient base refresh failure should not crash the page.
    }
  }

  private async loadDetail(ref: string): Promise<void> {
    const seq = ++this.detailLoadSeq;
    const hadLoaded = Boolean(untracked(() => this.grid()));
    if (!hadLoaded) this.loading.set(true);
    this.error.set('');
    try {
      const res = await this.api.client.GET('/api/reviews/{ref}/grid', { params: { path: { ref } } });
      const active = this.activeSlug();
      if (seq !== this.detailLoadSeq || !active) return;
      if (res.data) {
        const data = res.data as Record<string, unknown>;
        const revObj = (data['review'] as Record<string, unknown> | undefined) ?? {};
        const returnedSlug = String(revObj['slug'] ?? '');
        const returnedId = String(revObj['id'] ?? '');
        if ((returnedSlug || returnedId) && active !== returnedSlug && active !== returnedId) return;
        this.grid.set(data);
        this.refreshError.set('');
      } else if (res.error) {
        const msg = extractError(res.error, 'Failed to load review');
        const status = res.response?.status ?? 0;
        if (status === 404 || !this.grid()) {
          this.grid.set(null);
          this.error.set(msg);
        } else {
          // Keep currently loaded review visible on transient error (U6-15)
          this.refreshError.set(msg);
          this.toast.show(msg, 'error');
        }
      }
    } catch (e) {
      if (seq !== this.detailLoadSeq || !this.activeSlug()) return;
      const msg = e instanceof Error ? e.message : 'Failed to refresh review';
      if (!this.grid()) {
        this.error.set(msg);
      } else {
        this.refreshError.set(msg);
        this.toast.show(msg, 'error');
      }
    } finally {
      if (seq === this.detailLoadSeq) this.loading.set(false);
    }
  }

  retryLoadDetail(): void {
    const slug = this.activeSlug();
    if (slug) void this.loadDetail(slug);
  }

  toggleCreate(): void {
    this.createOpen.update((v) => !v);
    this.error.set('');
  }

  openReview(slug: string): void {
    this.step.set('scope');
    this.selectedCell.set(null);
    void this.router.navigate(['/reviews', slug], { queryParams: { step: '1' } });
  }

  backToList(): void {
    void this.router.navigate(['/reviews']);
  }

  setStep(next: ReviewStep): void {
    this.step.set(next);
    this.pendingBatchConfirm.set(null);
    const queryParams: Record<string, string | null> = { step: stepToParam(next) };
    if (next !== 'scope') {
      this.selectedSourceCardId.set('');
    }
    if (next !== 'grid') {
      this.selectedCell.set(null);
      queryParams['cell'] = null;
    }
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams,
      queryParamsHandling: 'merge',
    });
  }

  toggleNewScopeCollection(name: string): void {
    const clean = name.trim();
    if (!clean) return;
    this.newScopeCollections.update((list) =>
      list.includes(clean) ? list.filter((c) => c !== clean) : [...list, clean],
    );
  }

  toggleCfgScopeCollection(name: string): void {
    const clean = name.trim();
    if (!clean) return;
    this.cfgScopeCollections.update((list) =>
      list.includes(clean) ? list.filter((c) => c !== clean) : [...list, clean],
    );
  }

  async createReview(): Promise<void> {
    const title = this.newTitle.trim();
    const slug = this.slugify(this.newSlug.trim() || title) || 'review';
    if (!title || !slug) return;
    this.saving.set(true);
    this.error.set('');
    try {
      const questions = parseReviewQuestions(this.newRqsText);
      const baseCols = [...PRESET_COLUMNS[this.newPreset]];
      const rqCols = questions.map((q, idx) => ({
        key: `rq_${idx + 1}`,
        label: formatRqColumnLabel(q, idx),
        kind: 'finding',
      }));
      const columns: Record<string, unknown>[] = [
        ...baseCols.map((c) => ({ ...c })),
        ...(rqCols.length > 0 ? rqCols : [{ key: 'finding', label: 'Key Finding', kind: 'finding' }]),
      ];
      const scopeCols = this.newScopeCollections();
      const res = await this.api.client.POST('/api/reviews', {
        body: {
          slug,
          title,
          kind: 'review',
          questions,
          columns,
          appraisal: this.newAppraisal,
          manuscript_source_id: null,
          ...(scopeCols.length > 0 ? { scope: { collections: [...scopeCols] } } : {}),
        },
      });
      if (res.error || !res.data) {
        const msg = extractError(res.error, 'Create review failed');
        this.error.set(msg);
        this.toast.show(msg, 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      const createdSlug = String(created['slug'] || slug);
      this.newTitle = '';
      this.newSlug = '';
      this.newRqsText = '';
      this.newPreset = 'picots';
      this.newAppraisal = false;
      this.newScopeCollections.set([]);
      this.createOpen.set(false);
      this.toast.show('Literature review created', 'success');
      await this.loadBase();
      this.openReview(createdSlug);
    } catch (e) {
      const msg = extractError(e, 'Create review failed');
      this.error.set(msg);
      this.toast.show(msg, 'error');
    } finally {
      this.saving.set(false);
    }
  }

  toggleConfig(g: Record<string, unknown>): void {
    if (!this.configOpen()) {
      this.cfgTitle = this.reviewTitle(g);
      this.cfgQuestionsText = this.reviewQuestions(g).join('\n');
      this.cfgIncludeText = this.criteriaList(g, 'include').join('\n');
      this.cfgExcludeText = this.criteriaList(g, 'exclude').join('\n');
      this.cfgAppraisal = Boolean((g['review'] as Record<string, unknown>)?.['appraisal']);
      this.cfgScopeCollections.set(extractReviewScopeCollections(g));
      this.cfgColumns.set(
        this.gridColumns(g).map((c) => ({
          key: String(c['key'] ?? ''),
          label: String(c['label'] || c['key'] || ''),
          kind: String(c['kind'] || 'finding'),
        })),
      );
      this.pendingRemoveColKey.set('');
      this.newColLabel = '';
      this.newColKind = 'finding';
      this.newColProfileKey = '';
    }
    this.configOpen.update((v) => !v);
  }

  onNewColKindChange(kind: 'finding' | 'profile'): void {
    this.newColKind = kind;
    if (kind === 'profile') {
      const avail = this.availableProfileFields();
      if (!avail.some((f) => f.key === this.newColProfileKey)) {
        this.newColProfileKey = avail[0]?.key ?? '';
      }
    }
  }

  onCfgQuestionsChanged(raw: string, g: Record<string, unknown>): void {
    const newQs = parseReviewQuestions(raw);
    const counts = this.allColumnDataCounts(g);
    this.cfgColumns.update((cols) => syncColumnsWithQuestions(cols, newQs, counts));
  }

  updateCfgColLabel(index: number, label: string): void {
    this.cfgColumns.update((cols) => cols.map((c, idx) => (idx === index ? { ...c, label } : c)));
  }

  requestRemoveCfgCol(key: string, filledCount: number): void {
    if (filledCount > 0) {
      this.pendingRemoveColKey.set(key);
    } else {
      this.confirmRemoveCfgCol(key);
    }
  }

  confirmRemoveCfgCol(key: string): void {
    this.cfgColumns.update((cols) => cols.filter((c) => c.key !== key));
    this.pendingRemoveColKey.set('');
  }

  addCfgCol(): void {
    if (this.newColKind === 'profile') {
      const opt = PROFILE_FIELD_OPTIONS.find((f) => f.key === this.newColProfileKey);
      if (!opt || this.cfgColumns().some((c) => c.key === opt.key)) return;
      this.cfgColumns.update((cols) => [...cols, { key: opt.key, label: opt.label, kind: 'profile' }]);
      const remaining = this.availableProfileFields();
      this.newColProfileKey = remaining[0]?.key ?? '';
      return;
    }
    const label = this.newColLabel.trim();
    if (!label) return;
    const baseKey = slugify(label, 28).replace(/-/g, '_') || 'col';
    const existingKeys = new Set(this.cfgColumns().map((c) => c.key));
    let key = baseKey;
    let n = 2;
    while (existingKeys.has(key)) {
      key = `${baseKey}_${n++}`;
    }
    this.cfgColumns.update((cols) => [...cols, { key, label, kind: 'finding' }]);
    this.newColLabel = '';
  }

  columnDataCount(g: Record<string, unknown>, colKey: string): number {
    let count = 0;
    for (const row of this.gridRows(g)) {
      const cells = (row['cells'] as Record<string, unknown> | undefined) ?? {};
      const val = cells[colKey];
      if (Array.isArray(val)) count += val.length;
      else if (val && typeof val === 'object') count += 1;
    }
    return count;
  }

  private allColumnDataCounts(g: Record<string, unknown>): Record<string, number> {
    const out: Record<string, number> = {};
    for (const col of this.cfgColumns()) {
      out[col.key] = this.columnDataCount(g, col.key);
    }
    return out;
  }

  async saveConfig(reviewId: string): Promise<void> {
    if (!this.cfgTitle.trim()) return;
    this.saving.set(true);
    this.error.set('');
    try {
      const questions = parseReviewQuestions(this.cfgQuestionsText);
      const inc = this.cfgIncludeText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const exc = this.cfgExcludeText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const g = this.grid();
      const baseCols = this.cfgColumns();
      const syncedCols = syncColumnsWithQuestions(baseCols, questions, g ? this.allColumnDataCounts(g) : {});
      const columns: Record<string, unknown>[] = syncedCols.map((c) => ({
        key: c.key,
        label: c.label.trim() || c.key,
        kind: c.kind || 'finding',
      }));
      const res = await this.api.client.PATCH('/api/reviews/{ref}', {
        params: { path: { ref: reviewId } },
        body: {
          title: this.cfgTitle.trim(),
          questions,
          columns,
          criteria: { include: inc, exclude: exc },
          appraisal: this.cfgAppraisal,
          scope: mergeScopeCollections(g ? this.reviewScope(g) : {}, this.cfgScopeCollections()),
        },
      });
      if (res.error) {
        const msg = extractError(res.error, 'Update review failed');
        this.error.set(msg);
        this.toast.show(msg, 'error');
        return;
      }
      this.configOpen.set(false);
      this.toast.show('Review configuration saved', 'success');
      await Promise.all([this.loadDetail(reviewId), this.loadBase()]);
    } finally {
      this.saving.set(false);
    }
  }

  async deleteReview(reviewId: string): Promise<void> {
    if (this.mutating()) return;
    if (this.screeningReviewId() === reviewId) {
      this.stopReviewScreen();
    }
    this.mutating.set(true);
    try {
      await this.api.rawRequest('DELETE', `/api/reviews/${encodeURIComponent(reviewId)}`);
      ++this.detailLoadSeq;
      this.confirmDeleteReview.set(false);
      this.grid.set(null);
      this.selectedCell.set(null);
      await this.loadBase();
      this.toast.show('Review deleted', 'info');
      void this.router.navigate(['/reviews']);
    } catch (e) {
      this.toast.show(e instanceof Error ? e.message : 'Failed to delete review', 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  inclusionsCount(g: Record<string, unknown>): number {
    return ((g['inclusions'] as unknown[] | undefined) ?? []).length;
  }

  async toggleReviewScopeCollection(g: Record<string, unknown>, name: string): Promise<void> {
    const clean = name.trim();
    if (!clean) return;
    const current = extractReviewScopeCollections(g);
    const next = current.includes(clean) ? current.filter((c) => c !== clean) : [...current, clean];
    await this.setReviewScopeCollections(g, next);
  }

  async setReviewScopeCollections(g: Record<string, unknown>, nextCollections: string[]): Promise<void> {
    const revId = this.reviewId(g);
    if (!revId || this.mutating()) return;
    const nextScope = mergeScopeCollections(this.reviewScope(g), nextCollections);
    this.mutating.set(true);
    try {
      const res = await this.api.client.PATCH('/api/reviews/{ref}', {
        params: { path: { ref: revId } },
        body: { scope: nextScope },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Failed to update collection scope'), 'error');
        return;
      }
      this.grid.update((cur) => {
        if (!cur) return cur;
        const curRev = (cur['review'] as Record<string, unknown> | undefined) ?? {};
        const returned = res.data && typeof res.data === 'object' ? (res.data as Record<string, unknown>) : null;
        const mergedRev = returned && returned['id'] ? returned : { ...curRev, scope: nextScope };
        return { ...cur, review: mergedRev };
      });
      if (this.activeSlug()) {
        await Promise.all([this.loadDetail(revId), this.loadBase()]);
      }
    } catch (e) {
      this.toast.show(extractError(e, 'Failed to update collection scope'), 'error');
    } finally {
      this.mutating.set(false);
    }
  }

  // --- Step 1: Screening ---
  toggleUndecidedOnly(): void {
    this.undecidedOnly.update((v) => !v);
    if (this.undecidedOnly()) {
      const sf = this.screenStatusFilter();
      if (sf === 'included' || sf === 'excluded') this.screenStatusFilter.set('all');
    }
  }

  toggleStatusFilter(target: ScreenStatusFilter): void {
    if (this.screenStatusFilter() === target) {
      this.screenStatusFilter.set('all');
    } else {
      this.screenStatusFilter.set(target);
      if (target === 'included' || target === 'excluded') this.undecidedOnly.set(false);
    }
  }

  clearScreeningFilters(): void {
    this.screenFilter.set('');
    this.undecidedOnly.set(false);
    this.screenStatusFilter.set('all');
  }

  toggleShowAbstracts(): void {
    this.showAbstracts.update((v) => !v);
    this.collapsedAbstracts.set(new Set());
    this.expandedWhenHidden.set(new Set());
  }

  toggleSourceCard(sourceId: string): void {
    this.focusedSourceId.set(sourceId);
    this.selectedSourceCardId.update((cur) => (cur === sourceId ? '' : sourceId));
  }

  closeSourceCard(): void {
    this.selectedSourceCardId.set('');
  }

  statusIcon(st: ScreeningStatus): StatusIconMeta {
    return statusIconMeta(st);
  }

  sourceAuthorsShort(src: Record<string, unknown>): string {
    const raw = src['authors'];
    const list = Array.isArray(raw)
      ? raw.map((a) => String(a ?? '').trim()).filter(Boolean)
      : typeof raw === 'string' && raw.trim()
        ? [raw.trim()]
        : [];
    if (list.length === 0) return '';
    if (list.length <= 2) return list.join(', ');
    return `${list[0]} et al.`;
  }

  sourceCollections(src: Record<string, unknown>): string[] {
    const cols = src['collections'];
    return Array.isArray(cols) ? cols.map((c) => String(c ?? '').trim()).filter(Boolean) : [];
  }

  sourceCardSnippet(src: Record<string, unknown>): string {
    const card = src['card'] && typeof src['card'] === 'object' ? (src['card'] as Record<string, unknown>) : null;
    if (!card) return '';
    return String(card['summary'] || card['main_result'] || '').trim();
  }

  candidateAbstractText(sourceId: string): string {
    const g = this.grid();
    const map = (g?.['abstracts'] as Record<string, { text?: string; is_abstract?: boolean }> | undefined) ?? {};
    return String(map[sourceId]?.text ?? '').trim();
  }

  candidateAbstractPreview(sourceId: string, reason: string): AbstractPreview {
    const abs = this.candidateAbstractText(sourceId);
    const cached = this.previewCache.get(sourceId);
    if (cached && cached.abs === abs && cached.reason === reason) {
      return cached.preview;
    }
    const preview = buildAbstractPreview(abs, reason);
    this.previewCache.set(sourceId, { abs, reason, preview });
    return preview;
  }

  isAbstractVisible(sourceId: string): boolean {
    if (this.showAbstracts()) {
      return !this.collapsedAbstracts().has(sourceId);
    }
    return this.expandedWhenHidden().has(sourceId);
  }

  toggleAbstractVisible(sourceId: string): void {
    if (this.showAbstracts()) {
      this.collapsedAbstracts.update((prev) => {
        const next = new Set(prev);
        if (next.has(sourceId)) next.delete(sourceId);
        else next.add(sourceId);
        return next;
      });
    } else {
      this.expandedWhenHidden.update((prev) => {
        const next = new Set(prev);
        if (next.has(sourceId)) next.delete(sourceId);
        else next.add(sourceId);
        return next;
      });
    }
  }

  stopReviewScreen(): void {
    this.cancelReviewScreen = true;
  }

  async screenReviewAbstracts(g: Record<string, unknown>): Promise<void> {
    const revId = this.reviewId(g);
    const revSlug = this.reviewSlug(g);
    const candidates = this.screenableCandidates().map((s) => String(s['id']));
    if (!revId || candidates.length === 0 || this.screeningReview()) return;
    this.screeningReview.set(true);
    this.screeningReviewId.set(revId);
    this.cancelReviewScreen = false;
    let totalIncluded = 0;
    let totalExcluded = 0;
    let attempted = 0;
    let failed = 0;
    let abortedNotFound = false;
    let firstErr = '';
    try {
      for (let i = 0; i < candidates.length; i++) {
        if (this.cancelReviewScreen) break;
        this.screenProgress.set({
          current: i + 1,
          total: candidates.length,
          included: totalIncluded,
          excluded: totalExcluded,
        });
        attempted += 1;
        try {
          const res = await this.api.client.POST('/api/reviews/{ref}/screen-sources', {
            params: { path: { ref: revId } },
            body: { source_ids: [candidates[i]] },
          });
          if (res.error || !res.data) {
            failed += 1;
            if (!firstErr) firstErr = extractError(res.error, 'Screening failed');
            if (res.response?.status === 404) {
              abortedNotFound = true;
              break;
            }
            continue;
          }
          const d = res.data as Record<string, unknown>;
          totalIncluded += Number(d['included'] ?? 0);
          totalExcluded += Number(d['excluded'] ?? 0);
          this.screenProgress.set({
            current: i + 1,
            total: candidates.length,
            included: totalIncluded,
            excluded: totalExcluded,
          });
        } catch (err) {
          failed += 1;
          if (!firstErr) firstErr = extractError(err, 'Screening failed');
        }
      }
      if (totalIncluded + totalExcluded > 0) {
        const active = this.activeSlug();
        const curGrid = this.grid();
        const stillOnReview =
          (curGrid !== null && this.reviewId(curGrid) === revId) ||
          (Boolean(active) && (active === revSlug || active === revId));
        if (stillOnReview) {
          await Promise.all([this.loadDetail(revId), this.loadBase()]);
        } else {
          await this.loadBase();
        }
      }
      const stopped = this.cancelReviewScreen && attempted < candidates.length;
      const stoppedNote = stopped ? ` (stopped after ${attempted} of ${candidates.length})` : '';
      const failNote = failed > 0 ? ` (${failed} failed)` : '';
      if (abortedNotFound && totalIncluded + totalExcluded === 0) {
        this.toast.show(firstErr || 'Review no longer exists', 'error');
      } else if (failed > 0 && totalIncluded + totalExcluded === 0) {
        this.toast.show(`${firstErr || 'Screening failed'}${stoppedNote}`, 'error');
      } else if (totalIncluded + totalExcluded > 0) {
        this.toast.show(
          `Screened ${totalIncluded + totalExcluded} source(s): ${totalIncluded} proposed include, ${totalExcluded} proposed exclude${stoppedNote}${failNote}`,
          failed > 0 ? 'info' : 'success',
        );
      } else {
        this.toast.show(`No undecided sources screened${stoppedNote}`, 'info');
      }
    } finally {
      this.screeningReview.set(false);
      this.screeningReviewId.set('');
      this.screenProgress.set(null);
      this.cancelReviewScreen = false;
    }
  }

  candidateStatus(sourceId: string, sourceSlug: string): ScreeningStatus {
    const g = this.grid();
    const revId = g ? this.reviewId(g) : '';
    const revSlug = g ? this.reviewSlug(g) : '';
    const inclusions = (g?.['inclusions'] as Record<string, unknown>[] | undefined) ?? [];
    const inc = inclusions.find((i) => String(i['source_id']) === sourceId);

    const prop = this.inclusionProposals().find((p) => {
      const tid = String(p['target_id'] ?? '');
      return (
        tid === `${revId}:${sourceId}` ||
        tid === `${revSlug}:${sourceId}` ||
        tid === `${revId}:${sourceSlug}` ||
        tid === `${revSlug}:${sourceSlug}`
      );
    });
    const propId = prop ? String(prop['id'] ?? '') : '';
    const propAfter = (prop?.['after'] as Record<string, unknown> | undefined) ?? {};
    const propDec = String(propAfter['decision'] ?? '');
    const propReason = String(propAfter['reason'] ?? '');

    if (inc && String(inc['owner']) === 'human') {
      const dec = String(inc['decision'] ?? 'maybe');
      const reason = String(inc['reason'] ?? '');
      if (dec === 'include') return { decision: dec, owner: 'human', reason, label: 'Included', cssClass: 'included', proposalId: propId };
      if (dec === 'exclude') return { decision: dec, owner: 'human', reason, label: 'Excluded', cssClass: 'excluded', proposalId: propId };
      if (prop) {
        return {
          decision: propDec || 'maybe',
          owner: 'agent',
          reason: propReason || reason,
          label: propDec ? `Proposed: ${propDec}` : 'Proposed',
          cssClass: 'proposed',
          proposalId: propId,
        };
      }
      return { decision: 'maybe', owner: 'human', reason, label: 'Undecided', cssClass: 'undecided', proposalId: propId };
    }

    if (prop) {
      return {
        decision: propDec || 'maybe',
        owner: 'agent',
        reason: propReason,
        label: propDec ? `Proposed: ${propDec}` : 'Proposed',
        cssClass: 'proposed',
        proposalId: propId,
      };
    }

    if (inc && String(inc['owner']) !== 'human') {
      const dec = String(inc['decision'] ?? '');
      return {
        decision: dec,
        owner: String(inc['owner'] ?? 'agent'),
        reason: String(inc['reason'] ?? ''),
        label: dec ? `Proposed: ${dec}` : 'Proposed',
        cssClass: 'proposed',
        proposalId: propId,
      };
    }

    return { decision: '', owner: '', reason: '', label: 'Undecided', cssClass: 'undecided', proposalId: '' };
  }

  reasonDraft(sourceId: string, fallback: string): string {
    const drafts = this.reasonDrafts();
    return Object.prototype.hasOwnProperty.call(drafts, sourceId) ? drafts[sourceId] : fallback;
  }

  setReasonDraft(sourceId: string, value: string): void {
    this.reasonDrafts.update((m) => ({ ...m, [sourceId]: value }));
  }

  reasonStatus(sourceId: string): 'saving' | 'saved' | '' {
    return this.reasonStatuses()[sourceId] ?? '';
  }

  hasUndecidedDraft(sourceId: string, st: ScreeningStatus): boolean {
    const hasHumanDec = st.owner === 'human' && (st.decision === 'include' || st.decision === 'exclude');
    if (hasHumanDec) return false;
    const drafts = this.reasonDrafts();
    return Object.prototype.hasOwnProperty.call(drafts, sourceId) && Boolean(drafts[sourceId].trim());
  }

  isSourceBusy(sourceId: string): boolean {
    return Boolean(this.busySources()[sourceId]);
  }

  private setSourceBusy(sourceId: string, busy: boolean): void {
    this.busySources.update((m) => {
      const next = { ...m };
      if (busy) next[sourceId] = true;
      else delete next[sourceId];
      return next;
    });
  }

  private setRowError(sourceId: string, msg: string): void {
    this.rowErrors.update((m) => ({ ...m, [sourceId]: msg }));
  }

  clearRowError(sourceId: string): void {
    this.rowErrors.update((m) => {
      if (!(sourceId in m)) return m;
      const next = { ...m };
      delete next[sourceId];
      return next;
    });
  }

  private markReasonSaved(sourceId: string): void {
    const prev = this.reasonStatusTimers.get(sourceId);
    if (prev) clearTimeout(prev);
    this.reasonStatuses.update((m) => ({ ...m, [sourceId]: 'saved' }));
    const timer = setTimeout(() => {
      this.reasonStatuses.update((m) => {
        if (m[sourceId] !== 'saved') return m;
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
      this.reasonStatusTimers.delete(sourceId);
    }, 2200);
    this.reasonStatusTimers.set(sourceId, timer);
  }

  onReasonEnter(
    ev: Event,
    reviewId: string,
    sourceId: string,
    sourceSlug: string,
    st: ScreeningStatus,
  ): void {
    if ('shiftKey' in ev && (ev as KeyboardEvent).shiftKey) return;
    ev.preventDefault();
    void this.saveReasonIfChanged(reviewId, sourceId, sourceSlug, st);
  }

  /** Save typed screening reason on Enter/blur when row already has a human decision (U6-3). */
  async saveReasonIfChanged(
    reviewId: string,
    sourceId: string,
    _sourceSlug: string,
    st: ScreeningStatus,
  ): Promise<void> {
    if (st.owner !== 'human' || (st.decision !== 'include' && st.decision !== 'exclude')) return;
    const drafts = this.reasonDrafts();
    if (!Object.prototype.hasOwnProperty.call(drafts, sourceId)) return;
    const nextReason = drafts[sourceId].trim();
    if (nextReason === st.reason.trim()) return;
    if (this.isSourceBusy(sourceId)) return;

    this.setSourceBusy(sourceId, true);
    this.clearRowError(sourceId);
    this.reasonStatuses.update((m) => ({ ...m, [sourceId]: 'saving' }));
    try {
      const res = await this.api.client.POST('/api/reviews/{ref}/inclusion', {
        params: { path: { ref: reviewId } },
        body: { source_id: sourceId, decision: st.decision as 'include' | 'exclude', reason: nextReason },
      });
      if (res.error) {
        const msg = extractError(res.error, 'Failed to save reason');
        this.setRowError(sourceId, msg);
        this.toast.show(msg, 'error');
        this.reasonStatuses.update((m) => {
          const next = { ...m };
          delete next[sourceId];
          return next;
        });
        return;
      }
      this.reasonDrafts.update((m) => {
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
      this.markReasonSaved(sourceId);
      await this.loadDetail(reviewId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to save reason';
      this.setRowError(sourceId, msg);
      this.toast.show(msg, 'error');
      this.reasonStatuses.update((m) => {
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
    } finally {
      this.setSourceBusy(sourceId, false);
    }
  }

  async decideSource(
    reviewId: string,
    sourceId: string,
    sourceSlug: string,
    decision: 'include' | 'exclude' | 'maybe',
    proposalId: string,
  ): Promise<void> {
    if (this.isSourceBusy(sourceId)) return;
    this.setSourceBusy(sourceId, true);
    this.clearRowError(sourceId);
    this.error.set('');
    try {
      const st = this.candidateStatus(sourceId, sourceSlug);
      const effectiveStatus: ScreeningStatus = { ...st, proposalId: proposalId || st.proposalId };
      const reason = resolveScreeningReason(this.reasonDrafts(), sourceId, decision, effectiveStatus);
      const plan = planScreeningAction(decision, effectiveStatus, reason);

      if (plan.mode === 'accept_proposal' && effectiveStatus.proposalId) {
        const acc = await this.api.client.POST('/api/proposals/{proposal_id}/accept', {
          params: { path: { proposal_id: effectiveStatus.proposalId } },
          body: {},
        });
        if (acc.error) {
          const msg = extractError(acc.error, 'Failed to accept screening proposal');
          this.setRowError(sourceId, msg);
          this.toast.show(msg, 'error');
          return;
        }
        if (plan.updateReasonAfterAccept) {
          const upd = await this.api.client.POST('/api/reviews/{ref}/inclusion', {
            params: { path: { ref: reviewId } },
            body: { source_id: sourceId, decision, reason },
          });
          if (upd.error) {
            const msg = extractError(upd.error, 'Decision accepted, but failed to update reason');
            this.setRowError(sourceId, msg);
            this.toast.show(msg, 'error');
            return;
          }
        }
      } else {
        const res = await this.api.client.POST('/api/reviews/{ref}/inclusion', {
          params: { path: { ref: reviewId } },
          body: { source_id: sourceId, decision, reason },
        });
        if (res.error) {
          const msg = extractError(res.error, 'Failed to save screening decision');
          this.setRowError(sourceId, msg);
          this.toast.show(msg, 'error');
          return;
        }
        if (plan.dismissProposal && effectiveStatus.proposalId) {
          await this.api.client.POST('/api/proposals/{proposal_id}/dismiss', {
            params: { path: { proposal_id: effectiveStatus.proposalId } },
          });
        }
      }

      this.reasonDrafts.update((m) => {
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
      const label = decision === 'include' ? 'Included' : decision === 'exclude' ? 'Excluded' : 'Cleared';
      this.toast.show(`Screening saved: ${label}`, 'success');
      await Promise.all([this.loadDetail(reviewId), this.loadBase()]);

      // After Exclude without a reason, focus that row's reason textarea (U6-3)
      if (decision === 'exclude' && !reason) {
        setTimeout(() => {
          const inp = this.el.nativeElement.querySelector<HTMLTextAreaElement>(
            `textarea[data-reason-src="${CSS.escape(sourceId)}"]`,
          );
          inp?.focus();
        }, 0);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to save screening decision';
      this.setRowError(sourceId, msg);
      this.toast.show(msg, 'error');
    } finally {
      this.setSourceBusy(sourceId, false);
    }
  }

  // --- Keyboard shortcuts in Step 1 (U6-17) & Escape in Step 2 (U6-27) ---
  @HostListener('document:keydown', ['$event'])
  onDocumentKeydown(ev: KeyboardEvent): void {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (this.cite.state()) return;
    if (this.pendingBatchConfirm()) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        this.cancelBatchConfirm();
      }
      return;
    }

    const target = ev.target as HTMLElement | null;
    const tag = target?.tagName?.toLowerCase() ?? '';
    const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target?.isContentEditable);

    if (ev.key === 'Escape' && this.step() === 'scope' && this.selectedSourceCardId() && !isTyping) {
      ev.preventDefault();
      this.closeSourceCard();
      return;
    }

    if (ev.key === 'Escape' && this.step() === 'grid' && this.selectedCell() && !isTyping) {
      ev.preventDefault();
      this.closeCellInspector();
      return;
    }

    if (isTyping || !this.activeSlug() || this.step() !== 'scope' || this.configOpen()) return;
    const g = this.grid();
    if (!g) return;
    const candidates = this.filteredCandidates();
    if (candidates.length === 0) return;

    const key = ev.key.toLowerCase();
    if (key === 'j' || key === 'k') {
      ev.preventDefault();
      const curIdx = candidates.findIndex((c) => String(c['id']) === this.focusedSourceId());
      const nextIdx =
        key === 'j'
          ? curIdx < 0
            ? 0
            : Math.min(candidates.length - 1, curIdx + 1)
          : curIdx <= 0
            ? 0
            : curIdx - 1;
      const nextId = String(candidates[nextIdx]['id']);
      this.focusedSourceId.set(nextId);
      setTimeout(() => {
        const rowEl = this.el.nativeElement.querySelector<HTMLElement>(
          `tr[data-screen-row="${CSS.escape(nextId)}"]`,
        );
        rowEl?.scrollIntoView({ block: 'nearest' });
      }, 0);
      return;
    }

    if (key === 'i' || key === 'e' || key === 'm') {
      ev.preventDefault();
      const cur =
        candidates.find((c) => String(c['id']) === this.focusedSourceId()) ?? candidates[0];
      if (!cur) return;
      const sid = String(cur['id']);
      const sslug = String(cur['slug']);
      this.focusedSourceId.set(sid);
      const st = this.candidateStatus(sid, sslug);
      const dec: 'include' | 'exclude' | 'maybe' = key === 'i' ? 'include' : key === 'e' ? 'exclude' : 'maybe';
      void this.decideSource(this.reviewId(g), sid, sslug, dec, st.proposalId);
    }
  }

  // --- Step 2: Grid & Cell Inspector ---
  private setSelectedCellInternal(row: Record<string, unknown>, col: Record<string, unknown>): void {
    this.rejectTarget.set('');
    this.rejectNote = '';
    this.rejectDeleteDefault = true;
    this.confirmDeleteCellKey.set('');
    this.editingProfileCell.set(false);
    this.editingFindingId.set('');
    this.addingFindingOpen.set(false);
    this.selectedCell.set({
      sourceId: String(row['source_id']),
      sourceSlug: String(row['slug']),
      sourceTitle: String(row['title']),
      colKey: String(col['key']),
      colLabel: String(col['label'] || col['key']),
      colKind: String(col['kind'] || 'finding'),
    });
  }

  selectCell(row: Record<string, unknown>, col: Record<string, unknown>): void {
    this.setSelectedCellInternal(row, col);
    const cellVal = `${String(row['source_id'])}:${String(col['key'])}`;
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { step: '2', cell: cellVal },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    // Ensure drawer is cleanly visible on narrow viewports too (U6-5)
    setTimeout(() => {
      const drawer = this.el.nativeElement.querySelector<HTMLElement>('aside.inspector-drawer');
      drawer?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }, 0);
  }

  openCellByIds(g: Record<string, unknown>, sourceId: string, colKey: string): void {
    const row = this.gridRows(g).find((r) => String(r['source_id']) === sourceId);
    const col = this.gridColumns(g).find((c) => String(c['key']) === colKey);
    if (row && col) {
      this.selectCell(row, col);
    }
  }

  onGridCellKeydown(
    ev: KeyboardEvent,
    g: Record<string, unknown>,
    rIdx: number,
    cIdx: number,
    row: Record<string, unknown>,
    col: Record<string, unknown>,
  ): void {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      this.selectCell(row, col);
      return;
    }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      this.closeCellInspector();
      return;
    }
    const maxR = this.gridRows(g).length - 1;
    const maxC = this.gridColumns(g).length - 1;
    let nr = rIdx;
    let nc = cIdx;
    if (ev.key === 'ArrowRight') nc = Math.min(maxC, cIdx + 1);
    else if (ev.key === 'ArrowLeft') nc = Math.max(0, cIdx - 1);
    else if (ev.key === 'ArrowDown') nr = Math.min(maxR, rIdx + 1);
    else if (ev.key === 'ArrowUp') nr = Math.max(0, rIdx - 1);
    else return;

    ev.preventDefault();
    const target = this.el.nativeElement.querySelector<HTMLElement>(`td[data-cell-pos="${nr}:${nc}"]`);
    target?.focus();
  }

  closeCellInspector(): void {
    this.selectedCell.set(null);
    this.rejectTarget.set('');
    this.rejectNote = '';
    this.rejectDeleteDefault = true;
    this.confirmDeleteCellKey.set('');
    this.editingProfileCell.set(false);
    this.editingFindingId.set('');
    this.addingFindingOpen.set(false);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { cell: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  isCellSelected(sourceId: string, colKey: string): boolean {
    const sc = this.selectedCell();
    return Boolean(sc && sc.sourceId === sourceId && sc.colKey === colKey);
  }

  activeProfileCell(g: Record<string, unknown>, sc: SelectedCell): Record<string, unknown> | null {
    const row = this.gridRows(g).find((r) => String(r['source_id']) === sc.sourceId);
    const cells = (row?.['cells'] as Record<string, unknown> | undefined) ?? {};
    const val = cells[sc.colKey];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return val as Record<string, unknown>;
    }
    return null;
  }

  activeFindingCells(g: Record<string, unknown>, sc: SelectedCell): Record<string, unknown>[] {
    const row = this.gridRows(g).find((r) => String(r['source_id']) === sc.sourceId);
    const cells = (row?.['cells'] as Record<string, unknown> | undefined) ?? {};
    const val = cells[sc.colKey];
    return Array.isArray(val) ? (val as Record<string, unknown>[]) : [];
  }

  activeBlindCell(g: Record<string, unknown>, sc: SelectedCell): BlindCellInfo | null {
    const blindInfo = extractBlindData(g, this.extraBlindPayload());
    const srcEntry = blindInfo.bySource.get(sc.sourceId);
    const colEntry = srcEntry?.cells[sc.colKey];
    const diff = this.blindDiffs().find((d) => d.source_id === sc.sourceId && d.column === sc.colKey);
    const value = colEntry?.value || diff?.blind_value || '';
    const fallbackStance = sc.colKind === 'profile' ? '' : (srcEntry?.stance || '');
    const stance = colEntry?.stance || diff?.blind || fallbackStance;
    const quote = colEntry?.quote || diff?.blind_quote || '';
    if (!value && !stance && !quote) return null;
    return { value, stance, quote };
  }

  blindDiffSummaryText(g: Record<string, unknown>, d: BlindDiff): string {
    if (d.blind_value) return d.blind_value;
    const blindInfo = extractBlindData(g, this.extraBlindPayload());
    const entry = blindInfo.bySource.get(d.source_id);
    return entry?.cells[d.column]?.value || '';
  }

  // --- Inline editing & manual cell entry (U6-8) ---
  startEditProfileCell(pcell: Record<string, unknown> | null): void {
    this.profileEditValue = pcell?.['value'] ? String(pcell['value']) : '';
    this.editingProfileCell.set(true);
    this.rejectTarget.set('');
  }

  async saveProfileCellEdit(sc: SelectedCell, pcell: Record<string, unknown> | null): Promise<void> {
    const value = this.profileEditValue.trim();
    if (!value || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.PUT('/api/sources/{ref}/profile/{field}', {
        params: { path: { ref: sc.sourceId, field: sc.colKey } },
        body: { value, quote_id: pcell?.['quote_id'] ? String(pcell['quote_id']) : null },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Failed to save profile value'), 'error');
        return;
      }
      this.editingProfileCell.set(false);
      this.toast.show('Profile value saved', 'success');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } finally {
      this.mutating.set(false);
    }
  }

  startEditFinding(f: Record<string, unknown>): void {
    this.editingFindingId.set(String(f['id']));
    this.editFindingStatement = String(f['statement'] ?? '');
    this.editFindingStance = f['stance'] ? String(f['stance']) : '';
    this.rejectTarget.set('');
  }

  async saveFindingEdit(itemId: string): Promise<void> {
    const statement = this.editFindingStatement.trim();
    if (!statement || this.mutating()) return;
    this.mutating.set(true);
    try {
      const stanceVal = this.editFindingStance as 'supports' | 'contests' | 'mixed' | '';
      const res = await this.api.client.PATCH('/api/knowledge/items/{item_id}', {
        params: { path: { item_id: itemId } },
        body: {
          statement,
          stance: stanceVal || null,
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Failed to update finding'), 'error');
        return;
      }
      this.editingFindingId.set('');
      this.toast.show('Finding updated', 'success');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } finally {
      this.mutating.set(false);
    }
  }

  openFindingInCheck(itemId: string): void {
    void this.check.open([itemId]);
  }

  async openAddFindingForm(sc: SelectedCell): Promise<void> {
    this.addFindingStatement = '';
    this.addFindingStance = '';
    this.addFindingQuoteId = '';
    this.addFindingQuoteText = '';
    this.addingFindingOpen.set(true);
    const res = await this.api.client.GET('/api/quotes', {
      params: { query: { source_id: sc.sourceId } },
    });
    if (res.data) {
      const quotes = res.data as Record<string, unknown>[];
      this.cellSourceQuotes.set(quotes);
      if (quotes.length === 1) this.addFindingQuoteId = String(quotes[0]['id']);
    } else {
      this.cellSourceQuotes.set([]);
    }
  }

  async submitAddFinding(reviewId: string, sc: SelectedCell): Promise<void> {
    const statement = this.addFindingStatement.trim();
    if (!statement || this.mutating()) return;
    this.mutating.set(true);
    try {
      let quoteId = this.addFindingQuoteId.trim();
      if (!quoteId) {
        const qText = this.addFindingQuoteText.trim();
        if (!qText) {
          this.toast.show('Select or paste a verbatim backing quote', 'error');
          return;
        }
        const qRes = await this.api.client.POST('/api/quotes', {
          body: {
            source_id: sc.sourceId,
            text: qText,
            verify_verbatim: true,
          },
        });
        if (qRes.error || !qRes.data) {
          this.toast.show(extractError(qRes.error, 'Could not verify verbatim quote in source'), 'error');
          return;
        }
        quoteId = String((qRes.data as Record<string, unknown>)['id'] ?? '');
      }
      const stanceVal = this.addFindingStance as 'supports' | 'contests' | 'mixed' | '';
      const res = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: 'finding',
          statement,
          source_id: sc.sourceId,
          review_id: reviewId,
          review_col: sc.colKey,
          stance: stanceVal || null,
          quote_ids: [quoteId],
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Failed to add finding'), 'error');
        return;
      }
      this.addingFindingOpen.set(false);
      this.addFindingStatement = '';
      this.addFindingStance = '';
      this.addFindingQuoteId = '';
      this.addFindingQuoteText = '';
      this.toast.show('Finding added to cell', 'success');
      await this.loadDetail(reviewId);
    } finally {
      this.mutating.set(false);
    }
  }

  openRejectTarget(key: string): void {
    this.rejectTarget.set(key);
    this.rejectNote = '';
    this.rejectDeleteDefault = true;
    this.confirmDeleteCellKey.set('');
  }

  cancelReject(): void {
    this.rejectTarget.set('');
    this.rejectNote = '';
    this.rejectDeleteDefault = true;
  }

  requestDeleteCell(key: string): void {
    this.confirmDeleteCellKey.set(key);
    this.rejectTarget.set('');
  }

  async deleteProfileCell(sourceId: string, field: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.DELETE('/api/sources/{ref}/profile/{field}', {
        params: { path: { ref: sourceId, field } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      this.cancelReject();
      this.confirmDeleteCellKey.set('');
      this.toast.show('Cell entry deleted', 'info');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } finally {
      this.mutating.set(false);
    }
  }

  async deleteFindingCell(itemId: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.DELETE('/api/knowledge/items/{item_id}', {
        params: { path: { item_id: itemId } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      this.cancelReject();
      this.confirmDeleteCellKey.set('');
      this.toast.show('Finding deleted', 'info');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } finally {
      this.mutating.set(false);
    }
  }

  async approveProfileCell(sourceId: string, field: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/sources/{ref}/profile/{field}/check', {
        params: { path: { ref: sourceId, field } },
        body: { verdict: 'accept', note: '' },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Approve failed'), 'error');
        return;
      }
      this.toast.show('Cell approved', 'success');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } finally {
      this.mutating.set(false);
    }
  }

  async rejectProfileCell(sourceId: string, field: string): Promise<void> {
    if (this.rejectDeleteDefault) {
      await this.deleteProfileCell(sourceId, field);
      return;
    }
    const note = this.rejectNote.trim();
    if (!note || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/sources/{ref}/profile/{field}/check', {
        params: { path: { ref: sourceId, field } },
        body: { verdict: 'reject', note },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Reject failed'), 'error');
        return;
      }
      this.cancelReject();
      this.toast.show('Cell rejected', 'info');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } finally {
      this.mutating.set(false);
    }
  }

  reviewOption(g: Record<string, unknown>, key: string): boolean {
    return Boolean((g['review'] as Record<string, unknown> | undefined)?.[key]);
  }

  itemCritiques(f: Record<string, unknown>): Record<string, unknown>[] {
    return (f['critiques'] as Record<string, unknown>[] | undefined) ?? [];
  }

  async approveFinding(itemId: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const g = this.grid();
      if ((await this.check.approve(itemId, 'Finding approved')) && g) await this.loadDetail(this.reviewId(g));
    } finally {
      this.mutating.set(false);
    }
  }

  async rejectFinding(itemId: string): Promise<void> {
    if (this.rejectDeleteDefault) {
      await this.deleteFindingCell(itemId);
      return;
    }
    const note = this.rejectNote.trim();
    if (!note || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/knowledge/items/{item_id}/check', {
        params: { path: { item_id: itemId } },
        body: { verdict: 'reject', note },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Reject failed'), 'error');
        return;
      }
      this.cancelReject();
      this.toast.show('Finding rejected', 'info');
      const g = this.grid();
      if (g) await this.loadDetail(this.reviewId(g));
    } finally {
      this.mutating.set(false);
    }
  }

  async compareBlind(reviewId: string): Promise<void> {
    this.error.set('');
    const res = await this.api.client.POST('/api/reviews/{ref}/compare-blind', {
      params: { path: { ref: reviewId } },
    });
    if (res.error) {
      const msg = extractError(res.error, 'Blind comparison failed');
      this.error.set(msg);
      this.toast.show(msg, 'error');
      return;
    }
    this.extraBlindPayload.set(res.data);
    await this.loadDetail(reviewId);
    const parsed = parseCompareBlindResponse(res.data, this.grid());
    this.blindDiffs.set(parsed.diffs);
    this.blindHasData.set(parsed.hasBlindData);
    this.blindComparedCount.set(parsed.blindCount);
    this.blindChecked.set(true);
    if (!parsed.hasBlindData) {
      this.toast.show('No second-reader extraction yet — run blind second reader first', 'info');
    } else if (parsed.diffs.length === 0) {
      this.toast.show(`Blind comparison: 0 disagreements (${parsed.blindCount} paper(s) compared)`, 'success');
    } else {
      this.toast.show(`Blind comparison: ${parsed.diffs.length} disagreement(s)`, 'info');
    }
  }

  // --- Step 3: Synthesize ---
  openInSynth(reviewSlug: string): void {
    void this.router.navigate(['/synth'], { queryParams: { review: reviewSlug } });
  }

  async saveSynthFinding(reviewId: string): Promise<void> {
    const stmt = this.sfStatement.trim();
    if (!stmt) return;
    this.saving.set(true);
    this.error.set('');
    try {
      let answerRqId = this.sfAnswerRqId.trim();
      if (answerRqId.startsWith('review-q:')) {
        const parsedIdx = Number(answerRqId.slice('review-q:'.length));
        const opt = this.synthRqOptions().reviewOptions.find(
          (o) => o.value === answerRqId || (Number.isInteger(parsedIdx) && o.reviewIndex === parsedIdx),
        );
        if (!opt) {
          answerRqId = '';
        } else if (opt.existingId) {
          answerRqId = opt.existingId;
        } else {
          const rqRes = await this.api.client.POST('/api/knowledge/items', {
            body: {
              kind: 'question',
              statement: opt.statement,
              review_id: reviewId,
              quote_ids: [],
              supports: [],
              contests: [],
              answers: [],
            },
          });
          if (rqRes.data && typeof rqRes.data === 'object' && (rqRes.data as Record<string, unknown>)['id']) {
            answerRqId = String((rqRes.data as Record<string, unknown>)['id']);
          } else {
            const errMsg = extractError(rqRes.error, 'Failed to create research question');
            const dupMatch = errMsg.match(/\b(rq-[0-9a-f]{6,})\b/i);
            if (dupMatch) {
              answerRqId = dupMatch[1];
            } else {
              this.error.set(errMsg);
              this.toast.show(errMsg, 'error');
              return;
            }
          }
        }
      }
      const grade = this.sfGradeLevel
        ? { overall: this.sfGradeLevel, basis: this.sfGradeBasis.trim() }
        : null;
      const res = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: 'synthesized',
          statement: stmt,
          review_id: reviewId,
          answers: answerRqId ? [answerRqId] : [],
          grade,
          quote_ids: [],
          supports: [],
          contests: [],
        },
      });
      if (res.error) {
        const msg = extractError(res.error, 'Failed to save synthesized finding');
        this.error.set(msg);
        this.toast.show(msg, 'error');
        return;
      }
      this.sfStatement = '';
      this.sfAnswerRqId = '';
      this.sfGradeLevel = '';
      this.sfGradeBasis = '';
      this.toast.show('Synthesized finding saved', 'success');
      await Promise.all([this.loadDetail(reviewId), this.loadBase()]);
    } finally {
      this.saving.set(false);
    }
  }

  // --- Batch Cost Confirmation & Agent Jobs ---
  requestBatchConfirm(kind: BatchConfirmKind, g: Record<string, unknown>): void {
    const rows = this.gridRows(g);
    const cols = this.gridColumns(g);
    if (kind === 'screen_abstracts') {
      const count = this.screenableCandidates().length;
      if (count === 0) return;
      this.pendingBatchConfirm.set(
        buildBatchConfirmDetails({
          kind,
          paperCount: count,
          online: this.wsState.online(),
          settings: this.wsState.settings(),
        }),
      );
      return;
    }
    if (!this.wsState.online() || rows.length === 0) return;
    let emptyCellCount = 0;
    const totalCellCount = rows.length * cols.length;
    if (kind === 'fill_cells') {
      for (const row of rows) {
        const cells = (row['cells'] as Record<string, unknown> | undefined) ?? {};
        for (const col of cols) {
          const val = cells[String(col['key'] ?? '')];
          const isEmpty = !val || (Array.isArray(val) && val.length === 0);
          if (isEmpty) emptyCellCount += 1;
        }
      }
    }
    this.pendingBatchConfirm.set(
      buildBatchConfirmDetails({
        kind,
        paperCount: rows.length,
        columnCount: cols.length,
        emptyCellCount,
        totalCellCount,
        appraisal: this.reviewOption(g, 'appraisal'),
        settings: this.wsState.settings(),
      }),
    );
  }

  cancelBatchConfirm(): void {
    this.pendingBatchConfirm.set(null);
  }

  async confirmBatchAction(): Promise<void> {
    const dlg = this.pendingBatchConfirm();
    const g = this.grid();
    this.pendingBatchConfirm.set(null);
    if (!dlg || !g) return;
    if (dlg.kind === 'fill_cells') {
      await this.launchJob('propose', 'cells --review ' + this.reviewSlug(g), 'Extraction fill job started');
    } else if (dlg.kind === 'blind_second_reader') {
      await this.launchJob('verify', '--blind ' + this.reviewSlug(g), 'Blind second-reader job started');
    } else if (dlg.kind === 'screen_abstracts') {
      await this.screenReviewAbstracts(g);
    }
  }

  async launchJob(cmd: 'propose' | 'verify', text: string, successMsg: string): Promise<void> {
    const res = await this.api.client.POST('/api/jobs', {
      body: { cmd, text },
    });
    if (res.error) {
      this.toast.show(extractError(res.error, 'Failed to start job'), 'error');
      return;
    }
    this.toast.show(successMsg, 'success');
  }

  // --- Helpers ---
  openQuoteRef(sourceSlug: string, quoteId: string): void {
    if (quoteId.startsWith('q-')) {
      this.cite.openItem(quoteId);
    } else {
      this.cite.openSource(sourceSlug);
    }
  }

  openQuoteObj(sourceSlug: string, q: Record<string, unknown>): void {
    const page = typeof q['page'] === 'number' ? q['page'] : undefined;
    const quote = q['text'] ? String(q['text']) : undefined;
    const blockId = q['block_id'] ? String(q['block_id']) : undefined;
    this.cite.openSource(sourceSlug, { page, quote, blockId });
  }

  reviewId(g: Record<string, unknown>): string {
    return String((g['review'] as Record<string, unknown>)?.['id'] ?? '');
  }

  reviewSlug(g: Record<string, unknown>): string {
    return String((g['review'] as Record<string, unknown>)?.['slug'] ?? '');
  }

  reviewTitle(g: Record<string, unknown>): string {
    return String((g['review'] as Record<string, unknown>)?.['title'] ?? '');
  }

  reviewQuestions(g: Record<string, unknown>): string[] {
    return ((g['review'] as Record<string, unknown>)?.['questions'] as string[] | undefined) ?? [];
  }

  reviewQuestionLabels(g: Record<string, unknown>): string[] {
    const byId = new Map<string, string>();
    for (const it of this.vaultItems()) {
      if (it['kind'] === 'question' && it['id'] && it['statement']) {
        byId.set(String(it['id']), String(it['statement']));
      }
    }
    return this.reviewQuestions(g).map((q) => byId.get(q) ?? q);
  }

  answeredQuestions(sf: Record<string, unknown>): string[] {
    const rels = (sf['relations'] as Record<string, unknown>[] | undefined) ?? [];
    const byId = new Map<string, string>();
    for (const it of this.vaultItems()) {
      if (it['kind'] === 'question' && it['id']) {
        byId.set(String(it['id']), String(it['statement'] || it['id']));
      }
    }
    const labels: string[] = [];
    for (const r of rels) {
      if (r['rel'] !== 'answers') continue;
      const dst = String(r['dst_item_id'] ?? '').trim();
      if (dst) labels.push(byId.get(dst) ?? dst);
    }
    return labels;
  }

  reviewQuestionsCount(r: Record<string, unknown>): number {
    return ((r['questions'] as unknown[] | undefined) ?? []).length;
  }

  reviewColumnsCount(r: Record<string, unknown>): number {
    return ((r['columns'] as unknown[] | undefined) ?? []).length;
  }

  reviewScope(g: Record<string, unknown>): Record<string, unknown> {
    return ((g['review'] as Record<string, unknown> | undefined)?.['scope'] as Record<string, unknown> | undefined) ?? {};
  }

  reviewScopeCollections(r: Record<string, unknown>): string[] {
    return extractReviewScopeCollections(r);
  }

  criteriaList(g: Record<string, unknown>, key: 'include' | 'exclude'): string[] {
    const crit = ((g['review'] as Record<string, unknown>)?.['criteria'] as Record<string, unknown> | undefined) ?? {};
    const val = crit[key];
    return Array.isArray(val) ? val.map(String) : [];
  }

  gridColumns(g: Record<string, unknown>): Record<string, unknown>[] {
    return ((g['review'] as Record<string, unknown>)?.['columns'] as Record<string, unknown>[] | undefined) ?? [];
  }

  gridRows(g: Record<string, unknown>): Record<string, unknown>[] {
    const raw = (g['rows'] as Record<string, unknown>[] | undefined) ?? [];
    return sortGridRows(raw, this.gridSort());
  }

  formatCell(row: Record<string, unknown>, colKey: string): string {
    const cells = (row['cells'] as Record<string, unknown> | undefined) ?? {};
    const val = cells[colKey];
    if (!val) return '—';
    if (Array.isArray(val)) {
      return val.map((it) => String((it as Record<string, unknown>)['statement'] ?? '')).filter(Boolean).join('; ') || '—';
    }
    if (typeof val === 'object') {
      return String((val as Record<string, unknown>)['value'] ?? '—');
    }
    return String(val);
  }

  cellBadgeSummary(
    row: Record<string, unknown>,
    colKey: string,
  ): { state: string; glyph: string; owner: 'human' | 'agent'; count: number } | null {
    const cells = (row['cells'] as Record<string, unknown> | undefined) ?? {};
    return summarizeCellBadge(cells[colKey]);
  }

  itemQuotes(f: Record<string, unknown>): Record<string, unknown>[] {
    return (f['quotes'] as Record<string, unknown>[] | undefined) ?? [];
  }

  gradeLevel(it: Record<string, unknown>): string {
    const g = it['grade'] as Record<string, unknown> | null | undefined;
    const val = g?.['overall'] ?? g?.['level'];
    return val ? String(val) : '';
  }

  sourceSlugById(sourceId: string): string {
    const found = this.papers().find((p) => String(p['id']) === sourceId);
    return found ? String(found['slug']) : sourceId;
  }

  sourceTitleById(g: Record<string, unknown>, sourceId: string): string {
    const row = this.gridRows(g).find((r) => String(r['source_id']) === sourceId);
    if (row?.['title']) return String(row['title']);
    const p = this.papers().find((x) => String(x['id']) === sourceId);
    return p?.['title'] ? String(p['title']) : this.sourceSlugById(sourceId);
  }

  colLabelByKey(g: Record<string, unknown>, colKey: string): string {
    const col = this.gridColumns(g).find((c) => String(c['key']) === colKey);
    return col ? String(col['label'] || col['key']) : colKey;
  }
}

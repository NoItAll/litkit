import { asRecord, slugify } from '../../core/ui-utils';

export type DocType = 'expose' | 'manuscript' | 'thesis' | 'artifacts' | 'other';
export type CheckTargetKey = 'quality' | 'results' | 'citations' | 'materials' | 'followup';
export type WorkbenchTab = 'overview' | 'citations' | 'findings' | 'highlights' | 'grade' | 'chat';
export type CitationViewMode = 'refs' | 'occurrences' | 'anomalies';
export type FindingCategory = 'all' | 'quality' | 'own_results' | 'materials' | 'cited_claims' | 'draft_followup';
export type GradeStatusFilter = 'all' | 'ungraded' | 'graded';
export type CriterionSaveState = 'saving' | 'unsaved' | 'saved' | '';

export interface RubricCriterionRow {
  key: string;
  label: string;
  description: string;
}

export interface GradingSessionState {
  lastSlug: string;
  tabBySlug: Record<string, WorkbenchTab>;
  pageBySlug: Record<string, number>;
}

export interface PresetRubricDef {
  title: string;
  scale: string[];
  criteria: Array<{ key: string; label: string; description: string }>;
}

export interface FindingQuoteEntry {
  key: 'thesis_quote' | 'claim_quote' | 'quote' | 'result_quote' | 'material_quote' | 'cited_quote';
  label: string;
  text: string;
  citedSource?: string;
}

export const GRADING_SESSION_KEY = 'litkit-grading-session-v1';
export const LAST_RUBRIC_KEY = 'litkit-grading-last-rubric';
export const LAST_DOCTYPE_KEY = 'litkit-grading-last-doctype';
export const GRADING_SPLIT_STORAGE_KEY = 'litkit-grading-split-pct';
export const GRADING_SPLIT_DEFAULT_PCT = 56;
export const VALID_TABS: readonly WorkbenchTab[] = ['overview', 'citations', 'findings', 'highlights', 'grade', 'chat'];
export const VALID_DOC_TYPES: readonly DocType[] = ['expose', 'manuscript', 'thesis', 'artifacts', 'other'];

export const PRESET_RUBRIC_DEFS: Record<string, PresetRubricDef> = {
  'expose-standard': {
    title: 'Exposée Assessment',
    scale: ['Strong', 'Acceptable', 'Needs revision', 'Missing'],
    criteria: [
      { key: 'problem_gap', label: 'Problem statement & research gap', description: 'Clear motivation and well-grounded gap in the literature.' },
      { key: 'rqs', label: 'Research questions & scope', description: 'Focused, answerable RQs aligned with the topic.' },
      { key: 'literature', label: 'Literature grounding & citation fidelity', description: 'Key prior work accurately represented and cited.' },
      { key: 'methodology', label: 'Planned methodology & feasibility', description: 'Appropriate design, sampling, analysis, and realistic timeline.' },
      { key: 'structure', label: 'Clarity, structure & academic style', description: 'Coherent argument and clean formal presentation.' },
    ],
  },
  'thesis-standard': {
    title: 'Thesis / Manuscript Grading',
    scale: ['1.0', '1.3', '1.7', '2.0', '2.3', '2.7', '3.0', '3.3', '3.7', '4.0', '5.0'],
    criteria: [
      { key: 'rqs_theory', label: 'Research questions & theoretical framing', description: 'Clear objectives grounded in relevant theory.' },
      { key: 'literature_citations', label: 'Literature review & citation accuracy', description: 'Comprehensive, critical synthesis with accurate citations.' },
      { key: 'methods_rigor', label: 'Methodology & execution rigor', description: 'Transparent, appropriate data collection and analysis.' },
      { key: 'results_evidence', label: 'Results & empirical grounding', description: 'Claims backed by data, tables, or attached materials.' },
      { key: 'discussion_limits', label: 'Discussion, contribution & limitations', description: 'Balanced interpretation without overclaiming.' },
      { key: 'writing_form', label: 'Academic writing & formal quality', description: 'Structure, clarity, figures, and bibliography hygiene.' },
    ],
  },
  'artifacts-interviews': {
    title: 'Intermediate Artifacts (Interviews / Data)',
    scale: ['Ready', 'Minor revisions', 'Major revisions', 'Insufficient'],
    criteria: [
      { key: 'guide_alignment', label: 'Alignment with interview guide / RQs', description: 'Core questions covered cleanly across participants.' },
      { key: 'interview_quality', label: 'Interview technique & neutrality', description: 'Non-leading prompts, adequate probing and follow-ups.' },
      { key: 'data_hygiene', label: 'Transcription, coding & anonymization', description: 'Consistent formatting, clear speaker labels, no PII leaks.' },
      { key: 'saturation_depth', label: 'Depth & analytic readiness', description: 'Sufficient richness to support the planned analysis.' },
    ],
  },
};

export const DOC_TYPE_LABELS: Record<string, string> = {
  expose: 'Exposée',
  thesis: 'Thesis',
  manuscript: 'Manuscript',
  artifacts: 'Artifacts',
  other: 'Other',
};

export const CATEGORY_LABELS: Record<string, string> = {
  cited_claims: 'Citation',
  own_results: 'Own Results',
  materials: 'Materials',
  quality: 'Critique',
  draft_followup: 'Follow-up',
};

export function nextUniqueRubricSlug(baseSlug: string, existingSlugs: Iterable<string>): string {
  const taken = new Set<string>();
  for (const s of existingSlugs) {
    const clean = String(s ?? '').trim().toLowerCase();
    if (clean) taken.add(clean);
  }
  const cleanBase = slugify(baseSlug, 48) || 'rubric';
  if (!taken.has(cleanBase)) return cleanBase;
  let n = 2;
  const prefix = cleanBase.slice(0, 44).replace(/-+$/, '') || 'rubric';
  while (taken.has(`${prefix}-${n}`)) n += 1;
  return `${prefix}-${n}`;
}

export function findRubricCollision(
  title: string,
  rubrics: ReadonlyArray<Record<string, unknown>>,
): Record<string, unknown> | null {
  const cleanTitle = title.trim().toLowerCase();
  if (!cleanTitle) return null;
  const targetSlug = slugify(title, 48) || 'rubric';
  return (
    rubrics.find(
      (r) =>
        String(r['slug'] ?? '').trim().toLowerCase() === targetSlug ||
        String(r['title'] ?? '').trim().toLowerCase() === cleanTitle,
    ) ?? null
  );
}

export function countRubricUsage(
  rubricId: string,
  dossiers: ReadonlyArray<Record<string, unknown>>,
): number {
  const id = String(rubricId ?? '').trim();
  if (!id) return 0;
  let count = 0;
  for (const d of dossiers) {
    if (String(d['rubric_id'] ?? '').trim() === id) count += 1;
  }
  return count;
}

export function isOffScaleMark(mark: string, scale: ReadonlyArray<string>): boolean {
  const clean = String(mark ?? '').trim();
  if (!clean || scale.length === 0) return false;
  return !scale.includes(clean);
}

export function buildRubricCriteriaFromRows(
  rows: ReadonlyArray<{ key?: string; label: string; description?: string }>,
): Array<{ key: string; label: string; description: string }> {
  const used = new Set<string>();
  const out: Array<{ key: string; label: string; description: string }> = [];
  for (let idx = 0; idx < rows.length; idx += 1) {
    const label = String(rows[idx].label ?? '').trim();
    if (!label) continue;
    const rawKey = String(rows[idx].key ?? '').trim();
    const preservedKey = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(rawKey) ? rawKey : '';
    const baseKey = preservedKey || slugify(rawKey || label, 48) || `c_${idx + 1}`;
    let key = baseKey;
    let n = 2;
    while (used.has(key)) {
      key = `${baseKey.slice(0, 44)}-${n}`;
      n += 1;
    }
    used.add(key);
    out.push({ key, label, description: String(rows[idx].description ?? '').trim() });
  }
  return out;
}

export function parseBulkCriteriaText(text: string): Array<{ key: string; label: string; description: string }> {
  const rows: Array<{ key?: string; label: string; description: string }> = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const pipeIdx = line.indexOf('|');
    const left = (pipeIdx >= 0 ? line.slice(0, pipeIdx) : line).trim();
    const desc = (pipeIdx >= 0 ? line.slice(pipeIdx + 1) : '').trim();
    const colon = left.indexOf(':');
    const prefix = colon > 0 ? left.slice(0, colon).trim() : '';
    const rest = colon > 0 ? left.slice(colon + 1).trim() : '';
    if (colon > 0 && rest && /^[a-z][a-z0-9_-]*$/.test(prefix)) {
      rows.push({ key: prefix, label: rest, description: desc });
    } else {
      rows.push({ label: left, description: desc });
    }
  }
  return buildRubricCriteriaFromRows(rows);
}

export function isCitationVerifiable(entry: Record<string, unknown> | null | undefined): boolean {
  return Boolean(String(entry?.['matched_source_id'] ?? '').trim());
}

export function filterVerifiableCitationIds(
  selectedIds: Iterable<string>,
  occurrences: ReadonlyArray<Record<string, unknown>>,
): string[] {
  const verifiable = new Set<string>();
  for (const occ of occurrences) {
    if (isCitationVerifiable(occ)) {
      const id = String(occ['id'] ?? '').trim();
      if (id) verifiable.add(id);
    }
  }
  const out: string[] = [];
  for (const id of selectedIds) {
    if (verifiable.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

export function titleFromFilename(filename: string): string {
  const base = String(filename ?? '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
  return base.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function parseAnnotationLine(ann: Record<string, unknown>): number | null {
  const direct = Number(ann['line'] ?? 0);
  if (Number.isFinite(direct) && direct >= 1) return Math.floor(direct);
  const sec = String(ann['section'] ?? '').trim();
  const m = sec.match(/^l\.(\d+)/i);
  return m ? Number(m[1]) : null;
}

export function extractFindingQuoteJumpLocator(
  finding: Record<string, unknown>,
  entry: FindingQuoteEntry,
  manuscriptId: string,
): { sourceId: string; page: number | null; line: number | null; quote: string } | null {
  if (entry.key === 'cited_quote') return null;
  const text = String(entry.text ?? '').trim();
  if (!text) return null;
  const p = finding['payload'] && typeof finding['payload'] === 'object'
    ? (finding['payload'] as Record<string, unknown>)
    : {};
  const attId = String(p['attachment_source_id'] ?? '').trim();
  const msId = String(manuscriptId ?? '').trim();
  const pageRaw = Number(p['page'] ?? 0);
  const lineRaw = Number(p['line'] ?? 0);
  const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.floor(pageRaw) : null;
  const line = Number.isFinite(lineRaw) && lineRaw >= 1 ? Math.floor(lineRaw) : null;

  if (entry.key === 'material_quote') {
    const sourceId = attId || msId;
    if (!sourceId) return null;
    return { sourceId, page: attId ? null : page, line: attId ? null : line, quote: text };
  }
  if (entry.key === 'result_quote') {
    if (!msId) return null;
    return { sourceId: msId, page: null, line: null, quote: text };
  }
  if (entry.key === 'thesis_quote' || entry.key === 'claim_quote') {
    if (!msId) return null;
    return { sourceId: msId, page, line, quote: text };
  }
  if (entry.key === 'quote' && typeof p['material_quote'] === 'string' && p['material_quote'].trim() && msId) {
    return { sourceId: msId, page, line, quote: text };
  }
  const sourceId = attId || msId;
  if (!sourceId) return null;
  return { sourceId, page, line, quote: text };
}

export function extractFindingJumpLocator(
  finding: Record<string, unknown>,
  manuscriptId: string,
): { sourceId: string; page: number | null; line: number | null; quote?: string } | null {
  const p = finding['payload'] && typeof finding['payload'] === 'object'
    ? (finding['payload'] as Record<string, unknown>)
    : {};
  const attId = String(p['attachment_source_id'] ?? '').trim();
  const msId = String(manuscriptId ?? '').trim();
  const hasManuscriptQuote = Boolean(
    (typeof p['thesis_quote'] === 'string' && p['thesis_quote'].trim()) ||
    (typeof p['claim_quote'] === 'string' && p['claim_quote'].trim()) ||
    (typeof p['quote'] === 'string' && p['quote'].trim() && typeof p['material_quote'] === 'string' && p['material_quote'].trim()),
  );
  const sourceId = hasManuscriptQuote && msId ? msId : (attId || msId);
  if (!sourceId) return null;
  const pageRaw = Number(p['page'] ?? 0);
  const lineRaw = Number(p['line'] ?? 0);
  const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.floor(pageRaw) : null;
  const line = Number.isFinite(lineRaw) && lineRaw >= 1 ? Math.floor(lineRaw) : null;
  let quote: string | undefined;
  for (const key of ['quote', 'thesis_quote', 'claim_quote', 'material_quote', 'result_quote'] as const) {
    const val = typeof p[key] === 'string' ? p[key].trim() : '';
    if (val) {
      quote = val;
      break;
    }
  }
  return { sourceId, page, line, quote };
}

export function criterionRowStatus(opts: {
  saving: boolean;
  dirty: boolean;
  savedMark: string;
  savedComment: string;
}): CriterionSaveState {
  if (opts.saving) return 'saving';
  if (opts.dirty) return 'unsaved';
  if (opts.savedMark.trim() || opts.savedComment.trim()) return 'saved';
  return '';
}

export function readGradingSession(storage?: Pick<Storage, 'getItem'> | null): GradingSessionState {
  const empty: GradingSessionState = { lastSlug: '', tabBySlug: {}, pageBySlug: {} };
  try {
    const store = storage === undefined ? (typeof sessionStorage !== 'undefined' ? sessionStorage : null) : storage;
    if (!store) return empty;
    const raw = store.getItem(GRADING_SESSION_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<GradingSessionState>;
    const tabBySlug: Record<string, WorkbenchTab> = {};
    if (parsed.tabBySlug && typeof parsed.tabBySlug === 'object') {
      for (const [k, v] of Object.entries(parsed.tabBySlug)) {
        if (VALID_TABS.includes(v as WorkbenchTab)) tabBySlug[k] = v as WorkbenchTab;
      }
    }
    const pageBySlug: Record<string, number> = {};
    if (parsed.pageBySlug && typeof parsed.pageBySlug === 'object') {
      for (const [k, v] of Object.entries(parsed.pageBySlug)) {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 1) pageBySlug[k] = Math.floor(n);
      }
    }
    return {
      lastSlug: typeof parsed.lastSlug === 'string' ? parsed.lastSlug : '',
      tabBySlug,
      pageBySlug,
    };
  } catch {
    return empty;
  }
}

export function writeGradingSession(
  state: GradingSessionState,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  try {
    const store = storage === undefined ? (typeof sessionStorage !== 'undefined' ? sessionStorage : null) : storage;
    if (!store) return;
    store.setItem(GRADING_SESSION_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota / privacy-mode errors.
  }
}

export function readStoredPreference(key: string): string {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(key) ?? '') : '';
  } catch {
    return '';
  }
}

export function writeStoredPreference(key: string, value: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Ignore storage quota / privacy-mode errors.
  }
}

export function docTypeLabel(t: unknown): string {
  return DOC_TYPE_LABELS[String(t ?? 'manuscript')] ?? String(t ?? 'Manuscript');
}

export function categoryLabel(c: unknown): string {
  return CATEGORY_LABELS[String(c ?? '')] ?? String(c ?? '');
}

export function rubricScale(rb: Record<string, unknown>): string[] {
  return (rb['scale'] as string[] | undefined) ?? [];
}

export function rubricCriteria(rb: Record<string, unknown>): Array<{ key: string; label: string; description?: string }> {
  return ((rb['criteria'] as Record<string, unknown>[] | undefined) ?? []).map((c) => ({
    key: String(c['key'] ?? ''),
    label: String(c['label'] || c['title'] || c['key'] || ''),
    description: c['description'] ? String(c['description']) : undefined,
  }));
}

export function findingQuotes(f: Record<string, unknown>): FindingQuoteEntry[] {
  const p = asRecord(f['payload'], { allowArray: true }) ?? {};
  const out: FindingQuoteEntry[] = [];
  for (const [k, lbl] of [
    ['thesis_quote', 'Manuscript'],
    ['claim_quote', 'Manuscript'],
    ['quote', 'Passage'],
    ['result_quote', 'Own results'],
    ['material_quote', 'Attached material'],
  ] as const) {
    if (typeof p[k] === 'string' && String(p[k]).trim()) {
      out.push({ key: k, label: lbl, text: String(p[k]).trim() });
    }
  }
  if (typeof p['cited_quote'] === 'string' && String(p['cited_quote']).trim()) {
    const citedRef = String(
      p['cited_source_id'] || p['cited_source'] || (f['category'] === 'cited_claims' ? (p['source_id'] ?? '') : ''),
    ).trim();
    out.push({
      key: 'cited_quote',
      label: 'Cited paper',
      text: String(p['cited_quote']).trim(),
      citedSource: citedRef || undefined,
    });
  }
  return out;
}

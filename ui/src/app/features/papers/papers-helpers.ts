import {
  BUILTIN_CLAIM_TYPE_SLUGS,
  type CustomClaimType,
  computeViewportPopoverPos,
  formatAuthorsShort,
  formatClaimTypeSlug,
  isSynthesizedItem,
  parseAuthors,
} from '../../core/ui-utils';
import { SOURCE_EXTRACT_ENTRIES, type SourceClaimKind } from '../../core/extraction-types';
import type { SubtabItem } from '../../shared/subtab-bar.component';
import { matchesClaimKindFilter } from '../knowledge/knowledge-helpers';

export type SourceKind = 'paper' | 'transcript';
export type ReaderTab = 'chat' | 'codes' | 'highlights' | 'profile' | 'claims';
export type ClaimKind = SourceClaimKind;
export type CodingMode = 'deductive' | 'style-guided' | 'hybrid';
export type DrawerKind = 'meta' | 'collections' | 'delete' | null;

export interface CodeDraft {
  sourceId: string;
  text: string;
  page: number | null;
  lines: number[] | null;
  speaker: string;
  mode: 'existing' | 'new';
  codebookSlug: string;
  codeId: string;
  tier1: string;
  tier2: string;
  tier3: string;
  definition: string;
  note: string;
}

export interface UploadSummary {
  added: number;
  staged: number;
  autoNamingRunning: boolean;
  autoNamingJobId: string;
  newCollections: string[];
  warnings: Array<{ filename: string; text: string; slug?: string }>;
  failures: Array<{ filename: string; reason: string; duplicateSlug?: string; duplicateTitle?: string }>;
}

export interface ClaimDraftQuote {
  quoteId?: string;
  text: string;
  page: number | null;
  lines: number[] | null;
  speaker: string;
  locatorType: 'page' | 'line' | 'table';
  locator: string;
}

export interface ClaimDraft {
  sourceId: string;
  text: string;
  quoteId?: string;
  extraQuotes?: ClaimDraftQuote[];
  fromChat?: boolean;
  page: number | null;
  lines: number[] | null;
  speaker: string;
  locatorType: 'page' | 'line' | 'table';
  locator: string;
  kind: ClaimKind;
  profileField: string;
  statement: string;
  paperRqIds: string[];
}

export interface InboxDraft {
  title: string;
  year: string;
  slug: string;
}

export const LAST_CB_STORAGE_KEY = 'litkit-last-codebook';
export const LAST_CODE_STORAGE_PREFIX = 'litkit-last-code:';
export const PAPER_SPLIT_STORAGE_KEY = 'litkit-paper-split-pct';
export const PAPER_SPLIT_DEFAULT_PCT = 60;

export const PASSAGE_GROUPS: Array<{ label: string; match: string }> = [
  { label: 'Limitations', match: 'limitation' },
  { label: 'Assumptions', match: 'assumption' },
  { label: 'Future work', match: 'future-work' },
  { label: 'Definitions', match: 'definition' },
  { label: 'Critique', match: 'critique' },
];

const STANDARD_PASSAGE_MATCHES = new Set(PASSAGE_GROUPS.map((g) => g.match));

function passageGroupKey(label: unknown): string {
  const tag = String(label ?? '').trim();
  if (!tag) return '';
  return tag.split('/')[0].trim() || tag;
}

export const READER_PANEL_TABLES = new Set([
  'items',
  'item_quotes',
  'item_paper_rqs',
  'item_objections',
  'quotes',
  'methods',
  'method_quotes',
  'source_paper_rqs',
  'source_profile_fields',
  'source_types',
  'source_rq_coverage',
  'source_summaries',
  'source_figures',
  'code_assignments',
  'visualizations',
]);

export function sourceFigures(sel: Record<string, unknown>): Record<string, unknown>[] {
  return (sel['figures'] as Record<string, unknown>[] | undefined) ?? [];
}

export function labeledPassagesForSource(
  quotes: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  return quotes.filter((q) => {
    const tag = String(q['label'] ?? '').trim();
    return Boolean(tag) && q['check_state'] !== 'rejected' && !['finding', 'cited', 'question'].includes(tag);
  });
}

export function passagesForGroupMatch(
  quotes: readonly Record<string, unknown>[],
  match: string,
): Record<string, unknown>[] {
  return labeledPassagesForSource(quotes).filter((q) => passageGroupKey(q['label']) === match);
}

export function extraPassageGroupTags(quotes: readonly Record<string, unknown>[]): string[] {
  const seen = new Set<string>();
  const extra: string[] = [];
  for (const q of labeledPassagesForSource(quotes)) {
    const key = passageGroupKey(q['label']);
    if (!key || STANDARD_PASSAGE_MATCHES.has(key) || seen.has(key)) continue;
    seen.add(key);
    extra.push(key);
  }
  return extra;
}

export function buildSourceClaimsSubtabs(opts: {
  isTranscript: boolean;
  claims: readonly Record<string, unknown>[];
  aims: readonly Record<string, unknown>[];
  methods: readonly Record<string, unknown>[];
  quotes: readonly Record<string, unknown>[];
  figures: readonly Record<string, unknown>[];
  customClaimTypes: readonly CustomClaimType[];
}): SubtabItem[] {
  const { isTranscript, claims, aims, methods, quotes, figures, customClaimTypes } = opts;
  const labeledPassages = labeledPassagesForSource(quotes);
  const totalAll = claims.length + aims.length + methods.length + labeledPassages.length + figures.length;

  const hintByKind = new Map<string, string>(SOURCE_EXTRACT_ENTRIES.map((e) => [e.claimKind, e.extractHint]));
  const tabs: SubtabItem[] = [
    { id: 'all', label: 'All', count: totalAll, empty: totalAll === 0 },
  ];

  const findingCount = claims.filter((it) => matchesClaimKindFilter(it, 'finding') && !isSynthesizedItem(it)).length;
  tabs.push({
    id: 'finding',
    label: 'Findings',
    count: findingCount,
    title: hintByKind.get('finding'),
    empty: findingCount === 0,
  });

  const citedCount = claims.filter((it) => matchesClaimKindFilter(it, 'cited')).length;
  if (!isTranscript || citedCount > 0) {
    tabs.push({
      id: 'cited',
      label: 'Cited',
      count: citedCount,
      title: hintByKind.get('cited'),
      empty: citedCount === 0,
    });
  }

  const questionCount = claims.filter((it) => matchesClaimKindFilter(it, 'question')).length;
  tabs.push({
    id: 'question',
    label: 'Questions',
    count: questionCount,
    title: hintByKind.get('question'),
    empty: questionCount === 0,
  });

  const configuredSlugs = new Set<string>();
  for (const ct of customClaimTypes) {
    const slug = ct.slug.trim().toLowerCase();
    if (!slug || configuredSlugs.has(slug)) continue;
    configuredSlugs.add(slug);
    const id = `custom:${slug}`;
    const count = claims.filter((it) => matchesClaimKindFilter(it, id)).length;
    tabs.push({
      id,
      label: ct.label,
      count,
      title: ct.description || undefined,
      empty: count === 0,
    });
  }

  const builtinFindingSlugs: string[] = [];
  const seenBuiltin = new Set<string>();
  const removedSlugs: string[] = [];
  const seenRemoved = new Set<string>();
  for (const it of claims) {
    if (String(it['kind'] ?? '') !== 'finding') continue;
    const rawCt = String(it['claim_type'] ?? '').trim().toLowerCase();
    const slug = rawCt.startsWith('custom:') ? rawCt.slice(7) : rawCt;
    if (!slug || slug === 'finding' || configuredSlugs.has(slug)) continue;
    if (BUILTIN_CLAIM_TYPE_SLUGS.has(slug)) {
      if (!seenBuiltin.has(slug)) {
        seenBuiltin.add(slug);
        builtinFindingSlugs.push(slug);
      }
      continue;
    }
    if (seenRemoved.has(slug)) continue;
    seenRemoved.add(slug);
    removedSlugs.push(slug);
  }
  for (const slug of builtinFindingSlugs) {
    const count = claims.filter((it) => matchesClaimKindFilter(it, slug) && !isSynthesizedItem(it)).length;
    tabs.push({
      id: `custom:${slug}`,
      label: formatClaimTypeSlug(slug),
      count,
      empty: count === 0,
    });
  }
  for (const slug of removedSlugs) {
    const id = `custom:${slug}`;
    const count = claims.filter((it) => matchesClaimKindFilter(it, id)).length;
    tabs.push({
      id,
      label: `${formatClaimTypeSlug(slug)} (removed)`,
      count,
      empty: count === 0,
    });
  }

  const synthCount = claims.filter((it) => matchesClaimKindFilter(it, 'synthesized')).length;
  if (synthCount > 0) {
    tabs.push({ id: 'synthesized', label: 'Syntheses', count: synthCount, empty: false });
  }
  const modelCount = claims.filter((it) => matchesClaimKindFilter(it, 'model')).length;
  if (modelCount > 0) {
    tabs.push({ id: 'model', label: 'Explanations & Processes', count: modelCount, empty: false });
  }

  if (!isTranscript || aims.length > 0) {
    tabs.push({
      id: 'paper_rqs',
      label: 'Aims',
      count: aims.length,
      title: hintByKind.get('paper_rq'),
      empty: aims.length === 0,
    });
  }

  tabs.push({
    id: 'method',
    label: 'Methods',
    count: methods.length,
    title: hintByKind.get('method'),
    empty: methods.length === 0,
  });

  for (const g of PASSAGE_GROUPS) {
    const count = passagesForGroupMatch(quotes, g.match).length;
    if (g.match === 'limitation' && isTranscript && count === 0) continue;
    tabs.push({
      id: g.match,
      label: g.label,
      count,
      title: hintByKind.get(g.match),
      empty: count === 0,
    });
  }

  for (const tag of extraPassageGroupTags(quotes)) {
    const count = passagesForGroupMatch(quotes, tag).length;
    tabs.push({
      id: `passage:${tag}`,
      label: formatClaimTypeSlug(tag),
      count,
      empty: count === 0,
    });
  }

  if (!isTranscript || figures.length > 0) {
    tabs.push({
      id: 'figures',
      label: 'Figures & Tables',
      count: figures.length,
      empty: figures.length === 0,
    });
  }

  return tabs;
}

export function sourceAuthors(src: Record<string, unknown>): string[] {
  return parseAuthors(src['authors'], { arrayOnly: true });
}

export function sourceCollections(src: Record<string, unknown>): string[] {
  return ((src['collections'] as unknown[] | undefined) ?? []).map((c) => String(c)).filter(Boolean);
}

export function sourceMetaLine(src: Record<string, unknown>): string {
  const parts: string[] = [];
  const authors = formatAuthorsShort(src['authors'], { arrayOnly: true });
  if (authors) parts.push(authors);
  if (src['year']) parts.push(String(src['year']));
  if (src['venue']) parts.push(String(src['venue']));
  const pages = Number(src['pages'] ?? 0);
  if (pages > 0) parts.push(`${pages} pp.`);
  else if (src['kind']) parts.push(String(src['kind']));
  return parts.join(' · ') || String(src['kind'] ?? 'source');
}

export function sourceShortSub(src: Record<string, unknown>): string {
  const parts: string[] = [];
  const authors = formatAuthorsShort(src['authors'], { maxBeforeEtAl: 1, arrayOnly: true });
  if (authors) parts.push(authors);
  if (src['year']) parts.push(String(src['year']));
  parts.push(String(src['slug'] ?? ''));
  return parts.filter(Boolean).join(' · ');
}

export function quoteToDraftFields(
  q: Record<string, unknown>,
): Pick<ClaimDraft, 'quoteId' | 'text' | 'page' | 'lines' | 'speaker' | 'locatorType' | 'locator'> {
  const page = q['page'] ? Number(q['page']) : null;
  const rawLines = Array.isArray(q['lines']) ? (q['lines'] as unknown[]).map(Number).filter(Number.isFinite) : null;
  const rawLocatorType = String(q['locator_type'] ?? '').trim();
  const locatorType: 'page' | 'line' | 'table' =
    rawLocatorType === 'table' || rawLocatorType === 'page' || rawLocatorType === 'line'
      ? rawLocatorType
      : (page !== null ? 'page' : 'line');
  return {
    quoteId: String(q['id']),
    text: String(q['text'] ?? '').trim(),
    page,
    lines: rawLines && rawLines.length > 0 ? rawLines : null,
    speaker: String(q['speaker'] ?? ''),
    locatorType,
    locator: String(q['locator'] ?? '').trim(),
  };
}

export function computeFixedPopoverPos(
  btn: HTMLElement | null,
  popWidth: number,
  popHeight: number,
): { top: number; left: number } {
  const pos = computeViewportPopoverPos(btn, {
    width: popWidth,
    minBelowSpace: Math.min(popHeight, 180),
    flipHeight: popHeight,
  });
  return { top: pos.top ?? 80, left: pos.left };
}

export function resolveUploadCollections(
  rawText: string,
  existing: ReadonlyArray<Record<string, unknown>>,
): { resolved: string[]; newNames: string[] } {
  const parts = rawText.split(',').map((s) => s.trim()).filter(Boolean);
  const resolved: string[] = [];
  const seen = new Set<string>();
  const newNames: string[] = [];
  for (const part of parts) {
    const low = part.toLowerCase();
    const match = existing.find(
      (c) =>
        String(c['name'] ?? '').trim().toLowerCase() === low ||
        String(c['path'] ?? '').trim().toLowerCase() === low,
    );
    const canonical = match ? String(match['name']) : part;
    const key = canonical.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      resolved.push(canonical);
      if (!match) newNames.push(canonical);
    }
  }
  return { resolved, newNames };
}

export function filterValidRects(raw: unknown): number[][] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rects = (raw as number[][]).filter((r) => Array.isArray(r) && r.length >= 4);
  return rects.length > 0 ? rects : undefined;
}

export function readStorage(key: string): string {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(key) ?? '') : '';
  } catch {
    return '';
  }
}

export function writeStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    /* ignore storage quota / privacy mode errors */
  }
}

export function buildInboxFileBody(item: Record<string, unknown>, draft: InboxDraft): {
  title: string;
  year: number | null;
  slug: string | null;
  authors: string[];
  venue: string;
  doi: string;
  use_filename: boolean;
} {
  const sugg = (item['suggested_meta'] as Record<string, unknown> | undefined) ?? {};
  const yrNum = draft.year.trim() ? Number(draft.year.trim()) : null;
  return {
    title: draft.title.trim(),
    year: yrNum && Number.isFinite(yrNum) ? yrNum : null,
    slug: draft.slug.trim() || null,
    authors: (sugg['authors'] as string[] | undefined) ?? [],
    venue: String(sugg['venue'] ?? ''),
    doi: String(sugg['doi'] ?? ''),
    use_filename: !draft.title.trim(),
  };
}

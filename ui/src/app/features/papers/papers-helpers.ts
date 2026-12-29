import { formatAuthorsShort, parseAuthors } from '../../core/ui-utils';
import type { SourceClaimKind } from '../../core/extraction-types';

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
  if (!btn || typeof window === 'undefined') return { top: 80, left: 16 };
  const rect = btn.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 12;
  const w = Math.min(popWidth, vw - margin * 2);
  const spaceBelow = vh - rect.bottom - margin;
  const top = spaceBelow >= Math.min(popHeight, 180)
    ? Math.min(vh - Math.min(popHeight, 180) - margin, rect.bottom + 4)
    : Math.max(margin, rect.top - Math.min(popHeight, rect.top - margin) - 4);
  const left = Math.max(margin, Math.min(rect.left, vw - w - margin));
  return { top, left };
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

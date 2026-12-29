/**
 * Pure search hit classification, snippet building, and safe term-highlight segmentation.
 */

export type SearchHitCategory = 'all' | 'source' | 'chunk' | 'item' | 'note' | 'figure';

export interface HighlightSegment {
  text: string;
  match: boolean;
}

export function searchHitCategory(hit: Record<string, unknown>): Exclude<SearchHitCategory, 'all'> {
  const ut = String(hit['unit_type'] ?? '').toLowerCase();
  if (ut === 'source' || ut === 'item' || ut === 'note' || ut === 'figure') return ut;
  return 'chunk';
}

export function searchHitTypeLabel(hit: Record<string, unknown>): string {
  const ut = String(hit['unit_type'] ?? '').toLowerCase();
  const uk = String(hit['unit_kind'] ?? '').toLowerCase();
  if (ut === 'source') return uk === 'transcript' ? 'Transcript' : 'Paper';
  if (ut === 'chunk') return uk === 'line' ? 'Transcript' : 'Passage';
  if (ut === 'item') return uk ? `Claim · ${uk}` : 'Claim';
  if (ut === 'note') return 'Note';
  if (ut === 'figure') return uk === 'table' ? 'Table' : 'Figure';
  return ut || 'Match';
}

export function resolveSearchContextDefault(settings: Record<string, unknown> | null | undefined): boolean {
  if (!settings || settings['search_context_paragraphs'] === undefined) return true;
  return Boolean(settings['search_context_paragraphs']);
}

export function truncateContextParagraph(text: string, max = 280): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

export function buildHitSnippet(text: string, query: string, max = 360): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const qLow = String(query ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const cleanLow = clean.toLowerCase();
  let pos = qLow ? cleanLow.indexOf(qLow) : -1;
  if (pos < 0 && qLow) {
    const terms = qLow
      .split(/\s+/)
      .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
      .filter((t) => t.length >= 2)
      .sort((a, b) => b.length - a.length);
    for (const term of terms) {
      const idx = cleanLow.indexOf(term);
      if (idx >= 0) {
        pos = idx;
        break;
      }
    }
  }
  if (pos >= 0 && pos > max / 2) {
    let start = Math.max(0, pos - Math.floor(max / 3));
    const end = Math.min(clean.length, start + max - 2);
    if (end === clean.length) start = Math.max(0, end - (max - 1));
    const prefix = start > 0 ? '…' : '';
    const suffix = end < clean.length ? '…' : '';
    return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
  }
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

export function highlightSearchTerms(text: string, query: string): HighlightSegment[] {
  const src = String(text ?? '');
  if (!src) return [];
  const rawTerms = String(query ?? '')
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((t) => t.length >= 2);
  const terms = [...new Set(rawTerms)].sort((a, b) => b.length - a.length).slice(0, 8);
  if (terms.length === 0) return [{ text: src, match: false }];
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'giu');
  const parts = src.split(re);
  const out: HighlightSegment[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    out.push({ text: part, match: i % 2 === 1 });
  }
  return out.length > 0 ? out : [{ text: src, match: false }];
}

import { expandCollectionDescendants, parseAuthors } from './ui-utils';

export interface SourceFilterCriteria {
  sourceId?: string;
  kind?: 'all' | 'paper' | 'transcript';
  collections?: ReadonlySet<string>;
  collectionMatchMode?: 'any' | 'all';
  venues?: ReadonlySet<string>;
  yearMin?: string;
  yearMax?: string;
  author?: string;
  paperType?: string;
  study?: string;
  owner?: 'all' | 'human' | 'agent';
  unassignedOnly?: boolean;
  query?: string;
}

export interface VenueFacet {
  name: string;
  count: number;
}

export interface SourceFacets {
  venues: VenueFacet[];
  authors: string[];
  paperTypes: string[];
}

export function computeSourceFacets(sources: ReadonlyArray<Record<string, unknown>>): SourceFacets {
  const venueCounts = new Map<string, number>();
  const authorsSet = new Set<string>();
  const typesSet = new Set<string>();

  for (const s of sources) {
    const v = String(s['venue'] ?? '').trim();
    if (v) venueCounts.set(v, (venueCounts.get(v) ?? 0) + 1);

    for (const a of parseAuthors(s['authors'])) {
      if (a) authorsSet.add(a);
    }

    for (const t of (s['types'] as Record<string, unknown>[] | undefined) ?? []) {
      const lbl = String(t['label'] ?? '').trim();
      if (lbl) typesSet.add(lbl);
    }
  }

  return {
    venues: Array.from(venueCounts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    authors: Array.from(authorsSet).sort((a, b) => a.localeCompare(b)),
    paperTypes: Array.from(typesSet).sort((a, b) => a.localeCompare(b)),
  };
}

export function countActiveSourceFilters(criteria: SourceFilterCriteria): number {
  let n = 0;
  if (criteria.collections && criteria.collections.size > 0) n += criteria.collections.size;
  if (criteria.sourceId) n += 1;
  if (criteria.kind && criteria.kind !== 'all') n += 1;
  if (criteria.venues && criteria.venues.size > 0) n += criteria.venues.size;
  if ((criteria.yearMin ?? '').trim() || (criteria.yearMax ?? '').trim()) n += 1;
  if ((criteria.author ?? '').trim()) n += 1;
  if ((criteria.paperType ?? '').trim()) n += 1;
  if ((criteria.study ?? '').trim()) n += 1;
  if (criteria.owner && criteria.owner !== 'all') n += 1;
  if (criteria.unassignedOnly) n += 1;
  return n;
}

export function filterSourcesByCriteria<T extends Record<string, unknown>>(
  sources: ReadonlyArray<T>,
  collections: Record<string, unknown>[],
  criteria: SourceFilterCriteria,
): T[] {
  const srcId = (criteria.sourceId ?? '').trim();
  const kind = criteria.kind ?? 'all';
  const cols = criteria.collections ? Array.from(criteria.collections) : [];
  const colMode = criteria.collectionMatchMode ?? 'any';
  const descMap = cols.length > 0 ? expandCollectionDescendants(collections) : null;
  const expandedCols = descMap ? cols.map((c) => descMap.get(c) ?? new Set([c])) : [];
  const venues = criteria.venues ?? new Set<string>();
  const rawYMin = (criteria.yearMin ?? '').trim();
  const rawYMax = (criteria.yearMax ?? '').trim();
  const yMin = rawYMin ? Number(rawYMin) : null;
  const yMax = rawYMax ? Number(rawYMax) : null;
  const authorQ = (criteria.author ?? '').trim().toLowerCase();
  const typeQ = (criteria.paperType ?? '').trim().toLowerCase();
  const study = (criteria.study ?? '').trim();
  const owner = criteria.owner ?? 'all';
  const unassignedOnly = Boolean(criteria.unassignedOnly);
  const queryTokens = (criteria.query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);

  return sources.filter((src) => {
    if (srcId && String(src['id'] ?? '') !== srcId) return false;
    if (kind !== 'all' && String(src['kind'] ?? '') !== kind) return false;

    const srcCols = Array.isArray(src['collections']) ? (src['collections'] as unknown[]).map(String) : [];
    if (unassignedOnly && srcCols.length > 0) return false;
    if (expandedCols.length > 0) {
      const match =
        colMode === 'all'
          ? expandedCols.every((set) => srcCols.some((sc) => set.has(sc)))
          : expandedCols.some((set) => srcCols.some((sc) => set.has(sc)));
      if (!match) return false;
    }

    if (venues.size > 0 && !venues.has(String(src['venue'] ?? '').trim())) return false;

    const rawYear = src['year'];
    const yr = rawYear !== null && rawYear !== undefined && rawYear !== '' ? Number(rawYear) : null;
    if (yMin !== null && Number.isFinite(yMin) && (yr === null || !Number.isFinite(yr) || yr < yMin)) return false;
    if (yMax !== null && Number.isFinite(yMax) && (yr === null || !Number.isFinite(yr) || yr > yMax)) return false;

    const authors = parseAuthors(src['authors']);
    if (authorQ && !authors.some((a) => a.toLowerCase().includes(authorQ))) return false;

    if (typeQ) {
      const types = (src['types'] as Record<string, unknown>[] | undefined) ?? [];
      if (!types.some((t) => String(t['label'] ?? '').trim().toLowerCase() === typeQ)) return false;
    }

    if (study && String(src['study_name'] ?? '') !== study) return false;
    if (owner === 'human' && String(src['owner'] ?? '') !== 'human') return false;
    if (owner === 'agent' && String(src['owner'] ?? '') !== 'agent') return false;

    if (queryTokens.length > 0) {
      const hay = [
        String(src['title'] ?? ''),
        String(src['slug'] ?? ''),
        String(src['venue'] ?? ''),
        String(src['venue_raw'] ?? ''),
        String(src['doi'] ?? ''),
        yr !== null && Number.isFinite(yr) ? String(yr) : '',
        authors.join(' '),
        srcCols.join(' '),
      ]
        .join(' ')
        .toLowerCase();
      if (!queryTokens.every((t) => hay.includes(t))) return false;
    }

    return true;
  });
}

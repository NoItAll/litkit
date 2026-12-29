import { type CustomClaimType, kindLabel } from '../../core/ui-utils';

export type KnowledgeTab = 'claims' | 'questions' | 'methods' | 'clusters' | 'viz';
export type CheckFilter = 'all' | 'unchecked' | 'objection' | 'expired' | 'checked' | 'rejected' | 'retracted';
export type ClaimSortKey = 'statement' | 'kind' | 'owner' | 'check' | 'source' | 'updated';
export type VizPreset = 'timeline';

export interface RqTrackingEntry {
  id: string;
  statement: string;
  owner: string;
  answeringIds: string[];
  coverage: Record<string, unknown>[];
  passages: Record<string, unknown>[];
}

export const VALID_TABS: readonly KnowledgeTab[] = ['claims', 'questions', 'methods', 'clusters', 'viz'];

export const KNOWLEDGE_SSE_TABLES = new Set([
  'items',
  'item_quotes',
  'item_relations',
  'item_objections',
  'quotes',
  'sources',
  'source_profile_fields',
  'source_types',
  'source_paper_rqs',
  'item_paper_rqs',
  'methods',
  'method_quotes',
  'source_summaries',
  'source_rq_coverage',
  'collections',
  'source_collections',
  'studies',
  'clusters',
  'visualizations',
  'reviews',
  'review_inclusions',
  'proposals',
]);

/** Multi-word token search: every whitespace-separated word must match somewhere in haystack (U5-13). */
export function matchesSearchTokens(haystack: string, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const low = haystack.toLowerCase();
  return tokens.every((t) => low.includes(t));
}

/** True when a human-authored non-question claim has neither verbatim quotes nor supporting claims (U8-23 / U5-28). */
export function isUngroundedHumanItem(item: Record<string, unknown>): boolean {
  if (String(item['owner'] ?? '') !== 'human') return false;
  if (String(item['kind'] ?? '') === 'question') return false;
  if (Boolean(item['retracted'])) return false;
  const qids = item['quote_ids'] as unknown[] | undefined;
  const quotes = item['quotes'] as unknown[] | undefined;
  const qCount = Array.isArray(qids) ? qids.length : Array.isArray(quotes) ? quotes.length : 0;
  if (qCount > 0) return false;
  const rels = (item['relations'] as Record<string, unknown>[] | undefined) ?? [];
  const supportCount = rels.filter((r) => String(r['rel'] ?? '') === 'supports').length;
  return supportCount === 0;
}

const UNANSWERED_RQ_RE = /`?(rq-[a-z0-9_-]+)`?/i;
const UNANSWERED_PREFIX_RE = /^No answering synthesis\/finding yet for `?(?:rq-[a-z0-9_-]+)`?:\s*/i;

/**
 * Deduplicates Open Questions so each user RQ appears once with an `unanswered` flag instead of twice
 * (once as `yours`/`proposed` and again as `unanswered_rq` with raw ID prefix) (U8-19 / U5-34).
 */
export function deduplicateOpenQuestions(
  raw: readonly Record<string, unknown>[],
): Array<Record<string, unknown> & { unanswered?: boolean }> {
  const unansweredIds = new Set<string>();
  const existingRqIds = new Set<string>();
  for (const q of raw) {
    const type = String(q['type'] ?? '');
    if (type === 'yours' || type === 'proposed') {
      existingRqIds.add(String(q['id'] ?? ''));
    } else if (type === 'unanswered_rq') {
      const m = UNANSWERED_RQ_RE.exec(String(q['text'] ?? ''));
      if (m) unansweredIds.add(m[1]);
    }
  }
  const out: Array<Record<string, unknown> & { unanswered?: boolean }> = [];
  for (const q of raw) {
    const type = String(q['type'] ?? '');
    if (type === 'yours' || type === 'proposed') {
      const id = String(q['id'] ?? '');
      out.push(unansweredIds.has(id) ? { ...q, unanswered: true } : { ...q });
    } else if (type === 'unanswered_rq') {
      const text = String(q['text'] ?? '');
      const m = UNANSWERED_RQ_RE.exec(text);
      if (m && existingRqIds.has(m[1])) continue;
      out.push({ ...q, text: text.replace(UNANSWERED_PREFIX_RE, ''), unanswered: true });
    } else {
      out.push({ ...q });
    }
  }
  return out;
}

const CHECK_ORDER: Readonly<Record<string, number>> = {
  objection: 0,
  unchecked: 1,
  expired: 2,
  checked: 3,
  rejected: 4,
};

/** Sorts claims table rows cleanly by the selected column and direction (U5-13). */
export function sortClaims(
  items: readonly Record<string, unknown>[],
  sortBy: ClaimSortKey,
  dir: 'asc' | 'desc',
  sourceSlugFn: (id: string) => string,
  customTypes?: ReadonlyArray<CustomClaimType>,
): Record<string, unknown>[] {
  const mult = dir === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => {
    let cmp = 0;
    switch (sortBy) {
      case 'statement':
        cmp = String(a['statement'] ?? '').localeCompare(String(b['statement'] ?? ''));
        break;
      case 'kind':
        cmp = kindLabel(a, customTypes).localeCompare(kindLabel(b, customTypes));
        break;
      case 'owner':
        cmp = String(a['owner'] ?? '').localeCompare(String(b['owner'] ?? ''));
        break;
      case 'check': {
        const sa = Boolean(a['retracted']) ? 5 : (CHECK_ORDER[String(a['effective_check_state'] || a['check_state'] || '')] ?? 9);
        const sb = Boolean(b['retracted']) ? 5 : (CHECK_ORDER[String(b['effective_check_state'] || b['check_state'] || '')] ?? 9);
        cmp = sa - sb;
        break;
      }
      case 'source': {
        const sa = a['source_id'] ? sourceSlugFn(String(a['source_id'])) : '';
        const sb = b['source_id'] ? sourceSlugFn(String(b['source_id'])) : '';
        cmp = sa.localeCompare(sb);
        break;
      }
      case 'updated':
      default: {
        const ta = String(a['updated_at'] ?? a['created_at'] ?? '');
        const tb = String(b['updated_at'] ?? b['created_at'] ?? '');
        cmp = ta.localeCompare(tb);
        break;
      }
    }
    if (cmp !== 0) return cmp * mult;
    return String(a['id'] ?? '').localeCompare(String(b['id'] ?? ''));
  });
}

/** Matches a claim record against the Claims tab kind filter (`all`, standard kinds, `explanation`, `process`, `custom:<slug>`, `question`). */
export function matchesClaimKindFilter(item: Record<string, unknown>, filter: string): boolean {
  if (!filter || filter === 'all') return true;
  const ikind = String(item['kind'] ?? '');
  const rawCt = String(item['claim_type'] ?? '').trim().toLowerCase();
  const cleanCt = rawCt.startsWith('custom:') ? rawCt.slice(7) : rawCt;
  if (filter.startsWith('custom:')) {
    const slug = filter.slice(7).toLowerCase();
    return Boolean(slug) && cleanCt === slug;
  }
  if (filter === 'finding') return ikind === 'finding' && (!cleanCt || cleanCt === 'finding');
  if (filter === 'cited') return ikind === 'cited' && (!cleanCt || cleanCt === 'cited');
  if (filter === 'synthesized') return ikind === 'synthesized' && (!cleanCt || cleanCt === 'synthesized');
  if (filter === 'explanation' || filter === 'model:explanation') {
    return ikind === 'model' && String(item['model_type'] ?? '') === 'explanation';
  }
  if (filter === 'process' || filter === 'model:process') {
    return ikind === 'model' && String(item['model_type'] ?? '') === 'process';
  }
  if (filter === 'model') return ikind === 'model';
  if (filter === 'question') return ikind === 'question';
  return ikind === filter;
}

/**
 * Propagate backing source IDs from grounded findings/quotes up through synthesis, model, and RQ links
 * so scope filters (collection, venue, year, author, study) include every derived item cleanly.
 */
export function computeItemSourceMap(
  all: readonly Record<string, unknown>[],
  rqTracking: Record<string, unknown> | null,
): Map<string, Set<string>> {
  const aggregateKinds = new Set(['question', 'synthesized', 'model']);
  const tier1Kinds = new Set(['synthesized', 'model']);
  const out = new Map<string, Set<string>>();
  const kindById = new Map<string, string>();
  for (const it of all) {
    const id = String(it['id']);
    kindById.set(id, String(it['kind'] ?? ''));
    const set = new Set<string>();
    if (it['source_id']) set.add(String(it['source_id']));
    if (it['about_source_id']) set.add(String(it['about_source_id']));
    for (const q of (it['quotes'] as Record<string, unknown>[] | undefined) ?? []) {
      if (q['source_id']) set.add(String(q['source_id']));
    }
    out.set(id, set);
  }
  const addAll = (target: Set<string>, src: Set<string>): boolean => {
    let changed = false;
    for (const sid of src) {
      if (!target.has(sid)) {
        target.add(sid);
        changed = true;
      }
    }
    return changed;
  };
  for (const it of all) {
    const srcId = String(it['id']);
    const srcKind = kindById.get(srcId) ?? '';
    const srcSet = out.get(srcId)!;
    for (const r of (it['relations'] as Record<string, unknown>[] | undefined) ?? []) {
      const dstId = String(r['dst_item_id'] ?? '');
      const dstSet = out.get(dstId);
      if (!dstSet) continue;
      const dstKind = kindById.get(dstId) ?? '';
      const srcAgg = aggregateKinds.has(srcKind);
      const dstAgg = aggregateKinds.has(dstKind);
      if (!srcAgg && dstAgg) {
        addAll(dstSet, srcSet);
      } else if (srcAgg && !dstAgg) {
        addAll(srcSet, dstSet);
      }
    }
  }
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const it of all) {
      const srcId = String(it['id']);
      const srcKind = kindById.get(srcId) ?? '';
      if (!aggregateKinds.has(srcKind)) continue;
      const srcSet = out.get(srcId)!;
      for (const r of (it['relations'] as Record<string, unknown>[] | undefined) ?? []) {
        const dstId = String(r['dst_item_id'] ?? '');
        const dstSet = out.get(dstId);
        if (!dstSet) continue;
        const dstKind = kindById.get(dstId) ?? '';
        if (!aggregateKinds.has(dstKind)) continue;
        const rel = String(r['rel'] ?? '');
        if (dstKind === 'question' && srcKind !== 'question') {
          if (addAll(dstSet, srcSet)) changed = true;
        } else if (tier1Kinds.has(srcKind) && tier1Kinds.has(dstKind) && (rel === 'supports' || rel === 'contests')) {
          if (addAll(srcSet, dstSet)) changed = true;
          if (addAll(dstSet, srcSet)) changed = true;
        }
      }
    }
    if (!changed) break;
  }
  const rqs = (rqTracking?.['mode_a_vault_rqs'] as Record<string, unknown>[] | undefined) ?? [];
  for (const entry of rqs) {
    const rqId = String((entry['rq'] as Record<string, unknown> | undefined)?.['id'] ?? '');
    const set = out.get(rqId);
    if (!set) continue;
    for (const cov of (entry['paper_coverage'] as Record<string, unknown>[] | undefined) ?? []) {
      if (cov['source_id']) set.add(String(cov['source_id']));
    }
    for (const aid of (entry['answering_items'] as unknown[] | undefined) ?? []) {
      const aset = out.get(String(aid));
      if (aset) addAll(set, aset);
    }
  }
  return out;
}

export function formatQuestionType(t: string): string {
  return t.replace(/_/g, ' ') || 'question';
}

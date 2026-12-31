import { capitalize, type CustomClaimType, isSynthesizedItem, kindLabel } from '../../core/ui-utils';

export interface QueueCollection {
  id: string;
  name: string;
  path: string;
}

export const CLAIM_KIND_ORDER = [
  'finding',
  'cited',
  'synthesized',
  'model:explanation',
  'model:process',
  'model',
] as const;

export const RECENT_EXTRA_KINDS = [
  'aims',
  'passages',
  'profiles',
  'rq_coverage',
] as const;

export type DeskSectionKey =
  | 'todos'
  | 'claims'
  | 'proposals'
  | 'coding'
  | 'comparisons'
  | 'syntheses'
  | 'recent'
  | 'jobs';

const DESK_COLLAPSED_STORAGE_KEY = 'litkit-desk-collapsed';
const VALID_DESK_SECTION_KEYS = new Set<string>([
  'todos',
  'claims',
  'proposals',
  'coding',
  'comparisons',
  'syntheses',
  'recent',
  'jobs',
]);

export function claimKindKeyLabel(
  key: string,
  customTypes: ReadonlyArray<CustomClaimType> = [],
): string {
  if (key === 'finding') return 'Finding';
  if (key === 'cited') return 'Cited claim';
  if (key === 'synthesized') return 'Synthesized finding';
  if (key.startsWith('synthesized:')) {
    const sub = key.slice('synthesized:'.length);
    if (sub === 'question') return 'Synthesized open question';
    if (sub === 'cited') return 'Synthesized cited claim';
    if (sub === 'model:explanation') return 'Synthesized explanation';
    if (sub === 'model:process') return 'Synthesized process';
    if (sub === 'model') return 'Synthesized explanation or process';
    const raw = kindLabel({ kind: 'synthesized', claim_type: sub, synthesized: true }, customTypes);
    return capitalize(raw || sub);
  }
  if (key === 'model:explanation') return 'Explanation';
  if (key === 'model:process') return 'Process';
  if (key === 'model') return 'Explanation or process';
  if (key.startsWith('custom:')) {
    const slug = key.slice(7);
    const raw = kindLabel({ claim_type: slug }, customTypes);
    return capitalize(raw || slug);
  }
  return capitalize(kindLabel({ kind: key }, customTypes) || key);
}

export function formatClaimKindCount(
  key: string,
  count: number,
  customTypes: ReadonlyArray<CustomClaimType> = [],
): string {
  const plural = count !== 1;
  switch (key) {
    case 'finding': return `${count} ${plural ? 'findings' : 'finding'}`;
    case 'cited': return `${count} ${plural ? 'cited claims' : 'cited claim'}`;
    case 'synthesized': return `${count} ${plural ? 'synthesized findings' : 'synthesized finding'}`;
    case 'model:explanation': return `${count} ${plural ? 'explanations' : 'explanation'}`;
    case 'model:process': return `${count} ${plural ? 'processes' : 'process'}`;
    case 'model': return `${count} ${plural ? 'explanations or processes' : 'explanation or process'}`;
    default: {
      if (key.startsWith('synthesized:')) {
        const sub = key.slice('synthesized:'.length);
        if (sub === 'question') return `${count} ${plural ? 'synthesized open questions' : 'synthesized open question'}`;
        if (sub === 'cited') return `${count} ${plural ? 'synthesized cited claims' : 'synthesized cited claim'}`;
        if (sub === 'model:explanation') return `${count} ${plural ? 'synthesized explanations' : 'synthesized explanation'}`;
        if (sub === 'model:process') return `${count} ${plural ? 'synthesized processes' : 'synthesized process'}`;
        if (sub === 'model') return `${count} ${plural ? 'synthesized explanations or processes' : 'synthesized explanation or process'}`;
        const lbl = kindLabel({ kind: 'synthesized', claim_type: sub, synthesized: true }, customTypes) || sub;
        return `${count} ${lbl}`;
      }
      if (key.startsWith('custom:')) {
        const slug = key.slice(7);
        const lbl = kindLabel({ claim_type: slug }, customTypes) || slug;
        return `${count} ${lbl}`;
      }
      const lbl = kindLabel({ kind: key }, customTypes) || key;
      return `${count} ${lbl}`;
    }
  }
}

export function sortClaimKindKeys(keys: Iterable<string>): string[] {
  const order = new Map<string, number>(CLAIM_KIND_ORDER.map((k, idx) => [k, idx]));
  return Array.from(new Set(keys)).sort((a, b) => {
    const ia = order.get(a);
    const ib = order.get(b);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return a.localeCompare(b);
  });
}

export function extractKindCounts(row: Record<string, unknown>): Record<string, number> {
  const raw = row['kind_counts'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = Number(v ?? 0);
    if (k && Number.isFinite(n) && n > 0) out[k] = n;
  }
  return out;
}

export function extractItemIdsByKind(row: Record<string, unknown>): Record<string, string[]> {
  const raw = row['item_ids_by_kind'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !Array.isArray(v)) continue;
    const ids = v.map((x) => String(x ?? '').trim()).filter(Boolean);
    if (ids.length > 0) out[k] = ids;
  }
  return out;
}

export function extractCollectionIds(row: Record<string, unknown>): string[] {
  const raw = row['collection_ids'];
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => String(x ?? '').trim()).filter(Boolean);
}

export function readDeskCollapsed(): Set<DeskSectionKey> {
  try {
    const raw = localStorage.getItem(DESK_COLLAPSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const out = new Set<DeskSectionKey>();
    for (const entry of parsed) {
      if (typeof entry === 'string' && VALID_DESK_SECTION_KEYS.has(entry)) {
        out.add(entry as DeskSectionKey);
      }
    }
    return out;
  } catch {
    return new Set();
  }
}

export function writeDeskCollapsed(keys: Set<DeskSectionKey>): void {
  try {
    localStorage.setItem(DESK_COLLAPSED_STORAGE_KEY, JSON.stringify(Array.from(keys)));
  } catch {
    // Ignore storage errors
  }
}

export function sumCodingPending(list: ReadonlyArray<Record<string, unknown>>): number {
  return list.reduce(
    (sum, cb) => sum + Number(cb['pending_codes'] ?? 0) + Number(cb['pending_assignments'] ?? 0),
    0,
  );
}

export function sumComparisonPending(list: ReadonlyArray<Record<string, unknown>>): number {
  return list.reduce((sum, c) => {
    const total = Number(c['total']);
    if (Number.isFinite(total) && total > 0) return sum + total;
    return sum + Number(c['unchecked'] ?? 0) + Number(c['expired'] ?? 0);
  }, 0);
}

export function codingCheckSummary(cb: Record<string, unknown>): string {
  const codes = Number(cb['pending_codes'] ?? 0);
  const assignments = Number(cb['pending_assignments'] ?? 0);
  const sources = Number(cb['source_count'] ?? 0);
  return [
    codes > 0 && `${codes} proposed ${codes === 1 ? 'code' : 'codes'}`,
    assignments > 0 && `${assignments} coded ${assignments === 1 ? 'passage' : 'passages'}`,
    sources > 0 && `${sources} ${sources === 1 ? 'source' : 'sources'}`,
  ].filter(Boolean).join(' · ');
}

export function comparisonCheckSummary(c: Record<string, unknown>): string {
  const unchecked = Number(c['unchecked'] ?? 0);
  const expired = Number(c['expired'] ?? 0);
  return [
    unchecked > 0 && `${unchecked} unchecked`,
    expired > 0 && `${expired} changed since the check`,
  ].filter(Boolean).join(' · ');
}

export function synthesisKindKey(s: Record<string, unknown>): string {
  const ct = String(s['claim_type'] ?? '').trim().toLowerCase();
  const kind = String(s['kind'] ?? '').trim();
  const isSynth = isSynthesizedItem(s);
  if (isSynth) {
    if (kind === 'synthesized' || kind === 'finding') return ct ? `synthesized:${ct}` : 'synthesized';
    if (kind === 'model') {
      const mt = String(s['model_type'] ?? '').trim().toLowerCase();
      if (mt === 'explanation' || mt === 'process') return `synthesized:model:${mt}`;
      return 'synthesized:model';
    }
    return `synthesized:${kind}`;
  }
  if (ct) return `custom:${ct}`;
  if (kind === 'model') {
    const mt = String(s['model_type'] ?? '').trim().toLowerCase();
    if (mt === 'explanation' || mt === 'process') return `model:${mt}`;
    return 'model';
  }
  return kind;
}

export function synthesisSupportText(s: Record<string, unknown>): string {
  const count = Number(s['support_count'] ?? 0);
  if (count <= 0) return '';
  return `based on ${count} ${count === 1 ? 'claim' : 'claims'}`;
}

export function recentItemIds(r: Record<string, unknown>): string[] {
  const raw = r['item_ids'];
  return Array.isArray(raw) ? raw.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
}

export function recentRowKindCounts(r: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  const kc = extractKindCounts(r);
  if (Object.keys(kc).length > 0) {
    Object.assign(out, kc);
  } else {
    const f = Number(r['findings'] ?? 0);
    const c = Number(r['claims'] ?? 0);
    if (f > 0) out['finding'] = f;
    if (c > 0) out['other_claim'] = c;
  }
  for (const k of RECENT_EXTRA_KINDS) {
    const n = Number(r[k] ?? 0);
    if (n > 0) out[k] = n;
  }
  return out;
}

export function recentKindKeyLabel(
  key: string,
  customTypes: ReadonlyArray<CustomClaimType> = [],
): string {
  switch (key) {
    case 'aims': return 'Aim';
    case 'passages': return 'Passage';
    case 'profiles': return 'Profile field';
    case 'rq_coverage': return 'RQ assessment';
    case 'other_claim': return 'Other claim';
    default: return claimKindKeyLabel(key, customTypes);
  }
}

export function hasRecentClaims(r: Record<string, unknown>): boolean {
  return (
    Number(r['findings'] ?? 0) + Number(r['claims'] ?? 0) > 0 ||
    Object.keys(extractKindCounts(r)).length > 0 ||
    recentItemIds(r).length > 0
  );
}

export function readingCounts(
  r: Record<string, unknown>,
  customTypes: ReadonlyArray<CustomClaimType> = [],
): string {
  const parts: string[] = [];
  const aims = Number(r['aims'] ?? 0);
  if (aims > 0) parts.push(`${aims} ${aims === 1 ? 'aim' : 'aims'}`);

  const kc = extractKindCounts(r);
  const kcKeys = sortClaimKindKeys(Object.keys(kc));
  if (kcKeys.length > 0) {
    for (const k of kcKeys) {
      parts.push(formatClaimKindCount(k, kc[k], customTypes));
    }
  } else {
    const findings = Number(r['findings'] ?? 0);
    const claims = Number(r['claims'] ?? 0);
    if (findings > 0) parts.push(`${findings} ${findings === 1 ? 'finding' : 'findings'}`);
    if (claims > 0) parts.push(`${claims} ${claims === 1 ? 'other claim' : 'other claims'}`);
  }

  for (const [key, word] of [
    ['passages', 'passage'],
    ['profiles', 'profile field'],
    ['rq_coverage', 'RQ assessment'],
  ] as const) {
    const n = Number(r[key] ?? 0);
    if (n > 0) parts.push(`${n} ${word}${n === 1 ? '' : 's'}`);
  }
  return parts.join(', ');
}

export function formatFilteredBadge(filtered: number, total: number, isKindFiltered: boolean): string | number {
  if (isKindFiltered && filtered !== total) return `${filtered}/${total}`;
  return filtered;
}

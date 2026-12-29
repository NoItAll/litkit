import { type CustomClaimType, formatClaimTypeSlug } from '../../core/ui-utils';

export interface DendrogramNode {
  id: string;
  label: string;
  description: string;
  parent_id: string | null;
  level: number;
  owner: 'human' | 'agent';
  origin_actor: string;
  origin_model: string | null;
  item_ids: string[];
}

export interface SeedItem {
  id: string;
  text: string;
  kind: string;
  claim_type: string;
  source_id: string | null;
  source_title: string;
  year: number | null;
  quote_id: string | null;
}

export interface DendrogramTree {
  version: number;
  item_type: string;
  seed_ids: string[];
  nodes: DendrogramNode[];
  dropped_ids: string[];
}

export interface ClusterDetail {
  id: string;
  slug: string;
  title: string;
  kind: string;
  item_type: string;
  updated_at: string;
  tree: DendrogramTree;
  ungrouped_ids: string[];
  seed_items: Record<string, SeedItem>;
  dropped: string[];
}

export interface DendrogramSuggestion {
  label: string;
  description: string;
  rationale: string;
  child_node_ids: string[];
  item_ids: string[];
  selected: boolean;
}

export interface ItemTypeOption {
  value: string;
  label: string;
  group: 'claims' | 'other';
}

export interface FixedPopoverPos {
  top: number | null;
  bottom: number | null;
  left: number;
  width: number;
}

const BUILTIN_TYPE_LABELS: Readonly<Record<string, string>> = {
  finding: 'Findings',
  cited: 'Cited claims',
  synthesized: 'Syntheses',
  'model:explanation': 'Explanations',
  'model:process': 'Processes',
  question: 'Research Questions',
  future_work_questions: 'Future Work & Open Questions',
  claims: 'Claims',
  quotes: 'Quotes',
  rqs: 'Research Questions',
};

export function itemTypeLabel(
  itemType: string,
  customTypes?: ReadonlyArray<CustomClaimType>,
): string {
  const clean = (itemType || '').trim();
  if (!clean) return 'Claims';
  if (clean in BUILTIN_TYPE_LABELS) return BUILTIN_TYPE_LABELS[clean];
  if (clean.startsWith('custom:')) {
    return formatClaimTypeSlug(clean.slice(7), customTypes) || clean.slice(7);
  }
  return formatClaimTypeSlug(clean, customTypes) || clean;
}

export function buildSeedScope(
  reviewIds: ReadonlySet<string>,
  collectionNames: ReadonlySet<string>,
  sourceIds: ReadonlySet<string>,
): { reviews?: string[]; collections?: string[]; sources?: string[] } | null {
  const scope: { reviews?: string[]; collections?: string[]; sources?: string[] } = {};
  if (reviewIds.size > 0) scope.reviews = Array.from(reviewIds);
  if (collectionNames.size > 0) scope.collections = Array.from(collectionNames);
  if (sourceIds.size > 0) scope.sources = Array.from(sourceIds);
  return Object.keys(scope).length > 0 ? scope : null;
}

export function computeNodeDescendantIds(
  nodes: readonly DendrogramNode[],
  rootId: string,
): Set<string> {
  const childrenMap = new Map<string, string[]>();
  for (const n of nodes) {
    if (n.parent_id) {
      const list = childrenMap.get(n.parent_id);
      if (list) list.push(n.id);
      else childrenMap.set(n.parent_id, [n.id]);
    }
  }
  const seen = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const ch of childrenMap.get(cur) ?? []) {
      if (!seen.has(ch)) stack.push(ch);
    }
  }
  return seen;
}

export function mapRawSeedItems(rawItems: readonly Record<string, unknown>[]): SeedItem[] {
  return rawItems.map((r) => ({
    id: String(r['id'] ?? ''),
    text: String(r['text'] ?? ''),
    kind: String(r['kind'] ?? 'item'),
    claim_type: String(r['claim_type'] ?? ''),
    source_id: r['source_id'] ? String(r['source_id']) : null,
    source_title: String(r['source_title'] ?? ''),
    year: typeof r['year'] === 'number' ? r['year'] : null,
    quote_id: r['quote_id'] ? String(r['quote_id']) : null,
  }));
}

export function normalizeClusterDetail(raw: Record<string, unknown>): ClusterDetail {
  const rawTree = (raw['tree'] as Record<string, unknown> | undefined) ?? {};
  const rawNodes = Array.isArray(rawTree['nodes']) ? (rawTree['nodes'] as Record<string, unknown>[]) : [];
  const nodes: DendrogramNode[] = rawNodes.map((n) => ({
    id: String(n['id'] ?? ''),
    label: String(n['label'] ?? 'Untitled'),
    description: String(n['description'] ?? ''),
    parent_id: n['parent_id'] ? String(n['parent_id']) : null,
    level: Number(n['level'] ?? 1) || 1,
    owner: String(n['owner'] ?? 'agent') === 'human' ? 'human' : 'agent',
    origin_actor: String(n['origin_actor'] ?? n['owner'] ?? 'agent'),
    origin_model: n['origin_model'] ? String(n['origin_model']) : null,
    item_ids: Array.isArray(n['item_ids']) ? (n['item_ids'] as unknown[]).map(String) : [],
  }));
  const seedIds = Array.isArray(rawTree['seed_ids'])
    ? (rawTree['seed_ids'] as unknown[]).map(String)
    : [];
  const droppedIds = Array.isArray(rawTree['dropped_ids'])
    ? (rawTree['dropped_ids'] as unknown[]).map(String)
    : Array.isArray(raw['dropped'])
      ? (raw['dropped'] as unknown[]).map(String)
      : [];
  const rawSeedItems = (raw['seed_items'] as Record<string, Record<string, unknown>> | undefined) ?? {};
  const seedItems: Record<string, SeedItem> = {};
  for (const [k, v] of Object.entries(rawSeedItems)) {
    if (!v || typeof v !== 'object') continue;
    seedItems[k] = {
      id: String(v['id'] ?? k),
      text: String(v['text'] ?? ''),
      kind: String(v['kind'] ?? 'item'),
      claim_type: String(v['claim_type'] ?? ''),
      source_id: v['source_id'] ? String(v['source_id']) : null,
      source_title: String(v['source_title'] ?? ''),
      year: typeof v['year'] === 'number' ? v['year'] : null,
      quote_id: v['quote_id'] ? String(v['quote_id']) : null,
    };
  }
  const ungroupedIds = Array.isArray(raw['ungrouped_ids'])
    ? (raw['ungrouped_ids'] as unknown[]).map(String)
    : [];
  const itemType = String(raw['item_type'] ?? rawTree['item_type'] ?? raw['kind'] ?? 'finding');
  return {
    id: String(raw['id'] ?? ''),
    slug: String(raw['slug'] ?? ''),
    title: String(raw['title'] ?? raw['slug'] ?? 'Untitled dendrogram'),
    kind: String(raw['kind'] ?? 'claims'),
    item_type: itemType,
    updated_at: String(raw['updated_at'] ?? ''),
    tree: {
      version: Number(rawTree['version'] ?? 2) || 2,
      item_type: itemType,
      seed_ids: seedIds,
      nodes,
      dropped_ids: droppedIds,
    },
    ungrouped_ids: ungroupedIds,
    seed_items: seedItems,
    dropped: droppedIds,
  };
}

export function formatClusterListCounts(c: Record<string, unknown>): string {
  const rawTree = c['tree_json'];
  if (typeof rawTree === 'string' && rawTree.trim()) {
    try {
      const parsed = JSON.parse(rawTree) as Record<string, unknown>;
      if (parsed['version'] === 2 && Array.isArray(parsed['nodes'])) {
        const nodes = parsed['nodes'].length;
        const seeds = Array.isArray(parsed['seed_ids']) ? parsed['seed_ids'].length : 0;
        return `${nodes} node${nodes === 1 ? '' : 's'} · ${seeds} seed${seeds === 1 ? '' : 's'}`;
      }
    } catch {
      // ignore invalid json
    }
  }
  const rawGroups = c['groups_json'];
  if (typeof rawGroups === 'string' && rawGroups.trim()) {
    try {
      const groups = JSON.parse(rawGroups) as unknown;
      if (Array.isArray(groups)) {
        const seenSeeds = new Set<string>();
        for (const g of groups) {
          if (!g || typeof g !== 'object') continue;
          const rec = g as Record<string, unknown>;
          if (Array.isArray(rec['labels'])) {
            for (const lbl of rec['labels'] as Record<string, unknown>[]) {
              if (lbl && Array.isArray(lbl['items'])) {
                for (const iid of lbl['items']) seenSeeds.add(String(iid));
              }
            }
          }
          if (Array.isArray(rec['items'])) {
            for (const iid of rec['items']) seenSeeds.add(String(iid));
          }
        }
        const rawDropped = c['dropped_json'];
        if (typeof rawDropped === 'string' && rawDropped.trim()) {
          try {
            const dropped = JSON.parse(rawDropped) as unknown;
            if (Array.isArray(dropped)) {
              for (const iid of dropped) seenSeeds.add(String(iid));
            }
          } catch {
            // ignore invalid dropped_json
          }
        }
        const nodes = groups.length;
        const seeds = seenSeeds.size;
        return `${nodes} node${nodes === 1 ? '' : 's'} · ${seeds} seed${seeds === 1 ? '' : 's'}`;
      }
    } catch {
      // ignore invalid json
    }
  }
  return String(c['slug'] ?? '');
}

export function computeFixedPopoverPos(
  btn: HTMLElement | null,
  align: 'left' | 'right',
): FixedPopoverPos {
  if (typeof window === 'undefined' || !btn || typeof btn.getBoundingClientRect !== 'function') {
    return { top: 80, bottom: null, left: 16, width: 360 };
  }
  const rect = btn.getBoundingClientRect();
  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  const margin = 12;
  const popW = Math.min(360, vw - margin * 2);
  const desiredLeft = align === 'right' ? rect.right - popW : rect.left;
  const left = Math.max(margin, Math.min(desiredLeft, vw - popW - margin));
  const flipAbove = vh - rect.bottom < 250 && rect.top > 250;
  if (flipAbove) {
    return { top: null, bottom: Math.max(margin, vh - rect.top + 4), left, width: popW };
  }
  return { top: Math.max(margin, rect.bottom + 4), bottom: null, left, width: popW };
}

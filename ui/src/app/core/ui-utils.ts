/**
 * Shared pure UI utility helpers.
 */

export function extractError(err: unknown, fallback = 'Request failed'): string {
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    if (obj['error']) return String(obj['error']);
    if (Array.isArray(obj['detail']) && obj['detail'].length > 0) {
      const first = obj['detail'][0] as Record<string, unknown> | undefined;
      if (first?.['msg']) return String(first['msg']);
    } else if (typeof obj['detail'] === 'string' && obj['detail']) {
      return obj['detail'];
    }
    if (err instanceof Error && err.message) return err.message;
  }
  return fallback;
}

export function slugify(input: string, maxLen = 64): string {
  return (input || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, Math.max(0, maxLen))
    .replace(/-+$/, '');
}

export function expandCollectionDescendants(
  collections: Record<string, unknown>[],
): Map<string, Set<string>> {
  const byId = new Map<string, Record<string, unknown>>();
  const children = new Map<string, string[]>();

  for (const c of collections) {
    const id = String(c['id'] ?? '');
    if (!id) continue;
    byId.set(id, c);
    const pid = c['parent_id'] ? String(c['parent_id']) : '';
    if (pid) {
      let list = children.get(pid);
      if (!list) {
        list = [];
        children.set(pid, list);
      }
      list.push(id);
    }
  }

  const out = new Map<string, Set<string>>();
  for (const c of collections) {
    const id = String(c['id'] ?? '');
    const name = String(c['name'] ?? '');
    if (!name) continue;
    let names = out.get(name);
    if (!names) {
      names = new Set<string>();
      out.set(name, names);
    }
    names.add(name);
    if (!id) continue;
    const visited = new Set<string>();
    const stack = [id];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const row = byId.get(cur);
      const rName = row ? String(row['name'] ?? '') : '';
      if (rName) names.add(rName);
      for (const ch of children.get(cur) ?? []) {
        if (!visited.has(ch)) stack.push(ch);
      }
    }
  }
  return out;
}

/** What a claim is called on screen. The stored kind `model` is an explanation or a process. */
/** Record ids a text cites, each once, in order of appearance. */
export function citedItems(text: string): string[] {
  return [...new Set(text.match(/\b(?:fn|fa|sf|mo|rq)-[0-9a-f]{6,}\b/g) ?? [])];
}

export function kindLabel(item: Record<string, unknown>): string {
  const kind = String(item['kind'] ?? '');
  if (kind === 'model') return { explanation: 'explanation', process: 'process' }[String(item['model_type'])] ?? 'explanation or process';
  return { cited: 'cited claim', synthesized: 'synthesis' }[kind] ?? kind;
}

export function shortModelName(id: string): string {
  const s = (id || '').trim();
  const idx = s.lastIndexOf('/');
  return idx >= 0 ? s.slice(idx + 1) : s;
}

export const CHECK_STATE_GLYPHS: Readonly<Record<string, string>> = {
  unchecked: '○',
  objection: '⚠',
  checked: '✓',
  rejected: '✗',
  expired: '↻',
};

export function checkStateGlyph(state: string | null | undefined, fallback = '○'): string {
  return (state ? CHECK_STATE_GLYPHS[state] : undefined) ?? fallback;
}

export function asRecord(
  v: unknown,
  opts?: { allowArray?: boolean },
): Record<string, unknown> | null {
  if (!v || typeof v !== 'object') return null;
  if (!opts?.allowArray && Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

export function asStringList(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : [];
}

export function truncateText(
  s: string,
  max: number,
  opts?: { trim?: boolean; collapseWhitespace?: boolean; trimEnd?: boolean },
): string {
  let t = s;
  if (opts?.collapseWhitespace) t = t.replace(/\s+/g, ' ').trim();
  else if (opts?.trim) t = t.trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max - 1);
  return `${opts?.trimEnd ? head.trimEnd() : head}…`;
}

export function parseAuthors(raw: unknown, opts?: { arrayOnly?: boolean }): string[] {
  if (Array.isArray(raw)) return raw.map((a) => String(a ?? '').trim()).filter(Boolean);
  if (!opts?.arrayOnly && typeof raw === 'string' && raw.trim()) {
    return raw.split(/;\s*|\n+/).map((a) => a.trim()).filter(Boolean);
  }
  return [];
}

export function formatAuthorsShort(
  raw: unknown,
  opts?: { maxBeforeEtAl?: number; pairSep?: string; arrayOnly?: boolean },
): string {
  const list = parseAuthors(raw, opts);
  if (list.length === 0) return '';
  const max = opts?.maxBeforeEtAl ?? 2;
  if (list.length > max) return `${list[0]} et al.`;
  if (list.length === 2 && opts?.pairSep !== undefined) return `${list[0]}${opts.pairSep}${list[1]}`;
  return list.join(', ');
}

export const PROFILE_FIELD_OPTIONS: readonly { key: string; label: string }[] = [
  { key: 'population', label: 'Population' },
  { key: 'intervention', label: 'Intervention' },
  { key: 'comparison', label: 'Comparison' },
  { key: 'outcome', label: 'Outcome' },
  { key: 'time', label: 'Time' },
  { key: 'setting', label: 'Setting' },
  { key: 'design', label: 'Design' },
];

export const PROFILE_FIELD_ORDER: readonly string[] = PROFILE_FIELD_OPTIONS.map((f) => f.key);

export const PROFILE_FIELD_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  PROFILE_FIELD_OPTIONS.map((f) => [f.key, f.label]),
);

export function labelProfileField(key: string): string {
  return PROFILE_FIELD_LABELS[key] ?? (key ? key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' ') : key);
}

export const READER_SPLIT_MIN_PCT = 25;
export const READER_SPLIT_MAX_PCT = 85;

export function clampSplitPct(pct: number, fallback = 60): number {
  if (!Number.isFinite(pct)) return fallback;
  return Math.round(Math.max(READER_SPLIT_MIN_PCT, Math.min(READER_SPLIT_MAX_PCT, pct)) * 10) / 10;
}

export function readSplitPct(storageKey: string, fallback: number): number {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(storageKey);
    if (raw === null || raw === '') return fallback;
    return clampSplitPct(Number(raw), fallback);
  } catch {
    return fallback;
  }
}

export function writeSplitPct(storageKey: string, pct: number): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(storageKey, String(clampSplitPct(pct)));
  } catch {
    // Ignore storage quota / privacy-mode errors
  }
}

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

export interface CustomClaimType {
  slug: string;
  label: string;
  description: string;
}

export const BUILTIN_CLAIM_TYPES: ReadonlyArray<{ slug: string; label: string }> = [
  { slug: 'future-work', label: 'Future work' },
  { slug: 'limitation', label: 'Limitation' },
  { slug: 'assumption', label: 'Assumption' },
  { slug: 'definition', label: 'Definition' },
];

export const BUILTIN_CLAIM_TYPE_SLUGS: ReadonlySet<string> = new Set(BUILTIN_CLAIM_TYPES.map((t) => t.slug));

export function isSynthesizedItem(item: Record<string, unknown>): boolean {
  return Boolean(item['synthesized']) || String(item['kind'] ?? '') === 'synthesized';
}

export function slugifyClaimType(label: string): string {
  return (label || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

export function formatClaimTypeSlug(
  slug: string,
  customTypes?: ReadonlyArray<CustomClaimType>,
): string {
  const clean = (slug || '').trim().toLowerCase();
  if (!clean) return '';
  const builtin = BUILTIN_CLAIM_TYPES.find((t) => t.slug === clean);
  if (builtin) return builtin.label;
  const match = customTypes?.find((t) => t.slug === clean);
  if (match?.label) return match.label;
  return clean.replace(/-/g, ' ');
}

export function baseKindLabel(
  item: Record<string, unknown>,
  customTypes?: ReadonlyArray<CustomClaimType>,
): string {
  const ct = String(item['claim_type'] ?? '').trim().toLowerCase();
  if (ct) {
    const builtin = BUILTIN_CLAIM_TYPES.find((t) => t.slug === ct);
    if (builtin) return builtin.label.toLowerCase();
    return formatClaimTypeSlug(ct, customTypes);
  }
  const kind = String(item['kind'] ?? '');
  if (kind === 'model') return { explanation: 'explanation', process: 'process' }[String(item['model_type'])] ?? 'explanation or process';
  if (kind === 'synthesized') return 'finding';
  if (kind === 'cited') return 'cited claim';
  if (kind === 'question') return 'open question';
  return kind;
}

export function kindLabel(
  item: Record<string, unknown>,
  customTypes?: ReadonlyArray<CustomClaimType>,
): string {
  const base = baseKindLabel(item, customTypes);
  if (isSynthesizedItem(item)) return base ? `synthesized ${base}` : 'synthesized';
  return base;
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

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const plat = nav.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
  return /mac|iphone|ipad|ipod/i.test(plat);
}

export function capitalize(s: string): string {
  const str = String(s ?? '');
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : '';
}

export function downloadTextFile(
  filename: string,
  content: string,
  mime = 'text/plain;charset=utf-8',
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return;
  }
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function csvEscapeCell(val: unknown): string {
  const raw = val === null || val === undefined ? '' : String(val);
  const needsQuote = /[",\r\n]/.test(raw);
  return needsQuote ? `"${raw.replace(/"/g, '""')}"` : raw;
}

export function scrollIntoViewRespectingMotion(
  el: Element | null | undefined,
  opts: ScrollIntoViewOptions = { block: 'nearest' },
): void {
  if (!el || typeof el.scrollIntoView !== 'function') return;
  let reduced = false;
  try {
    reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    reduced = false;
  }
  el.scrollIntoView({
    ...opts,
    behavior: reduced ? 'auto' : (opts.behavior ?? 'smooth'),
  });
}

export interface AsyncActionToast {
  show(message: string, kind?: 'info' | 'success' | 'error'): void;
}

export interface AsyncActionBusy {
  set(value: boolean): void;
}

export interface AsyncActionOptions<T = unknown> {
  toast?: AsyncActionToast;
  busy?: AsyncActionBusy;
  task: () => Promise<T>;
  okMsg?: string | ((result: T) => string | null | undefined);
  okKind?: 'info' | 'success';
  errMsg?: string;
  onSuccess?: (result: T) => void | Promise<void>;
}

/**
 * Runs an async UI mutation with optional busy-signal guard, toast feedback, and unified error extraction.
 * If `task()` resolves to an openapi-fetch response with a truthy `error`, it is treated as a failure.
 */
export async function runAsyncAction<T>(opts: AsyncActionOptions<T>): Promise<T | null> {
  opts.busy?.set(true);
  try {
    const res = await opts.task();
    if (res && typeof res === 'object' && 'error' in res && (res as Record<string, unknown>)['error']) {
      opts.toast?.show(extractError((res as Record<string, unknown>)['error'], opts.errMsg ?? 'Request failed'), 'error');
      return null;
    }
    if (opts.onSuccess) {
      await opts.onSuccess(res);
    }
    if (opts.okMsg !== undefined) {
      const msg = typeof opts.okMsg === 'function' ? opts.okMsg(res) : opts.okMsg;
      if (msg) opts.toast?.show(msg, opts.okKind ?? 'success');
    }
    return res;
  } catch (e) {
    opts.toast?.show(extractError(e, opts.errMsg ?? 'Request failed'), 'error');
    return null;
  } finally {
    opts.busy?.set(false);
  }
}

export const runMutation = runAsyncAction;

export interface ViewportPopoverRect {
  top: number | null;
  bottom: number | null;
  left: number;
  width: number;
}

/**
 * Compute viewport-clamped `position: fixed` coordinates anchored to `trigger`.
 * Flips above the trigger when vertical space below is smaller than `minBelowSpace`.
 */
export function computeViewportPopoverPos(
  trigger: HTMLElement | null,
  opts: {
    width: number;
    minBelowSpace?: number;
    align?: 'left' | 'right';
    margin?: number;
    gap?: number;
    anchorBottomOnFlip?: boolean;
    flipHeight?: number;
  },
): ViewportPopoverRect {
  const margin = opts.margin ?? 12;
  const gap = opts.gap ?? 4;
  if (typeof window === 'undefined' || !trigger || typeof trigger.getBoundingClientRect !== 'function') {
    return { top: 80, bottom: null, left: 16, width: opts.width };
  }
  const rect = trigger.getBoundingClientRect();
  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  const width = Math.min(opts.width, vw - margin * 2);
  const desiredLeft = opts.align === 'right' ? rect.right - width : rect.left;
  const left = Math.max(margin, Math.min(desiredLeft, vw - width - margin));
  const minBelow = opts.minBelowSpace ?? 180;
  const spaceBelow = vh - rect.bottom - margin;
  if (opts.anchorBottomOnFlip) {
    if (vh - rect.bottom < minBelow && rect.top > minBelow) {
      return { top: null, bottom: Math.max(margin, vh - rect.top + gap), left, width };
    }
    return { top: Math.max(margin, rect.bottom + gap), bottom: null, left, width };
  }
  const flipH = opts.flipHeight ?? minBelow;
  const top =
    spaceBelow >= minBelow
      ? Math.min(vh - minBelow - margin, rect.bottom + gap)
      : Math.max(margin, rect.top - Math.min(flipH, rect.top - margin) - gap);
  return { top, bottom: null, left, width };
}

const bodyScrollLocks = new WeakMap<CSSStyleDeclaration, { count: number; prev: string }>();

/**
 * Ref-counted document.body scroll lock for fullscreen overlays.
 * Returns an idempotent unlock callback that restores the prior `overflow` once all locks release.
 */
export function lockBodyScroll(): () => void {
  const style = typeof document !== 'undefined' ? document.body?.style : undefined;
  if (!style) return () => {};
  const entry = bodyScrollLocks.get(style);
  if (entry) {
    entry.count += 1;
  } else {
    bodyScrollLocks.set(style, { count: 1, prev: style.overflow });
    style.overflow = 'hidden';
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = bodyScrollLocks.get(style);
    if (!cur) return;
    cur.count -= 1;
    if (cur.count <= 0) {
      style.overflow = cur.prev;
      bodyScrollLocks.delete(style);
    }
  };
}

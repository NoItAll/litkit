import { parseTimestamp } from './date-format';

export type UploadDatePreset = 'all' | 'today' | '7d' | '30d' | 'custom';
export type CollectionSortBy = 'default' | 'uploaded_desc' | 'uploaded_asc' | 'year_desc' | 'title';

export interface UploadDateFilter {
  preset: UploadDatePreset;
  fromDate: string;
  toDate: string;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Local calendar date key YYYY-MM-DD (matches `<input type="date">` values). */
export function toLocalDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function shiftLocalDays(base: Date, deltaDays: number): Date {
  const copy = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  copy.setDate(copy.getDate() + deltaDays);
  return copy;
}

export function isUploadDateFilterActive(filter: UploadDateFilter): boolean {
  if (filter.preset === 'today' || filter.preset === '7d' || filter.preset === '30d') return true;
  if (filter.preset === 'custom') return Boolean(filter.fromDate.trim() || filter.toDate.trim());
  return false;
}

export function matchesUploadDateFilter(
  createdAt: unknown,
  filter: UploadDateFilter,
  now: Date = new Date(),
): boolean {
  if (!isUploadDateFilterActive(filter)) return true;
  if (typeof createdAt !== 'string' && typeof createdAt !== 'number' && !(createdAt instanceof Date)) {
    return false;
  }
  const d = parseTimestamp(createdAt);
  if (!d) return false;
  const key = toLocalDateKey(d);
  const todayKey = toLocalDateKey(now);

  if (filter.preset === 'today') {
    return key === todayKey;
  }
  if (filter.preset === '7d') {
    const cutoff = toLocalDateKey(shiftLocalDays(now, -6));
    return key >= cutoff && key <= todayKey;
  }
  if (filter.preset === '30d') {
    const cutoff = toLocalDateKey(shiftLocalDays(now, -29));
    return key >= cutoff && key <= todayKey;
  }
  const from = filter.fromDate.trim();
  const to = filter.toDate.trim();
  if (from && key < from) return false;
  if (to && key > to) return false;
  return true;
}

function timestampMs(v: unknown): number | null {
  if (typeof v !== 'string' && typeof v !== 'number' && !(v instanceof Date)) return null;
  const d = parseTimestamp(v);
  return d ? d.getTime() : null;
}

function titleKey(src: Record<string, unknown>): string {
  return String(src['title'] ?? '').trim().toLowerCase();
}

export function sortCollectionSources<T extends Record<string, unknown>>(
  sources: ReadonlyArray<T>,
  sortBy: CollectionSortBy,
): T[] {
  const out = [...sources];
  if (sortBy === 'default') return out;
  if (sortBy === 'title') {
    out.sort((a, b) => titleKey(a).localeCompare(titleKey(b)));
    return out;
  }
  if (sortBy === 'year_desc') {
    out.sort((a, b) => {
      const ya = Number(a['year']);
      const yb = Number(b['year']);
      const aOk = Number.isFinite(ya) && ya > 0;
      const bOk = Number.isFinite(yb) && yb > 0;
      if (aOk !== bOk) return aOk ? -1 : 1;
      if (aOk && bOk && ya !== yb) return yb - ya;
      return titleKey(a).localeCompare(titleKey(b));
    });
    return out;
  }
  const desc = sortBy === 'uploaded_desc';
  out.sort((a, b) => {
    const ta = timestampMs(a['created_at']);
    const tb = timestampMs(b['created_at']);
    if (ta === null && tb === null) return titleKey(a).localeCompare(titleKey(b));
    if (ta === null) return 1;
    if (tb === null) return -1;
    if (ta !== tb) return desc ? tb - ta : ta - tb;
    return titleKey(a).localeCompare(titleKey(b));
  });
  return out;
}

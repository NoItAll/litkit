import type { ApiService } from './api.service';
import { parseTimestamp } from './date-format';
import type { ToastService } from './toast.service';
import { extractError } from './ui-utils';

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

export interface SuggestCollectionsBatchOptions {
  api: Pick<ApiService, 'client'>;
  toast: Pick<ToastService, 'show'>;
  sourceIds: readonly string[];
  isCancelled: () => boolean;
  isDestroyed?: () => boolean;
  onProgress: (progress: { current: number; total: number } | null) => void;
  onRefreshWorkspace?: () => Promise<void>;
  errorFallback?: string;
}

/**
 * Runs `/api/sources/suggest-collections-batch` sequentially per source with cancellation,
 * per-item error isolation, progress reporting, workspace refresh, and summary toast.
 */
export async function runSuggestCollectionsBatch(opts: SuggestCollectionsBatchOptions): Promise<{
  totalCreated: number;
  processed: number;
  failed: number;
}> {
  const {
    api,
    toast,
    sourceIds,
    isCancelled,
    isDestroyed,
    onProgress,
    onRefreshWorkspace,
    errorFallback = 'Could not suggest collections',
  } = opts;
  let totalCreated = 0;
  let processed = 0;
  let failed = 0;
  let firstErr = '';
  for (let i = 0; i < sourceIds.length; i++) {
    if (isCancelled()) break;
    onProgress({ current: i + 1, total: sourceIds.length });
    try {
      const res = await api.client.POST('/api/sources/suggest-collections-batch', {
        body: { source_ids: [sourceIds[i]] },
      });
      processed += 1;
      if (res.error || !res.data) {
        failed += 1;
        if (!firstErr) firstErr = extractError(res.error, errorFallback);
        continue;
      }
      const d = res.data as Record<string, unknown>;
      totalCreated += (d['created'] as unknown[] | undefined)?.length ?? 0;
    } catch (err) {
      processed += 1;
      failed += 1;
      if (!firstErr) firstErr = extractError(err, errorFallback);
    }
  }
  if (totalCreated > 0 && onRefreshWorkspace) {
    await onRefreshWorkspace();
  }
  if (!isDestroyed?.()) {
    const stoppedNote = isCancelled() ? ` (stopped after ${processed} of ${sourceIds.length})` : '';
    if (failed > 0 && totalCreated === 0) {
      toast.show(`${firstErr || errorFallback}${stoppedNote}`, 'error');
    } else if (totalCreated > 0 && failed > 0) {
      toast.show(`Queued ${totalCreated} collection suggestion(s) on Desk (${failed} failed)${stoppedNote}`, 'info');
    } else if (totalCreated > 0) {
      toast.show(`Queued ${totalCreated} collection suggestion(s) on Desk${stoppedNote}`, 'success');
    } else {
      toast.show(`No new matching collections found${stoppedNote}`, 'info');
    }
  }
  return { totalCreated, processed, failed };
}

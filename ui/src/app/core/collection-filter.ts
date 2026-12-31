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

export interface CollectionJobMeta {
  kind: 'scan_collection' | 'suggest_collections';
  collection_id?: string;
  collection_name?: string;
  total?: number;
}

export interface RunningCollectionJob {
  id: string;
  meta: CollectionJobMeta;
}

export function parseCollectionJobMeta(job: Record<string, unknown>): CollectionJobMeta | null {
  if (String(job['cmd'] ?? '') !== 'assign-collections') return null;
  const tools = job['tools'];
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const first = tools[0];
  if (!first || typeof first !== 'object') return null;
  const rec = first as Record<string, unknown>;
  const kind = String(rec['kind'] ?? '');
  if (kind !== 'scan_collection' && kind !== 'suggest_collections') return null;
  const total = Number(rec['total']);
  return {
    kind,
    collection_id: rec['collection_id'] ? String(rec['collection_id']) : undefined,
    collection_name: rec['collection_name'] ? String(rec['collection_name']) : undefined,
    total: Number.isFinite(total) && total > 0 ? total : undefined,
  };
}

export function findRunningCollectionJob(
  jobs: ReadonlyArray<Record<string, unknown>>,
  kind: 'scan_collection' | 'suggest_collections',
): RunningCollectionJob | null {
  for (const j of jobs) {
    if (String(j['status'] ?? '') !== 'running') continue;
    const meta = parseCollectionJobMeta(j);
    if (meta && meta.kind === kind) {
      const id = String(j['id'] ?? '').trim();
      if (id) return { id, meta };
    }
  }
  return null;
}

export interface StartSuggestCollectionsJobOptions {
  api: Pick<ApiService, 'client'>;
  toast: Pick<ToastService, 'show'>;
  sourceIds: readonly string[];
  isDestroyed?: () => boolean;
  onStarted?: (jobId: string, alreadyRunning: boolean) => void;
  onRefreshJobs?: () => Promise<unknown>;
  errorFallback?: string;
}

/**
 * Starts a tracked background collection-matching job (`cmd='assign-collections'`) visible on Desk.
 */
export async function startSuggestCollectionsJob(opts: StartSuggestCollectionsJobOptions): Promise<{
  jobId: string;
  alreadyRunning: boolean;
} | null> {
  const { api, toast, sourceIds, isDestroyed, onStarted, onRefreshJobs, errorFallback = 'Could not suggest collections' } = opts;
  if (sourceIds.length === 0) return null;
  try {
    const res = await api.client.POST('/api/sources/suggest-collections-batch', {
      body: { source_ids: [...sourceIds], background: true },
    });
    if (isDestroyed?.()) return null;
    if (res.error || !res.data) {
      toast.show(extractError(res.error, errorFallback), 'error');
      return null;
    }
    const d = res.data as Record<string, unknown>;
    const jobId = String(d['id'] ?? '').trim();
    const alreadyRunning = Boolean(d['already_running']);
    if (jobId && onStarted) onStarted(jobId, alreadyRunning);
    if (onRefreshJobs) await onRefreshJobs();
    if (isDestroyed?.()) return { jobId, alreadyRunning };
    toast.show(
      alreadyRunning
        ? 'Collection matching is already running — track progress on Desk'
        : `Started matching ${sourceIds.length} ${sourceIds.length === 1 ? 'source' : 'sources'} to collections — track progress on Desk`,
      alreadyRunning ? 'info' : 'success',
    );
    return { jobId, alreadyRunning };
  } catch (err) {
    if (!isDestroyed?.()) {
      toast.show(extractError(err, errorFallback), 'error');
    }
    return null;
  }
}

export async function stopCollectionJob(
  api: Pick<ApiService, 'client'>,
  toast: Pick<ToastService, 'show'>,
  jobId: string,
  onRefreshJobs?: () => Promise<unknown>,
): Promise<boolean> {
  if (!jobId) return false;
  try {
    const res = await api.client.POST('/api/jobs/{job_id}/stop', {
      params: { path: { job_id: jobId } },
    });
    if (res.error) {
      toast.show(extractError(res.error, 'Could not stop job'), 'error');
      return false;
    }
    if (onRefreshJobs) await onRefreshJobs();
    toast.show('Collection assignment job stopped', 'info');
    return true;
  } catch (err) {
    toast.show(extractError(err, 'Could not stop job'), 'error');
    return false;
  }
}

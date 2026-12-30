import { describe, expect, it, vi } from 'vitest';
import type { ApiService } from './api.service';
import {
  isUploadDateFilterActive,
  matchesUploadDateFilter,
  runSuggestCollectionsBatch,
  sortCollectionSources,
  UploadDateFilter,
} from './collection-filter';

describe('collection upload-date filter & sort', () => {
  const now = new Date(2026, 4, 15, 14, 30, 0); // May 15, 2026 local

  const localIso = (y: number, m: number, d: number, h = 10) =>
    new Date(y, m - 1, d, h, 0, 0).toISOString();

  it('treats preset "all" and empty "custom" as inactive', () => {
    expect(isUploadDateFilterActive({ preset: 'all', fromDate: '', toDate: '' })).toBe(false);
    expect(isUploadDateFilterActive({ preset: 'custom', fromDate: '', toDate: '' })).toBe(false);
    expect(isUploadDateFilterActive({ preset: 'today', fromDate: '', toDate: '' })).toBe(true);
    expect(isUploadDateFilterActive({ preset: 'custom', fromDate: '2026-05-01', toDate: '' })).toBe(true);
  });

  it('filters by today, 7d, and 30d presets', () => {
    const todayTs = localIso(2026, 5, 15, 8);
    const sixDaysAgoTs = localIso(2026, 5, 9, 12);
    const tenDaysAgoTs = localIso(2026, 5, 5, 12);
    const fortyDaysAgoTs = localIso(2026, 4, 1, 12);

    const fToday: UploadDateFilter = { preset: 'today', fromDate: '', toDate: '' };
    expect(matchesUploadDateFilter(todayTs, fToday, now)).toBe(true);
    expect(matchesUploadDateFilter(sixDaysAgoTs, fToday, now)).toBe(false);
    expect(matchesUploadDateFilter(null, fToday, now)).toBe(false);

    const f7d: UploadDateFilter = { preset: '7d', fromDate: '', toDate: '' };
    expect(matchesUploadDateFilter(todayTs, f7d, now)).toBe(true);
    expect(matchesUploadDateFilter(sixDaysAgoTs, f7d, now)).toBe(true);
    expect(matchesUploadDateFilter(tenDaysAgoTs, f7d, now)).toBe(false);

    const f30d: UploadDateFilter = { preset: '30d', fromDate: '', toDate: '' };
    expect(matchesUploadDateFilter(tenDaysAgoTs, f30d, now)).toBe(true);
    expect(matchesUploadDateFilter(fortyDaysAgoTs, f30d, now)).toBe(false);
  });

  it('filters by custom from/to bounds inclusively', () => {
    const f: UploadDateFilter = { preset: 'custom', fromDate: '2026-05-05', toDate: '2026-05-10' };
    expect(matchesUploadDateFilter(localIso(2026, 5, 4), f, now)).toBe(false);
    expect(matchesUploadDateFilter(localIso(2026, 5, 5), f, now)).toBe(true);
    expect(matchesUploadDateFilter(localIso(2026, 5, 10), f, now)).toBe(true);
    expect(matchesUploadDateFilter(localIso(2026, 5, 11), f, now)).toBe(false);
  });

  it('sorts sources by upload date, year, and title', () => {
    const rows = [
      { id: '1', title: 'Beta', year: 2021, created_at: '2026-05-01T10:00:00Z' },
      { id: '2', title: 'Alpha', year: 2024, created_at: '2026-05-10T10:00:00Z' },
      { id: '3', title: 'Gamma', year: null, created_at: null },
    ];
    expect(sortCollectionSources(rows, 'uploaded_desc').map((r) => r.id)).toEqual(['2', '1', '3']);
    expect(sortCollectionSources(rows, 'uploaded_asc').map((r) => r.id)).toEqual(['1', '2', '3']);
    expect(sortCollectionSources(rows, 'year_desc').map((r) => r.id)).toEqual(['2', '1', '3']);
    expect(sortCollectionSources(rows, 'title').map((r) => r.id)).toEqual(['2', '1', '3']);
    expect(sortCollectionSources(rows, 'default').map((r) => r.id)).toEqual(['1', '2', '3']);
  });

  it('runSuggestCollectionsBatch isolates per-item network rejections and summarizes partial failures', async () => {
    let call = 0;
    const api = {
      client: {
        POST: vi.fn(async () => {
          call += 1;
          if (call === 1) throw new TypeError('network blip');
          return { data: { created: [{ id: 'p1' }, { id: 'p2' }] }, error: undefined };
        }),
      },
    } as unknown as Pick<ApiService, 'client'>;
    const toasts: Array<{ msg: string; kind?: string }> = [];
    const toast = { show: (msg: string, kind?: 'info' | 'success' | 'error') => toasts.push({ msg, kind }) };
    const progress: Array<{ current: number; total: number } | null> = [];
    const refresh = vi.fn(async () => {});

    const res = await runSuggestCollectionsBatch({
      api,
      toast,
      sourceIds: ['s1', 's2'],
      isCancelled: () => false,
      onProgress: (p) => progress.push(p),
      onRefreshWorkspace: refresh,
    });
    expect(res).toEqual({ totalCreated: 2, processed: 2, failed: 1 });
    expect(progress).toEqual([
      { current: 1, total: 2 },
      { current: 2, total: 2 },
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(toasts).toEqual([{ msg: 'Queued 2 collection suggestion(s) on Desk (1 failed)', kind: 'info' }]);
  });
});

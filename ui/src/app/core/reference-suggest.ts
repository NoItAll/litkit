import type { ApiService } from './api.service';

export interface ReferenceSuggestion {
  kind: string;
  id: string;
  target: string;
  label: string;
  subtitle: string;
  badge: string;
}

export interface ReferenceSuggestResult {
  items: ReferenceSuggestion[];
  activeFilter: string | null;
}

export async function fetchReferenceSuggestions(
  api: ApiService,
  opts: { q?: string; kind?: string; limit?: number; scope?: 'research' | 'grading' } = {},
): Promise<ReferenceSuggestResult | null> {
  const res = await api.client.GET('/api/references/suggest', {
    params: {
      query: {
        q: (opts.q ?? '').trim(),
        kind: opts.kind || undefined,
        limit: opts.limit ?? 25,
        scope: opts.scope || undefined,
      },
    },
  });
  if (!res.data) return null;
  const data = res.data as Record<string, unknown>;
  return {
    items: (data['items'] as ReferenceSuggestion[] | undefined) ?? [],
    activeFilter: data['active_filter'] ? String(data['active_filter']) : null,
  };
}

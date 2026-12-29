import { csvEscapeCell as coreCsvEscapeCell } from '../../core/ui-utils';

export type CodingView = 'tree' | 'matrix';
export type CodingMode = 'deductive' | 'style-guided' | 'hybrid';
export type AssignFilter = 'active' | 'pending_ai' | 'human' | 'rejected' | 'all';

export const CODING_OFFLINE_AGENT_TOOLTIP = 'Agent server is offline — start it via bin/litkit-sbx serve';

export const CODING_SSE_TABLES = new Set([
  'codebooks',
  'code_nodes',
  'code_assignments',
  'quotes',
  'sources',
  'studies',
  'collections',
  'source_collections',
]);

/** Return IDs of code nodes that are rejected or descend from any rejected code node. */
export function computeRejectedNodeIds(nodes: Record<string, unknown>[]): Set<string> {
  const byId = new Map<string, Record<string, unknown>>();
  for (const n of nodes) byId.set(String(n['id'] ?? ''), n);
  const rejected = new Set<string>();
  for (const n of nodes) {
    let cur: Record<string, unknown> | undefined = n;
    const seen = new Set<string>();
    while (cur) {
      const cid = String(cur['id'] ?? '');
      if (!cid || seen.has(cid)) break;
      seen.add(cid);
      if (String(cur['check_state'] ?? '') === 'rejected') {
        rejected.add(String(n['id'] ?? ''));
        break;
      }
      const pid: string = cur['parent_id'] ? String(cur['parent_id']) : '';
      cur = pid ? byId.get(pid) : undefined;
    }
  }
  return rejected;
}

/** Compute exact count of descendant codes and coded passages removed when dropping a code (U6-7). */
export function computeCodeDeleteImpact(
  nodes: Record<string, unknown>[],
  assignments: Record<string, unknown>[],
  nodeId: string,
): { descendantCount: number; passageCount: number } {
  const affectedIds = new Set<string>([nodeId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of nodes) {
      const pid = n['parent_id'] ? String(n['parent_id']) : '';
      const cid = String(n['id'] ?? '');
      if (pid && affectedIds.has(pid) && cid && !affectedIds.has(cid)) {
        affectedIds.add(cid);
        changed = true;
      }
    }
  }
  const passageCount = assignments.filter((a) => affectedIds.has(String(a['code_id'] ?? ''))).length;
  return {
    descendantCount: Math.max(0, affectedIds.size - 1),
    passageCount,
  };
}

/** Extract the first numeric line number from an assignment's lines array or locator string (U6-21, U6-22). */
export function extractFirstLineNumber(a: Record<string, unknown>): number | null {
  if (Array.isArray(a['lines']) && a['lines'].length > 0) {
    const first = Number(a['lines'][0]);
    if (Number.isFinite(first) && first > 0) return Math.floor(first);
  }
  const loc = String(a['locator'] ?? '');
  const m = loc.match(/(?:^|\b)(?:l\.?|line)\s*(\d+)/i);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return null;
}

/** Sort coded passages numerically by source, page, and line number instead of string sort (U6-21). */
export function compareAssignmentsByLocator(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const sa = String(a['source_slug'] ?? a['source_id'] ?? '');
  const sb = String(b['source_slug'] ?? b['source_id'] ?? '');
  const sc = sa.localeCompare(sb, undefined, { numeric: true, sensitivity: 'base' });
  if (sc !== 0) return sc;

  const pa = Number(a['page'] ?? 0) || 0;
  const pb = Number(b['page'] ?? 0) || 0;
  if (pa !== pb) return pa - pb;

  const la = extractFirstLineNumber(a);
  const lb = extractFirstLineNumber(b);
  if (la !== lb) {
    if (la === null) return 1;
    if (lb === null) return -1;
    return la - lb;
  }

  const aEnd = Array.isArray(a['lines']) && a['lines'].length > 1 ? Number(a['lines'][a['lines'].length - 1]) || 0 : 0;
  const bEnd = Array.isArray(b['lines']) && b['lines'].length > 1 ? Number(b['lines'][b['lines'].length - 1]) || 0 : 0;
  if (aEnd !== bEnd) return aEnd - bEnd;

  return String(a['created_at'] ?? '').localeCompare(String(b['created_at'] ?? ''));
}

/** Build Reader query params (page, line, quote) for a coded passage jump (U6-22). */
export function buildPassageReaderParams(a: Record<string, unknown>): Record<string, string | number> {
  const params: Record<string, string | number> = {};
  const page = Number(a['page']);
  if (Number.isFinite(page) && page > 0) {
    params['page'] = Math.floor(page);
  }
  const line = extractFirstLineNumber(a);
  if (line !== null) {
    params['line'] = line;
  }
  const quote = String(a['quote_text'] ?? '').trim();
  if (quote) {
    params['quote'] = quote.slice(0, 240);
  }
  return params;
}

/** Filter codebook tree nodes by name/path/definition, keeping ancestors of matching codes (U6-28). */
export function filterCodeTreeNodes(nodes: Record<string, unknown>[], query: string): Record<string, unknown>[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return nodes;

  const byId = new Map<string, Record<string, unknown>>();
  for (const n of nodes) byId.set(String(n['id']), n);

  const visibleIds = new Set<string>();
  for (const n of nodes) {
    const hay = `${n['name'] ?? ''} ${n['path'] ?? ''} ${n['definition'] ?? ''}`.toLowerCase();
    if (tokens.every((t) => hay.includes(t))) {
      let cur: Record<string, unknown> | undefined = n;
      const seen = new Set<string>();
      while (cur) {
        const cid = String(cur['id']);
        if (seen.has(cid)) break;
        seen.add(cid);
        visibleIds.add(cid);
        const pid: string = cur['parent_id'] ? String(cur['parent_id']) : '';
        cur = pid ? byId.get(pid) : undefined;
      }
    }
  }
  return nodes.filter((n) => visibleIds.has(String(n['id'])));
}

/** Match a coded passage against search text, speaker, study, and source filters (U6-28). */
export function matchesPassageFilters(
  a: Record<string, unknown>,
  opts: {
    search: string;
    speaker: string;
    study: string;
    sourceId: string;
    studyNameOfSource: (sourceId: string) => string;
  },
): boolean {
  if (opts.sourceId && String(a['source_id'] ?? '') !== opts.sourceId) return false;
  if (opts.speaker && String(a['speaker'] ?? '') !== opts.speaker) return false;

  const studyName = String(a['study_name'] ?? a['study'] ?? '') || opts.studyNameOfSource(String(a['source_id'] ?? ''));
  if (opts.study && studyName !== opts.study) return false;

  const tokens = opts.search
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;

  const hay = [
    a['quote_text'],
    a['note'],
    a['check_note'],
    a['speaker'],
    a['source_slug'],
    a['source_title'],
    a['code_name'],
    studyName,
  ]
    .map((v) => String(v ?? ''))
    .join(' ')
    .toLowerCase();
  return tokens.every((t) => hay.includes(t));
}

/** Escape a single CSV cell with formula-injection neutralization and RFC 4180 quoting (U6-31). */
export function csvEscapeCell(val: unknown, isNumeric = false): string {
  if (val === null || val === undefined) return '';
  let s = String(val);
  if (!isNumeric && (/^[=+\-@|\t\r\n]/.test(s) || /^[=+\-@|\t\r\n]/.test(s.trimStart()))) {
    s = `'${s}`;
  }
  return coreCsvEscapeCell(s);
}

/** Generate formula-safe RFC 4180 CSV for the Coding matrix (U6-31). */
export function buildCodingMatrixCsv(
  sources: Record<string, unknown>[],
  rows: Record<string, unknown>[],
): string {
  const header = [
    'Code',
    'Tier',
    'Path',
    'Total',
    ...sources.map((s) => String(s['slug'] || s['title'] || s['id'] || '')),
  ].map((h) => csvEscapeCell(h, false));

  const lines = [header.join(',')];
  for (const r of rows) {
    const counts = (r['counts'] as Record<string, number> | undefined) ?? {};
    const cells = [
      csvEscapeCell(r['name'] ?? '', false),
      csvEscapeCell(`T${Number(r['depth'] || 1)}`, false),
      csvEscapeCell(r['path'] || r['name'] || '', false),
      csvEscapeCell(Number(r['total_count'] ?? 0), true),
      ...sources.map((s) => csvEscapeCell(Number(counts[String(s['id'])] ?? 0), true)),
    ];
    lines.push(cells.join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Pure helper utilities for chat tool traces, page selection parsing, token formatting,
 * visualization event extraction, and slash-command parsing.
 */
import { resolvePageLabelInput } from './page-labels';
import type { ChatLiveTool } from './workspace-state.service';

export interface ChatVizEvent {
  slug: string;
  title?: string;
  owner?: string;
  action: 'created' | 'updated' | 'proposed' | 'referenced';
  proposal_id?: string;
  summary?: string;
}

const PERMISSION_ERROR_RE =
  /permission\s*(denied|rejected)|permission\.rejected|not permitted|not allowed to|permissions do not allow|\bforbidden\b|proposals are disabled|read-only|human-owned|unverified opencode session|outside (?:the )?(?:allowed|active)|library search is disabled|is disabled when library|research library access is off|reader chat can only|chat session is no longer registered|ai annotations and review notes are disabled|manuscripts? (?:are restricted|can only|access requires|boundary)|manuscript chat (?:can only|cannot)|verify --manuscript/i;

export function isPermissionToolError(
  t: Record<string, unknown> | ChatLiveTool | null | undefined,
): boolean {
  if (!t || typeof t !== 'object') return false;
  const rec = t as Record<string, unknown>;
  if (typeof rec['permission_denied'] === 'boolean') return rec['permission_denied'];
  if (String(rec['status'] ?? '') !== 'error') return false;
  const title = String(rec['title'] ?? '');
  const sepIdx = Math.max(title.lastIndexOf(' - '), title.lastIndexOf(' — '));
  const errPortion = sepIdx >= 0 ? title.slice(sepIdx + 3) : title;
  return PERMISSION_ERROR_RE.test(errPortion);
}

export function isSubagentTool(
  t: Record<string, unknown> | ChatLiveTool | null | undefined,
): boolean {
  if (!t || typeof t !== 'object') return false;
  const raw = String((t as Record<string, unknown>)['tool'] ?? '').trim().toLowerCase();
  if (!raw) return false;
  return (
    raw === 'small-reader' ||
    raw === 'visualizer' ||
    raw === 'subagent' ||
    raw === 'task' ||
    raw.startsWith('visualizer:') ||
    raw.startsWith('subagent:')
  );
}

export function toolDetailTitle(
  t: Record<string, unknown> | ChatLiveTool | null | undefined,
  isPermErr: boolean,
): string {
  const raw = String(t && typeof t === 'object' ? (t as Record<string, unknown>)['title'] ?? '' : '').trim();
  if (!raw || !isPermErr) return raw;
  const cleaned = raw
    .replace(/\s+[-—]\s+permission\s+denied\s*:\s*/gi, ' - ')
    .replace(/\s+[-—]\s+permission\s+denied\s*\(rejected\)\s*$/i, ' - rejected by user')
    .replace(/\s+[-—]\s+permission\s+denied\s*$/i, '')
    .replace(/^permission\s+denied\s*[:—-]\s*/i, '')
    .replace(/^permission\s+denied(?=\s*\(rejected\)|\s*$)/i, '')
    .trim();
  if (!cleaned || /^\(rejected\)$/i.test(cleaned)) {
    return 'rejected by user';
  }
  return cleaned;
}

export function parsePageSelectionInput(
  raw: string,
  totalPages: number,
  pageLabels: string[] = [],
): number[] {
  if (!Number.isFinite(totalPages) || totalPages <= 0) return [];
  const maxPg = Math.floor(totalPages);
  const srcObj = { pages: maxPg, page_labels: pageLabels };
  const resolveOne = (tok: string): number | null => {
    const clean = tok.trim().replace(/^pp?\.?\s*/i, '');
    if (!clean) return null;
    if (pageLabels.length > 0) {
      const resolved = resolvePageLabelInput(srcObj, clean);
      if (resolved !== null && resolved >= 1 && resolved <= maxPg) return resolved;
    }
    const stripped = clean.startsWith('#') ? clean.slice(1) : clean;
    if (/^\d+$/.test(stripped)) {
      const n = Number(stripped);
      if (Number.isInteger(n) && n >= 1 && n <= maxPg) return n;
    }
    return null;
  };
  const out = new Set<number>();
  const addTokenOrRange = (tok: string): void => {
    const clean = tok.trim();
    if (!clean || out.size >= 12) return;
    const direct = resolveOne(clean);
    if (direct !== null) {
      out.add(direct);
      return;
    }
    const rangeMatch = clean.match(/^([^\s–-]+)\s*[-–]\s*([^\s–-]+)$/);
    if (rangeMatch) {
      const a = resolveOne(rangeMatch[1]);
      const b = resolveOne(rangeMatch[2]);
      if (a !== null && b !== null) {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        for (let p = lo; p <= hi && out.size < 12; p++) out.add(p);
      }
    }
  };
  for (const part of String(raw || '').split(/[,;\n]+/)) {
    const seg = part
      .trim()
      .replace(/\bpp?\.\s+/gi, 'p.')
      .replace(/\s*([-–])\s*/g, '$1');
    if (!seg) continue;
    const directSeg = resolveOne(seg);
    if (directSeg !== null) {
      if (out.size < 12) out.add(directSeg);
      continue;
    }
    for (const tok of seg.split(/\s+/)) {
      addTokenOrRange(tok);
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}

export interface ContextPageChip {
  key: string;
  label: string;
  pages: number[];
}

function formatPageRangeLabel(startLabel: string, endLabel: string): string {
  for (const prefix of ['PDF p. ', 'p. ']) {
    if (startLabel.startsWith(prefix) && endLabel.startsWith(prefix)) {
      return `${prefix}${startLabel.slice(prefix.length)}-${endLabel.slice(prefix.length)}`;
    }
  }
  return `${startLabel}-${endLabel}`;
}

/**
 * Group sorted page numbers into display chips, collapsing contiguous runs of
 * more than 2 consecutive pages (3+) into a single range chip (e.g. `p. 1-7`).
 */
export function groupContextPageChips(
  sortedPages: readonly number[],
  formatSinglePage: (pg: number) => string,
): ContextPageChip[] {
  const clean = Array.from(
    new Set(sortedPages.filter((p) => Number.isInteger(p) && p >= 1)),
  ).sort((a, b) => a - b);
  if (clean.length === 0) return [];
  const chips: ContextPageChip[] = [];
  let runStart = 0;
  for (let i = 1; i <= clean.length; i++) {
    const isContiguous = i < clean.length && clean[i] === clean[i - 1] + 1;
    if (isContiguous) continue;
    const run = clean.slice(runStart, i);
    if (run.length > 2) {
      const first = run[0];
      const last = run[run.length - 1];
      chips.push({
        key: `${first}-${last}`,
        label: formatPageRangeLabel(formatSinglePage(first), formatSinglePage(last)),
        pages: run,
      });
    } else {
      for (const pg of run) {
        chips.push({
          key: String(pg),
          label: formatSinglePage(pg),
          pages: [pg],
        });
      }
    }
    runStart = i;
  }
  return chips;
}

export function extractMsgVizEvents(m: Record<string, unknown>): ChatVizEvent[] {
  const out: ChatVizEvent[] = [];
  const seenSlugs = new Set<string>();
  const raw = m['viz_events'];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const slug = String(rec['slug'] ?? '').trim();
      if (!slug) continue;
      const actRaw = String(rec['action'] ?? 'updated');
      const action: ChatVizEvent['action'] =
        actRaw === 'created' || actRaw === 'updated' || actRaw === 'proposed' ? actRaw : 'updated';
      seenSlugs.add(slug);
      out.push({
        slug,
        title: rec['title'] ? String(rec['title']) : undefined,
        owner: rec['owner'] ? String(rec['owner']) : undefined,
        action,
        proposal_id: rec['proposal_id'] ? String(rec['proposal_id']) : undefined,
        summary: rec['summary'] ? String(rec['summary']) : undefined,
      });
    }
  }
  const text = String(m['content'] ?? '');
  const re = /\[\[\s*viz:([a-z0-9][a-z0-9_-]*)\s*(?:\|[^\]]*)?\]\]/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const slug = match[1].trim();
    if (slug && !seenSlugs.has(slug)) {
      seenSlugs.add(slug);
      out.push({ slug, action: 'referenced' });
    }
  }
  return out;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

export function formatMsgRotationNotice(m: Record<string, unknown>): string {
  const rot = m['session_rotated'] as Record<string, unknown> | undefined;
  if (!rot || typeof rot !== 'object') return '';
  const carried = Number(rot['carried'] ?? 0) || 0;
  const total = Number(rot['total'] ?? 0) || 0;
  const hasBrief = Boolean(rot['has_brief']);
  const parts: string[] = [];
  if (carried > 0) parts.push(`${carried}/${total} messages`);
  if (hasBrief) parts.push('full-source brief');
  return parts.length > 0
    ? `Continued in a fresh session (carried over ${parts.join(' + ')})`
    : 'Continued in a fresh session';
}

export type SlashOptionKind = 'mode' | 'subagent' | 'command';

export interface SlashModeOption {
  key: string;
  command: string;
  label: string;
  hint: string;
  kind: SlashOptionKind;
  isAction?: boolean;
}

export interface SlashOptionGroup {
  kind: SlashOptionKind;
  label: string;
  items: Array<{ opt: SlashModeOption; flatIndex: number }>;
}

export const COMPACT_SLASH_OPT: SlashModeOption = {
  key: 'compact',
  command: '/compact',
  label: 'Compact',
  hint: 'Compact chat history via OpenCode to free context space.',
  kind: 'command',
  isAction: true,
};

export const VIZ_SLASH_OPT: SlashModeOption = {
  key: 'viz',
  command: '/viz',
  label: 'Visualizer',
  hint: 'Run the visualizer subagent to create or refine a figure.',
  kind: 'subagent',
  isAction: true,
};

export const DEFAULT_SLASH_MODES: SlashModeOption[] = [
  { key: 'discuss', command: '/discuss', label: 'Discuss', hint: 'Talk through the source or notes together, grounded in citations.', kind: 'mode' },
  { key: 'brainstorm', command: '/brainstorm', label: 'Brainstorm', hint: 'Offer ideas, angles, and future work grounded in scope.', kind: 'mode' },
  { key: 'criticize', command: '/criticize', label: 'Criticize', hint: 'Name weak reasoning or weak support and how to fix each.', kind: 'mode' },
  { key: 'counterfactual', command: '/counterfactual', label: 'Counterfactual', hint: 'Test what the sources would show if a claim were false.', kind: 'mode' },
  { key: 'devil', command: '/devil', label: "Devil's advocate", hint: 'Argue the opposite position as strongly as the sources allow.', kind: 'mode' },
];

export const SLASH_GROUP_ORDER: ReadonlyArray<{ kind: SlashOptionKind; label: string }> = [
  { kind: 'mode', label: 'Discussion modes' },
  { kind: 'subagent', label: 'Subagents' },
  { kind: 'command', label: 'Commands' },
];

const COMMAND_ALIASES: Record<string, string> = {
  discuss: 'discuss',
  brainstorm: 'brainstorm',
  criticize: 'criticize',
  criticise: 'criticize',
  counterfactual: 'counterfactual',
  devil: 'devil',
  'devils-advocate': 'devil',
  compact: 'compact',
  viz: 'viz',
};

export function isVizCommandText(text: string): boolean {
  return /^\/viz(?:\s+|$)/i.test(String(text || '').trimStart());
}

export function stripVizCommandText(text: string): string {
  const raw = String(text || '');
  if (!isVizCommandText(raw)) return raw;
  const stripped = raw.trimStart().replace(/^\/viz\s+/i, '');
  return stripped || raw;
}

export function parseLeadingSlash(
  raw: string,
  slashModes: ReadonlyArray<SlashModeOption>,
): { mode: string | null; rest: string } {
  const m = raw.match(/^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i);
  if (!m) return { mode: null, rest: raw };
  const token = m[1].toLowerCase();
  let mapped: string | undefined = COMMAND_ALIASES[token];
  if (!mapped) {
    const dyn = slashModes.find(
      (opt) => opt.key.toLowerCase() === token || opt.command.slice(1).toLowerCase() === token,
    );
    mapped = dyn?.key;
  }
  if (!mapped) return { mode: null, rest: raw };
  return { mode: mapped, rest: (m[2] ?? '').trim() };
}

export function groupSlashModes(flat: ReadonlyArray<SlashModeOption>): SlashOptionGroup[] {
  const groups: SlashOptionGroup[] = [];
  for (const def of SLASH_GROUP_ORDER) {
    const items: Array<{ opt: SlashModeOption; flatIndex: number }> = [];
    for (let i = 0; i < flat.length; i++) {
      if (flat[i].kind === def.kind) {
        items.push({ opt: flat[i], flatIndex: i });
      }
    }
    if (items.length > 0) {
      groups.push({ kind: def.kind, label: def.label, items });
    }
  }
  return groups;
}

export interface ChatContextUsage {
  tokens: number;
  limit: number | null;
  pct: number | null;
  input: number;
  output: number;
  cacheRead: number;
  estimated: boolean;
  rotated: boolean;
  carriedMessages: number;
  totalMessages: number;
  hasBrief: boolean;
  compactedAt: string;
  level: 'ok' | 'warn' | 'danger';
  label: string;
  title: string;
}

export function computeChatContextUsage(opts: {
  chat: Record<string, unknown> | null;
  messages: ReadonlyArray<Record<string, unknown>>;
  liveUsage: {
    tokens: number;
    input?: number;
    output?: number;
    cache_read?: number;
    estimated?: boolean;
  } | null;
  effectiveModelId: string;
  modelContextLimit: number | null;
  modelsCount: number;
}): ChatContextUsage | null {
  const { chat, messages, liveUsage, effectiveModelId, modelContextLimit, modelsCount } = opts;
  if (!chat) return null;
  const useLive = Boolean(liveUsage && liveUsage.tokens > 0);
  const saved = (chat['context_usage'] as Record<string, unknown> | null | undefined) ?? null;
  const savedTokens = Number(saved?.['tokens'] ?? 0);
  let tokens = 0;
  let estimated = false;
  if (useLive && liveUsage) {
    tokens = liveUsage.tokens;
    estimated = Boolean(liveUsage.estimated);
  } else if (Number.isFinite(savedTokens) && savedTokens > 0) {
    tokens = savedTokens;
    estimated = Boolean(saved?.['estimated']);
  } else if (!saved?.['compacted']) {
    let msgChars = 0;
    for (const m of messages) {
      if (m['role'] === 'user' || m['role'] === 'assistant') {
        msgChars += String(m['content'] ?? '').length;
      }
    }
    if (msgChars > 0) {
      tokens = Math.max(1, Math.round(msgChars / 4));
      estimated = true;
    }
  }
  const savedLim = Number(saved?.['limit'] ?? 0);
  const savedModel = String(saved?.['model'] ?? '').trim();
  const canUseSavedLim = modelsCount === 0 || !savedModel || savedModel === effectiveModelId;
  const limit = modelContextLimit ?? (canUseSavedLim && Number.isFinite(savedLim) && savedLim > 0 ? Math.round(savedLim) : null);
  const pct = limit ? Math.round((tokens / limit) * 100) : null;
  const level: 'ok' | 'warn' | 'danger' = pct !== null && pct >= 90 ? 'danger' : pct !== null && pct >= 75 ? 'warn' : 'ok';
  const prefix = estimated && tokens > 0 ? '~' : '';
  const tokText = tokens > 0 ? formatTokens(tokens) : '0';
  const label = limit ? `${prefix}${tokText} / ${formatTokens(limit)}` : `${prefix}${tokText} tok`;
  const title = limit
    ? `Context size: ${prefix}${Math.round(tokens).toLocaleString()} / ${limit.toLocaleString()} tokens (${pct}%)`
    : `Context size: ${prefix}${Math.round(tokens).toLocaleString()} tokens`;
  return {
    tokens: Math.round(tokens),
    limit,
    pct,
    input: useLive && liveUsage ? Number(liveUsage.input ?? 0) : Number(saved?.['input'] ?? 0),
    output: useLive && liveUsage ? Number(liveUsage.output ?? 0) : Number(saved?.['output'] ?? 0),
    cacheRead: useLive && liveUsage ? Number(liveUsage.cache_read ?? 0) : Number(saved?.['cache_read'] ?? 0),
    estimated,
    rotated: Boolean(saved?.['rotated']),
    carriedMessages: Number(saved?.['carried_messages'] ?? 0) || 0,
    totalMessages: Number(saved?.['total_messages'] ?? 0) || 0,
    hasBrief: Boolean(saved?.['has_brief']),
    compactedAt: String(saved?.['compacted_at'] ?? ''),
    level,
    label,
    title,
  };
}

export function formatLibrarySummary(opts: {
  searchLibrary: boolean;
  collections: readonly string[];
  sources: readonly string[];
  collectionOptions: ReadonlyArray<{ id: string; name: string; path: string }>;
  sourceOptions: ReadonlyArray<{ id: string; slug: string }>;
}): string {
  if (!opts.searchLibrary) return '';
  const { collections: cols, sources: srcs } = opts;
  if (cols.length === 0 && srcs.length === 0) return 'Library: All';
  const parts: string[] = [];
  if (cols.length === 1) {
    const found = opts.collectionOptions.find((c) => c.id === cols[0] || c.name === cols[0] || c.path === cols[0]);
    parts.push(found ? found.name : '1 col');
  } else if (cols.length > 1) {
    parts.push(`${cols.length} cols`);
  }
  if (srcs.length === 1) {
    const found = opts.sourceOptions.find((s) => s.id === srcs[0] || s.slug === srcs[0]);
    parts.push(found ? found.slug : '1 source');
  } else if (srcs.length > 1) {
    parts.push(`${srcs.length} sources`);
  }
  return `Library: ${parts.join(' · ')}`;
}

/**
 * Pure-TS Markdown AST parser (zero HTML injection).
 * Enforces litkit's browser safety contract:
 *  - Images (![alt](...)) are never auto-loaded -> inert plain text.
 *  - External http(s) / protocol-relative URLs render as non-clickable copy-only tokens.
 *  - Zero raw HTML passthrough.
 */

import { isValidIsoDate } from './todo-block';

export type CalloutType = 'gap' | 'inference' | 'note' | 'warning';

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'br' }
  | { kind: 'bold'; text: string; children?: InlineToken[] }
  | { kind: 'italic'; text: string; children?: InlineToken[] }
  | { kind: 'strike'; text: string; children?: InlineToken[] }
  | { kind: 'code'; text: string }
  | { kind: 'math_inline'; tex: string }
  | { kind: 'cite'; target: string; label: string }
  | { kind: 'due_date'; date: string }
  | { kind: 'external_link'; url: string; label: string };

export interface ListItem {
  tokens: InlineToken[];
  children: BlockNode[];
}

export interface TaskListItem {
  checked: boolean;
  tokens: InlineToken[];
  children?: BlockNode[];
}

export type BlockNode =
  | { kind: 'heading'; level: number; tokens: InlineToken[] }
  | { kind: 'table'; header: InlineToken[][]; rows: InlineToken[][][] }
  | { kind: 'ol'; start: number; items: ListItem[] }
  | { kind: 'ul'; items: ListItem[] }
  | { kind: 'task_list'; items: TaskListItem[] }
  | { kind: 'hr' }
  | { kind: 'callout'; calloutType: CalloutType; title: string; tokens: InlineToken[] }
  | { kind: 'quote'; tokens: InlineToken[]; blocks?: BlockNode[] }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'math_block'; tex: string; unclosed?: boolean }
  | { kind: 'mermaid'; text: string; unclosed?: boolean }
  | { kind: 'todo'; text: string; todoIndex: number }
  | { kind: 'paragraph'; tokens: InlineToken[] };

const INLINE_RE =
  /!\[([^\]]*)\]\(([^)]+)\)|\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/\/[^\s)]+)\)|\[\[([a-zA-Z0-9][a-zA-Z0-9._:/^#-]*)(?:\|([^\]]+))?\]\]|`([^`]+)`|(?<![\\$])\$\$(?!\$)((?:\\[^\n]|[^\\\n$])+?)\$\$(?!\$)|(?<![\\$])\$(?!\$)(?!\s)((?:\\[^\n]|[^\\\n$])+?)(?<!\s)\$|(?<!\\)\\\(((?:[^\\\n]|\\[^)\n])+?)\\\)|\*\*\*([^*]+)\*\*\*|\*\*([^*]+)\*\*|(?<!\w)__([^_\n]+?)__(?!\w)|~~([^~]+)~~|\*([^*]+)\*|(?<!\w)_([^_\n]+?)_(?!\w)|(https?:\/\/[^\s<>)]+)|@due\(\s*(\d{4}-\d{2}-\d{2})\s*\)|(?:(?<=^)|(?<=\s))due:(\d{4}-\d{2}-\d{2})(?=$|\s|[,.;:!?)\]])/gi;

const FIGURE_RE = /^(map|compare|viz):(.+)$/i;
const MAX_INLINE_DEPTH = 4;
const MAX_BLOCK_DEPTH = 12;

/** Targets of a paragraph made up only of `[[map:…]]`, `[[compare:…]]` or `[[viz:…]]`; notes draw these in place. */
export function figureTargets(tokens: InlineToken[]): string[] {
  const rest = tokens.filter((t) => t.kind !== 'text' || t.text.trim());
  const targets = rest.flatMap((t) => (t.kind === 'cite' && FIGURE_RE.test(t.target) ? [t.target] : []));
  return targets.length === rest.length ? targets : [];
}

export function cleanWikilinkLabel(target: string, alias?: string): string {
  if (alias && alias.trim()) return alias.trim();
  const clean = target.trim();
  if (/^notes\//i.test(clean)) return clean.slice(6);
  const figure = clean.match(FIGURE_RE);
  if (figure && figure[1].toLowerCase() !== 'viz') return `${figure[1].toLowerCase() === 'map' ? 'Map' : 'Comparison'}: ${figure[2]}`;
  if (/^(?:col|collection|rev|review|viz|visualization):/i.test(clean)) {
    return clean.slice(clean.indexOf(':') + 1);
  }
  return clean;
}

function trimTrailingPunct(raw: string): { url: string; trail: string } {
  let url = raw;
  let trail = '';
  while (url.length > 0 && /[.,;:!?]$/.test(url)) {
    trail = url.slice(-1) + trail;
    url = url.slice(0, -1);
  }
  return { url, trail };
}

function buildFormattedToken(
  kind: 'bold' | 'italic' | 'strike',
  inner: string,
  depth: number,
): InlineToken {
  if (depth < MAX_INLINE_DEPTH) {
    const parsed = parseInline(inner, depth + 1);
    const hasNested = parsed.some((t) => t.kind !== 'text');
    if (hasNested) {
      return { kind, text: inner, children: parsed };
    }
  }
  return { kind, text: inner };
}

export function parseInline(text: string, depth = 0): InlineToken[] {
  const out: InlineToken[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push({ kind: 'text', text: text.slice(last, idx) });

    if (m[1] !== undefined && m[2] !== undefined) {
      out.push({ kind: 'text', text: `[image blocked: ${m[1] || 'untitled'}]` });
    } else if (m[3] !== undefined && m[4] !== undefined) {
      out.push({ kind: 'external_link', label: m[3], url: m[4] });
    } else if (m[5] !== undefined) {
      const target = m[5].trim();
      const label = cleanWikilinkLabel(target, m[6]);
      out.push({ kind: 'cite', target, label });
    } else if (m[7] !== undefined) {
      out.push({ kind: 'code', text: m[7] });
    } else if (m[8] !== undefined) {
      const tex = m[8].trim();
      if (tex) out.push({ kind: 'math_inline', tex });
      else out.push({ kind: 'text', text: m[0] });
    } else if (m[9] !== undefined) {
      out.push({ kind: 'math_inline', tex: m[9] });
    } else if (m[10] !== undefined) {
      const tex = m[10].trim();
      if (tex) out.push({ kind: 'math_inline', tex });
      else out.push({ kind: 'text', text: m[0] });
    } else if (m[11] !== undefined) {
      const innerItalic = buildFormattedToken('italic', m[11], depth + 1);
      out.push({ kind: 'bold', text: m[11], children: [innerItalic] });
    } else if (m[12] !== undefined) {
      out.push(buildFormattedToken('bold', m[12], depth));
    } else if (m[13] !== undefined) {
      out.push(buildFormattedToken('bold', m[13], depth));
    } else if (m[14] !== undefined) {
      out.push(buildFormattedToken('strike', m[14], depth));
    } else if (m[15] !== undefined) {
      out.push(buildFormattedToken('italic', m[15], depth));
    } else if (m[16] !== undefined) {
      out.push(buildFormattedToken('italic', m[16], depth));
    } else if (m[17] !== undefined) {
      const { url, trail } = trimTrailingPunct(m[17]);
      out.push({ kind: 'external_link', label: url, url });
      if (trail) out.push({ kind: 'text', text: trail });
    } else if (m[18] !== undefined || m[19] !== undefined) {
      const candidate = (m[18] ?? m[19]).trim();
      if (isValidIsoDate(candidate)) {
        out.push({ kind: 'due_date', date: candidate });
      } else {
        out.push({ kind: 'text', text: m[0] });
      }
    }
    last = idx + m[0].length;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out;
}

const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;
const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const TASK_RE = /^([ \t]*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const UL_RE = /^([ \t]*)[-*+]\s+(.*)$/;
const OL_RE = /^([ \t]*)(\d+)[.)]\s+(.*)$/;
const CALLOUT_RE = /^\[!(gap|inference|note|warning)\](?:\s+(.*))?$/i;
const MATH_SINGLE_LINE_RE = /^\s*(?:\$\$((?:(?!\$\$).)+)\$\$|\\\[((?:(?!\\\]).)+)\\\])\s*$/;
const MATH_FENCE_RE = /^\s*(\$\$|\\\[)\s*$/;
const MATH_DOLLAR_CLOSE_RE = /^\s*\$\$\s*$/;
const MATH_BRACKET_CLOSE_RE = /^\s*\\\]\s*$/;

function matchSingleLineMath(line: string): string | null {
  const m = line.match(MATH_SINGLE_LINE_RE);
  if (!m) return null;
  const tex = (m[1] ?? m[2] ?? '').trim();
  return tex || null;
}

type ListKind = 'task_list' | 'ul' | 'ol';

interface ParsedListLine {
  kind: ListKind;
  indent: number;
  text: string;
  checked?: boolean;
  start?: number;
}

function countIndent(raw: string): number {
  let cols = 0;
  for (let i = 0; i < raw.length; i++) {
    cols += raw[i] === '\t' ? 4 : 1;
  }
  return cols;
}

function lineIndent(line: string): number {
  const m = line.match(/^([ \t]*)/);
  return m ? countIndent(m[1]) : 0;
}

function matchListLine(line: string): ParsedListLine | null {
  const tm = line.match(TASK_RE);
  if (tm) {
    return {
      kind: 'task_list',
      indent: countIndent(tm[1]),
      checked: tm[2].toLowerCase() === 'x',
      text: tm[3],
    };
  }
  const um = line.match(UL_RE);
  if (um) {
    return {
      kind: 'ul',
      indent: countIndent(um[1]),
      text: um[2],
    };
  }
  const om = line.match(OL_RE);
  if (om) {
    const start = Number.parseInt(om[2], 10);
    return {
      kind: 'ol',
      indent: countIndent(om[1]),
      start: Number.isFinite(start) && start >= 1 ? start : 1,
      text: om[3],
    };
  }
  return null;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) {
    let bs = 0;
    for (let k = trimmed.length - 2; k >= 0 && trimmed[k] === '\\'; k--) bs++;
    if (bs % 2 === 0) trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let cur = '';
  let wikiDepth = 0;
  let codeTicks = 0;
  let mathMode: '' | '$' | '$$' | '\\(' = '';

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];

    if (codeTicks > 0) {
      if (ch === '`') {
        let count = 1;
        while (i + count < trimmed.length && trimmed[i + count] === '`') count++;
        cur += trimmed.slice(i, i + count);
        i += count - 1;
        if (count === codeTicks) codeTicks = 0;
      } else {
        cur += ch;
      }
      continue;
    }

    if (ch === '\\' && i + 1 < trimmed.length) {
      const next = trimmed[i + 1];
      if (!mathMode && wikiDepth === 0 && next === '(' && trimmed.indexOf('\\)', i + 2) >= 0) {
        mathMode = '\\(';
        cur += '\\(';
        i++;
        continue;
      }
      if (mathMode === '\\(' && next === ')') {
        mathMode = '';
        cur += '\\)';
        i++;
        continue;
      }
      if (next === '|' && !mathMode && wikiDepth === 0) {
        cur += '|';
      } else {
        cur += ch + next;
      }
      i++;
      continue;
    }

    if (!mathMode && wikiDepth === 0 && ch === '$' && trimmed[i + 1] === '$' && trimmed[i - 1] !== '$' && trimmed[i + 2] !== '$') {
      const closeIdx = trimmed.indexOf('$$', i + 2);
      if (closeIdx > i + 2 && trimmed[closeIdx + 2] !== '$') {
        mathMode = '$$';
        cur += '$$';
        i++;
        continue;
      }
    } else if (mathMode === '$$' && ch === '$' && trimmed[i + 1] === '$') {
      mathMode = '';
      cur += '$$';
      i++;
      continue;
    }

    if (
      !mathMode &&
      wikiDepth === 0 &&
      ch === '$' &&
      trimmed[i - 1] !== '$' &&
      i + 1 < trimmed.length &&
      trimmed[i + 1] !== '$' &&
      !/\s/.test(trimmed[i + 1])
    ) {
      let hasClose = false;
      for (let j = i + 1; j < trimmed.length; j++) {
        if (trimmed[j] === '\\') {
          j++;
          continue;
        }
        if (trimmed[j] === '$') {
          if (trimmed[j + 1] !== '$' && j > i + 1 && !/\s/.test(trimmed[j - 1])) {
            hasClose = true;
          }
          break;
        }
      }
      if (hasClose) {
        mathMode = '$';
        cur += ch;
        continue;
      }
    } else if (mathMode === '$' && ch === '$' && trimmed[i + 1] !== '$' && !/\s/.test(trimmed[i - 1])) {
      mathMode = '';
      cur += ch;
      continue;
    }

    if (!mathMode && ch === '[' && trimmed[i + 1] === '[' && trimmed.indexOf(']]', i + 2) >= 0) {
      wikiDepth++;
      cur += '[[';
      i++;
      continue;
    }
    if (!mathMode && wikiDepth > 0 && ch === ']' && trimmed[i + 1] === ']') {
      wikiDepth--;
      cur += ']]';
      i++;
      continue;
    }

    if (!mathMode && wikiDepth === 0 && ch === '`') {
      let count = 1;
      while (i + count < trimmed.length && trimmed[i + count] === '`') count++;
      let pos = i + count;
      let foundClose = false;
      while (pos < trimmed.length) {
        const idx = trimmed.indexOf('`', pos);
        if (idx < 0) break;
        let run = 1;
        while (idx + run < trimmed.length && trimmed[idx + run] === '`') run++;
        if (run === count) {
          foundClose = true;
          break;
        }
        pos = idx + run;
      }
      if (foundClose) codeTicks = count;
      cur += trimmed.slice(i, i + count);
      i += count - 1;
      continue;
    }

    if (ch === '|' && wikiDepth === 0 && !mathMode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }

    cur += ch;
  }

  cells.push(cur.trim());
  return cells;
}

function isTableStart(lines: string[], i: number): boolean {
  if (i + 1 >= lines.length) return false;
  return lines[i].includes('|') && TABLE_SEP_RE.test(lines[i + 1]);
}

function isBlockStart(lines: string[], i: number): boolean {
  const line = lines[i];
  if (!line.trim()) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (matchSingleLineMath(line) !== null || MATH_FENCE_RE.test(line)) return true;
  if (/^#{1,6}\s+/.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (line.startsWith('>')) return true;
  if (matchListLine(line)) return true;
  if (isTableStart(lines, i)) return true;
  return false;
}

function parseList(
  lines: string[],
  startIdx: number,
  depth: number,
): { node: Extract<BlockNode, { kind: 'ol' | 'ul' | 'task_list' }>; nextIdx: number } {
  const first = matchListLine(lines[startIdx])!;
  const baseIndent = first.indent;
  const listKind = first.kind;
  const olStart = first.start ?? 1;

  const listItems: ListItem[] = [];
  const taskItems: TaskListItem[] = [];
  let i = startIdx;

  while (i < lines.length) {
    const cur = matchListLine(lines[i]);
    if (!cur || cur.kind !== listKind || cur.indent !== baseIndent) break;

    let itemText = cur.text;
    const children: BlockNode[] = [];
    i++;

    // Gather continuation lines and nested child lists belonging to this item
    while (i < lines.length) {
      let j = i;
      let sawBlank = false;
      while (j < lines.length && !lines[j].trim()) {
        sawBlank = true;
        j++;
      }
      if (j >= lines.length) {
        break;
      }

      const nextLine = lines[j];
      const nextList = matchListLine(nextLine);
      if (nextList) {
        if (nextList.indent > baseIndent && depth < MAX_BLOCK_DEPTH) {
          const sub = parseList(lines, j, depth + 1);
          children.push(sub.node);
          i = sub.nextIdx;
          continue;
        }
        // Same-level or outer-level list item ends this item's body
        break;
      }

      const nextInd = lineIndent(nextLine);
      if (!sawBlank && nextInd > baseIndent && !isBlockStart(lines, j)) {
        itemText += ' ' + nextLine.trim();
        i = j + 1;
        continue;
      }
      break;
    }

    if (listKind === 'task_list') {
      const taskItem: TaskListItem = {
        checked: Boolean(cur.checked),
        tokens: parseInline(itemText),
      };
      if (children.length > 0) taskItem.children = children;
      taskItems.push(taskItem);
    } else {
      listItems.push({ tokens: parseInline(itemText), children });
    }

    // Peek past blank lines to see if the next item continues this same list
    let k = i;
    while (k < lines.length && !lines[k].trim()) k++;
    if (k < lines.length) {
      const peek = matchListLine(lines[k]);
      if (peek && peek.kind === listKind && peek.indent === baseIndent) {
        i = k;
        continue;
      }
    }
    break;
  }

  if (listKind === 'task_list') {
    return { node: { kind: 'task_list', items: taskItems }, nextIdx: i };
  }
  if (listKind === 'ol') {
    return { node: { kind: 'ol', start: olStart, items: listItems }, nextIdx: i };
  }
  return { node: { kind: 'ul', items: listItems }, nextIdx: i };
}

export interface ParseMarkdownOptions {
  preserveLineBreaks?: boolean;
}

export function parseMarkdown(src: string, depth = 0, opts?: ParseMarkdownOptions): BlockNode[] {
  const lines = (src || '').replace(/\r\n/g, '\n').split('\n');
  const blocks: BlockNode[] = [];
  let todoIndex = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    const fenceOpen = line.match(FENCE_OPEN_RE);
    if (fenceOpen) {
      const fenceChar = fenceOpen[2][0];
      const fenceLen = fenceOpen[2].length;
      const lang = fenceOpen[3].trim();
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
      const buf: string[] = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      const closed = i < lines.length;
      if (closed) i++;
      const lowerLang = lang.toLowerCase();
      if (lowerLang === 'mermaid') {
        blocks.push(
          closed
            ? { kind: 'mermaid', text: buf.join('\n') }
            : { kind: 'mermaid', text: buf.join('\n'), unclosed: true },
        );
      } else if (lowerLang === 'todo' || lowerLang === 'todos') {
        blocks.push({ kind: 'todo', text: buf.join('\n'), todoIndex: todoIndex++ });
      } else {
        blocks.push({ kind: 'code', lang, text: buf.join('\n') });
      }
      continue;
    }

    const mSingleTex = matchSingleLineMath(line);
    if (mSingleTex !== null) {
      blocks.push({ kind: 'math_block', tex: mSingleTex });
      i++;
      continue;
    }

    const mFence = line.match(MATH_FENCE_RE);
    if (mFence) {
      const closeRe = mFence[1] === '\\[' ? MATH_BRACKET_CLOSE_RE : MATH_DOLLAR_CLOSE_RE;
      const buf: string[] = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      const closed = i < lines.length;
      if (closed) i++;
      const tex = buf.join('\n').trim();
      blocks.push(closed ? { kind: 'math_block', tex } : { kind: 'math_block', tex, unclosed: true });
      continue;
    }

    const hm = line.match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      blocks.push({ kind: 'heading', level: hm[1].length, tokens: parseInline(hm[2]) });
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ kind: 'hr' });
      i++;
      continue;
    }

    if (isTableStart(lines, i)) {
      const headerCells = splitTableRow(lines[i]).map((c) => parseInline(c));
      i += 2;
      const rows: InlineToken[][][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const rawCells = splitTableRow(lines[i]);
        while (rawCells.length < headerCells.length) rawCells.push('');
        rows.push(rawCells.slice(0, headerCells.length).map((c) => parseInline(c)));
        i++;
      }
      blocks.push({ kind: 'table', header: headerCells, rows });
      continue;
    }

    if (line.startsWith('>')) {
      const buf: string[] = [];
      while (i < lines.length && lines[i].startsWith('>')) {
        buf.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      const first = (buf[0] ?? '').trim();
      const cm = first.match(CALLOUT_RE);
      if (cm) {
        const calloutType = cm[1].toLowerCase() as CalloutType;
        const title = (cm[2] ?? '').trim() || calloutType.charAt(0).toUpperCase() + calloutType.slice(1);
        const body = buf.slice(1).join(' ').trim();
        blocks.push({ kind: 'callout', calloutType, title, tokens: parseInline(body) });
      } else {
        const innerMd = buf.join('\n');
        const innerBlocks = depth < MAX_BLOCK_DEPTH ? parseMarkdown(innerMd, depth + 1, opts) : undefined;
        blocks.push({
          kind: 'quote',
          tokens: parseInline(buf.join(' ')),
          ...(innerBlocks && innerBlocks.length > 0 ? { blocks: innerBlocks } : {}),
        });
      }
      continue;
    }

    if (matchListLine(line)) {
      const parsed = parseList(lines, i, depth);
      blocks.push(parsed.node);
      i = parsed.nextIdx;
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && !isBlockStart(lines, i)) {
      para.push(lines[i]);
      i++;
    }
    if (para.length) {
      if (opts?.preserveLineBreaks && para.length > 1) {
        const tokens: InlineToken[] = [];
        para.forEach((pl, idx) => {
          if (idx > 0) tokens.push({ kind: 'br' });
          tokens.push(...parseInline(pl));
        });
        blocks.push({ kind: 'paragraph', tokens });
      } else {
        blocks.push({ kind: 'paragraph', tokens: parseInline(para.join(' ')) });
      }
    } else {
      i++;
    }
  }

  return blocks;
}

export interface WrapEditResult {
  changeFrom: number;
  changeTo: number;
  insert: string;
  selFrom: number;
  selTo: number;
}

/** Pure helper for toggling inline Markdown wrappers while keeping the inner selection intact (U4-30). */
export function computeWrapEdit(
  doc: string,
  from: number,
  to: number,
  before: string,
  after: string,
): WrapEditResult {
  const sel = doc.slice(from, to);

  if (
    before.length > 0 &&
    after.length > 0 &&
    sel.length >= before.length + after.length &&
    sel.startsWith(before) &&
    sel.endsWith(after)
  ) {
    const isStarConflict =
      before === '*' &&
      after === '*' &&
      sel.startsWith('**') &&
      sel.endsWith('**') &&
      !(sel.startsWith('***') && sel.endsWith('***'));
    if (!isStarConflict) {
      const inner = sel.slice(before.length, sel.length - after.length);
      return {
        changeFrom: from,
        changeTo: to,
        insert: inner,
        selFrom: from,
        selTo: from + inner.length,
      };
    }
  }

  const hasBefore = from >= before.length && doc.slice(from - before.length, from) === before;
  const hasAfter = to + after.length <= doc.length && doc.slice(to, to + after.length) === after;
  if (hasBefore && hasAfter) {
    let matchesSurrounding = true;
    if (before === '*' && after === '*') {
      let bStars = 0;
      while (from - 1 - bStars >= 0 && doc[from - 1 - bStars] === '*') bStars++;
      let aStars = 0;
      while (to + aStars < doc.length && doc[to + aStars] === '*') aStars++;
      matchesSurrounding = bStars % 2 === 1 && aStars % 2 === 1;
    }
    if (matchesSurrounding) {
      const nextFrom = from - before.length;
      return {
        changeFrom: from - before.length,
        changeTo: to + after.length,
        insert: sel,
        selFrom: nextFrom,
        selTo: nextFrom + sel.length,
      };
    }
  }

  const insert = `${before}${sel}${after}`;
  const selFrom = from + before.length;
  const selTo = selFrom + sel.length;
  return {
    changeFrom: from,
    changeTo: to,
    insert,
    selFrom,
    selTo,
  };
}

export interface LineChangeSpec {
  from: number;
  to: number;
  insert: string;
}

/** Pure helper for toggling/replacing line prefixes across all selected lines (U4-30). */
export function computePrefixLinesChanges(
  lines: ReadonlyArray<{ from: number; text: string }>,
  prefix: string,
): LineChangeSpec[] {
  const headingMatch = prefix.match(/^(#{1,6})\s+$/);
  if (headingMatch) {
    const out: LineChangeSpec[] = [];
    for (const line of lines) {
      if (line.text.startsWith(prefix)) {
        out.push({ from: line.from, to: line.from + prefix.length, insert: '' });
      } else {
        const existing = line.text.match(/^#{1,6}\s+/);
        if (existing) {
          out.push({ from: line.from, to: line.from + existing[0].length, insert: prefix });
        } else {
          out.push({ from: line.from, to: line.from, insert: prefix });
        }
      }
    }
    return out;
  }

  const isTask = /^-\s+\[\s\]\s+$/.test(prefix);
  if (isTask) {
    const taskLineRe = /^(\s*)-\s+\[[ xX]\]\s+/;
    const allHave = lines.length > 0 && lines.every((l) => taskLineRe.test(l.text));
    const out: LineChangeSpec[] = [];
    for (const line of lines) {
      const m = line.text.match(taskLineRe);
      if (allHave && m) {
        out.push({ from: line.from + m[1].length, to: line.from + m[0].length, insert: '' });
      } else if (!m) {
        const lead = line.text.match(/^(\s*)/)?.[1].length ?? 0;
        out.push({ from: line.from + lead, to: line.from + lead, insert: prefix });
      }
    }
    return out;
  }

  const isQuote = prefix === '> ';
  if (isQuote) {
    const quoteLineRe = /^>\s?/;
    const allHave = lines.length > 0 && lines.every((l) => quoteLineRe.test(l.text));
    const out: LineChangeSpec[] = [];
    for (const line of lines) {
      const m = line.text.match(quoteLineRe);
      if (allHave && m) {
        out.push({ from: line.from, to: line.from + m[0].length, insert: '' });
      } else if (!m) {
        out.push({ from: line.from, to: line.from, insert: prefix });
      }
    }
    return out;
  }

  const allHave = lines.length > 0 && lines.every((l) => l.text.startsWith(prefix));
  return lines.map((line) =>
    allHave
      ? { from: line.from, to: line.from + prefix.length, insert: '' }
      : { from: line.from, to: line.from, insert: prefix },
  );
}

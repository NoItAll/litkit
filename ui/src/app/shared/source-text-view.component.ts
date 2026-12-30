import { Component, input, output } from '@angular/core';

export interface SourceTextLineRow {
  lineNo: number;
  text: string;
  speaker: string;
  isTurnStart: boolean;
  pageNo: number | null;
  isPageStart: boolean;
  blockKind?: 'table' | 'figure' | null;
  blockEdge?: 'start' | 'end' | null;
  blockLabel?: string;
  figureId?: string | null;
  aiDescription?: string | null;
}

export interface SourceTextCodePill {
  code_id: string;
  codebook_slug: string;
  path: string;
  owner: string;
  check_state: string;
}

export interface ParseSourceTextOptions {
  orig: string;
  md: string;
  blocks: readonly Record<string, unknown>[];
  figures?: readonly Record<string, unknown>[];
}

const PAGE_COMMENT_RE = /^<!--\s*page\s+(\d+)\s*-->$/i;
const LINE_COMMENT_RE = /^<!--\s*line\s+(\d+)\s*-->$/i;
const LITKIT_FIG_COMMENT_RE = /^<!--\s*litkit:([a-zA-Z0-9_-]+)(?:\s+[^>]*)?\s*-->$/i;
// Exact em-dash delimiters produced by backend `litkit.cleanup.wrap_float_block()`.
const BLOCK_START_RE = /^\[((?:Extended\s+Data\s+)?(?:Table|Figure|Image)[^\]]*)\s—\sstart\]$/i;
const BLOCK_END_RE = /^\[((?:Extended\s+Data\s+)?(?:Table|Figure|Image)[^\]]*)\s—\send\]$/i;

function classifyBlockLabel(label: string): 'table' | 'figure' {
  return /\b(?:table|tab\.?)\b/i.test(label) ? 'table' : 'figure';
}

function normFigLabel(s: string): string {
  return s
    .toLowerCase()
    .replace(/\bfigures?\b/g, 'fig')
    .replace(/\btables?\b/g, 'tab')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normMatchText(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function matchFigureForBlock(
  figures: readonly Record<string, unknown>[],
  blk: { figureId: string | null; label: string; pageNo: number | null; innerText: string },
): Record<string, unknown> | null {
  if (figures.length === 0) return null;
  if (blk.figureId) {
    const want = blk.figureId.trim().toLowerCase();
    const byId = figures.find((f) => String(f['fig_id'] ?? '').trim().toLowerCase() === want);
    if (byId) return byId;
  }
  const wantLbl = normFigLabel(blk.label);
  if (wantLbl) {
    const labelMatches = figures.filter((f) => {
      const fl = normFigLabel(String(f['label'] ?? ''));
      const fid = normFigLabel(String(f['fig_id'] ?? ''));
      return (fl !== '' && fl === wantLbl) || (fid !== '' && fid === wantLbl);
    });
    if (labelMatches.length > 0) {
      if (blk.pageNo !== null) {
        const samePage = labelMatches.find((f) => Number(f['page'] ?? 0) === blk.pageNo);
        if (samePage) return samePage;
      }
      return labelMatches[0];
    }
  }
  const innerNorm = normMatchText(blk.innerText);
  if (blk.pageNo !== null && innerNorm.length >= 10) {
    const samePageFigs = figures.filter((f) => Number(f['page'] ?? 0) === blk.pageNo);
    const byCap = samePageFigs.find((f) => {
      const cap = normMatchText(String(f['caption'] ?? ''));
      return cap.length >= 10 && (innerNorm.includes(cap) || cap.includes(innerNorm));
    });
    if (byCap) return byCap;
  }
  return null;
}

export function parseSourceTextLines(opts: ParseSourceTextOptions): SourceTextLineRow[] {
  const { orig, md, blocks, figures = [] } = opts;
  const speakerByLine = new Map<number, { speaker: string; isStart: boolean }>();
  for (const b of blocks) {
    const sp = String(b['speaker'] ?? '').trim();
    const ls = Number(b['line_start'] ?? 0);
    const le = Number(b['line_end'] ?? ls);
    if (sp && ls >= 1) {
      for (let ln = ls; ln <= Math.max(ls, le); ln++) {
        speakerByLine.set(ln, { speaker: sp, isStart: ln === ls });
      }
    }
  }
  if (orig) {
    const lines = orig.split(/\r\n|\r|\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.map((text, idx) => {
      const lineNo = idx + 1;
      const info = speakerByLine.get(lineNo);
      return {
        lineNo,
        text,
        speaker: info?.speaker ?? '',
        isTurnStart: Boolean(info?.isStart),
        pageNo: null,
        isPageStart: false,
        blockKind: null,
        blockEdge: null,
      };
    });
  }
  if (!md) return [];

  const out: SourceTextLineRow[] = [];
  const hasLineMarkers = /^<!--\s*line\s+\d+\s*-->$/im.test(md);
  let currentPage: number | null = null;
  let nextIsPageStart = false;
  let lineNo = 0;
  let pendingLineNo: number | null = null;
  let pendingFigureId: string | null = null;

  interface ActiveBlock {
    kind: 'table' | 'figure';
    label: string;
    figureId: string | null;
    pageNo: number | null;
    startRowIdx: number;
    innerTexts: string[];
  }
  let activeBlock: ActiveBlock | null = null;
  const completedFigureBlocks: Array<{
    startRowIdx: number;
    endRowIdx: number;
    figureId: string | null;
    label: string;
    pageNo: number | null;
    innerText: string;
  }> = [];

  const finalizeActiveFigure = (endIdx: number) => {
    if (activeBlock && activeBlock.kind === 'figure' && endIdx >= activeBlock.startRowIdx) {
      completedFigureBlocks.push({
        startRowIdx: activeBlock.startRowIdx,
        endRowIdx: endIdx,
        figureId: activeBlock.figureId,
        label: activeBlock.label,
        pageNo: activeBlock.pageNo,
        innerText: activeBlock.innerTexts.join(' '),
      });
    }
  };

  const rawLines = md.split(/\r?\n/);

  // Pre-scan each page segment (bounded by `<!-- page N -->`) so a float block
  // only opens when a matching `[<exact same label> — end]` appears later on that same page.
  const pairedStarts = new Map<number, string>();
  const pairedEnds = new Map<number, string>();
  let segStart = 0;
  while (segStart < rawLines.length) {
    let segEnd = segStart;
    while (segEnd < rawLines.length) {
      if (segEnd > segStart && PAGE_COMMENT_RE.test(rawLines[segEnd].trim())) break;
      segEnd++;
    }
    for (let i = segStart; i < segEnd; i++) {
      const mStart = rawLines[i].trim().match(BLOCK_START_RE);
      if (!mStart) continue;
      const startLabel = mStart[1].trim();
      let matchedEnd = -1;
      for (let j = i + 1; j < segEnd; j++) {
        const mEnd = rawLines[j].trim().match(BLOCK_END_RE);
        if (mEnd && mEnd[1].trim() === startLabel) {
          matchedEnd = j;
          break;
        }
      }
      if (matchedEnd !== -1) {
        pairedStarts.set(i, startLabel);
        pairedEnds.set(matchedEnd, startLabel);
        i = matchedEnd;
      }
    }
    segStart = segEnd;
  }

  for (let rawIdx = 0; rawIdx < rawLines.length; rawIdx++) {
    const rawLine = rawLines[rawIdx];
    const trimmed = rawLine.trim();
    const pageMatch = trimmed.match(PAGE_COMMENT_RE);
    if (pageMatch) {
      currentPage = Number(pageMatch[1]);
      nextIsPageStart = true;
      pendingFigureId = null;
      continue;
    }
    const lineMatch = trimmed.match(LINE_COMMENT_RE);
    if (lineMatch) {
      pendingLineNo = Number(lineMatch[1]);
      continue;
    }
    const figCommentMatch = trimmed.match(LITKIT_FIG_COMMENT_RE);
    if (figCommentMatch) {
      const fid = figCommentMatch[1];
      if (activeBlock && activeBlock.kind === 'figure') {
        activeBlock.figureId = fid;
        for (let i = activeBlock.startRowIdx; i < out.length; i++) {
          out[i].figureId = fid;
        }
      } else {
        pendingFigureId = fid;
      }
      continue;
    }
    if (hasLineMarkers && pendingLineNo === null && trimmed === '') {
      continue;
    }

    const candidate = pendingLineNo ?? (lineNo + 1);
    const rowLineNo = candidate > lineNo ? candidate : lineNo + 1;
    lineNo = rowLineNo;
    pendingLineNo = null;
    const info = speakerByLine.get(rowLineNo);

    const pairedStartLabel = pairedStarts.get(rawIdx);
    if (pairedStartLabel !== undefined) {
      const label = pairedStartLabel;
      const kind = classifyBlockLabel(label);
      const figId = kind === 'figure' ? pendingFigureId : null;
      pendingFigureId = null;
      out.push({
        lineNo: rowLineNo,
        text: rawLine,
        speaker: info?.speaker ?? '',
        isTurnStart: Boolean(info?.isStart),
        pageNo: currentPage,
        isPageStart: nextIsPageStart,
        blockKind: kind,
        blockEdge: 'start',
        blockLabel: label,
        figureId: figId,
      });
      activeBlock = {
        kind,
        label,
        figureId: figId,
        pageNo: currentPage,
        startRowIdx: out.length - 1,
        innerTexts: [],
      };
      nextIsPageStart = false;
      continue;
    }

    const pairedEndLabel = pairedEnds.get(rawIdx);
    if (pairedEndLabel !== undefined && activeBlock && activeBlock.label === pairedEndLabel) {
      const endKind = activeBlock.kind;
      const endLabel = activeBlock.label;
      const endFigId = activeBlock.figureId;
      pendingFigureId = null;
      out.push({
        lineNo: rowLineNo,
        text: rawLine,
        speaker: info?.speaker ?? '',
        isTurnStart: Boolean(info?.isStart),
        pageNo: currentPage,
        isPageStart: nextIsPageStart,
        blockKind: endKind,
        blockEdge: 'end',
        blockLabel: endLabel,
        figureId: endFigId,
      });
      finalizeActiveFigure(out.length - 1);
      activeBlock = null;
      nextIsPageStart = false;
      continue;
    }

    if (trimmed !== '') {
      pendingFigureId = null;
    }
    if (activeBlock && trimmed !== '') {
      activeBlock.innerTexts.push(trimmed);
    }
    out.push({
      lineNo: rowLineNo,
      text: rawLine,
      speaker: info?.speaker ?? '',
      isTurnStart: Boolean(info?.isStart),
      pageNo: currentPage,
      isPageStart: nextIsPageStart,
      blockKind: activeBlock ? activeBlock.kind : null,
      blockEdge: null,
      blockLabel: activeBlock ? activeBlock.label : undefined,
      figureId: activeBlock ? activeBlock.figureId : null,
    });
    nextIsPageStart = false;
  }

  if (activeBlock) {
    finalizeActiveFigure(out.length - 1);
  }

  if (figures.length > 0) {
    for (const blk of completedFigureBlocks) {
      const matched = matchFigureForBlock(figures, blk);
      if (!matched) continue;
      const resolvedId = String(matched['fig_id'] ?? blk.figureId ?? '').trim() || null;
      if (resolvedId) {
        for (let i = blk.startRowIdx; i <= blk.endRowIdx; i++) {
          out[i].figureId = resolvedId;
        }
      }
      const desc = String(matched['ai_description'] ?? '').trim();
      if (desc) {
        out[blk.endRowIdx].aiDescription = desc;
      }
    }
  }

  return out;
}

@Component({
  selector: 'lk-source-text-view',
  standalone: true,
  template: `
    @if (contentError() && lines().length === 0) {
      <div class="empty">
        Could not load document text.
        <button type="button" class="link-btn" (click)="retryLoad.emit()">Retry</button>
      </div>
    } @else if (lines().length === 0) {
      <div class="empty">No extracted text available for this document yet.</div>
    } @else {
      <div class="text-doc prose" [class.has-speakers]="hasSpeakers()">
        @for (row of lines(); track row.lineNo) {
          @let pills = pillsForLine(row.lineNo);
          @let lineAnns = annotationsByLine().get(row.lineNo) ?? [];
          @if (row.isPageStart && row.pageNo) {
            <div class="text-page-sep mono muted" [attr.data-page-sep]="row.pageNo">{{ formatSeparator()(row.pageNo) }}</div>
          }
          @if (row.blockEdge === 'end' && row.aiDescription) {
            <div
              class="fig-vlm-block"
              [attr.data-figure-id]="row.figureId || null"
              aria-label="AI image description (lead only, not quotable)"
              (mouseup)="$event.stopPropagation()"
            >
              <span class="fig-vlm-badge">AI image description · lead only (not quotable)</span>
              <p class="fig-vlm-text">{{ row.aiDescription }}</p>
            </div>
          }
          <div
            [class]="'text-line' + (lineAnns.length > 0 ? ' line-hl-' + String(lineAnns[0]['color'] || 'yellow') : '')"
            [class.turn-start]="row.isTurnStart"
            [class.block-table]="row.blockKind === 'table'"
            [class.block-figure]="row.blockKind === 'figure'"
            [class.block-edge-start]="row.blockEdge === 'start'"
            [class.block-edge-end]="row.blockEdge === 'end'"
            [class.line-coded]="pills.length > 0"
            [class.line-hl-focused]="isLineAnnFocused(lineAnns)"
            [attr.data-line]="row.lineNo"
            [attr.data-page]="row.pageNo"
            [attr.data-speaker]="row.speaker"
            [attr.data-block-kind]="row.blockKind || null"
            [attr.data-block-edge]="row.blockEdge || null"
            [attr.data-figure-id]="row.figureId || null"
            [class.search-line-active]="activeSearchLine() === row.lineNo || focusedLine() === row.lineNo"
          >
            <span class="line-no mono muted">{{ row.lineNo }}</span>
            @if (hasSpeakers()) {
              <span class="line-speaker">
                @if (row.isTurnStart && row.speaker) {
                  <span class="speaker-pill">{{ row.speaker }}</span>
                }
              </span>
            }
            <span class="line-body">{{ row.text || ' ' }}</span>
            @if (pills.length > 0 || lineAnns.length > 0) {
              <span class="line-codes" (mouseup)="$event.stopPropagation()">
                @for (a of lineAnns; track String(a['id'])) {
                  <button
                    type="button"
                    [class]="'hl-line-badge hl-badge-' + String(a['color'] || 'yellow') + (a['owner'] === 'agent' ? ' hl-badge-ai' : '')"
                    [title]="a['note'] ? String(a['note']) : (a['owner'] === 'agent' ? 'Open AI annotation note' : 'Open annotation note')"
                    (click)="focusAnnotation.emit({ ann: a, event: $event })"
                  >
                    {{ a['owner'] === 'agent' ? (a['note'] ? 'AI Note' : 'AI Annotation') : (a['note'] ? 'Note' : 'Annotation') }}
                  </button>
                }
                @for (p of pills; track p.code_id + $index) {
                  <button
                    type="button"
                    class="code-pill"
                    [class.code-pill-ai]="p.owner !== 'human'"
                    [title]="p.codebook_slug + ': ' + p.path"
                    (click)="codePillClick.emit(p)"
                  >
                    {{ p.path }}
                  </button>
                }
              </span>
            }
          </div>
          @if (row.blockEdge !== 'end' && row.aiDescription) {
            <div
              class="fig-vlm-block"
              [attr.data-figure-id]="row.figureId || null"
              aria-label="AI image description (lead only, not quotable)"
              (mouseup)="$event.stopPropagation()"
            >
              <span class="fig-vlm-badge">AI image description · lead only (not quotable)</span>
              <p class="fig-vlm-text">{{ row.aiDescription }}</p>
            </div>
          }
        }
      </div>
    }
  `,
  styles: [`
    .text-doc {
      max-width: 840px;
      margin: 0 auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 1.25rem 1.4rem;
    }
    .text-line {
      display: grid;
      grid-template-columns: 40px minmax(0, 1fr) auto;
      gap: 0.65rem;
      padding: 0.1rem 0.25rem;
      align-items: start;
      border-radius: 3px;
    }
    .text-doc.has-speakers .text-line {
      grid-template-columns: 40px 104px minmax(0, 1fr) auto;
    }
    .text-line.turn-start { margin-top: 0.35rem; }
    .text-line.block-table {
      border-left: 3px solid var(--accent);
      background: color-mix(in srgb, var(--surface-2) 52%, transparent);
      border-radius: 0;
      padding-left: 0.5rem;
      padding-right: 0.5rem;
    }
    .text-line.block-figure {
      border-left: 3px solid var(--stale-fg);
      background: color-mix(in srgb, var(--stale-bg) 38%, transparent);
      border-radius: 0;
      padding-left: 0.5rem;
      padding-right: 0.5rem;
    }
    .text-line.block-edge-start {
      margin-top: 0.55rem;
      padding-top: 0.28rem;
      padding-bottom: 0.24rem;
      border-top: 1px solid var(--border);
      border-right: 1px solid var(--border);
      border-radius: 0 5px 0 0;
      background: var(--surface-2);
    }
    .text-line.block-edge-start .line-body {
      font-family: var(--font-ui);
      font-size: 0.76rem;
      font-weight: 650;
      letter-spacing: 0.02em;
      color: var(--accent);
    }
    .text-line.block-figure.block-edge-start .line-body {
      color: var(--stale-fg);
    }
    .text-line.block-edge-end {
      margin-bottom: 0.55rem;
      padding-top: 0.22rem;
      padding-bottom: 0.26rem;
      border-bottom: 1px solid var(--border);
      border-right: 1px solid var(--border);
      border-radius: 0 0 5px 0;
      background: var(--surface-2);
    }
    .text-line.block-edge-end .line-body {
      font-family: var(--font-ui);
      font-size: 0.74rem;
      font-weight: 550;
      color: var(--muted);
    }
    .fig-vlm-block {
      margin: 0;
      padding: 0.4rem 0.65rem 0.45rem calc(40px + 0.65rem + 0.5rem);
      border-left: 3px solid var(--stale-fg);
      border-right: 1px solid var(--border);
      background: color-mix(in srgb, var(--stale-bg) 55%, var(--surface));
      user-select: none;
      -webkit-user-select: none;
    }
    .fig-vlm-badge {
      display: inline-block;
      font-family: var(--font-ui);
      font-size: 0.69rem;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--stale-fg);
      margin-bottom: 0.16rem;
    }
    .fig-vlm-text {
      margin: 0;
      font-family: var(--font-ui);
      font-size: 0.82rem;
      line-height: 1.46;
      color: var(--text);
    }
    .text-line.line-coded { background: color-mix(in srgb, var(--accent-soft) 55%, transparent); }
    .text-line.line-hl-yellow { background: var(--hl-yellow); }
    .text-line.line-hl-green { background: var(--hl-green); }
    .text-line.line-hl-red { background: var(--hl-red); }
    .text-line.line-hl-blue { background: var(--hl-blue); }
    .text-line.line-hl-focused { outline: 2px solid var(--accent); outline-offset: -1px; }
    .text-line.search-line-active { background: var(--accent-soft); border-radius: 3px; }
    .text-page-sep {
      font-size: 0.72rem;
      padding: 0.4rem 0.25rem 0.2rem;
      margin-top: 0.45rem;
      border-top: 1px dashed var(--border);
      user-select: none;
    }
    .text-page-sep:first-child { margin-top: 0; border-top: 0; }
    .hl-line-badge {
      font-size: 0.68rem;
      padding: 0.08rem 0.42rem;
      min-height: 0;
      border-radius: 999px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--text);
      line-height: 1.3;
      cursor: pointer;
    }
    .hl-badge-yellow { border-color: #d4ad00; background: var(--hl-yellow); }
    .hl-badge-green { border-color: #2eb860; background: var(--hl-green); }
    .hl-badge-red { border-color: #dd4a4a; background: var(--hl-red); }
    .hl-badge-blue { border-color: #3d7fe0; background: var(--hl-blue); }
    .hl-badge-ai { border-style: dashed; }
    .line-no { text-align: right; user-select: none; font-size: 0.74rem; padding-top: 0.2rem; }
    .line-speaker { user-select: none; text-align: right; padding-top: 0.12rem; }
    .speaker-pill {
      display: inline-block;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.72rem;
      font-weight: 650;
      padding: 0.06rem 0.42rem;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text);
    }
    .line-body { white-space: pre-wrap; word-break: break-word; }
    .line-codes {
      user-select: none;
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 4px;
      max-width: 240px;
    }
    .code-pill {
      font-size: 0.68rem;
      padding: 0.08rem 0.42rem;
      border-radius: 999px;
      border: 1px solid var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
      line-height: 1.3;
      max-width: 220px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .code-pill.code-pill-ai {
      border-style: dashed;
      border-color: var(--warn-fg);
      background: var(--warn-bg);
      color: var(--warn-fg);
    }
  `],
})
export class SourceTextViewComponent {
  readonly String = String;

  readonly lines = input<SourceTextLineRow[]>([]);
  readonly hasSpeakers = input<boolean>(false);
  readonly contentError = input<string>('');
  readonly activeSearchLine = input<number | null>(null);
  readonly focusedLine = input<number | null>(null);
  readonly annotationsByLine = input<Map<number, Record<string, unknown>[]>>(new Map());
  readonly codedLines = input<Record<number, SourceTextCodePill[]>>({});
  readonly activeNoteAnnId = input<string>('');
  readonly highlightedAnnId = input<string>('');
  readonly formatSeparator = input.required<(pageNo: number) => string>();

  readonly retryLoad = output<void>();
  readonly focusAnnotation = output<{ ann: Record<string, unknown>; event: Event }>();
  readonly codePillClick = output<SourceTextCodePill>();

  pillsForLine(lineNo: number): SourceTextCodePill[] {
    return this.codedLines()[lineNo] ?? [];
  }

  isLineAnnFocused(anns: Record<string, unknown>[]): boolean {
    const active = this.activeNoteAnnId();
    const hl = this.highlightedAnnId();
    return anns.some((a) => {
      const id = String(a['id']);
      return id === active || id === hl;
    });
  }
}

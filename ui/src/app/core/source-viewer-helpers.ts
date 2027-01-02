import type { SourceTextLineRow } from '../shared/source-text-view.component';

export type ViewerMode = 'paper' | 'grading';
export type AutoSelectMode = 'off' | 'note' | 'code';
export type PdfLayout = 'scroll' | 'page';

export interface SourceSearchHit {
  index: number;
  page: number | null;
  line: number | null;
  snippet: string;
  match_start: number;
  match_end: number;
  score?: number | null;
  cosine?: number | null;
  section?: string;
  block_id?: string;
}

export interface ExtractedTextSelection {
  text: string;
  page: number | null;
  startLine: number | null;
  endLine: number | null;
  speaker: string;
}

export const MIN_PDF_ZOOM = 50;
export const MAX_PDF_ZOOM = 300;
export const DEFAULT_PDF_ZOOM = 100;
export const PDF_ZOOM_STEP = 10;
export const PDF_BASE_WIDTH_PX = 720;
export const MIN_PDF_FIT_WIDTH_PX = 200;
export const PDF_ZOOM_STORAGE_KEY = 'litkit-pdf-zoom';
export const PDF_AUTOFIT_STORAGE_KEY = 'litkit-pdf-autofit';
export const AUTO_NOTE_STORAGE_KEY = 'litkit-auto-note';
export const AUTO_MODE_STORAGE_KEY = 'litkit-auto-mode';

export function clampPdfZoom(raw: number): number {
  if (!Number.isFinite(raw)) return DEFAULT_PDF_ZOOM;
  return Math.max(MIN_PDF_ZOOM, Math.min(MAX_PDF_ZOOM, Math.round(raw)));
}

export function parsePageAspectRatio(css: string): number {
  const parts = String(css ?? '').split('/');
  if (parts.length === 2) {
    const w = Number(parts[0].trim());
    const h = Number(parts[1].trim());
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return w / h;
    }
  }
  return 8.5 / 11;
}

export function computeAutoFitWidthPx(opts: {
  containerWidth: number;
  containerHeight: number;
  layout: PdfLayout;
  aspectRatio: number;
  padX?: number;
  padY?: number;
}): number | null {
  const padX = Number.isFinite(opts.padX) ? Math.max(0, opts.padX!) : 32;
  const padY = Number.isFinite(opts.padY) ? Math.max(0, opts.padY!) : 32;
  const availW = opts.containerWidth - padX - 4;
  if (!Number.isFinite(availW) || availW <= 0) return null;
  if (opts.layout === 'page' && Number.isFinite(opts.containerHeight) && opts.containerHeight > 0) {
    const availH = opts.containerHeight - padY - 4;
    if (availH > 0) {
      const ratio = Number.isFinite(opts.aspectRatio) && opts.aspectRatio > 0 ? opts.aspectRatio : 8.5 / 11;
      const byHeight = availH * ratio;
      return Math.max(MIN_PDF_FIT_WIDTH_PX, Math.floor(Math.min(availW, byHeight)));
    }
  }
  return Math.max(MIN_PDF_FIT_WIDTH_PX, Math.floor(availW));
}

export function readZoomDefault(): number {
  try {
    const saved = localStorage.getItem(PDF_ZOOM_STORAGE_KEY);
    if (!saved) return DEFAULT_PDF_ZOOM;
    const parsed = Number(saved);
    return Number.isFinite(parsed) ? clampPdfZoom(parsed) : DEFAULT_PDF_ZOOM;
  } catch {
    return DEFAULT_PDF_ZOOM;
  }
}

export function readAutoFitDefault(): boolean {
  try {
    return localStorage.getItem(PDF_AUTOFIT_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function readAutoModeDefault(): AutoSelectMode {
  try {
    const saved = localStorage.getItem(AUTO_MODE_STORAGE_KEY);
    if (saved === 'off' || saved === 'note' || saved === 'code') return saved;
    return localStorage.getItem(AUTO_NOTE_STORAGE_KEY) === '0' ? 'off' : 'note';
  } catch {
    return 'note';
  }
}

export function persistAutoMode(mode: AutoSelectMode): void {
  try {
    localStorage.setItem(AUTO_MODE_STORAGE_KEY, mode);
    localStorage.setItem(AUTO_NOTE_STORAGE_KEY, mode === 'note' ? '1' : '0');
  } catch {
    // Ignore storage errors
  }
}

export function mapAnnotationsByLine(
  lines: readonly SourceTextLineRow[],
  sourceBlocks: readonly Record<string, unknown>[],
  annotations: readonly Record<string, unknown>[],
): Map<number, Record<string, unknown>[]> {
  const map = new Map<number, Record<string, unknown>[]>();
  if (lines.length === 0) return map;
  const blocksById = new Map<string, Record<string, unknown>>();
  for (const b of sourceBlocks) {
    const bid = String(b['block_id'] ?? '');
    if (bid) blocksById.set(bid, b);
  }
  const maxLineNo = lines.reduce((acc, r) => (r.lineNo > acc ? r.lineNo : acc), 0);
  const addToRange = (start: number, end: number, ann: Record<string, unknown>) => {
    const lo = Math.max(1, start);
    const hi = Math.min(maxLineNo, Math.max(lo, end));
    for (let ln = lo; ln <= hi; ln++) {
      let list = map.get(ln);
      if (!list) {
        list = [];
        map.set(ln, list);
      }
      list.push(ann);
    }
  };
  const rangeMatchesPage = (start: number, end: number, pageNo: number): boolean => {
    const hi = Math.max(start, end);
    let matched = false;
    for (const r of lines) {
      if (r.lineNo >= start && r.lineNo <= hi) {
        if (r.pageNo !== pageNo) return false;
        matched = true;
      }
    }
    return matched;
  };
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  for (const a of annotations) {
    const annPage = Number(a['page'] ?? 0);
    const hasRects = Array.isArray(a['rects']) && a['rects'].length > 0;
    const sec = String(a['section'] ?? '').trim();
    const secMatch = sec.match(/^l\.(\d+)(?:[-–](\d+))?$/);
    if (secMatch) {
      const secStart = Number(secMatch[1]);
      const secEnd = secMatch[2] ? Number(secMatch[2]) : secStart;
      const canUseSec = !(annPage >= 1) || (!hasRects && rangeMatchesPage(secStart, secEnd, annPage));
      if (canUseSec) {
        addToRange(secStart, secEnd, a);
        continue;
      }
    }
    const bid = String(a['block_id'] ?? '').trim();
    if (bid && blocksById.has(bid)) {
      const blk = blocksById.get(bid)!;
      const ls = Number(blk['line_start'] ?? 0);
      const le = Number(blk['line_end'] ?? ls);
      if (ls >= 1) {
        addToRange(ls, le, a);
        continue;
      }
    }
    const needle = norm(String(a['text'] ?? ''));
    if (!needle) continue;
    const scoped = annPage >= 1 ? lines.filter((r) => r.pageNo === annPage) : lines;
    const searchRows = scoped.length > 0 ? scoped : lines;
    const shortNeedle = needle.length > 48 ? needle.slice(0, 48).trim() : needle;
    const matchedLines: number[] = [];
    for (const r of searchRows) {
      const lnNorm = norm(r.text);
      if (!lnNorm) continue;
      if (lnNorm.includes(shortNeedle) || (lnNorm.length >= 16 && needle.includes(lnNorm))) {
        matchedLines.push(r.lineNo);
      }
    }
    if (matchedLines.length > 0) {
      addToRange(matchedLines[0], matchedLines[matchedLines.length - 1], a);
    }
  }
  return map;
}

export function localDehyphenatedSearch(
  lines: readonly SourceTextLineRow[],
  q: string,
): SourceSearchHit[] {
  if (lines.length === 0) return [];
  const norm = (s: string) => s.toLowerCase().replace(/-\s+/g, '');
  const needle = norm(q);
  if (!needle) return [];
  const hits: SourceSearchHit[] = [];
  for (let i = 0; i < lines.length && hits.length < 200; i++) {
    const cur = lines[i];
    const next = lines[i + 1];
    const combined = cur.text.trimEnd().endsWith('-') && next
      ? `${cur.text.trimEnd().slice(0, -1)}${next.text.trimStart()}`
      : cur.text;
    const pos = combined.toLowerCase().indexOf(needle);
    if (pos >= 0) {
      const start = Math.max(0, pos - 40);
      const end = Math.min(combined.length, pos + needle.length + 60);
      hits.push({
        index: hits.length,
        page: cur.pageNo,
        line: cur.lineNo,
        snippet: combined.slice(start, end),
        match_start: pos - start,
        match_end: pos - start + needle.length,
      });
    }
  }
  return hits;
}

export function extractTextSelectionFromRange(
  range: Range,
  container: HTMLElement,
): ExtractedTextSelection | 'ignore' | null {
  if (!container.contains(range.commonAncestorContainer)) return 'ignore';
  const startEl = range.startContainer instanceof HTMLElement ? range.startContainer : range.startContainer.parentElement;
  const endEl = range.endContainer instanceof HTMLElement ? range.endContainer : range.endContainer.parentElement;
  if (startEl?.closest('.fig-vlm-block') && endEl?.closest('.fig-vlm-block')) {
    return null;
  }

  const frag = range.cloneContents();
  frag
    .querySelectorAll('.fig-vlm-block, .text-page-sep, .line-no, .line-codes, .line-speaker')
    .forEach((el) => el.remove());
  const bodies = Array.from(frag.querySelectorAll('.line-body'));
  if (bodies.length === 0 && (startEl?.closest('.fig-vlm-block') || endEl?.closest('.fig-vlm-block'))) {
    return null;
  }
  const text = (bodies.length > 0 ? bodies.map((el) => el.textContent ?? '').join('\n') : (frag.textContent ?? '')).trim();
  if (!text) return null;

  const startLineEl = startEl?.closest<HTMLElement>('.text-line[data-line]');
  const endLineEl = endEl?.closest<HTMLElement>('.text-line[data-line]');
  const primaryLineEl = startLineEl ?? endLineEl;
  const startLine = primaryLineEl ? (Number(primaryLineEl.dataset['line'] ?? 0) || null) : null;
  let endLine = endLineEl ? (Number(endLineEl.dataset['line'] ?? 0) || startLine) : startLine;
  // Triple-click places endContainer at offset 0 of the next line; step back by 1 line.
  if (startLine && endLine && endLine > startLine && range.endOffset === 0) {
    endLine -= 1;
  }
  const page = primaryLineEl?.dataset['page'] ? (Number(primaryLineEl.dataset['page']) || null) : null;
  const speaker = primaryLineEl?.dataset['speaker'] ?? '';
  return { text, page, startLine, endLine, speaker };
}

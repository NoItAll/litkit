export interface AbstractSegment {
  text: string;
  highlight: boolean;
}

export interface AbstractPreview {
  hasAbstract: boolean;
  hasMatch: boolean;
  truncated: boolean;
  snippetSegments: AbstractSegment[];
  fullSegments: AbstractSegment[];
}

interface Span {
  start: number;
  end: number;
}

const ABBREV_RE =
  /(?:\b(?:et\s+al|e\.g|i\.e|fig|figs|eq|eqs|tab|sec|dr|prof|mr|mrs|ms|vs|cf|no|vol|pp|p|st|al|inc|ltd|dept|univ|approx|est|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)|\b[A-Z])\.$/i;

function foldWithIndexMap(text: string): { folded: string; map: number[] } {
  const chars: string[] = [];
  const map: number[] = [];
  let prevSpace = true;
  for (let i = 0; i < text.length; i++) {
    let ch = text[i].toLowerCase();
    if (ch === '\u2018' || ch === '\u2019') ch = "'";
    else if (ch === '\u201c' || ch === '\u201d') ch = '"';
    else if (ch === '\u2013' || ch === '\u2014') ch = '-';
    if (/\s/.test(ch)) {
      if (!prevSpace) {
        chars.push(' ');
        map.push(i);
        prevSpace = true;
      }
    } else {
      for (const c of ch) {
        chars.push(c);
        map.push(i);
      }
      prevSpace = false;
    }
  }
  if (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop();
    map.pop();
  }
  return { folded: chars.join(''), map };
}

export function splitAbstractSentences(text: string): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const out: string[] = [];
  const re = /[.!?]+(?:["'”’)\]]*)?(?=\s+|$)/g;
  let start = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    const end = m.index + m[0].length;
    if (end < clean.length && !/\s/.test(clean[end])) continue;
    const cand = clean.slice(start, end).trim();
    if (!cand) continue;
    if (cand.endsWith('.') && ABBREV_RE.test(cand)) continue;
    out.push(cand);
    start = end;
    while (start < clean.length && /\s/.test(clean[start])) start++;
  }
  if (start < clean.length) {
    const tail = clean.slice(start).trim();
    if (tail) out.push(tail);
  }
  return out;
}

export function findHighlightSpans(abstractText: string, reason: string): Span[] {
  const abs = abstractText || '';
  const rsn = (reason || '').trim();
  if (!abs.trim() || !rsn) return [];
  const { folded: absFold, map } = foldWithIndexMap(abs);
  if (!absFold) return [];

  const locate = (needle: string): Span | null => {
    const clean = needle.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
    if (clean.length < 12) return null;
    const { folded: nFold } = foldWithIndexMap(clean);
    if (nFold.length < 12) return null;
    const pos = absFold.indexOf(nFold);
    if (pos < 0) return null;
    const origStart = map[pos];
    const origEnd = map[pos + nFold.length - 1] + 1;
    return { start: origStart, end: origEnd };
  };

  const raw: Span[] = [];
  const whole = locate(rsn);
  if (whole) {
    raw.push(whole);
  } else {
    const quoteRe = /["“]([^"”]{12,})["”]/g;
    let qm: RegExpExecArray | null;
    while ((qm = quoteRe.exec(rsn)) !== null) {
      const hit = locate(qm[1]);
      if (hit) raw.push(hit);
    }
    for (const sent of splitAbstractSentences(rsn)) {
      const hit = locate(sent);
      if (hit) {
        raw.push(hit);
      } else {
        for (const part of sent.split(/[;:]\s+/)) {
          const phit = locate(part);
          if (phit) raw.push(phit);
        }
      }
    }
  }

  if (raw.length === 0) return [];
  raw.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Span[] = [{ ...raw[0] }];
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1];
    if (raw[i].start <= prev.end + 2) {
      prev.end = Math.max(prev.end, raw[i].end);
    } else {
      merged.push({ ...raw[i] });
    }
  }
  return merged;
}

function sliceToSegments(text: string, spans: Span[], winStart: number, winEnd: number): AbstractSegment[] {
  const segs: AbstractSegment[] = [];
  let cursor = winStart;
  for (const sp of spans) {
    if (sp.end <= winStart || sp.start >= winEnd) continue;
    const s = Math.max(sp.start, winStart);
    const e = Math.min(sp.end, winEnd);
    if (s > cursor) {
      segs.push({ text: text.slice(cursor, s), highlight: false });
    }
    if (e > s) {
      segs.push({ text: text.slice(s, e), highlight: true });
    }
    cursor = Math.max(cursor, e);
  }
  if (cursor < winEnd) {
    segs.push({ text: text.slice(cursor, winEnd), highlight: false });
  }
  return segs;
}

function snapLeftToWord(text: string, pos: number): number {
  if (pos <= 0) return 0;
  let i = pos;
  while (i > 0 && !/\s/.test(text[i - 1])) i--;
  return i;
}

function snapRightToWord(text: string, pos: number): number {
  if (pos >= text.length) return text.length;
  let i = pos;
  while (i < text.length && !/\s/.test(text[i])) i++;
  return i;
}

/**
 * Build a safe segment list for displaying a compact annotated abstract snippet
 * (highlighting verbatim spans from `reason`) plus the full highlighted abstract.
 */
export function buildAbstractPreview(
  abstractText: string,
  reason: string,
  options: { contextChars?: number; fallbackSnippetChars?: number } = {},
): AbstractPreview {
  const abs = (abstractText || '').trim();
  if (!abs) {
    return { hasAbstract: false, hasMatch: false, truncated: false, snippetSegments: [], fullSegments: [] };
  }
  const contextChars = options.contextChars ?? 90;
  const fallbackSnippetChars = options.fallbackSnippetChars ?? 220;
  const spans = findHighlightSpans(abs, reason);
  const fullSegments = sliceToSegments(abs, spans, 0, abs.length);

  if (spans.length === 0) {
    const truncated = abs.length > fallbackSnippetChars + 24;
    if (!truncated) {
      return { hasAbstract: true, hasMatch: false, truncated: false, snippetSegments: fullSegments, fullSegments };
    }
    const end = snapRightToWord(abs, fallbackSnippetChars);
    const snippetSegments: AbstractSegment[] = [{ text: abs.slice(0, end).trimEnd() + '…', highlight: false }];
    return { hasAbstract: true, hasMatch: false, truncated: true, snippetSegments, fullSegments };
  }

  const firstStart = spans[0].start;
  const lastEnd = spans[spans.length - 1].end;
  let winStart = Math.max(0, firstStart - contextChars);
  let winEnd = Math.min(abs.length, lastEnd + contextChars);

  // If the highlighted spans are very far apart, focus the compact snippet around the primary span
  if (winEnd - winStart > 560) {
    winStart = Math.max(0, firstStart - contextChars);
    winEnd = Math.min(abs.length, spans[0].end + contextChars);
  }

  if (winStart > 0) winStart = snapLeftToWord(abs, winStart);
  if (winEnd < abs.length) winEnd = snapRightToWord(abs, winEnd);
  if (winStart < 24) winStart = 0;
  if (abs.length - winEnd < 24) winEnd = abs.length;

  const truncated = winStart > 0 || winEnd < abs.length;
  const snippetSegments = sliceToSegments(abs, spans, winStart, winEnd);
  if (winStart > 0) {
    snippetSegments.unshift({ text: '…', highlight: false });
  }
  if (winEnd < abs.length) {
    snippetSegments.push({ text: '…', highlight: false });
  }

  return { hasAbstract: true, hasMatch: true, truncated, snippetSegments, fullSegments };
}

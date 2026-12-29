/**
 * Pure PDF word-box geometry, dehyphenation, line-rect merging, and quote/search matching helpers.
 */

export type WordBox = [number, number, number, number, string];

export interface LogicalWord {
  norm: string;
  raw: string;
  text: string;
  y0: number;
  boxes: WordBox[];
}

export function normSearchWord(w: string): string {
  return w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function isHyphenWrap(cur: WordBox, next: WordBox | undefined): next is WordBox {
  return Boolean(
    next &&
      cur[4].endsWith('-') &&
      cur[4].length > 1 &&
      /^\p{L}/u.test(next[4]) &&
      next[1] > cur[1] + (cur[3] - cur[1]) * 0.35,
  );
}

export function toLogicalWords(words: ReadonlyArray<WordBox>): LogicalWord[] {
  const logical: LogicalWord[] = [];
  for (let i = 0; i < words.length; i++) {
    const cur = words[i];
    const next = words[i + 1];
    if (isHyphenWrap(cur, next)) {
      const joined = cur[4].slice(0, -1) + next[4];
      logical.push({
        norm: normSearchWord(joined),
        raw: joined.toLowerCase(),
        text: joined,
        y0: cur[1],
        boxes: [cur, next],
      });
      i += 1;
    } else {
      logical.push({
        norm: normSearchWord(cur[4]),
        raw: cur[4].toLowerCase(),
        text: cur[4],
        y0: cur[1],
        boxes: [cur],
      });
    }
  }
  return logical;
}

export function joinWordSliceText(slice: ReadonlyArray<WordBox>): string {
  return toLogicalWords(slice)
    .map((w) => w.text)
    .join(' ');
}

export function mergeLineRects(boxes: ReadonlyArray<WordBox>): number[][] {
  const merged: number[][] = [];
  for (const [x0, y0, x1, y1] of boxes) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const maxH = Math.max(prev[3] - prev[1], y1 - y0);
      if (
        Math.abs((prev[1] + prev[3]) * 0.5 - (y0 + y1) * 0.5) <= maxH * 0.65 &&
        x0 >= prev[0] - 0.02 &&
        x0 <= prev[2] + maxH * 1.5
      ) {
        prev[0] = Math.min(prev[0], x0);
        prev[1] = Math.min(prev[1], y0);
        prev[2] = Math.max(prev[2], x1);
        prev[3] = Math.max(prev[3], y1);
        continue;
      }
    }
    merged.push([x0, y0, x1, y1]);
  }
  return merged;
}

export function computeWordLinesFallback(words: ReadonlyArray<WordBox>): number[] {
  if (words.length === 0) return [];
  const lines: number[] = new Array(words.length).fill(1);
  const ordered = words
    .map((w, i) => ({ i, yMid: (w[1] + w[3]) * 0.5, h: Math.max(0.004, w[3] - w[1]), x0: w[0] }))
    .sort((a, b) => a.yMid - b.yMid || a.x0 - b.x0);
  let lineNo = 0;
  let curY: number | null = null;
  let curH = 0.01;
  for (const item of ordered) {
    if (curY === null || Math.abs(item.yMid - curY) > Math.max(curH, item.h) * 0.55) {
      lineNo += 1;
      curY = item.yMid;
      curH = item.h;
    } else {
      curY = curY * 0.6 + item.yMid * 0.4;
      curH = Math.max(curH, item.h);
    }
    lines[item.i] = lineNo;
  }
  return lines;
}

export function findWordIndex(
  nx: number,
  ny: number,
  words: ReadonlyArray<WordBox>,
  requireNearWord: boolean,
): number {
  const pad = 0.004;
  for (let i = 0; i < words.length; i++) {
    const [x0, y0, x1, y1] = words[i];
    if (nx >= x0 - pad && nx <= x1 + pad && ny >= y0 - pad && ny <= y1 + pad) return i;
  }
  if (requireNearWord) {
    let bestIdx = -1;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < words.length; i++) {
      const [x0, y0, x1, y1] = words[i];
      const dx = nx < x0 ? x0 - nx : nx > x1 ? nx - x1 : 0;
      const dy = ny < y0 ? y0 - ny : ny > y1 ? ny - y1 : 0;
      if (dx <= 0.035 && dy <= 0.022) {
        const dist = dx + dy * 1.5;
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
    }
    return bestIdx;
  }
  let sameLineLeftIdx = -1;
  let sameLineLeftGap = Number.POSITIVE_INFINITY;
  let sameLineAnyIdx = -1;
  let sameLineAnyGap = Number.POSITIVE_INFINITY;
  for (let i = 0; i < words.length; i++) {
    const [x0, y0, x1, y1] = words[i];
    const linePad = Math.max(0.005, (y1 - y0) * 0.45);
    if (ny >= y0 - linePad && ny <= y1 + linePad) {
      if (x1 <= nx + pad) {
        const gap = nx - x1;
        if (gap < sameLineLeftGap) {
          sameLineLeftGap = gap;
          sameLineLeftIdx = i;
        }
      }
      const dx = nx < x0 ? x0 - nx : nx > x1 ? nx - x1 : 0;
      if (dx < sameLineAnyGap) {
        sameLineAnyGap = dx;
        sameLineAnyIdx = i;
      }
    }
  }
  if (sameLineLeftIdx >= 0 && sameLineLeftGap <= 0.35) return sameLineLeftIdx;
  if (sameLineAnyIdx >= 0 && sameLineAnyGap <= 0.12) return sameLineAnyIdx;

  let bestIdx = -1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 0; i < words.length; i++) {
    const [x0, y0, x1, y1] = words[i];
    const dx = nx < x0 ? x0 - nx : nx > x1 ? nx - x1 : 0;
    const dy = ny < y0 ? y0 - ny : ny > y1 ? ny - y1 : 0;
    const score = dy * 4.5 + dx;
    if (score < bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function findQuoteYInWords(words: ReadonlyArray<WordBox>, quote: string): number | null {
  if (words.length === 0) return null;
  const tokens = quote.trim().split(/\s+/).map(normSearchWord).filter(Boolean);
  if (tokens.length === 0) return null;
  const probe = tokens.slice(0, Math.min(5, tokens.length));
  const logical = toLogicalWords(words);
  for (let i = 0; i <= logical.length - probe.length; i++) {
    let ok = true;
    for (let j = 0; j < probe.length; j++) {
      if (!logical[i + j].norm.includes(probe[j])) {
        ok = false;
        break;
      }
    }
    if (ok) return logical[i].y0;
  }
  const firstLong = tokens.find((t) => t.length >= 4) ?? tokens[0];
  const hit = logical.find((item) => item.norm.includes(firstLong));
  return hit ? hit.y0 : null;
}

export function findPassageRectsInWords(words: ReadonlyArray<WordBox>, snippet: string): number[][] {
  if (words.length === 0) return [];
  const tokens = snippet.trim().split(/\s+/).map(normSearchWord).filter(Boolean);
  if (tokens.length === 0) return [];
  const logical = toLogicalWords(words);
  const probeLen = Math.min(4, tokens.length);
  let startIdx = -1;
  for (let offset = 0; offset <= Math.min(4, tokens.length - probeLen) && startIdx < 0; offset++) {
    const probe = tokens.slice(offset, offset + probeLen);
    for (let i = 0; i <= logical.length - probe.length; i++) {
      let ok = true;
      for (let j = 0; j < probe.length; j++) {
        if (!logical[i + j].norm.includes(probe[j])) {
          ok = false;
          break;
        }
      }
      if (ok) {
        startIdx = Math.max(0, i - offset);
        break;
      }
    }
  }
  if (startIdx < 0) return [];
  const span = Math.min(tokens.length, 24, logical.length - startIdx);
  const matched: WordBox[] = [];
  for (let k = 0; k < span; k++) matched.push(...logical[startIdx + k].boxes);
  return matched.length > 0 ? mergeLineRects(matched) : [];
}

export function findQueryRectsInWords(words: ReadonlyArray<WordBox>, query: string): number[][] {
  if (words.length === 0) return [];
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const qTokens = q.split(/\s+/).map(normSearchWord).filter(Boolean);
  if (qTokens.length === 0) return [];
  const logical = toLogicalWords(words);
  const matched: WordBox[] = [];
  if (qTokens.length === 1) {
    const needle = qTokens[0];
    for (const item of logical) {
      if (item.raw.includes(q) || item.norm.includes(needle)) matched.push(...item.boxes);
    }
  } else {
    for (let i = 0; i <= logical.length - qTokens.length; i++) {
      let ok = true;
      for (let j = 0; j < qTokens.length; j++) {
        if (!logical[i + j].norm.includes(qTokens[j])) {
          ok = false;
          break;
        }
      }
      if (ok) {
        for (let j = 0; j < qTokens.length; j++) matched.push(...logical[i + j].boxes);
      }
    }
  }
  return matched.length > 0 ? mergeLineRects(matched) : [];
}

export function resolveVisualLineInWords(
  words: ReadonlyArray<WordBox>,
  storedLines: ReadonlyArray<number> | undefined,
  rects?: number[][],
  text?: string,
): number | null {
  if (words.length === 0) return null;
  const lineArr = storedLines && storedLines.length === words.length ? storedLines : computeWordLinesFallback(words);
  const firstRect = Array.isArray(rects) ? rects.find((r) => Array.isArray(r) && r.length >= 4) : undefined;
  if (firstRect) {
    const [rx0, ry0, rx1, ry1] = firstRect;
    const rMidY = (ry0 + ry1) * 0.5;
    let bestIdx = -1;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let i = 0; i < words.length; i++) {
      const [wx0, wy0, wx1, wy1] = words[i];
      const overlapX = Math.min(rx1, wx1) - Math.max(rx0, wx0);
      const overlapY = Math.min(ry1, wy1) - Math.max(ry0, wy0);
      if (overlapX > 0 && overlapY > 0) {
        return lineArr[i] ?? null;
      }
      const dy = Math.abs((wy0 + wy1) * 0.5 - rMidY);
      const dx = wx0 < rx0 ? rx0 - wx0 : wx0 > rx1 ? wx0 - rx1 : 0;
      const score = dy * 4 + dx;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0 && bestScore < 0.08) return lineArr[bestIdx] ?? null;
  }
  const raw = (text ?? '').trim();
  if (raw) {
    const tokens = raw.split(/\s+/).map(normSearchWord).filter(Boolean).slice(0, 4);
    if (tokens.length > 0) {
      for (let i = 0; i <= words.length - tokens.length; i++) {
        let ok = true;
        for (let j = 0; j < tokens.length; j++) {
          if (!normSearchWord(words[i + j][4]).includes(tokens[j])) {
            ok = false;
            break;
          }
        }
        if (ok) return lineArr[i] ?? null;
      }
    }
  }
  return null;
}

export function findQuoteMatchInRows(
  rows: ReadonlyArray<{ lineNo: number; text: string; pageNo: number | null }>,
  query: string,
  pageHint: number | null,
): { lineNo: number; pageNo: number | null } | null {
  if (rows.length === 0) return null;
  const norm = (s: string) => s.toLowerCase().replace(/-\s+/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const needle = norm(query);
  if (!needle) return null;

  const words = needle.split(' ').filter(Boolean);
  const candidates: string[] = [];
  const addCand = (c: string) => {
    const t = c.trim();
    if (t.length >= 6 && !candidates.includes(t)) candidates.push(t);
  };
  addCand(needle.length > 64 ? needle.slice(0, 64) : needle);
  if (needle.length > 48) addCand(needle.slice(0, 48));
  if (needle.length > 32) addCand(needle.slice(0, 32));
  if (words.length >= 5) addCand(words.slice(0, 5).join(' '));
  if (candidates.length === 0) candidates.push(needle);

  const searchPool = (pool: ReadonlyArray<{ lineNo: number; text: string; pageNo: number | null }>) => {
    const normed = pool.map((r) => norm(r.text));
    for (const cand of candidates) {
      for (let i = 0; i < pool.length; i++) {
        if (normed[i].includes(cand)) {
          return { lineNo: pool[i].lineNo, pageNo: pool[i].pageNo };
        }
      }
      for (let i = 0; i < pool.length - 1; i++) {
        const pair = norm(`${pool[i].text} ${pool[i + 1].text}`);
        if (pair.includes(cand)) {
          return { lineNo: pool[i].lineNo, pageNo: pool[i].pageNo };
        }
      }
      for (let i = 0; i < pool.length - 2; i++) {
        const triple = norm(`${pool[i].text} ${pool[i + 1].text} ${pool[i + 2].text}`);
        if (triple.includes(cand)) {
          return { lineNo: pool[i].lineNo, pageNo: pool[i].pageNo };
        }
      }
    }
    return null;
  };

  if (pageHint) {
    const scoped = rows.filter((r) => r.pageNo === pageHint);
    if (scoped.length > 0) {
      const hit = searchPool(scoped);
      if (hit) return hit;
    }
  }
  return searchPool(rows);
}

/**
 * Pure-TS line-level LCS diff + intra-line word-level diff for Note version comparisons.
 */

export interface WordSegment {
  kind: 'equal' | 'insert' | 'delete';
  text: string;
}

export interface UnifiedDiffRow {
  kind: 'equal' | 'insert' | 'delete';
  oldLine: number | null;
  newLine: number | null;
  text: string;
  segments?: WordSegment[];
}

export interface SplitDiffRow {
  leftLine: number | null;
  leftKind: 'equal' | 'delete' | 'empty';
  leftText: string;
  leftSegments?: WordSegment[];
  rightLine: number | null;
  rightKind: 'equal' | 'insert' | 'empty';
  rightText: string;
  rightSegments?: WordSegment[];
}

export interface DiffResult {
  added: number;
  removed: number;
  unified: UnifiedDiffRow[];
  split: SplitDiffRow[];
}

function lcsMatrix(a: string[], b: string[]): number[][] {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  return dp;
}

export function diffWords(oldLine: string, newLine: string): { left: WordSegment[]; right: WordSegment[] } {
  const a = oldLine.split(/(\s+)/);
  const b = newLine.split(/(\s+)/);
  // Guard very long lines from quadratic LCS
  if (a.length * b.length > 40000) {
    return {
      left: [{ kind: 'delete', text: oldLine }],
      right: [{ kind: 'insert', text: newLine }],
    };
  }
  const dp = lcsMatrix(a, b);
  const left: WordSegment[] = [];
  const right: WordSegment[] = [];

  const push = (arr: WordSegment[], kind: WordSegment['kind'], text: string) => {
    if (!text) return;
    const prev = arr[arr.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += text;
    } else {
      arr.push({ kind, text });
    }
  };

  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push(left, 'equal', a[i]);
      push(right, 'equal', b[j]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      push(left, 'delete', a[i]);
      i++;
    } else {
      push(right, 'insert', b[j]);
      j++;
    }
  }
  while (i < a.length) push(left, 'delete', a[i++]);
  while (j < b.length) push(right, 'insert', b[j++]);
  return { left, right };
}

export function computeTextDiff(oldText: string, newText: string): DiffResult {
  const normA = (oldText || '').replace(/\r\n/g, '\n');
  const normB = (newText || '').replace(/\r\n/g, '\n');
  const a = normA === '' ? [] : normA.split('\n');
  const b = normB === '' ? [] : normB.split('\n');
  // Trim common prefix & suffix for speed on large notes
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  const rawOps: Array<{ kind: 'equal' | 'delete' | 'insert'; text: string; oldLine: number | null; newLine: number | null }> = [];
  for (let k = 0; k < prefix; k++) {
    rawOps.push({ kind: 'equal', text: a[k], oldLine: k + 1, newLine: k + 1 });
  }

  if (midA.length * midB.length <= 250000) {
    const dp = lcsMatrix(midA, midB);
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        rawOps.push({ kind: 'equal', text: midA[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        rawOps.push({ kind: 'delete', text: midA[i], oldLine: prefix + i + 1, newLine: null });
        i++;
      } else {
        rawOps.push({ kind: 'insert', text: midB[j], oldLine: null, newLine: prefix + j + 1 });
        j++;
      }
    }
    while (i < midA.length) {
      rawOps.push({ kind: 'delete', text: midA[i], oldLine: prefix + i + 1, newLine: null });
      i++;
    }
    while (j < midB.length) {
      rawOps.push({ kind: 'insert', text: midB[j], oldLine: null, newLine: prefix + j + 1 });
      j++;
    }
  } else {
    for (let i = 0; i < midA.length; i++) {
      rawOps.push({ kind: 'delete', text: midA[i], oldLine: prefix + i + 1, newLine: null });
    }
    for (let j = 0; j < midB.length; j++) {
      rawOps.push({ kind: 'insert', text: midB[j], oldLine: null, newLine: prefix + j + 1 });
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oi = a.length - suffix + k;
    const ni = b.length - suffix + k;
    rawOps.push({ kind: 'equal', text: a[oi], oldLine: oi + 1, newLine: ni + 1 });
  }

  // Group contiguous delete+insert blocks to attach word-level highlights and build aligned split rows
  const unified: UnifiedDiffRow[] = [];
  const split: SplitDiffRow[] = [];
  let added = 0;
  let removed = 0;

  let idx = 0;
  while (idx < rawOps.length) {
    if (rawOps[idx].kind === 'equal') {
      const r = rawOps[idx];
      unified.push({ kind: 'equal', oldLine: r.oldLine, newLine: r.newLine, text: r.text });
      split.push({
        leftLine: r.oldLine,
        leftKind: 'equal',
        leftText: r.text,
        rightLine: r.newLine,
        rightKind: 'equal',
        rightText: r.text,
      });
      idx++;
      continue;
    }

    const dels: typeof rawOps = [];
    const ins: typeof rawOps = [];
    while (idx < rawOps.length && rawOps[idx].kind !== 'equal') {
      if (rawOps[idx].kind === 'delete') dels.push(rawOps[idx]);
      else ins.push(rawOps[idx]);
      idx++;
    }

    removed += dels.length;
    added += ins.length;
    const paired = Math.min(dels.length, ins.length);
    const leftWordSegs: Array<WordSegment[] | undefined> = [];
    const rightWordSegs: Array<WordSegment[] | undefined> = [];

    for (let k = 0; k < paired; k++) {
      const wd = diffWords(dels[k].text, ins[k].text);
      leftWordSegs.push(wd.left);
      rightWordSegs.push(wd.right);
    }

    for (let k = 0; k < dels.length; k++) {
      unified.push({
        kind: 'delete',
        oldLine: dels[k].oldLine,
        newLine: null,
        text: dels[k].text,
        segments: leftWordSegs[k],
      });
    }
    for (let k = 0; k < ins.length; k++) {
      unified.push({
        kind: 'insert',
        oldLine: null,
        newLine: ins[k].newLine,
        text: ins[k].text,
        segments: rightWordSegs[k],
      });
    }

    const maxLen = Math.max(dels.length, ins.length);
    for (let k = 0; k < maxLen; k++) {
      const d = dels[k];
      const n = ins[k];
      split.push({
        leftLine: d ? d.oldLine : null,
        leftKind: d ? 'delete' : 'empty',
        leftText: d ? d.text : '',
        leftSegments: leftWordSegs[k],
        rightLine: n ? n.newLine : null,
        rightKind: n ? 'insert' : 'empty',
        rightText: n ? n.text : '',
        rightSegments: rightWordSegs[k],
      });
    }
  }

  return { added, removed, unified, split };
}

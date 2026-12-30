/** Reference page label helpers (PDF /PageLabels + optional manual page_offset). */

export function sourcePageLabels(source: Record<string, unknown> | null | undefined): string[] {
  const raw = source?.['page_labels'];
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return raw.map((v) => String(v ?? '').trim());
}

export function sourcePdfPageLabels(source: Record<string, unknown> | null | undefined): string[] {
  const raw = source?.['pdf_page_labels'];
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return raw.map((v) => String(v ?? '').trim());
}

export function hasReferencePageLabels(source: Record<string, unknown> | null | undefined): boolean {
  return sourcePageLabels(source).length > 0;
}

/** Return the reference page label for 1-based technical `techPage`, or `""` if unnumbered/unavailable. */
export function pageLabelFor(
  source: Record<string, unknown> | null | undefined,
  techPage: number | null | undefined,
): string {
  if (techPage === null || techPage === undefined) return '';
  const pg = Math.floor(Number(techPage));
  if (!Number.isFinite(pg) || pg < 1) return '';
  const labels = sourcePageLabels(source);
  if (labels.length === 0 || pg > labels.length) return '';
  return labels[pg - 1] ?? '';
}

/** Format a 1-based technical page as a reference citation (e.g. `p. 1`, `p. iv`, `PDF p. 2`). */
export function formatPageRef(
  source: Record<string, unknown> | null | undefined,
  techPage: number | null | undefined,
): string {
  if (techPage === null || techPage === undefined) return '';
  const pg = Math.floor(Number(techPage));
  if (!Number.isFinite(pg) || pg < 1) return '';
  const labels = sourcePageLabels(source);
  if (labels.length > 0 && pg <= labels.length) {
    const lbl = labels[pg - 1];
    return lbl ? `p. ${lbl}` : `PDF p. ${pg}`;
  }
  return `p. ${pg}`;
}

/** Format a compact page badge showing both reference label and technical PDF page when they differ. */
export function formatPageBadge(
  source: Record<string, unknown> | null | undefined,
  techPage: number,
): string {
  const pg = Math.max(1, Math.floor(Number(techPage) || 1));
  const labels = sourcePageLabels(source);
  if (labels.length === 0 || pg > labels.length) return `p. ${pg}`;
  const lbl = labels[pg - 1];
  if (!lbl) return `PDF p. ${pg}`;
  return lbl === String(pg) ? `p. ${pg}` : `p. ${lbl} (${pg})`;
}

/** Format the text-view page separator heading. */
export function formatPageSeparator(
  source: Record<string, unknown> | null | undefined,
  techPage: number,
): string {
  const pg = Math.max(1, Math.floor(Number(techPage) || 1));
  const labels = sourcePageLabels(source);
  if (labels.length === 0 || pg > labels.length) return `Page ${pg}`;
  const lbl = labels[pg - 1];
  if (!lbl) return `PDF Page ${pg}`;
  return lbl === String(pg) ? `Page ${pg}` : `Page ${lbl} (PDF ${pg})`;
}

/** Display string for the toolbar page input box. */
export function formatPageInputValue(
  source: Record<string, unknown> | null | undefined,
  techPage: number,
): string {
  const pg = Math.max(1, Math.floor(Number(techPage) || 1));
  const labels = sourcePageLabels(source);
  if (labels.length === 0 || pg > labels.length) return String(pg);
  return labels[pg - 1] || `#${pg}`;
}

/** Resolve user input (reference label like `12` / `iv`, or `#5` for technical page 5) to a 1-based technical page. */
export function resolvePageLabelInput(
  source: Record<string, unknown> | null | undefined,
  rawInput: string,
): number | null {
  const total = Math.max(1, Number(source?.['pages'] ?? 1));
  const clean = String(rawInput ?? '').trim();
  if (!clean) return null;
  if (clean.startsWith('#')) {
    const rest = clean.slice(1).trim();
    if (!/^\d+$/.test(rest)) return null;
    const n = Number(rest);
    return n >= 1 ? Math.min(total, n) : null;
  }
  const labels = sourcePageLabels(source);
  if (labels.length > 0) {
    const exactIdx = labels.findIndex((l) => l === clean);
    if (exactIdx >= 0) return exactIdx + 1;
    const low = clean.toLowerCase();
    const ciIdx = labels.findIndex((l) => l.toLowerCase() === low);
    if (ciIdx >= 0) return ciIdx + 1;
    return null;
  }
  if (/^\d+$/.test(clean)) {
    const n = Number(clean);
    if (Number.isFinite(n)) return Math.max(1, Math.min(total, Math.floor(n)));
  }
  return null;
}

/** Compute `page_offset` such that `techPage + offset === refPage`. */
export function computePageOffset(techPage: number, refPage: number): number {
  return Math.trunc(refPage) - Math.trunc(techPage);
}

/** Convert a stored `page_offset` into a friendly `{ pdfPage, refPage }` pair for editing. */
export function offsetToAnchorPair(pageOffset: number | null | undefined): { pdfPage: number; refPage: number } {
  if (pageOffset === null || pageOffset === undefined || !Number.isFinite(Number(pageOffset))) {
    return { pdfPage: 1, refPage: 1 };
  }
  const off = Math.trunc(Number(pageOffset));
  if (off < 0) return { pdfPage: 1 - off, refPage: 1 };
  return { pdfPage: 1, refPage: 1 + off };
}

/** Concise human-readable description of a source's page numbering mode. */
export function describePageNumbering(source: Record<string, unknown> | null | undefined): string {
  if (!source) return '';
  const off = source['page_offset'];
  if (off !== null && off !== undefined && Number.isFinite(Number(off))) {
    const n = Math.trunc(Number(off));
    if (n === 0) return 'Manual: technical PDF pages (1–N)';
    if (n < 0) return `Manual: PDF page ${1 - n} = page 1`;
    return `Manual: PDF page 1 = page ${1 + n}`;
  }
  const pdfLabels = sourcePdfPageLabels(source);
  if (pdfLabels.length > 0) {
    const sample = pdfLabels.filter(Boolean).slice(0, 4).join(', ');
    return sample ? `Embedded PDF labels (${sample}…)` : 'Embedded PDF page labels';
  }
  return 'Technical PDF pages (1–N)';
}

export interface SourceMetaDraftInput {
  year: string;
  authors: string;
  authorsSplitNewlines?: boolean;
  pages: number;
  existingPageOffset: unknown;
  pageOffsetActive: boolean;
  pdfAnchor: number;
  refAnchor: number;
  omitUnchangedOffset?: boolean;
}

export type SourceMetaDraftResult =
  | { ok: false; field: 'year' | 'page_offset'; error: string }
  | {
      ok: true;
      year: number | null;
      authors: string[];
      pageOffset: number | undefined;
      clearPageOffset: boolean;
    };

/** Validate and normalize shared bibliographic year, authors, and PDF page_offset form fields. */
export function validateSourceMetaDraft(input: SourceMetaDraftInput): SourceMetaDraftResult {
  const rawYear = input.year.trim();
  let year: number | null = null;
  if (rawYear !== '') {
    if (!/^\d{4}$/.test(rawYear)) {
      return {
        ok: false,
        field: 'year',
        error: 'Enter a valid 4-digit year (e.g. 2024), or leave blank to clear.',
      };
    }
    const parsed = Number(rawYear);
    const maxYear = new Date().getFullYear() + 5;
    if (parsed < 1400 || parsed > maxYear) {
      return {
        ok: false,
        field: 'year',
        error: `Year must be between 1400 and ${maxYear}.`,
      };
    }
    year = parsed;
  }

  const authors = input.authors
    .split(input.authorsSplitNewlines ? /[;\n]+/ : ';')
    .map((s) => s.trim())
    .filter(Boolean);

  let pageOffset: number | undefined;
  let clearPageOffset = false;
  if (Number(input.pages || 0) > 0) {
    const hadManualOffset = input.existingPageOffset !== null && input.existingPageOffset !== undefined;
    if (input.pageOffsetActive) {
      const pdfP = Math.max(1, Math.floor(Number(input.pdfAnchor) || 1));
      const refP = Math.max(1, Math.floor(Number(input.refAnchor) || 1));
      const computedVal = computePageOffset(pdfP, refP);
      if (!Number.isFinite(computedVal) || computedVal < -10000 || computedVal > 100000) {
        return {
          ok: false,
          field: 'page_offset',
          error: 'Page offset must be between -10000 and 100000.',
        };
      }
      if (!input.omitUnchangedOffset || !hadManualOffset || Number(input.existingPageOffset) !== computedVal) {
        pageOffset = computedVal;
      }
    } else if (hadManualOffset) {
      clearPageOffset = true;
    }
  }

  return { ok: true, year, authors, pageOffset, clearPageOffset };
}

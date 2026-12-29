import { type CustomClaimType, formatClaimTypeSlug } from './ui-utils';

export type LabeledPassageKind = 'future-work' | 'limitation' | 'assumption' | 'definition';

export type SourceClaimKind =
  | 'finding'
  | 'cited'
  | 'question'
  | 'critique'
  | LabeledPassageKind
  | 'method'
  | 'paper_rq'
  | 'profile'
  | `custom:${string}`;

export type BuiltinSourceClaimKind = Exclude<SourceClaimKind, `custom:${string}`>;

export const LABELED_PASSAGE_KINDS: ReadonlySet<string> = new Set([
  'future-work',
  'limitation',
  'assumption',
  'definition',
]);

export interface SourceExtractEntry {
  extractKey: string;
  claimKind: BuiltinSourceClaimKind;
  label: string;
  claimLabel: string;
  paperOnly: boolean;
  extractHint: string;
  claimHint: string;
  claimPlaceholder: string;
  actionLabel: string;
}

/**
 * Single source of truth for Reader Extract targets and `+ Claim` / Highlights kinds.
 * Keeping both menus driven by this list guarantees identical order, labels, and paper/transcript gating.
 */
export const SOURCE_EXTRACT_ENTRIES: readonly SourceExtractEntry[] = [
  {
    extractKey: 'paper_rqs',
    claimKind: 'paper_rq',
    label: 'Paper’s own aims / RQs',
    claimLabel: 'Paper aim / RQ',
    paperOnly: true,
    extractHint: 'The questions this paper states or, failing that, its own aim, quoted (pq-)',
    claimHint: 'A research question or goal this paper itself states (distinct from your workspace RQs).',
    claimPlaceholder: 'Question or goal this paper itself states… (Cmd/Ctrl+Enter to save)',
    actionLabel: 'Save Paper Aim',
  },
  {
    extractKey: 'findings',
    claimKind: 'finding',
    label: 'Findings',
    claimLabel: 'Finding',
    paperOnly: false,
    extractHint: "This source's own empirical or analytical results (fn-)",
    claimHint: "This source's own empirical or analytical result, grounded in this verbatim passage.",
    claimPlaceholder: "State this source's finding in your own words… (Cmd/Ctrl+Enter to save)",
    actionLabel: 'Create Claim',
  },
  {
    extractKey: 'cited',
    claimKind: 'cited',
    label: 'Cited claims',
    claimLabel: 'Cited claim',
    paperOnly: true,
    extractHint: 'Claims attributed to other cited works (fa-)',
    claimHint: 'A claim this paper attributes to another cited work, grounded in this verbatim passage.',
    claimPlaceholder: 'State the claim attributed to the cited work… (Cmd/Ctrl+Enter to save)',
    actionLabel: 'Create Claim',
  },
  {
    extractKey: 'questions',
    claimKind: 'question',
    label: 'Open questions',
    claimLabel: 'Open question',
    paperOnly: false,
    extractHint: 'Open research questions raised or motivated by this source (rq-)',
    claimHint: 'An open workspace research question raised or motivated by this passage.',
    claimPlaceholder: 'State the open workspace research question raised by this passage… (Cmd/Ctrl+Enter to save)',
    actionLabel: 'Create Claim',
  },
  {
    extractKey: 'limitations',
    claimKind: 'limitation',
    label: 'Limitations',
    claimLabel: 'Limitation',
    paperOnly: true,
    extractHint: 'Author-stated limitations and threats to validity quotes',
    claimHint: 'An author-stated limitation or threat to validity from this passage.',
    claimPlaceholder: 'Optional note on this limitation or threat to validity… (Cmd/Ctrl+Enter to save)',
    actionLabel: 'Save Limitation',
  },
  {
    extractKey: 'assumptions',
    claimKind: 'assumption',
    label: 'Assumptions',
    claimLabel: 'Assumption',
    paperOnly: false,
    extractHint: 'Explicit assumptions or boundary conditions stated in this source',
    claimHint: 'An explicit assumption or boundary condition stated in this passage.',
    claimPlaceholder: 'Optional note on this assumption or boundary condition… (Cmd/Ctrl+Enter to save)',
    actionLabel: 'Save Assumption',
  },
  {
    extractKey: 'future_work',
    claimKind: 'future-work',
    label: 'Future work',
    claimLabel: 'Future work',
    paperOnly: false,
    extractHint: 'Author-stated future work or open directions',
    claimHint: 'Author-stated future work or open direction from this passage (shows in Future Work & Open Questions).',
    claimPlaceholder: 'Optional note on this future work direction… (Cmd/Ctrl+Enter to save)',
    actionLabel: 'Save Future Work',
  },
  {
    extractKey: 'definitions',
    claimKind: 'definition',
    label: 'Definitions',
    claimLabel: 'Definition',
    paperOnly: false,
    extractHint: 'Explicit definitions of key terms or constructs',
    claimHint: 'An explicit definition of a key term or construct from this passage.',
    claimPlaceholder: 'Optional note on this definition (e.g. term defined)… (Cmd/Ctrl+Enter to save)',
    actionLabel: 'Save Definition',
  },
  {
    extractKey: 'methods',
    claimKind: 'method',
    label: 'Methods',
    claimLabel: 'Method',
    paperOnly: true,
    extractHint: 'Techniques, algorithms and AI models it uses, compares or introduces (mt-), shared across papers',
    claimHint: 'A technique, algorithm, or AI model this paper uses or introduces. Existing methods with the same name are reused.',
    claimPlaceholder: 'Name of the method, e.g. BERT or thematic analysis',
    actionLabel: 'Save Method',
  },
  {
    extractKey: 'profile',
    claimKind: 'profile',
    label: 'PICOTS Profile',
    claimLabel: 'PICOTS Profile',
    paperOnly: true,
    extractHint: 'Empirical/review study design fields (population, intervention, comparison, outcome, time, setting, design)',
    claimHint: "Study design field for this paper's PICOTS profile, grounded in this verbatim passage.",
    claimPlaceholder: 'Value for this PICOTS profile field… (Cmd/Ctrl+Enter to save)',
    actionLabel: 'Save PICOTS Profile',
  },
  {
    extractKey: 'critique',
    claimKind: 'critique',
    label: 'Critique',
    claimLabel: 'Critique',
    paperOnly: false,
    extractHint: 'What an AI reviewer would object to, tied to the passage. Never evidence.',
    claimHint: 'Your criticism of this passage. It shows beside findings that use it and is never evidence.',
    claimPlaceholder: 'State your criticism of this passage… (Cmd/Ctrl+Enter to save)',
    actionLabel: 'Save Critique',
  },
];

export const DEFAULT_EXTRACT_ONLY: readonly string[] = ['paper_rqs', 'findings', 'limitations', 'critique'];

const BY_CLAIM_KIND = new Map<string, SourceExtractEntry>(
  SOURCE_EXTRACT_ENTRIES.map((e) => [e.claimKind, e]),
);

export function isLabeledPassageKind(kind: string): boolean {
  return LABELED_PASSAGE_KINDS.has(kind);
}

export function sourceEntryByClaimKind(kind: SourceClaimKind): SourceExtractEntry | undefined {
  return BY_CLAIM_KIND.get(kind);
}

export function claimHintForKind(
  kind: SourceClaimKind,
  customTypes?: ReadonlyArray<CustomClaimType>,
): string {
  if (kind.startsWith('custom:')) {
    const slug = kind.slice(7);
    const ct = customTypes?.find((t) => t.slug === slug);
    const label = ct?.label || formatClaimTypeSlug(slug, customTypes) || slug;
    return ct?.description || `Custom claim type (${label}), grounded in this verbatim passage.`;
  }
  return BY_CLAIM_KIND.get(kind)?.claimHint ?? 'Grounded in this verbatim passage.';
}

export function claimPlaceholderForKind(
  kind: SourceClaimKind,
  customTypes?: ReadonlyArray<CustomClaimType>,
): string {
  if (kind.startsWith('custom:')) {
    const slug = kind.slice(7);
    const label = formatClaimTypeSlug(slug, customTypes) || slug;
    return `State this ${label} claim in your own words… (Cmd/Ctrl+Enter to save)`;
  }
  return BY_CLAIM_KIND.get(kind)?.claimPlaceholder ?? 'State it in your own words… (Cmd/Ctrl+Enter to save)';
}

export function claimActionLabelForKind(
  kind: SourceClaimKind,
  customTypes?: ReadonlyArray<CustomClaimType>,
): string {
  if (kind.startsWith('custom:')) {
    const slug = kind.slice(7);
    const label = formatClaimTypeSlug(slug, customTypes) || slug;
    return `Create ${label}`;
  }
  return BY_CLAIM_KIND.get(kind)?.actionLabel ?? 'Create Claim';
}

export const SAVED_PASSAGE_LABELS: Readonly<Record<string, string>> = {
  critique: 'Critique',
  'future-work': 'Future work',
  limitation: 'Limitation',
  assumption: 'Assumption',
  definition: 'Definition',
};

export interface ClaimKindOption {
  value: SourceClaimKind;
  label: string;
  custom?: boolean;
}

export function buildClaimKindOptions(
  isTranscript: boolean,
  customTypes?: ReadonlyArray<CustomClaimType>,
): ClaimKindOption[] {
  const builtins: ClaimKindOption[] = SOURCE_EXTRACT_ENTRIES
    .filter((e) => !isTranscript || !e.paperOnly)
    .map((e) => ({ value: e.claimKind, label: e.claimLabel }));
  const customs: ClaimKindOption[] = (customTypes ?? []).map((ct) => ({
    value: `custom:${ct.slug}` as SourceClaimKind,
    label: ct.label,
    custom: true,
  }));
  return [...builtins, ...customs];
}

export interface AnnotationLocator {
  page: number | null;
  lines: number[] | null;
  locatorType: 'page' | 'line';
  locator: string;
  speaker: string;
}

export function extractAnnotationLocator(ann: Record<string, unknown>): AnnotationLocator {
  const rawPage = Number(ann['page'] ?? 0);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : null;

  let lines: number[] | null = null;
  if (Array.isArray(ann['lines'])) {
    const parsed = (ann['lines'] as unknown[]).map(Number).filter((n) => Number.isFinite(n) && n >= 1);
    if (parsed.length > 0) lines = parsed;
  }
  if (!lines) {
    const directLine = Number(ann['line'] ?? 0);
    if (Number.isFinite(directLine) && directLine >= 1) {
      const n = Math.floor(directLine);
      lines = [n, n];
    }
  }
  if (!lines) {
    const sec = String(ann['section'] ?? '').trim();
    const m = sec.match(/^l\.\s*(\d+)(?:\s*[-–—]\s*(\d+))?$/i);
    if (m) {
      const lo = Number(m[1]);
      const hi = m[2] ? Number(m[2]) : lo;
      lines = [lo, hi];
    }
  }

  let locator = String(ann['locator'] ?? '').trim();
  if (!locator) {
    if (page !== null) {
      locator = `p. ${page}`;
    } else if (lines && lines.length > 0) {
      locator = lines.length > 1 && lines[0] !== lines[1] ? `l. ${lines[0]}–${lines[1]}` : `l. ${lines[0]}`;
    }
  }

  return {
    page,
    lines,
    locatorType: page !== null ? 'page' : 'line',
    locator,
    speaker: String(ann['speaker'] ?? '').trim(),
  };
}

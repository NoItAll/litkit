/**
 * Shared synthesis helpers for review research-question options, `review-q:` reconciliation,
 * and saving synthesized findings (reused by ReviewsComponent and SynthComponent).
 */
import type { components } from '../api/schema';
import { ApiService } from './api.service';
import { asRecord, extractError } from './ui-utils';

type GradeOverall = NonNullable<components['schemas']['GradeAssessment']['overall']>;
const GRADE_OVERALL_VALUES: readonly GradeOverall[] = ['very low', 'low', 'moderate', 'high'];

function asGradeOverall(raw: string): GradeOverall | null {
  const v = raw.trim().toLowerCase();
  return (GRADE_OVERALL_VALUES as readonly string[]).includes(v) ? (v as GradeOverall) : null;
}

export interface ReviewRqOption {
  value: string;
  label: string;
  statement: string;
  existingId: string | null;
  fromReview: boolean;
  reviewIndex?: number;
}

export function normalizeQuestionText(text: string): string {
  const clean = text.trim().toLowerCase();
  return clean.replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || clean;
}

/** Build grouped dropdown options for "Answers Research Question" (review RQs first, then other workspace RQs). */
export function buildReviewRqOptions(
  reviewQuestions: readonly string[],
  vaultQuestions: readonly Record<string, unknown>[],
): { reviewOptions: ReviewRqOption[]; otherOptions: ReviewRqOption[] } {
  const activeVault = vaultQuestions.filter(
    (it) =>
      String(it['kind'] ?? '') === 'question' &&
      !Boolean(it['retracted']) &&
      String(it['check_state'] ?? '') !== 'rejected',
  );
  const byId = new Map<string, Record<string, unknown>>();
  const byNorm = new Map<string, Record<string, unknown>>();
  for (const it of activeVault) {
    const id = String(it['id'] ?? '').trim();
    if (!id) continue;
    byId.set(id, it);
    const norm = normalizeQuestionText(String(it['statement'] ?? ''));
    if (norm && !byNorm.has(norm)) byNorm.set(norm, it);
  }

  const usedVaultIds = new Set<string>();
  const seenReviewNorms = new Set<string>();
  const reviewOptions: ReviewRqOption[] = [];
  reviewQuestions.forEach((rawQ, idx) => {
    const clean = String(rawQ ?? '').trim();
    if (!clean) return;
    const hit = byId.get(clean) ?? byNorm.get(normalizeQuestionText(clean));
    if (hit) {
      const id = String(hit['id'] ?? '').trim();
      if (!id || usedVaultIds.has(id)) return;
      usedVaultIds.add(id);
      const stmt = String(hit['statement'] || clean).trim();
      const norm = normalizeQuestionText(stmt);
      if (norm) seenReviewNorms.add(norm);
      reviewOptions.push({ value: id, label: `RQ${idx + 1}: ${stmt} (${id})`, statement: stmt, existingId: id, fromReview: true, reviewIndex: idx });
      return;
    }
    const norm = normalizeQuestionText(clean);
    if (norm && seenReviewNorms.has(norm)) return;
    if (norm) seenReviewNorms.add(norm);
    reviewOptions.push({ value: `review-q:${idx}`, label: `RQ${idx + 1}: ${clean}`, statement: clean, existingId: null, fromReview: true, reviewIndex: idx });
  });

  const otherOptions: ReviewRqOption[] = [];
  for (const it of activeVault) {
    const id = String(it['id'] ?? '').trim();
    if (!id || usedVaultIds.has(id)) continue;
    const stmt = String(it['statement'] || id).trim();
    otherOptions.push({ value: id, label: `${id} — ${stmt}`, statement: stmt, existingId: id, fromReview: false });
  }
  return { reviewOptions, otherOptions };
}

/** Upgrade a synthetic `review-q:N` selection once a matching workspace `rq-...` item hydrates. */
export function reconcileReviewRqSelection(
  currentValue: string,
  reviewOptions: readonly ReviewRqOption[],
): string {
  if (!currentValue.startsWith('review-q:')) return currentValue;
  const idx = Number(currentValue.slice('review-q:'.length));
  if (!Number.isInteger(idx)) return currentValue;
  const matched = reviewOptions.find((o) => o.reviewIndex === idx);
  return matched?.existingId && matched.value !== currentValue ? matched.value : currentValue;
}

export interface SaveSynthesizedFindingParams {
  statement: string;
  answerRqId: string;
  reviewOptions: readonly ReviewRqOption[];
  reviewId?: string | null;
  projectId?: string | null;
  gradeLevel: string;
  gradeBasis: string;
  /** When true (Synth), omit blank `basis` and omit `grade` when unrated; when false (Reviews), send `basis: ""` and `grade: null`. */
  omitBlankBasis: boolean;
  /** When true (Synth), treat missing `res.data` as an error. */
  requireData?: boolean;
  saveErrorFallback: string;
  onRqResolved?: (rqId: string, createdRq?: Record<string, unknown>) => void;
}

export type SaveSynthesizedFindingResult =
  | { ok: true; data: Record<string, unknown> | undefined; answerRqId: string }
  | { ok: false; error: string };

/** Materialize any `review-q:` selection (with duplicate-ID recovery) and create a `synthesized` knowledge item. */
export async function saveSynthesizedFinding(
  api: ApiService,
  params: SaveSynthesizedFindingParams,
): Promise<SaveSynthesizedFindingResult> {
  try {
    let answerRqId = params.answerRqId.trim();
    if (answerRqId.startsWith('review-q:')) {
      const parsedIdx = Number(answerRqId.slice('review-q:'.length));
      const opt = params.reviewOptions.find(
        (o) => o.value === answerRqId || (Number.isInteger(parsedIdx) && o.reviewIndex === parsedIdx),
      );
      if (!opt) {
        answerRqId = '';
      } else if (opt.existingId) {
        answerRqId = opt.existingId;
        params.onRqResolved?.(answerRqId);
      } else {
        const rqRes = await api.client.POST('/api/knowledge/items', {
          body: {
            kind: 'question',
            statement: opt.statement,
            ...(params.reviewId ? { review_id: params.reviewId } : {}),
            quote_ids: [],
            supports: [],
            contests: [],
            answers: [],
          },
        });
        const createdRq = asRecord(rqRes.data);
        if (createdRq?.['id']) {
          answerRqId = String(createdRq['id']);
          params.onRqResolved?.(answerRqId, createdRq);
        } else {
          const errMsg = extractError(rqRes.error, 'Failed to create research question');
          const dupMatch = errMsg.match(/\b(rq-[0-9a-f]{6,})\b/i);
          if (!dupMatch) return { ok: false, error: errMsg };
          answerRqId = dupMatch[1];
          params.onRqResolved?.(answerRqId);
        }
      }
    }

    const trimmedBasis = params.gradeBasis.trim();
    const rawGradeLevel = params.gradeLevel.trim();
    const gradeOverall = rawGradeLevel ? asGradeOverall(rawGradeLevel) : null;
    if (rawGradeLevel && !gradeOverall) {
      return { ok: false, error: `Invalid GRADE confidence level: ${rawGradeLevel}` };
    }
    const grade = gradeOverall
      ? params.omitBlankBasis
        ? { overall: gradeOverall, ...(trimmedBasis ? { basis: trimmedBasis } : {}) }
        : { overall: gradeOverall, basis: trimmedBasis }
      : null;

    const res = await api.client.POST('/api/knowledge/items', {
      body: {
        kind: 'synthesized',
        statement: params.statement,
        ...(params.projectId ? { project_id: params.projectId } : {}),
        ...(params.reviewId ? { review_id: params.reviewId } : {}),
        answers: answerRqId ? [answerRqId] : [],
        ...(grade ? { grade } : params.omitBlankBasis ? {} : { grade: null }),
        quote_ids: [],
        supports: [],
        contests: [],
      },
    });
    if (res.error || (params.requireData && !res.data)) {
      return { ok: false, error: extractError(res.error, params.saveErrorFallback) };
    }
    return { ok: true, data: res.data as Record<string, unknown> | undefined, answerRqId };
  } catch (err) {
    return { ok: false, error: extractError(err, params.saveErrorFallback) };
  }
}

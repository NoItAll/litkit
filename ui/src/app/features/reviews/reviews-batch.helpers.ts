import { type WritableSignal } from '@angular/core';
import { type ApiService } from '../../core/api.service';
import { type ToastService } from '../../core/toast.service';
import { asRecord, extractError, shortModelName } from '../../core/ui-utils';
import { type WorkspaceStateService, resolveSettingModel } from '../../core/workspace-state.service';
import {
  type BatchConfirmKind,
  type BlindDiff,
  OFFLINE_AGENT_TOOLTIP,
  type PendingBatchConfirm,
  buildBatchConfirmDetails,
  parseCompareBlindResponse,
} from './review-helpers';

export interface ReviewsBatchContext {
  api: ApiService;
  toast: ToastService;
  wsState: WorkspaceStateService;
  activeSlug(): string;
  activeReviewId(): string;
  activeReviewSlug(): string;
  activeReviewAppraisal(): boolean;
  grid(): Record<string, unknown> | null;
  sortedGridRows(): Record<string, unknown>[];
  gridColumnsList(): Record<string, unknown>[];
  screenableCandidates(): Record<string, unknown>[];
  gridLlmModel: WritableSignal<string>;
  comparingBlind: WritableSignal<boolean>;
  launchingJob: WritableSignal<boolean>;
  error: WritableSignal<string>;
  blindDiffs: WritableSignal<BlindDiff[]>;
  blindChecked: WritableSignal<boolean>;
  blindHasData: WritableSignal<boolean>;
  blindComparedCount: WritableSignal<number>;
  blindLlmUsed: WritableSignal<boolean>;
  blindLlmModel: WritableSignal<string | null>;
  extraBlindPayload: WritableSignal<unknown>;
  pendingBatchConfirm: WritableSignal<PendingBatchConfirm | null>;
  loadDetail(ref: string): Promise<void>;
  screenReviewAbstracts(
    candidateIdsSnapshot?: readonly string[],
    targetGrid?: Record<string, unknown> | null,
    model?: string,
  ): Promise<void>;
}

export function resolveGridModelPlaceholder(
  wsState: WorkspaceStateService,
  action?: 'fill_cells' | 'blind_second_reader' | 'compare_blind' | 'screen_abstracts',
): string {
  const settings = wsState.settings?.();
  const sr =
    typeof wsState.secondReaderModel === 'function'
      ? wsState.secondReaderModel()
      : resolveSettingModel(settings, 'second_reader_model');
  const small =
    typeof wsState.smallModel === 'function'
      ? wsState.smallModel()
      : resolveSettingModel(settings, 'small_model');
  const primary =
    typeof wsState.defaultModel === 'function'
      ? wsState.defaultModel()
      : resolveSettingModel(settings, 'default_model');
  if (action === 'blind_second_reader' && sr) {
    return `Second-reader (${shortModelName(sr)})`;
  }
  if (small) return `Secondary (${shortModelName(small)})`;
  if (primary) return `Secondary → Primary (${shortModelName(primary)})`;
  return 'OpenCode default';
}

export function countEmptyGridCells(
  rows: readonly Record<string, unknown>[],
  cols: readonly Record<string, unknown>[],
): number {
  let emptyCellCount = 0;
  for (const row of rows) {
    const cells = asRecord(row['cells']) ?? {};
    for (const col of cols) {
      const val = cells[String(col['key'] ?? '')];
      if (!val || (Array.isArray(val) && val.length === 0)) emptyCellCount += 1;
    }
  }
  return emptyCellCount;
}

export async function runCompareBlind(
  ctx: ReviewsBatchContext,
  overrideModel?: string,
): Promise<void> {
  const reviewId = ctx.activeReviewId();
  if (!reviewId || ctx.comparingBlind()) return;
  ctx.comparingBlind.set(true);
  ctx.error.set('');
  const activeBefore = ctx.activeSlug();
  const stillActive = () => {
    if (activeBefore && ctx.activeSlug() !== activeBefore) return false;
    return !ctx.grid() || ctx.activeReviewId() === reviewId;
  };
  const cleanModel = (overrideModel ?? ctx.gridLlmModel()).trim();
  try {
    const res = await ctx.api.client.POST('/api/reviews/{ref}/compare-blind', {
      params: { path: { ref: reviewId } },
      body: { model: cleanModel || null },
    });
    if (!stillActive()) return;
    if (res.error) {
      const msg = extractError(res.error, 'Blind comparison failed');
      ctx.error.set(msg);
      ctx.toast.show(msg, 'error');
      return;
    }
    const resObj = asRecord(res.data);
    ctx.blindLlmUsed.set(Boolean(resObj?.['llm_used']));
    ctx.blindLlmModel.set(resObj?.['model'] ? String(resObj['model']).trim() : null);
    ctx.extraBlindPayload.set(res.data);
    await ctx.loadDetail(reviewId);
    if (!stillActive()) return;
    const parsed = parseCompareBlindResponse(res.data, ctx.grid());
    ctx.blindDiffs.set(parsed.diffs);
    ctx.blindHasData.set(parsed.hasBlindData);
    ctx.blindComparedCount.set(parsed.blindCount);
    ctx.blindChecked.set(true);
    if (!parsed.hasBlindData) {
      ctx.toast.show('No second-reader extraction yet — run blind second reader first', 'info');
    } else if (parsed.diffs.length === 0) {
      ctx.toast.show(`Blind comparison: 0 disagreements (${parsed.blindCount} paper(s) compared)`, 'success');
    } else {
      ctx.toast.show(`Blind comparison: ${parsed.diffs.length} disagreement(s)`, 'info');
    }
  } catch (e) {
    if (!stillActive()) return;
    const msg = extractError(e, 'Blind comparison failed');
    ctx.error.set(msg);
    ctx.toast.show(msg, 'error');
  } finally {
    if (stillActive()) ctx.comparingBlind.set(false);
  }
}

export function buildPendingBatchConfirm(
  ctx: ReviewsBatchContext,
  kind: BatchConfirmKind,
): PendingBatchConfirm | null {
  const revId = ctx.activeReviewId();
  const revSlug = ctx.activeReviewSlug();
  if (!revId) return null;
  if (kind === 'screen_abstracts') {
    const candidateIds = ctx.screenableCandidates().map((s) => String(s['id']));
    if (candidateIds.length === 0) return null;
    return {
      ...buildBatchConfirmDetails({
        kind,
        paperCount: candidateIds.length,
        online: ctx.wsState.online(),
        settings: ctx.wsState.settings(),
        selectedModel: '',
        modelPlaceholder: resolveGridModelPlaceholder(ctx.wsState, 'screen_abstracts'),
      }),
      reviewId: revId,
      reviewSlug: revSlug,
      candidateIds,
    };
  }
  const rows = ctx.sortedGridRows();
  const cols = ctx.gridColumnsList();
  if (!ctx.wsState.online() || rows.length === 0) return null;
  const emptyCellCount = kind === 'fill_cells' ? countEmptyGridCells(rows, cols) : 0;
  return {
    ...buildBatchConfirmDetails({
      kind,
      paperCount: rows.length,
      columnCount: cols.length,
      emptyCellCount,
      totalCellCount: rows.length * cols.length,
      appraisal: ctx.activeReviewAppraisal(),
      settings: ctx.wsState.settings(),
      selectedModel: ctx.gridLlmModel(),
      modelPlaceholder: resolveGridModelPlaceholder(ctx.wsState, kind),
    }),
    reviewId: revId,
    reviewSlug: revSlug,
  };
}

export async function runLaunchReviewJob(
  ctx: Pick<ReviewsBatchContext, 'api' | 'toast' | 'launchingJob'>,
  cmd: 'propose' | 'verify',
  text: string,
  successMsg: string,
  model?: string,
): Promise<void> {
  if (ctx.launchingJob()) return;
  ctx.launchingJob.set(true);
  const cleanModel = (model ?? '').trim();
  try {
    const res = await ctx.api.client.POST('/api/jobs', {
      body: cleanModel ? { cmd, text, model: cleanModel } : { cmd, text },
    });
    if (res.error) {
      ctx.toast.show(extractError(res.error, 'Failed to start job'), 'error');
      return;
    }
    ctx.toast.show(successMsg, 'success');
  } catch (e) {
    ctx.toast.show(extractError(e, 'Failed to start job'), 'error');
  } finally {
    ctx.launchingJob.set(false);
  }
}

export async function executeBatchConfirm(
  ctx: ReviewsBatchContext,
  overrideModel?: string,
): Promise<void> {
  if (ctx.launchingJob()) return;
  const dlg = ctx.pendingBatchConfirm();
  ctx.pendingBatchConfirm.set(null);
  if (!dlg || !ctx.grid() || ctx.activeReviewId() !== dlg.reviewId) return;
  const chosenModel = (overrideModel ?? dlg.selectedModel ?? '').trim();
  if (dlg.kind === 'fill_cells' || dlg.kind === 'blind_second_reader') {
    if (!ctx.wsState.online()) {
      ctx.toast.show(OFFLINE_AGENT_TOOLTIP, 'error');
      return;
    }
    if (ctx.sortedGridRows().length === 0) {
      ctx.toast.show('Include at least one paper in Step 1 first', 'info');
      return;
    }
  }
  if (dlg.kind === 'fill_cells') {
    await runLaunchReviewJob(ctx, 'propose', 'cells --review ' + dlg.reviewSlug, 'Extraction fill job started', chosenModel);
  } else if (dlg.kind === 'blind_second_reader') {
    await runLaunchReviewJob(ctx, 'verify', '--blind ' + dlg.reviewSlug, 'Blind second-reader job started', chosenModel);
  } else if (dlg.kind === 'screen_abstracts') {
    await ctx.screenReviewAbstracts(dlg.candidateIds, undefined, chosenModel);
  }
}

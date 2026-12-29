import { type WritableSignal } from '@angular/core';
import { type ApiService } from '../../core/api.service';
import { type ToastService } from '../../core/toast.service';
import { asRecord, extractError } from '../../core/ui-utils';
import {
  type ScreeningStatus,
  planScreeningAction,
  resolveScreeningReason,
} from './review-helpers';

export interface ScreenProgress {
  current: number;
  total: number;
  included: number;
  excluded: number;
}

export interface ScreeningStoreContext {
  api: ApiService;
  toast: ToastService;
  activeSlug(): string;
  activeReviewId(): string;
  grid(): Record<string, unknown> | null;
  screenableCandidates(): Record<string, unknown>[];
  inclusionsBySource(): Map<string, Record<string, unknown>>;
  proposalsBySource(): Map<string, Record<string, unknown>>;
  screeningReview: WritableSignal<boolean>;
  screeningReviewId: WritableSignal<string>;
  screenProgress: WritableSignal<ScreenProgress | null>;
  reasonDrafts: WritableSignal<Record<string, string>>;
  reasonStatuses: WritableSignal<Record<string, 'saving' | 'saved'>>;
  busySources: WritableSignal<Record<string, boolean>>;
  rowErrors: WritableSignal<Record<string, string>>;
  error: WritableSignal<string>;
  isReviewStillActive(revId: string, startSlug: string): boolean;
  loadDetail(ref: string): Promise<void>;
  loadBase(): Promise<void>;
  focusReason(sourceId: string): void;
}

export function computeCandidateStatus(
  inclusionsBySource: Map<string, Record<string, unknown>>,
  proposalsBySource: Map<string, Record<string, unknown>>,
  sourceId: string,
  sourceSlug: string,
): ScreeningStatus {
  const inc = inclusionsBySource.get(sourceId);
  const prop = proposalsBySource.get(sourceId) ?? proposalsBySource.get(sourceSlug);
  const propId = prop ? String(prop['id'] ?? '') : '';
  const propAfter = asRecord(prop?.['after']) ?? {};
  const propDec = String(propAfter['decision'] ?? '');
  const propReason = String(propAfter['reason'] ?? '');
  const proposed = (reason: string): ScreeningStatus => ({
    decision: propDec || 'maybe',
    owner: 'agent',
    reason,
    label: propDec ? `Proposed: ${propDec}` : 'Proposed',
    cssClass: 'proposed',
    proposalId: propId,
  });

  if (inc && String(inc['owner']) === 'human') {
    const dec = String(inc['decision'] ?? 'maybe');
    const reason = String(inc['reason'] ?? '');
    if (dec === 'include') return { decision: dec, owner: 'human', reason, label: 'Included', cssClass: 'included', proposalId: propId };
    if (dec === 'exclude') return { decision: dec, owner: 'human', reason, label: 'Excluded', cssClass: 'excluded', proposalId: propId };
    if (prop) return proposed(propReason || reason);
    return { decision: 'maybe', owner: 'human', reason, label: 'Undecided', cssClass: 'undecided', proposalId: propId };
  }
  if (prop) return proposed(propReason);
  if (inc && String(inc['owner']) !== 'human') {
    const dec = String(inc['decision'] ?? '');
    return {
      decision: dec,
      owner: String(inc['owner'] ?? 'agent'),
      reason: String(inc['reason'] ?? ''),
      label: dec ? `Proposed: ${dec}` : 'Proposed',
      cssClass: 'proposed',
      proposalId: propId,
    };
  }
  return { decision: '', owner: '', reason: '', label: 'Undecided', cssClass: 'undecided', proposalId: '' };
}

/**
 * Coordinates per-source screening mutations, per-source reason saved timers, and sequential abstract screening.
 */
export class ReviewsScreeningController {
  private cancelReviewScreen = false;
  pendingSseReloadAfterScreen = false;
  private readonly reasonStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly ctx: ScreeningStoreContext) {}

  stopReviewScreen(): void {
    this.cancelReviewScreen = true;
  }

  clearReasonStatusTimers(): void {
    for (const timer of this.reasonStatusTimers.values()) clearTimeout(timer);
    this.reasonStatusTimers.clear();
  }

  dispose(): void {
    this.cancelReviewScreen = true;
    this.clearReasonStatusTimers();
  }

  private setSourceBusy(sourceId: string, busy: boolean): void {
    this.ctx.busySources.update((m) => {
      const next = { ...m };
      if (busy) next[sourceId] = true;
      else delete next[sourceId];
      return next;
    });
  }

  private setRowError(sourceId: string, msg: string): void {
    this.ctx.rowErrors.update((m) => ({ ...m, [sourceId]: msg }));
  }

  clearRowError(sourceId: string): void {
    this.ctx.rowErrors.update((m) => {
      if (!(sourceId in m)) return m;
      const next = { ...m };
      delete next[sourceId];
      return next;
    });
  }

  private markReasonSaved(sourceId: string): void {
    const prev = this.reasonStatusTimers.get(sourceId);
    if (prev) clearTimeout(prev);
    this.ctx.reasonStatuses.update((m) => ({ ...m, [sourceId]: 'saved' }));
    const timer = setTimeout(() => {
      this.ctx.reasonStatuses.update((m) => {
        if (m[sourceId] !== 'saved') return m;
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
      this.reasonStatusTimers.delete(sourceId);
    }, 2200);
    this.reasonStatusTimers.set(sourceId, timer);
  }

  candidateStatus(sourceId: string, sourceSlug: string): ScreeningStatus {
    return computeCandidateStatus(
      this.ctx.inclusionsBySource(),
      this.ctx.proposalsBySource(),
      sourceId,
      sourceSlug,
    );
  }

  async screenReviewAbstracts(
    candidateIdsSnapshot?: readonly string[],
    targetGrid?: Record<string, unknown> | null,
    model?: string,
  ): Promise<void> {
    const revObj = asRecord((targetGrid ?? this.ctx.grid())?.['review']);
    const revId = String(revObj?.['id'] ?? '');
    const revSlug = String(revObj?.['slug'] ?? '');
    const cleanModel = (model ?? '').trim();
    const candidates = candidateIdsSnapshot
      ? [...candidateIdsSnapshot]
      : this.ctx.screenableCandidates().map((s) => String(s['id']));
    if (!revId || candidates.length === 0 || this.ctx.screeningReview()) return;
    this.ctx.screeningReview.set(true);
    this.ctx.screeningReviewId.set(revId);
    this.cancelReviewScreen = false;
    this.pendingSseReloadAfterScreen = false;
    let totalIncluded = 0;
    let totalExcluded = 0;
    let attempted = 0;
    let failed = 0;
    let abortedNotFound = false;
    let firstErr = '';
    try {
      for (let i = 0; i < candidates.length; i++) {
        if (this.cancelReviewScreen) break;
        this.ctx.screenProgress.set({ current: i + 1, total: candidates.length, included: totalIncluded, excluded: totalExcluded });
        attempted += 1;
        try {
          const res = await this.ctx.api.client.POST('/api/reviews/{ref}/screen-sources', {
            params: { path: { ref: revId } },
            body: cleanModel
              ? { source_ids: [candidates[i]], model: cleanModel }
              : { source_ids: [candidates[i]] },
          });
          if (res.error || !res.data) {
            failed += 1;
            if (!firstErr) firstErr = extractError(res.error, 'Screening failed');
            if (res.response?.status === 404) {
              abortedNotFound = true;
              break;
            }
            continue;
          }
          const d = res.data as Record<string, unknown>;
          totalIncluded += Number(d['included'] ?? 0);
          totalExcluded += Number(d['excluded'] ?? 0);
          this.ctx.screenProgress.set({ current: i + 1, total: candidates.length, included: totalIncluded, excluded: totalExcluded });
        } catch (err) {
          failed += 1;
          if (!firstErr) firstErr = extractError(err, 'Screening failed');
        }
      }
      const needsReload = totalIncluded + totalExcluded > 0 || this.pendingSseReloadAfterScreen;
      this.pendingSseReloadAfterScreen = false;
      if (needsReload) {
        const active = this.ctx.activeSlug();
        const stillOnReview =
          (this.ctx.grid() !== null && this.ctx.activeReviewId() === revId) ||
          (Boolean(active) && (active === revSlug || active === revId));
        if (stillOnReview) await Promise.all([this.ctx.loadDetail(revId), this.ctx.loadBase()]);
        else await this.ctx.loadBase();
      }
      const stopped = this.cancelReviewScreen && attempted < candidates.length;
      const stoppedNote = stopped ? ` (stopped after ${attempted} of ${candidates.length})` : '';
      const failNote = failed > 0 ? ` (${failed} failed)` : '';
      if (abortedNotFound && totalIncluded + totalExcluded === 0) {
        this.ctx.toast.show(firstErr || 'Review no longer exists', 'error');
      } else if (failed > 0 && totalIncluded + totalExcluded === 0) {
        this.ctx.toast.show(`${firstErr || 'Screening failed'}${stoppedNote}`, 'error');
      } else if (totalIncluded + totalExcluded > 0) {
        this.ctx.toast.show(
          `Screened ${totalIncluded + totalExcluded} source(s): ${totalIncluded} proposed include, ${totalExcluded} proposed exclude${stoppedNote}${failNote}`,
          failed > 0 ? 'info' : 'success',
        );
      } else {
        this.ctx.toast.show(`No undecided sources screened${stoppedNote}`, 'info');
      }
    } finally {
      this.ctx.screeningReview.set(false);
      this.ctx.screeningReviewId.set('');
      this.ctx.screenProgress.set(null);
      this.cancelReviewScreen = false;
      this.pendingSseReloadAfterScreen = false;
    }
  }

  /** Save typed screening reason on Enter/blur when row already has a human decision (U6-3). */
  async saveReasonIfChanged(sourceId: string, st: ScreeningStatus): Promise<void> {
    const reviewId = this.ctx.activeReviewId();
    const startSlug = this.ctx.activeSlug();
    if (!reviewId || st.owner !== 'human' || (st.decision !== 'include' && st.decision !== 'exclude')) return;
    const drafts = this.ctx.reasonDrafts();
    if (!Object.prototype.hasOwnProperty.call(drafts, sourceId)) return;
    const nextReason = drafts[sourceId].trim();
    if (nextReason === st.reason.trim() || this.ctx.busySources()[sourceId]) return;

    this.setSourceBusy(sourceId, true);
    this.clearRowError(sourceId);
    this.ctx.reasonStatuses.update((m) => ({ ...m, [sourceId]: 'saving' }));
    const clearStatus = () =>
      this.ctx.reasonStatuses.update((m) => {
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
    try {
      const res = await this.ctx.api.client.POST('/api/reviews/{ref}/inclusion', {
        params: { path: { ref: reviewId } },
        body: { source_id: sourceId, decision: st.decision as 'include' | 'exclude', reason: nextReason },
      });
      const stillActive = this.ctx.isReviewStillActive(reviewId, startSlug);
      if (res.error) {
        const msg = extractError(res.error, 'Failed to save reason');
        if (stillActive) {
          this.setRowError(sourceId, msg);
          clearStatus();
        }
        this.ctx.toast.show(msg, 'error');
        return;
      }
      if (!stillActive) return;
      this.ctx.reasonDrafts.update((m) => {
        const next = { ...m };
        delete next[sourceId];
        return next;
      });
      this.markReasonSaved(sourceId);
      await this.ctx.loadDetail(reviewId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to save reason';
      if (this.ctx.isReviewStillActive(reviewId, startSlug)) {
        this.setRowError(sourceId, msg);
        clearStatus();
      }
      this.ctx.toast.show(msg, 'error');
    } finally {
      this.setSourceBusy(sourceId, false);
    }
  }

  async decideSource(
    sourceId: string,
    sourceSlug: string,
    decision: 'include' | 'exclude' | 'maybe',
    proposalId: string,
  ): Promise<void> {
    const reviewId = this.ctx.activeReviewId();
    const startSlug = this.ctx.activeSlug();
    if (!reviewId || this.ctx.busySources()[sourceId]) return;
    this.setSourceBusy(sourceId, true);
    this.clearRowError(sourceId);
    this.ctx.error.set('');
    try {
      const st = this.candidateStatus(sourceId, sourceSlug);
      const effectiveStatus: ScreeningStatus = { ...st, proposalId: proposalId || st.proposalId };
      const reason = resolveScreeningReason(this.ctx.reasonDrafts(), sourceId, decision, effectiveStatus);
      const plan = planScreeningAction(decision, effectiveStatus, reason);

      if (plan.mode === 'accept_proposal' && effectiveStatus.proposalId) {
        const acc = await this.ctx.api.client.POST('/api/proposals/{proposal_id}/accept', {
          params: { path: { proposal_id: effectiveStatus.proposalId } },
          body: {},
        });
        if (acc.error) {
          const msg = extractError(acc.error, 'Failed to accept screening proposal');
          if (this.ctx.isReviewStillActive(reviewId, startSlug)) this.setRowError(sourceId, msg);
          this.ctx.toast.show(msg, 'error');
          return;
        }
        if (plan.updateReasonAfterAccept) {
          const upd = await this.ctx.api.client.POST('/api/reviews/{ref}/inclusion', {
            params: { path: { ref: reviewId } },
            body: { source_id: sourceId, decision, reason },
          });
          if (upd.error) {
            const msg = extractError(upd.error, 'Decision accepted, but failed to update reason');
            if (this.ctx.isReviewStillActive(reviewId, startSlug)) this.setRowError(sourceId, msg);
            this.ctx.toast.show(msg, 'error');
            return;
          }
        }
      } else {
        const res = await this.ctx.api.client.POST('/api/reviews/{ref}/inclusion', {
          params: { path: { ref: reviewId } },
          body: { source_id: sourceId, decision, reason },
        });
        if (res.error) {
          const msg = extractError(res.error, 'Failed to save screening decision');
          if (this.ctx.isReviewStillActive(reviewId, startSlug)) this.setRowError(sourceId, msg);
          this.ctx.toast.show(msg, 'error');
          return;
        }
        if (plan.dismissProposal && effectiveStatus.proposalId) {
          const dis = await this.ctx.api.client.POST('/api/proposals/{proposal_id}/dismiss', {
            params: { path: { proposal_id: effectiveStatus.proposalId } },
          });
          if (dis.error) {
            const msg = extractError(dis.error, 'Decision saved, but failed to dismiss AI proposal');
            const stillActive = this.ctx.isReviewStillActive(reviewId, startSlug);
            if (stillActive) this.setRowError(sourceId, msg);
            this.ctx.toast.show(msg, 'error');
            if (stillActive) await Promise.all([this.ctx.loadDetail(reviewId), this.ctx.loadBase()]);
            else await this.ctx.loadBase();
            return;
          }
        }
      }

      const stillActive = this.ctx.isReviewStillActive(reviewId, startSlug);
      if (stillActive) {
        this.ctx.reasonDrafts.update((m) => {
          const next = { ...m };
          delete next[sourceId];
          return next;
        });
      }
      const label = decision === 'include' ? 'Included' : decision === 'exclude' ? 'Excluded' : 'Cleared';
      this.ctx.toast.show(`Screening saved: ${label}`, 'success');
      if (stillActive) {
        await Promise.all([this.ctx.loadDetail(reviewId), this.ctx.loadBase()]);
        if (decision === 'exclude' && !reason && this.ctx.isReviewStillActive(reviewId, startSlug)) {
          this.ctx.focusReason(sourceId);
        }
      } else {
        await this.ctx.loadBase();
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to save screening decision';
      if (this.ctx.isReviewStillActive(reviewId, startSlug)) this.setRowError(sourceId, msg);
      this.ctx.toast.show(msg, 'error');
    } finally {
      this.setSourceBusy(sourceId, false);
    }
  }
}

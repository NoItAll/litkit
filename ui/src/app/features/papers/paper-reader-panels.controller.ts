import { computed, signal } from '@angular/core';
import { ApiService } from '../../core/api.service';
import { ClaimSubmissionService } from '../../core/claim-submission.service';
import { ToastService } from '../../core/toast.service';
import { extractError, runMutation } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { PASSAGE_GROUPS, labeledPassagesForSource } from './papers-helpers';

export interface PaperReaderPanelsConfig {
  api: ApiService;
  toast: ToastService;
  ws: WorkspaceStateService;
  claimSubmit: ClaimSubmissionService;
  getSelected: () => Record<string, unknown> | null;
  getAllStudies: () => Record<string, unknown>[];
  getSourceClaims: () => Record<string, unknown>[];
  getSourceQuotes: () => Record<string, unknown>[];
  setClaimsSubtab: (tab: string) => void;
  loadLibrary: (includeInbox?: boolean, refreshReader?: boolean) => Promise<void>;
  refreshReaderPanels: (sourceId: string) => Promise<void>;
}

/**
 * Plain-TS Signal controller for the Reader companion panels:
 * owns Profile/Study/Coverage inline editing & checks and Claims/Aims/Figures/Quotes actions.
 */
export class PaperReaderPanelsController {
  // Aims, Figures, Study/Profile, Claims inline editors
  readonly addingAim = signal(false);
  newAimText = '';
  readonly savingAim = signal(false);
  readonly newAimFocusTick = signal(0);
  readonly describingFigures = signal(false);
  readonly describingFigId = signal('');
  readonly editingStudy = signal('');
  studyDraft: Record<string, string> = {};
  readonly editingProfileField = signal('');
  editingProfileVal = '';
  readonly rejectingProfileField = signal('');
  rejectProfileReason = '';
  readonly rejectingClaimId = signal('');
  rejectClaimReason = '';
  readonly rejectingAimId = signal('');
  rejectAimReason = '';
  readonly rejectingCoverage = signal('');
  rejectCoverageReason = '';
  readonly addingQuoteForClaimId = signal('');
  addClaimQuoteId = '';
  addClaimQuoteText = '';
  readonly savingClaimQuote = signal(false);

  readonly selectableSourceQuotes = computed(() =>
    this.cfg.getSourceQuotes().filter((q) => String(q['check_state'] ?? '') !== 'rejected'),
  );

  readonly passageGroups = computed(() => {
    const groups = new Map<string, Record<string, unknown>[]>(PASSAGE_GROUPS.map((g) => [g.label, []]));
    for (const q of labeledPassagesForSource(this.cfg.getSourceQuotes())) {
      const tag = String(q['label'] ?? '').trim();
      const label = PASSAGE_GROUPS.find((g) => g.match === tag.split('/')[0])?.label ?? tag;
      groups.set(label, [...(groups.get(label) ?? []), q]);
    }
    return [...groups].filter(([, quotes]) => quotes.length > 0).map(([label, quotes]) => ({ label, quotes }));
  });

  constructor(private readonly cfg: PaperReaderPanelsConfig) {}

  resetOnSourceChange(): void {
    this.addingAim.set(false);
    this.newAimText = '';
    this.rejectingAimId.set('');
    this.rejectAimReason = '';
    this.editingProfileField.set('');
    this.editingStudy.set('');
    this.editingProfileVal = '';
    this.rejectingProfileField.set('');
    this.rejectProfileReason = '';
    this.rejectingCoverage.set('');
    this.rejectCoverageReason = '';
    this.rejectingClaimId.set('');
    this.rejectClaimReason = '';
    this.closeAddQuoteToClaim();
  }

  // ==================== PROFILE, STUDY, COVERAGE, CLAIMS, AIMS, FIGURES ====================
  async checkPassage(sel: Record<string, unknown>, id: string, verdict: 'accept' | 'reject'): Promise<void> {
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/quotes/{quote_id}/check', {
          params: { path: { quote_id: id } },
          body: { verdict, note: '' },
        }),
      errMsg: 'Could not save the check',
      onSuccess: async () => {
        await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
  }

  profileFieldQuote(sel: Record<string, unknown>, field: string): Record<string, unknown> | null {
    const pf = this.profileField(sel, field);
    if (!pf) return null;
    const qid = String(pf['quote_id'] ?? '').trim();
    if (qid) {
      const hit = this.cfg.getSourceQuotes().find((q) => String(q['id']) === qid);
      if (hit) return hit;
    }
    if (pf['quote_text']) {
      return {
        text: pf['quote_text'],
        page: pf['quote_page'] ?? null,
        lines: pf['quote_lines'] ?? null,
      };
    }
    return null;
  }

  studyOf(sel: Record<string, unknown>): Record<string, unknown> | null {
    return this.cfg.getAllStudies().find((st) => st['id'] === sel['study_id']) ?? null;
  }

  studyProfile(st: Record<string, unknown>): Record<string, string> {
    return (st['profile'] as Record<string, string> | undefined) ?? {};
  }

  startEditStudy(st: Record<string, unknown>): void {
    this.studyDraft = { ...this.studyProfile(st) };
    this.editingStudy.set(String(st['id']));
  }

  async saveStudy(st: Record<string, unknown>): Promise<void> {
    const profile = Object.fromEntries(Object.entries(this.studyDraft).filter(([, v]) => v.trim()));
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.PUT('/api/studies/{study}', {
          params: { path: { study: String(st['id']) } },
          body: { profile },
        }),
      okMsg: 'Study saved',
      errMsg: 'Could not save the study',
      onSuccess: async () => {
        this.editingStudy.set('');
        await this.cfg.loadLibrary(false);
      },
    });
  }

  profileField(sel: Record<string, unknown>, field: string): Record<string, unknown> | null {
    return ((sel['profile'] as Record<string, Record<string, unknown>> | undefined) ?? {})[field] ?? null;
  }

  startEditProfile(sel: Record<string, unknown>, field: string): void {
    this.editingProfileField.set(field);
    this.editingProfileVal = String(this.profileField(sel, field)?.['value'] ?? '');
    this.rejectingProfileField.set('');
  }

  async saveProfileField(sel: Record<string, unknown>, field: string): Promise<void> {
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.PUT('/api/sources/{ref}/profile/{field}', {
          params: { path: { ref: String(sel['id']), field } },
          body: { value: this.editingProfileVal.trim() },
        }),
      okMsg: 'Profile field saved',
      errMsg: 'Save failed',
      onSuccess: async () => {
        this.editingProfileField.set('');
        await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
  }

  async approveProfileField(sel: Record<string, unknown>, field: string): Promise<void> {
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/sources/{ref}/profile/{field}/check', {
          params: { path: { ref: String(sel['id']), field } },
          body: { verdict: 'accept', note: '' },
        }),
      okMsg: 'Profile field approved',
      errMsg: 'Approve failed',
      onSuccess: async () => {
        await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
  }

  startRejectProfile(field: string): void {
    this.rejectingProfileField.set(field);
    this.rejectProfileReason = '';
    this.editingProfileField.set('');
  }

  async confirmRejectProfile(sel: Record<string, unknown>, field: string): Promise<void> {
    const note = this.rejectProfileReason.trim();
    if (!note) return;
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/sources/{ref}/profile/{field}/check', {
          params: { path: { ref: String(sel['id']), field } },
          body: { verdict: 'reject', note },
        }),
      okMsg: 'Profile field rejected',
      okKind: 'info',
      errMsg: 'Reject failed',
      onSuccess: async () => {
        this.rejectingProfileField.set('');
        this.rejectProfileReason = '';
        await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
  }

  paperQuestions(sel: Record<string, unknown>): Record<string, unknown>[] {
    return (sel['paper_questions'] as Record<string, unknown>[] | undefined) ?? [];
  }

  activeAims(sel: Record<string, unknown>): Record<string, unknown>[] {
    return this.paperQuestions(sel).filter((q) => q['check_state'] !== 'rejected');
  }

  unlinkedAims(sel: Record<string, unknown>, item: Record<string, unknown>): Record<string, unknown>[] {
    const linked = new Set(this.paperQuestions(item).map((q) => q['id']));
    return this.activeAims(sel).filter((q) => !linked.has(q['id']));
  }

  openAddPaperAim(): void {
    this.cfg.setClaimsSubtab('paper_rqs');
    this.addingAim.set(true);
    this.newAimFocusTick.update((n) => n + 1);
  }

  async describeFigures(sel: Record<string, unknown>, figId?: string, force = false): Promise<void> {
    if (this.describingFigures() || !this.cfg.ws.online()) return;
    const sid = String(sel['id'] ?? '');
    if (!sid) return;
    this.describingFigures.set(true);
    this.describingFigId.set(figId ?? '');
    try {
      const body: { fig_id?: string | null; model?: string | null; force: boolean } = { force: Boolean(force) };
      if (figId) body.fig_id = figId;
      const res = await this.cfg.api.client.POST('/api/sources/{ref}/figures/describe', {
        params: { path: { ref: sid } },
        body,
      });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Could not describe figure images'), 'error');
        return;
      }
      const data = (res.data ?? {}) as Record<string, unknown>;
      const described = Number(data['described'] ?? 0);
      const skipped = Number(data['skipped'] ?? 0);
      const errors = Array.isArray(data['errors'])
        ? (data['errors'] as Array<Record<string, unknown>>)
        : [];
      const firstErr = String(errors[0]?.['error'] ?? '').trim() || 'Could not describe figure images';
      if (errors.length > 0 && described === 0) {
        this.cfg.toast.show(firstErr, 'error');
      } else if (errors.length > 0 && described > 0) {
        this.cfg.toast.show(
          `Described ${described} figure image${described === 1 ? '' : 's'}; ${errors.length} failed (${firstErr})`,
          'info',
        );
      } else if (described > 0) {
        this.cfg.toast.show(
          figId ? 'Figure image described' : `Described ${described} figure image${described === 1 ? '' : 's'}`,
          'success',
        );
      } else if (skipped > 0) {
        this.cfg.toast.show('Figure images are already described', 'info');
      } else {
        this.cfg.toast.show('No cropped figure images available to describe', 'info');
      }
      await this.cfg.refreshReaderPanels(sid);
    } catch (e) {
      this.cfg.toast.show(extractError(e, 'Could not describe figure images'), 'error');
    } finally {
      this.describingFigures.set(false);
      this.describingFigId.set('');
    }
  }

  async addPaperAim(sel: Record<string, unknown>): Promise<void> {
    const q = this.newAimText.trim();
    if (!q || this.savingAim()) return;
    await runMutation({
      busy: this.savingAim,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/sources/{ref}/paper-questions', {
          params: { path: { ref: String(sel['id']) } },
          body: { question: q, quote_id: null },
        }),
      okMsg: 'Paper aim added',
      errMsg: 'Could not add paper aim',
      onSuccess: async () => {
        this.newAimText = '';
        this.addingAim.set(false);
        await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
  }

  async setAimLinks(sel: Record<string, unknown>, item: Record<string, unknown>, aimId: string, linked: boolean): Promise<void> {
    if (!aimId) return;
    const ids = this.paperQuestions(item).map((q) => String(q['id'])).filter((id) => id !== aimId);
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.PUT('/api/knowledge/items/{item_id}/paper-questions', {
          params: { path: { item_id: String(item['id']) } },
          body: { paper_rq_ids: linked ? [...ids, aimId] : ids },
        }),
      errMsg: 'Could not change the link',
      onSuccess: async () => {
        await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
  }

  async checkAim(sel: Record<string, unknown>, aimId: string, verdict: 'accept' | 'reject'): Promise<void> {
    const note = verdict === 'reject' ? this.rejectAimReason.trim() : '';
    if (verdict === 'reject' && !note) return;
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/sources/{ref}/paper-questions/{paper_rq_id}/check', {
          params: { path: { ref: String(sel['id']), paper_rq_id: aimId } },
          body: { verdict, note },
        }),
      errMsg: 'Could not save the check',
      onSuccess: async () => {
        this.rejectingAimId.set('');
        await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
  }

  async checkCoverage(sel: Record<string, unknown>, rqId: string, verdict: 'accept' | 'reject'): Promise<void> {
    const note = verdict === 'reject' ? this.rejectCoverageReason.trim() : '';
    if (verdict === 'reject' && !note) return;
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/sources/{ref}/rq-coverage/{rq_id}/check', {
          params: { path: { ref: String(sel['id']), rq_id: rqId } },
          body: { verdict, note },
        }),
      errMsg: 'Could not save the check',
      onSuccess: async () => {
        this.rejectingCoverage.set('');
        await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
  }

  summaries(sel: Record<string, unknown>): Record<string, unknown>[] {
    return (sel['summaries'] as Record<string, unknown>[] | undefined) ?? [];
  }

  rqCoverage(sel: Record<string, unknown>): Record<string, unknown>[] {
    return (sel['rq_coverage'] as Record<string, unknown>[] | undefined) ?? [];
  }

  claimQuotes(item: Record<string, unknown>): Record<string, unknown>[] {
    return (item['quotes'] as Record<string, unknown>[] | undefined) ?? [];
  }

  openAddQuoteToClaim(itemId: string): void {
    this.addingQuoteForClaimId.set(itemId);
    this.addClaimQuoteId = '';
    this.addClaimQuoteText = '';
  }

  closeAddQuoteToClaim(): void {
    this.addingQuoteForClaimId.set('');
    this.addClaimQuoteId = '';
    this.addClaimQuoteText = '';
  }

  availableQuotesForClaim(item: Record<string, unknown>): Record<string, unknown>[] {
    const existing = new Set(this.claimQuotes(item).map((q) => String(q['id'] ?? '')));
    return this.selectableSourceQuotes().filter((q) => !existing.has(String(q['id'] ?? '')));
  }

  canRemoveQuoteFromClaim(item: Record<string, unknown>, quote: Record<string, unknown>): boolean {
    const quotes = this.claimQuotes(item);
    if (quotes.length <= 1) return false;
    const itemSid = String(item['source_id'] ?? '').trim();
    const kind = String(item['kind'] ?? '');
    const qid = String(quote['id'] ?? '');
    if ((kind === 'finding' || kind === 'cited') && itemSid) {
      return quotes.some((q) => String(q['id'] ?? '') !== qid && String(q['source_id'] ?? '') === itemSid);
    }
    return true;
  }

  async addQuoteToExistingClaim(sel: Record<string, unknown>, item: Record<string, unknown>): Promise<void> {
    if (this.savingClaimQuote()) return;
    const itemId = String(item['id'] ?? '');
    const sid = String(sel['id'] ?? '');
    const existingIds = this.claimQuotes(item).map((q) => String(q['id'] ?? '')).filter(Boolean);
    let newQuoteId = this.addClaimQuoteId.trim();
    let unverifiedFallback = false;
    this.savingClaimQuote.set(true);
    try {
      if (!newQuoteId) {
        const text = this.addClaimQuoteText.trim();
        if (!text) return;
        const qRes = await this.cfg.claimSubmit.createVerifiedQuote({
          source_id: sid,
          text,
          locator_type: Number(sel['pages'] ?? 0) > 0 ? 'page' : 'line',
          page: null,
        });
        unverifiedFallback = qRes.unverifiedFallback;
        if (!qRes.ok || !qRes.quoteId) {
          this.cfg.toast.show(qRes.error || 'Could not create backing quote', 'error');
          return;
        }
        newQuoteId = qRes.quoteId;
      }
      if (existingIds.includes(newQuoteId)) {
        this.cfg.toast.show('Quotation is already linked to this claim', 'info');
        this.closeAddQuoteToClaim();
        return;
      }
      const res = await this.cfg.api.client.PATCH('/api/knowledge/items/{item_id}', {
        params: { path: { item_id: itemId } },
        body: { quote_ids: [...existingIds, newQuoteId] },
      });
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Could not attach quotation'), 'error');
        return;
      }
      this.closeAddQuoteToClaim();
      this.cfg.toast.show(
        unverifiedFallback ? 'Quotation added to claim (exact verbatim verification failed)' : 'Quotation added to claim',
        unverifiedFallback ? 'info' : 'success',
      );
      await this.cfg.refreshReaderPanels(sid);
    } catch (err) {
      this.cfg.toast.show(extractError(err, 'Could not attach quotation'), 'error');
    } finally {
      this.savingClaimQuote.set(false);
    }
  }

  async removeQuoteFromExistingClaim(
    sel: Record<string, unknown>,
    item: Record<string, unknown>,
    quoteId: string,
  ): Promise<void> {
    const existingIds = this.claimQuotes(item).map((q) => String(q['id'] ?? '')).filter(Boolean);
    const nextIds = existingIds.filter((id) => id !== quoteId);
    if (nextIds.length === 0) return;
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: String(item['id']) } },
          body: { quote_ids: nextIds },
        }),
      okMsg: 'Quotation removed from claim',
      errMsg: 'Could not remove quotation',
      onSuccess: async () => {
        await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
  }

  openObjections(item: Record<string, unknown>): Record<string, unknown>[] {
    return ((item['objections'] as Record<string, unknown>[] | undefined) ?? []).filter((o) => !o['settled']);
  }

  async approveClaim(item: Record<string, unknown>): Promise<void> {
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/knowledge/items/{item_id}/check', {
          params: { path: { item_id: String(item['id']) } },
          body: { verdict: 'accept', note: '', settle_objections: this.openObjections(item).length > 0 },
        }),
      okMsg: 'Claim approved',
      errMsg: 'Approve failed',
      onSuccess: async () => {
        const sel = this.cfg.getSelected();
        if (sel) await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
  }

  passagesOf(method: Record<string, unknown>): Record<string, unknown>[] {
    return (method['passages'] as Record<string, unknown>[] | undefined) ?? [];
  }

  critiquesOf(item: Record<string, unknown>): Record<string, unknown>[] {
    return (item['critiques'] as Record<string, unknown>[] | undefined) ?? [];
  }

  uncheckedClaimIds(): string[] {
    return this.cfg.getSourceClaims()
      .filter((c) => !c['retracted'] && !['checked', 'rejected'].includes(String(c['effective_check_state'])))
      .map((c) => String(c['id']));
  }

  startRejectClaim(itemId: string): void {
    this.rejectingClaimId.set(itemId);
    this.rejectClaimReason = '';
  }

  async confirmRejectClaim(itemId: string): Promise<void> {
    const note = this.rejectClaimReason.trim();
    if (!note) return;
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/knowledge/items/{item_id}/check', {
          params: { path: { item_id: itemId } },
          body: { verdict: 'reject', note },
        }),
      okMsg: 'Claim rejected',
      okKind: 'info',
      errMsg: 'Reject failed',
      onSuccess: async () => {
        this.rejectingClaimId.set('');
        this.rejectClaimReason = '';
        const sel = this.cfg.getSelected();
        if (sel) await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
  }

  async runSourceVerify(sel: Record<string, unknown>, blind: boolean): Promise<void> {
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/jobs', {
          body: { cmd: 'verify', text: blind ? `--blind ${String(sel['slug'])}` : String(sel['slug']) },
        }),
      okMsg: blind ? 'Started blind audit' : 'Started verification',
      errMsg: 'Could not start /verify',
    });
  }
}

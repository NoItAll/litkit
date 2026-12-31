import { WritableSignal, computed, signal } from '@angular/core';
import { ApiService } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { ClaimSubmissionService } from '../../core/claim-submission.service';
import { ToastService } from '../../core/toast.service';
import { runMutation } from '../../core/ui-utils';

export interface ClaimInspectorConfig {
  api: ApiService;
  check: CheckService;
  claimSubmit: ClaimSubmissionService;
  toast: ToastService;
  mutating: WritableSignal<boolean>;
  getItems: () => Record<string, unknown>[];
  getItemById: (id: string) => Record<string, unknown> | undefined;
  itemStatementById: (id: string) => string;
  incomingRelations: (id: string) => Array<{ srcId: string; rel: string }>;
  claimTypeLabel: (slug: string) => string;
  reloadKnowledge: () => Promise<void>;
  onUrlSyncOpen: (itemId: string) => void;
  onUrlSyncClose: () => void;
}

/**
 * Plain-TS Signal controller for the Knowledge Claim Inspector drawer:
 * owns selection, dirty-check confirmation, statement/quote/link/GRADE/verdict CRUD,
 * and impact/history metadata loading.
 */
export class ClaimInspectorController {
  readonly selectedClaimId = signal('');
  readonly editingStatement = signal(false);
  editStatementText = '';
  readonly inspectorAction = signal<'' | 'reject' | 'retract' | 'delete'>('');
  inspectorNote = '';
  readonly linkFormOpen = signal(false);
  readonly quoteFormOpen = signal(false);
  newQuoteId = '';
  newQuoteText = '';
  readonly inspectorSourceQuotes = signal<Record<string, unknown>[]>([]);
  readonly linkSearch = signal('');
  newLinkRel: 'supported_by' | 'supports' | 'contests' | 'answers' = 'supported_by';
  newLinkTargetId = '';
  gradeLevelDraft = '';
  gradeBasisDraft = '';
  readonly confirmDiscardInspector = signal(false);
  readonly inspectorMeta = signal<{ impact: Record<string, unknown>[]; history: Record<string, unknown>[] } | null>(null);

  private quoteLoadSeq = 0;
  private metaSeq = 0;
  private savedGradeLevel = '';
  private savedGradeBasis = '';
  private pendingAction: (() => void) | null = null;
  private prevFocusEl: HTMLElement | null = null;

  readonly selectedClaim = computed(() => {
    const id = this.selectedClaimId();
    if (!id) return null;
    return this.cfg.getItemById(id) ?? null;
  });

  constructor(private readonly cfg: ClaimInspectorConfig) {}

  isDirty(): boolean {
    const claim = this.selectedClaim();
    if (!claim) return false;
    if (this.editingStatement() && this.editStatementText.trim() !== String(claim['statement'] ?? '').trim()) {
      return true;
    }
    if ((this.inspectorAction() === 'reject' || this.inspectorAction() === 'retract') && this.inspectorNote.trim().length > 0) {
      return true;
    }
    if (this.linkFormOpen() && Boolean(this.newLinkTargetId)) {
      return true;
    }
    if (this.quoteFormOpen() && Boolean(this.newQuoteId || this.newQuoteText.trim())) {
      return true;
    }
    if (claim['kind'] === 'synthesized' || claim['kind'] === 'model') {
      if (this.gradeLevelDraft !== this.savedGradeLevel || this.gradeBasisDraft.trim() !== this.savedGradeBasis) {
        return true;
      }
    }
    return false;
  }

  open(itemId: string, syncUrl = true): void {
    const apply = () => {
      if (!this.selectedClaimId() && typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
        this.prevFocusEl = document.activeElement;
      }
      this.confirmDiscardInspector.set(false);
      this.pendingAction = null;
      this.selectedClaimId.set(itemId);
      this.editingStatement.set(false);
      this.inspectorAction.set('');
      this.inspectorNote = '';
      this.linkFormOpen.set(false);
      this.quoteFormOpen.set(false);
      this.newQuoteId = '';
      this.newQuoteText = '';
      this.inspectorSourceQuotes.set([]);
      this.inspectorMeta.set(null);
      this.linkSearch.set('');
      this.newLinkTargetId = '';
      const item = this.cfg.getItemById(itemId);
      const grade = (item?.['grade'] as Record<string, unknown> | null | undefined) ?? null;
      const gOverall = grade?.['overall'] ?? grade?.['level'];
      this.gradeLevelDraft = gOverall ? String(gOverall) : '';
      this.gradeBasisDraft = grade?.['basis'] ? String(grade['basis']) : '';
      this.savedGradeLevel = this.gradeLevelDraft;
      this.savedGradeBasis = this.gradeBasisDraft.trim();
      if (syncUrl) this.cfg.onUrlSyncOpen(itemId);
      void this.loadMeta(itemId);
    };
    if (this.selectedClaimId() && this.selectedClaimId() !== itemId && this.isDirty()) {
      this.pendingAction = apply;
      this.confirmDiscardInspector.set(true);
      return;
    }
    apply();
  }

  requestClose(): void {
    if (this.isDirty()) {
      this.pendingAction = () => this.close(true);
      this.confirmDiscardInspector.set(true);
      return;
    }
    this.close(true);
  }

  cancelDiscard(): void {
    this.confirmDiscardInspector.set(false);
    this.pendingAction = null;
  }

  confirmDiscardAndProceed(): void {
    const fn = this.pendingAction;
    this.confirmDiscardInspector.set(false);
    this.pendingAction = null;
    if (fn) fn();
    else this.close(true);
  }

  close(syncUrl = true): void {
    this.confirmDiscardInspector.set(false);
    this.pendingAction = null;
    this.selectedClaimId.set('');
    if (syncUrl) this.cfg.onUrlSyncClose();
    this.editingStatement.set(false);
    this.inspectorAction.set('');
    this.inspectorNote = '';
    this.linkFormOpen.set(false);
    this.quoteFormOpen.set(false);
    this.newQuoteId = '';
    this.newQuoteText = '';
    this.inspectorSourceQuotes.set([]);
    this.linkSearch.set('');
    this.newLinkTargetId = '';
    ++this.metaSeq;
    this.inspectorMeta.set(null);
    const prev = this.prevFocusEl;
    this.prevFocusEl = null;
    if (prev && prev.isConnected) {
      queueMicrotask(() => prev.focus());
    }
  }

  async loadMeta(itemId: string): Promise<void> {
    const seq = ++this.metaSeq;
    try {
      const [imp, hist] = await Promise.all([
        this.cfg.api.client.GET('/api/knowledge/items/{item_id}/impact', { params: { path: { item_id: itemId } } }),
        this.cfg.api.client.GET('/api/knowledge/items/{item_id}/history', { params: { path: { item_id: itemId } } }),
      ]);
      if (seq !== this.metaSeq || this.selectedClaimId() !== itemId) return;
      this.inspectorMeta.set({
        impact: ((imp.data as Record<string, unknown>)?.['affected'] as Record<string, unknown>[]) ?? [],
        history: (hist.data as Record<string, unknown>[]) ?? [],
      });
    } catch {
      if (seq !== this.metaSeq || this.selectedClaimId() !== itemId) return;
      this.inspectorMeta.set({ impact: [], history: [] });
    }
  }

  startEditStatement(claim: Record<string, unknown>): void {
    this.editStatementText = String(claim['statement'] ?? '');
    this.editingStatement.set(true);
  }

  cancelEditStatement(): void {
    this.editingStatement.set(false);
    this.confirmDiscardInspector.set(false);
  }

  availableQuotes(claim: Record<string, unknown>): Record<string, unknown>[] {
    const existing = new Set(
      ((claim['quotes'] as Record<string, unknown>[] | undefined) ?? []).map((q) => String(q['id'] ?? '')),
    );
    return this.inspectorSourceQuotes().filter((q) => !existing.has(String(q['id'] ?? '')));
  }

  async toggleQuoteForm(claim: Record<string, unknown>): Promise<void> {
    if (this.quoteFormOpen()) {
      ++this.quoteLoadSeq;
      this.quoteFormOpen.set(false);
      this.newQuoteId = '';
      this.newQuoteText = '';
      return;
    }
    const seq = ++this.quoteLoadSeq;
    const claimId = String(claim['id'] ?? '');
    this.newQuoteId = '';
    this.newQuoteText = '';
    this.quoteFormOpen.set(true);
    const sid = String(claim['source_id'] ?? '').trim();
    try {
      const res = sid
        ? await this.cfg.api.client.GET('/api/quotes', { params: { query: { source_id: sid } } })
        : await this.cfg.api.client.GET('/api/quotes');
      if (seq !== this.quoteLoadSeq || this.selectedClaimId() !== claimId) return;
      const raw = (res.data as Record<string, unknown>[] | undefined) ?? [];
      this.inspectorSourceQuotes.set(
        raw.filter((q) => String(q['check_state'] ?? '') !== 'rejected' && String(q['label'] ?? '').toLowerCase() !== 'critique'),
      );
    } catch {
      if (seq === this.quoteLoadSeq && this.selectedClaimId() === claimId) {
        this.inspectorSourceQuotes.set([]);
      }
    }
  }

  async addQuote(itemId: string): Promise<void> {
    if (this.cfg.mutating()) return;
    const claim = this.selectedClaim();
    if (!claim || String(claim['id']) !== itemId) return;
    const sid = String(claim['source_id'] ?? '').trim();
    const existingIds = ((claim['quotes'] as Record<string, unknown>[] | undefined) ?? [])
      .map((q) => String(q['id'] ?? ''))
      .filter(Boolean);
    const presetQid = this.newQuoteId.trim();
    const rawText = this.newQuoteText.trim();
    if (!presetQid && (!rawText || !sid)) return;
    let unverifiedFallback = false;
    let added = false;
    await runMutation({
      busy: this.cfg.mutating,
      toast: this.cfg.toast,
      errMsg: 'Could not attach quotation',
      task: async () => {
        let qid = presetQid;
        if (!qid) {
          const qRes = await this.cfg.claimSubmit.createVerifiedQuote({
            source_id: sid,
            text: rawText,
            allowUnverifiedFallback: true,
            fallbackError: 'Could not create backing quote',
          });
          unverifiedFallback = qRes.unverifiedFallback;
          if (!qRes.ok || !qRes.quoteId) {
            return { error: qRes.error ?? 'Could not create backing quote' };
          }
          qid = qRes.quoteId;
        }
        if (!qid || existingIds.includes(qid)) {
          this.quoteFormOpen.set(false);
          return { data: {} };
        }
        added = true;
        return this.cfg.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { quote_ids: [...existingIds, qid] },
        });
      },
      onSuccess: async () => {
        if (!added) return;
        this.quoteFormOpen.set(false);
        this.newQuoteId = '';
        this.newQuoteText = '';
        this.cfg.toast.show(
          unverifiedFallback ? 'Quotation added (exact verbatim verification failed)' : 'Quotation added',
          unverifiedFallback ? 'info' : 'success',
        );
        await this.cfg.reloadKnowledge();
        await this.loadMeta(itemId);
      },
    });
  }

  async removeQuote(itemId: string, quoteId: string): Promise<void> {
    if (this.cfg.mutating()) return;
    const claim = this.selectedClaim();
    if (!claim || String(claim['id']) !== itemId) return;
    const existingIds = ((claim['quotes'] as Record<string, unknown>[] | undefined) ?? [])
      .map((q) => String(q['id'] ?? ''))
      .filter(Boolean);
    const nextIds = existingIds.filter((id) => id !== quoteId);
    if (nextIds.length === 0) return;
    await runMutation({
      busy: this.cfg.mutating,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { quote_ids: nextIds },
        }),
      okMsg: 'Quotation removed',
      errMsg: 'Could not remove quotation',
      onSuccess: async () => {
        await this.cfg.reloadKnowledge();
        await this.loadMeta(itemId);
      },
    });
  }

  async setClaimType(itemId: string, claimType: string): Promise<void> {
    if (this.cfg.mutating()) return;
    await runMutation({
      busy: this.cfg.mutating,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { claim_type: claimType || '' },
        }),
      okMsg: claimType
        ? `Type set to ${this.cfg.claimTypeLabel(claimType)}`
        : 'Type set to Finding',
      errMsg: 'Could not update type',
      onSuccess: async () => {
        await this.cfg.reloadKnowledge();
        await this.loadMeta(itemId);
      },
    });
  }

  async setSynthesized(itemId: string, synthesized: boolean, checkbox?: HTMLInputElement): Promise<void> {
    if (this.cfg.mutating()) {
      if (checkbox) checkbox.checked = !synthesized;
      return;
    }
    const ok = await runMutation({
      busy: this.cfg.mutating,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { synthesized },
        }),
      okMsg: synthesized ? 'Attached “Synthesized” label' : 'Removed “Synthesized” label',
      errMsg: 'Could not update synthesized label',
      onSuccess: async () => {
        await this.cfg.reloadKnowledge();
        await this.loadMeta(itemId);
      },
    });
    if (!ok && checkbox) {
      checkbox.checked = !synthesized;
    }
  }

  async saveStatement(itemId: string): Promise<void> {
    const clean = this.editStatementText.trim();
    if (!clean || this.cfg.mutating()) return;
    await runMutation({
      busy: this.cfg.mutating,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { statement: clean },
        }),
      okMsg: 'Statement updated',
      errMsg: 'Update failed',
      onSuccess: async () => {
        this.editingStatement.set(false);
        await this.cfg.reloadKnowledge();
        await this.loadMeta(itemId);
      },
    });
  }

  openAction(act: 'reject' | 'retract' | 'delete'): void {
    this.inspectorAction.set(act);
    this.inspectorNote = '';
  }

  cancelAction(): void {
    this.inspectorAction.set('');
    this.inspectorNote = '';
  }

  async setModelType(itemId: string, model_type: 'explanation' | 'process'): Promise<void> {
    if (this.cfg.mutating()) return;
    await runMutation({
      busy: this.cfg.mutating,
      toast: this.cfg.toast,
      errMsg: 'Could not set the type',
      task: () =>
        this.cfg.api.client.PUT('/api/knowledge/items/{item_id}/type', {
          params: { path: { item_id: itemId } },
          body: { model_type },
        }),
      onSuccess: async () => {
        await this.cfg.reloadKnowledge();
        await this.loadMeta(itemId);
      },
    });
  }

  async approveClaim(itemId: string): Promise<void> {
    if (this.cfg.mutating()) return;
    await runMutation({
      busy: this.cfg.mutating,
      toast: this.cfg.toast,
      errMsg: 'Approve failed',
      task: () => this.cfg.check.approve(itemId, 'Claim approved (promoted to human)'),
      onSuccess: async (ok) => {
        if (!ok) return;
        await this.cfg.reloadKnowledge();
        await this.loadMeta(itemId);
      },
    });
  }

  async confirmRejectClaim(itemId: string): Promise<void> {
    const note = this.inspectorNote.trim();
    if (!note || this.cfg.mutating()) return;
    await runMutation({
      busy: this.cfg.mutating,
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
        this.cancelAction();
        await this.cfg.reloadKnowledge();
        await this.loadMeta(itemId);
      },
    });
  }

  async confirmRetractClaim(itemId: string): Promise<void> {
    const reason = this.inspectorNote.trim();
    if (!reason || this.cfg.mutating()) return;
    await runMutation({
      busy: this.cfg.mutating,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/knowledge/items/{item_id}/retract', {
          params: { path: { item_id: itemId } },
          body: { retracted: true, reason },
        }),
      okMsg: 'Claim retracted',
      okKind: 'info',
      errMsg: 'Retract failed',
      onSuccess: async () => {
        this.cancelAction();
        await this.cfg.reloadKnowledge();
        await this.loadMeta(itemId);
      },
    });
  }

  async unretractClaim(itemId: string): Promise<void> {
    if (this.cfg.mutating()) return;
    await runMutation({
      busy: this.cfg.mutating,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/knowledge/items/{item_id}/retract', {
          params: { path: { item_id: itemId } },
          body: { retracted: false, reason: '' },
        }),
      okMsg: 'Claim restored (un-retracted)',
      errMsg: 'Un-retract failed',
      onSuccess: async () => {
        await this.cfg.reloadKnowledge();
        await this.loadMeta(itemId);
      },
    });
  }

  deleteDependents(claim: Record<string, unknown>): Array<{ id: string; statement: string }> {
    const id = String(claim['id'] ?? '');
    const seen = new Map<string, string>();
    for (const row of this.inspectorMeta()?.impact ?? []) {
      const rid = String(row['id'] ?? row['item_id'] ?? '');
      if (rid && rid !== id) {
        seen.set(rid, String(row['statement'] ?? this.cfg.itemStatementById(rid)));
      }
    }
    for (const inc of this.cfg.incomingRelations(id)) {
      if (inc.srcId && inc.srcId !== id && !seen.has(inc.srcId)) {
        seen.set(inc.srcId, this.cfg.itemStatementById(inc.srcId));
      }
    }
    return Array.from(seen, ([did, statement]) => ({ id: did, statement }));
  }

  toggleLinkForm(): void {
    const next = !this.linkFormOpen();
    this.linkFormOpen.set(next);
    if (!next) {
      this.linkSearch.set('');
      this.newLinkTargetId = '';
    }
  }

  onLinkRelChange(rel: 'supported_by' | 'supports' | 'contests' | 'answers'): void {
    this.newLinkRel = rel;
    if (rel === 'answers' && this.newLinkTargetId) {
      const cur = this.cfg.getItemById(this.newLinkTargetId);
      if (!cur || String(cur['kind']) !== 'question') this.newLinkTargetId = '';
    }
  }

  async confirmDeleteClaim(itemId: string): Promise<void> {
    if (this.cfg.mutating()) return;
    await runMutation({
      busy: this.cfg.mutating,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.DELETE('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
        }),
      okMsg: 'Claim deleted',
      errMsg: 'Delete failed',
      onSuccess: async () => {
        this.close();
        await this.cfg.reloadKnowledge();
      },
    });
  }

  async addClaimLink(itemId: string): Promise<void> {
    if (!this.newLinkTargetId) return;
    const [src, dst] = this.newLinkRel === 'supports' ? [this.newLinkTargetId, itemId] : [itemId, this.newLinkTargetId];
    const rel = this.newLinkRel === 'supported_by' ? 'supports' : this.newLinkRel;
    const added = await this.changeLink('Link added', () =>
      this.cfg.api.client.POST('/api/knowledge/links', { body: { src_item_id: src, rel, dst_item_id: dst } }),
    );
    if (!added) return;
    this.newLinkTargetId = '';
    this.linkFormOpen.set(false);
  }

  async removeLink(srcId: string, rel: string, dstId: string): Promise<void> {
    await this.changeLink('Link removed', () =>
      this.cfg.api.client.DELETE('/api/knowledge/links', {
        params: { query: { src_item_id: srcId, rel: rel as 'supports' | 'contests' | 'answers' | 'about', dst_item_id: dstId } },
      }),
    );
  }

  async turnLinkAround(srcId: string, dstId: string): Promise<void> {
    await this.changeLink('Link turned around', () =>
      this.cfg.api.client.POST('/api/knowledge/links/reverse', { body: { src_item_id: srcId, dst_item_id: dstId } }),
    );
  }

  private async changeLink(done: string, call: () => Promise<{ error?: unknown }>): Promise<boolean> {
    if (this.cfg.mutating()) return false;
    const res = await runMutation({
      busy: this.cfg.mutating,
      toast: this.cfg.toast,
      task: call,
      okMsg: done,
      errMsg: 'Changing the link failed',
      onSuccess: async () => {
        const open = this.selectedClaimId();
        await Promise.all([this.cfg.reloadKnowledge(), open ? this.loadMeta(open) : null]);
      },
    });
    return res !== null;
  }

  async saveGrade(itemId: string): Promise<void> {
    if (this.cfg.mutating()) return;
    const claim = this.cfg.getItemById(itemId);
    if (claim && String(claim['check_state']) === 'rejected') {
      this.cfg.toast.show('Cannot rate GRADE on a rejected claim', 'error');
      return;
    }
    const clearing = !this.gradeLevelDraft;
    const grade: Record<string, unknown> = clearing
      ? {}
      : { overall: this.gradeLevelDraft, basis: this.gradeBasisDraft.trim() };
    await runMutation({
      busy: this.cfg.mutating,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { grade },
        }),
      okMsg: clearing ? 'GRADE rating cleared' : 'GRADE confidence saved',
      errMsg: 'Save GRADE failed',
      onSuccess: async () => {
        if (clearing) this.gradeBasisDraft = '';
        this.savedGradeLevel = this.gradeLevelDraft;
        this.savedGradeBasis = this.gradeBasisDraft.trim();
        await this.cfg.reloadKnowledge();
        await this.loadMeta(itemId);
      },
    });
  }
}

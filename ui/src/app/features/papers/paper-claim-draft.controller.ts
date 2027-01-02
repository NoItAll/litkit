import { signal } from '@angular/core';
import { ClaimSubmissionService } from '../../core/claim-submission.service';
import {
  buildClaimKindOptions,
  claimActionLabelForKind,
  claimHintForKind,
  claimPlaceholderForKind,
  extractAnnotationLocator,
  isLabeledPassageKind as isLabeledPassageKindUtil,
} from '../../core/extraction-types';
import { ToastService } from '../../core/toast.service';
import { extractError } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { SourceSelectionEvent } from '../../shared/source-viewer.component';
import {
  ClaimDraft,
  ClaimDraftQuote,
  ClaimKind,
  ReaderTab,
  quoteToDraftFields,
} from './papers-helpers';

export interface PaperClaimDraftConfig {
  toast: ToastService;
  ws: WorkspaceStateService;
  claimSubmit: ClaimSubmissionService;
  getSelected: () => Record<string, unknown> | null;
  getLoadedSourceId: () => string;
  getPage: () => number;
  getChatSelection: () => string;
  getSelectableSourceQuotes: () => Record<string, unknown>[];
  getActiveAims: (sel: Record<string, unknown>) => Record<string, unknown>[];
  isTranscript: (sel: Record<string, unknown>) => boolean;
  closeSiblingDraft: () => void;
  setPanelOpen: (open: boolean) => void;
  setReaderTab: (tab: ReaderTab) => void;
  refreshReaderPanels: (sourceId: string) => Promise<void>;
}

/**
 * Plain-TS Signal controller for the Reader's Grounded Claim Draft popover:
 * handles creating claims/findings/labeled passages from viewer selections,
 * chat answers, or annotations, managing multi-quote grounding and inline custom types.
 */
export class PaperClaimDraftController {
  readonly claimDraft = signal<ClaimDraft | null>(null);
  readonly claimDiscardConfirm = signal(false);
  readonly savingClaimDraft = signal(false);
  readonly claimFocusTick = signal(0);
  readonly addingCustomType = signal(false);
  readonly customTypeErr = signal('');
  newCustomTypeName = '';
  newCustomTypeDesc = '';

  constructor(private readonly cfg: PaperClaimDraftConfig) {}

  reset(): void {
    this.claimDraft.set(null);
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
  }

  claimKindOptions(sel: Record<string, unknown>): Array<{ kind: ClaimKind; label: string; hint: string }> {
    const customTypes = this.cfg.ws.customClaimTypes();
    return buildClaimKindOptions(this.cfg.isTranscript(sel), customTypes).map((opt) => ({
      kind: opt.value,
      label: opt.label,
      hint: claimHintForKind(opt.value, customTypes),
    }));
  }

  onViewerCreateClaim(ev: SourceSelectionEvent, sel: Record<string, unknown>): void {
    const sid = String(sel['id']);
    const lines = ev.line ? [ev.line, ev.endLine && ev.endLine >= ev.line ? ev.endLine : ev.line] : null;
    const existing = this.claimDraft();
    if (
      existing &&
      existing.sourceId === sid &&
      this.claimSupportsMultipleQuotes(existing.kind) &&
      (existing.quoteId || existing.text.trim())
    ) {
      const nextExtra: ClaimDraftQuote = {
        text: ev.text,
        page: ev.page,
        lines,
        speaker: ev.speaker ?? '',
        locatorType: ev.page ? 'page' : 'line',
        locator: '',
      };
      this.claimDraft.set({
        ...existing,
        extraQuotes: [...(existing.extraQuotes ?? []), nextExtra],
      });
      this.cfg.toast.show('Added quotation to current finding draft', 'info');
      this.claimFocusTick.update((n) => n + 1);
      return;
    }
    this.cfg.closeSiblingDraft();
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
    this.claimDraft.set({
      sourceId: sid,
      text: ev.text,
      extraQuotes: [],
      page: ev.page,
      lines,
      speaker: ev.speaker ?? '',
      locatorType: ev.page ? 'page' : 'line',
      locator: '',
      kind: 'finding',
      profileField: 'population',
      statement: '',
      paperRqIds: [],
    });
    this.claimFocusTick.update((n) => n + 1);
  }

  openClaimDraftFromChat(text: string, sel: Record<string, unknown>): void {
    const statement = String(text ?? '').trim();
    this.cfg.closeSiblingDraft();
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
    const hasPages = Number(sel['pages'] ?? 0) > 0;
    const selText = this.cfg.getChatSelection().trim();
    let quoteFields: Pick<ClaimDraft, 'quoteId' | 'text' | 'page' | 'lines' | 'speaker' | 'locatorType' | 'locator'> = {
      quoteId: undefined,
      text: selText,
      page: hasPages ? this.cfg.getPage() : null,
      lines: null,
      speaker: '',
      locatorType: hasPages ? 'page' : 'line',
      locator: '',
    };

    if (!selText) {
      const citedIds = new Set((statement.match(/\bqt-[0-9a-f]+\b/gi) ?? []).map((id) => id.toLowerCase()));
      const hit = citedIds.size > 0
        ? this.cfg.getSelectableSourceQuotes().find((q) => citedIds.has(String(q['id'] ?? '').toLowerCase()))
        : undefined;
      if (hit) quoteFields = quoteToDraftFields(hit);
    }

    this.claimDraft.set({
      sourceId: String(sel['id']),
      ...quoteFields,
      fromChat: true,
      kind: 'finding',
      profileField: 'population',
      statement,
      paperRqIds: [],
    });
    this.claimFocusTick.update((n) => n + 1);
  }

  openClaimDraftFromAnnotation(sel: Record<string, unknown>, ann: Record<string, unknown>): void {
    const text = String(ann['text'] ?? '').trim();
    if (!text) return;
    this.cfg.closeSiblingDraft();
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
    const loc = extractAnnotationLocator(ann);
    this.claimDraft.set({
      sourceId: String(sel['id']),
      text,
      page: loc.page,
      lines: loc.lines,
      speaker: loc.speaker,
      locatorType: loc.locatorType,
      locator: loc.locator,
      kind: 'finding',
      profileField: 'population',
      statement: String(ann['note'] ?? '').trim(),
      paperRqIds: [],
    });
    this.claimFocusTick.update((n) => n + 1);
  }

  setClaimDraftQuoteId(quoteId: string): void {
    const clean = String(quoteId ?? '').trim();
    if (!clean) {
      this.claimDraft.update((d) =>
        d ? { ...d, quoteId: undefined, text: '', locator: '', locatorType: d.page !== null ? 'page' : 'line' } : null,
      );
      return;
    }
    const hit = this.cfg.getSelectableSourceQuotes().find((q) => String(q['id']) === clean);
    if (!hit) return;
    const fields = quoteToDraftFields(hit);
    this.claimDraft.update((d) => (d ? { ...d, ...fields } : null));
  }

  setClaimDraftText(text: string): void {
    this.claimDraft.update((d) => (d ? { ...d, text, quoteId: undefined } : null));
  }

  claimSupportsMultipleQuotes(kind: ClaimKind): boolean {
    return kind === 'finding' || kind === 'cited' || kind === 'question' || kind.startsWith('custom:');
  }

  addClaimDraftExtraQuote(): void {
    this.claimDraft.update((d) => {
      if (!d) return null;
      const extra: ClaimDraftQuote = {
        quoteId: undefined,
        text: '',
        page: d.page,
        lines: null,
        speaker: '',
        locatorType: d.page !== null ? 'page' : 'line',
        locator: '',
      };
      return { ...d, extraQuotes: [...(d.extraQuotes ?? []), extra] };
    });
  }

  removeClaimDraftExtraQuote(index: number): void {
    this.claimDraft.update((d) => {
      if (!d) return null;
      const list = [...(d.extraQuotes ?? [])];
      if (index < 0 || index >= list.length) return d;
      list.splice(index, 1);
      return { ...d, extraQuotes: list };
    });
  }

  setClaimDraftExtraQuoteId(index: number, quoteId: string): void {
    const clean = String(quoteId ?? '').trim();
    this.claimDraft.update((d) => {
      if (!d) return null;
      const list = [...(d.extraQuotes ?? [])];
      const cur = list[index];
      if (!cur) return d;
      if (!clean) {
        list[index] = { ...cur, quoteId: undefined, text: '', locator: '' };
      } else {
        const hit = this.cfg.getSelectableSourceQuotes().find((q) => String(q['id']) === clean);
        if (!hit) return d;
        list[index] = quoteToDraftFields(hit);
      }
      return { ...d, extraQuotes: list };
    });
  }

  setClaimDraftExtraQuoteText(index: number, text: string): void {
    this.claimDraft.update((d) => {
      if (!d) return null;
      const list = [...(d.extraQuotes ?? [])];
      const cur = list[index];
      if (!cur) return d;
      list[index] = { ...cur, text, quoteId: undefined };
      return { ...d, extraQuotes: list };
    });
  }

  setClaimDraftKind(kind: ClaimKind): void {
    const keepsAims = kind === 'finding' || kind.startsWith('custom:');
    this.claimDraft.update((d) => (d ? { ...d, kind, paperRqIds: keepsAims ? d.paperRqIds : [] } : null));
  }

  setClaimDraftProfileField(profileField: string): void {
    this.claimDraft.update((d) => (d ? { ...d, profileField } : null));
  }

  toggleAddCustomType(): void {
    this.customTypeErr.set('');
    this.addingCustomType.update((v) => !v);
  }

  cancelAddCustomType(): void {
    this.addingCustomType.set(false);
    this.customTypeErr.set('');
    this.newCustomTypeName = '';
    this.newCustomTypeDesc = '';
  }

  onClaimCustomTypeCreated(created: { slug: string }): void {
    this.cancelAddCustomType();
    this.setClaimDraftKind(`custom:${created.slug}`);
  }

  toggleClaimDraftAim(aimId: string, checked: boolean): void {
    this.claimDraft.update((d) => {
      if (!d) return null;
      const next = checked
        ? (d.paperRqIds.includes(aimId) ? d.paperRqIds : [...d.paperRqIds, aimId])
        : d.paperRqIds.filter((id) => id !== aimId);
      return { ...d, paperRqIds: next };
    });
  }

  isLabeledPassageKind(kind: ClaimKind): boolean {
    return isLabeledPassageKindUtil(kind);
  }

  canSubmitClaimDraft(draft: ClaimDraft): boolean {
    if (this.savingClaimDraft()) return false;
    const hasGrounding = Boolean(draft.quoteId || draft.text.trim());
    if (!hasGrounding) return false;
    if (this.isLabeledPassageKind(draft.kind)) return Boolean(draft.text.trim());
    if (draft.kind === 'profile') return Boolean(draft.statement.trim() && draft.profileField);
    return Boolean(draft.statement.trim());
  }

  claimDraftActionLabel(kind: ClaimKind): string {
    return claimActionLabelForKind(kind, this.cfg.ws.customClaimTypes());
  }

  claimHint(kind: ClaimKind): string {
    return claimHintForKind(kind, this.cfg.ws.customClaimTypes());
  }

  claimPlaceholder(kind: ClaimKind): string {
    return claimPlaceholderForKind(kind, this.cfg.ws.customClaimTypes());
  }

  setClaimDraftStatement(statement: string): void {
    this.claimDiscardConfirm.set(false);
    this.claimDraft.update((d) => (d ? { ...d, statement } : null));
  }

  closeClaimDraft(force = false): void {
    const draft = this.claimDraft();
    if (!force && draft && draft.statement.trim() && !this.claimDiscardConfirm()) {
      this.claimDiscardConfirm.set(true);
      return;
    }
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
    this.claimDraft.set(null);
  }

  onClaimDraftKeydown(ev: KeyboardEvent, sel: Record<string, unknown>): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.submitClaimDraft(sel);
    }
  }

  async submitClaimDraft(sel: Record<string, unknown>): Promise<void> {
    const draft = this.claimDraft();
    if (!draft || !this.canSubmitClaimDraft(draft)) return;
    this.savingClaimDraft.set(true);
    try {
      const activeIds = new Set(this.cfg.getActiveAims(sel).map((a) => String(a['id'])));
      const validAimIds = (draft.kind === 'finding' || draft.kind.startsWith('custom:'))
        ? draft.paperRqIds.filter((id) => activeIds.has(id))
        : [];
      const validExtras = this.claimSupportsMultipleQuotes(draft.kind)
        ? (draft.extraQuotes ?? []).filter((q) => Boolean(q.quoteId || q.text.trim()))
        : [];
      const quotes = [
        {
          quoteId: draft.quoteId,
          text: draft.text,
          locatorType: draft.locatorType as 'page' | 'line',
          page: draft.page,
          lines: draft.lines,
          speaker: draft.speaker,
          locator: draft.locator,
        },
        ...validExtras.map((q) => ({
          quoteId: q.quoteId,
          text: q.text,
          locatorType: q.locatorType as 'page' | 'line',
          page: q.page,
          lines: q.lines,
          speaker: q.speaker,
          locator: q.locator,
        })),
      ];
      const res = await this.cfg.claimSubmit.submitGroundedEntry({
        sourceId: draft.sourceId,
        kind: draft.kind,
        statement: draft.statement,
        text: draft.text,
        quoteId: draft.quoteId,
        quotes,
        locatorType: draft.locatorType as 'page' | 'line',
        page: draft.page,
        lines: draft.lines,
        speaker: draft.speaker,
        locator: draft.locator,
        profileField: draft.profileField,
        paperRqIds: validAimIds,
        customTypes: this.cfg.ws.customClaimTypes(),
      });
      if (!res.ok) return;
      const startSourceId = String(sel['id'] ?? '');
      const curSourceId = String(this.cfg.getSelected()?.['id'] ?? this.cfg.getLoadedSourceId() ?? '');
      if (curSourceId && curSourceId !== startSourceId) return;
      this.cancelAddCustomType();
      this.claimDraft.set(null);
      await this.cfg.refreshReaderPanels(startSourceId);
      const afterSourceId = String(this.cfg.getSelected()?.['id'] ?? this.cfg.getLoadedSourceId() ?? '');
      if (afterSourceId && afterSourceId !== startSourceId) return;
      this.cfg.setPanelOpen(true);
      this.cfg.setReaderTab(res.targetTab);
    } catch (e) {
      this.cfg.toast.show(extractError(e, 'Could not save entry'), 'error');
    } finally {
      this.savingClaimDraft.set(false);
    }
  }
}

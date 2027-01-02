import { computed, signal } from '@angular/core';
import { ApiService } from '../../core/api.service';
import { ClaimSubmissionService } from '../../core/claim-submission.service';
import {
  buildClaimKindOptions,
  claimActionLabelForKind,
  claimHintForKind,
  claimPlaceholderForKind,
  extractAnnotationLocator,
  isLabeledPassageKind as isLabeledPassageKindUtil,
} from '../../core/extraction-types';
import { formatPageRef } from '../../core/page-labels';
import { ToastService } from '../../core/toast.service';
import { extractError, runMutation } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import {
  CodedLinePill,
  SourceJumpTarget,
  SourceSelectionEvent,
} from '../../shared/source-viewer.component';
import {
  ClaimDraft,
  ClaimDraftQuote,
  ClaimKind,
  CodeDraft,
  CodingMode,
  LAST_CB_STORAGE_KEY,
  LAST_CODE_STORAGE_PREFIX,
  PASSAGE_GROUPS,
  ReaderTab,
  filterValidRects,
  labeledPassagesForSource,
  quoteToDraftFields,
  readStorage,
  writeStorage,
} from './papers-helpers';

export interface PaperReaderPanelsConfig {
  api: ApiService;
  toast: ToastService;
  ws: WorkspaceStateService;
  claimSubmit: ClaimSubmissionService;
  getSelected: () => Record<string, unknown> | null;
  getLoadedSourceId: () => string;
  getPage: () => number;
  getChatSelection: () => string;
  getAllStudies: () => Record<string, unknown>[];
  getCodebooks: () => Record<string, unknown>[];
  getSourceClaims: () => Record<string, unknown>[];
  getSourceQuotes: () => Record<string, unknown>[];
  isTranscript: (sel: Record<string, unknown>) => boolean;
  setPanelOpen: (open: boolean) => void;
  setReaderTab: (tab: ReaderTab) => void;
  setClaimsSubtab: (tab: string) => void;
  jumpViewer: (target: Omit<SourceJumpTarget, 'seq'>) => void;
  focusCodeFilter: () => void;
  loadLibrary: (includeInbox?: boolean, refreshReader?: boolean) => Promise<void>;
  refreshReaderPanels: (sourceId: string) => Promise<void>;
}

/**
 * Plain-TS Signal controller for the Reader companion panels:
 * owns Grounded Claim Draft popover, Profile/Study/Coverage inline editing & checks,
 * Claims/Aims/Figures/Quotes actions, and In-Reader Qualitative Coding popover + Codes tab.
 */
export class PaperReaderPanelsController {
  // Claim draft popover
  readonly claimDraft = signal<ClaimDraft | null>(null);
  readonly claimDiscardConfirm = signal(false);
  readonly savingClaimDraft = signal(false);
  readonly claimFocusTick = signal(0);
  readonly addingCustomType = signal(false);
  readonly customTypeErr = signal('');
  newCustomTypeName = '';
  newCustomTypeDesc = '';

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

  // In-reader coding
  readonly codeDraft = signal<CodeDraft | null>(null);
  readonly codeFilter = signal('');
  readonly savingCodeDraft = signal(false);
  readonly draftCodebookDetail = signal<Record<string, unknown> | null>(null);
  readonly sourceCodes = signal<Record<string, unknown>[]>([]);
  readonly confirmUnassignCodeKey = signal('');
  readonly readerAiCodebook = signal('');
  readonly readerAiMode = signal<CodingMode>('style-guided');
  readonly readerAiModel = signal('');
  private draftCodebookSeq = 0;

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

  readonly activeSourceCodes = computed(() =>
    this.sourceCodes().filter((ca) => String(ca['check_state'] ?? 'unchecked') !== 'rejected'),
  );

  readonly viewerCodedLines = computed<Record<number, CodedLinePill[]>>(() => {
    const map: Record<number, CodedLinePill[]> = {};
    for (const ca of this.activeSourceCodes()) {
      const lines = ca['lines'] as number[] | null | undefined;
      if (!Array.isArray(lines) || lines.length === 0) continue;
      const start = Number(lines[0]);
      if (!Number.isFinite(start) || start < 1) continue;
      const pill: CodedLinePill = {
        code_id: String(ca['code_id']),
        codebook_slug: String(ca['codebook_slug'] ?? ''),
        path: String(ca['path'] ?? ca['code_name'] ?? ''),
        owner: String(ca['owner'] ?? 'agent'),
        check_state: String(ca['check_state'] ?? 'unchecked'),
      };
      (map[start] ??= []).push(pill);
    }
    return map;
  });

  readonly draftLeafCodes = computed(() => {
    const det = this.draftCodebookDetail();
    const nodes = (det?.['nodes'] as Record<string, unknown>[] | undefined) ?? [];
    return nodes.filter((n) => Boolean(n['is_leaf']) && String(n['check_state'] ?? '') !== 'rejected');
  });

  readonly filteredDraftLeafCodes = computed(() => {
    const list = this.draftLeafCodes();
    const tokens = this.codeFilter().trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return list;
    return list.filter((n) => {
      const hay = `${String(n['path'] ?? '')} ${String(n['name'] ?? '')} ${String(n['definition'] ?? '')}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  });

  readonly selectedDraftLeafDef = computed(() => {
    const id = this.codeDraft()?.codeId;
    if (!id) return '';
    const hit = this.draftLeafCodes().find((n) => String(n['id']) === id);
    return hit ? String(hit['definition'] ?? '') : '';
  });

  constructor(private readonly cfg: PaperReaderPanelsConfig) {}

  syncCodebooks(list: Record<string, unknown>[]): void {
    const cur = this.readerAiCodebook();
    if (!cur || !list.some((c) => String(c['slug']) === cur)) {
      this.readerAiCodebook.set(list.length > 0 ? String(list[0]['slug']) : '');
    }
  }

  resetOnSourceChange(): void {
    this.sourceCodes.set([]);
    this.confirmUnassignCodeKey.set('');
    this.claimDraft.set(null);
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
    this.codeDraft.set(null);
    this.codeFilter.set('');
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

  // ==================== GROUNDED CLAIM DRAFT ====================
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
    this.codeDraft.set(null);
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
    this.codeDraft.set(null);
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
        ? this.selectableSourceQuotes().find((q) => citedIds.has(String(q['id'] ?? '').toLowerCase()))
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
    this.codeDraft.set(null);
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
    const hit = this.selectableSourceQuotes().find((q) => String(q['id']) === clean);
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
        const hit = this.selectableSourceQuotes().find((q) => String(q['id']) === clean);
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
      const activeIds = new Set(this.activeAims(sel).map((a) => String(a['id'])));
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

  // ==================== IN-READER CODING ====================
  onViewerCode(ev: SourceSelectionEvent, sel: Record<string, unknown>): void {
    const cbs = this.cfg.getCodebooks();
    let defaultSlug = '';
    const stored = readStorage(LAST_CB_STORAGE_KEY);
    if (stored && cbs.some((c) => String(c['slug']) === stored)) defaultSlug = stored;
    if (!defaultSlug && cbs.length > 0) defaultSlug = String(cbs[0]['slug']);
    const lines = ev.line ? [ev.line, ev.endLine && ev.endLine >= ev.line ? ev.endLine : ev.line] : null;
    this.claimDraft.set(null);
    this.claimDiscardConfirm.set(false);
    this.cancelAddCustomType();
    this.codeFilter.set('');
    this.codeDraft.set({
      sourceId: String(sel['id']),
      text: ev.text,
      page: ev.page,
      lines,
      speaker: ev.speaker ?? '',
      mode: 'existing',
      codebookSlug: defaultSlug,
      codeId: '',
      tier1: '',
      tier2: '',
      tier3: '',
      definition: '',
      note: '',
    });
    if (defaultSlug) void this.loadDraftCodebook(defaultSlug);
    queueMicrotask(() => this.cfg.focusCodeFilter());
  }

  private async loadDraftCodebook(slug: string): Promise<void> {
    const seq = ++this.draftCodebookSeq;
    try {
      const res = await this.cfg.api.client.GET('/api/codebooks/{ref}', { params: { path: { ref: slug } } });
      if (seq !== this.draftCodebookSeq) return;
      const curDraft = this.codeDraft();
      if (!curDraft || curDraft.codebookSlug !== slug) return;
      if (res.error) {
        this.cfg.toast.show(extractError(res.error, 'Could not load codebook'), 'error');
        return;
      }
      if (res.data) {
        const cb = res.data as Record<string, unknown>;
        this.draftCodebookDetail.set(cb);
        const leaves = ((cb['nodes'] as Record<string, unknown>[] | undefined) ?? []).filter(
          (n) => Boolean(n['is_leaf']) && String(n['check_state'] ?? '') !== 'rejected',
        );
        let preferredId = '';
        const lastCode = readStorage(`${LAST_CODE_STORAGE_PREFIX}${slug}`);
        if (lastCode && leaves.some((n) => String(n['id']) === lastCode)) preferredId = lastCode;
        if (!preferredId && leaves.length > 0) preferredId = String(leaves[0]['id']);
        this.codeDraft.update((d) => {
          if (!d || d.codebookSlug !== slug) return d;
          return { ...d, codeId: preferredId, mode: leaves.length > 0 ? d.mode : 'new' };
        });
        queueMicrotask(() => this.cfg.focusCodeFilter());
      }
    } catch (err) {
      if (seq === this.draftCodebookSeq && this.codeDraft()?.codebookSlug === slug) {
        this.cfg.toast.show(extractError(err, 'Could not load codebook'), 'error');
      }
    }
  }

  onCodeDraftCodebookChange(slug: string): void {
    writeStorage(LAST_CB_STORAGE_KEY, slug);
    this.codeFilter.set('');
    this.codeDraft.update((d) => (d ? { ...d, codebookSlug: slug, codeId: '' } : null));
    if (slug) void this.loadDraftCodebook(slug);
  }

  onCodeFilterChange(val: string): void {
    this.codeFilter.set(val);
    const filtered = this.filteredDraftLeafCodes();
    const curId = this.codeDraft()?.codeId ?? '';
    if (filtered.length > 0 && !filtered.some((n) => String(n['id']) === curId)) {
      this.setCodeDraftField('codeId', String(filtered[0]['id']));
    }
  }

  onCodeFilterKeydown(ev: KeyboardEvent, sel: Record<string, unknown>): void {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      const filtered = this.filteredDraftLeafCodes();
      if (filtered.length > 0) {
        if (!filtered.some((n) => String(n['id']) === this.codeDraft()?.codeId)) {
          this.setCodeDraftField('codeId', String(filtered[0]['id']));
        }
        void this.submitCodeDraft(sel);
      }
    }
  }

  setCodeDraftField<K extends keyof CodeDraft>(key: K, value: CodeDraft[K]): void {
    this.codeDraft.update((d) => (d ? { ...d, [key]: value } : null));
  }

  closeCodeDraft(): void {
    this.codeFilter.set('');
    this.codeDraft.set(null);
  }

  onCodeDraftKeydown(ev: KeyboardEvent, sel: Record<string, unknown>): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.submitCodeDraft(sel);
    }
  }

  async submitCodeDraft(sel: Record<string, unknown>): Promise<void> {
    const d = this.codeDraft();
    if (!d || !d.codebookSlug || this.savingCodeDraft()) return;
    writeStorage(LAST_CB_STORAGE_KEY, d.codebookSlug);
    if (d.mode === 'existing' && d.codeId) {
      writeStorage(`${LAST_CODE_STORAGE_PREFIX}${d.codebookSlug}`, d.codeId);
    }
    const newPath = d.mode === 'new' ? [d.tier1, d.tier2, d.tier3].map((s) => s.trim()).filter(Boolean) : undefined;
    await runMutation({
      busy: this.savingCodeDraft,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/codebooks/{ref}/assignments', {
          params: { path: { ref: d.codebookSlug } },
          body: {
            source_id: String(sel['id']),
            text: d.text,
            code_id: d.mode === 'existing' ? d.codeId : undefined,
            new_path: newPath,
            definition: d.mode === 'new' ? d.definition.trim() : '',
            page: d.page,
            lines: d.lines,
            speaker: d.speaker,
            note: d.note.trim(),
          },
        }),
      okMsg: 'Passage coded',
      errMsg: 'Could not assign code',
      onSuccess: async () => {
        const startSourceId = String(sel['id'] ?? '');
        const curSourceId = String(this.cfg.getSelected()?.['id'] ?? this.cfg.getLoadedSourceId() ?? '');
        if (curSourceId && curSourceId !== startSourceId) return;
        this.codeFilter.set('');
        this.codeDraft.set(null);
        this.cfg.setPanelOpen(true);
        this.cfg.setReaderTab('codes');
        await this.cfg.refreshReaderPanels(startSourceId);
      },
    });
  }

  jumpToCodeAssignment(ca: Record<string, unknown>): void {
    const lines = ca['lines'] as number[] | null | undefined;
    const rects = filterValidRects(ca['rects']);
    const quote = String(ca['quote_text'] ?? '');
    if (Array.isArray(lines) && lines.length > 0) {
      this.cfg.jumpViewer({ line: Number(lines[0]), quote: quote || undefined });
    } else if (ca['page']) {
      this.cfg.jumpViewer({
        page: Number(ca['page']),
        rects,
        quote: quote || undefined,
      });
    }
  }

  formatCodeLoc(ca: Record<string, unknown>): string {
    const lines = ca['lines'] as number[] | null | undefined;
    if (Array.isArray(lines) && lines.length > 0) {
      return lines.length > 1 && lines[0] !== lines[lines.length - 1]
        ? `l. ${lines[0]}–${lines[lines.length - 1]}`
        : `l. ${lines[0]}`;
    }
    const ltype = String(ca['locator_type'] ?? 'page');
    if (ca['page'] && ltype === 'page') return formatPageRef(this.cfg.getSelected(), Number(ca['page']));
    if (ca['locator']) return String(ca['locator']);
    if (ca['page']) return formatPageRef(this.cfg.getSelected(), Number(ca['page']));
    return 'passage';
  }

  async checkReaderCode(ca: Record<string, unknown>, verdict: 'accept' | 'reject', sel: Record<string, unknown>): Promise<void> {
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/codebooks/{ref}/assignments/check', {
          params: { path: { ref: String(ca['codebook_id']) } },
          body: { items: [{ code_id: String(ca['code_id']), quote_id: String(ca['quote_id']) }], verdict, note: '' },
        }),
      okMsg: verdict === 'accept' ? 'Coding approved' : 'Coding rejected',
      errMsg: 'Action failed',
      onSuccess: async () => {
        await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
  }

  async unassignReaderCode(ca: Record<string, unknown>, sel: Record<string, unknown>): Promise<void> {
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.DELETE('/api/codebooks/{ref}/assignments', {
          params: {
            path: { ref: String(ca['codebook_id']) },
            query: { code_id: String(ca['code_id']), quote_id: String(ca['quote_id']) },
          },
        }),
      okMsg: 'Unassigned code',
      okKind: 'info',
      errMsg: 'Could not unassign',
      onSuccess: async () => {
        this.confirmUnassignCodeKey.set('');
        await this.cfg.refreshReaderPanels(String(sel['id']));
      },
    });
    this.confirmUnassignCodeKey.set('');
  }

  async runSourceAiCode(sel: Record<string, unknown>): Promise<void> {
    const cb = this.readerAiCodebook();
    if (!cb) return;
    const chosenModel = this.readerAiModel().trim();
    await runMutation({
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/jobs', {
          body: {
            cmd: 'code',
            text: `${cb} --mode ${this.readerAiMode()} --source ${String(sel['slug'])}`,
            model: chosenModel || null,
          },
        }),
      okMsg: `Started /code (${this.readerAiMode()}) on ${String(sel['slug'])}${chosenModel ? ` (${chosenModel})` : ''}`,
      errMsg: 'Could not start /code',
    });
  }
}

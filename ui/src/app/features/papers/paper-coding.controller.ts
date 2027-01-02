import { computed, signal } from '@angular/core';
import { ApiService } from '../../core/api.service';
import { formatPageRef } from '../../core/page-labels';
import { ToastService } from '../../core/toast.service';
import { extractError, runMutation } from '../../core/ui-utils';
import {
  CodedLinePill,
  SourceJumpTarget,
  SourceSelectionEvent,
} from '../../shared/source-viewer.component';
import {
  CodeDraft,
  CodingMode,
  LAST_CB_STORAGE_KEY,
  LAST_CODE_STORAGE_PREFIX,
  ReaderTab,
  filterValidRects,
  readStorage,
  writeStorage,
} from './papers-helpers';

export interface PaperCodingConfig {
  api: ApiService;
  toast: ToastService;
  getSelected: () => Record<string, unknown> | null;
  getLoadedSourceId: () => string;
  getCodebooks: () => Record<string, unknown>[];
  closeSiblingDraft: () => void;
  setPanelOpen: (open: boolean) => void;
  setReaderTab: (tab: ReaderTab) => void;
  jumpViewer: (target: Omit<SourceJumpTarget, 'seq'>) => void;
  focusCodeFilter: () => void;
  refreshReaderPanels: (sourceId: string) => Promise<void>;
}

/**
 * Plain-TS Signal controller for In-Reader Qualitative Coding:
 * owns the coding assignment popover, codebook/leaf-code filtering,
 * source code assignments, viewer line pills, and AI `/code` triggers.
 */
export class PaperCodingController {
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

  constructor(private readonly cfg: PaperCodingConfig) {}

  syncCodebooks(list: Record<string, unknown>[]): void {
    const cur = this.readerAiCodebook();
    if (!cur || !list.some((c) => String(c['slug']) === cur)) {
      this.readerAiCodebook.set(list.length > 0 ? String(list[0]['slug']) : '');
    }
  }

  reset(): void {
    ++this.draftCodebookSeq;
    this.sourceCodes.set([]);
    this.confirmUnassignCodeKey.set('');
    this.codeDraft.set(null);
    this.codeFilter.set('');
  }

  onViewerCode(ev: SourceSelectionEvent, sel: Record<string, unknown>): void {
    const cbs = this.cfg.getCodebooks();
    let defaultSlug = '';
    const stored = readStorage(LAST_CB_STORAGE_KEY);
    if (stored && cbs.some((c) => String(c['slug']) === stored)) defaultSlug = stored;
    if (!defaultSlug && cbs.length > 0) defaultSlug = String(cbs[0]['slug']);
    const lines = ev.line ? [ev.line, ev.endLine && ev.endLine >= ev.line ? ev.endLine : ev.line] : null;
    this.cfg.closeSiblingDraft();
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
    ++this.draftCodebookSeq;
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

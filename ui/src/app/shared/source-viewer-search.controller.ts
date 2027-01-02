import { computed, signal } from '@angular/core';
import { ApiService } from '../core/api.service';
import {
  GlobalSearchService,
  formatSearchModeLabel,
  formatSearchScoreTitle,
  formatSearchToggleLabel,
} from '../core/global-search.service';
import {
  type WordBox,
  findPassageRectsInWords,
  findQueryRectsInWords,
} from '../core/pdf-word-geometry';
import { highlightSearchTerms } from '../core/search-highlight';
import {
  type PdfLayout,
  type SourceSearchHit,
  localDehyphenatedSearch,
} from '../core/source-viewer-helpers';
import { ToastService } from '../core/toast.service';
import { extractError } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';
import type { SourceTextLineRow } from './source-text-view.component';

export interface SearchOrigin {
  viewMode: 'pdf' | 'text';
  pdfLayout: PdfLayout;
  page: number;
  pdfScrollTop: number;
  pdfScrollLeft: number;
  textScrollTop: number;
  focusedLine: number | null;
}

export interface SourceViewerSearchConfig {
  api: ApiService;
  globalSearch: GlobalSearchService;
  ws: WorkspaceStateService;
  toast: ToastService;
  isDestroyed: () => boolean;
  getSource: () => Record<string, unknown> | null;
  getLoadedSourceId: () => string;
  hasPdfPages: (src: Record<string, unknown>) => boolean;
  getViewMode: () => 'pdf' | 'text';
  setViewMode: (vm: 'pdf' | 'text') => void;
  getPdfLayout: () => PdfLayout;
  getPage: () => number;
  getFocusedLine: () => number | null;
  setFocusedLine: (ln: number | null) => void;
  setPendingLineJump: (ln: number | null) => void;
  getDisplayLines: () => SourceTextLineRow[];
  getPageWordsMap: () => Record<number, WordBox[]>;
  getPdfScrollEl: () => HTMLElement | null;
  getTextScrollEl: () => HTMLElement | null;
  focusSearchBar: () => boolean;
  findQuoteYOnPage: (pg: number, quote: string) => number | null;
  findQuoteLineInText: (query: string, pageHint: number | null) => number | null;
  jumpToPage: (p: number, yFrac?: number | null, quote?: string) => number;
  restoreOriginViewport: (origin: SearchOrigin) => void;
}

/**
 * Plain-TS Signal controller for in-document search inside SourceViewerComponent:
 * manages exact + semantic search, local dehyphenated fallback, search-origin restore,
 * hit stepping, keyboard navigation, and PDF/text match highlight geometry.
 */
export class SourceViewerSearchController {
  readonly searchOpen = signal(false);
  readonly searchResultsOpen = signal(true);
  readonly paperSearchQuery = signal('');
  readonly lastSearchedQuerySig = signal('');
  readonly paperSearchBusy = signal(false);
  readonly paperSearchHits = signal<SourceSearchHit[]>([]);
  readonly paperSearchTotal = signal(0);
  readonly paperSearchPagesMatched = signal(0);
  readonly paperSearchTruncated = signal(false);
  readonly paperSearchMode = signal('');
  readonly lastSearchUsedEmbeddings = signal(false);
  readonly paperSearchTimedOut = signal(false);
  readonly paperSearchUnindexed = signal(0);
  readonly activeSearchHitIdx = signal(0);
  readonly searchFocusTick = signal(0);

  private searchReqSeq = 0;
  private lastSearchedQuery = '';
  private searchHitVisited = false;
  private searchOrigin: SearchOrigin | null = null;
  private searchMovedViewport = false;
  private searchCommitted = false;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;

  readonly docEmbeddingsToggleLabel = computed(() => formatSearchToggleLabel(this.cfg.ws.settings(), true));
  readonly docEmbeddingsToggleTitle = computed(() =>
    this.docEmbeddingsToggleLabel() === 'Embeddings only'
      ? 'Pure semantic embedding search across this document (100% embeddings, configured in Settings); off = exact text match'
      : 'Combines keyword matching and semantic embeddings across this document (weight configurable in Settings); off = exact text match',
  );
  readonly docSearchModeLabel = computed(() => formatSearchModeLabel(this.paperSearchMode()));

  readonly displaySearchHits = computed(() => {
    const q = this.lastSearchedQuerySig() || this.paperSearchQuery();
    return this.paperSearchHits().map((hit) => ({
      hit,
      segments: hit.match_end > hit.match_start ? [] : highlightSearchTerms(hit.snippet, q),
    }));
  });

  readonly activeSearchLine = computed<number | null>(() => {
    const hits = this.paperSearchHits();
    const hit = hits[this.activeSearchHitIdx()];
    return hit && hit.line !== null ? hit.line : null;
  });

  readonly searchRectsByPage = computed<Map<number, number[][]>>(() => {
    const map = new Map<number, number[][]>();
    const hits = this.paperSearchHits();
    if (hits.length === 0) return map;
    const wordsMap = this.cfg.getPageWordsMap();

    if (this.paperSearchMode() && this.paperSearchMode() !== 'exact') {
      const active = hits[this.activeSearchHitIdx()];
      if (!active || active.page === null) return map;
      const words = wordsMap[active.page];
      if (!words || words.length === 0) return map;
      const rects = findPassageRectsInWords(words, active.snippet);
      if (rects.length > 0) map.set(active.page, rects);
      return map;
    }

    const q = (this.lastSearchedQuerySig() || this.paperSearchQuery()).trim();
    if (!q) return map;
    for (const [pgKey, words] of Object.entries(wordsMap)) {
      if (!words || words.length === 0) continue;
      const rects = findQueryRectsInWords(words, q);
      if (rects.length > 0) map.set(Number(pgKey), rects);
    }
    return map;
  });

  constructor(private readonly cfg: SourceViewerSearchConfig) {}

  dispose(): void {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
  }

  markCommitted(): void {
    if (this.searchOpen()) this.searchCommitted = true;
  }

  resetForSourceSwitch(): void {
    this.searchOpen.set(false);
    this.searchOrigin = null;
    this.searchMovedViewport = false;
    this.searchCommitted = false;
    this.clearPaperSearch();
  }

  formatDocScore(score: number): string {
    return Number.isFinite(score) ? score.toFixed(2) : String(score);
  }

  docHitScoreTitle(hit: SourceSearchHit): string {
    return formatSearchScoreTitle(hit.score, this.paperSearchMode(), hit.cosine);
  }

  togglePaperSearch(): void {
    if (this.searchOpen()) this.closePaperSearch(false);
    else this.openPaperSearch();
  }

  openPaperSearch(): void {
    if (!this.searchOpen()) {
      const pdfEl = this.cfg.getPdfScrollEl();
      const textEl = this.cfg.getTextScrollEl();
      this.searchOrigin = {
        viewMode: this.cfg.getViewMode(),
        pdfLayout: this.cfg.getPdfLayout(),
        page: this.cfg.getPage(),
        pdfScrollTop: pdfEl?.scrollTop ?? 0,
        pdfScrollLeft: pdfEl?.scrollLeft ?? 0,
        textScrollTop: textEl?.scrollTop ?? 0,
        focusedLine: this.cfg.getFocusedLine(),
      };
      this.searchMovedViewport = false;
      this.searchCommitted = false;
    }
    this.searchOpen.set(true);
    if (!this.cfg.focusSearchBar()) {
      this.searchFocusTick.update((n) => n + 1);
    }
  }

  closePaperSearch(restoreIfUncommitted = false): void {
    const shouldRestore =
      restoreIfUncommitted &&
      this.searchOrigin !== null &&
      !this.searchCommitted &&
      this.searchMovedViewport;
    const origin = this.searchOrigin;
    this.searchOpen.set(false);
    this.searchOrigin = null;
    this.searchMovedViewport = false;
    this.searchCommitted = false;
    this.clearPaperSearch();
    if (shouldRestore && origin) {
      this.cfg.restoreOriginViewport(origin);
    }
  }

  private resetSearchResults(): void {
    this.lastSearchedQuery = '';
    this.lastSearchedQuerySig.set('');
    this.searchHitVisited = false;
    this.paperSearchHits.set([]);
    this.paperSearchTotal.set(0);
    this.paperSearchPagesMatched.set(0);
    this.paperSearchTruncated.set(false);
    this.paperSearchMode.set('');
    this.lastSearchUsedEmbeddings.set(false);
    this.paperSearchTimedOut.set(false);
    this.paperSearchUnindexed.set(0);
    this.activeSearchHitIdx.set(0);
  }

  clearPaperSearch(): void {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.searchReqSeq++;
    this.paperSearchBusy.set(false);
    this.paperSearchQuery.set('');
    this.resetSearchResults();
  }

  canUseDocEmbeddings(sel: Record<string, unknown> | null): boolean {
    return Boolean(sel && sel['id']);
  }

  onToggleDocEmbeddings(val: boolean, sel: Record<string, unknown>): void {
    this.cfg.globalSearch.setDocEmbeddings(val);
    this.lastSearchedQuery = '';
    if (this.paperSearchQuery().trim()) {
      void this.runPaperSearch(sel, false);
    }
  }

  onPaperSearchInput(val: string, sel: Record<string, unknown>): void {
    this.paperSearchQuery.set(val);
    this.searchHitVisited = false;
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    if (!val.trim()) {
      this.searchReqSeq++;
      this.paperSearchBusy.set(false);
      this.resetSearchResults();
      return;
    }
    const delayMs = this.canUseDocEmbeddings(sel) && this.cfg.globalSearch.docEmbeddings() ? 380 : 180;
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      void this.runPaperSearch(sel, false);
    }, delayMs);
  }

  onPaperSearchKeydown(ev: KeyboardEvent, sel: Record<string, unknown>): void {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      this.closePaperSearch(true);
      return;
    }
    if (ev.key === 'ArrowDown' && this.paperSearchHits().length > 0 && !this.paperSearchBusy()) {
      ev.preventDefault();
      if (!this.searchHitVisited) this.selectSearchHit(0, false);
      else this.stepSearchHit(1);
      return;
    }
    if (ev.key === 'ArrowUp' && this.paperSearchHits().length > 0 && !this.paperSearchBusy()) {
      ev.preventDefault();
      if (!this.searchHitVisited) this.selectSearchHit(this.paperSearchHits().length - 1, false);
      else this.stepSearchHit(-1);
      return;
    }
    if (ev.key === 'Enter') {
      ev.preventDefault();
      const q = this.paperSearchQuery().trim();
      if (!q) {
        this.clearPaperSearch();
        return;
      }
      if (this.searchTimer !== null || q !== this.lastSearchedQuery) {
        if (this.searchTimer !== null) {
          clearTimeout(this.searchTimer);
          this.searchTimer = null;
        }
        void this.runPaperSearch(sel, true);
      } else if (this.paperSearchHits().length > 0 && !this.paperSearchBusy()) {
        if (!this.searchHitVisited) {
          this.selectSearchHit(0, false);
        } else {
          this.stepSearchHit(ev.shiftKey ? -1 : 1);
        }
      } else {
        void this.runPaperSearch(sel, true);
      }
    }
  }

  async runPaperSearch(sel: Record<string, unknown>, jumpToFirst: boolean): Promise<void> {
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    const q = this.paperSearchQuery().trim();
    if (!q) {
      this.clearPaperSearch();
      return;
    }
    const sid = String(sel['id']);
    const seq = ++this.searchReqSeq;
    const useSemantic = this.canUseDocEmbeddings(sel) && this.cfg.globalSearch.docEmbeddings();
    this.paperSearchBusy.set(true);
    this.paperSearchTimedOut.set(false);
    try {
      const res = await this.cfg.api.client.GET('/api/sources/{ref}/search', {
        params: { path: { ref: sid }, query: { q, limit: useSemantic ? 30 : 200, semantic: useSemantic } },
      });
      if (this.cfg.isDestroyed() || seq !== this.searchReqSeq || this.cfg.getLoadedSourceId() !== sid) return;
      if (res.error) {
        this.resetSearchResults();
        this.cfg.toast.show(extractError(res.error, 'Document search failed'), 'error');
        return;
      }
      if (res.data) {
        const d = res.data as Record<string, unknown>;
        let hits = (d['hits'] as SourceSearchHit[] | undefined) ?? [];
        let total = Number(d['total'] ?? hits.length);
        let pagesMatched = Number(d['pages_matched'] ?? 0);
        let truncated = Boolean(d['truncated']);
        const resMode = useSemantic ? String(d['mode'] || 'lexical') : 'exact';
        const unindexed = useSemantic ? Number(d['unindexed'] ?? 0) : 0;
        const timedOut = Boolean(d['timed_out']);
        if (!useSemantic && hits.length === 0) {
          const fallback = localDehyphenatedSearch(this.cfg.getDisplayLines(), q);
          if (fallback.length > 0) {
            hits = fallback;
            total = fallback.length;
            pagesMatched = new Set(fallback.map((h) => h.page ?? h.line)).size;
            truncated = fallback.length >= 200;
          }
        }
        this.lastSearchedQuery = q;
        this.lastSearchedQuerySig.set(q);
        this.searchHitVisited = false;
        this.paperSearchHits.set(hits);
        this.paperSearchTotal.set(total);
        this.paperSearchPagesMatched.set(pagesMatched);
        this.paperSearchTruncated.set(truncated);
        this.paperSearchMode.set(resMode);
        this.lastSearchUsedEmbeddings.set(useSemantic);
        this.paperSearchTimedOut.set(timedOut);
        this.paperSearchUnindexed.set(unindexed);
        this.activeSearchHitIdx.set(0);
        if (hits.length > 0) {
          this.searchResultsOpen.set(true);
          if (jumpToFirst) this.selectSearchHit(0, false);
        }
      }
    } catch {
      if (!this.cfg.isDestroyed() && seq === this.searchReqSeq && this.cfg.getLoadedSourceId() === sid) {
        this.resetSearchResults();
        this.cfg.toast.show('Document search failed', 'error');
      }
    } finally {
      if (!this.cfg.isDestroyed() && seq === this.searchReqSeq) this.paperSearchBusy.set(false);
    }
  }

  stepSearchHit(delta: number): void {
    const hits = this.paperSearchHits();
    if (hits.length === 0) return;
    this.selectSearchHit((this.activeSearchHitIdx() + delta + hits.length) % hits.length, false);
  }

  selectSearchHit(idx: number, commit = false): void {
    const hit = this.paperSearchHits()[idx];
    if (!hit) return;
    this.activeSearchHitIdx.set(idx);
    this.searchHitVisited = true;
    this.searchMovedViewport = true;
    if (commit) this.searchCommitted = true;
    const sel = this.cfg.getSource();
    if (this.cfg.getViewMode() === 'text') {
      const targetLine = hit.line ?? this.cfg.findQuoteLineInText(hit.snippet || this.paperSearchQuery(), hit.page);
      if (targetLine !== null) {
        this.cfg.setFocusedLine(targetLine);
        this.cfg.setPendingLineJump(targetLine);
      }
      return;
    }
    if (hit.page !== null && sel && this.cfg.hasPdfPages(sel)) {
      this.cfg.setPendingLineJump(null);
      this.cfg.setViewMode('pdf');
      const rects = this.searchRectsByPage().get(hit.page);
      const yFrac =
        rects && rects.length > 0
          ? rects[0][1]
          : this.cfg.findQuoteYOnPage(hit.page, hit.snippet || this.paperSearchQuery());
      this.cfg.jumpToPage(hit.page, yFrac, hit.snippet || this.paperSearchQuery());
    } else if (hit.line !== null) {
      this.cfg.setViewMode('text');
      this.cfg.setFocusedLine(hit.line);
      this.cfg.setPendingLineJump(hit.line);
    }
  }

  searchRectsForPage(pg: number): number[][] {
    return this.searchRectsByPage().get(pg) ?? [];
  }
}

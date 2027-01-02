import { computed, signal } from '@angular/core';
import { ApiService } from '../core/api.service';
import {
  formatPageInputValue,
  resolvePageLabelInput,
} from '../core/page-labels';
import {
  type WordBox,
  computeWordLinesFallback,
  findQuoteYInWords,
} from '../core/pdf-word-geometry';
import {
  MAX_PDF_ZOOM,
  MIN_PDF_ZOOM,
  PDF_AUTOFIT_STORAGE_KEY,
  PDF_BASE_WIDTH_PX,
  PDF_ZOOM_STEP,
  PDF_ZOOM_STORAGE_KEY,
  type PdfLayout,
  clampPdfZoom,
  computeAutoFitWidthPx,
  parsePageAspectRatio,
  readAutoFitDefault,
  readZoomDefault,
} from '../core/source-viewer-helpers';
import type { SourceTextLineRow } from './source-text-view.component';
import type { SearchOrigin } from './source-viewer-search.controller';

export interface SourceViewerViewportConfig {
  api: ApiService;
  isDestroyed: () => boolean;
  getSource: () => Record<string, unknown> | null;
  getEffectiveSource: () => Record<string, unknown> | null;
  getLoadedSourceId: () => string;
  getSourceContentVersion: () => string;
  hasPdfPages: (src: Record<string, unknown>) => boolean;
  getDisplayLines: () => SourceTextLineRow[];
  getPdfScrollEl: () => HTMLElement | null;
  getTextScrollEl: () => HTMLElement | null;
  onCommitSearch: () => void;
  clearWordSelection: () => void;
  setFocusedLine: (ln: number | null) => void;
  setPendingLineJump: (ln: number | null) => void;
}

/**
 * Plain-TS Signal controller for PDF/text viewport state in SourceViewerComponent:
 * owns viewMode, pdfLayout, page, zoom/autoFit, ResizeObserver + IntersectionObserver,
 * scroll-anchor preservation, page image loading/retry, and page word-geometry fetching.
 */
export class SourceViewerViewportController {
  readonly viewMode = signal<'pdf' | 'text'>('pdf');
  readonly pdfLayout = signal<PdfLayout>('scroll');
  readonly page = signal(1);
  readonly zoom = signal<number>(readZoomDefault());
  readonly autoFit = signal<boolean>(readAutoFitDefault());
  readonly pdfContainerSize = signal<{ width: number; height: number; padX: number; padY: number } | null>(null);
  readonly loadedPages = signal<Set<number>>(new Set([1, 2, 3]));
  readonly decodedPages = signal<Set<number>>(new Set());
  readonly failedPageImages = signal<Set<number>>(new Set());
  readonly pageImageRetry = signal<Record<number, number>>({});
  readonly pageAspectRatioCss = signal<string>('8.5 / 11');
  readonly pageAspectRatios = signal<Record<number, number>>({});
  readonly pageWordsMap = signal<Record<number, WordBox[]>>({});
  readonly pageWordLinesMap = signal<Record<number, number[]>>({});

  readonly fitWidthPx = computed<number | null>(() => {
    if (!this.autoFit()) return null;
    const sz = this.pdfContainerSize();
    if (!sz) return null;
    const layout = this.pdfLayout();
    const pageRatio = layout === 'page' ? this.pageAspectRatios()[this.page()] : undefined;
    return computeAutoFitWidthPx({
      containerWidth: sz.width,
      containerHeight: sz.height,
      layout,
      aspectRatio: pageRatio ?? parsePageAspectRatio(this.pageAspectRatioCss()),
      padX: sz.padX,
      padY: sz.padY,
    });
  });

  readonly displayZoom = computed<number>(() => {
    const fit = this.fitWidthPx();
    if (fit !== null) {
      return Math.max(10, Math.round((fit / PDF_BASE_WIDTH_PX) * 100));
    }
    return this.zoom();
  });

  readonly pdfPageNumbers = computed(() => {
    const total = Math.max(0, Number(this.cfg.getSource()?.['pages'] ?? 0));
    return Array.from({ length: total }, (_, i) => i + 1);
  });

  private pdfResizeObserver: ResizeObserver | null = null;
  private scrollObserver: IntersectionObserver | null = null;
  private anchorRafId: number | null = null;
  private resizeAnchor: { page: number; ratio: number } | null = null;
  private resizeAnchorTimer: ReturnType<typeof setTimeout> | null = null;
  private scrollSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private jumpTimer: ReturnType<typeof setTimeout> | null = null;
  private suppressScrollSyncUntil = 0;
  private wordsRequested = new Set<string>();
  private pendingScrollTarget: { page: number; yFrac: number | null; quote?: string; expiresAt: number } | null = null;
  private skipNextPageChange = false;
  private skipNextZoomChange = false;

  constructor(private readonly cfg: SourceViewerViewportConfig) {}

  dispose(): void {
    this.disconnectScrollObserver();
    this.disconnectPdfResizeObserver();
    if (this.anchorRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.anchorRafId);
      this.anchorRafId = null;
    }
    if (this.resizeAnchorTimer) clearTimeout(this.resizeAnchorTimer);
    if (this.scrollSyncTimer) clearTimeout(this.scrollSyncTimer);
    this.clearJumpTimer();
    this.resizeAnchorTimer = null;
    this.scrollSyncTimer = null;
  }

  private clearJumpTimer(): void {
    if (this.jumpTimer) {
      clearTimeout(this.jumpTimer);
      this.jumpTimer = null;
    }
  }

  resetPdfCaches(): void {
    this.wordsRequested.clear();
    this.pageWordsMap.set({});
    this.pageWordLinesMap.set({});
    this.decodedPages.set(new Set());
    this.failedPageImages.set(new Set());
    this.pageImageRetry.set({});
    this.pageAspectRatioCss.set('8.5 / 11');
    this.pageAspectRatios.set({});
  }

  resetForNewSource(hasPdf: boolean, maxPg: number): void {
    this.clearJumpTimer();
    this.pendingScrollTarget = null;
    this.suppressScrollSyncUntil = 0;
    this.resetPdfCaches();
    this.viewMode.set(hasPdf ? 'pdf' : 'text');
    this.page.set(1);
    this.initLoadedPages(maxPg);
  }

  initLoadedPages(maxPg: number): void {
    const capped = Math.max(1, maxPg);
    const initPages = new Set<number>();
    for (let p = 1; p <= Math.min(3, capped); p++) initPages.add(p);
    this.loadedPages.set(initPages);
  }

  scheduleJump(fn: () => void, delayMs: number): void {
    if (this.jumpTimer) clearTimeout(this.jumpTimer);
    this.jumpTimer = setTimeout(() => {
      this.jumpTimer = null;
      fn();
    }, delayMs);
  }

  disconnectPdfResizeObserver(): void {
    if (this.pdfResizeObserver) {
      this.pdfResizeObserver.disconnect();
      this.pdfResizeObserver = null;
    }
  }

  private readPdfContainerMetrics(el: HTMLElement): { width: number; height: number; padX: number; padY: number } | null {
    const width = el.clientWidth;
    const height = el.clientHeight;
    if (!(width > 0)) return null;
    let padX = 32;
    let padY = 32;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const cs = window.getComputedStyle(el);
      const pl = Number.parseFloat(cs.paddingLeft);
      const pr = Number.parseFloat(cs.paddingRight);
      const pt = Number.parseFloat(cs.paddingTop);
      const pb = Number.parseFloat(cs.paddingBottom);
      if (Number.isFinite(pl) && Number.isFinite(pr)) padX = pl + pr;
      if (Number.isFinite(pt) && Number.isFinite(pb)) padY = pt + pb;
    }
    return { width, height, padX, padY };
  }

  bindPdfResizeObserver(el: HTMLElement | null): void {
    this.disconnectPdfResizeObserver();
    if (!el) {
      this.pdfContainerSize.set(null);
      this.resizeAnchor = null;
      return;
    }
    const updateSize = (preserveScroll: boolean): void => {
      const next = this.readPdfContainerMetrics(el);
      if (!next) return;
      const prev = this.pdfContainerSize();
      if (
        prev &&
        Math.abs(prev.width - next.width) <= 1 &&
        Math.abs(prev.height - next.height) <= 1 &&
        Math.abs(prev.padX - next.padX) <= 1 &&
        Math.abs(prev.padY - next.padY) <= 1
      ) {
        return;
      }
      const shouldKeepScroll =
        preserveScroll &&
        prev !== null &&
        Math.abs(prev.width - next.width) > 1 &&
        this.autoFit() &&
        this.pdfLayout() === 'scroll' &&
        this.jumpTimer === null &&
        this.pendingScrollTarget === null;
      let anchor: { page: number; ratio: number } | null = null;
      if (shouldKeepScroll) {
        if (!this.resizeAnchor) {
          this.resizeAnchor = this.captureScrollPageAnchor();
        }
        anchor = this.resizeAnchor;
        if (this.resizeAnchorTimer) clearTimeout(this.resizeAnchorTimer);
        this.resizeAnchorTimer = setTimeout(() => {
          this.resizeAnchorTimer = null;
          this.resizeAnchor = null;
        }, 180);
      }
      this.pdfContainerSize.set(next);
      if (anchor) {
        this.restoreScrollPageAnchor(anchor.page, anchor.ratio, 180);
      }
    };
    updateSize(false);
    if (typeof ResizeObserver !== 'undefined') {
      this.pdfResizeObserver = new ResizeObserver(() => updateSize(true));
      this.pdfResizeObserver.observe(el);
    }
  }

  setViewMode(next: 'pdf' | 'text'): void {
    if (this.viewMode() === next) return;
    this.cfg.onCommitSearch();
    const curPage = this.page();
    this.cfg.clearWordSelection();
    this.viewMode.set(next);
    if (next === 'text') {
      const targetRow = this.cfg.getDisplayLines().find((r) => r.pageNo === curPage);
      if (targetRow) {
        this.scheduleJump(() => {
          requestAnimationFrame(() => this.scrollTextLineIntoView(targetRow.lineNo, 'start'));
        }, 10);
      }
    } else {
      this.ensurePagesLoaded(curPage);
      if (this.pdfLayout() === 'scroll') {
        this.pendingScrollTarget = { page: curPage, yFrac: null, expiresAt: Date.now() + 2500 };
        this.suppressScrollSync(350);
        this.scheduleJump(() => this.scrollPageToPosition(curPage, null, 'auto'), 30);
      }
    }
  }

  setPdfLayout(layout: PdfLayout): void {
    this.cfg.onCommitSearch();
    this.pdfLayout.set(layout);
    const cur = this.page();
    this.ensurePagesLoaded(cur);
    if (layout === 'scroll') {
      this.pendingScrollTarget = { page: cur, yFrac: null, expiresAt: Date.now() + 2500 };
      this.suppressScrollSync(300);
      this.scheduleJump(() => this.scrollPageToPosition(cur, null, 'auto'), 40);
    } else {
      this.clearJumpTimer();
    }
  }

  stepPage(delta: number): void {
    this.cfg.onCommitSearch();
    const max = Math.max(1, Number(this.cfg.getSource()?.['pages'] ?? 1));
    this.jumpToPage(Math.max(1, Math.min(max, this.page() + delta)));
  }

  private commitPageInput(el: HTMLInputElement): void {
    this.cfg.onCommitSearch();
    const src = this.cfg.getEffectiveSource();
    const resolved = resolvePageLabelInput(src, el.value);
    const clamped = resolved !== null ? this.jumpToPage(resolved) : this.page();
    el.value = formatPageInputValue(src, clamped);
    el.blur();
  }

  onPageInputChange(ev: Event): void {
    if (this.skipNextPageChange) {
      this.skipNextPageChange = false;
      return;
    }
    this.commitPageInput(ev.target as HTMLInputElement);
  }

  onPageInputEnter(ev: Event): void {
    ev.preventDefault();
    this.skipNextPageChange = true;
    this.commitPageInput(ev.target as HTMLInputElement);
    queueMicrotask(() => { this.skipNextPageChange = false; });
  }

  onPageInputEscape(ev: Event): void {
    ev.preventDefault();
    ev.stopPropagation();
    this.skipNextPageChange = true;
    const el = ev.target as HTMLInputElement;
    el.value = formatPageInputValue(this.cfg.getEffectiveSource(), this.page());
    el.blur();
    queueMicrotask(() => { this.skipNextPageChange = false; });
  }

  jumpToPage(p: number, yFrac: number | null = null, quote?: string): number {
    const max = Math.max(1, Number(this.cfg.getSource()?.['pages'] ?? 1));
    const clamped = Math.max(1, Math.min(max, Number.isFinite(p) ? Math.floor(p) : 1));
    this.page.set(clamped);
    this.ensurePagesLoaded(clamped);
    this.cfg.clearWordSelection();
    const normalizedY = yFrac !== null && Number.isFinite(yFrac) ? Math.max(0, Math.min(1, yFrac)) : null;
    if (this.pdfLayout() === 'scroll') {
      this.pendingScrollTarget = {
        page: clamped,
        yFrac: normalizedY,
        quote,
        expiresAt: Date.now() + 2500,
      };
      this.suppressScrollSync(450);
      this.scheduleJump(() => {
        const target = this.pendingScrollTarget;
        const resolvedY = target && target.page === clamped ? target.yFrac : yFrac;
        this.scrollPageToPosition(clamped, resolvedY, 'smooth');
      }, 20);
    } else if (normalizedY !== null || quote) {
      this.pendingScrollTarget = {
        page: clamped,
        yFrac: normalizedY,
        quote,
        expiresAt: Date.now() + 2500,
      };
      if (normalizedY !== null) {
        this.scheduleJump(() => {
          const target = this.pendingScrollTarget;
          const resolvedY = target && target.page === clamped ? target.yFrac : normalizedY;
          this.scrollPageToPosition(clamped, resolvedY, 'smooth');
        }, 20);
      } else {
        this.clearJumpTimer();
      }
    } else {
      this.clearJumpTimer();
      this.pendingScrollTarget = null;
    }
    return clamped;
  }

  onUserPdfInteract(): void {
    this.pendingScrollTarget = null;
    this.cfg.onCommitSearch();
  }

  onUserTextInteract(): void {
    this.cfg.onCommitSearch();
  }

  isPageImageFailed(pg: number): boolean {
    return this.failedPageImages().has(pg);
  }

  onPageImageError(pg: number): void {
    this.failedPageImages.update((prev) => {
      if (prev.has(pg)) return prev;
      const next = new Set(prev);
      next.add(pg);
      return next;
    });
  }

  retryPageImage(pg: number): void {
    this.failedPageImages.update((prev) => {
      if (!prev.has(pg)) return prev;
      const next = new Set(prev);
      next.delete(pg);
      return next;
    });
    this.pageImageRetry.update((m) => ({ ...m, [pg]: (m[pg] ?? 0) + 1 }));
  }

  onPdfWheel(ev: WheelEvent): void {
    this.onUserPdfInteract();
    if (!(ev.ctrlKey || ev.metaKey) || ev.deltaY === 0) return;
    ev.preventDefault();
    const step = Math.abs(ev.deltaY) < 20 ? 5 : PDF_ZOOM_STEP;
    this.stepZoom(ev.deltaY < 0 ? 1 : -1, step);
  }

  private commitZoomInput(el: HTMLInputElement): void {
    const text = String(el.value ?? '').trim();
    if (text !== '') {
      const raw = Number(text);
      if (Number.isFinite(raw)) {
        this.setZoom(raw);
      }
    }
    el.value = String(this.displayZoom());
  }

  onZoomInputChange(ev: Event): void {
    if (this.skipNextZoomChange) {
      this.skipNextZoomChange = false;
      return;
    }
    this.commitZoomInput(ev.target as HTMLInputElement);
  }

  onZoomInputEnter(ev: Event): void {
    ev.preventDefault();
    this.skipNextZoomChange = true;
    const el = ev.target as HTMLInputElement;
    this.commitZoomInput(el);
    el.blur();
    queueMicrotask(() => { this.skipNextZoomChange = false; });
  }

  onZoomInputEscape(ev: Event): void {
    ev.preventDefault();
    ev.stopPropagation();
    this.skipNextZoomChange = true;
    const el = ev.target as HTMLInputElement;
    el.value = String(this.displayZoom());
    el.blur();
    queueMicrotask(() => { this.skipNextZoomChange = false; });
  }

  private captureScrollPageAnchor(): { page: number; ratio: number } | null {
    const container = this.cfg.getPdfScrollEl();
    if (this.pdfLayout() !== 'scroll' || !container) return null;
    const curPage = this.page();
    const stage = container.querySelector<HTMLElement>(`.page-stage[data-page="${curPage}"]`);
    let ratio = 0;
    if (stage && stage.offsetHeight > 0) {
      const cRect = container.getBoundingClientRect();
      const sRect = stage.getBoundingClientRect();
      ratio = Math.max(0, Math.min(1, (cRect.top - sRect.top) / stage.offsetHeight));
    }
    return { page: curPage, ratio };
  }

  private restoreScrollPageAnchor(curPage: number, pageOffsetRatio: number, suppressMs = 300): void {
    if (this.pdfLayout() !== 'scroll') return;
    this.suppressScrollSync(suppressMs);
    if (this.anchorRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.anchorRafId);
      this.anchorRafId = null;
    }
    if (typeof requestAnimationFrame !== 'function') return;
    this.anchorRafId = requestAnimationFrame(() => {
      this.anchorRafId = null;
      const c = this.cfg.getPdfScrollEl();
      if (!c) return;
      if (curPage <= 1 && pageOffsetRatio <= 0) {
        c.scrollTop = 0;
        return;
      }
      const stage = c.querySelector<HTMLElement>(`.page-stage[data-page="${curPage}"]`);
      if (!stage) return;
      const cRect = c.getBoundingClientRect();
      const sRect = stage.getBoundingClientRect();
      const targetTop = c.scrollTop + (sRect.top - cRect.top) + pageOffsetRatio * stage.offsetHeight;
      c.scrollTop = Math.max(0, targetTop);
    });
  }

  private persistAutoFit(enabled: boolean): void {
    try {
      localStorage.setItem(PDF_AUTOFIT_STORAGE_KEY, enabled ? '1' : '0');
    } catch {
      // ignore storage errors
    }
  }

  setAutoFit(enabled: boolean): void {
    if (enabled === this.autoFit()) return;
    const anchor = this.captureScrollPageAnchor();
    if (!enabled) {
      const prevFit = this.fitWidthPx();
      const locked = clampPdfZoom(this.displayZoom());
      this.zoom.set(locked);
      try {
        localStorage.setItem(PDF_ZOOM_STORAGE_KEY, String(locked));
      } catch {
        // ignore storage errors
      }
      this.autoFit.set(false);
      this.persistAutoFit(false);
      const lockedPx = Math.round((PDF_BASE_WIDTH_PX * locked) / 100);
      if (anchor && prevFit !== null && Math.abs(lockedPx - prevFit) > 1) {
        this.restoreScrollPageAnchor(anchor.page, anchor.ratio);
      }
      return;
    }
    this.autoFit.set(true);
    this.persistAutoFit(true);
    const el = this.cfg.getPdfScrollEl();
    if (el) {
      const metrics = this.readPdfContainerMetrics(el);
      if (metrics) this.pdfContainerSize.set(metrics);
    }
    if (anchor) {
      this.restoreScrollPageAnchor(anchor.page, anchor.ratio);
    }
  }

  toggleAutoFit(): void {
    this.setAutoFit(!this.autoFit());
  }

  setZoom(nextRaw: number): void {
    const next = clampPdfZoom(nextRaw);
    const wasAutoFit = this.autoFit();
    if (!wasAutoFit && next === this.zoom()) return;
    this.cfg.onCommitSearch();
    const anchor = this.captureScrollPageAnchor();
    if (wasAutoFit) {
      this.autoFit.set(false);
      this.persistAutoFit(false);
    }
    this.zoom.set(next);
    try {
      localStorage.setItem(PDF_ZOOM_STORAGE_KEY, String(next));
    } catch {
      // ignore storage errors
    }
    if (anchor) {
      this.restoreScrollPageAnchor(anchor.page, anchor.ratio);
    }
  }

  stepZoom(delta: number, step = PDF_ZOOM_STEP): void {
    const cur = this.displayZoom();
    if (delta < 0 && cur <= MIN_PDF_ZOOM) return;
    if (delta > 0 && cur >= MAX_PDF_ZOOM) return;
    this.setZoom(cur + delta * step);
  }

  suppressScrollSync(durationMs: number): void {
    this.suppressScrollSyncUntil = Math.max(this.suppressScrollSyncUntil, Date.now() + durationMs);
    if (this.scrollSyncTimer) {
      clearTimeout(this.scrollSyncTimer);
      this.scrollSyncTimer = null;
    }
  }

  isPageLoaded(pg: number): boolean {
    return this.loadedPages().has(pg);
  }

  isPageImageLoaded(pg: number): boolean {
    return this.decodedPages().has(pg);
  }

  onPageImageLoad(pg: number): void {
    this.failedPageImages.update((prev) => {
      if (!prev.has(pg)) return prev;
      const next = new Set(prev);
      next.delete(pg);
      return next;
    });
    this.decodedPages.update((prev) => {
      if (prev.has(pg)) return prev;
      const next = new Set(prev);
      next.add(pg);
      return next;
    });
    const pending = this.pendingScrollTarget;
    if (
      pending &&
      Date.now() < pending.expiresAt &&
      pg <= pending.page &&
      (this.pdfLayout() === 'scroll' || (pg === pending.page && pending.yFrac !== null))
    ) {
      requestAnimationFrame(() => {
        if (this.pendingScrollTarget === pending && Date.now() < pending.expiresAt) {
          this.scrollPageToPosition(pending.page, pending.yFrac, 'auto');
        }
      });
    }
  }

  ensurePagesLoaded(centerPage: number): void {
    const max = Math.max(1, Number(this.cfg.getSource()?.['pages'] ?? 1));
    this.loadedPages.update((prev) => {
      const next = new Set(prev);
      for (let p = Math.max(1, centerPage - 1); p <= Math.min(max, centerPage + 2); p++) {
        next.add(p);
      }
      return next.size === prev.size ? prev : next;
    });
  }

  async ensurePageWords(sourceId: string, pageNum: number, ver = this.cfg.getSourceContentVersion()): Promise<void> {
    const key = `${sourceId}:${ver}:${pageNum}`;
    if (this.wordsRequested.has(key)) return;
    this.wordsRequested.add(key);
    try {
      const qs = ver ? `?v=${encodeURIComponent(ver)}` : '';
      const d = await this.cfg.api.rawRequest<Record<string, unknown>>(
        'GET',
        `/api/sources/${encodeURIComponent(sourceId)}/words/${pageNum}${qs}`,
      );
      if (this.cfg.isDestroyed() || this.cfg.getLoadedSourceId() !== sourceId || this.cfg.getSourceContentVersion() !== ver) {
        this.wordsRequested.delete(key);
        return;
      }
      const words = (d['words'] as WordBox[] | undefined) ?? [];
      const rawLines = d['word_lines'];
      const wordLines = Array.isArray(rawLines) && rawLines.length === words.length
        ? (rawLines as number[]).map((n) => Number(n) || 1)
        : computeWordLinesFallback(words);
      const w = Number(d['width'] ?? 0);
      const h = Number(d['height'] ?? 0);
      if (w > 0 && h > 0) {
        this.pageAspectRatios.update((m) => (m[pageNum] === w / h ? m : { ...m, [pageNum]: w / h }));
        if (this.pageAspectRatioCss() === '8.5 / 11') {
          this.pageAspectRatioCss.set(`${Math.round(w)} / ${Math.round(h)}`);
        }
      }
      this.pageWordsMap.update((m) => ({ ...m, [pageNum]: words }));
      this.pageWordLinesMap.update((m) => ({ ...m, [pageNum]: wordLines }));
      const pending = this.pendingScrollTarget;
      if (pending && pending.page === pageNum && pending.yFrac === null && pending.quote && Date.now() < pending.expiresAt) {
        const foundY = this.findQuoteYOnPage(pageNum, pending.quote);
        if (foundY !== null) {
          pending.yFrac = foundY;
          requestAnimationFrame(() => {
            if (this.pendingScrollTarget === pending) {
              this.scrollPageToPosition(pageNum, foundY, 'auto');
            }
          });
        }
      }
    } catch {
      this.wordsRequested.delete(key);
    }
  }

  findQuoteYOnPage(pg: number, quote: string): number | null {
    const words = this.pageWordsMap()[pg];
    return words ? findQuoteYInWords(words, quote) : null;
  }

  disconnectScrollObserver(): void {
    this.scrollObserver?.disconnect();
    this.scrollObserver = null;
  }

  setupScrollObserver(container: HTMLElement, stages: HTMLElement[]): void {
    this.disconnectScrollObserver();
    if (typeof IntersectionObserver === 'undefined') {
      this.loadedPages.set(new Set(this.pdfPageNumbers()));
      return;
    }
    this.scrollObserver = new IntersectionObserver(
      (entries) => {
        const toAdd: number[] = [];
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const pg = Number((entry.target as HTMLElement).dataset['page'] ?? 0);
          if (pg >= 1) toAdd.push(pg);
        }
        if (toAdd.length > 0) {
          const max = Math.max(1, Number(this.cfg.getSource()?.['pages'] ?? 1));
          this.loadedPages.update((prev) => {
            const next = new Set(prev);
            for (const p of toAdd) {
              next.add(p);
              if (p > 1) next.add(p - 1);
              if (p < max) next.add(p + 1);
            }
            return next.size === prev.size ? prev : next;
          });
        }
      },
      { root: container, rootMargin: '600px 0px', threshold: 0.01 },
    );
    for (const el of stages) this.scrollObserver.observe(el);
  }

  onPdfScroll(): void {
    if (this.pdfLayout() !== 'scroll') return;
    if (Date.now() < this.suppressScrollSyncUntil) return;
    if (this.scrollSyncTimer) clearTimeout(this.scrollSyncTimer);
    this.scrollSyncTimer = setTimeout(() => {
      if (Date.now() < this.suppressScrollSyncUntil) return;
      const container = this.cfg.getPdfScrollEl();
      if (!container) return;
      const cRect = container.getBoundingClientRect();
      const targetY = cRect.top + cRect.height * 0.25;
      const stages = container.querySelectorAll<HTMLElement>('.page-stage[data-page]');
      let bestPage = this.page();
      let bestDist = Number.POSITIVE_INFINITY;
      stages.forEach((el) => {
        const r = el.getBoundingClientRect();
        const dist = targetY >= r.top && targetY <= r.bottom ? 0 : Math.min(Math.abs(r.top - targetY), Math.abs(r.bottom - targetY));
        if (dist < bestDist) {
          bestDist = dist;
          bestPage = Number(el.dataset['page'] ?? bestPage);
        }
      });
      if (bestPage >= 1 && bestPage !== this.page()) {
        this.page.set(bestPage);
        this.ensurePagesLoaded(bestPage);
      }
    }, 80);
  }

  scrollPageToPosition(pg: number, yFrac: number | null, behavior: ScrollBehavior = 'smooth'): void {
    this.suppressScrollSync(behavior === 'smooth' ? 450 : 200);
    const container = this.cfg.getPdfScrollEl();
    if (!container) return;
    const stage = container.querySelector<HTMLElement>(`.page-stage[data-page="${pg}"]`);
    if (!stage) return;
    const cRect = container.getBoundingClientRect();
    const sRect = stage.getBoundingClientRect();
    const stageTopInScroll = container.scrollTop + (sRect.top - cRect.top);
    let targetTop = stageTopInScroll - 12;
    if (yFrac !== null && Number.isFinite(yFrac) && stage.offsetHeight > 0) {
      const clampedY = Math.max(0, Math.min(1, yFrac));
      const desiredOffset = clampedY * stage.offsetHeight - container.clientHeight * 0.25;
      const maxOffset = Math.max(0, stage.offsetHeight * 0.65);
      targetTop = stageTopInScroll + Math.max(0, Math.min(maxOffset, desiredOffset));
    }
    container.scrollTo({ top: Math.max(0, targetTop), behavior });
  }

  onTextScroll(): void {
    const sel = this.cfg.getSource();
    if (!sel || !this.cfg.hasPdfPages(sel)) return;
    const container = this.cfg.getTextScrollEl();
    if (!container) return;
    const cTop = container.getBoundingClientRect().top + 40;
    const rows = container.querySelectorAll<HTMLElement>('.text-line[data-page]');
    let activePg = this.page();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i].getBoundingClientRect();
      if (r.bottom >= cTop) {
        const pg = Number(rows[i].dataset['page'] ?? 0);
        if (pg >= 1) activePg = pg;
        break;
      }
    }
    if (activePg >= 1 && activePg !== this.page()) {
      this.page.set(activePg);
    }
  }

  scrollTextLineIntoView(lineNo: number, block: ScrollLogicalPosition = 'center'): void {
    const container = this.cfg.getTextScrollEl();
    if (!container) return;
    container.querySelector<HTMLElement>(`.text-line[data-line="${lineNo}"]`)?.scrollIntoView({ behavior: 'smooth', block });
  }

  restoreSearchOrigin(origin: SearchOrigin): void {
    this.pendingScrollTarget = null;
    this.cfg.setPendingLineJump(null);
    this.cfg.setFocusedLine(origin.focusedLine);
    this.viewMode.set(origin.viewMode);
    this.pdfLayout.set(origin.pdfLayout);
    this.page.set(origin.page);
    if (origin.viewMode === 'pdf') {
      this.ensurePagesLoaded(origin.page);
      this.suppressScrollSync(500);
      this.scheduleJump(() => {
        requestAnimationFrame(() => {
          const c = this.cfg.getPdfScrollEl();
          if (c) {
            c.scrollTop = origin.pdfScrollTop;
            c.scrollLeft = origin.pdfScrollLeft;
          }
        });
      }, 0);
    } else {
      this.scheduleJump(() => {
        requestAnimationFrame(() => {
          const c = this.cfg.getTextScrollEl();
          if (c) c.scrollTop = origin.textScrollTop;
        });
      }, 0);
    }
  }
}

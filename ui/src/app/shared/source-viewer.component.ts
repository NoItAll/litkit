import {
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AnnotationsService, type HlColor } from '../core/annotations.service';
import { ApiService } from '../core/api.service';
import { EventsService, watchEventsTables } from '../core/events.service';
import { GlobalSearchService } from '../core/global-search.service';
import {
  formatPageBadge,
  formatPageInputValue,
  formatPageRef,
  formatPageSeparator,
  hasReferencePageLabels,
} from '../core/page-labels';
import {
  type WordBox,
  computeWordLinesFallback,
  findQuoteMatchInRows,
  findWordIndex,
  joinWordSliceText,
  mergeLineRects,
  resolveVisualLineInWords,
} from '../core/pdf-word-geometry';
import {
  type AutoSelectMode,
  MAX_PDF_ZOOM,
  MIN_PDF_ZOOM,
  PDF_ZOOM_STEP,
  type PdfLayout,
  type SourceSearchHit,
  type ViewerMode,
  extractTextSelectionFromRange,
  mapAnnotationsByLine,
  persistAutoMode,
  readAutoModeDefault,
} from '../core/source-viewer-helpers';
import { ToastService } from '../core/toast.service';
import { extractError, isMacPlatform } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';
import { AnnotationNotePopoverComponent } from './annotation-note-popover.component';
import { SourcePageStageComponent } from './source-page-stage.component';
import { SourceSearchBarComponent } from './source-search-bar.component';
import { SourceSelectionBarComponent } from './source-selection-bar.component';
import {
  SourceTextViewComponent,
  type SourceTextLineRow,
  parseSourceTextLines,
} from './source-text-view.component';
import { SourceViewerSearchController } from './source-viewer-search.controller';
import { SourceViewerViewportController } from './source-viewer-viewport.controller';

export type { HlColor } from '../core/annotations.service';
export { findQuoteMatchInRows } from '../core/pdf-word-geometry';
export {
  type AutoSelectMode,
  DEFAULT_PDF_ZOOM,
  MAX_PDF_ZOOM,
  MIN_PDF_FIT_WIDTH_PX,
  MIN_PDF_ZOOM,
  PDF_AUTOFIT_STORAGE_KEY,
  PDF_BASE_WIDTH_PX,
  PDF_ZOOM_STEP,
  PDF_ZOOM_STORAGE_KEY,
  type ViewerMode,
  clampPdfZoom,
  computeAutoFitWidthPx,
  parsePageAspectRatio,
} from '../core/source-viewer-helpers';

export interface SourceSelectionEvent {
  text: string;
  page: number | null;
  line: number | null;
  visualLine?: number | null;
  endLine?: number | null;
  speaker?: string;
  rects: number[][];
}

export interface CodedLinePill {
  code_id: string;
  codebook_slug: string;
  path: string;
  owner: string;
  check_state: string;
}

export interface SourceJumpTarget {
  page?: number | null;
  line?: number | null;
  /** Passage to highlight on `page`. */
  quote?: string;
  /** Optional normalized [x0, y0, x1, y1] rects on `page` for exact vertical scroll. */
  rects?: number[][];
  /** Optional vertical fraction [0..1] on `page` for scrolling. */
  y?: number;
  /** Optional annotation id to focus/outline after jumping. */
  annotationId?: string;
  seq: number;
}

@Component({
  selector: 'lk-source-viewer',
  standalone: true,
  imports: [
    FormsModule,
    AnnotationNotePopoverComponent,
    SourcePageStageComponent,
    SourceSearchBarComponent,
    SourceSelectionBarComponent,
    SourceTextViewComponent,
  ],
  template: `
    @if (source(); as sel) {
      <div class="viewer-shell">
        <div class="viewer-bar row between">
          <div class="row viewer-controls">
            @if (hasPdfPages(sel)) {
              <div class="seg" role="group" aria-label="View mode">
                <button type="button" [class.active]="viewMode() === 'pdf'" (click)="setViewMode('pdf')">PDF</button>
                <button type="button" [class.active]="viewMode() === 'text'" (click)="setViewMode('text')">Text</button>
              </div>
            }

            @if (viewMode() === 'pdf' && hasPdfPages(sel)) {
              <div class="seg" role="group" aria-label="PDF layout">
                <button type="button" [class.active]="pdfLayout() === 'scroll'" (click)="setPdfLayout('scroll')" title="Continuous vertical scroll">Scroll</button>
                <button type="button" [class.active]="pdfLayout() === 'page'" (click)="setPdfLayout('page')" title="Single page view">Page</button>
              </div>

              <div class="tb-group">
                <button type="button" class="ghost sm" [disabled]="page() <= 1" (click)="stepPage(-1)" aria-label="Previous page">‹</button>
                @if (hasRefLabels()) {
                  <input
                    type="text"
                    class="page-num-in page-label-in mono"
                    [value]="currentPageInput()"
                    (change)="onPageInputChange($event)"
                    (keydown.enter)="onPageInputEnter($event)"
                    (keydown.escape)="onPageInputEscape($event)"
                    aria-label="Current reference page"
                    title="Reference page (type a label like 1 or iv, or #N for PDF page N)"
                  />
                  <span class="muted mono page-total">({{ page() }} / {{ Number(sel['pages'] || 1) }})</span>
                } @else {
                  <input
                    type="number"
                    class="page-num-in mono"
                    [value]="page()"
                    min="1"
                    [max]="Number(sel['pages'] || 1)"
                    (change)="onPageInputChange($event)"
                    (keydown.enter)="onPageInputEnter($event)"
                    (keydown.escape)="onPageInputEscape($event)"
                    aria-label="Current page"
                  />
                  <span class="muted mono page-total">/ {{ Number(sel['pages'] || 1) }}</span>
                }
                <button
                  type="button"
                  class="ghost sm"
                  [disabled]="page() >= Number(sel['pages'] || 1)"
                  (click)="stepPage(1)"
                  aria-label="Next page"
                >›</button>
              </div>

              <div class="tb-group">
                <button type="button" class="ghost sm" [disabled]="displayZoom() <= minZoom" (click)="stepZoom(-1)" aria-label="Zoom out" title="Zoom out (−10%)">−</button>
                <input
                  type="number"
                  class="zoom-in mono"
                  [value]="displayZoom()"
                  [min]="minZoom"
                  [max]="maxZoom"
                  step="5"
                  (change)="onZoomInputChange($event)"
                  (keydown.enter)="onZoomInputEnter($event)"
                  (keydown.escape)="onZoomInputEscape($event)"
                  aria-label="Zoom percentage"
                  title="Zoom percentage (50–300%; Ctrl/Cmd+scroll also zooms)"
                />
                <span class="muted mono zoom-unit">%</span>
                <button type="button" class="ghost sm" [disabled]="displayZoom() >= maxZoom" (click)="stepZoom(1)" aria-label="Zoom in" title="Zoom in (+10%)">+</button>
                <button
                  type="button"
                  class="ghost sm fit-btn"
                  [class.active-btn]="autoFit()"
                  [attr.aria-pressed]="autoFit()"
                  (click)="toggleAutoFit()"
                  [title]="autoFit() ? 'Auto-scale PDF to available space is on (click to turn off)' : 'Auto-scale PDF to available space (off)'"
                >
                  Fit
                </button>
              </div>
            }
          </div>

          <div class="row viewer-right-actions">
            @if (showAddPageToChat()) {
              <button
                type="button"
                class="ghost sm"
                (click)="emitAddPageToChat(sel)"
                [title]="hasPdfPages(sel) ? 'Load current page (' + formatRefPage(page()) + ') into chat context' : 'Load document text into chat context'"
              >
                {{ hasPdfPages(sel) ? formatRefPage(page()) + ' → Chat' : 'Text → Chat' }}
              </button>
            }
            @if (hasPdfPages(sel)) {
              <a
                class="btn ghost sm"
                [href]="exportPdfUrl(String(sel['id']))"
                [attr.download]="exportPdfFilename(sel)"
                title="Export PDF with annotations and notes"
              >
                Export PDF
              </a>
            }
            <button
              type="button"
              class="ghost sm"
              [class.active-btn]="searchOpen()"
              (click)="togglePaperSearch()"
              [title]="'Search across this document (' + docSearchShortcut + ')'"
            >
              Search
            </button>
          </div>
        </div>

        @if (searchOpen()) {
          <lk-source-search-bar
            [query]="paperSearchQuery()"
            [placeholder]="canUseDocEmbeddings(sel) && globalSearch.docEmbeddings() ? 'Search this document (embeddings)…' : 'Search this document…'"
            [canUseEmbeddings]="canUseDocEmbeddings(sel)"
            [embeddingsEnabled]="globalSearch.docEmbeddings()"
            [embeddingsToggleTitle]="docEmbeddingsToggleTitle()"
            [embeddingsToggleLabel]="docEmbeddingsToggleLabel()"
            [busy]="paperSearchBusy()"
            [timedOut]="paperSearchTimedOut()"
            [lastSearchedQuery]="lastSearchedQuerySig()"
            [total]="paperSearchTotal()"
            [hitsCount]="paperSearchHits().length"
            [truncated]="paperSearchTruncated()"
            [pagesMatched]="paperSearchPagesMatched()"
            [hasPdfPages]="hasPdfPages(sel)"
            [searchMode]="paperSearchMode()"
            [searchModeLabel]="docSearchModeLabel()"
            [usedEmbeddings]="lastSearchUsedEmbeddings()"
            [unindexed]="paperSearchUnindexed()"
            [isManuscript]="String(sel['kind'] ?? '') === 'manuscript'"
            [activeHitIdx]="activeSearchHitIdx()"
            [resultsOpen]="searchResultsOpen()"
            [displayHits]="displaySearchHits()"
            [formatLoc]="formatHitLocBound"
            [formatScore]="formatDocScoreBound"
            [hitScoreTitle]="docHitScoreTitleBound"
            [focusTick]="searchFocusTick()"
            (queryChange)="onPaperSearchInput($event, sel)"
            (submitSearch)="runPaperSearch(sel, true)"
            (toggleEmbeddings)="onToggleDocEmbeddings($event, sel)"
            (openSettings)="openEmbeddingSettings()"
            (stepHit)="stepSearchHit($event)"
            (toggleResults)="searchResultsOpen.set(!searchResultsOpen())"
            (clearSearch)="clearPaperSearch()"
            (closeSearch)="closePaperSearch()"
            (selectHit)="selectSearchHit($event, true)"
            (inputKeydown)="onPaperSearchKeydown($event, sel)"
          />
        }

        <lk-source-selection-bar
          [mode]="mode()"
          [selectionReady]="selectionReady()"
          [selectionPreview]="selectionPreview()"
          [armedColor]="armedColor()"
          [effectiveAutoMode]="effectiveAutoMode()"
          [crossPageHint]="crossPageHint()"
          (colorClick)="onBarColorClick(sel, $event)"
          (autoModeChange)="setAutoMode($event)"
          (discuss)="emitDiscuss()"
          (code)="emitCodeSelection()"
          (createClaim)="emitCreateClaim()"
          (addComment)="emitAddComment()"
          (checkCitation)="emitCheckCitation()"
          (copy)="copySelection()"
          (clearSelection)="clearWordSelection()"
        />

        @if (activeNoteAnn(); as ann) {
          <lk-annotation-note-popover
            [annotation]="ann"
            [pageRef]="ann['page'] ? formatRefPage(Number(ann['page'])) : ''"
            [mode]="mode()"
            [note]="annPopoverNote"
            [saving]="savingAnnPopover()"
            [confirmDelete]="confirmDeleteAnnId() === String(ann['id'])"
            [focusTick]="noteFocusTick()"
            (noteChange)="annPopoverNote = $event"
            (recolor)="recolorAnnotation(String(ann['id']), $event)"
            (close)="closeAnnNotePopover($event)"
            (primaryAction)="onAnnotationPrimaryAction(ann)"
            (approve)="approveAnnotation(String(ann['id']))"
            (requestDelete)="requestDeleteAnnotation(ann)"
            (confirmDeleteAction)="deleteAnnotation(String(ann['id']))"
            (cancelDelete)="confirmDeleteAnnId.set('')"
            (save)="saveAnnNotePopover()"
          />
        }

        @if (contentError()) {
          <div class="viewer-error-bar alert row between" role="alert">
            <span>{{ contentError() }}</span>
            <button type="button" class="sm" (click)="loadSourceContent(String(sel['id']))">Retry</button>
          </div>
        }

        @if (viewMode() === 'pdf' && hasPdfPages(sel)) {
          <div
            class="pdf-scroll"
            #pdfScrollContainer
            (scroll)="onPdfScroll()"
            (wheel)="onPdfWheel($event)"
            (pointerdown)="onUserPdfInteract()"
          >
            @if (pdfLayout() === 'scroll') {
              <div class="pdf-pages-stack">
                @for (pg of pdfPageNumbers(); track pg) {
                  <lk-source-page-stage
                    #pageStage
                    [attr.data-page]="pg"
                    [pageNum]="pg"
                    [zoom]="zoom()"
                    [fitWidthPx]="fitWidthPx()"
                    [imageUrl]="pageImageUrl(String(sel['id']), pg)"
                    [imageAlt]="'Page ' + pg + ' of ' + sel['title']"
                    [aspectRatioCss]="pageAspectRatioCss()"
                    [loaded]="isPageLoaded(pg)"
                    [imageLoaded]="isPageImageLoaded(pg)"
                    [imageFailed]="isPageImageFailed(pg)"
                    [showPageChip]="true"
                    [pageBadge]="formatBadge(pg)"
                    [armedCursor]="armedColor() !== null || effectiveAutoMode() === 'code'"
                    [searchRects]="searchRectsForPage(pg)"
                    [annotations]="annotationsForPage(pg)"
                    [activeNoteAnnId]="activeNoteAnnId()"
                    [highlightedAnnId]="highlightedAnnId()"
                    [selectedRects]="selectionPage() === pg ? selectedRects() : []"
                    (imageLoad)="onPageImageLoad(pg)"
                    (imageError)="onPageImageError(pg)"
                    (retryImage)="retryPageImage(pg)"
                    (svgMouseDown)="onSvgMouseDown($event, pg)"
                    (svgMouseMove)="onSvgMouseMove($event, pg)"
                    (svgMouseUp)="onSvgMouseUp()"
                    (svgDblClick)="onSvgDblClick($event, pg)"
                    (focusAnnotation)="focusAnnotation($event.ann, $event.event)"
                  />
                }
              </div>
            } @else {
              <lk-source-page-stage
                [attr.data-page]="page()"
                [pageNum]="page()"
                [zoom]="zoom()"
                [fitWidthPx]="fitWidthPx()"
                [imageUrl]="pageImageUrl(String(sel['id']), page())"
                [imageAlt]="'Page ' + page() + ' of ' + sel['title']"
                [aspectRatioCss]="pageAspectRatioCss()"
                [loaded]="true"
                [imageLoaded]="isPageImageLoaded(page())"
                [imageFailed]="isPageImageFailed(page())"
                [showPageChip]="false"
                [armedCursor]="armedColor() !== null || effectiveAutoMode() === 'code'"
                [searchRects]="searchRectsForPage(page())"
                [annotations]="annotationsForPage(page())"
                [activeNoteAnnId]="activeNoteAnnId()"
                [highlightedAnnId]="highlightedAnnId()"
                [selectedRects]="selectionPage() === page() ? selectedRects() : []"
                (imageLoad)="onPageImageLoad(page())"
                (imageError)="onPageImageError(page())"
                (retryImage)="retryPageImage(page())"
                (svgMouseDown)="onSvgMouseDown($event, page())"
                (svgMouseMove)="onSvgMouseMove($event, page())"
                (svgMouseUp)="onSvgMouseUp()"
                (svgDblClick)="onSvgDblClick($event, page())"
                (focusAnnotation)="focusAnnotation($event.ann, $event.event)"
              />
            }
          </div>
        } @else {
          <div
            class="text-scroll"
            #textScrollContainer
            (mouseup)="onTextMouseUp()"
            (scroll)="onTextScroll()"
            (wheel)="onUserTextInteract()"
            (pointerdown)="onUserTextInteract()"
          >
            <lk-source-text-view
              [lines]="displayLines()"
              [hasSpeakers]="hasSpeakers()"
              [contentError]="contentError()"
              [activeSearchLine]="activeSearchLine()"
              [focusedLine]="focusedLine()"
              [annotationsByLine]="annotationsByLine()"
              [codedLines]="codedLines()"
              [activeNoteAnnId]="activeNoteAnnId()"
              [highlightedAnnId]="highlightedAnnId()"
              [formatSeparator]="formatSeparatorBound"
              (retryLoad)="loadSourceContent(String(sel['id']))"
              (focusAnnotation)="focusAnnotation($event.ann, $event.event)"
              (codePillClick)="codePillClick.emit($event)"
            />
          </div>
        }
      </div>
    } @else {
      <div class="viewer-empty">
        <div class="empty">Select a document or attach material to view it here.</div>
      </div>
    }
  `,
  styles: [`
    :host { display: flex; flex-direction: column; height: 100%; min-height: 0; min-width: 0; position: relative; }
    .viewer-shell {
      position: relative;
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      overflow: hidden;
      background: var(--bg);
    }
    .viewer-empty { padding: 2rem; margin: auto; width: 100%; max-width: 480px; }
    .viewer-bar {
      flex: 0 0 auto;
      padding: 0.35rem 0.75rem;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      gap: 0.45rem;
      flex-wrap: wrap;
    }
    .viewer-controls { gap: 0.4rem; flex-wrap: wrap; }
    .viewer-right-actions { gap: 0.3rem; flex-wrap: nowrap; }
    .viewer-error-bar { margin: 0.4rem 0.75rem 0; flex: 0 0 auto; }
    .tb-group { display: inline-flex; align-items: center; gap: 0.2rem; }
    .page-num-in { width: 48px; min-height: 26px; padding: 0 0.35rem; text-align: center; font-size: 0.8rem; }
    .page-label-in { width: 68px; }
    .page-total { font-size: 0.78rem; }
    .zoom-in { width: 50px; min-height: 26px; padding: 0 0.25rem; text-align: right; font-size: 0.78rem; }
    .zoom-unit { font-size: 0.76rem; margin-right: 0.1rem; }
    .fit-btn { margin-left: 0.15rem; font-size: 0.76rem; }
    .active-btn { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }

    .pdf-scroll {
      flex: 1 1 auto;
      min-height: 0;
      min-width: 0;
      overflow: auto;
      scrollbar-gutter: stable;
      padding: 1rem;
      display: flex;
      flex-direction: column;
      align-items: safe center;
    }
    .pdf-pages-stack { display: flex; flex-direction: column; align-items: safe center; min-width: 0; gap: 1rem; padding-bottom: 2rem; }
    .text-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 1.25rem 1.5rem; }
  `],
})
export class SourceViewerComponent implements OnDestroy {
  private readonly api = inject(ApiService);
  private readonly annotationsSvc = inject(AnnotationsService, { optional: true }) ?? new AnnotationsService();
  private readonly events = inject(EventsService);
  readonly globalSearch = inject(GlobalSearchService);
  private readonly ws = inject(WorkspaceStateService);
  private readonly toast = inject(ToastService);

  readonly String = String;
  readonly Number = Number;
  readonly minZoom = MIN_PDF_ZOOM;
  readonly maxZoom = MAX_PDF_ZOOM;
  readonly docSearchShortcut = isMacPlatform() ? '⌘F' : 'Ctrl+F';
  readonly formatSeparatorBound = (pg: number): string => this.formatSeparator(pg);
  readonly formatHitLocBound = (hit: { page: number | null; line: number | null }): string =>
    hit.page !== null ? this.formatRefPage(hit.page) : (hit.line !== null ? `l. ${hit.line}` : '—');
  readonly formatDocScoreBound = (score: number): string => this.formatDocScore(score);
  readonly docHitScoreTitleBound = (hit: { score?: number | null; cosine?: number | null }): string =>
    this.docHitScoreTitle(hit as SourceSearchHit);

  readonly source = input<Record<string, unknown> | null>(null);
  readonly mode = input<ViewerMode>('paper');
  readonly jumpTarget = input<SourceJumpTarget | null>(null);
  readonly refreshTick = input<number>(0);
  readonly codedLines = input<Record<number, CodedLinePill[]>>({});
  readonly showAddPageToChat = input<boolean>(false);

  readonly annotationsChange = output<Record<string, unknown>[]>();
  readonly pageChange = output<number>();
  readonly discussSelection = output<SourceSelectionEvent>();
  readonly codeSelection = output<SourceSelectionEvent>();
  readonly codePillClick = output<CodedLinePill>();
  readonly createClaim = output<SourceSelectionEvent>();
  readonly addComment = output<SourceSelectionEvent>();
  readonly checkCitation = output<SourceSelectionEvent>();
  readonly annotationAction = output<Record<string, unknown>>();
  readonly addPageToChat = output<{ sourceId: string; page: number | null }>();

  readonly pdfScrollContainer = viewChild<ElementRef<HTMLElement>>('pdfScrollContainer');
  readonly pageStages = viewChildren('pageStage', { read: ElementRef<HTMLElement> });
  readonly textScrollContainer = viewChild<ElementRef<HTMLElement>>('textScrollContainer');
  readonly searchBar = viewChild(SourceSearchBarComponent);

  readonly rawText = signal('');
  readonly rawOrig = signal('');
  readonly sourceBlocks = signal<Record<string, unknown>[]>([]);
  readonly loadedSourceMeta = signal<Record<string, unknown> | null>(null);
  readonly annotations = signal<Record<string, unknown>[]>([]);
  readonly contentError = signal('');
  readonly focusedLine = signal<number | null>(null);
  readonly highlightedAnnId = signal('');
  readonly jumpQuote = signal<{ page: number; text: string } | null>(null);
  readonly crossPageHint = signal(false);

  readonly armedColor = signal<HlColor | null>(null);
  readonly autoMode = signal<AutoSelectMode>(readAutoModeDefault());
  readonly effectiveAutoMode = computed<AutoSelectMode>(() => {
    const m = this.autoMode();
    return m === 'code' && this.mode() !== 'paper' ? 'off' : m;
  });
  readonly selectionText = signal('');
  readonly selectionPage = signal<number | null>(null);
  readonly selectionLine = signal<number | null>(null);
  readonly selectionEndLine = signal<number | null>(null);
  readonly selectionSpeaker = signal('');
  readonly selectionReady = signal(false);
  readonly selectedRects = signal<number[][]>([]);

  readonly activeNoteAnnId = signal('');
  readonly confirmDeleteAnnId = signal('');
  private readonly annPopoverNoteSig = signal('');
  get annPopoverNote(): string {
    return this.annPopoverNoteSig();
  }
  set annPopoverNote(v: string) {
    this.annPopoverNoteSig.set(v);
  }
  readonly savingAnnPopover = signal(false);

  readonly noteFocusTick = signal(0);
  private readonly mediaVersionBump = signal(0);
  private loadedSourceId = '';
  private loadedSourceVersion = '';
  private readonly contentLoadedForId = signal('');
  private contentReqSeq = 0;
  private annRefreshSeq = 0;
  private releaseViewerReg: (() => void) | null = null;
  private readonly pendingLineJump = signal<number | null>(null);
  private readonly pendingQuoteJump = signal<{ sourceId: string; quote: string; pageHint: number | null } | null>(null);
  private dragging = false;
  private dragPage = 1;
  private dragStartIdx = -1;
  private dragEndIdx = -1;
  private dragStartClientX = 0;
  private dragStartClientY = 0;
  private dragMoved = false;
  private lastJumpSeq = -1;
  private destroyed = false;

  readonly viewport = new SourceViewerViewportController({
    api: this.api,
    isDestroyed: () => this.destroyed,
    getSource: () => this.source(),
    getEffectiveSource: () => this.effectiveSource(),
    getLoadedSourceId: () => this.loadedSourceId,
    getSourceContentVersion: () => this.sourceContentVersion(),
    hasPdfPages: (src) => this.hasPdfPages(src),
    getDisplayLines: () => this.displayLines(),
    getPdfScrollEl: () => this.pdfScrollContainer()?.nativeElement ?? null,
    getTextScrollEl: () => this.textScrollContainer()?.nativeElement ?? null,
    onCommitSearch: () => this.search.markCommitted(),
    clearWordSelection: () => this.clearWordSelection(),
    setFocusedLine: (ln) => this.focusedLine.set(ln),
    setPendingLineJump: (ln) => this.pendingLineJump.set(ln),
  });

  readonly search = new SourceViewerSearchController({
    api: this.api,
    globalSearch: this.globalSearch,
    ws: this.ws,
    toast: this.toast,
    isDestroyed: () => this.destroyed,
    getSource: () => this.source(),
    getLoadedSourceId: () => this.loadedSourceId,
    hasPdfPages: (src) => this.hasPdfPages(src),
    getViewMode: () => this.viewport.viewMode(),
    setViewMode: (vm) => this.viewport.viewMode.set(vm),
    getPdfLayout: () => this.viewport.pdfLayout(),
    getPage: () => this.viewport.page(),
    getFocusedLine: () => this.focusedLine(),
    setFocusedLine: (ln) => this.focusedLine.set(ln),
    setPendingLineJump: (ln) => this.pendingLineJump.set(ln),
    getDisplayLines: () => this.displayLines(),
    getPageWordsMap: () => this.viewport.pageWordsMap(),
    getPdfScrollEl: () => this.pdfScrollContainer()?.nativeElement ?? null,
    getTextScrollEl: () => this.textScrollContainer()?.nativeElement ?? null,
    focusSearchBar: () => {
      const bar = this.searchBar();
      if (!bar) return false;
      bar.focusInput();
      return true;
    },
    findQuoteYOnPage: (pg, q) => this.viewport.findQuoteYOnPage(pg, q),
    findQuoteLineInText: (q, hint) => this.findQuoteLineInText(q, hint),
    jumpToPage: (p, yFrac, q) => this.viewport.jumpToPage(p, yFrac, q),
    restoreOriginViewport: (origin) => this.viewport.restoreSearchOrigin(origin),
  });

  // Forwarded viewport & search signals (preserves full public & spec API)
  readonly viewMode = this.viewport.viewMode;
  readonly pdfLayout = this.viewport.pdfLayout;
  readonly page = this.viewport.page;
  readonly zoom = this.viewport.zoom;
  readonly autoFit = this.viewport.autoFit;
  readonly pdfContainerSize = this.viewport.pdfContainerSize;
  readonly loadedPages = this.viewport.loadedPages;
  readonly decodedPages = this.viewport.decodedPages;
  readonly failedPageImages = this.viewport.failedPageImages;
  readonly pageImageRetry = this.viewport.pageImageRetry;
  readonly pageAspectRatioCss = this.viewport.pageAspectRatioCss;
  readonly pageAspectRatios = this.viewport.pageAspectRatios;
  readonly fitWidthPx = this.viewport.fitWidthPx;
  readonly displayZoom = this.viewport.displayZoom;
  readonly pageWordsMap = this.viewport.pageWordsMap;
  readonly pageWordLinesMap = this.viewport.pageWordLinesMap;
  readonly pdfPageNumbers = this.viewport.pdfPageNumbers;

  readonly searchOpen = this.search.searchOpen;
  readonly searchResultsOpen = this.search.searchResultsOpen;
  readonly paperSearchQuery = this.search.paperSearchQuery;
  readonly lastSearchedQuerySig = this.search.lastSearchedQuerySig;
  readonly paperSearchBusy = this.search.paperSearchBusy;
  readonly paperSearchHits = this.search.paperSearchHits;
  readonly paperSearchTotal = this.search.paperSearchTotal;
  readonly paperSearchPagesMatched = this.search.paperSearchPagesMatched;
  readonly paperSearchTruncated = this.search.paperSearchTruncated;
  readonly paperSearchMode = this.search.paperSearchMode;
  readonly lastSearchUsedEmbeddings = this.search.lastSearchUsedEmbeddings;
  readonly paperSearchTimedOut = this.search.paperSearchTimedOut;
  readonly paperSearchUnindexed = this.search.paperSearchUnindexed;
  readonly activeSearchHitIdx = this.search.activeSearchHitIdx;
  readonly docEmbeddingsToggleLabel = this.search.docEmbeddingsToggleLabel;
  readonly docEmbeddingsToggleTitle = this.search.docEmbeddingsToggleTitle;
  readonly docSearchModeLabel = this.search.docSearchModeLabel;
  readonly displaySearchHits = this.search.displaySearchHits;
  readonly searchFocusTick = this.search.searchFocusTick;
  readonly activeSearchLine = this.search.activeSearchLine;
  readonly searchRectsByPage = this.search.searchRectsByPage;

  readonly effectiveSource = computed<Record<string, unknown> | null>(() => {
    const s = this.source();
    if (!s) return null;
    const loaded = this.loadedSourceMeta();
    if (loaded && String(loaded['id'] ?? '') === String(s['id'] ?? '')) {
      const sLabels = Array.isArray(s['page_labels']) ? s['page_labels'] : [];
      const sOffset = s['page_offset'] ?? null;
      const loadedOffset = loaded['page_offset'] ?? null;
      if (sOffset !== loadedOffset) return s;
      if (sLabels.length === 0 && Array.isArray(loaded['page_labels']) && loaded['page_labels'].length > 0) {
        return { ...s, page_labels: loaded['page_labels'], pdf_page_labels: loaded['pdf_page_labels'] };
      }
    }
    return s;
  });

  private extractContentVersion(src: Record<string, unknown> | null): string {
    if (!src) return '';
    const hashes = src['media_hashes'];
    if (hashes && typeof hashes === 'object' && !Array.isArray(hashes)) {
      const pdfHash = String((hashes as Record<string, unknown>)['source.pdf'] ?? '').trim();
      if (pdfHash) return pdfHash.slice(0, 16);
    }
    return String(src['updated_at'] ?? '').trim();
  }

  readonly sourceContentVersion = computed<string>(() => {
    const sel = this.source();
    const loaded = this.loadedSourceMeta();
    const loadedMatches = Boolean(loaded && sel && String(loaded['id'] ?? '') === String(sel['id'] ?? ''));
    const base =
      this.extractContentVersion(sel) ||
      (loadedMatches ? this.extractContentVersion(loaded) : '');
    const bump = this.mediaVersionBump();
    if (base && bump > 0) return `${base}-${bump}`;
    if (base) return base;
    return bump > 0 ? String(bump) : '';
  });

  readonly hasRefLabels = computed(() => hasReferencePageLabels(this.effectiveSource()));
  readonly currentPageInput = computed(() => formatPageInputValue(this.effectiveSource(), this.page()));

  formatRefPage(pg: number): string { return formatPageRef(this.effectiveSource(), pg); }
  formatBadge(pg: number): string { return formatPageBadge(this.effectiveSource(), pg); }
  formatSeparator(pg: number): string { return formatPageSeparator(this.effectiveSource(), pg); }

  readonly hasSpeakers = computed(() =>
    this.sourceBlocks().some((b) => Boolean(String(b['speaker'] ?? '').trim())),
  );

  readonly displayLines = computed<SourceTextLineRow[]>(() => {
    const src = this.effectiveSource();
    const loaded = this.loadedSourceMeta();
    const srcFigs = Array.isArray(src?.['figures']) ? (src!['figures'] as Record<string, unknown>[]) : [];
    const loadedFigs =
      loaded && src && String(loaded['id'] ?? '') === String(src['id'] ?? '') && Array.isArray(loaded['figures'])
        ? (loaded['figures'] as Record<string, unknown>[])
        : [];
    const figs = srcFigs.length > 0 ? srcFigs : loadedFigs;
    return parseSourceTextLines({
      orig: this.rawOrig(),
      md: this.rawText(),
      blocks: this.sourceBlocks(),
      figures: figs,
    });
  });

  readonly annotationsByLine = computed<Map<number, Record<string, unknown>[]>>(() =>
    mapAnnotationsByLine(this.displayLines(), this.sourceBlocks(), this.annotations()),
  );

  readonly selectionPreview = computed(() => {
    const t = this.selectionText().trim().replace(/\s+/g, ' ');
    return t.length > 52 ? `${t.slice(0, 52)}…` : t;
  });

  readonly activeNoteAnn = computed(() => {
    const id = this.activeNoteAnnId();
    if (!id) return null;
    return this.annotations().find((a) => String(a['id']) === id) ?? null;
  });

  readonly annotationsByPage = computed<Map<number, Record<string, unknown>[]>>(() => {
    const map = new Map<number, Record<string, unknown>[]>();
    for (const a of this.annotations()) {
      const pg = Number(a['page'] ?? 0);
      if (pg < 1) continue;
      let list = map.get(pg);
      if (!list) {
        list = [];
        map.set(pg, list);
      }
      list.push(a);
    }
    return map;
  });

  constructor() {
    effect(() => {
      const sel = this.source();
      const sid = String(sel?.['id'] ?? '');
      if (!sid) {
        ++this.annRefreshSeq;
        this.loadedSourceId = '';
        this.loadedSourceVersion = '';
        this.mediaVersionBump.set(0);
        this.contentLoadedForId.set('');
        this.pendingQuoteJump.set(null);
        this.loadedSourceMeta.set(null);
        this.rawText.set('');
        this.rawOrig.set('');
        this.sourceBlocks.set([]);
        this.annotations.set([]);
        this.annotationsChange.emit([]);
        return;
      }
      const nextVer = this.extractContentVersion(sel!);
      if (sid !== this.loadedSourceId) {
        this.flushPendingAnnNote(false);
        this.loadedSourceId = sid;
        this.loadedSourceVersion = nextVer;
        this.mediaVersionBump.set(0);
        this.contentLoadedForId.set('');
        this.pendingQuoteJump.set(null);
        this.loadedSourceMeta.set(null);
        this.rawText.set('');
        this.rawOrig.set('');
        this.sourceBlocks.set([]);
        this.annotations.set([]);
        this.contentError.set('');
        this.annotationsChange.emit([]);
        this.pendingLineJump.set(null);
        this.clearWordSelection();
        this.search.resetForSourceSwitch();
        this.activeNoteAnnId.set('');
        this.confirmDeleteAnnId.set('');
        this.highlightedAnnId.set('');
        this.focusedLine.set(null);
        this.jumpQuote.set(null);
        this.viewport.resetForNewSource(this.hasPdfPages(sel!), Number(sel!['pages'] ?? 1));
        void this.loadSourceContent(sid);
      } else if (nextVer && this.loadedSourceVersion && nextVer !== this.loadedSourceVersion) {
        this.loadedSourceVersion = nextVer;
        this.viewport.resetPdfCaches();
        this.clearWordSelection();
        const hasPdf = this.hasPdfPages(sel!);
        const maxPg = Math.max(1, Number(sel!['pages'] ?? 1));
        if (this.page() > maxPg) this.page.set(1);
        this.viewport.initLoadedPages(maxPg);
        if (!hasPdf && this.viewMode() === 'pdf') this.viewMode.set('text');
        void this.loadSourceContent(sid);
      } else if (!this.loadedSourceVersion && nextVer) {
        this.loadedSourceVersion = nextVer;
      }
    });

    let lastSeenRefreshTick = this.refreshTick();
    effect(() => {
      const tick = this.refreshTick();
      if (tick === lastSeenRefreshTick) return;
      lastSeenRefreshTick = tick;
      const sid = String(this.source()?.['id'] ?? '');
      if (tick > 0 && sid) {
        this.viewport.resetPdfCaches();
        this.mediaVersionBump.update((n) => n + 1);
        void this.loadSourceContent(sid);
      }
    });

    watchEventsTables(this.events, new Set(['annotations']), () => {
      const sid = String(this.source()?.['id'] ?? '');
      if (sid) void this.refreshAnnotationsOnly(sid);
    });

    let lastEmittedPageKey = '';
    effect(() => {
      const sel = this.source();
      const pg = this.page();
      if (!sel) return;
      const key = `${String(sel['id'] ?? '')}:${pg}`;
      if (key === lastEmittedPageKey) return;
      lastEmittedPageKey = key;
      this.pageChange.emit(pg);
    });

    effect(() => {
      const sel = this.source();
      const vm = this.viewMode();
      const layout = this.pdfLayout();
      const loaded = this.loadedPages();
      const pg = this.page();
      const ver = this.sourceContentVersion();
      if (!sel || vm !== 'pdf' || !this.hasPdfPages(sel)) return;
      const sid = String(sel['id']);
      const maxPg = Number(sel['pages'] ?? 0);
      if (layout === 'scroll') {
        for (const p of loaded) {
          if (p >= 1 && p <= maxPg) void this.viewport.ensurePageWords(sid, p, ver);
        }
      } else if (pg >= 1 && pg <= maxPg) {
        void this.viewport.ensurePageWords(sid, pg, ver);
      }
    });

    effect(() => {
      const sel = this.source();
      const vm = this.viewMode();
      const layout = this.pdfLayout();
      const container = this.pdfScrollContainer()?.nativeElement;
      const stages = this.pageStages();
      const total = Number(sel?.['pages'] ?? 0);
      if (sel && vm === 'pdf' && layout === 'scroll' && container && total > 0 && stages.length > 0) {
        this.viewport.setupScrollObserver(container, stages.map((s) => s.nativeElement));
      } else {
        this.viewport.disconnectScrollObserver();
      }
    });

    effect(() => {
      const hasSrc = Boolean(this.source());
      untracked(() => {
        if (hasSrc && !this.releaseViewerReg) {
          this.releaseViewerReg = this.globalSearch.registerViewer();
        } else if (!hasSrc && this.releaseViewerReg) {
          this.releaseViewerReg();
          this.releaseViewerReg = null;
        }
      });
    });

    effect(() => {
      const jt = this.jumpTarget();
      if (!jt || jt.seq === this.lastJumpSeq) return;
      const sel = this.source();
      if (!sel) return;
      const sid = String(sel['id'] ?? '');
      this.lastJumpSeq = jt.seq;
      this.search.markCommitted();
      this.highlightedAnnId.set(jt.annotationId ?? '');
      this.pendingQuoteJump.set(null);
      this.jumpQuote.set(jt.page && jt.quote ? { page: jt.page, text: jt.quote } : null);

      const hasPdf = this.hasPdfPages(sel);
      if (jt.page && hasPdf && this.viewMode() === 'pdf') {
        this.pendingLineJump.set(null);
        let yFrac: number | null = null;
        if (Array.isArray(jt.rects) && jt.rects.length > 0 && Array.isArray(jt.rects[0]) && jt.rects[0].length >= 4) {
          yFrac = Number(jt.rects[0][1]);
        } else if (typeof jt.y === 'number' && Number.isFinite(jt.y)) {
          yFrac = jt.y;
        } else if (jt.quote) {
          yFrac = this.viewport.findQuoteYOnPage(jt.page, jt.quote);
        }
        this.viewport.jumpToPage(jt.page, yFrac, jt.quote);
      } else if (jt.line && !(hasPdf && jt.page)) {
        this.viewMode.set('text');
        this.focusedLine.set(jt.line);
        this.pendingLineJump.set(jt.line);
      } else if (jt.quote) {
        if (this.contentLoadedForId() === sid && this.displayLines().length > 0) {
          this.applyQuoteJump(sel, jt.quote, jt.page ?? null);
        } else {
          this.pendingQuoteJump.set({ sourceId: sid, quote: jt.quote, pageHint: jt.page ?? null });
        }
      } else if (jt.page) {
        if (hasPdf && this.viewMode() === 'pdf') {
          this.pendingLineJump.set(null);
          this.viewport.jumpToPage(jt.page, null);
        } else {
          const targetRow = this.displayLines().find((r) => r.pageNo === jt.page);
          if (targetRow) {
            this.viewMode.set('text');
            this.focusedLine.set(targetRow.lineNo);
            this.pendingLineJump.set(targetRow.lineNo);
          } else if (hasPdf) {
            this.pendingLineJump.set(null);
            this.viewMode.set('pdf');
            this.viewport.jumpToPage(jt.page, null);
          }
        }
      }
    });

    effect(() => {
      const pj = this.pendingQuoteJump();
      const loadedId = this.contentLoadedForId();
      const sel = this.source();
      if (!pj || !sel || pj.sourceId !== loadedId) return;
      untracked(() => {
        this.pendingQuoteJump.set(null);
        this.applyQuoteJump(sel, pj.quote, pj.pageHint);
      });
    });

    effect(() => {
      const ln = this.pendingLineJump();
      const vm = this.viewMode();
      const lines = this.displayLines();
      if (ln !== null && vm === 'text' && lines.length > 0) {
        this.pendingLineJump.set(null);
        this.viewport.scheduleLineScroll(() => {
          requestAnimationFrame(() => this.viewport.scrollTextLineIntoView(ln));
        }, 0);
      }
    });

    effect(() => {
      const container = this.pdfScrollContainer()?.nativeElement ?? null;
      untracked(() => this.viewport.bindPdfResizeObserver(container));
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.releaseViewerReg?.();
    this.releaseViewerReg = null;
    this.flushPendingAnnNote(false);
    this.viewport.dispose();
    this.search.dispose();
  }

  private hasDirtyAnnNote(): { id: string; trimmed: string } | null {
    const annId = this.activeNoteAnnId();
    const ann = this.activeNoteAnn();
    if (!annId || !ann) return null;
    const trimmed = this.annPopoverNote.trim();
    return trimmed !== String(ann['note'] ?? '').trim() ? { id: annId, trimmed } : null;
  }

  private flushPendingAnnNote(reload = true): void {
    const dirty = this.hasDirtyAnnNote();
    if (dirty) void this.saveAnnotationNoteById(dirty.id, dirty.trimmed, reload);
  }

  @HostListener('window:keydown', ['$event'])
  onKeydown(ev: KeyboardEvent): void {
    if (!this.source()) return;
    if (ev.defaultPrevented) return;
    if (document.querySelector('[role="dialog"]:not(.ann-note-popover), [aria-modal="true"]')) return;
    if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'f') {
      ev.preventDefault();
      this.openPaperSearch();
      return;
    }
    if (ev.key === 'Escape') {
      if (this.activeNoteAnn()) {
        ev.preventDefault();
        this.closeAnnNotePopover(true);
        return;
      }
      if (this.searchOpen()) {
        ev.preventDefault();
        this.closePaperSearch(true);
        return;
      }
      if (this.effectiveAutoMode() === 'code') {
        ev.preventDefault();
        this.setAutoMode('off');
        return;
      }
      if (this.armedColor()) {
        ev.preventDefault();
        this.armedColor.set(null);
        return;
      }
      if (this.selectionReady()) {
        ev.preventDefault();
        this.clearWordSelection();
      }
    }
  }

  @HostListener('window:mousemove', ['$event'])
  onGlobalMouseMove(ev: MouseEvent): void {
    if (!this.dragging) return;
    const container = this.pdfScrollContainer()?.nativeElement;
    if (!container) return;
    const stage = container.querySelector<HTMLElement>(`.page-stage[data-page="${this.dragPage}"]`);
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const words = this.pageWordsMap()[this.dragPage] ?? [];
    if (words.length === 0) return;
    if (ev.clientY < rect.top) {
      this.dragMoved = true;
      this.crossPageHint.set(true);
      if (this.dragEndIdx !== 0) {
        this.dragEndIdx = 0;
        this.updateDragPreview(words);
      }
    } else if (ev.clientY > rect.bottom) {
      this.dragMoved = true;
      this.crossPageHint.set(true);
      const last = words.length - 1;
      if (this.dragEndIdx !== last) {
        this.dragEndIdx = last;
        this.updateDragPreview(words);
      }
    } else if (this.crossPageHint()) {
      this.crossPageHint.set(false);
    }
  }

  @HostListener('window:mouseup')
  onGlobalMouseUp(): void {
    if (this.dragging) this.finishWordDrag();
  }

  async loadSourceContent(sourceId: string): Promise<void> {
    const seq = ++this.contentReqSeq;
    ++this.annRefreshSeq;
    this.contentError.set('');
    try {
      const res = await this.api.client.GET('/api/sources/{ref}/text', {
        params: { path: { ref: sourceId } },
      });
      if (this.destroyed || this.loadedSourceId !== sourceId || seq !== this.contentReqSeq) return;
      if (res.error || !res.data) {
        const msg = extractError(res.error, 'Could not load source text');
        this.contentError.set(msg);
        this.pendingQuoteJump.set(null);
        this.toast.show(msg, 'error');
        return;
      }
      const d = res.data as Record<string, unknown>;
      if (d['source'] && typeof d['source'] === 'object') {
        this.loadedSourceMeta.set(d['source'] as Record<string, unknown>);
      }
      this.rawText.set(String(d['raw_md'] ?? ''));
      this.rawOrig.set(String(d['raw_orig'] ?? ''));
      this.sourceBlocks.set((d['blocks'] as Record<string, unknown>[] | undefined) ?? []);
      const anns = (d['annotations'] as Record<string, unknown>[]) ?? [];
      this.annotations.set(anns);
      this.annotationsChange.emit(anns);
      this.contentLoadedForId.set(sourceId);
    } catch (err) {
      if (!this.destroyed && this.loadedSourceId === sourceId && seq === this.contentReqSeq) {
        const msg = extractError(err, 'Could not load source text');
        this.contentError.set(msg);
        this.pendingQuoteJump.set(null);
        this.toast.show(msg, 'error');
      }
    }
  }

  hasPdfPages(src: Record<string, unknown>): boolean {
    return Number(src['pages'] ?? 0) > 0;
  }

  exportPdfUrl(sourceId: string): string {
    return `/api/sources/${encodeURIComponent(sourceId)}/pdf`;
  }

  exportPdfFilename(src: Record<string, unknown>): string {
    const base = String(src['slug'] || src['id'] || 'document').trim() || 'document';
    return base.toLowerCase().endsWith('.pdf') ? base : `${base}.pdf`;
  }

  pageImageUrl(sourceId: string, pg: number): string {
    const jq = this.jumpQuote();
    const retry = this.pageImageRetry()[pg] ?? 0;
    const ver = this.sourceContentVersion();
    const params = new URLSearchParams();
    if (jq?.page === pg) params.set('q', jq.text);
    if (ver) params.set('v', ver);
    if (retry > 0) params.set('r', String(retry));
    const qs = params.toString();
    return `/api/sources/${encodeURIComponent(sourceId)}/page/${pg}.png${qs ? `?${qs}` : ''}`;
  }

  // Forwarded viewport & search methods
  setViewMode(next: 'pdf' | 'text'): void { this.viewport.setViewMode(next); }
  setPdfLayout(layout: PdfLayout): void { this.viewport.setPdfLayout(layout); }
  stepPage(delta: number): void { this.viewport.stepPage(delta); }
  onPageInputChange(ev: Event): void { this.viewport.onPageInputChange(ev); }
  onPageInputEnter(ev: Event): void { this.viewport.onPageInputEnter(ev); }
  onPageInputEscape(ev: Event): void { this.viewport.onPageInputEscape(ev); }
  jumpToPage(p: number, yFrac: number | null = null, quote?: string): number { return this.viewport.jumpToPage(p, yFrac, quote); }
  onUserPdfInteract(): void { this.viewport.onUserPdfInteract(); }
  onUserTextInteract(): void { this.viewport.onUserTextInteract(); }
  isPageImageFailed(pg: number): boolean { return this.viewport.isPageImageFailed(pg); }
  onPageImageError(pg: number): void { this.viewport.onPageImageError(pg); }
  retryPageImage(pg: number): void { this.viewport.retryPageImage(pg); }
  onPdfWheel(ev: WheelEvent): void { this.viewport.onPdfWheel(ev); }
  onZoomInputChange(ev: Event): void { this.viewport.onZoomInputChange(ev); }
  onZoomInputEnter(ev: Event): void { this.viewport.onZoomInputEnter(ev); }
  onZoomInputEscape(ev: Event): void { this.viewport.onZoomInputEscape(ev); }
  setAutoFit(enabled: boolean): void { this.viewport.setAutoFit(enabled); }
  toggleAutoFit(): void { this.viewport.toggleAutoFit(); }
  setZoom(nextRaw: number): void { this.viewport.setZoom(nextRaw); }
  stepZoom(delta: number, step = PDF_ZOOM_STEP): void { this.viewport.stepZoom(delta, step); }
  isPageLoaded(pg: number): boolean { return this.viewport.isPageLoaded(pg); }
  isPageImageLoaded(pg: number): boolean { return this.viewport.isPageImageLoaded(pg); }
  onPageImageLoad(pg: number): void { this.viewport.onPageImageLoad(pg); }
  onPdfScroll(): void { this.viewport.onPdfScroll(); }
  onTextScroll(): void { this.viewport.onTextScroll(); }

  formatDocScore(score: number): string { return this.search.formatDocScore(score); }
  docHitScoreTitle(hit: SourceSearchHit): string { return this.search.docHitScoreTitle(hit); }
  togglePaperSearch(): void { this.search.togglePaperSearch(); }
  openPaperSearch(): void { this.search.openPaperSearch(); }
  closePaperSearch(restoreIfUncommitted = false): void { this.search.closePaperSearch(restoreIfUncommitted); }
  clearPaperSearch(): void { this.search.clearPaperSearch(); }
  canUseDocEmbeddings(sel: Record<string, unknown> | null): boolean { return this.search.canUseDocEmbeddings(sel); }
  onToggleDocEmbeddings(val: boolean, sel: Record<string, unknown>): void { this.search.onToggleDocEmbeddings(val, sel); }
  openEmbeddingSettings(): void { this.ws.openSettings(); }
  onPaperSearchInput(val: string, sel: Record<string, unknown>): void { this.search.onPaperSearchInput(val, sel); }
  onPaperSearchKeydown(ev: KeyboardEvent, sel: Record<string, unknown>): void { this.search.onPaperSearchKeydown(ev, sel); }
  runPaperSearch(sel: Record<string, unknown>, jumpToFirst: boolean): Promise<void> { return this.search.runPaperSearch(sel, jumpToFirst); }
  stepSearchHit(delta: number): void { this.search.stepSearchHit(delta); }
  selectSearchHit(idx: number, commit = false): void { this.search.selectSearchHit(idx, commit); }
  searchRectsForPage(pg: number): number[][] { return this.search.searchRectsForPage(pg); }

  private applyQuoteJump(sel: Record<string, unknown>, quote: string, pageHint: number | null): void {
    const match = findQuoteMatchInRows(this.displayLines(), quote, pageHint);
    const hasPdf = this.hasPdfPages(sel);
    if (match) {
      if (hasPdf && this.viewMode() === 'pdf' && match.pageNo) {
        this.pendingLineJump.set(null);
        this.jumpQuote.set({ page: match.pageNo, text: quote });
        const yFrac = this.viewport.findQuoteYOnPage(match.pageNo, quote);
        this.viewport.jumpToPage(match.pageNo, yFrac, quote);
        return;
      }
      this.viewMode.set('text');
      this.focusedLine.set(match.lineNo);
      this.pendingLineJump.set(match.lineNo);
      return;
    }
    if (pageHint) {
      if (hasPdf && this.viewMode() === 'pdf') {
        this.pendingLineJump.set(null);
        this.jumpQuote.set({ page: pageHint, text: quote });
        this.viewport.jumpToPage(pageHint, this.viewport.findQuoteYOnPage(pageHint, quote), quote);
        return;
      }
      const fallbackRow = this.displayLines().find((r) => r.pageNo === pageHint);
      if (fallbackRow) {
        this.viewMode.set('text');
        this.focusedLine.set(fallbackRow.lineNo);
        this.pendingLineJump.set(fallbackRow.lineNo);
        return;
      }
    }
    this.toast.show('Could not locate exact passage in this document', 'info');
  }

  private findQuoteLineInText(query: string, pageHint: number | null): number | null {
    const match = findQuoteMatchInRows(this.displayLines(), query, pageHint);
    if (match) return match.lineNo;
    if (pageHint) {
      const scoped = this.displayLines().find((r) => r.pageNo === pageHint);
      return scoped?.lineNo ?? null;
    }
    return null;
  }

  // ==================== SELECTION & ANNOTATIONS ====================
  toggleArmColor(c: HlColor): void {
    const next = this.armedColor() === c ? null : c;
    this.armedColor.set(next);
    if (next && this.autoMode() === 'code') {
      this.setAutoMode('off');
    }
  }

  onBarColorClick(sel: Record<string, unknown>, c: HlColor): void {
    if (this.selectionReady() && this.selectionText().trim()) {
      void this.createHighlightFromSelection(sel, c);
      return;
    }
    this.toggleArmColor(c);
  }

  setAutoMode(next: AutoSelectMode): void {
    const clamped: AutoSelectMode = next === 'code' && this.mode() !== 'paper' ? 'off' : next;
    this.autoMode.set(clamped);
    if (clamped === 'code') {
      this.armedColor.set(null);
    }
    persistAutoMode(clamped);
  }

  annotationsForPage(pg: number): Record<string, unknown>[] {
    return this.annotationsByPage().get(pg) ?? [];
  }

  onSvgMouseDown(ev: MouseEvent, pg: number): void {
    if (ev.button !== 0) return;
    (document.activeElement as HTMLElement | null)?.blur?.();
    const words = this.pageWordsMap()[pg] ?? [];
    if (words.length === 0) return;
    const pt = this.svgNormPoint(ev);
    if (!pt) return;
    const idx = findWordIndex(pt[0], pt[1], words, true);
    if (idx < 0) {
      this.clearWordSelection();
      return;
    }
    ev.preventDefault();
    this.dragging = true;
    this.dragPage = pg;
    this.dragStartIdx = idx;
    this.dragEndIdx = idx;
    this.dragStartClientX = ev.clientX;
    this.dragStartClientY = ev.clientY;
    this.dragMoved = false;
    this.crossPageHint.set(false);
    this.selectionPage.set(pg);
    this.selectionLine.set(null);
    this.selectionReady.set(false);
    this.page.set(pg);
  }

  onSvgMouseMove(ev: MouseEvent, pg: number): void {
    if (!this.dragging || pg !== this.dragPage) return;
    const words = this.pageWordsMap()[pg] ?? [];
    const pt = this.svgNormPoint(ev);
    if (!pt || words.length === 0) return;
    if (!this.dragMoved && Math.hypot(ev.clientX - this.dragStartClientX, ev.clientY - this.dragStartClientY) > 4) {
      this.dragMoved = true;
    }
    const idx = findWordIndex(pt[0], pt[1], words, false);
    if (idx >= 0 && (idx !== this.dragEndIdx || this.dragMoved)) {
      if (idx !== this.dragEndIdx) this.dragMoved = true;
      this.dragEndIdx = idx;
      if (this.dragMoved) this.updateDragPreview(words);
    }
  }

  onSvgMouseUp(): void {
    if (this.dragging) this.finishWordDrag();
  }

  private commitSelectionAction(browserSelection?: Selection | null): void {
    if (!this.selectionText().trim()) return;
    if (this.effectiveAutoMode() === 'code') {
      browserSelection?.removeAllRanges();
      this.emitCodeSelection();
      return;
    }
    const armed = this.armedColor();
    const sel = this.source();
    if (armed && sel) {
      browserSelection?.removeAllRanges();
      void this.createHighlightFromSelection(sel, armed);
    } else {
      this.selectionReady.set(true);
    }
  }

  onSvgDblClick(ev: MouseEvent, pg: number): void {
    const words = this.pageWordsMap()[pg] ?? [];
    if (words.length === 0) return;
    const pt = this.svgNormPoint(ev);
    if (!pt) return;
    const idx = findWordIndex(pt[0], pt[1], words, true);
    if (idx < 0) return;
    this.dragPage = pg;
    this.dragStartIdx = idx;
    this.dragEndIdx = idx;
    this.selectionPage.set(pg);
    this.selectionLine.set(null);
    this.updateDragPreview(words);
    this.commitSelectionAction();
  }

  private finishWordDrag(): void {
    this.dragging = false;
    this.crossPageHint.set(false);
    const words = this.pageWordsMap()[this.dragPage] ?? [];
    if (!this.dragMoved && this.dragStartIdx === this.dragEndIdx) {
      this.clearWordSelection();
      return;
    }
    if (this.dragStartIdx < 0 || this.dragEndIdx < 0 || words.length === 0) return;
    this.updateDragPreview(words);
    this.commitSelectionAction();
  }

  private updateDragPreview(words: WordBox[]): void {
    const lo = Math.min(this.dragStartIdx, this.dragEndIdx);
    const hi = Math.max(this.dragStartIdx, this.dragEndIdx);
    const slice = words.slice(lo, hi + 1);
    this.selectionText.set(joinWordSliceText(slice));
    this.selectedRects.set(mergeLineRects(slice));
    const lines = this.pageWordLinesMap()[this.dragPage];
    const lineArr = lines && lines.length === words.length ? lines : computeWordLinesFallback(words);
    this.selectionLine.set(lineArr[lo] ?? null);
    this.selectionEndLine.set(lineArr[hi] ?? null);
  }

  currentLineHint(): number | null {
    const selLine = this.selectionLine();
    if (selLine && selLine >= 1) return selLine;
    const focused = this.focusedLine();
    if (focused && focused >= 1) return focused;
    if (this.viewMode() === 'text') {
      const container = this.textScrollContainer()?.nativeElement;
      if (container) {
        const cTop = container.getBoundingClientRect().top + 24;
        const rows = container.querySelectorAll<HTMLElement>('.text-line[data-line]');
        for (let i = 0; i < rows.length; i++) {
          if (rows[i].getBoundingClientRect().bottom >= cTop) {
            const ln = Number(rows[i].dataset['line'] ?? 0);
            if (ln >= 1) return ln;
            break;
          }
        }
      }
    }
    return null;
  }

  resolveVisualLine(pageNum: number | null, rects?: number[][], text?: string): number | null {
    if (pageNum && pageNum >= 1) {
      const words = this.pageWordsMap()[pageNum];
      if (words && words.length > 0) {
        const resolved = resolveVisualLineInWords(words, this.pageWordLinesMap()[pageNum], rects, text);
        if (resolved !== null) return resolved;
      }
    }
    const rawText = (text ?? '').trim();
    if (!pageNum && rawText) {
      const m = findQuoteMatchInRows(this.displayLines(), rawText, pageNum);
      if (m) return m.lineNo;
    }
    return null;
  }

  private svgNormPoint(ev: MouseEvent): [number, number] | null {
    const target = ev.currentTarget as SVGSVGElement | null;
    if (!target) return null;
    const rect = target.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return [
      Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)),
      Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)),
    ];
  }

  onTextMouseUp(): void {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      if (this.selectionReady()) this.clearWordSelection();
      return;
    }
    const container = this.textScrollContainer()?.nativeElement;
    if (!container) return;
    const extracted = extractTextSelectionFromRange(selection.getRangeAt(0), container);
    if (extracted === 'ignore') return;
    if (!extracted) {
      this.clearWordSelection();
      return;
    }

    this.selectionPage.set(extracted.page);
    this.selectionLine.set(extracted.startLine);
    this.selectionEndLine.set(extracted.endLine);
    this.selectionSpeaker.set(extracted.speaker);
    this.selectionText.set(extracted.text);
    this.selectedRects.set([]);
    this.search.markCommitted();
    this.commitSelectionAction(selection);
  }

  clearWordSelection(): void {
    this.dragging = false;
    this.dragMoved = false;
    this.crossPageHint.set(false);
    this.dragStartIdx = -1;
    this.dragEndIdx = -1;
    this.selectionPage.set(null);
    this.selectionLine.set(null);
    this.selectionEndLine.set(null);
    this.selectionSpeaker.set('');
    this.selectionText.set('');
    this.selectionReady.set(false);
    this.selectedRects.set([]);
  }

  private buildSelectionPayload(): SourceSelectionEvent {
    const sel = this.source();
    const isPdf = Boolean(sel && this.hasPdfPages(sel));
    const pg = isPdf ? (this.selectionPage() ?? this.page()) : null;
    return {
      text: this.selectionText().trim(),
      page: pg,
      line: isPdf ? null : this.selectionLine(),
      visualLine: this.selectionLine(),
      endLine: isPdf ? null : this.selectionEndLine(),
      speaker: this.selectionSpeaker() || undefined,
      rects: this.selectedRects(),
    };
  }

  emitAddPageToChat(sel: Record<string, unknown>): void {
    const sid = String(sel['id'] ?? '');
    if (!sid) return;
    this.addPageToChat.emit({
      sourceId: sid,
      page: this.hasPdfPages(sel) ? this.page() : null,
    });
  }

  private emitSelectionAction(emitter: { emit(value: SourceSelectionEvent): void }): void {
    const payload = this.buildSelectionPayload();
    if (!payload.text) return;
    this.clearWordSelection();
    emitter.emit(payload);
  }

  emitDiscuss(): void { this.emitSelectionAction(this.discussSelection); }
  emitCodeSelection(): void { this.emitSelectionAction(this.codeSelection); }
  emitCreateClaim(): void { this.emitSelectionAction(this.createClaim); }
  emitAddComment(): void { this.emitSelectionAction(this.addComment); }
  emitCheckCitation(): void { this.emitSelectionAction(this.checkCitation); }

  async copySelection(): Promise<void> {
    const txt = this.selectionText().trim();
    if (!txt) return;
    await this.toast.copy(txt, 'Copied selection');
  }

  focusAnnotation(ann: Record<string, unknown>, ev: Event): void {
    ev.stopPropagation();
    this.search.markCommitted();
    this.openAnnNotePopover(ann);
  }

  openAnnNotePopover(ann: Record<string, unknown>): void {
    const nextId = String(ann['id']);
    const dirty = this.hasDirtyAnnNote();
    if (dirty && dirty.id !== nextId) {
      void this.saveAnnotationNoteById(dirty.id, dirty.trimmed);
    }
    this.activeNoteAnnId.set(nextId);
    this.confirmDeleteAnnId.set('');
    this.annPopoverNote = String(ann['note'] ?? '');
    this.noteFocusTick.update((n) => n + 1);
  }

  private async reloadIfSameSource(sourceIdAtStart: string): Promise<void> {
    if (this.destroyed || !sourceIdAtStart) return;
    const sel = this.source();
    if (sel && String(sel['id'] ?? '') === sourceIdAtStart) {
      await this.loadSourceContent(sourceIdAtStart);
    }
  }

  private async saveAnnotationNoteById(annId: string, note: string, reload = true): Promise<void> {
    const sourceIdAtStart = String(this.source()?.['id'] ?? '');
    const ok = await this.annotationsSvc.saveNote(annId, note, { errMsg: 'Could not save note' });
    if (!ok || !reload) return;
    await this.reloadIfSameSource(sourceIdAtStart);
  }

  async saveAnnNotePopover(): Promise<void> {
    const annId = this.activeNoteAnnId();
    if (!annId || this.savingAnnPopover()) return;
    const sourceIdAtStart = String(this.source()?.['id'] ?? '');
    this.savingAnnPopover.set(true);
    try {
      const ok = await this.annotationsSvc.saveNote(annId, this.annPopoverNote, { errMsg: 'Could not save note' });
      if (!ok) return;
      if (this.activeNoteAnnId() === annId) {
        this.activeNoteAnnId.set('');
        this.annPopoverNote = '';
      }
      await this.reloadIfSameSource(sourceIdAtStart);
    } finally {
      this.savingAnnPopover.set(false);
    }
  }

  closeAnnNotePopover(saveIfChanged: boolean): void {
    if (saveIfChanged && this.hasDirtyAnnNote()) {
      void this.saveAnnNotePopover();
      return;
    }
    this.activeNoteAnnId.set('');
    this.confirmDeleteAnnId.set('');
    this.annPopoverNote = '';
  }

  async createHighlightFromSelection(sel: Record<string, unknown>, color: HlColor): Promise<void> {
    const text = this.selectionText().trim();
    if (!text) return;
    const sourceId = String(sel['id']);
    const rects = this.selectedRects();
    const startLine = this.selectionLine();
    const endLine = this.selectionEndLine();
    const isPdf = this.hasPdfPages(sel);
    const targetPage = isPdf ? (this.selectionPage() ?? this.page()) : null;
    let section = '';
    if (startLine && !(isPdf && rects.length > 0)) {
      section = endLine && endLine > startLine ? `l.${startLine}-${endLine}` : `l.${startLine}`;
    }
    let blockId: string | null = null;
    if (!isPdf && startLine) {
      const blk = this.sourceBlocks().find((b) => {
        const ls = Number(b['line_start'] ?? 0);
        const le = Number(b['line_end'] ?? ls);
        return ls >= 1 && startLine >= ls && startLine <= Math.max(ls, le);
      });
      if (blk && blk['block_id']) blockId = String(blk['block_id']);
    }
    this.clearWordSelection();
    window.getSelection()?.removeAllRanges();
    try {
      const res = await this.api.client.POST('/api/sources/{ref}/annotations', {
        params: { path: { ref: sourceId } },
        body: { page: targetPage, rects, text, color, note: '', block_id: blockId, section },
      });
      if (this.destroyed) return;
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not save annotation'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      if (this.loadedSourceId !== sourceId) return;
      await this.loadSourceContent(sourceId);
      if (!this.destroyed && this.loadedSourceId === sourceId && this.effectiveAutoMode() === 'note' && created) {
        this.openAnnNotePopover(created);
      }
    } catch {
      if (!this.destroyed) this.toast.show('Could not save annotation', 'error');
    }
  }

  requestDeleteAnnotation(ann: Record<string, unknown>): void {
    const annId = String(ann['id']);
    const hasNote = Boolean(String(ann['note'] ?? '').trim() || this.annPopoverNote.trim());
    if (hasNote) {
      this.confirmDeleteAnnId.set(annId);
      return;
    }
    void this.deleteAnnotation(annId);
  }

  private async refreshAnnotationsOnly(sourceId: string): Promise<void> {
    const seq = ++this.annRefreshSeq;
    try {
      const res = await this.api.client.GET('/api/sources/{ref}/text', { params: { path: { ref: sourceId } } });
      if (this.destroyed || seq !== this.annRefreshSeq || String(this.source()?.['id'] ?? '') !== sourceId || res.error || !res.data) return;
      const d = res.data as Record<string, unknown>;
      const anns = (d['annotations'] as Record<string, unknown>[]) ?? [];
      this.annotations.set(anns);
      this.annotationsChange.emit(anns);
    } catch {
      // Ignore transient refresh errors
    }
  }

  async approveAnnotation(annId: string): Promise<void> {
    if (!annId || this.savingAnnPopover()) return;
    const sourceIdAtStart = String(this.source()?.['id'] ?? '');
    this.savingAnnPopover.set(true);
    try {
      const ok = await this.annotationsSvc.approve(annId);
      if (!ok || this.destroyed) return;
      this.toast.show('Annotation promoted to yours', 'success');
      await this.reloadIfSameSource(sourceIdAtStart);
    } finally {
      this.savingAnnPopover.set(false);
    }
  }

  async recolorAnnotation(annId: string, color: HlColor): Promise<void> {
    if (!annId || this.savingAnnPopover()) return;
    const sourceIdAtStart = String(this.source()?.['id'] ?? '');
    this.savingAnnPopover.set(true);
    try {
      const ok = await this.annotationsSvc.recolor(annId, color, { errMsg: 'Could not recolor annotation' });
      if (!ok) return;
      await this.reloadIfSameSource(sourceIdAtStart);
    } finally {
      this.savingAnnPopover.set(false);
    }
  }

  async deleteAnnotation(annId: string): Promise<void> {
    if (!annId || this.savingAnnPopover()) return;
    const sourceIdAtStart = String(this.source()?.['id'] ?? '');
    this.confirmDeleteAnnId.set('');
    this.savingAnnPopover.set(true);
    try {
      const ok = await this.annotationsSvc.remove(annId);
      if (!ok || this.destroyed) return;
      if (this.activeNoteAnnId() === annId) this.activeNoteAnnId.set('');
      await this.reloadIfSameSource(sourceIdAtStart);
    } finally {
      this.savingAnnPopover.set(false);
    }
  }

  onAnnotationPrimaryAction(ann: Record<string, unknown>): void {
    this.flushPendingAnnNote();
    this.activeNoteAnnId.set('');
    this.annPopoverNote = '';
    this.annotationAction.emit(ann);
  }
}

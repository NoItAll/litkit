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
import { AnnotationsService, HL_COLORS, type HlColor } from '../core/annotations.service';
import { ApiService } from '../core/api.service';
import { EventsService, watchEventsTables } from '../core/events.service';
import {
  GlobalSearchService,
  formatSearchModeLabel,
  formatSearchScoreTitle,
  formatSearchToggleLabel,
} from '../core/global-search.service';
import {
  formatPageBadge,
  formatPageInputValue,
  formatPageRef,
  formatPageSeparator,
  hasReferencePageLabels,
  resolvePageLabelInput,
} from '../core/page-labels';
import {
  type WordBox,
  computeWordLinesFallback,
  findPassageRectsInWords,
  findQueryRectsInWords,
  findQuoteMatchInRows,
  findQuoteYInWords,
  findWordIndex,
  joinWordSliceText,
  mergeLineRects,
  resolveVisualLineInWords,
} from '../core/pdf-word-geometry';
import { highlightSearchTerms } from '../core/search-highlight';
import { ToastService } from '../core/toast.service';
import { capitalize, extractError, isMacPlatform } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';
import { AnnotationNotePopoverComponent } from './annotation-note-popover.component';
import { SourcePageStageComponent } from './source-page-stage.component';
import { SourceSearchBarComponent } from './source-search-bar.component';
import { SourceTextViewComponent } from './source-text-view.component';

export type { HlColor } from '../core/annotations.service';
export { findQuoteMatchInRows } from '../core/pdf-word-geometry';
export type ViewerMode = 'paper' | 'grading';
export type AutoSelectMode = 'off' | 'note' | 'code';
type PdfLayout = 'scroll' | 'page';

export const MIN_PDF_ZOOM = 50;
export const MAX_PDF_ZOOM = 300;
export const DEFAULT_PDF_ZOOM = 100;
export const PDF_ZOOM_STEP = 10;
export const PDF_BASE_WIDTH_PX = 720;
export const MIN_PDF_FIT_WIDTH_PX = 200;
export const PDF_ZOOM_STORAGE_KEY = 'litkit-pdf-zoom';
export const PDF_AUTOFIT_STORAGE_KEY = 'litkit-pdf-autofit';

export function clampPdfZoom(raw: number): number {
  if (!Number.isFinite(raw)) return DEFAULT_PDF_ZOOM;
  return Math.max(MIN_PDF_ZOOM, Math.min(MAX_PDF_ZOOM, Math.round(raw)));
}

export function parsePageAspectRatio(css: string): number {
  const parts = String(css ?? '').split('/');
  if (parts.length === 2) {
    const w = Number(parts[0].trim());
    const h = Number(parts[1].trim());
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return w / h;
    }
  }
  return 8.5 / 11;
}

export function computeAutoFitWidthPx(opts: {
  containerWidth: number;
  containerHeight: number;
  layout: PdfLayout;
  aspectRatio: number;
  padX?: number;
  padY?: number;
}): number | null {
  const padX = Number.isFinite(opts.padX) ? Math.max(0, opts.padX!) : 32;
  const padY = Number.isFinite(opts.padY) ? Math.max(0, opts.padY!) : 32;
  const availW = opts.containerWidth - padX - 4;
  if (!Number.isFinite(availW) || availW <= 0) return null;
  if (opts.layout === 'page' && Number.isFinite(opts.containerHeight) && opts.containerHeight > 0) {
    const availH = opts.containerHeight - padY - 4;
    if (availH > 0) {
      const ratio = Number.isFinite(opts.aspectRatio) && opts.aspectRatio > 0 ? opts.aspectRatio : 8.5 / 11;
      const byHeight = availH * ratio;
      return Math.max(MIN_PDF_FIT_WIDTH_PX, Math.floor(Math.min(availW, byHeight)));
    }
  }
  return Math.max(MIN_PDF_FIT_WIDTH_PX, Math.floor(availW));
}

function readZoomDefault(): number {
  try {
    const saved = localStorage.getItem(PDF_ZOOM_STORAGE_KEY);
    if (!saved) return DEFAULT_PDF_ZOOM;
    const parsed = Number(saved);
    return Number.isFinite(parsed) ? clampPdfZoom(parsed) : DEFAULT_PDF_ZOOM;
  } catch {
    return DEFAULT_PDF_ZOOM;
  }
}

function readAutoFitDefault(): boolean {
  try {
    return localStorage.getItem(PDF_AUTOFIT_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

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

interface TranscriptLineRow {
  lineNo: number;
  text: string;
  speaker: string;
  isTurnStart: boolean;
  pageNo: number | null;
  isPageStart: boolean;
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

interface SourceSearchHit {
  index: number;
  page: number | null;
  line: number | null;
  snippet: string;
  match_start: number;
  match_end: number;
  score?: number | null;
  cosine?: number | null;
  section?: string;
  block_id?: string;
}

interface SearchOrigin {
  viewMode: 'pdf' | 'text';
  pdfLayout: PdfLayout;
  page: number;
  pdfScrollTop: number;
  pdfScrollLeft: number;
  textScrollTop: number;
  focusedLine: number | null;
}

const AUTO_NOTE_STORAGE_KEY = 'litkit-auto-note';
const AUTO_MODE_STORAGE_KEY = 'litkit-auto-mode';

function readAutoModeDefault(): AutoSelectMode {
  try {
    const saved = localStorage.getItem(AUTO_MODE_STORAGE_KEY);
    if (saved === 'off' || saved === 'note' || saved === 'code') return saved;
    return localStorage.getItem(AUTO_NOTE_STORAGE_KEY) === '0' ? 'off' : 'note';
  } catch {
    return 'note';
  }
}

@Component({
  selector: 'lk-source-viewer',
  standalone: true,
  imports: [
    FormsModule,
    AnnotationNotePopoverComponent,
    SourcePageStageComponent,
    SourceSearchBarComponent,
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

        <div
          class="selection-bar row between"
          [class.has-selection]="selectionReady()"
          role="toolbar"
          aria-label="Reading and text selection actions"
        >
          <div class="row hl-tools">
            <div class="row hl-dots" [class.hl-dots-muted]="effectiveAutoMode() === 'code'" role="group" aria-label="Arm annotation color">
              @for (c of hlColors; track c) {
                <button
                  type="button"
                  [class]="'hl-dot dot-' + c + (armedColor() === c ? ' armed' : '')"
                  [title]="selectionReady() ? 'Annotate selection ' + c : (armedColor() === c ? 'Disarm ' + c + ' annotation tool (Esc)' : 'Arm ' + c + ' annotation tool (turns off Auto-code)')"
                  [attr.aria-pressed]="!selectionReady() && armedColor() === c"
                  (click)="onBarColorClick(sel, c)"
                >
                  <span class="sr-only">{{ selectionReady() ? 'Annotate ' + c : c }}</span>
                </button>
              }
            </div>
            @if (!selectionReady()) {
              <span class="tools-sep" aria-hidden="true"></span>
              <div class="seg auto-mode-seg" role="radiogroup" aria-label="Mutually exclusive auto mode">
                <button
                  type="button"
                  role="radio"
                  [class.active]="effectiveAutoMode() === 'off'"
                  [attr.aria-checked]="effectiveAutoMode() === 'off'"
                  (click)="setAutoMode('off')"
                  title="Manual selection actions"
                >
                  Off
                </button>
                <button
                  type="button"
                  role="radio"
                  [class.active]="effectiveAutoMode() === 'note'"
                  [attr.aria-checked]="effectiveAutoMode() === 'note'"
                  (click)="setAutoMode('note')"
                  title="Open note popover after annotating (disjoint from Auto-code)"
                >
                  Auto-note
                </button>
                @if (mode() === 'paper') {
                  <button
                    type="button"
                    role="radio"
                    [class.active]="effectiveAutoMode() === 'code'"
                    [attr.aria-checked]="effectiveAutoMode() === 'code'"
                    (click)="setAutoMode('code')"
                    title="Drag text to code directly without annotating (disjoint from Auto-note and annotation colors)"
                  >
                    Auto-code
                  </button>
                }
              </div>
            }
          </div>

          @if (selectionReady()) {
            <div class="row sel-active-slot">
              <span class="sel-preview muted">“{{ selectionPreview() }}”</span>
              <div class="row sel-actions">
                <button
                  type="button"
                  class="sm primary"
                  (click)="emitDiscuss()"
                  title="Send this passage to Chat to discuss it"
                >
                  Discuss…
                </button>
                @if (mode() === 'paper') {
                  <button type="button" class="sm" (click)="emitCodeSelection()" title="Assign a codebook label to this passage">+ Code</button>
                  <button type="button" class="sm" (click)="emitCreateClaim()" title="Create a grounded claim backed by this verbatim passage">+ Claim</button>
                } @else {
                  <button
                    type="button"
                    class="sm"
                    (click)="emitAddComment()"
                    title="Add a review note for this passage (opens Review notes tab)"
                  >
                    + Review note
                  </button>
                  <button
                    type="button"
                    class="ghost sm"
                    (click)="emitCheckCitation()"
                    title="Match this passage against scanned citations or check it in Grading Chat"
                  >
                    Check citation
                  </button>
                }
                <button type="button" class="ghost sm" (click)="copySelection()">Copy</button>
                <button type="button" class="ghost sm" (click)="clearWordSelection()" aria-label="Clear selection">✕</button>
              </div>
            </div>
          } @else {
            <span class="sel-idle-hint muted">
              @if (crossPageHint()) {
                Selections stay on one page
              } @else if (effectiveAutoMode() === 'code') {
                Auto-code active — drag text to code directly (no annotation) · Esc to turn off
              } @else if (armedColor(); as ac) {
                {{ capitalize(ac) }} annotation tool armed{{ effectiveAutoMode() === 'note' ? ' (Auto-note)' : '' }} — drag text to annotate · Esc to disarm
              } @else {
                {{ mode() === 'grading' ? 'Select text to annotate, discuss, add a review note, or check a citation' : 'Select text to annotate, code, discuss, or create a claim' }}
              }
            </span>
          }
        </div>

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

    .hl-dots { gap: 0.28rem; transition: opacity 120ms ease; }
    .hl-dots-muted { opacity: 0.45; }
    .hl-dots-muted:hover { opacity: 0.9; }
    .tools-sep { width: 1px; height: 16px; background: var(--border-strong); margin: 0 0.15rem; }
    .auto-mode-seg button { font-size: 0.73rem; min-height: 24px; padding: 0.08rem 0.48rem; }
    .hl-dot {
      position: relative;
      width: 18px;
      height: 18px;
      min-height: 18px;
      padding: 0;
      border-radius: 50%;
      border: 1.5px solid var(--border-strong);
      cursor: pointer;
    }
    .hl-dot.armed { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--accent); border-color: var(--accent); }
    .dot-yellow { background: #ffd600; }
    .dot-green { background: #34c269; }
    .dot-red { background: #e85555; }
    .dot-blue { background: #4a8df0; }

    .selection-bar {
      flex: 0 0 40px;
      height: 40px;
      min-height: 40px;
      max-height: 40px;
      padding: 0 0.8rem;
      background: var(--surface-2);
      border-bottom: 1px solid var(--border);
      gap: 0.65rem;
      overflow: hidden;
      flex-wrap: nowrap;
      transition: background-color 120ms ease, border-color 120ms ease;
    }
    .selection-bar.has-selection { background: var(--surface); border-bottom-color: var(--accent); }
    .hl-tools { flex: 0 0 auto; gap: 0.3rem; flex-wrap: nowrap; }
    .sel-idle-hint {
      font-size: 0.79rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      text-align: right;
      min-width: 0;
    }
    .sel-active-slot { flex: 1 1 auto; min-width: 0; justify-content: flex-end; gap: 0.5rem; flex-wrap: nowrap; }
    .sel-preview {
      font-family: var(--font-read);
      font-size: 0.8rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
      max-width: 190px;
    }
    .sel-actions { gap: 0.25rem; flex: 0 0 auto; flex-wrap: nowrap; }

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
  readonly Math = Math;
  readonly minZoom = MIN_PDF_ZOOM;
  readonly maxZoom = MAX_PDF_ZOOM;
  readonly hlColors = HL_COLORS;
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
  private pdfResizeObserver: ResizeObserver | null = null;
  private anchorRafId: number | null = null;
  private resizeAnchor: { page: number; ratio: number } | null = null;
  private resizeAnchorTimer: ReturnType<typeof setTimeout> | null = null;
  readonly pageWordsMap = signal<Record<number, WordBox[]>>({});
  readonly pageWordLinesMap = signal<Record<number, number[]>>({});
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

  readonly docEmbeddingsToggleLabel = computed(() => formatSearchToggleLabel(this.ws.settings(), true));
  readonly docEmbeddingsToggleTitle = computed(() =>
    this.docEmbeddingsToggleLabel() === 'Embeddings only'
      ? 'Pure semantic embedding search across this document (100% embeddings, configured in Settings); off = exact text match'
      : 'Combines keyword matching and semantic embeddings across this document (weight configurable in Settings); off = exact text match',
  );
  readonly docSearchModeLabel = computed(() => formatSearchModeLabel(this.paperSearchMode()));

  formatDocScore(score: number): string {
    return Number.isFinite(score) ? score.toFixed(2) : String(score);
  }

  docHitScoreTitle(hit: SourceSearchHit): string {
    return formatSearchScoreTitle(hit.score, this.paperSearchMode(), hit.cosine);
  }

  readonly displaySearchHits = computed(() => {
    const q = this.lastSearchedQuerySig() || this.paperSearchQuery();
    return this.paperSearchHits().map((hit) => ({
      hit,
      segments: hit.match_end > hit.match_start ? [] : highlightSearchTerms(hit.snippet, q),
    }));
  });

  readonly searchFocusTick = signal(0);
  readonly noteFocusTick = signal(0);
  private readonly mediaVersionBump = signal(0);
  private loadedSourceId = '';
  private loadedSourceVersion = '';
  private readonly contentLoadedForId = signal('');
  private contentReqSeq = 0;
  private annRefreshSeq = 0;
  private releaseViewerReg: (() => void) | null = null;
  private searchReqSeq = 0;
  private lastSearchedQuery = '';
  private searchHitVisited = false;
  private searchOrigin: SearchOrigin | null = null;
  private searchMovedViewport = false;
  private searchCommitted = false;
  private wordsRequested = new Set<string>();
  private scrollObserver: IntersectionObserver | null = null;
  private scrollSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private jumpTimer: ReturnType<typeof setTimeout> | null = null;
  private suppressScrollSyncUntil = 0;
  private readonly pendingLineJump = signal<number | null>(null);
  private readonly pendingQuoteJump = signal<{ sourceId: string; quote: string; pageHint: number | null } | null>(null);
  private pendingScrollTarget: { page: number; yFrac: number | null; quote?: string; expiresAt: number } | null = null;
  private dragging = false;
  private dragPage = 1;
  private dragStartIdx = -1;
  private dragEndIdx = -1;
  private dragStartClientX = 0;
  private dragStartClientY = 0;
  private dragMoved = false;
  private lastJumpSeq = -1;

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

  formatRefPage(pg: number): string {
    return formatPageRef(this.effectiveSource(), pg);
  }

  formatBadge(pg: number): string {
    return formatPageBadge(this.effectiveSource(), pg);
  }

  formatSeparator(pg: number): string {
    return formatPageSeparator(this.effectiveSource(), pg);
  }

  readonly pdfPageNumbers = computed(() => {
    const total = Math.max(0, Number(this.source()?.['pages'] ?? 0));
    return Array.from({ length: total }, (_, i) => i + 1);
  });

  readonly hasSpeakers = computed(() =>
    this.sourceBlocks().some((b) => Boolean(String(b['speaker'] ?? '').trim())),
  );

  readonly displayLines = computed<TranscriptLineRow[]>(() => {
    const orig = this.rawOrig();
    const blocks = this.sourceBlocks();
    const speakerByLine = new Map<number, { speaker: string; isStart: boolean }>();
    for (const b of blocks) {
      const sp = String(b['speaker'] ?? '').trim();
      const ls = Number(b['line_start'] ?? 0);
      const le = Number(b['line_end'] ?? ls);
      if (sp && ls >= 1) {
        for (let ln = ls; ln <= Math.max(ls, le); ln++) {
          speakerByLine.set(ln, { speaker: sp, isStart: ln === ls });
        }
      }
    }
    if (orig) {
      const lines = orig.split(/\r\n|\r|\n/);
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      return lines.map((text, idx) => {
        const lineNo = idx + 1;
        const info = speakerByLine.get(lineNo);
        return {
          lineNo,
          text,
          speaker: info?.speaker ?? '',
          isTurnStart: Boolean(info?.isStart),
          pageNo: null,
          isPageStart: false,
        };
      });
    }
    const md = this.rawText();
    if (!md) return [];
    const out: TranscriptLineRow[] = [];
    const hasLineMarkers = /^<!--\s*line\s+\d+\s*-->$/im.test(md);
    let currentPage: number | null = null;
    let nextIsPageStart = false;
    let lineNo = 0;
    let pendingLineNo: number | null = null;
    for (const rawLine of md.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      const pageMatch = trimmed.match(/^<!--\s*page\s+(\d+)\s*-->$/i);
      if (pageMatch) {
        currentPage = Number(pageMatch[1]);
        nextIsPageStart = true;
        continue;
      }
      const lineMatch = trimmed.match(/^<!--\s*line\s+(\d+)\s*-->$/i);
      if (lineMatch) {
        pendingLineNo = Number(lineMatch[1]);
        continue;
      }
      if (hasLineMarkers && pendingLineNo === null && trimmed === '') {
        continue;
      }
      const candidate = pendingLineNo ?? (lineNo + 1);
      const rowLineNo = candidate > lineNo ? candidate : lineNo + 1;
      lineNo = rowLineNo;
      pendingLineNo = null;
      const info = speakerByLine.get(rowLineNo);
      out.push({
        lineNo: rowLineNo,
        text: rawLine,
        speaker: info?.speaker ?? '',
        isTurnStart: Boolean(info?.isStart),
        pageNo: currentPage,
        isPageStart: nextIsPageStart,
      });
      nextIsPageStart = false;
    }
    return out;
  });

  readonly annotationsByLine = computed<Map<number, Record<string, unknown>[]>>(() => {
    const map = new Map<number, Record<string, unknown>[]>();
    const lines = this.displayLines();
    if (lines.length === 0) return map;
    const blocksById = new Map<string, Record<string, unknown>>();
    for (const b of this.sourceBlocks()) {
      const bid = String(b['block_id'] ?? '');
      if (bid) blocksById.set(bid, b);
    }
    const maxLineNo = lines.reduce((acc, r) => (r.lineNo > acc ? r.lineNo : acc), 0);
    const addToRange = (start: number, end: number, ann: Record<string, unknown>) => {
      const lo = Math.max(1, start);
      const hi = Math.min(maxLineNo, Math.max(lo, end));
      for (let ln = lo; ln <= hi; ln++) {
        let list = map.get(ln);
        if (!list) {
          list = [];
          map.set(ln, list);
        }
        list.push(ann);
      }
    };
    const rangeMatchesPage = (start: number, end: number, pageNo: number): boolean => {
      const hi = Math.max(start, end);
      let matched = false;
      for (const r of lines) {
        if (r.lineNo >= start && r.lineNo <= hi) {
          if (r.pageNo !== pageNo) return false;
          matched = true;
        }
      }
      return matched;
    };
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    for (const a of this.annotations()) {
      const annPage = Number(a['page'] ?? 0);
      const hasRects = Array.isArray(a['rects']) && a['rects'].length > 0;
      const sec = String(a['section'] ?? '').trim();
      const secMatch = sec.match(/^l\.(\d+)(?:[-–](\d+))?$/);
      if (secMatch) {
        const secStart = Number(secMatch[1]);
        const secEnd = secMatch[2] ? Number(secMatch[2]) : secStart;
        const canUseSec = !(annPage >= 1) || (!hasRects && rangeMatchesPage(secStart, secEnd, annPage));
        if (canUseSec) {
          addToRange(secStart, secEnd, a);
          continue;
        }
      }
      const bid = String(a['block_id'] ?? '').trim();
      if (bid && blocksById.has(bid)) {
        const blk = blocksById.get(bid)!;
        const ls = Number(blk['line_start'] ?? 0);
        const le = Number(blk['line_end'] ?? ls);
        if (ls >= 1) {
          addToRange(ls, le, a);
          continue;
        }
      }
      const needle = norm(String(a['text'] ?? ''));
      if (!needle) continue;
      const scoped = annPage >= 1 ? lines.filter((r) => r.pageNo === annPage) : lines;
      const searchRows = scoped.length > 0 ? scoped : lines;
      const shortNeedle = needle.length > 48 ? needle.slice(0, 48).trim() : needle;
      const matchedLines: number[] = [];
      for (const r of searchRows) {
        const lnNorm = norm(r.text);
        if (!lnNorm) continue;
        if (lnNorm.includes(shortNeedle) || (lnNorm.length >= 16 && needle.includes(lnNorm))) {
          matchedLines.push(r.lineNo);
        }
      }
      if (matchedLines.length > 0) {
        addToRange(matchedLines[0], matchedLines[matchedLines.length - 1], a);
      }
    }
    return map;
  });

  annotationsForLine(lineNo: number): Record<string, unknown>[] {
    return this.annotationsByLine().get(lineNo) ?? [];
  }

  isLineAnnFocused(anns: Record<string, unknown>[]): boolean {
    const active = this.activeNoteAnnId();
    const hi = this.highlightedAnnId();
    if (!active && !hi) return false;
    return anns.some((a) => String(a['id']) === active || String(a['id']) === hi);
  }

  pillsForLine(lineNo: number): CodedLinePill[] {
    return this.codedLines()[lineNo] ?? [];
  }

  readonly selectionPreview = computed(() => {
    const t = this.selectionText().trim().replace(/\s+/g, ' ');
    return t.length > 52 ? `${t.slice(0, 52)}…` : t;
  });

  readonly activeNoteAnn = computed(() => {
    const id = this.activeNoteAnnId();
    if (!id) return null;
    return this.annotations().find((a) => String(a['id']) === id) ?? null;
  });

  readonly activeSearchLine = computed<number | null>(() => {
    const hits = this.paperSearchHits();
    const hit = hits[this.activeSearchHitIdx()];
    return hit && hit.line !== null ? hit.line : null;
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

  readonly searchRectsByPage = computed<Map<number, number[][]>>(() => {
    const map = new Map<number, number[][]>();
    const hits = this.paperSearchHits();
    if (hits.length === 0) return map;
    const wordsMap = this.pageWordsMap();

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
        this.flushPendingAnnNote();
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
        this.pendingScrollTarget = null;
        this.suppressScrollSyncUntil = 0;
        this.wordsRequested.clear();
        this.pageWordsMap.set({});
        this.pageWordLinesMap.set({});
        this.pageAspectRatioCss.set('8.5 / 11');
        this.pageAspectRatios.set({});
        this.clearWordSelection();
        this.searchOpen.set(false);
        this.searchOrigin = null;
        this.searchMovedViewport = false;
        this.searchCommitted = false;
        this.clearPaperSearch();
        this.activeNoteAnnId.set('');
        this.confirmDeleteAnnId.set('');
        this.highlightedAnnId.set('');
        this.focusedLine.set(null);
        this.jumpQuote.set(null);
        const hasPdf = this.hasPdfPages(sel!);
        this.viewMode.set(hasPdf ? 'pdf' : 'text');
        this.page.set(1);
        const maxPg = Math.max(1, Number(sel!['pages'] ?? 1));
        const initPages = new Set<number>();
        for (let p = 1; p <= Math.min(3, maxPg); p++) initPages.add(p);
        this.loadedPages.set(initPages);
        this.decodedPages.set(new Set());
        this.failedPageImages.set(new Set());
        this.pageImageRetry.set({});
        void this.loadSourceContent(sid);
      } else if (nextVer && this.loadedSourceVersion && nextVer !== this.loadedSourceVersion) {
        this.loadedSourceVersion = nextVer;
        this.wordsRequested.clear();
        this.pageWordsMap.set({});
        this.pageWordLinesMap.set({});
        this.decodedPages.set(new Set());
        this.failedPageImages.set(new Set());
        this.pageImageRetry.set({});
        this.pageAspectRatioCss.set('8.5 / 11');
        this.pageAspectRatios.set({});
        this.clearWordSelection();
        const hasPdf = this.hasPdfPages(sel!);
        const maxPg = Math.max(1, Number(sel!['pages'] ?? 1));
        if (this.page() > maxPg) this.page.set(1);
        const initPages = new Set<number>();
        for (let p = 1; p <= Math.min(3, maxPg); p++) initPages.add(p);
        this.loadedPages.set(initPages);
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
        this.wordsRequested.clear();
        this.pageWordsMap.set({});
        this.pageWordLinesMap.set({});
        this.decodedPages.set(new Set());
        this.failedPageImages.set(new Set());
        this.pageImageRetry.set({});
        this.pageAspectRatioCss.set('8.5 / 11');
        this.pageAspectRatios.set({});
        this.mediaVersionBump.update((n) => n + 1);
        void this.loadSourceContent(sid);
      }
    });

    watchEventsTables(this.events, new Set(['annotations']), () => {
      const sid = String(this.source()?.['id'] ?? '');
      if (sid) void this.refreshAnnotationsOnly(sid);
    });

    effect(() => {
      const sel = this.source();
      const vm = this.viewMode();
      const layout = this.pdfLayout();
      const loaded = this.loadedPages();
      const pg = this.page();
      const ver = this.sourceContentVersion();
      this.pageChange.emit(pg);
      if (!sel || vm !== 'pdf' || !this.hasPdfPages(sel)) return;
      const sid = String(sel['id']);
      const maxPg = Number(sel['pages'] ?? 0);
      if (layout === 'scroll') {
        for (const p of loaded) {
          if (p >= 1 && p <= maxPg) void this.ensurePageWords(sid, p, ver);
        }
      } else if (pg >= 1 && pg <= maxPg) {
        void this.ensurePageWords(sid, pg, ver);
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
        this.setupScrollObserver(
          container,
          stages.map((s) => s.nativeElement),
        );
      } else {
        this.disconnectScrollObserver();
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
      if (this.searchOpen()) this.searchCommitted = true;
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
          yFrac = this.findQuoteYOnPage(jt.page, jt.quote);
        }
        this.jumpToPage(jt.page, yFrac, jt.quote);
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
          this.jumpToPage(jt.page, null);
        } else {
          const targetRow = this.displayLines().find((r) => r.pageNo === jt.page);
          if (targetRow) {
            this.viewMode.set('text');
            this.focusedLine.set(targetRow.lineNo);
            this.pendingLineJump.set(targetRow.lineNo);
          } else if (hasPdf) {
            this.pendingLineJump.set(null);
            this.viewMode.set('pdf');
            this.jumpToPage(jt.page, null);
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
        this.scheduleJump(() => {
          requestAnimationFrame(() => this.scrollTextLineIntoView(ln));
        }, 0);
      }
    });

    effect(() => {
      const container = this.pdfScrollContainer()?.nativeElement ?? null;
      untracked(() => this.bindPdfResizeObserver(container));
    });
  }

  ngOnDestroy(): void {
    this.releaseViewerReg?.();
    this.releaseViewerReg = null;
    this.flushPendingAnnNote();
    this.disconnectScrollObserver();
    this.disconnectPdfResizeObserver();
    if (this.anchorRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.anchorRafId);
      this.anchorRafId = null;
    }
    if (this.resizeAnchorTimer) clearTimeout(this.resizeAnchorTimer);
    if (this.scrollSyncTimer) clearTimeout(this.scrollSyncTimer);
    if (this.searchTimer) clearTimeout(this.searchTimer);
    if (this.jumpTimer) clearTimeout(this.jumpTimer);
  }

  private disconnectPdfResizeObserver(): void {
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

  private bindPdfResizeObserver(el: HTMLElement | null): void {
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

  private flushPendingAnnNote(): void {
    const annId = this.activeNoteAnnId();
    const ann = this.activeNoteAnn();
    if (annId && ann) {
      const trimmed = this.annPopoverNote.trim();
      if (trimmed !== String(ann['note'] ?? '').trim()) {
        void this.saveAnnotationNoteById(annId, trimmed);
      }
    }
  }

  private scheduleJump(fn: () => void, delayMs: number): void {
    if (this.jumpTimer) clearTimeout(this.jumpTimer);
    this.jumpTimer = setTimeout(() => {
      this.jumpTimer = null;
      fn();
    }, delayMs);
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
      if (this.loadedSourceId !== sourceId || seq !== this.contentReqSeq) return;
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
      if (this.loadedSourceId === sourceId && seq === this.contentReqSeq) {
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

  setViewMode(next: 'pdf' | 'text'): void {
    if (this.viewMode() === next) return;
    if (this.searchOpen()) this.searchCommitted = true;
    const curPage = this.page();
    this.clearWordSelection();
    this.viewMode.set(next);
    if (next === 'text') {
      const targetRow = this.displayLines().find((r) => r.pageNo === curPage);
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
    if (this.searchOpen()) this.searchCommitted = true;
    this.pdfLayout.set(layout);
    const cur = this.page();
    this.ensurePagesLoaded(cur);
    if (layout === 'scroll') {
      this.pendingScrollTarget = { page: cur, yFrac: null, expiresAt: Date.now() + 2500 };
      this.suppressScrollSync(300);
      this.scheduleJump(() => this.scrollPageToPosition(cur, null, 'auto'), 40);
    }
  }

  stepPage(delta: number): void {
    if (this.searchOpen()) this.searchCommitted = true;
    const max = Math.max(1, Number(this.source()?.['pages'] ?? 1));
    this.jumpToPage(Math.max(1, Math.min(max, this.page() + delta)));
  }

  private skipNextPageChange = false;

  private commitPageInput(el: HTMLInputElement): void {
    if (this.searchOpen()) this.searchCommitted = true;
    const src = this.effectiveSource();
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
    el.value = formatPageInputValue(this.effectiveSource(), this.page());
    el.blur();
    queueMicrotask(() => { this.skipNextPageChange = false; });
  }

  jumpToPage(p: number, yFrac: number | null = null, quote?: string): number {
    const max = Math.max(1, Number(this.source()?.['pages'] ?? 1));
    const clamped = Math.max(1, Math.min(max, Number.isFinite(p) ? Math.floor(p) : 1));
    this.page.set(clamped);
    this.ensurePagesLoaded(clamped);
    this.clearWordSelection();
    this.pendingScrollTarget = {
      page: clamped,
      yFrac: yFrac !== null && Number.isFinite(yFrac) ? Math.max(0, Math.min(1, yFrac)) : null,
      quote,
      expiresAt: Date.now() + 2500,
    };
    if (this.pdfLayout() === 'scroll') {
      this.suppressScrollSync(450);
      this.scheduleJump(() => {
        const target = this.pendingScrollTarget;
        const resolvedY = target && target.page === clamped ? target.yFrac : yFrac;
        this.scrollPageToPosition(clamped, resolvedY, 'smooth');
      }, 20);
    }
    return clamped;
  }

  onUserPdfInteract(): void {
    this.pendingScrollTarget = null;
    if (this.searchOpen()) this.searchCommitted = true;
  }

  onUserTextInteract(): void {
    if (this.searchOpen()) this.searchCommitted = true;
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

  private skipNextZoomChange = false;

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
    const container = this.pdfScrollContainer()?.nativeElement;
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
      const c = this.pdfScrollContainer()?.nativeElement;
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
    const el = this.pdfScrollContainer()?.nativeElement;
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
    if (this.searchOpen()) this.searchCommitted = true;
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
    if (delta < 0 && cur <= this.minZoom) return;
    if (delta > 0 && cur >= this.maxZoom) return;
    this.setZoom(cur + delta * step);
  }

  private suppressScrollSync(durationMs: number): void {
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
    if (pending && Date.now() < pending.expiresAt && pg <= pending.page && this.pdfLayout() === 'scroll') {
      requestAnimationFrame(() => {
        if (this.pendingScrollTarget === pending && Date.now() < pending.expiresAt) {
          this.scrollPageToPosition(pending.page, pending.yFrac, 'auto');
        }
      });
    }
  }

  private ensurePagesLoaded(centerPage: number): void {
    const max = Math.max(1, Number(this.source()?.['pages'] ?? 1));
    this.loadedPages.update((prev) => {
      const next = new Set(prev);
      for (let p = Math.max(1, centerPage - 1); p <= Math.min(max, centerPage + 2); p++) {
        next.add(p);
      }
      return next.size === prev.size ? prev : next;
    });
  }

  private async ensurePageWords(sourceId: string, pageNum: number, ver = this.sourceContentVersion()): Promise<void> {
    const key = `${sourceId}:${ver}:${pageNum}`;
    if (this.wordsRequested.has(key)) return;
    this.wordsRequested.add(key);
    try {
      const qs = ver ? `?v=${encodeURIComponent(ver)}` : '';
      const d = await this.api.rawRequest<Record<string, unknown>>(
        'GET',
        `/api/sources/${encodeURIComponent(sourceId)}/words/${pageNum}${qs}`,
      );
      if (this.loadedSourceId !== sourceId || this.sourceContentVersion() !== ver) {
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

  private findQuoteYOnPage(pg: number, quote: string): number | null {
    const words = this.pageWordsMap()[pg];
    return words ? findQuoteYInWords(words, quote) : null;
  }

  private applyQuoteJump(sel: Record<string, unknown>, quote: string, pageHint: number | null): void {
    const match = findQuoteMatchInRows(this.displayLines(), quote, pageHint);
    const hasPdf = this.hasPdfPages(sel);
    if (match) {
      if (hasPdf && this.viewMode() === 'pdf' && match.pageNo) {
        this.pendingLineJump.set(null);
        this.jumpQuote.set({ page: match.pageNo, text: quote });
        const yFrac = this.findQuoteYOnPage(match.pageNo, quote);
        this.jumpToPage(match.pageNo, yFrac, quote);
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
        this.jumpToPage(pageHint, this.findQuoteYOnPage(pageHint, quote), quote);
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

  private disconnectScrollObserver(): void {
    this.scrollObserver?.disconnect();
    this.scrollObserver = null;
  }

  private setupScrollObserver(container: HTMLElement, stages: HTMLElement[]): void {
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
          const max = Math.max(1, Number(this.source()?.['pages'] ?? 1));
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
      const container = this.pdfScrollContainer()?.nativeElement;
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

  private scrollPageToPosition(pg: number, yFrac: number | null, behavior: ScrollBehavior = 'smooth'): void {
    this.suppressScrollSync(behavior === 'smooth' ? 450 : 200);
    const container = this.pdfScrollContainer()?.nativeElement;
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
      // Keep at least 35% of the target page image in viewport when jumping near the bottom.
      const maxOffset = Math.max(0, stage.offsetHeight * 0.65);
      targetTop = stageTopInScroll + Math.max(0, Math.min(maxOffset, desiredOffset));
    }
    container.scrollTo({ top: Math.max(0, targetTop), behavior });
  }

  onTextScroll(): void {
    const sel = this.source();
    if (!sel || !this.hasPdfPages(sel)) return;
    const container = this.textScrollContainer()?.nativeElement;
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

  private scrollTextLineIntoView(lineNo: number, block: ScrollLogicalPosition = 'center'): void {
    const container = this.textScrollContainer()?.nativeElement;
    if (!container) return;
    container.querySelector<HTMLElement>(`.text-line[data-line="${lineNo}"]`)?.scrollIntoView({ behavior: 'smooth', block });
  }

  // ==================== SEARCH ====================
  togglePaperSearch(): void {
    if (this.searchOpen()) this.closePaperSearch(false);
    else this.openPaperSearch();
  }

  openPaperSearch(): void {
    if (!this.searchOpen()) {
      const pdfEl = this.pdfScrollContainer()?.nativeElement;
      const textEl = this.textScrollContainer()?.nativeElement;
      this.searchOrigin = {
        viewMode: this.viewMode(),
        pdfLayout: this.pdfLayout(),
        page: this.page(),
        pdfScrollTop: pdfEl?.scrollTop ?? 0,
        pdfScrollLeft: pdfEl?.scrollLeft ?? 0,
        textScrollTop: textEl?.scrollTop ?? 0,
        focusedLine: this.focusedLine(),
      };
      this.searchMovedViewport = false;
      this.searchCommitted = false;
    }
    this.searchOpen.set(true);
    const bar = this.searchBar();
    if (bar) {
      bar.focusInput();
    } else {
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
      this.restoreSearchOrigin(origin);
    }
  }

  private restoreSearchOrigin(origin: SearchOrigin): void {
    this.pendingScrollTarget = null;
    this.pendingLineJump.set(null);
    this.focusedLine.set(origin.focusedLine);
    this.viewMode.set(origin.viewMode);
    this.pdfLayout.set(origin.pdfLayout);
    this.page.set(origin.page);
    if (origin.viewMode === 'pdf') {
      this.ensurePagesLoaded(origin.page);
      this.suppressScrollSync(500);
      this.scheduleJump(() => {
        requestAnimationFrame(() => {
          const c = this.pdfScrollContainer()?.nativeElement;
          if (c) {
            c.scrollTop = origin.pdfScrollTop;
            c.scrollLeft = origin.pdfScrollLeft;
          }
        });
      }, 0);
    } else {
      this.scheduleJump(() => {
        requestAnimationFrame(() => {
          const c = this.textScrollContainer()?.nativeElement;
          if (c) c.scrollTop = origin.textScrollTop;
        });
      }, 0);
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
    this.globalSearch.setDocEmbeddings(val);
    this.lastSearchedQuery = '';
    if (this.paperSearchQuery().trim()) {
      void this.runPaperSearch(sel, false);
    }
  }

  openEmbeddingSettings(): void {
    this.ws.openSettings();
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
    const delayMs = this.canUseDocEmbeddings(sel) && this.globalSearch.docEmbeddings() ? 380 : 180;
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

  private localDehyphenatedSearch(q: string): SourceSearchHit[] {
    const lines = this.displayLines();
    if (lines.length === 0) return [];
    const norm = (s: string) => s.toLowerCase().replace(/-\s+/g, '');
    const needle = norm(q);
    if (!needle) return [];
    const hits: SourceSearchHit[] = [];
    for (let i = 0; i < lines.length && hits.length < 200; i++) {
      const cur = lines[i];
      const next = lines[i + 1];
      const combined = cur.text.trimEnd().endsWith('-') && next
        ? `${cur.text.trimEnd().slice(0, -1)}${next.text.trimStart()}`
        : cur.text;
      const pos = combined.toLowerCase().indexOf(needle);
      if (pos >= 0) {
        const start = Math.max(0, pos - 40);
        const end = Math.min(combined.length, pos + needle.length + 60);
        hits.push({
          index: hits.length,
          page: cur.pageNo,
          line: cur.lineNo,
          snippet: combined.slice(start, end),
          match_start: pos - start,
          match_end: pos - start + needle.length,
        });
      }
    }
    return hits;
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
    const useSemantic = this.canUseDocEmbeddings(sel) && this.globalSearch.docEmbeddings();
    this.paperSearchBusy.set(true);
    this.paperSearchTimedOut.set(false);
    try {
      const res = await this.api.client.GET('/api/sources/{ref}/search', {
        params: { path: { ref: sid }, query: { q, limit: useSemantic ? 30 : 200, semantic: useSemantic } },
      });
      if (seq !== this.searchReqSeq || this.loadedSourceId !== sid) return;
      if (res.error) {
        this.resetSearchResults();
        this.toast.show(extractError(res.error, 'Document search failed'), 'error');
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
          const fallback = this.localDehyphenatedSearch(q);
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
      if (seq === this.searchReqSeq && this.loadedSourceId === sid) {
        this.resetSearchResults();
        this.toast.show('Document search failed', 'error');
      }
    } finally {
      if (seq === this.searchReqSeq) this.paperSearchBusy.set(false);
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
    const sel = this.source();
    if (this.viewMode() === 'text') {
      const targetLine = hit.line ?? this.findQuoteLineInText(hit.snippet || this.paperSearchQuery(), hit.page);
      if (targetLine !== null) {
        this.focusedLine.set(targetLine);
        this.pendingLineJump.set(targetLine);
      }
      return;
    }
    if (hit.page !== null && sel && this.hasPdfPages(sel)) {
      this.pendingLineJump.set(null);
      this.viewMode.set('pdf');
      const rects = this.searchRectsByPage().get(hit.page);
      const yFrac = rects && rects.length > 0 ? rects[0][1] : this.findQuoteYOnPage(hit.page, hit.snippet || this.paperSearchQuery());
      this.jumpToPage(hit.page, yFrac, hit.snippet || this.paperSearchQuery());
    } else if (hit.line !== null) {
      this.viewMode.set('text');
      this.focusedLine.set(hit.line);
      this.pendingLineJump.set(hit.line);
    }
  }

  searchRectsForPage(pg: number): number[][] {
    return this.searchRectsByPage().get(pg) ?? [];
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
    try {
      localStorage.setItem(AUTO_MODE_STORAGE_KEY, clamped);
      localStorage.setItem(AUTO_NOTE_STORAGE_KEY, clamped === 'note' ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
  }

  annotationsForPage(pg: number): Record<string, unknown>[] {
    return this.annotationsByPage().get(pg) ?? [];
  }

  annotationRects(ann: Record<string, unknown>): number[][] {
    const raw = (ann['rects'] as number[][] | undefined) ?? [];
    return raw.filter((r) => Array.isArray(r) && r.length >= 4);
  }

  onSvgMouseDown(ev: MouseEvent, pg: number): void {
    if (ev.button !== 0) return;
    (document.activeElement as HTMLElement | null)?.blur?.();
    const words = this.pageWordsMap()[pg] ?? [];
    if (words.length === 0) return;
    const pt = this.svgNormPoint(ev);
    if (!pt) return;
    const idx = this.findWordIndex(pt[0], pt[1], words, true);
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
    const idx = this.findWordIndex(pt[0], pt[1], words, false);
    if (idx >= 0 && (idx !== this.dragEndIdx || this.dragMoved)) {
      if (idx !== this.dragEndIdx) this.dragMoved = true;
      this.dragEndIdx = idx;
      if (this.dragMoved) this.updateDragPreview(words);
    }
  }

  onSvgMouseUp(): void {
    if (this.dragging) this.finishWordDrag();
  }

  onSvgDblClick(ev: MouseEvent, pg: number): void {
    const words = this.pageWordsMap()[pg] ?? [];
    if (words.length === 0) return;
    const pt = this.svgNormPoint(ev);
    if (!pt) return;
    const idx = this.findWordIndex(pt[0], pt[1], words, true);
    if (idx < 0) return;
    this.dragPage = pg;
    this.dragStartIdx = idx;
    this.dragEndIdx = idx;
    this.selectionPage.set(pg);
    this.selectionLine.set(null);
    this.updateDragPreview(words);
    if (!this.selectionText().trim()) return;
    if (this.effectiveAutoMode() === 'code') {
      this.emitCodeSelection();
      return;
    }
    const armed = this.armedColor();
    const sel = this.source();
    if (armed && sel) void this.createHighlightFromSelection(sel, armed);
    else this.selectionReady.set(true);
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
    if (!this.selectionText().trim()) return;
    if (this.effectiveAutoMode() === 'code') {
      this.emitCodeSelection();
      return;
    }
    const armed = this.armedColor();
    const sel = this.source();
    if (armed && sel) void this.createHighlightFromSelection(sel, armed);
    else this.selectionReady.set(true);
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

  private findWordIndex(nx: number, ny: number, words: WordBox[], requireNearWord: boolean): number {
    return findWordIndex(nx, ny, words, requireNearWord);
  }

  onTextMouseUp(): void {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      if (this.selectionReady()) this.clearWordSelection();
      return;
    }
    const range = selection.getRangeAt(0);
    const container = this.textScrollContainer()?.nativeElement;
    if (!container || !container.contains(range.commonAncestorContainer)) return;

    const frag = range.cloneContents();
    const bodies = Array.from(frag.querySelectorAll('.line-body'));
    const txt = (bodies.length > 0 ? bodies.map((el) => el.textContent ?? '').join('\n') : (frag.textContent ?? '')).trim();
    if (!txt) {
      this.clearWordSelection();
      return;
    }

    const startEl = range.startContainer instanceof HTMLElement ? range.startContainer : range.startContainer.parentElement;
    const endEl = range.endContainer instanceof HTMLElement ? range.endContainer : range.endContainer.parentElement;
    const startLineEl = startEl?.closest<HTMLElement>('.text-line[data-line]');
    const endLineEl = endEl?.closest<HTMLElement>('.text-line[data-line]');
    const startLine = startLineEl ? (Number(startLineEl.dataset['line'] ?? 0) || null) : null;
    let endLine = endLineEl ? (Number(endLineEl.dataset['line'] ?? 0) || startLine) : startLine;
    // Triple-click places endContainer at offset 0 of the next line; step back by 1 line.
    if (startLine && endLine && endLine > startLine && range.endOffset === 0) {
      endLine -= 1;
    }
    const linePage = startLineEl?.dataset['page'] ? (Number(startLineEl.dataset['page']) || null) : null;
    const speaker = startLineEl?.dataset['speaker'] ?? '';

    this.selectionPage.set(linePage);
    this.selectionLine.set(startLine);
    this.selectionEndLine.set(endLine);
    this.selectionSpeaker.set(speaker);
    this.selectionText.set(txt);
    this.selectedRects.set([]);
    if (this.searchOpen()) this.searchCommitted = true;
    if (this.effectiveAutoMode() === 'code') {
      selection.removeAllRanges();
      this.emitCodeSelection();
      return;
    }
    const armed = this.armedColor();
    const sel = this.source();
    if (armed && sel) {
      selection.removeAllRanges();
      void this.createHighlightFromSelection(sel, armed);
    } else {
      this.selectionReady.set(true);
    }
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

  emitDiscuss(): void {
    const payload = this.buildSelectionPayload();
    if (!payload.text) return;
    this.clearWordSelection();
    this.discussSelection.emit(payload);
  }

  emitCodeSelection(): void {
    const payload = this.buildSelectionPayload();
    if (!payload.text) return;
    this.clearWordSelection();
    this.codeSelection.emit(payload);
  }

  emitCreateClaim(): void {
    const payload = this.buildSelectionPayload();
    if (!payload.text) return;
    this.clearWordSelection();
    this.createClaim.emit(payload);
  }

  emitAddComment(): void {
    const payload = this.buildSelectionPayload();
    if (!payload.text) return;
    this.clearWordSelection();
    this.addComment.emit(payload);
  }

  emitCheckCitation(): void {
    const payload = this.buildSelectionPayload();
    if (!payload.text) return;
    this.clearWordSelection();
    this.checkCitation.emit(payload);
  }

  async copySelection(): Promise<void> {
    const txt = this.selectionText().trim();
    if (!txt) return;
    await this.toast.copy(txt, 'Copied selection');
  }

  focusAnnotation(ann: Record<string, unknown>, ev: Event): void {
    ev.stopPropagation();
    if (this.searchOpen()) this.searchCommitted = true;
    this.openAnnNotePopover(ann);
  }

  openAnnNotePopover(ann: Record<string, unknown>): void {
    const nextId = String(ann['id']);
    const prevAnn = this.activeNoteAnn();
    const prevId = this.activeNoteAnnId();
    if (prevId && prevId !== nextId && prevAnn) {
      const prevTrimmed = this.annPopoverNote.trim();
      if (prevTrimmed !== String(prevAnn['note'] ?? '').trim()) {
        void this.saveAnnotationNoteById(prevId, prevTrimmed);
      }
    }
    this.activeNoteAnnId.set(nextId);
    this.confirmDeleteAnnId.set('');
    this.annPopoverNote = String(ann['note'] ?? '');
    this.noteFocusTick.update((n) => n + 1);
  }

  private async saveAnnotationNoteById(annId: string, note: string): Promise<void> {
    const ok = await this.annotationsSvc.saveNote(annId, note, { errMsg: 'Could not save note' });
    if (!ok) return;
    const sel = this.source();
    if (sel) await this.loadSourceContent(String(sel['id']));
  }

  onAnnPopoverKeydown(ev: KeyboardEvent): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.saveAnnNotePopover();
    }
  }

  async saveAnnNotePopover(): Promise<void> {
    const annId = this.activeNoteAnnId();
    if (!annId || this.savingAnnPopover()) return;
    this.savingAnnPopover.set(true);
    try {
      const ok = await this.annotationsSvc.saveNote(annId, this.annPopoverNote, { errMsg: 'Could not save note' });
      if (!ok) return;
      this.activeNoteAnnId.set('');
      this.annPopoverNote = '';
      const sel = this.source();
      if (sel) await this.loadSourceContent(String(sel['id']));
    } finally {
      this.savingAnnPopover.set(false);
    }
  }

  closeAnnNotePopover(saveIfChanged: boolean): void {
    const ann = this.activeNoteAnn();
    if (saveIfChanged && ann && this.annPopoverNote.trim() !== String(ann['note'] ?? '').trim()) {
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
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not save annotation'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      if (this.loadedSourceId !== sourceId) return;
      await this.loadSourceContent(sourceId);
      if (this.loadedSourceId === sourceId && this.effectiveAutoMode() === 'note' && created) {
        this.openAnnNotePopover(created);
      }
    } catch {
      this.toast.show('Could not save annotation', 'error');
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
      if (seq !== this.annRefreshSeq || String(this.source()?.['id'] ?? '') !== sourceId || res.error || !res.data) return;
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
    this.savingAnnPopover.set(true);
    try {
      const ok = await this.annotationsSvc.approve(annId);
      if (!ok) return;
      this.toast.show('Annotation promoted to yours', 'success');
      const sel = this.source();
      if (sel) await this.loadSourceContent(String(sel['id']));
    } finally {
      this.savingAnnPopover.set(false);
    }
  }

  async recolorAnnotation(annId: string, color: HlColor): Promise<void> {
    const ok = await this.annotationsSvc.recolor(annId, color, { errMsg: 'Could not recolor annotation' });
    if (!ok) return;
    const sel = this.source();
    if (sel) await this.loadSourceContent(String(sel['id']));
  }

  async deleteAnnotation(annId: string): Promise<void> {
    this.confirmDeleteAnnId.set('');
    const ok = await this.annotationsSvc.remove(annId);
    if (!ok) return;
    if (this.activeNoteAnnId() === annId) this.activeNoteAnnId.set('');
    const sel = this.source();
    if (sel) await this.loadSourceContent(String(sel['id']));
  }

  onAnnotationPrimaryAction(ann: Record<string, unknown>): void {
    this.activeNoteAnnId.set('');
    this.annotationAction.emit(ann);
  }

  readonly capitalize = capitalize;
}

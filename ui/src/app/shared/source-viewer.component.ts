import {
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  afterRenderEffect,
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
import { ApiService } from '../core/api.service';
import { EventsService } from '../core/events.service';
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
import { ToastService } from '../core/toast.service';
import { extractError } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';
import { highlightSearchTerms } from './global-search-modal.component';
import { OwnerBadgeComponent } from './owner-badge.component';

export type HlColor = 'yellow' | 'green' | 'red' | 'blue';
export type ViewerMode = 'paper' | 'grading';
export type AutoSelectMode = 'off' | 'note' | 'code';
type ZoomLevel = 75 | 100 | 125 | 150 | 175;
type PdfLayout = 'scroll' | 'page';
type WordBox = [number, number, number, number, string];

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

export function findQuoteMatchInRows(
  rows: ReadonlyArray<{ lineNo: number; text: string; pageNo: number | null }>,
  query: string,
  pageHint: number | null,
): { lineNo: number; pageNo: number | null } | null {
  if (rows.length === 0) return null;
  const norm = (s: string) => s.toLowerCase().replace(/-\s+/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const needle = norm(query);
  if (!needle) return null;

  const words = needle.split(' ').filter(Boolean);
  const candidates: string[] = [];
  const addCand = (c: string) => {
    const t = c.trim();
    if (t.length >= 6 && !candidates.includes(t)) candidates.push(t);
  };
  addCand(needle.length > 64 ? needle.slice(0, 64) : needle);
  if (needle.length > 48) addCand(needle.slice(0, 48));
  if (needle.length > 32) addCand(needle.slice(0, 32));
  if (words.length >= 5) addCand(words.slice(0, 5).join(' '));
  if (candidates.length === 0) candidates.push(needle);

  const searchPool = (pool: ReadonlyArray<{ lineNo: number; text: string; pageNo: number | null }>) => {
    const normed = pool.map((r) => norm(r.text));
    for (const cand of candidates) {
      for (let i = 0; i < pool.length; i++) {
        if (normed[i].includes(cand)) {
          return { lineNo: pool[i].lineNo, pageNo: pool[i].pageNo };
        }
      }
      for (let i = 0; i < pool.length - 1; i++) {
        const pair = norm(`${pool[i].text} ${pool[i + 1].text}`);
        if (pair.includes(cand)) {
          return { lineNo: pool[i].lineNo, pageNo: pool[i].pageNo };
        }
      }
      for (let i = 0; i < pool.length - 2; i++) {
        const triple = norm(`${pool[i].text} ${pool[i + 1].text} ${pool[i + 2].text}`);
        if (triple.includes(cand)) {
          return { lineNo: pool[i].lineNo, pageNo: pool[i].pageNo };
        }
      }
    }
    return null;
  };

  if (pageHint) {
    const scoped = rows.filter((r) => r.pageNo === pageHint);
    if (scoped.length > 0) {
      const hit = searchPool(scoped);
      if (hit) return hit;
    }
  }
  return searchPool(rows);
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
const HL_COLORS: HlColor[] = ['yellow', 'green', 'red', 'blue'];
const ZOOM_STEPS: ZoomLevel[] = [75, 100, 125, 150, 175];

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
  imports: [FormsModule, OwnerBadgeComponent],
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
                <button type="button" class="ghost sm" [disabled]="zoom() <= 75" (click)="stepZoom(-1)" aria-label="Zoom out">−</button>
                <span class="mono zoom-lbl">{{ zoom() }}%</span>
                <button type="button" class="ghost sm" [disabled]="zoom() >= 175" (click)="stepZoom(1)" aria-label="Zoom in">+</button>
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
                title="Export PDF with highlights and notes"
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
          <section class="paper-search-panel" aria-label="Search in document">
            <form class="find-strip row" (ngSubmit)="runPaperSearch(sel, true)">
              <input
                #paperSearchInput
                type="search"
                [ngModel]="paperSearchQuery()"
                (ngModelChange)="onPaperSearchInput($event, sel)"
                name="paperSearchQ"
                class="grow"
                [placeholder]="canUseDocEmbeddings(sel) && globalSearch.docEmbeddings() ? 'Search this document (embeddings)…' : 'Search this document…'"
                aria-label="Search this document"
                (keydown)="onPaperSearchKeydown($event, sel)"
              />
              @if (canUseDocEmbeddings(sel)) {
                <label class="doc-embed-check" [title]="docEmbeddingsToggleTitle()">
                  <input
                    type="checkbox"
                    [checked]="globalSearch.docEmbeddings()"
                    (change)="onToggleDocEmbeddings($any($event.target).checked, sel)"
                  />
                  <span>{{ docEmbeddingsToggleLabel() }}</span>
                </label>
              }
              @if (paperSearchBusy()) {
                <span class="muted search-count">Searching…</span>
              } @else if (paperSearchTimedOut()) {
                <span class="muted search-count">Timed out</span>
              } @else if (paperSearchQuery().trim() && lastSearchedQuerySig() === paperSearchQuery().trim()) {
                <span class="muted mono search-count">
                  @if (paperSearchTotal() > 0) {
                    {{ activeSearchHitIdx() + 1 }} / {{ paperSearchHits().length }}@if (paperSearchTruncated()) {+} ({{ paperSearchPagesMatched() }} {{ hasPdfPages(sel) ? 'pp.' : 'lines' }})
                  } @else {
                    No matches
                  }
                  @if (paperSearchMode() && paperSearchMode() !== 'exact') {
                    · {{ docSearchModeLabel() }}@if (lastSearchUsedEmbeddings() && paperSearchMode() === 'lexical') { fallback}
                  }
                </span>
                @if (paperSearchUnindexed() > 0) {
                  @if (String(sel['kind'] ?? '') === 'manuscript') {
                    <span class="muted search-count" title="Manuscript embeddings run in memory and are bounded per document">
                      {{ paperSearchUnindexed() }} blocks not embedded
                    </span>
                  } @else {
                    <button type="button" class="link-btn search-unindexed-btn" (click)="openEmbeddingSettings()">
                      {{ paperSearchUnindexed() }} unindexed
                    </button>
                  }
                } @else if (lastSearchUsedEmbeddings() && paperSearchMode() === 'lexical') {
                  <button
                    type="button"
                    class="link-btn search-unindexed-btn"
                    (click)="openEmbeddingSettings()"
                    title="Embeddings were unavailable or unindexed — open Settings"
                  >
                    Settings
                  </button>
                }
              }
              @if (paperSearchHits().length > 0) {
                <button type="button" class="ghost sm" (click)="stepSearchHit(-1)" title="Previous match (Shift+Enter or ↑)" aria-label="Previous match">‹</button>
                <button type="button" class="ghost sm" (click)="stepSearchHit(1)" title="Next match (Enter or ↓)" aria-label="Next match">›</button>
                <button
                  type="button"
                  class="ghost sm"
                  [class.active-btn]="searchResultsOpen()"
                  (click)="searchResultsOpen.set(!searchResultsOpen())"
                >
                  Results
                </button>
              }
              @if (paperSearchQuery().trim()) {
                <button type="button" class="ghost sm" (click)="clearPaperSearch()">Clear</button>
              }
              <button type="button" class="ghost sm" (click)="closePaperSearch()" aria-label="Close search">✕</button>
            </form>

            @if (searchResultsOpen() && displaySearchHits().length > 0) {
              <div class="search-results-list" role="listbox" aria-label="Search results">
                @for (dh of displaySearchHits(); track dh.hit.index) {
                  <button
                    type="button"
                    class="search-hit-row"
                    role="option"
                    [class.active]="activeSearchHitIdx() === dh.hit.index"
                    [attr.aria-selected]="activeSearchHitIdx() === dh.hit.index"
                    (click)="selectSearchHit(dh.hit.index, true)"
                  >
                    <span class="mono search-hit-loc">
                      {{ dh.hit.page !== null ? formatRefPage(dh.hit.page) : (dh.hit.line !== null ? 'l. ' + dh.hit.line : '—') }}
                    </span>
                    <span class="search-hit-snippet">
                      @if (dh.hit.match_end > dh.hit.match_start) {
                        {{ dh.hit.snippet.slice(0, dh.hit.match_start) }}<mark>{{ dh.hit.snippet.slice(dh.hit.match_start, dh.hit.match_end) }}</mark>{{ dh.hit.snippet.slice(dh.hit.match_end) }}
                      } @else {
                        @for (seg of dh.segments; track $index) {
                          @if (seg.match) {
                            <mark>{{ seg.text }}</mark>
                          } @else {
                            <span>{{ seg.text }}</span>
                          }
                        }
                      }
                    </span>
                    @if (dh.hit.score !== undefined && dh.hit.score !== null) {
                      <span class="mono muted search-hit-score" [title]="docHitScoreTitle(dh.hit)">{{ formatDocScore(dh.hit.score) }}</span>
                    }
                  </button>
                }
              </div>
            }
          </section>
        }

        <div
          class="selection-bar row between"
          [class.has-selection]="selectionReady()"
          role="toolbar"
          aria-label="Reading and text selection actions"
        >
          <div class="row hl-tools">
            <div class="row hl-dots" [class.hl-dots-muted]="effectiveAutoMode() === 'code'" role="group" aria-label="Arm highlighter color">
              @for (c of hlColors; track c) {
                <button
                  type="button"
                  [class]="'hl-dot dot-' + c + (armedColor() === c ? ' armed' : '')"
                  [title]="selectionReady() ? 'Highlight selection ' + c : (armedColor() === c ? 'Disarm ' + c + ' highlighter (Esc)' : 'Arm ' + c + ' highlighter (turns off Auto-code)')"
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
                  title="Open note popover after highlighting (disjoint from Auto-code)"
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
                    title="Drag text to code directly without highlighting (disjoint from Auto-note and highlight colors)"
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
                Auto-code active — drag text to code directly (no highlight) · Esc to turn off
              } @else if (armedColor(); as ac) {
                {{ capitalize(ac) }} highlighter armed{{ effectiveAutoMode() === 'note' ? ' (Auto-note)' : '' }} — drag text to annotate · Esc to disarm
              } @else {
                {{ mode() === 'grading' ? 'Select text to highlight, discuss, add a review note, or check a citation' : 'Select text to highlight, code, discuss, or create a claim' }}
              }
            </span>
          }
        </div>

        @if (activeNoteAnn(); as ann) {
          <section
            [class]="'ann-note-popover ann-border-' + String(ann['color'] || 'yellow')"
            role="dialog"
            aria-label="Annotation note"
            (click)="$event.stopPropagation()"
          >
            <div class="row between ann-pop-head">
              <div class="row">
                <strong>Annotation Note</strong>
                @if (ann['owner'] === 'agent') {
                  <lk-owner-badge
                    owner="agent"
                    [originActor]="ann['origin_actor'] ? String(ann['origin_actor']) : 'agent'"
                    [originModel]="ann['origin_model'] ? String(ann['origin_model']) : null"
                  />
                }
                @if (ann['page']) {
                  <span class="mono muted">{{ formatRefPage(Number(ann['page'])) }}</span>
                }
              </div>
              <div class="row">
                <div class="row hl-dots">
                  @for (c of hlColors; track c) {
                    <button
                      type="button"
                      [class]="'hl-dot sm-dot dot-' + c + (String(ann['color'] || 'yellow') === c ? ' armed' : '')"
                      [title]="'Color ' + c"
                      (click)="recolorAnnotation(String(ann['id']), c)"
                    >
                      <span class="sr-only">{{ c }}</span>
                    </button>
                  }
                </div>
                <button type="button" class="ghost sm" (click)="closeAnnNotePopover(true)" aria-label="Close annotation note">✕</button>
              </div>
            </div>

            <p class="ann-pop-quote prose">“{{ ann['text'] }}”</p>

            <textarea
              #annNoteTextarea
              [(ngModel)]="annPopoverNote"
              name="annPopNote"
              rows="4"
              class="ann-pop-textarea"
              placeholder="Write a note for this annotation… (Cmd/Ctrl+Enter to save, Esc to close)"
              (keydown)="onAnnPopoverKeydown($event)"
            ></textarea>

            <div class="row between ann-pop-foot">
              <div class="row">
                <button
                  type="button"
                  class="ghost sm"
                  (click)="onAnnotationPrimaryAction(ann)"
                  [title]="mode() === 'grading' ? 'Create a review note from this highlight (opens Review notes tab)' : 'Create a grounded claim from this highlight'"
                >
                  {{ mode() === 'grading' ? '+ Review note' : '+ Claim' }}
                </button>
                @if (ann['owner'] === 'agent') {
                  <button
                    type="button"
                    class="ghost sm"
                    [disabled]="savingAnnPopover()"
                    (click)="approveAnnotation(String(ann['id']))"
                    title="Promote this AI highlight to human-owned so agents cannot overwrite it"
                  >
                    Approve ✓
                  </button>
                }
                @if (confirmDeleteAnnId() === String(ann['id'])) {
                  <button type="button" class="danger sm" (click)="deleteAnnotation(String(ann['id']))">Delete with note?</button>
                  <button type="button" class="ghost sm" (click)="confirmDeleteAnnId.set('')">Cancel</button>
                } @else {
                  <button type="button" class="ghost sm danger-text" (click)="requestDeleteAnnotation(ann)">Delete</button>
                }
              </div>
              <div class="row">
                <button type="button" class="ghost sm" (click)="closeAnnNotePopover(false)">Cancel</button>
                <button type="button" class="primary sm" [disabled]="savingAnnPopover()" (click)="saveAnnNotePopover()">
                  {{ savingAnnPopover() ? 'Saving…' : 'Save' }}
                </button>
              </div>
            </div>
          </section>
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
            (wheel)="onUserPdfInteract()"
            (pointerdown)="onUserPdfInteract()"
          >
            @if (pdfLayout() === 'scroll') {
              <div class="pdf-pages-stack">
                @for (pg of pdfPageNumbers(); track pg) {
                  <div
                    #pageStage
                    [class]="'page-stage zoom-' + zoom() + (isPageImageLoaded(pg) ? ' img-loaded' : '')"
                    [style.aspect-ratio]="isPageImageLoaded(pg) ? null : pageAspectRatioCss()"
                    [attr.data-page]="pg"
                  >
                    <span class="page-chip-badge mono">{{ formatBadge(pg) }}</span>
                    @if (isPageLoaded(pg)) {
                      @if (isPageImageFailed(pg)) {
                        <div class="page-placeholder page-error-box">
                          <span>Page {{ pg }} could not be drawn</span>
                          <button type="button" class="sm" (click)="retryPageImage(pg)">Retry</button>
                        </div>
                      } @else {
                        <img
                          class="page-img"
                          [src]="pageImageUrl(String(sel['id']), pg)"
                          draggable="false"
                          [alt]="'Page ' + pg + ' of ' + sel['title']"
                          (load)="onPageImageLoad(pg)"
                          (error)="onPageImageError(pg)"
                        />
                      }
                      <svg
                        class="word-overlay"
                        [class.armed-cursor]="armedColor() !== null || effectiveAutoMode() === 'code'"
                        viewBox="0 0 1000 1000"
                        preserveAspectRatio="none"
                        (mousedown)="onSvgMouseDown($event, pg)"
                        (mousemove)="onSvgMouseMove($event, pg)"
                        (mouseup)="onSvgMouseUp()"
                        (dblclick)="onSvgDblClick($event, pg)"
                      >
                        @for (sr of searchRectsForPage(pg); track $index) {
                          <rect
                            class="search-match-rect"
                            [attr.x]="sr[0] * 1000"
                            [attr.y]="sr[1] * 1000"
                            [attr.width]="Math.max(1, (sr[2] - sr[0]) * 1000)"
                            [attr.height]="Math.max(1, (sr[3] - sr[1]) * 1000)"
                          />
                        }
                        @for (a of annotationsForPage(pg); track String(a['id'])) {
                          @for (r of annotationRects(a); track $index) {
                            <rect
                              [attr.class]="'hl-rect hl-' + String(a['color'] || 'yellow') + (a['owner'] === 'agent' ? ' hl-ai' : '') + ((activeNoteAnnId() === String(a['id']) || highlightedAnnId() === String(a['id'])) ? ' hl-focused' : '')"
                              [attr.x]="r[0] * 1000"
                              [attr.y]="r[1] * 1000"
                              [attr.width]="Math.max(1, (r[2] - r[0]) * 1000)"
                              [attr.height]="Math.max(1, (r[3] - r[1]) * 1000)"
                              (mousedown)="$event.stopPropagation()"
                              (click)="focusAnnotation(a, $event)"
                            />
                          }
                        }
                        @if (selectionPage() === pg) {
                          @for (r of selectedRects(); track $index) {
                            <rect
                              class="sel-rect"
                              [attr.x]="r[0] * 1000"
                              [attr.y]="r[1] * 1000"
                              [attr.width]="Math.max(1, (r[2] - r[0]) * 1000)"
                              [attr.height]="Math.max(1, (r[3] - r[1]) * 1000)"
                            />
                          }
                        }
                      </svg>
                    } @else {
                      <div class="page-placeholder muted mono" [style.aspect-ratio]="pageAspectRatioCss()">Page {{ pg }}…</div>
                    }
                  </div>
                }
              </div>
            } @else {
              <div
                [class]="'page-stage zoom-' + zoom() + (isPageImageLoaded(page()) ? ' img-loaded' : '')"
                [style.aspect-ratio]="isPageImageLoaded(page()) ? null : pageAspectRatioCss()"
                [attr.data-page]="page()"
              >
                @if (isPageImageFailed(page())) {
                  <div class="page-placeholder page-error-box">
                    <span>Page {{ page() }} could not be drawn</span>
                    <button type="button" class="sm" (click)="retryPageImage(page())">Retry</button>
                  </div>
                } @else {
                  <img
                    class="page-img"
                    [src]="pageImageUrl(String(sel['id']), page())"
                    draggable="false"
                    [alt]="'Page ' + page() + ' of ' + sel['title']"
                    (load)="onPageImageLoad(page())"
                    (error)="onPageImageError(page())"
                  />
                }
                <svg
                  class="word-overlay"
                  [class.armed-cursor]="armedColor() !== null || effectiveAutoMode() === 'code'"
                  viewBox="0 0 1000 1000"
                  preserveAspectRatio="none"
                  (mousedown)="onSvgMouseDown($event, page())"
                  (mousemove)="onSvgMouseMove($event, page())"
                  (mouseup)="onSvgMouseUp()"
                  (dblclick)="onSvgDblClick($event, page())"
                >
                  @for (sr of searchRectsForPage(page()); track $index) {
                    <rect
                      class="search-match-rect"
                      [attr.x]="sr[0] * 1000"
                      [attr.y]="sr[1] * 1000"
                      [attr.width]="Math.max(1, (sr[2] - sr[0]) * 1000)"
                      [attr.height]="Math.max(1, (sr[3] - sr[1]) * 1000)"
                    />
                  }
                  @for (a of annotationsForPage(page()); track String(a['id'])) {
                    @for (r of annotationRects(a); track $index) {
                      <rect
                        [attr.class]="'hl-rect hl-' + String(a['color'] || 'yellow') + (a['owner'] === 'agent' ? ' hl-ai' : '') + ((activeNoteAnnId() === String(a['id']) || highlightedAnnId() === String(a['id'])) ? ' hl-focused' : '')"
                        [attr.x]="r[0] * 1000"
                        [attr.y]="r[1] * 1000"
                        [attr.width]="Math.max(1, (r[2] - r[0]) * 1000)"
                        [attr.height]="Math.max(1, (r[3] - r[1]) * 1000)"
                        (mousedown)="$event.stopPropagation()"
                        (click)="focusAnnotation(a, $event)"
                      />
                    }
                  }
                  @if (selectionPage() === page()) {
                    @for (r of selectedRects(); track $index) {
                      <rect
                        class="sel-rect"
                        [attr.x]="r[0] * 1000"
                        [attr.y]="r[1] * 1000"
                        [attr.width]="Math.max(1, (r[2] - r[0]) * 1000)"
                        [attr.height]="Math.max(1, (r[3] - r[1]) * 1000)"
                      />
                    }
                  }
                </svg>
              </div>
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
            @if (contentError() && displayLines().length === 0) {
              <div class="empty">
                Could not load document text.
                <button type="button" class="link-btn" (click)="loadSourceContent(String(sel['id']))">Retry</button>
              </div>
            } @else if (displayLines().length === 0) {
              <div class="empty">No extracted text available for this document yet.</div>
            } @else {
              <div class="text-doc prose" [class.has-speakers]="hasSpeakers()">
                @for (row of displayLines(); track row.lineNo) {
                  @let pills = pillsForLine(row.lineNo);
                  @let lineAnns = annotationsForLine(row.lineNo);
                  @if (row.isPageStart && row.pageNo) {
                    <div class="text-page-sep mono muted" [attr.data-page-sep]="row.pageNo">{{ formatSeparator(row.pageNo) }}</div>
                  }
                  <div
                    [class]="'text-line' + (lineAnns.length > 0 ? ' line-hl-' + String(lineAnns[0]['color'] || 'yellow') : '')"
                    [class.turn-start]="row.isTurnStart"
                    [class.line-coded]="pills.length > 0"
                    [class.line-hl-focused]="isLineAnnFocused(lineAnns)"
                    [attr.data-line]="row.lineNo"
                    [attr.data-page]="row.pageNo"
                    [attr.data-speaker]="row.speaker"
                    [class.search-line-active]="activeSearchLine() === row.lineNo || focusedLine() === row.lineNo"
                  >
                    <span class="line-no mono muted">{{ row.lineNo }}</span>
                    @if (hasSpeakers()) {
                      <span class="line-speaker">
                        @if (row.isTurnStart && row.speaker) {
                          <span class="speaker-pill">{{ row.speaker }}</span>
                        }
                      </span>
                    }
                    <span class="line-body">{{ row.text || ' ' }}</span>
                    @if (pills.length > 0 || lineAnns.length > 0) {
                      <span class="line-codes" (mouseup)="$event.stopPropagation()">
                        @for (a of lineAnns; track String(a['id'])) {
                          <button
                            type="button"
                            [class]="'hl-line-badge hl-badge-' + String(a['color'] || 'yellow') + (a['owner'] === 'agent' ? ' hl-badge-ai' : '')"
                            [title]="a['note'] ? String(a['note']) : (a['owner'] === 'agent' ? 'Open AI highlight note' : 'Open highlight note')"
                            (click)="focusAnnotation(a, $event)"
                          >
                            {{ a['owner'] === 'agent' ? (a['note'] ? 'AI Note' : 'AI Highlight') : (a['note'] ? 'Note' : 'Highlight') }}
                          </button>
                        }
                        @for (p of pills; track p.code_id + $index) {
                          <button
                            type="button"
                            class="code-pill"
                            [class.code-pill-ai]="p.owner !== 'human'"
                            [title]="p.codebook_slug + ': ' + p.path"
                            (click)="codePillClick.emit(p)"
                          >
                            {{ p.path }}
                          </button>
                        }
                      </span>
                    }
                  </div>
                }
              </div>
            }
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
    .zoom-lbl { font-size: 0.78rem; min-width: 40px; text-align: center; }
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
    .hl-dot.sm-dot { width: 14px; height: 14px; min-height: 14px; }
    .hl-dot.armed { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--accent); border-color: var(--accent); }
    .dot-yellow { background: #ffd600; }
    .dot-green { background: #34c269; }
    .dot-red { background: #e85555; }
    .dot-blue { background: #4a8df0; }

    .paper-search-panel {
      flex: 0 0 auto;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
    }
    .find-strip { flex: 0 0 auto; padding: 0.45rem 0.8rem; background: var(--surface); gap: 0.35rem; }
    .find-strip input[type="search"] { min-width: 140px; }
    .doc-embed-check { display: inline-flex; align-items: center; gap: 0.3rem; font-size: 0.78rem; color: var(--text); white-space: nowrap; cursor: pointer; user-select: none; }
    .search-count { font-size: 0.76rem; white-space: nowrap; }
    .search-unindexed-btn { font-size: 0.74rem; color: var(--accent); white-space: nowrap; }
    .search-results-list {
      max-height: 195px;
      overflow-y: auto;
      border-top: 1px solid var(--border);
      background: var(--surface-2);
      padding: 0.25rem 0.45rem;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .search-hit-row {
      display: grid;
      grid-template-columns: minmax(52px, auto) minmax(0, 1fr) auto;
      align-items: baseline;
      gap: 0.5rem;
      width: 100%;
      min-height: 28px;
      padding: 0.28rem 0.5rem;
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      background: transparent;
      text-align: left;
      font-size: 0.81rem;
      font-weight: 400;
      white-space: normal;
    }
    .search-hit-row:hover { background: var(--hover); }
    .search-hit-row.active { background: var(--accent-soft); border-color: var(--accent); }
    .search-hit-loc { font-size: 0.73rem; color: var(--accent); font-weight: 600; white-space: nowrap; }
    .search-hit-score { font-size: 0.72rem; white-space: nowrap; }
    .search-hit-snippet {
      color: var(--text);
      line-height: 1.38;
      overflow: hidden;
      text-overflow: ellipsis;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
    }
    .search-hit-snippet mark {
      background: var(--warn-bg);
      color: var(--text);
      border-radius: 2px;
      padding: 0 1px;
      font-weight: 620;
    }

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

    .ann-note-popover {
      position: absolute;
      top: 5.4rem;
      right: 1rem;
      width: min(380px, calc(100% - 2rem));
      background: var(--surface);
      border: 1px solid var(--border);
      border-left-width: 4px;
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      padding: 0.75rem 0.85rem;
      z-index: 35;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .ann-border-yellow { border-left-color: #e6be00; }
    .ann-border-green { border-left-color: #2eb860; }
    .ann-border-red { border-left-color: #dd4a4a; }
    .ann-border-blue { border-left-color: #3d7fe0; }
    .ann-pop-head { font-size: 0.84rem; }
    .ann-pop-quote {
      margin: 0;
      font-size: 0.82rem;
      line-height: 1.42;
      color: var(--muted);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .ann-pop-textarea { width: 100%; min-height: 82px; font-size: 0.85rem; line-height: 1.5; resize: vertical; }
    .ann-pop-foot { padding-top: 0.25rem; border-top: 1px solid var(--border); }

    .pdf-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
      padding: 1rem;
      display: flex;
      flex-direction: column;
      align-items: safe center;
    }
    .pdf-pages-stack { display: flex; flex-direction: column; align-items: safe center; gap: 1rem; padding-bottom: 2rem; }
    .page-stage {
      position: relative;
      display: inline-block;
      background: #ffffff;
      border: 1px solid var(--border);
      border-radius: 3px;
      box-shadow: var(--shadow-md);
      user-select: none;
    }
    .page-stage:not(.img-loaded) {
      aspect-ratio: 8.5 / 11;
    }
    .page-chip-badge {
      position: absolute;
      top: 6px;
      right: 8px;
      z-index: 3;
      font-size: 0.68rem;
      padding: 0.05rem 0.38rem;
      border-radius: 999px;
      background: rgba(20, 22, 28, 0.56);
      color: #ffffff;
      pointer-events: none;
    }
    .page-placeholder {
      width: 100%;
      aspect-ratio: 8.5 / 11;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 0.82rem;
      background: var(--surface);
    }
    .page-error-box {
      flex-direction: column;
      gap: 0.5rem;
      color: var(--danger-fg);
      position: relative;
      z-index: 4;
    }
    .zoom-75 { width: 540px; }
    .zoom-100 { width: 720px; }
    .zoom-125 { width: 900px; }
    .zoom-150 { width: 1080px; }
    .zoom-175 { width: 1260px; }
    .page-img { display: block; width: 100%; height: auto; pointer-events: none; }
    .word-overlay { position: absolute; inset: 0; width: 100%; height: 100%; cursor: text; }
    .word-overlay.armed-cursor { cursor: crosshair; }
    .hl-rect { cursor: pointer; }
    .hl-rect.hl-ai { stroke: #6a42a3; stroke-width: 1.4; stroke-dasharray: 4 3; vector-effect: non-scaling-stroke; }
    .hl-rect.hl-focused { stroke: var(--accent); stroke-width: 2; stroke-dasharray: none; vector-effect: non-scaling-stroke; }
    .hl-yellow { fill: var(--hl-yellow); }
    .hl-green { fill: var(--hl-green); }
    .hl-red { fill: var(--hl-red); }
    .hl-blue { fill: var(--hl-blue); }
    .search-match-rect { fill: rgba(255, 149, 0, 0.36); stroke: rgba(217, 119, 6, 0.85); stroke-width: 1.4; pointer-events: none; }
    .sel-rect { fill: var(--sel-rect, rgba(140, 74, 39, 0.24)); pointer-events: none; }
    .text-line.search-line-active { background: var(--accent-soft); border-radius: 3px; }

    .text-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 1.25rem 1.5rem; }
    .text-doc {
      max-width: 840px;
      margin: 0 auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 1.25rem 1.4rem;
    }
    .text-line {
      display: grid;
      grid-template-columns: 40px minmax(0, 1fr) auto;
      gap: 0.65rem;
      padding: 0.1rem 0.25rem;
      align-items: start;
      border-radius: 3px;
    }
    .text-doc.has-speakers .text-line {
      grid-template-columns: 40px 104px minmax(0, 1fr) auto;
    }
    .text-line.turn-start { margin-top: 0.35rem; }
    .text-line.line-coded { background: color-mix(in srgb, var(--accent-soft) 55%, transparent); }
    .text-line.line-hl-yellow { background: var(--hl-yellow); }
    .text-line.line-hl-green { background: var(--hl-green); }
    .text-line.line-hl-red { background: var(--hl-red); }
    .text-line.line-hl-blue { background: var(--hl-blue); }
    .text-line.line-hl-focused { outline: 2px solid var(--accent); outline-offset: -1px; }
    .text-page-sep {
      font-size: 0.72rem;
      padding: 0.4rem 0.25rem 0.2rem;
      margin-top: 0.45rem;
      border-top: 1px dashed var(--border);
      user-select: none;
    }
    .text-page-sep:first-child { margin-top: 0; border-top: 0; }
    .hl-line-badge {
      font-size: 0.68rem;
      padding: 0.08rem 0.42rem;
      min-height: 0;
      border-radius: 999px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--text);
      line-height: 1.3;
      cursor: pointer;
    }
    .hl-badge-yellow { border-color: #d4ad00; background: var(--hl-yellow); }
    .hl-badge-green { border-color: #2eb860; background: var(--hl-green); }
    .hl-badge-red { border-color: #dd4a4a; background: var(--hl-red); }
    .hl-badge-blue { border-color: #3d7fe0; background: var(--hl-blue); }
    .hl-badge-ai { border-style: dashed; }
    .line-no { text-align: right; user-select: none; font-size: 0.74rem; padding-top: 0.2rem; }
    .line-speaker { user-select: none; text-align: right; padding-top: 0.12rem; }
    .speaker-pill {
      display: inline-block;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.72rem;
      font-weight: 650;
      padding: 0.06rem 0.42rem;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text);
    }
    .line-body { white-space: pre-wrap; word-break: break-word; }
    .line-codes {
      user-select: none;
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 4px;
      max-width: 240px;
    }
    .code-pill {
      font-size: 0.68rem;
      padding: 0.08rem 0.42rem;
      border-radius: 999px;
      border: 1px solid var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
      line-height: 1.3;
      max-width: 220px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .code-pill.code-pill-ai {
      border-style: dashed;
      border-color: var(--warn-fg);
      background: var(--warn-bg);
      color: var(--warn-fg);
    }
  `],
})
export class SourceViewerComponent implements OnDestroy {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  readonly globalSearch = inject(GlobalSearchService);
  private readonly ws = inject(WorkspaceStateService);
  private readonly toast = inject(ToastService);

  readonly String = String;
  readonly Number = Number;
  readonly Math = Math;
  readonly hlColors = HL_COLORS;
  readonly docSearchShortcut =
    typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '')
      ? '⌘F'
      : 'Ctrl+F';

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
  readonly pageStages = viewChildren<ElementRef<HTMLElement>>('pageStage');
  readonly textScrollContainer = viewChild<ElementRef<HTMLElement>>('textScrollContainer');
  readonly paperSearchInput = viewChild<ElementRef<HTMLInputElement>>('paperSearchInput');
  readonly annNoteTextarea = viewChild<ElementRef<HTMLTextAreaElement>>('annNoteTextarea');

  readonly viewMode = signal<'pdf' | 'text'>('pdf');
  readonly pdfLayout = signal<PdfLayout>('scroll');
  readonly page = signal(1);
  readonly zoom = signal<ZoomLevel>(100);
  readonly loadedPages = signal<Set<number>>(new Set([1, 2, 3]));
  readonly decodedPages = signal<Set<number>>(new Set());
  readonly failedPageImages = signal<Set<number>>(new Set());
  readonly pageImageRetry = signal<Record<number, number>>({});
  readonly pageAspectRatioCss = signal<string>('8.5 / 11');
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
  annPopoverNote = '';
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

  private readonly searchFocusTick = signal(0);
  private readonly mediaVersionBump = signal(0);
  private loadedSourceId = '';
  private loadedSourceVersion = '';
  private readonly contentLoadedForId = signal('');
  private contentReqSeq = 0;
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
    const normWord = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const wordsMap = this.pageWordsMap();
    const toLogical = (words: WordBox[]) => {
      const logical: Array<{ norm: string; raw: string; boxes: WordBox[] }> = [];
      for (let i = 0; i < words.length; i++) {
        const cur = words[i];
        const next = words[i + 1];
        if (
          next &&
          cur[4].endsWith('-') &&
          cur[4].length > 1 &&
          /^\p{L}/u.test(next[4]) &&
          next[1] > cur[1] + (cur[3] - cur[1]) * 0.35
        ) {
          const joined = cur[4].slice(0, -1) + next[4];
          logical.push({ norm: normWord(joined), raw: joined.toLowerCase(), boxes: [cur, next] });
          i += 1;
        } else {
          logical.push({ norm: normWord(cur[4]), raw: cur[4].toLowerCase(), boxes: [cur] });
        }
      }
      return logical;
    };

    // For embedding search hits, highlight the active matched passage on its PDF page.
    if (this.paperSearchMode() && this.paperSearchMode() !== 'exact') {
      const active = hits[this.activeSearchHitIdx()];
      if (!active || active.page === null) return map;
      const words = wordsMap[active.page];
      if (!words || words.length === 0) return map;
      const tokens = active.snippet.trim().split(/\s+/).map(normWord).filter(Boolean);
      if (tokens.length === 0) return map;
      const logical = toLogical(words);
      const probeLen = Math.min(4, tokens.length);
      let startIdx = -1;
      for (let offset = 0; offset <= Math.min(4, tokens.length - probeLen) && startIdx < 0; offset++) {
        const probe = tokens.slice(offset, offset + probeLen);
        for (let i = 0; i <= logical.length - probe.length; i++) {
          let ok = true;
          for (let j = 0; j < probe.length; j++) {
            if (!logical[i + j].norm.includes(probe[j])) {
              ok = false;
              break;
            }
          }
          if (ok) {
            startIdx = Math.max(0, i - offset);
            break;
          }
        }
      }
      if (startIdx >= 0) {
        const span = Math.min(tokens.length, 24, logical.length - startIdx);
        const matched: WordBox[] = [];
        for (let k = 0; k < span; k++) matched.push(...logical[startIdx + k].boxes);
        if (matched.length > 0) map.set(active.page, this.mergeLineRects(matched));
      }
      return map;
    }

    const q = (this.lastSearchedQuerySig() || this.paperSearchQuery()).trim().toLowerCase();
    if (!q) return map;
    const qTokens = q.split(/\s+/).map(normWord).filter(Boolean);
    if (qTokens.length === 0) return map;
    for (const [pgKey, words] of Object.entries(wordsMap)) {
      if (!words || words.length === 0) continue;
      const pg = Number(pgKey);
      const logical = toLogical(words);
      const matched: WordBox[] = [];
      if (qTokens.length === 1) {
        const needle = qTokens[0];
        for (const item of logical) {
          if (item.raw.includes(q) || item.norm.includes(needle)) matched.push(...item.boxes);
        }
      } else {
        for (let i = 0; i <= logical.length - qTokens.length; i++) {
          let ok = true;
          for (let j = 0; j < qTokens.length; j++) {
            if (!logical[i + j].norm.includes(qTokens[j])) {
              ok = false;
              break;
            }
          }
          if (ok) {
            for (let j = 0; j < qTokens.length; j++) matched.push(...logical[i + j].boxes);
          }
        }
      }
      if (matched.length > 0) {
        map.set(pg, this.mergeLineRects(matched));
      }
    }
    return map;
  });

  constructor() {
    afterRenderEffect(() => {
      const tick = this.searchFocusTick();
      const open = this.searchOpen();
      const inp = this.paperSearchInput()?.nativeElement;
      if (tick > 0 && open && inp) {
        inp.focus();
        inp.select();
      }
    });

    effect(() => {
      const sel = this.source();
      const sid = String(sel?.['id'] ?? '');
      if (!sid) {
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
        this.mediaVersionBump.update((n) => n + 1);
        void this.loadSourceContent(sid);
      }
    });

    let lastAnnRev = 0;
    effect(() => {
      const rev = this.events.revision();
      if (rev <= 0 || rev === lastAnnRev) return;
      const prevRev = lastAnnRev;
      lastAnnRev = rev;
      untracked(() => {
        const tables = this.events.tablesSince(prevRev);
        const sid = String(this.source()?.['id'] ?? '');
        if (sid && (tables === null || tables.includes('annotations'))) {
          void this.refreshAnnotationsOnly(sid);
        }
      });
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
  }

  ngOnDestroy(): void {
    this.releaseViewerReg?.();
    this.releaseViewerReg = null;
    this.flushPendingAnnNote();
    this.disconnectScrollObserver();
    if (this.scrollSyncTimer) clearTimeout(this.scrollSyncTimer);
    if (this.searchTimer) clearTimeout(this.searchTimer);
    if (this.jumpTimer) clearTimeout(this.jumpTimer);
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
    if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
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

  stepZoom(delta: number): void {
    const idx = ZOOM_STEPS.indexOf(this.zoom());
    const next = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, idx + delta))];
    if (!next || next === this.zoom()) return;
    if (this.searchOpen()) this.searchCommitted = true;
    const curPage = this.page();
    let pageOffsetRatio = 0;
    const container = this.pdfScrollContainer()?.nativeElement;
    if (this.pdfLayout() === 'scroll' && container) {
      const stage = container.querySelector<HTMLElement>(`.page-stage[data-page="${curPage}"]`);
      if (stage && stage.offsetHeight > 0) {
        const cRect = container.getBoundingClientRect();
        const sRect = stage.getBoundingClientRect();
        pageOffsetRatio = Math.max(0, Math.min(1, (cRect.top - sRect.top) / stage.offsetHeight));
      }
    }
    this.zoom.set(next);
    if (this.pdfLayout() === 'scroll') {
      this.suppressScrollSync(300);
      this.scheduleJump(() => {
        requestAnimationFrame(() => {
          const c = this.pdfScrollContainer()?.nativeElement;
          const stage = c?.querySelector<HTMLElement>(`.page-stage[data-page="${curPage}"]`);
          if (!c || !stage) return;
          if (pageOffsetRatio > 0) {
            const cRect = c.getBoundingClientRect();
            const sRect = stage.getBoundingClientRect();
            const targetTop = c.scrollTop + (sRect.top - cRect.top) + pageOffsetRatio * stage.offsetHeight;
            c.scrollTop = Math.max(0, targetTop);
          } else {
            stage.scrollIntoView({ behavior: 'auto', block: 'start' });
          }
        });
      }, 0);
    }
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
        : this.computeWordLinesFallback(words);
      const w = Number(d['width'] ?? 0);
      const h = Number(d['height'] ?? 0);
      if (w > 0 && h > 0 && this.pageAspectRatioCss() === '8.5 / 11') {
        this.pageAspectRatioCss.set(`${Math.round(w)} / ${Math.round(h)}`);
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
    if (!words || words.length === 0) return null;
    const normWord = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const tokens = quote.trim().split(/\s+/).map(normWord).filter(Boolean);
    if (tokens.length === 0) return null;
    const probe = tokens.slice(0, Math.min(5, tokens.length));
    const logical: Array<{ norm: string; y0: number }> = [];
    for (let i = 0; i < words.length; i++) {
      const cur = words[i];
      const next = words[i + 1];
      if (
        next &&
        cur[4].endsWith('-') &&
        cur[4].length > 1 &&
        /^\p{L}/u.test(next[4]) &&
        next[1] > cur[1] + (cur[3] - cur[1]) * 0.35
      ) {
        logical.push({ norm: normWord(cur[4].slice(0, -1) + next[4]), y0: cur[1] });
        i += 1;
      } else {
        logical.push({ norm: normWord(cur[4]), y0: cur[1] });
      }
    }
    for (let i = 0; i <= logical.length - probe.length; i++) {
      let ok = true;
      for (let j = 0; j < probe.length; j++) {
        if (!logical[i + j].norm.includes(probe[j])) {
          ok = false;
          break;
        }
      }
      if (ok) return logical[i].y0;
    }
    // Single-token fallback (e.g. "Figure 2" or first distinctive word)
    const firstLong = tokens.find((t) => t.length >= 4) ?? tokens[0];
    const hit = logical.find((item) => item.norm.includes(firstLong));
    return hit ? hit.y0 : null;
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
    const existingInp = this.paperSearchInput()?.nativeElement;
    if (existingInp) {
      existingInp.focus();
      existingInp.select();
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

  clearPaperSearch(): void {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.searchReqSeq++;
    this.lastSearchedQuery = '';
    this.searchHitVisited = false;
    this.paperSearchBusy.set(false);
    this.paperSearchQuery.set('');
    this.lastSearchedQuerySig.set('');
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
      this.lastSearchedQuery = '';
      this.lastSearchedQuerySig.set('');
      this.paperSearchBusy.set(false);
      this.paperSearchHits.set([]);
      this.paperSearchTotal.set(0);
      this.paperSearchPagesMatched.set(0);
      this.paperSearchTruncated.set(false);
      this.paperSearchMode.set('');
      this.lastSearchUsedEmbeddings.set(false);
      this.paperSearchTimedOut.set(false);
      this.paperSearchUnindexed.set(0);
      this.activeSearchHitIdx.set(0);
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
    const parts: string[] = [];
    for (let i = 0; i < slice.length; i++) {
      const cur = slice[i];
      const next = slice[i + 1];
      if (
        next &&
        cur[4].endsWith('-') &&
        cur[4].length > 1 &&
        /^\p{L}/u.test(next[4]) &&
        next[1] > cur[1] + (cur[3] - cur[1]) * 0.35
      ) {
        parts.push(cur[4].slice(0, -1) + next[4]);
        i += 1;
      } else {
        parts.push(cur[4]);
      }
    }
    this.selectionText.set(parts.join(' '));
    this.selectedRects.set(this.mergeLineRects(slice));
    const lines = this.pageWordLinesMap()[this.dragPage];
    const lineArr = lines && lines.length === words.length ? lines : this.computeWordLinesFallback(words);
    this.selectionLine.set(lineArr[lo] ?? null);
    this.selectionEndLine.set(lineArr[hi] ?? null);
  }

  private computeWordLinesFallback(words: WordBox[]): number[] {
    if (words.length === 0) return [];
    const lines: number[] = new Array(words.length).fill(1);
    const ordered = words
      .map((w, i) => ({ i, yMid: (w[1] + w[3]) * 0.5, h: Math.max(0.004, w[3] - w[1]), x0: w[0] }))
      .sort((a, b) => a.yMid - b.yMid || a.x0 - b.x0);
    let lineNo = 0;
    let curY: number | null = null;
    let curH = 0.01;
    for (const item of ordered) {
      if (curY === null || Math.abs(item.yMid - curY) > Math.max(curH, item.h) * 0.55) {
        lineNo += 1;
        curY = item.yMid;
        curH = item.h;
      } else {
        curY = curY * 0.6 + item.yMid * 0.4;
        curH = Math.max(curH, item.h);
      }
      lines[item.i] = lineNo;
    }
    return lines;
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
        const lines = this.pageWordLinesMap()[pageNum];
        const lineArr = lines && lines.length === words.length ? lines : this.computeWordLinesFallback(words);
        const firstRect = Array.isArray(rects) ? rects.find((r) => Array.isArray(r) && r.length >= 4) : undefined;
        if (firstRect) {
          const [rx0, ry0, rx1, ry1] = firstRect;
          const rMidY = (ry0 + ry1) * 0.5;
          let bestIdx = -1;
          let bestScore = Number.POSITIVE_INFINITY;
          for (let i = 0; i < words.length; i++) {
            const [wx0, wy0, wx1, wy1] = words[i];
            const overlapX = Math.min(rx1, wx1) - Math.max(rx0, wx0);
            const overlapY = Math.min(ry1, wy1) - Math.max(ry0, wy0);
            if (overlapX > 0 && overlapY > 0) {
              return lineArr[i] ?? null;
            }
            const dy = Math.abs((wy0 + wy1) * 0.5 - rMidY);
            const dx = wx0 < rx0 ? rx0 - wx0 : wx0 > rx1 ? wx0 - rx1 : 0;
            const score = dy * 4 + dx;
            if (score < bestScore) {
              bestScore = score;
              bestIdx = i;
            }
          }
          if (bestIdx >= 0 && bestScore < 0.08) return lineArr[bestIdx] ?? null;
        }
        const raw = (text ?? '').trim();
        if (raw) {
          const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
          const tokens = raw.split(/\s+/).map(norm).filter(Boolean).slice(0, 4);
          if (tokens.length > 0) {
            for (let i = 0; i <= words.length - tokens.length; i++) {
              let ok = true;
              for (let j = 0; j < tokens.length; j++) {
                if (!norm(words[i + j][4]).includes(tokens[j])) {
                  ok = false;
                  break;
                }
              }
              if (ok) return lineArr[i] ?? null;
            }
          }
        }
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
    const pad = 0.004;
    for (let i = 0; i < words.length; i++) {
      const [x0, y0, x1, y1] = words[i];
      if (nx >= x0 - pad && nx <= x1 + pad && ny >= y0 - pad && ny <= y1 + pad) return i;
    }
    if (requireNearWord) {
      // Only start a drag if pointer is within roughly one line height of a word box edge.
      let bestIdx = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < words.length; i++) {
        const [x0, y0, x1, y1] = words[i];
        const dx = nx < x0 ? x0 - nx : nx > x1 ? nx - x1 : 0;
        const dy = ny < y0 ? y0 - ny : ny > y1 ? ny - y1 : 0;
        if (dx <= 0.035 && dy <= 0.022) {
          const dist = dx + dy * 1.5;
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
          }
        }
      }
      return bestIdx;
    }
    // Dragging: prefer a word on the same line (staying in the same column if overshooting a short line).
    let sameLineLeftIdx = -1;
    let sameLineLeftGap = Number.POSITIVE_INFINITY;
    let sameLineAnyIdx = -1;
    let sameLineAnyGap = Number.POSITIVE_INFINITY;
    for (let i = 0; i < words.length; i++) {
      const [x0, y0, x1, y1] = words[i];
      const linePad = Math.max(0.005, (y1 - y0) * 0.45);
      if (ny >= y0 - linePad && ny <= y1 + linePad) {
        if (x1 <= nx + pad) {
          const gap = nx - x1;
          if (gap < sameLineLeftGap) {
            sameLineLeftGap = gap;
            sameLineLeftIdx = i;
          }
        }
        const dx = nx < x0 ? x0 - nx : nx > x1 ? nx - x1 : 0;
        if (dx < sameLineAnyGap) {
          sameLineAnyGap = dx;
          sameLineAnyIdx = i;
        }
      }
    }
    if (sameLineLeftIdx >= 0 && sameLineLeftGap <= 0.35) return sameLineLeftIdx;
    if (sameLineAnyIdx >= 0 && sameLineAnyGap <= 0.12) return sameLineAnyIdx;
    // Fallback: closest word by box edge distance (strongly weighted vertically).
    let bestIdx = -1;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let i = 0; i < words.length; i++) {
      const [x0, y0, x1, y1] = words[i];
      const dx = nx < x0 ? x0 - nx : nx > x1 ? nx - x1 : 0;
      const dy = ny < y0 ? y0 - ny : ny > y1 ? ny - y1 : 0;
      const score = dy * 4.5 + dx;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  private mergeLineRects(boxes: WordBox[]): number[][] {
    const merged: number[][] = [];
    for (const [x0, y0, x1, y1] of boxes) {
      const prev = merged[merged.length - 1];
      if (prev) {
        const maxH = Math.max(prev[3] - prev[1], y1 - y0);
        if (
          Math.abs((prev[1] + prev[3]) * 0.5 - (y0 + y1) * 0.5) <= maxH * 0.65 &&
          x0 >= prev[0] - 0.02 &&
          x0 <= prev[2] + maxH * 1.5
        ) {
          prev[0] = Math.min(prev[0], x0);
          prev[1] = Math.min(prev[1], y0);
          prev[2] = Math.max(prev[2], x1);
          prev[3] = Math.max(prev[3], y1);
          continue;
        }
      }
      merged.push([x0, y0, x1, y1]);
    }
    return merged;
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
    try {
      await navigator.clipboard.writeText(txt);
      this.toast.show('Copied selection', 'success');
    } catch {
      this.toast.show('Copy failed', 'error');
    }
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
    queueMicrotask(() => {
      const ta = this.annNoteTextarea()?.nativeElement;
      if (ta) {
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    });
  }

  private async saveAnnotationNoteById(annId: string, note: string): Promise<void> {
    try {
      const res = await this.api.client.PATCH('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
        body: { note },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not save note'), 'error');
        return;
      }
      const sel = this.source();
      if (sel) await this.loadSourceContent(String(sel['id']));
    } catch {
      this.toast.show('Could not save note', 'error');
    }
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
      const res = await this.api.client.PATCH('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
        body: { note: this.annPopoverNote.trim() },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not save note'), 'error');
        return;
      }
      this.activeNoteAnnId.set('');
      this.annPopoverNote = '';
      const sel = this.source();
      if (sel) await this.loadSourceContent(String(sel['id']));
    } catch {
      this.toast.show('Could not save note', 'error');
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
        this.toast.show(extractError(res.error, 'Could not save highlight'), 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      if (this.loadedSourceId !== sourceId) return;
      await this.loadSourceContent(sourceId);
      if (this.loadedSourceId === sourceId && this.effectiveAutoMode() === 'note' && created) {
        this.openAnnNotePopover(created);
      }
    } catch {
      this.toast.show('Could not save highlight', 'error');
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
    try {
      const res = await this.api.client.GET('/api/sources/{ref}/text', { params: { path: { ref: sourceId } } });
      if (String(this.source()?.['id'] ?? '') !== sourceId || res.error || !res.data) return;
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
      const res = await this.api.client.POST('/api/annotations/{ann_id}/approve', {
        params: { path: { ann_id: annId } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not approve highlight'), 'error');
        return;
      }
      this.toast.show('Highlight promoted to yours', 'success');
      const sel = this.source();
      if (sel) await this.loadSourceContent(String(sel['id']));
    } catch {
      this.toast.show('Could not approve highlight', 'error');
    } finally {
      this.savingAnnPopover.set(false);
    }
  }

  async recolorAnnotation(annId: string, color: HlColor): Promise<void> {
    try {
      const res = await this.api.client.PATCH('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
        body: { color },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not recolor highlight'), 'error');
        return;
      }
      const sel = this.source();
      if (sel) await this.loadSourceContent(String(sel['id']));
    } catch {
      this.toast.show('Could not recolor highlight', 'error');
    }
  }

  async deleteAnnotation(annId: string): Promise<void> {
    this.confirmDeleteAnnId.set('');
    try {
      const res = await this.api.client.DELETE('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not delete highlight'), 'error');
        return;
      }
      if (this.activeNoteAnnId() === annId) this.activeNoteAnnId.set('');
      const sel = this.source();
      if (sel) await this.loadSourceContent(String(sel['id']));
    } catch {
      this.toast.show('Could not delete highlight', 'error');
    }
  }

  onAnnotationPrimaryAction(ann: Record<string, unknown>): void {
    this.activeNoteAnnId.set('');
    this.annotationAction.emit(ann);
  }

  capitalize(s: string): string {
    return s ? s[0].toUpperCase() + s.slice(1) : '';
  }
}

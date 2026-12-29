import { Component, ElementRef, afterRenderEffect, input, output, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { HighlightSegment } from '../core/search-highlight';

export interface SourceSearchDisplayHit {
  hit: {
    index: number;
    page: number | null;
    line: number | null;
    snippet: string;
    match_start: number;
    match_end: number;
    score?: number | null;
    cosine?: number | null;
  };
  segments: HighlightSegment[];
}

@Component({
  selector: 'lk-source-search-bar',
  standalone: true,
  imports: [FormsModule],
  template: `
    <section class="paper-search-panel" aria-label="Search in document">
      <form class="find-strip row" (ngSubmit)="submitSearch.emit()">
        <input
          #paperSearchInput
          type="search"
          [ngModel]="query()"
          (ngModelChange)="queryChange.emit($event)"
          name="paperSearchQ"
          class="grow"
          [placeholder]="placeholder()"
          aria-label="Search this document"
          (keydown)="inputKeydown.emit($event)"
        />
        @if (canUseEmbeddings()) {
          <label class="doc-embed-check" [title]="embeddingsToggleTitle()">
            <input
              type="checkbox"
              [checked]="embeddingsEnabled()"
              (change)="toggleEmbeddings.emit($any($event.target).checked)"
            />
            <span>{{ embeddingsToggleLabel() }}</span>
          </label>
        }
        @if (busy()) {
          <span class="muted search-count">Searching…</span>
        } @else if (timedOut()) {
          <span class="muted search-count">Timed out</span>
        } @else if (query().trim() && lastSearchedQuery() === query().trim()) {
          <span class="muted mono search-count">
            @if (total() > 0) {
              {{ activeHitIdx() + 1 }} / {{ hitsCount() }}@if (truncated()) {+} ({{ pagesMatched() }} {{ hasPdfPages() ? 'pp.' : 'lines' }})
            } @else {
              No matches
            }
            @if (searchMode() && searchMode() !== 'exact') {
              · {{ searchModeLabel() }}@if (usedEmbeddings() && searchMode() === 'lexical') { fallback}
            }
          </span>
          @if (unindexed() > 0) {
            @if (isManuscript()) {
              <span class="muted search-count" title="Manuscript embeddings run in memory and are bounded per document">
                {{ unindexed() }} blocks not embedded
              </span>
            } @else {
              <button type="button" class="link-btn search-unindexed-btn" (click)="openSettings.emit()">
                {{ unindexed() }} unindexed
              </button>
            }
          } @else if (usedEmbeddings() && searchMode() === 'lexical') {
            <button
              type="button"
              class="link-btn search-unindexed-btn"
              (click)="openSettings.emit()"
              title="Embeddings were unavailable or unindexed — open Settings"
            >
              Settings
            </button>
          }
        }
        @if (hitsCount() > 0) {
          <button type="button" class="ghost sm" (click)="stepHit.emit(-1)" title="Previous match (Shift+Enter or ↑)" aria-label="Previous match">‹</button>
          <button type="button" class="ghost sm" (click)="stepHit.emit(1)" title="Next match (Enter or ↓)" aria-label="Next match">›</button>
          <button
            type="button"
            class="ghost sm"
            [class.active-btn]="resultsOpen()"
            (click)="toggleResults.emit()"
          >
            Results
          </button>
        }
        @if (query().trim()) {
          <button type="button" class="ghost sm" (click)="clearSearch.emit()">Clear</button>
        }
        <button type="button" class="ghost sm" (click)="closeSearch.emit()" aria-label="Close search">✕</button>
      </form>

      @if (resultsOpen() && displayHits().length > 0) {
        <div class="search-results-list" role="listbox" aria-label="Search results">
          @for (dh of displayHits(); track dh.hit.index) {
            <button
              type="button"
              class="search-hit-row"
              role="option"
              [class.active]="activeHitIdx() === dh.hit.index"
              [attr.aria-selected]="activeHitIdx() === dh.hit.index"
              (click)="selectHit.emit(dh.hit.index)"
            >
              <span class="mono search-hit-loc">
                {{ formatLoc()(dh.hit) }}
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
                <span class="mono muted search-hit-score" [title]="hitScoreTitle()(dh.hit)">{{ formatScore()(dh.hit.score) }}</span>
              }
            </button>
          }
        </div>
      }
    </section>
  `,
  styles: [`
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
  `],
})
export class SourceSearchBarComponent {
  readonly query = input<string>('');
  readonly placeholder = input<string>('Search this document…');
  readonly canUseEmbeddings = input<boolean>(false);
  readonly embeddingsEnabled = input<boolean>(false);
  readonly embeddingsToggleTitle = input<string>('');
  readonly embeddingsToggleLabel = input<string>('Embeddings');
  readonly busy = input<boolean>(false);
  readonly timedOut = input<boolean>(false);
  readonly lastSearchedQuery = input<string>('');
  readonly total = input<number>(0);
  readonly hitsCount = input<number>(0);
  readonly truncated = input<boolean>(false);
  readonly pagesMatched = input<number>(0);
  readonly hasPdfPages = input<boolean>(false);
  readonly searchMode = input<string>('');
  readonly searchModeLabel = input<string>('');
  readonly usedEmbeddings = input<boolean>(false);
  readonly unindexed = input<number>(0);
  readonly isManuscript = input<boolean>(false);
  readonly activeHitIdx = input<number>(0);
  readonly resultsOpen = input<boolean>(false);
  readonly displayHits = input<SourceSearchDisplayHit[]>([]);
  readonly formatLoc = input.required<(hit: SourceSearchDisplayHit['hit']) => string>();
  readonly formatScore = input.required<(score: number) => string>();
  readonly hitScoreTitle = input.required<(hit: SourceSearchDisplayHit['hit']) => string>();
  readonly focusTick = input<number>(0);

  readonly queryChange = output<string>();
  readonly submitSearch = output<void>();
  readonly toggleEmbeddings = output<boolean>();
  readonly openSettings = output<void>();
  readonly stepHit = output<number>();
  readonly toggleResults = output<void>();
  readonly clearSearch = output<void>();
  readonly closeSearch = output<void>();
  readonly selectHit = output<number>();
  readonly inputKeydown = output<KeyboardEvent>();

  private readonly inputRef = viewChild<ElementRef<HTMLInputElement>>('paperSearchInput');
  private lastFocusedTick = 0;

  constructor() {
    afterRenderEffect(() => {
      const tick = this.focusTick();
      const el = this.inputRef()?.nativeElement;
      if (tick > 0 && tick !== this.lastFocusedTick && el) {
        this.lastFocusedTick = tick;
        el.focus();
        el.select();
      }
    });
  }

  focusInput(): void {
    const el = this.inputRef()?.nativeElement;
    if (el) {
      el.focus();
      el.select();
    }
  }
}

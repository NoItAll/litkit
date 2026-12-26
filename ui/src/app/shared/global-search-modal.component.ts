import { Component, ElementRef, HostListener, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { ApiService } from '../core/api.service';
import { CiteModalService } from '../core/cite-modal.service';
import { EventsService } from '../core/events.service';
import { FocusTrapDirective } from '../core/focus-trap';
import {
  GlobalSearchService,
  formatSearchModeLabel,
  formatSearchScoreTitle,
  formatSearchToggleLabel,
} from '../core/global-search.service';
import { ToastService } from '../core/toast.service';
import { extractError } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';

export type SearchHitCategory = 'all' | 'source' | 'chunk' | 'item' | 'note' | 'figure';

export interface HighlightSegment {
  text: string;
  match: boolean;
}

export function searchHitCategory(hit: Record<string, unknown>): Exclude<SearchHitCategory, 'all'> {
  const ut = String(hit['unit_type'] ?? '').toLowerCase();
  if (ut === 'source' || ut === 'item' || ut === 'note' || ut === 'figure') return ut;
  return 'chunk';
}

export function searchHitTypeLabel(hit: Record<string, unknown>): string {
  const ut = String(hit['unit_type'] ?? '').toLowerCase();
  const uk = String(hit['unit_kind'] ?? '').toLowerCase();
  if (ut === 'source') return uk === 'transcript' ? 'Transcript' : 'Paper';
  if (ut === 'chunk') return uk === 'line' ? 'Transcript' : 'Passage';
  if (ut === 'item') return uk ? `Claim · ${uk}` : 'Claim';
  if (ut === 'note') return 'Note';
  if (ut === 'figure') return uk === 'table' ? 'Table' : 'Figure';
  return ut || 'Match';
}

export function resolveSearchContextDefault(settings: Record<string, unknown> | null | undefined): boolean {
  if (!settings || settings['search_context_paragraphs'] === undefined) return true;
  return Boolean(settings['search_context_paragraphs']);
}

export function truncateContextParagraph(text: string, max = 280): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

export function buildHitSnippet(text: string, query: string, max = 360): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const qLow = String(query ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const cleanLow = clean.toLowerCase();
  let pos = qLow ? cleanLow.indexOf(qLow) : -1;
  if (pos < 0 && qLow) {
    const terms = qLow
      .split(/\s+/)
      .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
      .filter((t) => t.length >= 2)
      .sort((a, b) => b.length - a.length);
    for (const term of terms) {
      const idx = cleanLow.indexOf(term);
      if (idx >= 0) {
        pos = idx;
        break;
      }
    }
  }
  if (pos >= 0 && pos > max / 2) {
    let start = Math.max(0, pos - Math.floor(max / 3));
    const end = Math.min(clean.length, start + max - 2);
    if (end === clean.length) start = Math.max(0, end - (max - 1));
    const prefix = start > 0 ? '…' : '';
    const suffix = end < clean.length ? '…' : '';
    return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
  }
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

export function highlightSearchTerms(text: string, query: string): HighlightSegment[] {
  const src = String(text ?? '');
  if (!src) return [];
  const rawTerms = String(query ?? '')
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((t) => t.length >= 2);
  const terms = [...new Set(rawTerms)].sort((a, b) => b.length - a.length).slice(0, 8);
  if (terms.length === 0) return [{ text: src, match: false }];
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'giu');
  const parts = src.split(re);
  const out: HighlightSegment[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    out.push({ text: part, match: i % 2 === 1 });
  }
  return out.length > 0 ? out : [{ text: src, match: false }];
}

interface SourceRefMeta {
  id: string;
  slug: string;
  title: string;
  kind: string;
}

interface NoteRefMeta {
  id: string;
  slug: string;
  title: string;
}

interface DisplayHit {
  raw: Record<string, unknown>;
  key: string;
  category: Exclude<SearchHitCategory, 'all'>;
  typeLabel: string;
  segments: HighlightSegment[];
  prevSnippet: string;
  nextSnippet: string;
}

@Component({
  selector: 'lk-global-search-modal',
  standalone: true,
  imports: [FormsModule, FocusTrapDirective],
  template: `
    @if (searchSvc.isOpen()) {
      <div class="gs-backdrop" (click)="close()">
        <section
          class="gs-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Global workspace search"
          lkFocusTrap
          [trapEscape]="true"
          (escapeClose)="close()"
          (click)="$event.stopPropagation()"
          (keydown)="onModalKeydown($event)"
        >
          <form class="gs-head" (ngSubmit)="runSearch()">
            <svg class="gs-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
              <circle cx="7" cy="7" r="4.5" />
              <path d="M10.5 10.5L14 14" />
            </svg>
            <input
              #queryInput
              type="text"
              role="combobox"
              aria-autocomplete="list"
              [attr.aria-expanded]="displayHits().length > 0"
              aria-controls="gs-results-list"
              [attr.aria-activedescendant]="activeOptionId()"
              class="gs-input"
              [ngModel]="query()"
              (ngModelChange)="query.set($event)"
              (keydown)="onInputKeydown($event)"
              name="globalSearchQ"
              [placeholder]="searchSvc.workspaceEmbeddings() ? 'Search papers, transcripts, claims, and notes (embeddings)…' : 'Keyword search papers, transcripts, claims, and notes…'"
              aria-label="Search workspace"
              autocomplete="off"
              data-autofocus
            />
            @if (query()) {
              <button type="button" class="ghost sm" (click)="clearQuery()" aria-label="Clear query" title="Clear">Clear</button>
            }
            <button type="submit" class="primary sm" [disabled]="!query().trim() || loading()">
              {{ loading() ? 'Searching…' : 'Search' }}
            </button>
            <button type="button" class="ghost sm" (click)="close()" aria-label="Close search">✕</button>
          </form>

          <div class="gs-controls">
            <div class="gs-toggles">
              <label class="gs-check" [title]="embeddingsToggleTitle()">
                <input
                  type="checkbox"
                  [checked]="searchSvc.workspaceEmbeddings()"
                  (change)="onToggleEmbeddings($any($event.target).checked)"
                />
                <span>{{ embeddingsToggleLabel() }}</span>
              </label>
              <label class="gs-check" title="Include the preceding and following paragraph for matched source passages">
                <input
                  type="checkbox"
                  [checked]="includeContext()"
                  (change)="onToggleContext($any($event.target).checked)"
                />
                <span>Surrounding paragraphs</span>
              </label>
              <label class="gs-check" title="Skip rejected and retracted claims">
                <input
                  type="checkbox"
                  [checked]="activeOnly()"
                  (change)="onToggleActiveOnly($any($event.target).checked)"
                />
                <span>Active only</span>
              </label>
            </div>

            @if (hasSearched() && !timedOut()) {
              <div class="gs-meta muted">
                <span class="mono">{{ searchModeLabel() }}</span>
                @if (lastSearchUsedEmbeddings() && searchMode() === 'lexical') {
                  <span title="Embeddings were unavailable or unindexed — fell back to keyword search">
                    (fallback · <button type="button" class="link-btn tiny-link" (click)="openSettings()">Settings</button>)
                  </span>
                }
                <span> · {{ displayHits().length }}@if (category() !== 'all') { / {{ hits().length }}} hit{{ displayHits().length === 1 ? '' : 's' }}</span>
                @if (unindexed() > 0) {
                  <span> · </span>
                  <button type="button" class="link-btn tiny-link" (click)="openSettings()">
                    {{ unindexed() }} unindexed
                  </button>
                }
              </div>
            }
          </div>

          @if (hits().length > 0) {
            <div class="gs-cats" role="tablist" aria-label="Filter results by type">
              @for (tab of categoryTabs(); track tab.key) {
                <button
                  type="button"
                  role="tab"
                  class="pill"
                  [class.active]="category() === tab.key"
                  [attr.aria-selected]="category() === tab.key"
                  (click)="selectCategory(tab.key)"
                >
                  {{ tab.label }} <span class="mono muted">{{ tab.count }}</span>
                </button>
              }
            </div>
          }

          <div #resultsBox id="gs-results-list" class="gs-results" role="listbox" aria-label="Search results">
            @if (loading() && hits().length === 0) {
              <div class="gs-empty muted">Searching workspace…</div>
            } @else if (timedOut()) {
              <div class="gs-empty">Search timed out. Try a shorter or more specific query.</div>
            } @else if (!hasSearched()) {
              <div class="gs-empty">
                <p class="gs-empty-lead">Search across your Research library, claims, and notes.</p>
                <p class="muted gs-empty-sub">
                  Press <kbd>Enter</kbd> to search. Matched passages include their preceding and following paragraphs by default.
                </p>
              </div>
            } @else if (displayHits().length === 0) {
              <div class="gs-empty muted">
                No matches for “{{ lastQuery() }}”@if (category() !== 'all') { in this category}.
              </div>
            } @else {
              @for (dh of displayHits(); track dh.key; let i = $index) {
                <div
                  [id]="'gs-opt-' + i"
                  class="gs-hit"
                  [class.active]="selectedIdx() === i"
                  [attr.data-hit-idx]="i"
                  role="option"
                  tabindex="-1"
                  [attr.aria-selected]="selectedIdx() === i"
                  (mouseenter)="selectedIdx.set(i)"
                  (click)="openHit(dh.raw)"
                >
                  <div class="gs-hit-head">
                    <div class="gs-hit-left">
                      <span class="chip gs-type-chip" [attr.data-cat]="dh.category">{{ dh.typeLabel }}</span>
                      <span class="gs-hit-source" [title]="hitLocationTitle(dh.raw)">{{ hitLocationTitle(dh.raw) }}</span>
                      @if (hitLocationLoc(dh.raw); as loc) {
                        <span class="mono muted gs-hit-loc">{{ loc }}</span>
                      }
                      @if (dh.raw['section']) {
                        <span class="muted gs-hit-sec">· {{ dh.raw['section'] }}</span>
                      }
                    </div>
                    <div class="gs-hit-right">
                      @if (dh.raw['score'] !== undefined && dh.raw['score'] !== null) {
                        <span class="mono muted gs-hit-score" [title]="scoreTitle(dh.raw)">{{ formatScore(dh.raw['score']) }}</span>
                      }
                      @if (canOpenInReader(dh.raw)) {
                        <button
                          type="button"
                          class="link-btn tiny-link"
                          (click)="openInReader($event, dh.raw)"
                          title="Open directly in Reader"
                        >
                          Reader →
                        </button>
                      }
                    </div>
                  </div>

                  @if (includeContext() && dh.prevSnippet) {
                    <div class="gs-ctx gs-ctx-prev">
                      <span class="gs-ctx-lbl">Before</span>
                      <span>{{ dh.prevSnippet }}</span>
                    </div>
                  }

                  <div class="gs-hit-body">
                    @for (seg of dh.segments; track $index) {
                      @if (seg.match) {
                        <mark class="gs-mark">{{ seg.text }}</mark>
                      } @else {
                        <span>{{ seg.text }}</span>
                      }
                    }
                  </div>

                  @if (includeContext() && dh.nextSnippet) {
                    <div class="gs-ctx gs-ctx-next">
                      <span class="gs-ctx-lbl">After</span>
                      <span>{{ dh.nextSnippet }}</span>
                    </div>
                  }
                </div>
              }
            }
          </div>

          <footer class="gs-foot muted">
            <span><kbd>↑</kbd><kbd>↓</kbd> navigate · <kbd>Enter</kbd> open · <kbd>Esc</kbd> close</span>
            <span><kbd>{{ everywhereShortcut }}</kbd> across library · <kbd>{{ pageShortcut }}</kbd> current page</span>
          </footer>
        </section>
      </div>
    }
  `,
  styles: [`
    .gs-backdrop {
      position: fixed;
      inset: 0;
      z-index: 95;
      background: var(--backdrop, rgba(36, 27, 21, 0.42));
      backdrop-filter: blur(2px);
      display: flex;
      align-items: flex-start;
      justify-content: center;
      padding: 6vh 1rem 2rem;
    }
    .gs-modal {
      width: min(780px, 95vw);
      max-height: 82vh;
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      box-shadow: 0 22px 54px rgba(0, 0, 0, 0.28);
      overflow: hidden;
    }
    .gs-head {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.7rem 0.85rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
    }
    .gs-head:focus-within {
      box-shadow: inset 0 -2px 0 var(--accent);
    }
    .gs-icon { color: var(--muted); flex: 0 0 auto; }
    .gs-input {
      flex: 1 1 auto;
      min-width: 0;
      border: 0;
      background: transparent;
      font-size: 0.96rem;
      padding: 0.2rem 0.15rem;
      color: var(--text);
    }
    .gs-input:focus { outline: none; box-shadow: none; }
    .gs-controls {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.5rem 0.9rem;
      padding: 0.45rem 0.85rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      font-size: 0.8rem;
    }
    .gs-toggles {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.85rem;
    }
    .gs-check {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      cursor: pointer;
      color: var(--text);
      user-select: none;
    }
    .gs-meta { font-size: 0.78rem; }
    .gs-cats {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.35rem;
      padding: 0.45rem 0.85rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
    }
    .gs-results {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      padding: 0.6rem 0.75rem;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .gs-empty {
      padding: 2.2rem 1rem;
      text-align: center;
      font-size: 0.88rem;
    }
    .gs-empty-lead { margin: 0 0 0.35rem; font-weight: 550; color: var(--text); }
    .gs-empty-sub { margin: 0; font-size: 0.82rem; }
    .gs-hit {
      display: flex;
      flex-direction: column;
      gap: 0.38rem;
      padding: 0.65rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
      cursor: pointer;
      transition: border-color 110ms ease, background-color 110ms ease;
    }
    .gs-hit:hover, .gs-hit.active {
      border-color: var(--accent);
      background: var(--surface);
    }
    .gs-hit-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      flex-wrap: wrap;
    }
    .gs-hit-left {
      display: flex;
      align-items: center;
      gap: 0.4rem;
      min-width: 0;
      flex: 1 1 auto;
      flex-wrap: wrap;
    }
    .gs-hit-right {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      flex: 0 0 auto;
    }
    .gs-type-chip { font-size: 0.71rem; }
    .gs-hit-source {
      font-size: 0.82rem;
      font-weight: 560;
      color: var(--text);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 340px;
    }
    .gs-hit-loc, .gs-hit-sec, .gs-hit-score { font-size: 0.75rem; }
    .gs-hit-sec {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 180px;
    }
    .gs-hit-body {
      font-family: var(--font-read);
      font-size: 0.88rem;
      line-height: 1.5;
      color: var(--text);
      padding-left: 0.6rem;
      border-left: 2px solid var(--accent);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .gs-ctx {
      display: flex;
      flex-direction: column;
      gap: 0.12rem;
      padding: 0.25rem 0.6rem;
      border-left: 2px solid var(--border-strong);
      font-family: var(--font-read);
      font-size: 0.79rem;
      line-height: 1.42;
      color: var(--muted);
      overflow-wrap: anywhere;
    }
    .gs-ctx-lbl {
      font-family: var(--font-ui);
      font-size: 0.66rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .gs-mark {
      background: var(--warn-bg);
      color: var(--text);
      padding: 0 0.12rem;
      border-radius: 2px;
      font-weight: 560;
    }
    .tiny-link { font-size: 0.76rem; }
    .gs-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.5rem;
      padding: 0.45rem 0.85rem;
      border-top: 1px solid var(--border);
      background: var(--surface-2);
      font-size: 0.74rem;
    }
    kbd {
      display: inline-block;
      padding: 0.05rem 0.32rem;
      border: 1px solid var(--border-strong);
      border-radius: 3px;
      background: var(--surface);
      font-family: var(--font-mono);
      font-size: 0.7rem;
      color: var(--text);
    }
  `],
})
export class GlobalSearchModalComponent {
  readonly searchSvc = inject(GlobalSearchService);
  private readonly api = inject(ApiService);
  private readonly ws = inject(WorkspaceStateService);
  private readonly citeModal = inject(CiteModalService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);

  readonly queryInput = viewChild<ElementRef<HTMLInputElement>>('queryInput');
  readonly resultsBox = viewChild<ElementRef<HTMLElement>>('resultsBox');

  readonly isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
  readonly everywhereShortcut = this.isMac ? '⌘⇧F' : 'Ctrl+Shift+F';
  readonly pageShortcut = this.isMac ? '⌘F' : 'Ctrl+F';
  readonly query = signal('');
  readonly lastQuery = signal('');
  readonly loading = signal(false);
  readonly hasSearched = signal(false);
  readonly timedOut = signal(false);
  readonly searchMode = signal('');
  readonly lastSearchUsedEmbeddings = signal(false);
  readonly unindexed = signal(0);
  readonly hits = signal<Record<string, unknown>[]>([]);
  readonly category = signal<SearchHitCategory>('all');
  readonly selectedIdx = signal(0);
  readonly includeContext = signal(true);
  readonly activeOnly = signal(false);
  private userToggledContext = false;

  readonly embeddingsToggleLabel = computed(() => formatSearchToggleLabel(this.ws.settings(), false));
  readonly embeddingsToggleTitle = computed(() =>
    this.embeddingsToggleLabel() === 'Embeddings only'
      ? 'Pure semantic embedding search (100% embeddings, configured in Settings); off = keyword BM25 only'
      : 'Combines keyword BM25 and semantic embeddings (weight configurable in Settings); off = keyword BM25 only',
  );
  readonly searchModeLabel = computed(() =>
    formatSearchModeLabel(this.searchMode() || (this.lastSearchUsedEmbeddings() ? 'hybrid' : 'lexical')),
  );

  private readonly sourceMap = signal<Record<string, SourceRefMeta>>({});
  private readonly noteMap = signal<Record<string, NoteRefMeta>>({});
  private metaLoaded = false;
  private metaLoading = false;
  private searchSeq = 0;

  readonly filteredHits = computed(() => {
    const cat = this.category();
    const list = this.hits();
    if (cat === 'all') return list;
    return list.filter((h) => searchHitCategory(h) === cat);
  });

  readonly displayHits = computed<DisplayHit[]>(() => {
    const q = this.lastQuery() || this.query();
    return this.filteredHits().map((h, i) => ({
      raw: h,
      key: `${String(h['unit_id'] ?? '')}:${i}`,
      category: searchHitCategory(h),
      typeLabel: searchHitTypeLabel(h),
      segments: highlightSearchTerms(buildHitSnippet(String(h['text'] ?? ''), q, 360), q),
      prevSnippet: h['prev_text'] ? truncateContextParagraph(String(h['prev_text']), 280) : '',
      nextSnippet: h['next_text'] ? truncateContextParagraph(String(h['next_text']), 280) : '',
    }));
  });

  readonly activeOptionId = computed(() => {
    const list = this.displayHits();
    const idx = this.selectedIdx();
    return idx >= 0 && idx < list.length ? `gs-opt-${idx}` : null;
  });

  readonly categoryTabs = computed(() => {
    const list = this.hits();
    const counts: Record<Exclude<SearchHitCategory, 'all'>, number> = {
      source: 0,
      chunk: 0,
      item: 0,
      note: 0,
      figure: 0,
    };
    let hasTranscriptSource = false;
    for (const h of list) {
      const cat = searchHitCategory(h);
      counts[cat] += 1;
      if (cat === 'source' && String(h['unit_kind'] ?? '').toLowerCase() === 'transcript') {
        hasTranscriptSource = true;
      }
    }
    const defs: Array<{ key: SearchHitCategory; label: string; count: number }> = [
      { key: 'all', label: 'All', count: list.length },
      { key: 'source', label: hasTranscriptSource ? 'Sources' : 'Papers', count: counts.source },
      { key: 'chunk', label: 'Passages', count: counts.chunk },
      { key: 'item', label: 'Claims', count: counts.item },
      { key: 'note', label: 'Notes', count: counts.note },
      { key: 'figure', label: 'Figures', count: counts.figure },
    ];
    return defs.filter((d) => d.key === 'all' || d.count > 0);
  });

  constructor() {
    effect(() => {
      const cfg = this.ws.settings();
      if (cfg && !this.userToggledContext) {
        this.includeContext.set(resolveSearchContextDefault(cfg));
      }
    });

    effect(() => {
      const open = this.searchSvc.isOpen();
      const tick = this.searchSvc.focusTick();
      if (open && tick > 0) {
        untracked(() => {
          if (this.ws.settingsOpen()) this.ws.closeSettings();
          if (!this.metaLoaded && !this.metaLoading) void this.loadLookupMeta();
          queueMicrotask(() => {
            const el = this.queryInput()?.nativeElement;
            if (el) {
              el.focus();
              el.select();
            }
          });
        });
      }
    });

    let lastRev = 0;
    effect(() => {
      const rev = this.events.revision();
      if (rev <= 0 || rev === lastRev) return;
      const prevRev = lastRev;
      lastRev = rev;
      untracked(() => {
        const tables = this.events.tablesSince(prevRev);
        if (this.metaLoaded && (tables === null || tables.includes('sources') || tables.includes('notes'))) {
          void this.loadLookupMeta();
        }
      });
    });
  }

  @HostListener('window:keydown', ['$event'])
  onGlobalKeydown(ev: KeyboardEvent): void {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (!(ev.metaKey || ev.ctrlKey) || ev.altKey) return;
    if (ev.key.toLowerCase() !== 'f') return;

    if (ev.shiftKey) {
      if (typeof document !== 'undefined' && document.querySelector('.mmd-fullscreen')) return;
      ev.preventDefault();
      this.searchSvc.open();
      return;
    }

    if (this.searchSvc.isOpen()) {
      ev.preventDefault();
      const el = this.queryInput()?.nativeElement;
      if (el) {
        el.focus();
        el.select();
      }
      return;
    }
    // Plain Ctrl/Cmd+F stays scoped to the current page (browser find) or active SourceViewer.
  }

  onInputKeydown(ev: KeyboardEvent): void {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      const q = this.query().trim();
      const items = this.displayHits();
      if (q && this.hasSearched() && q === this.lastQuery() && items.length > 0 && !this.loading()) {
        ev.preventDefault();
        const chosen = items[this.selectedIdx()] ?? items[0];
        if (chosen) this.openHit(chosen.raw);
      }
    }
  }

  onModalKeydown(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      return;
    }
    const items = this.displayHits();
    if (ev.key === 'ArrowDown' && items.length > 0) {
      ev.preventDefault();
      const next = (this.selectedIdx() + 1) % items.length;
      this.selectedIdx.set(next);
      this.scrollSelectedIntoView(next);
      this.queryInput()?.nativeElement.focus();
    } else if (ev.key === 'ArrowUp' && items.length > 0) {
      ev.preventDefault();
      const prev = (this.selectedIdx() - 1 + items.length) % items.length;
      this.selectedIdx.set(prev);
      this.scrollSelectedIntoView(prev);
      this.queryInput()?.nativeElement.focus();
    }
  }

  clearQuery(): void {
    ++this.searchSeq;
    this.query.set('');
    this.lastQuery.set('');
    this.loading.set(false);
    this.hasSearched.set(false);
    this.timedOut.set(false);
    this.searchMode.set('');
    this.lastSearchUsedEmbeddings.set(false);
    this.unindexed.set(0);
    this.hits.set([]);
    this.category.set('all');
    this.selectedIdx.set(0);
    this.queryInput()?.nativeElement.focus();
  }

  onToggleContext(val: boolean): void {
    this.userToggledContext = true;
    this.includeContext.set(val);
    if ((this.hasSearched() || this.loading()) && this.query().trim()) void this.runSearch(true);
  }

  onToggleActiveOnly(val: boolean): void {
    this.activeOnly.set(val);
    if ((this.hasSearched() || this.loading()) && this.query().trim()) void this.runSearch(true);
  }

  onToggleEmbeddings(val: boolean): void {
    this.searchSvc.setWorkspaceEmbeddings(val);
    if ((this.hasSearched() || this.loading()) && this.query().trim()) void this.runSearch(true);
  }

  selectCategory(cat: SearchHitCategory): void {
    this.category.set(cat);
    this.selectedIdx.set(0);
  }

  close(): void {
    this.searchSvc.close();
  }

  openSettings(): void {
    this.close();
    this.ws.openSettings();
  }

  async runSearch(preserveCategory = false): Promise<void> {
    const q = this.query().trim();
    if (!q) return;
    const seq = ++this.searchSeq;
    this.loading.set(true);
    this.timedOut.set(false);
    const useEmbeddings = this.searchSvc.workspaceEmbeddings();
    try {
      const res = await this.api.client.GET('/api/search', {
        params: {
          query: {
            q,
            limit: 50,
            lexical: !useEmbeddings,
            semantic: useEmbeddings,
            active_only: this.activeOnly(),
            context: this.includeContext(),
          },
        },
      });
      if (seq !== this.searchSeq) return;
      if (res.error) {
        this.toast.show(extractError(res.error, 'Search failed'), 'error');
        return;
      }
      const data = (res.data ?? {}) as {
        mode?: string;
        hits?: Record<string, unknown>[];
        unindexed?: number;
        timed_out?: boolean;
      };
      const nextHits = data.hits ?? [];
      this.searchMode.set(String(data.mode ?? ''));
      this.lastSearchUsedEmbeddings.set(useEmbeddings);
      this.hits.set(nextHits);
      this.unindexed.set(Number(data.unindexed ?? 0));
      this.timedOut.set(Boolean(data.timed_out));
      this.lastQuery.set(q);
      this.hasSearched.set(true);
      const curCat = this.category();
      if (!preserveCategory || (curCat !== 'all' && !nextHits.some((h) => searchHitCategory(h) === curCat))) {
        this.category.set('all');
      }
      this.selectedIdx.set(0);
    } catch {
      if (seq === this.searchSeq) {
        this.toast.show('Search failed', 'error');
      }
    } finally {
      if (seq === this.searchSeq) this.loading.set(false);
    }
  }

  hitLocationTitle(h: Record<string, unknown>): string {
    const ut = String(h['unit_type'] ?? '');
    const refId = String(h['ref_id'] ?? '');
    const sid = String(h['source_id'] ?? '');
    if (ut === 'note') {
      const n = this.noteMap()[refId];
      return n ? n.title : refId;
    }
    if (sid) {
      const s = this.sourceMap()[sid];
      if (s) return s.title || s.slug;
    }
    return refId || sid;
  }

  private isTranscriptHit(h: Record<string, unknown>): boolean {
    const sid = String(h['source_id'] ?? '');
    const kind = this.sourceMap()[sid]?.kind ?? '';
    return kind === 'transcript' || String(h['unit_kind'] ?? '') === 'line';
  }

  hitLocationLoc(h: Record<string, unknown>): string {
    const pg = Number(h['page'] ?? 0);
    if (!Number.isFinite(pg) || pg <= 0) return '';
    return this.isTranscriptHit(h) ? `l. ${pg}` : `p. ${pg}`;
  }

  canOpenInReader(h: Record<string, unknown>): boolean {
    const ut = String(h['unit_type'] ?? '');
    if (ut === 'note' || ut === 'source') return false;
    const sid = String(h['source_id'] ?? '');
    return Boolean(sid && this.sourceMap()[sid]?.slug);
  }

  openInReader(ev: Event, h: Record<string, unknown>): void {
    ev.stopPropagation();
    const sid = String(h['source_id'] ?? '');
    const slug = this.sourceMap()[sid]?.slug;
    if (!slug) return;
    const pg = Number(h['page'] ?? 0);
    this.close();
    this.citeModal.close();
    if (Number.isFinite(pg) && pg > 0) {
      const qp = this.isTranscriptHit(h) ? { line: Math.floor(pg) } : { page: Math.floor(pg) };
      void this.router.navigate(['/sources', slug], { queryParams: qp });
    } else {
      void this.router.navigate(['/sources', slug]);
    }
  }

  openHit(h: Record<string, unknown>): void {
    const ut = String(h['unit_type'] ?? '');
    const refId = String(h['ref_id'] ?? '');
    const sid = String(h['source_id'] ?? '');
    const text = String(h['text'] ?? '');
    this.close();
    if (ut === 'source') {
      this.citeModal.close();
      const targetId = sid || refId;
      const slug = this.sourceMap()[targetId]?.slug;
      if (slug) {
        void this.router.navigate(['/sources', slug]);
      } else if (targetId) {
        void this.resolveAndOpenSource(targetId);
      }
      return;
    }
    if (ut === 'note') {
      this.citeModal.close();
      const slug = this.noteMap()[refId]?.slug;
      if (slug) {
        void this.router.navigate(['/notes', slug]);
      } else if (refId) {
        void this.resolveAndOpenNote(refId);
      }
      return;
    }
    if (ut === 'item' && refId) {
      this.citeModal.openItem(refId);
      return;
    }
    if (sid) {
      const pg = Number(h['page'] ?? 0);
      const isTr = this.isTranscriptHit(h);
      this.citeModal.openSource(sid, {
        page: !isTr && Number.isFinite(pg) && pg > 0 ? Math.floor(pg) : undefined,
        blockId: (ut === 'chunk' || ut === 'figure') && refId ? refId : undefined,
        quote: text.slice(0, 260),
      });
      return;
    }
    if (refId) this.citeModal.openTarget(refId);
  }

  private async resolveAndOpenSource(refId: string): Promise<void> {
    try {
      const res = await this.api.client.GET('/api/sources/{ref}', { params: { path: { ref: refId } } });
      const data = res.data as Record<string, unknown> | undefined;
      const slug = String(data?.['slug'] ?? refId);
      void this.router.navigate(['/sources', slug]);
    } catch {
      void this.router.navigate(['/sources', refId]);
    }
  }

  private async resolveAndOpenNote(refId: string): Promise<void> {
    try {
      const res = await this.api.client.GET('/api/notes/{ref}', { params: { path: { ref: refId } } });
      const data = res.data as Record<string, unknown> | undefined;
      const slug = String(data?.['slug'] ?? refId);
      void this.router.navigate(['/notes', slug]);
    } catch {
      void this.router.navigate(['/notes', refId]);
    }
  }

  formatScore(score: unknown): string {
    const n = Number(score);
    return Number.isFinite(n) ? n.toFixed(2) : String(score ?? '');
  }

  scoreTitle(hit: Record<string, unknown>): string {
    return formatSearchScoreTitle(hit['score'], hit['mode'] ?? this.searchMode(), hit['cosine']);
  }

  private scrollSelectedIntoView(idx: number): void {
    queueMicrotask(() => {
      const box = this.resultsBox()?.nativeElement;
      const el = box?.querySelector<HTMLElement>(`[data-hit-idx="${idx}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    });
  }

  private async loadLookupMeta(): Promise<void> {
    this.metaLoading = true;
    try {
      const [sRes, nRes] = await Promise.all([
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
        this.api.client.GET('/api/notes'),
      ]);
      let ok = true;
      if (sRes.data) {
        const map: Record<string, SourceRefMeta> = {};
        for (const s of sRes.data as Record<string, unknown>[]) {
          const id = String(s['id'] ?? '');
          if (!id) continue;
          map[id] = {
            id,
            slug: String(s['slug'] ?? id),
            title: String(s['title'] || s['slug'] || id),
            kind: String(s['kind'] ?? 'paper'),
          };
        }
        this.sourceMap.set(map);
      } else {
        ok = false;
      }
      if (nRes.data) {
        const map: Record<string, NoteRefMeta> = {};
        for (const n of nRes.data as Record<string, unknown>[]) {
          const id = String(n['id'] ?? '');
          const slug = String(n['slug'] ?? '');
          const title = String(n['title'] || slug || id);
          if (id) map[id] = { id, slug: slug || id, title };
          if (slug) map[slug] = { id: id || slug, slug, title };
        }
        this.noteMap.set(map);
      } else {
        ok = false;
      }
      if (ok) this.metaLoaded = true;
    } catch {
      // Allow retry on next modal open
    } finally {
      this.metaLoading = false;
    }
  }
}

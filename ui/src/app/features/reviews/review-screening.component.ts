import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AbstractPreview, buildAbstractPreview } from '../../core/abstract-preview';
import { asRecord } from '../../core/ui-utils';
import { SourceCardComponent } from '../../shared/source-card.component';
import {
  ScreeningStatus,
  StatusIconMeta,
  buildScopeCollectionOptions,
  formatSourceAuthorsShort,
  statusIconMeta,
} from './review-helpers';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';
import { ReviewsStore } from './reviews.store';

const UNDECIDED_STATUS: ScreeningStatus = {
  decision: '',
  owner: '',
  reason: '',
  label: 'Undecided',
  cssClass: 'undecided',
  proposalId: '',
};

@Component({
  selector: 'lk-review-screening',
  standalone: true,
  imports: [FormsModule, SourceCardComponent],
  template: `
    @let revId = store.activeReviewId();
    @let qLabels = store.activeReviewQuestionLabels();
    @let incCrit = store.activeReviewIncludeCriteria();
    @let excCrit = store.activeReviewExcludeCriteria();
    @let activeCols = store.activeScopeCollections();
    @let screenable = store.screenableCandidates().length;
    @let stats = store.screeningStats();

    <section class="card quiet-card">
      <div class="row between mb-sm">
        <div>
          <h3>Scope &amp; Criteria</h3>
          @if (qLabels.length > 0) {
            <ul class="clean-list">
              @for (q of qLabels; track $index) {
                <li class="prose-sm">{{ q }}</li>
              }
            </ul>
          } @else {
            <p class="muted mb-0">No research questions defined yet. Click <strong>Config</strong> to add RQs and criteria.</p>
          }
        </div>
        <div class="row nowrap">
          @if (store.screeningReview() && store.screeningReviewId() === revId) {
            <span class="muted tiny-txt" aria-live="polite">
              @if (store.screenProgress(); as sp) {
                Screening {{ sp.current }} of {{ sp.total }} ({{ sp.included }} incl. / {{ sp.excluded }} excl.)…
              } @else {
                Screening…
              }
            </span>
            <button type="button" class="ghost sm danger-text" (click)="store.stopReviewScreen()">Stop</button>
          } @else if (store.screeningReview()) {
            <span class="muted tiny-txt" aria-live="polite">
              Screening another review@if (store.screenProgress(); as sp) { ({{ sp.current }}/{{ sp.total }})}…
            </span>
            <button type="button" class="ghost sm danger-text" (click)="store.stopReviewScreen()">Stop</button>
          } @else {
            <button
              type="button"
              (click)="store.requestBatchConfirm('screen_abstracts')"
              [disabled]="screenable === 0 || store.launchingJob()"
              [title]="screenable === 0
                ? 'All sources have been screened or decided'
                : 'Screen ' + screenable + ' undecided source(s) from title and abstract (when in doubt, includes)'"
            >
              Screen abstracts ({{ screenable }})
            </button>
          }
        </div>
      </div>

      @if (incCrit.length > 0 || excCrit.length > 0) {
        <div class="criteria-grid">
          <div>
            <div class="crit-label ok-text">Include if</div>
            <ul class="clean-list muted">
              @for (c of incCrit; track $index) {
                <li>{{ c }}</li>
              }
            </ul>
          </div>
          <div>
            <div class="crit-label danger-text">Exclude if</div>
            <ul class="clean-list muted">
              @for (c of excCrit; track $index) {
                <li>{{ c }}</li>
              }
            </ul>
          </div>
        </div>
      }

      @if (store.collections().length > 0 || activeCols.length > 0) {
        <div class="scope-bar row" role="group" aria-label="Restrict screening to collections">
          <span class="label">Collection scope:</span>
          <button
            type="button"
            class="pill"
            [class.active]="activeCols.length === 0"
            [attr.aria-pressed]="activeCols.length === 0"
            [disabled]="store.mutating()"
            (click)="store.setReviewScopeCollections([])"
          >
            All sources
          </button>
          @for (col of scopeCollectionOptions(); track col.name) {
            <button
              type="button"
              class="pill"
              [class.active]="activeCols.includes(col.name)"
              [attr.aria-pressed]="activeCols.includes(col.name)"
              [disabled]="store.mutating()"
              [title]="col.path"
              (click)="store.toggleReviewScopeCollection(col.name)"
            >
              {{ col.path }}
            </button>
          }
          @if (store.outOfScopeDecidedCount() > 0) {
            <span
              class="muted sub-meta out-of-scope-note"
              title="Human include/exclude decisions outside the selected collection(s) are preserved."
            >
              +{{ store.outOfScopeDecidedCount() }} decided outside scope
            </span>
          }
        </div>
      }
    </section>

    <div class="row between mb-sm screen-toolbar">
      <div class="row">
        <input
          type="search"
          [ngModel]="store.screenFilter()"
          (ngModelChange)="store.screenFilter.set($event)"
          name="sfilter"
          placeholder="Filter by title, author, slug, year…"
          class="filter-input"
        />
        <button
          type="button"
          class="pill"
          [class.active]="store.undecidedOnly()"
          [attr.aria-pressed]="store.undecidedOnly()"
          (click)="store.toggleUndecidedOnly()"
        >
          Undecided only
        </button>
        <button
          type="button"
          class="pill"
          [class.active]="store.showAbstracts()"
          [attr.aria-pressed]="store.showAbstracts()"
          (click)="store.toggleShowAbstracts()"
        >
          {{ store.showAbstracts() ? 'Abstracts: On' : 'Abstracts: Off' }}
        </button>
        <div class="row stat-pills" role="group" aria-label="Filter by screening status">
          <button type="button" class="pill" [class.active]="store.screenStatusFilter() === 'included'" (click)="store.toggleStatusFilter('included')">
            {{ stats.included }} included
          </button>
          <button type="button" class="pill" [class.active]="store.screenStatusFilter() === 'excluded'" (click)="store.toggleStatusFilter('excluded')">
            {{ stats.excluded }} excluded
          </button>
          <button type="button" class="pill" [class.active]="store.screenStatusFilter() === 'proposed'" (click)="store.toggleStatusFilter('proposed')">
            {{ stats.proposed }} proposed
          </button>
          <button type="button" class="pill" [class.active]="store.screenStatusFilter() === 'undecided'" (click)="store.toggleStatusFilter('undecided')">
            {{ stats.undecided }} undecided
          </button>
        </div>
      </div>
      <span class="muted kbd-hint" title="Keyboard shortcuts when not typing in an input">
        Keys: <kbd>j</kbd>/<kbd>k</kbd> move · <kbd>i</kbd> include · <kbd>e</kbd> exclude · <kbd>m</kbd> maybe
      </span>
    </div>

    <div class="status-legend muted" aria-label="Screening status legend">
      <span class="legend-item"><span class="status-icon legend-dot included" aria-hidden="true">✓</span><span>Included (yours)</span></span>
      <span class="legend-item"><span class="status-icon legend-dot excluded" aria-hidden="true">✗</span><span>Excluded (yours)</span></span>
      <span class="legend-item"><span class="status-icon legend-dot proposed-include" aria-hidden="true">✓</span><span>Dashed amber = AI proposal</span></span>
      <span class="legend-item"><span class="status-icon legend-dot undecided" aria-hidden="true">○</span><span>Undecided</span></span>
    </div>
    <div class="sr-only" aria-live="polite">{{ store.focusedRowAnnouncement() }}</div>

    @if (store.filteredCandidates().length === 0) {
      @if (store.papers().length === 0) {
        <div class="empty">No candidate sources in the workspace yet.</div>
      } @else if (store.scopedPapers().length === 0 && activeCols.length > 0) {
        <div class="empty">
          No sources in the selected collection scope.
          <button type="button" class="sm ml-xs" (click)="store.setReviewScopeCollections([])">Show all sources</button>
        </div>
      } @else {
        <div class="empty">
          No matching sources.
          <button type="button" class="sm ml-xs" (click)="store.clearScreeningFilters()">Clear filter</button>
        </div>
      }
    } @else {
      <div class="screen-workspace" [class.with-card]="Boolean(store.selectedSourceCard())">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Source</th>
                <th class="reason-col">Reason</th>
                <th class="status-col">Status</th>
                <th class="col-screen">Decision</th>
              </tr>
            </thead>
            <tbody>
              @for (src of store.filteredCandidates(); track src['id']) {
                @let sid = String(src['id']);
                @let sslug = String(src['slug']);
                @let st = statusFor(sid);
                @let rowBusy = Boolean(store.busySources()[sid]);
                @let rowErr = store.rowErrors()[sid];
                <tr
                  [class.focused-row]="store.focusedSourceId() === sid"
                  [attr.data-screen-row]="sid"
                  tabindex="-1"
                  (click)="store.focusedSourceId.set(sid)"
                >
                  <td>
                    <div class="src-head-line">
                      <button type="button" class="link-btn src-title-btn" (click)="store.cite.openSource(sslug)">
                        {{ src['title'] }}
                      </button>
                      <button
                        type="button"
                        class="ghost sm card-open-btn"
                        [class.active-toggle]="store.selectedSourceCardId() === sid"
                        [attr.aria-expanded]="store.selectedSourceCardId() === sid"
                        [attr.aria-label]="'Source card for ' + String(src['title'] || sslug)"
                        (click)="store.toggleSourceCard(sid); $event.stopPropagation()"
                      >
                        Card
                      </button>
                    </div>
                    <div class="muted sub-meta src-bib-line">
                      @let authLine = sourceAuthorsShort(src);
                      @if (authLine) { <span>{{ authLine }}</span> }
                      @if (src['venue']) {
                        @if (authLine) { <span> · </span> }
                        <span>{{ src['venue'] }}</span>
                      }
                      @if (src['year']) {
                        @if (authLine || src['venue']) { <span> · </span> }
                        <span>{{ src['year'] }}</span>
                      }
                      @if (authLine || src['venue'] || src['year']) { <span> · </span> }
                      <span class="mono">{{ sslug }}</span>
                    </div>
                    @let srcCols = sourceCollections(src);
                    @if (srcCols.length > 0) {
                      <div class="src-col-chips">
                        @for (cname of srcCols; track cname) {
                          <span class="chip tiny-chip">{{ cname }}</span>
                        }
                      </div>
                    }
                    @let cardSnip = sourceCardSnippet(src);
                    @if (cardSnip) {
                      <div class="src-card-snippet">{{ cardSnip }}</div>
                    }
                    @let absPrev = candidateAbstractPreview(sid, reasonDraft(sid, st.reason));
                    @if (absPrev.hasAbstract) {
                      @if (isAbstractVisible(sid)) {
                        @let absFull = isAbstractFullExpanded(sid);
                        <div class="abs-preview" (click)="$event.stopPropagation()">
                          <p class="abs-preview-text">
                            @for (seg of (absFull ? absPrev.fullSegments : absPrev.snippetSegments); track $index) {
                              @if (seg.highlight) {
                                <mark class="abs-hl">{{ seg.text }}</mark>
                              } @else {
                                <span>{{ seg.text }}</span>
                              }
                            }
                          </p>
                          <div class="row abs-actions">
                            @if (absPrev.truncated) {
                              <button type="button" class="link-btn abs-toggle muted" (click)="toggleAbstractFullExpanded(sid)">
                                {{ absFull ? 'Show snippet' : 'Show full abstract' }}
                              </button>
                              <span class="muted abs-sep" aria-hidden="true">·</span>
                            }
                            <button type="button" class="link-btn abs-toggle muted" (click)="toggleAbstractVisible(sid)">
                              Hide abstract
                            </button>
                          </div>
                        </div>
                      } @else {
                        <button type="button" class="link-btn abs-toggle muted" (click)="toggleAbstractVisible(sid); $event.stopPropagation()">
                          Show abstract
                        </button>
                      }
                    } @else if (store.showAbstracts() && hasNoAbstractEntry(sid)) {
                      <div class="muted sub-meta no-abs-hint">No abstract detected</div>
                    }
                    @if (rowErr) {
                      <div class="row-error" role="alert">
                        <span>{{ rowErr }}</span>
                        <button type="button" class="ghost sm" (click)="store.clearRowError(sid); $event.stopPropagation()">×</button>
                      </div>
                    }
                  </td>
                  <td class="reason-col">
                    <textarea
                      rows="3"
                      class="inline-reason"
                      [attr.data-reason-src]="sid"
                      [attr.aria-label]="'Screening reason for ' + String(src['title'] || sslug)"
                      [ngModel]="reasonDraft(sid, st.reason)"
                      (ngModelChange)="store.setReasonDraft(sid, $event)"
                      (keydown.enter)="onReasonEnter($event, sid, st)"
                      (blur)="store.saveReasonIfChanged(sid, st)"
                      [name]="'r_' + sid"
                      placeholder="Add reason… (Enter saves, Shift+Enter newline)"
                    ></textarea>
                    <div aria-live="polite">
                      @if (reasonStatus(sid) === 'saved') {
                        <div class="reason-hint ok-text">Saved</div>
                      } @else if (reasonStatus(sid) === 'saving') {
                        <div class="reason-hint muted">Saving…</div>
                      } @else if (hasUndecidedDraft(sid, st)) {
                        <div class="reason-hint muted">Saved with your decision</div>
                      }
                    </div>
                  </td>
                  <td class="status-col">
                    @let icon = statusIcon(st);
                    <span class="status-icon" [class]="icon.kind" [title]="icon.label" [attr.aria-label]="icon.label" role="img">
                      <span aria-hidden="true">{{ icon.glyph }}</span>
                    </span>
                  </td>
                  <td class="col-screen">
                    <div class="row nowrap">
                      <button
                        type="button"
                        class="sm"
                        [class.primary]="st.decision === 'include' && st.owner === 'human'"
                        [disabled]="rowBusy"
                        (click)="store.decideSource(sid, sslug, 'include', st.proposalId)"
                      >
                        Include
                      </button>
                      <button
                        type="button"
                        class="sm"
                        [class.danger]="st.decision === 'exclude' && st.owner === 'human'"
                        [disabled]="rowBusy"
                        (click)="store.decideSource(sid, sslug, 'exclude', st.proposalId)"
                      >
                        Exclude
                      </button>
                      <button
                        type="button"
                        class="sm ghost"
                        [disabled]="rowBusy"
                        (click)="store.decideSource(sid, sslug, 'maybe', st.proposalId)"
                      >
                        Clear
                      </button>
                    </div>
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>

        @if (store.selectedSourceCard(); as cardSrc) {
          @let csid = String(cardSrc['id']);
          @let cst = statusFor(csid);
          @let cabs = candidateAbstractPreview(csid, reasonDraft(csid, cst.reason));
          <aside class="source-card-drawer" aria-label="Source card drawer">
            <lk-source-card
              [source]="cardSrc"
              [abstractSegments]="cabs.hasAbstract ? cabs.fullSegments : null"
              [abstractText]="candidateAbstractText(csid)"
              [openLabel]="'Preview source →'"
              (closeCard)="store.closeSourceCard()"
              (openReader)="store.cite.openSource($event)"
            />
          </aside>
        }
      </div>
    }
  `,
  styles: [
    REVIEWS_SHARED_STYLES,
    `
      :host { display: block; }
      .criteria-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 1rem; padding-top: 0.65rem; border-top: 1px solid var(--border); }
      .crit-label { font-size: 0.76rem; font-weight: 650; text-transform: uppercase; letter-spacing: 0.04em; }
      .ok-text { color: var(--ok-fg); }
      .screen-toolbar { gap: 0.5rem; }
      .scope-bar { margin-top: 0.65rem; padding-top: 0.65rem; border-top: 1px solid var(--border); gap: 0.35rem; }
      .out-of-scope-note { margin-top: 0; margin-left: 0.25rem; }
      .filter-input { width: 220px; min-height: 30px; }
      .stat-pills { gap: 0.3rem; }
      .kbd-hint { font-size: 0.76rem; }
      .kbd-hint kbd { display: inline-block; padding: 0.04rem 0.3rem; border: 1px solid var(--border-strong); border-radius: 4px; background: var(--surface-2); font-family: var(--font-mono); font-size: 0.72rem; }
      .focused-row td { background: var(--accent-soft); }
      .row-error { display: inline-flex; align-items: center; gap: 0.35rem; margin-top: 0.25rem; padding: 0.2rem 0.45rem; border-radius: var(--radius-sm); background: var(--danger-bg); color: var(--danger-fg); font-size: 0.78rem; }
      .screen-workspace { display: block; }
      .screen-workspace.with-card { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 0.75rem; align-items: start; }
      .source-card-drawer { position: sticky; top: 0.75rem; max-height: calc(100vh - 110px); overflow-y: auto; }
      @media (max-width: 1200px) {
        .screen-workspace.with-card { grid-template-columns: minmax(0, 1fr); }
        .source-card-drawer { position: static; max-height: none; }
      }
      .screen-workspace table th:first-child,
      .screen-workspace table td:first-child { min-width: 240px; }
      .screen-workspace.with-card table th:first-child,
      .screen-workspace.with-card table td:first-child { min-width: 220px; }
      .src-head-line { display: flex; align-items: flex-start; justify-content: space-between; gap: 0.45rem; }
      .src-title-btn { flex: 1 1 auto; }
      .card-open-btn { flex: 0 0 auto; font-size: 0.74rem; min-height: 22px; padding: 0.08rem 0.45rem; }
      .src-bib-line { line-height: 1.38; }
      .src-col-chips { display: flex; flex-wrap: wrap; gap: 0.25rem; margin-top: 0.25rem; }
      .tiny-chip { font-size: 0.7rem; padding: 0.05rem 0.4rem; }
      .src-card-snippet { margin-top: 0.3rem; font-size: 0.81rem; line-height: 1.42; color: var(--text); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .status-col { width: 1%; white-space: nowrap; text-align: center; }
      .status-icon { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 999px; font-size: 0.88rem; font-weight: 700; line-height: 1; user-select: none; }
      .status-icon.undecided { color: var(--muted); background: var(--surface-2); border: 1px solid var(--border); }
      .status-icon.included { color: var(--ok-fg); background: var(--ok-bg); border: 1px solid transparent; }
      .status-icon.excluded { color: var(--danger-fg); background: var(--danger-bg); border: 1px solid transparent; }
      .status-icon.proposed-include, .status-icon.proposed-exclude, .status-icon.proposed-maybe { color: var(--warn-fg); background: var(--warn-bg); border: 1.5px dashed var(--warn-fg); }
      .reason-col { min-width: 240px; }
      .screen-workspace.with-card .reason-col { min-width: 155px; }
      textarea.inline-reason { width: 100%; min-height: 4.2rem; padding: 0.35rem 0.5rem; background: transparent; border-color: transparent; font-size: 0.84rem; line-height: 1.45; resize: vertical; field-sizing: content; }
      textarea.inline-reason:hover { border-color: var(--border); background: var(--surface); }
      textarea.inline-reason:focus { border-color: var(--accent); background: var(--surface); }
      .reason-hint { font-size: 0.72rem; margin-top: 0.1rem; padding-left: 0.45rem; }
      .abs-preview { margin-top: 0.35rem; padding: 0.38rem 0.55rem; border-left: 2px solid var(--border-strong); background: var(--surface-2); border-radius: 0 var(--radius-sm) var(--radius-sm) 0; max-width: 560px; }
      .abs-preview-text { margin: 0; font-size: 0.8rem; line-height: 1.48; color: var(--muted); overflow-wrap: break-word; }
      .status-legend { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-bottom: 0.5rem; font-size: 0.74rem; }
      .legend-item { display: inline-flex; align-items: center; gap: 0.3rem; }
      .legend-dot { width: 18px; height: 18px; font-size: 0.7rem; }
      .abs-actions { gap: 0.35rem; margin-top: 0.2rem; }
      .abs-sep { font-size: 0.74rem; }
      .abs-toggle { font-size: 0.74rem; padding: 0; min-height: 0; }
      .no-abs-hint { font-size: 0.74rem; font-style: italic; margin-top: 0.25rem; }
    `,
  ],
})
export class ReviewScreeningComponent {
  readonly store = inject(ReviewsStore);
  readonly String = String;
  readonly Boolean = Boolean;

  readonly collapsedAbstracts = signal<Set<string>>(new Set());
  private readonly expandedWhenHidden = signal<Set<string>>(new Set());
  private readonly expandedFullAbstracts = signal<Set<string>>(new Set());
  private readonly previewCache = new Map<string, { abs: string; reason: string; preview: AbstractPreview }>();

  readonly scopeCollectionOptions = computed(() =>
    buildScopeCollectionOptions(this.store.collections(), this.store.activeScopeCollections()),
  );

  constructor() {
    let prevReviewId: string | undefined;
    effect(() => {
      const revId = this.store.activeReviewId();
      if (prevReviewId !== undefined && prevReviewId !== revId) {
        this.collapsedAbstracts.set(new Set());
        this.expandedWhenHidden.set(new Set());
        this.expandedFullAbstracts.set(new Set());
        this.previewCache.clear();
      }
      prevReviewId = revId;
    });

    let prevShowAbstracts: boolean | undefined;
    effect(() => {
      const shown = this.store.showAbstracts();
      if (prevShowAbstracts !== undefined && prevShowAbstracts !== shown) {
        this.collapsedAbstracts.set(new Set());
        this.expandedWhenHidden.set(new Set());
      }
      prevShowAbstracts = shown;
    });
  }

  statusFor(sourceId: string): ScreeningStatus {
    return this.store.screeningStatusBySource().get(sourceId) ?? UNDECIDED_STATUS;
  }

  statusIcon(st: ScreeningStatus): StatusIconMeta {
    return statusIconMeta(st);
  }

  sourceAuthorsShort(src: Record<string, unknown>): string {
    return formatSourceAuthorsShort(src);
  }

  sourceCollections(src: Record<string, unknown>): string[] {
    const cols = src['collections'];
    return Array.isArray(cols) ? cols.map((c) => String(c ?? '').trim()).filter(Boolean) : [];
  }

  sourceCardSnippet(src: Record<string, unknown>): string {
    const card = asRecord(src['card']);
    return card ? String(card['summary'] || card['main_result'] || '').trim() : '';
  }

  candidateAbstractText(sourceId: string): string {
    const entry = this.store.gridAbstracts()[sourceId];
    if (!entry || entry.is_abstract === false) return '';
    return String(entry.text ?? '').trim();
  }

  hasNoAbstractEntry(sourceId: string): boolean {
    const entry = this.store.gridAbstracts()[sourceId];
    if (!entry) return false;
    return entry.is_abstract === false || !String(entry.text ?? '').trim();
  }

  candidateAbstractPreview(sourceId: string, reason: string): AbstractPreview {
    const abs = this.candidateAbstractText(sourceId);
    const cached = this.previewCache.get(sourceId);
    if (cached && cached.abs === abs && cached.reason === reason) return cached.preview;
    const preview = buildAbstractPreview(abs, reason);
    this.previewCache.set(sourceId, { abs, reason, preview });
    return preview;
  }

  isAbstractVisible(sourceId: string): boolean {
    return this.store.showAbstracts()
      ? !this.collapsedAbstracts().has(sourceId)
      : this.expandedWhenHidden().has(sourceId);
  }

  toggleAbstractVisible(sourceId: string): void {
    const target = this.store.showAbstracts() ? this.collapsedAbstracts : this.expandedWhenHidden;
    target.update((prev) => {
      const next = new Set(prev);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  }

  isAbstractFullExpanded(sourceId: string): boolean {
    return this.expandedFullAbstracts().has(sourceId);
  }

  toggleAbstractFullExpanded(sourceId: string): void {
    this.expandedFullAbstracts.update((prev) => {
      const next = new Set(prev);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  }

  reasonDraft(sourceId: string, fallback: string): string {
    const drafts = this.store.reasonDrafts();
    return Object.prototype.hasOwnProperty.call(drafts, sourceId) ? drafts[sourceId] : fallback;
  }

  reasonStatus(sourceId: string): 'saving' | 'saved' | '' {
    return this.store.reasonStatuses()[sourceId] ?? '';
  }

  hasUndecidedDraft(sourceId: string, st: ScreeningStatus): boolean {
    if (st.owner === 'human' && (st.decision === 'include' || st.decision === 'exclude')) return false;
    const drafts = this.store.reasonDrafts();
    return Object.prototype.hasOwnProperty.call(drafts, sourceId) && Boolean(drafts[sourceId].trim());
  }

  onReasonEnter(ev: Event, sourceId: string, status: ScreeningStatus): void {
    if ('shiftKey' in ev && (ev as KeyboardEvent).shiftKey) return;
    ev.preventDefault();
    void this.store.saveReasonIfChanged(sourceId, status);
  }
}

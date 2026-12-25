import { Component, computed, effect, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AbstractPreview, buildAbstractPreview } from '../../core/abstract-preview';
import { SourceCardComponent } from '../../shared/source-card.component';
import {
  ScreenStatusFilter,
  ScreeningStatus,
  StatusIconMeta,
  formatSourceAuthorsShort,
  statusIconMeta,
} from './review-helpers';
import { REVIEWS_SHARED_STYLES } from './reviews-shared.styles';

export interface ScreeningStats {
  included: number;
  excluded: number;
  proposed: number;
  undecided: number;
}

export interface ScreenProgress {
  current: number;
  total: number;
  included: number;
  excluded: number;
}

export interface ReviewScreeningScope {
  reviewId: string;
  questionLabels: readonly string[];
  includeCriteria: readonly string[];
  excludeCriteria: readonly string[];
  activeCollections: readonly string[];
  outOfScopeDecidedCount: number;
  totalPapersCount: number;
  scopedPapersCount: number;
  screenableCount: number;
}

export interface ReviewScreeningFilters {
  query: string;
  undecidedOnly: boolean;
  showAbstracts: boolean;
  statusFilter: ScreenStatusFilter;
  stats: ScreeningStats;
}

export interface ReviewScreeningRowState {
  focusedSourceId: string;
  focusedRowAnnouncement: string;
  selectedSourceCardId: string;
  reasonDrafts: Readonly<Record<string, string>>;
  reasonStatuses: Readonly<Record<string, 'saving' | 'saved'>>;
  busySources: Readonly<Record<string, boolean>>;
  rowErrors: Readonly<Record<string, string>>;
}

export interface ReviewScreeningBatchState {
  screeningReview: boolean;
  screeningReviewId: string;
  progress: ScreenProgress | null;
  launchingJob: boolean;
  mutating: boolean;
}

export interface ScreeningReasonSaveEvent {
  sourceId: string;
  sourceSlug: string;
  status: ScreeningStatus;
}

export interface ScreeningDecisionEvent {
  sourceId: string;
  sourceSlug: string;
  decision: 'include' | 'exclude' | 'maybe';
  proposalId: string;
}

const DEFAULT_ROW_STATE: ReviewScreeningRowState = {
  focusedSourceId: '',
  focusedRowAnnouncement: '',
  selectedSourceCardId: '',
  reasonDrafts: {},
  reasonStatuses: {},
  busySources: {},
  rowErrors: {},
};

const DEFAULT_BATCH_STATE: ReviewScreeningBatchState = {
  screeningReview: false,
  screeningReviewId: '',
  progress: null,
  launchingJob: false,
  mutating: false,
};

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
    @let sc = scope();
    @let flt = filters();
    @let bs = batchState();
    @let rs = rowState();

    <section class="card quiet-card">
      <div class="row between mb-sm">
        <div>
          <h3>Scope &amp; Criteria</h3>
          @if (sc.questionLabels.length > 0) {
            <ul class="clean-list">
              @for (q of sc.questionLabels; track $index) {
                <li class="prose-sm">{{ q }}</li>
              }
            </ul>
          } @else {
            <p class="muted mb-0">No research questions defined yet. Click <strong>Config</strong> to add RQs and criteria.</p>
          }
        </div>
        <div class="row nowrap">
          @if (bs.screeningReview && bs.screeningReviewId === sc.reviewId) {
            <span class="muted tiny-txt" aria-live="polite">
              @if (bs.progress; as sp) {
                Screening {{ sp.current }} of {{ sp.total }} ({{ sp.included }} incl. / {{ sp.excluded }} excl.)…
              } @else {
                Screening…
              }
            </span>
            <button type="button" class="ghost sm danger-text" (click)="stopReviewScreen.emit()">Stop</button>
          } @else if (bs.screeningReview) {
            <span class="muted tiny-txt" aria-live="polite">
              Screening another review@if (bs.progress; as sp) { ({{ sp.current }}/{{ sp.total }})}…
            </span>
            <button type="button" class="ghost sm danger-text" (click)="stopReviewScreen.emit()">Stop</button>
          } @else {
            <button
              type="button"
              (click)="requestScreenAbstracts.emit()"
              [disabled]="sc.screenableCount === 0 || bs.launchingJob"
              [title]="sc.screenableCount === 0
                ? 'All sources have been screened or decided'
                : 'Screen ' + sc.screenableCount + ' undecided source(s) from title and abstract (when in doubt, includes)'"
            >
              Screen abstracts ({{ sc.screenableCount }})
            </button>
          }
        </div>
      </div>

      @if (sc.includeCriteria.length > 0 || sc.excludeCriteria.length > 0) {
        <div class="criteria-grid">
          <div>
            <div class="crit-label ok-text">Include if</div>
            <ul class="clean-list muted">
              @for (c of sc.includeCriteria; track $index) {
                <li>{{ c }}</li>
              }
            </ul>
          </div>
          <div>
            <div class="crit-label danger-text">Exclude if</div>
            <ul class="clean-list muted">
              @for (c of sc.excludeCriteria; track $index) {
                <li>{{ c }}</li>
              }
            </ul>
          </div>
        </div>
      }

      @if (collections().length > 0 || sc.activeCollections.length > 0) {
        <div class="scope-bar row" role="group" aria-label="Restrict screening to collections">
          <span class="label">Collection scope:</span>
          <button
            type="button"
            class="pill"
            [class.active]="sc.activeCollections.length === 0"
            [attr.aria-pressed]="sc.activeCollections.length === 0"
            [disabled]="bs.mutating"
            (click)="clearScopeCollections.emit()"
          >
            All sources
          </button>
          @for (col of scopeCollectionOptions(); track col.name) {
            <button
              type="button"
              class="pill"
              [class.active]="sc.activeCollections.includes(col.name)"
              [attr.aria-pressed]="sc.activeCollections.includes(col.name)"
              [disabled]="bs.mutating"
              [title]="col.path"
              (click)="toggleScopeCollection.emit(col.name)"
            >
              {{ col.path }}
            </button>
          }
          @if (sc.outOfScopeDecidedCount > 0) {
            <span
              class="muted sub-meta out-of-scope-note"
              title="Human include/exclude decisions outside the selected collection(s) are preserved."
            >
              +{{ sc.outOfScopeDecidedCount }} decided outside scope
            </span>
          }
        </div>
      }
    </section>

    <div class="row between mb-sm screen-toolbar">
      <div class="row">
        <input
          type="search"
          [ngModel]="flt.query"
          (ngModelChange)="filterQueryChange.emit($event)"
          name="sfilter"
          placeholder="Filter by title, author, slug, year…"
          class="filter-input"
        />
        <button
          type="button"
          class="pill"
          [class.active]="flt.undecidedOnly"
          [attr.aria-pressed]="flt.undecidedOnly"
          (click)="toggleUndecidedOnly.emit()"
        >
          Undecided only
        </button>
        <button
          type="button"
          class="pill"
          [class.active]="flt.showAbstracts"
          [attr.aria-pressed]="flt.showAbstracts"
          (click)="toggleShowAbstracts.emit()"
        >
          {{ flt.showAbstracts ? 'Abstracts: On' : 'Abstracts: Off' }}
        </button>
        <div class="row stat-pills" role="group" aria-label="Filter by screening status">
          <button
            type="button"
            class="pill"
            [class.active]="flt.statusFilter === 'included'"
            (click)="toggleStatusFilter.emit('included')"
          >
            {{ flt.stats.included }} included
          </button>
          <button
            type="button"
            class="pill"
            [class.active]="flt.statusFilter === 'excluded'"
            (click)="toggleStatusFilter.emit('excluded')"
          >
            {{ flt.stats.excluded }} excluded
          </button>
          <button
            type="button"
            class="pill"
            [class.active]="flt.statusFilter === 'proposed'"
            (click)="toggleStatusFilter.emit('proposed')"
          >
            {{ flt.stats.proposed }} proposed
          </button>
          <button
            type="button"
            class="pill"
            [class.active]="flt.statusFilter === 'undecided'"
            (click)="toggleStatusFilter.emit('undecided')"
          >
            {{ flt.stats.undecided }} undecided
          </button>
        </div>
      </div>
      <span class="muted kbd-hint" title="Keyboard shortcuts when not typing in an input">
        Keys: <kbd>j</kbd>/<kbd>k</kbd> move · <kbd>i</kbd> include · <kbd>e</kbd> exclude · <kbd>m</kbd> maybe
      </span>
    </div>

    <div class="status-legend muted" aria-label="Screening status legend">
      <span class="legend-item">
        <span class="status-icon legend-dot included" aria-hidden="true">✓</span>
        <span>Included (yours)</span>
      </span>
      <span class="legend-item">
        <span class="status-icon legend-dot excluded" aria-hidden="true">✗</span>
        <span>Excluded (yours)</span>
      </span>
      <span class="legend-item">
        <span class="status-icon legend-dot proposed-include" aria-hidden="true">✓</span>
        <span>Dashed amber = AI proposal</span>
      </span>
      <span class="legend-item">
        <span class="status-icon legend-dot undecided" aria-hidden="true">○</span>
        <span>Undecided</span>
      </span>
    </div>
    <div class="sr-only" aria-live="polite">{{ rs.focusedRowAnnouncement }}</div>

    @if (candidates().length === 0) {
      @if (sc.totalPapersCount === 0) {
        <div class="empty">No candidate sources in the workspace yet.</div>
      } @else if (sc.scopedPapersCount === 0 && sc.activeCollections.length > 0) {
        <div class="empty">
          No sources in the selected collection scope.
          <button type="button" class="sm ml-xs" (click)="clearScopeCollections.emit()">Show all sources</button>
        </div>
      } @else {
        <div class="empty">
          No matching sources.
          <button type="button" class="sm ml-xs" (click)="clearFilters.emit()">Clear filter</button>
        </div>
      }
    } @else {
      <div class="screen-workspace" [class.with-card]="Boolean(selectedSourceCard())">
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
              @for (src of candidates(); track src['id']) {
                @let sid = String(src['id']);
                @let sslug = String(src['slug']);
                @let st = statusFor(sid);
                @let rowBusy = Boolean(rs.busySources[sid]);
                @let rowErr = rs.rowErrors[sid];
                <tr
                  [class.focused-row]="rs.focusedSourceId === sid"
                  [attr.data-screen-row]="sid"
                  tabindex="-1"
                  (click)="focusSource.emit(sid)"
                >
                  <td>
                    <div class="src-head-line">
                      <button type="button" class="link-btn src-title-btn" (click)="openSource.emit(sslug)">
                        {{ src['title'] }}
                      </button>
                      <button
                        type="button"
                        class="ghost sm card-open-btn"
                        [class.active-toggle]="rs.selectedSourceCardId === sid"
                        [attr.aria-expanded]="rs.selectedSourceCardId === sid"
                        [attr.aria-label]="'Source card for ' + String(src['title'] || sslug)"
                        (click)="toggleSourceCard.emit(sid); $event.stopPropagation()"
                      >
                        Card
                      </button>
                    </div>
                    <div class="muted sub-meta src-bib-line">
                      @let authLine = sourceAuthorsShort(src);
                      @if (authLine) {
                        <span>{{ authLine }}</span>
                      }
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
                      @let absShown = isAbstractVisible(sid);
                      @if (absShown) {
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
                              <button
                                type="button"
                                class="link-btn abs-toggle muted"
                                (click)="toggleAbstractFullExpanded(sid)"
                              >
                                {{ absFull ? 'Show snippet' : 'Show full abstract' }}
                              </button>
                              <span class="muted abs-sep" aria-hidden="true">·</span>
                            }
                            <button
                              type="button"
                              class="link-btn abs-toggle muted"
                              (click)="toggleAbstractVisible(sid)"
                            >
                              Hide abstract
                            </button>
                          </div>
                        </div>
                      } @else {
                        <button
                          type="button"
                          class="link-btn abs-toggle muted"
                          (click)="toggleAbstractVisible(sid); $event.stopPropagation()"
                        >
                          Show abstract
                        </button>
                      }
                    }
                    @if (rowErr) {
                      <div class="row-error" role="alert">
                        <span>{{ rowErr }}</span>
                        <button type="button" class="ghost sm" (click)="clearRowError.emit(sid); $event.stopPropagation()">×</button>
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
                      (ngModelChange)="reasonDraftChange.emit({ sourceId: sid, value: $event })"
                      (keydown.enter)="onReasonEnter($event, sid, sslug, st)"
                      (blur)="saveReason.emit({ sourceId: sid, sourceSlug: sslug, status: st })"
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
                    <span
                      class="status-icon"
                      [class]="icon.kind"
                      [title]="icon.label"
                      [attr.aria-label]="icon.label"
                      role="img"
                    >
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
                        (click)="decideSource.emit({ sourceId: sid, sourceSlug: sslug, decision: 'include', proposalId: st.proposalId })"
                      >
                        Include
                      </button>
                      <button
                        type="button"
                        class="sm"
                        [class.danger]="st.decision === 'exclude' && st.owner === 'human'"
                        [disabled]="rowBusy"
                        (click)="decideSource.emit({ sourceId: sid, sourceSlug: sslug, decision: 'exclude', proposalId: st.proposalId })"
                      >
                        Exclude
                      </button>
                      <button
                        type="button"
                        class="sm ghost"
                        [disabled]="rowBusy"
                        (click)="decideSource.emit({ sourceId: sid, sourceSlug: sslug, decision: 'maybe', proposalId: st.proposalId })"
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

        @if (selectedSourceCard(); as cardSrc) {
          @let csid = String(cardSrc['id']);
          @let cst = statusFor(csid);
          @let cabs = candidateAbstractPreview(csid, reasonDraft(csid, cst.reason));
          <aside class="source-card-drawer" aria-label="Source card drawer">
            <lk-source-card
              [source]="cardSrc"
              [abstractSegments]="cabs.hasAbstract ? cabs.fullSegments : null"
              [abstractText]="candidateAbstractText(csid)"
              [openLabel]="'Preview source →'"
              (closeCard)="closeSourceCard.emit()"
              (openReader)="openSource.emit($event)"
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
      .criteria-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
        gap: 1rem;
        padding-top: 0.65rem;
        border-top: 1px solid var(--border);
      }
      .crit-label { font-size: 0.76rem; font-weight: 650; text-transform: uppercase; letter-spacing: 0.04em; }
      .ok-text { color: var(--ok-fg); }
      .danger-text { color: var(--danger-fg); }

      .screen-toolbar { gap: 0.5rem; }
      .scope-bar {
        margin-top: 0.65rem;
        padding-top: 0.65rem;
        border-top: 1px solid var(--border);
        gap: 0.35rem;
      }
      .out-of-scope-note { margin-top: 0; margin-left: 0.25rem; }
      .filter-input { width: 220px; min-height: 30px; }
      .stat-pills { gap: 0.3rem; }
      .kbd-hint { font-size: 0.76rem; }
      .kbd-hint kbd {
        display: inline-block;
        padding: 0.04rem 0.3rem;
        border: 1px solid var(--border-strong);
        border-radius: 4px;
        background: var(--surface-2);
        font-family: var(--font-mono);
        font-size: 0.72rem;
      }
      .focused-row td { background: var(--accent-soft); }
      .row-error {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
        margin-top: 0.25rem;
        padding: 0.2rem 0.45rem;
        border-radius: var(--radius-sm);
        background: var(--danger-bg);
        color: var(--danger-fg);
        font-size: 0.78rem;
      }

      .screen-workspace { display: block; }
      .screen-workspace.with-card {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 400px;
        gap: 1rem;
        align-items: start;
      }
      .source-card-drawer {
        position: sticky;
        top: 0.75rem;
        max-height: calc(100vh - 110px);
        overflow-y: auto;
      }
      @media (max-width: 1200px) {
        .screen-workspace.with-card {
          grid-template-columns: minmax(0, 1fr);
        }
        .source-card-drawer {
          position: static;
          max-height: none;
        }
      }

      .src-head-line {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 0.45rem;
      }
      .src-title-btn { flex: 1 1 auto; }
      .card-open-btn {
        flex: 0 0 auto;
        font-size: 0.74rem;
        min-height: 22px;
        padding: 0.08rem 0.45rem;
      }
      .src-bib-line { line-height: 1.38; }
      .src-col-chips {
        display: flex;
        flex-wrap: wrap;
        gap: 0.25rem;
        margin-top: 0.25rem;
      }
      .tiny-chip {
        font-size: 0.7rem;
        padding: 0.05rem 0.4rem;
      }
      .src-card-snippet {
        margin-top: 0.3rem;
        font-size: 0.81rem;
        line-height: 1.42;
        color: var(--text);
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }

      .status-col {
        width: 1%;
        white-space: nowrap;
        text-align: center;
      }
      .status-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 26px;
        height: 26px;
        border-radius: 999px;
        font-size: 0.88rem;
        font-weight: 700;
        line-height: 1;
        user-select: none;
      }
      .status-icon.undecided {
        color: var(--muted);
        background: var(--surface-2);
        border: 1px solid var(--border);
      }
      .status-icon.included {
        color: var(--ok-fg);
        background: var(--ok-bg);
        border: 1px solid transparent;
      }
      .status-icon.excluded {
        color: var(--danger-fg);
        background: var(--danger-bg);
        border: 1px solid transparent;
      }
      .status-icon.proposed-include,
      .status-icon.proposed-exclude,
      .status-icon.proposed-maybe {
        color: var(--warn-fg);
        background: var(--warn-bg);
        border: 1.5px dashed var(--warn-fg);
      }

      .reason-col { min-width: 260px; }
      textarea.inline-reason {
        width: 100%;
        min-height: 4.2rem;
        padding: 0.35rem 0.5rem;
        background: transparent;
        border-color: transparent;
        font-size: 0.84rem;
        line-height: 1.45;
        resize: vertical;
        field-sizing: content;
      }
      textarea.inline-reason:hover { border-color: var(--border); background: var(--surface); }
      textarea.inline-reason:focus { border-color: var(--accent); background: var(--surface); }
      .reason-hint { font-size: 0.72rem; margin-top: 0.1rem; padding-left: 0.45rem; }
      .abs-preview {
        margin-top: 0.35rem;
        padding: 0.38rem 0.55rem;
        border-left: 2px solid var(--border-strong);
        background: var(--surface-2);
        border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
        max-width: 560px;
      }
      .abs-preview-text {
        margin: 0;
        font-size: 0.8rem;
        line-height: 1.48;
        color: var(--muted);
        overflow-wrap: break-word;
      }
      .abs-hl {
        background: var(--warn-bg);
        color: var(--text);
        padding: 0.04rem 0.16rem;
        border-radius: 3px;
        font-weight: 500;
      }
      .status-legend {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.75rem;
        margin-bottom: 0.5rem;
        font-size: 0.74rem;
      }
      .legend-item {
        display: inline-flex;
        align-items: center;
        gap: 0.3rem;
      }
      .legend-dot {
        width: 18px;
        height: 18px;
        font-size: 0.7rem;
      }
      .abs-actions { gap: 0.35rem; margin-top: 0.2rem; }
      .abs-sep { font-size: 0.74rem; }
      .abs-toggle {
        font-size: 0.74rem;
        padding: 0;
        min-height: 0;
      }
    `,
  ],
})
export class ReviewScreeningComponent {
  readonly String = String;
  readonly Boolean = Boolean;

  readonly scope = input.required<ReviewScreeningScope>();
  readonly filters = input.required<ReviewScreeningFilters>();
  readonly candidates = input<readonly Record<string, unknown>[]>([]);
  readonly collections = input<readonly Record<string, unknown>[]>([]);
  readonly statusBySource = input<ReadonlyMap<string, ScreeningStatus>>(new Map());
  readonly abstracts = input<Readonly<Record<string, { text?: string; is_abstract?: boolean }>>>({});
  readonly rowState = input<ReviewScreeningRowState>(DEFAULT_ROW_STATE);
  readonly batchState = input<ReviewScreeningBatchState>(DEFAULT_BATCH_STATE);

  readonly requestScreenAbstracts = output<void>();
  readonly stopReviewScreen = output<void>();
  readonly clearScopeCollections = output<void>();
  readonly toggleScopeCollection = output<string>();
  readonly filterQueryChange = output<string>();
  readonly toggleUndecidedOnly = output<void>();
  readonly toggleShowAbstracts = output<void>();
  readonly toggleStatusFilter = output<ScreenStatusFilter>();
  readonly clearFilters = output<void>();
  readonly focusSource = output<string>();
  readonly openSource = output<string>();
  readonly toggleSourceCard = output<string>();
  readonly closeSourceCard = output<void>();
  readonly clearRowError = output<string>();
  readonly reasonDraftChange = output<{ sourceId: string; value: string }>();
  readonly saveReason = output<ScreeningReasonSaveEvent>();
  readonly decideSource = output<ScreeningDecisionEvent>();

  private readonly collapsedAbstracts = signal<Set<string>>(new Set());
  private readonly expandedWhenHidden = signal<Set<string>>(new Set());
  private readonly expandedFullAbstracts = signal<Set<string>>(new Set());
  private readonly previewCache = new Map<string, { abs: string; reason: string; preview: AbstractPreview }>();

  readonly scopeCollectionOptions = computed<{ name: string; path: string }[]>(() => {
    const seen = new Set<string>();
    const out: { name: string; path: string }[] = [];
    for (const col of this.collections()) {
      const name = String(col['name'] ?? '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({ name, path: String(col['path'] || name) });
    }
    for (const name of this.scope().activeCollections) {
      if (name && !seen.has(name)) {
        seen.add(name);
        out.push({ name, path: name });
      }
    }
    return out;
  });

  readonly selectedSourceCard = computed<Record<string, unknown> | null>(() => {
    const id = this.rowState().selectedSourceCardId;
    if (!id) return null;
    return this.candidates().find((p) => String(p['id']) === id) ?? null;
  });

  constructor() {
    let prevReviewId: string | undefined;
    effect(() => {
      const revId = this.scope().reviewId;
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
      const shown = this.filters().showAbstracts;
      if (prevShowAbstracts !== undefined && prevShowAbstracts !== shown) {
        this.collapsedAbstracts.set(new Set());
        this.expandedWhenHidden.set(new Set());
      }
      prevShowAbstracts = shown;
    });
  }

  statusFor(sourceId: string): ScreeningStatus {
    return this.statusBySource().get(sourceId) ?? UNDECIDED_STATUS;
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
    const card = src['card'] && typeof src['card'] === 'object' ? (src['card'] as Record<string, unknown>) : null;
    if (!card) return '';
    return String(card['summary'] || card['main_result'] || '').trim();
  }

  candidateAbstractText(sourceId: string): string {
    return String(this.abstracts()[sourceId]?.text ?? '').trim();
  }

  candidateAbstractPreview(sourceId: string, reason: string): AbstractPreview {
    const abs = this.candidateAbstractText(sourceId);
    const cached = this.previewCache.get(sourceId);
    if (cached && cached.abs === abs && cached.reason === reason) {
      return cached.preview;
    }
    const preview = buildAbstractPreview(abs, reason);
    this.previewCache.set(sourceId, { abs, reason, preview });
    return preview;
  }

  isAbstractVisible(sourceId: string): boolean {
    if (this.filters().showAbstracts) {
      return !this.collapsedAbstracts().has(sourceId);
    }
    return this.expandedWhenHidden().has(sourceId);
  }

  toggleAbstractVisible(sourceId: string): void {
    if (this.filters().showAbstracts) {
      this.collapsedAbstracts.update((prev) => {
        const next = new Set(prev);
        if (next.has(sourceId)) next.delete(sourceId);
        else next.add(sourceId);
        return next;
      });
    } else {
      this.expandedWhenHidden.update((prev) => {
        const next = new Set(prev);
        if (next.has(sourceId)) next.delete(sourceId);
        else next.add(sourceId);
        return next;
      });
    }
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
    const drafts = this.rowState().reasonDrafts;
    return Object.prototype.hasOwnProperty.call(drafts, sourceId) ? drafts[sourceId] : fallback;
  }

  reasonStatus(sourceId: string): 'saving' | 'saved' | '' {
    return this.rowState().reasonStatuses[sourceId] ?? '';
  }

  hasUndecidedDraft(sourceId: string, st: ScreeningStatus): boolean {
    const hasHumanDec = st.owner === 'human' && (st.decision === 'include' || st.decision === 'exclude');
    if (hasHumanDec) return false;
    const drafts = this.rowState().reasonDrafts;
    return Object.prototype.hasOwnProperty.call(drafts, sourceId) && Boolean(drafts[sourceId].trim());
  }

  onReasonEnter(ev: Event, sourceId: string, sourceSlug: string, status: ScreeningStatus): void {
    if ('shiftKey' in ev && (ev as KeyboardEvent).shiftKey) return;
    ev.preventDefault();
    this.saveReason.emit({ sourceId, sourceSlug, status });
  }
}

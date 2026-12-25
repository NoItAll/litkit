import { Component, DestroyRef, ElementRef, HostListener, afterRenderEffect, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ApiService, UploadError } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { EventsService } from '../../core/events.service';
import {
  computePageOffset,
  describePageNumbering,
  formatPageRef,
  offsetToAnchorPair,
  sourcePdfPageLabels,
} from '../../core/page-labels';
import { ToastService } from '../../core/toast.service';
import {
  READER_SPLIT_MAX_PCT,
  READER_SPLIT_MIN_PCT,
  clampSplitPct,
  expandCollectionDescendants,
  extractError,
  kindLabel,
  readSplitPct,
  writeSplitPct,
} from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import {
  AnnotationsOverviewComponent,
  buildAnnotationJumpTarget,
  hasAnnotationComment,
  parseAnnotationSectionLines,
} from '../../shared/annotations-overview.component';
import { ChatPanelComponent, ChatSendEvent } from '../../shared/chat-panel.component';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { ModelPickerComponent } from '../../shared/model-picker.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import {
  CodedLinePill,
  SourceJumpTarget,
  SourceSelectionEvent,
  SourceViewerComponent,
} from '../../shared/source-viewer.component';

type SourceKind = 'paper' | 'transcript';
type ReaderTab = 'chat' | 'codes' | 'highlights' | 'profile' | 'claims';
type ClaimKind = 'finding' | 'cited' | 'question' | 'critique' | 'method' | 'paper_rq';
type CodingMode = 'deductive' | 'style-guided' | 'hybrid';
type DrawerKind = 'meta' | 'collections' | 'delete' | null;

interface CodeDraft {
  sourceId: string;
  text: string;
  page: number | null;
  lines: number[] | null;
  speaker: string;
  mode: 'existing' | 'new';
  codebookSlug: string;
  codeId: string;
  tier1: string;
  tier2: string;
  tier3: string;
  definition: string;
  note: string;
}

const LAST_CB_STORAGE_KEY = 'litkit-last-codebook';
const LAST_CODE_STORAGE_PREFIX = 'litkit-last-code:';
const PAPER_SPLIT_STORAGE_KEY = 'litkit-paper-split-pct';
const PAPER_SPLIT_DEFAULT_PCT = 60;

interface UploadSummary {
  added: number;
  staged: number;
  autoNamingRunning: boolean;
  autoNamingJobId: string;
  newCollections: string[];
  warnings: Array<{ filename: string; text: string; slug?: string }>;
  failures: Array<{ filename: string; reason: string; duplicateSlug?: string; duplicateTitle?: string }>;
}

interface ClaimDraft {
  sourceId: string;
  text: string;
  page: number | null;
  lines: number[] | null;
  speaker: string;
  locatorType: 'page' | 'line';
  kind: ClaimKind;
  statement: string;
  paperRqIds: string[];
}

interface InboxDraft {
  title: string;
  year: string;
  slug: string;
}

const PICOTS_FIELDS: Array<{ key: string; label: string }> = [
  { key: 'population', label: 'Population' },
  { key: 'intervention', label: 'Intervention' },
  { key: 'comparison', label: 'Comparison' },
  { key: 'outcome', label: 'Outcome' },
  { key: 'time', label: 'Time' },
  { key: 'setting', label: 'Setting' },
  { key: 'design', label: 'Design' },
];
const EXTRACT_TARGETS: Array<{ key: string; label: string; hint: string; transcript?: boolean }> = [
  { key: 'paper_rqs', label: 'Paper’s own aims / RQs', hint: 'The questions this paper states or, failing that, its own aim, quoted (pq-)' },
  { key: 'findings', label: 'Findings', hint: "This source's own empirical or analytical results (fn-)", transcript: true },
  { key: 'limitations', label: 'Limitations', hint: 'Author-stated limitations, assumptions, and future work quotes' },
  { key: 'definitions', label: 'Definitions', hint: 'Explicit definitions of key terms or constructs', transcript: true },
  { key: 'methods', label: 'Methods', hint: 'Techniques, algorithms and AI models it uses, compares or introduces (mt-), shared across papers' },
  { key: 'cited', label: 'Cited Claims', hint: 'Claims attributed to other cited works (fa-)' },
  { key: 'profile', label: 'PICOTS Profile', hint: 'Empirical/review study design fields (population, intervention, comparison, outcome, time, setting, design)' },
  { key: 'models', label: 'Explanations and processes', hint: 'How things relate and why, or what to do in which order (mo-). Not AI models.', transcript: true },
  { key: 'critique', label: 'Critique', hint: 'What an AI reviewer would object to, tied to the passage. Never evidence. Uses the main model.' },
];
const PASSAGE_GROUPS: Array<{ label: string; match: string }> = [
  { label: 'Limitations', match: 'limitation' },
  { label: 'Assumptions', match: 'assumption' },
  { label: 'Future work', match: 'future-work' },
  { label: 'Definitions', match: 'definition' },
  { label: 'Critique', match: 'critique' },
];
const READER_PANEL_TABLES = new Set(['items', 'item_quotes', 'item_paper_rqs', 'item_objections', 'quotes', 'methods', 'method_quotes', 'source_paper_rqs', 'source_profile_fields', 'source_types', 'source_rq_coverage', 'source_summaries', 'source_figures', 'code_assignments', 'visualizations']);
const DEFAULT_EXTRACT_ONLY: string[] = ['paper_rqs', 'findings', 'limitations'];

@Component({
  selector: 'lk-papers',
  standalone: true,
  imports: [
    FormsModule,
    RouterLink,
    OwnerBadgeComponent,
    CheckBadgeComponent,
    ExportMenuComponent,
    ModelPickerComponent,
    ChatPanelComponent,
    SourceViewerComponent,
    AnnotationsOverviewComponent,
  ],
  template: `
    @if (!activeSlug()) {
      <!-- ==================== MODE A: LIBRARY VIEW ==================== -->
      <div
        class="page-wrap"
        (dragenter)="onPageDragEnter($event)"
        (dragover)="onDragOver($event)"
        (dragleave)="onPageDragLeave($event)"
        (drop)="onDrop($event)"
      >
        <header class="lib-head row between">
          <div>
            <h1>Sources</h1>
            <p class="muted lib-sub">
              @if (hasAnyFilter()) {
                Showing {{ filteredSources().length }} of {{ sources().length }} {{ sources().length === 1 ? 'source' : 'sources' }}
              } @else {
                {{ sources().length }} {{ sources().length === 1 ? 'source' : 'sources' }}
              }
              @if (inbox().length > 0) {
                · {{ inbox().length }} waiting in Inbox
              }
              @if (hasAnyFilter()) {
                · <button type="button" class="link-btn" (click)="clearEverythingFilters()">Clear filters</button>
              }
            </p>
          </div>
          @if (sources().length > 0) { <a class="btn sm" routerLink="/reading-list">What to read next</a> }
        </header>

        <section
          class="card upload-strip"
          [class.drag-over]="dragOver()"
        >
          <div class="row between upload-main">
            <div class="row grow upload-lead">
              <label class="btn sm file-pick-btn" [class.disabled]="uploading()">
                Choose files
                <input
                  type="file"
                  multiple
                  accept=".pdf,.txt,.md"
                  class="sr-only"
                  [disabled]="uploading()"
                  (change)="onFileSelect($event)"
                />
              </label>
              @if (uploading()) {
                <span class="row upload-busy">
                  <span class="spinner" aria-hidden="true"></span>
                  <span>{{ uploadStatus() || 'Uploading & extracting…' }}</span>
                </span>
              } @else {
                <span class="muted drop-hint">Drop .pdf, .txt, or .md files anywhere on this page</span>
              }
            </div>

            <div class="row upload-opts">
              <select
                class="opt-select"
                [value]="uploadKind()"
                aria-label="Upload kind"
                (change)="uploadKind.set($any($event.target).value)"
              >
                <option value="paper">Paper</option>
                <option value="transcript">Transcript</option>
              </select>
              @if (uploadKind() === 'transcript') {
                <input
                  type="text"
                  [(ngModel)]="uploadStudyText"
                  name="uploadStudy"
                  class="col-input"
                  list="studies-datalist"
                  placeholder="Study (optional)"
                  aria-label="Interview study"
                />
                <datalist id="studies-datalist">
                  @for (st of allStudies(); track String(st['id'])) {
                    <option [value]="String(st['name'])"></option>
                  }
                </datalist>
              }
              <label class="check-inline">
                <input
                  type="checkbox"
                  [checked]="stageToInbox()"
                  (change)="onStageToggle($any($event.target).checked)"
                />
                <span>Auto-name via Inbox</span>
              </label>
              <input
                type="text"
                [(ngModel)]="uploadCollectionsText"
                name="uploadCols"
                class="col-input"
                list="upload-collections-datalist"
                placeholder="Collections (optional)"
                aria-label="Upload collections"
              />
              <datalist id="upload-collections-datalist">
                @for (c of allCollections(); track String(c['id'])) {
                  <option [value]="String(c['path'] || c['name'])"></option>
                }
              </datalist>
            </div>
          </div>
        </section>

        @if (uploadSummary(); as us) {
          <div
            [class]="'alert upload-summary ' + (us.failures.length > 0 ? 'danger-alert' : (us.warnings.length > 0 ? 'warn' : 'info-alert'))"
            role="status"
          >
            <div class="row between">
              <div class="upload-summary-lines">
                <div>
                  @if (us.added > 0) { <strong>Added {{ us.added }}.</strong> }
                  @if (us.staged > 0) {
                    <strong>Staged {{ us.staged }} into Inbox.</strong>
                    @if (us.autoNamingRunning) {
                      <span> Auto-naming is running in the background (<a routerLink="/desk">View on Desk</a>).</span>
                    }
                  }
                  @if (us.newCollections.length > 0) {
                    <span class="muted"> New collection{{ us.newCollections.length === 1 ? '' : 's' }}: {{ us.newCollections.join(', ') }}.</span>
                  }
                </div>
                @for (w of us.warnings; track w.filename + w.text) {
                  <div class="upload-warn-line">
                    ⚠ <strong>{{ w.filename }}</strong>: {{ w.text }}
                    @if (w.slug) {
                      <button type="button" class="link-btn" (click)="openPaper(w.slug!)">Open →</button>
                    }
                  </div>
                }
                @if (us.failures.length > 0) {
                  <div class="upload-fail-list">
                    <strong>Not added ({{ us.failures.length }}):</strong>
                    @for (f of us.failures; track f.filename + $index) {
                      <div class="upload-fail-row">
                        <span class="mono">{{ f.filename }}</span> — {{ f.reason }}
                        @if (f.duplicateSlug) {
                          <button type="button" class="link-btn" (click)="openPaper(f.duplicateSlug!)">Open existing →</button>
                        }
                      </div>
                    }
                  </div>
                }
              </div>
              <button type="button" class="ghost sm" (click)="uploadSummary.set(null)" aria-label="Dismiss upload summary">✕</button>
            </div>
          </div>
        }

        @if (duplicateNotice(); as dup) {
          <div class="alert warn row between" role="status">
            <span>
              Already in library: <strong>{{ dup.title }}</strong>
            </span>
            <div class="row">
              <button type="button" class="link-btn" (click)="openPaper(dup.slug)">Open existing source →</button>
              <button type="button" class="ghost sm" (click)="duplicateNotice.set(null)">✕</button>
            </div>
          </div>
        }

        @if (inbox().length > 0) {
          <section class="card inbox-card">
            <div class="row between inbox-head">
              <div class="row">
                <h2>Inbox ({{ inbox().length }} waiting)</h2>
                @if (autoNamingActive()) {
                  <span class="row upload-busy tiny-hint">
                    <span class="spinner sm-spin" aria-hidden="true"></span>
                    <span>Auto-naming running in background…</span>
                    <a routerLink="/desk" class="note-open-link">View Desk →</a>
                  </span>
                }
              </div>
              <div class="row">
                <button type="button" class="sm" [disabled]="inboxBusy() || autoNamingActive()" (click)="runInbox(false)">
                  {{ autoNamingActive() ? 'Auto-naming…' : 'Auto-name all (/inbox)' }}
                </button>
                <button type="button" class="sm" [disabled]="inboxBusy()" (click)="runInbox(true)">
                  {{ inboxBusy() ? 'Filing…' : 'File all by filename' }}
                </button>
              </div>
            </div>

            <div class="inbox-list">
              @for (item of inbox(); track String(item['inbox_id'])) {
                <div class="inbox-row">
                  <div class="row between inbox-row-top">
                    <div class="row grow">
                      <span class="mono inbox-file">{{ item['filename'] }}</span>
                      <span class="chip">{{ item['kind'] || 'paper' }}</span>
                      @if (item['page1_excerpt']) {
                        <button
                          type="button"
                          class="ghost sm"
                          (click)="toggleInboxPreview(String(item['inbox_id']))"
                        >
                          {{ expandedInboxId() === String(item['inbox_id']) ? 'Hide preview' : 'Page 1 preview' }}
                        </button>
                      }
                    </div>
                    <div class="row">
                      <button
                        type="button"
                        class="primary sm"
                        [disabled]="inboxRowBusy() === String(item['inbox_id'])"
                        (click)="fileInboxItem(item)"
                      >
                        {{ inboxRowBusy() === String(item['inbox_id']) ? 'Filing…' : 'File' }}
                      </button>
                      <button
                        type="button"
                        class="ghost sm"
                        [disabled]="inboxRowBusy() === String(item['inbox_id'])"
                        (click)="removeInboxItem(String(item['inbox_id']))"
                      >
                        Remove
                      </button>
                    </div>
                  </div>

                  <div class="row inbox-fields">
                    <input
                      type="text"
                      class="grow inbox-in"
                      [value]="inboxDraft(item).title"
                      (input)="updateInboxDraft(item, 'title', $any($event.target).value)"
                      placeholder="Title"
                      aria-label="Inbox title"
                    />
                    <input
                      type="text"
                      class="year-in inbox-in"
                      [value]="inboxDraft(item).year"
                      (input)="updateInboxDraft(item, 'year', $any($event.target).value)"
                      placeholder="Year"
                      aria-label="Inbox year"
                    />
                    <input
                      type="text"
                      class="slug-in inbox-in mono"
                      [value]="inboxDraft(item).slug"
                      (input)="updateInboxDraft(item, 'slug', $any($event.target).value)"
                      placeholder="slug (auto)"
                      aria-label="Inbox slug"
                    />
                  </div>

                  @if (expandedInboxId() === String(item['inbox_id'])) {
                    <pre class="inbox-preview">{{ item['page1_excerpt'] }}</pre>
                  }
                </div>
              }
            </div>
          </section>
        }

        <div class="filter-bar">
          <div class="row between filter-top">
            <div class="row grow search-cluster">
              <div class="seg search-mode-seg" role="group" aria-label="Search mode">
                <button type="button" [class.active]="searchMode() === 'filter'" (click)="setSearchMode('filter')">Filter</button>
                <button type="button" [class.active]="searchMode() === 'fulltext'" (click)="setSearchMode('fulltext')">Full-text</button>
              </div>
              <input
                type="search"
                [value]="searchQuery()"
                (input)="onSearchInput($any($event.target).value)"
                (keydown.enter)="searchMode() === 'fulltext' && runFullTextSearch()"
                class="search-input grow"
                [placeholder]="searchMode() === 'fulltext' ? 'Search inside source text, claims, and quotes… (Enter)' : 'Filter title, authors, slug, venue, year, DOI…'"
                aria-label="Search sources"
              />
              @if (searchMode() === 'fulltext') {
                <label class="ft-ctx-check muted" title="Include preceding and following paragraphs for matched source passages">
                  <input
                    type="checkbox"
                    [checked]="fullTextContext()"
                    (change)="onFullTextContextChange($any($event.target).checked)"
                  />
                  <span>Context</span>
                </label>
                <button type="button" class="primary sm" [disabled]="!searchQuery().trim() || fullTextLoading()" (click)="runFullTextSearch()">
                  {{ fullTextLoading() ? 'Searching…' : 'Search' }}
                </button>
              }
            </div>

            <div class="row filter-right">
              <div class="row kind-chips" role="group" aria-label="Filter by kind">
                <button type="button" class="pill" [class.active]="kindFilter() === 'all'" (click)="kindFilter.set('all')">All</button>
                <button type="button" class="pill" [class.active]="kindFilter() === 'paper'" (click)="kindFilter.set('paper')">Papers</button>
                <button type="button" class="pill" [class.active]="kindFilter() === 'transcript'" (click)="kindFilter.set('transcript')">Transcripts</button>
              </div>

              <button
                type="button"
                class="pill"
                [class.active]="filtersOpen() || activeFilterCount() > 0"
                (click)="filtersOpen.set(!filtersOpen())"
              >
                Filters@if (activeFilterCount() > 0) { ({{ activeFilterCount() }})}
              </button>

              <select
                class="sort-select"
                [value]="sortBy()"
                aria-label="Sort sources"
                (change)="sortBy.set($any($event.target).value)"
              >
                <option value="title">Sort: Title</option>
                <option value="year_desc">Sort: Year ↓</option>
                <option value="year_asc">Sort: Year ↑</option>
                <option value="recent">Sort: Recent</option>
              </select>
            </div>
          </div>

          @if (searchMode() === 'fulltext' && fullTextRan()) {
            <div class="ft-banner row between">
              <span class="muted">
                @if (fullTextCapped()) {
                  Full-text ({{ fullTextMode() || 'hybrid' }}): showing first <strong>{{ fullTextHitCount() }}</strong> matches (at least <strong>{{ filteredSources().length }}</strong> source{{ filteredSources().length === 1 ? '' : 's' }} for “{{ fullTextQuery() }}”; refine search for complete results)
                } @else {
                  Full-text ({{ fullTextMode() || 'hybrid' }}): <strong>{{ filteredSources().length }}</strong> matching source{{ filteredSources().length === 1 ? '' : 's' }} for “{{ fullTextQuery() }}”
                }
              </span>
              <button type="button" class="ghost sm" (click)="clearFullTextSearch()">Clear search</button>
            </div>
          }

          @if (filtersOpen()) {
            <section class="card meta-filter-panel" aria-label="Metadata filters">
              <div class="meta-filter-grid">
                <div class="mf-block mf-span-2">
                  <div class="row between mf-head">
                    <span class="field-lbl">Venue / Conference</span>
                    @if (venueFacets().length > 0) {
                      <button
                        type="button"
                        class="ghost sm"
                        [disabled]="standardizingVenues()"
                        (click)="standardizeAllVenues()"
                        title="Normalize conference/journal names offline"
                      >
                        {{ standardizingVenues() ? 'Standardizing…' : 'Standardize venues' }}
                      </button>
                    }
                  </div>
                  @if (venueFacets().length === 0) {
                    <span class="muted tiny-hint">No venues recorded yet.</span>
                  } @else {
                    <div class="row facet-pills">
                      @for (vf of venueFacets(); track vf.name) {
                        <button
                          type="button"
                          class="pill"
                          [class.active]="activeVenues().has(vf.name)"
                          (click)="toggleVenueFilter(vf.name)"
                        >
                          {{ vf.name }} <span class="mono muted">({{ vf.count }})</span>
                        </button>
                      }
                    </div>
                  }
                </div>

                <div class="mf-block">
                  <span class="field-lbl">Year range</span>
                  <div class="row year-range">
                    <input
                      type="number"
                      class="year-in"
                      [ngModel]="yearMin()"
                      (ngModelChange)="yearMin.set($event ? String($event) : '')"
                      name="fYearMin"
                      placeholder="From"
                      aria-label="Minimum year"
                    />
                    <span class="muted">–</span>
                    <input
                      type="number"
                      class="year-in"
                      [ngModel]="yearMax()"
                      (ngModelChange)="yearMax.set($event ? String($event) : '')"
                      name="fYearMax"
                      placeholder="To"
                      aria-label="Maximum year"
                    />
                  </div>
                </div>

                <div class="mf-block">
                  <span class="field-lbl">Author</span>
                  <input
                    type="text"
                    class="mf-input"
                    [ngModel]="authorFilter()"
                    (ngModelChange)="authorFilter.set($event)"
                    name="fAuthor"
                    list="authors-datalist"
                    placeholder="Filter by author…"
                    aria-label="Filter by author"
                  />
                  <datalist id="authors-datalist">
                    @for (a of allAuthors(); track a) {
                      <option [value]="a"></option>
                    }
                  </datalist>
                </div>

                <div class="mf-block">
                  <span class="field-lbl">Source type</span>
                  <select
                    class="mf-input"
                    [value]="typeFilter()"
                    aria-label="Filter by source type"
                    (change)="typeFilter.set($any($event.target).value)"
                  >
                    <option value="">Any type</option>
                    @for (t of allPaperTypes(); track t) {
                      <option [value]="t">{{ t }}</option>
                    }
                  </select>
                </div>

                <div class="mf-block">
                  <span class="field-lbl">Status</span>
                  <div class="seg" role="group" aria-label="Filter by status">
                    <button type="button" [class.active]="statusFilter() === 'all'" (click)="statusFilter.set('all')">All</button>
                    <button type="button" [class.active]="statusFilter() === 'human'" (click)="statusFilter.set('human')">Human</button>
                    <button type="button" [class.active]="statusFilter() === 'agent'" (click)="statusFilter.set('agent')">Agent</button>
                    <button type="button" [class.active]="statusFilter() === 'unassigned'" (click)="statusFilter.set('unassigned')">Unassigned</button>
                  </div>
                </div>
              </div>
              @if (activeFilterCount() > 0) {
                <div class="row mf-foot">
                  <button type="button" class="ghost sm" (click)="clearAllFilters()">Reset all filters</button>
                </div>
              }
            </section>
          }

          @if (activeFilterCount() > 0) {
            <div class="row active-chips-bar">
              @for (v of Array.from(activeVenues()); track v) {
                <span class="chip filter-chip">Venue: {{ v }} <button type="button" class="chip-x" (click)="toggleVenueFilter(v)">×</button></span>
              }
              @if (yearMin() || yearMax()) {
                <span class="chip filter-chip">Year: {{ yearMin() || '…' }}–{{ yearMax() || '…' }} <button type="button" class="chip-x" (click)="yearMin.set(''); yearMax.set('')">×</button></span>
              }
              @if (authorFilter().trim()) {
                <span class="chip filter-chip">Author: {{ authorFilter().trim() }} <button type="button" class="chip-x" (click)="authorFilter.set('')">×</button></span>
              }
              @if (typeFilter()) {
                <span class="chip filter-chip">Type: {{ typeFilter() }} <button type="button" class="chip-x" (click)="typeFilter.set('')">×</button></span>
              }
              @if (statusFilter() !== 'all') {
                <span class="chip filter-chip">Status: {{ statusFilter() }} <button type="button" class="chip-x" (click)="statusFilter.set('all')">×</button></span>
              }
              <button type="button" class="ghost sm" (click)="clearAllFilters()">Clear all</button>
            </div>
          }

          <div class="row col-bar">
            @for (c of allCollections(); track String(c['id'])) {
              <button
                type="button"
                class="pill"
                [class.active]="activeCollections().has(String(c['name']))"
                (click)="toggleCollectionFilter(String(c['name']))"
                [title]="String(c['path'] || c['name']) + (c['description'] ? ' — ' + c['description'] : '')"
              >
                {{ c['path'] || c['name'] }}
              </button>
            }

            @if (activeCollections().size > 1) {
              <div class="seg col-mode" role="group" aria-label="Collection match mode">
                <button type="button" [class.active]="colMatchMode() === 'any'" (click)="colMatchMode.set('any')">Any</button>
                <button type="button" [class.active]="colMatchMode() === 'all'" (click)="colMatchMode.set('all')">All</button>
              </div>
            }

            <div class="pop-anchor">
              <button type="button" class="pill" (click)="toggleAddCol($event)">+ Collection</button>
              @if (addColOpen()) {
                <form
                  class="popover-box fixed-popover"
                  [style.top.px]="addColPos()?.top ?? 80"
                  [style.left.px]="addColPos()?.left ?? 16"
                  (click)="$event.stopPropagation()"
                  (ngSubmit)="createCollection()"
                >
                  <div class="pop-title">New Collection</div>
                  <input
                    #addColNameInput
                    type="text"
                    [(ngModel)]="newColName"
                    (ngModelChange)="addColError.set('')"
                    name="newColName"
                    placeholder="Collection name…"
                    aria-label="Collection name"
                  />
                  @if (addColError()) {
                    <div class="alert field-alert" role="alert">{{ addColError() }}</div>
                  }
                  <input type="text" [(ngModel)]="newColDesc" name="newColDesc" placeholder="Optional description" aria-label="Collection description" />
                  <div class="row between">
                    <button type="button" class="ghost sm" (click)="addColOpen.set(false); addColError.set('')">Cancel</button>
                    <button type="submit" class="primary sm" [disabled]="!newColName.trim()">Create</button>
                  </div>
                </form>
              }
            </div>
            <a class="manage-cols-link muted" routerLink="/collections">Manage collections →</a>
          </div>
        </div>

        @if (selectedIds().size > 0) {
          <div class="bulk-bar row between" role="region" aria-label="Bulk actions">
            <div class="row bulk-actions-row">
              <strong>{{ visibleSelectedIds().length }} selected</strong>
              @if (hiddenSelectedCount() > 0) {
                <span class="muted tiny-hint">({{ hiddenSelectedCount() }} hidden by filter · <button type="button" class="link-btn" (click)="deselectHidden()">Deselect hidden</button>)</span>
              }
              <div class="pop-anchor">
                <button type="button" class="sm" [disabled]="visibleSelectedIds().length === 0" (click)="toggleBulkCol($event)">Add to collection…</button>
                @if (bulkColOpen()) {
                  <div
                    class="popover-box fixed-popover bulk-col-popover"
                    [style.top.px]="bulkColPos()?.top ?? 80"
                    [style.left.px]="bulkColPos()?.left ?? 16"
                    (click)="$event.stopPropagation()"
                  >
                    <div class="pop-title">Add {{ visibleSelectedIds().length }} visible to</div>
                    @if (allCollections().length > 8) {
                      <input
                        type="search"
                        [ngModel]="bulkColFilter()"
                        (ngModelChange)="bulkColFilter.set($event)"
                        name="bulkColFilter"
                        class="bulk-col-filter"
                        placeholder="Filter collections…"
                        aria-label="Filter collections"
                      />
                    }
                    @if (filteredBulkCollections().length === 0) {
                      <p class="muted">{{ allCollections().length === 0 ? 'Create a collection first.' : 'No matching collections.' }}</p>
                    } @else {
                      <div class="stack-xs bulk-col-list">
                        @for (c of filteredBulkCollections(); track String(c['id'])) {
                          <button type="button" class="menu-item bulk-col-item" (click)="bulkAddToCollection(String(c['name']))">
                            {{ c['path'] || c['name'] }}
                          </button>
                        }
                      </div>
                    }
                  </div>
                }
              </div>
              @if (bulkSuggestingCols()) {
                <span class="muted tiny-hint">
                  {{ bulkMatchProgress() ? 'Matching ' + bulkMatchProgress()!.current + ' of ' + bulkMatchProgress()!.total : 'Finding collections…' }}
                </span>
                <button type="button" class="ghost sm danger-item" (click)="stopBulkSuggestCollections()">Stop</button>
              } @else {
                <button
                  type="button"
                  class="primary sm"
                  [disabled]="visibleSelectedIds().length === 0 || allCollections().length === 0"
                  (click)="runBulkSuggestCollections()"
                  title="Analyze visible selected sources and queue per-source collection suggestions on Desk"
                >
                  Find matching collections
                </button>
              }
              <button type="button" class="sm" [disabled]="visibleSelectedIds().length === 0" (click)="runBulkVerify(false)">Verify</button>
              <button type="button" class="sm" [disabled]="visibleSelectedIds().length === 0" (click)="runBulkVerify(true)">Blind audit</button>
              <button type="button" class="danger sm" [disabled]="visibleSelectedIds().length === 0" (click)="openDeleteSelected()">Delete ({{ visibleSelectedIds().length }})</button>
            </div>
            <button type="button" class="ghost sm" (click)="clearSelection()">Clear</button>
          </div>
        }

        @if (loadingSources() && sources().length === 0) {
          <div class="empty">Loading sources…</div>
        } @else if (libraryError() && sources().length === 0) {
          <div class="alert row between" role="alert">
            <span>{{ libraryError() }}</span>
            <button type="button" class="sm" (click)="loadLibrary()">Retry</button>
          </div>
        } @else if (filteredSources().length === 0) {
          <div class="empty">
            @if (sources().length === 0 && inbox().length > 0) {
              {{ inbox().length }} {{ inbox().length === 1 ? 'file is' : 'files are' }} waiting in the Inbox above.
            } @else if (sources().length === 0) {
              Your library is empty. Drop a PDF or transcript above to begin.
            } @else {
              No sources match the current search or filters.
              <button type="button" class="link-btn" (click)="clearEverythingFilters()">Clear filters</button>
            }
          </div>
        } @else {
          @if (libraryError()) {
            <div class="alert row between" role="alert">
              <span>{{ libraryError() }}</span>
              <button type="button" class="sm" (click)="loadLibrary()">Retry</button>
            </div>
          }
          <div class="table-wrap papers-table-wrap">
            <table>
              <thead>
                <tr>
                  <th class="col-chk">
                    <input
                      type="checkbox"
                      [checked]="allVisibleSelected()"
                      (change)="toggleSelectAllVisible($any($event.target).checked)"
                      aria-label="Select all visible sources"
                    />
                  </th>
                  <th>Title</th>
                  <th class="col-slug">Slug</th>
                  <th>Collections</th>
                  <th>Owner</th>
                  <th class="col-act"><span class="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                @for (src of filteredSources(); track String(src['id'])) {
                  <tr>
                    <td class="col-chk">
                      <input
                        type="checkbox"
                        [checked]="selectedIds().has(String(src['id']))"
                        (change)="toggleSelectOne(String(src['id']), $any($event.target).checked)"
                        [attr.aria-label]="'Select ' + src['title']"
                      />
                    </td>
                    <td>
                      <button type="button" class="link-btn title-link" (click)="openPaper(String(src['slug']))">
                        {{ src['title'] }}
                      </button>
                      <div class="muted meta-line">
                        {{ sourceMetaLine(src) }}
                        <span class="meta-slug mono"> · {{ src['slug'] }}</span>
                      </div>
                      @if (searchMode() === 'fulltext' && fullTextHitsFor(String(src['id'])).length > 0) {
                        <div class="ft-snippets">
                          @for (h of fullTextHitsFor(String(src['id'])).slice(0, 2); track String(h['unit_id'])) {
                            <button
                              type="button"
                              class="ft-snip-btn"
                              (click)="openPaperAtPage(String(src['slug']), h['page'], String(src['kind'] || ''))"
                            >
                              @if (fullTextContext() && h['prev_text']) {
                                <span class="ft-ctx-line muted">{{ truncate(String(h['prev_text']), 120) }}</span>
                              }
                              <span class="ft-match-line">
                                @if (h['page']) { <span class="mono muted">{{ String(src['kind']) === 'transcript' ? 'l.' : 'p.' }}{{ h['page'] }} · </span> }
                                <span>{{ truncate(String(h['text'] || ''), 160) }}</span>
                              </span>
                              @if (fullTextContext() && h['next_text']) {
                                <span class="ft-ctx-line muted">{{ truncate(String(h['next_text']), 120) }}</span>
                              }
                            </button>
                          }
                        </div>
                      }
                    </td>
                    <td class="mono muted slug-cell col-slug" [title]="String(src['slug'] || '')">{{ src['slug'] }}</td>
                    <td>
                      <div class="row col-pills">
                        @if (src['study_name']) {
                          <span class="chip study-chip">Study: {{ src['study_name'] }}</span>
                        }
                        @for (c of sourceCollections(src); track c) {
                          <span class="chip">{{ c }}</span>
                        }
                      </div>
                    </td>
                    <td>
                      <lk-owner-badge
                        [owner]="String(src['owner'] || 'agent')"
                        [originActor]="src['origin_actor'] ? String(src['origin_actor']) : null"
                        [originModel]="src['origin_model'] ? String(src['origin_model']) : null"
                        [approvedAt]="src['approved_at'] ? String(src['approved_at']) : null"
                      />
                    </td>
                    <td class="col-act">
                      <div class="row-actions">
                        <button
                          type="button"
                          class="ghost sm danger-item"
                          [attr.aria-label]="'Delete ' + src['title']"
                          title="Delete source"
                          (click)="openDeleteModal([src])"
                        >
                          Delete
                        </button>
                        <div class="pop-anchor">
                          <button type="button" class="ghost sm more-btn" aria-label="Source actions" (click)="toggleRowMenu(String(src['id']), $event)">⋯</button>
                          @if (rowMenuId() === String(src['id'])) {
                            <div
                              class="popover-menu row-popover-menu"
                              role="menu"
                              [style.top.px]="rowMenuPos()?.top ?? 0"
                              [style.right.px]="rowMenuPos()?.right ?? 8"
                              (click)="$event.stopPropagation()"
                            >
                              <button
                                type="button"
                                class="menu-item"
                                role="menuitem"
                                [disabled]="autoNamingId() === String(src['id'])"
                                (click)="autoNameSource(src)"
                              >
                                {{ autoNamingId() === String(src['id']) ? 'Auto-naming…' : 'Auto-name from content' }}
                              </button>
                              <button type="button" class="menu-item" role="menuitem" (click)="openPaperWithDrawer(String(src['slug']), 'meta')">
                                Edit metadata
                              </button>
                              <div class="menu-export">
                                <lk-export-menu [kind]="String(src['kind'])" [entityId]="String(src['id'])" [compact]="true" [includePdf]="Number(src['pages'] || 0) > 0" />
                              </div>
                              <button type="button" class="menu-item danger-item" role="menuitem" (click)="openDeleteModal([src])">
                                Delete…
                              </button>
                            </div>
                          }
                        </div>
                      </div>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }

        @if (deleteModalSources().length > 0) {
          <div class="modal-backdrop" (click)="closeDeleteModal()">
            <section
              #deleteModalEl
              class="modal-card"
              role="dialog"
              aria-modal="true"
              aria-labelledby="delete-papers-title"
              tabindex="-1"
              (keydown)="onDeleteModalKeydown($event)"
              (click)="$event.stopPropagation()"
            >
              <header class="row between modal-head">
                <h2 id="delete-papers-title">
                  {{ deleteModalSources().length === 1 ? 'Delete Source' : 'Delete ' + deleteModalSources().length + ' Sources' }}
                </h2>
                <button type="button" class="ghost sm" [disabled]="deleting()" (click)="closeDeleteModal()" aria-label="Close delete dialog">✕</button>
              </header>

              <div class="modal-body">
                <div class="del-target-list">
                  @for (s of deleteModalSources(); track String(s['id'])) {
                    <div class="del-target-row">
                      <strong class="del-target-title">{{ s['title'] }}</strong>
                      <span class="mono muted">{{ s['slug'] }}</span>
                    </div>
                  }
                </div>

                @if (deleteModalLoading()) {
                  <p class="muted row"><span class="spinner sm-spin" aria-hidden="true"></span> Calculating delete impact…</p>
                } @else if (deleteModalError()) {
                  <div class="alert">{{ deleteModalError() }}</div>
                } @else {
                  <p class="del-summary">
                    Permanently deletes the source file(s),
                    <strong>{{ deleteModalStats().quotes }}</strong> quote{{ deleteModalStats().quotes === 1 ? '' : 's' }}@if (deleteModalStats().annotations > 0) {, <strong>{{ deleteModalStats().annotations }}</strong> highlight{{ deleteModalStats().annotations === 1 ? '' : 's' }}}@if (deleteModalStats().chats > 0) {, <strong>{{ deleteModalStats().chats }}</strong> chat{{ deleteModalStats().chats === 1 ? '' : 's' }}}@if (deleteModalStats().codings > 0) {, <strong>{{ deleteModalStats().codings }}</strong> coding{{ deleteModalStats().codings === 1 ? '' : 's' }}}.
                    @if (deleteModalStats().humanItems > 0) {
                      Human-owned items preserved by default: <strong>{{ deleteModalStats().humanItems }}</strong>.
                    }
                  </p>

                  @if (deleteModalItems().length > 0) {
                    <div class="row between del-items-head">
                      <span class="field-lbl">Dependent knowledge items ({{ deleteModalItems().length }})</span>
                      <div class="row">
                        <button type="button" class="ghost sm" (click)="setDeleteModalPreset('ai')">AI only</button>
                        <button type="button" class="ghost sm" (click)="setDeleteModalPreset('all')">Select all</button>
                        <button type="button" class="ghost sm" (click)="setDeleteModalPreset('none')">Keep all</button>
                      </div>
                    </div>
                    <div class="del-items del-items-modal">
                      @for (entry of deleteModalItems(); track entry.itemId) {
                        <label class="del-item-row">
                          <input
                            type="checkbox"
                            [checked]="deleteModalCheckedIds().has(entry.itemId)"
                            (change)="toggleDeleteModalItem(entry.itemId, $any($event.target).checked)"
                          />
                          <lk-owner-badge [owner]="entry.owner" />
                          <span class="mono muted">{{ entry.kind }}</span>
                          @if (deleteModalSources().length > 1) {
                            <span class="chip">{{ entry.sourceSlugs.join(', ') }}</span>
                          }
                          <span class="del-stmt" [title]="entry.statement">{{ entry.statement }}</span>
                          @if (entry.otherSourcesCount > 0) {
                            <span class="muted tiny-hint">(+{{ entry.otherSourcesCount }} other)</span>
                          }
                        </label>
                      }
                    </div>
                  }
                }
              </div>

              <footer class="row between modal-foot">
                <span class="muted tiny-hint">This cannot be undone.</span>
                <div class="row">
                  <button type="button" class="ghost sm" [disabled]="deleting()" (click)="closeDeleteModal()">Cancel</button>
                  <button
                    type="button"
                    class="danger sm"
                    [disabled]="deleting() || deleteModalLoading() || Boolean(deleteModalError())"
                    (click)="confirmDeleteModal()"
                  >
                    {{ deleting() ? 'Deleting…' : (deleteModalSources().length === 1 ? 'Delete Source' : 'Delete ' + deleteModalSources().length + ' Sources') }}
                  </button>
                </div>
              </footer>
            </section>
          </div>
        }
      </div>
    } @else {
      <!-- ==================== MODE B: SPLIT-PANE READER VIEW ==================== -->
      <div class="reader-shell">
        @if (selected(); as sel) {
          <header class="reader-toolbar">
            <div class="tb-left">
              <button type="button" class="ghost sm" (click)="backToLibrary()">← Library</button>
              <div class="tb-title-wrap">
                <div class="tb-title" [title]="String(sel['title'] || '')">{{ sel['title'] }}</div>
                <div class="tb-sub muted">{{ sourceShortSub(sel) }}</div>
              </div>
            </div>

            <div class="tb-right">
              <button type="button" class="sm" [class.active-btn]="panelOpen()" (click)="panelOpen.set(!panelOpen())">Panel</button>

              <div class="pop-anchor">
                <button type="button" class="ghost sm more-btn" aria-label="More source options" (click)="toggleMoreMenu($event)">⋯</button>
                @if (moreMenuOpen()) {
                  <div class="popover-menu" role="menu" (click)="$event.stopPropagation()">
                    <button
                      type="button"
                      class="menu-item"
                      role="menuitem"
                      [disabled]="autoNamingId() === String(sel['id'])"
                      (click)="autoNameSource(sel)"
                    >
                      {{ autoNamingId() === String(sel['id']) ? 'Auto-naming…' : 'Auto-name from content' }}
                    </button>
                    <button type="button" class="menu-item" role="menuitem" (click)="openDrawer('meta', sel)">Edit metadata &amp; slug</button>
                    <button type="button" class="menu-item" role="menuitem" (click)="openDrawer('collections', sel)">Collections</button>
                    <a class="menu-item" role="menuitem" routerLink="/knowledge/viz" [queryParams]="{ map: sel['id'] }">What this source supports</a>
                    <div class="menu-export">
                      <lk-export-menu [kind]="String(sel['kind'])" [entityId]="String(sel['id'])" [compact]="true" [includePdf]="Number(sel['pages'] || 0) > 0" />
                    </div>
                    <button type="button" class="menu-item danger-item" role="menuitem" (click)="openDrawer('delete', sel)">Delete…</button>
                  </div>
                }
              </div>
            </div>
          </header>

          @if (drawer() === 'meta') {
            <section class="mgmt-drawer">
              <div class="row between drawer-top">
                <div class="row">
                  <strong>Metadata &amp; Content Rename</strong>
                  <button type="button" class="primary sm" [disabled]="autoNamingId() === String(sel['id'])" (click)="autoNameSource(sel, autoNameInspectMore())">
                    @if (autoNamingId() === String(sel['id'])) {
                      <span class="spinner sm-spin" aria-hidden="true"></span> Naming…
                    } @else {
                      Auto-name
                    }
                  </button>
                  <label class="check-inline muted" title="If page 1 lacks venue/year/DOI, let the agent inspect additional pages and stop early if absent">
                    <input
                      type="checkbox"
                      [checked]="autoNameInspectMore()"
                      (change)="autoNameInspectMore.set($any($event.target).checked)"
                    />
                    <span>Scan more pages if needed</span>
                  </label>
                </div>
                <button type="button" class="ghost sm" (click)="drawer.set(null)">Close</button>
              </div>
              <form class="meta-grid" (ngSubmit)="saveMetadata(sel)">
                @if (metaError()) {
                  <div class="alert span-4" role="alert">{{ metaError() }}</div>
                }
                <label class="field-col span-2">
                  <span class="field-lbl">Title</span>
                  <input type="text" [(ngModel)]="metaTitle" (ngModelChange)="metaError.set('')" name="mTitle" />
                </label>
                <label class="field-col span-2">
                  <span class="field-lbl">Authors (;-separated)</span>
                  <input type="text" [(ngModel)]="metaAuthors" name="mAuthors" placeholder="Smith, A.; Doe, J." />
                </label>
                <label class="field-col">
                  <span class="field-lbl">Year (blank to clear)</span>
                  <input type="text" [(ngModel)]="metaYear" (ngModelChange)="metaError.set('')" name="mYear" placeholder="2024" />
                </label>
                <label class="field-col">
                  <span class="field-lbl">Venue (standardized)</span>
                  <input type="text" [(ngModel)]="metaVenue" name="mVenue" placeholder="Journal / Conference" />
                  @if (sel['venue_raw']) {
                    <span class="muted tiny-hint">Printed: {{ sel['venue_raw'] }}</span>
                  }
                </label>
                <label class="field-col">
                  <span class="field-lbl">DOI</span>
                  <input type="text" [(ngModel)]="metaDoi" name="mDoi" placeholder="10.xxxx/..." />
                </label>
                <label class="field-col">
                  <span class="field-lbl">Slug</span>
                  <input type="text" [(ngModel)]="metaSlug" (ngModelChange)="metaError.set('')" name="mSlug" class="mono" />
                  <span class="muted tiny-hint">Short name used in links and exports</span>
                </label>
                @if (Number(sel['pages'] || 0) > 0) {
                  <div class="field-col span-4">
                    <div class="row between">
                      <span class="field-lbl">Reference page numbering · <span class="muted">{{ describePageNumbering(sel) }}</span></span>
                      <div class="row">
                        <button
                          type="button"
                          class="ghost sm"
                          (click)="setMetaPageAnchor(page(), 1)"
                          [title]="'Map current PDF page ' + page() + ' to reference page 1'"
                        >
                          Current PDF p. {{ page() }} = p. 1
                        </button>
                        @if (metaPageOffsetActive) {
                          <button type="button" class="ghost sm" (click)="clearMetaPageAnchor()">
                            {{ hasPdfPageLabels(sel) ? 'Use PDF labels' : 'Reset to 1–N' }}
                          </button>
                        }
                      </div>
                    </div>
                    <div class="row page-anchor-row">
                      <label class="check-inline">
                        <input type="checkbox" [(ngModel)]="metaPageOffsetActive" name="mPgOffOn" />
                        <span>Manual override:</span>
                      </label>
                      <span class="muted">PDF page</span>
                      <input
                        type="number"
                        class="page-anchor-in mono"
                        min="1"
                        [max]="Number(sel['pages'] || 1)"
                        [disabled]="!metaPageOffsetActive"
                        [(ngModel)]="metaPdfAnchor"
                        name="mPdfAnchor"
                        aria-label="Technical PDF page"
                      />
                      <span class="muted">= Ref page</span>
                      <input
                        type="number"
                        class="page-anchor-in mono"
                        min="1"
                        [disabled]="!metaPageOffsetActive"
                        [(ngModel)]="metaRefAnchor"
                        name="mRefAnchor"
                        aria-label="Reference page number"
                      />
                    </div>
                  </div>
                }
                <div class="row meta-actions span-2">
                  <button type="submit" class="primary sm" [disabled]="savingMeta()">{{ savingMeta() ? 'Saving…' : 'Save' }}</button>
                  <button type="button" class="ghost sm" (click)="drawer.set(null); metaError.set('')">Cancel</button>
                </div>
              </form>
            </section>
          }

          @if (drawer() === 'collections') {
            <section class="mgmt-drawer">
              <div class="row between drawer-top">
                <div class="row">
                  <strong>Collections</strong>
                  <button type="button" class="sm" [disabled]="suggestingCols()" (click)="suggestCollections(sel)">
                    {{ suggestingCols() ? 'Suggesting…' : 'Suggest collections' }}
                  </button>
                </div>
                <button type="button" class="ghost sm" (click)="drawer.set(null)">Close</button>
              </div>

              @if (suggestedCols().length > 0) {
                <div class="row suggest-row">
                  <span class="muted">Suggested:</span>
                  @for (s of suggestedCols(); track String(s['name'])) {
                    <button
                      type="button"
                      class="pill"
                      [class.active]="editColSelection().has(String(s['name']))"
                      (click)="toggleEditCol(String(s['name']), !editColSelection().has(String(s['name'])))"
                    >
                      + {{ s['name'] }}
                    </button>
                  }
                </div>
              }

              @if (allCollections().length === 0) {
                <p class="muted">No collections exist yet. Create one in the library filter bar.</p>
              } @else {
                <div class="row col-checks">
                  @for (c of allCollections(); track String(c['id'])) {
                    <label class="check-inline">
                      <input
                        type="checkbox"
                        [checked]="editColSelection().has(String(c['name']))"
                        (change)="toggleEditCol(String(c['name']), $any($event.target).checked)"
                      />
                      <span>{{ c['path'] || c['name'] }}</span>
                    </label>
                  }
                </div>
              }

              <div class="row drawer-foot">
                <button type="button" class="primary sm" [disabled]="savingCols()" (click)="saveSourceCollections(sel)">
                  {{ savingCols() ? 'Saving…' : 'Save' }}
                </button>
                <button type="button" class="ghost sm" (click)="drawer.set(null)">Cancel</button>
              </div>
            </section>
          }

          @if (drawer() === 'delete') {
            <section class="mgmt-drawer delete-drawer">
              <div class="row between drawer-top">
                <strong>Delete Source</strong>
                <button type="button" class="ghost sm" (click)="drawer.set(null)">Cancel</button>
              </div>

              @if (deletePlan(); as dp) {
                <p class="del-summary">
                  Permanently deletes <strong>{{ sel['slug'] }}</strong>,
                  <strong>{{ dp['quotes_count'] }}</strong> quote{{ Number(dp['quotes_count']) === 1 ? '' : 's' }}@if (Number(dp['annotations_count'] || 0) > 0) {, <strong>{{ dp['annotations_count'] }}</strong> highlight{{ Number(dp['annotations_count']) === 1 ? '' : 's' }}}@if (Number(dp['chats_count'] || 0) > 0) {, <strong>{{ dp['chats_count'] }}</strong> chat{{ Number(dp['chats_count']) === 1 ? '' : 's' }}}@if (Number(dp['code_assignments_count'] || 0) > 0) {, <strong>{{ dp['code_assignments_count'] }}</strong> coding{{ Number(dp['code_assignments_count']) === 1 ? '' : 's' }}}.
                  Human-owned items preserved by default: <strong>{{ dp['human_owned_items'] }}</strong>.
                </p>

                @if (deleteDirectItems(dp).length > 0) {
                  <div class="del-items">
                    @for (it of deleteDirectItems(dp); track String(it['id'])) {
                      <label class="del-item-row">
                        <input
                          type="checkbox"
                          [checked]="deleteCheckedIds().has(String(it['id']))"
                          (change)="toggleDeleteItem(String(it['id']), $any($event.target).checked)"
                        />
                        <lk-owner-badge [owner]="String(it['owner'] || 'agent')" />
                        <span class="mono muted">{{ it['kind'] }}</span>
                        <span class="del-stmt">{{ it['statement'] }}</span>
                        @if (Number(it['other_sources_count'] || 0) > 0) {
                          <span class="muted tiny-hint">(+{{ it['other_sources_count'] }} other)</span>
                        }
                      </label>
                    }
                  </div>
                }

                <div class="row drawer-foot">
                  <button type="button" class="danger sm" [disabled]="deleting()" (click)="confirmDeleteSource(sel)">
                    {{ deleting() ? 'Deleting…' : 'Confirm Delete' }}
                  </button>
                  <button type="button" class="ghost sm" (click)="drawer.set(null)">Cancel</button>
                </div>
              } @else if (deletePlanError()) {
                <div class="alert">{{ deletePlanError() }}</div>
                <div class="row drawer-foot">
                  <button type="button" class="sm" (click)="retryDeletePlan(sel)">Retry</button>
                  <button type="button" class="ghost sm" (click)="drawer.set(null)">Cancel</button>
                </div>
              } @else {
                <p class="muted">Calculating delete impact…</p>
              }
            </section>
          }

          <!-- Split-Pane Body -->
          <div
            #readerBodyEl
            class="reader-body"
            [class.split-dragging]="splitDragging()"
            [style.--reader-left-pct]="leftPanePct() + '%'"
          >
            <div class="reader-left" [class.full-width]="!panelOpen()">
              @if (claimDraft(); as draft) {
                <section class="claim-draft-popover" role="dialog" aria-label="Create claim from passage" (click)="$event.stopPropagation()">
                  <div class="row between ann-pop-head">
                    <div class="row">
                      <strong>{{ draft.kind === 'critique' ? 'Save Critique' : draft.kind === 'method' ? 'Save Method' : draft.kind === 'paper_rq' ? 'Save Paper Aim' : 'Create Claim' }}</strong>
                      @if (draft.lines && draft.lines.length > 0) {
                        <span class="mono muted">l. {{ draft.lines[0] }}@if (draft.lines[1] && draft.lines[1] !== draft.lines[0]) {–{{ draft.lines[1] }}}</span>
                      } @else if (draft.page) {
                        <span class="mono muted">{{ formatRefPage(sel, draft.page) }}</span>
                      }
                    </div>
                    <button type="button" class="ghost sm" (click)="closeClaimDraft()" aria-label="Close claim form">✕</button>
                  </div>
                  <p class="ann-pop-quote prose">“{{ draft.text }}”</p>
                  <span class="muted claim-quote-hint">{{ claimHint(draft.kind) }}</span>
                  <div class="claim-kind-row">
                    <span class="field-lbl">Kind</span>
                    <div class="seg claim-kind-seg" role="group" aria-label="Claim kind">
                      <button type="button" [class.active]="draft.kind === 'finding'" (click)="setClaimDraftKind('finding')">Finding</button>
                      <button type="button" [class.active]="draft.kind === 'cited'" (click)="setClaimDraftKind('cited')">Cited claim</button>
                      <button type="button" [class.active]="draft.kind === 'question'" (click)="setClaimDraftKind('question')">Question</button>
                      <button type="button" [class.active]="draft.kind === 'critique'" (click)="setClaimDraftKind('critique')">Critique</button>
                      <button type="button" [class.active]="draft.kind === 'method'" (click)="setClaimDraftKind('method')">Method</button>
                      @if (!isTranscript(sel)) {
                        <button type="button" [class.active]="draft.kind === 'paper_rq'" (click)="setClaimDraftKind('paper_rq')">Paper aim</button>
                      }
                    </div>
                  </div>
                  @if (draft.kind === 'finding' && !isTranscript(sel) && activeAims(sel).length > 0) {
                    <div class="claim-aim-picker">
                      <span class="field-lbl">Paper’s own aim / RQ (optional)</span>
                      <div class="claim-aim-list">
                        @for (aim of activeAims(sel); track String(aim['id'])) {
                          <label class="check-inline claim-aim-opt">
                            <input
                              type="checkbox"
                              [checked]="draft.paperRqIds.includes(String(aim['id']))"
                              (change)="toggleClaimDraftAim(String(aim['id']), $any($event.target).checked)"
                            />
                            <span>{{ aim['question'] }}</span>
                          </label>
                        }
                      </div>
                    </div>
                  }
                  <textarea
                    #claimDraftTextarea
                    [ngModel]="draft.statement"
                    (ngModelChange)="setClaimDraftStatement($event)"
                    name="claimDraftStmt"
                    rows="3"
                    class="ann-pop-textarea"
                    [placeholder]="draft.kind === 'method' ? 'Name of the method, e.g. BERT or thematic analysis' : draft.kind === 'paper_rq' ? 'Question or goal this paper states… (Cmd/Ctrl+Enter to save)' : 'State it in your own words… (Cmd/Ctrl+Enter to save)'"
                    (keydown)="onClaimDraftKeydown($event, sel)"
                  ></textarea>
                  @if (claimDiscardConfirm()) {
                    <div class="alert warn row between field-alert">
                      <span>Unsaved text — press Esc again or click Discard.</span>
                      <div class="row">
                        <button type="button" class="ghost sm" (click)="claimDiscardConfirm.set(false)">Keep editing</button>
                        <button type="button" class="danger sm" (click)="closeClaimDraft(true)">Discard</button>
                      </div>
                    </div>
                  }
                  <div class="row between ann-pop-foot">
                    <button type="button" class="ghost sm" (click)="closeClaimDraft(true)">Cancel</button>
                    <button type="button" class="primary sm" [disabled]="!draft.statement.trim() || savingClaimDraft()" (click)="submitClaimDraft(sel)">
                      {{ savingClaimDraft() ? 'Saving…' : draft.kind === 'critique' ? 'Save Critique' : draft.kind === 'method' ? 'Save Method' : draft.kind === 'paper_rq' ? 'Save Paper Aim' : 'Create Claim' }}
                    </button>
                  </div>
                </section>
              }

              @if (codeDraft(); as cd) {
                <section class="claim-draft-popover code-draft-popover" role="dialog" aria-label="Assign passage to codebook" (click)="$event.stopPropagation()">
                  <div class="row between ann-pop-head">
                    <div class="row">
                      <strong>Code Passage</strong>
                      @if (cd.lines && cd.lines.length > 0) {
                        <span class="mono muted">l. {{ cd.lines[0] }}@if (cd.lines[1] && cd.lines[1] !== cd.lines[0]) {–{{ cd.lines[1] }}}</span>
                      } @else if (cd.page) {
                        <span class="mono muted">{{ formatRefPage(sel, cd.page) }}</span>
                      }
                      @if (cd.speaker) {
                        <span class="chip">{{ cd.speaker }}</span>
                      }
                    </div>
                    <button type="button" class="ghost sm" (click)="closeCodeDraft()" aria-label="Close code form">✕</button>
                  </div>
                  <p class="ann-pop-quote prose">“{{ cd.text }}”</p>

                  @if (codebooks().length === 0) {
                    <div class="row between">
                      <span class="muted">No codebooks yet.</span>
                      <a class="note-open-link" routerLink="/coding">Create codebook in Coding →</a>
                    </div>
                  } @else {
                    <div class="code-draft-fields">
                      <label class="field-col">
                        <span class="field-lbl">Codebook</span>
                        <select
                          [ngModel]="cd.codebookSlug"
                          (ngModelChange)="onCodeDraftCodebookChange($event)"
                          name="cdBook"
                        >
                          @for (cb of codebooks(); track String(cb['id'])) {
                            <option [value]="String(cb['slug'])">{{ cb['title'] }}</option>
                          }
                        </select>
                      </label>

                      <div class="seg" role="group" aria-label="Code selection mode">
                        <button type="button" [class.active]="cd.mode === 'existing'" (click)="setCodeDraftField('mode', 'existing')">Existing leaf code</button>
                        <button type="button" [class.active]="cd.mode === 'new'" (click)="setCodeDraftField('mode', 'new')">+ New code (1–3 tiers)</button>
                      </div>

                      @if (cd.mode === 'existing') {
                        @if (draftLeafCodes().length === 0) {
                          <span class="muted claim-quote-hint">This codebook has no leaf codes yet — switch to “+ New code”.</span>
                        } @else {
                          <label class="field-col">
                            <span class="field-lbl">Leaf code (quotes attach strictly to leaf codes)</span>
                            <input
                              #codeFilterInput
                              type="search"
                              [ngModel]="codeFilter()"
                              (ngModelChange)="onCodeFilterChange($event)"
                              name="cdLeafFilter"
                              placeholder="Search codes… (Enter to assign)"
                              aria-label="Filter leaf codes"
                              (keydown)="onCodeFilterKeydown($event, sel)"
                            />
                          </label>
                          @if (filteredDraftLeafCodes().length === 0) {
                            <span class="muted claim-quote-hint">No codes match “{{ codeFilter().trim() }}”.</span>
                          } @else {
                            <div class="code-picker-list" role="listbox" aria-label="Leaf codes">
                              @for (lf of filteredDraftLeafCodes(); track String(lf['id'])) {
                                <button
                                  type="button"
                                  role="option"
                                  class="code-picker-opt"
                                  [class.selected]="cd.codeId === String(lf['id'])"
                                  [attr.aria-selected]="cd.codeId === String(lf['id'])"
                                  (click)="setCodeDraftField('codeId', String(lf['id']))"
                                >
                                  <span class="code-picker-path">{{ lf['path'] }}</span>
                                  @if (lf['definition']) {
                                    <span class="code-picker-def muted">{{ truncate(String(lf['definition']), 90) }}</span>
                                  }
                                </button>
                              }
                            </div>
                          }
                          @if (selectedDraftLeafDef()) {
                            <span class="muted claim-quote-hint">Rule: {{ selectedDraftLeafDef() }}</span>
                          }
                        }
                      } @else {
                        <div class="tier-inputs">
                          <input
                            type="text"
                            [ngModel]="cd.tier1"
                            (ngModelChange)="setCodeDraftField('tier1', $event)"
                            name="cdT1"
                            placeholder="Tier 1: Category (required)"
                          />
                          <input
                            type="text"
                            [ngModel]="cd.tier2"
                            (ngModelChange)="setCodeDraftField('tier2', $event)"
                            name="cdT2"
                            placeholder="Tier 2: Subcategory / Code (optional)"
                          />
                          <input
                            type="text"
                            [ngModel]="cd.tier3"
                            (ngModelChange)="setCodeDraftField('tier3', $event)"
                            name="cdT3"
                            placeholder="Tier 3: Sub-code (optional)"
                          />
                          <input
                            type="text"
                            [ngModel]="cd.definition"
                            (ngModelChange)="setCodeDraftField('definition', $event)"
                            name="cdDef"
                            placeholder="Coding rule / definition (optional)"
                          />
                        </div>
                      }

                      <input
                        type="text"
                        [ngModel]="cd.note"
                        (ngModelChange)="setCodeDraftField('note', $event)"
                        name="cdNote"
                        placeholder="Coding memo / rationale (optional)…"
                        (keydown)="onCodeDraftKeydown($event, sel)"
                      />
                    </div>

                    <div class="row between ann-pop-foot">
                      <button type="button" class="ghost sm" (click)="closeCodeDraft()">Cancel</button>
                      <button
                        type="button"
                        class="primary sm"
                        [disabled]="savingCodeDraft() || (cd.mode === 'existing' ? !cd.codeId : !cd.tier1.trim())"
                        (click)="submitCodeDraft(sel)"
                      >
                        {{ savingCodeDraft() ? 'Saving…' : 'Assign Code' }}
                      </button>
                    </div>
                  }
                </section>
              }

              <lk-source-viewer
                [source]="sel"
                mode="paper"
                [jumpTarget]="viewerJump()"
                [refreshTick]="viewerRefreshTick()"
                [codedLines]="viewerCodedLines()"
                [showAddPageToChat]="true"
                (annotationsChange)="annotations.set($event)"
                (pageChange)="onViewerPageChange($event)"
                (discussSelection)="onViewerDiscuss($event, sel)"
                (codeSelection)="onViewerCode($event, sel)"
                (codePillClick)="panelOpen.set(true); readerTab.set('codes')"
                (createClaim)="onViewerCreateClaim($event, sel)"
                (annotationAction)="openClaimDraftFromAnnotation(sel, $event)"
                (addPageToChat)="onViewerAddPageToChat($event, sel)"
              />
            </div>

            @if (panelOpen()) {
              <div
                class="split-handle"
                [class.active]="splitDragging()"
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize document and side panel"
                tabindex="0"
                [attr.aria-valuenow]="Math.round(leftPanePct())"
                [attr.aria-valuemin]="splitMinPct"
                [attr.aria-valuemax]="splitMaxPct"
                title="Drag to resize · Double-click to reset"
                (pointerdown)="onSplitPointerDown($event)"
                (dblclick)="resetSplit()"
                (keydown)="onSplitKeydown($event)"
              ></div>
              <aside class="reader-right" aria-label="Reader companion panel">
                <div class="panel-head">
                  <nav class="panel-tabs" role="tablist" aria-label="Source companion views">
                    <button type="button" role="tab" [class.active]="readerTab() === 'chat'" [attr.aria-selected]="readerTab() === 'chat'" (click)="openReaderChatTab(sel)">Chat</button>
                    <button
                      type="button"
                      role="tab"
                      [class.active]="readerTab() === 'highlights'"
                      [attr.aria-selected]="readerTab() === 'highlights'"
                      [title]="commentedAnnotationsCount() > 0 ? annotations().length + ' highlights · ' + commentedAnnotationsCount() + ' with comments' : 'Highlights & annotation comments'"
                      (click)="readerTab.set('highlights')"
                    >
                      Highlights @if (annotations().length > 0) { ({{ annotations().length }}) }
                    </button>
                    <button type="button" role="tab" [class.active]="readerTab() === 'claims'" [attr.aria-selected]="readerTab() === 'claims'" (click)="readerTab.set('claims')">
                      Claims @if (sourceClaims().length > 0) { ({{ sourceClaims().length }}) }
                    </button>
                    <button type="button" role="tab" [class.active]="readerTab() === 'profile'" [attr.aria-selected]="readerTab() === 'profile'" (click)="readerTab.set('profile')">Profile</button>
                    <button type="button" role="tab" [class.active]="readerTab() === 'codes'" [attr.aria-selected]="readerTab() === 'codes'" (click)="readerTab.set('codes')">
                      Codes @if (activeSourceCodes().length > 0) { ({{ activeSourceCodes().length }}) }
                    </button>
                  </nav>

                  <div class="pop-anchor panel-extract-anchor">
                    <button
                      type="button"
                      class="sm panel-extract-btn"
                      [class.active-btn]="extractOpen()"
                      [attr.aria-expanded]="extractOpen()"
                      aria-haspopup="dialog"
                      (click)="toggleExtractMenu($event)"
                      title="Extract this paper’s aims/RQs, findings, limitations, and more with /read"
                    >
                      Extract…
                    </button>
                    @if (extractOpen()) {
                      <div class="popover-box extract-pop" role="dialog" aria-label="Extract from source" (click)="$event.stopPropagation()">
                        <div class="extract-mode-row extract-scope">
                          <label class="check-inline"><input type="radio" name="extractFor" [checked]="!extractFor()" (change)="extractFor.set(false)" /><span>This source</span></label>
                          <label class="check-inline"><input type="radio" name="extractFor" [checked]="extractFor()" (change)="startExtractFor()" /><span>For a question</span></label>
                        </div>
                        @if (extractFor()) {
                          <select [(ngModel)]="extractRq" name="extractRq" aria-label="Question">
                            <option value="">New question…</option>
                            @for (q of questions(); track String(q['id'])) { <option [value]="String(q['id'])">{{ q['statement'] }}</option> }
                          </select>
                          @if (!extractRq) { <input type="text" [(ngModel)]="extractNewRq" name="extractNewRq" placeholder="Type your question; it is saved" aria-label="New question" /> }
                          <p class="muted extract-hint">{{ isTranscript(sel) ? 'Returns the passages that speak to it.' : 'Returns findings and cited claims that speak to it.' }}</p>
                        } @else {
                        <div class="extract-checks">
                          @for (t of extractTargets(sel); track t.key) {
                            <label class="check-inline" [title]="t.hint">
                              <input
                                type="checkbox"
                                [checked]="extractOnly().has(t.key)"
                                (change)="toggleExtractOnly(t.key, $any($event.target).checked)"
                              />
                              <span>{{ t.label }}</span>
                            </label>
                          }
                        </div>
                        <div class="extract-mode-row">
                          <label class="check-inline">
                            <input type="radio" name="extractMode" value="search" [checked]="extractMode() === 'search'" (change)="extractMode.set('search')" />
                            <span>search</span>
                          </label>
                          <label class="check-inline">
                            <input type="radio" name="extractMode" value="full" [checked]="extractMode() === 'full'" (change)="extractMode.set('full')" />
                            <span>full</span>
                          </label>
                        </div>
                        @if (extractChanged()) {
                          <button type="button" class="link-btn extract-hint" title="Ticked from now on in every source, and used by Extract on add" (click)="saveExtractDefaults()">Make this my default</button>
                        }
                        }
                        <div class="extract-model-row">
                          <span class="muted tiny-hint">Model (optional — defaults to Small/Secondary LLM, or Primary LLM for For a question / Critique)</span>
                          <lk-model-picker
                            [model]="extractModel()"
                            [placeholder]="extractModelPlaceholder()"
                            ariaLabel="Extraction model"
                            [disabled]="!ws.online()"
                            (modelChange)="extractModel.set($event)"
                          />
                        </div>
                        <div class="row between">
                          <button type="button" class="ghost sm" (click)="extractOpen.set(false)">Cancel</button>
                          <button type="button" class="primary sm" [disabled]="!ws.online() || (extractFor() ? !extractRq && !extractNewRq.trim() : extractKeys(sel).length === 0)" (click)="runExtract(sel)">Run</button>
                        </div>
                      </div>
                    }
                  </div>
                </div>

                <div class="panel-body">
                  @if (readerPanelError()) {
                    <div class="alert row between panel-err-bar" role="alert">
                      <span>{{ readerPanelError() }}</span>
                      <button type="button" class="sm" (click)="refreshReaderPanels(String(sel['id']))">Retry</button>
                    </div>
                  }
                  @if (readerTab() === 'chat') {
                    <div class="chat-tab-wrap">
                      <div class="reader-chat-bar row between">
                        <div class="pop-anchor reader-hist-anchor">
                          <button
                            type="button"
                            class="ghost sm reader-hist-btn"
                            [class.active-btn]="readerHistoryOpen()"
                            [attr.aria-expanded]="readerHistoryOpen()"
                            (click)="toggleReaderHistory($event)"
                            title="Browse and switch past chats for this source"
                          >
                            <span class="reader-hist-lbl">{{ readerChat() ? readerChatLabel(readerChat()!) : 'Chats' }}</span>
                            <span class="mono muted">({{ readerChats().length }}) ▾</span>
                          </button>

                          @if (readerHistoryOpen()) {
                            <div class="reader-hist-pop" role="region" aria-label="Past source chats" (click)="$event.stopPropagation()">
                              <div class="row between reader-hist-head">
                                <span class="pop-title">Chat History ({{ readerChats().length }})</span>
                                <button
                                  type="button"
                                  class="primary sm"
                                  [disabled]="creatingReaderChat() || chatSending()"
                                  (click)="startNewReaderChat(sel)"
                                >
                                  {{ creatingReaderChat() ? 'Starting…' : '+ New chat' }}
                                </button>
                              </div>
                              @if (readerChats().length === 0) {
                                <div class="muted reader-hist-empty">No past chats yet.</div>
                              } @else {
                                <div class="reader-hist-list" role="list" aria-label="Past source chats">
                                  @for (ch of readerChats(); track String(ch['id'])) {
                                    <div
                                      class="reader-hist-item"
                                      role="listitem"
                                      [class.active]="String(readerChat()?.['id'] || '') === String(ch['id'])"
                                    >
                                      <button
                                        type="button"
                                        class="reader-hist-select"
                                        [disabled]="chatSending()"
                                        [attr.aria-current]="String(readerChat()?.['id'] || '') === String(ch['id']) ? 'true' : null"
                                        (click)="selectReaderChat(ch)"
                                      >
                                        <span class="reader-hist-title">{{ readerChatLabel(ch) }}</span>
                                        <span class="reader-hist-meta muted">{{ readerChatMeta(ch) }}</span>
                                      </button>
                                      @if (confirmDeleteReaderChatId() === String(ch['id'])) {
                                        <div class="row reader-hist-del-confirm">
                                          <button
                                            type="button"
                                            class="danger sm tiny-btn"
                                            [disabled]="chatSending() || deletingReaderChatId() !== ''"
                                            (click)="deleteReaderChat(String(ch['id']), sel)"
                                          >
                                            {{ deletingReaderChatId() === String(ch['id']) ? '…' : 'Del' }}
                                          </button>
                                          <button
                                            type="button"
                                            class="ghost sm tiny-btn"
                                            [disabled]="deletingReaderChatId() !== ''"
                                            (click)="confirmDeleteReaderChatId.set('')"
                                          >
                                            ✕
                                          </button>
                                        </div>
                                      } @else {
                                        <button
                                          type="button"
                                          class="ghost sm reader-hist-del"
                                          [disabled]="chatSending()"
                                          (click)="confirmDeleteReaderChatId.set(String(ch['id']))"
                                          aria-label="Delete chat"
                                          title="Delete chat"
                                        >
                                          ×
                                        </button>
                                      }
                                    </div>
                                  }
                                </div>
                              }
                            </div>
                          }
                        </div>

                        <div class="row nowrap chat-bar-actions">
                          @if (readerChat(); as rch) {
                            <lk-export-menu kind="chat" [entityId]="String(rch['id'])" [compact]="true" />
                          }
                          <button
                            type="button"
                            class="sm new-chat-btn"
                            [disabled]="creatingReaderChat() || chatSending()"
                            (click)="startNewReaderChat(sel)"
                            title="Start a new chat session on this source"
                          >
                            {{ creatingReaderChat() ? 'Starting…' : '+ New chat' }}
                          </button>
                        </div>
                      </div>

                      @if (pendingSelectionText()) {
                        <div class="sel-ctx-bar row between">
                          <span class="chip sel-ctx-chip" [title]="pendingSelectionText()">
                            <span class="sel-ctx-txt">Selection: “{{ truncate(pendingSelectionText(), 56) }}”</span>
                            <button
                              type="button"
                              class="chip-x"
                              (click)="clearPendingSelection()"
                              aria-label="Remove attached passage"
                              title="Remove attached passage"
                            >
                              ×
                            </button>
                          </span>
                        </div>
                      }

                      <div class="chat-panel-box" #chatPanelBox>
                        <lk-chat-panel
                          mode="reader"
                          [chat]="readerChat()"
                          [selectedModel]="chatModel()"
                          [smallModel]="chatSmallModel()"
                          [thinking]="chatThinking()"
                          [stance]="chatStance()"
                          [propose]="chatPropose()"
                          [fullSource]="chatFullSource()"
                          [searchLibrary]="chatSearchLibrary()"
                          [libraryCollections]="chatLibraryCollections()"
                          [librarySources]="chatLibrarySources()"
                          [excludeSourceId]="String(sel['id'] || '')"
                          [sending]="chatSending()"
                          [contextChips]="chatContextChips()"
                          [linkedRefs]="chatLinkedRefs()"
                          [selection]="pendingSelectionText()"
                          [currentPage]="Number(sel['pages'] ?? 0) > 0 ? page() : null"
                          [totalPages]="Number(sel['pages'] ?? 0)"
                          [pageLabels]="sourcePageLabels(sel)"
                          [annotations]="annotations()"
                          [includeCurrentPage]="chatIncludeCurrentPage()"
                          [contextPages]="chatContextPages()"
                          [includeAnnotations]="chatIncludeAnnotations()"
                          [selectedAnnotationIds]="chatSelectedAnnotationIds()"
                          [showInsertVizInNote]="true"
                          emptyHint="Discuss this source, or type /viz to create a figure (locked to this source by default; enable Search library in options to cross-read other sources)."
                          (modelChange)="onChatModelChange($event)"
                          (smallModelChange)="onChatSmallModelChange($event)"
                          (thinkingChange)="onChatThinkingChange($event)"
                          (stanceChange)="chatStance.set($event)"
                          (proposeChange)="chatPropose.set($event)"
                          (fullSourceChange)="chatFullSource.set($event)"
                          (searchLibraryChange)="onChatSearchLibraryChange($event)"
                          (libraryScopeChange)="onChatLibraryScopeChange($event)"
                          (linkedRefsChange)="onChatLinkedRefsChange($event)"
                          (includeCurrentPageChange)="onChatIncludeCurrentPageChange($event)"
                          (contextPagesChange)="onChatContextPagesChange($event)"
                          (includeAnnotationsChange)="onChatIncludeAnnotationsChange($event)"
                          (selectedAnnotationIdsChange)="chatSelectedAnnotationIds.set($event)"
                          (chatUpdated)="onReaderChatUpdated($event)"
                          (selectionConsumed)="pendingSelectionText.set('')"
                          (send)="sendReaderTurn($event, sel)"
                          (stop)="stopReaderChat()"
                          (sendToNote)="appendTextToNote($event, sel)"
                          (insertVizInNote)="appendTextToNote('[[viz:' + $event + ']]', sel)"
                        />
                      </div>
                    </div>
                  }

                  @if (readerTab() === 'codes') {
                    <div class="panel-scroll">
                      <div class="row between claims-head">
                        <h3>Coded Passages ({{ activeSourceCodes().length }})</h3>
                        <a class="note-open-link" routerLink="/coding">Open Coding →</a>
                      </div>

                      @if (codebooks().length > 0) {
                        <div class="code-ai-box stack-xs">
                          <div class="row">
                            <select
                              class="grow compact-sel"
                              [ngModel]="readerAiCodebook()"
                              (ngModelChange)="readerAiCodebook.set($event)"
                              name="rAiCb"
                              aria-label="Codebook for AI coding"
                            >
                              @for (cb of codebooks(); track String(cb['id'])) {
                                <option [value]="String(cb['slug'])">{{ cb['title'] }}</option>
                              }
                            </select>
                            <select
                              class="compact-sel"
                              [ngModel]="readerAiMode()"
                              (ngModelChange)="readerAiMode.set($event)"
                              name="rAiMode"
                              aria-label="AI coding mode"
                            >
                              <option value="deductive">Deductive</option>
                              <option value="style-guided">Style-guided</option>
                              <option value="hybrid">Hybrid</option>
                            </select>
                            <button
                              type="button"
                              class="primary sm"
                              [disabled]="!ws.online()"
                              (click)="runSourceAiCode(sel)"
                            >
                              /code
                            </button>
                          </div>
                          <div class="row between code-model-row">
                            <span class="muted tiny-hint">Model (optional):</span>
                            <lk-model-picker
                              [model]="readerAiModel()"
                              [disabled]="!ws.online()"
                              (modelChange)="readerAiModel.set($event)"
                            />
                          </div>
                        </div>
                      }

                      @if (sourceCodes().length === 0) {
                        <div class="empty">
                          Select text in this document and click <strong>+ Code</strong> to assign it to a leaf code, or run <span class="mono">/code</span> above.
                        </div>
                      } @else {
                        <div class="ann-list">
                          @for (ca of sourceCodes(); track String(ca['code_id']) + ':' + String(ca['quote_id'])) {
                            <article class="ann-card">
                              <div class="row between ann-top">
                                <button
                                  type="button"
                                  class="link-btn mono page-jump"
                                  (click)="jumpToCodeAssignment(ca)"
                                >
                                  {{ formatCodeLoc(ca) }}
                                </button>
                                <div class="row">
                                  <lk-owner-badge
                                    [owner]="String(ca['owner'] || 'agent')"
                                    [originActor]="ca['origin_actor'] ? String(ca['origin_actor']) : null"
                                    [originModel]="ca['origin_model'] ? String(ca['origin_model']) : null"
                                  />
                                  <lk-check-badge [state]="String(ca['check_state'] || 'unchecked')" />
                                </div>
                              </div>
                              <div class="code-path-row">
                                <span class="chip">{{ ca['codebook_title'] }}</span>
                                <span class="code-path-lbl">{{ ca['path'] }}</span>
                              </div>
                              <p class="ann-quote prose">“{{ ca['quote_text'] }}”</p>
                              @if (ca['note']) {
                                <div class="muted cov-note">Memo: {{ ca['note'] }}</div>
                              }
                              <div class="row ann-actions">
                                @let codeKey = String(ca['code_id']) + ':' + String(ca['quote_id']);
                                @if (ca['owner'] !== 'human' || ca['check_state'] !== 'checked') {
                                  <button type="button" class="primary sm" (click)="checkReaderCode(ca, 'accept', sel)">✓ Approve</button>
                                }
                                @if (ca['check_state'] !== 'rejected') {
                                  <button type="button" class="ghost sm" (click)="checkReaderCode(ca, 'reject', sel)">✗ Reject</button>
                                }
                                @if (confirmUnassignCodeKey() === codeKey) {
                                  <button type="button" class="danger sm" (click)="unassignReaderCode(ca, sel)">Confirm unassign</button>
                                  <button type="button" class="ghost sm" (click)="confirmUnassignCodeKey.set('')">Cancel</button>
                                } @else {
                                  <button type="button" class="ghost sm danger-text" (click)="confirmUnassignCodeKey.set(codeKey)">Unassign</button>
                                }
                              </div>
                            </article>
                          }
                        </div>
                      }
                    </div>
                  }

                  @if (readerTab() === 'highlights') {
                    <div class="panel-scroll">
                      <lk-annotations-overview
                        [annotations]="annotations()"
                        [source]="sel"
                        mode="paper"
                        (jump)="jumpToAnnotation($event)"
                        (promote)="openClaimDraftFromAnnotation(sel, $event)"
                        (changed)="viewerRefreshTick.update(n => n + 1)"
                      />
                    </div>
                  }

                  @if (readerTab() === 'profile') {
                    <div class="panel-scroll">
                      @if (studyOf(sel); as st) {
                        <section class="study-profile">
                          <div class="row between">
                            <h3>Study: {{ st['name'] }}</h3>
                            @if (editingStudy() !== st['id']) {
                              <button type="button" class="ghost sm" (click)="startEditStudy(st)">Edit study</button>
                            }
                          </div>
                          <p class="muted cov-note">Describes the whole study, for all its interviews ({{ st['source_count'] }}).</p>
                          @if (editingStudy() === st['id']) {
                            <form class="stack-xs" (ngSubmit)="saveStudy(st)">
                              @for (f of picotsFields; track f.key) {
                                <label class="study-field">
                                  <span class="picots-lbl">{{ f.label }}</span>
                                  <input type="text" [(ngModel)]="studyDraft[f.key]" [name]="'study-' + f.key" />
                                </label>
                              }
                              <div class="row">
                                <button type="submit" class="primary sm">Save study</button>
                                <button type="button" class="ghost sm" (click)="editingStudy.set('')">Cancel</button>
                              </div>
                            </form>
                          } @else {
                            @for (f of picotsFields; track f.key) {
                              @if (studyProfile(st)[f.key]; as val) {
                                <div class="picots-val"><strong class="picots-lbl">{{ f.label }}:</strong> {{ val }}</div>
                              }
                            }
                          }
                        </section>
                      }
                      <h3>{{ studyOf(sel) ? 'This interview only' : 'PICOTS Study Profile' }}</h3>
                      <div class="picots-list">
                        @for (f of picotsFields; track f.key) {
                          <div class="picots-row">
                            <div class="row between">
                              <strong class="picots-lbl">{{ f.label }}</strong>
                              @if (profileField(sel, f.key); as pf) {
                                <div class="row">
                                  <lk-owner-badge
                                    [owner]="String(pf['owner'] || 'agent')"
                                    [originActor]="pf['origin_actor'] ? String(pf['origin_actor']) : null"
                                    [originModel]="pf['origin_model'] ? String(pf['origin_model']) : null"
                                  />
                                  <lk-check-badge [state]="String(pf['check_state'] || 'unchecked')" />
                                </div>
                              }
                            </div>

                            @if (editingProfileField() === f.key) {
                              <form class="row picots-edit" (ngSubmit)="saveProfileField(sel, f.key)">
                                <input type="text" [(ngModel)]="editingProfileVal" name="profVal" class="grow" [placeholder]="'Enter ' + f.label.toLowerCase() + '…'" />
                                <button type="submit" class="primary sm">Save</button>
                                <button type="button" class="ghost sm" (click)="editingProfileField.set('')">Cancel</button>
                              </form>
                            } @else {
                              <div class="picots-val">
                                @if (profileField(sel, f.key); as pf) {
                                  <span>{{ pf['value'] || '—' }}</span>
                                } @else {
                                  <span class="muted">Not extracted</span>
                                }
                              </div>
                              @if (profileField(sel, f.key); as pf) {
                                @if (profileFieldQuote(sel, f.key); as pq) {
                                  <button type="button" class="claim-quote" title="Show in the text" (click)="jumpToQuote(sel, pq)">
                                    “{{ truncate(String(pq['text'] || ''), 160) }}”
                                    @if (quoteLocLabel(pq); as qLoc) { <span class="mono muted"> · {{ qLoc }}</span> }
                                  </button>
                                } @else {
                                  <span class="muted tiny-hint">No backing passage recorded</span>
                                }
                              }
                              <div class="row picots-actions">
                                <button type="button" class="ghost sm" (click)="startEditProfile(sel, f.key)">Edit</button>
                                @if (profileField(sel, f.key); as pf) {
                                  @if (pf['owner'] !== 'human') {
                                    <button type="button" class="sm primary" (click)="approveProfileField(sel, f.key)">✓ Approve</button>
                                  }
                                  <button type="button" class="ghost sm" (click)="startRejectProfile(f.key)">✗ Reject</button>
                                }
                              </div>
                            }

                            @if (rejectingProfileField() === f.key) {
                              <form class="row picots-edit" (ngSubmit)="confirmRejectProfile(sel, f.key)">
                                <input type="text" [(ngModel)]="rejectProfileReason" name="rejProf" class="grow" placeholder="Rejection reason…" />
                                <button type="submit" class="danger sm" [disabled]="!rejectProfileReason.trim()">Reject</button>
                                <button type="button" class="ghost sm" (click)="rejectingProfileField.set('')">Cancel</button>
                              </form>
                            }
                          </div>
                        }
                      </div>

                      <div class="sub-section">
                        <h3>My RQ Coverage</h3>
                        @if (rqCoverage(sel).length === 0) {
                          <p class="muted">No RQ coverage links recorded for this source.</p>
                        } @else {
                          <div class="stack-xs">
                            @for (cov of rqCoverage(sel); track String(cov['rq_id'])) {
                              <div class="cov-row">
                                <div class="row between">
                                  <button type="button" class="link-btn" [title]="String(cov['rq_id'])" (click)="citeModal.openItem(String(cov['rq_id']))">{{ cov['question'] }}</button>
                                  <div class="row nowrap">
                                    <span class="chip">{{ String(cov['coverage']).replace('_', ' ') }}</span>
                                    <lk-owner-badge
                                      [owner]="String(cov['owner'] || 'agent')"
                                      [originActor]="cov['origin_actor'] ? String(cov['origin_actor']) : null"
                                      [originModel]="cov['origin_model'] ? String(cov['origin_model']) : null"
                                    />
                                    <lk-check-badge [state]="String(cov['check_state'] || 'unchecked')" />
                                  </div>
                                </div>
                                @if (cov['note']) { <div class="muted cov-note">{{ cov['note'] }}</div> }
                                @if (cov['check_state'] === 'rejected') { <div class="muted cov-note">Rejected, counts as not read: {{ cov['check_note'] }}</div> }
                                <div class="row claim-actions">
                                  @if (cov['check_state'] !== 'checked') {
                                    <button type="button" class="sm" (click)="checkCoverage(sel, String(cov['rq_id']), 'accept')">✓ Approve</button>
                                  }
                                  @if (cov['check_state'] !== 'rejected') {
                                    <button type="button" class="ghost sm" (click)="rejectingCoverage.set(String(cov['rq_id'])); rejectCoverageReason = ''">✗ Reject</button>
                                  }
                                </div>
                                @if (rejectingCoverage() === String(cov['rq_id'])) {
                                  <form class="row picots-edit" (ngSubmit)="checkCoverage(sel, String(cov['rq_id']), 'reject')">
                                    <input type="text" [(ngModel)]="rejectCoverageReason" name="rejCov" class="grow" placeholder="Rejection reason…" />
                                    <button type="submit" class="danger sm" [disabled]="!rejectCoverageReason.trim()">Reject</button>
                                    <button type="button" class="ghost sm" (click)="rejectingCoverage.set('')">Cancel</button>
                                  </form>
                                }
                              </div>
                            }
                          </div>
                        }
                      </div>

                      @if (sourceVisualizations().length > 0) {
                        <div class="sub-section">
                          <h3>Figures ({{ sourceVisualizations().length }})</h3>
                          <div class="stack-xs">
                            @for (vz of sourceVisualizations(); track String(vz['id'])) {
                              <div class="cov-row row between">
                                <button type="button" class="link-btn" (click)="citeModal.openViz(String(vz['slug']))">
                                  {{ vz['title'] || vz['slug'] }}
                                </button>
                                <button
                                  type="button"
                                  class="ghost sm"
                                  (click)="refineFigureInReaderChat(String(vz['slug']), sel)"
                                  title="Link this figure to Reader chat to refine or expand it"
                                >
                                  Refine in chat
                                </button>
                              </div>
                            }
                          </div>
                        </div>
                      }

                      @if (summaries(sel).length > 0) {
                        <div class="sub-section">
                          <h3>Summaries <span class="muted">(leads only, not evidence)</span></h3>
                          <div class="stack-xs">
                            @for (sm of summaries(sel); track String(sm['focus_slug'])) {
                              <div class="cov-row">
                                <div class="row between">
                                  <strong>{{ sm['focus'] }}</strong>
                                  <lk-owner-badge
                                    [owner]="String(sm['owner'] || 'agent')"
                                    [originActor]="sm['origin_actor'] ? String(sm['origin_actor']) : null"
                                    [originModel]="sm['origin_model'] ? String(sm['origin_model']) : null"
                                  />
                                </div>
                                <div class="cov-note">{{ sm['summary'] }}</div>
                              </div>
                            }
                          </div>
                        </div>
                      }
                    </div>
                  }

                  @if (readerTab() === 'claims') {
                    <div class="panel-scroll">
                      @if (!isTranscript(sel) || paperQuestions(sel).length > 0) {
                      <section class="aims" #aimsSection>
                        <div class="row between aims-head">
                          <h3>Paper’s own aims / RQs</h3>
                          @if (!isTranscript(sel)) {
                            <button type="button" class="ghost sm" (click)="addingAim() ? addingAim.set(false) : openAddPaperAim()">{{ addingAim() ? 'Cancel' : '+ Add aim' }}</button>
                          }
                        </div>
                        <p class="muted aim-sub">Questions or goals this paper states (distinct from your workspace RQs). Findings below can link to them.</p>
                        @if (addingAim() && !isTranscript(sel)) {
                          <form class="row picots-edit mb-xs" (ngSubmit)="addPaperAim(sel)">
                            <input
                              #newAimInput
                              type="text"
                              [(ngModel)]="newAimText"
                              name="newAimText"
                              class="grow"
                              aria-label="Paper aim or research question"
                              placeholder="What question or goal does this paper state?"
                              (keydown.escape)="addingAim.set(false)"
                            />
                            <button type="submit" class="primary sm" [disabled]="!newAimText.trim() || savingAim()">
                              {{ savingAim() ? 'Saving…' : 'Add' }}
                            </button>
                          </form>
                        }
                        @for (aim of paperQuestions(sel); track String(aim['id'])) {
                          <div class="aim">
                            <div class="row between">
                              <p class="claim-stmt" [class.retracted]="aim['check_state'] === 'rejected'">{{ aim['question'] }}</p>
                              <div class="row nowrap">
                                <lk-owner-badge
                                  [owner]="String(aim['owner'] || 'agent')"
                                  [originActor]="aim['origin_actor'] ? String(aim['origin_actor']) : null"
                                  [originModel]="aim['origin_model'] ? String(aim['origin_model']) : null"
                                />
                                <lk-check-badge [state]="String(aim['check_state'] || 'unchecked')" />
                              </div>
                            </div>
                            @if (aim['quote_text']) {
                              <button type="button" class="claim-quote" title="Show in the text" (click)="jumpToQuote(sel, { page: aim['quote_page'], text: aim['quote_text'] })">
                                “{{ truncate(String(aim['quote_text']), 160) }}”
                                @if (aim['quote_page']) { <span class="mono muted"> · {{ formatRefPage(sel, Number(aim['quote_page'])) }}</span> }
                              </button>
                            } @else {
                              <p class="muted aim-none">No passage recorded.{{ aim['owner'] === 'agent' ? ' Extract “Paper’s own aims / RQs” again to add it.' : '' }}</p>
                            }
                            <div class="row claim-actions">
                              @if (aim['check_state'] !== 'checked') {
                                <button type="button" class="sm" (click)="checkAim(sel, String(aim['id']), 'accept')">✓ Approve</button>
                              }
                              @if (aim['check_state'] !== 'rejected') {
                                <button type="button" class="ghost sm" (click)="rejectingAimId.set(String(aim['id'])); rejectAimReason = ''">✗ Reject</button>
                              }
                            </div>
                            @if (rejectingAimId() === String(aim['id'])) {
                              <form class="row picots-edit" (ngSubmit)="checkAim(sel, String(aim['id']), 'reject')">
                                <input type="text" [(ngModel)]="rejectAimReason" name="rejAim" class="grow" placeholder="Rejection reason…" />
                                <button type="submit" class="danger sm" [disabled]="!rejectAimReason.trim()">Reject</button>
                                <button type="button" class="ghost sm" (click)="rejectingAimId.set('')">Cancel</button>
                              </form>
                            }
                          </div>
                        } @empty {
                          <p class="muted">No paper aims recorded yet.</p>
                        }
                      </section>
                      }

                      <div class="row between claims-head">
                        <h3>Claims ({{ sourceClaims().length }})</h3>
                        <div class="row">
                          @if (uncheckedClaimIds(); as ids) {
                            @if (ids.length > 0) { <button type="button" class="primary sm" (click)="check.open(ids)">Check {{ ids.length }}</button> }
                          }
                          <button type="button" class="sm" (click)="runSourceVerify(sel, false)">Verify</button>
                          <button type="button" class="sm" (click)="runSourceVerify(sel, true)">Blind audit</button>
                        </div>
                      </div>

                      @if (sourceClaims().length === 0) {
                        <div class="empty">No extracted claims yet. Click <strong>Extract…</strong> above to run <span class="mono">/read</span>.</div>
                      } @else {
                        <div class="claims-list">
                          @for (it of sourceClaims(); track String(it['id'])) {
                            <article class="claim-card">
                              <div class="row between">
                                <div class="row">
                                  <span class="chip">{{ kindLabel(it) }}</span>
                                  <lk-owner-badge
                                    [owner]="String(it['owner'] || 'agent')"
                                    [originActor]="it['origin_actor'] ? String(it['origin_actor']) : null"
                                    [originModel]="it['origin_model'] ? String(it['origin_model']) : null"
                                  />
                                  <lk-check-badge
                                    [state]="String(it['effective_check_state'] || it['check_state'] || 'unchecked')"
                                    [retracted]="Boolean(it['retracted'])"
                                  />
                                </div>
                                <button type="button" class="ghost sm" (click)="citeModal.openItem(String(it['id']))">Inspect</button>
                              </div>

                              <p class="claim-stmt" [class.retracted]="Boolean(it['retracted'])">{{ it['statement'] }}</p>

                              @for (obj of openObjections(it); track $index) {
                                <p class="claim-objection">⚠ {{ obj['who'] }}: {{ obj['why'] }}</p>
                              }

                              @for (c of critiquesOf(it); track String(c['id'])) {
                                <p class="critique">Critique ({{ c['owner'] === 'human' ? 'yours' : 'AI' }}): {{ c['note'] }}</p>
                              }

                              @if (claimFirstQuote(it); as q) {
                                <button type="button" class="claim-quote" title="Show in the text" (click)="jumpToQuote(sel, q)">
                                  “{{ truncate(String(q['text'] || ''), 160) }}”
                                  @if (quoteLocLabel(q); as qLoc) { <span class="mono muted"> · {{ qLoc }}</span> }
                                </button>
                              }

                              @if (it['kind'] === 'finding' && !isTranscript(sel)) {
                                <div class="aim-links">
                                  @for (aim of paperQuestions(it); track String(aim['id'])) {
                                    <span class="aim-link">
                                      Paper aim: {{ aim['question'] }}
                                      <button type="button" class="ghost sm" title="Remove this link" aria-label="Remove link to this paper aim" (click)="setAimLinks(sel, it, String(aim['id']), false)">✕</button>
                                    </span>
                                  } @empty {
                                    @if (activeAims(sel).length === 0) {
                                      <span class="muted">
                                        No paper aims recorded yet —
                                        <button type="button" class="link-btn" (click)="openAddPaperAim()">+ Add paper aim</button>
                                      </span>
                                    } @else {
                                      <span class="muted">No paper aim linked</span>
                                    }
                                  }
                                  @if (unlinkedAims(sel, it).length > 0) {
                                    <select #aimPick aria-label="Link this finding to a paper aim" (change)="setAimLinks(sel, it, aimPick.value, true); aimPick.value = ''">
                                      <option value="">+ Link paper aim…</option>
                                      @for (aim of unlinkedAims(sel, it); track String(aim['id'])) {
                                        <option [value]="String(aim['id'])">{{ aim['question'] }}</option>
                                      }
                                    </select>
                                  }
                                </div>
                              }

                              <div class="row claim-actions">
                                @if (it['owner'] !== 'human' || String(it['effective_check_state'] || it['check_state']) !== 'checked') {
                                  <button type="button" class="primary sm" (click)="approveClaim(it)">{{ openObjections(it).length > 0 ? '✓ Approve anyway' : '✓ Approve' }}</button>
                                }
                                <button type="button" class="ghost sm" (click)="startRejectClaim(String(it['id']))">✗ Reject</button>
                              </div>

                              @if (rejectingClaimId() === String(it['id'])) {
                                <form class="row picots-edit" (ngSubmit)="confirmRejectClaim(String(it['id']))">
                                  <input type="text" [(ngModel)]="rejectClaimReason" name="rejClaim" class="grow" placeholder="Rejection reason…" />
                                  <button type="submit" class="danger sm" [disabled]="!rejectClaimReason.trim()">Reject</button>
                                  <button type="button" class="ghost sm" (click)="rejectingClaimId.set('')">Cancel</button>
                                </form>
                              }
                            </article>
                          }
                        </div>
                      }

                      @if (sourceMethods().length > 0) {
                        <div class="sub-section methods">
                          <h3>Methods ({{ sourceMethods().length }})</h3>
                          @for (m of sourceMethods(); track String(m['id'])) {
                            <h4><a routerLink="/knowledge/methods" title="All papers that use it">{{ m['name'] }}</a></h4>
                            @if (m['description']) { <p class="muted mb-0">{{ m['description'] }}</p> }
                            @for (q of passagesOf(m); track String(q['id'])) {
                              <button type="button" class="claim-quote" title="Show in the text" (click)="jumpToQuote(sel, q)">
                                “{{ truncate(String(q['text'] || ''), 240) }}”
                                <lk-check-badge [state]="String(q['check_state'] || 'unchecked')" />
                              </button>
                            }
                          }
                        </div>
                      }

                      @if (passageGroups().length > 0) {
                        <div class="sub-section passages">
                          <h3>Extracted Passages</h3>
                          @for (g of passageGroups(); track g.label) {
                            <h4>{{ g.label }} ({{ g.quotes.length }})</h4>
                            @for (q of g.quotes; track String(q['id'])) {
                              <button type="button" class="claim-quote" title="Show in the text" (click)="jumpToQuote(sel, q)">
                                @if (q['note']) { <strong>{{ q['note'] }}: </strong> }
                                “{{ truncate(String(q['text'] || ''), 240) }}”
                                <span class="mono muted">
                                  @if (q['page']) { · {{ formatRefPage(sel, Number(q['page'])) }} }
                                  · {{ q['owner'] === 'human' ? 'you' : 'AI' }}
                                </span>
                                <lk-check-badge [state]="String(q['check_state'] || 'unchecked')" />
                              </button>
                              @if (q['check_state'] !== 'checked') {
                                <div class="row claim-actions">
                                  <button type="button" class="ghost sm" (click)="checkPassage(sel, String(q['id']), 'accept')">✓ Approve</button>
                                  <button type="button" class="ghost sm" (click)="checkPassage(sel, String(q['id']), 'reject')">✗ Reject</button>
                                </div>
                              }
                            }
                          }
                        </div>
                      }

                      <div class="sub-section">
                        <h3>Figures &amp; Tables ({{ sourceFigures(sel).length }})</h3>
                        @if (sourceFigures(sel).length === 0) {
                          <p class="muted">No extracted figures or tables.</p>
                        } @else {
                          <div class="fig-list">
                            @for (fig of sourceFigures(sel); track String(fig['fig_id'])) {
                              <button
                                type="button"
                                class="fig-card fig-card-btn"
                                [disabled]="!fig['page']"
                                (click)="jumpToFigure(fig)"
                                [title]="fig['page'] ? 'Jump to ' + formatRefPage(sel, Number(fig['page'])) : 'No page number available'"
                              >
                                <div class="row between fig-card-top">
                                  <div class="row">
                                    <span class="chip">{{ fig['kind'] }}</span>
                                    <strong>{{ fig['label'] || fig['fig_id'] }}</strong>
                                  </div>
                                  @if (fig['page']) {
                                    <span class="mono page-jump">{{ formatRefPage(sel, Number(fig['page'])) }} →</span>
                                  }
                                </div>
                                @if (fig['caption']) { <p class="fig-caption muted">{{ fig['caption'] }}</p> }
                                @if (fig['ai_description']) { <p class="fig-caption">AI description (lead only): {{ fig['ai_description'] }}</p> }
                              </button>
                            }
                          </div>
                        }
                      </div>
                    </div>
                  }
                </div>
              </aside>
            }
          </div>
        } @else {
          <div class="page-wrap">
            @if (loadingSources()) {
              <div class="empty">Loading source…</div>
            } @else if (libraryError()) {
              <div class="alert row between" role="alert">
                <span>Could not load this source: {{ libraryError() }}</span>
                <div class="row">
                  <button type="button" class="sm" (click)="loadLibrary()">Retry</button>
                  <button type="button" class="ghost sm" (click)="backToLibrary()">Return to Library</button>
                </div>
              </div>
            } @else {
              <div class="empty">
                Source not found.
                <button type="button" class="link-btn" (click)="backToLibrary()">Return to Library</button>
              </div>
            }
          </div>
        }
      </div>
    }
  `,
  styles: [`
    :host { display: block; height: 100%; }
    .lib-head { margin-bottom: 1.1rem; align-items: flex-start; }
    .lib-head h1 { margin-bottom: 0.15rem; }
    .lib-sub { margin: 0; font-size: 0.88rem; }
    .slug-in { max-width: 180px; }
    .year-in { max-width: 82px; }
    .stack-xs { display: flex; flex-direction: column; gap: 0.25rem; }

    .upload-strip { padding: 0.75rem 1rem; border: 1px dashed var(--border-strong); background: var(--surface); transition: border-color 140ms ease, background-color 140ms ease; }
    .upload-strip.drag-over { border-color: var(--accent); background: var(--accent-soft); }
    .upload-main { gap: 0.75rem; }
    .upload-lead { min-width: 220px; }
    .file-pick-btn { cursor: pointer; }
    .file-pick-btn.disabled { opacity: 0.55; pointer-events: none; }
    .drop-hint { font-size: 0.84rem; }
    .upload-busy { font-size: 0.84rem; color: var(--accent); font-weight: 550; }
    .upload-opts { gap: 0.55rem; }
    .opt-select { min-height: 30px; font-size: 0.82rem; }
    .col-input { min-height: 30px; font-size: 0.82rem; max-width: 180px; }
    .check-inline { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.82rem; color: var(--text); cursor: pointer; }

    .spinner { display: inline-block; width: 14px; height: 14px; border: 2px solid var(--border-strong); border-top-color: var(--accent); border-radius: 50%; animation: lk-spin 0.7s linear infinite; }
    .sm-spin { width: 11px; height: 11px; border-width: 1.5px; }
    @keyframes lk-spin { to { transform: rotate(360deg); } }

    .inbox-card { border-left: 3px solid var(--accent); }
    .inbox-head { margin-bottom: 0.75rem; }
    .inbox-head h2 { margin: 0; }
    .inbox-list { display: flex; flex-direction: column; }
    .inbox-row { padding: 0.65rem 0; border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 0.45rem; }
    .inbox-row:first-child { border-top: 0; padding-top: 0; }
    .inbox-file { font-weight: 600; font-size: 0.82rem; }
    .inbox-fields { gap: 0.45rem; }
    .inbox-in { min-height: 30px; font-size: 0.82rem; }
    .inbox-preview { margin: 0.15rem 0 0; padding: 0.55rem 0.7rem; max-height: 160px; overflow-y: auto; background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--radius-sm); font-family: var(--font-mono); font-size: 0.76rem; white-space: pre-wrap; }

    .filter-bar { display: flex; flex-direction: column; gap: 0.55rem; margin-bottom: 0.9rem; }
    .filter-top { gap: 0.65rem; flex-wrap: wrap; }
    .search-cluster { min-width: 280px; gap: 0.4rem; }
    .search-mode-seg { flex: 0 0 auto; }
    .search-input { min-width: 180px; max-width: 100%; }
    .filter-right { gap: 0.45rem; flex-wrap: wrap; }
    .sort-select { min-height: 30px; font-size: 0.8rem; padding: 0 0.45rem; }
    .ft-banner { padding: 0.4rem 0.7rem; border-radius: var(--radius-sm); background: var(--surface-2); border: 1px solid var(--border); font-size: 0.82rem; }
    .ft-ctx-check { display: inline-flex; align-items: center; gap: 0.28rem; font-size: 0.78rem; white-space: nowrap; cursor: pointer; }
    .ft-snippets { display: flex; flex-direction: column; gap: 0.25rem; margin-top: 0.35rem; }
    .ft-snip-btn {
      display: flex; flex-direction: column; gap: 0.14rem; width: 100%; min-height: 0; padding: 0.3rem 0.5rem; border: 0; border-left: 2px solid var(--accent);
      border-radius: 0 4px 4px 0; background: var(--surface-2); color: var(--text); font-size: 0.78rem; text-align: left;
      white-space: normal; line-height: 1.38;
    }
    .ft-snip-btn:hover { background: var(--hover); }
    .ft-ctx-line { display: block; font-size: 0.73rem; line-height: 1.32; opacity: 0.85; }
    .ft-match-line { display: block; }
    .meta-filter-panel { padding: 0.8rem 0.95rem; }
    .meta-filter-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 0.75rem; }
    .mf-block { display: flex; flex-direction: column; gap: 0.3rem; }
    .mf-span-2 { grid-column: span 2; }
    .mf-head { align-items: center; }
    .facet-pills { gap: 0.3rem; flex-wrap: wrap; }
    .year-range { gap: 0.35rem; }
    .mf-input { min-height: 30px; font-size: 0.82rem; width: 100%; }
    .mf-foot { margin-top: 0.65rem; justify-content: flex-end; }
    .active-chips-bar { gap: 0.35rem; flex-wrap: wrap; align-items: center; }
    .filter-chip { display: inline-flex; align-items: center; gap: 0.3rem; background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .chip-x { min-height: 16px; min-width: 16px; padding: 0; border: 0; background: transparent; color: inherit; font-size: 0.85rem; line-height: 1; }
    .manage-cols-link { font-size: 0.78rem; margin-left: auto; text-decoration: none; }
    .manage-cols-link:hover { color: var(--accent); text-decoration: underline; }
    .tiny-hint { font-size: 0.75rem; }
    .kind-chips { gap: 0.3rem; }
    .col-bar { gap: 0.35rem; }
    .col-mode { margin-left: 0.25rem; }

    .bulk-bar { padding: 0.55rem 0.9rem; margin-bottom: 0.85rem; background: var(--accent-soft); border: 1px solid var(--accent); border-radius: var(--radius-sm); gap: 0.5rem; flex-wrap: wrap; }
    .bulk-actions-row { flex-wrap: wrap; gap: 0.45rem; }
    .upload-summary { margin-bottom: 0.75rem; }
    .upload-summary-lines { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.84rem; }
    .upload-warn-line, .upload-fail-row { font-size: 0.82rem; }
    .upload-fail-list { display: flex; flex-direction: column; gap: 0.15rem; }
    .field-alert { padding: 0.35rem 0.55rem; font-size: 0.78rem; margin: 0; }
    .panel-err-bar { margin: 0.5rem 0.75rem 0; flex: 0 0 auto; }

    .papers-table-wrap { overflow-x: auto; }
    .col-chk { width: 32px; text-align: center; }
    .col-act { width: 104px; text-align: right; white-space: nowrap; }
    .row-actions { display: inline-flex; align-items: center; justify-content: flex-end; gap: 0.2rem; }
    .title-link { font-size: 0.93rem; text-align: left; }
    .meta-line { font-size: 0.78rem; margin-top: 0.1rem; }
    .meta-slug { display: none; }
    .slug-cell { font-size: 0.78rem; max-width: 185px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    @media (max-width: 1200px) {
      .col-slug { display: none; }
      .meta-slug { display: inline; }
    }
    .col-pills { gap: 0.25rem; }
    .more-btn { padding: 0 0.45rem; font-size: 1rem; line-height: 1; }

    .modal-backdrop { position: fixed; inset: 0; z-index: 90; background: rgba(16, 17, 22, 0.48); display: flex; align-items: center; justify-content: center; padding: 1rem; }
    .modal-card { width: min(560px, 100%); max-height: 85vh; display: flex; flex-direction: column; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-md); overflow: hidden; }
    .modal-head { padding: 0.85rem 1.05rem; border-bottom: 1px solid var(--border); background: var(--danger-bg); }
    .modal-head h2 { margin: 0; color: var(--danger-fg); font-size: 1rem; }
    .modal-body { padding: 0.95rem 1.05rem; overflow-y: auto; display: flex; flex-direction: column; gap: 0.7rem; }
    .modal-foot { padding: 0.75rem 1.05rem; border-top: 1px solid var(--border); background: var(--surface-2); }
    .del-target-list { max-height: 140px; overflow-y: auto; display: flex; flex-direction: column; gap: 0.35rem; padding: 0.55rem 0.7rem; background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--radius-sm); }
    .del-target-row { display: flex; align-items: baseline; justify-content: space-between; gap: 0.6rem; font-size: 0.85rem; }
    .del-target-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .del-items-head { align-items: center; }
    .del-items-modal { max-height: 220px; }

    .pop-anchor { position: relative; }
    .popover-box, .popover-menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 40; min-width: 200px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-md); padding: 0.65rem 0.75rem; display: flex; flex-direction: column; gap: 0.45rem; }
    .popover-menu { padding: 0.3rem; gap: 2px; min-width: 185px; }
    .popover-menu.row-popover-menu { position: fixed; z-index: 80; }
    .popover-box.fixed-popover { position: fixed; right: auto; z-index: 80; width: min(320px, calc(100vw - 24px)); max-width: calc(100vw - 24px); max-height: min(50vh, 360px); overflow-y: auto; }
    .bulk-col-filter { min-height: 28px; font-size: 0.8rem; width: 100%; }
    .bulk-col-list { max-height: 240px; overflow-y: auto; }
    .bulk-col-item { white-space: normal; text-align: left; line-height: 1.3; overflow-wrap: anywhere; }
    .pop-title { font-size: 0.78rem; font-weight: 650; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; }
    .menu-item { justify-content: flex-start; width: 100%; border: 0; background: transparent; min-height: 29px; padding: 0.25rem 0.55rem; font-size: 0.83rem; font-weight: 450; }
    .menu-item:hover { background: var(--hover); }
    .danger-item { color: var(--danger-fg); }
    .menu-export { padding: 0.2rem 0.35rem; }

    /* Reader Shell */
    .reader-shell { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
    .reader-toolbar { flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 0.6rem; padding: 0.45rem 0.85rem; background: var(--surface); border-bottom: 1px solid var(--border); flex-wrap: nowrap; }
    .tb-left, .tb-right { display: flex; align-items: center; gap: 0.45rem; min-width: 0; }
    .tb-left { flex: 1 1 auto; }
    .tb-right { flex: 0 0 auto; }
    .tb-title-wrap { min-width: 0; flex: 1 1 auto; }
    .tb-title { font-weight: 620; font-size: 0.94rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .tb-sub { font-size: 0.76rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .active-btn { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
    .critique { margin: 0; padding-left: 0.65rem; border-left: 2px solid var(--warn-fg); font-size: 0.86rem; }
    .extract-pop { width: 290px; max-width: calc(100vw - 24px); max-height: calc(100vh - 140px); overflow-y: auto; }
    .extract-pop select { max-width: 100%; }
    .extract-pop .extract-scope { padding: 0 0 0.35rem; border-top: 0; border-bottom: 1px solid var(--border); }
    .extract-hint { margin: 0; font-size: 0.8rem; }
    .extract-checks { display: flex; flex-direction: column; gap: 0.35rem; }
    .extract-mode-row { display: flex; gap: 0.85rem; padding-top: 0.35rem; border-top: 1px solid var(--border); }
    .extract-model-row { display: flex; flex-direction: column; gap: 0.25rem; padding-top: 0.35rem; border-top: 1px solid var(--border); }
    .extract-model-row lk-model-picker { width: 100%; }
    .code-model-row { gap: 0.45rem; flex-wrap: wrap; }
    .code-model-row lk-model-picker { flex: 1 1 140px; }
    .page-anchor-row { gap: 0.45rem; flex-wrap: wrap; align-items: center; }
    .page-anchor-in { width: 68px; min-height: 28px; padding: 0 0.4rem; text-align: center; font-size: 0.82rem; }

    .mgmt-drawer { flex: 0 0 auto; padding: 0.8rem 1rem; background: var(--surface-2); border-bottom: 1px solid var(--border); }
    .delete-drawer { background: var(--danger-bg); border-bottom-color: var(--danger); }
    .drawer-top { margin-bottom: 0.6rem; }
    .drawer-foot { margin-top: 0.65rem; }
    .meta-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0.55rem 0.75rem; }
    .field-col { display: flex; flex-direction: column; gap: 0.2rem; }
    .field-col.span-2 { grid-column: span 2; }
    .span-4 { grid-column: 1 / -1; }
    .field-lbl { font-size: 0.74rem; font-weight: 600; color: var(--muted); }
    .meta-actions { align-items: flex-end; }
    .suggest-row { margin-bottom: 0.55rem; gap: 0.35rem; }
    .col-checks { gap: 0.75rem; }
    .del-summary { margin: 0 0 0.55rem; font-size: 0.86rem; }
    .del-items { max-height: 150px; overflow-y: auto; display: flex; flex-direction: column; gap: 0.35rem; padding: 0.5rem 0.65rem; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-sm); }
    .del-item-row { display: flex; align-items: center; gap: 0.45rem; font-size: 0.83rem; cursor: pointer; }
    .del-stmt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    .reader-body { flex: 1 1 auto; min-height: 0; display: flex; overflow: hidden; }
    .reader-body.split-dragging { user-select: none; cursor: col-resize; }
    .reader-left { position: relative; flex: 0 0 var(--reader-left-pct, 60%); min-width: 0; display: flex; flex-direction: column; min-height: 0; overflow: hidden; background: var(--bg); }
    .reader-left.full-width { flex: 1 1 100%; }
    .split-handle {
      position: relative;
      flex: 0 0 7px;
      width: 7px;
      cursor: col-resize;
      background: transparent;
      touch-action: none;
      user-select: none;
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 5;
    }
    .split-handle::before {
      content: '';
      width: 1px;
      height: 100%;
      background: var(--border);
      transition: width 100ms ease, background-color 100ms ease;
    }
    .split-handle:hover::before,
    .split-handle:focus-visible::before,
    .split-handle.active::before {
      width: 3px;
      background: var(--accent);
    }
    .reader-right { flex: 1 1 0%; min-width: 0; display: flex; flex-direction: column; min-height: 0; background: var(--surface); overflow: hidden; }

    .claim-draft-popover { position: absolute; top: 3.8rem; right: 1rem; width: min(420px, calc(100% - 2rem)); max-height: calc(100% - 4.5rem); overflow-y: auto; background: var(--surface); border: 1px solid var(--border); border-left: 4px solid var(--accent); border-radius: var(--radius); box-shadow: var(--shadow-md); padding: 0.75rem 0.85rem; z-index: 36; display: flex; flex-direction: column; gap: 0.5rem; }
    .claim-quote-hint { font-size: 0.75rem; }
    .claim-kind-row { display: flex; flex-direction: column; gap: 0.25rem; }
    .claim-kind-seg { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); width: 100%; }
    .claim-kind-seg button { padding: 0.2rem 0.4rem; }
    .claim-aim-picker { display: flex; flex-direction: column; gap: 0.3rem; padding: 0.4rem 0.5rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
    .claim-aim-list { display: flex; flex-direction: column; gap: 0.25rem; max-height: 96px; overflow-y: auto; }
    .claim-aim-opt { align-items: flex-start; font-size: 0.78rem; line-height: 1.35; }
    .chat-bar-actions { gap: 0.3rem; flex: 0 0 auto; }
    .ann-pop-head { font-size: 0.84rem; }
    .ann-pop-quote { margin: 0; font-size: 0.82rem; line-height: 1.42; color: var(--muted); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .ann-pop-textarea { width: 100%; min-height: 82px; font-size: 0.85rem; line-height: 1.5; resize: vertical; }
    .ann-pop-foot { padding-top: 0.25rem; border-top: 1px solid var(--border); }

    .panel-head { flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--border); background: var(--surface-2); padding-right: 0.4rem; gap: 0.25rem; flex-wrap: nowrap; }
    .panel-tabs { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; padding: 0 0.35rem; gap: 2px; overflow-x: auto; }
    .panel-tabs button { border: 0; border-bottom: 2px solid transparent; border-radius: 0; background: transparent; color: var(--muted); min-height: 36px; padding: 0.35rem 0.5rem; font-size: 0.8rem; font-weight: 550; white-space: nowrap; flex: 0 0 auto; }
    @media (max-width: 1180px) {
      .panel-tabs button { padding: 0.32rem 0.38rem; font-size: 0.75rem; }
      .panel-extract-btn { padding: 0.12rem 0.42rem; font-size: 0.74rem; }
    }
    .sel-ctx-bar { flex: 0 0 auto; }
    .sel-ctx-chip { display: inline-flex; align-items: center; gap: 0.35rem; max-width: 100%; background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .sel-ctx-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .code-picker-list { max-height: 170px; overflow-y: auto; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); padding: 0.2rem; display: flex; flex-direction: column; gap: 2px; }
    .code-picker-opt { display: flex; flex-direction: column; align-items: flex-start; gap: 0.1rem; width: 100%; min-height: 0; padding: 0.3rem 0.45rem; border: 1px solid transparent; border-radius: var(--radius-sm); background: transparent; text-align: left; white-space: normal; }
    .code-picker-opt:hover { background: var(--hover); }
    .code-picker-opt.selected { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
    .code-picker-path { font-size: 0.8rem; font-weight: 550; }
    .code-picker-def { font-size: 0.72rem; line-height: 1.3; }
    .panel-tabs button:hover { color: var(--text); background: transparent; }
    .panel-tabs button:focus-visible { outline-offset: -2px; }
    .panel-tabs button.active { color: var(--accent); border-bottom-color: var(--accent); }
    .panel-extract-anchor { flex: 0 0 auto; }
    .panel-extract-btn { min-height: 26px; padding: 0.15rem 0.55rem; font-size: 0.78rem; }
    .panel-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
    .panel-scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0.9rem 1rem 1.5rem; }
    .chat-tab-wrap { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; padding: 0.45rem 0.65rem 0.65rem; gap: 0.4rem; }
    .reader-chat-bar { position: relative; flex: 0 0 auto; flex-wrap: nowrap; gap: 0.4rem; padding-bottom: 0.25rem; border-bottom: 1px solid var(--border); }
    .new-chat-btn { flex: 0 0 auto; }
    .reader-hist-anchor { position: static; min-width: 0; flex: 1 1 auto; }
    .reader-hist-btn { max-width: 100%; justify-content: flex-start; gap: 0.35rem; font-size: 0.8rem; }
    .reader-hist-lbl { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 240px; font-weight: 560; }
    .reader-hist-pop {
      position: absolute;
      left: 0;
      top: calc(100% + 4px);
      z-index: 45;
      width: min(340px, calc(100% - 16px));
      max-height: 320px;
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow-md);
      overflow: hidden;
    }
    .reader-hist-head { padding: 0.45rem 0.6rem; border-bottom: 1px solid var(--border); background: var(--surface-2); }
    .reader-hist-empty { padding: 0.75rem; font-size: 0.82rem; text-align: center; }
    .reader-hist-list { overflow-y: auto; padding: 0.3rem; display: flex; flex-direction: column; gap: 2px; }
    .reader-hist-item { display: flex; align-items: center; gap: 0.2rem; border-radius: var(--radius-sm); border: 1px solid transparent; padding: 0.08rem 0.16rem 0.08rem 0.08rem; }
    .reader-hist-item:hover { background: var(--hover); }
    .reader-hist-item.active { background: var(--accent-soft); border-color: var(--border); }
    .reader-hist-select { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 0.1rem; padding: 0.3rem 0.4rem; border: 0; background: transparent; text-align: left; white-space: normal; }
    .reader-hist-select:hover { background: transparent; }
    .reader-hist-title { font-size: 0.82rem; font-weight: 560; color: var(--text); width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .reader-hist-item.active .reader-hist-title { color: var(--accent); }
    .reader-hist-meta { font-size: 0.71rem; }
    .reader-hist-del { flex: 0 0 auto; min-width: 22px; min-height: 22px; padding: 0; font-size: 0.9rem; color: var(--muted); }
    .reader-hist-item:hover .reader-hist-del, .reader-hist-del:focus-visible { color: var(--text); }
    .reader-hist-del:hover { color: var(--danger-fg); background: var(--danger-bg); }
    .reader-hist-del-confirm { gap: 2px; flex: 0 0 auto; }
    .tiny-btn { min-height: 22px; padding: 0.08rem 0.36rem; font-size: 0.72rem; }
    .note-open-link { font-size: 0.77rem; font-weight: 550; white-space: nowrap; }
    .chat-panel-box { flex: 1 1 auto; min-height: 0; }

    .ann-list { display: flex; flex-direction: column; gap: 0.65rem; }
    .ann-card { padding: 0.65rem 0.75rem; border: 1px solid var(--border); border-left-width: 3px; border-radius: var(--radius-sm); background: var(--surface); display: flex; flex-direction: column; gap: 0.4rem; }
    .page-jump { font-size: 0.78rem; color: var(--accent); }
    .ann-quote { margin: 0; font-size: 0.88rem; line-height: 1.5; }
    .ann-actions { gap: 0.3rem; padding-top: 0.2rem; border-top: 1px solid var(--border); }
    .danger-text { color: var(--danger-fg); }

    .study-profile { margin-bottom: 1rem; padding-bottom: 0.85rem; border-bottom: 1px solid var(--border); }
    .study-field { display: flex; flex-direction: column; gap: 0.15rem; }
    .picots-list { display: flex; flex-direction: column; }
    .picots-row { padding: 0.65rem 0; border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 0.35rem; }
    .picots-row:first-child { border-top: 0; padding-top: 0.15rem; }
    .picots-lbl { font-size: 0.84rem; }
    .picots-val { font-size: 0.88rem; line-height: 1.45; }
    .picots-actions { gap: 0.3rem; }
    .picots-edit { gap: 0.35rem; margin-top: 0.2rem; }
    .sub-section { margin-top: 1.15rem; padding-top: 0.85rem; border-top: 1px solid var(--border); }
    .aims { margin-bottom: 1.15rem; padding-bottom: 0.85rem; border-bottom: 1px solid var(--border); }
    .aims-head { margin-bottom: 0.2rem; }
    .aims h3 { margin: 0; }
    .aim-sub { margin: 0 0 0.45rem; font-size: 0.77rem; line-height: 1.4; }
    .aim { display: flex; flex-direction: column; gap: 0.35rem; padding: 0.45rem 0; }
    .aim-none { margin: 0; font-size: 0.8rem; }
    .aim-links { display: flex; flex-direction: column; align-items: flex-start; gap: 0.25rem; font-size: 0.8rem; }
    .passages h4 { margin: 0.75rem 0 0.35rem; font-size: 0.82rem; }
    .passages .claim-quote { margin-bottom: 0.4rem; }
    .aim-links select { max-width: 100%; font-size: 0.8rem; }
    .cov-row { padding: 0.45rem 0.6rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
    .cov-note { font-size: 0.8rem; margin-top: 0.2rem; }

    .claims-head { margin-bottom: 0.65rem; }
    .claims-head h3 { margin: 0; }
    .claims-list { display: flex; flex-direction: column; gap: 0.65rem; }
    .claim-card { padding: 0.65rem 0.75rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface); display: flex; flex-direction: column; gap: 0.4rem; }
    .claim-stmt { margin: 0; font-size: 0.88rem; font-weight: 520; line-height: 1.45; }
    .claim-quote { display: block; width: 100%; padding: 0.35rem 0.55rem; border: 0; border-left: 2px solid var(--border-strong); border-radius: 0 4px 4px 0; background: var(--surface-2); font-family: var(--font-read); font-size: 0.82rem; font-weight: 400; text-align: left; white-space: normal; }
    .claim-actions { gap: 0.3rem; }
    .claim-objection { margin: 0; padding: 0.35rem 0.55rem; border-radius: var(--radius-sm); background: var(--warn-bg); color: var(--warn-fg); font-size: 0.8rem; }
    .fig-list { display: flex; flex-direction: column; gap: 0.5rem; }
    .fig-card { padding: 0.55rem 0.7rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
    .fig-card-btn { display: flex; flex-direction: column; align-items: stretch; gap: 0.25rem; width: 100%; text-align: left; white-space: normal; font-weight: 400; cursor: pointer; }
    .fig-card-btn:hover:not(:disabled) { border-color: var(--accent); background: var(--hover); }
    .fig-card-top { width: 100%; }
    .fig-caption { margin: 0; font-size: 0.82rem; }
    .study-chip { background: var(--accent-soft); color: var(--accent); }
    .code-draft-popover { max-width: 520px; }
    .code-draft-fields { display: flex; flex-direction: column; gap: 0.45rem; }
    .tier-inputs { display: flex; flex-direction: column; gap: 0.35rem; }
    .code-ai-box {
      padding: 0.45rem 0.55rem;
      margin-bottom: 0.65rem;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .compact-sel { font-size: 0.78rem; }
    .code-path-row { display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap; margin-bottom: 0.25rem; }
    .code-path-lbl { font-size: 0.8rem; font-weight: 600; color: var(--accent); }

    @media (max-width: 960px) {
      .reader-body { flex-direction: column; }
      .reader-left, .reader-right { flex: 1 1 50%; }
      .split-handle { display: none; }
      .reader-right { border-left: 0; border-top: 1px solid var(--border); }
      .meta-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
  `],
})
export class PapersComponent {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  readonly ws = inject(WorkspaceStateService);
  readonly citeModal = inject(CiteModalService);
  readonly check = inject(CheckService);

  readonly String = String;
  readonly Number = Number;
  readonly Boolean = Boolean;
  readonly Math = Math;
  readonly splitMinPct = READER_SPLIT_MIN_PCT;
  readonly splitMaxPct = READER_SPLIT_MAX_PCT;
  readonly picotsFields = PICOTS_FIELDS;
  readonly editingStudy = signal('');
  studyDraft: Record<string, string> = {};

  private readonly paramMap = toSignal(this.route.paramMap);
  private readonly queryParamMap = toSignal(this.route.queryParamMap);
  readonly activeSlug = computed(() => this.paramMap()?.get('slug') ?? '');
  readonly claimDraftTextarea = viewChild<ElementRef<HTMLTextAreaElement>>('claimDraftTextarea');
  readonly aimsSection = viewChild<ElementRef<HTMLElement>>('aimsSection');
  readonly newAimInput = viewChild<ElementRef<HTMLInputElement>>('newAimInput');
  readonly deleteModalEl = viewChild<ElementRef<HTMLElement>>('deleteModalEl');
  readonly addColNameInput = viewChild<ElementRef<HTMLInputElement>>('addColNameInput');
  readonly codeFilterInput = viewChild<ElementRef<HTMLInputElement>>('codeFilterInput');
  readonly chatPanelBox = viewChild<ElementRef<HTMLElement>>('chatPanelBox');
  readonly readerBodyEl = viewChild<ElementRef<HTMLElement>>('readerBodyEl');

  // Library state
  readonly sources = signal<Record<string, unknown>[]>([]);
  readonly loadingSources = signal(true);
  readonly libraryError = signal('');
  readonly inbox = signal<Record<string, unknown>[]>([]);
  readonly allCollections = signal<Record<string, unknown>[]>([]);
  readonly allStudies = signal<Record<string, unknown>[]>([]);
  readonly codebooks = signal<Record<string, unknown>[]>([]);
  readonly dragOver = signal(false);
  private dragDepth = 0;
  readonly uploading = signal(false);
  readonly uploadStatus = signal('');
  readonly uploadKind = signal<SourceKind>('paper');
  readonly stageToInbox = signal(false);
  private userToggledStage = false;
  readonly duplicateNotice = signal<{ title: string; slug: string } | null>(null);
  readonly uploadSummary = signal<UploadSummary | null>(null);
  readonly autoNamingActive = signal(false);
  private autoNamingJobId = '';

  readonly inboxBusy = signal(false);
  readonly inboxRowBusy = signal('');
  readonly expandedInboxId = signal('');
  private readonly inboxDrafts = signal<Record<string, InboxDraft>>({});

  readonly searchQuery = signal('');
  readonly kindFilter = signal<'all' | SourceKind>('all');
  readonly activeCollections = signal<Set<string>>(new Set());
  readonly colMatchMode = signal<'any' | 'all'>('any');
  readonly searchMode = signal<'filter' | 'fulltext'>('filter');
  readonly fullTextLoading = signal(false);
  readonly fullTextContext = signal(true);
  private userToggledFullTextContext = false;
  private fullTextReqSeq = 0;
  readonly fullTextRan = signal(false);
  readonly fullTextQuery = signal('');
  readonly fullTextMode = signal('');
  readonly fullTextHitCount = signal(0);
  readonly fullTextCapped = signal(false);
  readonly fullTextHitsBySource = signal<Record<string, Record<string, unknown>[]>>({});
  readonly fullTextOrder = signal<string[]>([]);
  readonly filtersOpen = signal(false);
  readonly sortBy = signal<'title' | 'year_desc' | 'year_asc' | 'recent'>('title');
  readonly activeVenues = signal<Set<string>>(new Set());
  readonly yearMin = signal('');
  readonly yearMax = signal('');
  readonly authorFilter = signal('');
  readonly typeFilter = signal('');
  readonly statusFilter = signal<'all' | 'human' | 'agent' | 'unassigned'>('all');
  readonly standardizingVenues = signal(false);
  readonly bulkSuggestingCols = signal(false);
  readonly bulkMatchProgress = signal<{ current: number; total: number } | null>(null);
  private cancelBulkSuggest = false;
  readonly autoNameInspectMore = signal(false);
  readonly addColOpen = signal(false);
  readonly addColPos = signal<{ top: number; left: number } | null>(null);
  readonly addColError = signal('');
  readonly bulkColOpen = signal(false);
  readonly bulkColPos = signal<{ top: number; left: number } | null>(null);
  readonly bulkColFilter = signal('');
  readonly selectedIds = signal<Set<string>>(new Set());
  readonly rowMenuId = signal('');
  readonly rowMenuPos = signal<{ top: number; right: number } | null>(null);
  readonly autoNamingId = signal('');
  readonly Array = Array;

  uploadCollectionsText = '';
  uploadStudyText = '';
  newColName = '';
  newColDesc = '';

  // Reader state
  readonly selectedDetail = signal<Record<string, unknown> | null>(null);
  readonly page = signal(1);
  readonly viewerJump = signal<SourceJumpTarget | null>(null);
  readonly viewerRefreshTick = signal(0);
  readonly pendingSelectionText = signal('');

  readonly claimDraft = signal<ClaimDraft | null>(null);
  readonly claimDiscardConfirm = signal(false);
  readonly kindLabel = kindLabel;
  readonly savingClaimDraft = signal(false);
  readonly addingAim = signal(false);
  newAimText = '';
  readonly savingAim = signal(false);

  readonly codeDraft = signal<CodeDraft | null>(null);
  readonly codeFilter = signal('');
  readonly savingCodeDraft = signal(false);
  readonly draftCodebookDetail = signal<Record<string, unknown> | null>(null);
  readonly sourceCodes = signal<Record<string, unknown>[]>([]);
  readonly confirmUnassignCodeKey = signal('');
  readonly readerPanelError = signal('');
  readonly readerAiCodebook = signal('');
  readonly readerAiMode = signal<CodingMode>('style-guided');
  readonly readerAiModel = signal('');

  readonly panelOpen = signal(true);
  readonly leftPanePct = signal<number>(readSplitPct(PAPER_SPLIT_STORAGE_KEY, PAPER_SPLIT_DEFAULT_PCT));
  readonly splitDragging = signal(false);
  private splitCleanup: (() => void) | null = null;
  readonly readerTab = signal<ReaderTab>('chat');
  readonly drawer = signal<DrawerKind>(null);
  readonly extractOpen = signal(false);
  readonly extractFor = signal(false);
  readonly questions = signal<Record<string, unknown>[]>([]);
  extractRq = '';
  extractNewRq = '';
  readonly moreMenuOpen = signal(false);

  readonly extractOnly = signal<Set<string>>(new Set(DEFAULT_EXTRACT_ONLY));
  private userToggledExtract = false;
  readonly extractMode = signal<'search' | 'full'>('search');
  readonly extractModel = signal('');

  readonly annotations = signal<Record<string, unknown>[]>([]);
  readonly sourceClaims = signal<Record<string, unknown>[]>([]);
  readonly sourceQuotes = signal<Record<string, unknown>[]>([]);
  readonly sourceMethods = signal<Record<string, unknown>[]>([]);
  readonly sourceVisualizations = signal<Record<string, unknown>[]>([]);
  readonly passageGroups = computed(() => {
    const groups = new Map<string, Record<string, unknown>[]>(PASSAGE_GROUPS.map((g) => [g.label, []]));
    for (const q of this.sourceQuotes()) {
      const tag = String(q['label'] ?? '').trim();
      if (!tag || q['check_state'] === 'rejected' || ['finding', 'cited', 'question'].includes(tag)) continue;
      const label = PASSAGE_GROUPS.find((g) => g.match === tag.split('/')[0])?.label ?? tag;
      groups.set(label, [...(groups.get(label) ?? []), q]);
    }
    return [...groups].filter(([, quotes]) => quotes.length > 0).map(([label, quotes]) => ({ label, quotes }));
  });

  // Reader Chat
  readonly readerChats = signal<Record<string, unknown>[]>([]);
  readonly readerChat = signal<Record<string, unknown> | null>(null);
  readonly readerHistoryOpen = signal(false);
  readonly creatingReaderChat = signal(false);
  readonly deletingReaderChatId = signal('');
  readonly confirmDeleteReaderChatId = signal('');
  readonly chatModel = signal('');
  readonly chatSmallModel = signal('');
  readonly chatThinking = signal('');
  readonly chatLinkedRefs = signal<string[]>([]);
  readonly chatSearchLibrary = signal(false);
  readonly chatLibraryCollections = signal<string[]>([]);
  readonly chatLibrarySources = signal<string[]>([]);
  readonly chatStance = signal('discuss');
  readonly chatPropose = signal(false);
  readonly chatFullSource = signal(false);
  readonly chatIncludeCurrentPage = signal(false);
  readonly chatContextPages = signal<number[]>([]);
  readonly chatIncludeAnnotations = signal(true);
  readonly chatSelectedAnnotationIds = signal<string[] | null>(null);
  readonly chatSending = signal(false);

  // Management drawers
  metaTitle = '';
  metaAuthors = '';
  metaYear = '';
  metaVenue = '';
  metaDoi = '';
  metaSlug = '';
  metaPageOffsetActive = false;
  metaPdfAnchor = 1;
  metaRefAnchor = 1;
  readonly metaError = signal('');
  readonly savingMeta = signal(false);
  readonly editColSelection = signal<Set<string>>(new Set());
  readonly suggestedCols = signal<Record<string, unknown>[]>([]);
  readonly suggestingCols = signal(false);
  readonly savingCols = signal(false);
  readonly deletePlan = signal<Record<string, unknown> | null>(null);
  readonly deletePlanError = signal('');
  readonly deleteCheckedIds = signal<Set<string>>(new Set());
  readonly deleteModalSources = signal<Record<string, unknown>[]>([]);
  readonly deleteModalPlans = signal<Record<string, Record<string, unknown>>>({});
  readonly deleteModalLoading = signal(false);
  readonly deleteModalError = signal('');
  readonly deleteModalCheckedIds = signal<Set<string>>(new Set());
  readonly deleting = signal(false);

  // Inline editors
  readonly editingProfileField = signal('');
  editingProfileVal = '';
  readonly rejectingProfileField = signal('');
  rejectProfileReason = '';
  readonly rejectingClaimId = signal('');
  readonly rejectingAimId = signal('');
  rejectAimReason = '';
  readonly rejectingCoverage = signal('');
  rejectCoverageReason = '';
  rejectClaimReason = '';

  private pendingDrawer: DrawerKind = null;
  private loadedSourceId = '';
  private lastAppliedQueryPageKey = '';
  private lastAppliedQueryChatKey = '';
  private inboxLoadedOnce = false;
  private jumpSeq = 0;
  private readerPanelSeq = 0;
  private readerChatSeq = 0;
  private readerTurnSeq = 0;
  private draftCodebookSeq = 0;
  private deleteModalSeq = 0;
  private deletePlanSeq = 0;
  private librarySeq = 0;
  private inboxSeq = 0;
  private prevDeleteModalFocus: HTMLElement | null = null;
  private savedLibraryScrollTop = 0;
  private hadActiveSlug = false;
  private readonly ensureChatInFlight = new Map<string, Promise<void>>();

  readonly selected = computed<Record<string, unknown> | null>(() => {
    const slug = this.activeSlug();
    if (!slug) return null;
    const det = this.selectedDetail();
    if (det && (String(det['slug']) === slug || String(det['id']) === slug)) return det;
    return this.sources().find((s) => String(s['slug']) === slug || String(s['id']) === slug) ?? null;
  });

  readonly venueFacets = computed<Array<{ name: string; count: number }>>(() => {
    const counts = new Map<string, number>();
    for (const s of this.sources()) {
      const v = String(s['venue'] ?? '').trim();
      if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  });

  readonly allAuthors = computed<string[]>(() => {
    const set = new Set<string>();
    for (const s of this.sources()) {
      for (const a of this.sourceAuthors(s)) set.add(a);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  });

  readonly allPaperTypes = computed<string[]>(() => {
    const set = new Set<string>();
    for (const s of this.sources()) {
      const types = (s['types'] as Record<string, unknown>[] | undefined) ?? [];
      for (const t of types) {
        const lbl = String(t['label'] ?? '').trim();
        if (lbl) set.add(lbl);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  });

  readonly activeFilterCount = computed(() => {
    let n = this.activeVenues().size;
    if (this.yearMin().trim() || this.yearMax().trim()) n += 1;
    if (this.authorFilter().trim()) n += 1;
    if (this.typeFilter().trim()) n += 1;
    if (this.statusFilter() !== 'all') n += 1;
    return n;
  });

  readonly hasAnyFilter = computed(() =>
    Boolean(
      this.searchQuery().trim() ||
      this.fullTextRan() ||
      this.kindFilter() !== 'all' ||
      this.activeCollections().size > 0 ||
      this.activeFilterCount() > 0,
    ),
  );

  readonly filteredBulkCollections = computed(() => {
    const q = this.bulkColFilter().trim().toLowerCase();
    const list = this.allCollections();
    if (!q) return list;
    return list.filter((c) => String(c['path'] || c['name'] || '').toLowerCase().includes(q));
  });

  private readonly collectionDescendantsByName = computed(() => expandCollectionDescendants(this.allCollections()));

  readonly filteredSources = computed(() => {
    const q = this.searchQuery().trim().toLowerCase();
    const sMode = this.searchMode();
    const ftRan = this.fullTextRan();
    const ftOrder = this.fullTextOrder();
    const ftSet = new Set(ftOrder);
    const kf = this.kindFilter();
    const cols = Array.from(this.activeCollections());
    const descMap = this.collectionDescendantsByName();
    const expandedCols = cols.map((c) => descMap.get(c) ?? new Set([c]));
    const mode = this.colMatchMode();
    const venues = this.activeVenues();
    const yMin = this.yearMin().trim() ? Number(this.yearMin().trim()) : null;
    const yMax = this.yearMax().trim() ? Number(this.yearMax().trim()) : null;
    const authQ = this.authorFilter().trim().toLowerCase();
    const typeQ = this.typeFilter().trim().toLowerCase();
    const stFilter = this.statusFilter();

    const filtered = this.sources().filter((src) => {
      if (kf !== 'all' && String(src['kind']) !== kf) return false;
      if (expandedCols.length > 0) {
        const scols = this.sourceCollections(src);
        const match = mode === 'all'
          ? expandedCols.every((set) => scols.some((sc) => set.has(sc)))
          : expandedCols.some((set) => scols.some((sc) => set.has(sc)));
        if (!match) return false;
      }
      if (venues.size > 0 && !venues.has(String(src['venue'] ?? '').trim())) return false;
      const yr = src['year'] !== null && src['year'] !== undefined ? Number(src['year']) : null;
      if (yMin !== null && Number.isFinite(yMin) && (yr === null || yr < yMin)) return false;
      if (yMax !== null && Number.isFinite(yMax) && (yr === null || yr > yMax)) return false;
      if (authQ && !this.sourceAuthors(src).some((a) => a.toLowerCase().includes(authQ))) return false;
      if (typeQ) {
        const types = (src['types'] as Record<string, unknown>[] | undefined) ?? [];
        if (!types.some((t) => String(t['label'] ?? '').toLowerCase() === typeQ)) return false;
      }
      if (stFilter === 'human' && String(src['owner'] ?? '') !== 'human') return false;
      if (stFilter === 'agent' && String(src['owner'] ?? '') !== 'agent') return false;
      if (stFilter === 'unassigned' && this.sourceCollections(src).length > 0) return false;
      if (sMode === 'fulltext' && ftRan) {
        return ftSet.has(String(src['id']));
      }
      if (!q || sMode === 'fulltext') return true;
      const tokens = q.split(/\s+/).filter(Boolean);
      const hay = [
        String(src['title'] ?? ''),
        String(src['slug'] ?? ''),
        String(src['venue'] ?? ''),
        String(src['venue_raw'] ?? ''),
        String(src['doi'] ?? ''),
        yr !== null ? String(yr) : '',
        this.sourceAuthors(src).join(' '),
        this.sourceCollections(src).join(' '),
      ].join(' ').toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });

    if (sMode === 'fulltext' && ftRan) {
      const rank = new Map(ftOrder.map((id, idx) => [id, idx]));
      return [...filtered].sort((a, b) => (rank.get(String(a['id'])) ?? 9999) - (rank.get(String(b['id'])) ?? 9999));
    }
    const sort = this.sortBy();
    return [...filtered].sort((a, b) => {
      if (sort === 'year_desc') return Number(b['year'] ?? 0) - Number(a['year'] ?? 0) || String(a['title'] ?? '').localeCompare(String(b['title'] ?? ''));
      if (sort === 'year_asc') return Number(a['year'] ?? 9999) - Number(b['year'] ?? 9999) || String(a['title'] ?? '').localeCompare(String(b['title'] ?? ''));
      if (sort === 'recent') return String(b['updated_at'] ?? '').localeCompare(String(a['updated_at'] ?? ''));
      return String(a['title'] ?? '').localeCompare(String(b['title'] ?? ''));
    });
  });

  readonly visibleSelectedIds = computed<string[]>(() => {
    const sel = this.selectedIds();
    if (sel.size === 0) return [];
    return this.filteredSources().map((s) => String(s['id'])).filter((id) => sel.has(id));
  });

  readonly hiddenSelectedCount = computed<number>(() =>
    Math.max(0, this.selectedIds().size - this.visibleSelectedIds().length),
  );

  readonly allVisibleSelected = computed(() => {
    const vis = this.filteredSources();
    if (vis.length === 0) return false;
    const sel = this.selectedIds();
    return vis.every((s) => sel.has(String(s['id'])));
  });

  readonly deleteModalItems = computed(() => {
    const plans = this.deleteModalPlans();
    const byId = new Map<string, {
      itemId: string;
      sourceSlugs: string[];
      kind: string;
      statement: string;
      owner: string;
      preTicked: boolean;
      rawOtherSourcesCount: number;
    }>();
    for (const src of this.deleteModalSources()) {
      const sid = String(src['id']);
      const dp = plans[sid];
      if (!dp) continue;
      const slug = String(dp['slug'] ?? src['slug'] ?? '');
      for (const it of this.deleteDirectItems(dp)) {
        const itemId = String(it['id']);
        const existing = byId.get(itemId);
        if (existing) {
          if (slug && !existing.sourceSlugs.includes(slug)) existing.sourceSlugs.push(slug);
          existing.preTicked = existing.preTicked || Boolean(it['pre_ticked']);
        } else {
          byId.set(itemId, {
            itemId,
            sourceSlugs: slug ? [slug] : [],
            kind: String(it['kind'] ?? ''),
            statement: String(it['statement'] ?? ''),
            owner: String(it['owner'] ?? 'agent'),
            preTicked: Boolean(it['pre_ticked']),
            rawOtherSourcesCount: Number(it['other_sources_count'] ?? 0),
          });
        }
      }
    }
    return Array.from(byId.values()).map((e) => ({
      itemId: e.itemId,
      sourceSlugs: e.sourceSlugs,
      kind: e.kind,
      statement: e.statement,
      owner: e.owner,
      preTicked: e.preTicked,
      otherSourcesCount: Math.max(0, e.rawOtherSourcesCount - Math.max(0, e.sourceSlugs.length - 1)),
    }));
  });

  readonly deleteModalStats = computed(() => {
    const plans = this.deleteModalPlans();
    let quotes = 0;
    let annotations = 0;
    let chats = 0;
    let codings = 0;
    for (const src of this.deleteModalSources()) {
      const dp = plans[String(src['id'])];
      if (!dp) continue;
      quotes += Number(dp['quotes_count'] ?? 0);
      annotations += Number(dp['annotations_count'] ?? 0);
      chats += Number(dp['chats_count'] ?? 0);
      codings += Number(dp['code_assignments_count'] ?? 0);
    }
    const humanItems = this.deleteModalItems().filter((e) => e.owner === 'human').length;
    return { quotes, annotations, chats, codings, humanItems };
  });

  readonly commentedAnnotationsCount = computed(() =>
    this.annotations().reduce((n, a) => n + (hasAnnotationComment(a) ? 1 : 0), 0),
  );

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

  readonly chatContextChips = computed(() => [] as string[]);

  sourcePageLabels(sel: Record<string, unknown>): string[] {
    const raw = sel['page_labels'];
    return Array.isArray(raw) ? (raw as unknown[]).map(String) : [];
  }

  constructor() {
    effect(() => {
      const cfg = this.ws.settings();
      if (cfg && !this.userToggledFullTextContext) {
        this.fullTextContext.set(cfg['search_context_paragraphs'] !== false);
      }
    });

    let lastDeleteModalEl: HTMLElement | null = null;
    afterRenderEffect(() => {
      const modal = this.deleteModalEl()?.nativeElement ?? null;
      if (modal && modal !== lastDeleteModalEl) {
        this.focusDeleteModal();
      }
      lastDeleteModalEl = modal;
    });

    const onScroll = () => {
      if (this.rowMenuId()) this.rowMenuId.set('');
      if (this.addColOpen()) this.addColOpen.set(false);
      if (this.bulkColOpen()) this.bulkColOpen.set(false);
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    const jobSub = this.events.jobEvents$.subscribe((je) => {
      if (!this.autoNamingActive()) return;
      if (this.autoNamingJobId && je.job_id !== this.autoNamingJobId) return;
      const et = String(je.event['t'] ?? '');
      if (et === 'done' || et === 'error' || et === 'stopped') {
        this.autoNamingActive.set(false);
        this.autoNamingJobId = '';
        void this.loadLibrary(true);
      }
    });
    this.destroyRef.onDestroy(() => {
      document.removeEventListener('scroll', onScroll, { capture: true });
      this.stopSplitDrag();
      jobSub.unsubscribe();
    });

    effect(() => {
      const cfg = this.ws.settings();
      if (!cfg) return;
      if (!this.userToggledStage) this.stageToInbox.set(Boolean(cfg['auto_name_on_upload']));
      if (!this.userToggledExtract) {
        this.extractOnly.set(new Set(this.extractDefaults()));
      }
      const em = String(cfg['extract_mode'] ?? '');
      if (em === 'search' || em === 'full') this.extractMode.set(em);
      this.autoNameInspectMore.set(Boolean(cfg['auto_name_inspect_more']));
    });

    effect(() => {
      const rev = this.events.revision();
      const tables = untracked(() => this.events.lastTables());
      if (rev > 0 && this.loadedSourceId && tables.some((t) => READER_PANEL_TABLES.has(t))) void this.refreshReaderPanels(this.loadedSourceId);
      if (this.inboxLoadedOnce && tables.length > 0 && tables.every((t) => t === 'chats' || t === 'jobs')) return;
      const shouldReloadInbox = !this.inboxLoadedOnce || (rev > 0 && tables.includes('sources') && untracked(() => this.inbox().length > 0));
      void this.loadLibrary(shouldReloadInbox);
    });

    effect(() => {
      this.events.inboxRevision();
      if (this.inboxLoadedOnce) void this.loadInboxOnly();
    });

    effect(() => {
      const slug = this.activeSlug();
      const srcs = this.sources();
      if (!slug) {
        const returningFromReader = this.hadActiveSlug;
        this.hadActiveSlug = false;
        ++this.readerPanelSeq;
        ++this.readerChatSeq;
        ++this.readerTurnSeq;
        this.loadedSourceId = '';
        this.lastAppliedQueryPageKey = '';
        this.lastAppliedQueryChatKey = '';
        this.selectedDetail.set(null);
        this.readerPanelError.set('');
        this.sourceClaims.set([]);
        this.sourceQuotes.set([]);
        this.sourceMethods.set([]);
        this.sourceVisualizations.set([]);
        this.sourceCodes.set([]);
        this.annotations.set([]);
        this.resetReaderChatState();
        if (returningFromReader && this.savedLibraryScrollTop > 0) {
          const targetTop = this.savedLibraryScrollTop;
          requestAnimationFrame(() => {
            const scroller = document.querySelector<HTMLElement>('.shell-main');
            if (scroller) scroller.scrollTop = targetTop;
          });
        }
        return;
      }
      this.hadActiveSlug = true;
      const match = srcs.find((s) => String(s['slug']) === slug || String(s['id']) === slug);
      if (!match) {
        if (!untracked(() => this.loadingSources()) && this.loadedSourceId) {
          ++this.readerPanelSeq;
          ++this.readerChatSeq;
          ++this.readerTurnSeq;
          this.loadedSourceId = '';
          this.selectedDetail.set(null);
          this.sourceClaims.set([]);
          this.sourceQuotes.set([]);
          this.sourceMethods.set([]);
          this.sourceVisualizations.set([]);
          this.sourceCodes.set([]);
          this.annotations.set([]);
          this.resetReaderChatState();
        }
        return;
      }
      const sid = String(match['id']);
      if (sid !== this.loadedSourceId) {
        this.loadedSourceId = sid;
        void this.loadReaderSource(match);
      }
    });

    effect(() => {
      const slug = this.activeSlug();
      const rawPage = this.queryParamMap()?.get('page') ?? '';
      const rawLine = this.queryParamMap()?.get('line') ?? '';
      const sel = this.selected();
      if (!slug || !sel) return;
      if (rawLine) {
        const key = `${slug}:line:${rawLine}`;
        if (key === this.lastAppliedQueryPageKey) return;
        const parsed = Number(rawLine);
        if (!Number.isFinite(parsed) || parsed < 1) return;
        this.lastAppliedQueryPageKey = key;
        this.viewerJump.set({ line: Math.floor(parsed), seq: ++this.jumpSeq });
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: { page: null, line: null },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });
        return;
      }
      if (!rawPage || Number(sel['pages'] ?? 0) <= 0) return;
      const key = `${slug}:${rawPage}`;
      if (key === this.lastAppliedQueryPageKey) return;
      const parsed = Number(rawPage);
      if (!Number.isFinite(parsed) || parsed < 1) return;
      this.lastAppliedQueryPageKey = key;
      this.viewerJump.set({ page: Math.floor(parsed), seq: ++this.jumpSeq });
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { page: null, line: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    });

    effect(() => {
      const slug = this.activeSlug();
      const chatId = (this.queryParamMap()?.get('chat') ?? '').trim();
      const sel = this.selected();
      if (!slug || !chatId || !sel) return;
      const key = `${slug}:${chatId}`;
      if (key === this.lastAppliedQueryChatKey) return;
      this.lastAppliedQueryChatKey = key;
      this.panelOpen.set(true);
      this.readerTab.set('chat');
      const existing = this.readerChats().find((c) => String(c['id']) === chatId);
      if (existing) {
        this.activateReaderChat(existing);
        this.clearChatQueryParam();
      } else {
        void this.ensureReaderChat(sel, chatId);
      }
    });
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    this.rowMenuId.set('');
    this.addColOpen.set(false);
    this.bulkColOpen.set(false);
    this.extractOpen.set(false);
    this.moreMenuOpen.set(false);
    this.readerHistoryOpen.set(false);
    this.confirmDeleteReaderChatId.set('');
  }

  @HostListener('document:keydown.escape', ['$event'])
  onEscape(ev: Event): void {
    if (this.deleteModalSources().length > 0) {
      ev.preventDefault();
      this.closeDeleteModal();
      return;
    }
    if (this.codeDraft()) {
      ev.preventDefault();
      this.closeCodeDraft();
      return;
    }
    if (this.claimDraft()) {
      ev.preventDefault();
      this.closeClaimDraft(false);
      return;
    }
    if (this.drawer()) {
      ev.preventDefault();
      this.drawer.set(null);
      this.metaError.set('');
      return;
    }
    if (
      this.rowMenuId() ||
      this.addColOpen() ||
      this.bulkColOpen() ||
      this.extractOpen() ||
      this.moreMenuOpen() ||
      this.readerHistoryOpen() ||
      this.confirmDeleteReaderChatId()
    ) {
      ev.preventDefault();
      this.rowMenuId.set('');
      this.addColOpen.set(false);
      this.bulkColOpen.set(false);
      this.extractOpen.set(false);
      this.moreMenuOpen.set(false);
      this.readerHistoryOpen.set(false);
      this.confirmDeleteReaderChatId.set('');
    }
  }

  @HostListener('window:resize')
  onViewportChange(): void {
    if (this.rowMenuId()) this.rowMenuId.set('');
    if (this.addColOpen()) this.addColOpen.set(false);
    if (this.bulkColOpen()) this.bulkColOpen.set(false);
  }

  onSplitPointerDown(ev: PointerEvent): void {
    if (ev.button !== 0) return;
    const body = this.readerBodyEl()?.nativeElement;
    if (!body) return;
    this.stopSplitDrag();
    this.splitDragging.set(true);
    const pointerId = ev.pointerId;
    const prevUserSelect = typeof document !== 'undefined' ? document.body.style.userSelect : '';
    if (typeof document !== 'undefined') document.body.style.userSelect = 'none';
    let moved = false;
    const onMove = (me: PointerEvent) => {
      if (me.pointerId !== pointerId) return;
      const rect = body.getBoundingClientRect();
      if (rect.width <= 0) return;
      moved = true;
      me.preventDefault();
      const pct = ((me.clientX - rect.left) / rect.width) * 100;
      this.leftPanePct.set(clampSplitPct(pct, PAPER_SPLIT_DEFAULT_PCT));
    };
    const finish = () => {
      this.stopSplitDrag();
      if (moved) writeSplitPct(PAPER_SPLIT_STORAGE_KEY, this.leftPanePct());
    };
    const onUp = (ue: PointerEvent) => {
      if (ue.pointerId !== pointerId) return;
      finish();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', finish);
    this.splitCleanup = () => {
      if (typeof document !== 'undefined') document.body.style.userSelect = prevUserSelect;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', finish);
    };
  }

  onSplitKeydown(ev: KeyboardEvent): void {
    const step = ev.shiftKey ? 5 : 2;
    let next: number | null = null;
    if (ev.key === 'ArrowLeft') next = this.leftPanePct() - step;
    else if (ev.key === 'ArrowRight') next = this.leftPanePct() + step;
    else if (ev.key === 'Home') next = READER_SPLIT_MIN_PCT;
    else if (ev.key === 'End') next = READER_SPLIT_MAX_PCT;
    else if (ev.key === 'Enter' || ev.key === '0') next = PAPER_SPLIT_DEFAULT_PCT;
    if (next === null) return;
    ev.preventDefault();
    const clamped = clampSplitPct(next, PAPER_SPLIT_DEFAULT_PCT);
    this.leftPanePct.set(clamped);
    writeSplitPct(PAPER_SPLIT_STORAGE_KEY, clamped);
  }

  resetSplit(): void {
    this.leftPanePct.set(PAPER_SPLIT_DEFAULT_PCT);
    writeSplitPct(PAPER_SPLIT_STORAGE_KEY, PAPER_SPLIT_DEFAULT_PCT);
  }

  private stopSplitDrag(): void {
    this.splitDragging.set(false);
    if (this.splitCleanup) {
      this.splitCleanup();
      this.splitCleanup = null;
    }
  }

  // ==================== LIBRARY ====================
  async loadLibrary(includeInbox = true): Promise<void> {
    const seq = ++this.librarySeq;
    try {
      const [srcs, cols, sts, cbs, inb] = await Promise.all([
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
        this.api.client.GET('/api/collections'),
        this.api.client.GET('/api/studies'),
        this.api.client.GET('/api/codebooks'),
        includeInbox ? this.api.client.GET('/api/inbox') : Promise.resolve({ data: null, error: null }),
      ]);
      if (seq !== this.librarySeq) return;
      if (srcs.error) {
        this.libraryError.set(extractError(srcs.error, 'Could not load sources'));
      } else {
        this.libraryError.set('');
      }
      if (srcs.data) {
        const list = srcs.data as Record<string, unknown>[];
        this.sources.set(list);
        const validIds = new Set(list.map((s) => String(s['id'])));
        this.selectedIds.update((prev) => {
          let changed = false;
          const next = new Set<string>();
          for (const id of prev) {
            if (validIds.has(id)) next.add(id);
            else changed = true;
          }
          return changed ? next : prev;
        });
        const det = this.selectedDetail();
        if (det && !validIds.has(String(det['id']))) {
          ++this.readerPanelSeq;
          ++this.readerChatSeq;
          ++this.readerTurnSeq;
          this.loadedSourceId = '';
          this.selectedDetail.set(null);
          this.sourceClaims.set([]);
          this.sourceQuotes.set([]);
          this.sourceMethods.set([]);
          this.sourceVisualizations.set([]);
          this.sourceCodes.set([]);
          this.annotations.set([]);
          this.resetReaderChatState();
        }
      }
      if (cols.data) this.allCollections.set(cols.data as Record<string, unknown>[]);
      if (sts.data) this.allStudies.set(sts.data as Record<string, unknown>[]);
      if (cbs.data) {
        const list = cbs.data as Record<string, unknown>[];
        this.codebooks.set(list);
        const cur = this.readerAiCodebook();
        if (!cur || !list.some((c) => String(c['slug']) === cur)) {
          this.readerAiCodebook.set(list.length > 0 ? String(list[0]['slug']) : '');
        }
      }
      if (inb && inb.data) {
        const items = inb.data as Record<string, unknown>[];
        this.inbox.set(items);
        this.inboxLoadedOnce = true;
        if (items.length === 0 && this.autoNamingActive()) {
          this.autoNamingActive.set(false);
          this.autoNamingJobId = '';
        }
      }
      this.loadingSources.set(false);
      const cur = this.selected();
      if (cur && this.loadedSourceId === String(cur['id'])) void this.refreshReaderPanels(String(cur['id']));
    } catch (err) {
      if (seq !== this.librarySeq) return;
      this.libraryError.set(extractError(err, 'Could not load sources'));
      this.loadingSources.set(false);
    }
  }

  async loadInboxOnly(): Promise<void> {
    const seq = ++this.inboxSeq;
    const inb = await this.api.client.GET('/api/inbox');
    if (seq !== this.inboxSeq) return;
    if (inb.data) {
      const items = inb.data as Record<string, unknown>[];
      this.inbox.set(items);
      this.inboxLoadedOnce = true;
      if (items.length === 0 && this.autoNamingActive()) {
        this.autoNamingActive.set(false);
        this.autoNamingJobId = '';
      }
    }
  }

  private captureLibraryScroll(): void {
    const scroller = document.querySelector<HTMLElement>('.shell-main');
    if (scroller) this.savedLibraryScrollTop = scroller.scrollTop;
  }

  openPaper(slug: string): void {
    this.captureLibraryScroll();
    this.rowMenuId.set('');
    void this.router.navigate(['/sources', slug]);
  }

  openPaperWithDrawer(slug: string, kind: DrawerKind): void {
    this.captureLibraryScroll();
    this.rowMenuId.set('');
    this.pendingDrawer = kind;
    void this.router.navigate(['/sources', slug]);
  }

  backToLibrary(): void {
    this.drawer.set(null);
    void this.router.navigate(['/sources']);
  }

  onStageToggle(checked: boolean): void {
    this.userToggledStage = true;
    this.stageToInbox.set(checked);
  }

  onPageDragEnter(ev: DragEvent): void {
    if (!ev.dataTransfer?.types?.includes('Files')) return;
    ev.preventDefault();
    this.dragDepth += 1;
    this.dragOver.set(true);
  }
  onDragOver(ev: DragEvent): void {
    if (ev.dataTransfer?.types?.includes('Files')) {
      ev.preventDefault();
      this.dragOver.set(true);
    }
  }
  onPageDragLeave(ev: DragEvent): void {
    if (!ev.dataTransfer?.types?.includes('Files')) return;
    ev.preventDefault();
    this.dragDepth = Math.max(0, this.dragDepth - 1);
    if (this.dragDepth === 0) this.dragOver.set(false);
  }
  onDrop(ev: DragEvent): void {
    ev.preventDefault();
    this.dragDepth = 0;
    this.dragOver.set(false);
    const files = Array.from(ev.dataTransfer?.files ?? []);
    if (files.length > 0) void this.uploadFiles(files);
  }
  onFileSelect(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length > 0) void this.uploadFiles(files);
  }

  private resolveUploadCollections(rawText: string): { resolved: string[]; newNames: string[] } {
    const parts = rawText.split(',').map((s) => s.trim()).filter(Boolean);
    const existing = this.allCollections();
    const resolved: string[] = [];
    const seen = new Set<string>();
    const newNames: string[] = [];
    for (const part of parts) {
      const low = part.toLowerCase();
      const match = existing.find(
        (c) => String(c['name'] ?? '').trim().toLowerCase() === low || String(c['path'] ?? '').trim().toLowerCase() === low,
      );
      const canonical = match ? String(match['name']) : part;
      const key = canonical.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push(canonical);
        if (!match) newNames.push(canonical);
      }
    }
    return { resolved, newNames };
  }

  private async uploadFiles(files: File[]): Promise<void> {
    this.uploading.set(true);
    this.duplicateNotice.set(null);
    this.uploadSummary.set(null);
    const { resolved: cols, newNames } = this.resolveUploadCollections(this.uploadCollectionsText);
    let addedCount = 0;
    let stagedCount = 0;
    let autoNamingRunning = false;
    let autoNamingJobId = '';
    const warnings: UploadSummary['warnings'] = [];
    const failures: UploadSummary['failures'] = [];
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (!/\.(pdf|txt|md)$/i.test(file.name)) {
          failures.push({ filename: file.name, reason: 'only PDF, .txt, and .md files are supported' });
          continue;
        }
        this.uploadStatus.set(`Uploading ${i + 1}/${files.length}: ${file.name}…`);
        const inferredKind: SourceKind = /\.(txt|md)$/i.test(file.name) ? 'transcript' : this.uploadKind();
        try {
          const res = await this.api.uploadSource(file, inferredKind, {
            stage: this.stageToInbox(),
            collections: cols.length > 0 ? cols : undefined,
            study: inferredKind === 'transcript' && this.uploadStudyText.trim() ? this.uploadStudyText.trim() : undefined,
          });
          if (this.stageToInbox() || res['staged']) {
            stagedCount += 1;
            const job = res['auto_naming_job'] as Record<string, unknown> | null | undefined;
            if (job && typeof job === 'object') {
              autoNamingRunning = true;
              if (job['id']) autoNamingJobId = String(job['id']);
            }
            const inb = res['inbox'] as Record<string, unknown> | undefined;
            if (inferredKind === 'paper' && inb && !String(inb['page1_excerpt'] ?? '').trim()) {
              warnings.push({ filename: file.name, text: 'no text extracted from page 1 (scanned PDF?)' });
            }
          } else {
            addedCount += 1;
            const hasNoText =
              inferredKind === 'paper' &&
              (res['has_body'] === false || Number(res['pages'] ?? 1) === 0 || res['empty_text'] === true || Number(res['text_chars'] ?? 1) === 0);
            if (hasNoText) {
              warnings.push({
                filename: file.name,
                text: 'no text could be read from this PDF (scanned?)',
                slug: res['slug'] ? String(res['slug']) : undefined,
              });
            }
          }
        } catch (err) {
          if (err instanceof UploadError && err.duplicate) {
            const ex = err.existing;
            const exTitle = String(ex?.['title'] ?? file.name);
            const exSlug = String(ex?.['slug'] ?? ex?.['id'] ?? '');
            failures.push({
              filename: file.name,
              reason: `already in library as "${exTitle}"`,
              duplicateSlug: exSlug || undefined,
              duplicateTitle: exTitle,
            });
            if (exSlug) this.duplicateNotice.set({ title: exTitle, slug: exSlug });
          } else {
            const reason = err instanceof Error ? err.message : 'upload failed';
            failures.push({ filename: file.name, reason });
          }
        }
      }
      if (autoNamingRunning) {
        this.autoNamingActive.set(true);
        this.autoNamingJobId = autoNamingJobId;
      }
      if (addedCount > 0 || stagedCount > 0 || warnings.length > 0 || failures.length > 0) {
        this.uploadSummary.set({
          added: addedCount,
          staged: stagedCount,
          autoNamingRunning,
          autoNamingJobId,
          newCollections: (addedCount > 0 || stagedCount > 0) ? newNames : [],
          warnings,
          failures,
        });
      }
      if (failures.length > 0) {
        const failPreview = failures.slice(0, 3).map((f) => `${f.filename} (${f.reason})`).join('; ');
        const more = failures.length > 3 ? ` +${failures.length - 3} more` : '';
        const okPrefix = addedCount > 0 ? `Added ${addedCount}. ` : (stagedCount > 0 ? `Staged ${stagedCount}. ` : '');
        this.toast.show(`${okPrefix}Not added: ${failPreview}${more}`, 'error');
      } else if (stagedCount > 0) {
        this.toast.show(
          autoNamingRunning
            ? `Staged ${stagedCount} file(s) — auto-naming running in background`
            : `Staged ${stagedCount} file(s) into Inbox`,
          'success',
        );
      } else if (addedCount > 0) {
        this.toast.show(
          warnings.length > 0
            ? `Added ${addedCount} source(s) (${warnings.length} with no extracted text)`
            : `Added ${addedCount} source(s) to Library`,
          warnings.length > 0 ? 'info' : 'success',
        );
      }
      if (addedCount > 0 || stagedCount > 0) {
        await this.loadLibrary();
      }
    } finally {
      this.uploading.set(false);
      this.uploadStatus.set('');
    }
  }

  // --- Inbox ---
  inboxDraft(item: Record<string, unknown>): InboxDraft {
    const id = String(item['inbox_id']);
    const existing = this.inboxDrafts()[id];
    if (existing) return existing;
    const sugg = (item['suggested_meta'] as Record<string, unknown> | undefined) ?? {};
    return {
      title: String(item['title'] || sugg['title'] || ''),
      year: sugg['year'] ? String(sugg['year']) : '',
      slug: String(item['slug'] || ''),
    };
  }

  updateInboxDraft(item: Record<string, unknown>, field: keyof InboxDraft, val: string): void {
    const id = String(item['inbox_id']);
    const cur = this.inboxDraft(item);
    this.inboxDrafts.update((m) => ({ ...m, [id]: { ...cur, [field]: val } }));
  }

  toggleInboxPreview(id: string): void {
    this.expandedInboxId.update((cur) => (cur === id ? '' : id));
  }

  async runInbox(fileNames: boolean): Promise<void> {
    this.inboxBusy.set(true);
    try {
      if (fileNames) {
        // File each inbox row individually so typed title/year/slug drafts are respected and per-file errors are reported.
        const items = [...this.inbox()];
        let filedCount = 0;
        const errors: Array<{ filename: string; reason: string }> = [];
        for (const item of items) {
          const id = String(item['inbox_id']);
          const filename = String(item['filename'] || id);
          const draft = this.inboxDraft(item);
          const sugg = (item['suggested_meta'] as Record<string, unknown> | undefined) ?? {};
          const yrNum = draft.year.trim() ? Number(draft.year.trim()) : null;
          const res = await this.api.client.POST('/api/inbox/{inbox_id}/file', {
            params: { path: { inbox_id: id } },
            body: {
              title: draft.title.trim(),
              year: yrNum && Number.isFinite(yrNum) ? yrNum : null,
              slug: draft.slug.trim() || null,
              authors: (sugg['authors'] as string[] | undefined) ?? [],
              venue: String(sugg['venue'] ?? ''),
              doi: String(sugg['doi'] ?? ''),
              use_filename: !draft.title.trim(),
            },
          });
          if (res.error) {
            errors.push({ filename, reason: extractError(res.error, 'could not be filed') });
          } else {
            filedCount += 1;
          }
        }
        await this.loadLibrary();
        if (errors.length > 0) {
          const detail = errors.map((e) => `${e.filename} (${e.reason})`).join('; ');
          this.toast.show(`Filed ${filedCount}. Not filed: ${detail}`, 'error');
        } else {
          this.toast.show(`Filed ${filedCount} item${filedCount === 1 ? '' : 's'} into Library`, 'success');
        }
        return;
      }
      const res = await this.api.client.POST('/api/inbox/run', { body: { file_names: false } });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Inbox action failed'), 'error');
        return;
      }
      const data = (res.data as Record<string, unknown> | undefined) ?? {};
      const errs = (data['errors'] as Record<string, unknown>[] | undefined) ?? [];
      if (errs.length > 0) {
        const filedLen = (data['filed'] as unknown[] | undefined)?.length ?? 0;
        const detail = errs.map((e) => `${String(e['filename'] ?? e['inbox_id'] ?? 'file')} (${String(e['error'] ?? 'failed')})`).join('; ');
        this.toast.show(`Filed ${filedLen}. Not filed: ${detail}`, 'error');
      } else {
        this.autoNamingActive.set(true);
        const jobId =
          data['id'] ??
          data['job_id'] ??
          (data['job'] as Record<string, unknown> | undefined)?.['id'];
        if (jobId) this.autoNamingJobId = String(jobId);
        this.toast.show('Started /inbox auto-naming job in background', 'success');
      }
      await this.loadLibrary();
    } finally {
      this.inboxBusy.set(false);
    }
  }

  async fileInboxItem(item: Record<string, unknown>): Promise<void> {
    const id = String(item['inbox_id']);
    const draft = this.inboxDraft(item);
    const sugg = (item['suggested_meta'] as Record<string, unknown> | undefined) ?? {};
    const yrNum = draft.year.trim() ? Number(draft.year.trim()) : null;
    this.inboxRowBusy.set(id);
    try {
      const res = await this.api.client.POST('/api/inbox/{inbox_id}/file', {
        params: { path: { inbox_id: id } },
        body: {
          title: draft.title.trim(),
          year: yrNum && Number.isFinite(yrNum) ? yrNum : null,
          slug: draft.slug.trim() || null,
          authors: (sugg['authors'] as string[] | undefined) ?? [],
          venue: String(sugg['venue'] ?? ''),
          doi: String(sugg['doi'] ?? ''),
          use_filename: !draft.title.trim(),
        },
      });
      if (res.error) {
        this.toast.show(String((res.error as Record<string, unknown>)['error'] ?? 'Could not file item'), 'error');
        return;
      }
      this.toast.show('Filed into Library', 'success');
      await this.loadLibrary();
    } finally {
      this.inboxRowBusy.set('');
    }
  }

  async removeInboxItem(id: string): Promise<void> {
    this.inboxRowBusy.set(id);
    try {
      const res = await this.api.client.DELETE('/api/inbox/{inbox_id}', { params: { path: { inbox_id: id } } });
      if (res.error) {
        this.toast.show('Remove failed', 'error');
        return;
      }
      this.toast.show('Removed from Inbox', 'info');
      await this.loadLibrary();
    } finally {
      this.inboxRowBusy.set('');
    }
  }

  // --- Search & Metadata Filters ---
  setSearchMode(mode: 'filter' | 'fulltext'): void {
    this.searchMode.set(mode);
    if (mode === 'filter') {
      this.clearFullTextSearch();
    } else if (this.searchQuery().trim()) {
      void this.runFullTextSearch();
    }
  }

  onSearchInput(val: string): void {
    this.searchQuery.set(val);
    if (this.searchMode() === 'fulltext' && !val.trim()) {
      this.clearFullTextSearch();
    }
  }

  onFullTextContextChange(val: boolean): void {
    this.userToggledFullTextContext = true;
    this.fullTextContext.set(val);
    if (this.fullTextRan() && this.searchQuery().trim()) void this.runFullTextSearch();
  }

  async runFullTextSearch(): Promise<void> {
    const q = this.searchQuery().trim();
    if (!q) return;
    const seq = ++this.fullTextReqSeq;
    this.fullTextLoading.set(true);
    try {
      const limit = 200;
      const res = await this.api.client.GET('/api/search', {
        params: { query: { q, limit, active_only: true, context: this.fullTextContext() } },
      });
      if (seq !== this.fullTextReqSeq) return;
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Full-text search failed'), 'error');
        return;
      }
      const data = res.data as { mode?: string; hits?: Record<string, unknown>[]; truncated?: boolean };
      const hits = data.hits ?? [];
      const bySource: Record<string, Record<string, unknown>[]> = {};
      const order: string[] = [];
      for (const h of hits) {
        const sid = String(h['source_id'] ?? '');
        if (!sid) continue;
        if (!bySource[sid]) {
          bySource[sid] = [];
          order.push(sid);
        }
        bySource[sid].push(h);
      }
      this.fullTextHitsBySource.set(bySource);
      this.fullTextOrder.set(order);
      this.fullTextHitCount.set(hits.length);
      this.fullTextCapped.set(Boolean(data.truncated) || hits.length >= limit);
      this.fullTextMode.set(String(data.mode ?? ''));
      this.fullTextQuery.set(q);
      this.fullTextRan.set(true);
    } finally {
      if (seq === this.fullTextReqSeq) this.fullTextLoading.set(false);
    }
  }

  clearFullTextSearch(): void {
    ++this.fullTextReqSeq;
    this.fullTextLoading.set(false);
    this.fullTextRan.set(false);
    this.fullTextQuery.set('');
    this.fullTextHitCount.set(0);
    this.fullTextCapped.set(false);
    this.fullTextHitsBySource.set({});
    this.fullTextOrder.set([]);
  }

  fullTextHitsFor(sourceId: string): Record<string, unknown>[] {
    return this.fullTextHitsBySource()[sourceId] ?? [];
  }

  openPaperAtPage(slug: string, page: unknown, kind = ''): void {
    this.captureLibraryScroll();
    const pg = Number(page);
    if (Number.isFinite(pg) && pg > 0) {
      const qp = kind === 'transcript' ? { line: Math.floor(pg) } : { page: Math.floor(pg) };
      void this.router.navigate(['/sources', slug], { queryParams: qp });
    } else {
      void this.router.navigate(['/sources', slug]);
    }
  }

  toggleVenueFilter(venue: string): void {
    this.activeVenues.update((set) => {
      const next = new Set(set);
      if (next.has(venue)) next.delete(venue);
      else next.add(venue);
      return next;
    });
  }

  clearAllFilters(): void {
    this.activeVenues.set(new Set());
    this.yearMin.set('');
    this.yearMax.set('');
    this.authorFilter.set('');
    this.typeFilter.set('');
    this.statusFilter.set('all');
  }

  clearEverythingFilters(): void {
    this.searchQuery.set('');
    this.clearFullTextSearch();
    this.kindFilter.set('all');
    this.activeCollections.set(new Set());
    this.clearAllFilters();
  }

  async standardizeAllVenues(): Promise<void> {
    if (this.standardizingVenues()) return;
    this.standardizingVenues.set(true);
    try {
      const res = await this.api.client.POST('/api/sources/standardize-venues');
      if (res.error || !res.data) {
        this.toast.show('Venue standardization failed', 'error');
        return;
      }
      const cnt = Number((res.data as Record<string, unknown>)['updated_count'] ?? 0);
      this.toast.show(cnt > 0 ? `Standardized ${cnt} source venue(s)` : 'All venues are already standardized', 'success');
      if (cnt > 0) await this.loadLibrary();
    } finally {
      this.standardizingVenues.set(false);
    }
  }

  stopBulkSuggestCollections(): void {
    this.cancelBulkSuggest = true;
  }

  async runBulkSuggestCollections(): Promise<void> {
    const ids = this.visibleSelectedIds();
    if (ids.length === 0 || this.bulkSuggestingCols()) return;
    this.bulkSuggestingCols.set(true);
    this.cancelBulkSuggest = false;
    let totalCreated = 0;
    let processed = 0;
    let failed = 0;
    let firstErr = '';
    try {
      for (let i = 0; i < ids.length; i++) {
        if (this.cancelBulkSuggest) break;
        this.bulkMatchProgress.set({ current: i + 1, total: ids.length });
        const res = await this.api.client.POST('/api/sources/suggest-collections-batch', {
          body: { source_ids: [ids[i]] },
        });
        processed += 1;
        if (res.error || !res.data) {
          failed += 1;
          if (!firstErr) firstErr = extractError(res.error, 'Could not suggest collections');
          continue;
        }
        const d = res.data as Record<string, unknown>;
        totalCreated += (d['created'] as unknown[] | undefined)?.length ?? 0;
      }
      if (totalCreated > 0) {
        await this.ws.refresh();
      }
      const stoppedNote = this.cancelBulkSuggest ? ` (stopped after ${processed} of ${ids.length})` : '';
      if (failed > 0 && totalCreated === 0) {
        this.toast.show(`${firstErr || 'Could not suggest collections'}${stoppedNote}`, 'error');
      } else if (totalCreated > 0) {
        this.toast.show(`Queued ${totalCreated} collection suggestion(s) on Desk${stoppedNote}`, 'success');
      } else {
        this.toast.show(`No new matching collections found${stoppedNote}`, 'info');
      }
    } finally {
      this.bulkSuggestingCols.set(false);
      this.bulkMatchProgress.set(null);
      this.cancelBulkSuggest = false;
    }
  }

  // --- Collections & Bulk ---
  toggleCollectionFilter(name: string): void {
    this.activeCollections.update((set) => {
      const next = new Set(set);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  private computeFixedPopoverPos(btn: HTMLElement | null, popWidth: number, popHeight: number): { top: number; left: number } {
    if (!btn) return { top: 80, left: 16 };
    const rect = btn.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const w = Math.min(popWidth, vw - margin * 2);
    const spaceBelow = vh - rect.bottom - margin;
    const top = spaceBelow >= Math.min(popHeight, 180)
      ? Math.min(vh - Math.min(popHeight, 180) - margin, rect.bottom + 4)
      : Math.max(margin, rect.top - Math.min(popHeight, rect.top - margin) - 4);
    const left = Math.max(margin, Math.min(rect.left, vw - w - margin));
    return { top, left };
  }

  toggleAddCol(ev: Event): void {
    ev.stopPropagation();
    const opening = !this.addColOpen();
    if (opening) {
      this.addColError.set('');
      this.addColPos.set(this.computeFixedPopoverPos(ev.currentTarget as HTMLElement | null, 280, 210));
      this.addColOpen.set(true);
      queueMicrotask(() => this.addColNameInput()?.nativeElement.focus());
    } else {
      this.addColOpen.set(false);
    }
    this.bulkColOpen.set(false);
    this.rowMenuId.set('');
  }

  async createCollection(): Promise<void> {
    const name = this.newColName.trim();
    if (!name) return;
    const duplicate = this.allCollections().find(
      (c) => String(c['name'] ?? '').trim().toLowerCase() === name.toLowerCase(),
    );
    if (duplicate) {
      const msg = `A collection named "${String(duplicate['name'])}" already exists.`;
      this.addColError.set(msg);
      this.toast.show(msg, 'error');
      return;
    }
    this.addColError.set('');
    const res = await this.api.client.POST('/api/collections', { body: { name, description: this.newColDesc.trim() } });
    if (res.error) {
      const msg = extractError(res.error, 'Could not create collection');
      this.addColError.set(msg);
      this.toast.show(msg, 'error');
      return;
    }
    this.newColName = '';
    this.newColDesc = '';
    this.addColError.set('');
    this.addColOpen.set(false);
    this.toast.show(`Collection "${name}" created`, 'success');
    await this.loadLibrary();
  }

  toggleSelectOne(id: string, checked: boolean): void {
    this.selectedIds.update((set) => {
      const next = new Set(set);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  toggleSelectAllVisible(checked: boolean): void {
    const vis = this.filteredSources();
    this.selectedIds.update((set) => {
      const next = new Set(set);
      for (const s of vis) {
        if (checked) next.add(String(s['id']));
        else next.delete(String(s['id']));
      }
      return next;
    });
  }

  deselectHidden(): void {
    const visible = new Set(this.filteredSources().map((s) => String(s['id'])));
    this.selectedIds.update((set) => {
      const next = new Set<string>();
      for (const id of set) {
        if (visible.has(id)) next.add(id);
      }
      return next;
    });
  }

  clearSelection(): void { this.selectedIds.set(new Set()); this.bulkColOpen.set(false); }
  toggleBulkCol(ev: Event): void {
    ev.stopPropagation();
    const opening = !this.bulkColOpen();
    if (opening) {
      this.bulkColFilter.set('');
      this.bulkColPos.set(this.computeFixedPopoverPos(ev.currentTarget as HTMLElement | null, 320, 300));
      this.bulkColOpen.set(true);
    } else {
      this.bulkColOpen.set(false);
    }
    this.addColOpen.set(false);
    this.rowMenuId.set('');
  }

  async bulkAddToCollection(colName: string): Promise<void> {
    this.bulkColOpen.set(false);
    const ids = this.visibleSelectedIds();
    let ok = 0;
    let failed = 0;
    let firstErr = '';
    for (const id of ids) {
      const src = this.sources().find((s) => String(s['id']) === id);
      if (!src) continue;
      const cur = new Set(this.sourceCollections(src));
      cur.add(colName);
      const res = await this.api.client.PUT('/api/sources/{ref}/collections', {
        params: { path: { ref: id } },
        body: { collections: Array.from(cur) },
      });
      if (res.error) {
        failed += 1;
        if (!firstErr) firstErr = extractError(res.error, 'Update failed');
      } else {
        ok += 1;
      }
    }
    if (failed > 0 && ok === 0) {
      this.toast.show(firstErr || `Could not add to "${colName}"`, 'error');
    } else if (failed > 0) {
      this.toast.show(`Added ${ok} source(s) to "${colName}", ${failed} failed (${firstErr})`, 'error');
    } else if (ok > 0) {
      this.toast.show(`Added ${ok} source(s) to "${colName}"`, 'success');
    }
    await this.loadLibrary();
  }

  async runBulkVerify(blind: boolean): Promise<void> {
    const slugs = this.visibleSelectedIds()
      .map((id) => this.sources().find((s) => String(s['id']) === id))
      .filter((s): s is Record<string, unknown> => Boolean(s))
      .map((s) => String(s['slug']));
    if (slugs.length === 0) return;
    const prefix = blind ? '--blind ' : '';
    const maxLen = 480;
    const batches: string[][] = [];
    let cur: string[] = [];
    let curLen = prefix.length;
    for (const sl of slugs) {
      const addLen = (cur.length > 0 ? 1 : 0) + sl.length;
      if (cur.length > 0 && curLen + addLen > maxLen) {
        batches.push(cur);
        cur = [sl];
        curLen = prefix.length + sl.length;
      } else {
        cur.push(sl);
        curLen += addLen;
      }
    }
    if (cur.length > 0) batches.push(cur);
    let started = 0;
    let failed = 0;
    let firstErr = '';
    for (const batch of batches) {
      const res = await this.api.client.POST('/api/jobs', { body: { cmd: 'verify', text: prefix + batch.join(' ') } });
      if (res.error) {
        failed += 1;
        if (!firstErr) firstErr = extractError(res.error, 'Could not start /verify');
      } else {
        started += 1;
      }
    }
    if (failed > 0 && started === 0) {
      this.toast.show(firstErr || 'Could not start /verify', 'error');
      return;
    }
    if (failed > 0) {
      this.toast.show(`Started ${started} batch(es), ${failed} failed (${firstErr})`, 'error');
      return;
    }
    const label = blind ? 'blind audit' : 'verification';
    this.toast.show(batches.length > 1 ? `Started ${started} ${label} batches (${slugs.length} sources)` : `Started ${label} job`, 'success');
  }

  toggleRowMenu(id: string, ev: Event): void {
    ev.stopPropagation();
    const opening = this.rowMenuId() !== id;
    if (opening) {
      const btn = ev.currentTarget as HTMLElement | null;
      if (btn) {
        const rect = btn.getBoundingClientRect();
        const menuHeight = 180;
        const menuWidth = 210;
        const spaceBelow = window.innerHeight - rect.bottom - 8;
        const top = spaceBelow >= menuHeight
          ? rect.bottom + 4
          : Math.max(8, rect.top - menuHeight - 4);
        const right = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, window.innerWidth - rect.right));
        this.rowMenuPos.set({ top, right });
      }
      this.rowMenuId.set(id);
    } else {
      this.rowMenuId.set('');
    }
    this.addColOpen.set(false);
    this.bulkColOpen.set(false);
  }

  // ==================== READER LIFECYCLE ====================
  private async loadReaderSource(src: Record<string, unknown>): Promise<void> {
    const sid = String(src['id']);
    ++this.readerChatSeq;
    ++this.readerTurnSeq;
    this.chatSending.set(false);
    this.selectedDetail.set(src);
    this.sourceClaims.set([]);
    this.sourceQuotes.set([]);
    this.sourceMethods.set([]);
    this.sourceCodes.set([]);
    this.confirmUnassignCodeKey.set('');
    this.annotations.set([]);
    this.claimDraft.set(null);
    this.claimDiscardConfirm.set(false);
    this.codeDraft.set(null);
    this.addingAim.set(false);
    this.newAimText = '';
    this.rejectingAimId.set('');
    this.rejectAimReason = '';
    this.editingProfileField.set('');
    this.editingStudy.set('');
    this.editingProfileVal = '';
    this.rejectingProfileField.set('');
    this.rejectProfileReason = '';
    this.rejectingClaimId.set('');
    this.rejectClaimReason = '';
    this.resetReaderChatState();
    this.deletePlan.set(null);
    this.suggestedCols.set([]);
    this.pendingSelectionText.set('');
    await this.refreshReaderPanels(sid);
    if (this.loadedSourceId !== sid) return;
    const queryEdit = this.queryParamMap()?.get('edit');
    if (this.pendingDrawer) {
      const target = this.pendingDrawer;
      this.pendingDrawer = null;
      this.openDrawer(target, this.selectedDetail() ?? src);
    } else if (queryEdit === 'meta' || queryEdit === 'collections') {
      this.openDrawer(queryEdit, this.selectedDetail() ?? src);
    } else {
      this.drawer.set(null);
    }
    if (this.readerTab() === 'chat') void this.ensureReaderChat(this.selectedDetail() ?? src);
  }

  async refreshReaderPanels(sourceId: string): Promise<void> {
    const seq = ++this.readerPanelSeq;
    this.readerPanelError.set('');
    try {
      const [det, items, scodes, quotes, methods, vizs] = await Promise.all([
        this.api.client.GET('/api/sources/{ref}', { params: { path: { ref: sourceId } } }),
        this.api.client.GET('/api/knowledge/items', { params: { query: { source_id: sourceId } } }),
        this.api.client.GET('/api/sources/{ref}/codes', { params: { path: { ref: sourceId } } }),
        this.api.client.GET('/api/quotes', { params: { query: { source_id: sourceId } } }),
        this.api.client.GET('/api/methods', { params: { query: { source_id: sourceId } } }),
        this.api.client.GET('/api/synthesis/viz'),
      ]);
      if (seq !== this.readerPanelSeq || this.loadedSourceId !== sourceId) return;
      const firstErr = det.error || items.error || scodes.error || quotes.error || methods.error;
      if (firstErr) {
        this.readerPanelError.set(extractError(firstErr, 'Could not load source panel data'));
      }
      if (det.data) this.selectedDetail.set(det.data as Record<string, unknown>);
      if (items.data) this.sourceClaims.set(items.data as Record<string, unknown>[]);
      if (quotes.data) this.sourceQuotes.set(quotes.data as Record<string, unknown>[]);
      if (methods.data) this.sourceMethods.set(methods.data as Record<string, unknown>[]);
      if (vizs.data) {
        const list = (vizs.data as Record<string, unknown>[]).filter((v) => String(v['source_id'] ?? '') === sourceId);
        this.sourceVisualizations.set(list);
      }
      if (scodes.data) {
        const d = scodes.data as Record<string, unknown>;
        this.sourceCodes.set((d['assignments'] as Record<string, unknown>[] | undefined) ?? []);
      }
    } catch (err) {
      if (seq !== this.readerPanelSeq || this.loadedSourceId !== sourceId) return;
      this.readerPanelError.set(extractError(err, 'Could not load source panel data'));
    }
  }

  toggleExtractMenu(ev: Event): void { ev.stopPropagation(); this.extractOpen.update((v) => !v); this.moreMenuOpen.set(false); this.readerHistoryOpen.set(false); }
  toggleMoreMenu(ev: Event): void { ev.stopPropagation(); this.moreMenuOpen.update((v) => !v); this.extractOpen.set(false); this.readerHistoryOpen.set(false); }

  toggleExtractOnly(key: string, checked: boolean): void {
    this.userToggledExtract = true;
    this.extractOnly.update((set) => {
      const next = new Set(set);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  isTranscript(sel: Record<string, unknown>): boolean { return sel['kind'] === 'transcript'; }

  extractTargets(sel: Record<string, unknown>) { return EXTRACT_TARGETS.filter((t) => t.transcript || !this.isTranscript(sel)); }

  private extractDefaults(): string[] {
    const saved = (this.ws.settings()?.['extract_defaults'] as string[] | undefined) ?? [];
    return (saved.length > 0 ? saved : DEFAULT_EXTRACT_ONLY).flatMap((k) => (k === 'claims' ? ['findings', 'cited'] : [k]));
  }

  /** The ticks or the mode differ from the saved default; no ticks at all cannot be a default. */
  readonly extractChanged = computed(() => {
    const now = this.extractOnly();
    const saved = new Set(this.extractDefaults());
    const mode = String(this.ws.settings()?.['extract_mode'] || 'search');
    return now.size > 0 && (mode !== this.extractMode() || now.size !== saved.size || [...now].some((k) => !saved.has(k)));
  });

  saveExtractDefaults(): void {
    const keys = EXTRACT_TARGETS.map((t) => t.key).filter((k) => this.extractOnly().has(k));
    void this.ws.updateSettings({ extract_defaults: keys, extract_mode: this.extractMode() });
  }

  extractKeys(sel: Record<string, unknown>): string[] { return this.extractTargets(sel).map((t) => t.key).filter((k) => this.extractOnly().has(k)); }

  extractModelPlaceholder(): string {
    const cfg = this.ws.settings();
    const primary = String(cfg?.['default_model'] ?? '').trim();
    const small = String(cfg?.['small_model'] ?? '').trim();
    const shortName = (id: string) => {
      const idx = id.lastIndexOf('/');
      return idx >= 0 ? id.slice(idx + 1) : id;
    };
    const needsPrimary = this.extractFor() || this.extractOnly().has('critique');
    if (!needsPrimary && small) return `Secondary (${shortName(small)})`;
    return primary ? `Primary (${shortName(primary)})` : 'Primary (OpenCode default)';
  }

  startExtractFor(): void { this.extractFor.set(true); void this.loadQuestions(); }

  private async loadQuestions(): Promise<void> {
    const res = await this.api.client.GET('/api/knowledge/items', { params: { query: { kind: 'question' } } });
    if (res.data) this.questions.set((res.data as Record<string, unknown>[]).filter((q) => !q['retracted'] && q['check_state'] !== 'rejected'));
  }

  async runExtract(sel: Record<string, unknown>): Promise<void> {
    const parts = [String(sel['slug'])];
    if (this.extractFor()) {
      if (!this.extractRq) {
        const made = await this.api.client.POST('/api/knowledge/items', { body: { kind: 'question', statement: this.extractNewRq.trim() } });
        if (made.error) { this.toast.show(extractError(made.error, 'Could not save the question'), 'error'); return; }
        this.extractRq = String((made.data as Record<string, unknown>)['id']);
        this.extractNewRq = '';
        await this.loadQuestions();
      }
      parts.push(`--for ${this.extractRq}`);
    } else {
      const only = this.extractKeys(sel);
      if (only.length === 0) return;
      parts.push(`--only ${only.join(',')}`);
      if (this.extractMode() === 'full') parts.push('--full');
    }
    this.extractOpen.set(false);
    const chosenModel = this.extractModel().trim();
    const res = await this.api.client.POST('/api/jobs', {
      body: { cmd: 'read', text: parts.join(' '), model: chosenModel || null },
    });
    if (res.error) {
      this.toast.show(extractError(res.error, 'Could not start /read'), 'error');
      return;
    }
    this.toast.show(`Started /read for ${String(sel['slug'])}${chosenModel ? ` (${chosenModel})` : ''}`, 'success');
  }

  // ==================== MANAGEMENT DRAWERS ====================
  openDrawer(kind: DrawerKind, sel: Record<string, unknown>): void {
    this.moreMenuOpen.set(false);
    this.drawer.set(kind);
    if (kind === 'meta') {
      this.metaTitle = String(sel['title'] ?? '');
      this.metaAuthors = this.sourceAuthors(sel).join('; ');
      this.metaYear = sel['year'] ? String(sel['year']) : '';
      this.metaVenue = String(sel['venue'] ?? '');
      this.metaDoi = String(sel['doi'] ?? '');
      this.metaSlug = String(sel['slug'] ?? '');
      const hasManualOffset = sel['page_offset'] !== null && sel['page_offset'] !== undefined;
      this.metaPageOffsetActive = hasManualOffset;
      const anchor = offsetToAnchorPair(hasManualOffset ? Number(sel['page_offset']) : null);
      this.metaPdfAnchor = anchor.pdfPage;
      this.metaRefAnchor = anchor.refPage;
      this.metaError.set('');
    } else if (kind === 'collections') {
      this.editColSelection.set(new Set(this.sourceCollections(sel)));
      this.suggestedCols.set([]);
    } else if (kind === 'delete') {
      this.deletePlan.set(null);
      this.deletePlanError.set('');
      this.deleteCheckedIds.set(new Set());
      void this.loadDeletePlan(String(sel['id']));
    }
  }

  async autoNameSource(src: Record<string, unknown>, inspectMore?: boolean): Promise<void> {
    const sid = String(src['id']);
    this.rowMenuId.set('');
    this.moreMenuOpen.set(false);
    this.autoNamingId.set(sid);
    try {
      const res = await this.api.client.POST('/api/sources/{ref}/auto-name', {
        params: { path: { ref: sid } },
        body: { apply: true, inspect_more: inspectMore ?? this.autoNameInspectMore() },
      });
      if (res.error) {
        this.toast.show('Auto-name failed', 'error');
        return;
      }
      const data = (res.data as Record<string, unknown> | undefined) ?? {};
      if (data['applied']) {
        const updated = (data['source'] as Record<string, unknown> | undefined) ?? null;
        this.toast.show(`Auto-named via ${String(data['method'] ?? 'page 1')}`, 'success');
        await this.loadLibrary();
        if (updated && this.activeSlug()) {
          this.selectedDetail.set(updated);
          if (this.drawer() === 'meta') this.openDrawer('meta', updated);
          const newSlug = String(updated['slug'] ?? '');
          if (newSlug && newSlug !== this.activeSlug()) void this.router.navigate(['/sources', newSlug], { replaceUrl: true });
        }
      } else {
        this.toast.show('No verified bibliographic metadata found on page 1', 'info');
      }
    } finally {
      this.autoNamingId.set('');
    }
  }

  async saveMetadata(sel: Record<string, unknown>): Promise<void> {
    const sid = String(sel['id']);
    const title = this.metaTitle.trim();
    if (!title) {
      this.metaError.set('Title cannot be empty.');
      return;
    }
    const rawYear = this.metaYear.trim();
    let yr: number | null = null;
    if (rawYear !== '') {
      if (!/^\d{4}$/.test(rawYear)) {
        this.metaError.set('Enter a valid 4-digit year (e.g. 2024), or leave blank to clear.');
        return;
      }
      const parsed = Number(rawYear);
      const maxYear = new Date().getFullYear() + 5;
      if (parsed < 1400 || parsed > maxYear) {
        this.metaError.set(`Year must be between 1400 and ${maxYear}.`);
        return;
      }
      yr = parsed;
    }
    this.metaError.set('');
    const authors = this.metaAuthors.split(';').map((s) => s.trim()).filter(Boolean);
    const newSlug = this.metaSlug.trim();
    this.savingMeta.set(true);
    try {
      // Attempt slug rename first so a rejected slug does not partially save other fields.
      let slugRenamed = false;
      if (newSlug && newSlug !== String(sel['slug'])) {
        const rRes = await this.api.client.POST('/api/sources/{ref}/rename', { params: { path: { ref: sid } }, body: { slug: newSlug } });
        if (rRes.error) {
          const msg = extractError(rRes.error, 'Slug rename failed');
          this.metaError.set(msg);
          this.toast.show(msg, 'error');
          return;
        }
        slugRenamed = true;
      }
      let pageOffset: number | undefined;
      let clearPageOffset = false;
      if (Number(sel['pages'] || 0) > 0) {
        if (this.metaPageOffsetActive) {
          const pdfP = Math.max(1, Math.floor(Number(this.metaPdfAnchor) || 1));
          const refP = Math.max(1, Math.floor(Number(this.metaRefAnchor) || 1));
          pageOffset = computePageOffset(pdfP, refP);
        } else if (sel['page_offset'] !== null && sel['page_offset'] !== undefined) {
          clearPageOffset = true;
        }
      }
      const metaBody = {
        title,
        authors,
        year: yr,
        clear_year: !rawYear,
        venue: this.metaVenue.trim(),
        doi: this.metaDoi.trim(),
        ...(pageOffset !== undefined ? { page_offset: pageOffset } : {}),
        clear_page_offset: clearPageOffset,
      };
      const mRes = await this.api.client.PATCH('/api/sources/{ref}/meta', {
        params: { path: { ref: sid } },
        body: metaBody,
      });
      if (mRes.error) {
        const msg = extractError(mRes.error, 'Metadata update failed');
        this.metaError.set(msg);
        this.toast.show(msg, 'error');
        return;
      }
      await this.loadLibrary();
      await this.refreshReaderPanels(sid);
      if (slugRenamed) {
        void this.router.navigate(['/sources', newSlug], { replaceUrl: true });
      }
      this.drawer.set(null);
      this.toast.show('Metadata saved', 'success');
    } finally {
      this.savingMeta.set(false);
    }
  }

  toggleEditCol(name: string, checked: boolean): void {
    this.editColSelection.update((set) => {
      const next = new Set(set);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  async suggestCollections(sel: Record<string, unknown>): Promise<void> {
    this.suggestingCols.set(true);
    try {
      const res = await this.api.client.GET('/api/sources/{ref}/suggest-collections', { params: { path: { ref: String(sel['id']) } } });
      if (res.data) {
        const list = res.data as Record<string, unknown>[];
        this.suggestedCols.set(list);
        if (list.length === 0) this.toast.show('No matching collections suggested', 'info');
      }
    } finally {
      this.suggestingCols.set(false);
    }
  }

  async saveSourceCollections(sel: Record<string, unknown>): Promise<void> {
    this.savingCols.set(true);
    try {
      const res = await this.api.client.PUT('/api/sources/{ref}/collections', {
        params: { path: { ref: String(sel['id']) } },
        body: { collections: Array.from(this.editColSelection()) },
      });
      if (res.error) {
        this.toast.show('Could not save collections', 'error');
        return;
      }
      this.drawer.set(null);
      this.toast.show('Collections updated', 'success');
      await this.loadLibrary();
    } finally {
      this.savingCols.set(false);
    }
  }

  retryDeletePlan(sel: Record<string, unknown>): void {
    this.deletePlan.set(null);
    this.deletePlanError.set('');
    void this.loadDeletePlan(String(sel['id']));
  }

  private async loadDeletePlan(sourceId: string): Promise<void> {
    const seq = ++this.deletePlanSeq;
    this.deletePlanError.set('');
    const res = await this.api.client.GET('/api/sources/{ref}/delete-plan', { params: { path: { ref: sourceId } } });
    if (seq !== this.deletePlanSeq || this.loadedSourceId !== sourceId) return;
    if (res.error || !res.data) {
      this.deletePlanError.set(extractError(res.error, 'Could not load delete impact plan.'));
      return;
    }
    const dp = res.data as Record<string, unknown>;
    this.deletePlan.set(dp);
    const items = this.deleteDirectItems(dp);
    this.deleteCheckedIds.set(new Set(items.filter((it) => Boolean(it['pre_ticked'])).map((it) => String(it['id']))));
  }

  deleteDirectItems(dp: Record<string, unknown>): Record<string, unknown>[] {
    return (dp['direct_items'] as Record<string, unknown>[] | undefined) ?? [];
  }

  toggleDeleteItem(id: string, checked: boolean): void {
    this.deleteCheckedIds.update((set) => {
      const next = new Set(set);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  openDeleteSelected(): void {
    const ids = new Set(this.visibleSelectedIds());
    const targets = this.sources().filter((s) => ids.has(String(s['id'])));
    if (targets.length === 0) return;
    void this.openDeleteModal(targets);
  }

  async openDeleteModal(targets: Record<string, unknown>[]): Promise<void> {
    if (targets.length === 0) return;
    const seq = ++this.deleteModalSeq;
    this.prevDeleteModalFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.rowMenuId.set('');
    this.bulkColOpen.set(false);
    this.deleteModalSources.set(targets);
    this.deleteModalPlans.set({});
    this.deleteModalCheckedIds.set(new Set());
    this.deleteModalError.set('');
    this.deleteModalLoading.set(true);
    try {
      const results = await Promise.all(
        targets.map(async (src) => {
          const sid = String(src['id']);
          const res = await this.api.client.GET('/api/sources/{ref}/delete-plan', { params: { path: { ref: sid } } });
          return {
            sid,
            title: String(src['title'] ?? src['slug'] ?? sid),
            plan: (res.data as Record<string, unknown> | undefined) ?? null,
            failed: Boolean(res.error || !res.data),
          };
        }),
      );
      if (seq !== this.deleteModalSeq || this.deleteModalSources().length === 0) return;
      const planMap: Record<string, Record<string, unknown>> = {};
      const preTicked = new Set<string>();
      const failedTitles: string[] = [];
      for (const r of results) {
        if (r.failed || !r.plan) {
          failedTitles.push(r.title);
          continue;
        }
        planMap[r.sid] = r.plan;
        for (const it of this.deleteDirectItems(r.plan)) {
          if (Boolean(it['pre_ticked'])) preTicked.add(String(it['id']));
        }
      }
      this.deleteModalPlans.set(planMap);
      this.deleteModalCheckedIds.set(preTicked);
      if (failedTitles.length > 0) {
        this.deleteModalError.set(
          `Could not load delete impact plan for ${failedTitles.join(', ')}. Close and retry before deleting.`,
        );
      }
    } finally {
      if (seq === this.deleteModalSeq) this.deleteModalLoading.set(false);
    }
  }

  private focusDeleteModal(): void {
    const modal = this.deleteModalEl()?.nativeElement;
    if (!modal) return;
    const focusables = this.getFocusableElements(modal);
    (focusables[0] ?? modal).focus();
  }

  private getFocusableElements(container: HTMLElement): HTMLElement[] {
    return Array.from(
      container.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((el) => el.offsetParent !== null);
  }

  onDeleteModalKeydown(ev: KeyboardEvent): void {
    if (ev.key !== 'Tab') return;
    const modal = this.deleteModalEl()?.nativeElement;
    if (!modal) return;
    const focusables = this.getFocusableElements(modal);
    if (focusables.length === 0) {
      ev.preventDefault();
      modal.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (ev.shiftKey) {
      if (!active || active === first || !modal.contains(active)) {
        ev.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !modal.contains(active)) {
      ev.preventDefault();
      first.focus();
    }
  }

  private restoreDeleteModalFocus(): void {
    const prev = this.prevDeleteModalFocus;
    this.prevDeleteModalFocus = null;
    if (prev && prev.isConnected) {
      queueMicrotask(() => prev.focus());
    }
  }

  closeDeleteModal(): void {
    if (this.deleting()) return;
    ++this.deleteModalSeq;
    this.deleteModalSources.set([]);
    this.deleteModalPlans.set({});
    this.deleteModalCheckedIds.set(new Set());
    this.deleteModalError.set('');
    this.deleteModalLoading.set(false);
    this.restoreDeleteModalFocus();
  }

  toggleDeleteModalItem(id: string, checked: boolean): void {
    this.deleteModalCheckedIds.update((set) => {
      const next = new Set(set);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  setDeleteModalPreset(preset: 'ai' | 'all' | 'none'): void {
    if (preset === 'none') {
      this.deleteModalCheckedIds.set(new Set());
      return;
    }
    const items = this.deleteModalItems();
    const ids = preset === 'all'
      ? items.map((e) => e.itemId)
      : items.filter((e) => e.preTicked).map((e) => e.itemId);
    this.deleteModalCheckedIds.set(new Set(ids));
  }

  async confirmDeleteModal(): Promise<void> {
    const targets = this.deleteModalSources();
    if (targets.length === 0 || this.deleteModalLoading() || this.deleteModalError()) return;
    const plans = this.deleteModalPlans();
    if (targets.some((src) => !plans[String(src['id'])])) {
      this.deleteModalError.set('Delete impact plan could not be loaded for all selected sources. Close and retry.');
      this.toast.show('Could not load delete plan for all selected sources', 'error');
      return;
    }
    this.deleting.set(true);
    const checked = this.deleteModalCheckedIds();
    const deletedIds: string[] = [];
    let failed = 0;
    let firstErr = '';
    try {
      for (const src of targets) {
        const sid = String(src['id']);
        const dp = plans[sid];
        const itemIds = dp
          ? this.deleteDirectItems(dp).map((it) => String(it['id'])).filter((id) => checked.has(id))
          : [];
        const res = await this.api.client.DELETE('/api/sources/{ref}', {
          params: { path: { ref: sid }, query: { delete_items: itemIds.join(',') } },
        });
        if (res.error) {
          failed += 1;
          if (!firstErr) firstErr = extractError(res.error, 'Delete failed');
        } else {
          deletedIds.push(sid);
        }
      }
      if (deletedIds.length > 0) {
        const delSet = new Set(deletedIds);
        this.selectedIds.update((set) => {
          const next = new Set(set);
          for (const id of delSet) next.delete(id);
          return next;
        });
      }
      await this.loadLibrary();
      this.deleteModalSources.set([]);
      this.deleteModalPlans.set({});
      this.deleteModalCheckedIds.set(new Set());
      this.restoreDeleteModalFocus();
      if (failed > 0 && deletedIds.length === 0) {
        this.toast.show(firstErr || 'Delete failed', 'error');
      } else if (failed > 0) {
        this.toast.show(`Deleted ${deletedIds.length}, failed ${failed}${firstErr ? `: ${firstErr}` : ''}`, 'error');
      } else if (targets.length === 1) {
        this.toast.show(`Deleted "${String(targets[0]['slug'])}"`, 'info');
      } else {
        this.toast.show(`Deleted ${deletedIds.length} sources`, 'info');
      }
    } finally {
      this.deleting.set(false);
    }
  }

  async confirmDeleteSource(sel: Record<string, unknown>): Promise<void> {
    this.deleting.set(true);
    try {
      const sid = String(sel['id']);
      const ids = Array.from(this.deleteCheckedIds());
      const res = await this.api.client.DELETE('/api/sources/{ref}', {
        params: { path: { ref: sid }, query: { delete_items: ids.join(',') } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      this.selectedIds.update((set) => {
        const next = new Set(set);
        next.delete(sid);
        return next;
      });
      this.toast.show(`Deleted "${String(sel['slug'])}"`, 'info');
      this.drawer.set(null);
      await this.loadLibrary();
      this.backToLibrary();
    } finally {
      this.deleting.set(false);
    }
  }

  // ==================== SHARED VIEWER CALLBACKS ====================
  onViewerPageChange(pg: number): void {
    this.page.set(pg);
  }

  clearPendingSelection(): void {
    this.pendingSelectionText.set('');
  }

  onViewerDiscuss(ev: SourceSelectionEvent, sel: Record<string, unknown>): void {
    this.pendingSelectionText.set(ev.text);
    this.panelOpen.set(true);
    this.openReaderChatTab(sel);
    queueMicrotask(() => {
      const ta = this.chatPanelBox()?.nativeElement.querySelector<HTMLTextAreaElement>('textarea');
      ta?.focus();
    });
  }

  onViewerCreateClaim(ev: SourceSelectionEvent, sel: Record<string, unknown>): void {
    this.codeDraft.set(null);
    this.claimDiscardConfirm.set(false);
    const lines = ev.line ? [ev.line, ev.endLine && ev.endLine >= ev.line ? ev.endLine : ev.line] : null;
    this.claimDraft.set({
      sourceId: String(sel['id']),
      text: ev.text,
      page: ev.page,
      lines,
      speaker: ev.speaker ?? '',
      locatorType: ev.page ? 'page' : 'line',
      kind: 'finding',
      statement: '',
      paperRqIds: [],
    });
    queueMicrotask(() => this.claimDraftTextarea()?.nativeElement.focus());
  }

  async checkPassage(sel: Record<string, unknown>, id: string, verdict: 'accept' | 'reject'): Promise<void> {
    const res = await this.api.client.POST('/api/quotes/{quote_id}/check', { params: { path: { quote_id: id } }, body: { verdict, note: '' } });
    if (res.error) { this.toast.show(extractError(res.error, 'Could not save the check'), 'error'); return; }
    await this.refreshReaderPanels(String(sel['id']));
  }

  openClaimDraftFromAnnotation(sel: Record<string, unknown>, ann: Record<string, unknown>): void {
    const text = String(ann['text'] ?? '').trim();
    if (!text) return;
    this.codeDraft.set(null);
    this.claimDiscardConfirm.set(false);
    const annPage = ann['page'] ? Number(ann['page']) : null;
    const rawLines = Array.isArray(ann['lines']) ? (ann['lines'] as unknown[]).map(Number).filter(Number.isFinite) : null;
    const annLine = ann['line'] ? Number(ann['line']) : null;
    const secLines = parseAnnotationSectionLines(ann);
    const lines = rawLines && rawLines.length > 0 ? rawLines : (annLine ? [annLine, annLine] : secLines);
    this.claimDraft.set({
      sourceId: String(sel['id']),
      text,
      page: annPage,
      lines,
      speaker: '',
      locatorType: annPage !== null ? 'page' : 'line',
      kind: 'finding',
      statement: String(ann['note'] ?? '').trim(),
      paperRqIds: [],
    });
    queueMicrotask(() => this.claimDraftTextarea()?.nativeElement.focus());
  }

  setClaimDraftKind(kind: ClaimKind): void {
    this.claimDraft.update((d) => (d ? { ...d, kind, paperRqIds: kind === 'finding' ? d.paperRqIds : [] } : null));
  }
  toggleClaimDraftAim(aimId: string, checked: boolean): void {
    this.claimDraft.update((d) => {
      if (!d) return null;
      const next = checked
        ? (d.paperRqIds.includes(aimId) ? d.paperRqIds : [...d.paperRqIds, aimId])
        : d.paperRqIds.filter((id) => id !== aimId);
      return { ...d, paperRqIds: next };
    });
  }
  claimHint(kind: ClaimKind): string {
    if (kind === 'critique') return 'Your criticism of this passage. It shows beside findings that use it and is never evidence.';
    if (kind === 'method') return 'This passage shows that the paper uses the method. A method you already have by this name is reused.';
    if (kind === 'paper_rq') return 'A research question or goal this paper itself states (distinct from your workspace RQs).';
    return 'Saved as a verbatim backing quote linked to this claim.';
  }
  setClaimDraftStatement(statement: string): void {
    this.claimDiscardConfirm.set(false);
    this.claimDraft.update((d) => (d ? { ...d, statement } : null));
  }
  closeClaimDraft(force = false): void {
    const draft = this.claimDraft();
    if (!force && draft && draft.statement.trim() && !this.claimDiscardConfirm()) {
      this.claimDiscardConfirm.set(true);
      return;
    }
    this.claimDiscardConfirm.set(false);
    this.claimDraft.set(null);
  }

  onClaimDraftKeydown(ev: KeyboardEvent, sel: Record<string, unknown>): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void this.submitClaimDraft(sel);
    }
  }

  async submitClaimDraft(sel: Record<string, unknown>): Promise<void> {
    const draft = this.claimDraft();
    if (!draft || !draft.statement.trim() || this.savingClaimDraft()) return;
    this.savingClaimDraft.set(true);
    try {
      let locator = '';
      if (draft.page) {
        locator = `p. ${draft.page}`;
      } else if (draft.lines && draft.lines.length > 0) {
        locator = draft.lines.length > 1 && draft.lines[0] !== draft.lines[1]
          ? `l. ${draft.lines[0]}–${draft.lines[1]}`
          : `l. ${draft.lines[0]}`;
      }
      const quoteBody = {
        source_id: draft.sourceId,
        text: draft.text,
        locator_type: draft.locatorType,
        page: draft.page,
        lines: draft.lines,
        speaker: draft.speaker || '',
        locator,
        label: draft.kind === 'critique' ? 'critique' : '',
        note: draft.kind === 'critique' ? draft.statement.trim() : '',
      };
      let unverifiedFallback = false;
      let qRes = await this.api.client.POST('/api/quotes', {
        body: { ...quoteBody, verify_verbatim: true },
      });
      if (qRes.error && qRes.response.status === 400 && draft.kind !== 'critique') {
        unverifiedFallback = true;
        qRes = await this.api.client.POST('/api/quotes', {
          body: { ...quoteBody, verify_verbatim: false },
        });
      }
      if (qRes.error || !qRes.data) {
        this.toast.show(
          extractError(
            qRes.error,
            draft.kind === 'critique' ? 'Could not save critique (passage must match source verbatim)' : 'Could not create backing quote',
          ),
          'error',
        );
        return;
      }
      if (draft.kind === 'critique') {
        this.claimDraft.set(null);
        this.toast.show('Critique saved', 'success');
        await this.refreshReaderPanels(String(sel['id']));
        this.panelOpen.set(true);
        this.readerTab.set('claims');
        return;
      }
      const quoteId = String((qRes.data as Record<string, unknown>)['id']);
      if (draft.kind === 'method') {
        const mRes = await this.api.client.POST('/api/methods', { body: { source_id: draft.sourceId, quote_id: quoteId, name: draft.statement.trim() } });
        if (mRes.error) { this.toast.show(extractError(mRes.error, 'Could not save the method'), 'error'); return; }
        this.claimDraft.set(null);
        this.toast.show('Method saved', 'success');
        await this.refreshReaderPanels(String(sel['id']));
        this.panelOpen.set(true);
        this.readerTab.set('claims');
        return;
      }
      if (draft.kind === 'paper_rq') {
        const pRes = await this.api.client.POST('/api/sources/{ref}/paper-questions', {
          params: { path: { ref: draft.sourceId } },
          body: { question: draft.statement.trim(), quote_id: quoteId },
        });
        if (pRes.error) { this.toast.show(extractError(pRes.error, 'Could not save the paper aim'), 'error'); return; }
        this.claimDraft.set(null);
        this.toast.show('Paper aim saved', 'success');
        await this.refreshReaderPanels(String(sel['id']));
        this.panelOpen.set(true);
        this.readerTab.set('claims');
        return;
      }
      const activeIds = new Set(this.activeAims(sel).map((a) => String(a['id'])));
      const validAimIds = draft.kind === 'finding' ? draft.paperRqIds.filter((id) => activeIds.has(id)) : [];
      const iRes = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: draft.kind,
          statement: draft.statement.trim(),
          source_id: draft.sourceId,
          quote_ids: [quoteId],
          paper_rq_ids: validAimIds,
        },
      });
      if (iRes.error) {
        this.toast.show(extractError(iRes.error, 'Could not create claim'), 'error');
        return;
      }
      this.claimDraft.set(null);
      if (unverifiedFallback) {
        this.toast.show(`Created ${draft.kind} (exact verbatim verification failed)`, 'info');
      } else {
        this.toast.show(`Created ${draft.kind} grounded in verbatim quote`, 'success');
      }
      await this.refreshReaderPanels(String(sel['id']));
      this.panelOpen.set(true);
      this.readerTab.set('claims');
    } finally {
      this.savingClaimDraft.set(false);
    }
  }

  // ==================== RIGHT PANEL: CHAT, HIGHLIGHTS, PROFILE, CLAIMS ====================
  openReaderChatTab(sel: Record<string, unknown>): void {
    this.readerTab.set('chat');
    void this.ensureReaderChat(sel);
  }

  toggleReaderHistory(ev: Event): void {
    ev.stopPropagation();
    this.extractOpen.set(false);
    this.moreMenuOpen.set(false);
    this.readerHistoryOpen.update((v) => !v);
    this.confirmDeleteReaderChatId.set('');
  }

  private resetReaderChatState(): void {
    this.readerChats.set([]);
    this.readerChat.set(null);
    this.readerHistoryOpen.set(false);
    this.confirmDeleteReaderChatId.set('');
    this.chatModel.set('');
    this.chatSmallModel.set('');
    this.chatThinking.set('');
    this.chatLinkedRefs.set([]);
    this.chatSearchLibrary.set(false);
    this.chatLibraryCollections.set([]);
    this.chatLibrarySources.set([]);
    this.chatStance.set('discuss');
    this.chatPropose.set(false);
    this.chatFullSource.set(false);
    this.chatIncludeCurrentPage.set(false);
    this.chatContextPages.set([]);
    this.chatIncludeAnnotations.set(true);
    this.chatSelectedAnnotationIds.set(null);
    this.chatSending.set(false);
  }

  private activateReaderChat(ch: Record<string, unknown>): void {
    const prevId = String(this.readerChat()?.['id'] ?? '');
    const nextId = String(ch['id'] ?? '');
    this.readerChat.set(ch);
    this.chatModel.set(String(ch['model'] ?? '').trim());
    this.chatThinking.set(String(ch['thinking'] ?? '').trim());
    if (nextId !== prevId) {
      this.chatStance.set('discuss');
      this.chatPropose.set(false);
      this.chatFullSource.set(false);
    }
    const sc = (ch['scope'] as Record<string, unknown> | undefined) ?? {};
    this.chatSmallModel.set(String(sc['small_model'] ?? '').trim());
    this.chatLinkedRefs.set(Array.isArray(sc['linked_refs']) ? (sc['linked_refs'] as unknown[]).map(String) : []);
    this.chatSearchLibrary.set(Boolean(sc['search_library']));
    this.chatLibraryCollections.set(Array.isArray(sc['collections']) ? (sc['collections'] as unknown[]).map(String) : []);
    this.chatLibrarySources.set(Array.isArray(sc['sources']) ? (sc['sources'] as unknown[]).map(String) : []);
    this.chatIncludeCurrentPage.set(Boolean(sc['include_current_page']));
    this.chatContextPages.set(
      Array.isArray(sc['context_pages'])
        ? (sc['context_pages'] as unknown[]).map(Number).filter((p) => Number.isInteger(p) && p >= 1)
        : [],
    );
    this.chatIncludeAnnotations.set(sc['include_annotations'] !== false);
    this.chatSelectedAnnotationIds.set(null);
  }

  private syncReaderChatInList(updated: Record<string, unknown>, moveToTop = false): void {
    const cid = String(updated['id'] ?? '');
    if (!cid) return;
    this.readerChats.update((list) => {
      const rest = list.filter((c) => String(c['id']) !== cid);
      if (moveToTop || rest.length === list.length) {
        return [updated, ...rest];
      }
      return list.map((c) => (String(c['id']) === cid ? updated : c));
    });
  }

  private clearChatQueryParam(): void {
    if (this.queryParamMap()?.has('chat')) {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { chat: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
  }

  selectReaderChat(ch: Record<string, unknown>): void {
    if (this.chatSending()) return;
    this.readerHistoryOpen.set(false);
    this.confirmDeleteReaderChatId.set('');
    this.activateReaderChat(ch);
    this.clearChatQueryParam();
  }

  async startNewReaderChat(sel: Record<string, unknown>, silent = false): Promise<void> {
    if (this.creatingReaderChat() || this.chatSending()) return;
    const sid = String(sel['id']);
    const seq = ++this.readerChatSeq;
    this.creatingReaderChat.set(true);
    try {
      const created = await this.api.client.POST('/api/chats', {
        body: {
          kind: 'reader',
          title: `Reader: ${String(sel['title'] || sel['slug'] || sid)}`,
          source_id: sid,
          model: this.chatModel() || '',
          thinking: this.chatThinking() || '',
        },
      });
      if (seq !== this.readerChatSeq || this.loadedSourceId !== sid) return;
      if (created.error || !created.data) {
        this.toast.show(extractError(created.error, 'Could not start new chat'), 'error');
        return;
      }
      const ch = created.data as Record<string, unknown>;
      this.syncReaderChatInList(ch, true);
      this.activateReaderChat(ch);
      this.clearChatQueryParam();
      this.readerHistoryOpen.set(false);
      this.confirmDeleteReaderChatId.set('');
      if (!silent) this.toast.show('Started new chat', 'info');
    } catch {
      if (seq === this.readerChatSeq) this.toast.show('Could not start new chat', 'error');
    } finally {
      if (seq === this.readerChatSeq) this.creatingReaderChat.set(false);
    }
  }

  async deleteReaderChat(chatId: string, sel: Record<string, unknown>): Promise<void> {
    if (!chatId || this.chatSending() || this.deletingReaderChatId()) return;
    const sid = String(sel['id']);
    this.deletingReaderChatId.set(chatId);
    try {
      const res = await this.api.client.DELETE('/api/chats/{chat_id}', {
        params: { path: { chat_id: chatId } },
      });
      if (res.error) {
        this.toast.show('Could not delete chat', 'error');
        return;
      }
      this.ws.clearChatQueue(chatId);
      this.ws.setChatDraft(chatId, '');
      this.ws.setChatError(chatId, '');
      if (this.loadedSourceId !== sid) return;
      this.confirmDeleteReaderChatId.set('');
      const remaining = this.readerChats().filter((c) => String(c['id']) !== chatId);
      this.readerChats.set(remaining);
      if (String(this.readerChat()?.['id'] ?? '') === chatId) {
        if (remaining.length > 0) {
          this.activateReaderChat(remaining[0]);
        } else {
          this.readerChat.set(null);
          await this.startNewReaderChat(sel, true);
        }
      }
      this.toast.show('Chat deleted', 'info');
    } catch {
      this.toast.show('Could not delete chat', 'error');
    } finally {
      if (this.deletingReaderChatId() === chatId) this.deletingReaderChatId.set('');
    }
  }

  readerChatLabel(ch: Record<string, unknown>): string {
    const msgs = (ch['messages'] as Record<string, unknown>[] | undefined) ?? [];
    const firstUser = msgs.find((m) => m['role'] === 'user' && String(m['content'] ?? '').trim());
    if (firstUser) {
      return this.truncate(String(firstUser['content']).replace(/\s+/g, ' '), 46);
    }
    const title = String(ch['title'] ?? '').trim();
    if (title && !title.startsWith('Reader:')) return this.truncate(title, 46);
    return 'New chat';
  }

  readerChatMeta(ch: Record<string, unknown>): string {
    const msgs = (ch['messages'] as Record<string, unknown>[] | undefined) ?? [];
    const count = msgs.length;
    const msgLabel = count === 0 ? 'Empty' : `${count} ${count === 1 ? 'msg' : 'msgs'}`;
    const rawDate = String(ch['updated_at'] || ch['created_at'] || '');
    if (!rawDate) return msgLabel;
    const d = new Date(rawDate);
    if (Number.isNaN(d.getTime())) return msgLabel;
    const dt = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    return `${msgLabel} · ${dt}`;
  }

  private ensureReaderChat(sel: Record<string, unknown>, preferredChatId?: string): Promise<void> {
    const sid = String(sel['id']);
    const slug = String(sel['slug'] ?? sid);
    const rawQueryChat = (this.queryParamMap()?.get('chat') ?? '').trim();
    const queryKey = rawQueryChat ? `${slug}:${rawQueryChat}` : '';
    const unconsumedQueryChat = queryKey && queryKey !== this.lastAppliedQueryChatKey ? rawQueryChat : '';
    const wantId = (preferredChatId ?? unconsumedQueryChat).trim();
    const cur = this.readerChat();
    if (cur && String(cur['source_id']) === sid && (!wantId || String(cur['id']) === wantId)) {
      if (wantId && queryKey) {
        this.lastAppliedQueryChatKey = queryKey;
        this.clearChatQueryParam();
      }
      return Promise.resolve();
    }
    const inFlight = this.ensureChatInFlight.get(sid);
    if (inFlight && !wantId) return inFlight;
    const seq = ++this.readerChatSeq;
    let run!: Promise<void>;
    run = (async () => {
      try {
        const list = await this.api.client.GET('/api/chats', {
          params: { query: { kind: 'reader', source_id: sid } },
        });
        if (seq !== this.readerChatSeq || this.loadedSourceId !== sid) return;
        const forSource = ((list.data as Record<string, unknown>[]) ?? []).filter((c) => String(c['source_id']) === sid);
        this.readerChats.set(forSource);
        const preferred = wantId ? forSource.find((c) => String(c['id']) === wantId) : undefined;
        const existing = preferred ?? forSource[0];
        if (existing) {
          this.activateReaderChat(existing);
          if (wantId) {
            if (queryKey) this.lastAppliedQueryChatKey = queryKey;
            this.clearChatQueryParam();
          }
          return;
        }
        const created = await this.api.client.POST('/api/chats', {
          body: { kind: 'reader', title: `Reader: ${String(sel['title'])}`, source_id: sid, model: this.chatModel() || '', thinking: this.chatThinking() || '' },
        });
        if (seq !== this.readerChatSeq || this.loadedSourceId !== sid) return;
        if (created.data) {
          const ch = created.data as Record<string, unknown>;
          this.readerChats.set([ch]);
          this.activateReaderChat(ch);
          if (wantId) {
            if (queryKey) this.lastAppliedQueryChatKey = queryKey;
            this.clearChatQueryParam();
          }
        }
      } finally {
        if (this.ensureChatInFlight.get(sid) === run) this.ensureChatInFlight.delete(sid);
      }
    })();
    this.ensureChatInFlight.set(sid, run);
    return run;
  }

  private applyReaderChatPatch(chatId: string, updated: Record<string, unknown>): void {
    const cur = this.readerChat();
    const isActive = Boolean(cur && String(cur['id']) === chatId);
    const merged = isActive && this.chatSending() && cur
      ? { ...cur, ...updated, messages: cur['messages'] }
      : updated;
    this.syncReaderChatInList(merged);
    if (isActive) {
      this.readerChat.set(merged);
    }
  }

  async onChatModelChange(model: string): Promise<void> {
    const ch = this.readerChat();
    const prev = this.chatModel();
    this.chatModel.set(model);
    if (!ch) return;
    const chatId = String(ch['id']);
    const res = await this.api.client.PATCH('/api/chats/{chat_id}', { params: { path: { chat_id: chatId } }, body: { model } });
    if (res.error) {
      if (String(this.readerChat()?.['id'] ?? '') === chatId) this.chatModel.set(prev);
      this.toast.show(extractError(res.error, 'Could not update chat model'), 'error');
      return;
    }
    if (res.data) this.applyReaderChatPatch(chatId, res.data as Record<string, unknown>);
  }

  async onChatThinkingChange(thinking: string): Promise<void> {
    const ch = this.readerChat();
    const prev = this.chatThinking();
    this.chatThinking.set(thinking);
    if (!ch) return;
    const chatId = String(ch['id']);
    const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
      params: { path: { chat_id: chatId } },
      body: { thinking },
    });
    if (res.error) {
      if (String(this.readerChat()?.['id'] ?? '') === chatId) this.chatThinking.set(prev);
      this.toast.show(extractError(res.error, 'Could not update thinking mode'), 'error');
      return;
    }
    if (res.data) this.applyReaderChatPatch(chatId, res.data as Record<string, unknown>);
  }

  async onChatSearchLibraryChange(enabled: boolean): Promise<void> {
    const ch = this.readerChat();
    const prev = this.chatSearchLibrary();
    this.chatSearchLibrary.set(enabled);
    if (!ch) return;
    const chatId = String(ch['id']);
    const curScope = (ch['scope'] as Record<string, unknown> | undefined) ?? {};
    const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
      params: { path: { chat_id: chatId } },
      body: { scope: { ...curScope, search_library: enabled } },
    });
    if (res.error) {
      if (String(this.readerChat()?.['id'] ?? '') === chatId) this.chatSearchLibrary.set(prev);
      this.toast.show(extractError(res.error, 'Could not update library search setting'), 'error');
      return;
    }
    if (res.data) this.applyReaderChatPatch(chatId, res.data as Record<string, unknown>);
  }

  async onChatLibraryScopeChange(sel: { collections: string[]; sources: string[] }): Promise<void> {
    const ch = this.readerChat();
    const prevCols = this.chatLibraryCollections();
    const prevSrcs = this.chatLibrarySources();
    this.chatLibraryCollections.set(sel.collections);
    this.chatLibrarySources.set(sel.sources);
    if (!ch) return;
    const chatId = String(ch['id']);
    const curScope = (ch['scope'] as Record<string, unknown> | undefined) ?? {};
    const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
      params: { path: { chat_id: chatId } },
      body: { scope: { ...curScope, search_library: this.chatSearchLibrary(), collections: sel.collections, sources: sel.sources } },
    });
    if (res.error) {
      if (String(this.readerChat()?.['id'] ?? '') === chatId) {
        this.chatLibraryCollections.set(prevCols);
        this.chatLibrarySources.set(prevSrcs);
      }
      this.toast.show(extractError(res.error, 'Could not update library scope'), 'error');
      return;
    }
    if (res.data) this.applyReaderChatPatch(chatId, res.data as Record<string, unknown>);
  }

  async onChatLinkedRefsChange(refs: string[]): Promise<void> {
    const ch = this.readerChat();
    const prev = this.chatLinkedRefs();
    this.chatLinkedRefs.set(refs);
    if (!ch) return;
    const chatId = String(ch['id']);
    const curScope = (ch['scope'] as Record<string, unknown> | undefined) ?? {};
    const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
      params: { path: { chat_id: chatId } },
      body: { scope: { ...curScope, linked_refs: refs } },
    });
    if (res.error) {
      if (String(this.readerChat()?.['id'] ?? '') === chatId) this.chatLinkedRefs.set(prev);
      this.toast.show(extractError(res.error, 'Could not update linked references'), 'error');
      return;
    }
    if (res.data) this.applyReaderChatPatch(chatId, res.data as Record<string, unknown>);
  }

  private buildReaderChatScope(base: Record<string, unknown>): Record<string, unknown> {
    const next: Record<string, unknown> = {
      ...base,
      search_library: this.chatSearchLibrary(),
      collections: this.chatLibraryCollections(),
      sources: this.chatLibrarySources(),
      linked_refs: this.chatLinkedRefs(),
      include_current_page: this.chatIncludeCurrentPage(),
      context_pages: this.chatContextPages(),
      include_annotations: this.chatIncludeAnnotations(),
    };
    const sm = this.chatSmallModel().trim();
    if (sm) next['small_model'] = sm;
    else delete next['small_model'];
    return next;
  }

  async onChatSmallModelChange(model: string): Promise<void> {
    const ch = this.readerChat();
    const prev = this.chatSmallModel();
    const next = model.trim();
    this.chatSmallModel.set(next);
    if (!ch) return;
    const chatId = String(ch['id']);
    const prevScope = (ch['scope'] as Record<string, unknown> | undefined) ?? {};
    const nextScope = this.buildReaderChatScope(prevScope);
    this.readerChat.set({ ...ch, scope: nextScope });
    try {
      const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
        params: { path: { chat_id: chatId } },
        body: { scope: nextScope },
      });
      if (res.error) {
        if (String(this.readerChat()?.['id'] ?? '') === chatId) {
          this.chatSmallModel.set(prev);
          this.readerChat.set(ch);
        }
        this.toast.show(extractError(res.error, 'Could not save secondary model'), 'error');
        return;
      }
      if (res.data) {
        this.applyReaderChatPatch(chatId, res.data as Record<string, unknown>);
      }
    } catch {
      if (String(this.readerChat()?.['id'] ?? '') === chatId) {
        this.chatSmallModel.set(prev);
        this.readerChat.set(ch);
      }
      this.toast.show('Could not save secondary model — network error', 'error');
    }
  }

  private async patchReaderChatScope(): Promise<void> {
    const ch = this.readerChat();
    if (!ch) return;
    const chatId = String(ch['id']);
    const curScope = (ch['scope'] as Record<string, unknown> | undefined) ?? {};
    const nextScope = this.buildReaderChatScope(curScope);
    // Optimistically update local scope so rapid consecutive toggles never overwrite each other.
    this.readerChat.set({ ...ch, scope: nextScope });
    try {
      const res = await this.api.client.PATCH('/api/chats/{chat_id}', {
        params: { path: { chat_id: chatId } },
        body: { scope: nextScope },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not save chat context'), 'error');
        return;
      }
      if (res.data) {
        this.applyReaderChatPatch(chatId, res.data as Record<string, unknown>);
      }
    } catch {
      this.toast.show('Could not save chat context — network error', 'error');
    }
  }

  onChatIncludeCurrentPageChange(enabled: boolean): void {
    this.chatIncludeCurrentPage.set(enabled);
    void this.patchReaderChatScope();
  }

  onChatContextPagesChange(pages: number[]): void {
    this.chatContextPages.set(pages);
    void this.patchReaderChatScope();
  }

  onChatIncludeAnnotationsChange(enabled: boolean): void {
    this.chatIncludeAnnotations.set(enabled);
    void this.patchReaderChatScope();
  }

  onReaderChatUpdated(updated: Record<string, unknown>): void {
    const cid = String(updated['id'] ?? '');
    if (!cid) return;
    this.syncReaderChatInList(updated);
    if (String(this.readerChat()?.['id'] ?? '') === cid) {
      this.readerChat.set(updated);
    }
  }

  async onViewerAddPageToChat(ev: { sourceId: string; page: number | null }, sel: Record<string, unknown>): Promise<void> {
    const sid = String(sel['id'] ?? '');
    this.panelOpen.set(true);
    this.readerTab.set('chat');
    await this.ensureReaderChat(sel);
    if (this.loadedSourceId !== sid) return;
    if (ev.page !== null && ev.page >= 1) {
      const cur = this.chatContextPages();
      if (!cur.includes(ev.page)) {
        if (cur.length >= 12) {
          this.toast.show('Up to 12 whole pages can be pinned at once — remove one first.', 'info');
          return;
        }
        const next = [...cur, ev.page].sort((a, b) => a - b);
        this.onChatContextPagesChange(next);
        this.toast.show(`Added ${formatPageRef(sel, ev.page)} to chat context`, 'info');
      } else {
        this.toast.show(`${formatPageRef(sel, ev.page)} is already in chat context`, 'info');
      }
    } else {
      this.onChatIncludeCurrentPageChange(true);
      this.toast.show('Document text added to chat context', 'info');
    }
  }

  async sendReaderTurn(ev: ChatSendEvent, sel: Record<string, unknown>): Promise<void> {
    const ch = this.readerChat();
    if (!ch || this.chatSending()) return;
    const chatId = String(ch['id']);
    const seq = ++this.readerTurnSeq;
    const prevMessages = (ch['messages'] as Record<string, unknown>[] | undefined) ?? [];
    const selPassage = (ev.selection !== undefined ? ev.selection : this.pendingSelectionText()).trim();
    if (ev.selection === undefined && selPassage) this.pendingSelectionText.set('');
    const contentWithPassage = selPassage
      ? `> ${selPassage.replace(/\r?\n/g, '\n> ')}\n\n${ev.content}`
      : ev.content;
    const effLinked = ev.searchLibrary
      ? ev.linkedRefs
      : ev.linkedRefs.filter((r) => /^viz:/i.test(r));
    this.readerChat.set({ ...ch, messages: [...prevMessages, { role: 'user', content: contentWithPassage, stance: ev.stance || 'discuss' }] });
    this.chatSending.set(true);
    try {
      const res = await this.api.client.POST('/api/chats/{chat_id}/turn', {
        params: { path: { chat_id: chatId } },
        body: {
          content: contentWithPassage,
          propose: ev.propose,
          model: ev.model || null,
          small_model: ev.smallModel ?? '',
          thinking: ev.thinking,
          linked_refs: effLinked.length > 0 ? effLinked : null,
          stance: ev.stance || 'discuss',
          full_source: ev.fullSource,
          search_library: ev.searchLibrary,
          library_collections: ev.libraryCollections,
          library_sources: ev.librarySources,
          note_slug: null,
          reader_context: {
            page: Number(sel['pages'] ?? 0) > 0 ? this.page() : null,
            section: '',
            selection: selPassage,
            include_current_page: ev.includeCurrentPage,
            pages: ev.contextPages,
            include_annotations: ev.includeAnnotations,
            annotation_ids: ev.selectedAnnotationIds,
          },
        },
      });
      const stillActive = seq === this.readerTurnSeq && String(this.readerChat()?.['id'] ?? '') === chatId;
      if (res.error) {
        if (stillActive) this.readerChat.set(ch);
        if (this.ws.queuedChatMessages(chatId).length > 0) this.ws.setChatQueuePaused(chatId, true);
        const errMsg = extractError(res.error, 'Chat turn failed');
        this.ws.setChatError(chatId, errMsg);
        this.toast.show(errMsg, 'error');
        return;
      }
      if (res.data && this.loadedSourceId === String(ch['source_id'] ?? '')) {
        const updated = res.data as Record<string, unknown>;
        this.syncReaderChatInList(updated, true);
        if (stillActive) {
          this.readerChat.set(updated);
        }
      }
    } catch {
      if (seq === this.readerTurnSeq && String(this.readerChat()?.['id'] ?? '') === chatId) {
        this.readerChat.set(ch);
      }
      if (this.ws.queuedChatMessages(chatId).length > 0) this.ws.setChatQueuePaused(chatId, true);
      this.ws.setChatError(chatId, 'Chat turn failed — network error');
      this.toast.show('Chat turn failed — network error', 'error');
    } finally {
      this.ws.markChatInactive(chatId);
      if (seq === this.readerTurnSeq) this.chatSending.set(false);
    }
  }

  async stopReaderChat(): Promise<void> {
    const ch = this.readerChat();
    if (!ch) return;
    try {
      await this.api.client.POST('/api/chats/{chat_id}/stop', { params: { path: { chat_id: String(ch['id']) } } });
    } catch {
      this.toast.show('Could not stop chat', 'error');
    }
  }

  async appendTextToNote(text: string, sel: Record<string, unknown>): Promise<void> {
    const slug = `notes-${String(sel['slug'])}`;
    const createTitle = `Notes: ${String(sel['title'])}`;
    const res = await this.api.client.POST('/api/notes/{ref}/append', { params: { path: { ref: slug } }, body: { text, create_title: createTitle } });
    if (res.error) {
      this.toast.show('Could not append to note', 'error');
      return;
    }
    await this.refreshReaderPanels(String(sel['id']));
    this.toast.show(`Appended to note "${slug}"`, 'success');
  }

  jumpToAnnotation(ann: Record<string, unknown>): void {
    const target = buildAnnotationJumpTarget(ann, ++this.jumpSeq);
    if (target) this.viewerJump.set(target);
  }

  jumpToFigure(fig: Record<string, unknown>): void {
    const pg = Number(fig['page'] ?? 0);
    if (Number.isFinite(pg) && pg >= 1) {
      const rects = Array.isArray(fig['rects']) ? (fig['rects'] as number[][]).filter((r) => Array.isArray(r) && r.length >= 4) : [];
      const quote = String(fig['label'] || fig['caption'] || '');
      this.viewerJump.set({
        page: Math.floor(pg),
        rects: rects.length > 0 ? rects : undefined,
        quote: quote || undefined,
        seq: ++this.jumpSeq,
      });
    }
  }

  jumpToQuote(sel: Record<string, unknown>, q: Record<string, unknown>): void {
    const line = Number((q['lines'] as number[] | null)?.[0] ?? 0);
    const page = Number(q['page'] ?? 0);
    const rects = Array.isArray(q['rects']) ? (q['rects'] as number[][]).filter((r) => Array.isArray(r) && r.length >= 4) : [];
    if (line) {
      this.viewerJump.set({ line, quote: String(q['text'] ?? ''), seq: ++this.jumpSeq });
    } else if (page) {
      this.viewerJump.set({
        page,
        rects: rects.length > 0 ? rects : undefined,
        quote: String(q['text'] ?? ''),
        seq: ++this.jumpSeq,
      });
    } else {
      this.openQuoteCite(sel, q);
    }
  }

  quoteLocLabel(q: Record<string, unknown>): string {
    const lines = q['lines'] as number[] | null | undefined;
    if (Array.isArray(lines) && lines.length > 0) {
      return lines.length > 1 && lines[1] !== lines[0] ? `l. ${lines[0]}–${lines[1]}` : `l. ${lines[0]}`;
    }
    if (q['page']) return formatPageRef(this.selected(), Number(q['page']));
    if (q['locator']) return String(q['locator']);
    return '';
  }

  profileFieldQuote(sel: Record<string, unknown>, field: string): Record<string, unknown> | null {
    const pf = this.profileField(sel, field);
    if (!pf) return null;
    const qid = String(pf['quote_id'] ?? '').trim();
    if (qid) {
      const hit = this.sourceQuotes().find((q) => String(q['id']) === qid);
      if (hit) return hit;
    }
    if (pf['quote_text']) {
      return {
        text: pf['quote_text'],
        page: pf['quote_page'] ?? null,
        lines: pf['quote_lines'] ?? null,
      };
    }
    return null;
  }

  openQuoteCite(sel: Record<string, unknown>, q: Record<string, unknown>): void {
    this.citeModal.openSource(String(sel['id']), { page: q['page'] ? Number(q['page']) : undefined, quote: String(q['text'] ?? '') });
  }

  studyOf(sel: Record<string, unknown>): Record<string, unknown> | null {
    return this.allStudies().find((st) => st['id'] === sel['study_id']) ?? null;
  }

  studyProfile(st: Record<string, unknown>): Record<string, string> { return (st['profile'] as Record<string, string> | undefined) ?? {}; }

  startEditStudy(st: Record<string, unknown>): void {
    this.studyDraft = { ...this.studyProfile(st) };
    this.editingStudy.set(String(st['id']));
  }

  async saveStudy(st: Record<string, unknown>): Promise<void> {
    const profile = Object.fromEntries(Object.entries(this.studyDraft).filter(([, v]) => v.trim()));
    const res = await this.api.client.PUT('/api/studies/{study}', { params: { path: { study: String(st['id']) } }, body: { profile } });
    if (res.error) { this.toast.show('Could not save the study', 'error'); return; }
    this.editingStudy.set('');
    this.toast.show('Study saved', 'success');
    await this.loadLibrary(false);
  }

  profileField(sel: Record<string, unknown>, field: string): Record<string, unknown> | null {
    return ((sel['profile'] as Record<string, Record<string, unknown>> | undefined) ?? {})[field] ?? null;
  }

  startEditProfile(sel: Record<string, unknown>, field: string): void {
    this.editingProfileField.set(field);
    this.editingProfileVal = String(this.profileField(sel, field)?.['value'] ?? '');
    this.rejectingProfileField.set('');
  }

  async saveProfileField(sel: Record<string, unknown>, field: string): Promise<void> {
    const res = await this.api.client.PUT('/api/sources/{ref}/profile/{field}', { params: { path: { ref: String(sel['id']), field } }, body: { value: this.editingProfileVal.trim() } });
    if (res.error) { this.toast.show('Save failed', 'error'); return; }
    this.editingProfileField.set('');
    this.toast.show('Profile field saved', 'success');
    await this.refreshReaderPanels(String(sel['id']));
  }

  async approveProfileField(sel: Record<string, unknown>, field: string): Promise<void> {
    const res = await this.api.client.POST('/api/sources/{ref}/profile/{field}/check', { params: { path: { ref: String(sel['id']), field } }, body: { verdict: 'accept', note: '' } });
    if (res.error) { this.toast.show('Approve failed', 'error'); return; }
    this.toast.show('Profile field approved', 'success');
    await this.refreshReaderPanels(String(sel['id']));
  }

  startRejectProfile(field: string): void { this.rejectingProfileField.set(field); this.rejectProfileReason = ''; this.editingProfileField.set(''); }

  async confirmRejectProfile(sel: Record<string, unknown>, field: string): Promise<void> {
    const note = this.rejectProfileReason.trim();
    if (!note) return;
    const res = await this.api.client.POST('/api/sources/{ref}/profile/{field}/check', { params: { path: { ref: String(sel['id']), field } }, body: { verdict: 'reject', note } });
    if (res.error) { this.toast.show('Reject failed', 'error'); return; }
    this.rejectingProfileField.set('');
    this.rejectProfileReason = '';
    this.toast.show('Profile field rejected', 'info');
    await this.refreshReaderPanels(String(sel['id']));
  }

  paperQuestions(sel: Record<string, unknown>): Record<string, unknown>[] { return (sel['paper_questions'] as Record<string, unknown>[] | undefined) ?? []; }
  activeAims(sel: Record<string, unknown>): Record<string, unknown>[] {
    return this.paperQuestions(sel).filter((q) => q['check_state'] !== 'rejected');
  }
  unlinkedAims(sel: Record<string, unknown>, item: Record<string, unknown>): Record<string, unknown>[] {
    const linked = new Set(this.paperQuestions(item).map((q) => q['id']));
    return this.activeAims(sel).filter((q) => !linked.has(q['id']));
  }

  openAddPaperAim(): void {
    this.addingAim.set(true);
    queueMicrotask(() => {
      this.aimsSection()?.nativeElement.scrollIntoView({ block: 'nearest' });
      this.newAimInput()?.nativeElement.focus();
    });
  }

  async addPaperAim(sel: Record<string, unknown>): Promise<void> {
    const q = this.newAimText.trim();
    if (!q || this.savingAim()) return;
    this.savingAim.set(true);
    try {
      const res = await this.api.client.POST('/api/sources/{ref}/paper-questions', {
        params: { path: { ref: String(sel['id']) } },
        body: { question: q, quote_id: null },
      });
      if (res.error) { this.toast.show(extractError(res.error, 'Could not add paper aim'), 'error'); return; }
      this.newAimText = '';
      this.addingAim.set(false);
      this.toast.show('Paper aim added', 'success');
      await this.refreshReaderPanels(String(sel['id']));
    } finally {
      this.savingAim.set(false);
    }
  }

  async setAimLinks(sel: Record<string, unknown>, item: Record<string, unknown>, aimId: string, linked: boolean): Promise<void> {
    if (!aimId) return;
    const ids = this.paperQuestions(item).map((q) => String(q['id'])).filter((id) => id !== aimId);
    const res = await this.api.client.PUT('/api/knowledge/items/{item_id}/paper-questions', { params: { path: { item_id: String(item['id']) } }, body: { paper_rq_ids: linked ? [...ids, aimId] : ids } });
    if (res.error) { this.toast.show('Could not change the link', 'error'); return; }
    await this.refreshReaderPanels(String(sel['id']));
  }

  async checkAim(sel: Record<string, unknown>, aimId: string, verdict: 'accept' | 'reject'): Promise<void> {
    const note = verdict === 'reject' ? this.rejectAimReason.trim() : '';
    if (verdict === 'reject' && !note) return;
    const res = await this.api.client.POST('/api/sources/{ref}/paper-questions/{paper_rq_id}/check', { params: { path: { ref: String(sel['id']), paper_rq_id: aimId } }, body: { verdict, note } });
    if (res.error) { this.toast.show('Could not save the check', 'error'); return; }
    this.rejectingAimId.set('');
    await this.refreshReaderPanels(String(sel['id']));
  }

  async checkCoverage(sel: Record<string, unknown>, rqId: string, verdict: 'accept' | 'reject'): Promise<void> {
    const note = verdict === 'reject' ? this.rejectCoverageReason.trim() : '';
    if (verdict === 'reject' && !note) return;
    const res = await this.api.client.POST('/api/sources/{ref}/rq-coverage/{rq_id}/check', { params: { path: { ref: String(sel['id']), rq_id: rqId } }, body: { verdict, note } });
    if (res.error) { this.toast.show('Could not save the check', 'error'); return; }
    this.rejectingCoverage.set('');
    await this.refreshReaderPanels(String(sel['id']));
  }

  async refineFigureInReaderChat(slug: string, sel: Record<string, unknown>): Promise<void> {
    const ref = `viz:${slug}`;
    this.readerTab.set('chat');
    await this.ensureReaderChat(sel);
    const cur = this.chatLinkedRefs();
    if (!cur.includes(ref)) {
      await this.onChatLinkedRefsChange([...cur, ref]);
    }
    this.toast.show(`Linked ${ref} to Reader chat`, 'info');
  }

  summaries(sel: Record<string, unknown>): Record<string, unknown>[] { return (sel['summaries'] as Record<string, unknown>[] | undefined) ?? []; }
  rqCoverage(sel: Record<string, unknown>): Record<string, unknown>[] { return (sel['rq_coverage'] as Record<string, unknown>[] | undefined) ?? []; }
  claimFirstQuote(item: Record<string, unknown>): Record<string, unknown> | null { return ((item['quotes'] as Record<string, unknown>[] | undefined) ?? [])[0] ?? null; }

  openObjections(item: Record<string, unknown>): Record<string, unknown>[] { return ((item['objections'] as Record<string, unknown>[] | undefined) ?? []).filter((o) => !o['settled']); }

  async approveClaim(item: Record<string, unknown>): Promise<void> {
    const res = await this.api.client.POST('/api/knowledge/items/{item_id}/check', { params: { path: { item_id: String(item['id']) } }, body: { verdict: 'accept', note: '', settle_objections: this.openObjections(item).length > 0 } });
    if (res.error) { this.toast.show(extractError(res.error, 'Approve failed'), 'error'); return; }
    this.toast.show('Claim approved', 'success');
    const sel = this.selected();
    if (sel) await this.refreshReaderPanels(String(sel['id']));
  }

  passagesOf(method: Record<string, unknown>): Record<string, unknown>[] { return (method['passages'] as Record<string, unknown>[] | undefined) ?? []; }
  critiquesOf(item: Record<string, unknown>): Record<string, unknown>[] { return (item['critiques'] as Record<string, unknown>[] | undefined) ?? []; }

  uncheckedClaimIds(): string[] {
    return this.sourceClaims().filter((c) => !c['retracted'] && !['checked', 'rejected'].includes(String(c['effective_check_state']))).map((c) => String(c['id']));
  }

  startRejectClaim(itemId: string): void { this.rejectingClaimId.set(itemId); this.rejectClaimReason = ''; }

  async confirmRejectClaim(itemId: string): Promise<void> {
    const note = this.rejectClaimReason.trim();
    if (!note) return;
    const res = await this.api.client.POST('/api/knowledge/items/{item_id}/check', { params: { path: { item_id: itemId } }, body: { verdict: 'reject', note } });
    if (res.error) { this.toast.show('Reject failed', 'error'); return; }
    this.rejectingClaimId.set('');
    this.rejectClaimReason = '';
    this.toast.show('Claim rejected', 'info');
    const sel = this.selected();
    if (sel) await this.refreshReaderPanels(String(sel['id']));
  }

  async runSourceVerify(sel: Record<string, unknown>, blind: boolean): Promise<void> {
    const res = await this.api.client.POST('/api/jobs', { body: { cmd: 'verify', text: blind ? `--blind ${String(sel['slug'])}` : String(sel['slug']) } });
    if (res.error) { this.toast.show('Could not start /verify', 'error'); return; }
    this.toast.show(blind ? 'Started blind audit' : 'Started verification', 'success');
  }

  // ==================== IN-READER CODING ====================
  onViewerCode(ev: SourceSelectionEvent, sel: Record<string, unknown>): void {
    const cbs = this.codebooks();
    let defaultSlug = '';
    try {
      const stored = localStorage.getItem(LAST_CB_STORAGE_KEY) ?? '';
      if (stored && cbs.some((c) => String(c['slug']) === stored)) defaultSlug = stored;
    } catch {
      // Ignore storage errors
    }
    if (!defaultSlug && cbs.length > 0) defaultSlug = String(cbs[0]['slug']);
    const lines = ev.line ? [ev.line, ev.endLine && ev.endLine >= ev.line ? ev.endLine : ev.line] : null;
    this.claimDraft.set(null);
    this.claimDiscardConfirm.set(false);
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
    queueMicrotask(() => this.codeFilterInput()?.nativeElement.focus());
  }

  private async loadDraftCodebook(slug: string): Promise<void> {
    const seq = ++this.draftCodebookSeq;
    const res = await this.api.client.GET('/api/codebooks/{ref}', { params: { path: { ref: slug } } });
    if (seq !== this.draftCodebookSeq) return;
    const curDraft = this.codeDraft();
    if (!curDraft || curDraft.codebookSlug !== slug) return;
    if (res.data) {
      const cb = res.data as Record<string, unknown>;
      this.draftCodebookDetail.set(cb);
      const leaves = ((cb['nodes'] as Record<string, unknown>[] | undefined) ?? []).filter(
        (n) => Boolean(n['is_leaf']) && String(n['check_state'] ?? '') !== 'rejected',
      );
      let preferredId = '';
      try {
        const lastCode = localStorage.getItem(`${LAST_CODE_STORAGE_PREFIX}${slug}`) ?? '';
        if (lastCode && leaves.some((n) => String(n['id']) === lastCode)) preferredId = lastCode;
      } catch {
        // Ignore storage errors
      }
      if (!preferredId && leaves.length > 0) preferredId = String(leaves[0]['id']);
      this.codeDraft.update((d) => {
        if (!d || d.codebookSlug !== slug) return d;
        return { ...d, codeId: preferredId, mode: leaves.length > 0 ? d.mode : 'new' };
      });
      queueMicrotask(() => this.codeFilterInput()?.nativeElement.focus());
    }
  }

  onCodeDraftCodebookChange(slug: string): void {
    try { localStorage.setItem(LAST_CB_STORAGE_KEY, slug); } catch { /* ignore */ }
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
    this.savingCodeDraft.set(true);
    try {
      try {
        localStorage.setItem(LAST_CB_STORAGE_KEY, d.codebookSlug);
        if (d.mode === 'existing' && d.codeId) {
          localStorage.setItem(`${LAST_CODE_STORAGE_PREFIX}${d.codebookSlug}`, d.codeId);
        }
      } catch { /* ignore */ }
      const newPath = d.mode === 'new' ? [d.tier1, d.tier2, d.tier3].map((s) => s.trim()).filter(Boolean) : undefined;
      const res = await this.api.client.POST('/api/codebooks/{ref}/assignments', {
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
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not assign code'), 'error');
        return;
      }
      this.codeFilter.set('');
      this.codeDraft.set(null);
      this.panelOpen.set(true);
      this.readerTab.set('codes');
      await this.refreshReaderPanels(String(sel['id']));
      this.toast.show('Passage coded', 'success');
    } finally {
      this.savingCodeDraft.set(false);
    }
  }

  jumpToCodeAssignment(ca: Record<string, unknown>): void {
    const lines = ca['lines'] as number[] | null | undefined;
    const rects = Array.isArray(ca['rects']) ? (ca['rects'] as number[][]).filter((r) => Array.isArray(r) && r.length >= 4) : [];
    const quote = String(ca['quote_text'] ?? '');
    if (Array.isArray(lines) && lines.length > 0) {
      this.viewerJump.set({ line: Number(lines[0]), quote: quote || undefined, seq: ++this.jumpSeq });
    } else if (ca['page']) {
      this.viewerJump.set({
        page: Number(ca['page']),
        rects: rects.length > 0 ? rects : undefined,
        quote: quote || undefined,
        seq: ++this.jumpSeq,
      });
    }
  }

  formatCodeLoc(ca: Record<string, unknown>): string {
    const lines = ca['lines'] as number[] | null | undefined;
    if (Array.isArray(lines) && lines.length > 0) {
      return lines.length > 1 && lines[0] !== lines[lines.length - 1] ? `l. ${lines[0]}–${lines[lines.length - 1]}` : `l. ${lines[0]}`;
    }
    const ltype = String(ca['locator_type'] ?? 'page');
    if (ca['page'] && ltype === 'page') return formatPageRef(this.selected(), Number(ca['page']));
    if (ca['locator']) return String(ca['locator']);
    if (ca['page']) return formatPageRef(this.selected(), Number(ca['page']));
    return 'passage';
  }

  async checkReaderCode(ca: Record<string, unknown>, verdict: 'accept' | 'reject', sel: Record<string, unknown>): Promise<void> {
    const res = await this.api.client.POST('/api/codebooks/{ref}/assignments/check', {
      params: { path: { ref: String(ca['codebook_id']) } },
      body: { items: [{ code_id: String(ca['code_id']), quote_id: String(ca['quote_id']) }], verdict, note: '' },
    });
    if (res.error) { this.toast.show('Action failed', 'error'); return; }
    await this.refreshReaderPanels(String(sel['id']));
    this.toast.show(verdict === 'accept' ? 'Coding approved' : 'Coding rejected', 'success');
  }

  async unassignReaderCode(ca: Record<string, unknown>, sel: Record<string, unknown>): Promise<void> {
    const res = await this.api.client.DELETE('/api/codebooks/{ref}/assignments', {
      params: {
        path: { ref: String(ca['codebook_id']) },
        query: { code_id: String(ca['code_id']), quote_id: String(ca['quote_id']) },
      },
    });
    this.confirmUnassignCodeKey.set('');
    if (res.error) { this.toast.show(extractError(res.error, 'Could not unassign'), 'error'); return; }
    await this.refreshReaderPanels(String(sel['id']));
    this.toast.show('Unassigned code', 'info');
  }

  async runSourceAiCode(sel: Record<string, unknown>): Promise<void> {
    const cb = this.readerAiCodebook();
    if (!cb) return;
    const chosenModel = this.readerAiModel().trim();
    const res = await this.api.client.POST('/api/jobs', {
      body: {
        cmd: 'code',
        text: `${cb} --mode ${this.readerAiMode()} --source ${String(sel['slug'])}`,
        model: chosenModel || null,
      },
    });
    if (res.error) { this.toast.show('Could not start /code', 'error'); return; }
    this.toast.show(
      `Started /code (${this.readerAiMode()}) on ${String(sel['slug'])}${chosenModel ? ` (${chosenModel})` : ''}`,
      'success',
    );
  }

  describePageNumbering(sel: Record<string, unknown>): string {
    return describePageNumbering(sel);
  }

  hasPdfPageLabels(sel: Record<string, unknown>): boolean {
    return sourcePdfPageLabels(sel).length > 0;
  }

  formatRefPage(sel: Record<string, unknown>, pg: number): string {
    return formatPageRef(sel, pg);
  }

  setMetaPageAnchor(pdfPage: number, refPage: number): void {
    this.metaPageOffsetActive = true;
    this.metaPdfAnchor = Math.max(1, Math.floor(Number(pdfPage) || 1));
    this.metaRefAnchor = Math.max(1, Math.floor(Number(refPage) || 1));
  }

  clearMetaPageAnchor(): void {
    this.metaPageOffsetActive = false;
    this.metaPdfAnchor = 1;
    this.metaRefAnchor = 1;
  }

  sourceFigures(sel: Record<string, unknown>): Record<string, unknown>[] { return (sel['figures'] as Record<string, unknown>[] | undefined) ?? []; }
  sourceAuthors(src: Record<string, unknown>): string[] { return ((src['authors'] as unknown[] | undefined) ?? []).map((a) => String(a)).filter(Boolean); }
  sourceCollections(src: Record<string, unknown>): string[] { return ((src['collections'] as unknown[] | undefined) ?? []).map((c) => String(c)).filter(Boolean); }

  sourceMetaLine(src: Record<string, unknown>): string {
    const parts: string[] = [];
    const authors = this.sourceAuthors(src);
    if (authors.length > 0) parts.push(authors.length > 2 ? `${authors[0]} et al.` : authors.join(', '));
    if (src['year']) parts.push(String(src['year']));
    if (src['venue']) parts.push(String(src['venue']));
    const pages = Number(src['pages'] ?? 0);
    if (pages > 0) parts.push(`${pages} pp.`);
    else if (src['kind']) parts.push(String(src['kind']));
    return parts.join(' · ') || String(src['kind'] ?? 'source');
  }

  sourceShortSub(src: Record<string, unknown>): string {
    const parts: string[] = [];
    const authors = this.sourceAuthors(src);
    if (authors.length > 0) parts.push(authors.length > 1 ? `${authors[0]} et al.` : authors[0]);
    if (src['year']) parts.push(String(src['year']));
    parts.push(String(src['slug'] ?? ''));
    return parts.filter(Boolean).join(' · ');
  }

  truncate(s: string, max: number): string { const t = s.trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; }
}

import { Component, ElementRef, inject, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { FileDropDirective } from '../../shared/file-drop.directive';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { READER_SHELL_STYLES } from '../../shared/reader-shell.styles';
import { SourceMetaFilterPanelComponent } from '../../shared/source-meta-filter-panel.component';
import { PapersDeleteModalComponent } from './papers-delete-modal.component';
import { PapersInboxCardComponent } from './papers-inbox-card.component';
import { PapersStore } from './papers.store';

@Component({
  selector: 'lk-papers-library',
  standalone: true,
  imports: [
    FormsModule,
    RouterLink,
    FileDropDirective,
    OwnerBadgeComponent,
    ExportMenuComponent,
    SourceMetaFilterPanelComponent,
    PapersInboxCardComponent,
    PapersDeleteModalComponent,
  ],
  template: `
    <div
      class="page-wrap"
      lkFileDrop
      [disabled]="store.uploading()"
      (dragOverChange)="store.dragOver.set($event)"
      (filesDropped)="store.uploadFiles($event)"
    >
      <header class="lib-head row between">
        <div>
          <h1>Sources</h1>
          <p class="muted lib-sub">
            @if (store.hasAnyFilter()) {
              Showing {{ store.filteredSources().length }} of {{ store.sources().length }} {{ store.sources().length === 1 ? 'source' : 'sources' }}
            } @else {
              {{ store.sources().length }} {{ store.sources().length === 1 ? 'source' : 'sources' }}
            }
            @if (store.inbox().length > 0) {
              · {{ store.inbox().length }} waiting in Inbox
            }
            @if (store.hasAnyFilter()) {
              · <button type="button" class="link-btn" (click)="store.clearEverythingFilters()">Clear filters</button>
            }
          </p>
        </div>
        @if (store.sources().length > 0) {
          <a class="btn sm" routerLink="/reading-list">What to read next</a>
        }
      </header>

      <section class="card upload-strip" [class.drag-over]="store.dragOver()">
        <div class="row between upload-main">
          <div class="row grow upload-lead">
            <label class="btn sm file-pick-btn" [class.disabled]="store.uploading()">
              Choose files
              <input
                type="file"
                multiple
                accept=".pdf,.txt,.md"
                class="sr-only"
                [disabled]="store.uploading()"
                (change)="store.onFileSelect($event)"
              />
            </label>
            @if (store.uploading()) {
              <span class="row upload-busy">
                <span class="spinner" aria-hidden="true"></span>
                <span>{{ store.uploadStatus() || 'Uploading & extracting…' }}</span>
              </span>
            } @else {
              <span class="muted drop-hint">Drop .pdf, .txt, or .md files anywhere on this page</span>
            }
          </div>

          <div class="row upload-opts">
            <select
              class="opt-select"
              [value]="store.uploadKind()"
              aria-label="Upload kind"
              (change)="store.uploadKind.set($any($event.target).value)"
            >
              <option value="paper">Paper</option>
              <option value="transcript">Transcript</option>
            </select>
            @if (store.uploadKind() === 'transcript') {
              <input
                type="text"
                [(ngModel)]="store.uploadStudyText"
                name="uploadStudy"
                class="col-input"
                list="studies-datalist"
                placeholder="Study (optional)"
                aria-label="Interview study"
              />
              <datalist id="studies-datalist">
                @for (st of store.allStudies(); track String(st['id'])) {
                  <option [value]="String(st['name'])"></option>
                }
              </datalist>
            }
            <label class="check-inline">
              <input
                type="checkbox"
                [checked]="store.stageToInbox()"
                (change)="store.onStageToggle($any($event.target).checked)"
              />
              <span>Auto-name via Inbox</span>
            </label>
            <input
              type="text"
              [(ngModel)]="store.uploadCollectionsText"
              name="uploadCols"
              class="col-input"
              list="upload-collections-datalist"
              placeholder="Collections (optional)"
              aria-label="Upload collections"
            />
            <datalist id="upload-collections-datalist">
              @for (c of store.allCollections(); track String(c['id'])) {
                <option [value]="String(c['path'] || c['name'])"></option>
              }
            </datalist>
          </div>
        </div>
      </section>

      @if (store.uploadSummary(); as us) {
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
                  @if (us.autoNamingRunning && store.autoNamingActive()) {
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
                    <button type="button" class="link-btn" (click)="store.openPaper(w.slug!)">Open →</button>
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
                        <button type="button" class="link-btn" (click)="store.openPaper(f.duplicateSlug!)">Open existing →</button>
                      }
                    </div>
                  }
                </div>
              }
            </div>
            <button type="button" class="ghost sm" (click)="store.uploadSummary.set(null)" aria-label="Dismiss upload summary">✕</button>
          </div>
        </div>
      }

      @if (store.duplicateNotice(); as dup) {
        <div class="alert warn row between" role="status">
          <span>Already in library: <strong>{{ dup.title }}</strong></span>
          <div class="row">
            <button type="button" class="link-btn" (click)="store.openPaper(dup.slug)">Open existing source →</button>
            <button type="button" class="ghost sm" (click)="store.duplicateNotice.set(null)">✕</button>
          </div>
        </div>
      }

      <lk-papers-inbox-card />

      <div class="filter-bar">
        <div class="row between filter-top">
          <div class="row grow search-cluster">
            <div class="seg search-mode-seg" role="group" aria-label="Search mode">
              <button type="button" [class.active]="store.searchMode() === 'filter'" (click)="store.setSearchMode('filter')">Filter</button>
              <button type="button" [class.active]="store.searchMode() === 'fulltext'" (click)="store.setSearchMode('fulltext')">Full-text</button>
            </div>
            <input
              type="search"
              [value]="store.searchQuery()"
              (input)="store.onSearchInput($any($event.target).value)"
              (keydown.enter)="store.searchMode() === 'fulltext' && store.runFullTextSearch()"
              class="search-input grow"
              [placeholder]="store.searchMode() === 'fulltext' ? 'Search inside source text, claims, and quotes… (Enter)' : 'Filter title, authors, slug, venue, year, DOI…'"
              aria-label="Search sources"
            />
            @if (store.searchMode() === 'fulltext') {
              <label class="ft-ctx-check muted" title="Include preceding and following paragraphs for matched source passages">
                <input
                  type="checkbox"
                  [checked]="store.fullTextContext()"
                  (change)="store.onFullTextContextChange($any($event.target).checked)"
                />
                <span>Context</span>
              </label>
              <button type="button" class="primary sm" [disabled]="!store.searchQuery().trim() || store.fullTextLoading()" (click)="store.runFullTextSearch()">
                {{ store.fullTextLoading() ? 'Searching…' : 'Search' }}
              </button>
            }
          </div>

          <div class="row filter-right">
            <button
              type="button"
              class="sm filter-toggle-btn"
              [class.active-btn]="store.filtersOpen() || store.activeFilterCount() > 0"
              [attr.aria-expanded]="store.filtersOpen()"
              (click)="store.filtersOpen.set(!store.filtersOpen())"
            >
              Filters@if (store.activeFilterCount() > 0) { ({{ store.activeFilterCount() }})}
            </button>

            <select
              class="sort-select"
              [value]="store.sortBy()"
              aria-label="Sort sources"
              (change)="store.sortBy.set($any($event.target).value)"
            >
              <option value="title">Sort: Title</option>
              <option value="year_desc">Sort: Year ↓</option>
              <option value="year_asc">Sort: Year ↑</option>
              <option value="recent">Sort: Recent</option>
            </select>
          </div>
        </div>

        @if (store.searchMode() === 'fulltext' && store.fullTextRan()) {
          <div class="ft-banner row between">
            <span class="muted">
              @if (store.fullTextCapped()) {
                Full-text ({{ store.fullTextMode() || 'hybrid' }}): showing first <strong>{{ store.fullTextHitCount() }}</strong> matches (at least <strong>{{ store.filteredSources().length }}</strong> source{{ store.filteredSources().length === 1 ? '' : 's' }} for “{{ store.fullTextQuery() }}”; refine search for complete results)
              } @else {
                Full-text ({{ store.fullTextMode() || 'hybrid' }}): <strong>{{ store.filteredSources().length }}</strong> matching source{{ store.filteredSources().length === 1 ? '' : 's' }} for “{{ store.fullTextQuery() }}”
              }
            </span>
            <button type="button" class="ghost sm" (click)="store.clearFullTextSearch()">Clear search</button>
          </div>
        }

        @if (store.filtersOpen()) {
          <lk-source-meta-filter-panel
            idPrefix="lib"
            sourceTypeMode="unified"
            [yearMin]="store.yearMin()"
            [yearMax]="store.yearMax()"
            [author]="store.authorFilter()"
            [authors]="store.allAuthors()"
            [paperType]="store.sourceTypeSelectValue()"
            [paperTypes]="store.allPaperTypes()"
            [venueFacets]="store.venueFacets()"
            [activeVenues]="store.activeVenues()"
            (yearMinChange)="store.yearMin.set($event)"
            (yearMaxChange)="store.yearMax.set($event)"
            (authorChange)="store.authorFilter.set($event)"
            (paperTypeChange)="store.onSourceTypeFilterChange($event)"
            (toggleVenue)="store.toggleVenueFilter($event)"
          >
            <div gridExtra class="mf-extra-row">
              <div class="field">
                <span class="label">Metadata</span>
                <div
                  class="seg"
                  role="group"
                  aria-label="Filter by metadata ownership"
                  title="Filter by whether source metadata was reviewed by you or auto-filled by AI"
                >
                  <button type="button" [class.active]="store.metadataOwnerFilter() === 'all'" (click)="store.metadataOwnerFilter.set('all')">All</button>
                  <button type="button" [class.active]="store.metadataOwnerFilter() === 'human'" (click)="store.metadataOwnerFilter.set('human')">Human</button>
                  <button type="button" [class.active]="store.metadataOwnerFilter() === 'agent'" (click)="store.metadataOwnerFilter.set('agent')">AI-named</button>
                </div>
              </div>

              <div class="field">
                <span class="label">Collections</span>
                <label class="check-inline mf-check" title="Show only sources not assigned to any collection">
                  <input
                    type="checkbox"
                    [checked]="store.unassignedOnly()"
                    (change)="store.unassignedOnly.set($any($event.target).checked)"
                  />
                  <span>Not in any collection</span>
                </label>
              </div>
            </div>

            <div panelFooter class="row between mf-foot">
              @if (store.venueFacets().length > 0) {
                <button
                  type="button"
                  class="sm"
                  [disabled]="store.standardizingVenues()"
                  (click)="store.standardizeAllVenues()"
                  title="Normalize conference/journal names offline"
                >
                  {{ store.standardizingVenues() ? 'Standardizing…' : 'Standardize venues' }}
                </button>
              } @else {
                <span></span>
              }
              @if (store.activeFilterCount() > 0) {
                <button type="button" class="ghost sm" (click)="store.clearAllFilters()">Reset all filters</button>
              }
            </div>
          </lk-source-meta-filter-panel>
        }

        @if (store.activeFilterCount() > 0) {
          <div class="row active-chips-bar">
            @for (v of Array.from(store.activeVenues()); track v) {
              <span class="chip filter-chip">Venue: {{ v }} <button type="button" class="chip-x" (click)="store.toggleVenueFilter(v)">×</button></span>
            }
            @if (store.yearMin() || store.yearMax()) {
              <span class="chip filter-chip">Year: {{ store.yearMin() || '…' }}–{{ store.yearMax() || '…' }} <button type="button" class="chip-x" (click)="store.yearMin.set(''); store.yearMax.set('')">×</button></span>
            }
            @if (store.authorFilter().trim()) {
              <span class="chip filter-chip">Author: {{ store.authorFilter().trim() }} <button type="button" class="chip-x" (click)="store.authorFilter.set('')">×</button></span>
            }
            @if (store.kindFilter() !== 'all') {
              <span class="chip filter-chip">Type: {{ store.kindFilter() === 'paper' ? 'Papers' : 'Transcripts' }} <button type="button" class="chip-x" (click)="store.kindFilter.set('all')" aria-label="Remove source type filter">×</button></span>
            }
            @if (store.typeFilter()) {
              <span class="chip filter-chip">Type: {{ store.typeFilter() }} <button type="button" class="chip-x" (click)="store.typeFilter.set('')" aria-label="Remove category filter">×</button></span>
            }
            @if (store.metadataOwnerFilter() !== 'all') {
              <span class="chip filter-chip">Metadata: {{ store.metadataOwnerFilter() === 'human' ? 'Human' : 'AI-named' }} <button type="button" class="chip-x" (click)="store.metadataOwnerFilter.set('all')" aria-label="Remove metadata filter">×</button></span>
            }
            @if (store.unassignedOnly()) {
              <span class="chip filter-chip">Not in any collection <button type="button" class="chip-x" (click)="store.unassignedOnly.set(false)" aria-label="Remove unassigned filter">×</button></span>
            }
            <button type="button" class="ghost sm" (click)="store.clearAllFilters()">Clear all</button>
          </div>
        }

        <div class="row col-bar">
          @for (c of store.allCollections(); track String(c['id'])) {
            <button
              type="button"
              class="pill"
              [class.active]="store.activeCollections().has(String(c['name']))"
              (click)="store.toggleCollectionFilter(String(c['name']))"
              [title]="String(c['path'] || c['name']) + (c['description'] ? ' — ' + c['description'] : '')"
            >
              {{ c['path'] || c['name'] }}
            </button>
          }

          @if (store.activeCollections().size > 1) {
            <div class="seg col-mode" role="group" aria-label="Collection match mode">
              <button type="button" [class.active]="store.colMatchMode() === 'any'" (click)="store.colMatchMode.set('any')">Any</button>
              <button type="button" [class.active]="store.colMatchMode() === 'all'" (click)="store.colMatchMode.set('all')">All</button>
            </div>
          }

          <div class="pop-anchor">
            <button type="button" class="pill" (click)="store.toggleAddCol($event)">+ Collection</button>
            @if (store.addColOpen()) {
              <form
                class="popover-box fixed-popover"
                [style.top.px]="store.addColPos()?.top ?? 80"
                [style.left.px]="store.addColPos()?.left ?? 16"
                (click)="$event.stopPropagation()"
                (ngSubmit)="store.createCollection()"
              >
                <div class="pop-title">New Collection</div>
                <input
                  #addColNameInput
                  type="text"
                  [(ngModel)]="store.newColName"
                  (ngModelChange)="store.addColError.set('')"
                  name="newColName"
                  placeholder="Collection name…"
                  aria-label="Collection name"
                />
                @if (store.addColError()) {
                  <div class="alert field-alert" role="alert">{{ store.addColError() }}</div>
                }
                <input type="text" [(ngModel)]="store.newColDesc" name="newColDesc" placeholder="Optional description" aria-label="Collection description" />
                <div class="row between">
                  <button type="button" class="ghost sm" (click)="store.addColOpen.set(false); store.addColError.set('')">Cancel</button>
                  <button type="submit" class="primary sm" [disabled]="!store.newColName.trim()">Create</button>
                </div>
              </form>
            }
          </div>
          <a class="manage-cols-link muted" routerLink="/collections">Manage collections →</a>
        </div>
      </div>

      @if (store.selectedIds().size > 0) {
        <div class="bulk-bar row between" role="region" aria-label="Bulk actions">
          <div class="row bulk-actions-row">
            <strong>{{ store.visibleSelectedIds().length }} selected</strong>
            @if (store.hiddenSelectedCount() > 0) {
              <span class="muted tiny-hint">({{ store.hiddenSelectedCount() }} hidden by filter · <button type="button" class="link-btn" (click)="store.deselectHidden()">Deselect hidden</button>)</span>
            }
            <div class="pop-anchor">
              <button type="button" class="sm" [disabled]="store.visibleSelectedIds().length === 0" (click)="store.toggleBulkCol($event)">Add to collection…</button>
              @if (store.bulkColOpen()) {
                <div
                  class="popover-box fixed-popover bulk-col-popover"
                  [style.top.px]="store.bulkColPos()?.top ?? 80"
                  [style.left.px]="store.bulkColPos()?.left ?? 16"
                  (click)="$event.stopPropagation()"
                >
                  <div class="pop-title">Add {{ store.visibleSelectedIds().length }} visible to</div>
                  @if (store.allCollections().length > 8) {
                    <input
                      type="search"
                      [ngModel]="store.bulkColFilter()"
                      (ngModelChange)="store.bulkColFilter.set($event)"
                      name="bulkColFilter"
                      class="bulk-col-filter"
                      placeholder="Filter collections…"
                      aria-label="Filter collections"
                    />
                  }
                  @if (store.filteredBulkCollections().length === 0) {
                    <p class="muted">{{ store.allCollections().length === 0 ? 'Create a collection first.' : 'No matching collections.' }}</p>
                  } @else {
                    <div class="stack-xs bulk-col-list">
                      @for (c of store.filteredBulkCollections(); track String(c['id'])) {
                        <button type="button" class="menu-item bulk-col-item" (click)="store.bulkAddToCollection(String(c['name']))">
                          {{ c['path'] || c['name'] }}
                        </button>
                      }
                    </div>
                  }
                </div>
              }
            </div>
            @if (store.bulkSuggestingCols()) {
              <span class="muted tiny-hint">
                {{ store.bulkMatchProgress() ? 'Matching ' + store.bulkMatchProgress()!.current + ' of ' + store.bulkMatchProgress()!.total : 'Finding collections…' }}
              </span>
              <button type="button" class="ghost sm danger-item" (click)="store.stopBulkSuggestCollections()">Stop</button>
            } @else {
              <button
                type="button"
                class="primary sm"
                [disabled]="store.visibleSelectedIds().length === 0 || store.allCollections().length === 0"
                (click)="store.runBulkSuggestCollections()"
                title="Analyze visible selected sources and queue per-source collection suggestions on Desk"
              >
                Find matching collections
              </button>
            }
            <button type="button" class="sm" [disabled]="store.visibleSelectedIds().length === 0" (click)="store.runBulkVerify(false)">Verify</button>
            <button type="button" class="sm" [disabled]="store.visibleSelectedIds().length === 0" (click)="store.runBulkVerify(true)">Blind audit</button>
            <button type="button" class="danger sm" [disabled]="store.visibleSelectedIds().length === 0" (click)="store.openDeleteSelected()">Delete ({{ store.visibleSelectedIds().length }})</button>
          </div>
          <button type="button" class="ghost sm" (click)="store.clearSelection()">Clear</button>
        </div>
      }

      @if (store.loadingSources() && store.sources().length === 0) {
        <div class="empty">Loading sources…</div>
      } @else if (store.libraryError() && store.sources().length === 0) {
        <div class="alert row between" role="alert">
          <span>{{ store.libraryError() }}</span>
          <button type="button" class="sm" (click)="store.loadLibrary()">Retry</button>
        </div>
      } @else if (store.filteredSources().length === 0) {
        <div class="empty">
          @if (store.sources().length === 0 && store.inbox().length > 0) {
            {{ store.inbox().length }} {{ store.inbox().length === 1 ? 'file is' : 'files are' }} waiting in the Inbox above.
          } @else if (store.sources().length === 0) {
            Your library is empty. Drop a PDF or transcript above to begin.
          } @else {
            No sources match the current search or filters.
            <button type="button" class="link-btn" (click)="store.clearEverythingFilters()">Clear filters</button>
          }
        </div>
      } @else {
        @if (store.libraryError()) {
          <div class="alert row between" role="alert">
            <span>{{ store.libraryError() }}</span>
            <button type="button" class="sm" (click)="store.loadLibrary()">Retry</button>
          </div>
        }
        <div class="table-wrap papers-table-wrap">
          <table>
            <thead>
              <tr>
                <th class="col-chk">
                  <input
                    type="checkbox"
                    [checked]="store.allVisibleSelected()"
                    (change)="store.toggleSelectAllVisible($any($event.target).checked)"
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
              @for (src of store.filteredSources(); track String(src['id'])) {
                <tr>
                  <td class="col-chk">
                    <input
                      type="checkbox"
                      [checked]="store.selectedIds().has(String(src['id']))"
                      (change)="store.toggleSelectOne(String(src['id']), $any($event.target).checked)"
                      [attr.aria-label]="'Select ' + src['title']"
                    />
                  </td>
                  <td>
                    <button type="button" class="link-btn title-link" (click)="store.openPaper(String(src['slug']))">
                      {{ src['title'] }}
                    </button>
                    <div class="muted meta-line">
                      {{ store.sourceMetaLine(src) }}
                      <span class="meta-slug mono"> · {{ src['slug'] }}</span>
                    </div>
                    @if (store.searchMode() === 'fulltext' && store.fullTextHitsFor(String(src['id'])).length > 0) {
                      <div class="ft-snippets">
                        @for (h of store.fullTextHitsFor(String(src['id'])).slice(0, 2); track String(h['unit_id'])) {
                          <button
                            type="button"
                            class="ft-snip-btn"
                            (click)="store.openPaperAtPage(String(src['slug']), h['page'], String(src['kind'] || ''))"
                          >
                            @if (store.fullTextContext() && h['prev_text']) {
                              <span class="ft-ctx-line muted">{{ store.truncate(String(h['prev_text']), 120) }}</span>
                            }
                            <span class="ft-match-line">
                              @if (h['page']) { <span class="mono muted">{{ String(src['kind']) === 'transcript' ? 'l.' : 'p.' }}{{ h['page'] }} · </span> }
                              <span>{{ store.truncate(String(h['text'] || ''), 160) }}</span>
                            </span>
                            @if (store.fullTextContext() && h['next_text']) {
                              <span class="ft-ctx-line muted">{{ store.truncate(String(h['next_text']), 120) }}</span>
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
                      @for (c of store.sourceCollections(src); track c) {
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
                        (click)="store.openDeleteModal([src])"
                      >
                        Delete
                      </button>
                      <div class="pop-anchor">
                        <button type="button" class="ghost sm more-btn" aria-label="Source actions" (click)="store.toggleRowMenu(String(src['id']), $event)">⋯</button>
                        @if (store.rowMenuId() === String(src['id'])) {
                          <div
                            class="popover-menu row-popover-menu"
                            role="menu"
                            [style.top.px]="store.rowMenuPos()?.top ?? 0"
                            [style.right.px]="store.rowMenuPos()?.right ?? 8"
                            (click)="$event.stopPropagation()"
                          >
                            <button
                              type="button"
                              class="menu-item"
                              role="menuitem"
                              [disabled]="store.autoNamingId() === String(src['id'])"
                              (click)="store.autoNameSource(src)"
                            >
                              {{ store.autoNamingId() === String(src['id']) ? 'Auto-naming…' : 'Auto-name from content' }}
                            </button>
                            <button type="button" class="menu-item" role="menuitem" (click)="store.openPaperWithDrawer(String(src['slug']), 'meta')">
                              Edit metadata
                            </button>
                            <div class="menu-export">
                              <lk-export-menu [kind]="String(src['kind'])" [entityId]="String(src['id'])" [compact]="true" [includePdf]="Number(src['pages'] || 0) > 0" />
                            </div>
                            <button type="button" class="menu-item danger-item" role="menuitem" (click)="store.openDeleteModal([src])">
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

      <lk-papers-delete-modal />
    </div>
  `,
  styles: [
    READER_SHELL_STYLES,
    `
      .lib-head { margin-bottom: 1.1rem; align-items: flex-start; }
      .lib-head h1 { margin-bottom: 0.15rem; }
      .lib-sub { margin: 0; font-size: 0.88rem; }
      .upload-busy { font-size: 0.84rem; color: var(--accent); font-weight: 550; }
      .upload-opts { gap: 0.55rem; }
      .opt-select { min-height: 30px; font-size: 0.82rem; }
      .col-input { min-height: 30px; font-size: 0.82rem; max-width: 180px; }
      .spinner {
        display: inline-block;
        width: 14px;
        height: 14px;
        border: 2px solid var(--border-strong);
        border-top-color: var(--accent);
        border-radius: 50%;
        animation: lk-spin 0.7s linear infinite;
      }
      @keyframes lk-spin { to { transform: rotate(360deg); } }

      .filter-bar { display: flex; flex-direction: column; gap: 0.55rem; margin-bottom: 0.9rem; }
      .filter-top { gap: 0.65rem; flex-wrap: wrap; }
      .search-cluster { min-width: 280px; gap: 0.4rem; }
      .search-mode-seg { flex: 0 0 auto; }
      .search-input { min-width: 180px; max-width: 100%; }
      .filter-right { gap: 0.45rem; flex-wrap: wrap; }
      .filter-toggle-btn { font-weight: 550; }
      .sort-select { min-height: 30px; font-size: 0.8rem; padding: 0 0.45rem; }
      .ft-banner { padding: 0.4rem 0.7rem; border-radius: var(--radius-sm); background: var(--surface-2); border: 1px solid var(--border); font-size: 0.82rem; }
      .ft-ctx-check { display: inline-flex; align-items: center; gap: 0.28rem; font-size: 0.78rem; white-space: nowrap; cursor: pointer; }
      .ft-snippets { display: flex; flex-direction: column; gap: 0.25rem; margin-top: 0.35rem; }
      .ft-snip-btn {
        display: flex;
        flex-direction: column;
        gap: 0.14rem;
        width: 100%;
        min-height: 0;
        padding: 0.3rem 0.5rem;
        border: 0;
        border-left: 2px solid var(--accent);
        border-radius: 0 4px 4px 0;
        background: var(--surface-2);
        color: var(--text);
        font-size: 0.78rem;
        text-align: left;
        white-space: normal;
        line-height: 1.38;
      }
      .ft-snip-btn:hover { background: var(--hover); }
      .ft-ctx-line { display: block; font-size: 0.73rem; line-height: 1.32; opacity: 0.85; }
      .ft-match-line { display: block; }
      .mf-extra-row { display: contents; }
      .mf-check { min-height: 30px; font-size: 0.82rem; }
      .mf-foot { padding-top: 0.35rem; border-top: 1px solid var(--border); }
      .active-chips-bar { gap: 0.35rem; flex-wrap: wrap; align-items: center; }
      .filter-chip { display: inline-flex; align-items: center; gap: 0.3rem; background: var(--accent-soft); color: var(--accent); border-color: transparent; }
      .manage-cols-link { font-size: 0.78rem; margin-left: auto; text-decoration: none; }
      .manage-cols-link:hover { color: var(--accent); text-decoration: underline; }
      .tiny-hint { font-size: 0.75rem; }
      .col-bar { gap: 0.35rem; }
      .col-mode { margin-left: 0.25rem; }

      .bulk-bar { padding: 0.55rem 0.9rem; margin-bottom: 0.85rem; background: var(--accent-soft); border: 1px solid var(--accent); border-radius: var(--radius-sm); gap: 0.5rem; flex-wrap: wrap; }
      .bulk-actions-row { flex-wrap: wrap; gap: 0.45rem; }
      .upload-summary { margin-bottom: 0.75rem; }
      .upload-summary-lines { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.84rem; }
      .upload-warn-line, .upload-fail-row { font-size: 0.82rem; }
      .upload-fail-list { display: flex; flex-direction: column; gap: 0.15rem; }
      .field-alert { padding: 0.35rem 0.55rem; font-size: 0.78rem; margin: 0; }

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
      .study-chip { background: var(--accent-soft); color: var(--accent); }
      .more-btn { padding: 0 0.45rem; font-size: 1rem; line-height: 1; }

      .pop-anchor { position: relative; }
      .popover-box, .popover-menu {
        position: absolute;
        right: 0;
        top: calc(100% + 4px);
        z-index: 40;
        min-width: 200px;
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: var(--radius);
        box-shadow: var(--shadow-md);
        padding: 0.65rem 0.75rem;
        display: flex;
        flex-direction: column;
        gap: 0.45rem;
      }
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
    `,
  ],
})
export class PapersLibraryComponent {
  readonly store = inject(PapersStore);
  readonly String = String;
  readonly Number = Number;
  readonly Array = Array;

  readonly addColNameInput = viewChild<ElementRef<HTMLInputElement>>('addColNameInput');

  focusAddColName(): void {
    this.addColNameInput()?.nativeElement.focus();
  }
}

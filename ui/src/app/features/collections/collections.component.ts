import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, HostListener, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { CiteModalService } from '../../core/cite-modal.service';
import {
  CollectionSortBy,
  UploadDateFilter,
  UploadDatePreset,
  findRunningCollectionJob,
  isUploadDateFilterActive,
  matchesUploadDateFilter,
  sortCollectionSources,
  startSuggestCollectionsJob,
  stopCollectionJob,
} from '../../core/collection-filter';
import { formatDate, formatDateTime } from '../../core/date-format';
import { EventsService, watchEventsJobEvents, watchEventsTables } from '../../core/events.service';
import { ToastService } from '../../core/toast.service';
import { extractError, formatAuthorsShort } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import {
  CollectionsDetailPapersComponent,
  type ScanSummary,
} from './collections-detail-papers.component';
import { CollectionsProposedPapersComponent } from './collections-proposed-papers.component';
import {
  type CollectionNode,
  CollectionsSidebarComponent,
} from './collections-sidebar.component';
import {
  CollectionsSuggestionsPanelComponent,
  type SuggestedNewCollection,
} from './collections-suggestions-panel.component';

const COLLECTIONS_SSE_TABLES = new Set(['collections', 'sources', 'source_collections', 'proposals']);

@Component({
  selector: 'lk-collections',
  standalone: true,
  imports: [
    FormsModule,
    NgTemplateOutlet,
    RouterLink,
    CollectionsSidebarComponent,
    CollectionsSuggestionsPanelComponent,
    CollectionsProposedPapersComponent,
    CollectionsDetailPapersComponent,
  ],
  template: `
    <div class="col-workspace">
      <lk-collections-sidebar
        #sidebar
        [collections]="collections()"
        [visibleTreeNodes]="visibleTreeNodes()"
        [collapsedIds]="collapsedIds()"
        [selectedId]="selectedId()"
        [treeFilter]="treeFilter()"
        [unassignedCount]="unassignedSources().length"
        [loading]="loading()"
        [loadError]="loadError()"
        [createOpen]="createOpen()"
        [createParentId]="createParentId()"
        [newName]="newName"
        [newParentId]="newParentId"
        [newDesc]="newDesc"
        [createError]="createError()"
        [saving]="saving()"
        (treeFilterChange)="treeFilter.set($event)"
        (openCreate)="openCreateForm($event)"
        (closeCreate)="closeCreateForm()"
        (newNameChange)="newName = $event; createError.set('')"
        (newParentIdChange)="newParentId = $event"
        (newDescChange)="newDesc = $event"
        (submitCreate)="submitCreate()"
        (selectUnassigned)="selectUnassigned()"
        (selectCollection)="selectCollection($event)"
        (toggleExpand)="toggleExpand($event.id, $event.event)"
        (retryLoad)="loadAll()"
      />

      <main class="col-main">
        @if (suggestedNewCols().length > 0) {
          <lk-collections-suggestions-panel
            [suggestions]="suggestedNewCols()"
            [collections]="collections()"
            [methodLabel]="suggestNewMethod()"
            [selectedCount]="selectedSuggestedNewCount()"
            [applying]="applyingSuggested()"
            [sourceTitleFn]="sourceTitleBound"
            (apply)="applySuggestedNewCollections()"
            (dismiss)="dismissSuggestedNew()"
            (updateSuggestion)="updateSuggestedNew($event.key, $event.patch)"
            (removeSource)="removeSourceFromSuggested($event.key, $event.sid)"
          />
        }

        @if (selectedId() === '__unassigned__') {
          <div class="detail-wrap">
            <header class="detail-head row between">
              <div>
                <h1>Unassigned Sources</h1>
                <p class="muted sub-line">
                  {{ unassignedSources().length }} {{ unassignedSources().length === 1 ? 'source' : 'sources' }} not yet in any collection.
                </p>
              </div>
              <div class="row">
                @if (unassignedSources().length > 0) {
                  <button
                    type="button"
                    class="primary sm"
                    [disabled]="suggestingNew() || filteredUnassignedSources().length === 0"
                    (click)="suggestNewCollections(visibleSelectedPaperIds().length > 0 ? visibleSelectedPaperIds() : unassignedIds(), null)"
                  >
                    {{ suggestingNew() ? 'Suggesting…' : (visibleSelectedPaperIds().length > 0 ? 'Suggest new collections (' + visibleSelectedPaperIds().length + ')' : 'Suggest new collections') }}
                  </button>
                }
                @if (unassignedSources().length > 0 && collections().length > 0) {
                  @if (suggestingBatch()) {
                    <span class="muted tiny-txt">
                      {{ matchProgress() ? 'Matching ' + matchProgress()!.current + ' of ' + matchProgress()!.total : 'Matching…' }}
                    </span>
                    <button type="button" class="ghost sm danger-text" (click)="stopBatchMatch()">Stop</button>
                  } @else {
                    <button
                      type="button"
                      class="sm"
                      [disabled]="filteredUnassignedSources().length === 0"
                      (click)="suggestForSources(visibleSelectedPaperIds().length > 0 ? visibleSelectedPaperIds() : unassignedIds())"
                    >
                      {{ visibleSelectedPaperIds().length > 0 ? 'Match existing (' + visibleSelectedPaperIds().length + ')' : 'Match existing for all' }}
                    </button>
                  }
                }
              </div>
            </header>

            @if (unassignedSources().length === 0) {
              <div class="empty">All sources in your library belong to at least one collection.</div>
            } @else {
              <div class="row between filter-bar">
                <ng-container *ngTemplateOutlet="sourceFilterControls; context: { prefix: 'unassigned' }" />
                @if (hasActiveSourceFilter()) {
                  <span class="muted tiny-txt">Showing {{ filteredUnassignedSources().length }} of {{ unassignedSources().length }}</span>
                }
              </div>

              @if (filteredUnassignedSources().length === 0) {
                <div class="empty">
                  No unassigned sources match the current filters.
                  <button type="button" class="link-btn" (click)="clearSourceFilters()">Clear filters</button>
                </div>
              } @else {
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th class="col-chk">
                        <input
                          type="checkbox"
                          [checked]="allUnassignedSelected()"
                          (change)="toggleSelectAll(filteredUnassignedSources(), $any($event.target).checked)"
                          aria-label="Select all unassigned sources"
                        />
                      </th>
                      <th>Source</th>
                      <th class="col-venue">Venue / Year</th>
                      <th class="col-uploaded">Uploaded</th>
                      <th>Assign to</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (src of filteredUnassignedSources(); track String(src['id'])) {
                      <tr>
                        <td class="col-chk">
                          <input
                            type="checkbox"
                            [checked]="selectedPaperIds().has(String(src['id']))"
                            (change)="toggleSelectPaper(String(src['id']), $any($event.target).checked)"
                            [attr.aria-label]="'Select ' + src['title']"
                          />
                        </td>
                        <td>
                          <a class="title-link" [routerLink]="['/sources', String(src['slug'])]">{{ src['title'] }}</a>
                          <div class="muted meta-line">
                            {{ paperMeta(src) }}
                            @if (venueYear(src) !== '—') {
                              <span class="meta-venue-inline"> · {{ venueYear(src) }}</span>
                            }
                          </div>
                        </td>
                        <td class="muted col-venue">{{ venueYear(src) }}</td>
                        <td class="muted col-uploaded nowrap" [title]="formatUploadedFull(src)">{{ formatUploaded(src) }}</td>
                        <td>
                          <select
                            class="assign-select"
                            aria-label="Assign source to collection"
                            (change)="quickAssignToCollection(src, $any($event.target).value); $any($event.target).value = ''"
                          >
                            <option value="">Assign…</option>
                            @for (c of collections(); track c.id) {
                              <option [value]="c.name">{{ c.path }}</option>
                            }
                          </select>
                        </td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
              }
            }
          </div>
        } @else if (detail(); as col) {
          <div class="detail-wrap">
            @if (ancestors(col).length > 0) {
              <nav class="breadcrumbs" aria-label="Collection path">
                @for (anc of ancestors(col); track anc['id']) {
                  <button type="button" class="link-btn crumb-btn" (click)="selectCollection(String(anc['id']))">
                    {{ anc['name'] }}
                  </button>
                  <span class="muted">›</span>
                }
                <span class="crumb-cur">{{ col['name'] }}</span>
              </nav>
            }

            <header class="detail-head row between">
              <div class="head-title-block">
                <h1>{{ col['name'] }}</h1>
                <div class="row sub-meta-row">
                  <p class="muted sub-line">
                    {{ col['direct_count'] }} direct
                    @if (Number(col['child_count'] || 0) > 0) {
                      · {{ col['total_count'] }} total across {{ col['child_count'] }} {{ Number(col['child_count']) === 1 ? 'sub-collection' : 'sub-collections' }}
                    }
                    @if (proposedSources().length > 0) {
                      · {{ proposedSources().length }} AI-proposed {{ proposedSources().length === 1 ? 'addition' : 'additions' }}
                    }
                  </p>
                  @if (Number(col['child_count'] || 0) > 0) {
                    <label class="check-inline muted sub-scope-toggle">
                      <input
                        type="checkbox"
                        [checked]="includeSubcollections()"
                        (change)="toggleIncludeSub($any($event.target).checked)"
                      />
                      <span>Include sub-collections</span>
                    </label>
                  }
                </div>
              </div>

              <div class="row head-actions">
                <button type="button" class="primary sm" (click)="openInSynth(String(col['name']))">
                  Open in Synth
                </button>
                <button type="button" class="sm" (click)="openCreateForm(String(col['id']))">
                  + Sub-collection
                </button>
                <button type="button" class="sm" (click)="startEdit(col)">
                  {{ editing() ? 'Close Edit' : 'Edit' }}
                </button>
                <a
                  class="btn sm"
                  [href]="'/api/export/bundle?collection=' + encodeURIComponent(String(col['name']))"
                  download
                >
                  Export
                </a>
                @if (confirmDelete()) {
                  <button type="button" class="danger sm" [disabled]="deleting()" (click)="deleteCurrent(col)">
                    {{ deleting() ? 'Deleting…' : 'Confirm Delete' }}
                  </button>
                  <button type="button" class="ghost sm" (click)="confirmDelete.set(false)">Cancel</button>
                } @else {
                  <button type="button" class="ghost sm danger-text" (click)="confirmDelete.set(true)">Delete</button>
                }
              </div>
            </header>

            @if (confirmDelete()) {
              <div class="alert warn">
                @if (Number(col['child_count'] || 0) > 0) {
                  Deleting <strong>{{ col['name'] }}</strong> will preserve its {{ col['child_count'] }} sub-collection(s) by moving them up one level.
                }
                Its {{ col['direct_count'] }} source(s) stay in the library.
              </div>
            }

            @if (editing()) {
              <section class="card edit-card">
                <form class="stack" (ngSubmit)="saveEdit(col)">
                  <div class="edit-grid">
                    <label class="field">
                      <span class="label">Name</span>
                      <input type="text" [(ngModel)]="editName" name="eColName" required />
                    </label>
                    <label class="field">
                      <span class="label">Parent Collection</span>
                      <select [(ngModel)]="editParentId" name="eColParent">
                        <option value="">Top-level (no parent)</option>
                        @for (cand of eligibleParents(String(col['id'])); track cand.id) {
                          <option [value]="cand.id">{{ cand.path }}</option>
                        }
                      </select>
                    </label>
                  </div>
                  <label class="field">
                    <span class="label">Description (used when finding matching collections)</span>
                    <textarea [(ngModel)]="editDesc" name="eColDesc" rows="3" placeholder="Describe what sources belong in this collection…"></textarea>
                  </label>
                  <div class="row between">
                    <button type="button" class="ghost sm" (click)="editing.set(false)">Cancel</button>
                    <button type="submit" class="primary sm" [disabled]="!editName.trim() || saving()">
                      {{ saving() ? 'Saving…' : 'Save Changes' }}
                    </button>
                  </div>
                </form>
              </section>
            } @else {
              <section class="card desc-card">
                @if (String(col['description'] || '').trim()) {
                  <p class="desc-text prose">{{ col['description'] }}</p>
                } @else {
                  <div class="row between">
                    <span class="muted">No description yet. Add one to document this collection and guide automatic source matching.</span>
                    <button type="button" class="ghost sm" (click)="startEdit(col)">+ Add description</button>
                  </div>
                }
              </section>
            }

            @if (childCollections(col).length > 0) {
              <section class="sub-section">
                <div class="row between sec-head">
                  <h2>Sub-collections ({{ childCollections(col).length }})</h2>
                  <button type="button" class="ghost sm" (click)="openCreateForm(String(col['id']))">+ Add sub-collection</button>
                </div>
                <div class="sub-grid">
                  @for (sub of childCollections(col); track String(sub['id'])) {
                    <button type="button" class="sub-card" (click)="selectCollection(String(sub['id']))">
                      <div class="row between sub-card-top">
                        <strong>{{ sub['name'] }}</strong>
                        <div class="row sub-card-chips">
                          @if (Number(sub['proposed_count'] || 0) > 0) {
                            <span
                              class="chip sub-proposed-chip mono"
                              [title]="sub['proposed_count'] + ' AI-proposed ' + (Number(sub['proposed_count']) === 1 ? 'addition' : 'additions')"
                            >
                              <span aria-hidden="true">+{{ sub['proposed_count'] }}</span><span class="sr-only">{{ sub['proposed_count'] }} AI-proposed {{ Number(sub['proposed_count']) === 1 ? 'addition' : 'additions' }}</span>
                            </span>
                          }
                          <span class="chip mono">{{ sub['total_count'] }}</span>
                        </div>
                      </div>
                      @if (sub['description']) {
                        <p class="muted sub-desc">{{ sub['description'] }}</p>
                      } @else {
                        <p class="muted sub-desc">No description</p>
                      }
                    </button>
                  }
                </div>
              </section>
            }

            @if (proposedSources().length > 0) {
              <lk-collections-proposed-papers
                [col]="col"
                [proposedSources]="proposedSources()"
                [busyProposals]="busyProposals()"
                [paperMetaFn]="paperMetaBound"
                [venueYearFn]="venueYearBound"
                (openReader)="openProposedInReader($event)"
                (approve)="resolveProposedAddition($event, 'approve')"
                (exclude)="resolveProposedAddition($event, 'exclude')"
              />
            }

            <lk-collections-detail-papers
              [col]="col"
              [detailTotalPapers]="detailTotalPapers()"
              [filteredDetailPapers]="filteredDetailPapers()"
              [hasActiveSourceFilter]="hasActiveSourceFilter()"
              [scanningCollection]="scanningCollection()"
              [scanningCollectionId]="scanningCollectionId()"
              [scanningCollectionName]="scanningCollectionName()"
              [scanProgress]="scanProgress()"
              [lastScanSummary]="lastScanSummary()"
              [scannableCount]="scannableSourcesForDetail().length"
              [allSourcesCount]="allSources().length"
              [suggestingNew]="suggestingNew()"
              [suggestingBatch]="suggestingBatch()"
              [matchProgress]="matchProgress()"
              [assignOpen]="assignOpen()"
              [assignSearch]="assignSearch()"
              [assignableSources]="assignableSources()"
              [visibleSelectedCount]="visibleSelectedPaperIds().length"
              [allDetailSelected]="allDetailSelected()"
              [selectedPaperIds]="selectedPaperIds()"
              [editingReasonSourceId]="editingReasonSourceId()"
              [editingReasonDraft]="editingReasonDraft()"
              [savingReason]="savingReason()"
              [paperMetaFn]="paperMetaBound"
              [venueYearFn]="venueYearBound"
              [formatUploadedFn]="formatUploadedBound"
              [formatUploadedFullFn]="formatUploadedFullBound"
              (clearSourceFilters)="clearSourceFilters()"
              (scanLibrary)="scanLibraryForCollection(col)"
              (stopScan)="stopCollectionScan()"
              (dismissScanSummary)="lastScanSummary.set(null)"
              (suggestSubcollections)="suggestNewCollections(filteredDetailPaperIds(), String(col['id']))"
              (toggleAssignOpen)="assignOpen.set(!assignOpen())"
              (assignSearchChange)="assignSearch.set($event)"
              (addPaper)="addPaperToCurrent($event, col)"
              (removePaper)="removePaperFromCurrent($event, col)"
              (suggestSubcollectionsForSelected)="suggestNewCollections(visibleSelectedPaperIds(), String(col['id']))"
              (suggestTopLevelForSelected)="suggestNewCollections(visibleSelectedPaperIds(), null)"
              (findMatchingForSelected)="suggestForSources(visibleSelectedPaperIds())"
              (stopBatchMatch)="stopBatchMatch()"
              (openSelectedInSynth)="openSelectedPapersInSynth()"
              (clearPaperSelection)="clearPaperSelection()"
              (toggleSelectAll)="toggleSelectAll(filteredDetailPapers(), $event)"
              (toggleSelectPaper)="toggleSelectPaper($event.id, $event.checked)"
              (startEditReason)="startEditReason($event)"
              (editingReasonDraftChange)="editingReasonDraft.set($event)"
              (saveReason)="saveCollectionReason($event, col)"
              (cancelReason)="cancelEditReason()"
            >
              <ng-container filterControls>
                <ng-container *ngTemplateOutlet="sourceFilterControls; context: { prefix: 'col' }" />
              </ng-container>
            </lk-collections-detail-papers>
          </div>
        } @else if (detailError()) {
          <div class="detail-wrap">
            <div class="alert row between" role="alert">
              <span>{{ detailError() }}</span>
              @if (selectedId() && selectedId() !== '__unassigned__') {
                <button type="button" class="sm" (click)="loadDetail(selectedId())">Retry</button>
              }
            </div>
          </div>
        } @else if (loading()) {
          <div class="empty-stage">
            <div class="empty-inner">
              <p class="muted">Loading collections…</p>
            </div>
          </div>
        } @else if (loadError()) {
          <div class="empty-stage">
            <div class="empty-inner">
              <div class="alert" role="alert">{{ loadError() }}</div>
              <button type="button" class="primary sm mt-xs" (click)="loadAll()">Retry</button>
            </div>
          </div>
        } @else {
          <div class="empty-stage">
            <div class="empty-inner">
              <h1>Collections</h1>
              <p class="prose muted">
                Organize sources into nested collections and sub-collections with descriptions. Selecting a parent
                collection in Sources, Knowledge, Synth, or Search automatically includes all of its sub-collections.
              </p>
              <div class="row center-row">
                <button type="button" class="primary" (click)="openCreateForm(null)">+ Create your first collection</button>
                @if (allSources().length > 0) {
                  <button
                    type="button"
                    [disabled]="suggestingNew()"
                    (click)="suggestNewCollections(allSourceIds(), null)"
                  >
                    {{ suggestingNew() ? 'Suggesting…' : 'Suggest collections from library' }}
                  </button>
                }
              </div>
            </div>
          </div>
        }
      </main>
    </div>

    <ng-template #sourceFilterControls let-prefix="prefix">
      <div class="row filter-controls">
        <input
          type="search"
          [ngModel]="paperSearch()"
          (ngModelChange)="paperSearch.set($event)"
          [name]="prefix + 'PaperSearch'"
          placeholder="Filter sources…"
          class="paper-filter-in"
          aria-label="Filter sources"
        />
        <select
          [ngModel]="uploadPreset()"
          (ngModelChange)="setUploadPreset($event)"
          [name]="prefix + 'UploadPreset'"
          class="date-select"
          aria-label="Filter by upload date"
        >
          <option value="all">Any upload date</option>
          <option value="today">Uploaded today</option>
          <option value="7d">Uploaded last 7 days</option>
          <option value="30d">Uploaded last 30 days</option>
          <option value="custom">Custom date range…</option>
        </select>
        @if (uploadPreset() === 'custom') {
          <label class="date-bound muted">
            <span>From</span>
            <input
              type="date"
              [ngModel]="uploadFrom()"
              (ngModelChange)="uploadFrom.set($event)"
              [max]="uploadTo() || null"
              [name]="prefix + 'UploadFrom'"
              class="date-in"
              aria-label="Uploaded from date"
            />
          </label>
          <label class="date-bound muted">
            <span>To</span>
            <input
              type="date"
              [ngModel]="uploadTo()"
              (ngModelChange)="uploadTo.set($event)"
              [min]="uploadFrom() || null"
              [name]="prefix + 'UploadTo'"
              class="date-in"
              aria-label="Uploaded to date"
            />
          </label>
        }
        <select
          [ngModel]="sourceSort()"
          (ngModelChange)="sourceSort.set($event)"
          [name]="prefix + 'SourceSort'"
          class="date-select"
          aria-label="Sort sources"
        >
          <option value="default">Default order</option>
          <option value="uploaded_desc">Uploaded (newest)</option>
          <option value="uploaded_asc">Uploaded (oldest)</option>
          <option value="year_desc">Publication year</option>
          <option value="title">Title (A–Z)</option>
        </select>
        @if (hasActiveSourceFilter()) {
          <button type="button" class="ghost sm" (click)="clearSourceFilters()">Clear</button>
        }
      </div>
    </ng-template>
  `,
  styles: [`
    :host { display: block; height: 100%; }
    .col-workspace {
      display: grid;
      grid-template-columns: 270px minmax(0, 1fr);
      height: 100%;
      overflow: hidden;
      background: var(--bg);
    }
    @media (max-width: 900px) {
      .col-workspace {
        grid-template-columns: 210px minmax(0, 1fr);
      }
    }
    @media (max-width: 720px) {
      .col-workspace {
        grid-template-columns: 1fr;
        grid-template-rows: minmax(180px, 34vh) minmax(0, 1fr);
      }
    }
    .col-main {
      height: 100%;
      overflow-y: auto;
      min-width: 0;
    }
    .detail-wrap {
      max-width: 1060px;
      margin: 0 auto;
      padding: 1.35rem 1.75rem 3rem;
      display: flex;
      flex-direction: column;
      gap: 1.1rem;
    }
    .breadcrumbs {
      display: flex;
      align-items: center;
      gap: 0.4rem;
      font-size: 0.82rem;
      margin-bottom: -0.5rem;
    }
    .crumb-btn { font-size: 0.82rem; padding: 0; }
    .crumb-cur { font-weight: 600; color: var(--text); }
    .detail-head { align-items: flex-start; gap: 0.75rem; flex-wrap: wrap; }
    .detail-head h1 { margin: 0 0 0.2rem; }
    .sub-meta-row { gap: 0.4rem 0.85rem; align-items: center; }
    .sub-line { margin: 0; font-size: 0.88rem; }
    .sub-scope-toggle { font-size: 0.82rem; }
    .head-actions { flex-wrap: wrap; }
    .edit-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; }
    .desc-card { padding: 0.85rem 1rem; }
    .desc-text { margin: 0; white-space: pre-wrap; }
    .sec-head { margin-bottom: 0.65rem; flex-wrap: wrap; gap: 0.5rem 0.75rem; }
    .sec-head h2 { margin: 0; font-size: 1.02rem; }
    .sub-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: 0.65rem;
    }
    .sub-card {
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 0.35rem;
      padding: 0.75rem 0.9rem;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      text-align: left;
      min-width: 0;
      white-space: normal;
    }
    .sub-card-top { min-width: 0; gap: 0.4rem; }
    .sub-card-top strong { min-width: 0; overflow-wrap: anywhere; }
    .sub-card-chips { gap: 0.25rem; flex-shrink: 0; }
    .sub-proposed-chip { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; font-weight: 600; }
    .meta-venue-inline { display: none; }
    @media (max-width: 1200px) {
      .col-venue { display: none; }
      .meta-venue-inline { display: inline; }
    }
    .sub-card:hover { border-color: var(--accent); background: var(--surface-2); }
    .sub-desc {
      margin: 0;
      font-size: 0.8rem;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .paper-filter-in { min-height: 30px; font-size: 0.82rem; width: 210px; }
    .col-chk { width: 32px; text-align: center; }
    .title-link { font-weight: 560; color: var(--text); text-decoration: none; }
    .title-link:hover { color: var(--accent); text-decoration: underline; }
    .meta-line { font-size: 0.78rem; margin-top: 0.12rem; }
    .assign-select { min-height: 28px; font-size: 0.78rem; max-width: 190px; }
    .tiny-txt { font-size: 0.74rem; }
    .empty-stage {
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 2rem;
    }
    .empty-inner { max-width: 460px; text-align: center; }
    .center-row { justify-content: center; flex-wrap: wrap; gap: 0.55rem; }
    .filter-bar { margin-bottom: 0.65rem; gap: 0.45rem; flex-wrap: wrap; align-items: center; }
    .filter-controls { gap: 0.4rem; flex-wrap: wrap; align-items: center; }
    .date-select { min-height: 30px; font-size: 0.82rem; padding: 0.2rem 0.45rem; }
    .date-bound { display: inline-flex; align-items: center; gap: 0.3rem; font-size: 0.78rem; }
    .date-in { min-height: 30px; font-size: 0.8rem; padding: 0.15rem 0.35rem; }
    .col-uploaded { font-size: 0.8rem; white-space: nowrap; }
  `],
})
export class CollectionsComponent {
  private readonly api = inject(ApiService);
  private readonly citeModal = inject(CiteModalService, { optional: true });
  private readonly destroyRef = inject(DestroyRef);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  readonly ws = inject(WorkspaceStateService);

  readonly String = String;
  readonly Number = Number;
  readonly Boolean = Boolean;
  readonly Array = Array;
  readonly Set = Set;
  readonly encodeURIComponent = encodeURIComponent;

  private readonly params = toSignal(this.route.paramMap);
  private readonly queryParams = toSignal(this.route.queryParamMap);

  readonly sidebar = viewChild<CollectionsSidebarComponent>('sidebar');

  readonly collections = signal<CollectionNode[]>([]);
  readonly allSources = signal<Record<string, unknown>[]>([]);
  readonly loading = signal(true);
  readonly loadError = signal('');
  readonly createError = signal('');
  readonly detail = signal<Record<string, unknown> | null>(null);
  readonly detailError = signal('');
  readonly selectedId = signal<string>('');
  readonly includeSubcollections = signal<boolean>(true);
  readonly treeFilter = signal<string>('');
  readonly paperSearch = signal<string>('');
  readonly uploadPreset = signal<UploadDatePreset>('all');
  readonly uploadFrom = signal<string>('');
  readonly uploadTo = signal<string>('');
  readonly sourceSort = signal<CollectionSortBy>('default');
  readonly assignSearch = signal<string>('');
  readonly collapsedIds = signal<Set<string>>(new Set());
  readonly selectedPaperIds = signal<Set<string>>(new Set());

  readonly createOpen = signal(false);
  readonly createParentId = signal<string | null>(null);
  readonly editing = signal(false);
  readonly assignOpen = signal(false);
  readonly confirmDelete = signal(false);
  readonly saving = signal(false);
  readonly deleting = signal(false);
  readonly startingBatch = signal(false);
  readonly localBatchJobId = signal('');
  readonly matchProgress = signal<{ current: number; total: number } | null>(null);
  private destroyed = false;
  readonly startingScan = signal(false);
  readonly localScanJobId = signal('');
  readonly localScanningCollectionId = signal('');
  readonly localScanningCollectionName = signal('');
  readonly scanProgress = signal<{ current: number; total: number; matched: number } | null>(null);
  readonly lastScanSummary = signal<ScanSummary | null>(null);

  readonly activeScanJob = computed(() => findRunningCollectionJob(this.ws.runningJobs?.() ?? [], 'scan_collection'));
  readonly activeMatchJob = computed(() => findRunningCollectionJob(this.ws.runningJobs?.() ?? [], 'suggest_collections'));
  readonly scanningCollection = computed(() => this.startingScan() || this.activeScanJob() !== null || Boolean(this.localScanJobId()));
  readonly scanningCollectionId = computed(() => this.activeScanJob()?.meta.collection_id || this.localScanningCollectionId());
  readonly scanningCollectionName = computed(() => this.activeScanJob()?.meta.collection_name || this.localScanningCollectionName());
  readonly suggestingBatch = computed(() => this.startingBatch() || this.activeMatchJob() !== null || Boolean(this.localBatchJobId()));
  readonly suggestingNew = signal(false);
  readonly applyingSuggested = signal(false);
  readonly suggestNewMethod = signal('');
  readonly suggestedNewCols = signal<SuggestedNewCollection[]>([]);
  readonly editingReasonSourceId = signal('');
  readonly editingReasonDraft = signal('');
  readonly savingReason = signal(false);
  readonly busyProposals = signal<Record<string, 'approve' | 'exclude'>>({});

  newName = '';
  newParentId = '';
  newDesc = '';

  editName = '';
  editParentId = '';
  editDesc = '';

  private loadSeq = 0;
  private detailLoadSeq = 0;

  readonly sourceTitleBound = (sid: string): string => this.sourceTitleById(sid);
  readonly paperMetaBound = (src: Record<string, unknown>): string => this.paperMeta(src);
  readonly venueYearBound = (src: Record<string, unknown>): string => this.venueYear(src);
  readonly formatUploadedBound = (src: Record<string, unknown>): string => this.formatUploaded(src);
  readonly formatUploadedFullBound = (src: Record<string, unknown>): string => this.formatUploadedFull(src);

  readonly uploadDateFilter = computed<UploadDateFilter>(() => ({
    preset: this.uploadPreset(),
    fromDate: this.uploadFrom(),
    toDate: this.uploadTo(),
  }));

  readonly hasActiveSourceFilter = computed(
    () => Boolean(this.paperSearch().trim()) || isUploadDateFilterActive(this.uploadDateFilter()),
  );

  readonly unassignedSources = computed(() =>
    this.allSources().filter((s) => {
      const cols = (s['collections'] as string[] | undefined) ?? [];
      return cols.length === 0;
    }),
  );

  readonly filteredUnassignedSources = computed<Record<string, unknown>[]>(() =>
    this.filterAndSortSources(this.unassignedSources(), false),
  );

  readonly unassignedIds = computed(() => this.filteredUnassignedSources().map((s) => String(s['id'])));
  readonly allSourceIds = computed(() => this.allSources().map((s) => String(s['id'])));
  readonly filteredDetailPaperIds = computed(() => this.filteredDetailPapers().map((s) => String(s['id'])));
  readonly selectedSuggestedNewCount = computed(
    () => this.suggestedNewCols().filter((s) => s.selected && s.name.trim()).length,
  );

  readonly visibleTreeNodes = computed<CollectionNode[]>(() => {
    const all = this.collections();
    const q = this.treeFilter().trim().toLowerCase();
    if (q) {
      return all.filter((c) => c.name.toLowerCase().includes(q) || c.path.toLowerCase().includes(q) || c.description.toLowerCase().includes(q));
    }
    const byParent = new Map<string | null, CollectionNode[]>();
    for (const c of all) {
      const key = c.parent_id && all.some((x) => x.id === c.parent_id) ? c.parent_id : null;
      const list = byParent.get(key) ?? [];
      list.push(c);
      byParent.set(key, list);
    }
    for (const list of byParent.values()) {
      list.sort((a, b) => a.name.localeCompare(b.name));
    }
    const out: CollectionNode[] = [];
    const collapsed = this.collapsedIds();
    const visit = (pid: string | null) => {
      for (const node of byParent.get(pid) ?? []) {
        out.push(node);
        if (!collapsed.has(node.id)) {
          visit(node.id);
        }
      }
    };
    visit(null);
    return out;
  });

  readonly detailTotalPapers = computed(() => {
    const d = this.detail();
    const list = (d?.['sources'] as Record<string, unknown>[] | undefined) ?? [];
    return list.length;
  });

  readonly filteredDetailPapers = computed<Record<string, unknown>[]>(() => {
    const d = this.detail();
    const list = (d?.['sources'] as Record<string, unknown>[] | undefined) ?? [];
    return this.filterAndSortSources(list, true);
  });

  readonly proposedSources = computed<Record<string, unknown>[]>(() => {
    const d = this.detail();
    return (d?.['proposed_sources'] as Record<string, unknown>[] | undefined) ?? [];
  });

  private filterAndSortSources(
    list: ReadonlyArray<Record<string, unknown>>,
    includeCollectionMeta: boolean,
  ): Record<string, unknown>[] {
    const tokens = this.paperSearch().trim().toLowerCase().split(/\s+/).filter(Boolean);
    const dateFilter = this.uploadDateFilter();
    const filtered = list.filter((s) => {
      if (!matchesUploadDateFilter(s['created_at'], dateFilter)) return false;
      if (tokens.length === 0) return true;
      const parts = [
        String(s['title'] || ''),
        String(s['slug'] || ''),
        String(s['venue'] || ''),
        s['year'] !== null && s['year'] !== undefined ? String(s['year']) : '',
        ((s['authors'] as string[] | undefined) ?? []).join(' '),
      ];
      if (includeCollectionMeta) {
        parts.push(
          ((s['via_collections'] as string[] | undefined) ?? []).join(' '),
          ((s['collections'] as string[] | undefined) ?? []).join(' '),
          String(s['collection_reason'] || ''),
        );
      }
      const hay = parts.join(' ').toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
    return sortCollectionSources(filtered, this.sourceSort());
  }

  readonly visibleSelectedPaperIds = computed<string[]>(() => {
    const sel = this.selectedPaperIds();
    if (sel.size === 0) return [];
    const visibleList = this.selectedId() === '__unassigned__' ? this.filteredUnassignedSources() : this.filteredDetailPapers();
    return visibleList.map((s) => String(s['id'])).filter((id) => sel.has(id));
  });

  readonly detailSubtreeNames = computed<Set<string>>(() => {
    const col = this.detail();
    const rootId = String(col?.['id'] ?? '');
    const rootName = String(col?.['name'] ?? '');
    const names = new Set<string>();
    if (!rootId || !rootName) return names;
    names.add(rootName);
    const all = this.collections();
    const byParent = new Map<string, CollectionNode[]>();
    for (const c of all) {
      if (c.parent_id) {
        const list = byParent.get(c.parent_id) ?? [];
        list.push(c);
        byParent.set(c.parent_id, list);
      }
    }
    const stack = [rootId];
    const seen = new Set<string>([rootId]);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const ch of byParent.get(cur) ?? []) {
        names.add(ch.name);
        if (!seen.has(ch.id)) {
          seen.add(ch.id);
          stack.push(ch.id);
        }
      }
    }
    return names;
  });

  readonly scannableSourcesForDetail = computed<Record<string, unknown>[]>(() => {
    const treeNames = this.detailSubtreeNames();
    if (treeNames.size === 0) return [];
    return this.allSources().filter((s) => {
      const cols = (s['collections'] as string[] | undefined) ?? [];
      return !cols.some((c) => treeNames.has(c));
    });
  });

  readonly assignableSources = computed<Record<string, unknown>[]>(() => {
    const colName = String(this.detail()?.['name'] ?? '');
    if (!colName) return [];
    const tokens = this.assignSearch().trim().toLowerCase().split(/\s+/).filter(Boolean);
    return this.allSources().filter((s) => {
      const cols = (s['collections'] as string[] | undefined) ?? [];
      if (cols.includes(colName)) return false;
      if (tokens.length === 0) return true;
      const hay = [
        String(s['title'] || ''),
        String(s['slug'] || ''),
        String(s['venue'] || ''),
        s['year'] !== null && s['year'] !== undefined ? String(s['year']) : '',
        ((s['authors'] as string[] | undefined) ?? []).join(' '),
        cols.join(' '),
      ].join(' ').toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  });

  readonly allUnassignedSelected = computed(() => {
    const list = this.filteredUnassignedSources();
    const sel = this.selectedPaperIds();
    return list.length > 0 && list.every((s) => sel.has(String(s['id'])));
  });

  readonly allDetailSelected = computed(() => {
    const list = this.filteredDetailPapers();
    const sel = this.selectedPaperIds();
    return list.length > 0 && list.every((s) => sel.has(String(s['id'])));
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
    });

    watchEventsJobEvents(this.events, (evWrap) => {
      const ev = evWrap.event;
      const et = String(ev['t'] ?? '');
      const scanId = this.activeScanJob()?.id || this.localScanJobId();
      const batchId = this.activeMatchJob()?.id || this.localBatchJobId();
      if (et === 'done' || et === 'stopped' || et === 'error') {
        if (scanId && evWrap.job_id === scanId) {
          const sp = this.scanProgress();
          const colId = this.scanningCollectionId();
          const colName = this.scanningCollectionName();
          this.localScanJobId.set('');
          this.localScanningCollectionId.set('');
          this.localScanningCollectionName.set('');
          this.scanProgress.set(null);
          if (sp && sp.matched > 0 && colId) {
            this.lastScanSummary.set({
              collectionId: colId,
              collectionName: colName,
              matched: sp.matched,
              scanned: sp.current,
              stopped: et === 'stopped',
            });
          }
          void this.ws.refresh();
        } else if (batchId && evWrap.job_id === batchId) {
          this.localBatchJobId.set('');
          this.matchProgress.set(null);
          void this.ws.refresh();
        }
        return;
      }
      if (et !== 'progress') return;
      const cur = Number(ev['current'] ?? 0);
      const tot = Number(ev['total'] ?? 0);
      const matched = Number(ev['matched'] ?? 0);
      if (!Number.isFinite(cur) || !Number.isFinite(tot) || tot <= 0) return;
      if (evWrap.job_id === scanId || ev['collection_id']) {
        this.scanProgress.set({ current: cur, total: tot, matched: Number.isFinite(matched) ? matched : 0 });
        if (!this.localScanJobId()) this.localScanJobId.set(evWrap.job_id);
        if (!this.localScanningCollectionId() && ev['collection_id']) {
          this.localScanningCollectionId.set(String(ev['collection_id']));
        }
        if (!this.localScanningCollectionName() && ev['collection_name']) {
          this.localScanningCollectionName.set(String(ev['collection_name']));
        }
      } else if (evWrap.job_id === batchId) {
        this.matchProgress.set({ current: cur, total: tot });
        if (!this.localBatchJobId()) this.localBatchJobId.set(evWrap.job_id);
      }
    });

    effect(() => {
      const jobs = this.ws.jobs?.() ?? [];
      const activeScan = this.activeScanJob();
      if (activeScan && !untracked(() => this.localScanJobId())) {
        this.localScanJobId.set(activeScan.id);
        if (activeScan.meta.collection_id) this.localScanningCollectionId.set(activeScan.meta.collection_id);
        if (activeScan.meta.collection_name) this.localScanningCollectionName.set(activeScan.meta.collection_name);
      }
      const activeBatch = this.activeMatchJob();
      if (activeBatch && !untracked(() => this.localBatchJobId())) {
        this.localBatchJobId.set(activeBatch.id);
      }
      const scanId = this.localScanJobId();
      if (scanId) {
        const row = jobs.find((j) => String(j['id'] ?? '') === scanId);
        if (row && String(row['status'] ?? '') !== 'running') {
          const sp = untracked(() => this.scanProgress());
          const colId = untracked(() => this.localScanningCollectionId());
          const colName = untracked(() => this.localScanningCollectionName());
          this.localScanJobId.set('');
          this.localScanningCollectionId.set('');
          this.localScanningCollectionName.set('');
          this.scanProgress.set(null);
          if (sp && sp.matched > 0 && colId) {
            this.lastScanSummary.set({
              collectionId: colId,
              collectionName: colName,
              matched: sp.matched,
              scanned: sp.current,
              stopped: String(row['status'] ?? '') === 'stopped',
            });
          }
        }
      } else if (!activeScan && !untracked(() => this.startingScan())) {
        if (untracked(() => this.scanProgress())) this.scanProgress.set(null);
      }
      const batchId = this.localBatchJobId();
      if (batchId) {
        const row = jobs.find((j) => String(j['id'] ?? '') === batchId);
        if (row && String(row['status'] ?? '') !== 'running') {
          this.localBatchJobId.set('');
          this.matchProgress.set(null);
        }
      } else if (!activeBatch && !untracked(() => this.startingBatch())) {
        if (untracked(() => this.matchProgress())) this.matchProgress.set(null);
      }
    });

    effect(() => {
      const pid = this.params()?.get('id') ?? '';
      const qView = this.queryParams()?.get('view') ?? '';
      const cur = untracked(() => this.selectedId());
      if (pid) {
        if (pid !== cur) {
          this.selectedId.set(pid);
          this.paperSearch.set('');
          this.editing.set(false);
          this.confirmDelete.set(false);
          this.assignOpen.set(false);
          this.cancelEditReason();
          this.selectedPaperIds.set(new Set());
          if (pid !== '__unassigned__') void this.loadDetail(pid);
        }
      } else if (qView === 'unassigned') {
        if (cur !== '__unassigned__') {
          ++this.detailLoadSeq;
          this.selectedId.set('__unassigned__');
          this.detail.set(null);
          this.paperSearch.set('');
          this.editing.set(false);
          this.confirmDelete.set(false);
          this.assignOpen.set(false);
          this.cancelEditReason();
          this.selectedPaperIds.set(new Set());
        }
      } else {
        const list = untracked(() => this.collections());
        const target = list.length > 0 ? list[0].id : '';
        if (cur !== target) {
          ++this.detailLoadSeq;
          this.selectedId.set(target);
          this.paperSearch.set('');
          this.editing.set(false);
          this.confirmDelete.set(false);
          this.assignOpen.set(false);
          this.cancelEditReason();
          this.selectedPaperIds.set(new Set());
          if (target) void this.loadDetail(target);
          else this.detail.set(null);
        }
      }
    });

    watchEventsTables(this.events, COLLECTIONS_SSE_TABLES, () => void this.loadAll(), {
      loadImmediately: true,
    });
  }

  @HostListener('document:keydown.escape', ['$event'])
  onEscape(ev: Event): void {
    if (this.editingReasonSourceId()) {
      ev.preventDefault();
      this.cancelEditReason();
      return;
    }
    if (this.createOpen()) {
      ev.preventDefault();
      this.closeCreateForm();
      return;
    }
    if (this.editing()) {
      ev.preventDefault();
      this.editing.set(false);
      return;
    }
    if (this.confirmDelete()) {
      ev.preventDefault();
      this.confirmDelete.set(false);
    }
  }

  async loadAll(): Promise<void> {
    if (this.destroyed) return;
    const seq = ++this.loadSeq;
    this.loadError.set('');
    let detailPromise: Promise<void> | null = null;
    try {
      const [colsRes, srcsRes] = await Promise.all([
        this.api.client.GET('/api/collections'),
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
      ]);
      if (this.destroyed || seq !== this.loadSeq) return;
      const colsErr = (colsRes as { error?: unknown }).error;
      if (colsErr) {
        this.loadError.set(extractError(colsErr, 'Could not load collections'));
      } else if (colsRes.data) {
        const raw = colsRes.data as Record<string, unknown>[];
        const nodes: CollectionNode[] = raw.map((c) => ({
          id: String(c['id'] ?? ''),
          parent_id: c['parent_id'] ? String(c['parent_id']) : null,
          name: String(c['name'] ?? ''),
          path: String(c['path'] || c['name'] || ''),
          description: String(c['description'] ?? ''),
          depth: Number(c['depth'] ?? 1),
          child_count: Number(c['child_count'] ?? 0),
          direct_count: Number(c['direct_count'] ?? c['source_count'] ?? 0),
          total_count: Number(c['total_count'] ?? c['source_count'] ?? 0),
          direct_proposed_count: Number(c['direct_proposed_count'] ?? 0),
          proposed_count: Number(c['proposed_count'] ?? 0),
          updated_at: String(c['updated_at'] ?? ''),
        }));
        this.collections.set(nodes);
        const cur = this.selectedId();
        if (!cur && nodes.length > 0) {
          this.selectedId.set(nodes[0].id);
          detailPromise = this.loadDetail(nodes[0].id);
        } else if (cur && cur !== '__unassigned__') {
          if (nodes.some((n) => n.id === cur)) {
            detailPromise = this.loadDetail(cur);
          } else if (nodes.length > 0) {
            this.selectedId.set(nodes[0].id);
            void this.router.navigate(['/collections', nodes[0].id], { replaceUrl: true });
            detailPromise = this.loadDetail(nodes[0].id);
          } else {
            this.selectedId.set('');
            this.detail.set(null);
            this.detailError.set('');
            void this.router.navigate(['/collections'], { replaceUrl: true });
          }
        }
      }
      const srcsErr = (srcsRes as { error?: unknown }).error;
      if (srcsErr && !this.loadError()) {
        this.loadError.set(extractError(srcsErr, 'Could not load sources'));
      } else if (srcsRes.data) {
        this.allSources.set(srcsRes.data as Record<string, unknown>[]);
      }
      this.pruneSelectedPapers();
    } catch (err) {
      if (this.destroyed || seq !== this.loadSeq) return;
      this.loadError.set(extractError(err, 'Could not load collections'));
    } finally {
      if (!this.destroyed && seq === this.loadSeq) this.loading.set(false);
    }
    if (detailPromise && !this.destroyed) {
      await detailPromise;
    }
  }

  private pruneSelectedPapers(): void {
    const visibleIds = new Set(
      (this.selectedId() === '__unassigned__' ? this.filteredUnassignedSources() : this.filteredDetailPapers())
        .map((s) => String(s['id'])),
    );
    this.selectedPaperIds.update((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (visibleIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }

  async loadDetail(id: string): Promise<void> {
    const seq = ++this.detailLoadSeq;
    this.detailError.set('');
    if (!id || id === '__unassigned__') {
      this.detail.set(null);
      return;
    }
    if (String(this.detail()?.['id'] ?? '') !== id) {
      this.detail.set(null);
    }
    try {
      const res = await this.api.client.GET('/api/collections/{ref}', {
        params: { path: { ref: id }, query: { include_subcollections: this.includeSubcollections() } },
      });
      if (this.destroyed || seq !== this.detailLoadSeq || this.selectedId() !== id) return;
      if (res.error || !res.data) {
        const msg = extractError(res.error, 'Could not load collection');
        this.detail.set(null);
        this.detailError.set(msg);
        this.toast.show(msg, 'error');
        return;
      }
      this.detail.set(res.data as Record<string, unknown>);
      this.pruneSelectedPapers();
    } catch {
      if (this.destroyed || seq !== this.detailLoadSeq || this.selectedId() !== id) return;
      const msg = 'Could not load collection — network error';
      this.detail.set(null);
      this.detailError.set(msg);
      this.toast.show(msg, 'error');
    }
  }

  selectCollection(id: string): void {
    this.selectedId.set(id);
    this.detailError.set('');
    this.paperSearch.set('');
    this.editing.set(false);
    this.confirmDelete.set(false);
    this.assignOpen.set(false);
    this.cancelEditReason();
    this.selectedPaperIds.set(new Set());
    void this.router.navigate(['/collections', id]);
    void this.loadDetail(id);
  }

  selectUnassigned(): void {
    ++this.detailLoadSeq;
    this.selectedId.set('__unassigned__');
    this.detail.set(null);
    this.cancelEditReason();
    this.detailError.set('');
    this.paperSearch.set('');
    this.editing.set(false);
    this.confirmDelete.set(false);
    this.assignOpen.set(false);
    this.selectedPaperIds.set(new Set());
    void this.router.navigate(['/collections'], { queryParams: { view: 'unassigned' } });
  }

  isCollapsed(id: string): boolean {
    return this.collapsedIds().has(id);
  }

  toggleExpand(id: string, ev: Event): void {
    ev.stopPropagation();
    this.collapsedIds.update((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  setUploadPreset(preset: UploadDatePreset): void {
    this.uploadPreset.set(preset);
    if (preset !== 'custom') {
      this.uploadFrom.set('');
      this.uploadTo.set('');
    }
  }

  clearSourceFilters(): void {
    this.paperSearch.set('');
    this.uploadPreset.set('all');
    this.uploadFrom.set('');
    this.uploadTo.set('');
  }

  formatUploaded(src: Record<string, unknown>): string {
    return formatDate(src['created_at'] as string | null | undefined) || '—';
  }

  formatUploadedFull(src: Record<string, unknown>): string {
    return formatDateTime(src['created_at'] as string | null | undefined) || '';
  }

  toggleIncludeSub(checked: boolean): void {
    this.includeSubcollections.set(checked);
    const id = this.selectedId();
    if (id && id !== '__unassigned__') void this.loadDetail(id);
  }

  openCreateForm(parentId: string | null): void {
    this.createParentId.set(parentId);
    this.newParentId = parentId ?? '';
    this.newName = '';
    this.newDesc = '';
    this.createError.set('');
    this.createOpen.set(true);
    queueMicrotask(() => this.sidebar()?.focusCreateInput());
  }

  closeCreateForm(): void {
    this.createOpen.set(false);
    this.createError.set('');
  }

  async submitCreate(): Promise<void> {
    const name = this.newName.trim();
    if (!name || this.saving()) return;
    const duplicate = this.collections().find((c) => c.name.trim().toLowerCase() === name.toLowerCase());
    if (duplicate) {
      const msg = `A collection named "${duplicate.name}" already exists.`;
      this.createError.set(msg);
      this.toast.show(msg, 'error');
      return;
    }
    this.createError.set('');
    this.saving.set(true);
    try {
      const res = await this.api.client.POST('/api/collections', {
        body: {
          name,
          description: this.newDesc.trim(),
          parent_id: this.newParentId || null,
        },
      });
      if (res.error || !res.data) {
        const msg = extractError(res.error, 'Could not create collection');
        this.createError.set(msg);
        this.toast.show(msg, 'error');
        return;
      }
      const created = res.data as Record<string, unknown>;
      this.createOpen.set(false);
      this.createError.set('');
      this.toast.show(`Collection "${name}" created`, 'success');
      await this.loadAll();
      if (created['id']) this.selectCollection(String(created['id']));
    } finally {
      this.saving.set(false);
    }
  }

  startEdit(col: Record<string, unknown>): void {
    if (this.editing()) {
      this.editing.set(false);
      return;
    }
    this.editName = String(col['name'] ?? '');
    this.editDesc = String(col['description'] ?? '');
    this.editParentId = col['parent_id'] ? String(col['parent_id']) : '';
    this.editing.set(true);
  }

  eligibleParents(selfId: string): CollectionNode[] {
    const all = this.collections();
    const byParent = new Map<string, string[]>();
    for (const c of all) {
      if (c.parent_id) {
        const list = byParent.get(c.parent_id) ?? [];
        list.push(c.id);
        byParent.set(c.parent_id, list);
      }
    }
    const blocked = new Set<string>([selfId]);
    const stack = [selfId];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const ch of byParent.get(cur) ?? []) {
        if (!blocked.has(ch)) {
          blocked.add(ch);
          stack.push(ch);
        }
      }
    }
    return all.filter((c) => !blocked.has(c.id));
  }

  async saveEdit(col: Record<string, unknown>): Promise<void> {
    const id = String(col['id']);
    if (!this.editName.trim() || this.saving()) return;
    this.saving.set(true);
    try {
      const res = await this.api.client.PATCH('/api/collections/{ref}', {
        params: { path: { ref: id } },
        body: {
          name: this.editName.trim(),
          description: this.editDesc.trim(),
          parent_id: this.editParentId || null,
          clear_parent: !this.editParentId,
        },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Update failed'), 'error');
        return;
      }
      this.editing.set(false);
      this.toast.show('Collection updated', 'success');
      await this.loadAll();
    } finally {
      this.saving.set(false);
    }
  }

  async deleteCurrent(col: Record<string, unknown>): Promise<void> {
    const id = String(col['id']);
    if (this.scanningCollectionId() === id) {
      this.stopCollectionScan();
    }
    this.deleting.set(true);
    try {
      const res = await this.api.client.DELETE('/api/collections/{ref}', { params: { path: { ref: id } } });
      if (res.error) {
        this.toast.show('Delete failed', 'error');
        return;
      }
      this.confirmDelete.set(false);
      this.toast.show(`Deleted "${String(col['name'])}"`, 'info');
      ++this.detailLoadSeq;
      this.selectedId.set('');
      this.detail.set(null);
      await this.router.navigate(['/collections']);
      await this.loadAll();
    } catch (err) {
      this.toast.show(extractError(err, 'Delete failed'), 'error');
    } finally {
      this.deleting.set(false);
    }
  }

  openProposedInReader(src: Record<string, unknown>): void {
    const ref = String(src['slug'] || src['id'] || '').trim();
    if (!ref) return;
    this.citeModal?.openSource(ref);
  }

  async resolveProposedAddition(
    src: Record<string, unknown>,
    decision: 'approve' | 'exclude',
  ): Promise<void> {
    const proposalId = String(src['proposal_id'] ?? '').trim();
    const targetColId = String(src['target_collection_id'] || this.detail()?.['id'] || '').trim();
    const targetColName = String(src['target_collection_name'] || this.detail()?.['name'] || '').trim();
    if (!proposalId || !targetColId) return;
    const key = `${proposalId}:${targetColId}`;
    if (this.busyProposals()[key]) return;
    this.busyProposals.update((m) => ({ ...m, [key]: decision }));
    try {
      const res = await this.api.client.POST('/api/collections/{ref}/proposals/{proposal_id}', {
        params: { path: { ref: targetColId, proposal_id: proposalId } },
        body: { decision },
      });
      if (this.destroyed) {
        void this.ws.refresh();
        return;
      }
      if (res.error) {
        this.toast.show(
          extractError(res.error, decision === 'approve' ? 'Approve failed' : 'Exclude failed'),
          'error',
        );
        await Promise.all([this.loadAll(), this.ws.refresh()]);
        return;
      }
      const label = String(src['title'] || src['slug'] || 'Source');
      if (decision === 'approve') {
        this.toast.show(`Added “${label}” to “${targetColName || 'collection'}”`, 'success');
      } else {
        this.toast.show(`Excluded “${label}” from “${targetColName || 'collection'}”`, 'info');
      }
      await Promise.all([this.loadAll(), this.ws.refresh()]);
      queueMicrotask(() => {
        if (this.destroyed) return;
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        if (!active || active === document.body) {
          const nextBtn = document.querySelector<HTMLElement>(
            'lk-collections-proposed-papers button.primary, lk-collections-detail-papers h2',
          );
          if (nextBtn && typeof nextBtn.focus === 'function') nextBtn.focus();
        }
      });
    } catch (err) {
      if (!this.destroyed) {
        this.toast.show(
          extractError(err, decision === 'approve' ? 'Approve failed' : 'Exclude failed'),
          'error',
        );
      }
    } finally {
      this.busyProposals.update((m) => {
        if (!(key in m)) return m;
        const next = { ...m };
        delete next[key];
        return next;
      });
    }
  }

  async addPaperToCurrent(src: Record<string, unknown>, col: Record<string, unknown>): Promise<void> {
    const cur = new Set<string>((src['collections'] as string[] | undefined) ?? []);
    cur.add(String(col['name']));
    try {
      const res = await this.api.client.PUT('/api/sources/{ref}/collections', {
        params: { path: { ref: String(src['id']) } },
        body: { collections: Array.from(cur) },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Assign failed'), 'error');
        return;
      }
      this.toast.show(`Added to "${String(col['name'])}"`, 'success');
      await this.loadAll();
    } catch (err) {
      this.toast.show(extractError(err, 'Assign failed'), 'error');
    }
  }

  async removePaperFromCurrent(src: Record<string, unknown>, col: Record<string, unknown>): Promise<void> {
    const cur = ((src['collections'] as string[] | undefined) ?? []).filter((c) => c !== String(col['name']));
    try {
      const res = await this.api.client.PUT('/api/sources/{ref}/collections', {
        params: { path: { ref: String(src['id']) } },
        body: { collections: cur },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Remove failed'), 'error');
        return;
      }
      this.toast.show(`Removed from "${String(col['name'])}"`, 'info');
      await this.loadAll();
    } catch (err) {
      this.toast.show(extractError(err, 'Remove failed'), 'error');
    }
  }

  sourceCollectionReason(src: Record<string, unknown>): string {
    return String(src['collection_reason'] ?? '').trim();
  }

  startEditReason(src: Record<string, unknown>): void {
    this.editingReasonSourceId.set(String(src['id'] ?? ''));
    this.editingReasonDraft.set(String(src['direct_reason'] || src['collection_reason'] || ''));
  }

  cancelEditReason(): void {
    this.editingReasonSourceId.set('');
    this.editingReasonDraft.set('');
  }

  private isCollectionStillActive(colId: string): boolean {
    const sel = this.selectedId();
    if (sel) return sel === colId;
    return String(this.detail()?.['id'] ?? '') === colId;
  }

  async saveCollectionReason(src: Record<string, unknown>, col: Record<string, unknown>): Promise<void> {
    const colId = String(col['id'] ?? '');
    const srcId = String(src['id'] ?? '');
    if (!colId || !srcId || this.savingReason()) return;
    this.savingReason.set(true);
    try {
      const res = await this.api.client.PATCH('/api/collections/{ref}/sources/{source_ref}', {
        params: { path: { ref: colId, source_ref: srcId } },
        body: { reason: this.editingReasonDraft().trim() },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Failed to save relevance note'), 'error');
        return;
      }
      if (this.isCollectionStillActive(colId) && this.editingReasonSourceId() === srcId) {
        this.cancelEditReason();
      }
      this.toast.show('Relevance note saved', 'success');
      if (this.isCollectionStillActive(colId)) {
        await this.loadDetail(colId);
      }
    } catch (err) {
      this.toast.show(extractError(err, 'Failed to save relevance note'), 'error');
    } finally {
      this.savingReason.set(false);
    }
  }

  async quickAssignToCollection(src: Record<string, unknown>, colName: string): Promise<void> {
    if (!colName) return;
    const cur = new Set<string>((src['collections'] as string[] | undefined) ?? []);
    cur.add(colName);
    const res = await this.api.client.PUT('/api/sources/{ref}/collections', {
      params: { path: { ref: String(src['id']) } },
      body: { collections: Array.from(cur) },
    });
    if (res.error) {
      this.toast.show('Assign failed', 'error');
      return;
    }
    this.toast.show(`Assigned to "${colName}"`, 'success');
    await this.loadAll();
  }

  stopBatchMatch(): void {
    const jobId = this.activeMatchJob()?.id || this.localBatchJobId();
    if (!jobId) return;
    void stopCollectionJob(this.api, this.toast, jobId, () => this.ws.refreshJobs()).then((ok) => {
      if (ok) {
        this.localBatchJobId.set('');
        this.matchProgress.set(null);
      }
    });
  }

  stopCollectionScan(): void {
    const jobId = this.activeScanJob()?.id || this.localScanJobId();
    if (!jobId) return;
    const sp = this.scanProgress();
    const colId = this.scanningCollectionId();
    const colName = this.scanningCollectionName();
    void stopCollectionJob(this.api, this.toast, jobId, () => this.ws.refreshJobs?.() ?? Promise.resolve()).then((ok) => {
      if (ok) {
        this.localScanJobId.set('');
        this.localScanningCollectionId.set('');
        this.localScanningCollectionName.set('');
        this.scanProgress.set(null);
        if (sp && sp.matched > 0 && colId) {
          this.lastScanSummary.set({
            collectionId: colId,
            collectionName: colName,
            matched: sp.matched,
            scanned: sp.current,
            stopped: true,
          });
        }
      }
    });
  }

  async scanLibraryForCollection(col: Record<string, unknown>): Promise<void> {
    const colId = String(col['id'] ?? '');
    const colName = String(col['name'] ?? '');
    const candidates = this.scannableSourcesForDetail().map((s) => String(s['id']));
    if (!colId || candidates.length === 0 || this.scanningCollection()) return;
    this.startingScan.set(true);
    this.localScanningCollectionId.set(colId);
    this.localScanningCollectionName.set(colName);
    this.lastScanSummary.set(null);
    try {
      const res = await this.api.client.POST('/api/collections/{ref}/scan-sources', {
        params: { path: { ref: colId } },
        body: { source_ids: candidates, background: true },
      });
      if (this.destroyed) return;
      if (res.error || !res.data) {
        this.localScanningCollectionId.set('');
        this.localScanningCollectionName.set('');
        this.toast.show(extractError(res.error, 'Scan failed'), 'error');
        return;
      }
      const d = res.data as Record<string, unknown>;
      const jid = String(d['id'] ?? '').trim();
      const alreadyRunning = Boolean(d['already_running']);
      if (jid) this.localScanJobId.set(jid);
      if (!alreadyRunning && !this.scanProgress()) {
        this.scanProgress.set({ current: 0, total: candidates.length, matched: 0 });
      }
      await (this.ws.refreshJobs?.() ?? Promise.resolve());
      if (this.destroyed) return;
      this.toast.show(
        alreadyRunning
          ? `Already scanning “${colName}” — track progress on Desk`
          : `Started scanning “${colName}” (${candidates.length} ${candidates.length === 1 ? 'source' : 'sources'}) — track progress on Desk`,
        alreadyRunning ? 'info' : 'success',
      );
    } catch (err) {
      if (!this.destroyed) {
        this.localScanningCollectionId.set('');
        this.localScanningCollectionName.set('');
        this.toast.show(extractError(err, 'Scan failed'), 'error');
      }
    } finally {
      this.startingScan.set(false);
    }
  }

  async suggestForSources(sourceIds: string[]): Promise<void> {
    if (sourceIds.length === 0 || this.suggestingBatch()) return;
    this.startingBatch.set(true);
    try {
      await startSuggestCollectionsJob({
        api: this.api,
        toast: this.toast,
        sourceIds,
        isDestroyed: () => this.destroyed,
        onStarted: (jobId, alreadyRunning) => {
          this.localBatchJobId.set(jobId);
          if (!alreadyRunning && !this.matchProgress()) {
            this.matchProgress.set({ current: 0, total: sourceIds.length });
          }
        },
        onRefreshJobs: () => this.ws.refreshJobs?.() ?? Promise.resolve(),
        errorFallback: 'Suggestion failed',
      });
    } finally {
      this.startingBatch.set(false);
    }
  }

  async suggestNewCollections(sourceIds: string[], parentId: string | null): Promise<void> {
    if (sourceIds.length === 0 || this.suggestingNew()) return;
    this.suggestingNew.set(true);
    try {
      const res = await this.api.client.POST('/api/collections/suggest-new', {
        body: { source_ids: sourceIds, parent_id: parentId },
      });
      if (res.error || !res.data) {
        this.toast.show(extractError(res.error, 'Could not suggest collections'), 'error');
        return;
      }
      const d = res.data as Record<string, unknown>;
      const raw = (d['suggestions'] as Record<string, unknown>[] | undefined) ?? [];
      const method = String(d['method'] ?? '');
      const model = d['model'] ? String(d['model']) : '';
      this.suggestNewMethod.set(method === 'opencode' && model ? `AI (${model})` : method);
      const list: SuggestedNewCollection[] = raw.map((s, idx) => ({
        key: `sug-${idx}-${Date.now()}`,
        selected: true,
        name: String(s['name'] ?? ''),
        parent_id: s['parent_id'] ? String(s['parent_id']) : '',
        description: String(s['description'] ?? ''),
        source_ids: Array.isArray(s['source_ids']) ? (s['source_ids'] as unknown[]).map(String) : [],
        reason: String(s['reason'] ?? ''),
      }));
      this.suggestedNewCols.set(list);
      if (list.length === 0) {
        this.toast.show('No new collections suggested for the selected sources', 'info');
      }
    } finally {
      this.suggestingNew.set(false);
    }
  }

  updateSuggestedNew(key: string, patch: Partial<SuggestedNewCollection>): void {
    this.suggestedNewCols.update((list) => list.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  }

  removeSourceFromSuggested(key: string, sid: string): void {
    this.suggestedNewCols.update((list) =>
      list.map((s) => (s.key === key ? { ...s, source_ids: s.source_ids.filter((x) => x !== sid) } : s)),
    );
  }

  dismissSuggestedNew(): void {
    this.suggestedNewCols.set([]);
    this.suggestNewMethod.set('');
  }

  sourceTitleById(sid: string): string {
    const hit = this.allSources().find((s) => String(s['id']) === sid);
    if (!hit) return sid;
    const t = String(hit['title'] || hit['slug'] || sid);
    return t.length > 42 ? `${t.slice(0, 42)}…` : t;
  }

  async applySuggestedNewCollections(): Promise<void> {
    const picks = this.suggestedNewCols().filter((s) => s.selected && s.name.trim());
    if (picks.length === 0 || this.applyingSuggested()) return;
    this.applyingSuggested.set(true);
    try {
      const addBySource = new Map<string, Set<string>>();
      const errors: string[] = [];
      let createdCount = 0;
      let assignErrors = 0;
      let firstCreatedId = '';
      const existingNames = new Set(this.collections().map((c) => c.name.trim().toLowerCase()));
      for (const sug of picks) {
        const name = sug.name.trim();
        if (existingNames.has(name.toLowerCase())) {
          errors.push(`A collection named "${name}" already exists`);
          continue;
        }
        const res = await this.api.client.POST('/api/collections', {
          body: {
            name,
            description: sug.description.trim(),
            parent_id: sug.parent_id || null,
          },
        });
        if (res.error || !res.data) {
          const msg = extractError(res.error, `Failed to create "${name}"`);
          errors.push(msg);
          continue;
        }
        existingNames.add(name.toLowerCase());
        createdCount += 1;
        const created = res.data as Record<string, unknown>;
        if (!firstCreatedId && created['id']) firstCreatedId = String(created['id']);
        for (const sid of sug.source_ids) {
          const set = addBySource.get(sid) ?? new Set<string>();
          set.add(name);
          addBySource.set(sid, set);
        }
      }
      for (const [sid, newNames] of addBySource.entries()) {
        const src = this.allSources().find((s) => String(s['id']) === sid);
        const cur = new Set<string>(((src?.['collections'] as string[] | undefined) ?? []).map(String));
        for (const n of newNames) cur.add(n);
        const putRes = await this.api.client.PUT('/api/sources/{ref}/collections', {
          params: { path: { ref: sid } },
          body: { collections: Array.from(cur) },
        });
        if (putRes.error) assignErrors += 1;
      }
      if (createdCount === 0) {
        this.toast.show(errors[0] || 'Could not create collections', 'error');
        return;
      }
      this.dismissSuggestedNew();
      this.clearPaperSelection();
      if (errors.length > 0 || assignErrors > 0) {
        const detail = errors.length > 0 ? `${errors.length} failed (${errors[0]})` : `${assignErrors} assignment(s) failed`;
        this.toast.show(`Created ${createdCount} collection(s), but ${detail}`, 'error');
      } else {
        this.toast.show(`Created ${createdCount} collection(s)`, 'success');
      }
      await Promise.all([this.loadAll(), this.ws.refresh()]);
      if (firstCreatedId) this.selectCollection(firstCreatedId);
    } finally {
      this.applyingSuggested.set(false);
    }
  }

  openInSynth(colName: string): void {
    void this.router.navigate(['/synth'], { queryParams: { collection: colName } });
  }

  openSelectedPapersInSynth(): void {
    const ids = this.visibleSelectedPaperIds();
    if (ids.length === 0) return;
    void this.router.navigate(['/synth'], { queryParams: { sources: ids.join(',') } });
  }

  clearPaperSelection(): void {
    this.selectedPaperIds.set(new Set());
  }

  toggleSelectPaper(id: string, checked: boolean): void {
    this.selectedPaperIds.update((set) => {
      const next = new Set(set);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  toggleSelectAll(list: Record<string, unknown>[], checked: boolean): void {
    this.selectedPaperIds.update((set) => {
      const next = new Set(set);
      for (const s of list) {
        if (checked) next.add(String(s['id']));
        else next.delete(String(s['id']));
      }
      return next;
    });
  }

  ancestors(col: Record<string, unknown>): Record<string, unknown>[] {
    return (col['ancestors'] as Record<string, unknown>[] | undefined) ?? [];
  }

  childCollections(col: Record<string, unknown>): Record<string, unknown>[] {
    return (col['children'] as Record<string, unknown>[] | undefined) ?? [];
  }

  viaCollections(src: Record<string, unknown>): string[] {
    return (src['via_collections'] as string[] | undefined) ?? [];
  }

  paperMeta(src: Record<string, unknown>): string {
    return [formatAuthorsShort(src['authors'], { arrayOnly: true }), String(src['slug'] || '')].filter(Boolean).join(' · ');
  }

  venueYear(src: Record<string, unknown>): string {
    return [String(src['venue'] || ''), src['year'] ? String(src['year']) : ''].filter(Boolean).join(' · ') || '—';
  }
}

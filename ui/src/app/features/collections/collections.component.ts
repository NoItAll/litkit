import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, ElementRef, HostListener, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ApiService } from '../../core/api.service';
import {
  CollectionSortBy,
  UploadDateFilter,
  UploadDatePreset,
  isUploadDateFilterActive,
  matchesUploadDateFilter,
  sortCollectionSources,
} from '../../core/collection-filter';
import { formatDate, formatDateTime } from '../../core/date-format';
import { EventsService } from '../../core/events.service';
import { ToastService } from '../../core/toast.service';
import { extractError, formatAuthorsShort } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';

const COLLECTIONS_SSE_TABLES = new Set(['collections', 'sources', 'source_collections', 'proposals']);

interface CollectionNode {
  id: string;
  parent_id: string | null;
  name: string;
  path: string;
  description: string;
  depth: number;
  child_count: number;
  direct_count: number;
  total_count: number;
  updated_at: string;
}

interface SuggestedNewCollection {
  key: string;
  selected: boolean;
  name: string;
  parent_id: string;
  description: string;
  source_ids: string[];
  reason: string;
}

@Component({
  selector: 'lk-collections',
  standalone: true,
  imports: [FormsModule, NgTemplateOutlet, RouterLink, OwnerBadgeComponent],
  template: `
    <div class="col-workspace">
      <aside class="col-sidebar" aria-label="Collections tree">
        <div class="side-top">
          <div class="row between">
            <h2>Collections</h2>
            <button type="button" class="primary sm" (click)="openCreateForm(null)">+ New</button>
          </div>
          <input
            type="search"
            [ngModel]="treeFilter()"
            (ngModelChange)="treeFilter.set($event)"
            name="colTreeFilter"
            placeholder="Filter collections…"
            class="side-search"
            aria-label="Filter collections"
          />
        </div>

        @if (createOpen()) {
          <form class="create-box" (ngSubmit)="submitCreate()">
            <div class="row between">
              <strong>{{ createParentId() ? 'New Sub-collection' : 'New Collection' }}</strong>
              <button type="button" class="ghost sm" (click)="closeCreateForm()">✕</button>
            </div>
            <input
              #createNameInput
              type="text"
              [(ngModel)]="newName"
              (ngModelChange)="createError.set('')"
              name="cNewName"
              placeholder="Collection name…"
              required
            />
            @if (createError()) {
              <div class="alert field-alert" role="alert">{{ createError() }}</div>
            }
            <select [(ngModel)]="newParentId" name="cNewParent" aria-label="Parent collection">
              <option value="">Top-level (no parent)</option>
              @for (c of collections(); track c.id) {
                <option [value]="c.id">{{ c.path }}</option>
              }
            </select>
            <textarea
              [(ngModel)]="newDesc"
              name="cNewDesc"
              rows="2"
              placeholder="Description (guides automatic source matching)…"
            ></textarea>
            <div class="row between">
              <button type="button" class="ghost sm" (click)="closeCreateForm()">Cancel</button>
              <button type="submit" class="primary sm" [disabled]="!newName.trim() || saving()">
                {{ saving() ? 'Creating…' : 'Create' }}
              </button>
            </div>
          </form>
        }

        <div class="tree-scroll" role="tree" aria-label="Collections hierarchy">
          <button
            type="button"
            role="treeitem"
            class="tree-row virtual-row"
            [class.active]="selectedId() === '__unassigned__'"
            [attr.aria-selected]="selectedId() === '__unassigned__'"
            (click)="selectUnassigned()"
          >
            <span class="tree-caret"></span>
            <span class="tree-name">Unassigned sources</span>
            <span class="tree-cnt mono">{{ unassignedSources().length }}</span>
          </button>

          @if (loading() && collections().length === 0) {
            <div class="tree-empty muted">Loading collections…</div>
          } @else if (loadError() && collections().length === 0) {
            <div class="tree-empty">
              <div class="alert">{{ loadError() }}</div>
              <button type="button" class="sm mt-xs" (click)="loadAll()">Retry</button>
            </div>
          } @else if (visibleTreeNodes().length === 0) {
            <div class="tree-empty muted">
              {{ collections().length === 0 ? 'No collections yet.' : 'No matching collections.' }}
            </div>
          } @else {
            @for (node of visibleTreeNodes(); track node.id) {
              <div
                class="tree-row"
                role="treeitem"
                [attr.aria-selected]="selectedId() === node.id"
                [attr.aria-expanded]="node.child_count > 0 ? !isCollapsed(node.id) : null"
                [class.active]="selectedId() === node.id"
                [style.padding-left.px]="8 + (node.depth - 1) * 16"
              >
                @if (node.child_count > 0) {
                  <button
                    type="button"
                    class="tree-caret-btn"
                    (click)="toggleExpand(node.id, $event)"
                    [attr.aria-label]="isCollapsed(node.id) ? 'Expand' : 'Collapse'"
                  >
                    {{ isCollapsed(node.id) ? '▸' : '▾' }}
                  </button>
                } @else {
                  <span class="tree-caret"></span>
                }

                <button
                  type="button"
                  class="tree-select-btn"
                  (click)="selectCollection(node.id)"
                  [title]="node.path + (node.description ? ' — ' + node.description : '')"
                >
                  <span class="tree-name">{{ node.name }}</span>
                  <span
                    class="tree-cnt mono"
                    [title]="node.direct_count + ' direct · ' + node.total_count + ' total'"
                  >
                    {{ node.total_count }}
                  </span>
                </button>
              </div>
            }
          }
        </div>
      </aside>

      <main class="col-main">
        @if (suggestedNewCols().length > 0) {
          <div class="detail-wrap sug-wrap">
            <section class="card sug-panel" aria-label="Suggested new collections">
              <div class="row between sug-head">
                <div>
                  <div class="row">
                    <h2>Suggested New Collections ({{ suggestedNewCols().length }})</h2>
                    @if (suggestNewMethod()) {
                      <span class="chip mono">{{ suggestNewMethod() }}</span>
                    }
                  </div>
                  <p class="muted tiny-txt mb-0">
                    Review, rename, adjust descriptions or source memberships, then create the selected collections.
                  </p>
                </div>
                <div class="row">
                  <button
                    type="button"
                    class="primary sm"
                    [disabled]="applyingSuggested() || selectedSuggestedNewCount() === 0"
                    (click)="applySuggestedNewCollections()"
                  >
                    {{ applyingSuggested() ? 'Creating…' : 'Create selected (' + selectedSuggestedNewCount() + ')' }}
                  </button>
                  <button type="button" class="ghost sm" [disabled]="applyingSuggested()" (click)="dismissSuggestedNew()">Dismiss</button>
                </div>
              </div>

              <div class="sug-list">
                @for (sug of suggestedNewCols(); track sug.key; let idx = $index) {
                  <div class="sug-item" [class.sug-muted]="!sug.selected">
                    <div class="row between sug-item-top">
                      <label class="check-inline">
                        <input
                          type="checkbox"
                          [checked]="sug.selected"
                          (change)="updateSuggestedNew(sug.key, { selected: $any($event.target).checked })"
                        />
                        <strong>Collection {{ idx + 1 }}</strong>
                      </label>
                      @if (sug.reason) {
                        <span class="muted tiny-txt">{{ sug.reason }}</span>
                      }
                    </div>

                    <div class="edit-grid">
                      <label class="field-col">
                        <span class="field-lbl">Name</span>
                        <input
                          type="text"
                          [ngModel]="sug.name"
                          (ngModelChange)="updateSuggestedNew(sug.key, { name: $event })"
                          [name]="'sugName_' + sug.key"
                        />
                      </label>
                      <label class="field-col">
                        <span class="field-lbl">Parent Collection</span>
                        <select
                          [ngModel]="sug.parent_id"
                          (ngModelChange)="updateSuggestedNew(sug.key, { parent_id: $event })"
                          [name]="'sugParent_' + sug.key"
                        >
                          <option value="">Top-level (no parent)</option>
                          @for (c of collections(); track c.id) {
                            <option [value]="c.id">{{ c.path }}</option>
                          }
                        </select>
                      </label>
                    </div>

                    <label class="field-col">
                      <span class="field-lbl">Description</span>
                      <textarea
                        rows="2"
                        [ngModel]="sug.description"
                        (ngModelChange)="updateSuggestedNew(sug.key, { description: $event })"
                        [name]="'sugDesc_' + sug.key"
                      ></textarea>
                    </label>

                    <div class="row sug-sources">
                      <span class="field-lbl">Sources ({{ sug.source_ids.length }}):</span>
                      @for (sid of sug.source_ids; track sid) {
                        <span class="chip sug-src-chip">
                          {{ sourceTitleById(sid) }}
                          <button
                            type="button"
                            class="chip-x"
                            title="Remove source from this suggested collection"
                            (click)="removeSourceFromSuggested(sug.key, sid)"
                          >
                            ×
                          </button>
                        </span>
                      }
                    </div>
                  </div>
                }
              </div>
            </section>
          </div>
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
                <p class="muted sub-line">
                  {{ col['direct_count'] }} direct
                  @if (Number(col['child_count'] || 0) > 0) {
                    · {{ col['total_count'] }} total across {{ col['child_count'] }} {{ Number(col['child_count']) === 1 ? 'sub-collection' : 'sub-collections' }}
                  }
                </p>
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
                    <label class="field-col">
                      <span class="field-lbl">Name</span>
                      <input type="text" [(ngModel)]="editName" name="eColName" required />
                    </label>
                    <label class="field-col">
                      <span class="field-lbl">Parent Collection</span>
                      <select [(ngModel)]="editParentId" name="eColParent">
                        <option value="">Top-level (no parent)</option>
                        @for (cand of eligibleParents(String(col['id'])); track cand.id) {
                          <option [value]="cand.id">{{ cand.path }}</option>
                        }
                      </select>
                    </label>
                  </div>
                  <label class="field-col">
                    <span class="field-lbl">Description (used when finding matching collections)</span>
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
                        <span class="chip mono">{{ sub['total_count'] }}</span>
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

            <section class="papers-section">
              <div class="row between sec-head">
                <div class="row">
                  <h2>
                    Assigned Sources
                    @if (hasActiveSourceFilter()) {
                      (Showing {{ filteredDetailPapers().length }} of {{ detailTotalPapers() }})
                    } @else {
                      ({{ filteredDetailPapers().length }})
                    }
                  </h2>
                  @if (hasActiveSourceFilter()) {
                    <button type="button" class="ghost sm" (click)="clearSourceFilters()">Clear filters</button>
                  }
                  @if (Number(col['child_count'] || 0) > 0) {
                    <label class="check-inline muted">
                      <input
                        type="checkbox"
                        [checked]="includeSubcollections()"
                        (change)="toggleIncludeSub($any($event.target).checked)"
                      />
                      <span>Include sub-collections</span>
                    </label>
                  }
                </div>

                <div class="row sec-actions">
                  @if (scanningCollection() && scanningCollectionId() === String(col['id'])) {
                    <span class="muted tiny-txt">
                      @if (scanProgress(); as sp) {
                        Scanning {{ sp.current }} of {{ sp.total }}@if (sp.matched > 0) { ({{ sp.matched }} matched)}…
                      } @else {
                        Scanning…
                      }
                    </span>
                    <button type="button" class="ghost sm danger-text" (click)="stopCollectionScan()">Stop</button>
                  } @else if (scanningCollection()) {
                    <span class="muted tiny-txt">
                      Scanning “{{ scanningCollectionName() || 'another collection' }}”@if (scanProgress(); as sp) { ({{ sp.current }}/{{ sp.total }})}…
                    </span>
                    <button type="button" class="ghost sm danger-text" (click)="stopCollectionScan()">Stop</button>
                  } @else {
                    <button
                      type="button"
                      class="sm"
                      [disabled]="scannableSourcesForDetail().length === 0"
                      (click)="scanLibraryForCollection(col)"
                      [title]="allSources().length === 0
                        ? 'No library sources to scan'
                        : scannableSourcesForDetail().length === 0
                          ? 'All library sources are already in this collection'
                          : 'Screen ' + scannableSourcesForDetail().length + ' library source(s) not yet in this collection and suggest matches on Desk'"
                    >
                      Scan library ({{ scannableSourcesForDetail().length }})
                    </button>
                  }
                  @if (filteredDetailPapers().length > 0) {
                    <button
                      type="button"
                      class="sm"
                      [disabled]="suggestingNew()"
                      (click)="suggestNewCollections(filteredDetailPaperIds(), String(col['id']))"
                      title="Analyze sources in this collection and suggest new sub-collections"
                    >
                      {{ suggestingNew() ? 'Suggesting…' : 'Suggest sub-collections' }}
                    </button>
                  }
                  <button type="button" class="sm" (click)="assignOpen.set(!assignOpen())">
                    {{ assignOpen() ? 'Close Picker' : '+ Assign Sources' }}
                  </button>
                </div>
              </div>

              @if (detailTotalPapers() > 0) {
                <div class="row between filter-bar">
                  <ng-container *ngTemplateOutlet="sourceFilterControls; context: { prefix: 'col' }" />
                </div>
              }

              @if (lastScanSummary(); as scanSum) {
                @if (scanSum.collectionId === String(col['id']) && scanSum.matched > 0) {
                  <div class="scan-banner row between" role="status">
                    <span>
                      Suggested <strong>{{ scanSum.matched }}</strong> {{ scanSum.matched === 1 ? 'source' : 'sources' }}
                      for <strong>{{ scanSum.collectionName }}</strong> (scanned {{ scanSum.scanned }}@if (scanSum.stopped) {, stopped early}).
                    </span>
                    <div class="row">
                      <a routerLink="/" class="btn primary sm">Review on Desk →</a>
                      <button type="button" class="ghost sm" (click)="lastScanSummary.set(null)">Dismiss</button>
                    </div>
                  </div>
                }
              }

              @if (assignOpen()) {
                <section class="card assign-card">
                  <div class="row between mb-xs">
                    <strong>Assign sources to “{{ col['name'] }}”</strong>
                    <input
                      type="search"
                      [ngModel]="assignSearch()"
                      (ngModelChange)="assignSearch.set($event)"
                      name="assignPickQ"
                      placeholder="Search library…"
                      class="paper-filter-in"
                    />
                  </div>
                  @if (assignableSources().length === 0) {
                    <p class="muted mb-0">No matching sources.</p>
                  } @else {
                    <div class="assign-list">
                      @for (s of assignableSources().slice(0, 25); track String(s['id'])) {
                        <div class="assign-row row between">
                          <div class="grow minw0">
                            <div class="assign-title">{{ s['title'] }}</div>
                            <div class="muted meta-line">{{ paperMeta(s) }}</div>
                          </div>
                          <button type="button" class="primary sm" (click)="addPaperToCurrent(s, col)">+ Add</button>
                        </div>
                      }
                    </div>
                    @if (assignableSources().length > 25) {
                      <p class="muted tiny-txt mb-0 mt-xs">Showing 25 of {{ assignableSources().length }} — type to narrow down.</p>
                    }
                  }
                </section>
              }

              @if (visibleSelectedPaperIds().length > 0) {
                <div class="bulk-bar row between">
                  <div class="row">
                    <strong>{{ visibleSelectedPaperIds().length }} selected</strong>
                    <button
                      type="button"
                      class="primary sm"
                      [disabled]="suggestingNew()"
                      (click)="suggestNewCollections(visibleSelectedPaperIds(), String(col['id']))"
                    >
                      {{ suggestingNew() ? 'Suggesting…' : 'Suggest sub-collections' }}
                    </button>
                    <button
                      type="button"
                      class="sm"
                      [disabled]="suggestingNew()"
                      (click)="suggestNewCollections(visibleSelectedPaperIds(), null)"
                    >
                      Suggest top-level collections
                    </button>
                    @if (suggestingBatch()) {
                      <span class="muted tiny-txt">
                        {{ matchProgress() ? 'Matching ' + matchProgress()!.current + ' of ' + matchProgress()!.total : 'Matching…' }}
                      </span>
                      <button type="button" class="ghost sm danger-text" (click)="stopBatchMatch()">Stop</button>
                    } @else {
                      <button type="button" class="sm" (click)="suggestForSources(visibleSelectedPaperIds())">
                        Find matching collections
                      </button>
                    }
                    <button type="button" class="sm" (click)="openSelectedPapersInSynth()">Open in Synth</button>
                  </div>
                  <button type="button" class="ghost sm" (click)="clearPaperSelection()">Clear</button>
                </div>
              }

              @if (filteredDetailPapers().length === 0) {
                <div class="empty">
                  @if (hasActiveSourceFilter() && detailTotalPapers() > 0) {
                    No sources match the current filters.
                    <button type="button" class="link-btn" (click)="clearSourceFilters()">Clear filters</button>
                  } @else {
                    No sources assigned here yet. Click <strong>Scan library</strong> above to screen existing literature for this collection, or <strong>+ Assign Sources</strong> to pick manually.
                  }
                </div>
              } @else {
                <div class="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th class="col-chk">
                          <input
                            type="checkbox"
                            [checked]="allDetailSelected()"
                            (change)="toggleSelectAll(filteredDetailPapers(), $any($event.target).checked)"
                            aria-label="Select all sources in collection"
                          />
                        </th>
                        <th>Title</th>
                        <th class="col-venue">Venue / Year</th>
                        <th class="col-uploaded">Uploaded</th>
                        <th>Membership</th>
                        <th>Owner</th>
                        <th class="col-act"><span class="sr-only">Actions</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      @for (src of filteredDetailPapers(); track String(src['id'])) {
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
                            @if (editingReasonSourceId() === String(src['id'])) {
                              <div class="reason-edit-box" (click)="$event.stopPropagation()">
                                <textarea
                                  rows="2"
                                  class="reason-edit-input"
                                  [ngModel]="editingReasonDraft()"
                                  (ngModelChange)="editingReasonDraft.set($event)"
                                  [name]="'colReason_' + String(src['id'])"
                                  placeholder="1–2 sentences explaining why this paper belongs here (preferably verbatim from the abstract)…"
                                ></textarea>
                                <div class="row reason-edit-actions">
                                  <button
                                    type="button"
                                    class="primary sm"
                                    [disabled]="savingReason()"
                                    (click)="saveCollectionReason(src, col)"
                                  >
                                    {{ savingReason() ? 'Saving…' : 'Save' }}
                                  </button>
                                  <button
                                    type="button"
                                    class="ghost sm"
                                    [disabled]="savingReason()"
                                    (click)="cancelEditReason()"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            } @else if (sourceCollectionReason(src)) {
                              <div class="col-reason-line">
                                <span class="col-reason-text">{{ sourceCollectionReason(src) }}</span>
                                @if (Boolean(src['direct_member'])) {
                                  <button
                                    type="button"
                                    class="link-btn reason-trigger"
                                    (click)="startEditReason(src)"
                                  >
                                    Edit
                                  </button>
                                }
                              </div>
                            } @else if (Boolean(src['direct_member'])) {
                              <button
                                type="button"
                                class="link-btn reason-trigger muted"
                                (click)="startEditReason(src)"
                              >
                                + Add relevance note
                              </button>
                            }
                          </td>
                          <td class="muted col-venue">{{ venueYear(src) }}</td>
                          <td class="muted col-uploaded nowrap" [title]="formatUploadedFull(src)">{{ formatUploaded(src) }}</td>
                          <td>
                            <div class="row via-row">
                              @for (v of viaCollections(src); track v) {
                                <span class="chip" [class.direct-chip]="v === String(col['name'])">{{ v }}</span>
                              }
                            </div>
                          </td>
                          <td>
                            <lk-owner-badge
                              [owner]="String(src['owner'] || 'agent')"
                              [originActor]="src['origin_actor'] ? String(src['origin_actor']) : null"
                              [originModel]="src['origin_model'] ? String(src['origin_model']) : null"
                            />
                          </td>
                          <td class="col-act">
                            @if (Boolean(src['direct_member'])) {
                              <button
                                type="button"
                                class="ghost sm danger-text"
                                (click)="removePaperFromCurrent(src, col)"
                                title="Remove from this collection"
                              >
                                Remove
                              </button>
                            } @else {
                              <span class="muted tiny-txt">via sub</span>
                            }
                          </td>
                        </tr>
                      }
                    </tbody>
                  </table>
                </div>
              }
            </section>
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
    .col-sidebar {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      border-right: 1px solid var(--border);
      background: var(--surface);
      overflow: hidden;
    }
    .side-top {
      padding: 0.75rem 0.75rem 0.55rem;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .side-top h2 { margin: 0; font-size: 1rem; }
    .side-search { width: 100%; min-height: 30px; font-size: 0.82rem; }
    .create-box {
      padding: 0.65rem 0.75rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .create-box input, .create-box select, .create-box textarea { width: 100%; font-size: 0.82rem; }
    .tree-scroll {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 0.4rem;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .tree-row {
      display: flex;
      align-items: center;
      gap: 0.2rem;
      border-radius: var(--radius-sm);
      min-height: 32px;
      padding-right: 0.45rem;
    }
    .tree-row:hover { background: var(--hover); }
    .tree-row.active { background: var(--accent-soft); color: var(--accent); }
    .virtual-row {
      width: 100%;
      border: 0;
      background: transparent;
      padding: 0.35rem 0.5rem;
      text-align: left;
      justify-content: flex-start;
      margin-bottom: 0.35rem;
      border-bottom: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .virtual-row .tree-cnt { margin-left: auto; }
    .field-alert { padding: 0.35rem 0.55rem; font-size: 0.78rem; margin: 0; }
    .tree-caret { width: 18px; flex: 0 0 18px; }
    .tree-caret-btn {
      width: 18px;
      height: 22px;
      min-height: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--muted);
      font-size: 0.78rem;
      flex: 0 0 18px;
    }
    .tree-select-btn {
      flex: 1 1 auto;
      min-width: 0;
      min-height: 28px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.4rem;
      border: 0;
      background: transparent;
      padding: 0.25rem 0.2rem;
      text-align: left;
      color: inherit;
    }
    .tree-select-btn:hover { background: transparent; }
    .tree-name {
      font-size: 0.85rem;
      font-weight: 520;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tree-cnt {
      font-size: 0.72rem;
      color: var(--muted);
      padding: 0.05rem 0.4rem;
      border-radius: 999px;
      background: var(--surface-2);
    }
    .tree-empty { padding: 1.2rem 0.5rem; text-align: center; font-size: 0.82rem; }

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
    .sub-line { margin: 0; font-size: 0.88rem; }
    .head-actions { flex-wrap: wrap; }
    .edit-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; }
    .field-col { display: flex; flex-direction: column; gap: 0.25rem; }
    .field-lbl { font-size: 0.78rem; font-weight: 550; color: var(--muted); }
    .desc-card { padding: 0.85rem 1rem; }
    .desc-text { margin: 0; white-space: pre-wrap; }
    .sec-head { margin-bottom: 0.65rem; flex-wrap: wrap; gap: 0.5rem 0.75rem; }
    .sec-head h2 { margin: 0; font-size: 1.02rem; }
    .sec-actions { flex-wrap: wrap; gap: 0.45rem; }
    .scan-banner {
      padding: 0.55rem 0.8rem;
      border-radius: var(--radius-sm);
      background: var(--accent-soft);
      border: 1px solid var(--border);
      margin-bottom: 0.65rem;
      font-size: 0.85rem;
      gap: 0.5rem 0.75rem;
    }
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
    .check-inline { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.82rem; cursor: pointer; }
    .assign-card { margin-bottom: 0.75rem; padding: 0.8rem 0.95rem; }
    .assign-list { display: flex; flex-direction: column; max-height: 240px; overflow-y: auto; }
    .assign-row { padding: 0.4rem 0; border-top: 1px solid var(--border); gap: 0.75rem; }
    .assign-row:first-child { border-top: 0; }
    .assign-title { font-size: 0.86rem; font-weight: 540; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .minw0 { min-width: 0; }
    .mb-xs { margin-bottom: 0.45rem; }
    .bulk-bar {
      padding: 0.5rem 0.75rem;
      border-radius: var(--radius-sm);
      background: var(--accent-soft);
      border: 1px solid var(--border);
      margin-bottom: 0.65rem;
    }
    .col-chk { width: 32px; text-align: center; }
    .col-act { width: 88px; text-align: right; }
    .title-link { font-weight: 560; color: var(--text); text-decoration: none; }
    .title-link:hover { color: var(--accent); text-decoration: underline; }
    .meta-line { font-size: 0.78rem; margin-top: 0.12rem; }
    .via-row { gap: 0.25rem; flex-wrap: wrap; }
    .direct-chip { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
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
    .sug-wrap { padding-bottom: 0; }
    .sug-panel {
      padding: 0.95rem 1.1rem;
      border-left: 3px solid var(--accent);
      display: flex;
      flex-direction: column;
      gap: 0.75rem;
    }
    .sug-head { align-items: flex-start; gap: 0.75rem; flex-wrap: wrap; }
    .sug-head h2 { margin: 0; font-size: 1rem; }
    .sug-list { display: flex; flex-direction: column; gap: 0.65rem; }
    .sug-item {
      padding: 0.75rem 0.85rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .sug-muted { opacity: 0.55; }
    .sug-item-top { gap: 0.5rem; flex-wrap: wrap; }
    .sug-sources { gap: 0.35rem; flex-wrap: wrap; align-items: center; }
    .sug-src-chip { display: inline-flex; align-items: center; gap: 0.25rem; }
    .chip-x {
      border: 0;
      background: transparent;
      padding: 0 0.1rem;
      min-height: 0;
      font-size: 0.85rem;
      line-height: 1;
      color: var(--muted);
    }
    .chip-x:hover { color: var(--text); background: transparent; }
    .col-reason-line {
      margin-top: 0.25rem;
      font-size: 0.82rem;
      line-height: 1.45;
      color: var(--muted);
      display: flex;
      align-items: baseline;
      gap: 0.45rem;
      flex-wrap: wrap;
    }
    .col-reason-text {
      border-left: 2px solid var(--border-strong);
      padding-left: 0.5rem;
      color: var(--text);
      opacity: 0.88;
      overflow-wrap: break-word;
    }
    .reason-trigger {
      font-size: 0.74rem;
      padding: 0;
      min-height: 0;
      margin-top: 0.15rem;
    }
    .reason-edit-box {
      margin-top: 0.35rem;
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
      max-width: 560px;
    }
    .reason-edit-input {
      width: 100%;
      font-size: 0.82rem;
      padding: 0.35rem 0.5rem;
      resize: vertical;
    }
    .reason-edit-actions { gap: 0.35rem; }
    .filter-bar { margin-bottom: 0.65rem; gap: 0.45rem; flex-wrap: wrap; align-items: center; }
    .filter-controls { gap: 0.4rem; flex-wrap: wrap; align-items: center; }
    .date-select { min-height: 30px; font-size: 0.82rem; padding: 0.2rem 0.45rem; }
    .date-bound { display: inline-flex; align-items: center; gap: 0.3rem; font-size: 0.78rem; }
    .date-in { min-height: 30px; font-size: 0.8rem; padding: 0.15rem 0.35rem; }
    .col-uploaded { font-size: 0.8rem; white-space: nowrap; }
    .nowrap { white-space: nowrap; }
  `],
})
export class CollectionsComponent {
  private readonly api = inject(ApiService);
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

  readonly createNameInput = viewChild<ElementRef<HTMLInputElement>>('createNameInput');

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
  readonly suggestingBatch = signal(false);
  readonly matchProgress = signal<{ current: number; total: number } | null>(null);
  private cancelBatchMatch = false;
  readonly scanningCollection = signal(false);
  readonly scanningCollectionId = signal('');
  readonly scanningCollectionName = signal('');
  readonly scanProgress = signal<{ current: number; total: number; matched: number } | null>(null);
  readonly lastScanSummary = signal<{
    collectionId: string;
    collectionName: string;
    matched: number;
    scanned: number;
    stopped: boolean;
  } | null>(null);
  private cancelCollectionScan = false;
  readonly suggestingNew = signal(false);
  readonly applyingSuggested = signal(false);
  readonly suggestNewMethod = signal('');
  readonly suggestedNewCols = signal<SuggestedNewCollection[]>([]);
  readonly editingReasonSourceId = signal('');
  readonly editingReasonDraft = signal('');
  readonly savingReason = signal(false);

  newName = '';
  newParentId = '';
  newDesc = '';

  editName = '';
  editParentId = '';
  editDesc = '';

  private loadSeq = 0;
  private detailLoadSeq = 0;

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
      this.cancelBatchMatch = true;
      this.cancelCollectionScan = true;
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

    // Changes made before this page opened never skip its first load.
    const openedAt = this.events.revision();
    effect(() => {
      const rev = this.events.revision();
      const tables = untracked(() => this.events.lastTables());
      if (rev > openedAt && tables.length > 0 && !tables.some((t) => COLLECTIONS_SSE_TABLES.has(t))) return;
      void this.loadAll();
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
    const seq = ++this.loadSeq;
    this.loadError.set('');
    try {
      const [colsRes, srcsRes] = await Promise.all([
        this.api.client.GET('/api/collections'),
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
      ]);
      if (seq !== this.loadSeq) return;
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
          updated_at: String(c['updated_at'] ?? ''),
        }));
        this.collections.set(nodes);
        const cur = this.selectedId();
        if (!cur && nodes.length > 0) {
          this.selectedId.set(nodes[0].id);
          void this.loadDetail(nodes[0].id);
        } else if (cur && cur !== '__unassigned__') {
          if (nodes.some((n) => n.id === cur)) {
            void this.loadDetail(cur);
          } else if (nodes.length > 0) {
            this.selectedId.set(nodes[0].id);
            void this.router.navigate(['/collections', nodes[0].id], { replaceUrl: true });
            void this.loadDetail(nodes[0].id);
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
      if (seq !== this.loadSeq) return;
      this.loadError.set(extractError(err, 'Could not load collections'));
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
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
    const res = await this.api.client.GET('/api/collections/{ref}', {
      params: { path: { ref: id }, query: { include_subcollections: this.includeSubcollections() } },
    });
    if (seq !== this.detailLoadSeq || this.selectedId() !== id) return;
    if (res.error || !res.data) {
      const msg = extractError(res.error, 'Could not load collection');
      this.detail.set(null);
      this.detailError.set(msg);
      this.toast.show(msg, 'error');
      return;
    }
    this.detail.set(res.data as Record<string, unknown>);
    this.pruneSelectedPapers();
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
    queueMicrotask(() => this.createNameInput()?.nativeElement.focus());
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
    } finally {
      this.deleting.set(false);
    }
  }

  async addPaperToCurrent(src: Record<string, unknown>, col: Record<string, unknown>): Promise<void> {
    const cur = new Set<string>((src['collections'] as string[] | undefined) ?? []);
    cur.add(String(col['name']));
    const res = await this.api.client.PUT('/api/sources/{ref}/collections', {
      params: { path: { ref: String(src['id']) } },
      body: { collections: Array.from(cur) },
    });
    if (res.error) {
      this.toast.show('Assign failed', 'error');
      return;
    }
    this.toast.show(`Added to "${String(col['name'])}"`, 'success');
    await this.loadAll();
  }

  async removePaperFromCurrent(src: Record<string, unknown>, col: Record<string, unknown>): Promise<void> {
    const cur = ((src['collections'] as string[] | undefined) ?? []).filter((c) => c !== String(col['name']));
    const res = await this.api.client.PUT('/api/sources/{ref}/collections', {
      params: { path: { ref: String(src['id']) } },
      body: { collections: cur },
    });
    if (res.error) {
      this.toast.show('Remove failed', 'error');
      return;
    }
    this.toast.show(`Removed from "${String(col['name'])}"`, 'info');
    await this.loadAll();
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
      this.cancelEditReason();
      this.toast.show('Relevance note saved', 'success');
      await this.loadDetail(colId);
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
    this.cancelBatchMatch = true;
  }

  stopCollectionScan(): void {
    this.cancelCollectionScan = true;
  }

  async scanLibraryForCollection(col: Record<string, unknown>): Promise<void> {
    const colId = String(col['id'] ?? '');
    const colName = String(col['name'] ?? '');
    const candidates = this.scannableSourcesForDetail().map((s) => String(s['id']));
    if (!colId || candidates.length === 0 || this.scanningCollection()) return;
    this.scanningCollection.set(true);
    this.scanningCollectionId.set(colId);
    this.scanningCollectionName.set(colName);
    this.cancelCollectionScan = false;
    this.lastScanSummary.set(null);
    let totalMatched = 0;
    let scanned = 0;
    let attempted = 0;
    let failed = 0;
    let abortedNotFound = false;
    let firstErr = '';
    try {
      for (let i = 0; i < candidates.length; i++) {
        if (this.cancelCollectionScan) break;
        this.scanProgress.set({ current: i + 1, total: candidates.length, matched: totalMatched });
        attempted += 1;
        try {
          const res = await this.api.client.POST('/api/collections/{ref}/scan-sources', {
            params: { path: { ref: colId } },
            body: { source_ids: [candidates[i]] },
          });
          if (res.error || !res.data) {
            failed += 1;
            if (!firstErr) firstErr = extractError(res.error, 'Scan failed');
            if (res.response?.status === 404) {
              abortedNotFound = true;
              break;
            }
            continue;
          }
          const d = res.data as Record<string, unknown>;
          scanned += Number(d['scanned'] ?? 1);
          const added = Number(d['matched'] ?? ((d['created'] as unknown[] | undefined)?.length ?? 0));
          totalMatched += added;
          this.scanProgress.set({ current: i + 1, total: candidates.length, matched: totalMatched });
        } catch (err) {
          failed += 1;
          if (!firstErr) firstErr = extractError(err, 'Scan failed');
        }
      }
      if (totalMatched > 0) {
        await this.ws.refresh();
      }
      const stopped = this.cancelCollectionScan && attempted < candidates.length;
      const stoppedNote = stopped ? ` (stopped after ${attempted} of ${candidates.length})` : '';
      const failNote = failed > 0 ? ` (${failed} failed)` : '';
      if (abortedNotFound && totalMatched === 0) {
        this.toast.show(firstErr || `Collection "${colName}" no longer exists`, 'error');
      } else if (failed > 0 && totalMatched === 0) {
        this.toast.show(`${firstErr || 'Scan failed'}${stoppedNote}`, 'error');
      } else if (totalMatched > 0) {
        this.lastScanSummary.set({
          collectionId: colId,
          collectionName: colName,
          matched: totalMatched,
          scanned,
          stopped,
        });
        this.toast.show(
          `Queued ${totalMatched} source suggestion(s) for "${colName}" on Desk${stoppedNote}${failNote}`,
          failed > 0 ? 'info' : 'success',
        );
      } else {
        this.toast.show(`No matching sources found for "${colName}"${stoppedNote}`, 'info');
      }
    } finally {
      this.scanningCollection.set(false);
      this.scanningCollectionId.set('');
      this.scanningCollectionName.set('');
      this.scanProgress.set(null);
      this.cancelCollectionScan = false;
    }
  }

  async suggestForSources(sourceIds: string[]): Promise<void> {
    if (sourceIds.length === 0 || this.suggestingBatch()) return;
    this.suggestingBatch.set(true);
    this.cancelBatchMatch = false;
    let totalCreated = 0;
    let processed = 0;
    let failed = 0;
    let firstErr = '';
    try {
      for (let i = 0; i < sourceIds.length; i++) {
        if (this.cancelBatchMatch) break;
        this.matchProgress.set({ current: i + 1, total: sourceIds.length });
        const res = await this.api.client.POST('/api/sources/suggest-collections-batch', {
          body: { source_ids: [sourceIds[i]] },
        });
        processed += 1;
        if (res.error || !res.data) {
          failed += 1;
          if (!firstErr) firstErr = extractError(res.error, 'Suggestion failed');
          continue;
        }
        const d = res.data as Record<string, unknown>;
        totalCreated += (d['created'] as unknown[] | undefined)?.length ?? 0;
      }
      if (totalCreated > 0) {
        await this.ws.refresh();
      }
      const stoppedNote = this.cancelBatchMatch ? ` (stopped after ${processed} of ${sourceIds.length})` : '';
      if (failed > 0 && totalCreated === 0) {
        this.toast.show(`${firstErr || 'Suggestion failed'}${stoppedNote}`, 'error');
      } else if (totalCreated > 0) {
        this.toast.show(`Queued ${totalCreated} collection suggestion(s) on Desk${stoppedNote}`, 'success');
      } else {
        this.toast.show(`No new matching collections found${stoppedNote}`, 'info');
      }
    } finally {
      this.suggestingBatch.set(false);
      this.matchProgress.set(null);
      this.cancelBatchMatch = false;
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

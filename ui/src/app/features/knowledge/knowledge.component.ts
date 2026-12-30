import { Component, HostListener, afterRenderEffect, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { map } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { ClaimSubmissionService } from '../../core/claim-submission.service';
import { EventsService, watchEventsTables } from '../../core/events.service';
import {
  type SourceFilterCriteria,
  computeSourceFacets,
  countActiveSourceFilters,
  filterSourcesByCriteria,
} from '../../core/source-filter';
import { ToastService } from '../../core/toast.service';
import {
  extractError,
  formatClaimTypeSlug,
  kindLabel,
  runMutation,
  scrollIntoViewRespectingMotion,
  truncateText,
} from '../../core/ui-utils';
import { type VizPanel, relationLabel, toPanels } from '../../core/viz-model';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { EvidenceMapComponent } from '../../shared/evidence-map.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { InlineCustomTypeFormComponent } from '../../shared/inline-custom-type-form.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { SourceMetaFilterPanelComponent } from '../../shared/source-meta-filter-panel.component';
import { VizViewComponent } from '../../shared/viz-view.component';
import { ClaimInspectorDrawerComponent } from './claim-inspector-drawer.component';
import { ClusterDendrogramComponent } from './cluster-dendrogram.component';
import {
  type CheckFilter,
  type ClaimSortKey,
  KNOWLEDGE_SSE_TABLES,
  type KnowledgeTab,
  type RqTrackingEntry,
  VALID_TABS,
  type VizPreset,
  computeItemSourceMap,
  deduplicateOpenQuestions,
  formatQuestionType,
  isUngroundedHumanItem,
  matchesClaimKindFilter,
  matchesSearchTokens,
  sortClaims,
} from './knowledge-helpers';
import { MethodsComponent } from './methods.component';
import { OpenQuestionsTabComponent } from './open-questions-tab.component';
import { RqTrackingPanelComponent } from './rq-tracking-panel.component';

export {
  type KnowledgeTab,
  VALID_TABS,
  deduplicateOpenQuestions,
  isUngroundedHumanItem,
  matchesClaimKindFilter,
  matchesSearchTokens,
  sortClaims,
};

interface ActiveVizState {
  id: string;
  slug: string;
  title: string;
  kind: string;
  saved: boolean;
  panels: VizPanel[];
}

@Component({
  selector: 'lk-knowledge',
  standalone: true,
  imports: [
    FormsModule,
    RouterLink,
    ClusterDendrogramComponent,
    MethodsComponent,
    OwnerBadgeComponent,
    CheckBadgeComponent,
    ExportMenuComponent,
    VizViewComponent,
    EvidenceMapComponent,
    SourceMetaFilterPanelComponent,
    InlineCustomTypeFormComponent,
    ClaimInspectorDrawerComponent,
    RqTrackingPanelComponent,
    OpenQuestionsTabComponent,
  ],
  template: `
    <div class="page-wrap">
      <header class="page-head row between">
        <div class="row head-left">
          <h1>Knowledge</h1>
          <nav class="subnav" aria-label="Knowledge sections">
            <button type="button" class="subnav-tab" [class.active]="tab() === 'claims'" (click)="setTab('claims')">
              Claims <span class="tab-count">{{ hasMetaScope() ? scopedItems().length + '/' + items().length : items().length }}</span>
            </button>
            <button type="button" class="subnav-tab" [class.active]="tab() === 'questions'" (click)="setTab('questions')">
              Future Work &amp; Open Questions <span class="tab-count">{{ filteredOpenQuestions().length }}</span>
            </button>
            <button type="button" class="subnav-tab" [class.active]="tab() === 'methods'" (click)="setTab('methods')">
              Methods <span class="tab-count">{{ methods().length }}</span>
            </button>
            <button type="button" class="subnav-tab" [class.active]="tab() === 'clusters'" (click)="setTab('clusters')">
              Clusters <span class="tab-count">{{ clusters().length }}</span>
            </button>
            <button type="button" class="subnav-tab" [class.active]="tab() === 'viz'" (click)="setTab('viz')">
              Evidence Map
            </button>
          </nav>
        </div>

        @if (tab() === 'claims') {
          <div class="row head-actions">
            <span class="row export-ctx" title="Exports all verbatim quotes across the library (ignores claims table filters)">
              <span class="muted tiny-hint">Quotes:</span>
              <lk-export-menu kind="quotes" [compact]="true" />
            </span>
            <button type="button" class="primary sm" (click)="newClaimOpen.set(!newClaimOpen())">
              {{ newClaimOpen() ? 'Close' : '+ New Claim' }}
            </button>
          </div>
        } @else if (tab() === 'questions') {
          <div class="row head-actions">
            <lk-export-menu kind="questions" [compact]="true" />
            <button type="button" class="primary sm" (click)="newQuestionOpen.set(!newQuestionOpen())">
              {{ newQuestionOpen() ? 'Close' : '+ New Question' }}
            </button>
          </div>
        }
      </header>

      <section class="scope-bar" aria-label="Collection and metadata filters">
        <div class="row between scope-row">
          <div class="row scope-summary">
            <span class="label scope-label">Scope:</span>
            @if (!hasMetaScope()) {
              <span class="muted tiny-hint">All sources ({{ sources().length }})</span>
            } @else {
              @for (c of Array.from(activeCollections()); track c) {
                <span class="chip filter-chip">Collection: {{ c }} <button type="button" class="chip-x" [attr.aria-label]="'Remove filter: Collection ' + c" (click)="toggleCollectionFilter(c)">×</button></span>
              }
              @if (sourceKindFilter() !== 'all') {
                <span class="chip filter-chip">Kind: {{ sourceKindFilter() }} <button type="button" class="chip-x" aria-label="Remove source kind filter" (click)="sourceKindFilter.set('all')">×</button></span>
              }
              @if (sourceIdFilter()) {
                <span class="chip filter-chip">Source: {{ sourceSlug(sourceIdFilter()) }} <button type="button" class="chip-x" aria-label="Remove source filter" (click)="sourceIdFilter.set('')">×</button></span>
              }
              @for (v of Array.from(activeVenues()); track v) {
                <span class="chip filter-chip">Venue: {{ v }} <button type="button" class="chip-x" [attr.aria-label]="'Remove filter: Venue ' + v" (click)="toggleVenueFilter(v)">×</button></span>
              }
              @if (yearMin() || yearMax()) {
                <span class="chip filter-chip">Year: {{ yearMin() || '…' }}–{{ yearMax() || '…' }} <button type="button" class="chip-x" aria-label="Remove year filter" (click)="yearMin.set(''); yearMax.set('')">×</button></span>
              }
              @if (authorFilter().trim()) {
                <span class="chip filter-chip">Author: {{ authorFilter().trim() }} <button type="button" class="chip-x" aria-label="Remove author filter" (click)="authorFilter.set('')">×</button></span>
              }
              @if (typeFilter()) {
                <span class="chip filter-chip">Type: {{ typeFilter() }} <button type="button" class="chip-x" aria-label="Remove source type filter" (click)="typeFilter.set('')">×</button></span>
              }
              @if (studyFilter()) {
                <span class="chip filter-chip">Study: {{ studyFilter() }} <button type="button" class="chip-x" aria-label="Remove study filter" (click)="studyFilter.set('')">×</button></span>
              }
              <span class="muted scope-count mono">{{ matchingSources().length }}/{{ sources().length }} sources</span>
            }
          </div>

          <div class="row scope-right">
            @if (hasMetaScope()) {
              <button type="button" class="ghost sm" (click)="clearMetaFilters()">Reset</button>
            }
            <button
              type="button"
              class="pill"
              [class.active]="metaFiltersOpen() || hasMetaScope()"
              [attr.aria-expanded]="metaFiltersOpen()"
              (click)="metaFiltersOpen.set(!metaFiltersOpen())"
            >
              Scope &amp; Filters@if (totalScopeFilterCount() > 0) { ({{ totalScopeFilterCount() }})} {{ metaFiltersOpen() ? '▴' : '▾' }}
            </button>
          </div>
        </div>

        @if (metaFiltersOpen()) {
          <lk-source-meta-filter-panel
            idPrefix="k"
            [showCollections]="true"
            [showKindFilter]="true"
            [showSourceSelect]="true"
            [showStudyFilter]="true"
            [collections]="allCollections()"
            [activeCollections]="activeCollections()"
            [colMatchMode]="colMatchMode()"
            [sourceKind]="sourceKindFilter()"
            [sources]="sources()"
            [sourceId]="sourceIdFilter()"
            [yearMin]="yearMin()"
            [yearMax]="yearMax()"
            [author]="authorFilter()"
            [authors]="allAuthors()"
            [paperType]="typeFilter()"
            [paperTypes]="allPaperTypes()"
            [study]="studyFilter()"
            [studies]="allStudies()"
            [venueFacets]="venueFacets()"
            [activeVenues]="activeVenues()"
            (colMatchModeChange)="colMatchMode.set($event)"
            (toggleCollection)="toggleCollectionFilter($event)"
            (sourceKindChange)="sourceKindFilter.set($event)"
            (sourceIdChange)="sourceIdFilter.set($event)"
            (yearMinChange)="yearMin.set($event)"
            (yearMaxChange)="yearMax.set($event)"
            (authorChange)="authorFilter.set($event)"
            (paperTypeChange)="typeFilter.set($event)"
            (studyChange)="studyFilter.set($event)"
            (toggleVenue)="toggleVenueFilter($event)"
          >
            <div panelFooter class="row between mf-foot">
              <label class="check-inline muted">
                <input
                  type="checkbox"
                  [checked]="includeUnattached()"
                  (change)="includeUnattached.set($any($event.target).checked)"
                />
                <span>Include unattached / global items (e.g. bare RQs &amp; questions)</span>
              </label>
              @if (hasMetaScope()) {
                <button type="button" class="ghost sm" (click)="clearMetaFilters()">Reset all scope filters</button>
              }
            </div>
          </lk-source-meta-filter-panel>
        }
      </section>

      @if (error()) {
        <div class="alert row between" role="alert">
          <span>{{ error() }}</span>
          <div class="row nowrap">
            @if (loadFailed()) {
              <button type="button" class="ghost sm" (click)="load()">Try again</button>
            }
            <button type="button" class="ghost sm" aria-label="Dismiss error" (click)="error.set('')">✕</button>
          </div>
        </div>
      }

      @if (tab() === 'claims') {
        @if (reversedLinks().length > 0) {
          <details class="card">
            <summary>{{ reversedLinks().length }} link(s) look back to front</summary>
            <p class="muted">
              Each is stored as a single paper's result resting on a synthesis. Usually the result was meant to support the
              synthesis. Nothing changes until you decide.
            </p>
            <div class="stack-xs">
              @for (l of reversedLinks(); track String(l['src_item_id']) + String(l['dst_item_id'])) {
                <div class="link-row">
                  <span class="grow">
                    <button type="button" class="link-btn" (click)="openClaimInspector(String(l['src_item_id']))">{{ truncate(String(l['src_statement']), 90) }}</button>
                    <span class="muted"> rests on </span>
                    <button type="button" class="link-btn" (click)="openClaimInspector(String(l['dst_item_id']))">{{ truncate(String(l['dst_statement']), 90) }}</button>
                  </span>
                  <button type="button" class="sm" [disabled]="mutating()" (click)="turnLinkAround(String(l['src_item_id']), String(l['dst_item_id']))">Turn around</button>
                  <button type="button" class="ghost sm" [disabled]="mutating()" (click)="removeLink(String(l['src_item_id']), 'supports', String(l['dst_item_id']))">Remove</button>
                </div>
              }
            </div>
          </details>
        }

        @if (newClaimOpen()) {
          <section class="card">
            <div class="row between mb-sm">
              <h2>New Claim or Research Question</h2>
              <button type="button" class="ghost sm" (click)="newClaimOpen.set(false)">Cancel</button>
            </div>
            <form class="stack" (ngSubmit)="createItem()">
              <div class="row">
                <select [(ngModel)]="newKind" name="ikind" aria-label="New claim kind">
                  <option value="synthesized">Synthesized Finding (sf-)</option>
                  <option value="question">Research Question (rq-)</option>
                </select>
                <input
                  type="text"
                  [(ngModel)]="newStatement"
                  name="istmt"
                  [placeholder]="newKind === 'question' ? 'State your research question…' : 'Clear, verifiable statement…'"
                  class="grow"
                  required
                />
                <button type="submit" class="primary" [disabled]="!newStatement.trim() || mutating()">Create</button>
              </div>
              @if (newKind === 'question') {
                <input
                  type="text"
                  [(ngModel)]="newExpectedAnswer"
                  name="iexp"
                  placeholder="Expected answer / hypothesis (optional)…"
                />
              }
            </form>
          </section>
        }

        <div class="filter-bar">
          <input
            type="search"
            [ngModel]="claimSearch()"
            (ngModelChange)="setClaimSearch($event)"
            name="csearch"
            aria-label="Filter claims"
            placeholder="Filter claims (multi-word)…"
            class="search-input"
          />
          @let counts = checkStateCounts();
          <div class="row chip-group" role="group" aria-label="Check state filter">
            <button type="button" class="pill" [class.active]="claimCheck() === 'all'" [attr.aria-pressed]="claimCheck() === 'all'" (click)="setClaimCheck('all')">All {{ counts.all }}</button>
            <button type="button" class="pill" [class.active]="claimCheck() === 'unchecked'" [attr.aria-pressed]="claimCheck() === 'unchecked'" (click)="setClaimCheck('unchecked')">○ {{ counts.unchecked }}</button>
            <button type="button" class="pill" [class.active]="claimCheck() === 'objection'" [attr.aria-pressed]="claimCheck() === 'objection'" (click)="setClaimCheck('objection')">⚠ {{ counts.objection }}</button>
            <button type="button" class="pill" [class.active]="claimCheck() === 'expired'" [attr.aria-pressed]="claimCheck() === 'expired'" (click)="setClaimCheck('expired')">↻ {{ counts.expired }}</button>
            <button type="button" class="pill" [class.active]="claimCheck() === 'checked'" [attr.aria-pressed]="claimCheck() === 'checked'" (click)="setClaimCheck('checked')">✓ {{ counts.checked }}</button>
            <button type="button" class="pill" [class.active]="claimCheck() === 'rejected'" [attr.aria-pressed]="claimCheck() === 'rejected'" (click)="setClaimCheck('rejected')">✗ {{ counts.rejected }}</button>
            <button type="button" class="pill" [class.active]="claimCheck() === 'retracted'" [attr.aria-pressed]="claimCheck() === 'retracted'" (click)="setClaimCheck('retracted')">Retracted {{ counts.retracted }}</button>
          </div>
          <select [ngModel]="claimKind()" (ngModelChange)="setClaimKind($event)" name="ckind" aria-label="Kind filter">
            <option value="all">All kinds</option>
            <option value="finding">Finding</option>
            <option value="cited">Cited claim</option>
            <option value="synthesized">Synthesized</option>
            @for (ct of wsState.customClaimTypes(); track ct.slug) {
              <option [value]="'custom:' + ct.slug">{{ ct.label }}</option>
            }
            @for (rt of removedCustomTypes(); track rt.slug) {
              <option [value]="'custom:' + rt.slug">{{ rt.label }} (removed)</option>
            }
            <option value="question">Research Question</option>
            @if (hasLegacyModels()) {
              <option value="explanation">Explanation</option>
              <option value="process">Process</option>
            }
          </select>
          <select [ngModel]="claimOwner()" (ngModelChange)="setClaimOwner($event)" name="cowner" aria-label="Owner filter">
            <option value="all">All owners</option>
            <option value="human">Yours (human)</option>
            <option value="agent">AI (agent)</option>
          </select>
          <button
            type="button"
            class="ghost sm"
            [class.active]="newCustomTypeOpen()"
            (click)="newCustomTypeOpen.set(!newCustomTypeOpen())"
          >
            {{ newCustomTypeOpen() ? 'Close' : '+ Custom type' }}
          </button>
        </div>

        @if (newCustomTypeOpen()) {
          <div class="mb-sm">
            <lk-inline-custom-type-form
              fieldPrefix="kCustomType"
              namePlaceholder="Custom type name (e.g. Architecture, Benchmark)…"
              descriptionPlaceholder="Short description for extraction (optional)…"
              (created)="newCustomTypeOpen.set(false)"
              (cancelled)="newCustomTypeOpen.set(false)"
            />
          </div>
        }

        @if (rqModeA().length > 0 || rqModeB().length > 0) {
          <lk-rq-tracking-panel
            [expanded]="showRqTracking()"
            [claimKind]="claimKind()"
            [mutating]="mutating()"
            [compareRq]="compareRq()"
            [rqModeA]="rqModeA()"
            [rqModeB]="rqModeB()"
            [matchingSources]="matchingSources()"
            [items]="items()"
            [methods]="methods()"
            [answerGroupsFn]="answerGroupsBound"
            [displayKindFn]="displayKindBound"
            [sourceSlugFn]="sourceSlugBound"
            [aimTextFn]="aimTextBound"
            (toggleExpanded)="toggleRqPanel()"
            (filterRqs)="setClaimKind('question')"
            (openClaim)="openClaimInspector($event)"
            (findAnswers)="findAnswers($event)"
            (toggleCompare)="toggleCompareRq($event)"
            (openMap)="startMap($event)"
            (openPaper)="openPaper($event)"
          />
        }

        @if (!loading() && items().length > 0) {
          <div class="row between mb-xs results-meta">
            <span class="muted tiny-hint">
              Showing {{ filteredClaims().length }} of {{ scopedItems().length }} claim{{ scopedItems().length === 1 ? '' : 's' }}
              @if (hasMetaScope()) { ({{ items().length }} in library) }
            </span>
          </div>
        }

        @if (loading()) {
          <div class="empty">Loading claims…</div>
        } @else if (loadFailed() && items().length === 0) {
          <div class="empty">Could not load claims. Check the error above and click <strong>Try again</strong>.</div>
        } @else if (items().length === 0) {
          <div class="empty">No claims yet. Extract them from a source or click <strong>+ New Claim</strong>.</div>
        } @else if (filteredClaims().length === 0) {
          <div class="empty">No claims match the current filters.</div>
        } @else {
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th [attr.aria-sort]="ariaSort('statement')">
                    <button type="button" class="sort-btn" (click)="toggleSort('statement')">Statement{{ sortArrow('statement') }}</button>
                  </th>
                  <th [attr.aria-sort]="ariaSort('kind')">
                    <button type="button" class="sort-btn" (click)="toggleSort('kind')">Kind{{ sortArrow('kind') }}</button>
                  </th>
                  <th [attr.aria-sort]="ariaSort('owner')">
                    <button type="button" class="sort-btn" (click)="toggleSort('owner')">Owner{{ sortArrow('owner') }}</button>
                  </th>
                  <th [attr.aria-sort]="ariaSort('check')">
                    <button type="button" class="sort-btn" (click)="toggleSort('check')">Check{{ sortArrow('check') }}</button>
                  </th>
                  <th [attr.aria-sort]="ariaSort('source')">
                    <button type="button" class="sort-btn" (click)="toggleSort('source')">Grounding{{ sortArrow('source') }}</button>
                  </th>
                  <th class="col-actions">Export</th>
                </tr>
              </thead>
              <tbody>
                @for (it of filteredClaims(); track it['id']) {
                  <tr [class.row-selected]="selectedClaimId() === String(it['id'])">
                    <td>
                      <button
                        type="button"
                        class="link-btn stmt-preview"
                        [class.retracted]="Boolean(it['retracted'])"
                        (click)="openClaimInspector(String(it['id']))"
                      >
                        {{ it['statement'] }}
                      </button>
                      <div class="muted mono sub-meta">{{ it['id'] }}</div>
                    </td>
                    <td><span class="chip">{{ displayKind(it) }}</span></td>
                    <td>
                      <lk-owner-badge
                        [owner]="String(it['owner'])"
                        [originActor]="it['origin_actor'] ? String(it['origin_actor']) : null"
                        [originModel]="it['origin_model'] ? String(it['origin_model']) : null"
                        [approvedAt]="it['approved_at'] ? String(it['approved_at']) : null"
                      />
                    </td>
                    <td>
                      <lk-check-badge
                        [state]="String(it['effective_check_state'] || it['check_state'])"
                        [retracted]="Boolean(it['retracted'])"
                        [ungrounded]="isUngroundedHuman(it)"
                      />
                    </td>
                    <td class="muted">
                      @if (it['source_id']) {
                        <span class="mono">{{ sourceSlug(String(it['source_id'])) }}</span>
                        <span> · </span>
                      }
                      <span>{{ groundingSummary(it) }}</span>
                    </td>
                    <td class="col-actions">
                      <lk-export-menu kind="item" [entityId]="String(it['id'])" [compact]="true" />
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      }

      @if (tab() === 'questions') {
        <lk-open-questions-tab
          [newQuestionOpen]="newQuestionOpen()"
          [newOqText]="newOqText"
          [mutating]="mutating()"
          [loading]="loading()"
          [oqSearch]="oqSearch()"
          [oqType]="oqType()"
          [visibleQuestionTypes]="visibleQuestionTypes()"
          [filteredQuestions]="filteredOpenQuestions()"
          [totalDedupedCount]="dedupedOpenQuestions().length"
          [sourceSlugFn]="sourceSlugBound"
          [sourceTitleYearFn]="sourceTitleYearBound"
          (closeNewQuestion)="newQuestionOpen.set(false)"
          (newOqTextChange)="newOqText = $event"
          (createQuestion)="createOpenQuestion()"
          (oqSearchChange)="oqSearch.set($event)"
          (oqTypeChange)="oqType.set($event)"
          (openSource)="openPaper($event)"
          (jumpToClaim)="jumpToClaim($event)"
          (askInSynth)="askInSynth($event)"
        />
      }

      @if (tab() === 'methods') {
        <lk-methods [methods]="methods()" [sources]="sources()" [scope]="methodScope()" (changed)="load()" />
      }

      @if (tab() === 'clusters') {
        <lk-cluster-dendrogram
          [sources]="sources()"
          [collections]="allCollections()"
          [reviews]="reviews()"
          [clusters]="clusters()"
          (changed)="load()"
          (openCite)="cite.openItem($event)"
        />
      }

      @if (tab() === 'viz') {
        <div class="split-layout">
          <aside class="sidebar">
            <div class="card stack sub-form">
              <h3>Evidence Map</h3>
              <select aria-label="Start the evidence map from" [ngModel]="mapRoot()" (ngModelChange)="startMap($event)">
                <option value="">Start from…</option>
                @for (g of mapStarts(); track g.label) {
                  <optgroup [label]="g.label">
                    @for (o of g.options; track o.id) {
                      <option [value]="o.id">{{ o.text }}</option>
                    }
                  </optgroup>
                }
              </select>
            </div>

            <div class="card sub-form">
              <h3>Overview</h3>
              <div class="preset-grid">
                <button type="button" class="sm" [class.primary]="activePreset() === 'timeline'" (click)="buildPreset('timeline')">Timeline</button>
              </div>
            </div>

            <div class="card stack sub-form">
              <h3>Custom Figures</h3>
              <p class="muted tiny-hint mb-0">
                Create and refine custom figures with <code class="mono">/viz</code> in chat — saved figures live in
                <a routerLink="/synth">Synth &amp; Notes</a>.
              </p>
            </div>
          </aside>

          <section class="main-pane">
            @if (mapRoot(); as root) {
              <lk-evidence-map [root]="root" [sourceRefs]="sourceRefs()" (openRecord)="openVizRecord($event)" (start)="startMap($event)" />
            } @else if (activeViz(); as vz) {
              <div class="card">
                <div class="row between mb-sm">
                  <div class="row">
                    <h2 class="mb-0">{{ vz.title }}</h2>
                    <span class="chip">{{ vz.kind }}</span>
                  </div>
                </div>
                <lk-viz-view [panels]="vz.panels" [vizTitle]="vz.title" [sourceRefs]="sourceRefs()" (openRecord)="openVizRecord($event)" />
              </div>
            } @else {
              <div class="empty">
                Start an evidence map or open the Timeline overview on the left. Custom <code class="mono">/viz</code> figures live in <a routerLink="/synth">Synth &amp; Notes</a>.
              </div>
            }
          </section>
        </div>
      }
    </div>

    @if (selectedClaim(); as claim) {
      <lk-claim-inspector-drawer
        [claim]="claim"
        [confirmDiscard]="confirmDiscardInspector()"
        [editingStatement]="editingStatement()"
        [editStatementText]="editStatementText"
        [mutating]="mutating()"
        [online]="wsState.online()"
        [customClaimTypes]="wsState.customClaimTypes()"
        [inspectorAction]="inspectorAction()"
        [inspectorNote]="inspectorNote"
        [deleteDependents]="deleteDependents(claim)"
        [linkFormOpen]="linkFormOpen()"
        [quoteFormOpen]="quoteFormOpen()"
        [newQuoteId]="newQuoteId"
        [newQuoteText]="newQuoteText"
        [availableSourceQuotes]="availableInspectorQuotes(claim)"
        [linkSearch]="linkSearch()"
        [newLinkRel]="newLinkRel"
        [newLinkTargetId]="newLinkTargetId"
        [linkableItems]="linkableItems(String(claim['id']))"
        [incomingRelations]="incomingRelations(String(claim['id']))"
        [gradeLevelDraft]="gradeLevelDraft"
        [gradeBasisDraft]="gradeBasisDraft"
        [inspectorMeta]="inspectorMeta()"
        [displayKindFn]="displayKindBound"
        [normalizedClaimTypeFn]="normalizedClaimTypeBound"
        [claimTypeLabelFn]="claimTypeLabelBound"
        [sourceSlugFn]="sourceSlugBound"
        [itemStatementByIdFn]="itemStatementByIdBound"
        (requestClose)="requestCloseClaimInspector()"
        (cancelDiscard)="cancelDiscardInspector()"
        (confirmDiscardProceed)="confirmDiscardAndProceed()"
        (startEditStatement)="startEditStatement($event)"
        (cancelEditStatement)="cancelEditStatement()"
        (editStatementTextChange)="editStatementText = $event"
        (saveStatement)="saveStatement($event)"
        (setClaimType)="setClaimType($event.itemId, $event.claimType)"
        (setModelType)="setModelType($event.itemId, $event.modelType)"
        (approveClaim)="approveClaim($event)"
        (openAction)="openInspectorAction($event)"
        (cancelAction)="cancelInspectorAction()"
        (inspectorNoteChange)="inspectorNote = $event"
        (confirmReject)="confirmRejectClaim($event)"
        (confirmRetract)="confirmRetractClaim($event)"
        (unretractClaim)="unretractClaim($event)"
        (confirmDelete)="confirmDeleteClaim($event)"
        (findAnswers)="findAnswers($event)"
        (openComparison)="openComparisonForRq($event)"
        (verifyClaim)="launchJob('verify', $event, 'Verification job started')"
        (blindAuditClaim)="launchJob('verify', '--blind ' + $event, 'Blind audit job started')"
        (startMap)="startMap($event)"
        (openQuoteInPdf)="openQuoteInPdf($event.quote, $event.claim)"
        (toggleQuoteForm)="toggleQuoteForm(claim)"
        (newQuoteIdChange)="newQuoteId = $event"
        (newQuoteTextChange)="newQuoteText = $event"
        (addQuote)="addQuoteToClaim($event)"
        (removeQuote)="removeQuoteFromClaim($event.itemId, $event.quoteId)"
        (toggleLinkForm)="toggleLinkForm()"
        (linkSearchChange)="linkSearch.set($event)"
        (linkRelChange)="onLinkRelChange($event)"
        (newLinkTargetIdChange)="newLinkTargetId = $event"
        (addLink)="addClaimLink($event)"
        (openClaim)="openClaimInspector($event)"
        (removeLink)="removeLink($event.srcId, $event.rel, $event.dstId)"
        (gradeLevelDraftChange)="gradeLevelDraft = $event"
        (gradeBasisDraftChange)="gradeBasisDraft = $event"
        (saveGrade)="saveGrade($event)"
      />
    }
  `,
  styles: [`
    .page-head {
      margin-bottom: 0.45rem;
      padding-bottom: 0.35rem;
      border-bottom: 1px solid var(--border);
      gap: 0.65rem;
      align-items: center;
    }
    .page-head h1 { margin: 0; font-size: 1.2rem; }
    .head-left { gap: 0.85rem; align-items: center; flex-wrap: wrap; }
    .head-actions { gap: 0.4rem; align-items: center; }
    .export-ctx { gap: 0.3rem; align-items: center; }

    .subnav { display: flex; align-items: center; gap: 0.15rem; overflow-x: auto; }
    .subnav-tab {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.35rem 0.65rem;
      border: 0;
      border-bottom: 2px solid transparent;
      border-radius: 0;
      background: transparent;
      color: var(--muted);
      font-weight: 550;
      font-size: 0.86rem;
    }
    .subnav-tab:hover { background: transparent; color: var(--text); border-bottom-color: var(--border-strong); }
    .subnav-tab.active { background: transparent; color: var(--accent); border-bottom-color: var(--accent); }
    .tab-count {
      font-size: 0.72rem;
      padding: 0.04rem 0.36rem;
      border-radius: 999px;
      background: var(--surface-2);
      color: var(--muted);
    }
    .subnav-tab.active .tab-count { background: var(--accent-soft); color: var(--accent); }

    .scope-bar { display: flex; flex-direction: column; gap: 0.45rem; margin-bottom: 0.65rem; }
    .scope-row { gap: 0.45rem; flex-wrap: wrap; align-items: center; min-height: 28px; }
    .scope-summary { gap: 0.32rem; flex-wrap: wrap; align-items: center; flex: 1 1 auto; }
    .scope-label { margin-right: 0.1rem; }
    .scope-right { gap: 0.35rem; flex: 0 0 auto; }
    .scope-count { font-size: 0.76rem; }
    .tiny-hint { font-size: 0.78rem; }
    .mf-foot { margin-top: 0.25rem; padding-top: 0.5rem; border-top: 1px solid var(--border); flex-wrap: wrap; gap: 0.45rem; }
    .filter-chip { display: inline-flex; align-items: center; gap: 0.25rem; font-size: 0.76rem; }

    .filter-bar { display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; margin-bottom: 0.65rem; }
    .search-input { width: 205px; min-height: 30px; }
    .chip-group { gap: 0.26rem; flex-wrap: wrap; }
    .col-actions { width: 1%; white-space: nowrap; text-align: right; }
    .stmt-preview { line-height: 1.4; }
    .row-selected td { background: var(--accent-soft); }

    .sort-btn {
      border: 0;
      background: transparent;
      padding: 0;
      font: inherit;
      color: inherit;
      text-transform: inherit;
      letter-spacing: inherit;
      cursor: pointer;
    }
    .sort-btn:hover { color: var(--accent); background: transparent; }

    .link-row { display: flex; align-items: baseline; gap: 0.5rem; padding: 0.3rem 0; border-top: 1px solid var(--border); }
    .link-row:first-child { border-top: 0; padding-top: 0; }

    .split-layout {
      display: grid;
      grid-template-columns: 260px minmax(0, 1fr);
      gap: 1rem;
      align-items: start;
    }
    @media (max-width: 820px) {
      .split-layout { grid-template-columns: 1fr; }
    }
    .sidebar { display: flex; flex-direction: column; gap: 0.65rem; }
    .main-pane { min-width: 0; }
    .sub-form { padding: 0.85rem; margin-bottom: 0; }
    .preset-grid { display: flex; flex-wrap: wrap; gap: 0.35rem; }
  `],
})
export class KnowledgeComponent {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly check = inject(CheckService);
  private readonly claimSubmit = inject(ClaimSubmissionService, { optional: true }) ?? new ClaimSubmissionService();
  readonly wsState = inject(WorkspaceStateService);
  readonly cite = inject(CiteModalService);
  readonly String = String;
  readonly Boolean = Boolean;
  readonly Array = Array;
  readonly truncate = truncateText;
  readonly relationLabel = relationLabel;
  readonly isUngroundedHuman = isUngroundedHumanItem;

  private readonly routeTab = toSignal(
    this.route.paramMap.pipe(map((pm) => pm.get('tab') ?? 'claims')),
    { initialValue: 'claims' },
  );
  private readonly routeMap = toSignal(this.route.queryParamMap.pipe(map((q) => q.get('map') ?? '')), { initialValue: '' });
  private readonly routeCompare = toSignal(this.route.queryParamMap.pipe(map((q) => q.get('compare') ?? '')), { initialValue: '' });
  private readonly routeItem = toSignal(this.route.queryParamMap.pipe(map((q) => q.get('item') ?? '')), { initialValue: '' });
  private openedRouteItem = '';
  private readonly routeViz = toSignal(this.route.queryParamMap.pipe(map((q) => q.get('viz') ?? '')), { initialValue: '' });
  private readonly routeQuery = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });

  readonly tab = computed<KnowledgeTab>(() => {
    const raw = this.routeTab();
    if (raw === 'maps') return 'viz';
    if (raw === 'rqs') return 'claims';
    if ((VALID_TABS as readonly string[]).includes(raw)) return raw as KnowledgeTab;
    return 'claims';
  });

  readonly error = signal('');
  readonly loading = signal(true);
  readonly loadFailed = signal(false);
  readonly mutating = signal(false);
  readonly methods = signal<Record<string, unknown>[]>([]);
  readonly methodScope = computed(() => (this.hasMetaScope() ? new Set(this.matchingSources().map((x) => String(x['id']))) : null));
  readonly items = signal<Record<string, unknown>[]>([]);
  readonly compareRq = signal('');
  readonly sources = signal<Record<string, unknown>[]>([]);
  readonly allCollections = signal<Record<string, unknown>[]>([]);
  readonly allStudies = signal<Record<string, unknown>[]>([]);
  readonly reviews = signal<Record<string, unknown>[]>([]);
  readonly clusters = signal<Record<string, unknown>[]>([]);
  readonly rqTracking = signal<Record<string, unknown> | null>(null);
  readonly openQuestions = signal<Record<string, unknown>[]>([]);

  // Shared Collection & Metadata Filter State
  readonly activeCollections = signal<Set<string>>(new Set());
  readonly colMatchMode = signal<'any' | 'all'>('any');
  readonly metaFiltersOpen = signal(false);
  readonly sourceKindFilter = signal<'all' | 'paper' | 'transcript'>('all');
  readonly sourceIdFilter = signal('');
  readonly activeVenues = signal<Set<string>>(new Set());
  readonly yearMin = signal('');
  readonly yearMax = signal('');
  readonly authorFilter = signal('');
  readonly typeFilter = signal('');
  readonly studyFilter = signal('');
  readonly includeUnattached = signal(true);

  // Claims tab state
  readonly newClaimOpen = signal(false);
  newKind: 'synthesized' | 'question' = 'synthesized';
  readonly hasLegacyModels = computed(() => this.items().some((it) => String(it['kind']) === 'model'));
  readonly removedCustomTypes = computed<Array<{ slug: string; label: string }>>(() => {
    const customTypes = this.wsState.customClaimTypes();
    const configured = new Set(customTypes.map((ct) => ct.slug));
    const builtin = new Set(['finding', 'cited', 'synthesized', 'question', 'model']);
    const slugs = new Set<string>();
    for (const it of this.items()) {
      const raw = String(it['claim_type'] ?? '').trim().toLowerCase();
      const clean = raw.startsWith('custom:') ? raw.slice(7) : raw;
      if (clean && !builtin.has(clean) && !configured.has(clean)) slugs.add(clean);
    }
    const cur = this.claimKind();
    if (cur.startsWith('custom:')) {
      const clean = cur.slice(7).trim().toLowerCase();
      if (clean && !builtin.has(clean) && !configured.has(clean)) slugs.add(clean);
    }
    return Array.from(slugs)
      .sort((a, b) => a.localeCompare(b))
      .map((slug) => ({ slug, label: formatClaimTypeSlug(slug, customTypes) || slug }));
  });
  newStatement = '';
  newExpectedAnswer = '';
  readonly newCustomTypeOpen = signal(false);
  newCustomTypeLabel = '';
  newCustomTypeDesc = '';
  readonly rqPanelOpen = signal(false);
  readonly claimSearch = signal('');
  readonly claimCheck = signal<CheckFilter>('all');
  readonly claimKind = signal<string>('all');
  readonly claimOwner = signal<string>('all');
  readonly claimSortBy = signal<ClaimSortKey>('updated');
  readonly claimSortDir = signal<'asc' | 'desc'>('desc');
  readonly showRqTracking = computed(() => this.rqPanelOpen());

  // Slide-over Claim Inspector state
  readonly selectedClaimId = signal('');
  readonly editingStatement = signal(false);
  editStatementText = '';
  readonly inspectorAction = signal<'' | 'reject' | 'retract' | 'delete'>('');
  inspectorNote = '';
  readonly linkFormOpen = signal(false);
  readonly quoteFormOpen = signal(false);
  newQuoteId = '';
  newQuoteText = '';
  readonly inspectorSourceQuotes = signal<Record<string, unknown>[]>([]);
  private quoteLoadSeq = 0;
  private metaSeq = 0;
  readonly linkSearch = signal('');
  newLinkRel: 'supported_by' | 'supports' | 'contests' | 'answers' = 'supported_by';
  readonly reversedLinks = signal<Record<string, unknown>[]>([]);
  newLinkTargetId = '';
  gradeLevelDraft = '';
  gradeBasisDraft = '';
  private savedGradeLevel = '';
  private savedGradeBasis = '';
  readonly confirmDiscardInspector = signal(false);
  private pendingInspectorAction: (() => void) | null = null;
  readonly inspectorMeta = signal<{ impact: Record<string, unknown>[]; history: Record<string, unknown>[] } | null>(null);

  // Future Work & Open Questions tab state
  readonly newQuestionOpen = signal(false);
  newOqText = '';
  readonly oqSearch = signal('');
  readonly oqType = signal('all');
  readonly questionTypes = [
    { value: 'all', label: 'All' },
    { value: 'future_work', label: 'Future work' },
    { value: 'yours', label: 'Yours' },
    { value: 'proposed', label: 'Proposed' },
    { value: 'disagreement', label: 'Disagreements' },
    { value: 'unanswered_rq', label: 'Unanswered RQs' },
  ];

  // Visualizations tab state
  readonly activeViz = signal<ActiveVizState | null>(null);
  readonly activePreset = signal<VizPreset | ''>('');
  readonly mapRoot = signal('');
  readonly mapStarts = computed(() => {
    const items = this.scopedItems().filter((it) => !it['retracted']);
    const of = (label: string, kinds: string[]) => ({
      label,
      options: items.filter((it) => kinds.includes(String(it['kind']))).map((it) => ({ id: String(it['id']), text: this.truncate(String(it['statement']), 80) })),
    });
    const papers = this.matchingSources().map((s) => ({ id: String(s['id']), text: this.truncate(String(s['title'] || s['slug']), 80) }));
    const hasModels = items.some((it) => String(it['kind']) === 'model');
    const groups = [of('Questions', ['question']), of(hasModels ? 'Syntheses, explanations and processes' : 'Syntheses', ['synthesized', 'model']), { label: 'Sources', options: papers }];
    const root = this.mapRoot();
    if (root && !groups.some((g) => g.options.some((o) => o.id === root))) {
      groups.unshift({ label: 'Current', options: [{ id: root, text: this.truncate(this.itemStatementById(root), 80) }] });
    }
    return groups.filter((g) => g.options.length > 0);
  });
  readonly sourceRefs = computed<ReadonlySet<string>>(
    () => new Set(this.sources().flatMap((s) => [String(s['slug']), String(s['id'])])),
  );

  private loadSeq = 0;
  private prevClaimFocusEl: HTMLElement | null = null;
  private readonly compareScrollTick = signal(0);

  readonly answerGroupsBound = (entry: RqTrackingEntry) => this.answerGroups(entry);
  readonly displayKindBound = (it: Record<string, unknown>) => this.displayKind(it);
  readonly sourceSlugBound = (id: string) => this.sourceSlug(id);
  readonly sourceTitleYearBound = (id: string) => this.sourceTitleYear(id);
  readonly aimTextBound = (it: Record<string, unknown>) => this.aimText(it);
  readonly normalizedClaimTypeBound = (claim: Record<string, unknown>) => this.normalizedClaimType(claim);
  readonly claimTypeLabelBound = (slug: string) => this.wsState.claimTypeLabel(slug);
  readonly itemStatementByIdBound = (id: string) => this.itemStatementById(id);

  readonly selectedClaim = computed(() => {
    const id = this.selectedClaimId();
    if (!id) return null;
    return this.items().find((it) => String(it['id']) === id) ?? null;
  });

  private readonly sourceFacets = computed(() => computeSourceFacets(this.sources()));
  readonly venueFacets = computed(() => this.sourceFacets().venues);
  readonly allAuthors = computed(() => this.sourceFacets().authors);
  readonly allPaperTypes = computed(() => this.sourceFacets().paperTypes);

  private readonly sourceCriteria = computed<SourceFilterCriteria>(() => ({
    sourceId: this.sourceIdFilter(),
    kind: this.sourceKindFilter(),
    collections: this.activeCollections(),
    collectionMatchMode: this.colMatchMode(),
    venues: this.activeVenues(),
    yearMin: this.yearMin(),
    yearMax: this.yearMax(),
    author: this.authorFilter(),
    paperType: this.typeFilter(),
    study: this.studyFilter(),
  }));

  readonly activeMetaFilterCount = computed(() =>
    countActiveSourceFilters({ ...this.sourceCriteria(), collections: undefined }),
  );
  readonly totalScopeFilterCount = computed(() => countActiveSourceFilters(this.sourceCriteria()));
  readonly hasMetaScope = computed(() => this.totalScopeFilterCount() > 0);

  readonly matchingSources = computed(() => {
    if (!this.hasMetaScope()) return this.sources();
    return filterSourcesByCriteria(this.sources(), this.allCollections(), this.sourceCriteria());
  });

  readonly matchingSourceIds = computed(() => new Set(this.matchingSources().map((s) => String(s['id']))));

  private readonly itemSourceMap = computed(() => computeItemSourceMap(this.items(), this.rqTracking()));

  readonly scopedItems = computed(() => {
    if (!this.hasMetaScope()) return this.items();
    const allowed = this.matchingSourceIds();
    const incGlobal = this.includeUnattached();
    const srcMap = this.itemSourceMap();
    return this.items().filter((it) => {
      const sids = srcMap.get(String(it['id']));
      if (!sids || sids.size === 0) return incGlobal;
      for (const sid of sids) {
        if (allowed.has(sid)) return true;
      }
      return false;
    });
  });

  readonly rqModeA = computed<RqTrackingEntry[]>(() => {
    const list = (this.rqTracking()?.['mode_a_vault_rqs'] as Record<string, unknown>[] | undefined) ?? [];
    const scoped = this.hasMetaScope();
    const allowedSources = this.matchingSourceIds();
    const allowedItemIds = new Set(this.scopedItems().map((it) => String(it['id'])));
    const incGlobal = this.includeUnattached();
    const mapped = list.map((e) => {
      const rq = (e['rq'] as Record<string, unknown>) ?? {};
      const rawAns = ((e['answering_items'] as unknown[]) ?? []).map(String);
      const rawCov = (e['paper_coverage'] as Record<string, unknown>[]) ?? [];
      return {
        id: String(rq['id'] ?? ''),
        statement: String(rq['statement'] ?? ''),
        owner: String(rq['owner'] ?? 'human'),
        answeringIds: scoped ? rawAns.filter((aid) => allowedItemIds.has(aid)) : rawAns,
        coverage: scoped ? rawCov.filter((c) => allowedSources.has(String(c['source_id'] ?? ''))) : rawCov,
        hasAnyRaw: rawAns.length > 0 || rawCov.length > 0,
      };
    });
    const kept = scoped
      ? mapped.filter((m) => m.answeringIds.length > 0 || m.coverage.length > 0 || (!m.hasAnyRaw && incGlobal))
      : mapped;
    return kept.map(({ id, statement, owner, answeringIds, coverage }) => ({
      id,
      statement,
      owner,
      answeringIds,
      coverage,
      passages: coverage.flatMap((c) => (c['passages'] as Record<string, unknown>[] | undefined) ?? []),
    }));
  });

  answerGroups(entry: { answeringIds: string[] }): Array<{ title: string; items: Record<string, unknown>[] }> {
    const ids = new Set(entry.answeringIds);
    const items = this.items().filter((it) => ids.has(String(it['id'])) && !it['retracted'] && it['check_state'] !== 'rejected');
    const of = (...kinds: string[]) => items.filter((it) => kinds.includes(String(it['kind'])));
    const aims = (it: Record<string, unknown>) => ((it['paper_questions'] as unknown[] | undefined) ?? []).length;
    const synthItems = of('synthesized', 'model');
    const hasModels = synthItems.some((it) => String(it['kind']) === 'model');
    return [
      { title: 'Findings', items: of('finding').sort((a, b) => Number(aims(b) > 0) - Number(aims(a) > 0)) },
      { title: 'Cited claims', items: of('cited') },
      { title: hasModels ? 'Syntheses and explanations' : 'Syntheses', items: synthItems },
    ].filter((g) => g.items.length > 0);
  }

  aimText(it: Record<string, unknown>): string {
    const aims = (it['paper_questions'] as Record<string, unknown>[] | undefined) ?? [];
    return aims.length > 0 ? `Paper’s aim: ${aims.map((a) => a['question']).join('; ')}` : 'No stated aim linked';
  }

  async findAnswers(rqId: string): Promise<void> {
    const res = await this.api.client.POST('/api/jobs', { body: { cmd: 'propose', text: `answers ${rqId}` } });
    if (res.error) this.toast.show(extractError(res.error, 'Could not start /propose answers'), 'error');
    else this.toast.show('Looking for answers. They appear here as they are found.', 'success');
  }

  readonly checkStateCounts = computed(() => {
    const counts = { all: 0, unchecked: 0, objection: 0, expired: 0, checked: 0, rejected: 0, retracted: 0 };
    for (const it of this.scopedItems()) {
      counts.all += 1;
      if (Boolean(it['retracted'])) {
        counts.retracted += 1;
        continue;
      }
      const eff = String(it['effective_check_state'] || it['check_state'] || 'unchecked');
      if (eff in counts) counts[eff as keyof typeof counts] += 1;
    }
    return counts;
  });

  readonly filteredClaims = computed(() => {
    const q = this.claimSearch();
    const chk = this.claimCheck();
    const kind = this.claimKind();
    const owner = this.claimOwner();
    const customTypes = this.wsState.customClaimTypes();
    const matched = this.scopedItems().filter((it) => {
      const retracted = Boolean(it['retracted']);
      const eff = String(it['effective_check_state'] || it['check_state'] || 'unchecked');
      if (chk === 'retracted') {
        if (!retracted) return false;
      } else if (chk !== 'all') {
        if (retracted || eff !== chk) return false;
      }
      if (!matchesClaimKindFilter(it, kind)) return false;
      if (owner !== 'all' && String(it['owner']) !== owner) return false;
      if (q.trim()) {
        const srcSlug = it['source_id'] ? this.sourceSlug(String(it['source_id'])) : '';
        const hay = `${it['id'] ?? ''} ${it['statement'] ?? ''} ${it['design'] ?? ''} ${it['scope_text'] ?? ''} ${srcSlug} ${kindLabel(it, customTypes)} ${it['owner'] ?? ''} ${eff}`;
        if (!matchesSearchTokens(hay, q)) return false;
      }
      return true;
    });
    return sortClaims(matched, this.claimSortBy(), this.claimSortDir(), (sid) => this.sourceSlug(sid), customTypes);
  });

  readonly dedupedOpenQuestions = computed(() => deduplicateOpenQuestions(this.openQuestions()));

  readonly visibleQuestionTypes = computed(() => {
    const hasSparse = this.dedupedOpenQuestions().some((q) => String(q['type'] ?? '') === 'sparse_cluster');
    return hasSparse
      ? [...this.questionTypes, { value: 'sparse_cluster', label: 'Sparse clusters' }]
      : this.questionTypes;
  });

  readonly filteredOpenQuestions = computed(() => {
    const q = this.oqSearch().trim();
    const t = this.oqType();
    const scoped = this.hasMetaScope();
    const allowed = this.matchingSourceIds();
    const incGlobal = this.includeUnattached();
    return this.dedupedOpenQuestions().filter((item) => {
      if (t === 'unanswered_rq') {
        if (!item['unanswered'] && String(item['type'] ?? '') !== 'unanswered_rq') return false;
      } else if (t !== 'all' && String(item['type'] ?? '') !== t) {
        return false;
      }
      if (scoped) {
        const sids: string[] = [];
        if (item['source_id']) sids.push(String(item['source_id']));
        if (Array.isArray(item['source_ids'])) {
          for (const rawSid of item['source_ids'] as unknown[]) {
            const s = String(rawSid ?? '').trim();
            if (s && !sids.includes(s)) sids.push(s);
          }
        }
        if (sids.length > 0) {
          if (!sids.some((sid) => allowed.has(sid))) return false;
        } else if (!incGlobal) {
          return false;
        }
      }
      if (q) {
        const srcTitles: string[] = [];
        if (item['source_id']) srcTitles.push(this.sourceTitleYear(String(item['source_id'])));
        if (Array.isArray(item['source_ids'])) {
          for (const rawSid of item['source_ids'] as unknown[]) {
            const s = String(rawSid ?? '').trim();
            if (s) srcTitles.push(this.sourceTitleYear(s));
          }
        }
        const hay = `${item['id'] ?? ''} ${item['text'] ?? ''} ${item['type'] ?? ''} ${srcTitles.join(' ')}`;
        if (!matchesSearchTokens(hay, q)) return false;
      }
      return true;
    });
  });

  toggleCollectionFilter(name: string): void {
    this.activeCollections.update((set) => {
      const next = new Set(set);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  toggleVenueFilter(venue: string): void {
    this.activeVenues.update((set) => {
      const next = new Set(set);
      if (next.has(venue)) next.delete(venue);
      else next.add(venue);
      return next;
    });
  }

  clearMetaFilters(): void {
    this.activeCollections.set(new Set());
    this.sourceKindFilter.set('all');
    this.sourceIdFilter.set('');
    this.activeVenues.set(new Set());
    this.yearMin.set('');
    this.yearMax.set('');
    this.authorFilter.set('');
    this.typeFilter.set('');
    this.studyFilter.set('');
  }

  constructor() {
    let lastCompareTick = 0;
    afterRenderEffect(() => {
      const tick = this.compareScrollTick();
      const rq = this.compareRq();
      if (!rq || tick === lastCompareTick || typeof document === 'undefined') return;
      const card = Array.from(document.querySelectorAll<HTMLElement>('[data-rq-card]')).find(
        (el) => el.getAttribute('data-rq-card') === rq,
      );
      if (!card) return;
      lastCompareTick = tick;
      scrollIntoViewRespectingMotion(card, { block: 'start' });
    });

    effect(() => {
      const raw = this.routeTab();
      if (raw === 'maps') {
        untracked(() => void this.router.navigate(['/knowledge', 'viz'], { replaceUrl: true }));
      } else if (raw === 'rqs') {
        untracked(() => {
          this.claimKind.set('question');
          this.rqPanelOpen.set(true);
          void this.router.navigate(['/knowledge', 'claims'], {
            queryParams: { kind: 'question' },
            queryParamsHandling: 'merge',
            replaceUrl: true,
          });
        });
      }
    });

    watchEventsTables(this.events, KNOWLEDGE_SSE_TABLES, () => void this.load(), {
      loadImmediately: true,
    });

    effect(() => {
      const pm = this.routeQuery();
      const q = pm.get('q') ?? '';
      const chk = (pm.get('check') ?? 'all') as CheckFilter;
      const kind = pm.get('kind') ?? 'all';
      const owner = pm.get('owner') ?? 'all';
      const sort = (pm.get('sort') ?? 'updated') as ClaimSortKey;
      const dir = pm.get('dir') === 'asc' ? 'asc' : 'desc';
      const validChecks: readonly string[] = ['all', 'unchecked', 'objection', 'expired', 'checked', 'rejected', 'retracted'];
      const validSorts: readonly string[] = ['statement', 'kind', 'owner', 'check', 'source', 'updated'];
      untracked(() => {
        if (this.claimSearch().trim() !== q.trim()) this.claimSearch.set(q);
        const nextChk: CheckFilter = validChecks.includes(chk) ? chk : 'all';
        if (this.claimCheck() !== nextChk) this.claimCheck.set(nextChk);
        if (this.claimKind() !== kind) {
          this.claimKind.set(kind);
          if (kind === 'question') this.rqPanelOpen.set(true);
        }
        if (this.claimOwner() !== owner) this.claimOwner.set(owner);
        const nextSort: ClaimSortKey = validSorts.includes(sort) ? sort : 'updated';
        if (this.claimSortBy() !== nextSort) this.claimSortBy.set(nextSort);
        if (this.claimSortDir() !== dir) this.claimSortDir.set(dir);
      });
    });

    effect(() => {
      const id = this.routeItem();
      if (!id) {
        if (this.openedRouteItem) {
          this.openedRouteItem = '';
          untracked(() => {
            if (this.selectedClaimId()) this.closeClaimInspector(false);
          });
        }
        return;
      }
      if (id === this.openedRouteItem || !this.items().some((it) => String(it['id']) === id)) return;
      this.openedRouteItem = id;
      untracked(() => this.openClaimInspector(id, false));
    });
    effect(() => {
      const slug = this.routeViz();
      if (slug) {
        untracked(() => void this.router.navigate(['/synth'], { queryParams: { viz: slug }, replaceUrl: true }));
      }
    });
    effect(() => {
      const rq = this.routeCompare();
      untracked(() => {
        if (rq) {
          if (this.compareRq() !== rq) this.compareRq.set(rq);
          this.rqPanelOpen.set(true);
          this.compareScrollTick.update((n) => n + 1);
        } else if (this.compareRq()) {
          this.compareRq.set('');
        }
      });
    });
    effect(() => {
      const root = this.routeMap();
      untracked(() => {
        if (root) {
          if (this.activePreset()) this.activePreset.set('');
          if (this.mapRoot() !== root) this.mapRoot.set(root);
        } else if (this.mapRoot()) {
          this.mapRoot.set('');
        }
      });
    });

    effect(() => {
      this.matchingSources();
      this.scopedItems();
      this.rqTracking();
      const preset = untracked(() => this.activePreset());
      if (preset) {
        untracked(() => this.buildPreset(preset));
      }
    });
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.selectedClaimId()) {
      this.requestCloseClaimInspector();
    }
  }

  setTab(t: KnowledgeTab): void {
    this.error.set('');
    void this.router.navigate(['/knowledge', t]);
  }

  toggleRqPanel(): void {
    this.rqPanelOpen.update((v) => !v);
  }

  openComparisonForRq(rqId: string): void {
    this.closeClaimInspector(false);
    this.rqPanelOpen.set(true);
    if (this.compareRq() !== rqId) {
      this.toggleCompareRq(rqId);
    } else {
      this.compareScrollTick.update((n) => n + 1);
    }
  }

  private syncClaimFilterQueryParams(): void {
    const q = this.claimSearch().trim();
    const check = this.claimCheck();
    const kind = this.claimKind();
    const owner = this.claimOwner();
    const sort = this.claimSortBy();
    const dir = this.claimSortDir();
    void this.router.navigate([], {
      queryParams: {
        q: q || null,
        check: check === 'all' ? null : check,
        kind: kind === 'all' ? null : kind,
        owner: owner === 'all' ? null : owner,
        sort: sort === 'updated' ? null : sort,
        dir: sort === 'updated' && dir === 'desc' ? null : dir,
      },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  setClaimSearch(v: string): void { this.claimSearch.set(v); this.syncClaimFilterQueryParams(); }
  setClaimCheck(v: CheckFilter): void { this.claimCheck.set(v); this.syncClaimFilterQueryParams(); }
  setClaimKind(v: string): void {
    this.claimKind.set(v);
    if (v === 'question') this.rqPanelOpen.set(true);
    this.syncClaimFilterQueryParams();
  }
  setClaimOwner(v: string): void { this.claimOwner.set(v); this.syncClaimFilterQueryParams(); }

  toggleSort(col: ClaimSortKey): void {
    if (this.claimSortBy() === col) {
      this.claimSortDir.set(this.claimSortDir() === 'asc' ? 'desc' : 'asc');
    } else {
      this.claimSortBy.set(col);
      this.claimSortDir.set(col === 'updated' ? 'desc' : 'asc');
    }
    this.syncClaimFilterQueryParams();
  }

  ariaSort(col: ClaimSortKey): 'ascending' | 'descending' | 'none' {
    if (this.claimSortBy() !== col) return 'none';
    return this.claimSortDir() === 'asc' ? 'ascending' : 'descending';
  }

  sortArrow(col: ClaimSortKey): string {
    if (this.claimSortBy() !== col) return '';
    return this.claimSortDir() === 'asc' ? ' ↑' : ' ↓';
  }

  toggleCompareRq(rqId: string): void {
    const next = this.compareRq() === rqId ? '' : rqId;
    this.compareRq.set(next);
    if (next) {
      this.rqPanelOpen.set(true);
      this.compareScrollTick.update((n) => n + 1);
    }
    void this.router.navigate([], {
      queryParams: { compare: next || null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  async load(): Promise<void> {
    const seq = ++this.loadSeq;
    try {
      const [its, srcs, cols, sts, cls, revs, rev, rqt, oqs, mts] = await Promise.all([
        this.api.client.GET('/api/knowledge/items'),
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
        this.api.client.GET('/api/collections'),
        this.api.client.GET('/api/studies'),
        this.api.client.GET('/api/synthesis/clusters'),
        this.api.client.GET('/api/reviews'),
        this.api.client.GET('/api/knowledge/links/reversed'),
        this.api.client.GET('/api/synthesis/rq-tracking'),
        this.api.client.GET('/api/synthesis/questions'),
        this.api.client.GET('/api/methods'),
      ]);
      if (seq !== this.loadSeq) return;
      const firstErr = [its, srcs, cols, sts, cls, revs, rev, rqt, oqs, mts].find((r) => r.error)?.error;
      if (firstErr) {
        this.loadFailed.set(true);
        this.error.set(extractError(firstErr, 'Could not load knowledge data'));
      } else {
        this.loadFailed.set(false);
        this.error.set('');
      }
      if (its.data) this.items.set(its.data as Record<string, unknown>[]);
      if (srcs.data) this.sources.set(srcs.data as Record<string, unknown>[]);
      if (cols.data) this.allCollections.set(cols.data as Record<string, unknown>[]);
      if (sts.data) this.allStudies.set(sts.data as Record<string, unknown>[]);
      if (cls.data) this.clusters.set(cls.data as Record<string, unknown>[]);
      if (revs.data) {
        const list = (revs.data as Record<string, unknown>[]).filter(
          (r) => String(r['kind'] ?? 'review') === 'review',
        );
        this.reviews.set(list);
      }
      if (rev.data) this.reversedLinks.set(rev.data as Record<string, unknown>[]);
      if (rqt.data) this.rqTracking.set(rqt.data as Record<string, unknown>);
      if (oqs.data) this.openQuestions.set(oqs.data as Record<string, unknown>[]);
      if (mts.data) this.methods.set(mts.data as Record<string, unknown>[]);
      if (this.compareRq()) this.compareScrollTick.update((n) => n + 1);
    } catch {
      if (seq !== this.loadSeq) return;
      const msg = 'Could not load knowledge data — network error';
      this.loadFailed.set(true);
      this.error.set(msg);
      this.toast.show(msg, 'error');
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
    }
  }

  displayKind(it: Record<string, unknown>): string {
    return kindLabel(it, this.wsState.customClaimTypes());
  }

  normalizedClaimType(claim: Record<string, unknown>): string {
    const raw = String(claim['claim_type'] ?? '').trim().toLowerCase();
    const clean = raw.startsWith('custom:') ? raw.slice(7) : raw;
    if (!clean || clean === 'finding') return '';
    return clean;
  }

  async addCustomClaimType(): Promise<void> {
    const label = this.newCustomTypeLabel.trim();
    if (!label || this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () => this.wsState.addCustomClaimType(label, this.newCustomTypeDesc.trim()),
      okMsg: (added) => `Custom claim type “${added.label}” added`,
      errMsg: 'Could not add custom claim type',
      onSuccess: () => {
        this.newCustomTypeLabel = '';
        this.newCustomTypeDesc = '';
        this.newCustomTypeOpen.set(false);
      },
    });
  }

  async setClaimType(itemId: string, claimType: string): Promise<void> {
    if (this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { claim_type: claimType || '' },
        }),
      okMsg: claimType
        ? `Claim type set to ${this.wsState.claimTypeLabel(claimType)}`
        : 'Claim type set to Standard Finding',
      errMsg: 'Could not update claim type',
      onSuccess: async () => {
        await this.load();
        await this.loadInspectorMeta(itemId);
      },
    });
  }

  async createItem(): Promise<void> {
    const stmt = this.newStatement.trim();
    if (!stmt || this.mutating()) return;
    const kind = this.newKind;
    this.error.set('');
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/knowledge/items', {
          body: {
            kind,
            model_type: '',
            statement: stmt,
            expected_answer: kind === 'question' ? this.newExpectedAnswer.trim() : '',
            quote_ids: [],
            supports: [],
            contests: [],
            answers: [],
          },
        }),
      okMsg: kind === 'question' ? 'Research question created' : 'Item created',
      errMsg: 'Create failed',
      onSuccess: async () => {
        this.newStatement = '';
        this.newExpectedAnswer = '';
        this.newClaimOpen.set(false);
        await this.load();
      },
    });
  }

  isInspectorDirty(): boolean {
    const claim = this.selectedClaim();
    if (!claim) return false;
    if (this.editingStatement() && this.editStatementText.trim() !== String(claim['statement'] ?? '').trim()) {
      return true;
    }
    if ((this.inspectorAction() === 'reject' || this.inspectorAction() === 'retract') && this.inspectorNote.trim().length > 0) {
      return true;
    }
    if (this.linkFormOpen() && Boolean(this.newLinkTargetId)) {
      return true;
    }
    if (this.quoteFormOpen() && Boolean(this.newQuoteId || this.newQuoteText.trim())) {
      return true;
    }
    if (claim['kind'] === 'synthesized' || claim['kind'] === 'model') {
      if (this.gradeLevelDraft !== this.savedGradeLevel || this.gradeBasisDraft.trim() !== this.savedGradeBasis) {
        return true;
      }
    }
    return false;
  }

  openClaimInspector(itemId: string, syncUrl = true): void {
    const apply = () => {
      if (!this.selectedClaimId() && typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
        this.prevClaimFocusEl = document.activeElement;
      }
      this.confirmDiscardInspector.set(false);
      this.pendingInspectorAction = null;
      this.selectedClaimId.set(itemId);
      this.editingStatement.set(false);
      this.inspectorAction.set('');
      this.inspectorNote = '';
      this.linkFormOpen.set(false);
      this.quoteFormOpen.set(false);
      this.newQuoteId = '';
      this.newQuoteText = '';
      this.inspectorSourceQuotes.set([]);
      this.inspectorMeta.set(null);
      this.linkSearch.set('');
      this.newLinkTargetId = '';
      const item = this.items().find((it) => String(it['id']) === itemId);
      const grade = (item?.['grade'] as Record<string, unknown> | null | undefined) ?? null;
      const gOverall = grade?.['overall'] ?? grade?.['level'];
      this.gradeLevelDraft = gOverall ? String(gOverall) : '';
      this.gradeBasisDraft = grade?.['basis'] ? String(grade['basis']) : '';
      this.savedGradeLevel = this.gradeLevelDraft;
      this.savedGradeBasis = this.gradeBasisDraft.trim();
      if (syncUrl) {
        this.openedRouteItem = itemId;
        void this.router.navigate([], { queryParams: { item: itemId }, queryParamsHandling: 'merge' });
      }
      void this.loadInspectorMeta(itemId);
    };
    if (this.selectedClaimId() && this.selectedClaimId() !== itemId && this.isInspectorDirty()) {
      this.pendingInspectorAction = apply;
      this.confirmDiscardInspector.set(true);
      return;
    }
    apply();
  }

  requestCloseClaimInspector(): void {
    if (this.isInspectorDirty()) {
      this.pendingInspectorAction = () => this.closeClaimInspector(true);
      this.confirmDiscardInspector.set(true);
      return;
    }
    this.closeClaimInspector(true);
  }

  cancelDiscardInspector(): void {
    this.confirmDiscardInspector.set(false);
    this.pendingInspectorAction = null;
  }

  confirmDiscardAndProceed(): void {
    const fn = this.pendingInspectorAction;
    this.confirmDiscardInspector.set(false);
    this.pendingInspectorAction = null;
    if (fn) fn();
    else this.closeClaimInspector(true);
  }

  closeClaimInspector(syncUrl = true): void {
    this.confirmDiscardInspector.set(false);
    this.pendingInspectorAction = null;
    this.selectedClaimId.set('');
    this.openedRouteItem = '';
    if (syncUrl && this.routeItem()) {
      void this.router.navigate([], { queryParams: { item: null }, queryParamsHandling: 'merge', replaceUrl: true });
    }
    this.editingStatement.set(false);
    this.inspectorAction.set('');
    this.inspectorNote = '';
    this.linkFormOpen.set(false);
    this.quoteFormOpen.set(false);
    this.newQuoteId = '';
    this.newQuoteText = '';
    this.inspectorSourceQuotes.set([]);
    this.linkSearch.set('');
    this.newLinkTargetId = '';
    ++this.metaSeq;
    this.inspectorMeta.set(null);
    const prev = this.prevClaimFocusEl;
    this.prevClaimFocusEl = null;
    if (prev && prev.isConnected) {
      queueMicrotask(() => prev.focus());
    }
  }

  private async loadInspectorMeta(itemId: string): Promise<void> {
    const seq = ++this.metaSeq;
    try {
      const [imp, hist] = await Promise.all([
        this.api.client.GET('/api/knowledge/items/{item_id}/impact', { params: { path: { item_id: itemId } } }),
        this.api.client.GET('/api/knowledge/items/{item_id}/history', { params: { path: { item_id: itemId } } }),
      ]);
      if (seq !== this.metaSeq || this.selectedClaimId() !== itemId) return;
      this.inspectorMeta.set({
        impact: ((imp.data as Record<string, unknown>)?.['affected'] as Record<string, unknown>[]) ?? [],
        history: (hist.data as Record<string, unknown>[]) ?? [],
      });
    } catch {
      if (seq !== this.metaSeq || this.selectedClaimId() !== itemId) return;
      this.inspectorMeta.set({ impact: [], history: [] });
    }
  }

  startEditStatement(claim: Record<string, unknown>): void {
    this.editStatementText = String(claim['statement'] ?? '');
    this.editingStatement.set(true);
  }

  cancelEditStatement(): void {
    this.editingStatement.set(false);
    this.confirmDiscardInspector.set(false);
  }

  availableInspectorQuotes(claim: Record<string, unknown>): Record<string, unknown>[] {
    const existing = new Set(
      ((claim['quotes'] as Record<string, unknown>[] | undefined) ?? []).map((q) => String(q['id'] ?? '')),
    );
    return this.inspectorSourceQuotes().filter((q) => !existing.has(String(q['id'] ?? '')));
  }

  async toggleQuoteForm(claim: Record<string, unknown>): Promise<void> {
    if (this.quoteFormOpen()) {
      ++this.quoteLoadSeq;
      this.quoteFormOpen.set(false);
      this.newQuoteId = '';
      this.newQuoteText = '';
      return;
    }
    const seq = ++this.quoteLoadSeq;
    const claimId = String(claim['id'] ?? '');
    this.newQuoteId = '';
    this.newQuoteText = '';
    this.quoteFormOpen.set(true);
    const sid = String(claim['source_id'] ?? '').trim();
    try {
      const res = sid
        ? await this.api.client.GET('/api/quotes', { params: { query: { source_id: sid } } })
        : await this.api.client.GET('/api/quotes');
      if (seq !== this.quoteLoadSeq || this.selectedClaimId() !== claimId) return;
      const raw = (res.data as Record<string, unknown>[] | undefined) ?? [];
      this.inspectorSourceQuotes.set(
        raw.filter((q) => String(q['check_state'] ?? '') !== 'rejected' && String(q['label'] ?? '').toLowerCase() !== 'critique'),
      );
    } catch {
      if (seq === this.quoteLoadSeq && this.selectedClaimId() === claimId) {
        this.inspectorSourceQuotes.set([]);
      }
    }
  }

  async addQuoteToClaim(itemId: string): Promise<void> {
    if (this.mutating()) return;
    const claim = this.selectedClaim();
    if (!claim || String(claim['id']) !== itemId) return;
    const sid = String(claim['source_id'] ?? '').trim();
    const existingIds = ((claim['quotes'] as Record<string, unknown>[] | undefined) ?? [])
      .map((q) => String(q['id'] ?? ''))
      .filter(Boolean);
    const presetQid = this.newQuoteId.trim();
    const rawText = this.newQuoteText.trim();
    if (!presetQid && (!rawText || !sid)) return;
    let unverifiedFallback = false;
    let added = false;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      errMsg: 'Could not attach quotation',
      task: async () => {
        let qid = presetQid;
        if (!qid) {
          const qRes = await this.claimSubmit.createVerifiedQuote({
            source_id: sid,
            text: rawText,
            allowUnverifiedFallback: true,
            fallbackError: 'Could not create backing quote',
          });
          unverifiedFallback = qRes.unverifiedFallback;
          if (!qRes.ok || !qRes.quoteId) {
            return { error: qRes.error ?? 'Could not create backing quote' };
          }
          qid = qRes.quoteId;
        }
        if (!qid || existingIds.includes(qid)) {
          this.quoteFormOpen.set(false);
          return { data: {} };
        }
        added = true;
        return this.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { quote_ids: [...existingIds, qid] },
        });
      },
      onSuccess: async () => {
        if (!added) return;
        this.quoteFormOpen.set(false);
        this.newQuoteId = '';
        this.newQuoteText = '';
        this.toast.show(
          unverifiedFallback ? 'Quotation added (exact verbatim verification failed)' : 'Quotation added',
          unverifiedFallback ? 'info' : 'success',
        );
        await this.load();
        await this.loadInspectorMeta(itemId);
      },
    });
  }

  async removeQuoteFromClaim(itemId: string, quoteId: string): Promise<void> {
    if (this.mutating()) return;
    const claim = this.selectedClaim();
    if (!claim || String(claim['id']) !== itemId) return;
    const existingIds = ((claim['quotes'] as Record<string, unknown>[] | undefined) ?? [])
      .map((q) => String(q['id'] ?? ''))
      .filter(Boolean);
    const nextIds = existingIds.filter((id) => id !== quoteId);
    if (nextIds.length === 0) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { quote_ids: nextIds },
        }),
      okMsg: 'Quotation removed',
      errMsg: 'Could not remove quotation',
      onSuccess: async () => {
        await this.load();
        await this.loadInspectorMeta(itemId);
      },
    });
  }

  async saveStatement(itemId: string): Promise<void> {
    const clean = this.editStatementText.trim();
    if (!clean || this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { statement: clean },
        }),
      okMsg: 'Statement updated',
      errMsg: 'Update failed',
      onSuccess: async () => {
        this.editingStatement.set(false);
        await this.load();
        await this.loadInspectorMeta(itemId);
      },
    });
  }

  openInspectorAction(act: 'reject' | 'retract' | 'delete'): void {
    this.inspectorAction.set(act);
    this.inspectorNote = '';
  }

  cancelInspectorAction(): void {
    this.inspectorAction.set('');
    this.inspectorNote = '';
  }

  claimCritiques(claim: Record<string, unknown>): Record<string, unknown>[] {
    return (claim['critiques'] as Record<string, unknown>[] | undefined) ?? [];
  }

  async setModelType(itemId: string, model_type: 'explanation' | 'process'): Promise<void> {
    if (this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      errMsg: 'Could not set the type',
      task: () =>
        this.api.client.PUT('/api/knowledge/items/{item_id}/type', {
          params: { path: { item_id: itemId } },
          body: { model_type },
        }),
      onSuccess: async () => {
        await this.load();
        await this.loadInspectorMeta(itemId);
      },
    });
  }

  async approveClaim(itemId: string): Promise<void> {
    if (this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      errMsg: 'Approve failed',
      task: () => this.check.approve(itemId, 'Claim approved (promoted to human)'),
      onSuccess: async (ok) => {
        if (!ok) return;
        await this.load();
        await this.loadInspectorMeta(itemId);
      },
    });
  }

  async confirmRejectClaim(itemId: string): Promise<void> {
    const note = this.inspectorNote.trim();
    if (!note || this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/knowledge/items/{item_id}/check', {
          params: { path: { item_id: itemId } },
          body: { verdict: 'reject', note },
        }),
      okMsg: 'Claim rejected',
      okKind: 'info',
      errMsg: 'Reject failed',
      onSuccess: async () => {
        this.cancelInspectorAction();
        await this.load();
        await this.loadInspectorMeta(itemId);
      },
    });
  }

  async confirmRetractClaim(itemId: string): Promise<void> {
    const reason = this.inspectorNote.trim();
    if (!reason || this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/knowledge/items/{item_id}/retract', {
          params: { path: { item_id: itemId } },
          body: { retracted: true, reason },
        }),
      okMsg: 'Claim retracted',
      okKind: 'info',
      errMsg: 'Retract failed',
      onSuccess: async () => {
        this.cancelInspectorAction();
        await this.load();
        await this.loadInspectorMeta(itemId);
      },
    });
  }

  async unretractClaim(itemId: string): Promise<void> {
    if (this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/knowledge/items/{item_id}/retract', {
          params: { path: { item_id: itemId } },
          body: { retracted: false, reason: '' },
        }),
      okMsg: 'Claim restored (un-retracted)',
      errMsg: 'Un-retract failed',
      onSuccess: async () => {
        await this.load();
        await this.loadInspectorMeta(itemId);
      },
    });
  }

  deleteDependents(claim: Record<string, unknown>): Array<{ id: string; statement: string }> {
    const id = String(claim['id'] ?? '');
    const seen = new Map<string, string>();
    for (const row of this.inspectorMeta()?.impact ?? []) {
      const rid = String(row['id'] ?? row['item_id'] ?? '');
      if (rid && rid !== id) {
        seen.set(rid, String(row['statement'] ?? this.itemStatementById(rid)));
      }
    }
    for (const inc of this.incomingRelations(id)) {
      if (inc.srcId && inc.srcId !== id && !seen.has(inc.srcId)) {
        seen.set(inc.srcId, this.itemStatementById(inc.srcId));
      }
    }
    return Array.from(seen, ([did, statement]) => ({ id: did, statement }));
  }

  toggleLinkForm(): void {
    const next = !this.linkFormOpen();
    this.linkFormOpen.set(next);
    if (!next) {
      this.linkSearch.set('');
      this.newLinkTargetId = '';
    }
  }

  onLinkRelChange(rel: 'supported_by' | 'supports' | 'contests' | 'answers'): void {
    this.newLinkRel = rel;
    if (rel === 'answers' && this.newLinkTargetId) {
      const cur = this.items().find((it) => String(it['id']) === this.newLinkTargetId);
      if (!cur || String(cur['kind']) !== 'question') this.newLinkTargetId = '';
    }
  }

  async confirmDeleteClaim(itemId: string): Promise<void> {
    if (this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.DELETE('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
        }),
      okMsg: 'Claim deleted',
      errMsg: 'Delete failed',
      onSuccess: async () => {
        this.closeClaimInspector();
        await this.load();
      },
    });
  }

  async addClaimLink(itemId: string): Promise<void> {
    if (!this.newLinkTargetId) return;
    const [src, dst] = this.newLinkRel === 'supports' ? [this.newLinkTargetId, itemId] : [itemId, this.newLinkTargetId];
    const rel = this.newLinkRel === 'supported_by' ? 'supports' : this.newLinkRel;
    const added = await this.changeLink('Link added', () =>
      this.api.client.POST('/api/knowledge/links', { body: { src_item_id: src, rel, dst_item_id: dst } }),
    );
    if (!added) return;
    this.newLinkTargetId = '';
    this.linkFormOpen.set(false);
  }

  async removeLink(srcId: string, rel: string, dstId: string): Promise<void> {
    await this.changeLink('Link removed', () =>
      this.api.client.DELETE('/api/knowledge/links', {
        params: { query: { src_item_id: srcId, rel: rel as 'supports' | 'contests' | 'answers' | 'about', dst_item_id: dstId } },
      }),
    );
  }

  async turnLinkAround(srcId: string, dstId: string): Promise<void> {
    await this.changeLink('Link turned around', () =>
      this.api.client.POST('/api/knowledge/links/reverse', { body: { src_item_id: srcId, dst_item_id: dstId } }),
    );
  }

  private async changeLink(done: string, call: () => Promise<{ error?: unknown }>): Promise<boolean> {
    if (this.mutating()) return false;
    const res = await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: call,
      okMsg: done,
      errMsg: 'Changing the link failed',
      onSuccess: async () => {
        const open = this.selectedClaimId();
        await Promise.all([this.load(), open ? this.loadInspectorMeta(open) : null]);
      },
    });
    return res !== null;
  }

  async saveGrade(itemId: string): Promise<void> {
    if (this.mutating()) return;
    const claim = this.items().find((it) => String(it['id']) === itemId);
    if (claim && String(claim['check_state']) === 'rejected') {
      this.toast.show('Cannot rate GRADE on a rejected claim', 'error');
      return;
    }
    const clearing = !this.gradeLevelDraft;
    const grade: Record<string, unknown> = clearing
      ? {}
      : { overall: this.gradeLevelDraft, basis: this.gradeBasisDraft.trim() };
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.PATCH('/api/knowledge/items/{item_id}', {
          params: { path: { item_id: itemId } },
          body: { grade },
        }),
      okMsg: clearing ? 'GRADE rating cleared' : 'GRADE confidence saved',
      errMsg: 'Save GRADE failed',
      onSuccess: async () => {
        if (clearing) this.gradeBasisDraft = '';
        this.savedGradeLevel = this.gradeLevelDraft;
        this.savedGradeBasis = this.gradeBasisDraft.trim();
        await this.load();
        await this.loadInspectorMeta(itemId);
      },
    });
  }

  jumpToClaim(itemId: string): void {
    this.error.set('');
    this.openClaimInspector(itemId, false);
    this.openedRouteItem = itemId;
    void this.router.navigate(['/knowledge', 'claims'], { queryParams: { item: itemId } });
  }

  openQuoteInPdf(q: Record<string, unknown>, claim: Record<string, unknown>): void {
    const sid = String(q['source_id'] || claim['source_id'] || '');
    const slug = this.sourceSlug(sid);
    const page = typeof q['page'] === 'number' ? q['page'] : undefined;
    const quote = q['text'] ? String(q['text']) : undefined;
    const blockId = q['block_id'] ? String(q['block_id']) : undefined;
    this.cite.openSource(slug, { page, quote, blockId });
  }

  async createOpenQuestion(): Promise<void> {
    const stmt = this.newOqText.trim();
    if (!stmt || this.mutating()) return;
    await runMutation({
      busy: this.mutating,
      toast: this.toast,
      task: () =>
        this.api.client.POST('/api/knowledge/items', {
          body: {
            kind: 'question',
            statement: stmt,
            quote_ids: [],
            supports: [],
            contests: [],
            answers: [],
          },
        }),
      okMsg: 'Question added',
      errMsg: 'Create question failed',
      onSuccess: async () => {
        this.newOqText = '';
        this.newQuestionOpen.set(false);
        await this.load();
      },
    });
  }

  askInSynth(text: string): void {
    void this.router.navigate(['/synth'], { queryParams: { prefill: text } });
  }

  rqPaperCoverage(entry: { coverage: Record<string, unknown>[] }, sourceId: string): 'addressed' | 'not_addressed' | 'not_read' {
    const hit = entry.coverage.find((c) => String(c['source_id']) === sourceId);
    return hit ? (hit['coverage'] === 'addressed' ? 'addressed' : 'not_addressed') : 'not_read';
  }

  rqModeB(): Record<string, unknown>[] {
    const all = (this.rqTracking()?.['mode_b_paper_rqs'] as Record<string, unknown>[] | undefined) ?? [];
    if (!this.hasMetaScope()) return all;
    const allowed = this.matchingSourceIds();
    return all.filter((pq) => allowed.has(String(pq['source_id'] ?? '')));
  }

  openPaper(slug: string): void {
    if (!slug) return;
    void this.router.navigate(['/sources', slug]);
  }

  startMap(root: string): void {
    this.error.set('');
    this.closeClaimInspector(false);
    if (root) this.activePreset.set('');
    this.mapRoot.set(root);
    void this.router.navigate(['/knowledge', 'viz'], { queryParams: root ? { map: root, viz: null } : {} });
  }

  buildPreset(preset: VizPreset): void {
    this.error.set('');
    this.mapRoot.set('');
    this.activePreset.set(preset);
    if (this.routeViz() || this.routeMap()) {
      void this.router.navigate(['/knowledge', 'viz'], { queryParams: { viz: null, map: null }, queryParamsHandling: 'merge', replaceUrl: true });
    }
    const { title, layout } = this.presetLayout(preset);
    this.activeViz.set({ id: '', slug: `preset-${preset}`, title, kind: String(layout['kind']), saved: false, panels: toPanels(layout) });
  }

  private presetLayout(_preset: VizPreset): { title: string; layout: Record<string, unknown> } {
    const counts = new Map<number, number>();
    for (const s of this.matchingSources()) {
      const yr = Number(s['year']);
      if (Number.isFinite(yr) && yr > 0) counts.set(yr, (counts.get(yr) ?? 0) + 1);
    }
    const points = Array.from(counts, ([x, y]) => ({ x, y })).sort((a, b) => a.x - b.x);
    const maxCount = points.reduce((m, p) => Math.max(m, p.y), 0);
    return {
      title: 'Publications by Year',
      layout: {
        kind: 'chart',
        chart_type: 'bar',
        x_type: 'year',
        y_label: 'Sources',
        y_domain: [0, Math.max(4, maxCount)],
        series: [{ name: 'Sources', points }],
      },
    };
  }

  openVizRecord(ref: string): void {
    const src = this.sources().find((s) => String(s['slug']) === ref || String(s['id']) === ref);
    if (src) {
      this.openPaper(String(src['slug']));
      return;
    }
    const item = this.items().find((it) => String(it['id']) === ref);
    if (item) {
      this.cite.openItem(ref);
      return;
    }
    this.cite.openTarget(ref);
  }

  async launchJob(cmd: 'propose' | 'verify', text: string, successMsg: string): Promise<boolean> {
    const res = await this.api.client.POST('/api/jobs', { body: { cmd, text } });
    if (res.error) {
      this.toast.show(extractError(res.error, 'Failed to start job'), 'error');
      return false;
    }
    this.toast.show(successMsg, 'success');
    return true;
  }

  private readonly sourceByRef = computed(() => {
    const map = new Map<string, Record<string, unknown>>();
    for (const s of this.sources()) {
      const id = String(s['id'] ?? '');
      const slug = String(s['slug'] ?? '');
      if (id) map.set(id, s);
      if (slug) map.set(slug, s);
    }
    return map;
  });

  sourceSlug(sourceId: string): string {
    if (!sourceId) return '';
    const s = this.sourceByRef().get(sourceId);
    return s ? String(s['slug']) : sourceId;
  }

  sourceTitleYear(sourceId: string): string {
    if (!sourceId) return '';
    const s = this.sourceByRef().get(sourceId);
    if (!s) return sourceId;
    const title = String(s['title'] || s['slug'] || sourceId);
    const year = s['year'];
    return year ? `${title} (${year})` : title;
  }

  quoteCount(it: Record<string, unknown>): number {
    const qids = it['quote_ids'] as unknown[] | undefined;
    if (Array.isArray(qids)) return qids.length;
    const qs = it['quotes'] as unknown[] | undefined;
    return Array.isArray(qs) ? qs.length : 0;
  }

  supportingClaimCount(it: Record<string, unknown>): number {
    return this.claimRelations(it).filter((r) => String(r['rel'] ?? '') === 'supports').length;
  }

  groundingSummary(it: Record<string, unknown>): string {
    const qc = this.quoteCount(it);
    const sc = this.supportingClaimCount(it);
    const parts: string[] = [];
    if (qc > 0) parts.push(`${qc} quote${qc === 1 ? '' : 's'}`);
    if (sc > 0) parts.push(`${sc} supporting claim${sc === 1 ? '' : 's'}`);
    if (parts.length > 0) return parts.join(' · ');
    if (String(it['kind'] ?? '') === 'question') return 'Research question';
    return 'No evidence yet';
  }

  claimQuotes(it: Record<string, unknown>): Record<string, unknown>[] {
    return (it['quotes'] as Record<string, unknown>[] | undefined) ?? [];
  }

  claimRelations(it: Record<string, unknown>): Record<string, unknown>[] {
    return (it['relations'] as Record<string, unknown>[] | undefined) ?? [];
  }

  incomingRelations(itemId: string): Array<{ srcId: string; rel: string }> {
    const out: Array<{ srcId: string; rel: string }> = [];
    for (const it of this.items()) {
      for (const r of this.claimRelations(it)) {
        if (String(r['dst_item_id']) === itemId) {
          out.push({ srcId: String(it['id']), rel: String(r['rel'] ?? '') });
        }
      }
    }
    return out;
  }

  openObjections(it: Record<string, unknown>): Record<string, unknown>[] {
    const objs = (it['objections'] as Record<string, unknown>[] | undefined) ?? [];
    return objs.filter((o) => !o['settled']);
  }

  linkableItems(excludeId: string): Record<string, unknown>[] {
    const q = this.linkSearch().trim();
    const onlyQuestions = this.newLinkRel === 'answers';
    const customTypes = this.wsState.customClaimTypes();
    return this.items().filter((it) => {
      if (String(it['id']) === excludeId || Boolean(it['retracted'])) return false;
      if (onlyQuestions && String(it['kind']) !== 'question') return false;
      if (!q) return true;
      const srcSlug = it['source_id'] ? this.sourceSlug(String(it['source_id'])) : '';
      const hay = `${it['statement'] ?? ''} ${kindLabel(it, customTypes)} ${srcSlug} ${it['id'] ?? ''}`;
      return matchesSearchTokens(hay, q);
    });
  }

  itemStatementById(itemId: string): string {
    const it = this.items().find((x) => String(x['id']) === itemId);
    return it ? String(it['statement']) : itemId;
  }

  formatQuestionType(t: string): string {
    return formatQuestionType(t);
  }
}

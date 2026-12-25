import { Component, ElementRef, HostListener, afterRenderEffect, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { EventsService } from '../../core/events.service';
import { FocusTrapDirective } from '../../core/focus-trap';
import { ToastService } from '../../core/toast.service';
import { expandCollectionDescendants, extractError, kindLabel, slugify } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { type VizPanel, relationLabel, toPanels } from '../../core/viz-model';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { type MapPoint, PaperMapCanvasComponent } from '../../shared/paper-map-canvas.component';
import { VizViewComponent } from '../../shared/viz-view.component';
import { ComparisonComponent } from './comparison.component';
import { EvidenceMapComponent } from '../../shared/evidence-map.component';
import { MethodsComponent } from './methods.component';

type KnowledgeTab = 'claims' | 'methods' | 'rqs' | 'questions' | 'clusters' | 'maps' | 'viz';
type CheckFilter = 'all' | 'unchecked' | 'objection' | 'expired' | 'checked' | 'rejected' | 'retracted';
type ClaimSortKey = 'statement' | 'kind' | 'owner' | 'check' | 'source' | 'updated';
type VizPreset = 'timeline' | 'matrix';

/** Multi-word token search: every whitespace-separated word must match somewhere in haystack (U5-13). */
export function matchesSearchTokens(haystack: string, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const low = haystack.toLowerCase();
  return tokens.every((t) => low.includes(t));
}

/** True when a human-authored non-question claim has neither verbatim quotes nor supporting claims (U8-23 / U5-28). */
export function isUngroundedHumanItem(item: Record<string, unknown>): boolean {
  if (String(item['owner'] ?? '') !== 'human') return false;
  if (String(item['kind'] ?? '') === 'question') return false;
  if (Boolean(item['retracted'])) return false;
  const qids = item['quote_ids'] as unknown[] | undefined;
  const quotes = item['quotes'] as unknown[] | undefined;
  const qCount = Array.isArray(qids) ? qids.length : Array.isArray(quotes) ? quotes.length : 0;
  if (qCount > 0) return false;
  const rels = (item['relations'] as Record<string, unknown>[] | undefined) ?? [];
  const supportCount = rels.filter((r) => String(r['rel'] ?? '') === 'supports').length;
  return supportCount === 0;
}

const UNANSWERED_RQ_RE = /`?(rq-[a-z0-9_-]+)`?/i;
const UNANSWERED_PREFIX_RE = /^No answering synthesis\/finding yet for `?(?:rq-[a-z0-9_-]+)`?:\s*/i;

/**
 * Deduplicates Open Questions so each user RQ appears once with an `unanswered` flag instead of twice
 * (once as `yours`/`proposed` and again as `unanswered_rq` with raw ID prefix) (U8-19 / U5-34).
 */
export function deduplicateOpenQuestions(
  raw: readonly Record<string, unknown>[],
): Array<Record<string, unknown> & { unanswered?: boolean }> {
  const unansweredIds = new Set<string>();
  const existingRqIds = new Set<string>();
  for (const q of raw) {
    const type = String(q['type'] ?? '');
    if (type === 'yours' || type === 'proposed') {
      existingRqIds.add(String(q['id'] ?? ''));
    } else if (type === 'unanswered_rq') {
      const m = UNANSWERED_RQ_RE.exec(String(q['text'] ?? ''));
      if (m) unansweredIds.add(m[1]);
    }
  }
  const out: Array<Record<string, unknown> & { unanswered?: boolean }> = [];
  for (const q of raw) {
    const type = String(q['type'] ?? '');
    if (type === 'yours' || type === 'proposed') {
      const id = String(q['id'] ?? '');
      out.push(unansweredIds.has(id) ? { ...q, unanswered: true } : { ...q });
    } else if (type === 'unanswered_rq') {
      const text = String(q['text'] ?? '');
      const m = UNANSWERED_RQ_RE.exec(text);
      if (m && existingRqIds.has(m[1])) continue;
      out.push({ ...q, text: text.replace(UNANSWERED_PREFIX_RE, ''), unanswered: true });
    } else {
      out.push({ ...q });
    }
  }
  return out;
}

/** Picks a non-colliding slug (`base`, `base-2`, `base-3`, ...) for "Save as new" (U5-1). */
export function nextUniqueSlug(baseSlug: string, existingSlugs: ReadonlySet<string>): string {
  const clean = baseSlug || 'paper-map';
  if (!existingSlugs.has(clean)) return clean;
  let n = 2;
  while (existingSlugs.has(`${clean}-${n}`)) n++;
  return `${clean}-${n}`;
}

const CHECK_ORDER: Readonly<Record<string, number>> = {
  objection: 0,
  unchecked: 1,
  expired: 2,
  checked: 3,
  rejected: 4,
};

/** Sorts claims table rows cleanly by the selected column and direction (U5-13). */
export function sortClaims(
  items: readonly Record<string, unknown>[],
  sortBy: ClaimSortKey,
  dir: 'asc' | 'desc',
  sourceSlugFn: (id: string) => string,
): Record<string, unknown>[] {
  const mult = dir === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => {
    let cmp = 0;
    switch (sortBy) {
      case 'statement':
        cmp = String(a['statement'] ?? '').localeCompare(String(b['statement'] ?? ''));
        break;
      case 'kind':
        cmp = kindLabel(a).localeCompare(kindLabel(b));
        break;
      case 'owner':
        cmp = String(a['owner'] ?? '').localeCompare(String(b['owner'] ?? ''));
        break;
      case 'check': {
        const sa = Boolean(a['retracted']) ? 5 : (CHECK_ORDER[String(a['effective_check_state'] || a['check_state'] || '')] ?? 9);
        const sb = Boolean(b['retracted']) ? 5 : (CHECK_ORDER[String(b['effective_check_state'] || b['check_state'] || '')] ?? 9);
        cmp = sa - sb;
        break;
      }
      case 'source': {
        const sa = a['source_id'] ? sourceSlugFn(String(a['source_id'])) : '';
        const sb = b['source_id'] ? sourceSlugFn(String(b['source_id'])) : '';
        cmp = sa.localeCompare(sb);
        break;
      }
      case 'updated':
      default: {
        const ta = String(a['updated_at'] ?? a['created_at'] ?? '');
        const tb = String(b['updated_at'] ?? b['created_at'] ?? '');
        cmp = ta.localeCompare(tb);
        break;
      }
    }
    if (cmp !== 0) return cmp * mult;
    return String(a['id'] ?? '').localeCompare(String(b['id'] ?? ''));
  });
}

interface ActiveVizState {
  id: string;
  slug: string;
  title: string;
  kind: string;
  saved: boolean;
  panels: VizPanel[];
}

const VALID_TABS: readonly KnowledgeTab[] = ['claims', 'methods', 'rqs', 'questions', 'clusters', 'maps', 'viz'];
const KNOWLEDGE_SSE_TABLES = new Set([
  'items',
  'item_quotes',
  'item_relations',
  'item_objections',
  'quotes',
  'sources',
  'source_profile_fields',
  'source_types',
  'source_paper_rqs',
  'item_paper_rqs',
  'methods',
  'method_quotes',
  'source_summaries',
  'source_rq_coverage',
  'collections',
  'source_collections',
  'studies',
  'clusters',
  'paper_maps',
  'visualizations',
  'reviews',
  'review_inclusions',
  'proposals',
]);

@Component({
  selector: 'lk-knowledge',
  standalone: true,
  imports: [
    FormsModule,
    FocusTrapDirective,
    ComparisonComponent,
    MethodsComponent,
    OwnerBadgeComponent,
    CheckBadgeComponent,
    ExportMenuComponent,
    PaperMapCanvasComponent,
    VizViewComponent,
    EvidenceMapComponent,
  ],
  template: `
    <div class="page-wrap">
      <header class="page-head row between">
        <h1>Knowledge</h1>
        @if (tab() === 'claims') {
          <div class="row">
            <span class="row export-ctx" title="Exports all verbatim quotes across the library (ignores claims table filters)">
              <span class="muted tiny-hint">All quotes:</span>
              <lk-export-menu kind="quotes" [compact]="true" />
            </span>
            <button type="button" class="primary sm" (click)="newClaimOpen.set(!newClaimOpen())">
              {{ newClaimOpen() ? 'Close' : '+ New Claim' }}
            </button>
          </div>
        } @else if (tab() === 'rqs') {
          <div class="row">
            <lk-export-menu kind="rq-tracking" [compact]="true" />
            <button type="button" class="primary sm" (click)="newRqOpen.set(!newRqOpen())">
              {{ newRqOpen() ? 'Close' : '+ New RQ' }}
            </button>
          </div>
        } @else if (tab() === 'questions') {
          <div class="row">
            <lk-export-menu kind="questions" [compact]="true" />
            <button type="button" class="primary sm" (click)="newQuestionOpen.set(!newQuestionOpen())">
              {{ newQuestionOpen() ? 'Close' : '+ New Question' }}
            </button>
          </div>
        }
      </header>

      <!-- Underline Subnav -->
      <nav class="subnav" aria-label="Knowledge sections">
        <button type="button" class="subnav-tab" [class.active]="tab() === 'claims'" (click)="setTab('claims')">
          Claims <span class="tab-count">{{ hasMetaScope() ? scopedItems().length + '/' + items().length : items().length }}</span>
        </button>
        <button type="button" class="subnav-tab" [class.active]="tab() === 'methods'" (click)="setTab('methods')">
          Methods <span class="tab-count">{{ methods().length }}</span>
        </button>
        <button type="button" class="subnav-tab" [class.active]="tab() === 'rqs'" (click)="setTab('rqs')">
          RQs <span class="tab-count">{{ rqModeA().length }}</span>
        </button>
        <button type="button" class="subnav-tab" [class.active]="tab() === 'questions'" (click)="setTab('questions')">
          Open Questions <span class="tab-count">{{ filteredOpenQuestions().length }}</span>
        </button>
        <button type="button" class="subnav-tab" [class.active]="tab() === 'clusters'" (click)="setTab('clusters')">
          Clusters <span class="tab-count">{{ clusters().length }}</span>
        </button>
        <button type="button" class="subnav-tab" [class.active]="tab() === 'maps'" (click)="setTab('maps')">
          Paper Maps <span class="tab-count">{{ maps().length }}</span>
        </button>
        <button type="button" class="subnav-tab" [class.active]="tab() === 'viz'" (click)="setTab('viz')">
          Evidence Map
        </button>
      </nav>

      <!-- Shared Collection & Metadata Scope Bar -->
      <section class="scope-bar" aria-label="Collection and metadata filters">
        <div class="row between scope-top">
          <div class="row col-pills-wrap">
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
          </div>

          <div class="row scope-right">
            @if (hasMetaScope()) {
              <span class="muted scope-count mono">{{ matchingSources().length }}/{{ sources().length }} sources</span>
            }
            <button
              type="button"
              class="pill"
              [class.active]="metaFiltersOpen() || activeMetaFilterCount() > 0"
              (click)="metaFiltersOpen.set(!metaFiltersOpen())"
            >
              Metadata filters@if (activeMetaFilterCount() > 0) { ({{ activeMetaFilterCount() }})}
            </button>
            @if (hasMetaScope()) {
              <button type="button" class="ghost sm" (click)="clearMetaFilters()">Reset</button>
            }
          </div>
        </div>

        @if (metaFiltersOpen()) {
          <div class="card meta-filter-panel">
            <div class="meta-filter-grid">
              <div class="mf-block">
                <span class="label">Source kind</span>
                <div class="seg" role="group" aria-label="Filter by source kind">
                  <button type="button" [class.active]="sourceKindFilter() === 'all'" (click)="sourceKindFilter.set('all')">All</button>
                  <button type="button" [class.active]="sourceKindFilter() === 'paper'" (click)="sourceKindFilter.set('paper')">Papers</button>
                  <button type="button" [class.active]="sourceKindFilter() === 'transcript'" (click)="sourceKindFilter.set('transcript')">Transcripts</button>
                </div>
              </div>

              <div class="mf-block">
                <span class="label">Source</span>
                <select
                  [ngModel]="sourceIdFilter()"
                  (ngModelChange)="sourceIdFilter.set($event)"
                  name="kSourceFilter"
                  aria-label="Filter by source"
                >
                  <option value="">All sources</option>
                  @for (s of sources(); track String(s['id'])) {
                    <option [value]="String(s['id'])">{{ s['title'] }} ({{ s['slug'] }})</option>
                  }
                </select>
              </div>

              <div class="mf-block">
                <span class="label">Year range</span>
                <div class="row year-range">
                  <input
                    type="number"
                    class="year-in"
                    [ngModel]="yearMin()"
                    (ngModelChange)="yearMin.set($event ? String($event) : '')"
                    name="kYearMin"
                    placeholder="From"
                    aria-label="Minimum year"
                  />
                  <span class="muted">–</span>
                  <input
                    type="number"
                    class="year-in"
                    [ngModel]="yearMax()"
                    (ngModelChange)="yearMax.set($event ? String($event) : '')"
                    name="kYearMax"
                    placeholder="To"
                    aria-label="Maximum year"
                  />
                </div>
              </div>

              <div class="mf-block">
                <span class="label">Author</span>
                <input
                  type="text"
                  [ngModel]="authorFilter()"
                  (ngModelChange)="authorFilter.set($event)"
                  name="kAuthor"
                  list="k-authors-datalist"
                  placeholder="Filter by author…"
                  aria-label="Filter by author"
                />
                <datalist id="k-authors-datalist">
                  @for (a of allAuthors(); track a) {
                    <option [value]="a"></option>
                  }
                </datalist>
              </div>

              <div class="mf-block">
                <span class="label">Source type</span>
                <select
                  [ngModel]="typeFilter()"
                  (ngModelChange)="typeFilter.set($event)"
                  name="kPaperType"
                  aria-label="Filter by source type"
                >
                  <option value="">Any type</option>
                  @for (t of allPaperTypes(); track t) {
                    <option [value]="t">{{ t }}</option>
                  }
                </select>
              </div>

              @if (allStudies().length > 0) {
                <div class="mf-block">
                  <span class="label">Study</span>
                  <select
                    [ngModel]="studyFilter()"
                    (ngModelChange)="studyFilter.set($event)"
                    name="kStudy"
                    aria-label="Filter by study"
                  >
                    <option value="">All studies</option>
                    @for (st of allStudies(); track String(st['id'])) {
                      <option [value]="String(st['name'])">{{ st['name'] }}</option>
                    }
                  </select>
                </div>
              }

              <div class="mf-block mf-span-2">
                <span class="label">Venue / Conference</span>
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
            </div>

            <div class="row between mf-foot">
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
          </div>
        }

        @if (hasMetaScope()) {
          <div class="row active-chips-bar">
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
          </div>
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

      @if (tab() === 'methods') {
        <lk-methods [methods]="methods()" [sources]="sources()" [scope]="methodScope()" (changed)="load()" />
      }

      <!-- TAB 1: CLAIMS -->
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
              <h2>New Knowledge Item</h2>
              <button type="button" class="ghost sm" (click)="newClaimOpen.set(false)">Cancel</button>
            </div>
            <form class="stack" (ngSubmit)="createItem()">
              <div class="row">
                <select [(ngModel)]="newKind" name="ikind">
                  <option value="synthesized">Synthesized Finding (sf-)</option>
                  <option value="explanation">Explanation: how things relate, and why (mo-)</option>
                  <option value="process">Process: what to do, in which order (mo-)</option>
                  <option value="question">Research Question (rq-)</option>
                </select>
                <input
                  type="text"
                  [(ngModel)]="newStatement"
                  name="istmt"
                  placeholder="Clear, verifiable statement…"
                  class="grow"
                  required
                />
                <button type="submit" class="primary" [disabled]="!newStatement.trim() || mutating()">Create</button>
              </div>
            </form>
          </section>
        }

        <!-- Compact Filter Bar -->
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
            <button type="button" class="pill" [class.active]="claimCheck() === 'unchecked'" [attr.aria-pressed]="claimCheck() === 'unchecked'" (click)="setClaimCheck('unchecked')">○ Unchecked {{ counts.unchecked }}</button>
            <button type="button" class="pill" [class.active]="claimCheck() === 'objection'" [attr.aria-pressed]="claimCheck() === 'objection'" (click)="setClaimCheck('objection')">⚠ Objection {{ counts.objection }}</button>
            <button type="button" class="pill" [class.active]="claimCheck() === 'expired'" [attr.aria-pressed]="claimCheck() === 'expired'" (click)="setClaimCheck('expired')">↻ Expired {{ counts.expired }}</button>
            <button type="button" class="pill" [class.active]="claimCheck() === 'checked'" [attr.aria-pressed]="claimCheck() === 'checked'" (click)="setClaimCheck('checked')">✓ Checked {{ counts.checked }}</button>
            <button type="button" class="pill" [class.active]="claimCheck() === 'rejected'" [attr.aria-pressed]="claimCheck() === 'rejected'" (click)="setClaimCheck('rejected')">✗ Rejected {{ counts.rejected }}</button>
            <button type="button" class="pill" [class.active]="claimCheck() === 'retracted'" [attr.aria-pressed]="claimCheck() === 'retracted'" (click)="setClaimCheck('retracted')">Retracted {{ counts.retracted }}</button>
          </div>
          <select [ngModel]="claimKind()" (ngModelChange)="setClaimKind($event)" name="ckind" aria-label="Kind filter">
            <option value="all">All kinds</option>
            <option value="finding">Finding</option>
            <option value="cited">Cited</option>
            <option value="synthesized">Synthesized</option>
            <option value="model">Explanation or process</option>
            <option value="question">Question</option>
          </select>
          <select [ngModel]="claimOwner()" (ngModelChange)="setClaimOwner($event)" name="cowner" aria-label="Owner filter">
            <option value="all">All owners</option>
            <option value="human">Yours (human)</option>
            <option value="agent">AI (agent)</option>
          </select>
        </div>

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
                    <td><span class="chip">{{ kindLabel(it) }}</span></td>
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

      <!-- TAB 2: RQs -->
      @if (tab() === 'rqs') {
        @if (newRqOpen()) {
          <section class="card">
            <div class="row between mb-sm">
              <h2>New Research Question (rq-)</h2>
              <button type="button" class="ghost sm" (click)="newRqOpen.set(false)">Cancel</button>
            </div>
            <form class="stack" (ngSubmit)="createRq()">
              <input
                type="text"
                [(ngModel)]="newRqStatement"
                name="rqstmt"
                placeholder="State your research question…"
                required
              />
              <div class="row">
                <input
                  type="text"
                  [(ngModel)]="newRqExpected"
                  name="rqexp"
                  placeholder="Expected answer / hypothesis (optional)…"
                  class="grow"
                />
                <button type="submit" class="primary" [disabled]="!newRqStatement.trim() || mutating()">Add RQ</button>
              </div>
            </form>
          </section>
        }

        @if (loading()) {
          <div class="empty">Loading research questions…</div>
        } @else if (rqModeA().length === 0) {
          <div class="empty">No research questions yet. Click <strong>+ New RQ</strong> to track coverage across sources.</div>
        } @else {
          <div class="stack mb">
            @for (entry of rqModeA(); track entry.id) {
              <section class="card" [attr.data-rq-card]="entry.id">
                <div class="row between mb-xs">
                  <button type="button" class="link-btn prose" (click)="jumpToClaim(entry.id)">
                    {{ entry.statement }}
                  </button>
                  <div class="row nowrap">
                    <span class="mono muted">{{ entry.id }}</span>
                    <lk-owner-badge [owner]="entry.owner" />
                  </div>
                </div>
                <div class="muted mb-sm">
                  {{ entry.answeringIds.length }} answering item{{ entry.answeringIds.length === 1 ? '' : 's' }} ·
                  {{ entry.coverage.length }} source coverage record{{ entry.coverage.length === 1 ? '' : 's' }}
                </div>

                @for (group of answerGroups(entry); track group.title) {
                  <div class="sub-section">
                    <h3>{{ group.title }}</h3>
                    @for (it of group.items; track it['id']) {
                      <div class="answer-row">
                        <button type="button" class="link-btn prose" (click)="cite.openItem(String(it['id']))">{{ it['statement'] }}</button>
                        <div class="muted sub-meta">
                          @if (it['source_id']) { {{ sourceSlug(String(it['source_id'])) }} · }
                          @if (it['kind'] === 'finding') { {{ aimText(it) }} · }
                          {{ it['effective_check_state'] }}
                        </div>
                        @for (c of claimCritiques(it); track c['id']) { <p class="critique">Critique: {{ c['note'] }}</p> }
                      </div>
                    }
                  </div>
                }
                @if (entry.passages.length > 0) {
                  <div class="sub-section">
                    <h3>Passages from interviews</h3>
                    @for (q of entry.passages; track q['id']) {
                      <div class="answer-row">
                        <button type="button" class="link-btn prose" (click)="cite.openQuote(String(q['id']))">“{{ q['text'] }}”</button>
                        <div class="muted sub-meta">{{ sourceSlug(String(q['source_id'])) }}@if (q['speaker']) { · {{ q['speaker'] }} }</div>
                      </div>
                    }
                  </div>
                }
                <div class="row rq-actions">
                  <button type="button" class="sm" [disabled]="mutating()" title="Reads every source without an answer for this question yet" (click)="findAnswers(entry.id)">Find answers in all sources</button>
                  <button type="button" class="sm" [attr.aria-expanded]="compareRq() === entry.id" title="What each explanation, process or method can do for this question" (click)="toggleCompareRq(entry.id)">Compare candidates</button>
                </div>
                @if (compareRq() === entry.id) {
                  <lk-comparison [rqId]="entry.id" [items]="items()" [methods]="methods()" (openMap)="startMap($event)" />
                }
              </section>
            }
          </div>

          <!-- Per-Paper Coverage Matrix -->
          @if (matchingSources().length > 0) {
            <section class="card">
              <h2 class="mb-sm">Per-Source Coverage Matrix</h2>
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Source</th>
                      @for (entry of rqModeA(); track entry.id) {
                        <th [title]="entry.statement">{{ truncate(entry.statement, 40) }}</th>
                      }
                    </tr>
                  </thead>
                  <tbody>
                    @for (src of matchingSources(); track src['id']) {
                      <tr>
                        <td>
                          <button type="button" class="link-btn" (click)="openPaper(String(src['slug']))">
                            {{ src['title'] }}
                          </button>
                          <div class="muted mono sub-meta">{{ src['slug'] }}</div>
                        </td>
                        @for (entry of rqModeA(); track entry.id) {
                          @let cov = rqPaperCoverage(entry, String(src['id']));
                          <td>
                            <span class="cov-pill" [class]="'cov-' + cov">{{ cov === 'not_read' ? 'not read for this' : cov.replace('_', ' ') }}</span>
                          </td>
                        }
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            </section>
          }
        }

        @if (rqModeB().length > 0) {
          <section class="card">
            <h2>Sources' Own Research Questions ({{ rqModeB().length }})</h2>
            <div class="stack-xs">
              @for (pq of rqModeB(); track pq['id']) {
                <div class="sub-row">
                  <button type="button" class="link-btn" (click)="cite.openSource(sourceSlug(String(pq['source_id'])))">
                    {{ sourceSlug(String(pq['source_id'])) }}
                  </button>
                  <span>: {{ pq['question'] }}</span>
                  @if (pq['quote_text']) {
                    <button type="button" class="link-btn prose rq-passage" (click)="cite.openQuote(String(pq['quote_id']))">“{{ pq['quote_text'] }}”@if (pq['quote_page']) { (p. {{ pq['quote_page'] }}) }</button>
                  } @else {
                    <span class="muted rq-passage">No passage recorded.{{ pq['owner'] === 'agent' ? ' Extract “What it sets out to do” again to add it.' : '' }}</span>
                  }
                </div>
              }
            </div>
          </section>
        }
      }

      <!-- TAB 3: OPEN QUESTIONS -->
      @if (tab() === 'questions') {
        @if (newQuestionOpen()) {
          <section class="card">
            <div class="row between mb-sm">
              <h2>New Open Question</h2>
              <button type="button" class="ghost sm" (click)="newQuestionOpen.set(false)">Cancel</button>
            </div>
            <form class="row" (ngSubmit)="createOpenQuestion()">
              <input
                type="text"
                [(ngModel)]="newOqText"
                name="oqtext"
                placeholder="Question to investigate across your literature…"
                class="grow"
                required
              />
              <button type="submit" class="primary" [disabled]="!newOqText.trim() || mutating()">Add Question</button>
            </form>
          </section>
        }

        <div class="filter-bar">
          <input
            type="search"
            [ngModel]="oqSearch()"
            (ngModelChange)="oqSearch.set($event)"
            name="oqsearch"
            placeholder="Filter open questions…"
            class="search-input"
          />
          <div class="row chip-group">
            @for (qt of questionTypes; track qt.value) {
              <button
                type="button"
                class="pill"
                [class.active]="oqType() === qt.value"
                (click)="oqType.set(qt.value)"
              >
                {{ qt.label }}
              </button>
            }
          </div>
        </div>

        @if (loading()) {
          <div class="empty">Loading open questions…</div>
        } @else if (filteredOpenQuestions().length === 0) {
          <div class="empty">{{ dedupedOpenQuestions().length === 0 ? 'No open questions yet. Click + New Question to add one.' : 'No open questions match the current filter.' }}</div>
        } @else {
          <div class="stack">
            @for (q of filteredOpenQuestions(); track q['id']) {
              <section class="card oq-card">
                <div class="row between">
                  <div class="grow">
                    <div class="row mb-xs">
                      <span class="chip">{{ formatQuestionType(String(q['type'] || '')) }}</span>
                      @if (q['unanswered']) {
                        <span class="chip unanswered-chip">No answer yet</span>
                      }
                      @if (q['owner']) {
                        <lk-owner-badge [owner]="String(q['owner'])" />
                      }
                    </div>
                    <div class="prose-sm">{{ q['text'] }}</div>
                  </div>
                  <div class="row nowrap">
                    @if (q['type'] === 'yours' || q['type'] === 'proposed') {
                      <button type="button" class="ghost sm" (click)="jumpToClaim(String(q['id']))">
                        Inspect
                      </button>
                    }
                    @if (q['quote_id']) {
                      <button type="button" class="ghost sm" (click)="cite.openQuote(String(q['quote_id']))">
                        View quote
                      </button>
                    }
                    <button type="button" class="sm" (click)="askInSynth(String(q['text'] || ''))">
                      Ask in Synth →
                    </button>
                  </div>
                </div>
              </section>
            }
          </div>
        }
      }

      <!-- TAB 4: CLUSTERS -->
      @if (tab() === 'clusters') {
        <div class="split-layout">
          <aside class="sidebar">
            <div class="row between mb-sm">
              <h2 class="mb-0">Clusters</h2>
              <button type="button" class="sm primary" (click)="clusterCreateOpen.set(!clusterCreateOpen())">
                {{ clusterCreateOpen() ? 'Close' : '+ Build' }}
              </button>
            </div>

            @if (clusterCreateOpen()) {
              <form class="card stack sub-form" (ngSubmit)="createCluster()">
                <label class="field">
                  <span class="label">Title</span>
                  <input type="text" [(ngModel)]="clusterTitle" name="ctitle" placeholder="e.g. Methodology themes" required />
                </label>
                @if (clusterTitleCollision()) {
                  <p class="danger-text mb-0">A cluster with this title already exists. Choose a different title so manual edits are not overwritten.</p>
                }
                <div class="row">
                  <select [(ngModel)]="clusterKind" name="ckind" aria-label="Cluster item kind" class="grow">
                    <option value="claims">Claims</option>
                    <option value="quotes">Quotes</option>
                    <option value="rqs">Research Questions</option>
                  </select>
                  <label class="row tiny-field">
                    <span class="label">Groups</span>
                    <input type="number" [(ngModel)]="clusterGroupsCount" name="cgcnt" aria-label="Number of groups" min="2" max="12" class="num-input" />
                  </label>
                </div>
                <button type="submit" class="primary sm" [disabled]="!clusterTitle.trim() || clusterTitleCollision() || mutating()">Build Cluster</button>
              </form>
            }

            @if (clusters().length === 0) {
              <div class="empty">No clusters yet.</div>
            } @else {
              <p class="muted tiny-hint mb-0">Saved clusters keep their own persisted scope.</p>
              <div class="list-stack">
                @for (c of clusters(); track c['id']) {
                  <button
                    type="button"
                    class="list-item"
                    [class.active]="activeCluster()?.['id'] === c['id']"
                    (click)="openCluster(String(c['slug'] || c['id']))"
                  >
                    <span class="item-title">{{ c['title'] }}</span>
                    <span class="muted mono sub-meta">{{ c['kind'] }} · {{ c['slug'] }}</span>
                  </button>
                }
              </div>
            }
          </aside>

          <section class="main-pane">
            @if (activeCluster(); as cl) {
              <div class="row between mb-sm">
                <div>
                  <h2 class="mb-0">{{ cl['title'] }}</h2>
                  <div class="muted mono sub-meta">
                    {{ cl['slug'] }} · {{ cl['kind'] }} · {{ clusterGroups(cl).length }} groups by {{ cl['method'] === 'tfidf' ? 'shared words' : 'meaning' }}
                  </div>
                </div>
                <div class="row">
                  <button
                    type="button"
                    class="sm"
                    (click)="launchJob('propose', 'clusters --name ' + cl['slug'] + ' --relabel', 'Cluster label proposal job started')"
                    [disabled]="!wsState.online()"
                  >
                    Propose labels (/propose)
                  </button>
                  <button type="button" class="sm" (click)="addGroupOpen.set(!addGroupOpen())">
                    + Add group
                  </button>
                  <button type="button" class="ghost sm" (click)="startRenameCluster(cl)">Rename</button>
                  <button type="button" class="ghost sm danger-link" (click)="clusterAction.set('delete')">Delete…</button>
                  <lk-export-menu kind="cluster" [entityId]="String(cl['id'])" [compact]="true" />
                </div>
              </div>

              @if (clusterAction() === 'rename') {
                <form class="row mb-sm" (ngSubmit)="confirmRenameCluster(cl)">
                  <input type="text" class="grow" name="crename" [(ngModel)]="clusterRenameDraft" aria-label="New cluster title" required />
                  <button type="button" class="ghost sm" (click)="clusterAction.set('')">Cancel</button>
                  <button type="submit" class="primary sm" [disabled]="mutating() || !clusterRenameDraft.trim()">Save</button>
                </form>
              } @else if (clusterAction() === 'delete') {
                <div class="inline-panel row between mb-sm">
                  <span>Delete cluster “{{ cl['title'] }}”? This cannot be undone.</span>
                  <span class="row">
                    <button type="button" class="ghost sm" (click)="clusterAction.set('')">Cancel</button>
                    <button type="button" class="danger sm" [disabled]="mutating()" (click)="confirmDeleteCluster(cl)">Delete</button>
                  </span>
                </div>
              }

              @if (addGroupOpen()) {
                <form class="card row mb-sm" (ngSubmit)="addClusterGroup(String(cl['slug']))">
                  <input
                    type="text"
                    [(ngModel)]="newGroupName"
                    name="ngname"
                    placeholder="New group name…"
                    class="grow"
                    required
                  />
                  <button type="submit" class="primary sm" [disabled]="!newGroupName.trim()">Add</button>
                  <button type="button" class="ghost sm" (click)="addGroupOpen.set(false)">Cancel</button>
                </form>
              }

              @if (clusterGroups(cl).length === 0) {
                <div class="empty">This cluster has no groups yet. Click <strong>+ Add group</strong> to create one.</div>
              } @else {
                <div class="stack">
                  @for (g of clusterGroups(cl); track g['id']) {
                    @let gid = String(g['id']);
                    <div class="card group-card">
                      <div class="row between mb-sm">
                        @if (renamingGroupId() === gid) {
                          <form class="row grow" (ngSubmit)="renameClusterGroup(String(cl['slug']), gid)">
                            <input type="text" [(ngModel)]="renameGroupValue" name="rgval" class="grow" required />
                            <button type="submit" class="primary sm" [disabled]="!renameGroupValue.trim()">Save</button>
                            <button type="button" class="ghost sm" (click)="renamingGroupId.set('')">Cancel</button>
                          </form>
                        } @else {
                          <div class="row">
                            <h3 class="group-title">{{ g['name'] }}</h3>
                            <span class="chip">{{ g['item_count'] ?? groupItemCount(g) }} items</span>
                            @if (g['owner']) {
                              <lk-owner-badge [owner]="String(g['owner'])" />
                            }
                          </div>
                          <div class="row">
                            <button type="button" class="ghost sm" (click)="startRenameGroup(gid, String(g['name']))">
                              Rename
                            </button>
                            @if (otherGroups(cl, gid).length > 0) {
                              <select
                                class="compact-select"
                                [ngModel]="mergeTarget(gid)"
                                (ngModelChange)="setMergeTarget(gid, $event)"
                                [name]="'mg_' + gid"
                                aria-label="Merge into group"
                              >
                                <option value="">Merge into…</option>
                                @for (og of otherGroups(cl, gid); track og['id']) {
                                  <option [value]="String(og['id'])">{{ og['name'] }}</option>
                                }
                              </select>
                              @if (mergeTarget(gid)) {
                                <button
                                  type="button"
                                  class="sm"
                                  (click)="mergeClusterGroup(String(cl['slug']), gid, mergeTarget(gid))"
                                >
                                  Merge
                                </button>
                              }
                            }
                            @if (confirmDropGroupId() === gid) {
                              <button type="button" class="danger sm" (click)="dropClusterGroup(String(cl['slug']), gid)">
                                Confirm drop
                              </button>
                              <button type="button" class="ghost sm" (click)="confirmDropGroupId.set('')">Cancel</button>
                            } @else {
                              <button type="button" class="ghost sm danger-link" (click)="confirmDropGroupId.set(gid)">
                                Drop
                              </button>
                            }
                          </div>
                        }
                      </div>

                      @for (lbl of groupLabels(g); track String(lbl['name'] ?? '') + $index) {
                        <div class="label-block">
                          @if (lbl['name'] && lbl['name'] !== g['name']) {
                            <div class="muted sub-label">{{ lbl['name'] }}</div>
                          }
                          @for (member of labelMembers(lbl); track member.id) {
                            <div class="member-row row between">
                              <div class="grow">
                                <button
                                  type="button"
                                  class="link-btn"
                                  (click)="inspectClusterMember(member)"
                                >
                                  {{ member.text }}
                                </button>
                                <div class="muted mono sub-meta">
                                  {{ member.id }}@if (member.sourceSlug) { · {{ member.sourceSlug }}}
                                </div>
                              </div>
                              @if (otherGroups(cl, gid).length > 0) {
                                <select
                                  class="compact-select"
                                  [ngModel]="''"
                                  (ngModelChange)="moveClusterItem(String(cl['slug']), member.id, $event)"
                                  [name]="'mv_' + gid + '_' + member.id"
                                  aria-label="Move item to group"
                                >
                                  <option value="">Move to…</option>
                                  @for (og of otherGroups(cl, gid); track og['id']) {
                                    <option [value]="String(og['id'])">{{ og['name'] }}</option>
                                  }
                                </select>
                              }
                            </div>
                          }
                        </div>
                      }
                    </div>
                  }
                </div>
              }

              @if (clusterDropped(cl).length > 0) {
                <section class="card mt-sm">
                  <h3>Dropped Items ({{ clusterDropped(cl).length }})</h3>
                  @for (member of clusterDropped(cl); track member.id) {
                    <div class="member-row row between">
                      <button type="button" class="link-btn grow" (click)="inspectClusterMember(member)">
                        {{ member.text }}
                      </button>
                      @if (clusterGroups(cl).length > 0) {
                        <select
                          class="compact-select"
                          [ngModel]="''"
                          (ngModelChange)="moveClusterItem(String(cl['slug']), member.id, $event)"
                          [name]="'rst_' + member.id"
                        >
                          <option value="">Restore to…</option>
                          @for (og of clusterGroups(cl); track og['id']) {
                            <option [value]="String(og['id'])">{{ og['name'] }}</option>
                          }
                        </select>
                      }
                    </div>
                  }
                </section>
              }
            } @else {
              <div class="empty">Select a cluster on the left to inspect and edit its groups, or build a new one.</div>
            }
          </section>
        </div>
      }

      <!-- TAB 5: PAPER MAPS -->
      @if (tab() === 'maps') {
        <section class="card">
          <div class="row between mb-sm">
            <div>
              <h2 class="mb-0">{{ editingMapId() ? 'Edit Saved Paper Map' : '2D Bipolar Paper Map' }}</h2>
              @if (editingMapId()) {
                <div class="muted sub-meta">
                  Editing <strong>{{ editingMapTitle() }}</strong> ({{ editingMapSlug() }}) · Scope: {{ mapScopeSummary(editingMapScope()) }}
                </div>
              }
            </div>
            @if (editingMapId()) {
              <button type="button" class="ghost sm" (click)="resetNewMapForm()">+ New map</button>
            }
          </div>
          <form class="stack" (ngSubmit)="saveAndProjectMap(false)">
            <div class="form-grid">
              <label class="field grow">
                <span class="label">Map Title</span>
                <input type="text" [(ngModel)]="mapTitle" name="mtitle" placeholder="e.g. Lab vs Field × Short vs Long-term" />
              </label>
              <label class="field slug-field">
                <span class="label">Slug (optional)</span>
                <input
                  type="text"
                  [(ngModel)]="mapSlug"
                  name="mslug"
                  [disabled]="!!editingMapId()"
                  [placeholder]="slugify(mapTitle) || 'paper-map'"
                />
              </label>
            </div>
            <div class="poles-grid">
              <label class="field">
                <span class="label">X− Pole (Left)</span>
                <input type="text" [(ngModel)]="mapXNeg" name="mxn" placeholder="e.g. laboratory" />
              </label>
              <label class="field">
                <span class="label">X+ Pole (Right)</span>
                <input type="text" [(ngModel)]="mapXPos" name="mxp" placeholder="e.g. field study" />
              </label>
              <label class="field">
                <span class="label">Y− Pole (Bottom)</span>
                <input type="text" [(ngModel)]="mapYNeg" name="myn" placeholder="e.g. short-term" />
              </label>
              <label class="field">
                <span class="label">Y+ Pole (Top)</span>
                <input type="text" [(ngModel)]="mapYPos" name="myp" placeholder="e.g. longitudinal" />
              </label>
            </div>
            @if (editingMapId() && hasMetaScope()) {
              <label class="check-inline muted">
                <input
                  type="checkbox"
                  [checked]="applyCurrentScopeOnSave()"
                  (change)="applyCurrentScopeOnSave.set($any($event.target).checked)"
                />
                <span>Replace saved map scope with active filters ({{ matchingSources().length }} sources)</span>
              </label>
            }
            @if (!editingMapId() && newMapSlugCollision()) {
              <p class="danger-text mb-0">
                A saved map with slug “{{ newMapSlugCollision() }}” already exists. Choose a different title/slug, or open that map below to edit it.
              </p>
            }
            <div class="row between">
              <div class="muted">Project live to preview pole separation, then save to store the map.</div>
              <div class="row">
                <button type="button" (click)="previewPaperMap()">Project</button>
                @if (editingMapId()) {
                  <button type="button" [disabled]="!mapTitle.trim() || mutating()" (click)="saveAndProjectMap(true)">Save as new</button>
                  <button type="submit" class="primary" [disabled]="!mapTitle.trim() || mutating()">Save changes</button>
                } @else {
                  <button type="submit" class="primary" [disabled]="!mapTitle.trim() || !!newMapSlugCollision() || mutating()">Save Map</button>
                }
              </div>
            </div>
          </form>
        </section>

        @if (maps().length > 0) {
          <div class="row mb-xs">
            <span class="muted">Saved maps:</span>
            @for (m of maps(); track m['id']) {
              <div class="row saved-pill-group">
                <button
                  type="button"
                  class="pill"
                  [class.active]="activeMap()?.slug === String(m['slug'])"
                  (click)="openMap(String(m['slug']))"
                >
                  {{ m['title'] }}
                </button>
                <lk-export-menu kind="paper-map" [entityId]="String(m['id'])" [includeSvg]="true" [compact]="true" />
              </div>
            }
          </div>
          <p class="muted tiny-hint mb-sm">Saved maps keep their own persisted scope when re-saved; live projections use the active filters above.</p>
        }

        @if (activeMap(); as mp) {
          <section class="card">
            <div class="row between mb-sm">
              <div>
                <h2 class="mb-0">{{ mp.title }}</h2>
                <div class="muted sub-meta">
                  {{ mp.xNeg }} ↔ {{ mp.xPos }} · {{ mp.yNeg }} ↔ {{ mp.yPos }}
                  @if (mp.isPreview) { · <em>Live preview (unsaved)</em> } @else { · Scope: {{ mapScopeSummary(mp.scope) }} }
                </div>
              </div>
              @if (mp.id) {
                <div class="row">
                  <button type="button" class="ghost sm" (click)="startRenameMap(mp)">Rename</button>
                  <button type="button" class="ghost sm danger-link" (click)="mapAction.set('delete')">Delete…</button>
                  <lk-export-menu kind="paper-map" [entityId]="mp.id" [includeSvg]="true" [compact]="true" />
                </div>
              }
            </div>
            @if (mapAction() === 'rename' && mp.id) {
              <form class="row mb-sm" (ngSubmit)="confirmRenameMap(mp)">
                <input type="text" class="grow" name="mrename" [(ngModel)]="mapRenameDraft" aria-label="New map title" required />
                <button type="button" class="ghost sm" (click)="mapAction.set('')">Cancel</button>
                <button type="submit" class="primary sm" [disabled]="mutating() || !mapRenameDraft.trim()">Save</button>
              </form>
            } @else if (mapAction() === 'delete' && mp.id) {
              <div class="inline-panel row between mb-sm">
                <span>Delete paper map “{{ mp.title }}”? This cannot be undone.</span>
                <span class="row">
                  <button type="button" class="ghost sm" (click)="mapAction.set('')">Cancel</button>
                  <button type="button" class="danger sm" [disabled]="mutating()" (click)="confirmDeleteMap(mp)">Delete</button>
                </span>
              </div>
            }

            <lk-paper-map-canvas
              [points]="mp.points"
              [xNeg]="mp.xNeg"
              [xPos]="mp.xPos"
              [yNeg]="mp.yNeg"
              [yPos]="mp.yPos"
              (pointSelected)="openPaper($event.label)"
            />

            @if (mp.points.length > 0) {
              <div class="legend-grid mt-sm">
                @for (pt of mp.points; track pt.id) {
                  <button type="button" class="link-btn legend-item" (click)="openPaper(pt.label)">
                    <span class="mono">{{ pt.label }}</span>
                    <span class="muted"> ({{ pt.x.toFixed(2) }}, {{ pt.y.toFixed(2) }})</span>
                  </button>
                }
              </div>
            }
          </section>
        } @else {
          <div class="empty">Enter bipolar axes above and click <strong>Project</strong>, or select a saved map.</div>
        }
      }

      <!-- TAB 6: EVIDENCE MAP & OVERVIEWS -->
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
              <h3>Overviews</h3>
              <div class="preset-grid">
                <button type="button" class="sm" [class.primary]="activePreset() === 'timeline'" (click)="buildPreset('timeline')">Timeline</button>
                <button type="button" class="sm" [class.primary]="activePreset() === 'matrix'" (click)="buildPreset('matrix')">Matrix</button>
              </div>
            </div>

            <div class="card stack sub-form">
              <h3>Custom Figures</h3>
              <p class="muted tiny-hint mb-0">
                Create and refine custom figures with <code class="mono">/viz</code> in chat — saved figures now live in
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
                <lk-viz-view [panels]="vz.panels" [sourceRefs]="sourceRefs()" (openRecord)="openVizRecord($event)" />
              </div>
            } @else {
              <div class="empty">
                Start an evidence map or choose an overview on the left. Custom <code class="mono">/viz</code> figures live in <a routerLink="/synth">Synth &amp; Notes</a>.
              </div>
            }
          </section>
        </div>
      }
    </div>

    <!-- SLIDE-OVER CLAIM INSPECTOR -->
    @if (selectedClaim(); as claim) {
      <div class="drawer-scrim" (click)="requestCloseClaimInspector()"></div>
      <aside #claimDrawerEl lkFocusTrap class="inspector-drawer" role="dialog" aria-modal="true" aria-label="Claim Inspector" tabindex="-1">
        <header class="drawer-head row between">
          <div class="row">
            <span class="mono muted">{{ claim['id'] }}</span>
            <span class="chip">{{ kindLabel(claim) }}</span>
          </div>
          <div class="row">
            <lk-export-menu kind="item" [entityId]="String(claim['id'])" [compact]="true" />
            <button type="button" class="ghost sm" (click)="requestCloseClaimInspector()" aria-label="Close inspector">✕</button>
          </div>
        </header>

        @if (confirmDiscardInspector()) {
          <div class="discard-banner row between" role="alert">
            <span>You have unsaved changes in this inspector. Discard them?</span>
            <div class="row nowrap">
              <button type="button" class="ghost sm" (click)="cancelDiscardInspector()">Keep editing</button>
              <button type="button" class="danger sm" (click)="confirmDiscardAndProceed()">Discard changes</button>
            </div>
          </div>
        }

        <div class="drawer-body stack">
          <!-- Statement & Inline Edit -->
          <section>
            <div class="row between mb-xs">
              <h3>Statement</h3>
              @if (!editingStatement()) {
                <button type="button" class="ghost sm" (click)="startEditStatement(claim)">Edit</button>
              }
            </div>
            @if (editingStatement()) {
              <form class="stack" (ngSubmit)="saveStatement(String(claim['id']))">
                <textarea [(ngModel)]="editStatementText" name="estmt" rows="4" required></textarea>
                <div class="row end">
                  <button type="button" class="ghost sm" (click)="cancelEditStatement()">Cancel</button>
                  <button type="submit" class="primary sm" [disabled]="!editStatementText.trim() || mutating()">Save</button>
                </div>
              </form>
            } @else {
              <p class="prose" [class.retracted]="Boolean(claim['retracted'])">{{ claim['statement'] }}</p>
            }
          </section>

          <!-- Provenance & Status -->
          <section class="row">
            <lk-owner-badge
              [owner]="String(claim['owner'])"
              [originActor]="claim['origin_actor'] ? String(claim['origin_actor']) : null"
              [originModel]="claim['origin_model'] ? String(claim['origin_model']) : null"
              [approvedAt]="claim['approved_at'] ? String(claim['approved_at']) : null"
              [showAudit]="true"
            />
            @if (claim['kind'] === 'model') {
              <select aria-label="Explanation or process" #mtype (change)="setModelType(String(claim['id']), $any(mtype.value))">
                @if (!claim['model_type']) { <option value="" selected disabled>Type not set</option> }
                <option value="explanation" [selected]="claim['model_type'] === 'explanation'">Explanation: how and why</option>
                <option value="process" [selected]="claim['model_type'] === 'process'">Process: what to do, in order</option>
              </select>
            }
            <lk-check-badge
              [state]="String(claim['effective_check_state'] || claim['check_state'])"
              [retracted]="Boolean(claim['retracted'])"
              [ungrounded]="isUngroundedHuman(claim)"
            />
          </section>

          @if (isUngroundedHuman(claim)) {
            <p class="muted tiny-hint mb-0">No backing passage or supporting claim is linked yet. Link supporting claims below to ground this claim.</p>
          }

          @if (claim['retracted'] && claim['retracted_reason']) {
            <div class="alert warn mb-0">Retracted: {{ claim['retracted_reason'] }}</div>
          }

          @for (c of claimCritiques(claim); track c['id']) {
            <p class="critique">Critique ({{ c['owner'] === 'human' ? 'yours' : 'AI' }}): {{ c['note'] }}</p>
          }

          <!-- Action Row (Zero browser prompts) -->
          <section class="action-block stack">
            <div class="row">
              @if (claim['owner'] !== 'human' || (claim['effective_check_state'] || claim['check_state']) !== 'checked') {
                <button type="button" class="primary sm" [disabled]="mutating()" (click)="approveClaim(String(claim['id']))">✓ Approve</button>
              }
              @if (claim['check_state'] !== 'rejected' && !claim['retracted']) {
                <button type="button" class="sm" [disabled]="mutating()" (click)="openInspectorAction('reject')">✗ Reject</button>
              }
              @if (claim['retracted']) {
                <button type="button" class="sm" [disabled]="mutating()" (click)="unretractClaim(String(claim['id']))">Un-retract</button>
              } @else if (claim['kind'] !== 'question') {
                <button type="button" class="danger sm" [disabled]="mutating()" (click)="openInspectorAction('retract')">Retract</button>
              }
              <button
                type="button"
                class="sm"
                (click)="launchJob('verify', String(claim['id']), 'Verification job started')"
                [disabled]="!wsState.online()"
              >
                Verify
              </button>
              <button
                type="button"
                class="sm"
                (click)="launchJob('verify', '--blind ' + String(claim['id']), 'Blind audit job started')"
                [disabled]="!wsState.online()"
              >
                Blind audit
              </button>
              <button type="button" class="sm" (click)="startMap(String(claim['id']))">Map</button>
              <button type="button" class="ghost sm danger-link" [disabled]="mutating()" (click)="openInspectorAction('delete')">Delete</button>
            </div>

            @if (inspectorAction() === 'reject') {
              <form class="inline-panel stack" (ngSubmit)="confirmRejectClaim(String(claim['id']))">
                <label class="field">
                  <span class="label">Rejection reason (required)</span>
                  <input type="text" [(ngModel)]="inspectorNote" name="rnote" placeholder="Why is this claim rejected?" required />
                </label>
                <div class="row between">
                  <span class="muted tiny-hint">{{ inspectorNote.trim() ? '' : 'Enter a reason to enable Reject.' }}</span>
                  <div class="row">
                    <button type="button" class="ghost sm" (click)="cancelInspectorAction()">Cancel</button>
                    <button type="submit" class="danger sm" [disabled]="!inspectorNote.trim() || mutating()">Confirm Reject</button>
                  </div>
                </div>
              </form>
            }

            @if (inspectorAction() === 'retract') {
              <form class="inline-panel stack" (ngSubmit)="confirmRetractClaim(String(claim['id']))">
                <label class="field">
                  <span class="label">Retraction reason (required)</span>
                  <input type="text" [(ngModel)]="inspectorNote" name="retnote" placeholder="Reason for retracting this claim…" required />
                </label>
                <div class="row between">
                  <span class="muted tiny-hint">{{ inspectorNote.trim() ? '' : 'Enter a reason to enable Retract.' }}</span>
                  <div class="row">
                    <button type="button" class="ghost sm" (click)="cancelInspectorAction()">Cancel</button>
                    <button type="submit" class="danger sm" [disabled]="!inspectorNote.trim() || mutating()">Confirm Retract</button>
                  </div>
                </div>
              </form>
            }

            @if (inspectorAction() === 'delete') {
              @let deps = deleteDependents(claim);
              <div class="inline-panel stack">
                <div class="danger-text">Permanently delete “{{ truncate(String(claim['statement']), 100) }}”?</div>
                @if (deps.length > 0) {
                  <div class="dep-warn">
                    <strong>{{ deps.length }} claim{{ deps.length === 1 ? '' : 's' }} rest{{ deps.length === 1 ? 's' : '' }} on this</strong>
                    (they will lose this link or become expired):
                    <ul class="dep-list">
                      @for (dep of deps.slice(0, 6); track dep.id) {
                        <li>{{ truncate(dep.statement, 90) }}</li>
                      }
                      @if (deps.length > 6) {
                        <li class="muted">…and {{ deps.length - 6 }} more</li>
                      }
                    </ul>
                  </div>
                } @else {
                  <span class="muted tiny-hint">No other claims rest on this. This cannot be undone.</span>
                }
                <div class="row end">
                  <button type="button" class="ghost sm" (click)="cancelInspectorAction()">Cancel</button>
                  <button type="button" class="danger sm" [disabled]="mutating()" (click)="confirmDeleteClaim(String(claim['id']))">Confirm Delete</button>
                </div>
              </div>
            }
          </section>

          <!-- Objections -->
          @if (openObjections(claim).length > 0) {
            <section class="alert warn mb-0">
              <div class="mb-xs"><strong>Open Objections ({{ openObjections(claim).length }})</strong></div>
              @for (ob of openObjections(claim); track $index) {
                <div class="sub-meta">
                  <strong>{{ ob['who'] || 'Objection' }}</strong>: {{ ob['why'] }}
                  @if (ob['ref']) {
                    <span class="mono muted"> ({{ ob['ref'] }})</span>
                  }
                </div>
              }
            </section>
          }

          <!-- Verbatim Quotes -->
          <section>
            <h3>Verbatim Quotes ({{ claimQuotes(claim).length }})</h3>
            @if (claimQuotes(claim).length === 0) {
              <p class="muted mb-0">No backing verbatim quotes attached.</p>
            } @else {
              <div class="stack">
                @for (q of claimQuotes(claim); track q['id']) {
                  <div class="quote-card">
                    <div class="prose-sm">“{{ q['text'] }}”</div>
                    <div class="row between mt-xs">
                      <span class="muted mono sub-meta">
                        {{ sourceSlug(String(q['source_id'] || claim['source_id'] || '')) }}
                        @if (q['page']) { · p. {{ q['page'] }}}
                      </span>
                      <button type="button" class="link-btn quote-link" (click)="openQuoteInPdf(q, claim)">
                        View on PDF →
                      </button>
                    </div>
                  </div>
                }
              </div>
            }
          </section>

          <!-- Links -->
          <section>
            <div class="row between mb-xs">
              <h3>Links</h3>
              <button type="button" class="ghost sm" (click)="toggleLinkForm()">
                {{ linkFormOpen() ? 'Close' : '+ Link item' }}
              </button>
            </div>

            @if (linkFormOpen()) {
              <form class="inline-panel stack mb-sm" (ngSubmit)="addClaimLink(String(claim['id']))">
                <input
                  type="search"
                  [ngModel]="linkSearch()"
                  (ngModelChange)="linkSearch.set($event)"
                  name="lsearch"
                  aria-label="Filter target claims"
                  placeholder="Search claims to link…"
                />
                <div class="row">
                  <select [ngModel]="newLinkRel" (ngModelChange)="onLinkRelChange($event)" name="lrel" aria-label="Link relation">
                    <option value="supported_by">is supported by</option>
                    <option value="supports">supports</option>
                    <option value="contests">disagrees with</option>
                    <option value="answers">answers</option>
                  </select>
                  @let linkOpts = linkableItems(String(claim['id']));
                  <select [(ngModel)]="newLinkTargetId" name="ltgt" aria-label="Target claim" class="grow link-target-select" required>
                    <option value="">{{ linkOpts.length === 0 ? 'No matching items' : 'Select target item (' + linkOpts.length + ')…' }}</option>
                    @for (other of linkOpts; track other['id']) {
                      <option [value]="String(other['id'])" [title]="String(other['statement'])">{{ truncate(String(other['statement']), 72) }} ({{ kindLabel(other) }})</option>
                    }
                  </select>
                </div>
                <div class="row end">
                  <button type="submit" class="primary sm" [disabled]="!newLinkTargetId || mutating()">Link</button>
                </div>
              </form>
            }

            @let outRels = claimRelations(claim);
            @let inRels = incomingRelations(String(claim['id']));
            @if (outRels.length === 0 && inRels.length === 0) {
              <p class="muted mb-0">No linked claims yet.</p>
            } @else {
              <div class="stack-xs">
                @for (r of outRels; track String(r['rel'] ?? '') + ':' + String(r['dst_item_id'] ?? '')) {
                  <div class="link-row">
                    <span class="chip">{{ relationLabel(String(r['rel'])) }}</span>
                    <button type="button" class="link-btn grow" (click)="openClaimInspector(String(r['dst_item_id']))">
                      {{ itemStatementById(String(r['dst_item_id'])) }}
                    </button>
                    <button type="button" class="ghost sm" title="Remove link" aria-label="Remove link" [disabled]="mutating()"
                      (click)="removeLink(String(claim['id']), String(r['rel']), String(r['dst_item_id']))">✕</button>
                  </div>
                }
                @for (r of inRels; track r.rel + r.srcId) {
                  <div class="link-row">
                    <span class="chip">{{ relationLabel(r.rel, true) }}</span>
                    <button type="button" class="link-btn grow" (click)="openClaimInspector(r.srcId)">
                      {{ itemStatementById(r.srcId) }}
                    </button>
                    <button type="button" class="ghost sm" title="Remove link" aria-label="Remove link" [disabled]="mutating()"
                      (click)="removeLink(r.srcId, r.rel, String(claim['id']))">✕</button>
                  </div>
                }
              </div>
            }
          </section>

          <!-- GRADE Confidence (sf- / mo-) -->
          @if (claim['kind'] === 'synthesized' || claim['kind'] === 'model') {
            <section class="inline-panel stack">
              <h3>GRADE Confidence</h3>
              <p class="muted tiny-hint mb-0">Optional certainty rating (High → Very low) for how strongly the combined evidence supports this claim.</p>
              @if (claim['check_state'] === 'rejected') {
                <p class="muted tiny-hint mb-0">Cannot rate GRADE while this claim is rejected. Approve it first to rate confidence.</p>
              } @else {
                @if (claim['owner'] !== 'human' || (claim['effective_check_state'] || claim['check_state']) !== 'checked') {
                  <p class="muted tiny-hint mb-0">Saving a GRADE rating also approves this claim as yours.</p>
                }
                <form class="stack" (ngSubmit)="saveGrade(String(claim['id']))">
                  <div class="row">
                    <select [(ngModel)]="gradeLevelDraft" name="glevel" aria-label="GRADE confidence level">
                      <option value="">Not rated</option>
                      <option value="high">High</option>
                      <option value="moderate">Moderate</option>
                      <option value="low">Low</option>
                      <option value="very low">Very low</option>
                    </select>
                    <input
                      type="text"
                      [(ngModel)]="gradeBasisDraft"
                      name="gbasis"
                      aria-label="GRADE basis"
                      placeholder="Basis (e.g. 4 empirical studies, consistent results)…"
                      class="grow"
                    />
                    <button type="submit" class="primary sm" [disabled]="mutating()">
                      {{ (claim['owner'] !== 'human' || (claim['effective_check_state'] || claim['check_state']) !== 'checked') ? 'Save & approve' : 'Save' }}
                    </button>
                  </div>
                </form>
              }
            </section>
          }

          <!-- Impact & History -->
          @if (inspectorMeta(); as meta) {
            <section class="meta-footer">
              <div class="muted sub-meta mb-xs">
                Downstream impact: {{ meta.impact.length }} item(s) · Revisions: {{ meta.history.length }}
              </div>
              @for (h of meta.history.slice(0, 5); track h['rev_id']) {
                <div class="muted mono sub-meta">
                  #{{ h['rev_id'] }} {{ h['actor'] }} {{ h['tool'] || '' }} — {{ h['summary'] }}
                </div>
              }
            </section>
          }
        </div>
      </aside>
    }
  `,
  styles: [`
    .critique { margin: 0.2rem 0; padding-left: 0.65rem; border-left: 2px solid var(--warn-fg); font-size: 0.86rem; }
    .rq-passage { display: block; text-align: left; font-size: 0.88rem; font-weight: 400; }
    .answer-row { padding: 0.35rem 0; }
    .page-head { margin-bottom: 0.75rem; min-height: 2.3rem; }
    .page-head h1 { margin: 0; }
    .export-ctx { gap: 0.35rem; align-items: center; }
    .rq-actions { margin-top: 0.45rem; gap: 0.45rem; flex-wrap: wrap; }
    .unanswered-chip { background: var(--warn-bg); color: var(--warn-fg); }
    .tiny-field { gap: 0.35rem; align-items: center; }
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
    .link-target-select { min-width: 0; max-width: 100%; }
    .discard-banner {
      padding: 0.55rem 1.15rem;
      background: var(--warn-bg);
      color: var(--warn-fg);
      border-bottom: 1px solid var(--warn-fg);
      font-size: 0.85rem;
      gap: 0.5rem;
    }
    .dep-warn { font-size: 0.84rem; color: var(--warn-fg); }
    .dep-list { margin: 0.3rem 0 0; padding-left: 1.15rem; font-size: 0.82rem; color: var(--text); }
    .mb { margin-bottom: 1rem; }
    .mb-0 { margin-bottom: 0; }
    .mb-xs { margin-bottom: 0.35rem; }
    .mb-sm { margin-bottom: 0.65rem; }
    .mt-xs { margin-top: 0.35rem; }
    .mt-sm { margin-top: 0.75rem; }
    .end { justify-content: flex-end; }
    .nowrap { flex-wrap: nowrap; }
    .stack-xs { display: flex; flex-direction: column; gap: 0.35rem; }

    .subnav {
      display: flex;
      align-items: center;
      gap: 0.25rem;
      border-bottom: 1px solid var(--border);
      margin-bottom: 1.1rem;
      overflow-x: auto;
    }
    .subnav-tab {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      padding: 0.5rem 0.85rem 0.6rem;
      border: 0;
      border-bottom: 2px solid transparent;
      border-radius: 0;
      background: transparent;
      color: var(--muted);
      font-weight: 550;
      margin-bottom: -1px;
    }
    .subnav-tab:hover { background: transparent; color: var(--text); border-bottom-color: var(--border-strong); }
    .subnav-tab.active {
      background: transparent;
      color: var(--accent);
      border-bottom-color: var(--accent);
    }
    .tab-count {
      font-size: 0.74rem;
      padding: 0.05rem 0.4rem;
      border-radius: 999px;
      background: var(--surface-2);
      color: var(--muted);
    }
    .subnav-tab.active .tab-count { background: var(--accent-soft); color: var(--accent); }

    .filter-bar {
      display: flex;
      align-items: center;
      gap: 0.55rem;
      flex-wrap: wrap;
      margin-bottom: 0.85rem;
    }
    .scope-bar {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      margin-bottom: 0.9rem;
    }
    .scope-top { gap: 0.5rem; flex-wrap: wrap; }
    .col-pills-wrap { gap: 0.35rem; flex-wrap: wrap; flex: 1 1 auto; }
    .scope-right { gap: 0.45rem; flex: 0 0 auto; }
    .scope-count { font-size: 0.78rem; }
    .meta-filter-panel { padding: 0.8rem 0.95rem; margin-bottom: 0; }
    .meta-filter-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: 0.65rem 0.85rem;
    }
    .mf-block { display: flex; flex-direction: column; gap: 0.25rem; min-width: 0; }
    .mf-span-2 { grid-column: span 2; }
    .year-range { gap: 0.35rem; }
    .year-in { width: 84px; }
    .facet-pills { gap: 0.3rem; flex-wrap: wrap; }
    .tiny-hint { font-size: 0.78rem; }
    .mf-foot { margin-top: 0.7rem; padding-top: 0.55rem; border-top: 1px solid var(--border); flex-wrap: wrap; gap: 0.5rem; }
    .check-inline { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.82rem; cursor: pointer; }
    .active-chips-bar { gap: 0.35rem; flex-wrap: wrap; }
    .filter-chip { display: inline-flex; align-items: center; gap: 0.3rem; }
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
    .search-input { width: 220px; min-height: 32px; }
    .chip-group { gap: 0.3rem; }
    .col-actions { width: 1%; white-space: nowrap; text-align: right; }
    .sub-meta { font-size: 0.78rem; margin-top: 0.12rem; }
    .stmt-preview { line-height: 1.4; }
    .row-selected td { background: var(--accent-soft); }

    .prose-sm { font-family: var(--font-read); font-size: 0.94rem; line-height: 1.55; }
    .sub-section { padding-top: 0.6rem; border-top: 1px solid var(--border); }
    .link-row {
      display: flex;
      align-items: baseline;
      gap: 0.5rem;
      padding: 0.3rem 0;
      border-top: 1px solid var(--border);
    }
    .link-row:first-child { border-top: 0; padding-top: 0; }
    .sub-row { padding: 0.45rem 0; border-top: 1px solid var(--border); }
    .sub-row:first-child { border-top: 0; padding-top: 0; }

    .cov-pill {
      display: inline-flex;
      padding: 0.1rem 0.48rem;
      border-radius: 999px;
      font-size: 0.74rem;
      font-weight: 550;
      text-transform: capitalize;
    }
    .cov-addressed { background: var(--ok-bg); color: var(--ok-fg); }
    .cov-not_read { background: transparent; color: var(--muted); }
    .cov-not_addressed { background: var(--surface-2); color: var(--muted); }

    .oq-card { padding: 0.85rem 1.1rem; margin-bottom: 0; }

    .split-layout {
      display: grid;
      grid-template-columns: 270px minmax(0, 1fr);
      gap: 1.1rem;
      align-items: start;
    }
    @media (max-width: 820px) {
      .split-layout { grid-template-columns: 1fr; }
    }
    .sidebar { display: flex; flex-direction: column; gap: 0.65rem; }
    .main-pane { min-width: 0; }
    .sub-form { padding: 0.85rem; margin-bottom: 0; }
    .list-stack { display: flex; flex-direction: column; gap: 0.35rem; }
    .list-item {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      width: 100%;
      padding: 0.55rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface);
      text-align: left;
      white-space: normal;
    }
    .list-item:hover { background: var(--hover); }
    .list-item.active {
      border-color: var(--accent);
      background: var(--accent-soft);
    }
    .item-title { font-weight: 550; color: var(--text); }

    .group-card { margin-bottom: 0; }
    .group-title { margin: 0; text-transform: none; letter-spacing: 0; font-size: 0.96rem; color: var(--text); }
    .label-block { margin-top: 0.45rem; }
    .sub-label { font-size: 0.76rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em; margin-bottom: 0.25rem; }
    .member-row {
      padding: 0.45rem 0;
      border-top: 1px solid var(--border);
      gap: 0.6rem;
    }
    .compact-select { min-height: 26px; font-size: 0.8rem; padding: 0 0.4rem; max-width: 150px; }
    .num-input { width: 72px; }
    .danger-link { color: var(--danger-fg); }
    .danger-text { color: var(--danger-fg); font-size: 0.86rem; font-weight: 550; }

    .form-grid { display: flex; gap: 0.75rem; flex-wrap: wrap; }
    .poles-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 0.65rem;
    }
    .field { display: flex; flex-direction: column; gap: 0.22rem; }
    .slug-field { width: 200px; }
    .label { font-size: 0.78rem; font-weight: 600; color: var(--muted); }
    .saved-pill-group { gap: 0.2rem; }
    .legend-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 0.45rem 1rem;
      padding-top: 0.65rem;
      border-top: 1px solid var(--border);
    }
    .legend-item { font-size: 0.82rem; }

    .preset-grid { display: flex; flex-wrap: wrap; gap: 0.35rem; }

    /* Slide-over Claim Inspector */
    .drawer-scrim {
      position: fixed;
      inset: 0;
      background: rgba(20, 20, 24, 0.22);
      z-index: 50;
    }
    .inspector-drawer {
      position: fixed;
      top: 0;
      right: 0;
      bottom: 0;
      width: min(520px, 94vw);
      background: var(--surface);
      border-left: 1px solid var(--border);
      box-shadow: var(--shadow-md);
      z-index: 60;
      display: flex;
      flex-direction: column;
    }
    .drawer-head {
      padding: 0.85rem 1.15rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
    }
    .drawer-body {
      padding: 1.1rem 1.25rem 2rem;
      overflow-y: auto;
      flex: 1 1 auto;
    }
    .action-block {
      padding: 0.7rem 0;
      border-top: 1px solid var(--border);
      border-bottom: 1px solid var(--border);
    }
    .inline-panel {
      padding: 0.7rem 0.8rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg);
    }
    .quote-card {
      padding: 0.6rem 0.8rem;
      border-left: 2px solid var(--border-strong);
      background: var(--bg);
      border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
    }
    .quote-link { font-size: 0.8rem; color: var(--accent); }
    .meta-footer { padding-top: 0.65rem; border-top: 1px solid var(--border); }
  `],
})
export class KnowledgeComponent {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly check = inject(CheckService);
  readonly wsState = inject(WorkspaceStateService);
  readonly cite = inject(CiteModalService);
  readonly String = String;
  readonly Boolean = Boolean;
  readonly Array = Array;
  readonly slugify = (text: string) => slugify(text, 48);
  readonly claimDrawerEl = viewChild<ElementRef<HTMLElement>>('claimDrawerEl');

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
  /** The question whose comparison is open. */
  readonly compareRq = signal('');
  readonly sources = signal<Record<string, unknown>[]>([]);
  readonly allCollections = signal<Record<string, unknown>[]>([]);
  readonly allStudies = signal<Record<string, unknown>[]>([]);
  readonly clusters = signal<Record<string, unknown>[]>([]);
  readonly maps = signal<Record<string, unknown>[]>([]);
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
  newKind: 'synthesized' | 'explanation' | 'process' | 'question' = 'synthesized';
  readonly kindLabel = kindLabel;
  newStatement = '';
  readonly claimSearch = signal('');
  readonly claimCheck = signal<CheckFilter>('all');
  readonly claimKind = signal<string>('all');
  readonly claimOwner = signal<string>('all');
  readonly claimSortBy = signal<ClaimSortKey>('updated');
  readonly claimSortDir = signal<'asc' | 'desc'>('desc');
  readonly isUngroundedHuman = isUngroundedHumanItem;

  // Slide-over Claim Inspector state
  readonly selectedClaimId = signal('');
  readonly editingStatement = signal(false);
  editStatementText = '';
  readonly inspectorAction = signal<'' | 'reject' | 'retract' | 'delete'>('');
  inspectorNote = '';
  readonly linkFormOpen = signal(false);
  readonly linkSearch = signal('');
  newLinkRel: 'supported_by' | 'supports' | 'contests' | 'answers' = 'supported_by';
  readonly relationLabel = relationLabel;
  readonly reversedLinks = signal<Record<string, unknown>[]>([]);
  newLinkTargetId = '';
  gradeLevelDraft = '';
  gradeBasisDraft = '';
  private savedGradeLevel = '';
  private savedGradeBasis = '';
  readonly confirmDiscardInspector = signal(false);
  private pendingInspectorAction: (() => void) | null = null;
  readonly inspectorMeta = signal<{ impact: Record<string, unknown>[]; history: Record<string, unknown>[] } | null>(null);

  // RQs tab state
  readonly newRqOpen = signal(false);
  newRqStatement = '';
  newRqExpected = '';

  // Open Questions tab state
  readonly newQuestionOpen = signal(false);
  newOqText = '';
  readonly oqSearch = signal('');
  readonly oqType = signal('all');
  readonly questionTypes = [
    { value: 'all', label: 'All' },
    { value: 'yours', label: 'Yours' },
    { value: 'proposed', label: 'Proposed' },
    { value: 'disagreement', label: 'Disagreements' },
    { value: 'future_work', label: 'Future work' },
    { value: 'review_gap', label: 'Review gaps' },
    { value: 'sparse_cluster', label: 'Sparse clusters' },
    { value: 'unanswered_rq', label: 'Unanswered RQs' },
  ];

  // Clusters tab state
  readonly clusterCreateOpen = signal(false);
  clusterTitle = '';
  clusterKind: 'claims' | 'quotes' | 'rqs' = 'claims';
  clusterGroupsCount = 4;
  readonly activeCluster = signal<Record<string, unknown> | null>(null);
  readonly clusterAction = signal<'' | 'rename' | 'delete'>('');
  clusterRenameDraft = '';
  readonly addGroupOpen = signal(false);
  newGroupName = '';
  readonly renamingGroupId = signal('');
  renameGroupValue = '';
  readonly confirmDropGroupId = signal('');
  private readonly mergeTargets = signal<Record<string, string>>({});

  // Paper Maps tab state
  mapSlug = '';
  mapTitle = '';
  mapXNeg = 'laboratory';
  mapXPos = 'field';
  mapYNeg = 'short-term';
  mapYPos = 'long-term';
  readonly editingMapId = signal('');
  readonly editingMapSlug = signal('');
  readonly editingMapTitle = signal('');
  readonly editingMapScope = signal<Record<string, unknown> | null>(null);
  readonly applyCurrentScopeOnSave = signal(false);
  readonly mapAction = signal<'' | 'rename' | 'delete'>('');
  mapRenameDraft = '';
  readonly activeMap = signal<{
    id: string;
    slug: string;
    title: string;
    isPreview: boolean;
    scope: Record<string, unknown> | null;
    points: MapPoint[];
    xNeg: string;
    xPos: string;
    yNeg: string;
    yPos: string;
  } | null>(null);

  // Visualizations tab state
  readonly activeViz = signal<ActiveVizState | null>(null);
  readonly activePreset = signal<VizPreset | ''>('');
  /** Item or source the evidence map starts from; empty while another visualization is open. */
  readonly mapRoot = signal('');
  readonly mapStarts = computed(() => {
    const items = this.scopedItems().filter((it) => !it['retracted']);
    const of = (label: string, kinds: string[]) => ({
      label,
      options: items.filter((it) => kinds.includes(String(it['kind']))).map((it) => ({ id: String(it['id']), text: this.truncate(String(it['statement']), 80) })),
    });
    const papers = this.matchingSources().map((s) => ({ id: String(s['id']), text: this.truncate(String(s['title'] || s['slug']), 80) }));
    const groups = [of('Questions', ['question']), of('Syntheses, explanations and processes', ['synthesized', 'model']), { label: 'Sources', options: papers }];
    // A map can also start from a finding or cited claim (inspector, "Map from here"): keep the current one selectable.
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
  private clusterLoadSeq = 0;
  private mapLoadSeq = 0;
  private prevClaimFocusEl: HTMLElement | null = null;

  readonly selectedClaim = computed(() => {
    const id = this.selectedClaimId();
    if (!id) return null;
    return this.items().find((it) => String(it['id']) === id) ?? null;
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
      for (const a of (s['authors'] as string[] | undefined) ?? []) {
        const clean = String(a ?? '').trim();
        if (clean) set.add(clean);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  });

  readonly allPaperTypes = computed<string[]>(() => {
    const set = new Set<string>();
    for (const s of this.sources()) {
      for (const t of (s['types'] as Record<string, unknown>[] | undefined) ?? []) {
        const lbl = String(t['label'] ?? '').trim();
        if (lbl) set.add(lbl);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  });

  private readonly collectionDescendantsByName = computed<Map<string, Set<string>>>(() =>
    expandCollectionDescendants(this.allCollections()),
  );

  readonly activeMetaFilterCount = computed(() => {
    let n = 0;
    if (this.sourceKindFilter() !== 'all') n += 1;
    if (this.sourceIdFilter()) n += 1;
    if (this.activeVenues().size > 0) n += this.activeVenues().size;
    if (this.yearMin() || this.yearMax()) n += 1;
    if (this.authorFilter().trim()) n += 1;
    if (this.typeFilter()) n += 1;
    if (this.studyFilter()) n += 1;
    return n;
  });

  readonly hasMetaScope = computed(() => this.activeCollections().size > 0 || this.activeMetaFilterCount() > 0);

  readonly matchingSources = computed(() => {
    if (!this.hasMetaScope()) return this.sources();
    const cols = Array.from(this.activeCollections());
    const colMode = this.colMatchMode();
    const descMap = this.collectionDescendantsByName();
    const kind = this.sourceKindFilter();
    const srcId = this.sourceIdFilter();
    const venues = this.activeVenues();
    const yMin = this.yearMin().trim() ? Number(this.yearMin().trim()) : null;
    const yMax = this.yearMax().trim() ? Number(this.yearMax().trim()) : null;
    const authorQ = this.authorFilter().trim().toLowerCase();
    const pType = this.typeFilter();
    const study = this.studyFilter();

    return this.sources().filter((s) => {
      if (srcId && String(s['id']) !== srcId) return false;
      if (kind !== 'all' && String(s['kind']) !== kind) return false;
      if (cols.length > 0) {
        const srcCols = new Set<string>(((s['collections'] as string[] | undefined) ?? []).map(String));
        const matchesOne = (cname: string) => {
          const allowed = descMap.get(cname) ?? new Set([cname]);
          for (const a of allowed) {
            if (srcCols.has(a)) return true;
          }
          return false;
        };
        if (colMode === 'all' ? !cols.every(matchesOne) : !cols.some(matchesOne)) return false;
      }
      if (venues.size > 0 && !venues.has(String(s['venue'] ?? '').trim())) return false;
      const rawYear = s['year'];
      const yr = rawYear !== null && rawYear !== undefined && rawYear !== '' ? Number(rawYear) : null;
      if (yMin !== null && Number.isFinite(yMin) && (yr === null || !Number.isFinite(yr) || yr < yMin)) return false;
      if (yMax !== null && Number.isFinite(yMax) && (yr === null || !Number.isFinite(yr) || yr > yMax)) return false;
      if (authorQ) {
        const authors = ((s['authors'] as string[] | undefined) ?? []).join(' ').toLowerCase();
        if (!authors.includes(authorQ)) return false;
      }
      if (pType) {
        const types = ((s['types'] as Record<string, unknown>[] | undefined) ?? []).map((t) => String(t['label'] ?? ''));
        if (!types.includes(pType)) return false;
      }
      if (study && String(s['study_name'] ?? '') !== study) return false;
      return true;
    });
  });

  readonly matchingSourceIds = computed(() => new Set(this.matchingSources().map((s) => String(s['id']))));

  private readonly itemSourceMap = computed<Map<string, Set<string>>>(() => {
    const all = this.items();
    const aggregateKinds = new Set(['question', 'synthesized', 'model']);
    const tier1Kinds = new Set(['synthesized', 'model']);
    const out = new Map<string, Set<string>>();
    const kindById = new Map<string, string>();
    for (const it of all) {
      const id = String(it['id']);
      kindById.set(id, String(it['kind'] ?? ''));
      const set = new Set<string>();
      if (it['source_id']) set.add(String(it['source_id']));
      if (it['about_source_id']) set.add(String(it['about_source_id']));
      for (const q of (it['quotes'] as Record<string, unknown>[] | undefined) ?? []) {
        if (q['source_id']) set.add(String(q['source_id']));
      }
      out.set(id, set);
    }
    const addAll = (target: Set<string>, src: Set<string>): boolean => {
      let changed = false;
      for (const sid of src) {
        if (!target.has(sid)) {
          target.add(sid);
          changed = true;
        }
      }
      return changed;
    };
    // Pass 1: propagate unidirectionally from source-bound items -> aggregate items (never back to source-bound)
    for (const it of all) {
      const srcId = String(it['id']);
      const srcKind = kindById.get(srcId) ?? '';
      const srcSet = out.get(srcId)!;
      for (const r of (it['relations'] as Record<string, unknown>[] | undefined) ?? []) {
        const dstId = String(r['dst_item_id'] ?? '');
        const dstSet = out.get(dstId);
        if (!dstSet) continue;
        const dstKind = kindById.get(dstId) ?? '';
        const srcAgg = aggregateKinds.has(srcKind);
        const dstAgg = aggregateKinds.has(dstKind);
        if (!srcAgg && dstAgg) {
          addAll(dstSet, srcSet);
        } else if (srcAgg && !dstAgg) {
          addAll(srcSet, dstSet);
        }
      }
    }
    // Pass 2: propagate across aggregate items (synthesized/model -> synthesized/model/question; never from question back)
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      for (const it of all) {
        const srcId = String(it['id']);
        const srcKind = kindById.get(srcId) ?? '';
        if (!aggregateKinds.has(srcKind)) continue;
        const srcSet = out.get(srcId)!;
        for (const r of (it['relations'] as Record<string, unknown>[] | undefined) ?? []) {
          const dstId = String(r['dst_item_id'] ?? '');
          const dstSet = out.get(dstId);
          if (!dstSet) continue;
          const dstKind = kindById.get(dstId) ?? '';
          if (!aggregateKinds.has(dstKind)) continue;
          const rel = String(r['rel'] ?? '');
          if (dstKind === 'question' && srcKind !== 'question') {
            if (addAll(dstSet, srcSet)) changed = true;
          } else if (tier1Kinds.has(srcKind) && tier1Kinds.has(dstKind) && (rel === 'supports' || rel === 'contests')) {
            if (addAll(srcSet, dstSet)) changed = true;
            if (addAll(dstSet, srcSet)) changed = true;
          }
        }
      }
      if (!changed) break;
    }
    // Pass 3: include RQ coverage links and answering items into RQs only
    const rqs = (this.rqTracking()?.['mode_a_vault_rqs'] as Record<string, unknown>[] | undefined) ?? [];
    for (const entry of rqs) {
      const rqId = String((entry['rq'] as Record<string, unknown> | undefined)?.['id'] ?? '');
      const set = out.get(rqId);
      if (!set) continue;
      for (const cov of (entry['paper_coverage'] as Record<string, unknown>[] | undefined) ?? []) {
        if (cov['source_id']) set.add(String(cov['source_id']));
      }
      for (const aid of (entry['answering_items'] as unknown[] | undefined) ?? []) {
        const aset = out.get(String(aid));
        if (aset) addAll(set, aset);
      }
    }
    return out;
  });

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

  readonly rqModeA = computed<Array<{
    id: string;
    statement: string;
    owner: string;
    answeringIds: string[];
    coverage: Record<string, unknown>[];
    passages: Record<string, unknown>[];
  }>>(() => {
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
    return [
      { title: 'Findings', items: of('finding').sort((a, b) => Number(aims(b) > 0) - Number(aims(a) > 0)) },
      { title: 'Cited claims', items: of('cited') },
      { title: 'Syntheses and explanations', items: of('synthesized', 'model') },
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
    const matched = this.scopedItems().filter((it) => {
      const retracted = Boolean(it['retracted']);
      const eff = String(it['effective_check_state'] || it['check_state'] || 'unchecked');
      if (chk === 'retracted') {
        if (!retracted) return false;
      } else if (chk !== 'all') {
        if (retracted || eff !== chk) return false;
      }
      if (kind !== 'all' && String(it['kind']) !== kind) return false;
      if (owner !== 'all' && String(it['owner']) !== owner) return false;
      if (q.trim()) {
        const srcSlug = it['source_id'] ? this.sourceSlug(String(it['source_id'])) : '';
        const hay = `${it['id'] ?? ''} ${it['statement'] ?? ''} ${it['design'] ?? ''} ${it['scope_text'] ?? ''} ${srcSlug} ${kindLabel(it)} ${it['owner'] ?? ''} ${eff}`;
        if (!matchesSearchTokens(hay, q)) return false;
      }
      return true;
    });
    return sortClaims(matched, this.claimSortBy(), this.claimSortDir(), (sid) => this.sourceSlug(sid));
  });

  readonly dedupedOpenQuestions = computed(() => deduplicateOpenQuestions(this.openQuestions()));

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
        const sid = item['source_id'] ? String(item['source_id']) : '';
        if (sid) {
          if (!allowed.has(sid)) return false;
        } else if (!incGlobal) {
          return false;
        }
      }
      if (q) {
        const hay = `${item['id'] ?? ''} ${item['text'] ?? ''} ${item['type'] ?? ''}`;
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

  /** Scope of the active filters (null = whole library); undefined, with an error shown, when they match no source. */
  private activeBackendScope(): Record<string, unknown> | null | undefined {
    if (!this.hasMetaScope()) return null;
    const ids = Array.from(this.matchingSourceIds());
    if (ids.length > 0) return { sources: ids };
    this.error.set('No source matches the active filters.');
    return undefined;
  }

  private readonly compareScrollTick = signal(0);

  constructor() {
    let lastCompareTick = 0;
    afterRenderEffect(() => {
      const tick = this.compareScrollTick();
      const rq = this.compareRq();
      if (!rq || tick === lastCompareTick || typeof document === 'undefined') return;
      const card = document.querySelector<HTMLElement>(`[data-rq-card="${rq}"]`);
      if (!card) return;
      lastCompareTick = tick;
      const reduced =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      card.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    });

    // Changes made before this page opened never skip its first load.
    const openedAt = this.events.revision();
    effect(() => {
      const rev = this.events.revision();
      const tables = untracked(() => this.events.lastTables());
      if (rev > openedAt && tables.length > 0 && !tables.some((t) => KNOWLEDGE_SSE_TABLES.has(t))) return;
      void this.load();
    });

    // Restore claims filters from URL query params (so Back restores filters, U5-13).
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
        if (this.claimKind() !== kind) this.claimKind.set(kind);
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
      const curMap = untracked(() => this.activeMap());
      if (curMap?.isPreview) {
        untracked(() => {
          const points = this.localProjectSources(curMap.xNeg, curMap.xPos, curMap.yNeg, curMap.yPos);
          this.activeMap.set({ ...curMap, points });
        });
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

  setClaimSearch(v: string): void {
    this.claimSearch.set(v);
    this.syncClaimFilterQueryParams();
  }

  setClaimCheck(v: CheckFilter): void {
    this.claimCheck.set(v);
    this.syncClaimFilterQueryParams();
  }

  setClaimKind(v: string): void {
    this.claimKind.set(v);
    this.syncClaimFilterQueryParams();
  }

  setClaimOwner(v: string): void {
    this.claimOwner.set(v);
    this.syncClaimFilterQueryParams();
  }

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
    if (next) this.compareScrollTick.update((n) => n + 1);
    void this.router.navigate([], {
      queryParams: { compare: next || null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  async load(): Promise<void> {
    const seq = ++this.loadSeq;
    try {
      const [its, srcs, cols, sts, cls, pms, rev, rqt, oqs, mts] = await Promise.all([
        this.api.client.GET('/api/knowledge/items'),
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
        this.api.client.GET('/api/collections'),
        this.api.client.GET('/api/studies'),
        this.api.client.GET('/api/synthesis/clusters'),
        this.api.client.GET('/api/synthesis/paper-maps'),
        this.api.client.GET('/api/knowledge/links/reversed'),
        this.api.client.GET('/api/synthesis/rq-tracking'),
        this.api.client.GET('/api/synthesis/questions'),
        this.api.client.GET('/api/methods'),
      ]);
      if (seq !== this.loadSeq) return;
      const firstErr = [its, srcs, cols, sts, cls, pms, rev, rqt, oqs, mts].find((r) => r.error)?.error;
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
      if (cls.data) {
        const list = cls.data as Record<string, unknown>[];
        this.clusters.set(list);
        const cur = this.activeCluster();
        if (cur?.['slug']) {
          const hit = list.find((c) => String(c['slug']) === String(cur['slug']) || String(c['id']) === String(cur['id']));
          if (!hit) {
            this.activeCluster.set(null);
            this.clusterAction.set('');
          } else {
            void this.openCluster(String(cur['slug']), true);
          }
        }
      }
      if (pms.data) {
        const list = pms.data as Record<string, unknown>[];
        this.maps.set(list);
        const curMap = this.activeMap();
        if (curMap && !curMap.isPreview && curMap.slug) {
          const updated = list.find((m) => String(m['slug']) === curMap.slug || String(m['id']) === curMap.id);
          if (!updated) {
            this.activeMap.set(null);
            this.mapAction.set('');
            if (this.editingMapId() === curMap.id) this.resetNewMapForm();
          } else if (String(updated['title'] ?? '') !== curMap.title) {
            this.activeMap.set({ ...curMap, title: String(updated['title']) });
          }
        }
      }
      if (rev.data) this.reversedLinks.set(rev.data as Record<string, unknown>[]);
      if (rqt.data) this.rqTracking.set(rqt.data as Record<string, unknown>);
      if (oqs.data) this.openQuestions.set(oqs.data as Record<string, unknown>[]);
      if (mts.data) this.methods.set(mts.data as Record<string, unknown>[]);
      if (this.compareRq()) this.compareScrollTick.update((n) => n + 1);
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
    }
  }

  // --- Claims CRUD & Inspector ---
  async createItem(): Promise<void> {
    const stmt = this.newStatement.trim();
    if (!stmt || this.mutating()) return;
    this.mutating.set(true);
    this.error.set('');
    try {
      const res = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: this.newKind === 'explanation' || this.newKind === 'process' ? 'model' : this.newKind,
          model_type: this.newKind === 'explanation' || this.newKind === 'process' ? this.newKind : '',
          statement: stmt,
          quote_ids: [],
          supports: [],
          contests: [],
          answers: [],
        },
      });
      if (res.error) {
        this.error.set(extractError(res.error, 'Create failed'));
        return;
      }
      this.newStatement = '';
      this.newClaimOpen.set(false);
      this.toast.show('Item created', 'success');
      await this.load();
    } finally {
      this.mutating.set(false);
    }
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
    this.linkSearch.set('');
    this.newLinkTargetId = '';
    this.inspectorMeta.set(null);
    const prev = this.prevClaimFocusEl;
    this.prevClaimFocusEl = null;
    if (prev && prev.isConnected) {
      queueMicrotask(() => prev.focus());
    }
  }

  private async loadInspectorMeta(itemId: string): Promise<void> {
    const [imp, hist] = await Promise.all([
      this.api.client.GET('/api/knowledge/items/{item_id}/impact', { params: { path: { item_id: itemId } } }),
      this.api.client.GET('/api/knowledge/items/{item_id}/history', { params: { path: { item_id: itemId } } }),
    ]);
    if (this.selectedClaimId() !== itemId) return;
    this.inspectorMeta.set({
      impact: ((imp.data as Record<string, unknown>)?.['affected'] as Record<string, unknown>[]) ?? [],
      history: (hist.data as Record<string, unknown>[]) ?? [],
    });
  }

  startEditStatement(claim: Record<string, unknown>): void {
    this.editStatementText = String(claim['statement'] ?? '');
    this.editingStatement.set(true);
  }

  cancelEditStatement(): void {
    this.editingStatement.set(false);
    this.confirmDiscardInspector.set(false);
  }

  async saveStatement(itemId: string): Promise<void> {
    const clean = this.editStatementText.trim();
    if (!clean || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.PATCH('/api/knowledge/items/{item_id}', {
        params: { path: { item_id: itemId } },
        body: { statement: clean },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Update failed'), 'error');
        return;
      }
      this.editingStatement.set(false);
      this.toast.show('Statement updated', 'success');
      await this.load();
      await this.loadInspectorMeta(itemId);
    } finally {
      this.mutating.set(false);
    }
  }

  openInspectorAction(act: 'reject' | 'retract' | 'delete'): void {
    this.inspectorAction.set(act);
    this.inspectorNote = '';
  }

  cancelInspectorAction(): void {
    this.inspectorAction.set('');
    this.inspectorNote = '';
  }

  claimCritiques(claim: Record<string, unknown>): Record<string, unknown>[] { return (claim['critiques'] as Record<string, unknown>[] | undefined) ?? []; }

  async setModelType(itemId: string, model_type: 'explanation' | 'process'): Promise<void> {
    const res = await this.api.client.PUT('/api/knowledge/items/{item_id}/type', { params: { path: { item_id: itemId } }, body: { model_type } });
    if (res.error) this.toast.show(extractError(res.error, 'Could not set the type'), 'error');
    else await this.load();
  }

  async approveClaim(itemId: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      if (!(await this.check.approve(itemId, 'Claim approved (promoted to human)'))) return;
      await this.load();
      await this.loadInspectorMeta(itemId);
    } finally {
      this.mutating.set(false);
    }
  }

  async confirmRejectClaim(itemId: string): Promise<void> {
    const note = this.inspectorNote.trim();
    if (!note || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/knowledge/items/{item_id}/check', {
        params: { path: { item_id: itemId } },
        body: { verdict: 'reject', note },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Reject failed'), 'error');
        return;
      }
      this.cancelInspectorAction();
      this.toast.show('Claim rejected', 'info');
      await this.load();
      await this.loadInspectorMeta(itemId);
    } finally {
      this.mutating.set(false);
    }
  }

  async confirmRetractClaim(itemId: string): Promise<void> {
    const reason = this.inspectorNote.trim();
    if (!reason || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/knowledge/items/{item_id}/retract', {
        params: { path: { item_id: itemId } },
        body: { retracted: true, reason },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Retract failed'), 'error');
        return;
      }
      this.cancelInspectorAction();
      this.toast.show('Claim retracted', 'info');
      await this.load();
      await this.loadInspectorMeta(itemId);
    } finally {
      this.mutating.set(false);
    }
  }

  async unretractClaim(itemId: string): Promise<void> {
    if (this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/knowledge/items/{item_id}/retract', {
        params: { path: { item_id: itemId } },
        body: { retracted: false, reason: '' },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Un-retract failed'), 'error');
        return;
      }
      this.toast.show('Claim restored (un-retracted)', 'success');
      await this.load();
      await this.loadInspectorMeta(itemId);
    } finally {
      this.mutating.set(false);
    }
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
    this.mutating.set(true);
    try {
      const res = await this.api.client.DELETE('/api/knowledge/items/{item_id}', {
        params: { path: { item_id: itemId } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete failed'), 'error');
        return;
      }
      this.closeClaimInspector();
      this.toast.show('Claim deleted', 'success');
      await this.load();
    } finally {
      this.mutating.set(false);
    }
  }

  async addClaimLink(itemId: string): Promise<void> {
    if (!this.newLinkTargetId) return;
    // Stored `supports` runs from a claim to its evidence, so "this supports that" is recorded on the other item.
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
    this.mutating.set(true);
    try {
      const res = await call();
      if (res.error) {
        this.toast.show(extractError(res.error, 'Changing the link failed'), 'error');
        return false;
      }
      this.toast.show(done, 'success');
      const open = this.selectedClaimId();
      await Promise.all([this.load(), open ? this.loadInspectorMeta(open) : null]);
      return true;
    } finally {
      this.mutating.set(false);
    }
  }

  async saveGrade(itemId: string): Promise<void> {
    if (this.mutating()) return;
    const claim = this.items().find((it) => String(it['id']) === itemId);
    if (claim && String(claim['check_state']) === 'rejected') {
      this.toast.show('Cannot rate GRADE on a rejected claim', 'error');
      return;
    }
    this.mutating.set(true);
    try {
      const clearing = !this.gradeLevelDraft;
      // Send `{}` when clearing so FastAPI `exclude_none=True` preserves the field and clears the rating cleanly (U5-8).
      const grade: Record<string, unknown> = clearing
        ? {}
        : { overall: this.gradeLevelDraft, basis: this.gradeBasisDraft.trim() };
      const res = await this.api.client.PATCH('/api/knowledge/items/{item_id}', {
        params: { path: { item_id: itemId } },
        body: { grade },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Save GRADE failed'), 'error');
        return;
      }
      if (clearing) this.gradeBasisDraft = '';
      this.savedGradeLevel = this.gradeLevelDraft;
      this.savedGradeBasis = this.gradeBasisDraft.trim();
      this.toast.show(clearing ? 'GRADE rating cleared' : 'GRADE confidence saved', 'success');
      await this.load();
      await this.loadInspectorMeta(itemId);
    } finally {
      this.mutating.set(false);
    }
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

  // --- RQs & Open Questions ---
  async createRq(): Promise<void> {
    const stmt = this.newRqStatement.trim();
    if (!stmt || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: 'question',
          statement: stmt,
          expected_answer: this.newRqExpected.trim(),
          quote_ids: [],
          supports: [],
          contests: [],
          answers: [],
        },
      });
      if (res.error) {
        this.error.set(extractError(res.error, 'Create RQ failed'));
        return;
      }
      this.newRqStatement = '';
      this.newRqExpected = '';
      this.newRqOpen.set(false);
      this.toast.show('Research question added', 'success');
      await this.load();
    } finally {
      this.mutating.set(false);
    }
  }

  async createOpenQuestion(): Promise<void> {
    const stmt = this.newOqText.trim();
    if (!stmt || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.POST('/api/knowledge/items', {
        body: {
          kind: 'question',
          statement: stmt,
          quote_ids: [],
          supports: [],
          contests: [],
          answers: [],
        },
      });
      if (res.error) {
        this.error.set(extractError(res.error, 'Create question failed'));
        return;
      }
      this.newOqText = '';
      this.newQuestionOpen.set(false);
      this.toast.show('Question added', 'success');
      await this.load();
    } finally {
      this.mutating.set(false);
    }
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

  // --- Clusters Viewer & Editor ---
  clusterTitleCollision(): boolean {
    const title = this.clusterTitle.trim();
    if (!title) return false;
    const slug = this.slugify(title) || 'cluster';
    return this.clusters().some((c) => String(c['slug'] ?? '').toLowerCase() === slug.toLowerCase());
  }

  async createCluster(): Promise<void> {
    const title = this.clusterTitle.trim();
    const slug = this.slugify(title) || 'cluster';
    if (this.clusterTitleCollision()) {
      this.error.set(`A cluster named "${title}" already exists. Choose a different title to protect manual edits.`);
      return;
    }
    const scope = this.activeBackendScope();
    if (!title || this.mutating() || scope === undefined) return;
    this.mutating.set(true);
    this.error.set('');
    try {
      const res = await this.api.client.POST('/api/synthesis/clusters', {
        body: {
          slug,
          title,
          kind: this.clusterKind,
          groups_count: Number(this.clusterGroupsCount) || 4,
          scope,
        },
      });
      if (res.error) {
        this.error.set(extractError(res.error, 'Build cluster failed'));
        return;
      }
      this.clusterTitle = '';
      this.clusterCreateOpen.set(false);
      this.toast.show('Cluster built', 'success');
      await this.load();
      await this.openCluster(slug);
    } finally {
      this.mutating.set(false);
    }
  }

  async openCluster(ref: string, silent = false): Promise<void> {
    if (!silent) {
      this.error.set('');
      this.clusterAction.set('');
    }
    const seq = ++this.clusterLoadSeq;
    const res = await this.api.client.GET('/api/clusters/{ref}', { params: { path: { ref } } });
    if (seq !== this.clusterLoadSeq) return;
    if (res.data) {
      this.activeCluster.set(res.data as Record<string, unknown>);
      if (!silent) {
        this.renamingGroupId.set('');
        this.confirmDropGroupId.set('');
        this.mergeTargets.set({});
      }
    } else if (res.error && !silent) {
      this.error.set(extractError(res.error, 'Failed to load cluster'));
    }
  }

  startRenameCluster(cl: Record<string, unknown>): void {
    this.clusterRenameDraft = String(cl['title'] ?? '');
    this.clusterAction.set('rename');
  }

  async confirmRenameCluster(cl: Record<string, unknown>): Promise<void> {
    const nextTitle = this.clusterRenameDraft.trim();
    const ref = String(cl['slug'] || cl['id'] || '');
    if (!nextTitle || !ref || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.PATCH('/api/clusters/{ref}', {
        params: { path: { ref } },
        body: { title: nextTitle },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not rename cluster'), 'error');
        return;
      }
      this.clusterAction.set('');
      this.clusters.update((list) =>
        list.map((c) => (String(c['id']) === String(cl['id']) || String(c['slug']) === ref ? { ...c, title: nextTitle } : c)),
      );
      this.activeCluster.update((cur) => (cur && (String(cur['id']) === String(cl['id']) || String(cur['slug']) === ref) ? { ...cur, title: nextTitle } : cur));
      this.toast.show('Cluster renamed', 'success');
    } finally {
      this.mutating.set(false);
    }
  }

  async confirmDeleteCluster(cl: Record<string, unknown>): Promise<void> {
    const ref = String(cl['slug'] || cl['id'] || '');
    if (!ref || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.DELETE('/api/clusters/{ref}', {
        params: { path: { ref } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not delete cluster'), 'error');
        return;
      }
      this.clusterAction.set('');
      this.activeCluster.set(null);
      this.clusters.update((list) => list.filter((c) => String(c['id']) !== String(cl['id']) && String(c['slug']) !== ref));
      this.toast.show('Cluster deleted', 'success');
    } finally {
      this.mutating.set(false);
    }
  }

  private async runClusterEdit(
    slug: string,
    op: 'rename_group' | 'add_group' | 'merge_groups' | 'move_item' | 'drop_group',
    payload: Record<string, unknown>,
    successMsg: string,
  ): Promise<boolean> {
    const res = await this.api.client.POST('/api/clusters/{ref}/edit', {
      params: { path: { ref: slug } },
      body: { op, payload },
    });
    if (res.error) {
      this.toast.show(extractError(res.error, 'Cluster edit failed'), 'error');
      return false;
    }
    if (res.data) {
      ++this.clusterLoadSeq;
      this.activeCluster.set(res.data as Record<string, unknown>);
    }
    this.toast.show(successMsg, 'success');
    return true;
  }

  async addClusterGroup(slug: string): Promise<void> {
    const name = this.newGroupName.trim();
    if (!name) return;
    const ok = await this.runClusterEdit(slug, 'add_group', { name }, 'Group added');
    if (ok) {
      this.newGroupName = '';
      this.addGroupOpen.set(false);
    }
  }

  startRenameGroup(gid: string, currentName: string): void {
    this.renamingGroupId.set(gid);
    this.renameGroupValue = currentName;
  }

  async renameClusterGroup(slug: string, gid: string): Promise<void> {
    const name = this.renameGroupValue.trim();
    if (!name) return;
    const ok = await this.runClusterEdit(slug, 'rename_group', { group_id: gid, name }, 'Group renamed');
    if (ok) this.renamingGroupId.set('');
  }

  mergeTarget(gid: string): string {
    return this.mergeTargets()[gid] ?? '';
  }

  setMergeTarget(gid: string, target: string): void {
    this.mergeTargets.update((m) => ({ ...m, [gid]: target }));
  }

  async mergeClusterGroup(slug: string, sourceGroupId: string, targetGroupId: string): Promise<void> {
    if (!targetGroupId || sourceGroupId === targetGroupId) return;
    const ok = await this.runClusterEdit(
      slug,
      'merge_groups',
      { source_group_id: sourceGroupId, target_group_id: targetGroupId },
      'Groups merged',
    );
    if (ok) this.setMergeTarget(sourceGroupId, '');
  }

  async moveClusterItem(slug: string, itemId: string, targetGroupId: string): Promise<void> {
    if (!targetGroupId) return;
    await this.runClusterEdit(
      slug,
      'move_item',
      { item_id: itemId, target_group_id: targetGroupId },
      'Item moved',
    );
  }

  async dropClusterGroup(slug: string, gid: string): Promise<void> {
    const ok = await this.runClusterEdit(slug, 'drop_group', { group_id: gid }, 'Group dropped');
    if (ok) this.confirmDropGroupId.set('');
  }

  clusterGroups(cl: Record<string, unknown>): Record<string, unknown>[] {
    return (cl['groups'] as Record<string, unknown>[] | undefined) ?? [];
  }

  otherGroups(cl: Record<string, unknown>, gid: string): Record<string, unknown>[] {
    return this.clusterGroups(cl).filter((g) => String(g['id']) !== gid);
  }

  groupLabels(g: Record<string, unknown>): Record<string, unknown>[] {
    return (g['labels'] as Record<string, unknown>[] | undefined) ?? [];
  }

  groupItemCount(g: Record<string, unknown>): number {
    return this.groupLabels(g).reduce((acc, lb) => acc + (((lb['items'] as unknown[]) ?? []).length), 0);
  }

  labelMembers(lbl: Record<string, unknown>): Array<{
    id: string;
    kind: string;
    text: string;
    sourceSlug: string;
    page?: number;
  }> {
    const resolved = lbl['resolved_items'] as Record<string, unknown>[] | undefined;
    if (Array.isArray(resolved) && resolved.length > 0) {
      return resolved.map((r) => ({
        id: String(r['id'] ?? ''),
        kind: String(r['kind'] ?? 'item'),
        text: String(r['text'] || r['statement'] || r['id'] || ''),
        sourceSlug: String(r['source_slug'] ?? ''),
        page: typeof r['page'] === 'number' ? r['page'] : undefined,
      }));
    }
    const rawIds = (lbl['items'] as unknown[] | undefined) ?? [];
    return rawIds.map((id) => ({
      id: String(id),
      kind: 'item',
      text: this.itemStatementById(String(id)),
      sourceSlug: '',
    }));
  }

  clusterDropped(cl: Record<string, unknown>): Array<{
    id: string;
    kind: string;
    text: string;
    sourceSlug: string;
    page?: number;
  }> {
    const resolved = cl['resolved_dropped'] as Record<string, unknown>[] | undefined;
    if (Array.isArray(resolved) && resolved.length > 0) {
      return resolved.map((r) => ({
        id: String(r['id'] ?? ''),
        kind: String(r['kind'] ?? 'item'),
        text: String(r['text'] || r['statement'] || r['id'] || ''),
        sourceSlug: String(r['source_slug'] ?? ''),
        page: typeof r['page'] === 'number' ? r['page'] : undefined,
      }));
    }
    const rawIds = (cl['dropped'] as unknown[] | undefined) ?? [];
    return rawIds.map((id) => ({
      id: String(id),
      kind: 'item',
      text: this.itemStatementById(String(id)),
      sourceSlug: '',
    }));
  }

  inspectClusterMember(m: { id: string; kind: string; text: string; sourceSlug: string; page?: number }): void {
    if (m.kind === 'quote' && m.sourceSlug) {
      this.cite.openSource(m.sourceSlug, { page: m.page, quote: m.text });
    } else {
      this.cite.openItem(m.id);
    }
  }

  // --- Paper Maps ---
  resetNewMapForm(): void {
    this.editingMapId.set('');
    this.editingMapSlug.set('');
    this.editingMapTitle.set('');
    this.editingMapScope.set(null);
    this.applyCurrentScopeOnSave.set(false);
    this.mapAction.set('');
    this.mapSlug = '';
    this.mapTitle = '';
  }

  newMapSlugCollision(): string {
    if (this.editingMapId()) return '';
    const title = this.mapTitle.trim();
    const rawSlug = this.mapSlug.trim();
    if (!title && !rawSlug) return '';
    const candidate = this.slugify(rawSlug || title) || 'paper-map';
    const hit = this.maps().find((m) => String(m['slug'] ?? '').toLowerCase() === candidate.toLowerCase());
    return hit ? String(hit['slug']) : '';
  }

  mapScopeSummary(scope: Record<string, unknown> | null | undefined): string {
    if (!scope || Object.keys(scope).length === 0) return 'Whole library';
    const srcs = scope['sources'];
    if (Array.isArray(srcs) && srcs.length > 0) {
      return `${srcs.length} filtered source${srcs.length === 1 ? '' : 's'}`;
    }
    const cols = scope['collections'];
    if (Array.isArray(cols) && cols.length > 0) {
      return `Collection: ${cols.map(String).join(', ')}`;
    }
    return 'Custom filter scope';
  }

  private parseScopeObject(meta: Record<string, unknown>): Record<string, unknown> | null {
    const raw = meta['scope'];
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>;
      return Object.keys(rec).length > 0 ? rec : null;
    }
    const rawJson = meta['scope_json'];
    if (typeof rawJson === 'string' && rawJson.trim()) {
      try {
        const parsed = JSON.parse(rawJson);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // ignore invalid json
      }
    }
    return null;
  }

  previewPaperMap(): void {
    ++this.mapLoadSeq;
    this.mapAction.set('');
    const xNeg = this.mapXNeg.trim() || 'X−';
    const xPos = this.mapXPos.trim() || 'X+';
    const yNeg = this.mapYNeg.trim() || 'Y−';
    const yPos = this.mapYPos.trim() || 'Y+';
    const points = this.localProjectSources(xNeg, xPos, yNeg, yPos);
    const scope = this.hasMetaScope() ? { sources: Array.from(this.matchingSourceIds()) } : null;
    this.activeMap.set({
      id: '',
      slug: '',
      title: this.mapTitle.trim() || `${xNeg} ↔ ${xPos}`,
      isPreview: true,
      scope,
      points,
      xNeg,
      xPos,
      yNeg,
      yPos,
    });
  }

  private localProjectSources(xNeg: string, xPos: string, yNeg: string, yPos: string): MapPoint[] {
    const tokenize = (s: string) =>
      s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter((t) => t.length > 1);
    const vec = (tokens: string[]): Map<string, number> => {
      const m = new Map<string, number>();
      for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1);
      return m;
    };
    const cos = (a: Map<string, number>, b: Map<string, number>): number => {
      let dot = 0;
      let na = 0;
      let nb = 0;
      for (const [k, v] of a) {
        na += v * v;
        const bv = b.get(k);
        if (bv) dot += v * bv;
      }
      for (const v of b.values()) nb += v * v;
      return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
    };
    const pXn = vec(tokenize(xNeg));
    const pXp = vec(tokenize(xPos));
    const pYn = vec(tokenize(yNeg));
    const pYp = vec(tokenize(yPos));
    return this.matchingSources().map((s) => {
      const card = (s['card'] as Record<string, unknown> | undefined) ?? {};
      const profile = (s['profile'] as Record<string, Record<string, unknown>> | undefined) ?? {};
      const text = [
        String(s['title'] ?? ''),
        String(card['summary'] ?? ''),
        ...Object.values(profile).map((p) => String(p?.['value'] ?? '')),
      ].join(' ');
      const dv = vec(tokenize(text));
      return {
        id: String(s['id']),
        label: String(s['slug']),
        x: +(cos(dv, pXp) - cos(dv, pXn)).toFixed(4),
        y: +(cos(dv, pYp) - cos(dv, pYn)).toFixed(4),
      };
    });
  }

  async saveAndProjectMap(asNew = false): Promise<void> {
    const title = this.mapTitle.trim();
    if (!title || this.mutating()) return;
    const editingId = this.editingMapId();
    const editingSlug = this.editingMapSlug();
    const existingSlugs = new Set(this.maps().map((m) => String(m['slug'] ?? '')));

    let slug: string;
    let scope: Record<string, unknown> | null | undefined;
    if (editingId && !asNew) {
      // Bound strictly to the exact saved map being edited (U5-1), preserving its original scope unless explicitly replaced (U5-23).
      slug = editingSlug;
      scope = this.applyCurrentScopeOnSave() ? this.activeBackendScope() : this.editingMapScope();
    } else if (asNew) {
      const baseSlug = this.slugify(title) || 'paper-map';
      slug = nextUniqueSlug(baseSlug, existingSlugs);
      scope = this.activeBackendScope();
    } else {
      const candidate = this.slugify(this.mapSlug.trim() || title) || 'paper-map';
      if (existingSlugs.has(candidate)) {
        this.error.set(`A saved paper map with slug "${candidate}" already exists. Choose a different title or open that map to edit it.`);
        return;
      }
      slug = candidate;
      scope = this.activeBackendScope();
    }
    if (!slug || scope === undefined) return;

    this.mutating.set(true);
    this.error.set('');
    try {
      const res = await this.api.client.POST('/api/synthesis/paper-maps', {
        body: {
          slug,
          title,
          x_neg: this.mapXNeg.trim() || 'X−',
          x_pos: this.mapXPos.trim() || 'X+',
          y_neg: this.mapYNeg.trim() || 'Y−',
          y_pos: this.mapYPos.trim() || 'Y+',
          scope,
        },
      });
      if (res.error) {
        this.error.set(extractError(res.error, 'Save paper map failed'));
        return;
      }
      // Guard: if the user opened a different map while saving, do not clobber their current view.
      const stillSameTarget = asNew || !editingId || this.editingMapId() === editingId;
      this.toast.show(asNew ? 'Saved as a new paper map' : 'Paper map saved', 'success');
      await this.load();
      if (stillSameTarget) await this.openMap(slug);
    } finally {
      this.mutating.set(false);
    }
  }

  startRenameMap(mp: { title: string }): void {
    this.mapRenameDraft = mp.title;
    this.mapAction.set('rename');
  }

  async confirmRenameMap(mp: { id: string; slug: string }): Promise<void> {
    const nextTitle = this.mapRenameDraft.trim();
    const ref = mp.slug || mp.id;
    if (!nextTitle || !ref || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.PATCH('/api/synthesis/paper-maps/{ref}', {
        params: { path: { ref } },
        body: { title: nextTitle },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Rename paper map failed'), 'error');
        return;
      }
      this.mapAction.set('');
      this.maps.update((list) => list.map((m) => (String(m['slug']) === mp.slug || String(m['id']) === mp.id ? { ...m, title: nextTitle } : m)));
      const cur = this.activeMap();
      if (cur && (cur.slug === mp.slug || cur.id === mp.id)) {
        this.activeMap.set({ ...cur, title: nextTitle });
        this.mapTitle = nextTitle;
        this.editingMapTitle.set(nextTitle);
      }
      this.toast.show('Paper map renamed', 'success');
    } finally {
      this.mutating.set(false);
    }
  }

  async confirmDeleteMap(mp: { id: string; slug: string }): Promise<void> {
    const ref = mp.slug || mp.id;
    if (!ref || this.mutating()) return;
    this.mutating.set(true);
    try {
      const res = await this.api.client.DELETE('/api/synthesis/paper-maps/{ref}', {
        params: { path: { ref } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Delete paper map failed'), 'error');
        return;
      }
      this.mapAction.set('');
      this.activeMap.set(null);
      this.maps.update((list) => list.filter((m) => String(m['slug']) !== mp.slug && String(m['id']) !== mp.id));
      if (this.editingMapId() === mp.id || this.editingMapSlug() === mp.slug) {
        this.resetNewMapForm();
      }
      this.toast.show('Paper map deleted', 'success');
    } finally {
      this.mutating.set(false);
    }
  }

  async openMap(slug: string): Promise<void> {
    this.error.set('');
    this.mapAction.set('');
    const seq = ++this.mapLoadSeq;
    const res = await this.api.client.GET('/api/synthesis/paper-maps/{slug}/project', {
      params: { path: { slug } },
    });
    if (seq !== this.mapLoadSeq) return;
    if (res.error) {
      this.toast.show(extractError(res.error, 'Failed to load paper map'), 'error');
      return;
    }
    if (res.data) {
      const d = res.data as Record<string, unknown>;
      const meta = (d['map'] as Record<string, unknown>) ?? {};
      const axes = (meta['axes'] as Record<string, Record<string, string>>) ?? {};
      const xNeg = axes['x']?.['neg'] ?? 'X−';
      const xPos = axes['x']?.['pos'] ?? 'X+';
      const yNeg = axes['y']?.['neg'] ?? 'Y−';
      const yPos = axes['y']?.['pos'] ?? 'Y+';
      const resolvedId = String(meta['id'] ?? '');
      const resolvedSlug = String(meta['slug'] ?? slug);
      const resolvedTitle = String(meta['title'] ?? slug);
      const scope = this.parseScopeObject(meta);
      this.editingMapId.set(resolvedId);
      this.editingMapSlug.set(resolvedSlug);
      this.editingMapTitle.set(resolvedTitle);
      this.editingMapScope.set(scope);
      this.applyCurrentScopeOnSave.set(false);
      this.mapSlug = resolvedSlug;
      this.mapTitle = resolvedTitle;
      this.mapXNeg = xNeg;
      this.mapXPos = xPos;
      this.mapYNeg = yNeg;
      this.mapYPos = yPos;
      const pts = ((d['points'] as Record<string, unknown>[]) ?? []).map((p) => ({
        id: String(p['source_id']),
        label: String(p['slug']),
        x: Number(p['x'] ?? 0),
        y: Number(p['y'] ?? 0),
      }));
      this.activeMap.set({
        id: resolvedId,
        slug: resolvedSlug,
        title: resolvedTitle,
        isPreview: false,
        scope,
        points: pts,
        xNeg,
        xPos,
        yNeg,
        yPos,
      });
    }
  }

  openPaper(slug: string): void {
    if (!slug) return;
    void this.router.navigate(['/sources', slug]);
  }

  // --- Evidence Map & Overviews ---
  startMap(root: string): void {
    this.error.set('');
    this.closeClaimInspector(false);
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

  private presetLayout(preset: VizPreset): { title: string; layout: Record<string, unknown> } {
    if (preset === 'timeline') {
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

    const rqs = this.rqModeA();
    const srcs = this.matchingSources();
    const rows = srcs.map((s) => ({ id: String(s['slug']), label: String(s['slug']), summary: String(s['title'] ?? '') }));
    if (rqs.length > 0) {
      return {
        title: 'Source × RQ Coverage Matrix',
        layout: {
          kind: 'matrix',
          subtitle: 'Empty cells (—) have not been read for that question yet.',
          rows,
          cols: rqs.map((r) => ({ id: r.id, label: this.truncate(r.statement || r.id, 42), summary: this.itemStatementById(r.id) })),
          cells: srcs.flatMap((s) =>
            rqs.flatMap((r) => {
              const coverage = this.rqPaperCoverage(r, String(s['id']));
              if (coverage === 'not_read') return [];
              return [{
                row: String(s['slug']),
                col: r.id,
                value: coverage === 'addressed' ? 1 : 0,
                display: coverage.replace('_', ' '),
              }];
            }),
          ),
        },
      };
    }
    const fields = ['population', 'intervention', 'outcome', 'design'];
    return {
      title: 'Source × Profile Completeness Matrix',
      layout: {
        kind: 'matrix',
        rows,
        cols: fields.map((f) => ({ id: f, label: f })),
        cells: srcs.flatMap((s) => {
          const prof = (s['profile'] as Record<string, Record<string, unknown>> | undefined) ?? {};
          return fields
            .filter((f) => prof[f]?.['value'])
            .map((f) => ({ row: String(s['slug']), col: f, value: 1, display: 'recorded', summary: String(prof[f]['value']) }));
        }),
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

  // --- Shared Helpers ---
  async launchJob(cmd: 'propose' | 'verify', text: string, successMsg: string): Promise<boolean> {
    const res = await this.api.client.POST('/api/jobs', { body: { cmd, text } });
    if (res.error) {
      this.toast.show(extractError(res.error, 'Failed to start job'), 'error');
      return false;
    }
    this.toast.show(successMsg, 'success');
    return true;
  }

  sourceSlug(sourceId: string): string {
    if (!sourceId) return '';
    const s = this.sources().find((x) => String(x['id']) === sourceId || String(x['slug']) === sourceId);
    return s ? String(s['slug']) : sourceId;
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
    return this.items().filter((it) => {
      if (String(it['id']) === excludeId || Boolean(it['retracted'])) return false;
      if (onlyQuestions && String(it['kind']) !== 'question') return false;
      if (!q) return true;
      const srcSlug = it['source_id'] ? this.sourceSlug(String(it['source_id'])) : '';
      const hay = `${it['statement'] ?? ''} ${kindLabel(it)} ${srcSlug} ${it['id'] ?? ''}`;
      return matchesSearchTokens(hay, q);
    });
  }

  itemStatementById(itemId: string): string {
    const it = this.items().find((x) => String(x['id']) === itemId);
    return it ? String(it['statement']) : itemId;
  }

  formatQuestionType(t: string): string {
    return t.replace(/_/g, ' ') || 'question';
  }

  truncate(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  }
}

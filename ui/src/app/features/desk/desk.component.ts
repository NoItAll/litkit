import { Component, computed, effect, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { EventsService, watchEventsJobEvents, watchEventsTables } from '../../core/events.service';
import { WordSegment } from '../../core/text-diff';
import { type NoteTodoItem, formatDeadlineBadge, localTodayIso, toggleNoteTodo } from '../../core/todo-block';
import { ToastService } from '../../core/toast.service';
import { capitalize, type CustomClaimType, extractError, kindLabel, shortModelName, truncateText } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { AgentPromptsCardComponent } from '../../shared/agent-prompts-card.component';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { CollapsibleCardComponent } from '../../shared/collapsible-card.component';
import { FilterPillsComponent, type FilterPillOption } from '../../shared/filter-pills.component';
import { JobsListComponent, formatJobLiveEvent } from '../../shared/jobs-list.component';
import {
  DeskProposalsCardComponent,
  type DiffEntry,
  PROPOSAL_CATEGORIES,
  PROPOSAL_CATEGORY_LABELS,
  type ProposalCategoryKey,
  blockWordDiff,
  dropButtonLabel,
  dropImpactSummary,
  fieldLabel,
  inclusionVerb,
  proposalBadge,
  proposalCategory,
  proposalColRemovals,
  proposalColSuggestions,
  proposalCurrentCols,
  proposalDiffs,
  proposalDisplay,
  proposalLabel,
  proposalSourceMeta,
} from './desk-proposals-card.component';

export type { ProposalCategoryKey };

export interface QueueCollection {
  id: string;
  name: string;
  path: string;
}

const CLAIM_KIND_ORDER = [
  'finding',
  'cited',
  'synthesized',
  'model:explanation',
  'model:process',
  'model',
] as const;

const RECENT_EXTRA_KINDS = [
  'aims',
  'passages',
  'profiles',
  'rq_coverage',
] as const;

export function claimKindKeyLabel(
  key: string,
  customTypes: ReadonlyArray<CustomClaimType> = [],
): string {
  if (key === 'finding') return 'Finding';
  if (key === 'cited') return 'Cited claim';
  if (key === 'synthesized') return 'Synthesis';
  if (key === 'model:explanation') return 'Explanation';
  if (key === 'model:process') return 'Process';
  if (key === 'model') return 'Explanation or process';
  if (key.startsWith('custom:')) {
    const slug = key.slice(7);
    const raw = kindLabel({ claim_type: slug }, customTypes);
    return capitalize(raw || slug);
  }
  return capitalize(kindLabel({ kind: key }, customTypes) || key);
}

function formatClaimKindCount(
  key: string,
  count: number,
  customTypes: ReadonlyArray<CustomClaimType> = [],
): string {
  const plural = count !== 1;
  switch (key) {
    case 'finding': return `${count} ${plural ? 'findings' : 'finding'}`;
    case 'cited': return `${count} ${plural ? 'cited claims' : 'cited claim'}`;
    case 'synthesized': return `${count} ${plural ? 'syntheses' : 'synthesis'}`;
    case 'model:explanation': return `${count} ${plural ? 'explanations' : 'explanation'}`;
    case 'model:process': return `${count} ${plural ? 'processes' : 'process'}`;
    case 'model': return `${count} ${plural ? 'explanations or processes' : 'explanation or process'}`;
    default: {
      if (key.startsWith('custom:')) {
        const slug = key.slice(7);
        const lbl = kindLabel({ claim_type: slug }, customTypes) || slug;
        return `${count} ${lbl}`;
      }
      const lbl = kindLabel({ kind: key }, customTypes) || key;
      return `${count} ${lbl}`;
    }
  }
}

function sortClaimKindKeys(keys: Iterable<string>): string[] {
  const order = new Map<string, number>(CLAIM_KIND_ORDER.map((k, idx) => [k, idx]));
  return Array.from(new Set(keys)).sort((a, b) => {
    const ia = order.get(a);
    const ib = order.get(b);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return a.localeCompare(b);
  });
}

function extractKindCounts(row: Record<string, unknown>): Record<string, number> {
  const raw = row['kind_counts'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = Number(v ?? 0);
    if (k && Number.isFinite(n) && n > 0) out[k] = n;
  }
  return out;
}

function extractItemIdsByKind(row: Record<string, unknown>): Record<string, string[]> {
  const raw = row['item_ids_by_kind'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !Array.isArray(v)) continue;
    const ids = v.map((x) => String(x ?? '').trim()).filter(Boolean);
    if (ids.length > 0) out[k] = ids;
  }
  return out;
}

function extractCollectionIds(row: Record<string, unknown>): string[] {
  const raw = row['collection_ids'];
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => String(x ?? '').trim()).filter(Boolean);
}

export type DeskSectionKey =
  | 'todos'
  | 'claims'
  | 'proposals'
  | 'coding'
  | 'comparisons'
  | 'syntheses'
  | 'recent'
  | 'jobs';

const DESK_COLLAPSED_STORAGE_KEY = 'litkit-desk-collapsed';
const VALID_DESK_SECTION_KEYS = new Set<string>([
  'todos',
  'claims',
  'proposals',
  'coding',
  'comparisons',
  'syntheses',
  'recent',
  'jobs',
]);

function readDeskCollapsed(): Set<DeskSectionKey> {
  try {
    const raw = localStorage.getItem(DESK_COLLAPSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const out = new Set<DeskSectionKey>();
    for (const entry of parsed) {
      if (typeof entry === 'string' && VALID_DESK_SECTION_KEYS.has(entry)) {
        out.add(entry as DeskSectionKey);
      }
    }
    return out;
  } catch {
    return new Set();
  }
}

function writeDeskCollapsed(keys: Set<DeskSectionKey>): void {
  try {
    localStorage.setItem(DESK_COLLAPSED_STORAGE_KEY, JSON.stringify(Array.from(keys)));
  } catch {
    // Ignore storage errors
  }
}

const DESK_SSE_TABLES = new Set([
  'proposals',
  'dismissals',
  'sources',
  'source_blocks',
  'source_profile_fields',
  'source_types',
  'source_paper_rqs',
  'source_rq_coverage',
  'item_relations',
  'item_objections',
  'notes',
  'reviews',
  'review_inclusions',
  'source_summaries',
  'items',
  'item_quotes',
  'quotes',
  'collections',
  'source_collections',
  'codebooks',
  'code_nodes',
  'code_assignments',
  'clusters',
  'compare_rows',
  'compare_columns',
  'compare_cells',
  'compare_evidence',
]);

@Component({
  selector: 'lk-desk',
  standalone: true,
  imports: [
    RouterLink,
    CheckBadgeComponent,
    AgentPromptsCardComponent,
    CollapsibleCardComponent,
    FilterPillsComponent,
    JobsListComponent,
    DeskProposalsCardComponent,
  ],
  template: `
    <div class="page-wrap">
      <header class="page-head row between">
        <div>
          <h1>Desk</h1>
          <p class="subtitle muted">{{ summarySubtitle() }}</p>
        </div>
        <div class="row">
          @if (visibleCollapsibleKeys().length >= 2) {
            <button type="button" class="ghost sm" (click)="toggleAllSections()">
              {{ allSectionsCollapsed() ? 'Expand all' : 'Collapse all' }}
            </button>
          }
          <a routerLink="/sources" class="btn primary">+ Add Source</a>
        </div>
      </header>

      <lk-agent-prompts-card
        [permissions]="researchPermissions()"
        [questions]="researchQuestions()"
      />

      @if (loadError() || proposalsError()) {
        <div class="alert row between" role="alert">
          <span>{{ loadError() || proposalsError() }}</span>
          <button type="button" class="sm" (click)="loadWorkspaceData()">Try again</button>
        </div>
      }

      @if (!loaded() && !loadError() && !proposalsError()) {
        <div class="empty">Loading…</div>
      } @else if (loaded() && !loadError() && !proposalsError() && sources().length === 0) {
        <section class="card onboarding-card" aria-label="Getting started">
          <h2>Get started with your library</h2>
          <p class="muted section-hint">
            Follow these four steps to build a grounded literature workspace.
            @if (!ws.online()) {
              <span class="offline-hint"> Agent is offline — you can add sources and write notes now, then start the agent when ready to extract.</span>
            }
          </p>
          <ol class="onboarding-steps">
            <li class="onboarding-step row between">
              <div>
                <strong>1. Add papers</strong>
                <div class="muted step-desc">Upload PDFs or interview transcripts into your library.</div>
              </div>
              <a routerLink="/sources" class="btn primary sm">Sources</a>
            </li>
            <li class="onboarding-step row between">
              <div>
                <strong>2. Extract claims</strong>
                <div class="muted step-desc">Open a source and click Extract to pull grounded findings and verbatim quotes.</div>
              </div>
              <a routerLink="/sources" class="btn sm">Open Sources</a>
            </li>
            <li class="onboarding-step row between">
              <div>
                <strong>3. Check &amp; verify</strong>
                <div class="muted step-desc">Review extracted claims side-by-side against their exact passages.</div>
              </div>
              <a routerLink="/knowledge" class="btn sm">Claims</a>
            </li>
            <li class="onboarding-step row between">
              <div>
                <strong>4. Synthesize &amp; export</strong>
                <div class="muted step-desc">Write linked notes, run literature reviews, and export portable Markdown.</div>
              </div>
              <a routerLink="/notes" class="btn sm">Notes</a>
            </li>
          </ol>
        </section>
      } @else if (loaded() && !loadError() && !proposalsError() && upcomingTodos().length + checkGroups().length + proposals().length + codingChecks().length + comparisonChecks().length + recent().length + recentSyntheses().length === 0) {
        <div class="empty">
          Nothing is waiting for you. Open a paper in <a routerLink="/sources" class="prop-link">Sources</a> and click <strong>Extract…</strong> to have it read.
        </div>
      }

      @if (queueCollections().length > 0) {
        <div class="desk-col-bar">
          <lk-filter-pills
            label="Collections:"
            ariaLabel="Filter Desk checks by collection"
            [options]="collectionFilterOptions()"
            [active]="collectionFilter()"
            (activeChange)="collectionFilter.set($event)"
          />
        </div>
      }

      @if (upcomingTodos().length > 0) {
      <lk-collapsible-card
        heading="Upcoming deadlines"
        ariaLabel="Upcoming deadlines"
        [badge]="upcomingTodos().length"
        [collapsed]="isSectionCollapsed('todos')"
        (collapsedChange)="setSectionCollapsed('todos', $event)"
      >
        <p class="muted section-hint">
          Open note TODOs overdue or due within the next {{ upcomingTodoDays() }} {{ upcomingTodoDays() === 1 ? 'day' : 'days' }} (configurable in Settings).
        </p>
        @for (t of upcomingTodos(); track t.note_slug + ':' + t.line_no) {
          @let badge = todoDeadlineBadge(t);
          <div class="row between check-row todo-desk-row">
            <label class="todo-desk-main minw0">
              <input
                type="checkbox"
                class="todo-desk-cb"
                [checked]="t.done"
                [disabled]="togglingTodoKey() === t.note_slug + ':' + t.line_no"
                [attr.aria-label]="'Complete TODO: ' + t.text"
                (change)="toggleDeskTodo(t, $any($event.target).checked, $any($event.target))"
              />
              <span class="todo-desk-text">{{ t.text }}</span>
            </label>
            <div class="row nowrap">
              @if (badge) {
                <span class="todo-desk-due" [attr.data-tone]="badge.tone">{{ badge.label }}</span>
              }
              <a class="btn ghost sm" [routerLink]="['/notes', t.note_slug]">{{ t.note_title }}</a>
            </div>
          </div>
        }
      </lk-collapsible-card>
      }

      @if (collectionFilteredCheckGroups().length > 0) {
      <lk-collapsible-card
        heading="Claims to check"
        ariaLabel="Your work rests on this"
        [badge]="filteredClaimsToCheckCount()"
        [collapsed]="isSectionCollapsed('claims')"
        (collapsedChange)="setSectionCollapsed('claims', $event)"
      >
        <p class="muted section-hint">Your changed claims, open verification objections, and claims your syntheses, reviews, or notes depend on.</p>
        @if (claimsKindOptions().length >= 3) {
          <div class="desk-filter-bar">
            <lk-filter-pills
              label="Kind:"
              ariaLabel="Filter claims to check by kind"
              [options]="claimsKindOptions()"
              [active]="claimsKindFilter()"
              (activeChange)="claimsKindFilter.set($event)"
            />
          </div>
        }
        @for (g of filteredCheckGroups(); track String(g['kind']) + g['ref']) {
          @let checkIds = filteredGroupIds(g);
          <div class="row between check-row">
            <div class="minw0">
              @switch (g['kind']) {
                @case ('changed') { <strong>Your own claims with a new objection or change</strong> }
                @case ('objections') { <strong>AI claims with open verification objections</strong> }
                @case ('review') { Review <a class="prop-link" [routerLink]="['/reviews', g['ref']]">{{ g['title'] }}</a> }
                @case ('note') { Note <a class="prop-link" [routerLink]="['/notes', g['ref']]">{{ g['title'] }}</a> }
                @default { {{ synthesisKindLabel(g) }} <button type="button" class="link-btn" (click)="citeModal.openItem(String(g['ref']))">{{ g['title'] }}</button> }
              }
              <div class="muted check-why">
                {{ groupWhy(g) }}@if (groupKindSummary(g)) {@if (groupWhy(g)) { · }{{ groupKindSummary(g) }}}
              </div>
              @if (collectionLabels(g).length > 0) {
                <div class="row check-cols">
                  @for (col of collectionLabels(g); track col) {
                    <span class="chip muted col-chip">{{ col }}</span>
                  }
                </div>
              }
            </div>
            <button type="button" class="primary sm" (click)="check.open(checkIds, groupCheckTitle(g))">Check {{ checkIds.length }}</button>
          </div>
        }
      </lk-collapsible-card>
      }

      @if (proposals().length > 0) {
        <lk-desk-proposals-card
          [proposals]="proposals()"
          [proposalFilter]="proposalFilter()"
          [proposalCategories]="proposalCategories()"
          [filteredProposals]="filteredProposals()"
          [filteredSafeApproveProposals]="filteredSafeApproveProposals()"
          [bulkApproveLabel]="bulkApproveLabel()"
          [bulkDismissLabel]="bulkDismissLabel()"
          [proposalBusy]="proposalBusy()"
          [confirmDropId]="confirmDropId()"
          [colProposalUnchecked]="colProposalUnchecked()"
          [collapsed]="isSectionCollapsed('proposals')"
          (collapsedChange)="setSectionCollapsed('proposals', $event)"
          (filterChange)="proposalFilter.set($event)"
          (confirmDropChange)="confirmDropId.set($event)"
          (toggleCol)="toggleColSuggestion($event.proposal, $event.colName, $event.checked)"
          (accept)="acceptProposal($event)"
          (dismiss)="dismissProposal($event)"
          (approveAllSafe)="approveAllSafeProposals()"
          (dismissAll)="dismissAllProposals()"
        />
      }

      @if (filteredCodingChecks().length > 0) {
      <lk-collapsible-card
        heading="Coding to check"
        ariaLabel="Coding to check"
        [badge]="filteredCodingPendingTotal()"
        [collapsed]="isSectionCollapsed('coding')"
        (collapsedChange)="setSectionCollapsed('coding', $event)"
      >
        <p class="muted section-hint">AI-proposed codes and coded passages in your codebooks awaiting your approval.</p>
        @for (cb of filteredCodingChecks(); track String(cb['id'] || cb['slug'])) {
          <div class="row between check-row">
            <div class="minw0">
              <a class="prop-link" [routerLink]="['/coding', String(cb['slug'])]">{{ cb['title'] || cb['slug'] }}</a>
              @if (codingCheckSummary(cb); as summary) {
                <div class="muted check-why">{{ summary }}</div>
              }
              @if (collectionLabels(cb).length > 0) {
                <div class="row check-cols">
                  @for (col of collectionLabels(cb); track col) {
                    <span class="chip muted col-chip">{{ col }}</span>
                  }
                </div>
              }
            </div>
            <a class="btn primary sm" [routerLink]="['/coding', String(cb['slug'])]">Review</a>
          </div>
        }
      </lk-collapsible-card>
      }

      @if (filteredComparisonChecks().length > 0) {
      <lk-collapsible-card
        heading="Comparisons to check"
        ariaLabel="Comparisons to check"
        [badge]="filteredComparisonPendingTotal()"
        [collapsed]="isSectionCollapsed('comparisons')"
        (collapsedChange)="setSectionCollapsed('comparisons', $event)"
      >
        <p class="muted section-hint">Unchecked AI comparison cells or checked cells whose backing evidence changed.</p>
        @for (c of filteredComparisonChecks(); track String(c['rq_id'])) {
          <div class="row between check-row">
            <div class="minw0">
              <a
                class="prop-link"
                [routerLink]="['/knowledge', 'claims']"
                [queryParams]="{ compare: String(c['rq_id']), kind: 'question' }"
              >{{ c['question'] || c['rq_id'] }}</a>
              @if (comparisonCheckSummary(c); as summary) {
                <div class="muted check-why">{{ summary }}</div>
              }
              @if (collectionLabels(c).length > 0) {
                <div class="row check-cols">
                  @for (col of collectionLabels(c); track col) {
                    <span class="chip muted col-chip">{{ col }}</span>
                  }
                </div>
              }
            </div>
            <a
              class="btn primary sm"
              [routerLink]="['/knowledge', 'claims']"
              [queryParams]="{ compare: String(c['rq_id']), kind: 'question' }"
            >Review</a>
          </div>
        }
      </lk-collapsible-card>
      }

      @if (collectionFilteredSyntheses().length > 0) {
      <lk-collapsible-card
        heading="New from synthesis"
        ariaLabel="New from synthesis"
        [badge]="collectionFilter() === 'all' && synthesisKindFilter() === 'all' ? recentSynthesesTotal() : filteredRecentSyntheses().length"
        [collapsed]="isSectionCollapsed('syntheses')"
        (collapsedChange)="setSectionCollapsed('syntheses', $event)"
      >
        @if (filteredRecentSynthesisIds().length > 0) {
          <button
            card-actions
            type="button"
            class="primary sm"
            (click)="check.open(filteredRecentSynthesisIds(), 'New syntheses')"
          >
            Check {{ filteredRecentSynthesisIds().length }}
          </button>
        }
        <p class="muted section-hint">Unchecked AI-generated syntheses and conceptual models not yet linked to another review or note.</p>
        @if (synthesisKindOptions().length >= 3) {
          <div class="desk-filter-bar">
            <lk-filter-pills
              label="Kind:"
              ariaLabel="Filter new syntheses by kind"
              [options]="synthesisKindOptions()"
              [active]="synthesisKindFilter()"
              (activeChange)="synthesisKindFilter.set($event)"
            />
          </div>
        }
        @for (s of filteredRecentSyntheses(); track String(s['id'])) {
          <div class="row between check-row">
            <div class="minw0 synth-row-main">
              <div class="row synth-row-head">
                <span class="chip">{{ synthesisKindLabel(s) }}</span>
                <lk-check-badge
                  [state]="String(s['effective_check_state'] || s['check_state'] || 'unchecked')"
                  [retracted]="Boolean(s['retracted'])"
                />
                <button
                  type="button"
                  class="link-btn synth-stmt"
                  (click)="citeModal.openItem(String(s['id']))"
                >
                  {{ s['statement'] }}
                </button>
              </div>
              @if (synthesisSupportText(s); as sup) {
                <div class="muted check-why">{{ sup }}</div>
              }
              @if (collectionLabels(s).length > 0) {
                <div class="row check-cols">
                  @for (col of collectionLabels(s); track col) {
                    <span class="chip muted col-chip">{{ col }}</span>
                  }
                </div>
              }
            </div>
            <button type="button" class="ghost sm" (click)="check.open([String(s['id'])], synthesisKindLabel(s))">Check</button>
          </div>
        }
        @if (recentSynthesesTotal() > recentSyntheses().length) {
          <div class="row between check-row synth-overflow">
            <span class="muted">
              @if (collectionFilter() === 'all' && synthesisKindFilter() === 'all') {
                Showing {{ recentSyntheses().length }} of {{ recentSynthesesTotal() }} {{ recentSynthesesOverflowLabel() }}
              } @else {
                Showing {{ filteredRecentSyntheses().length }} matching from the latest {{ recentSyntheses().length }} of {{ recentSynthesesTotal() }} {{ recentSynthesesOverflowLabel() }}
              }
            </span>
            <a
              class="btn ghost sm"
              [routerLink]="['/knowledge', 'claims']"
              [queryParams]="recentSynthesesOverflowQuery()"
            >
              View all in Knowledge →
            </a>
          </div>
        }
      </lk-collapsible-card>
      }

      @if (collectionFilteredRecent().length > 0) {
      <lk-collapsible-card
        heading="Recently extracted by AI"
        ariaLabel="Recently extracted by AI"
        [badge]="collectionFilter() === 'all' && recentKindFilter() === 'all' ? effectiveRecentTotal() : filteredRecent().length"
        [collapsed]="isSectionCollapsed('recent')"
        (collapsedChange)="setSectionCollapsed('recent', $event)"
      >
        <button
          card-actions
          type="button"
          class="ghost sm"
          title="Open 5 random unchecked AI claims to spot-check manually (no LLM call; automated /verify spot-checks use the Primary LLM)"
          (click)="checkSample()"
        >
          Check five at random
        </button>
        <p class="muted section-hint">Sources recently processed by AI with unapproved claims, aims, passages, profiles, or RQ links not yet used in a review, synthesis, or note.</p>
        @if (recentKindOptions().length >= 3) {
          <div class="desk-filter-bar">
            <lk-filter-pills
              label="Extracted:"
              ariaLabel="Filter recently extracted sources by kind"
              [options]="recentKindOptions()"
              [active]="recentKindFilter()"
              (activeChange)="recentKindFilter.set($event)"
            />
          </div>
        }
        @for (r of filteredRecent(); track String(r['slug'])) {
          @let itemIds = filteredRecentItemIds(r);
          <div class="row between check-row">
            <div class="minw0">
              @if (hasRecentClaims(r)) {
                <a
                  class="prop-link"
                  [routerLink]="['/knowledge', 'claims']"
                  [queryParams]="{ check: 'unchecked', q: String(r['slug']) }"
                >{{ r['title'] }}</a>
              } @else {
                <a
                  class="prop-link"
                  [routerLink]="['/sources', String(r['slug'])]"
                >{{ r['title'] }}</a>
              }
              @if (collectionLabels(r).length > 0) {
                <div class="row check-cols">
                  @for (col of collectionLabels(r); track col) {
                    <span class="chip muted col-chip">{{ col }}</span>
                  }
                </div>
              }
            </div>
            <div class="row nowrap">
              <span class="muted nowrap">{{ readingCounts(r) }}</span>
              @if (itemIds.length > 0) {
                <button
                  type="button"
                  class="primary sm"
                  (click)="check.open(itemIds, String(r['title'] || r['slug']))"
                >
                  Check {{ itemIds.length }}
                </button>
              }
              <a class="btn ghost sm" [routerLink]="['/sources', r['slug']]">Source</a>
            </div>
          </div>
        }
        @if (recentTotal() > recent().length) {
          <div class="row between check-row synth-overflow">
            <span class="muted">
              @if (collectionFilter() === 'all' && recentKindFilter() === 'all') {
                Showing {{ recent().length }} of {{ recentTotal() }} sources
              } @else {
                Showing {{ filteredRecent().length }} matching from the latest {{ recent().length }} of {{ recentTotal() }} sources
              }
            </span>
            <a class="btn ghost sm" routerLink="/sources">View all in Sources →</a>
          </div>
        }
      </lk-collapsible-card>
      }

      <lk-collapsible-card
        heading="Active & Recent Jobs"
        ariaLabel="Jobs"
        [badge]="jobsBadge()"
        [collapsed]="isSectionCollapsed('jobs')"
        (collapsedChange)="setSectionCollapsed('jobs', $event)"
      >
        <div class="jobs-preview">
          <lk-jobs-list
            [jobs]="previewJobs()"
            [liveMap]="jobLiveMap()"
            (changed)="onJobsChanged()"
          />
        </div>
      </lk-collapsible-card>
    </div>
  `,
  styles: [`
    .page-head { margin-bottom: 1.25rem; gap: 0.6rem 1rem; }
    .page-head > div:first-child { flex: 1 1 260px; min-width: 0; }
    .page-head > .row { flex-shrink: 0; margin-left: auto; }
    .page-head h1 { margin-bottom: 0.2rem; }
    .subtitle { margin: 0; font-size: 0.9rem; }

    .alert.between { flex-wrap: nowrap; gap: 0.75rem; }
    .alert.between > span { flex: 1 1 0; min-width: 0; }
    .alert.between > button { flex-shrink: 0; }
    .prop-link { color: var(--text); text-decoration: none; }
    .prop-link:hover { color: var(--accent); text-decoration: underline; }

    lk-collapsible-card,
    lk-desk-proposals-card { display: block; }
    .card + .card,
    .card + lk-collapsible-card,
    .card + lk-desk-proposals-card,
    lk-collapsible-card + .card,
    lk-collapsible-card + lk-collapsible-card,
    lk-collapsible-card + lk-desk-proposals-card,
    lk-desk-proposals-card + .card,
    lk-desk-proposals-card + lk-collapsible-card,
    .empty + lk-collapsible-card { margin-top: 1rem; }
    .card h2 { margin: 0 0 0.6rem; }
    .section-hint { margin: -0.25rem 0 0.75rem; font-size: 0.85rem; }
    .offline-hint { font-weight: 500; }
    .onboarding-steps { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; }
    .onboarding-step { padding: 0.65rem 0; border-top: 1px solid var(--border); gap: 1rem; flex-wrap: nowrap; }
    .onboarding-step > div { flex: 1 1 0; min-width: 0; }
    .onboarding-step > .btn { flex-shrink: 0; }
    .onboarding-step:first-child { border-top: 0; padding-top: 0.15rem; }
    .step-desc { font-size: 0.84rem; margin-top: 0.12rem; }
    .desk-col-bar {
      margin-top: 1rem;
      padding: 0.6rem 0.85rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
    }
    .desk-col-bar + lk-collapsible-card,
    .desk-col-bar + lk-desk-proposals-card { margin-top: 1rem; }
    .desk-filter-bar { margin: -0.2rem 0 0.75rem; }
    .check-cols { margin-top: 0.25rem; gap: 0.3rem; flex-wrap: wrap; }
    .col-chip { font-size: 0.74rem; padding: 0.06rem 0.45rem; }
    .check-row { padding: 0.55rem 0; border-top: 1px solid var(--border); gap: 0.75rem 1rem; flex-wrap: nowrap; align-items: center; }
    .check-row > .minw0 { flex: 1 1 0; min-width: 0; overflow-wrap: break-word; }
    .check-row > :last-child { flex: 0 0 auto; flex-wrap: nowrap; margin-left: auto; }
    .check-why { font-size: 0.84rem; }
    .synth-row-main { display: flex; flex-direction: column; gap: 0.22rem; }
    .synth-row-head { align-items: baseline; gap: 0.45rem; flex-wrap: wrap; }
    .synth-stmt { text-align: left; font-weight: 500; overflow-wrap: break-word; }
    .minw0 { min-width: 0; }
    .todo-desk-main { display: flex; align-items: center; gap: 0.5rem; cursor: pointer; }
    .todo-desk-cb { margin: 0; accent-color: var(--accent); cursor: pointer; flex: 0 0 auto; }
    .todo-desk-text { overflow-wrap: break-word; }
    .todo-desk-due {
      font-size: 0.74rem;
      padding: 0.08rem 0.45rem;
      border-radius: 999px;
      white-space: nowrap;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--muted);
    }
    .todo-desk-due[data-tone='overdue'] { background: var(--danger-bg); color: var(--danger-fg); border-color: transparent; font-weight: 600; }
    .todo-desk-due[data-tone='soon'] { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; font-weight: 550; }

    @media (max-width: 640px) {
      .check-row,
      .onboarding-step { flex-wrap: wrap; }
      .check-row > .minw0,
      .onboarding-step > div { flex: 1 1 100%; }
    }
  `],
})
export class DeskComponent {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  readonly citeModal = inject(CiteModalService);
  readonly ws = inject(WorkspaceStateService);
  readonly check = inject(CheckService);
  readonly String = String;
  readonly Boolean = Boolean;
  readonly shortModel = shortModelName;

  readonly proposals = signal<Record<string, unknown>[]>([]);
  readonly proposalFilter = signal<string>('all');
  readonly queueCollections = signal<QueueCollection[]>([]);
  readonly collectionFilter = signal<string>('all');
  readonly claimsKindFilter = signal<string>('all');
  readonly synthesisKindFilter = signal<string>('all');
  readonly recentKindFilter = signal<string>('all');
  readonly collapsedSections = signal<Set<DeskSectionKey>>(readDeskCollapsed());
  readonly upcomingTodos = signal<NoteTodoItem[]>([]);
  readonly upcomingTodoDays = signal(4);
  readonly togglingTodoKey = signal('');
  readonly checkGroups = signal<Record<string, unknown>[]>([]);
  readonly toCheckCount = signal<number | null>(null);
  readonly codingChecks = signal<Record<string, unknown>[]>([]);
  readonly comparisonChecks = signal<Record<string, unknown>[]>([]);
  readonly recent = signal<Record<string, unknown>[]>([]);
  readonly recentTotal = signal(0);
  readonly recentSyntheses = signal<Record<string, unknown>[]>([]);
  readonly recentSynthesesTotal = signal(0);
  readonly effectiveRecentTotal = computed(() => Math.max(this.recentTotal(), this.recent().length));
  readonly collectionPathById = computed(() => new Map(this.queueCollections().map((c) => [c.id, c.path || c.name])));
  readonly collectionFilterOptions = computed<FilterPillOption[]>(() => {
    const cols = this.queueCollections();
    if (cols.length === 0) return [];
    const rows: Record<string, unknown>[] = [
      ...this.checkGroups(),
      ...this.recentSyntheses(),
      ...this.recent(),
      ...this.codingChecks(),
      ...this.comparisonChecks(),
    ];
    const counts = new Map<string, number>();
    let unassigned = 0;
    for (const r of rows) {
      const ids = extractCollectionIds(r);
      if (ids.length === 0) {
        unassigned += 1;
      } else {
        for (const id of new Set(ids)) {
          counts.set(id, (counts.get(id) ?? 0) + 1);
        }
      }
    }
    const opts: FilterPillOption[] = [
      { key: 'all', label: 'All collections', count: rows.length },
      ...cols.map((c) => ({
        key: c.id,
        label: c.path || c.name,
        count: counts.get(c.id) ?? 0,
      })),
    ];
    if (unassigned > 0) {
      opts.push({ key: '__unassigned__', label: 'Unassigned', count: unassigned });
    }
    return opts;
  });
  readonly collectionFilteredCheckGroups = computed(() =>
    this.checkGroups().filter((g) => this.matchesCollectionFilter(g['collection_ids'])),
  );
  readonly claimsKindOptions = computed<FilterPillOption[]>(() => {
    const groups = this.collectionFilteredCheckGroups();
    if (groups.length === 0) return [];
    const idsByKind = new Map<string, Set<string>>();
    const fallbackTotals = new Map<string, number>();
    const allIds = new Set<string>();
    let fallbackGrand = 0;
    let hasPerKindIds = false;
    for (const g of groups) {
      for (const id of this.groupIds(g)) {
        if (id) allIds.add(id);
      }
      const byKind = extractItemIdsByKind(g);
      const byKindEntries = Object.entries(byKind);
      if (byKindEntries.length > 0) {
        hasPerKindIds = true;
        for (const [k, list] of byKindEntries) {
          let set = idsByKind.get(k);
          if (!set) {
            set = new Set<string>();
            idsByKind.set(k, set);
          }
          for (const id of list) set.add(id);
        }
      } else {
        for (const [k, n] of Object.entries(extractKindCounts(g))) {
          fallbackTotals.set(k, (fallbackTotals.get(k) ?? 0) + n);
          fallbackGrand += n;
        }
      }
    }
    const counts = new Map<string, number>();
    if (hasPerKindIds) {
      for (const [k, set] of idsByKind.entries()) counts.set(k, set.size);
    }
    for (const [k, n] of fallbackTotals.entries()) {
      counts.set(k, (counts.get(k) ?? 0) + n);
    }
    const keys = sortClaimKindKeys(counts.keys());
    if (keys.length === 0) return [];
    const grandTotal = allIds.size > 0 ? allIds.size : fallbackGrand;
    const customTypes = this.ws.customClaimTypes();
    return [
      { key: 'all', label: 'All', count: grandTotal },
      ...keys.map((k) => ({
        key: k,
        label: claimKindKeyLabel(k, customTypes),
        count: counts.get(k) ?? 0,
      })),
    ];
  });
  readonly filteredCheckGroups = computed(() => {
    const byCol = this.collectionFilteredCheckGroups();
    const kind = this.claimsKindFilter();
    if (kind === 'all') return byCol;
    return byCol.filter((g) => {
      const byKind = extractItemIdsByKind(g);
      if (Object.keys(byKind).length > 0) return (byKind[kind]?.length ?? 0) > 0;
      return (extractKindCounts(g)[kind] ?? 0) > 0;
    });
  });
  readonly claimsToCheckCount = computed(() => {
    const fromQueue = this.toCheckCount();
    if (fromQueue !== null && fromQueue > 0) return fromQueue;
    const ids = new Set<string>();
    for (const g of this.checkGroups()) {
      for (const id of this.groupIds(g)) {
        if (id) ids.add(id);
      }
    }
    if (ids.size > 0) return ids.size;
    return fromQueue ?? 0;
  });
  readonly filteredClaimsToCheckCount = computed(() => {
    if (this.collectionFilter() === 'all' && this.claimsKindFilter() === 'all') {
      return this.claimsToCheckCount();
    }
    const ids = new Set<string>();
    for (const g of this.filteredCheckGroups()) {
      for (const id of this.filteredGroupIds(g)) {
        if (id) ids.add(id);
      }
    }
    return ids.size;
  });
  readonly codingPendingTotal = computed(() =>
    this.codingChecks().reduce(
      (sum, cb) => sum + Number(cb['pending_codes'] ?? 0) + Number(cb['pending_assignments'] ?? 0),
      0,
    ),
  );
  readonly filteredCodingChecks = computed(() =>
    this.codingChecks().filter((cb) => this.matchesCollectionFilter(cb['collection_ids'])),
  );
  readonly filteredCodingPendingTotal = computed(() =>
    this.filteredCodingChecks().reduce(
      (sum, cb) => sum + Number(cb['pending_codes'] ?? 0) + Number(cb['pending_assignments'] ?? 0),
      0,
    ),
  );
  readonly comparisonPendingTotal = computed(() =>
    this.comparisonChecks().reduce((sum, c) => {
      const total = Number(c['total']);
      if (Number.isFinite(total) && total > 0) return sum + total;
      return sum + Number(c['unchecked'] ?? 0) + Number(c['expired'] ?? 0);
    }, 0),
  );
  readonly filteredComparisonChecks = computed(() =>
    this.comparisonChecks().filter((c) => this.matchesCollectionFilter(c['collection_ids'])),
  );
  readonly filteredComparisonPendingTotal = computed(() =>
    this.filteredComparisonChecks().reduce((sum, c) => {
      const total = Number(c['total']);
      if (Number.isFinite(total) && total > 0) return sum + total;
      return sum + Number(c['unchecked'] ?? 0) + Number(c['expired'] ?? 0);
    }, 0),
  );
  readonly collectionFilteredSyntheses = computed(() =>
    this.recentSyntheses().filter((s) => this.matchesCollectionFilter(s['collection_ids'])),
  );
  readonly synthesisKindOptions = computed<FilterPillOption[]>(() => {
    const list = this.collectionFilteredSyntheses();
    if (list.length === 0) return [];
    const counts = new Map<string, number>();
    for (const s of list) {
      const k = this.synthesisKindKey(s);
      if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const keys = sortClaimKindKeys(counts.keys());
    const customTypes = this.ws.customClaimTypes();
    return [
      { key: 'all', label: 'All', count: list.length },
      ...keys.map((k) => ({
        key: k,
        label: claimKindKeyLabel(k, customTypes),
        count: counts.get(k) ?? 0,
      })),
    ];
  });
  readonly filteredRecentSyntheses = computed(() => {
    const byCol = this.collectionFilteredSyntheses();
    const kind = this.synthesisKindFilter();
    if (kind === 'all') return byCol;
    return byCol.filter((s) => this.synthesisKindKey(s) === kind);
  });
  readonly filteredRecentSynthesisIds = computed(() =>
    this.filteredRecentSyntheses()
      .map((s) => String(s['id'] ?? '').trim())
      .filter(Boolean),
  );
  readonly collectionFilteredRecent = computed(() =>
    this.recent().filter((r) => this.matchesCollectionFilter(r['collection_ids'])),
  );
  readonly recentKindOptions = computed<FilterPillOption[]>(() => {
    const list = this.collectionFilteredRecent();
    if (list.length === 0) return [];
    const sourceCounts = new Map<string, number>();
    for (const r of list) {
      for (const k of Object.keys(this.recentRowKindCounts(r))) {
        sourceCounts.set(k, (sourceCounts.get(k) ?? 0) + 1);
      }
    }
    if (sourceCounts.size === 0) return [];
    const claimKeys = sortClaimKindKeys(
      Array.from(sourceCounts.keys()).filter(
        (k) => k !== 'other_claim' && !(RECENT_EXTRA_KINDS as readonly string[]).includes(k),
      ),
    );
    const orderedKeys = [
      ...claimKeys,
      ...(sourceCounts.has('other_claim') ? ['other_claim'] : []),
      ...RECENT_EXTRA_KINDS.filter((k) => sourceCounts.has(k)),
    ];
    return [
      { key: 'all', label: 'All', count: list.length },
      ...orderedKeys.map((k) => ({
        key: k,
        label: this.recentKindKeyLabel(k),
        count: sourceCounts.get(k) ?? 0,
      })),
    ];
  });
  readonly filteredRecent = computed(() => {
    const byCol = this.collectionFilteredRecent();
    const kind = this.recentKindFilter();
    if (kind === 'all') return byCol;
    return byCol.filter((r) => (this.recentRowKindCounts(r)[kind] ?? 0) > 0);
  });
  readonly visibleCollapsibleKeys = computed<DeskSectionKey[]>(() => {
    const keys: DeskSectionKey[] = [];
    if (this.upcomingTodos().length > 0) keys.push('todos');
    if (this.collectionFilteredCheckGroups().length > 0) keys.push('claims');
    if (this.proposals().length > 0) keys.push('proposals');
    if (this.filteredCodingChecks().length > 0) keys.push('coding');
    if (this.filteredComparisonChecks().length > 0) keys.push('comparisons');
    if (this.collectionFilteredSyntheses().length > 0) keys.push('syntheses');
    if (this.collectionFilteredRecent().length > 0) keys.push('recent');
    keys.push('jobs');
    return keys;
  });
  readonly allSectionsCollapsed = computed(() => {
    const keys = this.visibleCollapsibleKeys();
    const collapsed = this.collapsedSections();
    return keys.length > 0 && keys.every((k) => collapsed.has(k));
  });
  readonly recentSynthesisIds = computed(() =>
    this.recentSyntheses()
      .map((s) => String(s['id'] ?? '').trim())
      .filter(Boolean),
  );
  private readonly recentSynthesesOverflow = computed(() => {
    const items = this.recentSyntheses();
    const kinds = new Set(items.map((s) => String(s['kind'] ?? '')));
    const sharedKind =
      kinds.size === 1 && (kinds.has('synthesized') || kinds.has('model'))
        ? Array.from(kinds)[0]
        : null;
    const allUnchecked =
      items.length > 0 &&
      items.every((s) => String(s['effective_check_state'] || s['check_state'] || 'unchecked') === 'unchecked');
    const query: Record<string, string> = allUnchecked
      ? { check: 'unchecked' }
      : { owner: 'agent', sort: 'check', dir: 'asc' };
    if (sharedKind) query['kind'] = sharedKind;
    const label =
      sharedKind === 'synthesized'
        ? allUnchecked ? 'unchecked syntheses' : 'syntheses to check'
        : sharedKind === 'model'
          ? 'models to check'
          : 'syntheses & models to check';
    return { query, label };
  });
  readonly recentSynthesesOverflowQuery = computed<Record<string, string>>(() => this.recentSynthesesOverflow().query);
  readonly recentSynthesesOverflowLabel = computed(() => this.recentSynthesesOverflow().label);
  readonly sources = signal<Record<string, unknown>[]>([]);
  readonly jobs = signal<Record<string, unknown>[]>([]);
  readonly busyId = signal('');
  readonly bulkBusy = signal(false);
  readonly proposalBusy = computed(() => this.bulkBusy() || Boolean(this.busyId()));
  readonly confirmDropId = signal('');
  readonly loaded = signal(false);
  readonly loadError = signal('');
  readonly proposalsError = signal('');

  rejectReason = '';

  readonly colProposalUnchecked = signal<Record<string, string[]>>({});
  readonly jobLiveMap = signal<Record<string, string>>({});
  private workspaceSeq = 0;
  private jobsSeq = 0;
  private todosSeq = 0;

  readonly researchPermissions = computed(() =>
    this.ws.permissions().filter((p) => !p['is_grading']),
  );
  readonly researchQuestions = computed(() =>
    this.ws.questions().filter((q) => !q['is_grading']),
  );

  readonly summarySubtitle = computed(() => {
    const s = this.ws.summary();
    if (!s) return '';
    const sourcesCnt = Number(s['sources'] ?? 0);
    const claims = Number(s['items'] ?? 0);
    const openProps = Number(s['open_proposals'] ?? this.proposals().length);
    const toCheck = Number(s['to_check'] ?? 0);
    const reviews = Number(s['reviews'] ?? 0);
    const newSyn = this.recentSynthesesTotal();
    const codingPending = this.codingPendingTotal();
    const comparisonPending = this.comparisonPendingTotal();
    const parts = [
      `${sourcesCnt} ${sourcesCnt === 1 ? 'source' : 'sources'}`,
      `${claims} ${claims === 1 ? 'claim' : 'claims'}`,
      `${openProps} open ${openProps === 1 ? 'proposal' : 'proposals'}`,
      `${toCheck} ${toCheck === 1 ? 'claim' : 'claims'} to check`,
      ...(newSyn > 0 ? [`${newSyn} new ${newSyn === 1 ? 'synthesis' : 'syntheses'}`] : []),
      ...(codingPending > 0 ? [`${codingPending} coding to check`] : []),
      ...(comparisonPending > 0 ? [`${comparisonPending} ${comparisonPending === 1 ? 'comparison cell' : 'comparison cells'} to check`] : []),
      `${reviews} ${reviews === 1 ? 'review' : 'reviews'}`,
    ];
    return parts.join(' · ');
  });

  readonly proposalCategories = computed(() => {
    const counts = new Map<ProposalCategoryKey, number>();
    for (const p of this.proposals()) {
      const key = this.proposalCategory(p);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return PROPOSAL_CATEGORIES
      .filter((c) => (counts.get(c.key) ?? 0) > 0)
      .map((c) => ({ ...c, count: counts.get(c.key) ?? 0 }));
  });

  readonly filteredProposals = computed(() => {
    const active = this.proposalFilter();
    const list = this.proposals();
    if (active === 'all') return list;
    return list.filter((p) => this.proposalCategory(p) === active);
  });

  readonly filteredSafeApproveProposals = computed(() =>
    this.filteredProposals().filter((p) => !p['malformed'] && p['kind'] !== 'drop' && this.canApproveProposal(p)),
  );

  readonly activeProposalCategoryLabel = computed(() => {
    const active = this.proposalFilter();
    if (active === 'all') return '';
    return PROPOSAL_CATEGORY_LABELS[active as ProposalCategoryKey] ?? active;
  });

  readonly bulkApproveLabel = computed(() => {
    if (this.bulkBusy()) return 'Working…';
    const n = this.filteredSafeApproveProposals().length;
    const cat = this.activeProposalCategoryLabel();
    return cat ? `Approve safe in ${cat} (${n})` : `Approve all safe edits (${n})`;
  });

  readonly bulkDismissLabel = computed(() => {
    const n = this.filteredProposals().length;
    const cat = this.activeProposalCategoryLabel();
    return cat ? `Dismiss ${cat} (${n})` : `Dismiss all (${n})`;
  });

  readonly previewJobs = computed(() => this.jobs().slice(0, 6));
  readonly jobsBadge = computed<string | number>(() => {
    const running = this.jobs().filter((j) => j['status'] === 'running').length;
    if (running > 0) return `${running} running`;
    const preview = this.previewJobs().length;
    return preview > 0 ? preview : '';
  });

  constructor() {
    watchEventsTables(this.events, DESK_SSE_TABLES, () => void this.loadWorkspaceData(), {
      loadImmediately: true,
    });
    effect(() => {
      this.events.jobsRevision();
      void this.loadJobs();
    });
    watchEventsJobEvents(this.events, (evWrap) => {
      const { msg, clear } = formatJobLiveEvent(evWrap.event);
      if (msg || clear) {
        this.jobLiveMap.update((m) => ({ ...m, [evWrap.job_id]: msg }));
      }
    });
    effect(() => {
      const cfg = this.ws.settings();
      if (cfg && 'todo_upcoming_days' in cfg) {
        const days = Number(cfg['todo_upcoming_days'] ?? 4);
        if (Number.isFinite(days) && days !== this.upcomingTodoDays()) {
          void this.loadUpcomingTodos();
        }
      }
    });
    effect(() => {
      const active = this.proposalFilter();
      if (active === 'all') return;
      if (!this.proposals().some((p) => this.proposalCategory(p) === active)) {
        this.proposalFilter.set('all');
      }
    });
    effect(() => {
      const active = this.collectionFilter();
      if (active === 'all') return;
      if (!this.collectionFilterOptions().some((o) => o.key === active)) {
        this.collectionFilter.set('all');
      }
    });
    effect(() => {
      const active = this.claimsKindFilter();
      if (active === 'all') return;
      const opts = this.claimsKindOptions();
      if (opts.length < 3 || !opts.some((o) => o.key === active)) {
        this.claimsKindFilter.set('all');
      }
    });
    effect(() => {
      const active = this.synthesisKindFilter();
      if (active === 'all') return;
      const opts = this.synthesisKindOptions();
      if (opts.length < 3 || !opts.some((o) => o.key === active)) {
        this.synthesisKindFilter.set('all');
      }
    });
    effect(() => {
      const active = this.recentKindFilter();
      if (active === 'all') return;
      const opts = this.recentKindOptions();
      if (opts.length < 3 || !opts.some((o) => o.key === active)) {
        this.recentKindFilter.set('all');
      }
    });
  }

  async loadWorkspaceData(): Promise<void> {
    const seq = ++this.workspaceSeq;
    try {
      const [p, queue, srcs, todosRes] = await Promise.all([
        this.api.client.GET('/api/proposals', { params: { query: { status: 'open' } } }),
        this.api.client.GET('/api/check/queue'),
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
        this.api.client.GET('/api/note-todos', {
          params: { query: { deadline: 'upcoming', include_done: false, today: localTodayIso() } as never },
        }),
      ]);
      if (seq !== this.workspaceSeq) return;
      if (todosRes.data) {
        const td = todosRes.data as Record<string, unknown>;
        this.upcomingTodos.set(Array.isArray(td['items']) ? (td['items'] as NoteTodoItem[]) : []);
        const ud = Number(td['upcoming_days']);
        if (Number.isFinite(ud) && ud >= 0) this.upcomingTodoDays.set(ud);
      }
      if (p.error) {
        this.proposalsError.set(extractError(p.error, 'Could not load proposed AI changes'));
      } else {
        this.proposalsError.set('');
        if (p.data) this.proposals.set(p.data as Record<string, unknown>[]);
      }
      if (queue.data) {
        const q = queue.data as Record<string, unknown>;
        this.checkGroups.set(Array.isArray(q['groups']) ? (q['groups'] as Record<string, unknown>[]) : []);
        const rawToCheck = Number(q['to_check']);
        this.toCheckCount.set(Number.isFinite(rawToCheck) && rawToCheck >= 0 ? rawToCheck : null);
        const recentList = Array.isArray(q['recent']) ? (q['recent'] as Record<string, unknown>[]) : [];
        this.recent.set(recentList);
        const rawRecentTotal = Number(q['recent_total']);
        this.recentTotal.set(
          Number.isFinite(rawRecentTotal) && rawRecentTotal >= recentList.length ? rawRecentTotal : recentList.length,
        );
        const synList = Array.isArray(q['recent_syntheses'])
          ? (q['recent_syntheses'] as Record<string, unknown>[])
          : [];
        this.recentSyntheses.set(synList);
        const rawTotal = Number(q['recent_syntheses_total']);
        this.recentSynthesesTotal.set(
          Number.isFinite(rawTotal) && rawTotal >= synList.length ? rawTotal : synList.length,
        );
        this.codingChecks.set(
          Array.isArray(q['coding_checks']) ? (q['coding_checks'] as Record<string, unknown>[]) : [],
        );
        this.comparisonChecks.set(
          Array.isArray(q['comparison_checks']) ? (q['comparison_checks'] as Record<string, unknown>[]) : [],
        );
        const rawCols = Array.isArray(q['collections']) ? (q['collections'] as Record<string, unknown>[]) : [];
        this.queueCollections.set(
          rawCols
            .map((c) => ({
              id: String(c['id'] ?? '').trim(),
              name: String(c['name'] ?? '').trim(),
              path: String(c['path'] || c['name'] || '').trim(),
            }))
            .filter((c) => Boolean(c.id)),
        );
      }
      if (srcs.data) this.sources.set(srcs.data as Record<string, unknown>[]);
      if (queue.error || srcs.error) {
        this.loadError.set(extractError(queue.error ?? srcs.error, 'Could not load Desk data'));
      } else {
        this.loadError.set('');
      }
    } catch (err) {
      if (seq !== this.workspaceSeq) return;
      this.loadError.set(extractError(err, 'Could not reach the server'));
    } finally {
      if (seq === this.workspaceSeq) this.loaded.set(true);
    }
  }

  isSectionCollapsed(key: DeskSectionKey): boolean {
    return this.collapsedSections().has(key);
  }

  setSectionCollapsed(key: DeskSectionKey, collapsed: boolean): void {
    const cur = this.collapsedSections();
    if (cur.has(key) === collapsed) return;
    const next = new Set(cur);
    if (collapsed) next.add(key);
    else next.delete(key);
    this.collapsedSections.set(next);
    writeDeskCollapsed(next);
  }

  toggleAllSections(): void {
    const keys = this.visibleCollapsibleKeys();
    if (keys.length === 0) return;
    const collapseAll = !this.allSectionsCollapsed();
    const next = new Set(this.collapsedSections());
    if (collapseAll) {
      for (const k of keys) next.add(k);
    } else {
      next.clear();
    }
    this.collapsedSections.set(next);
    writeDeskCollapsed(next);
  }

  matchesCollectionFilter(colIds: unknown): boolean {
    const active = this.collectionFilter();
    if (active === 'all') return true;
    const ids = Array.isArray(colIds) ? colIds.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
    if (active === '__unassigned__') return ids.length === 0;
    return ids.includes(active);
  }

  collectionLabels(row: Record<string, unknown>): string[] {
    const map = this.collectionPathById();
    const out: string[] = [];
    for (const id of extractCollectionIds(row)) {
      const lbl = map.get(id);
      if (lbl && !out.includes(lbl)) out.push(lbl);
    }
    return out;
  }

  groupIds(g: Record<string, unknown>): string[] { return (g['item_ids'] as string[] | undefined) ?? []; }

  filteredGroupIds(g: Record<string, unknown>): string[] {
    const active = this.claimsKindFilter();
    if (active === 'all') return this.groupIds(g);
    const byKind = extractItemIdsByKind(g);
    if (Object.keys(byKind).length > 0) return byKind[active] ?? [];
    return this.groupIds(g);
  }

  groupKindSummary(g: Record<string, unknown>): string {
    const kc = extractKindCounts(g);
    const keys = sortClaimKindKeys(Object.keys(kc));
    if (keys.length === 0) return '';
    const customTypes = this.ws.customClaimTypes();
    return keys.map((k) => formatClaimKindCount(k, kc[k], customTypes)).join(' · ');
  }

  groupCheckTitle(g: Record<string, unknown>): string {
    const kind = String(g['kind'] ?? '');
    const title = truncateText(String(g['title'] ?? ''), 80, { trim: true });
    if (kind === 'changed') return 'Your changed claims';
    if (kind === 'objections') return 'Claims with open objections';
    if (kind === 'review') return title ? `Review: ${title}` : 'Review claims';
    if (kind === 'note') return title ? `Note: ${title}` : 'Note claims';
    if (kind === 'model') {
      const raw = kindLabel(g, this.ws.customClaimTypes());
      const lbl = raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : 'Explanation';
      return title ? `${lbl}: ${title}` : `${lbl} claims`;
    }
    return title ? `Synthesis: ${title}` : 'Synthesis claims';
  }

  codingCheckSummary(cb: Record<string, unknown>): string {
    const codes = Number(cb['pending_codes'] ?? 0);
    const assignments = Number(cb['pending_assignments'] ?? 0);
    const sources = Number(cb['source_count'] ?? 0);
    return [
      codes > 0 && `${codes} proposed ${codes === 1 ? 'code' : 'codes'}`,
      assignments > 0 && `${assignments} coded ${assignments === 1 ? 'passage' : 'passages'}`,
      sources > 0 && `${sources} ${sources === 1 ? 'source' : 'sources'}`,
    ].filter(Boolean).join(' · ');
  }

  comparisonCheckSummary(c: Record<string, unknown>): string {
    const unchecked = Number(c['unchecked'] ?? 0);
    const expired = Number(c['expired'] ?? 0);
    return [
      unchecked > 0 && `${unchecked} unchecked`,
      expired > 0 && `${expired} changed since the check`,
    ].filter(Boolean).join(' · ');
  }

  groupWhy(g: Record<string, unknown>): string {
    const [objections, expired] = [Number(g['objections'] ?? 0), Number(g['expired'] ?? 0)];
    const unchecked = Math.max(0, this.groupIds(g).length - objections - expired);
    const sourceCount = Number(g['source_count'] ?? 0);
    return [
      objections && `${objections} with an objection`,
      expired && `${expired} changed since the check`,
      unchecked && `${unchecked} unchecked`,
      sourceCount > 1 && `${sourceCount} papers`,
    ].filter(Boolean).join(' · ');
  }

  synthesisKindKey(s: Record<string, unknown>): string {
    const ct = String(s['claim_type'] ?? '').trim().toLowerCase();
    if (ct) return `custom:${ct}`;
    const kind = String(s['kind'] ?? '').trim();
    if (kind === 'synthesized') return 'synthesized';
    if (kind === 'model') {
      const mt = String(s['model_type'] ?? '').trim().toLowerCase();
      if (mt === 'explanation' || mt === 'process') return `model:${mt}`;
      return 'model';
    }
    return kind;
  }

  synthesisKindLabel(s: Record<string, unknown>): string {
    const raw = kindLabel(s, this.ws.customClaimTypes());
    return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : 'Synthesis';
  }

  synthesisSupportText(s: Record<string, unknown>): string {
    const count = Number(s['support_count'] ?? 0);
    if (count <= 0) return '';
    return `based on ${count} ${count === 1 ? 'claim' : 'claims'}`;
  }

  recentItemIds(r: Record<string, unknown>): string[] {
    const raw = r['item_ids'];
    return Array.isArray(raw) ? raw.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
  }

  filteredRecentItemIds(r: Record<string, unknown>): string[] {
    const active = this.recentKindFilter();
    if (active === 'all' || (RECENT_EXTRA_KINDS as readonly string[]).includes(active)) {
      return this.recentItemIds(r);
    }
    const byKind = extractItemIdsByKind(r);
    if (Object.keys(byKind).length > 0) return byKind[active] ?? [];
    return this.recentItemIds(r);
  }

  private recentRowKindCounts(r: Record<string, unknown>): Record<string, number> {
    const out: Record<string, number> = {};
    const kc = extractKindCounts(r);
    if (Object.keys(kc).length > 0) {
      Object.assign(out, kc);
    } else {
      const f = Number(r['findings'] ?? 0);
      const c = Number(r['claims'] ?? 0);
      if (f > 0) out['finding'] = f;
      if (c > 0) out['other_claim'] = c;
    }
    for (const k of RECENT_EXTRA_KINDS) {
      const n = Number(r[k] ?? 0);
      if (n > 0) out[k] = n;
    }
    return out;
  }

  private recentKindKeyLabel(key: string): string {
    switch (key) {
      case 'aims': return 'Aim';
      case 'passages': return 'Passage';
      case 'profiles': return 'Profile field';
      case 'rq_coverage': return 'RQ assessment';
      case 'other_claim': return 'Other claim';
      default: return claimKindKeyLabel(key, this.ws.customClaimTypes());
    }
  }

  hasRecentClaims(r: Record<string, unknown>): boolean {
    return (
      Number(r['findings'] ?? 0) + Number(r['claims'] ?? 0) > 0 ||
      Object.keys(extractKindCounts(r)).length > 0 ||
      this.recentItemIds(r).length > 0
    );
  }

  readingCounts(r: Record<string, unknown>): string {
    const parts: string[] = [];
    const aims = Number(r['aims'] ?? 0);
    if (aims > 0) parts.push(`${aims} ${aims === 1 ? 'aim' : 'aims'}`);

    const kc = extractKindCounts(r);
    const kcKeys = sortClaimKindKeys(Object.keys(kc));
    if (kcKeys.length > 0) {
      const customTypes = this.ws.customClaimTypes();
      for (const k of kcKeys) {
        parts.push(formatClaimKindCount(k, kc[k], customTypes));
      }
    } else {
      const findings = Number(r['findings'] ?? 0);
      const claims = Number(r['claims'] ?? 0);
      if (findings > 0) parts.push(`${findings} ${findings === 1 ? 'finding' : 'findings'}`);
      if (claims > 0) parts.push(`${claims} ${claims === 1 ? 'other claim' : 'other claims'}`);
    }

    for (const [key, word] of [
      ['passages', 'passage'],
      ['profiles', 'profile field'],
      ['rq_coverage', 'RQ assessment'],
    ] as const) {
      const n = Number(r[key] ?? 0);
      if (n > 0) parts.push(`${n} ${word}${n === 1 ? '' : 's'}`);
    }
    return parts.join(', ');
  }

  async checkSample(): Promise<void> {
    const res = await this.api.client.GET('/api/check/sample');
    if (res.data?.length) void this.check.open(res.data, 'Random spot-check');
    else this.toast.show('No unchecked claims', 'info');
  }

  async loadJobs(): Promise<void> {
    const seq = ++this.jobsSeq;
    const j = await this.api.client.GET('/api/jobs', {
      params: { query: { limit: 15, scope: 'research' } },
    });
    if (seq !== this.jobsSeq) return;
    if (j.data) this.jobs.set(j.data as Record<string, unknown>[]);
  }

  onJobsChanged(): void {
    void Promise.all([this.loadJobs(), this.loadWorkspaceData(), this.ws.refresh()]);
  }

  // --- Proposals (delegated pure helpers + actions) ---
  proposalCategory(p: Record<string, unknown>): ProposalCategoryKey { return proposalCategory(p); }
  proposalDisplay(p: Record<string, unknown>): Record<string, unknown> { return proposalDisplay(p); }
  proposalLabel(p: Record<string, unknown>): string { return proposalLabel(p); }
  proposalBadge(p: Record<string, unknown>): string { return proposalBadge(p); }
  dropButtonLabel(p: Record<string, unknown>): string { return dropButtonLabel(p); }
  dropImpactSummary(p: Record<string, unknown>): string { return dropImpactSummary(p); }
  inclusionVerb(decision: string): string { return inclusionVerb(decision); }
  fieldLabel(key: string): string { return fieldLabel(key); }
  blockWordDiff(disp: Record<string, unknown>): { left: WordSegment[]; right: WordSegment[] } { return blockWordDiff(disp); }
  proposalDiffs(p: Record<string, unknown>): DiffEntry[] { return proposalDiffs(p); }
  proposalColSuggestions(p: Record<string, unknown>): Array<{ name: string; path: string; reason: string }> { return proposalColSuggestions(p); }
  proposalColRemovals(p: Record<string, unknown>): Array<{ name: string; path: string }> { return proposalColRemovals(p); }
  proposalSourceMeta(p: Record<string, unknown>): string { return proposalSourceMeta(p); }
  proposalCurrentCols(p: Record<string, unknown>): string[] { return proposalCurrentCols(p); }

  canApproveProposal(p: Record<string, unknown>): boolean {
    if (p['malformed']) return false;
    if (p['target_type'] === 'collections') {
      return this.selectedColSuggestions(p).length > 0 || this.proposalColRemovals(p).length > 0;
    }
    return true;
  }

  isColSuggestionChecked(p: Record<string, unknown>, colName: string): boolean {
    const pid = String(p['id']);
    const unchecked = this.colProposalUnchecked()[pid] ?? [];
    return !unchecked.includes(colName);
  }

  toggleColSuggestion(p: Record<string, unknown>, colName: string, checked: boolean): void {
    const pid = String(p['id']);
    this.colProposalUnchecked.update((m) => {
      const cur = m[pid] ?? [];
      const next = checked ? cur.filter((x) => x !== colName) : (cur.includes(colName) ? cur : [...cur, colName]);
      return { ...m, [pid]: next };
    });
  }

  selectedColSuggestions(p: Record<string, unknown>): string[] {
    return this.proposalColSuggestions(p)
      .map((s) => s.name)
      .filter((name) => this.isColSuggestionChecked(p, name));
  }

  async acceptProposal(p: Record<string, unknown>): Promise<void> {
    if (this.proposalBusy()) return;
    const id = String(p['id']);
    this.busyId.set(id);
    try {
      const isCol = p['target_type'] === 'collections';
      const isDrop = p['kind'] === 'drop';
      const body = isCol ? { collections: this.selectedColSuggestions(p) } : undefined;
      const res = await this.api.client.POST('/api/proposals/{proposal_id}/accept', {
        params: { path: { proposal_id: id } },
        ...(body ? { body } : {}),
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Approve failed'), 'error');
        return;
      }
      if (this.confirmDropId() === id) this.confirmDropId.set('');
      this.toast.show(isCol ? 'Collections updated' : isDrop ? 'Deleted' : 'Proposal approved', 'success');
      await Promise.all([this.loadWorkspaceData(), this.ws.refresh()]);
    } finally {
      this.busyId.set('');
    }
  }

  async dismissProposal(id: string): Promise<void> {
    if (this.proposalBusy()) return;
    this.busyId.set(id);
    try {
      const res = await this.api.client.POST('/api/proposals/{proposal_id}/dismiss', {
        params: { path: { proposal_id: id } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Dismiss failed'), 'error');
        return;
      }
      if (this.confirmDropId() === id) this.confirmDropId.set('');
      this.toast.show('Proposal dismissed', 'info');
      await Promise.all([this.loadWorkspaceData(), this.ws.refresh()]);
    } finally {
      this.busyId.set('');
    }
  }

  async approveAllSafeProposals(): Promise<void> {
    const batch = this.filteredSafeApproveProposals();
    if (batch.length === 0 || this.proposalBusy()) return;
    this.bulkBusy.set(true);
    let ok = 0;
    let failed = 0;
    try {
      for (const p of batch) {
        const id = String(p['id']);
        const isCol = p['target_type'] === 'collections';
        const body = isCol ? { collections: this.selectedColSuggestions(p) } : undefined;
        try {
          const res = await this.api.client.POST('/api/proposals/{proposal_id}/accept', {
            params: { path: { proposal_id: id } },
            ...(body ? { body } : {}),
          });
          if (res.error) failed += 1;
          else ok += 1;
        } catch {
          failed += 1;
        }
      }
      if (failed === 0) {
        this.toast.show(`Approved ${ok} ${ok === 1 ? 'suggestion' : 'suggestions'}`, 'success');
      } else {
        this.toast.show(`Approved ${ok}, failed ${failed}`, ok > 0 ? 'info' : 'error');
      }
      await Promise.all([this.loadWorkspaceData(), this.ws.refresh()]);
    } finally {
      this.bulkBusy.set(false);
    }
  }

  async dismissAllProposals(): Promise<void> {
    const batch = this.filteredProposals();
    if (batch.length === 0 || this.proposalBusy()) return;
    this.bulkBusy.set(true);
    let ok = 0;
    let failed = 0;
    try {
      for (const p of batch) {
        const id = String(p['id']);
        try {
          const res = await this.api.client.POST('/api/proposals/{proposal_id}/dismiss', {
            params: { path: { proposal_id: id } },
          });
          if (res.error) failed += 1;
          else ok += 1;
        } catch {
          failed += 1;
        }
      }
      this.confirmDropId.set('');
      if (failed === 0) {
        this.toast.show(`Dismissed ${ok} ${ok === 1 ? 'suggestion' : 'suggestions'}`, 'info');
      } else {
        this.toast.show(`Dismissed ${ok}, failed ${failed}`, 'error');
      }
      await Promise.all([this.loadWorkspaceData(), this.ws.refresh()]);
    } finally {
      this.bulkBusy.set(false);
    }
  }

  todoDeadlineBadge(t: NoteTodoItem) {
    return formatDeadlineBadge(t.deadline, t.due_in_days, t.done);
  }

  async loadUpcomingTodos(): Promise<void> {
    const seq = ++this.todosSeq;
    try {
      const res = await this.api.client.GET('/api/note-todos', {
        params: { query: { deadline: 'upcoming', include_done: false, today: localTodayIso() } as never },
      });
      if (seq !== this.todosSeq) return;
      if (res.data) {
        const td = res.data as Record<string, unknown>;
        this.upcomingTodos.set(Array.isArray(td['items']) ? (td['items'] as NoteTodoItem[]) : []);
        const ud = Number(td['upcoming_days']);
        if (Number.isFinite(ud) && ud >= 0) this.upcomingTodoDays.set(ud);
      }
    } catch {
      // Non-fatal; Desk retries on next refresh
    }
  }

  async toggleDeskTodo(item: NoteTodoItem, done: boolean, checkbox?: HTMLInputElement): Promise<void> {
    await toggleNoteTodo({
      api: this.api,
      toast: this.toast,
      item,
      done,
      checkbox,
      togglingKey: this.togglingTodoKey,
      successToast: done ? 'TODO marked done' : 'TODO reopened',
      onSuccess: () => this.loadUpcomingTodos(),
    });
  }
}

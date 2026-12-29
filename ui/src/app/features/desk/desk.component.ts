import { Component, computed, effect, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { CheckService } from '../../core/check.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { EventsService, watchEventsJobEvents, watchEventsTables } from '../../core/events.service';
import { WordSegment } from '../../core/text-diff';
import { type NoteTodoItem, formatDeadlineBadge, localTodayIso } from '../../core/todo-block';
import { ToastService } from '../../core/toast.service';
import { extractError, kindLabel, shortModelName, truncateText } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { AgentPromptsCardComponent } from '../../shared/agent-prompts-card.component';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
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

const DESK_SSE_TABLES = new Set([
  'proposals',
  'dismissals',
  'sources',
  'source_blocks',
  'source_profile_fields',
  'source_types',
  'source_paper_rqs',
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
      } @else if (loaded() && !loadError() && !proposalsError() && upcomingTodos().length + checkGroups().length + proposals().length + recent().length + recentSyntheses().length === 0) {
        <div class="empty">
          Nothing is waiting for you. Open a paper in <a routerLink="/sources" class="prop-link">Sources</a> and click <strong>Extract…</strong> to have it read.
        </div>
      }

      @if (upcomingTodos().length > 0) {
      <section class="card" aria-label="Upcoming deadlines">
        <div class="row between section-head">
          <h2>Upcoming deadlines</h2>
          <span class="chip mono">{{ upcomingTodos().length }}</span>
        </div>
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
                (change)="toggleDeskTodo(t, $any($event.target).checked)"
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
      </section>
      }

      @if (checkGroups().length > 0) {
      <section class="card" aria-label="Your work rests on this">
        <h2>Claims to check</h2>
        <p class="muted section-hint">Unchecked, objected, or changed claims that your syntheses, reviews, or notes depend on.</p>
        @for (g of checkGroups(); track String(g['kind']) + g['ref']) {
          <div class="row between check-row">
            <div class="minw0">
              @switch (g['kind']) {
                @case ('changed') { <strong>Your own claims with a new objection or change</strong> }
                @case ('review') { Review <a class="prop-link" [routerLink]="['/reviews', g['ref']]">{{ g['title'] }}</a> }
                @case ('note') { Note <a class="prop-link" [routerLink]="['/notes', g['ref']]">{{ g['title'] }}</a> }
                @default { {{ synthesisKindLabel(g) }} <button type="button" class="link-btn" (click)="citeModal.openItem(String(g['ref']))">{{ g['title'] }}</button> }
              }
              <div class="muted check-why">{{ groupWhy(g) }}</div>
            </div>
            <button type="button" class="primary sm" (click)="check.open(groupIds(g), groupCheckTitle(g))">Check {{ groupIds(g).length }}</button>
          </div>
        }
      </section>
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
          (filterChange)="proposalFilter.set($event)"
          (confirmDropChange)="confirmDropId.set($event)"
          (toggleCol)="toggleColSuggestion($event.proposal, $event.colName, $event.checked)"
          (accept)="acceptProposal($event)"
          (dismiss)="dismissProposal($event)"
          (approveAllSafe)="approveAllSafeProposals()"
          (dismissAll)="dismissAllProposals()"
        />
      }

      @if (recentSyntheses().length > 0) {
      <section class="card" aria-label="New from synthesis">
        <div class="row between section-head">
          <h2>New from synthesis</h2>
          <button
            type="button"
            class="primary sm"
            (click)="check.open(recentSynthesisIds(), 'New syntheses')"
          >
            Check {{ recentSynthesisIds().length }}
          </button>
        </div>
        <p class="muted section-hint">Unchecked AI-generated syntheses and conceptual models not yet linked to another review or note.</p>
        @for (s of recentSyntheses(); track String(s['id'])) {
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
            </div>
            <button type="button" class="ghost sm" (click)="check.open([String(s['id'])], synthesisKindLabel(s))">Check</button>
          </div>
        }
        @if (recentSynthesesTotal() > 20) {
          <div class="row between check-row synth-overflow">
            <span class="muted">Showing {{ recentSyntheses().length }} of {{ recentSynthesesTotal() }} {{ recentSynthesesOverflowLabel() }}</span>
            <a
              class="btn ghost sm"
              [routerLink]="['/knowledge', 'claims']"
              [queryParams]="recentSynthesesOverflowQuery()"
            >
              View all in Knowledge →
            </a>
          </div>
        }
      </section>
      }

      @if (recent().length > 0) {
      <section class="card" aria-label="Recently extracted by AI">
        <div class="row between section-head">
          <h2>Recently extracted by AI</h2>
          <button type="button" class="ghost sm" title="Open 5 random unchecked AI claims beside their source PDF passages for you to spot-check manually (no LLM call; automated /verify spot-checks use the Primary LLM)" (click)="checkSample()">Check five at random</button>
        </div>
        <p class="muted section-hint">Sources recently processed by AI with unapproved claims, aims, or passages not yet used in a review, synthesis, or note.</p>
        @for (r of recent(); track String(r['slug'])) {
          <div class="row between check-row">
            <a
              class="prop-link minw0"
              [routerLink]="['/knowledge', 'claims']"
              [queryParams]="{ check: 'unchecked', q: String(r['slug']) }"
            >{{ r['title'] }}</a>
            <div class="row nowrap">
              <span class="muted nowrap">{{ readingCounts(r) }}</span>
              <a class="btn ghost sm" [routerLink]="['/sources', r['slug']]">Source</a>
            </div>
          </div>
        }
      </section>
      }

      <section class="card" aria-label="Jobs">
        <div class="jobs-preview">
          <div class="row between section-head">
            <h2>Active &amp; Recent Jobs</h2>
          </div>
          <lk-jobs-list
            [jobs]="previewJobs()"
            [liveMap]="jobLiveMap()"
            (changed)="onJobsChanged()"
          />
        </div>
      </section>
    </div>
  `,
  styles: [`
    .page-head { margin-bottom: 1.25rem; gap: 0.6rem 1rem; }
    .page-head > div:first-child { flex: 1 1 260px; min-width: 0; }
    .page-head > .row { flex-shrink: 0; margin-left: auto; }
    .page-head h1 { margin-bottom: 0.2rem; }
    .subtitle { margin: 0; font-size: 0.9rem; }
    .section-head { margin-bottom: 0.75rem; gap: 0.5rem 0.75rem; align-items: center; }
    .section-head h2 { margin: 0; }
    .section-head > .chip,
    .section-head > button { flex-shrink: 0; margin-left: auto; }
    .section-head > .row { flex: 0 1 auto; max-width: 100%; margin-left: auto; }

    .alert.between { flex-wrap: nowrap; gap: 0.75rem; }
    .alert.between > span { flex: 1 1 0; min-width: 0; }
    .alert.between > button { flex-shrink: 0; }
    .prop-link { color: var(--text); text-decoration: none; }
    .prop-link:hover { color: var(--accent); text-decoration: underline; }

    .card + .card,
    lk-desk-proposals-card { display: block; margin-top: 1rem; }
    .card h2 { margin: 0 0 0.6rem; }
    .section-hint { margin: -0.25rem 0 0.75rem; font-size: 0.85rem; }
    .offline-hint { font-weight: 500; }
    .onboarding-steps { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; }
    .onboarding-step { padding: 0.65rem 0; border-top: 1px solid var(--border); gap: 1rem; flex-wrap: nowrap; }
    .onboarding-step > div { flex: 1 1 0; min-width: 0; }
    .onboarding-step > .btn { flex-shrink: 0; }
    .onboarding-step:first-child { border-top: 0; padding-top: 0.15rem; }
    .step-desc { font-size: 0.84rem; margin-top: 0.12rem; }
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
  readonly upcomingTodos = signal<NoteTodoItem[]>([]);
  readonly upcomingTodoDays = signal(4);
  readonly togglingTodoKey = signal('');
  readonly checkGroups = signal<Record<string, unknown>[]>([]);
  readonly recent = signal<Record<string, unknown>[]>([]);
  readonly recentSyntheses = signal<Record<string, unknown>[]>([]);
  readonly recentSynthesesTotal = signal(0);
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
    const parts = [
      `${sourcesCnt} ${sourcesCnt === 1 ? 'source' : 'sources'}`,
      `${claims} ${claims === 1 ? 'claim' : 'claims'}`,
      `${openProps} open ${openProps === 1 ? 'proposal' : 'proposals'}`,
      `${toCheck} to check`,
      ...(newSyn > 0 ? [`${newSyn} new ${newSyn === 1 ? 'synthesis' : 'syntheses'}`] : []),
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
        this.recent.set(Array.isArray(q['recent']) ? (q['recent'] as Record<string, unknown>[]) : []);
        const synList = Array.isArray(q['recent_syntheses'])
          ? (q['recent_syntheses'] as Record<string, unknown>[])
          : [];
        this.recentSyntheses.set(synList);
        const rawTotal = Number(q['recent_syntheses_total']);
        this.recentSynthesesTotal.set(
          Number.isFinite(rawTotal) && rawTotal >= synList.length ? rawTotal : synList.length,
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

  groupIds(g: Record<string, unknown>): string[] { return (g['item_ids'] as string[] | undefined) ?? []; }

  groupCheckTitle(g: Record<string, unknown>): string {
    const kind = String(g['kind'] ?? '');
    const title = truncateText(String(g['title'] ?? ''), 80, { trim: true });
    if (kind === 'changed') return 'Your changed claims';
    if (kind === 'review') return title ? `Review: ${title}` : 'Review claims';
    if (kind === 'note') return title ? `Note: ${title}` : 'Note claims';
    if (kind === 'model') {
      const raw = kindLabel(g, this.ws.customClaimTypes());
      const lbl = raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : 'Explanation';
      return title ? `${lbl}: ${title}` : `${lbl} claims`;
    }
    return title ? `Synthesis: ${title}` : 'Synthesis claims';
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

  synthesisKindLabel(s: Record<string, unknown>): string {
    const raw = kindLabel(s, this.ws.customClaimTypes());
    return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : 'Synthesis';
  }

  synthesisSupportText(s: Record<string, unknown>): string {
    const count = Number(s['support_count'] ?? 0);
    if (count <= 0) return '';
    return `based on ${count} ${count === 1 ? 'claim' : 'claims'}`;
  }

  readingCounts(r: Record<string, unknown>): string {
    return ([['aims', 'aim'], ['findings', 'finding'], ['claims', 'other claim'], ['passages', 'passage']] as const)
      .map(([key, word]) => ({ n: Number(r[key] ?? 0), word }))
      .filter((c) => c.n > 0)
      .map((c) => `${c.n} ${c.word}${c.n === 1 ? '' : 's'}`)
      .join(', ');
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

  async toggleDeskTodo(item: NoteTodoItem, done: boolean): Promise<void> {
    const key = `${item.note_slug}:${item.line_no}`;
    this.togglingTodoKey.set(key);
    try {
      const res = await this.api.client.POST('/api/notes/{ref}/todos/toggle', {
        params: { path: { ref: item.note_slug } },
        body: { line_no: item.line_no, done, expected_text: item.raw_text },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not update TODO item'), 'error');
        return;
      }
      this.toast.show(done ? 'TODO marked done' : 'TODO reopened', 'success');
      await this.loadUpcomingTodos();
    } finally {
      if (this.togglingTodoKey() === key) this.togglingTodoKey.set('');
    }
  }
}

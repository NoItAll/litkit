import { Component, ElementRef, HostListener, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { CiteModalService } from '../../core/cite-modal.service';
import { ToastService } from '../../core/toast.service';
import { extractError, formatAuthorsShort, kindLabel, readSplitPct, truncateText } from '../../core/ui-utils';
import { WorkspaceStateService } from '../../core/workspace-state.service';
import { CheckBadgeComponent } from '../../shared/check-badge.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { type SourceJumpTarget, SourceViewerComponent } from '../../shared/source-viewer.component';
import { SplitHandleComponent } from '../../shared/split-handle.component';

type Rec = Record<string, unknown>;
type Outcome = 'approved' | 'rejected' | 'edited' | 'skipped' | 'missing';

const TERMINAL_OUTCOMES: ReadonlySet<Outcome> = new Set(['approved', 'edited', 'rejected', 'missing']);
const BADGE_META: Readonly<Record<'current' | Outcome | 'pending', { symbol: string; title: string }>> = {
  current: { symbol: '●', title: 'Current claim' },
  approved: { symbol: '✓', title: 'Approved' },
  rejected: { symbol: '✗', title: 'Rejected' },
  edited: { symbol: '✎', title: 'Edited' },
  skipped: { symbol: '↷', title: 'Skipped' },
  missing: { symbol: '–', title: 'Missing (removed)' },
  pending: { symbol: '○', title: 'Not checked yet' },
};

export interface QueueEntry {
  id: string;
  index: number;
  sourceId: string;
  sourceTitle: string;
  statement: string;
}

export interface QueuePaperGroup {
  sourceKey: string;
  sourceTitle: string;
  entries: QueueEntry[];
}

const ITEM_ID_RE = /\b(?:fn|fa|sf|mo|rq)-[0-9a-f]{6,}\b/i;

/** Walks through claims one at a time: the passage on its page beside the claim, its aim, and any objection. */
@Component({
  selector: 'lk-check',
  standalone: true,
  imports: [FormsModule, RouterLink, SourceViewerComponent, SplitHandleComponent, OwnerBadgeComponent, CheckBadgeComponent],
  template: `
    <div class="check-page">
      <header class="check-head">
        <div class="row between check-head-main">
          <div class="row check-head-left">
            <button type="button" class="ghost sm" (click)="leave()">← Back</button>
            <strong class="check-title">{{ queueTitle() || 'Check claims' }}</strong>
            @if (!finished()) {
              <span class="muted check-progress">
                Claim {{ index() + 1 }} of {{ ids().length }}
                @if (paperCount() > 1 && currentPaperNumber() > 0) {
                  <span> · Paper {{ currentPaperNumber() }} of {{ paperCount() }}</span>
                }
                @if (paperClaimPos()) {
                  <span> ({{ paperClaimPos() }})</span>
                }
              </span>
            }
          </div>
          <div class="row check-head-right">
            @if (ids().length > 1) {
              <div class="queue-wrap">
                <button
                  #queueToggleBtn
                  type="button"
                  class="ghost sm queue-toggle"
                  [class.active]="queueOpen()"
                  aria-haspopup="true"
                  aria-controls="check-queue-popover"
                  [attr.aria-expanded]="queueOpen()"
                  (click)="toggleQueue($event)"
                >
                  Queue ({{ ids().length }}) {{ queueOpen() ? '▴' : '▾' }}
                </button>
                @if (queueOpen()) {
                  <div id="check-queue-popover" class="queue-popover" role="region" aria-label="Check queue" (click)="$event.stopPropagation()">
                    @for (g of queueGroups(); track g.sourceKey) {
                      <div class="queue-group">
                        <div class="queue-group-head">
                          <span class="queue-group-title">{{ g.sourceTitle }}</span>
                          <span class="muted mono queue-group-cnt">{{ g.entries.length }}</span>
                        </div>
                        @for (e of g.entries; track e.id) {
                          <button
                            type="button"
                            class="queue-item"
                            [class.current]="e.index === index()"
                            [attr.aria-current]="e.index === index() ? 'true' : null"
                            [disabled]="busy()"
                            (click)="goToIndex(e.index)"
                          >
                            <span
                              class="queue-badge"
                              aria-hidden="true"
                              [attr.data-outcome]="entryBadgeKind(e)"
                              [attr.title]="entryBadgeTitle(e)"
                            >{{ entryBadgeSymbol(e) }}</span>
                            <span class="sr-only">{{ entryBadgeTitle(e) }}: </span>
                            <span class="queue-stmt">{{ e.statement || e.id }}</span>
                          </button>
                        }
                      </div>
                    }
                  </div>
                }
              </div>
            }
            <span class="muted hint">A approve · R reject · E edit · S skip · P previous</span>
          </div>
        </div>
        @if (!finished() && ids().length > 1 && index() < ids().length - 1) {
          <div class="check-subhint muted">
            Approving, rejecting, or skipping advances automatically to the {{ paperCount() > 1 ? 'next claim & paper' : 'next claim' }}.
          </div>
        }
      </header>

      @if (finished()) {
        <div class="done">
          <h2>{{ ids().length === 0 ? 'Nothing to check' : 'Done' }}</h2>
          <p>{{ summary() }}</p>
          <button type="button" class="primary" (click)="leave()">Back</button>
        </div>
      } @else {
        <div
          class="check-body"
          [class.split-dragging]="splitDragging()"
          [style.--check-left-pct]="leftPanePct() + '%'"
        >
          <div class="check-left">
            @if (source(); as src) {
              <lk-source-viewer [source]="src" mode="paper" [jumpTarget]="jump()" />
            } @else if (item()) {
              <div class="empty">This claim quotes no passage. Judge it by the claims it rests on.</div>
            }
          </div>

          <lk-split-handle
            [pct]="leftPanePct()"
            [storageKey]="splitStorageKey"
            [defaultPct]="splitDefaultPct"
            ariaLabel="Resize source viewer and claim panel"
            (pctChange)="leftPanePct.set($event)"
            (draggingChange)="splitDragging.set($event)"
          />

          <aside class="check-right" aria-label="Claim to check">
            <div class="check-right-scroll">
              @if (loadError(); as err) {
                <div class="load-err" role="alert">
                  <p>{{ err }}</p>
                  <div class="row">
                    <button type="button" class="primary sm" (click)="retryLoad()">Try again</button>
                    <button type="button" class="ghost sm" (click)="next('skipped')">Skip</button>
                  </div>
                </div>
              } @else if (item(); as it) {
                <div class="row">
                  <span class="chip">{{ kindLabel(it, ws?.customClaimTypes()) }}</span>
                  <lk-owner-badge
                    [owner]="String(it['owner'] || 'agent')"
                    [originActor]="it['origin_actor'] ? String(it['origin_actor']) : null"
                    [originModel]="it['origin_model'] ? String(it['origin_model']) : null"
                  />
                  <lk-check-badge [state]="String(it['effective_check_state'])" [retracted]="Boolean(it['retracted'])" />
                </div>

                @if (claimSource(); as src) {
                  <div class="source-meta">
                    <a class="source-link" [routerLink]="['/sources', String(src['slug'] || src['id'])]">{{ String(src['title'] || src['slug']) }}</a>
                    @if (sourceByline(src)) { <span class="muted"> · {{ sourceByline(src) }}</span> }
                  </div>
                }

                @if (mode() === 'edit') {
                  <form class="stack" (ngSubmit)="saveEdit()">
                    <textarea [(ngModel)]="draft" name="draft" rows="4" aria-label="Claim"></textarea>
                    <div class="row">
                      <button type="submit" class="primary" [disabled]="busy() || !draft.trim()">Save and approve</button>
                      <button type="button" class="ghost" (click)="mode.set('')">Cancel</button>
                    </div>
                  </form>
                } @else {
                  <p class="statement">{{ it['statement'] }}</p>
                }

                @if (it['check_note']) {
                  <p class="check-note muted">Check note: {{ it['check_note'] }}</p>
                }

                @if (it['kind'] === 'finding' && !fromTranscript()) {
                  @for (aim of list(it, 'paper_questions'); track String(aim['id'])) {
                    <p class="aim">Answers the paper’s aim: {{ aim['question'] }}
                      @if (aim['quote_text']) { <span class="muted">“{{ aim['quote_text'] }}”@if (aim['quote_page']) { · p. {{ aim['quote_page'] }} }</span> }
                    </p>
                  } @empty {
                    <p class="aim muted">No stated aim linked: this may be a side result.</p>
                  }
                }

                @for (o of openObjections(); track String(o['id'])) {
                  <div class="objection">
                    @if (objectionRefItem(o); as refIt) {
                      @if (o['who'] === 'contests') {
                        <span>⚠ Contested by: </span>
                        <button type="button" class="inline-claim-btn" (click)="inspectClaim(refIt)">“{{ refIt['statement'] }}”</button>
                      } @else {
                        <span>⚠ {{ o['who'] }}: {{ o['why'] }} — </span>
                        <button type="button" class="inline-claim-btn" (click)="inspectClaim(refIt)">“{{ refIt['statement'] }}”</button>
                      }
                    } @else {
                      <span>⚠ {{ o['who'] }}: {{ o['why'] }}</span>
                    }
                  </div>
                }
                @for (c of list(it, 'critiques'); track String(c['id'])) {
                  <p class="critique">Critique ({{ c['owner'] === 'human' ? 'yours' : 'AI' }}): {{ c['note'] }}</p>
                }
                @if (it['effective_check_state'] === 'expired') {
                  <p class="objection">↻ This changed after it was checked.</p>
                }

                @for (q of list(it, 'quotes'); track String(q['id'])) {
                  <button
                    type="button"
                    class="passage"
                    [class.active]="q['id'] === quoteId()"
                    [class.rejected-passage]="q['check_state'] === 'rejected'"
                    (click)="show(q)"
                  >
                    @if (q['label'] || q['check_state'] === 'rejected') {
                      <span class="passage-head">
                        @if (q['label']) { <span class="passage-label">{{ q['label'] }}</span> }
                        @if (q['check_state'] === 'rejected') {
                          <span class="passage-rejected-badge">⚠ Previously rejected passage — Approve will promote it</span>
                        }
                      </span>
                    }
                    <span class="passage-text">“{{ q['text'] }}”@if (q['page']) { <span class="mono muted"> · p. {{ q['page'] }}</span> }</span>
                    @if (q['note']) {
                      <span class="passage-note">Note: {{ q['note'] }}</span>
                    }
                    @if (q['check_state'] === 'rejected' && q['check_note']) {
                      <span class="passage-reject-reason">Rejection reason: {{ q['check_note'] }}</span>
                    }
                  </button>
                }

                @if (supportingBasis().length > 0) {
                  <div class="stack">
                    <strong>Rests on</strong>
                    @for (b of supportingBasis(); track String(b['id'])) {
                      <div class="basis">
                        <lk-check-badge [state]="String(b['effective_check_state'])" [retracted]="Boolean(b['retracted'])" />
                        <button type="button" class="basis-btn" (click)="inspectClaim(b)">
                          <span>{{ b['statement'] }}</span>
                          @for (c of list(b, 'critiques'); track String(c['id'])) { <em class="muted"> Critique: {{ c['note'] }}</em> }
                        </button>
                      </div>
                    }
                  </div>
                }

                @if (contestedByItems().length > 0) {
                  <div class="stack contested-section">
                    <strong>Contested by</strong>
                    @for (b of contestedByItems(); track String(b['id'])) {
                      <div class="basis contested">
                        <lk-check-badge [state]="String(b['effective_check_state'])" [retracted]="Boolean(b['retracted'])" />
                        <button type="button" class="basis-btn" (click)="inspectClaim(b)">
                          <span>{{ b['statement'] }}</span>
                          @for (c of list(b, 'critiques'); track String(c['id'])) { <em class="muted"> Critique: {{ c['note'] }}</em> }
                        </button>
                      </div>
                    }
                  </div>
                }
              } @else {
                <p class="muted">Loading…</p>
              }
            </div>

            @if (!loadError() && item() && (mode() === 'reject' || mode() === '')) {
              <div class="check-actions-bar">
                @if (mode() === 'reject') {
                  <form class="stack" (ngSubmit)="reject()">
                    <input type="text" [(ngModel)]="reason" name="reason" placeholder="Why is it wrong? The next extraction sees this." aria-label="Reason for rejecting" />
                    <div class="row">
                      <button type="submit" class="danger" [disabled]="busy() || !reason.trim()">Reject</button>
                      <button type="button" class="ghost" (click)="mode.set('')">Cancel</button>
                    </div>
                  </form>
                } @else {
                  <div class="row actions">
                    <button type="button" class="primary" [disabled]="busy()" (click)="approve()">
                      {{ openObjections().length > 0 ? '✓ Approve anyway' : '✓ Approve' }}
                    </button>
                    <button type="button" [disabled]="busy()" (click)="start('reject')">✗ Reject</button>
                    <button type="button" [disabled]="busy()" (click)="start('edit')">Edit</button>
                    <button type="button" class="ghost" [disabled]="busy()" (click)="next('skipped')">Skip</button>
                    @if (index() > 0) { <button type="button" class="ghost" [disabled]="busy()" (click)="goToIndex(index() - 1)">Previous</button> }
                  </div>
                }
              </div>
            }
          </aside>
        </div>
      }
    </div>
  `,
  styles: [`
    :host { display: block; height: 100%; min-height: 0; }
    .check-page { display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; }
    .check-head { flex: 0 0 auto; padding: 0.55rem 1rem; border-bottom: 1px solid var(--border); background: var(--surface); display: flex; flex-direction: column; gap: 0.3rem; }
    .check-head-main { gap: 0.5rem 0.85rem; flex-wrap: wrap; align-items: center; }
    .check-head-left { gap: 0.5rem; flex-wrap: wrap; align-items: baseline; min-width: 0; }
    .check-head-right { gap: 0.65rem; flex-wrap: wrap; align-items: center; margin-left: auto; }
    .check-title { overflow-wrap: break-word; }
    .check-progress { font-size: 0.86rem; }
    .check-subhint { font-size: 0.78rem; padding-left: 0.15rem; }
    .queue-wrap { position: relative; }
    .queue-toggle.active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
    .queue-popover {
      position: absolute;
      top: calc(100% + 6px);
      right: 0;
      z-index: 40;
      width: min(380px, calc(100vw - 2rem));
      max-height: min(65vh, 460px);
      overflow-y: auto;
      padding: 0.45rem;
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      background: var(--surface);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .queue-group { flex: 0 0 auto; display: flex; flex-direction: column; gap: 0.15rem; }
    .queue-group + .queue-group { padding-top: 0.4rem; border-top: 1px solid var(--border); }
    .queue-group-head { display: flex; align-items: baseline; justify-content: space-between; gap: 0.5rem; padding: 0.15rem 0.35rem; font-size: 0.76rem; font-weight: 600; color: var(--muted); }
    .queue-group-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .queue-group-cnt { flex: 0 0 auto; font-size: 0.72rem; }
    .queue-item {
      flex: 0 0 auto;
      display: flex;
      align-items: flex-start;
      justify-content: flex-start;
      gap: 0.45rem;
      width: 100%;
      min-height: auto;
      padding: 0.32rem 0.42rem;
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--text);
      font-size: 0.82rem;
      font-weight: 400;
      text-align: left;
      white-space: normal;
      cursor: pointer;
    }
    .queue-item:hover { background: var(--surface-2); }
    .queue-item.current { background: var(--accent-soft); border-color: var(--accent); font-weight: 550; }
    .queue-badge { flex: 0 0 auto; width: 1rem; text-align: center; font-weight: 700; color: var(--muted); }
    .queue-badge[data-outcome="current"] { color: var(--accent); }
    .queue-badge[data-outcome="approved"] { color: var(--ok-fg); }
    .queue-badge[data-outcome="rejected"] { color: var(--danger-fg); }
    .queue-badge[data-outcome="edited"] { color: var(--ok-fg); }
    .queue-badge[data-outcome="skipped"] { color: var(--warn-fg); }
    .queue-badge[data-outcome="missing"] { color: var(--muted); }
    .queue-stmt { flex: 1 1 0; min-width: 0; line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .hint { font-size: 0.8rem; }
    .check-body { flex: 1 1 auto; min-height: 0; display: flex; overflow: hidden; }
    .check-body.split-dragging { user-select: none; cursor: col-resize; }
    .check-left { flex: 0 0 var(--check-left-pct, 60%); min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
    .check-left lk-source-viewer { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
    .check-right { flex: 1 1 0%; min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; background: var(--surface); }
    .check-right-scroll { flex: 1 1 auto; min-height: 0; padding: 1rem; display: flex; flex-direction: column; gap: 0.7rem; overflow-y: auto; }
    .check-right-scroll > * { flex: 0 0 auto; }
    .check-actions-bar { flex: 0 0 auto; padding: 0.7rem 1rem; border-top: 1px solid var(--border); background: var(--surface); }
    .stack { display: flex; flex-direction: column; gap: 0.45rem; }
    .source-meta { font-size: 0.84rem; line-height: 1.35; overflow-wrap: anywhere; }
    .source-link { font-weight: 560; color: var(--accent); text-decoration: none; }
    .source-link:hover { text-decoration: underline; }
    .statement { margin: 0; font-size: 1.05rem; font-weight: 550; line-height: 1.5; overflow-wrap: anywhere; }
    .check-note { margin: 0; font-size: 0.84rem; overflow-wrap: anywhere; }
    .aim { margin: 0; font-size: 0.86rem; overflow-wrap: anywhere; }
    .objection { margin: 0; padding: 0.45rem 0.65rem; border-radius: var(--radius-sm); background: var(--warn-bg); color: var(--warn-fg); font-size: 0.88rem; overflow-wrap: anywhere; }
    .inline-claim-btn {
      display: inline;
      min-height: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      font-weight: 550;
      text-decoration: underline;
      text-align: left;
      cursor: pointer;
    }
    .passage {
      flex: 0 0 auto;
      display: flex;
      flex-direction: column;
      align-items: stretch;
      justify-content: flex-start;
      gap: 0.28rem;
      width: 100%;
      min-height: auto;
      height: auto;
      padding: 0.5rem 0.65rem;
      border: 0;
      border-left: 2px solid var(--border-strong);
      border-radius: 0 4px 4px 0;
      background: var(--surface-2);
      font-family: var(--font-read);
      font-size: 0.88rem;
      font-weight: 400;
      line-height: 1.48;
      text-align: left;
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .passage.active { border-left-color: var(--accent); }
    .passage.rejected-passage { border-left-color: var(--danger); background: var(--danger-bg); }
    .passage-head { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; font-family: var(--font-ui); }
    .passage-label {
      display: inline-block;
      padding: 0.06rem 0.42rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
      font-size: 0.72rem;
      font-weight: 600;
      text-transform: lowercase;
    }
    .passage-rejected-badge {
      display: inline-block;
      padding: 0.08rem 0.45rem;
      border-radius: 4px;
      background: var(--danger);
      color: #ffffff;
      font-size: 0.72rem;
      font-weight: 600;
    }
    .passage-text { display: block; }
    .passage-note { display: block; font-family: var(--font-ui); font-size: 0.8rem; color: var(--text); font-weight: 500; }
    .passage-reject-reason { display: block; font-family: var(--font-ui); font-size: 0.78rem; color: var(--danger-fg); }
    .basis { display: flex; gap: 0.45rem; align-items: baseline; font-size: 0.86rem; }
    .basis.contested { padding: 0.35rem 0.5rem; border-left: 2px solid var(--warn-fg); border-radius: 0 4px 4px 0; background: var(--warn-bg); color: var(--warn-fg); }
    .basis-btn {
      flex: 1 1 auto;
      min-height: 0;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      text-align: left;
      white-space: normal;
      cursor: pointer;
    }
    .basis-btn:hover { text-decoration: underline; }
    .load-err { padding: 0.75rem; border: 1px solid var(--danger); border-radius: var(--radius-sm); background: var(--danger-bg); color: var(--danger-fg); }
    .actions { flex-wrap: wrap; gap: 0.4rem; }
    .done { margin: 4rem auto; text-align: center; }
    @media (max-width: 860px) {
      .check-body { flex-direction: column; }
      .check-left, .check-right { flex: 1 1 50%; }
      .split-handle { display: none; }
      .check-right { border-top: 1px solid var(--border); }
    }
  `],
})
export class CheckComponent {
  private readonly api = inject(ApiService);
  private readonly citeModal = inject(CiteModalService);
  private readonly toast = inject(ToastService);
  readonly ws = inject(WorkspaceStateService, { optional: true });
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly params = toSignal(this.route.queryParamMap);
  readonly String = String;
  readonly kindLabel = kindLabel;
  readonly Boolean = Boolean;
  readonly splitStorageKey = 'litkit.check.leftPct';
  readonly splitDefaultPct = 60;
  readonly leftPanePct = signal<number>(readSplitPct(this.splitStorageKey, this.splitDefaultPct));
  readonly splitDragging = signal(false);

  readonly queueToggleBtn = viewChild<ElementRef<HTMLButtonElement>>('queueToggleBtn');

  readonly ids = computed(() => [...new Set((this.params()?.get('items') ?? '').split(',').filter(Boolean))], {
    equal: (a, b) => a.join() === b.join(),
  });
  readonly queueTitle = computed(() => truncateText(this.params()?.get('title') ?? '', 120, { trim: true, trimEnd: true }));
  readonly index = signal(0);
  readonly finished = computed(() => this.index() >= this.ids().length);
  readonly queueOpen = signal(false);
  private readonly queueMetaById = signal<Record<string, { sourceId: string; sourceTitle: string; statement: string }>>({});
  readonly queueEntries = computed<QueueEntry[]>(() => {
    const meta = this.queueMetaById();
    return this.ids().map((id, index) => {
      const m = meta[id];
      return {
        id,
        index,
        sourceId: m?.sourceId ?? '',
        sourceTitle: m?.sourceTitle ?? '',
        statement: m?.statement ?? '',
      };
    });
  });
  readonly queueGroups = computed<QueuePaperGroup[]>(() => {
    const byKey = new Map<string, QueuePaperGroup>();
    const groups: QueuePaperGroup[] = [];
    const outs = this.outcomes();
    for (const entry of this.queueEntries()) {
      const isMissing = outs[entry.id] === 'missing' && !entry.sourceId;
      const key = entry.sourceId || (isMissing ? '__missing__' : '__unlinked__');
      let g = byKey.get(key);
      if (!g) {
        g = {
          sourceKey: key,
          sourceTitle: entry.sourceTitle || (entry.sourceId ? entry.sourceId : isMissing ? 'Unavailable' : 'No paper attached'),
          entries: [],
        };
        byKey.set(key, g);
        groups.push(g);
      }
      g.entries.push(entry);
    }
    return groups;
  });
  private readonly paperQueueGroups = computed(
    () => this.queueGroups().filter((g) => g.sourceKey !== '__unlinked__' && g.sourceKey !== '__missing__'),
  );
  readonly paperCount = computed(() => this.paperQueueGroups().length);
  readonly currentPaperNumber = computed(() => {
    const id = this.ids()[this.index()];
    if (!id) return 0;
    const idx = this.paperQueueGroups().findIndex((g) => g.entries.some((e) => e.id === id));
    return idx >= 0 ? idx + 1 : 0;
  });
  readonly paperClaimPos = computed(() => {
    if (this.paperCount() <= 1) return '';
    const id = this.ids()[this.index()];
    if (!id) return '';
    const group = this.paperQueueGroups().find((g) => g.entries.some((e) => e.id === id));
    if (!group || group.entries.length <= 1) return '';
    const pos = group.entries.findIndex((e) => e.id === id) + 1;
    return pos > 0 ? `claim ${pos} of ${group.entries.length} in this paper` : '';
  });
  readonly item = signal<Rec | null>(null);
  readonly loadError = signal('');
  readonly supportingBasis = signal<Rec[]>([]);
  readonly contestingBasis = signal<Rec[]>([]);
  readonly refItems = signal<Record<string, Rec>>({});
  readonly source = signal<Rec | null>(null);
  readonly claimSource = signal<Rec | null>(null);
  readonly fromTranscript = computed(() => this.claimSource()?.['kind'] === 'transcript' || this.source()?.['kind'] === 'transcript');
  readonly quoteId = signal('');
  readonly jump = signal<SourceJumpTarget | null>(null);
  readonly mode = signal<'' | 'edit' | 'reject'>('');
  readonly busy = signal(false);
  readonly openObjections = computed(() => this.list(this.item() ?? {}, 'objections').filter((o) => !o['settled']));
  readonly contestedByItems = computed<Rec[]>(() => {
    const byId = new Map<string, Rec>();
    for (const b of this.contestingBasis()) {
      const id = String(b['id'] ?? '');
      if (id) byId.set(id, b);
    }
    for (const o of this.openObjections()) {
      if (o['who'] === 'contests') {
        const ref = this.objectionRefItem(o);
        if (ref) {
          const id = String(ref['id'] ?? '');
          if (id && !byId.has(id)) byId.set(id, ref);
        }
      }
    }
    return Array.from(byId.values());
  });
  readonly outcomes = signal<Record<string, Outcome>>({});
  readonly summary = computed(() => {
    const all = Object.values(this.outcomes());
    return (['approved', 'edited', 'rejected', 'skipped', 'missing'] as Outcome[])
      .map((o) => ({ o, n: all.filter((x) => x === o).length }))
      .filter((x) => x.n > 0)
      .map((x) => `${x.n} ${x.o}`)
      .join(' · ');
  });
  draft = '';
  reason = '';
  private seq = 0;
  private showSeq = 0;
  private queueSeq = 0;

  constructor() {
    effect(() => {
      const list = this.ids();
      untracked(() => {
        const rawAt = Number(this.params()?.get('at') ?? '0');
        const initialIdx = Number.isInteger(rawAt) && rawAt >= 0 && rawAt < list.length ? rawAt : 0;
        this.index.set(initialIdx);
        this.outcomes.set({});
        this.queueOpen.set(false);
        void this.loadQueueMeta(list);
      });
    });
    effect(() => {
      const id = this.ids()[this.index()];
      if (id) untracked(() => void this.load(id));
    });
  }

  async loadQueueMeta(list: string[] = this.ids()): Promise<void> {
    const seq = ++this.queueSeq;
    if (list.length <= 1) {
      this.queueMetaById.set({});
      return;
    }
    const idSet = new Set(list);
    try {
      const [itemsRes, sourcesRes] = await Promise.all([
        this.api.client.GET('/api/knowledge/items', { params: { query: { active_only: true } } }),
        this.api.client.GET('/api/sources', { params: { query: { include_manuscripts: false } } }),
      ]);
      if (seq !== this.queueSeq) return;
      const itemsRaw = Array.isArray(itemsRes.data) ? (itemsRes.data as Rec[]) : [];
      const sourcesRaw = Array.isArray(sourcesRes.data) ? (sourcesRes.data as Rec[]) : [];
      const sourceById = new Map<string, Rec>();
      for (const s of sourcesRaw) {
        const sid = String(s['id'] ?? '').trim();
        if (sid) sourceById.set(sid, s);
      }
      const next: Record<string, { sourceId: string; sourceTitle: string; statement: string }> = {};
      for (const it of itemsRaw) {
        const iid = String(it['id'] ?? '').trim();
        if (!iid || !idSet.has(iid)) continue;
        const quotes = this.list(it, 'quotes');
        const sourceId = String(
          it['source_id'] ?? it['about_source_id'] ?? quotes[0]?.['source_id'] ?? '',
        ).trim();
        const src = sourceId ? sourceById.get(sourceId) : undefined;
        const sourceTitle = String(
          it['source_title'] ?? src?.['title'] ?? src?.['slug'] ?? sourceId,
        ).trim();
        const statement = String(it['statement'] ?? '').trim();
        next[iid] = { sourceId, sourceTitle, statement };
      }
      this.queueMetaById.set(next);
    } catch {
      // Queue metadata is supplementary; keep single-item walkthrough working.
    }
  }

  toggleQueue(ev: Event): void {
    ev.stopPropagation();
    this.queueOpen.update((v) => !v);
  }

  entryBadgeKind(e: QueueEntry): 'current' | Outcome | 'pending' {
    if (e.index === this.index()) return 'current';
    return this.outcomes()[e.id] ?? 'pending';
  }

  entryBadgeSymbol(e: QueueEntry): string {
    return BADGE_META[this.entryBadgeKind(e)].symbol;
  }

  entryBadgeTitle(e: QueueEntry): string {
    return BADGE_META[this.entryBadgeKind(e)].title;
  }

  @HostListener('document:click')
  onDocClick(): void {
    if (this.queueOpen()) this.queueOpen.set(false);
  }

  list(rec: Rec, key: string): Rec[] { return (rec[key] as Rec[] | undefined) ?? []; }

  sourceByline(src: Rec | null): string {
    if (!src) return '';
    const authorLabel = formatAuthorsShort(src['authors'], { pairSep: ' & ', arrayOnly: true });
    const year = src['year'] ? String(src['year']) : '';
    return [authorLabel, year].filter(Boolean).join(', ');
  }

  private objectionRefId(o: Rec): string {
    const direct = String(o['ref'] ?? '').trim();
    if (direct && ITEM_ID_RE.test(direct)) return direct;
    const match = String(o['why'] ?? '').match(ITEM_ID_RE);
    return match ? match[0] : '';
  }

  objectionRefItem(o: Rec): Rec | null {
    const id = this.objectionRefId(o);
    return id ? (this.refItems()[id] ?? null) : null;
  }

  inspectClaim(claim: Rec): void {
    const quotes = this.list(claim, 'quotes');
    if (quotes.length > 0) {
      void this.show(quotes[0]);
      return;
    }
    const id = String(claim['id'] ?? '');
    if (id) this.citeModal.openItem(id);
  }

  @HostListener('window:keydown', ['$event'])
  onKey(ev: KeyboardEvent): void {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (typeof document !== 'undefined' && document.querySelector('[role="dialog"]')) return;
    if (this.queueOpen()) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        this.queueOpen.set(false);
        queueMicrotask(() => this.queueToggleBtn()?.nativeElement.focus());
      }
      return;
    }
    if (ev.key === 'Escape' && this.mode()) {
      ev.preventDefault();
      this.mode.set('');
      return;
    }
    const el = ev.target as HTMLElement | null;
    if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.repeat || this.busy() || this.mode() || this.finished() || !this.item()) return;
    if (el?.closest('input, textarea, select, [contenteditable], [role="dialog"]')) return;
    const key = ev.key.toLowerCase();
    const act = {
      a: () => void this.approve(),
      r: () => this.start('reject'),
      e: () => this.start('edit'),
      s: () => this.next('skipped'),
      p: () => { if (this.index() > 0) this.goToIndex(this.index() - 1); },
    }[key];
    if (!act) return;
    ev.preventDefault();
    act();
  }

  retryLoad(): void {
    const id = this.ids()[this.index()];
    if (id) void this.load(id);
  }

  private async load(id: string): Promise<void> {
    const seq = ++this.seq;
    ++this.showSeq;
    this.item.set(null);
    this.loadError.set('');
    this.supportingBasis.set([]);
    this.contestingBasis.set([]);
    this.refItems.set({});
    this.claimSource.set(null);
    this.mode.set('');
    try {
      const res = await this.api.client.GET('/api/knowledge/items/{item_id}', { params: { path: { item_id: id } } });
      if (seq !== this.seq) return;
      if (res.error) {
        if (res.response.status === 404) {
          this.queueMetaById.update((prev) => ({
            ...prev,
            [id]: {
              sourceId: prev[id]?.sourceId ?? '',
              sourceTitle: prev[id]?.sourceTitle ?? '',
              statement: prev[id]?.statement || 'Claim removed or unavailable',
            },
          }));
          this.recordOutcome(id, 'missing');
          if (this.ids()[this.index()] === id) {
            this.navigateToIndex(this.index() + 1);
          }
        } else {
          const msg = extractError(res.error, 'Could not load the claim');
          this.loadError.set(msg);
          this.toast.show(msg, 'error');
        }
        return;
      }
      const it = res.data as Rec;
      const quote = this.list(it, 'quotes')[0];
      if (quote) {
        await this.show(quote, seq);
        if (seq !== this.seq) return;
        this.claimSource.set(this.source());
      } else {
        this.source.set(null);
        const itemSourceId = String(it['source_id'] ?? it['about_source_id'] ?? '').trim();
        if (itemSourceId) {
          const sRes = await this.api.client.GET('/api/sources/{ref}', { params: { path: { ref: itemSourceId } } });
          if (seq !== this.seq) return;
          this.claimSource.set((sRes.data as Rec | undefined) ?? null);
        }
      }

      const loaded = await this.fetchRelatedItems(it, seq);
      if (!loaded) return;
      this.syncQueueMeta(id, it, quote);
      this.item.set(it);
    } catch (err) {
      if (seq !== this.seq) return;
      const msg = extractError(err, 'Could not load the claim');
      this.loadError.set(msg);
      this.toast.show(msg, 'error');
    }
  }

  private async fetchRelatedItems(it: Rec, seq: number): Promise<boolean> {
    const rels = this.list(it, 'relations');
    const supportIds = rels.filter((r) => r['rel'] === 'supports').map((r) => String(r['dst_item_id'] ?? '')).filter(Boolean);
    const contestIds = rels.filter((r) => r['rel'] === 'contests').map((r) => String(r['dst_item_id'] ?? '')).filter(Boolean);
    const objRefIds = this.list(it, 'objections')
      .filter((o) => !o['settled'])
      .map((o) => this.objectionRefId(o))
      .filter(Boolean);
    const allIds = [...new Set([...supportIds, ...contestIds, ...objRefIds])];
    const fetched = await Promise.allSettled(
      allIds.map((rid) => this.api.client.GET('/api/knowledge/items/{item_id}', { params: { path: { item_id: rid } } })),
    );
    if (seq !== this.seq) return false;
    const byId: Record<string, Rec> = {};
    for (let i = 0; i < allIds.length; i++) {
      const resItem = fetched[i];
      const data = resItem.status === 'fulfilled' ? (resItem.value.data as Rec | undefined) : undefined;
      if (data) byId[allIds[i]] = data;
    }
    this.refItems.set(byId);
    this.supportingBasis.set(supportIds.map((rid) => byId[rid]).filter((x): x is Rec => Boolean(x)));
    this.contestingBasis.set(contestIds.map((rid) => byId[rid]).filter((x): x is Rec => Boolean(x)));
    return true;
  }

  private syncQueueMeta(id: string, it: Rec, quote: Rec | undefined): void {
    const loadedSrc = this.claimSource();
    const loadedSourceId = String(
      loadedSrc?.['id'] ?? it['source_id'] ?? it['about_source_id'] ?? quote?.['source_id'] ?? '',
    ).trim();
    const loadedSourceTitle = String(
      loadedSrc?.['title'] ?? loadedSrc?.['slug'] ?? it['source_title'] ?? loadedSourceId,
    ).trim();
    const loadedStatement = String(it['statement'] ?? '').trim();
    this.queueMetaById.update((prev) => {
      const cur = prev[id];
      const nextSourceId = cur?.sourceId || loadedSourceId;
      const nextSourceTitle = cur?.sourceTitle || loadedSourceTitle;
      const nextStatement = loadedStatement || cur?.statement || '';
      if (cur && cur.sourceId === nextSourceId && cur.sourceTitle === nextSourceTitle && cur.statement === nextStatement) {
        return prev;
      }
      return {
        ...prev,
        [id]: {
          sourceId: nextSourceId,
          sourceTitle: nextSourceTitle,
          statement: nextStatement,
        },
      };
    });
  }

  private jumpSeq = 0;

  async show(q: Rec, seq = this.seq): Promise<void> {
    const myShowSeq = ++this.showSeq;
    const sid = String(q['source_id']);
    if (this.source()?.['id'] !== sid) {
      try {
        const res = await this.api.client.GET('/api/sources/{ref}', { params: { path: { ref: sid } } });
        if (seq !== this.seq || myShowSeq !== this.showSeq) return;
        if (res.error || !res.data) {
          this.source.set(null);
          this.toast.show(extractError(res.error, 'Could not load source'), 'error');
          return;
        }
        this.source.set(res.data as Rec);
      } catch {
        if (seq !== this.seq || myShowSeq !== this.showSeq) return;
        this.source.set(null);
        this.toast.show('Could not load source', 'error');
        return;
      }
    }
    if (seq !== this.seq || myShowSeq !== this.showSeq) return;
    this.quoteId.set(String(q['id']));
    let line = 0;
    try {
      line = Number((JSON.parse(String(q['lines_json'] || 'null')) as number[] | null)?.[0] ?? 0);
    } catch {
      line = 0;
    }
    this.jump.set({ line: line || null, page: Number(q['page'] ?? 0) || null, quote: String(q['text'] ?? ''), seq: ++this.jumpSeq });
  }

  start(mode: 'edit' | 'reject'): void {
    this.draft = String(this.item()?.['statement'] ?? '');
    this.reason = '';
    this.mode.set(mode);
    setTimeout(() => document.querySelector<HTMLElement>('.check-right textarea, .check-right input')?.focus());
  }

  private navigateToIndex(idx: number): void {
    this.queueOpen.set(false);
    this.index.set(idx);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { at: idx > 0 ? idx : null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  private recordOutcome(id: string, outcome: Outcome): void {
    if (!id) return;
    this.outcomes.update((o) => {
      if (outcome === 'skipped' && o[id] && TERMINAL_OUTCOMES.has(o[id])) {
        return o;
      }
      return { ...o, [id]: outcome };
    });
  }

  goToIndex(idx: number): void {
    if (this.busy()) return;
    this.navigateToIndex(idx);
  }

  next(outcome?: Outcome): void {
    if (this.busy()) return;
    const id = this.ids()[this.index()];
    if (outcome && id) this.recordOutcome(id, outcome);
    this.navigateToIndex(this.index() + 1);
  }

  approve(): Promise<void> { return this.verdict({ verdict: 'accept', note: '', settle_objections: this.openObjections().length > 0 }, 'approved'); }

  async reject(): Promise<void> {
    if (this.reason.trim()) await this.verdict({ verdict: 'reject', note: this.reason.trim(), settle_objections: false }, 'rejected');
  }

  private isCurrentItem(id: string, seq: number): boolean {
    return seq === this.seq && String(this.item()?.['id'] ?? '') === id;
  }

  async saveEdit(): Promise<void> {
    const statement = this.draft.trim();
    if (!statement || this.busy()) return;
    const id = String(this.item()?.['id'] ?? '');
    if (!id) return;
    const seq = this.seq;
    this.busy.set(true);
    try {
      const res = await this.api.client.PATCH('/api/knowledge/items/{item_id}', { params: { path: { item_id: id } }, body: { statement } });
      if (!this.isCurrentItem(id, seq)) return;
      if (res.error) { this.toast.show(extractError(res.error, 'Could not save the change'), 'error'); return; }
      this.queueMetaById.update((prev) => ({
        ...prev,
        [id]: {
          sourceId: prev[id]?.sourceId ?? '',
          sourceTitle: prev[id]?.sourceTitle ?? '',
          statement,
        },
      }));
      const updatedSig = (res.data as Rec | undefined)?.['current_sig'] ? String((res.data as Rec)['current_sig']) : null;
      await this.submitVerdict(
        id,
        seq,
        { verdict: 'accept', note: '', settle_objections: this.openObjections().length > 0 },
        'edited',
        updatedSig,
      );
    } catch (err) {
      if (!this.isCurrentItem(id, seq)) return;
      this.toast.show(extractError(err, 'Could not save the change'), 'error');
    } finally {
      this.busy.set(false);
    }
  }

  private async verdict(
    body: { verdict: 'accept' | 'reject'; note: string; settle_objections: boolean },
    outcome: Outcome,
  ): Promise<void> {
    if (this.busy()) return;
    const cur = this.item();
    const id = String(cur?.['id'] ?? '');
    if (!id) return;
    const seq = this.seq;
    const expectedSig = cur?.['current_sig'] ? String(cur['current_sig']) : null;
    this.busy.set(true);
    try {
      await this.submitVerdict(id, seq, body, outcome, expectedSig);
    } finally {
      this.busy.set(false);
    }
  }

  private async submitVerdict(
    id: string,
    seq: number,
    body: { verdict: 'accept' | 'reject'; note: string; settle_objections: boolean },
    outcome: Outcome,
    expectedSig: string | null,
  ): Promise<void> {
    try {
      const res = await this.api.client.POST('/api/knowledge/items/{item_id}/check', {
        params: { path: { item_id: id } },
        body: { ...body, expected_sig: expectedSig },
      });
      if (!this.isCurrentItem(id, seq)) return;
      if (res.error) {
        if (res.response.status === 409) {
          this.toast.show('This claim changed while you were reading it — reloaded.', 'error');
          if (this.ids()[this.index()] === id) void this.load(id);
        } else {
          this.toast.show(extractError(res.error, 'Could not save the check'), 'error');
        }
        return;
      }
      this.recordOutcome(id, outcome);
      if (this.ids()[this.index()] === id) {
        this.navigateToIndex(this.index() + 1);
      }
    } catch (err) {
      if (!this.isCurrentItem(id, seq)) return;
      this.toast.show(extractError(err, 'Could not save the check'), 'error');
    }
  }

  leave(): void {
    const back = this.params()?.get('back') ?? '';
    void this.router.navigateByUrl(
      back.startsWith('/') && !back.startsWith('//') && !back.startsWith('/check') ? back : '/desk',
    );
  }
}

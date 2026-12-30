import { Component, computed, effect, inject, input, linkedSignal, output, signal, untracked, viewChild } from '@angular/core';
import { ApiService } from '../core/api.service';
import type { ChatVizEvent } from '../core/chat-panel-helpers';
import { CiteModalService } from '../core/cite-modal.service';
import { EventsService, watchEventsTables } from '../core/events.service';
import { ToastService } from '../core/toast.service';
import { extractError } from '../core/ui-utils';
import { type VizPanel, toPanels } from '../core/viz-model';
import { ExportMenuComponent } from './export-menu.component';
import { VizViewComponent } from './viz-view.component';

export type { ChatVizEvent } from '../core/chat-panel-helpers';

/** Inline interactive visualization or proposal-review card inside a chat reply. */
@Component({
  selector: 'lk-chat-viz-card',
  standalone: true,
  imports: [ExportMenuComponent, VizViewComponent],
  template: `
    <div class="viz-card" [class.proposed]="isProposed()" [class.collapsed]="!expanded()">
      <div class="viz-card-head">
        <div class="viz-card-title-row">
          <button
            type="button"
            class="ghost sm toggle-btn"
            (click)="expanded.set(!expanded())"
            [attr.aria-expanded]="expanded()"
            [title]="expanded() ? 'Collapse figure' : 'Show figure'"
          >
            {{ expanded() ? '▾' : '▸' }}
          </button>
          <span class="viz-badge" [class.badge-prop]="isProposed()">
            {{ badgeText() }}
          </span>
          <strong class="viz-title">{{ displayTitle() }}</strong>
          @if (vizKind()) {
            <span class="chip kind-chip">{{ vizKind() }}</span>
          }
          @if (isProposed() && proposalStatus() !== 'open') {
            <span class="chip status-chip" [class.accepted]="proposalStatus() === 'accepted'">
              {{ proposalStatus() === 'accepted' ? (savedCopySlug() ? 'Saved as copy ✓' : 'Applied ✓') : 'Dismissed' }}
            </span>
          }
          @if (!isProposed() && ownerLabel()) {
            <span class="chip owner-chip">{{ ownerLabel() }}</span>
          }
        </div>

        <div class="viz-card-actions">
          @if (canOpenFullscreen()) {
            <button
              type="button"
              class="ghost sm"
              (click)="openFullscreen()"
              title="Open visualization in full screen"
              aria-label="Open visualization in full screen"
            >
              Full screen
            </button>
          }
          @if (isProposed() && proposalStatus() === 'open') {
            @if (!error()) {
              <button
                type="button"
                class="primary sm"
                [disabled]="busy()"
                (click)="applyProposal()"
                title="Apply this proposed update to the human-owned figure"
              >
                {{ busy() ? 'Applying…' : 'Apply' }}
              </button>
              <button
                type="button"
                class="ghost sm"
                [disabled]="busy()"
                (click)="applyProposalAsCopy()"
                title="Save this proposed update as a separate copy"
              >
                Save as copy
              </button>
              <button
                type="button"
                class="ghost sm"
                [disabled]="busy()"
                (click)="dismissProposal()"
              >
                Dismiss
              </button>
            }
          } @else if (!isProposed() || proposalStatus() === 'accepted') {
            <button
              type="button"
              class="ghost sm"
              (click)="linkToChat.emit('viz:' + activeSlug())"
              title="Attach this figure to chat to refine or add to it"
            >
              Refine
            </button>
            <button
              type="button"
              class="ghost sm"
              (click)="openViz.emit(activeSlug())"
              title="Open figure"
            >
              Open
            </button>
            @if (showInsertInNote() && vizScope() !== 'grading') {
              <button
                type="button"
                class="ghost sm"
                (click)="insertInNote.emit(activeSlug())"
                title="Insert [[viz:slug]] into the active note"
              >
                → Note
              </button>
            }
            @if (showCopyLink() && vizScope() !== 'grading') {
              <button
                type="button"
                class="ghost sm"
                (click)="copyEmbed()"
                title="Copy [[viz:slug]] for pasting into any note"
              >
                Copy link
              </button>
            }
            @if (vizId()) {
              <lk-export-menu
                kind="viz"
                [entityId]="vizId()"
                [includeSvg]="true"
                [includeZip]="true"
                [compact]="true"
              />
            }
          }
        </div>
      </div>

      @if (summaryText()) {
        <div class="viz-card-sub muted">{{ summaryText() }}</div>
      }

      @if (expanded()) {
        <div class="viz-card-body">
          @if (error()) {
            <p class="muted mb-0">{{ error() }}</p>
          } @else if (panels(); as p) {
            <lk-viz-view [panels]="p" [vizTitle]="displayTitle()" [showFullscreenButton]="false" [grading]="vizScope() === 'grading'" (openRecord)="cite.openVizRecord($event, vizScope() === 'grading')" />
          } @else {
            <p class="muted mb-0">Loading figure…</p>
          }
        </div>
      }
    </div>
  `,
  styles: [`
    .viz-card {
      margin: 0.65rem 0;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      overflow: hidden;
    }
    .viz-card.proposed {
      border-color: var(--accent);
      background: color-mix(in srgb, var(--accent-soft) 35%, var(--surface));
    }
    .viz-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.4rem;
      padding: 0.45rem 0.6rem;
      background: var(--surface-2);
      border-bottom: 1px solid var(--border);
    }
    .viz-card.collapsed .viz-card-head { border-bottom: 0; }
    .viz-card-title-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.35rem;
      min-width: 0;
    }
    .toggle-btn { min-height: 22px; padding: 0 0.3rem; }
    .viz-badge {
      font-size: 0.7rem;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      padding: 0.08rem 0.4rem;
      border-radius: 4px;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .viz-badge.badge-prop {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: var(--accent);
    }
    .viz-title {
      font-size: 0.88rem;
      color: var(--text);
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .kind-chip, .owner-chip, .status-chip { font-size: 0.71rem; }
    .status-chip.accepted { color: var(--ok-fg, #15803d); }
    .viz-card-actions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.25rem;
    }
    .viz-card-sub {
      padding: 0.3rem 0.65rem;
      font-size: 0.78rem;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
    }
    .viz-card.collapsed .viz-card-sub { border-bottom: 0; }
    .viz-card-body {
      padding: 0.65rem;
      background: var(--surface);
    }
  `],
})
export class ChatVizCardComponent {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  protected readonly cite = inject(CiteModalService);

  readonly event = input.required<ChatVizEvent>();
  readonly collapsedByDefault = input<boolean>(false);
  readonly showInsertInNote = input<boolean>(false);
  readonly showCopyLink = input<boolean>(true);

  readonly openViz = output<string>();
  readonly insertInNote = output<string>();
  readonly linkToChat = output<string>();

  readonly expanded = linkedSignal<boolean, boolean>({
    source: this.collapsedByDefault,
    computation: (collapsed) => !collapsed,
  });

  readonly panels = signal<VizPanel[] | null>(null);
  readonly error = signal('');
  readonly busy = signal(false);
  readonly loadedTitle = signal('');
  readonly vizId = signal('');
  readonly vizKind = signal('');
  readonly vizScope = signal<'research' | 'grading'>('research');
  readonly owner = signal('');
  readonly proposalStatus = signal<'open' | 'accepted' | 'dismissed'>('open');
  readonly proposalSummary = signal('');
  readonly savedCopySlug = signal('');
  private readonly vizView = viewChild(VizViewComponent);
  private readonly pendingFullscreen = signal(false);
  private seq = 0;

  readonly canOpenFullscreen = computed(() => !this.error() && (this.panels()?.length ?? 0) > 0);

  readonly isProposed = computed(() => this.event().action === 'proposed' && Boolean(this.event().proposal_id));

  readonly activeSlug = computed(() => this.savedCopySlug() || this.event().slug);

  readonly displayTitle = computed(() => this.loadedTitle() || this.event().title || this.activeSlug());

  readonly badgeText = computed(() => {
    const act = this.event().action;
    if (act === 'proposed') return 'Proposed update';
    if (act === 'created') return 'New figure';
    if (act === 'updated') return 'Updated figure';
    return 'Figure';
  });

  readonly ownerLabel = computed(() => {
    const o = this.owner() || this.event().owner || '';
    if (o === 'human') return 'Human';
    if (o === 'agent') return 'AI';
    return '';
  });

  readonly summaryText = computed(() => this.proposalSummary() || this.event().summary || '');

  constructor() {
    let lastKey = '';
    effect(() => {
      const ev = this.event();
      const key = `${ev.action}:${ev.slug}:${ev.proposal_id || ''}`;
      if (key === lastKey) return;
      lastKey = key;
      this.seq++;
      untracked(() => {
        this.error.set('');
        this.panels.set(null);
        this.pendingFullscreen.set(false);
        this.savedCopySlug.set('');
        this.loadedTitle.set('');
        this.vizId.set('');
        this.vizKind.set('');
        this.vizScope.set('research');
        this.owner.set('');
        this.proposalStatus.set('open');
        this.proposalSummary.set('');
        void this.load(ev);
      });
    });

    effect(() => {
      if (!this.pendingFullscreen()) return;
      if (!this.expanded() || !this.canOpenFullscreen()) {
        untracked(() => this.pendingFullscreen.set(false));
        return;
      }
      const view = this.vizView();
      if (view) {
        untracked(() => {
          this.pendingFullscreen.set(false);
          view.openFullscreen();
        });
      }
    });

    watchEventsTables(this.events, new Set(['visualizations', 'proposals']), () => {
      void this.load(this.event());
    });
  }

  private async load(ev: ChatVizEvent): Promise<void> {
    const seq = ++this.seq;
    try {
      if (ev.action === 'proposed' && ev.proposal_id) {
        const res = await this.api.client.GET('/api/proposals/{proposal_id}/preview', {
          params: { path: { proposal_id: ev.proposal_id } },
        });
        if (seq !== this.seq) return;
        if (res.error || !res.data) {
          this.panels.set(null);
          this.error.set(extractError(res.error, 'Could not load proposed update preview'));
          return;
        }
        const data = res.data as Record<string, unknown>;
        const layout = data['layout'] as Record<string, unknown> | undefined;
        const spec = data['spec'] as Record<string, unknown> | undefined;
        this.error.set('');
        this.loadedTitle.set(String(data['proposed_title'] || data['current_title'] || ev.slug));
        this.vizKind.set(String(spec?.['kind'] || ''));
        this.vizScope.set(String(data['scope'] || '') === 'grading' ? 'grading' : 'research');
        const st = String(data['status'] || 'open');
        const nextStatus = st === 'accepted' || st === 'dismissed' ? st : 'open';
        this.proposalStatus.set(nextStatus);
        this.proposalSummary.set(String(data['summary'] || data['reason'] || ''));
        this.panels.set(layout ? toPanels(layout) : null);
        if (nextStatus === 'accepted' && !this.vizId()) {
          await this.resolveVizId(this.activeSlug(), seq);
        }
        return;
      }

      const res = await this.api.client.GET('/api/synthesis/viz/{slug}', {
        params: { path: { slug: ev.slug } },
      });
      if (seq !== this.seq) return;
      if (res.error || !res.data) {
        this.panels.set(null);
        this.error.set(extractError(res.error, 'Figure could not be loaded'));
        return;
      }
      const data = res.data as Record<string, unknown>;
      const meta = (data['meta'] as Record<string, unknown> | undefined) ?? {};
      const spec = (data['spec'] as Record<string, unknown> | undefined) ?? {};
      const layout = data['layout'] as Record<string, unknown> | undefined;
      this.error.set('');
      this.loadedTitle.set(String(meta['title'] || ev.slug));
      this.vizId.set(String(meta['id'] || ''));
      this.vizScope.set(String(meta['scope'] || '') === 'grading' ? 'grading' : 'research');
      this.owner.set(String(meta['owner'] || ''));
      this.vizKind.set(String(spec['kind'] || ''));
      this.panels.set(layout ? toPanels(layout) : null);
    } catch (err) {
      if (seq !== this.seq) return;
      this.panels.set(null);
      this.error.set(extractError(err, 'Figure could not be loaded'));
    }
  }

  private async resolveVizId(slug: string, seq: number): Promise<void> {
    if (!slug) return;
    try {
      const res = await this.api.client.GET('/api/synthesis/viz/{slug}', {
        params: { path: { slug } },
      });
      if (seq !== this.seq || res.error || !res.data) return;
      const meta = ((res.data as Record<string, unknown>)['meta'] as Record<string, unknown> | undefined) ?? {};
      const id = String(meta['id'] || '');
      if (id) this.vizId.set(id);
      this.vizScope.set(String(meta['scope'] || '') === 'grading' ? 'grading' : 'research');
    } catch {
      // Non-fatal: Export menu stays hidden if metadata lookup fails
    }
  }

  private async runProposalAction(
    fallbackErr: string,
    run: (
      pid: string,
      slug: string,
      seq: number,
    ) => Promise<{ error?: unknown; missingData?: boolean; onSuccess?: () => Promise<void> | void }>,
  ): Promise<void> {
    const ev = this.event();
    const pid = ev.proposal_id;
    if (!pid || this.busy()) return;
    const seq = this.seq;
    this.busy.set(true);
    try {
      const outcome = await run(pid, ev.slug, seq);
      if (outcome.error || outcome.missingData) {
        this.toast.show(extractError(outcome.error, fallbackErr), 'error');
        return;
      }
      if (this.event().proposal_id === pid) {
        await outcome.onSuccess?.();
      }
    } catch (err) {
      this.toast.show(extractError(err, fallbackErr), 'error');
    } finally {
      this.busy.set(false);
    }
  }

  applyProposal(): Promise<void> {
    return this.runProposalAction('Could not apply figure update', async (pid, slug, seq) => {
      const res = await this.api.client.POST('/api/proposals/{proposal_id}/accept', {
        params: { path: { proposal_id: pid } },
      });
      return {
        error: res.error,
        onSuccess: async () => {
          this.proposalStatus.set('accepted');
          this.toast.show(`Applied update to ${slug}`, 'success');
          await this.resolveVizId(slug, seq);
        },
      };
    });
  }

  applyProposalAsCopy(): Promise<void> {
    return this.runProposalAction('Could not save figure copy', async (pid) => {
      const res = await this.api.client.POST('/api/proposals/{proposal_id}/apply-copy', {
        params: { path: { proposal_id: pid } },
        body: {},
      });
      return {
        error: res.error,
        missingData: !res.data,
        onSuccess: () => {
          const viz = ((res.data as Record<string, unknown>)['viz'] as Record<string, unknown> | undefined) ?? {};
          const copySlug = String(viz['slug'] || '');
          if (copySlug) this.savedCopySlug.set(copySlug);
          if (viz['id']) this.vizId.set(String(viz['id']));
          this.proposalStatus.set('accepted');
          this.toast.show(copySlug ? `Saved copy as ${copySlug}` : 'Saved copy', 'success');
          if (copySlug) this.openViz.emit(copySlug);
        },
      };
    });
  }

  dismissProposal(): Promise<void> {
    return this.runProposalAction('Could not dismiss proposal', async (pid) => {
      const res = await this.api.client.POST('/api/proposals/{proposal_id}/dismiss', {
        params: { path: { proposal_id: pid } },
      });
      return {
        error: res.error,
        onSuccess: () => {
          this.proposalStatus.set('dismissed');
          this.expanded.set(false);
          this.toast.show('Proposed figure update dismissed', 'info');
        },
      };
    });
  }

  openFullscreen(): void {
    if (!this.canOpenFullscreen()) return;
    const view = this.vizView();
    if (view) {
      this.pendingFullscreen.set(false);
      view.openFullscreen();
      return;
    }
    this.expanded.set(true);
    this.pendingFullscreen.set(true);
  }

  copyEmbed(): void {
    void this.toast.copy(`[[viz:${this.activeSlug()}]]`, 'Copied. Paste it on a line of its own in a note.');
  }
}

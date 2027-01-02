import { Component, input, output } from '@angular/core';
import { shortModelName } from '../../core/ui-utils';

@Component({
  selector: 'lk-collections-proposed-papers',
  standalone: true,
  template: `
    <section class="card proposed-card" aria-label="AI-proposed additions">
      <div class="row between proposed-head">
        <div class="minw0">
          <div class="row proposed-title-row">
            <h2>AI-Proposed Additions</h2>
            <span class="chip proposed-count mono">{{ proposedSources().length }}</span>
          </div>
          <p class="muted tiny-txt mb-0">
            Suggested for this collection. Preview in the reader overlay, approve to add, or exclude.
          </p>
        </div>
      </div>

      <div class="proposed-list">
        @for (src of proposedSources(); track proposalTrackKey(src)) {
          @let busy = busyState(src);
          @let title = String(src['title'] || src['slug'] || 'Source');
          @let targetName = String(src['target_collection_name'] || col()['name'] || '');
          <article class="proposed-row">
            <div class="proposed-main">
              <div class="proposed-item-head">
                <button
                  type="button"
                  class="link-btn proposed-title"
                  (click)="openReader.emit(src)"
                  [attr.title]="'Preview ' + title + ' in reader overlay'"
                >
                  {{ title }}
                </button>
                @if (src['direct_target'] === false && targetName) {
                  <span
                    class="chip sub-target-chip"
                    [title]="'Proposed for sub-collection: ' + String(src['target_collection_path'] || targetName)"
                  >
                    → {{ targetName }}
                  </span>
                }
              </div>

              <div class="muted meta-line">
                {{ paperMetaFn()(src) }}
                @if (venueYearFn()(src) !== '—') {
                  <span> · {{ venueYearFn()(src) }}</span>
                }
                @if (src['proposed_model'] || src['proposed_actor']) {
                  <span class="mono"> · {{ shortModel(String(src['proposed_model'] || src['proposed_actor'])) }}</span>
                }
              </div>

              @if (proposedReason(src); as reason) {
                <div class="proposed-reason">{{ reason }}</div>
              }
            </div>

            <div class="proposed-actions">
              <button
                type="button"
                class="sm"
                (click)="openReader.emit(src)"
                [attr.aria-label]="'Open ' + title + ' in reader overlay'"
                title="Preview in reader overlay"
              >
                Reader
              </button>
              <button
                type="button"
                class="primary sm"
                [disabled]="Boolean(busy)"
                (click)="approve.emit(src)"
                [attr.aria-label]="'Approve adding ' + title + ' to ' + targetName"
                [title]="'Approve adding to ' + targetName"
              >
                {{ busy === 'approve' ? 'Approving…' : '✓ Approve' }}
              </button>
              <button
                type="button"
                class="ghost sm danger-text"
                [disabled]="Boolean(busy)"
                (click)="exclude.emit(src)"
                [attr.aria-label]="'Exclude ' + title + ' from ' + targetName"
                [title]="'Exclude from ' + targetName"
              >
                {{ busy === 'exclude' ? 'Excluding…' : 'Exclude' }}
              </button>
            </div>
          </article>
        }
      </div>
    </section>
  `,
  styles: [`
    :host { display: block; }
    .proposed-card {
      padding: 0.9rem 1.05rem;
      border-left: 3px solid var(--accent);
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
    }
    .proposed-head { align-items: flex-start; gap: 0.5rem 0.75rem; flex-wrap: wrap; }
    .proposed-title-row { gap: 0.45rem; align-items: center; margin-bottom: 0.15rem; }
    .proposed-title-row h2 { margin: 0; font-size: 1rem; }
    .proposed-count {
      background: var(--warn-bg);
      color: var(--warn-fg);
      border-color: transparent;
      font-weight: 600;
    }
    .minw0 { min-width: 0; }
    .tiny-txt { font-size: 0.76rem; }
    .proposed-list { display: flex; flex-direction: column; }
    .proposed-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.6rem 1rem;
      padding: 0.7rem 0;
      border-top: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .proposed-row:first-child { border-top: 0; padding-top: 0.1rem; }
    .proposed-row:last-child { padding-bottom: 0.1rem; }
    .proposed-main { flex: 1 1 320px; min-width: 0; }
    .proposed-item-head {
      display: flex;
      align-items: baseline;
      gap: 0.45rem;
      flex-wrap: wrap;
    }
    .proposed-title {
      font-weight: 560;
      font-size: 0.92rem;
      color: var(--text);
      text-align: left;
      padding: 0;
      min-height: 0;
      line-height: 1.35;
      overflow-wrap: break-word;
    }
    .proposed-title:hover { color: var(--accent); text-decoration: underline; }
    .sub-target-chip {
      font-size: 0.72rem;
      background: var(--accent-soft);
      color: var(--accent);
      border-color: transparent;
    }
    .meta-line { font-size: 0.78rem; margin-top: 0.14rem; overflow-wrap: break-word; }
    .proposed-reason {
      margin-top: 0.35rem;
      border-left: 2px solid var(--border-strong);
      padding-left: 0.5rem;
      font-size: 0.82rem;
      line-height: 1.45;
      color: var(--text);
      opacity: 0.9;
      overflow-wrap: break-word;
    }
    .proposed-actions {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      flex: 0 0 auto;
      flex-wrap: wrap;
    }
  `],
})
export class CollectionsProposedPapersComponent {
  readonly String = String;
  readonly Boolean = Boolean;
  readonly shortModel = shortModelName;

  readonly col = input.required<Record<string, unknown>>();
  readonly proposedSources = input<Record<string, unknown>[]>([]);
  readonly busyProposals = input<Readonly<Record<string, 'approve' | 'exclude'>>>({});
  readonly paperMetaFn = input<(src: Record<string, unknown>) => string>(() => '');
  readonly venueYearFn = input<(src: Record<string, unknown>) => string>(() => '—');

  readonly openReader = output<Record<string, unknown>>();
  readonly approve = output<Record<string, unknown>>();
  readonly exclude = output<Record<string, unknown>>();

  proposalKey(src: Record<string, unknown>): string {
    const pid = String(src['proposal_id'] ?? '');
    const tcid = String(src['target_collection_id'] || this.col()['id'] || '');
    return `${pid}:${tcid}`;
  }

  proposalTrackKey(src: Record<string, unknown>): string {
    return `${this.proposalKey(src)}:${String(src['id'] ?? '')}`;
  }

  busyState(src: Record<string, unknown>): 'approve' | 'exclude' | undefined {
    return this.busyProposals()[this.proposalKey(src)];
  }

  proposedReason(src: Record<string, unknown>): string {
    return String(src['proposed_reason'] ?? '').trim();
  }
}

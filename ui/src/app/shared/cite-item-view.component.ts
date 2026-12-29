import { Component, input, output } from '@angular/core';
import { CheckBadgeComponent } from './check-badge.component';
import { OwnerBadgeComponent } from './owner-badge.component';

export interface CiteItemDetailRow {
  key: string;
  label: string;
  value: string;
}

@Component({
  selector: 'lk-cite-item-view',
  standalone: true,
  imports: [OwnerBadgeComponent, CheckBadgeComponent],
  template: `
    @let it = item();
    <div class="row item-badges">
      <span class="chip">{{ kindText() }}</span>
      <lk-owner-badge
        [owner]="String(it['owner'] || 'agent')"
        [originActor]="it['origin_actor'] ? String(it['origin_actor']) : null"
        [originModel]="it['origin_model'] ? String(it['origin_model']) : null"
        [approvedAt]="it['approved_at'] ? String(it['approved_at']) : null"
        [showAudit]="true"
      />
      <lk-check-badge
        [state]="String(it['effective_check_state'] || it['check_state'] || 'unchecked')"
        [retracted]="Boolean(it['retracted'])"
      />
      @if (it['stance']) {
        <span class="chip">{{ it['stance'] }}</span>
      }
    </div>

    <p class="prose item-stmt" [class.retracted]="Boolean(it['retracted'])">{{ it['statement'] }}</p>

    @if (details().length > 0) {
      <div class="meta-grid">
        @for (d of details(); track d.key) {
          <div class="meta-kv">
            <span class="muted">{{ d.label }}</span>
            <span>{{ d.value }}</span>
          </div>
        }
      </div>
    }

    @if (answeringItems().length > 0) {
      <h3>Answering Findings &amp; Claims</h3>
      <div class="entity-list">
        @for (ans of answeringItems(); track ans['id']) {
          <button type="button" class="entity-row" (click)="openItem.emit(String(ans['id']))">
            <span class="entity-title">{{ ans['statement'] }}</span>
            <span class="mono muted">{{ ans['id'] }} · {{ formatKind()(ans) }}</span>
          </button>
        }
      </div>
    }

    @if (paperCoverage().length > 0) {
      <h3>Source Coverage</h3>
      <div class="entity-list">
        @for (cov of paperCoverage(); track cov['source_id']) {
          <button type="button" class="entity-row" (click)="openSource.emit(String(cov['source_slug'] || cov['source_id']))">
            <span class="entity-title">{{ cov['source_title'] || cov['source_slug'] }}</span>
            <span class="chip">{{ cov['coverage'] }}</span>
          </button>
        }
      </div>
    }

    @if (relations().length > 0) {
      <h3>Relations</h3>
      <div class="row">
        @for (rel of relations(); track $index) {
          <button
            type="button"
            class="chip rel-btn mono"
            (click)="openItem.emit(String(rel['src_item_id'] === it['id'] ? rel['dst_item_id'] : rel['src_item_id']))"
          >
            {{ rel['rel'] }} → {{ rel['src_item_id'] === it['id'] ? rel['dst_item_id'] : rel['src_item_id'] }}
          </button>
        }
      </div>
    }

    @if (quotes().length > 0) {
      <h3>Backing Verbatim Quotes</h3>
      <div class="quote-list">
        @for (q of quotes(); track q['id']) {
          <div class="quote-card">
            <p class="prose">“{{ q['text'] }}”</p>
            <div class="row between quote-meta">
              <span class="mono muted">{{ q['id'] }} · {{ q['source_id'] }}@if (q['page']) { · {{ q['page_ref'] || 'p. ' + q['page'] }}}</span>
              <button
                type="button"
                class="ghost sm"
                (click)="inspectQuote.emit({ sourceId: String(q['source_id']), page: q['page'] ? Number(q['page']) : 1, quote: String(q['text'] || '') })"
              >
                View page →
              </button>
            </div>
          </div>
        }
      </div>
    } @else if (it['kind'] !== 'question') {
      <p class="muted">No verbatim backing quotes attached.</p>
    }
  `,
  styles: [`
    :host { display: flex; flex-direction: column; gap: 0.85rem; }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 0.5rem;
      padding: 0.65rem 0.85rem;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .meta-kv { display: flex; flex-direction: column; gap: 0.1rem; font-size: 0.84rem; }
    .entity-list { display: flex; flex-direction: column; gap: 0.4rem; }
    .entity-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      width: 100%;
      padding: 0.5rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      text-align: left;
      white-space: normal;
      min-height: 0;
    }
    .entity-row:hover { border-color: var(--accent); background: var(--hover); }
    .entity-title { font-size: 0.88rem; font-weight: 520; color: var(--text); }
    .rel-btn { cursor: pointer; }
    .rel-btn:hover { border-color: var(--accent); color: var(--accent); }
    .item-badges { gap: 0.45rem; }
    .item-stmt { font-size: 1.04rem; margin: 0; }
    .quote-list { display: flex; flex-direction: column; gap: 0.65rem; }
    .quote-card {
      padding: 0.7rem 0.9rem;
      border: 1px solid var(--border);
      border-left: 3px solid var(--accent);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
    }
    .quote-card p { margin: 0 0 0.45rem; }
    .quote-meta { font-size: var(--text-xs, 0.79rem); }
  `],
})
export class CiteItemViewComponent {
  readonly String = String;
  readonly Number = Number;
  readonly Boolean = Boolean;

  readonly item = input.required<Record<string, unknown>>();
  readonly kindText = input.required<string>();
  readonly formatKind = input.required<(item: Record<string, unknown>) => string>();
  readonly details = input<CiteItemDetailRow[]>([]);
  readonly answeringItems = input<Record<string, unknown>[]>([]);
  readonly paperCoverage = input<Record<string, unknown>[]>([]);
  readonly relations = input<Record<string, unknown>[]>([]);
  readonly quotes = input<Record<string, unknown>[]>([]);

  readonly openItem = output<string>();
  readonly openSource = output<string>();
  readonly inspectQuote = output<{ sourceId: string; page: number; quote: string }>();
}

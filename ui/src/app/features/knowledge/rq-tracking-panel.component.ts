import { Component, inject, input, output } from '@angular/core';
import { CiteModalService } from '../../core/cite-modal.service';
import { truncateText } from '../../core/ui-utils';
import { ExportMenuComponent } from '../../shared/export-menu.component';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';
import { ComparisonComponent } from './comparison.component';
import type { RqTrackingEntry } from './knowledge-helpers';

@Component({
  selector: 'lk-rq-tracking-panel',
  standalone: true,
  imports: [OwnerBadgeComponent, ExportMenuComponent, ComparisonComponent],
  template: `
    <section class="card rq-panel">
      <div class="row between">
        <button
          type="button"
          class="link-btn rq-panel-toggle"
          [attr.aria-expanded]="expanded()"
          (click)="toggleExpanded.emit()"
        >
          <span>{{ expanded() ? '▾' : '▸' }} RQ Tracking &amp; Comparisons</span>
          <span class="tab-count">{{ rqModeA().length }} vault@if (rqModeB().length > 0) { · {{ rqModeB().length }} source}</span>
        </button>
        <div class="row nowrap">
          @if (claimKind() !== 'question') {
            <button type="button" class="ghost sm" (click)="filterRqs.emit()">Filter RQs</button>
          }
          <lk-export-menu kind="rq-tracking" [compact]="true" />
        </div>
      </div>

      @if (expanded()) {
        <div class="rq-panel-body stack mt-sm">
          @for (entry of rqModeA(); track entry.id) {
            <section class="rq-card" [attr.data-rq-card]="entry.id">
              <div class="row between mb-xs">
                <button type="button" class="link-btn prose" (click)="openClaim.emit(entry.id)">
                  {{ entry.statement }}
                </button>
                <div class="row nowrap">
                  <span class="mono muted">{{ entry.id }}</span>
                  <lk-owner-badge [owner]="entry.owner" />
                </div>
              </div>
              <div class="muted tiny-hint mb-xs">
                {{ entry.answeringIds.length }} answering item{{ entry.answeringIds.length === 1 ? '' : 's' }} ·
                {{ entry.coverage.length }} source coverage record{{ entry.coverage.length === 1 ? '' : 's' }}
              </div>

              @for (group of answerGroupsFn()(entry); track group.title) {
                <div class="sub-section">
                  <h3>{{ group.title }}</h3>
                  @for (it of group.items; track it['id']) {
                    <div class="answer-row">
                      <button type="button" class="link-btn prose" (click)="cite.openItem(String(it['id']))">{{ it['statement'] }}</button>
                      <div class="muted sub-meta">
                        @if (String(it['claim_type'] || '').trim()) { <span class="chip">{{ displayKindFn()(it) }}</span> }
                        @if (it['source_id']) { {{ sourceSlugFn()(String(it['source_id'])) }} · }
                        @if (it['kind'] === 'finding') { {{ aimTextFn()(it) }} · }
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
                      <div class="muted sub-meta">{{ sourceSlugFn()(String(q['source_id'])) }}@if (q['speaker']) { · {{ q['speaker'] }} }</div>
                    </div>
                  }
                </div>
              }
              <div class="row rq-actions">
                <button type="button" class="sm" [disabled]="mutating()" title="Reads every source without an answer for this question yet" (click)="findAnswers.emit(entry.id)">Find answers in all sources</button>
                <button type="button" class="sm" [attr.aria-expanded]="compareRq() === entry.id" title="Compare methods or custom claim types for this question" (click)="toggleCompare.emit(entry.id)">Compare candidates</button>
              </div>
              @if (compareRq() === entry.id) {
                <lk-comparison [rqId]="entry.id" [items]="items()" [methods]="methods()" (openMap)="openMap.emit($event)" />
              }
            </section>
          }

          @if (rqModeA().length > 0 && matchingSources().length > 0) {
            <details class="sub-details">
              <summary>Per-Source Coverage Matrix ({{ matchingSources().length }} sources × {{ rqModeA().length }} RQs)</summary>
              <div class="table-wrap mt-xs">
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
                          <button type="button" class="link-btn" (click)="openPaper.emit(String(src['slug']))">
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
            </details>
          }

          @if (rqModeB().length > 0) {
            <details class="sub-details">
              <summary>Sources' Own Research Questions ({{ rqModeB().length }})</summary>
              <div class="stack-xs mt-xs">
                @for (pq of rqModeB(); track pq['id']) {
                  <div class="sub-row">
                    <button type="button" class="link-btn" (click)="cite.openSource(sourceSlugFn()(String(pq['source_id'])))">
                      {{ sourceSlugFn()(String(pq['source_id'])) }}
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
            </details>
          }
        </div>
      }
    </section>
  `,
  styles: [`
    .rq-panel { padding: 0.65rem 0.9rem; margin-bottom: 0.7rem; }
    .rq-panel-toggle { display: inline-flex; align-items: center; gap: 0.45rem; font-weight: 600; font-size: 0.88rem; color: var(--text); }
    .tab-count { font-size: 0.72rem; padding: 0.04rem 0.36rem; border-radius: 999px; background: var(--surface-2); color: var(--muted); }
    .rq-card { padding: 0.65rem 0.8rem; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); }
    .sub-details { padding-top: 0.45rem; border-top: 1px solid var(--border); }
    .sub-details summary { cursor: pointer; font-weight: 550; font-size: 0.85rem; }
    .rq-passage { display: block; text-align: left; font-size: 0.88rem; font-weight: 400; }
    .answer-row { padding: 0.32rem 0; }
    .rq-actions { margin-top: 0.4rem; gap: 0.4rem; flex-wrap: wrap; }
    .sub-section { padding-top: 0.55rem; border-top: 1px solid var(--border); }
    .sub-row { padding: 0.4rem 0; border-top: 1px solid var(--border); }
    .sub-row:first-child { border-top: 0; padding-top: 0; }
    .tiny-hint { font-size: 0.78rem; }
    .cov-pill { display: inline-flex; padding: 0.1rem 0.48rem; border-radius: 999px; font-size: 0.74rem; font-weight: 550; text-transform: capitalize; }
    .cov-addressed { background: var(--ok-bg); color: var(--ok-fg); }
    .cov-not_read { background: transparent; color: var(--muted); }
    .cov-not_addressed { background: var(--surface-2); color: var(--muted); }
  `],
})
export class RqTrackingPanelComponent {
  readonly cite = inject(CiteModalService);
  readonly String = String;
  readonly truncate = truncateText;

  readonly expanded = input<boolean>(false);
  readonly claimKind = input<string>('all');
  readonly mutating = input<boolean>(false);
  readonly compareRq = input<string>('');
  readonly rqModeA = input<RqTrackingEntry[]>([]);
  readonly rqModeB = input<Record<string, unknown>[]>([]);
  readonly matchingSources = input<Record<string, unknown>[]>([]);
  readonly items = input<Record<string, unknown>[]>([]);
  readonly methods = input<Record<string, unknown>[]>([]);

  readonly answerGroupsFn = input<(entry: RqTrackingEntry) => Array<{ title: string; items: Record<string, unknown>[] }>>(() => []);
  readonly displayKindFn = input<(it: Record<string, unknown>) => string>(() => '');
  readonly sourceSlugFn = input<(id: string) => string>((id) => id);
  readonly aimTextFn = input<(it: Record<string, unknown>) => string>(() => '');

  readonly toggleExpanded = output<void>();
  readonly filterRqs = output<void>();
  readonly openClaim = output<string>();
  readonly findAnswers = output<string>();
  readonly toggleCompare = output<string>();
  readonly openMap = output<string>();
  readonly openPaper = output<string>();

  claimCritiques(claim: Record<string, unknown>): Record<string, unknown>[] {
    return (claim['critiques'] as Record<string, unknown>[] | undefined) ?? [];
  }

  rqPaperCoverage(entry: { coverage: Record<string, unknown>[] }, sourceId: string): 'addressed' | 'not_addressed' | 'not_read' {
    const hit = entry.coverage.find((c) => String(c['source_id']) === sourceId);
    return hit ? (hit['coverage'] === 'addressed' ? 'addressed' : 'not_addressed') : 'not_read';
  }
}

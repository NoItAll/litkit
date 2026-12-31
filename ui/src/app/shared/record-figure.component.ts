import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { ApiService } from '../core/api.service';
import { CiteModalService } from '../core/cite-modal.service';
import { type Comparison, VALUE_LABELS, basisText, compareTypeLabel, resultText } from '../core/comparison';
import { EventsService, watchEventsTables } from '../core/events.service';
import { extractError } from '../core/ui-utils';
import { type VizPanel, toPanels } from '../core/viz-model';
import { WorkspaceStateService } from '../core/workspace-state.service';
import { CheckBadgeComponent } from './check-badge.component';
import { EvidenceMapComponent } from './evidence-map.component';
import { VizViewComponent } from './viz-view.component';

const PAGES = { map: ['/knowledge', 'viz'], viz: ['/synth'], compare: ['/knowledge', 'claims'] };
const WATCHED = {
  viz: ['visualizations'],
  compare: ['compare_rows', 'compare_columns', 'compare_cells', 'compare_evidence', 'items', 'quotes', 'item_relations', 'methods'],
};

/** Draws `map:<item or source>`, `compare:<rq>` or `viz:<slug>` from the records as they are now, read-only. */
@Component({
  selector: 'lk-record-figure',
  standalone: true,
  imports: [CheckBadgeComponent, EvidenceMapComponent, VizViewComponent],
  template: `
    <figure>
      @if (error()) {
        <p class="muted">{{ target() }}: {{ error() }}</p>
      } @else if (kind() === 'map') {
        <lk-evidence-map [root]="ref()" (openRecord)="cite.openTarget($event)" (start)="open($event)" />
      } @else if (panels(); as p) {
        <lk-viz-view [panels]="p" [vizTitle]="caption()" [grading]="vizScope() === 'grading'" (openRecord)="cite.openVizRecord($event, vizScope() === 'grading')" />
      } @else if (tables(); as list) {
        @for (t of list; track t.type) {
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{{ tableTypeLabel(t.type) }}</th>
                  @for (c of t.capabilities; track c.id) {
                    <th>{{ c.name }}@if (c.essential) { ★ }@if (c.mixed_conditions) { <span class="warn">Not directly comparable</span> }</th>
                  }
                </tr>
              </thead>
              <tbody>
                @for (r of t.candidates; track r.id) {
                  <tr>
                    <th scope="row">{{ r.name }}</th>
                    @for (c of t.capabilities; track c.id) {
                      <td>
                        @if (r.cells[c.id]; as x) {
                          <strong>{{ valueLabels[x.value] }}</strong> {{ basisText(x) }}
                          <lk-check-badge [state]="x.check_state" />
                          @for (e of x.evidence; track e.id) {
                            <button type="button" class="link-btn" [title]="e.text" (click)="cite.openTarget(e.id)">{{ resultText(e) || e.source_slug || e.text }}</button>
                          }
                        } @else { <span class="muted">Open</span> }
                      </td>
                    }
                  </tr>
                }
              </tbody>
            </table>
          </div>
        } @empty { <p class="muted">This comparison is still empty.</p> }
      } @else {
        <p class="muted">Loading…</p>
      }
      @if (knownKind()) {
        <figcaption class="muted">
          {{ caption() }}
          <button type="button" class="link-btn" (click)="open(ref())">
            {{ kind() === 'viz' ? 'Open in Synth' : 'Open in Knowledge' }}
          </button>
        </figcaption>
      }
    </figure>
  `,
  styles: [`
    figure { margin: 0.8rem 0; font-family: var(--font-ui); font-size: 0.88rem; }
    figcaption { margin-top: 0.35rem; font-size: 0.82rem; }
    th { text-transform: none; letter-spacing: 0; vertical-align: top; }
    th[scope='row'] { min-width: 11rem; font-size: 0.88rem; font-weight: 500; color: var(--text); text-align: left; }
    td { min-width: 8rem; vertical-align: top; }
    td .link-btn { display: block; font-size: 0.82rem; font-weight: 400; text-align: left; }
    .warn { display: block; font-weight: 400; color: var(--warn-fg); }
  `],
})
export class RecordFigureComponent {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly router = inject(Router);
  private readonly ws = inject(WorkspaceStateService, { optional: true });
  readonly cite = inject(CiteModalService);

  readonly target = input.required<string>();
  readonly kind = computed(() => this.target().split(':', 1)[0].toLowerCase() as keyof typeof PAGES);
  readonly knownKind = computed(() => Object.prototype.hasOwnProperty.call(PAGES, this.kind()));
  readonly ref = computed(() => this.target().slice(this.target().indexOf(':') + 1).trim());

  readonly valueLabels = VALUE_LABELS;
  readonly basisText = basisText;
  readonly resultText = resultText;
  readonly error = signal('');
  readonly caption = signal('');
  readonly vizScope = signal<'research' | 'grading'>('research');
  readonly panels = signal<VizPanel[] | null>(null);
  private readonly comparison = signal<Comparison | null>(null);
  readonly tables = computed(() => this.comparison()?.tables.filter((t) => t.candidates.length > 0) ?? null);
  private seq = 0;

  tableTypeLabel(type: string): string {
    return compareTypeLabel(type, this.ws?.customClaimTypes?.());
  }

  constructor() {
    let shown = '';
    effect(() => {
      const [target, kind, ref] = [this.target(), this.kind(), this.ref()];
      if (shown !== target) {
        shown = target;
        this.seq++;
        untracked(() => this.resetState());
      }
      if (kind === 'map') return; // the map loads itself
      if (kind !== 'viz' && kind !== 'compare') {
        untracked(() => this.error.set('unknown figure kind'));
        return;
      }
      untracked(() => void this.load(kind, ref));
    });

    watchEventsTables(
      this.events,
      (changed) => {
        const kind = this.kind();
        return (kind === 'viz' || kind === 'compare') && changed.some((t) => WATCHED[kind].includes(t));
      },
      () => {
        const kind = this.kind();
        if (kind === 'viz' || kind === 'compare') {
          void this.load(kind, this.ref());
        }
      },
    );
  }

  private resetState(): void {
    this.error.set('');
    this.caption.set('');
    this.vizScope.set('research');
    this.panels.set(null);
    this.comparison.set(null);
  }

  private async load(kind: 'viz' | 'compare', ref: string): Promise<void> {
    const seq = ++this.seq;
    try {
      const res = kind === 'viz'
        ? await this.api.client.GET('/api/synthesis/viz/{slug}', { params: { path: { slug: ref } } })
        : await this.api.client.GET('/api/comparisons/{rq_id}', { params: { path: { rq_id: ref } } });
      if (seq !== this.seq) return;
      if (res.error || !res.data) {
        this.resetState();
        this.error.set(extractError(res.error, 'could not be loaded'));
        return;
      }
      this.error.set('');
      const data = res.data as Record<string, unknown>;
      if (kind === 'viz') {
        this.comparison.set(null);
        const meta = (data['meta'] as Record<string, unknown> | undefined) ?? {};
        this.vizScope.set(String(meta['scope'] || '') === 'grading' ? 'grading' : 'research');
        this.panels.set(toPanels(data['layout'] as Record<string, unknown>));
        this.caption.set(String(meta['title'] ?? ''));
      } else {
        this.panels.set(null);
        this.comparison.set(data as unknown as Comparison);
        this.caption.set(String(data['question']));
      }
    } catch (err) {
      if (seq !== this.seq) return;
      this.resetState();
      this.error.set(extractError(err, 'could not be loaded'));
    }
  }

  open(ref: string): void {
    const kind = this.kind();
    const route = this.knownKind() ? PAGES[kind] : undefined;
    if (!route) return;
    this.cite.close();
    const paramKey = kind === 'compare' ? 'item' : kind;
    void this.router.navigate(route, { queryParams: { [paramKey]: ref } });
  }
}

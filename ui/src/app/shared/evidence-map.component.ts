import { Component, ElementRef, afterRenderEffect, computed, effect, inject, input, linkedSignal, output, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../core/api.service';
import { EventsService, watchEventsTables } from '../core/events.service';
import { type EvidenceMap, MAP_KINDS, type MapView, customClaimTypeColor, mapPanel } from '../core/evidence-map';
import { ToastService } from '../core/toast.service';
import { extractError, formatClaimTypeSlug, scrollIntoViewRespectingMotion } from '../core/ui-utils';
import { WorkspaceStateService } from '../core/workspace-state.service';
import { VizViewComponent } from './viz-view.component';

const MAP_TABLES = new Set(['items', 'item_quotes', 'item_relations', 'item_objections', 'quotes', 'sources']);

/** Distinct impact palette for "What would I lose?" so classes never resemble finding-teal (U5-20). */
export const IMPACT_COLORS = {
  root: '#D97706',
  loses: '#DC2626',
  keeps: '#2563EB',
  unaffected: '#94A3B8',
} as const;

/** What a claim, question or source rests on, and what rests on it. Drawn from existing records, read-only. */
@Component({
  selector: 'lk-evidence-map',
  standalone: true,
  imports: [FormsModule, VizViewComponent],
  template: `
    <div class="card stack">
      <div class="row between">
        <h2 class="mb-0">Evidence map</h2>
        <div class="row">
          @if (also().length === 0) {
            <button type="button" class="sm" [class.primary]="loss()" [attr.aria-pressed]="loss()" (click)="toggleLoss()">
              What would I lose?
            </button>
            <button type="button" class="sm ghost" title="Paste it on a line of its own in a note: the map is drawn there and stays current" (click)="copyLink()">Copy for a note</button>
          }
        </div>
      </div>
      @if (error()) {
        <p class="error">{{ error() }}</p>
      }
      @if (data(); as d) {
        <div class="row filters">
          @if (loss()) {
            <span class="legend-item"><span class="swatch" [style.background]="impactColors.root"></span>Start</span>
            <span class="legend-item"><span class="swatch" [style.background]="impactColors.loses"></span>Would lose all support</span>
            <span class="legend-item"><span class="swatch" [style.background]="impactColors.keeps"></span>Would keep other support</span>
            <span class="legend-item"><span class="swatch" [style.background]="impactColors.unaffected"></span>Unaffected</span>
          } @else {
            @for (k of kinds(); track k.id) {
              <button type="button" class="sm ghost" [class.off]="hiddenKinds().has(k.id)" [attr.aria-pressed]="!hiddenKinds().has(k.id)"
                (click)="toggleKind(k.id)">
                <span class="swatch" [style.background]="k.color"></span>{{ k.label }}
              </button>
            }
          }
          <select aria-label="Filter by check" [ngModel]="checked()" (ngModelChange)="checked.set($event)">
            <option value="all">All claims</option>
            <option value="checked">Only ✓</option>
            <option value="open">Not ✓</option>
          </select>
          <label class="check-inline">
            <input type="checkbox" [ngModel]="disagreements()" (ngModelChange)="disagreements.set($event)" /> Disagreements
          </label>
          <label class="check-inline">
            From year <input type="number" class="year" [ngModel]="fromYear()" (ngModelChange)="fromYear.set($event)" />
          </label>
        </div>

        <lk-viz-view [panels]="panels()" vizTitle="Evidence Map" [sourceRefs]="sourceRefs()" [actions]="actions" (openRecord)="openRecord.emit($event)" />

        <p class="muted mb-0">
          Arrows run from evidence to what rests on it. Dashed red lines join claims that disagree.
          @if (d.hidden > 0) {
            {{ d.hidden }} more not shown.
          }
        </p>

        @if (loss()) {
          <section #lossEl class="loss" aria-live="polite">
            @if (d.support.loses.length + d.support.keeps.length === 0) {
              <p class="mb-0">No other claim rests on this.</p>
            }
            @for (g of lossGroups(); track g.label) {
              <h3 class="mb-0"><span class="swatch" [style.background]="g.color"></span>{{ g.label }} ({{ g.claims.length }})</h3>
              <ul class="mb-0">
                @for (c of g.claims; track c.id) {
                  <li><button type="button" class="link-btn" (click)="openRecord.emit(c.id)">{{ c.statement }}</button></li>
                }
              </ul>
            }
          </section>
        }
      } @else if (!error()) {
        <p class="muted">Loading…</p>
      }
    </div>
  `,
  styles: [`
    :host { display: block; font-family: var(--font-ui); }
    .filters { flex-wrap: wrap; gap: 0.4rem 0.6rem; font-size: 0.85rem; }
    .filters select, .filters input { font-size: inherit; }
    .legend-item { display: inline-flex; align-items: center; font-weight: 500; }
    .off { opacity: 0.4; text-decoration: line-through; }
    .swatch { display: inline-block; width: 0.7rem; height: 0.7rem; border-radius: 2px; margin-right: 0.35rem; }
    .year { width: 5.5rem; }
    .loss { display: grid; gap: 0.45rem; max-height: 320px; overflow: auto; }
  `],
})
export class EvidenceMapComponent {
  private readonly api = inject(ApiService);
  private readonly events = inject(EventsService);
  private readonly toast = inject(ToastService);
  private readonly ws = inject(WorkspaceStateService, { optional: true });

  /** Item id, or source id or slug. */
  readonly root = input.required<string>();
  /** Further items to start from, such as everything a chat reply cites. */
  readonly also = input<string[]>([]);
  readonly sourceRefs = input<ReadonlySet<string>>(new Set());
  readonly openRecord = output<string>();
  readonly start = output<string>();

  protected readonly impactColors = IMPACT_COLORS;
  private readonly lossEl = viewChild<ElementRef<HTMLElement>>('lossEl');
  private readonly lossScrollTick = signal(0);

  protected readonly data = signal<EvidenceMap | null>(null);
  protected readonly error = signal('');
  private readonly expanded = linkedSignal<{ root: string; also: string[] }, string[]>({
    source: () => ({ root: this.root(), also: this.also() }), computation: ({ also }) => also,
  });

  protected readonly hiddenKinds = signal<ReadonlySet<string>>(new Set());
  protected readonly checked = signal<MapView['checked']>('all');
  protected readonly disagreements = signal(true);
  protected readonly fromYear = signal<number | null>(null);
  protected readonly loss = signal(false);

  protected readonly kinds = computed(() => {
    const nodes = this.data()?.nodes ?? [];
    const customTypes = this.ws?.customClaimTypes() ?? [];
    const presentBase = new Set<string>();
    const presentCustom = new Set<string>();
    for (const n of nodes) {
      const ct = (n.claim_type ?? '').trim().toLowerCase();
      if (ct) presentCustom.add(ct);
      else presentBase.add(n.kind);
    }
    const base = Object.entries(MAP_KINDS)
      .filter(([id]) => presentBase.has(id))
      .map(([id, k]) => ({ id, ...k }));
    const custom = [...presentCustom]
      .sort()
      .map((slug) => ({
        id: `custom:${slug}`,
        label: formatClaimTypeSlug(slug, customTypes),
        color: customClaimTypeColor(slug),
      }));
    return [...base, ...custom];
  });

  protected readonly panels = computed(() => {
    const data = this.data();
    if (!data) return [];
    const base = mapPanel(data, {
      hiddenKinds: this.hiddenKinds(), checked: this.checked(), disagreements: this.disagreements(), fromYear: this.fromYear(), loss: this.loss(),
    }, this.ws?.customClaimTypes());
    if (!this.loss() || !base.graph) return [base];
    const loses = new Set(data.support.loses.map((c) => c.id));
    const keeps = new Set(data.support.keeps.map((c) => c.id));
    return [{
      ...base,
      graph: {
        ...base.graph,
        nodes: base.graph.nodes.map((n) => ({
          ...n,
          color: n.id === data.root
            ? IMPACT_COLORS.root
            : loses.has(n.id)
              ? IMPACT_COLORS.loses
              : keeps.has(n.id)
                ? IMPACT_COLORS.keeps
                : IMPACT_COLORS.unaffected,
        })),
      },
    }];
  });

  protected readonly lossGroups = computed(() => {
    const s = this.data()?.support;
    return [
      { label: 'Would lose all support', color: IMPACT_COLORS.loses, claims: s?.loses ?? [] },
      { label: 'Would keep other support', color: IMPACT_COLORS.keeps, claims: s?.keeps ?? [] },
    ].filter((g) => g.claims.length > 0);
  });

  protected readonly actions = (id: string): { label: string; run: () => void }[] => {
    const data = this.data();
    const node = data?.nodes.find((n) => n.id === id);
    if (!data || !node) return [];
    return [
      ...(node.more ? [{ label: `Show ${node.more} more`, run: () => this.expanded.update((e) => [...e, id]) }] : []),
      ...(id === data.root ? [] : [{ label: 'Map from here', run: () => this.start.emit(id) }]),
    ];
  };

  private seq = 0;

  constructor() {
    effect(() => {
      const [root, expand] = [this.root(), this.expanded()];
      untracked(() => void this.load(root, expand));
    });
    watchEventsTables(this.events, MAP_TABLES, () => {
      void this.load(this.root(), this.expanded());
    });

    let lastLossTick = 0;
    afterRenderEffect(() => {
      const tick = this.lossScrollTick();
      const el = this.lossEl()?.nativeElement;
      if (!el || tick === lastLossTick) return;
      lastLossTick = tick;
      scrollIntoViewRespectingMotion(el, { block: 'nearest' });
    });
  }

  protected toggleLoss(): void {
    const next = !this.loss();
    this.loss.set(next);
    if (next) this.lossScrollTick.update((n) => n + 1);
  }

  protected async copyLink(): Promise<void> {
    await this.toast.copy(`[[map:${this.root()}]]`, 'Copied. Paste it on a line of its own in a note.');
  }

  protected toggleKind(id: string): void {
    this.hiddenKinds.update((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  private async load(root: string, expand: string[]): Promise<void> {
    const seq = ++this.seq;
    try {
      const res = await this.api.client.GET('/api/knowledge/map', { params: { query: { root, expand } } });
      if (seq !== this.seq) return;
      this.error.set(res.error ? extractError(res.error, 'The map could not be loaded') : '');
      this.data.set(res.error ? null : (res.data as unknown as EvidenceMap));
    } catch (err) {
      if (seq !== this.seq) return;
      const msg = extractError(err, 'The map could not be loaded');
      this.error.set(msg);
      this.data.set(null);
      this.toast.show(msg, 'error');
    }
  }
}

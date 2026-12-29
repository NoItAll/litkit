import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { VenueFacet } from '../core/source-filter';

/**
 * Collapsible metadata & collection filter panel shared by Library (Papers) and Knowledge views.
 * Supports optional feature-specific controls via `[panelTop]`, `[gridExtra]`, and `[panelFooter]` content slots.
 */
@Component({
  selector: 'lk-source-meta-filter-panel',
  standalone: true,
  imports: [FormsModule],
  template: `
    <div class="card meta-filter-panel">
      <ng-content select="[panelTop]" />

      @if (showCollections() && collections().length > 0) {
        <div class="mf-collections">
          <div class="row between mb-xs">
            <span class="label">Collections</span>
            @if (activeCollections().size > 1) {
              <div class="seg col-mode" role="group" aria-label="Collection match mode">
                <button
                  type="button"
                  [class.active]="colMatchMode() === 'any'"
                  (click)="colMatchModeChange.emit('any')"
                >Any</button>
                <button
                  type="button"
                  [class.active]="colMatchMode() === 'all'"
                  (click)="colMatchModeChange.emit('all')"
                >All</button>
              </div>
            }
          </div>
          <div class="row col-pills-wrap">
            @for (c of collections(); track String(c['id'])) {
              <button
                type="button"
                class="pill"
                [class.active]="activeCollections().has(String(c['name']))"
                (click)="toggleCollection.emit(String(c['name']))"
                [title]="String(c['path'] || c['name']) + (c['description'] ? ' — ' + c['description'] : '')"
              >
                {{ c['path'] || c['name'] }}
              </button>
            }
          </div>
        </div>
      }

      <div class="meta-filter-grid">
        @if (showKindFilter()) {
          <div class="mf-block">
            <span class="label">Source kind</span>
            <div class="seg" role="group" aria-label="Filter by source kind">
              <button type="button" [class.active]="sourceKind() === 'all'" (click)="sourceKindChange.emit('all')">All</button>
              <button type="button" [class.active]="sourceKind() === 'paper'" (click)="sourceKindChange.emit('paper')">Papers</button>
              <button type="button" [class.active]="sourceKind() === 'transcript'" (click)="sourceKindChange.emit('transcript')">Transcripts</button>
            </div>
          </div>
        }

        @if (showSourceSelect()) {
          <div class="mf-block">
            <span class="label">Source</span>
            <select
              [ngModel]="sourceId()"
              (ngModelChange)="sourceIdChange.emit($event)"
              [name]="idPrefix() + 'SourceFilter'"
              aria-label="Filter by source"
            >
              <option value="">All sources</option>
              @for (s of sources(); track String(s['id'])) {
                <option [value]="String(s['id'])">{{ s['title'] }} ({{ s['slug'] }})</option>
              }
            </select>
          </div>
        }

        <div class="mf-block">
          <span class="label">Year range</span>
          <div class="row year-range">
            <input
              type="number"
              class="year-in"
              [ngModel]="yearMin()"
              (ngModelChange)="yearMinChange.emit($event ? String($event) : '')"
              [name]="idPrefix() + 'YearMin'"
              placeholder="From"
              aria-label="Minimum year"
            />
            <span class="muted">–</span>
            <input
              type="number"
              class="year-in"
              [ngModel]="yearMax()"
              (ngModelChange)="yearMaxChange.emit($event ? String($event) : '')"
              [name]="idPrefix() + 'YearMax'"
              placeholder="To"
              aria-label="Maximum year"
            />
          </div>
        </div>

        <div class="mf-block">
          <span class="label">Author</span>
          <input
            type="text"
            [ngModel]="author()"
            (ngModelChange)="authorChange.emit($event)"
            [name]="idPrefix() + 'Author'"
            [attr.list]="idPrefix() + '-authors-datalist'"
            placeholder="Filter by author…"
            aria-label="Filter by author"
          />
          <datalist [id]="idPrefix() + '-authors-datalist'">
            @for (a of authors(); track a) {
              <option [value]="a"></option>
            }
          </datalist>
        </div>

        <div class="mf-block">
          <span class="label">Source type</span>
          @if (sourceTypeMode() === 'unified') {
            <select
              [ngModel]="paperType()"
              (ngModelChange)="paperTypeChange.emit($event)"
              [name]="idPrefix() + 'PaperType'"
              aria-label="Filter by source type"
            >
              <option value="">All sources</option>
              <option value="kind:paper">Papers</option>
              <option value="kind:transcript">Transcripts</option>
              @if (paperTypes().length > 0) {
                <optgroup label="Category">
                  @for (t of paperTypes(); track t) {
                    <option [value]="'type:' + t">{{ t }}</option>
                  }
                </optgroup>
              }
            </select>
          } @else {
            <select
              [ngModel]="paperType()"
              (ngModelChange)="paperTypeChange.emit($event)"
              [name]="idPrefix() + 'PaperType'"
              aria-label="Filter by source type"
            >
              <option value="">Any type</option>
              @for (t of paperTypes(); track t) {
                <option [value]="t">{{ t }}</option>
              }
            </select>
          }
        </div>

        @if (showStudyFilter() && studies().length > 0) {
          <div class="mf-block">
            <span class="label">Study</span>
            <select
              [ngModel]="study()"
              (ngModelChange)="studyChange.emit($event)"
              [name]="idPrefix() + 'Study'"
              aria-label="Filter by study"
            >
              <option value="">All studies</option>
              @for (st of studies(); track String(st['id'])) {
                <option [value]="String(st['name'])">{{ st['name'] }}</option>
              }
            </select>
          </div>
        }

        <ng-content select="[gridExtra]" />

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
                  (click)="toggleVenue.emit(vf.name)"
                >
                  {{ vf.name }} <span class="mono muted">({{ vf.count }})</span>
                </button>
              }
            </div>
          }
        </div>
      </div>

      <ng-content select="[panelFooter]" />
    </div>
  `,
  styles: [`
    .meta-filter-panel {
      display: flex;
      flex-direction: column;
      gap: 0.7rem;
      padding: 0.8rem 0.95rem;
    }
    .mf-collections {
      padding-bottom: 0.55rem;
      border-bottom: 1px solid var(--border);
    }
    .mb-xs { margin-bottom: 0.35rem; }
    .col-pills-wrap { flex-wrap: wrap; gap: 0.35rem; }
    .meta-filter-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 0.65rem 0.85rem;
      align-items: start;
    }
    .mf-block {
      display: flex;
      flex-direction: column;
      gap: 0.28rem;
      min-width: 0;
    }
    .mf-span-2 { grid-column: span 2; }
    .year-range { gap: 0.35rem; flex-wrap: nowrap; }
    .year-in { max-width: 92px; min-width: 0; flex: 1 1 70px; }
    .facet-pills { flex-wrap: wrap; gap: 0.3rem; max-height: 112px; overflow-y: auto; }
    .tiny-hint { font-size: 0.78rem; }
    @media (max-width: 680px) {
      .mf-span-2 { grid-column: auto; }
    }
  `],
})
export class SourceMetaFilterPanelComponent {
  readonly String = String;

  readonly idPrefix = input<string>('mf');
  readonly sourceTypeMode = input<'simple' | 'unified'>('simple');
  readonly showCollections = input<boolean>(false);
  readonly showKindFilter = input<boolean>(false);
  readonly showSourceSelect = input<boolean>(false);
  readonly showStudyFilter = input<boolean>(false);

  readonly collections = input<Record<string, unknown>[]>([]);
  readonly activeCollections = input<ReadonlySet<string>>(new Set());
  readonly colMatchMode = input<'any' | 'all'>('any');

  readonly sourceKind = input<'all' | 'paper' | 'transcript'>('all');
  readonly sources = input<Record<string, unknown>[]>([]);
  readonly sourceId = input<string>('');
  readonly yearMin = input<string>('');
  readonly yearMax = input<string>('');
  readonly author = input<string>('');
  readonly authors = input<string[]>([]);
  readonly paperType = input<string>('');
  readonly paperTypes = input<string[]>([]);
  readonly study = input<string>('');
  readonly studies = input<Record<string, unknown>[]>([]);
  readonly venueFacets = input<VenueFacet[]>([]);
  readonly activeVenues = input<ReadonlySet<string>>(new Set());

  readonly colMatchModeChange = output<'any' | 'all'>();
  readonly toggleCollection = output<string>();
  readonly sourceKindChange = output<'all' | 'paper' | 'transcript'>();
  readonly sourceIdChange = output<string>();
  readonly yearMinChange = output<string>();
  readonly yearMaxChange = output<string>();
  readonly authorChange = output<string>();
  readonly paperTypeChange = output<string>();
  readonly studyChange = output<string>();
  readonly toggleVenue = output<string>();
}

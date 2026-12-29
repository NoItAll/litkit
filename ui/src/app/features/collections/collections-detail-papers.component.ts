import { Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { OwnerBadgeComponent } from '../../shared/owner-badge.component';

export interface ScanSummary {
  collectionId: string;
  collectionName: string;
  matched: number;
  scanned: number;
  stopped: boolean;
}

@Component({
  selector: 'lk-collections-detail-papers',
  standalone: true,
  imports: [FormsModule, RouterLink, OwnerBadgeComponent],
  template: `
    <section class="papers-section">
      <div class="row between sec-head">
        <div class="row">
          <h2>
            Assigned Sources
            @if (hasActiveSourceFilter()) {
              (Showing {{ filteredDetailPapers().length }} of {{ detailTotalPapers() }})
            } @else {
              ({{ filteredDetailPapers().length }})
            }
          </h2>
          @if (hasActiveSourceFilter()) {
            <button type="button" class="ghost sm" (click)="clearSourceFilters.emit()">Clear filters</button>
          }
          @if (Number(col()['child_count'] || 0) > 0) {
            <label class="check-inline muted">
              <input
                type="checkbox"
                [checked]="includeSubcollections()"
                (change)="toggleIncludeSub.emit($any($event.target).checked)"
              />
              <span>Include sub-collections</span>
            </label>
          }
        </div>

        <div class="row sec-actions">
          @if (scanningCollection() && scanningCollectionId() === String(col()['id'])) {
            <span class="muted tiny-txt">
              @if (scanProgress(); as sp) {
                Scanning {{ sp.current }} of {{ sp.total }}@if (sp.matched > 0) { ({{ sp.matched }} matched)}…
              } @else {
                Scanning…
              }
            </span>
            <button type="button" class="ghost sm danger-text" (click)="stopScan.emit()">Stop</button>
          } @else if (scanningCollection()) {
            <span class="muted tiny-txt">
              Scanning “{{ scanningCollectionName() || 'another collection' }}”@if (scanProgress(); as sp) { ({{ sp.current }}/{{ sp.total }})}…
            </span>
            <button type="button" class="ghost sm danger-text" (click)="stopScan.emit()">Stop</button>
          } @else {
            <button
              type="button"
              class="sm"
              [disabled]="scannableCount() === 0"
              (click)="scanLibrary.emit()"
              [title]="allSourcesCount() === 0
                ? 'No library sources to scan'
                : scannableCount() === 0
                  ? 'All library sources are already in this collection'
                  : 'Screen ' + scannableCount() + ' library source(s) not yet in this collection and suggest matches on Desk'"
            >
              Scan library ({{ scannableCount() }})
            </button>
          }
          @if (filteredDetailPapers().length > 0) {
            <button
              type="button"
              class="sm"
              [disabled]="suggestingNew()"
              (click)="suggestSubcollections.emit()"
              title="Analyze sources in this collection and suggest new sub-collections"
            >
              {{ suggestingNew() ? 'Suggesting…' : 'Suggest sub-collections' }}
            </button>
          }
          <button type="button" class="sm" (click)="toggleAssignOpen.emit()">
            {{ assignOpen() ? 'Close Picker' : '+ Assign Sources' }}
          </button>
        </div>
      </div>

      @if (detailTotalPapers() > 0) {
        <div class="row between filter-bar">
          <ng-content select="[filterControls]" />
        </div>
      }

      @if (lastScanSummary(); as scanSum) {
        @if (scanSum.collectionId === String(col()['id']) && scanSum.matched > 0) {
          <div class="scan-banner row between" role="status">
            <span>
              Suggested <strong>{{ scanSum.matched }}</strong> {{ scanSum.matched === 1 ? 'source' : 'sources' }}
              for <strong>{{ scanSum.collectionName }}</strong> (scanned {{ scanSum.scanned }}@if (scanSum.stopped) {, stopped early}).
            </span>
            <div class="row">
              <a routerLink="/" class="btn primary sm">Review on Desk →</a>
              <button type="button" class="ghost sm" (click)="dismissScanSummary.emit()">Dismiss</button>
            </div>
          </div>
        }
      }

      @if (assignOpen()) {
        <section class="card assign-card">
          <div class="row between mb-xs">
            <strong>Assign sources to “{{ col()['name'] }}”</strong>
            <input
              type="search"
              [ngModel]="assignSearch()"
              (ngModelChange)="assignSearchChange.emit($event)"
              name="assignPickQ"
              placeholder="Search library…"
              class="paper-filter-in"
            />
          </div>
          @if (assignableSources().length === 0) {
            <p class="muted mb-0">No matching sources.</p>
          } @else {
            <div class="assign-list">
              @for (s of assignableSources().slice(0, 25); track String(s['id'])) {
                <div class="assign-row row between">
                  <div class="grow minw0">
                    <div class="assign-title">{{ s['title'] }}</div>
                    <div class="muted meta-line">{{ paperMetaFn()(s) }}</div>
                  </div>
                  <button type="button" class="primary sm" (click)="addPaper.emit(s)">+ Add</button>
                </div>
              }
            </div>
            @if (assignableSources().length > 25) {
              <p class="muted tiny-txt mb-0 mt-xs">Showing 25 of {{ assignableSources().length }} — type to narrow down.</p>
            }
          }
        </section>
      }

      @if (visibleSelectedCount() > 0) {
        <div class="bulk-bar row between">
          <div class="row">
            <strong>{{ visibleSelectedCount() }} selected</strong>
            <button
              type="button"
              class="primary sm"
              [disabled]="suggestingNew()"
              (click)="suggestSubcollectionsForSelected.emit()"
            >
              {{ suggestingNew() ? 'Suggesting…' : 'Suggest sub-collections' }}
            </button>
            <button
              type="button"
              class="sm"
              [disabled]="suggestingNew()"
              (click)="suggestTopLevelForSelected.emit()"
            >
              Suggest top-level collections
            </button>
            @if (suggestingBatch()) {
              <span class="muted tiny-txt">
                {{ matchProgress() ? 'Matching ' + matchProgress()!.current + ' of ' + matchProgress()!.total : 'Matching…' }}
              </span>
              <button type="button" class="ghost sm danger-text" (click)="stopBatchMatch.emit()">Stop</button>
            } @else {
              <button type="button" class="sm" (click)="findMatchingForSelected.emit()">
                Find matching collections
              </button>
            }
            <button type="button" class="sm" (click)="openSelectedInSynth.emit()">Open in Synth</button>
          </div>
          <button type="button" class="ghost sm" (click)="clearPaperSelection.emit()">Clear</button>
        </div>
      }

      @if (filteredDetailPapers().length === 0) {
        <div class="empty">
          @if (hasActiveSourceFilter() && detailTotalPapers() > 0) {
            No sources match the current filters.
            <button type="button" class="link-btn" (click)="clearSourceFilters.emit()">Clear filters</button>
          } @else {
            No sources assigned here yet. Click <strong>Scan library</strong> above to screen existing literature for this collection, or <strong>+ Assign Sources</strong> to pick manually.
          }
        </div>
      } @else {
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th class="col-chk">
                  <input
                    type="checkbox"
                    [checked]="allDetailSelected()"
                    (change)="toggleSelectAll.emit($any($event.target).checked)"
                    aria-label="Select all sources in collection"
                  />
                </th>
                <th>Title</th>
                <th class="col-venue">Venue / Year</th>
                <th class="col-uploaded">Uploaded</th>
                <th>Membership</th>
                <th>Owner</th>
                <th class="col-act"><span class="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              @for (src of filteredDetailPapers(); track String(src['id'])) {
                <tr>
                  <td class="col-chk">
                    <input
                      type="checkbox"
                      [checked]="selectedPaperIds().has(String(src['id']))"
                      (change)="toggleSelectPaper.emit({ id: String(src['id']), checked: $any($event.target).checked })"
                      [attr.aria-label]="'Select ' + src['title']"
                    />
                  </td>
                  <td>
                    <a class="title-link" [routerLink]="['/sources', String(src['slug'])]">{{ src['title'] }}</a>
                    <div class="muted meta-line">
                      {{ paperMetaFn()(src) }}
                      @if (venueYearFn()(src) !== '—') {
                        <span class="meta-venue-inline"> · {{ venueYearFn()(src) }}</span>
                      }
                    </div>
                    @if (editingReasonSourceId() === String(src['id'])) {
                      <div class="reason-edit-box" (click)="$event.stopPropagation()">
                        <textarea
                          rows="2"
                          class="reason-edit-input"
                          [ngModel]="editingReasonDraft()"
                          (ngModelChange)="editingReasonDraftChange.emit($event)"
                          [name]="'colReason_' + String(src['id'])"
                          placeholder="1–2 sentences explaining why this paper belongs here (preferably verbatim from the abstract)…"
                        ></textarea>
                        <div class="row reason-edit-actions">
                          <button
                            type="button"
                            class="primary sm"
                            [disabled]="savingReason()"
                            (click)="saveReason.emit(src)"
                          >
                            {{ savingReason() ? 'Saving…' : 'Save' }}
                          </button>
                          <button
                            type="button"
                            class="ghost sm"
                            [disabled]="savingReason()"
                            (click)="cancelReason.emit()"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    } @else if (sourceReason(src)) {
                      <div class="col-reason-line">
                        <span class="col-reason-text">{{ sourceReason(src) }}</span>
                        @if (Boolean(src['direct_member'])) {
                          <button
                            type="button"
                            class="link-btn reason-trigger"
                            (click)="startEditReason.emit(src)"
                          >
                            Edit
                          </button>
                        }
                      </div>
                    } @else if (Boolean(src['direct_member'])) {
                      <button
                        type="button"
                        class="link-btn reason-trigger muted"
                        (click)="startEditReason.emit(src)"
                      >
                        + Add relevance note
                      </button>
                    }
                  </td>
                  <td class="muted col-venue">{{ venueYearFn()(src) }}</td>
                  <td class="muted col-uploaded nowrap" [title]="formatUploadedFullFn()(src)">{{ formatUploadedFn()(src) }}</td>
                  <td>
                    <div class="row via-row">
                      @for (v of viaCollections(src); track v) {
                        <span class="chip" [class.direct-chip]="v === String(col()['name'])">{{ v }}</span>
                      }
                    </div>
                  </td>
                  <td>
                    <lk-owner-badge
                      [owner]="String(src['owner'] || 'agent')"
                      [originActor]="src['origin_actor'] ? String(src['origin_actor']) : null"
                      [originModel]="src['origin_model'] ? String(src['origin_model']) : null"
                    />
                  </td>
                  <td class="col-act">
                    @if (Boolean(src['direct_member'])) {
                      <button
                        type="button"
                        class="ghost sm danger-text"
                        (click)="removePaper.emit(src)"
                        title="Remove from this collection"
                      >
                        Remove
                      </button>
                    } @else {
                      <span class="muted tiny-txt">via sub</span>
                    }
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>
      }
    </section>
  `,
  styles: [`
    .sec-head { margin-bottom: 0.65rem; flex-wrap: wrap; gap: 0.5rem 0.75rem; }
    .sec-head h2 { margin: 0; font-size: 1.02rem; }
    .sec-actions { flex-wrap: wrap; gap: 0.45rem; }
    .filter-bar { margin-bottom: 0.65rem; gap: 0.45rem; flex-wrap: wrap; align-items: center; }
    .scan-banner {
      padding: 0.55rem 0.8rem;
      border-radius: var(--radius-sm);
      background: var(--accent-soft);
      border: 1px solid var(--border);
      margin-bottom: 0.65rem;
      font-size: 0.85rem;
      gap: 0.5rem 0.75rem;
    }
    .paper-filter-in { min-height: 30px; font-size: 0.82rem; width: 210px; }
    .assign-card { margin-bottom: 0.75rem; padding: 0.8rem 0.95rem; }
    .assign-list { display: flex; flex-direction: column; max-height: 240px; overflow-y: auto; }
    .assign-row { padding: 0.4rem 0; border-top: 1px solid var(--border); gap: 0.75rem; }
    .assign-row:first-child { border-top: 0; }
    .assign-title { font-size: 0.86rem; font-weight: 540; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .minw0 { min-width: 0; }
    .bulk-bar {
      padding: 0.5rem 0.75rem;
      border-radius: var(--radius-sm);
      background: var(--accent-soft);
      border: 1px solid var(--border);
      margin-bottom: 0.65rem;
    }
    .col-chk { width: 32px; text-align: center; }
    .col-act { width: 88px; text-align: right; }
    .title-link { font-weight: 560; color: var(--text); text-decoration: none; }
    .title-link:hover { color: var(--accent); text-decoration: underline; }
    .meta-line { font-size: 0.78rem; margin-top: 0.12rem; }
    .meta-venue-inline { display: none; }
    @media (max-width: 1200px) {
      .col-venue { display: none; }
      .meta-venue-inline { display: inline; }
    }
    .via-row { gap: 0.25rem; flex-wrap: wrap; }
    .direct-chip { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .tiny-txt { font-size: 0.74rem; }
    .col-reason-line {
      margin-top: 0.25rem;
      font-size: 0.82rem;
      line-height: 1.45;
      color: var(--muted);
      display: flex;
      align-items: baseline;
      gap: 0.45rem;
      flex-wrap: wrap;
    }
    .col-reason-text {
      border-left: 2px solid var(--border-strong);
      padding-left: 0.5rem;
      color: var(--text);
      opacity: 0.88;
      overflow-wrap: break-word;
    }
    .reason-trigger { font-size: 0.74rem; padding: 0; min-height: 0; margin-top: 0.15rem; }
    .reason-edit-box { margin-top: 0.35rem; display: flex; flex-direction: column; gap: 0.3rem; max-width: 560px; }
    .reason-edit-input { width: 100%; font-size: 0.82rem; padding: 0.35rem 0.5rem; resize: vertical; }
    .reason-edit-actions { gap: 0.35rem; }
    .col-uploaded { font-size: 0.8rem; white-space: nowrap; }
  `],
})
export class CollectionsDetailPapersComponent {
  readonly String = String;
  readonly Number = Number;
  readonly Boolean = Boolean;

  readonly col = input.required<Record<string, unknown>>();
  readonly detailTotalPapers = input<number>(0);
  readonly filteredDetailPapers = input<Record<string, unknown>[]>([]);
  readonly hasActiveSourceFilter = input<boolean>(false);
  readonly includeSubcollections = input<boolean>(true);
  readonly scanningCollection = input<boolean>(false);
  readonly scanningCollectionId = input<string>('');
  readonly scanningCollectionName = input<string>('');
  readonly scanProgress = input<{ current: number; total: number; matched: number } | null>(null);
  readonly lastScanSummary = input<ScanSummary | null>(null);
  readonly scannableCount = input<number>(0);
  readonly allSourcesCount = input<number>(0);
  readonly suggestingNew = input<boolean>(false);
  readonly suggestingBatch = input<boolean>(false);
  readonly matchProgress = input<{ current: number; total: number } | null>(null);
  readonly assignOpen = input<boolean>(false);
  readonly assignSearch = input<string>('');
  readonly assignableSources = input<Record<string, unknown>[]>([]);
  readonly visibleSelectedCount = input<number>(0);
  readonly allDetailSelected = input<boolean>(false);
  readonly selectedPaperIds = input<ReadonlySet<string>>(new Set());
  readonly editingReasonSourceId = input<string>('');
  readonly editingReasonDraft = input<string>('');
  readonly savingReason = input<boolean>(false);

  readonly paperMetaFn = input<(src: Record<string, unknown>) => string>(() => '');
  readonly venueYearFn = input<(src: Record<string, unknown>) => string>(() => '—');
  readonly formatUploadedFn = input<(src: Record<string, unknown>) => string>(() => '—');
  readonly formatUploadedFullFn = input<(src: Record<string, unknown>) => string>(() => '');

  readonly clearSourceFilters = output<void>();
  readonly toggleIncludeSub = output<boolean>();
  readonly scanLibrary = output<void>();
  readonly stopScan = output<void>();
  readonly dismissScanSummary = output<void>();
  readonly suggestSubcollections = output<void>();
  readonly toggleAssignOpen = output<void>();
  readonly assignSearchChange = output<string>();
  readonly addPaper = output<Record<string, unknown>>();
  readonly removePaper = output<Record<string, unknown>>();
  readonly suggestSubcollectionsForSelected = output<void>();
  readonly suggestTopLevelForSelected = output<void>();
  readonly findMatchingForSelected = output<void>();
  readonly stopBatchMatch = output<void>();
  readonly openSelectedInSynth = output<void>();
  readonly clearPaperSelection = output<void>();
  readonly toggleSelectAll = output<boolean>();
  readonly toggleSelectPaper = output<{ id: string; checked: boolean }>();
  readonly startEditReason = output<Record<string, unknown>>();
  readonly editingReasonDraftChange = output<string>();
  readonly saveReason = output<Record<string, unknown>>();
  readonly cancelReason = output<void>();

  sourceReason(src: Record<string, unknown>): string {
    return String(src['collection_reason'] ?? '').trim();
  }

  viaCollections(src: Record<string, unknown>): string[] {
    return (src['via_collections'] as string[] | undefined) ?? [];
  }
}
